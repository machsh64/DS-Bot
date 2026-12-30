import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { BotViews } from '../src/bot-views.mjs'
import { matchBrowserViewSurfaceAction, matchForwardedShortcut } from '../src/shortcut-match.mjs'

const BOT = 'session-11111111-1111-4111-8111-111111111111'

class FakeWebContents extends EventEmitter {
  #url = 'about:blank'
  #title = ''
  debugger = {
    attached: false,
    on() {},
    attach() { this.attached = true },
    detach() { this.attached = false },
    async sendCommand() { return {} },
  }
  isDestroyed() { return false }
  isLoading() { return false }
  canGoBack() { return false }
  canGoForward() { return false }
  navigationHistory = { canGoBack: () => false, canGoForward: () => false }
  getURL() { return this.#url }
  getTitle() { return this.#title }
  setAudioMuted() {}
  setWindowOpenHandler() {}
  focus() {}
  loadURL(url) { this.#url = url; return Promise.resolve() }
  close() {}
  destroy() {}
}

class FakeWebContentsView {
  constructor() {
    this.webContents = new FakeWebContents()
    this.visible = false
    this.bounds = null
  }
  setBounds(bounds) { this.bounds = bounds }
  setVisible(visible) { this.visible = visible }
}

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { matchGlobalShortcut, resolveActiveModal } from './ui/src/shortcuts.js'
      export { ShortcutsDialog } from './ui/src/shortcuts-dialog.js'
      export { closeActiveSurface, isSurfaceCloseKeyEvent, isSurfaceReloadKeyEvent, reloadActiveSurface } from './ui/src/surface-shortcuts.js'
      export { ShortcutsPage } from '../ds-bot/src/client/shortcuts-page.js'
      export { createShortcutStore, dispatchShortcutMouseRecord } from '../ds-bot/src/client/shortcuts-model.js'
      export { ESCAPE_PRIORITY, closeTopCloseLayer, hasCloseLayer, settingsOwnsKeyboard, useCloseLayer, useEscape } from '../ds-bot/src/client/overlay-hooks.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@xterm/xterm', '@xterm/addon-fit'],
})

function loadUi() {
  const winListeners = new Map()
  const docCaptureListeners = new Map()
  const docBubbleListeners = new Map()
  const portalTargets = []
  let active = null
  const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } })
  const reactStub = {
    createElement,
    Fragment: ({ children }) => ({ type: 'fragment', props: { children } }),
    Component: class {},
    createContext: v => ({ Provider: ({ children }) => children, _v: v }),
    useContext: c => c?._v,
    useCallback: fn => fn,
    useLayoutEffect() {},
    useId: () => 'id',
    useState(init) {
      const i = active.i++
      const slots = active.s
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      const set = (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }
      return [slots[i], set]
    },
    useRef(init) {
      const i = active.i++
      if (!(i in active.s)) active.s[i] = { current: init }
      return active.s[i]
    },
    useMemo(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.s[i] = { deps, val: fn() }
      }
      return active.s[i].val
    },
    useEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
  }
  const reactDomStub = {
    createPortal: (node, target) => { portalTargets.push(target); return node },
  }
  const win = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
  }
  const doc = {
    body: { tagName: 'BODY' },
    documentElement: { tagName: 'HTML' },
    activeElement: null,
    addEventListener(type, fn, capture) {
      const bucket = capture ? docCaptureListeners : docBubbleListeners
      if (!bucket.has(type)) bucket.set(type, new Set())
      bucket.get(type).add(fn)
    },
    removeEventListener(type, fn, capture) {
      const bucket = capture ? docCaptureListeners : docBubbleListeners
      bucket.get(type)?.delete(fn)
    },
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    window: win,
    document: doc,
    navigator: { platform: 'MacIntel', userAgent: 'Mac OS X', language: 'en-US' },
    Element: class {},
    module: { exports: {} },
    exports: {},
    require: (id) => (id === 'react' ? reactStub : id === 'react-dom' ? reactDomStub : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  function mount(Comp, initialProps) {
    let props = initialProps
    const states = new Map()
    const runNode = (node, path, seen, effects) => {
      if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((child, idx) => runNode(child, `${path}.${idx}`, seen, effects))
      if (typeof node.type === 'function') {
        const key = `${path}:${node.type.name || 'fn'}`
        seen.add(key)
        const st = states.get(key) ?? { s: [] }
        states.set(key, st)
        const prev = active
        active = { i: 0, s: st.s, e: [] }
        const out = node.type(node.props ?? {})
        const queued = active.e
        active = prev
        const expanded = runNode(out, `${key}:r`, seen, effects)
        effects.push({ st, queued })
        return expanded
      }
      return { ...node, props: { ...(node.props ?? {}), children: runNode(node.props?.children ?? [], `${path}:c`, seen, effects) } }
    }
    return {
      render(nextProps = props) {
        props = nextProps
        const seen = new Set()
        const effects = []
        const tree = runNode(createElement(Comp, props), 'root', seen, effects)
        for (const [key, st] of [...states.entries()]) {
          if (!seen.has(key)) {
            for (const slot of st.s) if (typeof slot?.cleanup === 'function') slot.cleanup()
            states.delete(key)
          }
        }
        for (const { st, queued } of effects) {
          for (const item of queued) {
            if (typeof item.prev?.cleanup === 'function') item.prev.cleanup()
            const cleanup = item.fn()
            st.s[item.i] = { deps: item.deps, cleanup }
          }
        }
        return tree
      },
      unmount() {
        for (const st of states.values()) {
          for (const slot of st.s) {
            if (typeof slot?.cleanup === 'function') slot.cleanup()
          }
        }
        states.clear()
      },
    }
  }

  const all = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) all(child, pred, out); return out }
    if (pred(node)) out.push(node)
    all(node.props?.children, pred, out)
    return out
  }
  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join(' ')
    return textOf(node.props?.children)
  }
  return { exports: sandbox.module.exports, mount, all, textOf, winListeners, docCaptureListeners, docBubbleListeners }
}

test('matchForwardedShortcut and BotViews forward matching whitelist shortcuts and return focus safely', async () => {
  const { exports } = loadUi()
  const store = exports.createShortcutStore({ storage: null, mac: true })
  const whitelist = store.activeBindings()
  // Exact matching across darwin and win32 using real store defaults (browser on Mod+Shift+B),
  // guarding keyUp, IME, auto-repeat, and passing plain Mod+B through to web pages.
  assert.equal(matchForwardedShortcut({ type: 'keyDown', meta: true, shift: true, code: 'KeyB' }, whitelist, 'darwin'), 'browser')
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, shift: true, code: 'KeyB' }, whitelist, 'win32'), 'browser')
  assert.equal(matchForwardedShortcut({ type: 'keyDown', meta: true, code: 'KeyB' }, whitelist, 'darwin'), null)
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, code: 'KeyB' }, whitelist, 'win32'), null)
  assert.equal(matchForwardedShortcut({ type: 'keyDown', meta: true, shift: true, code: 'KeyM' }, whitelist, 'darwin'), 'switch-surface')
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, code: 'Backquote' }, whitelist, 'darwin'), 'terminal')
  assert.equal(matchForwardedShortcut({ type: 'keyDown', meta: true, shift: true, code: 'KeyB', isAutoRepeat: true }, whitelist, 'darwin'), null)
  assert.equal(matchForwardedShortcut({ type: 'keyDown', meta: true, shift: true, code: 'KeyB', isComposing: true }, whitelist, 'darwin'), null)
  assert.equal(matchForwardedShortcut({ type: 'keyUp', meta: true, shift: true, code: 'KeyB' }, whitelist, 'darwin'), null)
  assert.equal(matchForwardedShortcut({ type: 'keyDown', meta: true, code: 'KeyC' }, whitelist, 'darwin'), null)
  // On Windows/Linux, Ctrl+Alt on non-function keys is reserved for AltGr character entry across all layouts,
  // while Ctrl+Alt+F-keys, macOS Option dead keys, and macOS Cmd/Ctrl+Alt shortcuts still match consistently.
  const altList = [
    { id: 'browser', code: 'KeyQ', mod: true, ctrl: false, alt: true, shift: false },
    { id: 'inbox', code: 'Period', mod: true, ctrl: false, alt: true, shift: false },
    { id: 'settings', code: 'F8', mod: true, ctrl: false, alt: true, shift: false },
    { id: 'terminal', code: 'KeyE', mod: false, ctrl: false, alt: true, shift: false },
  ]
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, alt: true, code: 'KeyQ', key: '@', modifiers: ['control', 'alt', 'altgraph'] }, altList, 'win32'), null)
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, alt: true, code: 'KeyQ', key: '@' }, altList, 'win32'), null)
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, alt: true, code: 'Period', key: '.' }, altList, 'linux'), null)
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, alt: true, code: 'F8', key: 'F8' }, altList, 'win32'), 'settings')
  assert.equal(matchForwardedShortcut({ type: 'keyDown', meta: true, alt: true, code: 'KeyQ', key: 'œ' }, altList, 'darwin'), 'browser')
  // macOS Option+E produces key='Dead' on U.S. layout; must stay consistent with renderer matching.
  assert.equal(matchForwardedShortcut({ type: 'keyDown', alt: true, code: 'KeyE', key: 'Dead' }, altList, 'darwin'), 'terminal')
  // Stored Ctrl+Minus (recorded on German Ctrl+ß) matches 'ß' but yields to '-' zoom after switching to US layout.
  const zoomList = [{ id: 'settings', code: 'Minus', mod: true, ctrl: false, alt: false, shift: false }]
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, code: 'Minus', key: 'ß' }, zoomList, 'win32'), 'settings')
  assert.equal(matchForwardedShortcut({ type: 'keyDown', control: true, code: 'Minus', key: '-' }, zoomList, 'win32'), null)

  const received = []
  let focusedMain = 0
  const fakeWindow = {
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: { focus() { focusedMain += 1 } },
  }
  const views = new BotViews({
    window: () => fakeWindow,
    WebContentsView: FakeWebContentsView,
    guests: {
      storageFor: () => ({}),
      partitionOf: () => ({}),
      setDownloadHandler() {},
    },
    origin: () => 'http://127.0.0.1:3000',
    onInputShortcut: (input) => {
      const id = matchForwardedShortcut(input, whitelist, 'darwin')
      if (!id) return false
      fakeWindow.webContents.focus()
      received.push(id)
      return true
    },
  })

  try {
    const entry = views.create(BOT, { url: 'https://example.com' })
    let prevented = 0
    entry.view.webContents.emit('before-input-event', { preventDefault() { prevented += 1 } }, { type: 'keyDown', meta: true, shift: true, code: 'KeyB' })
    assert.deepEqual(received, ['browser'])
    assert.equal(prevented, 1)
    assert.equal(focusedMain, 1)

    // Plain Mod+B (e.g., Bold in web editors) and ordinary page shortcuts must NOT be prevented or steal focus.
    entry.view.webContents.emit('before-input-event', { preventDefault() { prevented += 1 } }, { type: 'keyDown', meta: true, code: 'KeyB' })
    entry.view.webContents.emit('before-input-event', { preventDefault() { prevented += 1 } }, { type: 'keyDown', meta: true, code: 'KeyC' })
    assert.equal(prevented, 1)
    assert.equal(focusedMain, 1)
  } finally {
    views.dispose()
  }
})

test('ShortcutsDialog and ShortcutsPage filter by capability, honor IME/conflict keyboard nav, and guard reset conflicts', () => {
  const { exports, mount, all, textOf, winListeners } = loadUi()

  const storageMap = new Map()
  const store = exports.createShortcutStore({
    mac: true,
    storage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, v) },
    },
  })

  // Customize browser shortcut and verify ShortcutsDialog hides unavailable Inbox when hasInbox=false.
  store.setBinding('browser', { code: 'KeyJ', mod: true, ctrl: false, alt: false, shift: false })
  let customized = 0
  let closed = 0
  const dialogInst = mount(exports.ShortcutsDialog, {
    open: true,
    enterToSend: true,
    hasSurface: true,
    hasBrowser: true,
    hasInbox: false,
    store,
    onCustomize: () => { customized += 1 },
    onClose: () => { closed += 1 },
  })
  try {
    let tree = dialogInst.render()
    let bodyText = textOf(tree)
    assert.match(bodyText, /Switch Bot \/ Classic Agent mode/)
    assert.doesNotMatch(bodyText, /Open Inbox/)
    assert.match(bodyText, /Toggle Bot browser/)
    assert.match(bodyText, /Switch to conversation 1–9/)
    const browserRow = all(tree, n => n.props?.className === 'dsb-shortcuts-row' && /Toggle Bot browser/.test(textOf(n)))[0]
    assert.ok(browserRow)
    assert.match(textOf(browserRow), /⌘.*J/)

    // When hasInbox=true (#782 mounted), Open Inbox appears immediately.
    tree = dialogInst.render({
      open: true, enterToSend: true, hasSurface: true, hasBrowser: true, hasInbox: true,
      store, onCustomize: () => { customized += 1 }, onClose: () => { closed += 1 },
    })
    assert.match(textOf(tree), /Open Inbox/)

    const customizeBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-shortcuts-customize'))[0]
    assert.ok(customizeBtn)
    customizeBtn.props.onClick()
    assert.equal(closed, 1)
    assert.equal(customized, 1)
  } finally {
    dialogInst.unmount()
  }

  // ShortcutsPage filters unavailable Inbox when actions.openInbox is absent, shows it when present.
  const Section = ({ title, children }) => ({ type: 'section', props: { title, children } })
  const Row = ({ label, children }) => ({ type: 'row', props: { label, children } })
  const pageInst = mount(exports.ShortcutsPage, {
    roster: { prefs: { enterToSend: true }, browser: true },
    actions: { setSurface() {}, openBrowser() {}, openInbox() {} },
    Section,
    Row,
    store,
  })
  try {
    let tree = pageInst.render()
    assert.match(textOf(tree), /Reset all/)
    const inboxRow = all(tree, n => n.props?.['data-shortcut-row'] === 'inbox')[0]
    const keyBtn = all(inboxRow, n => n.type === 'button' && n.props?.className === 'bt-sc-keybtn')[0]
    keyBtn.props.onClick()
    tree = pageInst.render()
    assert.match(textOf(tree), /Press keys…/)

    // IME composition Backspace during recording must NOT unbind the shortcut.
    for (const fn of [...(winListeners.get('keydown') ?? [])]) {
      fn({ key: 'Backspace', isComposing: true, preventDefault() {}, stopPropagation() {} })
    }
    assert.equal(store.bindingOf('inbox')?.code, 'KeyI')

    // Press Cmd+J (currently held by browser) -> shows inline conflict alert with Replace.
    for (const fn of [...(winListeners.get('keydown') ?? [])]) {
      fn({ metaKey: true, code: 'KeyJ', key: 'j', preventDefault() {}, stopPropagation() {} })
    }
    tree = pageInst.render()
    assert.match(textOf(tree), /Already used by/)

    // While conflict alert is open, Tab/Enter must pass through to operate Cancel / Replace buttons.
    let tabPrevented = false
    for (const fn of [...(winListeners.get('keydown') ?? [])]) {
      fn({ key: 'Tab', preventDefault() { tabPrevented = true }, stopPropagation() {} })
    }
    assert.equal(tabPrevented, false)
    tree = pageInst.render()
    assert.match(textOf(tree), /Already used by/)

    const replaceBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-sc-replace'))[0]
    assert.ok(replaceBtn)
    replaceBtn.props.onClick()
    tree = pageInst.render()
    assert.equal(store.bindingOf('inbox')?.code, 'KeyJ')
    assert.equal(store.bindingOf('browser'), null)
  } finally {
    pageInst.unmount()
  }

  // Upgrade-suppressed default on ShortcutsPage: browser has no Customized dot, offers Reset->Replace
  // conflict alert, and auto-restores to Mod+Shift+B when the conflicting shortcut (`details`) is reset.
  const upgradeBag = new Map([[
    'ds-bot.shortcuts.v1',
    JSON.stringify({ mac: { details: { code: 'KeyB', mod: true, ctrl: false, alt: false, shift: true } } }),
  ]])
  const upgradeStore = exports.createShortcutStore({
    mac: true,
    storage: {
      getItem: k => (upgradeBag.has(k) ? upgradeBag.get(k) : null),
      setItem: (k, v) => { upgradeBag.set(k, v) },
    },
  })
  const upgradePage = mount(exports.ShortcutsPage, {
    roster: { prefs: { enterToSend: true }, browser: true },
    actions: { setSurface() {}, openBrowser() {}, openInbox() {} },
    Section,
    Row,
    store: upgradeStore,
  })
  try {
    let tree = upgradePage.render()
    const browserRow = all(tree, n => n.props?.['data-shortcut-row'] === 'browser')[0]
    assert.equal(all(browserRow, n => n.props?.className === 'bt-sc-dot').length, 0)
    assert.match(textOf(browserRow), /Not set/)
    const browserReset = all(browserRow, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-sc-reset'))[0]
    assert.ok(browserReset, 'suppressed row still exposes Reset to reclaim via conflict prompt')
    browserReset.props.onClick()
    tree = upgradePage.render()
    assert.match(textOf(tree), /Already used by/)

    const detailsRow = all(tree, n => n.props?.['data-shortcut-row'] === 'details')[0]
    const detailsReset = all(detailsRow, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-sc-reset'))[0]
    assert.ok(detailsReset)
    detailsReset.props.onClick()
    tree = upgradePage.render()
    assert.deepEqual({ ...upgradeStore.bindingOf('browser') }, { code: 'KeyB', mod: true, ctrl: false, alt: false, shift: true })
    assert.doesNotMatch(textOf(tree), /Reset all/)
  } finally {
    upgradePage.unmount()
  }
})

test('Shared Escape stack closes ShortcutsDialog before SettingsTour and SettingsDialog in strict priority order', () => {
  const { exports, mount, winListeners, docCaptureListeners, docBubbleListeners } = loadUi()
  const storageMap = new Map()
  const store = exports.createShortcutStore({
    mac: true,
    storage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, v) },
    },
  })

  const closedOrder = []
  let openState = {
    settings: true,
    tour: true,
    shortcuts: true,
    modal: true,
    select: true,
    lightbox: true,
  }

  function StackHost() {
    exports.useEscape(() => { closedOrder.push('settings'); openState = { ...openState, settings: false } }, openState.settings, { priority: exports.ESCAPE_PRIORITY.DIALOG })
    exports.useEscape(() => { closedOrder.push('tour'); openState = { ...openState, tour: false } }, openState.tour, { priority: exports.ESCAPE_PRIORITY.TOUR })
    exports.useEscape(() => { closedOrder.push('modal'); openState = { ...openState, modal: false } }, openState.modal, { priority: exports.ESCAPE_PRIORITY.MODAL_CHILD })
    exports.useEscape(() => { closedOrder.push('select'); openState = { ...openState, select: false } }, openState.select, { priority: exports.ESCAPE_PRIORITY.SELECT_MENU })
    exports.useEscape(() => { closedOrder.push('lightbox'); openState = { ...openState, lightbox: false } }, openState.lightbox, { priority: exports.ESCAPE_PRIORITY.LIGHTBOX })
    return { type: 'div', props: { children: [] } }
  }

  const hostInst = mount(StackHost, {})
  const scInst = mount(exports.ShortcutsDialog, {
    open: true,
    enterToSend: true,
    hasSurface: true,
    hasBrowser: true,
    hasInbox: false,
    store,
    onClose: () => { closedOrder.push('shortcuts'); openState = { ...openState, shortcuts: false } },
  })
  const fireEsc = () => {
    const evt = { key: 'Escape', isComposing: false, keyCode: 27, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
    for (const fn of [...(docCaptureListeners.get('keydown') ?? [])]) fn(evt)
    for (const fn of [...(docBubbleListeners.get('keydown') ?? [])]) fn(evt)
    for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(evt)
    hostInst.render()
    scInst.render({
      open: openState.shortcuts,
      enterToSend: true,
      hasSurface: true,
      hasBrowser: true,
      hasInbox: false,
      store,
      onClose: () => { closedOrder.push('shortcuts'); openState = { ...openState, shortcuts: false } },
    })
    return evt
  }
  try {
    hostInst.render()
    scInst.render()
    for (let i = 0; i < 6; i += 1) {
      const evt = fireEsc()
      assert.equal(evt.defaultPrevented, true)
    }
    assert.deepEqual(closedOrder, ['lightbox', 'select', 'modal', 'shortcuts', 'tour', 'settings'])
  } finally {
    scInst.unmount()
    hostInst.unmount()
  }
})

test('Classic mode ShortcutsDialog and ShortcutsPage omit Bot-only shortcuts and label Toggle browser', () => {
  const { exports, mount, textOf } = loadUi()
  const store = exports.createShortcutStore({ mac: true, storage: { getItem: () => null, setItem() {} } })

  const dialogInst = mount(exports.ShortcutsDialog, {
    open: true,
    classic: true,
    enterToSend: true,
    hasSurface: true,
    hasBrowser: true,
    hasInbox: false,
    hasDetails: false,
    hasMemory: false,
    hasGroupSearch: false,
    store,
    onClose: () => {},
  })
  try {
    const body = textOf(dialogInst.render())
    assert.match(body, /Toggle browser/)
    assert.doesNotMatch(body, /Toggle Bot browser/)
    assert.doesNotMatch(body, /Open Inbox/)
    assert.doesNotMatch(body, /Toggle Bot details/)
    assert.doesNotMatch(body, /Open Bot memory/)
    assert.doesNotMatch(body, /Search messages in group/)
    assert.doesNotMatch(body, /Mention a Bot/)
  } finally {
    dialogInst.unmount()
  }

  const Section = ({ title, children }) => ({ type: 'section', props: { title, children } })
  const Row = ({ label, children }) => ({ type: 'row', props: { label, children: [label, ...(Array.isArray(children) ? children : [children])] } })
  const pageInst = mount(exports.ShortcutsPage, {
    roster: { prefs: { enterToSend: true }, browser: true },
    actions: { setSurface() {}, openBrowser() {}, openInbox() {} },
    surfaceMode: 'agent',
    Section,
    Row,
    store,
  })
  try {
    const body = textOf(pageInst.render())
    assert.match(body, /Toggle browser/)
    assert.doesNotMatch(body, /Toggle Bot browser/)
    assert.doesNotMatch(body, /Open Inbox/)
    assert.doesNotMatch(body, /Toggle Bot details/)
    assert.doesNotMatch(body, /Open Bot memory/)
    assert.doesNotMatch(body, /Search messages in group/)
    assert.doesNotMatch(body, /Mention a Bot/)
  } finally {
    pageInst.unmount()
  }
})

test('settingsOwnsKeyboard blocks Settings ⌘K while ShortcutsDialog is mounted above Settings', () => {
  const { exports } = loadUi()
  const { settingsOwnsKeyboard } = exports
  const settingsNode = { isConnected: true, closest: () => null }
  const shortcutsNode = { isConnected: true, closest: () => null }
  const leavingNode = { isConnected: true, closest: sel => (sel === '[data-leaving]' ? {} : null) }

  assert.equal(settingsOwnsKeyboard(settingsNode, { querySelectorAll: () => [settingsNode] }), true)
  assert.equal(settingsOwnsKeyboard(settingsNode, { querySelectorAll: () => [settingsNode, shortcutsNode] }), false)
  assert.equal(settingsOwnsKeyboard(settingsNode, { querySelectorAll: () => [settingsNode, leavingNode] }), true)
  assert.equal(settingsOwnsKeyboard({ isConnected: false }, { querySelectorAll: () => [settingsNode] }), false)
})

test('resolveActiveModal ranks releaseNotes above settings so shortcuts do not leak through to Settings', () => {
  const { exports } = loadUi()
  const { resolveActiveModal, matchGlobalShortcut } = exports
  const uiSnap = { settings: { page: 'about' }, releaseNotes: { mode: 'manual', current: '0.3.10' } }
  assert.equal(resolveActiveModal(uiSnap, null), 'dialog')
  assert.equal(resolveActiveModal({ settings: { page: 'about' }, announcements: { mode: 'manual', token: 1 } }, null), 'dialog')
  assert.equal(resolveActiveModal({ settings: { page: 'about' }, releaseNotes: null, announcements: null }, null), 'settings')
  assert.equal(resolveActiveModal({ groupActivity: { roomId: 'room', botId: 'bot' } }, null), 'dialog')
  // Auto AnnouncementDialog mounts via aria-modal="true" DOM modal without setting ui.announcements.
  const domWithAutoModal = {
    querySelectorAll: () => [{ classList: { contains: () => false }, closest: () => null }],
  }
  assert.equal(resolveActiveModal({ settings: null, announcements: null }, domWithAutoModal), 'dialog')

  // Cmd+, (settings toggle) must be blocked when releaseNotes is open over Settings.
  const hit = matchGlobalShortcut(
    { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, code: 'Comma', key: ',', defaultPrevented: false, isComposing: false },
    { settingsOpen: true, modal: resolveActiveModal(uiSnap, null), capabilities: { surface: true, browser: true, inbox: true } },
  )
  assert.equal(hit, null)
})

test('useCloseLayer closes Lightbox -> Child Modal -> Shortcuts -> Palette -> Settings in priority order and ignores Escape-only menus', () => {
  const { exports, mount } = loadUi()
  const closed = []
  let openState = {
    settings: true,
    palette: true,
    shortcuts: true,
    childModal: true,
    lightbox: true,
    escapeOnlyMenu: true,
  }

  function CloseStackHost() {
    exports.useEscape(() => { closed.push('escape-only-menu'); openState = { ...openState, escapeOnlyMenu: false } }, openState.escapeOnlyMenu, { priority: exports.ESCAPE_PRIORITY.MENU })
    exports.useCloseLayer(() => { closed.push('settings'); openState = { ...openState, settings: false } }, openState.settings, { priority: exports.ESCAPE_PRIORITY.DIALOG })
    exports.useCloseLayer(() => { closed.push('palette'); openState = { ...openState, palette: false } }, openState.palette, { priority: exports.ESCAPE_PRIORITY.PALETTE })
    exports.useCloseLayer(() => { closed.push('shortcuts'); openState = { ...openState, shortcuts: false } }, openState.shortcuts, { priority: exports.ESCAPE_PRIORITY.SHORTCUTS })
    exports.useCloseLayer(() => { closed.push('childModal'); openState = { ...openState, childModal: false } }, openState.childModal, { priority: exports.ESCAPE_PRIORITY.MODAL_CHILD })
    exports.useCloseLayer(() => { closed.push('lightbox'); openState = { ...openState, lightbox: false } }, openState.lightbox, { priority: exports.ESCAPE_PRIORITY.LIGHTBOX })
    return { type: 'div', props: { children: [] } }
  }

  const inst = mount(CloseStackHost, {})
  try {
    inst.render()
    assert.equal(exports.hasCloseLayer(), true)
    for (let i = 0; i < 5; i += 1) {
      assert.equal(exports.closeTopCloseLayer(), true)
      inst.render()
    }
    assert.equal(exports.closeTopCloseLayer(), false)
    assert.deepEqual(closed, ['lightbox', 'childModal', 'shortcuts', 'palette', 'settings'])
  } finally {
    inst.unmount()
  }
})

test('closeActiveSurface closes lightbox, terminal sub-tabs, workspace tabs, browser tabs, side chat, and details before allowing window close', () => {
  const { exports } = loadUi()
  const { closeActiveSurface, reloadActiveSurface, isSurfaceCloseKeyEvent, isSurfaceReloadKeyEvent } = exports

  // 1. Shortcut recording suppresses close without closing window.
  assert.equal(closeActiveSurface({ isRecording: () => true }), true)

  // 2. Top overlay (e.g. ImageLightbox) closes first even when right panel is open underneath.
  const calls = []
  const actions = {
    closeWorkspaceTab: tab => calls.push(['closeWorkspaceTab', tab]),
    closeSideChat: side => calls.push(['closeSideChat', side]),
    browserCloseTab: (owner, tab) => calls.push(['browserCloseTab', owner, tab]),
    browserCommand: (tab, cmd) => calls.push(['browserCommand', tab, cmd]),
    closePanel: () => calls.push(['closePanel']),
    closeSettings: () => calls.push(['closeSettings']),
  }
  assert.equal(closeActiveSurface({
    uiSnap: { details: 'bot-1', view: 'workspace', rightPanel: { tab: 'terminal' } },
    actions,
    closeTopOverlay: () => { calls.push(['closeTopOverlay']); return true },
  }), true)
  assert.deepEqual(calls, [['closeTopOverlay']])

  // 3. Terminal workspace tab with multiple sub-tabs closes only the active sub-tab.
  calls.length = 0
  assert.equal(closeActiveSurface({
    uiSnap: { details: 'bot-1', view: 'workspace', rightPanel: { tab: 'terminal' } },
    actions,
    closeTopOverlay: () => false,
    closeActiveTerminal: () => { calls.push(['closeTermSubtab']); return 'closed-subtab' },
  }), true)
  assert.deepEqual(calls, [['closeTermSubtab']])

  // 4. Terminal workspace tab on its last sub-tab closes the PTY and closes the outer Terminal tab.
  calls.length = 0
  assert.equal(closeActiveSurface({
    uiSnap: { details: 'bot-1', view: 'workspace', rightPanel: { tab: 'terminal' } },
    actions,
    closeTopOverlay: () => false,
    closeActiveTerminal: () => { calls.push(['closeLastTerm']); return 'closed-last' },
  }), true)
  assert.deepEqual(calls, [['closeLastTerm'], ['closeWorkspaceTab', 'terminal']])

  // 4b. A mounted strip closes its own tab; a terminal still closes its sub-tab first.
  for (const [tab, terminal, expected] of [
    ['files', 'closed-subtab', ['strip']],
    ['terminal', 'closed-subtab', ['terminal']],
    ['terminal', 'closed-last', ['terminal', 'strip']],
  ]) {
    calls.length = 0
    assert.equal(closeActiveSurface({
      uiSnap: { details: 'bot-1', view: 'workspace', rightPanel: { tab } },
      actions,
      closeTopOverlay: () => false,
      closeActiveTerminal: () => { calls.push('terminal'); return terminal },
      closeActivePanelTab: () => { calls.push('strip'); return true },
    }), true)
    assert.deepEqual(calls, expected)
  }

  // 5. Plugin / file preview workspace tab closes that tab.
  calls.length = 0
  assert.equal(closeActiveSurface({
    uiSnap: { details: 'bot-1', view: 'workspace', rightPanel: { tab: 'plugin:dsh-enhance' } },
    actions,
    closeTopOverlay: () => false,
  }), true)
  assert.deepEqual(calls, [['closeWorkspaceTab', 'plugin:dsh-enhance']])

  // 6. Browser view closes active Bot browser tab (and Classic browser tab in agent mode).
  calls.length = 0
  assert.equal(closeActiveSurface({
    uiSnap: { details: 'bot-1', view: 'browser' },
    rosterSnap: { byId: { 'bot-1': { id: 'bot-1' } } },
    browserTabsSnap: { 'bot-1': { active: 'tab-9' } },
    actions,
    closeTopOverlay: () => false,
  }), true)
  assert.equal(closeActiveSurface({
    uiSnap: { details: 'classic-session', view: 'browser' },
    surfaceMode: 'agent',
    browserTabsSnap: { classic: { active: 'tab-classic' } },
    actions,
    closeTopOverlay: () => false,
  }), true)
  assert.deepEqual(calls, [
    ['browserCloseTab', 'bot-1', 'tab-9'],
    ['browserCloseTab', 'classic', 'tab-classic'],
  ])

  // 7. Side chat and details right-panel views close cleanly.
  calls.length = 0
  assert.equal(closeActiveSurface({
    uiSnap: { details: 'bot-1', view: 'side', side: 'side-1' },
    actions,
    closeTopOverlay: () => false,
  }), true)
  assert.equal(closeActiveSurface({
    uiSnap: { details: 'bot-1', view: 'details' },
    actions,
    closeTopOverlay: () => false,
  }), true)
  assert.deepEqual(calls, [['closeSideChat', 'side-1'], ['closePanel']])

  // 8. Lazy uiSnap modal fallback closes settings and announcements even if their overlay hooks have not mounted yet.
  calls.length = 0
  assert.equal(closeActiveSurface({
    uiSnap: { settings: { page: 'about' }, announcements: { mode: 'manual', token: 1 } },
    actions: { ...actions, closeAnnouncements: () => calls.push(['closeAnnouncements']) },
    closeTopOverlay: () => false,
  }), true)
  assert.deepEqual(calls, [['closeAnnouncements']])
  calls.length = 0
  assert.equal(closeActiveSurface({
    uiSnap: { settings: { page: 'general' } },
    actions,
    closeTopOverlay: () => false,
  }), true)
  assert.deepEqual(calls, [['closeSettings']])

  // 9. Plain chat view with no overlay or right panel returns false so macOS closes/hides window.
  assert.equal(closeActiveSurface({
    uiSnap: {},
    actions,
    closeTopOverlay: () => false,
  }), false)

  // 10. reloadActiveSurface refreshes focused workspace/browser and returns false outside right panel.
  calls.length = 0
  let refreshed = 0
  assert.equal(reloadActiveSurface({
    inRightPanel: true,
    uiSnap: { details: 'bot-1', view: 'workspace' },
    triggerWorkspaceRefresh: () => { refreshed += 1 },
  }), true)
  assert.equal(refreshed, 1)
  assert.equal(reloadActiveSurface({
    fromBrowserView: true,
    uiSnap: { details: 'bot-1', view: 'browser' },
    rosterSnap: { byId: { 'bot-1': { id: 'bot-1' } } },
    browserTabsSnap: { 'bot-1': { active: 'tab-2' } },
    actions,
  }), true)
  assert.deepEqual(calls, [['browserCommand', 'tab-2', 'reload']])
  assert.equal(reloadActiveSurface({
    inRightPanel: false,
    fromBrowserView: false,
    uiSnap: { details: 'bot-1', view: 'workspace' },
    triggerWorkspaceRefresh: () => { refreshed += 1 },
  }), false)

  // 11. Key event matching honors macOS Cmd vs Win/Linux Ctrl, rejects Shift/Alt/IME/repeat,
  // and handles non-Latin layouts via code fallback while honoring AZERTY ASCII key.
  assert.equal(isSurfaceCloseKeyEvent({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'w', code: 'KeyW' }, true), true)
  assert.equal(isSurfaceCloseKeyEvent({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: 'w', code: 'KeyW' }, true), false)
  assert.equal(isSurfaceCloseKeyEvent({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: 'w', code: 'KeyW' }, false), true)
  assert.equal(isSurfaceCloseKeyEvent({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'ц', code: 'KeyW' }, true), true)
  assert.equal(isSurfaceCloseKeyEvent({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'z', code: 'KeyW' }, true), false)
  assert.equal(isSurfaceCloseKeyEvent({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, key: 'w', code: 'KeyW' }, true), false)
  assert.equal(isSurfaceCloseKeyEvent({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'w', code: 'KeyW', repeat: true }, true), false)
  assert.equal(isSurfaceReloadKeyEvent({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'r', code: 'KeyR' }, true), true)
  assert.equal(isSurfaceReloadKeyEvent({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: 'r', code: 'KeyR' }, false), true)
})

test('matchBrowserViewSurfaceAction forwards Ctrl+W/R on Windows/Linux only and honors AZERTY / non-Latin layouts', () => {
  assert.equal(matchBrowserViewSurfaceAction({ type: 'keyDown', key: 'w', code: 'KeyW', control: true, meta: false, alt: false, shift: false }, 'win32'), 'close-active')
  assert.equal(matchBrowserViewSurfaceAction({ type: 'keyDown', key: 'r', code: 'KeyR', control: true, meta: false, alt: false, shift: false }, 'linux'), 'reload-active')
  // AZERTY: Ctrl+Z sits on physical KeyW (must NOT close tab); Ctrl+W sits on physical KeyZ (closes tab).
  assert.equal(matchBrowserViewSurfaceAction({ type: 'keyDown', key: 'z', code: 'KeyW', control: true, meta: false, alt: false, shift: false }, 'win32'), null)
  assert.equal(matchBrowserViewSurfaceAction({ type: 'keyDown', key: 'w', code: 'KeyZ', control: true, meta: false, alt: false, shift: false }, 'win32'), 'close-active')
  // Non-Latin layout: falls back to physical code.
  assert.equal(matchBrowserViewSurfaceAction({ type: 'keyDown', key: 'ц', code: 'KeyW', control: true, meta: false, alt: false, shift: false }, 'linux'), 'close-active')
  assert.equal(matchBrowserViewSurfaceAction({ type: 'keyDown', key: 'w', code: 'KeyW', control: false, meta: true, alt: false, shift: false }, 'darwin'), null)
  assert.equal(matchBrowserViewSurfaceAction({ type: 'keyDown', key: 'w', code: 'KeyW', control: true, meta: false, alt: true, shift: false }, 'win32'), null)
  assert.equal(matchBrowserViewSurfaceAction({ type: 'keyDown', key: 'w', code: 'KeyW', control: true, meta: false, alt: false, shift: false, isAutoRepeat: true }, 'win32'), null)
})

test('ShortcutsPage records mouse side buttons (bare, modified, and IPC), handles conflicts/unbinds, and resolveActiveModal ranks DOM modals above Inbox', () => {
  const { exports, mount, all, textOf, winListeners } = loadUi()
  const storageMap = new Map()
  const store = exports.createShortcutStore({
    mac: true,
    storage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, v) },
    },
  })
  const Section = ({ title, children }) => ({ type: 'section', props: { title, children } })
  const Row = ({ label, children }) => ({ type: 'row', props: { label, children: [label, ...(Array.isArray(children) ? children : [children])] } })
  const pageInst = mount(exports.ShortcutsPage, {
    roster: { prefs: { enterToSend: true }, browser: true },
    actions: { setSurface() {}, openBrowser() {}, openInbox() {} },
    Section,
    Row,
    store,
  })
  try {
    let tree = pageInst.render()
    assert.match(textOf(tree), /Back in history/)
    assert.match(textOf(tree), /Forward in history/)
    const backRow = all(tree, n => n.props?.['data-shortcut-row'] === 'history-back')[0]
    assert.ok(backRow)
    assert.match(textOf(backRow), /Mouse Back/)

    // Record MouseBack onto browser -> conflict with history-back -> Replace transfers MouseBack and unbinds history-back.
    const browserRow = all(tree, n => n.props?.['data-shortcut-row'] === 'browser')[0]
    const browserBtn = all(browserRow, n => n.type === 'button' && n.props?.className === 'bt-sc-keybtn')[0]
    browserBtn.props.onClick()
    tree = pageInst.render()

    let downPrevented = false
    let upPrevented = false
    let auxPrevented = false
    for (const fn of [...(winListeners.get('mousedown') ?? [])]) {
      fn({ button: 3, target: {}, preventDefault() { downPrevented = true }, stopPropagation() {} })
    }
    for (const fn of [...(winListeners.get('mouseup') ?? [])]) {
      fn({ button: 3, target: {}, preventDefault() { upPrevented = true }, stopPropagation() {} })
    }
    for (const fn of [...(winListeners.get('auxclick') ?? [])]) {
      fn({ button: 3, target: {}, preventDefault() { auxPrevented = true }, stopPropagation() {} })
    }
    assert.equal(downPrevented, true)
    assert.equal(upPrevented, true)
    assert.equal(auxPrevented, true)
    tree = pageInst.render()
    assert.match(textOf(tree), /Already used by/)
    const replaceBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-sc-replace'))[0]
    replaceBtn.props.onClick()
    tree = pageInst.render()
    assert.equal(store.bindingOf('browser')?.code, 'MouseBack')
    assert.equal(store.bindingOf('history-back'), null)

    // Record Shift+MouseForward onto history-back without conflict, then clear with Backspace.
    const backRow2 = all(tree, n => n.props?.['data-shortcut-row'] === 'history-back')[0]
    const backBtn2 = all(backRow2, n => n.type === 'button' && n.props?.className === 'bt-sc-keybtn')[0]
    backBtn2.props.onClick()
    tree = pageInst.render()
    for (const fn of [...(winListeners.get('mouseup') ?? [])]) {
      fn({ button: 4, shiftKey: true, target: {}, preventDefault() {}, stopPropagation() {} })
    }
    tree = pageInst.render()
    assert.deepEqual({ ...store.bindingOf('history-back') }, { code: 'MouseForward', mod: false, ctrl: false, alt: false, shift: true })

    // Re-open recorder on history-back and clear with Backspace.
    const backBtn3 = all(all(tree, n => n.props?.['data-shortcut-row'] === 'history-back')[0], n => n.type === 'button' && n.props?.className === 'bt-sc-keybtn')[0]
    backBtn3.props.onClick()
    tree = pageInst.render()
    for (const fn of [...(winListeners.get('keydown') ?? [])]) {
      fn({ key: 'Backspace', preventDefault() {}, stopPropagation() {} })
    }
    tree = pageInst.render()
    assert.equal(store.bindingOf('history-back'), null)

    // Record via Electron app-command IPC fallback (dispatchShortcutMouseRecord) while recording.
    const backBtn4 = all(all(tree, n => n.props?.['data-shortcut-row'] === 'history-back')[0], n => n.type === 'button' && n.props?.className === 'bt-sc-keybtn')[0]
    backBtn4.props.onClick()
    tree = pageInst.render()
    assert.equal(exports.dispatchShortcutMouseRecord({ code: 'MouseForward', mod: false, ctrl: false, alt: true, shift: false }), true)
    tree = pageInst.render()
    assert.deepEqual({ ...store.bindingOf('history-back') }, { code: 'MouseForward', mod: false, ctrl: false, alt: true, shift: false })
  } finally {
    pageInst.unmount()
  }

  // resolveActiveModal ranks DOM modals (lightbox / native card) above Inbox while ignoring Inbox's own .bt-ib-page.
  const inboxNode = { classList: { contains: c => c === 'bt-ib-page' }, closest: sel => (sel === '.bt-ib-pane' ? {} : null) }
  const lightboxNode = { classList: { contains: () => false }, closest: () => null }
  assert.equal(exports.resolveActiveModal({ inbox: true }, { querySelectorAll: () => [inboxNode] }), 'inbox')
  assert.equal(exports.resolveActiveModal({ inbox: true }, { querySelectorAll: () => [inboxNode, lightboxNode] }), 'dialog')
})
