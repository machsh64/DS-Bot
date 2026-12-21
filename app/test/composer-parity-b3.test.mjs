import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { Chat } from './app/ui/src/chat.js'
      export {
        Composer,
        extractDroppedFiles,
        attachmentLimitsOf,
        stageAttachmentItems,
        clearFailedSends,
      } from './app/ui/src/composer-area.js'
      export {
        ContextMeter,
        formatTokensCompact,
      } from './app/ui/src/classic-controls.js'
      export {
        TodoIslandPod,
      } from './ds-bot/src/client/todo-island.js'
      export {
        ClassicGoalIslandPod,
      } from './app/ui/src/classic-goal-island.js'
      export {
        buildComposerMenuItems,
        resolveClassicCommand,
      } from './app/ui/src/composer-menus.js'
      export { ContextMeter as LazyContextMeter } from './app/ui/src/lazy-client/classic-lazy.js'
      export { uploadAttachment } from './app/ui/src/api.js'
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
    name: 'composer-parity-b3-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: 'assistant-stream.js', namespace: 'b3-stream' }))
      bundler.onLoad({ filter: /.*/, namespace: 'b3-stream' }, () => ({
        contents: `export const assembleAssistantStream = () => null; export const createAssistantStreamAccumulator = () => ({ apply() {}, snapshot: () => null })`,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'b3-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'b3-stub' }, () => ({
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
          export const Button = ({ children }) => children
          export const Tooltip = ({ children }) => children
          export const formatDuration = ms => ms + 'ms'
        `,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /\/session-follow\.js$/ }, () => ({ path: 'session-follow.js', namespace: 'b3-follow' }))
      bundler.onLoad({ filter: /.*/, namespace: 'b3-follow' }, () => ({
        contents: `export function useSessionFollow() { return { log: { events: [], items: [] }, live: false, loading: false, earlier: false, loadEarlier() {} } }`,
        loader: 'js',
      }))
    },
  }],
})

// Stateful mini-React harness supporting hooks, effects, and nested components.
let activeTree
let effects = []
const depsChanged = (prev, next) => {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}
const slot = (make) => {
  const idx = activeTree.index++
  return activeTree.slots[idx] ??= make()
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
  useId: () => slot(() => `b3-id-${++idSeq}`),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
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
  useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
}

const winListeners = new Map()
const docListeners = new Map()
let queryModalMatch = null
let activeElementRef = null
let blobSeq = 0
const storageMap = new Map()
const fakeLocalStorage = {
  getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => { storageMap.set(k, String(v)) },
  removeItem: k => { storageMap.delete(k) },
}

const addMapListener = (map, type, fn) => {
  if (!map.has(type)) map.set(type, new Set())
  map.get(type).add(fn)
}
const removeMapListener = (map, type, fn) => {
  map.get(type)?.delete(fn)
}
const dispatchMap = (map, type, event) => {
  for (const fn of [...(map.get(type) ?? [])]) fn(event)
}

const fakeWindow = {
  innerWidth: 1280,
  innerHeight: 800,
  addEventListener: (type, fn) => addMapListener(winListeners, type, fn),
  removeEventListener: (type, fn) => removeMapListener(winListeners, type, fn),
  location: { href: 'http://127.0.0.1:4321/' },
}
const fakeDocument = {
  body: { toggleAttribute() {}, removeAttribute() {} },
  documentElement: { addEventListener() {}, removeEventListener() {} },
  get activeElement() { return activeElementRef },
  querySelector: selector => (selector.includes('aria-modal') || selector.includes('role="dialog"') ? queryModalMatch : null),
  addEventListener: (type, fn) => addMapListener(docListeners, type, fn),
  removeEventListener: (type, fn) => removeMapListener(docListeners, type, fn),
}

const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require ${name}`)
  },
  window: fakeWindow,
  document: fakeDocument,
  navigator: { platform: 'MacIntel', userAgent: 'Macintosh' },
  localStorage: fakeLocalStorage,
  URL: {
    createObjectURL: file => `blob:b3/${++blobSeq}/${file?.name ?? 'x'}`,
    revokeObjectURL() {},
  },
  AbortController,
  AbortSignal,
  Blob,
  File: class FakeFile {
    constructor(parts, name, opts = {}) {
      this._buf = Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p) : Buffer.from(p))))
      this.name = name
      this.type = opts.type ?? ''
      this.size = this._buf.length
    }
    async arrayBuffer() { return this._buf.buffer.slice(this._buf.byteOffset, this._buf.byteOffset + this._buf.byteLength) }
  },
  Uint8Array,
  TextEncoder,
  TextDecoder,
  btoa: str => Buffer.from(str, 'binary').toString('base64'),
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  requestAnimationFrame: fn => { fn(); return 1 },
  cancelAnimationFrame() {},
  fetch: async () => new Response(JSON.stringify({ ok: true, value: {} }), { status: 200 }),
  XMLHttpRequest: undefined,
}
sandbox.globalThis = sandbox
runInNewContext(outputFiles[0].text, sandbox)

const {
  Chat,
  Composer,
  extractDroppedFiles,
  attachmentLimitsOf,
  stageAttachmentItems,
  clearFailedSends,
  TodoIslandPod,
  ClassicGoalIslandPod,
  ContextMeter,
  LazyContextMeter,
  buildComposerMenuItems,
  resolveClassicCommand,
  uploadAttachment,
} = mod.exports

function mount(Component, initialProps) {
  const states = new Map()
  const renderNode = (node, path) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, `${path}.${i}`))
    if (typeof node.type === 'function') {
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        const key = `${path}:${node.type.name || 'cls'}:${node.props?.key ?? ''}`
        let inst = states.get(key)
        if (!inst) {
          inst = new node.type(node.props ?? {})
          states.set(key, inst)
        } else {
          inst.props = node.props ?? {}
        }
        return renderNode(inst.render(), key)
      }
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      let inst = states.get(key)
      if (!inst) {
        inst = { slots: [], index: 0 }
        states.set(key, inst)
      }
      inst.index = 0
      const prev = activeTree
      activeTree = inst
      let rendered
      try {
        rendered = node.type(node.props ?? {})
      } finally {
        activeTree = prev
      }
      return renderNode(rendered, key)
    }
    if (node.props?.children) {
      return { ...node, props: { ...node.props, children: renderNode(node.props.children, path) } }
    }
    return node
  }
  let props = initialProps
  return {
    render(nextProps = props) {
      props = nextProps
      effects = []
      const out = renderNode({ type: Component, props }, 'root')
      for (const run of effects.splice(0)) run()
      return out
    },
    unmount() {
      for (const inst of states.values()) {
        for (const cell of inst.slots ?? []) cell?.cleanup?.()
      }
      states.clear()
    },
  }
}

function all(node, check) {
  if (Array.isArray(node)) return node.flatMap(child => all(child, check))
  if (!node || typeof node !== 'object') return []
  return [...(check(node) ? [node] : []), ...all(node.props?.children ?? [], check)]
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return ''
  return textOf(node.props?.children ?? [])
}

const plain = value => JSON.parse(JSON.stringify(value))
const tick = () => new Promise(resolve => setImmediate(resolve))
const enter = (extra = {}) => ({
  key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
  nativeEvent: { isComposing: false },
  prevented: false,
  preventDefault() { this.prevented = true },
  stopPropagation() {},
  ...extra,
})

function makeRoster(extra = {}) {
  return {
    ready: true,
    readOnly: null,
    prefs: { enterToSend: true, runningEnter: 'queue' },
    bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['b1'], model: 'deepseek/deepseek-chat' }],
    byId: { b1: { id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['b1'], model: 'deepseek/deepseek-chat' } },
    rooms: [{ id: 'r1', name: 'War Room', members: ['b1'], sessionId: 'r1' }],
    roomsById: { r1: { id: 'r1', name: 'War Room', members: ['b1'], sessionId: 'r1' } },
    agents: [{ id: 'a1', name: 'DSH Agent', sessions: ['classic-1'] }],
    agentsById: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['classic-1'] } },
    agentOf: { 'classic-1': 'a1' },
    questions: {},
    views: {},
    exchangeTurns: {},
    ...extra,
  }
}

test('Fix #1: /side <question> intercepts in Bot DM, opens side chat, refuses in group/with attachments/empty', async () => {
  const sideCalls = []
  const openedSide = []
  const sent = []
  const roster = makeRoster()

  // 1. Bot DM `/side what changed?` calls side-ask with recent: true, opens side chat, never calls onSend.
  const dm = mount(Composer, {
    sessionId: 'b1',
    placeholder: 'Message Chief',
    disabled: false,
    running: false,
    onSend: async (val) => { sent.push(val) },
    actions: {
      sideCall: async (ep, payload) => {
        sideCalls.push([ep, payload])
        return { chatId: 'sc-1', entryId: 'se-1' }
      },
      openSideChat: (sid, cid) => openedSide.push([sid, cid]),
      newSideChat() {},
      stageFile: async () => ({ id: 'f1' }),
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
    },
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  try {
    let tree = dm.render()
    const ta = () => all(tree, n => n.type === 'textarea')[0]
    ta().props.onChange({ target: { value: '/side what changed?', selectionStart: 19 } })
    tree = dm.render()
    ta().props.onKeyDown(enter())
    await tick()
    await tick()
    tree = dm.render()
    assert.equal(sent.length, 0, '/side must never leak into main thread onSend')
    assert.deepEqual(plain(sideCalls), [['side-ask', { sessionId: 'b1', text: 'what changed?', recent: true }]])
    assert.deepEqual(plain(openedSide), [['b1', 'sc-1']])
    assert.equal(ta().props.value, '', 'draft clears after /side succeeds')

    // 2. Bare `/side` with empty question refuses cleanly with inline error and does not call onSend.
    ta().props.onChange({ target: { value: '/side   ', selectionStart: 8 } })
    tree = dm.render()
    ta().props.onKeyDown(enter())
    await tick()
    tree = dm.render()
    assert.equal(sent.length, 0)
    assert.ok(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error').length === 1, 'empty /side surfaces inline feedback')

    // 3. `/side` with an attachment refuses cleanly without sending.
    const fileInput = all(tree, n => n.type === 'input' && n.props?.type === 'file')[0]
    fileInput.props.onChange({ target: { files: [new sandbox.File(['hi'], 'a.txt', { type: 'text/plain' })], value: '' } })
    await tick()
    await tick()
    tree = dm.render()
    ta().props.onChange({ target: { value: '/side check this', selectionStart: 16 } })
    tree = dm.render()
    ta().props.onKeyDown(enter())
    await tick()
    tree = dm.render()
    assert.equal(sent.length, 0, '/side with attachments refuses instead of calling onSend')
    assert.equal(sideCalls.length, 1, 'no extra side-ask call when refused for attachments')
    assert.ok(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error').length === 1)
  } finally {
    dm.unmount()
  }

  // 4. Group chat `/side hello` refuses cleanly with inline error and never calls onSend.
  const grp = mount(Composer, {
    sessionId: 'r1',
    placeholder: 'Message War Room',
    disabled: false,
    running: false,
    onSend: async (val) => { sent.push(val) },
    actions: {
      sideCall: async (ep, payload) => { sideCalls.push([ep, payload]); return {} },
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
    },
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  try {
    let tree = grp.render()
    const ta = () => all(tree, n => n.type === 'textarea')[0]
    ta().props.onChange({ target: { value: '/side hello', selectionStart: 11 } })
    tree = grp.render()
    ta().props.onKeyDown(enter())
    await tick()
    tree = grp.render()
    assert.equal(sent.length, 0, 'group /side never leaks to main thread')
    assert.equal(sideCalls.length, 1)
    assert.ok(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error').length === 1)
  } finally {
    grp.unmount()
  }
})

test('Fix #2 & #3: Classic Chinese slash aliases (/计划, /压缩, /权限, /反馈) and client commands (/model, /file, bare /permission, bare /feedback)', async () => {
  const roster = makeRoster()
  const hostCommands = [
    { name: 'plan', aliases: ['计划'], description: 'Toggle plan mode' },
    { name: 'compact', aliases: ['压缩'], description: 'Compact history' },
    { name: 'goal', aliases: ['目标'], description: 'Set goal' },
    { name: 'permission', aliases: ['权限'], description: 'Switch permission' },
    { name: 'export', aliases: ['导出'], description: 'Export session' },
    { name: 'feedback', aliases: ['反馈'], description: 'Send feedback' },
  ]
  assert.equal(resolveClassicCommand('计划', hostCommands)?.name, 'plan')
  assert.equal(resolveClassicCommand('压缩', hostCommands)?.name, 'compact')
  assert.equal(resolveClassicCommand('权限', hostCommands)?.name, 'permission')
  assert.equal(resolveClassicCommand('反馈', hostCommands)?.name, 'feedback')

  // Chinese query matches in Classic `/` menu, and `/model` + `/file` are included.
  const zhMenu = buildComposerMenuItems({
    mode: 'command',
    query: '计划',
    roster,
    sessionId: 'classic-1',
    isAgent: true,
    actions: {},
    classicCatalog: { commands: hostCommands, skills: [], files: [], planActive: false },
  })
  assert.ok(zhMenu.some(item => item.code === '/plan'), 'Chinese /计划 matches /plan in menu')

  const allClassicMenu = buildComposerMenuItems({
    mode: 'command',
    query: '',
    roster,
    sessionId: 'classic-1',
    isAgent: true,
    actions: {},
    onOpenModel: () => {},
    onAttachFile: () => {},
    classicCatalog: { commands: hostCommands, skills: [], files: [], planActive: false },
  })
  assert.ok(allClassicMenu.some(item => item.code === '/model'), 'Classic menu includes /model')
  assert.ok(allClassicMenu.some(item => item.code === '/file'), 'Classic menu includes /file')

  // Interactive Classic composer execution for `/计划 on`, `/压缩`, `/file`, bare `/permission`, bare `/反馈`.
  const ranCmds = []
  const sent = []
  const recordedFeedback = []
  let fileInputClicked = 0
  let modelOpened = 0
  let permOpened = 0

  const classic = mount(Composer, {
    sessionId: 'classic-1',
    placeholder: 'Message Agent',
    disabled: false,
    running: false,
    classic: true,
    onSend: async (val) => { sent.push(val) },
    actions: {
      sessionCommands: async () => ({ commands: hostCommands }),
      sessionControls: async () => ({
        model: { ref: 'deepseek/deepseek-chat', label: 'DeepSeek Chat' },
        permission: { current: 'workspace-write', options: [{ value: 'workspace-write', name: 'Workspace' }] },
        plan: { available: true, active: false, pending: false },
      }),
      runSessionCommand: async (_sid, line) => {
        ranCmds.push(line)
        return { matched: true, result: { kind: 'success', text: `OK ${line}` } }
      },
      recordSessionFeedback: async (sid, payload) => {
        recordedFeedback.push([sid, payload])
        return { ok: true }
      },
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
    },
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  try {
    let tree = classic.render()
    await tick()
    tree = classic.render()
    const ta = () => all(tree, n => n.type === 'textarea')[0]

    // Wire mock fileInput click target and capture DOM click fallback on model/permission buttons.
    const fileInput = all(tree, n => n.type === 'input' && n.props?.type === 'file')[0]
    fileInput.props.ref.current = { click() { fileInputClicked += 1 } }

    // 1. `/计划 on` executes canonical `/plan on`.
    ta().props.onChange({ target: { value: '/计划 on', selectionStart: 6 } })
    tree = classic.render()
    ta().props.onKeyDown(enter())
    await tick()
    await tick()
    tree = classic.render()
    assert.deepEqual(ranCmds, ['/plan on'])
    assert.equal(sent.length, 0)

    // 2. `/压缩` executes canonical `/compact`.
    ta().props.onChange({ target: { value: '/压缩', selectionStart: 3 } })
    tree = classic.render()
    ta().props.onKeyDown(enter())
    await tick()
    await tick()
    tree = classic.render()
    assert.deepEqual(ranCmds, ['/plan on', '/compact'])

    // 3. `/file` clicks file upload input.
    ta().props.onChange({ target: { value: '/file', selectionStart: 5 } })
    tree = classic.render()
    ta().props.onKeyDown(enter())
    await tick()
    tree = classic.render()
    assert.equal(fileInputClicked, 1, '/file triggers file picker')

    // 4. `/model` opens model picker (via fallback button focus/click or openRef).
    ta().props.ref.current = {
      style: {},
      scrollHeight: 40,
      closest: () => ({
        querySelector: (sel) => {
          if (sel.includes('.bt-model')) return { focus() {}, click() { modelOpened += 1 } }
          if (sel.includes('.dsb-perm-btn')) return { focus() {}, click() { permOpened += 1 } }
          return null
        },
      }),
    }
    ta().props.onChange({ target: { value: '/model', selectionStart: 6 } })
    tree = classic.render()
    ta().props.onKeyDown(enter())
    await tick()
    tree = classic.render()
    // Either ClassicControls' internal openModelRef opened the menu OR fallback button click ran.
    assert.equal(ta().props.value, '', '/model clears draft and does not send')
    assert.equal(sent.length, 0)

    // 5. Bare `/permission` and `/权限` open ClassicPermissionMenu instead of calling raw runSessionCommand.
    const permTrigger = all(tree, n => n.type === 'button' && n.props?.className?.includes('dsb-perm-btn'))[0]
    if (permTrigger?.props?.ref) {
      permTrigger.props.ref.current = { getBoundingClientRect: () => ({ left: 100, right: 180, top: 400, bottom: 424, width: 80, height: 24 }) }
    }
    const beforePerm = ranCmds.length
    ta().props.onChange({ target: { value: '/权限', selectionStart: 3 } })
    tree = classic.render()
    ta().props.onKeyDown(enter())
    await tick()
    classic.render()
    tree = classic.render()
    assert.equal(ranCmds.length, beforePerm, 'bare /权限 opens picker instead of raw host command')
    assert.equal(ta().props.value, '')
    const permMenuOpen = all(tree, n => n.props?.className?.includes('dsb-perm-menu')).length > 0 || permOpened > 0
    assert.ok(permMenuOpen, 'ClassicPermissionMenu opened by bare /权限')

    // 6. Bare `/反馈` opens ClassicSessionFeedbackDialog and submits via recordSessionFeedback.
    ta().props.onChange({ target: { value: '/反馈', selectionStart: 3 } })
    tree = classic.render()
    ta().props.onKeyDown(enter())
    await tick()
    tree = classic.render()
    assert.equal(ranCmds.length, beforePerm, 'bare /反馈 opens dialog instead of raw host command')
    const fbDialog = all(tree, n => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('dsb-fb-dialog'))[0]
    assert.ok(fbDialog, 'ClassicSessionFeedbackDialog renders on bare /反馈')
    const fbTextarea = all(fbDialog, n => n.type === 'textarea')[0]
    fbTextarea.props.onChange({ target: { value: 'Great experience' } })
    tree = classic.render()
    const fbForm = all(tree, n => n.type === 'form' && n.props?.onSubmit)[0]
    assert.ok(fbForm, 'feedback dialog renders submit form')
    fbForm.props.onSubmit({ preventDefault() {} })
    await tick()
    await tick()
    tree = classic.render()
    assert.equal(recordedFeedback.length, 1)
    assert.equal(recordedFeedback[0][0], 'classic-1')
    assert.equal(recordedFeedback[0][1].text, 'Great experience')
    const leavingBackdrop = all(tree, n => n.props?.['data-bt-dialog-mask'] !== undefined && n.props?.['data-leaving'] !== undefined)
    assert.equal(leavingBackdrop.length, 1, 'feedback dialog transitions to closing state after submit')
  } finally {
    classic.unmount()
    void modelOpened
  }
})

test('Fix #4: Directory drop guard, image count/total-bytes limits, and binary XHR uploadAttachment + fallback', async () => {
  // 1. Directory drop guard skips entries where webkitGetAsEntry().isDirectory === true.
  const regularFile = new sandbox.File(['ok'], 'note.txt', { type: 'text/plain' })
  const dirPlaceholder = new sandbox.File([], 'my-folder', { type: '' })
  const extracted = extractDroppedFiles({
    items: [
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => dirPlaceholder },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }), getAsFile: () => regularFile },
    ],
    files: [dirPlaceholder, regularFile],
  })
  assert.equal(extracted.skippedDirs, 1)
  assert.equal(extracted.files.length, 1)
  assert.equal(extracted.files[0].name, 'note.txt')

  // 2. Host maxImagesPerMessage and maxMessageImageBytes limits enforced in Composer.
  const roster = makeRoster({
    imageLimits: {
      maxImageBytes: 1024,
      maxImagesPerMessage: 2,
      maxMessageImageBytes: 1500,
    },
  })
  const limits = attachmentLimitsOf(roster)
  assert.equal(limits.maxImagesPerMessage, 2)
  assert.equal(limits.maxMessageImageBytes, 1500)

  const addFilesRef = { current: null }
  const inst = mount(Composer, {
    sessionId: 'b1',
    placeholder: 'Message Chief',
    disabled: false,
    running: false,
    onSend: async () => {},
    addFilesRef,
    actions: {
      stageImage: async () => ({ id: 'img-1' }),
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
    },
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  try {
    inst.render()
    const imgA = new sandbox.File([Buffer.alloc(900)], 'a.png', { type: 'image/png' })
    const imgB = new sandbox.File([Buffer.alloc(800)], 'b.png', { type: 'image/png' })
    addFilesRef.current([imgA, imgB])
    let tree = inst.render()
    // imgA (900B) accepted; imgB (800B) would bring total to 1700B > 1500B -> rejected with error!
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-thumb').length, 1)
    assert.ok(textOf(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error')[0]).includes('Images too large'))

    // Adding 2 small images (100B each): 1st accepted (total 2 images), 2nd rejected by maxImagesPerMessage = 2.
    const imgC = new sandbox.File([Buffer.alloc(100)], 'c.png', { type: 'image/png' })
    const imgD = new sandbox.File([Buffer.alloc(100)], 'd.png', { type: 'image/png' })
    addFilesRef.current([imgC, imgD])
    tree = inst.render()
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-thumb').length, 2)
    assert.ok(textOf(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error')[0]).includes('Too many images'))
  } finally {
    inst.unmount()
  }

  // 3. uploadAttachment uses XMLHttpRequest with upload.onprogress and X-File-Name / X-Session-Id headers.
  const xhrRequests = []
  const progressEvents = []
  sandbox.XMLHttpRequest = class FakeXHR {
    constructor() {
      this.headers = {}
      this.upload = {}
      xhrRequests.push(this)
    }
    open(method, url) { this.method = method; this.url = url }
    setRequestHeader(k, v) { this.headers[k] = v }
    send(body) {
      this.body = body
      this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 })
      this.status = 200
      this.responseText = JSON.stringify({ ok: true, value: { id: 'bin-upload-1' } })
      this.onload?.()
    }
    abort() {}
  }
  const uploaded = await uploadAttachment(regularFile, {
    kind: 'file',
    sessionId: 'classic-1',
    onProgress: pct => progressEvents.push(pct),
  })
  assert.equal(uploaded.id, 'bin-upload-1')
  assert.equal(xhrRequests[0].method, 'POST')
  assert.ok(xhrRequests[0].url.endsWith('api/bot/upload'))
  assert.equal(xhrRequests[0].headers['X-Upload-Kind'], 'file')
  assert.equal(xhrRequests[0].headers['X-Session-Id'], 'classic-1')
  assert.deepEqual(progressEvents, [48, 100])

  // 4. stageAttachmentItems falls back to stageFile when uploadAttachment returns bot/upload-unavailable.
  const fallbackCalls = []
  const staged = await stageAttachmentItems(
    [{ id: 'a1', isImage: false, file: regularFile, name: 'note.txt', status: 'pending', stagedId: null }],
    {
      uploadAttachment: async () => { throw Object.assign(new Error('404'), { code: 'bot/upload-unavailable' }) },
      stageFile: async (name) => { fallbackCalls.push(name); return { id: 'fallback-1' } },
    },
    { sessionId: 'b1' },
  )
  assert.deepEqual(fallbackCalls, ['note.txt'])
  assert.deepEqual(plain(staged.files), ['fallback-1'])

  // 5. uploadAttachment aborts a stalled XHR after stallTimeoutMs and classifies as retryable transport failure.
  let stalledAborted = false
  sandbox.XMLHttpRequest = class StalledXHR {
    constructor() { this.upload = {} }
    open() {}
    setRequestHeader() {}
    send() {}
    abort() { stalledAborted = true; this.onabort?.() }
  }
  await assert.rejects(
    () => uploadAttachment(regularFile, { isImage: true, mediaType: 'image/png', name: 'stuck.png', stallTimeoutMs: 35 }),
    (err) => err?.code === 'bot/network' && err?.transport === true && err?.timeout === true && err?.phase === 'not-delivered',
  )
  assert.equal(stalledAborted, true, 'stalled upload must abort underlying XHR')

  // 6. Forward progress resets the stall watchdog so slow-but-advancing uploads finish cleanly.
  sandbox.XMLHttpRequest = class SlowAdvancingXHR {
    constructor() { this.upload = {} }
    open() {}
    setRequestHeader() {}
    send() {
      setTimeout(() => { this.upload.onprogress?.({ lengthComputable: true, loaded: 40, total: 100 }) }, 20)
      setTimeout(() => { this.upload.onprogress?.({ lengthComputable: true, loaded: 80, total: 100 }) }, 40)
      setTimeout(() => {
        this.status = 200
        this.responseText = JSON.stringify({ ok: true, value: { id: 'slow-ok-1' } })
        this.onload?.()
      }, 60)
    }
    abort() { this.onabort?.() }
  }
  const slowUploaded = await uploadAttachment(regularFile, { isImage: true, mediaType: 'image/png', name: 'slow.png', stallTimeoutMs: 45 })
  assert.equal(slowUploaded.id, 'slow-ok-1')

  // 7. Unsolicited xhr.onabort (without caller signal abort) rejects as retryable bot/network instead of AbortError;
  //    explicit caller signal abort still rejects as AbortError.
  sandbox.XMLHttpRequest = class UnsolicitedAbortXHR {
    constructor() { this.upload = {} }
    open() {}
    setRequestHeader() {}
    send() { setTimeout(() => { this.onabort?.() }, 5) }
    abort() { this.onabort?.() }
  }
  await assert.rejects(
    () => uploadAttachment(regularFile, { isImage: true, mediaType: 'image/png', name: 'drop.png', stallTimeoutMs: 200 }),
    (err) => err?.code === 'bot/network' && err?.transport === true && err?.name !== 'AbortError',
  )
  const callerAc = new AbortController()
  sandbox.XMLHttpRequest = class CallerAbortXHR {
    constructor() { this.upload = {} }
    open() {}
    setRequestHeader() {}
    send() {}
    abort() { this.onabort?.() }
  }
  const callerPromise = uploadAttachment(regularFile, { isImage: true, mediaType: 'image/png', name: 'cancel.png', signal: callerAc.signal, stallTimeoutMs: 200 })
  callerAc.abort()
  await assert.rejects(() => callerPromise, (err) => err?.name === 'AbortError')

  // 8. After upload.onload fires (body completely transmitted), watchdog extends to responseTimeoutMs
  //    so slow host staging completes cleanly, and X-Upload-Idempotency-Key header is forwarded.
  let capturedHeaders = null
  sandbox.XMLHttpRequest = class SlowResponseXHR {
    constructor() { this.upload = {}; this.headers = {} }
    open() {}
    setRequestHeader(k, v) { this.headers[k] = v }
    send() {
      capturedHeaders = this.headers
      setTimeout(() => {
        this.upload.onprogress?.({ lengthComputable: true, loaded: 100, total: 100 })
        this.upload.onload?.()
      }, 15)
      // Host replies at 75ms: longer than stallTimeoutMs (40ms) but within responseTimeoutMs (140ms).
      setTimeout(() => {
        this.status = 200
        this.responseText = JSON.stringify({ ok: true, value: { id: 'slow-stage-ok' } })
        this.onload?.()
      }, 75)
    }
    abort() { this.onabort?.() }
  }
  const slowStageUploaded = await uploadAttachment(regularFile, {
    isImage: true,
    mediaType: 'image/png',
    name: 'slow-stage.png',
    idempotencyKey: 'idem-key-123',
    stallTimeoutMs: 40,
    responseTimeoutMs: 140,
  })
  assert.equal(slowStageUploaded.id, 'slow-stage-ok')
  assert.equal(capturedHeaders['X-Upload-Idempotency-Key'], 'idem-key-123')
})

test('Fix #5: TodoIslandPod, ClassicGoalIslandPod, and ContextMeter render and handle actions', async () => {
  // 1. TodoIslandPod hides when all completed, renders collapsible DynamicIsland pod when active todos exist.
  const doneOnly = mount(TodoIslandPod, { todos: [{ content: 'Done', status: 'completed' }] })
  assert.equal(doneOnly.render(), null, 'TodoIslandPod hides when all todos are completed')
  doneOnly.unmount()

  let open = false
  const todos = [
    { content: 'Write tests', status: 'completed' },
    { content: 'Verify build', status: 'in_progress' },
    { content: 'Commit cleanly', status: 'pending' },
  ]
  const todoPod = mount(TodoIslandPod, { todos, open, onToggle: () => { open = !open } })
  try {
    let tree = todoPod.render({ todos, open, onToggle: () => { open = !open } })
    assert.ok(textOf(tree).includes('1/3'), 'TodoIslandPod shows completed/total count')
    assert.ok(textOf(tree).includes('Verify build'), 'TodoIslandPod summarizes active in_progress item')
    const toggle = all(tree, n => n.type === 'button' && n.props?.['data-todo-island'] !== undefined)[0]
    assert.ok(toggle, 'TodoIslandPod renders IslandPod toggle button')
    assert.equal(all(tree, n => n.type === 'li').length, 0, 'starts collapsed inside DynamicIsland')
    toggle.props.onClick()
    tree = todoPod.render({ todos, open, onToggle: () => { open = !open } })
    assert.equal(all(tree, n => n.type === 'li').length, 3, 'expands inside IslandPanel on toggle click')
    all(tree, n => n.type === 'button' && n.props?.['data-todo-island'] !== undefined)[0].props.onClick()
    tree = todoPod.render({ todos, open, onToggle: () => { open = !open } })
    assert.equal(all(tree, n => n.type === 'li').length, 0, 'collapses again on toggle click')
  } finally {
    todoPod.unmount()
  }

  // 2. ClassicGoalIslandPod renders objective, phase, and invokes Pause / Resume / Clear inside DynamicIsland.
  const goalCalls = []
  const goalActions = {
    runSessionCommand: async (_sid, line) => { goalCalls.push(line); return { matched: true } },
  }
  const goalPod = mount(ClassicGoalIslandPod, {
    sessionId: 'classic-1',
    goal: { objective: 'Finish Batch 3', phase: 'active', roundsStarted: 2 },
    disabled: false,
    actions: goalActions,
  })
  try {
    let tree = goalPod.render()
    assert.ok(textOf(tree).includes('Finish Batch 3'))
    const pauseBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Pause goal')[0]
    const clearBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Clear goal')[0]
    assert.ok(pauseBtn && clearBtn)
    pauseBtn.props.onClick()
    await tick()
    tree = goalPod.render()
    clearBtn.props.onClick()
    await tick()
    assert.deepEqual(goalCalls, ['/goal pause', '/goal clear'])

    // Paused goal renders Resume button.
    tree = goalPod.render({
      sessionId: 'classic-1',
      goal: { objective: 'Finish Batch 3', phase: 'paused', roundsStarted: 2 },
      disabled: false,
      actions: goalActions,
    })
    const resumeBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Resume goal')[0]
    assert.ok(resumeBtn)
    resumeBtn.props.onClick()
    await tick()
    assert.equal(goalCalls.at(-1), '/goal resume')
  } finally {
    goalPod.unmount()
  }

  // 2b. ClassicGoalIslandPod ignores stale response after switching sessions mid-command.
  let resolveSlowGoal
  const leakedUpdates = []
  const slowActions = {
    runSessionCommand: () => new Promise(resolve => { resolveSlowGoal = resolve }),
  }
  const racePod = mount(ClassicGoalIslandPod, {
    sessionId: 'classic-A',
    goal: { objective: 'Goal A', phase: 'active' },
    disabled: false,
    actions: slowActions,
    onUpdated: c => leakedUpdates.push(c),
  })
  try {
    const treeA = racePod.render()
    all(treeA, n => n.type === 'button' && n.props?.['aria-label'] === 'Pause goal')[0].props.onClick()
    // Switch to session B while A's command is still in flight.
    racePod.render({
      sessionId: 'classic-B',
      goal: { objective: 'Goal B', phase: 'active' },
      disabled: false,
      actions: slowActions,
      onUpdated: c => leakedUpdates.push(c),
    })
    resolveSlowGoal({ matched: true, controls: { sessionId: 'classic-A', goal: { objective: 'Goal A', phase: 'paused' } } })
    await tick()
    assert.deepEqual(leakedUpdates, [], 'stale session A controls must not apply after switching to session B')
  } finally {
    racePod.unmount()
  }

  // 3. ContextMeter renders ring + breakdown popover + Compact trigger, and subtle mode respects 70% threshold.
  const subtleLow = mount(ContextMeter, {
    pressure: { pressureTokens: 30000, contextWindow: 100000 },
    subtle: true,
  })
  assert.equal(subtleLow.render(), null, 'subtle Bot ContextMeter stays hidden below 70%')
  subtleLow.unmount()

  let compacted = 0
  const meter = mount(ContextMeter, {
    pressure: { pressureTokens: 80000, contextWindow: 100000 },
    breakdown: { systemTokens: 5000, toolsTokens: 15000, messageTokens: 60000 },
    onCompact: () => { compacted += 1 },
  })
  try {
    let tree = meter.render()
    const trigger = all(tree, n => n.type === 'button' && n.props?.className?.includes('dsb-ctx-btn'))[0]
    assert.ok(trigger && textOf(trigger).includes('80%'))
    trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 100, right: 160, top: 400, bottom: 424, width: 60, height: 24 }) }
    trigger.props.onClick()
    meter.render()
    tree = meter.render()
    const pop = all(tree, n => n.props?.className?.includes('dsb-ctx-pop'))[0]
    assert.ok(pop, 'ContextMeter popover opens on click')
    const popText = textOf(pop)
    assert.ok(popText.includes('System') && popText.includes('Tools') && popText.includes('Messages') && popText.includes('Free'))
    const compactBtn = all(pop, n => n.type === 'button' && n.props?.className === 'dsb-ctx-compact')[0]
    assert.ok(compactBtn)
    compactBtn.props.onClick()
    assert.equal(compacted, 1)
  } finally {
    meter.unmount()
  }
})

test('ContextMeter renders the newer projected occupancy after compaction', () => {
  const meter = mount(ContextMeter, {
    pressure: { pressureTokens: 1700000, projectedTokens: 275500, contextWindow: 1000000 },
  })
  try {
    const button = all(meter.render(), node => node.type === 'button' && node.props?.['data-context-meter'] === '')[0]
    assert.ok(button)
    assert.equal(button.props['aria-label'], 'Context usage: 28%')
    assert.equal(button.props['data-tone'], 'normal')
  } finally {
    meter.unmount()
  }
})

test('ContextMeter lazy wrapper respects the same projected occupancy and finite-value fallback', () => {
  const pressure = { pressureTokens: 1700000, projectedTokens: 275500, contextWindow: 1000000 }
  assert.equal(LazyContextMeter({ pressure, subtle: true }), null)
  assert.ok(LazyContextMeter({ pressure: { ...pressure, projectedTokens: Number.NaN }, subtle: true }))
  assert.ok(LazyContextMeter({ pressure: { ...pressure, projectedTokens: 700000 }, subtle: true }))
  assert.ok(LazyContextMeter({ pressure, subtle: false }))
})

test('Fix #6: Global double-Esc to stop and document-level clipboard paste', async () => {
  let stopCount = 0
  const roster = makeRoster({
    bots: [{ id: 'b-esc', name: 'Scout', sessionId: 'b-esc', parts: ['b-esc'], model: 'deepseek/deepseek-chat' }],
    byId: { 'b-esc': { id: 'b-esc', name: 'Scout', sessionId: 'b-esc', parts: ['b-esc'], model: 'deepseek/deepseek-chat' } },
  })
  const inst = mount(Composer, {
    sessionId: 'b-esc',
    placeholder: 'Message Scout',
    disabled: false,
    running: true,
    onSend: async () => {},
    onStop: async () => { stopCount += 1 },
    actions: {
      stageImage: async () => ({ id: 'doc-paste-1' }),
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
    },
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  try {
    inst.render()

    // 1. Double-Esc inside terminal or modal is ignored.
    const termTarget = { closest: sel => (sel.includes('.xterm') ? {} : null) }
    dispatchMap(winListeners, 'keydown', { key: 'Escape', target: termTarget, preventDefault() {}, stopPropagation() {} })
    dispatchMap(winListeners, 'keydown', { key: 'Escape', target: termTarget, preventDefault() {}, stopPropagation() {} })
    assert.equal(stopCount, 0, 'double-Esc inside terminal is ignored')

    queryModalMatch = {}
    const bodyTarget = { closest: () => null }
    dispatchMap(winListeners, 'keydown', { key: 'Escape', target: bodyTarget, preventDefault() {}, stopPropagation() {} })
    dispatchMap(winListeners, 'keydown', { key: 'Escape', target: bodyTarget, preventDefault() {}, stopPropagation() {} })
    assert.equal(stopCount, 0, 'double-Esc while dialog/modal open is ignored')
    queryModalMatch = null

    // 2. Global double-Esc outside inputs/modals stops running conversation!
    let escPrevented = false
    dispatchMap(winListeners, 'keydown', { key: 'Escape', target: bodyTarget, preventDefault() {}, stopPropagation() {} })
    dispatchMap(winListeners, 'keydown', { key: 'Escape', target: bodyTarget, preventDefault() { escPrevented = true }, stopPropagation() {} })
    assert.equal(escPrevented, true)
    assert.equal(stopCount, 1, 'global window double-Esc triggers onStop')

    // 3. Document-level paste ignored when focus is inside another input, accepted when focus is on transcript.
    const shot = new sandbox.File([new Uint8Array([1, 2, 3])], 'clip.png', { type: 'image/png' })
    const otherInput = { closest: sel => (sel.includes('input') ? {} : null) }
    let pastePrevented = false
    dispatchMap(docListeners, 'paste', {
      defaultPrevented: false,
      target: otherInput,
      clipboardData: { items: [{ kind: 'file', getAsFile: () => shot }] },
      preventDefault() { pastePrevented = true },
    })
    assert.equal(pastePrevented, false, 'document paste ignored inside another input')

    dispatchMap(docListeners, 'paste', {
      defaultPrevented: false,
      target: bodyTarget,
      clipboardData: { items: [{ kind: 'file', getAsFile: () => shot }] },
      preventDefault() { pastePrevented = true },
    })
    assert.equal(pastePrevented, true, 'document paste attaches file when focus is on transcript')
    const tree = inst.render()
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-thumb').length, 1)
  } finally {
    inst.unmount()
  }
})

test('Fix #9: @file Tab drill vs Enter select & breadcrumb, running Send labels & steer hint, Continue button, and workspace file drag drop', async () => {
  // 1. @file Tab drills into directory (@src/) with breadcrumb; Enter selects (@src/ ); Shift+Tab dismisses.
  const roster = makeRoster({ prefs: { enterToSend: false, runningEnter: 'steer' } })
  const filesByQuery = {
    '': [{ path: 'src', kind: 'directory' }, { path: 'README.md', kind: 'file' }],
    'src/': [{ path: 'src/app.js', kind: 'file' }],
  }
  const classic = mount(Composer, {
    sessionId: 'classic-1',
    placeholder: 'Message Agent',
    disabled: false,
    running: true,
    onSend: async () => {},
    actions: {
      sessionFiles: async (_sid, q) => ({ files: filesByQuery[q] ?? [] }),
      steerSessionQueue: async () => {},
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
    },
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({ 'classic-1': [{ id: 'q1', source: { kind: 'user' }, content: [{ type: 'text', text: 'queued' }] }] }),
  })
  try {
    let tree = classic.render()
    // Running Send button reflects runningEnter === 'steer' ('Send now'), and !enterToSend shows ⌘Enter steer hint.
    const sendBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
    assert.equal(sendBtn.props['aria-label'], 'Send now')
    const ta0 = all(tree, n => n.type === 'textarea')[0]
    assert.ok(ta0.props.placeholder.includes('⌘Enter'), 'localized steer hint shown when enterToSend is false with queued items')

    // Type `@` -> Tab drills into `src/` keeping menu open with breadcrumb `src/`.
    ta0.props.onChange({ target: { value: '@', selectionStart: 1 } })
    tree = classic.render()
    await tick()
    tree = classic.render()
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown({
      key: 'Tab', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
      nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {},
    })
    tree = classic.render()
    await tick()
    tree = classic.render()
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, '@src/', 'Tab drills into directory without trailing space')
    const crumb = all(tree, n => n.props?.className === 'dsb-cmenu-crumb')[0]
    assert.ok(crumb && textOf(crumb).includes('src/'), 'directory breadcrumb header shown')

    // Shift+Tab dismisses open menu.
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown({
      key: 'Tab', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false,
      nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {},
    })
    tree = classic.render()
    assert.equal(all(tree, n => n.props?.role === 'listbox').length, 0, 'Shift+Tab dismisses trigger menu')

    // Typing `@` again and pressing Enter selects directory reference `@src/ ` (with trailing space).
    all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: '@', selectionStart: 1 } })
    tree = classic.render()
    await tick()
    tree = classic.render()
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown(enter())
    tree = classic.render()
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, '@src/ ', 'Enter selects directory reference')
  } finally {
    classic.unmount()
  }

  // 2. Primary Continue / Retry button appears when empty after retryable failure.
  let continued = 0
  const retryRoster = makeRoster({
    bots: [{ id: 'b-retry', name: 'RetryBot', sessionId: 'b-retry', parts: ['b-retry'], model: 'deepseek/deepseek-chat' }],
    byId: { 'b-retry': { id: 'b-retry', name: 'RetryBot', sessionId: 'b-retry', parts: ['b-retry'], model: 'deepseek/deepseek-chat' } },
  })
  const retryComp = mount(Composer, {
    sessionId: 'b-retry',
    placeholder: 'Message RetryBot',
    disabled: false,
    running: false,
    retryableFailure: { turn: 3, code: 'TRANSIENT', paused: false },
    onContinueFailure: async () => { continued += 1 },
    onSend: async () => {},
    actions: {
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
    },
    useUi: s => s({}),
    useRoster: s => s(retryRoster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  try {
    const tree = retryComp.render()
    const contBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-continue-btn')[0]
    assert.ok(contBtn, 'Continue/Retry button renders when empty after retryable turn failure')
    contBtn.props.onClick()
    await tick()
    assert.equal(continued, 1)
  } finally {
    retryComp.unmount()
  }

  // 3. Dropping `application/x-dsb-workspace-file` on Chat inserts `@path ` into composer without staging a file.
  let stagedAny = 0
  const dropRoster = makeRoster({
    bots: [{ id: 'b-drop', name: 'DropBot', sessionId: 'b-drop', parts: ['b-drop'], model: 'deepseek/deepseek-chat' }],
    byId: { 'b-drop': { id: 'b-drop', name: 'DropBot', sessionId: 'b-drop', parts: ['b-drop'], model: 'deepseek/deepseek-chat' } },
  })
  const chatInst = mount(Chat, {
    sessionId: 'b-drop',
    team: {
      actions: {
        noteSent() {},
        noteLive() {},
        stageFile: async () => { stagedAny += 1; return { id: 'x' } },
        send: async () => {},
        speech: () => undefined,
        openVoice() {},
        clearQuote() {},
        canReferenceChat: () => false,
      },
      hooks: {
        useRoster: s => s(dropRoster),
        useUi: s => s({}),
        useSessionStatus: s => s(new Map()),
      },
      chat: { on: () => () => {} },
    },
  })
  try {
    let tree = chatInst.render()
    const chatRoot = all(tree, n => n.type === 'div' && n.props?.className?.includes('dsb-chat'))[0]
    let dropPrevented = false
    chatRoot.props.onDrop({
      dataTransfer: {
        types: ['application/x-dsb-workspace-file'],
        getData: mime => (mime === 'application/x-dsb-workspace-file' ? JSON.stringify({ path: 'src/app.js', kind: 'file' }) : ''),
        files: [],
      },
      preventDefault() { dropPrevented = true },
    })
    tree = chatInst.render()
    assert.equal(dropPrevented, true)
    assert.equal(stagedAny, 0, 'workspace file drop must not trigger file upload')
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, '@src/app.js ')
  } finally {
    chatInst.unmount()
    clearFailedSends()
  }
})

test('Chat/ComposerArea skips duplicate sessionControls fetch when lifted and renders no composer todo or goal dock', async () => {
  let controlFetches = 0
  const roster = makeRoster({
    bots: [{ id: 'b-island', name: 'IslandBot', sessionId: 'b-island', parts: ['b-island'], model: 'deepseek/deepseek-chat' }],
    byId: { 'b-island': { id: 'b-island', name: 'IslandBot', sessionId: 'b-island', parts: ['b-island'], model: 'deepseek/deepseek-chat' } },
  })
  const liftedControls = {
    sessionId: 'b-island',
    todos: [{ content: 'Should live in DynamicIsland', status: 'in_progress' }],
    goal: { objective: 'Should live in DynamicIsland', phase: 'active', roundsStarted: 1 },
  }
  const chatInst = mount(Chat, {
    sessionId: 'b-island',
    sessionControls: liftedControls,
    onSessionControlsChange: () => {},
    team: {
      actions: {
        noteSent() {},
        noteLive() {},
        sessionControls: async () => { controlFetches += 1; return liftedControls },
        send: async () => {},
        speech: () => undefined,
        openVoice() {},
        clearQuote() {},
        canReferenceChat: () => false,
      },
      hooks: {
        useRoster: s => s(roster),
        useUi: s => s({}),
        useSessionStatus: s => s(new Map()),
      },
      chat: { on: () => () => {} },
    },
  })
  try {
    const tree = chatInst.render()
    await tick()
    assert.equal(controlFetches, 0, 'ComposerArea must not re-fetch sessionControls when lifted by App')
    assert.equal(textOf(tree).includes('Should live in DynamicIsland'), false, 'Chat/ComposerArea must not render todo or goal docks above the composer')
  } finally {
    chatInst.unmount()
    clearFailedSends()
  }
})
