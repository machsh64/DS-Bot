// Unit & DOM integration tests for Batch 2 parity fixes:
//   1. Modal portal dialog & inline clean-part history without a permanent header button
//   2. Session references (@[label](dsh-session:...)), /skill chips, referenceLabels, QueueDock preview
//   3. Multi-step Bot DM AgentActivityRow (gated on showThinking) & turn-level reasoning/activity aggregation
//   4. max-tokens, aborted, and llm/retry* countdown/recovery notices
//   5. Markdown GFM footnotes/#anchor/mailto:, CodeBlock word wrap, focusable table wrapper, inline code URLs, JsonBlock for row.rest
//   6. ImageLightbox Copy (native + canvas PNG fallback) + Save for all images, right-click ImageContextMenu, DeliverablesRow collapse-past-4 & actions
//   7. ChangesReview Unified/Split view, syntax highlighting, line wrap, status banners, direct file jump, ChangesCard per-file clicks
//   8. Classic turn triggers (goal, subagent, github, webhook, job, plugin, team, agent, expandable schedule) & context-injection rows
//   9. Scroll position cache/restore on conversation switch & ClassicFeedbackActions final-turn-only + log hint + confirmation
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

const appDir = fileURLToPath(new URL('..', import.meta.url))

const entryCode = `
  export {
    MarkdownText,
    Modal,
    JsonBlock,
    markdownUrlTransform,
  } from './ui/src/primitives.js'
  export {
    tokenizeUserText,
    decodeSessionRefPayload,
    extractSessionRefs,
    UserMessageText,
  } from './ui/src/user-text.js'
  export { DesktopQueueDock } from './ui/src/queue-dock.js'
  export {
    buildSessionRows,
    buildSessionRowParts,
    isBareHandoffTurn,
  } from './ui/src/session-transcript.js'
  export { SessionTranscript } from './ui/src/session-chat.js'
  export {
    ImageLightbox,
    ImageContextMenu,
    ToolImageThumb,
    defaultImageFilename,
    copyImageSource,
  } from './ui/src/image-lightbox.js'
  export {
    ChangesReview,
    splitHunkRows,
    capRenderedHunks,
    resolveInitialFileIndex,
    languageForDiffPath,
  } from './ui/src/changes-review.js'
  export { ChangesCard } from '../ds-bot/src/client/changes-card.js'
  export { HeaderPill } from '../ds-bot/src/client/header.js'
  export { sessionMention } from '../ds-bot/src/client/at-menu.js'
  export {
    Transcript,
    getCachedScrollPosition,
    clearScrollPositionCache,
  } from './ui/src/chat-transcript.js'
  export {
    ClassicFeedbackActions,
    ClassicFeedbackDialog,
  } from './ui/src/classic-feedback.js'
  export { ensureLanguage } from './ui/src/code-highlight.js'
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
  plugins: [{
    name: 'parity-b2-dsh-primitives',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({
        path: fileURLToPath(new URL('../ui/src/primitives.js', import.meta.url)),
      }))
    },
  }],
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
})

const dom = installMiniDom()
const { Element, HTMLElement, Node, Event } = dom.window
const windowListeners = new Map()
dom.window.addEventListener = (type, fn) => {
  let set = windowListeners.get(type)
  if (!set) { set = new Set(); windowListeners.set(type, set) }
  set.add(fn)
}
dom.window.removeEventListener = (type, fn) => {
  windowListeners.get(type)?.delete(fn)
}
dom.window.dispatchEvent = (ev) => {
  for (const fn of [...(windowListeners.get(ev.type) ?? [])]) fn(ev)
  return !ev.defaultPrevented
}
const React = await import('react')
const ReactJsxRuntime = await import('react/jsx-runtime')
const ReactDOM = await import('react-dom')
const ReactDOMClient = await import('react-dom/client')

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let mockFetch = async () => ({ ok: true, json: async () => ({ ok: true, result: {} }) })
const clipboardWrites = []
const nativeCopyCalls = []

const sandbox = {
  module: { exports: {} },
  exports: {},
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  performance,
  MutationObserver: class { observe() {} disconnect() {} takeRecords() { return [] } },
  URL,
  URLSearchParams,
  AbortController,
  AbortSignal,
  Blob,
  TextEncoder,
  TextDecoder,
  Uint8Array,
  Buffer,
  btoa: value => Buffer.from(value, 'binary').toString('base64'),
  atob: value => Buffer.from(value, 'base64').toString('binary'),
  window: dom.window,
  document: dom.document,
  Element,
  HTMLElement,
  Node,
  Event,
  CustomEvent: Event,
  KeyboardEvent: Event,
  MouseEvent: Event,
  navigator: dom.window.navigator ?? { language: 'en', platform: 'MacIntel', clipboard: {} },
  getComputedStyle: dom.window.getComputedStyle ?? (() => ({})),
  requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: id => clearTimeout(id),
  fetch: (...args) => mockFetch(...args),
  require: (name) => {
    if (name === 'react') return React
    if (name === 'react/jsx-runtime') return ReactJsxRuntime
    if (name === 'react-dom') return ReactDOM
    if (name === 'react-dom/client') return ReactDOMClient
    throw new Error(`unexpected require ${name}`)
  },
}
sandbox.exports = sandbox.module.exports
sandbox.globalThis = sandbox

const plain = value => JSON.parse(JSON.stringify(value))

runInNewContext(outputFiles[0].text, sandbox)

const {
  MarkdownText,
  Modal,
  JsonBlock,
  markdownUrlTransform,
  tokenizeUserText,
  decodeSessionRefPayload,
  UserMessageText,
  DesktopQueueDock,
  buildSessionRows,
  buildSessionRowParts,
  isBareHandoffTurn,
  SessionTranscript,
  ImageLightbox,
  ToolImageThumb,
  defaultImageFilename,
  copyImageSource,
  ChangesReview,
  splitHunkRows,
  capRenderedHunks,
  resolveInitialFileIndex,
  languageForDiffPath,
  ChangesCard,
  HeaderPill,
  sessionMention,
  Transcript,
  getCachedScrollPosition,
  clearScrollPositionCache,
  ClassicFeedbackActions,
  ClassicFeedbackDialog,
  ensureLanguage,
} = sandbox.module.exports

const h = React.createElement

function mountDom(element) {
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  React.act(() => { root.render(element) })
  return {
    host,
    rerender(next) {
      React.act(() => { root.render(next) })
    },
    unmount() {
      React.act(() => { root.unmount() })
      host.remove()
    },
  }
}

const flush = async (ms = 20) => {
  await React.act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms))
  })
}

function makeEvent(type, init = {}) {
  const ev = new Event(type, { bubbles: init.bubbles ?? true, cancelable: init.cancelable ?? true })
  Object.assign(ev, init)
  return ev
}

function clickEl(el) {
  assert.ok(el, 'expected element to click')
  el.dispatchEvent(makeEvent('click', { bubbles: true, cancelable: true }))
}

function makeBotApiFetch(handler) {
  return async (_url, init = {}) => {
    const parsed = init.body ? JSON.parse(init.body) : {}
    const endpoint = parsed.endpoint ?? ''
    const payload = parsed.payload ?? {}
    const result = await handler(endpoint, payload)
    const wrapped = { ok: true, value: result }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      json: async () => wrapped,
      text: async () => JSON.stringify(wrapped),
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Modal & inline clean-part history (no permanent header button)

test('Modal renders an accessible body-portaled dialog and closes via backdrop click, close button, and Escape', async () => {
  let closed = 0
  const view = mountDom(h(Modal, {
    open: true,
    title: 'Earlier messages',
    closeLabel: 'Close dialog',
    description: 'Messages from previous segments',
    className: 'bt-clean-history',
    onClose: () => { closed += 1 },
  }, h('p', { className: 'modal-inner' }, 'History body')))

  try {
    const dialog = dom.document.body.querySelector('.dsb-modal-dialog')
    assert.ok(dialog, 'Modal portals dialog to document.body')
    assert.match(dialog.getAttribute('class') ?? '', /\bbt-clean-history\b/, 'Modal preserves custom className')
    assert.equal(dialog.getAttribute('role'), 'dialog')
    assert.equal(dialog.getAttribute('aria-modal'), 'true')
    assert.equal(dialog.getAttribute('aria-label'), 'Earlier messages')
    assert.equal(dialog.querySelector('.dsb-modal-desc')?.textContent, 'Messages from previous segments')
    assert.equal(dialog.querySelector('.modal-inner')?.textContent, 'History body')

    // Backdrop click closes.
    const mask = dom.document.body.querySelector('[data-bt-dialog-mask]')
    React.act(() => { clickEl(mask) })
    assert.equal(closed, 1)

    // Close button closes.
    const closeBtn = dialog.querySelector('.dsb-modal-close')
    assert.equal(closeBtn?.getAttribute('aria-label'), 'Close dialog')
    React.act(() => { clickEl(closeBtn) })
    assert.equal(closed, 2)

    // Escape closes.
    React.act(() => {
      dom.window.dispatchEvent(makeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(closed, 3)

    // Closed state unmounts portal.
    view.rerender(h(Modal, { open: false, title: 'Earlier messages', closeLabel: 'Close', onClose: () => {} }))
    assert.equal(dom.document.body.querySelector('.dsb-modal-dialog'), null)
  } finally {
    view.unmount()
  }

  // Desktop renders earlier parts (including clean parts) directly inline inside the
  // chat transcript (`SessionTranscript` `showTopEarlierParts`), so HeaderPill in app.js
  // must not mount a permanent "Earlier messages" header button.
  const appJs = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  assert.doesNotMatch(appJs, /showCleanHistory|inlineCleanHistory/)
})

test('Desktop SessionTranscript renders clean-part earlier messages directly inline in the chat panel', async () => {
  const cleanBot = { id: 'bot-1', name: 'Chief', sessionId: 'part-2', parts: ['bot-1'], cleanParts: ['bot-1'] }
  const roster = {
    bots: [cleanBot],
    rooms: [],
    byId: { 'bot-1': cleanBot, 'part-2': cleanBot },
    roomsById: {},
    exchangeTurns: {},
    questions: {},
    views: {},
    closedCards: {},
    btwCards: {},
    prefs: {},
  }
  const earlierCalls = []
  const actions = {
    beginVisit() {},
    endVisit() {},
    clearLive() {},
    earlier: (sid) => {
      earlierCalls.push(sid)
      return Promise.resolve({
        partIndex: 0,
        cursor: null,
        startedAt: 1700000100000,
        items: [{ kind: 'user', seq: 1, time: 1700000000000, text: 'Previous clean-part question' }],
      })
    },
  }
  const hookOf = value => select => select(value)
  const log = {
    header: { id: 'part-2', cwd: '/tmp' },
    cursor: 0,
    events: [{ seq: 1, type: 'user/message', time: 1700000200000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Current part message' }] } }],
    hasMore: false,
    projections: null,
    writing: null,
    streamRevision: null,
    revision: 1,
  }
  const view = mountDom(h('div', { 'data-bt-center': '' },
    h(HeaderPill, {
      sessionId: 'part-2',
      useRoster: hookOf(roster),
      useSessions: hookOf({ byId: {} }),
      useSessionStatus: hookOf(new Map()),
      useSession: hookOf({}),
      useActivity: hookOf({}),
      useMemoryNews: hookOf({}),
      useTurnClock: hookOf({}),
      useUi: hookOf({}),
      useLive: hookOf({}),
      actions,
    }),
    h(SessionTranscript, {
      log,
      sessionId: 'part-2',
      bot: cleanBot,
      roster,
      actions,
      classic: false,
      hasMore: false,
      forceFullMount: true,
    })))
  try {
    await flush(30)
    assert.deepEqual(earlierCalls, ['part-2'])
    const head = view.host.querySelector('.bt-head')
    assert.ok(head, 'desktop header mounts')
    const headButtons = [...head.querySelectorAll('button')]
    assert.equal(headButtons.length, 1, 'desktop header mounts only the conversation pill (no Earlier messages button)')
    assert.ok(headButtons[0].className.includes('bt-pill'))
    assert.equal(view.host.querySelector('[data-bt-clean-earlier]'), null, 'desktop never mounts the plugin clean-history portal')
    assert.ok(view.host.querySelector('.bt-earlier'), 'EarlierParts mounts directly inside the chat transcript')
    assert.match(view.host.textContent ?? '', /Previous clean-part question/)
    assert.match(view.host.textContent ?? '', /Current part message/)
  } finally {
    view.unmount()
  }
})

// ---------------------------------------------------------------------------
// 2. Session References, /skill chips, referenceLabels, and QueueDock preview

test('user-text tokenizes and renders @[label](dsh-session:...) chips and /skill chips without false positives', () => {
  const token = sessionMention('sess-42', 'Chat with Alice [v2]')
  const text = `Please check ${token} and run /review-pr on /usr/local/bin and /notes.txt`
  const segments = tokenizeUserText(text, { detectFiles: true })

  const sessionSeg = segments.find(s => s.kind === 'session')
  assert.ok(sessionSeg, 'extracts session reference token')
  assert.equal(sessionSeg.sessionId, 'sess-42')
  assert.equal(sessionSeg.label, 'Chat with Alice [v2]')

  const skillSegs = segments.filter(s => s.kind === 'skill')
  assert.deepEqual(plain(skillSegs.map(s => s.name)), ['review-pr'])

  const opened = []
  const view = mountDom(h('div', null, h(UserMessageText, {
    text,
    onOpenSession: id => opened.push(id),
    onOpenFile: () => {},
  })))
  try {
    const srefBtn = view.host.querySelector('.dsb-sref-chip')
    assert.ok(srefBtn, 'renders session reference chip')
    assert.equal(srefBtn.textContent, '@Chat with Alice [v2]')
    assert.ok(!view.host.textContent.includes('dsh-session:'), 'never leaks raw dsh-session base64')
    React.act(() => { clickEl(srefBtn) })
    assert.deepEqual(opened, ['sess-42'])

    const skillChip = view.host.querySelector('.dsb-skill-chip')
    assert.equal(skillChip?.textContent, '/review-pr')
  } finally {
    view.unmount()
  }

  assert.equal(decodeSessionRefPayload('not-valid-base64!!!'), null)
})

test('user-text does not turn trailing segments of API routes or URLs into /skill chips', () => {
  const text = '检查这些接口 GET /api/v1/users , /v1/models/gpt-4.1 , /v1beta/models/list , /login/callback?file=a.json , /v1.0/robot/oToMessages/batchSend , /api/v1.0 , https://example.com/docs ，以及真实文件 /tmp/users.md 和 /api/tools/README'
  const segments = tokenizeUserText(text, { detectFiles: true, skillNames: ['users', 'list', 'callback', 'batchSend'] })
  assert.deepEqual(plain(segments.filter(s => s.kind === 'skill')), [], 'multi-segment paths and URLs never produce skill chips')
  assert.deepEqual(plain(segments.filter(s => s.kind === 'file').map(s => s.target.display)), ['/tmp/users.md', '/api/tools/README'])

  const withSkills = '执行（/review-pr）和 /users'
  const skillSegs = tokenizeUserText(withSkills, { detectFiles: true, skillNames: ['users'] }).filter(s => s.kind === 'skill')
  assert.deepEqual(plain(skillSegs.map(s => s.name)), ['review-pr', 'users'])
})

test('session-transcript attaches referenceLabels and skillNames onto UserRow and QueueDock renders clean session chips', () => {
  const token = sessionMention('sess-99', 'Design Doc')
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: 1001, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: `See ${token} /summarize` }, { type: 'custom', foo: 'bar' }] } },
      { seq: 3, time: 1002, type: 'user/message', data: { turn: 1, source: { kind: 'session-reference', references: [{ label: 'Design Doc' }, { label: 'Sprint Plan' }] }, content: [{ type: 'text', text: 'snapshot' }] } },
      { seq: 4, time: 1003, type: 'user/message', data: { turn: 1, source: { kind: 'skill-invocation', name: 'summarize' }, content: [{ type: 'text', text: 'skill body' }] } },
    ],
    writing: null,
  }
  const rows = buildSessionRows(log, { sessionId: 'b1' })
  const userRow = rows.find(r => r.kind === 'user')
  assert.deepEqual(plain(userRow.referenceLabels), ['Design Doc', 'Sprint Plan'])
  assert.deepEqual(plain(userRow.skillNames), ['summarize'])
  assert.equal(userRow.rest.length, 1)

  const roster = { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {} }
  const view = mountDom(h(SessionTranscript, {
    log,
    sessionId: 'b1',
    roster,
    actions: { openSession() {} },
    classic: false,
  }))
  try {
    const refNote = view.host.querySelector('.bt-urefs')
    assert.ok(refNote, 'UserRow renders Referenced metadata')
    assert.match(refNote.textContent, /Design Doc/)
    assert.match(refNote.textContent, /Sprint Plan/)

    // JsonBlock renders row.rest and expands on click.
    const jsonToggle = view.host.querySelector('.dsb-json-toggle')
    assert.ok(jsonToggle, 'UserRow renders JsonBlock for row.rest')
    assert.equal(view.host.querySelector('.dsb-json-body'), null)
    React.act(() => { clickEl(jsonToggle) })
    assert.match(view.host.querySelector('.dsb-json-body')?.textContent ?? '', /"foo": "bar"/)
  } finally {
    view.unmount()
  }

  // QueueDock preview renders clean session chip instead of raw dsh-session: base64.
  const queueRows = [{ id: 'q1', source: { kind: 'user' }, content: [{ type: 'text', text: `Follow up ${token}` }] }]
  const useSessionQueues = selector => selector({ b1: queueRows })
  const qView = mountDom(h(DesktopQueueDock, {
    sessionId: 'b1',
    running: true,
    useSessionQueues,
    actions: { updateSessionQueue: async () => ({ accepted: true }) },
  }))
  try {
    const preview = qView.host.querySelector('.bt-queue-preview')
    assert.ok(preview, 'QueueDock renders preview')
    assert.match(preview.textContent, /@Design Doc/)
    assert.ok(!preview.textContent.includes('dsh-session:'), 'QueueDock hides raw dsh-session base64')
  } finally {
    qView.unmount()
  }
})

// ---------------------------------------------------------------------------
// 3. Multi-step Bot DM AgentActivityRow & Turn-Level Reasoning Aggregation

test('Bot DM aggregates multi-step reasoning and local-CLI activity onto the last step and gates activity on showThinking', () => {
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      {
        seq: 2, time: 1010, type: 'assistant/message',
        data: {
          turn: 1, step: 1,
          message: { content: [{ type: 'reasoning', text: 'Step 1 thought\n▸ Read `a.js`' }] },
          stream: [{ type: 'reasoning-chunks', time0: 1000, dt: [1000], texts: ['a'] }],
        },
      },
      {
        seq: 3, time: 1020, type: 'assistant/message',
        data: {
          turn: 1, step: 2,
          message: { content: [{ type: 'reasoning', text: 'Step 2 thought\n▸ Edit `b.js`' }, { type: 'text', text: 'All done.' }] },
          stream: [{ type: 'reasoning-chunks', time0: 1010, dt: [1000], texts: ['b'] }],
        },
      },
    ],
    writing: null,
  }

  const rows = buildSessionRows(log, { sessionId: 'b1', classic: false })
  const asst = rows.filter(r => r.kind === 'assistant')
  assert.equal(asst.length, 2)
  assert.equal(asst[0].reasoning, '', 'earlier step reasoning is aggregated onto last reasoning step')
  assert.deepEqual(plain(asst[0].activity), [], 'earlier step activity is aggregated onto last activity step')
  assert.equal(asst[1].reasoning, 'Step 1 thought\n\nStep 2 thought')
  assert.deepEqual(plain(asst[1].activity), ['Read `a.js`', 'Edit `b.js`'])

  // With thinking shown: renders single collapsed AgentActivityRow ("2 actions") + single ThinkingRow.
  const shownView = mountDom(h(SessionTranscript, {
    log,
    sessionId: 'b1',
    roster: { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: { thinking: true } },
    actions: {},
    classic: false,
  }))
  try {
    const actDetails = Array.from(shownView.host.querySelectorAll('.bt-agent-acts'))
    assert.equal(actDetails.length, 1, 'renders one collapsed AgentActivityRow for multi-step turn')
    assert.equal(actDetails[0].tagName, 'DETAILS')
    assert.equal(actDetails[0].querySelector('summary')?.textContent, '2 actions')
    const thinkDetails = Array.from(shownView.host.querySelectorAll('.bt-think')).filter(el => !(el.getAttribute('class') ?? '').includes('bt-agent-acts'))
    assert.equal(thinkDetails.length, 1, 'renders one aggregated ThinkingRow')
  } finally {
    shownView.unmount()
  }

  // With thinking hidden: hides both ThinkingRow and AgentActivityRow.
  const hiddenView = mountDom(h(SessionTranscript, {
    log,
    sessionId: 'b1',
    roster: { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: { thinking: false } },
    actions: {},
    classic: false,
  }))
  try {
    assert.equal(hiddenView.host.querySelectorAll('.bt-think').length, 0, 'showThinking=false hides both thinking and local-CLI activity')
  } finally {
    hiddenView.unmount()
  }
})

// ---------------------------------------------------------------------------
// 4. max-tokens, aborted, and llm/retry* Countdown/Recovery Notices

test('projects and renders max-tokens, aborted, and llm/retry* countdown and recovery notices', () => {
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: 1005, type: 'llm/retry', data: { retryId: 'r1', turn: 1, step: 1, provider: 'deepseek', mode: 'normal', retry: 1, maxRetries: 3, delayMs: 4000, failure: { code: 'RATE_LIMIT', message: '429 Too Many Requests' } } },
      { seq: 3, time: 1010, type: 'llm/retry-started', data: { retryId: 'r1', turn: 1, step: 1, retry: 1 } },
      { seq: 4, time: 1020, type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } },
      { seq: 5, time: 2000, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, time: 2005, type: 'llm/retry', data: { retryId: 'r2', turn: 2, step: 1, provider: 'deepseek', mode: 'always', retry: 2, delayMs: 5000, failure: { code: 'AUTH', message: 'sk-secret-should-not-leak' } } },
      { seq: 7, time: 2010, type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
      // Open active retry on turn 3
      { seq: 8, time: 3000, type: 'turn/start', data: { turn: 3 } },
      { seq: 9, time: 3005, type: 'llm/retry', data: { retryId: 'r3', turn: 3, step: 1, provider: 'deepseek', mode: 'normal', retry: 1, maxRetries: 3, delayMs: 3000, failure: { code: 'NETWORK', message: 'socket hang up' } } },
    ],
    writing: null,
  }
  const rows = buildSessionRows(log, { sessionId: 'c1', classic: true })
  const retryRows = rows.filter(r => r.kind === 'model-retry')
  assert.equal(retryRows.length, 3)
  assert.equal(retryRows[0].current.retryState, 'started')
  assert.equal(retryRows[1].current.retryState, 'cancelled')
  assert.equal(retryRows[2].current.retryState, 'scheduled')

  const statusRows = rows.filter(r => r.kind === 'turn-status')
  assert.deepEqual(plain(statusRows.map(r => r.statusKind)), ['max-tokens', 'aborted'])

  const view = mountDom(h(SessionTranscript, {
    log,
    sessionId: 'c1',
    roster: { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {} },
    actions: {},
    classic: true,
  }))
  try {
    const maxTok = view.host.querySelector('[data-turn-status="max-tokens"]')
    assert.ok(maxTok)
    assert.match(maxTok.textContent, /Output token limit reached/)

    const aborted = view.host.querySelector('[data-turn-status="aborted"]')
    assert.ok(aborted)
    assert.equal(aborted.textContent, 'Stopped')

    const retries = Array.from(view.host.querySelectorAll('.dsb-retry-row'))
    assert.equal(retries.length, 3)
    assert.equal(retries[0].getAttribute('data-retry-state'), 'started')
    assert.equal(retries[1].getAttribute('data-retry-state'), 'cancelled')
    assert.ok(!retries[1].textContent.includes('sk-secret-should-not-leak'), 'AUTH failure message is sanitized')
    assert.equal(retries[2].getAttribute('data-retry-state'), 'scheduled')
    assert.match(retries[2].querySelector('.dsb-retry-text')?.textContent ?? '', /Retrying \(1\/3\) in \d+s/)
  } finally {
    view.unmount()
  }
})

// ---------------------------------------------------------------------------
// 5. Markdown footnotes / #anchor / mailto:, CodeBlock Word Wrap, Focusable Table, Inline Code URLs

test('Markdown keeps #anchors & mailto: in-page, adds target=_blank only for http(s), wraps tables, linkifies inline code URLs, and toggles CodeBlock word wrap', () => {
  assert.equal(markdownUrlTransform('#fn-1', 'href'), '#fn-1')
  assert.equal(markdownUrlTransform('mailto:hi@example.com', 'href'), 'mailto:hi@example.com')
  assert.equal(markdownUrlTransform('https://example.com', 'href'), 'https://example.com')
  assert.equal(markdownUrlTransform('javascript:alert(1)', 'href'), '')

  const md = [
    'See note[^1], [jump](#sec), [email](mailto:hi@example.com), [web](https://example.com/docs), and `https://deepseek.com/api`.',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```js',
    'const veryLongLine = "hello world"',
    '```',
    '',
    '[^1]: Footnote text.',
  ].join('\n')

  const view = mountDom(h(MarkdownText, {
    text: md,
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
  }))
  try {
    const links = Array.from(view.host.querySelectorAll('a'))
    const hashLink = links.find(a => a.getAttribute('href') === '#sec')
    assert.ok(hashLink, 'renders #anchor link')
    assert.equal(hashLink.getAttribute('target'), null, '#anchor must not open in new tab')

    const footnoteLink = links.find(a => (a.getAttribute('href') ?? '').startsWith('#user-content-fn'))
    assert.ok(footnoteLink, 'renders GFM footnote anchor')
    assert.equal(footnoteLink.getAttribute('target'), null, 'GFM footnote must stay in-page')

    const mailLink = links.find(a => a.getAttribute('href') === 'mailto:hi@example.com')
    assert.ok(mailLink, 'renders mailto: link')
    assert.equal(mailLink.getAttribute('target'), null, 'mailto: must not have target=_blank')

    const webLink = links.find(a => a.getAttribute('href') === 'https://example.com/docs')
    assert.ok(webLink)
    assert.equal(webLink.getAttribute('target'), '_blank')
    assert.equal(webLink.getAttribute('rel'), 'noopener noreferrer')

    const codeUrlLink = view.host.querySelector('.dsb-code-url')
    assert.ok(codeUrlLink, 'linkifies inline code URL')
    assert.equal(codeUrlLink.tagName, 'A')
    assert.equal(codeUrlLink.getAttribute('href'), 'https://deepseek.com/api')
    assert.equal(codeUrlLink.getAttribute('target'), '_blank')

    const tableWrap = view.host.querySelector('.md-table-wrap')
    assert.ok(tableWrap, 'wraps table in .md-table-wrap')
    assert.equal(tableWrap.getAttribute('tabindex'), '0')
    assert.ok(tableWrap.querySelector('table'))

    const codeWrap = view.host.querySelector('.md-code')
    const wrapBtn = codeWrap?.querySelector('.md-wrap')
    assert.ok(wrapBtn, 'CodeBlock renders Word Wrap toggle button')
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')
    assert.equal(codeWrap.hasAttribute('data-wrap'), false)
    React.act(() => { clickEl(wrapBtn) })
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true')
    assert.equal(codeWrap.hasAttribute('data-wrap'), true)
  } finally {
    view.unmount()
  }

  // Non-file relative link is stripped when linkFiles is false.
  const relView = mountDom(h(MarkdownText, { text: '[broken](relative/page)' }))
  try {
    const a = relView.host.querySelector('a')
    assert.equal(a?.getAttribute('href') ?? '', '', 'non-file relative link does not produce broken loopback href')
  } finally {
    relView.unmount()
  }
})

// ---------------------------------------------------------------------------
// 6. ImageLightbox Copy + Save, Context Menu, & DeliverablesRow collapse-past-4

test('the desktop clipboard can fetch image blobs without allowing remote connections', () => {
  const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8')
  const sources = html.match(/\bconnect-src\s+([^;"]+)/)?.[1].trim().split(/\s+/)
  assert.deepEqual(new Set(sources), new Set(["'self'", 'blob:']))
})

test('ImageLightbox always enables Copy + Save, supports native and browser clipboard fallback, and right-click context menu', async () => {
  assert.equal(defaultImageFilename('data:image/jpeg;base64,AA==', 'Screenshot'), 'image.jpg')
  assert.equal(defaultImageFilename('https://x.test/a/chart.webp?v=1', ''), 'chart.webp')

  // Native Electron copyImage path.
  nativeCopyCalls.length = 0
  sandbox.window.dsBotApp = {
    copyImage: async (base64, mime) => { nativeCopyCalls.push({ base64, mime }); return { ok: true } },
  }
  const okNative = await copyImageSource('data:image/png;base64,iVBORw0KGgo=')
  assert.equal(okNative, true)
  assert.equal(nativeCopyCalls.length, 1)
  assert.equal(nativeCopyCalls[0].mime, 'image/png')

  // Browser fallback converting JPEG -> PNG via canvas + ClipboardItem.
  delete sandbox.window.dsBotApp
  clipboardWrites.length = 0
  sandbox.ClipboardItem = class ClipboardItem { constructor(map) { this.map = map } }
  sandbox.navigator.clipboard = { write: async items => { clipboardWrites.push(items) } }
  sandbox.createImageBitmap = async () => ({ width: 4, height: 4, close() {} })
  const origCreateEl = dom.document.createElement.bind(dom.document)
  dom.document.createElement = (tag) => {
    const el = origCreateEl(tag)
    if (String(tag).toLowerCase() === 'canvas') {
      el.getContext = () => ({ drawImage() {} })
      el.toBlob = (cb, mime) => cb(new Blob([new Uint8Array([1, 2, 3])], { type: mime }))
    }
    return el
  }
  try {
    const okFallback = await copyImageSource('data:image/jpeg;base64,/9j/4AAQ')
    assert.equal(okFallback, true)
    assert.equal(clipboardWrites.length, 1)
    assert.ok('image/png' in clipboardWrites[0][0].map, 'JPEG is converted to image/png for navigator.clipboard.write')
  } finally {
    dom.document.createElement = origCreateEl
    delete sandbox.createImageBitmap
  }

  // Lightbox renders Copy + Save even without explicit downloadName, and opens context menu on right-click.
  const view = mountDom(h(ImageLightbox, {
    open: true,
    src: 'data:image/png;base64,iVBORw0KGgo=',
    alt: 'Plot',
    onClose: () => {},
  }))
  try {
    const copyBtn = dom.document.body.querySelector('.dsb-lightbox-copy')
    const saveLink = dom.document.body.querySelector('.dsb-lightbox-save')
    assert.ok(copyBtn, 'ImageLightbox renders Copy Image button')
    assert.ok(saveLink, 'ImageLightbox always renders Save button with fallback filename')
    assert.equal(saveLink.getAttribute('download'), 'image.png')

    const img = dom.document.body.querySelector('.dsb-lightbox-img')
    React.act(() => {
      img.dispatchEvent(makeEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 90 }))
    })
    const menu = dom.document.body.querySelector('.dsb-img-menu')
    assert.ok(menu, 'right-click on image opens ImageContextMenu')
    assert.ok(menu.querySelector('[data-img-action="copy"]'))
    assert.ok(menu.querySelector('[data-img-action="save"]'))
  } finally {
    view.unmount()
  }
})

test('DeliverablesRow collapses past 4 items and exposes Reveal in Folder and Open External actions', async () => {
  const openCalls = []
  mockFetch = makeBotApiFetch((endpoint, body) => {
    if (endpoint === 'workspace-open') openCalls.push(body)
    return { ok: true }
  })
  const files = Array.from({ length: 6 }, (_, i) => ({ path: `out/file-${i + 1}.txt`, description: `File ${i + 1}` }))
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: 1005, type: 'deliverables/presented', data: { turn: 1, files } },
    ],
    writing: null,
  }
  const view = mountDom(h(SessionTranscript, {
    log,
    sessionId: 's1',
    roster: { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {} },
    actions: { openFile() {}, revealFolder() {}, notice() {} },
  }))
  try {
    assert.equal(view.host.querySelectorAll('.dsb-deliverable').length, 4, 'collapses past 4 deliverables by default')
    const toggle = view.host.querySelector('.dsb-deliverables-toggle')
    assert.ok(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    React.act(() => { clickEl(toggle) })
    assert.equal(view.host.querySelectorAll('.dsb-deliverable').length, 6, 'expands to all 6 deliverables')
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')

    const revealBtn = view.host.querySelector('[data-deliverable-action="reveal"]')
    const extBtn = view.host.querySelector('[data-deliverable-action="open-external"]')
    assert.ok(revealBtn && extBtn)
    React.act(() => { clickEl(revealBtn); clickEl(extBtn) })
    await flush(15)
    assert.ok(openCalls.some(c => c.action === 'reveal' && c.path === 'out/file-1.txt'))
    assert.ok(openCalls.some(c => c.action === 'open' && c.path === 'out/file-1.txt'))
  } finally {
    view.unmount()
  }
})

// ---------------------------------------------------------------------------
// 7. ChangesReview & ChangesCard (Split Diff, Highlighting, Wrap, Banners, Direct File Jump)

test('ChangesReview supports Split view, syntax highlighting, wrap toggle, status banners, and direct file jump from ChangesCard', async () => {
  await ensureLanguage('javascript')
  const paired = splitHunkRows({
    oldStart: 1, oldLines: 3, newStart: 1, newLines: 3,
    lines: [' const a = 1', '-const b = 2', '+const b = 3', ' export { a, b }'],
  })
  assert.equal(paired.length, 3)
  assert.equal(paired[1].left.kind, 'del')
  assert.equal(paired[1].right.kind, 'add')
  assert.equal(languageForDiffPath('src/index.ts'), 'typescript')
  assert.equal(resolveInitialFileIndex([{ index: 0, path: 'a.js' }, { index: 1, path: 'b.js' }], 1), 1)
  assert.equal(resolveInitialFileIndex([{ index: 0, path: 'a.js' }, { index: 1, path: 'b.js' }], undefined, 'b.js'), 1)
  assert.equal(capRenderedHunks([{ oldStart: 1, oldLines: 10, newStart: 1, newLines: 10, lines: Array(10).fill(' x') }], 4).truncated, true)

  // ChangesCard per-file click passes initialFileIndex & initialPath.
  const openedChanges = []
  const cardChanges = {
    sessionId: 's1', seq: 7, turn: 1, total: 2, added: 5, deleted: 1,
    files: [
      { index: 0, path: 'src/a.js', rawPath: 'src/a.js', added: 2, deleted: 1 },
      { index: 1, path: 'src/b.js', rawPath: 'src/b.js', added: 3, deleted: 0 },
    ],
  }
  const cardView = mountDom(h(ChangesCard, {
    changes: cardChanges,
    actions: { openChanges: value => openedChanges.push(value) },
  }))
  try {
    const fileBtns = cardView.host.querySelectorAll('.bt-changes-file-btn')
    assert.equal(fileBtns.length, 2)
    React.act(() => { clickEl(fileBtns[1]) })
    assert.equal(openedChanges.length, 1)
    assert.equal(openedChanges[0].initialFileIndex, 1)
    assert.equal(openedChanges[0].initialPath, 'src/b.js')
  } finally {
    cardView.unmount()
  }

  // ChangesReview opens directly on initialFileIndex=1, shows Created banner, switches to Split & Wrap, and highlights code.
  mockFetch = makeBotApiFetch((endpoint, body) => {
    if (endpoint !== 'workspace-changes') return {}
    if (body.index === undefined) {
      return {
        sessionId: 's1', seq: 7, turn: 1, total: 2, added: 5, deleted: 1,
        files: [
          { index: 0, path: 'src/a.js', display: 'src/a.js', added: 1, deleted: 1 },
          { index: 1, path: 'src/b.js', display: 'src/b.js', added: 2, deleted: 0 },
        ],
      }
    }
    if (body.index === 1) {
      return {
        kind: 'text',
        path: 'src/b.js',
        display: 'src/b.js',
        before: false,
        after: true,
        coarse: false,
        hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2, lines: ['+const x = 42', '+export default x'] }],
      }
    }
    return {
      kind: 'text',
      path: 'src/a.js',
      display: 'src/a.js',
      before: true,
      after: true,
      coarse: false,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-const a = 1', '+const a = 2'] }],
    }
  })

  const revView = mountDom(h(ChangesReview, {
    changes: { sessionId: 's1', seq: 7, initialFileIndex: 1, initialPath: 'src/b.js' },
    onOpenFile: () => {},
  }))
  try {
    await flush(30)
    const options = Array.from(revView.host.querySelectorAll('.dsb-chg-file'))
    assert.equal(options[1]?.getAttribute('aria-selected'), 'true', 'opens directly to initialFileIndex=1')
    assert.equal(revView.host.querySelector('[data-diff-status="created"]')?.textContent, 'Created file')
    assert.ok(revView.host.querySelector('.hljs'), 'applies highlight.js syntax tokens to diff lines')

    // Switch to Split view and toggle Wrap.
    const splitBtn = revView.host.querySelector('[data-diff-mode="split"]')
    const wrapBtn = revView.host.querySelector('.dsb-pv-wrap-btn')
    React.act(() => { clickEl(splitBtn); clickEl(wrapBtn) })
    assert.ok(revView.host.querySelector('.dsb-chg-split'), 'renders 2-column Split table')
    assert.equal(revView.host.querySelector('.dsb-chg-body')?.hasAttribute('data-wrap'), true)
  } finally {
    revView.unmount()
  }
})

// ---------------------------------------------------------------------------
// 8. Classic Turn Triggers & Context-Injection Rows

test('projects and renders Classic automated turn triggers, expandable schedule body, and context-injection rows', () => {
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'user/message', data: { turn: 1, source: { kind: 'goal' }, content: [{ type: 'text', text: 'Goal checkpoint reached' }] } },
      { seq: 2, time: 1001, type: 'user/message', data: { turn: 1, source: { kind: 'subagent-settled', stopReason: 'completed' }, content: [{ type: 'text', text: 'Worker finished' }] } },
      { seq: 3, time: 1002, type: 'user/message', data: { turn: 1, source: { kind: 'webhook', provider: 'github' }, content: [{ type: 'text', text: 'PR #12 merged' }] } },
      { seq: 4, time: 1003, type: 'user/message', data: { turn: 1, source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Run nightly lint check and summarize failures' }] } },
      { seq: 5, time: 1004, type: 'user/message', data: { turn: 1, source: { kind: 'agent-instructions', changes: [{ path: 'AGENTS.md' }] }, content: [{ type: 'text', text: 'Follow repo rules' }] } },
      { seq: 6, time: 1005, type: 'user/message', data: { turn: 1, source: { kind: 'retry' }, content: [] } },
    ],
    writing: null,
  }
  const rows = buildSessionRows(log, { sessionId: 'c1', classic: true })
  assert.deepEqual(
    plain(rows.filter(r => r.kind === 'turn-trigger').map(r => r.triggerKind)),
    ['goal', 'subagent', 'github', 'continue'],
  )
  assert.equal(rows.filter(r => r.kind === 'context').length, 1)

  const view = mountDom(h(SessionTranscript, {
    log,
    sessionId: 'c1',
    roster: { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {} },
    actions: {},
    classic: true,
  }))
  try {
    assert.ok(view.host.querySelector('[data-turn-trigger="goal"]'))
    assert.ok(view.host.querySelector('[data-turn-trigger="subagent"]'))
    assert.ok(view.host.querySelector('[data-turn-trigger="github"]'))
    const scheduleRow = view.host.querySelector('.dsb-schedule-trigger')
    assert.ok(scheduleRow, 'renders expandable schedule trigger')
    assert.ok(scheduleRow.querySelector('.dsb-trigger-body'))
    assert.ok(view.host.querySelector('[data-turn-trigger="continue"]'))
    const ctx = view.host.querySelector('.dsb-ctx-row')
    assert.ok(ctx, 'renders ContextInjectionRow in Classic mode')
    assert.equal(ctx.querySelector('.dsb-ctx-source')?.textContent, 'AGENTS.md')
  } finally {
    view.unmount()
  }
})

test('Bot mode renders schedule events as plain centered .bt-event lines and suppresses [SCHEDULE CHANGE] sync notices', () => {
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: 1001, type: 'user/message', data: { turn: 1, source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '[Handoff · part 2]' }] } },
      { seq: 3, time: 1002, type: 'user/message', data: { turn: 1, source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nUpdated nightly job' }] } },
      { seq: 4, time: 1003, type: 'turn/end', data: { turn: 1, reason: { kind: 'done' } } },
      { seq: 5, time: 2000, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, time: 2001, type: 'user/message', data: { turn: 2, source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Run nightly lint check' }] } },
      { seq: 7, time: 2002, type: 'turn/end', data: { turn: 2, reason: { kind: 'done' } } },
      { seq: 8, time: 3000, type: 'turn/start', data: { turn: 3 } },
      { seq: 9, time: 3001, type: 'user/message', data: { turn: 3, source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "Check build status"' }] } },
      { seq: 10, time: 3002, type: 'turn/end', data: { turn: 3, reason: { kind: 'done' } } },
    ],
    writing: null,
  }

  assert.equal(isBareHandoffTurn(log, 1), true, '[SCHEDULE CHANGE] notice must not override a bare handoff turn')

  const scheduleOverrideLog = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: 1001, type: 'user/message', data: { turn: 1, source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '[Handoff · part 2]' }] } },
      { seq: 3, time: 1002, type: 'user/message', data: { turn: 1, source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nreminder_prompt_json: "Check build"' }] } },
      { seq: 4, time: 1003, type: 'turn/end', data: { turn: 1, reason: { kind: 'done' } } },
      { seq: 5, time: 2000, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, time: 2001, type: 'user/message', data: { turn: 2, source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '[Handoff · part 3]' }] } },
      { seq: 7, time: 2002, type: 'user/message', data: { turn: 2, source: { kind: 'schedule' }, content: '[SCHEDULE CHANGE]\nString payload' } },
      { seq: 8, time: 2003, type: 'turn/end', data: { turn: 2, reason: { kind: 'done' } } },
      { seq: 9, time: 3000, type: 'turn/start', data: { turn: 3 } },
      { seq: 10, time: 3001, type: 'user/message', data: { turn: 3, source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '[Handoff · part 4]' }] } },
      { seq: 11, time: 3002, type: 'user/message', data: { turn: 3, source: { kind: 'schedule' }, content: { unexpected: true } } },
      { seq: 12, time: 3003, type: 'turn/end', data: { turn: 3, reason: { kind: 'done' } } },
    ],
    writing: null,
  }
  assert.equal(isBareHandoffTurn(scheduleOverrideLog, 1), false, 'genuine schedule reminder still overrides bare handoff')
  assert.equal(isBareHandoffTurn(scheduleOverrideLog, 2), true, 'string [SCHEDULE CHANGE] payload does not throw or override bare handoff')
  assert.equal(isBareHandoffTurn(scheduleOverrideLog, 3), false, 'non-array object content does not throw in bare handoff scan')
  assert.doesNotThrow(() => buildSessionRows(scheduleOverrideLog, { sessionId: 'b1' }))

  const rows = buildSessionRows(log, { sessionId: 'b1' })
  const scheduleRows = rows.filter(r => r.kind === 'event' && r.eventKind === 'schedule')
  assert.equal(scheduleRows.length, 2, '[SCHEDULE CHANGE] notice must not project into a transcript row')
  assert.equal(scheduleRows[0].text, '')
  assert.equal(scheduleRows[1].text, 'Check build status')

  const view = mountDom(h(SessionTranscript, {
    log,
    sessionId: 'b1',
    roster: { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {} },
    actions: {},
  }))
  try {
    assert.equal(view.host.querySelector('.dsb-schedule-trigger'), null, 'Bot mode must not render the boxed schedule trigger')
    assert.equal(view.host.querySelector('.dsb-trigger-row'), null, 'Bot mode must not render any trigger box')
    const events = Array.from(view.host.querySelectorAll('.bt-event')).map(el => el.textContent)
    assert.deepEqual(events, ['Routine started', 'Scheduled task: Check build status'])
  } finally {
    view.unmount()
  }
})

// ---------------------------------------------------------------------------
// 9. Scroll Restoration & Classic Feedback Polish

test('ClassicFeedbackDialog shows conversation-log hint, confirmation badge renders, and ClassicFeedbackActions only renders on turn final assistant message', async () => {
  mockFetch = makeBotApiFetch((endpoint) => {
    if (endpoint === 'engine-feedback-list') return { available: true, items: [] }
    if (endpoint === 'engine-feedback-put') return { ok: true, item: { messageId: 'm2', rating: 'positive', version: 1 } }
    return {}
  })
  const log = {
    header: { cwd: '/repo' },
    events: [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: 1001, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'm1', content: [{ type: 'text', text: 'Intermediate step text' }] } } },
      { seq: 3, time: 1002, type: 'assistant/message', data: { turn: 1, step: 2, message: { id: 'm2', content: [{ type: 'text', text: 'Final answer' }] } } },
      { seq: 4, time: 1003, type: 'turn/end', data: { turn: 1, reason: { kind: 'done' } } },
    ],
    writing: null,
  }
  const view = mountDom(h(SessionTranscript, {
    log,
    sessionId: 'classic-1',
    roster: { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {} },
    actions: {},
    classic: true,
  }))
  try {
    await flush(30)
    // Only the final assistant message (m2) should get thumbs-up/down buttons (2 buttons total, not 4).
    const fbBtns = view.host.querySelectorAll('.dsb-fb-btn')
    assert.equal(fbBtns.length, 2, 'ClassicFeedbackActions renders only on turn final assistant message')

    // Click thumbs-up -> dialog opens with conversation-log inclusion hint.
    React.act(() => { clickEl(fbBtns[0]) })
    const hint = dom.document.body.querySelector('.dsb-fb-hint')
    assert.ok(hint, 'ClassicFeedbackDialog shows conversation-log inclusion hint')
    assert.match(hint.textContent, /conversation log/i)

    // Submit -> shows confirmation status text.
    const form = dom.document.body.querySelector('.dsb-fb-dialog')
    await React.act(async () => {
      form.dispatchEvent(makeEvent('submit', { bubbles: true, cancelable: true }))
      await flush(20)
    })
    const confirmed = view.host.querySelector('.dsb-fb-confirmed')
    assert.ok(confirmed, 'shows brief confirmation feedback after submission')
  } finally {
    view.unmount()
  }

  // Standalone actions confirmed badge check.
  const actView = mountDom(h(ClassicFeedbackActions, { messageId: 'm2', confirmed: true }))
  try {
    assert.equal(actView.host.querySelector('.dsb-fb-confirmed')?.textContent, 'Feedback submitted')
  } finally {
    actView.unmount()
  }
})

test('Transcript caches per-session scroll position and restores it when switching back', async () => {
  clearScrollPositionCache()
  const scrollerRef = { current: null }
  const roster = { bots: [], byId: {}, rooms: [{ id: 'r1', name: 'Room 1', members: [] }, { id: 'r2', name: 'Room 2', members: [] }], roomsById: { r1: { id: 'r1', name: 'Room 1', members: [] }, r2: { id: 'r2', name: 'Room 2', members: [] } }, prefs: {} }
  const hooks = {
    useRoster: sel => sel(roster),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSessionStatus: sel => sel(new Map()),
    useUi: sel => sel({}),
  }
  mockFetch = makeBotApiFetch((endpoint) => {
    if (endpoint === 'room-chat') return { items: [], cursor: null, tip: null }
    return {}
  })
  const makeProps = (roomId) => ({
    sessionId: roomId,
    activeSessionId: roomId,
    viewedSessionId: roomId,
    room: roster.roomsById[roomId],
    isRoom: true,
    isAgent: false,
    isClassic: false,
    name: roomId,
    readOnly: false,
    pending: [],
    transcriptPending: [],
    scrollerRef,
    actions: { finishMessageJump() {} },
    hooks,
  })
  const view = mountDom(h(Transcript, makeProps('r1')))
  try {
    await flush(20)
    const node = scrollerRef.current
    assert.ok(node)
    Object.defineProperty(node, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(node, 'clientHeight', { value: 500, configurable: true })
    Object.defineProperty(node, 'clientWidth', { value: 800, configurable: true })
    // Start at the tail (1500), then scroll up to 420.
    node.scrollTop = 1500
    React.act(() => {
      node.dispatchEvent(makeEvent('scroll', { bubbles: false }))
    })
    node.scrollTop = 420
    React.act(() => {
      node.dispatchEvent(makeEvent('scroll', { bubbles: false }))
    })
    const saved = getCachedScrollPosition('r1')
    assert.ok(saved, 'caches scroll position for r1')
    assert.equal(saved.atBottom, false)
    assert.equal(saved.scrollTop, 420)

    // Switch to r2 (no cached position -> follows bottom).
    view.rerender(h(Transcript, makeProps('r2')))
    await flush(20)
    assert.equal(node.getAttribute('data-bt-following-tail'), 'true')

    // Switch back to r1 -> restores scrollTop=420 and atBottom=false.
    view.rerender(h(Transcript, makeProps('r1')))
    await flush(20)
    assert.equal(node.getAttribute('data-bt-following-tail'), 'false')
    assert.equal(node.scrollTop, 420)
  } finally {
    view.unmount()
    clearScrollPositionCache()
  }
})

test('Transcript does not let viewingSubagent scroll or unmount pollute parent scrollPositionCache', async () => {
  clearScrollPositionCache()
  const scrollerRef = { current: null }
  const roster = { bots: [], byId: {}, rooms: [{ id: 'p1', name: 'Parent', members: [] }, { id: 'p2', name: 'Other', members: [] }], roomsById: { p1: { id: 'p1', name: 'Parent', members: [] }, p2: { id: 'p2', name: 'Other', members: [] } }, prefs: {} }
  const hooks = {
    useRoster: sel => sel(roster),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSessionStatus: sel => sel(new Map()),
    useUi: sel => sel({}),
  }
  mockFetch = makeBotApiFetch((endpoint) => {
    if (endpoint === 'room-chat') return { items: [], cursor: null, tip: null }
    return {}
  })
  const makeProps = (id, viewingSubagent = null) => ({
    sessionId: id,
    activeSessionId: id,
    viewedSessionId: viewingSubagent ? viewingSubagent.childSessionId : id,
    viewingSubagent,
    subagentStack: viewingSubagent ? [viewingSubagent] : [],
    room: roster.roomsById[id],
    isRoom: true,
    isAgent: false,
    isClassic: false,
    name: id,
    readOnly: false,
    pending: [],
    transcriptPending: [],
    scrollerRef,
    actions: { finishMessageJump() {} },
    hooks,
  })
  const view = mountDom(h(Transcript, makeProps('p1')))
  try {
    await flush(20)
    const node = scrollerRef.current
    Object.defineProperty(node, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(node, 'clientHeight', { value: 500, configurable: true })
    Object.defineProperty(node, 'clientWidth', { value: 800, configurable: true })
    node.scrollTop = 1500
    React.act(() => {
      node.dispatchEvent(makeEvent('scroll', { bubbles: false }))
    })
    node.scrollTop = 360
    React.act(() => {
      node.dispatchEvent(makeEvent('scroll', { bubbles: false }))
    })
    assert.equal(getCachedScrollPosition('p1')?.scrollTop, 360)

    // Simulate Chat.openSubagent calling resetFollow({ preserveCache: true }) before prop update.
    const transcriptRef = { current: null }
    view.rerender(h(Transcript, { ...makeProps('p1', null), transcriptRef }))
    await flush(5)
    transcriptRef.current.resetFollow({ preserveCache: true })
    assert.equal(getCachedScrollPosition('p1')?.scrollTop, 360, 'resetFollow({ preserveCache: true }) must keep parent cache')

    // Enter subagent view, scroll to a different offset, click Back-to-bottom, then switch directly to p2 (clearing subagent).
    view.rerender(h(Transcript, { ...makeProps('p1', { parentSessionId: 'p1', childSessionId: 'sub-1', mode: 'read-only' }), transcriptRef }))
    await flush(10)
    node.scrollTop = 1234
    React.act(() => {
      node.dispatchEvent(makeEvent('scroll', { bubbles: false }))
    })
    assert.equal(getCachedScrollPosition('p1')?.scrollTop, 360, 'subagent onScroll must not overwrite parent cache')
    const toBottomBtn = view.host.querySelector('[data-bt-to-bottom]')
    assert.ok(toBottomBtn, 'subagent shows Back to bottom when scrolled up')
    React.act(() => {
      toBottomBtn.dispatchEvent(makeEvent('click', { bubbles: true }))
    })
    assert.equal(getCachedScrollPosition('p1')?.scrollTop, 360, 'subagent scrollToBottom must not overwrite parent cache')

    view.rerender(h(Transcript, { ...makeProps('p2', null), transcriptRef }))
    await flush(10)
    assert.equal(getCachedScrollPosition('p1')?.scrollTop, 360, 'leaving subagent directly to another chat must not overwrite parent cache')
  } finally {
    view.unmount()
    clearScrollPositionCache()
  }
})

test('Transcript restores preserved parent scroll position when returning from viewingSubagent', async () => {
  clearScrollPositionCache()
  const scrollerRef = { current: null }
  const transcriptRef = { current: null }
  const roster = { bots: [], byId: {}, rooms: [{ id: 'p1', name: 'Parent', members: [] }], roomsById: { p1: { id: 'p1', name: 'Parent', members: [] } }, prefs: {} }
  const hooks = {
    useRoster: sel => sel(roster),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSessionStatus: sel => sel(new Map()),
    useUi: sel => sel({}),
  }
  mockFetch = makeBotApiFetch((endpoint) => {
    if (endpoint === 'room-chat') return { items: [], cursor: null, tip: null }
    return {}
  })
  const makeProps = (viewingSubagent = null) => ({
    sessionId: 'p1',
    activeSessionId: 'p1',
    viewedSessionId: viewingSubagent ? viewingSubagent.childSessionId : 'p1',
    viewingSubagent,
    subagentStack: viewingSubagent ? [viewingSubagent] : [],
    room: roster.roomsById.p1,
    isRoom: true,
    isAgent: false,
    isClassic: false,
    name: 'p1',
    readOnly: false,
    pending: [],
    transcriptPending: [],
    scrollerRef,
    transcriptRef,
    actions: { finishMessageJump() {} },
    hooks,
  })
  const view = mountDom(h(Transcript, makeProps(null)))
  try {
    await flush(20)
    const node = scrollerRef.current
    Object.defineProperty(node, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(node, 'clientHeight', { value: 500, configurable: true })
    Object.defineProperty(node, 'clientWidth', { value: 800, configurable: true })
    node.scrollTop = 1500
    React.act(() => { node.dispatchEvent(makeEvent('scroll', { bubbles: false })) })
    node.scrollTop = 360
    React.act(() => { node.dispatchEvent(makeEvent('scroll', { bubbles: false })) })
    assert.equal(getCachedScrollPosition('p1')?.scrollTop, 360)

    // Open subagent (mirrors Chat.openSubagent).
    transcriptRef.current.resetFollow({ preserveCache: true })
    view.rerender(h(Transcript, makeProps({ parentSessionId: 'p1', childSessionId: 'sub-1', mode: 'read-only' })))
    await flush(15)
    node.scrollTop = 1234
    React.act(() => { node.dispatchEvent(makeEvent('scroll', { bubbles: false })) })

    // Return to parent (mirrors Chat.popSubagent): activeSessionId stays 'p1'.
    transcriptRef.current.resetFollow({ preserveCache: true })
    view.rerender(h(Transcript, makeProps(null)))
    await flush(20)
    assert.equal(node.getAttribute('data-bt-following-tail'), 'false', 'returning from subagent must restore non-following state')
    assert.equal(node.scrollTop, 360, 'returning from subagent must reapply parent scrollTop=360')
  } finally {
    view.unmount()
    clearScrollPositionCache()
  }
})

test('Unkeyed Transcript preserves outgoing session snapshot when incoming session DOM is empty', async () => {
  clearScrollPositionCache()
  const scrollerRef = { current: null }
  const roster = {
    bots: [],
    byId: {},
    rooms: [{ id: 'u1', name: 'Room 1', members: [] }, { id: 'u2', name: 'Room 2', members: [] }],
    roomsById: { u1: { id: 'u1', name: 'Room 1', members: [] }, u2: { id: 'u2', name: 'Room 2', members: [] } },
    prefs: {},
  }
  const hooks = {
    useRoster: sel => sel(roster),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSessionStatus: sel => sel(new Map()),
    useUi: sel => sel({}),
  }
  mockFetch = makeBotApiFetch((endpoint, payload) => {
    if (endpoint === 'room-chat') {
      if (payload?.roomId === 'u1') {
        return {
          items: [{ kind: 'user', sessionId: 'u1', seq: 1, turn: 1, text: 'hello', time: 1000 }],
          cursor: null,
          tip: null,
        }
      }
      return { items: [], cursor: null, tip: null }
    }
    return {}
  })
  const makeProps = id => ({
    sessionId: id,
    activeSessionId: id,
    viewedSessionId: id,
    room: roster.roomsById[id],
    isRoom: true,
    isAgent: false,
    isClassic: false,
    name: id,
    readOnly: false,
    pending: [],
    transcriptPending: [],
    scrollerRef,
    actions: { finishMessageJump() {} },
    hooks,
  })
  const view = mountDom(h(Transcript, makeProps('u1')))
  try {
    await flush(20)
    const node = scrollerRef.current
    Object.defineProperty(node, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(node, 'clientHeight', { value: 500, configurable: true })
    Object.defineProperty(node, 'clientWidth', { value: 800, configurable: true })
    node.scrollTop = 1500
    React.act(() => { node.dispatchEvent(makeEvent('scroll', { bubbles: false })) })
    node.scrollTop = 420
    React.act(() => { node.dispatchEvent(makeEvent('scroll', { bubbles: false })) })
    assert.equal(getCachedScrollPosition('u1')?.scrollTop, 420)

    // Simulate post-mutation browser clamp to scrollTop=0 right as unkeyed Transcript switches to empty u2.
    node.scrollTop = 0
    view.rerender(h(Transcript, makeProps('u2')))
    await flush(20)
    const saved = getCachedScrollPosition('u1')
    assert.equal(saved?.atBottom, false, 'outgoing session must remain non-following')
    assert.equal(saved?.scrollTop, 420, 'unkeyed transition into empty session must not clobber outgoing scrollTop with 0')
  } finally {
    view.unmount()
    clearScrollPositionCache()
  }
})

test('Transcript unmount cleanup preserves snapshot when hidden seat reveals at scrollTop=0 before ResizeObserver', async () => {
  clearScrollPositionCache()
  const scrollerRef = { current: null }
  const roster = {
    bots: [],
    byId: {},
    rooms: [{ id: 'h1', name: 'Room 1', members: [] }],
    roomsById: { h1: { id: 'h1', name: 'Room 1', members: [] } },
    prefs: {},
  }
  const hooks = {
    useRoster: sel => sel(roster),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSessionStatus: sel => sel(new Map()),
    useUi: sel => sel({}),
  }
  mockFetch = makeBotApiFetch((endpoint) => {
    if (endpoint === 'room-chat') return { items: [], cursor: null, tip: null }
    return {}
  })
  const view = mountDom(h(Transcript, {
    sessionId: 'h1',
    activeSessionId: 'h1',
    viewedSessionId: 'h1',
    room: roster.roomsById.h1,
    isRoom: true,
    isAgent: false,
    isClassic: false,
    name: 'h1',
    readOnly: false,
    pending: [],
    transcriptPending: [],
    scrollerRef,
    actions: { finishMessageJump() {} },
    hooks,
  }))
  try {
    await flush(20)
    const node = scrollerRef.current
    Object.defineProperty(node, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(node, 'clientHeight', { value: 500, configurable: true })
    Object.defineProperty(node, 'clientWidth', { value: 800, configurable: true })
    node.scrollTop = 1500
    React.act(() => { node.dispatchEvent(makeEvent('scroll', { bubbles: false })) })
    node.scrollTop = 480
    React.act(() => { node.dispatchEvent(makeEvent('scroll', { bubbles: false })) })
    assert.equal(getCachedScrollPosition('h1')?.scrollTop, 480)

    // Hide seat so onScroll records wasHiddenRef=true, then unhide at scrollTop=0 and unmount immediately before ResizeObserver runs.
    Object.defineProperty(node, 'clientHeight', { value: 0, configurable: true })
    Object.defineProperty(node, 'clientWidth', { value: 0, configurable: true })
    node.scrollTop = 0
    React.act(() => { node.dispatchEvent(makeEvent('scroll', { bubbles: false })) })
    Object.defineProperty(node, 'clientHeight', { value: 500, configurable: true })
    Object.defineProperty(node, 'clientWidth', { value: 800, configurable: true })
  } finally {
    view.unmount()
  }
  const saved = getCachedScrollPosition('h1')
  assert.equal(saved?.atBottom, false, 'must keep non-following state across reveal+unmount race')
  assert.equal(saved?.scrollTop, 480, 'unmount cleanup before ResizeObserver must not overwrite scrollTop=480 with 0')
  clearScrollPositionCache()
})

test('In-place activeSessionId transition after follow breaks without non-bottom snapshot never stores null', async () => {
  clearScrollPositionCache()
  const scrollerRef = { current: null }
  const roster = {
    bots: [],
    byId: {},
    rooms: [{ id: 'n1', name: 'Room 1', members: [] }, { id: 'n2', name: 'Room 2', members: [] }],
    roomsById: { n1: { id: 'n1', name: 'Room 1', members: [] }, n2: { id: 'n2', name: 'Room 2', members: [] } },
    prefs: {},
  }
  const hooks = {
    useRoster: sel => sel(roster),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSessionStatus: sel => sel(new Map()),
    useUi: sel => sel({}),
  }
  mockFetch = makeBotApiFetch((endpoint) => {
    if (endpoint === 'room-chat') return { items: [], cursor: null, tip: null }
    return {}
  })
  const makeProps = id => ({
    sessionId: id,
    activeSessionId: id,
    viewedSessionId: id,
    room: roster.roomsById[id],
    isRoom: true,
    isAgent: false,
    isClassic: false,
    name: id,
    readOnly: false,
    pending: [],
    transcriptPending: [],
    scrollerRef,
    actions: { finishMessageJump() {} },
    hooks,
  })
  const view = mountDom(h(Transcript, makeProps('n1')))
  try {
    await flush(20)
    const node = scrollerRef.current
    Object.defineProperty(node, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(node, 'clientHeight', { value: 500, configurable: true })
    Object.defineProperty(node, 'clientWidth', { value: 800, configurable: true })
    // Break follow via wheel-up without firing onScroll, then simulate real browser layout clamping
    // (incoming shorter session collapses scrollTop to 0 during commit, before outgoing cleanup runs).
    node.scrollTop = 900
    React.act(() => { node.dispatchEvent(makeEvent('wheel', { bubbles: true, deltaY: -120 })) })
    let clampedForN2 = false
    const origUseRoster = hooks.useRoster
    hooks.useRoster = (sel) => {
      if (clampedForN2) node.scrollTop = 0
      return origUseRoster(sel)
    }
    clampedForN2 = true
    view.rerender(h(Transcript, makeProps('n2')))
    hooks.useRoster = origUseRoster
    await flush(20)
    const saved = getCachedScrollPosition('n1')
    assert.ok(saved !== null && typeof saved === 'object', `cache entry must never be null, got ${JSON.stringify(saved)}`)
    assert.equal(saved.atBottom, false)
    assert.equal(saved.scrollTop, 900)
  } finally {
    view.unmount()
    clearScrollPositionCache()
  }
})
