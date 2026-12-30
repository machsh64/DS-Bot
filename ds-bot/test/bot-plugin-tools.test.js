import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { reviewApproval } from '../src/host/approval-review.js'
import { fakeContext } from './fake-ctx.js'

function fakeCatalogFetch(entries = [], killEntries = []) {
  const payload = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    plugins: entries,
    ...(killEntries.length > 0 ? {
      killList: {
        schemaVersion: 1,
        issuedAt: new Date().toISOString(),
        entries: killEntries,
      },
    } : {}),
  }
  return async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function makeFakePluginManager(initialBundles = [], overrides = {}) {
  const bundles = initialBundles.map(b => ({
    official: false,
    availability: 'profile',
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
    ...b,
  }))
  const plugins = (overrides.plugins ?? []).map(p => ({ ...p }))
  const exemptions = { exemptions: {}, warnings: [], ...overrides.exemptions }
  const calls = []
  return {
    calls,
    bundles,
    plugins,
    async listBundles() {
      return bundles.map(b => ({ ...b }))
    },
    async listPlugins() {
      return plugins.map(p => ({ ...p }))
    },
    listVersionExemptions() {
      return {
        exemptions: { ...exemptions.exemptions },
        warnings: [...exemptions.warnings],
      }
    },
    async setPluginEnabled(entryId, enabled) {
      calls.push({ op: 'setPluginEnabled', entryId, enabled })
      if (overrides.setPluginEnabled) return overrides.setPluginEnabled(entryId, enabled, plugins)
      const p = plugins.find(item => item.entryId === entryId)
      if (!p) return { changed: false, application: 'failed', error: { code: 'unknown-plugin' } }
      p.enabled = Boolean(enabled)
      return { changed: true, application: 'applied', stage: 'enable', target: entryId }
    },
    async setVersionExemption(target, runtimeVersion, enabled, acceptRisk) {
      calls.push({ op: 'setVersionExemption', target, runtimeVersion, enabled, acceptRisk })
      if (overrides.setVersionExemption) return overrides.setVersionExemption(target, runtimeVersion, enabled, acceptRisk)
      return { changed: true, application: 'applied', stage: 'exemption', target }
    },
    async installBundle(spec, opts = {}) {
      calls.push({ op: 'installBundle', spec, opts })
      if (overrides.installBundle) return overrides.installBundle(spec, opts, bundles)
      const pkgName = spec.replace(/@[^/]+$/, '')
      const version = spec.includes('@') && !spec.startsWith('@')
        ? spec.split('@').pop()
        : spec.indexOf('@', 1) !== -1
          ? spec.slice(spec.indexOf('@', 1) + 1)
          : '1.0.0'
      const existing = bundles.find(b => b.name === pkgName)
      if (existing) {
        existing.version = version
        existing.enabled = opts.enabled !== false
      } else {
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version,
          enabled: opts.enabled !== false,
          removable: true,
          updatable: true,
          rows: [],
          overrides: [],
        })
      }
      return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ op: 'setBundleEnabled', name, enabled })
      if (overrides.setBundleEnabled) return overrides.setBundleEnabled(name, enabled, bundles)
      const b = bundles.find(item => item.name === name)
      if (!b) return { changed: false, application: 'failed', error: { code: 'unknown-plugin' } }
      b.enabled = Boolean(enabled)
      return { changed: true, application: 'applied', stage: 'enable', target: name }
    },
    async removeBundle(name) {
      calls.push({ op: 'removeBundle', name })
      if (overrides.removeBundle) return overrides.removeBundle(name, bundles)
      const at = bundles.findIndex(item => item.name === name)
      if (at !== -1) bundles.splice(at, 1)
      return { changed: true, application: 'applied', stage: 'remove', target: name }
    },
  }
}

function startEnv({
  state,
  bundles = [],
  catalog = [],
  killList = [],
  pmOverrides = {},
  withoutPm = false,
  approvalOutcome = 'allowed-once',
  withoutApproval = false,
  readOnly,
  runtimeVersion,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-bridge-'))
  const baseState = state ?? {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
      agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
    },
    rooms: {},
    plugins: { slots: {}, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseState))

  const pm = withoutPm ? null : makeFakePluginManager(bundles, pmOverrides)
  const approvalRequests = []
  const approvalService = withoutApproval ? undefined : {
    async request(req) {
      approvalRequests.push(req)
      if (typeof approvalOutcome === 'function') return approvalOutcome(req)
      return approvalOutcome
    },
  }
  const services = {
    ...(pm ? { pluginManager: pm } : {}),
    ...(approvalService ? { approval: approvalService } : {}),
    ...(runtimeVersion ? {
      loader: {
        import: async mod => (mod === '@deepseek-ai/dsh-app-boot' ? { getDshRuntimeVersion: () => runtimeVersion } : {}),
      },
    } : {}),
  }
  const ctx = fakeContext({ services })
  if (withoutApproval) {
    const origGet = ctx.get.bind(ctx)
    ctx.get = key => (key === 'approval' ? undefined : origGet(key))
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: fakeCatalogFetch(catalog, killList),
    // Provide a guaranteed-existing path so built-in Bot Browser passes the
    // local-executable check on headless CI/Colab hosts without Chromium installed.
    browserExecutablePath: process.execPath,
  })
  if (readOnly) rt.readOnly = () => readOnly

  const recordedEvidence = []
  if (!withoutApproval) {
    rt.requestActionApproval = async (req, evidence) => {
      recordedEvidence.push(evidence)
      return approvalService.request(req)
    }
  }

  let nextCalls = 0
  const invokePluginManager = async (args, { botId = 'agy1', sessionId, signal } = {}) => {
    const sid = sessionId ?? baseState.bots[botId]?.sessionId ?? `sess-${botId}`
    const exec = {
      name: 'plugin_manager',
      callId: 'pm-call-1',
      arguments: args,
      agent: { id: sid, session: { id: sid } },
      signal: signal ?? new AbortController().signal,
    }
    const listeners = ctx.listeners.get('tools/execute') ?? []
    const bridge = listeners.find(fn => fn.name === 'bridgeBotPluginManager')
    assert.ok(bridge, 'bridgeBotPluginManager listener must be registered on tools/execute')
    const res = await bridge(exec, async () => {
      nextCalls += 1
      return { isError: false, value: JSON.stringify({ passthrough: true, action: args.action }) }
    })
    return { raw: res, parsed: JSON.parse(res.value) }
  }

  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    ctx,
    rt,
    pm,
    invokePluginManager,
    getNextCalls: () => nextCalls,
    approvalRequests,
    recordedEvidence,
    stop,
    home,
  }
}

test('zero new tools added to rt.teamTools; list_* bypasses danger-full-access prompt while classic sessions pass through', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-ego-browser',
        version: '0.5.1',
        enabled: true,
        removable: true,
        meta: { title: 'Ego Browser' },
        rows: [{ rowId: 'ego-row', moduleName: 'dsh-ego-browser', entryId: 'entry-ego', meta: { title: 'Ego' } }],
      },
    ],
    pmOverrides: {
      plugins: [{ entryId: 'entry-ego', moduleName: 'dsh-ego-browser', patchId: 'ego-row', enabled: true, meta: { title: 'Ego' } }],
      exemptions: { exemptions: { 'pkg@1.0.0': ['0.9.0'] }, warnings: [] },
    },
    runtimeVersion: '0.10.2',
  })
  t.after(env.stop)
  await env.rt.load()

  assert.equal(env.rt.teamTools.some(tool => tool.name === 'list_plugins' || tool.name === 'manage_plugin'), false)

  // Read-only list_bundles runs directly without DSH next() (no danger-full-access prompt) or approval.
  const listRes = await env.invokePluginManager({ action: 'list_bundles' }, { botId: 'agy1' })
  assert.equal(env.getNextCalls(), 0)
  assert.equal(env.approvalRequests.length, 0)
  assert.equal(listRes.parsed.total, 1)
  assert.equal(listRes.parsed.entries[0].name, 'dsh-ego-browser')
  assert.equal(listRes.parsed.entries[0].meta, undefined)
  assert.equal(listRes.parsed.entries[0].dsBotId, 'dsh:dsh-ego-browser')
  assert.equal(listRes.parsed.entries[0].slot, 'browser')

  // list_plugins and list_version_exemptions also run directly without approval or next().
  const listPluginsRes = await env.invokePluginManager({ action: 'list_plugins' }, { botId: 'agy1' })
  assert.equal(listPluginsRes.parsed.total, 1)
  assert.equal(listPluginsRes.parsed.entries[0].entryId, 'entry-ego')
  assert.equal(listPluginsRes.parsed.entries[0].meta, undefined)

  const listExemptRes = await env.invokePluginManager({ action: 'list_version_exemptions' }, { botId: 'agy1' })
  assert.deepEqual(listExemptRes.parsed.exemptions, { 'pkg@1.0.0': ['0.9.0'] })
  assert.equal(listExemptRes.parsed.runtimeVersion, '0.10.2')
  assert.equal(env.getNextCalls(), 0)
  assert.equal(env.approvalRequests.length, 0)

  // Unknown actions fail fast on Bot sessions without falling through to next().
  const badRes = await env.invokePluginManager({ action: 'drop_everything' }, { botId: 'agy1' })
  assert.equal(badRes.parsed.application, 'failed')
  assert.equal(badRes.parsed.error.code, 'invalid-spec')
  assert.equal(env.getNextCalls(), 0)

  // Non-Bot classic session passes straight through.
  const classicRes = await env.invokePluginManager(
    { action: 'remove_bundle', target: 'dsh-ego-browser' },
    { sessionId: 'classic-session-1' },
  )
  assert.equal(classicRes.parsed.passthrough, true)
  assert.equal(env.getNextCalls(), 1)
})

test('plugin_manager remove_bundle removes dsh-ego-browser, resets browser slot to builtin:bot-browser, and requires human approval', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
    ],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: { browser: 'dsh:dsh-ego-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const { parsed } = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' }, { botId: 'agy1' })
  assert.equal(parsed.changed, true)
  assert.equal(parsed.application, 'applied')
  assert.equal(parsed.slot, 'browser')
  assert.equal(parsed.slotActive, 'builtin:bot-browser')
  assert.equal(env.rt.state.plugins.slots.browser, 'builtin:bot-browser')
  assert.equal(env.pm.calls.some(c => c.op === 'removeBundle' && c.name === 'dsh-ego-browser'), true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.recordedEvidence[0].kind, 'plugin')
  assert.equal(env.recordedEvidence[0].persistent, true)
  assert.match(env.approvalRequests[0].displayReason.zh, /卸载插件/)
  assert.match(env.approvalRequests[0].displayReason.zh, /恢复默认（builtin:bot-browser）/)
})

test('plugin_manager remove_bundle reports restart-required cleanly and blocks system/non-removable bundles before approval', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
      { name: 'locked-bundle', version: '1.0.0', enabled: true, removable: false },
    ],
    pmOverrides: {
      removeBundle: (name, bundles) => {
        const at = bundles.findIndex(b => b.name === name)
        if (at !== -1) bundles.splice(at, 1)
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'remove', target: name }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const sysRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'ds-bot' })
  assert.equal(sysRes.parsed.application, 'failed')
  assert.equal(sysRes.parsed.error.code, 'not-removable')

  const lockedRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'locked-bundle' })
  assert.equal(lockedRes.parsed.application, 'failed')
  assert.equal(lockedRes.parsed.error.code, 'not-removable')
  assert.equal(env.approvalRequests.length, 0)

  const remRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(remRes.parsed.application, 'restart-required')
  assert.equal(remRes.parsed.restartReason, 'no-hmr')
  assert.match(remRes.parsed.nextStep, /restart DS Bot/)
})

test('plugin_manager install_bundle enforces kill-list before approval, handles pendingBuilds/approvedBuilds, registry, enabled:false, and catalog/retired slot disclosure', async (t) => {
  let requireBuildApproval = true
  const env = startEnv({
    catalog: [
      {
        id: 'dsh:bad-plugin',
        name: 'Bad Plugin',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'bad-plugin@1.0.0', packageName: 'bad-plugin' },
      },
      {
        id: 'dsh:acme-native',
        name: 'Acme Native',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'acme-native@1.0.0', packageName: 'acme-native' },
      },
      {
        id: 'dsh:catalog-browser',
        name: 'Catalog Browser',
        category: 'browser',
        slot: 'browser',
        kind: 'dsh',
        toolPrefixes: ['catb_'],
        install: { spec: '@org/catalog-browser@1.0.0', packageName: '@org/catalog-browser' },
      },
    ],
    killList: [{ id: 'dsh:bad-plugin', reason: 'Malicious release' }],
    pmOverrides: {
      installBundle: (spec, opts, bundles) => {
        if (spec.startsWith('acme-native') && requireBuildApproval && !(opts.approvedBuilds ?? []).includes('acme-native')) {
          return {
            changed: false,
            application: 'failed',
            error: { code: 'operation-error', diagnostic: 'build scripts blocked' },
            pendingBuilds: ['acme-native'],
          }
        }
        const pkgName = spec.replace(/@[^/]+$/, '')
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version: '1.0.0',
          enabled: opts.enabled !== false,
          removable: true,
          updatable: true,
          rows: [],
          overrides: [],
        })
        return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Killed plugin rejected BEFORE opening approval card.
  const killed = await env.invokePluginManager({ action: 'install_bundle', target: 'bad-plugin@1.0.0' })
  assert.equal(killed.parsed.application, 'failed')
  assert.match(killed.parsed.error.diagnostic, /Malicious release|kill list/i)
  assert.equal(env.approvalRequests.length, 0)

  // pendingBuilds surfaced, then succeeds with approvedBuilds + custom registry.
  const first = await env.invokePluginManager({ action: 'install_bundle', target: 'acme-native@1.0.0', registry: 'https://registry.example.com' })
  assert.equal(first.parsed.application, 'failed')
  assert.deepEqual(first.parsed.pendingBuilds, ['acme-native'])
  assert.match(env.approvalRequests.at(-1).displayReason.en, /registry\.example\.com/)

  requireBuildApproval = false
  const second = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'acme-native@1.0.0',
    approvedBuilds: ['acme-native'],
    enabled: false,
  })
  assert.equal(second.parsed.application, 'applied')
  assert.equal(env.pm.bundles.find(b => b.name === 'acme-native')?.enabled, false)

  // Already-installed package refused before approval.
  const beforeCount = env.approvalRequests.length
  const dup = await env.invokePluginManager({ action: 'install_bundle', target: 'acme-native@2.0.0' })
  assert.equal(dup.parsed.error.code, 'already-installed')
  assert.equal(env.approvalRequests.length, beforeCount)

  // Scoped catalog slot plugin discloses AND applies browser slot switch.
  const slotRes = await env.invokePluginManager({ action: 'install_bundle', target: '@org/catalog-browser@1.0.0' })
  assert.equal(slotRes.parsed.application, 'applied')
  assert.equal(slotRes.parsed.slot, 'browser')
  assert.equal(env.rt.state.plugins.slots.browser, 'dsh:catalog-browser')
  assert.match(env.approvalRequests.at(-1).displayReason.en, /switch the team "browser" slot/)
  assert.match(env.approvalRequests.at(-1).displayReason.zh, /切换团队的「browser」槽位/)
})

test('plugin_manager set_bundle toggles bundles with slot disclosure and blocks background tasks, read-only hosts, and rejected/missing approvals', async (t) => {
  const env = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true }],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: { browser: 'dsh:dsh-ego-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Disabling active browser slot bundle fails closed to builtin:readonly and discloses it.
  const dis = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-ego-browser', enabled: false })
  assert.equal(dis.parsed.application, 'applied')
  assert.equal(dis.parsed.slotActive, 'builtin:readonly')
  assert.match(env.approvalRequests.at(-1).displayReason.en, /switch the team "browser" slot to read-only \(builtin:readonly\)/)

  // Disabling builtin:readonly or an already-inactive browser bundle never prompts with a misleading slot-switch approval.
  const approvalsBeforeReadonly = env.approvalRequests.length
  const roDis = await env.invokePluginManager({ action: 'set_bundle', target: 'builtin:readonly', enabled: false })
  assert.equal(roDis.parsed.application, 'failed')
  assert.equal(roDis.parsed.error.code, 'unknown-plugin')
  const secondDis = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-ego-browser', enabled: false })
  assert.equal(secondDis.parsed.application, 'applied')
  assert.equal(secondDis.parsed.changed, false)
  assert.equal(env.approvalRequests.length, approvalsBeforeReadonly)

  // Background task is refused before approval.
  env.rt.taskOwners.set('task-sess', { botId: 'chief', taskId: 't1' })
  env.rt.chatOwners.set('task-sess', 'chief')
  const beforeCount = env.approvalRequests.length
  const taskRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' }, { sessionId: 'task-sess' })
  assert.equal(taskRes.parsed.application, 'failed')
  assert.match(taskRes.parsed.error.diagnostic, /Background tasks cannot/)
  assert.equal(env.approvalRequests.length, beforeCount)

  // Read-only host is refused before approval.
  env.rt.readOnly = () => 'Another DS Bot window is open.'
  const roRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(roRes.parsed.application, 'failed')
  assert.match(roRes.parsed.error.diagnostic, /Cannot manage plugins right now/)
  assert.equal(env.approvalRequests.length, beforeCount)

  // Rejected approval fails closed.
  const rejEnv = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: false, removable: true }],
    approvalOutcome: 'rejected',
  })
  t.after(rejEnv.stop)
  await rejEnv.rt.load()
  const rejRes = await rejEnv.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(rejRes.parsed.application, 'failed')
  assert.match(rejRes.parsed.error.diagnostic, /Settings → Plugins/)
  assert.equal(rejEnv.pm.calls.length, 0)

  // Missing approval service fails closed.
  const noAppEnv = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: false, removable: true }],
    withoutApproval: true,
  })
  t.after(noAppEnv.stop)
  await noAppEnv.rt.load()
  const noAppRes = await noAppEnv.invokePluginManager({ action: 'remove_bundle', target: 'dsh-ego-browser' })
  assert.equal(noAppRes.parsed.application, 'failed')
  assert.equal(noAppEnv.pm.calls.length, 0)
})

test('automatic approval review forces policy-manual for plugin_manager and kind=plugin', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  for (const [toolName, evidence] of [
    ['plugin_manager', { kind: 'plugin', persistent: true, action: 'remove_bundle', target: 'dsh-ego-browser' }],
    ['plugin_manager', { kind: 'tool', tool: 'plugin_manager', arguments: { action: 'set_plugin', target: 'p1', enabled: false } }],
  ]) {
    await assert.rejects(
      () => reviewApproval(env.rt, {
        request: { toolName, reason: 'Allow agy1 to change plugin?' },
        owner: { botId: 'agy1', sessionId: 'sess-agy1', ownerSessionId: 'sess-agy1' },
        evidence,
        signal: new AbortController().signal,
      }),
      err => err?.code === 'policy-manual',
    )
  }
})

test('local-agent bridge includes plugin_manager and background tasks guard plugin_manager', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  // Background task guard blocks plugin_manager directly.
  env.rt.taskOwners.set('task-sess', { botId: 'chief', taskId: 't1' })
  env.rt.chatOwners.set('task-sess', 'chief')
  const guardReason = env.ctx.guards
    .map(fn => fn({ name: 'plugin_manager', agent: { id: 'task-sess' }, arguments: { action: 'remove_bundle', target: 'dsh-ego-browser' } }))
    .find(Boolean)
  assert.match(String(guardReason ?? ''), /Background tasks cannot manage plugins/)

  // Ordinary Bot session is NOT blocked by ctx.tools.guard (plugin_manager stays available).
  const normalGuard = env.ctx.guards
    .map(fn => fn({ name: 'plugin_manager', agent: { id: 'sess-chief' }, arguments: { action: 'list_bundles' } }))
    .find(Boolean)
  assert.equal(normalGuard, undefined)
})

test('set_plugin and set_version_exemption enforce security guards and mandatory human approval without falling through', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-ego-browser',
        version: '0.5.1',
        enabled: true,
        removable: true,
        rows: [{ rowId: 'ego-row', moduleName: 'dsh-ego-browser', entryId: 'entry-ego' }],
      },
      {
        name: 'dsh-killed-plugin',
        version: '1.0.0',
        enabled: false,
        removable: true,
        rows: [{ rowId: 'killed-row', moduleName: 'dsh-killed-plugin', entryId: 'entry-killed' }],
      },
      {
        name: 'dsh-normal-plugin',
        version: '1.0.0',
        enabled: true,
        removable: true,
        rows: [{ rowId: 'norm-row', moduleName: 'dsh-normal-plugin', entryId: 'entry-norm' }],
      },
    ],
    killList: [{ id: 'dsh:dsh-killed-plugin', reason: 'Compromised' }],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-sys', moduleName: 'ds-bot/host', patchId: 'sys-row', enabled: true },
        { entryId: 'entry-ego', moduleName: 'dsh-ego-browser', patchId: 'ego-row', enabled: true },
        { entryId: 'entry-killed', moduleName: 'dsh-killed-plugin', patchId: 'killed-row', enabled: false },
        { entryId: 'entry-norm', moduleName: 'dsh-normal-plugin', patchId: 'norm-row', enabled: true },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // System bundle entry refused before approval.
  const sysRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-sys', enabled: false })
  assert.equal(sysRes.parsed.application, 'failed')
  assert.equal(sysRes.parsed.error.code, 'management-required')
  assert.equal(env.approvalRequests.length, 0)

  // Slot-managed bundle entry directs Bot to use set_bundle instead.
  const slotRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-ego', enabled: false })
  assert.equal(slotRes.parsed.application, 'failed')
  assert.match(slotRes.parsed.error.diagnostic, /set_bundle/)
  assert.equal(env.approvalRequests.length, 0)

  // Killed bundle entry cannot be enabled.
  const killedRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-killed', enabled: true })
  assert.equal(killedRes.parsed.application, 'failed')
  assert.match(killedRes.parsed.error.diagnostic, /kill list/)
  assert.equal(env.approvalRequests.length, 0)

  // Normal plugin entry requires human approval and executes directly (never calling next()).
  const normRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-norm', enabled: false })
  assert.equal(normRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.recordedEvidence[0].kind, 'plugin')
  assert.equal(env.recordedEvidence[0].action, 'set_plugin')
  assert.equal(env.pm.calls.some(c => c.op === 'setPluginEnabled' && c.entryId === 'entry-norm' && c.enabled === false), true)
  assert.equal(env.getNextCalls(), 0)

  // set_version_exemption requires acceptRisk: true when granting before approval.
  const noRiskRes = await env.invokePluginManager({
    action: 'set_version_exemption',
    target: 'dsh-normal-plugin@1.0.0',
    runtimeVersion: '0.9.0',
    enabled: true,
  })
  assert.equal(noRiskRes.parsed.application, 'failed')
  assert.match(noRiskRes.parsed.error.diagnostic, /acceptRisk/)
  assert.equal(env.approvalRequests.length, 1)

  // With acceptRisk: true, requests human approval with crash/data-loss copy and calls pluginManager directly.
  const exemptRes = await env.invokePluginManager({
    action: 'set_version_exemption',
    target: 'dsh-normal-plugin@1.0.0',
    runtimeVersion: '0.9.0',
    enabled: true,
    acceptRisk: true,
  })
  assert.equal(exemptRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 2)
  assert.match(env.approvalRequests[1].displayReason.zh, /崩溃或数据丢失/)
  assert.equal(env.pm.calls.some(c => c.op === 'setVersionExemption' && c.target === 'dsh-normal-plugin@1.0.0'), true)
  assert.equal(env.getNextCalls(), 0)
})

test('set_bundle/remove_bundle propagate overridden, skip no-op prompts, and set_plugin fails closed on unknown owner or heuristic system bundle', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'dsh-overridden-pkg',
        version: '1.0.0',
        enabled: false,
        removable: true,
        rows: [{ rowId: 'ov-row', moduleName: 'dsh-overridden-pkg', entryId: 'entry-ov' }],
      },
      {
        name: 'custom-host-engine',
        version: '1.0.0',
        enabled: true,
        removable: false,
        optional: false,
        readOnlyReason: 'management-required',
        rows: [{ rowId: 'eng-row', moduleName: 'custom-host-engine/ui', entryId: 'entry-eng' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-eng', moduleName: 'custom-host-engine/ui', patchId: 'eng-row', enabled: true },
        { entryId: 'entry-unknown', moduleName: '', patchId: 'orphan-row', enabled: false },
      ],
      setBundleEnabled: name => ({ changed: true, application: 'overridden', stage: 'enable', target: name }),
      removeBundle: name => ({ changed: true, application: 'overridden', stage: 'remove', target: name }),
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // Non-slot set_bundle no-op returns changed:false without opening an approval card.
  const noopRes = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-overridden-pkg', enabled: false })
  assert.equal(noopRes.parsed.changed, false)
  assert.equal(noopRes.parsed.application, 'applied')
  assert.equal(env.approvalRequests.length, 0)

  // set_bundle propagates `overridden` with nextStep instead of falsely claiming `applied`.
  const ovSet = await env.invokePluginManager({ action: 'set_bundle', target: 'dsh-overridden-pkg', enabled: true })
  assert.equal(ovSet.parsed.application, 'overridden')
  assert.match(ovSet.parsed.nextStep, /overrides it/)

  // remove_bundle propagates `overridden` too.
  const ovRem = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh-overridden-pkg' })
  assert.equal(ovRem.parsed.application, 'overridden')
  assert.match(ovRem.parsed.nextStep, /overrides/)

  // Heuristic system bundle (`management-required` + non-removable + non-optional) is blocked on set_plugin.
  const engRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-eng', enabled: false })
  assert.equal(engRes.parsed.application, 'failed')
  assert.equal(engRes.parsed.error.code, 'management-required')

  // Unresolvable owning bundle fails closed on enable before approval.
  const unkRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-unknown', enabled: true })
  assert.equal(unkRes.parsed.application, 'failed')
  assert.match(unkRes.parsed.error.diagnostic, /owning bundle/)
})

test('bridge returns truthful Computer use guidance for @deepseek-ai/dsh-cua-bundle and allows removing legacy custom records', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: '@deepseek-ai/dsh-cua-bundle',
        version: '0.2.2-rc.5',
        enabled: true,
        installed: true,
        removable: true,
        optional: true,
        rows: [{ rowId: 'cua-row', moduleName: '@deepseek-ai/dsh-cua-bundle', entryId: 'entry-cua' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry-cua', moduleName: '@deepseek-ai/dsh-cua-bundle', patchId: 'cua-row', enabled: true },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()

  // install_bundle, set_bundle, set_plugin, and non-custom remove_bundle all return
  // truthful Computer use guidance (not "host system bundle") without requesting approval.
  const installRes = await env.invokePluginManager({ action: 'install_bundle', target: '@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5' })
  assert.equal(installRes.parsed.application, 'failed')
  assert.equal(installRes.parsed.error.code, 'management-required')
  assert.match(installRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)
  assert.doesNotMatch(installRes.parsed.error.diagnostic, /host system bundle/)

  // pnpm/npm alias targeting @deepseek-ai/dsh-cua-bundle OR using it as the dependency key
  // are both blocked before approval.
  for (const target of [
    'cua-shadow@npm:@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5',
    '@deepseek-ai/dsh-cua-bundle@npm:some-other-pkg@1.0.0',
  ]) {
    const aliasInstallRes = await env.invokePluginManager({
      action: 'install_bundle',
      target,
    })
    assert.equal(aliasInstallRes.parsed.application, 'failed')
    assert.equal(aliasInstallRes.parsed.error.code, 'management-required')
    assert.match(aliasInstallRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)
  }

  const setBundleRes = await env.invokePluginManager({ action: 'set_bundle', target: '@deepseek-ai/dsh-cua-bundle', enabled: false })
  assert.equal(setBundleRes.parsed.application, 'failed')
  assert.equal(setBundleRes.parsed.error.code, 'management-required')
  assert.match(setBundleRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)

  const setPluginRes = await env.invokePluginManager({ action: 'set_plugin', target: 'entry-cua', enabled: false })
  assert.equal(setPluginRes.parsed.application, 'failed')
  assert.equal(setPluginRes.parsed.error.code, 'management-required')
  assert.match(setPluginRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)

  const removePlainRes = await env.invokePluginManager({ action: 'remove_bundle', target: '@deepseek-ai/dsh-cua-bundle' })
  assert.equal(removePlainRes.parsed.application, 'failed')
  assert.equal(removePlainRes.parsed.error.code, 'management-required')
  assert.match(removePlainRes.parsed.error.diagnostic, /Settings → Tools → Computer use/)
  assert.equal(env.approvalRequests.length, 0)

  // A legacy Bot-side custom record for @deepseek-ai/dsh-cua-bundle CAN be removed via remove_bundle
  // (deleting only the Bot record without uninstalling or disabling Engine's CUA bundle).
  env.rt.state.plugins.custom['dsh:@deepseek-ai/dsh-cua-bundle'] = {
    id: 'dsh:@deepseek-ai/dsh-cua-bundle',
    name: 'Legacy CUA',
    kind: 'dsh',
    packageName: '@deepseek-ai/dsh-cua-bundle',
    install: { spec: '@deepseek-ai/dsh-cua-bundle', packageName: '@deepseek-ai/dsh-cua-bundle' },
  }
  await env.rt.save()

  const removeLegacyRes = await env.invokePluginManager({ action: 'remove_bundle', target: 'dsh:@deepseek-ai/dsh-cua-bundle' })
  assert.equal(removeLegacyRes.parsed.application, 'applied')
  assert.equal(removeLegacyRes.parsed.changed, true)
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.rt.state.plugins.custom['dsh:@deepseek-ai/dsh-cua-bundle'], undefined, 'legacy Bot record removed')
  assert.equal(env.pm.calls.some(c => c.op === 'removeBundle' && c.name === '@deepseek-ai/dsh-cua-bundle'), false, 'Engine CUA bundle is not uninstalled')
  assert.equal(env.pm.calls.some(c => c.op === 'setBundleEnabled' && c.name === '@deepseek-ai/dsh-cua-bundle'), false, 'Engine CUA bundle is not disabled')
})

test('install_bundle checks alias dependency key rather than target package for already-installed', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: 'example-tools',
        version: '1.0.0',
        enabled: true,
        installed: true,
        removable: true,
        rows: [],
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  // Fresh unused alias pointing at an already-installed target is NOT falsely rejected as already-installed.
  const freshAlias = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'example-tools-test@npm:example-tools@1.0.0',
  })
  assert.equal(freshAlias.parsed.application, 'applied')
  assert.equal(env.approvalRequests.length, 1)

  // Re-installing the now-installed alias IS rejected as already-installed without requesting approval.
  const dupAlias = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'example-tools-test@npm:example-tools@1.0.0',
  })
  assert.equal(dupAlias.parsed.application, 'failed')
  assert.equal(dupAlias.parsed.error.code, 'already-installed')
  assert.equal(env.approvalRequests.length, 1)
})

test('set_bundle and set_plugin reject enabling unsupported-platform bundles before prompting approval while still allowing disable', async (t) => {
  const env = startEnv({
    bundles: [
      {
        name: '@vendor/darwin-only-bundle',
        version: '1.0.0',
        enabled: false,
        installed: true,
        removable: true,
        error: { code: 'unsupported-platform' },
        rows: [{ rowId: 'darwin-row', moduleName: '@vendor/darwin-only-bundle/index', entryId: 'entry:darwin' }],
      },
      {
        name: '@vendor/darwin-synced-enabled',
        version: '1.0.0',
        enabled: true,
        installed: true,
        removable: true,
        error: { code: 'unsupported-platform' },
        rows: [{ rowId: 'darwin-enabled-row', moduleName: '@vendor/darwin-synced-enabled/index', entryId: 'entry:darwin-on' }],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry:darwin', patchId: 'darwin-row', moduleName: '@vendor/darwin-only-bundle/index', enabled: false },
        { entryId: 'entry:darwin-on', patchId: 'darwin-enabled-row', moduleName: '@vendor/darwin-synced-enabled/index', enabled: true },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const enableBundle = await env.invokePluginManager({
    action: 'set_bundle',
    target: '@vendor/darwin-only-bundle',
    enabled: true,
  })
  assert.equal(enableBundle.parsed.application, 'failed')
  assert.equal(enableBundle.parsed.error.code, 'unsupported-platform')
  assert.equal(env.approvalRequests.length, 0, 'must refuse before prompting user approval')

  const enableEntry = await env.invokePluginManager({
    action: 'set_plugin',
    target: 'entry:darwin',
    enabled: true,
  })
  assert.equal(enableEntry.parsed.application, 'failed')
  assert.equal(enableEntry.parsed.error.code, 'unsupported-platform')
  assert.equal(env.approvalRequests.length, 0, 'set_plugin must refuse before prompting user approval')

  // Disabling an already-enabled unsupported-platform bundle remains allowed (with approval).
  const disableBundle = await env.invokePluginManager({
    action: 'set_bundle',
    target: '@vendor/darwin-synced-enabled',
    enabled: false,
  })
  assert.equal(disableBundle.parsed.application, 'applied')
  assert.equal(env.approvalRequests.length, 1)
})

test('set_version_exemption rejects @deepseek-ai/dsh-cua-bundle plus its component packages and install_bundle blocks opaque specs when Engine CUA is enabled before prompting approval', async (t) => {
  const env = startEnv({
    runtimeVersion: '0.2.2',
    bundles: [
      {
        name: '@deepseek-ai/dsh-cua-bundle',
        official: true,
        availability: 'installation',
        version: '0.2.2-rc.5',
        enabled: true,
        installed: false,
        removable: false,
        rows: [
          { rowId: 'cua-provider-registry', moduleName: '@deepseek-ai/dsh-computer-use' },
          { rowId: 'cua', moduleName: '@deepseek-ai/dsh-experimental-cua-macos' },
          { rowId: 'cua-extra', moduleName: '@deepseek-ai/dsh-cua-future-component/entry' },
        ],
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  for (const target of [
    '@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5',
    '@deepseek-ai/dsh-experimental-cua-macos@0.2.2-rc.5',
    '@deepseek-ai/dsh-computer-use@0.2.2-rc.5',
    '@deepseek-ai/dsh-cua-future-component@0.2.3',
  ]) {
    for (const enabled of [true, false]) {
      const res = await env.invokePluginManager({
        action: 'set_version_exemption',
        target,
        runtimeVersion: '0.2.2',
        enabled,
        ...(enabled ? { acceptRisk: true } : {}),
      })
      assert.equal(res.parsed.application, 'failed', `${target} (enabled=${enabled}) must be rejected`)
      assert.equal(res.parsed.error.code, 'management-required')
      assert.match(res.parsed.error.diagnostic, /Settings → Tools → Computer use/)
    }
  }

  const opaqueInstall = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'https://example.test/opaque-plugin.tgz',
  })
  assert.equal(opaqueInstall.parsed.application, 'failed')
  assert.match(opaqueInstall.parsed.error.diagnostic, /@deepseek-ai\/dsh-cua-bundle/)
  assert.equal(env.approvalRequests.length, 0, 'both set_version_exemption for CUA/components and opaque install while CUA is enabled fail before prompting approval')
})

test('set_plugin blocks unmatched CUA component entries and install_bundle reports unsupported-platform installs disabled with clear nextStep', async (t) => {
  const env = startEnv({
    pmOverrides: {
      plugins: [
        { entryId: 'entry:cua-orphan', moduleName: '@deepseek-ai/dsh-computer-use/index', enabled: false },
      ],
      installBundle(spec, opts, bundles) {
        const pkgName = spec.replace(/@[^/]+$/, '')
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version: '1.0.0',
          enabled: opts?.enabled === false ? false : true,
          removable: true,
          updatable: true,
          error: { code: 'unsupported-platform' },
          rows: [],
          overrides: [],
        })
        return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const setPluginRes = await env.invokePluginManager({
    action: 'set_plugin',
    target: 'entry:cua-orphan',
    enabled: true,
  })
  assert.equal(setPluginRes.parsed.application, 'failed')
  assert.equal(setPluginRes.parsed.error.code, 'management-required')
  assert.equal(env.approvalRequests.length, 0, 'unmatched CUA component entry is blocked before prompting approval')

  const installRes = await env.invokePluginManager({
    action: 'install_bundle',
    target: '@vendor/mac-only-tool@1.0.0',
  })
  assert.equal(installRes.parsed.application, 'applied')
  assert.match(installRes.parsed.nextStep ?? '', /not supported on this platform/i)
  assert.equal(
    env.pm.calls.some(c => c.op === 'setBundleEnabled' && c.name === '@vendor/mac-only-tool' && c.enabled === true),
    false,
    'bridge install_bundle must not enable an unsupported-platform bundle',
  )
})

test('install_bundle manual fallback quotes &path: specs and suppresses CLI hint for custom registries or unsafe shell metacharacters', async (t) => {
  const env = startEnv({
    withoutPm: true,
    catalog: [
      {
        id: 'dsh:ds-bot-plugin-thread-map',
        name: 'Thread Map',
        category: 'productivity',
        kind: 'dsh',
        featured: false,
        install: {
          spec: 'github:Fei-Craft/ds-bot-plugins#c4deb89268b8c04d33c09d6e4f2b82a596c4565a&path:plugins/thread-map',
          packageName: 'ds-bot-plugin-thread-map',
        },
      },
      {
        id: 'dsh:dsbot-starboard',
        name: 'DSBot Starboard',
        category: 'tools',
        kind: 'dsh',
        install: {
          spec: 'dsbot-starboard@0.2.4',
          packageName: 'dsbot-starboard',
        },
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  // 1. Pinned GitHub &path: plugin from catalog gets double-quoted CLI command.
  const pathRes = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'ds-bot-plugin-thread-map',
  })
  assert.equal(pathRes.parsed.application, 'failed')
  assert.match(
    pathRes.parsed.error.diagnostic,
    /dsh plugin --profile <profile> add "github:Fei-Craft\/ds-bot-plugins#[0-9a-f]{40}&path:plugins\/thread-map"/,
  )

  // 2. Plain safe npm spec emits unquoted CLI command.
  const bareRes = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'dsbot-starboard@0.2.4',
  })
  assert.equal(bareRes.parsed.application, 'failed')
  assert.match(bareRes.parsed.error.diagnostic, /dsh plugin --profile <profile> add dsbot-starboard@0\.2\.4$/)

  // 3. Explicit custom registry suppresses the manual CLI hint to prevent dependency confusion against public npm.
  const regRes = await env.invokePluginManager({
    action: 'install_bundle',
    target: 'private-pkg@1.0.0',
    registry: 'https://npm.example.org/',
  })
  assert.equal(regRes.parsed.application, 'failed')
  assert.doesNotMatch(regRes.parsed.error.diagnostic, /dsh plugin/)

  // 4. Shell metacharacters, leading option flags, or path traversal in target suppress the manual CLI hint.
  for (const unsafeTarget of [
    'pkg;echo pwned',
    'github:o/r#' + 'a'.repeat(40) + '&path:../escape',
    'pkg&whoami',
    '--registry=https://evil.example.org',
  ]) {
    const unsafeRes = await env.invokePluginManager({
      action: 'install_bundle',
      target: unsafeTarget,
    })
    assert.equal(unsafeRes.parsed.application, 'failed')
    assert.doesNotMatch(unsafeRes.parsed.error.diagnostic, /dsh plugin/, `${unsafeTarget} must not emit a CLI command hint`)
  }
})

test('pluginDeniedRules cache invalidates immediately on offFor, slot, pendingRestartPackages, cachedBundles, catalog, onPluginsStoreSync, and teamTools mutations', async (t) => {
  let catalogVersion = 1
  const catalogFetch = async () => {
    const plugins = catalogVersion === 1
      ? [
          {
            id: 'dsh:slot-alpha',
            name: 'Slot Alpha',
            category: 'browser',
            slot: 'browser',
            kind: 'dsh',
            toolPrefixes: ['alpha_'],
            install: { spec: 'slot-alpha@1.0.0', packageName: 'slot-alpha' },
          },
          {
            id: 'dsh:tool-beta',
            name: 'Tool Beta',
            category: 'tools',
            kind: 'dsh',
            toolPrefixes: ['beta_'],
            install: { spec: 'tool-beta@1.0.0', packageName: 'tool-beta' },
          },
        ]
      : [
          {
            id: 'dsh:slot-alpha',
            name: 'Slot Alpha',
            category: 'browser',
            slot: 'browser',
            kind: 'dsh',
            toolPrefixes: ['alpha_'],
            install: { spec: 'slot-alpha@1.0.0', packageName: 'slot-alpha' },
          },
          {
            id: 'dsh:tool-beta',
            name: 'Tool Beta',
            category: 'tools',
            kind: 'dsh',
            toolPrefixes: ['beta_', 'v2beta_'],
            install: { spec: 'tool-beta@2.0.0', packageName: 'tool-beta' },
          },
        ]
    return new Response(JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), plugins }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-cache-inval-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
      agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
    },
    rooms: {},
    plugins: { slots: {}, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
  }))

  let restartNextDisable = false
  const pm = makeFakePluginManager([], {
    setBundleEnabled(name, enabled, bundles) {
      const b = bundles.find(item => item.name === name)
      if (!b) return { changed: false, application: 'failed', error: { code: 'unknown-plugin' } }
      if (!enabled && restartNextDisable) {
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: name }
      }
      b.enabled = Boolean(enabled)
      return { changed: true, application: 'applied', stage: 'enable', target: name }
    },
  })
  const ctx = fakeContext({ services: { pluginManager: pm } })
  const rt = createRuntime(ctx, { home, pluginFetch: catalogFetch })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  await rt.plugins.buildPluginsView({ refreshCatalog: true })

  // Warm cache: beta_run is allowed initially.
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_run'), false)
  assert.equal(rt.isPluginToolBlockedForBot('agy1', 'beta_run'), false)

  // Defensive isolation: mutating returned arrays/Sets must never corrupt internal cache.
  const leaked = rt.pluginDeniedRules('chief')
  leaked.prefixes.push('leaked_')
  leaked.exact.push('leaked_exact')
  leaked.scopedDenied.add('leaked_scoped')
  leaked.protectedTools.add('beta_run')
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'leaked_tool'), false)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'leaked_exact'), false)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'leaked_scoped'), false)

  // 1. offFor mutation via pluginEndpoint immediately invalidates cache.
  await rt.pluginEndpoint('bot-toggle', { id: 'dsh:tool-beta', botId: 'chief', enabled: false })
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_run'), true)
  assert.equal(rt.isPluginToolBlockedForBot('agy1', 'beta_run'), false)

  // 2. Catalog update immediately invalidates cache and picks up new toolPrefixes.
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'v2beta_run'), false)
  catalogVersion = 2
  await rt.plugins.buildPluginsView({ refreshCatalog: true })
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'v2beta_run'), true)

  // 3. addTeamTool / removeTeamTool immediately refresh protectedCore in cached rules,
  // including same-length replacement where cachedBaseMeta.teamToolsLength is unchanged.
  const coreTool = { name: 'beta_core_guard', description: 'core', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' }
  const coreToolV2 = { name: 'beta_core_guard_v2', description: 'core v2', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' }
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_core_guard'), true)
  rt.addTeamTool(coreTool)
  assert.equal(rt.pluginDeniedRules('chief').protectedTools.has('beta_core_guard'), true)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_core_guard'), false)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_core_guard_v2'), true)
  const teamToolsLenBeforeReplace = rt.teamTools.length
  rt.removeTeamTool('beta_core_guard')
  rt.addTeamTool(coreToolV2)
  assert.equal(rt.teamTools.length, teamToolsLenBeforeReplace)
  assert.equal(rt.pluginDeniedRules('chief').protectedTools.has('beta_core_guard'), false)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_core_guard'), true)
  assert.equal(rt.pluginDeniedRules('chief').protectedTools.has('beta_core_guard_v2'), true)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_core_guard_v2'), false)
  rt.removeTeamTool('beta_core_guard_v2')
  assert.equal(rt.pluginDeniedRules('chief').protectedTools.has('beta_core_guard_v2'), false)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_core_guard_v2'), true)

  // 4. cachedBundles refresh immediately invalidates cache (installed inactive slot bundle masks alpha_).
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'alpha_open'), false)
  pm.bundles.push({
    name: 'slot-alpha',
    official: false,
    availability: 'profile',
    installed: true,
    optional: false,
    version: '1.0.0',
    enabled: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
  })
  await rt.reconcilePlugins()
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'alpha_open'), true)

  // 5. Slot switch + pendingRestartPackages update immediately invalidate cache.
  await rt.plugins.setSlot('browser', 'dsh:slot-alpha')
  // Activate slot-alpha (bundle is now enabled and active slot target).
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'alpha_open'), false)
  // Switching back with restart-required puts slot-alpha in pendingRestartPackages and masks alpha_ immediately.
  restartNextDisable = true
  await rt.plugins.setSlot('browser', 'builtin:readonly')
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'alpha_open'), true)

  // 6. onPluginsStoreSync immediately invalidates cache after external state.plugins mutation.
  rt.state.plugins.offFor['dsh:tool-beta'] = ['agy1']
  await rt.onPluginsStoreSync()
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'beta_run'), false)
  assert.equal(rt.isPluginToolBlockedForBot('agy1', 'beta_run'), true)
})

test('isPluginToolBlockedForBot uses cached indexed lookup without linearly scanning catalogEntries on repeated calls', async (t) => {
  const catalogCount = 5000
  const disabledCount = 50
  const catalog = Array.from({ length: catalogCount }, (_, i) => ({
    id: `dsh:scale-plugin-${i}`,
    name: `Scale Plugin ${i}`,
    category: 'tools',
    kind: 'dsh',
    toolPrefixes: [`scale${i}_`],
    install: { spec: `scale-plugin-${i}@1.0.0`, packageName: `scale-plugin-${i}` },
  }))
  const offFor = {}
  for (let i = 0; i < disabledCount; i += 1) {
    offFor[`dsh:scale-plugin-${catalogCount - 1 - i}`] = ['chief']
  }

  const env = startEnv({
    catalog,
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: { chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 } },
      rooms: {},
      plugins: { slots: {}, enabled: {}, offFor, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
    },
  })
  t.after(env.stop)
  await env.rt.load()
  await env.rt.plugins.buildPluginsView({ refreshCatalog: true })

  // Prime the cache once, then spy on both Array.prototype.find (indexed lookup)
  // and Object.entries(store.offFor) (base rule recomputation).
  const blockedTool = `scale${catalogCount - 1}_exec`
  assert.equal(env.rt.isPluginToolBlockedForBot('chief', blockedTool), true)
  assert.equal(env.rt.isPluginToolBlockedForBot('chief', 'regular_tool'), false)

  let largeArrayFinds = 0
  let offForEntriesReads = 0
  const origFind = Array.prototype.find
  const origObjectEntries = Object.entries
  // eslint-disable-next-line no-extend-native
  Array.prototype.find = function findSpy(...args) {
    if (this.length >= catalogCount) largeArrayFinds += 1
    return origFind.apply(this, args)
  }
  Object.entries = function entriesSpy(target) {
    if (target === env.rt.state.plugins.offFor) offForEntriesReads += 1
    return origObjectEntries(target)
  }
  try {
    for (let i = 0; i < 1000; i += 1) {
      assert.equal(env.rt.isPluginToolBlockedForBot('chief', blockedTool), true)
      assert.equal(env.rt.isPluginToolBlockedForBot('chief', 'regular_tool'), false)
    }
    assert.equal(largeArrayFinds, 0, 'steady-state isPluginToolBlockedForBot must not linearly scan catalogEntries')
    assert.equal(offForEntriesReads, 0, 'steady-state isPluginToolBlockedForBot must hit the compiled rule cache without recomputing base rules')

    // Verify the spy observes real base-rule recomputation after explicit invalidation,
    // while still avoiding linear catalog scans via catalog.byId.
    env.rt.plugins.invalidateDeniedRules()
    assert.equal(env.rt.isPluginToolBlockedForBot('chief', blockedTool), true)
    assert.equal(offForEntriesReads, 1, 'recomputation after invalidation must read store.offFor once')
    assert.equal(largeArrayFinds, 0, 'recomputation after invalidation must still use catalog.byId instead of linear find')
  } finally {
    // eslint-disable-next-line no-extend-native
    Array.prototype.find = origFind
    Object.entries = origObjectEntries
  }
})

test('addTeamTool looks up pluginDeniedRules at most once per unique botId across multiple held sessions', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  const origRules = env.rt.pluginDeniedRules
  const callsByBot = new Map()
  env.rt.pluginDeniedRules = (botId) => {
    callsByBot.set(botId, (callsByBot.get(botId) ?? 0) + 1)
    return origRules(botId)
  }

  // Attach two genuinely held sessions for the same Bot (`chief`) and one for `agy1`.
  const registeredSessions = new Set()
  const makeAgent = (id) => ({
    id,
    session: { id },
    ctx: {
      tools: {
        register: (tool) => {
          if (tool?.name === 'dynamic_team_tool_test') registeredSessions.add(id)
          return () => {}
        },
        restrict: () => () => {},
        definitions: () => [],
      },
    },
  })
  env.rt.chatOwners.set('sess-chief-2', 'chief')

  env.rt.hideBotUnusedTools(makeAgent('sess-chief'))
  env.rt.hideBotUnusedTools(makeAgent('sess-chief-2'))
  env.rt.hideBotUnusedTools(makeAgent('sess-agy1'))
  callsByBot.clear()

  env.rt.addTeamTool({
    name: 'dynamic_team_tool_test',
    description: 'test tool',
    parameters: { type: 'object', properties: {} },
    execute: async () => 'ok',
  })

  assert.deepEqual(
    [...registeredSessions].sort(),
    ['sess-agy1', 'sess-chief', 'sess-chief-2'],
    'addTeamTool must register the new team tool on both held sessions of chief and on agy1',
  )
  assert.equal(callsByBot.get('chief'), 1, 'addTeamTool should query pluginDeniedRules once per unique botId')
  assert.equal(callsByBot.get('agy1'), 1, 'addTeamTool should query pluginDeniedRules once for agy1')
})

test('pluginDeniedRules cache invalidates synchronously on knownPrefixes/knownTools deletion before pending await windows resolve', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-cache-await-window-'))
  // Simulate post-restart persisted knownPrefixes/knownTools while in-memory pendingRestartPackages is empty.
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
    },
    rooms: {},
    plugins: {
      slots: {},
      enabled: {},
      offFor: {},
      custom: {},
      snapshots: {},
      sources: [],
      knownPrefixes: {
        'tool-gamma': ['gamma_'],
        'stale-pkg': ['stale_'],
      },
      knownTools: {
        'tool-gamma': ['gamma_exact'],
        'stale-pkg': ['stale_exact'],
      },
      bundleTools: {
        'orphan-pkg': ['orphan_tool'],
      },
      consent: {},
    },
  }))

  let releaseListPlugins = null
  let listPluginsPending = null
  let pauseNextListPlugins = false

  const pm = makeFakePluginManager([
    {
      name: 'tool-gamma',
      official: false,
      availability: 'profile',
      installed: true,
      optional: false,
      version: '1.0.0',
      enabled: false,
      removable: true,
      updatable: true,
      rows: [],
      overrides: [],
    },
  ])
  const origListPlugins = pm.listPlugins
  pm.listPlugins = () => {
    if (!pauseNextListPlugins) return origListPlugins()
    pauseNextListPlugins = false
    return new Promise((resolve) => {
      releaseListPlugins = () => resolve([])
      listPluginsPending?.()
    })
  }

  const catalogFetch = async () => new Response(JSON.stringify({
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    plugins: [
      {
        id: 'dsh:tool-gamma',
        name: 'Tool Gamma',
        category: 'tools',
        kind: 'dsh',
        toolPrefixes: ['gamma_'],
        install: { spec: 'tool-gamma@1.0.0', packageName: 'tool-gamma' },
      },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } })

  const ctx = fakeContext({ services: { pluginManager: pm } })
  // Keep tool-gamma's tools live on the host so refreshBundles() preserves its persisted masks until live enable.
  ctx.tools.schemas = () => [{ name: 'gamma_run' }, { name: 'gamma_exact' }]
  const rt = createRuntime(ctx, { home, pluginFetch: catalogFetch })
  t.after(async () => {
    releaseListPlugins?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()

  // Warm the cache while persisted knownPrefixes/knownTools are present and pendingRestartPackages is empty.
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'gamma_run'), true)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'gamma_exact'), true)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'stale_run'), true)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'stale_exact'), true)

  // 1. During refreshBundles(), stale-pkg masks are pruned before awaiting pm.listPlugins().
  // Cache must reflect the deletion immediately while pm.listPlugins() is still pending.
  pauseNextListPlugins = true
  const reachedListPlugins = new Promise((resolve) => { listPluginsPending = resolve })
  const reconcilePromise = rt.reconcilePlugins()
  await reachedListPlugins
  assert.equal(rt.state.plugins.knownPrefixes['stale-pkg'], undefined)
  assert.equal(rt.state.plugins.knownTools['stale-pkg'], undefined)
  assert.equal(
    rt.isPluginToolBlockedForBot('chief', 'stale_run'),
    false,
    'isPluginToolBlockedForBot must reflect deleted knownPrefixes before pm.listPlugins() resolves',
  )
  assert.equal(
    rt.isPluginToolBlockedForBot('chief', 'stale_exact'),
    false,
    'isPluginToolBlockedForBot must reflect deleted knownTools before pm.listPlugins() resolves',
  )
  releaseListPlugins()
  await reconcilePromise

  // 2. Live-enabling tool-gamma with empty pendingRestartPackages deletes knownPrefixes/knownTools
  // in clearLiveEnableMaskState() before awaiting rt.save(). Cache must reflect the deletion
  // immediately while rt.save() is still pending.
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'gamma_run'), true)
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'gamma_exact'), true)
  const origSave = rt.save
  let releaseSave = null
  let reachedSaveResolve = null
  const reachedSave = new Promise((resolve) => { reachedSaveResolve = resolve })
  let pausedMaskSave = false
  rt.save = async (...args) => {
    if (!pausedMaskSave && rt.state.plugins.knownPrefixes['tool-gamma'] === undefined) {
      pausedMaskSave = true
      reachedSaveResolve()
      await new Promise((resolve) => { releaseSave = resolve })
    }
    return origSave.apply(rt, args)
  }
  try {
    const togglePromise = rt.pluginEndpoint('toggle', { id: 'dsh:tool-gamma', enabled: true })
    await reachedSave
    assert.equal(
      rt.isPluginToolBlockedForBot('chief', 'gamma_run'),
      false,
      'isPluginToolBlockedForBot must reflect deleted knownPrefixes before rt.save() resolves',
    )
    assert.equal(
      rt.isPluginToolBlockedForBot('chief', 'gamma_exact'),
      false,
      'isPluginToolBlockedForBot must reflect deleted knownTools before rt.save() resolves',
    )
    releaseSave()
    await togglePromise
  } finally {
    releaseSave?.()
    rt.save = origSave
  }
})

test('external tools/change invalidates cached denial rules even while slotsSuspended is true', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-cache-tools-change-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
    },
    rooms: {},
    plugins: {
      slots: {},
      enabled: {},
      offFor: {},
      custom: {},
      snapshots: {},
      sources: [],
      knownPrefixes: {},
      knownTools: {
        'pkg-inactive': ['shared_tool'],
      },
      slotsSuspended: true,
      consent: {},
    },
  }))

  const pm = makeFakePluginManager([
    {
      name: 'pkg-live',
      official: false,
      availability: 'profile',
      installed: true,
      optional: false,
      version: '1.0.0',
      enabled: true,
      removable: true,
      updatable: true,
      rows: [],
      overrides: [],
    },
  ])
  let liveDefs = [{ name: 'shared_tool' }]
  const ctx = fakeContext({ services: { pluginManager: pm } })
  ctx.tools.definitions = () => liveDefs
  ctx.tools.schemas = () => liveDefs
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  await rt.plugins.buildPluginsView({ refresh: true })

  // Initially shared_tool is not owned by pkg-live, so pkg-inactive's knownTools blocks it.
  assert.equal(rt.isPluginToolBlockedForBot('chief', 'shared_tool'), true)

  // External tools/change registers shared_tool owned by active pkg-live while slotsSuspended is true.
  liveDefs = [{ name: 'shared_tool', packageName: 'pkg-live' }]
  ctx.emit('tools/change')
  assert.equal(
    rt.isPluginToolBlockedForBot('chief', 'shared_tool'),
    false,
    'external tools/change must invalidate denial rules cache when an active bundle registers shared_tool',
  )

  // External tools/change drops pkg-live ownership of shared_tool -> must re-block immediately.
  liveDefs = [{ name: 'shared_tool' }]
  ctx.emit('tools/change')
  assert.equal(
    rt.isPluginToolBlockedForBot('chief', 'shared_tool'),
    true,
    'external tools/change must invalidate denial rules cache when shared_tool is unregistered',
  )
})

test('shared pending-restart state across reload invalidates new instance cache and stopped instances do not mutate it', async (t) => {
  const makeHome = (suffix) => {
    const dir = mkdtempSync(join(tmpdir(), `ds-bot-plugin-cache-reload-${suffix}-`))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
      },
      rooms: {},
      plugins: {
        slots: {},
        enabled: { 'native:pkg-x': true },
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    }))
    return dir
  }
  const homeA = makeHome('a')
  const homeB = makeHome('b')
  const homeC = makeHome('c')

  let pauseNextListBundles = false
  let releaseListBundles = null
  let reachedListBundlesResolve = null
  const pm = makeFakePluginManager([
    {
      name: 'pkg-x',
      official: true,
      availability: 'installation',
      installed: true,
      optional: false,
      version: '1.0.0',
      enabled: true,
      removable: true,
      updatable: true,
      rows: [],
      overrides: [],
    },
  ])
  const origListBundles = pm.listBundles
  pm.listBundles = () => {
    if (!pauseNextListBundles) return origListBundles()
    pauseNextListBundles = false
    return new Promise((resolve) => {
      releaseListBundles = () => resolve(origListBundles())
      reachedListBundlesResolve?.()
    })
  }

  const ctxA = fakeContext({ services: { pluginManager: pm } })
  const rtA = createRuntime(ctxA, { home: homeA })
  const ctxB = fakeContext({ services: { pluginManager: pm } })
  const rtB = createRuntime(ctxB, { home: homeB })
  const ctxC = fakeContext({ services: { pluginManager: pm } })
  const rtC = createRuntime(ctxC, { home: homeC })
  t.after(async () => {
    releaseListBundles?.()
    await ctxA.dispose()
    await ctxB.dispose()
    await ctxC.dispose()
    rmSync(homeA, { recursive: true, force: true, maxRetries: 5 })
    rmSync(homeB, { recursive: true, force: true, maxRetries: 5 })
    rmSync(homeC, { recursive: true, force: true, maxRetries: 5 })
  })

  await rtA.load()
  await rtB.load()
  await rtC.load()

  // Mount a native plugin backed by pkg-x on instance B and warm B's denial rules cache.
  rtB.plugins.registerNative({
    id: 'native:pkg-x',
    name: 'Native X',
    category: 'tools',
    packageName: 'pkg-x',
    mount: (host) => {
      const disposeTool = host.registerTool({
        name: 'tool_x',
        description: 'native tool x',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'ok',
      })
      return {
        dispose: async () => { disposeTool() },
      }
    },
  })
  await rtB.plugins.reconcileAll()
  assert.equal(rtB.isPluginToolBlockedForBot('chief', 'tool_x'), false)

  // 1. Instance A starts syncExternalBundleToggle and pauses at refreshBundles().
  //    A is then disposed before the await resumes; A's late resumption must not mutate shared state.
  pauseNextListBundles = true
  const reachedListBundles = new Promise((resolve) => { reachedListBundlesResolve = resolve })
  const lateToggleA = rtA.plugins.syncExternalBundleToggle('pkg-x', false, {
    application: 'restart-required',
    restartReason: 'no-hmr',
  })
  await reachedListBundles
  await ctxA.dispose()
  releaseListBundles()
  await lateToggleA
  assert.equal(
    rtB.isPluginToolBlockedForBot('chief', 'tool_x'),
    false,
    'disposed instance A must not mutate shared pending-restart state after await',
  )

  // 2. Active sibling instance C sharing the same pluginManager writes to the shared pending-restart map.
  //    Instance B's cache must invalidate via the shared per-pm pending-restart revision counter.
  await rtC.plugins.syncExternalBundleToggle('pkg-x', false, {
    application: 'restart-required',
    restartReason: 'no-hmr',
  })
  assert.equal(
    rtB.isPluginToolBlockedForBot('chief', 'tool_x'),
    true,
    'shared pending-restart mutation from another instance on the same pluginManager must invalidate B cache immediately',
  )
})

test('syncOcrTool fallback push/splice branches invalidate pluginDeniedRules cache when addTeamTool/removeTeamTool are unavailable', async (t) => {
  const env = startEnv({
    catalog: [
      {
        id: 'dsh:read-plugin',
        name: 'Read Plugin',
        category: 'tools',
        kind: 'dsh',
        toolPrefixes: ['read_'],
        install: { spec: 'read-plugin@1.0.0', packageName: 'read-plugin' },
      },
    ],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
      },
      rooms: {},
      plugins: {
        slots: {},
        enabled: {},
        offFor: { 'dsh:read-plugin': ['chief'] },
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)

  await env.rt.load()
  await env.rt.plugins.buildPluginsView({ refreshCatalog: true })

  // Warm cache: OCR is off by default, so read_document is not in rt.teamTools and is blocked by read_.
  assert.equal(env.rt.teamTools.some(tool => tool.name === 'read_document'), false)
  assert.equal(env.rt.pluginDeniedRules('chief').protectedTools.has('read_document'), false)
  assert.equal(env.rt.isPluginToolBlockedForBot('chief', 'read_document'), true)

  // Force syncOcrTool to take its direct push/splice fallback branches.
  env.rt.addTeamTool = undefined
  env.rt.removeTeamTool = undefined

  let invalidateCalls = 0
  const origInvalidate = env.rt.plugins.invalidateDeniedRules
  env.rt.plugins.invalidateDeniedRules = () => {
    invalidateCalls += 1
    return origInvalidate()
  }

  await env.rt.deepseekEndpoint('deepseek-services-config', { ocr: true })
  assert.equal(invalidateCalls, 1, 'syncOcrTool fallback push must call rt.plugins.invalidateDeniedRules()')
  assert.equal(env.rt.teamTools.some(tool => tool.name === 'read_document'), true)
  assert.equal(env.rt.pluginDeniedRules('chief').protectedTools.has('read_document'), true)
  assert.equal(env.rt.isPluginToolBlockedForBot('chief', 'read_document'), false)

  await env.rt.deepseekEndpoint('deepseek-services-config', { ocr: false })
  assert.equal(invalidateCalls, 2, 'syncOcrTool fallback splice must call rt.plugins.invalidateDeniedRules()')
  assert.equal(env.rt.teamTools.some(tool => tool.name === 'read_document'), false)
  assert.equal(env.rt.pluginDeniedRules('chief').protectedTools.has('read_document'), false)
  assert.equal(env.rt.isPluginToolBlockedForBot('chief', 'read_document'), true)
})

test('bridge set_bundle and set_plugin point at restarting/updating the desktop app for unverifiable non-removable bundles and keep remove-and-reinstall for removable ones (#4064)', async (t) => {
  const missingProfileDir = mkdtempSync(join(tmpdir(), 'ds-bot-bridge-profile-'))
  writeFileSync(join(missingProfileDir, 'index.js'), 'export {}\n')
  rmSync(missingProfileDir, { recursive: true, force: true })

  const env = startEnv({
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: {},
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
        managedBundles: { 'broken-third-party': true },
      },
    },
    killList: [
      { id: 'dsh:@deepseek-ai/dsh-client-ui-connectors', contentHashes: ['c'.repeat(64)], reason: 'hash check' },
    ],
    bundles: [
      {
        name: '@deepseek-ai/dsh-client-ui-connectors',
        official: true,
        availability: 'installation',
        version: '0.3.0-rc.2',
        enabled: true,
        installed: false,
        optional: true,
        removable: false,
        rows: [{ rowId: 'connectors', entryId: 'entry:connectors', moduleName: '@deepseek-ai/dsh-client-ui-connectors/index' }],
        overrides: [],
      },
      {
        name: 'broken-third-party',
        official: false,
        availability: 'profile',
        version: '1.0.0',
        enabled: true,
        installed: true,
        optional: false,
        removable: true,
        source: `link:${missingProfileDir}`,
        rows: [{ rowId: 'third', entryId: 'entry:broken-third', moduleName: 'broken-third-party/index' }],
        overrides: [],
      },
    ],
    pmOverrides: {
      plugins: [
        { entryId: 'entry:connectors', moduleName: '@deepseek-ai/dsh-client-ui-connectors/index', enabled: false },
        { entryId: 'entry:broken-third', moduleName: 'broken-third-party/index', enabled: false },
      ],
    },
  })
  t.after(env.stop)
  await env.rt.load()
  await env.rt.plugins.buildPluginsView({ refresh: true })
  await env.rt.plugins.reconcileAll()

  const shippedBundleRes = await env.invokePluginManager({
    action: 'set_bundle',
    target: '@deepseek-ai/dsh-client-ui-connectors',
    enabled: true,
  })
  assert.equal(shippedBundleRes.parsed.application, 'failed')
  assert.match(shippedBundleRes.parsed.error.diagnostic, /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/)
  assert.doesNotMatch(shippedBundleRes.parsed.error.diagnostic, /Remove and reinstall/)

  const shippedPluginRes = await env.invokePluginManager({
    action: 'set_plugin',
    target: 'entry:connectors',
    enabled: true,
  })
  assert.equal(shippedPluginRes.parsed.application, 'failed')
  assert.match(shippedPluginRes.parsed.error.diagnostic, /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/)
  assert.doesNotMatch(shippedPluginRes.parsed.error.diagnostic, /Remove and reinstall/)

  const profileBundleRes = await env.invokePluginManager({
    action: 'set_bundle',
    target: 'broken-third-party',
    enabled: true,
  })
  assert.equal(profileBundleRes.parsed.application, 'failed')
  assert.match(profileBundleRes.parsed.error.diagnostic, /Remove and reinstall it instead\.$/)

  const profilePluginRes = await env.invokePluginManager({
    action: 'set_plugin',
    target: 'entry:broken-third',
    enabled: true,
  })
  assert.equal(profilePluginRes.parsed.application, 'failed')
  assert.match(profilePluginRes.parsed.error.diagnostic, /Remove and reinstall it instead\.$/)
})
