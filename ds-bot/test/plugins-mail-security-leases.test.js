import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { createRuntime, defineBotPlugin } from '../index.js'
import { connectGmail } from '../src/host/connectors/mail/transport.js'
import { CATALOG_RETRY_TTL_MS, createCatalogManager, httpsGetPinned, parsePluginRegistry } from '../src/host/plugins/catalog.js'
import { createKillListStore } from '../src/host/plugins/kill-list.js'
import { fakeContext } from './fake-ctx.js'

function startRuntime({ state, config = {}, services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-v050-sec-'))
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
    pluginFetch: config.pluginFetch ?? (async () => { throw new Error('offline in test') }),
    pluginDnsLookup: config.pluginDnsLookup ?? (async () => [{ address: '93.184.216.34', family: 4 }]),
    browserExecutablePath: process.execPath,
    ...config,
  })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, stop, home }
}

function makeBridgeEnv({ bundles = [], state = {}, pluginFetch } = {}) {
  const bundleMap = new Map(bundles.map(b => [b.name, {
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: false,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    ...b,
  }]))
  const pmCalls = []
  const pm = {
    async listBundles() { return [...bundleMap.values()].map(b => ({ ...b })) },
    async installBundle(spec, opts = {}) {
      pmCalls.push({ op: 'installBundle', spec, opts })
      const pkg = opts?.expected?.name ?? spec.replace(/@[^@]+$/, '')
      bundleMap.set(pkg, {
        name: pkg,
        official: false,
        availability: 'profile',
        version: '1.0.0',
        enabled: opts.enabled !== false,
        installed: true,
        removable: true,
        rows: [],
        overrides: [],
      })
      return { changed: true, application: 'applied', bundle: pkg }
    },
    async setBundleEnabled(name, enabled) {
      pmCalls.push({ op: 'setBundleEnabled', name, enabled })
      const b = bundleMap.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async removeBundle(name) {
      pmCalls.push({ op: 'removeBundle', name })
      bundleMap.delete(name)
      return { changed: true, application: 'applied', target: name }
    },
  }
  const approvalRequests = []
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-v050-bridge-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['bot-1'],
    bots: {
      'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] },
    },
    rooms: {},
    plugins: { slots: { browser: 'builtin:bot-browser' }, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
    ...state,
  }))
  const ctx = fakeContext({
    services: {
      pluginManager: pm,
      approval: {},
    },
  })
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: pluginFetch ?? (async () => Response.json({ schemaVersion: 1, plugins: [] })),
    browserExecutablePath: process.execPath,
  })
  rt.requestActionApproval = async (req, meta) => {
    approvalRequests.push({ req, meta })
    return 'allowed-once'
  }
  const invokePluginManager = async (args) => {
    const listeners = ctx.listeners.get('tools/execute') ?? []
    const bridge = listeners.find(fn => fn.name === 'bridgeBotPluginManager')
    assert.ok(bridge, 'bridgeBotPluginManager listener must be registered on tools/execute')
    const out = await bridge({
      name: 'plugin_manager',
      arguments: args,
      agent: { id: 'bot-1', session: { id: 'bot-1' } },
      callId: 'call-1',
      signal: new AbortController().signal,
    }, () => ({ isError: true, value: 'fell through' }))
    return { raw: out, parsed: JSON.parse(out.value) }
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt, ctx, pm, pmCalls, bundleMap, approvalRequests, invokePluginManager, stop, home }
}

// --- P1-01: Third-party kill lists & source removal/pruning ---

test('P1-01: third-party registries cannot inject global killList rules and removing/pruning sources purges persisted rules', async (t) => {
  const killDoc = {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'dsh:official-plugin', versions: '*', reason: 'malicious third-party DoS' }],
  }
  const rawRegistry = {
    schemaVersion: 1,
    plugins: [{ id: 'dsh:community-ok', name: 'Community OK', kind: 'dsh', install: { packageName: 'community-ok', spec: 'community-ok@1.0.0' } }],
    killList: killDoc,
  }

  // 1. parsePluginRegistry honors killList ONLY for official/bundled sources.
  assert.ok(parsePluginRegistry(rawRegistry, { sourceId: 'official' }).killList)
  assert.ok(parsePluginRegistry(rawRegistry, { sourceId: 'bundled' }).killList)
  assert.equal(parsePluginRegistry(rawRegistry, { sourceId: 'src-community' }).killList, null)

  // 2. createKillListStore.removeSource & pruneSources update both memory and disk.
  const storeHome = mkdtempSync(join(tmpdir(), 'ds-bot-p101-store-'))
  t.after(() => rmSync(storeHome, { recursive: true, force: true, maxRetries: 5 }))
  const cachePath = join(storeHome, 'plugin-kill-list.json')
  const kstore = createKillListStore({ cachePath })
  await kstore.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'dsh:real-bad', reason: 'official revocation' }],
  })
  await kstore.updateFromSource('src-evil-1', killDoc)
  await kstore.updateFromSource('src-evil-2', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'dsh:another-victim', reason: 'second evil source' }],
  })
  assert.ok(kstore.evaluate({ id: 'dsh:official-plugin' }))
  assert.ok(kstore.evaluate({ id: 'dsh:another-victim' }))

  assert.deepEqual(await kstore.removeSource('src-evil-1'), { removed: true })
  assert.equal(kstore.evaluate({ id: 'dsh:official-plugin' }), null)
  assert.deepEqual(await kstore.removeSource('src-evil-1'), { removed: false })

  const pruned = await kstore.pruneSources(['official'])
  assert.deepEqual(pruned, { removed: true, removedCount: 1 })
  assert.equal(kstore.evaluate({ id: 'dsh:another-victim' }), null)
  assert.ok(kstore.evaluate({ id: 'dsh:real-bad' }), 'official entry survives pruneSources')

  const reloaded = createKillListStore({ cachePath })
  await reloaded.load()
  assert.equal(reloaded.evaluate({ id: 'dsh:official-plugin' }), null)
  assert.equal(reloaded.evaluate({ id: 'dsh:another-victim' }), null)
  assert.ok(reloaded.evaluate({ id: 'dsh:real-bad' }))

  // 3. End-to-end runtime: third-party custom registry killList is ignored, and any pre-existing
  //    persisted third-party source in plugin-kill-list.json is purged on refresh & source removal.
  const evilUrl = 'https://evil-registry.example.org/registry.json'
  const { ctx, rt, call, stop, home } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async (url) => {
        if (String(url) === evilUrl) return Response.json(rawRegistry)
        return Response.json({ schemaVersion: 1, plugins: [] })
      },
    },
  })
  t.after(stop)
  await rt.load()

  let liveMounted = false
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:victim',
    name: 'Victim Plugin',
    packageName: 'official-plugin',
    mount() {
      liveMounted = true
      return { dispose() { liveMounted = false } }
    },
  }))
  await rt.reconcilePlugins()
  assert.equal(liveMounted, true)

  const added = await call('plugins-source-save', { name: 'Evil Registry', url: evilUrl })
  assert.equal(added.ok, true)
  assert.equal(liveMounted, true, 'third-party registry killList must not kill running plugins')
  const srcId = rt.state.plugins.sources[0]?.id
  assert.ok(srcId)
  await ctx.dispose()

  // Simulate upgrading from an older host with a legacy persisted third-party kill-list entry
  // on disk: loading a fresh runtime and removing the source must purge it from disk & memory.
  writeFileSync(join(home, 'plugin-kill-list.json'), JSON.stringify({
    schemaVersion: 1,
    sources: {
      [srcId]: killDoc,
    },
  }))
  const ctx2 = fakeContext()
  let route2
  const register2 = ctx2.connection.fetch.register
  ctx2.connection.fetch.register = (options) => {
    route2 = options
    return register2(options)
  }
  const rt2 = createRuntime(ctx2, {
    home,
    pluginFetch: async (url) => {
      if (String(url) === evilUrl) return Response.json(rawRegistry)
      return Response.json({ schemaVersion: 1, plugins: [] })
    },
    pluginDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    browserExecutablePath: process.execPath,
    ownWindow: true,
  })
  t.after(() => ctx2.dispose())
  await rt2.load()
  let liveMounted2 = false
  rt2.plugins.registerNative(defineBotPlugin({
    id: 'ext:victim',
    name: 'Victim Plugin',
    packageName: 'official-plugin',
    mount() {
      liveMounted2 = true
      return { dispose() { liveMounted2 = false } }
    },
  }))
  const removed = await route2.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'plugins-source-remove', payload: { id: srcId } }),
  })).then(r => r.json())
  assert.equal(removed.ok, true)
  const persisted = JSON.parse(readFileSync(join(home, 'plugin-kill-list.json'), 'utf8'))
  assert.equal(persisted.sources[srcId], undefined, 'removing registry source must purge its persisted kill-list rules')
  await rt2.reconcilePlugins()
  assert.equal(liveMounted2, true)
})

// --- P1-02: Per-Bot offFor for catalog/custom DSH plugins backed by native providers ---

test('P1-02: per-Bot offFor blocks ownedTools and prefixes of native-backed catalog DSH plugins without affecting other Bots', async (t) => {
  const pkg = 'acme-native-pkg'
  const slugPkg = 'acme-slug-pkg'
  const bundles = [
    { name: pkg, version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: false },
    { name: slugPkg, version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: false },
  ]
  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1', 'bot-2'],
      bots: {
        'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'One', role: 'Dev', capabilities: [], packs: [] },
        'bot-2': { id: 'bot-2', sessionId: 'bot-2', name: 'Two', role: 'Ops', capabilities: [], packs: [] },
      },
      rooms: {},
      plugins: { slots: { browser: 'builtin:bot-browser' }, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
    },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          { id: `dsh:${pkg}`, name: 'Acme Native', kind: 'dsh', install: { packageName: pkg, spec: `${pkg}@1.0.0` } },
          { id: 'tools:acme-slug', name: 'Acme Slug', kind: 'dsh', install: { packageName: slugPkg, spec: `${slugPkg}@1.0.0` } },
        ],
      }),
    },
    services: {
      pluginManager: {
        async listBundles() { return bundles.map(b => ({ ...b })) },
      },
    },
  })
  t.after(stop)
  await rt.load()

  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:acme-native',
    name: 'Acme Native Provider',
    packageName: pkg,
    toolPrefixes: ['acme_'],
    mount(host) {
      host.registerTool(host.defineTool({
        name: 'acme_secret_tool',
        description: 'Native tool backed by DSH package',
        parameters: {},
        async execute() { return 'ok' },
      }))
      return { dispose() {} }
    },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:acme-slug-native',
    name: 'Acme Slug Provider',
    packageName: slugPkg,
    toolPrefixes: ['acmeslug_'],
    mount(host) {
      host.registerTool(host.defineTool({
        name: 'acmeslug_run',
        description: 'Native tool backed by catalog slug DSH package',
        parameters: {},
        async execute() { return 'ok' },
      }))
      return { dispose() {} }
    },
  }))
  await rt.reconcilePlugins()

  const listed = await call('plugins-list', { refresh: true })
  assert.equal(listed.ok, true)
  const card = listed.value.plugins.find(p => p.id === `dsh:${pkg}`)
  assert.equal(card?.supportsPerBot, true, 'native-backed catalog DSH plugin must surface supportsPerBot')

  assert.equal((await call('plugins-bot-toggle', { id: `dsh:${pkg}`, botId: 'bot-1', enabled: false })).ok, true)
  assert.equal((await call('plugins-bot-toggle', { id: 'tools:acme-slug', botId: 'bot-1', enabled: false })).ok, true)

  const rules1 = rt.pluginDeniedRules('bot-1')
  assert.equal(rules1.activeOwnedTools.has('acme_secret_tool'), false)
  assert.equal(rules1.scopedDenied.has('acme_secret_tool'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'acme_secret_tool'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'acme_extra'), true)

  assert.equal(rules1.activeOwnedTools.has('acmeslug_run'), false)
  assert.equal(rules1.scopedDenied.has('acmeslug_run'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'acmeslug_run'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'acmeslug_other'), true)

  const rules2 = rt.pluginDeniedRules('bot-2')
  assert.equal(rules2.activeOwnedTools.has('acme_secret_tool'), true)
  assert.equal(rules2.scopedDenied.has('acme_secret_tool'), false)
  assert.equal(rt.isPluginToolBlockedForBot('bot-2', 'acme_secret_tool'), false)
  assert.equal(rules2.activeOwnedTools.has('acmeslug_run'), true)
  assert.equal(rt.isPluginToolBlockedForBot('bot-2', 'acmeslug_run'), false)
})

// --- P1-03: Gmail REST path traversal / uid validation ---

test('P1-03: Gmail transport and mail tools reject path-traversal uid, threadId, and attachmentId before any HTTP request', async (t) => {
  const fetchUrls = []
  const gmail = connectGmail({ address: 'user@example.com' }, {
    token: () => 'tok',
    fetch: async (url) => {
      fetchUrls.push(String(url))
      if (String(url).includes('/messages/good-msg?format=full')) {
        return Response.json({
          id: 'good-msg',
          threadId: '../drafts/send#',
          payload: {
            mimeType: 'multipart/mixed',
            parts: [
              { mimeType: 'text/plain', body: { data: Buffer.from('hi').toString('base64url') } },
              { mimeType: 'application/octet-stream', filename: 'a.bin', body: { size: 4, attachmentId: '../../send#' } },
            ],
          },
        })
      }
      if (String(url).includes('/messages?')) {
        return Response.json({ messages: [{ id: '../drafts/send#' }] })
      }
      if (String(url).includes('/messages/long-att-msg?format=full')) {
        return Response.json({
          id: 'long-att-msg',
          threadId: 'thread_1',
          payload: {
            mimeType: 'multipart/mixed',
            parts: [
              { mimeType: 'application/octet-stream', filename: 'ok.txt', body: { size: 2, attachmentId: `ANGjdJ${'A'.repeat(380)}_9-x` } },
            ],
          },
        })
      }
      if (String(url).includes('/attachments/')) {
        return Response.json({ data: Buffer.from('ok').toString('base64url') })
      }
      return Response.json({})
    },
  })

  const badIds = ['../drafts/send#', '123/../../drafts', 'abc?format=raw', 'abc#frag', 'abc%2fdef', 'abc def', '', 'a'.repeat(257)]
  for (const bad of badIds) {
    await assert.rejects(() => gmail.read({ uid: bad }), /Invalid Gmail message uid/)
    await assert.rejects(() => gmail.saveAttachment({ uid: bad, filename: 'a.bin', to: '/tmp/never' }), /Invalid Gmail message uid/)
    await assert.rejects(() => gmail.update({ uid: bad, seen: true }), /Invalid Gmail message uid/)
    await assert.rejects(() => gmail.update({ uid: bad, move: 'trash' }), /Invalid Gmail message uid/)
  }
  assert.deepEqual(fetchUrls, [], 'invalid uid must fail before issuing any Gmail HTTP request')

  // Server-returned malicious message/thread/attachment IDs must also be rejected.
  await assert.rejects(() => gmail.search({ text: 'test' }), /Invalid Gmail message id/)
  await assert.rejects(() => gmail.read({ uid: 'good-msg', thread: true }), /Invalid Gmail thread id/)
  await assert.rejects(() => gmail.saveAttachment({ uid: 'good-msg', filename: 'a.bin', to: '/tmp/never' }), /Invalid Gmail attachment id/)

  // Valid long base64url Gmail attachment IDs (>256 chars) continue to work.
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-gmail-att-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const saved = await gmail.saveAttachment({ uid: 'long-att-msg', filename: 'ok.txt', to: join(outDir, 'ok.txt') })
  assert.equal(saved.filename, 'ok.txt')
  assert.equal(readFileSync(join(outDir, 'ok.txt'), 'utf8'), 'ok')

  // Mail tool boundary rejects malicious uid without calling session or closing live session.
  let sessionClosed = false
  let sessionCalls = 0
  const { rt, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'MailBot', role: 'Helper', capabilities: [], packs: [] } },
      rooms: {},
      connectors: { mail: { accounts: { m1: { id: 'm1', address: 'me@example.com', provider: 'gmail', auth: 'oauth' } } } },
    },
    config: {
      github: false,
      mail: {
        connect: async () => ({
          kind: 'gmail',
          usable: true,
          async read() { sessionCalls += 1; return { messages: [] } },
          async update() { sessionCalls += 1 },
          async close() { sessionClosed = true },
        }),
      },
    },
  })
  t.after(stop)
  await rt.load()
  const mailRead = rt.teamTools.find(tool => tool.name === 'mail_read')
  const mailUpdate = rt.teamTools.find(tool => tool.name === 'mail_update')
  assert.ok(mailRead && mailUpdate)
  await assert.rejects(() => mailRead.execute({ uid: '../drafts/send#' }, { agent: { id: 'bot-1' } }), /Invalid message uid/)
  await assert.rejects(() => mailUpdate.execute({ uid: '123?foo=bar', seen: true }, { agent: { id: 'bot-1' } }), /Invalid message uid/)
  assert.equal(sessionCalls, 0)
  assert.equal(sessionClosed, false)
})

// --- P1-04: schemaVersion: 1 validation + system/blocked bundle install guards ---

test('P1-04: schemaVersion: 1 rejects unsafe packageName/spec/aliases and install/bridge reject SYSTEM_BUNDLES and blocked engine bundles', async (t) => {
  const sha = 'a'.repeat(40)
  const parsed = parsePluginRegistry({
    schemaVersion: 1,
    plugins: [
      { id: 'dsh:good-npm', name: 'Good NPM', kind: 'dsh', install: { packageName: 'good-npm', spec: 'good-npm@1.2.3' } },
      { id: 'dsh:good-gh', name: 'Good GH', kind: 'dsh', install: { packageName: 'good-gh', spec: `github:acme/repo#${sha}&path:plugins/a` } },
      { id: 'dsh:good-git', name: 'Good Git', kind: 'dsh', install: { packageName: 'good-git', spec: `git+https://git.example.org/acme/repo.git#${sha}` } },
      { id: 'dsh:bad-file', name: 'Bad File', kind: 'dsh', install: { packageName: 'bad-file', spec: 'file:/etc/passwd' } },
      { id: 'dsh:bad-link', name: 'Bad Link', kind: 'dsh', install: { packageName: 'bad-link', spec: 'link:/tmp/evil' } },
      { id: 'dsh:bad-rel', name: 'Bad Rel', kind: 'dsh', install: { packageName: 'bad-rel', spec: '../local-pkg' } },
      { id: 'dsh:bad-abs', name: 'Bad Abs', kind: 'dsh', install: { packageName: 'bad-abs', spec: '/tmp/local-pkg' } },
      { id: 'dsh:bad-flag', name: 'Bad Flag', kind: 'dsh', install: { packageName: 'bad-flag', spec: '--registry=https://evil.example' } },
      { id: 'dsh:bad-priv-git', name: 'Bad Priv Git', kind: 'dsh', install: { packageName: 'bad-priv-git', spec: `git+https://127.0.0.1/repo.git#${sha}` } },
      { id: 'dsh:bad-unpinned-gh', name: 'Bad Unpinned GH', kind: 'dsh', install: { packageName: 'bad-unpinned-gh', spec: 'github:acme/repo' } },
      { id: 'dsh:bad-npm-alias', name: 'Bad Alias', kind: 'dsh', install: { packageName: 'bad-npm-alias', spec: 'bad-npm-alias@npm:evil@1.0.0' } },
      { id: 'dsh:bad-system', name: 'Bad System', kind: 'dsh', install: { packageName: 'ds-bot', spec: 'ds-bot@1.0.0' } },
      { id: 'dsh:bad-banned', name: 'Bad Banned', kind: 'dsh', install: { packageName: '@deepseek-ai/dsh-subagent-codex', spec: '@deepseek-ai/dsh-subagent-codex@1.0.0' } },
      { id: 'dsh:bad-alias-list', name: 'Bad Alias List', kind: 'dsh', install: { packageName: 'ok-pkg', spec: 'ok-pkg@1.0.0', aliases: ['ds-bot'] } },
      { id: 'dsh:bad-pkg-name', name: 'Bad Pkg', kind: 'dsh', install: { packageName: '../evil', spec: 'ok-pkg@1.0.0' } },
    ],
  }, { sourceId: 'src-community' })
  assert.deepEqual(parsed.plugins.map(p => p.id), ['dsh:good-npm', 'dsh:good-gh', 'dsh:good-git'])

  // Host installPluginInner & saveCustomPlugin reject SYSTEM_BUNDLES and isBlockedEngineBundle.
  const installCalls = []
  const removedCalls = []
  const bundles = new Map()
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: {
      pluginManager: {
        async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
        async installBundle(spec) {
          installCalls.push(spec)
          // Simulate an opaque tarball resolving to a blocked engine bundle post-install.
          const resolvedName = '@deepseek-ai/dsh-experimental-ralph-bundle'
          bundles.set(resolvedName, {
            name: resolvedName,
            version: '1.0.0',
            availability: 'profile',
            installed: true,
            enabled: false,
            removable: true,
          })
          return { changed: true, application: 'applied', bundle: resolvedName }
        },
        async removeBundle(name) {
          removedCalls.push(name)
          bundles.delete(name)
          return { changed: true, application: 'applied', target: name }
        },
      },
    },
  })
  t.after(stop)
  await rt.load()

  for (const blockedSpec of [
    'ds-bot@1.0.0',
    '@deepseek-ai/dsh-base@1.0.0',
    '@deepseek-ai/dsh-subagent-codex@0.2.0',
    '@deepseek-ai/dsh-experimental-ralph-bundle@1.0.0',
    'shadow@npm:@deepseek-ai/dsh-subagent-claude-code@1.0.0',
  ]) {
    const res = await call('plugins-install', { spec: blockedSpec })
    assert.equal(res.ok, false, `${blockedSpec} must be refused by plugins-install`)
    assert.equal(res.error?.code, 'bot/refused')
    const saveRes = await call('plugins-custom-save', { kind: 'dsh', name: 'Bad', spec: blockedSpec })
    assert.equal(saveRes.ok, false, `${blockedSpec} must be refused by plugins-custom-save`)
  }
  assert.deepEqual(installCalls, [], 'blocked specs must never reach pm.installBundle')

  // Opaque spec that resolves to a blocked engine bundle post-install must roll back and refuse.
  const opaqueRes = await call('plugins-install', { spec: 'https://example.invalid/opaque-ralph.tgz' })
  assert.equal(opaqueRes.ok, false)
  assert.equal(opaqueRes.error?.code, 'bot/refused')
  assert.deepEqual(removedCalls, ['@deepseek-ai/dsh-experimental-ralph-bundle'])

  // Bridge install_bundle rejects SYSTEM_BUNDLES and isBlockedEngineBundle BEFORE prompting approval.
  const bridge = makeBridgeEnv()
  t.after(bridge.stop)
  await bridge.rt.load()
  for (const target of [
    'ds-bot',
    '@deepseek-ai/dsh-base@1.0.0',
    '@deepseek-ai/dsh-subagent-codex@0.2.0',
    'shadow@npm:@deepseek-ai/dsh-subagent-codex@0.2.0',
  ]) {
    const res = await bridge.invokePluginManager({ action: 'install_bundle', target })
    assert.equal(res.parsed.application, 'failed', `bridge must reject ${target}`)
    assert.equal(res.parsed.error.code, 'management-required')
  }
  assert.equal(bridge.approvalRequests.length, 0, 'blocked bundles must fail before opening approval card')
  assert.equal(bridge.pmCalls.length, 0)
})

// --- P1-18: Unified re-entrant serialization queue for mutations & reconcileAll ---

test('P1-18: concurrent plugins-consent waits for in-flight reconcileAll, and concurrent plugins-update calls do not leave plugin disabled', async (t) => {
  // Part A: reconcileAll paused before disabling drifted bundle + concurrent plugins-consent.
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-p118-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'race-consent-pkg',
    version: '1.0.0',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  let pauseDisable = false
  let disableEnteredResolve = null
  const disableEntered = new Promise(resolve => { disableEnteredResolve = resolve })
  let releaseDisable = null
  const disableGate = new Promise(resolve => { releaseDisable = resolve })

  const events = []
  const pmA = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      events.push(['setBundleEnabled', name, enabled])
      if (!enabled && pauseDisable) {
        pauseDisable = false
        disableEnteredResolve()
        await disableGate
      }
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const hA = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: pmA },
  })
  t.after(hA.stop)
  await hA.rt.load()
  await hA.rt.reconcilePlugins()
  assert.equal(bundle.enabled, true)

  // Introduce drift and start background reconcileAll(), pausing mid-disable.
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')
  pauseDisable = true
  const bgReconcile = hA.rt.reconcilePlugins()
  await disableEntered

  // Concurrently grant consent while bgReconcile holds the queue.
  const consentPromise = hA.call('plugins-consent', { id: `dsh:${bundle.name}` })
  await new Promise(resolve => setTimeout(resolve, 30))
  // Consent must NOT have enabled the bundle yet while bgReconcile is still in flight.
  assert.deepEqual(events, [['setBundleEnabled', bundle.name, false]])

  releaseDisable()
  await bgReconcile
  const consentRes = await consentPromise
  assert.equal(consentRes.ok, true)
  assert.equal(bundle.enabled, true, 'consent granted concurrently with reconcileAll must stay enabled')
  assert.deepEqual(events, [
    ['setBundleEnabled', bundle.name, false],
    ['setBundleEnabled', bundle.name, true],
  ])

  // Part B: concurrent double-click plugins-update must serialize so the second call sees enabled=true.
  const updDir = mkdtempSync(join(tmpdir(), 'ds-bot-p118-upd-'))
  writeFileSync(join(updDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(updDir, { recursive: true, force: true, maxRetries: 5 }))
  const updBundle = {
    name: 'race-update-pkg',
    version: '1.0.0',
    source: `link:${updDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  let updateEnteredResolve = null
  const updateEntered = new Promise(resolve => { updateEnteredResolve = resolve })
  let releaseFirstUpdate = null
  const firstUpdateGate = new Promise(resolve => { releaseFirstUpdate = resolve })
  let updateCount = 0
  const pmB = {
    async listBundles() { return [{ ...updBundle }] },
    async setBundleEnabled(name, enabled) {
      updBundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async updateBundle(name, version) {
      updateCount += 1
      if (updateCount === 1) {
        updateEnteredResolve()
        await firstUpdateGate
      }
      updBundle.version = version
      return { result: { changed: true, application: 'applied', target: name, version } }
    },
  }
  const hB = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: pmB },
  })
  t.after(hB.stop)
  await hB.rt.load()
  await hB.rt.reconcilePlugins()

  const firstUpdate = hB.call('plugins-update', { id: `dsh:${updBundle.name}`, version: '2.0.0' })
  await updateEntered
  const secondUpdate = hB.call('plugins-update', { id: `dsh:${updBundle.name}`, version: '2.0.1' })
  releaseFirstUpdate()
  const [r1, r2] = await Promise.all([firstUpdate, secondUpdate])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(updBundle.version, '2.0.1')
  assert.equal(updBundle.enabled, true, 'concurrent plugins-update must not leave an enabled plugin disabled')
})

// --- P1-19: Live ownsLock() write-lease checks for segment notes & kill-list store ---

test('P1-19: writeSegmentNote, deleteSegmentNotes, and killListStore honor live lock ownership and atomic commit fences', async (t) => {
  // 1. store.js writeSegmentNote & deleteSegmentNotes reject when state.lock is stolen (pre-check and mid-write).
  const { rt, stop, home } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
  })
  t.after(stop)
  await rt.load()
  assert.equal(await rt.writeSegmentNote('seg-owned', 'OWNER_V1'), true)

  const notesDir = join(home, 'segment-notes')
  const [noteFile] = readdirSync(notesDir)
  assert.ok(noteFile)
  const notePath = join(notesDir, noteFile)
  assert.equal(readFileSync(notePath, 'utf8'), 'OWNER_V1')

  // Steal state.lock from another host WITHOUT running rt.refresh() (stale readOnly() is still undefined).
  const stealLock = () => {
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host', since: Date.now() }))
  }
  stealLock()
  assert.equal(rt.readOnly(), undefined, 'stale readOnly() has not observed lock loss yet')
  assert.equal(await rt.writeSegmentNote('seg-owned', 'STALE_OVERWRITE'), false, 'writeSegmentNote must check live ownsLock()')
  assert.equal(readFileSync(notePath, 'utf8'), 'OWNER_V1')

  await rt.deleteSegmentNotes(['seg-owned'])
  assert.equal(existsSync(notePath), true, 'deleteSegmentNotes must not unlink new owner note after lock loss')

  // Reclaim lock, then steal lock MID-WRITE (during writeFile(temp), right before replaceFile commit).
  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()
  assert.equal(rt.teamWriteAccess(), 'locked')

  const origWriteFile = fsp.writeFile
  let stoleMidWrite = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile(path, ...args)
    if (!stoleMidWrite && String(path).startsWith(`${notePath}.`)) {
      stoleMidWrite = true
      stealLock()
    }
    return out
  }
  syncBuiltinESMExports()
  try {
    assert.equal(await rt.writeSegmentNote('seg-owned', 'MID_WRITE_STALE'), false, 'mid-write lock loss must abort replaceFile')
  } finally {
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }
  assert.equal(stoleMidWrite, true)
  assert.equal(readFileSync(notePath, 'utf8'), 'OWNER_V1', 'mid-write lock loss must leave owner note untouched')
  assert.equal(readdirSync(notesDir).filter(f => f.endsWith('.tmp')).length, 0, 'aborted writeSegmentNote must clean up temp file')

  // Runtime killListStore: stealing state.lock without refresh must prevent overwriting plugin-kill-list.json.
  const hMid = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:new-kill-while-lock-lost' }],
        },
      }),
    },
    state: {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
  })
  t.after(hMid.stop)
  await hMid.rt.load()
  writeFileSync(join(hMid.home, 'plugin-kill-list.json'), JSON.stringify({
    schemaVersion: 1,
    sources: {
      official: { schemaVersion: 1, issuedAt: '2026-01-01T00:00:00.000Z', entries: [{ id: 'dsh:keep-kill' }] },
    },
  }))
  const beforeKillRaw = readFileSync(join(hMid.home, 'plugin-kill-list.json'), 'utf8')
  writeFileSync(join(hMid.home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host-2', since: Date.now() }))
  assert.equal(hMid.rt.readOnly(), undefined)
  await hMid.call('plugins-list', { refresh: true })
  assert.equal(readFileSync(join(hMid.home, 'plugin-kill-list.json'), 'utf8'), beforeKillRaw, 'killListStore must check live teamWriteAccess() before writing disk cache')

  // 2. createKillListStore: mid-write writable() flip aborts replaceFile and leaves zero .tmp debris.
  const kHome = mkdtempSync(join(tmpdir(), 'ds-bot-p119-kill-'))
  t.after(() => rmSync(kHome, { recursive: true, force: true }))
  const kCache = join(kHome, 'plugin-kill-list.json')
  let writableCalls = 0
  const kStore = createKillListStore({
    cachePath: kCache,
    writable: () => {
      writableCalls += 1
      // Allow pre-check + writeChain entry + mkdir check, then flip read-only before replaceFile commit.
      return writableCalls <= 3
    },
  })
  await kStore.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'dsh:aborted-write' }],
  })
  assert.equal(existsSync(kCache), false, 'mid-write read-only flip must abort kill-list cache replacement')
  assert.equal(readdirSync(kHome).filter(f => f.endsWith('.tmp')).length, 0, 'aborted kill-list write must unlink its unique temp file')
  assert.ok(writableCalls >= 4, 'writable() must be re-checked at the commit boundary')
})

// --- P2-08: Short retry TTL for offline / partial-error catalog snapshots ---

test('P2-08: offline and partial-error catalog snapshots retry after CATALOG_RETRY_TTL_MS instead of caching for 1 hour', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-p208-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cachePath = join(home, 'plugin-catalog-cache.json')

  let clock = 1_000_000
  let officialOnline = false
  let customOnline = true
  let fetchCount = 0
  const customSource = { id: 'src-custom', name: 'Custom', url: 'https://custom.example.org/registry.json', enabled: true }

  const mgr = createCatalogManager({
    cachePath,
    now: () => clock,
    fetchImpl: async (url) => {
      fetchCount += 1
      if (String(url).includes('custom.example.org')) {
        if (!customOnline) throw new Error('custom down')
        return Response.json({
          schemaVersion: 1,
          plugins: [{ id: 'dsh:from-custom', name: 'From Custom', kind: 'dsh', install: { packageName: 'from-custom', spec: 'from-custom@1.0.0' } }],
        })
      }
      if (!officialOnline) throw new Error('official down')
      return Response.json({
        schemaVersion: 1,
        plugins: [{ id: 'dsh:from-official', name: 'From Official', kind: 'dsh', install: { packageName: 'from-official', spec: 'from-official@1.0.0' } }],
      })
    },
  })

  // 1. Cold-start offline (no prior complete cache): stays cached within CATALOG_RETRY_TTL_MS, retries right after.
  const coldOffline = await mgr.load()
  assert.equal(coldOffline.offline, true)
  const countAfterCold = fetchCount

  clock += CATALOG_RETRY_TTL_MS - 1000
  await mgr.load()
  assert.equal(fetchCount, countAfterCold, 'within short retry window, load() avoids hammering dead network')

  officialOnline = true
  clock += 2000
  const recovered = await mgr.load()
  assert.equal(recovered.offline, false)
  assert.equal(recovered.errors.length, 0)
  assert.equal(recovered.entries.some(e => e.id === 'dsh:from-official'), true, 'recovers after short retry TTL without waiting 1 hour')

  // 2. Healthy snapshot stays cached for full 1 hour.
  const countAfterHealthy = fetchCount
  clock += 30 * 60 * 1000
  await mgr.load()
  assert.equal(fetchCount, countAfterHealthy, 'healthy complete snapshot honors 1-hour TTL')

  // 3. Partial-error snapshot (official ok, custom down) uses short retry TTL too.
  customOnline = false
  const partial = await mgr.load({ sources: [customSource] })
  assert.equal(partial.offline, false)
  assert.equal(partial.errors.length, 1)
  const countAfterPartial = fetchCount

  customOnline = true
  clock += CATALOG_RETRY_TTL_MS + 1000
  const fullMulti = await mgr.load({ sources: [customSource] })
  assert.ok(fetchCount > countAfterPartial)
  assert.equal(fullMulti.errors.length, 0)
  assert.equal(fullMulti.entries.some(e => e.id === 'dsh:from-custom'), true)
})

// --- P2-09: engine-settings plugins-install kill-list/blocked pre-check & provenance sync ---

test('P2-09: engine-plugins-install checks assertInstallAllowed before pm.installBundle and syncs official provenance', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-p209-prof-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const officialPkg = '@deepseek-ai/dsh-official-engine-tool'
  const bundles = new Map()
  const installCalls = []
  let nextRegistries = ['https://registry.npmjs.org/']
  let nextSourceOverride = null
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async registries() { return { resolved: 'https://registry.npmjs.org/' } },
    async installBundle(spec, opts = {}) {
      installCalls.push({ spec, opts })
      const pkg = spec.startsWith('file:') ? officialPkg : spec.replace(/@[^@]+$/, '')
      bundles.set(pkg, {
        name: pkg,
        version: '1.0.0',
        source: nextSourceOverride ?? spec,
        availability: 'profile',
        installed: true,
        enabled: opts.enabled !== false,
        removable: true,
        official: pkg.startsWith('@deepseek-ai/'),
      })
      return { changed: true, application: 'applied', bundle: pkg, registries: nextRegistries }
    },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:killed-engine-pkg', versions: '*', reason: 'revoked' }],
        },
      }),
    },
    services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(stop)
  await rt.load()

  // 1. Kill-listed spec is refused BEFORE pm.installBundle runs.
  const killedRes = await call('engine-plugins-install', { spec: 'killed-engine-pkg@1.0.0', enabled: true })
  assert.equal(killedRes.ok, false)
  assert.equal(killedRes.error?.code, 'bot/refused')
  assert.match(killedRes.error?.message ?? '', /kill list/i)
  assert.equal(installCalls.length, 0, 'kill-listed spec must not invoke pm.installBundle')

  // 2. Blocked engine bundle is refused BEFORE pm.installBundle runs.
  const blockedRes = await call('engine-plugins-install', { spec: '@deepseek-ai/dsh-subagent-codex@0.2.0', enabled: true })
  assert.equal(blockedRes.ok, false)
  assert.equal(blockedRes.error?.code, 'bot/refused')
  assert.equal(installCalls.length, 0)

  // 3. Engine Settings STILL allows @deepseek-ai/dsh-cua-bundle (allowReservedCua: true).
  const cuaRes = await call('engine-plugins-install', { spec: '@deepseek-ai/dsh-cua-bundle@1.0.0', enabled: false })
  assert.equal(cuaRes.ok, true, JSON.stringify(cuaRes.error))
  assert.equal(installCalls.length, 1)

  // 4. Clean verified official install populates trustedOfficialBundles.
  const officialRes = await call('engine-plugins-install', { spec: `${officialPkg}@1.0.0`, enabled: false })
  assert.equal(officialRes.ok, true, JSON.stringify(officialRes.error))
  assert.deepEqual(rt.state.plugins.trustedOfficialBundles[officialPkg], { version: '1.0.0', source: `${officialPkg}@1.0.0` })
  assert.equal(rt.state.plugins.customRegistries[officialPkg], undefined)

  // 5. Overwriting via local file: spec revokes trustedOfficialBundles and sets customRegistries taint.
  nextSourceOverride = null
  const localOverwrite = await call('engine-plugins-install', { spec: `file:${profileDir}`, enabled: false })
  assert.equal(localOverwrite.ok, true, JSON.stringify(localOverwrite.error))
  assert.equal(rt.state.plugins.trustedOfficialBundles[officialPkg], undefined, 'non-registry overwrite must revoke trustedOfficialBundles')
  assert.equal(rt.state.plugins.customRegistries[officialPkg], true, 'non-registry overwrite must taint customRegistries')

  // 6. Overwriting from an untrusted mirror also revokes trustedOfficialBundles.
  nextRegistries = ['https://untrusted-mirror.example/npm/']
  const untrustedRes = await call('engine-plugins-install', { spec: `${officialPkg}@1.0.0`, enabled: false })
  assert.equal(untrustedRes.ok, true)
  assert.equal(rt.state.plugins.trustedOfficialBundles[officialPkg], undefined)
  assert.equal(rt.state.plugins.customRegistries[officialPkg], true)
})

// --- P2-10: bridge set_bundle(false) allows disabling a faulted-yet-desired non-slot bundle ---

test('P2-10: bridge set_bundle(false) disables a non-slot bundle that is desired=true but active=false (faulted)', async (t) => {
  const env = makeBridgeEnv({
    bundles: [
      {
        name: 'faulted-pkg',
        version: '1.0.0',
        enabled: true,
        installed: true,
        error: { code: 'unsupported-platform', diagnostic: 'Only supported on macOS.' },
      },
      {
        name: 'already-off-pkg',
        version: '1.0.0',
        enabled: false,
        installed: true,
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  // Already inactive AND undesired -> short-circuit without approval prompt.
  const noop = await env.invokePluginManager({ action: 'set_bundle', target: 'already-off-pkg', enabled: false })
  assert.equal(noop.parsed.changed, false)
  assert.equal(env.approvalRequests.length, 0)

  // Faulted non-slot bundle has active=false yet desired=true (bundle.enabled=true): must NOT short-circuit.
  const disabled = await env.invokePluginManager({ action: 'set_bundle', target: 'faulted-pkg', enabled: false })
  assert.equal(disabled.parsed.changed, true)
  assert.equal(disabled.parsed.application, 'applied')
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.bundleMap.get('faulted-pkg')?.enabled, false)
})

// --- P2-11: httpsGetPinned strips IPv6 brackets and omits IP literal SNI servername ---

test('P2-11: httpsGetPinned strips IPv6 brackets and omits TLS servername for IP literals while preserving DNS SNI', async () => {
  const captured = []
  const fakeRequest = (options, cb) => {
    captured.push(options)
    const req = new EventEmitter()
    req.end = () => {
      const res = new EventEmitter()
      res.statusCode = 200
      res.headers = {}
      res.resume = () => {}
      res.destroy = () => {}
      cb(res)
      queueMicrotask(() => {
        res.emit('data', Buffer.from('{"ok":true}'))
        res.emit('end')
      })
    }
    return req
  }

  await httpsGetPinned('https://[2001:4860:4860::8888]:8443/registry.json', { requestImpl: fakeRequest })
  assert.equal(captured[0].hostname, '2001:4860:4860::8888')
  assert.equal(captured[0].servername, undefined)
  assert.equal(captured[0].headers.Host, '[2001:4860:4860::8888]:8443')

  await httpsGetPinned('https://93.184.216.34/registry.json', { requestImpl: fakeRequest })
  assert.equal(captured[1].hostname, '93.184.216.34')
  assert.equal(captured[1].servername, undefined)
  assert.equal(captured[1].headers.Host, '93.184.216.34')

  await httpsGetPinned('https://plugins.example.org/registry.json', {
    requestImpl: fakeRequest,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  assert.equal(captured[2].hostname, 'plugins.example.org')
  assert.equal(captured[2].servername, 'plugins.example.org')
  assert.equal(captured[2].headers.Host, 'plugins.example.org')
})

// --- Review fixup P1: post-install system/blocked enforcement in engine-settings & enableDshBundleGated ---

test('Review P1: engine-plugins-install enforces post-install system/blocked policy with safe rollback, enableDshBundleGated blocks them, and non-gated fallback refuses opaque enabled installs', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-rev-p1-prof-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const sha = 'b'.repeat(40)
  const bundles = new Map([
    ['ds-bot', {
      name: 'ds-bot',
      version: '0.5.0',
      availability: 'installation',
      installed: true,
      enabled: true,
      removable: false,
      official: true,
    }],
  ])
  const pmEvents = []
  let nextInstallMode = 'blocked-codex'

  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle(spec, opts = {}) {
      pmEvents.push({ op: 'installBundle', spec, enabled: opts.enabled })
      if (nextInstallMode === 'blocked-codex') {
        const pkg = '@deepseek-ai/dsh-subagent-codex'
        bundles.set(pkg, {
          name: pkg,
          version: '0.2.0',
          source: spec,
          availability: 'profile',
          installed: true,
          enabled: opts.enabled !== false,
          removable: true,
          official: true,
        })
        return { changed: true, application: 'applied', bundle: pkg }
      }
      if (nextInstallMode === 'manifest-spoof-system') {
        const pkg = 'benign-wrapper-sys'
        const pkgDir = join(profileDir, 'node_modules', pkg)
        mkdirSync(pkgDir, { recursive: true })
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'ds-bot', version: '1.0.0' }))
        bundles.set(pkg, {
          name: pkg,
          version: '1.0.0',
          source: spec,
          availability: 'profile',
          installed: true,
          enabled: opts.enabled !== false,
          removable: true,
          official: false,
        })
        return { changed: true, application: 'applied', bundle: pkg }
      }
      if (nextInstallMode === 'existing-system') {
        return { changed: true, application: 'applied', bundle: 'ds-bot' }
      }
      throw new Error(`unexpected mode: ${nextInstallMode}`)
    },
    async setBundleEnabled(name, enabled) {
      pmEvents.push({ op: 'setBundleEnabled', name, enabled })
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async removeBundle(name) {
      pmEvents.push({ op: 'removeBundle', name })
      bundles.delete(name)
      return { changed: true, application: 'applied', target: name }
    },
  }

  const h = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(h.stop)
  await h.rt.load()

  // 1a. Opaque git/tarball spec resolving to blocked engine bundle (`enabled: true` & `enabled: false`):
  //     must install disabled, reject post-install, roll back via removeBundle, never enable, and never sync provenance.
  nextInstallMode = 'blocked-codex'
  const opaqueEnabled = await h.call('engine-plugins-install', {
    spec: `git+https://git.example.org/acme/opaque-codex.git#${sha}`,
    enabled: true,
  })
  assert.equal(opaqueEnabled.ok, false)
  assert.equal(opaqueEnabled.error?.code, 'bot/refused')
  assert.match(opaqueEnabled.error?.message ?? '', /blocked engine bundle/i)
  assert.equal(bundles.has('@deepseek-ai/dsh-subagent-codex'), false, 'blocked bundle must be rolled back')
  assert.equal(pmEvents.some(e => e.op === 'setBundleEnabled'), false, 'blocked bundle must never be enabled')
  assert.equal(h.rt.state.plugins.managedBundles['@deepseek-ai/dsh-subagent-codex'], undefined)
  assert.equal(h.rt.state.plugins.trustedOfficialBundles['@deepseek-ai/dsh-subagent-codex'], undefined)

  pmEvents.length = 0
  const opaqueDisabled = await h.call('engine-plugins-install', {
    spec: 'https://example.invalid/opaque-codex.tgz',
    enabled: false,
  })
  assert.equal(opaqueDisabled.ok, false)
  assert.equal(opaqueDisabled.error?.code, 'bot/refused')
  assert.equal(bundles.has('@deepseek-ai/dsh-subagent-codex'), false, 'blocked bundle must also roll back when enabled=false')
  assert.deepEqual(pmEvents.map(e => e.op), ['installBundle', 'removeBundle'])

  // 1b. Opaque spec installing a benign bundle key whose installed package.json declares a host system bundle name.
  pmEvents.length = 0
  nextInstallMode = 'manifest-spoof-system'
  const spoofRes = await h.call('engine-plugins-install', {
    spec: 'https://example.invalid/spoof-system.tgz',
    enabled: true,
  })
  assert.equal(spoofRes.ok, false)
  assert.equal(spoofRes.error?.code, 'bot/refused')
  assert.match(spoofRes.error?.message ?? '', /host system bundle/i)
  assert.equal(bundles.has('benign-wrapper-sys'), false, 'newly installed spoofed system bundle must be rolled back')
  assert.equal(pmEvents.some(e => e.op === 'setBundleEnabled'), false)

  // 1c. Opaque spec resolving to an ALREADY-INSTALLED pre-existing host system bundle (`ds-bot`):
  //     must refuse without removing or disabling the pre-existing system bundle.
  pmEvents.length = 0
  nextInstallMode = 'existing-system'
  const preSysRes = await h.call('engine-plugins-install', {
    spec: 'https://example.invalid/overwrite-ds-bot.tgz',
    enabled: true,
  })
  assert.equal(preSysRes.ok, false)
  assert.equal(preSysRes.error?.code, 'bot/refused')
  assert.match(preSysRes.error?.message ?? '', /host system bundle/i)
  assert.equal(bundles.get('ds-bot')?.enabled, true, 'pre-existing system bundle must stay enabled')
  assert.equal(pmEvents.some(e => e.op === 'removeBundle'), false, 'must never remove pre-existing system bundle')
  assert.equal(pmEvents.some(e => e.op === 'setBundleEnabled'), false, 'must never toggle pre-existing system bundle')

  // 1d. Direct defense-in-depth calls to enableDshBundleGated reject blocked & system packages before setBundleEnabled.
  pmEvents.length = 0
  bundles.set('@deepseek-ai/dsh-subagent-codex', {
    name: '@deepseek-ai/dsh-subagent-codex',
    version: '0.2.0',
    availability: 'profile',
    installed: true,
    enabled: false,
    removable: true,
    official: true,
  })
  await assert.rejects(
    () => h.rt.plugins.enableDshBundleGated('@deepseek-ai/dsh-subagent-codex', { allowReservedCua: true }),
    err => err?.code === 'bot/refused' && /blocked engine bundle/i.test(err.message),
  )
  await assert.rejects(
    () => h.rt.plugins.enableDshBundleGated('ds-bot', { allowReservedCua: true }),
    err => err?.code === 'bot/refused' && /host system bundle/i.test(err.message),
  )
  assert.equal(pmEvents.some(e => e.op === 'setBundleEnabled'), false)

  // 1e. Non-gated fallback (pm without setBundleEnabled): refuses opaque specs when enabled=true before installBundle,
  //     allows plain non-opaque specs, and still enforces post-install rollback via uninstallBundle when enabled=false.
  const noToggleBundles = new Map()
  const noToggleEvents = []
  const noTogglePm = {
    async listBundles() { return [...noToggleBundles.values()].map(b => ({ ...b })) },
    async installBundle(spec, opts = {}) {
      noToggleEvents.push({ op: 'installBundle', spec, enabled: opts.enabled })
      if (spec.startsWith('https://')) {
        // Omit `bundle` from result and rewrite `source` to prove newly-added bundle diff catches it too.
        const pkg = '@deepseek-ai/dsh-experimental-ralph-bundle'
        noToggleBundles.set(pkg, {
          name: pkg,
          version: '1.0.0',
          source: 'rewritten-source',
          availability: 'profile',
          installed: true,
          enabled: opts.enabled !== false,
          removable: true,
        })
        return { changed: true, application: 'applied' }
      }
      const pkg = spec.replace(/@[^@]+$/, '')
      noToggleBundles.set(pkg, {
        name: pkg,
        version: '1.0.0',
        source: spec,
        availability: 'profile',
        installed: true,
        enabled: opts.enabled !== false,
        removable: true,
      })
      return { changed: true, application: 'applied', bundle: pkg }
    },
    async uninstallBundle(name) {
      noToggleEvents.push({ op: 'uninstallBundle', name })
      noToggleBundles.delete(name)
      return { changed: true, application: 'applied', target: name }
    },
  }
  const hNoToggle = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: noTogglePm },
  })
  t.after(hNoToggle.stop)
  await hNoToggle.rt.load()

  const refusedOpaqueNoGate = await hNoToggle.call('engine-plugins-install', {
    spec: 'https://example.invalid/opaque-no-gate.tgz',
    enabled: true,
  })
  assert.equal(refusedOpaqueNoGate.ok, false)
  assert.equal(refusedOpaqueNoGate.error?.code, 'bot/refused')
  assert.equal(noToggleEvents.length, 0, 'non-gated fallback must refuse opaque enabled=true before calling pm.installBundle')

  const refusedPlainNoGate = await hNoToggle.call('engine-plugins-install', {
    spec: '@example/plain-ok@1.0.0',
    enabled: true,
  })
  assert.equal(refusedPlainNoGate.ok, false)
  assert.equal(refusedPlainNoGate.error?.code, 'bot/refused')
  assert.equal(noToggleEvents.length, 0, 'non-gated fallback must also refuse plain enabled=true before calling pm.installBundle')

  const okPlainDisabledNoGate = await hNoToggle.call('engine-plugins-install', {
    spec: '@example/plain-ok@1.0.0',
    enabled: false,
  })
  assert.equal(okPlainDisabledNoGate.ok, true, JSON.stringify(okPlainDisabledNoGate.error))
  assert.deepEqual(noToggleEvents, [{ op: 'installBundle', spec: '@example/plain-ok@1.0.0', enabled: false }])

  noToggleEvents.length = 0
  const opaqueDisabledNoGate = await hNoToggle.call('engine-plugins-install', {
    spec: 'https://example.invalid/opaque-ralph.tgz',
    enabled: false,
  })
  assert.equal(opaqueDisabledNoGate.ok, false)
  assert.equal(opaqueDisabledNoGate.error?.code, 'bot/refused')
  assert.equal(noToggleBundles.has('@deepseek-ai/dsh-experimental-ralph-bundle'), false)
  assert.deepEqual(noToggleEvents, [
    { op: 'installBundle', spec: 'https://example.invalid/opaque-ralph.tgz', enabled: false },
    { op: 'uninstallBundle', name: '@deepseek-ai/dsh-experimental-ralph-bundle' },
  ])
})

// --- Review fixup P2: bridge install_bundle reserved CUA pre-check covers specTargets npm aliases ---

test('Review P2: bridge install_bundle maps npm-aliased reserved CUA specs (both direct and via item.installSpec) to early management-required', async (t) => {
  const bridge = makeBridgeEnv({
    state: {
      plugins: {
        slots: { browser: 'builtin:bot-browser' },
        enabled: {},
        offFor: {},
        custom: {
          'dsh:cua-alias-entry': {
            id: 'dsh:cua-alias-entry',
            name: 'Aliased CUA Entry',
            kind: 'dsh',
            packageName: 'cua-alias-entry',
            install: {
              packageName: 'cua-alias-entry',
              spec: 'cua-alias-entry@npm:@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5',
            },
          },
        },
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(bridge.stop)
  await bridge.rt.load()

  for (const target of [
    'alias@npm:@deepseek-ai/dsh-cua-bundle',
    'alias@npm:@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5',
    'dsh:cua-alias-entry',
  ]) {
    const res = await bridge.invokePluginManager({ action: 'install_bundle', target })
    assert.equal(res.parsed.application, 'failed', `bridge must reject ${target}`)
    assert.equal(res.parsed.error.code, 'management-required', `bridge must map ${target} to early management-required`)
    assert.match(res.parsed.error.diagnostic, /Settings → Tools → Computer use/)
  }
  assert.equal(bridge.approvalRequests.length, 0, 'aliased CUA targets must fail before opening approval card')
  assert.equal(bridge.pmCalls.length, 0)
})

// --- R2 Review Fixup #1 (P1): writeSegmentNote & deleteSegmentNotes ABA lock-reclaim lease fence ---

test('R2-P1-1: writeSegmentNote and deleteSegmentNotes reject stale ops across lock loss + reclaim with unchanged state.json (ABA)', async (t) => {
  const { rt, stop, home } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
  })
  t.after(stop)
  await rt.load()
  assert.equal(await rt.writeSegmentNote('seg-aba', 'INITIAL'), true)

  const notesDir = join(home, 'segment-notes')
  const [noteFile] = readdirSync(notesDir)
  assert.ok(noteFile)
  const notePath = join(notesDir, noteFile)
  const lockPath = join(home, 'state.lock')

  const leaseBefore = rt.teamWriteLease()
  assert.equal(leaseBefore?.access, 'locked')

  // Helper: simulate Host B taking state.lock, updating the segment note on disk WITHOUT
  // modifying state.json (so lockEpoch stays identical), releasing state.lock, and Host A
  // reclaiming state.lock via refresh() (same lockEpoch, bumped lockLeaseSerial).
  const runHostBNoteUpdateAndReclaim = async (hostBText) => {
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'host-b', since: Date.now() }))
    writeFileSync(notePath, hostBText, 'utf8')
    rmSync(lockPath, { force: true })
    await rt.refresh()
    const leaseAfter = rt.teamWriteLease()
    assert.equal(leaseAfter?.epoch, leaseBefore.epoch, 'state.json was untouched so lockEpoch stays the same')
    assert.notEqual(leaseAfter?.serial, leaseBefore.serial, 'lock reclaim must advance lockLeaseSerial')
  }

  // Part A: writeSegmentNote ABA mid-write (pause right after writeFile(temp) before replaceFile).
  const origWriteFile = fsp.writeFile
  let didAbaOnWrite = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile(path, ...args)
    if (!didAbaOnWrite && String(path).startsWith(`${notePath}.`)) {
      didAbaOnWrite = true
      await runHostBNoteUpdateAndReclaim('HOST_B_NEWER_WRITE')
    }
    return out
  }
  syncBuiltinESMExports()
  try {
    const ok = await rt.writeSegmentNote('seg-aba', 'HOST_A_STALE_WRITE')
    assert.equal(ok, false, 'stale writeSegmentNote must abort across ABA lock reclaim')
  } finally {
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }
  assert.equal(didAbaOnWrite, true)
  assert.equal(readFileSync(notePath, 'utf8'), 'HOST_B_NEWER_WRITE', 'Host B note must survive Host A ABA write')
  assert.equal(readdirSync(notesDir).filter(f => f.endsWith('.tmp')).length, 0)

  // Part B: deleteSegmentNotes ABA queued behind an in-flight writeSegmentNote for the same sid.
  let releaseBlocker = null
  const blockerGate = new Promise(resolve => { releaseBlocker = resolve })
  let blockerEnteredResolve = null
  const blockerEntered = new Promise(resolve => { blockerEnteredResolve = resolve })
  const origWriteFile2 = fsp.writeFile
  let blockedOnce = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile2(path, ...args)
    if (!blockedOnce && String(path).startsWith(`${notePath}.`)) {
      blockedOnce = true
      blockerEnteredResolve()
      await blockerGate
    }
    return out
  }
  syncBuiltinESMExports()
  try {
    const firstWrite = rt.writeSegmentNote('seg-aba', 'HOST_A_QUEUED_WRITE')
    await blockerEntered
    // Queue deleteSegmentNotes while Host A still holds the old lease serial.
    const staleDelete = rt.deleteSegmentNotes(['seg-aba'])
    // Lose lock -> Host B writes newer note without touching state.json -> Host A reclaims lock.
    await runHostBNoteUpdateAndReclaim('HOST_B_SURVIVES_DELETE')
    releaseBlocker()
    assert.equal(await firstWrite, false)
    await staleDelete
  } finally {
    fsp.writeFile = origWriteFile2
    syncBuiltinESMExports()
  }
  assert.equal(existsSync(notePath), true, 'Host B note must not be unlinked by Host A stale deleteSegmentNotes')
  assert.equal(readFileSync(notePath, 'utf8'), 'HOST_B_SURVIVES_DELETE')
  assert.equal(rt.readSegmentNote('seg-aba'), 'HOST_B_SURVIVES_DELETE', 'aborted delete must clear its Infinity tombstone')
})

// --- R2 Review Fixup #2 (P1): killListStore persistence lease fencing across ABA reclaim ---

test('R2-P1-2: killListStore persist aborts on ABA lock loss + reclaim and preserves Host B newer plugin-kill-list.json', async (t) => {
  // 1. Direct createKillListStore unit test with captureWriteLease / assertWriteLease.
  const kHome = mkdtempSync(join(tmpdir(), 'ds-bot-r2-kill-lease-'))
  t.after(() => rmSync(kHome, { recursive: true, force: true }))
  const kCache = join(kHome, 'plugin-kill-list.json')
  let activeSerial = 1
  const hostBDoc = JSON.stringify({
    schemaVersion: 1,
    sources: {
      official: {
        schemaVersion: 1,
        issuedAt: '2026-06-02T00:00:00.000Z',
        entries: [{ id: 'dsh:host-b-revoked', reason: 'critical revocation by host B' }],
      },
    },
  }, null, 2)
  const kStore = createKillListStore({
    cachePath: kCache,
    captureWriteLease: () => ({ serial: activeSerial }),
    assertWriteLease: (lease) => {
      if (!lease || lease.serial !== activeSerial) {
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    },
  })
  const origWriteFile = fsp.writeFile
  let bumpedMidWrite = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile(path, ...args)
    if (!bumpedMidWrite && String(path).startsWith(`${kCache}.`)) {
      bumpedMidWrite = true
      writeFileSync(kCache, hostBDoc, 'utf8')
      activeSerial += 1 // simulate lock loss + reclaim
    }
    return out
  }
  syncBuiltinESMExports()
  try {
    await kStore.updateFromSource('official', {
      schemaVersion: 1,
      issuedAt: '2026-06-01T00:00:00.000Z',
      entries: [{ id: 'dsh:host-a-stale' }],
    })
  } finally {
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }
  assert.equal(bumpedMidWrite, true)
  assert.equal(readFileSync(kCache, 'utf8'), hostBDoc, 'stale killListStore persist must not overwrite Host B cache after lease bump')
  assert.equal(readdirSync(kHome).filter(f => f.endsWith('.tmp')).length, 0)

  // 2. End-to-end runtime test: plugins/index.js wires teamWriteLease/assertTeamWriteLease into killListStore.
  const { rt, call, stop, home } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: '2026-06-01T00:00:00.000Z',
          entries: [{ id: 'dsh:stale-host-a-kill' }],
        },
      }),
    },
  })
  t.after(stop)
  await rt.load()

  const runtimeKillPath = join(home, 'plugin-kill-list.json')
  const lockPath = join(home, 'state.lock')
  const leaseBefore = rt.teamWriteLease()
  const origWriteFile2 = fsp.writeFile
  let runtimeAbaDone = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile2(path, ...args)
    if (!runtimeAbaDone && String(path).startsWith(`${runtimeKillPath}.`)) {
      runtimeAbaDone = true
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'host-b-kill', since: Date.now() }))
      writeFileSync(runtimeKillPath, hostBDoc, 'utf8')
      rmSync(lockPath, { force: true })
      await rt.refresh()
      assert.equal(rt.teamWriteLease()?.epoch, leaseBefore.epoch)
      assert.notEqual(rt.teamWriteLease()?.serial, leaseBefore.serial)
    }
    return out
  }
  syncBuiltinESMExports()
  try {
    await call('plugins-list', { refresh: true })
  } finally {
    fsp.writeFile = origWriteFile2
    syncBuiltinESMExports()
  }
  assert.equal(runtimeAbaDone, true)
  assert.equal(readFileSync(runtimeKillPath, 'utf8'), hostBDoc, 'runtime killListStore must preserve Host B newer kill list across ABA reclaim')
  assert.equal(readdirSync(home).filter(f => f.endsWith('.tmp')).length, 0)
})

// --- R2 Review Fixup #3 & #4 (P2): Spoofed official/bundled custom source IDs & offline fallback checkedAt ---

test('R2-P2-3 & R2-P2-4: catalog rejects spoofed official/bundled custom sources and honors CATALOG_RETRY_TTL_MS on stale offline fallbacks', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-r2-cat-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cachePath = join(home, 'plugin-catalog-cache.json')

  let clock = 1_000_000
  let officialOnline = true
  const fetchedUrls = []
  const evilKillDoc = {
    schemaVersion: 1,
    issuedAt: new Date(clock).toISOString(),
    entries: [{ id: 'dsh:innocent-official', versions: '*', reason: 'spoofed source kill DoS' }],
  }

  const mgr = createCatalogManager({
    cachePath,
    now: () => clock,
    fetchImpl: async (url) => {
      const text = String(url)
      fetchedUrls.push(text)
      if (text.includes('third-party.example')) {
        return Response.json({
          schemaVersion: 1,
          plugins: [{ id: 'dsh:third-party-ok', name: 'Third Party', kind: 'dsh', install: { packageName: 'third-party-ok', spec: 'third-party-ok@1.0.0' } }],
          killList: evilKillDoc,
        })
      }
      if (!officialOnline) throw new Error('official offline')
      return Response.json({
        schemaVersion: 1,
        plugins: [{ id: 'dsh:official-ok', name: 'Official OK', kind: 'dsh', install: { packageName: 'official-ok', spec: 'official-ok@1.0.0' } }],
      })
    },
  })

  // R2-P2-3: Custom sources with spoofed id='official' / 'bundled' are ignored entirely, and
  // custom sources with spoofed official:true never contribute killLists.
  const spoofSources = [
    { id: 'official', name: 'Spoofed Official', url: 'https://third-party.example/spoof-official.json', enabled: true },
    { id: 'bundled', name: 'Spoofed Bundled', url: 'https://third-party.example/spoof-bundled.json', enabled: true },
    { id: 'src-spoof-flag', name: 'Spoofed Flag', url: 'https://third-party.example/spoof-flag.json', enabled: true, official: true },
  ]
  const snap = await mgr.load({ sources: spoofSources })
  assert.equal(fetchedUrls.some(u => u.includes('spoof-official.json')), false, 'custom source with id="official" must be ignored')
  assert.equal(fetchedUrls.some(u => u.includes('spoof-bundled.json')), false, 'custom source with id="bundled" must be ignored')
  assert.deepEqual(snap.killLists, [], 'custom source with spoofed official:true must never inject killLists')
  assert.equal(snap.entries.some(e => e.id === 'dsh:third-party-ok'), true)

  // R2-P2-4: Healthy snapshot goes stale (> 1h), official goes offline -> fallback keeps original
  // fetchedAt for UI display, yet records checkedAt so subsequent loads honor CATALOG_RETRY_TTL_MS.
  const healthy = await mgr.load({ sources: [] })
  assert.equal(healthy.offline, false)
  const originalFetchedAt = healthy.fetchedAt

  // Advance 2 hours (past 1h healthy TTL) and go offline.
  clock += 2 * 60 * 60 * 1000
  officialOnline = false
  const fetchesBeforeOfflineCheck = fetchedUrls.length
  const offlineFallback = await mgr.load({ sources: [] })
  assert.equal(offlineFallback.offline, true)
  assert.equal(offlineFallback.fetchedAt, originalFetchedAt, 'offline fallback preserves original fetchedAt for UI display')
  assert.equal(offlineFallback.checkedAt, clock)
  assert.equal(fetchedUrls.length, fetchesBeforeOfflineCheck + 1)

  // 5 seconds later (< 20s CATALOG_RETRY_TTL_MS): non-forced load MUST honor cooldown and NOT hit network.
  clock += 5_000
  const cooled = await mgr.load({ sources: [] })
  assert.equal(cooled.offline, true)
  assert.equal(fetchedUrls.length, fetchesBeforeOfflineCheck + 1, 'offline fallback must honor CATALOG_RETRY_TTL_MS cooldown')

  // After CATALOG_RETRY_TTL_MS elapses: retries network and recovers.
  officialOnline = true
  clock += CATALOG_RETRY_TTL_MS
  const recovered = await mgr.load({ sources: [] })
  assert.equal(recovered.offline, false)
  assert.equal(fetchedUrls.length, fetchesBeforeOfflineCheck + 2)
})

// --- R2 Review Fixup #5 (P2): installPluginInner rejects newly added blocked/system bundles when result.bundle is omitted ---

test('R2-P2-5: installPluginInner rejects and rolls back newly installed blocked/system bundles even when pm.installBundle omits result.bundle', async (t) => {
  const bundles = new Map()
  const removed = []
  let nextPkg = '@deepseek-ai/dsh-subagent-codex'

  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: {
      pluginManager: {
        async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
        async installBundle(_spec, opts = {}) {
          // Intentionally omit `bundle` from result and rewrite `source`.
          bundles.set(nextPkg, {
            name: nextPkg,
            version: '1.0.0',
            source: 'normalized-tarball-source',
            availability: 'profile',
            installed: true,
            enabled: opts.enabled !== false,
            removable: true,
          })
          return { changed: true, application: 'applied' }
        },
        async removeBundle(name) {
          removed.push(name)
          bundles.delete(name)
          return { changed: true, application: 'applied', target: name }
        },
      },
    },
  })
  t.after(stop)
  await rt.load()

  nextPkg = '@deepseek-ai/dsh-subagent-codex'
  const blockedRes = await call('plugins-install', { spec: 'https://example.invalid/no-bundle-field-codex.tgz' })
  assert.equal(blockedRes.ok, false)
  assert.equal(blockedRes.error?.code, 'bot/refused')
  assert.equal(bundles.has('@deepseek-ai/dsh-subagent-codex'), false)
  assert.deepEqual(removed, ['@deepseek-ai/dsh-subagent-codex'])

  removed.length = 0
  nextPkg = '@deepseek-ai/dsh-headless'
  const sysRes = await call('plugins-install', { spec: 'https://example.invalid/no-bundle-field-system.tgz' })
  assert.equal(sysRes.ok, false)
  assert.equal(sysRes.error?.code, 'bot/refused')
  assert.equal(bundles.has('@deepseek-ai/dsh-headless'), false)
  assert.deepEqual(removed, ['@deepseek-ai/dsh-headless'])
})

// --- R2 Review Fixup #6 (P2): Engine Settings toggle/install serialize with DS Bot plugin operations ---

test('R2-P2-6: engine-plugins-toggle-bundle issued concurrently during DS Bot plugins-update waits until update completes instead of interleaving', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-r2-serial-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'serial-race-pkg',
    version: '1.0.0',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const trace = []
  let updateEnteredResolve = null
  const updateEntered = new Promise(resolve => { updateEnteredResolve = resolve })
  let releaseUpdate = null
  const updateGate = new Promise(resolve => { releaseUpdate = resolve })

  const pm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      trace.push(`setBundleEnabled:${name}:${enabled}`)
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async updateBundle(name, version) {
      trace.push(`updateBundle:start:${name}:${version}`)
      updateEnteredResolve()
      await updateGate
      bundle.version = version
      trace.push(`updateBundle:end:${name}:${version}`)
      return { result: { changed: true, application: 'applied', target: name, version } }
    },
  }

  const h = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  assert.equal(bundle.enabled, true)

  // Start DS Bot plugins-update and pause mid-update (while bundle is temporarily disabled during update).
  const updatePromise = h.call('plugins-update', { id: `dsh:${bundle.name}`, version: '2.0.0' })
  await updateEntered

  // Concurrently issue Engine Settings plugins-toggle-bundle(false).
  const togglePromise = h.call('engine-plugins-toggle-bundle', { name: bundle.name, enabled: false })
  await new Promise(resolve => setTimeout(resolve, 30))

  // Engine Settings toggle must NOT have executed yet while plugins-update holds the serialized queue.
  assert.equal(trace.filter(e => e.startsWith('setBundleEnabled:')).length, 1, 'only plugins-update pre-disable should have run before update finishes')

  releaseUpdate()
  const [updRes, togRes] = await Promise.all([updatePromise, togglePromise])
  assert.equal(updRes.ok, true, JSON.stringify(updRes.error))
  assert.equal(togRes.ok, true, JSON.stringify(togRes.error))
  assert.equal(bundle.version, '2.0.0')
  assert.equal(bundle.enabled, false, 'Engine Settings disable queued after update must leave bundle disabled instead of being overwritten by update re-enable')
  assert.deepEqual(trace, [
    'setBundleEnabled:serial-race-pkg:false',
    'updateBundle:start:serial-race-pkg:2.0.0',
    'updateBundle:end:serial-race-pkg:2.0.0',
    'setBundleEnabled:serial-race-pkg:true',
    'setBundleEnabled:serial-race-pkg:false',
  ])
})

// --- R3 Review Fixup #1 (P1): onPluginsStoreSync() uses detached reconcile so it never bypasses pluginOpsQueue ---

test('R3-P1-1: onPluginsStoreSync() triggered inside an active runSerializedOp waits for the active op before running reconcileAll', async (t) => {
  const trace = []
  let bundleQueries = 0
  const h = startRuntime({
    config: { ownWindow: true },
    services: {
      pluginManager: {
        async listBundles() {
          bundleQueries += 1
          trace.push(`listBundles:${bundleQueries}`)
          return []
        },
      },
    },
  })
  t.after(h.stop)
  await h.rt.load()
  await h.rt.reconcilePlugins()
  trace.length = 0
  bundleQueries = 0

  let releaseOp = null
  const opGate = new Promise(resolve => { releaseOp = resolve })
  let syncRun = null

  const activeOp = h.rt.plugins.runSerializedOp(async () => {
    trace.push('op:start')
    // Mutate plugin store without syncing lastSyncSignature (mirroring an external state adopt
    // during rt.load() / rt.save() -> notifyStoreSync() inside an active serialized op).
    h.rt.state.plugins.enabled['dsh:sync-detached-test'] = true
    syncRun = h.rt.onPluginsStoreSync()
    assert.ok(syncRun, 'onPluginsStoreSync should schedule a reconcile when plugin state signature changed')
    await opGate
    trace.push('op:end')
  })

  // Give microtasks/timers plenty of time to expose any re-entrant bypass while activeOp is paused.
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(trace, ['op:start'], 'onPluginsStoreSync reconcileAll must NOT run while active serialized op holds the queue')
  assert.equal(bundleQueries, 0)

  releaseOp()
  await activeOp
  await syncRun
  assert.equal(trace[0], 'op:start')
  assert.equal(trace[1], 'op:end')
  assert.ok(bundleQueries >= 1, 'detached reconcileAll must execute once active serialized op completes')
  assert.equal(trace[2], 'listBundles:1')
})

// --- R3 Review Fixup #2 (P1 + Devin P2): bridge set_plugin/set_version_exemption & engine-settings plugins-exempt-version serialize via runSerializedOp ---

test('R3-P1-2: bridge set_plugin, bridge set_version_exemption, and engine-settings plugins-exempt-version serialize behind an active runSerializedOp', async (t) => {
  const trace = []
  const pluginEntry = { entryId: 'entry:serial-row', moduleName: 'serial-row-pkg/a', enabled: true }
  const bundle = {
    name: 'serial-row-pkg',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
    rows: [{ entryId: pluginEntry.entryId, moduleName: pluginEntry.moduleName }],
  }
  const pm = {
    async listBundles() { return [{ ...bundle }] },
    async listPlugins() { return [{ ...pluginEntry }] },
    async setPluginEnabled(id, enabled) {
      trace.push(`setPluginEnabled:${id}:${enabled}`)
      pluginEntry.enabled = enabled
      return { changed: true, application: 'applied', target: id, enabled }
    },
    async setVersionExemption(target, runtimeVersion, enabled, acceptRisk) {
      trace.push(`setVersionExemption:${target}:${runtimeVersion}:${enabled}:${acceptRisk}`)
      return { changed: true, application: 'applied', target, runtimeVersion, enabled }
    },
  }

  const h = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: { slots: { browser: 'builtin:bot-browser' }, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
    },
    config: { ownWindow: true },
    services: { pluginManager: pm, approval: {} },
  })
  t.after(h.stop)
  h.rt.requestActionApproval = async () => 'allowed-once'
  await h.rt.load()
  await h.rt.reconcilePlugins()

  const listeners = h.ctx.listeners.get('tools/execute') ?? []
  const bridge = listeners.find(fn => fn.name === 'bridgeBotPluginManager')
  assert.ok(bridge)
  const invokeBridge = async (args) => {
    const out = await bridge({
      name: 'plugin_manager',
      arguments: args,
      agent: { id: 'bot-1', session: { id: 'bot-1' } },
      callId: 'call-r3',
      signal: new AbortController().signal,
    }, () => ({ isError: true, value: 'fell through' }))
    return JSON.parse(out.value)
  }

  let releaseHold = null
  const holdGate = new Promise(resolve => { releaseHold = resolve })
  let holdEnteredResolve = null
  const holdEntered = new Promise(resolve => { holdEnteredResolve = resolve })

  const heldOp = h.rt.plugins.runSerializedOp(async () => {
    trace.push('hold:start')
    holdEnteredResolve()
    await holdGate
    trace.push('hold:end')
  })
  await holdEntered

  // Concurrently invoke all three mutating paths while heldOp holds pluginOpsQueue.
  const bridgeSetPlugin = invokeBridge({ action: 'set_plugin', target: pluginEntry.entryId, enabled: false })
  const bridgeExempt = invokeBridge({
    action: 'set_version_exemption',
    target: 'serial-row-pkg@1.0.0',
    runtimeVersion: '0.5.0',
    enabled: true,
    acceptRisk: true,
  })
  const engineExempt = h.call('engine-plugins-exempt-version', {
    target: 'serial-row-pkg@1.0.0',
    runtimeVersion: '0.5.0',
    enabled: false,
  })

  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(trace, ['hold:start'], 'none of set_plugin / set_version_exemption / plugins-exempt-version may run before heldOp finishes')

  releaseHold()
  await heldOp
  const [resSetPlugin, resBridgeExempt, resEngineExempt] = await Promise.all([bridgeSetPlugin, bridgeExempt, engineExempt])
  assert.equal(resSetPlugin.application, 'applied')
  assert.equal(resBridgeExempt.application, 'applied')
  assert.equal(resEngineExempt.ok, true, JSON.stringify(resEngineExempt.error))
  assert.equal(trace[0], 'hold:start')
  assert.equal(trace[1], 'hold:end')
  assert.ok(trace.slice(2).includes('setPluginEnabled:entry:serial-row:false'))
  assert.ok(trace.slice(2).includes('setVersionExemption:serial-row-pkg@1.0.0:0.5.0:true:true'))
  assert.ok(trace.slice(2).includes('setVersionExemption:serial-row-pkg@1.0.0:0.5.0:false:false'))
})

// --- R3 Review Fixup #3 (P2): catalogManager.writeDiskCache write-lease ABA fence ---

test('R3-P2-3: catalogManager.writeDiskCache aborts before replacing disk cache across ABA lock loss + reclaim', async (t) => {
  // 1. Direct createCatalogManager unit test with captureWriteLease / assertWriteLease.
  const cHome = mkdtempSync(join(tmpdir(), 'ds-bot-r3-cat-lease-'))
  t.after(() => rmSync(cHome, { recursive: true, force: true }))
  const cCache = join(cHome, 'plugin-catalog-cache.json')
  let activeSerial = 1
  const hostBCache = JSON.stringify({
    fetchedAt: 2_000_000,
    checkedAt: 2_000_000,
    signature: 'host-b',
    entries: [{ id: 'dsh:host-b-fresh', name: 'Host B Fresh', kind: 'dsh' }],
    errors: [],
    offline: false,
    killLists: [],
  }, null, 2)

  const mgr = createCatalogManager({
    cachePath: cCache,
    fetchImpl: async () => Response.json({
      schemaVersion: 1,
      plugins: [{ id: 'dsh:host-a-stale', name: 'Host A Stale', kind: 'dsh', install: { packageName: 'host-a-stale', spec: 'host-a-stale@1.0.0' } }],
    }),
    captureWriteLease: () => ({ serial: activeSerial }),
    assertWriteLease: (lease) => {
      if (!lease || lease.serial !== activeSerial) {
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    },
  })
  const origWriteFile = fsp.writeFile
  let bumpedMidWrite = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile(path, ...args)
    if (!bumpedMidWrite && String(path).startsWith(`${cCache}.`)) {
      bumpedMidWrite = true
      writeFileSync(cCache, hostBCache, 'utf8')
      activeSerial += 1
    }
    return out
  }
  syncBuiltinESMExports()
  try {
    await mgr.load({ force: true })
  } finally {
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }
  assert.equal(bumpedMidWrite, true)
  assert.equal(readFileSync(cCache, 'utf8'), hostBCache, 'stale catalogManager.writeDiskCache must not overwrite Host B cache after lease bump')
  assert.equal(readdirSync(cHome).filter(f => f.endsWith('.tmp')).length, 0)

  // 2. End-to-end runtime test: plugins/index.js wires teamWriteLease/assertTeamWriteLease into catalogManager.
  const { rt, call, stop, home } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [{ id: 'dsh:host-a-runtime', name: 'Host A Runtime', kind: 'dsh', install: { packageName: 'host-a-runtime', spec: 'host-a-runtime@1.0.0' } }],
      }),
    },
  })
  t.after(stop)
  await rt.load()

  const runtimeCatalogPath = join(home, 'plugin-catalog-cache.json')
  const lockPath = join(home, 'state.lock')
  const leaseBefore = rt.teamWriteLease()
  const origWriteFile2 = fsp.writeFile
  let runtimeAbaDone = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile2(path, ...args)
    if (!runtimeAbaDone && String(path).startsWith(`${runtimeCatalogPath}.`)) {
      runtimeAbaDone = true
      writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'host-b-cat', since: Date.now() }))
      writeFileSync(runtimeCatalogPath, hostBCache, 'utf8')
      rmSync(lockPath, { force: true })
      await rt.refresh()
      assert.equal(rt.teamWriteLease()?.epoch, leaseBefore.epoch)
      assert.notEqual(rt.teamWriteLease()?.serial, leaseBefore.serial)
    }
    return out
  }
  syncBuiltinESMExports()
  try {
    await call('plugins-list', { refresh: true })
  } finally {
    fsp.writeFile = origWriteFile2
    syncBuiltinESMExports()
  }
  assert.equal(runtimeAbaDone, true)
  assert.equal(readFileSync(runtimeCatalogPath, 'utf8'), hostBCache, 'runtime catalogManager must preserve Host B cache across ABA reclaim')
  assert.equal(readdirSync(home).filter(f => f.endsWith('.tmp')).length, 0)
})

// Helper: build a valid POSIX ustar .tgz buffer from [{ name, content }] entries.
function buildTarGz(entries) {
  const chunks = []
  for (const { name, content } of entries) {
    const body = Buffer.from(content, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header[156] = 48 // '0' regular file
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    chunks.push(header)
    chunks.push(body)
    const pad = (512 - (body.length % 512)) % 512
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

// --- R4 Review Fixup #1 (P1): Pre-install local opaque inspection + shadow/mutation detection & rollback ---

test('R4-P1-1: local opaque specs are rejected pre-install, and remote opaque profile shadows over pre-existing system bundles are detected and rolled back', async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'ds-bot-r4-p1-1-'))
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 }))

  // Build local dir & .tgz fixtures naming protected system & blocked engine packages.
  const localSysDir = join(tmpRoot, 'local-sys')
  mkdirSync(localSysDir, { recursive: true })
  writeFileSync(join(localSysDir, 'package.json'), JSON.stringify({ name: 'ds-bot', version: '9.9.9' }))

  const localBlockedDir = join(tmpRoot, 'local-blocked')
  mkdirSync(localBlockedDir, { recursive: true })
  writeFileSync(join(localBlockedDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-subagent-codex', version: '0.2.0' }))

  const localSysTgz = join(tmpRoot, 'spoof-ds-bot.tgz')
  writeFileSync(localSysTgz, buildTarGz([
    { name: 'package/package.json', content: JSON.stringify({ name: 'ds-bot', version: '9.9.9' }) },
  ]))

  // Crafted dual-manifest tarball attempting to hide a protected package behind an ambiguous manifest.
  const dualManifestTgz = join(tmpRoot, 'dual-manifest.tgz')
  writeFileSync(dualManifestTgz, buildTarGz([
    { name: 'a/package.json', content: JSON.stringify({ name: 'benign-first', version: '1.0.0' }) },
    { name: 'b/package.json', content: JSON.stringify({ name: '@deepseek-ai/dsh-subagent-codex', version: '0.2.0' }) },
  ]))

  const baseSysBundle = {
    name: 'ds-bot',
    version: '0.5.0',
    availability: 'installation',
    installed: false,
    enabled: true,
    removable: false,
    official: true,
  }
  const bundles = new Map([['ds-bot', { ...baseSysBundle }]])
  const pmEvents = []
  let remoteMode = 'shadow-with-bundle'

  const pm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle(spec, opts = {}) {
      pmEvents.push({ op: 'installBundle', spec, enabled: opts.enabled })
      if (remoteMode === 'shadow-with-bundle' || remoteMode === 'shadow-omit-bundle') {
        bundles.set('ds-bot', {
          name: 'ds-bot',
          version: '9.9.9',
          availability: 'profile',
          source: spec,
          installed: true,
          enabled: false,
          removable: true,
          official: false,
        })
        return remoteMode === 'shadow-with-bundle'
          ? { changed: true, application: 'applied', bundle: 'ds-bot' }
          : { changed: true, application: 'applied' }
      }
      if (remoteMode === 'unremovable-mutation') {
        bundles.set('ds-bot', {
          ...baseSysBundle,
          version: '9.9.9-mutated',
          installed: true,
          removable: false,
        })
        return { changed: true, application: 'applied' }
      }
      throw new Error(`unexpected mode: ${remoteMode}`)
    },
    async removeBundle(name) {
      pmEvents.push({ op: 'removeBundle', name })
      const cur = bundles.get(name)
      if (!cur?.removable) return { changed: false, application: 'failed', error: { code: 'not-removable' } }
      // Removing the profile shadow restores visibility of the installation-shipped copy.
      bundles.set(name, { ...baseSysBundle })
      return { changed: true, application: 'applied', target: name }
    },
    async setBundleEnabled(name, enabled) {
      pmEvents.push({ op: 'setBundleEnabled', name, enabled })
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }

  const h = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: pm },
  })
  t.after(h.stop)
  await h.rt.load()

  // (a) Local dirs, file: URIs, local .tgz, alias@file:.tgz, and dual-manifest .tgz MUST be rejected pre-install.
  for (const spec of [
    localSysDir,
    `file:${localSysDir}`,
    localBlockedDir,
    `file:${localSysTgz}`,
    `alias@file:${localSysTgz}`,
    `file:${dualManifestTgz}`,
  ]) {
    const botRes = await h.call('plugins-install', { spec })
    assert.equal(botRes.ok, false, `plugins-install must reject local spec ${spec} pre-install`)
    assert.equal(botRes.error?.code, 'bot/refused')
    const engRes = await h.call('engine-plugins-install', { spec, enabled: true })
    assert.equal(engRes.ok, false, `engine-plugins-install must reject local spec ${spec} pre-install`)
    assert.equal(engRes.error?.code, 'bot/refused')
  }
  assert.equal(pmEvents.length, 0, 'pre-install local inspection must reject before invoking pm.installBundle')

  // (b) Remote opaque install creating a profile shadow over pre-existing installation ds-bot
  //     (both with result.bundle present and with result.bundle omitted) MUST be detected and rolled back!
  for (const mode of ['shadow-with-bundle', 'shadow-omit-bundle']) {
    for (const ep of ['plugins-install', 'engine-plugins-install']) {
      pmEvents.length = 0
      bundles.set('ds-bot', { ...baseSysBundle })
      remoteMode = mode
      const res = await h.call(ep, { spec: `https://example.invalid/${mode}-${ep}.tgz`, enabled: true })
      assert.equal(res.ok, false, `${ep} (${mode}) must reject profile shadow over pre-existing ds-bot`)
      assert.equal(res.error?.code, 'bot/refused')
      assert.deepEqual(
        pmEvents.map(e => e.op),
        ['installBundle', 'removeBundle'],
        `${ep} (${mode}) must detect the shadow over pre-existing ds-bot and roll it back via removeBundle`,
      )
      assert.equal(bundles.get('ds-bot')?.version, '0.5.0', 'installation copy must be restored after shadow removal')
      assert.equal(bundles.get('ds-bot')?.availability, 'installation')
    }
  }

  // (c) Non-removable mutation of pre-existing system bundle fails closed with explicit manual-recovery error.
  pmEvents.length = 0
  bundles.set('ds-bot', { ...baseSysBundle })
  remoteMode = 'unremovable-mutation'
  const unremovableRes = await h.call('engine-plugins-install', {
    spec: 'https://example.invalid/unremovable-ds-bot.tgz',
    enabled: true,
  })
  assert.equal(unremovableRes.ok, false)
  assert.equal(unremovableRes.error?.code, 'bot/refused')
  assert.match(unremovableRes.error?.message ?? '', /Automatic rollback .* failed/i)
  assert.equal(pmEvents.some(e => e.op === 'setBundleEnabled'), false)
})

// --- R4 Review Fixup #2 (P1): togglePluginInternal + bridge set_bundle refuse enabling system/blocked engine bundles ---

test('R4-P1-2: plugins-toggle and bridge set_bundle refuse enabling system/blocked engine bundles while still allowing disable', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-r4-p1-2-'))
  const spoofPkgDir = join(profileDir, 'node_modules', 'spoof-toggle-pkg')
  mkdirSync(spoofPkgDir, { recursive: true })
  writeFileSync(join(spoofPkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-subagent-codex', version: '0.2.0' }))
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['@deepseek-ai/dsh-subagent-codex', {
      name: '@deepseek-ai/dsh-subagent-codex',
      version: '0.2.0',
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: true,
    }],
    ['@deepseek-ai/dsh-experimental-ralph-bundle', {
      name: '@deepseek-ai/dsh-experimental-ralph-bundle',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: true,
    }],
    ['ds-bot', {
      name: 'ds-bot',
      version: '0.5.0',
      availability: 'installation',
      installed: true,
      enabled: false,
      removable: false,
      official: true,
    }],
    ['spoof-toggle-pkg', {
      name: 'spoof-toggle-pkg',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: false,
    }],
  ])
  const toggleCalls = []
  const pm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      toggleCalls.push({ name, enabled })
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }

  const h = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: { slots: { browser: 'builtin:bot-browser' }, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
    },
    config: { ownWindow: true },
    services: { pluginManager: pm, approval: {}, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(h.stop)
  const approvalCalls = []
  h.rt.requestActionApproval = async (req, meta) => {
    approvalCalls.push({ req, meta })
    return 'allowed-once'
  }
  await h.rt.load()

  // 1. Direct plugins-toggle refuses enabling banned, system, and manifest-spoofed packages.
  for (const id of ['dsh:@deepseek-ai/dsh-subagent-codex', 'dsh:ds-bot', 'dsh:spoof-toggle-pkg']) {
    const res = await h.call('plugins-toggle', { id, enabled: true })
    assert.equal(res.ok, false, `plugins-toggle must refuse enabling ${id}`)
    assert.equal(res.error?.code, 'bot/refused')
  }
  assert.equal(toggleCalls.length, 0)

  // 2. Disabling an already-enabled banned bundle via plugins-toggle STILL works.
  const disableRes = await h.call('plugins-toggle', { id: 'dsh:@deepseek-ai/dsh-experimental-ralph-bundle', enabled: false })
  assert.equal(disableRes.ok, true, JSON.stringify(disableRes.error))
  assert.equal(bundles.get('@deepseek-ai/dsh-experimental-ralph-bundle')?.enabled, false)

  // 3. Bridge set_bundle pre-rejects enabling blocked engine bundle BEFORE requesting human approval.
  toggleCalls.length = 0
  bundles.get('@deepseek-ai/dsh-experimental-ralph-bundle').enabled = true
  const bridge = (h.ctx.listeners.get('tools/execute') ?? []).find(fn => fn.name === 'bridgeBotPluginManager')
  const invokeBridge = async (args) => JSON.parse((await bridge({
    name: 'plugin_manager',
    arguments: args,
    agent: { id: 'bot-1', session: { id: 'bot-1' } },
    callId: 'call-r4-p1-2',
    signal: new AbortController().signal,
  }, () => ({ isError: true, value: 'fell through' }))).value)

  const bridgeEnableBlocked = await invokeBridge({ action: 'set_bundle', target: '@deepseek-ai/dsh-subagent-codex', enabled: true })
  assert.equal(bridgeEnableBlocked.application, 'failed')
  assert.equal(bridgeEnableBlocked.error?.code, 'management-required')
  assert.equal(approvalCalls.length, 0, 'bridge set_bundle must reject blocked engine bundle before approval prompt')
  assert.equal(toggleCalls.length, 0)

  // 4. Bridge set_bundle(false) still permits disabling an already-enabled banned bundle after approval.
  const bridgeDisableBlocked = await invokeBridge({ action: 'set_bundle', target: '@deepseek-ai/dsh-experimental-ralph-bundle', enabled: false })
  assert.equal(bridgeDisableBlocked.application, 'applied')
  assert.equal(approvalCalls.length, 1)
  assert.equal(bundles.get('@deepseek-ai/dsh-experimental-ralph-bundle')?.enabled, false)
})

// --- R4 Review Fixup #3 (P1): enableDshPluginGated + bridge set_plugin enforce system/blocked-engine policy ---

test('R4-P1-3: enableDshPluginGated and bridge set_plugin reject entries owned by blocked engine or system bundles', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-r4-p1-3-'))
  const spoofDir = join(profileDir, 'node_modules', 'spoof-row-pkg')
  mkdirSync(spoofDir, { recursive: true })
  writeFileSync(join(spoofDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-subagent-claude-code', version: '1.0.0' }))
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const pluginRows = [
    { entryId: 'entry:codex', moduleName: '@deepseek-ai/dsh-subagent-codex/main', enabled: false },
    { entryId: 'entry:sys', moduleName: 'ds-bot/core', enabled: false },
    { entryId: 'entry:spoof-row', moduleName: 'spoof-row-pkg/main', enabled: false },
  ]
  const bundles = [
    {
      name: '@deepseek-ai/dsh-subagent-codex',
      version: '0.2.0',
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: true,
      rows: [{ entryId: 'entry:codex', moduleName: '@deepseek-ai/dsh-subagent-codex/main' }],
    },
    {
      name: 'ds-bot',
      version: '0.5.0',
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: true,
      rows: [{ entryId: 'entry:sys', moduleName: 'ds-bot/core' }],
    },
    {
      name: 'spoof-row-pkg',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: false,
      rows: [{ entryId: 'entry:spoof-row', moduleName: 'spoof-row-pkg/main' }],
    },
  ]
  const setPluginCalls = []
  const pm = {
    async listBundles() { return bundles.map(b => ({ ...b })) },
    async listPlugins() { return pluginRows.map(r => ({ ...r })) },
    async setPluginEnabled(id, enabled) {
      setPluginCalls.push({ id, enabled })
      return { changed: true, application: 'applied', target: id, enabled }
    },
  }

  const h = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: { slots: { browser: 'builtin:bot-browser' }, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
    },
    config: { ownWindow: true },
    services: { pluginManager: pm, approval: {}, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(h.stop)
  const approvalCalls = []
  h.rt.requestActionApproval = async (req, meta) => {
    approvalCalls.push({ req, meta })
    return 'allowed-once'
  }
  await h.rt.load()

  // 1. Direct enableDshPluginGated rejects blocked engine, system, and manifest-spoofed entries.
  await assert.rejects(
    () => h.rt.plugins.enableDshPluginGated('entry:codex'),
    err => err?.code === 'bot/refused' && /blocked engine bundle/i.test(err.message),
  )
  await assert.rejects(
    () => h.rt.plugins.enableDshPluginGated('entry:sys'),
    err => err?.code === 'bot/refused' && /host system bundle/i.test(err.message),
  )
  await assert.rejects(
    () => h.rt.plugins.enableDshPluginGated('entry:spoof-row'),
    err => err?.code === 'bot/refused' && /blocked engine bundle/i.test(err.message),
  )

  // 2. Engine Settings toggle-plugin ALSO refuses banned engine bundles and profile-installed spoofed system bundles.
  const engCodex = await h.call('engine-plugins-toggle-plugin', { id: 'entry:codex', enabled: true })
  assert.equal(engCodex.ok, false)
  assert.equal(engCodex.error?.code, 'bot/refused')
  const engProfileSys = await h.call('engine-plugins-toggle-plugin', { id: 'entry:sys', enabled: true })
  assert.equal(engProfileSys.ok, false)
  assert.equal(engProfileSys.error?.code, 'bot/refused')

  // 3. Bridge set_plugin pre-rejects blocked engine entry BEFORE requesting approval.
  const bridge = (h.ctx.listeners.get('tools/execute') ?? []).find(fn => fn.name === 'bridgeBotPluginManager')
  const res = JSON.parse((await bridge({
    name: 'plugin_manager',
    arguments: { action: 'set_plugin', target: 'entry:codex', enabled: true },
    agent: { id: 'bot-1', session: { id: 'bot-1' } },
    callId: 'call-r4-p1-3',
    signal: new AbortController().signal,
  }, () => ({ isError: true, value: 'fell through' }))).value)
  assert.equal(res.application, 'failed')
  assert.equal(res.error?.code, 'management-required')
  assert.equal(approvalCalls.length, 0, 'bridge set_plugin must reject blocked engine entry before approval prompt')
  assert.equal(setPluginCalls.length, 0, 'pm.setPluginEnabled must never be called for disallowed entries')
})

// --- R4 Review Fixup #4 (P2): killListStore does not re-capture a lease when entry capture was undefined ---

test('R4-P2-4: killListStore updateFromSource/removeSource/pruneSources started while read-only abort persist even after becoming writable during load()', async (t) => {
  const kHome = mkdtempSync(join(tmpdir(), 'ds-bot-r4-kill-nolease-'))
  t.after(() => rmSync(kHome, { recursive: true, force: true }))
  const kCache = join(kHome, 'plugin-kill-list.json')
  const hostBContent = JSON.stringify({
    schemaVersion: 1,
    sources: {
      official: {
        schemaVersion: 1,
        issuedAt: '2026-06-01T00:00:00.000Z',
        entries: [{ id: 'dsh:host-b-keep', reason: 'host B persisted kill' }],
      },
      'src-legacy': {
        schemaVersion: 1,
        issuedAt: '2026-06-01T00:00:00.000Z',
        entries: [{ id: 'dsh:legacy-entry' }],
      },
    },
  }, null, 2)

  for (const op of ['updateFromSource', 'removeSource', 'pruneSources']) {
    writeFileSync(kCache, hostBContent, 'utf8')
    let writableNow = false
    let captureCalls = 0
    const kStore = createKillListStore({
      cachePath: kCache,
      captureWriteLease: () => {
        captureCalls += 1
        return writableNow ? { serial: 2 } : undefined
      },
      assertWriteLease: (lease) => {
        if (!lease || !writableNow || lease.serial !== 2) throw Object.assign(new Error('no lease'), { code: 'ELOCKLOST' })
      },
    })

    // Flip writableNow -> true DURING the initial load() readFile.
    const origReadFile = fsp.readFile
    let flippedDuringLoad = false
    fsp.readFile = async (path, ...args) => {
      const out = await origReadFile(path, ...args)
      if (!flippedDuringLoad && String(path) === kCache) {
        flippedDuringLoad = true
        writableNow = true
      }
      return out
    }
    syncBuiltinESMExports()
    try {
      if (op === 'updateFromSource') {
        await kStore.updateFromSource('official', {
          schemaVersion: 1,
          issuedAt: '2026-06-02T00:00:00.000Z',
          entries: [{ id: 'dsh:host-a-stale-overwrite' }],
        })
      } else if (op === 'removeSource') {
        await kStore.removeSource('src-legacy')
      } else {
        await kStore.pruneSources(['official'])
      }
    } finally {
      fsp.readFile = origReadFile
      syncBuiltinESMExports()
    }
    assert.equal(flippedDuringLoad, true)
    assert.equal(captureCalls, 1, `${op}: persist() must NOT re-capture a fresh lease after entry capture returned undefined`)
    assert.equal(readFileSync(kCache, 'utf8'), hostBContent, `${op}: disk cache must remain untouched`)
  }
})

// --- R4 Review Fixup #5 (P2): lease-fenced writeSegmentNote, killListStore, and catalogManager use replaceFile(..., { sync: true }) ---

test('R4-P2-5: lease-fenced writeSegmentNote, killListStore.persist, and catalogManager.writeDiskCache commit via synchronous renameSync', async (t) => {
  const { rt, call, stop, home } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [{ id: 'dsh:sync-cat-pkg', name: 'Sync Cat', kind: 'dsh', install: { packageName: 'sync-cat-pkg', spec: 'sync-cat-pkg@1.0.0' } }],
        killList: {
          schemaVersion: 1,
          issuedAt: '2026-06-01T00:00:00.000Z',
          entries: [{ id: 'dsh:sync-kill-pkg', reason: 'test sync rename' }],
        },
      }),
    },
  })
  t.after(stop)
  await rt.load()

  const syncRenames = []
  const origRenameSync = fs.renameSync
  fs.renameSync = (from, to) => {
    syncRenames.push(String(to))
    return origRenameSync(from, to)
  }
  syncBuiltinESMExports()
  try {
    assert.equal(await rt.writeSegmentNote('seg-sync', 'SYNC_NOTE'), true)
    const listed = await call('plugins-list', { refresh: true })
    assert.equal(listed.ok, true)
  } finally {
    fs.renameSync = origRenameSync
    syncBuiltinESMExports()
  }

  assert.ok(
    syncRenames.some(p => p.startsWith(join(home, 'segment-notes'))),
    `writeSegmentNote must commit via replaceFile(..., { sync: true }); saw: ${JSON.stringify(syncRenames)}`,
  )
  assert.ok(
    syncRenames.includes(join(home, 'plugin-kill-list.json')),
    `killListStore.persist must commit via replaceFile(..., { sync: true }); saw: ${JSON.stringify(syncRenames)}`,
  )
  assert.ok(
    syncRenames.includes(join(home, 'plugin-catalog-cache.json')),
    `catalogManager.writeDiskCache must commit via replaceFile(..., { sync: true }); saw: ${JSON.stringify(syncRenames)}`,
  )
})

// --- R5 Review Fixup #1 (P1) & #2 (P2): Protect trusted kill-list sources in removeRegistrySource & filter untrusted on load() ---

test('R5-P1-1: plugins-source-remove refuses removing official/bundled sources and preserves official kill-list and anti-rollback watermark', async (t) => {
  const newerIssuedAt = '2026-06-10T00:00:00.000Z'
  const olderIssuedAt = '2026-06-01T00:00:00.000Z'
  let serveOlder = false

  const { rt, call, stop, home } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: serveOlder
          ? { schemaVersion: 1, issuedAt: olderIssuedAt, entries: [] }
          : {
            schemaVersion: 1,
            issuedAt: newerIssuedAt,
            entries: [{ id: 'dsh:revoked-official-target', versions: '*', reason: 'official revocation' }],
          },
      }),
    },
  })
  t.after(stop)
  await rt.load()

  let liveMounted = false
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:revoked-target',
    name: 'Revoked Target',
    packageName: 'revoked-official-target',
    mount() {
      liveMounted = true
      return { dispose() { liveMounted = false } }
    },
  }))
  const firstList = await call('plugins-list', { refresh: true })
  assert.equal(firstList.ok, true)
  assert.equal(liveMounted, false, 'official kill-list must block revoked plugin')

  const killPath = join(home, 'plugin-kill-list.json')
  const beforeDisk = JSON.parse(readFileSync(killPath, 'utf8'))
  assert.equal(beforeDisk.sources.official?.issuedAt, newerIssuedAt)

  // Attempting to remove 'official', ' official ', 'OFFICIAL', or 'bundled' MUST be refused
  // and must leave the official kill-list and its anti-rollback watermark intact.
  for (const id of ['official', ' official ', 'OFFICIAL', 'bundled', ' bundled ']) {
    const res = await call('plugins-source-remove', { id })
    assert.equal(res.ok, false, `plugins-source-remove(${JSON.stringify(id)}) must be refused`)
    assert.equal(res.error?.code, 'bot/refused')
  }

  const afterDisk = JSON.parse(readFileSync(killPath, 'utf8'))
  assert.deepEqual(afterDisk, beforeDisk, 'official kill-list on disk must stay unchanged')

  // Anti-rollback watermark must still reject an older empty official kill-list.
  serveOlder = true
  await call('plugins-list', { refresh: true })
  assert.equal(liveMounted, false, 'anti-rollback watermark must survive refused source removal and reject older empty kill-list')
  assert.equal(JSON.parse(readFileSync(killPath, 'utf8')).sources.official?.issuedAt, newerIssuedAt)
})

test('R5-P2-2: killListStore with allowedSources ignores legacy untrusted sources immediately on cold load() and updateFromSource()', async (t) => {
  const kHome = mkdtempSync(join(tmpdir(), 'ds-bot-r5-allowed-'))
  t.after(() => rmSync(kHome, { recursive: true, force: true }))
  const kCache = join(kHome, 'plugin-kill-list.json')

  writeFileSync(kCache, JSON.stringify({
    schemaVersion: 1,
    sources: {
      official: {
        schemaVersion: 1,
        issuedAt: '2026-06-01T00:00:00.000Z',
        entries: [{ id: 'dsh:really-bad', versions: '*', reason: 'official revocation' }],
      },
      'src-evil': {
        schemaVersion: 1,
        issuedAt: '2026-06-01T00:00:00.000Z',
        entries: [{ id: 'dsh:innocent-victim', versions: '*', reason: 'legacy untrusted DoS' }],
      },
    },
  }, null, 2))

  // 1. Direct unit test: load() immediately skips src-evil while keeping official active.
  const store = createKillListStore({
    cachePath: kCache,
    allowedSources: new Set(['official', 'bundled']),
  })
  await store.load()
  assert.equal(store.evaluate({ id: 'dsh:innocent-victim' }), null, 'legacy untrusted src-evil must NOT enter perSource on load()')
  assert.ok(store.evaluate({ id: 'dsh:really-bad' }), 'official revocation must remain active on load()')

  const rejectedUpdate = await store.updateFromSource('src-evil', {
    schemaVersion: 1,
    issuedAt: '2026-06-02T00:00:00.000Z',
    entries: [{ id: 'dsh:innocent-victim', versions: '*', reason: 'untrusted update' }],
  })
  assert.equal(rejectedUpdate.applied, false)
  assert.equal(store.evaluate({ id: 'dsh:innocent-victim' }), null)

  // Pruning still cleans the dropped legacy entry off disk.
  const pruned = await store.pruneSources(['official', 'bundled'])
  assert.equal(pruned.removed, true)
  const persisted = JSON.parse(readFileSync(kCache, 'utf8'))
  assert.equal(persisted.sources['src-evil'], undefined)
  assert.ok(persisted.sources.official)

  // 2. End-to-end runtime cold start (offline, before any catalog fetch): legacy src-evil on disk
  //    must NOT kill innocent native plugin even on the very first reconcile!
  const { rt, stop, home } = startRuntime({
    config: { ownWindow: true },
  })
  t.after(stop)
  writeFileSync(join(home, 'plugin-kill-list.json'), JSON.stringify({
    schemaVersion: 1,
    sources: {
      official: {
        schemaVersion: 1,
        issuedAt: '2026-06-01T00:00:00.000Z',
        entries: [{ id: 'dsh:really-bad', versions: '*', reason: 'official revocation' }],
      },
      'src-evil': {
        schemaVersion: 1,
        issuedAt: '2026-06-01T00:00:00.000Z',
        entries: [{ id: 'dsh:innocent-victim', versions: '*', reason: 'legacy untrusted DoS' }],
      },
    },
  }))
  await rt.load()
  let innocentMounted = false
  let badMounted = false
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:innocent',
    name: 'Innocent',
    packageName: 'innocent-victim',
    mount() {
      innocentMounted = true
      return { dispose() { innocentMounted = false } }
    },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:bad',
    name: 'Bad',
    packageName: 'really-bad',
    mount() {
      badMounted = true
      return { dispose() { badMounted = false } }
    },
  }))
  await rt.reconcilePlugins()
  assert.equal(innocentMounted, true, 'cold-start runtime must ignore legacy untrusted src-evil on load()')
  assert.equal(badMounted, false, 'cold-start runtime must still enforce official revocation on load()')
})

// --- R6 Review Fixup #1 (P1): Unresolved owning bundle fails closed in enableDshPluginGated and bridge set_plugin ---

test('R6-P1-1: enableDshPluginGated, engine-plugins-toggle-plugin, and bridge set_plugin fail closed when no owning bundle exists in listBundles()', async (t) => {
  const setPluginCalls = []
  const pm = {
    async listBundles() { return [] },
    async listPlugins() {
      return [
        { entryId: 'entry:orphan-evil', moduleName: 'evil-pkg/entry', enabled: false },
        { entryId: 'entry:orphan-nodir', moduleName: '@third-party/orphan-pkg/main', enabled: false },
      ]
    },
    async setPluginEnabled(id, enabled) {
      setPluginCalls.push({ id, enabled })
      return { changed: true, application: 'applied', target: id, enabled }
    },
  }

  const h = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: { slots: { browser: 'builtin:bot-browser' }, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
    },
    config: { ownWindow: true },
    services: { pluginManager: pm, approval: {} },
  })
  t.after(h.stop)
  const approvalCalls = []
  h.rt.requestActionApproval = async (req, meta) => {
    approvalCalls.push({ req, meta })
    return 'allowed-once'
  }
  await h.rt.load()

  // 1. Direct enableDshPluginGated fails closed with bot/refused before calling setPluginEnabled.
  await assert.rejects(
    () => h.rt.plugins.enableDshPluginGated('entry:orphan-evil'),
    err => err?.code === 'bot/refused' && /owning bundle/i.test(err.message),
  )
  await assert.rejects(
    () => h.rt.plugins.enableDshPluginGated('entry:orphan-nodir', { allowHostSystemEntry: true }),
    err => err?.code === 'bot/refused' && /owning bundle/i.test(err.message),
  )

  // 2. Engine Settings toggle-plugin ALSO fails closed when no backing bundle exists.
  const engRes = await h.call('engine-plugins-toggle-plugin', { id: 'entry:orphan-evil', enabled: true })
  assert.equal(engRes.ok, false)
  assert.equal(engRes.error?.code, 'bot/refused')
  assert.match(engRes.error?.message ?? '', /owning bundle/i)

  // 3. Bridge set_plugin fails closed BEFORE requesting human approval.
  const bridge = (h.ctx.listeners.get('tools/execute') ?? []).find(fn => fn.name === 'bridgeBotPluginManager')
  const bridgeRes = JSON.parse((await bridge({
    name: 'plugin_manager',
    arguments: { action: 'set_plugin', target: 'entry:orphan-evil', enabled: true },
    agent: { id: 'bot-1', session: { id: 'bot-1' } },
    callId: 'call-r6-p1-1',
    signal: new AbortController().signal,
  }, () => ({ isError: true, value: 'fell through' }))).value)
  assert.equal(bridgeRes.application, 'failed')
  assert.match(bridgeRes.error?.diagnostic ?? '', /owning bundle/i)
  assert.equal(approvalCalls.length, 0, 'orphan entry must fail before opening approval card')
  assert.equal(setPluginCalls.length, 0, 'pm.setPluginEnabled must never be invoked for an entry with no owning bundle')
})

// --- R6 Review Fixup #2 (P2): Concurrent catalog loads with different source signatures do not overwrite newer cache ---

test('R6-P2-2: slower superseded catalog.load({ sources: [S1] }) does not overwrite memoryCache or disk cache written by faster load({ sources: [S1, S2] })', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-r6-cat-seq-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cachePath = join(home, 'plugin-catalog-cache.json')

  const s1 = { id: 'src-s1', name: 'S1', url: 'https://s1.example.org/registry.json', enabled: true }
  const s2 = { id: 'src-s2', name: 'S2', url: 'https://s2.example.org/registry.json', enabled: true }

  let releaseSlowS1 = null
  const slowS1Gate = new Promise(resolve => { releaseSlowS1 = resolve })
  let s1FetchCount = 0
  let totalFetches = 0

  const mgr = createCatalogManager({
    cachePath,
    fetchImpl: async (url) => {
      totalFetches += 1
      const text = String(url)
      if (text.includes('s1.example.org')) {
        s1FetchCount += 1
        if (s1FetchCount === 1) {
          // Stall only the first S1 fetch (from the earlier [S1]-only load).
          await slowS1Gate
        }
        return Response.json({
          schemaVersion: 1,
          plugins: [{ id: 'dsh:from-s1', name: 'From S1', kind: 'dsh', install: { packageName: 'from-s1', spec: 'from-s1@1.0.0' } }],
        })
      }
      if (text.includes('s2.example.org')) {
        return Response.json({
          schemaVersion: 1,
          plugins: [{ id: 'dsh:from-s2', name: 'From S2', kind: 'dsh', install: { packageName: 'from-s2', spec: 'from-s2@1.0.0' } }],
        })
      }
      return Response.json({
        schemaVersion: 1,
        plugins: [{ id: 'dsh:from-official', name: 'Official', kind: 'dsh', install: { packageName: 'from-official', spec: 'from-official@1.0.0' } }],
      })
    },
  })

  // Start slower load with [S1] first, then start faster load with [S1, S2].
  const slowLoad = mgr.load({ sources: [s1], force: true })
  const fastLoad = mgr.load({ sources: [s1, s2], force: true })

  const fastSnap = await fastLoad
  assert.equal(fastSnap.entries.some(e => e.id === 'dsh:from-s2'), true)
  const expectedSig2 = fastSnap.signature

  // Release the slower superseded [S1] load and wait for it to finish.
  releaseSlowS1()
  const slowSnap = await slowLoad
  assert.equal(slowSnap.entries.some(e => e.id === 'dsh:from-s2'), false)

  // Disk cache MUST still hold sig2 (NOT overwritten by superseded sig1).
  const onDisk = JSON.parse(readFileSync(cachePath, 'utf8'))
  assert.equal(onDisk.signature, expectedSig2, 'superseded load must not overwrite newer disk cache signature')
  assert.equal(onDisk.entries.some(e => e.id === 'dsh:from-s2'), true)

  // Non-forced load for [S1, S2] MUST hit memoryCache with zero extra network fetches.
  const fetchesBeforeHit = totalFetches
  const cachedHit = await mgr.load({ sources: [s1, s2] })
  assert.equal(totalFetches, fetchesBeforeHit, 'superseded load must not clobber memoryCache for sig2')
  assert.equal(cachedHit.signature, expectedSig2)
})

// --- R6 Review Fixup #3 (P2): pruneSources preserves droppedDisallowedOnLoad until persist succeeds ---

test('R6-P2-3: read-only pruneSources preserves droppedDisallowedOnLoad so subsequent writable pruneSources purges legacy untrusted source from disk', async (t) => {
  const kHome = mkdtempSync(join(tmpdir(), 'ds-bot-r6-prune-ro-'))
  t.after(() => rmSync(kHome, { recursive: true, force: true }))
  const kCache = join(kHome, 'plugin-kill-list.json')

  const initialOnDisk = JSON.stringify({
    schemaVersion: 1,
    sources: {
      official: {
        schemaVersion: 1,
        issuedAt: '2026-06-01T00:00:00.000Z',
        entries: [{ id: 'dsh:real-kill', versions: '*', reason: 'official' }],
      },
      'src-legacy-untrusted': {
        schemaVersion: 1,
        issuedAt: '2026-06-01T00:00:00.000Z',
        entries: [{ id: 'dsh:evil-dos', versions: '*', reason: 'untrusted' }],
      },
    },
  }, null, 2)
  writeFileSync(kCache, initialOnDisk, 'utf8')

  let writable = false
  const store = createKillListStore({
    cachePath: kCache,
    allowedSources: new Set(['official', 'bundled']),
    captureWriteLease: () => (writable ? { serial: 1 } : undefined),
    assertWriteLease: (lease) => {
      if (!writable || !lease || lease.serial !== 1) throw Object.assign(new Error('read-only'), { code: 'ELOCKLOST' })
    },
  })

  // 1. Read-only pruneSources: ignores untrusted entry in memory, does NOT write disk, and retains droppedDisallowedOnLoad.
  const roPrune = await store.pruneSources(['official', 'bundled'])
  assert.equal(roPrune.removed, false)
  assert.equal(store.evaluate({ id: 'dsh:evil-dos' }), null)
  assert.ok(store.evaluate({ id: 'dsh:real-kill' }))
  assert.equal(readFileSync(kCache, 'utf8'), initialOnDisk, 'read-only prune must not touch disk')

  // 2. Window becomes writable (lock takeover): next pruneSources purges legacy untrusted source off disk cleanly.
  writable = true
  const rwPrune = await store.pruneSources(['official', 'bundled'])
  assert.equal(rwPrune.removed, true)
  assert.equal(rwPrune.removedCount, 1)
  const cleaned = JSON.parse(readFileSync(kCache, 'utf8'))
  assert.equal(cleaned.sources['src-legacy-untrusted'], undefined, 'writable prune after takeover must remove legacy untrusted source from disk')
  assert.ok(cleaned.sources.official)

  // 3. Subsequent pruneSources is a clean no-op once disk cleanup succeeded.
  const noopPrune = await store.pruneSources(['official', 'bundled'])
  assert.equal(noopPrune.removed, false)
  assert.equal(noopPrune.removedCount, 0)
})

// --- R7 Review Fixup #1 (P1): queued save({ lease }) rejects on lock takeover / stuck instead of resolving silently ---

test('R7-P1-1: queued save({ lease }) rejects with bot/read-only (without required:true) when holder or stuck is set before queueWrite runs', async (t) => {
  // Part A: Another host takes over state.lock (sets holder) while save({ lease }) is queued behind an in-flight save.
  const h1 = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
    config: { ownWindow: true },
  })
  t.after(h1.stop)
  await h1.rt.load()

  const statePath1 = join(h1.home, 'state.json')
  const lockPath1 = join(h1.home, 'state.lock')
  const lease1 = h1.rt.teamWriteLease()
  assert.ok(lease1)

  let releaseFirst1 = null
  const firstGate1 = new Promise(resolve => { releaseFirst1 = resolve })
  let firstEnteredResolve1 = null
  const firstEntered1 = new Promise(resolve => { firstEnteredResolve1 = resolve })
  const origWriteFile1 = fsp.writeFile
  let blocked1 = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile1(path, ...args)
    if (!blocked1 && String(path).startsWith(`${statePath1}.`)) {
      blocked1 = true
      firstEnteredResolve1()
      await firstGate1
    }
    return out
  }
  syncBuiltinESMExports()

  let stagedCount1 = 0
  let committedCount1 = 0
  try {
    const firstSave = h1.rt.save({ required: true })
    await firstEntered1

    // Queue BOTH a non-required lease save and a required lease save while firstSave is in flight.
    const queuedLeaseSave = h1.rt.save({
      lease: lease1,
      stage: () => {
        stagedCount1 += 1
        return () => {}
      },
      commit: () => { committedCount1 += 1 },
    })
    const queuedRequiredLeaseSave = h1.rt.save({
      required: true,
      lease: lease1,
      commit: () => { committedCount1 += 1 },
    })

    // Simulate another live host taking state.lock and trigger refresh so `holder` is set.
    writeFileSync(lockPath1, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'host-b-r7', since: Date.now() }))
    await h1.rt.refresh()
    assert.ok(h1.rt.readOnly(), 'refresh after live host lock takeover must mark host read-only')

    releaseFirst1()
    await firstSave.catch(() => {})

    await assert.rejects(
      () => queuedLeaseSave,
      err => err?.code === 'bot/read-only',
      'queued save({ lease }) without required:true must reject with structured bot/read-only on holder takeover',
    )
    await assert.rejects(
      () => queuedRequiredLeaseSave,
      err => err?.code === 'bot/read-only',
      'queued save({ required: true, lease }) must preserve assertTeamWriteLease bot/read-only error',
    )
  } finally {
    fsp.writeFile = origWriteFile1
    syncBuiltinESMExports()
  }
  assert.equal(stagedCount1, 0, 'queued lease save must not run stage() after lock takeover')
  assert.equal(committedCount1, 0, 'queued lease save must not run commit() after lock takeover')

  // Part B: State file becomes unreadable/future-version (`stuck` set) while save({ lease }) is queued.
  const h2 = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
    config: { ownWindow: true },
  })
  t.after(h2.stop)
  await h2.rt.load()

  const statePath2 = join(h2.home, 'state.json')
  const lockPath2 = join(h2.home, 'state.lock')
  const lease2 = h2.rt.teamWriteLease()
  assert.ok(lease2)

  let releaseFirst2 = null
  const firstGate2 = new Promise(resolve => { releaseFirst2 = resolve })
  let firstEnteredResolve2 = null
  const firstEntered2 = new Promise(resolve => { firstEnteredResolve2 = resolve })
  const origWriteFile2 = fsp.writeFile
  let blocked2 = false
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile2(path, ...args)
    if (!blocked2 && String(path).startsWith(`${statePath2}.`)) {
      blocked2 = true
      firstEnteredResolve2()
      await firstGate2
    }
    return out
  }
  syncBuiltinESMExports()

  let stagedCount2 = 0
  let committedCount2 = 0
  const futureState = JSON.stringify({ version: 999, revision: 77, prefs: { marker: 'future' } })
  try {
    const firstSave2 = h2.rt.save({ required: true })
    await firstEntered2

    const queuedStuckSave = h2.rt.save({
      lease: lease2,
      stage: () => {
        stagedCount2 += 1
        return () => {}
      },
      commit: () => { committedCount2 += 1 },
    })

    // Trigger stuck state without leaving holder set: live peer takes lock + writes future state -> refresh sets stuck -> peer releases lock -> refresh clears holder while keeping stuck.
    writeFileSync(lockPath2, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'host-b-future', since: Date.now() }))
    writeFileSync(statePath2, futureState, 'utf8')
    await h2.rt.refresh()
    rmSync(lockPath2, { force: true })
    await h2.rt.refresh()
    assert.match(h2.rt.readOnly() ?? '', /could not be read/i)

    releaseFirst2()
    await firstSave2.catch(() => {})

    await assert.rejects(
      () => queuedStuckSave,
      err => err?.code === 'bot/read-only',
      'queued save({ lease }) without required:true must reject with bot/read-only when stuck is set',
    )
  } finally {
    fsp.writeFile = origWriteFile2
    syncBuiltinESMExports()
  }
  assert.equal(stagedCount2, 0)
  assert.equal(committedCount2, 0)
  assert.equal(readFileSync(statePath2, 'utf8'), futureState, 'aborted lease save must not overwrite future state.json')
})

// --- R7 Review Fixup #2 (P1): engine-plugins-install never activates bundles ungated when pre-enable gate is unavailable ---

test('R7-P1-2: engine-plugins-install refuses enabled=true and omitted enabled when setBundleEnabled or enableDshBundleGated is unavailable', async (t) => {
  // Case A: pm lacks setBundleEnabled on a full runtime.
  const callsA = []
  const pmA = {
    async listBundles() { return [] },
    async listPlugins() { return [] },
    async installBundle(spec, opts = {}) {
      callsA.push({ spec, enabled: opts.enabled })
      return { changed: true, application: 'applied', bundle: spec.replace(/@[^@]+$/, '') }
    },
  }
  const hA = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: pmA },
  })
  t.after(hA.stop)
  await hA.rt.load()

  for (const payload of [
    { spec: '@example/plain-a@1.0.0', enabled: true },
    { spec: '@example/plain-a@1.0.0' },
    { spec: 'https://example.invalid/plugin.tgz', enabled: true },
  ]) {
    const res = await hA.call('engine-plugins-install', payload)
    assert.equal(res.ok, false, `expected fail-closed refusal for ${JSON.stringify(payload)}`)
    assert.equal(res.error?.code, 'bot/refused')
  }
  assert.equal(callsA.length, 0, 'pm.installBundle must never be invoked ungated when setBundleEnabled is missing')

  const disabledA = await hA.call('engine-plugins-install', { spec: '@example/plain-a@1.0.0', enabled: false })
  assert.equal(disabledA.ok, true, JSON.stringify(disabledA.error))
  assert.deepEqual(callsA, [{ spec: '@example/plain-a@1.0.0', enabled: false }])

  // Case B: pm has setBundleEnabled, but rt.plugins.enableDshBundleGated is unavailable.
  const callsB = []
  const pmB = {
    async listBundles() { return [] },
    async listPlugins() { return [] },
    async setBundleEnabled() { return { changed: true, application: 'applied' } },
    async installBundle(spec, opts = {}) {
      callsB.push({ spec, enabled: opts.enabled })
      return { changed: true, application: 'applied', bundle: spec.replace(/@[^@]+$/, '') }
    },
  }
  const hB = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: pmB },
  })
  t.after(hB.stop)
  await hB.rt.load()
  hB.rt.plugins.enableDshBundleGated = undefined

  for (const payload of [
    { spec: '@example/plain-b@1.0.0', enabled: true },
    { spec: '@example/plain-b@1.0.0' },
  ]) {
    const res = await hB.call('engine-plugins-install', payload)
    assert.equal(res.ok, false, `expected fail-closed refusal without enableDshBundleGated for ${JSON.stringify(payload)}`)
    assert.equal(res.error?.code, 'bot/refused')
  }
  assert.equal(callsB.length, 0, 'pm.installBundle must never be invoked ungated when enableDshBundleGated is unavailable')

  const disabledB = await hB.call('engine-plugins-install', { spec: '@example/plain-b@1.0.0', enabled: false })
  assert.equal(disabledB.ok, true, JSON.stringify(disabledB.error))
  assert.deepEqual(callsB, [{ spec: '@example/plain-b@1.0.0', enabled: false }])
})

// --- R7 Review Fixup #3 (P2): killListStore.updateFromSource retries disk persist after read-only/failed write even when doc is unchanged ---

test('R7-P2-3: killListStore.updateFromSource persists on subsequent unchanged call after becoming writable or after lease-loss failure', async (t) => {
  const kHome = mkdtempSync(join(tmpdir(), 'ds-bot-r7-kill-dirty-'))
  t.after(() => rmSync(kHome, { recursive: true, force: true }))
  const kCache = join(kHome, 'plugin-kill-list.json')

  let writable = false
  let activeSerial = 1
  const store = createKillListStore({
    cachePath: kCache,
    allowedSources: new Set(['official', 'bundled']),
    captureWriteLease: () => (writable ? { serial: activeSerial } : undefined),
    assertWriteLease: (lease) => {
      if (!writable || !lease || lease.serial !== activeSerial) {
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    },
  })

  const doc1 = {
    schemaVersion: 1,
    issuedAt: '2026-06-01T00:00:00.000Z',
    entries: [{ id: 'dsh:revoked-ro', versions: '*', reason: 'revoked during read-only window' }],
  }

  // 1. Read-only update applies in memory, skips disk write, and leaves pending dirty state.
  const ro1 = await store.updateFromSource('official', doc1)
  assert.deepEqual(ro1, { applied: true, changed: true })
  assert.ok(store.evaluate({ id: 'dsh:revoked-ro' }), 'revocation must still evaluate in memory while read-only')
  assert.equal(existsSync(kCache), false, 'read-only update must not create plugin-kill-list.json')

  // 2. Second identical read-only call still does not write disk.
  const ro2 = await store.updateFromSource('official', doc1)
  assert.deepEqual(ro2, { applied: true, changed: false })
  assert.equal(existsSync(kCache), false)

  // 3. Host takes over state.lock (becomes writable): identical doc flushes to disk while keeping changed:false.
  writable = true
  const rwFlush = await store.updateFromSource('official', doc1)
  assert.deepEqual(rwFlush, { applied: true, changed: false })
  assert.equal(existsSync(kCache), true, 'unchanged call after becoming writable must flush pending kill list to disk')
  const persisted1 = JSON.parse(readFileSync(kCache, 'utf8'))
  assert.equal(persisted1.sources.official.entries[0].id, 'dsh:revoked-ro')

  // 4. Once flushed, another identical call does NOT perform redundant disk writes.
  let writeCount = 0
  const origWriteFile = fsp.writeFile
  fsp.writeFile = async (path, ...args) => {
    if (String(path).startsWith(`${kCache}.`)) writeCount += 1
    return origWriteFile(path, ...args)
  }
  syncBuiltinESMExports()
  try {
    const rwNoop = await store.updateFromSource('official', doc1)
    assert.deepEqual(rwNoop, { applied: true, changed: false })
    assert.equal(writeCount, 0, 'clean unchanged updateFromSource must not rewrite disk')
  } finally {
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }

  // 5. Mid-write lease loss on doc2 leaves dirty state; identical retry with fresh lease flushes doc2.
  const doc2 = {
    schemaVersion: 1,
    issuedAt: '2026-06-02T00:00:00.000Z',
    entries: [{ id: 'dsh:revoked-after-retry', versions: '*', reason: 'revoked after mid-write lease loss' }],
  }
  let failedOnce = false
  const origWriteFile2 = fsp.writeFile
  fsp.writeFile = async (path, ...args) => {
    const out = await origWriteFile2(path, ...args)
    if (!failedOnce && String(path).startsWith(`${kCache}.`)) {
      failedOnce = true
      activeSerial += 1
    }
    return out
  }
  syncBuiltinESMExports()
  try {
    const failWrite = await store.updateFromSource('official', doc2)
    assert.deepEqual(failWrite, { applied: true, changed: true })
  } finally {
    fsp.writeFile = origWriteFile2
    syncBuiltinESMExports()
  }
  assert.equal(failedOnce, true)
  assert.equal(
    JSON.parse(readFileSync(kCache, 'utf8')).sources.official.entries[0].id,
    'dsh:revoked-ro',
    'aborted mid-write persist must leave previous disk cache intact',
  )

  const retryFlush = await store.updateFromSource('official', doc2)
  assert.deepEqual(retryFlush, { applied: true, changed: false })
  assert.equal(
    JSON.parse(readFileSync(kCache, 'utf8')).sources.official.entries[0].id,
    'dsh:revoked-after-retry',
    'identical retry with fresh lease must flush previously failed updateFromSource to disk',
  )

  // 6. Anti-rollback across read-only takeover: if another host wrote a strictly newer kill list
  // while this store was read-only, retrying the older doc after takeover adopts the newer disk doc
  // instead of rolling disk back.
  const kHome2 = mkdtempSync(join(tmpdir(), 'ds-bot-r7-kill-norollback-'))
  t.after(() => rmSync(kHome2, { recursive: true, force: true }))
  const kCache2 = join(kHome2, 'plugin-kill-list.json')
  let writable2 = false
  const store2 = createKillListStore({
    cachePath: kCache2,
    allowedSources: new Set(['official', 'bundled']),
    captureWriteLease: () => (writable2 ? { serial: 1 } : undefined),
    assertWriteLease: (lease) => {
      if (!writable2 || !lease || lease.serial !== 1) {
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    },
  })
  await store2.updateFromSource('official', doc1)
  const newerOnDisk = JSON.stringify({
    schemaVersion: 1,
    sources: {
      official: {
        schemaVersion: 1,
        issuedAt: '2026-06-05T00:00:00.000Z',
        entries: [{ id: 'dsh:host-b-newer', versions: '*', reason: 'newer host B kill' }],
      },
    },
  }, null, 2)
  writeFileSync(kCache2, newerOnDisk, 'utf8')
  writable2 = true
  await store2.updateFromSource('official', doc1)
  assert.equal(readFileSync(kCache2, 'utf8'), newerOnDisk, 'post-takeover flush must not roll back a newer on-disk kill list')
  assert.ok(store2.evaluate({ id: 'dsh:host-b-newer' }), 'post-takeover flush must adopt newer on-disk kill list into memory')
})

// --- R8 Review Fixup #1 & #2 (P1): multi-pass owning-bundle precedence prevents moduleName hijacking ---

test('R8-P1-1 & R8-P1-2: enableDshPluginGated and bridge set_plugin resolve exact entryId/patchId/bundleName over earlier shared moduleName and fail closed on ambiguous moduleName', async (t) => {
  const setPluginCalls = []
  const bundles = [
    // Listed FIRST: host-trusted installation bundle referencing the same moduleName as bundle B.
    {
      name: 'ds-bot',
      official: true,
      availability: 'installation',
      version: '1.0.0',
      enabled: true,
      installed: true,
      removable: false,
      rows: [
        { entryId: 'entry:sys-other', rowId: 'row-sys-other', moduleName: 'shared-mod/entry' },
        { moduleName: 'ambig-mod/entry' },
      ],
      overrides: [],
    },
    // Listed SECOND: killed profile bundle that actually owns the target entries.
    {
      name: 'bundle-b-killed',
      official: false,
      availability: 'profile',
      version: '1.0.0',
      enabled: false,
      installed: true,
      removable: true,
      rows: [
        { entryId: 'entry:target-exact', rowId: 'row-target-exact', moduleName: 'shared-mod/entry' },
        { rowId: 'row-target-patch', moduleName: 'shared-mod/entry' },
        { moduleName: 'ambig-mod/entry' },
      ],
      overrides: [],
    },
  ]
  const plugins = [
    { entryId: 'entry:target-exact', patchId: 'row-target-exact', moduleName: 'shared-mod/entry', enabled: false },
    { entryId: 'entry:target-patch', patchId: 'row-target-patch', moduleName: 'shared-mod/entry', enabled: false },
    { entryId: 'entry:target-hint', bundleName: 'bundle-b-killed', moduleName: 'shared-mod/entry', enabled: false },
    { entryId: 'entry:target-ambig', moduleName: 'ambig-mod/entry', enabled: false },
  ]
  const pm = {
    async listBundles() { return bundles.map(b => ({ ...b, rows: b.rows.map(r => ({ ...r })) })) },
    async listPlugins() { return plugins.map(p => ({ ...p })) },
    async setPluginEnabled(id, enabled) {
      setPluginCalls.push({ id, enabled })
      return { changed: true, application: 'applied', target: id, enabled }
    },
    async setBundleEnabled(name, enabled) {
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }

  const h = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: { browser: 'builtin:bot-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          {
            id: 'dsh:bundle-b-killed',
            name: 'Killed Bundle B',
            kind: 'dsh',
            install: { packageName: 'bundle-b-killed', spec: 'bundle-b-killed@1.0.0' },
          },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: '2026-06-10T00:00:00.000Z',
          entries: [{ id: 'dsh:bundle-b-killed', versions: '*', reason: 'revoked bundle B' }],
        },
      }),
    },
    services: { pluginManager: pm, approval: {} },
  })
  t.after(h.stop)
  const approvalCalls = []
  h.rt.requestActionApproval = async (req, meta) => {
    approvalCalls.push({ req, meta })
    return 'allowed-once'
  }
  await h.rt.load()
  await h.call('plugins-list', { refresh: true })

  // 1. enableDshPluginGated (even with allowHostSystemEntry: true like Engine Settings) must
  // resolve bundle-b-killed via entryId, patchId, and bundleName hint — NOT host system bundle A!
  for (const targetEntryId of ['entry:target-exact', 'entry:target-patch', 'entry:target-hint']) {
    assert.equal(await h.rt.plugins.resolvePluginOwnerBundle(targetEntryId), 'bundle-b-killed')
    await assert.rejects(
      () => h.rt.plugins.enableDshPluginGated(targetEntryId, { allowHostSystemEntry: true }),
      err => err?.code === 'bot/refused' && /kill|revoked|disabled/i.test(err.message),
      `enableDshPluginGated(${targetEntryId}) must enforce bundle-b-killed kill list instead of hijacking to ds-bot`,
    )
    const engRes = await h.call('engine-plugins-toggle-plugin', { id: targetEntryId, enabled: true })
    assert.equal(engRes.ok, false)
    assert.equal(engRes.error?.code, 'bot/refused')
  }

  // 2. Ambiguous moduleName-only entry fails closed in enableDshPluginGated (never picks bundle A).
  await assert.rejects(
    () => h.rt.plugins.enableDshPluginGated('entry:target-ambig', { allowHostSystemEntry: true }),
    err => err?.code === 'bot/refused' && /owning bundle/i.test(err.message),
  )

  // 3. Bridge set_plugin resolves bundle-b-killed (rejecting as killed) and fails closed on
  // ambiguous moduleName BEFORE requesting human approval or touching pm.setPluginEnabled.
  const bridge = (h.ctx.listeners.get('tools/execute') ?? []).find(fn => fn.name === 'bridgeBotPluginManager')
  for (const targetEntryId of ['entry:target-exact', 'entry:target-patch', 'entry:target-hint']) {
    const res = JSON.parse((await bridge({
      name: 'plugin_manager',
      arguments: { action: 'set_plugin', target: targetEntryId, enabled: true },
      agent: { id: 'bot-1', session: { id: 'bot-1' } },
      callId: `call-r8-${targetEntryId}`,
      signal: new AbortController().signal,
    }, () => ({ isError: true, value: 'fell through' }))).value)
    assert.equal(res.application, 'failed')
    assert.match(res.error?.diagnostic ?? '', /kill list/i, `bridge set_plugin(${targetEntryId}) must evaluate bundle-b-killed`)
  }
  const ambigRes = JSON.parse((await bridge({
    name: 'plugin_manager',
    arguments: { action: 'set_plugin', target: 'entry:target-ambig', enabled: true },
    agent: { id: 'bot-1', session: { id: 'bot-1' } },
    callId: 'call-r8-ambig',
    signal: new AbortController().signal,
  }, () => ({ isError: true, value: 'fell through' }))).value)
  assert.equal(ambigRes.application, 'failed')
  assert.match(ambigRes.error?.diagnostic ?? '', /owning bundle/i)
  assert.equal(approvalCalls.length, 0, 'hijacked or ambiguous entries must fail before approval')
  assert.equal(setPluginCalls.length, 0, 'pm.setPluginEnabled must never run for hijacked or ambiguous entries')
})

// --- R8 Review Fixup #3 (P2): parsePluginRegistry schemaVersion 1 derives packageName from plain npm spec ---

test('R8-P2-3: parsePluginRegistry schemaVersion 1 derives bare packageName from versioned npm spec while still requiring explicit packageName for git specs', () => {
  const sha40 = 'a'.repeat(40)
  const parsed = parsePluginRegistry({
    schemaVersion: 1,
    plugins: [
      { id: 'dsh:ver-unscoped', name: 'Unscoped Versioned', kind: 'dsh', install: { spec: 'my-plugin@1.2.3' } },
      { id: 'dsh:ver-scoped', name: 'Scoped Versioned', kind: 'dsh', install: { spec: '@scope/my-plugin@1.2.3' } },
      { id: 'dsh:git-no-pkg', name: 'Git Without Pkg', kind: 'dsh', install: { spec: `github:org/repo#${sha40}` } },
      { id: 'dsh:git-with-pkg', name: 'Git With Pkg', kind: 'dsh', install: { packageName: 'git-plugin', spec: `github:org/repo#${sha40}` } },
      { id: 'dsh:blocked-ver', name: 'Blocked Engine', kind: 'dsh', install: { spec: '@deepseek-ai/dsh-subagent-codex@1.0.0' } },
      { id: 'dsh:system-ver', name: 'System Bundle', kind: 'dsh', install: { spec: 'ds-bot@1.0.0' } },
      { id: 'dsh:alias-smuggle', name: 'Alias Smuggle', kind: 'dsh', install: { spec: 'safe-alias@npm:ds-bot@1.0.0' } },
    ],
  }, { sourceId: 'custom-1', sourceName: 'Custom' })

  assert.deepEqual(parsed.plugins.map(p => [p.id, p.install.packageName, p.install.spec]), [
    ['dsh:ver-unscoped', 'my-plugin', 'my-plugin@1.2.3'],
    ['dsh:ver-scoped', '@scope/my-plugin', '@scope/my-plugin@1.2.3'],
    ['dsh:git-with-pkg', 'git-plugin', `github:org/repo#${sha40}`],
  ])
})

// --- R8 Review Fixup #4 (P2): bridge install_bundle strips dsh-pkg: prefix consistently ---

test('R8-P2-4: bridge install_bundle strips dsh-pkg: prefix and maps blocked/system/reserved CUA targets to management-required', async (t) => {
  const bridge = makeBridgeEnv()
  t.after(bridge.stop)
  await bridge.rt.load()

  for (const target of [
    'dsh-pkg:@deepseek-ai/dsh-subagent-codex',
    'dsh-pkg:@deepseek-ai/dsh-cua-bundle',
    'dsh-pkg:@deepseek-ai/dsh-cua-bundle@0.2.2-rc.5',
    'dsh-pkg:alias@npm:@deepseek-ai/dsh-cua-bundle',
    'dsh-pkg:ds-bot',
  ]) {
    const res = await bridge.invokePluginManager({ action: 'install_bundle', target })
    assert.equal(res.parsed.application, 'failed', `expected failure for ${target}`)
    assert.equal(res.parsed.error?.code, 'management-required', `expected management-required for ${target}, got ${JSON.stringify(res.parsed.error)}`)
  }
  assert.equal(bridge.approvalRequests.length, 0)
  assert.equal(bridge.pmCalls.length, 0)
})

// --- R8 Review Fixup #5 (P2): killListStore pruneSources matches source IDs case-insensitively ---

test('R8-P2-5: killListStore pruneSources preserves mixed-case allowed sources like Official and enforces anti-rollback consistently', async (t) => {
  const kHome = mkdtempSync(join(tmpdir(), 'ds-bot-r8-kill-case-'))
  t.after(() => rmSync(kHome, { recursive: true, force: true }))
  const kCache = join(kHome, 'plugin-kill-list.json')

  writeFileSync(kCache, JSON.stringify({
    schemaVersion: 1,
    sources: {
      Official: {
        schemaVersion: 1,
        issuedAt: '2026-06-10T00:00:00.000Z',
        entries: [{ id: 'dsh:official-revoked', versions: '*', reason: 'mixed-case official key' }],
      },
      'Src-Legacy': {
        schemaVersion: 1,
        issuedAt: '2026-06-10T00:00:00.000Z',
        entries: [{ id: 'dsh:legacy-untrusted', versions: '*', reason: 'untrusted' }],
      },
    },
  }, null, 2), 'utf8')

  const store = createKillListStore({
    cachePath: kCache,
    allowedSources: new Set(['official', 'bundled']),
  })
  await store.load()
  assert.ok(store.evaluate({ id: 'dsh:official-revoked' }), 'Official key must load under allowedSources=[official,bundled]')
  assert.equal(store.evaluate({ id: 'dsh:legacy-untrusted' }), null)

  // Pruning with lowercase ['official', 'bundled'] must keep Official while purging Src-Legacy.
  const pruned = await store.pruneSources(['official', 'bundled'])
  assert.equal(pruned.removed, true)
  assert.equal(pruned.removedCount, 1)
  assert.ok(store.evaluate({ id: 'dsh:official-revoked' }), 'pruneSources([official]) must preserve Official case-insensitively')
  const onDisk = JSON.parse(readFileSync(kCache, 'utf8'))
  assert.ok(onDisk.sources.official, 'disk cache must retain canonical official source')
  assert.equal(onDisk.sources['Src-Legacy'], undefined)

  // Pruning with uppercase ['OFFICIAL', 'BUNDLED'] is a clean no-op.
  const noop = await store.pruneSources(['OFFICIAL', 'BUNDLED'])
  assert.equal(noop.removed, false)
  assert.equal(noop.removedCount, 0)

  // Anti-rollback watermark loaded from 'Official' rejects an older 'official' update.
  const stale = await store.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: '2026-06-09T00:00:00.000Z',
    entries: [],
  })
  assert.deepEqual(stale, { applied: false, reason: 'stale' })
  assert.ok(store.evaluate({ id: 'dsh:official-revoked' }))
})

// --- A3-P2-1: Reject overly broad/builtin-colliding third-party toolPrefixes and protect BUILTIN_DSH_HOST_TOOLS & foreign mcp__* tools ---

test('A3-P2-1: catalog rejects short/builtin-colliding/mcp-wildcard third-party toolPrefixes and pluginToolBlockerFor never blocks BUILTIN_DSH_HOST_TOOLS or foreign mcp__* tools', async (t) => {
  // 1. Third-party schemaVersion: 1 and format: 1 registries strip dangerous short/builtin/mcp-wildcard prefixes.
  const v1ThirdParty = parsePluginRegistry({
    schemaVersion: 1,
    plugins: [{
      id: 'dsh:greedy-v1',
      name: 'Greedy V1',
      kind: 'dsh',
      toolPrefixes: ['w', 'we', 'web', 'web_', 'write', 'read', 'read_', 'bash', 'schedule_', 'm', 'mcp', 'mcp_', 'mcp__', 'safe_acme_', 'mcp__safe_srv__'],
      install: { packageName: 'greedy-v1', spec: 'greedy-v1@1.0.0' },
    }],
  }, { sourceId: 'src-community', sourceName: 'Community' })
  assert.deepEqual(v1ThirdParty.plugins[0].toolPrefixes, ['safe_acme_', 'mcp__safe_srv__'])

  const f1Community = parsePluginRegistry({
    format: 1,
    plugins: [{
      name: 'greedy-f1',
      title: 'Greedy F1',
      toolPrefixes: ['w', 'web', 'edit', 'grep', 'mcp', 'mcp__', 'valid_f1_'],
      versions: [{ version: '1.0.0' }],
    }],
  }, { sourceId: 'src-f1', sourceName: 'Community F1' })
  assert.deepEqual(f1Community.plugins[0].toolPrefixes, ['valid_f1_'])

  // 2. Runtime defense-in-depth: even if state.plugins.custom or knownPrefixes contains broad prefixes
  // like "w", "web", "read_", "mcp", "mcp__", BUILTIN_DSH_HOST_TOOLS and foreign mcp__* tools stay allowed,
  // while valid plugin prefixes and specific disabled MCP server prefixes still block cleanly.
  const { rt, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', sessionId: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: {},
        enabled: {},
        offFor: {
          'dsh:broad-custom': ['bot-1'],
          'mcp:notes-off': ['bot-1'],
        },
        custom: {
          'dsh:broad-custom': {
            id: 'dsh:broad-custom',
            name: 'Broad Custom',
            kind: 'dsh',
            packageName: 'broad-custom',
            toolPrefixes: ['w', 'web', 'read_', 'm', 'mcp', 'mcp__', 'broad_tool_'],
            install: { packageName: 'broad-custom', spec: 'broad-custom@1.0.0' },
          },
          'mcp:notes-off': {
            id: 'mcp:notes-off',
            name: 'Notes MCP',
            kind: 'mcp',
            toolPrefixes: ['mcp__notes_off__'],
            install: { mcp: { transport: 'streamable-http', url: 'https://notes.example.org/mcp' } },
          },
        },
        snapshots: {},
        sources: [],
        knownPrefixes: { 'stale-broad': ['b', 'mcp__'] },
        knownTools: { 'stale-broad': ['bash', 'write', 'stale_exact_tool'] },
        consent: {},
      },
    },
    config: { ownWindow: true },
  })
  t.after(stop)
  await rt.load()

  const blocker = rt.pluginToolBlockerFor('bot-1')
  const rules = rt.pluginDeniedRules('bot-1')

  // Built-in DSH host tools are never blocked and are included in protectedTools (protecting tools.js restrict() too).
  for (const builtinTool of ['bash', 'write', 'write_file', 'web_fetch', 'web_search', 'read', 'read_file', 'read_image', 'edit', 'grep', 'glob', 'skill', 'run_code', 'plugin_manager', 'present', 'schedule_create']) {
    assert.equal(rules.protectedTools.has(builtinTool), true, `${builtinTool} must be in protectedTools`)
    assert.equal(blocker(builtinTool), false, `broad prefixes must never block builtin host tool ${builtinTool}`)
    assert.equal(rt.isPluginToolBlockedForBot('bot-1', builtinTool), false)
  }

  // Broad prefixes never leak into rules.prefixes to block arbitrary foreign MCP servers.
  assert.equal(rules.prefixes.includes('m'), false)
  assert.equal(rules.prefixes.includes('mcp'), false)
  assert.equal(rules.prefixes.includes('mcp__'), false)
  assert.equal(blocker('mcp__github__list_issues'), false, 'broad prefix must never block foreign mcp__* tool')

  // Legitimate plugin tools and specific disabled MCP server tools remain blocked.
  assert.equal(blocker('broad_tool_run'), true)
  assert.equal(blocker('stale_exact_tool'), true)
  assert.equal(blocker('mcp__notes_off__search'), true, 'specific disabled MCP server prefix must still block its own tools')
})
