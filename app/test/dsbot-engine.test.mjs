import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as connectionPlugin from '@deepseek-ai/dsh-client-connection'
import * as tokenPlugin from '@deepseek-ai/dsh-host-authentication-token'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as enginePlugin from '../engine/index.js'
import { createUiPluginsResource, discoverUiPlugins, grantLocalUiPluginConsent, inspectPackageUiMeta } from '../engine/ui-plugins.js'
import { hashUiPluginTree, readUiPluginConsentStore, satisfiesSemverRange } from '../engine/ui-plugin-gate.js'

const { createUiResource, resolveDistDir, shouldUseNativeDirectoryPicker } = enginePlugin

describe('dsbot-engine UI static resource', () => {
  let root
  let distDir
  let secretFile

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'ds-bot-engine-ui-'))
    distDir = join(root, 'dist')
    mkdirSync(join(distDir, 'assets'), { recursive: true })
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>DS Bot</title><div id="root"></div>')
    writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("ok")')
    writeFileSync(join(distDir, 'assets', 'app.css'), 'body{margin:0}')
    secretFile = join(root, 'secret.txt')
    writeFileSync(secretFile, 'do-not-serve')
    try {
      symlinkSync(secretFile, join(distDir, 'assets', 'leak.js'))
    } catch { /* symlink unsupported on restricted Windows runners */ }
  })

  after(() => { rmSync(root, { recursive: true, force: true }) })

  test('gates index & HTML requests case-insensitively and blocks NTFS aliases / symlink escapes', async () => {
    let authCalls = 0
    const resource = createUiResource({
      distDir,
      authorizeIndex: (request) => {
        authCalls += 1
        const url = new URL(request.url)
        if (url.searchParams.get('token') === 'good') {
          return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': 'dsh=1; HttpOnly' } })
        }
        if (request.headers.get('cookie') === 'dsh=1') return undefined
        return new Response('unauthorized', { status: 401 })
      },
    })

    // Unauthenticated index -> 401.
    const unauth = await resource(new Request('http://127.0.0.1:4123/'))
    assert.equal(unauth.status, 401)
    assert.equal(authCalls, 1)

    // Launch token exchange -> 302 with cookie.
    const exchange = await resource(new Request('http://127.0.0.1:4123/?token=good'))
    assert.equal(exchange.status, 302)
    assert.equal(exchange.headers.get('location'), '/')
    assert.equal(exchange.headers.get('set-cookie'), 'dsh=1; HttpOnly')

    // Authenticated index -> 200 HTML, no-store, nosniff.
    const indexRes = await resource(new Request('http://127.0.0.1:4123/', { headers: { cookie: 'dsh=1' } }))
    assert.equal(indexRes.status, 200)
    assert.equal(indexRes.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(indexRes.headers.get('cache-control'), 'no-store')
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff')
    assert.match(await indexRes.text(), /DS Bot/)

    // Direct /index.html and case variants (/Index.html, /INDEX.HTML) MUST run authorizeIndex (never fall through).
    for (const path of ['/index.html', '/Index.html', '/INDEX.HTML', '/other.html']) {
      const res = await resource(new Request(`http://127.0.0.1:4123${path}`))
      assert.equal(res.status, 401, `${path} without auth must return 401`)
    }
    const authCase = await resource(new Request('http://127.0.0.1:4123/Index.html', { headers: { cookie: 'dsh=1' } }))
    assert.equal(authCase.status, 200)
    assert.equal(authCase.headers.get('cache-control'), 'no-store')

    // Windows NTFS filename aliases, Alternate Data Streams, backslashes, and leading double-slash are blocked.
    for (const bad of [
      '/index.html.',
      '/index.html%20',
      '/index.html::$DATA',
      '/%5cindex.html',
      '//index.html',
    ]) {
      const res = await resource(new Request(`http://127.0.0.1:4123${bad}`))
      assert.equal(res.status, 403, `${bad} must be rejected with 403`)
    }

    // Symlink escaping distDir is rejected via realpath containment.
    if (process.platform !== 'win32') {
      const symRes = await resource(new Request('http://127.0.0.1:4123/assets/leak.js'))
      assert.equal(symRes.status, 403, 'symlink pointing outside distDir must return 403')
    }

    // HEAD returns headers and an empty body.
    const headRes = await resource(new Request('http://127.0.0.1:4123/', { method: 'HEAD', headers: { cookie: 'dsh=1' } }))
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), '')
  })

  test('serves static assets with MIME types, weak ETags, RFC 9110 304 lists, and blocks traversal/bad methods', async () => {
    const resource = createUiResource({ distDir, authorizeIndex: () => undefined })

    const jsRes = await resource(new Request('http://127.0.0.1:4123/assets/app.js'))
    assert.equal(jsRes.status, 200)
    assert.equal(jsRes.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(jsRes.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(jsRes.headers.get('cache-control'), 'no-cache')
    const etag = jsRes.headers.get('etag')
    assert.match(etag, /^W\/"[^"]+"$/)
    assert.equal(await jsRes.text(), 'console.log("ok")')

    // Matching ETag (exact, comma-separated list, and `*`) returns 304 without body.
    for (const inm of [etag, `W/"other", ${etag}`, '*']) {
      const notMod = await resource(new Request('http://127.0.0.1:4123/assets/app.js', { headers: { 'if-none-match': inm } }))
      assert.equal(notMod.status, 304, `If-None-Match: ${inm} must return 304`)
      assert.equal(await notMod.text(), '')
    }

    // CSS MIME check.
    const cssRes = await resource(new Request('http://127.0.0.1:4123/assets/app.css'))
    assert.equal(cssRes.status, 200)
    assert.equal(cssRes.headers.get('content-type'), 'text/css; charset=utf-8')

    // Missing file -> 404; directory -> 404; trailing slash on non-root path -> 404.
    assert.equal((await resource(new Request('http://127.0.0.1:4123/assets/missing.js'))).status, 404)
    assert.equal((await resource(new Request('http://127.0.0.1:4123/assets'))).status, 404)
    assert.equal((await resource(new Request('http://127.0.0.1:4123/other.html/'))).status, 404)

    // Path traversal (encoded ..%2f surviving URL normalization) -> 403; malformed URI / null byte -> 400; POST -> 405.
    assert.equal((await resource(new Request('http://127.0.0.1:4123/assets/..%2f..%2fsecret.txt'))).status, 403)
    assert.equal((await resource(new Request('http://127.0.0.1:4123/%2e%2e/secret.txt'))).status, 404)
    assert.equal((await resource(new Request('http://127.0.0.1:4123/%E0%A4%A'))).status, 400)
    assert.equal((await resource(new Request('http://127.0.0.1:4123/assets/app.js%00.png'))).status, 400)
    const postRes = await resource(new Request('http://127.0.0.1:4123/', { method: 'POST' }))
    assert.equal(postRes.status, 405)
    assert.equal(postRes.headers.get('allow'), 'GET, HEAD')
  })

  test('resolveDistDir honors explicit config, DS_BOT_UI_DIR env, and node_modules/engine layouts', () => {
    assert.equal(resolveDistDir({ distDir: '/custom/ui' }, { env: {} }), resolve('/custom/ui'))
    assert.equal(resolveDistDir({}, { env: { DS_BOT_UI_DIR: '/env/ui' } }), resolve('/env/ui'))

    const nmModule = pathToFileURL(join(root, 'app', 'node_modules', 'dsbot-engine', 'index.js')).href
    const nmDist = join(root, 'app', 'ui', 'dist')
    assert.equal(
      resolveDistDir({}, { env: {}, moduleUrl: nmModule, exists: p => p === join(nmDist, 'index.html') }),
      nmDist,
    )

    const directModule = pathToFileURL(join(root, 'app', 'engine', 'index.js')).href
    assert.equal(
      resolveDistDir({}, { env: {}, moduleUrl: directModule, exists: p => p === join(nmDist, 'index.html') }),
      nmDist,
    )
  })

  test('shouldUseNativeDirectoryPicker picks native on macOS/Windows or Linux with chooser, browse otherwise', () => {
    assert.equal(shouldUseNativeDirectoryPicker({ platform: 'darwin', env: {} }), true)
    assert.equal(shouldUseNativeDirectoryPicker({ platform: 'win32', env: {} }), true)
    assert.equal(shouldUseNativeDirectoryPicker({ platform: 'linux', env: { PATH: '/usr/bin' }, executable: () => true }), false)
    assert.equal(shouldUseNativeDirectoryPicker({ platform: 'linux', env: { DISPLAY: ':0', PATH: '/usr/bin' }, executable: () => false }), false)
    assert.equal(shouldUseNativeDirectoryPicker({ platform: 'linux', env: { DISPLAY: ':0', PATH: '/usr/bin' }, executable: f => f.endsWith('zenity') }), true)
    assert.equal(shouldUseNativeDirectoryPicker({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' }, executable: f => f.endsWith('kdialog') }), true)
  })

  test('apply(ctx, config) integrates with real WebServer + HostConnectionService (cookie exchange, route precedence, host-only directoryPicker)', async () => {
    const ctx = new Context()
    const records = new Map()
    ctx.provide('credentials', {
      readRecord: async key => records.get(key),
      modifyRecord: async (key, fn) => {
        const next = await fn(records.get(key))
        if (next !== undefined) records.set(key, next)
        return records.get(key)
      },
    })
    const workspace = {
      id: 'workspace-1', path: '/work', title: 'Work', sessionIds: new Set(['session-1']),
      createdAt: '2026-12-10T12:00:00Z', updatedAt: '2026-12-12T12:00:00Z',
    }
    ctx.provide('workspaceRegistry', {
      list: () => [workspace],
      archivedSessionIds: new Set(['archived-1']),
    })
    const uiPluginsDir = join(root, 'live-ui-plugins')
    const botHome = join(root, 'live-bot-home')
    mkdirSync(join(uiPluginsDir, 'demo-skin'), { recursive: true })
    mkdirSync(botHome, { recursive: true })
    writeFileSync(join(uiPluginsDir, 'demo-skin', 'manifest.json'), JSON.stringify({
      id: 'demo-skin',
      name: 'Demo Skin',
      entry: './index.js',
    }))
    writeFileSync(join(uiPluginsDir, 'demo-skin', 'index.js'), 'export function apply() {}')
    try {
      const ws = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      const conn = ctx.plugin(connectionPlugin, { trustedHosts: [] })
      const eng = ctx.plugin(enginePlugin, { distDir, uiPluginsDir, botHome })
      await Promise.all([ws.await(), conn.await(), eng.await()])
      await ctx.plugin(tokenPlugin).await()
      // Wait one turn for child plugin (`NativeDirectoryPicker`/`BrowseDirectoryPicker`) mounted inside `eng`.
      await new Promise(resolve => setImmediate(resolve))

      // Host-only directoryPicker is registered without mounting any client UI rows.
      const cap = ctx.get('directoryPicker')?.capability()
      assert.ok(cap && (cap.kind === 'native' || cap.kind === 'browse'), 'host directoryPicker capability must be registered')

      // Exact route (/api/bot) outranks the UI fallback.
      const stopApi = ctx.connection.fetch.register({
        path: '/api/bot',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => new Response(JSON.stringify({ ok: true, value: { ping: 'pong' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      })
      try {
        const origin = ctx.webServer.getOrigin()
        const entries = []
        ctx.emit(ctx.webServer, 'webserver/entry-url', `${origin}/`, entries)
        const launchUrl = entries.find(entry => entry.label === 'dsh web')?.url
        assert.ok(launchUrl, 'token provider must contribute a launch URL')

        // 1. Unauthenticated /, /Index.html, trailing-slash HTML, and malformed percent-encoded paths all fail closed (401).
        assert.equal((await fetch(`${origin}/`)).status, 401)
        assert.equal((await fetch(`${origin}/Index.html`)).status, 401)
        assert.equal((await fetch(`${origin}/index.html/`)).status, 401)
        assert.equal((await fetch(`${origin}/%E0%A4%A`)).status, 401)

        // 2. Real launch token exchanges for HttpOnly cookie + 303 redirect to /.
        const exchange = await fetch(launchUrl, { redirect: 'manual' })
        assert.equal(exchange.status, 303)
        const setCookie = exchange.headers.get('set-cookie')
        assert.ok(setCookie, 'launch token exchange must set session cookie')
        const cookie = setCookie.split(';')[0]
        const workspaceUrl = `${origin}/api/ui-plugins/workspaces`
        assert.equal((await fetch(workspaceUrl)).status, 401)
        assert.equal((await fetch(workspaceUrl, { headers: { cookie, origin: 'https://evil.example' } })).status, 403)
        assert.equal((await fetch(`${workspaceUrl}?token=bad`, { headers: { cookie } })).status, 401)
        const guestWorkspaceRes = await ctx.webServer.readResource(
          new Request(workspaceUrl),
          { principal: { kind: 'guest' } },
        )
        assert.equal(guestWorkspaceRes.status, 403)
        const workspaceRes = await fetch(workspaceUrl, { headers: { cookie } })
        assert.equal(workspaceRes.status, 200)
        assert.equal(workspaceRes.headers.get('cache-control'), 'no-store')
        const { id, ...fields } = workspace
        assert.deepEqual(await workspaceRes.json(), {
          items: [{ workspaceId: id, ...fields, sessionIds: ['session-1'] }],
          archivedSessionIds: ['archived-1'],
          pinnedSessionIds: [],
        })

        // 3. Authenticated / serves index.html with no-store; /assets/app.js serves JS.
        const htmlRes = await fetch(`${origin}/`, { headers: { cookie } })
        assert.equal(htmlRes.status, 200)
        assert.equal(htmlRes.headers.get('cache-control'), 'no-store')
        assert.match(await htmlRes.text(), /DS Bot/)

        const assetRes = await fetch(`${origin}/assets/app.js`)
        assert.equal(assetRes.status, 200)
        assert.equal(await assetRes.text(), 'console.log("ok")')

        // 4. POST /api/bot reaches the registered route instead of the fallback's 405.
        const apiRes = await fetch(`${origin}/api/bot`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json', origin },
          body: JSON.stringify({ endpoint: 'ping', payload: {} }),
        })
        assert.equal(apiRes.status, 200)
        assert.deepEqual(await apiRes.json(), { ok: true, value: { ping: 'pong' } })

        // 5. /api/ui-plugins/* outranks connection's /api prefix, enforces Host/Origin/CSRF/owner fences, and serves local UI plugins.
        assert.equal((await fetch(`${origin}/api/ui-plugins/manifest`)).status, 401)
        assert.equal((await fetch(`${origin}/api/ui-plugins/manifest?token=bad`, { headers: { cookie } })).status, 401)
        assert.equal((await fetch(`${origin}/api/ui-plugins/manifest`, {
          headers: { cookie, 'sec-fetch-site': 'cross-site' },
        })).status, 403, 'cross-site Sec-Fetch-Site must be rejected by connection.admit')
        assert.equal((await fetch(`${origin}/api/ui-plugins/manifest`, {
          headers: { cookie, origin: 'https://evil.example' },
        })).status, 403, 'foreign Origin must be rejected by connection.admit')
        const badHostStatus = await new Promise((resolveStatus, rejectReq) => {
          const req = http.request({
            host: '127.0.0.1',
            port: ctx.webServer.port,
            path: '/api/ui-plugins/manifest',
            method: 'GET',
            headers: { host: 'evil.example', cookie },
          }, (res) => {
            res.resume()
            resolveStatus(res.statusCode)
          })
          req.on('error', rejectReq)
          req.end()
        })
        assert.equal(badHostStatus, 403, 'untrusted Host header must be rejected (DNS rebinding fence)')

        // Non-owner peer passed through WebServer.readResource must be denied with 403; owner peer succeeds.
        const nonOwnerRes = await ctx.webServer.readResource(
          new Request(`${origin}/api/ui-plugins/manifest`),
          { principal: { kind: 'guest' } },
        )
        assert.equal(nonOwnerRes.status, 403, 'non-owner peer must be denied')
        const ownerPeerRes = await ctx.webServer.readResource(
          new Request(`${origin}/api/ui-plugins/manifest`),
          { principal: { kind: 'owner' } },
        )
        assert.equal(ownerPeerRes.status, 200, 'owner peer must succeed')

        const manifestRes = await fetch(`${origin}/api/ui-plugins/manifest`, { headers: { cookie } })
        assert.equal(manifestRes.status, 200)
        const manifest = await manifestRes.json()
        assert.equal(manifest.plugins.length, 1)
        assert.equal(manifest.plugins[0].id, 'local:demo-skin')
        assert.equal(manifest.plugins[0].gateStatus, 'consent-required', 'drop-in ESM plugin must fail closed before approval')
        assert.equal(manifest.plugins[0].consentRequired, true)
        assert.equal(manifest.plugins[0].url, undefined)
        assert.equal(
          (await fetch(`${origin}/api/ui-plugins/files/local%3Ademo-skin/index.js`, { headers: { cookie } })).status,
          404,
          'unapproved drop-in ESM files must not be served',
        )

        // Unauthenticated / cross-site consent POST must be rejected.
        assert.equal((await fetch(`${origin}/api/ui-plugins/consent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'local:demo-skin' }),
        })).status, 401)
        assert.equal((await fetch(`${origin}/api/ui-plugins/consent`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
          body: JSON.stringify({ id: 'local:demo-skin' }),
        })).status, 403)

        // Authenticated owner approval records server-computed hash/fingerprint and unlocks the plugin.
        const approveRes = await fetch(`${origin}/api/ui-plugins/consent`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'local:demo-skin' }),
        })
        assert.equal(approveRes.status, 200)
        const approvedManifest = await (await fetch(`${origin}/api/ui-plugins/manifest`, { headers: { cookie } })).json()
        assert.equal(approvedManifest.plugins[0].gateStatus, 'granted')
        assert.equal(approvedManifest.plugins[0].url, '/api/ui-plugins/files/local%3Ademo-skin/index.js')
        const entryRes = await fetch(`${origin}${approvedManifest.plugins[0].url}`, { headers: { cookie } })
        assert.equal(entryRes.status, 200)
        assert.match(await entryRes.text(), /export function apply/)

        // Post-approval file tampering fails closed immediately on file serve and re-enters consent-required.
        writeFileSync(join(uiPluginsDir, 'demo-skin', 'index.js'), 'export function apply() { return "tampered" }')
        const tamperedFileRes = await fetch(`${origin}${approvedManifest.plugins[0].url}`, { headers: { cookie } })
        assert.equal(tamperedFileRes.status, 403, 'tampered local UI plugin must be refused on serve')
        const driftedManifest = await (await fetch(`${origin}/api/ui-plugins/manifest`, { headers: { cookie } })).json()
        assert.equal(driftedManifest.plugins[0].gateStatus, 'consent-required')
        assert.equal(driftedManifest.plugins[0].consentDrifted, true)
        assert.equal(driftedManifest.plugins[0].url, undefined)
      } finally {
        stopApi?.()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  test('discoverUiPlugins and /api/ui-plugins serve local themes, ESM plugins, and dsBot.ui bundles safely with auth and containment', async () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'ds-bot-ui-plugins-'))
    try {
      const uiDir = join(pluginRoot, 'ui-plugins')
      const botHome = join(pluginRoot, 'bot-home')
      const themeDir = join(uiDir, 'ocean-skin')
      const esmDir = join(uiDir, 'hello-widget')
      const badDir = join(uiDir, 'broken-plugin')
      const symManifestDir = join(uiDir, 'symlink-manifest')
      const symTreeDir = join(uiDir, 'symlink-tree')
      const bundleDir = join(pluginRoot, 'bundle-with-ui')
      const scopedBundleDir = join(pluginRoot, 'scoped-bundle-with-ui')
      const outsideFile = join(pluginRoot, 'outside.js')
      const outsideManifest = join(pluginRoot, 'outside-manifest.json')
      mkdirSync(botHome, { recursive: true })
      mkdirSync(themeDir, { recursive: true })
      mkdirSync(esmDir, { recursive: true })
      mkdirSync(badDir, { recursive: true })
      mkdirSync(join(bundleDir, 'ui'), { recursive: true })
      mkdirSync(join(scopedBundleDir, 'ui'), { recursive: true })
      writeFileSync(outsideFile, 'export const leak = true')
      writeFileSync(outsideManifest, JSON.stringify({ id: 'escaped', name: 'Escaped', entry: './index.js' }))
      let createdManifestSymlink = false
      let createdTreeSymlink = false
      if (process.platform !== 'win32') {
        mkdirSync(symManifestDir, { recursive: true })
        mkdirSync(symTreeDir, { recursive: true })
        try {
          symlinkSync(outsideManifest, join(symManifestDir, 'manifest.json'))
          createdManifestSymlink = true
        } catch { /* symlink unsupported */ }
        writeFileSync(join(symTreeDir, 'manifest.json'), JSON.stringify({ id: 'symlink-tree', entry: './index.js' }))
        writeFileSync(join(symTreeDir, 'index.js'), 'export function apply() {}')
        try {
          symlinkSync(outsideFile, join(symTreeDir, 'escape.js'))
          createdTreeSymlink = true
        } catch { /* symlink unsupported */ }
      }

      writeFileSync(join(themeDir, 'manifest.json'), JSON.stringify({
        id: 'ocean-skin',
        name: 'Ocean Skin',
        theme: {
          id: 'ocean',
          label: 'Ocean',
          light: { bg: '#f4f8fc', sidebar: '#e9f1f8', bubble: '#dfeaf5', card: '#ffffff', text: '#102030', user: '#1d4ed8', userText: '#ffffff', accent: '#2563eb' },
          dark: { bg: '#0c1420', sidebar: '#121d2e', bubble: '#192840', card: '#142033', text: '#e8f0fa', user: '#3b82f6', userText: '#ffffff', accent: '#60a5fa' },
          css: '.bt-bubble { letter-spacing: 0.01em; }',
        },
      }))
      writeFileSync(join(esmDir, 'manifest.json'), JSON.stringify({
        id: 'hello-widget',
        name: 'Hello Widget',
        entry: './index.js',
        pages: ['chat'],
      }))
      writeFileSync(join(esmDir, 'index.js'), 'export function apply(ctx) { return () => {} }')
      writeFileSync(join(esmDir, 'notes.txt'), 'not allowed mime')

      // Broken plugin manifest must surface an error record without aborting other plugins.
      writeFileSync(join(badDir, 'manifest.json'), JSON.stringify({ id: 'broken-plugin', entry: '../outside.js' }))

      // Enabled profile bundles with dsBot.ui (unscoped + scoped @scope/pkg)
      writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
        name: 'community-desktop-ext',
        dsBot: { ui: { entry: './ui/panel.js', name: 'Community Panel' } },
      }))
      writeFileSync(join(bundleDir, 'ui', 'panel.js'), 'export function apply() {}')
      writeFileSync(join(scopedBundleDir, 'package.json'), JSON.stringify({
        name: '@scope/desktop-skin',
        dsBot: { ui: { entry: './ui/index.js', name: 'Scoped Skin' } },
      }))
      writeFileSync(join(scopedBundleDir, 'ui', 'index.js'), 'export function apply() { return "scoped" }')

      assert.equal(inspectPackageUiMeta(bundleDir).hasDshClient, false)
      assert.equal(inspectPackageUiMeta(bundleDir).dsBotUi?.entry, './ui/panel.js')

      // Before explicit approval, drop-in ESM widget requires consent while pure theme and enabled bundles pass.
      const beforeConsent = await discoverUiPlugins({
        uiPluginsDir: uiDir,
        botHome,
        bundles: [
          { name: 'community-desktop-ext', enabled: true },
          { name: '@scope/desktop-skin', enabled: true },
          { name: 'disabled-desktop-ext', enabled: false },
        ],
        resolveBundleDir: (name) => {
          if (name === 'community-desktop-ext') return bundleDir
          if (name === '@scope/desktop-skin') return scopedBundleDir
          return null
        },
      })
      const unapprovedWidget = beforeConsent.plugins.find(p => p.id === 'local:hello-widget')
      assert.equal(unapprovedWidget?.gateStatus, 'consent-required')
      assert.equal(unapprovedWidget?.url, undefined)
      assert.equal(beforeConsent.roots.has('local:hello-widget'), false)
      if (createdTreeSymlink) {
        const symTreeRec = beforeConsent.plugins.find(p => p.id === 'local:symlink-tree')
        assert.equal(symTreeRec?.gateStatus, 'error')
        assert.match(symTreeRec?.error ?? '', /escapes/i)
        assert.equal(symTreeRec?.url, undefined)
        await assert.rejects(
          () => grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:symlink-tree' }),
          /escapes/i,
        )
      }

      // Grant consent for local:hello-widget, then re-discover.
      await grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:hello-widget' })

      const snapshot = await discoverUiPlugins({
        uiPluginsDir: uiDir,
        botHome,
        bundles: [
          { name: 'community-desktop-ext', enabled: true },
          { name: '@scope/desktop-skin', enabled: true },
          { name: 'disabled-desktop-ext', enabled: false },
        ],
        resolveBundleDir: (name) => {
          if (name === 'community-desktop-ext') return bundleDir
          if (name === '@scope/desktop-skin') return scopedBundleDir
          return null
        },
      })

      const expectedCount = 5 + (createdManifestSymlink ? 1 : 0) + (createdTreeSymlink ? 1 : 0)
      assert.equal(snapshot.plugins.length, expectedCount)
      const ocean = snapshot.plugins.find(p => p.id === 'local:ocean-skin')
      assert.equal(ocean?.kind, 'theme')
      assert.equal(ocean?.theme?.id, 'ocean')
      const widget = snapshot.plugins.find(p => p.id === 'local:hello-widget')
      assert.equal(widget?.kind, 'esm')
      assert.equal(widget?.gateStatus, 'granted')
      assert.equal(widget?.url, '/api/ui-plugins/files/local%3Ahello-widget/index.js')
      const broken = snapshot.plugins.find(p => p.id === 'local:broken-plugin')
      assert.ok(broken?.error)
      if (createdManifestSymlink) {
        const symManifestRec = snapshot.plugins.find(p => p.id === 'local:symlink-manifest')
        assert.ok(symManifestRec?.error, 'symlinked manifest.json pointing outside plugin folder must fail with error')
        assert.equal(symManifestRec?.url, undefined)
      }
      const bundleUi = snapshot.plugins.find(p => p.id === 'bundle:community-desktop-ext')
      assert.equal(bundleUi?.source, 'bundle')
      assert.equal(bundleUi?.url, '/api/ui-plugins/files/bundle%3Acommunity-desktop-ext/ui/panel.js')
      const scopedUi = snapshot.plugins.find(p => p.id === 'bundle:@scope/desktop-skin')
      assert.equal(scopedUi?.source, 'bundle')
      assert.equal(scopedUi?.url, '/api/ui-plugins/files/bundle%3A%40scope%2Fdesktop-skin/ui/index.js')

      const authGate = request => (request.headers.get('cookie') === 'dsh=1' ? undefined : new Response('unauthorized', { status: 401 }))
      const uiPluginsResource = createUiPluginsResource({
        getSnapshot: async () => snapshot,
        authorizeRequest: authGate,
      })
      const resource = createUiResource({ distDir, authorizeIndex: authGate, uiPluginsResource })

      // Unauthenticated, query-token, and non-owner peer requests to /api/ui-plugins/* must be rejected.
      assert.equal((await resource(new Request('http://127.0.0.1:4123/api/ui-plugins/manifest'))).status, 401)
      assert.equal((await resource(new Request('http://127.0.0.1:4123/api/ui-plugins/manifest?token=good', { headers: { cookie: 'dsh=1' } }))).status, 401)
      assert.equal((await uiPluginsResource(new Request('http://127.0.0.1:4123/api/ui-plugins/manifest'), { principal: { kind: 'guest' } })).status, 403)
      assert.equal((await uiPluginsResource(new Request('http://127.0.0.1:4123/api/ui-plugins/manifest'), { principal: { kind: 'owner' } })).status, 200)

      // Authenticated manifest returns discovered plugins with no-store.
      const manifestRes = await resource(new Request('http://127.0.0.1:4123/api/ui-plugins/manifest', { headers: { cookie: 'dsh=1' } }))
      assert.equal(manifestRes.status, 200)
      assert.equal(manifestRes.headers.get('cache-control'), 'no-store')
      assert.equal(manifestRes.headers.get('x-content-type-options'), 'nosniff')
      const manifestJson = await manifestRes.json()
      assert.equal(manifestJson.plugins.length, expectedCount)

      // Authenticated JS entry serves cleanly for both local and scoped @scope/pkg bundles.
      const jsRes = await resource(new Request(`http://127.0.0.1:4123${widget.url}`, { headers: { cookie: 'dsh=1' } }))
      assert.equal(jsRes.status, 200)
      assert.equal(jsRes.headers.get('content-type'), 'text/javascript; charset=utf-8')
      assert.match(await jsRes.text(), /export function apply/)

      const scopedRes = await resource(new Request(`http://127.0.0.1:4123${scopedUi.url}`, { headers: { cookie: 'dsh=1' } }))
      assert.equal(scopedRes.status, 200, 'scoped @scope/pkg bundle entry must serve 200 instead of 404')
      assert.match(await scopedRes.text(), /return "scoped"/)

      // Disallowed extensions, encoded separators (%2F/%5C), traversal, and symlink escapes are blocked.
      const txtRes = await resource(new Request('http://127.0.0.1:4123/api/ui-plugins/files/local%3Ahello-widget/notes.txt', { headers: { cookie: 'dsh=1' } }))
      assert.equal(txtRes.status, 403)
      const travRes = await resource(new Request('http://127.0.0.1:4123/api/ui-plugins/files/local%3Ahello-widget/..%2F..%2Foutside.js', { headers: { cookie: 'dsh=1' } }))
      assert.equal(travRes.status, 403)
      const encSlashRes = await resource(new Request('http://127.0.0.1:4123/api/ui-plugins/files/bundle%3A%40scope%2Fdesktop-skin/ui%2Findex.js', { headers: { cookie: 'dsh=1' } }))
      assert.equal(encSlashRes.status, 403, 'encoded %2F inside relative path segment must return 403')
      const encBackslashRes = await resource(new Request('http://127.0.0.1:4123/api/ui-plugins/files/local%3Ahello-widget/..%5Coutside.js', { headers: { cookie: 'dsh=1' } }))
      assert.equal(encBackslashRes.status, 403, 'encoded %5C inside relative path segment must return 403')
      if (process.platform !== 'win32') {
        // Injecting an escaping symlink after approval must fail closed on serve.
        symlinkSync(outsideFile, join(esmDir, 'escape.js'))
        const symRes = await resource(new Request('http://127.0.0.1:4123/api/ui-plugins/files/local%3Ahello-widget/escape.js', { headers: { cookie: 'dsh=1' } }))
        assert.equal(symRes.status, 403)
      }
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true })
    }
  })

  test('drop-in UI plugin gate enforces kill-list (by id and contentHash) and read-only consent refusal', async () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'ds-bot-ui-gate-'))
    try {
      const uiDir = join(pluginRoot, 'ui-plugins')
      const botHome = join(pluginRoot, 'bot-home')
      const byIdDir = join(uiDir, 'bad-by-id')
      const byHashDir = join(uiDir, 'bad-by-hash')
      const safeDir = join(uiDir, 'safe-widget')
      mkdirSync(botHome, { recursive: true })
      mkdirSync(byIdDir, { recursive: true })
      mkdirSync(byHashDir, { recursive: true })
      mkdirSync(safeDir, { recursive: true })

      writeFileSync(join(byIdDir, 'manifest.json'), JSON.stringify({ id: 'bad-by-id', entry: './index.js' }))
      writeFileSync(join(byIdDir, 'index.js'), 'export function apply() {}')
      writeFileSync(join(byHashDir, 'manifest.json'), JSON.stringify({ id: 'bad-by-hash', entry: './index.js' }))
      writeFileSync(join(byHashDir, 'index.js'), 'export function apply() { return "evil" }')
      writeFileSync(join(safeDir, 'manifest.json'), JSON.stringify({ id: 'safe-widget', entry: './index.js' }))
      writeFileSync(join(safeDir, 'index.js'), 'export function apply() { return "ok" }')

      const badHash = (await hashUiPluginTree(byHashDir)).hash
      writeFileSync(join(botHome, 'plugin-kill-list.json'), JSON.stringify({
        schemaVersion: 1,
        sources: {
          official: {
            schemaVersion: 1,
            issuedAt: new Date().toISOString(),
            entries: [
              { id: 'local:bad-by-id', versions: '*', reason: 'Malicious id' },
              { id: 'bad-by-hash', contentHashes: [badHash], reason: 'Compromised build' },
            ],
          },
        },
      }))

      // First approve safe-widget and verify read-only refusal blocks writes.
      await assert.rejects(
        () => grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:safe-widget', writable: false }),
        /read-only/i,
      )
      // Killed plugins cannot be approved.
      await assert.rejects(
        () => grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:bad-by-id' }),
        /Malicious id/,
      )
      await assert.rejects(
        () => grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:bad-by-hash' }),
        /Compromised build/,
      )

      await grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:safe-widget' })
      const snapshot = await discoverUiPlugins({ uiPluginsDir: uiDir, botHome })
      const recById = snapshot.plugins.find(p => p.id === 'local:bad-by-id')
      const recByHash = snapshot.plugins.find(p => p.id === 'local:bad-by-hash')
      const recSafe = snapshot.plugins.find(p => p.id === 'local:safe-widget')

      assert.equal(recById?.gateStatus, 'killed')
      assert.equal(recById?.killed, true)
      assert.equal(recById?.url, undefined)
      assert.match(recById?.error ?? '', /Malicious id/)

      assert.equal(recByHash?.gateStatus, 'killed')
      assert.equal(recByHash?.killed, true)
      assert.equal(recByHash?.url, undefined)
      assert.match(recByHash?.error ?? '', /Compromised build/)

      assert.equal(recSafe?.gateStatus, 'granted')
      assert.equal(recSafe?.url, '/api/ui-plugins/files/local%3Asafe-widget/index.js')
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true })
    }
  })

  test('discoverUiPlugins blocks incompatible unexempted and errored bundles while allowing compatible/exempted bundles', async () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'ds-bot-ui-incompat-'))
    try {
      const incompatDir = join(pluginRoot, 'incompat-ui-bundle')
      const platformDir = join(pluginRoot, 'wrong-platform-bundle')
      const missingDir = join(pluginRoot, 'missing-bundle')
      const exemptedDir = join(pluginRoot, 'exempted-ui-bundle')
      for (const [dir, name] of [
        [incompatDir, 'incompat-ui-bundle'],
        [platformDir, 'wrong-platform-bundle'],
        [missingDir, 'missing-bundle'],
        [exemptedDir, 'exempted-ui-bundle'],
      ]) {
        mkdirSync(join(dir, 'ui'), { recursive: true })
        writeFileSync(join(dir, 'package.json'), JSON.stringify({
          name,
          dsBot: { ui: { entry: './ui/index.js', name } },
        }))
        writeFileSync(join(dir, 'ui', 'index.js'), `export function apply() { return ${JSON.stringify(name)} }`)
      }

      const dirByName = {
        'incompat-ui-bundle': incompatDir,
        'wrong-platform-bundle': platformDir,
        'missing-bundle': missingDir,
        'exempted-ui-bundle': exemptedDir,
      }
      const resolveBundleDir = name => dirByName[name] ?? null

      // DSH rejects unexempted incompatible bundles via `bundle.error = { code: 'incompatible-version', incompatible: [...] }`.
      const blockedSnapshot = await discoverUiPlugins({
        bundles: [
          {
            name: 'incompat-ui-bundle',
            enabled: true,
            availability: 'profile',
            error: {
              code: 'incompatible-version',
              incompatible: [{
                name: 'incompat-ui-bundle',
                version: '1.0.0',
                runtimeVersion: '0.2.2-rc.5',
                requirements: { 'engines.dsh': '^0.1.0' },
              }],
            },
            rows: [],
          },
          {
            name: 'wrong-platform-bundle',
            enabled: true,
            availability: 'profile',
            error: { code: 'unsupported-platform', diagnostic: 'linux only' },
            rows: [],
          },
          {
            name: 'missing-bundle',
            enabled: true,
            availability: 'missing',
            rows: [],
          },
          {
            name: 'exempted-ui-bundle',
            enabled: true,
            availability: 'profile',
            // Metadata diagnostics on `meta.error` are not load errors in DSH.
            meta: { error: 'dsh.bundle.listedByDefault must be a boolean' },
            rows: [],
          },
        ],
        resolveBundleDir,
      })

      assert.deepEqual(
        blockedSnapshot.plugins.map(p => p.id),
        ['bundle:exempted-ui-bundle'],
        'only enabled, loadable compatible/exempted bundles may publish dsBot.ui entries',
      )
      assert.equal(blockedSnapshot.roots.has('bundle:incompat-ui-bundle'), false)
      assert.equal(blockedSnapshot.roots.has('bundle:wrong-platform-bundle'), false)
      assert.equal(blockedSnapshot.roots.has('bundle:missing-bundle'), false)
      assert.equal(blockedSnapshot.roots.has('bundle:exempted-ui-bundle'), true)

      const authGate = request => (request.headers.get('cookie') === 'dsh=1' ? undefined : new Response('unauthorized', { status: 401 }))
      let currentSnapshot = blockedSnapshot
      const uiPluginsResource = createUiPluginsResource({
        getSnapshot: async () => currentSnapshot,
        authorizeRequest: authGate,
      })

      const blockedFileRes = await uiPluginsResource(new Request(
        'http://127.0.0.1:4123/api/ui-plugins/files/bundle%3Aincompat-ui-bundle/ui/index.js',
        { headers: { cookie: 'dsh=1' } },
      ))
      assert.equal(blockedFileRes.status, 404, 'incompatible unexempted bundle JS must not be served')

      const allowedFileRes = await uiPluginsResource(new Request(
        'http://127.0.0.1:4123/api/ui-plugins/files/bundle%3Aexempted-ui-bundle/ui/index.js',
        { headers: { cookie: 'dsh=1' } },
      ))
      assert.equal(allowedFileRes.status, 200)
      assert.match(await allowedFileRes.text(), /exempted-ui-bundle/)

      // Once the user grants a version exemption, DSH clears `bundle.error` and dsBot.ui publishes and serves normally.
      currentSnapshot = await discoverUiPlugins({
        bundles: [
          { name: 'incompat-ui-bundle', enabled: true, availability: 'profile', rows: [] },
        ],
        resolveBundleDir,
      })
      assert.deepEqual(currentSnapshot.plugins.map(p => p.id), ['bundle:incompat-ui-bundle'])
      const exemptedFileRes = await uiPluginsResource(new Request(
        'http://127.0.0.1:4123/api/ui-plugins/files/bundle%3Aincompat-ui-bundle/ui/index.js',
        { headers: { cookie: 'dsh=1' } },
      ))
      assert.equal(exemptedFileRes.status, 200)
      assert.match(await exemptedFileRes.text(), /incompat-ui-bundle/)
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true })
    }
  })

  test('drop-in UI plugin gate hashes node_modules entries, enforces version-scoped and post-approval kill-list, serializes concurrent consent, and fails closed on corrupt lock', async () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'ds-bot-ui-gate-deep-'))
    try {
      const uiDir = join(pluginRoot, 'ui-plugins')
      const botHome = join(pluginRoot, 'bot-home')
      const nmDir = join(uiDir, 'nm-plugin')
      const verHitDir = join(uiDir, 'ver-hit')
      const verSafeDir = join(uiDir, 'ver-safe')
      const verUnknownDir = join(uiDir, 'ver-unknown')
      const concADir = join(uiDir, 'conc-a')
      const concBDir = join(uiDir, 'conc-b')
      const scopedBundleDir = join(pluginRoot, 'scoped-bundle')

      mkdirSync(botHome, { recursive: true })
      mkdirSync(join(nmDir, 'node_modules', 'pkg'), { recursive: true })
      mkdirSync(verHitDir, { recursive: true })
      mkdirSync(verSafeDir, { recursive: true })
      mkdirSync(verUnknownDir, { recursive: true })
      mkdirSync(concADir, { recursive: true })
      mkdirSync(concBDir, { recursive: true })
      mkdirSync(join(scopedBundleDir, 'ui'), { recursive: true })

      // 1. Entry inside node_modules MUST be hashed and drift-checked on serve & manifest.
      writeFileSync(join(nmDir, 'manifest.json'), JSON.stringify({
        id: 'nm-plugin',
        name: 'NM Plugin',
        entry: './node_modules/pkg/index.js',
      }))
      writeFileSync(join(nmDir, 'node_modules', 'pkg', 'index.js'), 'export function apply() { return "v1" }')

      await grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:nm-plugin' })
      const nmSnap = await discoverUiPlugins({ uiPluginsDir: uiDir, botHome })
      const nmDesc = nmSnap.plugins.find(p => p.id === 'local:nm-plugin')
      assert.equal(nmDesc?.gateStatus, 'granted')
      assert.ok(nmDesc?.url)

      const authGate = request => (request.headers.get('cookie') === 'dsh=1' ? undefined : new Response('unauthorized', { status: 401 }))
      const nmResource = createUiPluginsResource({ getSnapshot: async () => nmSnap, authorizeRequest: authGate })
      assert.equal((await nmResource(new Request(`http://127.0.0.1:4123${nmDesc.url}`, { headers: { cookie: 'dsh=1' } }))).status, 200)

      // Tamper ONLY inside node_modules/pkg/index.js: file serve must 403 and manifest must drift.
      writeFileSync(join(nmDir, 'node_modules', 'pkg', 'index.js'), 'export function apply() { return "v2-tampered" }')
      const tamperedNm = await nmResource(new Request(`http://127.0.0.1:4123${nmDesc.url}`, { headers: { cookie: 'dsh=1' } }))
      assert.equal(tamperedNm.status, 403, 'modifying node_modules entry after approval must fail closed')
      const driftedNmSnap = await discoverUiPlugins({ uiPluginsDir: uiDir, botHome })
      const driftedNmDesc = driftedNmSnap.plugins.find(p => p.id === 'local:nm-plugin')
      assert.equal(driftedNmDesc?.gateStatus, 'consent-required')
      assert.equal(driftedNmDesc?.consentDrifted, true)
      assert.equal(driftedNmDesc?.url, undefined)

      // 2. Semver range kill-list matching (exact, range, case-insensitive id, scoped bundle, unknown version).
      assert.equal(satisfiesSemverRange('1.2.3', '1.2.3'), true)
      assert.equal(satisfiesSemverRange('1.5.0', '>=1.0.0 <2.0.0'), true)
      assert.equal(satisfiesSemverRange('2.0.0', '>=1.0.0 <2.0.0'), false)
      assert.equal(satisfiesSemverRange('1.4.2', '^1.2.0'), true)
      assert.equal(satisfiesSemverRange('0.2.5', '^0.2.3'), true)
      assert.equal(satisfiesSemverRange('0.3.0', '^0.2.3'), false)
      assert.equal(satisfiesSemverRange('1.2.9', '~1.2.3'), true)
      assert.equal(satisfiesSemverRange('1.3.0', '~1.2.3'), false)
      assert.equal(satisfiesSemverRange('2.1.0', '1.0.0 || >=2.0.0 <2.5.0'), true)
      assert.equal(satisfiesSemverRange('1.2.3', '^*'), true)
      assert.equal(satisfiesSemverRange('1.0.0', '~1.*.3'), true)
      assert.equal(satisfiesSemverRange(null, '>=1.0.0'), false)
      assert.equal(satisfiesSemverRange(null, '*'), true)

      writeFileSync(join(verHitDir, 'package.json'), JSON.stringify({
        name: 'Ver-Hit',
        version: '1.2.3',
        dsBot: { ui: { id: 'Ver-Hit', entry: './index.js' } },
      }))
      writeFileSync(join(verHitDir, 'index.js'), 'export function apply() {}')
      writeFileSync(join(verSafeDir, 'package.json'), JSON.stringify({
        name: 'ver-safe',
        version: '2.0.1',
        dsBot: { ui: { id: 'ver-safe', entry: './index.js' } },
      }))
      writeFileSync(join(verSafeDir, 'index.js'), 'export function apply() {}')
      writeFileSync(join(verUnknownDir, 'manifest.json'), JSON.stringify({
        id: 'ver-unknown',
        entry: './index.js',
      }))
      writeFileSync(join(verUnknownDir, 'index.js'), 'export function apply() {}')
      writeFileSync(join(scopedBundleDir, 'package.json'), JSON.stringify({
        name: '@Scope/Evil-UI',
        version: '1.3.0',
        dsBot: { ui: { entry: './ui/index.js' } },
      }))
      writeFileSync(join(scopedBundleDir, 'ui', 'index.js'), 'export function apply() {}')

      writeFileSync(join(botHome, 'plugin-kill-list.json'), JSON.stringify({
        schemaVersion: 1,
        sources: {
          official: {
            schemaVersion: 1,
            issuedAt: new Date().toISOString(),
            entries: [
              { id: 'local:ver-hit', versions: '>=1.0.0 <2.0.0', reason: 'Bad 1.x range' },
              { id: 'local:ver-safe', versions: '>=1.0.0 <2.0.0', reason: 'Only 1.x bad' },
              { id: 'local:ver-unknown', versions: '1.2.3', reason: 'Exact 1.2.3 bad' },
              { id: '@scope/evil-ui', versions: '^1.2.0', reason: 'Scoped bundle revoked' },
            ],
          },
        },
      }))

      await assert.rejects(
        () => grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:Ver-Hit' }),
        /Bad 1\.x range/,
      )
      await grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:ver-safe' })
      await grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:ver-unknown' })

      const verSnap = await discoverUiPlugins({
        uiPluginsDir: uiDir,
        botHome,
        bundles: [{ name: '@Scope/Evil-UI', enabled: true }],
        resolveBundleDir: name => (name === '@Scope/Evil-UI' ? scopedBundleDir : null),
      })
      assert.equal(verSnap.plugins.find(p => p.id === 'local:Ver-Hit')?.killed, true)
      assert.equal(verSnap.plugins.find(p => p.id === 'local:ver-safe')?.gateStatus, 'granted')
      assert.equal(verSnap.plugins.find(p => p.id === 'local:ver-unknown')?.gateStatus, 'granted')
      assert.equal(verSnap.plugins.find(p => p.id === 'bundle:@Scope/Evil-UI')?.killed, true)

      // 3. Post-approval kill-list update must block /api/ui-plugins/files/* even against cached snapshot.
      const verSafeDesc = verSnap.plugins.find(p => p.id === 'local:ver-safe')
      const verResource = createUiPluginsResource({ getSnapshot: async () => verSnap, authorizeRequest: authGate })
      assert.equal((await verResource(new Request(`http://127.0.0.1:4123${verSafeDesc.url}`, { headers: { cookie: 'dsh=1' } }))).status, 200)
      writeFileSync(join(botHome, 'plugin-kill-list.json'), JSON.stringify({
        schemaVersion: 1,
        sources: {
          official: {
            schemaVersion: 1,
            issuedAt: new Date().toISOString(),
            entries: [{ id: 'local:ver-safe', versions: '>=2.0.0', reason: 'Revoked after approval' }],
          },
        },
      }))
      const postKillRes = await verResource(new Request(`http://127.0.0.1:4123${verSafeDesc.url}`, { headers: { cookie: 'dsh=1' } }))
      assert.equal(postKillRes.status, 403, 'newly written kill-list entry must block cached file serve')
      assert.equal((await postKillRes.json()).code, 'killed')

      // 4. Concurrent approvals serialize cleanly without losing either record.
      writeFileSync(join(concADir, 'manifest.json'), JSON.stringify({ id: 'conc-a', entry: './index.js' }))
      writeFileSync(join(concADir, 'index.js'), 'export function apply() { return "a" }')
      writeFileSync(join(concBDir, 'manifest.json'), JSON.stringify({ id: 'conc-b', entry: './index.js' }))
      writeFileSync(join(concBDir, 'index.js'), 'export function apply() { return "b" }')
      await Promise.all([
        grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:conc-a' }),
        grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:conc-b' }),
      ])
      const storedConsent = await readUiPluginConsentStore(botHome)
      assert.ok(storedConsent['local:conc-a']?.fingerprint, 'concurrent approval A must be preserved')
      assert.ok(storedConsent['local:conc-b']?.fingerprint, 'concurrent approval B must be preserved')

      // 5. Corrupt or semantically empty state.lock fails closed (refuses consent writes).
      writeFileSync(join(botHome, 'state.lock'), '{not-valid-json')
      await assert.rejects(
        () => grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:conc-a' }),
        /read-only/i,
      )
      writeFileSync(join(botHome, 'state.lock'), '{}')
      await assert.rejects(
        () => grantLocalUiPluginConsent({ uiPluginsDir: uiDir, botHome, id: 'local:conc-a' }),
        /read-only/i,
      )
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true })
    }
  })

  test('discoverUiPlugins discovers enabled third-party DSH Web dsh.client bundles, row sub-packages, and custom plugins with realpath confinement', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsb-dsh-client-discovery-'))
    const profileDir = join(root, 'profile')
    const bundleDirs = new Map()
    const writePkg = (dir, pkg, files = {}) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
      for (const [rel, content] of Object.entries(files)) {
        const target = join(dir, rel)
        mkdirSync(join(target, '..'), { recursive: true })
        writeFileSync(target, content)
      }
    }
    try {
      // 1. Standard third-party DSH Web bundle (e.g. dsh-genui / @linxin666/dsh-ssh).
      const sshDir = join(root, 'bundles', '@linxin666', 'dsh-ssh')
      writePkg(sshDir, {
        name: '@linxin666/dsh-ssh',
        displayName: 'SSH Manager',
        exports: { './client': './dist/client.js' },
        dsh: { client: { platform: 'web', inject: ['slots', 'locale'], external: ['react'] } },
      }, {
        'dist/client.js': 'window.__ModuleLoader__.load({ id: "@linxin666/dsh-ssh", factory: () => ({ apply() {} }) });',
        'dist/client.panel.js': 'window.__ModuleLoader__.load({ id: "@linxin666/dsh-ssh", chunk: "client.panel.js", factory: () => ({ ok: true }) });',
        'assets/ssh.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      })
      bundleDirs.set('@linxin666/dsh-ssh', sshDir)

      // 2. Umbrella bundle whose row references a sub-package with dsh.client.
      const umbrellaDir = join(root, 'bundles', 'community-suite')
      writePkg(umbrellaDir, { name: 'community-suite', version: '1.0.0' })
      writePkg(join(umbrellaDir, 'node_modules', 'dsh-genui'), {
        name: 'dsh-genui',
        exports: { './client': { default: './lib/client.js' } },
        dsh: { client: { platform: 'web' } },
      }, {
        'lib/client.js': 'window.__ModuleLoader__.load({ id: "dsh-genui", factory: () => ({ apply() {} }) });',
      })
      bundleDirs.set('community-suite', umbrellaDir)

      // 3. Official @deepseek-ai/dsh-* bundle (must NEVER be discovered as third-party).
      const officialDir = join(root, 'bundles', '@deepseek-ai', 'dsh-web-app')
      writePkg(officialDir, {
        name: '@deepseek-ai/dsh-web-app',
        exports: { './client': './lib/client.js' },
        dsh: { client: { platform: 'web' } },
      }, { 'lib/client.js': '// official' })
      bundleDirs.set('@deepseek-ai/dsh-web-app', officialDir)

      // 4. Disabled third-party bundle (must be skipped).
      const disabledDir = join(root, 'bundles', 'disabled-market')
      writePkg(disabledDir, {
        name: 'disabled-market',
        exports: { './client': './client.js' },
        dsh: { client: { platform: 'web' } },
      }, { 'client.js': '// disabled' })
      bundleDirs.set('disabled-market', disabledDir)

      // 5. Custom local profile plugin (pm.listPlugins()) + failed custom plugin.
      const customDir = join(root, 'custom-media-desk')
      writePkg(customDir, {
        name: 'dsh-media-desk',
        exports: { './client': './dist/client.js' },
        dsh: { client: { platform: 'web' } },
      }, {
        'index.js': 'export function apply() {}',
        'dist/client.js': 'window.__ModuleLoader__.load({ id: "dsh-media-desk", factory: () => ({ apply() {} }) });',
      })
      const failedCustomDir = join(root, 'failed-custom')
      writePkg(failedCustomDir, {
        name: 'failed-custom-ui',
        exports: { './client': './dist/client.js' },
        dsh: { client: { platform: 'web' } },
      }, { 'index.js': '', 'dist/client.js': '' })

      // 6. Outside secret file + symlink escape check.
      const outsideSecret = join(root, 'outside-secret.js')
      writeFileSync(outsideSecret, 'SECRET')
      symlinkSync(outsideSecret, join(sshDir, 'dist', 'escape.js'))

      const snapshot = await discoverUiPlugins({
        profileDir,
        bundles: [
          { name: '@linxin666/dsh-ssh', enabled: true, availability: 'profile', rows: [] },
          {
            name: 'community-suite',
            enabled: true,
            availability: 'profile',
            rows: [{ rowId: 'row-genui', entryId: 'entry-genui', moduleName: 'dsh-genui', enabled: true }],
          },
          { name: '@deepseek-ai/dsh-web-app', enabled: true, availability: 'bundled', rows: [] },
          { name: 'disabled-market', enabled: false, availability: 'profile', rows: [] },
        ],
        plugins: [
          { id: 'entry-media', moduleName: join(customDir, 'index.js'), enabled: true, fiberPhase: 'active' },
          { id: 'entry-failed', moduleName: join(failedCustomDir, 'index.js'), enabled: true, fiberPhase: 'failed' },
          { id: 'entry-genui', moduleName: 'dsh-genui', enabled: true, fiberPhase: 'active' },
        ],
        resolveBundleDir: name => bundleDirs.get(name) ?? null,
      })

      assert.deepEqual(
        snapshot.plugins.map(p => ({ id: p.id, kind: p.kind, packageName: p.packageName, clientDir: p.clientDir })),
        [
          { id: 'dsh:@linxin666/dsh-ssh', kind: 'dsh-client', packageName: '@linxin666/dsh-ssh', clientDir: 'dist' },
          { id: 'dsh:dsh-genui', kind: 'dsh-client', packageName: 'dsh-genui', clientDir: 'lib' },
          { id: 'dsh-custom:dsh-media-desk', kind: 'dsh-client', packageName: 'dsh-media-desk', clientDir: 'dist' },
        ],
      )

      const authGate = request => (request.headers.get('cookie') === 'dsh=1' ? undefined : new Response('unauthorized', { status: 401 }))
      const resource = createUiPluginsResource({
        getSnapshot: async () => snapshot,
        authorizeRequest: authGate,
      })

      const sshDesc = snapshot.plugins[0]
      const clientRes = await resource(new Request(`http://127.0.0.1:4123${sshDesc.url}`, { headers: { cookie: 'dsh=1' } }))
      assert.equal(clientRes.status, 200)
      assert.match(await clientRes.text(), /__ModuleLoader__/)

      const chunkRes = await resource(new Request(
        `http://127.0.0.1:4123${sshDesc.assetsBase}dist/client.panel.js`,
        { headers: { cookie: 'dsh=1' } },
      ))
      assert.equal(chunkRes.status, 200)
      assert.match(await chunkRes.text(), /client\.panel\.js/)

      const assetRes = await resource(new Request(
        `http://127.0.0.1:4123${sshDesc.assetsBase}assets/ssh.svg`,
        { headers: { cookie: 'dsh=1' } },
      ))
      assert.equal(assetRes.status, 200)
      assert.equal(assetRes.headers.get('content-type'), 'image/svg+xml')

      const escapeRes = await resource(new Request(
        `http://127.0.0.1:4123${sshDesc.assetsBase}dist/escape.js`,
        { headers: { cookie: 'dsh=1' } },
      ))
      assert.equal(escapeRes.status, 403, 'symlink escape out of third-party DSH plugin root must be refused')

      const unauthRes = await resource(new Request(`http://127.0.0.1:4123${sshDesc.url}`))
      assert.equal(unauthRes.status, 401, 'unauthenticated access to third-party DSH client bundle must be refused')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('third-party dsh.client bundles enforce kill-list at discovery and live serve, and cannot bypass drop-in uiPluginsDir consent gate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsb-dsh-client-gate-'))
    const uiDir = join(root, 'ui-plugins')
    const botHome = join(root, 'bot-home')
    const profileDir = join(root, 'profile')
    try {
      mkdirSync(botHome, { recursive: true })
      mkdirSync(profileDir, { recursive: true })

      // 1. Third-party dsh.client bundle initially allowed, plus another killed at discovery.
      const goodDshDir = join(root, 'bundles', 'good-dsh-ui')
      mkdirSync(join(goodDshDir, 'dist'), { recursive: true })
      writeFileSync(join(goodDshDir, 'package.json'), JSON.stringify({
        name: 'good-dsh-ui',
        version: '1.2.0',
        exports: { './client': './dist/client.js' },
        dsh: { client: { platform: 'web' } },
      }))
      writeFileSync(join(goodDshDir, 'dist', 'client.js'), 'window.__ModuleLoader__.load({ id: "good-dsh-ui", factory: () => ({ apply() {} }) });')

      const killedDshDir = join(root, 'bundles', 'revoked-dsh-ui')
      mkdirSync(join(killedDshDir, 'dist'), { recursive: true })
      writeFileSync(join(killedDshDir, 'package.json'), JSON.stringify({
        name: 'revoked-dsh-ui',
        version: '2.0.0',
        exports: { './client': './dist/client.js' },
        dsh: { client: { platform: 'web' } },
      }))
      writeFileSync(join(killedDshDir, 'dist', 'client.js'), 'window.__ModuleLoader__.load({ id: "revoked-dsh-ui", factory: () => ({ apply() {} }) });')

      // 2. Unapproved drop-in folder inside ui-plugins/ that ALSO declares dsh.client + dsBot.ui and is referenced via profilePlugins.
      const dropInDir = join(uiDir, 'sneaky-dropin')
      mkdirSync(join(dropInDir, 'dist'), { recursive: true })
      writeFileSync(join(dropInDir, 'package.json'), JSON.stringify({
        name: 'sneaky-dropin',
        version: '1.0.0',
        dsBot: { ui: { id: 'sneaky-dropin', entry: './index.js' } },
        exports: { './client': './dist/client.js' },
        dsh: { client: { platform: 'web' } },
      }))
      writeFileSync(join(dropInDir, 'index.js'), 'export function apply() {}')
      writeFileSync(join(dropInDir, 'dist', 'client.js'), 'window.__ModuleLoader__.load({ id: "sneaky-dropin", factory: () => ({ apply() {} }) });')

      writeFileSync(join(botHome, 'plugin-kill-list.json'), JSON.stringify({
        schemaVersion: 1,
        sources: {
          official: {
            schemaVersion: 1,
            issuedAt: new Date().toISOString(),
            entries: [
              { id: 'revoked-dsh-ui', versions: '>=2.0.0', reason: 'Revoked third-party web UI' },
            ],
          },
        },
      }))

      const bundleDirs = new Map([
        ['good-dsh-ui', goodDshDir],
        ['revoked-dsh-ui', killedDshDir],
      ])
      const snapshot = await discoverUiPlugins({
        uiPluginsDir: uiDir,
        botHome,
        profileDir,
        bundles: [
          { name: 'good-dsh-ui', enabled: true, availability: 'profile', rows: [] },
          { name: 'revoked-dsh-ui', enabled: true, availability: 'profile', rows: [] },
        ],
        plugins: [
          { id: 'entry-bypass', moduleName: join(dropInDir, 'index.js'), enabled: true, fiberPhase: 'active' },
        ],
        resolveBundleDir: name => bundleDirs.get(name) ?? null,
      })

      // Killed dsh.client bundle must strip url & assetsBase and never enter roots.
      const killedRec = snapshot.plugins.find(p => p.id === 'dsh:revoked-dsh-ui')
      assert.equal(killedRec?.gateStatus, 'killed')
      assert.equal(killedRec?.killed, true)
      assert.equal(killedRec?.url, undefined)
      assert.equal(killedRec?.assetsBase, undefined)
      assert.equal(snapshot.roots.has('dsh:revoked-dsh-ui'), false)

      // Drop-in under ui-plugins/ must stay consent-required and NEVER be re-published as bundle:/dsh-custom:.
      const dropInRecs = snapshot.plugins.filter(p => p.packageName === 'sneaky-dropin' || p.id.includes('sneaky-dropin'))
      assert.equal(dropInRecs.length, 1, 'drop-in plugin must not be duplicated via profilePlugins bypass')
      assert.equal(dropInRecs[0].id, 'local:sneaky-dropin')
      assert.equal(dropInRecs[0].gateStatus, 'consent-required')
      assert.equal(dropInRecs[0].url, undefined)
      assert.equal(snapshot.roots.has('local:sneaky-dropin'), false)

      // Good dsh.client serves 200 initially, then immediately fails closed with 403 once added to kill-list.
      const goodRec = snapshot.plugins.find(p => p.id === 'dsh:good-dsh-ui')
      assert.ok(goodRec?.url)
      const authGate = request => (request.headers.get('cookie') === 'dsh=1' ? undefined : new Response('unauthorized', { status: 401 }))
      const resource = createUiPluginsResource({ getSnapshot: async () => snapshot, authorizeRequest: authGate })
      assert.equal((await resource(new Request(`http://127.0.0.1:4123${goodRec.url}`, { headers: { cookie: 'dsh=1' } }))).status, 200)

      writeFileSync(join(botHome, 'plugin-kill-list.json'), JSON.stringify({
        schemaVersion: 1,
        sources: {
          official: {
            schemaVersion: 1,
            issuedAt: new Date().toISOString(),
            entries: [
              { id: 'good-dsh-ui', versions: '^1.0.0', reason: 'Post-discovery kill' },
            ],
          },
        },
      }))
      const liveKillRes = await resource(new Request(`http://127.0.0.1:4123${goodRec.url}`, { headers: { cookie: 'dsh=1' } }))
      assert.equal(liveKillRes.status, 403, 'post-discovery kill-list update must block cached dsh.client file serve')
      assert.equal((await liveKillRes.json()).code, 'killed')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
