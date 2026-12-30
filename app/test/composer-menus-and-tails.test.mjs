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
    export const ThinkingRow = ({ text }) => ({ type: 'thinking', props: { text, children: [text] } })
    export const AgentActivityRow = ({ items }) => ({ type: 'agent-activity', props: { items, children: items ?? [] } })
    export const EarlierParts = () => null
    export const PartLine = () => null
    export const ReadAloudButton = () => null
    export const NewDivider = () => ({ type: 'new-divider', props: { className: 'bt-new-sep', children: [] } })
    export const unseenSince = (visit, time) => typeof visit?.seen === 'number' && Number.isFinite(time) && time > visit.seen && time <= visit.entered
    export const ChatRows = (props) => ({ type: 'chat-rows', props: { ...props, children: [] } })
    export const Shimmer = () => null
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const ToolCell = () => null
    export const isBotTool = () => false
  `,
  'widget-cell.js': 'export const WidgetCell = () => null\nexport const ViewTail = () => null\nexport const AnsweredReply = () => null\n',
  'model-menu.js': 'export const ModelChoiceTail = () => null\nexport const ModelKeyCard = () => null\nexport const ModelMenu = () => null\nexport const Caret = () => null\nexport const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })\nexport const modelOf = () => null\nexport const manageModels = () => undefined\n',
  'api.js': 'export const call = (...args) => globalThis.__testCall(...args)\n',
  'primitives.js': `
    export const FishLogo = ({ size, className }) => ({ type: 'fish-logo', props: { size, className, children: [] } })
    export const MarkdownText = ({ text }) => ({ type: 'markdown', props: { text, children: [text] } })
    export const JsonBlock = ({ value }) => ({ type: 'json-block', props: { value, children: [] } })
    export const writeClipboard = async () => true
    export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
    export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
  `,
}

const entryCode = `
  export { activeComposerTrigger, applyTriggerText, buildSlashCommands, buildComposerMenuItems, ComposerMenu } from './ui/src/composer-menus.js'
  export { foregroundApprovalsOf, ApprovalTail } from './ui/src/approval-tail.js'
  export { makeTailContext } from '../ds-bot/src/client/request-registry.js'
  export { matchGlobalShortcut } from './ui/src/shortcuts.js'
  export { ShortcutsDialog } from './ui/src/shortcuts-dialog.js'
  export { extractTurnFacts, buildSessionRows } from './ui/src/session-transcript.js'
  export { SessionTranscript } from './ui/src/session-chat.js'
  export { Chat, clearFailedSends } from './ui/src/chat.js'
  export { createTeam } from './ui/src/team.js'
  export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
  export { forgetKeptFiles } from '../ds-bot/src/client/draft-keep.js'
  export { STORAGE } from '../ds-bot/src/client/storage.js'
  export { PASTE_LIMIT } from '../ds-bot/src/client/paste-card.js'
  export { ensureLocale, installLocale } from '../ds-bot/src/client/i18n.js'
  export { createLocale } from './ui/src/locale.js'
  export { mentionSpans } from '../ds-bot/src/shared/mentions.js'
  export { ErrorToast } from '../ds-bot/src/client/feedback.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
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
    name: 'chunk2-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'chunk2-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'chunk2-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'chunk2-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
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
  style: {}, scrollHeight: 0, selectionStart: 0, selectionEnd: 0, focused: false,
  focus() { this.focused = true },
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b },
  closest: () => null, contains: () => false,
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
  memo: fn => ({ $$typeof: MEMO_TYPE, type: fn }),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial === null ? field : initial })),
  useEffect: effect, useLayoutEffect: effect,
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => slot(() => ({ id: 'id' })).id,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createContext: value => ({ _default: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._default,
}

const portalTargets = []
const storageMap = new Map()
const winListeners = new Map()
class FakeFile {
  constructor(parts, name, opts = {}) {
    this.parts = parts
    this.name = name
    this.type = opts.type ?? ''
    this.textContent = parts.map(p => String(p)).join('')
    this.size = Buffer.byteLength(this.textContent, 'utf8')
  }
  async arrayBuffer() { return new TextEncoder().encode(this.textContent).buffer }
}

const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  __testCall: async () => ({}),
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node, target) => { portalTargets.push(target); return node } }
    throw new Error(`unexpected require ${name}`)
  },
  File: FakeFile,
  AbortController,
  TextDecoder,
  URL,
  URLSearchParams,
  Blob,
  atob,
  TextEncoder,
  btoa: str => Buffer.from(str, 'binary').toString('base64'),
  localStorage: {
    getItem: key => storageMap.get(key) ?? null,
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: key => { storageMap.delete(key) },
  },
  window: {
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type)
      if (list) winListeners.set(type, list.filter(item => item !== fn))
    },
    innerHeight: 800,
  },
  document: {
    body: { toggleAttribute() {}, removeAttribute() {} },
    visibilityState: 'visible',
    addEventListener() {}, removeEventListener() {},
    documentElement: { addEventListener() {}, removeEventListener() {} },
  },
  navigator: { language: 'en', platform: 'MacIntel' },
  console: { error() {}, warn() {}, log() {} },
  setTimeout: () => 0, clearTimeout() {},
  setInterval: () => 0, clearInterval() {},
  requestAnimationFrame: fn => { fn(); return 0 },
  cancelAnimationFrame() {},
  performance: { now: () => 0 },
  fetch: async () => ({ ok: true, body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: () => Promise.resolve() }) } }),
}
runInNewContext(outputFiles[0].text, sandbox)

const {
  activeComposerTrigger,
  applyTriggerText,
  buildComposerMenuItems,
  foregroundApprovalsOf,
  ApprovalTail,
  makeTailContext,
  matchGlobalShortcut,
  ShortcutsDialog,
  extractTurnFacts,
  buildSessionRows,
  SessionTranscript,
  Chat,
  clearFailedSends,
  createTeam,
  applyFrame,
  emptyLog,
  forgetKeptFiles,
  STORAGE,
  PASTE_LIMIT,
  ensureLocale,
  installLocale,
  createLocale,
  mentionSpans,
  ErrorToast,
} = mod.exports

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
        const cell = slot(() => ({ inst: new fn(node.props) }))
        cell.inst.props = node.props
        return expand(cell.inst.render(), id)
      }
      return expand(fn(node.props), id)
    } finally {
      current.fiber = prev
    }
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}.c`) } }
}

const mount = (Component, props) => {
  const inst = {
    fibers: new Map(), effects: [], props,
    render(next = inst.props) {
      inst.props = next
      current = inst
      const out = expand(react.createElement(Component, next))
      current = undefined
      for (const run of inst.effects.splice(0)) run()
      return out
    },
    unmount() {
      for (const bucket of inst.fibers.values()) {
        for (const cell of bucket.slots) cell?.stop?.()
      }
    },
  }
  return inst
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
const plain = v => JSON.parse(JSON.stringify(v))
const tick = () => new Promise(resolve => setImmediate(resolve))

test('activeComposerTrigger and applyTriggerText parse @ mentions and leading / commands cleanly', () => {
  assert.deepEqual(plain(activeComposerTrigger('@wr', 3)), { kind: 'mention', start: 0, end: 3, query: 'wr' })
  assert.deepEqual(plain(activeComposerTrigger('hi @De', 6)), { kind: 'mention', start: 3, end: 6, query: 'De' })
  assert.equal(activeComposerTrigger('a@b.com', 7), null, 'email address must not trigger @ menu')
  assert.equal(activeComposerTrigger('@writer next', 12), null, 'space closes @ query')

  assert.deepEqual(plain(activeComposerTrigger('/sch', 4)), { kind: 'command', start: 0, end: 4, query: 'sch' })
  assert.equal(activeComposerTrigger('say /sch', 8), null, '/ only triggers at index 0')
  assert.equal(activeComposerTrigger('/sch extra', 10), null, 'space closes / command')

  const spliced = applyTriggerText('hi @wr please', { start: 3, end: 6 }, '@Writer ')
  assert.deepEqual(plain(spliced), { text: 'hi @Writer please', caret: 11 })

  // Mid-token caret replaces the whole mention without leaving trailing characters or double spaces.
  const midTrigger = activeComposerTrigger('Ask @Wr|iter for help'.replace('|', ''), 7)
  assert.deepEqual(plain(midTrigger), { kind: 'mention', start: 4, end: 11, query: 'Wr' })
  assert.deepEqual(plain(applyTriggerText('Ask @Writer for help', midTrigger, '@Writer ')), { text: 'Ask @Writer for help', caret: 12 })

  const midCmd = activeComposerTrigger('/shor', 3)
  assert.deepEqual(plain(midCmd), { kind: 'command', start: 0, end: 5, query: 'sh' })

  const midZhCmd = activeComposerTrigger('/换段', 2)
  assert.deepEqual(plain(midZhCmd), { kind: 'command', start: 0, end: 3, query: '换' })

  // Caret immediately before punctuation preserves the punctuation and following words.
  const beforeComma = activeComposerTrigger('Ask @Wr, please', 7)
  assert.deepEqual(plain(beforeComma), { kind: 'mention', start: 4, end: 7, query: 'Wr' })
  assert.equal(applyTriggerText('Ask @Wr, please', beforeComma, '@Writer ').text, 'Ask @Writer , please')
})

test('buildComposerMenuItems populates @ mentions, + -> Reference a chat, and / slash commands', async () => {
  const ran = []
  const roster = {
    ready: true,
    bots: [
      { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1' },
      { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2' },
    ],
    byId: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1' },
      b2: { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2' },
    },
    rooms: [{ id: 'r1', name: 'Launch', admin: 'b1', members: ['b1', 'b2'], sessionId: 'r1' }],
    roomsById: { r1: { id: 'r1', name: 'Launch', admin: 'b1', members: ['b1', 'b2'], sessionId: 'r1' } },
  }
  const actions = {
    openSettings: (page, id) => ran.push(['settings', page, id]),
    composeGoal: id => ran.push(['goal', id]),
    showDetails: id => ran.push(['details', id]),
    openShortcuts: () => ran.push(['shortcuts']),
    notice: (text, options) => ran.push(['notice', text, options]),
    newPart: async (botId, sid, options) => { ran.push(['newPart', botId, sid, options]); return { sessionId: 'b1-next' } },
    groupNewPart: async (roomId, options) => {
      ran.push(['groupNewPart', roomId, options])
      return {
        roomId,
        explicit: options?.botIds !== undefined,
        switched: [{ botId: 'b1', name: 'Chief', sessionId: 'g-b1-next' }, { botId: 'b2', name: 'Writer', sessionId: 'g-b2-next' }],
        alreadyClean: [],
        skipped: [],
      }
    },
  }

  // DM mentions exclude self.
  const dmMentions = buildComposerMenuItems({ mode: 'mention', query: '', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(dmMentions.map(i => i.title)), ['Writer'])
  assert.equal(dmMentions[0].insertText, '@Writer ')

  // Group mentions include members + Everyone, and localized non-English locales (e.g. French)
  // emit canonical "@everyone " so `mentionSpans` routes to every member while Chinese keeps "@所有人 ".
  const roomMentions = buildComposerMenuItems({ mode: 'mention', query: '', roster, sessionId: 'r1', actions })
  assert.deepEqual(plain(roomMentions.map(i => i.title)), ['Chief', 'Writer', 'Everyone'])
  await ensureLocale('fr')
  const stopFr = installLocale(createLocale('fr'))
  try {
    const frRoom = buildComposerMenuItems({ mode: 'mention', query: '', roster, sessionId: 'r1', actions })
    const everyoneRow = frRoom.find(item => item.key === 'room:everyone')
    assert.equal(everyoneRow.insertText, '@everyone ')
    assert.equal(mentionSpans(everyoneRow.insertText, roster.bots).some(span => span.all === true), true)
  } finally {
    stopFr()
  }
  await ensureLocale('zh')
  const stopZh = installLocale(createLocale('zh'))
  try {
    const zhRoom = buildComposerMenuItems({ mode: 'mention', query: '', roster, sessionId: 'r1', actions })
    const everyoneRow = zhRoom.find(item => item.key === 'room:everyone')
    assert.equal(everyoneRow.insertText, '@所有人 ')
    assert.equal(mentionSpans(everyoneRow.insertText, roster.bots).some(span => span.all === true), true)
  } finally {
    stopZh()
  }
  installLocale(createLocale('en'))

  // Reference a chat formats canonical dsh-session mention.
  const refs = buildComposerMenuItems({ mode: 'reference', query: '', roster, sessions: { ids: ['ext-1'], byId: { 'ext-1': { id: 'ext-1', title: 'External Chat', updatedAt: 1000 } } }, sessionId: 'b1', actions })
  assert.equal(refs.length, 2)
  assert.match(refs[0].insertText, /^@\[Chat with Writer\]\(dsh-session:/)
  assert.match(refs[1].insertText, /^@\[External Chat\]\(dsh-session:/)

  // Slash commands include /new-part in both DM current part and group current part;
  // /goal is included in group (with admin) and excluded in DM, and every command carries a 1-line subtitle.
  const dmCmds = buildComposerMenuItems({ mode: 'command', query: '', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(dmCmds.map(c => c.code)), ['/scheduled-task', '/new-part', '/details', '/shortcuts'])
  assert.equal(dmCmds.every(c => typeof c.subtitle === 'string' && c.subtitle.trim().length > 0), true)
  const byEnglish = buildComposerMenuItems({ mode: 'command', query: 'new-p', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(byEnglish.map(c => c.code)), ['/new-part'])
  const byChineseAlias = buildComposerMenuItems({ mode: 'command', query: '换段', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(byChineseAlias.map(c => c.code)), ['/new-part'])
  const byChinesePhrase = buildComposerMenuItems({ mode: 'command', query: '新的一段', roster, sessionId: 'b1', actions })
  assert.deepEqual(plain(byChinesePhrase.map(c => c.code)), ['/new-part'])
  await dmCmds.find(c => c.code === '/new-part').run()

  const roomCmds = buildComposerMenuItems({ mode: 'command', query: '', roster, sessionId: 'r1', actions })
  assert.deepEqual(plain(roomCmds.map(c => c.code)), ['/scheduled-task', '/new-part', '/goal', '/details', '/shortcuts'])
  assert.equal(roomCmds.every(c => typeof c.subtitle === 'string' && c.subtitle.trim().length > 0), true)
  const roomNewPart = roomCmds.find(c => c.code === '/new-part')
  assert.match(roomNewPart.subtitle, /@Bot/)
  const roomByChinese = buildComposerMenuItems({ mode: 'command', query: '换段', roster, sessionId: 'r1', actions })
  assert.deepEqual(plain(roomByChinese.map(c => c.code)), ['/new-part'])
  await roomNewPart.run()
  const agentRoster = { ...roster, agentOf: { 'a-s1': 'a1' } }
  const agentCmds = buildComposerMenuItems({
    mode: 'command',
    query: '',
    roster: agentRoster,
    sessionId: 'a-s1',
    actions: { ...actions, openFiles: () => {}, canOpenTerminal: () => true, newTerminal: () => {} },
  })
  assert.deepEqual(plain(agentCmds.map(c => c.code)), ['/files', '/terminal', '/shortcuts'])
  assert.equal(agentCmds.every(c => typeof c.subtitle === 'string' && c.subtitle.trim().length > 0), true)
  roomCmds.find(c => c.code === '/goal').run()
  roomCmds.find(c => c.code === '/scheduled-task').run()
  roomCmds.find(c => c.code === '/shortcuts').run()
  assert.deepEqual(plain(ran), [
    ['newPart', 'b1', 'b1', { manual: true, clean: true }],
    ['groupNewPart', 'r1', null],
    ['notice', 'Started a clean part for Chief, Writer', { tone: 'success' }],
    ['goal', 'r1'],
    ['settings', 'schedules', 'room:r1'],
    ['shortcuts'],
  ])
})

test('ApprovalTail shows only foreground DM approvals and dispatches allow/reject with error handling', async () => {
  const decisions = []
  let failOnce = false
  const work = {
    approvals: [
      { id: 'a-fg', botId: 'b1', sessionId: 'b1', tool: 'bash', reason: 'Run deploy', detail: { code: 'npm run deploy' }, answerable: true },
      { id: 'a-task', botId: 'b1', sessionId: 't1', taskId: 'task-1', tool: 'bash', reason: 'Bg task', answerable: true },
      { id: 'a-room', botId: 'b1', roomId: 'r1', sessionId: 'g1', tool: 'bash', reason: 'Group', answerable: true },
      { id: 'a-other', botId: 'b2', sessionId: 'b2', tool: 'bash', reason: 'Other bot', answerable: true },
      { id: 'a-ro', botId: 'b1', sessionId: 'b1', tool: 'bash', reason: 'Unanswerable', answerable: false },
    ],
  }
  assert.deepEqual(plain(foregroundApprovalsOf(work.approvals, 'b1').map(e => e.id)), ['a-fg'])

  const actions = {
    answerApproval: async (id, choice) => {
      if (failOnce) { failOnce = false; throw new Error('Stale approval') }
      decisions.push([id, choice])
    },
  }
  const makeCtx = (readOnly = false) => makeTailContext({
    botId: 'b1',
    sessionId: 'b1',
    hooks: { useWork: s => s(work) },
    actions,
    readOnly,
  })
  const inst = mount(ApprovalTail, { ctx: makeCtx(false) })
  try {
    let tree = inst.render()
    assert.match(textOf(tree), /Allow running this command\?/)
    assert.match(textOf(tree), /npm run deploy/)
    assert.match(textOf(tree), /Run deploy/)

    // Failed answer surfaces inline alert and unlocks buttons.
    failOnce = true
    const btns = all(tree, n => n.type === 'button')
    assert.deepEqual(btns.map(b => b.props.className), ['bt-q-btn', 'bt-q-submit'])
    assert.match(textOf(btns[0]), /Reject/)
    assert.match(textOf(btns[1]), /Allow once/)
    btns[1].props.onClick() // Allow once
    await tick()
    tree = inst.render()
    assert.match(textOf(tree), /Stale approval/)
    assert.equal(Boolean(all(tree, n => n.type === 'button')[1].props.disabled), false)

    // Synchronous double-click fires answerApproval exactly once.
    const liveBtns = all(tree, n => n.type === 'button')
    liveBtns[0].props.onClick() // Reject
    liveBtns[1].props.onClick()
    await tick()
    assert.deepEqual(decisions, [['a-fg', 'reject']])

    // Read-only disables buttons.
    const roTree = inst.render({ ctx: makeCtx(true) })
    assert.equal(all(roTree, n => n.type === 'button').every(b => b.props.disabled === true), true)
  } finally {
    inst.unmount()
  }
})

test('matchGlobalShortcut and ShortcutsDialog respect platform, IME, settings Cmd+K, and Escape', () => {
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'k', code: 'KeyK' }, { mac: true, settingsOpen: false }), 'palette')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'k', code: 'KeyK' }, { mac: true, settingsOpen: true }), null)
  assert.equal(matchGlobalShortcut({ metaKey: true, key: ',', code: 'Comma' }, { mac: true }), 'settings')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'n', code: 'KeyN' }, { mac: true }), 'new-chat')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: '\\', code: 'Backslash' }, { mac: true }), 'sidebar')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: '/', code: 'Slash' }, { mac: true }), 'shortcuts')
  assert.equal(matchGlobalShortcut({ ctrlKey: true, key: 'k', code: 'KeyK' }, { mac: false }), 'palette')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'k', code: 'KeyK', nativeEvent: { isComposing: true } }, { mac: true }), null)

  let closed = 0
  portalTargets.length = 0
  let focusedPrev = 0
  const prevEl = { isConnected: true, focus() { focusedPrev += 1 } }
  const modalInput = { isConnected: true, focus() {} }
  sandbox.document.activeElement = prevEl
  const inst = mount(ShortcutsDialog, { open: true, enterToSend: false, onClose: () => { closed += 1 } })
  try {
    const tree = inst.render()
    assert.equal(portalTargets.includes(sandbox.document.body), true)
    assert.match(textOf(tree), /Keyboard shortcuts/)
    assert.match(textOf(tree), /Toggle sidebar/)
    // enterToSend: false displays Cmd+Enter for Send message.
    const sendRow = all(tree, n => n.props?.className === 'dsb-shortcuts-row' && /Send message/.test(textOf(n)))[0]
    assert.match(textOf(sendRow), /⌘.*Enter/)
    // Escape key dismisses the modal via shared overlay-hooks stack.
    for (const fn of winListeners.get('keydown') ?? []) {
      fn({ key: 'Escape', defaultPrevented: false, preventDefault() {}, stopPropagation() {} })
    }
    assert.equal(closed, 1)
    const closeBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-shortcuts-close'))[0]
    closeBtn.props.onClick()
    assert.equal(closed, 2)

    // Closing while another modal already took focus must NOT steal focus back to prevEl.
    sandbox.document.activeElement = modalInput
    inst.render({ open: false, enterToSend: false, onClose: () => { closed += 1 } })
    assert.equal(focusedPrev, 0, 'closing shortcuts must not steal focus from a newly opened modal')

    // Closing back to document.body restores focus to prevEl.
    sandbox.document.activeElement = prevEl
    inst.render({ open: true, enterToSend: false, onClose: () => { closed += 1 } })
    sandbox.document.activeElement = sandbox.document.body
    inst.render({ open: false, enterToSend: false, onClose: () => { closed += 1 } })
    assert.equal(focusedPrev, 1, 'closing shortcuts back to body restores previous focus')
  } finally {
    sandbox.document.activeElement = null
    inst.unmount()
  }
})

test('extractTurnFacts, turn-tail BtwTurnTail/LearningTurnTail, deliverables SaveFileAction, and createTeam turnFacts/watchTurns wire end-to-end', async () => {
  const calls = []
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'state') return { unchanged: true }
    return {}
  }
  const team = createTeam()
  let notified = 0
  const unwatch = team.actions.watchTurns('b1', () => { notified += 1 })
  try {
    // Verify actions.learningAnswer and shortcuts overlay cleanup on createTeam.
    await team.actions.learningAnswer('lp-pending', true)
    assert.deepEqual(plain(calls[0]), ['learning-answer', { id: 'lp-pending', approve: true }])
    team.actions.openShortcuts()
    team.actions.openSettings('general')
    const uiProbe = mount(() => {
      const shortcuts = team.hooks.useUi(s => s.shortcuts)
      return { type: 'probe', props: { shortcuts } }
    }, {})
    assert.equal(uiProbe.render().props.shortcuts, false, 'opening Settings clears shortcuts modal')
    uiProbe.unmount()

    const log = applyFrame(emptyLog(), {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 6,
      hasMore: false,
      records: [
        { type: 'event', event: { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } } },
        { type: 'event', event: { seq: 2, time: 1010, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Here is your report.' }] } } } },
        // First item is invalid (empty path); second item MUST retain original index=1 for present://file!
        { type: 'event', event: { seq: 3, time: 1015, type: 'deliverables/presented', data: { turn: 1, files: [{ path: '' }, { path: '/repo/out/summary.pdf', description: 'Q4 summary' }] } } },
        { type: 'event', event: { seq: 4, time: 1020, type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } } },
        { type: 'event', event: { seq: 5, time: 2000, type: 'turn/start', data: { turn: 2 } } },
      ],
    }).log

    const facts = extractTurnFacts(log.events, { roster: { exchangeTurns: { b1: [99] } }, sessionId: 'b1' })
    assert.equal(facts.openTurn, 2)
    assert.deepEqual(plain(facts.turns.get(1)), { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 4, time: 1020 } })
    assert.deepEqual(plain(facts.turns.get(2)), { turn: 2, status: 'open', start: { seq: 5, time: 2000 } })
    assert.deepEqual(plain(facts.userMessages), [])

    const withUserFacts = extractTurnFacts([
      { seq: 0, time: 990, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Generate Q4 report' }] } },
      ...log.events,
    ], { roster: { exchangeTurns: { b1: [99] } }, sessionId: 'b1' })
    assert.deepEqual(plain(withUserFacts.userMessages), [{ seq: 0, text: 'Generate Q4 report', time: 990 }])

    // Hidden internal exchange turns are excluded so learning proposals never strand on a hidden turn.
    const hiddenFacts = extractTurnFacts([
      ...log.events,
      { seq: 6, time: 1500, type: 'turn/start', data: { turn: 3 } },
      { seq: 7, time: 1520, type: 'turn/end', data: { turn: 3, reason: { kind: 'stop' } } },
    ], { roster: { exchangeTurns: { b1: [3] } }, sessionId: 'b1' })
    assert.equal(hiddenFacts.turns.has(3), false, 'hidden exchange turn must be excluded from turnFacts')

    const rows = buildSessionRows(log, { roster: { exchangeTurns: {} }, sessionId: 'b1' })
    assert.deepEqual(plain(rows.map(r => r.kind)), ['assistant', 'deliverables', 'turn-tail'])
    assert.equal(rows[1].files[0].index, 1, 'filtered deliverable preserves original array index')

    const roster = {
      ready: true,
      bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: [] }],
      byId: { b1: { id: 'b1', name: 'Chief', sessionId: 'b1', parts: [] } },
      rooms: [], roomsById: {}, prefs: {}, exchangeTurns: {},
      btwCards: {
        b1: [
          { id: 'btw-1', partId: 'b1', question: 'Quick check?', answer: 'All good.', status: 'done', anchorSeq: 2 },
          { id: 'btw-2', partId: 'b1', question: 'Open turn aside?', answer: 'Still running.', status: 'done', anchorSeq: 5 },
        ],
      },
      learning: {
        b1: [
          { id: 'lp-pending', botId: 'b1', kind: 'skill', action: 'create', name: 'terse-replies', content: '# Terse\nKeep replies crisp.', why: 'Remember terse replies', at: 1030 },
        ],
      },
      learningSettled: {
        b1: [
          { id: 'lp-settled', botId: 'b1', kind: 'skill', action: 'create', name: 'cite-tests', content: '# Tests\nCite test commands.', at: 1025, settledAt: 1028, outcome: 'approved' },
        ],
      },
    }
    const inst = mount(SessionTranscript, {
      log,
      sessionId: 'b1',
      bot: roster.byId.b1,
      roster,
      useRoster: s => s(roster),
      actions: team.actions,
    })
    try {
      inst.render()
      assert.ok(notified >= 1, 'SessionTranscript syncs turnFacts to createTeam')
      assert.equal(team.actions.turnFacts('b1').openTurn, 2)
      const tree = inst.render()
      // Delivered file renders name, description, and SaveFileAction button with preserved original index=1.
      assert.match(textOf(tree), /summary\.pdf/)
      assert.match(textOf(tree), /Q4 summary/)
      const saveBtn = all(tree, n => n.type === 'button' && /Save/.test(textOf(n)))[0]
      assert.ok(saveBtn, 'Save button must render')
      calls.length = 0
      sandbox.__testCall = async (endpoint, body) => {
        calls.push([endpoint, body])
        if (endpoint === 'file-download') return { data: '', name: 'summary.pdf', eof: true }
        return {}
      }
      saveBtn.props.onClick()
      await tick()
      assert.equal(calls.some(([ep, body]) => ep === 'file-download' && body?.seq === 3 && body?.index === 1), true, 'SaveFileAction downloads original deliverable index=1')
      // BtwTurnTail renders the closed-turn side chat card right on Turn 1!
      assert.match(textOf(tree), /Quick check\?/)
      // LearningTurnTail renders BOTH pending and settled learning cards on closed Turn 1!
      assert.match(textOf(tree), /skills\/terse-replies/)
      assert.match(textOf(tree), /Remember terse replies/)
      assert.match(textOf(tree), /Approved · cite-tests/)
    } finally {
      inst.unmount()
    }
  } finally {
    unwatch()
  }
})

test('Bot deliverables show Save in the image viewer and keep file cards for failed previews', async () => {
  const calls = []
  const formerCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint !== 'file-download') return {}
    calls.push(plain(body))
    if (body.index === 2) throw new Error('file missing')
    const offset = body.offset
    return {
      name: 'shot.PNG', mime: 'image/png', bytes: offset === 0 ? 'YWJj' : 'ZGVm',
      size: 6, nextOffset: offset + 3, done: offset === 3, version: 'one',
    }
  }
  const log = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'bot-part', cwd: '/repo' },
    cursor: 2,
    hasMore: false,
    records: [
      { type: 'event', event: { seq: 2, time: 1015, type: 'deliverables/presented', data: {
        files: [{ path: '' }, { path: '/repo/shot.PNG' }, { path: '/repo/missing.png' }, { path: '/repo/report.pdf' }],
      } } },
    ],
  }).log
  const bot = { id: 'bot', name: 'Chief', sessionId: 'bot-part', parts: [] }
  const roster = { bots: [bot], byId: { bot }, rooms: [], roomsById: {}, prefs: {}, exchangeTurns: {} }
  const inst = mount(SessionTranscript, { log, sessionId: bot.sessionId, bot, roster, useRoster: select => select(roster), actions: {} })
  let src
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    assert.deepEqual(calls.filter(call => call.index === 1), [
      { sessionId: 'bot-part', seq: 2, index: 1, offset: 0 },
      { sessionId: 'bot-part', seq: 2, index: 1, offset: 3, version: 'one' },
    ])
    assert.deepEqual(calls.filter(call => call.index !== 1), [{ sessionId: 'bot-part', seq: 2, index: 2, offset: 0 }])
    const [preview] = all(tree, node => node.type === 'img')
    assert.equal(preview.props.alt, 'shot.PNG')
    src = preview.props.src
    assert.equal(await (await fetch(src)).text(), 'abcdef')
    assert.equal(all(tree, node => node.type === 'button' && textOf(node) === 'Save').length, 3)
    preview.props.onLoad()
    tree = inst.render()
    assert.equal(all(tree, node => node.type === 'button' && textOf(node) === 'Save').length, 2)
    assert.doesNotMatch(textOf(tree), /shot\.PNG/)
    assert.match(textOf(tree), /missing\.png/)
    const [zoom] = all(tree, node => node.type === 'button' && node.props.className?.includes('dsb-delivered-image'))
    assert.equal(zoom.props.hidden, false)
    zoom.props.onClick()
    const [lightbox] = all(inst.render(), node => node.props?.role === 'dialog')
    assert.equal(lightbox.props['aria-label'], 'shot.PNG')
    const [save] = all(lightbox, node => node.type === 'a' && textOf(node).trim() === 'Save')
    assert.equal(save.props.download, 'shot.PNG')
    assert.equal(save.props.href, src)
    preview.props.onError()
    tree = inst.render()
    assert.equal(all(tree, node => node.type === 'button' && textOf(node) === 'Save').length, 3)
    assert.match(textOf(tree), /shot\.PNG/)
  } finally {
    inst.unmount()
    sandbox.__testCall = formerCall
  }
  await assert.rejects(fetch(src))
})

test('Composer persists drafts across switches, folds long pastes into PasteCard with Put back, and runs @ / reference menus', async () => {
  storageMap.clear()
  forgetKeptFiles()
  const listeners = new Set()
  const feed = {
    on: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    emit: (ev, data) => { for (const fn of listeners) fn(ev, data) },
  }
  const shortcutsOpened = []
  const sentMessages = []
  const roster = {
    ready: true,
    readOnly: null,
    prefs: { enterToSend: true },
    bots: [
      { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', parts: [] },
      { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2', parts: [] },
    ],
    byId: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', parts: [] },
      b2: { id: 'b2', name: 'Writer', role: 'Docs', sessionId: 'b2', parts: [] },
    },
    rooms: [], roomsById: {}, questions: {}, views: {}, exchangeTurns: {},
  }
  const team = {
    actions: {
      noteSent() {}, noteLive() {}, send: async (sid, text) => { sentMessages.push([sid, text]) },
      speech: () => undefined, openVoice() {}, clearQuote() {},
      canReferenceChat: () => true,
      referenceChat: (sid, ins) => feed.emit('reference-chat', { sessionId: sid, insertion: ins }),
      openShortcuts: () => shortcutsOpened.push(true),
      turnFacts: () => ({ turns: undefined, openTurn: undefined }),
      watchTurns: () => () => {},
    },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useSessions: s => s({ ids: [], byId: {} }),
      useSessionStatus: s => s(new Map()),
    },
    chat: feed,
  }

  // 1. Long paste (> PASTE_LIMIT) folds into PasteCard, survives chat switch, and Put back inserts into box.
  const first = mount(Chat, { sessionId: 'b1', team })
  try {
    let tree = first.render()
    const ta = all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] !== undefined)[0]
    ta.props.onChange({ target: { value: 'draft text', selectionStart: 10 } })
    const longText = 'x'.repeat(PASTE_LIMIT + 50)
    let prevented = false
    all(first.render(), n => n.type === 'textarea')[0].props.onPaste({
      clipboardData: { items: [], files: [], getData: () => longText },
      preventDefault() { prevented = true },
    })
    assert.equal(prevented, true)
    tree = first.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-paste-card').length, 1, 'long paste renders PasteCard')
    assert.ok(storageMap.get(STORAGE.drafts)?.includes('draft text'), 'draft text persisted to localStorage')
  } finally {
    first.unmount()
  }

  // 2. Remounting same chat restores BOTH draft text and PasteCard; clicking Put back moves text into textarea!
  const second = mount(Chat, { sessionId: 'b1', team })
  try {
    let tree = second.render()
    tree = second.render()
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, 'draft text')
    assert.equal(all(tree, n => n.props?.className === 'bt-paste-card').length, 1)
    const putBackBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-paste-put')[0]
    putBackBtn.props.onClick()
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-paste-card').length, 0)
    assert.ok(all(tree, n => n.type === 'textarea')[0].props.value.length > PASTE_LIMIT)

    // 3. Typing "@Wr" opens @ mention listbox; Enter inserts "@Writer ".
    const ta = all(tree, n => n.type === 'textarea')[0]
    ta.props.onChange({ target: { value: 'ask @Wr', selectionStart: 7 } })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    assert.match(textOf(all(tree, n => n.props?.className === 'dsb-cmenu')[0]), /Writer/)
    let enterPrevented = false
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown({
      key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false },
      preventDefault() { enterPrevented = true },
    })
    assert.equal(enterPrevented, true)
    tree = second.render()
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, 'ask @Writer ')

    // 4. Typing "/short" opens slash command menu; Enter executes /shortcuts and clears input.
    all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: '/short', selectionStart: 6 } })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown({
      key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {},
    })
    tree = second.render()
    assert.equal(shortcutsOpened.length, 1)
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, '')

    // 5. Blur closes an open @ mention menu so it never sticks over other UI.
    all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'hello @Wr', selectionStart: 9 } })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    all(tree, n => n.type === 'textarea')[0].props.onBlur()
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 0, 'textarea blur closes @ menu')

    // 6. "+ -> Reference a chat" bus trigger opens chat reference menu and inserts dsh-session mention.
    team.actions.referenceChat('b1', { start: 0, end: 0 })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    all(tree, n => n.props?.className === 'dsb-cmenu-row')[0].props.onClick()
    tree = second.render()
    assert.match(all(tree, n => n.type === 'textarea')[0].props.value, /^@\[Chat with Writer\]\(dsh-session:/)

    // 7. Cmd/Ctrl+Enter sends even when a composer suggestion menu is visible.
    all(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'ping @Wr', selectionStart: 8 } })
    tree = second.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-cmenu').length, 1)
    all(tree, n => n.type === 'textarea')[0].props.onKeyDown({
      key: 'Enter', metaKey: true, shiftKey: false, altKey: false, ctrlKey: false,
      nativeEvent: { isComposing: false }, preventDefault() {},
    })
    await tick()
    tree = second.render()
    assert.deepEqual(sentMessages, [['b1', 'ping @Wr']])
  } finally {
    second.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }

  // 8. A late unmounted send failure must NOT overwrite a newer saved draft on the same chat.
  let rejectLateSend
  const lateTeam = {
    ...team,
    actions: {
      ...team.actions,
      send: () => new Promise((_, reject) => { rejectLateSend = reject }),
    },
  }
  const sending = mount(Chat, { sessionId: 'b1', team: lateTeam })
  try {
    let t1 = sending.render()
    all(t1, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'old send', selectionStart: 8 } })
    t1 = sending.render()
    all(t1, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
  } finally {
    sending.unmount()
  }
  const newer = mount(Chat, { sessionId: 'b1', team })
  try {
    let t2 = newer.render()
    all(t2, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'fresh draft', selectionStart: 11 } })
    newer.render()
    rejectLateSend(new Error('network down'))
    await tick()
    await tick()
    assert.equal(JSON.parse(storageMap.get(STORAGE.drafts)).b1.text, 'fresh draft', 'late failed send must not clobber newer draft')
  } finally {
    newer.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }
})

async function checkRemountedAcknowledgment({ followUp = false, switchAway = false } = {}) {
  storageMap.clear()
  forgetKeptFiles()
  let acknowledge
  let sends = 0
  const roster = { ready: true, prefs: {}, byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }
  const team = {
    actions: {
      noteSent() {},
      canReferenceChat: () => false,
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      stageFile: async () => ({ id: 'staged-file' }),
      send: () => {
        sends += 1
        return new Promise(resolve => { acknowledge = resolve })
      },
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: () => () => {} },
  }
  const original = mount(Chat, { sessionId: 'b1', team })
  const input = tree => all(tree, n => n.type === 'textarea')[0]
  const button = tree => all(tree, n => n.props?.className === 'dsb-send')[0]
  const addFile = (view, name) => {
    const picker = all(view.render(), n => n.type === 'input' && n.props?.type === 'file')[0]
    const file = { name, size: 1, type: 'text/plain', arrayBuffer: async () => new Uint8Array([1]).buffer }
    picker.props.onChange({ target: { files: [file], value: '' } })
  }
  input(original.render()).props.onChange({ target: { value: 'send only once', selectionStart: 14 } })
  if (followUp) {
    addFile(original, 'sent.txt')
    await tick()
  }
  button(original.render()).props.onClick()
  await tick()
  original.unmount()

  const returned = mount(Chat, { sessionId: 'b1', team })
  try {
    assert.equal(input(returned.render()).props.value, '')
    assert.equal(button(returned.render()).props.disabled, true)
    if (followUp) {
      addFile(returned, 'follow-up.txt')
      await tick()
      assert.equal(all(returned.render(), n => n.props?.className === 'dsb-attach-chip').length, 1)
    }
    if (switchAway) returned.unmount()
    acknowledge(true)
    await tick()
    const afterAck = switchAway ? mount(Chat, { sessionId: 'b1', team }) : returned
    try {
      assert.equal(input(afterAck.render()).props.value, '')
      assert.equal(JSON.parse(storageMap.get(STORAGE.drafts) ?? '{}').b1, undefined)
      assert.equal(sends, 1)
      const remaining = all(afterAck.render(), n => n.props?.className === 'dsb-attach-chip')
      assert.equal(remaining.length, followUp ? 1 : 0)
      if (followUp) assert.match(JSON.stringify(remaining[0]), /follow-up\.txt/)
    } finally {
      if (switchAway) afterAck.unmount()
    }
  } finally {
    if (!switchAway) returned.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }
}

test('an acknowledgment clears the same saved draft after the composer remounts', () => checkRemountedAcknowledgment())
test('an acknowledgment clears remounted text but retains a follow-up file', () => checkRemountedAcknowledgment({ followUp: true }))
test('an acknowledgment while away clears the saved text but retains a follow-up file', () => checkRemountedAcknowledgment({ followUp: true, switchAway: true }))

function delayedSendTeam() {
  const ids = []
  const replies = []
  const roster = { ready: true, prefs: { enterToSend: true }, byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }
  const team = {
    actions: {
      noteSent() {},
      canReferenceChat: () => false,
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      stageFile: async () => ({ id: `staged-${ids.length}` }),
      send: (_sid, _text, options) => {
        ids.push(options?.requestId)
        return new Promise((resolve, reject) => { replies.push({ resolve, reject }) })
      },
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: () => () => {} },
  }
  return { ids, replies, team }
}

const composerInput = tree => all(tree, n => n.type === 'textarea')[0]
const composerSend = tree => all(tree, n => n.props?.className === 'dsb-send')[0]
const attachChips = tree => all(tree, n => n.props?.className === 'dsb-attach-chip')
const attachRemove = tree => all(tree, n => n.props?.className === 'dsb-attach-x')
const addComposerFile = (view, name) => {
  const picker = all(view.render(), n => n.type === 'input' && n.props?.type === 'file')[0]
  const file = { name, size: 1, type: 'text/plain', arrayBuffer: async () => new Uint8Array([1]).buffer }
  picker.props.onChange({ target: { files: [file], value: '' } })
}

test('a net-zero attachment edit during an in-flight send keeps the retry request ID', async () => {
  storageMap.clear()
  forgetKeptFiles()
  clearFailedSends()
  const { ids, replies, team } = delayedSendTeam()
  const view = mount(Chat, { sessionId: 'b1', team })
  try {
    composerInput(view.render()).props.onChange({ target: { value: 'retry me', selectionStart: 8 } })
    composerSend(view.render()).props.onClick()
    await tick()
    addComposerFile(view, 'extra.txt')
    await tick()
    attachRemove(view.render())[0].props.onClick()
    view.render()
    replies[0].reject(Object.assign(new Error('Not confirmed'), { code: 'bot/unavailable' }))
    await tick()
    await tick()
    composerSend(view.render()).props.onClick()
    await tick()
    assert.equal(ids.length, 2)
    assert.equal(ids[1], ids[0])
    replies[1].resolve(true)
    await tick()
  } finally {
    view.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }
})

test('a remounted net-zero attachment edit keeps the retry request ID after send failure', async () => {
  storageMap.clear()
  forgetKeptFiles()
  clearFailedSends()
  const { ids, replies, team } = delayedSendTeam()
  const original = mount(Chat, { sessionId: 'b1', team })
  composerInput(original.render()).props.onChange({ target: { value: 'retry me', selectionStart: 8 } })
  composerSend(original.render()).props.onClick()
  await tick()
  original.unmount()

  const returned = mount(Chat, { sessionId: 'b1', team })
  try {
    assert.equal(composerInput(returned.render()).props.value, '')
    addComposerFile(returned, 'extra.txt')
    await tick()
    attachRemove(returned.render())[0].props.onClick()
    returned.render()
    replies[0].reject(Object.assign(new Error('Not confirmed'), { code: 'bot/unavailable' }))
    await tick()
    await tick()
    assert.equal(composerInput(returned.render()).props.value, 'retry me')
    composerSend(returned.render()).props.onClick()
    await tick()
    assert.equal(ids.length, 2)
    assert.equal(ids[1], ids[0], 'failure after a net-zero remount edit must keep the original request ID')
    replies[1].resolve(true)
    await tick()
  } finally {
    returned.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }
})

test('editing text after remount strips in-flight attachments by content and failure does not dual-retain them', async () => {
  storageMap.clear()
  forgetKeptFiles()
  clearFailedSends()
  const { replies, team } = delayedSendTeam()
  const original = mount(Chat, { sessionId: 'b1', team })
  composerInput(original.render()).props.onChange({ target: { value: 'send with file', selectionStart: 14 } })
  addComposerFile(original, 'sent.txt')
  await tick()
  composerSend(original.render()).props.onClick()
  await tick()
  original.unmount()

  const returned = mount(Chat, { sessionId: 'b1', team })
  try {
    returned.render()
    await tick()
    assert.equal(attachChips(returned.render()).length, 0, 'submitted attachment cleared immediately on send')
    composerInput(returned.render()).props.onChange({ target: { value: 'follow-up', selectionStart: 9 } })
    let tree = returned.render()
    assert.equal(attachChips(tree).length, 0)
    replies[0].reject(new Error('network down'))
    await tick()
    await tick()
    tree = returned.render()
    assert.equal(composerInput(tree).props.value, 'follow-up')
    assert.equal(attachChips(tree).length, 0)
    const failed = all(tree, n => n.props?.['data-failed-sends'] === '')[0]
    assert.ok(failed, 'FailedSendBar should hold the original send')
    assert.match(textOf(failed), /send with file/)
    assert.match(textOf(failed), /1 attachment/)
    assert.equal(all(tree, n => n.props?.className === 'dsb-attach-chip').length, 0, 'composer must not keep the submitted attachment beside the failed bar')
  } finally {
    returned.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }
})

test('group chat composer intercepts /new-part @Bot and preserves draft on validation or busy refusal', async () => {
  storageMap.clear()
  forgetKeptFiles()
  clearFailedSends()
  const sent = []
  const groupCalls = []
  const notices = []
  let nextOutcome = {
    roomId: 'r1',
    explicit: true,
    switched: [{ botId: 'b2', name: 'Writer', sessionId: 'g-b2-next' }],
    alreadyClean: [],
    skipped: [],
  }
  const roster = {
    ready: true,
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 'b1' },
      { id: 'b2', name: 'Writer', sessionId: 'b2' },
    ],
    byId: {
      b1: { id: 'b1', name: 'Chief', sessionId: 'b1' },
      b2: { id: 'b2', name: 'Writer', sessionId: 'b2' },
    },
    rooms: [{ id: 'r1', name: 'Launch', admin: 'b1', members: ['b1', 'b2'], sessionId: 'r1' }],
    roomsById: { r1: { id: 'r1', name: 'Launch', admin: 'b1', members: ['b1', 'b2'], sessionId: 'r1' } },
  }
  const feed = { on: () => () => {} }
  const team = {
    roster: { getSnapshot: () => roster, subscribe: () => () => {} },
    actions: {
      roomChat: async () => ({ items: [], cursor: null }),
      roomProgress: async () => [],
      canReferenceChat: () => false,
      speech: () => null,
      openVoice: () => {},
      send: async (...args) => { sent.push(args); return true },
      notice: (text, options) => notices.push([text, options]),
      groupNewPart: async (roomId, options) => {
        groupCalls.push([roomId, options])
        return nextOutcome
      },
      sessionSkills: async () => ({ skills: [] }),
      sessionFiles: async () => ({ files: [] }),
    },
    hooks: {
      useRoster: s => s(roster),
      useActivity: s => s({}),
      useWork: s => s({ approvals: [], delegations: {} }),
      useComputer: s => s({}),
      useUi: s => s({}),
      useSessions: s => s({ ids: [], byId: {} }),
      useSessionStatus: s => s(new Map()),
    },
    chat: feed,
  }

  const inst = mount(Chat, { sessionId: 'r1', team })
  try {
    // 1. Valid `/new-part @Writer` calls groupNewPart with only b2, clears draft, and notices success.
    composerInput(inst.render()).props.onChange({ target: { value: '/new-part @Writer', selectionStart: 17 } })
    composerSend(inst.render()).props.onClick()
    await tick()
    await tick()
    assert.deepEqual(plain(groupCalls), [['r1', { botIds: ['b2'] }]])
    assert.deepEqual(plain(notices), [['Started a clean part for Writer', { tone: 'success' }]])
    assert.deepEqual(sent, [])
    assert.equal(composerInput(inst.render()).props.value, '')

    // 2. Unknown member `/new-part @Ghost` refuses, surfaces error, and preserves draft.
    composerInput(inst.render()).props.onChange({ target: { value: '/new-part @Ghost', selectionStart: 16 } })
    composerSend(inst.render()).props.onClick()
    await tick()
    let tree = inst.render()
    assert.equal(composerInput(tree).props.value, '/new-part @Ghost', 'draft must stay on unknown member error')
    assert.match(textOf(tree), /Unknown group member: Ghost/)
    assert.equal(groupCalls.length, 1)
    assert.deepEqual(sent, [])

    // 3. Busy target `/new-part @Chief` refuses, surfaces busy message, and preserves draft for easy retry.
    nextOutcome = { roomId: 'r1', explicit: true, switched: [], alreadyClean: [], skipped: [{ botId: 'b1', name: 'Chief', reason: 'busy' }] }
    composerInput(inst.render()).props.onChange({ target: { value: '/new-part @Chief', selectionStart: 16 } })
    composerSend(inst.render()).props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(composerInput(tree).props.value, '/new-part @Chief', 'draft must stay when all targets are busy')
    assert.match(textOf(tree), /Wait for Chief to finish before starting a new part/)
    assert.deepEqual(sent, [])

    // 4. Selecting `/new-part` from the `/` menu with trailing `@Writer` after caret preserves args and targets only b2.
    nextOutcome = { roomId: 'r1', explicit: true, switched: [{ botId: 'b2', name: 'Writer', sessionId: 'g-b2-next-2' }], alreadyClean: [], skipped: [] }
    composerInput(inst.render()).props.onChange({ target: { value: '/new @Writer', selectionStart: 4 } })
    tree = inst.render()
    const newPartOption = all(tree, n => n.props?.role === 'option' && /\/new-part/.test(textOf(n)))[0]
    assert.ok(newPartOption, 'slash menu must offer /new-part when caret is on /new before @Writer')
    newPartOption.props.onClick()
    await tick()
    await tick()
    assert.deepEqual(plain(groupCalls.at(-1)), ['r1', { botIds: ['b2'] }])
    assert.equal(composerInput(inst.render()).props.value, '')

    // 5. Selecting `/new-part` from the `/` menu when all targets are busy preserves the draft and shows error.
    nextOutcome = { roomId: 'r1', explicit: false, switched: [], alreadyClean: [], skipped: [{ botId: 'b1', name: 'Chief', reason: 'busy' }] }
    composerInput(inst.render()).props.onChange({ target: { value: '/new', selectionStart: 4 } })
    tree = inst.render()
    const menuOptionBusy = all(tree, n => n.props?.role === 'option' && /\/new-part/.test(textOf(n)))[0]
    assert.ok(menuOptionBusy)
    menuOptionBusy.props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(composerInput(tree).props.value, '/new', 'menu selection must preserve draft when all Bots are busy')
    assert.match(textOf(tree), /Wait for Chief to finish before starting a new part/)

    // 6. Selecting `/new-part` from the `/` menu while a file is attached refuses without calling host or clearing draft.
    const callsBeforeAttach = groupCalls.length
    const fileInput = all(inst.render(), n => n.type === 'input' && n.props?.type === 'file')[0]
    assert.ok(fileInput)
    fileInput.props.onChange({ target: { files: [{ name: 'note.txt', size: 12, type: 'text/plain' }], value: '' } })
    composerInput(inst.render()).props.onChange({ target: { value: '/new-part', selectionStart: 9 } })
    tree = inst.render()
    const menuOptionAttach = all(tree, n => n.props?.role === 'option' && /\/new-part/.test(textOf(n)))[0]
    assert.ok(menuOptionAttach)
    menuOptionAttach.props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(groupCalls.length, callsBeforeAttach, 'menu /new-part with attachment must not call groupNewPart')
    assert.equal(composerInput(tree).props.value, '/new-part', 'draft must stay on attachment refusal from menu')
    assert.match(textOf(tree), /attachments/)
  } finally {
    inst.unmount()
    storageMap.clear()
    forgetKeptFiles()
  }
})

test('ErrorToast renders semantic tones as status without Feedback Details button and keeps alert for errors', () => {
  const actions = { dismissToast: () => {}, openSettings: () => {} }
  const successToast = mount(ErrorToast, {
    useUi: s => s({ toast: { text: 'Started a clean part for Chief', tone: 'success', token: 1 } }),
    actions,
  })
  const errorToast = mount(ErrorToast, {
    useUi: s => s({ toast: { text: 'Something failed', token: 2 } }),
    actions,
  })
  try {
    const okTree = successToast.render()
    assert.equal(okTree.props.role, 'status')
    assert.equal(okTree.props['data-tone'], 'success')
    assert.equal(all(okTree, n => n.props?.className === 'bt-toast-link').length, 0)

    const errTree = errorToast.render()
    assert.equal(errTree.props.role, 'alert')
    assert.equal(errTree.props['data-tone'], undefined)
    assert.equal(all(errTree, n => n.props?.className === 'bt-toast-link').length, 1)
  } finally {
    successToast.unmount()
    errorToast.unmount()
  }
})
