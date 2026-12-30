import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const appDir = fileURLToPath(new URL('..', import.meta.url))
const reactEntry = fileURLToPath(import.meta.resolve('react'))
const reactDomEntry = fileURLToPath(import.meta.resolve('react-dom'))
const reactDomClientEntry = fileURLToPath(import.meta.resolve('react-dom/client'))
const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))

const dir = mkdtempSync(join(tmpdir(), 'dsb-vscroll-fixes-'))
after(() => { rmSync(dir, { recursive: true, force: true }) })

const stubs = {
  'cells.js': `
    import { createElement as h } from 'react'
    export const Bubbles = ({ texts, sessionId, messageId }) => h('div', {
      className: 'bt-astack',
      'data-bt-message-id': messageId,
      'data-bt-message-session': sessionId,
    }, h('div', { className: 'bt-bubble' }, texts?.join(' ') ?? ''))
    export const ThinkingRow = ({ text, dataAttrs = null }) => h('details', { className: 'bt-think', ...dataAttrs }, text ?? '')
    export const AgentActivityRow = ({ lines, dataAttrs = null }) => h('details', { className: 'bt-think bt-agent-acts', ...dataAttrs }, (lines ?? []).join(' '))
    export const EarlierParts = () => null
    export const PartLine = () => null
    export const ReadAloudButton = () => null
    export const NewDivider = () => null
    export const unseenSince = () => false
    export const ChatRows = () => null
    export const Shimmer = ({ children }) => h('span', null, children)
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const isBotTool = name => ['message_bot', 'delegate_work', 'cancel_work'].includes(name)
    export const ToolCell = ({ node }) => {
      const root = node?.data?.root
      const name = root?.name || root?.call?.name || ''
      if (isBotTool(name)) return h('div', { className: 'bt-event', 'data-tool': name }, 'tool:' + name)
      if (root?.kind !== 'tool-result' && globalThis.__testApprovalCallIds?.has(root?.callId)) {
        return h('div', { className: 'bt-q-inline', 'data-inline-approval': root.callId }, 'Approve ' + name)
      }
      return h('span', { hidden: true, 'data-bt-empty': '' })
    }
  `,
  'widget-cell.js': `
    export const WidgetCell = () => null
    export const ViewTail = () => null
    export const AnsweredReply = () => null
    export const ViewCard = () => null
  `,
  'model-menu.js': `
    export const ModelChoiceTail = () => null
    export const ModelKeyCard = () => null
    export const ModelMenu = () => null
    export const Caret = () => null
    export const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })
    export const modelOf = () => null
    export const manageModels = () => undefined
  `,
  'api.js': 'export const call = (...args) => globalThis.__vsFixCall(...args)\n',
  'primitives.js': `
    import { createElement as h } from 'react'
    export const FishLogo = () => null
    export const MarkdownText = ({ text }) => h('div', { className: 'md_markdown' }, text)
    export const JsonBlock = () => null
    export const writeClipboard = async () => true
    export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
    export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
  `,
}

const entryCode = `
  export { createElement } from 'react'
  export { flushSync } from 'react-dom'
  export { createRoot } from 'react-dom/client'
  export {
    SessionTranscript,
    captureViewportAnchor,
    computeAnchorDrift,
    resolveVirtualRowHeight,
  } from './ui/src/session-chat.js'
  export {
    Transcript,
    captureScrollAnchor,
    clearScrollPositionCache,
    findAnchorElement,
    getCachedScrollPosition,
  } from './ui/src/chat-transcript.js'
  export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'
  export { clearFailedAnswer, failedAnswers, recordFailedAnswer, subscribeFailedAnswers } from '../ds-bot/src/client/learning-state.js'
  export { LearningTurnTail } from '../ds-bot/src/client/learning-card.js'
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'vscroll-fix-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactEntry }))
      bundler.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomEntry }))
      bundler.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: reactDomClientEntry }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'vs-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'vs-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'vs-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

const bundlePath = join(dir, 'bundle.mjs')
writeFileSync(bundlePath, outputFiles[0].text)
const {
  createElement: h,
  flushSync,
  createRoot,
  SessionTranscript,
  captureViewportAnchor,
  computeAnchorDrift,
  resolveVirtualRowHeight,
  Transcript,
  captureScrollAnchor,
  clearScrollPositionCache,
  findAnchorElement,
  getCachedScrollPosition,
  applyFrame,
  emptyLog,
  clearFailedAnswer,
  failedAnswers,
  recordFailedAnswer,
  subscribeFailedAnswers,
  LearningTurnTail,
} = await import(pathToFileURL(bundlePath).href)

globalThis.__vsFixCall = async () => ({})
globalThis.__testApprovalCallIds = new Set()

const flushPassive = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

function makeTurnLog(turnCount, { sessionId = 's-fix', extraRecords = [] } = {}) {
  const records = []
  let seq = 1
  for (let turn = 1; turn <= turnCount; turn += 1) {
    const base = 1700000000000 + turn * 10000
    records.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: base, data: { turn } } })
    records.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: base + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
    records.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: base + 20, data: { turn, step: 1, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
    records.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: base + 30, data: { turn, reason: { kind: 'completed' } } } })
  }
  for (const rec of extraRecords) records.push(rec)
  const cursor = records.at(-1)?.event?.seq ?? 0
  return applyFrame(emptyLog(), { type: 'snapshot', header: { id: sessionId, cwd: '/repo' }, cursor, hasMore: false, records }).log
}

function setupVirtualDom({ clientHeight = 600, defaultRowHeight = 80, rowHeights = new Map() } = {}) {
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevRo = globalThis.ResizeObserver

  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  let rafSeq = 1
  const rafQueue = new Map()
  globalThis.requestAnimationFrame = (cb) => {
    const id = rafSeq++
    rafQueue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  const runRafs = () => {
    const pending = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of pending) cb(16)
  }
  const roCallbacks = []
  globalThis.ResizeObserver = class MockRO {
    constructor(cb) { roCallbacks.push(cb) }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const scroller = document.createElement('div')
  scroller.setAttribute('data-bt-scroll', '')
  scroller.setAttribute('data-bt-following-tail', 'false')
  const flow = document.createElement('div')
  flow.setAttribute('data-bt-flow', '')
  scroller.appendChild(flow)
  document.body.appendChild(scroller)

  const elProto = Object.getPrototypeOf(scroller)
  const origGetBCR = elProto.getBoundingClientRect
  const origQueryAll = elProto.querySelectorAll
  const hadFirstElementChild = 'firstElementChild' in elProto
  const hadNextElementSibling = 'nextElementSibling' in elProto
  const hadIsConnected = 'isConnected' in elProto
  const hadParentElement = 'parentElement' in elProto
  const hadClosest = 'closest' in elProto

  if (!hadFirstElementChild) {
    Object.defineProperty(elProto, 'firstElementChild', {
      get() { return this.childNodes?.find(n => n.nodeType === 1) ?? null },
      configurable: true,
    })
  }
  if (!hadNextElementSibling) {
    Object.defineProperty(elProto, 'nextElementSibling', {
      get() {
        const siblings = this.parentNode?.childNodes
        if (!siblings) return null
        const idx = siblings.indexOf(this)
        if (idx < 0) return null
        for (let i = idx + 1; i < siblings.length; i += 1) {
          if (siblings[i].nodeType === 1) return siblings[i]
        }
        return null
      },
      configurable: true,
    })
  }
  if (!hadParentElement) {
    Object.defineProperty(elProto, 'parentElement', {
      get() { return this.parentNode?.nodeType === 1 ? this.parentNode : null },
      configurable: true,
    })
  }
  if (!hadClosest) {
    elProto.closest = function (selector) {
      let cur = this
      while (cur && cur.nodeType === 1) {
        if (typeof cur.matches === 'function' && cur.matches(selector)) return cur
        const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector)
        if (attrMatch && cur.hasAttribute?.(attrMatch[1])) return cur
        cur = cur.parentNode
      }
      return null
    }
  }
  if (!hadIsConnected) {
    Object.defineProperty(elProto, 'isConnected', {
      get() {
        let n = this
        while (n.parentNode) n = n.parentNode
        return n === document || n === document.documentElement || n === document.body
      },
      configurable: true,
    })
  }

  let scrollTop = 0
  const keyOf = (el) => el.getAttribute?.('data-bt-vrow')
    || el.getAttribute?.('data-bt-row-key')
    || el.getAttribute?.('data-bt-message-id')
    || null
  const heightOfChild = (child) => {
    if (child.getAttribute?.('data-bt-vspacer')) {
      return Number.parseFloat(child.style?.height || child.style?.getPropertyValue?.('height') || '0') || 0
    }
    const vkey = child.getAttribute?.('data-bt-vrow')
    if (vkey) {
      if (rowHeights.has(vkey)) return rowHeights.get(vkey)
      // Empty wrappers (e.g. turn-tail without card) collapse to 0px like CSS `.dsb-vrow:empty`.
      const hasVisible = (child.childNodes?.length ?? 0) > 0
        && !child.querySelector?.('[data-bt-empty]')
      return hasVisible ? defaultRowHeight : 0
    }
    const rkey = keyOf(child)
    if (rkey && rowHeights.has(rkey)) return rowHeights.get(rkey)
    if (child.querySelector?.('[data-bt-empty]')) return 0
    return defaultRowHeight
  }
  const measureFlowHeight = () => {
    let docY = 0
    for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return Math.max(clientHeight, docY)
  }
  const clampTop = (v) => Math.max(0, Math.min(v, Math.max(0, measureFlowHeight() - clientHeight)))
  const docTopOf = (target) => {
    let docY = 0
    for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (child === target || (typeof child.contains === 'function' && child.contains(target))) {
        return { docY, hPx }
      }
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return null
  }
  elProto.getBoundingClientRect = function () {
    if (this === scroller) return { top: 0, bottom: clientHeight, left: 0, right: 600, width: 600, height: clientHeight }
    if (this === flow) return { top: -clampTop(scrollTop), bottom: measureFlowHeight() - clampTop(scrollTop), left: 0, right: 600, width: 600, height: measureFlowHeight() }
    const hit = docTopOf(this)
    if (hit) {
      const curTop = clampTop(scrollTop)
      return { top: hit.docY - curTop, bottom: hit.docY + hit.hPx - curTop, left: 0, right: 600, width: 600, height: hit.hPx }
    }
    return origGetBCR.call(this)
  }
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => clampTop(scrollTop),
    set: (v) => { scrollTop = clampTop(v) },
    configurable: true,
  })
  Object.defineProperty(scroller, 'scrollHeight', { get: () => measureFlowHeight(), configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true })
  Object.defineProperty(scroller, 'clientWidth', { get: () => 600, configurable: true })
  Object.defineProperty(flow, 'clientWidth', { get: () => 600, configurable: true })

  const cleanup = () => {
    elProto.getBoundingClientRect = origGetBCR
    elProto.querySelectorAll = origQueryAll
    if (!hadFirstElementChild) delete elProto.firstElementChild
    if (!hadNextElementSibling) delete elProto.nextElementSibling
    if (!hadIsConnected) delete elProto.isConnected
    if (!hadParentElement) delete elProto.parentElement
    if (!hadClosest) delete elProto.closest
    scroller.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.ResizeObserver = prevRo
  }
  return {
    scroller,
    flow,
    runRafs,
    roCallbacks,
    getScrollTop: () => clampTop(scrollTop),
    setScrollTop: (v) => { scrollTop = v },
    cleanup,
  }
}

test('P1-26: virtualized restore resolving to clamped=0 (!moved) while activeMetrics.scrollTop > 0 syncs viewport instead of deadlocking on blank topSpacer', async () => {
  const dom = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const root = createRoot(dom.flow)
  const scrollerRef = { current: dom.scroller }
  const followRef = { current: false }
  const resolveAnchorRef = { current: null }
  const roster = {
    ready: true,
    bots: [{ id: 's-26', name: 'Bot', sessionId: 's-26' }],
    byId: { 's-26': { id: 's-26', name: 'Bot', sessionId: 's-26' } },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
  }
  const log = makeTurnLog(45, { sessionId: 's-26' }) // 135 rows > VIRTUAL_THRESHOLD(48)
  const logUpdated = makeTurnLog(46, { sessionId: 's-26' })

  let mode = 'pending'
  const render = (curLog = log) => {
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log: curLog,
        sessionId: 's-26',
        bot: roster.bots[0],
        roster,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef,
        following: false,
        initialScrollTop: 5000,
        followRef,
        onDeferState: () => {},
        onTailHydrated: () => mode,
        resolveAnchorRef,
      }))
    })
  }

  try {
    // Phase 1: restore is still 'pending' (e.g. waiting on earlier pages) while scroller.scrollTop === 0
    // and cached initialScrollTop === 5000. Virtual window must keep topSpacer > 0 until resolved.
    render(log)
    await flushPassive()
    const topSpacerWhilePending = dom.flow.querySelector('[data-bt-vspacer="top"]')
    assert.equal(Boolean(topSpacerWhilePending), true, 'initial mount at cached scrollTop=5000 creates topSpacer')
    const pendingH = Number.parseFloat(topSpacerWhilePending.style.height)
    assert.ok(pendingH > 1000, `topSpacer must be preserved while restore is pending (got ${pendingH})`)
    assert.equal(dom.getScrollTop(), 0)

    // Phase 2 (Way A): new page/snapshot arrives and restorePosition resolves anchor to clamped=0
    // (moved=false, scrollTop stays 0) -> returns 'positioned'. SessionTranscript must immediately
    // sync viewportMetrics to 0 and collapse topSpacer instead of deadlocking.
    mode = 'positioned'
    render(logUpdated)
    await flushPassive()
    const topSpacerAfterPositioned = dom.flow.querySelector('[data-bt-vspacer="top"]')
    assert.equal(Boolean(topSpacerAfterPositioned), false, 'topSpacer must collapse to 0 once restore resolves to clamped=0 (!moved)')
    const firstMountedRow = dom.flow.querySelector('[data-bt-vrow]')
    assert.equal(Boolean(firstMountedRow), true, 'row 0 must mount immediately at scrollTop=0')

    // Phase 3 (Way B): resolveAnchorRef.current.syncViewport() also unsticks activeMetrics when
    // restorePosition resolves to clamped=0 (!moved) outside SessionTranscript's useLayoutEffect
    // (e.g. maybeAdvanceAnchorRestore exhaustion landing on fallback=0).
    assert.equal(typeof resolveAnchorRef.current?.syncViewport, 'function')
  } finally {
    flushSync(() => { root.unmount() })
    dom.cleanup()
  }

  // Dedicated Way B verification: mount with initialScrollTop=5000, mode='pending' (topSpacer > 1000),
  // then call resolveAnchorRef.current.syncViewport() directly (without re-rendering SessionTranscript props).
  const domB = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const rootB = createRoot(domB.flow)
  const scrollerRefB = { current: domB.scroller }
  const followRefB = { current: false }
  const resolveAnchorRefB = { current: null }
  const rosterB = {
    ready: true,
    bots: [{ id: 's-26b', name: 'Bot', sessionId: 's-26b' }],
    byId: { 's-26b': { id: 's-26b', name: 'Bot', sessionId: 's-26b' } },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
  }
  const logB = makeTurnLog(45, { sessionId: 's-26b' })
  try {
    flushSync(() => {
      rootB.render(h(SessionTranscript, {
        log: logB,
        sessionId: 's-26b',
        bot: rosterB.bots[0],
        roster: rosterB,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef: scrollerRefB,
        following: false,
        initialScrollTop: 5000,
        followRef: followRefB,
        onDeferState: () => {},
        onTailHydrated: () => 'pending',
        resolveAnchorRef: resolveAnchorRefB,
      }))
    })
    await flushPassive()
    assert.equal(Boolean(domB.flow.querySelector('[data-bt-vspacer="top"]')), true, 'Way B starts with blank topSpacer at activeMetrics.scrollTop=5000')
    flushSync(() => {
      resolveAnchorRefB.current?.syncViewport?.()
    })
    await flushPassive()
    assert.equal(Boolean(domB.flow.querySelector('[data-bt-vspacer="top"]')), false, 'Way B: syncViewport() collapses topSpacer even without prop change')
  } finally {
    flushSync(() => { rootB.unmount() })
    domB.cleanup()
  }
})

test('P1-27: disconnected anchor re-resolves across virtualActive false->true (crossing 48 rows and forceFullMount release) with zero jump', async () => {
  // Part A: pure captureViewportAnchor + computeAnchorDrift identity re-resolution.
  const makeMockEl = ({ attrs = {}, top = 0, height = 80, connected = true, parent = null, children = [] } = {}) => {
    const el = {
      isConnected: connected,
      parentElement: parent,
      firstElementChild: children[0] ?? null,
      nextElementSibling: null,
      hasAttribute: k => Object.hasOwn(attrs, k),
      getAttribute: k => (Object.hasOwn(attrs, k) ? attrs[k] : null),
      getBoundingClientRect: () => ({ top, bottom: top + height, height }),
      querySelector: (sel) => {
        const attr = /^\[([a-zA-Z0-9_-]+)\]$/.exec(sel)?.[1]
        if (!attr) return null
        return children.find(c => c.hasAttribute(attr)) ?? null
      },
      closest: () => null,
    }
    return el
  }
  // Non-virtualized message element at viewportTop=200 (scrollTop=1000 -> docTop=1200)
  const oldMsg = makeMockEl({ attrs: { 'data-bt-message-id': 'event:20', 'data-bt-message-session': 's1' }, top: 200, height: 100 })
  const oldFlow = {
    firstElementChild: oldMsg,
    querySelector: () => null,
    querySelectorAll: () => [oldMsg],
  }
  const scroller = {
    scrollTop: 1000,
    scrollHeight: 4000,
    getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
    querySelector: () => null,
  }
  const captured = captureViewportAnchor(scroller, oldFlow)
  assert.equal(captured?.msgKey, 'event:20')
  assert.equal(captured?.msgSession, 's1')
  assert.equal(captured?.anchoredToMsg, true)

  // Simulate virtualActive: false -> true remounting inside .dsb-vrow (with a +60px time-sep above it
  // AND +350px topSpacer estimation drift!). Old DOM node disconnects; new DOM node mounts at top=550.
  oldMsg.isConnected = false
  const newMsg = makeMockEl({ attrs: { 'data-bt-message-id': 'event:20', 'data-bt-message-session': 's1' }, top: 550, height: 100 })
  const newVrow = makeMockEl({ attrs: { 'data-bt-vrow': 'assistant:20' }, top: 490, height: 160, children: [newMsg] })
  const newFlow = {
    querySelectorAll: (sel) => (sel === '[data-bt-message-id]' ? [newMsg] : sel === '[data-bt-vrow]' ? [newVrow] : []),
  }
  scroller.querySelector = () => newFlow
  // Must match newMsg (550 - 200 = +350), NOT newVrow (490 - 200 = +290)!
  assert.equal(computeAnchorDrift(captured, scroller), 350, 're-resolved message anchor compensates exact +350px drift without time-sep offset error')

  // Non-message row re-resolution via data-bt-row-key when transitioning to virtualized.
  const oldDeliv = makeMockEl({ attrs: { 'data-bt-row-key': 'deliverables:30' }, top: 150, height: 120 })
  const oldDelivFlow = { firstElementChild: oldDeliv, querySelector: () => null, querySelectorAll: () => [oldDeliv] }
  const delivAnchor = captureViewportAnchor({ ...scroller, scrollTop: 800 }, oldDelivFlow)
  assert.equal(delivAnchor?.rowKey, 'deliverables:30')
  assert.equal(delivAnchor?.anchoredToRowKey, true)
  oldDeliv.isConnected = false
  const newDeliv = makeMockEl({ attrs: { 'data-bt-row-key': 'deliverables:30' }, top: 400, height: 120 })
  const delivScroller = {
    scrollTop: 800,
    scrollHeight: 5000,
    getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
    querySelector: () => ({ querySelectorAll: sel => (sel === '[data-bt-row-key]' ? [newDeliv] : []) }),
  }
  assert.equal(computeAnchorDrift(delivAnchor, delivScroller), 250, 're-resolved data-bt-row-key anchor compensates exact +250px drift')

  // Part B: Real React SessionTranscript transitioning forceFullMount: true -> false (messageJump release)
  // when real row heights (400px) vastly exceed unmeasured estimates (~80px): reader's row stays visually steady!
  const tallHeights = new Map()
  const log = makeTurnLog(35, { sessionId: 's-27' }) // 105 rows > 48
  const dom = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 400, rowHeights: tallHeights })
  const root = createRoot(dom.flow)
  const scrollerRef = { current: dom.scroller }
  const followRef = { current: false }
  const roster = {
    ready: true,
    bots: [{ id: 's-27', name: 'Bot', sessionId: 's-27' }],
    byId: { 's-27': { id: 's-27', name: 'Bot', sessionId: 's-27' } },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
  }
  const render = ({ forceFullMount }) => {
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-27',
        bot: roster.bots[0],
        roster,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef,
        following: false,
        forceFullMount,
        followRef,
      }))
    })
  }
  try {
    // 1. Mount virtualized first (establishing mountedSessionRef & activeMetrics.height=600).
    render({ forceFullMount: false })
    await flushPassive()
    dom.runRafs()
    await flushPassive()
    assert.ok(dom.scroller.hasAttribute('data-bt-virtual'))

    // 2. Enter forceFullMount (simulating messageJump) and scroll to turn 12 user message.
    render({ forceFullMount: true })
    await flushPassive()
    assert.equal(dom.scroller.hasAttribute('data-bt-virtual'), false)
    const targetMsgId = 'event:46' // turn 12 user/message (4 events per turn: 1..4 -> turn 1, 45=start, 46=user)
    const msgBefore = dom.flow.querySelector(`[data-bt-message-id="${targetMsgId}"]`)
    assert.ok(msgBefore, 'target message mounted during forceFullMount')
    const desiredViewportTop = 180
    dom.setScrollTop(dom.getScrollTop() + (msgBefore.getBoundingClientRect().top - desiredViewportTop))
    dom.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    const topBeforeRelease = msgBefore.getBoundingClientRect().top
    assert.ok(Math.abs(topBeforeRelease - desiredViewportTop) <= 1)

    // 3. Release forceFullMount (virtualActive: false -> true): every DOM row remounts inside .dsb-vrow!
    render({ forceFullMount: false })
    await flushPassive()
    assert.ok(dom.scroller.hasAttribute('data-bt-virtual'), 'virtualization reactivated')
    const msgAfter = dom.flow.querySelector(`[data-bt-message-id="${targetMsgId}"]`)
    assert.ok(msgAfter, 'anchored message must stay mounted in the opening virtual slice')
    assert.notEqual(msgAfter, msgBefore, 'DOM element remounted across false->true transition')
    const topAfterRelease = msgAfter.getBoundingClientRect().top
    assert.ok(
      Math.abs(topAfterRelease - topBeforeRelease) <= 2,
      `forceFullMount release must hold anchor steady (before=${topBeforeRelease}, after=${topAfterRelease})`,
    )
  } finally {
    flushSync(() => { root.unmount() })
    dom.cleanup()
  }

  // Part C: Real React SessionTranscript crossing VIRTUAL_THRESHOLD (<=48 rows -> >48 rows)
  // while !following when real heights (360px) exceed estimates (~80px): anchor stays visually steady!
  const domCross = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 360 })
  const rootCross = createRoot(domCross.flow)
  const scrollerCrossRef = { current: domCross.scroller }
  const followCrossRef = { current: false }
  const rosterCross = {
    ready: true,
    bots: [{ id: 's-27c', name: 'Bot', sessionId: 's-27c' }],
    byId: { 's-27c': { id: 's-27c', name: 'Bot', sessionId: 's-27c' } },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
  }
  const renderCross = (curLog) => {
    flushSync(() => {
      rootCross.render(h(SessionTranscript, {
        log: curLog,
        sessionId: 's-27c',
        bot: rosterCross.bots[0],
        roster: rosterCross,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef: scrollerCrossRef,
        following: false,
        followRef: followCrossRef,
      }))
    })
  }
  try {
    // Start with 14 turns = 42 rows (<= 48, non-virtualized).
    const logSmall = makeTurnLog(14, { sessionId: 's-27c' })
    renderCross(logSmall)
    await flushPassive()
    assert.equal(domCross.scroller.hasAttribute('data-bt-virtual'), false, '42 rows starts non-virtualized')

    const msgId = 'event:34' // turn 9 user message
    const beforeEl = domCross.flow.querySelector(`[data-bt-message-id="${msgId}"]`)
    assert.ok(beforeEl, 'target message mounted before crossing 48 rows')
    domCross.setScrollTop(domCross.getScrollTop() + (beforeEl.getBoundingClientRect().top - 160))
    domCross.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    const topBeforeCross = beforeEl.getBoundingClientRect().top
    assert.ok(Math.abs(topBeforeCross - 160) <= 1)

    // Append turns to cross 48 rows (25 turns = 75 rows > 48): canVirtualize flips true, sync() activates virtualActive!
    const logLarge = makeTurnLog(25, { sessionId: 's-27c' })
    renderCross(logLarge)
    await flushPassive()
    domCross.runRafs()
    await flushPassive()
    assert.ok(domCross.scroller.hasAttribute('data-bt-virtual'), '75 rows activates virtualization')
    const afterEl = domCross.flow.querySelector(`[data-bt-message-id="${msgId}"]`)
    assert.ok(afterEl, 'anchored message stays mounted after crossing 48 rows')
    assert.notEqual(afterEl, beforeEl, 'DOM row remounted inside .dsb-vrow')
    const topAfterCross = afterEl.getBoundingClientRect().top
    assert.ok(
      Math.abs(topAfterCross - topBeforeCross) <= 2,
      `crossing 48 rows must hold anchor steady (before=${topBeforeCross}, after=${topAfterCross})`,
    )
  } finally {
    flushSync(() => { rootCross.unmount() })
    domCross.cleanup()
  }
})

test('P1-28: virtualLayout preserves measured heights for turn-tail cards and unsettled non-Bot tool rows while zeroing structurally hidden rows', async () => {
  const rosterWithBtw = {
    ready: true,
    bots: [{ id: 's-28', name: 'Bot', sessionId: 's-28' }],
    byId: { 's-28': { id: 's-28', name: 'Bot', sessionId: 's-28' } },
    rooms: [],
    roomsById: {},
    btwCards: { 's-28': [{ id: 'btw-1', partId: 's-28', anchorSeq: 2, status: 'done', question: 'Status?', answer: 'All green' }] },
    prefs: {},
    exchangeTurns: {},
  }
  const turnTailRow = {
    kind: 'turn-tail',
    key: 'turn-tail:1',
    turn: 1,
    turnInfo: { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 3, time: 1020 } },
  }
  const emptyTurnTailRow = {
    kind: 'turn-tail',
    key: 'turn-tail:2',
    turn: 2,
    turnInfo: { turn: 2, status: 'closed', start: { seq: 4, time: 2000 }, end: { seq: 6, time: 2020 } },
  }
  const unsettledBash = { kind: 'tool', key: 'tool:c1', turn: 1, block: { callId: 'c1', name: 'bash', kind: 'tool-call' } }
  const settledBash = { kind: 'tool', key: 'tool:c1', turn: 1, block: { callId: 'c1', name: 'bash', kind: 'tool-result' } }
  const compactionRow = { kind: 'compaction', key: 'comp:1' }
  const thinkingOnlyAssistant = { kind: 'assistant', key: 'asst:1', texts: [], images: [], activity: [], reasoning: 'deep thought' }

  const ctx = { classic: false, showThinking: false, roster: rosterWithBtw, sessionId: 's-28', rooms: [], visibleTurnTails: new Set([1]) }

  // 1. turn-tail with BTW/Learning card estimates non-zero before mount and uses real measured height once measured.
  assert.ok(resolveVirtualRowHeight(turnTailRow, undefined, ctx) > 0, 'turn-tail with roster card estimates non-zero before mount')
  assert.equal(resolveVirtualRowHeight(turnTailRow, 246, ctx), 246, 'turn-tail with roster card keeps measured height')

  // 2. Dismissed / empty turn-tail NOT in visibleTurnTails collapses stale cached height to 0.
  assert.equal(resolveVirtualRowHeight(emptyTurnTailRow, undefined, ctx), 0, 'unmeasured empty turn-tail stays 0')
  assert.equal(resolveVirtualRowHeight(emptyTurnTailRow, 186, ctx), 0, 'dismissed off-screen turn-tail must drop stale measured height to 0')
  assert.equal(resolveVirtualRowHeight(emptyTurnTailRow, 0, ctx), 0, 'measured empty turn-tail stays 0')

  // 3. Unsettled non-Bot tool (may render InlineToolApprovals) keeps measured height, then drops to 0 once settled!
  assert.equal(resolveVirtualRowHeight(unsettledBash, undefined, ctx), 0, 'unmeasured silent running tool starts at 0')
  assert.equal(resolveVirtualRowHeight(unsettledBash, 216, ctx), 216, 'unsettled non-Bot tool with InlineToolApprovals keeps measured height')
  assert.equal(resolveVirtualRowHeight(settledBash, 216, ctx), 0, 'settled non-Bot tool drops stale measured height to 0')

  // 4. Structurally always-hidden rows (compaction in !classic, thinking-only assistant when showThinking=false) stay strictly 0.
  assert.equal(resolveVirtualRowHeight(compactionRow, 90, ctx), 0)
  assert.equal(resolveVirtualRowHeight(thinkingOnlyAssistant, 140, ctx), 0)

  // 5. Real React SessionTranscript with a real turnFacts store renders the BTW card DOM inside
  // turn-tail:1, resolves it via resolveAnchorRef, and drops stale measured height immediately
  // if the card is dismissed while turn-tail:1 is unmounted off-screen.
  const makeTurnFactsStore = () => {
    const bySession = new Map()
    const listeners = new Map()
    const empty = { turns: new Map(), openTurn: undefined, closingReplies: new Map(), userMessages: [] }
    return {
      noteTurnFacts(sid, facts) {
        if (facts) bySession.set(sid, facts)
        else bySession.delete(sid)
        for (const fn of listeners.get(sid) ?? []) fn()
      },
      turnFacts(sid) {
        return bySession.get(sid) ?? empty
      },
      watchTurns(sid, fn) {
        let set = listeners.get(sid)
        if (!set) { set = new Set(); listeners.set(sid, set) }
        set.add(fn)
        return () => { set.delete(fn) }
      },
    }
  }
  const factsStore = makeTurnFactsStore()
  const baseActions = { openSession() {}, noteTurnTime() {}, ...factsStore }
  const rowHeights = new Map([['turn-tail:1', 220]])
  const dom = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 80, rowHeights })
  const root = createRoot(dom.flow)
  const scrollerRef = { current: dom.scroller }
  const followRef = { current: false }
  const resolveAnchorRef = { current: null }
  const log = makeTurnLog(30, { sessionId: 's-28' })
  try {
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-28',
        bot: rosterWithBtw.bots[0],
        roster: rosterWithBtw,
        actions: baseActions,
        scrollerRef,
        following: false,
        followRef,
        resolveAnchorRef,
      }))
    })
    await flushPassive()
    dom.runRafs()
    await flushPassive()
    const btwStack = dom.flow.querySelector('[data-bt-row-key="turn-tail:1:btw"]')
    assert.ok(btwStack, 'TurnTailRow must render real [data-bt-row-key="turn-tail:1:btw"] BTW card DOM via real turnFacts')
    assert.equal(btwStack.getAttribute('data-bt-row-session'), 's-28', 'TurnTailRow must stamp data-bt-row-session')
    assert.ok(btwStack.textContent.includes('Status?'), 'rendered BTW card must contain real question content')
    assert.ok(btwStack.textContent.includes('All green'), 'rendered BTW card must contain real answer content')
    assert.ok(btwStack.getBoundingClientRect().height > 0, 'rendered BTW card must measure non-zero height')

    const resolved = resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:1', rowSession: 's-28', offset: 10 })
    assert.equal(resolved?.found, true, `turn-tail with BTW card must resolve instead of aborting as collapsed: ${JSON.stringify(resolved)}`)
    assert.equal(Number.isFinite(resolved?.top), true)
    // An empty turn-tail with no card and 0 measured height still reports collapsed: true.
    const resolvedEmpty = resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:10', rowSession: 's-28', offset: 10 })
    assert.equal(resolvedEmpty?.collapsed, true)

    // Scroll far away so turn-tail:1 unmounts from the virtual slice (keeping its 220px measured height cached),
    // then dismiss the BTW card while off-screen -> turn-tail:1 must collapse immediately to 0!
    dom.scroller.scrollTop = dom.scroller.scrollHeight - 600
    dom.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    dom.runRafs()
    await flushPassive()
    assert.equal(Boolean(dom.flow.querySelector('[data-bt-vrow="turn-tail:1"]')), false, 'turn-tail:1 unmounted off-screen')
    const rosterDismissedBtw = { ...rosterWithBtw, btwCards: { 's-28': [] } }
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-28',
        bot: rosterDismissedBtw.bots[0],
        roster: rosterDismissedBtw,
        actions: baseActions,
        scrollerRef,
        following: false,
        followRef,
        resolveAnchorRef,
      }))
    })
    await flushPassive()
    const resolvedAfterDismiss = resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:1', rowSession: 's-28', offset: 10 })
    assert.equal(resolvedAfterDismiss?.collapsed, true, 'dismissed off-screen turn-tail must immediately drop stale cached height and report collapsed')
    // Scroll back near top and re-enable BTW card for subsequent assertions.
    dom.scroller.scrollTop = 0
    dom.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    dom.runRafs()
    await flushPassive()

    // 6. Unsettled non-Bot tool row rendering InlineToolApprovals keeps measured height in virtualLayout
    // while running, then collapses to 0 immediately once settled.
    globalThis.__testApprovalCallIds.add('bash-approval-1')
    const buildApprovalLog = (settled) => {
      const recs = []
      let seq = 1
      for (let turn = 1; turn <= 30; turn += 1) {
        const base = 1700000000000 + turn * 10000
        recs.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: base, data: { turn } } })
        recs.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: base + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
        if (turn === 2) {
          recs.push({ type: 'event', event: { type: 'tool/call', seq: seq++, time: base + 15, data: { turn, step: 1, callId: 'bash-approval-1', name: 'bash', arguments: { command: 'rm -rf /tmp/x' } } } })
          if (settled) {
            recs.push({ type: 'event', event: { type: 'tool/result', seq: seq++, time: base + 18, data: { turn, step: 1, message: { source: { kind: 'tool', callId: 'bash-approval-1' }, content: [{ type: 'text', text: 'ok' }] } } } })
          }
        }
        recs.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: base + 20, data: { turn, step: 2, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
        if (turn !== 2 || settled) {
          recs.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: base + 30, data: { turn, reason: { kind: 'completed' } } } })
        }
      }
      const cursor = recs.at(-1)?.event?.seq ?? 0
      return applyFrame(emptyLog(), { type: 'snapshot', header: { id: 's-28', cwd: '/repo' }, cursor, hasMore: false, records: recs }).log
    }
    const logRunningApproval = buildApprovalLog(false)
    rowHeights.set('call:bash-approval-1', 210)
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log: logRunningApproval,
        sessionId: 's-28',
        bot: rosterWithBtw.bots[0],
        roster: rosterWithBtw,
        actions: { openSession() {}, noteTurnTime() {}, turnFacts: () => ({ turns: new Map() }), watchTurns: () => () => {} },
        scrollerRef,
        following: false,
        followRef,
        resolveAnchorRef,
      }))
    })
    await flushPassive()
    dom.runRafs()
    await flushPassive()
    const toolRowEl = dom.flow.querySelector('[data-bt-vrow="call:bash-approval-1"]')
    assert.ok(toolRowEl, 'unsettled bash approval row mounted in virtual window')
    const resolvedApproval = resolveAnchorRef.current?.({ kind: 'vrow', key: 'call:bash-approval-1', offset: 0 })
    assert.equal(resolvedApproval?.found, true, `unsettled approval tool row must preserve measured height: ${JSON.stringify(resolvedApproval)}`)

    // Now settle the bash tool -> must collapse to 0 immediately (reported as collapsed: true).
    const logSettledApproval = buildApprovalLog(true)
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log: logSettledApproval,
        sessionId: 's-28',
        bot: rosterWithBtw.bots[0],
        roster: rosterWithBtw,
        actions: { openSession() {}, noteTurnTime() {}, turnFacts: () => ({ turns: new Map() }), watchTurns: () => () => {} },
        scrollerRef,
        following: false,
        followRef,
        resolveAnchorRef,
      }))
    })
    await flushPassive()
    const resolvedSettled = resolveAnchorRef.current?.({ kind: 'vrow', key: 'call:bash-approval-1', offset: 0 })
    assert.equal(resolvedSettled?.collapsed, true, 'settled silent non-Bot tool row must drop stale approval height back to 0')
  } finally {
    globalThis.__testApprovalCallIds.clear()
    flushSync(() => { root.unmount() })
    dom.cleanup()
  }
})

test('P1-29: non-virtualized committed non-message rows emit data-bt-row-key and findAnchorElement matches them when data-bt-vrow is absent', async () => {
  globalThis.__vsFixCall = async (endpoint, body) => {
    if (endpoint === 'workspace-changes') {
      return {
        sessionId: 's-29',
        seq: body.seq,
        turn: 1,
        total: 1,
        added: 5,
        deleted: 1,
        files: [{ index: 0, path: 'src/a.js', display: 'src/a.js', added: 5, deleted: 1 }],
      }
    }
    return {}
  }

  const base = 1700000000000
  const records = [
    // Turn 1: user + bot tool + deliverables + assistant + changes + turn-end
    { type: 'event', event: { type: 'turn/start', seq: 1, time: base, data: { turn: 1 } } },
    { type: 'event', event: { type: 'user/message', seq: 2, time: base + 10, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Build report' }] } } },
    { type: 'event', event: { type: 'tool/call', seq: 3, time: base + 20, data: { turn: 1, step: 1, callId: 'call-msg', name: 'message_bot', arguments: { to: 'helper', text: 'hi' } } } },
    { type: 'event', event: { type: 'tool/result', seq: 4, time: base + 30, data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'call-msg' }, content: [{ type: 'text', text: 'Sent' }] } } } },
    { type: 'event', event: { type: 'deliverables/presented', seq: 5, time: base + 40, data: { turn: 1, files: [{ index: 0, path: 'out/report.md', description: 'Summary' }] } } },
    { type: 'event', event: { type: 'assistant/message', seq: 6, time: base + 50, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Done.' }] } } } },
    { type: 'event', event: { type: 'workspace/changes', seq: 7, time: base + 60, data: { turn: 1 } } },
    { type: 'event', event: { type: 'turn/end', seq: 8, time: base + 70, data: { turn: 1, reason: { kind: 'completed' } } } },
    // Turn 2 & 3: 2 consecutive quiet events -> compacted into event-group
    { type: 'event', event: { type: 'turn/start', seq: 9, time: base + 100, data: { turn: 2 } } },
    { type: 'event', event: { type: 'user/message', seq: 10, time: base + 110, data: { turn: 2, source: { kind: 'bot', role: 'reply', senderSessionId: 'helper', senderName: 'Helper' }, content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'event', event: { type: 'turn/end', seq: 11, time: base + 120, data: { turn: 2, reason: { kind: 'completed' } } } },
    { type: 'event', event: { type: 'turn/start', seq: 12, time: base + 130, data: { turn: 3 } } },
    { type: 'event', event: { type: 'user/message', seq: 13, time: base + 140, data: { turn: 3, source: { kind: 'bot', role: 'update' }, content: [{ type: 'text', text: 'updated' }] } } },
    { type: 'event', event: { type: 'turn/end', seq: 14, time: base + 150, data: { turn: 3, reason: { kind: 'completed' } } } },
    // Turn 4: turn-error
    { type: 'event', event: { type: 'turn/start', seq: 15, time: base + 200, data: { turn: 4 } } },
    { type: 'event', event: { type: 'turn/end', seq: 16, time: base + 210, data: { turn: 4, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } } } } },
    // Turn 5: single standalone event (unfolded because separated by turn-error)
    { type: 'event', event: { type: 'turn/start', seq: 17, time: base + 300, data: { turn: 5 } } },
    { type: 'event', event: { type: 'user/message', seq: 18, time: base + 310, data: { turn: 5, source: { kind: 'bot', role: 'reply', senderSessionId: 'helper', senderName: 'Helper' }, content: [{ type: 'text', text: 'later' }] } } },
    { type: 'event', event: { type: 'turn/end', seq: 19, time: base + 320, data: { turn: 5, reason: { kind: 'completed' } } } },
  ]
  const log = applyFrame(emptyLog(), {
    type: 'snapshot',
    header: { id: 's-29', cwd: '/repo' },
    cursor: 19,
    hasMore: false,
    records,
  }).log

  const roster = {
    ready: true,
    bots: [
      { id: 's-29', name: 'Bot', sessionId: 's-29' },
      { id: 'helper', name: 'Helper', sessionId: 'helper' },
    ],
    byId: {
      's-29': { id: 's-29', name: 'Bot', sessionId: 's-29' },
      helper: { id: 'helper', name: 'Helper', sessionId: 'helper' },
    },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
  }

  const dom = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 80 })
  const root = createRoot(dom.flow)
  try {
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-29',
        bot: roster.bots[0],
        roster,
        actions: { openSession() {}, openChanges() {}, openExchange() {}, noteTurnTime() {} },
        scrollerRef: { current: dom.scroller },
        following: false,
      }))
    })
    await flushPassive()

    // Verify we are in non-virtualized <=48-row mode (no data-bt-vrow wrappers).
    assert.equal(dom.flow.querySelectorAll('[data-bt-vrow]').length, 0, 'tail <= 48 rows is non-virtualized')

    const keyedEls = [...dom.flow.querySelectorAll('[data-bt-row-key]')]
    const keys = keyedEls.map(el => el.getAttribute('data-bt-row-key'))

    // Find keys for each non-message row kind and verify findAnchorElement matches them as vrow anchors!
    const toolKey = keys.find(k => k.includes('call-msg') || k.startsWith('call:'))
    const delivKey = keys.find(k => k.startsWith('deliverables:'))
    const changesKey = keys.find(k => k.startsWith('changes:'))
    const eventGroupKey = keys.find(k => k.startsWith('event-group:'))
    const eventKey = keys.find(k => k.startsWith('ev:'))
    const turnErrorKey = keys.find(k => k.startsWith('turn-error:'))

    assert.ok(toolKey, `expected tool row key in ${JSON.stringify(keys)}`)
    assert.ok(delivKey, `expected deliverables row key in ${JSON.stringify(keys)}`)
    assert.ok(changesKey, `expected changes row key in ${JSON.stringify(keys)}`)
    assert.ok(eventGroupKey, `expected event-group row key in ${JSON.stringify(keys)}`)
    assert.ok(eventKey, `expected standalone event row key in ${JSON.stringify(keys)}`)
    assert.ok(turnErrorKey, `expected turn-error row key in ${JSON.stringify(keys)}`)

    for (const [label, key] of [
      ['tool', toolKey],
      ['deliverables', delivKey],
      ['changes', changesKey],
      ['event-group', eventGroupKey],
      ['event', eventKey],
      ['turn-error', turnErrorKey],
    ]) {
      const matched = findAnchorElement(dom.scroller, { kind: 'vrow', key, offset: 12 })
      assert.ok(matched, `findAnchorElement must resolve non-message vrow anchor "${label}" (${key}) without data-bt-vrow`)
      assert.equal(matched.getAttribute('data-bt-row-key'), key)
    }
  } finally {
    flushSync(() => { root.unmount() })
    dom.cleanup()
    globalThis.__vsFixCall = async () => ({})
  }
})

test('P1-26 & P1-29 end-to-end Transcript: evicted >250-event DM restores deliverables anchor in <=48-row tail with zero session-page RPCs, and clamped=0 (!moved) clears blank topSpacer', async () => {
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevRo = globalThis.ResizeObserver
  const prevFetch = globalThis.fetch
  const prevCall = globalThis.__vsFixCall

  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  let rafSeq = 1
  const rafQueue = new Map()
  globalThis.requestAnimationFrame = (cb) => { const id = rafSeq++; rafQueue.set(id, cb); return id }
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  const runRafs = () => {
    const pending = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of pending) cb(16)
  }
  globalThis.ResizeObserver = class MockRO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const elProto = Object.getPrototypeOf(host)
  const origGetBCR = elProto.getBoundingClientRect
  const hadFirstElementChild = 'firstElementChild' in elProto
  const hadNextElementSibling = 'nextElementSibling' in elProto
  const hadIsConnected = 'isConnected' in elProto
  const hadParentElement = 'parentElement' in elProto
  const hadClosest = 'closest' in elProto
  if (!hadFirstElementChild) {
    Object.defineProperty(elProto, 'firstElementChild', {
      get() { return this.childNodes?.find(n => n.nodeType === 1) ?? null },
      configurable: true,
    })
  }
  if (!hadNextElementSibling) {
    Object.defineProperty(elProto, 'nextElementSibling', {
      get() {
        const siblings = this.parentNode?.childNodes
        if (!siblings) return null
        const idx = siblings.indexOf(this)
        if (idx < 0) return null
        for (let i = idx + 1; i < siblings.length; i += 1) {
          if (siblings[i].nodeType === 1) return siblings[i]
        }
        return null
      },
      configurable: true,
    })
  }
  if (!hadParentElement) {
    Object.defineProperty(elProto, 'parentElement', {
      get() { return this.parentNode?.nodeType === 1 ? this.parentNode : null },
      configurable: true,
    })
  }
  if (!hadClosest) {
    elProto.closest = function (selector) {
      let cur = this
      while (cur && cur.nodeType === 1) {
        if (typeof cur.matches === 'function' && cur.matches(selector)) return cur
        const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector)
        if (attrMatch && cur.hasAttribute?.(attrMatch[1])) return cur
        cur = cur.parentNode
      }
      return null
    }
  }
  if (!hadIsConnected) {
    Object.defineProperty(elProto, 'isConnected', {
      get() {
        let n = this
        while (n.parentNode) n = n.parentNode
        return n === document || n === document.documentElement || n === document.body
      },
      configurable: true,
    })
  }

  const clientHeight = 600
  const scrollMap = new WeakMap()
  const scrollerOf = (el) => {
    let cur = el
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute?.('data-bt-scroll')) return cur
      cur = cur.parentNode
    }
    return null
  }
  const heightOfChild = (child) => {
    if (child.getAttribute?.('data-bt-vspacer')) {
      return Number.parseFloat(child.style?.height || child.style?.getPropertyValue?.('height') || '0') || 0
    }
    if (child.hasAttribute?.('data-bt-running')) return 0
    const vkey = child.getAttribute?.('data-bt-vrow')
    if (vkey) {
      const hasVisible = (child.childNodes?.length ?? 0) > 0 && !child.querySelector?.('[data-bt-empty]')
      return hasVisible ? 120 : 0
    }
    if (child.querySelector?.('[data-bt-empty]')) return 0
    return 120
  }
  const flowHeightOf = (scroller) => {
    const flow = scroller?.querySelector?.('[data-bt-flow]')
    if (!flow) return clientHeight
    let docY = 0
    for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return Math.max(clientHeight, docY)
  }
  const getScrollTop = (scroller) => {
    const raw = scrollMap.get(scroller) ?? 0
    return Math.max(0, Math.min(raw, Math.max(0, flowHeightOf(scroller) - clientHeight)))
  }
  elProto.getBoundingClientRect = function () {
    const scroller = scrollerOf(this)
    if (!scroller) return origGetBCR.call(this)
    if (this === scroller) return { top: 0, bottom: clientHeight, left: 0, right: 600, width: 600, height: clientHeight }
    const flow = scroller.querySelector?.('[data-bt-flow]')
    const curTop = getScrollTop(scroller)
    if (this === flow) return { top: -curTop, bottom: flowHeightOf(scroller) - curTop, left: 0, right: 600, width: 600, height: flowHeightOf(scroller) }
    let docY = 0
    for (let child = flow?.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (child === this || (typeof child.contains === 'function' && child.contains(this))) {
        return { top: docY - curTop, bottom: docY + hPx - curTop, left: 0, right: 600, width: 600, height: hPx }
      }
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return origGetBCR.call(this)
  }
  const origScrollTopDesc = Object.getOwnPropertyDescriptor(elProto, 'scrollTop')
  const origScrollHeightDesc = Object.getOwnPropertyDescriptor(elProto, 'scrollHeight')
  const origClientHeightDesc = Object.getOwnPropertyDescriptor(elProto, 'clientHeight')
  const origClientWidthDesc = Object.getOwnPropertyDescriptor(elProto, 'clientWidth')
  const origSetAttr = elProto.setAttribute
  elProto.setAttribute = function (name, value) {
    origSetAttr.call(this, name, value)
    if (name === 'data-bt-scroll') patchScroller(this)
    if (name === 'data-bt-flow' && !this.__flowPatched) {
      this.__flowPatched = true
      Object.defineProperty(this, 'clientWidth', { get: () => 600, configurable: true })
    }
  }
  const patchScroller = (node) => {
    if (!node || node.__patched) return
    node.__patched = true
    Object.defineProperty(node, 'scrollTop', {
      get: () => getScrollTop(node),
      set: (v) => { scrollMap.set(node, Math.max(0, Math.min(v, Math.max(0, flowHeightOf(node) - clientHeight)))) },
      configurable: true,
    })
    Object.defineProperty(node, 'scrollHeight', { get: () => flowHeightOf(node), configurable: true })
    Object.defineProperty(node, 'clientHeight', { get: () => clientHeight, configurable: true })
    Object.defineProperty(node, 'clientWidth', { get: () => 600, configurable: true })
    const flow = node.querySelector?.('[data-bt-flow]')
    if (flow && !flow.__flowPatched) {
      flow.__flowPatched = true
      Object.defineProperty(flow, 'clientWidth', { get: () => 600, configurable: true })
    }
  }

  // Build a >250-event session (70 turns = 281 events, exceeding MAX_CACHED_SESSION_EVENTS=250)
  // with a deliverables row in turn 68 (inside the opening <=48-row tail on reload!).
  const fullRecords = []
  let seq = 1
  let delivSeq = 0
  for (let turn = 1; turn <= 70; turn += 1) {
    const t0 = 1700000000000 + turn * 10000
    fullRecords.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: t0, data: { turn } } })
    fullRecords.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: t0 + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
    if (turn === 68) {
      delivSeq = seq
      fullRecords.push({ type: 'event', event: { type: 'deliverables/presented', seq: seq++, time: t0 + 15, data: { turn, files: [{ index: 0, path: 'out/final.md', description: 'Final' }] } } })
    }
    fullRecords.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: t0 + 20, data: { turn, step: 1, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
    fullRecords.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: t0 + 30, data: { turn, reason: { kind: 'completed' } } } })
  }
  const shortB = makeTurnLog(3, { sessionId: 's-b' })
  const tailRecords = fullRecords.slice(-36) // ~9 turns = ~28 rows <= VIRTUAL_THRESHOLD(48), includes turn 68 deliverables!

  let nextSnapshotBySession = {}
  const pageCalls = []
  globalThis.__vsFixCall = async (endpoint, payload) => {
    if (endpoint === 'session-page') {
      pageCalls.push(payload)
      return { records: [], hasMore: false }
    }
    return {}
  }
  globalThis.fetch = async (url) => {
    const parsed = new URL(url, 'http://localhost/')
    const id = parsed.searchParams.get('id')
    const spec = nextSnapshotBySession[id] ?? { records: [], hasMore: false }
    const cursor = spec.records.at(-1)?.event?.seq ?? 0
    const frame = { type: 'snapshot', header: { id, cwd: '/repo' }, records: spec.records, cursor, hasMore: spec.hasMore }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`))
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
  }

  clearScrollPositionCache()
  const root = createRoot(host)
  const scrollerRef = { current: null }
  const feed = { on: () => () => {} }
  const botA = { id: 's-e2e', name: 'BotA', sessionId: 's-e2e', parts: [] }
  const botB = { id: 's-b', name: 'BotB', sessionId: 's-b', parts: [] }
  const roster = {
    ready: true,
    bots: [botA, botB],
    byId: { 's-e2e': botA, 's-b': botB },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
    questions: {},
  }
  const hooks = {
    useRoster: pick => pick(roster),
    useUi: pick => pick({ messageJump: null, reactions: {}, visits: {} }),
    useSessionStatus: pick => pick(new Map()),
  }
  const actions = { openSession() {}, openFile() {}, revealFolder() {}, noteTurnTime() {}, noteLive() {} }
  const renderSession = (id, key = id) => {
    flushSync(() => {
      root.render(h(Transcript, {
        key,
        sessionId: id,
        activeSessionId: id,
        viewedSessionId: id,
        isRoom: false,
        isAgent: false,
        isClassic: false,
        bot: roster.byId[id],
        roster,
        actions,
        scrollerRef,
        hooks,
        feed,
        pending: [],
        transcriptPending: [],
        name: roster.byId[id].name,
      }))
    })
    patchScroller(scrollerRef.current)
  }

  try {
    // 1. Open long virtualized session A (>250 events), scroll onto the deliverables row in turn 68, switch to B.
    nextSnapshotBySession = {
      's-e2e': { records: fullRecords, hasMore: false },
      's-b': { records: shortB.events.map(event => ({ type: 'event', event })), hasMore: false },
    }
    renderSession('s-e2e', 'a-1')
    await flushPassive()
    runRafs()
    await flushPassive()
    assert.ok(scrollerRef.current.hasAttribute('data-bt-virtual'), 'session A mounts virtualized')

    const delivKey = `deliverables:${delivSeq}`
    const delivEl = scrollerRef.current.querySelector(`[data-bt-vrow="${delivKey}"]`)
    assert.ok(delivEl, 'deliverables vrow mounted in tail')
    // Position deliverables right at the viewport top (top = -12) so the row above it (`user:270`)
    // is completely above viewport top (bottom < 0) and deliverables is the first visible anchor.
    scrollerRef.current.scrollTop = scrollerRef.current.scrollTop + delivEl.getBoundingClientRect().top + 12
    scrollerRef.current.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()

    renderSession('s-b', 'b-1')
    await flushPassive()
    const cachedDeliv = getCachedScrollPosition('s-e2e')
    assert.equal(cachedDeliv?.atBottom, false)
    assert.equal(cachedDeliv?.anchor?.kind, 'vrow')
    assert.equal(cachedDeliv?.anchor?.key, delivKey, 'saved anchor is non-message deliverables vrow')

    // 2. Return to evicted session A reloading a <=48-row non-virtualized tail (hasMore: true).
    // P1-29: must resolve deliverables via data-bt-row-key immediately with ZERO session-page RPCs!
    pageCalls.length = 0
    nextSnapshotBySession['s-e2e'] = { records: tailRecords, hasMore: true }
    renderSession('s-e2e', 'a-2')
    await flushPassive()
    runRafs()
    await flushPassive()
    assert.equal(scrollerRef.current.hasAttribute('data-bt-virtual'), false, 'reloaded <=48-row tail is non-virtualized')
    assert.equal(pageCalls.length, 0, `P1-29: non-message deliverables anchor must match in <=48-row tail with 0 session-page RPCs (got ${pageCalls.length})`)
    const restoredDeliv = scrollerRef.current.querySelector(`[data-bt-row-key="${delivKey}"]`)
    assert.ok(restoredDeliv)
    assert.ok(Math.abs(restoredDeliv.getBoundingClientRect().top - cachedDeliv.anchor.offset) <= 2, 'deliverables row restored to exact viewport offset')

    // 3. P1-26: Now simulate returning to long virtualized session A when cached scrollTop > 0 (e.g. 5000)
    // but the persisted anchor resolves to clamped=0 (row 0, moved=false while scroller.scrollTop is already 0!).
    // Deliver fullRecords so session A is virtualized and row 0 is at offset 0.
    // First cache a position with scrollTop > 0 and anchor on row 0 by switching away after a fake scroll cache:
    // Actually scroll to row 0 (scrollTop=0), verify cached anchor is row 0, then test returning when initialScrollTop > 0:
    // Even more direct: move to turn 1 user row (scrollTop=0) on fullRecords, then leave while scrollTop=5000?
    // Let's mount fullRecords at scrollTop=0 so row 0 is anchored, then reload with fewer top heights (or row 0 at 0
    // after activeMetrics initialized to >0 via cached scrollTop > 0).
    nextSnapshotBySession['s-e2e'] = { records: fullRecords, hasMore: false }
    renderSession('s-e2e', 'a-3')
    await flushPassive()
    runRafs()
    await flushPassive()
    // Scroll to row 0 with positive offset (scrollTop = 20 -> anchor row 0 offset = -20? No, scroll to top=0 with
    // row 0 at offset 0 -> scrollTop is 0; instead scroll to row 30 (~5000px), switch to B, then return to a
    // trimmed snapshot starting AT row 30 so row 30 now sits at offset 0 (clamped=0, !moved) while cached scrollTop=5000!).
    assert.ok(scrollerRef.current.hasAttribute('data-bt-virtual'))
    // Scroll to ~3600 so a mid-history row is captured with scrollTop > 2000.
    scrollerRef.current.scrollTop = 3600
    scrollerRef.current.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    renderSession('s-b', 'b-2')
    await flushPassive()
    const cachedMid = getCachedScrollPosition('s-e2e')
    assert.ok(cachedMid?.atBottom === false && cachedMid.scrollTop > 2000, `expected cached scrollTop > 2000: ${JSON.stringify(cachedMid)}`)
    assert.equal(cachedMid?.anchor?.kind, 'vrow')
    // Slice fullRecords starting AT the cached anchor's turn so the anchor now lives at offset 0
    // (still >48 rows so virtualized!), while cached scrollTop is still > 2000 -> activeMetrics.scrollTop > 2000
    // and resolveRestoreAnchor resolves to clamped=0 (moved=false)!
    const anchorSeq = Number(String(cachedMid.anchor.key).split(':').pop())
    const startRecIdx = Math.max(0, fullRecords.findIndex(r => r.event.seq >= anchorSeq) - 1)
    const shiftedRecords = fullRecords.slice(startRecIdx)
    assert.ok(shiftedRecords.length > 120, 'shifted snapshot still triggers virtualization (>48 rows)')
    nextSnapshotBySession['s-e2e'] = { records: shiftedRecords, hasMore: false }
    renderSession('s-e2e', 'a-4')
    await flushPassive()
    runRafs()
    await flushPassive()
    const blankTopSpacer = scrollerRef.current.querySelector('[data-bt-vspacer="top"]')
    assert.equal(Boolean(blankTopSpacer), false, 'P1-26: clamped=0 (!moved) restore must clear topSpacer instead of deadlocking at activeMetrics.scrollTop > 0')
    const matchedRow0 = scrollerRef.current.querySelector(`[data-bt-vrow="${cachedMid.anchor.key}"]`)
    assert.equal(Boolean(matchedRow0), true, 'P1-26: anchor row at offset 0 must be mounted in the DOM')
  } finally {
    clearScrollPositionCache()
    flushSync(() => { root.unmount() })
    host.remove()
    elProto.setAttribute = origSetAttr
    if (origScrollTopDesc) Object.defineProperty(elProto, 'scrollTop', origScrollTopDesc)
    if (origScrollHeightDesc) Object.defineProperty(elProto, 'scrollHeight', origScrollHeightDesc)
    if (origClientHeightDesc) Object.defineProperty(elProto, 'clientHeight', origClientHeightDesc)
    if (origClientWidthDesc) Object.defineProperty(elProto, 'clientWidth', origClientWidthDesc)
    elProto.getBoundingClientRect = origGetBCR
    if (!hadFirstElementChild) delete elProto.firstElementChild
    if (!hadNextElementSibling) delete elProto.nextElementSibling
    if (!hadIsConnected) delete elProto.isConnected
    if (!hadParentElement) delete elProto.parentElement
    if (!hadClosest) delete elProto.closest
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.ResizeObserver = prevRo
    globalThis.fetch = prevFetch
    globalThis.__vsFixCall = prevCall
  }
})

test('PR #4710 review: failedAnswers-only Learning card updates SessionTranscript virtual height reactively, and findAnchorElement matches live [data-bt-row-key] rows alongside [data-bt-vrow]', async () => {
  // Part A [P1]: Client-only failedAnswers Learning card keeps its turn-tail non-collapsed in SessionTranscript.
  const dom = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const log = makeTurnLog(30, { sessionId: 's-fail-learn' })
  const bot = { id: 's-fail-learn', name: 'Bot', sessionId: 's-fail-learn', parts: [] }
  const roster = {
    ready: true,
    bots: [bot],
    byId: { 's-fail-learn': bot },
    rooms: [],
    roomsById: {},
    prefs: {},
    learning: {},
    learningSettled: {},
  }
  const resolveAnchorRef = { current: null }
  const root = createRoot(dom.flow)
  const failedProposal = { id: 'lp-client-only', botId: 's-fail-learn', at: 1700000010500, name: 'failed-tip' }
  try {
    const render = () => flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-fail-learn',
        bot,
        roster,
        actions: { openSession() {}, openFile() {}, revealFolder() {}, noteTurnTime() {}, turnFacts: () => ({ turns: new Map() }), watchTurns: () => () => {} },
        scrollerRef: { current: dom.scroller },
        following: true,
        resolveAnchorRef,
        onDeferState: () => {},
        onTailHydrated: () => false,
      }))
    })
    render()
    dom.runRafs()
    await flushPassive()

    // Before failure: turn-tail:1 has no card and is collapsed (0 height).
    const before = resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:1', offset: 0 })
    assert.equal(before?.collapsed, true, 'empty turn-tail:1 starts collapsed')

    // Record client-only failed answer while roster.learning & learningSettled remain empty.
    flushSync(() => {
      recordFailedAnswer(failedProposal, Object.assign(new Error('network error'), { code: 'NETWORK' }))
    })
    await flushPassive()
    const afterFail = resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:1', offset: 0 })
    assert.equal(afterFail?.found, true, 'failedAnswers-only Learning card must keep turn-tail:1 resolvable (not collapsed)')
    assert.ok(Number.isFinite(afterFail?.top), 'turn-tail:1 must resolve to a finite scrollTop')

    // Clear failed answer -> SessionTranscript reacts and collapses empty turn-tail:1 again.
    flushSync(() => {
      clearFailedAnswer(failedProposal.id)
    })
    await flushPassive()
    const afterClear = resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:1', offset: 0 })
    assert.equal(afterClear?.collapsed, true, 'clearing failedAnswers restores collapsed state on empty turn-tail:1')
  } finally {
    clearFailedAnswer(failedProposal.id)
    flushSync(() => { root.unmount() })
    dom.cleanup()
  }

  // Part B [P2]: findAnchorElement in a virtualized DM (elements.length > 0) matches a live
  // non-message row carrying [data-bt-row-key] outside [data-bt-vrow], while never bypassing
  // a zero-height committed [data-bt-vrow] wrapper.
  const container = document.createElement('div')
  const committedVrow = document.createElement('div')
  committedVrow.setAttribute('data-bt-vrow', 'user:1')
  committedVrow.getBoundingClientRect = () => ({ top: 0, bottom: 80, height: 80, width: 600, left: 0, right: 600 })

  const collapsedVrow = document.createElement('div')
  collapsedVrow.setAttribute('data-bt-vrow', 'turn-tail:2')
  collapsedVrow.getBoundingClientRect = () => ({ top: 80, bottom: 80, height: 0, width: 600, left: 0, right: 600 })
  const collapsedInner = document.createElement('div')
  collapsedInner.setAttribute('data-bt-row-key', 'turn-tail:2')
  collapsedInner.getBoundingClientRect = () => ({ top: 80, bottom: 120, height: 40, width: 600, left: 0, right: 600 })
  collapsedVrow.appendChild(collapsedInner)

  const liveWrap = document.createElement('div')
  liveWrap.className = 'dsb-vrow'
  const liveTool = document.createElement('div')
  liveTool.setAttribute('data-bt-row-key', 'call:live-bash')
  liveTool.getBoundingClientRect = () => ({ top: 120, bottom: 320, height: 200, width: 600, left: 0, right: 600 })
  liveWrap.appendChild(liveTool)

  container.appendChild(committedVrow)
  container.appendChild(collapsedVrow)
  container.appendChild(liveWrap)

  // Patch closest on mini-dom nodes for `[data-bt-vrow]` check.
  for (const el of [collapsedInner, liveTool]) {
    el.closest = (sel) => {
      if (sel !== '[data-bt-vrow]') return null
      let cur = el
      while (cur) {
        if (cur.hasAttribute?.('data-bt-vrow')) return cur
        cur = cur.parentNode
      }
      return null
    }
  }

  assert.equal(
    findAnchorElement(container, { kind: 'vrow', key: 'call:live-bash', offset: 0 }),
    liveTool,
    'findAnchorElement must match live [data-bt-row-key] outside [data-bt-vrow] even when [data-bt-vrow] elements exist',
  )
  assert.equal(
    findAnchorElement(container, { kind: 'vrow', key: 'turn-tail:2', offset: 0 }),
    null,
    'findAnchorElement must not bypass a zero-height committed [data-bt-vrow] via an inner [data-bt-row-key]',
  )
})

test('PR #4710 R2 review: clearRestorePending prevents scrollTop=0 deadlock after async restore moves, and data-bt-row-session isolates cross-part non-message row-key anchors', async () => {
  // Part A [P1 — Antigravity]: After onTailHydrated returns 'pending' (setting restorePendingRef=true),
  // an async restore moving to scrollTop=1500 calls clearRestorePending() without re-rendering SessionTranscript.
  // Jumping straight to scrollTop=0 (e.g. Home key) must immediately clear topSpacer and mount row 0.
  const dom = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const root = createRoot(dom.flow)
  const scrollerRef = { current: dom.scroller }
  const followRef = { current: false }
  const resolveAnchorRef = { current: null }
  const log = makeTurnLog(45, { sessionId: 's-r2-pend' })
  const bot = { id: 's-r2-pend', name: 'Bot', sessionId: 's-r2-pend', parts: [] }
  const roster = { ready: true, bots: [bot], byId: { 's-r2-pend': bot }, rooms: [], roomsById: {}, prefs: {} }
  try {
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-r2-pend',
        bot,
        roster,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef,
        following: false,
        followRef,
        initialScrollTop: 4000,
        resolveAnchorRef,
        onDeferState: () => {},
        onTailHydrated: () => 'pending',
      }))
    })
    dom.runRafs()
    await flushPassive()
    // While restore is genuinely pending, topSpacer stays held at initialScrollTop=4000 even if scroller is at 0.
    assert.ok(dom.flow.querySelector('[data-bt-vspacer="top"]'), 'pending restore holds topSpacer before async settle')

    // Async restorePosition moves scroller to 4000 and clears restorePendingRef WITHOUT re-rendering SessionTranscript.
    dom.scroller.scrollTop = 4000
    resolveAnchorRef.current.clearRestorePending()
    dom.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    dom.runRafs()
    await flushPassive()

    // User now hits Home -> scroller.scrollTop jumps to 0 -> must NOT deadlock on blank topSpacer!
    dom.scroller.scrollTop = 0
    dom.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    dom.runRafs()
    await flushPassive()
    assert.equal(Boolean(dom.flow.querySelector('[data-bt-vspacer="top"]')), false, 'jumping to scrollTop=0 after clearRestorePending must clear topSpacer')
    assert.equal(Boolean(dom.flow.querySelector('[data-bt-vrow="user:2"]')), true, 'row 0 must mount at scrollTop=0')
  } finally {
    flushSync(() => { root.unmount() })
    dom.cleanup()
  }

  // Part B [P1 — Devin]: Cross-part non-message row-key anchor (turn-tail:1 in part-0 vs part-1)
  // carries data-bt-row-session and never falsely matches the current part's turn-tail:1.
  const domB = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const rootB = createRoot(domB.flow)
  const resolveB = { current: null }
  const logPart1 = makeTurnLog(30, { sessionId: 'part-1' })
  const botRoll = { id: 'bot-roll', name: 'Bot', sessionId: 'part-1', parts: ['part-0'] }
  const rosterRoll = {
    ready: true,
    bots: [botRoll],
    byId: { 'part-1': botRoll, 'part-0': botRoll },
    rooms: [],
    roomsById: {},
    prefs: {},
    btwCards: {
      'bot-roll': [{ id: 'btw-p1', partId: 'part-1', anchorSeq: 2, status: 'done', question: 'P1?', answer: 'Yes' }],
    },
  }
  const factsBySid = new Map()
  const factListeners = new Map()
  const emptyFacts = { turns: new Map(), openTurn: undefined, closingReplies: new Map(), userMessages: [] }
  const rollActions = {
    openSession() {},
    noteTurnTime() {},
    noteTurnFacts(sid, facts) {
      if (facts) factsBySid.set(sid, facts)
      else factsBySid.delete(sid)
      for (const fn of factListeners.get(sid) ?? []) fn()
    },
    turnFacts: sid => factsBySid.get(sid) ?? emptyFacts,
    watchTurns(sid, fn) {
      let set = factListeners.get(sid)
      if (!set) { set = new Set(); factListeners.set(sid, set) }
      set.add(fn)
      return () => { set.delete(fn) }
    },
  }
  try {
    flushSync(() => {
      rootB.render(h(SessionTranscript, {
        log: logPart1,
        sessionId: 'part-1',
        bot: botRoll,
        roster: rosterRoll,
        actions: rollActions,
        scrollerRef: { current: domB.scroller },
        following: false,
        followRef: { current: false },
        resolveAnchorRef: resolveB,
      }))
    })
    await flushPassive()
    domB.runRafs()
    await flushPassive()

    // Verify SessionTranscript stamps data-bt-row-session="part-1" on [data-bt-vrow].
    const curTurnTailVrow = domB.flow.querySelector('[data-bt-vrow="turn-tail:1"]')
    assert.ok(curTurnTailVrow, 'part-1 turn-tail:1 vrow mounted')
    assert.equal(curTurnTailVrow.getAttribute('data-bt-row-session'), 'part-1')

    // Build synthetic scroller containing BOTH current part-1 turn-tail:1 AND earlier part-0 turn-tail:1 inside .bt-earlier.
    const scroller = document.createElement('div')
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600, width: 600, left: 0, right: 600 })
    const flow = document.createElement('div')
    flow.setAttribute('data-bt-flow', '')
    scroller.appendChild(flow)

    const earlierWrap = document.createElement('div')
    earlierWrap.setAttribute('data-bt-vrow', 'part-start:0')
    earlierWrap.setAttribute('data-bt-row-session', 'part-1')
    const earlierFeed = document.createElement('div')
    earlierFeed.className = 'bt-earlier'
    const part0Tail = document.createElement('div')
    part0Tail.setAttribute('data-bt-row-key', 'turn-tail:1')
    part0Tail.setAttribute('data-bt-row-session', 'part-0')
    part0Tail.getBoundingClientRect = () => ({ top: 10, bottom: 130, height: 120, width: 600, left: 0, right: 600 })
    earlierFeed.appendChild(part0Tail)
    earlierWrap.appendChild(earlierFeed)

    const part1Tail = document.createElement('div')
    part1Tail.setAttribute('data-bt-vrow', 'turn-tail:1')
    part1Tail.setAttribute('data-bt-row-session', 'part-1')
    part1Tail.getBoundingClientRect = () => ({ top: 200, bottom: 320, height: 120, width: 600, left: 0, right: 600 })

    flow.appendChild(earlierWrap)
    flow.appendChild(part1Tail)

    // 1. captureScrollAnchor on part-0's non-message row captures rowSession='part-0'.
    const anchorPart0 = captureScrollAnchor(scroller)
    assert.equal(anchorPart0?.kind, 'vrow')
    assert.equal(anchorPart0?.key, 'turn-tail:1')
    assert.equal(anchorPart0?.rowSession, 'part-0', 'earlier-part non-message row must capture rowSession=part-0')

    // 2. While part-0 is loaded inside inline [data-bt-vrow] > .bt-earlier, findAnchorElement matches part-0 (NOT part-1).
    assert.equal(findAnchorElement(scroller, anchorPart0), part0Tail, 'findAnchorElement matches part-0 inside inline EarlierParts')

    // 3. Remove part-0 (simulating return to part-1 before EarlierParts loads part-0):
    // Neither findAnchorElement nor resolveRestoreAnchor on part-1 may falsely match part-1's turn-tail:1!
    earlierFeed.removeChild(part0Tail)
    assert.equal(findAnchorElement(scroller, anchorPart0), null, 'part-0 anchor must NOT collide with part-1 turn-tail:1 in DOM')
    assert.equal(resolveB.current?.(anchorPart0), null, 'part-0 anchor must NOT collide with part-1 turn-tail:1 in resolveRestoreAnchor')

    // 4. Current part-1 anchor still resolves cleanly to part-1's turn-tail:1.
    const anchorPart1 = { kind: 'vrow', key: 'turn-tail:1', rowSession: 'part-1', offset: 10 }
    assert.equal(findAnchorElement(scroller, anchorPart1), part1Tail)
    assert.equal(resolveB.current?.(anchorPart1)?.found, true)
  } finally {
    flushSync(() => { rootB.unmount() })
    domB.cleanup()
  }
})

test('PR #4710 R3 review: visible turn-tail ignores stale/transient 0px measurements, and LearningTurnTail reacts to failedAnswers without roster change', async () => {
  // Part A [P1]: resolveVirtualRowHeight never returns 0 for an expected-visible turn-tail.
  const turnTailRow = {
    kind: 'turn-tail',
    key: 'turn-tail:1',
    turn: 1,
    turnInfo: { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 3, time: 1020 } },
  }
  const visCtx = { classic: false, showThinking: false, roster: {}, sessionId: 's-r3', rooms: [], visibleTurnTails: new Set([1]) }
  const est = resolveVirtualRowHeight(turnTailRow, undefined, visCtx)
  assert.ok(est > 0)
  assert.equal(resolveVirtualRowHeight(turnTailRow, 0, visCtx), est, 'stale/transient 0px real height must fall back to non-zero estimate when turn-tail is visible')
  assert.equal(resolveVirtualRowHeight(turnTailRow, 240, visCtx), 240)

  // Path (b): empty turn-tail:1 mounts and caches 0px, then scrolls off-screen, then a BTW card attaches.
  const dom = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const root = createRoot(dom.flow)
  const resolveRef = { current: null }
  const log = makeTurnLog(35, { sessionId: 's-r3' })
  const bot = { id: 's-r3', name: 'Bot', sessionId: 's-r3', parts: [] }
  const rosterEmpty = { ready: true, bots: [bot], byId: { 's-r3': bot }, rooms: [], roomsById: {}, prefs: {}, btwCards: {} }
  const rosterWithBtw = {
    ...rosterEmpty,
    btwCards: { 's-r3': [{ id: 'btw-r3', partId: 's-r3', anchorSeq: 2, status: 'done', question: 'Later?', answer: 'Attached' }] },
  }
  const r3Actions = { openSession() {}, noteTurnTime() {}, turnFacts: () => ({ turns: new Map() }), watchTurns: () => () => {} }
  try {
    flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-r3',
        bot,
        roster: rosterEmpty,
        actions: r3Actions,
        scrollerRef: { current: dom.scroller },
        following: false,
        followRef: { current: false },
        resolveAnchorRef: resolveRef,
      }))
    })
    dom.runRafs()
    await flushPassive()
    // turn-tail:1 mounted empty -> measured 0px -> collapsed.
    assert.equal(resolveRef.current?.({ kind: 'vrow', key: 'turn-tail:1', rowSession: 's-r3', offset: 0 })?.collapsed, true)

    // Scroll to bottom so turn-tail:1 unmounts off-screen, then attach BTW card while off-screen.
    dom.scroller.scrollTop = dom.scroller.scrollHeight - 600
    dom.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    dom.runRafs()
    await flushPassive()
    assert.equal(Boolean(dom.flow.querySelector('[data-bt-vrow="turn-tail:1"]')), false, 'turn-tail:1 unmounted off-screen')

    flushSync(() => {
      root.render(h(SessionTranscript, {
        log,
        sessionId: 's-r3',
        bot,
        roster: rosterWithBtw,
        actions: r3Actions,
        scrollerRef: { current: dom.scroller },
        following: false,
        followRef: { current: false },
        resolveAnchorRef: resolveRef,
      }))
    })
    await flushPassive()
    const resolvedOffscreen = resolveRef.current?.({ kind: 'vrow', key: 'turn-tail:1', rowSession: 's-r3', offset: 0 })
    assert.equal(resolvedOffscreen?.found, true, `newly visible off-screen turn-tail must clear stale 0px and resolve: ${JSON.stringify(resolvedOffscreen)}`)
  } finally {
    flushSync(() => { root.unmount() })
    dom.cleanup()
  }

  // Path (a): transient 0px DOM height on commit 1 (e.g. Suspense fallback: null) must NOT cache 0
  // or cause commit 2's resolveRestoreAnchor to abort as collapsed.
  const domS = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120, rowHeights: new Map([['turn-tail:1', 0]]) })
  const rootS = createRoot(domS.flow)
  const resolveS = { current: null }
  const logS = makeTurnLog(35, { sessionId: 's-r3-suspense' })
  const botS = { id: 's-r3-suspense', name: 'Bot', sessionId: 's-r3-suspense', parts: [] }
  const rosterS = {
    ready: true,
    bots: [botS],
    byId: { 's-r3-suspense': botS },
    rooms: [],
    roomsById: {},
    prefs: {},
    btwCards: { 's-r3-suspense': [{ id: 'btw-s', partId: 's-r3-suspense', anchorSeq: 2, status: 'done', question: 'Q?', answer: 'A!' }] },
  }
  try {
    const renderS = () => flushSync(() => {
      rootS.render(h(SessionTranscript, {
        log: logS,
        sessionId: 's-r3-suspense',
        bot: botS,
        roster: rosterS,
        actions: r3Actions,
        scrollerRef: { current: domS.scroller },
        following: false,
        followRef: { current: false },
        resolveAnchorRef: resolveS,
      }))
    })
    renderS()
    domS.runRafs()
    await flushPassive()
    // Trigger a second commit while turn-tail:1 is still measuring 0px (Suspense still pending).
    renderS()
    domS.runRafs()
    await flushPassive()
    const resolvedSuspense = resolveS.current?.({ kind: 'vrow', key: 'turn-tail:1', rowSession: 's-r3-suspense', offset: 0 })
    assert.equal(resolvedSuspense?.found, true, `transient 0px during Suspense/pre-effect must never abort restore as collapsed: ${JSON.stringify(resolvedSuspense)}`)
  } finally {
    flushSync(() => { rootS.unmount() })
    domS.cleanup()
  }

  // Part B [P2]: LearningProposals (LearningTurnTail in ds-bot/src/client/learning-card.js) subscribes
  // to useFailedAnswersVersion() and re-renders immediately on recordFailedAnswer / clearFailedAnswer
  // without any roster change.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const rootL = createRoot(host)
  const botL = { id: 's-r3-learn', name: 'Bot', sessionId: 's-r3-learn', parts: [] }
  const staticRoster = { ready: true, bots: [botL], byId: { 's-r3-learn': botL }, rooms: [], roomsById: {}, learning: {}, learningSettled: {} }
  const turnInfo = { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 3, time: 1020 } }
  const facts = { turns: new Map([[1, turnInfo]]), openTurn: undefined }
  const proposal = { id: 'lp-r3-sibling', botId: 's-r3-learn', at: 1500, name: 'sibling-retry-skill', kind: 'skill', action: 'create', content: 'Verify fixes' }
  try {
    flushSync(() => {
      rootL.render(h(LearningTurnTail, {
        turn: turnInfo,
        sessionId: 's-r3-learn',
        rowKey: 'turn-tail:1',
        useRoster: sel => sel(staticRoster),
        actions: { turnFacts: () => facts, watchTurns: () => () => {}, learningAnswer: async () => ({}) },
      }))
    })
    assert.equal(Boolean(host.querySelector('.bt-learning-stack')), false, 'initially renders nothing when roster and failedAnswers are empty')

    flushSync(() => {
      recordFailedAnswer(proposal, Object.assign(new Error('network failure'), { code: 'NETWORK' }))
    })
    const stack = host.querySelector('.bt-learning-stack')
    assert.ok(stack, 'LearningTurnTail must re-render immediately when sibling calls recordFailedAnswer without roster change')
    assert.equal(stack.getAttribute('data-bt-row-key'), 'turn-tail:1')
    assert.equal(stack.getAttribute('data-bt-row-session'), 's-r3-learn')
    assert.ok(stack.textContent.includes('sibling-retry-skill'))

    flushSync(() => {
      clearFailedAnswer(proposal.id)
    })
    assert.equal(Boolean(host.querySelector('.bt-learning-stack')), false, 'LearningTurnTail must unmount immediately when clearFailedAnswer runs')
  } finally {
    clearFailedAnswer(proposal.id)
    flushSync(() => { rootL.unmount() })
    host.remove()
  }
})

test('PR #4710 R4 review: cancelling pending virtualized restore at scrollTop=0 via upward wheel clears topSpacer without poisoning anchor, and TurnTailRow emits distinct btw/learning row keys', async () => {
  // Part A [P1 — Neon XHigh]: Upward wheel (breakFollow -> clearPendingRestore) while a >250-event
  // virtualized DM is stuck at scrollTop=0 with activeMetrics.scrollTop=5000 (blank topSpacer) and
  // session-page failing/in-flight must immediately syncViewport (clearing topSpacer) and never save
  // a poisoned anchor from below the stale spacer.
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevRo = globalThis.ResizeObserver
  const prevFetch = globalThis.fetch
  const prevCall = globalThis.__vsFixCall

  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  let rafSeq = 1
  const rafQueue = new Map()
  globalThis.requestAnimationFrame = (cb) => { const id = rafSeq++; rafQueue.set(id, cb); return id }
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  const runRafs = () => {
    const pending = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of pending) cb(16)
  }
  globalThis.ResizeObserver = class MockRO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const elProto = Object.getPrototypeOf(host)
  const origGetBCR = elProto.getBoundingClientRect
  const hadFirstElementChild = 'firstElementChild' in elProto
  const hadNextElementSibling = 'nextElementSibling' in elProto
  const hadIsConnected = 'isConnected' in elProto
  const hadParentElement = 'parentElement' in elProto
  const hadClosest = 'closest' in elProto
  if (!hadFirstElementChild) {
    Object.defineProperty(elProto, 'firstElementChild', {
      get() { return this.childNodes?.find(n => n.nodeType === 1) ?? null },
      configurable: true,
    })
  }
  if (!hadNextElementSibling) {
    Object.defineProperty(elProto, 'nextElementSibling', {
      get() {
        const siblings = this.parentNode?.childNodes
        if (!siblings) return null
        const idx = siblings.indexOf(this)
        if (idx < 0) return null
        for (let i = idx + 1; i < siblings.length; i += 1) {
          if (siblings[i].nodeType === 1) return siblings[i]
        }
        return null
      },
      configurable: true,
    })
  }
  if (!hadParentElement) {
    Object.defineProperty(elProto, 'parentElement', {
      get() { return this.parentNode?.nodeType === 1 ? this.parentNode : null },
      configurable: true,
    })
  }
  if (!hadClosest) {
    elProto.closest = function (selector) {
      let cur = this
      while (cur && cur.nodeType === 1) {
        if (typeof cur.matches === 'function' && cur.matches(selector)) return cur
        const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector)
        if (attrMatch && cur.hasAttribute?.(attrMatch[1])) return cur
        cur = cur.parentNode
      }
      return null
    }
  }
  if (!hadIsConnected) {
    Object.defineProperty(elProto, 'isConnected', {
      get() {
        let n = this
        while (n.parentNode) n = n.parentNode
        return n === document || n === document.documentElement || n === document.body
      },
      configurable: true,
    })
  }

  const clientHeight = 600
  const scrollMap = new WeakMap()
  const scrollerOf = (el) => {
    let cur = el
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute?.('data-bt-scroll')) return cur
      cur = cur.parentNode
    }
    return null
  }
  const heightOfChild = (child) => {
    if (child.getAttribute?.('data-bt-vspacer')) {
      return Number.parseFloat(child.style?.height || child.style?.getPropertyValue?.('height') || '0') || 0
    }
    if (child.hasAttribute?.('data-bt-running')) return 0
    const vkey = child.getAttribute?.('data-bt-vrow')
    if (vkey) {
      const hasVisible = (child.childNodes?.length ?? 0) > 0 && !child.querySelector?.('[data-bt-empty]')
      return hasVisible ? 120 : 0
    }
    if (child.querySelector?.('[data-bt-empty]')) return 0
    return 120
  }
  const flowHeightOf = (scroller) => {
    const flow = scroller?.querySelector?.('[data-bt-flow]')
    if (!flow) return clientHeight
    let docY = 0
    for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return Math.max(clientHeight, docY)
  }
  const getScrollTop = (scroller) => {
    const raw = scrollMap.get(scroller) ?? 0
    return Math.max(0, Math.min(raw, Math.max(0, flowHeightOf(scroller) - clientHeight)))
  }
  elProto.getBoundingClientRect = function () {
    const scroller = scrollerOf(this)
    if (!scroller) return origGetBCR.call(this)
    if (this === scroller) return { top: 0, bottom: clientHeight, left: 0, right: 600, width: 600, height: clientHeight }
    const flow = scroller.querySelector?.('[data-bt-flow]')
    const curTop = getScrollTop(scroller)
    if (this === flow) return { top: -curTop, bottom: flowHeightOf(scroller) - curTop, left: 0, right: 600, width: 600, height: flowHeightOf(scroller) }
    let docY = 0
    for (let child = flow?.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (child === this || (typeof child.contains === 'function' && child.contains(this))) {
        return { top: docY - curTop, bottom: docY + hPx - curTop, left: 0, right: 600, width: 600, height: hPx }
      }
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return origGetBCR.call(this)
  }
  const origScrollTopDesc = Object.getOwnPropertyDescriptor(elProto, 'scrollTop')
  const origScrollHeightDesc = Object.getOwnPropertyDescriptor(elProto, 'scrollHeight')
  const origClientHeightDesc = Object.getOwnPropertyDescriptor(elProto, 'clientHeight')
  const origClientWidthDesc = Object.getOwnPropertyDescriptor(elProto, 'clientWidth')
  const origSetAttr = elProto.setAttribute
  elProto.setAttribute = function (name, value) {
    origSetAttr.call(this, name, value)
    if (name === 'data-bt-scroll') patchScroller(this)
    if (name === 'data-bt-flow' && !this.__flowPatched) {
      this.__flowPatched = true
      Object.defineProperty(this, 'clientWidth', { get: () => 600, configurable: true })
    }
  }
  const patchScroller = (node) => {
    if (!node || node.__patched) return
    node.__patched = true
    Object.defineProperty(node, 'scrollTop', {
      get: () => getScrollTop(node),
      set: (v) => { scrollMap.set(node, Math.max(0, Math.min(v, Math.max(0, flowHeightOf(node) - clientHeight)))) },
      configurable: true,
    })
    Object.defineProperty(node, 'scrollHeight', { get: () => flowHeightOf(node), configurable: true })
    Object.defineProperty(node, 'clientHeight', { get: () => clientHeight, configurable: true })
    Object.defineProperty(node, 'clientWidth', { get: () => 600, configurable: true })
    const flow = node.querySelector?.('[data-bt-flow]')
    if (flow && !flow.__flowPatched) {
      flow.__flowPatched = true
      Object.defineProperty(flow, 'clientWidth', { get: () => 600, configurable: true })
    }
  }

  // Full 80-turn session; tail window starts at turn 41 (40 turns = 80+ committed rows > 48 -> virtualized!)
  // while the cached anchor lives way earlier at turn 20 (missing from tail window -> triggers pending session-page).
  const fullRecords = []
  let seq = 1
  for (let turn = 1; turn <= 80; turn += 1) {
    const t0 = 1700000000000 + turn * 10000
    fullRecords.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: t0, data: { turn } } })
    fullRecords.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: t0 + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
    fullRecords.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: t0 + 20, data: { turn, step: 1, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
    fullRecords.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: t0 + 30, data: { turn, reason: { kind: 'completed' } } } })
  }
  const tailRecords = fullRecords.slice(160) // turns 41..80 (first user row seq = 162 -> key 'user:162')
  const firstTailUserKey = `user:${tailRecords[1].event.seq}`
  const shortB = makeTurnLog(3, { sessionId: 's-cancel-b' })

  let nextSnapshotBySession = {}
  let resolveHangingPage = null
  globalThis.__vsFixCall = async (endpoint) => {
    if (endpoint === 'session-page') {
      return new Promise(resolve => { resolveHangingPage = resolve })
    }
    return {}
  }
  globalThis.fetch = async (url) => {
    const parsed = new URL(url, 'http://localhost/')
    const id = parsed.searchParams.get('id')
    const spec = nextSnapshotBySession[id] ?? { records: [], hasMore: false }
    const cursor = spec.records.at(-1)?.event?.seq ?? 0
    const frame = { type: 'snapshot', header: { id, cwd: '/repo' }, records: spec.records, cursor, hasMore: spec.hasMore }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`))
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
  }

  clearScrollPositionCache()
  const root = createRoot(host)
  const scrollerRef = { current: null }
  const feed = { on: () => () => {} }
  const botA = { id: 's-cancel', name: 'BotA', sessionId: 's-cancel', parts: [] }
  const botB = { id: 's-cancel-b', name: 'BotB', sessionId: 's-cancel-b', parts: [] }
  const roster = {
    ready: true,
    bots: [botA, botB],
    byId: { 's-cancel': botA, 's-cancel-b': botB },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
    questions: {},
  }
  const hooks = {
    useRoster: pick => pick(roster),
    useUi: pick => pick({ messageJump: null, reactions: {}, visits: {} }),
    useSessionStatus: pick => pick(new Map()),
  }
  const actions = { openSession() {}, openFile() {}, revealFolder() {}, noteTurnTime() {}, noteLive() {} }
  const renderSession = (id, key = id) => {
    flushSync(() => {
      root.render(h(Transcript, {
        key,
        sessionId: id,
        activeSessionId: id,
        viewedSessionId: id,
        isRoom: false,
        isAgent: false,
        isClassic: false,
        bot: roster.byId[id],
        roster,
        actions,
        scrollerRef,
        hooks,
        feed,
        pending: [],
        transcriptPending: [],
        name: roster.byId[id].name,
      }))
    })
    patchScroller(scrollerRef.current)
  }

  try {
    // 1. Open full session A, scroll to ~5000px (around turn 20), switch to B so cache holds scrollTop ~5000 + turn-20 anchor.
    nextSnapshotBySession = {
      's-cancel': { records: fullRecords, hasMore: false },
      's-cancel-b': { records: shortB.events.map(event => ({ type: 'event', event })), hasMore: false },
    }
    renderSession('s-cancel', 'c-1')
    await flushPassive()
    runRafs()
    await flushPassive()
    scrollerRef.current.scrollTop = 5000
    scrollerRef.current.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    renderSession('s-cancel-b', 'cb-1')
    await flushPassive()
    const savedBefore = getCachedScrollPosition('s-cancel')
    assert.ok(savedBefore?.atBottom === false && savedBefore.scrollTop >= 4500, `expected cached scrollTop ~5000: ${JSON.stringify(savedBefore)}`)

    // 2. Return to evicted session A reloading tail (turns 41..80, hasMore: true) while session-page hangs.
    // initVirtualWindow seeds activeMetrics.scrollTop=5000 (blank topSpacer) while scroller.scrollTop stays 0.
    nextSnapshotBySession['s-cancel'] = { records: tailRecords, hasMore: true }
    renderSession('s-cancel', 'c-2')
    await flushPassive()
    runRafs()
    await flushPassive()
    assert.equal(scrollerRef.current.scrollTop, 0, 'scroller stays at 0 while restore is pending')
    assert.ok(scrollerRef.current.querySelector('[data-bt-vspacer="top"]'), 'pending restore initially mounts tall blank topSpacer')
    const poisonedRowBeforeCancel = scrollerRef.current.querySelector('[data-bt-vrow]')?.getAttribute('data-bt-vrow')
    assert.notEqual(poisonedRowBeforeCancel, firstTailUserKey, 'pre-cancel mounted rows sit below the stale 5000px spacer')

    // 3. User wheels UP at scrollTop=0 (no native scroll event fires!) -> breakFollow -> clearPendingRestore -> syncViewport!
    flushSync(() => {
      scrollerRef.current.dispatchEvent({ type: 'wheel', deltaY: -120, target: scrollerRef.current, bubbles: true })
    })
    await flushPassive()
    runRafs()
    await flushPassive()
    assert.equal(Boolean(scrollerRef.current.querySelector('[data-bt-vspacer="top"]')), false, 'P1: upward wheel cancel at scrollTop=0 must immediately clear blank topSpacer via syncViewport()')
    assert.equal(Boolean(scrollerRef.current.querySelector(`[data-bt-vrow="${firstTailUserKey}"]`)), true, 'P1: top loaded row must mount immediately after cancelling pending restore')

    // Switch away to B and verify cached scroll position is scrollTop=0 with top loaded row (NOT poisoned below-spacer row!).
    renderSession('s-cancel-b', 'cb-2')
    await flushPassive()
    const savedAfter = getCachedScrollPosition('s-cancel')
    assert.equal(savedAfter?.atBottom, false)
    assert.equal(savedAfter?.scrollTop, 0)
    assert.equal(savedAfter?.anchor?.key, firstTailUserKey, 'P1: saved anchor after cancel must be the top loaded row, never a poisoned below-spacer row')
  } finally {
    resolveHangingPage?.({ records: [], hasMore: false })
    clearScrollPositionCache()
    flushSync(() => { root.unmount() })
    host.remove()
    elProto.setAttribute = origSetAttr
    if (origScrollTopDesc) Object.defineProperty(elProto, 'scrollTop', origScrollTopDesc)
    if (origScrollHeightDesc) Object.defineProperty(elProto, 'scrollHeight', origScrollHeightDesc)
    if (origClientHeightDesc) Object.defineProperty(elProto, 'clientHeight', origClientHeightDesc)
    if (origClientWidthDesc) Object.defineProperty(elProto, 'clientWidth', origClientWidthDesc)
    elProto.getBoundingClientRect = origGetBCR
    if (!hadFirstElementChild) delete elProto.firstElementChild
    if (!hadNextElementSibling) delete elProto.nextElementSibling
    if (!hadIsConnected) delete elProto.isConnected
    if (!hadParentElement) delete elProto.parentElement
    if (!hadClosest) delete elProto.closest
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.ResizeObserver = prevRo
    globalThis.fetch = prevFetch
    globalThis.__vsFixCall = prevCall
  }

  // Part B [P2-3 — Helium]: Non-virtualized TurnTailRow with BOTH BTW + Learning cards emits distinct
  // `turn-tail:1:btw` and `turn-tail:1:learning` row keys (no duplicate data-bt-row-key) and matches both
  // exact and base `turn-tail:1` anchors in findAnchorElement.
  const domDual = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const rootDual = createRoot(domDual.flow)
  const logDual = makeTurnLog(3, { sessionId: 's-dual-tail' }) // <= 48 rows -> non-virtualized!
  const botDual = { id: 's-dual-tail', name: 'Bot', sessionId: 's-dual-tail', parts: [] }
  const rosterDual = {
    ready: true,
    bots: [botDual],
    byId: { 's-dual-tail': botDual },
    rooms: [],
    roomsById: {},
    prefs: {},
    btwCards: {
      's-dual-tail': [{ id: 'btw-dual', partId: 's-dual-tail', anchorSeq: 2, status: 'done', question: 'Dual Q?', answer: 'Dual A' }],
    },
    learning: {
      's-dual-tail': [{ id: 'learn-dual', botId: 's-dual-tail', at: 1700000010500, name: 'dual-skill', kind: 'skill', action: 'create', content: 'Rule' }],
    },
    learningSettled: {},
  }
  const dualFacts = new Map()
  const dualListeners = new Map()
  const emptyDual = { turns: new Map(), openTurn: undefined, closingReplies: new Map(), userMessages: [] }
  const dualActions = {
    openSession() {},
    noteTurnTime() {},
    learningAnswer: async () => ({}),
    noteTurnFacts(sid, facts) {
      if (facts) dualFacts.set(sid, facts)
      else dualFacts.delete(sid)
      for (const fn of dualListeners.get(sid) ?? []) fn()
    },
    turnFacts: sid => dualFacts.get(sid) ?? emptyDual,
    watchTurns(sid, fn) {
      let set = dualListeners.get(sid)
      if (!set) { set = new Set(); dualListeners.set(sid, set) }
      set.add(fn)
      return () => { set.delete(fn) }
    },
  }
  try {
    flushSync(() => {
      rootDual.render(h(SessionTranscript, {
        log: logDual,
        sessionId: 's-dual-tail',
        bot: botDual,
        roster: rosterDual,
        actions: dualActions,
        scrollerRef: { current: domDual.scroller },
        following: false,
        followRef: { current: false },
      }))
    })
    await flushPassive()
    domDual.runRafs()
    await flushPassive()

    const tailNodes = [...domDual.flow.querySelectorAll('[data-bt-row-key]')].filter(el => el.getAttribute('data-bt-row-key').startsWith('turn-tail:1'))
    const tailKeys = tailNodes.map(el => el.getAttribute('data-bt-row-key'))
    assert.deepEqual(tailKeys, ['turn-tail:1:btw', 'turn-tail:1:learning'], 'BTW and Learning stacks must emit distinct data-bt-row-key values')
    assert.equal(new Set(tailKeys).size, tailKeys.length, 'no duplicate data-bt-row-key values on sibling stacks')
    assert.equal(findAnchorElement(domDual.scroller, { kind: 'vrow', key: 'turn-tail:1', rowSession: 's-dual-tail', offset: 0 })?.getAttribute('data-bt-row-key'), 'turn-tail:1:btw')
    assert.equal(findAnchorElement(domDual.scroller, { kind: 'vrow', key: 'turn-tail:1:learning', rowSession: 's-dual-tail', offset: 0 })?.getAttribute('data-bt-row-key'), 'turn-tail:1:learning')
  } finally {
    flushSync(() => { rootDual.unmount() })
    domDual.cleanup()
  }
})

test('PR #4710 R5 review: downward jump across bottomSpacer refreshes negative-offset anchor, LearningTurnTail.onResolved clears outside updater, and syncViewport skips stale pre-sync anchor', async () => {
  // Part A [P1 — Neon XHigh]: Starting near top of a virtualized DM (rows 0..20 mounted above
  // bottomSpacer) and jumping downward to scrollTop=5000 fires synchronous onScroll before rAF,
  // caching an off-screen `last` anchor (offset < 0). Once rAF mounts rows around 5000,
  // syncScrollAfterHydration must refresh BOTH lastVisibleSnapshotRef and scrollPositionCache
  // to a mounted visible row so switching away and back restores near 5000 (not near top).
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevRo = globalThis.ResizeObserver
  const prevFetch = globalThis.fetch
  const prevCall = globalThis.__vsFixCall

  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  let rafSeq = 1
  const rafQueue = new Map()
  globalThis.requestAnimationFrame = (cb) => { const id = rafSeq++; rafQueue.set(id, cb); return id }
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  const runRafs = () => {
    const pending = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of pending) cb(16)
  }
  globalThis.ResizeObserver = class MockRO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const elProto = Object.getPrototypeOf(host)
  const origGetBCR = elProto.getBoundingClientRect
  const hadFirstElementChild = 'firstElementChild' in elProto
  const hadNextElementSibling = 'nextElementSibling' in elProto
  const hadIsConnected = 'isConnected' in elProto
  const hadParentElement = 'parentElement' in elProto
  const hadClosest = 'closest' in elProto
  if (!hadFirstElementChild) {
    Object.defineProperty(elProto, 'firstElementChild', {
      get() { return this.childNodes?.find(n => n.nodeType === 1) ?? null },
      configurable: true,
    })
  }
  if (!hadNextElementSibling) {
    Object.defineProperty(elProto, 'nextElementSibling', {
      get() {
        const siblings = this.parentNode?.childNodes
        if (!siblings) return null
        const idx = siblings.indexOf(this)
        if (idx < 0) return null
        for (let i = idx + 1; i < siblings.length; i += 1) {
          if (siblings[i].nodeType === 1) return siblings[i]
        }
        return null
      },
      configurable: true,
    })
  }
  if (!hadParentElement) {
    Object.defineProperty(elProto, 'parentElement', {
      get() { return this.parentNode?.nodeType === 1 ? this.parentNode : null },
      configurable: true,
    })
  }
  if (!hadClosest) {
    elProto.closest = function (selector) {
      let cur = this
      while (cur && cur.nodeType === 1) {
        if (typeof cur.matches === 'function' && cur.matches(selector)) return cur
        const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector)
        if (attrMatch && cur.hasAttribute?.(attrMatch[1])) return cur
        cur = cur.parentNode
      }
      return null
    }
  }
  if (!hadIsConnected) {
    Object.defineProperty(elProto, 'isConnected', {
      get() {
        let n = this
        while (n.parentNode) n = n.parentNode
        return n === document || n === document.documentElement || n === document.body
      },
      configurable: true,
    })
  }

  const clientHeight = 600
  const scrollMap = new WeakMap()
  const scrollerOf = (el) => {
    let cur = el
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute?.('data-bt-scroll')) return cur
      cur = cur.parentNode
    }
    return null
  }
  const heightOfChild = (child) => {
    if (child.getAttribute?.('data-bt-vspacer')) {
      return Number.parseFloat(child.style?.height || child.style?.getPropertyValue?.('height') || '0') || 0
    }
    if (child.hasAttribute?.('data-bt-running')) return 0
    const vkey = child.getAttribute?.('data-bt-vrow')
    if (vkey) {
      const hasVisible = (child.childNodes?.length ?? 0) > 0 && !child.querySelector?.('[data-bt-empty]')
      return hasVisible ? 120 : 0
    }
    if (child.querySelector?.('[data-bt-empty]')) return 0
    return 120
  }
  const flowHeightOf = (scroller) => {
    const flow = scroller?.querySelector?.('[data-bt-flow]')
    if (!flow) return clientHeight
    let docY = 0
    for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return Math.max(clientHeight, docY)
  }
  const getScrollTop = (scroller) => {
    const raw = scrollMap.get(scroller) ?? 0
    return Math.max(0, Math.min(raw, Math.max(0, flowHeightOf(scroller) - clientHeight)))
  }
  elProto.getBoundingClientRect = function () {
    const scroller = scrollerOf(this)
    if (!scroller) return origGetBCR.call(this)
    if (this === scroller) return { top: 0, bottom: clientHeight, left: 0, right: 600, width: 600, height: clientHeight }
    const flow = scroller.querySelector?.('[data-bt-flow]')
    const curTop = getScrollTop(scroller)
    if (this === flow) return { top: -curTop, bottom: flowHeightOf(scroller) - curTop, left: 0, right: 600, width: 600, height: flowHeightOf(scroller) }
    let docY = 0
    for (let child = flow?.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (child === this || (typeof child.contains === 'function' && child.contains(this))) {
        return { top: docY - curTop, bottom: docY + hPx - curTop, left: 0, right: 600, width: 600, height: hPx }
      }
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return origGetBCR.call(this)
  }
  const origScrollTopDesc = Object.getOwnPropertyDescriptor(elProto, 'scrollTop')
  const origScrollHeightDesc = Object.getOwnPropertyDescriptor(elProto, 'scrollHeight')
  const origClientHeightDesc = Object.getOwnPropertyDescriptor(elProto, 'clientHeight')
  const origClientWidthDesc = Object.getOwnPropertyDescriptor(elProto, 'clientWidth')
  const origSetAttr = elProto.setAttribute
  elProto.setAttribute = function (name, value) {
    origSetAttr.call(this, name, value)
    if (name === 'data-bt-scroll') patchScroller(this)
    if (name === 'data-bt-flow' && !this.__flowPatched) {
      this.__flowPatched = true
      Object.defineProperty(this, 'clientWidth', { get: () => 600, configurable: true })
    }
  }
  const patchScroller = (node) => {
    if (!node || node.__patched) return
    node.__patched = true
    Object.defineProperty(node, 'scrollTop', {
      get: () => getScrollTop(node),
      set: (v) => { scrollMap.set(node, Math.max(0, Math.min(v, Math.max(0, flowHeightOf(node) - clientHeight)))) },
      configurable: true,
    })
    Object.defineProperty(node, 'scrollHeight', { get: () => flowHeightOf(node), configurable: true })
    Object.defineProperty(node, 'clientHeight', { get: () => clientHeight, configurable: true })
    Object.defineProperty(node, 'clientWidth', { get: () => 600, configurable: true })
    const flow = node.querySelector?.('[data-bt-flow]')
    if (flow && !flow.__flowPatched) {
      flow.__flowPatched = true
      Object.defineProperty(flow, 'clientWidth', { get: () => 600, configurable: true })
    }
  }

  const fullRecords = []
  let seq = 1
  for (let turn = 1; turn <= 80; turn += 1) {
    const t0 = 1700000000000 + turn * 10000
    fullRecords.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: t0, data: { turn } } })
    fullRecords.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: t0 + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
    fullRecords.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: t0 + 20, data: { turn, step: 1, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
    fullRecords.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: t0 + 30, data: { turn, reason: { kind: 'completed' } } } })
  }
  const shortB = makeTurnLog(3, { sessionId: 's-r5-b' })
  const snapshots = {
    's-r5-down': { records: fullRecords, hasMore: false },
    's-r5-b': { records: shortB.events.map(event => ({ type: 'event', event })), hasMore: false },
  }
  globalThis.__vsFixCall = async () => ({})
  globalThis.fetch = async (url) => {
    const id = new URL(url, 'http://localhost/').searchParams.get('id')
    const spec = snapshots[id] ?? { records: [], hasMore: false }
    const cursor = spec.records.at(-1)?.event?.seq ?? 0
    const frame = { type: 'snapshot', header: { id, cwd: '/repo' }, records: spec.records, cursor, hasMore: spec.hasMore }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`))
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
  }

  clearScrollPositionCache()
  const root = createRoot(host)
  const scrollerRef = { current: null }
  const feed = { on: () => () => {} }
  const botA = { id: 's-r5-down', name: 'BotA', sessionId: 's-r5-down', parts: [] }
  const botB = { id: 's-r5-b', name: 'BotB', sessionId: 's-r5-b', parts: [] }
  const roster = {
    ready: true,
    bots: [botA, botB],
    byId: { 's-r5-down': botA, 's-r5-b': botB },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
    questions: {},
  }
  const hooks = {
    useRoster: pick => pick(roster),
    useUi: pick => pick({ messageJump: null, reactions: {}, visits: {} }),
    useSessionStatus: pick => pick(new Map()),
  }
  const actions = { openSession() {}, openFile() {}, revealFolder() {}, noteTurnTime() {}, noteLive() {} }
  const renderSession = (id, key = id) => {
    flushSync(() => {
      root.render(h(Transcript, {
        key,
        sessionId: id,
        activeSessionId: id,
        viewedSessionId: id,
        isRoom: false,
        isAgent: false,
        isClassic: false,
        bot: roster.byId[id],
        roster,
        actions,
        scrollerRef,
        hooks,
        feed,
        pending: [],
        transcriptPending: [],
        name: roster.byId[id].name,
      }))
    })
    patchScroller(scrollerRef.current)
  }

  try {
    // 1. Mount session A, scroll to top (scrollTop = 0) so rows 0..~20 are mounted above a tall bottomSpacer.
    renderSession('s-r5-down', 'r5-1')
    await flushPassive()
    runRafs()
    await flushPassive()
    scrollerRef.current.scrollTop = 0
    scrollerRef.current.dispatchEvent({ type: 'scroll', bubbles: false })
    runRafs()
    await flushPassive()
    assert.ok(scrollerRef.current.querySelector('[data-bt-vspacer="bottom"]'), 'top slice must have a tall bottomSpacer')

    // 2. Jump downward across bottomSpacer to scrollTop = 5000 and dispatch synchronous scroll BEFORE rAF.
    scrollerRef.current.scrollTop = 5000
    scrollerRef.current.dispatchEvent({ type: 'scroll', bubbles: false })
    const preRafCached = getCachedScrollPosition('s-r5-down')
    assert.ok(
      preRafCached?.anchor && preRafCached.anchor.offset < -500,
      `pre-rAF downward jump must capture off-screen last fallback anchor with negative offset: ${JSON.stringify(preRafCached)}`,
    )

    // 3. Run rAF so virtual slice mounts rows around scrollTop = 5000 and syncScrollAfterHydration runs.
    runRafs()
    await flushPassive()
    const postRafCached = getCachedScrollPosition('s-r5-down')
    assert.ok(postRafCached?.anchor, 'post-rAF cached anchor must exist')
    const mountedVrows = [...scrollerRef.current.querySelectorAll('[data-bt-vrow]')].map(el => el.getAttribute('data-bt-vrow'))
    assert.notEqual(
      postRafCached.anchor.key,
      preRafCached.anchor.key,
      `P1: stale top-slice negative-offset anchor must be replaced after downward hydration (scrollTop=${scrollerRef.current.scrollTop}, pre=${JSON.stringify(preRafCached)}, post=${JSON.stringify(postRafCached)}, mounted=${mountedVrows.slice(0, 4)}..${mountedVrows.slice(-4)})`,
    )
    const visibleEl = findAnchorElement(scrollerRef.current, postRafCached.anchor)
    assert.ok(visibleEl, 'P1: refreshed cached anchor must be mounted in the DOM')
    const visRect = visibleEl.getBoundingClientRect()
    assert.ok(visRect.bottom > 0 && visRect.top < clientHeight, `P1: refreshed cached anchor must intersect viewport (rect=${JSON.stringify(visRect)})`)

    // 4. Switch away to B and back to A: restored scrollTop must stay near 5000 (never jump back up!).
    renderSession('s-r5-b', 'r5-b1')
    await flushPassive()
    const afterSwitchCached = getCachedScrollPosition('s-r5-down')
    assert.equal(afterSwitchCached?.anchor?.key, postRafCached.anchor.key, 'P1: switch-away save must preserve refreshed visible anchor')
    renderSession('s-r5-down', 'r5-2')
    await flushPassive()
    runRafs()
    await flushPassive()
    assert.ok(
      Math.abs(scrollerRef.current.scrollTop - 5000) <= 150,
      `P1: returning after downward jump must restore near 5000 (got ${scrollerRef.current.scrollTop})`,
    )
  } finally {
    clearScrollPositionCache()
    flushSync(() => { root.unmount() })
    host.remove()
    elProto.setAttribute = origSetAttr
    if (origScrollTopDesc) Object.defineProperty(elProto, 'scrollTop', origScrollTopDesc)
    if (origScrollHeightDesc) Object.defineProperty(elProto, 'scrollHeight', origScrollHeightDesc)
    if (origClientHeightDesc) Object.defineProperty(elProto, 'clientHeight', origClientHeightDesc)
    if (origClientWidthDesc) Object.defineProperty(elProto, 'clientWidth', origClientWidthDesc)
    elProto.getBoundingClientRect = origGetBCR
    if (!hadFirstElementChild) delete elProto.firstElementChild
    if (!hadNextElementSibling) delete elProto.nextElementSibling
    if (!hadIsConnected) delete elProto.isConnected
    if (!hadParentElement) delete elProto.parentElement
    if (!hadClosest) delete elProto.closest
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.ResizeObserver = prevRo
    globalThis.fetch = prevFetch
    globalThis.__vsFixCall = prevCall
  }

  // Part B [P2 — Neon XHigh]: LearningProposals.onResolved calls clearFailedAnswer(id) outside the
  // React setFailed updater so sibling subscribers update cleanly without firing during render.
  const hostL = document.createElement('div')
  document.body.appendChild(hostL)
  const rootL = createRoot(hostL)
  const botL = { id: 's-r5-learn', name: 'Bot', sessionId: 's-r5-learn', parts: [] }
  const staticRoster = { ready: true, bots: [botL], byId: { 's-r5-learn': botL }, rooms: [], roomsById: {}, learning: {}, learningSettled: {} }
  const turnInfo = { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 3, time: 1020 } }
  const facts = { turns: new Map([[1, turnInfo]]), openTurn: undefined }
  const proposal = { id: 'lp-r5-resolve', botId: 's-r5-learn', at: 1500, name: 'resolve-outside-updater', kind: 'skill', action: 'create', content: 'Clean clear' }
  const origConsoleError = console.error
  const reactErrors = []
  console.error = (...args) => { reactErrors.push(args.map(String).join(' ')) }
  let notifyCount = 0
  const unsub = subscribeFailedAnswers(() => { notifyCount += 1 })
  try {
    recordFailedAnswer(proposal, Object.assign(new Error('network failure'), { code: 'NETWORK' }))
    assert.equal(failedAnswers.has(proposal.id), true)
    notifyCount = 0
    flushSync(() => {
      rootL.render(h('div', null,
        h(LearningTurnTail, {
          key: 'a',
          turn: turnInfo,
          sessionId: 's-r5-learn',
          rowKey: 'turn-tail:1',
          useRoster: sel => sel(staticRoster),
          actions: { turnFacts: () => facts, watchTurns: () => () => {}, learningAnswer: async () => ({ ok: true }) },
        }),
        h(LearningTurnTail, {
          key: 'b',
          turn: turnInfo,
          sessionId: 's-r5-learn',
          rowKey: 'turn-tail:1',
          useRoster: sel => sel(staticRoster),
          actions: { turnFacts: () => facts, watchTurns: () => () => {}, learningAnswer: async () => ({ ok: true }) },
        }),
      ))
    })
    assert.equal(hostL.querySelectorAll('.bt-learning-stack').length, 2, 'both sibling LearningTurnTails render failed proposal')
    const approveBtn = hostL.querySelector('.bt-learning-approve')
    assert.ok(approveBtn, 'Approve button mounted')
    flushSync(() => { approveBtn.dispatchEvent({ type: 'click', bubbles: true }) })
    await flushPassive()
    await flushPassive()
    assert.equal(failedAnswers.has(proposal.id), false, 'P2: onResolved must clear failedAnswers')
    assert.ok(notifyCount >= 1, 'P2: clearFailedAnswer must notify sibling subscribers')
    assert.equal(hostL.querySelectorAll('.bt-learning-stack').length, 0, 'P2: both sibling LearningTurnTails unmount cleanly')
    assert.equal(
      reactErrors.some(msg => msg.includes('Cannot update a component') && msg.includes('while rendering a different component')),
      false,
      `P2: must never trigger React setState-during-render error (got: ${reactErrors.join(' | ')})`,
    )
  } finally {
    unsub()
    console.error = origConsoleError
    clearFailedAnswer(proposal.id)
    flushSync(() => { rootL.unmount() })
    hostL.remove()
  }

  // Part C [P2 — Helium XHigh]: Calling resolveRestoreAnchor.syncViewport() during onTailHydrated
  // against a stale topSpacer skips capturing a pre-sync anchorRef.current so the synced commit
  // never applies bogus anchor drift against a pre-sync row below topSpacer.
  const rowHeights = new Map()
  const domC = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120, rowHeights })
  const rootC = createRoot(domC.flow)
  const resolveC = { current: null }
  const logC = makeTurnLog(35, { sessionId: 's-r5-sync' })
  const botC = { id: 's-r5-sync', name: 'Bot', sessionId: 's-r5-sync', parts: [] }
  const rosterC = { ready: true, bots: [botC], byId: { 's-r5-sync': botC }, rooms: [], roomsById: {}, prefs: {} }
  let hydratedCalls = 0
  try {
    flushSync(() => {
      rootC.render(h(SessionTranscript, {
        log: logC,
        sessionId: 's-r5-sync',
        bot: botC,
        roster: rosterC,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef: { current: domC.scroller },
        following: false,
        followRef: { current: false },
        initialScrollTop: 500,
        resolveAnchorRef: resolveC,
        onDeferState: () => {},
        onTailHydrated: (virtualized) => {
          hydratedCalls += 1
          // First hydrated commit has stale activeMetrics.scrollTop=500 while scroller.scrollTop=0
          // (simulating restorePosition resolving to 0 with !moved and calling syncViewport).
          if (virtualized && hydratedCalls === 1) {
            resolveC.current?.syncViewport?.()
            // Mutate row height of a row below topSpacer so any stale pre-sync anchor capture
            // would produce a non-zero anchor drift on the synced commit.
            rowHeights.set('user:2', 260)
            return true
          }
          return false
        },
      }))
    })
    domC.runRafs()
    await flushPassive()
    assert.equal(domC.scroller.scrollTop, 0, 'P2: synced commit after syncViewport() must stay at scrollTop=0 without bogus drift from a stale pre-sync anchor')
    assert.equal(Boolean(domC.flow.querySelector('[data-bt-vspacer="top"]')), false, 'P2: topSpacer cleared after syncViewport()')
  } finally {
    flushSync(() => { rootC.unmount() })
    domC.cleanup()
  }

  // Part D [P2 — Helium/klarkxy]: rowSessionOf inside .bt-earlier must NOT inherit the outer
  // part-start wrapper's data-bt-row-session when an earlier-part child lacks its own attribute.
  const scrollerE = document.createElement('div')
  scrollerE.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600, width: 600, left: 0, right: 600 })
  const flowE = document.createElement('div')
  flowE.setAttribute('data-bt-flow', '')
  scrollerE.appendChild(flowE)
  const earlierWrapE = document.createElement('div')
  earlierWrapE.setAttribute('data-bt-vrow', 'part-start:0')
  earlierWrapE.setAttribute('data-bt-row-session', 'part-1')
  const earlierFeedE = document.createElement('div')
  earlierFeedE.className = 'bt-earlier'
  const unattributedChild = document.createElement('div')
  unattributedChild.setAttribute('data-bt-row-key', 'turn-tail:1')
  unattributedChild.getBoundingClientRect = () => ({ top: 20, bottom: 140, height: 120, width: 600, left: 0, right: 600 })
  earlierFeedE.appendChild(unattributedChild)
  earlierWrapE.appendChild(earlierFeedE)
  flowE.appendChild(earlierWrapE)
  const capturedE = captureScrollAnchor(scrollerE)
  assert.equal(capturedE?.kind, 'vrow')
  assert.equal(capturedE?.key, 'turn-tail:1')
  assert.equal(capturedE?.rowSession, undefined, 'unattributed .bt-earlier child must never inherit outer part-start rowSession=part-1')
  assert.equal(
    findAnchorElement(scrollerE, { kind: 'vrow', key: 'turn-tail:1', rowSession: 'part-1', offset: 0 }),
    null,
    'part-1 anchor must not match an unattributed .bt-earlier child row',
  )

  // Part E [P2 — Helium]: reenteringVirtual (forceFullMount: true -> false) clamps negative
  // anchorVp to -(rowSpan - 1) so an unmeasured tall row (measured height >> estimate) stays
  // mounted in the opening virtual slice instead of being pushed out of range.
  const tallHeights = new Map([['event:23', 4200], ['assistant:23', 4200]])
  const domTall = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 100, rowHeights: tallHeights })
  const rootTall = createRoot(domTall.flow)
  const logTall = makeTurnLog(35, { sessionId: 's-r6-tall-reenter' }) // 70 visible rows > 48
  const botTall = { id: 's-r6-tall-reenter', name: 'Bot', sessionId: 's-r6-tall-reenter', parts: [] }
  const rosterTall = { ready: true, bots: [botTall], byId: { 's-r6-tall-reenter': botTall }, rooms: [], roomsById: {}, prefs: {} }
  const renderTall = (forceFullMount) => flushSync(() => {
    rootTall.render(h(SessionTranscript, {
      log: logTall,
      sessionId: 's-r6-tall-reenter',
      bot: botTall,
      roster: rosterTall,
      actions: { openSession() {}, noteTurnTime() {} },
      scrollerRef: { current: domTall.scroller },
      following: false,
      followRef: { current: false },
      forceFullMount,
    }))
  })
  try {
    // 1. Mount in full-mount mode (virtualActive = false, no measured heights cached for assistant:23).
    renderTall(true)
    await flushPassive()
    const tallRow = domTall.flow.querySelector('[data-bt-message-id="event:23"]')
    assert.ok(tallRow, 'tall row mounted in full-mount mode')
    // Scroll deep inside the 4200px tall row (viewportTop = -3500, far deeper than its ~73px estimate!).
    const tallRectBefore = tallRow.getBoundingClientRect()
    domTall.scroller.scrollTop = Math.round(domTall.scroller.scrollTop + tallRectBefore.top + 3500)
    domTall.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    await flushPassive()

    // 2. Release forceFullMount (virtualActive: false -> true): clamping anchorVp keeps assistant:23 mounted!
    renderTall(false)
    domTall.runRafs()
    await flushPassive()
    assert.ok(
      domTall.flow.querySelector('[data-bt-vrow="assistant:23"]'),
      'reenteringVirtual must clamp negative anchorVp so an unmeasured 4200px tall row stays mounted inside the opening virtual slice',
    )
  } finally {
    flushSync(() => { rootTall.unmount() })
    domTall.cleanup()
  }
})

test('PR #4710 R7 review: prepend with cached heights never double-applies prependShift before paint, external bot/stale removes LearningTurnTail without split-brain, syncViewport returns willUpdate, and missing turnFacts gates visibleTurnTails', async () => {
  // Part A [P1 — Neon XHigh]: When prepending older rows into a virtualized DM whose mounted rows
  // already have cached heights (`heightsDirtyRef === false`), Render 2 (synchronously triggered by
  // `setViewportMetrics({ scrollTop: oldTop + D })`) must NOT double-add `pendingPrependShiftRef`
  // (`oldTop + 2*D`) and unmount the anchored visible rows before paint / rAF.
  const dom = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const root = createRoot(dom.flow)
  const buildLogRange = (startTurn, endTurn, sessionId) => {
    const records = []
    for (let turn = startTurn; turn <= endTurn; turn += 1) {
      const baseSeq = (turn - 1) * 4 + 1
      const t0 = 1700000000000 + turn * 10000
      records.push({ type: 'event', event: { type: 'turn/start', seq: baseSeq, time: t0, data: { turn } } })
      records.push({ type: 'event', event: { type: 'user/message', seq: baseSeq + 1, time: t0 + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
      records.push({ type: 'event', event: { type: 'assistant/message', seq: baseSeq + 2, time: t0 + 20, data: { turn, step: 1, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
      records.push({ type: 'event', event: { type: 'turn/end', seq: baseSeq + 3, time: t0 + 30, data: { turn, reason: { kind: 'completed' } } } })
    }
    return applyFrame(emptyLog(), { type: 'snapshot', header: { id: sessionId, cwd: '/repo' }, records, cursor: records.at(-1).event.seq, hasMore: false }).log
  }
  const tailLog = buildLogRange(41, 80, 's-r7-prepend')
  const fullLog = buildLogRange(1, 80, 's-r7-prepend')
  const bot = { id: 's-r7-prepend', name: 'Bot', sessionId: 's-r7-prepend', parts: [] }
  const roster = { ready: true, bots: [bot], byId: { 's-r7-prepend': bot }, rooms: [], roomsById: {}, prefs: {} }
  const renderLog = curLog => flushSync(() => {
    root.render(h(SessionTranscript, {
      log: curLog,
      sessionId: 's-r7-prepend',
      bot,
      roster,
      actions: { openSession() {}, noteTurnTime() {} },
      scrollerRef: { current: dom.scroller },
      following: false,
      followRef: { current: false },
    }))
  })
  try {
    // 1. Mount tail window (turns 41..80), scroll to mid-tail (~2000px), and settle ALL measurements
    // so `heightsDirtyRef.current === false` before the prepend arrives.
    renderLog(tailLog)
    dom.runRafs()
    await flushPassive()
    dom.scroller.scrollTop = 2000
    dom.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    dom.runRafs()
    await flushPassive()
    dom.runRafs()
    await flushPassive()

    const visibleBefore = [...dom.flow.querySelectorAll('[data-bt-vrow]')].find((el) => {
      const r = el.getBoundingClientRect()
      return r.height > 0 && r.bottom > 0 && r.top < 600
    })
    assert.ok(visibleBefore, 'anchored visible row must be mounted before prepend')
    const anchorKey = visibleBefore.getAttribute('data-bt-vrow')
    const anchorTopBefore = visibleBefore.getBoundingClientRect().top
    const scrollTopBefore = dom.scroller.scrollTop

    // 2. Prepend turns 1..40 (80 visible rows!) synchronously WITHOUT running rAF yet.
    // Render 1 + synchronous Render 2 (from setViewportMetrics in useLayoutEffect) both run inside flushSync.
    renderLog(fullLog)
    const afterPrependEl = dom.flow.querySelector(`[data-bt-vrow="${anchorKey}"]`)
    assert.ok(
      afterPrependEl,
      `P1: anchored row ${anchorKey} must stay mounted immediately after synchronous Render 2 (before rAF); scrollTop moved ${scrollTopBefore} -> ${dom.scroller.scrollTop}`,
    )
    const anchorTopAfter = afterPrependEl.getBoundingClientRect().top
    assert.ok(
      Math.abs(anchorTopAfter - anchorTopBefore) <= 2,
      `P1: anchored row ${anchorKey} must remain at the same viewport offset before paint (before=${anchorTopBefore}, after=${anchorTopAfter})`,
    )
    assert.ok(
      dom.scroller.scrollTop > scrollTopBefore + 1000,
      `P1: scrollTop must shift by +D after prepend (before=${scrollTopBefore}, after=${dom.scroller.scrollTop})`,
    )
  } finally {
    flushSync(() => { root.unmount() })
    dom.cleanup()
  }

  // Part B [P2 — Neon XHigh]: LearningProposals derives failures solely from shared `failedAnswers`
  // (no split-brain local state), so an external `bot/stale` failure on another surface immediately
  // removes the card from LearningTurnTail in sync with visibleTurnTailSet.
  const hostL = document.createElement('div')
  document.body.appendChild(hostL)
  const rootL = createRoot(hostL)
  const botL = { id: 's-r7-stale', name: 'Bot', sessionId: 's-r7-stale', parts: [] }
  const turnInfo = { turn: 1, status: 'closed', start: { seq: 1, time: 1000 }, end: { seq: 3, time: 1020 } }
  const facts = { turns: new Map([[1, turnInfo]]), openTurn: undefined }
  const proposal = { id: 'lp-r7-stale', botId: 's-r7-stale', at: 1500, name: 'stale-sync-skill', kind: 'skill', action: 'create', content: 'Sync failure state' }
  const rosterWithProp = { ready: true, bots: [botL], byId: { 's-r7-stale': botL }, rooms: [], roomsById: {}, learning: { 's-r7-stale': [proposal] }, learningSettled: {} }
  const rosterEmptyProp = { ...rosterWithProp, learning: {} }
  const renderLearning = curRoster => flushSync(() => {
    rootL.render(h(LearningTurnTail, {
      turn: turnInfo,
      sessionId: 's-r7-stale',
      rowKey: 'turn-tail:1',
      useRoster: sel => sel(curRoster),
      actions: {
        turnFacts: () => facts,
        watchTurns: () => () => {},
        learningAnswer: async () => { throw Object.assign(new Error('temporary outage'), { code: 'NETWORK' }) },
      },
    }))
  })
  try {
    renderLearning(rosterWithProp)
    const approveBtn = hostL.querySelector('.bt-learning-approve')
    assert.ok(approveBtn, 'Approve button rendered for pending proposal')
    flushSync(() => { approveBtn.dispatchEvent({ type: 'click', bubbles: true }) })
    await flushPassive()
    assert.equal(failedAnswers.has(proposal.id), true, 'network failure recorded in shared failedAnswers')

    // Host drops proposal from roster.learning; card stays visible from shared failedAnswers.
    renderLearning(rosterEmptyProp)
    assert.ok(hostL.querySelector('.bt-learning-stack'), 'card retained via shared failedAnswers after roster drops it')

    // Another surface (e.g. PendingLearning / LearningIslandPod) gets bot/stale -> drops from shared store ->
    // LearningTurnTail must unmount immediately with ZERO stale component-local copy left behind!
    flushSync(() => {
      recordFailedAnswer(proposal, Object.assign(new Error('proposal gone'), { code: 'bot/stale' }))
    })
    assert.equal(failedAnswers.has(proposal.id), false)
    assert.equal(Boolean(hostL.querySelector('.bt-learning-stack')), false, 'P2: external bot/stale must immediately remove card from LearningTurnTail')
  } finally {
    clearFailedAnswer(proposal.id)
    flushSync(() => { rootL.unmount() })
    hostL.remove()
  }

  // Part C [P2 — Neon XHigh & Helium XHigh]:
  // 1) resolveRestoreAnchor.syncViewport() returns `true` when scheduling a metric update and `false` once synced.
  // 2) SessionTranscript without actions.turnFacts/watchTurns gates visibleTurnTailSet to null (matching TurnTailRow).
  const domG = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const rootG = createRoot(domG.flow)
  const resolveG = { current: null }
  const logG = makeTurnLog(35, { sessionId: 's-r7-gate' })
  const botG = { id: 's-r7-gate', name: 'Bot', sessionId: 's-r7-gate', parts: [] }
  const rosterG = {
    ready: true,
    bots: [botG],
    byId: { 's-r7-gate': botG },
    rooms: [],
    roomsById: {},
    prefs: {},
    btwCards: { 's-r7-gate': [{ id: 'btw-g', partId: 's-r7-gate', anchorSeq: 2, status: 'done', question: 'Q', answer: 'A' }] },
  }
  try {
    flushSync(() => {
      rootG.render(h(SessionTranscript, {
        log: logG,
        sessionId: 's-r7-gate',
        bot: botG,
        roster: rosterG,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef: { current: domG.scroller },
        following: false,
        followRef: { current: false },
        initialScrollTop: 4000,
        resolveAnchorRef: resolveG,
        onDeferState: () => {},
        onTailHydrated: () => 'pending',
      }))
    })
    domG.runRafs()
    await flushPassive()
    // Without turnFacts/watchTurns, TurnTailRow renders null so visibleTurnTails must stay null (turn-tail:1 collapsed).
    assert.equal(
      resolveG.current?.({ kind: 'vrow', key: 'turn-tail:1', rowSession: 's-r7-gate', offset: 0 })?.collapsed,
      true,
      'P2: SessionTranscript without turnFacts/watchTurns must keep turn-tail collapsed',
    )
    // Calling syncViewport() while activeMetrics.scrollTop=4000 vs scroller.scrollTop=0 schedules an update -> true.
    let firstSync = false
    flushSync(() => { firstSync = resolveG.current.syncViewport() })
    assert.equal(firstSync, true, 'P2: syncViewport() returns true when metrics differ')
    // Calling syncViewport() again after synced commit -> no metric change -> false.
    assert.equal(resolveG.current.syncViewport(), false, 'P2: syncViewport() returns false when already synced')
  } finally {
    flushSync(() => { rootG.unmount() })
    domG.cleanup()
  }
})

test('PR #4710 R8 review: virtualized loadEarlier preserves scroll position when prevFirstKey merges into a leading event-group, and :learning turn-tail anchor matches exact child before wrapper fallback', async () => {
  // Part A [P1 — Neon XHigh]: Virtualized prepend where displayCommitted[0] (`ev:162`) merges with
  // the prepended page's trailing foldable event (`ev:158`) into `event-group:ev:158` so `prevFirstKey`
  // disappears from `rows`. Surviving `markers` must still compute `livePrependDelta > 0` so both
  // mid-tail readers (Scenario 1) and readers parked right on the merged leading row (Scenario 2)
  // stay anchored instead of jumping thousands of pixels to the top!
  const buildMergedPrependLogs = (sessionId) => {
    const makeRecords = (startTurn, endTurn) => {
      const records = []
      for (let turn = startTurn; turn <= endTurn; turn += 1) {
        const baseSeq = (turn - 1) * 4 + 1
        const t0 = 1700000000000 + turn * 10000
        records.push({ type: 'event', event: { type: 'turn/start', seq: baseSeq, time: t0, data: { turn } } })
        if (turn === 40 || turn === 41) {
          records.push({
            type: 'event',
            event: {
              type: 'user/message',
              seq: baseSeq + 1,
              time: t0 + 10,
              data: { turn, source: { kind: 'bot', role: 'update' }, content: [{ type: 'text', text: `Update ${turn}` }] },
            },
          })
        } else {
          records.push({ type: 'event', event: { type: 'user/message', seq: baseSeq + 1, time: t0 + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
          records.push({ type: 'event', event: { type: 'assistant/message', seq: baseSeq + 2, time: t0 + 20, data: { turn, step: 1, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
        }
        records.push({ type: 'event', event: { type: 'turn/end', seq: baseSeq + 3, time: t0 + 30, data: { turn, reason: { kind: 'completed' } } } })
      }
      return records
    }
    const tailRecords = makeRecords(41, 80)
    const fullRecords = makeRecords(1, 80)
    return {
      tailLog: applyFrame(emptyLog(), { type: 'snapshot', header: { id: sessionId, cwd: '/repo' }, records: tailRecords, cursor: tailRecords.at(-1).event.seq, hasMore: true }).log,
      fullLog: applyFrame(emptyLog(), { type: 'snapshot', header: { id: sessionId, cwd: '/repo' }, records: fullRecords, cursor: fullRecords.at(-1).event.seq, hasMore: false }).log,
    }
  }

  // Scenario 1: Reader mid-tail (~2000px) when prevFirstKey (`ev:162`) disappears into `event-group:ev:158`.
  const dom1 = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const root1 = createRoot(dom1.flow)
  const { tailLog: tailLog1, fullLog: fullLog1 } = buildMergedPrependLogs('s-r8-merge-mid')
  const bot1 = { id: 's-r8-merge-mid', name: 'Bot', sessionId: 's-r8-merge-mid', parts: [] }
  const roster1 = { ready: true, bots: [bot1], byId: { 's-r8-merge-mid': bot1 }, rooms: [], roomsById: {}, prefs: {} }
  const render1 = curLog => flushSync(() => {
    root1.render(h(SessionTranscript, {
      log: curLog,
      sessionId: 's-r8-merge-mid',
      bot: bot1,
      roster: roster1,
      actions: { openSession() {}, noteTurnTime() {} },
      scrollerRef: { current: dom1.scroller },
      following: false,
      followRef: { current: false },
    }))
  })
  try {
    render1(tailLog1)
    dom1.runRafs()
    await flushPassive()
    // Confirm the leading row of tailLog1 is `ev:162`.
    assert.ok(dom1.flow.querySelector('[data-bt-vrow="ev:162"]'), 'tail window starts with foldable event ev:162')

    dom1.scroller.scrollTop = 2000
    dom1.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    dom1.runRafs()
    await flushPassive()
    dom1.runRafs()
    await flushPassive()

    const visibleBefore = [...dom1.flow.querySelectorAll('[data-bt-vrow]')].find((el) => {
      const r = el.getBoundingClientRect()
      return r.height > 0 && r.bottom > 0 && r.top < 600
    })
    assert.ok(visibleBefore, 'anchored visible row mounted before prepend')
    const anchorKey = visibleBefore.getAttribute('data-bt-vrow')
    const anchorTopBefore = visibleBefore.getBoundingClientRect().top
    const scrollTopBefore = dom1.scroller.scrollTop

    // Prepend turns 1..40: ev:158 merges with ev:162 into event-group:ev:158 (ev:162 disappears!).
    render1(fullLog1)
    const afterPrependEl = dom1.flow.querySelector(`[data-bt-vrow="${anchorKey}"]`)
    assert.ok(afterPrependEl, `P1: reading anchor ${anchorKey} must remain mounted even though prevFirstKey ev:162 merged into event-group:ev:158`)
    assert.ok(
      Math.abs(afterPrependEl.getBoundingClientRect().top - anchorTopBefore) <= 2,
      `P1: reading anchor ${anchorKey} must keep its viewport offset (before=${anchorTopBefore}, after=${afterPrependEl.getBoundingClientRect().top})`,
    )
    assert.ok(
      dom1.scroller.scrollTop > scrollTopBefore + 1000,
      `P1: scrollTop must shift by +D instead of jumping to top (before=${scrollTopBefore}, after=${dom1.scroller.scrollTop})`,
    )
    assert.equal(Boolean(dom1.flow.querySelector('[data-bt-vrow="ev:162"]')), false, 'ev:162 merged away into event-group:ev:158')
  } finally {
    flushSync(() => { root1.unmount() })
    dom1.cleanup()
  }

  // Scenario 2: Reader parked at scrollTop=0 directly on `ev:162` when `ev:162` itself merges into `event-group:ev:158`.
  const dom2 = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  const root2 = createRoot(dom2.flow)
  const { tailLog: tailLog2, fullLog: fullLog2 } = buildMergedPrependLogs('s-r8-merge-top')
  const bot2 = { id: 's-r8-merge-top', name: 'Bot', sessionId: 's-r8-merge-top', parts: [] }
  const roster2 = { ready: true, bots: [bot2], byId: { 's-r8-merge-top': bot2 }, rooms: [], roomsById: {}, prefs: {} }
  const render2 = curLog => flushSync(() => {
    root2.render(h(SessionTranscript, {
      log: curLog,
      sessionId: 's-r8-merge-top',
      bot: bot2,
      roster: roster2,
      actions: { openSession() {}, noteTurnTime() {} },
      scrollerRef: { current: dom2.scroller },
      following: false,
      followRef: { current: false },
    }))
  })
  try {
    render2(tailLog2)
    dom2.runRafs()
    await flushPassive()
    dom2.scroller.scrollTop = 0
    dom2.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
    dom2.runRafs()
    await flushPassive()
    assert.ok(dom2.flow.querySelector('[data-bt-vrow="ev:162"]'), 'anchored directly on ev:162 at scrollTop=0')

    render2(fullLog2)
    dom2.runRafs()
    await flushPassive()
    assert.ok(
      dom2.scroller.scrollTop > 1000,
      `P1: when anchored row ev:162 itself merges into event-group:ev:158, scrollTop must shift by +D to prepend boundary (got ${dom2.scroller.scrollTop})`,
    )
    assert.ok(
      dom2.flow.querySelector('[data-bt-vrow="event-group:ev:158"]'),
      'merged event-group:ev:158 must be mounted near the preserved prepend boundary',
    )
  } finally {
    flushSync(() => { root2.unmount() })
    dom2.cleanup()
  }

  // Part B [P2 — Helium XHigh]: When a turn-tail anchor specifically targets `:learning` or `:btw`
  // inside a virtualized `[data-bt-vrow="turn-tail:1"]` wrapper, both `findAnchorElement` and
  // `computeAnchorDrift` must match the exact `[data-bt-row-key]` child BEFORE falling back to
  // the outer `[data-bt-vrow="turn-tail:1"]` wrapper.
  const domP2 = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
  try {
    const vrow = document.createElement('div')
    vrow.setAttribute('data-bt-vrow', 'turn-tail:1')
    vrow.setAttribute('data-bt-row-session', 's-r8-tail')
    const btwStack = document.createElement('div')
    btwStack.setAttribute('data-bt-row-key', 'turn-tail:1:btw')
    btwStack.setAttribute('data-bt-row-session', 's-r8-tail')
    const learnStack = document.createElement('div')
    learnStack.setAttribute('data-bt-row-key', 'turn-tail:1:learning')
    learnStack.setAttribute('data-bt-row-session', 's-r8-tail')
    vrow.appendChild(btwStack)
    vrow.appendChild(learnStack)
    domP2.flow.appendChild(vrow)

    let vrowHeight = 260
    vrow.getBoundingClientRect = () => ({ top: 0, bottom: vrowHeight, height: vrowHeight, width: 600, left: 0, right: 600 })
    btwStack.getBoundingClientRect = () => ({ top: 0, bottom: 120, height: 120, width: 600, left: 0, right: 600 })
    learnStack.getBoundingClientRect = () => ({ top: 120, bottom: 260, height: 140, width: 600, left: 0, right: 600 })

    // 1. findAnchorElement returns exact `:learning` child (top: 120), NOT outer vrow (top: 0).
    const foundLearn = findAnchorElement(domP2.scroller, { kind: 'vrow', key: 'turn-tail:1:learning', rowSession: 's-r8-tail', offset: 10 })
    assert.equal(foundLearn, learnStack, 'P2: findAnchorElement must match exact turn-tail:1:learning child before outer vrow wrapper')

    // 2. computeAnchorDrift with disconnected `:learning` rowKey re-resolves to learnStack (top: 120 -> 0px drift, NOT -120px wrapper drift).
    const disconnectedEl = document.createElement('div')
    const drift = computeAnchorDrift({
      el: disconnectedEl,
      docTop: 120,
      viewportTop: 120,
      rowDocTop: 120,
      rowViewportTop: 120,
      rowKey: 'turn-tail:1:learning',
      rowSession: 's-r8-tail',
    }, domP2.scroller)
    assert.equal(drift, 0, 'P2: computeAnchorDrift must re-resolve :learning child without shifting upward by BTW card height')

    // 3. If the outer committed vrow collapsed to 0px, do NOT bypass it via an inner child.
    vrowHeight = 0
    assert.equal(
      findAnchorElement(domP2.scroller, { kind: 'vrow', key: 'turn-tail:1:learning', rowSession: 's-r8-tail', offset: 10 }),
      null,
      'P2: zero-height committed vrow wrapper must not be bypassed by inner :learning child',
    )

    // 4. If `:learning` was removed while vrow still renders `:btw`, fall back cleanly to outer vrow.
    vrowHeight = 120
    vrow.removeChild(learnStack)
    assert.equal(
      findAnchorElement(domP2.scroller, { kind: 'vrow', key: 'turn-tail:1:learning', rowSession: 's-r8-tail', offset: 10 }),
      vrow,
      'P2: missing :learning child falls back cleanly to visible outer turn-tail:1 wrapper',
    )
  } finally {
    domP2.cleanup()
  }
})

test('PR #4710 R9 review: useTurnFacts layout subscription hydrates non-virtualized turn-tail:N:btw anchor before maybeAdvanceAnchorRestore without spurious session-page RPC, and virtualLayout holds pending restore top across heightsDirty', async () => {
  // Part A [P1 — Neon XHigh]: Non-virtualized (<=48 rows) evicted DM reloading with `hasMore: true`
  // and a cached `turn-tail:6:btw` anchor must hydrate `BtwTurnTail` synchronously via `useLayoutEffect`
  // before `maybeAdvanceAnchorRestore` runs, restoring exact scrollTop with 0 `session-page` RPCs.
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevRo = globalThis.ResizeObserver
  const prevFetch = globalThis.fetch
  const prevCall = globalThis.__vsFixCall

  globalThis.IS_REACT_ACT_ENVIRONMENT = false
  let rafSeq = 1
  const rafQueue = new Map()
  globalThis.requestAnimationFrame = (cb) => { const id = rafSeq++; rafQueue.set(id, cb); return id }
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  const runRafs = () => {
    const pending = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of pending) cb(16)
  }
  globalThis.ResizeObserver = class MockRO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const elProto = Object.getPrototypeOf(host)
  const origGetBCR = elProto.getBoundingClientRect
  const hadFirstElementChild = 'firstElementChild' in elProto
  const hadNextElementSibling = 'nextElementSibling' in elProto
  const hadIsConnected = 'isConnected' in elProto
  const hadParentElement = 'parentElement' in elProto
  const hadClosest = 'closest' in elProto
  if (!hadFirstElementChild) {
    Object.defineProperty(elProto, 'firstElementChild', {
      get() { return this.childNodes?.find(n => n.nodeType === 1) ?? null },
      configurable: true,
    })
  }
  if (!hadNextElementSibling) {
    Object.defineProperty(elProto, 'nextElementSibling', {
      get() {
        const siblings = this.parentNode?.childNodes
        if (!siblings) return null
        const idx = siblings.indexOf(this)
        if (idx < 0) return null
        for (let i = idx + 1; i < siblings.length; i += 1) {
          if (siblings[i].nodeType === 1) return siblings[i]
        }
        return null
      },
      configurable: true,
    })
  }
  if (!hadParentElement) {
    Object.defineProperty(elProto, 'parentElement', {
      get() { return this.parentNode?.nodeType === 1 ? this.parentNode : null },
      configurable: true,
    })
  }
  if (!hadClosest) {
    elProto.closest = function (selector) {
      let cur = this
      while (cur && cur.nodeType === 1) {
        if (typeof cur.matches === 'function' && cur.matches(selector)) return cur
        const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector)
        if (attrMatch && cur.hasAttribute?.(attrMatch[1])) return cur
        cur = cur.parentNode
      }
      return null
    }
  }
  if (!hadIsConnected) {
    Object.defineProperty(elProto, 'isConnected', {
      get() {
        let n = this
        while (n.parentNode) n = n.parentNode
        return n === document || n === document.documentElement || n === document.body
      },
      configurable: true,
    })
  }

  const clientHeight = 600
  const scrollMap = new WeakMap()
  const scrollerOf = (el) => {
    let cur = el
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute?.('data-bt-scroll')) return cur
      cur = cur.parentNode
    }
    return null
  }
  const heightOfChild = (child) => {
    if (child.getAttribute?.('data-bt-vspacer')) {
      return Number.parseFloat(child.style?.height || child.style?.getPropertyValue?.('height') || '0') || 0
    }
    if (child.hasAttribute?.('data-bt-running')) return 0
    if (child.querySelector?.('[data-bt-empty]')) return 0
    return 120
  }
  const flowHeightOf = (scroller) => {
    const flow = scroller?.querySelector?.('[data-bt-flow]')
    if (!flow) return clientHeight
    let docY = 0
    for (let child = flow.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return Math.max(clientHeight, docY)
  }
  const getScrollTop = (scroller) => {
    const raw = scrollMap.get(scroller) ?? 0
    return Math.max(0, Math.min(raw, Math.max(0, flowHeightOf(scroller) - clientHeight)))
  }
  elProto.getBoundingClientRect = function () {
    const scroller = scrollerOf(this)
    if (!scroller) return origGetBCR.call(this)
    if (this === scroller) return { top: 0, bottom: clientHeight, left: 0, right: 600, width: 600, height: clientHeight }
    const flow = scroller.querySelector?.('[data-bt-flow]')
    const curTop = getScrollTop(scroller)
    if (this === flow) return { top: -curTop, bottom: flowHeightOf(scroller) - curTop, left: 0, right: 600, width: 600, height: flowHeightOf(scroller) }
    let docY = 0
    for (let child = flow?.firstElementChild; child; child = child.nextElementSibling) {
      const hPx = heightOfChild(child)
      if (child === this || (typeof child.contains === 'function' && child.contains(this))) {
        return { top: docY - curTop, bottom: docY + hPx - curTop, left: 0, right: 600, width: 600, height: hPx }
      }
      if (hPx > 0) docY += hPx + (child.getAttribute?.('data-bt-vspacer') ? 0 : 6)
    }
    return origGetBCR.call(this)
  }
  const origScrollTopDesc = Object.getOwnPropertyDescriptor(elProto, 'scrollTop')
  const origScrollHeightDesc = Object.getOwnPropertyDescriptor(elProto, 'scrollHeight')
  const origClientHeightDesc = Object.getOwnPropertyDescriptor(elProto, 'clientHeight')
  const origClientWidthDesc = Object.getOwnPropertyDescriptor(elProto, 'clientWidth')
  const origSetAttr = elProto.setAttribute
  elProto.setAttribute = function (name, value) {
    origSetAttr.call(this, name, value)
    if (name === 'data-bt-scroll') patchScroller(this)
    if (name === 'data-bt-flow' && !this.__flowPatched) {
      this.__flowPatched = true
      Object.defineProperty(this, 'clientWidth', { get: () => 600, configurable: true })
    }
  }
  const patchScroller = (node) => {
    if (!node || node.__patched) return
    node.__patched = true
    Object.defineProperty(node, 'scrollTop', {
      get: () => getScrollTop(node),
      set: (v) => { scrollMap.set(node, Math.max(0, Math.min(v, Math.max(0, flowHeightOf(node) - clientHeight)))) },
      configurable: true,
    })
    Object.defineProperty(node, 'scrollHeight', { get: () => flowHeightOf(node), configurable: true })
    Object.defineProperty(node, 'clientHeight', { get: () => clientHeight, configurable: true })
    Object.defineProperty(node, 'clientWidth', { get: () => 600, configurable: true })
    const flow = node.querySelector?.('[data-bt-flow]')
    if (flow && !flow.__flowPatched) {
      flow.__flowPatched = true
      Object.defineProperty(flow, 'clientWidth', { get: () => 600, configurable: true })
    }
  }

  // 8 turns -> 24 committed rows (<= TAIL_MOUNT_THRESHOLD & <= 48, non-virtualized!), with a BTW card on turn 5 (user seq = 18).
  const tail8 = makeTurnLog(8, { sessionId: 's-r9-btw' }).events.map(event => ({ type: 'event', event }))
  const shortB = makeTurnLog(3, { sessionId: 's-r9-b' }).events.map(event => ({ type: 'event', event }))
  const snapshots = {
    's-r9-btw': { records: tail8, hasMore: true },
    's-r9-b': { records: shortB, hasMore: false },
  }
  let sessionPageCalls = 0
  let pageDiag = ''
  globalThis.__vsFixCall = async (endpoint) => {
    if (endpoint === 'session-page') {
      sessionPageCalls += 1
      const sc = scrollerRef.current
      const keys = sc ? [...sc.querySelectorAll('[data-bt-row-key]')].map(e => e.getAttribute('data-bt-row-key')) : []
      pageDiag = `calls=${sessionPageCalls}, factsHas=${factsBySid.has('s-r9-btw')}, turnsSize=${factsBySid.get('s-r9-btw')?.turns?.size ?? -1}, listeners=${factListeners.get('s-r9-btw')?.size ?? 0}, scH=${sc?.clientHeight}, scrollTop=${sc?.scrollTop}, rowKeys=${keys.join(',')}`
      return { records: [], hasMore: false }
    }
    return {}
  }
  globalThis.fetch = async (url) => {
    const id = new URL(url, 'http://localhost/').searchParams.get('id')
    const spec = snapshots[id] ?? { records: [], hasMore: false }
    const cursor = spec.records.at(-1)?.event?.seq ?? 0
    const frame = { type: 'snapshot', header: { id, cwd: '/repo' }, records: spec.records, cursor, hasMore: spec.hasMore }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`))
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
  }

  const factsBySid = new Map()
  const factListeners = new Map()
  const emptyFacts = { turns: new Map(), openTurn: undefined, closingReplies: new Map(), userMessages: [] }
  const actions = {
    openSession() {},
    openFile() {},
    revealFolder() {},
    noteTurnTime() {},
    noteLive() {},
    noteTurnFacts(sid, facts) {
      if (facts) factsBySid.set(sid, facts)
      else factsBySid.delete(sid)
      for (const fn of factListeners.get(sid) ?? []) fn()
    },
    turnFacts: sid => factsBySid.get(sid) ?? emptyFacts,
    watchTurns(sid, fn) {
      let set = factListeners.get(sid)
      if (!set) { set = new Set(); factListeners.set(sid, set) }
      set.add(fn)
      return () => { set.delete(fn) }
    },
  }

  clearScrollPositionCache()
  const root = createRoot(host)
  const scrollerRef = { current: null }
  const feed = { on: () => () => {} }
  const botA = { id: 's-r9-btw', name: 'BotA', sessionId: 's-r9-btw', parts: [] }
  const botB = { id: 's-r9-b', name: 'BotB', sessionId: 's-r9-b', parts: [] }
  const roster = {
    ready: true,
    bots: [botA, botB],
    byId: { 's-r9-btw': botA, 's-r9-b': botB },
    rooms: [],
    roomsById: {},
    prefs: {},
    exchangeTurns: {},
    questions: {},
    btwCards: {
      's-r9-btw': [{ id: 'btw-t5', partId: 's-r9-btw', anchorSeq: 18, status: 'done', question: 'Turn 5?', answer: 'Hydrated!' }],
    },
  }
  const hooks = {
    useRoster: pick => pick(roster),
    useUi: pick => pick({ messageJump: null, reactions: {}, visits: {} }),
    useSessionStatus: pick => pick(new Map()),
  }
  const renderSession = (id, key = id) => {
    flushSync(() => {
      root.render(h(Transcript, {
        key,
        sessionId: id,
        activeSessionId: id,
        viewedSessionId: id,
        isRoom: false,
        isAgent: false,
        isClassic: false,
        bot: roster.byId[id],
        roster,
        actions,
        scrollerRef,
        hooks,
        feed,
        pending: [],
        transcriptPending: [],
        name: roster.byId[id].name,
      }))
    })
    patchScroller(scrollerRef.current)
  }

  try {
    // 1. Open non-virtualized session A, scroll directly to turn-tail:5:btw, and switch to B.
    renderSession('s-r9-btw', 'r9-1')
    await flushPassive()
    runRafs()
    await flushPassive()
    const btwEl = scrollerRef.current.querySelector('[data-bt-row-key="turn-tail:5:btw"]')
    assert.ok(btwEl, 'turn-tail:5:btw must mount in non-virtualized DM')
    const targetTop = Math.round(scrollerRef.current.scrollTop + btwEl.getBoundingClientRect().top)
    assert.ok(targetTop > 400, `expected turn-tail:5:btw well below top (got ${targetTop})`)
    scrollerRef.current.scrollTop = targetTop
    scrollerRef.current.dispatchEvent({ type: 'scroll', bubbles: false })
    await flushPassive()

    renderSession('s-r9-b', 'r9-b1')
    await flushPassive()
    const cached = getCachedScrollPosition('s-r9-btw')
    assert.equal(cached?.anchor?.key, 'turn-tail:5:btw', `expected cached turn-tail:5:btw anchor: ${JSON.stringify(cached)}`)
    assert.equal(factsBySid.has('s-r9-btw'), false, 'turnFacts cleared on switch away')

    // 2. Return to evicted non-virtualized session A (hasMore: true, empty turnFacts):
    // useTurnFacts layout subscription must hydrate BtwTurnTail BEFORE maybeAdvanceAnchorRestore,
    // positioning cleanly with 0 spurious session-page RPCs!
    sessionPageCalls = 0
    renderSession('s-r9-btw', 'r9-2')
    await flushPassive()
    runRafs()
    await flushPassive()
    assert.equal(sessionPageCalls, 0, `P1: returning to non-virtualized turn-tail:5:btw must issue 0 spurious session-page RPCs (${pageDiag})`)
    assert.ok(
      Math.abs(scrollerRef.current.scrollTop - targetTop) <= 2,
      `P1: returning to non-virtualized turn-tail:5:btw must restore exact scrollTop (expected=${targetTop}, got=${scrollerRef.current.scrollTop})`,
    )
  } finally {
    clearScrollPositionCache()
    flushSync(() => { root.unmount() })
    host.remove()
    elProto.setAttribute = origSetAttr
    if (origScrollTopDesc) Object.defineProperty(elProto, 'scrollTop', origScrollTopDesc)
    if (origScrollHeightDesc) Object.defineProperty(elProto, 'scrollHeight', origScrollHeightDesc)
    if (origClientHeightDesc) Object.defineProperty(elProto, 'clientHeight', origClientHeightDesc)
    if (origClientWidthDesc) Object.defineProperty(elProto, 'clientWidth', origClientWidthDesc)
    elProto.getBoundingClientRect = origGetBCR
    if (!hadFirstElementChild) delete elProto.firstElementChild
    if (!hadNextElementSibling) delete elProto.nextElementSibling
    if (!hadIsConnected) delete elProto.isConnected
    if (!hadParentElement) delete elProto.parentElement
    if (!hadClosest) delete elProto.closest
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.ResizeObserver = prevRo
    globalThis.fetch = prevFetch
    globalThis.__vsFixCall = prevCall
  }

  // Part B [P2 — Neon XHigh]: While restore is pending (`restorePendingRef=true`, `scroller.scrollTop=0`,
  // `activeMetrics.scrollTop=4000`), a `heightsDirtyRef=true` re-render must NOT drop `effectiveTop`
  // to `0` (`start = 0`) and collapse `topSpacer`.
  const rowHeights = new Map()
  const domH = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120, rowHeights })
  const rootH = createRoot(domH.flow)
  const logH = makeTurnLog(45, { sessionId: 's-r9-hold' })
  const botH = { id: 's-r9-hold', name: 'Bot', sessionId: 's-r9-hold', parts: [] }
  const rosterH = { ready: true, bots: [botH], byId: { 's-r9-hold': botH }, rooms: [], roomsById: {}, prefs: {} }
  const renderH = (curLog) => flushSync(() => {
    rootH.render(h(SessionTranscript, {
      log: curLog,
      sessionId: 's-r9-hold',
      bot: botH,
      roster: rosterH,
      actions: { openSession() {}, noteTurnTime() {} },
      scrollerRef: { current: domH.scroller },
      following: false,
      followRef: { current: false },
      initialScrollTop: 4000,
      onDeferState: () => {},
      onTailHydrated: () => 'pending',
    }))
  })
  try {
    renderH(logH)
    await flushPassive()
    // Initial commit measured rows at 120px vs ~78px estimate -> heightsDirtyRef.current === true!
    // Trigger another render BEFORE rAF sync() while restore is still pending at scroller.scrollTop=0.
    const topBefore = domH.flow.querySelector('[data-bt-vspacer="top"]')
    assert.ok(topBefore && Number.parseFloat(topBefore.style.height) > 1000, 'initial pending restore mounts tall topSpacer')
    renderH({ ...logH, revision: logH.revision + 1 })
    const topAfter = domH.flow.querySelector('[data-bt-vspacer="top"]')
    assert.ok(
      topAfter && Number.parseFloat(topAfter.style.height) > 1000,
      `P2: virtualLayout must hold activeMetrics.scrollTop while restorePendingRef=true even when heightsDirtyRef=true (got ${topAfter?.style?.height})`,
    )
  } finally {
    flushSync(() => { rootH.unmount() })
    domH.cleanup()
  }
})

test('PR #4710 R10 blockers & cleanups: thinking toggle without prepend, stale firstBelow offset, sessionRowHeights LRU delete, off-screen tool approval prune, and vrow->msgKey msgOffset alignment', async () => {
  // 1. [Block-1] Toggling Show thinking splits a leading event-group (prevFirstKey disappears)
  // WITHOUT a head prepend (earliestSeq unchanged) -> livePrependDelta must stay 0 and viewport stays at scrollTop=0!
  {
    const records = []
    let seq = 1
    // Turn 1: foldable event + reasoning-only assistant + foldable event -> folds into event-group:ev:2 when showThinking=false!
    records.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: 1700000000000, data: { turn: 1 } } })
    records.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: 1700000000010, data: { turn: 1, source: { kind: 'bot', role: 'update' }, content: [{ type: 'text', text: 'u1' }] } } })
    records.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: 1700000000020, data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'Deep internal reasoning' }] } } } })
    records.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: 1700000000030, data: { turn: 1, reason: { kind: 'completed' } } } })
    records.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: 1700000001000, data: { turn: 2 } } })
    records.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: 1700000001010, data: { turn: 2, source: { kind: 'bot', role: 'resume' }, content: [{ type: 'text', text: 'u2' }] } } })
    records.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: 1700000001030, data: { turn: 2, reason: { kind: 'completed' } } } })
    for (let turn = 3; turn <= 35; turn += 1) {
      const base = 1700000000000 + turn * 10000
      records.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: base, data: { turn } } })
      records.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: base + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
      records.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: base + 20, data: { turn, step: 1, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
      records.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: base + 30, data: { turn, reason: { kind: 'completed' } } } })
    }
    const logThink = applyFrame(emptyLog(), {
      type: 'snapshot',
      header: { id: 's-r10-think', cwd: '/repo' },
      cursor: seq - 1,
      hasMore: false,
      records,
    }).log
    const domT = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
    const rootT = createRoot(domT.flow)
    const botT = { id: 's-r10-think', name: 'Bot', sessionId: 's-r10-think', parts: [] }
    const renderT = (showThinking) => flushSync(() => {
      const rosterT = {
        ready: true,
        bots: [botT],
        byId: { 's-r10-think': botT },
        rooms: [],
        roomsById: {},
        prefs: { thinking: showThinking },
      }
      rootT.render(h(SessionTranscript, {
        log: logThink,
        sessionId: 's-r10-think',
        bot: botT,
        roster: rosterT,
        actions: { openSession() {}, noteTurnTime() {} },
        scrollerRef: { current: domT.scroller },
        following: false,
        followRef: { current: false },
      }))
    })
    try {
      renderT(false)
      domT.runRafs()
      await flushPassive()
      domT.scroller.scrollTop = 0
      domT.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
      domT.runRafs()
      await flushPassive()
      assert.ok(domT.flow.querySelector('[data-bt-vrow="event-group:ev:2"]'), 'showThinking=false merges ev:2 and ev:6 into leading event-group:ev:2')
      assert.equal(domT.scroller.scrollTop, 0, 'reader parked at top on leading event-group')

      // Toggle Show thinking ON without changing log -> event-group splits, viewport MUST stay at top!
      renderT(true)
      domT.runRafs()
      await flushPassive()
      assert.ok(domT.flow.querySelector('[data-bt-vrow="ev:2"]'), 'showThinking=true splits leading event-group back into ev:2')
      assert.equal(domT.scroller.scrollTop, 0, `Block-1: toggling Show thinking without prepend must keep scrollTop at 0 (got ${domT.scroller.scrollTop})`)
    } finally {
      flushSync(() => { rootT.unmount() })
      domT.cleanup()
    }
  }

  // 2. [Block-2] syncScrollAfterHydration must refresh a stale `firstBelow` anchor (`offset >= clientHeight`)
  // even when mounting shorter rows brings that same element into the viewport at the same `scrollTop`.
  {
    const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT
    const prevRaf = globalThis.requestAnimationFrame
    const prevCancelRaf = globalThis.cancelAnimationFrame
    const prevRo = globalThis.ResizeObserver
    const prevFetch = globalThis.fetch
    const prevCall = globalThis.__vsFixCall
    globalThis.IS_REACT_ACT_ENVIRONMENT = false
    let rafSeq = 1
    const rafQueue = new Map()
    globalThis.requestAnimationFrame = (cb) => { const id = rafSeq++; rafQueue.set(id, cb); return id }
    globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
    const runRafs = () => {
      const pending = [...rafQueue.values()]
      rafQueue.clear()
      for (const cb of pending) cb(16)
    }
    globalThis.ResizeObserver = class MockRO { observe() {} unobserve() {} disconnect() {} }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const elProto = Object.getPrototypeOf(host)
    const origGetBCR = elProto.getBoundingClientRect
    const origSetAttr = elProto.setAttribute
    const hadFEC = 'firstElementChild' in elProto
    const hadNES = 'nextElementSibling' in elProto
    const hadIC = 'isConnected' in elProto
    const hadPE = 'parentElement' in elProto
    const hadCl = 'closest' in elProto
    if (!hadFEC) Object.defineProperty(elProto, 'firstElementChild', { get() { return this.childNodes?.find(n => n.nodeType === 1) ?? null }, configurable: true })
    if (!hadNES) Object.defineProperty(elProto, 'nextElementSibling', { get() { const s = this.parentNode?.childNodes; if (!s) return null; const i = s.indexOf(this); if (i < 0) return null; for (let j = i + 1; j < s.length; j += 1) if (s[j].nodeType === 1) return s[j]; return null }, configurable: true })
    if (!hadPE) Object.defineProperty(elProto, 'parentElement', { get() { return this.parentNode?.nodeType === 1 ? this.parentNode : null }, configurable: true })
    if (!hadCl) elProto.closest = function (sel) { let cur = this; while (cur && cur.nodeType === 1) { if (typeof cur.matches === 'function' && cur.matches(sel)) return cur; const m = /^\[([a-zA-Z0-9_-]+)\]$/.exec(sel); if (m && cur.hasAttribute?.(m[1])) return cur; cur = cur.parentNode } return null }
    if (!hadIC) Object.defineProperty(elProto, 'isConnected', { get() { let n = this; while (n.parentNode) n = n.parentNode; return n === document || n === document.documentElement || n === document.body }, configurable: true })

    const clientHeight = 600
    const scrollMap = new WeakMap()
    // Make rows shorter (50px) than estimate (~80px) so jumping upward into topSpacer captures
    // a `firstBelow` row (offset >= 600) which then shifts UP into the viewport once shorter rows mount!
    const scrollerOf = (el) => { let cur = el; while (cur && cur.nodeType === 1) { if (cur.hasAttribute?.('data-bt-scroll')) return cur; cur = cur.parentNode } return null }
    const heightOfChild = (child) => {
      if (child.getAttribute?.('data-bt-vspacer')) return Number.parseFloat(child.style?.height || child.style?.getPropertyValue?.('height') || '0') || 0
      if (child.hasAttribute?.('data-bt-running') || child.querySelector?.('[data-bt-empty]')) return 0
      return 50
    }
    const flowHeightOf = (scroller) => {
      const flow = scroller?.querySelector?.('[data-bt-flow]')
      if (!flow) return clientHeight
      let docY = 0
      for (let c = flow.firstElementChild; c; c = c.nextElementSibling) {
        const hPx = heightOfChild(c)
        if (hPx > 0) docY += hPx + (c.getAttribute?.('data-bt-vspacer') ? 0 : 6)
      }
      return Math.max(clientHeight, docY)
    }
    const getScrollTop = (scroller) => Math.max(0, Math.min(scrollMap.get(scroller) ?? 0, Math.max(0, flowHeightOf(scroller) - clientHeight)))
    elProto.getBoundingClientRect = function () {
      const scroller = scrollerOf(this)
      if (!scroller) return origGetBCR.call(this)
      if (this === scroller) return { top: 0, bottom: clientHeight, left: 0, right: 600, width: 600, height: clientHeight }
      const flow = scroller.querySelector?.('[data-bt-flow]')
      const curTop = getScrollTop(scroller)
      if (this === flow) return { top: -curTop, bottom: flowHeightOf(scroller) - curTop, left: 0, right: 600, width: 600, height: flowHeightOf(scroller) }
      let docY = 0
      for (let c = flow?.firstElementChild; c; c = c.nextElementSibling) {
        const hPx = heightOfChild(c)
        if (c === this || (typeof c.contains === 'function' && c.contains(this))) {
          return { top: docY - curTop, bottom: docY + hPx - curTop, left: 0, right: 600, width: 600, height: hPx }
        }
        if (hPx > 0) docY += hPx + (c.getAttribute?.('data-bt-vspacer') ? 0 : 6)
      }
      return origGetBCR.call(this)
    }
    const patchScroller = (node) => {
      if (!node || node.__patched) return
      node.__patched = true
      Object.defineProperty(node, 'scrollTop', { get: () => getScrollTop(node), set: (v) => { scrollMap.set(node, Math.max(0, Math.min(v, Math.max(0, flowHeightOf(node) - clientHeight)))) }, configurable: true })
      Object.defineProperty(node, 'scrollHeight', { get: () => flowHeightOf(node), configurable: true })
      Object.defineProperty(node, 'clientHeight', { get: () => clientHeight, configurable: true })
      Object.defineProperty(node, 'clientWidth', { get: () => 600, configurable: true })
    }
    elProto.setAttribute = function (name, value) {
      origSetAttr.call(this, name, value)
      if (name === 'data-bt-scroll') patchScroller(this)
      if (name === 'data-bt-flow' && !this.__flowPatched) {
        this.__flowPatched = true
        Object.defineProperty(this, 'clientWidth', { get: () => 600, configurable: true })
      }
    }

    const logUp = makeTurnLog(80, { sessionId: 's-r10-up' })
    const recsUp = logUp.events.map(event => ({ type: 'event', event }))
    globalThis.__vsFixCall = async () => ({})
    globalThis.fetch = async (url) => {
      const id = new URL(url, 'http://localhost/').searchParams.get('id')
      const frame = { type: 'snapshot', header: { id, cwd: '/repo' }, records: recsUp, cursor: recsUp.at(-1).event.seq, hasMore: false }
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`)) } }), { headers: { 'Content-Type': 'text/event-stream' } })
    }

    clearScrollPositionCache()
    const root = createRoot(host)
    const scrollerRef = { current: null }
    const bot = { id: 's-r10-up', name: 'Bot', sessionId: 's-r10-up', parts: [] }
    const roster = { ready: true, bots: [bot], byId: { 's-r10-up': bot }, rooms: [], roomsById: {}, prefs: {}, exchangeTurns: {}, questions: {} }
    const hooks = { useRoster: p => p(roster), useUi: p => p({ messageJump: null, reactions: {}, visits: {} }), useSessionStatus: p => p(new Map()) }
    const actions = { openSession() {}, openFile() {}, revealFolder() {}, noteTurnTime() {}, noteLive() {} }
    try {
      flushSync(() => {
        root.render(h(Transcript, {
          key: 'up-1',
          sessionId: 's-r10-up',
          activeSessionId: 's-r10-up',
          viewedSessionId: 's-r10-up',
          isRoom: false,
          isAgent: false,
          isClassic: false,
          bot,
          roster,
          actions,
          scrollerRef,
          hooks,
          feed: { on: () => () => {} },
          pending: [],
          transcriptPending: [],
          name: 'Bot',
        }))
      })
      await flushPassive()
      runRafs()
      await flushPassive()

      // Jump upward into topSpacer just above the first mounted row so pre-rAF captureScrollAnchor
      // captures that row as `firstBelow` with offset >= clientHeight (600), and after rAF mounts
      // shorter rows the cached anchor MUST refresh to a fresh visible offset (< 600)!
      const topSpacer = scrollerRef.current.querySelector('[data-bt-vspacer="top"]')
      assert.ok(topSpacer, 'tail slice has topSpacer')
      const spacerH = Number.parseFloat(topSpacer.style.height)
      const jumpTop = Math.max(0, spacerH - clientHeight - 50)
      scrollerRef.current.scrollTop = jumpTop
      scrollerRef.current.dispatchEvent({ type: 'scroll', bubbles: false })
      const preCached = getCachedScrollPosition('s-r10-up')
      assert.ok(
        preCached?.anchor && preCached.anchor.offset >= clientHeight,
        `expected pre-rAF upward jump into topSpacer to save firstBelow anchor with offset >= ${clientHeight}: ${JSON.stringify(preCached)}`,
      )
      runRafs()
      await flushPassive()
      runRafs()
      await flushPassive()
      const postCached = getCachedScrollPosition('s-r10-up')
      assert.ok(
        postCached?.anchor && postCached.anchor.offset < clientHeight && postCached.anchor.offset > -60,
        `Block-2: syncScrollAfterHydration must replace stale firstBelow offset >= ${clientHeight} with real visible offset (got ${JSON.stringify(postCached)})`,
      )
    } finally {
      clearScrollPositionCache()
      flushSync(() => { root.unmount() })
      host.remove()
      elProto.setAttribute = origSetAttr
      elProto.getBoundingClientRect = origGetBCR
      if (!hadFEC) delete elProto.firstElementChild
      if (!hadNES) delete elProto.nextElementSibling
      if (!hadIC) delete elProto.isConnected
      if (!hadPE) delete elProto.parentElement
      if (!hadCl) delete elProto.closest
      globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCancelRaf
      globalThis.ResizeObserver = prevRo
      globalThis.fetch = prevFetch
      globalThis.__vsFixCall = prevCall
    }
  }

  // 3. [Block-3 + Cleanup-4] Pruning stale `turn-tail` AND off-screen resolved tool approval heights
  // deletes them from module-level `sessionRowHeights` LRU so re-entering the session never rehydrates stale heights!
  {
    const sid = 's-r10-lru-prune'
    const bot = { id: sid, name: 'Bot', sessionId: sid, parts: [] }
    const makeApprovalLog = () => {
      const recs = []
      let seq = 1
      for (let turn = 1; turn <= 35; turn += 1) {
        const base = 1700000000000 + turn * 10000
        recs.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: base, data: { turn } } })
        recs.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: base + 10, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${turn}` }] } } })
        if (turn === 2) {
          recs.push({ type: 'event', event: { type: 'tool/call', seq: seq++, time: base + 15, data: { turn, step: 1, callId: 'bash-r10-offscreen', name: 'bash', arguments: { command: 'sleep 10' } } } })
        }
        recs.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: base + 20, data: { turn, step: 2, message: { content: [{ type: 'text', text: `Reply ${turn}` }] } } } })
        if (turn !== 2) {
          recs.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: base + 30, data: { turn, reason: { kind: 'completed' } } } })
        }
      }
      return applyFrame(emptyLog(), { type: 'snapshot', header: { id: sid, cwd: '/repo' }, cursor: seq - 1, hasMore: false, records: recs }).log
    }
    const logLru = makeApprovalLog()
    const approvalEntry = { id: 'appr-r10', sessionId: sid, botId: sid, callId: 'bash-r10-offscreen', callTurn: 2, answerable: true }

    // Direct unit check on resolveVirtualRowHeight with live approvals array:
    const bashRow = { kind: 'tool', key: 'call:bash-r10-offscreen', turn: 2, block: { callId: 'bash-r10-offscreen', name: 'bash', kind: 'tool-call' } }
    const baseCtx = { classic: false, showThinking: false, roster: { ready: true, byId: { [sid]: bot }, rooms: [] }, sessionId: sid, rooms: [] }
    assert.equal(resolveVirtualRowHeight(bashRow, 216, { ...baseCtx, approvals: [approvalEntry] }), 216, 'Cleanup-4: pending matching approval retains measured height')
    assert.equal(resolveVirtualRowHeight(bashRow, 216, { ...baseCtx, approvals: [] }), 0, 'Cleanup-4: resolved approval on still-running tool immediately drops stale 216px height to 0')

    // Full React mount -> measure -> scroll off-screen -> dismiss BTW & resolve approval -> unmount -> remount re-entry check!
    const rowHeights = new Map([['turn-tail:1', 220], ['call:bash-r10-offscreen', 210]])
    const domL = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120, rowHeights })
    let rootL = createRoot(domL.flow)
    const resolveAnchorRef = { current: null }
    const factsStore = (() => {
      const m = new Map()
      const ls = new Map()
      const empty = { turns: new Map(), openTurn: undefined, closingReplies: new Map(), userMessages: [] }
      return {
        noteTurnFacts(s, f) { if (f) m.set(s, f); else m.delete(s); for (const fn of ls.get(s) ?? []) fn() },
        turnFacts: s => m.get(s) ?? empty,
        watchTurns(s, fn) { let set = ls.get(s); if (!set) { set = new Set(); ls.set(s, set) } set.add(fn); return () => set.delete(fn) },
      }
    })()
    let currentWork = { bots: {}, approvals: [approvalEntry] }
    const useWork = sel => sel(currentWork)
    const renderL = (btwCards, approvals, initialScrollTop = undefined) => {
      currentWork = { bots: {}, approvals }
      const rosterL = {
        ready: true,
        bots: [bot],
        byId: { [sid]: bot },
        rooms: [],
        roomsById: {},
        prefs: {},
        btwCards: btwCards ? { [sid]: btwCards } : {},
      }
      flushSync(() => {
        rootL.render(h(SessionTranscript, {
          log: logLru,
          sessionId: sid,
          bot,
          roster: rosterL,
          actions: { openSession() {}, noteTurnTime() {}, ...factsStore },
          useWork,
          scrollerRef: { current: domL.scroller },
          following: false,
          followRef: { current: false },
          initialScrollTop,
          resolveAnchorRef,
        }))
      })
    }
    try {
      globalThis.__testApprovalCallIds.add('bash-r10-offscreen')
      const btwList = [{ id: 'btw-r10', partId: sid, anchorSeq: 2, status: 'done', question: 'Q?', answer: 'A!' }]
      // 1. Mount at top (`initialScrollTop: 0`) so both turn-tail:1 (226px) and call:bash-r10-offscreen (216px)
      // actually mount, measure, and persist into module-level `sessionRowHeights` LRU!
      renderL(btwList, [approvalEntry], 0)
      domL.runRafs()
      await flushPassive()
      assert.ok(domL.flow.querySelector('[data-bt-vrow="turn-tail:1"]'), 'turn-tail:1 mounted & measured at top')
      assert.ok(domL.flow.querySelector('[data-bt-vrow="call:bash-r10-offscreen"]'), 'bash approval row mounted & measured at top')
      assert.equal(resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:1', offset: 0 })?.found, true)
      assert.equal(resolveAnchorRef.current?.({ kind: 'vrow', key: 'call:bash-r10-offscreen', offset: 0 })?.found, true)

      // 2. Scroll to bottom so both rows unmount off-screen.
      domL.scroller.scrollTop = Math.max(0, domL.scroller.scrollHeight - 600)
      domL.scroller.dispatchEvent({ type: 'scroll', bubbles: false })
      domL.runRafs()
      await flushPassive()
      assert.equal(domL.flow.querySelector('[data-bt-vrow="turn-tail:1"]'), null, 'turn-tail:1 unmounted off-screen')
      assert.equal(domL.flow.querySelector('[data-bt-vrow="call:bash-r10-offscreen"]'), null, 'bash approval row unmounted off-screen')

      // 3. Dismiss BTW card AND approve bash while BOTH are off-screen (bash still running, no tool/result!).
      globalThis.__testApprovalCallIds.clear()
      renderL([], [])
      domL.runRafs()
      await flushPassive()
      assert.equal(resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:1', offset: 0 })?.collapsed, true, 'dismissed off-screen turn-tail collapses immediately')
      assert.equal(resolveAnchorRef.current?.({ kind: 'vrow', key: 'call:bash-r10-offscreen', offset: 0 })?.collapsed, true, 'Cleanup-4: approved off-screen running tool collapses immediately')

      // 4. Unmount and remount fresh SessionTranscript (simulating session switch-back) to prove
      // `deleteCachedRowHeights` actually removed both keys from module-level `sessionRowHeights` LRU!
      flushSync(() => { rootL.unmount() })
      rootL = createRoot(domL.flow)
      // Remount scrolled at the bottom (`initialScrollTop: 20000`, so turn-tail:1 is unmounted off-screen!)
      // WITH a newly created BTW card on turn 1: if stale 226px had stayed in sessionRowHeights,
      // turn-tail:1's offset span while off-screen would rehydrate as 226 instead of fresh 126 estimate!
      renderL(btwList, [], 20000)
      domL.runRafs()
      await flushPassive()
      assert.equal(domL.flow.querySelector('[data-bt-vrow="turn-tail:1"]'), null, 'remounted turn-tail:1 stays off-screen')
      const tailSpanRes1 = resolveAnchorRef.current?.({ kind: 'vrow', key: 'turn-tail:1', offset: 0 })
      const nextRowRes = resolveAnchorRef.current?.({ kind: 'vrow', key: 'user:6', offset: 0 })
      assert.ok(tailSpanRes1?.found && nextRowRes?.found, 'remounted turn-tail:1 and next row resolve')
      const spanPx = nextRowRes.top - tailSpanRes1.top
      assert.equal(
        spanPx,
        126,
        `Block-3: remounted session must use fresh estimate (126px), NOT rehydrated stale 226px from sessionRowHeights (got ${spanPx}px)`,
      )
      // And remounted bash tool WITHOUT useWork (so isDynamicallySelfMeasuringRow would return `real` if it were still in LRU!)
      // at the bottom (`initialScrollTop: 20000`) must STILL be collapsed (0px), proving `call:bash-r10-offscreen` was genuinely deleted from `sessionRowHeights`!
      flushSync(() => { rootL.unmount() })
      rootL = createRoot(domL.flow)
      flushSync(() => {
        rootL.render(h(SessionTranscript, {
          log: logLru,
          sessionId: sid,
          bot,
          roster: { ready: true, bots: [bot], byId: { [sid]: bot }, rooms: [], roomsById: {}, prefs: {}, btwCards: {} },
          actions: { openSession() {}, noteTurnTime() {}, ...factsStore },
          scrollerRef: { current: domL.scroller },
          following: false,
          followRef: { current: false },
          initialScrollTop: 20000,
          resolveAnchorRef,
        }))
      })
      domL.runRafs()
      await flushPassive()
      assert.equal(
        resolveAnchorRef.current?.({ kind: 'vrow', key: 'call:bash-r10-offscreen', offset: 0 })?.collapsed,
        true,
        'Block-3 + Cleanup-4: deleted tool row height must not rehydrate from sessionRowHeights on session re-entry',
      )
    } finally {
      globalThis.__testApprovalCallIds.clear()
      flushSync(() => { rootL.unmount() })
      domL.cleanup()
    }
  }

  // 4. [Cleanup-3] AssistantRow with ThinkingRow above Bubbles: virtual `[data-bt-vrow]` captures
  // inner `msgOffset` / `msgViewportTop` so cross-mode fallback to `[data-bt-message-id]` has 0px drift,
  // AND thinking-only non-virtual AssistantRow emits `data-bt-row-key` + `data-bt-row-session`!
  {
    const domA = setupVirtualDom({ clientHeight: 600, defaultRowHeight: 120 })
    try {
      const vrow = document.createElement('div')
      vrow.setAttribute('data-bt-vrow', 'asst:55')
      vrow.setAttribute('data-bt-row-session', 's-r10-asst')
      const think = document.createElement('details')
      think.className = 'bt-think'
      const bubbles = document.createElement('div')
      bubbles.className = 'bt-astack'
      bubbles.setAttribute('data-bt-message-id', 'event:55')
      bubbles.setAttribute('data-bt-message-session', 's-r10-asst')
      vrow.appendChild(think)
      vrow.appendChild(bubbles)
      domA.flow.appendChild(vrow)

      vrow.getBoundingClientRect = () => ({ top: 40, bottom: 320, height: 280, width: 600, left: 0, right: 600 })
      think.getBoundingClientRect = () => ({ top: 40, bottom: 220, height: 180, width: 600, left: 0, right: 600 })
      bubbles.getBoundingClientRect = () => ({ top: 220, bottom: 320, height: 100, width: 600, left: 0, right: 600 })

      const capturedScroll = captureScrollAnchor(domA.scroller)
      assert.equal(capturedScroll?.key, 'asst:55')
      assert.equal(capturedScroll?.offset, 40)
      assert.equal(capturedScroll?.msgKey, 'event:55')
      assert.equal(capturedScroll?.msgOffset, 220, 'Cleanup-3: captureScrollAnchor must record inner msgOffset when Bubbles sits below ThinkingRow')

      const capturedVp = captureViewportAnchor(domA.scroller, domA.flow)
      assert.equal(capturedVp?.msgViewportTop, 220, 'Cleanup-3: captureViewportAnchor must record inner msgViewportTop')

      // Simulate virtual -> non-virtual remount (no [data-bt-vrow] wrapper; Think + Bubbles are direct flow children).
      domA.flow.removeChild(vrow)
      const thinkNV = document.createElement('details')
      thinkNV.className = 'bt-think'
      const bubblesNV = document.createElement('div')
      bubblesNV.className = 'bt-astack'
      bubblesNV.setAttribute('data-bt-message-id', 'event:55')
      bubblesNV.setAttribute('data-bt-message-session', 's-r10-asst')
      domA.flow.appendChild(thinkNV)
      domA.flow.appendChild(bubblesNV)
      thinkNV.getBoundingClientRect = () => ({ top: 40, bottom: 220, height: 180, width: 600, left: 0, right: 600 })
      bubblesNV.getBoundingClientRect = () => ({ top: 220, bottom: 320, height: 100, width: 600, left: 0, right: 600 })

      const drift = computeAnchorDrift(capturedVp, domA.scroller)
      assert.equal(drift, 0, `Cleanup-3: virtual->non-virtual msgKey fallback must compute 0px drift instead of -180px (got ${drift})`)

      // Thinking-only non-virtual AssistantRow emits data-bt-row-key + data-bt-row-session on ThinkingRow!
      const thinkOnlyLog = applyFrame(emptyLog(), {
        type: 'snapshot',
        header: { id: 's-r10-think-only', cwd: '/repo' },
        cursor: 4,
        hasMore: false,
        records: [
          { type: 'event', event: { type: 'turn/start', seq: 1, time: 1700000000000, data: { turn: 1 } } },
          { type: 'event', event: { type: 'user/message', seq: 2, time: 1700000000010, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Think please' }] } } },
          { type: 'event', event: { type: 'assistant/message', seq: 3, time: 1700000000020, data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'Quiet thought' }] } } } },
          { type: 'event', event: { type: 'turn/end', seq: 4, time: 1700000000030, data: { turn: 1, reason: { kind: 'completed' } } } },
        ],
      }).log
      const rootTO = createRoot(domA.flow)
      try {
        flushSync(() => {
          rootTO.render(h(SessionTranscript, {
            log: thinkOnlyLog,
            sessionId: 's-r10-think-only',
            bot: { id: 's-r10-think-only', name: 'Bot', sessionId: 's-r10-think-only', parts: [] },
            roster: { ready: true, bots: [{ id: 's-r10-think-only', name: 'Bot', sessionId: 's-r10-think-only', parts: [] }], byId: { 's-r10-think-only': { id: 's-r10-think-only', name: 'Bot', sessionId: 's-r10-think-only', parts: [] } }, rooms: [], roomsById: {}, prefs: { thinking: true } },
            actions: { openSession() {}, noteTurnTime() {} },
            scrollerRef: { current: domA.scroller },
            following: false,
            followRef: { current: false },
          }))
        })
        const thinkEl = [...domA.flow.querySelectorAll('[data-bt-row-key]')].find(el => el.className === 'bt-think')
        assert.ok(thinkEl, 'Cleanup-3: thinking-only non-virtual AssistantRow must emit data-bt-row-key on ThinkingRow')
        assert.equal(thinkEl.getAttribute('data-bt-row-session'), 's-r10-think-only')
      } finally {
        flushSync(() => { rootTO.unmount() })
      }
    } finally {
      domA.cleanup()
    }
  }
})

test('PR #4710 R11 review: mounted tool/turn-tail height mismatch never triggers 60fps staleHeightKeys loop, and !found.el && !moved && !synced never wedges pendingRestoreRef', async () => {
  // 1) Mounted pending-approval tool row measuring 0px AND mounted hidden tool row measuring >0px
  // must stabilize cleanly in SessionTranscript without looping rAF setHeightTick forever.
  {
    const dom = setupVirtualDom({ clientHeight: 500, defaultRowHeight: 80 })
    const rafQueue = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    let nextRafId = 1
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      const idx = rafQueue.findIndex(item => item.id === id)
      if (idx !== -1) rafQueue.splice(idx, 1)
    }
    try {
      const sid = 's-r11-noloop'
      const records = []
      let seq = 1
      for (let t = 1; t <= 30; t += 1) {
        records.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: 1700000000000 + t * 100, data: { turn: t } } })
        records.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: 1700000000010 + t * 100, data: { turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: `User turn ${t}` }] } } })
        if (t === 29) {
          records.push({ type: 'event', event: { type: 'tool/call', seq: seq++, time: 1700000000015 + t * 100, data: { turn: t, callId: 'call-pending', name: 'bash', input: { command: 'ls' } } } })
          records.push({ type: 'event', event: { type: 'tool/call', seq: seq++, time: 1700000000016 + t * 100, data: { turn: t, callId: 'call-hidden', name: 'read_file', input: { path: 'a.txt' } } } })
          records.push({ type: 'event', event: { type: 'tool/result', seq: seq++, time: 1700000000017 + t * 100, data: { turn: t, callId: 'call-hidden', name: 'read_file', output: 'ok' } } })
        }
        records.push({ type: 'event', event: { type: 'assistant/message', seq: seq++, time: 1700000000020 + t * 100, data: { turn: t, step: 1, message: { content: [{ type: 'text', text: `Reply ${t}` }] } } } })
        records.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: 1700000000030 + t * 100, data: { turn: t, reason: { kind: 'completed' } } } })
      }
      const log = applyFrame(emptyLog(), {
        type: 'snapshot',
        header: { id: sid, cwd: '/repo' },
        cursor: seq - 1,
        hasMore: false,
        records,
      }).log
      const bot = { id: sid, name: 'Bot', sessionId: sid, parts: [] }
      const roster = { ready: true, bots: [bot], byId: { [sid]: bot }, rooms: [], roomsById: {}, prefs: {} }
      const work = { approvals: [{ id: 'ap-1', callId: 'call-pending', sessionId: sid, botId: sid, callTurn: 29, tool: 'bash' }] }

      const origProtoRect = Element.prototype.getBoundingClientRect
      Element.prototype.getBoundingClientRect = function patchedRect() {
        const vrow = this.getAttribute?.('data-bt-vrow') || ''
        if (vrow.includes('call-pending')) return { top: 0, bottom: 0, height: 0, width: 600, left: 0, right: 600 }
        if (vrow.includes('call-hidden')) return { top: 0, bottom: 44, height: 44, width: 600, left: 0, right: 600 }
        if (vrow) return { top: 0, bottom: 80, height: 80, width: 600, left: 0, right: 600 }
        return origProtoRect.call(this)
      }
      const root = createRoot(dom.flow)
      try {
        flushSync(() => {
          root.render(h(SessionTranscript, {
            log,
            sessionId: sid,
            bot,
            roster,
            work,
            actions: { openSession() {}, noteTurnTime() {} },
            scrollerRef: { current: dom.scroller },
            following: true,
            followRef: { current: true },
          }))
        })
        let frames = 0
        while (rafQueue.length > 0 && frames < 12) {
          const batch = rafQueue.splice(0, rafQueue.length)
          frames += 1
          flushSync(() => {
            for (const item of batch) item.cb(performance.now())
          })
        }
        assert.equal(rafQueue.length, 0, `expected zero infinite rAF loop for mounted tool height mismatch, but rAF was still scheduled after ${frames} frames`)
        assert.ok(frames <= 3, `expected convergence within <=3 rAF frames, took ${frames}`)
      } finally {
        Element.prototype.getBoundingClientRect = origProtoRect
        flushSync(() => { root.unmount() })
      }
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
      dom.cleanup()
    }
  }
})

test('PR #4710 post-Router review: visibleTurnTailSet includes visible WorkerTurnTail receipts and preserves compaction/height', async () => {
  const { visibleTurnTailSet, compactSessionRows } = await import('../../ds-bot/src/client/transcript-compaction.js')
  const sid = 'bot-worker-tail'
  const rows = [
    { key: 'err-1', kind: 'turn-error', turn: 1, error: { message: 'rate limit' }, time: 1000 },
    { key: 'turn-tail:1', kind: 'turn-tail', turn: 1, turnInfo: { turn: 1, status: 'closed', end: { seq: 5, time: 1100 } } },
    { key: 'err-2', kind: 'turn-error', turn: 2, error: { message: 'rate limit' }, time: 2000 },
    { key: 'turn-tail:2', kind: 'turn-tail', turn: 2, turnInfo: { turn: 2, status: 'closed', end: { seq: 9, time: 2100 } } },
  ]
  const rosterWithVisibleWorker = {
    ready: true,
    byId: {
      [sid]: {
        id: sid,
        sessionId: sid,
        workers: [
          // Turn 1 has a visible direct worker receipt -> turn-tail:1 MUST be visible!
          { id: 'w-1', parentSessionId: sid, parentTurn: 1, resultSessionId: sid, resultTurn: 1, status: 'completed', delivery: 'direct', report: { summary: 'Done' } },
          // Turn 2 has a waiting worker -> NOT rendered in WorkerTurnTail (rendered in WorkerQuestionTail), so turn-tail:2 stays invisible!
          { id: 'w-2', parentSessionId: sid, parentTurn: 2, resultSessionId: sid, resultTurn: 2, status: 'needs_input', delivery: 'direct', report: { summary: 'Need info' } },
        ],
      },
    },
  }
  const visible = visibleTurnTailSet(rows, rosterWithVisibleWorker, sid)
  assert.ok(visible instanceof Set && visible.has(1), 'visible WorkerTurnTail receipt on Turn 1 must be included in visibleTurnTailSet')
  assert.equal(visible.has(2), false, 'waiting worker on Turn 2 must not mark turn-tail:2 visible')
  const cardFor = (delivery, status, errors, batchClosed) => Boolean(visibleTurnTailSet(rows, { ready: true, byId: { [sid]: { id: sid, sessionId: sid,
    workers: [{ id: 'w', parentSessionId: sid, parentTurn: 1, status, delivery, batchClosed, report: { summary: 'Done', errors } }] } } }, sid)?.has(1))
  assert.equal(cardFor('synthesize', 'partial'), false, "the Bot's own reply already covers a partial result")
  assert.equal(cardFor('silent', 'partial'), true, 'no reply follows silent work, so its exception keeps a card')
  assert.equal(cardFor('aggregate', 'partial'), true, 'an open batch has no reply yet')
  assert.equal(cardFor('aggregate', 'partial', 0, true), false, 'the combined reply covers a closed batch')
  assert.equal(cardFor('aggregate', 'partial', 1, true), true, 'a failed tool stays visible beside the combined reply')
  assert.equal(cardFor('synthesize', 'partial', 1), true, 'a failed tool stays visible beside the reply')
  assert.equal(cardFor('synthesize', 'failed'), true, 'a failure keeps its card as evidence')
  const compacted = compactSessionRows(rows, { roster: rosterWithVisibleWorker, sessionId: sid, visibleTurnTails: visible })
  assert.equal(compacted.filter(r => r.kind === 'turn-error').length, 2, 'visible WorkerTurnTail on Turn 1 must prevent err-1 and err-2 from collapsing across it')
})
