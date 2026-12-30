import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/about.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => 'dv-id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  Fragment: 'fragment',
  useState: initial => [initial, () => {}],
  useEffect: () => {},
  useRef: current => ({ current }),
  useLayoutEffect: () => {},
}
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, URL, URLSearchParams, setTimeout, clearTimeout,
  require: (name) => {
    if (name === 'react') return react
    return {}
  },
})
const { AboutPage, VersionRollbackDialog, ownAppRow } = module.exports

// The DS Bot row in Settings → About, with the row's hint and its buttons' text, class
// and clicks. `update` is the value the update source holds.
function page(update) {
  const calls = []
  const actions = new Proxy({ repoStars: async () => null }, {
    get: (target, name) => target[name] ?? ((...args) => calls.push(args.length > 0 ? [name, ...args] : name)),
  })
  const run = promise => Promise.resolve(promise)
  const tree = AboutPage({ useUpdate: select => select(update), actions, run, Section: 'section', Row: 'row', Switch: 'switch' })
  const find = (node, pick) => (Array.isArray(node) ? node.flatMap(one => find(one, pick))
    : node && typeof node === 'object' ? [...pick(node), ...find(node.children, pick)] : [])
  const [row] = find(tree, node => (node.props?.label === 'DS Bot' ? [node] : []))
  const [autoRow] = find(tree, node => (node.props?.label === 'Automatic updates' ? [node] : []))
  const [autoSwitch] = find(autoRow?.children ?? [], node => (node.type === 'switch' ? [node] : []))
  const [channelRow] = find(tree, node => (node.props?.label === 'Update channel' ? [node] : []))
  const [channelSelect] = find(channelRow?.children ?? [], node => (typeof node.type === 'function' && Array.isArray(node.props?.options) ? [node] : []))
  const buttons = find(row?.children ?? [], node => (node.type === 'button' ? [node] : []))
  return {
    hint: row?.props?.hint,
    hasRow: Boolean(row),
    buttons: buttons.map(node => ({ text: node.children[0], className: node.props.className, click: () => node.props.onClick() })),
    autoSwitch: autoSwitch ? { on: autoSwitch.props.on, toggle: next => autoSwitch.props.onChange(next) } : null,
    channelSelect: channelSelect
      ? {
          value: channelSelect.props.value,
          options: Array.from(channelSelect.props.options, opt => ({ value: opt.value, label: opt.label })),
          select: next => channelSelect.props.onChange(next),
        }
      : null,
    calls,
  }
}

// 公开#499: in the desktop app the DS Bot row shows the app's own update state.
test('the app update states set the DS Bot row\'s hint and button', () => {
  const cases = [
    [{ phase: 'idle', autoUpdate: false }, 'Automatic updates are off.',
      [{ text: 'Check for updates', className: 'bt-soft bt-soft-sm', action: 'checkOwnApp' }]],
    [{ phase: 'checking', autoUpdate: true }, 'Checking for updates…', []],
    [{ phase: 'current', autoUpdate: true }, 'Up to date', [{ text: 'Check for updates', className: 'bt-soft bt-soft-sm', action: 'checkOwnApp' }]],
    [{ phase: 'downloading', version: '0.2.2', autoUpdate: true }, 'Downloading 0.2.2…', []],
    [{ phase: 'downloaded', version: '0.2.2', autoUpdate: true, autoInstall: true }, '0.2.2 is ready; it installs when you restart',
      [{ text: 'Restart to update', className: 'bt-fb-primary', action: 'installOwnApp' }]],
    [{ phase: 'downloaded', version: '0.2.2', autoUpdate: false, autoInstall: false }, '0.2.2 is ready',
      [{ text: 'Restart to update', className: 'bt-fb-primary', action: 'installOwnApp' }]],
    [{ phase: 'available', version: '0.2.2', canDownload: true, autoUpdate: false }, '0.2.2 is available',
      [{ text: 'Download', className: 'bt-soft bt-soft-sm', action: 'downloadOwnApp' }]],
    [{ phase: 'available', version: '0.2.2', page: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.2.2', autoUpdate: true }, '0.2.2 is available',
      [{ text: 'Download', className: 'bt-soft bt-soft-sm', action: 'openOwnApp' }]],
    [{ phase: 'failed', autoUpdate: true }, 'Could not check for updates.', [{ text: 'Check for updates', className: 'bt-soft bt-soft-sm', action: 'checkOwnApp' }]],
  ]
  for (const [ownApp, hint, buttons] of cases) {
    const view = page({ source: 'app', ownApp })
    assert.equal(view.hint, hint)
    assert.equal(view.buttons.length, buttons.length)
    assert.equal(view.autoSwitch?.on, ownApp.autoUpdate)
    for (const [index, expected] of buttons.entries()) {
      assert.equal(view.buttons[index].text, expected.text)
      assert.equal(view.buttons[index].className, expected.className)
      view.buttons[index].click()
      assert.deepEqual(view.calls, [expected.action])
      view.calls.length = 0
    }
  }
})

test('automatic updates switch calls setOwnAppAutoUpdate and stays hidden outside the app', () => {
  const onView = page({ source: 'app', ownApp: { phase: 'current', autoUpdate: true } })
  assert.equal(onView.autoSwitch?.on, true)
  onView.autoSwitch.toggle(false)
  assert.deepEqual(onView.calls, [['setOwnAppAutoUpdate', false]])

  const offView = page({ source: 'app', ownApp: { phase: 'idle', autoUpdate: false } })
  assert.equal(offView.autoSwitch?.on, false)
  offView.autoSwitch.toggle(true)
  assert.deepEqual(offView.calls, [['setOwnAppAutoUpdate', true]])

  const webView = page({ source: 'registry', checkedAt: Date.now(), latest: '0.2.1', ownApp: { phase: 'current', autoUpdate: true } })
  assert.equal(webView.autoSwitch, null)

  const legacyView = page({ source: 'app', ownApp: { phase: 'current' } })
  assert.equal(legacyView.autoSwitch, null)
})

test('update channel dropdown calls setOwnAppUpdateChannel and stays hidden outside the app', () => {
  const stableView = page({ source: 'app', ownApp: { phase: 'current', autoUpdate: true, channel: 'stable' } })
  assert.ok(stableView.channelSelect)
  assert.equal(stableView.channelSelect.value, 'stable')
  assert.deepEqual(stableView.channelSelect.options, [
    { value: 'stable', label: 'Stable' },
    { value: 'alpha', label: 'Alpha' },
  ])
  stableView.channelSelect.select('stable')
  assert.deepEqual(stableView.calls, [])
  stableView.channelSelect.select('alpha')
  assert.deepEqual(stableView.calls, [['setOwnAppUpdateChannel', 'alpha']])

  const alphaView = page({ source: 'app', ownApp: { phase: 'current', autoUpdate: true, channel: 'alpha' } })
  assert.equal(alphaView.channelSelect?.value, 'alpha')
  alphaView.channelSelect.select('stable')
  assert.deepEqual(alphaView.calls, [['setOwnAppUpdateChannel', 'stable']])

  const webView = page({ source: 'registry', checkedAt: Date.now(), latest: '0.4.6', ownApp: { phase: 'current', channel: 'alpha' } })
  assert.equal(webView.channelSelect, null)
})

test('without an app update state there is no empty DS Bot row', () => {
  for (const ownApp of [undefined, null, 'checking', {}]) {
    const view = page({ source: 'app', ownApp })
    assert.equal(view.hasRow, false)
    assert.deepEqual(view.buttons, [])
  }
})

test('an app update state is ignored outside the app', () => {
  const view = page({ source: 'registry', checkedAt: Date.now(), latest: '0.2.1', ownApp: { phase: 'downloaded', version: '0.2.2' } })
  assert.match(view.hint, /^Up to date · Checked /)
  assert.equal(view.buttons.length, 1)
  assert.equal(view.buttons[0].text, 'Check for updates')
})

test('ownAppRow maps each phase to its hint and button kind', () => {
  assert.equal(ownAppRow(null), null)
  assert.equal(ownAppRow('downloaded'), null)
  // The bundled module's realm has its own Object, so compare the fields.
  const checking = ownAppRow({ phase: 'checking' })
  assert.equal(checking.hint, 'Checking for updates…')
  assert.equal(checking.button, null)
  const downloaded = ownAppRow({ phase: 'downloaded', version: '0.2.2' })
  assert.equal(downloaded.hint, '0.2.2 is ready; it installs when you restart')
  assert.equal(downloaded.button, 'restart')
})

test('inlineFeedback hides the redundant Report a problem link row', () => {
  const find = (node, pick) => (Array.isArray(node) ? node.flatMap(one => find(one, pick))
    : node && typeof node === 'object' ? [...pick(node), ...find(node.children, pick)] : [])
  const actions = { repoStars: async () => null, openSettings() {} }
  const standalone = AboutPage({ useUpdate: s => s({}), actions, run: p => p, Section: 'section', Row: 'row' })
  const inline = AboutPage({ useUpdate: s => s({}), actions, run: p => p, Section: 'section', Row: 'row', inlineFeedback: true })
  assert.equal(find(standalone, n => (n.props?.label === 'Report a problem' ? [n] : [])).length, 1)
  assert.equal(find(inline, n => (n.props?.label === 'Report a problem' ? [n] : [])).length, 0)
})

test('ownAppRow and AboutPage handle version rollback states and visibility', () => {
  const dlNoPct = ownAppRow({ phase: 'downloading', version: '0.4.14', action: 'rollback' })
  assert.equal(dlNoPct.hint, 'Downloading 0.4.14…')
  assert.equal(dlNoPct.button, 'cancel-rollback')

  const dlWithPct = ownAppRow({ phase: 'downloading', version: '0.4.14', action: 'rollback', percent: 62 })
  assert.equal(dlWithPct.hint, 'Downloading 0.4.14… 62%')
  assert.equal(dlWithPct.button, 'cancel-rollback')

  const ready = ownAppRow({ phase: 'downloaded', version: '0.4.14', action: 'rollback', autoInstall: false })
  assert.equal(ready.hint, '0.4.14 is ready')
  assert.equal(ready.button, 'restart-rollback')

  const failed = ownAppRow({ phase: 'failed', version: '0.4.14', action: 'rollback' })
  assert.equal(failed.hint, 'Could not roll back to 0.4.14.')
  assert.equal(failed.button, 'check')

  const readyView = page({ source: 'app', current: '0.4.15', ownApp: { phase: 'downloaded', version: '0.4.14', action: 'rollback', autoInstall: false } })
  assert.deepEqual(readyView.buttons.map(b => b.text), ['Cancel', 'Restart to roll back'])
  readyView.buttons[0].click()
  readyView.buttons[1].click()
  assert.deepEqual(readyView.calls, ['cancelOwnAppRollback', 'installOwnApp'])

  const find = (node, pick) => (Array.isArray(node) ? node.flatMap(one => find(one, pick))
    : node && typeof node === 'object' ? [...pick(node), ...find(node.children, pick)] : [])
  const desktopActions = {
    repoStars: async () => null,
    listOwnAppVersions: async () => ({ supported: true, canInstall: true, versions: [] }),
    rollbackOwnApp: async () => {},
  }
  const desktopTree = AboutPage({
    useUpdate: s => s({ source: 'app', current: '0.4.15', ownApp: { phase: 'current', autoUpdate: true, channel: 'stable' } }),
    actions: desktopActions, run: p => p, Section: 'section', Row: 'row', Switch: 'switch',
  })
  assert.equal(find(desktopTree, n => (n.props?.label === 'Roll back version' ? [n] : [])).length, 1)

  const legacyShellTree = AboutPage({
    useUpdate: s => s({ source: 'app', current: '0.4.15', ownAppCanRollback: false, ownApp: { phase: 'current', autoUpdate: true, channel: 'stable' } }),
    actions: desktopActions, run: p => p, Section: 'section', Row: 'row', Switch: 'switch',
  })
  assert.equal(find(legacyShellTree, n => (n.props?.label === 'Roll back version' ? [n] : [])).length, 0)

  const pluginActions = {
    repoStars: async () => null,
    listUpdateVersions: async () => ({ supported: true, canInstall: true, versions: [] }),
    rollbackUpdate: async () => {},
  }
  const registryTree = AboutPage({
    useUpdate: s => s({ source: 'registry', current: '0.4.15', phase: 'idle' }),
    actions: pluginActions, run: p => p, Section: 'section', Row: 'row',
  })
  assert.equal(find(registryTree, n => (n.props?.label === 'Roll back version' ? [n] : [])).length, 1)

  const pathTree = AboutPage({
    useUpdate: s => s({ source: 'path', current: '0.4.15', phase: 'idle' }),
    actions: pluginActions, run: p => p, Section: 'section', Row: 'row',
  })
  assert.equal(find(pathTree, n => (n.props?.label === 'Roll back version' ? [n] : [])).length, 0)

  const branchGitTree = AboutPage({
    useUpdate: s => s({ source: 'git', rollbackSupported: false, current: '0.4.15', phase: 'idle' }),
    actions: pluginActions, run: p => p, Section: 'section', Row: 'row',
  })
  assert.equal(find(branchGitTree, n => (n.props?.label === 'Roll back version' ? [n] : [])).length, 0)

  const rollbackPlugin = page({ source: 'registry', current: '0.4.15', phase: 'installing', action: 'rollback', targetVersion: '0.4.14' })
  assert.equal(rollbackPlugin.hint, 'Rolling back DS Bot…')
  assert.equal(rollbackPlugin.buttons[0].text, 'Rolling back…')

  // Failed plugin rollback when a newer update is also available keeps rollback retry AND exposes forward Update.
  const failedPluginRollback = page({
    source: 'registry',
    current: '0.4.14',
    latest: '0.4.15',
    available: true,
    phase: 'failed',
    action: 'rollback',
    targetVersion: '0.4.13',
    error: 'network error',
  })
  assert.equal(failedPluginRollback.hint, 'The rollback did not finish: network error')
  assert.deepEqual(failedPluginRollback.buttons.map(b => b.text), ['Try again', 'Update'])
  failedPluginRollback.buttons[0].click()
  failedPluginRollback.buttons[1].click()
  assert.deepEqual(failedPluginRollback.calls, [['rollbackUpdate', '0.4.13'], 'installUpdate'])

  const failedRollbackOnly = page({
    source: 'registry',
    current: '0.4.14',
    available: false,
    phase: 'failed',
    action: 'rollback',
    targetVersion: '0.4.13',
    error: 'network error',
  })
  assert.deepEqual(failedRollbackOnly.buttons.map(b => b.text), ['Try again'])
  failedRollbackOnly.buttons[0].click()
  assert.deepEqual(failedRollbackOnly.calls, [['rollbackUpdate', '0.4.13']])

  const failedRollbackNoTargetWithUpdate = page({
    source: 'registry',
    current: '0.4.14',
    latest: '0.4.15',
    available: true,
    phase: 'failed',
    action: 'rollback',
    error: 'network error',
  })
  assert.deepEqual(failedRollbackNoTargetWithUpdate.buttons.map(b => b.text), ['Update'])
  failedRollbackNoTargetWithUpdate.buttons[0].click()
  assert.deepEqual(failedRollbackNoTargetWithUpdate.calls, ['installUpdate'])

  const failedRollbackNoTarget = page({
    source: 'registry',
    current: '0.4.14',
    available: false,
    phase: 'failed',
    action: 'rollback',
    error: 'network error',
  })
  assert.deepEqual(failedRollbackNoTarget.buttons.map(b => b.text), ['Check for updates'])
  failedRollbackNoTarget.buttons[0].click()
  assert.deepEqual(failedRollbackNoTarget.calls, ['checkUpdate'])

  assert.equal(typeof VersionRollbackDialog, 'function')
})

test('VersionRollbackDialog catches synchronous loadVersions errors and ignores confirm clicks during closing animation', async () => {
  const states = []
  const refs = []
  const effects = []
  let stateCursor = 0
  let refCursor = 0
  let effectCursor = 0
  const statefulReact = {
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value,
    useMemo: make => make(),
    useCallback: fn => fn,
    useId: () => 'dv-id',
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: 'fragment',
    useState: (initial) => {
      const idx = stateCursor++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      const set = (next) => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }
      return [states[idx], set]
    },
    useRef: (initial) => {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    useEffect: (fn, deps) => {
      const idx = effectCursor++
      const prev = effects[idx]
      const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        const cleanup = fn()
        effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
      }
    },
    useLayoutEffect: () => {},
  }
  const statefulMod = { exports: {} }
  const timers = []
  runInNewContext(bundle.outputFiles[0].text, {
    module: statefulMod,
    exports: statefulMod.exports,
    URL,
    URLSearchParams,
    setTimeout: (fn, ms) => { const handle = { fn, ms, cleared: false }; timers.push(handle); return handle },
    clearTimeout: (handle) => { if (handle) handle.cleared = true },
    require: name => (name === 'react' ? statefulReact : {}),
  })
  const StatefulDialog = statefulMod.exports.VersionRollbackDialog
  const render = (props) => {
    stateCursor = 0
    refCursor = 0
    effectCursor = 0
    return StatefulDialog(props)
  }
  const find = (node, pick) => (Array.isArray(node) ? node.flatMap(one => find(one, pick))
    : node && typeof node === 'object' ? [...pick(node), ...find(node.children, pick)] : [])
  const textOf = node => (Array.isArray(node) ? node.map(textOf).join('')
    : node && typeof node === 'object' ? textOf(node.children) : String(node ?? ''))

  // 1. Synchronous throw in loadVersions enters inline error state instead of throwing uncaught.
  const syncProps = {
    open: true,
    current: '0.5.0',
    isDesktop: true,
    loadVersions: () => { throw new Error('boom') },
    onSelectVersion: async () => {},
    onClose: () => {},
  }
  assert.doesNotThrow(() => render(syncProps))
  await new Promise(resolve => setImmediate(resolve))
  const errorTree = render(syncProps)
  const alerts = find(errorTree, n => (n.props?.error ? [n.props.error] : []))
  assert.deepEqual(Array.from(alerts), ['Could not load previous versions.'])

  // Reset hook slots for interactive confirm linger scenario.
  states.length = 0
  refs.length = 0
  effects.length = 0
  const selected = []
  const listProps = {
    open: true,
    current: '0.5.0',
    isDesktop: true,
    loadVersions: async () => ({
      supported: true,
      canInstall: true,
      versions: [
        { version: '0.4.15', prerelease: false, canInstall: true },
        { version: '0.4.16-alpha.1', prerelease: true, canInstall: true },
      ],
    }),
    onSelectVersion: async (item) => { selected.push(item.version) },
    onClose: () => {},
  }
  render(listProps)
  await new Promise(resolve => setImmediate(resolve))
  const loadedTree = render(listProps)

  // Choice options pass pre-translated labels with translate: false to avoid double translation.
  const [choiceNode] = find(loadedTree, n => (Array.isArray(n.props?.options) && n.props?.className === 'bt-rb-seg' ? [n] : []))
  assert.ok(choiceNode, 'Stable/Alpha Choice control should render when both channels exist')
  assert.equal(choiceNode.props.translate, false)
  assert.deepEqual(Array.from(choiceNode.props.options, opt => Array.from(opt)), [['stable', 'Stable'], ['alpha', 'Alpha']])

  // Pick 0.4.15 -> opens confirm dialog -> click Cancel -> enters 160ms closing linger.
  const [pickBtn] = find(loadedTree, n => (n.type === 'button' && textOf(n) === 'Roll back' ? [n] : []))
  assert.ok(pickBtn)
  pickBtn.props.onClick()
  const confirmTree = render(listProps)
  const confirmDialog = confirmTree[1]
  assert.equal(confirmDialog?.props?.open, true)
  const [cancelBtn, goBtn] = confirmDialog.props.footer
  assert.equal(cancelBtn.props.disabled, false)
  assert.equal(goBtn.props.disabled, false)

  // Cancel sets confirmItem = null while useLinger keeps confirm dialog mounted for 160ms exit fade.
  cancelBtn.props.onClick()
  const closingTree = render(listProps)
  const closingDialog = closingTree[1]
  assert.equal(closingDialog?.props?.open, false)
  assert.equal(closingDialog?.props?.leaving, true)
  const [closingCancel, closingGo] = closingDialog.props.footer
  assert.equal(closingCancel.props.disabled, true, 'Cancel button must be disabled during closing animation')
  assert.equal(closingGo.props.disabled, true, 'Roll back button must be disabled during closing animation')
  // Even if onClick is invoked programmatically during closing animation, handleConfirm must ignore it.
  closingGo.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(selected, [], 'cancelled rollback must not start during 160ms closing linger')
})

test('Official notices toggle and Announcements row wire to roster.announcements', () => {
  const find = (node, pick) => (Array.isArray(node) ? node.flatMap(one => find(one, pick))
    : node && typeof node === 'object' ? [...pick(node), ...find(node.children, pick)] : [])
  const calls = []
  const actions = {
    repoStars: async () => null,
    openAnnouncements: () => calls.push('openAnnouncements'),
    setAnnouncementsEnabled: next => calls.push(['setAnnouncementsEnabled', next]),
  }
  const tree = AboutPage({
    useUpdate: s => s({}),
    roster: { announcements: { enabled: true, disabledByEnv: null, pending: [{ id: 'n1' }] } },
    actions,
    run: p => p,
    Section: 'section',
    Row: 'row',
    Switch: 'switch',
  })
  const [toggleRow] = find(tree, n => (n.props?.label === 'Official notices' ? [n] : []))
  const [toggle] = find(toggleRow?.children ?? [], n => (n.type === 'switch' ? [n] : []))
  assert.equal(toggle?.props?.on, true)
  assert.equal(toggle?.props?.disabled, false)
  toggle.props.onChange(false)

  const [anRow] = find(tree, n => (n.props?.label === 'Announcements' ? [n] : []))
  const [openBtn] = find(anRow?.children ?? [], n => (n.type === 'button' ? [n] : []))
  assert.equal(openBtn?.children?.[0], 'Open (1)')
  openBtn.props.onClick()
  assert.deepEqual(calls, [['setAnnouncementsEnabled', false], 'openAnnouncements'])

  const envTree = AboutPage({
    useUpdate: s => s({}),
    roster: { announcements: { enabled: true, disabledByEnv: 'DS_BOT_ANNOUNCEMENTS_DISABLED', pending: [] } },
    actions,
    run: p => p,
    Section: 'section',
    Row: 'row',
    Switch: 'switch',
  })
  const [envRow] = find(envTree, n => (n.props?.label === 'Official notices' ? [n] : []))
  const [envToggle] = find(envRow?.children ?? [], n => (n.type === 'switch' ? [n] : []))
  assert.equal(envRow?.props?.hint, 'Turned off by DS_BOT_ANNOUNCEMENTS_DISABLED.')
  assert.equal(envToggle?.props?.on, false)
  assert.equal(envToggle?.props?.disabled, true)
})
