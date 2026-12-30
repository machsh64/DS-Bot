import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { DSH_CONVERSATION_CSS, DSH_SHELL_CSS } from '../src/client/styles-dsh.js'
import { CONVERSATION_CSS } from '../src/client/styles.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { installDshAdapter, syncDshNode } from './src/client/adapter-dsh.js'",
      "export { CellEmpty } from './src/client/cell-empty.js'",
      "export { InlineCleanHistory, useTranscriptView } from './src/client/header.js'",
      "export { ActivityIndicator } from './src/client/activity-row.js'",
      "export { NewDivider } from './src/client/cells.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

function createEnv(html = '<!doctype html><body></body>', { dateClass = Date } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
  const { window } = dom
  const { document } = window

  const observerStats = {
    created: 0,
    active: 0,
    subtreeObserves: 0,
    instances: [],
  }
  const NativeMO = window.MutationObserver
  class TrackedMutationObserver {
    constructor(cb) {
      this._inner = new NativeMO(cb)
      this.disconnected = false
      this.calls = []
      observerStats.created += 1
      observerStats.active += 1
      observerStats.instances.push(this)
    }
    observe(target, options) {
      this.disconnected = false
      this.calls.push({ target, options })
      if (options?.subtree) observerStats.subtreeObserves += 1
      return this._inner.observe(target, options)
    }
    disconnect() {
      if (!this.disconnected) {
        this.disconnected = true
        observerStats.active -= 1
      }
      return this._inner.disconnect()
    }
    takeRecords() {
      return this._inner.takeRecords()
    }
  }

  let rafQueue = []
  let rafScheduled = 0
  const resizeObservers = []
  class TrackedResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = new Set()
      resizeObservers.push(this)
    }
    observe(el) { this.targets.add(el) }
    unobserve(el) { this.targets.delete(el) }
    disconnect() { this.targets.clear() }
    trigger() { this.cb() }
  }

  let styleReads = 0
  const nativeGetComputedStyle = window.getComputedStyle.bind(window)
  const trackedGetComputedStyle = (el) => {
    styleReads += 1
    return nativeGetComputedStyle(el)
  }

  const states = []
  const refs = []
  const effects = []
  let stateCursor = 0
  let refCursor = 0
  let effectCursor = 0
  const pendingEffects = []
  let lastState = null
  const scheduleEffect = (fn, deps) => {
    const idx = effectCursor++
    const prev = effects[idx]
    if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
      pendingEffects.push({ idx, fn, deps })
    }
  }
  const react = {
    Fragment: Symbol('Fragment'),
    Component: class {},
    createContext: (init) => { const ctx = { value: init }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useRef: (init) => {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
    useState: (init) => {
      const idx = stateCursor++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      const set = (next) => {
        const val = typeof next === 'function' ? next(states[idx]) : next
        states[idx] = val
        lastState = val
      }
      return [states[idx], set]
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'id',
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useSyncExternalStore: (_sub, get) => get(),
    memo: fn => fn,
  }

  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    document,
    window: Object.assign(window, {
      matchMedia: () => ({ matches: false }),
      getComputedStyle: trackedGetComputedStyle,
      ResizeObserver: TrackedResizeObserver,
      MutationObserver: TrackedMutationObserver,
      requestAnimationFrame: (fn) => { rafScheduled += 1; rafQueue.push(fn); return rafQueue.length },
      cancelAnimationFrame: () => {},
    }),
    getComputedStyle: trackedGetComputedStyle,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    MutationObserver: TrackedMutationObserver,
    ResizeObserver: TrackedResizeObserver,
    requestAnimationFrame: (fn) => { rafScheduled += 1; rafQueue.push(fn); return rafQueue.length },
    cancelAnimationFrame: () => {},
    Date: dateClass,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    console,
    require: (name) => (
      name === 'react' ? react
        : name === 'react-dom' ? { createPortal: node => node }
          : { MarkdownText: () => null, writeClipboard: async () => true }
    ),
  })

  return {
    dom,
    window,
    document,
    exports: mod.exports,
    observerStats,
    resizeObservers,
    refs,
    getLastState: () => lastState,
    getStyleReads: () => styleReads,
    resetStyleReads: () => { styleReads = 0 },
    getRafScheduled: () => rafScheduled,
    resetRafScheduled: () => { rafScheduled = 0 },
    flushRaf: () => {
      const q = rafQueue
      rafQueue = []
      for (const fn of q) fn()
    },
    resetRender: () => { stateCursor = 0; refCursor = 0; effectCursor = 0 },
    flushEffects: () => {
      while (pendingEffects.length > 0) {
        const { idx, fn, deps } = pendingEffects.shift()
        if (typeof effects[idx]?.cleanup === 'function') effects[idx].cleanup()
        const cleanup = fn()
        effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
      }
    },
    cleanupAll: () => {
      for (const slot of effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      effects.length = 0
      window.close()
    },
  }
}

function buildLongChatDom(count = 1500) {
  const rows = []
  for (let i = 0; i < count; i += 1) {
    rows.push(`<div class="x_flowItem" data-chat-flow-key="k${i}" data-chat-flow-kind="assistant-step"><div class="bt-bubble" id="b${i}">msg ${i}</div></div>`)
  }
  return `<!doctype html><body>
    <div class="x_centerCol" id="center">
      <header class="x_header"><div class="bt-head" id="head"></div></header>
      <div data-conversation-scroll id="scroll">
        <div class="x_root" data-chat-following-tail="" id="root">
          <div class="x_column" data-chat-flow="" id="flow">${rows.join('')}</div>
        </div>
        <div id="toBottomWrap"><button id="toBottomBtn">v</button></div>
      </div>
      <div data-composer-card id="composer"></div>
    </div>
  </body>`
}

test('4586: adapter-dsh performs O(0) selector scans on long-chat streaming/class churn, tracks tail in O(1), skips covered re-queries, and mirrors emptied slots', async () => {
  const env = createEnv(buildLongChatDom(1500))
  const { document, exports } = env
  let setCovered
  const stop = exports.installDshAdapter(document, (fn) => {
    setCovered = fn
    return () => { setCovered = undefined }
  })
  try {
    const center = document.getElementById('center')
    const scroll = document.getElementById('scroll')
    const root = document.getElementById('root')
    const bubble = document.getElementById('b1499')
    const toBottomWrap = document.getElementById('toBottomWrap')
    const toBottomBtn = document.getElementById('toBottomBtn')

    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'true')

    let matchesCalls = 0
    let qsCalls = 0
    let qsaCalls = 0
    const origMatches = env.window.Element.prototype.matches
    const origQs = env.window.Element.prototype.querySelector
    const origQsa = env.window.Element.prototype.querySelectorAll
    const origDocQsa = document.querySelectorAll.bind(document)
    env.window.Element.prototype.matches = function (...args) { matchesCalls += 1; return origMatches.apply(this, args) }
    env.window.Element.prototype.querySelector = function (...args) { qsCalls += 1; return origQs.apply(this, args) }
    env.window.Element.prototype.querySelectorAll = function (...args) { qsaCalls += 1; return origQsa.apply(this, args) }
    document.querySelectorAll = (...args) => { qsaCalls += 1; return origDocQsa(...args) }

    try {
      // 1. 100 unrelated class mutations inside a bubble: zero matches/qs/qsa.
      for (let i = 0; i < 100; i += 1) bubble.className = `bt-bubble tok-${i}`
      await tick()
      assert.equal(matchesCalls, 0, 'unrelated class changes must not call matches()')
      assert.equal(qsCalls, 0, 'unrelated class changes must not call querySelector()')
      assert.equal(qsaCalls, 0, 'unrelated class changes must not call querySelectorAll()')

      // 2. Append and remove 50 leaf markdown elements inside [data-bt-flow]: zero matches/qs/qsa.
      const added = []
      for (let i = 0; i < 50; i += 1) {
        const span = document.createElement('span')
        span.textContent = `chunk ${i}`
        bubble.appendChild(span)
        added.push(span)
      }
      await tick()
      for (const span of added) span.remove()
      await tick()
      assert.equal(matchesCalls, 0, 'bubble leaf streaming must not call matches()')
      assert.equal(qsCalls, 0, 'bubble leaf streaming/removal must not call querySelector()')
      assert.equal(qsaCalls, 0, 'bubble leaf streaming/removal must not call querySelectorAll()')

      // 3. Toggling tail & _toBottomSlot updates data-bt-following-tail in O(1) without scanning scroller.
      const origScrollQs = scroll.querySelector
      let scrollQsCalls = 0
      scroll.querySelector = function (...args) { scrollQsCalls += 1; return origScrollQs.apply(this, args) }
      root.removeAttribute('data-chat-following-tail')
      toBottomWrap.className = 'abc_toBottomSlot'
      await tick()
      assert.equal(toBottomBtn.hasAttribute('data-bt-to-bottom'), true)
      assert.equal(scroll.getAttribute('data-bt-following-tail'), 'false')
      toBottomWrap.className = 'abc_hidden'
      root.setAttribute('data-chat-following-tail', '')
      await tick()
      assert.equal(toBottomBtn.hasAttribute('data-bt-to-bottom'), false)
      assert.equal(scroll.getAttribute('data-bt-following-tail'), 'true')
      assert.equal(scrollQsCalls, 0, 'tail state toggle must not scan the 1,500-row scroller')
      scroll.querySelector = origScrollQs

      // 4. With covered=true, streaming 50 nodes inside flow never re-queries [data-bt-center].
      setCovered(true)
      assert.equal(center.inert, true)
      qsaCalls = 0
      for (let i = 0; i < 50; i += 1) {
        const span = document.createElement('span')
        bubble.appendChild(span)
      }
      await tick()
      assert.equal(qsaCalls, 0, 'streaming while covered must not call querySelectorAll([data-bt-center])')
      setCovered(false)
      assert.equal(center.inert, false)

      // 5. Replacing center while covered transfers inert properly.
      setCovered(true)
      const nextCenter = document.createElement('div')
      nextCenter.className = 'x_centerCol'
      center.replaceWith(nextCenter)
      await tick()
      assert.equal(center.inert, false)
      assert.equal(nextCenter.inert, true)
      assert.equal(nextCenter.getAttribute('aria-hidden'), 'true')
      setCovered(false)

      // 6. Verify direct mirror of CellEmpty data-bt-emptied onto _flowItem and [data-step-process].
      const cellEnv = createEnv()
      cellEnv.exports.installDshAdapter(cellEnv.document)
      const g = cellEnv.document.createElement('div')
      g.setAttribute('data-step-process', '')
      const b = cellEnv.document.createElement('div')
      b.setAttribute('data-step-process-body', '')
      const c = cellEnv.document.createElement('div')
      c.setAttribute('data-chat-flow', '')
      const i1 = cellEnv.document.createElement('div')
      i1.className = 'x_flowItem'
      const s1 = cellEnv.document.createElement('div')
      s1.setAttribute('data-slot', 'conversation.chat.node')
      const m1 = cellEnv.document.createElement('span')
      m1.setAttribute('data-bt-empty', '')
      s1.appendChild(m1)
      i1.appendChild(s1)
      const i2 = cellEnv.document.createElement('div')
      i2.className = 'x_flowItem'
      const s2 = cellEnv.document.createElement('div')
      s2.setAttribute('data-slot', 'conversation.chat.node')
      const m2 = cellEnv.document.createElement('span')
      m2.setAttribute('data-bt-empty', '')
      s2.appendChild(m2)
      i2.appendChild(s2)
      c.append(i1, i2)
      b.appendChild(c)
      g.appendChild(b)
      cellEnv.document.body.appendChild(g)
      await tick()

      cellEnv.exports.CellEmpty({})
      cellEnv.refs[0].current = m1
      cellEnv.flushEffects()
      assert.equal(s1.hasAttribute('data-bt-emptied'), true)
      assert.equal(i1.hasAttribute('data-bt-emptied'), true)
      assert.equal(g.hasAttribute('data-bt-emptied'), false, 'group stays visible while slot2 is not emptied')

      cellEnv.exports.CellEmpty({})
      cellEnv.refs[1].current = m2
      cellEnv.flushEffects()
      assert.equal(i2.hasAttribute('data-bt-emptied'), true)
      assert.equal(g.hasAttribute('data-bt-emptied'), true, 'group hides once all chat node slots are emptied')

      const visible = cellEnv.document.createElement('div')
      s1.appendChild(visible)
      await tick()
      assert.equal(s1.hasAttribute('data-bt-emptied'), false)
      assert.equal(i1.hasAttribute('data-bt-emptied'), false)
      assert.equal(g.hasAttribute('data-bt-emptied'), false, 'visible sibling restores group visibility')

      visible.remove()
      await tick()
      assert.equal(g.hasAttribute('data-bt-emptied'), true, 'removing visible sibling hides empty group again')

      s2.remove()
      await tick()
      assert.equal(g.hasAttribute('data-bt-emptied'), true, 'removing emptied sibling keeps remaining-emptied group hidden')

      const s3 = cellEnv.document.createElement('div')
      s3.setAttribute('data-slot', 'conversation.chat.node')
      c.appendChild(s3)
      await tick()
      assert.equal(g.hasAttribute('data-bt-emptied'), false, 'adding non-emptied slot restores group visibility')

      cellEnv.cleanupAll()
    } finally {
      env.window.Element.prototype.matches = origMatches
      env.window.Element.prototype.querySelector = origQs
      env.window.Element.prototype.querySelectorAll = origQsa
      document.querySelectorAll = origDocQsa
    }
  } finally {
    stop()
    env.cleanupAll()
  }
})

test('4586: header InlineCleanHistory and useTranscriptView avoid body subtree churn and forced layouts on 1,500-row chat', async () => {
  const env = createEnv(buildLongChatDom(1500))
  const { document, exports } = env
  const stopAdapter = exports.installDshAdapter(document)
  try {
    const center = document.getElementById('center')
    const head = document.getElementById('head')
    const scroll = document.getElementById('scroll')
    const flow = document.getElementById('flow')
    const headRef = { current: head }

    let rectReads = 0
    scroll.getBoundingClientRect = () => { rectReads += 1; return { left: 100, top: 0, right: 900, bottom: 700, width: 800, height: 700 } }
    head.getBoundingClientRect = () => { rectReads += 1; return { left: 100, top: 0, right: 900, bottom: 56, width: 800, height: 56 } }
    Object.defineProperty(env.window, 'innerHeight', { value: 800, configurable: true })

    let earlierScans = 0
    const origFlowQsa = flow.querySelectorAll
    flow.querySelectorAll = function (sel) {
      if (String(sel).includes('.bt-earlier')) earlierScans += 1
      return origFlowQsa.call(this, sel)
    }

    // Mount InlineCleanHistory + useTranscriptView.
    exports.InlineCleanHistory({ sessionId: 's1', headRef, roster: {}, actions: {}, useUi: fn => fn({}) })
    exports.useTranscriptView(headRef)
    env.flushEffects()
    env.flushRaf()

    assert.ok(center.querySelector('[data-bt-clean-earlier]'), 'InlineCleanHistory mounted')

    // Only adapter-dsh may keep a document.body subtree:true observer.
    const bodySubtree = env.observerStats.instances.filter(inst => inst.calls.some(c => c.target === document.body && c.options?.subtree))
    assert.equal(bodySubtree.length, 1, 'only adapter-dsh may observe document.body with subtree:true')

    rectReads = 0
    earlierScans = 0
    env.resetStyleReads()
    env.resetRafScheduled()

    // 1. Streaming 50 messages inside [data-bt-flow]: 0 rAFs, 0 .bt-earlier scans, 0 rect/style reads.
    for (let i = 0; i < 50; i += 1) {
      const msg = document.createElement('div')
      msg.className = 'x_flowItem'
      const b = document.createElement('div')
      b.className = 'bt-bubble'
      b.textContent = `stream ${i}`
      msg.appendChild(b)
      flow.appendChild(msg)
    }
    await tick()
    env.flushRaf()
    assert.equal(env.getRafScheduled(), 0, 'flow appends must not schedule InlineCleanHistory or useTranscriptView rAF')
    assert.equal(earlierScans, 0, 'flow appends must not scan querySelectorAll(.bt-earlier)')
    assert.equal(rectReads, 0, 'flow appends must not force getBoundingClientRect()')
    assert.equal(env.getStyleReads(), 0, 'flow appends must not force getComputedStyle()')

    // 2. 20 scroll events with no NewDivider: 0 rect/style reads.
    for (let i = 0; i < 20; i += 1) {
      scroll.dispatchEvent(new env.window.Event('scroll'))
    }
    env.flushRaf()
    assert.equal(rectReads, 0, 'scroll without NewDivider must not call getBoundingClientRect()')
    assert.equal(env.getStyleReads(), 0, 'scroll without NewDivider must not call getComputedStyle()')

    // 3. Toggling data-bt-following-tail updates unpinned with 0 rect/style reads.
    document.getElementById('root').removeAttribute('data-chat-following-tail')
    const btnWrap = document.getElementById('toBottomWrap')
    btnWrap.className = 'abc_toBottomSlot'
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState().unpinned, true)
    assert.equal(rectReads, 0, 'tail flip must not force getBoundingClientRect()')
    assert.equal(env.getStyleReads(), 0, 'tail flip must not force getComputedStyle()')

    // 4. Updating --bt-composer-inset via scroller.style recomputes bottom once.
    scroll.style.setProperty('--bt-composer-inset', '140px')
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState().bottom, 248)
    assert.equal(env.getStyleReads(), 1)

    // 5. Mounting a NewDivider triggers measurement without scroller childList observer;
    //    scrolling checks sep.getBoundingClientRect() while skipping scroller/style reads.
    const sep = document.createElement('div')
    sep.className = 'bt-new-sep'
    let sepRectReads = 0
    sep.getBoundingClientRect = () => { sepRectReads += 1; return { left: 100, top: -10, right: 900, bottom: 20, width: 800, height: 30 } }
    flow.appendChild(sep)
    exports.NewDivider()
    env.refs.at(-1).current = sep
    env.flushEffects()
    env.flushRaf()
    assert.equal(env.getLastState().divider, 'above')
    rectReads = 0
    sepRectReads = 0
    env.resetStyleReads()
    scroll.dispatchEvent(new env.window.Event('scroll'))
    env.flushRaf()
    assert.equal(sepRectReads, 1, 'scroll with NewDivider measures divider rect')
    assert.equal(rectReads, 0, 'scroll with NewDivider still skips scroller/head getBoundingClientRect()')
    assert.equal(env.getStyleReads(), 0, 'scroll with NewDivider still skips getComputedStyle()')

    // 6. Foreign .bt-earlier nested inside [data-bt-flow] still unmounts InlineCleanHistory and restores on removal.
    const wrap = document.createElement('div')
    const foreign = document.createElement('div')
    foreign.className = 'bt-earlier'
    wrap.appendChild(foreign)
    flow.appendChild(wrap)
    await tick()
    env.flushRaf()
    assert.equal(center.querySelector('[data-bt-clean-earlier]'), null, 'nested foreign .bt-earlier unmounts inline history')
    wrap.remove()
    await tick()
    env.flushRaf()
    assert.ok(center.querySelector('[data-bt-clean-earlier]'), 'removing foreign .bt-earlier remounts inline history')
  } finally {
    stopAdapter()
    env.cleanupAll()
  }
})

test('4586: activity-row useRowEntrances avoids O(N) child/offsetHeight scans and useRunningHost ignores non-running flow churn', async () => {
  let nowMs = 1000
  const FakeDate = class extends Date { static now() { return nowMs } }
  const env = createEnv(buildLongChatDom(1500), { dateClass: FakeDate })
  const { document, exports } = env
  const stopAdapter = exports.installDshAdapter(document)
  try {
    const flow = document.getElementById('flow')
    let heightReads = 0
    Object.defineProperty(flow, 'offsetHeight', { configurable: true, get: () => 50000 })
    for (let i = 0; i < 1500; i += 1) {
      const el = flow.children[i]
      Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => { heightReads += 1; return 40 } })
    }

    let runningQueries = 0
    const origDocQs = document.querySelector.bind(document)
    document.querySelector = (sel) => {
      if (String(sel).includes('[data-bt-running]')) runningQueries += 1
      return origDocQs(sel)
    }

    exports.ActivityIndicator({
      sessionId: 'b1',
      useRoster: fn => fn({ byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }),
      useSessionStatus: fn => fn(new Map([['b1', { running: true }]])),
      useLive: fn => fn({}),
      useWork: fn => fn({ turns: { b1: 1000 } }),
      actions: { clearLive() {} },
    })
    env.flushEffects()
    env.flushRaf()

    assert.equal(heightReads, 1, 'initial seed on 1,500 rows must read offsetHeight only once from the tail')
    heightReads = 0
    runningQueries = 0
    nowMs += 1500

    // 1. Streaming 30 leaf chunks inside an existing bubble: 0 offsetHeight reads, 0 [data-bt-running] scans.
    const lastBubble = document.getElementById('b1499')
    for (let i = 0; i < 30; i += 1) {
      const s = document.createElement('span')
      lastBubble.appendChild(s)
    }
    await tick()
    env.flushRaf()
    assert.equal(heightReads, 0, 'bubble streaming must read 0 offsetHeights')
    assert.equal(runningQueries, 0, 'bubble streaming must not scan for [data-bt-running]')

    // 2. Prepending a historical row before lastSeen: 0 offsetHeight reads, no entrance animation.
    const older = document.createElement('div')
    older.setAttribute('data-chat-flow-key', 'older')
    older.setAttribute('data-chat-flow-kind', 'assistant-step')
    Object.defineProperty(older, 'offsetHeight', { configurable: true, get: () => { heightReads += 1; return 40 } })
    flow.insertBefore(older, flow.firstChild)
    await tick()
    env.flushRaf()
    assert.equal(older.getAttribute('data-bt-flow-key'), 'older', 'adapter-dsh mirrors data-chat-flow-key')
    assert.equal(heightReads, 0, 'prepended history row must skip offsetHeight read')
    assert.equal(older.dataset.btEnter, undefined, 'prepended history row must not animate')

    // 3. Appending 1 new tail row: exactly 1 offsetHeight read, animates as new.
    const newest = document.createElement('div')
    newest.setAttribute('data-chat-flow-key', 'k1500')
    newest.setAttribute('data-chat-flow-kind', 'assistant-step')
    Object.defineProperty(newest, 'offsetHeight', { configurable: true, get: () => { heightReads += 1; return 40 } })
    flow.appendChild(newest)
    await tick()
    env.flushRaf()
    assert.equal(newest.getAttribute('data-bt-flow-key'), 'k1500')
    assert.equal(heightReads, 1, 'appending 1 tail row must read offsetHeight once (not 1,500 times)')
    assert.equal(newest.dataset.btEnter, 'new')

    // 4. Bulk appending 5 rows at tail: none animate.
    const bulk = []
    for (let i = 0; i < 5; i += 1) {
      const r = document.createElement('div')
      r.setAttribute('data-chat-flow-key', `bulk-${i}`)
      r.setAttribute('data-chat-flow-kind', 'assistant-step')
      Object.defineProperty(r, 'offsetHeight', { configurable: true, get: () => 40 })
      flow.appendChild(r)
      bulk.push(r)
    }
    await tick()
    env.flushRaf()
    assert.equal(bulk.some(r => r.dataset.btEnter !== undefined), false, 'bulk tail append (>3) must not animate')

    // 5. Removing lastSeen and appending a new row recovers cleanly and animates.
    bulk.at(-1).remove()
    const recovered = document.createElement('div')
    recovered.setAttribute('data-chat-flow-key', 'recovered')
    recovered.setAttribute('data-chat-flow-kind', 'assistant-step')
    Object.defineProperty(recovered, 'offsetHeight', { configurable: true, get: () => 40 })
    flow.appendChild(recovered)
    await tick()
    env.flushRaf()
    assert.equal(recovered.dataset.btEnter, 'new', 'recovering after lastSeen removal still animates tail row')

    // 6. Mounting [data-chat-running] inside a wrapper triggers discovery and switches to narrow mode.
    const wrap = document.createElement('div')
    const run = document.createElement('div')
    run.setAttribute('data-chat-running', '')
    wrap.appendChild(run)
    flow.appendChild(wrap)
    await tick()
    env.flushRaf()
    assert.equal(run.hasAttribute('data-bt-running'), true)
    assert.ok(runningQueries >= 1, 'mounting [data-bt-running] must re-run host discovery')
  } finally {
    stopAdapter()
    env.cleanupAll()
  }
})

test('4586: CellEmpty shares exactly 1 MutationObserver across 500 slots with zero subtree observations and disconnects cleanly', async () => {
  const env = createEnv()
  const { document, exports } = env
  const slots = []
  const markers = []
  for (let i = 0; i < 500; i += 1) {
    const slot = document.createElement('div')
    slot.setAttribute('data-bt-slot', 'conversation.chat.node')
    const marker = document.createElement('span')
    marker.setAttribute('data-bt-empty', '')
    slot.appendChild(marker)
    document.body.appendChild(slot)
    slots.push(slot)
    markers.push(marker)
  }

  for (let i = 0; i < 500; i += 1) {
    exports.CellEmpty({})
    env.refs[i].current = markers[i]
  }
  env.flushEffects()

  assert.equal(env.observerStats.created, 1, '500 CellEmpty markers must share exactly 1 MutationObserver')
  assert.equal(env.observerStats.active, 1)
  assert.equal(env.observerStats.subtreeObserves, 0, 'CellEmpty observer must never use subtree:true')
  assert.equal(slots.every(s => s.hasAttribute('data-bt-emptied')), true)

  // Adding a second CellEmpty in slot 250 still keeps 1 observer.
  const extraMark = document.createElement('span')
  extraMark.setAttribute('data-bt-empty', '')
  slots[250].appendChild(extraMark)
  exports.CellEmpty({})
  env.refs[500].current = extraMark
  env.flushEffects()
  assert.equal(env.observerStats.created, 1)

  // Adding a visible node to slot 250 clears only slot 250.
  const visible = document.createElement('div')
  slots[250].appendChild(visible)
  await tick()
  assert.equal(slots[250].hasAttribute('data-bt-emptied'), false)
  assert.equal(slots[249].hasAttribute('data-bt-emptied'), true)
  assert.equal(slots[251].hasAttribute('data-bt-emptied'), true)

  visible.remove()
  await tick()
  assert.equal(slots[250].hasAttribute('data-bt-emptied'), true)

  // Unmounting all 501 markers removes their DOM nodes, clears data-bt-emptied, and disconnects the shared observer.
  for (const m of markers) m.remove()
  extraMark.remove()
  env.cleanupAll()
  assert.equal(env.observerStats.active, 0, 'shared CellEmpty observer must disconnect when last marker unmounts')
  assert.equal(slots.every(s => !s.hasAttribute('data-bt-emptied')), true)
})

test('4586: styles-dsh eliminates redundant :has(.bt-secret) and nested/negated :has() on [data-step-process] while preserving #3625 content-visibility contract', () => {
  const css = `${DSH_SHELL_CSS}\n${DSH_CONVERSATION_CSS}`
  assert.doesNotMatch(css, /\[data-step-process\]:has\(\.bt-secret\)/, 'redundant :has(.bt-secret) duplicates removed')
  assert.doesNotMatch(css, /\[data-step-process\]:has\(> \[data-step-process-body\]/, 'descendant :has() on [data-step-process] replaced by data-bt-emptied')
  assert.doesNotMatch(css, /:has\([^)]*:has\(/, 'no nested :has() allowed')
  assert.ok(DSH_CONVERSATION_CSS.includes('[data-step-process][data-bt-emptied]{display:none!important}'))
  assert.ok(DSH_CONVERSATION_CSS.includes('[class*="_flowItem"][data-bt-emptied],[class*="_flowItem"]:has(> [data-slot="conversation.chat.node"]:empty){display:none!important}'))
  // #3625 safety: keep content-visibility:visible!important on step-process bodies (non-inherited) so
  // DSH hidden="until-found" never blanks inline DS Bot cards/replies, while .bt-bubble stays auto.
  assert.ok(DSH_CONVERSATION_CSS.includes('[data-step-process]>[data-step-process-body]{display:block!important;content-visibility:visible!important;'))
  assert.ok(DSH_CONVERSATION_CSS.includes(':is([data-step-process],[data-turn-process-hidden])[hidden]{content-visibility:visible!important}'))
  assert.ok(CONVERSATION_CSS.includes('.bt-bubble,.bt-ububble{content-visibility:auto;contain-intrinsic-size:auto 160px}'))
})

test('4586 review fixes: _toBottomSlot class tweak keeps unpinned tail, self-attributed scroller keeps following, useRunningHost observes initial empty mount and ancestor replacement, and useRowEntrances recovers after initial tail removal', async () => {
  // 1. _toBottomSlot modifier class update while scrolled up must NOT flip data-bt-following-tail to true,
  //    and removing _toBottomSlot must clean up tracking without re-adding the wrapper.
  {
    const env = createEnv(`<!doctype html><body>
      <div data-conversation-scroll data-chat-following-tail id="selfScroll">
        <div id="wrap" class="abc_toBottomSlot"><button id="btn">v</button></div>
      </div>
    </body>`)
    const { document, exports } = env
    const stop = exports.installDshAdapter(document)
    try {
      const scroller = document.getElementById('selfScroll')
      const wrap = document.getElementById('wrap')
      const btn = document.getElementById('btn')

      // Self-attributed [data-conversation-scroll][data-chat-following-tail] must keep following='true'
      // even when a _toBottomSlot button descendant exists.
      assert.equal(scroller.getAttribute('data-bt-following-tail'), 'true')

      // Drop data-chat-following-tail -> flips false because _toBottomSlot > button is tracked.
      scroller.removeAttribute('data-chat-following-tail')
      await tick()
      assert.equal(btn.hasAttribute('data-bt-to-bottom'), true)
      assert.equal(scroller.getAttribute('data-bt-following-tail'), 'false')

      // Updating class while keeping _toBottomSlot (syncFlag returns false because attr unchanged) must STAY false.
      wrap.className = 'abc_toBottomSlot abc_visible'
      await tick()
      assert.equal(btn.hasAttribute('data-bt-to-bottom'), true)
      assert.equal(scroller.getAttribute('data-bt-following-tail'), 'false')

      // Removing _toBottomSlot clears button flag and flips tail back to true; later class edit stays true.
      wrap.className = 'abc_hidden'
      await tick()
      assert.equal(btn.hasAttribute('data-bt-to-bottom'), false)
      assert.equal(scroller.getAttribute('data-bt-following-tail'), 'true')
      wrap.className = 'abc_hidden abc_idle'
      await tick()
      assert.equal(btn.hasAttribute('data-bt-to-bottom'), false)
      assert.equal(scroller.getAttribute('data-bt-following-tail'), 'true')
    } finally {
      stop()
      env.cleanupAll()
    }
  }

  // 2. useRunningHost attaches global observer when [data-bt-flow] is absent on initial mount,
  //    discovers late-mounted [data-bt-flow], and re-attaches when a higher ancestor is replaced.
  {
    const env = createEnv('<!doctype html><body><div id="stage"></div></body>')
    const { document, exports } = env
    const findPortalTarget = (node) => {
      if (!node || typeof node !== 'object') return null
      if (node.props?.className === 'bt-typing') return node
      return null
    }
    const renderIndicator = () => {
      env.resetRender()
      return exports.ActivityIndicator({
        sessionId: 'b1',
        useRoster: fn => fn({ byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }),
        useSessionStatus: fn => fn(new Map([['b1', { running: true }]])),
        useLive: fn => fn({}),
        useWork: fn => fn({ turns: { b1: 1000 } }),
        actions: { clearLive() {} },
      })
    }
    renderIndicator()
    env.flushEffects()
    env.flushRaf()

    // Late-mount [data-bt-flow] without [data-bt-running] inside #outer > #mid > #flow1.
    const stage = document.getElementById('stage')
    const outer = document.createElement('div')
    const mid = document.createElement('div')
    const flow1 = document.createElement('div')
    flow1.id = 'flow1'
    flow1.setAttribute('data-bt-flow', '')
    mid.appendChild(flow1)
    outer.appendChild(mid)
    stage.appendChild(outer)
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow1', 'useRunningHost must discover late-mounted [data-bt-flow]')

    // Replace ancestor #outer (above flow1.parentElement #mid) with #outer2 > #mid2 > #flow2.
    const outer2 = document.createElement('div')
    const mid2 = document.createElement('div')
    const flow2 = document.createElement('div')
    flow2.id = 'flow2'
    flow2.setAttribute('data-bt-flow', '')
    mid2.appendChild(flow2)
    outer2.appendChild(mid2)
    outer.replaceWith(outer2)
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow2', 'useRunningHost must rebind after ancestor replacement above parentElement')
    assert.equal(findPortalTarget(renderIndicator()), null)
    env.cleanupAll()
  }

  // 3. useRowEntrances recovers lastSeen when the initially seeded tail row is removed,
  //    so subsequent tail append still animates and prepended history never animates.
  {
    let nowMs = 1000
    const FakeDate = class extends Date { static now() { return nowMs } }
    const env = createEnv('<!doctype html><body><div data-bt-flow id="flow"><div id="r0" data-bt-flow-key="r0"></div><div id="r1" data-bt-flow-key="r1"></div></div></body>', { dateClass: FakeDate })
    const { document, exports } = env
    const flow = document.getElementById('flow')
    for (const el of flow.children) Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => 40 })
    exports.ActivityIndicator({
      sessionId: 'b1',
      useRoster: fn => fn({ byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }),
      useSessionStatus: fn => fn(new Map([['b1', { running: true }]])),
      useLive: fn => fn({}),
      useWork: fn => fn({ turns: { b1: 1000 } }),
      actions: { clearLive() {} },
    })
    env.flushEffects()
    env.flushRaf()

    nowMs += 1500
    // Remove initial tail row r1 (only row marked seen by seedFromTail), then simultaneously prepend history and append tail.
    document.getElementById('r1').remove()
    const older = document.createElement('div')
    older.setAttribute('data-bt-flow-key', 'older')
    older.setAttribute('data-bt-flow-kind', 'assistant-step')
    Object.defineProperty(older, 'offsetHeight', { configurable: true, get: () => 40 })
    flow.insertBefore(older, flow.firstChild)
    const newer = document.createElement('div')
    newer.setAttribute('data-bt-flow-key', 'r2')
    newer.setAttribute('data-bt-flow-kind', 'assistant-step')
    Object.defineProperty(newer, 'offsetHeight', { configurable: true, get: () => 40 })
    flow.appendChild(newer)
    await tick()
    env.flushRaf()

    assert.equal(older.dataset.btEnter, undefined, 'prepended history after initial tail removal must not animate')
    assert.equal(newer.dataset.btEnter, 'new', 'tail append after initial tail removal must still animate')
    env.cleanupAll()
  }
})

test('4586 round-2 review fixes: stale _flowItem data-bt-emptied clears on resync/replacement/removal, useRowEntrances survives adapter-dsh remount order, and useRunningHost tracks multi-flow migration and data-bt-flow removal', async () => {
  // 1. Stale data-bt-emptied on _flowItem clears on adapter resync, slot replacement, and slot removal.
  {
    const env = createEnv(`<!doctype html><body>
      <div class="x_flowItem" id="staleItem" data-bt-emptied="">
        <div data-slot="conversation.chat.node" id="visibleSlot"><span>content</span></div>
      </div>
      <div data-chat-flow="" id="flow">
        <div class="x_flowItem" id="replaceItem" data-bt-emptied="">
          <div data-slot="conversation.chat.node" data-bt-emptied="" id="oldSlot"></div>
        </div>
        <div class="x_flowItem" id="removeItem" data-bt-emptied="">
          <div data-slot="conversation.chat.node" data-bt-emptied="" id="goneSlot"></div>
        </div>
      </div>
    </body>`)
    const { document, exports } = env
    const stop = exports.installDshAdapter(document)
    try {
      const staleItem = document.getElementById('staleItem')
      assert.equal(staleItem.hasAttribute('data-bt-emptied'), false, 'resync clears stale data-bt-emptied on _flowItem when slot is no longer emptied')

      const replaceItem = document.getElementById('replaceItem')
      assert.equal(replaceItem.hasAttribute('data-bt-emptied'), true)
      const replacement = document.createElement('div')
      replacement.setAttribute('data-slot', 'conversation.chat.node')
      document.getElementById('oldSlot').replaceWith(replacement)
      await tick()
      assert.equal(replaceItem.hasAttribute('data-bt-emptied'), false, 'replacing emptied slot with visible slot clears _flowItem data-bt-emptied')

      const removeItem = document.getElementById('removeItem')
      assert.equal(removeItem.hasAttribute('data-bt-emptied'), true)
      document.getElementById('goneSlot').remove()
      await tick()
      assert.equal(removeItem.hasAttribute('data-bt-emptied'), false, 'removing emptied slot clears _flowItem data-bt-emptied')
    } finally {
      stop()
      env.cleanupAll()
    }
  }

  // 2. useRowEntrances detects newly appended rows even when adapter-dsh's observer is created AFTER it (shell remount).
  {
    let nowMs = 1000
    const FakeDate = class extends Date { static now() { return nowMs } }
    const env = createEnv('<!doctype html><body><div data-chat-flow id="flow" data-bt-flow=""><div data-chat-flow-key="r0" data-bt-flow-key="r0"></div></div></body>', { dateClass: FakeDate })
    const { document, exports } = env
    const flow = document.getElementById('flow')
    Object.defineProperty(flow.children[0], 'offsetHeight', { configurable: true, get: () => 40 })
    exports.ActivityIndicator({
      sessionId: 'b1',
      useRoster: fn => fn({ byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }),
      useSessionStatus: fn => fn(new Map([['b1', { running: true }]])),
      useLive: fn => fn({}),
      useWork: fn => fn({ turns: { b1: 1000 } }),
      actions: { clearLive() {} },
    })
    env.flushEffects()
    env.flushRaf()

    // Install adapter-dsh AFTER useRowEntrances so adapter-dsh's MO runs AFTER useRowEntrances's MO.
    const stopAdapter = exports.installDshAdapter(document)
    try {
      nowMs += 1500
      const next = document.createElement('div')
      next.setAttribute('data-chat-flow-key', 'r1')
      next.setAttribute('data-chat-flow-kind', 'assistant-step')
      Object.defineProperty(next, 'offsetHeight', { configurable: true, get: () => 40 })
      flow.appendChild(next)
      await tick()
      env.flushRaf()
      assert.equal(next.getAttribute('data-bt-flow-key'), 'r1')
      assert.equal(next.dataset.btEnter, 'new', 'row appended with only data-chat-flow-key must still animate when adapter-dsh observer runs second')
    } finally {
      stopAdapter()
      env.cleanupAll()
    }
  }

  // 3. useRunningHost migrates to a sibling [data-bt-flow] when [data-bt-running] mounts there,
  //    and re-queries if data-bt-flow is removed from the current host.
  {
    const env = createEnv(`<!doctype html><body>
      <div data-bt-scroll id="sc">
        <div data-bt-flow id="flow1"></div>
        <div data-bt-flow id="flow2"></div>
      </div>
    </body>`)
    const { document, exports } = env
    exports.ActivityIndicator({
      sessionId: 'b1',
      useRoster: fn => fn({ byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }),
      useSessionStatus: fn => fn(new Map([['b1', { running: true }]])),
      useLive: fn => fn({}),
      useWork: fn => fn({ turns: { b1: 1000 } }),
      actions: { clearLive() {} },
    })
    env.flushEffects()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow1')

    const run = document.createElement('div')
    run.setAttribute('data-bt-running', '')
    document.getElementById('flow2').appendChild(run)
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow2', 'must migrate to sibling flow once [data-bt-running] appears there')

    document.getElementById('flow2').removeAttribute('data-bt-flow')
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow1', 'must fall back when current host loses data-bt-flow')
    env.cleanupAll()
  }
})

test('4586 round-3 review fixes: useRunningHost survives [data-bt-scroll] replacement, sibling-branch flow mount, and body portal churn; seedScroller keeps self-attributed data-chat-following-tail', async () => {
  // 1. Replacing [data-bt-scroll] while in global-subtree mode rebinds observer and discovers the new running flow,
  //    while unrelated document.body portals (HoverTip/PopoverMenu) cause zero running queries or observer rebinds.
  {
    const env = createEnv(`<!doctype html><body>
      <div id="shell">
        <div data-bt-scroll id="scroll1"></div>
      </div>
    </body>`)
    const { document, exports } = env
    let runningQueries = 0
    const origDocQs = document.querySelector.bind(document)
    document.querySelector = (sel) => {
      if (String(sel).includes('[data-bt-running]')) runningQueries += 1
      return origDocQs(sel)
    }

    exports.ActivityIndicator({
      sessionId: 'b1',
      useRoster: fn => fn({ byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }),
      useSessionStatus: fn => fn(new Map([['b1', { running: true }]])),
      useLive: fn => fn({}),
      useWork: fn => fn({ turns: { b1: 1000 } }),
      actions: { clearLive() {} },
    })
    env.flushEffects()
    env.flushRaf()
    assert.equal(env.getLastState(), null)

    const mo = env.observerStats.instances[0]
    const callsBeforePortal = mo.calls.length
    runningQueries = 0
    env.resetRafScheduled()

    const tip = document.createElement('div')
    tip.className = 'bt-hover-tip'
    tip.textContent = 'Tooltip'
    document.body.appendChild(tip)
    await tick()
    tip.remove()
    await tick()
    env.flushRaf()
    assert.equal(runningQueries, 0, 'unrelated document.body portal churn must not trigger [data-bt-running] queries')
    assert.equal(env.getRafScheduled(), 0, 'unrelated document.body portal churn must not schedule find()')
    assert.equal(mo.calls.length, callsBeforePortal, 'unrelated document.body portal churn must not rebind observer')

    // Replace [data-bt-scroll] with a new scroller containing a flow and running slot.
    const scroll2 = document.createElement('div')
    scroll2.id = 'scroll2'
    scroll2.setAttribute('data-bt-scroll', '')
    const flow2 = document.createElement('div')
    flow2.id = 'flow2'
    flow2.setAttribute('data-bt-flow', '')
    const run2 = document.createElement('div')
    run2.setAttribute('data-bt-running', '')
    flow2.appendChild(run2)
    scroll2.appendChild(flow2)
    document.getElementById('scroll1').replaceWith(scroll2)
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow2', 'replacing [data-bt-scroll] in global-subtree mode must discover new flow')

    // Also verify replacing [data-bt-scroll] with an empty scroller keeps watching the new scroller for late flows.
    run2.remove()
    flow2.remove()
    const scroll3 = document.createElement('div')
    scroll3.id = 'scroll3'
    scroll3.setAttribute('data-bt-scroll', '')
    scroll2.replaceWith(scroll3)
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState(), null)
    const flow3 = document.createElement('div')
    flow3.id = 'flow3'
    flow3.setAttribute('data-bt-flow', '')
    scroll3.appendChild(flow3)
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow3', 'late flow inside replacement [data-bt-scroll] must be discovered')

    env.cleanupAll()
  }

  // 2. Single [data-bt-flow] without [data-bt-running] under [data-bt-scroll] must still migrate when a second
  //    [data-bt-flow] with [data-bt-running] mounts inside a sibling branch wrapper.
  {
    const env = createEnv(`<!doctype html><body>
      <div data-bt-scroll id="scroll">
        <div id="branch1"><div data-bt-flow id="flow1"></div></div>
        <div id="branch2"></div>
      </div>
    </body>`)
    const { document, exports } = env
    exports.ActivityIndicator({
      sessionId: 'b1',
      useRoster: fn => fn({ byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {} }),
      useSessionStatus: fn => fn(new Map([['b1', { running: true }]])),
      useLive: fn => fn({}),
      useWork: fn => fn({ turns: { b1: 1000 } }),
      actions: { clearLive() {} },
    })
    env.flushEffects()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow1')

    const mo = env.observerStats.instances[0]
    const callsBeforePortal = mo.calls.length
    env.resetRafScheduled()
    const popover = document.createElement('div')
    popover.className = 'bt-popover'
    document.body.appendChild(popover)
    await tick()
    popover.remove()
    await tick()
    env.flushRaf()
    assert.equal(env.getRafScheduled(), 0, 'body portal churn while awaiting [data-bt-running] must not schedule find()')
    assert.equal(mo.calls.length, callsBeforePortal, 'body portal churn while awaiting [data-bt-running] must not rebind observer')

    const flow2 = document.createElement('div')
    flow2.id = 'flow2'
    flow2.setAttribute('data-bt-flow', '')
    const run2 = document.createElement('div')
    run2.setAttribute('data-bt-running', '')
    flow2.appendChild(run2)
    document.getElementById('branch2').appendChild(flow2)
    await tick()
    env.flushRaf()
    assert.equal(env.getLastState()?.id, 'flow2', 'must migrate to second [data-bt-flow] mounted inside sibling branch')

    env.cleanupAll()
  }

  // 3. createTailTracker().seedScroller preserves self-attributed [data-conversation-scroll][data-chat-following-tail]
  //    both when data-conversation-scroll is added dynamically and on synchronous CellEmpty ancestor sync before MO flush.
  {
    const env = createEnv(`<!doctype html><body>
      <div id="dynScroll" data-chat-following-tail>
        <div class="abc_toBottomSlot"><button id="dynBtn">v</button></div>
      </div>
    </body>`)
    const { document, exports } = env
    const stop = exports.installDshAdapter(document)
    try {
      const dynScroll = document.getElementById('dynScroll')
      dynScroll.setAttribute('data-conversation-scroll', '')
      await tick()
      assert.equal(dynScroll.getAttribute('data-bt-following-tail'), 'true', 'dynamic seedScroller must preserve self data-chat-following-tail')

      dynScroll.removeAttribute('data-chat-following-tail')
      await tick()
      assert.equal(dynScroll.getAttribute('data-bt-following-tail'), 'false', 'removing self data-chat-following-tail flips state to false')

      // Synchronous host-ancestor sync on a newly mounted self-attributed scroller before MutationObserver flushes.
      const syncScroll = document.createElement('div')
      syncScroll.setAttribute('data-conversation-scroll', '')
      syncScroll.setAttribute('data-chat-following-tail', '')
      const toBottom = document.createElement('div')
      toBottom.className = 'abc_toBottomSlot'
      const btn = document.createElement('button')
      toBottom.appendChild(btn)
      const slot = document.createElement('div')
      slot.setAttribute('data-slot', 'conversation.chat.node')
      const marker = document.createElement('span')
      marker.setAttribute('data-bt-empty', '')
      slot.appendChild(marker)
      syncScroll.append(toBottom, slot)
      document.body.appendChild(syncScroll)

      exports.CellEmpty({})
      env.refs[0].current = marker
      env.flushEffects()
      assert.equal(syncScroll.getAttribute('data-bt-following-tail'), 'true', 'syncHostAncestors -> seedScroller before MO flush must preserve self data-chat-following-tail')
      await tick()
      assert.equal(syncScroll.getAttribute('data-bt-following-tail'), 'true')
    } finally {
      stop()
      env.cleanupAll()
    }
  }
})
