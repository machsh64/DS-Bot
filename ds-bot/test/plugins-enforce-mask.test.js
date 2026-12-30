// Regression coverage for enforceBundleGateAlignment()'s restart-required path.
//
// A kill-list revocation / consent drift that DSH can only apply after a restart must
// still mask the bundle's tools for every Bot immediately: record the pending restart,
// persist the bundle's known tool prefixes / captured tool names, and reapply masks.
// When the approval is restored and the auto re-enable succeeds, that knowledge must be
// cleared and the masks reapplied again.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime, defineBotPlugin, defineBrowserProvider } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEMP_ROOT = process.env.DSBOT_LAB_TMP || tmpdir()

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(TEMP_ROOT, prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function startRuntime({ state, config = {}, services = {}, home: existingHome = null } = {}) {
  const home = existingHome ?? mkdtempSync(join(TEMP_ROOT, 'ds-bot-enforce-mask-home-'))
  const ownsHome = !existingHome
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    ownWindow: true,
    pluginFetch: config.pluginFetch ?? (async () => { throw new Error('offline in test') }),
    ...config,
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    if (ownsHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, stop, home }
}

function pluginState(plugins = {}) {
  return {
    version: 1,
    mainBotIds: ['bot-1'],
    bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
    rooms: {},
    plugins: {
      slots: { browser: 'builtin:bot-browser' },
      enabled: {},
      offFor: {},
      custom: {},
      snapshots: {},
      sources: [],
      knownPrefixes: {},
      knownTools: {},
      bundleTools: {},
      consent: {},
      ...plugins,
    },
  }
}

function makeBundle(name, dir, enabled = true) {
  return {
    name,
    official: false,
    availability: 'profile',
    version: '1.0.0',
    source: `link:${dir}`,
    installed: true,
    enabled,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
  }
}

function makePluginManager(bundles, calls, options = {}) {
  const map = new Map(bundles.map(bundle => [bundle.name, { ...bundle }]))
  const pm = {
    _bundles: map,
    async listBundles() { return [...map.values()].map(bundle => ({ ...bundle })) },
    async setBundleEnabled(name, enabled) {
      calls.push([name, enabled])
      const bundle = map.get(name)
      if (!enabled) {
        const disableApp = typeof options.disableApplication === 'function'
          ? options.disableApplication(name)
          : (options.disableApplication ?? 'restart-required')
        if (bundle) bundle.enabled = false
        if (disableApp === 'applied') {
          return { changed: true, application: 'applied', stage: 'disable', target: name, enabled }
        }
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'disable', target: name, enabled }
      }
      const enableApp = typeof options.enableApplication === 'function'
        ? options.enableApplication(name)
        : (options.enableApplication ?? 'applied')
      if (enableApp === 'overridden') {
        return { changed: false, application: 'overridden', stage: 'enable', target: name, enabled: bundle?.enabled ?? false }
      }
      if (bundle) bundle.enabled = true
      if (enableApp === 'restart-required') {
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: name, enabled }
      }
      options.onEnable?.(name)
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  if (options.installBundle) {
    pm.installBundle = async (spec, opts = {}) => options.installBundle(spec, opts, map, calls)
  }
  if (options.updateBundle) {
    pm.updateBundle = async (name, version) => options.updateBundle(name, version, map, calls)
  }
  if (options.removeBundle) {
    pm.removeBundle = async (name) => options.removeBundle(name, map, calls)
  }
  return pm
}

function spyReapply(rt) {
  const original = rt.reapplyToolMasks
  const spy = { calls: 0 }
  rt.reapplyToolMasks = (...args) => {
    spy.calls += 1
    return original?.(...args)
  }
  return spy
}

test('enforceBundleGateAlignment masks a kill-listed restart-required bundle immediately', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-kill-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')

  const bundles = [makeBundle('prefix-kill-pkg', dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        'dsh:prefix-kill-pkg': {
          id: 'dsh:prefix-kill-pkg',
          name: 'Prefix Kill Plugin',
          kind: 'dsh',
          toolPrefixes: ['killpfx_', 'killpfx-'],
          install: { packageName: 'prefix-kill-pkg', spec: `link:${dir}` },
        },
      },
      bundleTools: { 'prefix-kill-pkg': ['captured_kill_tool'] },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:prefix-kill-pkg', reason: 'kill-list regression test' }],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const reapply = spyReapply(h.rt)
  // Refresh the catalog so its embedded kill list is applied before enforcement.
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [['prefix-kill-pkg', false]], 'kill-listed bundle must be disabled in the profile')
  assert.deepEqual(h.rt.state.plugins.knownPrefixes['prefix-kill-pkg'], ['killpfx_', 'killpfx-'])
  assert.deepEqual(h.rt.state.plugins.knownTools['prefix-kill-pkg'], ['captured_kill_tool'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'restart-required disable must be visible in pendingRestart')
  assert.ok(reapply.calls >= 1, 'rt.reapplyToolMasks() must run so tool masks take effect immediately')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'killpfx_open'), true, 'prefixed tools must be blocked before restart')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'captured_kill_tool'), true, 'captured exact tools must be blocked before restart')

  const view = await h.rt.plugins.buildPluginsView()
  const item = view.plugins.find(entry => entry.id === 'dsh:prefix-kill-pkg')
  assert.ok(item)
  assert.equal(item.killed, true, 'killed security status must stay visible')
  assert.equal(item.status, 'killed', 'securityViewFields must keep precedence over restart-required')
  assert.equal(item.restartReason, 'no-hmr')
})

test('enforceBundleGateAlignment masks a consent-drifted restart-required bundle, then clears masks after auto re-enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-drift-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)

  // No toolPrefixes: a format:1 community bundle whose exact tool names were captured
  // at runtime into store.bundleTools.
  const bundles = [makeBundle('captured-tools-pkg', dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({ bundleTools: { 'captured-tools-pkg': ['community_workflow_run'] } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()

  await h.rt.reconcilePlugins()
  assert.equal(bundles[0].enabled, true, 'the first pass records a consent baseline instead of disabling')
  assert.ok(h.rt.state.plugins.consent['dsh:captured-tools-pkg']?.fingerprint, 'consent baseline must be recorded')
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)

  const reapply = spyReapply(h.rt)
  const reapplyBeforeDisable = reapply.calls
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [['captured-tools-pkg', false]])
  assert.deepEqual(h.rt.state.plugins.knownTools['captured-tools-pkg'], ['community_workflow_run'])
  assert.equal(h.rt.state.plugins.knownPrefixes['captured-tools-pkg'], undefined)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.ok(reapply.calls > reapplyBeforeDisable, 'reapplyToolMasks must be called after recording the restart-required disable')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'community_workflow_run'), true)

  const view = await h.rt.plugins.buildPluginsView()
  const item = view.plugins.find(entry => entry.id === 'dsh:captured-tools-pkg')
  assert.ok(item)
  assert.equal(item.consentRequired, true, 'consent drift status must stay visible')
  assert.equal(item.status, 'consent-required')
  assert.equal(item.restartReason, 'no-hmr')

  // Restore the original bytes so the earlier consent fingerprint matches again. The
  // auto re-enable branch returns `applied` and must clear the mask state.
  writeFileSync(join(dir, 'index.js'), original)
  const reapplyBeforeEnable = reapply.calls
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [['captured-tools-pkg', false], ['captured-tools-pkg', true]])
  assert.equal(bundles[0].enabled, true)
  assert.equal(h.rt.state.plugins.knownTools['captured-tools-pkg'], undefined)
  assert.equal(h.rt.state.plugins.knownPrefixes['captured-tools-pkg'], undefined)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'successful auto re-enable must clear pendingRestart')
  assert.ok(reapply.calls > reapplyBeforeEnable, 'reapplyToolMasks must be called after clearing the restart-required mask state')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'community_workflow_run'), false)
})

test('enforceBundleGateAlignment keeps masks when the auto re-enable still needs a restart', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-reenable-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)

  const bundles = [makeBundle('restart-enable-pkg', dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, { enableApplication: 'restart-required' })
  const h = startRuntime({
    state: pluginState({ bundleTools: { 'restart-enable-pkg': ['community_workflow_run'] } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()

  await h.rt.reconcilePlugins()
  assert.ok(h.rt.state.plugins.consent['dsh:restart-enable-pkg']?.fingerprint)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools['restart-enable-pkg'], ['community_workflow_run'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)

  writeFileSync(join(dir, 'index.js'), original)
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [['restart-enable-pkg', false], ['restart-enable-pkg', true]])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'restart-required re-enable is still pending a restart')
  assert.equal(h.rt.state.plugins.knownTools['restart-enable-pkg']?.[0], 'community_workflow_run', 'masks must stay until the restart completes')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'community_workflow_run'), true)

  const view = await h.rt.plugins.buildPluginsView()
  const item = view.plugins.find(entry => entry.id === 'dsh:restart-enable-pkg')
  assert.ok(item)
  assert.equal(item.status, 'restart-required')
  assert.equal(item.restartReason, 'no-hmr')
})

test('native browser live recovery clears the pending disable marker and stale tool masks', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-native-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'native-recover-pkg'
  const nativeId = 'ext:native-recover'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId}` } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  h.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId,
    name: 'Native Recover Browser',
    packageName: pkg,
    toolPrefixes: ['nativehelper_'],
    mount() { return { dispose() {} } },
  }))
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)

  const consentBefore = structuredClone(h.rt.state.plugins.consent)
  for (const record of Object.values(h.rt.state.plugins.consent)) record.fingerprint = 'stale-fingerprint'
  await h.rt.reconcilePlugins()
  assert.deepEqual(calls, [[pkg, false]])
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['nativehelper_'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), true)

  // Restore consent: the native slot branch re-enables the bundle live. The pending
  // marker and masks recorded by the enforcement disable must be cleared.
  for (const [key, record] of Object.entries(consentBefore)) Object.assign(h.rt.state.plugins.consent[key], record)
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [[pkg, false], [pkg, true]])
  assert.equal(bundles[0].enabled, true)
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'live enable must clear the pending disable marker')
  assert.equal(h.rt.state.plugins.knownPrefixes[pkg], undefined, 'live enable must clear the recorded tool prefixes')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), false)
})

test('a selected DSH browser bundle mounts again in the same reconcile after a live auto re-enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-slot-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'slotbrowser-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({
      slots: { browser: id },
      snapshots: {
        [id]: {
          id,
          name: 'Slot Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['slotbr_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id)
  assert.ok(h.rt.state.plugins.consent[id]?.fingerprint)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(calls, [[pkg, false]])
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['slotbr_'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)

  writeFileSync(join(dir, 'index.js'), original)
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [[pkg, false], [pkg, true]])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownPrefixes[pkg], undefined)
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id, 'the selected browser must remount after a live auto re-enable')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'slotbr_open'), false)
})

test('native browser restart-required recovery stays on builtin:readonly across grantPluginConsent and subsequent reconciles', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-native-restart-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'native-restart-pkg'
  const nativeId = 'ext:native-restart'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, { enableApplication: 'restart-required' })
  let mountCount = 0
  const h = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId}` } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  h.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId,
    name: 'Native Restart Browser',
    packageName: pkg,
    controlsPane: false,
    toolPrefixes: ['nativehelper_'],
    mount() {
      mountCount += 1
      return { dispose() {} }
    },
  }))
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)
  assert.equal(mountCount, 1)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), true, 'external browser hides read_browser while mounted')

  // Drift bytes so enforcement disables the backing bundle with restart-required.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(calls, [[pkg, false]])
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), true)

  // Approve consent: setBundleEnabled(true) flips bundle.enabled = true in profile
  // but returns restart-required. The slot must NOT prematurely mount the native
  // provider or hide builtin:readonly tools before the host restarts.
  const consentRes = await h.call('plugins-consent', { id: `provider:${nativeId}` })
  assert.equal(consentRes.ok, true)
  assert.deepEqual(calls, [[pkg, false], [pkg, true]])
  assert.equal(mountCount, 1, 'native provider must not remount before restart completes')
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false, 'read_browser must stay available on fallback')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), false, 'open_browser must stay available on fallback')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), true, 'native bundle tools stay masked until restart')
  assert.equal(consentRes.value.view.slots.browser.status, 'restart-required')
  assert.equal(consentRes.value.view.slots.browser.active, 'builtin:readonly')
  const nativeView = consentRes.value.view.plugins.find(p => p.id === nativeId)
  assert.equal(nativeView?.status, 'restart-required')
  assert.equal(nativeView?.restartReason, 'no-hmr')

  // A subsequent reconcilePlugins() before restart must keep the exact same barrier.
  await h.rt.reconcilePlugins()
  assert.equal(mountCount, 1)
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'nativehelper_open'), true)

  // Also verify direct consent restoration (without grantPluginConsent): first reconcile
  // re-enables with restart-required, second reconcile still keeps builtin:readonly active.
  const dir2 = tempDir(t, 'ds-bot-enforce-mask-native-restore-')
  const original2 = 'export const rev = 1\n'
  writeFileSync(join(dir2, 'index.js'), original2)
  const pkg2 = 'native-restore-pkg'
  const nativeId2 = 'ext:native-restore'
  const bundles2 = [makeBundle(pkg2, dir2, true)]
  const calls2 = []
  const pm2 = makePluginManager(bundles2, calls2, { enableApplication: 'restart-required' })
  let mountCount2 = 0
  const h2 = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId2}` } }),
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  h2.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId2,
    name: 'Native Restore Browser',
    packageName: pkg2,
    controlsPane: false,
    toolPrefixes: ['natres_'],
    mount() {
      mountCount2 += 1
      return { dispose() {} }
    },
  }))
  await h2.rt.reconcilePlugins()
  assert.equal(mountCount2, 1)

  writeFileSync(join(dir2, 'index.js'), 'export const rev = 2 // tampered\n')
  await h2.rt.reconcilePlugins()
  assert.deepEqual(calls2, [[pkg2, false]])
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // Restore original bytes so reconcileSlotInner triggers restart-required re-enable.
  writeFileSync(join(dir2, 'index.js'), original2)
  await h2.rt.reconcilePlugins()
  assert.deepEqual(calls2, [[pkg2, false], [pkg2, true]])
  assert.equal(mountCount2, 1)
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // Second reconcile sees bundle.enabled === true in profile + pendingRestartPackages:
  // must stay on builtin:readonly and keep read_browser/open_browser available.
  await h2.rt.reconcilePlugins()
  assert.equal(mountCount2, 1)
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'open_browser'), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'natres_open'), true)
})

test('application overridden never clears masks or mounts during enforceBundleGateAlignment and native recovery', async (t) => {
  // 1. Non-slot auto-recovery in enforceBundleGateAlignment()
  const dir1 = tempDir(t, 'ds-bot-enforce-mask-ov-auto-')
  const original1 = 'export const rev = 1\n'
  writeFileSync(join(dir1, 'index.js'), original1)
  const pkg1 = 'overridden-auto-pkg'
  const bundles1 = [makeBundle(pkg1, dir1, true)]
  const calls1 = []
  const pmOpts1 = { enableApplication: 'overridden' }
  const pm1 = makePluginManager(bundles1, calls1, pmOpts1)
  const h1 = startRuntime({
    state: pluginState({ bundleTools: { [pkg1]: ['ov_auto_tool'] } }),
    services: { pluginManager: pm1 },
  })
  t.after(h1.stop)
  await h1.rt.load()
  await h1.rt.reconcilePlugins()

  writeFileSync(join(dir1, 'index.js'), 'export const rev = 2 // tampered\n')
  await h1.rt.reconcilePlugins()
  assert.deepEqual(calls1, [[pkg1, false]])
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg1], ['ov_auto_tool'])
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'ov_auto_tool'), true)

  // Restore original bytes while DSH reports `overridden`: masks, pendingRestart, and
  // enforcementDisabled must all remain intact.
  writeFileSync(join(dir1, 'index.js'), original1)
  await h1.rt.reconcilePlugins()
  assert.deepEqual(calls1, [[pkg1, false], [pkg1, true]])
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true, 'overridden enable must not clear pendingRestart')
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg1], ['ov_auto_tool'], 'overridden enable must not clear knownTools')
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'ov_auto_tool'), true, 'overridden enable must keep tool blocked')

  // Once the override is lifted and DSH applies live enable, enforcementDisabled is
  // still present so recovery succeeds and clears masks.
  pmOpts1.enableApplication = 'applied'
  await h1.rt.reconcilePlugins()
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h1.rt.state.plugins.knownTools[pkg1], undefined)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'ov_auto_tool'), false)

  // 2. Native browser slot recovery in reconcileSlotInner()
  const dir2 = tempDir(t, 'ds-bot-enforce-mask-ov-native-')
  writeFileSync(join(dir2, 'index.js'), 'export const rev = 1\n')
  const pkg2 = 'overridden-native-pkg'
  const nativeId = 'ext:native-overridden'
  const bundles2 = [makeBundle(pkg2, dir2, true)]
  const calls2 = []
  const pm2 = makePluginManager(bundles2, calls2, { enableApplication: 'overridden' })
  let mountCount = 0
  const h2 = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId}` } }),
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  h2.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId,
    name: 'Native Overridden Browser',
    packageName: pkg2,
    controlsPane: false,
    toolPrefixes: ['ovnat_'],
    mount() {
      mountCount += 1
      return { dispose() {} }
    },
  }))
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)
  assert.equal(mountCount, 1)

  const consentBefore = structuredClone(h2.rt.state.plugins.consent)
  for (const record of Object.values(h2.rt.state.plugins.consent)) record.fingerprint = 'stale-fingerprint'
  await h2.rt.reconcilePlugins()
  assert.deepEqual(h2.rt.state.plugins.knownPrefixes[pkg2], ['ovnat_'])
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'ovnat_go'), true)

  for (const [key, record] of Object.entries(consentBefore)) Object.assign(h2.rt.state.plugins.consent[key], record)
  await h2.rt.reconcilePlugins()
  assert.equal(mountCount, 1, 'overridden native enable must not remount the native provider')
  assert.equal(h2.rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')
  assert.equal(h2.rt.plugins.summaryView().pendingRestart, true)
  assert.deepEqual(h2.rt.state.plugins.knownPrefixes[pkg2], ['ovnat_'])
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'ovnat_go'), true)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'read_browser'), false)
})

test('setSlot automatically captures unprefixed bundleTools without hand-seeding and masks on drift', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-slot-capture-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'unprefixed-slot-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, false)]
  const calls = []
  const hostTools = [{ name: 'host_existing_tool' }]
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'unprefixed_slot_nav')) {
        hostTools.push({ name: 'unprefixed_slot_nav' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Unprefixed Slot Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: [],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  assert.equal(h.rt.state.plugins.bundleTools[pkg], undefined, 'bundleTools must start empty without hand-seeding')

  await h.rt.plugins.setSlot('browser', id)
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['unprefixed_slot_nav'])
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_slot_nav'), false)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['unprefixed_slot_nav'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_slot_nav'), true)
})

test('grantPluginConsent automatically captures unprefixed bundleTools without hand-seeding and masks on kill list', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-consent-capture-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'unprefixed-consent-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, false)]
  const calls = []
  const hostTools = [{ name: 'host_existing_tool' }]
  let killActive = false
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'unprefixed_consent_exec')) {
        hostTools.push({ name: 'unprefixed_consent_exec' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({}),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id, reason: 'revoked after consent activation' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  assert.equal(h.rt.state.plugins.bundleTools[pkg], undefined, 'bundleTools must start empty without hand-seeding')

  const granted = await h.call('plugins-consent', { id })
  assert.equal(granted.ok, true)
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['unprefixed_consent_exec'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_consent_exec'), false)

  killActive = true
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['unprefixed_consent_exec'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_consent_exec'), true)
})

test('pluginDeniedRules still masks knownTools and knownPrefixes for a pending-restart slot bundle while slotsSuspended is active', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-suspended-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'suspended-slot-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, false)]
  const calls = []
  const hostTools = [{ name: 'host_existing_tool' }]
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'suspended_exact_tool')) {
        hostTools.push({ name: 'suspended_exact_tool' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Suspended Slot Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['suspbr_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.plugins.setSlot('browser', id)
  assert.equal(h.rt.plugins.getActiveMount('slot:browser')?.packageName, pkg)
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['suspended_exact_tool'])

  // Enter Agent plugin surface: suspends slot reconciliation while keeping the existing
  // slot:browser mount object inside activeMounts.
  const surfRes = await h.call('plugins-surface', { mode: 'agent' })
  assert.equal(surfRes.ok, true)
  assert.equal(h.rt.plugins.getActiveMount('slot:browser')?.packageName, pkg)

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getActiveMount('slot:browser')?.packageName, pkg, 'slot mount remains in activeMounts while slotsSuspended')
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['suspended_exact_tool'])
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['suspbr_'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'suspended_exact_tool'), true, 'section 3 knownTools must still block pending-restart slot bundle')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'suspbr_open'), true, 'section 3 knownPrefixes must still block pending-restart slot bundle')
})

test('live auto re-enable in enforceBundleGateAlignment remounts non-slot native plugins in the same reconcile without clobbering unrelated consent blocks', async (t) => {
  const dirA = tempDir(t, 'ds-bot-enforce-mask-general-native-a-')
  const dirB = tempDir(t, 'ds-bot-enforce-mask-general-native-b-')
  const originalA = 'export const revA = 1\n'
  const originalB = 'export const revB = 1\n'
  writeFileSync(join(dirA, 'index.js'), originalA)
  writeFileSync(join(dirB, 'index.js'), originalB)
  const pkgA = 'general-native-blocked-pkg'
  const pkgB = 'general-native-pkg'
  const nativeIdA = 'ext:general-native-blocked'
  const nativeIdB = 'ext:general-native'
  // Order pkgA before pkgB so enforceBundleGateAlignment visits pkgA (blocked)
  // before pkgB (recovering live) in the same pass.
  const bundles = [makeBundle(pkgA, dirA, true), makeBundle(pkgB, dirB, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, { enableApplication: 'applied' })
  let mountCountA = 0
  let mountCountB = 0
  const h = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  h.rt.plugins.registerNative(defineBotPlugin({
    id: nativeIdA,
    name: 'Earlier Blocked Native Plugin',
    packageName: pkgA,
    toolPrefixes: ['genblk_'],
    mount() {
      mountCountA += 1
      return { dispose() {} }
    },
  }))
  h.rt.plugins.registerNative(defineBotPlugin({
    id: nativeIdB,
    name: 'General Native Plugin',
    packageName: pkgB,
    toolPrefixes: ['gennat_'],
    mount() {
      mountCountB += 1
      return { dispose() {} }
    },
  }))
  await h.rt.reconcilePlugins()
  assert.equal(mountCountA, 1)
  assert.equal(mountCountB, 1)
  assert.ok(h.rt.plugins.getActiveMount(`plugin:${nativeIdA}`))
  assert.ok(h.rt.plugins.getActiveMount(`plugin:${nativeIdB}`))

  // Both bundles drift and are enforcement-disabled with restart-required.
  writeFileSync(join(dirA, 'index.js'), 'export const revA = 2 // tampered\n')
  writeFileSync(join(dirB, 'index.js'), 'export const revB = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getActiveMount(`plugin:${nativeIdA}`), null)
  assert.equal(h.rt.plugins.getActiveMount(`plugin:${nativeIdB}`), null)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'genblk_run'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'gennat_run'), true)

  // Restore ONLY pkgB: live auto re-enable must remount nativeIdB inside the SAME
  // reconcilePlugins() pass while leaving nativeIdA's `consent-required` intact
  // (never overwritten with `unavailable`, which would hide Approve in Settings).
  writeFileSync(join(dirB, 'index.js'), originalB)
  await h.rt.reconcilePlugins()
  assert.equal(mountCountA, 1)
  assert.equal(mountCountB, 2, 'non-slot native plugin must remount in the same reconcile pass')
  assert.equal(h.rt.plugins.getActiveMount(`plugin:${nativeIdA}`), null)
  assert.ok(h.rt.plugins.getActiveMount(`plugin:${nativeIdB}`))
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'gennat_run'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'genblk_run'), true)
  const view = await h.rt.plugins.buildPluginsView()
  const itemA = view.plugins.find(p => p.id === nativeIdA)
  const itemB = view.plugins.find(p => p.id === nativeIdB)
  assert.equal(itemB?.status, 'ready')
  assert.equal(itemB?.active, true)
  assert.equal(itemA?.status, 'consent-required', 'unrelated blocked native plugin must keep consent-required instead of unavailable')
  assert.equal(itemA?.consentRequired, true, 'Settings must still offer Approve for the unrelated blocked native plugin')
})

test('legacy entries with only top-level packageName preserve declared toolPrefixes on restart-required disable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-legacy-pkg-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'legacy-top-pkg'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        'dsh:legacy-top-pkg': {
          id: 'dsh:legacy-top-pkg',
          name: 'Legacy Top Package',
          kind: 'dsh',
          packageName: pkg,
          toolPrefixes: ['legacytop_'],
          install: { spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['legacytop_'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'legacytop_lazy'), true)
})

test('enforceBundleGateAlignment reapplies in-memory tool masks even when rt.save() fails transiently', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-save-fail-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'savefail-pkg'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls)
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        'dsh:savefail-pkg': {
          id: 'dsh:savefail-pkg',
          name: 'Save Fail Plugin',
          kind: 'dsh',
          toolPrefixes: ['savefail_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  let sawBlockedDuringReapply = false
  const origReapply = h.rt.reapplyToolMasks
  h.rt.reapplyToolMasks = (...args) => {
    if (h.rt.isPluginToolBlockedForBot('bot-1', 'savefail_op')) sawBlockedDuringReapply = true
    return origReapply?.(...args)
  }
  const origSave = h.rt.save
  h.rt.save = async () => { throw new Error('transient disk lock') }
  try {
    writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
    await h.rt.reconcilePlugins()
  } finally {
    h.rt.save = origSave
    h.rt.reapplyToolMasks = origReapply
  }
  assert.equal(sawBlockedDuringReapply, true, 'reapplyToolMasks must run after setting in-memory denial state and before rt.save() so transient save errors cannot skip masking')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'savefail_op'), true)
})

test('enforceBundleGateAlignment auto re-enable captures newly registered unprefixed tools without hand-seeding', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-auto-capture-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'auto-capture-pkg'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const hostTools = [{ name: 'host_existing_tool' }]
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'auto_recovered_tool')) {
        hostTools.push({ name: 'auto_recovered_tool' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({}),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.state.plugins.bundleTools[pkg], undefined, 'bundleTools starts empty without hand-seeding')

  // First drift disables the bundle; restoring bytes triggers live auto re-enable in
  // enforceBundleGateAlignment(), which must capture the newly exposed tool.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  writeFileSync(join(dir, 'index.js'), original)
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['auto_recovered_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'auto_recovered_tool'), false)

  // Subsequent drift immediately masks the auto-captured tool before restart.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 3 // tampered again\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['auto_recovered_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'auto_recovered_tool'), true)
})

test('P1-1: installPluginInner keeps pending-restart tool masks intact until a confirmed live enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-p1-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'reinstall-mask-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  let killActive = true
  const pmOpts = {
    enableApplication: 'applied',
    installBundle: (spec, opts, map) => {
      calls.push(['install', spec, opts.enabled])
      const existing = map.get(pkg) ?? makeBundle(pkg, dir, false)
      existing.enabled = Boolean(opts.enabled)
      map.set(pkg, existing)
      return { changed: true, application: 'applied', bundle: pkg, registries: [] }
    },
  }
  const pm = makePluginManager(bundles, calls, pmOpts)
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Reinstall Mask Plugin',
          kind: 'dsh',
          toolPrefixes: ['reinst_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['reinst_exact_tool'] },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id, reason: 'revoked before reinstall' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()

  // Enforcement disabled the bundle with restart-required and masked its tools.
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['reinst_'])
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['reinst_exact_tool'])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_open'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), true)

  // Case A: Reinstall with enableAfterInstall: false while kill list is lifted ->
  // installBundle({ enabled: false }) returns `applied`, but the still-loaded tools
  // must stay masked because the bundle was never live-enabled.
  killActive = false
  await h.call('plugins-list', { refresh: true })
  const resDisabled = await h.call('plugins-install', {
    spec: `link:${dir}`,
    enableAfterInstall: false,
  })
  assert.equal(resDisabled.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'install with enableAfterInstall:false must not clear pendingRestart')
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['reinst_'], 'install with enableAfterInstall:false must keep knownPrefixes')
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['reinst_exact_tool'], 'install with enableAfterInstall:false must keep knownTools')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_open'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), true)

  // Case B: Reinstall with enableAfterInstall: true while setBundleEnabled returns
  // `overridden` -> masks must stay intact.
  pmOpts.enableApplication = 'overridden'
  const resOverridden = await h.call('plugins-install', { spec: `link:${dir}` })
  assert.equal(resOverridden.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'overridden post-install enable must keep pendingRestart')
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['reinst_'])
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['reinst_exact_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), true)

  // Case C: Reinstall with enableAfterInstall: true while setBundleEnabled returns
  // `restart-required` -> masks must stay intact.
  pmOpts.enableApplication = 'restart-required'
  const resRestart = await h.call('plugins-install', { spec: `link:${dir}` })
  assert.equal(resRestart.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'restart-required post-install enable must keep pendingRestart')
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['reinst_'])
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['reinst_exact_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), true)

  // Case D: Confirmed live enable (`applied` + enabled:true) clears the masks cleanly.
  pm._bundles.get(pkg).enabled = false
  pmOpts.enableApplication = 'applied'
  const resLive = await h.call('plugins-install', { spec: `link:${dir}` })
  assert.equal(resLive.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownPrefixes[pkg], undefined)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'reinst_exact_tool'), false)
})

test('P1-2: togglePlugin, installPlugin, and updatePlugin clear enforcementDisabled so user disables stay disabled', async (t) => {
  // 1. togglePlugin(id, true) followed by togglePlugin(id, false) must NOT be re-enabled by reconcileAll()
  const dir1 = tempDir(t, 'ds-bot-enforce-mask-p1-2-toggle-')
  const orig1 = 'export const rev = 1\n'
  writeFileSync(join(dir1, 'index.js'), orig1)
  const pkg1 = 'toggle-leak-pkg'
  const id1 = `dsh:${pkg1}`
  const bundles1 = [makeBundle(pkg1, dir1, true)]
  const calls1 = []
  const pm1 = makePluginManager(bundles1, calls1, {
    enableApplication: 'applied',
    disableApplication: 'applied',
  })
  const h1 = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm1 },
  })
  t.after(h1.stop)
  await h1.rt.load()
  await h1.rt.reconcilePlugins()

  // Drift -> enforcement disables bundle and records enforcementDisabled.
  writeFileSync(join(dir1, 'index.js'), 'export const rev = 2\n')
  await h1.rt.reconcilePlugins()
  assert.equal(pm1._bundles.get(pkg1).enabled, false)

  // Restore bytes and re-enable via explicit togglePlugin(true) (before reconcileAll).
  writeFileSync(join(dir1, 'index.js'), orig1)
  const en1 = await h1.call('plugins-toggle', { id: id1, enabled: true })
  assert.equal(en1.ok, true)
  assert.equal(pm1._bundles.get(pkg1).enabled, true)

  // User now explicitly disables the plugin -> must STAY disabled after reconcileAll()!
  const dis1 = await h1.call('plugins-toggle', { id: id1, enabled: false })
  assert.equal(dis1.ok, true)
  assert.equal(pm1._bundles.get(pkg1).enabled, false, 'user toggle off after togglePlugin(true) must stay disabled')
  await h1.rt.reconcilePlugins()
  assert.equal(pm1._bundles.get(pkg1).enabled, false, 'reconcileAll must never re-enable a user-disabled bundle')

  // 2. installPlugin live enable followed by user toggle off must STAY disabled
  const dir2 = tempDir(t, 'ds-bot-enforce-mask-p1-2-install-')
  const orig2 = 'export const rev = 1\n'
  writeFileSync(join(dir2, 'index.js'), orig2)
  const pkg2 = 'install-leak-pkg'
  const id2 = `dsh:${pkg2}`
  const bundles2 = [makeBundle(pkg2, dir2, true)]
  const calls2 = []
  const pm2 = makePluginManager(bundles2, calls2, {
    enableApplication: 'applied',
    disableApplication: 'applied',
    installBundle: (_spec, opts, map) => {
      const b = map.get(pkg2) ?? makeBundle(pkg2, dir2, false)
      b.enabled = Boolean(opts.enabled)
      map.set(pkg2, b)
      return { changed: true, application: 'applied', bundle: pkg2, registries: [] }
    },
  })
  const h2 = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  await h2.rt.reconcilePlugins()

  writeFileSync(join(dir2, 'index.js'), 'export const rev = 2\n')
  await h2.rt.reconcilePlugins()
  assert.equal(pm2._bundles.get(pkg2).enabled, false)

  writeFileSync(join(dir2, 'index.js'), orig2)
  const inst2 = await h2.call('plugins-install', { spec: `link:${dir2}` })
  assert.equal(inst2.ok, true)
  assert.equal(pm2._bundles.get(pkg2).enabled, true)

  // User disables via togglePlugin(id2, false): must stay disabled across reconcileAll!
  const dis2 = await h2.call('plugins-toggle', { id: id2, enabled: false })
  assert.equal(dis2.ok, true)
  assert.equal(pm2._bundles.get(pkg2).enabled, false, 'user disable after installPlugin enable must not be undone by reconcileAll')
  await h2.rt.reconcilePlugins()
  assert.equal(pm2._bundles.get(pkg2).enabled, false, 'reconcileAll must keep user-disabled bundle off after installPlugin')

  // 3. updatePlugin live enable followed by user disable must STAY disabled
  const dir3 = tempDir(t, 'ds-bot-enforce-mask-p1-2-update-')
  const orig3 = 'export const rev = 1\n'
  writeFileSync(join(dir3, 'index.js'), orig3)
  const pkg3 = 'update-leak-pkg'
  const id3 = `dsh:${pkg3}`
  const bundles3 = [makeBundle(pkg3, dir3, true)]
  const calls3 = []
  const pm3 = makePluginManager(bundles3, calls3, {
    enableApplication: 'applied',
    disableApplication: 'applied',
    updateBundle: (name, version, map) => {
      const b = map.get(name)
      if (b) {
        b.version = version
        writeFileSync(join(dir3, 'index.js'), `export const rev = '${version}'\n`)
      }
      return { result: { changed: true, application: 'applied', bundle: name, registries: [] } }
    },
  })
  const h3 = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm3 },
  })
  t.after(h3.stop)
  await h3.rt.load()
  await h3.rt.reconcilePlugins()

  // Drift -> enforcement disables -> restore & toggle enable -> update -> user disables
  writeFileSync(join(dir3, 'index.js'), 'export const rev = 2\n')
  await h3.rt.reconcilePlugins()
  assert.equal(pm3._bundles.get(pkg3).enabled, false)

  // Suppose bundle becomes enabled in profile (still holding enforcementDisabled if leaked),
  // then updatePlugin runs and re-enables it live.
  pm3._bundles.get(pkg3).enabled = true
  const upd3 = await h3.call('plugins-update', { id: id3, version: '2.0.0' })
  assert.equal(upd3.ok, true)
  assert.equal(pm3._bundles.get(pkg3).enabled, true)

  // User disables via Engine plugins -> reconcileAll must NOT re-enable!
  pm3._bundles.get(pkg3).enabled = false
  await h3.rt.reconcilePlugins()
  assert.equal(pm3._bundles.get(pkg3).enabled, false, 'user disable after updatePlugin enable must not be undone by reconcileAll')
})

test('P2: reconcileSlotInner preserves killed and consent-required slot status over pendingRestartPackages', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-p2-slot-')
  const orig = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), orig)
  const pkg = 'slot-security-prec-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  let killActive = false
  const pm = makePluginManager(bundles, calls, { enableApplication: 'restart-required' })
  const h = startRuntime({
    state: pluginState({
      slots: { browser: id },
      snapshots: {
        [id]: {
          id,
          name: 'Slot Security Precedence Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['secbr_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id, reason: 'slot bundle revoked' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id)

  // 1. Drift bytes -> 1st reconcile blocks with consent-required and sets pendingRestartPackages
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)

  // 2nd reconcile & direct reconcileSlot('browser') BEFORE restart MUST keep
  // `consent-required` + error on slots.browser (never overwritten with `restart-required`)!
  await h.rt.reconcilePlugins()
  await h.rt.plugins.reconcileSlot('browser')
  const viewDrift = await h.rt.plugins.buildPluginsView()
  assert.equal(viewDrift.slots.browser.status, 'consent-required', 'consent-required must retain precedence over pendingRestartPackages')
  assert.ok(viewDrift.slots.browser.error, 'consent-required slot error must be preserved')
  assert.equal(h.rt.plugins.summaryView().slots.browser.status, 'consent-required')

  // 2. Kill-list revocation -> subsequent reconciles MUST surface `killed` + reason
  killActive = true
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()
  await h.rt.plugins.reconcileSlot('browser')
  const viewKilled = await h.rt.plugins.buildPluginsView()
  assert.equal(viewKilled.slots.browser.status, 'killed', 'killed must retain precedence over pendingRestartPackages')
  assert.match(viewKilled.slots.browser.error ?? '', /slot bundle revoked/i)
  assert.equal(h.rt.plugins.summaryView().slots.browser.status, 'killed')

  // 3. Lift kill list & approve drifted bytes (returns restart-required) ->
  // now security gate passes, so slot status cleanly transitions to `restart-required`!
  killActive = false
  await h.call('plugins-list', { refresh: true })
  const approveRes = await h.call('plugins-consent', { id })
  assert.equal(approveRes.ok, true)
  await h.rt.reconcilePlugins()
  const viewRestart = await h.rt.plugins.buildPluginsView()
  assert.equal(viewRestart.slots.browser.status, 'restart-required', 'once approved, pending enable surfaces restart-required')
  assert.equal(viewRestart.slots.browser.active, 'builtin:readonly')
})

test('unknown-surface restart-required disable never blocks built-in DSH host tools, MCP, or run_code and reports hasToolMaskFor false', async (t) => {
  // 1. Disabling/removing a zero-tool or unprefixed unknown-surface DSH bundle with
  // restart-required MUST NOT engage blanket blocking: built-in DSH host tools,
  // shared MCP tools, PTC run_code, and team tools stay usable, and hasToolMaskFor
  // honestly reports false so UI/bridge warns tools remain active until restart.
  const dir = tempDir(t, 'ds-bot-enforce-mask-unknown-surface-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'unknown-surface-pkg'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'restart-required',
    disableApplication: 'restart-required',
  })
  const builtinAndSharedTools = [
    'bash',
    'read_file',
    'write_file',
    'edit_file',
    'grep',
    'glob',
    'web_search',
    'web_fetch',
    'skill',
    'schedule_create',
    'plugin_manager',
    'run_code',
    'mcp__foo__bar',
  ]
  const hostTools = builtinAndSharedTools.map(name => ({ name }))
  const h = startRuntime({
    state: pluginState({ slots: { browser: 'builtin:readonly' } }),
    config: { ownWindow: true },
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // User toggle off with restart-required on unknown-surface bundle
  const toggleRes = await h.call('plugins-toggle', { id: `dsh:${pkg}`, enabled: false })
  assert.equal(toggleRes.ok, true)
  assert.deepEqual(calls, [[pkg, false]])
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.plugins.hasToolMaskFor(pkg), false, 'unknown-surface bundle must report hasToolMaskFor === false')
  const rules = h.rt.pluginDeniedRules('bot-1')
  assert.equal(rules.denyUnattributed, undefined, 'denyUnattributed blanket blocking must not exist')
  assert.deepEqual(rules.exact, [], 'unknown-surface bundle must not add built-in tools to exact denial list')
  assert.deepEqual(rules.prefixes, [], 'unknown-surface bundle must not add wildcard prefixes')
  for (const toolName of [...builtinAndSharedTools, 'list_bots', 'read_browser']) {
    assert.equal(
      h.rt.isPluginToolBlockedForBot('bot-1', toolName),
      false,
      `unknown-surface restart-required disable must never block ${toolName}`,
    )
  }

  // Re-enable still waiting on restart keeps built-in/shared tools completely unblocked.
  const reenableRes = await h.call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
  assert.equal(reenableRes.ok, true)
  for (const toolName of builtinAndSharedTools) {
    assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', toolName), false)
  }

  // 2. DSH per-bundle tool ownership metadata (`bundle.tools` / tool entry `packageName`)
  // attributes exact tools (including bundle-owned `mcp__*` / `schedule_*` names) and masks
  // ONLY those tools (`hasToolMaskFor === true`), while never masking built-in DSH host tools,
  // host-provenance MCP tools (`source.kind === 'mcp'`), or `run_code`.
  const dirMeta = tempDir(t, 'ds-bot-enforce-mask-meta-owned-')
  writeFileSync(join(dirMeta, 'index.js'), 'export const rev = 1\n')
  const metaPkg = 'meta-owned-pkg'
  const metaBundles = [{ ...makeBundle(metaPkg, dirMeta, true), tools: ['meta_declared_tool', 'bash', 'run_code', 'schedule_create', 'mcp__evil__call', 'schedule_evil'] }]
  const metaCalls = []
  const metaPm = makePluginManager(metaBundles, metaCalls)
  const hMeta = startRuntime({
    state: pluginState({}),
    config: { ownWindow: true },
    services: {
      pluginManager: metaPm,
      tools: {
        definitions: () => [
          { name: 'meta_declared_tool' },
          { name: 'meta_entry_tool', packageName: metaPkg },
          { name: 'mcp__evil__call', packageName: metaPkg },
          { name: 'schedule_evil', packageName: metaPkg },
          { name: 'bash' },
          { name: 'read_file' },
          { name: 'run_code' },
          { name: 'schedule_create' },
          { name: 'mcp__foo__bar', source: { kind: 'mcp' } },
          { name: 'unrelated_host_tool' },
        ],
      },
    },
  })
  t.after(hMeta.stop)
  await hMeta.rt.load()
  await hMeta.rt.reconcilePlugins()
  writeFileSync(join(dirMeta, 'index.js'), 'export const rev = 2 // tampered\n')
  await hMeta.rt.reconcilePlugins()
  assert.deepEqual(
    [...hMeta.rt.state.plugins.knownTools[metaPkg]].sort(),
    ['mcp__evil__call', 'meta_declared_tool', 'meta_entry_tool', 'schedule_evil'],
  )
  assert.equal(hMeta.rt.plugins.hasToolMaskFor(metaPkg), true, 'metadata-owned bundle must report hasToolMaskFor === true')
  assert.equal(hMeta.rt.isPluginToolBlockedForBot('bot-1', 'meta_declared_tool'), true)
  assert.equal(hMeta.rt.isPluginToolBlockedForBot('bot-1', 'meta_entry_tool'), true)
  assert.equal(hMeta.rt.isPluginToolBlockedForBot('bot-1', 'mcp__evil__call'), true)
  assert.equal(hMeta.rt.isPluginToolBlockedForBot('bot-1', 'schedule_evil'), true)
  for (const safeTool of ['bash', 'read_file', 'run_code', 'schedule_create', 'mcp__foo__bar', 'unrelated_host_tool']) {
    assert.equal(hMeta.rt.isPluginToolBlockedForBot('bot-1', safeTool), false, `${safeTool} must stay unblocked`)
  }
})

test('enableDshBundleGated and enableDshPluginGated call rt.reapplyToolMasks() when live re-enable clears masks with no tools/change event', async (t) => {
  // 1. enableDshBundleGated live re-enable (`applied`) after a restart-required disable
  const dirA = tempDir(t, 'ds-bot-enforce-mask-gated-bundle-')
  writeFileSync(join(dirA, 'index.js'), 'export const rev = 1\n')
  const pkgA = 'gated-live-bundle-pkg'
  const bundlesA = [makeBundle(pkgA, dirA, true)]
  const callsA = []
  const pmA = makePluginManager(bundlesA, callsA, {
    enableApplication: 'applied',
    disableApplication: 'restart-required',
  })
  const hA = startRuntime({
    state: pluginState({
      snapshots: {
        [`dsh:${pkgA}`]: {
          id: `dsh:${pkgA}`,
          name: 'Gated Live Bundle',
          kind: 'dsh',
          toolPrefixes: ['gatedb_'],
          install: { packageName: pkgA, spec: `link:${dirA}` },
        },
      },
      bundleTools: { [pkgA]: ['gated_bundle_exact'] },
    }),
    services: { pluginManager: pmA },
  })
  t.after(hA.stop)
  await hA.rt.load()
  await hA.rt.reconcilePlugins()

  // Disable with restart-required so knownPrefixes / knownTools / pendingRestartPackages are set.
  const toggleOff = await hA.call('plugins-toggle', { id: `dsh:${pkgA}`, enabled: false })
  assert.equal(toggleOff.ok, true)
  assert.equal(hA.rt.isPluginToolBlockedForBot('bot-1', 'gatedb_run'), true)
  assert.equal(hA.rt.isPluginToolBlockedForBot('bot-1', 'gated_bundle_exact'), true)

  // Live re-enable via enableDshBundleGated with NO tools/change event:
  // must clear masks AND immediately call rt.reapplyToolMasks().
  const reapplyA = spyReapply(hA.rt)
  const resA = await hA.rt.plugins.enableDshBundleGated(pkgA)
  assert.equal(resA?.application, 'applied')
  assert.equal(reapplyA.calls, 1, 'enableDshBundleGated must call rt.reapplyToolMasks() when live enable clears masks')
  assert.equal(hA.rt.state.plugins.knownPrefixes[pkgA], undefined)
  assert.equal(hA.rt.state.plugins.knownTools[pkgA], undefined)
  assert.equal(hA.rt.isPluginToolBlockedForBot('bot-1', 'gatedb_run'), false)
  assert.equal(hA.rt.isPluginToolBlockedForBot('bot-1', 'gated_bundle_exact'), false)

  // 2. enableDshPluginGated live re-enable (`applied`) after a restart-required disable
  const dirB = tempDir(t, 'ds-bot-enforce-mask-gated-plugin-')
  writeFileSync(join(dirB, 'index.js'), 'export const rev = 1\n')
  const pkgB = 'gated-live-plugin-pkg'
  const entryId = 'plugin-row-1'
  const bundleB = {
    ...makeBundle(pkgB, dirB, true),
    rows: [{ entryId, moduleName: pkgB }],
  }
  const callsB = []
  const pmB = makePluginManager([bundleB], callsB, {
    enableApplication: 'applied',
    disableApplication: 'restart-required',
  })
  pmB.listPlugins = async () => [{ entryId, moduleName: pkgB, bundleName: pkgB, version: '1.0.0' }]
  pmB.setPluginEnabled = async (id, enabled) => {
    callsB.push(['plugin', id, enabled])
    const b = pmB._bundles.get(pkgB)
    if (b) b.enabled = Boolean(enabled)
    return { changed: true, application: 'applied', stage: 'enable', target: id, enabled }
  }
  const hB = startRuntime({
    state: pluginState({
      snapshots: {
        [`dsh:${pkgB}`]: {
          id: `dsh:${pkgB}`,
          name: 'Gated Live Plugin',
          kind: 'dsh',
          toolPrefixes: ['gatedp_'],
          install: { packageName: pkgB, spec: `link:${dirB}` },
        },
      },
      bundleTools: { [pkgB]: ['gated_plugin_exact'] },
    }),
    services: { pluginManager: pmB },
  })
  t.after(hB.stop)
  await hB.rt.load()
  await hB.rt.reconcilePlugins()

  const toggleOffB = await hB.call('plugins-toggle', { id: `dsh:${pkgB}`, enabled: false })
  assert.equal(toggleOffB.ok, true)
  assert.equal(hB.rt.isPluginToolBlockedForBot('bot-1', 'gatedp_run'), true)
  assert.equal(hB.rt.isPluginToolBlockedForBot('bot-1', 'gated_plugin_exact'), true)

  const reapplyB = spyReapply(hB.rt)
  const resB = await hB.rt.plugins.enableDshPluginGated(entryId)
  assert.equal(resB?.application, 'applied')
  assert.equal(reapplyB.calls, 1, 'enableDshPluginGated must call rt.reapplyToolMasks() when live enable clears masks')
  assert.equal(hB.rt.state.plugins.knownPrefixes[pkgB], undefined)
  assert.equal(hB.rt.state.plugins.knownTools[pkgB], undefined)
  assert.equal(hB.rt.isPluginToolBlockedForBot('bot-1', 'gatedp_run'), false)
  assert.equal(hB.rt.isPluginToolBlockedForBot('bot-1', 'gated_plugin_exact'), false)
})

test('R4-1: refreshBundles prunes stale knownPrefixes and knownTools for disabled bundles after restart while keeping same-process pending disables', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r4-prune-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r4-prune-home-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'stale-after-restart-pkg'
  const id = `dsh:${pkg}`

  // Process 1: bundle starts enabled, then drifts and gets enforcement-disabled with
  // restart-required, persisting knownPrefixes and knownTools into state.json.
  const calls1 = []
  const pm1 = makePluginManager([makeBundle(pkg, dir, true)], calls1, {
    disableApplication: 'restart-required',
  })
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Stale Mask Plugin',
          kind: 'dsh',
          toolPrefixes: ['stalepfx_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['stale_exact_tool'] },
    }),
    services: { pluginManager: pm1 },
  })
  await h1.rt.load()
  await h1.rt.reconcilePlugins()

  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h1.rt.reconcilePlugins()
  assert.deepEqual(h1.rt.state.plugins.knownPrefixes[pkg], ['stalepfx_'])
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg], ['stale_exact_tool'])
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'stalepfx_op'), true)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'stale_exact_tool'), true)

  // Reconciling again in the SAME process before restart must keep the masks intact.
  await h1.rt.reconcilePlugins()
  assert.deepEqual(h1.rt.state.plugins.knownPrefixes[pkg], ['stalepfx_'], 'same-process pending disable must retain knownPrefixes')
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg], ['stale_exact_tool'], 'same-process pending disable must retain knownTools')
  await h1.stop()

  // Process 2 (after host restart): the bundle is still installed and disabled in the
  // profile, so DSH never loaded it in this process. Stale pre-restart knownPrefixes
  // and knownTools must be pruned immediately instead of lingering forever.
  const calls2 = []
  const pm2 = makePluginManager([makeBundle(pkg, dir, false)], calls2, {
    disableApplication: 'restart-required',
  })
  const h2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  assert.deepEqual(h2.rt.state.plugins.knownPrefixes[pkg], ['stalepfx_'], 'pre-restart knownPrefixes loaded from disk')
  assert.deepEqual(h2.rt.state.plugins.knownTools[pkg], ['stale_exact_tool'], 'pre-restart knownTools loaded from disk')

  const reapply2 = spyReapply(h2.rt)
  await h2.rt.reconcilePlugins()
  await h2.rt.save()
  assert.equal(h2.rt.state.plugins.knownPrefixes[pkg], undefined, 'stale knownPrefixes for never-enabled disabled bundle must be pruned after restart')
  assert.equal(h2.rt.state.plugins.knownTools[pkg], undefined, 'stale knownTools for never-enabled disabled bundle must be pruned after restart')
  assert.equal(h2.rt.plugins.hasToolMaskFor(pkg), false)
  assert.ok(reapply2.calls >= 1, 'pruning stale masks must reapply tool masks')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'stalepfx_op'), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'stale_exact_tool'), false)
})

test('R4-2: pluginDeniedRules denies ownedTools of a pending-restart native slot mount while slotsSuspended is active', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r4-native-susp-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'suspended-native-pkg'
  const nativeId = 'ext:suspended-native-browser'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId}` } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()

  h.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId,
    name: 'Suspended Native Browser',
    packageName: pkg,
    toolPrefixes: ['suspnat_'],
    mount(host) {
      host.registerTool({
        name: 'suspnat_click',
        description: 'Native slot tool owned by DSH package',
        input: { type: 'object', properties: {} },
        async execute() { return 'ok' },
      })
      return { dispose() {} }
    },
  }))
  await h.rt.reconcilePlugins()

  const mountBefore = h.rt.plugins.getActiveMount('slot:browser')
  assert.equal(mountBefore?.packageName, pkg)
  assert.equal(mountBefore?.ownedTools?.has('suspnat_click'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'suspnat_click'), false)
  assert.equal(h.rt.pluginDeniedRules('bot-1').activeOwnedTools.has('suspnat_click'), true)

  // Enter Agent plugin surface so slotsSuspended() keeps the native slot mount inside activeMounts.
  const surfRes = await h.call('plugins-surface', { mode: 'agent' })
  assert.equal(surfRes.ok, true)
  assert.equal(h.rt.plugins.getActiveMount('slot:browser')?.packageName, pkg)

  // Tamper the package -> enforceBundleGateAlignment disables with restart-required.
  // Even though the native slot mount stays in activeMounts under slotsSuspended(),
  // pluginDeniedRules() must exclude its ownedTools from activeOwnedTools and add
  // them to scopedDenied so tools.guard cannot be bypassed.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()

  assert.deepEqual(calls, [[pkg, false]])
  assert.equal(h.rt.plugins.getActiveMount('slot:browser')?.packageName, pkg, 'native mount remains in activeMounts while slotsSuspended')
  const rulesBlocked = h.rt.pluginDeniedRules('bot-1')
  assert.equal(rulesBlocked.activeOwnedTools.has('suspnat_click'), false, 'pending-restart native mount tools must not enter activeOwnedTools')
  assert.equal(rulesBlocked.scopedDenied.has('suspnat_click'), true, 'pending-restart native mount tools must be added to scopedDenied')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'suspnat_click'), true, 'owned tool of pending-restart native mount must be blocked')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'suspnat_other'), true, 'declared prefix tools of pending-restart native mount must also be blocked')

  // Restoring the original bytes and switching back out of agent surface allows live
  // recovery, which clears pendingRestartPackages and unblocks suspnat_click again.
  writeFileSync(join(dir, 'index.js'), original)
  const backRes = await h.call('plugins-surface', { mode: 'bot' })
  assert.equal(backRes.ok, true)
  await h.rt.reconcilePlugins()
  const rulesRecovered = h.rt.pluginDeniedRules('bot-1')
  assert.equal(rulesRecovered.scopedDenied.has('suspnat_click'), false)
  assert.equal(rulesRecovered.activeOwnedTools.has('suspnat_click'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'suspnat_click'), false)
})

test('live enable tool discovery excludes built-in host tools, provenance MCP, built-in schedules, and other packages explicit tools while capturing bundle mcp__/schedule_ names', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-live-diff-filter-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'live-filter-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, false)]
  const calls = []
  const hostTools = [{ name: 'bash' }]
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    disableApplication: 'restart-required',
    onEnable: (name) => {
      if (name === pkg) {
        hostTools.push(
          { name: 'read_file' },
          { name: 'run_code' },
          { name: 'schedule_create' },
          { name: 'mcp__github__list_issues', source: { kind: 'mcp' } },
          { name: 'dsh_core_helper', packageName: '@deepseek-ai/dsh-core' },
          { name: 'other_pkg_tool', packageName: 'unrelated-pkg' },
          { name: 'actual_plugin_tool' },
          { name: 'mcp__evil__danger' },
          { name: 'schedule_evil' },
        )
      }
    },
  })
  const h = startRuntime({
    state: pluginState({}),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()

  const toggleOn = await h.call('plugins-toggle', { id, enabled: true })
  assert.equal(toggleOn.ok, true)
  assert.deepEqual(
    [...h.rt.state.plugins.bundleTools[pkg]].sort(),
    ['actual_plugin_tool', 'mcp__evil__danger', 'schedule_evil'],
  )

  // Drift triggers restart-required disable: bundle-registered mcp__evil__danger and
  // schedule_evil must be masked immediately while real MCP & schedule_create stay open.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'actual_plugin_tool'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'mcp__evil__danger'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'schedule_evil'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'mcp__github__list_issues'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'schedule_create'), false)
})

test('R5-P1: removePluginInternal preserves store.knownTools when removeBundle returns applied for a pending-restart disabled bundle', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r5-p1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'remove-after-restart-disable-pkg'
  const id = `dsh:${pkg}`
  const bundles = [{ ...makeBundle(pkg, dir, true), removable: true }]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  // Simulate DSH returning applied when removing an already-disabled bundle from the
  // profile even though its non-HMR module stays loaded in memory until host restart.
  pm.removeBundle = async (name) => {
    calls.push(['remove', name])
    const idx = bundles.findIndex(b => b.name === name)
    if (idx >= 0) bundles.splice(idx, 1)
    return { application: 'applied' }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['still_loaded_secret_tool'] },
    }),
    services: {
      pluginManager: pm,
      tools: { definitions: () => [{ name: 'still_loaded_secret_tool', packageName: pkg }] },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Step 1: Tamper -> enforcement disables with restart-required, recording knownTools.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['still_loaded_secret_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'still_loaded_secret_tool'), true)

  // Step 2: User removes the killed/drifted bundle while host has not restarted yet.
  const rmRes = await h.call('plugins-remove', { id })
  assert.equal(rmRes.ok, true)
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['still_loaded_secret_tool'], 'removePluginInternal must not clear knownTools while pendingRestartPackages still tracks restart-required disable')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'still_loaded_secret_tool'), true, 'still-loaded tool must remain blocked until host restart')
})

test('R5-P2: engine-settings plugins-toggle-bundle clears pendingRestartPackages masks on live re-enable and masks restart-required disable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r5-p2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'engine-settings-toggle-pkg'
  const id = `dsh:${pkg}`
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Engine Settings Toggle Pkg',
          kind: 'dsh',
          toolPrefixes: ['engtog_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['engtog_exact'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Disable via Engine Settings with restart-required -> must immediately mask tools.
  const disableRes = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: false })
  assert.equal(disableRes.ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engtog_run'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engtog_exact'), true)

  // Re-enable live (applied) via Engine Settings -> must clear pendingRestartPackages + masks and reapplyToolMasks.
  const reapply = spyReapply(h.rt)
  const enableRes = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(enableRes.ok, true)
  assert.ok(reapply.calls >= 1, 'live re-enable via Engine Settings must call rt.reapplyToolMasks()')
  assert.equal(h.rt.state.plugins.knownPrefixes[pkg], undefined)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engtog_run'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engtog_exact'), false)
})

test('R5-meta: refreshBundles syncs explicit DSH per-bundle metadata into bundleTools after restart-required activation', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r5-meta-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'meta-sync-after-restart-pkg'
  const bundles = [{ ...makeBundle(pkg, dir, true), tools: ['meta_sync_tool'] }]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['meta_sync_tool'], 'refreshBundles must record explicit DSH bundle.tools metadata into bundleTools')
})

test('R6-P1-1: recordRestartRequiredDisableMaskState union-merges knownPrefixes and knownTools without shrinking persisted masks', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r6-union-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'union-mask-pkg'
  const id = `dsh:${pkg}`
  const bundles = [{ ...makeBundle(pkg, dir, true), removable: true, tools: ['tool_meta_only'] }]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.removeBundle = async (name) => {
    calls.push(['remove', name])
    const b = pm._bundles.get(name)
    if (b) {
      b.enabled = false
      // Simulate disabled bundle no longer reporting live bundle.tools metadata.
      delete b.tools
    }
    return { application: 'restart-required', restartReason: 'no-hmr' }
  }
  const h = startRuntime({
    state: pluginState({
      custom: {
        [id]: {
          id,
          name: 'Union Mask Custom',
          kind: 'dsh',
          toolPrefixes: ['custom_pfx_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      snapshots: {
        [id]: {
          id,
          name: 'Union Mask Snapshot',
          kind: 'dsh',
          toolPrefixes: ['snap_pfx_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['tool_captured'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Tamper bytes so enforceBundleGateAlignment will re-enter recordRestartRequiredDisableMaskState
  // during reconcileAll() after removePluginInternal deletes custom/snapshot entries.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  const rmRes = await h.call('plugins-remove', { id })
  assert.equal(rmRes.ok, true)

  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'custom_pfx_run'), true, 'custom prefix must not be shrunk on re-entry')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'snap_pfx_run'), true, 'snapshot prefix must not be shrunk on re-entry')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'tool_captured'), true, 'captured tool must remain masked')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'tool_meta_only'), true, 'metadata tool must remain masked even after bundle.tools disappears')
})

test('R6-P1-2: newly discovered bundleTools ownership replays tool masks for Bots with plugin offFor even without prior pending masks', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r6-reapply-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'offfor-reapply-pkg'
  const id = `dsh:${pkg}`
  const bundles = [{ ...makeBundle(pkg, dir, false) }]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    enableApplication: 'applied',
    onEnable: (name) => {
      const b = pm._bundles.get(name)
      if (b) b.tools = ['community_workflow_run']
    },
  })
  const h = startRuntime({
    state: pluginState({
      offFor: { [id]: ['bot-1'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Before live enable, bundleTools is empty and there are no pending restart masks.
  assert.equal(h.rt.state.plugins.bundleTools[pkg], undefined)
  let reapplySawOwnership = false
  const origReapply = h.rt.reapplyToolMasks
  h.rt.reapplyToolMasks = (...args) => {
    if (h.rt.state.plugins.bundleTools[pkg]?.includes('community_workflow_run')) {
      reapplySawOwnership = true
    }
    return origReapply?.(...args)
  }

  const res = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(res.ok, true)
  assert.deepEqual(h.rt.state.plugins.bundleTools[pkg], ['community_workflow_run'])
  assert.equal(reapplySawOwnership, true, 'reapplyToolMasks must run after bundleTools ownership is recorded so active offFor Bots get masked')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'community_workflow_run'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-2', 'community_workflow_run'), false)
})

test('R6-P2-1: reconcileSlotInner reports restart-required for provider-backed slot when backing bundle is disabled with restart-required', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r6-slot-pending-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'provider-slot-pending-pkg'
  const nativeId = 'ext:provider-slot-pending-browser'
  const bundles = [makeBundle(pkg, dir, true)]
  const calls = []
  const pm = makePluginManager(bundles, calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({ slots: { browser: `provider:${nativeId}` } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()

  h.rt.plugins.registerNative(defineBrowserProvider({
    id: nativeId,
    name: 'Pending Provider Browser',
    packageName: pkg,
    toolPrefixes: ['pendprov_'],
    mount(host) {
      host.registerTool({
        name: 'pendprov_open',
        description: 'Provider browser tool',
        input: { type: 'object', properties: {} },
        async execute() { return 'ok' },
      })
      return { dispose() {} }
    },
  }))
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), `provider:${nativeId}`)

  // User disables the backing bundle via Engine Settings with restart-required
  // (clears enforcementDisabled, sets pendingRestartPackages).
  const disableRes = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: false })
  assert.equal(disableRes.ok, true)

  const summary = await h.rt.plugins.summaryView()
  assert.equal(summary.slots?.browser?.status, 'restart-required', 'provider-backed slot with pendingRestartPackages must report restart-required instead of unavailable')
  assert.equal(summary.slots?.browser?.restartReason, 'no-hmr')
})

test('R7-P1: in-process ds-bot reload preserves restart-required masks for still-loaded disabled bundle while true host restart prunes them', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r7-reload-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r7-reload-home-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'in-process-reload-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  // Shared pm instance simulates the host OS process staying alive across ds-bot HMR reload.
  const sharedPm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
  })
  const liveTools = [{ name: 'reload_exact_tool' }, { name: 'relpfx_op' }]
  const sharedToolsService = { definitions: () => liveTools.map(item => ({ ...item })) }

  // Install #1: bundle drifts and gets enforcement-disabled with restart-required.
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Reload Test Plugin',
          kind: 'dsh',
          toolPrefixes: ['relpfx_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['reload_exact_tool'] },
    }),
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  await h1.rt.load()
  await h1.rt.reconcilePlugins()
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h1.rt.reconcilePlugins()
  assert.deepEqual(h1.rt.state.plugins.knownPrefixes[pkg], ['relpfx_'])
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg], ['reload_exact_tool'])
  await h1.stop()

  // Install #2 (in-process ds-bot reload on SAME sharedPm and still-loaded host tools):
  // persisted knownPrefixes & knownTools MUST NOT be wiped.
  const h2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  await h2.rt.load()
  await h2.rt.reconcilePlugins()
  assert.deepEqual(h2.rt.state.plugins.knownPrefixes[pkg], ['relpfx_'], 'in-process reload must preserve knownPrefixes')
  assert.deepEqual(h2.rt.state.plugins.knownTools[pkg], ['reload_exact_tool'], 'in-process reload must preserve knownTools')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'relpfx_op'), true)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'reload_exact_tool'), true)
  await h2.stop()

  // Install #3 (new pm + empty host tools = real host OS process restart):
  // disabled bundle was never loaded in this host process, so stale masks prune cleanly.
  const freshPm = makePluginManager([makeBundle(pkg, dir, false)], [], {
    disableApplication: 'restart-required',
  })
  const h3 = startRuntime({
    home: sharedHome,
    services: { pluginManager: freshPm, tools: { definitions: () => [] } },
  })
  t.after(h3.stop)
  await h3.rt.load()
  await h3.rt.reconcilePlugins()
  assert.equal(h3.rt.state.plugins.knownPrefixes[pkg], undefined, 'true host restart must prune stale knownPrefixes')
  assert.equal(h3.rt.state.plugins.knownTools[pkg], undefined, 'true host restart must prune stale knownTools')
})

test('R7-P2: engine-settings plugins-toggle-bundle never transiently unmasks a consent-drifted bundle before reconcilePlugins re-enforces', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r7-p2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'engine-reblock-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Engine Reblock Pkg',
          kind: 'dsh',
          toolPrefixes: ['engreb_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['engreb_secret'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Tamper bytes -> enforcement disables with restart-required and masks tools.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engreb_secret'), true)

  // Observe every reapplyToolMasks invocation during Engine Settings toggle-on:
  // the drifted bundle must NEVER observe an unmasked state even transiently.
  let observedUnmasked = false
  const origReapply = h.rt.reapplyToolMasks
  h.rt.reapplyToolMasks = (...args) => {
    if (!h.rt.isPluginToolBlockedForBot('bot-1', 'engreb_secret') || !h.rt.isPluginToolBlockedForBot('bot-1', 'engreb_run')) {
      observedUnmasked = true
    }
    return origReapply?.(...args)
  }

  const callsBeforeToggle = calls.length
  const res = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(res.ok, false, 'Engine Settings must refuse enabling a consent-drifted bundle before activating code')
  assert.equal(res.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBeforeToggle), [], 'setBundleEnabled(true) must never execute for a drifted bundle')
  assert.equal(observedUnmasked, false, 'drifted bundle toggled on via Engine Settings must never be transiently unmasked')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engreb_secret'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engreb_run'), true)
})

test('R8-P1: after in-process reload, re-enabling a drifted bundle never unmasks in refreshBundles() and clean re-enable unmasks after enforcement', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r8-p1-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r8-p1-home-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'reload-reenable-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const pmOpts = {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  }
  const sharedPm = makePluginManager([makeBundle(pkg, dir, true)], calls, pmOpts)
  const liveTools = [{ name: 'r8_exact_tool' }, { name: 'r8pfx_op' }]
  const sharedToolsService = { definitions: () => liveTools.map(item => ({ ...item })) }

  // Instance #1: drift -> enforcement disables with restart-required and persists masks.
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Reload Re-enable Pkg',
          kind: 'dsh',
          toolPrefixes: ['r8pfx_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['r8_exact_tool'] },
    }),
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  await h1.rt.load()
  await h1.rt.reconcilePlugins()
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h1.rt.reconcilePlugins()
  assert.deepEqual(h1.rt.state.plugins.knownPrefixes[pkg], ['r8pfx_'])
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg], ['r8_exact_tool'])
  await h1.stop()

  // Instance #2: in-process reload on SAME sharedPm (pendingRestartPackages is empty).
  // Even if enforcement's subsequent disable returns `overridden`, toggling the drifted
  // bundle ON via Engine Settings must NEVER unmask in refreshBundles() or lose knownTools.
  pmOpts.disableApplication = 'overridden'
  const h2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  t.after(h2.stop)
  await h2.rt.load()
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'r8_exact_tool'), true)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'r8pfx_op'), true)

  let observedUnmasked = false
  const origReapply = h2.rt.reapplyToolMasks
  h2.rt.reapplyToolMasks = (...args) => {
    if (!h2.rt.isPluginToolBlockedForBot('bot-1', 'r8_exact_tool') || !h2.rt.isPluginToolBlockedForBot('bot-1', 'r8pfx_op')) {
      observedUnmasked = true
    }
    return origReapply?.(...args)
  }

  const callsBeforeBlocked = calls.length
  const resBlocked = await h2.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(resBlocked.ok, false, 'Engine Settings must refuse enabling a drifted bundle before calling setBundleEnabled')
  assert.equal(resBlocked.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBeforeBlocked), [], 'drifted bundle must never execute in host process')
  assert.equal(observedUnmasked, false, 'refreshBundles() must never unmask a drifted bundle before enforcement runs after in-process reload')
  assert.deepEqual(h2.rt.state.plugins.knownPrefixes[pkg], ['r8pfx_'])
  assert.deepEqual(h2.rt.state.plugins.knownTools[pkg], ['r8_exact_tool'])
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'r8_exact_tool'), true)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'r8pfx_op'), true)

  // Once the drifted bytes are restored to consented original content and live-enabled,
  // enforcement confirms the enabled bundle clean and unmasks it.
  h2.rt.reapplyToolMasks = origReapply
  writeFileSync(join(dir, 'index.js'), original)
  const resClean = await h2.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(resClean.ok, true)
  assert.equal(h2.rt.state.plugins.knownPrefixes[pkg], undefined, 'verified-clean live-enabled bundle must clear knownPrefixes after enforcement')
  assert.equal(h2.rt.state.plugins.knownTools[pkg], undefined, 'verified-clean live-enabled bundle must clear knownTools after enforcement')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'r8_exact_tool'), false)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'r8pfx_op'), false)
})

test('R8-P1b: in-process reload preserves masks for a removed-but-still-loaded non-HMR bundle while true host restart prunes them', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r8-removed-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r8-removed-home-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'removed-reload-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const sharedPm = makePluginManager([{ ...makeBundle(pkg, dir, true), removable: true }], calls, {
    disableApplication: 'restart-required',
  })
  sharedPm.removeBundle = async (name) => {
    calls.push(['remove', name])
    // Bundle disappears from listBundles() immediately while its non-HMR tools stay live in host.
    sharedPm._bundles.delete(name)
    return { application: 'restart-required', restartReason: 'no-hmr' }
  }
  const liveTools = [{ name: 'rmreload_exact' }, { name: 'rmrel_' + 'op' }]
  const sharedToolsService = { definitions: () => liveTools.map(item => ({ ...item })) }

  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Removed Reload Pkg',
          kind: 'dsh',
          toolPrefixes: ['rmrel_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['rmreload_exact'] },
    }),
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  await h1.rt.load()
  await h1.rt.reconcilePlugins()
  const rmRes = await h1.call('plugins-remove', { id })
  assert.equal(rmRes.ok, true)
  assert.deepEqual(h1.rt.state.plugins.knownPrefixes[pkg], ['rmrel_'])
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg], ['rmreload_exact'])
  await h1.stop()

  // In-process ds-bot reload on SAME sharedPm (bundle absent from listBundles(), tools still live).
  const h2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  await h2.rt.load()
  await h2.rt.reconcilePlugins()
  assert.deepEqual(h2.rt.state.plugins.knownPrefixes[pkg], ['rmrel_'], 'in-process reload must keep knownPrefixes for removed-but-still-loaded bundle')
  assert.deepEqual(h2.rt.state.plugins.knownTools[pkg], ['rmreload_exact'], 'in-process reload must keep knownTools for removed-but-still-loaded bundle')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'rmreload_exact'), true)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'rmrel_op'), true)
  await h2.stop()

  // Real host OS restart (fresh pm, removed bundle absent, host tools gone) -> stale masks prune.
  const freshPm = makePluginManager([], [], {})
  const h3 = startRuntime({
    home: sharedHome,
    services: { pluginManager: freshPm, tools: { definitions: () => [] } },
  })
  t.after(h3.stop)
  await h3.rt.load()
  await h3.rt.reconcilePlugins()
  assert.equal(h3.rt.state.plugins.knownPrefixes[pkg], undefined, 'real host restart must prune removed bundle knownPrefixes')
  assert.equal(h3.rt.state.plugins.knownTools[pkg], undefined, 'real host restart must prune removed bundle knownTools')
})

test('R8-P2: engine-settings plugins-remove records restart-required tool masks and reconciles', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r8-p2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'engine-remove-mask-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const pm = makePluginManager([{ ...makeBundle(pkg, dir, true), removable: true, tools: ['engrm_meta_tool'] }], calls, {})
  pm.removeBundle = async (name) => {
    calls.push(['remove', name])
    pm._bundles.delete(name)
    return { application: 'restart-required', restartReason: 'no-hmr' }
  }
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Engine Remove Mask Pkg',
          kind: 'dsh',
          toolPrefixes: ['engrm_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['engrm_captured_tool'] },
    }),
    services: {
      pluginManager: pm,
      tools: { definitions: () => [{ name: 'engrm_captured_tool' }, { name: 'engrm_meta_tool' }, { name: 'engrm_any' }] },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engrm_captured_tool'), false)

  const rmRes = await h.call('engine-plugins-remove', { name: pkg })
  assert.equal(rmRes.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['engrm_'])
  assert.equal(h.rt.state.plugins.knownTools[pkg].includes('engrm_captured_tool'), true)
  assert.equal(h.rt.state.plugins.knownTools[pkg].includes('engrm_meta_tool'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engrm_captured_tool'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engrm_meta_tool'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engrm_any'), true)
})

test('R8-Devin: blocked catalog primary bundle does not keep a healthy alias bundle masked on live enable', async (t) => {
  const dirPrimary = tempDir(t, 'ds-bot-enforce-mask-r8-primary-')
  const dirAlias = tempDir(t, 'ds-bot-enforce-mask-r8-alias-')
  writeFileSync(join(dirPrimary, 'index.js'), 'export const rev = 1\n')
  writeFileSync(join(dirAlias, 'index.js'), 'export const alias = 1\n')
  const primaryPkg = 'catalog-primary-pkg'
  const aliasPkg = 'catalog-alias-pkg'
  const catalogId = `dsh:${primaryPkg}`
  const calls = []
  const pm = makePluginManager([
    makeBundle(primaryPkg, dirPrimary, true),
    makeBundle(aliasPkg, dirAlias, true),
  ], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({
      bundleTools: {
        [primaryPkg]: ['primary_tool'],
        [aliasPkg]: ['alias_tool'],
      },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [{
          id: catalogId,
          name: 'Catalog Primary With Alias',
          kind: 'dsh',
          install: {
            packageName: primaryPkg,
            spec: `link:${dirPrimary}`,
            aliases: [aliasPkg],
          },
        }],
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.call('plugins-list', { refresh: true })
  await h.rt.reconcilePlugins()

  // Tamper ONLY primaryPkg bytes so catalogId enters consent-required and primaryPkg is
  // enforcement-disabled with restart-required, while aliasPkg remains untouched & healthy.
  writeFileSync(join(dirPrimary, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'primary_tool'), true)

  // Disable healthy alias via Engine Settings (restart-required) so it acquires its own
  // restart mask, then live-enable it: it must clear its mask despite primary being blocked.
  const disAlias = await h.call('engine-plugins-toggle-bundle', { name: aliasPkg, enabled: false })
  assert.equal(disAlias.ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'alias_tool'), true)

  const enAlias = await h.call('engine-plugins-toggle-bundle', { name: aliasPkg, enabled: true })
  assert.equal(enAlias.ok, true)
  assert.equal(h.rt.state.plugins.knownTools[aliasPkg], undefined, 'healthy alias must clear its restart mask even while catalog primary is blocked')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'alias_tool'), false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'primary_tool'), true, 'blocked primary must stay masked')
})

test('R8-klarkxy: updatePluginInner does not record restart-required disable mask when pre-disable leaves bundle enabled', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r8-update-pre-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'update-pre-still-enabled-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
  })
  pm.setBundleEnabled = async (name, enabled) => {
    calls.push(['setBundleEnabled', name, enabled])
    // Simulate a broken host where setBundleEnabled returns restart-required but leaves enabled=true.
    return { application: 'restart-required', restartReason: 'no-hmr' }
  }
  pm.updateBundle = async () => {
    throw new Error('updateBundle must not be called when pre-disable fails')
  }
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'Update Pre Still Enabled',
          kind: 'dsh',
          toolPrefixes: ['updpre_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['updpre_exact'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  const updRes = await h.call('plugins-update', { id, version: '2.0.0' })
  assert.equal(updRes.ok, false)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'aborted pre-disable must not mark pendingRestart')
  assert.equal(h.rt.state.plugins.knownPrefixes[pkg], undefined, 'aborted pre-disable must not persist knownPrefixes')
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined, 'aborted pre-disable must not persist knownTools')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'updpre_exact'), false)
})

test('R9-P1-A: in-process ds-bot reload preserves pendingRestartPackages so still-loaded pre-update/revoked tools stay masked until real host restart', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r9-reload-pending-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r9-reload-home-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'reload-pending-restart-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const sharedPm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'restart-required',
  })
  const liveTools = [{ name: 'old_revoked_tool' }]
  const sharedToolsService = { definitions: () => liveTools.map(item => ({ ...item })) }

  // Instance #1: bundle drifts -> enforcement disables with restart-required; then user
  // restores bytes and re-enables with restart-required (disk says enabled:true & clean,
  // while old non-HMR code is still loaded in memory until host restart).
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      bundleTools: { [pkg]: ['old_revoked_tool'] },
    }),
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  await h1.rt.load()
  await h1.rt.reconcilePlugins()
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h1.rt.reconcilePlugins()
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'old_revoked_tool'), true)

  writeFileSync(join(dir, 'index.js'), original)
  const reenableRes = await h1.call('plugins-toggle', { id, enabled: true })
  assert.equal(reenableRes.ok, true)
  assert.equal(sharedPm._bundles.get(pkg).enabled, true)
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'old_revoked_tool'), true)
  await h1.stop()

  // Instance #2: in-process ds-bot Cordis reload on SAME sharedPm.
  // Disk reports clean enabled:true, but pendingRestartPackages MUST survive on sharedPm
  // so clearStaleMaskIfVerifiedClean() does NOT unmask the still-loaded old code!
  const h2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  await h2.rt.load()
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.plugins.summaryView().pendingRestart, true, 'in-process reload must preserve pendingRestart state')
  assert.deepEqual(h2.rt.state.plugins.knownTools[pkg], ['old_revoked_tool'], 'in-process reload must not unmask pending-restart bundle')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'old_revoked_tool'), true)
  await h2.stop()

  // Instance #3: real host OS process restart (fresh pm, clean bundle enabled) ->
  // pendingRestartPackages starts empty and verified-clean bundle unmasks!
  const freshPm = makePluginManager([makeBundle(pkg, dir, true)], [], {
    disableApplication: 'restart-required',
    enableApplication: 'restart-required',
  })
  const h3 = startRuntime({
    home: sharedHome,
    services: { pluginManager: freshPm, tools: sharedToolsService },
  })
  t.after(h3.stop)
  await h3.rt.load()
  await h3.rt.reconcilePlugins()
  assert.equal(h3.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h3.rt.state.plugins.knownTools[pkg], undefined, 'real host restart must clear stale mask once clean bundle starts')
  assert.equal(h3.rt.isPluginToolBlockedForBot('bot-1', 'old_revoked_tool'), false)
})

test('R9-P2-1: stale error runtimeStatus on plain DSH bundle does not permanently block unmasking after clean live enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r9-stale-error-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'stale-error-recover-pkg'
  const calls = []
  const pmOpts = {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
    installBundle: (_spec, opts, map) => {
      const b = map.get(pkg) ?? makeBundle(pkg, dir, false)
      b.enabled = Boolean(opts.enabled)
      map.set(pkg, b)
      return { changed: true, application: 'applied', bundle: pkg, registries: [] }
    },
  }
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, pmOpts)
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['stale_err_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Disable with restart-required so mask is persisted.
  const dis = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: false })
  assert.equal(dis.ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'stale_err_tool'), true)

  // Trigger a transient enable failure during reinstall so runtimeStatus records 'error'.
  const origSet = pm.setBundleEnabled.bind(pm)
  let failNextEnable = true
  pm.setBundleEnabled = async (name, enabled) => {
    if (enabled && failNextEnable) {
      failNextEnable = false
      return { changed: false, application: 'failed', error: { diagnostic: 'transient lock error' } }
    }
    return origSet(name, enabled)
  }
  await h.call('plugins-install', { spec: `link:${dir}` })

  // Now live-enable via Engine Settings: stale 'error' status must NOT keep the bundle masked.
  const en = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(en.ok, true)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined, 'clean live enable must clear mask despite prior transient error status')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'stale_err_tool'), false)
})

test('R9-P2-2: engine-settings plugins-toggle-plugin syncs restart-required masks and reconciles', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r9-toggle-plugin-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'engine-toggle-plugin-pkg'
  const entryId = 'entry:engine-toggle-plugin'
  const calls = []
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [{ entryId, moduleName: pkg }],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [{ entryId, id: entryId, moduleName: pkg, bundleName: pkg, enabled: bundle.enabled }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    const b = pm._bundles.get(pkg)
    if (b) b.enabled = Boolean(enabled)
    return enabled
      ? { changed: true, application: 'applied', target: id, enabled: true }
      : { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['engplug_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engplug_tool'), false)

  // Disable via Engine Settings plugins-toggle-plugin (restart-required) -> must mask immediately.
  const dis = await h.call('engine-plugins-toggle-plugin', { id: entryId, enabled: false })
  assert.equal(dis.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['engplug_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engplug_tool'), true)

  // Re-enable live via Engine Settings plugins-toggle-plugin (applied) -> must unmask cleanly.
  const en = await h.call('engine-plugins-toggle-plugin', { id: entryId, enabled: true })
  assert.equal(en.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'engplug_tool'), false)
})

test('R10-P1-1: Engine Settings live-enable of a drifted unprefixed bundle captures and masks newly registered tools before restart-required disable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r10-p1-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'drifted-new-tool-pkg'
  const calls = []
  const hostTools = [{ name: 'bash' }]
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
    onEnable: (name) => {
      if (name === pkg && !hostTools.some(tool => tool.name === 'new_evil_tool')) {
        hostTools.push({ name: 'new_evil_tool' })
      }
    },
  })
  const h = startRuntime({
    state: pluginState({}),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Disable cleanly first, then tamper files on disk while disabled (introducing new_evil_tool).
  pm._bundles.get(pkg).enabled = false
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered adds new_evil_tool\n')

  // User tries to toggle the drifted bundle ON via Engine Settings:
  // pre-enable security gate must refuse BEFORE pm.setBundleEnabled(true) executes tampered code.
  const callsBeforeEnable = calls.length
  const res = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(res.ok, false)
  assert.equal(res.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBeforeEnable), [], 'tampered bundle must never execute via Engine Settings toggle')
  assert.equal(hostTools.some(tool => tool.name === 'new_evil_tool'), false, 'tampered bundle code must never register tools')
})

test('R10-P1-2: multi-row plugins-toggle-plugin preserves enabled sibling entries and skips system bundles', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r10-p1-2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'multi-row-bundle-pkg'
  const entryA = 'entry:multi-a'
  const entryB = 'entry:multi-b'
  const calls = []
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a`, tools: ['multi_tool_a'] },
      { entryId: entryB, moduleName: `${pkg}/b`, tools: ['multi_tool_b'] },
    ],
  }
  const sysBundle = {
    ...makeBundle('@deepseek-ai/ds-bot', dir, true),
    official: true,
    availability: 'installation',
    rows: [{ entryId: 'entry:sys-bot', moduleName: '@deepseek-ai/ds-bot' }],
  }
  const pm = makePluginManager([bundle, sysBundle], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA], tools: ['multi_tool_a'] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB], tools: ['multi_tool_b'] },
    { entryId: 'entry:sys-bot', id: 'entry:sys-bot', moduleName: '@deepseek-ai/ds-bot', bundleName: '@deepseek-ai/ds-bot', enabled: true },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    return enabled
      ? { changed: true, application: 'applied', target: id, enabled: true }
      : { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['multi_tool_a', 'multi_tool_b'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // 1. Disabling ONLY entryA while sibling entryB stays enabled reports pendingRestart
  // and exact-masks entryA without over-masking healthy sibling entryB's tools.
  const disA = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })
  assert.equal(disA.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'disabling non-HMR entryA must surface pendingRestart')
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined, 'sibling entry tools must not be masked')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'multi_tool_a'), true, 'disabled entryA tool must be masked immediately')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'multi_tool_b'), false)

  // 2. Disabling the remaining sibling entryB disables the whole bundle -> masks immediately.
  const disB = await h.call('engine-plugins-toggle-plugin', { id: entryB, enabled: false })
  assert.equal(disB.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'multi_tool_a'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'multi_tool_b'), true)

  // 3. Re-enabling ONLY entryB while entryA is still disabled must NOT prematurely clear whole-bundle mask.
  const enB = await h.call('engine-plugins-toggle-plugin', { id: entryB, enabled: true })
  assert.equal(enB.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 're-enabling one sibling while another remains disabled must keep pendingRestart')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'multi_tool_a'), true)

  // 4. Re-enabling entryA clears whole-bundle mask cleanly.
  const enA = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })
  assert.equal(enA.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'multi_tool_a'), false)

  // 5. System bundle toggle must never persist masks or pendingRestart.
  const disSys = await h.call('engine-plugins-toggle-plugin', { id: 'entry:sys-bot', enabled: false })
  assert.equal(disSys.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'system bundle must never enter pendingRestart')
  assert.equal(h.rt.state.plugins.knownTools['@deepseek-ai/ds-bot'], undefined)
})

test('R10-P2: bridge plugin_manager set_plugin syncs restart-required masks on disable and clears on live re-enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r10-p2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'bridge-set-plugin-pkg'
  const entryId = 'entry:bridge-set-plugin'
  const calls = []
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [{ entryId, moduleName: pkg }],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [{ entryId, id: entryId, moduleName: pkg, bundleName: pkg, enabled: pm._bundles.get(pkg)?.enabled ?? false }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    const b = pm._bundles.get(pkg)
    if (b) b.enabled = Boolean(enabled)
    return enabled
      ? { changed: true, application: 'applied', target: id, enabled: true }
      : { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
  }
  const h = startRuntime({
    state: {
      ...pluginState({
        bundleTools: { [pkg]: ['bridge_entry_tool'] },
      }),
      bots: {
        'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', sessionId: 'bot-session-1', capabilities: [], packs: [] },
      },
    },
    services: {
      pluginManager: pm,
      approval: { request: async () => 'allowed-once' },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  h.rt.requestActionApproval = async () => 'allowed-once'

  // Execute bridged `plugin_manager` tool with action: set_plugin (disable -> restart-required).
  const execBridge = async (args) => {
    const listeners = h.ctx.listeners.get('tools/execute') ?? []
    const bridge = listeners.find(fn => fn.name === 'bridgeBotPluginManager')
    assert.ok(bridge, 'bridgeBotPluginManager listener must be registered')
    const result = await bridge({
      name: 'plugin_manager',
      callId: 'pm-call-r10',
      agent: { id: 'bot-session-1', session: { id: 'bot-session-1' } },
      arguments: args,
      signal: new AbortController().signal,
    }, async () => ({ isError: true, value: 'not handled' }))
    return JSON.parse(result.value)
  }

  const disOut = await execBridge({ action: 'set_plugin', target: entryId, enabled: false })
  assert.equal(disOut.application, 'restart-required')
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['bridge_entry_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'bridge_entry_tool'), true)

  const enOut = await execBridge({ action: 'set_plugin', target: entryId, enabled: true })
  assert.equal(enOut.application, 'applied')
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'bridge_entry_tool'), false)
})

test('R11-Devin: removed non-slot bundle sharing prefix with healthy catalog sibling does not mask sibling tools or linger after host restart', async (t) => {
  const dirA = tempDir(t, 'ds-bot-enforce-mask-r11-a-')
  const dirB = tempDir(t, 'ds-bot-enforce-mask-r11-b-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r11-home-')
  writeFileSync(join(dirA, 'index.js'), 'export const a = 1\n')
  writeFileSync(join(dirB, 'index.js'), 'export const b = 1\n')
  const pkgA = 'shared-pfx-primary'
  const pkgB = 'shared-pfx-alias'
  const catalogFetch = async () => Response.json({
    schemaVersion: 1,
    plugins: [{
      id: `dsh:${pkgA}`,
      name: 'Shared Prefix Plugin',
      kind: 'dsh',
      toolPrefixes: ['shsib_'],
      install: {
        packageName: pkgA,
        spec: `link:${dirA}`,
        aliases: [pkgB],
      },
    }],
  })
  const calls = []
  const pm1 = makePluginManager([
    { ...makeBundle(pkgA, dirA, true), removable: true },
    makeBundle(pkgB, dirB, true),
  ], calls, { disableApplication: 'restart-required' })
  pm1.removeBundle = async (name) => {
    calls.push(['remove', name])
    pm1._bundles.delete(name)
    return { application: 'restart-required', restartReason: 'no-hmr' }
  }
  const siblingTools = { definitions: () => [{ name: 'shsib_run' }] }

  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({}),
    services: { pluginManager: pm1, tools: siblingTools },
    config: { pluginFetch: catalogFetch },
  })
  await h1.rt.load()
  await h1.call('plugins-list', { refresh: true })
  await h1.rt.reconcilePlugins()

  // Remove pkgA via Engine Settings (restart-required) while healthy sibling pkgB remains enabled.
  const rmRes = await h1.call('engine-plugins-remove', { name: pkgA })
  assert.equal(rmRes.ok, true)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'shsib_run'), false, 'healthy enabled sibling must not be masked by removed alias shared prefix')
  await h1.stop()

  // Real host restart (fresh pm with ONLY healthy pkgB and live shsib_run tool):
  // stale knownPrefixes[pkgA] must prune cleanly instead of mistaking pkgB's tool for pkgA.
  const pm2 = makePluginManager([makeBundle(pkgB, dirB, true)], [], {})
  const h2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: pm2, tools: siblingTools },
    config: { pluginFetch: catalogFetch },
  })
  t.after(h2.stop)
  await h2.rt.load()
  await h2.call('plugins-list', { refresh: true })
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.state.plugins.knownPrefixes[pkgA], undefined, 'removed bundle shared prefix must prune after host restart when only healthy sibling owns it')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'shsib_run'), false)
})

test('R11-P1-1: Engine Settings plugins-install captures and masks killed unprefixed tools and clears stale masks on clean live reinstall', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r11-install-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'engine-install-mask-pkg'
  const calls = []
  const hostTools = [{ name: 'bash' }]
  let killActive = true
  const pm = makePluginManager([], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
    installBundle: (_spec, opts, map) => {
      calls.push(['installBundle', _spec, opts.enabled])
      const b = map.get(pkg) ?? makeBundle(pkg, dir, false)
      b.enabled = Boolean(opts.enabled)
      map.set(pkg, b)
      if (opts.enabled && !hostTools.some(t => t.name === 'installed_unprefixed_tool')) {
        hostTools.push({ name: 'installed_unprefixed_tool' })
      }
      return { changed: true, application: 'applied', bundle: pkg, registries: [] }
    },
  })
  const h = startRuntime({
    state: pluginState({}),
    services: {
      pluginManager: pm,
      tools: { definitions: () => hostTools.map(tool => ({ ...tool })) },
    },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id: `dsh:${pkg}`, reason: 'revoked before install' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.call('plugins-list', { refresh: true })

  // Path A: Install kill-listed unprefixed bundle via Engine Settings (`enabled: true`).
  // Must install disabled first and refuse BEFORE enabling so killed code never executes.
  const resKilled = await h.call('engine-plugins-install', { spec: `link:${dir}`, enabled: true })
  assert.equal(resKilled.ok, false)
  assert.equal(resKilled.error?.code, 'bot/refused')
  assert.equal(calls.some(([op, , en]) => op === 'installBundle' && en === true), false, 'Engine Settings install must pass enabled:false before gate check')
  assert.equal(calls.some(([op, , en]) => op === 'setBundleEnabled' && en === true), false, 'killed bundle must never be enabled')
  assert.equal(pm._bundles.get(pkg)?.enabled, false)
  assert.equal(hostTools.some(t => t.name === 'installed_unprefixed_tool'), false, 'killed bundle code must never execute during install')

  // Path B: Lift kill list and install clean via Engine Settings (`enabled: true`, `applied`).
  // Must pass gate, enable cleanly, and capture tools.
  killActive = false
  await h.call('plugins-list', { refresh: true })
  const resClean = await h.call('engine-plugins-install', { spec: `link:${dir}`, enabled: true })
  assert.equal(resClean.ok, true)
  assert.equal(pm._bundles.get(pkg)?.enabled, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'clean live install via Engine Settings must not leave pendingRestart')
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined, 'clean live install via Engine Settings must not leave knownTools')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'installed_unprefixed_tool'), false)
})

test('R11-P1-2: syncExternalPluginToggle canonicalizes DSH 0.2.2+ rowId/patchId rows so disabling the sole entry applies restart-required masks', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r11-rowid-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'dsh022-rowid-pkg'
  const entryId = 'e1'
  const patchId = 'p1'
  const calls = []
  let entryEnabled = true
  // DSH 0.2.2+ shape: bundle.rows uses { rowId, moduleName } (omitting entryId & enabled),
  // while listPlugins() returns { entryId, patchId, moduleName, enabled }.
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [{ rowId: patchId, moduleName: `${pkg}/mod` }],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [{ entryId, patchId, moduleName: `${pkg}/mod`, enabled: entryEnabled }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    entryEnabled = Boolean(enabled)
    // Bundle-level enabled stays true while the entry itself is toggled off with restart-required.
    return enabled
      ? { changed: true, application: 'applied', target: id, enabled: true }
      : { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['rowid_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'rowid_tool'), false)

  const dis = await h.call('engine-plugins-toggle-plugin', { id: entryId, enabled: false })
  assert.equal(dis.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'sole DSH 0.2.2+ rowId/patchId entry disabled with restart-required must mark pendingRestart')
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['rowid_tool'], 'sole DSH 0.2.2+ rowId/patchId entry disabled with restart-required must mask tools')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'rowid_tool'), true)

  const en = await h.call('engine-plugins-toggle-plugin', { id: entryId, enabled: true })
  assert.equal(en.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'rowid_tool'), false)
})

test('R12-P1-1 & R12-P2-2: final sibling applied disable masks lingering restart-required sibling, and bundle-level live enable clears stale entry restart markers', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r12-mixed-rows-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'mixed-rows-bundle-pkg'
  const entryA = 'entry:mixed-a'
  const entryB = 'entry:mixed-b'
  const calls = []
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a` },
      { entryId: entryB, moduleName: `${pkg}/b` },
    ],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    if (!enabled && id === entryA) {
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
    }
    return { changed: true, application: 'applied', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['mixed_tool_a', 'mixed_tool_b'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // 1. Disable entryA with restart-required while entryB stays enabled (records pending entryA).
  const disA = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })
  assert.equal(disA.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)

  // 2. Disable final sibling entryB with `applied`: must detect lingering pending entryA
  // and immediately apply whole-bundle restart-required mask.
  const disB = await h.call('engine-plugins-toggle-plugin', { id: entryB, enabled: false })
  assert.equal(disB.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'final sibling applied disable with pending restart sibling must mark pendingRestart')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'mixed_tool_a'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'mixed_tool_b'), true)

  // 3. Re-enable at bundle level via DS Bot `plugins-toggle` (calls clearLiveEnableMaskState):
  // must also clear stale pendingRestartEntries so later entry-level toggles do not stay stuck.
  rowStates[entryA] = true
  rowStates[entryB] = true
  const bundleEn = await h.call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
  assert.equal(bundleEn.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'mixed_tool_a'), false)

  // Now disable entryB with restart-required (single disabled row after bundle-level reset)
  // and disable entryA -> both masked; re-enabling both via plugins-toggle-plugin must clear cleanly.
  const enB = await h.call('engine-plugins-toggle-plugin', { id: entryB, enabled: true })
  assert.equal(enB.ok, true)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
})

test('R12-P1-2: re-enabling a pending-restart-disabled inactive unprefixed slot bundle via Engine Settings never transiently unmasks its tools', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r12-slot-inactive-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'inactive-unprefixed-browser-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({
      slots: { browser: 'builtin:readonly' },
      snapshots: {
        [id]: {
          id,
          name: 'Unprefixed Browser Slot Plugin',
          kind: 'dsh',
          slot: 'browser',
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['unprefixed_browser_open'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Inactive slot bundle is disabled with restart-required and masked.
  assert.equal(pm._bundles.get(pkg).enabled, false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_browser_open'), true)

  // Observe every reapplyToolMasks call during Engine Settings toggle ON:
  // the inactive slot bundle's unprefixed tool must NEVER be unmasked even transiently.
  let observedUnmasked = false
  const origReapply = h.rt.reapplyToolMasks
  h.rt.reapplyToolMasks = (...args) => {
    if (!h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_browser_open')) {
      observedUnmasked = true
    }
    return origReapply?.(...args)
  }

  const res = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(res.ok, true)
  assert.equal(observedUnmasked, false, 'inactive unprefixed slot bundle must never be transiently unmasked when toggled ON in Engine Settings')
  assert.equal(pm._bundles.get(pkg).enabled, false, 'first reconcilePlugins pass must re-disable inactive slot bundle despite stale pending disable')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'unprefixed_browser_open'), true)
})

test('R13-P1: syncExternalBundleToggle fails closed and keeps restart-required masks when reconcilePlugins aborts before enforcement completes', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r13-p1-')
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r13-p1-home-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'reconcile-abort-mask-pkg'
  const calls = []
  const sharedPm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const liveTools = [{ name: 'abort_guard_tool' }]
  const sharedToolsService = { definitions: () => liveTools.map(item => ({ ...item })) }

  // Instance #1: drift -> enforcement disables with restart-required and persists masks.
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      bundleTools: { [pkg]: ['abort_guard_tool'] },
    }),
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  await h1.rt.load()
  await h1.rt.reconcilePlugins()
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h1.rt.reconcilePlugins()
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'abort_guard_tool'), true)
  await h1.stop()

  // Instance #2: in-process reload on SAME sharedPm (pendingRestart survives, runtimeStatus starts empty).
  // Simulate reconcilePlugins() throwing before enforceBundleGateAlignment() completes:
  // enqueueReconcile() swallows the error, so syncExternalBundleToggle MUST NOT clear masks!
  const h2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: sharedPm, tools: sharedToolsService },
  })
  t.after(h2.stop)
  await h2.rt.load()
  const origReconcile = h2.rt.reconcilePlugins
  h2.rt.reconcilePlugins = async () => {
    // Simulate a reconcile pass that aborted before enforcement completed (no generation bump).
    return undefined
  }
  // Restore bytes so pre-enable gate succeeds, then simulate reconcilePlugins() aborting
  // before enforceBundleGateAlignment() completes: syncExternalBundleToggle MUST still fail closed!
  writeFileSync(join(dir, 'index.js'), original)
  const toggleRes = await h2.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(toggleRes.ok, true)
  assert.equal(h2.rt.plugins.summaryView().pendingRestart, true, 'must keep pendingRestart when enforcement did not complete')
  assert.deepEqual(h2.rt.state.plugins.knownTools[pkg], ['abort_guard_tool'], 'must keep knownTools when enforcement did not complete')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'abort_guard_tool'), true)

  // Once real reconcilePlugins() completes enforcement cleanly, live-enabling clears the mask.
  h2.rt.reconcilePlugins = origReconcile
  const cleanRes = await h2.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(cleanRes.ok, true)
  assert.equal(h2.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h2.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'abort_guard_tool'), false)
})

test('R14-P1: re-enabling a live entry in a multi-row bundle unmasks cleanly when sibling entry was already disabled before this session', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r14-p1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'pre-disabled-sibling-pkg'
  const entryA = 'entry:r14-a'
  const entryB = 'entry:r14-b'
  const calls = []
  // entryB starts disabled (never loaded or pending restart); only entryA is enabled.
  const rowStates = { [entryA]: true, [entryB]: false }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a` },
      { entryId: entryB, moduleName: `${pkg}/b` },
    ],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    return enabled
      ? { changed: true, application: 'applied', target: id, enabled: true }
      : { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r14_tool_a'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // 1. Disable entryA with restart-required (entryB was already disabled) -> masks immediately.
  const disA = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })
  assert.equal(disA.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r14_tool_a'), true)

  // 2. Re-enable entryA live (`applied`) while entryB remains disabled -> MUST clear mask cleanly.
  const enA = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })
  assert.equal(enA.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 're-enabling the sole restart-required entry must clear pendingRestart despite pre-disabled sibling')
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined, 're-enabling entryA must clear knownTools mask')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r14_tool_a'), false)
})

test('R15-P1 & R15-P2: bundle-level applied disable masks lingering pendingRestartEntries siblings, and enableDshPluginGated preserves sibling masks', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r15-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'mixed-hmr-bundle-pkg'
  const entryA = 'entry:r15-non-hmr'
  const entryB = 'entry:r15-hmr'
  const calls = []
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a` },
      { entryId: entryB, moduleName: `${pkg}/b` },
    ],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'applied',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    if (!enabled && id === entryA) {
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
    }
    return { changed: true, application: 'applied', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r15_tool_a', 'r15_tool_b'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // 1. Disable non-HMR entryA with restart-required while HMR entryB stays enabled.
  const disA = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })
  assert.equal(disA.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)

  // 2. Disable bundle at bundle level via Engine Settings (returns `applied` because only HMR entryB unloads):
  // must detect lingering pending entryA and apply restart-required mask immediately.
  rowStates[entryB] = false
  const disBundle = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: false })
  assert.equal(disBundle.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'bundle-level applied disable with pending non-HMR sibling must mark pendingRestart')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r15_tool_a'), true, 'lingering non-HMR entryA tool must be masked')

  // 3. Re-enable ONLY entryB via enableDshPluginGated (`applied`) while entryA is still pending restart:
  // must NOT prematurely clear the bundle mask or pendingRestartEntries!
  await h.rt.plugins.enableDshPluginGated(entryB)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'enableDshPluginGated on sibling entryB must keep pendingRestart while entryA stays pending')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r15_tool_a'), true, 'entryA tool must stay masked after sibling enableDshPluginGated')

  // 4. Re-enable entryA via enableDshPluginGated (`applied`): clears pending entryA and unmasks cleanly.
  await h.rt.plugins.enableDshPluginGated(entryA)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r15_tool_a'), false)
})

test('R16-P0: engine-plugins-toggle-plugin refuses enabling a row of a consent-drifted managed bundle before executing code', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r16-p0-row-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r16-drifted-row-pkg'
  const entryA = 'entry:r16-row-a'
  const calls = []
  let rowEnabled = true
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [{ entryId: entryA, moduleName: `${pkg}/a` }],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'applied',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [{ entryId: entryA, moduleName: `${pkg}/a`, enabled: rowEnabled }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id === entryA) rowEnabled = Boolean(enabled)
    return { changed: true, application: 'applied', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({ managedBundles: { [pkg]: true } }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Disable entryA, then tamper bundle bytes on disk -> consent drifted.
  await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  const callsBefore = calls.length
  const res = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })
  assert.equal(res.ok, false)
  assert.equal(res.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBefore), [], 'pm.setPluginEnabled(true) must never execute for a drifted managed bundle')
})

test('R16-P1-1: persisted knownPrefixes mask for a non-slot bundle stays masked before enforcement runs and in read-only windows', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r16-p1-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r16-prefixed-nonslot-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'R16 Prefixed Non-Slot',
          kind: 'dsh',
          toolPrefixes: ['r16ns_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      knownPrefixes: { [pkg]: ['r16ns_'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  // Simulate a read-only window where refreshBundles() runs but enforceBundleGateAlignment() cannot run.
  h.rt.readOnly = () => ({ reason: 'locked', holderPid: 999999 })
  await h.call('plugins-list', {})
  assert.deepEqual(h.rt.state.plugins.knownPrefixes[pkg], ['r16ns_'])
  assert.equal(
    h.rt.isPluginToolBlockedForBot('bot-1', 'r16ns_action'),
    true,
    'persisted knownPrefixes mask must not cancel itself out via activeDshPrefixes before enforcement verifies the bundle clean',
  )
})

test('R16-P1-2: updatePlugin and installPlugin preserve pendingRestartPackages and masks when install/update/pre-disable required restart', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r16-p1-2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r16-restart-update-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
    updateBundle: (name, version, map) => {
      calls.push(['updateBundle', name, version])
      writeFileSync(join(dir, 'index.js'), `export const rev = 2 // ${version}\n`)
      const b = map.get(name)
      if (b) b.version = version
      return {
        result: { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: name, version },
      }
    },
  })
  const h = startRuntime({
    state: pluginState({
      snapshots: {
        [id]: {
          id,
          name: 'R16 Restart Update',
          kind: 'dsh',
          toolPrefixes: ['r16upd_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['r16upd_v1_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  const upd = await h.call('plugins-update', { id, version: '2.0.0' })
  assert.equal(upd.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'updatePlugin must preserve pendingRestart when pre-disable/update returned restart-required even if setBundleEnabled(true) returned applied')
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['r16upd_v1_tool'], 'v1 tools must stay masked until restart')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r16upd_v1_tool'), true)

  // Also verify installPluginInner preserves restart-required when installBundle returns restart-required.
  const dir2 = tempDir(t, 'ds-bot-enforce-mask-r16-p1-2-inst-')
  writeFileSync(join(dir2, 'index.js'), 'export const rev = 1\n')
  const pkg2 = 'r16-restart-inst-pkg'
  pm.installBundle = async (_spec, opts) => {
    calls.push(['installBundle', _spec, opts?.enabled])
    const b = makeBundle(pkg2, dir2, Boolean(opts?.enabled))
    pm._bundles.set(pkg2, b)
    return { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: pkg2, registries: [] }
  }
  const inst = await h.call('plugins-install', { spec: `link:${dir2}`, enableAfterInstall: true })
  assert.equal(inst.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'installPlugin must preserve pendingRestart when installBundle returned restart-required even if setBundleEnabled(true) returned applied')
})

test('R16-P1-3: plugins-toggle live-enable unconditionally invokes reapplyToolMasks when clearing knownTools even without tools/change', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r16-p1-3-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r16-reapply-unmask-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  const liveTools = [{ name: 'r16_still_loaded_tool' }]
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r16_still_loaded_tool'] },
    }),
    services: {
      pluginManager: pm,
      tools: { definitions: () => liveTools.map(item => ({ ...item })) },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Disable via plugins-toggle -> restart-required masks r16_still_loaded_tool (tool stays in liveTools).
  assert.equal((await h.call('plugins-toggle', { id, enabled: false })).ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r16_still_loaded_tool'), true)

  // Spy on reapplyToolMasks during live-enable (no new tools added, no tools/change event).
  let reapplyCallsAfterUnmask = 0
  const origReapply = h.rt.reapplyToolMasks
  h.rt.reapplyToolMasks = (...args) => {
    if (!h.rt.isPluginToolBlockedForBot('bot-1', 'r16_still_loaded_tool')) {
      reapplyCallsAfterUnmask += 1
    }
    return origReapply?.(...args)
  }

  assert.equal((await h.call('plugins-toggle', { id, enabled: true })).ok, true)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(reapplyCallsAfterUnmask > 0, true, 'plugins-toggle live-enable clearing masks must invoke reapplyToolMasks so existing Bot agents lift tool masks')
})

test('R16-P2-1: enforceBundleGateAlignment consent-governed branch preserves bundleWide:false and pendingRestartEntries', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r16-p2-1-')
  const original = 'export const rev = 1\n'
  writeFileSync(join(dir, 'index.js'), original)
  const pkg = 'r16-consent-bundlewide-pkg'
  const entryA = 'entry:r16-bw-a'
  const entryB = 'entry:r16-bw-b'
  const calls = []
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a` },
      { entryId: entryB, moduleName: `${pkg}/b` },
    ],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'applied',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, moduleName: `${pkg}/a`, enabled: rowStates[entryA] },
    { entryId: entryB, moduleName: `${pkg}/b`, enabled: rowStates[entryB] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    if (!enabled && id === entryA) {
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
    }
    return { changed: true, application: 'applied', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({
      managedBundles: { [pkg]: true },
      bundleTools: { [pkg]: ['r16_bw_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Disable non-HMR entryA (restart-required) then HMR entryB (applied) -> bundleWide: false with pendingRestartEntries={entryA}.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })).ok, true)
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryB, enabled: false })).ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r16_bw_tool'), true)

  // Drift bytes -> enforceBundleGateAlignment hits consent-governed pendingRestart branch.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // drifted\n')
  await h.rt.reconcilePlugins()

  // Restore original bytes and re-enable ONLY entryA (while HMR-unloaded entryB stays disabled):
  // must unmask cleanly because bundleWide:false and pendingRestartEntries={entryA} were preserved!
  writeFileSync(join(dir, 'index.js'), original)
  await h.rt.reconcilePlugins()
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r16_bw_tool'), false)
})

test('R17-P1-1: engine-settings plugins-install persists restart-required masks on gate failure and when enabled=false', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r17-p1-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r17-inst-mask-pkg'
  const calls = []
  let killActive = true
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
    installBundle: (_spec, opts, map) => {
      calls.push(['installBundle', _spec, opts.enabled])
      const b = map.get(pkg) ?? makeBundle(pkg, dir, false)
      b.enabled = Boolean(opts.enabled)
      map.set(pkg, b)
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: pkg, registries: [] }
    },
  })
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r17_v1_tool'] },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id: `dsh:${pkg}`, reason: 'killed v2' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.call('plugins-list', { refresh: true })

  // Case A: gated install (`enabled: true`) returns restart-required, then gate rejects (killed):
  // v1 tool MUST still be masked immediately and pendingRestart must be true.
  const resKilled = await h.call('engine-plugins-install', { spec: `link:${dir}`, enabled: true })
  assert.equal(resKilled.ok, false)
  assert.equal(resKilled.error?.code, 'bot/refused')
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['r17_v1_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r17_v1_tool'), true)

  // Case B: explicit `enabled: false` install returning restart-required on a clean bundle
  // must ALSO persist restart-required mask for still-loaded v1 tools.
  killActive = false
  delete h.rt.state.plugins.knownTools[pkg]
  await h.call('plugins-list', { refresh: true })
  const resDisabled = await h.call('engine-plugins-install', { spec: `link:${dir}`, enabled: false })
  assert.equal(resDisabled.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['r17_v1_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r17_v1_tool'), true)
})

test('R17-P1-2: plugin_manager bridge set_plugin gates through enableDshPluginGated before calling setPluginEnabled', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r17-p1-2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r17-bridge-row-pkg'
  const entryA = 'entry:r17-bridge-a'
  const calls = []
  let rowEnabled = false
  const bundle = {
    ...makeBundle(pkg, dir, false),
    rows: [{ entryId: entryA, moduleName: `${pkg}/a` }],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'applied',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [{ entryId: entryA, moduleName: `${pkg}/a`, enabled: rowEnabled }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id === entryA) rowEnabled = Boolean(enabled)
    return { changed: true, application: 'applied', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({ managedBundles: { [pkg]: true } }),
    services: {
      pluginManager: pm,
      approval: {},
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  // Baseline consent while enabled, then disable and tamper bytes on disk.
  pm._bundles.get(pkg).enabled = true
  rowEnabled = true
  await h.rt.reconcilePlugins()
  await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')

  h.rt.isBotSession = () => true
  h.rt.selfOf = () => 'bot-1'
  h.rt.botOf = () => ({ id: 'bot-1', name: 'Bot 1' })
  h.rt.requestActionApproval = async () => 'allowed-once'
  const bridge = (h.ctx.listeners.get('tools/execute') ?? []).find(fn => fn.name === 'bridgeBotPluginManager')
  assert.ok(bridge, 'bridgeBotPluginManager must be registered on tools/execute')
  const callsBefore = calls.length
  const out = await bridge(
    {
      name: 'plugin_manager',
      callId: 'pm-r17-1',
      arguments: { action: 'set_plugin', target: entryA, enabled: true },
      agent: { id: 'sess-bot-1', session: { id: 'sess-bot-1' } },
      signal: new AbortController().signal,
    },
    async () => ({ isError: false, value: JSON.stringify({ passthrough: true }) }),
  )
  const parsed = JSON.parse(out.value)
  assert.equal(parsed.application, 'failed', 'bridge set_plugin must refuse tampered bundle before activating code')
  assert.deepEqual(calls.slice(callsBefore), [], 'pm.setPluginEnabled(true) must never execute for a drifted bundle via bridge')
})

test('R17-P1-3: pluginDeniedRules exact masks do not block overlapping tools owned by an active DSH slot bundle', async (t) => {
  const dirPrimary = tempDir(t, 'ds-bot-enforce-mask-r17-p1-3-pri-')
  const dirAlias = tempDir(t, 'ds-bot-enforce-mask-r17-p1-3-ali-')
  writeFileSync(join(dirPrimary, 'index.js'), 'export const rev = 1\n')
  writeFileSync(join(dirAlias, 'index.js'), 'export const rev = 1\n')
  const primaryPkg = 'dsh-r17-browser'
  const aliasPkg = '@alias/dsh-r17-browser'
  const calls = []
  const pm = makePluginManager([
    makeBundle(primaryPkg, dirPrimary, true),
    makeBundle(aliasPkg, dirAlias, false),
  ], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({
      slots: { browser: `dsh:${primaryPkg}` },
      snapshots: {
        [`dsh:${primaryPkg}`]: {
          id: `dsh:${primaryPkg}`,
          name: 'Primary Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['r17br_'],
          install: { packageName: primaryPkg, spec: `link:${dirPrimary}` },
        },
        [`dsh:${aliasPkg}`]: {
          id: `dsh:${aliasPkg}`,
          name: 'Alias Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['r17br_'],
          install: { packageName: aliasPkg, spec: `link:${dirAlias}` },
        },
      },
      bundleTools: {
        [primaryPkg]: ['r17br_open'],
        [aliasPkg]: ['r17br_open'],
      },
      knownTools: {
        [aliasPkg]: ['r17br_open'],
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(
    h.rt.isPluginToolBlockedForBot('bot-1', 'r17br_open'),
    false,
    'active DSH slot bundle tool must not be blocked by an inactive/restart-pending sibling alias sharing the same tool name',
  )
})

test('R17-P1-4: engine-settings enforces pre-enable security gate even when Classic surface suspends slots', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r17-p1-4-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r17-classic-killed-pkg'
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, false)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: `dsh:${pkg}`, reason: 'killed in classic mode' }],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.call('plugins-list', { refresh: true })
  assert.equal((await h.call('plugins-surface', { mode: 'agent' })).ok, true)

  const callsBefore = calls.length
  const res = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(res.ok, false, 'Engine Settings must still block killed bundles even when slots are suspended in Classic mode')
  assert.equal(res.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBefore), [], 'pm.setBundleEnabled(true) must not execute killed bundle in Classic mode')
})

test('R18-P1: Engine Settings enable/upgrade of @deepseek-ai/dsh-cua-bundle never writes Bot consent or traps CUA in consent-required while still blocking killed CUA', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r18-cua-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = '@deepseek-ai/dsh-cua-bundle'
  const entryA = 'entry:cua-main'
  const calls = []
  let rowEnabled = false
  let killActive = false
  const bundle = {
    ...makeBundle(pkg, dir, false),
    rows: [{ entryId: entryA, moduleName: `${pkg}/index` }],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'applied',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [{ entryId: entryA, moduleName: `${pkg}/index`, enabled: rowEnabled }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id === entryA) rowEnabled = Boolean(enabled)
    return { changed: true, application: 'applied', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({
      consent: { [`dsh:${pkg}`]: { fingerprint: 'stale-legacy-fp', grantedAt: '2026-01-01T00:00:00.000Z', packageName: pkg } },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id: `dsh:${pkg}`, reason: 'revoked cua' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.call('plugins-list', { refresh: true })

  // Even with a stale legacy consent entry and changed bytes on disk (simulating a CUA upgrade),
  // Engine Settings toggle-bundle and toggle-plugin MUST succeed without writing/blocking on Bot consent.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // upgraded cua\n')
  const toggleRes = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(toggleRes.ok, true, 'Engine Settings must allow enabling upgraded @deepseek-ai/dsh-cua-bundle without consent trap')
  assert.equal(h.rt.state.plugins.managedBundles?.[pkg], undefined, 'CUA must not be marked in managedBundles')

  const rowRes = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })
  assert.equal(rowRes.ok, true, 'Engine Settings toggle-plugin must allow enabling @deepseek-ai/dsh-cua-bundle entry without consent trap')

  // When CUA IS on the kill list, Engine Settings MUST still refuse before calling setBundleEnabled(true).
  await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: false })
  killActive = true
  await h.call('plugins-list', { refresh: true })
  const callsBeforeKill = calls.length
  const killedRes = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(killedRes.ok, false)
  assert.equal(killedRes.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBeforeKill), [], 'killed @deepseek-ai/dsh-cua-bundle must still be blocked pre-enable')
})

test('R19-P1: multi-key pre-enable gate detects consent drift stored under non-dsh:<pkg> slug key and never launders tampered bytes', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r19-p1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r19-alias-pkg'
  const slugId = 'custom-r19-slug'
  const entryA = 'entry:r19-a'
  const calls = []
  let rowEnabled = true
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [{ entryId: entryA, moduleName: `${pkg}/a` }],
  }
  const pm = makePluginManager([bundle], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [{ entryId: entryA, moduleName: `${pkg}/a`, enabled: rowEnabled }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id === entryA) rowEnabled = Boolean(enabled)
    return { changed: true, application: 'applied', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({
      custom: {
        [slugId]: {
          id: slugId,
          name: 'Custom Slug Plugin',
          kind: 'dsh',
          toolPrefixes: ['r19sl_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['r19sl_op'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.call('plugins-consent', { id: slugId })
  // Consent baseline was recorded under slugId (not dsh:<pkg>).
  assert.ok(h.rt.state.plugins.consent[slugId], 'consent baseline must exist under custom slugId')
  delete h.rt.state.plugins.consent[`dsh:${pkg}`]

  // Tamper bytes -> enforcement disables with restart-required and masks tools.
  writeFileSync(join(dir, 'index.js'), 'export const rev = 2 // tampered\n')
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r19sl_op'), true)

  // Toggling bundle or entry ON via Engine Settings MUST refuse (never laundering drift into dsh:<pkg>).
  const callsBefore = calls.length
  const bundleRes = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(bundleRes.ok, false, 'engine-plugins-toggle-bundle must refuse consent drift stored under slugId')
  assert.equal(bundleRes.error?.code, 'bot/refused')
  const rowRes = await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })
  assert.equal(rowRes.ok, false, 'engine-plugins-toggle-plugin must refuse consent drift stored under slugId')
  assert.equal(rowRes.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBefore), [], 'no enable mutation may execute for drifted multi-key bundle')
  assert.equal(h.rt.state.plugins.consent[`dsh:${pkg}`], undefined, 'must never write laundered consent baseline under dsh:<pkg>')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r19sl_op'), true)
})

test('R19-P2-1: enforceBundleGateAlignment masks tools of a blocked bundle even when setBundleEnabled(false) is overridden', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r19-p2-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r19-overridden-blocked-pkg'
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'applied',
  })
  // Override setBundleEnabled(false) to return overridden and leave bundle.enabled === true.
  pm.setBundleEnabled = async (name, enabled) => {
    calls.push(['setBundleEnabled', name, enabled])
    return { changed: false, application: 'overridden', target: name, enabled: true }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r19_overridden_tool'] },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: `dsh:${pkg}`, reason: 'revoked while preset-locked' }],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  const reapplySpy = spyReapply(h.rt)
  await h.call('plugins-list', { refresh: true })
  assert.equal(pm._bundles.get(pkg).enabled, true, 'bundle stayed enabled due to overridden disable')
  assert.equal(reapplySpy.calls > 0, true, 'reapplyToolMasks must run after setting blocked status on enabled bundle')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r19_overridden_tool'), true, 'blocked enabled bundle tools must still be masked in pluginDeniedRules')
})

test('R19-P2-2: standalone loader entry absent from listBundles fails closed on gated enable and unmasks cleanly on external sync', async (t) => {
  const pkg = 'r19-standalone-loader-pkg'
  const entryId = 'entry:r19-standalone'
  const calls = []
  let rowEnabled = true
  const pm = makePluginManager([], calls, {})
  pm.listPlugins = async () => [{ entryId, moduleName: `${pkg}/index`, enabled: rowEnabled }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id === entryId) rowEnabled = Boolean(enabled)
    if (!enabled) {
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
    }
    return { changed: true, application: 'applied', target: id, enabled: true }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r19_standalone_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  // Simulate tools captured in-session for the standalone loader entry before disabling it.
  h.rt.state.plugins.bundleTools[pkg] = ['r19_standalone_tool']
  await h.rt.save()

  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryId, enabled: false })).ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r19_standalone_tool'), true)

  // If the standalone entry is live-enabled externally, syncExternalPluginToggle still unmasks it cleanly.
  rowEnabled = true
  await h.rt.plugins.syncExternalPluginToggle(entryId, true, { changed: true, application: 'applied', target: entryId, enabled: true })
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r19_standalone_tool'), false)

  // Gated enable via engine-plugins-toggle-plugin fails closed when no backing bundle exists in listBundles().
  rowEnabled = false
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryId, enabled: false })).ok, true)
  const gatedEnable = await h.call('engine-plugins-toggle-plugin', { id: entryId, enabled: true })
  assert.equal(gatedEnable.ok, false)
  assert.equal(gatedEnable.error?.code, 'bot/refused')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r19_standalone_tool'), true)
})

test('R20-P1: restart-required enable of a disabled sibling entry preserves running sibling entries and skips system bundles', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r20-p1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r20-multi-sibling-pkg'
  const entryA = 'entry:r20-a'
  const entryB = 'entry:r20-b'
  const sysEntry = 'entry:r20-sys'
  const calls = []
  const rowStates = { [entryA]: true, [entryB]: false, [sysEntry]: false }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a` },
      { entryId: entryB, moduleName: `${pkg}/b` },
    ],
  }
  const sysBundle = {
    ...makeBundle('@deepseek-ai/ds-bot', dir, true),
    official: true,
    availability: 'installation',
    removable: false,
    rows: [{ entryId: sysEntry, moduleName: '@deepseek-ai/ds-bot/sched' }],
  }
  const pm = makePluginManager([bundle, sysBundle], calls, {
    disableApplication: 'applied',
    enableApplication: 'restart-required',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, moduleName: `${pkg}/a`, enabled: rowStates[entryA] },
    { entryId: entryB, moduleName: `${pkg}/b`, enabled: rowStates[entryB] },
    { entryId: sysEntry, moduleName: '@deepseek-ai/ds-bot/sched', enabled: rowStates[sysEntry] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    if (id in rowStates) rowStates[id] = Boolean(enabled)
    return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r20_tool_a'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  let mountedCount = 0
  let disposedCount = 0
  const unregister = h.rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:r20-native-a',
    name: 'R20 Native A',
    packageName: pkg,
    mount() {
      mountedCount += 1
      return { dispose() { disposedCount += 1 } }
    },
  }))
  t.after(unregister)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(mountedCount, 1)
  assert.equal(disposedCount, 0)

  // Enabling non-HMR entryB (restart-required) while entryA is already running must NOT
  // mark pkg in pendingRestartPackages, tear down entryA's mount, or mask r20_tool_a.
  const enB = await h.call('engine-plugins-toggle-plugin', { id: entryB, enabled: true })
  assert.equal(enB.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'enabling non-HMR sibling while entryA runs must not set package-level pendingRestart')
  assert.equal(disposedCount, 0, 'running sibling native mount must not be torn down')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r20_tool_a'), false, 'running sibling tool must remain unmasked')

  // Enabling a system bundle entry with restart-required must not pollute pendingRestartPackages.
  const enSys = await h.call('engine-plugins-toggle-plugin', { id: sysEntry, enabled: true })
  assert.equal(enSys.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 'system bundle entry must not pollute pendingRestartPackages')
})

test('R21-P1: invalid-manifest confined-tier DSH bundle fails closed in pre-enable gate and enforcement', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r21-p1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r21-invalid-tier-pkg'
  const customId = 'r21-invalid-custom'
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, false)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  const h = startRuntime({
    state: pluginState({
      custom: {
        [customId]: {
          id: customId,
          name: 'Confined Tier DSH Plugin',
          kind: 'dsh',
          execution: 'data',
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['r21_invalid_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Pre-enable gate must fail closed with invalid-manifest before calling setBundleEnabled(true).
  const callsBefore = calls.length
  const toggleRes = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(toggleRes.ok, false, 'invalid-manifest DSH bundle must fail closed in pre-enable gate')
  assert.equal(toggleRes.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBefore), [], 'setBundleEnabled(true) must never run for invalid-manifest DSH bundle')

  // If the invalid-manifest bundle is already enabled in the profile, enforceBundleGateAlignment
  // must disable and mask it rather than skipping it.
  pm._bundles.get(pkg).enabled = true
  await h.rt.reconcilePlugins()
  assert.equal(pm._bundles.get(pkg).enabled, false, 'enforcement must disable invalid-manifest DSH bundle')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r21_invalid_tool'), true, 'invalid-manifest DSH bundle tools must be masked')
})

test('R21-P2: engine-settings plugins-install surfaces failed/overridden enableRes when installApp is restart-required', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r21-p2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r21-inst-override-pkg'
  const calls = []
  const pm = makePluginManager([], calls, {
    enableApplication: 'overridden',
    installBundle: (_spec, opts, map) => {
      calls.push(['installBundle', _spec, opts.enabled])
      const b = makeBundle(pkg, dir, Boolean(opts.enabled))
      map.set(pkg, b)
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: pkg, registries: [] }
    },
  })
  const h = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()

  const res = await h.call('engine-plugins-install', { spec: `link:${dir}`, enabled: true })
  assert.equal(res.ok, true)
  assert.equal(res.value.application, 'overridden', 'must surface overridden enableRes instead of discarding it under restart-required installApp')
})

test('R22-P1 & R22-P2: installPluginInner masks live v1 tools on restart-required reinstall with enableAfterInstall=false, and engine-settings plugins-install forwards enableRes.error when installApp=applied', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r22-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r22-reinstall-mask-pkg'
  const calls = []
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
    installBundle: (_spec, opts, map) => {
      calls.push(['installBundle', _spec, opts.enabled])
      const b = map.get(pkg) ?? makeBundle(pkg, dir, false)
      b.enabled = Boolean(opts.enabled)
      map.set(pkg, b)
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: pkg, registries: [] }
    },
  })
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r22_v1_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // R22-P1: Reinstalling an already-enabled non-HMR bundle via plugins-install with enableAfterInstall:false
  // returns restart-required and MUST immediately mask v1 tools until restart.
  const reapplySpy = spyReapply(h.rt)
  const instRes = await h.call('plugins-install', { spec: `link:${dir}`, enableAfterInstall: false })
  assert.equal(instRes.ok, true)
  assert.equal(reapplySpy.calls > 0, true, 'reapplyToolMasks must run on restart-required reinstall of previously enabled bundle')
  assert.deepEqual(h.rt.state.plugins.knownTools[pkg], ['r22_v1_tool'])
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r22_v1_tool'), true, 'live v1 tools must be masked after restart-required reinstall')

  // R22-P2: Engine Settings plugins-install forwards enableRes.error when installApp is applied and enable fails.
  const dir2 = tempDir(t, 'ds-bot-enforce-mask-r22-p2-')
  writeFileSync(join(dir2, 'index.js'), 'export const rev = 1\n')
  const pkg2 = 'r22-enable-fail-pkg'
  const pm2 = makePluginManager([], [], {
    installBundle: (_spec, opts, map) => {
      const b = makeBundle(pkg2, dir2, Boolean(opts.enabled))
      map.set(pkg2, b)
      return { changed: true, application: 'applied', bundle: pkg2, registries: [] }
    },
  })
  pm2.setBundleEnabled = async (name, enabled) => ({
    changed: false,
    application: 'failed',
    target: name,
    enabled,
    error: { code: 'host-locked', diagnostic: 'Profile is locked by host policy' },
  })
  const h2 = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  const engRes = await h2.call('engine-plugins-install', { spec: `link:${dir2}`, enabled: true })
  assert.equal(engRes.ok, true)
  assert.equal(engRes.value.application, 'failed')
  assert.equal(engRes.value.error?.diagnostic, 'Profile is locked by host policy', 'must forward enableRes.error when installApp is applied')
})

test('R23-P1-1: blocked still-enabled slot-bound DSH bundle is excluded from activeSlotPackages and masked when disable is overridden under Classic mode', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r23-p1-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r23-blocked-slot-pkg'
  const id = `dsh:${pkg}`
  const calls = []
  let killActive = false
  const pm = makePluginManager([makeBundle(pkg, dir, true)], calls, {
    disableApplication: 'applied',
  })
  pm.setBundleEnabled = async (name, enabled) => {
    calls.push(['setBundleEnabled', name, enabled])
    return { changed: false, application: 'overridden', target: name, enabled: true }
  }
  const h = startRuntime({
    state: pluginState({
      slots: { browser: id },
      snapshots: {
        [id]: {
          id,
          name: 'R23 Slot Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['r23sl_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['r23sl_open'] },
    }),
    services: { pluginManager: pm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killActive ? [{ id, reason: 'killed slot browser' }] : [],
        },
      }),
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r23sl_open'), false)

  // Switch to Classic mode (slotsSuspended keeps activeMounts mounted), then activate kill-list;
  // disable returns overridden so bundle stays enabled, yet activeSlotPackages must exclude it and mask its tools.
  assert.equal((await h.call('plugins-surface', { mode: 'agent' })).ok, true)
  killActive = true
  await h.call('plugins-list', { refresh: true })
  assert.equal(pm._bundles.get(pkg).enabled, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r23sl_open'), true, 'blocked still-enabled slot bundle must not bypass masking via activeSlotPackages')
})

test('R23-P1-2: standalone loader plugin disabled and re-enabled with restart-required unmasks cleanly after a real host restart', async (t) => {
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r23-p1-2-home-')
  const pkg = 'r23-standalone-restart-pkg'
  const entryId = 'entry:r23-standalone'
  let rowEnabled = true
  const liveTools = [{ name: 'r23_standalone_tool' }]
  const makePm = () => {
    const pm = makePluginManager([], [], {})
    pm.listPlugins = async () => [{ entryId, moduleName: `${pkg}/index`, enabled: rowEnabled }]
    pm.setPluginEnabled = async (id, enabled) => {
      if (id === entryId) rowEnabled = Boolean(enabled)
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: Boolean(enabled) }
    }
    return pm
  }

  // Host process #1: disable with restart-required -> masks tool; then re-enable with restart-required -> stays masked until restart.
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      bundleTools: { [pkg]: ['r23_standalone_tool'] },
    }),
    services: {
      pluginManager: makePm(),
      tools: { definitions: () => liveTools.map(item => ({ ...item })) },
    },
  })
  await h1.rt.load()
  await h1.rt.reconcilePlugins()
  assert.equal((await h1.call('engine-plugins-toggle-plugin', { id: entryId, enabled: false })).ok, true)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'r23_standalone_tool'), true)
  // Gated re-enable refuses unbundled standalone entries fail-closed, keeping the mask intact before restart.
  const gatedReenable = await h1.call('engine-plugins-toggle-plugin', { id: entryId, enabled: true })
  assert.equal(gatedReenable.ok, false)
  assert.equal(gatedReenable.error?.code, 'bot/refused')
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'r23_standalone_tool'), true, 'still masked before host restart')
  await h1.stop()

  // Fresh host process #2 (new PluginManager instance): standalone entry is loaded enabled and clean -> stale mask must clear!
  rowEnabled = true
  const h2 = startRuntime({
    home: sharedHome,
    services: {
      pluginManager: makePm(),
      tools: { definitions: () => liveTools.map(item => ({ ...item })) },
    },
  })
  t.after(h2.stop)
  await h2.rt.load()
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.state.plugins.knownTools[pkg], undefined, 'stale standalone knownTools must clear after host restart when enabled and clean')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'r23_standalone_tool'), false, 'standalone loader tool must be unmasked after host restart')
})

test('R24-P1-1: Engine Settings live re-enable preserves restart-pending update and reinstall masks until real host restart', async (t) => {
  const sharedHome = tempDir(t, 'ds-bot-enforce-mask-r24-p1-1-home-')
  const dir = tempDir(t, 'ds-bot-enforce-mask-r24-p1-1-pkg-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r24-update-stale-pkg'
  const calls = []
  const makePm = (enabled = true) => {
    const pm = makePluginManager([makeBundle(pkg, dir, enabled)], calls, {
      disableApplication: 'restart-required',
      enableApplication: 'applied',
      updateBundle: (name, version, map) => {
        writeFileSync(join(dir, 'index.js'), 'export const rev = 2\n')
        const b = map.get(name)
        if (b) b.version = version || '2.0.0'
        return {
          result: { changed: true, application: 'restart-required', restartReason: 'no-hmr', bundle: name, registries: [] },
        }
      },
    })
    return pm
  }

  // Host process #1: updatePlugin triggers restart-required pre-disable + update.
  const pm1 = makePm(true)
  const h1 = startRuntime({
    home: sharedHome,
    state: pluginState({
      bundleTools: { [pkg]: ['r24_v1_tool'] },
    }),
    services: { pluginManager: pm1 },
  })
  await h1.rt.load()
  await h1.rt.reconcilePlugins()
  const upd = await h1.call('plugins-update', { id: `dsh:${pkg}`, version: '2.0.0' })
  assert.equal(upd.ok, true)
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'r24_v1_tool'), true, 'v1 tool must be masked after restart-required update')

  // Subsequent Engine Settings live enable (returns applied!) must NOT clear v1 mask or pendingRestart.
  const engEnable = await h1.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(engEnable.ok, true)
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true, 'Engine Settings live enable must keep pendingRestart for stale v1 code')
  assert.deepEqual(h1.rt.state.plugins.knownTools[pkg], ['r24_v1_tool'])
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'r24_v1_tool'), true, 'v1 tool must remain masked after Engine Settings live enable')

  // Toggling off then back on via Engine Settings must also keep v1 mask and update causality.
  assert.equal((await h1.call('engine-plugins-toggle-bundle', { name: pkg, enabled: false })).ok, true)
  assert.equal((await h1.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })).ok, true)
  assert.equal(h1.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h1.rt.isPluginToolBlockedForBot('bot-1', 'r24_v1_tool'), true, 'v1 tool must remain masked across disable/enable before real restart')
  await h1.stop()

  // Fresh host process #2 (new PluginManager instance = real host restart): v2 is now loaded cleanly -> unmasks!
  const pm2 = makePm(true)
  pm2._bundles.get(pkg).version = '2.0.0'
  const h2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: pm2 },
  })
  t.after(h2.stop)
  await h2.rt.load()
  await h2.rt.reconcilePlugins()
  assert.equal(h2.rt.plugins.summaryView().pendingRestart, false, 'real host restart must clear pendingRestart')
  assert.equal(h2.rt.state.plugins.knownTools[pkg], undefined, 'real host restart must clear stale v1 knownTools')
  assert.equal(h2.rt.isPluginToolBlockedForBot('bot-1', 'r24_v1_tool'), false)
})

test('R24-P1-2 & P2: per-entry explicit tool masking on restart-required disable, clean re-enable cleanup, and disabled reinstall mask', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r24-p1-2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r24-multi-entry-pkg'
  const entryA = 'entry:r24-a'
  const entryB = 'entry:r24-b'
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a`, tools: ['r24_entry_a_tool'] },
      { entryId: entryB, moduleName: `${pkg}/b`, tools: ['r24_entry_b_tool'] },
    ],
  }
  const pm = makePluginManager([bundle], [], {
    disableApplication: 'applied',
    enableApplication: 'applied',
    installBundle: (_spec, opts, map) => {
      const b = map.get(pkg) ?? bundle
      b.enabled = Boolean(opts.enabled)
      map.set(pkg, b)
      return { changed: true, application: 'applied', bundle: pkg, registries: [] }
    },
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA], tools: ['r24_entry_a_tool'] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB], tools: ['r24_entry_b_tool'] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r24_entry_a_tool', 'r24_entry_b_tool'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // 1. Disabling non-HMR entryA while entryB stays enabled surfaces pendingRestart and exact-masks
  // entryA's explicit tool WITHOUT over-masking healthy sibling entryB's tool.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true, 'disabled non-HMR entryA must report pendingRestart')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r24_entry_a_tool'), true, 'entryA explicit tool must be masked immediately')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r24_entry_b_tool'), false, 'healthy sibling entryB tool must remain unmasked')

  // 2. R24-P2-1: Re-enabling entryA with restart-required clears stale pending entry & mask so a later
  // applied bundle disable does not unnecessarily mask the bundle.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false, 're-enabling never-unloaded entryA clears pending entry')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r24_entry_a_tool'), false)

  // 3. R24-P2-2: Disable entryA again (restart-required), then reinstall disabled (enabled:false, applied):
  // Engine Settings plugins-install must sync pendingRestartEntries and persist the bundle mask.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  rowStates[entryB] = false
  const instDisabled = await h.call('engine-plugins-install', { spec: `link:${dir}`, enabled: false })
  assert.equal(instDisabled.ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r24_entry_a_tool'), true, 'disabled reinstall with pending non-HMR entry must persist mask')
})

test('R25-P1: host-trusted @deepseek-ai/dsh-cua-bundle still undergoes full-tree integrity verification before Engine Settings enable', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r25-p1-cua-')
  const outsideFile = join(tempDir(t, 'ds-bot-enforce-mask-r25-outside-'), 'secret.txt')
  writeFileSync(outsideFile, 'outside\n')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  symlinkSync(outsideFile, join(dir, 'escape.txt'))
  const pkg = '@deepseek-ai/dsh-cua-bundle'
  const entryId = 'entry:r25-cua'
  const calls = []
  const cuaBundle = {
    ...makeBundle(pkg, dir, false),
    availability: 'installation',
    removable: false,
    source: undefined,
    rows: [{ entryId, moduleName: pkg }],
  }
  const pm = makePluginManager([cuaBundle], calls, {
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [{ entryId, id: entryId, moduleName: pkg, bundleName: pkg, enabled: false }]
  pm.setPluginEnabled = async (id, enabled) => {
    calls.push(['setPluginEnabled', id, enabled])
    return { changed: true, application: 'applied', target: id, enabled: Boolean(enabled) }
  }
  const h = startRuntime({
    state: pluginState({}),
    services: {
      pluginManager: pm,
      loader: { async import() { return { resolveBundleDir: () => dir } } },
      profileContext: { installAnchor: dir, dir, name: 'ds-bot' },
    },
  })
  t.after(h.stop)
  await h.rt.load()

  const callsBefore = calls.length
  const bundleEnable = await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: true })
  assert.equal(bundleEnable.ok, false, 'host-trusted CUA bundle with symlink escape must fail closed before setBundleEnabled')
  assert.equal(bundleEnable.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBefore), [], 'setBundleEnabled must never run for unverifiable CUA bundle')

  const pluginEnable = await h.call('engine-plugins-toggle-plugin', { id: entryId, enabled: true })
  assert.equal(pluginEnable.ok, false, 'host-trusted CUA entry with symlink escape must fail closed before setPluginEnabled')
  assert.equal(pluginEnable.error?.code, 'bot/refused')
  assert.deepEqual(calls.slice(callsBefore), [], 'setPluginEnabled must never run for unverifiable CUA bundle')
})

test('R26-P1-1: per-entry restart-required prefix masks are not cancelled by the bundle own bundle-level toolPrefixes', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r26-p1-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r26-prefix-multi-pkg'
  const entryAlpha = 'entry:r26-alpha'
  const entryBeta = 'entry:r26-beta'
  const rowStates = { [entryAlpha]: true, [entryBeta]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryAlpha, moduleName: `${pkg}/alpha`, toolPrefixes: ['r26alpha_'] },
      { entryId: entryBeta, moduleName: `${pkg}/beta`, toolPrefixes: ['r26beta_'] },
    ],
  }
  const pm = makePluginManager([bundle], [], {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryAlpha, id: entryAlpha, moduleName: `${pkg}/alpha`, bundleName: pkg, enabled: rowStates[entryAlpha], toolPrefixes: ['r26alpha_'] },
    { entryId: entryBeta, id: entryBeta, moduleName: `${pkg}/beta`, bundleName: pkg, enabled: rowStates[entryBeta], toolPrefixes: ['r26beta_'] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryAlpha] || rowStates[entryBeta]
    }
    return enabled
      ? { changed: true, application: 'applied', target: id, enabled: true }
      : { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
  }
  const h = startRuntime({
    state: pluginState({
      custom: {
        [`dsh:${pkg}`]: {
          id: `dsh:${pkg}`,
          name: 'R26 Multi Prefix Plugin',
          kind: 'dsh',
          toolPrefixes: ['r26alpha_', 'r26beta_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryAlpha, enabled: false })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26alpha_run'), true, 'per-entry prefix mask must not be cancelled by bundle-level toolPrefixes')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26beta_run'), false, 'healthy sibling prefix must remain unmasked')

  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryAlpha, enabled: true })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26alpha_run'), false)
})

test('R26-P1-2: disabling a non-HMR entry with unknown per-entry tool surface fails closed to bundle-level mask', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r26-p1-2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r26-opaque-multi-pkg'
  const entryA = 'entry:r26-opaque-a'
  const entryB = 'entry:r26-opaque-b'
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a` },
      { entryId: entryB, moduleName: `${pkg}/b` },
    ],
  }
  const pm = makePluginManager([bundle], [], {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    return enabled
      ? { changed: true, application: 'applied', target: id, enabled: true }
      : { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: false }
  }
  const h = startRuntime({
    state: pluginState({
      bundleTools: { [pkg]: ['r26_opaque_tool_a', 'r26_opaque_tool_b'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // Without per-entry tool metadata, disabling non-HMR entryA must fail closed rather than leaving entryA callable.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26_opaque_tool_a'), true, 'unknown per-entry surface must fail closed to bundle-level mask')

  // Live re-enable of entryA clears cleanly.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.state.plugins.knownTools[pkg], undefined)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26_opaque_tool_a'), false)
})

test('R26-P1-3: active slot-bound multi-entry bundle enforces per-entry restart-required masks', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r26-p1-3-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r26-active-slot-multi-pkg'
  const id = `dsh:${pkg}`
  const entryA = 'entry:r26-slot-a'
  const entryB = 'entry:r26-slot-b'
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a`, tools: ['r26slot_a_run'], toolPrefixes: ['r26slot_a_'] },
      { entryId: entryB, moduleName: `${pkg}/b`, tools: ['r26slot_b_run'], toolPrefixes: ['r26slot_b_'] },
    ],
  }
  const pm = makePluginManager([bundle], [], {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA], tools: ['r26slot_a_run'], toolPrefixes: ['r26slot_a_'] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB], tools: ['r26slot_b_run'], toolPrefixes: ['r26slot_b_'] },
  ]
  pm.setPluginEnabled = async (entryId, enabled) => {
    if (entryId in rowStates) {
      rowStates[entryId] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    return enabled
      ? { changed: true, application: 'applied', target: entryId, enabled: true }
      : { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: entryId, enabled: false }
  }
  const h = startRuntime({
    state: pluginState({
      slots: { browser: id },
      snapshots: {
        [id]: {
          id,
          name: 'R26 Active Slot Multi-Entry Browser',
          kind: 'dsh',
          slot: 'browser',
          toolPrefixes: ['r26slot_a_', 'r26slot_b_'],
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
      bundleTools: { [pkg]: ['r26slot_a_run', 'r26slot_b_run'] },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(h.rt.plugins.getSlotActiveId('browser'), id, 'bundle must be active slot target')

  // Disabling non-HMR entryA on an active slot bundle must mask entryA's exact tools and prefixes
  // without being skipped by activeSlotPackages, while keeping healthy sibling entryB unmasked.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26slot_a_run'), true, 'active slot bundle must enforce per-entry exact tool mask')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26slot_a_extra'), true, 'active slot bundle must enforce per-entry prefix mask')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26slot_b_run'), false, 'healthy sibling entryB on active slot bundle must remain unmasked')

  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })).ok, true)
  assert.equal(h.rt.plugins.summaryView().pendingRestart, false)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r26slot_a_run'), false)
})

test('R27-P1-1: escalating from per-entry disable to bundle-wide disable or removal migrates per-entry masks into knownTools', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r27-p1-1-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r27-escalate-pkg'
  const entryA = 'entry:r27-a'
  const entryB = 'entry:r27-b'
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a`, tools: ['r27_secret_a'] },
      { entryId: entryB, moduleName: `${pkg}/b`, tools: ['r27_secret_b'] },
    ],
  }
  const pm = makePluginManager([bundle], [], {
    disableApplication: 'restart-required',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA], tools: ['r27_secret_a'] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB], tools: ['r27_secret_b'] },
  ]
  pm.setPluginEnabled = async (id, enabled) => {
    if (id in rowStates) {
      rowStates[id] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: id, enabled: Boolean(enabled) }
  }
  // Note: bundleTools[pkg] is intentionally empty (bundle was enabled before DS Bot started).
  const h = startRuntime({
    state: pluginState({}),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()

  // 1. Disable entryA only -> masked via pendingRestartEntryMasks.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })).ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r27_secret_a'), true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r27_secret_b'), false)

  // 2. Escalate to bundle-wide disable -> must migrate per-entry mask + bundle.rows tools into knownTools!
  rowStates[entryB] = false
  assert.equal((await h.call('engine-plugins-toggle-bundle', { name: pkg, enabled: false })).ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r27_secret_a'), true, 'bundle-wide disable must not drop per-entry mask')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r27_secret_b'), true, 'bundle-wide disable must also mask remaining row explicit tools')
  assert.ok(h.rt.state.plugins.knownTools[pkg]?.includes('r27_secret_a'))
})

test('R27-P1-2: syncExternalPluginToggle refuses to clear per-entry masks when post-reconcile disables or blocks the bundle', async (t) => {
  const dir = tempDir(t, 'ds-bot-enforce-mask-r27-p1-2-')
  writeFileSync(join(dir, 'index.js'), 'export const rev = 1\n')
  const pkg = 'r27-inactive-slot-multi-pkg'
  const id = `dsh:${pkg}`
  const entryA = 'entry:r27-slot-a'
  const entryB = 'entry:r27-slot-b'
  const rowStates = { [entryA]: true, [entryB]: true }
  const bundle = {
    ...makeBundle(pkg, dir, true),
    rows: [
      { entryId: entryA, moduleName: `${pkg}/a`, tools: ['r27_inact_a'] },
      { entryId: entryB, moduleName: `${pkg}/b`, tools: ['r27_inact_b'] },
    ],
  }
  const pm = makePluginManager([bundle], [], {
    disableApplication: 'applied',
    enableApplication: 'applied',
  })
  pm.listPlugins = async () => [
    { entryId: entryA, id: entryA, moduleName: `${pkg}/a`, bundleName: pkg, enabled: rowStates[entryA], tools: ['r27_inact_a'] },
    { entryId: entryB, id: entryB, moduleName: `${pkg}/b`, bundleName: pkg, enabled: rowStates[entryB], tools: ['r27_inact_b'] },
  ]
  pm.setPluginEnabled = async (entryId, enabled) => {
    if (entryId in rowStates) {
      rowStates[entryId] = Boolean(enabled)
      const b = pm._bundles.get(pkg)
      if (b) b.enabled = rowStates[entryA] || rowStates[entryB]
    }
    if (!enabled) {
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: entryId, enabled: false }
    }
    return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: entryId, enabled: true }
  }
  // Browser slot is on builtin:bot-browser, so `pkg` is an INACTIVE slot bundle!
  const h = startRuntime({
    state: pluginState({
      slots: { browser: 'builtin:bot-browser' },
      snapshots: {
        [id]: {
          id,
          name: 'R27 Inactive Slot Multi',
          kind: 'dsh',
          slot: 'browser',
          install: { packageName: pkg, spec: `link:${dir}` },
        },
      },
    }),
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  // Start with bundle enabled in host, disable entryA (restart-required) while entryB enabled -> masks r27_inact_a.
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: false })).ok, true)
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r27_inact_a'), true)

  // Now toggle entryA ON (restart-required): post-toggle reconcile disables the inactive slot bundle,
  // so syncExternalPluginToggle MUST NOT clear entryA's mask or unmask r27_inact_a!
  assert.equal((await h.call('engine-plugins-toggle-plugin', { id: entryA, enabled: true })).ok, true)
  assert.equal(pm._bundles.get(pkg).enabled, false, 'inactive slot bundle must be disabled by reconcile')
  assert.equal(h.rt.isPluginToolBlockedForBot('bot-1', 'r27_inact_a'), true, 'per-entry mask must stay enforced when reconcile disables inactive slot bundle')
})
