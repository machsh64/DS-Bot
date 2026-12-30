import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'
import { mountSelectionRange, selectionEdges, selectionForEdge, selectionStyles } from './text-selection-fixtures.mjs'

const nodeRequire = createRequire(import.meta.url)
const React = nodeRequire('react')
const ReactDOM = nodeRequire('react-dom')
const ReactDOMClient = nodeRequire('react-dom/client')
const reactJsxRuntime = nodeRequire('react/jsx-runtime')

const entryCode = `
  export { UserMessageText, splitUserMessageBlocks, copyableUserText } from './ui/src/user-text.js'
  export { Composer } from './ui/src/composer-area.js'
  export { TextSelectionOverlay } from './ui/src/chat.js'
  export { ChatRows } from '../ds-bot/src/client/cells.js'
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
  write: false,
  logLevel: 'silent',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [{
    name: 'quote-test-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({
        path: fileURLToPath(new URL('../ui/src/primitives.js', import.meta.url)),
      }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: 'assistant-stream.js', namespace: 'qt-stream' }))
      bundler.onLoad({ filter: /.*/, namespace: 'qt-stream' }, () => ({
        contents: 'export const assembleAssistantStream = () => null; export const createAssistantStreamAccumulator = () => ({ apply() {}, snapshot: () => null })',
        loader: 'js',
      }))
    },
  }],
})

const copiedValues = []
const dom = installMiniDom()
const { document, window } = dom

const storageMap = new Map()
window.localStorage = {
  getItem: k => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
  setItem: (k, v) => { storageMap.set(String(k), String(v)) },
  removeItem: k => { storageMap.delete(String(k)) },
  clear: () => { storageMap.clear() },
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
window.requestAnimationFrame = cb => { cb(); return 1 }
window.cancelAnimationFrame = () => {}
window.innerWidth = 1280
window.innerHeight = 800
const nav = {
  platform: 'MacIntel',
  userAgent: 'Macintosh',
  clipboard: {
    writeText: async text => { copiedValues.push(text) },
  },
}
try { Object.defineProperty(window, 'navigator', { value: nav, configurable: true }) } catch {}

const sandbox = {
  module: { exports: {} },
  exports: {},
  require: (id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return reactJsxRuntime
    if (id === 'react-dom') return ReactDOM
    if (id === 'react-dom/client') return ReactDOMClient
    throw new Error(`unexpected require: ${id}`)
  },
  console,
  window,
  document,
  navigator: nav,
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: window.requestAnimationFrame,
  cancelAnimationFrame: window.cancelAnimationFrame,
  URL,
  Blob,
  File: globalThis.File,
  localStorage: window.localStorage,
}
sandbox.globalThis = sandbox
sandbox.self = sandbox
sandbox.module.exports = sandbox.exports
runInNewContext(outputFiles[0].text, sandbox)

const { UserMessageText, splitUserMessageBlocks, copyableUserText, Composer, TextSelectionOverlay, ChatRows } = sandbox.module.exports

function createFreshBundleExports() {
  const fresh = { ...sandbox, module: { exports: {} }, exports: {} }
  fresh.globalThis = fresh
  fresh.self = fresh
  fresh.module.exports = fresh.exports
  runInNewContext(outputFiles[0].text, fresh)
  return fresh.module.exports
}

const plain = v => JSON.parse(JSON.stringify(v))
const reactProps = (el) => {
  const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))
  return key ? el[key] : {}
}
const clickEl = el => {
  assert.ok(el, 'expected element to click')
  reactProps(el).onClick?.({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el })
}
const makeEvent = (type, patch = {}) => {
  const ev = new window.Event(type, { bubbles: true, cancelable: true })
  Object.assign(ev, patch)
  return ev
}

function mountDom(element) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  React.act(() => { root.render(element) })
  return {
    host,
    rerender(next) { React.act(() => { root.render(next) }) },
    unmount() { React.act(() => { root.unmount() }); host.remove() },
  }
}

test('splitUserMessageBlocks and UserMessageText render quote blocks cleanly while preserving secrets, mentions, files, and clamp toggle', async () => {
  const normal = splitUserMessageBlocks('Normal message without quotes')
  assert.equal(normal.length, 1)
  assert.equal(normal[0].kind, 'body')

  const sk = `sk-${'a1b2c3d4e5f6g7h8i9j0k1l2'}`
  const multi = [
    '> 日系大眼高光',
    '> 改成扁平色块、简单五官、纸感颗粒',
    '',
    '感觉不太好，去掉高光',
    '',
    `> Line 1 with @Chief and @README.md:12 and ${sk}`,
    '> Line 2',
    '> Line 3',
    '> Line 4 makes it clamp',
    '',
    '这段也改一下',
  ].join('\n')

  const blocks = splitUserMessageBlocks(multi)
  assert.deepEqual(plain(blocks.map(b => b.kind)), ['quote', 'body', 'quote', 'body'])
  assert.deepEqual(plain(blocks[0].lines.map(l => l.text)), ['日系大眼高光', '改成扁平色块、简单五官、纸感颗粒'])
  assert.equal(blocks[1].text, '感觉不太好，去掉高光')

  // Fenced code blocks containing leading `>` operators stay intact as body text.
  const fenced = '```js\n> not a quote\nif (a\n> b) {}\n```\n\n> 真正的引用\n\n正文'
  const fencedBlocks = splitUserMessageBlocks(fenced)
  assert.equal(fencedBlocks.length, 3)
  assert.equal(fencedBlocks[0].kind, 'body')
  assert.ok(fencedBlocks[0].text.includes('> not a quote'))
  assert.equal(fencedBlocks[1].kind, 'quote')
  assert.deepEqual(plain(fencedBlocks[1].lines.map(l => l.text)), ['真正的引用'])
  assert.equal(fencedBlocks[2].kind, 'body')
  assert.equal(fencedBlocks[2].text, '正文')

  const openedBots = []
  const openedFiles = []
  const toggled = []
  const view = mountDom(React.createElement(UserMessageText, {
    text: multi,
    fullText: multi,
    bots: [{ id: 'b1', name: 'Chief' }],
    onOpenBot: id => openedBots.push(id),
    onOpenFile: target => openedFiles.push(target),
    onToggleSecret: key => toggled.push(key),
  }))
  try {
    const quotes = Array.from(view.host.querySelectorAll('.dsb-uquote'))
    assert.equal(quotes.length, 2, 'renders two distinct structured quote blocks')
    assert.equal(view.host.textContent.includes('> 日系大眼高光'), false, 'raw Markdown > prefix is hidden from rendered bubble')
    assert.equal(view.host.textContent.includes(sk), false, 'credential inside quote stays masked by default')
    assert.equal(copyableUserText(multi, new Set()).includes(sk), false, 'copy keeps unrevealed credential masked')

    // Second quote has 4 lines and starts clamped with an Expand toggle.
    assert.equal(quotes[0].hasAttribute('data-clamped'), false)
    assert.equal(quotes[1].hasAttribute('data-clamped'), true)
    const toggleBtn = quotes[1].querySelector('.dsb-uquote-toggle')
    assert.ok(toggleBtn, 'long quote exposes expand toggle')
    await React.act(async () => { clickEl(toggleBtn) })
    assert.equal(quotes[1].hasAttribute('data-clamped'), false, 'clicking toggle expands quote')

    // Bot mention, file chip, and secret toggle still work inside quotes.
    const mentionBtn = quotes[1].querySelector('.bt-umention')
    const fileBtn = quotes[1].querySelector('.dsb-file-ref')
    const secretToggle = quotes[1].querySelector('.dsb-secret-toggle')
    assert.ok(mentionBtn)
    assert.ok(fileBtn)
    assert.ok(secretToggle)
    await React.act(async () => {
      clickEl(mentionBtn)
      clickEl(fileBtn)
      clickEl(secretToggle)
    })
    assert.deepEqual(plain(openedBots), ['b1'])
    assert.deepEqual(plain(openedFiles), [{ path: 'README.md', line: 12 }])
    assert.equal(toggled.length, 1)
  } finally {
    view.unmount()
  }
})

test('Composer stages AGY-style quote/annotation chips without dumping raw > into textarea, supports edit/remove/send/restore', async () => {
  const sent = []
  let failNext = false
  const insertQuoteRef = { current: undefined }
  const roster = {
    ready: true,
    bots: [{ id: 'bot-1', name: 'Kai', parts: ['s1'] }],
    byId: { 'bot-1': { id: 'bot-1', name: 'Kai', parts: ['s1'] }, s1: { id: 'bot-1', name: 'Kai', parts: ['s1'] } },
    roomsById: {},
    agentOf: {},
    prefs: {},
  }
  const useRoster = sel => sel(roster)
  const useUi = sel => sel({ menu: null, voice: null })
  const useWork = sel => sel({ bots: {}, approvals: [] })
  const useSessions = sel => sel({ ids: [], byId: {} })
  const useSessionQueues = sel => sel({})
  const actions = {
    speech: () => undefined,
    openVoice() {},
    clearQuote() {},
    canReferenceChat: () => false,
  }

  const view = mountDom(React.createElement(Composer, {
    sessionId: 's1',
    placeholder: 'Message Kai',
    disabled: false,
    running: false,
    onSend: async (text) => {
      if (failNext) { failNext = false; throw new Error('network down') }
      sent.push(text)
    },
    insertQuoteRef,
    actions,
    useUi,
    useRoster,
    useWork,
    useSessions,
    useSessionQueues,
  }))
  try {
    assert.equal(typeof insertQuoteRef.current, 'function')
    const textarea = view.host.querySelector('textarea')
    assert.ok(textarea)

    // 1. Quick Quote stages a compact AGY-style chip and keeps textarea clean.
    await React.act(async () => {
      assert.equal(insertQuoteRef.current('日系大眼高光\n改成扁平色块'), true)
    })
    assert.equal(textarea.value, '', 'textarea stays clean without raw > prefixes')
    assert.equal(view.host.querySelectorAll('.dsb-quote-chip').length, 1)
    assert.equal(view.host.querySelector('.dsb-quote-mark')?.textContent, '“')

    // 2. Annotate stages a structured row with pill + editable note.
    await React.act(async () => {
      assert.equal(insertQuoteRef.current('纸飞机只放在远处当彩蛋', '稍微放大一点'), true)
    })
    const rows = view.host.querySelectorAll('.dsb-quote-row')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].querySelector('.dsb-quote-note')?.textContent, '稍微放大一点')

    // 3. Remove first chip via remove button.
    const firstChip = view.host.querySelector('.dsb-quote-chip')
    const firstRemove = firstChip?.querySelector('.dsb-quote-x')
    await React.act(async () => { clickEl(firstRemove) })
    assert.equal(view.host.querySelectorAll('.dsb-quote-chip').length, 0)
    assert.equal(view.host.querySelectorAll('.dsb-quote-row').length, 1)

    // 4. Send failure restores staged quote row so nothing is lost.
    failNext = true
    const sendBtn = view.host.querySelector('.dsb-send')
    assert.equal(sendBtn.disabled, false, 'staged quote enables send button even with empty textarea')
    await React.act(async () => { clickEl(sendBtn) })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(sent.length, 0)
    assert.equal(view.host.querySelectorAll('.dsb-quote-row').length, 1, 'failed send restores staged quote row')

    // 5. Successful send serializes clean Markdown quote + unquoted annotation and clears rail.
    await React.act(async () => { clickEl(view.host.querySelector('.dsb-send')) })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(plain(sent), ['> 纸飞机只放在远处当彩蛋\n\n稍微放大一点'])
    assert.equal(view.host.querySelectorAll('.dsb-quote-row').length, 0)
  } finally {
    view.unmount()
  }
})

const replyBody = [
  `A long explanation ${'with more details '.repeat(16)}`.trimEnd(),
  '',
  '```js',
  '  if (a > b) send(a)',
  '```',
  'End of the message.',
].join('\n')

for (const inGroup of [false, true]) {
  test(`hover Reply stages and sends the same quotes as selection in ${inGroup ? 'a rolled group' : 'a private chat'}`, async () => {
    window.localStorage.clear()
    const sessionId = inGroup ? 'room-reply-part2' : 'writer-reply-part2'
    const bot = { id: 'writer-reply', name: 'Writer', color: 'gray', parts: ['writer-reply', sessionId] }
    const room = inGroup ? { id: 'room-reply', sessionId, name: 'Review room', parts: ['room-reply', sessionId] } : undefined
    const roster = {
      byId: inGroup ? { [bot.id]: bot } : { [sessionId]: bot },
      bots: [bot],
      roomsById: room ? { [sessionId]: room } : {},
      prefs: {},
    }
    const items = [
      { kind: inGroup ? 'post' : 'bot', botId: bot.id, text: replyBody, texts: [replyBody], sessionId: room?.id ?? bot.id, seq: 7 },
      { kind: 'post', botId: bot.id, text: '', files: [{ path: 'report.txt' }], seq: 8 },
      { kind: 'post', botId: bot.id, text: ' \n ', seq: 9 },
    ]
    const insertQuoteRef = { current: undefined }
    const sent = []
    const sentTo = []
    function Conversation() {
      const [quote, setQuote] = React.useState(null)
      const token = React.useRef(0)
      const useUi = pick => pick({ quote, reactions: {} })
      const useRoster = pick => pick(roster)
      const actions = {
        speech: () => undefined,
        canReferenceChat: () => false,
        quote: (target, text) => {
          sentTo.push([target, text])
          setQuote({ sessionId: target, text, token: ++token.current })
        },
        clearQuote: value => setQuote(current => current?.token === value ? null : current),
      }
      return React.createElement(React.Fragment, null,
        React.createElement(ChatRows, { items, sessionId, roster, actions, useUi }),
        React.createElement(Composer, { sessionId, insertQuoteRef, actions, useUi, useRoster, onSend: async text => { sent.push(text) } }))
    }

    const makeView = () => mountDom(React.createElement(Conversation))
    let view = makeView()
    try {
      const textarea = view.host.querySelector('textarea')
      const carets = []
      textarea.setSelectionRange = (start, end) => { carets.push([start, end]) }
      const replyButtons = view.host.querySelectorAll('[aria-label="Reply"]')
      assert.equal(replyButtons.length, 1, 'attachment-only and whitespace-only rows do not offer Reply')
      const reply = replyButtons[0]
      reply.focus()
      await React.act(async () => clickEl(reply))
      assert.equal(textarea.value, '', 'Reply never writes markdown into the input')
      assert.ok(view.host.querySelector('.dsb-quote-rail'))
      assert.equal(view.host.querySelectorAll('.dsb-quote-chip').length, 1)
      assert.equal(document.activeElement, textarea)
      assert.deepEqual(carets.at(-1), [0, 0])

      const body = 'Keep this draft'
      await React.act(async () => reactProps(textarea).onChange({ target: { value: body, selectionStart: 2 } }))
      reply.focus()
      await React.act(async () => clickEl(reply))
      assert.equal(textarea.value, body)
      assert.equal(document.activeElement, textarea)
      assert.deepEqual(carets.at(-1), [body.length, body.length])
      assert.equal(view.host.querySelectorAll('.dsb-quote-chip').length, 2, 'each click appends a removable quote')
      assert.deepEqual(sentTo, [[sessionId, replyBody], [sessionId, replyBody]])

      view.unmount()
      view = makeView()
      assert.equal(view.host.querySelector('textarea').value, body)
      assert.equal(view.host.querySelectorAll('.dsb-quote-chip').length, 2, 'both quotes survive a remount')
      await React.act(async () => clickEl(view.host.querySelector('.dsb-send')))
      assert.equal(sent.length, 1)
      assert.equal(view.host.querySelectorAll('.dsb-quote-chip').length, 0)
      assert.ok(sent[0].includes('>   if (a > b) send(a)'))
      assert.ok(sent[0].includes('> End of the message.'), 'no 200-character truncation')
      const parsed = splitUserMessageBlocks(sent[0])
      assert.equal(parsed.filter(block => block.kind === 'quote').length, 2)
      assert.equal(parsed.at(-1).text, body)

      await React.act(async () => {
        insertQuoteRef.current(replyBody)
        insertQuoteRef.current(replyBody)
        reactProps(view.host.querySelector('textarea')).onChange({ target: { value: body, selectionStart: 2 } })
      })
      await React.act(async () => clickEl(view.host.querySelector('.dsb-send')))
      assert.deepEqual(sent, [sent[0], sent[0]], 'send payload matches the selection quote path')
    } finally {
      view.unmount()
    }
  })
}

test('TextSelectionOverlay shows floating Copy/Quote/Annotate bar and preserves native right-click menu', async () => {
  copiedValues.length = 0
  const inserted = []
  const container = document.createElement('div')
  const bubble = document.createElement('div')
  bubble.setAttribute('data-text-interaction-source', '')
  bubble.textContent = '去掉粗描边、渐变和日系大眼高光'
  container.appendChild(bubble)
  document.body.appendChild(container)

  let selected = '日系大眼高光'
  window.getSelection = () => ({
    isCollapsed: selected === '',
    rangeCount: selected === '' ? 0 : 1,
    toString: () => selected,
    getRangeAt: () => ({
      startContainer: bubble.firstChild,
      startOffset: 8,
      endContainer: bubble.firstChild,
      endOffset: bubble.firstChild.data.length,
      getBoundingClientRect: () => ({ left: 120, right: 260, top: 180, bottom: 202, width: 140, height: 22 }),
    }),
    removeAllRanges: () => { selected = '' },
  })

  const roster = { byId: { s1: { id: 'bot-1', name: 'Kai' } }, roomsById: {} }
  const useRoster = sel => sel(roster)
  const insertQuoteRef = { current: (raw, note) => { inserted.push([raw, note ?? '']); return true } }
  const actions = { send: async () => {}, reportError() {} }

  const view = mountDom(React.createElement(TextSelectionOverlay, {
    sessionId: 's1',
    containerRef: { current: container },
    insertQuoteRef,
    canQuote: true,
    actions,
    useRoster,
  }))
  try {
    // 1. Selecting indented code auto-displays floating toolbar with Copy, Quote, Annotate.
    selected = '    日系大眼高光'
    await React.act(async () => {
      document.dispatchEvent(makeEvent('mouseup', { button: 0 }))
    })
    const toolbarBtns = Array.from(document.body.querySelectorAll('.bt-selection-action'))
    assert.equal(toolbarBtns.length, 3, 'floating bar exposes Copy, Quote, and Annotate')
    assert.deepEqual(plain(toolbarBtns.map(b => b.getAttribute('aria-label'))), ['Copy', 'Quote', 'Annotate'])

    // 2. Clicking Copy writes exact untrimmed selected text (preserving indentation) to clipboard.
    await React.act(async () => { clickEl(toolbarBtns[0]) })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(plain(copiedValues), ['    日系大眼高光'])

    // 3. Re-select and right-click: never prevents native OS context menu, keeps selection intact,
    //    and hides the floating pill bar so it does not overlap the native menu.
    selected = '日系大眼高光'
    await React.act(async () => {
      document.dispatchEvent(makeEvent('mouseup', { button: 0 }))
    })
    assert.equal(document.body.querySelectorAll('.bt-selection-action').length, 3)

    await React.act(async () => {
      document.dispatchEvent(makeEvent('pointerdown', { button: 2 }))
    })
    assert.equal(selected, '日系大眼高光', 'right-click pointerdown does not clear selection')

    const ctxEvent = makeEvent('contextmenu', { clientX: 160, clientY: 190 })
    await React.act(async () => {
      bubble.dispatchEvent(ctxEvent)
    })
    assert.equal(ctxEvent.defaultPrevented, false, 'contextmenu leaves OS/browser native menu unblocked')
    assert.equal(document.body.querySelector('.bt-selection-actions'), null, 'floating bar yields cleanly to native context menu')

    // 4. Re-select and click Quote stages trimmed text into composer.
    selected = '    日系大眼高光  '
    await React.act(async () => {
      document.dispatchEvent(makeEvent('mouseup', { button: 0 }))
    })
    const quoteBtn = document.body.querySelector('.bt-selection-quote')
    await React.act(async () => { clickEl(quoteBtn) })
    assert.deepEqual(plain(inserted), [['日系大眼高光', '']])
  } finally {
    view.unmount()
    container.remove()
  }
})

for (const edge of selectionEdges) {
  test(`last-line selection ${edge.name}`, async () => {
    const { container, range, start, end } = mountSelectionRange(document, edge)
    for (const [selector, property, value] of selectionStyles) {
      for (const node of container.querySelectorAll(selector)) node.style.setProperty(property, value)
    }
    const previousSelection = window.getSelection
    window.getSelection = () => selectionForEdge(edge, range)
    const view = mountDom(React.createElement(TextSelectionOverlay, {
      sessionId: 's1',
      containerRef: { current: container },
      insertQuoteRef: { current: () => true },
      canQuote: true,
      actions: { reportError() {} },
      useRoster: select => select({ byId: { s1: { id: 'bot-1' } }, roomsById: {} }),
    }))
    try {
      if (edge.visibility) {
        const child = container.querySelector('[data-visibility-probe]')
        assert.equal(window.getComputedStyle(child).visibility, edge.visibility)
      }
      await React.act(async () => { document.dispatchEvent(makeEvent('mouseup', { button: 0 })) })
      const labels = Array.from(document.body.querySelectorAll('.bt-selection-action'), button => button.getAttribute('aria-label'))
      assert.deepEqual(labels, edge.hidden ? [] : edge.copyOnly ? ['Copy'] : ['Copy', 'Quote', 'Annotate'])
      assert.equal(range.startContainer, start, 'the selection start stays in place')
      assert.equal(range.endContainer, end, 'the selection end stays in place')
    } finally {
      view.unmount()
      window.getSelection = previousSelection
      container.remove()
    }
  })
}

test('an acknowledgment while away preserves an identical replacement quote', async () => {
  window.localStorage.clear()
  const bot = { id: 'bot-quote-replace', name: 'Kai', parts: ['bot-quote-replace'] }
  const insertQuoteRef = { current: undefined }
  const sent = []
  let acknowledge
  const props = {
    sessionId: bot.id,
    insertQuoteRef,
    onSend: async text => {
      sent.push(text)
      await new Promise(resolve => { acknowledge = resolve })
    },
    useRoster: sel => sel({ ready: true, bots: [bot], byId: { [bot.id]: bot }, roomsById: {}, agentOf: {}, prefs: {} }),
    useUi: sel => sel({ menu: null, voice: null }),
    actions: { speech: () => undefined, clearQuote() {}, canReferenceChat: () => false },
  }
  const first = mountDom(React.createElement(Composer, props))
  try {
    await React.act(async () => {
      insertQuoteRef.current('Sent quote', 'Original note')
      insertQuoteRef.current('Replace me', 'Same note')
    })
    await React.act(async () => { clickEl(first.host.querySelector('.dsb-send')) })
    assert.deepEqual(sent, ['> Sent quote\n\nOriginal note\n\n> Replace me\n\nSame note'])
  } finally {
    first.unmount()
  }

  const returned = mountDom(React.createElement(Composer, props))
  try {
    assert.equal(returned.host.querySelectorAll('.dsb-quote-row').length, 0)
    await React.act(async () => {
      insertQuoteRef.current('Replace me', 'Same note')
    })
    assert.equal(returned.host.querySelectorAll('.dsb-quote-row').length, 1)
  } finally {
    returned.unmount()
  }

  await React.act(async () => { acknowledge() })
  const afterAck = mountDom(React.createElement(Composer, props))
  try {
    const remaining = afterAck.host.querySelectorAll('.dsb-quote-row')
    assert.equal(remaining.length, 1)
    assert.match(remaining[0].textContent, /Replace me/)
    assert.match(remaining[0].textContent, /Same note/)
  } finally {
    afterAck.unmount()
  }
})

test('editing text after remount strips in-flight quotes by content and failure does not dual-retain them', async () => {
  window.localStorage.clear()
  const bot = { id: 'bot-quote-fail', name: 'Kai', parts: ['bot-quote-fail'] }
  const insertQuoteRef = { current: undefined }
  const ids = []
  let rejectSend
  const props = {
    sessionId: bot.id,
    insertQuoteRef,
    onSend: async (text, _items, options) => {
      ids.push(options?.request?.requestId)
      await new Promise((_, reject) => { rejectSend = reject })
    },
    useRoster: sel => sel({ ready: true, bots: [bot], byId: { [bot.id]: bot }, roomsById: {}, agentOf: {}, prefs: {} }),
    useUi: sel => sel({ menu: null, voice: null }),
    actions: { speech: () => undefined, clearQuote() {}, canReferenceChat: () => false },
  }
  const first = mountDom(React.createElement(Composer, props))
  try {
    await React.act(async () => {
      insertQuoteRef.current('Quoted line', 'A note')
    })
    await React.act(async () => { clickEl(first.host.querySelector('.dsb-send')) })
  } finally {
    first.unmount()
  }

  const returned = mountDom(
    React.createElement('div', { className: 'dsb-chat' },
      React.createElement('div', { 'data-bt-flow': '' }),
      React.createElement(Composer, props)))
  try {
    assert.equal(returned.host.querySelectorAll('.dsb-quote-row, .dsb-quote-chip').length, 0)
    const textarea = returned.host.querySelector('textarea')
    await React.act(async () => {
      reactProps(textarea).onChange({ target: { value: 'follow-up', selectionStart: 9 } })
    })
    assert.equal(returned.host.querySelectorAll('.dsb-quote-row, .dsb-quote-chip').length, 0)
    await React.act(async () => { rejectSend(new Error('network down')) })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(returned.host.querySelector('textarea').value, 'follow-up')
    assert.equal(returned.host.querySelectorAll('.dsb-quote-row, .dsb-quote-chip').length, 0)
    const flow = returned.host.querySelector('[data-bt-flow]')
    const failed = flow?.querySelector('[data-failed-sends]')
    assert.ok(failed, 'FailedSendBar should project the original quoted send into [data-bt-flow]')
    assert.equal(returned.host.querySelector('.dsb-composer-wrap [data-failed-sends]'), null, 'FailedSendBar must not mount inside the composer dock')
    assert.match(failed.textContent, /Quoted line/)
  } finally {
    returned.unmount()
  }
})

test('Composer persists staged quotes across remount/restart, keeps IDs unique, preserves multiline edits, and supports parseQuotes=false', async () => {
  window.localStorage.clear()
  const roster = {
    ready: true,
    bots: [{ id: 'bot-persist', name: 'Kai', parts: ['bot-persist'] }],
    byId: { 'bot-persist': { id: 'bot-persist', name: 'Kai', parts: ['bot-persist'] } },
    roomsById: {},
    agentOf: {},
    prefs: { sendKey: 'enter' },
  }
  const useRoster = sel => sel(roster)
  const useUi = sel => sel({ menu: null, voice: null })
  const useWork = sel => sel({ bots: {}, approvals: [] })
  const useSessions = sel => sel({ ids: [], byId: {} })
  const useSessionQueues = sel => sel({})
  const actions = {
    speech: () => undefined,
    openVoice() {},
    clearQuote() {},
    canReferenceChat: () => false,
  }
  const sent = []
  const insertQuoteRef = { current: undefined }

  // 1. Stage a quote-only draft and an annotated multiline quote, then unmount (simulate restart).
  const firstMount = mountDom(React.createElement(Composer, {
    sessionId: 'bot-persist',
    placeholder: 'Message Kai',
    disabled: false,
    running: false,
    insertQuoteRef,
    onSend: async (text) => { sent.push(text) },
    useRoster,
    useUi,
    useWork,
    useSessions,
    useSessionQueues,
    actions,
  }))
  await React.act(async () => {
    insertQuoteRef.current('Quote A', '')
    insertQuoteRef.current('Quote B', 'Line 1\nLine 2')
  })
  assert.equal(firstMount.host.querySelectorAll('.dsb-quote-chip, .dsb-quote-row').length, 2)
  firstMount.unmount()

  // 2. Fresh renderer load (new VM module state reading the same localStorage) restores quotes with unique IDs.
  const { Composer: FreshComposer } = createFreshBundleExports()
  const insertQuoteRef2 = { current: undefined }
  const secondMount = mountDom(React.createElement(FreshComposer, {
    sessionId: 'bot-persist',
    placeholder: 'Message Kai',
    disabled: false,
    running: false,
    insertQuoteRef: insertQuoteRef2,
    onSend: async (text) => { sent.push(text) },
    useRoster,
    useUi,
    useWork,
    useSessions,
    useSessionQueues,
    actions,
  }))
  try {
    assert.equal(secondMount.host.querySelectorAll('.dsb-quote-chip, .dsb-quote-row').length, 2, 'restores quotes after restart')

    // Stage a third quote; its ID must not collide with restored quotes.
    await React.act(async () => {
      insertQuoteRef2.current('Quote C', '')
    })
    assert.equal(secondMount.host.querySelectorAll('.dsb-quote-chip, .dsb-quote-row').length, 3)

    // Remove only the third quote -> two remain.
    const removeButtons = secondMount.host.querySelectorAll('.dsb-quote-x')
    await React.act(async () => { clickEl(removeButtons[2]) })
    assert.equal(secondMount.host.querySelectorAll('.dsb-quote-chip, .dsb-quote-row').length, 2, 'removing new quote must not delete restored quotes')

    // Edit multiline annotation in <textarea> -> preserves newline.
    const noteBtn = secondMount.host.querySelector('.dsb-quote-note')
    assert.ok(noteBtn)
    await React.act(async () => { clickEl(noteBtn) })
    const noteEditor = secondMount.host.querySelector('.dsb-quote-note-input')
    assert.ok(noteEditor, 'inline annotation editor renders')
    assert.equal(noteEditor.tagName.toLowerCase(), 'textarea', 'inline annotation editor renders a textarea to preserve newlines')
    assert.ok(noteEditor.classList.contains('bt-annotation-field'))
    const editingRow = noteEditor.closest('.dsb-quote-row')
    assert.equal(editingRow?.getAttribute('data-editing'), 'true')
    assert.ok(editingRow.querySelector('.dsb-quote-x'))
    assert.equal(noteEditor.value, 'Line 1\nLine 2')
    await React.act(async () => {
      reactProps(noteEditor).onChange?.({ target: { value: 'Line 1 edited\nLine 2 kept' } })
    })
    await React.act(async () => {
      reactProps(noteEditor).onKeyDown?.({ key: 'Enter', shiftKey: false, preventDefault() {}, stopPropagation() {} })
    })
    await React.act(async () => { clickEl(secondMount.host.querySelector('.dsb-send')) })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(plain(sent), ['> Quote A\n\n> Quote B\n\nLine 1 edited\nLine 2 kept'])
  } finally {
    secondMount.unmount()
  }

  // 3. Storage quota error keeps staged quotes readable across Composer remount in the same renderer.
  const origSetItem = window.localStorage.setItem
  window.localStorage.setItem = () => { throw new Error('QuotaExceededError') }
  try {
    const quotaRef = { current: undefined }
    const qMount1 = mountDom(React.createElement(Composer, {
      sessionId: 'bot-persist',
      placeholder: 'Message Kai',
      disabled: false,
      running: false,
      insertQuoteRef: quotaRef,
      onSend: async () => {},
      useRoster,
      useUi,
      useWork,
      useSessions,
      useSessionQueues,
      actions,
    }))
    await React.act(async () => {
      quotaRef.current('Quota Quote', 'Stay in memory')
    })
    assert.equal(qMount1.host.querySelectorAll('.dsb-quote-row').length, 1)
    qMount1.unmount()

    const qMount2 = mountDom(React.createElement(Composer, {
      sessionId: 'bot-persist',
      placeholder: 'Message Kai',
      disabled: false,
      running: false,
      onSend: async () => {},
      useRoster,
      useUi,
      useWork,
      useSessions,
      useSessionQueues,
      actions,
    }))
    try {
      assert.equal(qMount2.host.querySelectorAll('.dsb-quote-row').length, 1, 'quota-rejected quote draft survives same-renderer remount')
      assert.equal(qMount2.host.querySelector('.dsb-quote-note')?.textContent, 'Stay in memory')
    } finally {
      qMount2.unmount()
    }
  } finally {
    window.localStorage.setItem = origSetItem
    window.localStorage.clear()
  }

  // 4. Inline queue preview (`parseQuotes: false`) must not emit block-level <blockquote>.
  const inlineView = mountDom(React.createElement(UserMessageText, {
    text: '> Excerpt Follow up',
    interactive: false,
    parseQuotes: false,
  }))
  try {
    assert.equal(inlineView.host.querySelector('blockquote'), null)
    assert.equal(inlineView.host.textContent, '> Excerpt Follow up')
  } finally {
    inlineView.unmount()
  }
})

test('EarlierUser with UserMessageText does not double-fold a 2,354-char quote or hide a short reply beneath it', async () => {
  const longQuote = Array.from({ length: 35 }, (_, i) => `> 引用第 ${i + 1} 行：${'这是一段较长的引用内容用于测试长文本引用展示。'.repeat(3)}`).join('\n')
  assert.ok(longQuote.length > 2000)
  const withReply = `${longQuote}\n\n我建议保留，你看看这段`
  const longBody = Array.from({ length: 30 }, (_, i) => `正文第 ${i + 1} 行：详细说明修改理由`).join('\n')
  const withLongBody = `${longQuote}\n\n${longBody}`
  const indentedPlain = `${Array(28).fill(`  > ${'文'.repeat(31)}`).join('\n')}\n\n好的`

  const roster = { bots: [], byId: {}, rooms: [], roomsById: {} }
  const renderUserText = ({ text, fullText, time, mentionRefs, revealedSecrets, onToggleSecret }) => React.createElement(UserMessageText, {
    text,
    fullText,
    time,
    mentionRefs,
    bots: [],
    revealedSecrets,
    onToggleSecret,
  })
  const view = mountDom(React.createElement(ChatRows, {
    items: [
      { kind: 'user', seq: 1, text: longQuote },
      { kind: 'user', seq: 2, text: withReply },
      { kind: 'user', seq: 3, text: withLongBody },
      { kind: 'user', seq: 4, text: indentedPlain },
    ],
    sessionId: 'room-1',
    roster,
    actions: {},
    renderUserText,
  }))
  try {
    const bubbles = Array.from(view.host.querySelectorAll('.bt-ububble'))
    assert.equal(bubbles.length, 4)

    // 1. Pure 2,354-char quote: clamped by UserQuoteBlock, NOT outer-folded by useFold.
    assert.equal(bubbles[0].hasAttribute('data-folded'), false)
    assert.equal(bubbles[0].querySelector('.bt-fold'), null)
    const q0 = bubbles[0].querySelector('.dsb-uquote')
    assert.ok(q0?.hasAttribute('data-clamped'))
    assert.ok(q0.textContent.includes('引用第 35 行'), 'quote block holds full 35 lines without 600-char outer truncation')

    // 2. Long quote + short reply: NOT outer-folded, short reply immediately visible.
    assert.equal(bubbles[1].hasAttribute('data-folded'), false)
    assert.equal(bubbles[1].querySelector('.bt-fold'), null)
    assert.ok(bubbles[1].textContent.includes('我建议保留，你看看这段'))

    // 3. Long quote + 30-line body: outer-folded while keeping full quote intact and showing body start.
    assert.equal(bubbles[2].hasAttribute('data-folded'), true)
    assert.ok(bubbles[2].querySelector('.bt-fold'))
    assert.ok(bubbles[2].querySelector('.dsb-uquote')?.textContent.includes('引用第 35 行'))
    assert.ok(bubbles[2].textContent.includes('正文第 1 行'))

    // 4. Indented `  > ...` is plain text in UserMessageText (column-0 only), so EarlierUser still folds it.
    assert.equal(bubbles[3].hasAttribute('data-folded'), true)
    assert.equal(bubbles[3].querySelector('.dsb-uquote'), null)
    assert.ok(bubbles[3].querySelector('.bt-fold'))
  } finally {
    view.unmount()
  }
})

test.after(() => {
  dom.restore?.()
})
