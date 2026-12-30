import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const PRELOAD_SOURCE = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')

function mountCaptionColors({
  platform = 'win32',
  mica = true,
  columnBg = 'rgb(250, 250, 250)',
  columnFg = 'rgb(20, 20, 20)',
  overlayLayers = [],
  canvasPixel = [10, 20, 30, 255],
  hidden = false,
} = {}) {
  const sent = []
  const observed = []
  let observerCallback
  let canvasCreated = 0
  const timers = new Map()
  let nextTimerId = 1
  const rafs = new Map()
  let nextRafId = 1
  const docListeners = new Map()
  const winListeners = new Map()
  const headListeners = new Map()

  const addTo = (map, type, fn) => { (map.get(type) ?? map.set(type, new Set()).get(type)).add(fn) }
  const fire = (map, type, event = {}) => { for (const fn of [...(map.get(type) ?? [])]) fn(event) }

  let bg = columnBg
  let fg = columnFg
  let layers = overlayLayers
  let isHidden = hidden

  const frame = {
    nodeType: 1,
    nodeName: 'DIV',
    parentElement: null,
    contains(el) { return el === this || el === col },
  }
  const col = {
    nodeType: 1,
    nodeName: 'DIV',
    parentElement: frame,
    getBoundingClientRect: () => ({ width: 320, height: 600 }),
    contains(el) { return el === this },
  }
  const titleEl = { nodeType: 1, nodeName: 'TITLE', parentElement: null }
  const titleText = { nodeType: 3, nodeName: '#text', parentElement: titleEl }
  const styleEl = { nodeType: 1, nodeName: 'STYLE', parentElement: null }
  const head = {
    nodeType: 1,
    nodeName: 'HEAD',
    contains(el) { return el === head || el === titleEl || el === titleText || el === styleEl },
    addEventListener(type, fn) { addTo(headListeners, type, fn) },
  }
  titleEl.parentElement = head
  styleEl.parentElement = head
  const body = {
    nodeType: 1,
    nodeName: 'BODY',
    dataset: {},
    getAttribute: () => null,
  }
  const root = {
    nodeType: 1,
    nodeName: 'HTML',
    dataset: {},
    style: { setProperty() {} },
    getAttribute: () => null,
  }

  class FakeMutationObserver {
    constructor(cb) {
      if (observed.length >= 1) observerCallback = cb
      this.cb = cb
    }
    observe(target, options) {
      observed.push({ target, options, cb: this.cb })
      // Identify captionColors' observer (observes document.body with childList: true).
      if (target === body && options?.childList === true) observerCallback = this.cb
    }
  }

  const document = {
    readyState: 'complete',
    documentElement: root,
    body,
    head,
    get hidden() { return isHidden },
    querySelector(selector) {
      if (selector.includes('_sidebarCol') || selector.includes('_rightbarCol') || selector.includes('_centerCol')) return col
      return null
    },
    elementsFromPoint() {
      return [...layers, col, frame]
    },
    createElement(tag) {
      if (tag === 'canvas') {
        canvasCreated += 1
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              clearRect() {},
              fillRect() {},
              set fillStyle(v) { this._fill = v },
              getImageData() { return { data: canvasPixel } },
            }
          },
        }
      }
      return { style: {}, dataset: {}, append() {}, setAttribute() {}, addEventListener() {} }
    },
    addEventListener(type, fn) { addTo(docListeners, type, fn) },
    removeEventListener() {},
  }

  const windowObj = {
    innerWidth: 1200,
    addEventListener(type, fn) { addTo(winListeners, type, fn) },
    removeEventListener() {},
  }

  const ipcRenderer = {
    send(channel, ...args) { if (channel === 'ds-bot:caption-colors') sent.push(args) },
    on() {},
    invoke: async () => undefined,
    removeAllListeners() {},
  }

  const fakeProcess = {
    platform,
    argv: [
      'electron',
      '--ds-bot-origin=http://127.0.0.1:43117',
      '--ds-bot-caption=36',
      ...(mica ? ['--ds-bot-material=mica'] : []),
    ],
  }

  const sandbox = {
    process: fakeProcess,
    require(name) {
      if (name === 'electron') return { contextBridge: { exposeInMainWorld() {} }, ipcRenderer }
      throw new Error(`unexpected require ${name}`)
    },
    location: { origin: 'http://127.0.0.1:43117', href: 'http://127.0.0.1:43117/' },
    document,
    window: windowObj,
    innerWidth: 1200,
    MutationObserver: FakeMutationObserver,
    HTMLElement: class {},
    getComputedStyle(element, pseudo) {
      if (element === col) return { backgroundColor: bg, color: fg }
      if (element === frame) return { backgroundColor: 'rgba(0, 0, 0, 0)', color: fg }
      const found = layers.find(layer => layer === element)
      if (found) {
        if (pseudo === '::before') return { backgroundColor: found.before ?? 'rgba(0, 0, 0, 0)' }
        if (pseudo === '::after') return { backgroundColor: found.after ?? 'rgba(0, 0, 0, 0)' }
        return { backgroundColor: found.bg ?? 'rgba(0, 0, 0, 0)' }
      }
      return { backgroundColor: 'rgba(0, 0, 0, 0)', color: fg }
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    requestAnimationFrame(fn) {
      const id = nextRafId++
      rafs.set(id, fn)
      return id
    },
    cancelAnimationFrame(id) { rafs.delete(id) },
    console,
  }

  runInNewContext(PRELOAD_SOURCE, sandbox)

  const flushTimers = () => {
    for (const [id, entry] of [...timers]) {
      timers.delete(id)
      entry.fn()
    }
  }
  const flushRafs = () => {
    for (const [id, fn] of [...rafs]) {
      rafs.delete(id)
      fn()
    }
  }

  return {
    sent,
    observed,
    body,
    root,
    head,
    frame,
    titleEl,
    titleText,
    styleEl,
    get canvasCreated() { return canvasCreated },
    get pendingTimers() { return timers.size },
    get pendingRafs() { return rafs.size },
    setColors(nextBg, nextFg = fg) { bg = nextBg; fg = nextFg },
    setLayers(next) { layers = next },
    setHidden(value) { isHidden = value; fire(docListeners, 'visibilitychange') },
    mutate(records) { observerCallback?.(records) },
    resize() { fire(winListeners, 'resize') },
    headLoad() { fire(headListeners, 'load') },
    flushTimers,
    flushRafs,
  }
}

test('the Windows transcript guard does not follow the shared frameless titlebar onto macOS', () => {
  const windows = mountCaptionColors().root.dataset
  const mac = mountCaptionColors({ platform: 'darwin' }).root.dataset
  assert.equal(windows.dsbWindows, '')
  assert.equal(mac.windowsTitlebar, '')
  assert.equal(mac.dsbWindows, undefined)
})

test('captionColors parses rgb/rgba and composites dialog overlays in pure JS without creating a canvas', () => {
  const layer = {
    contains: () => false,
    bg: 'rgba(0, 0, 0, 0.5)',
    before: 'rgba(0, 0, 0, 0)',
    after: 'rgba(0, 0, 0, 0)',
  }
  const env = mountCaptionColors({
    columnBg: 'rgb(200, 100, 50)',
    columnFg: 'rgb(10, 20, 30)',
    overlayLayers: [layer],
  })
  // 50% black over rgb(200, 100, 50) => rgb(100, 50, 25)
  assert.deepEqual(env.sent, [['rgb(100, 50, 25)', 'rgb(10, 20, 30)']])
  assert.equal(env.canvasCreated, 0, 'pure-JS parser handles standard rgb/rgba without canvas readback')
})

test('captionColors falls back to lazy canvas only for exotic color formats', () => {
  const env = mountCaptionColors({
    columnBg: 'oklch(0.7 0.1 200)',
    columnFg: 'rgb(15, 15, 15)',
    canvasPixel: [120, 130, 140, 255],
  })
  assert.deepEqual(env.sent, [['rgb(120, 130, 140)', 'rgb(15, 15, 15)']])
  assert.equal(env.canvasCreated, 1, 'canvas is lazily created once for exotic color format')
})

test('captionColors scopes MutationObservers to exclude body subtree and head characterData/title updates', () => {
  const env = mountCaptionColors()
  const bodyObs = env.observed.find(entry => entry.target === env.body && entry.options.childList === true)
  assert.ok(bodyObs, 'body observer registered')
  assert.equal(bodyObs.options.subtree, undefined, 'body observer must not watch subtree')
  assert.deepEqual([...bodyObs.options.attributeFilter], ['data-ds-dark-theme', 'data-bt-material', 'data-bt-bg', 'style'])

  const headObs = env.observed.find(entry => entry.target === env.head)
  assert.ok(headObs, 'head observer registered')
  assert.equal(headObs.options.characterData, undefined, 'head observer must not watch characterData')

  const frameObs = env.observed.find(entry => entry.target === env.frame)
  assert.ok(frameObs, 'frame observer registered')
  assert.equal(frameObs.options.childList, true, 'frame observer tracks drawer mask/overlay children')
  assert.ok(frameObs.options.attributeFilter.includes('data-rightbar-collapsed'))
  assert.ok(frameObs.options.attributeFilter.includes('data-sidebar-drawer'))
  assert.ok(frameObs.options.attributeFilter.includes('data-drawer-open'))

  // Title text change in <head> must NOT schedule work.
  env.setColors('rgb(1, 2, 3)')
  env.mutate([{ type: 'childList', target: env.titleEl, addedNodes: [env.titleText], removedNodes: [] }])
  assert.equal(env.pendingTimers, 0)
  assert.equal(env.pendingRafs, 0)

  // Adding a <style> node in <head> DOES schedule a coalesced update.
  env.mutate([{ type: 'childList', target: env.head, addedNodes: [env.styleEl], removedNodes: [] }])
  assert.equal(env.pendingTimers, 1)
  env.flushTimers()
  env.flushRafs()
  assert.deepEqual(env.sent.at(-1), ['rgb(1, 2, 3)', 'rgb(20, 20, 20)'])

  // Persistent portal root added under body gets observed (shallow childList) without watching #root.
  const modalRoot = { nodeType: 1, nodeName: 'DIV', id: 'modal-root' }
  const appRoot = { nodeType: 1, nodeName: 'DIV', id: 'root' }
  env.mutate([{ type: 'childList', target: env.body, addedNodes: [modalRoot, appRoot], removedNodes: [] }])
  assert.ok(env.observed.some(entry => entry.target === modalRoot && entry.options.childList === true && !entry.options.subtree))
  assert.equal(env.observed.some(entry => entry.target === appRoot), false, 'must never watch #root')
})

test('captionColors pauses while document is hidden and updates immediately on visibilitychange or theme flip', () => {
  const env = mountCaptionColors({ hidden: true })
  assert.equal(env.sent.length, 0, 'skips measuring while hidden')

  // Resize and mutations while hidden schedule nothing.
  env.resize()
  env.mutate([{ type: 'attributes', target: env.body, attributeName: 'data-ds-dark-theme' }])
  assert.equal(env.pendingTimers, 0)
  assert.equal(env.pendingRafs, 0)

  // Becoming visible updates immediately.
  env.setHidden(false)
  assert.equal(env.sent.length, 1)

  // Theme attribute flip schedules immediate rAF without 80ms coalesce timer.
  env.setColors('rgb(30, 30, 32)', 'rgb(240, 240, 240)')
  env.mutate([{ type: 'attributes', target: env.body, attributeName: 'data-ds-dark-theme' }])
  assert.equal(env.pendingTimers, 0)
  assert.equal(env.pendingRafs, 1)
  env.flushRafs()
  assert.deepEqual(env.sent.at(-1), ['rgb(30, 30, 32)', 'rgb(240, 240, 240)'])
})

function mountCustomBgCaptionColors({
  panelOpen = false,
  columnBg = 'rgba(0, 0, 0, 0)',
  columnFg = 'rgb(242, 242, 242)',
  bodyBg = 'rgba(20, 20, 20, 0.94)',
  bodyFg = 'rgb(242, 242, 242)',
  beforeStyle = {},
  afterStyle = {},
  customBg = true,
  overlayLayers = [],
  width = 1200,
  height = 800,
  titlebarHeight = 52,
  withImage = false,
  imagePixel = [220, 180, 100, 255],
  imageSize = { width: 1000, height: 600 },
  failImage = false,
  taintImage = false,
} = {}) {
  const sent = []
  const observed = []
  const imagesCreated = []
  const drawCalls = []
  let observerCallback
  let canvasCreated = 0
  const timers = new Map()
  let nextTimerId = 1
  const rafs = new Map()
  let nextRafId = 1
  const docListeners = new Map()
  const winListeners = new Map()
  const headListeners = new Map()

  const addTo = (map, type, fn) => { (map.get(type) ?? map.set(type, new Set()).get(type)).add(fn) }
  const fire = (map, type, event = {}) => { for (const fn of [...(map.get(type) ?? [])]) fn(event) }

  let curPanelOpen = panelOpen
  let curColBg = columnBg
  let curColFg = columnFg
  let curBodyBg = bodyBg
  let curBodyFg = bodyFg
  let curBefore = { content: '""', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', backgroundSize: 'auto', backgroundRepeat: 'repeat', filter: 'none', ...beforeStyle }
  let curAfter = { content: '""', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', ...afterStyle }
  let curCustomBg = customBg
  let layers = overlayLayers

  const root = {
    nodeType: 1,
    nodeName: 'HTML',
    parentElement: null,
    dataset: {},
    style: {
      values: new Map([['--bt-titlebar-h', `${titlebarHeight}px`]]),
      setProperty(k, v) { this.values.set(k, v) },
      getPropertyValue(k) { return this.values.get(k) ?? '' },
    },
    getAttribute: () => null,
  }
  const body = {
    nodeType: 1,
    nodeName: 'BODY',
    parentElement: root,
    dataset: curCustomBg ? { btBg: '' } : {},
    hasAttribute(name) { return name === 'data-bt-bg' ? curCustomBg : false },
    getAttribute(name) { return name === 'data-bt-bg' && curCustomBg ? '' : null },
    contains(el) { return el === this || el === rootDiv || el === frame || el === main || el === panel },
  }
  const rootDiv = {
    nodeType: 1,
    nodeName: 'DIV',
    id: 'root',
    parentElement: body,
    contains(el) { return el === this || el === frame || el === main || el === panel },
  }
  const frame = {
    nodeType: 1,
    nodeName: 'DIV',
    classList: { contains: name => name === 'dsb-frame' },
    parentElement: rootDiv,
    contains(el) { return el === this || el === main || el === panel },
  }
  const main = {
    nodeType: 1,
    nodeName: 'DIV',
    classList: { contains: name => name === 'dsb-main' },
    parentElement: frame,
    getBoundingClientRect: () => ({ width, height }),
    contains(el) { return el === this },
  }
  const panel = {
    nodeType: 1,
    nodeName: 'ASIDE',
    classList: { contains: name => name === 'bt-panel' },
    parentElement: frame,
    getBoundingClientRect: () => ({ width: curPanelOpen ? 360 : 0, height }),
    contains(el) { return el === this },
  }
  const head = {
    nodeType: 1,
    nodeName: 'HEAD',
    contains: el => el === head,
    addEventListener(type, fn) { addTo(headListeners, type, fn) },
  }

  class FakeMutationObserver {
    constructor(cb) { this.cb = cb }
    observe(target, options) {
      observed.push({ target, options, cb: this.cb })
      if (target === body && options?.childList === true) observerCallback = this.cb
    }
  }

  class FakeImage {
    constructor() {
      this.complete = false
      this.naturalWidth = 0
      this.naturalHeight = 0
      this.onload = null
      this.onerror = null
      this._src = ''
      imagesCreated.push(this)
    }
    get src() { return this._src }
    set src(value) {
      this._src = value
    }
    triggerLoad() {
      this.complete = true
      this.naturalWidth = imageSize.width
      this.naturalHeight = imageSize.height
      this.onload?.()
    }
    triggerError() {
      this.complete = true
      this.onerror?.()
    }
  }

  const document = {
    readyState: 'complete',
    documentElement: root,
    body,
    head,
    hidden: false,
    querySelector(selector) {
      if (selector.includes('.bt-panel')) return curPanelOpen ? panel : null
      if (selector.includes('.dsb-main')) return main
      if (selector.includes('.dsb-frame')) return frame
      return null
    },
    elementsFromPoint() {
      return [...layers, curPanelOpen ? panel : main, frame, rootDiv, body]
    },
    createElement(tag) {
      if (tag === 'canvas') {
        canvasCreated += 1
        return {
          width: 0,
          height: 0,
          getContext() {
            const canvas = this
            return {
              save() {},
              restore() {},
              translate() {},
              scale() {},
              clearRect() {},
              fillRect() {},
              drawImage(...args) { drawCalls.push(args) },
              set fillStyle(v) { this._fill = v },
              getImageData(_x, _y, w, h) {
                if (taintImage) throw new Error('SecurityError: tainted canvas')
                const count = Math.max(1, (w || canvas.width || 1) * (h || canvas.height || 1))
                const data = new Uint8ClampedArray(count * 4)
                for (let i = 0; i < count; i += 1) {
                  data[i * 4] = imagePixel[0]
                  data[i * 4 + 1] = imagePixel[1]
                  data[i * 4 + 2] = imagePixel[2]
                  data[i * 4 + 3] = imagePixel[3]
                }
                return { data }
              },
            }
          },
        }
      }
      return { style: {}, dataset: {}, append() {}, setAttribute() {}, addEventListener() {} }
    },
    addEventListener(type, fn) { addTo(docListeners, type, fn) },
    removeEventListener() {},
    dispatchEvent(event) { fire(docListeners, event.type, event) },
  }

  const windowObj = {
    innerWidth: width,
    innerHeight: height,
    addEventListener(type, fn) { addTo(winListeners, type, fn) },
    removeEventListener() {},
  }

  const sandbox = {
    process: {
      platform: 'win32',
      argv: ['electron', '--ds-bot-origin=http://127.0.0.1:43117', '--ds-bot-caption=52'],
    },
    require(name) {
      if (name === 'electron') {
        return {
          contextBridge: { exposeInMainWorld() {} },
          ipcRenderer: {
            send(channel, ...args) { if (channel === 'ds-bot:caption-colors') sent.push(args) },
            on() {},
            invoke: async () => undefined,
            removeAllListeners() {},
          },
        }
      }
      throw new Error(`unexpected require ${name}`)
    },
    location: { origin: 'http://127.0.0.1:43117', href: 'http://127.0.0.1:43117/' },
    document,
    window: windowObj,
    innerWidth: width,
    innerHeight: height,
    MutationObserver: FakeMutationObserver,
    HTMLElement: class {},
    ...(withImage ? { Image: FakeImage } : {}),
    getComputedStyle(element, pseudo) {
      if (element === body && pseudo === '::before') return curBefore
      if (element === body && pseudo === '::after') return curAfter
      if (element === body) return { backgroundColor: curBodyBg, backgroundImage: 'none', color: curBodyFg }
      if (element === panel) return { backgroundColor: curColBg, color: curColFg }
      if (element === main) return { backgroundColor: curColBg, color: curColFg }
      if (element === frame || element === rootDiv) return { backgroundColor: 'rgba(0, 0, 0, 0)', color: curBodyFg }
      const found = layers.find(layer => layer === element)
      if (found) {
        if (pseudo === '::before') return { backgroundColor: found.before ?? 'rgba(0, 0, 0, 0)' }
        if (pseudo === '::after') return { backgroundColor: found.after ?? 'rgba(0, 0, 0, 0)' }
        return { backgroundColor: found.bg ?? 'rgba(0, 0, 0, 0)' }
      }
      return { backgroundColor: 'rgba(0, 0, 0, 0)', color: curBodyFg }
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    requestAnimationFrame(fn) {
      const id = nextRafId++
      rafs.set(id, fn)
      return id
    },
    cancelAnimationFrame(id) { rafs.delete(id) },
    console,
  }

  runInNewContext(PRELOAD_SOURCE, sandbox)

  const flushRafs = () => {
    for (const [id, fn] of [...rafs]) {
      rafs.delete(id)
      fn()
    }
  }

  return {
    sent,
    observed,
    imagesCreated,
    drawCalls,
    body,
    get canvasCreated() { return canvasCreated },
    get pendingTimers() { return timers.size },
    get pendingRafs() { return rafs.size },
    setState(next) {
      if ('panelOpen' in next) curPanelOpen = next.panelOpen
      if ('columnBg' in next) curColBg = next.columnBg
      if ('columnFg' in next) curColFg = next.columnFg
      if ('bodyBg' in next) curBodyBg = next.bodyBg
      if ('bodyFg' in next) curBodyFg = next.bodyFg
      if ('beforeStyle' in next) curBefore = { ...curBefore, ...next.beforeStyle }
      if ('afterStyle' in next) curAfter = { ...curAfter, ...next.afterStyle }
      if ('customBg' in next) curCustomBg = next.customBg
      if ('overlayLayers' in next) layers = next.overlayLayers
      if ('failImage' in next) failImage = next.failImage
    },
    mutate(records) { observerCallback?.(records) },
    dispatchDocEvent(type) { fire(docListeners, type, { type }) },
    flushRafs,
    loadLatestImage() {
      const img = imagesCreated.at(-1)
      if (!img) return
      if (failImage) img.triggerError()
      else img.triggerLoad()
    },
  }
}

test('captionColors composites body::before solid color and body::after dim/wash layers across dark and light modes without a canvas', () => {
  const env = mountCustomBgCaptionColors({
    columnBg: 'rgba(0, 0, 0, 0)',
    columnFg: 'rgb(242, 242, 242)',
    bodyBg: 'rgba(20, 20, 20, 0.94)',
    bodyFg: 'rgb(242, 242, 242)',
    beforeStyle: { backgroundColor: 'rgb(195, 187, 237)' },
    afterStyle: {
      backgroundImage: 'linear-gradient(rgba(20, 20, 20, 0.88), rgba(20, 20, 20, 0.88)), linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0))',
    },
  })
  // 0.88 * [20, 20, 20] + 0.12 * [195, 187, 237] => [41, 40, 46] (#29282e)
  assert.deepEqual(env.sent.at(-1), ['rgb(41, 40, 46)', 'rgb(242, 242, 242)'])

  // Add 20% dark dim veil under 88% wash:
  // veil: 0.8 * [195, 187, 237] = [156, 149.6, 189.6]
  // wash: 0.88 * [20, 20, 20] + 0.12 * [156, 149.6, 189.6] => [36, 36, 40]
  env.setState({
    afterStyle: {
      backgroundImage: 'linear-gradient(rgba(20, 20, 20, 0.88), rgba(20, 20, 20, 0.88)), linear-gradient(rgba(0, 0, 0, 0.2), rgba(0, 0, 0, 0.2))',
    },
  })
  env.mutate([{ type: 'attributes', target: env.body, attributeName: 'data-bt-bg' }])
  env.flushRafs()
  assert.deepEqual(env.sent.at(-1), ['rgb(36, 36, 40)', 'rgb(242, 242, 242)'])

  // Flip to light mode with 30% light dim veil + 88% light wash over rgb(29, 36, 51).
  env.setState({
    bodyBg: 'rgba(252, 252, 252, 0.94)',
    bodyFg: 'rgb(20, 20, 20)',
    columnFg: 'rgb(20, 20, 20)',
    beforeStyle: { backgroundColor: 'rgb(29, 36, 51)' },
    afterStyle: {
      backgroundImage: 'linear-gradient(rgba(252, 252, 252, 0.88), rgba(252, 252, 252, 0.88)), linear-gradient(rgba(255, 255, 255, 0.3), rgba(255, 255, 255, 0.3))',
    },
  })
  env.mutate([{ type: 'attributes', target: env.body, attributeName: 'data-ds-dark-theme' }])
  env.flushRafs()
  assert.deepEqual(env.sent.at(-1), ['rgb(233, 234, 235)', 'rgb(20, 20, 20)'])
  assert.equal(env.canvasCreated, 0, 'solid custom backgrounds must not create a canvas')
})

test('captionColors evaluates linear-gradient custom backgrounds at the top-right corner with wash and modal overlays in pure JS', () => {
  const env = mountCustomBgCaptionColors({
    beforeStyle: { backgroundImage: 'linear-gradient(90deg, rgb(0, 0, 255), rgb(255, 0, 0))' },
    afterStyle: { backgroundImage: 'linear-gradient(rgba(20, 20, 20, 0.7), rgba(20, 20, 20, 0.7))' },
  })
  // 90deg => top-right is rgb(255, 0, 0); 0.7*20 + 0.3*255 = 90.5 => rgb(91, 14, 14)
  assert.deepEqual(env.sent.at(-1), ['rgb(91, 14, 14)', 'rgb(242, 242, 242)'])

  // 180deg => top-right is rgb(0, 255, 0)
  env.setState({ beforeStyle: { backgroundImage: 'linear-gradient(180deg, rgb(0, 255, 0), rgb(255, 0, 0))' } })
  env.mutate([{ type: 'attributes', target: env.body, attributeName: 'data-bt-bg' }])
  env.flushRafs()
  assert.deepEqual(env.sent.at(-1), ['rgb(14, 91, 14)', 'rgb(242, 242, 242)'])

  // 135deg on 1200x800 => t = 0.6 at (1199, 1) => rgb(120, 60, 120) => wash rgb(50, 32, 50)
  env.setState({ beforeStyle: { backgroundImage: 'linear-gradient(135deg, rgb(0, 0, 0), rgb(200, 100, 200))' } })
  env.mutate([{ type: 'attributes', target: env.body, attributeName: 'data-bt-bg' }])
  env.flushRafs()
  assert.deepEqual(env.sent.at(-1), ['rgb(50, 32, 50)', 'rgb(242, 242, 242)'])

  // Dialog scrim 50% black over rgb(50, 32, 50) => rgb(25, 16, 25)
  env.setState({
    overlayLayers: [{ contains: () => false, bg: 'rgba(0, 0, 0, 0.5)', before: 'rgba(0, 0, 0, 0)', after: 'rgba(0, 0, 0, 0)' }],
  })
  env.mutate([{ type: 'attributes', target: env.body, attributeName: 'data-bt-bg' }])
  env.flushRafs()
  assert.deepEqual(env.sent.at(-1), ['rgb(25, 16, 25)', 'rgb(242, 242, 242)'])

  // `to top right` keyword => t = 1 => rgb(200, 100, 200) => wash rgb(74, 44, 74)
  env.setState({
    overlayLayers: [],
    beforeStyle: { backgroundImage: 'linear-gradient(to top right, rgb(0, 0, 0), rgb(200, 100, 200))' },
  })
  env.mutate([{ type: 'attributes', target: env.body, attributeName: 'data-bt-bg' }])
  env.flushRafs()
  assert.deepEqual(env.sent.at(-1), ['rgb(74, 44, 74)', 'rgb(242, 242, 242)'])
  assert.equal(env.canvasCreated, 0, 'gradient custom backgrounds must not create a canvas')
})

test('captionColors composites translucent .bt-panel and blob image backgrounds with caching and safe fallback', () => {
  const panelEnv = mountCustomBgCaptionColors({
    panelOpen: true,
    columnBg: 'rgba(20, 20, 20, 0.94)',
    beforeStyle: { backgroundColor: 'rgb(255, 255, 255)' },
    afterStyle: { backgroundImage: 'linear-gradient(rgba(20, 20, 20, 0.7), rgba(20, 20, 20, 0.7))' },
  })
  // body backdrop: 0.7*20 + 0.3*255 = 90.5; panel 0.94*20 + 0.06*90.5 = 24.23 => rgb(24, 24, 24)
  assert.deepEqual(panelEnv.sent.at(-1), ['rgb(24, 24, 24)', 'rgb(242, 242, 242)'])
  assert.equal(panelEnv.canvasCreated, 0)

  const imgEnv = mountCustomBgCaptionColors({
    withImage: true,
    imagePixel: [220, 180, 100, 255],
    beforeStyle: {
      backgroundImage: 'url("blob:http://127.0.0.1:43117/bg-1")',
      backgroundSize: 'cover',
      backgroundRepeat: 'no-repeat',
    },
    afterStyle: { backgroundImage: 'linear-gradient(rgba(20, 20, 20, 0.7), rgba(20, 20, 20, 0.7))' },
  })
  assert.equal(imgEnv.imagesCreated.length, 1)
  assert.deepEqual(imgEnv.sent.at(-1), ['rgb(20, 20, 20)', 'rgb(242, 242, 242)'], 'emits wash-over-body fallback while image loads')
  imgEnv.loadLatestImage()
  assert.deepEqual(imgEnv.sent.at(-1), ['rgb(80, 68, 44)', 'rgb(242, 242, 242)'])
  assert.equal(imgEnv.drawCalls.length, 1)

  // Re-sampling the same image URL reuses cached sample without creating a second Image.
  imgEnv.mutate([{ type: 'attributes', target: imgEnv.body, attributeName: 'data-ds-dark-theme' }])
  imgEnv.flushRafs()
  assert.equal(imgEnv.imagesCreated.length, 1)
  assert.equal(imgEnv.drawCalls.length, 1)

  // External HTTP image URLs must never be loaded by preload.cjs.
  imgEnv.setState({ beforeStyle: { backgroundImage: 'url("https://example.invalid/bg.png")' } })
  imgEnv.mutate([{ type: 'attributes', target: imgEnv.body, attributeName: 'data-bt-bg' }])
  imgEnv.flushRafs()
  assert.equal(imgEnv.imagesCreated.length, 1)
  assert.deepEqual(imgEnv.sent.at(-1), ['rgb(20, 20, 20)', 'rgb(242, 242, 242)'])

  // Tainted canvas readback must fall back safely without throwing.
  const taintedEnv = mountCustomBgCaptionColors({
    withImage: true,
    taintImage: true,
    beforeStyle: {
      backgroundImage: 'url("blob:http://127.0.0.1:43117/bg-tainted")',
      backgroundSize: 'cover',
      backgroundRepeat: 'no-repeat',
    },
    afterStyle: { backgroundImage: 'linear-gradient(rgba(20, 20, 20, 0.7), rgba(20, 20, 20, 0.7))' },
  })
  taintedEnv.loadLatestImage()
  assert.deepEqual(taintedEnv.sent.at(-1), ['rgb(20, 20, 20)', 'rgb(242, 242, 242)'])

  // ds-bot:user-stylesheet triggers an urgent rAF update without widening MutationObserver.
  const cssEnv = mountCustomBgCaptionColors({
    beforeStyle: { backgroundColor: 'rgb(195, 187, 237)' },
    afterStyle: { backgroundImage: 'linear-gradient(rgba(20, 20, 20, 0.88), rgba(20, 20, 20, 0.88))' },
  })
  const bodyObs = cssEnv.observed.find(entry => entry.target === cssEnv.body && entry.options.childList === true)
  assert.equal(bodyObs.options.subtree, undefined)
  cssEnv.setState({ beforeStyle: { backgroundColor: 'rgb(20, 180, 220)' } })
  cssEnv.dispatchDocEvent('ds-bot:user-stylesheet')
  assert.equal(cssEnv.pendingTimers, 0)
  assert.equal(cssEnv.pendingRafs, 1)
  cssEnv.flushRafs()
  // 0.88*[20,20,20] + 0.12*[20,180,220] = [20, 39.2, 44] => rgb(20, 39, 44)
  assert.deepEqual(cssEnv.sent.at(-1), ['rgb(20, 39, 44)', 'rgb(242, 242, 242)'])
})
