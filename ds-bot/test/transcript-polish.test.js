import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "import './src/client/locales/all.js'",
      "export { EventGroup, compactChatRows, compactGroupReplies, compactSessionRows, readComposerInset, summarizeEventGroup, turnErrorSignature } from './src/client/transcript-grouping.js'",
      "export { EVENT_TOOLS, visibleTurnTailSet } from './src/client/transcript-compaction.js'",
      "export { clearFailedAnswer, failedAnswers, recordFailedAnswer } from './src/client/learning-state.js'",
      "export { probeLearning } from './src/client/request-registry.js'",
      "export { ChangesCard, CHANGES_CSS } from './src/client/changes-card.js'",
      "export { FailureCell, GroupFailureEvent, TURN_ERROR_CSS } from './src/client/turn-error.js'",
      "export { CONVERSATION_CSS, SHELL_CSS } from './src/client/styles.js'",
      "export { DSH_CONVERSATION_CSS } from './src/client/styles-dsh.js'",
      "export { CONTROLS_CSS, UI_CSS, DeepViewRow } from './src/client/ui/index.js'",
      "export { clockTitle, messageClock } from './src/client/text.js'",
      "export { installLocale } from './src/client/i18n.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const stateSlots = new Map()
let scope = ''
let cursor = 0
const hook = (make) => {
  if (!stateSlots.has(scope)) stateSlots.set(scope, [])
  const list = stateSlots.get(scope)
  const idx = cursor++
  if (list[idx] === undefined) list[idx] = make()
  return list[idx]
}
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } }),
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const cell = hook(() => ({ v: typeof initial === 'function' ? initial() : initial }))
    return [cell.v, (next) => { cell.v = typeof next === 'function' ? next(cell.v) : next }]
  },
  useRef: initial => hook(() => ({ current: initial })),
  useEffect() {},
  useLayoutEffect() {},
  useMemo: fn => fn(),
  useCallback: fn => fn,
  useSyncExternalStore: (_sub, get) => get(),
  useId: () => 'tp-id',
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
    return ctx
  },
  useContext: ctx => ctx.value,
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  setTimeout,
  clearTimeout,
  URL,
  URLSearchParams,
  navigator: { clipboard: { writeText: async () => {} } },
  document: { hidden: false },
  require: name => (
    name === 'react' ? react
      : name === 'react-dom' ? { createPortal: n => n }
        : { MarkdownText: () => null }
  ),
})

const {
  EventGroup,
  compactChatRows,
  compactGroupReplies,
  compactSessionRows,
  readComposerInset,
  summarizeEventGroup,
  EVENT_TOOLS,
  visibleTurnTailSet,
  clearFailedAnswer,
  failedAnswers,
  recordFailedAnswer,
  probeLearning,
  turnErrorSignature,
  ChangesCard,
  CHANGES_CSS,
  FailureCell,
  GroupFailureEvent,
  TURN_ERROR_CSS,
  CONVERSATION_CSS,
  SHELL_CSS,
  DSH_CONVERSATION_CSS,
  CONTROLS_CSS,
  UI_CSS,
  DeepViewRow,
  clockTitle,
  messageClock,
  installLocale,
} = mod.exports

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type !== 'function') {
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  }
  const prev = [scope, cursor]
  scope = `${scope}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
  cursor = 0
  try {
    return { ...node, props: { ...node.props, children: [expand(node.type(node.props))] } }
  } finally {
    [scope, cursor] = prev
  }
}

const walk = (node, pred, out = []) => {
  if (Array.isArray(node)) { node.forEach(c => walk(c, pred, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  walk(node.props?.children, pred, out)
  return out
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const roster = {
  byId: {
    self: { id: 'self', name: 'Lead', color: 'blue', sessionId: 'self' },
    b1: { id: 'b1', name: 'Architect', color: 'purple', sessionId: 'b1' },
    b2: { id: 'b2', name: 'Coder', color: 'green', sessionId: 'b2' },
  },
  bots: [
    { id: 'self', name: 'Lead', color: 'blue', sessionId: 'self' },
    { id: 'b1', name: 'Architect', color: 'purple', sessionId: 'b1' },
    { id: 'b2', name: 'Coder', color: 'green', sessionId: 'b2' },
  ],
  rooms: [],
  roomsById: {},
  exchangeTurns: {},
}

test('EventGroup summarizes participating bots and latest preview, and toggles aria-expanded on click', () => {
  const summary = summarizeEventGroup([
    { kind: 'event', role: 'reply', botId: 'b1', time: 1000 },
    { kind: 'event', role: 'note', botId: 'b2', time: 1200 },
  ], { roster })
  assert.deepEqual([...summary.bots.map(b => b.id)], ['b1', 'b2'])
  assert.match(summary.preview, /Note from Coder/)

  stateSlots.clear()
  scope = ''
  cursor = 0
  const render = () => expand(react.createElement(
    EventGroup,
    { count: 3, bots: [roster.byId.b1, roster.byId.b2], preview: 'Delegated to Coder' },
    react.createElement('div', { className: 'bt-event', key: 'a' }, 'Reply from Architect'),
    react.createElement('div', { className: 'bt-event', key: 'b' }, 'Cancelled work for Coder'),
    react.createElement('div', { className: 'bt-event', key: 'c' }, 'Delegated to Coder'),
  ))

  const collapsed = render()
  const btn = walk(collapsed, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.ok(btn)
  assert.equal(btn.props['aria-expanded'], false)
  assert.match(textOf(btn), /3 activity updates/)
  assert.match(textOf(btn), /Delegated to Coder/)
  assert.equal(walk(collapsed, n => n.props?.className === 'bt-event-group-list').length, 0)

  btn.props.onClick()
  const expanded = render()
  const btnOpen = walk(expanded, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.equal(btnOpen.props['aria-expanded'], true)
  const list = walk(expanded, n => n.props?.className === 'bt-event-group-list')[0]
  assert.ok(list)
  assert.equal(walk(list, n => n.props?.className === 'bt-event').length, 3)

  // Keyed EventGroup preserves expanded state across unmount/remount (e.g. list virtualization).
  const renderKeyed = () => expand(react.createElement(
    EventGroup,
    { groupKey: 'persist-group-1', count: 2, bots: [roster.byId.b1], preview: 'Note from Coder' },
    react.createElement('div', { className: 'bt-event', key: 'x' }, 'Note from Coder'),
  ))
  stateSlots.clear(); scope = ''; cursor = 0
  const k1 = renderKeyed()
  walk(k1, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0].props.onClick()
  // Simulate full unmount + remount by wiping React state slots.
  stateSlots.clear(); scope = ''; cursor = 0
  const kRemounted = renderKeyed()
  const kBtn = walk(kRemounted, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.equal(kBtn.props['aria-expanded'], true, 'keyed EventGroup preserves expanded state across remount')
  kBtn.props.onClick()
})

test('EventGroup summarizes homogeneous Bot batches into semantic headline + compact clickable chips with field hints', () => {
  const manyBots = Array.from({ length: 21 }, (_, i) => ({
    id: `eng-${i + 1}`,
    name: `UI-Neon-${i + 1}`,
    color: i % 2 === 0 ? 'orange' : 'blue',
    sessionId: `eng-${i + 1}`,
  }))
  const bigRoster = {
    byId: { self: roster.byId.self, ...Object.fromEntries(manyBots.map(b => [b.id, b])) },
    bots: [roster.byId.self, ...manyBots],
    rooms: [],
    roomsById: {},
    exchangeTurns: {},
  }
  const updateItems = manyBots.map((b, i) => ({
    kind: 'tool',
    key: `u:${i}`,
    time: 1000 + i * 10,
    block: {
      kind: 'tool-result',
      callId: `c-${i}`,
      name: 'update_bot',
      argsRaw: JSON.stringify({ bot: b.name, instructions: 'new rules' }),
      content: [{ type: 'text', text: `Updated ${b.name}.` }],
    },
  }))

  const bigSummary = summarizeEventGroup(updateItems, { roster: bigRoster, sessionId: 'self' })
  assert.equal(bigSummary.headline, 'Updated 21 Bots')
  assert.equal(bigSummary.batchPreview, '', '4+ homogeneous bots omit truncated single-name preview')
  assert.equal(bigSummary.batchChips.length, 21)
  assert.match(bigSummary.batchChips[0].title, /Updated UI-Neon-1 · instructions/)

  // Small 2-bot homogeneous batch shows both names inline so users do not even need to expand.
  const smallSummary = summarizeEventGroup(updateItems.slice(0, 2), { roster: bigRoster, sessionId: 'self' })
  assert.equal(smallSummary.headline, 'Updated 2 Bots')
  assert.equal(smallSummary.batchPreview, 'UI-Neon-1, UI-Neon-2')

  // Repeated updates on the same Bot never misreport "Updated 2 Bots".
  const repeatSummary = summarizeEventGroup([updateItems[0], { ...updateItems[0], key: 'u:dup', block: { ...updateItems[0].block, callId: 'c-dup' } }], { roster: bigRoster, sessionId: 'self' })
  assert.equal(repeatSummary.headline, null)
  assert.equal(repeatSummary.batchChips, null)

  // Expanded homogeneous batch renders clickable Bot chips inside one unified surface.
  const openedSessions = []
  stateSlots.clear(); scope = ''; cursor = 0
  const renderBatch = () => expand(react.createElement(
    EventGroup,
    { items: updateItems, roster: bigRoster, sessionId: 'self', align: 'start', actions: { openSession: id => openedSessions.push(id) } },
    react.createElement('div', { className: 'bt-event', key: 'fallback' }, 'fallback'),
  ))
  const collapsed = renderBatch()
  const rootCollapsed = walk(collapsed, n => String(n.props?.className ?? '').includes('bt-event-group'))[0]
  assert.equal(rootCollapsed.props['data-align'], 'start')
  assert.equal(rootCollapsed.props['data-mode'], 'chips')
  const toggle = walk(collapsed, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]
  assert.match(textOf(toggle), /Updated 21 Bots/)
  assert.equal(textOf(toggle).includes('UI-Neon-21'), false, 'header must not show only the last bot name')
  toggle.props.onClick()
  const expanded = renderBatch()
  const chips = walk(expanded, n => n.type === 'button' && n.props?.className === 'bt-event-chip')
  assert.equal(chips.length, 21)
  assert.match(chips[0].props.title, /instructions/)
  chips[0].props.onClick()
  assert.deepEqual(openedSessions, ['eng-1'])

  // Homogeneous delegate_work batch opens exchanges on chip click.
  const openedExchanges = []
  const delegateItems = [
    { kind: 'tool', key: 'd:1', block: { kind: 'tool-result', callId: 'd1', name: 'delegate_work', argsRaw: JSON.stringify({ to: 'Architect' }), content: [{ type: 'text', text: 'Delegated' }] } },
    { kind: 'tool', key: 'd:2', block: { kind: 'tool-result', callId: 'd2', name: 'delegate_work', argsRaw: JSON.stringify({ to: 'Coder' }), content: [{ type: 'text', text: 'Delegated' }] } },
  ]
  stateSlots.clear(); scope = ''; cursor = 0
  const renderDel = () => expand(react.createElement(
    EventGroup,
    { items: delegateItems, roster, sessionId: 'self', actions: { openExchange: (a, b) => openedExchanges.push([a, b]) } },
  ))
  walk(renderDel(), n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0].props.onClick()
  const delExpanded = renderDel()
  assert.match(textOf(walk(delExpanded, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0]), /Delegated to 2 Bots/)
  walk(delExpanded, n => n.type === 'button' && n.props?.className === 'bt-event-chip')[1].props.onClick()
  assert.deepEqual(openedExchanges, [['self', 'b2']])

  // The chips stand for a whole group, so any other event in it keeps the list: chips would hide it.
  for (const name of EVENT_TOOLS) {
    if (name === 'delegate_work') continue
    const other = { kind: 'tool', key: 'o:1', block: { kind: 'tool-result', callId: 'o1', name, argsRaw: '{}', content: [{ type: 'text', text: 'ok' }] } }
    for (const items of [[...delegateItems, other], [other, ...delegateItems]]) {
      const mixed = summarizeEventGroup(items, { roster, sessionId: 'self' })
      assert.equal(mixed.batchChips, null, name)
      assert.equal(mixed.headline, null, name)
    }
  }
})

test('turnErrorSignature preserves distinct raw messages without exposing auth secrets', () => {
  const errA = { code: 'LOCAL_AGENT_SIGNIN', message: 'sign in required' }
  const errASameReqId = { code: 'LOCAL_AGENT_SIGNIN', message: 'sign in required (request_id: req_99)' }
  const errADiffMsg = { code: 'LOCAL_AGENT_SIGNIN', message: 'different raw' }
  const errB = { code: 'RATE_LIMIT', status: 429, message: 'slow down' }
  const authAudit = { code: 'AUTH', status: 403, message: 'Content audit blocked this request' }
  const authBadKey = { code: 'AUTH', status: 403, message: 'Invalid API key sk-example-token-123' }
  const authBadKeySame = { code: 'AUTH', status: 403, message: 'Invalid API key sk-example-token-123 [x-request-id: req_2]' }

  assert.equal(turnErrorSignature(errA), turnErrorSignature(errASameReqId))
  assert.notEqual(turnErrorSignature(errA), turnErrorSignature(errADiffMsg), 'distinct raw messages must not collide')
  assert.notEqual(turnErrorSignature(errA), turnErrorSignature(errB))
  assert.notEqual(turnErrorSignature(authAudit), turnErrorSignature(authBadKey), 'AUTH 403 content audit must not merge with AUTH 403 rejected API key')
  assert.equal(turnErrorSignature(authBadKey), turnErrorSignature(authBadKeySame), 'identical AUTH 403 errors with different request_id still merge')
  assert.equal(turnErrorSignature(authBadKey).includes('sk-example-token-123'), false, 'signature must hash non-detail-bearing messages instead of echoing raw secrets')
})

test('FailureCell and GroupFailureEvent render ×N badge with visual-only count and .bt-sr localized text', () => {
  const renderCell = (later) => {
    stateSlots.clear()
    scope = ''
    cursor = 0
    return expand(react.createElement(FailureCell, {
      node: { data: { code: 'LOCAL_AGENT_SIGNIN', turn: 2, repeatCount: 3 } },
      sessionId: 'self',
      useRoster: sel => sel({
        byId: { self: { id: 'self', name: 'Lead', sessionId: 'self', model: 'codex/o3' } },
        rooms: [],
        models: [],
        defaultModel: null,
        exchangeTurns: {},
      }),
      useTurnClock: sel => sel({ self: later ? { 2: { first: 1 }, 3: { first: 2 } } : { 2: { first: 1 } } }),
      actions: { resume: async () => {}, showDetails: () => {} },
    }))
  }

  const assertBadge = (badge, visible, sr) => {
    assert.ok(badge, 'repeat count badge must render')
    assert.equal(badge.props['aria-label'], undefined, 'generic span must not carry aria-label')
    assert.equal(badge.props.title, sr)
    const visNode = walk(badge, n => n.type === 'span' && n.props?.['aria-hidden'] === true)[0]
    const srNode = walk(badge, n => n.type === 'span' && n.props?.className === 'bt-sr')[0]
    assert.equal(textOf(visNode), visible)
    assert.equal(textOf(srNode), sr)
  }

  const active = renderCell(false)
  assertBadge(walk(active, n => n.props?.className === 'bt-fail-count')[0], '×3', 'Repeated 3 times')

  const settled = renderCell(true)
  assertBadge(walk(settled, n => n.props?.className === 'bt-fail-count')[0], '×3', 'Repeated 3 times')

  stateSlots.clear(); scope = ''; cursor = 0
  const groupFail = expand(react.createElement(GroupFailureEvent, {
    reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', repeatCount: 4, text: 'timed out' },
    bot: roster.byId.b1,
  }))
  assertBadge(walk(groupFail, n => n.props?.className === 'bt-fail-count')[0], '×4', 'Repeated 4 times')

  const dicts = new Map()
  const resetLocale = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (_, k) => (k in params ? String(params[k]) : `{${k}}`)) : text
    },
  })
  try {
    const zhSettled = renderCell(true)
    const zhBadge = walk(zhSettled, n => typeof n.type === 'string' && n.props?.className === 'bt-fail-count')[0]
    assertBadge(zhBadge, '×3', '连续出现 3 次')
    assert.match(textOf(zhSettled), /本地 Agent 需要先登录才能运行/)
  } finally {
    resetLocale()
  }
})

test('ChatRows and GroupReplies enforce 30m split, distinct AUTH messages, unread watermarks, and schedule text retention', () => {
  const GAP = 30 * 60 * 1000
  const chatItems = [
    { kind: 'event', role: 'reply', botId: 'b1', time: 1000 },
    { kind: 'event', role: 'note', botId: 'b2', time: 1200 },
    { kind: 'relay', time: 1500, reply: { kind: 'failed', botId: 'b1', code: 'LOCAL_AGENT_SIGNIN', text: 'sign in' } },
    { kind: 'relay', time: 1700, reply: { kind: 'failed', botId: 'b1', code: 'LOCAL_AGENT_SIGNIN', text: 'sign in' } },
  ]
  const compactedChat = compactChatRows(chatItems, { clock: true })
  assert.equal(compactedChat.length, 2)
  assert.equal(compactedChat[0].kind, 'event-group')
  assert.equal(compactedChat[0].items.length, 2)
  assert.equal(compactedChat[1].kind, 'relay')
  assert.equal(compactedChat[1].reply.repeatCount, 2)

  // P1-1: Earlier-part ChatRows (clock: false) still enforces 30m split on both events and failures.
  const earlierGapItems = [
    { kind: 'event', role: 'reply', botId: 'b1', time: 0 },
    { kind: 'event', role: 'note', botId: 'b2', time: GAP - 1 },
    { kind: 'event', role: 'note', botId: 'b2', time: GAP - 1 + GAP },
    { kind: 'relay', time: 10_000, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
    { kind: 'relay', time: 10_000 + GAP, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
  ]
  const earlierCompacted = compactChatRows(earlierGapItems, { clock: false })
  assert.equal(earlierCompacted.length, 4, 'clock:false must still split events and failures separated by >= 30m')
  assert.equal(earlierCompacted[0].kind, 'event-group')
  assert.equal(earlierCompacted[0].items.length, 2)
  assert.equal(earlierCompacted[1].kind, 'event')
  assert.equal(earlierCompacted[2].reply.repeatCount, undefined)
  assert.equal(earlierCompacted[3].reply.repeatCount, undefined)

  // P1-2: AUTH 403 content audit vs API key rejection never merge in ChatRows or GroupReplies.
  const distinctAuth = [
    { kind: 'relay', time: 1000, reply: { kind: 'failed', botId: 'b1', code: 'AUTH', status: 403, text: 'content audit blocked' } },
    { kind: 'relay', time: 1200, reply: { kind: 'failed', botId: 'b1', code: 'AUTH', status: 403, text: 'invalid api key' } },
  ]
  const authOut = compactChatRows(distinctAuth, { clock: true })
  assert.equal(authOut.length, 2, 'distinct AUTH 403 messages must remain separate rows')

  // P1-3: ChatRows failure compaction splits cleanly across unread watermark so NewDivider is never swallowed.
  const unreadChatItems = [
    { kind: 'relay', time: 1000, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
    { kind: 'relay', time: 1200, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
    { kind: 'relay', time: 2000, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
    { kind: 'relay', time: 2200, reply: { kind: 'failed', botId: 'b1', code: 'TIMEOUT', text: 'timeout' } },
  ]
  const unreadOut = compactChatRows(unreadChatItems, { clock: true, visit: { seen: 1500, entered: 3000 } })
  assert.equal(unreadOut.length, 2, 'read and unread identical failures must split at unread watermark')
  assert.equal(unreadOut[0].time, 1000)
  assert.equal(unreadOut[0].reply.repeatCount, 2)
  assert.equal(unreadOut[1].time, 2000, 'unread group must preserve first unread timestamp for NewDivider')
  assert.equal(unreadOut[1].reply.repeatCount, 2)

  // P2: Schedule reminder with text is excluded from ChatRows quiet-event folding.
  const schedItems = [
    { kind: 'event', role: 'reply', botId: 'b1', time: 1000 },
    { kind: 'event', role: 'schedule', text: 'Check PR queue', time: 1100 },
    { kind: 'event', role: 'note', botId: 'b2', time: 1200 },
  ]
  assert.equal(compactChatRows(schedItems).length, 3, 'schedule reminder with text must not fold into event-group')

  // P1-1: GroupReplies enforces 30m gap when timestamps are present while grouping adjacent/untimed entries.
  const stacked = [
    { index: 0, time: 1000, reply: { kind: 'working', botId: 'b1', time: 1000 } },
    { index: 1, time: 1200, reply: { kind: 'lookup', botId: 'b2', text: 'docs', time: 1200 } },
    { index: 2, time: 1200 + GAP, reply: { kind: 'lookup', botId: 'b2', text: 'later', time: 1200 + GAP } },
    { index: 3, reply: { kind: 'done', botId: 'b2', changes: { files: [{ path: 'a.js' }] } } },
    { index: 4, time: 2000, reply: { kind: 'failed', botId: 'b2', code: 'TIMEOUT', time: 2000 } },
    { index: 5, time: 2100, reply: { kind: 'failed', botId: 'b2', code: 'TIMEOUT', time: 2100 } },
    { index: 6, time: 2100 + GAP, reply: { kind: 'failed', botId: 'b2', code: 'TIMEOUT', time: 2100 + GAP } },
  ]
  const compactedReplies = compactGroupReplies(stacked)
  assert.equal(compactedReplies.length, 5)
  assert.equal(compactedReplies[0].kind, 'event-group')
  assert.equal(compactedReplies[0].items.length, 2)
  assert.equal(compactedReplies[1].reply.text, 'later')
  assert.equal(compactedReplies[2].reply.kind, 'done')
  assert.equal(compactedReplies[3].reply.repeatCount, 2)
  assert.equal(compactedReplies[4].reply.repeatCount, undefined)
})

test('ChangesCard renders separated file chips with dir/base parts, DM flush-left alignment, and attaches to owning assistant reply', () => {
  stateSlots.clear()
  scope = ''
  cursor = 0
  const node = expand(react.createElement(ChangesCard, {
    changes: {
      sessionId: 'self',
      seq: 5,
      turn: 2,
      total: 3,
      added: 24,
      deleted: 6,
      files: [
        { path: 'ds-bot/src/client/changes-card.js', added: 10, deleted: 2 },
        { path: 'ds-bot/src/client/turn-error.js', added: 8, deleted: 2 },
        { path: 'app/ui/src/app.css', added: 6, deleted: 2 },
      ],
    },
    actions: { openChanges: () => {} },
  }))
  const headBtn = walk(node, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-changes'))[0]
  assert.ok(headBtn)
  assert.equal(headBtn.props['aria-expanded'], undefined, 'ChangesCard review button must not emit aria-expanded')
  const chips = walk(node, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-changes-file-btn'))
  assert.equal(chips.length, 3)
  assert.equal(textOf(chips[0]), 'ds-bot/src/client/changes-card.js')
  assert.equal(walk(chips[0], n => typeof n.type === 'string' && String(n.props?.className ?? '').includes('bt-changes-dir')).length, 1)
  assert.equal(walk(chips[0], n => typeof n.type === 'string' && String(n.props?.className ?? '').includes('bt-changes-base')).length, 1)

  // Default DM margin is 0 (flush with bubble); 30px indent applies only inside non-flat GroupMessage.
  assert.match(CHANGES_CSS, /\.bt-changes-row\{[^}]*margin:4px 0 0\}/)
  assert.match(CHANGES_CSS, /body:not\(\[data-bt-layout=flat\]\) \.bt-group-msg>\.bt-changes-row\{margin:4px 0 0 30px\}/)
  assert.doesNotMatch(CHANGES_CSS, /margin:-1px -4px/)
})

test('top DynamicIsland fade mask, tightened wide-screen measure, softened New divider, and settled error framing stay intact', () => {
  const appCss = readFileSync(new URL('../../app/ui/src/app.css', import.meta.url), 'utf8')
  // Pain point 2: soft top fade mask + scroll-padding-top synced to DynamicIsland clearance
  assert.match(appCss, /\.dsb-main:not\(\[data-classic\]\) \.dsb-scroll:not\(\[data-empty-hero\]\)\{[^}]*mask-image:linear-gradient\(to bottom,transparent 0%/)
  assert.match(appCss, /body\[data-bt-goal\] \.dsb-main:not\(\[data-classic\]\) \.dsb-head::before\{height:calc\(112px/)
  assert.match(DSH_CONVERSATION_CSS, /mask-image:linear-gradient\(to bottom,transparent 0%/)
  assert.match(DSH_CONVERSATION_CSS, /html\.dsh-native-mobile-active \[class\*="_scroll"\]:has\(> \[class\*="_column"\]\),body:has\(\[data-dsh-mobile-header\]\) \[class\*="_scroll"\]:has\(> \[class\*="_column"\]\)\{-webkit-mask-image:none;mask-image:none\}/)

  // Pain point 4: settled turn errors have restrained left-aligned framing & count badge style
  assert.match(TURN_ERROR_CSS, /\.bt-fail\[data-settled\]\{[^}]*padding:8px 12px;border-radius:12px/)
  assert.match(TURN_ERROR_CSS, /\.bt-fail-count\{[^}]*border-radius:999px/)

  // Pain point 5: wide-screen reading column aligned with composer + softened tapered unread divider
  const composerClassicCss = readFileSync(new URL('../../app/ui/src/composer-classic.css', import.meta.url), 'utf8')
  assert.match(appCss, /\.dsb-main\{[^}]*--bt-chat-w:min\(780px,100%\)/)
  assert.match(appCss, /\.dsb-column\{max-width:min\(780px,100%\)/)
  assert.match(appCss, /\.dsb-composer-root\{[^}]*--dsb-composer-w:min\(812px,100%\)/)
  assert.match(appCss, /\.dsb-classic-chat \.dsb-composer-root\{[^}]*--dsb-composer-w:min\(780px,100%\)/)
  assert.match(appCss, /\.dsb-composer-wrap\{[^}]*max-width:var\(--dsb-composer-w,min\(812px,100%\)\)/)
  assert.match(appCss, /\.dsb-sub-readonly\{[^}]*max-width:var\(--dsb-composer-w,min\(812px,100%\)\)/)
  assert.match(appCss, /\.dsb-card-error-compact\{[^}]*max-width:var\(--dsb-composer-w,min\(812px,100%\)\)/)
  assert.match(composerClassicCss, /\.dsb-queue-dock\{[^}]*max-width:var\(--dsb-composer-w,min\(812px,100%\)\)!important/)
  assert.match(composerClassicCss, /\.dsb-queue-dock\.dsb-queue-classic\{--dsb-composer-w:min\(780px,100%\)\}/)
  assert.doesNotMatch(appCss, /992px/)
  assert.doesNotMatch(composerClassicCss, /992px/)
  assert.match(DSH_CONVERSATION_CSS, /--bt-chat-w:min\(780px,100%\)/)
  assert.match(DSH_CONVERSATION_CSS, /--bt-composer-max-w:min\(812px,100%\)/)
  assert.match(DSH_CONVERSATION_CSS, /max-width:var\(--bt-composer-max-w,min\(812px,100%\)\)!important/)
  assert.match(CONVERSATION_CSS, /\.bt-new-sep>span\{[^}]*border-radius:999px/)
  assert.match(CONVERSATION_CSS, /\.bt-new-sep::before\{background:linear-gradient\(to right,transparent 0%/)
  assert.match(CONVERSATION_CSS, /\.bt-event-group\{[^}]*position:relative[^}]*border-radius:12px/)
  assert.match(CONVERSATION_CSS, /\.bt-event-group\[data-align=start\]\{align-self:flex-start;margin:4px 0\}/)
  assert.match(CONVERSATION_CSS, /\.bt-event-group\[data-morph\]\[data-open\]>\.bt-event-group-panel\{width:var\(--bt-morph-w,100%\)\}/)
  assert.match(CONVERSATION_CSS, /\.bt-event-group-panel\[data-leaving\]\{position:absolute/)
  assert.match(CONVERSATION_CSS, /\.bt-event-group-list\{[^}]*max-height:min\(240px,38vh\);overflow-y:auto;overscroll-behavior-y:auto/)
  assert.doesNotMatch(CONVERSATION_CSS, /\.bt-event-group-list\{[^}]*overscroll-behavior:contain/)
  assert.match(CONVERSATION_CSS, /\.bt-event-group-list\[data-fade=both\]/)
  assert.match(CONVERSATION_CSS, /\.bt-event-chip\{[^}]*height:28px/)
})

test('PR #4486 review fixes: readComposerInset honors explicit 0px and update_bot ignores unknown id', () => {
  const styleOf = (map) => ({ getPropertyValue: (k) => map[k] ?? '' })
  assert.equal(readComposerInset(styleOf({ '--bt-composer-inset': '0px', '--bt-composer-h': '140px' })), 0)
  assert.equal(readComposerInset(styleOf({ '--bt-composer-inset': '152px' })), 152)
  assert.equal(readComposerInset(styleOf({ '--bt-composer-inset': '', '--bt-composer-h': '120px' })), 120)
  assert.equal(readComposerInset(styleOf({})), 88)
  assert.equal(readComposerInset(null), 88)

  const selfUpdateWithUnknownId = [
    {
      kind: 'tool',
      key: 'u:self-1',
      block: {
        kind: 'tool-result',
        callId: 'c1',
        name: 'update_bot',
        argsRaw: JSON.stringify({ id: 'b2', instructions: 'self edit' }),
        content: [{ type: 'text', text: 'Updated Lead.' }],
      },
    },
    {
      kind: 'tool',
      key: 'u:b1',
      block: {
        kind: 'tool-result',
        callId: 'c2',
        name: 'update_bot',
        argsRaw: JSON.stringify({ bot: 'Coder', instructions: 'coder edit' }),
        content: [{ type: 'text', text: 'Updated Coder.' }],
      },
    },
  ]
  const summary = summarizeEventGroup(selfUpdateWithUnknownId, { roster, sessionId: 'self' })
  assert.equal(summary.headline, 'Updated 2 Bots')
  assert.deepEqual([...summary.batchChips.map(c => c.bot.id)], ['self', 'b2'], 'update_bot without bot must attribute to self even if an unsupported id is present')
  assert.match(summary.batchChips[0].title, /Lead/)

  const unresolvedBatch = [
    { kind: 'tool', key: 'm1', block: { kind: 'tool-result', callId: 'mc1', name: 'message_bot', argsRaw: JSON.stringify({ to: 'Deleted-A' }), content: [{ type: 'text', text: 'Sent' }] } },
    { kind: 'tool', key: 'm2', block: { kind: 'tool-result', callId: 'mc2', name: 'message_bot', argsRaw: JSON.stringify({ to: 'Coder' }), content: [{ type: 'text', text: 'Sent' }] } },
  ]
  const unresolvedSummary = summarizeEventGroup(unresolvedBatch, { roster, sessionId: 'self' })
  assert.equal(unresolvedSummary.headline, null, 'unresolved targets without roster id must fall back to list mode instead of dead chips')
  assert.equal(unresolvedSummary.batchChips, null)
})

test('P2-20: compactSessionRows keeps turn-tail visible when it owns a BTW or Learning card so events and errors never reorder across it', () => {
  const makeTurnRows = () => [
    { kind: 'event', key: 'ev:1', seq: 2, eventKind: 'reply', botId: 'b1', time: 1010, turn: 1 },
    { kind: 'turn-tail', key: 'turn-tail:1', seq: 3, time: null, turn: 1, turnInfo: { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 3, time: 1020 } } },
    { kind: 'event', key: 'ev:2', seq: 5, eventKind: 'note', botId: 'b2', time: 2010, turn: 2 },
    { kind: 'turn-tail', key: 'turn-tail:2', seq: 6, time: null, turn: 2, turnInfo: { turn: 2, status: 'closed', start: { seq: 4, time: 2000 }, end: { seq: 6, time: 2020 } } },
    { kind: 'event', key: 'ev:3', seq: 8, eventKind: 'update', time: 3010, turn: 3 },
    { kind: 'turn-tail', key: 'turn-tail:3', seq: 9, time: null, turn: 3, turnInfo: { turn: 3, status: 'closed', start: { seq: 7, time: 3000 }, end: { seq: 9, time: 3020 } } },
  ]

  // 1. BTW card on turn 1 stops turn 1 + turn 2 from collapsing across turn-tail:1,
  // while empty turn-tail:2 still lets turn 2 + turn 3 fold into an event-group.
  const btwRoster = {
    ...roster,
    ready: true,
    btwCards: {
      self: [{ id: 'btw-1', partId: 'self', anchorSeq: 2, status: 'done', question: 'Status?', answer: 'Ok' }],
    },
  }
  const rowsBtw = makeTurnRows()
  const visBtw = visibleTurnTailSet(rowsBtw, btwRoster, 'self')
  assert.equal(visBtw?.has?.(1), true)
  assert.equal(visBtw?.has?.(2), false)
  const outBtw = compactSessionRows(rowsBtw, { classic: false, roster: btwRoster, sessionId: 'self' })
  assert.deepEqual(
    Array.from(outBtw, r => r.key),
    ['ev:1', 'turn-tail:1', 'event-group:ev:2', 'turn-tail:2', 'turn-tail:3'],
    'turn-tail:1 with BTW card must remain between ev:1 and the later event-group',
  )

  // 2. Same protection for consecutive turn-errors separated by a BTW card.
  const errRows = [
    { kind: 'turn-error', key: 'err:1', seq: 2, time: 1010, turn: 1, error: { code: 'TIMEOUT', message: 'timed out' } },
    { kind: 'turn-tail', key: 'turn-tail:1', seq: 3, time: null, turn: 1, turnInfo: { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 3, time: 1020 } } },
    { kind: 'turn-error', key: 'err:2', seq: 5, time: 1050, turn: 2, error: { code: 'TIMEOUT', message: 'timed out' } },
    { kind: 'turn-tail', key: 'turn-tail:2', seq: 6, time: null, turn: 2, turnInfo: { turn: 2, status: 'closed', start: { seq: 4, time: 1040 }, end: { seq: 6, time: 1060 } } },
  ]
  const outErr = compactSessionRows(errRows, { classic: false, roster: btwRoster, sessionId: 'self' })
  assert.deepEqual(Array.from(outErr, r => r.key), ['err:1', 'turn-tail:1', 'err:2', 'turn-tail:2'])

  // 3. Pending Learning proposal placed on turn 1 prevents collapsing ev:1 + ev:2 across it.
  const learningRoster = {
    ...roster,
    ready: true,
    learning: {
      self: [{ id: 'learn-1', at: 1500, name: 'tip' }],
    },
  }
  const outLearn = compactSessionRows(makeTurnRows(), { classic: false, roster: learningRoster, sessionId: 'self' })
  assert.deepEqual(
    Array.from(outLearn, r => r.key),
    ['ev:1', 'turn-tail:1', 'event-group:ev:2', 'turn-tail:2', 'turn-tail:3'],
    'pending learning proposal on turn 1 must block cross-card folding',
  )

  // 4. Settled Learning card placed on turn 1 prevents collapsing ev:1 + ev:2 across it.
  const settledRoster = {
    ...roster,
    ready: true,
    learningSettled: {
      self: [{ id: 'learn-2', at: 1500, settledAt: 1600, outcome: 'approved', name: 'tip' }],
    },
  }
  const outSettled = compactSessionRows(makeTurnRows(), { classic: false, roster: settledRoster, sessionId: 'self' })
  assert.deepEqual(
    Array.from(outSettled, r => r.key),
    ['ev:1', 'turn-tail:1', 'event-group:ev:2', 'turn-tail:2', 'turn-tail:3'],
    'settled learning card on turn 1 must block cross-card folding',
  )

  // 5. Cards belonging to another part or when !roster.ready keep empty turn-tails foldable.
  const otherPartRoster = {
    ...roster,
    ready: true,
    byId: { ...roster.byId, 'old-part': { id: 'self', name: 'Lead', color: 'blue', sessionId: 'self' } },
    btwCards: { self: [{ id: 'btw-other', partId: 'other-part', anchorSeq: 2 }] },
    learning: { self: [{ id: 'learn-curr', at: 1500, name: 'tip' }] },
  }
  const outOther = compactSessionRows(makeTurnRows(), { classic: false, roster: otherPartRoster, sessionId: 'old-part' })
  assert.equal(outOther[0].kind, 'event-group')
  assert.equal(outOther[0].items.length, 3, 'unrelated part cards must not prevent folding empty turn-tails')
  for (const ready of [false, undefined]) {
    const unreadyBtwRoster = {
      ...roster,
      ready,
      btwCards: {
        self: [{ id: 'btw-unready', partId: 'self', anchorSeq: 2, status: 'done', question: 'Q', answer: 'A' }],
      },
    }
    assert.equal(visibleTurnTailSet(makeTurnRows(), unreadyBtwRoster, 'self'), null, `ready=${String(ready)} must ignore BTW cards`)
  }

  // 6. Client-only failedAnswers Learning card (absent from roster.learning / learningSettled)
  // stays visible to visibleTurnTailSet, probeLearning, and compactSessionRows until cleared or stale.
  const emptyLearningRoster = { ...roster, ready: true, learning: {}, learningSettled: {} }
  const failedProposal = { id: 'learn-failed-1', botId: 'self', at: 1500, name: 'retry-skill' }
  try {
    recordFailedAnswer(failedProposal, Object.assign(new Error('network down'), { code: 'NETWORK' }))
    assert.equal(probeLearning(emptyLearningRoster, 'self', true), true, 'probeLearning must see failedAnswers-only card')
    assert.equal(probeLearning(emptyLearningRoster, 'self', false), false, 'pending-only probeLearning stays scoped to roster.learning')
    const visFailed = visibleTurnTailSet(makeTurnRows(), emptyLearningRoster, 'self')
    assert.equal(visFailed?.has?.(1), true, 'visibleTurnTailSet must include failedAnswers-only Learning card on turn 1')
    const outFailed = compactSessionRows(makeTurnRows(), { classic: false, roster: emptyLearningRoster, sessionId: 'self' })
    assert.deepEqual(
      Array.from(outFailed, r => r.key),
      ['ev:1', 'turn-tail:1', 'event-group:ev:2', 'turn-tail:2', 'turn-tail:3'],
      'failedAnswers-only Learning card must block event compaction across turn-tail:1',
    )
    // A bot/stale rejection or clearFailedAnswer drops the card and re-enables folding.
    recordFailedAnswer(failedProposal, Object.assign(new Error('gone'), { code: 'bot/stale' }))
    assert.equal(probeLearning(emptyLearningRoster, 'self', true), false)
    assert.equal(visibleTurnTailSet(makeTurnRows(), emptyLearningRoster, 'self'), null)
    const outCleared = compactSessionRows(makeTurnRows(), { classic: false, roster: emptyLearningRoster, sessionId: 'self' })
    assert.equal(outCleared[0].kind, 'event-group')
    assert.equal(outCleared[0].items.length, 3)
  } finally {
    clearFailedAnswer(failedProposal.id)
    failedAnswers.clear()
  }

  // 7. Open turns in rows (no turn-tail yet) prevent legacy atSeq-only BTW cards from
  // falsely attributing to the prior closed turn-tail.
  const openTurnRows = [
    { kind: 'event', key: 'ev:1', seq: 2, eventKind: 'reply', botId: 'b1', time: 1010, turn: 1 },
    { kind: 'turn-tail', key: 'turn-tail:1', seq: 4, time: null, turn: 1, turnInfo: { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 4, time: 1020 } } },
    { kind: 'event', key: 'ev:2', seq: 5, eventKind: 'note', botId: 'b2', time: 2010, turn: 2 },
    { kind: 'event', key: 'ev:3', seq: 6, eventKind: 'update', time: 2020, turn: 2 },
  ]
  const legacyOpenBtwRoster = {
    ...roster,
    ready: true,
    btwCards: {
      self: [{ id: 'btw-legacy-open', partId: 'self', atSeq: 6, status: 'done', question: 'Q', answer: 'A' }],
    },
  }
  assert.equal(
    visibleTurnTailSet(openTurnRows, legacyOpenBtwRoster, 'self'),
    null,
    'legacy atSeq-only BTW card in open turn 2 must not mark closed turn-tail:1 visible',
  )
  const outLegacyOpen = compactSessionRows(openTurnRows, { classic: false, roster: legacyOpenBtwRoster, sessionId: 'self' })
  assert.equal(outLegacyOpen[0].kind, 'event-group', 'empty turn-tail:1 stays foldable when legacy BTW belongs to open turn 2')
  assert.equal(outLegacyOpen[0].items.length, 3)

  // 8. Strict turns.size > 0 parity with tailCards / proposalPlacement:
  // when turns are known, cards that do not resolve to a closed turn via owningTurn / learningProposalTurn
  // must NOT fall back to explicit card.turn / card.atTurn / proposal.turn.
  const dockOnlyRoster = {
    ...roster,
    ready: true,
    btwCards: {
      // anchorSeq: 999 does not fall inside closed turn 1 (seq 1..3), so tailCards renders nothing on turn 1.
      self: [{ id: 'btw-dock', partId: 'self', anchorSeq: 999, turn: 1, atTurn: 1, status: 'done', question: 'Q', answer: 'A' }],
    },
    learning: {
      // Non-finite `at` places the proposal on the dock in proposalPlacement, never on turn 1.
      self: [{ id: 'learn-dock', botId: 'self', at: null, turn: 1, name: 'dock-tip' }],
    },
    learningSettled: {
      // Settled proposal before turn 1 ended (`end.time: 1020`) renders nowhere (`kind: 'none'`).
      self: [{ id: 'learn-none', botId: 'self', at: 500, settledAt: 600, outcome: 'declined', turn: 1, name: 'old-tip' }],
    },
  }
  assert.equal(
    visibleTurnTailSet(makeTurnRows(), dockOnlyRoster, 'self'),
    null,
    'when turns.size > 0, unplaced BTW/Learning cards must not fall back to explicit turn metadata',
  )

  // 9. Alignment with btw-model.js turnClosed: a turn whose `end` lacks a finite `seq` is NOT closed,
  // so BTW cards matching it stay on the dock and must not mark turn-tail visible.
  const unclosedEndTurns = new Map([
    [1, { turn: 1, status: 'open', start: { seq: 1, time: 1000 }, end: { time: 1020 } }],
  ])
  assert.equal(
    visibleTurnTailSet(makeTurnRows(), btwRoster, 'self', unclosedEndTurns),
    null,
    'turn without finite end.seq is not closed per turnClosed and must not mark turn-tail visible',
  )
})

test('unified disclosure polish: eager Collapse CSS, Escape collapse on EventGroup, DeepViewRow Collapse, and non-redundant clockTitle', () => {
  // Collapse CSS and --bt-spring-slide live in eager CONTROLS_CSS / UI_CSS, never solely in lazy model-menu.js.
  assert.match(CONTROLS_CSS, /--bt-spring-slide:/)
  assert.match(CONTROLS_CSS, /\.bt-collapse\{display:grid;grid-template-rows:0fr;opacity:0;grid-template-columns:minmax\(0,1fr\)/)
  assert.match(CONTROLS_CSS, /\.bt-collapse-in\{min-width:0;min-height:0;overflow:hidden\}/)
  assert.match(CONTROLS_CSS, /\.bt-collapse\[data-settled\]>\.bt-collapse-in\{min-width:0;overflow:visible\}/)
  assert.match(UI_CSS, /\.bt-collapse\[data-open\]\{grid-template-rows:1fr;opacity:1\}/)
  // Hovering an open collapsible settings row never overrides its rotated chevron,
  // and .bt-collapse-chevron follows .bt-chevron so its spring transition is not overwritten.
  assert.match(SHELL_CSS, /button\.bt-set-row:hover \.bt-chevron:not\(\.bt-collapse-chevron\)/)
  assert.ok(
    SHELL_CSS.indexOf('\n.bt-collapse-chevron{') > SHELL_CSS.indexOf('\n.bt-chevron{'),
    '.bt-collapse-chevron must come after .bt-chevron so its spring transition wins',
  )
  // List-mode EventGroup min-width yields during active width morphing.
  assert.match(CONVERSATION_CSS, /\.bt-event-group\[data-open\]\[data-mode=list\]:not\(\[data-morph\]\)\{min-width:min\(280px,100%\)\}/)
  // ::details-content rules stay isolated inside @supports so unsupported browsers never drop legacy transition:none rules.
  const turnErrDetailsLines = TURN_ERROR_CSS.split('\n').filter(line => line.includes('::details-content'))
  assert.ok(turnErrDetailsLines.length >= 1, 'expected @supports ::details-content block in TURN_ERROR_CSS')
  for (const line of turnErrDetailsLines) {
    assert.match(line, /^@supports selector\(::details-content\)\{/, `::details-content must stay inside @supports: ${line}`)
  }
  assert.match(TURN_ERROR_CSS, /@media \(prefers-reduced-motion:reduce\)\{\.bt-fail-tech-chev\{transition:none\}\}/)
  assert.match(TURN_ERROR_CSS, /body\[data-bt-effects=off\] \.bt-fail-tech-chev\{transition:none\}/)
  assert.match(TURN_ERROR_CSS, /@supports selector\(::details-content\)\{[^\n]*body\[data-bt-effects=off\] \.bt-fail-tech::details-content\{transition:none\}@media \(prefers-reduced-motion:reduce\)\{\.bt-fail-tech::details-content\{transition:none\}\}\}/)

  // EventGroup supports Escape key collapse while open.
  stateSlots.clear()
  scope = 'eg-escape'
  cursor = 0
  const renderEg = () => {
    scope = 'eg-escape'
    cursor = 0
    return expand(react.createElement(EventGroup, {
      groupKey: 'eg-escape-key',
      count: 2,
      bots: [roster.byId.b1],
      preview: 'Updated',
    }, react.createElement('div', { key: 'a', className: 'bt-event' }, 'Row A')))
  }
  const closed = renderEg()
  walk(closed, n => n.type === 'button' && n.props?.className === 'bt-event-group-toggle')[0].props.onClick()
  const opened = renderEg()
  const rootOpen = walk(opened, n => String(n.props?.className ?? '').includes('bt-event-group'))[0]
  assert.equal(rootOpen.props['data-open'], '')
  let prevented = false
  let stopped = false
  rootOpen.props.onKeyDown({ key: 'Escape', preventDefault: () => { prevented = true }, stopPropagation: () => { stopped = true } })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  const closedAgain = renderEg()
  const rootClosed = walk(closedAgain, n => String(n.props?.className ?? '').includes('bt-event-group'))[0]
  assert.equal(rootClosed.props['data-open'], undefined)

  // DeepViewRow wraps collapsible bodies in Collapse (.bt-collapse) while non-collapsible rows render directly.
  stateSlots.clear()
  scope = 'dvr-open'
  cursor = 0
  const collapsibleRow = expand(react.createElement(DeepViewRow, {
    label: 'Read',
    hasBody: true,
    collapsible: true,
    expanded: true,
    onToggle: () => {},
  }, react.createElement('pre', null, 'hello')))
  assert.equal(walk(collapsibleRow, n => n.props?.className === 'bt-collapse').length, 1)
  assert.equal(walk(collapsibleRow, n => n.props?.className === 'dsb-tool-body').length, 1)

  stateSlots.clear()
  scope = 'dvr-static'
  cursor = 0
  const staticRow = expand(react.createElement(DeepViewRow, {
    label: '2 files changed',
    hasBody: true,
    collapsible: false,
    expanded: true,
  }, react.createElement('div', null, 'files')))
  assert.equal(walk(staticRow, n => n.props?.className === 'bt-collapse').length, 0)
  assert.equal(walk(staticRow, n => n.props?.className === 'dsb-tool-body').length, 1)

  // clockTitle omits redundant native title tooltips when messageClock already shows full date+time.
  const now = new Date(2026, 11, 24, 15, 0, 0).getTime()
  const today = new Date(2026, 11, 24, 9, 30, 0).getTime()
  const earlier = new Date(2026, 11, 17, 23, 4, 0).getTime()
  assert.ok(clockTitle(today, messageClock(today, now), now), 'today short clock keeps full date tooltip')
  assert.equal(clockTitle(earlier, messageClock(earlier, now), now), undefined, 'earlier day stamp already shows full date and omits duplicate native tooltip')
})
