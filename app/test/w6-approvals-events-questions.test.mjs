import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { claimsFor } from '../node_modules/ds-bot/src/host/claims.js'
import { roomItems } from '../node_modules/ds-bot/src/host/mobile.js'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { HeaderPill } from './ds-bot/src/client/header.js'
      export { ApprovalTail, foregroundApprovalsOf } from './app/ui/src/approval-tail.js'
      export { makeTailContext } from './ds-bot/src/client/request-registry.js'
      export { buildSessionRows } from './app/ui/src/session-transcript.js'
      export { SessionTranscript } from './app/ui/src/session-chat.js'
      export { adaptRoomItem } from './app/ui/src/chat-transcript.js'
      export { ChatRows, EarlierParts } from './ds-bot/src/client/cells.js'
      export { migrateReactionKeys } from './ds-bot/src/client/reaction-key.js'
      export { toggleReaction } from './ds-bot/src/client/shared-map.js'
      export { ClassicQuestionTail, clearClassicQuestionProgress } from './app/ui/src/classic-questions.js'
      export { ClassicPlanCard } from './app/ui/src/classic-plan-view.js'
      export { Composer } from './app/ui/src/composer-area.js'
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
    name: 'w6-prd-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: 'as.js', namespace: 'prd-as' }))
      bundler.onLoad({ filter: /.*/, namespace: 'prd-as' }, () => ({
        contents: `export const assembleAssistantStream = () => null; export const createAssistantStreamAccumulator = () => ({ apply() {}, snapshot: () => null })`,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dp.js', namespace: 'prd-dp' }))
      bundler.onLoad({ filter: /.*/, namespace: 'prd-dp' }, () => ({
        contents: `
          import { createElement as h } from 'react'
          export const MarkdownText = ({ text }) => h('div', { className: 'md_markdown', 'data-md': '1' }, text)
          export const writeClipboard = async () => true
          export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
          export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
          export const CopyableText = ({ text }) => text
          export const Shimmer = ({ children }) => children
          export const Spinner = () => null
          export const FishLogo = () => null
          export const InlineNotice = ({ children }) => children
          export const Pill = ({ children }) => children
          export const Button = ({ children }) => children
          export const Modal = () => null
          export const Tooltip = ({ children }) => children
          export const formatDuration = ms => ms + 'ms'
        `,
        loader: 'js',
      }))
    },
  }],
})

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
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
  useId: () => slot(() => `id-${++idSeq}`),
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

const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require ${name}`)
  },
  console: { ...console, error() {} },
  setTimeout: () => 0,
  clearTimeout() {},
  setInterval: () => 0,
  clearInterval() {},
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  document: {
    body: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  },
  MutationObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  window: {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  },
}
runInNewContext(outputFiles[0].text, sandbox)

const {
  HeaderPill,
  ApprovalTail,
  makeTailContext,
  buildSessionRows,
  SessionTranscript,
  adaptRoomItem,
  ChatRows,
  migrateReactionKeys,
  toggleReaction,
  ClassicQuestionTail,
  clearClassicQuestionProgress,
  ClassicPlanCard,
  Composer,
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
        const rendered = node.type.prototype instanceof MiniComponent
          ? new node.type(node.props).render()
          : node.type(node.props)
        return expand(rendered, `${key}:fn`)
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
    unmount() {
      for (const st of states.values()) {
        for (const s of st.slots) s?.cleanup?.()
      }
      states.clear()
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

test('W6 PR D: Bot DM foreground approvals belong only to ApprovalDock when dockOwnsForegroundApprovals is true; HeaderPill keeps background & group approvals', () => {
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1' }
  const room = { id: 'r1', name: 'Launch', members: ['b1'], sessionId: 'r1' }
  const roster = { ready: true, bots: [bot], byId: { b1: bot }, rooms: [room], roomsById: { r1: room }, prefs: {} }
  const work = {
    bots: {},
    approvals: [
      { id: 'fg-1', botId: 'b1', sessionId: 'b1', tool: 'bash', reason: 'Run build', answerable: true },
      { id: 'bg-1', botId: 'b1', sessionId: 't1', taskId: 'task-1', tool: 'bash', reason: 'Bg deploy', answerable: true },
      { id: 'rm-1', botId: 'b1', roomId: 'r1', sessionId: 'g1', tool: 'bash', reason: 'Group task', answerable: true },
    ],
  }
  const baseHeaderProps = {
    useRoster: s => s(roster),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionStatus: s => s(new Map()),
    useSession: s => s({}),
    useActivity: s => s({}),
    useTurnClock: s => s({}),
    useLive: s => s({}),
    useUi: s => s({}),
    useWork: s => s(work),
    useComputer: s => s({}),
    useConversationViews: s => s([]),
    selectView: () => {},
    actions: { beginVisit() {}, endVisit() {}, toggleDetails() {}, clearLive() {} },
  }

  // Desktop Bot DM: HeaderPill omits foreground approval when dockOwnsForegroundApprovals=true, keeps bg-1.
  const desktopDmOnlyFg = mount(HeaderPill, {
    ...baseHeaderProps,
    sessionId: 'b1',
    dockOwnsForegroundApprovals: true,
    useWork: s => s({ bots: {}, approvals: [work.approvals[0]] }),
  })
  const desktopTree = desktopDmOnlyFg.render()
  assert.equal(all(desktopTree, n => String(n.props?.className ?? '').includes('bt-approval-pod')).length, 0,
    'Desktop HeaderPill must NOT claim Bot DM foreground approvals owned by ApprovalDock')

  // ApprovalTail claims fg-1.
  const dock = mount(ApprovalTail, {
    ctx: makeTailContext({ botId: 'b1', sessionId: 'b1', hooks: { useWork: s => s(work) }, actions: {}, readOnly: false }),
  })
  assert.match(textOf(dock.render()), /Run build/)

  // Desktop HeaderPill still renders background-task approval and group approval.
  const desktopDmBg = mount(HeaderPill, {
    ...baseHeaderProps,
    sessionId: 'b1',
    dockOwnsForegroundApprovals: true,
    useWork: s => s({ bots: {}, approvals: [work.approvals[1]] }),
  })
  assert.match(textOf(desktopDmBg.render()), /waiting for your approval/i)

  const desktopGroup = mount(HeaderPill, {
    ...baseHeaderProps,
    sessionId: 'r1',
    dockOwnsForegroundApprovals: true,
    useWork: s => s({ bots: {}, approvals: [work.approvals[2]] }),
  })
  assert.match(textOf(desktopGroup.render()), /waiting for your approval/i)

  // Plugin mode (default dockOwnsForegroundApprovals=false) still shows foreground approval in HeaderPill.
  const pluginDm = mount(HeaderPill, {
    ...baseHeaderProps,
    sessionId: 'b1',
    useWork: s => s({ bots: {}, approvals: [work.approvals[0]] }),
  })
  assert.match(textOf(pluginDm.render()), /waiting for your approval/i)

  // Unified null/undefined predicate: roomId: null, taskId: null, omitted answerable still match in HeaderPill & ApprovalTail.
  const nullishApproval = { id: 'fg-null', botId: 'b1', sessionId: 'b1', roomId: null, taskId: null, tool: 'bash', reason: 'Nullish fields' }
  const dockNullish = mount(ApprovalTail, {
    ctx: makeTailContext({ botId: 'b1', sessionId: 'b1', hooks: { useWork: s => s({ bots: {}, approvals: [nullishApproval] }) }, actions: {}, readOnly: false }),
  })
  assert.match(textOf(dockNullish.render()), /Nullish fields/)
  const headerNullish = mount(HeaderPill, {
    ...baseHeaderProps,
    sessionId: 'b1',
    dockOwnsForegroundApprovals: false,
    useWork: s => s({ bots: {}, approvals: [nullishApproval] }),
  })
  assert.match(textOf(headerNullish.render()), /waiting for your approval/i)
})

test('W6 PR D: current segment renders ask_back & answer, hides silent/note/cancelled; real object claims render end-to-end; unified reaction identity + multi-rollover migration + earlier-part Reply target active sessionId', (t) => {
  const bot1 = { id: 'b1', name: 'Chief', sessionId: 'b1-part3', parts: ['b1-part1', 'b1-part2'] }
  const bot2 = { id: 'b2', name: 'Writer', sessionId: 'b2' }
  const room = { id: 'r1', name: 'Launch', members: ['b1', 'b2'], sessionId: 'r1-part2', ownParts: ['r1-part1'] }
  const roster = {
    ready: true,
    bots: [bot1, bot2],
    byId: { b1: bot1, 'b1-part1': bot1, 'b1-part2': bot1, 'b1-part3': bot1, b2: bot2 },
    rooms: [room],
    roomsById: { r1: room, 'r1-part1': room, 'r1-part2': room },
    prefs: {},
  }

  const log = {
    header: { id: 'b1-part3', cwd: '/repo' },
    events: [
      { type: 'user/message', seq: 1, time: 100, data: { turn: 1, source: { kind: 'bot', role: 'ask_back', senderSessionId: 'b2', senderName: 'Writer' }, content: [{ type: 'text', text: '?' }] } },
      { type: 'user/message', seq: 2, time: 200, data: { turn: 2, source: { kind: 'bot', role: 'answer', senderSessionId: 'b2', senderName: 'Writer' }, content: [{ type: 'text', text: '!' }] } },
      { type: 'user/message', seq: 3, time: 300, data: { turn: 3, source: { kind: 'bot', role: 'cancelled', senderSessionId: 'b2', senderName: 'Writer' }, content: [{ type: 'text', text: 'x' }] } },
      { type: 'user/message', seq: 4, time: 400, data: { turn: 4, source: { kind: 'bot', role: 'note', senderSessionId: 'b2', senderName: 'Writer' }, content: [{ type: 'text', text: 'n' }] } },
      { type: 'user/message', seq: 5, time: 500, data: { turn: 5, source: { kind: 'bot', role: 'reply', silent: true, senderSessionId: 'b2', senderName: 'Writer' }, content: [{ type: 'text', text: 'silent' }] } },
    ],
    writing: null,
  }
  const rows = buildSessionRows(log, roster, 'b1-part3')
  assert.deepEqual(plain(rows.map(r => r.eventKind)), ['ask_back', 'answer'], 'silent, note, and cancelled events must produce 0 rows in current segment')

  const tx = mount(SessionTranscript, {
    log,
    sessionId: 'b1-part3',
    bot: bot1,
    roster,
    actions: { openExchange() {}, openFile() {} },
    useUi: s => s({}),
    useRoster: s => s(roster),
  })
  const txTree = tx.render()
  const groupToggle = all(txTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-event-group-toggle'))[0]
  if (groupToggle) groupToggle.props.onClick()
  const txText = textOf(tx.render())
  assert.match(txText, /Question from/)
  assert.match(txText, /Answer from/)
  assert.equal(txText.includes('Note from'), false)
  assert.equal(txText.includes('Cancelled by'), false)

  // Real host `claimsFor` -> `roomItems` -> desktop `adaptRoomItem` -> `ChatRows` / `GroupMessage` -> `claimLines`.
  const claimsDir = mkdtempSync(join(tmpdir(), 'ds-bot-app-claims-'))
  t.after(() => rmSync(claimsDir, { recursive: true, force: true }))
  const replyText = '正在导出报告到 [report](./out/report.pptx)，稍后汇报。'
  const realClaims = claimsFor({ text: replyText, base: claimsDir, worked: false, subagents: false, runningJobs: 0, calledPeer: false })
  assert.deepEqual(realClaims, { missingFiles: ['./out/report.pptx'], inProgress: true })
  const hostRoomItems = roomItems([
    { type: 'turn/start', seq: 1, time: 490, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, time: 495, data: { callId: 'call-g1', name: 'group_relay' } },
    {
      type: 'tool/result',
      seq: 3,
      time: 500,
      data: {
        message: {
          toolCallId: 'call-g1',
          content: [{ type: 'text', text: JSON.stringify({ replies: [{ botId: 'b2', name: 'Writer', text: replyText, time: 500, roomSeq: 12, claims: realClaims }] }) }],
        },
      },
    },
  ]).items
  const adapted = adaptRoomItem({ ...hostRoomItems[0], sessionId: 'r1-part2' })
  assert.deepEqual(plain(adapted.claims), { missingFiles: ['./out/report.pptx'], inProgress: true })
  const claimsView = mount(ChatRows, {
    items: [adapted],
    sessionId: 'r1-part2',
    roster,
    actions: { openSession() {}, quote() {} },
    useUi: s => s({}),
  })
  const claimsText = textOf(claimsView.render())
  assert.match(claimsText, /No background work detected/, 'desktop group transcript must render real object-shaped inProgress claim')
  assert.match(claimsText, /File not found: \.\/out\/report\.pptx/, 'desktop group transcript must render real object-shaped missingFiles claim')
  // Malformed/empty claims objects or arrays are ignored cleanly.
  assert.equal(adaptRoomItem({ kind: 'bot', id: 6, botId: 'b2', text: 'Ok', time: 501, claims: {} }).claims, undefined)
  assert.equal(adaptRoomItem({ kind: 'bot', id: 7, botId: 'b2', text: 'Ok', time: 502, claims: ['invalid'] }).claims, undefined)

  // Reactions: canonical `${partSessionId}:msg:${seq}` survives rollover on BOTH first and non-first consecutive bot messages,
  // legacy keys (including 2+ rollovers ago under `b1-part2:2000` when active is `b1-part3`) recover and migrate idempotently,
  // and Reply quotes into current active sessionId.
  const quoted = []
  const uiState = {
    reactions: {
      'b1-part1:msg:14': { 0: ['🔥'] },
      'b1-part1:msg:18': { 0: ['✅'] },
      'b1-part2:2000': { 0: ['❤️'] }, // saved 2 rollovers ago while b1-part2 was current for a b1-part1 message
    },
  }
  const reactionActions = {
    quote: (sid, text) => quoted.push([sid, text]),
    toggleReaction: (key, index, emoji, legacyKeys) => {
      uiState.reactions = toggleReaction(migrateReactionKeys(uiState.reactions, key, legacyKeys), key, index, emoji)
    },
    migrateReactions: (key, legacyKeys) => {
      uiState.reactions = migrateReactionKeys(uiState.reactions, key, legacyKeys)
    },
  }
  const botRows = mount(ChatRows, {
    items: [
      { kind: 'bot', sessionId: 'b1-part1', turn: 2, seq: 14, step: 1, text: 'Step 1 reply', time: 1000 },
      { kind: 'bot', sessionId: 'b1-part1', turn: 2, seq: 18, step: 2, text: 'Step 2 non-first reply', time: 1100 },
      { kind: 'user', sessionId: 'b1-part1', text: 'Next', time: 1500 },
      { kind: 'bot', sessionId: 'b1-part1', turn: 3, seq: 20, step: 1, text: 'Legacy reacted reply', time: 2000 },
    ],
    sessionId: 'b1-part3',
    roster,
    actions: reactionActions,
    useUi: s => s(uiState),
  })
  const botTree = botRows.render()
  const botText = textOf(botTree)
  assert.match(botText, /🔥/, 'canonical reaction on first bot message must survive rollover')
  assert.match(botText, /✅/, 'canonical reaction on non-first consecutive bot message must survive rollover')
  assert.match(botText, /❤️/, 'legacy reaction from 2+ rollovers ago must stay visible')
  assert.deepEqual(plain(uiState.reactions['b1-part1:msg:20']), { 0: ['❤️'] }, 'legacy reaction must migrate into canonical key')
  assert.equal(Object.hasOwn(uiState.reactions, 'b1-part2:2000'), false, 'migrated legacy key must be removed')
  const replyBtns = all(botTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Reply')
  assert.equal(replyBtns.length, 3, 'every earlier-part Bot message must render Reply button')
  replyBtns[0].props.onClick()
  assert.deepEqual(quoted[0], ['b1-part3', 'Step 1 reply'], 'Reply on earlier-part Bot message must target current active sessionId')

  const groupUiState = {
    reactions: {
      'r1-part2:post:1': { 0: ['🎉'] },
      'r1-part2:post:9': { 0: ['🙌'] },
    },
  }
  const groupRows = mount(ChatRows, {
    items: [
      { kind: 'post', sessionId: 'r1-part1', seq: 1, botId: 'b2', text: 'Part 1 unreacted reply', time: 1000 },
      { kind: 'post', sessionId: 'r1-part2', seq: 1, botId: 'b2', text: 'Part 2 reacted reply', time: 2000 },
      { kind: 'post', sessionId: 'r1-part1', seq: 9, botId: 'b2', text: 'Legacy post', time: 3000 },
    ],
    sessionId: 'r1-part2',
    roster,
    actions: { openSession() {}, quote() {}, toggleReaction() {}, migrateReactions() {} },
    useUi: s => s(groupUiState),
  })
  const groupTree = groupRows.render()
  const groupPosts = all(groupTree, n => n.props?.className === 'bt-group-msg')
  assert.equal(textOf(groupPosts[0]).includes('🎉'), false, 'part 1 seq=1 must NOT collide with part 2 seq=1 reaction')
  assert.match(textOf(groupPosts[1]), /🎉/)
  assert.match(textOf(groupPosts[2]), /🙌/, 'uncontested legacy group reaction under ${sessionId}:post:${seq} must stay visible')
})

test('W6 PR D: Classic question card persists progress across chat switches, renders Markdown detail, pre-selects Recommended, and single-select does not auto-submit on click', async () => {
  clearClassicQuestionProgress()
  const submitted = []
  const actions = {
    answerUserQuestion: async (sid, id, answers) => { submitted.push({ sid, id, answers }) },
    dismissUserQuestion: async () => {},
  }
  const entry = {
    id: 'q-1',
    callId: 'call-q1',
    sessionId: 's1',
    kind: 'question',
    mode: 'blocking',
    questions: [{
      id: 'item-1',
      header: 'Deploy',
      question: 'Choose target',
      detail: '**Important**: check `staging` first',
      options: [
        { label: 'Staging (Recommended)', description: 'Safe' },
        { label: 'Production', description: 'Live' },
      ],
    }],
  }
  const roster = { prefs: {} }
  const makeDock = sessionId => mount(ClassicQuestionTail, {
    ctx: makeTailContext({
      sessionId,
      hooks: {
        useUserQuestions: s => s([entry]),
        useRoster: s => s(roster),
      },
      actions,
    }),
  })

  // Mount in s1: Recommended option is pre-selected, detail renders via MarkdownText.
  let dock1 = makeDock('s1')
  let tree = dock1.render()
  assert.equal(all(tree, n => n.props?.['data-md'] === '1').length, 1, 'detail must render via MarkdownText')
  let optBtns = all(tree, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
  assert.equal(optBtns[0].props['aria-pressed'], true, 'Recommended option should be pre-selected')
  assert.equal(optBtns[1].props['aria-pressed'], false)

  // Clicking Production selects it WITHOUT auto-submitting on click.
  optBtns[1].props.onClick()
  tree = dock1.render()
  await tick()
  assert.equal(submitted.length, 0, 'single-select click must NOT auto-submit')
  optBtns = all(tree, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
  assert.equal(optBtns[1].props['aria-pressed'], true)

  // Unmount (simulate switching to another chat) and remount -> selection survives!
  dock1.unmount()
  const dock2 = makeDock('s1')
  tree = dock2.render()
  optBtns = all(tree, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
  assert.equal(optBtns[1].props['aria-pressed'], true, 'in-progress selection must survive chat switch')

  // Explicitly submitting sends Production.
  const form = all(tree, n => n.type === 'form')[0]
  form.props.onSubmit({ preventDefault() {} })
  await tick()
  assert.equal(submitted.length, 1)
  assert.deepEqual(plain(submitted[0].answers), [{ id: 'item-1', selected: ['Production'] }])

  // Multi-question card where EVERY question has a (Recommended) option must show "Next question"
  // on Q1 (not jump straight to Submit) and must preserve progress across transient disconnects.
  const multiEntry = {
    id: 'q-multi',
    callId: 'call-multi',
    sessionId: 's1',
    kind: 'question',
    mode: 'blocking',
    questions: [
      { id: 'm1', question: 'Q1', options: [{ label: 'A (Recommended)' }, { label: 'B' }] },
      { id: 'm2', question: 'Q2', options: [{ label: 'X (Recommended)' }, { label: 'Y' }] },
    ],
  }
  // Real desktop `connection` source shape from `app/ui/src/team.js:112` (`status: 'connected'|'reconnecting'|'error'`).
  let connSnapshot = { status: 'connected', error: null, code: null }
  let qList = [multiEntry]
  const multiDock = mount(ClassicQuestionTail, {
    ctx: makeTailContext({
      sessionId: 's1',
      hooks: {
        useUserQuestions: s => s(qList),
        useRoster: s => s(roster),
        useConnection: s => s(connSnapshot),
      },
      actions,
    }),
  })
  let mTree = multiDock.render()
  const submitBtnQ1 = all(mTree, n => n.type === 'button' && n.props?.className === 'bt-q-submit')[0]
  assert.equal(textOf(submitBtnQ1), 'Next question', 'Q1 must show Next question even when every question has (Recommended)')

  // Advance to Q2, pick Y, then simulate transient disconnects (`reconnecting` AND `error` with empty list) -> selection survives!
  submitBtnQ1.props.onClick()
  mTree = multiDock.render()
  const q2Opts = all(mTree, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
  q2Opts[1].props.onClick()
  mTree = multiDock.render()
  assert.match(textOf(all(mTree, n => n.type === 'button' && n.props?.className === 'bt-q-submit')[0]), /Submit \(2\/2\)/)

  connSnapshot = { status: 'reconnecting', error: null, code: null }
  qList = []
  multiDock.render()
  connSnapshot = { status: 'error', error: 'Feed disconnected', code: 'NET' }
  multiDock.render()
  connSnapshot = { status: 'connected', error: null, code: null }
  qList = [multiEntry]
  mTree = multiDock.render()
  const restoredQ2Opts = all(mTree, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
  assert.equal(restoredQ2Opts[1].props['aria-pressed'], true, 'in-progress multi-question selection must survive reconnecting/error disconnects')

  // When genuinely connected and the question resolves (list empties), the draft IS pruned.
  qList = []
  multiDock.render()
  qList = [multiEntry]
  const freshMultiDock = mount(ClassicQuestionTail, {
    ctx: makeTailContext({
      sessionId: 's1',
      hooks: {
        useUserQuestions: s => s(qList),
        useRoster: s => s(roster),
        useConnection: s => s(connSnapshot),
      },
      actions,
    }),
  })
  mTree = freshMultiDock.render()
  assert.equal(textOf(all(mTree, n => n.type === 'button' && n.props?.className === 'bt-q-submit')[0]), 'Next question',
    'resolved question while connected must prune stored progress back to fresh Q1')
})

test('W6 PR D regression: Classic question drafts stay isolated across sessions sharing the same callId', async () => {
  clearClassicQuestionProgress()
  const submitted = []
  const dismissed = []
  const actions = {
    answerUserQuestion: async (sid, id, answers) => { submitted.push({ sid, id, answers }) },
    dismissUserQuestion: async (sid, id) => { dismissed.push({ sid, id }) },
  }
  const roster = { prefs: {} }
  const connSnapshot = { status: 'connected', error: null, code: null }

  // Case 1: Two sessions share identical callId (`call_0`) AND identical question ID (`q1`).
  const entryA = {
    id: 'req-a',
    callId: 'call_0',
    sessionId: 'sess-a',
    kind: 'question',
    mode: 'blocking',
    questions: [{
      id: 'q1',
      question: 'Pick target',
      options: [{ label: 'Alpha (Recommended)' }, { label: 'Beta' }],
    }],
  }
  const entryB = {
    id: 'req-b',
    callId: 'call_0',
    sessionId: 'sess-b',
    kind: 'question',
    mode: 'blocking',
    questions: [{
      id: 'q1',
      question: 'Pick target',
      options: [{ label: 'Alpha (Recommended)' }, { label: 'Beta' }],
    }],
  }
  let qList = [entryA, entryB]
  const mountDock = sessionId => mount(ClassicQuestionTail, {
    ctx: makeTailContext({
      sessionId,
      hooks: {
        useUserQuestions: s => s(qList),
        useRoster: s => s(roster),
        useConnection: s => s(connSnapshot),
      },
      actions,
    }),
  })

  // Select Beta in sess-a.
  const dockA = mountDock('sess-a')
  let treeA = dockA.render()
  let optsA = all(treeA, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
  optsA[1].props.onClick()
  treeA = dockA.render()
  assert.equal(all(treeA, n => n.type === 'button' && n.props?.className === 'bt-q-opt')[1].props['aria-pressed'], true)
  dockA.unmount()

  // Open sess-b: must NOT inherit sess-a's Beta selection (stays on default Recommended Alpha).
  const dockB = mountDock('sess-b')
  let treeB = dockB.render()
  let optsB = all(treeB, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
  assert.equal(optsB[0].props['aria-pressed'], true, 'sess-b must NOT prefill from sess-a draft with same callId')
  assert.equal(optsB[1].props['aria-pressed'], false)
  // Type custom answer in sess-b.
  all(treeB, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'custom-b' } })
  treeB = dockB.render()
  assert.equal(all(treeB, n => n.type === 'textarea')[0].props.value, 'custom-b')
  dockB.unmount()

  // Return to sess-a AND transition blocking -> continued within sess-a: sess-a keeps Beta!
  qList = [{ ...entryA, id: 'continued:call_0', mode: 'continued' }, entryB]
  const dockAContinued = mountDock('sess-a')
  treeA = dockAContinued.render()
  optsA = all(treeA, n => n.type === 'button' && n.props?.className === 'bt-q-opt')
  assert.equal(optsA[1].props['aria-pressed'], true, 'sess-a must keep its own draft across session switch and blocking->continued')
  assert.equal(all(treeA, n => n.type === 'textarea')[0].props.value, '')

  // Submit sess-a and drop it from list -> sess-b's draft MUST survive pruning and submission.
  all(treeA, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await tick()
  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].sid, 'sess-a')
  qList = [entryB]
  dockAContinued.render()
  dockAContinued.unmount()

  const dockBAfter = mountDock('sess-b')
  treeB = dockBAfter.render()
  assert.equal(all(treeB, n => n.type === 'textarea')[0].props.value, 'custom-b',
    'submitting and pruning sess-a must NOT erase sess-b draft sharing the same callId')
  dockBAfter.unmount()

  // Case 2: Differing question IDs with identical callId (`call_0`) and dismissing one session.
  clearClassicQuestionProgress()
  const diffA = {
    id: 'req-da',
    callId: 'call_0',
    sessionId: 'sess-da',
    kind: 'question',
    mode: 'blocking',
    questions: [{ id: 'qa', question: 'Q A', options: [{ label: 'One' }, { label: 'Two' }] }],
  }
  const diffB = {
    id: 'req-db',
    callId: 'call_0',
    sessionId: 'sess-db',
    kind: 'question',
    mode: 'blocking',
    questions: [{ id: 'qb', question: 'Q B', options: [{ label: 'Red' }, { label: 'Blue' }] }],
  }
  qList = [diffA, diffB]
  const sharedDock = mountDock('sess-da')
  let tDa = sharedDock.render()
  all(tDa, n => n.type === 'button' && n.props?.className === 'bt-q-opt')[1].props.onClick()
  tDa = sharedDock.render()
  // Switch session on the SAME dock instance (reused card without unmount) -> must not leak or clobber.
  const sessDbCtx = () => ({
    ctx: makeTailContext({
      sessionId: 'sess-db',
      hooks: {
        useUserQuestions: s => s(qList),
        useRoster: s => s(roster),
        useConnection: s => s(connSnapshot),
      },
      actions,
    }),
  })
  sharedDock.render(sessDbCtx())
  let tDb = sharedDock.render(sessDbCtx())
  all(tDb, n => n.type === 'button' && n.props?.className === 'bt-q-opt')[0].props.onClick()
  tDb = sharedDock.render(sessDbCtx())
  assert.equal(all(tDb, n => n.type === 'button' && n.props?.className === 'bt-q-opt')[0].props['aria-pressed'], true)

  // Dismiss sess-da and remove it from list -> sess-db's selection must remain intact.
  const dismissDockA = mountDock('sess-da')
  tDa = dismissDockA.render()
  assert.equal(all(tDa, n => n.type === 'button' && n.props?.className === 'bt-q-opt')[1].props['aria-pressed'], true,
    'sess-da draft must remain intact after editing sess-db with same callId')
  const dismissBtn = all(tDa, n => n.type === 'button' && n.props?.['aria-label'] === 'Dismiss question')[0]
  dismissBtn.props.onClick()
  await tick()
  assert.deepEqual(dismissed, [{ sid: 'sess-da', id: 'req-da' }])
  qList = [diffB]
  dismissDockA.render()
  dismissDockA.unmount()

  const verifyDockB = mountDock('sess-db')
  tDb = verifyDockB.render()
  assert.equal(all(tDb, n => n.type === 'button' && n.props?.className === 'bt-q-opt')[0].props['aria-pressed'], true,
    'dismissing sess-da must NOT erase sess-db draft sharing the same callId')
})

test('W6 PR D: ClassicPlanCard open state updates when status transitions, and Classic slash command ignores stale results after session switch', async () => {
  // 1. ClassicPlanCard auto-updates open state on status transition until user toggles manually.
  const planView = mount(ClassicPlanCard, {
    block: { phase: 'start', args: { text: () => '# Rollout\n\nStep 1' } },
  })
  let tree = planView.render()
  assert.equal(all(tree, n => n.props?.['data-plan-card'] === '')[0].props['data-open'], '')

  // Transition pending -> dismissed (muted) collapses automatically.
  tree = planView.render({
    block: { phase: 'result', isError: false, args: { text: () => '# Rollout\n\nStep 1' }, content: [{ type: 'text', text: 'The user dismissed the plan review' }] },
  })
  tree = planView.render({
    block: { phase: 'result', isError: false, args: { text: () => '# Rollout\n\nStep 1' }, content: [{ type: 'text', text: 'The user dismissed the plan review' }] },
  })
  assert.equal(all(tree, n => n.props?.['data-plan-card'] === '')[0].props['data-open'], undefined)

  // User manually opens it -> subsequent tone transition respects user's manual toggle.
  all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-tool-head'))[0].props.onClick()
  tree = planView.render({
    block: { phase: 'result', isError: false, args: { text: () => '# Rollout\n\nStep 1' }, content: [{ type: 'text', text: 'The user dismissed the plan review' }] },
  })
  assert.equal(all(tree, n => n.props?.['data-plan-card'] === '')[0].props['data-open'], '')

  // 2. Classic command race: switching sessions while runSessionCommand is pending ignores late error/notice.
  let rejectCmd
  const roster = { ready: true, bots: [], byId: {}, rooms: [], roomsById: {}, agentOf: { s1: 'a1', s2: 'a1' }, prefs: {} }
  const actions = {
    sessionControls: async () => ({}),
    sessionCommands: async () => ({ commands: [{ name: 'compact', description: 'Compact' }] }),
    runSessionCommand: () => new Promise((_, reject) => { rejectCmd = reject }),
    speech: () => null,
    canOpenFiles: () => false,
    canOpenTerminal: () => false,
  }
  const compProps = sid => ({
    sessionId: sid,
    placeholder: 'Message',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: s => s({}),
    useRoster: s => s(roster),
    useWork: s => s({ bots: {}, approvals: [] }),
    useSessions: s => s({ ids: [], byId: {} }),
    useSessionQueues: s => s({}),
  })
  const comp = mount(Composer, compProps('s1'))
  let cTree = comp.render()
  let ta = all(cTree, n => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: '/compact', selectionStart: 8 } })
  cTree = comp.render()
  ta = all(cTree, n => n.type === 'textarea')[0]
  ta.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  cTree = comp.render()
  ta = all(cTree, n => n.type === 'textarea')[0]
  ta.props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
  await tick()
  // Switch to s2 before command rejects!
  comp.render(compProps('s2'))
  rejectCmd(new Error('Late s1 failure'))
  await tick()
  await tick()
  cTree = comp.render(compProps('s2'))
  assert.equal(all(cTree, n => n.props?.className === 'dsb-composer-error').length, 0,
    'stale error from s1 command must NOT appear after switching to s2')
})
