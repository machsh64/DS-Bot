// Integration regression tests for DM SessionTranscript polish:
// 1. Consecutive collaboration events (`event` + settled event-only Bot tools) fold into EventGroup and expand on click.
// 2. Same-turn assistant reply + workspace/changes unify into one visual group with one trailing timestamp.
// 3. Consecutive identical turn failures collapse into one FailureCell with a ×N count badge.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))

const stubs = {
  'cells.js': `
    export const Bubbles = ({ texts, time, tooltipTime }) => ({ type: 'bubbles', props: { texts, time, tooltipTime, children: [
      ...(texts ?? []).map((text, index) => ({ type: 'div', key: index, props: { className: 'bt-bubble', title: Number.isFinite(tooltipTime) ? 'bubble:' + tooltipTime : undefined, children: [text] } })),
      ...(Number.isFinite(time) ? [{ type: 'div', props: { className: 'bt-utime', title: 'strip:' + time, children: [] } }] : []),
    ] } })
    export const ThinkingRow = () => null
    export const AgentActivityRow = () => null
    export const EarlierParts = () => null
    export const PartLine = () => null
    export const ReadAloudButton = () => null
    export const NewDivider = () => ({ type: 'div', props: { className: 'bt-new-sep', children: ['New'] } })
    export const unseenSince = (visit, time) => typeof visit?.seen === 'number' && Number.isFinite(time) && time > visit.seen && time <= visit.entered
    export const ChatRows = () => null
    export const Shimmer = ({ children }) => ({ type: 'span', props: { children: [children] } })
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const isBotTool = name => ['delegate_work', 'cancel_work', 'message_bot', 'show_view'].includes(name)
    export const ToolCell = ({ node }) => {
      const root = node?.data?.root
      const name = root?.name || root?.call?.name || ''
      if (!isBotTool(name)) return { type: 'span', props: { hidden: true, 'data-bt-empty': true, children: [] } }
      return { type: 'div', props: { className: 'bt-event', 'data-tool': name, children: ['tool:' + name] } }
    }
  `,
  'widget-cell.js': `
    export const WidgetCell = () => null
    export const ViewTail = () => null
    export const AnsweredReply = () => null
    export const ViewCard = () => null
  `,
  'model-menu.js': 'export const ModelChoiceTail = () => null\nexport const ModelKeyCard = () => null\nexport const ModelMenu = () => null\nexport const Caret = () => null\nexport const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })\nexport const modelOf = () => null\nexport const manageModels = () => undefined\n',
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

const entryCode = `
  export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
  export { compactSessionRows } from './ui/src/session-transcript.js'
  export { SessionTranscript } from './ui/src/session-chat.js'
`
const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'js' },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'tp-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'tp-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'tp-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'tp-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

let current
const slot = (make) => {
  const bucket = current.fiber
  const idx = bucket.index++
  return bucket.slots[idx] ??= make()
}
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((v, i) => v !== cell.deps[i])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
const MEMO_TYPE = Symbol.for('react.memo')
class TestComp {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const react = {
  Component: TestComp,
  Fragment: 'fragment',
  Suspense: ({ children }) => children,
  memo: fn => ({ $$typeof: MEMO_TYPE, type: fn }),
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } }),
  useState(initial) {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: effect,
  useLayoutEffect: effect,
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => 'id',
  useSyncExternalStore: (_sub, get) => get(),
  createContext: value => ({ _default: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._default,
}

const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  __testCall: async () => ({}),
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: n => n } : {}),
  AbortController,
  TextDecoder,
  URLSearchParams,
  console: { error() {}, warn() {}, log() {} },
  window: { addEventListener() {}, removeEventListener() {}, innerHeight: 800 },
  document: { querySelector: () => null, body: { toggleAttribute() {}, removeAttribute() {} }, activeElement: null, addEventListener() {}, removeEventListener() {}, documentElement: { addEventListener() {}, removeEventListener() {} } },
  navigator: { language: 'en' },
  setTimeout,
  clearTimeout,
  requestAnimationFrame: fn => setImmediate(() => fn(0)),
  cancelAnimationFrame: id => clearImmediate(id),
  performance: { now: () => 0 },
}
runInNewContext(outputFiles[0].text, sandbox)
const { applyFrame, emptyLog, compactSessionRows, SessionTranscript } = mod.exports

const resolveType = type => (type && typeof type === 'object' && type.$$typeof === MEMO_TYPE ? type.type : type)
const expand = (node, path = 'root') => {
  if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}[${child?.props?.key ?? i}]`))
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
      if (fn.prototype instanceof TestComp) {
        const cell = slot(() => ({ inst: new fn(node.props) }))
        cell.inst.props = node.props
        return expand(cell.inst.render(), id)
      }
      return expand(fn(node.props), id)
    } finally {
      current.fiber = prev
    }
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, path) } }
}

const mount = (Comp, props) => {
  const ctx = { fibers: new Map(), fiber: null, effects: [] }
  return {
    render() {
      current = ctx
      ctx.effects = []
      const tree = expand(react.createElement(Comp, props))
      for (const run of ctx.effects) run()
      return tree
    },
    unmount() {
      for (const bucket of ctx.fibers.values()) {
        for (const cell of bucket.slots) cell?.stop?.()
      }
    },
  }
}

const all = (node, pred, out = []) => {
  if (Array.isArray(node)) { node.forEach(c => all(c, pred, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  all(node.props?.children, pred, out)
  return out
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

test('SessionTranscript folds consecutive events, attaches ChangesCard with unified timestamp, and merges duplicate failures', async () => {
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-changes' && body.seq === 11) {
      return {
        sessionId: 's1', seq: 11, turn: 3, total: 2, added: 14, deleted: 3,
        files: [
          { index: 0, path: 'src/client/changes-card.js', display: 'src/client/changes-card.js', added: 10, deleted: 2 },
          { index: 1, path: 'src/client/styles.js', display: 'src/client/styles.js', added: 4, deleted: 1 },
        ],
      }
    }
    return {}
  }

  const snapshot = {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 18,
    hasMore: false,
    records: [
      // 3 consecutive collaboration events across turns (reply event + cancel_work + delegate_work)
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: 1010, data: { turn: 1, source: { kind: 'bot', role: 'reply', senderSessionId: 'b2', senderName: 'Coder' }, content: [{ type: 'text', text: '[Reply from Coder]\nDone' }] } } },
      { type: 'event', event: { type: 'turn/end', seq: 3, time: 1020, data: { turn: 1, reason: { kind: 'done' } } } },
      { type: 'event', event: { type: 'turn/start', seq: 4, time: 1100, data: { turn: 2 } } },
      { type: 'event', event: { type: 'tool/call', seq: 5, time: 1110, data: { turn: 2, step: 1, callId: 'c1', name: 'cancel_work', arguments: { target: 'b2' } } } },
      { type: 'event', event: { type: 'tool/result', seq: 6, time: 1120, data: { turn: 2, step: 1, message: { source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'Cancelled' }], isError: false } } } },
      { type: 'event', event: { type: 'tool/call', seq: 7, time: 1130, data: { turn: 2, step: 1, callId: 'c2', name: 'delegate_work', arguments: { to: 'b2' } } } },
      { type: 'event', event: { type: 'tool/result', seq: 8, time: 1140, data: { turn: 2, step: 1, message: { source: { kind: 'tool', callId: 'c2' }, content: [{ type: 'text', text: 'Delegated' }], isError: false } } } },
      { type: 'event', event: { type: 'turn/end', seq: 9, time: 1150, data: { turn: 2, reason: { kind: 'done' } } } },
      // Assistant reply + workspace/changes in turn 3
      { type: 'event', event: { type: 'turn/start', seq: 10, time: 2000, data: { turn: 3 } } },
      { type: 'event', event: { type: 'assistant/message', seq: 10.5, time: 2010, data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'Patched both files.' }] } } } },
      { type: 'event', event: { type: 'workspace/changes', seq: 11, time: 2020, data: { turn: 3 } } },
      { type: 'event', event: { type: 'turn/end', seq: 12, time: 2030, data: { turn: 3, reason: { kind: 'done' } } } },
      // 2 consecutive identical turn failures in turns 4 & 5
      { type: 'event', event: { type: 'turn/start', seq: 13, time: 3000, data: { turn: 4 } } },
      { type: 'event', event: { type: 'turn/end', seq: 14, time: 3010, data: { turn: 4, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_SIGNIN', message: 'sign in' } } } } },
      { type: 'event', event: { type: 'turn/start', seq: 15, time: 3100, data: { turn: 5 } } },
      { type: 'event', event: { type: 'turn/end', seq: 16, time: 3110, data: { turn: 5, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_SIGNIN', message: 'sign in' } } } } },
    ],
  }

  const { log } = applyFrame(emptyLog(), snapshot)
  const roster = {
    bots: [
      { id: 'b1', name: 'Lead', color: 'blue', sessionId: 's1' },
      { id: 'b2', name: 'Coder', color: 'green', sessionId: 's2' },
    ],
    rooms: [],
    byId: {
      b1: { id: 'b1', name: 'Lead', color: 'blue', sessionId: 's1' },
      s1: { id: 'b1', name: 'Lead', color: 'blue', sessionId: 's1' },
      b2: { id: 'b2', name: 'Coder', color: 'green', sessionId: 's2' },
    },
    roomsById: {},
    exchangeTurns: {},
    prefs: {},
  }
  const inst = mount(SessionTranscript, {
    log,
    sessionId: 's1',
    bot: roster.byId.b1,
    roster,
    actions: { openChanges: () => {}, openExchange: () => {} },
  })
  try {
    inst.render()
    await tick()
    const tree = inst.render()

    // 1. Consecutive events collapsed into 1 EventGroup capsule
    const toggle = all(tree, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
    assert.ok(toggle, 'consecutive events must collapse into an EventGroup pill')
    assert.equal(toggle.props['aria-expanded'], false)
    assert.match(textOf(toggle), /3 activity updates/)
    // Click expands all 3 events
    toggle.props.onClick()
    const expandedTree = inst.render()
    const groupList = all(expandedTree, n => n.props?.className === 'bt-event-group-list')[0]
    assert.ok(groupList, 'clicking EventGroup pill must expand nested events')
    assert.equal(all(groupList, n => n.props?.className === 'bt-event').length, 3)

    // 2. Assistant bubble keeps its exact time on the visible bubble and empty
    // hover strip (preserving the toolbar corridor); the attached changes group
    // carries the exact time as a title without adding another strip.
    const bubbles = all(expandedTree, n => n.type === 'bubbles')[0]
    assert.equal(typeof bubbles.props.time, 'number', 'assistant bubble keeps the hover bridge strip when followed by same-turn changes')
    assert.equal(typeof bubbles.props.tooltipTime, 'number', 'assistant bubble keeps hover time on the visible bubble')
    const bubbleEl = all(bubbles, n => n.props?.className === 'bt-bubble')[0]
    assert.equal(typeof bubbleEl.props.title, 'string', 'visible bubble carries the exact-time hover title')
    const stripEl = all(bubbles, n => n.props?.className === 'bt-utime')[0]
    assert.equal(stripEl.props.children.length, 0, 'hover strip stays empty with no visible per-message clock')
    assert.equal(textOf(stripEl), '', 'hover strip carries no visible clock text')
    const changesGroup = all(expandedTree, n => n.props?.className === 'dsb-changes-group')[0]
    assert.ok(changesGroup, 'changes row renders inside .dsb-changes-group')
    assert.equal(all(changesGroup, n => n.type === 'button' && n.props?.['data-bt-changes'] === '').length, 1)
    assert.equal(typeof changesGroup.props.title, 'string', 'changes row keeps exact time as hover title')
    assert.equal(all(changesGroup, n => n.props?.className === 'bt-utime').length, 0, 'changes row renders no trailing empty clock strip')

    // 3. Consecutive identical LOCAL_AGENT_SIGNIN errors merge into 1 .bt-fail with ×2 badge + .bt-sr text
    const fails = all(expandedTree, n => n.props?.className === 'bt-fail')
    assert.equal(fails.length, 1, 'consecutive identical errors must collapse into one card')
    const badge = all(fails[0], n => n.props?.className === 'bt-fail-count')[0]
    assert.ok(badge, 'collapsed failure card must show repeat count badge')
    assert.equal(badge.props['aria-label'], undefined, 'generic span must not carry aria-label')
    assert.equal(textOf(all(badge, n => n.type === 'span' && n.props?.['aria-hidden'] === true)[0]), '×2')
    assert.equal(textOf(all(badge, n => n.type === 'span' && n.props?.className === 'bt-sr')[0]), 'Repeated 2 times')
  } finally {
    inst.unmount()
    sandbox.__testCall = async () => ({})
  }
})

test('compactSessionRows respects unread boundaries (including bridged retry/continue), 30m gaps, and distinct error messages', () => {
  const GAP = 30 * 60 * 1000
  const errA = { code: 'LOCAL_AGENT_SIGNIN', message: 'sign in' }
  const errB = { code: 'RATE_LIMIT', status: 429, message: 'slow down' }
  const rows = [
    { kind: 'event', key: 'ev:1', eventKind: 'reply', botId: 'b2', time: 1000, turn: 1 },
    { kind: 'event', key: 'ev:2', eventKind: 'note', botId: 'b2', time: 1200, turn: 2 },
    { kind: 'event', key: 'ev:3', eventKind: 'update', time: 1400, turn: 3 },
    { kind: 'turn-error', key: 'err:1', seq: 10, time: 2000, turn: 4, error: errA },
    { kind: 'turn-tail', key: 'tail:4', turn: 4, time: null },
    { kind: 'event', key: 'ev:retry', eventKind: 'continue', time: 2100, turn: 5 },
    { kind: 'turn-error', key: 'err:2', seq: 12, time: 2200, turn: 5, error: errA },
    { kind: 'turn-tail', key: 'tail:5', turn: 5, time: null },
    { kind: 'turn-error', key: 'err:3', seq: 14, time: 2400, turn: 6, error: errB },
  ]
  const out = compactSessionRows(rows, { classic: false, roster: { byId: {}, bots: [], rooms: [] }, sessionId: 's1', firstUnreadKey: 'ev:3' })
  assert.equal(out[0].kind, 'event-group')
  assert.equal(out[0].items.length, 2)
  assert.equal(out[1].key, 'ev:3')
  const errors = out.filter(r => r.kind === 'turn-error')
  assert.equal(errors.length, 2)
  assert.equal(errors[0].key, 'err:2')
  assert.equal(errors[0].repeatCount, 2)
  assert.equal('firstTime' in errors[0], false, 'unused firstTime field must not be emitted')
  assert.equal(errors[1].key, 'err:3')
  assert.equal(errors[1].repeatCount, undefined)

  // P1-3a: firstUnreadKey on a bridged continue/retry event must break failure merge so NewDivider is never swallowed.
  const bridgedUnread = compactSessionRows([
    { kind: 'turn-error', key: 'err:1', seq: 1, time: 1000, turn: 1, error: errA },
    { kind: 'event', key: 'ev:retry', eventKind: 'retry', time: 1100, turn: 2 },
    { kind: 'turn-error', key: 'err:2', seq: 2, time: 1200, turn: 2, error: errA },
  ], { firstUnreadKey: 'ev:retry' })
  assert.equal(bridgedUnread.length, 3, 'must split before unread retry event instead of dropping it')
  assert.equal(bridgedUnread[1].key, 'ev:retry')
  assert.equal(bridgedUnread[0].repeatCount, undefined)
  assert.equal(bridgedUnread[2].repeatCount, undefined)

  // P1-3b: firstUnreadKey on the second identical failure splits read/unread and marks the unread group with unreadHere.
  const splitUnreadErr = compactSessionRows([
    { kind: 'turn-error', key: 'err:1', seq: 1, time: 1000, turn: 1, error: errA },
    { kind: 'turn-tail', key: 'tail:1', turn: 1, time: null },
    { kind: 'turn-error', key: 'err:2', seq: 2, time: 2000, turn: 2, error: errA },
    { kind: 'turn-error', key: 'err:3', seq: 3, time: 2100, turn: 3, error: errA },
  ], { firstUnreadKey: 'err:2' })
  const splitErrs = splitUnreadErr.filter(r => r.kind === 'turn-error')
  assert.equal(splitErrs.length, 2)
  assert.equal(splitErrs[0].key, 'err:1')
  assert.equal(splitErrs[0].repeatCount, undefined)
  assert.equal(splitErrs[1].key, 'err:3')
  assert.equal(splitErrs[1].repeatCount, 2)
  assert.equal(splitErrs[1].unreadHere, true, 'merged unread failure run must preserve unreadHere for NewDivider')

  // P1-1: >= 30m gap splits both failures (even across retry) and events.
  const gapOut = compactSessionRows([
    { kind: 'turn-error', key: 'err:1', seq: 1, time: 0, turn: 1, error: errA },
    { kind: 'event', key: 'ev:c', eventKind: 'continue', time: 1000, turn: 2 },
    { kind: 'turn-error', key: 'err:2', seq: 2, time: GAP, turn: 2, error: errA },
    { kind: 'event', key: 'ev:a', eventKind: 'update', time: GAP + 1000, turn: 3 },
    { kind: 'event', key: 'ev:b', eventKind: 'update', time: GAP + 1000 + GAP, turn: 4 },
  ])
  assert.equal(gapOut.filter(r => r.kind === 'turn-error').length, 2)
  assert.equal(gapOut.filter(r => r.kind === 'event-group').length, 0)

  // P1-2: AUTH 403 content audit vs API key rejection and host-corrected failures never merge.
  const authOut = compactSessionRows([
    { kind: 'turn-error', key: 'err:1', seq: 1, time: 1000, turn: 1, error: { code: 'AUTH', status: 403, message: 'content audit blocked' } },
    { kind: 'turn-error', key: 'err:2', seq: 2, time: 1200, turn: 2, error: { code: 'AUTH', status: 403, message: 'invalid api key' } },
  ])
  assert.equal(authOut.length, 2)

  const hostCorrectedOut = compactSessionRows([
    { kind: 'turn-error', key: 'err:1', seq: 1, time: 1000, turn: 1, error: { code: 'AUTH', status: 403, message: '' } },
    { kind: 'turn-error', key: 'err:2', seq: 2, time: 1200, turn: 2, error: { code: 'AUTH', status: 403, message: '' } },
  ], {
    sessionId: 's1',
    roster: { byId: { s1: { id: 'b1', failures: { s1: { turn: 2, code: 'CONTENT_POLICY', status: 403 } } } } },
  })
  assert.equal(hostCorrectedOut.length, 2, 'host-corrected error identity must separate from earlier raw AUTH failure')
})

test('SessionTranscript uses event-group endTime for subsequent time-separator gaps and renders NewDivider on unread retry', () => {
  const MIN = 60 * 1000
  const base = Date.UTC(2026, 5, 1, 10, 0, 0)
  const snapshot = {
    type: 'snapshot',
    header: { id: 's-end', cwd: '/repo' },
    cursor: 20,
    hasMore: false,
    records: [
      // Long event-group spanning 25 minutes: t+0m, t+12m, t+25m
      { type: 'event', event: { type: 'turn/start', seq: 1, time: base, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: base, data: { turn: 1, source: { kind: 'bot', role: 'update' }, content: [] } } },
      { type: 'event', event: { type: 'turn/end', seq: 3, time: base + 10, data: { turn: 1, reason: { kind: 'done' } } } },
      { type: 'event', event: { type: 'turn/start', seq: 4, time: base + 12 * MIN, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: 5, time: base + 12 * MIN, data: { turn: 2, source: { kind: 'bot', role: 'update' }, content: [] } } },
      { type: 'event', event: { type: 'turn/end', seq: 6, time: base + 12 * MIN + 10, data: { turn: 2, reason: { kind: 'done' } } } },
      { type: 'event', event: { type: 'turn/start', seq: 7, time: base + 25 * MIN, data: { turn: 3 } } },
      { type: 'event', event: { type: 'user/message', seq: 8, time: base + 25 * MIN, data: { turn: 3, source: { kind: 'bot', role: 'update' }, content: [] } } },
      { type: 'event', event: { type: 'turn/end', seq: 9, time: base + 25 * MIN + 10, data: { turn: 3, reason: { kind: 'done' } } } },
      // Next reply at t+35m (10m after group endTime, 35m after group start): must NOT draw a second time separator!
      { type: 'event', event: { type: 'turn/start', seq: 10, time: base + 35 * MIN, data: { turn: 4 } } },
      { type: 'event', event: { type: 'assistant/message', seq: 11, time: base + 35 * MIN, data: { turn: 4, step: 1, message: { content: [{ type: 'text', text: 'Within 10m of group end.' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 12, time: base + 35 * MIN + 10, data: { turn: 4, reason: { kind: 'done' } } } },
      // Read failure + unread retry + unread identical failure: NewDivider must appear!
      { type: 'event', event: { type: 'turn/start', seq: 13, time: base + 40 * MIN, data: { turn: 5 } } },
      { type: 'event', event: { type: 'turn/end', seq: 14, time: base + 40 * MIN, data: { turn: 5, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } } } } },
      { type: 'event', event: { type: 'turn/start', seq: 15, time: base + 42 * MIN, data: { turn: 6 } } },
      { type: 'event', event: { type: 'user/message', seq: 16, time: base + 42 * MIN, data: { turn: 6, source: { kind: 'bot', role: 'continue' }, content: [] } } },
      { type: 'event', event: { type: 'turn/end', seq: 17, time: base + 43 * MIN, data: { turn: 6, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const roster = {
    bots: [{ id: 'b1', name: 'Lead', color: 'blue', sessionId: 's-end' }],
    rooms: [],
    byId: { b1: { id: 'b1', name: 'Lead', color: 'blue', sessionId: 's-end' }, 's-end': { id: 'b1', name: 'Lead', color: 'blue', sessionId: 's-end' } },
    roomsById: {},
    exchangeTurns: {},
    prefs: {},
  }
  const visit = { seen: base + 41 * MIN, entered: base + 50 * MIN }
  const inst = mount(SessionTranscript, {
    log,
    sessionId: 's-end',
    bot: roster.byId.b1,
    roster,
    useUi: sel => sel({ visits: { 's-end': visit } }),
    actions: { openChanges: () => {}, openExchange: () => {} },
  })
  try {
    const tree = inst.render()
    const seps = all(tree, n => n.props?.className === 'bt-time-sep')
    assert.equal(seps.length, 1, 'only opening time separator should render when reply is 10m after event-group endTime')
    const newDivs = all(tree, n => n.props?.className === 'bt-new-sep')
    assert.equal(newDivs.length, 1, 'NewDivider must render when unread watermark lands on continue/retry between identical failures')
    const fails = all(tree, n => n.props?.className === 'bt-fail')
    assert.equal(fails.length, 2, 'read and unread identical failures across unread continue must remain separate')
  } finally {
    inst.unmount()
  }
})

test('app.css isolates ::details-content inside @supports and preserves borderless Classic tool rows and single diag divider', () => {
  const css = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const detailsLines = css.split('\n').filter(line => line.includes('::details-content'))
  assert.ok(detailsLines.length >= 3, 'expected @supports rules for ::details-content transitions and motion disables')
  for (const line of detailsLines) {
    assert.match(line, /^@supports selector\(::details-content\)\{/, `::details-content must not be mixed into legacy selector lists: ${line}`)
  }
  assert.match(css, /\.dsb-classic-chat \.dsb-tool\[data-open\]:not\(\[data-error\]\),\.dsb-classic-chat \.dsb-tool\[data-error\]\{box-shadow:none\}/)
  assert.match(css, /\.dsb-diag-body\{display:flex;flex-direction:column;min-width:0\}/)
})
