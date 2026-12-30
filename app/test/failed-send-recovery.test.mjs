// End-to-end client send-failure tests for Issue #2299:
// Verifies unary RPC transport failures (host restart / network drop / HTTP 503 / truncated
// response) classify delivery phase (`not-delivered` vs `delivered-unknown`), land in the
// persistent in-conversation `FailedSendBar`, survive chat switches, show reconnect status,
// support Retry (preserving mode & re-staging after `bot/stale`) / Restore / Dismiss, and
// auto-reconcile `delivered-unknown` entries when SSE reconnect confirms the message arrived.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))

const stubs = {
  'cells.js': 'export const Bubbles = () => null\nexport const ThinkingRow = () => null\nexport const AgentActivityRow = () => null\nexport const EarlierParts = () => null\nexport const PartLine = () => null\nexport const ReadAloudButton = () => null\nexport const NewDivider = () => null\nexport const unseenSince = () => false\nexport const ChatRows = (props) => ({ type: "chat-rows", props: { ...props, children: [] } })\nexport const Shimmer = () => null\nexport const Elapsed = () => null\nexport const workPhrase = () => ""\nexport const ToolCell = () => null\nexport const isBotTool = () => false\n',
  'widget-cell.js': 'export const WidgetCell = () => null\nexport const ViewTail = () => null\nexport const AnsweredReply = () => null\n',
  'model-menu.js': 'export const ModelChoiceTail = () => null\nexport const ModelKeyCard = () => null\nexport const ModelMenu = () => null\nexport const Caret = () => null\nexport const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })\nexport const modelOf = () => null\nexport const manageModels = () => undefined\n',
  'primitives.js': 'export const FishLogo = () => null\nexport const MarkdownText = ({ text }) => ({ type: "markdown", props: { text, children: [text] } })\nexport const JsonBlock = () => null\nexport const writeClipboard = async () => true\nexport const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ""))?.[1] ?? ""\nexport const fileSizeText = bytes => (Number.isFinite(bytes) ? `${bytes} B` : "")\n',
}

// Keep REAL `ds-bot/src/client/api.js` in the bundle so tests exercise the real `call()` error classification!
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { Chat, clearFailedSends, pruneFailedSends } from './ui/src/chat.js'
      export { ComposerArea } from './ui/src/composer-area.js'
      export { pendingFailedByChat, heldFailedUrls, hasPendingFailedAttachments, hasUnpersistedFailedSends, upsertFailedSend, deleteFailedSend, getFailedSends } from './ui/src/failed-send-bar.js'
      export { uploadAttachment } from './ui/src/upload.js'
      export { call } from '../ds-bot/src/client/api.js'
      export { flushDrafts, forgetKeptFiles, readDraftText, readDraftPendingSend } from '../ds-bot/src/client/draft-keep.js'
      export { requestWindowReload, hasUnsentReloadRisk } from '../ds-bot/src/client/reload-action.js'
      export { STORAGE } from '../ds-bot/src/client/storage.js'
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
    name: 'failed-send-recovery-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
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
const field = {
  style: { height: '' },
  scrollHeight: 22,
  selectionStart: 0,
  selectionEnd: 0,
  focus() {},
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end },
  closest() { return null },
}
const React = {
  Fragment: Symbol('Fragment'),
  Component: class { constructor(props) { this.props = props } },
  memo: fn => fn,
  startTransition: fn => fn(),
  createContext: defaultValue => ({ _currentValue: defaultValue, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._currentValue,
  useId: () => slot(() => `id-${Math.random().toString(36).slice(2)}`),
  createElement(type, props, ...children) {
    return { type, props: { ...(props ?? {}), children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false && x !== true) } }
  },
  useState(init) {
    const cell = slot(() => ({ value: typeof init === 'function' ? init() : init }))
    return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef(init) { return slot(() => ({ current: init })) },
  useMemo(make, deps) {
    const cell = slot(() => ({}))
    if (!cell.deps || deps.some((value, index) => value !== cell.deps[index])) {
      cell.value = make()
      cell.deps = deps
    }
    return cell.value
  },
  useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
  useEffect: effect,
  useLayoutEffect: effect,
  useSyncExternalStore(subscribe, getSnapshot) {
    const cell = slot(() => ({ stop: null, sub: null }))
    if (cell.sub !== subscribe) {
      cell.stop?.()
      cell.sub = subscribe
      cell.stop = subscribe(() => {})
    }
    return getSnapshot()
  },
}

const storageMap = new Map()
const createdUrls = []
const revokedUrls = []
const navigatorState = { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' }

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  AbortController,
  AbortSignal,
  TextDecoder,
  TextEncoder,
  URLSearchParams,
  Response,
  Headers,
  fetch: async () => { throw new TypeError('Failed to fetch') },
  navigator: navigatorState,
  window: { addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 },
  document: {
    hidden: false,
    body: { dataset: {}, style: {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null },
  },
  localStorage: {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: key => { storageMap.delete(key) },
    clear: () => { storageMap.clear() },
  },
  URL: {
    createObjectURL: (file) => {
      const url = `blob:test/${createdUrls.length + 1}/${file.name}`
      createdUrls.push(url)
      return url
    },
    revokeObjectURL: (url) => { revokedUrls.push(url) },
  },
  require(id) {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require: ${id}`)
  },
  module: { exports: {} },
}
sandbox.globalThis = sandbox
runInNewContext(outputFiles[0].text, sandbox)
const mod = sandbox.module.exports

function renderTree(node, fibers, path, effects) {
  if (Array.isArray(node)) return node.map((child, idx) => renderTree(child, fibers, `${path}[${child?.props?.key ?? idx}]`, effects))
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const key = `${path}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
    const prev = fibers.get(key)
    const fiber = prev && prev.type === node.type ? prev : { type: node.type, slots: [] }
    if (prev && prev.type !== node.type) {
      for (const s of prev.slots) s?.stop?.()
    }
    fiber.index = 0
    fibers.set(key, fiber)
    const prevCurrent = current
    current = { fiber, effects }
    let out
    try {
      if (node.type.prototype?.render) {
        const inst = new node.type(node.props)
        out = inst.render()
      } else {
        out = node.type(node.props)
      }
    } finally {
      current = prevCurrent
    }
    return renderTree(out, fibers, `${key}/out`, effects)
  }
  if (node.type === 'textarea' && node.props?.ref) node.props.ref.current = field
  const children = (node.props?.children ?? []).flatMap((child, idx) => {
    const out = renderTree(child, fibers, `${path}/${idx}`, effects)
    return Array.isArray(out) ? out : [out]
  })
  return { ...node, props: { ...(node.props ?? {}), children } }
}

function mountChat(initialProps) {
  let props = initialProps
  const fibers = new Map()
  const render = (nextProps) => {
    if (nextProps) props = nextProps
    const effects = []
    const tree = renderTree(React.createElement(mod.Chat, props), fibers, 'root', effects)
    for (const run of effects) run()
    return tree
  }
  const unmount = () => {
    for (const fiber of fibers.values()) {
      for (const s of fiber.slots) s?.stop?.()
    }
    fibers.clear()
  }
  return { render, unmount }
}

function all(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (predicate(tree)) out.push(tree)
  for (const child of tree.props?.children ?? []) all(child, predicate, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.props?.children ?? []).map(textOf).join(' ')
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function sseStream(events) {
  const enc = new TextEncoder()
  const chunks = events.map(([ev, data]) => enc.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`))
  let index = 0
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
      }
    },
  })
}

function makeTeam({ sendImpl, connection = { status: 'connected' }, running = false, sessionQueues = {}, rooms = [], uploadAttachmentImpl } = {}) {
  const statusMap = new Map([['b1', { running }], ['b2', { running: false }]])
  const roomsById = Object.fromEntries(rooms.map(room => [room.id, room]))
  const feedListeners = new Set()
  const roster = {
    ready: true,
    readOnly: null,
    prefs: { enterToSend: true },
    bots: [
      { id: 'b1', name: 'Alpha', color: 'blue', sessionId: 'b1', parts: ['b1'] },
      { id: 'b2', name: 'Beta', color: 'green', sessionId: 'b2', parts: ['b2'] },
    ],
    byId: {
      b1: { id: 'b1', name: 'Alpha', color: 'blue', sessionId: 'b1', parts: ['b1'] },
      b2: { id: 'b2', name: 'Beta', color: 'green', sessionId: 'b2', parts: ['b2'] },
    },
    rooms,
    roomsById,
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  return {
    connection,
    sessionQueues,
    emitFeed(event, data) {
      for (const fn of [...feedListeners]) fn(event, data)
    },
    actions: {
      noteSent() { return () => {} },
      noteLive() {},
      send: sendImpl ?? ((sessionId, text, opts = {}) => mod.call('send', { sessionId, text, ...opts })),
      ...(uploadAttachmentImpl ? { uploadAttachment: uploadAttachmentImpl } : {}),
      stageImage: async () => ({ id: `img-${Date.now()}` }),
      stageFile: async () => ({ id: `file-${Date.now()}` }),
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useSessionStatus: select => select(statusMap),
      useSessionQueues: select => select(sessionQueues),
      useConnection: select => select(connection),
    },
    chat: {
      on(fn) {
        feedListeners.add(fn)
        return () => feedListeners.delete(fn)
      },
    },
  }
}

test('Issue #2299: host restart Failed to fetch lands in FailedSendBar with delivered-unknown phase, persists across switches, and retries cleanly', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  const sentPayloads = []
  let hostDown = true
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentPayloads.push(body.payload)
      if (hostDown) throw new TypeError('Failed to fetch')
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const connection = { status: 'reconnecting' }
  const team = makeTeam({ connection, running: true })
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'check production logs', selectionStart: 21 } })
    tree = inst.render()

    // Trigger Cmd+Enter (steer mode while running) during host outage.
    ta().props.onKeyDown({ key: 'Enter', metaKey: true, shiftKey: false, altKey: false, ctrlKey: false, preventDefault() {} })
    await tick()
    await tick()
    tree = inst.render()

    // Optimistic pending bubble is gone; FailedSendBar surfaces visibly in the conversation!
    assert.equal(all(tree, n => n.props?.className === 'dsb-pending').length, 0)
    const failedRegion = all(tree, n => n.props?.['data-failed-sends'] === '')[0]
    assert.ok(failedRegion, 'transport failure must immediately render FailedSendBar even when composer is empty')
    const row = all(failedRegion, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.equal(row.props['data-phase'], 'delivered-unknown')
    assert.equal(row.props['data-reconnecting'], true)
    assert.ok(textOf(row).includes('check production logs'))
    assert.ok(textOf(row).includes('Could not reach DSH'))
    assert.ok(textOf(row).includes('Reconnecting…'))

    // Host reconnects: reconnecting banner switches to delivery-unconfirmed guidance.
    connection.status = 'connected'
    tree = inst.render()
    const rowAfterReconnect = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.equal(rowAfterReconnect.props['data-reconnecting'], undefined)
    assert.ok(textOf(rowAfterReconnect).includes('Delivery unconfirmed'))

    // Switching to Bot B and returning to Bot A keeps the failed-send bar intact.
    inst.render({ sessionId: 'b2', team })
    tree = inst.render({ sessionId: 'b2', team })
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
    inst.render({ sessionId: 'b1', team })
    tree = inst.render({ sessionId: 'b1', team })
    const rowBack = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.ok(rowBack, 'FailedSendBar persists across chat switches')

    // Host is back: clicking Retry resends preserving steer mode and clears FailedSendBar.
    hostDown = false
    const retryBtn = all(rowBack, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0]
    retryBtn.props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(sentPayloads.length, 2)
    assert.equal(sentPayloads[0].mode, 'steer')
    assert.equal(sentPayloads[1].mode, 'steer')
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('Issue #2299: transport failure while switched away still lands in FailedSendBar instead of silently downgrading to a draft', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let resolveFetch
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      return await new Promise(resolve => { resolveFetch = resolve })
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'do not lose this message', selectionStart: 24 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()

    // User switches to b2 while send is still in flight.
    inst.render({ sessionId: 'b2', team })
    tree = inst.render({ sessionId: 'b2', team })

    // Host returns HTTP 503 during restart window.
    resolveFetch({ ok: false, status: 503 })
    await tick()
    await tick()

    // Switch back to b1: FailedSendBar must surface the failed send visibly.
    inst.render({ sessionId: 'b1', team })
    tree = inst.render({ sessionId: 'b1', team })
    const row = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.ok(row, 'switching back to b1 must show FailedSendBar, not silent draft')
    assert.equal(row.props['data-phase'], 'delivered-unknown')
    assert.ok(textOf(row).includes('do not lose this message'))
    assert.ok(textOf(row).includes('HTTP 503'))
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('Issue #2299: offline failure marks not-delivered and Restore to input moves text back cleanly', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = false

  sandbox.fetch = async (url) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    throw new TypeError('Failed to fetch')
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'offline message', selectionStart: 15 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    const row = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.ok(row)
    assert.equal(row.props['data-phase'], 'not-delivered')
    assert.equal(textOf(row).includes('Delivery unconfirmed'), false)

    // Restore to input returns text to composer and clears the failed bar.
    all(row, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
    await tick()
    tree = inst.render()
    assert.equal(ta().props.value, 'offline message')
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
  } finally {
    navigatorState.onLine = true
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('Issue #2299: delivered-unknown entry auto-clears only when host confirms durable arrival with matching requestId', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let sseController
  let sentReqId = null
  const enc = new TextEncoder()
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            sseController = controller
            controller.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false })}\n\n`))
          },
        }),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentReqId = body.payload.requestId
      // Simulate host dying mid-response body after accepting the prompt.
      return {
        ok: true,
        status: 200,
        json: async () => { throw new SyntaxError('Unexpected end of JSON input') },
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'arrived before crash', selectionStart: 20 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    const row = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.ok(row, 'broken response.json() must land in FailedSendBar')
    assert.equal(row.props['data-phase'], 'delivered-unknown')
    assert.ok(textOf(row).includes('Lost connection while waiting for a response.'))
    assert.ok(sentReqId)

    // Live non-durable SSE frame without durable:true MUST NOT clear FailedSendBar.
    sseController.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'event',
      event: {
        seq: 1,
        type: 'user/message',
        time: Date.now(),
        data: { source: { kind: 'user', rpcId: sentReqId }, content: [{ type: 'text', text: 'arrived before crash' }] },
      },
    })}\n\n`))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'non-durable live SSE event must not clear FailedSendBar')

    // Host reconnect snapshot delivers the persisted durable:true user/message (even for the same seq=1) -> auto-clears!
    sseController.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'snapshot',
      header: { id: 'b1', cwd: '/tmp' },
      cursor: 1,
      hasMore: false,
      records: [{
        event: {
          seq: 1,
          type: 'user/message',
          durable: true,
          time: Date.now(),
          data: { source: { kind: 'user', rpcId: sentReqId }, content: [{ type: 'text', text: 'arrived before crash' }] },
        },
      }],
    })}\n\n`))
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'durable host confirmation auto-clears delivered-unknown FailedSendBar')
  } finally {
    try { sseController?.close() } catch { /* already closed */ }
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('Issue #2299: Retry with attachment after host restart survives bot/stale by re-uploading cleanly', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  createdUrls.length = 0
  revokedUrls.length = 0
  navigatorState.onLine = true

  let stageCount = 0
  let sendAttempt = 0
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sendAttempt += 1
      if (sendAttempt === 1) throw new TypeError('Failed to fetch')
      if (sendAttempt === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: { code: 'bot/stale', message: 'A photo did not arrive. Send it again.' } }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  team.actions.stageImage = async () => ({ id: `img-${++stageCount}` })
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const img = { name: 'shot.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
    all(tree, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [img], value: '' } })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(stageCount, 1)
    assert.equal(createdUrls.length, 1)

    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'see screenshot', selectionStart: 14 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    const row = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.ok(row)
    assert.equal(revokedUrls.length, 0, 'failed send keeps attachment preview URL alive')
    assert.equal(mod.heldFailedUrls.has(createdUrls[0]), true)

    // Retry hits bot/stale (in-memory host staging lost on restart), automatically re-uploads, and succeeds!
    all(row, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0].props.onClick()
    await tick()
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(sendAttempt, 3)
    assert.equal(stageCount, 2, 'bot/stale after host restart triggers automatic re-upload on retry')
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('P1 #1: independent identical message B and timeless Queue Dock row never clear failed entry A; only A requestId clears A', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let sseController
  const enc = new TextEncoder()
  const sentPayloads = []
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            sseController = controller
            controller.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false })}\n\n`))
          },
        }),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentPayloads.push(body.payload)
      if (sentPayloads.length === 1) throw new TypeError('Failed to fetch')
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const sessionQueues = { b1: [] }
  const team = makeTeam({ sessionQueues })
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]

    // Send message A -> drops mid-flight into FailedSendBar with delivered-unknown.
    ta().props.onChange({ target: { value: 'same text', selectionStart: 9 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(sentPayloads.length, 1)
    const reqA = sentPayloads[0].requestId
    assert.ok(reqA, 'client send must carry a stable requestId')
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)

    // Timeless Queue Dock row without rpcId must NOT clear failed entry A.
    sessionQueues.b1 = [{ id: 'q-1', content: [{ type: 'text', text: 'same text' }], source: { kind: 'user' } }]
    tree = inst.render()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'timeless queue row without rpcId must not clear A')

    // Independently send identical message B -> succeeds with a DIFFERENT requestId.
    ta().props.onChange({ target: { value: 'same text', selectionStart: 9 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(sentPayloads.length, 2)
    const reqB = sentPayloads[1].requestId
    assert.notEqual(reqB, reqA)

    // SSE confirms message B (carrying durable:true + source.rpcId = reqB) -> MUST NOT clear failed entry A!
    sseController.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'event',
      event: {
        seq: 1,
        type: 'user/message',
        durable: true,
        time: Date.now(),
        data: { source: { kind: 'user', rpcId: reqB }, content: [{ type: 'text', text: 'same text' }] },
      },
    })}\n\n`))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'SSE receipt for identical message B must not clear A')

    // Now host confirms message A durably (durable:true + source.rpcId = reqA) -> clears A cleanly!
    sseController.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'event',
      event: {
        seq: 2,
        type: 'user/message',
        durable: true,
        time: Date.now(),
        data: { source: { kind: 'user', rpcId: reqA }, content: [{ type: 'text', text: 'same text' }] },
      },
    })}\n\n`))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'matching requestId clears A')
  } finally {
    try { sseController?.close() } catch { /* already closed */ }
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('P1 #2 / R3 P1-1: live non-durable SSE before RPC drop clears optimistic bubble only and keeps FailedSendBar; explicit host send-confirmed clears before RPC drop', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let sseController
  let rejectSendRpc
  let capturedReqId = null
  const enc = new TextEncoder()
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            sseController = controller
            controller.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false })}\n\n`))
          },
        }),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      capturedReqId = body.payload.requestId
      return await new Promise((_resolve, reject) => { rejectSendRpc = reject })
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]

    // Case 1: Live non-durable SSE user/message arrives BEFORE HTTP drops (flush may still fail!).
    ta().props.onChange({ target: { value: 'live sse before flush', selectionStart: 21 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    assert.ok(capturedReqId)
    const req1 = capturedReqId

    sseController.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'event',
      event: {
        seq: 1,
        type: 'user/message',
        time: Date.now(),
        data: { source: { kind: 'user', rpcId: req1 }, content: [{ type: 'text', text: 'live sse before flush' }] },
      },
    })}\n\n`))
    await tick()
    await tick()

    // Optimistic pending bubble clears, but RPC drop MUST STILL surface FailedSendBar because disk flush was not confirmed!
    rejectSendRpc(new TypeError('Failed to fetch'))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-pending').length, 0)
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'non-durable live SSE must NOT suppress FailedSendBar when HTTP drops')

    // Host later confirms durability via feed `send-confirmed` -> clears FailedSendBar cleanly!
    team.emitFeed('send-confirmed', { chatId: 'b1', sessionId: 'b1', requestId: req1 })
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)

    // Case 2: Host emits durable `send-confirmed` BEFORE unary send RPC drops -> no FailedSendBar is created!
    ta().props.onChange({ target: { value: 'durable confirmed first', selectionStart: 23 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    const req2 = capturedReqId
    assert.notEqual(req2, req1)

    team.emitFeed('send-confirmed', { chatId: 'b1', sessionId: 'b1', requestId: req2 })
    sseController.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'event',
      event: {
        seq: 2,
        type: 'user/message',
        time: Date.now(),
        data: { source: { kind: 'user', rpcId: req2 }, content: [{ type: 'text', text: 'durable confirmed first' }] },
      },
    })}\n\n`))
    await tick()
    await tick()

    rejectSendRpc(new TypeError('Failed to fetch'))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'host-confirmed durable send must not create FailedSendBar when RPC drops later')
    assert.equal(all(tree, n => n.props?.className === 'dsb-pending').length, 0)
  } finally {
    try { sseController?.close() } catch { /* already closed */ }
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('P1 #3: switching chats and returning keeps Retry locked so the same failed entry cannot retry concurrently and reuses original requestId', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  const sentPayloads = []
  let resolveRetry
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentPayloads.push(body.payload)
      if (sentPayloads.length === 1) throw new TypeError('Failed to fetch')
      return await new Promise(resolve => { resolveRetry = resolve })
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'single retry only', selectionStart: 17 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    // Start first Retry and leave it pending.
    const row1 = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    all(row1, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0].props.onClick()
    await tick()
    assert.equal(sentPayloads.length, 2)
    assert.equal(sentPayloads[1].requestId, sentPayloads[0].requestId, 'retry must reuse the original requestId')

    // Switch to b2 and return to b1 while Retry is still in flight.
    inst.render({ sessionId: 'b2', team })
    inst.render({ sessionId: 'b2', team })
    inst.render({ sessionId: 'b1', team })
    tree = inst.render({ sessionId: 'b1', team })

    const rowBack = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    const retryBtnBack = all(rowBack, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0]
    assert.equal(retryBtnBack.props.disabled, true, 'Retry button must stay disabled after switching away and back')
    assert.ok(textOf(retryBtnBack).includes('Retrying…'))

    // Even invoking onClick directly must be blocked by the shared store retry lock.
    retryBtnBack.props.onClick()
    await tick()
    assert.equal(sentPayloads.length, 2, 'must not issue a second concurrent retry RPC')

    // Complete the in-flight retry cleanly.
    resolveRetry({ ok: true, status: 200, json: async () => ({ ok: true, value: true }) })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('P1 #4: retry upload failure never downgrades delivered-unknown, and legacy JSON stage-image outage before send stays not-delivered', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  // Part A: Original send fails with delivered-unknown; Retry hits bot/stale and then fails during re-upload -> MUST keep delivered-unknown!
  let sendAttempt = 0
  let stageAttempt = 0
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'stage-image') {
      stageAttempt += 1
      if (stageAttempt === 1) return { ok: true, status: 200, json: async () => ({ ok: true, value: { id: 'img-1' } }) }
      throw new TypeError('Failed to fetch')
    }
    if (body.endpoint === 'send') {
      sendAttempt += 1
      if (sendAttempt === 1) throw new TypeError('Failed to fetch')
      return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/stale', message: 'A photo did not arrive. Send it again.' } }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const teamA = makeTeam({
    uploadAttachmentImpl: async () => { throw Object.assign(new Error('404'), { code: 'bot/upload-unavailable' }) },
  })
  teamA.actions.stageImage = (mediaType, data, name, signal) => mod.call('stage-image', { mediaType, data, name }, signal)
  const instA = mountChat({ sessionId: 'b1', team: teamA })
  try {
    let tree = instA.render()
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const img = { name: 'photo.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
    all(tree, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [img], value: '' } })
    await tick()
    await tick()
    tree = instA.render()
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'with photo', selectionStart: 10 } })
    tree = instA.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = instA.render()

    const rowBefore = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.equal(rowBefore.props['data-phase'], 'delivered-unknown')

    // Click Retry -> host returns bot/stale -> re-upload fails mid-flight -> phase MUST remain delivered-unknown!
    all(rowBefore, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0].props.onClick()
    await tick()
    await tick()
    await tick()
    tree = instA.render()

    const rowAfter = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.ok(rowAfter)
    assert.equal(rowAfter.props['data-phase'], 'delivered-unknown', 'retry re-upload outage must not downgrade delivered-unknown to not-delivered')
    assert.ok(textOf(rowAfter).includes('Delivery unconfirmed'))
  } finally {
    instA.unmount()
    mod.clearFailedSends()
  }

  // Part B: Fresh send fails during legacy JSON stage-image BEFORE send RPC -> MUST be not-delivered (never delivered-unknown)!
  let sendCalled = 0
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'stage-image') throw new TypeError('Failed to fetch')
    if (body.endpoint === 'send') {
      sendCalled += 1
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const teamB = makeTeam({
    uploadAttachmentImpl: async () => { throw Object.assign(new Error('404'), { code: 'bot/upload-unavailable' }) },
  })
  // Simulate pre-upload skipped (e.g. item has no stagedId yet) so stageAttachmentItems runs at send time.
  teamB.actions.stageImage = (mediaType, data, name, signal) => mod.call('stage-image', { mediaType, data, name }, signal)
  const instB = mountChat({ sessionId: 'b1', team: teamB })
  try {
    let tree = instB.render()
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const img = { name: 'pre-send.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
    // Attach without eager stageImage succeeding by invoking stageAttachmentItems via send path:
    // Use uploadAttachment that throws bot/upload-unavailable and stageImage that throws online network error.
    let failCount = 0
    teamB.actions.stageImage = async (mediaType, data, name, signal) => {
      failCount += 1
      if (failCount === 1) return { id: 'expired-id' } // eager stage succeeds so user can click Send
      return await mod.call('stage-image', { mediaType, data, name }, signal) // re-upload on bot/stale drops
    }
    sandbox.fetch = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return {
          ok: true,
          status: 200,
          body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
        }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'stage-image') throw new TypeError('Failed to fetch')
      if (body.endpoint === 'send') {
        sendCalled += 1
        // Host rejects with bot/stale (not-delivered) -> forces legacy JSON stage-image which drops before resend.
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/stale', message: 'A photo did not arrive. Send it again.' } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }

    all(tree, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [img], value: '' } })
    await tick()
    await tick()
    tree = instB.render()
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'legacy upload drop', selectionStart: 18 } })
    tree = instB.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    await tick()
    tree = instB.render()

    assert.equal(sendCalled, 1)
    const row = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0]
    assert.ok(row)
    assert.equal(row.props['data-phase'], 'not-delivered', 'legacy JSON stage-image drop before send must be classified as not-delivered')
    assert.equal(textOf(row).includes('Delivery unconfirmed'), false)
  } finally {
    instB.unmount()
    mod.clearFailedSends()
  }
})

test('P2: continuable subagent view reconciles delivered-unknown failed sends on reconnect, and binary upload truncated HTTP 200 classifies as transport failure', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  // Part A: Continuable subagent receives onUserMessage receipt and clears delivered-unknown FailedSendBar.
  const subControllers = new Map()
  const sentSubPayloads = []
  const enc = new TextEncoder()
  sandbox.fetch = async (url, init) => {
    const urlStr = String(url)
    if (urlStr.startsWith('api/bot/session')) {
      const sid = new URL(urlStr, 'http://localhost').searchParams.get('id')
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            subControllers.set(sid, controller)
            controller.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', header: { id: sid, cwd: '/tmp' }, cursor: 0, records: [], hasMore: false })}\n\n`))
          },
        }),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentSubPayloads.push(body.payload)
      throw new TypeError('Failed to fetch')
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const openSubagentRef = { current: null }
  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team, openSubagentRef })
  try {
    let tree = inst.render()
    await tick()
    assert.equal(typeof openSubagentRef.current, 'function')
    openSubagentRef.current({ sessionId: 'sub-1', parentSessionId: 'b1', mode: 'continuable', label: 'Worker' })
    tree = inst.render()
    await tick()
    tree = inst.render()

    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'follow up worker', selectionStart: 16 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(sentSubPayloads.length, 1)
    assert.equal(sentSubPayloads[0].sessionId, 'sub-1')
    const subReqId = sentSubPayloads[0].requestId
    assert.ok(subReqId)
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)

    // Subagent SSE reconnect snapshot delivers the confirmed user/message -> must clear subagent FailedSendBar!
    subControllers.get('sub-1').enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'snapshot',
      header: { id: 'sub-1', cwd: '/tmp' },
      cursor: 1,
      hasMore: false,
      records: [{
        event: {
          seq: 1,
          type: 'user/message',
          durable: true,
          time: Date.now(),
          data: { source: { kind: 'user', rpcId: subReqId }, content: [{ type: 'text', text: 'follow up worker' }] },
        },
      }],
    })}\n\n`))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'continuable subagent must reconcile delivered-unknown failed sends on reconnect snapshot')
  } finally {
    for (const ctrl of subControllers.values()) {
      try { ctrl.close() } catch { /* already closed */ }
    }
    inst.unmount()
    mod.clearFailedSends()
  }

  // Part B: Binary uploadAttachment receiving truncated or empty HTTP 200 body classifies as transport failure, not raw "HTTP 200".
  const origXhr = sandbox.XMLHttpRequest
  try {
    for (const responseText of ['{"ok":true', '', '{}']) {
      sandbox.XMLHttpRequest = class TruncatedXhr {
        constructor() { this.upload = {} }
        open() {}
        setRequestHeader() {}
        send() {
          this.status = 200
          this.responseText = responseText
          this.onload?.()
        }
        abort() {}
      }
      await assert.rejects(
        () => mod.uploadAttachment({ name: 'a.txt', type: 'text/plain', size: 3 }, { name: 'a.txt', mediaType: 'text/plain' }),
        (error) => {
          assert.equal(error.code, 'bot/network')
          assert.equal(error.transport, true)
          assert.equal(error.phase, 'not-delivered')
          assert.notEqual(error.message, 'HTTP 200')
          assert.match(error.message, /Lost connection/)
          return true
        },
      )
    }
  } finally {
    sandbox.XMLHttpRequest = origXhr
  }
})

test('R2 P1-1: group chat room-chat preserves requestId so identical text from another client never clears failed A', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let roomPageItems = []
  const sentRoomPayloads = []
  sandbox.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.endpoint === 'room-chat') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            roomId: 'r1',
            items: roomPageItems,
            cursor: null,
            tip: { boot: 'b', sessionId: 'r1', part: 0, seq: roomPageItems.length, roomSeq: roomPageItems.length, openCounts: {} },
            running: false,
            speaking: null,
          },
        }),
      }
    }
    if (body.endpoint === 'send') {
      sentRoomPayloads.push(body.payload)
      throw new TypeError('Failed to fetch')
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam({
    rooms: [{ id: 'r1', name: 'Launch', members: ['b1', 'b2'], sessionId: 'r1', parts: ['r1'] }],
  })
  const inst = mountChat({ sessionId: 'r1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    // Send A in group chat -> fails with delivered-unknown.
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'group hello', selectionStart: 11 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(sentRoomPayloads.length, 1)
    const reqA = sentRoomPayloads[0].requestId
    assert.ok(reqA)
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)

    // Another client posts identical text B with distinct requestId (both top-level & mid-round) -> A MUST remain!
    const now = Date.now()
    roomPageItems = [
      { id: '1', sessionId: 'r1', kind: 'user', text: 'group hello', requestId: 'req-other-client-top', durable: true, time: now + 50 },
      { id: 'call-1:0', sessionId: 'r1', kind: 'user', text: 'group hello', requestId: 'req-other-client-mid', time: now + 80, live: true },
    ]
    team.emitFeed('room', { roomId: 'r1' })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'identical group message from another client must not clear failed A')

    // Live running-round ledger row for A (without durable:true) MUST NOT clear A!
    roomPageItems = [
      ...roomPageItems,
      { id: 'call-1:1', sessionId: 'r1', kind: 'user', text: 'group hello', requestId: reqA, time: now + 100, live: true },
    ]
    team.emitFeed('room', { roomId: 'r1' })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'live running-round row without durable:true must not clear failed A')

    // Once that SAME row settles with durable:true in room-chat, A clears cleanly!
    roomPageItems = [
      roomPageItems[0],
      roomPageItems[1],
      { id: 'call-1:1', sessionId: 'r1', kind: 'user', text: 'group hello', requestId: reqA, durable: true, time: now + 100 },
    ]
    team.emitFeed('room', { roomId: 'r1' })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'durable settled room-chat requestId must clear failed A')
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('R2 P1-2: legacy host (no rpcId) replaying history snapshot on chat switch never clears another failed send', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  const enc = new TextEncoder()
  const historyRecords = []
  let activeB1Controller = null
  let sendCount = 0

  sandbox.fetch = async (url, init) => {
    const urlStr = String(url)
    if (urlStr.startsWith('api/bot/session')) {
      const sid = new URL(urlStr, 'http://localhost').searchParams.get('id')
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            if (sid === 'b1') activeB1Controller = controller
            controller.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
              type: 'snapshot',
              header: { id: sid, cwd: '/tmp' },
              cursor: sid === 'b1' ? historyRecords.length : 0,
              records: sid === 'b1' ? historyRecords.slice() : [],
              hasMore: false,
            })}\n\n`))
          },
        }),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sendCount += 1
      if (sendCount === 1) throw new TypeError('Failed to fetch')
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    // Send A ("same text") -> fails with delivered-unknown.
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'same text', selectionStart: 9 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)

    // Send B ("same text") -> succeeds on legacy host (no rpcId in SSE event).
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'same text', selectionStart: 9 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    const legacyEventB = {
      seq: 2,
      type: 'user/message',
      time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'same text' }] },
    }
    historyRecords.push({ event: legacyEventB })
    activeB1Controller.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({ type: 'event', event: legacyEventB })}\n\n`))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'live legacy echo for B must leave failed A intact')

    // Switch to b2 and back to b1 -> useSessionFollow resets seenUserSeqsRef and replays snapshot containing B (seq 2).
    tree = inst.render({ sessionId: 'b2', team })
    await tick()
    tree = inst.render({ sessionId: 'b1', team })
    await tick()
    await tick()
    tree = inst.render({ sessionId: 'b1', team })

    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'replayed legacy snapshot of B after chat switch must NEVER clear failed A')
  } finally {
    try { activeB1Controller?.close() } catch { /* already closed */ }
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('R2 P1-3: live queue projection while Bot is busy never preempts bot/unavailable failure or skips FailedSendBar', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let resolveFirstSend
  const sentPayloads = []
  let attempt = 0

  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      attempt += 1
      sentPayloads.push(body.payload)
      if (attempt <= 2) {
        if (attempt === 1) return await new Promise(resolve => { resolveFirstSend = resolve })
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: false,
            error: {
              code: 'bot/unavailable',
              message: 'The message could not be confirmed saved to disk. Retry with the same requestId.',
              details: { requestId: body.payload.requestId },
            },
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const sessionQueues = {}
  const team = makeTeam({ running: true, sessionQueues })
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'queued while busy', selectionStart: 17 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    tree = inst.render()

    assert.equal(sentPayloads.length, 1)
    const reqId = sentPayloads[0].requestId
    assert.ok(reqId)

    // User begins drafting a follow-up while the first send is in flight, so a failed first send
    // moves into FailedSendBar instead of colliding with the live composer draft.
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'follow-up draft', selectionStart: 15 } })
    tree = inst.render()

    // Before disk flush finishes, live agent.inbox projection pushes the queued row carrying reqId.
    sessionQueues.b1 = [{
      id: 'q-live-1',
      content: [{ type: 'text', text: 'queued while busy' }],
      source: { kind: 'user', rpcId: reqId },
    }]
    tree = inst.render()
    await tick()
    tree = inst.render()

    // Host fails disk persistence and explicitly returns bot/unavailable.
    resolveFirstSend({
      ok: true,
      status: 200,
      json: async () => ({
        ok: false,
        error: {
          code: 'bot/unavailable',
          message: 'The message could not be confirmed saved to disk. Retry with the same requestId.',
          details: { requestId: reqId },
        },
      }),
    })
    await tick()
    await tick()
    tree = inst.render()

    // FailedSendBar MUST still appear so the user keeps a visible recovery/retry entry if host crashes!
    const failedRows = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))
    assert.equal(failedRows.length, 1, 'live queue projection must not suppress FailedSendBar on bot/unavailable')
    assert.equal(failedRows[0].props['data-phase'], 'delivered-unknown')
    assert.ok(textOf(failedRows[0]).includes('queued while busy'))

    // Simulate host crash + restart (queue is empty, disk snapshot has no message): FailedSendBar stays visible.
    delete sessionQueues.b1
    tree = inst.render({ sessionId: 'b2', team })
    await tick()
    tree = inst.render({ sessionId: 'b1', team })
    await tick()
    tree = inst.render({ sessionId: 'b1', team })
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)

    // Retry reuses the same requestId and clears on durable HTTP 200 { ok: true, value: true }.
    const retryBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0]
    retryBtn.props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(sentPayloads.length, 3)
    assert.equal(sentPayloads[1].requestId, reqId)
    assert.equal(sentPayloads[2].requestId, reqId)
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('R2 P2: HTTP 200 {"ok":true} missing value: true on send lands in FailedSendBar as delivered-unknown', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'missing ack value', selectionStart: 17 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    const rows = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))
    assert.equal(rows.length, 1, 'HTTP 200 {"ok":true} without value: true must not silently succeed')
    assert.equal(rows[0].props['data-phase'], 'delivered-unknown')
    assert.ok(textOf(rows[0]).includes('Delivery unconfirmed'))
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('R3 P1-1: bot/unavailable processed first followed by late live SSE user/message carrying matching requestId keeps FailedSendBar intact', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let sseController
  let sentReqId = null
  const enc = new TextEncoder()
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            sseController = controller
            controller.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false })}\n\n`))
          },
        }),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentReqId = body.payload.requestId
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: false,
          error: {
            code: 'bot/unavailable',
            message: 'The message could not be confirmed saved to disk. Retry with the same requestId.',
            details: { requestId: sentReqId },
          },
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'flush failed', selectionStart: 12 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    // User starts typing a follow-up while the send is in flight so the failed send lands in FailedSendBar.
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'next draft', selectionStart: 10 } })
    await tick()
    await tick()
    await tick()
    tree = inst.render()

    assert.ok(sentReqId)
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'bot/unavailable must land in FailedSendBar')

    // Late live SSE event carrying the SAME requestId (without durable:true) arrives after bot/unavailable -> MUST NOT clear!
    sseController.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'event',
      event: {
        seq: 1,
        type: 'user/message',
        time: Date.now(),
        data: { source: { kind: 'user', rpcId: sentReqId }, content: [{ type: 'text', text: 'flush failed' }] },
      },
    })}\n\n`))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'late non-durable SSE frame must NOT remove FailedSendBar after bot/unavailable')
  } finally {
    try { sseController?.close() } catch { /* already closed */ }
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('R3 P1-2: legacy host (no requestId) identical message from another client on first appearance never clears failed A', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let roomPageItems = []
  sandbox.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.endpoint === 'room-chat') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            roomId: 'r1',
            items: roomPageItems,
            cursor: null,
            tip: { boot: 'b', sessionId: 'r1', part: 0, seq: roomPageItems.length, roomSeq: roomPageItems.length, openCounts: {} },
            running: false,
            speaking: null,
          },
        }),
      }
    }
    if (body.endpoint === 'send') throw new TypeError('Failed to fetch')
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam({
    rooms: [{ id: 'r1', name: 'Legacy Room', members: ['b1', 'b2'], sessionId: 'r1', parts: ['r1'] }],
  })
  const inst = mountChat({ sessionId: 'r1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    // Send A fails with delivered-unknown.
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'same text', selectionStart: 9 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)

    // Another client sends identical text B on a legacy host without requestId -> first appearance MUST NOT clear A!
    roomPageItems = [
      { id: '1', sessionId: 'r1', kind: 'user', text: 'same text', durable: true, time: Date.now() + 20 },
    ]
    team.emitFeed('room', { roomId: 'r1' })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'legacy no-requestId message from another client must never clear failed A')
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('PR #3128 R48 P2: auto-retry failing offline after initial bot/unavailable preserves delivered-unknown phase so durable send-confirmed still clears FailedSendBar', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  const sentIds = []
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      const reqId = body.payload.requestId
      sentIds.push(reqId)
      if (sentIds.length === 1) {
        // Attempt 1 reaches the host and returns bot/unavailable (delivered-unknown);
        // then the browser goes offline right before Chat's automatic retry!
        navigatorState.onLine = false
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: false,
            error: {
              code: 'bot/unavailable',
              message: 'The message could not be confirmed saved to disk. Retry with the same requestId.',
              details: { requestId: reqId },
            },
          }),
        }
      }
      throw new TypeError('Failed to fetch')
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'auto retry offline', selectionStart: 18 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(sentIds.length, 2, 'bot/unavailable with details.requestId must auto-retry once')
    assert.equal(sentIds[1], sentIds[0], 'auto-retry must reuse the exact same requestId')
    const failedRows = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))
    assert.equal(failedRows.length, 1, 'offline retry failure must land in FailedSendBar')
    assert.equal(failedRows[0].props['data-phase'], 'delivered-unknown', 'initial delivered-unknown must NEVER downgrade to not-delivered after offline auto-retry')

    // Reconnect and receive durable host send-confirmed with the matching requestId -> must clear FailedSendBar!
    navigatorState.onLine = true
    team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], text: 'auto retry offline', durable: true })
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'durable send-confirmed must clear FailedSendBar once phase stays delivered-unknown')
  } finally {
    navigatorState.onLine = true
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('PR #3128 R49 P2: auto-retry receiving explicit host refusal (bot/read-only) after initial bot/unavailable lands in FailedSendBar as delivered-unknown and clears on durable confirmation without swallowing a new draft', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let mode = 'unavailable-then-readonly'
  const sentIds = []
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      const reqId = body.payload.requestId
      sentIds.push(reqId)
      if (mode === 'unavailable-then-readonly' && sentIds.length === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: false,
            error: {
              code: 'bot/unavailable',
              message: 'The message could not be confirmed saved to disk. Retry with the same requestId.',
              details: { requestId: reqId },
            },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: false,
          error: {
            code: 'bot/read-only',
            message: 'Another DS Bot window is open.',
          },
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    // Case 1: Initial bot/unavailable (delivered-unknown) -> auto-retry gets explicit bot/read-only refusal.
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'first unknown then readonly', selectionStart: 27 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(sentIds.length, 2, 'must auto-retry once with same requestId')
    assert.equal(sentIds[1], sentIds[0])
    const failedRows = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))
    assert.equal(failedRows.length, 1, 'initial delivered-unknown followed by bot/read-only must land in FailedSendBar')
    assert.equal(failedRows[0].props['data-phase'], 'delivered-unknown')
    assert.match(textOf(failedRows[0]), /Another DS Bot window is open/)
    assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '', 'sent draft must move out of composer into FailedSendBar')

    // User types a brand-new draft in the composer; matching durable send-confirmed clears ONLY the old failed row!
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'brand new draft', selectionStart: 15 } })
    tree = inst.render()
    team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], text: 'first unknown then readonly', durable: true })
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'matching durable send-confirmed must clear FailedSendBar')
    assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'brand new draft', 'clearing old FailedSendBar must NEVER swallow new composer draft')

    // Case 2: Single-shot bot/read-only that NEVER entered delivered-unknown stays in composer without FailedSendBar.
    mode = 'readonly-only'
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'pure pre-delivery bot/read-only refusal must stay in composer without FailedSendBar')
    assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'brand new draft')
  } finally {
    navigatorState.onLine = true
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('PR #3128 R50 P1: pure-text FailedSendBar entries survive requestWindowReload into an isolated renderer and fail closed when storage writes throw', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  const makeIsolatedRenderer = (sharedStorage, fetchFn, navState) => {
    const sb = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      Promise,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
      ReadableStream,
      crypto: globalThis.crypto,
      navigator: navState,
      localStorage: sharedStorage,
      URL: {
        createObjectURL: () => `blob:iso-${Math.random().toString(36).slice(2)}`,
        revokeObjectURL: () => {},
      },
      fetch: fetchFn,
      window: {
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      },
      document: {
        hidden: false,
        activeElement: null,
        body: { tagName: 'BODY' },
        documentElement: { tagName: 'HTML', dataset: {} },
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
      },
      require: (name) => {
        if (name === 'react') return React
        if (name === 'react-dom') return { createPortal: node => node }
        throw new Error(`unexpected require: ${name}`)
      },
      module: { exports: {} },
    }
    sb.exports = sb.module.exports
    sb.globalThis = sb
    runInNewContext(outputFiles[0].text, sb)
    return { sb, exports: sb.module.exports }
  }

  const mountFrom = (ChatComp, initialProps) => {
    let props = initialProps
    const fibers = new Map()
    const render = (nextProps) => {
      if (nextProps) props = nextProps
      const effects = []
      const tree = renderTree(React.createElement(ChatComp, props), fibers, 'root', effects)
      for (const run of effects) run()
      return tree
    }
    const unmount = () => {
      for (const fiber of fibers.values()) {
        for (const s of fiber.slots) s?.stop?.()
      }
      fibers.clear()
    }
    return { render, unmount }
  }

  // --- Sub-case A: Offline pre-send pure text -> requestWindowReload -> fresh renderer recovers & retries ---
  {
    const sharedMap = new Map()
    const sharedStorage = {
      getItem: k => (sharedMap.has(k) ? sharedMap.get(k) : null),
      setItem: (k, v) => { sharedMap.set(k, String(v)) },
      removeItem: k => { sharedMap.delete(k) },
    }
    const nav1 = { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' }
    const sentPayloads = []
    const fetch1 = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      if (!nav1.onLine) throw new TypeError('Failed to fetch')
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') sentPayloads.push(body.payload)
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    const r1 = makeIsolatedRenderer(sharedStorage, fetch1, nav1)
    const team1 = makeTeam({ sendImpl: (sid, text, opts = {}) => r1.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst1 = mountFrom(r1.exports.Chat, { sessionId: 'b1', team: team1 })
    try {
      let tree = inst1.render()
      await tick()
      tree = inst1.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'offline pure text draft', selectionStart: 23 } })
      tree = inst1.render()
      assert.ok(sharedMap.get(r1.exports.STORAGE.drafts)?.includes('offline pure text draft'))

      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick()
      await tick()
      tree = inst1.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))[0].props['data-phase'], 'not-delivered')
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '')
      assert.ok(sharedMap.get(r1.exports.STORAGE.failedSends)?.includes('offline pure text draft'), 'failed send must be persisted before clearing composer draft')

      let reloaded = 0
      assert.equal(r1.exports.requestWindowReload({ reload: () => { reloaded += 1 } }), 'reloaded')
      assert.equal(reloaded, 1)
    } finally {
      inst1.unmount()
    }

    // Boot a brand-new isolated renderer with ZERO shared memory, ONLY sharedStorage!
    const nav2 = { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' }
    const retried = []
    const fetch2 = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        retried.push(body.payload)
        return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r2 = makeIsolatedRenderer(sharedStorage, fetch2, nav2)
    const team2 = makeTeam({ sendImpl: (sid, text, opts = {}) => r2.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst2 = mountFrom(r2.exports.Chat, { sessionId: 'b1', team: team2 })
    try {
      let tree = inst2.render()
      await tick()
      tree = inst2.render()
      const rows = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))
      assert.equal(rows.length, 1, 'fresh renderer must hydrate pure-text offline FailedSendBar entry after reload')
      assert.equal(rows[0].props['data-phase'], 'not-delivered')
      assert.match(textOf(rows[0]), /offline pure text draft/)

      const retryBtn = all(rows[0], n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0]
      retryBtn.props.onClick()
      await tick()
      await tick()
      tree = inst2.render()
      assert.equal(retried.length, 1)
      assert.equal(retried[0].text, 'offline pure text draft')
      assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
      assert.equal(sharedMap.has(r2.exports.STORAGE.failedSends), false, 'successful retry must remove persisted recovery record')
    } finally {
      inst2.unmount()
    }
  }

  // --- Sub-case B: bot/unavailable -> bot/read-only -> requestWindowReload -> fresh renderer reconciles on durable receipt ---
  {
    const sharedMap = new Map()
    const sharedStorage = {
      getItem: k => (sharedMap.has(k) ? sharedMap.get(k) : null),
      setItem: (k, v) => { sharedMap.set(k, String(v)) },
      removeItem: k => { sharedMap.delete(k) },
    }
    const sentIds = []
    const fetch1 = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        sentIds.push(body.payload.requestId)
        if (sentIds.length === 1) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/read-only', message: 'Another DS Bot window is open.' } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r1 = makeIsolatedRenderer(sharedStorage, fetch1, { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const inst1 = mountFrom(r1.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r1.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst1.render()
      await tick()
      tree = inst1.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'unknown then readonly survives reload', selectionStart: 37 } })
      tree = inst1.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick()
      await tick()
      await tick()
      tree = inst1.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)
      assert.equal(r1.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
    } finally {
      inst1.unmount()
    }

    const r2 = makeIsolatedRenderer(sharedStorage, fetch1, { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const team2 = makeTeam({ sendImpl: (sid, text, opts = {}) => r2.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst2 = mountFrom(r2.exports.Chat, { sessionId: 'b1', team: team2 })
    try {
      let tree = inst2.render()
      await tick()
      tree = inst2.render()
      const rows = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))
      assert.equal(rows.length, 1, 'fresh renderer must hydrate delivered-unknown entry after reload')
      assert.equal(rows[0].props['data-phase'], 'delivered-unknown')
      assert.match(textOf(rows[0]), /unknown then readonly survives reload/)

      // Typing a new draft + receiving matching durable confirmation clears ONLY the persisted failed entry.
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'after reload draft', selectionStart: 18 } })
      tree = inst2.render()
      team2.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], durable: true })
      await tick()
      tree = inst2.render()
      assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'after reload draft')
      assert.equal(sharedMap.has(r2.exports.STORAGE.failedSends), false)
    } finally {
      inst2.unmount()
    }
  }

  // --- Sub-case C: Storage failure fail-closed (preserves existing durable draft OR blocks silent reload) ---
  {
    // C1: STORAGE.failedSends setItem throws while STORAGE.drafts holds the durable copy -> do NOT clear durable draft!
    const sharedMap = new Map()
    const partialStorage = {
      getItem: k => (sharedMap.has(k) ? sharedMap.get(k) : null),
      setItem: (k, v) => {
        if (k === 'ds-bot:failed-sends') throw new Error('QuotaExceededError')
        sharedMap.set(k, String(v))
      },
      removeItem: k => { sharedMap.delete(k) },
    }
    const fetchNoop = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      throw new TypeError('Failed to fetch')
    }
    const rC1 = makeIsolatedRenderer(partialStorage, fetchNoop, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const instC1 = mountFrom(rC1.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rC1.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = instC1.render()
      await tick()
      tree = instC1.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'keep durable draft copy', selectionStart: 23 } })
      tree = instC1.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick()
      await tick()
      tree = instC1.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'keep durable draft copy', 'when failed-send slot cannot persist, untouched composer draft must not be cleared')
      assert.ok(sharedMap.get(rC1.exports.STORAGE.drafts)?.includes('keep durable draft copy'), 'persisted draft copy must remain intact on disk')
    } finally {
      instC1.unmount()
    }

    // C2: ALL storage writes fail (no durable disk copy anywhere) -> unpersisted guard blocks silent reload!
    const brokenStorage = {
      getItem: () => null,
      setItem: () => { throw new Error('SecurityError') },
      removeItem: () => { throw new Error('SecurityError') },
    }
    const rC2 = makeIsolatedRenderer(brokenStorage, fetchNoop, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const instC2 = mountFrom(rC2.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rC2.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = instC2.render()
      await tick()
      tree = instC2.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'memory only draft', selectionStart: 17 } })
      tree = instC2.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick()
      await tick()
      tree = instC2.render()
      assert.equal(rC2.exports.hasUnpersistedFailedSends(), true)
      assert.equal(rC2.exports.hasUnsentReloadRisk(), true)
      let reloaded = 0
      let blockedReason = null
      const outcome = rC2.exports.requestWindowReload({
        reload: () => { reloaded += 1 },
        onBlocked: (reason) => { blockedReason = reason },
      })
      assert.equal(outcome, 'blocked', 'unpersisted failed send must block silent reload')
      assert.equal(reloaded, 0)
      assert.ok(blockedReason)
    } finally {
      instC2.unmount()
    }
  }
})

test('PR #3128 R50 P2-2: 2x bot/unavailable keeps draft for PR #3063 retry AND clears untouched composer draft on matching durable send-confirmed without swallowing edits', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  const sentIds = []
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      const reqId = body.payload.requestId
      sentIds.push(reqId)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: false,
          error: {
            code: 'bot/unavailable',
            message: 'The message could not be confirmed saved to disk. Retry with the same requestId.',
            details: { requestId: reqId },
          },
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    tree = inst.render()

    // 1) 2x bot/unavailable keeps untouched draft in composer (matching PR #3063).
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'unconfirmed twice', selectionStart: 17 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(sentIds.length, 2)
    assert.equal(sentIds[1], sentIds[0])
    assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'unconfirmed twice')

    // Unrelated durable receipt must NOT clear the draft.
    team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: 'unrelated-req', durable: true })
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'unconfirmed twice')

    // Matching durable send-confirmed MUST clear the untouched stale draft & persisted storage!
    team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], durable: true })
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '', 'matching durable send-confirmed must clear stale bot/unavailable draft')
    assert.equal(JSON.parse(storageMap.get(mod.STORAGE.drafts) ?? '{}').b1, undefined, 'cleared draft must also clear persisted storage')

    // 2) If user edits the composer before durable send-confirmed arrives, new draft must NOT be swallowed!
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'second unconfirmed', selectionStart: 18 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    await tick()
    tree = inst.render()
    const secondReqId = sentIds[2]
    assert.equal(sentIds[3], secondReqId)
    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'brand new user edit', selectionStart: 19 } })
    tree = inst.render()
    team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: secondReqId, durable: true })
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'brand new user edit', 'durable confirmation for earlier draft must never swallow newer edits')
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('PR #3128 R51 P1-1..P1-5 + P2-1..P2-2: restore draft-write failure, cross-window delta merge & unreadable storage, cross-renderer missing attachments, unconfirmed draft reload identity, cross-window draft protection, and pending delete flush', async () => {
  const makeIso = (sharedStorage, fetchFn, navState = { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' }) => {
    const windowListeners = new Map()
    const created = []
    const revoked = []
    const sb = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      Promise,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
      ReadableStream,
      crypto: globalThis.crypto,
      navigator: navState,
      localStorage: sharedStorage,
      URL: {
        createObjectURL: (file) => {
          const url = `blob:r51/${created.length + 1}/${file?.name ?? 'f'}`
          created.push(url)
          return url
        },
        revokeObjectURL: (url) => { revoked.push(url) },
      },
      fetch: fetchFn,
      window: {
        addEventListener(type, fn) {
          if (!windowListeners.has(type)) windowListeners.set(type, new Set())
          windowListeners.get(type).add(fn)
        },
        removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn) },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      },
      document: {
        hidden: false,
        activeElement: null,
        body: { tagName: 'BODY' },
        documentElement: { tagName: 'HTML', dataset: {} },
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
      },
      require: (name) => {
        if (name === 'react') return React
        if (name === 'react-dom') return { createPortal: node => node }
        throw new Error(`unexpected require: ${name}`)
      },
      module: { exports: {} },
    }
    sb.exports = sb.module.exports
    sb.globalThis = sb
    runInNewContext(outputFiles[0].text, sb)
    return {
      sb,
      exports: sb.module.exports,
      created,
      revoked,
      dispatchStorage(key, newValue = null) {
        for (const fn of [...(windowListeners.get('storage') ?? [])]) fn({ key, newValue })
      },
    }
  }
  const mountIso = (ChatComp, initialProps) => {
    let props = initialProps
    const fibers = new Map()
    const render = (nextProps) => {
      if (nextProps) props = nextProps
      const effects = []
      const tree = renderTree(React.createElement(ChatComp, props), fibers, 'root', effects)
      for (const run of effects) run()
      return tree
    }
    const unmount = () => {
      for (const fiber of fibers.values()) {
        for (const s of fiber.slots) s?.stop?.()
      }
      fibers.clear()
    }
    return { render, unmount }
  }
  const snapshotFetch = async (url) => {
    if (String(url).startsWith('api/bot/session')) {
      return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
    }
    throw new TypeError('Failed to fetch')
  }

  // --- R51 P1-1: Restore when STORAGE.drafts rejects writes keeps durable source in STORAGE.failedSends and does not duplicate on retry ---
  {
    const map = new Map()
    let blockDraftWrites = false
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (blockDraftWrites && String(k).startsWith('ds-bot:drafts')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const r1 = makeIso(storage, snapshotFetch, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const inst1 = mountIso(r1.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r1.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst1.render()
      await tick()
      tree = inst1.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'only copy in failed slot', selectionStart: 24 } })
      tree = inst1.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick()
      await tick()
      tree = inst1.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)
      assert.ok(map.get('ds-bot:failed-sends')?.includes('only copy in failed slot'))

      // Now make ONLY ds-bot:drafts reject writes; click Restore TWICE.
      blockDraftWrites = true
      const restoreBtn = () => all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0]
      restoreBtn().props.onClick()
      await tick()
      tree = inst1.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'source failed row must stay when ds-bot:drafts write fails')
      assert.ok(map.get('ds-bot:failed-sends')?.includes('only copy in failed slot'), 'durable failed-send record must NOT be deleted when draft write fails')
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'only copy in failed slot')

      // Second Restore click must NOT duplicate text!
      restoreBtn().props.onClick()
      await tick()
      tree = inst1.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'only copy in failed slot', 'repeated Restore while draft write fails must not duplicate text')

      // Reload guard warns because composer draft write failed, and even if user forces reload,
      // the fresh renderer STILL recovers the durable source record from STORAGE.failedSends!
      assert.equal(r1.exports.requestWindowReload({ reload: () => {} }), 'blocked')
      r1.exports.requestWindowReload({ reload: () => {} })
    } finally {
      inst1.unmount()
    }
    const r2 = makeIso(storage, snapshotFetch)
    const inst2 = mountIso(r2.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r2.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst2.render()
      await tick()
      tree = inst2.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1, 'fresh renderer must still recover durable failed send after draft-write failure')
      // Once ds-bot:drafts recovers, Restore persists the draft and retires the source cleanly.
      blockDraftWrites = false
      all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
      await tick()
      tree = inst2.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 0)
      assert.equal(map.has('ds-bot:failed-sends'), false)
      assert.ok(map.get('ds-bot:drafts')?.includes('only copy in failed slot'))
    } finally {
      inst2.unmount()
    }
  }

  // --- R51 P1-2: Multi-renderer delta merge & unreadable getItem fail-closed ---
  {
    const map = new Map()
    let failBGetItem = false
    const storageA = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const storageB = {
      getItem: (k) => {
        if (failBGetItem && k === 'ds-bot:failed-sends') throw new Error('TransientReadError')
        return map.has(k) ? map.get(k) : null
      },
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const rA = makeIso(storageA, snapshotFetch, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const rB = makeIso(storageB, snapshotFetch, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rB.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      let treeB = instB.render(); await tick(); treeB = instB.render()

      // A fails msg-A on b1.
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'msg from A', selectionStart: 10 } })
      treeA = instA.render()
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); treeA = instA.render()

      // B fails msg-B on b1.
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'msg from B', selectionStart: 10 } })
      treeB = instB.render()
      all(treeB, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); treeB = instB.render()
      assert.equal(JSON.parse(map.get('ds-bot:failed-sends')).b1.length, 2)

      // Reload A (which still has only 1 entry cached in memory!) -> MUST NOT overwrite B's entry!
      assert.equal(rA.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
      assert.equal(JSON.parse(map.get('ds-bot:failed-sends')).b1.length, 2, 'reloading A must never clobber B entry on disk')

      // Reverse: A dismisses msg-A, then stale B adds msg-B2 -> msg-A must NOT resurrect!
      all(treeA, n => n.type === 'button' && n.props?.['aria-label'] === 'Dismiss failed message')[0].props.onClick()
      await tick(); treeA = instA.render()
      assert.equal(JSON.parse(map.get('ds-bot:failed-sends')).b1.length, 1)
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'msg from B2', selectionStart: 11 } })
      treeB = instB.render()
      all(treeB, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); treeB = instB.render()
      const textsOnDisk = JSON.parse(map.get('ds-bot:failed-sends')).b1.map(e => e.text)
      assert.deepEqual(textsOnDisk, ['msg from B', 'msg from B2'], 'stale B adding a new failure must not resurrect A dismissed entry')

      // Unreadable getItem on B while setItem works: B must NOT treat storage as empty and wipe b1!
      failBGetItem = true
      const instB2 = mountIso(rB.exports.Chat, { sessionId: 'b2', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rB.exports.call('send', { sessionId: sid, text, ...opts }) }) })
      try {
        let treeB2 = instB2.render(); await tick(); treeB2 = instB2.render()
        all(treeB2, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'msg on b2 unreadable', selectionStart: 20 } })
        treeB2 = instB2.render()
        all(treeB2, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
        await tick(); await tick(); treeB2 = instB2.render()
        assert.deepEqual(JSON.parse(map.get('ds-bot:failed-sends')).b1.map(e => e.text), ['msg from B', 'msg from B2'], 'unreadable getItem in B must never wipe existing disk entries')
      } finally {
        instB2.unmount()
      }
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // --- R51 P1-3: Attachment-bearing failed send cannot be retried as text-only in another renderer ---
  {
    const map = new Map()
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const bSentPayloads = []
    const fetchB = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') bSentPayloads.push(body.payload)
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    const rA = makeIso(storage, snapshotFetch, { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const rB = makeIso(storage, fetchB, { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rB.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'see attached pic', selectionStart: 16 } })
      const fileInput = all(treeA, n => n.type === 'input' && n.props?.type === 'file')[0]
      fileInput.props.onChange({ target: { files: [{ name: 'shot.png', type: 'image/png', size: 16, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }], value: '' } })
      await tick(); await tick(); treeA = instA.render()
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); treeA = instA.render()

      const origReqId = JSON.parse(map.get('ds-bot:failed-sends')).b1[0].requestId
      assert.equal(JSON.parse(map.get('ds-bot:failed-sends')).b1[0].attachmentCount, 1)
      assert.equal(rA.exports.hasPendingFailedAttachments(), true)
      assert.equal(rA.exports.heldFailedUrls.size, 1)

      // Renderer B opens same chat: sees missing-attachment row with Retry disabled!
      let treeB = instB.render(); await tick(); treeB = instB.render()
      const rowsB = all(treeB, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))
      assert.equal(rowsB.length, 1)
      assert.equal(rowsB[0].props['data-missing-attachments'], '1')
      const retryBtnB = all(rowsB[0], n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0]
      assert.equal(retryBtnB.props.disabled, true, 'Retry must be disabled when original attachments are unavailable in this window')
      retryBtnB.props.onClick()
      await tick()
      assert.equal(bSentPayloads.length, 0, 'clicking Retry on missing-attachment row must NOT send a 0-attachment RPC')

      // Restoring in B puts text in composer WITHOUT reusing A requestId; sending uses a NEW requestId, and A releases held URL on storage sync!
      all(rowsB[0], n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
      await tick(); treeB = instB.render()
      all(treeB, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick()
      assert.equal(bSentPayloads.length, 1)
      assert.notEqual(bSentPayloads[0].requestId, origReqId, 'restored incomplete message must NOT reuse original attachment requestId')

      rA.dispatchStorage('ds-bot:failed-sends', null)
      assert.equal(rA.exports.heldFailedUrls.size, 0, 'owner window must release held preview URL when shared entry is retired')
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // --- R51 P1-4 + P1-5: Unconfirmed draft requestId survives reload (2x bot/unavailable & Restore->Reload) AND cross-window durable receipt never wipes B draft ---
  {
    const map = new Map()
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const sentIds = []
    let failUnavailable = true
    const fetchUnavail = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        sentIds.push(body.payload.requestId)
        if (failUnavailable) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }

    // 1) 2x bot/unavailable -> reload -> durable send-confirmed clears reloaded draft!
    const r1 = makeIso(storage, fetchUnavail)
    const inst1 = mountIso(r1.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r1.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst1.render(); await tick(); tree = inst1.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'reload keeps id', selectionStart: 15 } })
      tree = inst1.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst1.render()
      assert.equal(sentIds.length, 2)
      assert.equal(r1.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
    } finally {
      inst1.unmount()
    }
    const origId1 = sentIds[0]

    // Fresh renderer 2 clicks Send without editing -> MUST reuse origId1!
    const r2 = makeIso(storage, fetchUnavail)
    const team2 = makeTeam({ sendImpl: (sid, text, opts = {}) => r2.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst2 = mountIso(r2.exports.Chat, { sessionId: 'b1', team: team2 })
    try {
      let tree = inst2.render(); await tick(); tree = inst2.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'reload keeps id')
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst2.render()
      assert.equal(sentIds[2], origId1, 'reloaded untouched bot/unavailable draft must reuse original requestId on resend')

      // Durable send-confirmed with origId1 in fresh renderer 2 clears composer & storage!
      team2.emitFeed('send-confirmed', { sessionId: 'b1', requestId: origId1, durable: true })
      await tick(); tree = inst2.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '', 'durable send-confirmed after reload must clear untouched unconfirmed draft')
      assert.equal(JSON.parse(map.get('ds-bot:drafts') ?? '{}').b1, undefined)
    } finally {
      inst2.unmount()
    }

    // 1b) delivered-unknown FailedSendBar -> Restore to input -> reload -> resend keeps original requestId; edit starts new ID!
    {
      const restoreIds = []
      let step = 0
      const fetchRestoreReload = async (url, init) => {
        if (String(url).startsWith('api/bot/session')) {
          return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
        }
        const body = JSON.parse(init.body)
        if (body.endpoint === 'send') {
          restoreIds.push(body.payload.requestId)
          step += 1
          if (step === 1) {
            return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
          }
          if (step === 2) {
            return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/read-only', message: 'Another DS Bot window is open.' } }) }
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
      }
      const rR1 = makeIso(storage, fetchRestoreReload)
      const instR1 = mountIso(rR1.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rR1.exports.call('send', { sessionId: sid, text, ...opts }) }) })
      try {
        let tree = instR1.render(); await tick(); tree = instR1.render()
        all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'restore then reload', selectionStart: 19 } })
        tree = instR1.render()
        all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
        await tick(); await tick(); await tick(); tree = instR1.render()
        assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)
        all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
        await tick(); tree = instR1.render()
        assert.equal(rR1.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
      } finally {
        instR1.unmount()
      }
      const rR2 = makeIso(storage, fetchRestoreReload)
      const instR2 = mountIso(rR2.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rR2.exports.call('send', { sessionId: sid, text, ...opts }) }) })
      try {
        let tree = instR2.render(); await tick(); tree = instR2.render()
        assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'restore then reload')
        all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
        await tick(); await tick(); tree = instR2.render()
        assert.equal(restoreIds.length, 3)
        assert.equal(restoreIds[2], restoreIds[0], 'restored delivered-unknown draft must preserve original requestId across reload')
      } finally {
        instR2.unmount()
      }
    }

    // 2) Cross-window P1-5: A has 2x bot/unavailable; B writes new draft to shared storage; durable receipt in A must NOT wipe B's draft on disk!
    sentIds.length = 0
    const rA = makeIso(storage, fetchUnavail)
    const teamA = makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) })
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: teamA })
    const rB = makeIso(storage, fetchUnavail)
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rB.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'old draft from A', selectionStart: 16 } })
      treeA = instA.render()
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); treeA = instA.render()
      const reqIdA = sentIds[0]

      let treeB = instB.render(); await tick(); treeB = instB.render()
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'brand new draft from B', selectionStart: 22 } })
      treeB = instB.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'brand new draft from B')

      // Deliver A's durable send-confirmed ONLY to A: A clears A's local view, shared storage keeps B's draft!
      teamA.emitFeed('send-confirmed', { sessionId: 'b1', requestId: reqIdA, durable: true })
      await tick(); treeA = instA.render()
      assert.equal(all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '')
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'brand new draft from B', 'A durable confirmation must NEVER erase B newer draft in shared storage')
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // --- R51 P2-1: Transient removeItem failure on Dismiss retries pending delete on reload so entry never resurrects ---
  {
    const map = new Map()
    let failRemove = false
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: (k) => {
        if (failRemove && k === 'ds-bot:failed-sends') throw new Error('TransientRemoveError')
        map.delete(k)
      },
    }
    const r1 = makeIso(storage, snapshotFetch, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const inst1 = mountIso(r1.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r1.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst1.render(); await tick(); tree = inst1.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'dismiss me once', selectionStart: 15 } })
      tree = inst1.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); tree = inst1.render()
      assert.equal(JSON.parse(map.get('ds-bot:failed-sends')).b1.length, 1)

      failRemove = true
      all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Dismiss failed message')[0].props.onClick()
      await tick(); tree = inst1.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 0)
      assert.equal(map.has('ds-bot:failed-sends'), true, 'disk still holds old record while removeItem failed')

      // Recover removeItem and trigger reload -> flushFailedSends commits pending delete even though in-memory map is empty!
      failRemove = false
      assert.equal(r1.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
      assert.equal(map.has('ds-bot:failed-sends'), false, 'reload flush must commit queued delete once storage recovers')
    } finally {
      inst1.unmount()
    }
    const r2 = makeIso(storage, snapshotFetch)
    const inst2 = mountIso(r2.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r2.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst2.render(); await tick(); tree = inst2.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 0, 'dismissed entry must never resurrect after reload')
    } finally {
      inst2.unmount()
    }
  }
})

test('PR #3128 R52 P1-1..P1-5 + P2-1..P2-2: snapshot restore & next keystroke, interleaved concurrent failed-send writes, attachment draft reload ID guard, late RPC success vs B draft, unpersisted composer reload guard, stale retry update after B dismiss, and conditional clear retry', async () => {
  const makeIso = (sharedStorage, fetchFn, navState = { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' }) => {
    const windowListeners = new Map()
    const sb = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      Promise,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
      ReadableStream,
      crypto: globalThis.crypto,
      navigator: navState,
      localStorage: sharedStorage,
      URL: {
        createObjectURL: () => `blob:r52/${Math.random().toString(36).slice(2)}`,
        revokeObjectURL: () => {},
      },
      fetch: fetchFn,
      window: {
        addEventListener(type, fn) {
          if (!windowListeners.has(type)) windowListeners.set(type, new Set())
          windowListeners.get(type).add(fn)
        },
        removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn) },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      },
      document: {
        hidden: false,
        activeElement: null,
        body: { tagName: 'BODY' },
        documentElement: { tagName: 'HTML', dataset: {} },
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
      },
      require: (name) => {
        if (name === 'react') return React
        if (name === 'react-dom') return { createPortal: node => node }
        throw new Error(`unexpected require: ${name}`)
      },
      module: { exports: {} },
    }
    sb.exports = sb.module.exports
    sb.globalThis = sb
    runInNewContext(outputFiles[0].text, sb)
    return {
      sb,
      exports: sb.module.exports,
      dispatchStorage(key, newValue = null) {
        for (const fn of [...(windowListeners.get('storage') ?? [])]) fn({ key, newValue })
      },
    }
  }
  const mountIso = (ChatComp, initialProps) => {
    let props = initialProps
    const fibers = new Map()
    const render = (nextProps) => {
      if (nextProps) props = nextProps
      const effects = []
      const tree = renderTree(React.createElement(ChatComp, props), fibers, 'root', effects)
      for (const run of effects) run()
      return tree
    }
    const unmount = () => {
      for (const fiber of fibers.values()) {
        for (const s of fiber.slots) s?.stop?.()
      }
      fibers.clear()
    }
    return { render, unmount }
  }
  const makeUnavailReadonlyFetch = (sentIds) => async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentIds.push(body.payload.requestId)
      if (sentIds.length === 1) {
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/read-only', message: 'Read only' } }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  // --- R52 P1-1a + P1-1b: Edited draft after failed Restore merges without old requestId; unedited 2nd Restore does not swallow next keystroke ---
  {
    const map = new Map()
    let blockDraftWrites = false
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (blockDraftWrites && String(k).startsWith('ds-bot:drafts')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const sentIds = []
    const r = makeIso(storage, makeUnavailReadonlyFetch(sentIds))
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'original failed msg', selectionStart: 19 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 1)

      // 1a) Fail draft write -> Restore -> replace text with completely different new draft -> recover write -> Restore again!
      blockDraftWrites = true
      all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
      await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'completely different new draft', selectionStart: 30 } })
      tree = inst.render()
      blockDraftWrites = false
      all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
      await tick(); tree = inst.render()
      const savedEntry = JSON.parse(map.get('ds-bot:drafts')).b1
      assert.ok(savedEntry.text.includes('completely different new draft'), 'new draft text must be kept')
      assert.ok(savedEntry.text.includes('original failed msg'), 'original failed message must NOT be silently dropped when retiring source')
      assert.equal(savedEntry.pendingSend, undefined, 'edited/merged draft must NEVER inherit old pendingSend.requestId')
    } finally {
      inst.unmount()
    }

    // 1b) Unedited 2nd Restore succeeds -> immediate next keystroke MUST persist (no dangling skipNextSaveRef)!
    map.clear()
    const sentIds2 = []
    const r2 = makeIso(storage, makeUnavailReadonlyFetch(sentIds2))
    const inst2 = mountIso(r2.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r2.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst2.render(); await tick(); tree = inst2.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'unedited restore', selectionStart: 16 } })
      tree = inst2.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst2.render()
      blockDraftWrites = true
      all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
      await tick(); tree = inst2.render()
      blockDraftWrites = false
      all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
      await tick(); tree = inst2.render()
      assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card')).length, 0)
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'unedited restore!', selectionStart: 17 } })
      tree = inst2.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'unedited restore!', 'next keystroke right after successful retry-Restore must persist immediately')
    } finally {
      inst2.unmount()
    }
  }

  // --- R52 P1-2: Deterministic interleaved concurrent writes on shared failed-sends storage lose ZERO rows ---
  {
    const map = new Map()
    let interleaveOnAGet = true
    let interleaveOnASet = false
    const makeBaseStorage = () => ({
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    })
    const storageB = makeBaseStorage()
    const offlineFetch = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      throw new TypeError('Failed to fetch')
    }
    const rB = makeIso(storageB, offlineFetch, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const triggerBWrite = (id, text) => {
      rB.exports.pendingFailedByChat.delete('b1')
      // Use real exported upsert via failed-send-bar / drafts path through Chat or setFailedSendsForChat
      const list = [...(rB.exports.pendingFailedByChat.get('b1') ?? []), { id, text, rawText: text, items: [], phase: 'not-delivered', error: 'offline', transport: true }]
      rB.exports.pendingFailedByChat.set('b1', list)
      // Simulate real renderer B committing via direct storage write of B's record + manifest
      const bRec = { id, text, rawText: text, phase: 'not-delivered', error: 'offline', transport: true }
      storageB.setItem(`ds-bot:failed-sends:rec:${id}`, JSON.stringify({ chatKey: 'b1', entry: bRec }))
      storageB.setItem('ds-bot:failed-sends:__last', id)
      const cur = JSON.parse(storageB.getItem('ds-bot:failed-sends') ?? '{}')
      cur.b1 = [...(cur.b1 ?? []), bRec]
      storageB.setItem('ds-bot:failed-sends', JSON.stringify(cur))
    }
    const storageA = {
      getItem: (k) => {
        const val = map.has(k) ? map.get(k) : null
        if (interleaveOnAGet && k === 'ds-bot:failed-sends') {
          interleaveOnAGet = false
          triggerBWrite('fail-b-during-get', 'from B during A getItem')
        }
        return val
      },
      setItem: (k, v) => {
        if (interleaveOnASet && k === 'ds-bot:failed-sends') {
          interleaveOnASet = false
          triggerBWrite('fail-b-during-set', 'from B during A setItem')
        }
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const rA = makeIso(storageA, offlineFetch, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = instA.render(); await tick(); tree = instA.render()
      // Interleave during A's getItem:
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'from A1', selectionStart: 7 } })
      tree = instA.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); tree = instA.render()
      const texts1 = JSON.parse(map.get('ds-bot:failed-sends')).b1.map(e => e.text)
      assert.ok(texts1.includes('from A1') && texts1.includes('from B during A getItem'), `both A1 and B must survive getItem interleaving, got ${JSON.stringify(texts1)}`)

      // Interleave during A's setItem:
      interleaveOnASet = true
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'from A2', selectionStart: 7 } })
      tree = instA.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); tree = instA.render()
      const texts2 = JSON.parse(map.get('ds-bot:failed-sends')).b1.map(e => e.text)
      assert.ok(texts2.includes('from A2') && texts2.includes('from B during A setItem'), `both A2 and B must survive setItem interleaving, got ${JSON.stringify(texts2)}`)
    } finally {
      instA.unmount()
    }
  }

  // --- R52 P1-3: Attachment-bearing 2x bot/unavailable draft must NEVER reuse old requestId after reload loses attachment ---
  {
    const map = new Map()
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const sentPayloads = []
    let failUnavail = true
    const fetchAtt = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        sentPayloads.push(body.payload)
        if (failUnavail) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r1 = makeIso(storage, fetchAtt)
    const inst1 = mountIso(r1.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r1.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst1.render(); await tick(); tree = inst1.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'look at this image', selectionStart: 18 } })
      const picker = all(tree, n => n.type === 'input' && n.props?.type === 'file')[0]
      picker.props.onChange({ target: { files: [{ name: 'pic.png', type: 'image/png', size: 16, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }], value: '' } })
      await tick(); await tick(); tree = inst1.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst1.render()
      assert.equal(sentPayloads.length, 2)
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.pendingSend.attachmentCount, 1)
    } finally {
      inst1.unmount()
    }
    const origAttReqId = sentPayloads[0].requestId

    // Fresh renderer after confirmed reload has text-only (0 attachments): clicking Send MUST use a NEW requestId!
    failUnavail = false
    const r2 = makeIso(storage, fetchAtt)
    const inst2 = mountIso(r2.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r2.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst2.render(); await tick(); tree = inst2.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'look at this image')
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); tree = inst2.render()
      assert.equal(sentPayloads.length, 3)
      assert.notEqual(sentPayloads[2].requestId, origAttReqId, 'reloaded text-only send after losing attachment must NOT reuse attachment requestId')
    } finally {
      inst2.unmount()
    }
  }

  // --- R52 P1-4: Succeeding 3rd retry in A must NOT wipe B's newer draft saved to shared storage ---
  {
    const map = new Map()
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    let attempt = 0
    let releaseThird = null
    const sentIds = []
    const fetchA = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        attempt += 1
        sentIds.push(body.payload.requestId)
        if (attempt <= 2) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
        }
        await new Promise(resolve => { releaseThird = resolve })
        return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const rA = makeIso(storage, fetchA)
    const teamA = makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) })
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: teamA })
    const rB = makeIso(storage, fetchA)
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rB.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'A old draft', selectionStart: 11 } })
      treeA = instA.render()
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); treeA = instA.render()

      // Start 3rd retry in A (held in-flight).
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); treeA = instA.render()
      assert.equal(typeof releaseThird, 'function')

      // B writes a newer draft to shared storage.
      let treeB = instB.render(); await tick(); treeB = instB.render()
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'B newer draft', selectionStart: 13 } })
      treeB = instB.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'B newer draft')

      // Durable receipt arrives in A, THEN 3rd RPC resolves ok:true -> B's draft MUST remain intact!
      teamA.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], durable: true })
      await tick(); treeA = instA.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'B newer draft')
      releaseThird()
      await tick(); await tick(); treeA = instA.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'B newer draft', 'succeeding retry in A must never wipe B newer draft on disk')
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // --- R52 P1-5: 2x bot/unavailable pure-text draft kept in composer when storage rejects writes must block silent reload ---
  {
    const brokenStorage = {
      getItem: () => null,
      setItem: () => { throw new Error('SecurityError') },
      removeItem: () => { throw new Error('SecurityError') },
    }
    const fetchUnavail = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
    }
    const r = makeIso(brokenStorage, fetchUnavail)
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'unsaved unavailable draft', selectionStart: 25 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst.render()
      assert.equal(r.exports.hasUnsentReloadRisk(), true, 'unpersisted composer text draft must arm reload guard')
      let reloaded = 0
      let blockedReason = null
      const outcome = r.exports.requestWindowReload({ reload: () => { reloaded += 1 }, onBlocked: reason => { blockedReason = reason } })
      assert.equal(outcome, 'blocked')
      assert.equal(reloaded, 0)
      assert.match(String(blockedReason), /Unsent messages could not be saved/)
    } finally {
      inst.unmount()
    }
  }

  // --- R52 P2-1: Pending retry update in A must NEVER resurrect a row Dismissed by B ---
  {
    const map = new Map()
    let failASet = false
    const storageA = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (failASet && k.startsWith('ds-bot:failed-sends')) throw new Error('TransientWriteError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const storageB = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const navA = { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' }
    const failFetch = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      if (!navA.onLine) throw new TypeError('Failed to fetch')
      return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/read-only', message: 'Still refused' } }) }
    }
    const rA = makeIso(storageA, failFetch, navA)
    const rB = makeIso(storageB, failFetch, { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rB.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'dismissed in B', selectionStart: 14 } })
      treeA = instA.render()
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); treeA = instA.render()
      assert.equal(JSON.parse(map.get('ds-bot:failed-sends')).b1.length, 1)

      // A retries online while A's storage writes fail -> queues an `update` op.
      rA.sb.navigator.onLine = true
      failASet = true
      all(treeA, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0].props.onClick()
      await tick(); await tick(); treeA = instA.render()

      // B dismisses the row cleanly on disk!
      let treeB = instB.render(); await tick(); treeB = instB.render()
      all(treeB, n => n.type === 'button' && n.props?.['aria-label'] === 'Dismiss failed message')[0].props.onClick()
      await tick(); treeB = instB.render()
      assert.equal(map.has('ds-bot:failed-sends'), false)

      // Notify A of storage event, recover A's storage writes, reload A -> row must NOT resurrect!
      rA.dispatchStorage('ds-bot:failed-sends', null)
      failASet = false
      assert.equal(rA.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
      assert.equal(map.has('ds-bot:failed-sends'), false, 'stale retry update in A must never resurrect a row dismissed by B')
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // --- R52 P2-2: Transient draft-clear write failure on durable send-confirmed retries conditionally on reload ---
  {
    const map = new Map()
    let blockDraftWrites = false
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (blockDraftWrites && String(k).startsWith('ds-bot:drafts')) throw new Error('TransientQuotaError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const sentIds = []
    const fetchUnavail = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        sentIds.push(body.payload.requestId)
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r = makeIso(storage, fetchUnavail)
    const team = makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'confirmed while disk locked', selectionStart: 27 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'confirmed while disk locked')

      // Block draft writes temporarily while durable send-confirmed arrives -> composer clears, disk still has old draft.
      blockDraftWrites = true
      team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], durable: true })
      await tick(); tree = inst.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '')
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'confirmed while disk locked')

      // Recover draft writes and reload -> flushDrafts() commits queued conditional clear!
      blockDraftWrites = false
      assert.equal(r.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
      assert.equal(JSON.parse(map.get('ds-bot:drafts') ?? '{}').b1, undefined, 'queued conditional clear must delete confirmed stale draft once storage recovers')
    } finally {
      inst.unmount()
    }
  }

  // --- R53 P1-1a: RPC success with residual unsent quote in A must NEVER overwrite B's newer draft (mounted & unmounted) ---
  for (const unmountA of [false, true]) {
    const map = new Map()
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    let resolveSendA = null
    const fetchA = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        return new Promise((resolve) => {
          resolveSendA = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: { id: 'm-a' } }) })
        })
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const rA = makeIso(storage, fetchA)
    const rB = makeIso(storage, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    const teamA = makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) })
    const teamB = makeTeam()
    const insertQuoteRefA = { current: null }
    const insertQuoteRefB = { current: null }
    const composerProps = (team, insertQuoteRef, onSend) => ({
      activeSessionId: 'b1',
      viewedSessionId: 'b1',
      botId: 'b1',
      isRoom: false,
      isClassic: false,
      name: 'Bot',
      locked: false,
      waitingForModel: false,
      readOnly: false,
      viewingSubagent: false,
      dmWriting: false,
      pendingQueue: [],
      insertQuoteRef,
      runningRef: { current: false },
      onSend,
      actions: team.actions,
      hooks: team.hooks,
      feed: team.feed,
    })
    const instA = mountIso(rA.exports.ComposerArea, composerProps(teamA, insertQuoteRefA, (text, _items, opts) => teamA.actions.send('b1', text, opts)))
    const instB = mountIso(rB.exports.ComposerArea, composerProps(teamB, insertQuoteRefB, async () => ({})))
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      let treeB = instB.render(); await tick(); treeB = instB.render()

      // A types 'msg A' and sends (RPC stays pending).
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'msg A', selectionStart: 5 } })
      treeA = instA.render()
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); treeA = instA.render()
      assert.equal(typeof resolveSendA, 'function')

      // While RPC is pending, A adds a follow-up quote (NOT part of the sent RPC).
      assert.equal(insertQuoteRefA.current('Follow-up quote from A', 'note A'), true)
      await tick(); treeA = instA.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.quotes[0].quote, 'Follow-up quote from A')

      if (unmountA) instA.unmount()

      // B writes a newer draft + quote into the shared storage slot.
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'msg B', selectionStart: 5 } })
      treeB = instB.render()
      assert.equal(insertQuoteRefB.current('Quote from B', 'note B'), true)
      await tick(); treeB = instB.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'msg B')
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.quotes[0].quote, 'Quote from B')

      // A's RPC resolves success -> B's text AND quote MUST remain 100% intact on disk!
      resolveSendA()
      await tick(); await tick()
      if (!unmountA) treeA = instA.render()
      const diskAfter = JSON.parse(map.get('ds-bot:drafts')).b1
      assert.equal(diskAfter.text, 'msg B', `unmountA=${unmountA}: A residual acknowledge must not overwrite B text`)
      assert.equal(diskAfter.quotes.length, 1, `unmountA=${unmountA}: A residual acknowledge must not overwrite B quotes`)
      assert.equal(diskAfter.quotes[0].quote, 'Quote from B')
    } finally {
      if (!unmountA) instA.unmount()
      instB.unmount()
    }
  }

  // --- R53 P2-1: 2P-Set tombstones prevent concurrent Dismiss resurrection (both raced update & unrelated stale-manifest create) ---
  {
    const map = new Map()
    const makeFullStorage = (hooks = {}) => ({
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: (k) => {
        hooks.onGet?.(k)
        return map.has(k) ? map.get(k) : null
      },
      setItem: (k, v) => {
        hooks.onSet?.(k, v)
        map.set(k, String(v))
      },
      removeItem: (k) => {
        hooks.onRemove?.(k)
        map.delete(k)
      },
    })

    // (i) B dismisses id1 AFTER A's update existence check passed, right before A writes rec:id1.
    let raceInjected = false
    const rawStorage = makeFullStorage()
    const rA = makeIso(makeFullStorage({
      onSet: (k) => {
        if (!raceInjected && k === 'ds-bot:failed-sends:rec:fail-race-1') {
          raceInjected = true
          rB.exports.deleteFailedSend('b1', 'fail-race-1', { storage: rawStorage })
        }
      },
    }), async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    const rB = makeIso(rawStorage, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    rA.exports.upsertFailedSend('b1', { id: 'fail-race-1', requestId: 'req-r1', text: 'first', rawText: 'first', phase: 'not-delivered', transport: true, error: 'err1', time: 1 }, { storage: rawStorage, create: true })
    rA.exports.upsertFailedSend('b1', { id: 'fail-race-1', requestId: 'req-r1', text: 'first', rawText: 'first', phase: 'not-delivered', transport: true, error: 'err2', time: 2 }, { create: false })
    assert.equal(raceInjected, true)
    const cold1 = makeIso(rawStorage, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    assert.deepEqual(Array.from(cold1.exports.getFailedSends('b1', rawStorage)), [], 'concurrent Dismiss during update must never resurrect dismissed row')

    // (ii) B dismisses id2 while A commits an unrelated new record id3 with a stale manifest snapshot.
    map.clear()
    let createRaceInjected = false
    const rA2 = makeIso(makeFullStorage({
      onSet: (k) => {
        if (!createRaceInjected && k === 'ds-bot:failed-sends:rec:fail-new-3') {
          createRaceInjected = true
          rB2.exports.deleteFailedSend('b1', 'fail-old-2', { storage: rawStorage })
        }
      },
    }), async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    const rB2 = makeIso(rawStorage, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    rB2.exports.upsertFailedSend('b1', { id: 'fail-old-2', requestId: 'req-r2', text: 'old', rawText: 'old', phase: 'not-delivered', transport: true, error: 'err', time: 1 }, { storage: rawStorage, create: true })
    rA2.exports.upsertFailedSend('b1', { id: 'fail-new-3', requestId: 'req-r3', text: 'new', rawText: 'new', phase: 'not-delivered', transport: true, error: 'err', time: 2 }, { create: true })
    assert.equal(createRaceInjected, true)
    const cold2 = makeIso(rawStorage, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    assert.deepEqual(Array.from(cold2.exports.getFailedSends('b1', rawStorage), x => x.id), ['fail-new-3'], 'stale manifest from unrelated create must never resurrect row dismissed by B')
  }

  // --- R54 P1-2: Stale RPC success never cancels recovery of a newer unpersisted edit (reload persists or blocks) ---
  for (const recoverBeforeReload of [true, false]) {
    const map = new Map()
    let denyDraftWrites = true
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denyDraftWrites && String(k).startsWith('ds-bot:drafts')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    let resolveFirst = null
    const fetchFirst = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        return new Promise((resolve) => {
          resolveFirst = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: { id: 'm1' } }) })
        })
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r = makeIso(storage, fetchFirst)
    const team = makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      // Type & send first draft while storage rejects writes -> RPC stays pending.
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'first sent draft', selectionStart: 16 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); tree = inst.render()
      assert.equal(typeof resolveFirst, 'function')

      // Edit to second draft while storage STILL rejects writes.
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'second newer edit', selectionStart: 17 } })
      tree = inst.render()
      assert.equal(r.exports.hasUnsentReloadRisk(), true)

      if (recoverBeforeReload) denyDraftWrites = false
      // First RPC resolves success -> must NOT cancel second edit's pending retry or reload risk!
      resolveFirst()
      await tick(); await tick(); tree = inst.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'second newer edit')
      assert.equal(r.exports.hasUnsentReloadRisk(), true, `recover=${recoverBeforeReload}: first RPC success must keep second edit flagged until persisted`)

      if (recoverBeforeReload) {
        assert.equal(r.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
        assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'second newer edit', 'reload flush must persist second newer edit once storage recovered')
      } else {
        let blocked = null
        assert.equal(r.exports.requestWindowReload({ reload: () => {}, onBlocked: msg => { blocked = msg } }), 'blocked')
        assert.match(String(blocked), /could not be saved/)
      }
    } finally {
      inst.unmount()
    }
  }

  // --- R54 P2-1: Double tombstone quota failure returns false on Dismiss, retains pending delete, and cleans up on recovery ---
  {
    const map = new Map()
    let failTombstone = false
    const makeStorage = (rejectDel) => ({
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (rejectDel() && String(k).startsWith('ds-bot:failed-sends:del:')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    })
    const lsB = makeStorage(() => failTombstone)
    const lsClean = makeStorage(() => false)
    const rB = makeIso(lsB, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    const rA = makeIso(lsClean, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    rB.exports.upsertFailedSend('b1', { id: 'fail-tomb-1', requestId: 'req-t1', text: 'dismissed', rawText: 'dismissed', phase: 'not-delivered', transport: true, error: 'err', time: 1 }, { storage: lsClean, create: true })
    failTombstone = true
    const dismissOk = rB.exports.deleteFailedSend('b1', 'fail-tomb-1', { storage: lsB })
    assert.equal(dismissOk, false, 'failed tombstone write must NOT report Dismiss as persisted')
    // Even if A writes an unrelated record, once B recovers and flushes, fail-tomb-1 is permanently tombstoned.
    rA.exports.upsertFailedSend('b1', { id: 'fail-unrel-2', requestId: 'req-t2', text: 'unrelated', rawText: 'unrelated', phase: 'not-delivered', transport: true, error: 'err', time: 2 }, { storage: lsClean, create: true })
    failTombstone = false
    assert.equal(rB.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
    const cold = makeIso(lsClean, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }))
    assert.deepEqual(Array.from(cold.exports.getFailedSends('b1', lsClean), x => x.id), ['fail-unrel-2'])
  }

  // --- R55 P1-2: Disk holds persisted first draft with pendingSend -> deny writes -> edit second -> recover -> send-confirmed for first keeps second edit recoverable ---
  {
    const map = new Map()
    let denyDraftWrites = false
    const storage = {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denyDraftWrites && String(k).startsWith('ds-bot:drafts')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const sentIds = []
    const fetchUnavail = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        sentIds.push(body.payload.requestId)
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: body.payload.requestId } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r = makeIso(storage, fetchUnavail)
    const team = makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'first on disk', selectionStart: 13 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.pendingSend.requestId, sentIds[0])

      // Deny draft writes and edit to second draft -> reload risk is true while disk still holds first draft!
      denyDraftWrites = true
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'second unsaved edit', selectionStart: 19 } })
      tree = inst.render()
      assert.equal(r.exports.hasUnsentReloadRisk(), true)

      // Restore write permission and deliver durable send-confirmed for first draft -> clears first draft on disk,
      // MUST keep second edit flagged and flush it on reload!
      denyDraftWrites = false
      team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], durable: true })
      await tick(); tree = inst.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'second unsaved edit')
      assert.equal(r.exports.hasUnsentReloadRisk(), true, 'confirming old persisted draft must keep newer unpersisted edit guarded')

      assert.equal(r.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'second unsaved edit', 'reload flush must persist second edit after migrated baseline')
    } finally {
      inst.unmount()
    }
  }

  // --- R55 P2-1: Persistent tombstone failure on Dismiss surfaces error & blocks silent reload until persisted ---
  {
    const map = new Map()
    let denyTombstone = false
    const storage = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denyTombstone && String(k).startsWith('ds-bot:failed-sends:del:')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const offlineFetch = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      throw new TypeError('Failed to fetch')
    }
    const r = makeIso(storage, offlineFetch, { onLine: false, platform: 'MacIntel', userAgent: 'Mozilla/5.0' })
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'dismiss fail persist', selectionStart: 20 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); tree = inst.render()
      assert.equal(JSON.parse(map.get('ds-bot:failed-sends')).b1.length, 1)

      denyTombstone = true
      all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Dismiss failed message')[0].props.onClick()
      await tick(); tree = inst.render()
      assert.ok(all(tree, n => n.props?.className === 'dsb-composer-error').length > 0, 'failed tombstone Dismiss must surface visible error')
      let blocked = null
      assert.equal(r.exports.requestWindowReload({ reload: () => {}, onBlocked: msg => { blocked = msg } }), 'blocked', 'reload must block while pending failed-send delete has not persisted')
      assert.ok(blocked)

      // Once tombstone writes recover, reload commits pending delete and reloads cleanly without resurrecting!
      denyTombstone = false
      assert.equal(r.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
      const cold = makeIso(storage, offlineFetch)
      assert.deepEqual(Array.from(cold.exports.getFailedSends('b1', storage)), [])
    } finally {
      inst.unmount()
    }
  }

  // --- R56 P1-2: Editing first -> middle -> back to identical first during write denial must NOT be swallowed by old send-confirmed ---
  {
    const map = new Map()
    let denyDraftWrites = false
    const storage = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denyDraftWrites && String(k).startsWith('ds-bot:drafts')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => {
        if (denyDraftWrites && String(k).startsWith('ds-bot:drafts')) throw new Error('QuotaExceededError')
        map.delete(k)
      },
    }
    const sentIds = []
    const unavailFetch = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        sentIds.push(body.payload.requestId)
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'unavailable', details: { requestId: body.payload.requestId } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r = makeIso(storage, unavailFetch)
    const team = makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'first same text', selectionStart: 15 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst.render()
      assert.ok(sentIds.length >= 1)

      // Deny draft writes, edit to middle text, then edit BACK to identical first text (unsent!).
      denyDraftWrites = true
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'middle text', selectionStart: 11 } })
      tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'first same text', selectionStart: 15 } })
      tree = inst.render()
      assert.equal(r.exports.hasUnsentReloadRisk(), true)
      assert.equal(r.exports.requestWindowReload({ reload: () => {} }), 'blocked', 'still-denied same-text re-edit must block silent reload')

      // Recover storage and deliver durable send-confirmed for original first send!
      denyDraftWrites = false
      team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], durable: true })
      await tick(); tree = inst.render()
      assert.equal(
        all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value,
        'first same text',
        'old send-confirmed must NEVER clear re-edited identical composer text',
      )
      assert.equal(r.exports.hasUnsentReloadRisk(), true, 're-edited identical text must remain guarded until flushed')

      assert.equal(r.exports.requestWindowReload({ reload: () => {} }), 'reloaded')
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'first same text', 'reload must persist latest text, NOT stale middle text or empty')
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.pendingSend, undefined, 're-edited text must not keep old pendingSend')
    } finally {
      inst.unmount()
    }
  }

  // --- R57 P1-4: Slot-only reject on pendingSend -> flushDrafts attaches identity -> matching send-confirmed clears BOTH UI and disk ---
  {
    const map = new Map()
    let denySlotOnly = false
    const storage = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denySlotOnly && String(k).startsWith('ds-bot:drafts:slot:')) throw new Error('SlotQuotaError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const sentIds = []
    const unavailFetch = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        sentIds.push(body.payload.requestId)
        denySlotOnly = true
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'unavailable', details: { requestId: body.payload.requestId } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r = makeIso(storage, unavailFetch)
    const team = makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'slot retry confirm', selectionStart: 18 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst.render()
      assert.ok(sentIds.length >= 1)
      assert.equal(r.exports.hasUnsentReloadRisk(), true, 'failed pendingSend slot write must flag reload risk')

      // Storage recovers and flushDrafts attaches pendingSend (via rev-scoped sidecar).
      denySlotOnly = false
      r.exports.flushDrafts(storage)
      assert.equal(r.exports.hasUnsentReloadRisk(), false, 'flushDrafts must attach pendingSend and clear risk')
      const midCold = makeIso(storage, unavailFetch)
      assert.equal(midCold.exports.readDraftPendingSend('b1', storage)?.pendingSend?.requestId, sentIds[0])

      // Durable send-confirmed for original request MUST clear BOTH composer UI AND persisted slot!
      team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], durable: true })
      await tick(); tree = inst.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '')
      const afterCold = makeIso(storage, unavailFetch)
      assert.equal(afterCold.exports.readDraftText('b1', storage), '', 'confirmed send after flushDrafts pendingSend attach must clear persisted draft')
      assert.equal(afterCold.exports.readDraftPendingSend('b1', storage), null)
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1, undefined, 'confirmed send must clear manifest mirror too')
    } finally {
      inst.unmount()
    }
  }

  // --- R58 P1-2(a): Stale manifest storage event after mirror failure must NEVER make an edit back to v1 look like a no-op ---
  {
    const map = new Map()
    let denyMirror = false
    const storage = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denyMirror && k === 'ds-bot:drafts') throw new Error('MirrorQuotaError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const baseFetch = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r = makeIso(storage, baseFetch)
    const team = makeTeam()
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      // 1. Save v1 (slot + manifest both have v1).
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'v1 text', selectionStart: 7 } })
      tree = inst.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'v1 text')

      // 2. Edit v1 -> v2 with mirror write failing (slot has v2, manifest stays stale v1).
      denyMirror = true
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'v2 text', selectionStart: 7 } })
      tree = inst.render()
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.text, 'v1 text', 'manifest stays stale v1')

      // 3. Another chat saves and dispatches a storage event carrying stale v1 for b1!
      denyMirror = false
      const staleWithOther = JSON.stringify({ ...JSON.parse(map.get('ds-bot:drafts')), other: { part: 'o1', text: 'other chat' } })
      map.set('ds-bot:drafts', staleWithOther)
      r.dispatchStorage('ds-bot:drafts', staleWithOther)

      // 4. User edits v2 BACK to v1 -> MUST commit v1 to authoritative slot (not skip as no-op)!
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'v1 text', selectionStart: 7 } })
      tree = inst.render()
      const cold = makeIso(storage, baseFetch)
      assert.equal(cold.exports.readDraftText('b1', storage), 'v1 text', 'editing v2 back to v1 after stale manifest event must persist v1 to slot')
      assert.equal(r.exports.hasUnsentReloadRisk(), false)
    } finally {
      inst.unmount()
    }
  }

  // --- R58 P1-3: Durable send-confirmed BEFORE flushDrafts settles failed pendingSend attach so recovery never resurrects confirmed draft ---
  for (const mode of ['pending-only-fault', 'total-slot-fault']) {
    const map = new Map()
    let faultActive = false
    const storage = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (faultActive) {
          if (mode === 'pending-only-fault' && (String(k).includes(':ps:') || String(v).includes('pendingSend'))) {
            throw new Error('PendingSendQuotaError')
          }
          if (mode === 'total-slot-fault' && String(k).startsWith('ds-bot:drafts:slot:')) {
            throw new Error('TotalSlotQuotaError')
          }
        }
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const sentIds = []
    const unavailFetch = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        sentIds.push(body.payload.requestId)
        faultActive = true
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'unavailable', details: { requestId: body.payload.requestId } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const r = makeIso(storage, unavailFetch)
    const team = makeTeam({ sendImpl: (sid, text, opts = {}) => r.exports.call('send', { sessionId: sid, text, ...opts }) })
    const inst = mountIso(r.exports.Chat, { sessionId: 'b1', team })
    try {
      let tree = inst.render(); await tick(); tree = inst.render()
      all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: `confirm before flush ${mode}`, selectionStart: 25 } })
      tree = inst.render()
      all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); await tick(); await tick(); tree = inst.render()
      assert.ok(sentIds.length >= 1)
      assert.equal(r.exports.hasUnsentReloadRisk(), true)

      // Durable send-confirmed arrives BEFORE storage recovers / BEFORE flushDrafts()!
      team.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentIds[0], durable: true })
      await tick(); tree = inst.render()
      assert.equal(all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '')

      // Now storage recovers and flushDrafts() runs -> MUST NOT re-persist pendingSend or leave old draft!
      faultActive = false
      r.exports.flushDrafts(storage)
      assert.equal(r.exports.hasUnsentReloadRisk(), false)
      const cold = makeIso(storage, unavailFetch)
      assert.equal(cold.exports.readDraftText('b1', storage), '', `${mode}: cold read after recovery + flushDrafts must be empty`)
      assert.equal(cold.exports.readDraftPendingSend('b1', storage), null, `${mode}: confirmed requestId must NEVER be persisted back`)
    } finally {
      inst.unmount()
    }
  }

  // --- R59 P1-2: Two real Chat/Composer instances — unrelated manifest storage event after B's mirror-failed save must NOT let A clear unseen B ---
  {
    const map = new Map()
    let denyMirrorB = false
    const makeLs = (rejectMirror) => ({
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (rejectMirror() && k === 'ds-bot:drafts') throw new Error('MirrorQuota')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    })
    const lsA = makeLs(() => false)
    const lsB = makeLs(() => denyMirrorB)
    const baseFetch = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const rA = makeIso(lsA, baseFetch)
    const rB = makeIso(lsB, baseFetch)
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: makeTeam() })
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam() })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      let treeB = instB.render(); await tick(); treeB = instB.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'draft from A', selectionStart: 12 } })
      treeA = instA.render()

      denyMirrorB = true
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'draft from B', selectionStart: 12 } })
      treeB = instB.render()
      denyMirrorB = false

      const staleManifest = JSON.stringify({ ...JSON.parse(map.get('ds-bot:drafts')), other: { part: 'o1', text: 'other' } })
      map.set('ds-bot:drafts', staleManifest)
      rA.dispatchStorage('ds-bot:drafts', staleManifest)

      // User clears what A displays ('draft from A') -> B's unseen draft MUST survive!
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: '', selectionStart: 0 } })
      treeA = instA.render()
      const cold = makeIso(lsA, baseFetch)
      assert.equal(cold.exports.readDraftText('b1', lsA), 'draft from B', 'clearing A after unrelated manifest event must never delete unseen B')
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // --- R59 P1-3: Two real Chat/Composer instances share draft rev; A fails :ps: for reqA, B persists :ps: for reqB -> A's send-confirmed(reqA) must NOT erase B's reqB ---
  {
    const map = new Map()
    let denyPsA = false
    const lsA = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denyPsA && String(k).includes(':ps:')) throw new Error('PsQuotaA')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const lsB = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    const sentA = []
    const sentB = []
    const makeFetch = (bucket, onSend) => async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        bucket.push(body.payload.requestId)
        onSend?.()
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'unavailable', details: { requestId: body.payload.requestId } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const rA = makeIso(lsA, makeFetch(sentA, () => { denyPsA = true }))
    const rB = makeIso(lsB, makeFetch(sentB))
    const teamA = makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) })
    const teamB = makeTeam({ sendImpl: (sid, text, opts = {}) => rB.exports.call('send', { sessionId: sid, text, ...opts }) })
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: teamA })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'shared rev text', selectionStart: 15 } })
      treeA = instA.render()

      const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: teamB })
      try {
        let treeB = instB.render(); await tick(); treeB = instB.render()
        assert.equal(all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, 'shared rev text')

        // Both A and B send -> bot/unavailable with distinct requestIds; A fails :ps:, B persists :ps: on same rev!
        all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
        await tick(); await tick(); await tick(); treeA = instA.render()
        all(treeB, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
        await tick(); await tick(); await tick(); treeB = instB.render()
        assert.ok(sentA[0] && sentB[0] && sentA[0] !== sentB[0])

        // Only A receives durable send-confirmed for reqA -> A clears its UI, but B's reqB + text MUST survive on disk!
        denyPsA = false
        teamA.emitFeed('send-confirmed', { sessionId: 'b1', requestId: sentA[0], durable: true })
        await tick(); treeA = instA.render()
        assert.equal(all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '')
        rA.exports.flushDrafts(lsA)

        const cold = makeIso(lsB, makeFetch([]))
        assert.equal(cold.exports.readDraftText('b1', lsB), 'shared rev text')
        assert.equal(cold.exports.readDraftPendingSend('b1', lsB)?.pendingSend?.requestId, sentB[0], 'B pendingSend must survive A receipt')
      } finally {
        instB.unmount()
      }
    } finally {
      instA.unmount()
    }
  }

  // --- R60 P1-2 (Path 1 & Path 2): Background send-confirmed probe and rejected clear + attachment edit MUST NEVER promote unseen B into A's clear baseline ---
  for (const pathKind of ['background-confirm-probe', 'rejected-clear-then-attachment']) {
    const map = new Map()
    let denyMirrorB = false
    const makeLs = rejectMirror => ({
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (rejectMirror() && k === 'ds-bot:drafts') throw new Error('MirrorQuota')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    })
    const lsA = makeLs(() => false)
    const lsB = makeLs(() => denyMirrorB)
    const baseFetch = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const rA = makeIso(lsA, baseFetch)
    const rB = makeIso(lsB, baseFetch)
    const teamA = makeTeam()
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: teamA })
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam() })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      let treeB = instB.render(); await tick(); treeB = instB.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'A visible', selectionStart: 9 } })
      treeA = instA.render()

      denyMirrorB = true
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'B unseen draft', selectionStart: 14 } })
      treeB = instB.render()
      denyMirrorB = false

      const staleManifest = JSON.stringify({ ...JSON.parse(map.get('ds-bot:drafts')), other: { part: 'o1', text: 'other' } })
      map.set('ds-bot:drafts', staleManifest)
      rA.dispatchStorage('ds-bot:drafts', staleManifest)

      if (pathKind === 'background-confirm-probe') {
        // Path 1: Unmatched durable send-confirmed triggers readDraftPendingSend in A, then user clears A -> B MUST survive!
        teamA.emitFeed('send-confirmed', { sessionId: 'b1', requestId: 'unrelated-req-id', durable: true })
        await tick(); treeA = instA.render()
        all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: '', selectionStart: 0 } })
        treeA = instA.render()
      } else {
        // Path 2: User clears A (rejected), then adds an attachment in A's empty box -> B MUST STILL survive!
        all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: '', selectionStart: 0 } })
        treeA = instA.render()
        const midCold = makeIso(lsA, baseFetch)
        assert.equal(midCold.exports.readDraftText('b1', lsA), 'B unseen draft')
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
        const img = { name: 'pic.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
        all(treeA, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [img], value: '' } })
        await tick(); await tick(); treeA = instA.render()
      }

      const cold = makeIso(lsA, baseFetch)
      assert.equal(cold.exports.readDraftText('b1', lsA), 'B unseen draft', `${pathKind}: unseen B draft must survive`)
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // --- R60 P1-3: Late bot/unavailable pendingSend attach MUST NOT resurrect A's old draft over B's newer tombstone ---
  {
    const map = new Map()
    const sharedLs = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    let releaseSendA
    const fetchA = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        await new Promise((resolve) => { releaseSendA = resolve })
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'unavailable', details: { requestId: body.payload.requestId } } }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const fetchB = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const rA = makeIso(sharedLs, fetchA)
    const rB = makeIso(sharedLs, fetchB)
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam() })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      let treeB = instB.render(); await tick(); treeB = instB.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'A old draft', selectionStart: 11 } })
      treeA = instA.render()

      // A starts send (RPC hangs).
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick()
      assert.equal(typeof releaseSendA, 'function')

      // B writes a newer draft and clears it -> cold read is empty!
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'B newer draft', selectionStart: 13 } })
      treeB = instB.render()
      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: '', selectionStart: 0 } })
      treeB = instB.render()
      const midCold = makeIso(sharedLs, fetchB)
      assert.equal(midCold.exports.readDraftText('b1', sharedLs), '')

      // Now A's hung RPC resolves with bot/unavailable -> MUST NOT resurrect A's old draft over B's tombstone!
      releaseSendA()
      await tick(); await tick(); await tick(); treeA = instA.render()
      rA.exports.flushDrafts(sharedLs)
      const afterCold = makeIso(sharedLs, fetchB)
      assert.equal(afterCold.exports.readDraftText('b1', sharedLs), '', 'late pendingSend attach must never resurrect old draft over newer tombstone')
      assert.equal(afterCold.exports.readDraftPendingSend('b1', sharedLs), null)
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // --- R61 P1-2: Failed-send durability fallback probe (`durableDraftExists`) + adding image in A's empty box MUST NOT delete B's unseen draft ---
  {
    const map = new Map()
    let denyFailedSendsA = false
    const lsA = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denyFailedSendsA && String(k).startsWith('ds-bot:failed-sends')) throw new Error('FailedSendQuota')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const lsB = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    let failSendA
    const fetchA = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        await new Promise((resolve) => { failSendA = resolve })
        throw new TypeError('Failed to fetch')
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const fetchB = async (url) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const rA = makeIso(lsA, fetchA)
    const rB = makeIso(lsB, fetchB)
    const instA = mountIso(rA.exports.Chat, { sessionId: 'b1', team: makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) }) })
    const instB = mountIso(rB.exports.Chat, { sessionId: 'b1', team: makeTeam() })
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      let treeB = instB.render(); await tick(); treeB = instB.render()
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'A sending old', selectionStart: 13 } })
      treeA = instA.render()

      // A sends (RPC hangs); B saves new draft; failed-send writes fail on quota; A's RPC drops -> triggers durableDraftExists fallback probe!
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick()
      assert.equal(typeof failSendA, 'function')

      all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'B unseen draft', selectionStart: 14 } })
      treeB = instB.render()

      denyFailedSendsA = true
      failSendA()
      await tick(); await tick(); await tick(); treeA = instA.render()
      assert.equal(all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.value, '')

      // Now user attaches an image in A's empty composer without editing text -> B's unseen draft MUST survive!
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      const img = { name: 'after-drop.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
      all(treeA, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [img], value: '' } })
      await tick(); await tick(); treeA = instA.render()

      const cold = makeIso(lsB, fetchB)
      assert.equal(cold.exports.readDraftText('b1', lsB), 'B unseen draft', 'failed-send fallback probe + image attach in empty box must never erase unseen B')
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // (27) PR #3128 R62 P1-2: failed-send quota fallback must verify authoritative single draft snapshot (rev/part/text/quotes),
  // never retiring A's only in-memory failed send when another window saved only unrelated quotes.
  {
    const map = new Map()
    let denyFailedSendsA = false
    const lsA = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        if (denyFailedSendsA && String(k).startsWith('ds-bot:failed-sends')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const lsB = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    let failSendA = null
    const fetchA = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        await new Promise((resolve) => { failSendA = resolve })
        throw new TypeError('Failed to fetch')
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const fetchB = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) })
    const rA = makeIso(lsA, fetchA)
    const rB = makeIso(lsB, fetchB)
    const teamA = makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) })
    const teamB = makeTeam()
    const insertQuoteRefA = { current: null }
    const insertQuoteRefB = { current: null }
    const composerProps = (team, insertQuoteRef, onSend, sid = 'b1') => ({
      activeSessionId: sid,
      viewedSessionId: sid,
      botId: sid,
      isRoom: false,
      isClassic: false,
      name: 'Bot',
      locked: false,
      waitingForModel: false,
      readOnly: false,
      viewingSubagent: false,
      dmWriting: false,
      pendingQueue: [],
      insertQuoteRef,
      runningRef: { current: false },
      onSend,
      actions: team.actions,
      hooks: team.hooks,
      feed: team.feed,
    })
    const instA = mountIso(rA.exports.ComposerArea, composerProps(teamA, insertQuoteRefA, (text, _items, opts) => teamA.actions.send('b1', text, opts)))
    const instB = mountIso(rB.exports.ComposerArea, composerProps(teamB, insertQuoteRefB, async () => ({})))
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      let treeB = instB.render(); await tick(); treeB = instB.render()

      // A enters body + quote and sends (RPC hangs), then switches away (unmounts/switches to b2).
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'A unsent body', selectionStart: 13 } })
      treeA = instA.render()
      assert.equal(insertQuoteRefA.current('A unsent quote', ''), true)
      await tick(); treeA = instA.render()
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); treeA = instA.render()
      assert.equal(typeof failSendA, 'function')

      // Switch A away from b1 so A hits the non-live quota-fallback branch when RPC drops.
      instA.unmount()

      // B adds and saves ONLY its own unrelated quote on b1 (empty body).
      assert.equal(insertQuoteRefB.current('Unrelated quote B', ''), true)
      await tick(); treeB = instB.render()
      assert.equal(rB.exports.readDraftText('b1', lsB), '')
      assert.equal(JSON.parse(map.get('ds-bot:drafts')).b1.quotes[0]?.quote, 'Unrelated quote B')

      // Deny A's failed-sends storage write, then drop A's RPC.
      denyFailedSendsA = true
      failSendA()
      await tick(); await tick(); await tick()

      // A MUST keep its in-memory failed send and block window reload!
      assert.equal(rA.exports.hasUnpersistedFailedSends(), true, 'unrelated quote B must NOT retire A in-memory failed send')
      const failedA = rA.exports.getFailedSends('b1')
      assert.equal(failedA.length, 1, 'A must retain its failed send entry')
      assert.ok(failedA[0].text.includes('A unsent body'))
      assert.equal(failedA[0].quotes[0]?.quote, 'A unsent quote')

      // Even if storage recovers before reload, requestWindowReload flushes failed-sends cleanly OR stays blocked if denied:
      let reloadedWhileDenied = false
      const outcomeDenied = rA.exports.requestWindowReload({ reload: () => { reloadedWhileDenied = true } })
      assert.equal(reloadedWhileDenied, false, 'requestWindowReload must stay blocked while failed-sends write fails')
      assert.notEqual(outcomeDenied, 'reloaded')

      // Once storage recovers, requestWindowReload flushes A's failed send so a cold renderer recovers A's full body + quote!
      denyFailedSendsA = false
      let reloadedAfterRecover = false
      rA.exports.requestWindowReload({ reload: () => { reloadedAfterRecover = true } })
      assert.equal(reloadedAfterRecover, true)
      const cold = makeIso(lsB, fetchB)
      const recovered = cold.exports.getFailedSends('b1')
      assert.equal(recovered.length, 1, 'cold renderer must recover A failed send after reload')
      assert.ok(recovered[0].text.includes('A unsent body'))
      assert.equal(recovered[0].quotes[0]?.quote, 'A unsent quote')
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }

  // (28) PR #3128 R63 P1-2: TOCTOU race — B writes 'B new draft' AFTER A reads a matching snapshot under quota failure;
  // A must NEVER retire its in-memory failed send or drop reload protection because the mutable draft slot is not an independent failed-send store.
  {
    const map = new Map()
    let denyFailedSendsA = false
    let injectBWriteAfterSnapshot = false
    let bInjected = false
    let triggerBWrite = null
    const lsA = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: (k) => {
        const res = map.has(k) ? map.get(k) : null
        // Right after A reads its matching draft snapshot under quota denial, B overwrites b1!
        if (injectBWriteAfterSnapshot && !bInjected && k === 'ds-bot:drafts:slot:b1') {
          bInjected = true
          triggerBWrite?.()
        }
        return res
      },
      setItem: (k, v) => {
        if (denyFailedSendsA && String(k).startsWith('ds-bot:failed-sends')) throw new Error('QuotaExceededError')
        map.set(k, String(v))
      },
      removeItem: k => { map.delete(k) },
    }
    const lsB = {
      get length() { return map.size },
      key: i => Array.from(map.keys())[i] ?? null,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: k => { map.delete(k) },
    }
    let failSendA = null
    const fetchA = async (url, init) => {
      if (String(url).startsWith('api/bot/session')) {
        return { ok: true, status: 200, body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]) }
      }
      const body = JSON.parse(init.body)
      if (body.endpoint === 'send') {
        await new Promise((resolve) => { failSendA = resolve })
        throw new TypeError('Failed to fetch')
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
    }
    const fetchB = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) })
    const rA = makeIso(lsA, fetchA)
    const rB = makeIso(lsB, fetchB)
    const teamA = makeTeam({ sendImpl: (sid, text, opts = {}) => rA.exports.call('send', { sessionId: sid, text, ...opts }) })
    const teamB = makeTeam()
    const insertQuoteRefA = { current: null }
    const insertQuoteRefB = { current: null }
    const composerProps = (team, insertQuoteRef, onSend) => ({
      activeSessionId: 'b1',
      viewedSessionId: 'b1',
      botId: 'b1',
      isRoom: false,
      isClassic: false,
      name: 'Bot',
      locked: false,
      waitingForModel: false,
      readOnly: false,
      viewingSubagent: false,
      dmWriting: false,
      pendingQueue: [],
      insertQuoteRef,
      runningRef: { current: false },
      onSend,
      actions: team.actions,
      hooks: team.hooks,
      feed: team.feed,
    })
    const instA = mountIso(rA.exports.ComposerArea, composerProps(teamA, insertQuoteRefA, (text, _items, opts) => teamA.actions.send('b1', text, opts)))
    const instB = mountIso(rB.exports.ComposerArea, composerProps(teamB, insertQuoteRefB, async () => ({})))
    try {
      let treeA = instA.render(); await tick(); treeA = instA.render()
      let treeB = instB.render(); await tick(); treeB = instB.render()
      triggerBWrite = () => {
        all(treeB, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'B new draft', selectionStart: 11 } })
        treeB = instB.render()
      }

      // A enters body + quote, sends (RPC hangs), and unmounts (switched away).
      all(treeA, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'A unsent body', selectionStart: 13 } })
      treeA = instA.render()
      assert.equal(insertQuoteRefA.current('A unsent quote', ''), true)
      await tick(); treeA = instA.render()
      all(treeA, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
      await tick(); treeA = instA.render()
      assert.equal(typeof failSendA, 'function')
      instA.unmount()

      // Deny failed-sends write AND let B overwrite b1 right after A probes snapshot!
      denyFailedSendsA = true
      injectBWriteAfterSnapshot = true
      failSendA()
      await tick(); await tick(); await tick()

      // A must keep its in-memory failed send and block reload while storage is denied!
      assert.equal(rA.exports.hasUnpersistedFailedSends(), true, 'unpersisted failed send must never be retired on quota error')
      let reloadedDenied = false
      const outcomeDenied = rA.exports.requestWindowReload({ reload: () => { reloadedDenied = true } })
      assert.equal(reloadedDenied, false)
      assert.notEqual(outcomeDenied, 'reloaded')

      // Even if B overwrote b1 AFTER A's failure handler returned, recovering quota + reload MUST preserve BOTH A's failed send and B's draft!
      if (!bInjected) triggerBWrite()
      denyFailedSendsA = false
      let reloadedOk = false
      rA.exports.requestWindowReload({ reload: () => { reloadedOk = true } })
      assert.equal(reloadedOk, true)
      const cold = makeIso(lsB, fetchB)
      assert.equal(cold.exports.readDraftText('b1', lsB), 'B new draft')
      const recovered = cold.exports.getFailedSends('b1')
      assert.equal(recovered.length, 1, 'cold renderer must recover A failed send even after B overwrote b1 draft')
      assert.ok(recovered[0].text.includes('A unsent body'))
      assert.equal(recovered[0].quotes[0]?.quote, 'A unsent quote')
    } finally {
      instA.unmount()
      instB.unmount()
    }
  }
})

test('PR #3128 R61 P2-2: todo-island-lazy isolates chunk load failure in local compact boundary and Retry resets lazy loader to re-import', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath: toPath } = await import('node:url')
  const todoLazyPath = toPath(new URL('../ui/src/lazy-client/todo-island-lazy.js', import.meta.url))
  const todoLazySrc = readFileSync(todoLazyPath, 'utf8')
  const compactLazySrc = readFileSync(toPath(new URL('../ui/src/lazy-client/compact-lazy.js', import.meta.url)), 'utf8')
  assert.ok(compactLazySrc.includes('ChatErrorBoundary'), 'compact-lazy must wrap lazy pod in local ChatErrorBoundary')
  assert.ok(compactLazySrc.includes("variant: 'compact'"), 'compact-lazy must use compact boundary so failure never replaces whole window')
  assert.ok(compactLazySrc.includes('onRetry: reset'), 'compact-lazy must wire Retry button to reset')

  // Exercise the actual resettable loader & boundary wiring against real React.Component + createRetryableLazy!
  let loadCalls = 0
  let failFirst = true
  const stubbed = todoLazySrc.replace(
    /load:\s*\(\)\s*=>\s*import\([^)]+\),/,
    `load: async (ctx) => {
      const attempt = typeof ctx === 'object' ? (ctx?.attempt ?? 0) : (ctx ?? 0)
      globalThis.__todoLoadCalls += 1
      if (globalThis.__todoFailFirst && attempt === 0) throw new Error('TodoChunkError')
      return {
        TodoIslandPod: ({ todos }) => ({ type: 'todo-pod-ok', props: { count: todos.length }, children: [] }),
      }
    },`,
  )
  const bundled = await build({
    stdin: { contents: stubbed, resolveDir: toPath(new URL('../ui/src/lazy-client/', import.meta.url)), loader: 'js' },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'todo-lazy-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
        bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
        bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
          const name = args.path.split('/').pop()
          return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'stub' }
        })
        bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu)\.js$/ }, (args) => {
          if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
          return { path: args.path.slice(2), namespace: 'stub' }
        })
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
      },
    }],
  })
  const lazyReact = {
    ...React,
    Suspense: Symbol('Suspense'),
    lazy: factory => ({ _factory: factory }),
  }
  const modObj = { exports: {} }
  const ctx = {
    module: modObj,
    exports: modObj.exports,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    console,
    get __todoLoadCalls() { return loadCalls },
    set __todoLoadCalls(v) { loadCalls = v },
    get __todoFailFirst() { return failFirst },
    set __todoFailFirst(v) { failFirst = v },
    require: (name) => {
      if (name === 'react') return lazyReact
      if (name === 'react-dom') return { createPortal: n => n }
      throw new Error(`unexpected require: ${name}`)
    },
  }
  ctx.globalThis = ctx
  runInNewContext(bundled.outputFiles[0].text, ctx)
  const { TodoIslandPod } = modObj.exports

  const callWithHooks = (fn, props, slots = []) => {
    const prev = current
    current = { fiber: { index: 0, slots }, effects: [] }
    try {
      return fn(props)
    } finally {
      current = prev
    }
  }

  // Completed todos must NOT trigger chunk import at all.
  const emptyTree = callWithHooks(TodoIslandPod, { todos: [{ content: 'done', status: 'completed' }] })
  assert.equal(emptyTree, null)
  assert.equal(loadCalls, 0)

  // Active todo wraps LazyTodoIslandPod inside local compact ChatErrorBoundary with onRetry wired to reset!
  const activeTodos = [{ content: 'work', status: 'in_progress' }]
  const slots = []
  const el = callWithHooks(TodoIslandPod, { todos: activeTodos }, slots)
  assert.equal(el.props.name, 'todo-island')
  assert.equal(el.props.variant, 'compact')
  assert.equal(typeof el.props.onRetry, 'function')

  // Simulate first lazy load rejection, then calling boundary retry() -> second load succeeds!
  const suspenseNode = el.props.children[0]
  const retryableEl = suspenseNode.props.children[0]
  const lazyEl1 = retryableEl.type(retryableEl.props)
  await assert.rejects(() => lazyEl1.type._factory(), /TodoChunkError/)
  assert.equal(loadCalls, 1)

  failFirst = false
  // Invoke real ChatErrorBoundary.retry() to verify boundary wires Retry button -> onRetry -> resetTodoIsland.
  const boundary = new el.type(el.props)
  boundary.state = { ...boundary.state, failed: true }
  boundary.setState = (next) => {
    const patch = typeof next === 'function' ? next(boundary.state) : next
    if (patch) boundary.state = { ...boundary.state, ...patch }
  }
  boundary.retry()
  assert.equal(boundary.state.failed, false)
  assert.equal(boundary.state.remountNonce, 1)

  const elAfterRetry = callWithHooks(TodoIslandPod, { todos: activeTodos }, slots)
  const retryableEl2 = elAfterRetry.props.children[0].props.children[0]
  const lazyEl2 = retryableEl2.type(retryableEl2.props)
  assert.notEqual(lazyEl2.type, lazyEl1.type, 'Retry must create a fresh React.lazy wrapper instead of reusing rejected one')
  const loaded = await lazyEl2.type._factory()
  assert.equal(typeof loaded.default, 'function')
  assert.equal(loadCalls, 2, 'Retry must re-invoke chunk loader instead of reusing cached rejection')
})

test('PR #3128 R62 P2-2: delivered-image-lazy preserves original file card (Open externally) alongside compact Retry on chunk load failure', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath: toPath } = await import('node:url')
  const deliveredLazySrc = readFileSync(toPath(new URL('../ui/src/lazy-client/delivered-image-lazy.js', import.meta.url)), 'utf8')
  let loadCalls = 0
  let failFirst = true
  const stubbed = deliveredLazySrc.replace(
    /load:\s*\(\)\s*=>\s*import\([^)]+\),/,
    `load: async (ctx) => {
      const attempt = typeof ctx === 'object' ? (ctx?.attempt ?? 0) : (ctx ?? 0)
      globalThis.__delivLoadCalls += 1
      if (globalThis.__delivFailFirst && attempt === 0) throw new Error('DeliveredImageChunkError')
      return {
        DeliveredImage: ({ name }) => ({ type: 'delivered-img-ok', props: { name }, children: [] }),
      }
    },`,
  )
  const bundled = await build({
    stdin: { contents: stubbed, resolveDir: toPath(new URL('../ui/src/lazy-client/', import.meta.url)), loader: 'js' },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'delivered-lazy-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
        bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
        bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
          const name = args.path.split('/').pop()
          return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'stub' }
        })
        bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu)\.js$/ }, (args) => {
          if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
          return { path: args.path.slice(2), namespace: 'stub' }
        })
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
      },
    }],
  })
  const lazyReact = {
    ...React,
    Suspense: Symbol('Suspense'),
    lazy: factory => ({ _factory: factory }),
  }
  const modObj = { exports: {} }
  const ctx = {
    module: modObj,
    exports: modObj.exports,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    console,
    get __delivLoadCalls() { return loadCalls },
    set __delivLoadCalls(v) { loadCalls = v },
    get __delivFailFirst() { return failFirst },
    set __delivFailFirst(v) { failFirst = v },
    require: (name) => {
      if (name === 'react') return lazyReact
      if (name === 'react-dom') return { createPortal: n => n }
      throw new Error(`unexpected require: ${name}`)
    },
  }
  ctx.globalThis = ctx
  runInNewContext(bundled.outputFiles[0].text, ctx)
  const { DeliveredImage } = modObj.exports

  const callWithHooks = (fn, props, slots = []) => {
    const prev = current
    current = { fiber: { index: 0, slots }, effects: [] }
    try { return fn(props) } finally { current = prev }
  }
  const fileCard = React.createElement('div', { className: 'dsb-file-card' },
    React.createElement('button', { type: 'button', className: 'dsb-open-external' }, 'Open externally'))
  const slots = []
  const el = callWithHooks(DeliveredImage, { card: fileCard, actionUrl: '/files/shot.png', name: 'shot.png' }, slots)
  assert.equal(el.props.name, 'delivered-image')
  assert.equal(el.props.variant, 'compact')
  assert.equal(el.props.fallback, fileCard, 'ChatErrorBoundary must receive props.card as fallback')

  // Simulate chunk import failure and render ChatErrorBoundary error state:
  const lazyEl1 = el.props.children[0].props.children[0]
  const target1 = lazyEl1.type(lazyEl1.props)
  await assert.rejects(() => target1.type._factory(), /DeliveredImageChunkError/)
  assert.equal(loadCalls, 1)

  const boundary = new el.type(el.props)
  boundary.state = { ...boundary.state, failed: true }
  boundary.setState = (next) => {
    const patch = typeof next === 'function' ? next(boundary.state) : next
    if (patch) boundary.state = { ...boundary.state, ...patch }
  }
  const errorRender = boundary.render()
  // Error fallback MUST preserve the original file card + Open externally button AND offer Retry!
  assert.equal(all(errorRender, n => n.props?.className === 'dsb-open-external').length, 1, 'original file card Open externally entry must stay available on chunk failure')
  const retryBtns = all(errorRender, n => n.type === 'button' && n.props?.onClick === boundary.retry)
  assert.equal(retryBtns.length, 1, 'compact Retry button must still be rendered alongside file card')

  // Clicking Retry resets lazy loader and succeeds on attempt 1!
  failFirst = false
  boundary.retry()
  assert.equal(boundary.state.failed, false)
  const el2 = callWithHooks(DeliveredImage, { card: fileCard, actionUrl: '/files/shot.png', name: 'shot.png' }, slots)
  const lazyEl2 = el2.props.children[0].props.children[0]
  const target2 = lazyEl2.type(lazyEl2.props)
  const loaded = await target2.type._factory()
  assert.equal(typeof loaded.default, 'function')
  assert.equal(loadCalls, 2)
})

test('PR #3128 R59 P2: speech-lazy caches recovered chunk module across subsequent calls and preserves requestPreparation false contract on load failure', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath: toPath } = await import('node:url')
  const speechLazySrc = readFileSync(toPath(new URL('../ui/src/lazy-client/speech-lazy.js', import.meta.url)), 'utf8')
  let loadCalls = 0
  const seenAttempts = []
  let failOnce = true
  let failAlways = false
  const stubbed = speechLazySrc
    .replace(/import \{ createChunkLoader \} from '\.\.\/retryable-lazy\.js'\s*/, '')
    .replace(/const baseLoadSpeech = createChunkLoader\([\s\S]*?\n\)\s*/, `
      const baseLoadSpeech = async (att = 0) => {
        loadCalls += 1
        seenAttempts.push(att)
        if (failAlways || (failOnce && att === 0)) {
          throw new Error('ChunkLoadError: poisoned original URL')
        }
        return {
          speechCatalog: async () => ({ usable: true, catalog: {} }),
          requestPreparation: async () => true,
          openCapture: async () => ({ stop() {} }),
          transcribeWave: async () => 'hello',
        }
      }
    `)
  const bundled = await build({
    stdin: { contents: stubbed, loader: 'js' },
    bundle: false,
    format: 'cjs',
    write: false,
    logLevel: 'silent',
  })
  const modObj = { exports: {} }
  const ctx = {
    module: modObj,
    exports: modObj.exports,
    Promise,
    Error,
    get loadCalls() { return loadCalls },
    set loadCalls(v) { loadCalls = v },
    seenAttempts,
    get failOnce() { return failOnce },
    set failOnce(v) { failOnce = v },
    get failAlways() { return failAlways },
    set failAlways(v) { failAlways = v },
  }
  runInNewContext(bundled.outputFiles[0].text, ctx)
  const api = modObj.exports

  // 1. Initial call fails on poisoned attempt=0 URL; retry succeeds at attempt=1 and caches loaded module!
  await assert.rejects(() => api.speechCatalog({}), /ChunkLoadError/)
  assert.deepEqual(seenAttempts, [0])
  assert.equal((await api.speechCatalog({})).usable, true)
  assert.deepEqual(seenAttempts, [0, 1])

  // 2. Subsequent calls MUST reuse cached module and NEVER revert to poisoned attempt=0 URL!
  assert.equal(await api.requestPreparation({}, 'p1'), true)
  assert.ok(await api.openCapture())
  assert.equal(await api.transcribeWave(), 'hello')
  assert.equal(loadCalls, 2, 'subsequent calls after recovery must reuse cached module without re-importing poisoned URL')

  // 3. Fresh module where chunk loading fails: requestPreparation MUST resolve false (matching speech.js contract), never reject!
  const modObj2 = { exports: {} }
  failAlways = true
  runInNewContext(bundled.outputFiles[0].text, { ...ctx, module: modObj2, exports: modObj2.exports })
  assert.equal(await modObj2.exports.requestPreparation({}, 'p1'), false, 'requestPreparation must resolve false on chunk load failure')
})

test('PR #3959 P1-1: bot/error (not-delivered) draft and FailedSendBar entry clear ONLY on send-confirmed with recovered: true', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  const sentIds = []
  let deferSend = null
  sandbox.fetch = async (url) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }
  const sendImpl = async (_sid, _text, opts = {}) => {
    sentIds.push(opts.requestId)
    if (deferSend) await deferSend.promise
    throw Object.assign(new Error('Cannot switch to small/mini'), {
      code: 'bot/error',
      details: { turnErrorCode: 'MODEL_SWITCH_COMPACTION_FAILED' },
    })
  }

  // Case 1: Empty composer restores bot/error (not-delivered) draft and persists pendingSend(not-delivered);
  // normal send-confirmed leaves it intact; recovered: true clears both UI and storage.
  const team1 = makeTeam({ sendImpl })
  const inst1 = mountChat({ sessionId: 'b1', team: team1 })
  try {
    let tree = inst1.render(); await tick(); tree = inst1.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'prestep draft recovery', selectionStart: 22 } })
    tree = inst1.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick(); await tick(); await tick(); tree = inst1.render()

    assert.equal(sentIds.length, 1)
    assert.equal(ta().props.value, 'prestep draft recovery')
    assert.equal(mod.readDraftPendingSend('b1')?.pendingSend?.requestId, sentIds[0])
    assert.equal(mod.readDraftPendingSend('b1')?.pendingSend?.phase, 'not-delivered')

    // Normal send-confirmed (without recovered: true) must NOT clear a not-delivered draft.
    team1.emitFeed('send-confirmed', { sessionId: 'b1', chatId: 'b1', requestId: sentIds[0] })
    await tick(); tree = inst1.render()
    assert.equal(ta().props.value, 'prestep draft recovery')
    assert.equal(mod.readDraftPendingSend('b1')?.pendingSend?.requestId, sentIds[0])

    // Explicit recovered: true send-confirmed from resumeBot clears BOTH UI and storage.
    team1.emitFeed('send-confirmed', { sessionId: 'b1', chatId: 'b1', requestId: sentIds[0], recovered: true })
    await tick(); tree = inst1.render()
    assert.equal(ta().props.value, '')
    assert.equal(mod.readDraftText('b1'), '')
    assert.equal(mod.readDraftPendingSend('b1'), null)
  } finally {
    inst1.unmount()
  }

  // Case 2: User already started typing before bot/error arrives -> entry lands in FailedSendBar (not-delivered);
  // normal send-confirmed keeps it, recovered: true clears it cleanly.
  const team2 = makeTeam({ sendImpl })
  const inst2 = mountChat({ sessionId: 'b1', team: team2 })
  try {
    let tree = inst2.render(); await tick(); tree = inst2.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    let resolveDeferred
    deferSend = { promise: new Promise(resolve => { resolveDeferred = resolve }) }
    ta().props.onChange({ target: { value: 'queued prestep fail', selectionStart: 19 } })
    tree = inst2.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick(); tree = inst2.render()
    // User types new text while first send is still in flight, forcing failure into FailedSendBar.
    ta().props.onChange({ target: { value: 'next message', selectionStart: 12 } })
    tree = inst2.render()
    resolveDeferred()
    deferSend = null
    await tick(); await tick(); await tick(); tree = inst2.render()

    assert.equal(sentIds.length, 2)
    const rows = () => all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('dsb-failed-card'))
    assert.equal(rows().length, 1)
    assert.equal(rows()[0].props['data-phase'], 'not-delivered')

    // Normal send-confirmed must NOT clear the not-delivered FailedSendBar entry.
    team2.emitFeed('send-confirmed', { sessionId: 'b1', chatId: 'b1', requestId: sentIds[1] })
    await tick(); tree = inst2.render()
    assert.equal(rows().length, 1)

    // Explicit recovered: true send-confirmed clears the FailedSendBar entry while preserving user's new draft.
    team2.emitFeed('send-confirmed', { sessionId: 'b1', chatId: 'b1', requestId: sentIds[1], recovered: true })
    await tick(); tree = inst2.render()
    assert.equal(rows().length, 0)
    assert.equal(ta().props.value, 'next message')
  } finally {
    inst2.unmount()
    mod.clearFailedSends()
    storageMap.clear()
  }
})

test('first composer submit sends fresh:true, normalizes raw session observation abort, and omits fresh on retry', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true
  const sentPayloads = []
  let failFirst = true
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentPayloads.push(body.payload)
      if (failFirst) {
        failFirst = false
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'session observation was aborted', details: {} } }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam({ connection: { status: 'connected' }, running: false })
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: '重启了', selectionStart: 3 } })
    tree = inst.render()

    ta().props.onKeyDown({ key: 'Enter', metaKey: false, shiftKey: false, altKey: false, ctrlKey: false, preventDefault() {} })
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(sentPayloads.length, 1)
    assert.equal(sentPayloads[0].fresh, true, 'initial fresh send must pass fresh:true')
    const errEl = all(tree, n => n.props?.className === 'dsb-composer-error')[0]
    assert.ok(errEl, 'unavailable error must surface in composer error line')
    assert.equal(textOf(errEl), 'Reading session history timed out. Try again.')
    assert.equal(ta().props.value, '重启了', 'draft must be restored for retry')

    // Re-submitting the restored draft reuses the same requestId and must NOT set fresh:true.
    ta().props.onKeyDown({ key: 'Enter', metaKey: false, shiftKey: false, altKey: false, ctrlKey: false, preventDefault() {} })
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(sentPayloads.length, 2)
    assert.equal(sentPayloads[1].requestId, sentPayloads[0].requestId, 'retry must preserve requestId')
    assert.equal(sentPayloads[1].fresh, undefined, 'retry must never pass fresh:true')
  } finally {
    inst.unmount()
  }
})
