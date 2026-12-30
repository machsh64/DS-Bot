import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appStubs = {
  'characters.js': 'export const maskOf = () => ""',
  'error-boundary.js': 'export const ChatErrorBoundary = ({ children }) => children; export const CardErrorBoundary = ({ children }) => children',
  'enter-key.js': 'export const sendsOnEnter = () => true; export const isImeComposing = () => false',
  'feedback.js': 'export const ErrorToast = () => null',
  'header.js': 'export const HeaderPill = () => null; export const ConnectionIslandPod = () => null',
  'todo-island.js': 'export const TodoIslandPod = () => null; export const hasActiveTodos = () => false',
  'classic-goal-island.js': 'export const ClassicGoalIslandPod = () => null',
  'island.js': 'export const DynamicIsland = () => null',
  'i18n.js': 'export const t = s => s; export const language = () => "en"',
  'icons.js': 'export const RightPanelIcon = () => null; export const SidebarIcon = () => ({ type: "svg", props: { children: [] } })',
  'inks.js': 'export const inkText = () => ""; export const paintCss = () => ""',
  'learning-card.js': 'export const PendingLearning = () => null',
  'mark.js': 'export const lookOf = () => ({ color: "blue", icon: "", image: "" })',
  'model-menu.js': 'export const DeepSeekSignIn = () => null',
  'motion.js': 'export const useLinger = (v) => [v, false]',
  'overlays.js': 'export const Overlays = (props) => ({ type: "overlays", props }); export const coversConversation = () => false',
  'overlays-shell.js': 'export const useOverlaysChunkFailed = () => false',
  'reload-recovery.js': 'export const ReloadConfirmHost = () => null',
  'reload-action.js': 'export const requestWindowReload = () => {}',
  'overlay-hooks.js': 'export const ESCAPE_PRIORITY = { DRAWER: 10 }; export const useEscape = () => {}; export const useCloseLayer = () => {}; export const closeTopCloseLayer = () => false; export const useInert = () => {}',
  'sidebar.js': 'export const BotReturn = () => null; export const YouAvatar = () => null; export const TeamSidebar = () => null',
  'styles.js': 'export const installStyles = () => {}',
  'style-install.js': 'export const installStyles = () => {}',
  'text.js': 'export const MENTION_ORIGIN = "https://bot.mention.invalid/"; export const currentPart = x => x?.sessionId ?? x?.id ?? ""',
  'themes.js': 'export const allThemes = () => ({ deepseek: {} }); export const effectsOf = () => "full"; export const flatWidthOf = () => 100; export const layoutOf = () => "bubbles"; export const themeCss = () => ""; export const themesOf = () => ({}); export const widthOf = () => 100',
  'appearance.js': 'export const appearanceCss = () => ""; export const backgroundShown = () => false; export const effectiveBackground = () => undefined; export const onSafeAppearance = () => () => {}; export const pictureUrl = () => ""; export const safeAppearance = () => false; export const setPinnedPicture = () => {}; export const watchSafeAppearance = () => () => {}',
  'computer.js': 'export const ComputerIndicator = () => null',
  'api.js': 'export const call = async () => ({})',
  'shared-appearance.js': 'export const readAppearance = () => ({})',
  'mode.js': 'export const paintMode = () => {}',
  'chat.js': 'export const Chat = () => null',
  'classic-sidebar.js': 'export const AgentEmptyHero = () => null; export const ClassicHeader = () => null; export const ClassicSidebar = () => null',
  'engine-settings-bridge.js': 'export const useDshSettingsBridge = () => ({})',
  'locale.js': 'export const getAppLocale = () => ({ subscribe: () => () => {} })',
  'plugin-runtime.js': 'export const pluginRuntime = { provide: () => () => {} }; export const usePluginPage = () => {}',
  'right-panel.js': 'export const WorkspacePaneBody = () => null; export const buildWorkspaceTabs = () => []; export const buildWorkspacePluginMenuItems = () => []',
  'right-panel-tabs.js': 'export const buildWorkspaceTabs = () => []; export const buildWorkspacePluginMenuItems = () => []',
  'retryable-lazy.js': 'export const createChunkLoader = () => (...a) => globalThis.__loadTabs(...a); export const createRetryableLazy = () => () => null',
  'shortcuts.js': 'export const ShortcutsDialog = () => null; export const isMacPlatform = () => false; export const matchGlobalShortcut = () => null; export const resolveActiveModal = () => null; export const setLiveShortcutContext = () => {}',
  'shortcuts-dialog.js': 'export const ShortcutsDialog = () => null',
  'shortcuts-model.js': 'export const MOUSE_BACK_CODE = "MouseBack"; export const MOUSE_FORWARD_CODE = "MouseForward"; export const SHORTCUT_BY_ID = {}; export const dispatchShortcutMouseRecord = () => false; export const isCommandAvailable = () => false; export const isShortcutRecording = () => false; export const mouseButtonCodeOfEvent = () => ""; export const resolveMouseShortcutEvent = () => ({ id: null, matchedId: null, bound: false, binding: null }); export const shortcutsStore = { getSnapshot: () => ({}), subscribe: () => () => {} }; export const visibleClassicSessions = () => []; export const visibleSidebarTargets = () => []',
  'sidebar-slots.js': 'export const useSidebarPanel = () => undefined; export const SidebarFooterActions = () => null; export const SidebarMainPanel = () => null; export const SidebarSlotRows = () => null',
  'slots.js': 'export const RIGHT_PANE_TAB_SLOT = "rp"; export const SIDEBAR_SETTINGS_SLOT = "sidebar.settings"; export const ShellOverlayHost = () => null; export const slots = { register: () => () => {} }; export const useSlotEntries = () => globalThis.__slotEntries ?? []',
  'team.js': 'export const createTeam = () => globalThis.__testTeam',
  'window-title.js': 'export const conversationTitleOf = () => ""; export const useWindowTitle = () => {}',
}

const { outputFiles: appBundle } = await build({
  entryPoints: [fileURLToPath(new URL('../ui/src/app.js', import.meta.url))],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'app-tab-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^\.\.?\/.+\.js$/ }, (args) => {
        if (args.path.endsWith('/app.js')) return null
        const base = args.path.split('/').pop()
        const key = args.path.includes('shared/appearance.js') ? 'shared-appearance.js' : base
        if (key in appStubs) return { path: key, namespace: 'app-tab-stub' }
        return null
      })
      bundler.onLoad({ filter: /.*/, namespace: 'app-tab-stub' }, args => ({ contents: appStubs[args.path], loader: 'js' }))
    },
  }],
})

function mountApp(loadTabs, { ui = {}, roster = null, slotEntries = [] } = {}) {
  const slots = []
  let idx = 0
  let pendingEffects = []
  let pendingLayout = []
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  class StubComponent {
    constructor(props) { this.props = props; this.state = {} }
  }
  const react = {
    Component: StubComponent,
    Fragment: Symbol('Fragment'),
    Suspense: Symbol('Suspense'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: (initial) => {
      const i = idx++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], (next) => {
        slots[i] = typeof next === 'function' ? next(slots[i]) : next
      }]
    },
    useRef: (initial) => {
      const i = idx++
      if (!(i in slots)) slots[i] = { current: initial }
      return slots[i]
    },
    useMemo: (make, deps) => {
      const i = idx++
      const cell = slots[i]
      if (!cell || !sameDeps(cell.deps, deps)) slots[i] = { value: make(), deps }
      return slots[i].value
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const i = idx++
      const cell = slots[i] ?? (slots[i] = {})
      if (!cell.deps || !sameDeps(cell.deps, deps)) {
        pendingEffects.push(() => { cell.stop?.(); cell.stop = fn(); cell.deps = deps })
      }
    },
    useLayoutEffect: (fn, deps) => {
      const i = idx++
      const cell = slots[i] ?? (slots[i] = {})
      if (!cell.deps || !sameDeps(cell.deps, deps)) {
        pendingLayout.push(() => { cell.stop?.(); cell.stop = fn(); cell.deps = deps })
      }
    },
  }
  const noop = new Proxy({}, { get: (t, key) => (key in t ? t[key] : () => {}) })
  const team = {
    start: () => () => {},
    sessionHook: () => selector => selector({}),
    snapshots: {
      ui: () => ui,
      roster: () => roster ?? { bots: [], rooms: [], agents: [], byId: {}, roomsById: {} },
      sessions: () => ({ byId: {}, ids: [] }),
      status: () => new Map(),
      shown: () => 'b1',
      surface: () => ({ mode: 'bot' }),
    },
    hooks: {
      useLayout: selector => selector({ pref: 'open', width: 280 }),
      useFrame: selector => selector({ viewport: 900, sidebarWidth: 280, collapsedWidth: 0 }),
      useSidebarPref: selector => selector('open'),
      useSurface: selector => selector({ mode: 'bot' }),
      useShown: selector => selector('b1'),
      useUi: selector => selector(ui),
      useRoster: selector => selector(roster ?? { ready: true, readOnly: false, browser: false, bots: [], rooms: [], agents: [], byId: {}, roomsById: {} }),
      useRegistry: selector => selector(0),
      useSessions: selector => selector({ byId: {}, ids: [] }),
      useSessionStatus: selector => selector(new Map()),
      usePrefs: selector => selector({}),
      useConnection: selector => selector({ status: 'connected' }),
    },
    actions: noop,
  }
  const doc = {
    documentElement: { hasAttribute: () => false, dataset: {}, style: { setProperty() {} } },
    body: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    activeElement: null,
    head: { append() {} },
    createElement: () => ({ textContent: '', remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
  }
  doc.activeElement = doc.body
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
    window: { innerWidth: 900, addEventListener() {}, removeEventListener() {} },
    document: doc,
    navigator: { platform: 'MacIntel', userAgent: 'Mac' },
    __testTeam: team,
    __loadTabs: loadTabs,
    __slotEntries: slotEntries,
  }
  runInNewContext(appBundle[0].text, sandbox)
  const { App } = mod.exports
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
    if (pred(node)) out.push(node)
    const children = node.props?.children
    if (children !== undefined) findAll(children, pred, out)
    return out
  }
  const render = () => {
    let tree
    for (let pass = 0; pass < 6; pass += 1) {
      idx = 0
      pendingEffects = []
      pendingLayout = []
      tree = App()
      const layout = pendingLayout
      const effects = pendingEffects
      pendingLayout = []
      pendingEffects = []
      for (const fn of layout) fn()
      for (const fn of effects) fn()
      if (layout.length === 0 && effects.length === 0) break
    }
    return tree
  }
  const workspaceOf = tree => findAll(tree, node => node.props?.workspace !== undefined)[0]?.props?.workspace
  return { render, workspaceOf }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('pending right-panel-tabs chunk keeps open workspace tabs so the first open never falls back to Details', async () => {
  let resolveLoad
  const calls = []
  const loadTabs = (attempt) => {
    calls.push(attempt)
    return new Promise(resolve => { resolveLoad = resolve })
  }
  const ui = { details: 'b1', view: 'workspace', rightPanel: { tab: 'files', tabs: ['files'] } }
  const roster = { ready: true, readOnly: false, browser: false, bots: [{ id: 'b1', sessionId: 'b1' }], rooms: [], agents: [], byId: { b1: { id: 'b1', sessionId: 'b1' } }, roomsById: {} }
  const app = mountApp(loadTabs, { ui, roster })
  let tree = app.render()
  assert.equal(calls.length, 1)
  let workspace = app.workspaceOf(tree)
  assert.equal(workspace.tabs.length, 1, 'pending module must still report an open workspace tab')
  assert.equal(workspace.tabs[0].id, 'files')
  assert.equal(workspace.tabs[0].label, 'Files')
  assert.equal(workspace.active, 'files')

  resolveLoad({ buildWorkspaceTabs: () => [{ id: 'files', label: 'REAL:files', closable: true }], buildWorkspacePluginMenuItems: () => [] })
  await flush()
  tree = app.render()
  workspace = app.workspaceOf(tree)
  assert.equal(workspace.tabs[0].label, 'REAL:files', 'resolved module replaces the placeholder')
})

test('a failed right-panel-tabs load retries instead of treating the tab strip as empty', async () => {
  const calls = []
  const mod = { buildWorkspaceTabs: () => [{ id: 'terminal', label: 'REAL:terminal', closable: true }], buildWorkspacePluginMenuItems: () => [] }
  const loadTabs = (attempt) => {
    calls.push(attempt)
    if (attempt === 0) return Promise.reject(new Error('chunk 404'))
    return Promise.resolve(mod)
  }
  const ui = { details: 'b1', view: 'workspace', rightPanel: { tab: 'terminal', tabs: ['terminal'] } }
  const roster = { ready: true, readOnly: false, browser: false, bots: [{ id: 'b1', sessionId: 'b1' }], rooms: [], agents: [], byId: { b1: { id: 'b1', sessionId: 'b1' } }, roomsById: {} }
  const app = mountApp(loadTabs, { ui, roster })
  let tree = app.render()
  await flush()
  tree = app.render()
  await flush()
  tree = app.render()
  assert.ok(calls.length >= 2, `expected a retry after the failed load, calls=${calls.length}`)
  const workspace = app.workspaceOf(tree)
  assert.equal(workspace.tabs[0].label, 'REAL:terminal')
})

test('pending tabs derive preview and plugin labels for a subject-less Classic panel', async () => {
  const never = () => new Promise(() => {})
  const ui = { details: null, view: 'workspace', rightPanel: { tab: 'plugin:notes', tabs: ['preview:1', 'plugin:notes'], previews: { 'preview:1': { path: 'a/b/notes.md' } } } }
  const slotEntries = [{ id: 'notes', meta: { label: 'Notes' } }]
  const app = mountApp(never, { ui, slotEntries })
  const tree = app.render()
  const workspace = app.workspaceOf(tree)
  assert.deepEqual(workspace.tabs.map(tab => tab.id), ['preview:1', 'plugin:notes'])
  assert.equal(workspace.tabs[0].label, 'notes.md')
  assert.equal(workspace.tabs[1].label, 'Notes')
  assert.equal(workspace.active, 'plugin:notes')
})

test('P2-21: after 3 chunk failures with rightPluginEntries keeping needsRightPanelTabs true, toggling panel or switching tab retries with fresh cache-busted attempts', async () => {
  const calls = []
  let failUntil = 3
  const mod = {
    buildWorkspaceTabs: panel => (panel?.tab ? [{ id: panel.tab, label: `REAL:${panel.tab}`, closable: true }] : []),
    buildWorkspacePluginMenuItems: entries => entries.map(e => ({ id: `plugin:${e.id}`, label: e.meta.label })),
  }
  const loadTabs = (attempt) => {
    calls.push(attempt)
    if (calls.length <= failUntil) return Promise.reject(new Error(`chunk 404 #${attempt}`))
    return Promise.resolve(mod)
  }
  const ui = { details: null, view: 'details', rightPanel: null }
  const roster = { ready: true, readOnly: false, browser: false, bots: [{ id: 'b1', sessionId: 'b1' }], rooms: [], agents: [], byId: { b1: { id: 'b1', sessionId: 'b1' } }, roomsById: {} }
  const slotEntries = [{ id: 'notes', meta: { label: 'Notes' } }]
  const app = mountApp(loadTabs, { ui, roster, slotEntries })

  // Wave 1: 3 initial failures exhaust automatic retries cleanly without looping forever.
  for (let i = 0; i < 6; i += 1) {
    app.render()
    await flush()
  }
  assert.deepEqual(calls, [0, 1, 2], 'initial wave must attempt 0, 1, 2 then stop automatically')
  assert.deepEqual([...app.workspaceOf(app.render()).menuItems], [], 'plugin menu stays empty while chunk failed')

  // Opening the right panel (details: null -> 'b1') triggers a fresh retry wave with attempt=3 (> 2).
  ui.details = 'b1'
  let tree = app.render()
  await flush()
  tree = app.render()
  assert.deepEqual(calls, [0, 1, 2, 3], 'opening right panel must trigger a cache-busted retry at attempt=3')
  const workspace = app.workspaceOf(tree)
  assert.deepEqual(
    [...workspace.menuItems.map(item => ({ id: item.id, label: item.label }))],
    [{ id: 'plugin:notes', label: 'Notes' }],
    'resolved chunk populates right-panel plugin menu',
  )

  // Second scenario: panel already open, 2 failed waves (0..2 then 3..5), switching rightPanel.tab retries at 6.
  const calls2 = []
  const loadTabs2 = (attempt) => {
    calls2.push(attempt)
    if (attempt < 6) return Promise.reject(new Error(`chunk 404 #${attempt}`))
    return Promise.resolve(mod)
  }
  const ui2 = { details: 'b1', view: 'workspace', rightPanel: { tab: 'files', tabs: ['files', 'terminal'] } }
  const app2 = mountApp(loadTabs2, { ui: ui2, roster, slotEntries })
  for (let i = 0; i < 6; i += 1) {
    app2.render()
    await flush()
  }
  assert.deepEqual(calls2, [0, 1, 2])

  // Switch tab -> Wave 2 tries 3, 4, 5 and stops cleanly.
  ui2.rightPanel = { tab: 'terminal', tabs: ['files', 'terminal'] }
  for (let i = 0; i < 6; i += 1) {
    app2.render()
    await flush()
  }
  assert.deepEqual(calls2, [0, 1, 2, 3, 4, 5], 'tab switch triggers one bounded retry wave (3, 4, 5)')

  // Switch tab back -> Wave 3 tries attempt 6 and recovers.
  ui2.rightPanel = { tab: 'files', tabs: ['files', 'terminal'] }
  let tree2 = app2.render()
  await flush()
  tree2 = app2.render()
  assert.deepEqual(calls2, [0, 1, 2, 3, 4, 5, 6])
  assert.equal(app2.workspaceOf(tree2).tabs[0].label, 'REAL:files')
})

test('PR #4710 review: opening the right panel while Wave 1 is still in flight queues one bounded retry wave instead of swallowing the trigger', async () => {
  const calls = []
  const pending = []
  const mod = {
    buildWorkspaceTabs: panel => (panel?.tab ? [{ id: panel.tab, label: `REAL:${panel.tab}`, closable: true }] : []),
    buildWorkspacePluginMenuItems: entries => entries.map(e => ({ id: `plugin:${e.id}`, label: e.meta.label })),
  }
  const loadTabs = (attempt) => {
    calls.push(attempt)
    if (attempt === 0) {
      return new Promise((_, reject) => { pending.push(() => reject(new Error('slow chunk fail #0'))) })
    }
    if (attempt < 3) return Promise.reject(new Error(`chunk 404 #${attempt}`))
    return Promise.resolve(mod)
  }
  const ui = { details: null, view: 'details', rightPanel: null }
  const roster = { ready: true, readOnly: false, browser: false, bots: [{ id: 'b1', sessionId: 'b1' }], rooms: [], agents: [], byId: { b1: { id: 'b1', sessionId: 'b1' } }, roomsById: {} }
  const slotEntries = [{ id: 'notes', meta: { label: 'Notes' } }]
  const app = mountApp(loadTabs, { ui, roster, slotEntries })

  // Wave 1 starts attempt 0 in background while panel is still closed.
  app.render()
  assert.deepEqual(calls, [0])

  // User opens the right panel WHILE attempt 0 is still in flight (not yet exhausted).
  ui.details = 'b1'
  app.render()
  assert.deepEqual(calls, [0], 'must not spawn concurrent overlapping import while attempt 0 is in flight')

  // Wave 1 fails through attempts 0 -> 1 -> 2, then automatically runs the queued Wave 2 at attempt 3.
  pending.shift()()
  for (let i = 0; i < 6; i += 1) {
    await flush()
    app.render()
  }
  assert.deepEqual(calls, [0, 1, 2, 3], 'queued open trigger must run a fresh wave at attempt=3 once Wave 1 exhausts')
  const workspace = app.workspaceOf(app.render())
  assert.deepEqual(
    Array.from(workspace.menuItems, item => ({ id: item.id, label: item.label })),
    [{ id: 'plugin:notes', label: 'Notes' }],
  )

  // Verify boundedness: if Wave 2 also fails completely, it stops cleanly at attempt 5 (no loop).
  const uiBounded = { details: null, view: 'details', rightPanel: null }
  const callsBounded = []
  const pendingBounded = []
  const appBounded = mountApp((attempt) => {
    callsBounded.push(attempt)
    if (attempt === 0) return new Promise((_, reject) => { pendingBounded.push(() => reject(new Error('fail #0'))) })
    return Promise.reject(new Error(`fail #${attempt}`))
  }, { ui: uiBounded, roster, slotEntries })
  appBounded.render()
  uiBounded.details = 'b1'
  appBounded.render()
  pendingBounded.shift()()
  for (let i = 0; i < 10; i += 1) {
    await flush()
    appBounded.render()
  }
  assert.deepEqual(callsBounded, [0, 1, 2, 3, 4, 5], 'queued Wave 2 must stop cleanly after attempts 3, 4, 5')

  // Verify a first-time open (prev.needs: false -> true) runs only 0, 1, 2 without doubling.
  const uiFirstOpen = { details: null, view: 'details', rightPanel: null }
  const callsFirstOpen = []
  const appFirstOpen = mountApp((attempt) => {
    callsFirstOpen.push(attempt)
    return Promise.reject(new Error(`fail #${attempt}`))
  }, { ui: uiFirstOpen, roster, slotEntries: [] })
  appFirstOpen.render()
  assert.deepEqual(callsFirstOpen, [])
  uiFirstOpen.details = 'b1'
  uiFirstOpen.rightPanel = { tab: 'files', tabs: ['files'] }
  for (let i = 0; i < 8; i += 1) {
    appFirstOpen.render()
    await flush()
  }
  assert.deepEqual(callsFirstOpen, [0, 1, 2], 'initial first-time open must run a single 3-attempt wave (0, 1, 2)')

  // Background plugin registration while Wave 1 is in flight must NOT queue an extra wave,
  // whereas new plugins registering AFTER Wave 1 exhausted DO start a fresh wave.
  const uiBg = { details: null, view: 'details', rightPanel: null }
  const callsBg = []
  const pendingBg = []
  const bgSlots = [{ id: 'p1', meta: { label: 'P1' } }]
  const appBg = mountApp((attempt) => {
    callsBg.push(attempt)
    if (attempt === 0) return new Promise((_, reject) => { pendingBg.push(() => reject(new Error('fail #0'))) })
    return Promise.reject(new Error(`fail #${attempt}`))
  }, { ui: uiBg, roster, slotEntries: bgSlots })
  appBg.render()
  assert.deepEqual(callsBg, [0])
  // Second plugin registers in background while attempt 0 is still in flight -> must NOT set retryQueued!
  bgSlots.push({ id: 'p2', meta: { label: 'P2' } })
  appBg.render()
  pendingBg.shift()()
  for (let i = 0; i < 8; i += 1) {
    await flush()
    appBg.render()
  }
  assert.deepEqual(callsBg, [0, 1, 2], 'mid-flight background plugin registration must not double retry attempts')
  // Third plugin registers AFTER Wave 1 exhausted -> triggers one fresh bounded wave (3, 4, 5).
  bgSlots.push({ id: 'p3', meta: { label: 'P3' } })
  for (let i = 0; i < 8; i += 1) {
    appBg.render()
    await flush()
  }
  assert.deepEqual(callsBg, [0, 1, 2, 3, 4, 5], 'post-exhaustion plugin registration starts one fresh bounded wave')

  // Closing the right panel (even while tabs remain open) cancels a queued mid-flight retry wave.
  const uiClose = { details: null, view: 'workspace', rightPanel: { tab: 'files', tabs: ['files'] } }
  const callsClose = []
  const pendingClose = []
  const appClose = mountApp((attempt) => {
    callsClose.push(attempt)
    if (attempt === 0) return new Promise((_, reject) => { pendingClose.push(() => reject(new Error('fail #0'))) })
    return Promise.reject(new Error(`fail #${attempt}`))
  }, { ui: uiClose, roster, slotEntries: [{ id: 'p1', meta: { label: 'P1' } }] })
  appClose.render()
  assert.deepEqual(callsClose, [0])
  // Open panel mid-flight (queues retryQueued=true), then close panel before Wave 1 settles -> cancels queued wave.
  uiClose.details = 'b1'
  appClose.render()
  uiClose.details = null
  appClose.render()
  pendingClose.shift()()
  for (let i = 0; i < 8; i += 1) {
    await flush()
    appClose.render()
  }
  assert.deepEqual(callsClose, [0, 1, 2], 'closing panel cancels queued retry wave even when tabs remain open')

  // Closing an inactive tab (tabsCount decreases while active tab stays unchanged) must NOT launch a fresh retry wave,
  // whereas adding a new tab (tabsCount increases) DOES.
  const uiTabClose = { details: 'b1', view: 'workspace', rightPanel: { tab: 'files', tabs: ['files', 'terminal'] } }
  const callsTabClose = []
  const appTabClose = mountApp((attempt) => {
    callsTabClose.push(attempt)
    return Promise.reject(new Error(`fail #${attempt}`))
  }, { ui: uiTabClose, roster, slotEntries: [] })
  for (let i = 0; i < 6; i += 1) {
    appTabClose.render()
    await flush()
  }
  assert.deepEqual(callsTabClose, [0, 1, 2])
  // Close inactive tab ('terminal') -> tabsCount 2 -> 1 -> must NOT retry.
  uiTabClose.rightPanel = { tab: 'files', tabs: ['files'] }
  for (let i = 0; i < 6; i += 1) {
    appTabClose.render()
    await flush()
  }
  assert.deepEqual(callsTabClose, [0, 1, 2], 'closing an inactive tab must not launch a fresh retry wave')
  // Open a new tab -> tabsCount 1 -> 2 -> launches Wave 2 (3, 4, 5).
  uiTabClose.rightPanel = { tab: 'files', tabs: ['files', 'terminal'] }
  for (let i = 0; i < 6; i += 1) {
    appTabClose.render()
    await flush()
  }
  assert.deepEqual(callsTabClose, [0, 1, 2, 3, 4, 5], 'adding a new tab launches one fresh bounded retry wave')

  // Unregistering a plugin (pluginCount decreases 2 -> 1) after Wave 1 exhausted must NOT launch a fresh retry wave.
  const uiUnreg = { details: null, view: 'details', rightPanel: null }
  const callsUnreg = []
  const unregSlots = [{ id: 'p1', meta: { label: 'P1' } }, { id: 'p2', meta: { label: 'P2' } }]
  const appUnreg = mountApp((attempt) => {
    callsUnreg.push(attempt)
    return Promise.reject(new Error(`fail #${attempt}`))
  }, { ui: uiUnreg, roster, slotEntries: unregSlots })
  for (let i = 0; i < 6; i += 1) {
    appUnreg.render()
    await flush()
  }
  assert.deepEqual(callsUnreg, [0, 1, 2])
  unregSlots.pop()
  for (let i = 0; i < 6; i += 1) {
    appUnreg.render()
    await flush()
  }
  assert.deepEqual(callsUnreg, [0, 1, 2], 'unregistering a plugin must not launch a fresh retry wave')

  // Closing the panel in the same render as a plugin/tab update must still cancel retryQueued.
  const uiCloseRace = { details: null, view: 'workspace', rightPanel: { tab: 'files', tabs: ['files'] } }
  const callsCloseRace = []
  const pendingCloseRace = []
  const raceSlots = [{ id: 'p1', meta: { label: 'P1' } }]
  const appCloseRace = mountApp((attempt) => {
    callsCloseRace.push(attempt)
    if (attempt === 0) return new Promise((_, reject) => { pendingCloseRace.push(() => reject(new Error('fail #0'))) })
    return Promise.reject(new Error(`fail #${attempt}`))
  }, { ui: uiCloseRace, roster, slotEntries: raceSlots })
  appCloseRace.render()
  uiCloseRace.details = 'b1'
  appCloseRace.render()
  // Close panel AND register a plugin in the same commit -> closedPanel must still cancel retryQueued.
  uiCloseRace.details = null
  raceSlots.push({ id: 'p2', meta: { label: 'P2' } })
  appCloseRace.render()
  pendingCloseRace.shift()()
  for (let i = 0; i < 8; i += 1) {
    await flush()
    appCloseRace.render()
  }
  assert.deepEqual(callsCloseRace, [0, 1, 2], 'closing panel cancels retryQueued even if pluginsChanged in the same render')

  // While panel is CLOSED (needsRightPanelTabs kept true only by rightPluginEntries),
  // background rightPanel.tab / tabs / refreshNonce updates must NOT launch a fresh retry wave.
  const uiClosedBg = { details: null, view: 'workspace', rightPanel: { tab: 'files', tabs: ['files'] }, rightPanelRefreshNonce: 0 }
  const callsClosedBg = []
  const appClosedBg = mountApp((attempt) => {
    callsClosedBg.push(attempt)
    return Promise.reject(new Error(`fail #${attempt}`))
  }, { ui: uiClosedBg, roster, slotEntries: [{ id: 'p1', meta: { label: 'P1' } }] })
  for (let i = 0; i < 6; i += 1) {
    appClosedBg.render()
    await flush()
  }
  assert.deepEqual(callsClosedBg, [0, 1, 2])
  uiClosedBg.rightPanel = { tab: 'terminal', tabs: ['files', 'terminal'] }
  uiClosedBg.rightPanelRefreshNonce = 1
  for (let i = 0; i < 6; i += 1) {
    appClosedBg.render()
    await flush()
  }
  assert.deepEqual(callsClosedBg, [0, 1, 2], 'tab/tabs/refresh mutations while panelOpen=false must not restart retry wave')
  // Opening the panel DOES launch one fresh wave (3, 4, 5).
  uiClosedBg.details = 'b1'
  for (let i = 0; i < 6; i += 1) {
    appClosedBg.render()
    await flush()
  }
  assert.deepEqual(callsClosedBg, [0, 1, 2, 3, 4, 5], 'opening panel after closed-state updates starts a fresh wave')

  // Closing the panel mid-final-attempt (attempt === limit === 2, no rightPluginEntries so needs flips false)
  // and reopening must advance directly to attempt=3 (never reusing the detached/failed ?retry=2 URL).
  const uiMidFinal = { details: 'b1', view: 'workspace', rightPanel: { tab: 'files', tabs: ['files'] } }
  const callsMidFinal = []
  let rejectAttempt2 = null
  const appMidFinal = mountApp((attempt) => {
    callsMidFinal.push(attempt)
    if (attempt < 2) return Promise.reject(new Error(`fail #${attempt}`))
    if (attempt === 2) return new Promise((_, reject) => { rejectAttempt2 = () => reject(new Error('fail #2 after close')) })
    return Promise.resolve(mod)
  }, { ui: uiMidFinal, roster, slotEntries: [] })
  for (let i = 0; i < 6; i += 1) {
    appMidFinal.render()
    await flush()
  }
  assert.deepEqual(callsMidFinal, [0, 1, 2], 'wave reaches final attempt=2 in flight')
  // Close panel (needsRightPanelTabs -> false) while attempt=2 is still pending.
  uiMidFinal.details = null
  uiMidFinal.rightPanel = null
  appMidFinal.render()
  // Detached attempt=2 fails after panel closed.
  rejectAttempt2()
  await flush()
  // Reopen panel -> must immediately request fresh attempt=3 (NOT reuse attempt=2!) and recover.
  uiMidFinal.details = 'b1'
  uiMidFinal.rightPanel = { tab: 'files', tabs: ['files'] }
  let treeMidFinal = appMidFinal.render()
  await flush()
  treeMidFinal = appMidFinal.render()
  assert.deepEqual(callsMidFinal, [0, 1, 2, 3], 'reopening after closing mid-final-attempt must advance to fresh attempt=3 without reusing attempt=2')
  assert.equal(appMidFinal.workspaceOf(treeMidFinal).tabs[0].label, 'REAL:files')
})
