import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { Composer, attachmentLimitsOf, stageAttachmentItems, clearFailedSends } from './app/ui/src/composer-area.js'
      export { pendingFailedByChat } from './app/ui/src/failed-send-bar.js'
      export { buildComposerMenuItems, buildSlashCommands, activeComposerTrigger } from './app/ui/src/composer-menus.js'
      export { Transcript } from './app/ui/src/chat-transcript.js'
    `,
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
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
    name: 'composer-w6-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: 'assistant-stream.js', namespace: 'cw6-stream' }))
      bundler.onLoad({ filter: /.*/, namespace: 'cw6-stream' }, () => ({
        contents: `export const assembleAssistantStream = () => null; export const createAssistantStreamAccumulator = () => ({ apply() {}, snapshot: () => null })`,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'cw6-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'cw6-stub' }, () => ({
        contents: `
          export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
          export const fileSizeText = bytes => {
            if (!Number.isFinite(bytes)) return ''
            if (bytes >= 1024 * 1024) return (Math.round((bytes / (1024 * 1024)) * 10) / 10) + ' MB'
            if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB'
            return bytes + ' B'
          }
          export const writeClipboard = async () => true
          export const MarkdownText = ({ text }) => text
          export const CopyableText = ({ text }) => text
          export const Shimmer = ({ children }) => children
          export const Spinner = () => null
          export const FishLogo = () => null
          export const InlineNotice = ({ children }) => children
          export const Pill = ({ children }) => children
          export const Button = ({ children, ...p }) => children
          export const Tooltip = ({ children }) => children
          export const formatDuration = ms => ms + 'ms'
        `,
        loader: 'js',
      }))
    },
  }],
})

// Stateful mini-React harness supporting hooks & effects.
let current
let effects = []
const slot = (make) => {
  const index = current.index++
  return current.slots[index] ??= make()
}
const depsChanged = (prev, next) => {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}
class MiniComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
let idSeq = 0
const react = {
  Component: MiniComponent,
  Fragment: 'fragment',
  memo: fn => fn,
  createContext: value => ({ _v: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._v,
  useId: () => slot(() => `id-${++idSeq}`),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: (fn, deps) => {
    const cell = slot(() => ({ deps: null, cleanup: null }))
    if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
      cell.deps = deps ?? []
      effects.push(() => {
        cell.cleanup?.()
        const clean = fn()
        cell.cleanup = typeof clean === 'function' ? clean : null
      })
    }
  },
  useLayoutEffect: (fn, deps) => react.useEffect(fn, deps),
  useMemo: (make, deps) => {
    const cell = slot(() => ({ deps: null, value: undefined }))
    if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
      cell.deps = deps ?? []
      cell.value = make()
    }
    return cell.value
  },
  useCallback: (fn, deps) => react.useMemo(() => fn, deps),
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

const blobUrls = new Map()
let blobSeq = 0
const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require ${name}`)
  },
  URL: {
    createObjectURL: file => {
      const url = `blob:test/${++blobSeq}/${file.name ?? 'f'}`
      blobUrls.set(url, file)
      return url
    },
    revokeObjectURL: url => { blobUrls.delete(url) },
  },
  Buffer,
  Uint8Array,
  AbortController: globalThis.AbortController,
  AbortSignal: globalThis.AbortSignal,
  console: { ...console, error() {} },
  setTimeout: () => 0,
  clearTimeout() {},
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  document: {
    body: { dataset: {}, style: { setProperty() {} } },
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  },
  window: {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  },
}
runInNewContext(outputFiles[0].text, sandbox)

const {
  Composer,
  attachmentLimitsOf,
  stageAttachmentItems,
  clearFailedSends,
  pendingFailedByChat,
  buildComposerMenuItems,
  Transcript,
} = mod.exports

function mount(Component, initialProps) {
  const states = new Map()
  let props = initialProps
  const runEffects = () => {
    const batch = effects
    effects = []
    for (const eff of batch) eff()
  }
  const expand = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map((item, idx) => expand(item, `${path}.${idx}`))
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}`
      const st = states.get(key) ?? { slots: [] }
      states.set(key, st)
      const prev = current
      current = { slots: st.slots, index: 0 }
      try {
        return expand(node.type(node.props), `${key}:fn`)
      } finally {
        current = prev
      }
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}:c`) } }
  }
  return {
    render(nextProps = props) {
      props = nextProps
      const tree = expand(react.createElement(Component, props), 'root')
      runEffects()
      return tree
    },
  }
}

const all = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...all(node.props?.children, match)]
}
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const plain = v => JSON.parse(JSON.stringify(v))

function makeRoster(extra = {}) {
  const bot1 = { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1' }
  const bot2 = { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2' }
  const room1 = { id: 'r1', name: 'Launch', admin: 'b1', members: ['b1', 'b2'], sessionId: 'r1' }
  return {
    ready: true,
    bots: [bot1, bot2],
    byId: { b1: bot1, b2: bot2 },
    rooms: [room1],
    roomsById: { r1: room1 },
    prefs: {},
    ...extra,
  }
}

test('W6 PR C: attachments upload on select, show progress, support per-item retry, zoom lightbox, and honor host imageLimits', async () => {
  const limits = attachmentLimitsOf({ imageLimits: { maxImageBytes: 2 * 1024 * 1024, maxFileBytes: 8 * 1024 * 1024, maxBatchBytes: 16 * 1024 * 1024 } })
  assert.equal(limits.maxImageBytes, 2 * 1024 * 1024)
  assert.equal(limits.maxFileBytes, 8 * 1024 * 1024)
  assert.equal(limits.maxBatchBytes, 16 * 1024 * 1024)

  let failFirst = true
  let stageCalls = 0
  const staged = []
  let resolveUpload
  const actions = {
    stageImage: (mediaType, data, name) => {
      stageCalls += 1
      if (failFirst) {
        failFirst = false
        return Promise.reject(new Error('Network dropped'))
      }
      return new Promise((resolve) => {
        resolveUpload = () => {
          staged.push({ mediaType, name })
          resolve({ id: `img-${stageCalls}` })
        }
      })
    },
    stageFile: async () => ({ id: 'file-1' }),
    noteSent: () => () => {},
    canReferenceChat: () => false,
    speech: () => null,
    canOpenFiles: () => false,
    canOpenTerminal: () => false,
  }
  const sent = []
  const roster = makeRoster({ imageLimits: { maxImageBytes: 1024, maxFileBytes: 4096, maxBatchBytes: 8192 } })
  const addFilesRef = { current: null }
  const inst = mount(Composer, {
    sessionId: 'b1',
    placeholder: 'Message Chief',
    disabled: false,
    running: false,
    onSend: async (text, items, opts) => { sent.push({ text, items, opts }) },
    addFilesRef,
    actions,
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  inst.render()

  // Oversized image relative to host imageLimits (1 KB) is rejected with dynamic size label (not hardcoded 16 MB).
  const tooBig = { name: 'huge.png', type: 'image/png', size: 2048, arrayBuffer: async () => new Uint8Array(2048).buffer }
  addFilesRef.current([tooBig])
  let tree = inst.render()
  assert.match(textOf(tree), /1 KB/)
  assert.equal(textOf(tree).includes('16 MB'), false)

  // Valid image starts uploading immediately on select; first attempt fails -> shows per-item Retry.
  const imgFile = { name: 'pic.png', type: 'image/png', size: 16, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
  addFilesRef.current([imgFile])
  inst.render()
  await tick()
  await tick()
  tree = inst.render()
  const retryBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-retry')[0]
  assert.ok(retryBtn, 'failed attachment upload must render a per-item retry button')

  // Clicking per-item Retry enters uploading state with progressbar, then resolves to ready.
  retryBtn.props.onClick()
  tree = inst.render()
  await tick()
  tree = inst.render()
  assert.equal(all(tree, n => n.props?.role === 'progressbar').length, 1, 'uploading attachment should display progress bar')
  resolveUpload()
  await tick()
  await tick()
  tree = inst.render()
  const thumb = all(tree, n => n.props?.className === 'dsb-attach-thumb')[0]
  assert.equal(thumb.props['data-status'], 'ready')
  assert.equal(staged.length, 1)

  // Clicking pending image thumbnail opens ImageLightbox zoom dialog.
  const zoomBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-thumb-btn')[0]
  zoomBtn.props.onClick()
  tree = inst.render()
  assert.ok(all(tree, n => n.props?.role === 'dialog').length >= 1, 'clicking pending image should open zoom lightbox')

  // stageAttachmentItems reuses already-staged id without calling stageImage again and does not mutate items.
  const preStagedItem = { id: 'att-1', isImage: true, size: 16, stagedId: 'img-2', file: imgFile }
  const reused = await stageAttachmentItems([preStagedItem], actions)
  assert.deepEqual(plain(reused.images), ['img-2'])
  assert.deepEqual(plain(reused.files), [])
  assert.equal(reused.hadPreStaged, true)
  assert.equal(reused.stagedById.get('att-1'), 'img-2')
  assert.equal(stageCalls, 2)

  // Freshly staging an un-staged item must NOT mutate item.stagedId in place.
  const freshItem = { id: 'att-fresh', isImage: false, size: 16, name: 'doc.txt', mediaType: 'text/plain', file: imgFile }
  const freshStaged = await stageAttachmentItems([freshItem], actions)
  assert.deepEqual(plain(freshStaged.files), ['file-1'])
  assert.equal(freshStaged.hadPreStaged, false)
  // Clean up test 1's attachment so draft-keep does not carry it into subsequent tests.
  const rmBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-x')[0]
  rmBtn?.props.onClick()
  inst.render()
})

test('W6 PR C: mid-upload send failure restores retryable attachment (never stuck uploading), remove/switch aborts upload, and stale @file response is ignored across session switch', async () => {
  const abortedSignals = []
  const rejectUploads = []
  let resolveSlowFiles
  const actions = {
    stageImage: (_mediaType, _data, _name, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener?.('abort', () => {
        abortedSignals.push(true)
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
      })
      rejectUploads.push(reject)
    }),
    stageFile: async () => ({ id: 'f-1' }),
    sessionFiles: async (sid, query) => {
      if (sid === 'b1') {
        return new Promise((resolve) => {
          resolveSlowFiles = () => resolve({ files: [{ path: 'secret-b1.js', kind: 'file' }] })
        })
      }
      return { files: [{ path: 'clean-b2.js', kind: 'file' }] }
    },
    noteSent: () => () => {},
    canReferenceChat: () => false,
    speech: () => null,
    canOpenFiles: () => false,
    canOpenTerminal: () => false,
  }
  const roster = makeRoster()
  const addFilesRef = { current: null }
  let failSend = true
  const baseProps = sid => ({
    sessionId: sid,
    placeholder: 'Message',
    disabled: false,
    running: false,
    onSend: async (_text, _items, opts) => {
      if (failSend) {
        // Wait for the pending upload to fail, or reject directly while upload failed.
        if (opts?.pendingUploads) {
          for (const p of opts.pendingUploads.values()) {
            await p.catch(() => {})
          }
        }
        throw new Error('Send failed mid-upload')
      }
    },
    addFilesRef,
    actions,
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })

  const inst = mount(Composer, baseProps('b1'))
  inst.render()

  // 1. Add an image whose upload is still pending; click Send while uploading, fail upload + send -> restored chip must be 'error' (retryable), never stuck 'uploading'.
  const imgFile = { name: 'mid.png', type: 'image/png', size: 16, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
  addFilesRef.current([imgFile])
  inst.render()
  await tick()
  let tree = inst.render()
  assert.equal(all(tree, n => n.props?.className === 'dsb-attach-thumb')[0].props['data-status'], 'uploading')

  const sendBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
  sendBtn.props.onClick()
  for (const reject of rejectUploads.splice(0)) reject(new Error('Upload timed out'))
  await tick()
  await tick()
  await tick()
  tree = inst.render()
  const restoredThumb = all(tree, n => n.props?.className === 'dsb-attach-thumb')[0]
  assert.ok(restoredThumb, 'attachment must be restored after send failure')
  assert.equal(restoredThumb.props['data-status'], 'error', 'restored failed mid-upload attachment must NOT be stuck in uploading')
  assert.ok(all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-retry').length === 1, 'restored failed attachment must expose Retry')

  // 2. Removing an uploading attachment aborts its in-flight upload via AbortSignal.
  const retryBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-retry')[0]
  retryBtn.props.onClick()
  tree = inst.render()
  await tick()
  tree = inst.render()
  const removeBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-x')[0]
  removeBtn.props.onClick()
  tree = inst.render()
  assert.equal(abortedSignals.length, 1, 'removing an uploading attachment must abort its AbortController')

  // 3. Cross-session @file race: type @ in b1, switch to b2 before b1 resolves -> b1 files must never leak into b2's menu.
  let ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: '@sec', selectionStart: 4 } })
  tree = inst.render()
  await tick()
  // Switch session to b2 while b1's sessionFiles is still in flight.
  tree = inst.render(baseProps('b2'))
  resolveSlowFiles?.()
  await tick()
  await tick()
  tree = inst.render(baseProps('b2'))
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: '@', selectionStart: 1 } })
  tree = inst.render(baseProps('b2'))
  await tick()
  tree = inst.render(baseProps('b2'))
  const menuText = textOf(tree)
  assert.equal(menuText.includes('secret-b1.js'), false, 'stale @file response from b1 must never appear in b2')
})

test('W6 PR C: running Enter defaults to queue, setting flips to steer, Cmd/Ctrl+Enter does the opposite, and bare /goal runs directly', async () => {
  const ran = []
  const sent = []
  const actions = {
    composeGoal: id => ran.push(['goal', id]),
    newSideChat: id => ran.push(['side', id]),
    showDetails: id => ran.push(['details', id]),
    openShortcuts: () => ran.push(['shortcuts']),
    sessionSkills: async () => ({ skills: [{ name: 'review', description: 'Code review' }] }),
    sessionFiles: async () => ({ files: [{ path: 'src/app.js', kind: 'file' }] }),
    canReferenceChat: () => false,
    speech: () => null,
    canOpenFiles: () => false,
    canOpenTerminal: () => false,
  }

  // 1. Bot menus include /side, /skills, and @file.
  const roster = makeRoster()
  const dmCmds = buildComposerMenuItems({
    mode: 'command',
    query: '',
    roster,
    sessionId: 'b1',
    actions,
    classicCatalog: { skills: [{ name: 'review', description: 'Code review' }] },
  })
  const sideCmd = dmCmds.find(c => c.code === '/side')
  assert.ok(sideCmd, 'Bot DM slash menu should expose /side')
  assert.equal(sideCmd.kind, 'insert', 'Bot DM /side menu item inserts /side prefix so user can type a side question')
  assert.equal(sideCmd.insertText, '/side ')
  assert.ok(dmCmds.some(c => c.code === '/review' && c.kind === 'insert'), 'Bot slash menu should include skills')

  const dmFiles = buildComposerMenuItems({
    mode: 'mention',
    query: 'app',
    roster,
    sessionId: 'b1',
    actions,
    classicCatalog: { files: [{ path: 'src/app.js', kind: 'file' }] },
  })
  assert.ok(dmFiles.some(item => item.insertText === '@src/app.js '), 'Bot @ menu should include workspace @file items')

  // 2. Running Enter = queue, Cmd+Enter = steer; with runningEnter: 'steer', Enter = steer, Cmd+Enter = queue.
  const makeComposer = (sessionId, prefs) => mount(Composer, {
    sessionId,
    placeholder: 'Message',
    disabled: false,
    running: true,
    onSend: async (text, _items, opts) => { sent.push({ sessionId, text, mode: opts?.mode }) },
    actions,
    useUi: s => s({}),
    useRoster: s => s(makeRoster({ prefs })),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })

  const queueInst = makeComposer('b1', {})
  let tree = queueInst.render()
  let ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: 'queued msg', selectionStart: 10 } })
  tree = queueInst.render()
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
  await tick()
  assert.deepEqual(plain(sent.at(-1)), { sessionId: 'b1', text: 'queued msg', mode: 'queue' })

  tree = queueInst.render()
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: 'steered msg', selectionStart: 11 } })
  tree = queueInst.render()
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {}, stopPropagation() {} })
  await tick()
  assert.deepEqual(plain(sent.at(-1)), { sessionId: 'b1', text: 'steered msg', mode: 'steer' })

  const steerInst = makeComposer('b1', { runningEnter: 'steer' })
  tree = steerInst.render()
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: 'now steer', selectionStart: 9 } })
  tree = steerInst.render()
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
  await tick()
  assert.deepEqual(plain(sent.at(-1)), { sessionId: 'b1', text: 'now steer', mode: 'steer' })

  tree = steerInst.render()
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: 'ctrl queue', selectionStart: 10 } })
  tree = steerInst.render()
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onKeyDown({ key: 'Enter', ctrlKey: true, preventDefault() {}, stopPropagation() {} })
  await tick()
  assert.deepEqual(plain(sent.at(-1)), { sessionId: 'b1', text: 'ctrl queue', mode: 'queue' })

  // 3. Typing bare `/goal` in a group chat and submitting runs composeGoal instead of sending text.
  const roomInst = makeComposer('r1', {})
  tree = roomInst.render()
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: '/goal', selectionStart: 5 } })
  tree = roomInst.render()
  // Dismiss menu with Escape first to verify bare submit path directly.
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = roomInst.render()
  const sendCountBefore = sent.length
  ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
  await tick()
  assert.equal(sent.length, sendCountBefore, 'bare /goal must not be sent as literal chat text')
  assert.deepEqual(ran.at(-1), ['goal', 'r1'])
})

function mountRoomTranscript(scrollerNode) {
  const scrollerRef = { current: scrollerNode }
  const roster = makeRoster()
  const props = {
    sessionId: 'r1',
    activeSessionId: 'r1',
    viewedSessionId: 'r1',
    viewingSubagent: null,
    subagentStack: [],
    subagentAncestors: undefined,
    bot: undefined,
    room: roster.roomsById.r1,
    isRoom: true,
    isAgent: false,
    isClassic: false,
    name: 'Launch',
    readOnly: false,
    pending: [],
    transcriptPending: [],
    scrollerRef,
    transcriptRef: { current: null },
    onClearPendingUsers: () => {},
    onSessionUser: () => {},
    onWritingChange: () => {},
    actions: { roomChat: async () => ({ items: [] }) },
    hooks: {
      useRoster: s => s(roster),
      useSessions: s => s({ ids: [], byId: {} }),
      useSessionStatus: s => s(new Map([['r1', { running: true }]])),
      useUi: s => s({}),
      useWork: s => s({ bots: {}, approvals: [] }),
    },
    feed: { on: () => () => {} },
  }
  const instance = mount(Transcript, props)
  return { render: overrides => instance.render({ ...props, ...overrides }) }
}

test('W6 PR C: streaming upward scroll intent (wheel, touch, keyboard) immediately stops auto-following without snapping back', () => {
  const scrollerNode = { scrollTop: 950, scrollHeight: 1000, clientHeight: 500 }
  const inst = mountRoomTranscript(scrollerNode)
  let tree = inst.render()
  let scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'true')

  // 1. Upward wheel immediately stops following even while within 80px of bottom.
  scrollerNode.scrollTop = 470 // dist = 30 (< FOLLOW_PX 80)
  scrollerEl.props.onWheel({ deltaY: -20 })
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'false')

  // Re-rendering with new streaming content does NOT snap back to bottom while user broke follow.
  scrollerNode.scrollHeight = 1040
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'false')
  assert.equal(scrollerNode.scrollTop, 470)

  // Scrolling all the way back to bottom re-engages follow.
  scrollerNode.scrollTop = 540
  scrollerEl.props.onScroll()
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'true')

  // 2. Touch drag downward (scrolling up into history) stops following immediately.
  scrollerEl.props.onTouchStart({ touches: [{ clientY: 200 }] })
  scrollerEl.props.onTouchMove({ touches: [{ clientY: 220 }] })
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'false')

  // Re-engage via back-to-bottom button, then verify PageUp breaks follow immediately.
  const toBottomBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-to-bottom')[0]
  assert.ok(toBottomBtn)
  toBottomBtn.props.onClick()
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'true')

  // A focused control that consumed the key (preventDefault) does not scroll, so follow stays on.
  scrollerEl.props.onKeyDown({ key: 'ArrowUp', defaultPrevented: true, target: { tagName: 'BUTTON' } })
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'true')

  scrollerEl.props.onKeyDown({ key: 'PageUp', target: { tagName: 'DIV' } })
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'false')

  // 3. Gentle trackpad upward scroll (-4px) stays detached on subsequent onScroll at dist=4 (must NOT snap back).
  toBottomBtn.props.onClick()
  scrollerNode.scrollTop = 540 // at bottom (scrollHeight 1040, clientHeight 500)
  scrollerEl.props.onScroll()
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'true')

  scrollerEl.props.onWheel({ deltaY: -4, target: scrollerNode })
  scrollerNode.scrollTop = 536 // dist = 4px from bottom (< 20px, moving upward!)
  scrollerEl.props.onScroll()
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'false', 'gentle -4px upward scroll must NOT re-engage follow on onScroll')

  // Re-engage by scrolling down to bottom (delta > 0, dist <= 1).
  scrollerNode.scrollTop = 540
  scrollerEl.props.onScroll()
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'true')

  // 4. Upward wheel inside an unscrollable transcript does NOT break follow.
  scrollerNode.scrollHeight = 500
  scrollerNode.scrollTop = 0
  scrollerEl.props.onWheel({ deltaY: -10, target: scrollerNode })
  tree = inst.render()
  scrollerEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
  assert.equal(scrollerEl.props['data-bt-following-tail'], 'true', 'wheel on unscrollable transcript must not falsely break follow')
})

test('chat follows layout growth without overriding deliberate scroll-away', (t) => {
  const observed = new Set()
  let resized
  sandbox.ResizeObserver = class {
    constructor(callback) { resized = callback }
    observe(node) { observed.add(node) }
    disconnect() { observed.clear() }
  }
  t.after(() => { delete sandbox.ResizeObserver })

  const column = {}
  let top = 0
  const scrollerNode = {
    scrollHeight: 1000,
    clientHeight: 500,
    get scrollTop() { return top },
    set scrollTop(value) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)) },
    querySelector: () => column,
  }
  const inst = mountRoomTranscript(scrollerNode)
  let viewedSessionId = 'r1'
  const render = () => inst.render({ activeSessionId: viewedSessionId, viewedSessionId })
  const findScroller = tree => all(tree, n => n.props?.className === 'dsb-scroll')[0]
  const renderScroller = () => findScroller(render())
  let scroller = renderScroller()
  assert.equal(scrollerNode.scrollTop, 500)

  scrollerNode.scrollHeight = 1220
  // A queued scroll from the initial jump may arrive before ResizeObserver.
  scroller.props.onScroll()
  resized?.()
  scroller = renderScroller()
  assert.equal(scrollerNode.scrollTop, 720)
  assert.equal(scroller.props['data-bt-following-tail'], 'true')
  assert.deepEqual(observed, new Set([column, scrollerNode]))

  // A smaller viewport can uncover the tail without a scroll event or a re-render.
  scrollerNode.clientHeight = 400
  resized()
  assert.equal(scrollerNode.scrollTop, 820)

  // A scrollbar drag does not need a wheel, touch or key event to stop following.
  scrollerNode.scrollTop = 620
  scroller.props.onScroll()
  scrollerNode.scrollHeight = 1500
  resized()
  scroller = renderScroller()
  assert.equal(scrollerNode.scrollTop, 620)
  assert.equal(scroller.props['data-bt-following-tail'], 'false')

  scrollerNode.scrollTop = 1100
  scroller.props.onScroll()
  scrollerNode.scrollHeight = 1600
  resized()
  assert.equal(scrollerNode.scrollTop, 1200)
  assert.equal(renderScroller().props['data-bt-following-tail'], 'true')

  scroller.props.onWheel({ deltaY: -150, target: scrollerNode })
  scrollerNode.scrollTop = 1050
  scroller.props.onScroll()
  scrollerNode.scrollHeight = 500
  scrollerNode.scrollTop = 1050 // The browser clamps to the end of the smaller range.
  scroller.props.onScroll()
  resized()
  assert.equal(scrollerNode.scrollTop, 100)
  assert.equal(renderScroller().props['data-bt-following-tail'], 'false')

  scrollerNode.scrollHeight = 400
  scrollerNode.scrollTop = 100 // The whole conversation now fits.
  resized()
  const tree = render()
  assert.equal(findScroller(tree).props['data-bt-following-tail'], 'true')
  assert.equal(all(tree, n => n.props?.className === 'bt-to-bottom').length, 0)

  scrollerNode.scrollHeight = 650
  resized()
  assert.equal(scrollerNode.scrollTop, 250)

  scroller.props.onWheel({ deltaY: -50, target: scrollerNode })
  scrollerNode.scrollTop = 200
  scroller.props.onScroll()
  scrollerNode.scrollHeight = 400
  scrollerNode.scrollTop = 200
  scroller.props.onScroll() // A clamped scroll can also arrive before the resize notification.
  assert.equal(renderScroller().props['data-bt-following-tail'], 'true')

  scrollerNode.scrollHeight = 470
  viewedSessionId = 'r1-next-part'
  scroller = renderScroller()
  assert.equal(scrollerNode.scrollTop, 70)
  scrollerNode.scrollHeight = 700
  scroller.props.onScroll()
  assert.equal(scrollerNode.scrollTop, 300, 'a part switch must record the new scroll range before the next growth')
})

test('W6 PR C: FailedSendBar never stores stale uploading snapshots and Restore re-triggers upload only for unstaged items', async () => {
  clearFailedSends()
  const stagedCalls = []
  let failPendingUpload
  let resolveReadyUpload
  let resolveRestoredUpload
  let imgAttempts = 0
  let fileAttempts = 0
  const actions = {
    stageImage: (_mediaType, _data, name) => {
      imgAttempts += 1
      stagedCalls.push(['image', name, imgAttempts])
      if (imgAttempts === 1) {
        return new Promise((_resolve, reject) => {
          failPendingUpload = () => reject(new Error('upload lost'))
        })
      }
      return new Promise((resolve) => {
        resolveRestoredUpload = () => resolve({ id: 'img-restored-2' })
      })
    },
    stageFile: (name) => {
      fileAttempts += 1
      stagedCalls.push(['file', name, fileAttempts])
      return new Promise((resolve) => {
        resolveReadyUpload = () => resolve({ id: 'file-ready-1' })
      })
    },
    noteSent: () => () => {},
    canReferenceChat: () => false,
    speech: () => null,
    canOpenFiles: () => false,
    canOpenTerminal: () => false,
  }
  let rejectSend = null
  const roster = makeRoster()
  const addFilesRef = { current: null }
  const inst = mount(Composer, {
    sessionId: 'b1',
    placeholder: 'Message Chief',
    disabled: false,
    running: false,
    onSend: () => new Promise((_resolve, reject) => { rejectSend = reject }),
    addFilesRef,
    actions,
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  inst.render()

  // Add one image (will stay uploading / fail) and one file (will finish uploading before send rejects).
  const imgFile = { name: 'pending.png', type: 'image/png', size: 16, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
  const docFile = { name: 'ready.txt', type: 'text/plain', size: 12, arrayBuffer: async () => new Uint8Array([4, 5, 6]).buffer }
  addFilesRef.current([imgFile, docFile])
  inst.render()
  await tick()
  let tree = inst.render()
  assert.equal(imgAttempts, 1)
  assert.equal(fileAttempts, 1)

  // Clicking Send while uploading is blocked and surfaces an inline notice instead of dispatching onSend.
  let sendBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
  assert.equal(sendBtn.props.disabled, true, 'Send button must stay disabled while attachments are uploading')
  sendBtn.props.onClick()
  tree = inst.render()
  assert.equal(rejectSend, null, 'onSend must not run while attachments are uploading')
  assert.ok(JSON.stringify(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error')[0]).includes('Still uploading'))

  // If an upload fails, Send stays blocked with an error notice until retried or removed.
  failPendingUpload()
  resolveReadyUpload()
  await tick()
  await tick()
  tree = inst.render()
  sendBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
  assert.equal(sendBtn.props.disabled, true, 'Send button must stay disabled when an attachment failed to upload')
  sendBtn.props.onClick()
  tree = inst.render()
  assert.equal(rejectSend, null, 'onSend must not run when an attachment failed')
  assert.ok(JSON.stringify(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error')[0]).includes('Remove or retry failed attachments'))

  // Retry the failed image, settle it, then click Send and type a next draft before onSend fails.
  const retryBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-retry')[0]
  assert.ok(retryBtn, 'failed image shows retry button')
  retryBtn.props.onClick()
  await tick()
  tree = inst.render()
  assert.equal(imgAttempts, 2)
  resolveRestoredUpload()
  await tick()
  await tick()
  tree = inst.render()
  sendBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
  assert.equal(sendBtn.props.disabled, false, 'Send button enables once all attachments are ready')
  sendBtn.props.onClick()
  tree = inst.render()
  const ta = all(tree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: 'next draft', selectionStart: 10 } })
  tree = inst.render()

  rejectSend(new Error('Send failed'))
  await tick()
  await tick()
  tree = inst.render()

  // FailedSendBar snapshot must never store stale uploading status and preserves settled ready attachments.
  const savedEntries = pendingFailedByChat.get('b1') ?? []
  assert.equal(savedEntries.length, 1)
  const [savedImg, savedDoc] = savedEntries[0].items
  assert.equal(savedImg.status, 'ready')
  assert.equal(savedImg.stagedId, 'img-restored-2')
  assert.equal(savedDoc.status, 'ready', 'FailedSendBar must preserve already-settled ready attachment')
  assert.equal(savedDoc.stagedId, 'file-ready-1')

  // Clicking "Restore to input" re-triggers upload ONLY for the unstaged image, not the already-staged file.
  savedImg.status = 'error'
  savedImg.stagedId = null
  const restoreBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0]
  assert.ok(restoreBtn, 'FailedSendBar should render Restore button')
  restoreBtn.props.onClick()
  tree = inst.render()
  await tick()
  tree = inst.render()
  assert.equal(imgAttempts, 3, 'restoreFailedSend must re-trigger upload for unstaged attachment')
  assert.equal(fileAttempts, 1, 'restoreFailedSend must NOT re-upload an already-ready staged attachment')
  const restoredThumb = all(tree, n => n.props?.className === 'dsb-attach-thumb')[0]
  assert.equal(restoredThumb.props['data-status'], 'uploading')

  resolveRestoredUpload()
  await tick()
  await tick()
  tree = inst.render()
  assert.equal(all(tree, n => n.props?.className === 'dsb-attach-thumb')[0].props['data-status'], 'ready')
  clearFailedSends()
})

test('attachment upload auto-retries transient transport/unsolicited-abort errors, survives chatKey hydration, and never strands uploading state', async () => {
  clearFailedSends()
  const prevSetTimeout = sandbox.setTimeout
  const prevClearTimeout = sandbox.clearTimeout
  sandbox.setTimeout = setTimeout
  sandbox.clearTimeout = clearTimeout
  let uploadCalls = 0
  const transientIdemKeys = []
  let resolveHydratedUpload
  const rosterRef = { current: { ready: false, prefs: {}, bots: [], byId: {}, rooms: [], roomsById: {} } }
  const addFilesRef = { current: null }
  let rejectFirstSend = null

  const actions = {
    uploadAttachment: async (file, opts) => {
      uploadCalls += 1
      if (file.name === 'transient.PNG') {
        transientIdemKeys.push(opts?.idempotencyKey)
        if (uploadCalls === 1) {
          throw Object.assign(new Error('Upload failed'), { code: 'bot/network', transport: true })
        }
        return { id: 'img-auto-retried' }
      }
      if (file.name === 'unsolicited-abort.png') {
        const err = new Error('Upload aborted')
        err.name = 'AbortError'
        throw err
      }
      if (file.name === 'hydrate.png') {
        return new Promise((resolve) => { resolveHydratedUpload = () => resolve({ id: 'img-hydrated-ok' }) })
      }
      return { id: `staged-${uploadCalls}` }
    },
    noteSent: () => () => {},
    canReferenceChat: () => false,
    speech: () => null,
    canOpenFiles: () => false,
    canOpenTerminal: () => false,
  }

  const inst = mount(Composer, {
    sessionId: 'sess-b1',
    placeholder: 'Message Chief',
    disabled: false,
    running: false,
    onSend: () => new Promise((_resolve, reject) => { rejectFirstSend = reject }),
    addFilesRef,
    actions,
    useUi: s => s({}),
    useRoster: s => s(rosterRef.current),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  try {
    inst.render()

    // 1. Extension-only image (empty file.type, uppercase .PNG) is recognized as an image,
    //    and a transient transport failure auto-retries once silently to reach `ready`.
    const transientImg = { name: 'transient.PNG', type: '', size: 32, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
    addFilesRef.current([transientImg])
    inst.render()
    await new Promise(resolve => setTimeout(resolve, 320))
    await tick()
    let tree = inst.render()
    assert.equal(uploadCalls, 2, 'transient transport upload failure must auto-retry once')
    assert.equal(transientIdemKeys.length, 2)
    assert.ok(typeof transientIdemKeys[0] === 'string' && transientIdemKeys[0] !== '')
    assert.equal(transientIdemKeys[1], transientIdemKeys[0], 'auto-retry must reuse the same idempotencyKey')
    const thumb = all(tree, n => n.props?.className === 'dsb-attach-thumb')[0]
    assert.ok(thumb, 'extension-inferred .PNG file must render as image thumbnail')
    assert.equal(thumb.props['data-status'], 'ready')
    assert.equal(all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.disabled, false)

    // Remove first image before testing unsolicited AbortError.
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-x')[0].props.onClick()
    inst.render()

    // 2. Unsolicited AbortError (not caused by user cancel/switch) retries once and then transitions
    //    to `error` (never stranded permanently in `uploading`).
    const abortImg = { name: 'unsolicited-abort.png', type: 'image/png', size: 24, arrayBuffer: async () => new Uint8Array([5, 6]).buffer }
    addFilesRef.current([abortImg])
    inst.render()
    await new Promise(resolve => setTimeout(resolve, 320))
    await tick()
    tree = inst.render()
    const abortThumb = all(tree, n => n.props?.className === 'dsb-attach-thumb')[0]
    assert.equal(abortThumb.props['data-status'], 'error', 'unsolicited AbortError must settle into retryable error, never stay uploading forever')

    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-x')[0].props.onClick()
    inst.render()

    // 3. Roster hydration changing chatKey from sessionId ('sess-b1') to chatId ('b1') mid-upload
    //    must still patch the in-flight attachment to `ready` instead of stranding it in `uploading`.
    const hydrateImg = { name: 'hydrate.png', type: 'image/png', size: 24, arrayBuffer: async () => new Uint8Array([7, 8]).buffer }
    addFilesRef.current([hydrateImg])
    inst.render()
    await tick()
    const bot = { id: 'b1', sessionId: 'sess-b1', name: 'Chief', color: 'blue', parts: [] }
    rosterRef.current = { ready: true, prefs: {}, bots: [bot], byId: { b1: bot, 'sess-b1': bot }, rooms: [], roomsById: {} }
    inst.render()
    resolveHydratedUpload()
    await tick()
    await tick()
    tree = inst.render()
    const hydratedThumb = all(tree, n => n.props?.className === 'dsb-attach-thumb')[0]
    assert.equal(hydratedThumb.props['data-status'], 'ready', 'attachment must settle to ready after chatKey hydrates from sessionId to chatId')
    assert.equal(all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.disabled, false)

    // 4. Non-transport send failure into an empty composer preserves already-staged attachments
    //    without re-uploading them, AND automatically re-triggers upload for unstaged items.
    let restoreUploadCalls = 0
    actions.uploadAttachment = async () => {
      restoreUploadCalls += 1
      return { id: `img-reupload-${restoreUploadCalls}` }
    }
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    tree = inst.render()
    assert.equal(typeof rejectFirstSend, 'function')
    rejectFirstSend(Object.assign(new Error('Refused'), { code: 'bot/refused' }))
    await tick()
    await tick()
    tree = inst.render()
    const restoredAfterFail = all(tree, n => n.props?.className === 'dsb-attach-thumb')[0]
    assert.equal(restoredAfterFail.props['data-status'], 'ready', 'already-staged attachment stays ready on restoreFailed')
    assert.equal(restoreUploadCalls, 0, 'restoreFailed must not re-upload already-staged attachment')

    // 5. When an unstaged attachment is restored via restoreFailed (e.g. eager upload was skipped
    //    because uploadAttachment wasn't available initially, then becomes available before retry),
    //    restoreFailed automatically re-triggers upload and settles it to `ready`.
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-x')[0].props.onClick()
    inst.render()
    const prevUploadAttachment = actions.uploadAttachment
    const prevStageImage = actions.stageImage
    const prevFetch = sandbox.fetch
    actions.uploadAttachment = undefined
    actions.stageImage = undefined
    sandbox.fetch = undefined
    const unstagedImg = { name: 'unstaged-restore.png', type: 'image/png', size: 20, arrayBuffer: async () => new Uint8Array([9, 10]).buffer }
    addFilesRef.current([unstagedImg])
    tree = inst.render()
    // Without staging transport, item stays status='ready' with stagedId=null so Send can dispatch.
    actions.uploadAttachment = async () => {
      restoreUploadCalls += 1
      return { id: `img-restored-unstaged-${restoreUploadCalls}` }
    }
    actions.stageImage = prevStageImage
    sandbox.fetch = prevFetch
    rejectFirstSend = null
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    tree = inst.render()
    assert.equal(typeof rejectFirstSend, 'function')
    rejectFirstSend(Object.assign(new Error('Refused'), { code: 'bot/refused' }))
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(restoreUploadCalls, 1, 'restoreFailed must automatically re-trigger upload for unstaged attachment')
    const reuploadedThumb = all(tree, n => n.props?.className === 'dsb-attach-thumb')[0]
    assert.equal(reuploadedThumb.props['data-status'], 'ready', 'unstaged item restored via restoreFailed settles to ready')
    actions.uploadAttachment = prevUploadAttachment
  } finally {
    sandbox.setTimeout = prevSetTimeout
    sandbox.clearTimeout = prevClearTimeout
    inst.unmount?.()
    clearFailedSends()
  }
})

test('composer-upload lazy wrapper handles pre-staged short-circuit, AbortSignal, NOT_DELIVERED tagging, and retry attempt++', async () => {
  const attempts = []
  const bundled = await build({
    stdin: {
      contents: `
        export { stageSingleAttachment, stageAttachmentItems } from './app/ui/src/composer-area.js'
        export { DELIVERY_PHASE } from './ds-bot/src/client/rpc-error.js'
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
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
      name: 'composer-upload-lazy-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: 'assistant-stream.js', namespace: 'cu-stream' }))
        bundler.onLoad({ filter: /.*/, namespace: 'cu-stream' }, () => ({
          contents: 'export const assembleAssistantStream = () => null; export const createAssistantStreamAccumulator = () => ({ apply() {}, snapshot: () => null })',
          loader: 'js',
        }))
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'cu-prim' }))
        bundler.onLoad({ filter: /.*/, namespace: 'cu-prim' }, () => ({
          contents: `
            export const MenuPopover = () => null
            export const Dialog = () => null
            export const HoverTip = ({ children }) => children
            export const IconButton = () => null
            export const MarkdownText = () => null
            export const FileTypeIcon = () => null
            export const JsonBlock = () => null
            export const fileExtension = () => ''
            export const projectUserText = t => t
            export const fileSizeText = n => String(n)
          `,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /retryable-lazy\.js$/ }, () => ({ path: 'retryable-lazy.js', namespace: 'cu-rl' }))
        bundler.onLoad({ filter: /.*/, namespace: 'cu-rl' }, () => ({
          contents: `
            export function createChunkLoader(fn, pattern) {
              if (pattern && String(pattern).includes('composer-upload')) {
                return async (attempt = 0) => globalThis.__cuLoadUpload(attempt)
              }
              return async () => fn()
            }
            export function createRetryableLazy(loader, pick) { return () => null }
            export function reloadWindowSafely() {}
          `,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /composer-upload\.js$/ }, () => ({ path: 'composer-upload.js', namespace: 'cu-mod' }))
        bundler.onLoad({ filter: /.*/, namespace: 'cu-mod' }, () => ({ contents: 'export const stageSingleAttachment = () => null; export const stageAttachmentItems = () => null', loader: 'js' }))
      },
    }],
  })
  const mod = { exports: {} }
  const cuSandbox = {
    module: mod,
    exports: mod.exports,
    require: id => (id === 'react' ? { createElement: () => null, Fragment: Symbol('F'), Component: class {}, memo: fn => fn, forwardRef: fn => fn, createContext: d => ({ _defaultValue: d, Provider: () => null, Consumer: () => null }), useContext: () => null, useState: v => [v, () => {}], useEffect() {}, useLayoutEffect() {}, useMemo: fn => fn(), useCallback: fn => fn, useRef: v => ({ current: v }) } : id === 'react-dom' ? { createPortal: n => n } : {}),
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    window: { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: { createElement: () => ({ style: {} }), body: {} },
    __cuLoadUpload: async (attempt) => {
      attempts.push(attempt)
      if (attempt === 0) throw new Error('chunk 404')
      return {
        stageSingleAttachment: async () => 'staged-after-retry',
        stageAttachmentItems: async () => ({ images: ['staged-after-retry'], files: [], hadPreStaged: false, stagedById: new Map([['i1', 'staged-after-retry']]) }),
      }
    },
  }
  runInNewContext(bundled.outputFiles[0].text, cuSandbox)
  const { stageSingleAttachment, stageAttachmentItems, DELIVERY_PHASE } = mod.exports

  // 1) Pre-staged items within limits skip lazy chunk load completely.
  const preStaged = await stageAttachmentItems([{ id: 'p1', isImage: true, size: 100, stagedId: 'srv-1' }], {})
  assert.equal(attempts.length, 0, 'pre-staged items within limits must not fetch composer-upload chunk')
  assert.deepEqual([...preStaged.images], ['srv-1'])
  assert.equal(preStaged.hadPreStaged, true)
  assert.equal(preStaged.stagedById.get('p1'), 'srv-1')

  // 2) Pre-aborted stageSingleAttachment throws AbortError without fetching chunk.
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(() => stageSingleAttachment({ id: 'a1' }, {}, { signal: ac.signal }), err => err?.name === 'AbortError')
  assert.equal(attempts.length, 0, 'aborted call must not fetch composer-upload chunk')

  // 3) First chunk failure is tagged DELIVERY_PHASE.NOT_DELIVERED.
  await assert.rejects(
    () => stageSingleAttachment({ id: 'f1' }, {}),
    err => err?.phase === DELIVERY_PHASE.NOT_DELIVERED && /chunk 404/.test(err.message),
  )
  assert.deepEqual(attempts, [0])

  // 4) Retry after failure uses cache-busting attempt=1 and recovers cleanly.
  const recovered = await stageSingleAttachment({ id: 'f1' }, {})
  assert.equal(recovered, 'staged-after-retry')
  assert.deepEqual(attempts, [0, 1])
})
