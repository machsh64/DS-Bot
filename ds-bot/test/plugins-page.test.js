import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function loadBundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: join(repoRoot, 'ds-bot') },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

const bundleCode = await loadBundle("export { PluginsPage } from './src/client/plugins-page.js'")

function mountPluginsPage({ view = SAMPLE_VIEW, roster = DEFAULT_ROSTER, actions: extraActions = {}, only = null, initialFilter = null, ownWindow, viewCache, windowPlugins = null, openEnginePlugins = null } = {}) {
  const states = new Map()
  const effects = new Map()
  const memos = new Map()
  let path = ''
  let idx = 0

  const slot = () => `${path}#${idx++}`
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity),
      }
    },
    useState(init) {
      const k = slot()
      if (!states.has(k)) states.set(k, typeof init === 'function' ? init() : init)
      return [states.get(k), next => states.set(k, typeof next === 'function' ? next(states.get(k)) : next)]
    },
    useEffect(fn, deps) {
      const k = slot()
      const prev = effects.get(k)
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.()
        const cleanup = fn()
        effects.set(k, { deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
      }
    },
    useCallback(fn, deps) {
      const k = slot()
      const prev = memos.get(k)
      if (prev && sameDeps(prev.deps, deps)) return prev.value
      memos.set(k, { deps, value: fn })
      return fn
    },
    useMemo(fn, deps) {
      const k = slot()
      const prev = memos.get(k)
      if (prev && sameDeps(prev.deps, deps)) return prev.value
      const value = fn()
      memos.set(k, { deps, value })
      return value
    },
    useRef(init) {
      const k = slot()
      if (!states.has(k)) states.set(k, { current: init })
      return states.get(k)
    },
    useLayoutEffect(fn, deps) { return React.useEffect(fn, deps) },
  }

  function render(node, prefix = 'r') {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, i) => render(child, `${prefix}.${i}`))
    if (typeof node.type === 'function') {
      const prevPath = path
      const prevIdx = idx
      path = prefix
      idx = 0
      const out = node.type({ ...node.props, children: node.children })
      path = prevPath
      idx = prevIdx
      return render(out, `${prefix}>`)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => render(child, `${prefix}.${child?.props?.key ?? i}`)).filter(c => c !== null) }
  }

  const copied = []
  const primitives = {
    writeClipboard: async (text) => { copied.push(text); return true },
  }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', bundleCode)(mod, mod.exports, (id) => {
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    return React
  })
  const { PluginsPage } = mod.exports

  const calls = []
  const actions = {
    pluginsList: () => Promise.resolve(view),
    pluginsCatalogRefresh: () => Promise.resolve(view),
    pluginsSlotSet: (s, id) => {
      calls.push(['slot', s, id])
      return Promise.resolve({
        ...view,
        slots: { browser: { ...view.slots.browser, active: id } },
        plugins: view.plugins.map(p => (p.slot === s ? { ...p, active: p.id === id, enabled: p.id === id } : p)),
      })
    },
    pluginsInstall: body => { calls.push(['install', body]); return Promise.resolve({ view }) },
    pluginsToggle: (id, enabled) => {
      calls.push(['toggle', id, enabled])
      const target = view.plugins.find(p => p.id === id)
      if (target?.slot === 'browser') {
        const nextActive = enabled ? id : 'builtin:readonly'
        return Promise.resolve({
          ...view,
          slots: { browser: { ...view.slots.browser, active: nextActive, desired: nextActive } },
          plugins: view.plugins.map(p => (p.slot === 'browser' ? { ...p, active: p.id === nextActive, enabled: p.id === nextActive, desired: p.id === nextActive } : p)),
        })
      }
      return Promise.resolve(view)
    },
    pluginsBotToggle: (id, botId, enabled) => { calls.push(['bot', id, botId, enabled]); return Promise.resolve(view) },
    pluginsUpdate: id => { calls.push(['update', id]); return Promise.resolve({ view }) },
    pluginsRemove: id => { calls.push(['remove', id]); return Promise.resolve(view) },
    pluginsCustomSave: body => { calls.push(['custom', body]); return Promise.resolve({ view }) },
    pluginsSourceSave: body => { calls.push(['source', body]); return Promise.resolve(view) },
    pluginsSourceRemove: id => { calls.push(['source-remove', id]); return Promise.resolve(view) },
    pluginsRetry: () => { calls.push(['retry']); return Promise.resolve(view) },
    pluginsConsent: id => { calls.push(['consent', id]); return Promise.resolve(view) },
    notice: msg => { calls.push(['notice', msg]) },
    ...extraActions,
  }
  const Section = ({ title, children }) => React.createElement('section', null, React.createElement('h3', null, title), ...(children ?? []))
  const Row = ({ label, hint, children }) => React.createElement('div', null, React.createElement('span', null, label), hint ? React.createElement('span', null, hint) : null, ...(children ?? []))

  const draw = () => render(React.createElement(PluginsPage, { roster, actions, Section, Row, only, initialFilter, viewCache, windowPlugins, openEnginePlugins, ...(ownWindow === undefined ? {} : { ownWindow }) }))
  const unmount = () => {
    for (const effect of effects.values()) effect.cleanup?.()
  }
  return { draw, unmount, calls, copied }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

const flush = () => new Promise(r => setTimeout(r, 0))

test('Plugins displays its previous list immediately on return while refreshing it (#2618)', async () => {
  const viewCache = { current: null }
  const first = mountPluginsPage({ viewCache })
  first.draw()
  await flush()
  const expected = textOf(first.draw())
  assert.match(expected, /Browser control/)
  first.unmount()

  let requests = 0
  const second = mountPluginsPage({
    viewCache,
    actions: { pluginsList: () => { requests++; return new Promise(() => {}) } },
  })
  try {
    assert.equal(textOf(second.draw()), expected)
    assert.equal(requests, 1)
  } finally { second.unmount() }
})

const DEFAULT_ROSTER = { bots: [{ id: 'chief', name: 'Chief' }, { id: 'writer', name: 'Writer' }] }

const SAMPLE_VIEW = {
  managerAvailable: true,
  officialRegistryUrl: 'https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json',
  catalog: { fetchedAt: 1700000000000, offline: false, errors: [] },
  sources: [{ id: 'src-1', name: 'Team Registry', url: 'https://team.example.com/registry.json' }],
  slots: {
    browser: { active: 'builtin:readonly', desired: 'builtin:readonly', status: 'ready', error: null, restartReason: null },
  },
  plugins: [
    {
      id: 'builtin:readonly', name: 'Read-only Browser', description: 'Read open page',
      category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: true, active: true,
      status: 'ready', builtin: true, removable: false, supportsPerBot: false, toolPrefixes: ['read_browser'],
    },
    {
      id: 'builtin:bot-browser', name: 'Bot Browser', description: 'Built-in browser control',
      category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: false, active: false,
      status: 'inactive', builtin: true, removable: false, supportsPerBot: false, toolPrefixes: ['browser_open'],
    },
    {
      id: 'dsh:dsh-ego-browser', name: 'Ego Lite Browser', description: 'Ego browser plugin',
      category: 'browser', slot: 'browser', kind: 'dsh', installed: false, enabled: false, active: false,
      status: 'unavailable', builtin: false, verified: true, removable: false, supportsPerBot: false,
      packageName: 'dsh-ego-browser', installSpec: 'dsh-ego-browser', toolPrefixes: ['ego_'],
      homepage: 'https://example.com/ego', repository: 'https://github.com/example/ego',
    },
    {
      id: 'mcp:notes', name: 'Notes MCP', description: 'Team notes',
      category: 'tools', slot: null, kind: 'mcp', installed: true, enabled: true, active: true,
      status: 'ready', builtin: false, custom: true, removable: true, supportsPerBot: true,
      offFor: [], toolPrefixes: ['mcp__dsbp-notes__'],
      homepage: 'javascript:alert(1)',
    },
  ],
}

test('PluginsPage renders borderless tiles with switch knobs, switches browser slot, opens detail subview, toggles per-Bot, and sanitizes links', async () => {
  const { draw, calls } = mountPluginsPage()
  draw()
  await flush()
  let tree = draw()

  assert.match(textOf(tree), /Browser control/)
  assert.match(textOf(tree), /Bot Browser/)
  assert.match(textOf(tree), /Ego Lite Browser/)
  assert.match(textOf(tree), /Notes MCP/)
  // Read-only Browser is an internal fallback, not a competing tile in Browser control.
  assert.equal(findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('Read-only Browser')).length, 0)

  // Browser Control Stage renders the active/primary browser once without duplicating it in the grid below.
  const stage = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.ok(stage)
  assert.equal(stage.props['data-tone'], 'off')
  assert.match(textOf(stage), /Off/)
  assert.equal(findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('Bot Browser')).length, 0, 'Bot Browser must not duplicate below BrowserStage')

  // General plugin switch renders real `.bt-switch-knob`.
  const generalSwitch = findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Notes MCP')[0]
  assert.ok(generalSwitch)
  assert.ok(findAll(generalSwitch, n => n.type === 'span' && n.props?.className === 'bt-switch-knob').length === 1)

  // Toggle BrowserStage Switch for Bot Browser → enables Bot Browser and plays activation sweep.
  const stageSwitch = findAll(stage, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Bot Browser')[0]
  assert.ok(stageSwitch)
  stageSwitch.props.onClick()
  await flush()
  assert.deepEqual(calls[0], ['toggle', 'builtin:bot-browser', true])

  // First draw updates props/effect (`setFresh(true)`); next draw reflects `data-fresh`.
  tree = draw()
  tree = draw()
  const stageAfter = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.ok(stageAfter)
  assert.match(textOf(stageAfter), /In use/)
  assert.equal(stageAfter.props['data-tone'], 'ready')
  assert.equal(stageAfter.props['data-fresh'], '')
  assert.equal(findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('Bot Browser')).length, 0, 'Bot Browser stays deduplicated while active in BrowserStage')

  // Open Notes MCP detail subview → unsafe `javascript:` homepage is NOT rendered; per-Bot switches include `.bt-switch-knob`.
  const notesBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-main' && textOf(n).includes('Notes MCP'))[0]
  assert.ok(notesBtn)
  notesBtn.props.onClick()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'a').length, 0)
  const writerSwitch = findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && String(n.props['aria-label']).includes('Writer'))[0]
  assert.ok(writerSwitch)
  assert.ok(findAll(writerSwitch, n => n.type === 'span' && n.props?.className === 'bt-switch-knob').length === 1)
  writerSwitch.props.onClick()
  await flush()
  assert.deepEqual(calls[1], ['bot', 'mcp:notes', 'writer', false])

  // Two-step remove confirmation executes removal.
  tree = draw()
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
  tree = draw()
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Confirm remove')[0].props.onClick()
  await flush()
  assert.deepEqual(calls[2], ['remove', 'mcp:notes'])

  // Back on main catalog, open Ego Lite Browser detail subview → safe `https:` links rendered with `noopener noreferrer`.
  tree = draw()
  const egoBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-main' && textOf(n).includes('Ego Lite Browser'))[0]
  egoBtn.props.onClick()
  tree = draw()
  const links = findAll(tree, n => n.type === 'a')
  assert.equal(links.length, 2)
  assert.equal(links[0].props.href, 'https://example.com/ego')
  assert.equal(links[0].props.rel, 'noopener noreferrer')
  assert.equal(links[1].props.href, 'https://github.com/example/ego')
})

test('PluginsPage handles pendingBuilds approval flow and retries with approvedBuilds', async () => {
  let attempt = 0
  const { draw, calls } = mountPluginsPage({
    actions: {
      pluginsInstall(body) {
        calls.push(['install', body])
        attempt += 1
        if (attempt === 1) {
          return Promise.reject(Object.assign(new Error('Build scripts blocked'), {
            code: 'bot/refused',
            details: { pendingBuilds: ['esbuild', 'better-sqlite3'] },
          }))
        }
        return Promise.resolve({ view: SAMPLE_VIEW })
      },
    },
  })
  draw()
  await flush()
  let tree = draw()
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Install')[0].props.onClick()
  await flush()
  tree = draw()

  assert.match(textOf(tree), /esbuild, better-sqlite3/)
  const approveBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Approve & install')[0]
  assert.ok(approveBtn)
  approveBtn.props.onClick()
  await flush()
  assert.deepEqual(calls[1], ['install', {
    id: 'dsh:dsh-ego-browser',
    spec: 'dsh-ego-browser',
    approvedBuilds: ['esbuild', 'better-sqlite3'],
  }])
})

test('PluginsPage preserves AddCustomSection form on error and handles !managerAvailable DSH copy + save', async () => {
  const noMgrView = {
    ...SAMPLE_VIEW,
    managerAvailable: false,
    plugins: [
      ...SAMPLE_VIEW.plugins.slice(0, 2),
      {
        ...SAMPLE_VIEW.plugins[2],
        installSpec: 'dsh-ego-browser',
      },
      {
        id: 'dsh:evil', name: 'Unsafe Spec Plugin', description: 'Bad spec',
        category: 'tools', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, removable: false, supportsPerBot: false,
        packageName: 'evil', installSpec: 'pkg & calc.exe', toolPrefixes: [],
      },
    ],
  }
  let failSave = true
  const { draw, calls, copied } = mountPluginsPage({
    view: noMgrView,
    actions: {
      pluginsCustomSave(body) {
        calls.push(['custom', body])
        if (failSave) return Promise.reject(new Error('Invalid plugin spec'))
        return Promise.resolve({ view: noMgrView })
      },
    },
  })
  draw()
  await flush()
  let tree = draw()

  // Main view with !managerAvailable copies safe specs and hides Copy for unsafe cmd/shell metacharacter specs.
  const copyBtns = findAll(tree, n => n.type === 'button' && textOf(n).includes('Copy install command'))
  assert.equal(copyBtns.length, 1)
  copyBtns[0].props.onClick()
  await flush()
  assert.equal(copied[0], 'dsh plugin add dsh-ego-browser')

  // Custom plugin subview: failed save shows error and preserves input value instead of clearing.
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Custom')[0].props.onClick()
  tree = draw()
  const pkgInput = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0]
  pkgInput.props.onChange({ target: { value: 'my-dsh-plugin' } })
  tree = draw()
  const form = findAll(tree, n => n.type === 'form' && n.props.className === 'bt-plg-form')[0]
  await form.props.onSubmit({ preventDefault() {} })
  await flush()
  tree = draw()
  assert.match(textOf(tree), /Invalid plugin spec/)
  const keptInput = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0]
  assert.equal(keptInput.props.value, 'my-dsh-plugin')

  // Succeeding when !managerAvailable saves custom DSH entry even when optional Name/Slot/Prefixes are empty.
  failSave = false
  const form2 = findAll(tree, n => n.type === 'form' && n.props.className === 'bt-plg-form')[0]
  await form2.props.onSubmit({ preventDefault() {} })
  await flush()
  assert.equal(calls.filter(c => c[0] === 'custom').length, 2)
  assert.equal(calls.filter(c => c[0] === 'install').length, 0)
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0].props.value, '')
})

test('PluginsPage enforces readOnly mode, displays restart/unavailable/catalog-error banners, and filters by initialFilter', async () => {
  const bannerView = {
    ...SAMPLE_VIEW,
    catalog: { fetchedAt: 1, offline: false, errors: [{ sourceId: 'team', message: 'HTTP 502' }] },
    slots: {
      browser: { active: 'builtin:readonly', desired: 'dsh:gone', status: 'unavailable', error: 'Plugin removed', restartReason: null },
    },
    plugins: SAMPLE_VIEW.plugins.map(p => (p.id === 'mcp:notes' ? { ...p, status: 'restart-required' } : p)),
  }
  const { draw } = mountPluginsPage({
    view: bannerView,
    roster: { ...DEFAULT_ROSTER, readOnly: 'Open in another dsh window.', plugins: { pendingRestart: true } },
    initialFilter: 'browser',
  })
  draw()
  await flush()
  const tree = draw()
  const text = textOf(tree)

  assert.match(text, /Open in another dsh window/)
  assert.match(text, /Plugin removed/)
  assert.match(text, /Restart DS Bot to finish applying plugin changes/)
  assert.match(text, /team: HTTP 502/)
  assert.doesNotMatch(text, /Notes MCP/)
  const stageSwitch = findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Bot Browser')[0]
  assert.equal(stageSwitch.props.disabled, true)
  const installBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Install')[0]
  assert.equal(installBtn.props.disabled, true)
})

test('PluginsPage clears busyId when exec falls back to load(false) without wedging controls', async () => {
  const { draw } = mountPluginsPage({
    actions: {
      pluginsToggle: () => Promise.resolve({}),
    },
  })
  draw()
  await flush()
  let tree = draw()
  const stageSwitch = findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Bot Browser')[0]
  stageSwitch.props.onClick()
  await flush()
  await flush()
  tree = draw()
  const stageSwitchAfter = findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Bot Browser')[0]
  assert.equal(stageSwitchAfter.props.disabled, false)
})

test('PluginsPage shows clean single Bot Browser stage with Switch when no third-party browser plugin exists, and reloads on live roster change', async () => {
  const singleView = {
    managerAvailable: true,
    slots: {
      browser: { active: 'builtin:bot-browser', desired: 'builtin:bot-browser', status: 'ready', error: null, restartReason: null },
    },
    catalog: { fetchedAt: Date.now(), offline: false, errors: [] },
    sources: [],
    plugins: [
      {
        id: 'builtin:bot-browser', name: 'Bot Browser', description: 'Built-in browser',
        category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: true, active: true, desired: true,
        status: 'ready', builtin: true, supportsPerBot: false, offFor: [], toolPrefixes: ['browser_open'],
      },
      {
        id: 'builtin:readonly', name: 'Read-only Browser', description: 'Read open page',
        category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: false, active: false, desired: false,
        status: 'inactive', builtin: true, supportsPerBot: false, offFor: [], toolPrefixes: ['read_browser'],
      },
    ],
  }
  let listCalls = 0
  const currentRoster = { ...DEFAULT_ROSTER, plugins: { slots: { browser: { active: 'builtin:bot-browser' } } } }
  const { draw, calls } = mountPluginsPage({
    view: singleView,
    roster: currentRoster,
    actions: {
      pluginsList: () => { listCalls += 1; return Promise.resolve(singleView) },
    },
  })
  draw()
  await flush()
  const tree = draw()
  // Only the single Bot Browser stage card is rendered — no redundant tile grid or Read-only tile.
  const stage = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.ok(stage)
  assert.equal(stage.props['data-tone'], 'ready')
  assert.match(textOf(stage), /Bot Browser/)
  assert.equal(findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile').length, 0)
  assert.match(textOf(tree), /1 installed/)

  // Direct Switch on the stage card toggles Bot Browser off (to internal read-only fallback).
  const botSwitch = findAll(stage, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Bot Browser')[0]
  assert.ok(botSwitch)
  botSwitch.props.onClick()
  await flush()
  assert.deepEqual(calls[0], ['toggle', 'builtin:bot-browser', false])
  assert.equal(listCalls, 1)

  currentRoster.plugins = { slots: { browser: { active: 'builtin:readonly' } } }
  draw()
  await flush()
  assert.equal(listCalls, 2)

  // When Bot Browser is unavailable (desired=true, active=false), the Switch still reflects
  // desired=true so clicking it cleanly turns Bot Browser OFF (to internal read-only) instead
  // of becoming a dead no-op switch.
  const unavailableView = {
    ...singleView,
    slots: {
      browser: { active: 'builtin:readonly', desired: 'builtin:bot-browser', status: 'unavailable', error: 'No Chromium found', restartReason: null },
    },
    plugins: singleView.plugins.map(p => (p.id === 'builtin:bot-browser'
      ? { ...p, active: false, enabled: false, desired: true, status: 'unavailable', error: 'No Chromium found' }
      : p)),
  }
  const unavail = mountPluginsPage({ view: unavailableView })
  unavail.draw()
  await flush()
  const unavailTree = unavail.draw()
  const unavailStage = findAll(unavailTree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.equal(unavailStage.props['data-tone'], 'error')
  const unavailSwitch = findAll(unavailStage, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Bot Browser')[0]
  assert.equal(unavailSwitch.props['aria-checked'], true)
  unavailSwitch.props.onClick()
  await flush()
  assert.deepEqual(unavail.calls[0], ['toggle', 'builtin:bot-browser', false])

  // When a saved provider is missing from the plugin list (desired='provider:gone', active='builtin:readonly'),
  // the stage falls back to displaying Bot Browser with desired=false so clicking the Switch enables Bot Browser.
  const missingProviderView = {
    ...singleView,
    slots: {
      browser: { active: 'builtin:readonly', desired: 'provider:gone', status: 'unavailable', error: 'Missing provider', restartReason: null },
    },
    plugins: singleView.plugins.map(p => (p.id === 'builtin:bot-browser'
      ? { ...p, active: false, enabled: false, desired: false, status: 'inactive' }
      : p)),
  }
  const missing = mountPluginsPage({ view: missingProviderView })
  missing.draw()
  await flush()
  const missingTree = missing.draw()
  const missingStage = findAll(missingTree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  const missingSwitch = findAll(missingStage, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Bot Browser')[0]
  assert.equal(missingSwitch.props['aria-checked'], false)
  missingSwitch.props.onClick()
  await flush()
  assert.deepEqual(missing.calls[0], ['toggle', 'builtin:bot-browser', true])

  // Even when a third-party browser plugin exists in the catalog (multi-browser mode),
  // BrowserStage keeps its Switch so the user can turn browser control off (to read-only).
  const multiView = {
    ...singleView,
    plugins: [
      ...singleView.plugins,
      {
        id: 'dsh:alt-browser', name: 'Alt Browser', description: 'Alternative browser',
        category: 'browser', slot: 'browser', kind: 'dsh', installed: false, enabled: false, active: false, desired: false,
        status: 'available', builtin: false, supportsPerBot: false, offFor: [], toolPrefixes: ['alt_'],
      },
    ],
  }
  const multi = mountPluginsPage({ view: multiView })
  multi.draw()
  await flush()
  const multiTree = multi.draw()
  const multiStage = findAll(multiTree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  const multiSwitch = findAll(multiStage, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Bot Browser')[0]
  assert.ok(multiSwitch, 'BrowserStage must keep off-switch even when alternative browsers are listed')
  assert.equal(multiSwitch.props['aria-checked'], true)
  multiSwitch.props.onClick()
  await flush()
  assert.deepEqual(multi.calls[0], ['toggle', 'builtin:bot-browser', false])
})

test('PluginsPage allows disabling failed MCP plugins via desired state and disables Add form while view is pending', async () => {
  const failedMcpView = {
    ...SAMPLE_VIEW,
    plugins: SAMPLE_VIEW.plugins.map(p => (p.id === 'mcp:notes'
      ? { ...p, enabled: false, active: false, desired: true, status: 'error', error: 'spawn ENOENT' }
      : p)),
  }
  const { draw, calls } = mountPluginsPage({ view: failedMcpView })
  draw()
  await flush()
  const tree = draw()
  const sw = findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props['aria-label'] === 'Notes MCP')[0]
  assert.equal(sw.props['aria-checked'], true)
  sw.props.onClick()
  await flush()
  assert.deepEqual(calls[0], ['toggle', 'mcp:notes', false])

  let resolveList
  const pending = mountPluginsPage({
    actions: { pluginsList: () => new Promise(r => { resolveList = r }) },
  })
  let pendingTree = pending.draw()
  findAll(pendingTree, n => n.type === 'button' && textOf(n) === 'Custom')[0].props.onClick()
  pendingTree = pending.draw()
  const submitBtn = findAll(pendingTree, n => n.type === 'button' && n.props?.type === 'submit')[0]
  assert.equal(submitBtn.props.disabled, true)
  resolveList(SAMPLE_VIEW)
})

test('PluginsPage hides uninstalled engine bundles and internal DSH profile/subagent bundles from Discover while keeping real catalog plugins', async () => {
  const leakedEngineItems = [
    {
      id: 'dsh:@deepseek-ai/dsh-acp-app', name: 'ACP Profile', description: 'ACP runtime',
      category: 'other', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
      status: 'inactive', builtin: false, sourceId: 'installed', packageName: '@deepseek-ai/dsh-acp-app',
    },
    {
      id: 'dsh:@deepseek-ai/dsh-experimental-agent-team-profile', name: 'Agent Team', description: 'Banned subagent bundle',
      category: 'other', slot: null, kind: 'dsh', installed: true, enabled: false, active: false,
      status: 'inactive', builtin: false, sourceId: 'installed', packageName: '@deepseek-ai/dsh-experimental-agent-team-profile',
    },
    {
      id: 'dsh:@deepseek-ai/dsh-subagent-core', name: 'Subagent Core', description: 'Subagent engine',
      category: 'other', slot: null, kind: 'dsh', installed: true, enabled: false, active: false,
      status: 'inactive', builtin: false, sourceId: 'installed', packageName: '@deepseek-ai/dsh-subagent-core',
    },
    {
      id: 'dsh:@deepseek-ai/dsh-devtools-bundle', name: 'Developer Tools', description: 'Uninstalled optional engine bundle',
      category: 'other', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
      status: 'inactive', builtin: false, sourceId: 'installed', packageName: '@deepseek-ai/dsh-devtools-bundle',
    },
    {
      id: 'dsh:@deepseek-ai/dsh-headless', name: 'Headless Profile', description: 'Headless runtime',
      category: 'other', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
      status: 'inactive', builtin: false, sourceId: 'installed', packageName: '@deepseek-ai/dsh-headless',
    },
    {
      id: 'dsh:dsbot-engine', name: 'DS Bot Engine', description: 'Internal desktop engine bundle',
      category: 'other', slot: null, kind: 'dsh', installed: true, enabled: true, active: true,
      status: 'ready', builtin: false, sourceId: 'installed', packageName: 'dsbot-engine',
    },
  ]

  // When only browser plugins + leaked engine bundles are present, Discover is empty and shows the clean invite card.
  const emptyGeneralView = {
    ...SAMPLE_VIEW,
    plugins: [...SAMPLE_VIEW.plugins.slice(0, 3), ...leakedEngineItems],
  }
  const emptyMount = mountPluginsPage({ view: emptyGeneralView })
  emptyMount.draw()
  await flush()
  const emptyTree = emptyMount.draw()
  const emptyText = textOf(emptyTree)
  assert.doesNotMatch(emptyText, /ACP Profile|Agent Team|Subagent Core|Developer Tools|Headless Profile|DS Bot Engine/)
  assert.match(emptyText, /Custom/)
  // With only the browser plugins left, a filter would show the same list either way; none of
  // the hidden engine bundles brings an "Other" back.
  assert.equal(findAll(emptyTree, n => n.props?.className === 'bt-plg-cats').length, 0)
  assert.doesNotMatch(emptyText, /Other/)

  // Real catalog plugins from official/custom registries still appear in Discover.
  const catalogView = {
    ...emptyGeneralView,
    plugins: [
      ...emptyGeneralView.plugins,
      {
        id: 'dsh:dsbot-notes', name: 'DS Bot Notes', description: 'Official Bot plugin',
        category: 'productivity', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, sourceId: 'official', packageName: 'dsbot-notes',
      },
    ],
  }
  const catalogMount = mountPluginsPage({ view: catalogView })
  catalogMount.draw()
  await flush()
  const catalogTree = catalogMount.draw()
  const catalogText = textOf(catalogTree)
  assert.match(catalogText, /Community plugins/)
  assert.match(catalogText, /DS Bot Notes/)
  const notesDiscoverTile = findAll(catalogTree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('DS Bot Notes'))[0]
  assert.ok(notesDiscoverTile)
  assert.equal(notesDiscoverTile.props['data-error'], undefined, 'uninstalled Discover plugin must not show red error styling')
  assert.doesNotMatch(catalogText, /ACP Profile|Agent Team|Subagent Core|Developer Tools|Headless Profile|DS Bot Engine/)
})

test('PluginsPage shows consent-required with an Approve action, the reason banner, and no misleading enable toggle', async () => {
  const consentView = {
    ...SAMPLE_VIEW,
    plugins: SAMPLE_VIEW.plugins.map(p => (p.id === 'mcp:notes'
      ? {
        ...p,
        enabled: false,
        active: false,
        desired: true,
        status: 'consent-required',
        consentRequired: true,
        error: 'This plugin changed since it was approved (capabilities, execution tier, executable entry, content, or placement). It needs explicit approval before it can run again.',
      }
      : p)),
  }
  const consentCalls = []
  const { draw } = mountPluginsPage({
    view: consentView,
    actions: {
      pluginsConsent: id => { consentCalls.push(id); return Promise.resolve({ view: consentView }) },
    },
  })
  draw()
  await flush()
  let tree = draw()

  // The tile carries the approval-needed badge and an Approve button instead of a switch:
  // a toggle would promise control the consent gate has deliberately withdrawn.
  const tile = findAll(tree, n => n.props?.className === 'bt-plg-tile' && textOf(n).includes('Notes MCP'))[0]
  assert.ok(tile)
  assert.ok(findAll(tile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'Approval needed').length === 1)
  assert.equal(findAll(tile, n => n.type === 'button' && n.props?.role === 'switch').length, 0, 'no enable switch while approval is required')
  const approveBtn = findAll(tile, n => n.type === 'button' && textOf(n) === 'Approve')[0]
  assert.ok(approveBtn)
  approveBtn.props.onClick()
  await flush()
  assert.deepEqual(consentCalls, ['mcp:notes'])

  // The detail view explains WHAT changed and offers one clear approval path (banner CTA, no duplicate hero error/button).
  tree = draw()
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-main' && textOf(n).includes('Notes MCP'))[0].props.onClick()
  tree = draw()
  assert.match(textOf(tree), /capabilities, execution tier, executable entry, content, or placement/)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-detail-err').length, 0, 'consent banner replaces duplicate hero error')
  const detailApproves = findAll(tree, n => n.type === 'button' && textOf(n) === 'Approve')
  assert.equal(detailApproves.length, 1, 'single Approve CTA in detail view')
  detailApproves[0].props.onClick()
  await flush()
  assert.deepEqual(consentCalls, ['mcp:notes', 'mcp:notes'])
})

test('PluginsPage shows oversized content-hash consent reason in detail banner with Approve CTA', async () => {
  const oversizedError = 'Plugin files exceed the content hash limit (Plugin directory exceeds the 256 MB content hash limit.). Its files were not hashed; approve it in Settings → Plugins to run anyway, or remove and reinstall the plugin.'
  const oversizedView = {
    ...SAMPLE_VIEW,
    plugins: SAMPLE_VIEW.plugins.map(p => (p.id === 'dsh:dsh-ego-browser'
      ? {
        ...p,
        installed: true,
        enabled: false,
        active: false,
        status: 'consent-required',
        consentRequired: true,
        error: oversizedError,
      }
      : p)),
  }
  const consentCalls = []
  const { draw } = mountPluginsPage({
    view: oversizedView,
    actions: {
      pluginsConsent: id => { consentCalls.push(id); return Promise.resolve({ view: oversizedView }) },
    },
  })
  draw()
  await flush()
  let tree = draw()
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-main' && textOf(n).includes('Ego Lite Browser'))[0].props.onClick()
  tree = draw()
  assert.match(textOf(tree), /exceed the content hash limit/i, 'detail banner shows the oversized reason instead of generic drift text')
  assert.doesNotMatch(textOf(tree), /This plugin changed since it was approved/)
  const detailApproves = findAll(tree, n => n.type === 'button' && textOf(n) === 'Approve')
  assert.equal(detailApproves.length, 1)
  detailApproves[0].props.onClick()
  await flush()
  assert.deepEqual(consentCalls, ['dsh:dsh-ego-browser'])
})

test('PluginsPage shows killed plugins as stopped without enable controls and unverifiable plugins as unverifiable', async () => {
  const killedView = {
    ...SAMPLE_VIEW,
    plugins: SAMPLE_VIEW.plugins.map((p) => {
      if (p.id === 'mcp:notes') {
        return {
          ...p,
          enabled: false,
          active: false,
          status: 'killed',
          killed: true,
          error: 'Plugin disabled by the kill list: compromised upstream',
        }
      }
      if (p.id === 'dsh:dsh-ego-browser') {
        return {
          ...p,
          installed: true,
          status: 'unverifiable',
          error: 'Plugin files cannot be verified (symlink escape). It cannot run until its directory is safe to read.',
        }
      }
      return p
    }),
  }
  const { draw, calls } = mountPluginsPage({ view: killedView })
  draw()
  await flush()
  const tree = draw()

  // Killed: badge instead of any enable control — the kill list has decided, not the user.
  const killedTile = findAll(tree, n => n.props?.className === 'bt-plg-tile' && textOf(n).includes('Notes MCP'))[0]
  assert.ok(killedTile)
  assert.ok(findAll(killedTile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'Stopped').length === 1)
  assert.equal(findAll(killedTile, n => n.type === 'button' && n.props?.role === 'switch').length, 0)
  assert.equal(findAll(killedTile, n => n.type === 'button' && textOf(n) === 'Approve').length, 0, 'a killed plugin offers no approval path')

  // Unverifiable: explicit badge and no Use action — unverifiable bytes cannot activate.
  const badTile = findAll(tree, n => n.props?.className === 'bt-plg-tile' && textOf(n).includes('Ego Lite Browser'))[0]
  assert.ok(badTile)
  assert.ok(findAll(badTile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'Unverifiable').length === 1)
  assert.equal(findAll(badTile, n => n.type === 'button' && textOf(n) === 'Use').length, 0)
  // Neither state offers any action button at all (besides the details opener).
  assert.equal(findAll(killedTile, n => n.type === 'button' && n.props?.className === 'bt-plg-btn').length, 0)
  assert.equal(findAll(badTile, n => n.type === 'button' && n.props?.className === 'bt-plg-btn').length, 0)
  assert.equal(calls.length, 0)
})

test('PluginsPage shows the execution tier row and the floating-version note in details', async () => {
  const floatingView = {
    ...SAMPLE_VIEW,
    plugins: SAMPLE_VIEW.plugins.map(p => (p.id === 'mcp:notes'
      ? { ...p, execution: 'trusted-worker', unpinnedSpec: true, version: null }
      : p)),
  }
  const { draw } = mountPluginsPage({ view: floatingView })
  draw()
  await flush()
  let tree = draw()
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-main' && textOf(n).includes('Notes MCP'))[0].props.onClick()
  tree = draw()
  assert.match(textOf(tree), /Execution tier/)
  assert.match(textOf(tree), /trusted-worker/)
  assert.match(textOf(tree), /approval does not pin exact bytes/)
})

test('PluginsPage labels external browser plugins as External window and shows Browser window row in details', async () => {
  const { draw } = mountPluginsPage()
  draw()
  await flush()
  let tree = draw()

  const egoTile = findAll(tree, n => n.props?.className === 'bt-plg-tile' && textOf(n).includes('Ego Lite Browser'))[0]
  assert.ok(egoTile)
  assert.ok(findAll(egoTile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'External window').length === 1)

  // Bot Browser sits in BrowserStage (not duplicated as a tile) and is not labeled External window.
  const botBrowserStage = findAll(tree, n => n.props?.className === 'bt-plg-stage')[0]
  assert.ok(botBrowserStage)
  assert.equal(findAll(botBrowserStage, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'External window').length, 0)

  // Open Ego Lite details -> Browser window: External window
  findAll(egoTile, n => n.type === 'button' && n.props?.className === 'bt-plg-main')[0].props.onClick()
  tree = draw()
  assert.match(textOf(tree), /Browser window/)
  assert.match(textOf(tree), /External window/)

  // Navigate back and open Bot Browser details from BrowserStage -> Browser window: Sidebar browser
  findAll(tree, n => n.type === 'button' && (n.props?.className === 'bt-plg-back' || n.props?.['aria-label'] === 'Back'))[0].props.onClick()
  tree = draw()
  const botBrowserStageMain = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-stage-main' && textOf(n).includes('Bot Browser'))[0]
  botBrowserStageMain.props.onClick()
  tree = draw()
  assert.match(textOf(tree), /Browser window/)
  assert.match(textOf(tree), /Sidebar browser/)

  // A non-builtin plugin (even a known external ID) that declares runtime windowMode: 'pane' is treated as Sidebar browser.
  const upgradedView = {
    ...SAMPLE_VIEW,
    slots: { browser: { ...SAMPLE_VIEW.slots.browser, active: 'dsh:dsh-ego-browser', controlsPane: true, windowMode: 'pane' } },
    plugins: SAMPLE_VIEW.plugins.map(p => (p.id === 'dsh:dsh-ego-browser'
      ? { ...p, installed: true, enabled: true, active: true, status: 'ready', windowMode: 'pane' }
      : { ...p, active: false, enabled: false })),
  }
  const upgraded = mountPluginsPage({ view: upgradedView })
  upgraded.draw()
  await flush()
  const upgradedTree = upgraded.draw()
  const stage = findAll(upgradedTree, n => n.props?.className === 'bt-plg-stage')[0]
  assert.match(textOf(stage), /Sidebar browser/)
  assert.doesNotMatch(textOf(stage), /External window/)
  // Active browser is shown in BrowserStage only; Bot Browser appears below as an alternative to switch back to.
  assert.equal(findAll(upgradedTree, n => n.props?.className === 'bt-plg-tile' && textOf(n).includes('Ego Lite Browser')).length, 0)
  const fallbackBotTile = findAll(upgradedTree, n => n.props?.className === 'bt-plg-tile' && textOf(n).includes('Bot Browser'))[0]
  assert.ok(fallbackBotTile, 'non-active Bot Browser appears below BrowserStage for switching back')
  assert.equal(findAll(fallbackBotTile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'External window').length, 0)
})

test('PluginsPage shares the unified engine blocklist, uses ownWindow prop, and keeps already-enabled desktop-unsupported bundles visible to disable', async () => {
  const mixedView = {
    ...SAMPLE_VIEW,
    plugins: [
      ...SAMPLE_VIEW.plugins,
      {
        id: 'dsh:@deepseek-ai/dsh-base', name: 'DSH Base', description: 'Internal profile',
        category: 'other', slot: null, kind: 'dsh', installed: true, enabled: true, active: true,
        status: 'ready', packageName: '@deepseek-ai/dsh-base',
      },
      {
        id: 'dsh:@deepseek-ai/dsh-web-app', name: 'DSH Web App', description: 'Internal web profile',
        category: 'other', slot: null, kind: 'dsh', installed: true, enabled: true, active: true,
        status: 'ready', packageName: '@deepseek-ai/dsh-web-app',
      },
      {
        id: 'dsh:@deepseek-ai/dsh-experimental-inspector-profile', name: 'Developer tools', description: 'Web inspector',
        category: 'dev', slot: null, kind: 'dsh', installed: true, enabled: false, active: false,
        status: 'inactive', packageName: '@deepseek-ai/dsh-experimental-inspector-profile',
      },
      {
        id: 'dsh:@deepseek-ai/dsh-experimental-liveshare', name: 'Live share', description: 'Pre-enabled liveshare bundle',
        category: 'tools', slot: null, kind: 'dsh', installed: true, enabled: true, active: true,
        status: 'ready', packageName: '@deepseek-ai/dsh-experimental-liveshare',
      },
      {
        id: 'dsh:@deepseek-ai/dsh-experimental-auto-review', name: 'Auto review', description: 'Host review',
        category: 'tools', slot: null, kind: 'dsh', installed: true, enabled: true, active: true,
        status: 'ready', packageName: '@deepseek-ai/dsh-experimental-auto-review',
      },
      {
        id: 'dsh:@deepseek-ai/dsh-experimental-subagent-lab', name: 'DSH Subagent Lab', description: 'Official subagent',
        category: 'tools', slot: null, kind: 'dsh', installed: true, enabled: false, active: false,
        status: 'inactive', packageName: '@deepseek-ai/dsh-experimental-subagent-lab',
      },
      {
        id: 'dsh:@acme/my-subagent-helper', name: 'Acme Subagent Helper', description: 'Third-party community plugin',
        category: 'tools', slot: null, kind: 'dsh', installed: true, enabled: false, active: false,
        status: 'inactive', packageName: '@acme/my-subagent-helper',
      },
    ],
  }

  // Plugin mode (ownWindow: false): internal base/web-app hidden, DSH desktop-unsupported bundles stay visible.
  const pluginRun = mountPluginsPage({ view: mixedView, ownWindow: false })
  pluginRun.draw()
  await flush()
  const pluginText = textOf(pluginRun.draw())
  assert.doesNotMatch(pluginText, /DSH Base/, 'unified blocklist hides @deepseek-ai/dsh-base')
  assert.doesNotMatch(pluginText, /DSH Web App/, 'unified blocklist hides @deepseek-ai/dsh-web-app')
  assert.doesNotMatch(pluginText, /DSH Subagent Lab/, 'official @deepseek-ai/dsh-experimental-subagent-* is hidden')
  assert.match(pluginText, /Acme Subagent Helper/, 'third-party package containing "subagent" is not hidden')
  assert.match(pluginText, /Developer tools/, 'plugin mode keeps disabled desktop-unsupported bundles visible')
  assert.match(pluginText, /Live share/, 'plugin mode keeps enabled bundles visible')
  assert.match(pluginText, /Auto review/, 'engine bundle stays visible')

  // Standalone desktop mode (ownWindow: true): disabled desktop-unsupported bundle is hidden,
  // while an already-enabled one stays visible so the user can turn it off or remove it.
  const desktopRun = mountPluginsPage({ view: mixedView, ownWindow: true })
  desktopRun.draw()
  await flush()
  const desktopText = textOf(desktopRun.draw())
  assert.doesNotMatch(desktopText, /DSH Base/, 'internal DSH base stays hidden even when enabled')
  assert.doesNotMatch(desktopText, /DSH Subagent Lab/, 'official DSH subagent bundle stays hidden on desktop')
  assert.match(desktopText, /Acme Subagent Helper/, 'third-party package containing "subagent" stays visible on desktop')
  assert.doesNotMatch(desktopText, /Developer tools/, 'desktop hides disabled desktop-unsupported bundles')
  assert.match(desktopText, /Live share/, 'desktop keeps already-enabled desktop-unsupported bundles visible so users can disable them')
  assert.match(desktopText, /Auto review/, 'desktop keeps host-backed engine bundles')
})

test('PluginsPage hides @deepseek-ai/dsh-cua-bundle, renders unsupported installed plugins cleanly without raw code, attaches browser error to stage, and uses full-width list for installed plugins', async () => {
  const linuxSandboxView = {
    managerAvailable: true,
    officialRegistryUrl: 'https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json',
    catalog: { fetchedAt: Date.now(), offline: false, errors: [] },
    sources: [],
    slots: {
      browser: {
        active: 'builtin:readonly',
        desired: 'builtin:bot-browser',
        status: 'unavailable',
        error: 'No local Chromium-compatible browser was found.',
        restartReason: null,
      },
    },
    plugins: [
      {
        id: 'builtin:bot-browser', name: 'Bot Browser', description: 'Built-in browser for Bots',
        category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: false, active: false, desired: true,
        status: 'unavailable', error: 'No local Chromium-compatible browser was found.', builtin: true,
      },
      {
        id: 'builtin:readonly', name: 'Read-only Browser', description: 'Read open page',
        category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: true, active: true, desired: false,
        status: 'ready', builtin: true,
      },
      {
        id: 'dsh:@deepseek-ai/dsh-cua-bundle', name: 'Computer use', description: 'macOS CUA bundle',
        category: 'other', slot: null, kind: 'dsh', installed: true, enabled: false, active: false,
        status: 'inactive', error: 'unsupported-platform', unsupportedPlatform: true,
        sourceId: 'installed', packageName: '@deepseek-ai/dsh-cua-bundle',
      },
      {
        id: 'dsh:@vendor/uninstalled-mac-only', name: 'Mac Helper', description: 'macOS only helper',
        category: 'other', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'inactive', error: 'unsupported-platform', unsupportedPlatform: true,
        sourceId: 'installed', packageName: '@vendor/uninstalled-mac-only',
      },
      {
        id: 'dsh:@vendor/installed-mac-tool', name: 'Legacy Mac Tool', description: 'macOS only tool',
        category: 'other', slot: null, kind: 'dsh', installed: true, enabled: false, active: false,
        status: 'inactive', error: 'unsupported-platform', unsupportedPlatform: true, removable: true,
        sourceId: 'installed', packageName: '@vendor/installed-mac-tool',
      },
    ],
  }

  let toggleFailed = false
  const { draw, calls } = mountPluginsPage({
    view: linuxSandboxView,
    ownWindow: false,
    actions: {
      pluginsToggle: () => {
        toggleFailed = true
        return Promise.reject(new Error('unsupported-platform'))
      },
    },
  })
  draw()
  await flush()
  let tree = draw()
  const text = textOf(tree)

  // DSH CUA bundle and uninstalled unsupported bundles are completely hidden.
  assert.doesNotMatch(text, /Computer use/)
  assert.doesNotMatch(text, /Mac Helper/)
  assert.doesNotMatch(text, /unsupported-platform/, 'raw error code must never appear in UI')

  // Browser unavailable error is rendered inline inside BrowserStage (not duplicated as a top banner).
  const stage = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.ok(stage)
  const stageAlert = findAll(stage, n => n.type === 'div' && n.props?.className === 'bt-plg-stage-alert')[0]
  assert.ok(stageAlert, 'browser error attaches directly inside BrowserStage')
  assert.match(textOf(stageAlert), /No local Chromium-compatible browser was found/)
  const topSlotBanners = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-banner' && textOf(n).includes('Chromium'))
  assert.equal(topSlotBanners.length, 0, 'browser error must not duplicate at top of page when stage is visible')
  const retryBtn = findAll(stageAlert, n => n.type === 'button' && textOf(n) === 'Try again')[0]
  assert.ok(retryBtn)
  retryBtn.props.onClick()
  await flush()
  assert.deepEqual(calls[0], ['retry'])

  // Installed plugins use the full-width unified `.bt-plg-list` card (not half-width 2-col `.bt-plg-grid`).
  const installedList = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-list')[0]
  assert.ok(installedList, 'Installed plugins render in full-width .bt-plg-list container')
  const legacyTile = findAll(installedList, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('Legacy Mac Tool'))[0]
  assert.ok(legacyTile)
  assert.match(textOf(legacyTile), /Not supported on this platform\./)
  assert.ok(findAll(legacyTile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'Not supported').length === 1)
  assert.equal(findAll(legacyTile, n => n.type === 'button' && n.props?.role === 'switch').length, 0, 'unsupported disabled plugin has no misleading enable switch')

  // Triggering an action error renders a dismissible .bt-plg-banner (never raw .bt-error) with human-readable copy.
  const stageSwitch = findAll(stage, n => n.type === 'button' && n.props?.role === 'switch')[0]
  stageSwitch.props.onClick()
  await flush()
  await flush()
  tree = draw()
  assert.equal(toggleFailed, true)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-error').length, 0, 'no raw .bt-error element on PluginsPage')
  const errBanner = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-banner' && n.props?.['data-tone'] === 'error')[0]
  assert.ok(errBanner)
  assert.match(textOf(errBanner), /Not supported on this platform\./)
  assert.doesNotMatch(textOf(errBanner), /unsupported-platform/)
  const dismissBtn = findAll(errBanner, n => n.type === 'button' && n.props?.['aria-label'] === 'Dismiss')[0]
  assert.ok(dismissBtn)
  dismissBtn.props.onClick()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-banner' && n.props?.['data-tone'] === 'error').length, 0)
})

test('PluginsPage omits redundant category chips when only Browser exists and keeps Engine plugins link accessible', async () => {
  const browserOnlyView = {
    managerAvailable: true,
    officialRegistryUrl: 'https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json',
    catalog: { fetchedAt: Date.now(), offline: false, errors: [] },
    sources: [],
    slots: { browser: { active: 'builtin:bot-browser', desired: 'builtin:bot-browser', status: 'ready', error: null } },
    plugins: [
      {
        id: 'builtin:bot-browser', name: 'Bot Browser', description: 'Built-in browser',
        category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: true, active: true, desired: true, status: 'ready', builtin: true,
      },
    ],
  }
  const { draw } = mountPluginsPage({ view: browserOnlyView, openEnginePlugins: () => {} })
  draw()
  await flush()
  const tree = draw()
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-cats').length, 0, 'hide redundant All/Browser pills when no other categories exist')
  assert.ok(findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-engine-link').length === 1, 'Engine plugins link stays accessible')

  // Deep-linking with initialFilter="browser" on a browser-only catalog keeps All/Browser
  // controls visible so users can switch back to All and see Window plugins.
  const deepLink = mountPluginsPage({
    view: browserOnlyView,
    initialFilter: 'browser',
    windowPlugins: { type: 'div', props: { className: 'test-window-plugins' }, children: ['Sidebar Widget'] },
  })
  deepLink.draw()
  await flush()
  let dlTree = deepLink.draw()
  assert.doesNotMatch(textOf(dlTree), /Sidebar Widget/, 'browser filter initially hides Window plugins')
  const allBtn = findAll(dlTree, n => n.type === 'button' && textOf(n) === 'All')[0]
  assert.ok(allBtn, 'All filter button stays visible when initialFilter="browser" is active')
  allBtn.props.onClick()
  dlTree = deepLink.draw()
  assert.match(textOf(dlTree), /Sidebar Widget/, 'clicking All restores Window plugins')
  assert.equal(findAll(dlTree, n => n.props?.className === 'bt-plg-cats').length, 0, 'once back on All with only Browser, redundant pills hide again')

  // A pre-existing custom entry for @deepseek-ai/dsh-cua-bundle (even when enabled in Engine plugins)
  // stays visible without a dead toggle so users can open Details and remove the legacy record.
  const legacyCustomCua = {
    ...browserOnlyView,
    plugins: [
      ...browserOnlyView.plugins,
      {
        id: 'dsh:@deepseek-ai/dsh-cua-bundle', name: 'My Saved CUA', description: 'Legacy custom entry',
        category: 'tools', slot: null, kind: 'dsh', installed: true, enabled: true, active: true, custom: true, removable: true,
        status: 'ready', sourceId: 'custom', packageName: '@deepseek-ai/dsh-cua-bundle',
      },
    ],
  }
  const legacyMount = mountPluginsPage({ view: legacyCustomCua })
  legacyMount.draw()
  await flush()
  let legacyTree = legacyMount.draw()
  const legacyTile = findAll(legacyTree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('My Saved CUA'))[0]
  assert.ok(legacyTile, 'existing custom CUA entry stays visible to remove')
  assert.equal(findAll(legacyTile, n => n.type === 'button' && n.props?.role === 'switch').length, 0, 'no dead switch on reserved CUA custom entry')
  findAll(legacyTile, n => n.type === 'button' && n.props?.className === 'bt-plg-main')[0].props.onClick()
  legacyTree = legacyMount.draw()
  assert.equal(findAll(legacyTree, n => n.type === 'button' && n.props?.role === 'switch').length, 0, 'no dead switch in detail hero either')
  assert.ok(findAll(legacyTree, n => n.type === 'button' && textOf(n) === 'Remove').length === 1, 'Remove stays available in Details')

  // Browser slot raw 'unsupported-platform' error code is formatted via pluginErrorText.
  const rawSlotErrView = {
    ...browserOnlyView,
    slots: { browser: { active: 'builtin:readonly', desired: 'dsh:mac-browser', status: 'error', error: 'unsupported-platform' } },
  }
  const slotErrMount = mountPluginsPage({ view: rawSlotErrView })
  slotErrMount.draw()
  await flush()
  const slotErrTree = slotErrMount.draw()
  assert.match(textOf(slotErrTree), /Not supported on this platform\./)
  assert.doesNotMatch(textOf(slotErrTree), /unsupported-platform/)

  // Selecting a category that later disappears on reload resets cleanly to All,
  // while never resetting prematurely while loading.
  const toolsView = {
    ...browserOnlyView,
    plugins: [
      ...browserOnlyView.plugins,
      {
        id: 'mcp:linear', name: 'Linear', description: 'Track issues',
        category: 'tools', slot: null, kind: 'mcp', installed: true, enabled: true, active: true, status: 'ready',
      },
    ],
  }
  let currentListView = toolsView
  const toolsMount = mountPluginsPage({
    actions: {
      pluginsList: async () => currentListView,
      pluginsCatalogRefresh: async () => currentListView,
    },
  })
  toolsMount.draw()
  await flush()
  let toolsTree = toolsMount.draw()
  const toolsBtn = findAll(toolsTree, n => n.type === 'button' && textOf(n) === 'Tools')[0]
  assert.ok(toolsBtn, 'Tools category pill renders when a tools plugin exists')
  toolsBtn.props.onClick()
  toolsTree = toolsMount.draw()
  assert.equal(findAll(toolsTree, n => n.type === 'button' && textOf(n) === 'Tools')[0]?.props?.['aria-pressed'], true)
  assert.match(textOf(toolsTree), /Linear/)
  currentListView = browserOnlyView
  const refreshBtn = findAll(toolsTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Refresh')[0]
  assert.ok(refreshBtn)
  refreshBtn.props.onClick()
  await flush()
  await flush()
  toolsMount.draw()
  toolsTree = toolsMount.draw()
  assert.match(textOf(toolsTree), /Bot Browser/, 'disappeared category resets cleanly back to All')
  assert.equal(findAll(toolsTree, n => n.props?.className === 'bt-plg-cats').length, 0)

  // An unsupported disabled plugin with consentRequired suppresses orphan Approval needed badge/banner
  // AND keeps the platform-unsupported explanation instead of stale consent-drift copy.
  const unsupportedConsentView = {
    ...browserOnlyView,
    plugins: [
      ...browserOnlyView.plugins,
      {
        id: 'dsh:@vendor/mac-only', name: 'Mac Only', description: 'macOS only',
        category: 'tools', slot: null, kind: 'dsh', installed: true, enabled: false, active: false,
        status: 'consent-required', consentRequired: true, unsupportedPlatform: true,
        error: 'This plugin changed since it was approved.', removable: true,
      },
    ],
  }
  const ucMount = mountPluginsPage({ view: unsupportedConsentView })
  ucMount.draw()
  await flush()
  let ucTree = ucMount.draw()
  const ucTile = findAll(ucTree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('Mac Only'))[0]
  assert.ok(ucTile)
  assert.ok(findAll(ucTile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'Not supported').length === 1)
  assert.equal(findAll(ucTile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'Approval needed').length, 0)
  assert.match(textOf(ucTile), /Not supported on this platform\./, 'tile subtitle prioritizes unsupported-platform reason over stale consent drift')
  assert.doesNotMatch(textOf(ucTile), /changed since it was approved/)
  findAll(ucTile, n => n.type === 'button' && n.props?.className === 'bt-plg-main')[0].props.onClick()
  ucTree = ucMount.draw()
  assert.equal(findAll(ucTree, n => n.type === 'button' && textOf(n) === 'Approve').length, 0, 'no misleading Approve button for unsupported disabled plugin')
  assert.match(textOf(ucTree), /Not supported on this platform\./, 'detail hero error prioritizes unsupported-platform reason')
  assert.doesNotMatch(textOf(ucTree), /changed since it was approved/)
})

test('PluginsPage supports search, multi-source filtering, >6 direct display with pagination, quoted &path: copy commands, and custom registry form', async () => {
  const discoverEntries = Array.from({ length: 26 }, (_, i) => ({
    id: `dsh:bot-plugin-${i + 1}`,
    name: i === 0 ? 'Thread Map' : `Bot Plugin ${i + 1}`,
    description: i === 0 ? 'Branching timeline sidebar app' : `Helpful bot utility ${i + 1}`,
    author: i === 0 ? 'Fei-Craft' : (i % 2 === 0 ? 'example-dev' : 'community-dev'),
    version: '1.0.0',
    category: i % 2 === 0 ? 'productivity' : 'dev',
    slot: null,
    kind: 'dsh',
    installed: false,
    enabled: false,
    active: false,
    status: 'inactive',
    sourceId: i < 14 ? 'official' : 'src-custom',
    sourceName: i < 14 ? 'DS Bot Official Registry' : 'Example Community Index',
    packageName: `bot-plugin-${i + 1}`,
    installSpec: i === 0
      ? `github:Fei-Craft/ds-bot-plugins#${'a'.repeat(40)}&path:plugins/thread-map`
      : (i === 25 ? 'pkg&calc&' : `bot-plugin-${i + 1}@1.0.0`),
    tags: i === 0 ? ['ds-bot', 'sidebar', 'timeline'] : ['ds-bot'],
  }))

  const multiView = {
    managerAvailable: false,
    officialRegistryUrl: 'https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json',
    catalog: { fetchedAt: Date.now(), offline: false, errors: [] },
    sources: [{ id: 'src-custom', name: 'Example Community Index', url: 'https://plugins.example.org/index.json', enabled: true }],
    slots: { browser: { active: 'builtin:bot-browser', desired: 'builtin:bot-browser', status: 'ready', error: null } },
    plugins: [
      {
        id: 'builtin:bot-browser', name: 'Bot Browser', description: 'Built-in browser',
        category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: true, active: true, desired: true, status: 'ready', builtin: true,
      },
      ...discoverEntries,
    ],
  }

  const { draw, calls, copied } = mountPluginsPage({ view: multiView })
  draw()
  await flush()
  let tree = draw()

  // 1. Renders first 24 discover entries directly (not truncated to 6) with Show more (2).
  let discoverTiles = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile')
  assert.equal(discoverTiles.length, 24, 'shows up to 24 discover plugins immediately instead of truncating at 6')
  const showMoreBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Show more (2)')[0]
  assert.ok(showMoreBtn, 'pagination reveals remaining plugins cleanly')
  showMoreBtn.props.onClick()
  tree = draw()
  discoverTiles = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile')
  assert.equal(discoverTiles.length, 26, 'clicking Show more loads remaining plugins')

  // 2. Double-quoted cross-shell CLI command copy works for pinned github:...&path:... specs,
  // while unrestricted `&` or leading-flag `-` specs expose no copy button; cards show concise
  // descriptions while keeping author metadata in Details and omitting noisy Sidebar tags.
  const threadTile = discoverTiles.find(t => textOf(t).includes('Thread Map'))
  assert.ok(threadTile)
  assert.equal(findAll(threadTile, n => n.type === 'span' && n.props?.className === 'bt-tag' && textOf(n) === 'Sidebar').length, 0)
  assert.match(textOf(threadTile), /Branching timeline sidebar app/)
  assert.doesNotMatch(textOf(threadTile), /Fei-Craft/)
  const copyBtn = findAll(threadTile, n => n.type === 'button' && textOf(n).includes('Copy install command'))[0]
  assert.ok(copyBtn, '&path: pinned GitHub plugin exposes double-quoted copy install command')
  copyBtn.props.onClick()
  await flush()
  assert.equal(copied[0], `dsh plugin add "github:Fei-Craft/ds-bot-plugins#${'a'.repeat(40)}&path:plugins/thread-map"`)
  const unsafeAmpTile = discoverTiles.find(t => textOf(t).includes('Bot Plugin 26'))
  assert.ok(unsafeAmpTile)
  assert.equal(findAll(unsafeAmpTile, n => n.type === 'button' && textOf(n).includes('Copy install command')).length, 0, 'arbitrary & specs must not expose a copyable CLI command')

  // 3. Source filter pills switch between All sources, Official, and Open Plugin Market.
  const sourceGroup = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-sources')[0]
  assert.ok(sourceGroup, 'multi-source catalog displays source filter pills')
  const officialBtn = findAll(sourceGroup, n => n.type === 'button' && textOf(n) === 'Official')[0]
  assert.ok(officialBtn)
  officialBtn.props.onClick()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile').length, 14)

  // 4. Inline search filters across name/tags/author and Clear search restores results.
  const searchInput = findAll(tree, n => n.type === 'input' && n.props?.className?.includes('bt-plg-search-input'))[0]
  assert.ok(searchInput)
  searchInput.props.onChange({ target: { value: 'timeline' } })
  tree = draw()
  const matched = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile')
  assert.equal(matched.length, 1)
  assert.match(textOf(matched[0]), /Thread Map/)
  const clearBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-search-clear')[0]
  assert.ok(clearBtn)
  clearBtn.props.onClick()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile').length, 14)

  // 5. Custom plugin subview defaults to a single clean package input (Advanced options collapsed)
  // and shows generic Plugin registries without hardcoded third-party presets or raw built-in URLs.
  const addBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('Custom'))[0]
  addBtn.props.onClick()
  tree = draw()
  const addText = textOf(tree)
  assert.match(addText, /Custom plugin/)
  assert.match(addText, /Plugin registries/)
  assert.match(addText, /Example Community Index/)
  assert.doesNotMatch(addText, /Community registries|Official registry|Tool prefixes|Browser slot/)
  // Expanding Advanced reveals Type / Slot / Tool prefixes without dropping capabilities;
  // switching to MCP, filling MCP metadata, and collapsing Advanced resets back to the DSH
  // quick-install input without leaking hidden name/slot/toolPrefixes into the next install.
  const advToggle = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-adv-toggle')[0]
  assert.ok(advToggle)
  advToggle.props.onClick()
  tree = draw()
  assert.match(textOf(tree), /Tool prefixes/)
  assert.match(textOf(tree), /Browser slot/)
  const mcpBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'MCP server')[0]
  assert.ok(mcpBtn)
  mcpBtn.props.onClick()
  tree = draw()
  assert.match(textOf(tree), /Local command/)
  findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Name')[0].props.onChange({ target: { value: 'Hidden MCP' } })
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Browser slot')[0].props.onClick()
  findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Tool prefixes')[0].props.onChange({ target: { value: 'browser_' } })
  tree = draw()
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plg-adv-toggle')[0].props.onClick()
  tree = draw()
  const quickSpec = findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Package or repository')[0]
  assert.ok(quickSpec)
  quickSpec.props.onChange({ target: { value: 'clean-dsh-pkg@1.0.0' } })
  tree = draw()
  const quickForm = findAll(tree, n => n.type === 'form' && n.props?.className === 'bt-plg-form')[0]
  await quickForm.props.onSubmit({ preventDefault() {} })
  await flush()
  const savedCustom = calls.find(c => c[0] === 'custom')
  assert.ok(savedCustom)
  assert.equal(savedCustom[1].name, 'clean-dsh-pkg@1.0.0')
  assert.equal(savedCustom[1].slot, null)
  assert.equal(savedCustom[1].toolPrefixes, '')
  const sourceForm = findAll(tree, n => n.type === 'form' && n.props?.className === 'bt-plg-source-form')[0]
  assert.ok(sourceForm)
  const inputs = findAll(sourceForm, n => n.type === 'input')
  inputs[0].props.onChange({ target: { value: 'My Team Index' } })
  inputs[1].props.onChange({ target: { value: 'https://team.example.org/index.json' } })
  tree = draw()
  const updatedForm = findAll(tree, n => n.type === 'form' && n.props?.className === 'bt-plg-source-form')[0]
  updatedForm.props.onSubmit({ preventDefault() {} })
  await flush()
  assert.deepEqual(calls.find(c => c[0] === 'source'), ['source', {
    name: 'My Team Index',
    url: 'https://team.example.org/index.json',
  }])
})

test('PluginsPage splits official Recommended plugins from Community plugins and blocks third-party featured spoofing', async () => {
  const splitView = {
    ...SAMPLE_VIEW,
    managerAvailable: false,
    plugins: [
      SAMPLE_VIEW.plugins[0], // builtin:bot-browser
      {
        id: 'dsh:ds-bot-plugin-pomodoro-timer', name: 'Pomodoro Sit Timer', description: 'Official sidebar timer',
        author: 'Fei-Craft',
        category: 'productivity', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, featured: true, sourceId: 'official', sourceName: 'DS Bot Official Registry',
        packageName: 'ds-bot-plugin-pomodoro-timer',
      },
      {
        id: 'dsh:ds-bot-plugin-timezone-guard', name: 'Timezone Guard', description: 'Official timezone helper',
        category: 'productivity', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, featured: true, sourceId: 'bundled', sourceName: 'Built-in catalog',
        packageName: 'ds-bot-plugin-timezone-guard',
      },
      {
        id: 'dsh:dsbot-starboard', name: 'Starboard', description: 'Community collaboration board',
        category: 'productivity', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, featured: false, sourceId: 'official', sourceName: 'DS Bot Official Registry',
        packageName: 'dsbot-starboard',
      },
      {
        id: 'dsh:ds-headbot', name: 'DS Headbot', description: 'Community multi-team manager',
        category: 'productivity', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, featured: false, sourceId: 'official', sourceName: 'DS Bot Official Registry',
        packageName: 'ds-headbot',
      },
      {
        id: 'dsh:spoofed-third-party', name: 'Spoofed Market Plugin', description: 'Third-party trying to look featured',
        category: 'tools', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, featured: true, sourceId: 'src-community', sourceName: 'Third Party Market',
        packageName: 'spoofed-third-party',
        installSpec: '--registry=https://evil.example.org',
      },
    ],
  }
  const { draw } = mountPluginsPage({ view: splitView })
  draw()
  await flush()
  let tree = draw()

  // Small catalog (<=12) omits the redundant inline search input (top Settings ⌘K handles search).
  assert.equal(findAll(tree, n => n.type === 'input' && n.props?.className?.includes('bt-plg-search-input')).length, 0)

  const recSection = findAll(tree, n => n.type === 'section' && n.props?.['data-section'] === 'recommended')[0]
  const comSection = findAll(tree, n => n.type === 'section' && n.props?.['data-section'] === 'community')[0]
  assert.ok(recSection, 'Recommended section renders for official featured plugins')
  assert.ok(comSection, 'Community plugins section renders for non-featured and third-party plugins')

  const recText = textOf(recSection)
  const comText = textOf(comSection)
  assert.match(recText, /Recommended/)
  assert.match(recText, /Pomodoro Sit Timer/)
  assert.match(recText, /Timezone Guard/)
  assert.match(recText, /Official sidebar timer/, 'catalog cards show concise plugin descriptions')
  assert.doesNotMatch(recText, /Fei-Craft/, 'catalog cards keep author metadata in the Detail subview')
  assert.doesNotMatch(recText, /Starboard|DS Headbot|Spoofed Market Plugin/)

  assert.match(comText, /Community plugins/)
  assert.match(comText, /Starboard/)
  assert.match(comText, /DS Headbot/)
  assert.match(comText, /Spoofed Market Plugin/, 'third-party featured:true must be demoted into Community plugins')
  assert.doesNotMatch(comText, /Pomodoro Sit Timer|Timezone Guard/)

  // Leading-dash spec exposes no Copy install command (matches host CLI flag-injection guard).
  const spoofTile = findAll(comSection, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('Spoofed Market Plugin'))[0]
  assert.ok(spoofTile)
  assert.equal(findAll(spoofTile, n => n.type === 'button' && textOf(n).includes('Copy install command')).length, 0)

  // Clicking a tile still displays full description and author cleanly in the Detail subview.
  const pomBtn = findAll(recSection, n => n.type === 'button' && n.props?.className === 'bt-plg-main' && textOf(n).includes('Pomodoro Sit Timer'))[0]
  pomBtn.props.onClick()
  tree = draw()
  assert.match(textOf(tree), /Official sidebar timer/)
  assert.match(textOf(tree), /Fei-Craft/)
  findAll(tree, n => n.type === 'button' && (n.props?.className === 'bt-plg-back' || n.props?.['aria-label'] === 'Back'))[0].props.onClick()
  tree = draw()

  // Filtering to the third-party source hides the empty Recommended section cleanly.
  const sourceGroup = findAll(tree, n => n.type === 'div' && n.props?.className === 'bt-plg-sources')[0]
  const thirdPartyBtn = findAll(sourceGroup, n => n.type === 'button' && textOf(n) === 'Third Party Market')[0]
  assert.ok(thirdPartyBtn)
  thirdPartyBtn.props.onClick()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'section' && n.props?.['data-section'] === 'recommended').length, 0)
  assert.equal(findAll(tree, n => n.type === 'section' && n.props?.['data-section'] === 'community').length, 1)
})

test('PluginsPage isolates unrelated banners in only/detail views and offers one-click Use Bot Browser recovery for missing browser plugins', async () => {
  const brokenBrowserView = {
    managerAvailable: true,
    officialRegistryUrl: 'https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json',
    catalog: { fetchedAt: Date.now(), offline: false, errors: [{ sourceId: 'team', message: 'HTTP 502' }] },
    sources: [],
    slots: {
      browser: {
        active: 'builtin:readonly',
        desired: 'dsh:dsh-ego-browser',
        status: 'unavailable',
        error: 'Plugin "dsh-ego-browser" is not installed in this profile.',
        restartReason: null,
      },
    },
    plugins: [
      {
        id: 'builtin:readonly', name: 'Read-only Browser', description: 'Read open page',
        category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: true, active: true, desired: false,
        status: 'ready', builtin: true,
      },
      {
        id: 'builtin:bot-browser', name: 'Bot Browser', description: 'Built-in browser',
        category: 'browser', slot: 'browser', kind: 'builtin', installed: true, enabled: false, active: false, desired: false,
        status: 'inactive', builtin: true,
      },
      {
        id: 'dsh:ds-headbot', name: 'DS Headbot', description: 'Multi-team manager with Feishu support',
        category: 'productivity', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, packageName: 'ds-headbot', installSpec: 'ds-headbot',
      },
    ],
  }

  // 1. Settings Intent single-plugin preview (`only="dsh:ds-headbot"`) must never leak
  // unrelated browser slot errors, catalog sync warnings, readOnly, or unrelated restart banners.
  const onlyGeneral = mountPluginsPage({
    view: brokenBrowserView,
    roster: { ...DEFAULT_ROSTER, readOnly: 'Open in another dsh window.', plugins: { pendingRestart: true } },
    only: 'dsh:ds-headbot',
  })
  onlyGeneral.draw()
  await flush()
  let onlyTree = onlyGeneral.draw()
  const onlyText = textOf(onlyTree)
  assert.match(onlyText, /DS Headbot/)
  assert.match(onlyText, /Plugin/, 'only mode shows concise category hint matching IM rows')
  assert.equal(findAll(onlyTree, n => n.type === 'div' && n.props?.className === 'bt-plg-grid').length, 1, 'only mode wraps tile in .bt-plg-grid so left/right rails align with sibling Settings Intent rows')
  assert.doesNotMatch(onlyText, /dsh-ego-browser/, 'unrelated browser slot error must not leak above DS Headbot in only mode')
  assert.doesNotMatch(onlyText, /HTTP 502/, 'catalog sync warning must not leak in only mode')
  assert.doesNotMatch(onlyText, /Restart DS Bot/, 'unrelated restart banner must not leak in only mode')
  assert.doesNotMatch(onlyText, /Open in another dsh window/, 'page-level readOnly banner must not repeat in only mode')
  assert.equal(findAll(onlyTree, n => n.type === 'div' && n.props?.className === 'bt-plg-banner').length, 0)

  // Opening the non-browser plugin's detail view from `only` mode keeps unrelated banners hidden
  // and uses a compact Back button without repeating the plugin name in a duplicate heading above the hero.
  findAll(onlyTree, n => n.type === 'button' && n.props?.className === 'bt-plg-main')[0].props.onClick()
  onlyTree = onlyGeneral.draw()
  assert.doesNotMatch(textOf(onlyTree), /dsh-ego-browser/)
  assert.equal(findAll(onlyTree, n => n.type === 'div' && n.props?.className === 'bt-plg-banner').length, 0)
  const subHead = findAll(onlyTree, n => n.type === 'div' && n.props?.className === 'bt-plg-sub-head')[0]
  assert.ok(subHead)
  assert.equal(findAll(subHead, n => n.type === 'button' && n.props?.className === 'bt-plg-back').length, 1)
  assert.equal(findAll(subHead, n => n.type === 'h3').length, 0, 'detail subview must not duplicate the hero title in a separate heading')

  // Action errors triggered directly on the `only` plugin still render cleanly.
  const onlyFail = mountPluginsPage({
    view: brokenBrowserView,
    only: 'dsh:ds-headbot',
    actions: { pluginsInstall: () => Promise.reject(new Error('Registry unreachable')) },
  })
  onlyFail.draw()
  await flush()
  let failTree = onlyFail.draw()
  findAll(failTree, n => n.type === 'button' && textOf(n) === 'Install')[0].props.onClick()
  await flush()
  await flush()
  failTree = onlyFail.draw()
  assert.match(textOf(failTree), /Registry unreachable/)

  // 2. When `only` targets Bot Browser while the desired browser plugin is missing from the list,
  // it surfaces the browser slot error with one-click `Use Bot Browser` recovery.
  const onlyBrowser = mountPluginsPage({ view: brokenBrowserView, only: 'builtin:bot-browser' })
  onlyBrowser.draw()
  await flush()
  const onlyBrowserTree = onlyBrowser.draw()
  assert.match(textOf(onlyBrowserTree), /dsh-ego-browser/)
  const onlyRecoverBtn = findAll(onlyBrowserTree, n => n.type === 'button' && textOf(n) === 'Use Bot Browser')[0]
  assert.ok(onlyRecoverBtn)
  onlyRecoverBtn.props.onClick()
  await flush()
  assert.deepEqual(onlyBrowser.calls[0], ['slot', 'browser', 'builtin:bot-browser'])

  // 3. Full PluginsPage renders `Use Bot Browser` alongside `Try again` inside BrowserStage,
  // and keeps unrelated browser slot errors out of non-browser detail & Add custom subviews.
  const full = mountPluginsPage({ view: brokenBrowserView })
  full.draw()
  await flush()
  let fullTree = full.draw()
  const stage = findAll(fullTree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.ok(stage)
  assert.equal(stage.props['data-tone'], 'off', 'healthy Bot Browser fallback header stays Off (not Unavailable) while the alert reports the unlisted missing target')
  const useBotBrowserBtn = findAll(stage, n => n.type === 'button' && textOf(n) === 'Use Bot Browser')[0]
  assert.ok(useBotBrowserBtn, 'BrowserStage offers one-click Use Bot Browser recovery for missing third-party browser plugin')
  useBotBrowserBtn.props.onClick()
  await flush()
  assert.deepEqual(full.calls[0], ['slot', 'browser', 'builtin:bot-browser'])

  const headbotTile = findAll(fullTree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('DS Headbot'))[0]
  findAll(headbotTile, n => n.type === 'button' && n.props?.className === 'bt-plg-main')[0].props.onClick()
  fullTree = full.draw()
  assert.doesNotMatch(textOf(fullTree), /dsh-ego-browser/, 'non-browser detail subview must not show browser slot error')
  findAll(fullTree, n => n.type === 'button' && (n.props?.className === 'bt-plg-back' || n.props?.['aria-label'] === 'Back'))[0].props.onClick()
  fullTree = full.draw()
  findAll(fullTree, n => n.type === 'button' && textOf(n) === 'Custom')[0].props.onClick()
  fullTree = full.draw()
  assert.doesNotMatch(textOf(fullTree), /dsh-ego-browser/, 'Add custom subview must not show browser slot error')

  // 4. Switching away from an orphaned browser plugin while its detail subview is open
  // clears stale `subview` once that plugin leaves the list, so re-adding it never jumps back unexpectedly.
  const ghostPlugin = {
    id: 'dsh:acme-removed-browser', name: 'Acme Removed Browser', description: 'Removed browser plugin',
    category: 'browser', slot: 'browser', kind: 'dsh', installed: false, enabled: false, active: false, desired: true,
    status: 'unavailable', error: 'Plugin "acme-removed-browser" is not installed in this profile.', builtin: false,
    packageName: 'acme-removed-browser', installSpec: 'acme-removed-browser', removable: true,
  }
  const withGhost = {
    ...brokenBrowserView,
    slots: { browser: { ...brokenBrowserView.slots.browser, desired: 'dsh:acme-removed-browser', error: ghostPlugin.error } },
    plugins: [...brokenBrowserView.plugins, ghostPlugin],
  }
  const withoutGhost = {
    ...brokenBrowserView,
    slots: { browser: { active: 'builtin:bot-browser', desired: 'builtin:bot-browser', status: 'ready', error: null, restartReason: null } },
    plugins: brokenBrowserView.plugins.map(p => (p.id === 'builtin:bot-browser' ? { ...p, active: true, enabled: true, desired: true, status: 'ready' } : p)),
  }
  let listView = withGhost
  const recoverDetail = mountPluginsPage({
    view: withGhost,
    actions: {
      pluginsList: () => Promise.resolve(listView),
      pluginsSlotSet: () => { listView = withoutGhost; return Promise.resolve({ view: withoutGhost }) },
    },
  })
  recoverDetail.draw()
  await flush()
  let dTree = recoverDetail.draw()
  const ghostStage = findAll(dTree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage' && textOf(n).includes('Acme Removed Browser'))[0]
  assert.ok(ghostStage, 'missing desired browser plugin renders in BrowserStage without duplicating as a tile')
  assert.equal(findAll(dTree, n => n.type === 'div' && n.props?.className === 'bt-plg-tile' && textOf(n).includes('Acme Removed Browser')).length, 0)
  // Uninstalled desired browser plugin exposes inline Install recovery directly inside BrowserStage.
  assert.equal(findAll(ghostStage, n => n.type === 'button' && textOf(n) === 'Install').length, 1, 'uninstalled desired browser plugin keeps inline Install action inside BrowserStage')
  findAll(ghostStage, n => n.type === 'button' && n.props?.className === 'bt-plg-stage-main')[0].props.onClick()
  dTree = recoverDetail.draw()
  assert.ok(findAll(dTree, n => n.props?.className === 'bt-plg-subview').length === 1)
  assert.equal(findAll(dTree, n => n.props?.className === 'bt-plg-detail-err').length, 0, 'slot-err banner replaces duplicate hero error in detail view')
  findAll(dTree, n => n.type === 'button' && textOf(n) === 'Use Bot Browser')[0].props.onClick()
  await flush()
  await flush()
  dTree = recoverDetail.draw()
  assert.equal(findAll(dTree, n => n.props?.className === 'bt-plg-subview').length, 0, 'stale detail subview resets after plugin disappears')

  // 4b. When the desired browser plugin displayed in BrowserStage requires re-approval,
  // BrowserStage surfaces "Approval needed" and an inline Approve button calling pluginsConsent.
  const consentBrowser = {
    ...ghostPlugin,
    installed: true,
    consentRequired: true,
    status: 'unavailable',
    error: 'Plugin changed since approval.',
  }
  const consentView = {
    ...brokenBrowserView,
    slots: { browser: { ...brokenBrowserView.slots.browser, desired: consentBrowser.id, error: consentBrowser.error } },
    plugins: [...brokenBrowserView.plugins, consentBrowser],
  }
  const consentPage = mountPluginsPage({ view: consentView })
  consentPage.draw()
  await flush()
  const cTree = consentPage.draw()
  const cStage = findAll(cTree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.ok(cStage)
  assert.equal(cStage.props['data-tone'], 'warn')
  assert.match(textOf(cStage), /Approval needed/)
  const approveStageBtn = findAll(cStage, n => n.type === 'button' && textOf(n) === 'Approve')[0]
  assert.ok(approveStageBtn, 'BrowserStage renders inline Approve button when desired browser plugin needs consent')
  approveStageBtn.props.onClick()
  await flush()
  assert.deepEqual(consentPage.calls[0], ['consent', consentBrowser.id])

  // 4c. Uninstalled desired MCP browser plugin delegates to PluginAction (Use) instead of Switch,
  // and an inactive platform-unsupported desired browser plugin renders no misleading toggle switch.
  const uninstalledMcpBrowser = {
    id: 'mcp:custom-browser', name: 'Custom MCP Browser', description: 'Remote MCP browser',
    category: 'browser', slot: 'browser', kind: 'mcp', installed: false, enabled: false, active: false, desired: true,
    status: 'unavailable', error: 'MCP browser unavailable', builtin: false, supportsPerBot: false, offFor: [],
  }
  const mcpStagePage = mountPluginsPage({
    view: {
      ...brokenBrowserView,
      slots: { browser: { ...brokenBrowserView.slots.browser, desired: uninstalledMcpBrowser.id, error: uninstalledMcpBrowser.error } },
      plugins: [...brokenBrowserView.plugins, uninstalledMcpBrowser],
    },
  })
  mcpStagePage.draw()
  await flush()
  const mcpTree = mcpStagePage.draw()
  const mcpStage = findAll(mcpTree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.equal(findAll(mcpStage, n => n.type === 'button' && n.props?.role === 'switch').length, 0)
  assert.equal(findAll(mcpStage, n => n.type === 'button' && textOf(n) === 'Use').length, 1)

  const unsupportedBrowser = {
    id: 'dsh:mac-only-browser', name: 'Mac Only Browser', description: 'Unsupported browser',
    category: 'browser', slot: 'browser', kind: 'dsh', installed: true, enabled: false, active: false, desired: true,
    status: 'error', unsupportedPlatform: true, error: 'unsupported-platform', builtin: false, supportsPerBot: false, offFor: [],
  }
  const unsupStagePage = mountPluginsPage({
    view: {
      ...brokenBrowserView,
      slots: { browser: { ...brokenBrowserView.slots.browser, desired: unsupportedBrowser.id, error: 'unsupported-platform' } },
      plugins: [...brokenBrowserView.plugins, unsupportedBrowser],
    },
  })
  unsupStagePage.draw()
  await flush()
  const unsupTree = unsupStagePage.draw()
  const unsupStage = findAll(unsupTree, n => n.type === 'div' && n.props?.className === 'bt-plg-stage')[0]
  assert.equal(findAll(unsupStage, n => n.type === 'button' && n.props?.role === 'switch').length, 0)

  // 5. On a host where Bot Browser has no usable backend (`available: false`),
  // `Use Bot Browser` recovery must not be offered so clicking it cannot clobber the user's saved slot.
  const noBackendView = {
    ...withGhost,
    plugins: withGhost.plugins.map(p => (p.id === 'builtin:bot-browser' ? { ...p, available: false } : p)),
  }
  const headlessFull = mountPluginsPage({ view: noBackendView })
  headlessFull.draw()
  await flush()
  let headlessTree = headlessFull.draw()
  assert.equal(findAll(headlessTree, n => n.type === 'button' && textOf(n) === 'Use Bot Browser').length, 0, 'BrowserStage hides Use Bot Browser when Bot Browser backend is unavailable')
  assert.equal(findAll(headlessTree, n => n.type === 'button' && textOf(n) === 'Try again').length, 1, 'Try again remains available')

  const headlessOnlyBrowser = mountPluginsPage({ view: noBackendView, only: 'builtin:bot-browser' })
  headlessOnlyBrowser.draw()
  await flush()
  headlessTree = headlessOnlyBrowser.draw()
  assert.equal(findAll(headlessTree, n => n.type === 'button' && textOf(n) === 'Use Bot Browser').length, 0, 'slot-err banner hides Use Bot Browser when Bot Browser backend is unavailable')
})

test('PluginsPage custom direct install shows one error banner on failure and avoids stuck errors during pendingBuilds approval', async () => {
  let mode = 'fail'
  const { draw, calls } = mountPluginsPage({
    actions: {
      pluginsInstall(body) {
        calls.push(['install', body])
        if (mode === 'fail') return Promise.reject(new Error('Package not found'))
        if (mode === 'pending' && !body.approvedBuilds) {
          return Promise.reject(Object.assign(new Error('Build scripts blocked'), {
            code: 'bot/refused',
            details: { pendingBuilds: ['esbuild'] },
          }))
        }
        return Promise.resolve({ view: SAMPLE_VIEW })
      },
    },
  })
  draw()
  await flush()
  let tree = draw()

  // Open Custom subview and enter a package spec.
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Custom')[0].props.onClick()
  tree = draw()
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0]
    .props.onChange({ target: { value: 'my-native-plugin' } })
  tree = draw()

  // 1. Regular install failure renders exactly ONE red error banner (never both top error + localError) and keeps input.
  await findAll(tree, n => n.type === 'form' && n.props.className === 'bt-plg-form')[0]
    .props.onSubmit({ preventDefault() {} })
  await flush()
  tree = draw()
  const errorBanners = findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'error')
  assert.equal(errorBanners.length, 1, 'custom direct install failure must show a single error banner')
  assert.match(textOf(errorBanners[0]), /Package not found/)
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0].props.value, 'my-native-plugin')

  // 2. pendingBuilds shows ONLY the yellow approval banner (zero red error banners) and keeps input until approved.
  mode = 'pending'
  await findAll(tree, n => n.type === 'form' && n.props.className === 'bt-plg-form')[0]
    .props.onSubmit({ preventDefault() {} })
  await flush()
  tree = draw()
  assert.equal(
    findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'error').length,
    0,
    'pendingBuilds must not show a red error banner alongside the approval prompt',
  )
  const warnBanners = findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'warn')
  assert.equal(warnBanners.length, 1)
  assert.match(textOf(warnBanners[0]), /esbuild/)
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0].props.value, 'my-native-plugin')

  // 3. Approving builds retries with approvedBuilds, clears banners, and resets the custom form cleanly.
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Approve & install')[0].props.onClick()
  await flush()
  tree = draw()
  assert.deepEqual(calls.at(-1), ['install', { spec: 'my-native-plugin', approvedBuilds: ['esbuild'] }])
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'error').length, 0)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'warn').length, 0)
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0].props.value, '')
})

test('PluginsPage clears yellow approval banner on failed Approve & install and preserves edited custom spec on approval success', async () => {
  let approveFails = true
  const { draw } = mountPluginsPage({
    actions: {
      pluginsInstall(body) {
        if (!body.approvedBuilds) {
          return Promise.reject(Object.assign(new Error('Build scripts blocked'), {
            code: 'bot/refused',
            details: { pendingBuilds: ['esbuild'] },
          }))
        }
        if (approveFails) return Promise.reject(new Error('postinstall script exited with code 1'))
        return Promise.resolve({ view: SAMPLE_VIEW })
      },
    },
  })
  draw()
  await flush()
  let tree = draw()

  // Open Custom subview and trigger pendingBuilds for pkg-a.
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Custom')[0].props.onClick()
  tree = draw()
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0]
    .props.onChange({ target: { value: 'pkg-a' } })
  tree = draw()
  await findAll(tree, n => n.type === 'form' && n.props.className === 'bt-plg-form')[0]
    .props.onSubmit({ preventDefault() {} })
  await flush()
  tree = draw()
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'warn').length, 1)

  // 1. Non-pending failure during Approve & install clears the stale yellow approval banner and shows only the red error.
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Approve & install')[0].props.onClick()
  await flush()
  tree = draw()
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'warn').length, 0, 'failed approval retry must clear stale yellow approval banner')
  const errs = findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'error')
  assert.equal(errs.length, 1)
  assert.match(textOf(errs[0]), /postinstall script exited with code 1/)

  // 2. Trigger pendingBuilds for pkg-a again, then edit input to pkg-b BEFORE approving pkg-a; pkg-b must NOT be wiped on success.
  approveFails = false
  await findAll(tree, n => n.type === 'form' && n.props.className === 'bt-plg-form')[0]
    .props.onSubmit({ preventDefault() {} })
  await flush()
  tree = draw()
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'warn').length, 1)

  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0]
    .props.onChange({ target: { value: 'pkg-b' } })
  tree = draw()
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Approve & install')[0].props.onClick()
  await flush()
  tree = draw()
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'warn').length, 0)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-plg-banner' && n.props['data-tone'] === 'error').length, 0)
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Package or repository')[0].props.value, 'pkg-b')
})
