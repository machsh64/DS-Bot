import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const fixture = JSON.parse(readFileSync(
  new URL('../../ds-bot/test/fixtures/recorded/dsh-follow-0.2.2-rc.1.json', import.meta.url),
  'utf8',
))

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))
const stubs = {
  'cells.js': `
    export const Bubbles = ({ texts, streaming, msgKey, legacyMsgKeys, sessionId, turn, messageId }) => ({ type: 'bubbles', props: {
      texts, streaming, msgKey, legacyMsgKeys, children: texts,
      'data-bt-message-session': sessionId, 'data-bt-message-turn': turn, 'data-bt-message-role': 'response', 'data-bt-message-id': messageId,
    } })
    export const ThinkingRow = ({ text, live, at, ms, viewKey }) => ({ type: 'thinking', props: { text, live, at, ms, viewKey, children: [text] } })
    export const AgentActivityRow = ({ items, live, viewKey }) => ({ type: 'agent-activity', props: { items, live, viewKey, children: items ?? [] } })
    export const EarlierParts = ({ sessionId }) => ({ type: 'earlier-parts', props: { sessionId, children: ['earlier-parts:' + sessionId] } })
    export const PartLine = ({ time }) => ({ type: 'part-line', props: { time, children: [] } })
    export const ReadAloudButton = () => null
    export const NewDivider = () => ({ type: 'new-divider', props: { className: 'bt-new-sep', children: [] } })
    export const unseenSince = (visit, time) => typeof visit?.seen === 'number' && Number.isFinite(time) && time > visit.seen && time <= visit.entered
    export const ChatRows = (props) => ({ type: 'chat-rows', props: { ...props, children: [] } })
    export const Shimmer = ({ children }) => ({ type: 'shimmer', props: { children: [children] } })
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const isBotTool = name => ['show_view', 'ask_user', 'request_secret', 'message_bot', 'cua', 'computer_handoff'].includes(name)
    export const ToolCell = ({ node, sessionId, useHeldCards, actions }) => {
      const root = node?.data?.root
      const heldCards = useHeldCards?.(state => state?.[sessionId])
      const calls = []
      const seen = new Set()
      const visit = (c) => {
        if (!c || seen.has(c)) return
        seen.add(c)
        calls.push(c)
        for (const child of c.subCalls ?? []) visit(child)
      }
      visit(root)
      const running = root?.kind === 'tool-result' ? undefined : calls.findLast(c => c.kind !== 'tool-result')
      if (running && typeof actions?.noteLive === 'function') {
        actions.noteLive(sessionId, 'tool:' + (root?.callId ?? node?.key), { label: running.name || running.call?.name || 'tool' })
      }
      const drawn = calls.filter(c => isBotTool(c.name || c.call?.name))
      if (drawn.length === 0) return { type: 'span', props: { hidden: true, 'data-bt-empty': true, children: [] } }
      return {
        type: 'fragment',
        props: {
          children: drawn.map((call) => {
            const name = call.name || call.call?.name
            if (name === 'show_view') {
              return {
                type: 'widget-cell',
                props: { callId: call.callId, title: call.args?.text?.('title'), done: call.kind === 'tool-result', isError: call.isError === true, heldCards, children: ['widget:' + (call.args?.text?.('title') ?? call.callId)] },
              }
            }
            return { type: 'bot-tool-cell', props: { toolName: name, callId: call.callId, sessionId, heldCards, children: ['bot-tool:' + name] } }
          }),
        },
      }
    }
  `,
  'widget-cell.js': `
    export const WidgetCell = ({ callId, args, done, isError, heldCards }) => ({
      type: 'widget-cell',
      props: { callId, title: args?.text?.('title'), done, isError, heldCards, children: ['widget:' + (args?.text?.('title') ?? callId)] },
    })
    export const ViewTail = ({ ctx }) => ({ type: 'widget-dock', props: { sessionId: ctx?.sessionId, hasHeldHook: typeof ctx?.use?.heldCards === 'function', children: [] } })
    export const AnsweredReply = ({ node }) => ({
      type: 'answered-reply',
      props: { data: node?.data, children: ['answered:' + (node?.data?.questions?.[0]?.question ?? node?.data?.views?.[0]?.title ?? 'ok')] },
    })
    export const ViewCard = () => null
  `,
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

// Bundle all DM session modules together so we test the real client code (including real
// `session-log.js`, `@deepseek-ai/dsh-llm/assistant-stream`, and `@deepseek-ai/dsh-util-values`).
const entryCode = `
  export { applyFrame, addPage, emptyLog, transcriptOf, writingBlocks } from '../ds-bot/src/client/session-log.js'
  export { openSessionFollow } from './ui/src/api.js'
  export { createSlotRegistry, SlotErrorBoundary, TOOL_VIEW_SLOT, CHAT_NODE_SLOT } from './ui/src/slots.js'
  export { buildSessionRowParts, buildSessionRows, extractTurnFacts, isBareHandoffTurn, makeToolArgs, resolvePendingInboxUsers, splitReasoning, streamReasoningMs } from './ui/src/session-transcript.js'
  export { ToolCallCard, argSummary, clipLongText, formatArgs, formatResult } from './ui/src/tool-card.js'
  export { SessionTranscript, advanceReplyWatermark, captureViewportAnchor, computeAnchorDrift, computeVirtualListTop, findLeadingPartStartIndex, findOffsetEndIndex, reasoningStartFrom, useSessionFollow } from './ui/src/session-chat.js'
  export { Chat } from './ui/src/chat.js'
  export { createTeam } from './ui/src/team.js'
`
const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true, format: 'cjs', platform: 'browser',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))], write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'session-chat-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'session-chat-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'session-chat-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'session-chat-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

// Lightweight React stand-in supporting per-component-path hook slots (like Fiber),
// class error boundaries, React.memo objects, and subscriptions.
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
  style: {}, scrollHeight: 400, scrollTop: 0, clientHeight: 400, selectionStart: 0, selectionEnd: 0,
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
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => slot(() => ({ id: 'id' })).id,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createContext: value => ({ _default: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._default,
}

function createFetchControl() {
  let impl = null
  const calls = []
  const streams = []
  const encoder = new TextEncoder()
  const reset = () => {
    for (const s of streams) s.close()
    streams.length = 0
    calls.length = 0
    impl = null
  }
  const fetch = async (url, opts = {}) => {
    calls.push({ url, opts })
    if (impl) return impl(url, opts)
    const queue = []
    let waiter = null
    let closed = false
    let cancelled = false
    const finish = () => {
      if (closed) return
      closed = true
      if (waiter) { const w = waiter; waiter = null; w({ value: undefined, done: true }) }
    }
    opts.signal?.addEventListener?.('abort', finish)
    const entry = {
      url,
      aborted: () => Boolean(opts.signal?.aborted),
      cancelled: () => cancelled,
      pushRaw(raw) {
        if (closed) return
        const chunk = encoder.encode(raw)
        if (waiter) { const w = waiter; waiter = null; w({ value: chunk, done: false }) }
        else queue.push(chunk)
      },
      push(event, data) { this.pushRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) },
      close: finish,
    }
    streams.push(entry)
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: () => {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (closed) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => { waiter = resolve })
          },
          cancel: () => { cancelled = true; finish(); return Promise.resolve() },
        }),
      },
    }
  }
  return {
    fetch, calls, streams, reset,
    setImpl: (fn) => { impl = fn },
    latest: () => streams.at(-1),
  }
}

const fetchCtrl = createFetchControl()
const recordedTimers = []
const portalTargets = []
const module = { exports: {} }
const sandbox = {
  module, exports: module.exports,
  __testCall: async () => ({ records: [], hasMore: false }),
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node, target) => { portalTargets.push(target); return node } }
    throw new Error(`no platform module ${name}`)
  },
  AbortController, TextDecoder, URLSearchParams,
  console: { error() {}, warn() {}, log() {} },
  window: { addEventListener() {}, removeEventListener() {}, innerHeight: 800 },
  document: { querySelector: () => null, body: { toggleAttribute() {}, removeAttribute() {} }, activeElement: null, addEventListener() {}, removeEventListener() {}, documentElement: { addEventListener() {}, removeEventListener() {} } },
  navigator: { language: 'en' },
  setTimeout: (fn, ms, ...args) => { recordedTimers.push(ms); return setTimeout(fn, ms, ...args) },
  clearTimeout,
  requestAnimationFrame: fn => setImmediate(() => fn(0)), cancelAnimationFrame: id => clearImmediate(id), performance: { now: () => 0 },
  fetch: (...args) => fetchCtrl.fetch(...args),
}
runInNewContext(outputFiles[0].text, sandbox)
const {
  applyFrame, addPage, emptyLog,
  openSessionFollow,
  createSlotRegistry, TOOL_VIEW_SLOT,
  buildSessionRowParts, buildSessionRows, extractTurnFacts, isBareHandoffTurn, makeToolArgs, resolvePendingInboxUsers, argSummary, clipLongText, ToolCallCard,
  SessionTranscript, advanceReplyWatermark, captureViewportAnchor, computeAnchorDrift, computeVirtualListTop, findLeadingPartStartIndex, findOffsetEndIndex, reasoningStartFrom, useSessionFollow, Chat, createTeam,
} = module.exports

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
        const inst = cell.inst
        if (typeof fn.getDerivedStateFromProps === 'function') {
          const patch = fn.getDerivedStateFromProps(node.props, inst.state)
          if (patch) inst.state = { ...inst.state, ...patch }
        }
        inst.props = node.props
        try {
          return expand(inst.render(), id)
        } catch (error) {
          if (typeof fn.getDerivedStateFromError === 'function') {
            inst.state = { ...inst.state, ...fn.getDerivedStateFromError(error) }
            inst.componentDidCatch?.(error)
            return expand(inst.render(), id)
          }
          throw error
        }
      }
      return expand(fn(node.props), id)
    } finally {
      current.fiber = prev
    }
  }
  return { ...node, props: { ...node.props, children: node.props.children.map((child, idx) => expand(child, `${path}.${idx}`)) } }
}

const mount = (Component, props) => {
  const instance = {
    fibers: new Map(), fiber: null, effects: [], props,
    render(next = instance.props) {
      instance.props = next
      current = instance
      const out = expand(react.createElement(Component, next), 'root')
      current = undefined
      instance.tree = out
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
  return [...(check(node) ? [node] : []), ...all(node.props?.children, check)]
}
const textOf = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return ''
  return textOf(node.props?.children)
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const plain = value => JSON.parse(JSON.stringify(value))

test('real recorded DSH 0.2.2-rc.1 replay projects user, thinking, streaming, flicker-free tool lifecycle, and replies cleanly', () => {
  let log = emptyLog()
  const snapshots = {}
  for (let i = 0; i < fixture.live.length; i += 1) {
    const entry = fixture.live[i]
    assert.equal(entry.event, 'frame')
    const res = applyFrame(log, entry.data)
    assert.equal(res.reopen, false, `frame ${i} should not gap-reopen`)
    log = res.log
    if (i === 16 || i === 19 || i === 23 || i === 36 || i === 40 || i === 41 || i === 42 || i === 43 || i === 56) {
      snapshots[i] = buildSessionRows(log, { sessionId: 'session-main' })
    }
  }

  // Frame 16: streaming reasoning live, no text yet, all 4 DSH system injections filtered out.
  assert.deepEqual(plain(snapshots[16].map(r => r.kind)), ['user', 'assistant'])
  assert.equal(snapshots[16][0].text, '想想下一步')
  assert.equal(snapshots[16][1].streaming, true)
  assert.equal(snapshots[16][1].thinkingLive, true)
  assert.match(snapshots[16][1].reasoning, /目标、约束、下一步/)
  assert.deepEqual(plain(snapshots[16][1].texts), [])

  // Frame 19: streaming reply text arrived -> thinkingLive switches off.
  assert.equal(snapshots[19][1].streaming, true)
  assert.equal(snapshots[19][1].thinkingLive, false)
  assert.match(snapshots[19][1].texts[0], /建议分三步走/)

  // Frame 23: committed assistant/message replaces live stream without duplication.
  assert.deepEqual(plain(snapshots[23].map(r => r.kind)), ['user', 'assistant'])
  assert.equal(snapshots[23][1].streaming, false)
  assert.equal(typeof snapshots[23][1].reasoningMs, 'number')
  assert.match(snapshots[23][1].reasoning, /目标、约束、下一步/)
  assert.match(snapshots[23][1].texts[0], /建议分三步走/)

  // Frames 36 -> 40 -> 41 -> 42 -> 43: tool call stays mounted under `call:call-2-0`
  // across the committed `assistant/message` (frame 40) and stream end (frame 41) gap
  // with zero unmount flicker before `tool/call` (frame 42) and `tool/result` (frame 43).
  for (const frameIndex of [36, 40, 41]) {
    const tools = snapshots[frameIndex].filter(r => r.kind === 'tool')
    assert.equal(tools.length, 1, `frame ${frameIndex} must keep tool card mounted`)
    assert.equal(tools[0].key, 'call:call-2-0')
    assert.equal(tools[0].toolName, 'list_bots')
    assert.equal(tools[0].phase, 'preparing')
  }

  const startTools = snapshots[42].filter(r => r.kind === 'tool')
  assert.equal(startTools.length, 1)
  assert.equal(startTools[0].key, 'call:call-2-0')
  assert.equal(startTools[0].phase, 'start')

  const doneTools = snapshots[43].filter(r => r.kind === 'tool')
  assert.equal(doneTools.length, 1)
  assert.equal(doneTools[0].key, 'call:call-2-0')
  assert.equal(doneTools[0].phase, 'result')
  assert.equal(doneTools[0].block.kind, 'tool-result')
  assert.equal(doneTools[0].block.call?.name, 'list_bots')
  assert.equal(doneTools[0].block.callTime, 1795239010695)
  assert.equal(doneTools[0].block.isError, false)
  assert.match(doneTools[0].block.content[0].text, /Chief/)

  // Frame 56: complete two-turn transcript with zero system injections or duplicates (including turn-tail anchors).
  assert.deepEqual(plain(snapshots[56].map(r => r.kind)), ['user', 'assistant', 'turn-tail', 'user', 'tool', 'assistant', 'turn-tail'])
  assert.equal(snapshots[56][3].text, '看看团队')
  assert.match(snapshots[56][5].texts[0], /Chief/)

  // Reconnect + page pagination merges seqs 10..16 without leaking system prompts.
  let reconnected = emptyLog()
  for (const entry of fixture.reconnect) reconnected = applyFrame(reconnected, entry.data).log
  const beforeRows = buildSessionRows(reconnected)
  const paged = addPage(reconnected, fixture.page)
  const afterRows = buildSessionRows(paged)
  assert.equal(paged.events[0].seq, 10)
  assert.equal(paged.hasMore, true)
  assert.deepEqual(plain(afterRows.map(r => r.key)), plain(beforeRows.map(r => r.key)))
})

test('buildSessionRows obeys real DSH PTC contract, settles interrupted calls, and projects compaction + card answers', () => {
  const answerPayload = JSON.stringify({
    kind: 'answer_to_pending_question',
    tool: 'ask_user',
    callId: 'ask-1',
    questions: [{ id: 'q1', question: 'Pick one?', options: [{ label: 'Alpha' }], multiSelect: false }],
    answers: [{ id: 'q1', selected: ['Alpha'] }],
  })
  const snapshot = {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 20,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'compaction/summary', seq: 0, time: 1000, data: { compactionId: 'c1', summary: [{ type: 'text', text: 'Earlier summary' }], shadowedSeqs: [1, 2, 3, 4], shadowedTokenCount: 1200 } } },
      { type: 'event', event: { type: 'user/message', seq: 1, time: 1000, surfaceOp: 'replace', data: { source: { kind: 'compact-checkpoint', compactionId: 'c1' }, content: [{ type: 'text', text: 'Earlier summary' }] } } },
      // Turn 2 is hidden (Bot-to-Bot exchange turn).
      { type: 'event', event: { type: 'turn/start', seq: 2, time: 2000, data: { turn: 2 } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 2001, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'internal reply' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: 2002, data: { turn: 2, reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } } } },
      // Turn 3: real DSH PTC contract (`tool/call` root + `tool/ptc-dispatch-start` & `tool/ptc-dispatch`
      // keyed by `subCallId`), plus truncated-start `tool/ptc-dispatch`, orphan `tool/result`,
      // an interrupted in-flight `tool/call`, and an undispatched `preparing` tool call.
      { type: 'event', event: { type: 'turn/start', seq: 5, time: 3000, data: { turn: 3 } } },
      { type: 'event', event: { type: 'step/start', seq: 6, time: 3001, data: { turn: 3, step: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 7, time: 3002, data: { source: { kind: 'user-question-reply', callId: 'ask-1', outcome: 'answered' }, content: [{ type: 'text', text: answerPayload }] } } },
      { type: 'event', event: { type: 'tool/result', seq: 8, time: 3005, data: { turn: 3, step: 1, meta: { lines: 2 }, message: { source: { kind: 'tool', callId: 'orphan-1' }, toolCallId: 'orphan-1', content: [{ type: 'text', text: 'stale output' }], isError: true, error: { code: 'TIMEOUT' } } } } },
      { type: 'event', event: { type: 'tool/call', seq: 9, time: 3010, data: { turn: 3, step: 1, callId: 'root-1', name: 'run_code', arguments: '{"code":"list()"}' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', seq: 10, time: 3011, data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId: 'root-1:ptc:0', name: 'read_file', arguments: { path: 'a.txt' } } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 11, time: 3012, data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId: 'root-1:ptc:0', name: 'read_file', arguments: { path: 'a.txt' }, content: [{ type: 'text', text: 'hello' }], isError: false, meta: { bytes: 5 } } } },
      // Truncated-start PTC dispatch still attaches to parent with name & arguments preserved.
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 12, time: 3013, data: { rootCallId: 'root-1', parentCallId: 'root-1', subCallId: 'root-1:ptc:1', name: 'grep', arguments: { pattern: 'foo' }, content: [{ type: 'text', text: 'match' }], isError: false, meta: { count: 1 } } } },
      { type: 'event', event: { type: 'tool/result', seq: 13, time: 3020, data: { turn: 3, step: 1, meta: { exitCode: 0 }, message: { source: { kind: 'tool', callId: 'root-1' }, toolCallId: 'root-1', content: [{ type: 'text', text: 'done' }], isError: false } } } },
      // Open tool/call + undispatched preparing call when turn is interrupted.
      { type: 'event', event: { type: 'assistant/message', seq: 14, time: 3021, data: { turn: 3, step: 1, message: { content: [{ type: 'tool-call', id: 'never-ran', name: 'bash', arguments: '{"cmd":"sleep 9"}' }] } } } },
      { type: 'event', event: { type: 'tool/call', seq: 15, time: 3022, data: { turn: 3, step: 1, callId: 'stuck-1', name: 'bash', arguments: '{"cmd":"tail"}' } } },
      { type: 'event', event: { type: 'turn/end', seq: 16, time: 3025, data: { turn: 3, reason: { kind: 'interrupted' } } } },
      // Turn 4: signed-out hook abort.
      { type: 'event', event: { type: 'turn/start', seq: 17, time: 4000, data: { turn: 4 } } },
      { type: 'event', event: { type: 'turn/end', seq: 18, time: 4005, data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'deepseek-account/signed-out' } } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const rows = buildSessionRows(log, { roster: { exchangeTurns: { s1: [2] } }, sessionId: 's1' })

  // Undispatched `never-ran` preparing call was removed on turn/end; `stuck-1` settled as Interrupted.
  assert.deepEqual(plain(rows.map(r => r.kind)), ['compaction', 'answer', 'tool', 'tool', 'tool', 'turn-error', 'turn-tail', 'turn-error', 'turn-tail'])
  assert.equal(rows[0].shadowedItemCount, 4)
  assert.equal(rows[0].summary, 'Earlier summary')
  assert.equal(rows[1].data.questions[0].question, 'Pick one?')

  // Orphan tool result keeps call: null, meta, and error flag.
  assert.equal(rows[2].callId, 'orphan-1')
  assert.equal(rows[2].block.call, null)
  assert.equal(rows[2].block.isError, true)
  assert.deepEqual(plain(rows[2].block.meta), { lines: 2 })

  // Root PTC call holds pure ToolCallBlock[] directly in `block.subCalls` (both normal and truncated-start).
  const root = rows[3]
  assert.equal(root.callId, 'root-1')
  assert.equal(root.phase, 'result')
  assert.deepEqual(plain(root.block.meta), { exitCode: 0 })
  assert.equal(root.block.subCalls.length, 2)
  assert.equal(root.block.subCalls[0].kind, 'tool-result')
  assert.equal(root.block.subCalls[0].callId, 'root-1:ptc:0')
  assert.equal(root.block.subCalls[0].name, 'read_file')
  assert.equal(root.block.subCalls[0].callTime, 3011)
  assert.equal(root.block.subCalls[0].args.text('path'), 'a.txt')
  assert.deepEqual(plain(root.block.subCalls[0].meta), { bytes: 5 })
  assert.equal(root.block.subCalls[1].callId, 'root-1:ptc:1')
  assert.equal(root.block.subCalls[1].name, 'grep')
  assert.equal(root.block.subCalls[1].callTime, null)
  assert.equal(root.block.subCalls[1].args.text('pattern'), 'foo')
  assert.deepEqual(plain(root.block.subCalls[1].meta), { count: 1 })

  // Interrupted open `tool/call` settled to error instead of remaining Running forever.
  assert.equal(rows[4].callId, 'stuck-1')
  assert.equal(rows[4].phase, 'result')
  assert.equal(rows[4].block.isError, true)
  assert.equal(rows[4].block.error.code, 'interrupted')

  assert.equal(rows[5].error.code, 'INTERRUPTED')
  assert.equal(rows[7].error.code, 'ACCOUNT_SIGNED_OUT')
})

test('slots support React.memo, orphan tools skip unkeyed slots, streaming PartialArguments summarizes incomplete JSON, and errors isolate with Retry', () => {
  // Streaming partial JSON still produces a summary via real PartialArguments.
  const partialArgs = makeToolArgs('{"command":"git status --sh', { sealed: false })
  assert.equal(argSummary(partialArgs), 'git status --sh')

  // Long result folding (>12 lines).
  const manyLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n')
  const clipped = clipLongText(manyLines)
  assert.equal(clipped.folded, true)
  assert.equal(clipped.lines, 20)
  assert.match(clipped.shown, /line-12\n…$/)

  const registry = createSlotRegistry()
  const received = []
  let shouldThrow = false
  // Register an unkeyed slot AND a React.memo keyed slot.
  registry.register({ name: TOOL_VIEW_SLOT }, () => react.createElement('div', null, 'UNKEYED_SHOULD_NOT_HIT_ORPHAN'))
  const MemoListView = react.memo((props) => {
    if (shouldThrow) throw new Error('plugin boom')
    const disc = props.useDisclosure()
    received.push({ callId: props.callId, toolName: props.toolName, cwd: props.cwd, phase: props.phase, keys: Object.keys(disc).sort() })
    return react.createElement('div', { className: 'custom-slot' }, `custom:${props.toolName}:${disc.expanded}`)
  })
  registry.register({ name: TOOL_VIEW_SLOT, key: 'list_bots' }, MemoListView)

  const listEntry = {
    key: 'call:c1', callId: 'c1', toolName: 'list_bots', phase: 'result',
    block: { kind: 'tool-result', phase: 'result', callId: 'c1', name: 'list_bots', args: makeToolArgs('{}'), call: { name: 'list_bots', argsRaw: '{}' }, callTime: 1000, time: 2500, content: [{ type: 'text', text: 'ok' }], isError: false, subCalls: [] },
  }
  const orphanEntry = {
    key: 'call:o1', callId: 'o1', toolName: '', phase: 'result',
    block: { kind: 'tool-result', phase: 'result', callId: 'o1', name: '', args: makeToolArgs(''), call: null, callTime: null, time: 2500, content: [{ type: 'text', text: 'orphan result' }], isError: false, subCalls: [] },
  }
  const otherEntry = {
    key: 'call:c2', callId: 'c2', toolName: 'bash', phase: 'result',
    block: { kind: 'tool-result', phase: 'result', callId: 'c2', name: 'bash', args: makeToolArgs('{"cmd":"echo hi"}'), call: { name: 'bash', argsRaw: '{"cmd":"echo hi"}' }, callTime: 1000, time: 3000, content: [{ type: 'text', text: manyLines }], isError: false, subCalls: [] },
  }

  // Memoized custom slot receives DSH ToolCallOwnerProps + outer anchor wrapper.
  const customMount = mount(ToolCallCard, { entry: listEntry, cwd: '/repo', registry })
  const customTree = customMount.render()
  assert.match(textOf(customTree), /custom:list_bots:false/)
  assert.equal(customTree.props['data-bt-anchor-key'], 'call:c1')
  assert.equal(customTree.props['data-bt-call-id'], 'c1')
  assert.deepEqual(plain(received[0]), { callId: 'c1', toolName: 'list_bots', cwd: '/repo', phase: 'result', keys: ['expanded', 'setExpanded', 'toggle'] })

  // Throwing slot is isolated by SlotErrorBoundary and recovers on Retry.
  shouldThrow = true
  const errTree = customMount.render()
  assert.match(textOf(errTree), /This view could not be shown/)
  const retryBtn = all(errTree, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn)
  shouldThrow = false
  retryBtn.props.onClick()
  assert.match(textOf(customMount.render()), /custom:list_bots:false/)

  // Orphan tool/result with empty toolName never matches an unkeyed slot registration.
  const orphanMount = mount(ToolCallCard, { entry: orphanEntry, cwd: '/repo', registry })
  const orphanTree = orphanMount.render()
  assert.doesNotMatch(textOf(orphanTree), /UNKEYED_SHOULD_NOT_HIT_ORPHAN/)
  assert.match(textOf(orphanTree), /Tool call · o1/)

  // Unregistered tool falls back to GenericToolCard with expand + long-result fold toggle.
  const genericMount = mount(ToolCallCard, { entry: otherEntry, cwd: '/repo', registry })
  let tree = genericMount.render()
  assert.match(textOf(tree), /bash/)
  assert.match(textOf(tree), /echo hi/)
  assert.match(textOf(tree), /2s/)
  const head = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0]
  head.props.onClick()
  tree = genericMount.render()
  assert.match(textOf(tree), /line-12/)
  assert.doesNotMatch(textOf(tree), /line-20/)
  const foldBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-fold')[0]
  assert.ok(foldBtn)
  assert.match(textOf(foldBtn), /Show all 20 lines/)
  foldBtn.props.onClick()
  tree = genericMount.render()
  assert.match(textOf(tree), /line-20/)
})

test('openSessionFollow handles split CRLF frames, reader cancel on end, backoff on SSE errors, and reopen() inside terminal error callback', async () => {
  fetchCtrl.reset()
  recordedTimers.length = 0
  const events = []
  let reopenedOnTerminal = false
  let cursor = -1
  let handle
  handle = openSessionFollow({ sessionId: 'b1', max: 20, after: () => cursor }, (event, data) => {
    events.push([event, data])
    // Verify reopen() called synchronously inside a terminal HTTP error callback is NOT swallowed.
    if (event === 'error' && data?.code === 'bot/not-found' && !reopenedOnTerminal) {
      reopenedOnTerminal = true
      handle.reopen()
    }
  })
  try {
    await tick()
    assert.equal(fetchCtrl.calls.length, 1)
    assert.match(fetchCtrl.calls[0].url, /^api\/bot\/session\?id=b1&max=20$/)

    // Deliver split CRLF frame, then `event: end` -> cancels underlying reader.
    fetchCtrl.latest().pushRaw('event: frame\r\ndata: {"type":"snap')
    await tick()
    fetchCtrl.latest().pushRaw('shot","cursor":1,"records":[]}\r\n\r\n')
    await tick()
    await tick()
    assert.equal(events[0][0], 'frame')
    assert.equal(events[0][1].type, 'snapshot')
    cursor = 7

    // Non-terminal SSE error followed by stream close must NOT reset backoff to 500ms on next drop.
    const firstStream = fetchCtrl.latest()
    firstStream.push('end', {})
    await tick()
    await tick()
    assert.equal(firstStream.cancelled(), true, 'early return on end must cancel reader')

    // Immediate reopen() moves to attempt 2.
    handle.reopen()
    await tick()
    await tick()
    assert.equal(fetchCtrl.calls.length, 2)
    assert.match(fetchCtrl.calls[1].url, /after=7/, 'a reconnect carries the cursor held when it starts')

    // Attempt 2: HTTP 200 SSE returns non-terminal `bot/internal` error without any `frame`, then closes -> backoff 500ms.
    recordedTimers.length = 0
    fetchCtrl.latest().push('error', { code: 'bot/internal', message: 'boom' })
    fetchCtrl.latest().close()
    await tick()
    await tick()
    assert.deepEqual(recordedTimers.filter(ms => ms <= 5_000), [500])

    // Wait for backoff to trigger attempt 3 -> another `bot/internal` without frame must back off to 1000ms (not reset to 500ms!).
    await new Promise(resolve => setTimeout(resolve, 540))
    assert.equal(fetchCtrl.calls.length, 3)
    fetchCtrl.latest().push('error', { code: 'bot/internal', message: 'boom again' })
    fetchCtrl.latest().close()
    await tick()
    await tick()
    assert.deepEqual(recordedTimers.filter(ms => ms <= 5_000), [500, 1000], 'non-terminal SSE error must keep escalating backoff')

    // Next attempt returns HTTP 400 / terminal bot/not-found; callback calls reopen() synchronously once,
    // which must trigger attempt 5 instead of being swallowed, then attempt 5 stops terminally.
    let terminalCount = 0
    fetchCtrl.setImpl(async () => {
      terminalCount += 1
      return { ok: false, status: 404, json: async () => ({ error: { code: 'bot/not-found', message: 'gone' } }) }
    })
    handle.reopen()
    await tick()
    await tick()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(terminalCount, 2, 'reopen() inside terminal error callback must restart once, then stay stopped')
  } finally {
    handle.close()
    fetchCtrl.reset()
  }
})


test('useSessionFollow resyncs once without the stale cursor and replaces rows with fresh history', async () => {
  fetchCtrl.reset()
  let view
  const Probe = () => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true })
    return null
  }
  const inst = mount(Probe, {})
  try {
    inst.render()
    await tick()
    assert.equal(fetchCtrl.calls.length, 1)
    const staleEvent = { type: 'user/message', seq: 10, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'stale row' }] } }
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 10, hasMore: true,
      records: [{ type: 'event', event: staleEvent }], assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    inst.render()
    assert.equal(view.log.cursor, 10)
    assert.equal(view.historyReloaded, false)

    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'history no longer reaches cursor' })
    await tick()
    await tick()
    assert.equal(fetchCtrl.calls.length, 2, 'stale triggers exactly one intentional resync')
    assert.equal(fetchCtrl.calls[1].url.includes('after='), false, 'resync never reuses the stale cursor')
    assert.equal(view.terminalError, null)

    // If even the no-cursor resync is refused as stale, it becomes terminal instead of looping.
    const before = fetchCtrl.calls.length
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'still stale' })
    await tick()
    await tick()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(fetchCtrl.calls.length, before, 'a repeated stale during resync does not loop')
    inst.render()
    assert.equal(view.terminalError?.code, 'bot/stale')

    // A later manual retry still resyncs without a cursor; the fresh opening replaces rows.
    view.retry()
    await tick()
    await tick()
    assert.equal(fetchCtrl.calls.length, before + 1)
    assert.equal(fetchCtrl.calls.at(-1).url.includes('after='), false)
    const freshEvents = [3, 4, 5].map(seq => ({ type: 'assistant/message', seq, time: seq, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: `fresh ${seq}` }] } } }))
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 5, hasMore: true,
      records: freshEvents.map(event => ({ type: 'event', event })), assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    inst.render()
    assert.equal(view.log.cursor, 5)
    assert.deepEqual(plain(view.log.events.map(event => event.seq)), [3, 4, 5])
    assert.equal(view.historyReloaded, true)
    assert.equal(view.terminalError, null)
  } finally {
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('useSessionFollow preserves already-loaded earlier pages on bot/stale and fills only the gap', async () => {
  fetchCtrl.reset()
  const pageCalls = []
  const origCall = sandbox.__testCall
  const msg = (seq, text) => ({ type: 'assistant/message', seq, time: seq * 10, data: { turn: seq, step: 1, message: { content: [{ type: 'text', text }] } } })
  sandbox.__testCall = async (name, body) => {
    pageCalls.push([name, body])
    if (name === 'session-page' && body.beforeSeq === 6) {
      return { records: [1, 2, 3, 4, 5].map(seq => ({ type: 'event', event: msg(seq, `earlier ${seq}`) })), hasMore: false }
    }
    if (name === 'session-page' && body.beforeSeq === 13) {
      return { records: [11, 12].map(seq => ({ type: 'event', event: msg(seq, `gap ${seq}`) })), hasMore: true }
    }
    return { records: [], hasMore: false }
  }
  let view
  const Probe = () => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true })
    return null
  }
  const inst = mount(Probe, {})
  try {
    inst.render()
    await tick()
    // Initial snapshot loads 6..10 with hasMore: true.
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 10, hasMore: true,
      records: [6, 7, 8, 9, 10].map(seq => ({ type: 'event', event: msg(seq, `init ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    inst.render()
    // User scrolls up and loads earlier page 1..5 (hasMore becomes false).
    await view.loadEarlier(null)
    inst.render()
    assert.deepEqual(plain(view.log.events.map(e => e.seq)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    assert.equal(view.log.hasMore, false)

    // bot/stale arrives -> reopens without cursor -> fresh snapshot starts at 13..15 (gap 11..12).
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale cursor' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 15, hasMore: true,
      records: [13, 14, 15].map(seq => ({ type: 'event', event: msg(seq, `new ${seq}`) })), assistantStream: { revision: 0 },
    })
    // A live event 16 arrives right after the snapshot while gap fill is settling.
    fetchCtrl.latest().push('frame', { type: 'event', event: msg(16, 'live 16') })
    await tick()
    await tick()
    await tick()
    inst.render()
    assert.deepEqual(plain(view.log.events.map(e => e.seq)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
    assert.equal(view.log.hasMore, false, 'earlier loaded page boundary (hasMore: false) is preserved')
    assert.equal(view.historyReloaded, false, 'gap fill preserves history without marking full reload')
  } finally {
    sandbox.__testCall = origCall
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('useSessionFollow falls back cleanly when bot/stale gap fill fails and ignores stale gap fills after superseding snapshot', async () => {
  fetchCtrl.reset()
  const origCall = sandbox.__testCall
  const msg = (seq, text) => ({ type: 'assistant/message', seq, time: seq * 10, data: { turn: seq, step: 1, message: { content: [{ type: 'text', text }] } } })

  // Part 1: fillGap failure falls back to opening events + historyReloaded: true (never leaves a silent middle hole).
  sandbox.__testCall = async (name) => {
    if (name === 'session-page') throw new Error('network failed')
    return { records: [], hasMore: false }
  }
  let view
  const Probe = () => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true })
    return null
  }
  const inst = mount(Probe, {})
  try {
    inst.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 5, hasMore: false,
      records: [1, 2, 3, 4, 5].map(seq => ({ type: 'event', event: msg(seq, `init ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 12, hasMore: true,
      records: [10, 11, 12].map(seq => ({ type: 'event', event: msg(seq, `new ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    inst.render()
    assert.deepEqual(plain(view.log.events.map(e => e.seq)), [10, 11, 12], 'failed gap fill must drop unreachable prefix instead of leaving a permanent middle hole')
    assert.equal(view.log.hasMore, true, 'failed gap fill restores snapshot hasMore so Load earlier works')
    assert.equal(view.historyReloaded, true, 'failed gap fill surfaces historyReloaded banner')
  } finally {
    sandbox.__testCall = origCall
    inst.unmount()
    fetchCtrl.reset()
  }

  // Part 2: superseding snapshot/rewind arriving while fillGap is in flight cancels the old gap fill.
  let resolveGap
  sandbox.__testCall = (name) => {
    if (name === 'session-page') {
      return new Promise((resolve) => { resolveGap = resolve })
    }
    return Promise.resolve({ records: [], hasMore: false })
  }
  const inst2 = mount(Probe, {})
  try {
    inst2.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 5, hasMore: false,
      records: [1, 2, 3, 4, 5].map(seq => ({ type: 'event', event: msg(seq, `init ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 12, hasMore: true,
      records: [10, 11, 12].map(seq => ({ type: 'event', event: msg(seq, `new ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()
    assert.equal(typeof resolveGap, 'function', 'fillGap should be in flight')

    // Superseding rewind snapshot arrives while fillGap is still pending.
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'rewound' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 4, hasMore: false,
      records: [2, 3, 4].map(seq => ({ type: 'event', event: msg(seq, `rewind ${seq}`) })), assistantStream: { revision: 0 },
    })
    await tick()

    // Old fillGap now resolves with outdated gap events 6..9 -> must be ignored!
    resolveGap({ records: [6, 7, 8, 9].map(seq => ({ type: 'event', event: msg(seq, `stale-gap ${seq}`) })), hasMore: false })
    await tick()
    await tick()
    inst2.render()
    assert.deepEqual(plain(view.log.events.map(e => e.seq)), [2, 3, 4], 'stale in-flight fillGap must not splice outdated events into superseding snapshot')
    assert.equal(view.log.cursor, 4)
  } finally {
    sandbox.__testCall = origCall
    inst2.unmount()
    fetchCtrl.reset()
  }
})

test('useSessionFollow in read-only mode ignores hello { resumed: true }, reopens on hello { resumed: false } and catalog updatedAt change', async () => {
  fetchCtrl.reset()
  const listeners = new Set()
  const feed = { on: fn => { listeners.add(fn); return () => listeners.delete(fn) } }
  const emit = (ev, data) => { for (const fn of listeners) fn(ev, data) }
  let view
  const Probe = ({ updatedAt }) => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true, feed, readOnly: true, readOnlyUpdatedAt: updatedAt })
    return null
  }
  const inst = mount(Probe, { updatedAt: 100 })
  try {
    inst.render({ updatedAt: 100 })
    await tick()
    assert.equal(fetchCtrl.calls.length, 1)
    emit('hello', { revision: 1, feedSeq: 1, resumed: true })
    await tick()
    assert.equal(fetchCtrl.calls.length, 1, 'resumed hello must not reopen read-only session follow')
    // Same updatedAt keeps it idle.
    inst.render({ updatedAt: 100 })
    await tick()
    assert.equal(fetchCtrl.calls.length, 1, 'unchanged updatedAt must not reopen read-only session follow')
    // Advancing catalog updatedAt (same DM segment updated in writer process) reopens to pick up new messages.
    inst.render({ updatedAt: 200 })
    await tick()
    assert.equal(fetchCtrl.calls.length, 2, 'advancing readOnlyUpdatedAt reopens read-only session follow')
    emit('hello', { revision: 1, feedSeq: 1, resumed: false })
    await tick()
    assert.equal(fetchCtrl.calls.length, 3, 'unresumed hello reopens read-only session follow')
    void view
  } finally {
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('openSessionFollow stops reconnecting and surfaces a terminal error when a single SSE frame exceeds the buffer limit', async () => {
  fetchCtrl.reset()
  recordedTimers.length = 0
  const events = []
  let cancelled = false
  fetchCtrl.setImpl(async () => ({
    ok: true,
    body: {
      getReader: () => {
        let sent = false
        return {
          async read() {
            if (!sent) {
              sent = true
              return { value: new TextEncoder().encode('data: ' + 'x'.repeat(8 * 1024 * 1024 + 64)), done: false }
            }
            return { value: undefined, done: true }
          },
          async cancel() { cancelled = true },
        }
      },
    },
  }))
  const handle = openSessionFollow({ sessionId: 'b1' }, (event, data) => events.push([event, data]))
  try {
    await tick()
    await tick()
    assert.equal(cancelled, true)
    assert.deepEqual(recordedTimers.filter(ms => ms <= 5_000), [], 'oversized session SSE frame must not schedule a retry')
    assert.equal(events.some(([ev, data]) => ev === 'error' && data?.code === 'bot/stream-overflow'), true)
  } finally {
    handle.close()
    fetchCtrl.reset()
  }
})

test('openSessionFollow treats bot/session-corrupt as terminal (stops auto-reconnect) while explicit reopen() reconnects', async () => {
  fetchCtrl.reset()
  recordedTimers.length = 0
  const events = []
  let fetchCalls = 0
  fetchCtrl.setImpl(async () => {
    fetchCalls += 1
    const payload = fetchCalls === 1
      ? 'event: error\ndata: {"code":"bot/session-corrupt","message":"Corrupt session"}\n\n'
      : 'event: ready\ndata: {"sessionId":"b1"}\n\n'
    return {
      ok: true,
      body: {
        getReader: () => {
          let sent = false
          return {
            async read() {
              if (!sent) {
                sent = true
                return { value: new TextEncoder().encode(payload), done: false }
              }
              return { value: undefined, done: true }
            },
            async cancel() {},
          }
        },
      },
    }
  })
  const handle = openSessionFollow({ sessionId: 'b1' }, (event, data) => events.push([event, data]))
  try {
    await tick()
    await tick()
    assert.equal(fetchCalls, 1)
    assert.deepEqual(recordedTimers.filter(ms => ms <= 5_000), [], 'bot/session-corrupt must not schedule auto-reconnect timers')
    assert.equal(events.some(([ev, data]) => ev === 'error' && data?.code === 'bot/session-corrupt'), true)
    assert.equal(events.some(([ev]) => ev === 'lost'), false, 'terminal bot/session-corrupt must not emit lost')

    handle.reopen()
    await tick()
    await tick()
    assert.equal(fetchCalls, 2, 'explicit reopen() must reconnect after terminal bot/session-corrupt')
  } finally {
    handle.close()
    fetchCtrl.reset()
  }
})

test('openSessionFollow aborts a stalled opening SSE stream after openingTimeoutMs, emits lost, and auto-recovers on retry', async () => {
  fetchCtrl.reset()
  recordedTimers.length = 0
  const events = []
  let attempt = 0
  let firstCancelled = false
  fetchCtrl.setImpl(async () => {
    attempt += 1
    if (attempt === 1) {
      // Simulate HTTP 200 SSE that emits keepalive comments without ever delivering the opening snapshot.
      let keepaliveSent = false
      let releaseRead = null
      return {
        ok: true,
        body: {
          getReader: () => ({
            read() {
              if (!keepaliveSent) {
                keepaliveSent = true
                return Promise.resolve({ value: new TextEncoder().encode(': keepalive\n\n'), done: false })
              }
              return new Promise((resolve) => { releaseRead = resolve })
            },
            async cancel() {
              firstCancelled = true
              releaseRead?.({ value: undefined, done: true })
            },
          }),
        },
      }
    }
    const payload = 'event: frame\ndata: {"type":"snapshot","header":{"id":"b1"},"cursor":1,"records":[],"hasMore":false}\n\n'
    let sent = false
    let releaseSecond = null
    return {
      ok: true,
      body: {
        getReader: () => ({
          read() {
            if (!sent) {
              sent = true
              return Promise.resolve({ value: new TextEncoder().encode(payload), done: false })
            }
            return new Promise((resolve) => { releaseSecond = resolve })
          },
          async cancel() {
            releaseSecond?.({ value: undefined, done: true })
          },
        }),
      },
    }
  })
  const handle = openSessionFollow({ sessionId: 'b1', openingTimeoutMs: 40 }, (event, data) => events.push([event, data]))
  try {
    await new Promise(resolve => setTimeout(resolve, 90))
    assert.equal(firstCancelled, true, 'stalled opening SSE reader must be cancelled on timeout')
    assert.equal(events.some(([ev]) => ev === 'lost'), true, 'stalled opening SSE must emit lost so UI exits blank loading state')

    // Backoff reconnect (500ms) recovers automatically with the opening snapshot.
    await new Promise(resolve => setTimeout(resolve, 560))
    assert.equal(attempt, 2, 'openSessionFollow must automatically reconnect after opening-snapshot timeout')
    assert.equal(events.some(([ev, data]) => ev === 'frame' && data?.type === 'snapshot'), true)
  } finally {
    handle.close()
    fetchCtrl.reset()
  }
})

test('openSessionFollow default watchdog exceeds host 30s opening budget, lets slow cold reads finish on attempt 1, and times out stalled non-2xx bodies', async () => {
  fetchCtrl.reset()
  recordedTimers.length = 0
  const events = []
  let attempts = 0
  fetchCtrl.setImpl(async () => {
    attempts += 1
    // Slow-but-valid cold snapshot arrives at 55ms (past a shorter budget, within client's 120ms budget).
    await new Promise(resolve => setTimeout(resolve, 55))
    const payload = 'event: frame\ndata: {"type":"snapshot","header":{"id":"b1"},"cursor":2,"records":[],"hasMore":false}\n\n'
    let sent = false
    let release = null
    return {
      ok: true,
      body: {
        getReader: () => ({
          read() {
            if (!sent) {
              sent = true
              return Promise.resolve({ value: new TextEncoder().encode(payload), done: false })
            }
            return new Promise((resolve) => { release = resolve })
          },
          async cancel() { release?.({ value: undefined, done: true }) },
        }),
      },
    }
  })
  // First verify the default opening watchdog exceeds host's 30s timeout (35s).
  const defaultHandle = openSessionFollow({ sessionId: 'b1' }, (event, data) => events.push([event, data]))
  try {
    await new Promise(resolve => setTimeout(resolve, 90))
    assert.equal(attempts, 1, 'slow cold read within host budget must deliver snapshot on attempt 1 without aborting')
    assert.equal(recordedTimers.some(ms => ms >= 35_000), true, 'default client opening watchdog must exceed host 30s timeout')
    assert.equal(events.some(([ev, data]) => ev === 'frame' && data?.type === 'snapshot'), true)
  } finally {
    defaultHandle.close()
  }

  // Now verify a non-2xx HTTP 503 whose body hangs is aborted by openingTimeoutMs, emits lost, and retries cleanly.
  fetchCtrl.reset()
  recordedTimers.length = 0
  const bodyEvents = []
  let bodyAttempts = 0
  let stalledBodyCancelled = false
  fetchCtrl.setImpl(async () => {
    bodyAttempts += 1
    if (bodyAttempts === 1) {
      return {
        ok: false,
        status: 503,
        body: {
          cancel: async () => { stalledBodyCancelled = true },
        },
        json: () => new Promise(() => {}),
      }
    }
    const payload = 'event: frame\ndata: {"type":"snapshot","header":{"id":"b1"},"cursor":3,"records":[],"hasMore":false}\n\n'
    let sent = false
    let release = null
    return {
      ok: true,
      body: {
        getReader: () => ({
          read() {
            if (!sent) {
              sent = true
              return Promise.resolve({ value: new TextEncoder().encode(payload), done: false })
            }
            return new Promise((resolve) => { release = resolve })
          },
          async cancel() { release?.({ value: undefined, done: true }) },
        }),
      },
    }
  })
  const stalled503 = openSessionFollow({ sessionId: 'b1', openingTimeoutMs: 40 }, (event, data) => bodyEvents.push([event, data]))
  try {
    await new Promise(resolve => setTimeout(resolve, 90))
    assert.equal(stalledBodyCancelled, true, 'stalled non-2xx error body must be cancelled when opening watchdog fires')
    assert.equal(bodyEvents.some(([ev]) => ev === 'lost'), true, 'stalled non-2xx body timeout must emit lost instead of hanging')
    assert.equal(bodyEvents.some(([ev]) => ev === 'error'), false, 'stalled non-2xx body timeout must not synthesize terminal error')

    await new Promise(resolve => setTimeout(resolve, 560))
    assert.equal(bodyAttempts, 2, 'stalled non-2xx body timeout must reconnect automatically')
    assert.equal(bodyEvents.some(([ev, data]) => ev === 'frame' && data?.type === 'snapshot'), true)
  } finally {
    stalled503.close()
    fetchCtrl.reset()
  }
})

test('message jump pages the active DM until it mounts the hit, exhausts history, stalls, or fails', async () => {
  const previousCall = sandbox.__testCall
  const bot = { id: 'b1', name: 'Chief', color: 'blue', parts: [] }
  const roster = { ready: true, prefs: {}, bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, questions: {}, exchangeTurns: {} }
  const event = (seq, type, data) => ({ type: 'event', event: { seq, type, time: seq, data } })
  const prompt = event(7, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Earlier target' }] })
  const other = seq => event(seq, 'step/end', {})
  const target = { sessionId: 'b1', turn: 2, snippet: 'Earlier target' }
  const pages = {
    found: [{ records: [other(8), other(9)], hasMore: true }, { records: [event(6, 'turn/start', { turn: 2 }), prompt], hasMore: true }],
    exhausted: [{ records: [other(9)], hasMore: false }],
    stalled: [{ records: [other(7)], hasMore: true }],
    failed: [new Error('page failed')],
  }

  for (const [scenario, replies] of Object.entries(pages)) {
    fetchCtrl.reset()
    const calls = []
    const scrolled = []
    const highlighted = []
    const listeners = new Map()
    let resize
    let rowTop = 175
    const column = {}
    const uiState = { messageJump: target }
    const row = {
      textContent: 'Earlier target',
      getAttribute: () => 'b1',
      closest: () => column,
      getBoundingClientRect: () => ({ top: rowTop, height: 50 }),
      scrollIntoView: options => scrolled.push(options.block),
      classList: { add: value => highlighted.push(value), remove() {} },
    }
    sandbox.ResizeObserver = class {
      constructor(update) { this.update = update; this.observed = new Set() }
      observe(node) {
        this.observed.add(node)
        if (node === row) resize = this.update
        if (this.observed.size === 3) assert.deepEqual(this.observed, new Set([column, row, field]))
      }
      disconnect() { if (resize === this.update) resize = undefined }
    }
    const { addEventListener, removeEventListener } = field
    Object.assign(field, {
      ownerDocument: sandbox.document,
      getBoundingClientRect: () => ({ top: 0 }),
      addEventListener: (event, listener) => listeners.set(event, listener),
      removeEventListener: event => listeners.delete(event),
    })
    field.querySelectorAll = () => []
    sandbox.__testCall = async (name, body) => {
      assert.equal(name, 'session-page')
      calls.push(body.beforeSeq)
      const reply = replies[calls.length - 1]
      if (reply instanceof Error) throw reply
      if (reply.records.includes(prompt)) field.querySelectorAll = () => [row]
      return reply
    }
    const team = {
      actions: {
        canReferenceChat: () => false,
        speech: () => undefined,
        finishMessageJump: jump => { assert.equal(jump, target); uiState.messageJump = null },
      },
      hooks: {
        useRoster: select => select(roster),
        useUi: select => select(uiState),
        useCards: select => select({}),
        useTurnClock: select => select({}),
        useSessionStatus: select => select(new Map()),
      },
    }
    const inst = mount(Chat, { sessionId: 'b1', team })
    try {
      inst.render()
      await tick()
      fetchCtrl.latest().push('frame', {
        type: 'snapshot', header: { id: 'b1' }, cursor: 10, hasMore: true, records: [other(10)],
      })
      await tick()
      let tree
      let mountedHit = false
      for (let i = 0; i < 7; i += 1) {
        tree = inst.render()
        if (scenario === 'found' && !mountedHit && all(tree, node => node.props?.['data-bt-message-turn'] === 2).length > 0) {
          mountedHit = true
          assert.equal(uiState.messageJump, target, 'the target remains active during the final page commit')
          assert.deepEqual(scrolled, [], 'centering waits until after the new history lays out')
          await tick()
        }
        await tick()
      }
      assert.deepEqual(calls, scenario === 'found' ? [10, 8] : [10], scenario)
      assert.equal(uiState.messageJump, null, scenario)
      assert.deepEqual(scrolled, scenario === 'found' ? ['center'] : [], scenario)
      assert.deepEqual(highlighted, scenario === 'found' ? ['bt-message-jump'] : [], scenario)
      if (scenario === 'found') {
        assert.equal(all(tree, node => node.props?.['data-bt-message-turn'] === 2).length, 1)
        resize()
        assert.deepEqual(scrolled, ['center'], 'stable layout does not scroll again')
        rowTop = 55
        resize()
        assert.deepEqual(scrolled, ['center', 'center'], 'recenter after the laid-out rows shrink')
        assert.deepEqual(highlighted, ['bt-message-jump'], 'do not restart the highlight')
        listeners.get('wheel')()
        assert.equal(resize, undefined, 'user scroll input releases the target')
      } else {
        assert.equal(resize, undefined, 'do not observe missing hits')
      }
    } finally {
      inst.unmount()
      sandbox.__testCall = previousCall
      delete sandbox.ResizeObserver
      delete field.querySelectorAll
      delete field.ownerDocument
      delete field.getBoundingClientRect
      Object.assign(field, { addEventListener, removeEventListener })
    }
  }
})

test('a synthetic DM jump pages past a mounted duplicate to the intended reply', async () => {
  const previousCall = sandbox.__testCall
  const bot = { id: 'b1', name: 'Chief', parts: [] }
  const roster = { ready: true, prefs: {}, bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, questions: {}, exchangeTurns: {} }
  const reply = seq => ({
    type: 'event',
    event: { seq, type: 'assistant/message', time: seq, data: { turn: seq, message: { content: [{ type: 'text', text: 'Done' }] } } },
  })
  for (const [messageId, earlier, expected] of [
    [undefined, reply(9), []],
    ['event:9', reply(9), [9]],
    [undefined, { type: 'event', event: { seq: 9, type: 'step/end', time: 9, data: {} } }, [10]],
    [undefined, new Error('page failed'), []],
  ]) {
    fetchCtrl.reset()
    const target = { sessionId: 'b1', turn: 20, snippet: 'Done', role: 'response', synthetic: true, messageId }
    const uiState = { messageJump: target }
    const calls = []
    const highlighted = []
    field.querySelectorAll = selector => {
      const attr = selector.slice(1, -1)
      return all(inst.tree, node => node.props?.[attr] !== undefined).map(({ props }) => ({
        textContent: 'Done',
        getAttribute: name => props[name],
        scrollIntoView() {},
        classList: { add: () => highlighted.push(props['data-bt-message-turn']), remove() {} },
      }))
    }
    sandbox.__testCall = async (name, body) => {
      assert.equal(name, 'session-page')
      calls.push(body.beforeSeq)
      if (earlier instanceof Error) throw earlier
      return { records: [earlier], hasMore: false }
    }
    const team = {
      actions: {
        canReferenceChat: () => false,
        speech: () => undefined,
        finishMessageJump: () => { uiState.messageJump = null },
      },
      hooks: {
        useRoster: select => select(roster),
        useUi: select => select(uiState),
        useCards: select => select({}),
        useTurnClock: select => select({}),
        useSessionStatus: select => select(new Map()),
      },
    }
    const inst = mount(Chat, { sessionId: 'b1', team })
    try {
      inst.render()
      await tick()
      fetchCtrl.latest().push('frame', { type: 'snapshot', header: { id: 'b1' }, cursor: 10, hasMore: true, records: [reply(10)] })
      await tick()
      for (let i = 0; i < 6 && uiState.messageJump; i += 1) {
        inst.render()
        await tick()
        await tick()
      }
      assert.deepEqual(calls, [10])
      assert.deepEqual(highlighted, expected)
      assert.equal(uiState.messageJump, null)
    } finally {
      inst.unmount()
      sandbox.__testCall = previousCall
      delete field.querySelectorAll
    }
  }
})

test('Chat DM renders real recorded session, show_view via WidgetCell, legacy reactions, EarlierParts across rollover, pagination, and pending dedup', async () => {
  fetchCtrl.reset()
  const listeners = new Set()
  const liveNotes = []
  const turnTimes = []
  const pageCalls = []
  sandbox.__testCall = async (name, body) => {
    pageCalls.push([name, body])
    return fixture.page
  }

  // `bot.parts` holds ONLY earlier segments (host/channel.js), not current `bot.sessionId`.
  const uiState = { reactions: { 'session-main:1795239010163': { 0: ['👍'] } } }
  const heldState = { 'session-main': { 'view:v1': 1 } }
  const roster = {
    ready: true,
    readOnly: 'The Bot team is open in another dsh',
    prefs: { enterToSend: true, thinking: true },
    bots: [{ id: 'session-main', name: 'Chief', color: 'blue', parts: ['part-0'] }],
    byId: { 'session-main': { id: 'session-main', name: 'Chief', color: 'blue', parts: ['part-0'] } },
    rooms: [],
    roomsById: {},
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  const team = {
    actions: {
      noteSent() {},
      noteLive: (sid, key, value) => liveNotes.push([sid, key, value]),
      noteCards() {},
      noteTurnTime: (sid, turn, key, time) => turnTimes.push([sid, turn, key, time]),
      earlier: async () => ({ items: [], cursor: null }),
      send: async () => {},
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select(uiState),
      useCards: select => select({}),
      useHeldCards: select => select(heldState),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: fn => { listeners.add(fn); return () => listeners.delete(fn) } },
  }

  const inst = mount(Chat, { sessionId: 'session-main', team })
  try {
    // Before opening snapshot arrives (`log.header === null`), EarlierParts must NOT mount prematurely.
    const initialTree = inst.render()
    assert.equal(all(initialTree, n => n.type === 'earlier-parts').length, 0, 'EarlierParts must wait for opening snapshot')
    assert.equal(all(initialTree, n => n.type === 'widget-dock' && n.props.hasHeldHook).length, 1, 'WidgetDock must receive useHeldCards')
    await tick()
    assert.equal(fetchCtrl.calls.length, 1)

    // Push the real recorded DSH stream through SSE.
    for (const entry of fixture.live) fetchCtrl.latest().push(entry.event, entry.data)
    await tick()
    await tick()
    let tree = inst.render()
    const rendered = textOf(tree)
    assert.match(rendered, /想想下一步/)
    assert.match(rendered, /目标、约束、下一步/)
    assert.match(rendered, /建议分三步走/)
    // Bot DM mode keeps non-Bot tool calls (such as `list_bots`) out of the chat transcript.
    assert.doesNotMatch(rendered, /list_bots/)
    // Once snapshot landed with `hasMore: false` and `bot.parts` has 1 earlier segment, EarlierParts mounts.
    assert.equal(all(tree, n => n.type === 'earlier-parts').length, 1, 'EarlierParts must mount when bot.parts.length === 1')
    // Canonical key `${sessionId}:msg:${seq}` is emitted alongside legacy `${sessionId}:${time}` for idempotent migration.
    const bubbles = all(tree, n => n.type === 'bubbles')
    assert.equal(bubbles[0].props.msgKey, 'session-main:msg:17')
    assert.ok(bubbles[0].props.legacyMsgKeys.includes('session-main:1795239010163'))
    // Turn timestamps were synced from `log.events` (`turn/start` & `turn/end`).
    assert.ok(turnTimes.some(([, turn, key]) => turn === 1 && key === 'first'))
    assert.ok(turnTimes.some(([, turn, key]) => turn === 2 && key === 'end'))

    // Read-only window: composer is locked AND feed `revision` event triggers reopen() of api/bot/session.
    assert.equal(all(tree, n => n.type === 'textarea')[0].props.disabled, true, 'read-only window disables composer')
    for (const listener of listeners) listener('revision', {})
    await tick()
    await tick()
    assert.equal(fetchCtrl.calls.length, 2)

    // Snapshot with a gap past seq 34 (`hasMore: true`), historical "继续", a display-only `show_view`,
    // and a settled `user-question-reply`.
    const viewArgs = JSON.stringify({ title: 'Compare', view: { type: 'text', text: 'A vs B' } })
    const qReply = JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user', callId: 'a1', questions: [{ id: 'q1', question: 'Ready?', options: [{ label: 'Yes' }] }], answers: [{ id: 'q1', selected: ['Yes'] }] })
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'session-main', cwd: '/bench/bot/workspace' },
      cursor: 48,
      hasMore: true,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 45, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } } },
        { type: 'event', event: { type: 'tool/call', seq: 46, time: 1010, data: { turn: 4, step: 1, callId: 'v1', name: 'show_view', arguments: viewArgs } } },
        { type: 'event', event: { type: 'tool/result', seq: 47, time: 1011, data: { turn: 4, step: 1, message: { toolCallId: 'v1', content: [{ type: 'text', text: 'shown' }], isError: false } } } },
        { type: 'event', event: { type: 'user/message', seq: 48, time: 1020, data: { source: { kind: 'user-question-reply', callId: 'a1', outcome: 'answered' }, content: [{ type: 'text', text: qReply }] } } },
      ],
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.ok(all(tree, n => n.type === 'widget-cell' && n.props.title === 'Compare' && n.props.heldCards?.['view:v1'] === 1).length === 1, 'show_view renders via WidgetCell with heldCards')
    assert.ok(all(tree, n => n.type === 'answered-reply').length === 1, 'user-question-reply renders via AnsweredReply')

    // Click "Load earlier" -> calls `session-page` with beforeSeq: 45.
    const earlierBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    assert.ok(earlierBtn, 'Load earlier button should appear when hasMore is true')
    earlierBtn.props.onClick()
    await tick()
    await tick()
    assert.deepEqual(plain(pageCalls[0]), ['session-page', { sessionId: 'session-main', beforeSeq: 45, maxMessages: 40 }])

    // Unlock read-only mode (null), then send "继续" twice -> both stay pending; a gap-reopen user/message must NOT clear pending early.
    roster.readOnly = null
    inst.render()
    const sendText = async (value) => {
      const ta = all(inst.render(), n => n.type === 'textarea')[0]
      ta.props.onChange({ target: { value } })
      const btn = all(inst.render(), n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
      btn.props.onClick()
      await tick()
    }
    const pendingCount = () => {
      const pendingRows = all(inst.render(), n => n.type === 'div' && n.props?.className === 'dsb-pending')
      return pendingRows[0] ? all(pendingRows[0], n => n.type === 'div' && n.props?.className === 'bt-umsg').length : 0
    }
    await sendText('继续')
    await sendText('继续')
    assert.equal(pendingCount(), 2)

    // Out-of-order seq 99 (gap!) triggers reopen without prematurely clearing pending bubbles.
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'user/message', seq: 99, time: 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
    })
    await tick()
    await tick()
    assert.equal(pendingCount(), 2, 'gap-reopen user/message must not clear optimistic pending bubble')

    // Reopen snapshot delivers seq 48 cleanly, then contiguous 49 & 50 clear one-for-one.
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'session-main', cwd: '/bench/bot/workspace' },
      cursor: 48,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 45, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } } },
      ],
    })
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'user/message', seq: 49, time: 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
    })
    await tick()
    await tick()
    assert.equal(pendingCount(), 1)

    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'user/message', seq: 50, time: 6000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
    })
    await tick()
    await tick()
    assert.equal(pendingCount(), 0)

    // Streaming text marks session-reply live with growing len (no null flash), then clears on commit.
    fetchCtrl.latest().push('frame', { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a9', revision: 1, turn: 5, step: 1, startedAfterSeq: 50 } })
    fetchCtrl.latest().push('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a9', revision: 2, index: 0, time: 6010, chunk: { type: 'block-start', index: 0, blockType: 'text' } } })
    fetchCtrl.latest().push('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a9', revision: 3, index: 1, time: 6011, chunk: { type: 'text-delta', index: 0, text: 'streaming now' } } })
    await tick()
    await tick()
    inst.render()
    const replyNotesBefore = liveNotes.filter(([, key]) => key === 'session-reply').map(([, , val]) => val)
    assert.deepEqual(plain(replyNotesBefore.at(-1)), { text: true, len: 'streaming now'.length })
    fetchCtrl.latest().push('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a9', revision: 4, index: 2, time: 6015, chunk: { type: 'text-delta', index: 0, text: ' and more' } } })
    await tick()
    await tick()
    inst.render()
    const replyNotesMid = liveNotes.filter(([, key]) => key === 'session-reply').map(([, , val]) => val)
    assert.deepEqual(plain(replyNotesMid.slice(-2)), [
      { text: true, len: 'streaming now'.length },
      { text: true, len: 'streaming now and more'.length },
    ])
    fetchCtrl.latest().push('frame', { type: 'event', event: { type: 'assistant/message', seq: 51, time: 6020, data: { turn: 5, step: 1, message: { content: [{ type: 'text', text: 'streaming now and more' }] } } } })
    await tick()
    await tick()
    inst.render()
    assert.deepEqual(plain(liveNotes.at(-1)), ['session-main', 'session-reply', null])
  } finally {
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('createTeam wires heldCards store so WidgetDock noteHeldCard updates cleanly without throwing', () => {
  const store = new Map()
  sandbox.localStorage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, val) => { store.set(key, String(val)) },
    removeItem: key => { store.delete(key) },
  }
  const team = createTeam()
  assert.equal(typeof team.hooks.useHeldCards, 'function')
  assert.equal(typeof team.actions.noteHeldCard, 'function')

  // Focus/pointer interaction on WidgetDock calls noteHeldCard(+1) and release calls (-1).
  team.actions.noteHeldCard('s1', 'view', 'v1', 1)
  const Probe = () => {
    const held = team.hooks.useHeldCards(state => state)
    return react.createElement('div', { held }, JSON.stringify(held))
  }
  const probeMount = mount(Probe, {})
  assert.deepEqual(plain(probeMount.render().props.held), { s1: { '["view","v1"]': 1 } })
  team.actions.noteHeldCard('s1', 'view', 'v1', -1)
  assert.deepEqual(plain(probeMount.render().props.held), { s1: {} })
  assert.equal(typeof team.hooks.useComputer, 'function')
  assert.equal(typeof team.hooks.useBrowserHolds, 'function')
  assert.equal(typeof team.actions.stopChat, 'function')
  assert.equal(typeof team.actions.stageFile, 'function')
  assert.equal(typeof team.actions.stageImage, 'function')
})

test('SessionTranscript routes DS Bot tools (including inside PTC run_code) via ToolCell and loads user image thumbnails', async () => {
  const imageCalls = []
  sandbox.__testCall = async (endpoint, payload) => {
    if (endpoint === 'image') {
      imageCalls.push(payload)
      return { mime: 'image/png', data: 'iVBORw0KGgo=' }
    }
    return {}
  }
  const log = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 5,
    hasMore: false,
    records: [
      {
        type: 'event',
        event: {
          seq: 1,
          time: 1000,
          type: 'user/message',
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'image', attachment: { attachmentId: 'att-img-1', name: 'chart.png', width: 100, height: 80 } },
              { type: 'text', text: 'check this chart' },
            ],
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 2,
          time: 1010,
          type: 'tool/call',
          data: { turn: 1, callId: 'ptc-1', name: 'run_code', arguments: '{"code":"ask_user(...)"}' },
        },
      },
      {
        type: 'event',
        event: {
          seq: 3,
          time: 1015,
          type: 'tool/ptc-dispatch-start',
          data: { turn: 1, subCallId: 'sub-ask-1', parentCallId: 'ptc-1', rootCallId: 'ptc-1', name: 'ask_user', arguments: '{"question":"Pick one"}' },
        },
      },
      {
        type: 'event',
        event: {
          seq: 4,
          time: 1020,
          type: 'tool/ptc-dispatch',
          data: { turn: 1, subCallId: 'sub-ask-1', parentCallId: 'ptc-1', rootCallId: 'ptc-1', name: 'ask_user', isError: false, content: [] },
        },
      },
      {
        type: 'event',
        event: {
          seq: 5,
          time: 1030,
          type: 'tool/result',
          data: { turn: 1, message: { toolCallId: 'ptc-1', isError: false, content: [{ type: 'text', text: 'done' }] } },
        },
      },
    ],
  }).log
  const roster = {
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
  }
  const inst = mount(SessionTranscript, {
    log,
    sessionId: 'b1',
    bot: roster.byId.b1,
    roster,
    actions: { openSession() {}, noteTurnTime() {} },
  })
  try {
    inst.render()
    await tick()
    const tree = inst.render()
    assert.deepEqual(plain(imageCalls), [{ sessionId: 'b1', attachmentId: 'att-img-1', preview: true }])
    const imgs = all(tree, n => n.type === 'img' && n.props?.className === 'dsb-uimg')
    assert.equal(imgs.length, 1)
    assert.equal(imgs[0].props.src, 'data:image/png;base64,iVBORw0KGgo=')
    const botCells = all(tree, n => n.type === 'bot-tool-cell' && n.props?.toolName === 'ask_user')
    assert.equal(botCells.length, 1)

    // Lightbox opens via createPortal(..., document.body), registers on shared Escape stack, and closes cleanly.
    portalTargets.length = 0
    const keydownHandlers = new Set()
    sandbox.window.addEventListener = (ev, fn) => { if (ev === 'keydown') keydownHandlers.add(fn) }
    sandbox.window.removeEventListener = (ev, fn) => { if (ev === 'keydown') keydownHandlers.delete(fn) }
    const imgBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-uimg-btn')[0]
    imgBtn.props.onClick()
    await tick()
    const openTree = inst.render()
    assert.equal(all(openTree, n => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('dsb-lightbox')).length, 1)
    assert.equal(portalTargets.includes(sandbox.document.body), true, 'Lightbox must portal to document.body')
    assert.equal(keydownHandlers.size, 1, 'Lightbox registers on shared useEscape stack')
    let prevented = false
    let stopped = false
    for (const fn of [...keydownHandlers]) {
      fn({ key: 'Escape', defaultPrevented: false, preventDefault() { prevented = true }, stopPropagation() { stopped = true } })
    }
    assert.equal(prevented, true)
    assert.equal(stopped, true)
    assert.equal(all(inst.render(), n => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('dsb-lightbox')).length, 0)
  } finally {
    inst.unmount()
    sandbox.__testCall = async () => ({})
    sandbox.window.addEventListener = () => {}
    sandbox.window.removeEventListener = () => {}
  }
})

test('createTeam pull() syncs browserHolds, computerLive, and readOnly transitions across unchanged-revision polls', async () => {
  const store = new Map()
  sandbox.localStorage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, val) => { store.set(key, String(val)) },
    removeItem: key => { store.delete(key) },
  }
  let pollStep = 0
  let intervalFn = null
  sandbox.setInterval = (fn) => { intervalFn = fn; return 1 }
  sandbox.clearInterval = () => {}
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      pollStep += 1
      if (pollStep === 1) {
        return {
          revision: 1,
          liveKey: 'lk-1',
          bots: [],
          rooms: [],
          readOnly: 'Opened in another dsh',
          browserHolds: { b1: { by: 'bot', callId: 'c1', reason: 'login' } },
          computerLive: { active: true },
        }
      }
      // Same revision, unchanged: true -> readOnly clears to null without bumping revision!
      return {
        revision: 1,
        unchanged: true,
        liveKey: 'lk-2',
        readOnly: null,
        browserHolds: {},
        computerLive: { active: false },
      }
    }
    return {}
  }
  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    const Probe = () => {
      const holds = team.hooks.useBrowserHolds(s => s)
      const comp = team.hooks.useComputer(s => s)
      const ro = team.hooks.useRoster(s => s.readOnly)
      return react.createElement('div', { holds, comp, ro })
    }
    const probe = mount(Probe, {})
    let rendered = probe.render()
    assert.deepEqual(plain(rendered.props.holds), { b1: { by: 'bot', callId: 'c1', reason: 'login' } })
    assert.deepEqual(plain(rendered.props.comp), { active: true })
    assert.equal(rendered.props.ro, 'Opened in another dsh')

    // Trigger next catch-up poll with unchanged: true -> readOnly must transition to null live.
    intervalFn()
    await tick()
    await tick()
    rendered = probe.render()
    assert.equal(rendered.props.ro, null)
    assert.deepEqual(plain(rendered.props.holds), {})
  } finally {
    stop()
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
})

test('DM SessionTranscript projects workspace/changes into ChangesCard wired to actions.openChanges', async () => {
  const opened = []
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-changes' && body.sessionId === 's1' && body.seq === 2) {
      return {
        sessionId: 's1', seq: 2, turn: 1, total: 1, added: 5, deleted: 2,
        files: [{ index: 0, path: 'src/app.js', display: 'src/app.js', added: 5, deleted: 2 }],
      }
    }
    return {}
  }
  const snapshot = {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 3,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
      { type: 'event', event: { type: 'workspace/changes', seq: 2, time: 1005, data: { turn: 1 } } },
      { type: 'event', event: { type: 'turn/end', seq: 3, time: 1010, data: { turn: 1, reason: { kind: 'done' } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const rows = buildSessionRows(log, { roster: {}, sessionId: 's1' })
  assert.equal(rows.some(r => r.kind === 'changes' && r.seq === 2 && r.turn === 1), true)

  const inst = mount(SessionTranscript, {
    log,
    sessionId: 's1',
    bot: { id: 'b1', name: 'Chief', sessionId: 's1' },
    roster: { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: {} },
    actions: { openChanges: value => opened.push(value) },
  })
  try {
    inst.render()
    await tick()
    const tree = inst.render()
    const btn = all(tree, n => n.type === 'button' && n.props?.['data-bt-changes'] === '')[0]
    assert.ok(btn, 'DM transcript must render ChangesCard for workspace/changes')
    btn.props.onClick()
    assert.equal(opened.length, 1)
    assert.equal(opened[0].sessionId, 's1')
    assert.equal(opened[0].seq, 2)
  } finally {
    inst.unmount()
    sandbox.__testCall = async () => ({})
  }
})

test('createTeam populates useUpdate from host update-check and dsBotApp.updates and wires checkUpdate cleanly', async () => {
  const seenCalls = []
  let unsubscribed = false
  let pushOwnApp = null
  const ownAppCalls = []
  sandbox.dsBotApp = {
    updates: {
      state: async () => ({ phase: 'current', version: '0.3.10' }),
      subscribe: (listener) => {
        pushOwnApp = listener
        return () => { unsubscribed = true }
      },
      check: async () => { ownAppCalls.push('check') },
      install: async () => { ownAppCalls.push('install') },
      open: async () => { ownAppCalls.push('open') },
      download: async () => { ownAppCalls.push('download') },
      setAutoUpdate: async (enabled) => { ownAppCalls.push(['auto', enabled]) },
    },
  }
  sandbox.__testCall = async (endpoint, body) => {
    seenCalls.push([endpoint, body])
    if (endpoint === 'state') {
      return { revision: 1, modelsKey: 'm1', bots: [], rooms: [], prefs: {} }
    }
    if (endpoint === 'update-check') {
      return {
        name: 'ds-bot',
        current: '0.3.10',
        latest: body?.fresh ? '0.3.11' : null,
        available: Boolean(body?.fresh),
        source: 'app',
        repoUrl: 'https://github.com/Fei2411/DS-Bot',
        notesUrl: 'https://github.com/Fei2411/DS-Bot/releases',
        phase: 'idle',
        dsh: { current: '0.2.2-rc.1', phase: 'idle', available: false },
      }
    }
    return {}
  }

  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    const Probe = () => react.createElement('div', { update: team.hooks.useUpdate(s => s) })
    const probe = mount(Probe, {})
    let snap = plain(probe.render().props.update)
    assert.equal(snap.current, '0.3.10', 'About page receives live DS Bot version from host update-check')
    assert.equal(snap.repoUrl, 'https://github.com/Fei2411/DS-Bot')
    assert.equal(snap.dsh?.current, '0.2.2-rc.1')
    assert.deepEqual(snap.ownApp, { phase: 'current', version: '0.3.10' })

    // Live ownApp bridge push updates state without losing host fields.
    pushOwnApp({ phase: 'downloaded', version: '0.3.11' })
    snap = plain(probe.render().props.update)
    assert.equal(snap.current, '0.3.10')
    assert.deepEqual(snap.ownApp, { phase: 'downloaded', version: '0.3.11' })

    // Explicit checkUpdate queries `{ fresh: true }` and preserves ownApp.
    await team.actions.checkUpdate()
    snap = plain(probe.render().props.update)
    assert.equal(snap.latest, '0.3.11')
    assert.equal(snap.available, true)
    assert.deepEqual(snap.ownApp, { phase: 'downloaded', version: '0.3.11' })

    await team.actions.checkOwnApp()
    await team.actions.installOwnApp()
    await team.actions.openOwnApp()
    await team.actions.downloadOwnApp()
    await team.actions.setOwnAppAutoUpdate(false)
    await team.actions.setOwnAppAutoUpdate(true)
    assert.deepEqual(ownAppCalls, ['check', 'install', 'open', 'download', ['auto', false], ['auto', true]])
    assert.equal(seenCalls.some(([ep, body]) => ep === 'update-check' && body?.fresh === false), true)
    assert.equal(seenCalls.some(([ep, body]) => ep === 'update-check' && body?.fresh === true), true)
    probe.unmount()
  } finally {
    stop()
    delete sandbox.dsBotApp
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
  assert.equal(unsubscribed, true, 'stopping team unsubscribes from dsBotApp.updates')
})

test('createTeam propagates live api/apiVia on unchanged revision, wires browserImport.openPermission, and SessionTranscript attributes API messages', async () => {
  let stateCalls = 0
  let permissionOpened = 0
  let intervalFn = null
  const prevSetInterval = sandbox.setInterval
  const prevClearInterval = sandbox.clearInterval
  sandbox.setInterval = (fn) => { intervalFn = fn; return 1 }
  sandbox.clearInterval = () => {}
  sandbox.dsBotApp = {
    browser: {
      acquire: async () => 'lease-1',
      release: async () => {},
      forget: async () => {},
      onOpenRequested: () => () => {},
      importSources: async () => [],
      importPick: async () => ({ canceled: true }),
      importOpenPermission: async () => { permissionOpened += 1; return { opened: true } },
      importLive: async () => ({ canceled: true }),
      importApply: async () => ({}),
      importCancel: async () => {},
    },
  }
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      stateCalls += 1
      if (stateCalls === 1) {
        return {
          revision: 3,
          modelsKey: 'm1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['b1'] }],
          rooms: [],
          prefs: {},
          api: { enabled: false, tokens: [] },
          apiVia: {},
        }
      }
      return {
        unchanged: true,
        revision: 3,
        modelsKey: 'm1',
        api: { enabled: true, tokens: [{ keyId: 'k1', name: 'CI Runner' }] },
        apiVia: { b1: { 2: 'Deploy Bot' } },
      }
    }
    return {}
  }

  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    const Probe = () => react.createElement('div', { roster: team.hooks.useRoster(s => s) })
    const probe = mount(Probe, {})
    assert.equal(plain(probe.render().props.roster).api?.enabled, false)

    // Triggering a catch-up poll with unchanged revision must propagate updated api and apiVia.
    assert.equal(typeof intervalFn, 'function')
    intervalFn()
    await tick()
    await tick()
    const updated = plain(probe.render().props.roster)
    assert.equal(updated.api?.enabled, true, 'live api changes propagate on unchanged revision')
    assert.equal(updated.api?.tokens?.[0]?.name, 'CI Runner')
    assert.deepEqual(updated.apiVia, { b1: { 2: 'Deploy Bot' } }, 'live apiVia changes propagate on unchanged revision')

    // browserImport.openPermission is wired from dsBotApp.browser.importOpenPermission.
    assert.equal(typeof team.actions.browserImport?.openPermission, 'function')
    await team.actions.browserImport.openPermission()
    assert.equal(permissionOpened, 1)

    // SessionTranscript resolves both rpcId token name via roster.api and roster.apiVia override.
    const snapshot = {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 2,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 1_700_000_000_000, data: { source: { kind: 'user', rpcId: 'api:k1' }, content: [{ type: 'text', text: 'From token lookup' }] } } },
        { type: 'event', event: { type: 'user/message', seq: 2, time: 1_700_000_001_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'From apiVia map' }] } } },
      ],
    }
    const { log } = applyFrame(emptyLog(), snapshot)
    const rows = buildSessionRows(log, { roster: updated, sessionId: 'b1' })
    assert.equal(rows[0]?.via, 'api:CI Runner')
    assert.equal(rows[1]?.via, 'api:Deploy Bot')
    probe.unmount()
  } finally {
    stop()
    sandbox.setInterval = prevSetInterval
    sandbox.clearInterval = prevClearInterval
    delete sandbox.dsBotApp
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
})

test('SessionTranscript in classic DSH mode renders unboxed Markdown prose, soft DSH user bubbles, hover actions, and 30-minute time separators while keeping Bot DM unchanged', async () => {
  const snapshot = {
    type: 'snapshot',
    header: { id: 'agent-s1', cwd: '/repo' },
    cursor: 5,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 1, time: 1_700_000_000_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize the repo layout.' }] } } },
      { type: 'event', event: { type: 'turn/start', seq: 2, time: 1_700_000_001_000, data: { turn: 1 } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 1_700_000_002_000, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Here is the summary:\n\n- `app/`\n- `ds-bot/`' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: 1_700_000_003_000, data: { turn: 1, reason: { kind: 'done' } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const baseProps = {
    log,
    sessionId: 'agent-s1',
    bot: undefined,
    roster: { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: {} },
    actions: {},
  }

  // Classic DSH Agent mode: unboxed Markdown prose, soft DSH user bubble, bt-time-sep / no bt-umsg / Bubbles.
  const classicInst = mount(SessionTranscript, { ...baseProps, classic: true })
  try {
    const tree = classicInst.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-time-sep').length, 1, 'classic DSH transcript keeps the opening time separator')
    assert.equal(all(tree, n => n.props?.className === 'bt-umsg').length, 0, 'classic DSH user prompt does not render DS Bot bubble')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-user-bubble').length, 1, 'classic DSH user prompt renders soft-tinted DSH bubble')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-user-actions').length, 1, 'classic DSH user prompt provides hover action bar')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-asst').length, 1, 'classic DSH assistant reply renders unboxed editorial container')
    assert.equal(all(tree, n => n.type === 'markdown').length, 1, 'classic DSH assistant reply renders MarkdownText directly without Bot Bubbles')
    assert.equal(all(tree, n => n.type === 'bubbles').length, 0, 'classic DSH assistant reply does not wrap prose in DS Bot Bubbles')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-asst-actions').length, 1, 'classic DSH assistant reply renders subtle tail action bar')
    assert.equal(all(tree, n => String(n.props?.className ?? '').includes('dsb-dsh-asst-time')).length, 0, 'classic DSH assistant bubble drops the per-message clock')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-user-stack' && typeof n.props?.title === 'string').length, 1, 'classic DSH user stack keeps exact time as title tooltip')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-user-bubble' && n.props?.title !== undefined).length, 0, 'classic DSH user bubble does not duplicate the timestamp title')
    const [classicAsst] = all(tree, n => n.props?.className === 'dsb-dsh-asst')
    assert.ok(classicAsst, 'classic DSH assistant container exists')
    assert.equal(classicAsst.props.title, undefined, 'classic DSH assistant container does not title over its action buttons')
    const [classicAsstBody] = all(tree, n => n.props?.className === 'dsb-dsh-asst-body')
    assert.ok(classicAsstBody, 'classic DSH assistant body exists')
    assert.equal(typeof classicAsstBody.props.title, 'string', 'classic DSH assistant body keeps exact time as title tooltip')
    assert.match(classicAsstBody.props.title, /\d{4}.*\d{1,2}:\d{2}|\d{1,2}:\d{2}/, 'classic assistant title is the precise clock label')
    assert.doesNotMatch(textOf(classicAsst), /dsb-dsh-asst-time|^\d{1,2}:\d{2}$/m, 'classic assistant shows no visible per-message clock text')
    assert.equal(classicAsstBody.props.title.includes('undefined'), false, 'classic assistant title has no undefined leak')
  } finally {
    classicInst.unmount()
  }

  // Classic reply without a finite row.time must not hang a title at all.
  {
    const noTimeSnapshot = {
      type: 'snapshot',
      header: { id: 'agent-s1', cwd: '/repo' },
      cursor: 3,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
        { type: 'event', event: { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'No-time reply' }] } } } },
        { type: 'event', event: { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'done' } } } },
      ],
    }
    const { log: noTimeLog } = applyFrame(emptyLog(), noTimeSnapshot)
    const noTimeInst = mount(SessionTranscript, { ...baseProps, log: noTimeLog, classic: true })
    try {
      const noTimeTree = noTimeInst.render()
      const [noTimeBody] = all(noTimeTree, n => n.props?.className === 'dsb-dsh-asst-body')
      assert.ok(noTimeBody, 'classic DSH no-time assistant body exists')
      assert.equal(noTimeBody.props.title, undefined, 'classic assistant without row.time hangs no title')
    } finally {
      noTimeInst.unmount()
    }
  }

  // Classic mode inserts the same 30-minute separator before the first visible row after a gap.
  {
    const t0 = 1_700_000_000_000
    const gapMs = 45 * 60 * 1000
    const gapSnapshot = {
      type: 'snapshot',
      header: { id: 'agent-s2', cwd: '/repo' },
      cursor: 8,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: t0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'First' }] } } },
        { type: 'event', event: { type: 'turn/start', seq: 2, time: t0 + 1000, data: { turn: 1 } } },
        { type: 'event', event: { type: 'assistant/message', seq: 3, time: t0 + 2000, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Reply one' }] } } } },
        { type: 'event', event: { type: 'turn/end', seq: 4, time: t0 + 3000, data: { turn: 1, reason: { kind: 'done' } } } },
        { type: 'event', event: { type: 'user/message', seq: 5, time: t0 + gapMs, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Second' }] } } },
        { type: 'event', event: { type: 'turn/start', seq: 6, time: t0 + gapMs + 1000, data: { turn: 2 } } },
        { type: 'event', event: { type: 'assistant/message', seq: 7, time: t0 + gapMs + 2000, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'Reply two' }] } } } },
        { type: 'event', event: { type: 'turn/end', seq: 8, time: t0 + gapMs + 3000, data: { turn: 2, reason: { kind: 'done' } } } },
      ],
    }
    const { log: gapLog } = applyFrame(emptyLog(), gapSnapshot)
    const gapInst = mount(SessionTranscript, { ...baseProps, sessionId: 'agent-s2', log: gapLog, classic: true })
    try {
      const gapTree = gapInst.render()
      assert.equal(all(gapTree, n => n.props?.className === 'bt-time-sep').length, 2, 'classic DSH transcript keeps opening and 45-minute time separators')
    } finally {
      gapInst.unmount()
    }
  }

  // Bot DM mode (classic: false): preserves iMessage date separator, DS Bot user bubble, and Bubbles.
  const botInst = mount(SessionTranscript, { ...baseProps, classic: false })
  try {
    const tree = botInst.render()
    assert.equal(all(tree, n => n.props?.className === 'bt-time-sep').length, 1, 'Bot DM keeps time separator')
    assert.equal(all(tree, n => n.props?.className === 'bt-umsg').length, 1, 'Bot DM keeps DS Bot user bubble')
    assert.equal(all(tree, n => n.type === 'bubbles').length, 1, 'Bot DM keeps DS Bot assistant Bubbles')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-asst').length, 0)
    assert.equal(all(tree, n => n.props?.className === 'bt-group-time').length, 0, 'Bot DM speaker head drops the inline clock')
  } finally {
    botInst.unmount()
  }
})

test('classic attachment-only prompts keep a hover time and image-only replies keep no empty action bar', () => {
  const snapshot = {
    type: 'snapshot',
    header: { id: 'agent-media', cwd: '/repo' },
    cursor: 5,
    hasMore: false,
    records: [
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 1,
          time: 1_700_000_000_000,
          data: {
            source: { kind: 'user' },
            content: [{ type: 'image', attachment: { attachmentId: 'att-user-img', name: 'in.png', width: 20, height: 20 } }],
          },
        },
      },
      { type: 'event', event: { type: 'turn/start', seq: 2, time: 1_700_000_001_000, data: { turn: 1 } } },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: 3,
          time: 1_700_000_002_000,
          data: {
            turn: 1,
            step: 1,
            message: { content: [{ type: 'image', attachment: { attachmentId: 'att-asst-img', name: 'out.png', width: 20, height: 20 } }] },
          },
        },
      },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: 1_700_000_003_000, data: { turn: 1, reason: { kind: 'done' } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const inst = mount(SessionTranscript, {
    log,
    sessionId: 'agent-media',
    bot: undefined,
    roster: { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: {} },
    actions: {},
    classic: true,
  })
  try {
    const tree = inst.render()
    const [stack] = all(tree, n => n.props?.className === 'dsb-dsh-user-stack')
    assert.ok(stack, 'classic attachment-only user row renders its stack')
    assert.equal(typeof stack.props.title, 'string', 'classic attachment-only user row keeps exact time as hover title')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-user-actions').length, 0, 'classic attachment-only user row renders no empty action bar')
    const [asstBody] = all(tree, n => n.props?.className === 'dsb-dsh-asst-body')
    assert.ok(asstBody, 'classic image-only assistant reply renders its body')
    assert.equal(typeof asstBody.props.title, 'string', 'classic image-only assistant reply keeps exact time as hover title')
    assert.equal(all(tree, n => n.props?.className === 'dsb-dsh-asst-actions').length, 0, 'classic image-only assistant reply renders no empty action bar')
  } finally {
    inst.unmount()
  }
})

test('buildSessionRows preserves closed/superseded ask_user and show_view cards in hidden Bot-to-Bot turns (#2242)', () => {
  const snapshot = {
    type: 'snapshot',
    header: { id: 'writer', cwd: '/repo' },
    cursor: 14,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 2 } } },
      { type: 'event', event: { type: 'step/start', seq: 2, time: 1001, data: { turn: 2, step: 1 } } },
      // Regular tool in a hidden Bot-to-Bot turn must stay hidden.
      { type: 'event', event: { type: 'tool/call', seq: 3, time: 1002, data: { turn: 2, step: 1, callId: 'c-bash', name: 'bash', arguments: { command: 'ls' } } } },
      { type: 'event', event: { type: 'tool/result', seq: 4, time: 1003, data: { turn: 2, step: 1, callId: 'c-bash', message: { content: [{ type: 'text', text: 'ok' }] } } } },
      // Closed/superseded ask_user in hidden turn must be kept and settled without INTERRUPTED_ERROR.
      { type: 'event', event: { type: 'tool/call', seq: 5, time: 1004, data: { turn: 2, step: 1, callId: 'c-ask-closed', name: 'ask_user', arguments: { question: 'Pick a name?', options: [{ label: 'Alpha' }] } } } },
      { type: 'event', event: { type: 'tool/result', seq: 6, time: 1005, data: { turn: 2, step: 1, callId: 'c-ask-closed', message: { content: [{ type: 'text', text: 'The question is on screen.' }] } } } },
      // Still-open (unclosed) ask_user in hidden turn stays out of transcript (rendered in dock).
      { type: 'event', event: { type: 'tool/call', seq: 7, time: 1006, data: { turn: 2, step: 1, callId: 'c-ask-open', name: 'ask_user', arguments: { question: 'Still open?', options: [{ label: 'Yes' }] } } } },
      { type: 'event', event: { type: 'tool/result', seq: 8, time: 1007, data: { turn: 2, step: 1, callId: 'c-ask-open', message: { content: [{ type: 'text', text: 'The question is on screen.' }] } } } },
      // Closed show_view dispatched via PTC inside a hidden turn (parent run_code skipped).
      { type: 'event', event: { type: 'tool/call', seq: 9, time: 1008, data: { turn: 2, step: 1, callId: 'c-ptc-root', name: 'run_code', arguments: { code: 'show_view(...)' } } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', seq: 10, time: 1009, data: { parentCallId: 'c-ptc-root', rootCallId: 'c-ptc-root', subCallId: 'c-view-closed', name: 'show_view', arguments: { title: 'Pick view', view: {} } } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 11, time: 1010, data: { parentCallId: 'c-ptc-root', rootCallId: 'c-ptc-root', subCallId: 'c-view-closed', name: 'show_view', content: [{ type: 'text', text: 'The view is on screen.' }], isError: false } } },
      // Paginated PTC closed show_view where dispatch-start fell before the loaded window.
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 12, time: 1011, data: { parentCallId: 'c-ptc-older', rootCallId: 'c-ptc-older', subCallId: 'c-view-paged', name: 'show_view', arguments: { title: 'Earlier view', view: {} }, content: [{ type: 'text', text: 'The view is on screen.' }], isError: false } } },
      { type: 'event', event: { type: 'step/end', seq: 13, time: 1012, data: { turn: 2, step: 1 } } },
      { type: 'event', event: { type: 'turn/end', seq: 14, time: 1013, data: { turn: 2, reason: { kind: 'completed' } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const roster = {
    exchangeTurns: { writer: [2] },
    closedCards: {
      writer: {
        'c-ask-closed': 'dismissed',
        'c-view-closed': 'dismissed',
        'c-view-paged': 'replied',
      },
    },
  }
  const rows = buildSessionRows(log, { roster, sessionId: 'writer' })
  const toolRows = rows.filter(r => r.kind === 'tool')
  assert.deepEqual(plain(toolRows.map(r => r.block.callId)), ['c-ask-closed', 'c-view-closed', 'c-view-paged'])
  for (const row of toolRows) {
    assert.equal(row.block.phase, 'result', `${row.block.callId} must settle as result`)
    assert.equal(row.block.isError, false, `${row.block.callId} must not be marked INTERRUPTED_ERROR on step/turn end`)
  }
})

test('calls that share a short call id keep a row each, in the order they ran', () => {
  const events = []
  const add = (type, data) => events.push({ type: 'event', event: { type, seq: events.length + 1, time: 1000 + events.length, data } })
  const call = (turn, step, args) => {
    add('step/start', { turn, step })
    add('assistant/message', { turn, step, message: { content: [{ type: 'tool-call', id: 'call_0', name: 'show_view', arguments: args }] } })
    add('tool/call', { turn, step, callId: 'call_0', name: 'show_view', arguments: args })
    add('tool/result', { turn, step, message: { toolCallId: 'call_0', content: [{ type: 'text', text: 'The view is on screen.' }] } })
    add('step/end', { turn, step })
  }
  add('turn/start', { turn: 1 })
  call(1, 1, { title: 'First' })
  call(1, 2, { title: 'Second' })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  add('turn/start', { turn: 2 })
  call(2, 1, { title: 'Third' })
  add('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const { log } = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 'writer', cwd: '/repo' }, cursor: events.length, hasMore: false, records: events })
  const tools = buildSessionRows(log, { sessionId: 'writer' }).filter(row => row.kind === 'tool')
  assert.deepEqual(plain(tools.map(row => [row.turn, row.block.step, JSON.parse(row.block.argsRaw).title, row.phase])), [
    [1, 1, 'First', 'result'], [1, 2, 'Second', 'result'], [2, 1, 'Third', 'result'],
  ])
  assert.deepEqual(plain(tools.map(row => row.key)), ['call:call_0', 'call:call_0@1.2', 'call:call_0@2.1'])
  // A waiting form or an approval is found by call id, so only the newest call answers to it.
  assert.deepEqual(plain(tools.map(row => [row.callId, row.block.callId, row.block.modelCallId])), [
    ['call_0@1.1', 'call_0@1.1', 'call_0'], ['call_0@1.2', 'call_0@1.2', 'call_0'], ['call_0', 'call_0', null],
  ])
  assert.deepEqual(plain(tools.map(row => row.block.callSeq)), events.filter(({ event }) => event.type === 'tool/call').map(({ event }) => event.seq))
})

test('scripts that share a call id keep their own calls', () => {
  const events = []
  const add = (type, data) => events.push({ type: 'event', event: { type, seq: events.length + 1, time: 1000 + events.length, data } })
  const script = (turn, names) => {
    add('turn/start', { turn })
    add('step/start', { turn, step: 1 })
    add('tool/call', { turn, step: 1, callId: 'call_0', name: 'run_code', arguments: { code: `script ${turn}` } })
    for (const [index, name] of names.entries()) {
      const ids = { rootCallId: 'call_0', parentCallId: 'call_0', subCallId: `call_0:ptc:${index + 1}`, name, arguments: { turn } }
      add('tool/ptc-dispatch-start', ids)
      add('tool/ptc-dispatch', { ...ids, content: [{ type: 'text', text: `${name} ${turn}` }] })
    }
    add('tool/result', { turn, step: 1, message: { toolCallId: 'call_0', content: [{ type: 'text', text: 'done' }] } })
    add('step/end', { turn, step: 1 })
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const rowsOf = () => {
    const { log } = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 'writer', cwd: '/repo' }, cursor: events.length, hasMore: false, records: events })
    return buildSessionRows(log, { sessionId: 'writer' }).filter(row => row.kind === 'tool')
  }
  script(1, ['request_connector', 'request_secret'])
  const alone = plain(rowsOf()[0].block.subCalls)
  script(2, ['request_connector'])
  const [first, second, ...more] = rowsOf()
  assert.equal(more.length, 0)
  // What the first script asked stays with it, with the time a form is known by.
  assert.deepEqual(plain(first.block.subCalls.map(call => [call.name, call.callId, call.modelCallId, call.callTime, call.content[0].text])), [
    ['request_connector', 'call_0:ptc:1@1.1', 'call_0:ptc:1', alone[0].callTime, 'request_connector 1'],
    // The second script did not use this id.
    ['request_secret', 'call_0:ptc:2', null, alone[1].callTime, 'request_secret 1'],
  ])
  assert.deepEqual(plain(second.block.subCalls.map(call => [call.callId, call.modelCallId, call.content[0].text])), [['call_0:ptc:1', null, 'request_connector 2']])
  assert.notEqual(second.block.subCalls[0].callTime, alone[0].callTime)
})

test('a call cut off with its turn keeps its row when a later turn uses its id', () => {
  const events = []
  const add = (type, data) => events.push({ type: 'event', event: { type, seq: events.length + 1, time: 1000 + events.length, data } })
  for (const turn of [1, 2]) {
    add('turn/start', { turn })
    add('step/start', { turn, step: 1 })
    add('tool/call', { turn, step: 1, callId: 'call_0', name: 'show_view', arguments: { title: `View ${turn}` } })
    if (turn === 1) add('turn/end', { turn, reason: { kind: 'interrupted' } })
  }
  const { log } = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 'writer', cwd: '/repo' }, cursor: events.length, hasMore: false, records: events })
  const tools = buildSessionRows(log, { sessionId: 'writer' }).filter(row => row.kind === 'tool')
  assert.deepEqual(plain(tools.map(row => [row.turn, row.block.callId, JSON.parse(row.block.argsRaw).title])), [[1, 'call_0@1.1', 'View 1'], [2, 'call_0', 'View 2']])
})

test('results whose calls are before the window keep an id each when the id comes back', () => {
  const events = []
  const add = (type, data) => events.push({ type: 'event', event: { type, seq: events.length + 41, time: 1000 + events.length, data } })
  add('tool/result', { turn: 1, message: { toolCallId: 'call_0', content: [{ type: 'text', text: 'The view is on screen.' }] } })
  add('turn/start', { turn: 2 })
  add('step/start', { turn: 2, step: 1 })
  add('tool/call', { turn: 2, step: 1, callId: 'call_0', name: 'show_view', arguments: { title: 'View' } })
  const { log } = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 'writer', cwd: '/repo' }, cursor: 44, hasMore: true, records: events })
  const ids = plain(buildSessionRows(log, { sessionId: 'writer' }).filter(row => row.kind === 'tool').map(row => row.block.callId))
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(ids.at(-1), 'call_0')
  assert.ok(ids.every(id => !id.includes('undefined')), ids.join(' '))
})

test('a call in a hidden turn takes its id from the card drawn earlier', () => {
  const events = []
  const add = (type, data) => events.push({ type: 'event', event: { type, seq: events.length + 1, time: 1000 + events.length, data } })
  for (const turn of [1, 2]) {
    add('turn/start', { turn })
    add('step/start', { turn, step: 1 })
    add('tool/call', { turn, step: 1, callId: 'call_0', name: 'show_view', arguments: { title: `View ${turn}` } })
    add('tool/result', { turn, step: 1, message: { toolCallId: 'call_0', content: [{ type: 'text', text: 'The view is on screen.' }] } })
    add('step/end', { turn, step: 1 })
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const { log } = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 'writer', cwd: '/repo' }, cursor: events.length, hasMore: false, records: events })
  const tools = buildSessionRows(log, { roster: { exchangeTurns: { writer: [2] } }, sessionId: 'writer' }).filter(row => row.kind === 'tool')
  assert.deepEqual(plain(tools.map(row => [row.key, row.block.callId, JSON.parse(row.block.argsRaw).title])), [['call:call_0', 'call_0@1.1', 'View 1']])
})

test('createTeam rescues unsubmitted question drafts on external question removal and avoids double roster.set on revision change', async () => {
  let stateCalls = 0
  let rosterRenders = 0
  let intervalFn = null
  const prevSetInterval = sandbox.setInterval
  const prevClearInterval = sandbox.clearInterval
  sandbox.setInterval = (fn) => { intervalFn = fn; return 1 }
  sandbox.clearInterval = () => {}
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      stateCalls += 1
      if (stateCalls === 1) {
        return {
          revision: 1,
          modelsKey: 'm1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['b1'] }],
          rooms: [],
          prefs: {},
          questions: { b1: { id: 'q1', callId: 'c1', question: 'Thoughts?' } },
          speech: false,
        }
      }
      return {
        revision: 2,
        modelsKey: 'm1',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', parts: ['b1'] }],
        rooms: [],
        prefs: {},
        questions: {},
        speech: true,
      }
    }
    return {}
  }

  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    const Probe = () => {
      rosterRenders += 1
      const roster = team.hooks.useRoster(s => s)
      const rescued = team.hooks.useRescuedDrafts(s => s)
      return react.createElement('div', { roster, rescued })
    }
    const probe = mount(Probe, {})
    probe.render()
    rosterRenders = 0

    // User types a custom answer into question q1 before the question is superseded/cancelled.
    team.actions.noteQuestionDraft({ kind: 'ask_user', id: 'q1', sessionId: 'b1', text: 'My half-typed custom answer' })
    assert.equal(team.actions.readQuestionDraft('ask_user', 'q1'), 'My half-typed custom answer')

    // Next poll advances revision (q1 disappears) AND changes live field `speech`.
    intervalFn()
    await tick()
    await tick()
    const props = probe.render().props
    assert.equal(plain(props.rescued).b1, 'My half-typed custom answer', 'question draft is rescued when question vanishes externally')
    assert.equal(plain(props.roster).revision, 2)
    assert.equal(plain(props.roster).speech, true)
    assert.equal(rosterRenders, 1, 'revision change with live field update must commit roster once')

    team.actions.consumeRescuedDraft('b1', 'b1', 'My half-typed custom answer')
    assert.equal(plain(probe.render().props.rescued).b1, undefined)
    probe.unmount()
  } finally {
    stop()
    sandbox.setInterval = prevSetInterval
    sandbox.clearInterval = prevClearInterval
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
})

test('buildSessionRows keeps committed row objects identical across 50 stream chunks and rebuilds only on real changes', () => {
  // A committed history of two turns, then one active attempt streaming text chunks.
  const history = {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 6,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'first question' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 1002, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'first answer' }] } } } },
      { type: 'event', event: { type: 'turn/end', seq: 4, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } } },
      { type: 'event', event: { type: 'turn/start', seq: 5, time: 1100, data: { turn: 2 } } },
      { type: 'event', event: { type: 'user/message', seq: 6, time: 1101, data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: 'second question' }] } } },
    ],
  }
  const roster = { bots: [], byId: {}, roomsById: {}, prefs: {}, exchangeTurns: {} }
  let log = applyFrame(emptyLog(), history).log
  const committedCount = buildSessionRows(log, { roster, sessionId: 's1' }).length

  const start = { type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-1', revision: 1, turn: 2, step: 1, startedAfterSeq: 6 } }
  log = applyFrame(log, start).log
  let revision = 1
  let index = 0
  const chunkFrame = (chunk) => {
    revision += 1
    const frame = { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision, index, time: 2000 + revision, chunk } }
    index += 1
    return frame
  }

  // 50 text chunks of one growing text block (block-start once, then deltas). The
  // writing row only appears once real text exists, so the baseline builds after word0.
  log = applyFrame(log, chunkFrame({ type: 'block-start', index: 0, blockType: 'text' })).log
  assert.equal(buildSessionRows(log, { roster, sessionId: 's1' }).length, committedCount, 'an empty text block renders no writing row yet')
  log = applyFrame(log, chunkFrame({ type: 'text-delta', index: 0, text: 'word0 ' })).log
  const first = buildSessionRows(log, { roster, sessionId: 's1' })
  assert.equal(first.length, committedCount + 1, 'the live writing row trails the committed rows')
  const committed = first.slice(0, committedCount)
  let live = first.at(-1)
  assert.equal(live.streaming, true)
  assert.equal(live.key, 'writing:att-1')

  let drift = 0
  for (let piece = 1; piece < 50; piece += 1) {
    log = applyFrame(log, chunkFrame({ type: 'text-delta', index: 0, text: `word${piece} ` })).log
    const rows = buildSessionRows(log, { roster, sessionId: 's1' })
    assert.equal(rows.length, committedCount + 1)
    for (let at = 0; at < committedCount; at += 1) {
      if (rows[at] !== committed[at]) drift += 1
    }
    const current = rows.at(-1)
    if (piece === 1) {
      // The writing row itself is rebuilt per chunk; only the committed rows hold still.
      assert.notEqual(current, live)
    }
    live = current
  }
  assert.equal(drift, 0, 'every committed row object is identical across all 50 chunks')
  assert.match(live.texts[0], /word48/, 'the live row carries the whole streamed text')

  // The same rows again when the exact same log builds twice (cache hit even with no new frame).
  const again = buildSessionRows(log, { roster, sessionId: 's1' })
  for (let at = 0; at < committedCount; at += 1) assert.equal(again[at], committed[at])

  // A new events array (a real event lands) rebuilds the committed rows.
  const seq7 = { type: 'event', event: { type: 'assistant/message', seq: 7, time: 1200, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: live.texts[0] }] } } } }
  log = applyFrame(log, seq7).log
  const settled = buildSessionRows(log, { roster, sessionId: 's1' })
  assert.notEqual(settled[2], committed[2], 'a new events array invalidates the committed cache')
  assert.equal(settled.filter(row => row.kind === 'assistant').at(-1).streaming, false, 'the settled message replaces the live row')

  // The cache validates on the options: a different roster or session id never reuses rows.
  const otherRoster = { ...roster, exchangeTurns: { s1: [2] } }
  const hiddenRows = buildSessionRows(log, { roster: otherRoster, sessionId: 's1' })
  assert.equal(hiddenRows.some(row => row.kind === 'assistant' && row.turn === 2), false, 'hidden exchange turn rows vanish under a changed roster')
  assert.equal(hiddenRows.length, settled.length - 1, 'only the hidden assistant row drops out')
  const otherSession = buildSessionRows(log, { roster, sessionId: 'elsewhere' })
  assert.equal(otherSession.length, settled.length, 'another session id builds fresh rows')
  for (let at = 0; at < committedCount; at += 1) assert.notEqual(otherSession[at], committed[at], 'rows differ under another session id')
  // ...and the original cache entry still serves the original caller afterwards.
  const backAgain = buildSessionRows(log, { roster, sessionId: 's1' })
  assert.equal(backAgain[0], settled[0], 'the original entry survives foreign lookups')
})

test('createTeam followWork marks activeRooms running before member turns start and clears once idle', async () => {
  const prevSetInterval = sandbox.setInterval
  const prevClearInterval = sandbox.clearInterval
  let pollStep = 0
  let intervalFn = null
  sandbox.setInterval = (fn) => { intervalFn = fn; return 1 }
  sandbox.clearInterval = () => {}
  sandbox.__testCall = async (endpoint) => {
    if (endpoint !== 'state') return {}
    pollStep += 1
    if (pollStep === 1) {
      return {
        revision: 1,
        liveKey: 'ar-1',
        bots: [{ id: 'b1', name: 'Bot', sessionId: 'b1' }],
        rooms: [{ id: 'r1', name: 'Group', sessionId: 'r1', members: ['b1'] }],
        work: { bots: {}, rooms: {}, activeRooms: ['r1'], approvals: [] },
      }
    }
    return {
      revision: 1,
      unchanged: true,
      liveKey: 'ar-2',
      work: { bots: {}, rooms: {}, activeRooms: [], approvals: [] },
    }
  }
  const team = createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    assert.equal(team.snapshots.status().get('r1')?.running, true, 'active round with empty member work must mark group running')
    intervalFn()
    await tick()
    await tick()
    assert.equal(team.snapshots.status().get('r1')?.running, false, 'idle/paused group must clear running')
  } finally {
    stop()
    sandbox.setInterval = prevSetInterval
    sandbox.clearInterval = prevClearInterval
    sandbox.__testCall = async () => ({})
    fetchCtrl.reset()
  }
})

test('SessionTranscript hides non-Bot/MCP tool cards and compaction in Bot DM mode while keeping them in Classic Agent mode', () => {
  const T0 = 1_700_000_000_000
  const T_LATER = T0 + 45 * 60 * 1000
  const snapshot = {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 16,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 1, time: T0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'check github issues' }] } } },
      // Compaction checkpoint + settled MCP/shell/custom/orphan tools sitting 45m after the user message.
      { type: 'event', event: { type: 'compaction/summary', seq: 2, time: T_LATER - 5000, data: { compactionId: 'cmp-1', summary: 'Condensed context.', shadowedItemCount: 8 } } },
      { type: 'event', event: { type: 'user/message', seq: 3, time: T_LATER - 4000, surfaceOp: 'replace', data: { source: { kind: 'compact-checkpoint', compactionId: 'cmp-1', itemCount: 8 }, content: [{ type: 'text', text: 'checkpoint' }] } } },
      { type: 'event', event: { type: 'turn/start', seq: 4, time: T_LATER, data: { turn: 1 } } },
      { type: 'event', event: { type: 'tool/call', seq: 5, time: T_LATER + 100, data: { turn: 1, step: 1, callId: 'mcp-1', name: 'mcp__github__search_issues', arguments: '{"query":"bot_remember"}' } } },
      { type: 'event', event: { type: 'tool/result', seq: 6, time: T_LATER + 200, data: { turn: 1, step: 1, message: { toolCallId: 'mcp-1', isError: true, content: [{ type: 'text', text: 'Error' }] } } } },
      { type: 'event', event: { type: 'tool/call', seq: 7, time: T_LATER + 300, data: { turn: 1, step: 1, callId: 'prep-1', name: 'prepare_ds_bot_issue', arguments: '{"title":"bug"}' } } },
      { type: 'event', event: { type: 'tool/result', seq: 8, time: T_LATER + 400, data: { turn: 1, step: 1, message: { toolCallId: 'prep-1', isError: false, content: [{ type: 'text', text: 'drafted' }] } } } },
      // Orphan tool/result whose tool/call fell before the page window.
      { type: 'event', event: { type: 'tool/result', seq: 9, time: T_LATER + 500, data: { turn: 1, step: 1, message: { toolCallId: 'orphan-1', isError: false, content: [{ type: 'text', text: 'stale' }] } } } },
      // PTC run_code dispatching BOTH a hidden MCP tool AND a visible Bot tool (`ask_user`).
      { type: 'event', event: { type: 'tool/call', seq: 10, time: T_LATER + 600, data: { turn: 1, step: 2, callId: 'ptc-mix', name: 'run_code', arguments: '{"code":"..."}' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', seq: 11, time: T_LATER + 610, data: { turn: 1, parentCallId: 'ptc-mix', rootCallId: 'ptc-mix', subCallId: 'sub-mcp', name: 'mcp__github__get_me', arguments: '{}' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 12, time: T_LATER + 620, data: { turn: 1, parentCallId: 'ptc-mix', rootCallId: 'ptc-mix', subCallId: 'sub-mcp', name: 'mcp__github__get_me', isError: false, content: [] } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', seq: 13, time: T_LATER + 630, data: { turn: 1, parentCallId: 'ptc-mix', rootCallId: 'ptc-mix', subCallId: 'sub-ask', name: 'ask_user', arguments: '{"question":"Submit?"}' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', seq: 14, time: T_LATER + 640, data: { turn: 1, parentCallId: 'ptc-mix', rootCallId: 'ptc-mix', subCallId: 'sub-ask', name: 'ask_user', isError: false, content: [] } } },
      { type: 'event', event: { type: 'tool/result', seq: 15, time: T_LATER + 650, data: { turn: 1, step: 2, message: { toolCallId: 'ptc-mix', isError: false, content: [{ type: 'text', text: 'ok' }] } } } },
      { type: 'event', event: { type: 'assistant/message', seq: 16, time: T_LATER + 700, data: { turn: 1, step: 3, message: { content: [{ type: 'text', text: 'Draft ready.' }] } } } },
    ],
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const bot = { id: 'b1', name: 'Chief', color: 'blue' }
  const roster = {
    bots: [bot],
    byId: { b1: bot },
    rooms: [],
    roomsById: {},
    prefs: { layout: 'flat' },
    exchangeTurns: {},
  }

  // Bot DM mode (classic: false): no raw tool cards, no compaction pill, no run_code wrapper,
  // flat SpeakerHead still lands on the assistant reply (not stolen by hidden tools), and ask_user renders via ToolCell.
  const botInst = mount(SessionTranscript, {
    log,
    sessionId: 'b1',
    bot,
    roster,
    actions: {},
    classic: false,
  })
  try {
    const tree = botInst.render()
    const rendered = textOf(tree)
    assert.equal(all(tree, n => n.props?.className === 'dsb-tool').length, 0, 'Bot DM renders zero raw GenericToolCards')
    assert.equal(all(tree, n => n.props?.className === 'dsb-compaction').length, 0, 'Bot DM hides compaction checkpoints')
    assert.doesNotMatch(rendered, /mcp__github__search_issues|prepare_ds_bot_issue|mcp__github__get_me|run_code|orphan-1|compacted/)
    assert.equal(all(tree, n => n.type === 'bot-tool-cell' && n.props?.toolName === 'ask_user').length, 1, 'PTC nested Bot tool still renders via ToolCell')
    assert.equal(all(tree, n => n.props?.className === 'bt-group-name').length, 1, 'flat-layout SpeakerHead renders once on the assistant reply')
    assert.match(rendered, /Draft ready\./)
    // Time separators: 1 before user message (T0) + 1 before the first visible row after 45m gap (ptc-mix with ask_user).
    assert.equal(all(tree, n => n.props?.className === 'bt-time-sep').length, 2, 'hidden compaction and non-Bot tools do not add extra time separators')
  } finally {
    botInst.unmount()
  }

  // Classic Agent mode (classic: true): retains full developer tool cards and compaction checkpoints.
  const classicInst = mount(SessionTranscript, {
    log,
    sessionId: 'b1',
    bot: undefined,
    roster,
    actions: {},
    classic: true,
  })
  try {
    const tree = classicInst.render()
    const rendered = textOf(tree)
    assert.equal(all(tree, n => n.props?.className === 'dsb-compaction').length, 1, 'Classic Agent keeps compaction checkpoints')
    assert.ok(all(tree, n => n.props?.className === 'dsb-tool').length >= 4, 'Classic Agent renders raw tool cards')
    assert.match(rendered, /mcp__github__search_issues/)
    assert.match(rendered, /prepare_ds_bot_issue/)
    assert.match(rendered, /run_code/)
  } finally {
    classicInst.unmount()
  }
})

test('SessionTranscript reply watermark ignores Load earlier prepends and only notifies on live tail replies', () => {
  const msg = (seq, text = 'reply') => ({ kind: 'assistant', seq, texts: [text] })

  // Pure helper contract: initial snapshot establishes baseline with 0 arrivals;
  // prepending older rows (seq <= maxSeq) reports 0; live tail row (seq > maxSeq) reports +1.
  const pre = advanceReplyWatermark({ sessionId: null, maxSeq: null }, 's1', false, [])
  assert.equal(pre.added, 0)
  const init = advanceReplyWatermark(pre.next, 's1', true, [msg(10), msg(20)])
  assert.equal(init.added, 0)
  assert.equal(init.next.maxSeq, 20)
  const paged = advanceReplyWatermark(init.next, 's1', true, [msg(2), msg(4), msg(10), msg(20)])
  assert.equal(paged.added, 0)
  const live = advanceReplyWatermark(paged.next, 's1', true, [msg(2), msg(4), msg(10), msg(20), msg(25)])
  assert.equal(live.added, 1)
  assert.equal(live.next.maxSeq, 25)

  // Real SessionTranscript lifecycle with addPage (Load earlier) + applyFrame (live tail arrival)
  const bot = { id: 'b1', name: 'Helper', sessionId: 'b1', parts: [] }
  const roster = { bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, prefs: {} }
  const arrivals = []
  const actions = { noteReplyArrival: (sid, delta) => arrivals.push([sid, delta]) }

  let { log } = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 11,
    hasMore: true,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 10, time: 2000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 11, time: 2100, data: { turn: 5, step: 1, message: { content: [{ type: 'text', text: 'initial reply' }] } } } },
    ],
  })
  const inst = mount(SessionTranscript, { log, sessionId: 'b1', bot, roster, actions, classic: false })
  try {
    inst.render()
    assert.deepEqual(arrivals, [], 'opening snapshot must not report new arrivals')

    // Prepend an earlier history page (seq 1..2 < 11) via addPage (Load earlier)
    log = addPage(log, {
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'older q' }] } } },
        { type: 'event', event: { type: 'assistant/message', seq: 2, time: 1100, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'older reply' }] } } } },
      ],
    })
    inst.render({ log, sessionId: 'b1', bot, roster, actions, classic: false })
    assert.deepEqual(arrivals, [], 'Load earlier prepended replies must NOT trigger new-message arrivals')

    // Live reply arrives at the tail (seq 12 > 11)
    ;({ log } = applyFrame(log, {
      type: 'event',
      event: { type: 'assistant/message', seq: 12, time: 3000, data: { turn: 6, step: 1, message: { content: [{ type: 'text', text: 'live reply' }] } } },
    }))
    inst.render({ log, sessionId: 'b1', bot, roster, actions, classic: false })
    assert.deepEqual(arrivals, [['b1', 1]], 'live tail reply must report exactly +1 arrival')
  } finally {
    inst.unmount()
  }
})

test('W3 gap-fill backfill, historyReloaded full reload, and resume snapshot replay do not inflate replyCount', async () => {
  fetchCtrl.reset()
  const origCall = sandbox.__testCall
  const asst = (seq, text) => ({ type: 'assistant/message', seq, time: seq * 100, data: { turn: seq, step: 1, message: { content: [{ type: 'text', text }] } } })
  const user = (seq, text) => ({ type: 'user/message', seq, time: seq * 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })

  let gapMode = 'bridge'
  sandbox.__testCall = async (name, body) => {
    if (name === 'session-page' && body.beforeSeq === 13) {
      if (gapMode === 'fail') throw new Error('gap page failed')
      return { records: [11, 12].map(seq => ({ type: 'event', event: asst(seq, `backfilled gap ${seq}`) })), hasMore: true }
    }
    return { records: [], hasMore: false }
  }

  const bot = { id: 'b1', name: 'Helper', sessionId: 'b1', parts: [] }
  const roster = {
    ready: true,
    bots: [bot],
    byId: { b1: bot },
    rooms: [],
    roomsById: {},
    questions: {},
    views: {},
    exchangeTurns: {},
    prefs: {},
  }
  let replyCount = 0
  const arrivals = []
  const team = {
    actions: {
      noteSent() {},
      noteLive() {},
      noteCards() {},
      noteTurnTime() {},
      noteReplyArrival: (sid, delta) => {
        arrivals.push([sid, delta])
        replyCount += delta
      },
      send: async () => {},
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useCards: select => select({}),
      useHeldCards: select => select({}),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: () => () => {} },
  }

  const inst = mount(Chat, { sessionId: 'b1', team })
  try {
    inst.render()
    await tick()

    // 1. Opening snapshot (seq 6..10) establishes baseline with 0 arrivals.
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 10, hasMore: true,
      records: [6, 7, 8, 9, 10].map(seq => ({ type: 'event', event: asst(seq, `init ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    inst.render()
    assert.equal(replyCount, 0, 'opening snapshot must not increase replyCount')

    // 2. bot/stale resync with forward gap where opening has ONLY user events (seq 13..15)
    //    and fillGap asynchronously backfills older assistant events (seq 11..12).
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale cursor' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 15, hasMore: true,
      records: [13, 14, 15].map(seq => ({ type: 'event', event: user(seq, `u ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    await tick()
    inst.render()
    assert.equal(replyCount, 0, 'resync snapshot and fillGap backfilled assistant rows must not increase replyCount')

    // 3. A genuine live tail reply after gap fill (seq 16) DOES increase replyCount by +1.
    fetchCtrl.latest().push('frame', { type: 'event', event: asst(16, 'live after gap') })
    await tick()
    inst.render()
    assert.equal(replyCount, 1, 'live tail reply after gap fill must increment replyCount by 1')

    // 4. Reconnect snapshot replay covering already-seen seqs (14..16) must not double-count.
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 16, hasMore: true,
      records: [14, 15, 16].map(seq => ({ type: 'event', event: asst(seq, `replay ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    inst.render()
    assert.equal(replyCount, 1, 'reconnect snapshot replay must not increase replyCount')

    // 5. bot/stale with failed fillGap -> fallbackToOpening sets historyReloaded: true (must not increase replyCount).
    gapMode = 'fail'
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'stale again' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 22, hasMore: true,
      records: [20, 21, 22].map(seq => ({ type: 'event', event: asst(seq, `reloaded ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    await tick()
    inst.render()
    assert.equal(replyCount, 1, 'historyReloaded fallbackToOpening must not increase replyCount')

    // 6. bot/stale with rewound cursor (cursor 4 < 22, historyReloaded: true) resets watermark cleanly without increasing replyCount,
    //    and a subsequent live reply (seq 5) after the rewind IS counted once.
    fetchCtrl.latest().push('error', { code: 'bot/stale', message: 'rewound' })
    await tick()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot', header: { id: 'b1', cwd: '/repo' }, cursor: 4, hasMore: false,
      records: [2, 3, 4].map(seq => ({ type: 'event', event: asst(seq, `rewound ${seq}`) })),
      assistantStream: { revision: 0 },
    })
    await tick()
    inst.render()
    assert.equal(replyCount, 1, 'rewound historyReloaded snapshot must not increase replyCount')

    fetchCtrl.latest().push('frame', { type: 'event', event: asst(5, 'live after rewind') })
    await tick()
    inst.render()
    assert.equal(replyCount, 2, 'live tail reply after rewind must still increment replyCount by 1')
    assert.deepEqual(arrivals, [['b1', 1], ['b1', 1]])
  } finally {
    sandbox.__testCall = origCall
    inst.unmount()
    fetchCtrl.reset()
  }
})

test('useSessionFollow applies authoritative snapshot over buffered gapped assistant-stream frame and clears pending buffer on retry, read-only refresh, and end', () => {
  const prevRaf = sandbox.requestAnimationFrame
  const prevCancelRaf = sandbox.cancelAnimationFrame
  let nextRafId = 1
  const rafQueue = new Map()
  sandbox.requestAnimationFrame = (cb) => { const id = nextRafId++; rafQueue.set(id, cb); return id }
  sandbox.cancelAnimationFrame = (id) => { rafQueue.delete(id) }

  let emitFollow = null
  let reopens = 0
  const openFollow = (_opts, onEvent) => {
    emitFollow = onEvent
    return { close() {}, reopen() { reopens += 1 } }
  }
  const feedListeners = new Set()
  const feed = { on: fn => { feedListeners.add(fn); return () => feedListeners.delete(fn) } }
  const emitFeed = (ev, data) => { for (const fn of feedListeners) fn(ev, data) }

  let view
  const Probe = ({ readOnly = false, updatedAt = 100 }) => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true, openFollow, feed, readOnly, readOnlyUpdatedAt: updatedAt })
    return null
  }
  const inst = mount(Probe, { readOnly: false, updatedAt: 100 })
  try {
    inst.render({ readOnly: false, updatedAt: 100 })
    // 1. Initial snapshot (cursor: 1, 1 event, streamRevision: 1).
    emitFollow('frame', {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 1,
      hasMore: false,
      records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } }],
      assistantStream: { revision: 1 },
    })
    inst.render({ readOnly: false, updatedAt: 100 })
    assert.equal(view.log.cursor, 1)
    assert.equal(view.log.events.length, 1)

    // 2. Buffer a gapped assistant-stream frame (revision: 99) before rAF fires, then deliver
    //    a fresh authoritative snapshot (cursor: 5, 2 events). Snapshot MUST win without extra reopen.
    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'chunk', attemptId: 'old-att', revision: 99, index: 0, time: 150, chunk: { type: 'text-delta', index: 0, text: 'stale' } },
    })
    assert.equal(rafQueue.size, 1, 'gapped stream frame scheduled a flush')
    emitFollow('frame', {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 5,
      hasMore: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
        { type: 'event', event: { type: 'assistant/message', seq: 5, time: 200, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'fresh' }] } } } },
      ],
      assistantStream: { revision: 5 },
    })
    inst.render({ readOnly: false, updatedAt: 100 })
    assert.equal(view.log.cursor, 5, 'authoritative snapshot must not be dropped behind a buffered gapped stream frame')
    assert.equal(view.log.events.length, 2)
    assert.equal(reopens, 0, 'authoritative snapshot must not trigger a spurious reopen')
    assert.equal(rafQueue.size, 0, 'snapshot cancels scheduled stream flush')

    // 3. retry() must cancel scheduled flush and discard stale buffered assistant-stream frames.
    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'stale-retry', revision: 6, turn: 2, step: 1, startedAfterSeq: 5 },
    })
    assert.equal(rafQueue.size, 1)
    view.retry()
    assert.equal(reopens, 1)
    assert.equal(rafQueue.size, 0, 'retry() must cancel pending rAF')
    // A subsequent event must not replay the discarded stale-retry stream start.
    emitFollow('frame', { type: 'event', event: { type: 'turn/start', seq: 6, time: 210, data: { turn: 2 } } })
    inst.render({ readOnly: false, updatedAt: 100 })
    assert.equal(view.log.writing, null, 'stale buffered stream frame before retry() must not leak after retry')

    // 4. event === 'end' must cancel scheduled flush and discard stale buffered assistant-stream frames.
    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'stale-end', revision: 7, turn: 2, step: 1, startedAfterSeq: 6 },
    })
    assert.equal(rafQueue.size, 1)
    emitFollow('end', {})
    assert.equal(rafQueue.size, 0, 'event: end must cancel pending rAF')
    emitFollow('frame', { type: 'event', event: { type: 'turn/end', seq: 7, time: 220, data: { turn: 2, reason: { kind: 'done' } } } })
    inst.render({ readOnly: false, updatedAt: 100 })
    assert.equal(view.log.writing, null, 'stale buffered stream frame before end must not replay')

    // 5. Read-only feed revision and updatedAt refreshes must cancel pending rAF and discard buffered frames.
    inst.render({ readOnly: true, updatedAt: 100 })
    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'stale-ro-1', revision: 8, turn: 3, step: 1, startedAfterSeq: 7 },
    })
    assert.equal(rafQueue.size, 1)
    emitFeed('revision', { revision: 2 })
    assert.equal(reopens, 2)
    assert.equal(rafQueue.size, 0, 'read-only feed revision reopen must cancel pending rAF')

    emitFollow('frame', {
      type: 'assistant-stream',
      frame: { type: 'start', attemptId: 'stale-ro-2', revision: 9, turn: 3, step: 1, startedAfterSeq: 7 },
    })
    assert.equal(rafQueue.size, 1)
    inst.render({ readOnly: true, updatedAt: 200 })
    assert.equal(reopens, 3)
    assert.equal(rafQueue.size, 0, 'read-only updatedAt reopen must cancel pending rAF')
  } finally {
    inst.unmount()
    sandbox.requestAnimationFrame = prevRaf
    sandbox.cancelAnimationFrame = prevCancelRaf
  }
})

test('useSessionFollow flushes buffered stream frames via fallback timer while hidden/occluded and flushes immediately on visibilitychange', () => {
  const prevRaf = sandbox.requestAnimationFrame
  const prevCancelRaf = sandbox.cancelAnimationFrame
  const prevSetTimeout = sandbox.setTimeout
  const prevClearTimeout = sandbox.clearTimeout
  const prevDocHidden = sandbox.document.hidden
  const prevDocAdd = sandbox.document.addEventListener
  const prevDocRemove = sandbox.document.removeEventListener

  let nextRafId = 1
  const rafQueue = new Map()
  // Suspended rAF: callbacks are queued but never fire automatically (hidden/minimized/occluded window).
  sandbox.requestAnimationFrame = (cb) => { const id = nextRafId++; rafQueue.set(id, cb); return id }
  sandbox.cancelAnimationFrame = (id) => { rafQueue.delete(id) }

  let nextTimerId = 1
  const timers = new Map()
  sandbox.setTimeout = (cb, ms) => { const id = nextTimerId++; timers.set(id, { cb, ms }); return id }
  sandbox.clearTimeout = (id) => { timers.delete(id) }

  const visListeners = new Set()
  sandbox.document.hidden = true
  sandbox.document.addEventListener = (type, fn) => { if (type === 'visibilitychange') visListeners.add(fn) }
  sandbox.document.removeEventListener = (type, fn) => { if (type === 'visibilitychange') visListeners.delete(fn) }

  let emitFollow = null
  let reopens = 0
  const openFollow = (_opts, onEvent) => {
    emitFollow = onEvent
    return { close() {}, reopen() { reopens += 1 } }
  }

  let view
  const Probe = () => {
    view = useSessionFollow({ sessionId: 'b1', enabled: true, openFollow })
    return null
  }
  const inst = mount(Probe, {})
  try {
    inst.render()
    emitFollow('frame', {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 1,
      hasMore: false,
      records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } }],
      assistantStream: { revision: 0 },
    })
    inst.render()

    // 1. While document.hidden === true and rAF is suspended, stream frames schedule a bounded fallback timer.
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'start', attemptId: 'bg-1', revision: 1, turn: 1, step: 1, startedAfterSeq: 1 } })
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'bg-1', revision: 2, index: 0, time: 110, chunk: { type: 'block-start', index: 0, blockType: 'text' } } })
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'bg-1', revision: 3, index: 1, time: 111, chunk: { type: 'text-delta', index: 0, text: 'bg-token' } } })
    assert.equal(timers.size, 1, 'hidden stream must schedule a single bounded fallback timer')
    assert.equal(rafQueue.size, 0, 'hidden stream should not rely on suspended rAF')

    // Firing the fallback timer commits the buffered frames without rAF ever running.
    const [[tId, tEntry]] = [...timers.entries()]
    timers.delete(tId)
    tEntry.cb()
    inst.render()
    assert.ok(view.log.writing, 'fallback timer must commit buffered background stream frames')
    assert.equal(view.log.streamRevision, 3)

    // 2. When becoming visible, visibilitychange flushes pending frames immediately and cancels the timer.
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'bg-1', revision: 4, index: 2, time: 112, chunk: { type: 'text-delta', index: 0, text: '-resumed' } } })
    assert.equal(timers.size, 1)
    sandbox.document.hidden = false
    for (const fn of visListeners) fn()
    inst.render()
    assert.equal(view.log.streamRevision, 4, 'visibilitychange must flush pending stream frames immediately on becoming visible')
    assert.equal(timers.size, 0, 'visibilitychange flush must cancel pending fallback timer')

    // 3. While document.hidden === false but window is occluded (rAF suspended), fallback timer still
    //    fires to detect gaps and flush frames, while normal foreground rAF cancels the timer on frame tick.
    emitFollow('frame', { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'bg-1', revision: 99, index: 99, time: 120, chunk: { type: 'text-delta', index: 0, text: 'gap' } } })
    assert.equal(rafQueue.size, 1, 'visible window schedules rAF')
    assert.equal(timers.size, 1, 'visible window also arms fallback timer for macOS occlusion')
    const [[occId, occEntry]] = [...timers.entries()]
    timers.delete(occId)
    occEntry.cb()
    assert.equal(reopens, 1, 'fallback timer detects stream gap and triggers reopen even when rAF is suspended')
    assert.equal(rafQueue.size, 0, 'fallback flush cancels suspended rAF')
  } finally {
    inst.unmount()
    sandbox.requestAnimationFrame = prevRaf
    sandbox.cancelAnimationFrame = prevCancelRaf
    sandbox.setTimeout = prevSetTimeout
    sandbox.clearTimeout = prevClearTimeout
    if (prevDocHidden === undefined) delete sandbox.document.hidden
    else sandbox.document.hidden = prevDocHidden
    sandbox.document.addEventListener = prevDocAdd
    sandbox.document.removeEventListener = prevDocRemove
  }
})

test('reasoningStartFrom anchors live DM thinking timer to server timestamps across live stream and chat re-entry (#2656)', () => {
  const serverStart = 1_795_239_000_000
  // 1. Live stream chunks preserve server `part.time` instead of client `now`.
  let liveLog = emptyLog()
  liveLog = applyFrame(liveLog, {
    type: 'snapshot',
    header: { id: 'b1' },
    cursor: 1,
    hasMore: false,
    records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: serverStart - 500, data: { turn: 1 } } }],
    assistantStream: { revision: 0 },
  }).log
  liveLog = applyFrame(liveLog, {
    type: 'assistant-stream',
    frame: { type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 0, startedAfterSeq: 1 },
  }).log
  liveLog = applyFrame(liveLog, {
    type: 'assistant-stream',
    frame: { type: 'chunk', attemptId: 'att-1', revision: 2, index: 0, time: serverStart, chunk: { type: 'reasoning-delta', index: 0, text: 'Plan' } },
  }).log
  const firstVisitAt = reasoningStartFrom(liveLog, {}, serverStart + 9_000)
  assert.equal(firstVisitAt['att-1'], serverStart, 'live stream uses server chunk timestamp, not client now')

  // 2. Leaving and re-entering reconnects with snapshot.assistantStream.activeAttempt -> exact same server timestamp.
  const reenterLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'b1' },
    cursor: 1,
    hasMore: false,
    records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: serverStart - 500, data: { turn: 1 } } }],
    assistantStream: {
      revision: 5,
      activeAttempt: {
        attemptId: 'att-1',
        startedAfterSeq: 1,
        turn: 1,
        step: 0,
        nextIndex: 2,
        stream: [{ type: 'reasoning-chunks', time0: serverStart, index: 0, dt: [100], texts: ['Plan', 'ning'] }],
      },
    },
  }).log
  const secondVisitAt = reasoningStartFrom(reenterLog, {}, serverStart + 25_000)
  assert.equal(secondVisitAt['att-1'], serverStart, 're-entry recovers server reasoning start time instead of resetting to mount time')

  // 3. When compact stream has no chunk timestamps, falls back to step/start (or first-step turn/start) before client now.
  const stepFallback = reasoningStartFrom(
    applyFrame(
      applyFrame(
        applyFrame(emptyLog(), {
          type: 'snapshot',
          header: { id: 'b1' },
          cursor: 2,
          hasMore: false,
          records: [
            { type: 'event', event: { type: 'turn/start', seq: 1, time: serverStart - 500, data: { turn: 1 } } },
            { type: 'event', event: { type: 'step/start', seq: 2, time: serverStart - 200, data: { turn: 1, step: 0 } } },
          ],
          assistantStream: { revision: 0 },
        }).log,
        { type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-2', revision: 1, turn: 1, step: 0, startedAfterSeq: 2 } },
      ).log,
      { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-2', revision: 2, index: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'Thinking' } } },
    ).log,
    {},
    serverStart + 30_000,
  )
  assert.equal(stepFallback['att-2'], serverStart - 200, 'falls back to server step/start time when chunk timestamp is absent')
})

test('#3204: a profile update note keeps its event row in the desktop transcript', () => {
  const snapshot = {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 2,
    hasMore: false,
    records: ['update', 'note'].map((role, index) => ({
      type: 'event',
      event: {
        type: 'user/message', seq: index + 1, time: 1000 + index,
        data: { source: { kind: 'bot', role, silent: true }, content: [{ type: 'text', text: 'Hidden model context' }] },
      },
    })),
  }
  const { log } = applyFrame(emptyLog(), snapshot)
  const rows = buildSessionRows(log, { roster: {}, sessionId: 's1' })
  assert.equal(rows.filter(row => row.eventKind === 'update').length, 1)
  assert.equal(rows.some(row => row.seq === 2), false)
  assert.doesNotMatch(JSON.stringify(rows), /Hidden model context/)
})

test('bare handoff turns hide streaming and committed HANDOFF_ACK before roster.exchangeTurns arrives, and un-hide on real user input', () => {
  let log = emptyLog()
  log = applyFrame(log, {
    type: 'snapshot',
    header: { id: 'p2', cwd: '/repo' },
    cursor: 2,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: 101, data: { turn: 1, source: { kind: 'bot', role: 'handoff', handoff: true }, content: [{ type: 'text', text: 'handoff package' }] } } },
    ],
  }).log
  assert.equal(isBareHandoffTurn(log, 1), true)
  assert.equal(isBareHandoffTurn(log, undefined), true)

  // Streaming HANDOFF_ACK chunks must not render even when roster.exchangeTurns is empty.
  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { type: 'start', attemptId: 'h1', turn: 1, step: 1, startedAfterSeq: 2, revision: 1 },
  }).log
  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { type: 'chunk', attemptId: 'h1', turn: 1, step: 1, revision: 2, index: 0, time: 102, chunk: { type: 'text-delta', index: 0, text: 'Noted. I have my handoff.' } },
  }).log
  assert.notEqual(log.writing, null, 'stream frame must populate log.writing so suppression is non-vacuous')
  let rows = buildSessionRows(log, { roster: {}, sessionId: 'p2' })
  assert.equal(rows.some(r => r.kind === 'assistant'), false, 'streaming HANDOFF_ACK stays hidden')
  assert.equal(rows.some(r => r.kind === 'part-start'), true, 'part-start anchor stays visible')

  // Bare handoff user/message logged before turn/start without data.turn binds onto the next turn/start.
  const preStartLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'p3', cwd: '/repo' },
    cursor: 2,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'user/message', seq: 1, time: 200, data: { source: { kind: 'bot', role: 'handoff', handoff: true }, content: [{ type: 'text', text: 'handoff' }] } } },
      { type: 'event', event: { type: 'turn/start', seq: 2, time: 201, data: { turn: 1 } } },
    ],
  }).log
  assert.equal(isBareHandoffTurn(preStartLog, 1), true)

  // Committed HANDOFF_ACK stays hidden too.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'assistant/message', seq: 3, time: 103, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Noted. I have my handoff.' }] } } },
  }).log
  rows = buildSessionRows(log, { roster: {}, sessionId: 'p2' })
  assert.equal(rows.some(r => r.kind === 'assistant'), false, 'committed HANDOFF_ACK stays hidden')

  // A real user message arriving in the same turn immediately overrides bare-handoff suppression.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'user/message', seq: 4, time: 104, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue please' }] } },
  }).log
  assert.equal(isBareHandoffTurn(log, 1), false)
  rows = buildSessionRows(log, { roster: {}, sessionId: 'p2' })
  assert.equal(rows.some(r => r.kind === 'user' && r.text === 'Continue please'), true)
})

test('useSessionFollow same-Bot rollover holds old log/displaySessionId until new snapshot and preloaded earlier pages land', async () => {
  const streams = new Map()
  const openFollow = (opts, onEvent) => {
    const ctrl = { emit: (ev, data) => onEvent(ev, data), closed: false }
    streams.set(opts.sessionId, ctrl)
    return { close: () => { ctrl.closed = true } }
  }
  const preloadCalls = []
  let resolvePage1
  let resolvePage2
  const preloadEarlier = (sid, cursor) => {
    preloadCalls.push([sid, cursor])
    if (cursor === undefined) return new Promise((resolve) => { resolvePage1 = resolve })
    return new Promise((resolve) => { resolvePage2 = resolve })
  }

  let latest
  function Harness({ sessionId }) {
    latest = useSessionFollow({
      sessionId,
      enabled: true,
      ownerKey: 'bot-1',
      preloadEarlier,
      openFollow,
    })
    return null
  }

  const inst = mount(Harness, { sessionId: 'part-1' })
  try {
    inst.render({ sessionId: 'part-1' })
    streams.get('part-1').emit('frame', {
      type: 'snapshot',
      header: { id: 'part-1', cwd: '/repo' },
      cursor: 200,
      hasMore: false,
      records: [{ type: 'event', event: { type: 'user/message', seq: 200, time: 10, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } } }],
    })
    inst.render({ sessionId: 'part-1' })
    assert.equal(latest.displaySessionId, 'part-1')
    assert.equal(latest.quietSeq, 200)
    assert.equal(latest.log.events.length, 1)

    // Roll over to part-2 for the same Bot: must hold part-1 log & displaySessionId with loading=false.
    inst.render({ sessionId: 'part-2' })
    assert.equal(latest.displaySessionId, 'part-1', 'holds previous displaySessionId during rollover')
    assert.equal(latest.loading, false, 'never flashes loading=true during same-Bot rollover')
    assert.equal(latest.log.events.length, 1, 'keeps previous segment events visible')

    // Opening snapshot for part-2 arrives before earlier preload finishes -> still holds part-1.
    streams.get('part-2').emit('frame', {
      type: 'snapshot',
      header: { id: 'part-2', cwd: '/repo' },
      cursor: 0,
      hasMore: false,
      records: [],
    })
    inst.render({ sessionId: 'part-2' })
    assert.equal(latest.displaySessionId, 'part-1', 'waits for earlier-page preload before flipping')

    // Resolve both preloaded pages -> atomically flips to part-2.
    resolvePage1({ items: [{ kind: 'user', text: 'hello' }], cursor: { part: 0 }, startedAt: 20 })
    await tick()
    resolvePage2({ items: [{ kind: 'bot', texts: ['welcome'] }], cursor: undefined, startedAt: 10 })
    await tick()
    await tick()
    inst.render({ sessionId: 'part-2' })
    assert.equal(latest.displaySessionId, 'part-2', 'flips atomically once snapshot + earlier pages are ready')
    assert.equal(latest.quietSeq, 0, 'rollover resets quietSeq to the new segment cursor instead of leaking part-1 quietSeq')
    assert.equal(latest.paging, false)
    assert.equal(latest.pageFailed, false)
    assert.equal(latest.historyReloaded, false)
    assert.equal(preloadCalls.length, 2, 'preloads up to viewport budget across multiple earlier parts')
  } finally {
    inst.unmount()
  }
})

test('real recorded DSH 0.2.2-rc.1 claim-to-commit gap keeps claimed user messages visible until user/message lands', () => {
  let log = emptyLog()
  const claimedGapSnapshots = []
  for (let i = 0; i < fixture.live.length; i += 1) {
    const entry = fixture.live[i]
    log = applyFrame(log, entry.data).log
    const ev = entry.data.type === 'event' ? entry.data.event : null
    if (ev && (ev.seq === 4 || ev.seq === 6 || ev.seq === 8 || ev.seq === 9 || ev.seq === 20 || ev.seq === 22 || ev.seq === 24)) {
      claimedGapSnapshots.push({
        seq: ev.seq,
        rows: buildSessionRows(log, { sessionId: 'session-main' }),
      })
    }
  }
  const bySeq = new Map(claimedGapSnapshots.map(item => [item.seq, item.rows]))
  // seq 4: inserted into next-turn (owned by DesktopQueueDock) -> not shown in transcript yet.
  assert.equal(bySeq.get(4).some(r => r.kind === 'user'), false)
  // seq 6 & 8: claimed out of next-turn before user/message (seq 9) -> stays visible as pendingClaimed.
  for (const seq of [6, 8]) {
    const claimedUsers = bySeq.get(seq).filter(r => r.kind === 'user')
    assert.equal(claimedUsers.length, 1, `seq ${seq} keeps claimed user message visible during pre-step`)
    assert.equal(claimedUsers[0].text, '想想下一步')
    assert.equal(claimedUsers[0].pendingClaimed, true)
    assert.equal(claimedUsers[0].pendingSteering, false)
    assert.equal(claimedUsers[0].claimedFrom, 'next-turn')
  }
  // seq 9: committed user/message replaces pendingClaimed with zero duplication.
  const seq9Users = bySeq.get(9).filter(r => r.kind === 'user')
  assert.equal(seq9Users.length, 1)
  assert.equal(seq9Users[0].seq, 9)
  assert.equal(seq9Users[0].pendingClaimed, undefined)

  // Turn 2: seq 20 (next-turn) -> seq 22 (claimed) -> seq 24 (committed user/message).
  assert.equal(bySeq.get(20).filter(r => r.kind === 'user').length, 1, 'turn 2 next-turn row stays in queue dock')
  const seq22Users = bySeq.get(22).filter(r => r.kind === 'user')
  assert.equal(seq22Users.length, 2, 'turn 2 claimed row bridges pre-step gap')
  assert.equal(seq22Users[1].text, '看看团队')
  assert.equal(seq22Users[1].pendingClaimed, true)
  const seq24Users = bySeq.get(24).filter(r => r.kind === 'user')
  assert.equal(seq24Users.length, 2)
  assert.equal(seq24Users[1].seq, 24)
  assert.equal(seq24Users[1].pendingClaimed, undefined)
})

test('pending steering (Queue->Steer & snapshot reload) renders unread bubble in Bot DM & Classic mode and keeps streaming cache stable', () => {
  const roster = { bots: [{ id: 'b1', name: 'agy1' }], byId: { b1: { id: 'b1', name: 'agy1' } }, roomsById: {}, prefs: {}, exchangeTurns: {} }
  const msgSteer = {
    id: 'msg-steer-1',
    role: 'user',
    source: { kind: 'user', rpcId: 'rpc-steer-1' },
    content: [{ type: 'text', text: '你应该去看 t3code' }],
  }
  let log = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 3,
    hasMore: false,
    projections: { asOfSeq: 3, values: { inbox: { 'next-turn': [], 'next-step': [] } } },
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '我要迁移到 dsbot' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 3, time: 1002, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '明白，我先摸排现状。' }] } } } },
    ],
  }).log

  // 1. Insert into next-turn (queued) -> transcript does NOT duplicate QueueDock.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', seq: 4, time: 2000, data: { target: 'next-turn', start: 0, inserted: [msgSteer] } },
  }).log
  assert.equal(buildSessionRowParts(log, { roster, sessionId: 'b1' }).pendingInbox.length, 0)

  // 2. Queue -> Steer: canceled out of next-turn and inserted into next-step -> visible immediately.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', seq: 5, time: 2001, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
  }).log
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', seq: 6, time: 2002, data: { target: 'next-step', start: 0, inserted: [msgSteer] } },
  }).log
  const steeredParts = buildSessionRowParts(log, { roster, sessionId: 'b1' })
  assert.equal(steeredParts.pendingInbox.length, 1)
  assert.equal(steeredParts.pendingInbox[0].key, 'inbox-user:msg-steer-1')
  assert.equal(steeredParts.pendingInbox[0].text, '你应该去看 t3code')
  assert.equal(steeredParts.pendingInbox[0].pendingSteering, true)
  assert.equal(steeredParts.pendingInbox[0].pendingClaimed, false)
  assert.equal(steeredParts.pendingInbox[0].time, null, 'pending steering omits transcript clock so no spurious time separator inserts above it')
  assert.equal(steeredParts.pendingInbox[0].queuedAt, 2000)

  // Verify Bot DM DOM renders unread label inside .bt-utime and zero spurious time separators.
  const botInst = mount(SessionTranscript, { log, sessionId: 'b1', bot: roster.bots[0], roster, actions: {}, classic: false })
  try {
    const botTree = botInst.render()
    const steerRows = all(botTree, n => n.type === 'div' && n.props?.className === 'bt-umsg' && n.props?.['data-pending-steering'] === '')
    assert.equal(steerRows.length, 1)
    assert.equal(steerRows[0].props['data-steering'], '')
    assert.equal(steerRows[0].props['data-bt-message-id'], undefined, 'pending steering omits committed message anchor')
    const unreadNodes = all(steerRows[0], n => n.props?.['data-pending-steering-label'] === '')
    assert.equal(unreadNodes.length, 1)
    assert.equal(textOf(unreadNodes[0]), 'Not read yet')
    // Only the opening time separator at seq 2 exists — none before the unread steering row.
    assert.equal(all(botTree, n => n.props?.className === 'bt-time-sep').length, 1)
  } finally {
    botInst.unmount()
  }

  // Verify Classic Agent DOM renders unread label visibly inside .dsb-dsh-user-stack.
  const classicInst = mount(SessionTranscript, { log, sessionId: 'b1', bot: roster.bots[0], roster, actions: {}, classic: true })
  try {
    const classicTree = classicInst.render()
    const classicSteer = all(classicTree, n => n.type === 'div' && n.props?.className === 'dsb-dsh-user' && n.props?.['data-pending-steering'] === '')
    assert.equal(classicSteer.length, 1)
    assert.equal(classicSteer[0].props['data-steering'], '')
    const unreadNodes = all(classicSteer[0], n => n.props?.['data-pending-steering-label'] === '')
    assert.equal(unreadNodes.length, 1)
    assert.equal(textOf(unreadNodes[0]), 'Not read yet')
    assert.match(String(unreadNodes[0].props?.className ?? ''), /dsb-pending-meta/, 'classic pending steering keeps its styled pending-meta label')
    assert.doesNotMatch(String(unreadNodes[0].props?.className ?? ''), /dsb-dsh-msg-time/, 'classic pending steering does not rely on the removed per-message clock class')
  } finally {
    classicInst.unmount()
  }

  // 3. Streaming chunks while steering is pending MUST preserve pendingInbox object identity (O(1) cache hit).
  log = applyFrame(log, { type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 2, startedAfterSeq: 6 } }).log
  log = applyFrame(log, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: 2, index: 0, time: 2100, chunk: { type: 'block-start', index: 0, blockType: 'text' } } }).log
  const beforeStream = buildSessionRowParts(log, { roster, sessionId: 'b1' }).pendingInbox
  for (let i = 1; i <= 15; i += 1) {
    log = applyFrame(log, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: i + 2, index: i, time: 2100 + i, chunk: { type: 'text-delta', index: 0, text: `c${i} ` } } }).log
    const duringStream = buildSessionRowParts(log, { roster, sessionId: 'b1' }).pendingInbox
    assert.equal(duringStream, beforeStream, `stream chunk ${i} keeps identical pendingInbox array reference`)
  }

  // 4. Switching chats / reconnecting: snapshot with projections.values.inbox['next-step'] keeps the row visible
  // even when the original splice event fell before the paged tail window.
  let reloaded = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 20,
    hasMore: true,
    projections: { asOfSeq: 20, values: { inbox: { 'next-turn': [], 'next-step': [msgSteer] } } },
    records: [
      { type: 'event', event: { type: 'assistant/message', seq: 20, time: 5000, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '继续执行中' }] } } } },
    ],
  }).log
  const reloadedPending = buildSessionRowParts(reloaded, { roster, sessionId: 'b1' }).pendingInbox
  assert.equal(reloadedPending.length, 1)
  assert.equal(reloadedPending[0].key, 'inbox-user:msg-steer-1')
  assert.equal(reloadedPending[0].pendingSteering, true)

  // 5. Claimed out of next-step -> stays mounted under the SAME key as pendingClaimed, then clears on user/message.
  reloaded = applyFrame(reloaded, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', seq: 21, time: 5100, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
  }).log
  const claimedParts = buildSessionRowParts(reloaded, { roster, sessionId: 'b1' }).pendingInbox
  assert.equal(claimedParts.length, 1)
  assert.equal(claimedParts[0].key, 'inbox-user:msg-steer-1', 'keeps stable React key across steering -> claimed transition')
  assert.equal(claimedParts[0].pendingSteering, false)
  assert.equal(claimedParts[0].pendingClaimed, true)
  assert.equal(claimedParts[0].claimedFrom, 'next-step')

  reloaded = applyFrame(reloaded, {
    type: 'event',
    event: { type: 'user/message', seq: 22, time: 5200, surfaceOp: 'append', data: { turn: 2, ...msgSteer } },
  }).log
  assert.equal(buildSessionRowParts(reloaded, { roster, sessionId: 'b1' }).pendingInbox.length, 0)
  const finalUsers = buildSessionRows(reloaded, { roster, sessionId: 'b1' }).filter(r => r.kind === 'user')
  assert.equal(finalUsers.length, 1)
  assert.equal(finalUsers[0].seq, 22)
})

test('resolvePendingInboxUsers handles cancellations, edits, restoreAbortedStep, turn/end aborts, non-user items, and tail-sliced pre-baseline splices', () => {
  const botMsg = { id: 'bot-1', role: 'user', source: { kind: 'bot', role: 'request' }, content: [{ type: 'text', text: 'internal' }] }
  const user1 = { id: 'u1', role: 'user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'first' }] }
  const user1Edited = { id: 'u1-edit', role: 'user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'first edited' }] }
  const user2 = { id: 'u2', role: 'user', source: { kind: 'user', rpcId: 'r2' }, content: [{ type: 'text', text: 'second' }] }

  // Non-user message at index 0 + user2 at index 1 in next-step: splice coordinates stay exact and botMsg never renders.
  let log = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 's1' },
    cursor: 0,
    hasMore: false,
    projections: { asOfSeq: 0, values: { inbox: { 'next-turn': [user1], 'next-step': [botMsg, user2] } } },
    records: [],
  }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(log).map(e => [e.message.id, e.status])), [['u2', 'steering']])

  // Edit user1 in next-turn (outcome: canceled + inserted) -> does NOT leak into claimed or steering.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', seq: 1, time: 100, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [user1Edited], outcome: 'canceled' } },
  }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(log).map(e => [e.message.id, e.status])), [['u2', 'steering']])

  // Delete user1Edited from next-turn (outcome: canceled, inserted: []) -> does NOT leak into claimed.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', seq: 2, time: 110, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
  }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(log).map(e => [e.message.id, e.status])), [['u2', 'steering']])

  // Claim both [botMsg, user2] from next-step -> only user2 enters visible claimed list.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', seq: 3, time: 120, data: { target: 'next-step', start: 0, removedCount: 2, inserted: [] } },
  }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(log).map(e => [e.message.id, e.status])), [['u2', 'claimed']])

  // restoreAbortedStep puts user2 back into next-turn -> immediately clears from claimed (QueueDock owns next-turn).
  const restored = applyFrame(log, {
    type: 'event',
    event: { type: 'agent/inbox/spliced', seq: 4, time: 130, data: { target: 'next-turn', start: 0, inserted: [user2] } },
  }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(restored)), [])

  // Alternatively, if turn/end aborts before user/message -> claimed clears cleanly.
  const aborted = applyFrame(log, {
    type: 'event',
    event: { type: 'turn/end', seq: 4, time: 130, data: { turn: 1, reason: { kind: 'aborted' } } },
  }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(aborted)), [])

  // Tail-sliced pre-baseline window: pre-window item at index 0 claimed while in-window user2 was inserted at start: 1
  // and later canceled -> must NOT misattribute index-0 claim to user2!
  const tailLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 's-tail' },
    cursor: 12,
    hasMore: true,
    projections: { asOfSeq: 12, values: { inbox: { 'next-turn': [], 'next-step': [] } } },
    records: [
      { type: 'event', event: { type: 'agent/inbox/spliced', seq: 10, time: 500, data: { target: 'next-turn', start: 1, inserted: [user2] } } },
      { type: 'event', event: { type: 'agent/inbox/spliced', seq: 11, time: 510, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } } },
      { type: 'event', event: { type: 'agent/inbox/spliced', seq: 12, time: 520, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } } },
    ],
  }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(tailLog)), [], 'tail-sliced pre-baseline splice padding prevents ghost claimed rows')
})

test('Chat hands off direct steer from optimistic PendingUserRows to host-authoritative unread steering row with zero duplication', async () => {
  fetchCtrl.reset()
  const sentCalls = []
  const bot = { id: 'b1', name: 'agy1', sessionId: 'b1', parts: [] }
  const roster = {
    bots: [bot],
    byId: { b1: bot },
    rooms: [],
    roomsById: {},
    prefs: { enterToSend: true, runningEnter: 'steer' },
    questions: {},
    views: {},
    exchangeTurns: {},
    readOnly: null,
  }
  const team = {
    actions: {
      noteSent() { return () => {} },
      send: async (id, text, opts) => { sentCalls.push({ id, text, opts }) },
      stopChat() {},
      clearQuote() {},
      speech: () => undefined,
      openVoice() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({ visits: {} }),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map([['b1', { running: true }]])),
      useSessionQueues: s => s({}),
      useWork: s => s({ bots: { b1: { running: true } }, approvals: [] }),
    },
    chat: { on: () => () => {} },
  }
  const inst = mount(Chat, { sessionId: 'b1', team })
  try {
    inst.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 2,
      hasMore: false,
      projections: { asOfSeq: 2, values: { inbox: { 'next-turn': [], 'next-step': [] } } },
      records: [
        { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
        { type: 'event', event: { type: 'user/message', seq: 2, time: 1001, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '先做迁移' }] } } },
      ],
    })
    await tick()
    await tick()

    // Send while busy with runningEnter: 'steer' -> optimistic PendingUserRows shows until host splice arrives.
    const ta = all(inst.render(), n => n.type === 'textarea')[0]
    ta.props.onChange({ target: { value: '顺便看下 t3code' } })
    const btn = all(inst.render(), n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
    btn.props.onClick()
    await tick()
    assert.equal(sentCalls.length, 1)
    assert.equal(sentCalls[0].opts.mode, 'steer')
    const rpcId = sentCalls[0].opts.requestId

    let tree = inst.render()
    const pendingBefore = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pending')
    assert.equal(pendingBefore.length, 1, 'optimistic pending bubble appears before host splice')

    // Host appends agent/inbox/spliced (target: next-step) -> optimistic pending clears AND unread steering row appears (no duplicate!).
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: 3,
        time: 2000,
        data: {
          target: 'next-step',
          start: 0,
          inserted: [{
            id: 'steer-live-1',
            role: 'user',
            source: { kind: 'user', rpcId },
            content: [{ type: 'text', text: '顺便看下 t3code' }],
          }],
        },
      },
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pending').length, 0, 'optimistic pending clears on next-step splice')
    const steerRows = all(tree, n => n.type === 'div' && n.props?.className === 'bt-umsg' && n.props?.['data-pending-steering'] === '')
    assert.equal(steerRows.length, 1, 'host-authoritative unread steering bubble renders immediately')
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'bt-umsg').length, 2, 'zero duplicate user bubbles (1 committed + 1 pending steering)')

    // Turn 2 commits user/message -> unread steering row transitions cleanly to committed UserRow.
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'agent/inbox/spliced', seq: 4, time: 2500, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
    })
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 5,
        time: 2600,
        surfaceOp: 'append',
        data: {
          id: 'steer-live-1',
          turn: 2,
          source: { kind: 'user', rpcId },
          content: [{ type: 'text', text: '顺便看下 t3code' }],
        },
      },
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.['data-pending-steering'] === '').length, 0)
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'bt-umsg').length, 2, 'committed message replaces pending steering with zero duplicates')
  } finally {
    inst.unmount()
  }
})

test('blank Classic Agent session hides AgentEmptyHero when a pending inbox user message exists', async () => {
  fetchCtrl.reset()
  const roster = {
    bots: [],
    byId: {},
    rooms: [],
    roomsById: {},
    agentOf: { 'classic-1': 'agent-1' },
    prefs: { enterToSend: true },
    workspace: '/repo',
    questions: {},
    views: {},
    exchangeTurns: {},
    readOnly: null,
  }
  const team = {
    actions: {
      noteSent() { return () => {} },
      send: async () => {},
      clearQuote() {},
      speech: () => undefined,
      openVoice() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({ visits: {} }),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
      useSessionQueues: s => s({}),
      useWork: s => s({ bots: {}, approvals: [] }),
    },
    chat: { on: () => () => {} },
  }
  const inst = mount(Chat, { sessionId: 'classic-1', team })
  try {
    inst.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'classic-1', cwd: '/repo' },
      cursor: 0,
      hasMore: false,
      projections: {
        asOfSeq: 0,
        values: {
          inbox: {
            'next-turn': [],
            'next-step': [{ id: 'c-steer-1', role: 'user', source: { kind: 'user', rpcId: 'rpc-c1' }, content: [{ type: 'text', text: 'check now' }] }],
          },
        },
      },
      records: [],
    })
    await tick()
    await tick()
    const tree = inst.render()
    const scroll = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-scroll')[0]
    assert.equal(scroll.props['data-empty-hero'], undefined, 'empty hero must not cover a pending steering bubble')
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-dsh-user' && n.props?.['data-pending-steering'] === '').length, 1)
  } finally {
    inst.unmount()
  }
})

test('resolvePendingInboxUsers & useSessionFollow handle forward seq gaps (bot/stale + fillGap), missing inbox projection tail windows, turn/start crash recovery, STEER_CUT, and attachment-only messages', async () => {
  const m1 = { id: 'm1', role: 'user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'before gap' }] }
  const m2 = { id: 'm2', role: 'user', source: { kind: 'user', rpcId: 'r2' }, content: [{ type: 'text', text: 'in gap' }] }

  // 1. Forward seq gap (10 -> 21): pre-gap claim & queued m1 must NOT leak as ghost claimed rows before fillGap lands.
  const gappedLog = {
    header: { id: 's-gap' },
    cursor: 22,
    projectionsCursor: 22,
    projections: { asOfSeq: 22, values: { inbox: { 'next-turn': [], 'next-step': [] } } },
    events: [
      { type: 'agent/inbox/spliced', seq: 9, time: 100, data: { target: 'next-turn', start: 0, inserted: [m1] } },
      { type: 'agent/inbox/spliced', seq: 10, time: 110, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      // Gap 11..20 (m1 committed + m2 inserted in gap); opening starts at 21 claiming m2 + tool/call.
      { type: 'agent/inbox/spliced', seq: 21, time: 210, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'tool/call', seq: 22, time: 220, data: { turn: 2, step: 1, callId: 'c1', name: 'bash', arguments: '{}' } },
    ],
  }
  assert.deepEqual(plain(resolvePendingInboxUsers(gappedLog)), [], 'non-contiguous forward seq gap resets pre-gap queues/claims')

  // 2. hasProj === false + tail-sliced window (start: 1 insert, start: 0 claim, then cancel) -> zero ghost claimed row.
  const noProjTail = {
    header: { id: 's-noproj' },
    cursor: 53,
    projections: null,
    projectionsCursor: null,
    events: [
      { type: 'agent/inbox/spliced', seq: 51, time: 500, data: { target: 'next-turn', start: 1, inserted: [m2] } },
      { type: 'agent/inbox/spliced', seq: 52, time: 510, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: 53, time: 520, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    ],
  }
  assert.deepEqual(plain(resolvePendingInboxUsers(noProjTail)), [], 'missing inbox projection still pads tail-sliced start offsets')

  // 3. Crash without turn/end: new turn/start clears orphaned claimed entry from previous turn.
  const crashedLog = {
    header: { id: 's-crash' },
    cursor: 5,
    projections: null,
    projectionsCursor: null,
    events: [
      { type: 'turn/start', seq: 1, time: 10, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 2, time: 11, data: { target: 'next-turn', start: 0, inserted: [m1] } },
      { type: 'agent/inbox/spliced', seq: 3, time: 12, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      // Process crashed before user/message & turn/end; new turn starts cleanly.
      { type: 'turn/start', seq: 4, time: 20, data: { turn: 2 } },
      { type: 'step/start', seq: 5, time: 21, data: { turn: 2, step: 1 } },
    ],
  }
  assert.deepEqual(plain(resolvePendingInboxUsers(crashedLog)), [], 'turn/start clears orphaned claim from an interrupted prior turn')

  // 4. STEER_CUT sequence: next-step canceled -> next-turn insert (and optional reposition to index 0
  // ahead of another queued row) -> turn/end -> turn/start -> next-turn claim -> user/message.
  // Must stay visible across the entire handoff with zero blink, and share a stable domKey.
  let cutLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 's-cut' },
    cursor: 0,
    hasMore: false,
    projections: { asOfSeq: 0, values: { inbox: { 'next-turn': [m2], 'next-step': [] } } },
    records: [],
  }).log
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 1, time: 100, data: { target: 'next-step', start: 0, inserted: [m1] } } }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(cutLog).map(e => [e.message.id, e.status])), [['m1', 'steering']])
  const steerKey = buildSessionRowParts(cutLog, { sessionId: 's-cut' }).pendingInbox[0].domKey
  assert.equal(steerKey, 'u:id:m1')
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 2, time: 101, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } } }).log
  // steer.js:159-162 appends m1 to next-turn (index 1 behind m2), then removes and prepends m1 to index 0.
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 3, time: 102, data: { target: 'next-turn', start: 1, inserted: [m1] } } }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(cutLog).map(e => [e.message.id, e.status])), [['m1', 'claimed']], 'STEER_CUT keeps m1 visible in transcript while m2 remains queued in QueueDock')
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 4, time: 102, data: { target: 'next-turn', start: 1, removedCount: 1, inserted: [], outcome: 'canceled' } } }).log
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 5, time: 102, data: { target: 'next-turn', start: 0, inserted: [m1] } } }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(cutLog).map(e => [e.message.id, e.status])), [['m1', 'claimed']], 'STEER_CUT next-turn reposition to index 0 preserves m1 in transcript')
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'turn/end', seq: 6, time: 103, data: { turn: 1, reason: { kind: 'aborted' } } } }).log
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'turn/start', seq: 7, time: 103, data: { turn: 2 } } }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(cutLog).map(e => [e.message.id, e.status])), [['m1', 'claimed']], 'STEER_CUT m1 survives turn/end -> turn/start transition with zero blink')
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 8, time: 104, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } } }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(cutLog).map(e => [e.message.id, e.status])), [['m1', 'claimed']])
  const claimedKey = buildSessionRowParts(cutLog, { sessionId: 's-cut' }).pendingInbox[0].domKey
  assert.equal(claimedKey, steerKey, 'pendingClaimed shares the exact React domKey with pendingSteering')
  cutLog = applyFrame(cutLog, { type: 'event', event: { type: 'user/message', seq: 9, time: 105, surfaceOp: 'append', data: m1 } }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(cutLog)), [])
  const committedUser = buildSessionRowParts(cutLog, { sessionId: 's-cut' }).committed.find(r => r.kind === 'user')
  assert.equal(committedUser.domKey, steerKey, 'committed user/message shares the exact React domKey so UserRow reconciles in place')
  // Real cancel of a STEER_CUT row (e.g. user clicked Stop) clears it cleanly.
  let stopCutLog = applyFrame(emptyLog(), {
    type: 'snapshot', header: { id: 's-stop' }, cursor: 0, hasMore: false,
    projections: { asOfSeq: 0, values: { inbox: { 'next-turn': [], 'next-step': [] } } }, records: [],
  }).log
  stopCutLog = applyFrame(stopCutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 1, time: 10, data: { target: 'next-step', start: 0, inserted: [m1] } } }).log
  stopCutLog = applyFrame(stopCutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 2, time: 11, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } } }).log
  stopCutLog = applyFrame(stopCutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 3, time: 12, data: { target: 'next-turn', start: 0, inserted: [m1] } } }).log
  stopCutLog = applyFrame(stopCutLog, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 4, time: 13, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } } }).log
  stopCutLog = applyFrame(stopCutLog, { type: 'event', event: { type: 'turn/end', seq: 5, time: 14, data: { turn: 1, reason: { kind: 'aborted' } } } }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(stopCutLog)), [], 'canceled STEER_CUT clears cleanly without leaving a ghost bubble')

  // 4b. Multi-steer STEER_CUT FIFO order (next-step drains before next-turn[0]), foldIntoCutBatch
  // anchor handoff, bounded steerCut lifetime, and committed vs stale pendingInbox domKey collision guard.
  const m3 = { id: 'm3', role: 'user', source: { kind: 'user', rpcId: 'r3' }, content: [{ type: 'text', text: 'third steer' }] }
  let multiCut = applyFrame(emptyLog(), {
    type: 'snapshot', header: { id: 's-multi' }, cursor: 0, hasMore: false,
    projections: { asOfSeq: 0, values: { inbox: { 'next-turn': [], 'next-step': [] } } }, records: [],
  }).log
  multiCut = applyFrame(multiCut, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 1, time: 10, data: { target: 'next-step', start: 0, inserted: [m1, m2] } } }).log
  multiCut = applyFrame(multiCut, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 2, time: 11, data: { target: 'next-step', start: 1, removedCount: 1, inserted: [], outcome: 'canceled' } } }).log
  multiCut = applyFrame(multiCut, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 3, time: 12, data: { target: 'next-turn', start: 0, inserted: [m2] } } }).log
  assert.deepEqual(
    plain(resolvePendingInboxUsers(multiCut).map(e => [e.message.id, e.status])),
    [['m1', 'steering'], ['m2', 'claimed']],
    'multi-steer STEER_CUT keeps FIFO order: older next-step m1 before newest next-turn anchor m2',
  )
  // foldIntoCutBatch: m3 arrives in next-turn during wakingAfterAbort -> m3 removed, m2 demoted to next-step, m3 prepended at next-turn[0].
  multiCut = applyFrame(multiCut, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 4, time: 13, data: { target: 'next-turn', start: 1, inserted: [m3] } } }).log
  multiCut = applyFrame(multiCut, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 5, time: 14, data: { target: 'next-turn', start: 1, removedCount: 1, inserted: [], outcome: 'canceled' } } }).log
  multiCut = applyFrame(multiCut, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 6, time: 14, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } } }).log
  multiCut = applyFrame(multiCut, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 7, time: 14, data: { target: 'next-step', start: 1, inserted: [m2] } } }).log
  multiCut = applyFrame(multiCut, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 8, time: 14, data: { target: 'next-turn', start: 0, inserted: [m3] } } }).log
  assert.deepEqual(
    plain(resolvePendingInboxUsers(multiCut).map(e => [e.message.id, e.status])),
    [['m1', 'steering'], ['m2', 'steering'], ['m3', 'claimed']],
    'foldIntoCutBatch keeps m1 -> m2 -> m3 in exact FIFO order with zero blink',
  )
  // Bounded steerCut lifetime: if Turn 2 runs and finishes without claiming m3, steerCut expires cleanly.
  let expiredCut = applyFrame(multiCut, { type: 'event', event: { type: 'turn/end', seq: 9, time: 15, data: { turn: 1, reason: { kind: 'aborted' } } } }).log
  expiredCut = applyFrame(expiredCut, { type: 'event', event: { type: 'turn/start', seq: 10, time: 16, data: { turn: 2 } } }).log
  expiredCut = applyFrame(expiredCut, { type: 'event', event: { type: 'turn/end', seq: 11, time: 17, data: { turn: 2, reason: { kind: 'completed' } } } }).log
  assert.deepEqual(
    plain(resolvePendingInboxUsers(expiredCut).map(e => e.message.id)),
    ['m1', 'm2'],
    'unclaimed STEER_CUT anchor expires after Turn 2 ends so m3 never stays stuck as a ghost',
  )
  // Stale snapshot projection holding an already-committed user/message must never duplicate or collide React domKey.
  const staleProjLog = applyFrame(emptyLog(), {
    type: 'snapshot', header: { id: 's-dup' }, cursor: 2, hasMore: false,
    projections: { asOfSeq: 2, values: { inbox: { 'next-turn': [], 'next-step': [m1] } } },
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 10, data: { turn: 1 } } },
      { type: 'event', event: { type: 'user/message', seq: 2, time: 11, surfaceOp: 'append', data: m1 } },
    ],
  }).log
  assert.deepEqual(plain(resolvePendingInboxUsers(staleProjLog)), [], 'committed user/message suppresses stale next-step projection entry')

  // 5. Attachment-only anonymous messages: two different image-only messages do NOT falsely match each other,
  // and attachment-only pending steering still renders UserAttachments + Not read yet.
  const imgA = { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'att-a', name: 'a.png' } }] }
  const imgB = { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'att-b', name: 'b.png' } }] }
  const attLog = {
    ...emptyLog(),
    header: { id: 's-att' },
    cursor: 4,
    events: [
      { type: 'agent/inbox/spliced', seq: 1, time: 10, data: { target: 'next-step', start: 0, inserted: [imgA, imgB] } },
      { type: 'agent/inbox/spliced', seq: 2, time: 11, data: { target: 'next-step', start: 0, removedCount: 2, inserted: [] } },
      // Only imgA commits -> imgB must stay claimed!
      { type: 'user/message', seq: 3, time: 12, surfaceOp: 'append', data: imgA },
    ],
  }
  const remainingAtt = resolvePendingInboxUsers(attLog)
  assert.equal(remainingAtt.length, 1)
  assert.equal(remainingAtt[0].message.content[0].attachment.attachmentId, 'att-b')
  const attRows = buildSessionRowParts(attLog, { roster: { bots: [], byId: {}, roomsById: {}, prefs: {}, exchangeTurns: {} }, sessionId: 's-att' }).pendingInbox
  assert.equal(attRows.length, 1)
  assert.equal(attRows[0].text, '')
  assert.equal(attRows[0].attachments.length, 1)

  // 6. useSessionFollow bot/stale fillGap bridges an in-gap insert + opening claim and notifies onUserMessage.
  const notified = []
  const origCall = sandbox.__testCall
  let streamCtrl
  const openFollow = (_opts, onEvent) => {
    const ctrl = { emit: (ev, data) => onEvent(ev, data), reopen: () => { ctrl.reopened = true }, close: () => {} }
    streamCtrl = ctrl
    return ctrl
  }
  sandbox.__testCall = async (name) => {
    if (name === 'session-page') {
      return {
        hasMore: false,
        records: [
          { type: 'event', event: { type: 'turn/end', seq: 2, time: 150, data: { turn: 1, reason: { kind: 'completed' } } } },
          { type: 'event', event: { type: 'agent/inbox/spliced', seq: 3, time: 160, data: { target: 'next-turn', start: 0, inserted: [m2] } } },
          { type: 'event', event: { type: 'turn/start', seq: 4, time: 170, data: { turn: 2 } } },
        ],
      }
    }
    return { records: [], hasMore: false }
  }
  let latestFollow
  function GapHarness() {
    latestFollow = useSessionFollow({
      sessionId: 's-gap-live',
      enabled: true,
      openFollow,
      onUserMessage: (text, time, initial, summary) => notified.push({ text, time, initial, requestId: summary?.requestId }),
    })
    return null
  }
  const gapInst = mount(GapHarness, {})
  try {
    gapInst.render()
    streamCtrl.emit('frame', {
      type: 'snapshot',
      header: { id: 's-gap-live' },
      cursor: 1,
      hasMore: false,
      projections: { asOfSeq: 1, values: { inbox: { 'next-turn': [], 'next-step': [] } } },
      records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } }],
    })
    gapInst.render()
    // Trigger bot/stale resync where opening starts at seq 5 (claiming m2 that was inserted at gap seq 3).
    streamCtrl.emit('error', { code: 'bot/stale' })
    streamCtrl.emit('frame', {
      type: 'snapshot',
      header: { id: 's-gap-live' },
      cursor: 5,
      hasMore: true,
      projections: { asOfSeq: 5, values: { inbox: { 'next-turn': [], 'next-step': [] } } },
      records: [{ type: 'event', event: { type: 'agent/inbox/spliced', seq: 5, time: 180, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } } }],
    })
    await tick()
    await tick()
    gapInst.render()
    assert.equal(resolvePendingInboxUsers(latestFollow.log).length, 1, 'gap bridge reveals claimed m2')
    assert.equal(notified.some(item => item.requestId === 'r2' && item.text === 'in gap'), true, 'fillGap notifies onUserMessage for newly visible claimed inbox message')
  } finally {
    gapInst.unmount()
    sandbox.__testCall = origCall
  }
})

test('Chat hides stale QueueDock rows on the exact frame session-follow steers or claims them', async () => {
  fetchCtrl.reset()
  const bot = { id: 'bot-q', name: 'Chief', sessionId: 'bot-q', parts: [] }
  const roster = {
    ready: true,
    readOnly: null,
    bots: [bot],
    byId: { 'bot-q': bot },
    rooms: [],
    roomsById: {},
    agentOf: {},
    prefs: { enterToSend: true },
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  const queuedMsg = { id: 'qm-1', role: 'user', source: { kind: 'user', rpcId: 'rpc-q1' }, content: [{ type: 'text', text: 'steered row' }] }
  const keptMsg = { id: 'qm-2', role: 'user', source: { kind: 'user', rpcId: 'rpc-q2' }, content: [{ type: 'text', text: 'still queued' }] }
  const currentQueues = { 'bot-q': [queuedMsg, keptMsg] }
  const statusMap = new Map([['bot-q', { running: true }]])
  const team = {
    actions: {
      send: async () => {},
      noteSent: () => () => {},
      updateSessionQueue: async () => ({ accepted: true }),
      steerSessionQueue: async () => ({ accepted: true }),
      stopChat() {},
      clearQuote() {},
      speech: () => undefined,
      openVoice() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: sel => sel(roster),
      useSessions: sel => sel({ list: [], byId: {} }),
      useSessionStatus: sel => sel(statusMap),
      useSessionQueues: sel => sel(currentQueues),
      useWork: sel => sel({ bots: { 'bot-q': { running: true } }, approvals: [] }),
      useUi: sel => sel({ visits: {} }),
      useConnection: sel => sel({ status: 'connected' }),
      useTurnClock: sel => sel({}),
    },
    chat: { on: () => () => {}, emit: () => {} },
  }
  const inst = mount(Chat, { sessionId: 'bot-q', team })
  try {
    inst.render()
    await tick()
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'bot-q' },
      cursor: 1,
      hasMore: false,
      projections: { asOfSeq: 1, values: { inbox: { 'next-turn': [queuedMsg, keptMsg], 'next-step': [] } } },
      records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } }],
    })
    await tick()
    await tick()
    let tree = inst.render()
    const queueRowIds = t => all(t, n => n.type === 'li' && typeof n.props?.['data-queue-id'] === 'string').map(n => n.props['data-queue-id'])
    const queueCountText = t => all(t, n => n.props?.className === 'bt-queue-count').map(textOf).join('')
    assert.match(queueCountText(tree), /2/, 'both queued rows start collapsed with count 2 in DesktopQueueDock')

    // Session follow immediately reports qm-1 steered into next-step BEFORE /api/bot/feed updates currentQueues.
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'agent/inbox/spliced', seq: 2, time: 1010, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    })
    fetchCtrl.latest().push('frame', {
      type: 'event',
      event: { type: 'agent/inbox/spliced', seq: 3, time: 1011, data: { target: 'next-step', start: 0, inserted: [queuedMsg] } },
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(queueCountText(tree), '', 'collapsed 2-row header disappears immediately once qm-1 moves to transcript')
    assert.deepEqual(queueRowIds(tree), ['qm-2'], 'qm-1 leaves DesktopQueueDock immediately while unsteered qm-2 expands as the sole queued row')
    const steerRows = all(tree, n => n.props?.['data-pending-steering'] === '')
    assert.equal(steerRows.length, 1, 'qm-1 appears in SessionTranscript on the exact same commit without duplication')

    // If a resync/gap clears pendingInbox while qm-1 is still in currentQueues, DesktopQueueDock immediately shows qm-1 again (zero double-hiding).
    fetchCtrl.latest().push('frame', {
      type: 'snapshot',
      header: { id: 'bot-q' },
      cursor: 10,
      hasMore: false,
      projections: { asOfSeq: 10, values: { inbox: { 'next-turn': [queuedMsg, keptMsg], 'next-step': [] } } },
      records: [{ type: 'event', event: { type: 'turn/end', seq: 10, time: 2000, data: { turn: 1, reason: { kind: 'aborted' } } } }],
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.match(queueCountText(tree), /2/, 'after snapshot clears ephemeral next-step, qm-1 is immediately restored in DesktopQueueDock')
  } finally {
    inst.unmount()
  }
})

test('#3325: transcript never hides streaming or committed assistant replies on a turn containing human user input even if exchangeTurns still lists that turn', () => {
  const roster = {
    bots: [{ id: 'b1', name: 'Chief', sessionId: 's-3325' }],
    byId: { b1: { id: 'b1', name: 'Chief', sessionId: 's-3325' }, 's-3325': { id: 'b1', name: 'Chief', sessionId: 's-3325' } },
    roomsById: {},
    prefs: {},
    // Both turn 5 (user + Bot relay collision) and turn 6 (pure Bot-to-Bot exchange) are listed in exchangeTurns.
    exchangeTurns: { 's-3325': [5, 6] },
  }

  let log = emptyLog()
  log = applyFrame(log, {
    type: 'snapshot',
    header: { id: 's-3325' },
    cursor: 3,
    hasMore: false,
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 5 } } },
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 2,
          time: 1001,
          data: {
            turn: 5,
            content: [{ type: 'text', text: '[Work #W5 from Worker]\nping' }],
            source: { kind: 'bot', role: 'request', senderSessionId: 'worker', senderName: 'Worker', exchangeId: 'x5' },
          },
        },
      },
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 3,
          time: 1002,
          data: { turn: 5, content: [{ type: 'text', text: '第三十五条……修还是停' }], source: { kind: 'user' } },
        },
      },
    ],
  }).log

  // Live streaming reply for turn 5 must stay visible even while roster.exchangeTurns still lists turn 5.
  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { type: 'start', revision: 1, attemptId: 'att-5', turn: 5, step: 1, startedAfterSeq: 3 },
  }).log
  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { type: 'chunk', revision: 2, attemptId: 'att-5', index: 0, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
  }).log
  log = applyFrame(log, {
    type: 'assistant-stream',
    frame: { type: 'chunk', revision: 3, attemptId: 'att-5', index: 1, chunk: { type: 'text-delta', index: 0, text: '修，马上补齐。' } },
  }).log

  const liveParts = buildSessionRowParts(log, { roster, sessionId: 's-3325' })
  assert.equal(liveParts.live.length, 1, 'streaming assistant reply must not be dropped for a user-input turn')
  assert.deepEqual(plain(liveParts.live[0].texts), ['修，马上补齐。'])

  // Committed reply for turn 5 must stay visible, while pure Bot-to-Bot turn 6 stays hidden.
  log = applyFrame(log, {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq: 4,
      time: 1005,
      data: { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '修，马上补齐。' }] } },
    },
  }).log
  log = applyFrame(log, { type: 'event', event: { type: 'turn/end', seq: 5, time: 1006, data: { turn: 5, reason: { kind: 'completed' } } } }).log
  log = applyFrame(log, { type: 'event', event: { type: 'turn/start', seq: 6, time: 2000, data: { turn: 6 } } }).log
  log = applyFrame(log, {
    type: 'event',
    event: {
      type: 'user/message',
      seq: 7,
      time: 2001,
      data: {
        turn: 6,
        content: [{ type: 'text', text: '[Work #W6 from Worker]\nprivate' }],
        source: { kind: 'bot', role: 'request', senderSessionId: 'worker', senderName: 'Worker', exchangeId: 'x6' },
      },
    },
  }).log
  log = applyFrame(log, {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq: 8,
      time: 2002,
      data: { turn: 6, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'internal only' }] } },
    },
  }).log
  log = applyFrame(log, { type: 'event', event: { type: 'turn/end', seq: 9, time: 2003, data: { turn: 6, reason: { kind: 'completed' } } } }).log

  const rows = buildSessionRows(log, { roster, sessionId: 's-3325' })
  const assistantTexts = rows.filter(r => r.kind === 'assistant').flatMap(r => r.texts)
  assert.deepEqual(plain(assistantTexts), ['修，马上补齐。'], 'turn 5 reply renders; pure Bot-to-Bot turn 6 remains hidden')

  const facts = extractTurnFacts(log.events, { roster, sessionId: 's-3325' })
  assert.equal(facts.turns.has(5), true, 'turn 5 is included in turn facts')
  assert.equal(facts.closingReplies.get(5), '修，马上补齐。')
  assert.equal(facts.turns.has(6), false, 'pure Bot-to-Bot turn 6 stays excluded from turn facts')
})

// #3325 review (Reviewer-Sec R1 P1): in a hidden Bot-triggered turn that receives human input
// mid-turn, internal Bot rows strictly BEFORE the first human input must stay hidden on
// history rebuild — whether or not `exchangeTurns` still lists the turn — while the human
// input and everything after it render.
for (const listed of [true, false]) {
  test(`#3325 review: mixed-turn boundary hides pre-human internal Bot rows (exchangeTurns ${listed ? 'contains' : 'does not contain'} the turn)`, () => {
    const roster = {
      bots: [{ id: 'b1', name: 'Chief', sessionId: 's-mix' }],
      byId: { b1: { id: 'b1', name: 'Chief', sessionId: 's-mix' }, 's-mix': { id: 'b1', name: 'Chief', sessionId: 's-mix' } },
      roomsById: {},
      prefs: {},
      exchangeTurns: { 's-mix': listed ? [7] : [] },
    }

    let log = emptyLog()
    const records = [
      { type: 'turn/start', seq: 20, time: 1000, data: { turn: 7 } },
      {
        type: 'user/message', seq: 21, time: 1001,
        data: {
          turn: 7,
          content: [{ type: 'text', text: '[Work #W7 from Worker]\ninternal check' }],
          source: { kind: 'bot', role: 'request', senderSessionId: 'worker', senderName: 'Worker', exchangeId: 'x7' },
        },
      },
      // Internal Bot assistant text before the human input — must NEVER render.
      {
        type: 'assistant/message', seq: 22, time: 1002,
        data: { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '内部先核对一轮' }] } },
      },
      // Internal tool call/result before the human input — must NEVER render.
      { type: 'tool/call', seq: 23, time: 1003, data: { turn: 7, step: 1, name: 'bash', callId: 'call-internal', arguments: { command: 'scan' } } },
      { type: 'tool/result', seq: 24, time: 1004, data: { turn: 7, step: 1, message: { toolCallId: 'call-internal', content: [{ type: 'text', text: 'internal result' }], ok: true } } },
      // First human input — the visibility boundary.
      { type: 'user/message', seq: 25, time: 1005, data: { turn: 7, content: [{ type: 'text', text: '怎么样了' }], source: { kind: 'user' } } },
      // Post-boundary tool call — renders.
      { type: 'tool/call', seq: 26, time: 1006, data: { turn: 7, step: 2, name: 'bash', callId: 'call-after', arguments: { command: 'ls' } } },
      { type: 'tool/result', seq: 27, time: 1007, data: { turn: 7, step: 2, message: { toolCallId: 'call-after', content: [{ type: 'text', text: 'ok' }], ok: true } } },
      {
        type: 'assistant/message', seq: 28, time: 1008,
        data: { turn: 7, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '扫完了，给你看。' }] } },
      },
      { type: 'turn/end', seq: 29, time: 1009, data: { turn: 7, reason: { kind: 'completed' } } },
    ]
    log = applyFrame(log, {
      type: 'snapshot',
      header: { id: 's-mix' },
      cursor: 29,
      hasMore: false,
      records: records.map(event => ({ type: 'event', event })),
    }).log

    const rows = buildSessionRows(log, { roster, sessionId: 's-mix' })
    const assistantTexts = rows.filter(r => r.kind === 'assistant').flatMap(r => r.texts)
    assert.deepEqual(plain(assistantTexts), ['扫完了，给你看。'],
      `pre-human internal assistant text must stay hidden (listed: ${listed}); the post-human reply renders`)
    const userTexts = rows.filter(r => r.kind === 'user').flatMap(r => (typeof r.text === 'string' ? [r.text] : []))
    assert.ok(userTexts.some(text => text.includes('怎么样了')), 'the human message itself always renders')

    const toolRows = rows.filter(r => r.kind === 'tool')
    assert.equal(toolRows.some(r => r.callId === 'call-internal'), false,
      `pre-human internal tool row must stay hidden (listed: ${listed})`)
    assert.equal(toolRows.some(r => r.callId === 'call-after'), true,
      'post-human tool row renders')

    const facts = extractTurnFacts(log.events, { roster, sessionId: 's-mix' })
    assert.equal(facts.turns.has(7), true, 'the mixed turn is visible in turn facts (boundary semantics)')
    assert.equal(facts.closingReplies.get(7), '扫完了，给你看。',
      'extractTurnFacts closing reply must be the post-human text, never the internal pre-human one')
  })
}
test('virtualized transcript anchoring ignores offscreen vrows and avoids double-compensation across EarlierParts, scroll anchoring, and clamping', () => {
  const makeRow = (key, top, height, connected = true) => ({
    key,
    isConnected: connected,
    nextElementSibling: null,
    hasAttribute: attr => attr === 'data-bt-vrow',
    getBoundingClientRect: () => ({ top, bottom: top + height, height }),
    _setTop(nextTop) { top = nextTop },
  })
  const link = (rows) => {
    for (let i = 0; i < rows.length; i += 1) rows[i].nextElementSibling = rows[i + 1] ?? null
    return { firstElementChild: rows[0] ?? null }
  }
  const makeScroller = (scrollTop, top = 100, bottom = 900, scrollHeight = 12000) => ({
    scrollTop,
    scrollHeight,
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top }),
  })

  // 1. Offscreen rows below scrollerBottom (e.g. when viewing EarlierParts above) must not be anchored.
  const belowViewport = makeRow('r0', 960, 120)
  assert.equal(captureViewportAnchor(makeScroller(200), link([belowViewport])), null)

  // 2. First intersecting row inside [scrollerTop, scrollerBottom) is anchored with both docTop and viewportTop.
  const above = makeRow('r-above', -120, 100)
  const visible = makeRow('r-vis', 240, 180)
  const scroller = makeScroller(5000)
  const anchor = captureViewportAnchor(scroller, link([above, visible]))
  assert.equal(anchor?.el, visible)
  assert.equal(anchor?.viewportTop, 140)
  assert.equal(anchor?.docTop, 5140)
  assert.equal(anchor?.scrollHeight, 12000)

  // 3. Pure layout growth above anchor (+280px) returns +280 so scrollTop compensates cleanly.
  visible._setTop(240 + 280)
  assert.equal(computeAnchorDrift(anchor, scroller), 280)

  // 4. Native Scroll Anchoring or EarlierParts already shifted scrollTop by +280px (viewportTop unchanged) -> 0 (no double compensation).
  scroller.scrollTop = 5280
  visible._setTop(240)
  assert.equal(computeAnchorDrift(anchor, scroller), 0)

  // 5. Browser clamped scrollTop down by -200px while content above shrank -300px -> only remaining -100px is returned.
  scroller.scrollTop = 4800
  visible._setTop(240 - 100)
  assert.equal(computeAnchorDrift(anchor, scroller), -100)

  // 6. Content below shrank and clamped scrollTop (-150px) while docTop above did not change -> 0.
  scroller.scrollTop = 4850
  visible._setTop(240 + 150)
  assert.equal(computeAnchorDrift(anchor, scroller), 0)

  // 7. Manual user scroll (+60px) without layout change above -> 0.
  scroller.scrollTop = 5060
  visible._setTop(240 - 60)
  assert.equal(computeAnchorDrift(anchor, scroller), 0)

  // 8. Disconnected anchor returns 0.
  visible.isConnected = false
  assert.equal(computeAnchorDrift(anchor, scroller), 0)

  // 9. Tall row starting above scrollerTop (e.g. multiple images in one bubble/deliverables row)
  // descends into structural containers to hold the block at the viewport top edge so:
  // (a) intra-row expansion ABOVE that block compensates scrollTop, and
  // (b) expansion BELOW the reading point inside that block leaves drift at 0.
  const makeInner = (id, top, height, tagName = 'DIV') => ({
    id,
    tagName,
    isConnected: true,
    nextElementSibling: null,
    firstElementChild: null,
    className: '',
    hasAttribute: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ top, bottom: top + height, height }),
    _setTop(nextTop) { top = nextTop },
  })
  const tallImgAbove = makeInner('img-0', -360, 40, 'P')
  const tallReadingSpan = makeInner('p-reading', -20, 320, 'P')
  const tallBelow = makeInner('p-next', 310, 420, 'P')
  tallImgAbove.nextElementSibling = tallReadingSpan
  tallReadingSpan.nextElementSibling = tallBelow
  const tallWrap = makeInner('md-wrap', -400, 1200, 'DIV')
  tallWrap.firstElementChild = tallImgAbove
  const tallRow = makeRow('r-tall', -400, 1200)
  tallRow.firstElementChild = tallWrap
  const tallScroller = makeScroller(7500)
  const tallAnchor = captureViewportAnchor(tallScroller, link([tallRow]))
  // Anchors to the spanning reading paragraph at viewport top edge, NOT the later sibling below it.
  assert.equal(tallAnchor?.el, tallReadingSpan)
  assert.equal(tallAnchor?.rowEl, tallRow)
  assert.equal(tallAnchor?.viewportTop, -120)
  assert.equal(tallAnchor?.docTop, 7380)
  // (b) Image expanding at the bottom of tallReadingSpan pushes only tallBelow (+300px);
  // tallReadingSpan.top stays at -20 -> drift is 0 (reading text is not yanked off-screen).
  tallBelow._setTop(310 + 300)
  assert.equal(computeAnchorDrift(tallAnchor, tallScroller), 0)
  // (a) Intra-row expansion above tallReadingSpan (+422px) leaves tallRow.top unchanged (-400)
  // while pushing tallReadingSpan down by +422px -> computeAnchorDrift returns +422.
  tallReadingSpan._setTop(-20 + 422)
  assert.equal(computeAnchorDrift(tallAnchor, tallScroller), 422)
  // If the inner element disconnects, computeAnchorDrift falls back cleanly to rowEl.
  tallReadingSpan.isConnected = false
  tallRow._setTop(-400 + 180)
  assert.equal(computeAnchorDrift(tallAnchor, tallScroller), 180)

  // 10. Anchor also covers `.bt-earlier` (showTopEarlierParts) and live `.dsb-vrow` rows without data-bt-vrow.
  const makeClassRow = (id, cls, top, height) => ({
    id,
    isConnected: true,
    nextElementSibling: null,
    firstElementChild: null,
    classList: { contains: (name) => name === cls },
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ top, bottom: top + height, height }),
    _setTop(nextTop) { top = nextTop },
  })
  const earlierBlock = makeClassRow('earlier', 'bt-earlier', 120, 400)
  const earlierAnchor = captureViewportAnchor(makeScroller(50), link([earlierBlock]))
  assert.equal(earlierAnchor?.el, earlierBlock)
  const liveRow = makeClassRow('live-0', 'dsb-vrow', 140, 300)
  const liveAnchor = captureViewportAnchor(makeScroller(9000), link([liveRow]))
  assert.equal(liveAnchor?.el, liveRow)
})

test('computeVirtualListTop accounts for leading EarlierParts prefix and ignores trailing tail rows', () => {
  const makeNode = ({ attrs = {}, classes = [], top = 0, height = 0, width = 600, visible = true } = {}) => ({
    nextElementSibling: null,
    classList: { contains: c => classes.includes(c) },
    hasAttribute: name => Object.hasOwn(attrs, name),
    getClientRects: () => (visible ? [{ top, bottom: top + height, height, width }] : []),
    getBoundingClientRect: () => ({ top, bottom: top + height, height, width }),
  })
  const link = (nodes, flowTop = 76) => {
    for (let i = 0; i < nodes.length; i += 1) nodes[i].nextElementSibling = nodes[i + 1] ?? null
    return {
      offsetTop: flowTop,
      firstElementChild: nodes[0] ?? null,
      getBoundingClientRect: () => ({ top: flowTop, bottom: flowTop + 1000, height: 1000, width: 600 }),
    }
  }
  const makeScroller = (scrollTop, top = 0) => ({
    scrollTop,
    getBoundingClientRect: () => ({ top, bottom: top + 720, height: 720 }),
  })

  // 1. Plain flow starting directly with committed vrows returns flow top (scroll-invariant).
  const firstRow = makeNode({ attrs: { 'data-bt-vrow': 'u:1' }, classes: ['dsb-vrow'], top: -424, height: 48 })
  const flowPlain = link([firstRow], -424)
  assert.equal(computeVirtualListTop(makeScroller(500), flowPlain), 76)

  // 2. Leading EarlierParts sibling before __vtop / committed rows shifts list top past EarlierParts + 6px gap.
  const earlier = makeNode({ classes: ['bt-earlier'], top: -7924, height: 6800 })
  const vtop = makeNode({ attrs: { 'data-bt-vspacer': 'top' }, classes: ['dsb-vspacer'], top: -1118, height: 400 })
  const flowWithEarlier = link([earlier, vtop], -7924)
  assert.equal(computeVirtualListTop(makeScroller(8000), flowWithEarlier), 6882)

  // 3. Trailing tail rows (`pendingInbox` `.bt-umsg`, `RequestTail` `[data-bt-tail]`, `[data-bt-running]`) are never miscounted as prefix, while `data-bt-history-reloaded` and visible `.bt-earlier` are included.
  const hiddenEarlier = makeNode({ classes: ['bt-earlier'], top: 0, height: 0, width: 0, visible: false })
  const pendingMsg = makeNode({ classes: ['bt-umsg'], attrs: { 'data-pending-steering': '' }, top: 200, height: 48 })
  const reqTail = makeNode({ classes: ['bt-tail'], attrs: { 'data-bt-tail': '' }, top: 260, height: 52 })
  const runningTail = makeNode({ attrs: { 'data-bt-running': '' }, top: 400, height: 36 })
  const flowEmptyCommitted = link([hiddenEarlier, pendingMsg, reqTail, runningTail], 76)
  assert.equal(computeVirtualListTop(makeScroller(0), flowEmptyCommitted), 76)

  const reloadSep = makeNode({ classes: ['bt-time-sep'], attrs: { 'data-bt-history-reloaded': '' }, top: 76, height: 28 })
  const firstRowAtReload = makeNode({ attrs: { 'data-bt-vrow': 'u:1' }, classes: ['dsb-vrow'], top: 110, height: 48 })
  const flowReloaded = link([reloadSep, firstRowAtReload], 76)
  assert.equal(computeVirtualListTop(makeScroller(0), flowReloaded), 110)

  // 4. findOffsetEndIndex advances past runs of zero-height rows sitting at `bottom`.
  const flatOffsets = new Float64Array([0, 100, 100, 100, 100, 340])
  assert.equal(findOffsetEndIndex(flatOffsets, 100), 5)
  assert.equal(findOffsetEndIndex(flatOffsets, 99), 1)
  assert.equal(findOffsetEndIndex(flatOffsets, 340), 5)

  // 5. findLeadingPartStartIndex skips leading hidden compaction/context rows in Bot DM, stays -1 in Classic mode.
  assert.equal(findLeadingPartStartIndex([{ kind: 'compaction' }, { kind: 'context' }, { kind: 'part-start', key: 'part:2' }], false), 2)
  assert.equal(findLeadingPartStartIndex([{ kind: 'user' }, { kind: 'part-start', key: 'part:1' }], false), -1)
  assert.equal(findLeadingPartStartIndex([{ kind: 'part-start', key: 'part:0' }], true), -1)

  // 6. Desktop app.css collapses empty/claimed tool `.dsb-vrow` wrappers (including Suspense `:empty` and `[data-bt-emptied]` `.dsb-tool-wrap`), keeps `.bt-earlier` bubbles visible inside virtual scrollers, and delays initial loading shimmer.
  const css = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  assert.match(css, /\.dsb-tool-wrap:empty\b/)
  assert.match(css, /\.dsb-tool-wrap\[data-bt-emptied\]/)
  assert.match(css, /\.dsb-vrow:has\(> \.dsb-tool-wrap:only-child:empty\)/)
  assert.match(css, /\.dsb-vrow:has\(> \.dsb-tool-wrap:only-child\[data-bt-emptied\]\)/)
  assert.match(css, /\.dsb-vrow:has\(> \.dsb-tool-wrap:only-child > \[data-bt-empty\]\):not\(:has\(> \.dsb-tool-wrap > :not\(\[data-bt-empty\]\)\)\)/)
  assert.match(css, /\.dsb-scroll\[data-bt-virtual\] \.bt-earlier :is\([^)]*\.bt-bubble[^)]*\)\{content-visibility:visible;contain-intrinsic-block-size:none;contain-intrinsic-size:none\}/)
  assert.match(css, /\.dsb-initial-loading\{[^}]*animation:bt-veil-in\b/)
})

test('Bot DM transcript hides [PASS] sentinel bubbles in streaming and committed rows, keeps human pass and Classic verbatim', async () => {
  const roster = { bots: [], byId: {}, roomsById: {}, prefs: {}, exchangeTurns: {} }
  const snapshot = (records, cursor) => ({ type: 'snapshot', header: { id: 's1', cwd: '/repo' }, cursor, hasMore: false, records })
  const ev = (type, seq, time, data) => ({ type: 'event', event: { type, seq, time, data } })
  const assistantTexts = rows => rows.filter(r => r.kind === 'assistant').flatMap(r => r.texts ?? [])
  const base = [
    ev('turn/start', 1, 1000, { turn: 1 }),
    ev('user/message', 2, 1001, { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '在吗？' }] }),
  ]

  // Committed [PASS] on a human turn (no exchangeTurns sync yet) never renders.
  let log = applyFrame(emptyLog(), snapshot([...base,
    ev('assistant/message', 3, 1002, { turn: 1, step: 1, message: { content: [{ type: 'text', text: '[PASS]' }] } }),
    ev('turn/end', 4, 1003, { turn: 1, reason: { kind: 'completed' } }),
  ], 4)).log
  assert.equal(assistantTexts(buildSessionRows(log, { roster, sessionId: 's1' })).length, 0, 'committed [PASS] bubble suppressed in Bot DM')
  assert.equal(extractTurnFacts(log.events, { roster, sessionId: 's1' }).closingReplies.get(1), '', '[PASS] never becomes a closing reply')

  // Multi-step: [PASS] step stripped, later real reply renders.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'turn/start', seq: 5, time: 1100, data: { turn: 2 } },
  }).log
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'user/message', seq: 6, time: 1101, data: { turn: 2, source: { kind: 'bot', role: 'reply', senderSessionId: 'b' }, content: [{ type: 'text', text: '[Work done]' }] } },
  }).log
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'assistant/message', seq: 7, time: 1102, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '[PASS]' }] } } },
  }).log
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'assistant/message', seq: 8, time: 1103, data: { turn: 2, step: 2, message: { content: [{ type: 'text', text: '真正的回复在这里。' }] } } },
  }).log
  assert.deepEqual([...assistantTexts(buildSessionRows(log, { roster, sessionId: 's1' }))], ['真正的回复在这里。'])

  // Reasoning sharing the step survives; only the sentinel block drops.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'turn/start', seq: 9, time: 1200, data: { turn: 3 } },
  }).log
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'user/message', seq: 10, time: 1201, data: { turn: 3, source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
  }).log
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'assistant/message', seq: 11, time: 1202, data: { turn: 3, step: 1, message: { content: [{ type: 'reasoning', text: '想一下' }, { type: 'text', text: '[PASS]' }] } } },
  }).log
  const reasoningRows = buildSessionRows(log, { roster, sessionId: 's1' }).filter(r => r.kind === 'assistant' && r.turn === 3)
  assert.equal(reasoningRows.length, 1, 'reasoning keeps the row alive')
  assert.equal(reasoningRows[0].texts.length, 0)
  assert.match(reasoningRows[0].reasoning, /想一下/)

  // Human answer `pass` (bare) stays visible; bracket `【PASS】` does not.
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'assistant/message', seq: 12, time: 1203, data: { turn: 3, step: 2, message: { content: [{ type: 'text', text: 'pass' }] } } },
  }).log
  assert.deepEqual([...assistantTexts(buildSessionRows(log, { roster, sessionId: 's1' })).filter(t => t === 'pass')], ['pass'], 'bare pass on a human turn is not mis-hidden')
  log = applyFrame(log, {
    type: 'event',
    event: { type: 'assistant/message', seq: 13, time: 1204, data: { turn: 3, step: 3, message: { content: [{ type: 'text', text: '【PASS】' }] } } },
  }).log
  assert.equal(assistantTexts(buildSessionRows(log, { roster, sessionId: 's1' })).includes('【PASS】'), false)

  // Classic mode renders the sentinel verbatim in both rows and extractTurnFacts.
  const classicRows = buildSessionRows(log, { roster, sessionId: 's1', classic: true })
  assert.equal(assistantTexts(classicRows).includes('【PASS】'), true, 'Classic mode keeps [PASS] verbatim')
  assert.equal(extractTurnFacts(log.events, { roster, sessionId: 's1', classic: true }).closingReplies.get(1), '[PASS]', 'Classic extractTurnFacts keeps [PASS] verbatim')

  // Mixed Bot-triggered + human-steered turn: human override keeps bare `pass`
  // visible while still stripping `[PASS]`, and preserves `mentionRefsByText` alignment.
  const mixedLog = applyFrame(emptyLog(), snapshot([
    ev('turn/start', 1, 1000, { turn: 4 }),
    ev('user/message', 2, 1001, { turn: 4, source: { kind: 'bot', role: 'reply', senderSessionId: 'b' }, content: [{ type: 'text', text: '[Work done]' }] }),
    ev('user/message', 3, 1002, { turn: 4, source: { kind: 'user' }, content: [{ type: 'text', text: '测试过了吗？' }] }),
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 4,
        time: 1003,
        botMentions: { assistant: [[], [{ botId: 'b', name: 'Bob' }]] },
        data: { turn: 4, step: 1, message: { content: [{ type: 'text', text: '[PASS]' }, { type: 'text', text: 'pass' }] } },
      },
    },
  ], 4)).log
  const mixedRow = buildSessionRows(mixedLog, { roster, sessionId: 's1' }).find(r => r.kind === 'assistant')
  assert.deepEqual([...(mixedRow?.texts ?? [])], ['pass'], 'human steer overrides bot silent vocabulary while stripping [PASS]')
  assert.deepEqual(JSON.parse(JSON.stringify(mixedRow?.mentionRefsByText ?? null)), [[{ botId: 'b', name: 'Bob' }]], 'mentionRefsByText stays aligned after stripping [PASS]')

  const senderRows = source => buildSessionRows(applyFrame(emptyLog(), snapshot([
    ev('turn/start', 1, 1000, { turn: 4 }),
    ev('user/message', 2, 1001, { turn: 4, source: { kind: 'bot', role: 'reply', ...source }, content: [{ type: 'text', text: 'done' }] }),
  ], 2)).log, { roster, sessionId: 's1' }).filter(r => r.kind === 'event').length
  assert.equal(senderRows({ senderName: 'Check agy', workRef: 'ws_1' }), 0, 'a Worker is not another Bot, so its result draws no sender row')
  assert.equal(senderRows({ senderSessionId: 'b', workRef: 'W13' }), 1)

  // #3690 review (klarkxy): on a mixed turn the HUMAN input locks the turn out of the
  // Bot-only silent-vocabulary set. Any later silent Bot event in the SAME turn — a note,
  // a stopped/cancelled notice, or a queued relay — must NEVER re-mark the turn
  // bot-triggered and strip the human's legitimate short replies.
  const silentAfterHumanLog = applyFrame(emptyLog(), snapshot([
    ev('turn/start', 1, 1000, { turn: 5 }),
    ev('user/message', 2, 1001, { turn: 5, source: { kind: 'bot', role: 'reply', senderSessionId: 'b' }, content: [{ type: 'text', text: '[Work done]' }] }),
    ev('user/message', 3, 1002, { turn: 5, source: { kind: 'user' }, content: [{ type: 'text', text: '跑通了吗？' }] }),
    ev('assistant/message', 4, 1003, { turn: 5, step: 1, message: { content: [{ type: 'text', text: 'pass' }] } }),
    // Silent Bot traffic arriving AFTER the human spoke — the exact regression trigger.
    ev('user/message', 5, 1004, { turn: 5, source: { kind: 'bot', role: 'note', silent: true, senderSessionId: 'b' }, content: [{ type: 'text', text: 'FYI' }] }),
    ev('user/message', 6, 1005, { turn: 5, source: { kind: 'bot', role: 'stopped', senderSessionId: 'b' }, content: [{ type: 'text', text: '[Work stopped]' }] }),
    ev('turn/end', 7, 1006, { turn: 5, reason: { kind: 'completed' } }),
  ], 7)).log
  const silentAfterHumanRows = buildSessionRows(silentAfterHumanLog, { roster, sessionId: 's1' })
  assert.deepEqual([...assistantTexts(silentAfterHumanRows)], ['pass'], 'a post-human silent Bot event never re-marks the turn and strips the human reply')
  const silentAfterHumanFacts = extractTurnFacts(silentAfterHumanLog.events, { roster, sessionId: 's1' })
  assert.equal(silentAfterHumanFacts.closingReplies.get(5), 'pass', 'extractTurnFacts closing reply survives post-human silent Bot traffic')

  // Inverse direction: Bot relay first, human input second IN THE SAME TURN — the pair is
  // detected for visibility even though the relay was a silent internal note.
  const noteFirstLog = applyFrame(emptyLog(), snapshot([
    ev('turn/start', 1, 1000, { turn: 6 }),
    ev('user/message', 2, 1001, { turn: 6, source: { kind: 'bot', role: 'note', silent: true, senderSessionId: 'b' }, content: [{ type: 'text', text: 'internal' }] }),
    ev('user/message', 3, 1002, { turn: 6, source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }),
    ev('assistant/message', 4, 1003, { turn: 6, step: 1, message: { content: [{ type: 'text', text: 'pass' }] } }),
    ev('turn/end', 5, 1004, { turn: 6, reason: { kind: 'completed' } }),
  ], 5)).log
  assert.deepEqual([...assistantTexts(buildSessionRows(noteFirstLog, { roster, sessionId: 's1' }))], ['pass'], 'a silent Bot note before the human input still pairs the turn and never strips the reply')

  // #3690 review (klarkxy P2): pre-turn/start race batch — a Bot request AND the human input
  // both land BEFORE turn/start. The collision is still detected (pendingSeenBot), the
  // silent-vocabulary set is locked by the human (pBot === 2), and `pass` is never stripped.
  const preTurnRaceLog = applyFrame(emptyLog(), snapshot([
    { type: 'event', event: { type: 'user/message', seq: 8, time: 1007, data: { source: { kind: 'bot', role: 'request', senderSessionId: 'b', exchangeId: 'x-race' }, content: [{ type: 'text', text: '[Work #W1 from Worker]\ninternal' }] } } },
    { type: 'event', event: { type: 'user/message', seq: 9, time: 1008, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '结果呢？' }] } } },
    ev('turn/start', 10, 1009, { turn: 7 }),
    ev('assistant/message', 11, 1010, { turn: 7, step: 1, message: { content: [{ type: 'text', text: 'pass' }] } }),
    ev('turn/end', 12, 1011, { turn: 7, reason: { kind: 'completed' } }),
  ], 12)).log
  const preTurnRaceRows = buildSessionRows(preTurnRaceLog, { roster, sessionId: 's1' })
  assert.deepEqual([...assistantTexts(preTurnRaceRows)], ['pass'], 'pre-turn/start mixed batch: human input locks silent vocabulary, pass survives')
  assert.equal(extractTurnFacts(preTurnRaceLog.events, { roster, sessionId: 's1' }).closingReplies.get(7), 'pass', 'extractTurnFacts keeps the pre-turn race reply too')

  // Streaming anti-flash: `[` -> `[PA` -> `[PASS]` shows no bubble; `[1] 正常回复` shows at once.
  const streamLog = applyFrame(emptyLog(), snapshot([
    ev('turn/start', 1, 1000, { turn: 1 }),
    ev('user/message', 2, 1001, { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '在吗？' }] }),
  ], 2)).log
  let live = applyFrame(streamLog, { type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-pass', revision: 1, turn: 1, step: 1, startedAfterSeq: 2 } }).log
  let revision = 1
  let chunkIndex = 0
  const chunk = (body) => {
    revision += 1
    const frame = { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-pass', revision, index: chunkIndex, time: 2000 + revision, chunk: body } }
    chunkIndex += 1
    live = applyFrame(live, frame).log
    return live
  }
  chunk({ type: 'block-start', index: 0, blockType: 'text' })
  for (const piece of ['[', 'PA', 'SS', ']']) {
    chunk({ type: 'text-delta', index: 0, text: piece })
    assert.equal(assistantTexts(buildSessionRows(live, { roster, sessionId: 's1' })).length, 0, `streaming prefix ${JSON.stringify(piece)} renders no bubble`)
  }
  chunk({ type: 'text-delta', index: 0, text: ' 后面补一句' })
  const followed = buildSessionRows(live, { roster, sessionId: 's1' })
  assert.deepEqual([...assistantTexts(followed)], ['[PASS] 后面补一句'], 'deviation past the sentinel renders immediately')

  // Closed non-PASS brackets (`[]`, `[ ]`, `[P]`) render immediately during streaming.
  for (const literal of ['[]', '[ ]', '[P]']) {
    let lit = applyFrame(streamLog, { type: 'assistant-stream', frame: { type: 'start', attemptId: `att-${literal}`, revision: 1, turn: 1, step: 1, startedAfterSeq: 2 } }).log
    lit = applyFrame(lit, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: `att-${literal}`, revision: 2, index: 0, time: 2100, chunk: { type: 'block-start', index: 0, blockType: 'text' } } }).log
    lit = applyFrame(lit, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: `att-${literal}`, revision: 3, index: 1, time: 2101, chunk: { type: 'text-delta', index: 0, text: literal } } }).log
    assert.deepEqual([...assistantTexts(buildSessionRows(lit, { roster, sessionId: 's1' }))], [literal], `${JSON.stringify(literal)} must not be held back as a [PASS] prefix`)
  }

  // Reasoning + streaming `[` -> `[PA` -> `[PASS]` keeps reasoning alive without flashing `[PA`.
  let rLive = applyFrame(streamLog, { type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-rpass', revision: 1, turn: 1, step: 1, startedAfterSeq: 2 } }).log
  let rRev = 1
  let rIdx = 0
  const rChunk = (body) => {
    rRev += 1
    rLive = applyFrame(rLive, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-rpass', revision: rRev, index: rIdx++, time: 2200 + rRev, chunk: body } }).log
  }
  rChunk({ type: 'block-start', index: 0, blockType: 'reasoning' })
  rChunk({ type: 'reasoning-delta', index: 0, text: '先核查一下' })
  rChunk({ type: 'block-end', index: 0, block: { type: 'reasoning', text: '先核查一下' } })
  rChunk({ type: 'block-start', index: 1, blockType: 'text' })
  for (const piece of ['[', 'PA', 'SS', ']']) {
    rChunk({ type: 'text-delta', index: 1, text: piece })
    const rRows = buildSessionRows(rLive, { roster, sessionId: 's1' }).filter(r => r.kind === 'assistant')
    assert.equal(rRows.length, 1, 'reasoning row remains visible while sentinel streams')
    assert.match(rRows[0].reasoning, /先核查一下/)
    assert.deepEqual([...rRows[0].texts], [], `reasoning+streaming prefix ${JSON.stringify(piece)} must not flash`)
  }

  // Completed prefix text block (`[PA`) renders immediately on `block-end` (even before any next block starts).
  let closedPref = applyFrame(streamLog, { type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-closed-pref', revision: 1, turn: 1, step: 1, startedAfterSeq: 2 } }).log
  closedPref = applyFrame(closedPref, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-closed-pref', revision: 2, index: 0, time: 2300, chunk: { type: 'block-start', index: 0, blockType: 'text' } } }).log
  closedPref = applyFrame(closedPref, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-closed-pref', revision: 3, index: 1, time: 2301, chunk: { type: 'text-delta', index: 0, text: '[PA' } } }).log
  assert.deepEqual([...assistantTexts(buildSessionRows(closedPref, { roster, sessionId: 's1' }))], [], 'open trailing [PA held back')
  closedPref = applyFrame(closedPref, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-closed-pref', revision: 4, index: 2, time: 2302, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: '[PA' } } } }).log
  assert.deepEqual([...assistantTexts(buildSessionRows(closedPref, { roster, sessionId: 's1' }))], ['[PA'], 'closed [PA text block renders immediately on block-end')
  // Trailing metadata (`usage`) after `block-end` must not re-hide the closed `[PA` block.
  closedPref = applyFrame(closedPref, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-closed-pref', revision: 5, index: 3, time: 2303, chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } } } }).log
  assert.deepEqual([...assistantTexts(buildSessionRows(closedPref, { roster, sessionId: 's1' }))], ['[PA'], 'usage chunk after block-end keeps closed [PA visible')
  // Snapshot reconnect wrapping `block-end` inside `record.chunk` also keeps closed `[PA` visible.
  const reconLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 2,
    hasMore: false,
    records: [
      ev('turn/start', 1, 1000, { turn: 1 }),
      ev('user/message', 2, 1001, { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '在吗？' }] }),
    ],
    assistantStream: {
      revision: 5,
      activeAttempt: {
        attemptId: 'att-recon',
        turn: 1,
        step: 1,
        startedAfterSeq: 2,
        nextIndex: 3,
        stream: [
          { type: 'chunk', index: 0, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
          { type: 'chunk', index: 1, chunk: { type: 'text-delta', index: 0, text: '[PA' } },
          { type: 'chunk', index: 2, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: '[PA' } } },
        ],
      },
    },
  }).log
  assert.deepEqual([...assistantTexts(buildSessionRows(reconLog, { roster, sessionId: 's1' }))], ['[PA'], 'snapshot reconnect unwraps record.chunk block-end for closed [PA')
  // Snapshot reconnect with an open `text-chunks` stream still holds back `[PA`.
  const reconOpenLog = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo' },
    cursor: 2,
    hasMore: false,
    records: [
      ev('turn/start', 1, 1000, { turn: 1 }),
      ev('user/message', 2, 1001, { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '在吗？' }] }),
    ],
    assistantStream: {
      revision: 3,
      activeAttempt: {
        attemptId: 'att-recon-open',
        turn: 1,
        step: 1,
        startedAfterSeq: 2,
        nextIndex: 1,
        stream: [
          { type: 'text-chunks', index: 0, time0: 2100, dt: [1], texts: ['[', 'PA'] },
        ],
      },
    },
  }).log
  assert.deepEqual([...assistantTexts(buildSessionRows(reconOpenLog, { roster, sessionId: 's1' }))], [], 'snapshot reconnect with open text-chunks holds back [PA prefix')
  closedPref = applyFrame(closedPref, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-closed-pref', revision: 6, index: 4, time: 2304, chunk: { type: 'block-start', index: 1, blockType: 'reasoning' } } }).log
  closedPref = applyFrame(closedPref, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-closed-pref', revision: 7, index: 5, time: 2305, chunk: { type: 'reasoning-delta', index: 1, text: '思考中' } } }).log
  assert.deepEqual([...assistantTexts(buildSessionRows(closedPref, { roster, sessionId: 's1' }))], ['[PA'], 'closed [PA text block stays visible once next block starts')

  // Bare handoff and `silent: true` notices never skew Bot vs user turn classification,
  // regardless of arrival order before `turn/start`.
  for (const [label, preEvents] of [
    ['handoff-then-reply', [
      ev('user/message', 1, 1000, { source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: 'handoff' }] }),
      ev('user/message', 2, 1001, { source: { kind: 'bot', role: 'reply', senderSessionId: 'b' }, content: [{ type: 'text', text: '[Work done]' }] }),
    ]],
    ['reply-then-handoff', [
      ev('user/message', 1, 1000, { source: { kind: 'bot', role: 'reply', senderSessionId: 'b' }, content: [{ type: 'text', text: '[Work done]' }] }),
      ev('user/message', 2, 1001, { source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: 'handoff' }] }),
    ]],
    ['silent-note-then-reply', [
      ev('user/message', 1, 1000, { source: { kind: 'bot', role: 'note', silent: true }, content: [{ type: 'text', text: '[Note]' }] }),
      ev('user/message', 2, 1001, { source: { kind: 'bot', role: 'reply', senderSessionId: 'b' }, content: [{ type: 'text', text: '[Work done]' }] }),
    ]],
  ]) {
    const orderLog = applyFrame(emptyLog(), snapshot([
      ...preEvents,
      ev('turn/start', 3, 1002, { turn: 1 }),
      ev('assistant/message', 4, 1003, { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'pass' }] } }),
    ], 4)).log
    assert.deepEqual([...assistantTexts(buildSessionRows(orderLog, { roster, sessionId: 's1' }))], [], `${label}: bare pass stays hidden on bot reply turn`)
  }
  // A `silent: true` note before a `continue` (user resume) turn must not misclassify it as Bot-triggered.
  const contLog = applyFrame(emptyLog(), snapshot([
    ev('user/message', 1, 1000, { source: { kind: 'bot', role: 'note', silent: true }, content: [{ type: 'text', text: '[Note]' }] }),
    ev('turn/start', 2, 1001, { turn: 1 }),
    ev('user/message', 3, 1002, { turn: 1, source: { kind: 'bot', role: 'continue' }, content: [{ type: 'text', text: 'continue' }] }),
    ev('assistant/message', 4, 1003, { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'pass' }] } }),
    ev('assistant/message', 5, 1004, { turn: 1, step: 2, message: { content: [{ type: 'text', text: '[PASS]' }] } }),
  ], 5)).log
  assert.deepEqual([...assistantTexts(buildSessionRows(contLog, { roster, sessionId: 's1' }))], ['pass'], 'continue turn keeps bare pass visible while stripping [PASS]')

  // Real SessionTranscript production call forwards `classic` to `extractTurnFacts` via `noteTurnFacts`.
  let notedClassicFacts = null
  const classicInst = mount(SessionTranscript, {
    log,
    sessionId: 's1',
    bot: { id: 's1', name: 'Classic' },
    roster,
    actions: { noteTurnFacts: (_sid, facts) => { notedClassicFacts = facts } },
    classic: true,
  })
  try {
    classicInst.render()
    assert.equal(notedClassicFacts?.closingReplies?.get(1), '[PASS]', 'SessionTranscript forwards classic=true to extractTurnFacts')
  } finally {
    classicInst.unmount()
  }
})

test('UserImageThumb retries failed preview loads with backoff, then by click, and cleans timers on unmount', async () => {
  const roster = {
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
    rooms: [], roomsById: {}, prefs: {}, exchangeTurns: {},
  }
  const makeLog = (attachmentId) => applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 'b1', cwd: '/repo' },
    cursor: 1,
    hasMore: false,
    records: [{
      type: 'event',
      event: {
        seq: 1,
        time: 1000,
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [{ type: 'image', attachment: { attachmentId, name: 'photo.png', width: 10, height: 10 } }],
        },
      },
    }],
  }).log
  const imgs = tree => all(tree, n => n.type === 'img' && n.props?.className === 'dsb-uimg')
  const placeholders = tree => all(tree, n => n.type === 'button' && n.props?.className === 'bt-ufile')

  // Controllable timers: record delays, fire manually.
  const realSetTimeout = sandbox.setTimeout
  const realClearTimeout = sandbox.clearTimeout
  const pending = []
  sandbox.setTimeout = (fn, ms) => { const entry = { fn, ms, cleared: false }; pending.push(entry); return entry }
  sandbox.clearTimeout = (entry) => { if (entry) entry.cleared = true }
  const fireNext = () => { const entry = pending.shift(); assert.ok(entry, 'expected a scheduled retry timer'); assert.equal(entry.cleared, false); entry.fn() }

  const prevCall = sandbox.__testCall
  let failCount = 0
  let calls = 0
  sandbox.__testCall = async (endpoint) => {
    if (endpoint !== 'image') return {}
    calls += 1
    if (calls <= failCount) return null
    return { mime: 'image/png', data: 'iVBORw0KGgo=' }
  }
  try {
    // Phase 1: first load fails (consumes retry #1 -> 400ms), retry succeeds,
    // then <img> decode fails and shares the same bounded retry budget (1200ms, 3000ms).
    failCount = 1
    calls = 0
    let inst = mount(SessionTranscript, { log: makeLog('att-retry-auto'), sessionId: 'b1', bot: roster.byId.b1, roster, actions: { openSession() {}, noteTurnTime() {} } })
    inst.render()
    await tick()
    let tree = inst.render()
    assert.equal(imgs(tree).length, 0, 'failed first load keeps the placeholder')
    assert.equal(placeholders(tree).length, 1, 'placeholder is a clickable retry button')
    assert.equal(pending[0]?.ms, 400, 'first backoff is 400ms')
    fireNext()
    await tick()
    tree = inst.render()
    assert.equal(imgs(tree).length, 1, 'backoff retry renders the thumbnail')
    assert.equal(calls, 2)
    // Repeated decode failure on the same bad URL must NOT loop infinitely:
    // onError consumes remaining backoff slots (1200ms, 3000ms), forces fresh host
    // fetches, and stops on the clickable placeholder once the budget is exhausted.
    imgs(tree)[0].props.onError()
    inst.render()
    tree = inst.render()
    assert.equal(imgs(tree).length, 0, 'decode error immediately falls back to placeholder')
    assert.equal(pending[0]?.ms, 1200, 'decode error uses second backoff slot (1200ms)')
    fireNext()
    await tick()
    tree = inst.render()
    assert.equal(calls, 3, 'decode error retry bypasses stale cache and fetches fresh')
    assert.equal(imgs(tree).length, 0, 'same broken URL is not remounted')
    assert.equal(pending[0]?.ms, 3000, 'final backoff slot (3000ms) scheduled')
    fireNext()
    await tick()
    tree = inst.render()
    assert.equal(calls, 4, 'final fresh retry executes')
    assert.equal(imgs(tree).length, 0, 'still broken URL stays on placeholder')
    assert.equal(pending.length, 0, 'retry budget exhausted — no infinite loop')
    assert.equal(placeholders(tree).length, 1, 'exhausted placeholder remains clickable')
    inst.unmount()

    // Phase 1b: direct previewUrl decode failure falls back to non-clickable placeholder.
    const directLog = applyFrame(emptyLog(), {
      type: 'snapshot',
      header: { id: 'b1', cwd: '/repo' },
      cursor: 1,
      hasMore: false,
      records: [{
        type: 'event',
        event: {
          seq: 1,
          time: 1000,
          type: 'user/message',
          data: {
            source: { kind: 'user' },
            content: [{ type: 'image', attachment: { previewUrl: 'blob:broken', name: 'direct.png', width: 10, height: 10 } }],
          },
        },
      }],
    }).log
    inst = mount(SessionTranscript, { log: directLog, sessionId: 'b1', bot: roster.byId.b1, roster, actions: { openSession() {}, noteTurnTime() {} } })
    tree = inst.render()
    assert.equal(imgs(tree).length, 1, 'direct previewUrl renders img initially')
    imgs(tree)[0].props.onError()
    tree = inst.render()
    assert.equal(imgs(tree).length, 0, 'direct previewUrl decode error falls back to placeholder')
    assert.equal(all(tree, n => n.type === 'span' && n.props?.className === 'bt-ufile').length, 1, 'direct preview placeholder is a static span')
    inst.unmount()

    // Phase 2: all bounded retries fail (1 + 3 attempts), then a click retries.
    failCount = 4
    calls = 0
    pending.length = 0
    inst = mount(SessionTranscript, { log: makeLog('att-retry-click'), sessionId: 'b1', bot: roster.byId.b1, roster, actions: { openSession() {}, noteTurnTime() {} } })
    inst.render()
    await tick()
    tree = inst.render()
    for (const delay of [400, 1200, 3000]) {
      assert.equal(pending[0]?.ms, delay, `backoff ${delay}ms scheduled`)
      fireNext()
      await tick()
      tree = inst.render()
    }
    assert.equal(calls, 4, 'bounded retries exhausted after 1 + 3 attempts')
    assert.equal(imgs(tree).length, 0)
    assert.equal(pending.length, 0, 'no further automatic retry is scheduled')
    failCount = 4 // next call (5th) succeeds
    placeholders(tree)[0].props.onClick()
    inst.render()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(imgs(tree).length, 1, `clicking the exhausted placeholder retries and renders (calls=${calls} pending=${pending.length})`)
    assert.equal(calls, 5)
    inst.unmount()

    // Phase 3: unmount with a pending retry timer clears it without errors.
    failCount = 99
    calls = 0
    pending.length = 0
    inst = mount(SessionTranscript, { log: makeLog('att-retry-unmount'), sessionId: 'b1', bot: roster.byId.b1, roster, actions: { openSession() {}, noteTurnTime() {} } })
    inst.render()
    await tick()
    assert.equal(pending.length, 1, 'a retry timer is pending before unmount')
    const entry = pending[0]
    inst.unmount()
    assert.equal(entry.cleared, true, 'unmount clears the pending retry timer')
    await tick()
    inst.render()
    assert.equal(calls, 1, 'no load fires after unmount')
  } finally {
    sandbox.setTimeout = realSetTimeout
    sandbox.clearTimeout = realClearTimeout
    sandbox.__testCall = prevCall
  }
})

test('a turn the Bot started itself opens with one line, and leaves none when it had nothing to tell', () => {
  const event = (type, seq, data) => ({ type, seq, time: 1000 + seq, data })
  const turnOf = (turn, seq, source, text) => [
    event('turn/start', seq, { turn }),
    event('user/message', seq + 1, { turn, source: { kind: 'bot', ...source }, content: [{ type: 'text', text: '[Your own time · what you take care of]\nWork' }] }),
    event('assistant/message', seq + 2, { turn, step: 1, message: { content: [{ type: 'text', text }] } }),
    event('turn/end', seq + 3, { turn, reason: { kind: 'completed' } }),
  ]
  const log = {
    events: [
      ...turnOf(1, 1, { role: 'own-time' }, 'The links are checked.'),
      ...turnOf(2, 5, { role: 'come-back', note: 'See if the build passed' }, 'It passed.'),
      ...turnOf(3, 9, { role: 'own-time' }, '[PASS]'),
      ...turnOf(4, 13, { role: 'own-time', retried: true }, '[PASS]'),
    ],
    writing: null,
  }
  const roster = { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {}, exchangeTurns: { s1: [3, 4] } }
  const rows = buildSessionRows(log, { roster, sessionId: 's1' }).filter(row => row.kind === 'event')
  assert.deepEqual([...rows].map(row => [row.turn, row.eventKind, row.text]), [[1, 'own-time', undefined], [2, 'come-back', 'See if the build passed']])
  // The line is there while the Bot still works, before the turn turns out silent.
  const open = buildSessionRows({ ...log, events: log.events.slice(0, 10) }, { roster: { ...roster, exchangeTurns: {} }, sessionId: 's1' })
  assert.equal([...open].filter(row => row.kind === 'event').length, 3)
})
