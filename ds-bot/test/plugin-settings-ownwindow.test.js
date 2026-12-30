import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const bundleModule = async (contents) => (await build({
  stdin: { contents, resolveDir: pluginDir, loader: 'js' },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{
    name: 'ignore-css',
    setup(bundler) {
      bundler.onLoad({ filter: /\.css$/ }, () => ({ contents: 'export default ""', loader: 'js' }))
    },
  }],
})).outputFiles[0].text

function makeReact() {
  return {
    Component: class {},
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    forwardRef: fn => fn,
    memo: fn => fn,
    createContext: value => ({ value, Provider: 'Provider' }),
    useContext: ctx => ctx.value,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: fn => fn,
    useMemo: make => make(),
    useRef: current => ({ current }),
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
  }
}

const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}

const textOf = node => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return ''
  if (typeof node.type === 'function') return textOf(node.type(node.props ?? {}))
  return node.props ? textOf(node.props.children) : ''
}

function loadInSandbox(code, react, extraGlobals = {}) {
  const mod = { exports: {} }
  const noop = () => {}
  const storage = { getItem: () => null, setItem: noop, removeItem: noop }
  const stubClass = new Proxy(function () {}, {
    get: (_, key) => (key === 'then' ? undefined : stubClass),
    apply: () => stubClass,
    construct: () => ({ observe: noop, disconnect: noop, unobserve: noop }),
  })
  const doc = {
    body: { dataset: {}, style: { getPropertyValue: () => '', setProperty: noop, removeProperty: noop }, appendChild: noop, removeChild: noop },
    documentElement: { lang: 'en', dataset: {}, getAttribute: () => null, hasAttribute: () => false, setAttribute: noop, removeAttribute: noop, style: { getPropertyValue: () => '', setProperty: noop, removeProperty: noop } },
    head: { appendChild: noop, removeChild: noop, querySelector: () => null },
    styleSheets: [],
    hidden: false,
    title: '',
    createElement: () => ({ dataset: {}, setAttribute: noop, removeAttribute: noop, remove: noop, style: {}, appendChild: noop, textContent: '' }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
    getElementById: () => null,
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    navigator: { userAgent: '', platform: 'Win32' },
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    localStorage: storage,
    sessionStorage: storage,
    location: { reload: noop, pathname: '/', href: 'http://127.0.0.1/' },
    fetch: () => Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{"ok":true,"value":{}}', json: async () => ({ ok: true, value: {} }) }),
  }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    window: win,
    self: win,
    document: doc,
    navigator: win.navigator,
    localStorage: storage,
    sessionStorage: storage,
    fetch: win.fetch,
    MutationObserver: stubClass,
    ResizeObserver: stubClass,
    matchMedia: win.matchMedia,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => 0,
    clearInterval: noop,
    URL,
    Promise,
    console,
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: node => node }
      return new Proxy({}, { get: (_, key) => key })
    },
    ...extraGlobals,
  })
  return mod.exports
}

const indexBundle = await bundleModule(`
  export { apply } from './src/client/index.js'
  export { getWorkspaceImageReader } from './src/deep-view/workspace-image.js'
`)
const settingsBundle = await bundleModule(`
  export { Overlays } from './src/client/overlays.js'
  export { SettingsDialog } from './src/client/settings-home.js'
  export { SettingsPages } from './src/client/settings.js'
  export { settingsPageAvailable, settingsRoute } from './src/client/settings-part.js'
  export { settingEntries } from './src/client/settings-palette.js'
  export { settingControls } from './src/client/settings-intent-model.js'
  export { ShortcutsPage } from './src/client/shortcuts-page.js'
`)

function capturePluginOverlayEntry(globals) {
  const react = makeReact()
  const { apply, getWorkspaceImageReader } = loadInSandbox(indexBundle, react, globals)
  const registered = []
  const disposers = []
  const makeCtx = () => {
    const slots = {
      inject: (_name, fn) => { const off = fn(); return typeof off === 'function' ? off : () => {} },
      register: (options, component) => {
        registered.push({ options, component })
        return () => {}
      },
      entries: () => [],
      subscribe: () => () => {},
      getVersion: () => 0,
    }
    const ctx = {
      slots,
      sessions: {
        list: { getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready' }), subscribe: () => () => {} },
        binding: () => undefined,
        refreshProjections: async () => {},
        refresh: async () => {},
      },
      uiConversation: {
        views: { register: () => () => {} },
        binding: () => ({ snapshot: { getSnapshot: () => ({}), subscribe: () => () => {} }, activate: () => {} }),
        imageUrl: async () => '',
      },
      uiSession: { adapter: { current: { getSnapshot: () => ({}), subscribe: () => () => {} } } },
      uiWorkspace: { openSession: () => {} },
      theme: { overrideTokens: () => () => {} },
      layout: { toggleSidebar: () => {}, selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanelId: null }) } },
      get: () => undefined,
      on: () => () => {},
      inject: () => ({ dispose: () => {} }),
      effect: (fn) => {
        const off = fn()
        if (typeof off === 'function') disposers.push(off)
        return () => {}
      },
    }
    return ctx
  }
  apply(makeCtx())
  const entry = registered.find(row => row.options?.name === 'shell.overlay' && row.options?.id === 'bot')
  return { entry, getWorkspaceImageReader, dispose: () => { for (const fn of disposers.reverse()) try { fn() } catch {} } }
}

test('show_view reads workspace images through the session image route and ignores late replies (#4874)', async t => {
  const requests = []
  const controller = new AbortController()
  const fetch = async (url, { body, signal }) => {
    const { endpoint, payload } = JSON.parse(body)
    if (endpoint !== 'markdown-image') return Response.json({ ok: true, value: {} })
    requests.push({ url, payload, signal })
    if (payload.path === 'missing.png') return Response.json({ ok: false, error: { code: 'bot/not-found' } })
    if (payload.path === 'broken.png') return Response.json({ ok: true, value: { bytes: '???' } })
    if (payload.path === 'late.png') controller.abort()
    return Response.json({ ok: true, value: { bytes: payload.path === 'empty.png' ? '' : 'iVBOR/8=' } })
  }
  const { getWorkspaceImageReader, dispose } = capturePluginOverlayEntry({ atob, fetch })
  t.after(dispose)
  const read = path => getWorkspaceImageReader()('s1', path, {}, controller.signal)
  const result = await read('scratch/sample.png')
  assert.equal(result.ok, true)
  assert.deepEqual([...result.value.data], [137, 80, 78, 71, 255])
  assert.deepEqual(requests, [{ url: 'api/bot', payload: { sessionId: 's1', path: 'scratch/sample.png' }, signal: controller.signal }])
  assert.equal((await read('missing.png')).ok, false)
  assert.equal((await read('empty.png')).ok, false)
  assert.equal((await read('broken.png')).ok, false)
  assert.equal((await read('late.png')).ok, false)
})

const makeRoster = () => ({ ready: true, byId: {}, roomsById: {}, bots: [], rooms: [], models: [], prefs: {} })
const makeActions = () => ({ openSettings: () => {}, closeSettings: () => {}, setSurface: () => {}, providers: async () => ({ available: true, providers: [] }) })

test('plugin-mode Overlays passes ownWindow: false so Settings hides desktop-only ShortcutsPage and dead Ctrl+K Search entries', (t) => {
  const { entry, dispose } = capturePluginOverlayEntry()
  t.after(dispose)
  assert.ok(entry, 'plugin shell.overlay bot entry registered')
  const injected = entry.options.inject()
  const react = makeReact()
  const mod = loadInSandbox(settingsBundle, react)
  const roster = makeRoster()
  const actions = makeActions()
  const dsh = injected.dsh

  // Verify through real Overlays -> SettingsDialog fallback when SettingsShell is not holding the seat.
  const overlayTree = mod.Overlays({
    useRoster: sel => sel(roster),
    useUi: sel => sel({ settings: { page: 'shortcuts', id: null } }),
    useSessions: sel => sel({ byId: {} }),
    useSessionStatus: sel => sel(new Map()),
    useActivity: sel => sel({}),
    useWork: sel => sel({}),
    useComputer: sel => sel({}),
    useRegistry: sel => sel(0),
    useBrowserPages: sel => sel({}),
    useBrowserTabs: sel => sel({}),
    useBrowserHolds: sel => sel({}),
    useBotCompletions: sel => sel({}),
    useUpdate: sel => sel({}),
    useSettingsShellHeld: sel => sel(false),
    dsh,
    actions,
  })
  const [settingsDialog] = walk(overlayTree, node => node?.type === mod.SettingsDialog)
  assert.ok(settingsDialog, 'Overlays renders SettingsDialog when settingsShellHeld is false')
  const dialogDsh = settingsDialog.props.dsh

  // Settings availability, route fallback, tabs, search entries, and intent controls all treat plugin mode as non-ownWindow.
  const pageAvailable = mod.settingsPageAvailable({ actions, dsh: dialogDsh })
  assert.equal(pageAvailable('shortcuts'), false, 'plugin Overlays fallback must hide ShortcutsPage')
  assert.equal(mod.settingsRoute({ page: 'shortcuts', id: null, roster, actions, dsh: dialogDsh }).shown, 'overview')

  const generalTree = mod.SettingsPages({
    frameRef: { current: null },
    page: 'general',
    id: null,
    roster,
    actions,
    dsh: dialogDsh,
    useUpdate: sel => sel({}),
  })
  const tabs = walk(generalTree, node => node?.props?.role === 'tab')
  assert.equal(tabs.some(tab => textOf(tab).includes('Shortcuts')), false, 'General must not show Shortcuts tab in plugin mode')

  const search = mod.settingEntries({ roster, dsh: dialogDsh, pageAvailable, hasSurface: true })
  assert.equal(search.some(item => item.id === 'shortcuts' || item.page === 'shortcuts' || item.id === 'shortcut:palette'), false)

  const controls = mod.settingControls({ roster, actions, dsh: dialogDsh })
  assert.equal(controls.has('color-mode'), false)
  assert.equal(controls.has('window-material'), false)
  assert.equal(dialogDsh?.ownWindow, false)
})

test('standalone desktop (ownWindow: true) and direct callers without dsh keep full ShortcutsPage and Search Ctrl+K', () => {
  const react = makeReact()
  const mod = loadInSandbox(settingsBundle, react)
  const roster = makeRoster()
  const actions = makeActions()

  for (const dsh of [{ ownWindow: true, sections: [], items: [], renderSlot: () => null }, undefined]) {
    const pageAvailable = mod.settingsPageAvailable({ actions, dsh })
    assert.equal(pageAvailable('shortcuts'), true)
    assert.equal(mod.settingsRoute({ page: 'shortcuts', id: null, roster, actions, dsh }).shown, 'shortcuts')

    const search = mod.settingEntries({ roster, dsh, pageAvailable, hasSurface: true })
    assert.equal(search.some(item => item.id === 'shortcuts'), true)
    assert.equal(search.some(item => item.id === 'shortcut:palette'), true)
  }

  const shortcutTree = mod.ShortcutsPage({
    roster,
    actions,
    Section: ({ children }) => react.createElement('section', null, children),
    Row: ({ label, children }) => react.createElement('div', null, label, children),
  })
  assert.match(textOf(shortcutTree), /Search/, 'standalone desktop ShortcutsPage continues listing Search')
})

test('SettingsShell dsh shape without explicit ownWindow keeps plugin mode non-ownWindow', () => {
  const react = makeReact()
  const mod = loadInSandbox(settingsBundle, react)
  const roster = makeRoster()
  const actions = makeActions()
  const shellDsh = { sections: [], items: [], renderSlot: () => null, preferences: {} }
  const pageAvailable = mod.settingsPageAvailable({ actions, dsh: shellDsh })
  assert.equal(pageAvailable('shortcuts'), false)
  assert.equal(mod.settingsRoute({ page: 'shortcuts', id: null, roster, actions, dsh: shellDsh }).shown, 'overview')
  const search = mod.settingEntries({ roster, dsh: shellDsh, pageAvailable, hasSurface: true })
  assert.equal(search.some(item => item.id === 'shortcuts' || item.id === 'shortcut:palette'), false)
})

test('plugin mode closes active DSH shell panel (e.g. schedules) when opening a session or re-selecting Bot mode (#4854)', (t) => {
  let drawerOpen = false
  const react = makeReact()
  const registered = []
  const disposers = []
  let activePanelId = null
  const events = []
  const sessionsById = {
    'bot-1': { id: 'bot-1', retainedBy: { mainView: 1 } },
    'bot-2': { id: 'bot-2', retainedBy: {} },
    'room-1': { id: 'room-1', retainedBy: {} },
    'agent-s1': { id: 'agent-s1', retainedBy: {} },
  }
  const docQuery = (selector) => {
    if (drawerOpen && selector === '[data-sidebar-drawer]:not([data-sidebar-collapsed])') {
      return {
        getAttribute: (name) => (name === 'data-sidebar-drawer' ? 'true' : null),
        hasAttribute: (name) => name === 'data-sidebar-drawer',
      }
    }
    return null
  }
  // Use a dedicated sandbox with drawer DOM query support so we can verify narrow-drawer ordering.
  const { apply: applyWithDom } = loadInSandbox(indexBundle, react, {
    document: {
      body: { dataset: {}, style: { getPropertyValue: () => '', setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {}, removeChild: () => {} },
      documentElement: { lang: 'en', dataset: {}, getAttribute: () => null, hasAttribute: () => false, setAttribute: () => {}, removeAttribute: () => {}, style: { getPropertyValue: () => '', setProperty: () => {}, removeProperty: () => {} } },
      head: { appendChild: () => {}, removeChild: () => {}, querySelector: () => null },
      styleSheets: [],
      hidden: false,
      title: '',
      createElement: () => ({ dataset: {}, setAttribute: () => {}, removeAttribute: () => {}, remove: () => {}, style: {}, appendChild: () => {}, textContent: '' }),
      querySelector: docQuery,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
      getElementById: () => null,
    },
  })
  const ctx = {
    slots: {
      inject: (_name, fn) => { const off = fn(); return typeof off === 'function' ? off : () => {} },
      register: (options, component) => {
        registered.push({ options, component })
        return () => {}
      },
      entries: () => [],
      subscribe: () => () => {},
      getVersion: () => 0,
    },
    sessions: {
      list: { getSnapshot: () => ({ ids: Object.keys(sessionsById), byId: sessionsById, phase: 'ready' }), subscribe: () => () => {} },
      binding: () => undefined,
      refreshProjections: async () => {},
      refresh: async () => {},
    },
    uiConversation: {
      views: { register: () => () => {} },
      binding: () => ({ snapshot: { getSnapshot: () => ({}), subscribe: () => () => {} }, activate: () => {} }),
      imageUrl: async () => '',
    },
    uiSession: { adapter: { current: { getSnapshot: () => ({}), subscribe: () => () => {} } } },
    uiWorkspace: {
      openSession: (id) => {
        events.push(`open:${id}`)
        for (const row of Object.values(sessionsById)) row.retainedBy = {}
        if (sessionsById[id]) sessionsById[id].retainedBy = { mainView: 1 }
      },
    },
    theme: { overrideTokens: () => () => {} },
    layout: {
      toggleSidebar: () => {
        events.push('toggleSidebar')
        drawerOpen = !drawerOpen
      },
      selectPanel: (id) => {
        events.push(`selectPanel:${id === null ? 'null' : id}`)
        activePanelId = id
      },
      panelInfo: { getSnapshot: () => ({ activePanelId }) },
    },
    get: () => undefined,
    on: () => () => {},
    inject: () => ({ dispose: () => {} }),
    effect: (fn) => {
      const off = fn()
      if (typeof off === 'function') disposers.push(off)
      return () => {}
    },
  }
  applyWithDom(ctx)
  t.after(() => { for (const fn of disposers.reverse()) try { fn() } catch {} })

  const sidebarEntry = registered.find(row => row.options?.name === 'sidebar.workspaces')
  assert.ok(sidebarEntry, 'sidebar.workspaces slot registered')
  const { actions } = sidebarEntry.options.inject()

  // 1. Re-clicking the already-active Bot while Scheduled tasks is open still closes the panel.
  actions.selectPanel('schedules')
  events.length = 0
  actions.openSession('bot-1')
  assert.deepEqual(events, ['selectPanel:null'])
  assert.equal(activePanelId, null)

  // 2. Clicking a different Bot closes the panel first and opens that Bot.
  actions.selectPanel('schedules')
  events.length = 0
  actions.openSession('bot-2')
  assert.deepEqual(events, ['selectPanel:null', 'open:bot-2'])
  assert.equal(activePanelId, null)

  // 3. Opening a group chat or Agent session also closes the active shell panel.
  actions.selectPanel('schedules')
  events.length = 0
  actions.openSession('room-1')
  assert.deepEqual(events, ['selectPanel:null', 'open:room-1'])

  actions.selectPanel('schedules')
  events.length = 0
  actions.openAgentSession('agent-s1')
  assert.deepEqual(events, ['selectPanel:null', 'open:agent-s1'])

  // 4. Re-selecting Bot mode while already in Bot mode closes the panel; switching to Agent mode does not.
  actions.selectPanel('schedules')
  events.length = 0
  actions.setSurface('bot')
  assert.deepEqual(events, ['selectPanel:null'])

  actions.selectPanel('schedules')
  events.length = 0
  actions.setSurface('agent')
  assert.equal(events.includes('selectPanel:null'), false, 'Agent mode exit keeps panel untouched (#3166)')
  actions.setSurface('bot')
  assert.equal(activePanelId, null)

  // 5. No-op when no shell panel is open: neither selectPanel nor toggleSidebar fires.
  events.length = 0
  actions.openSession('bot-1')
  assert.deepEqual(events, ['open:bot-1'])

  // 6. Narrow drawer layout closes the open DSH drawer strictly BEFORE selectPanel(null).
  actions.selectPanel('schedules')
  drawerOpen = true
  events.length = 0
  actions.openSession('bot-1')
  assert.deepEqual(events, ['toggleSidebar', 'selectPanel:null'])
  assert.equal(activePanelId, null)
  assert.equal(drawerOpen, false)
})
