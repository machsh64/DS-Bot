// End-to-end tests for third-party DSH Web client plugins (`dsh.client`) in DS Bot desktop:
//   - Settings sections & icons (`settings.section`, `settings.section.icon`, #2662 / #2655)
//   - Sidebar slots (`sidebar.panellist`, `sidebar.entry`, `sidebar.footer.action`, `main`, #2463)
//   - Markdown `dsh-ui` fences (`conversation.chat.markdown.fence`, #2665)
//   - Composer right slot (`conversation.input.right`)
//   - DSH RPC & Remote bridge (`ctx.connection.rpc.call`, `ctx.remote.<ns>.<method>`)
//   - ErrorBoundary isolation for throwing third-party plugins across every surface
//   - Clean unload & reload (style cleanup, slot disposal, factory cache invalidation)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const appRequire = createRequire(import.meta.url)

const entryCode = `
  import * as React from 'react'
  export { React }
  export { renderToStaticMarkup } from 'react-dom/server'
  export { createPluginRuntime, setExternalServicePreparer } from './ui/src/plugin-runtime.js'
  export {
    createSlotRegistry,
    CONVERSATION_INPUT_RIGHT_SLOT,
    MAIN_PANEL_SLOT,
    MARKDOWN_FENCE_SLOT,
    SETTINGS_SECTION_ICON_SLOT,
    SETTINGS_SECTION_SLOT,
    SIDEBAR_ENTRY_SLOT,
    SIDEBAR_FOOTER_ACTION_SLOT,
    SIDEBAR_PANEL_LIST_SLOT,
    SIDEBAR_SETTINGS_SLOT,
    ShellOverlayHost,
    SlotEntryView,
    SlotErrorBoundary,
    FenceLayerBoundary,
    MarkdownFenceOutlet,
    slots as defaultSlots,
  } from './ui/src/slots.js'
  export { createLocale, setAppLocaleService } from './ui/src/locale.js'
  export { useDshSettingsBridge } from './ui/src/engine-settings-bridge.js'
  export { SidebarFooterActions, SidebarMainPanel, SidebarSlotRows, useSidebarPanel } from './ui/src/sidebar-slots.js'
  export { MarkdownText } from './ui/src/primitives.js'
  export {
    createDshClientLoader,
    createDshConnectionRpc,
    createDshRemote,
  } from './ui/src/dsh-client-bridge.js'
  export { createDshSessionServices } from './ui/src/dsh-session-services.js'
  export { createSource } from '../ds-bot/src/client/sources.js'
  export {
    reloadExternalUiPlugins,
    resetExternalUiPluginsForTest,
    syncExternalUiPlugins,
  } from './ui/src/ui-plugin-loader.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: appDir,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  nodePaths: [`${appDir}/node_modules`],
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    'react-dom/server',
    '@deepseek-ai/dsh-client-ui-primitives',
  ],
  plugins: [{
    name: 'dsh-test-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /code-highlight\.js$|math-render\.js$|markdown-image\.js$|file-references\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/app/ui/src')) return null
        return { path: args.path.split('/').pop(), namespace: 'test-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'test-stub' }, (args) => {
        if (args.path === 'code-highlight.js') {
          return { contents: 'export const useHighlightedCode = () => null; export const renderHighlightedBlock = () => null;', loader: 'js' }
        }
        if (args.path === 'math-render.js') {
          return {
            contents: `
              export const MathExpression = ({ tex }) => tex
              export const escapeCurrencyDollars = s => s
              export const normalizeMathDelimiters = s => s
              export const remarkCjkFriendlyStrong = () => () => {}
              export const remarkGuardCurrencyMath = () => () => {}
              export const serializeMathCopySelection = () => null
            `,
            loader: 'js',
          }
        }
        if (args.path === 'markdown-image.js') {
          return {
            contents: `
              import { createContext } from 'react'
              export const MarkdownImageSession = createContext(null)
              export const MarkdownImage = ({ src, alt }) => null
              export const isLocalMarkdownImage = () => false
              export const normalizeMarkdownImageContext = (value) => {
                if (typeof value === 'string') return value.trim() ? { sessionId: value.trim() } : null
                if (!value || typeof value !== 'object' || typeof value.sessionId !== 'string' || !value.sessionId.trim()) return null
                return { sessionId: value.sessionId.trim(), botId: value.botId, baseDir: value.baseDir }
              }
            `,
            loader: 'js',
          }
        }
        if (args.path === 'file-references.js') {
          return {
            contents: `
              export const FileRefChip = () => null
              export const isInlineCodeFilePath = () => null
              export const matchFileMention = () => null
              export const parseLocalFileHref = () => null
              export const remarkFileReferences = () => () => {}
            `,
            loader: 'js',
          }
        }
        return null
      })
    },
  }],
})

function makeFakeDocument() {
  const styles = []
  const bodyAttrs = new Map()
  const makeEl = (tag) => {
    const attrs = new Map()
    const el = {
      tagName: String(tag).toUpperCase(),
      textContent: '',
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: k => attrs.has(k),
      remove: () => {
        const idx = styles.indexOf(el)
        if (idx >= 0) styles.splice(idx, 1)
      },
    }
    return el.tagName === 'SCRIPT' ? Object.assign(new EventTarget(), el) : el
  }
  const head = {
    append: (el) => { if (el.tagName === 'STYLE') styles.push(el) },
    appendChild: (el) => { if (el.tagName === 'STYLE') styles.push(el); return el },
    querySelector: (selector) => {
      if (selector === 'style[data-dsb-dsh-tokens]') {
        return styles.find(el => el.hasAttribute('data-dsb-dsh-tokens')) ?? null
      }
      return null
    },
  }
  const body = {
    hasAttribute: k => bodyAttrs.has(k),
    setAttribute: (k, v) => bodyAttrs.set(k, String(v)),
    removeAttribute: k => bodyAttrs.delete(k),
  }
  return {
    head,
    body,
    styles,
    createElement: makeEl,
    querySelectorAll: (selector) => {
      if (selector === 'style:not([data-plugin])') {
        return styles.filter(el => !el.hasAttribute('data-plugin'))
      }
      if (selector === 'style[data-plugin]') {
        return styles.filter(el => el.hasAttribute('data-plugin'))
      }
      return []
    },
  }
}

function loadBundleModule() {
  const fakeDoc = makeFakeDocument()
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (spec) => {
      if (spec === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          Button: ({ children, ...props }) => appRequire('react').createElement('button', { 'data-dsh-btn': '1', ...props }, children),
        }
      }
      return appRequire(spec)
    },
    console,
    process,
    Buffer,
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    structuredClone,
    document: fakeDoc,
    window: null,
    navigator: {},
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null },
      setItem(k, v) { this._map.set(k, String(v)) },
      removeItem(k) { this._map.delete(k) },
    },
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return { mod: mod.exports, sandbox, fakeDoc }
}

test('third-party DSH plugin renders settings.section + icon + reactive hooks + locale and isolates crashes', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const h = mod.React.createElement
  const locale = mod.createLocale('zh')
  mod.setAppLocaleService(locale)

  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedOverrides: {
      '@deepseek-ai/dsh-client-ui-primitives': {
        Button: ({ children, ...props }) => h('button', { 'data-dsh-btn': '1', ...props }, children),
      },
    },
    scriptLoader: async (url) => {
      if (url.includes('dsh-ssh')) {
        sandbox.__ModuleLoader__.load({
          id: '@linxin666/dsh-ssh',
          factory: (req) => {
            const React = req('react')
            const { createSnapshotStore } = req('@deepseek-ai/dsh-client-store')
            const { Button } = req('@deepseek-ai/dsh-client-ui-primitives')
            // Simulate a plugin injecting its own <style> tag on materialization.
            const style = fakeDoc.createElement('style')
            style.textContent = '.ssh-host{color:var(--dsw-alias-label-primary)}'
            fakeDoc.head.append(style)

            const store = createSnapshotStore({ hosts: ['prod-1'] })
            return {
              apply(ctx) {
                ctx.locale.register('dsh-ssh', {
                  en: { title: 'SSH Hosts', add: 'Add host' },
                  zh: { title: 'SSH 主机', add: '添加主机' },
                })
                ctx.slots.register({
                  name: 'settings.section.icon',
                  id: 'dsh-ssh',
                  component: ({ size }) => React.createElement('span', { 'data-ssh-icon': size }, 'S'),
                })
                ctx.slots.register({
                  name: 'settings.section',
                  id: 'dsh-ssh',
                  priority: 50,
                  locale: 'dsh-ssh',
                  options: { label: () => ctx.locale.t('dsh-ssh', 'title') },
                  inject: () => ({
                    hooks: { hosts: store },
                    addHost: (host) => store.update(draft => { draft.hosts.push(host) }),
                  }),
                  component: ({ useHosts, t }) => {
                    const list = useHosts(s => s.hosts)
                    return React.createElement('div', { className: 'ssh-settings' },
                      React.createElement('h3', null, t('title')),
                      React.createElement('span', { 'data-hosts': list.join(',') }, list.join(', ')),
                      React.createElement(Button, null, t('add')))
                  },
                })
                ctx.slots.register({
                  name: 'settings.section',
                  id: 'dsh-ssh-broken',
                  options: { label: 'Broken Section' },
                  component: () => { throw new Error('boom from third-party settings section') },
                })
              },
            }
          },
        })
      }
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        uiPluginsDir: '/tmp/ui-plugins',
        plugins: [{
          id: 'dsh:@linxin666/dsh-ssh',
          name: 'SSH Manager',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: '@linxin666/dsh-ssh',
          url: '/api/ui-plugins/files/dsh%3A%40linxin666%2Fdsh-ssh/dist/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3A%40linxin666%2Fdsh-ssh/',
          clientDir: 'dist',
          pages: [],
          inject: [],
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(runtime.getSnapshot().find(p => p.id === 'dsh:@linxin666/dsh-ssh')?.status, 'active')
  assert.ok(fakeDoc.head.querySelector('style[data-dsb-dsh-tokens]'), 'DSH CSS token bridge stylesheet must be mounted')
  assert.equal(
    fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === '@linxin666/dsh-ssh').length,
    1,
    'plugin-injected <style> tag must be claimed under data-plugin',
  )

  let capturedBridge = null
  function BridgeProbe() {
    capturedBridge = mod.useDshSettingsBridge(slots, { runtime, surfaceMode: 'bot' })
    return h('div', null,
      capturedBridge.renderSlot('settings.section.icon', { size: 16 }, { only: 'dsh-ssh' }),
      capturedBridge.renderSlot('settings.section', { close: () => {} }, { only: 'dsh-ssh' }))
  }

  const html = mod.renderToStaticMarkup(h(BridgeProbe))
  assert.ok(capturedBridge.sections.some(s => s.id === 'dsh-ssh' && s.label === 'SSH 主机'), 'localized third-party settings section is registered')
  assert.match(html, /dsb-dsh-plugin-surface/, 'third-party settings section wraps in DSH plugin surface')
  assert.match(html, /data-ssh-icon="16"/)
  assert.match(html, /SSH 主机/)
  assert.match(html, /prod-1/)
  assert.match(html, /添加主机/)

  // Throwing settings section is isolated by SlotErrorBoundary instead of crashing the Settings dialog.
  const brokenEntry = slots.list(mod.SETTINGS_SECTION_SLOT).find(e => e.id === 'dsh-ssh-broken')
  assert.ok(brokenEntry)
  const boundary = new mod.SlotErrorBoundary({ slotName: 'settings.section:dsh-ssh-broken', resetKey: 'dsh-ssh-broken' })
  assert.equal(mod.SlotErrorBoundary.getDerivedStateFromError(new Error('boom')).failed, true)
  boundary.state = { ...boundary.state, failed: true }
  const fallbackHtml = mod.renderToStaticMarkup(boundary.render())
  assert.match(fallbackHtml, /dsb-slot-error/)
  assert.match(fallbackHtml, /Retry/)

  // Unloading via manifest sync removes slots AND owned <style data-plugin> tags cleanly.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }),
    }),
  })
  assert.equal(slots.list(mod.SETTINGS_SECTION_SLOT).length, 0, 'all third-party settings sections disposed on unload')
  assert.equal(
    fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === '@linxin666/dsh-ssh').length,
    0,
    'plugin-injected <style> tag removed on unload',
  )
  mod.resetExternalUiPluginsForTest()
})

test('a manifest replacement restores DSH factory and chunk styles and a stable manifest reuses them (#4849)', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const descriptor = { id: 'dsh:gallery', kind: 'dsh-client', packageName: 'gallery', url: '/gallery/client.js' }
  const inject = text => {
    const el = fakeDoc.createElement('style')
    el.textContent = text
    fakeDoc.head.append(el)
  }
  let loads = 0
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      loads += 1
      sandbox.__ModuleLoader__.load({
        id: 'gallery', chunk: 'client.tiles.js',
        factory: () => { inject('.tiles{}'); return {} },
      })
      sandbox.__ModuleLoader__.load({
        id: 'gallery', meta: { stylesheets: { sheet: '.sheet{}' } },
        factory: require => {
          require('./client.tiles.js')
          inject('.gallery{}')
          return { apply() {} }
        },
      })
    },
  })
  const styles = () => fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === 'gallery').map(el => el.textContent)
  const sync = async (plugins, forceReload = false) => {
    await mod.syncExternalUiPlugins(runtime, {
      dshLoader, forceReload, fetchImpl: async () => ({ ok: true, json: async () => ({ plugins }) }),
    })
    await new Promise(resolve => setImmediate(resolve))
    if (plugins.length) assert.equal(runtime.getSnapshot().find(p => p.id === descriptor.id)?.status, 'active')
  }
  const expected = ['.tiles{}', '.gallery{}', '.sheet{}']
  await sync([descriptor])
  assert.deepEqual(styles(), expected)
  const approved = { ...descriptor, gateStatus: 'approved' }
  await sync([approved])
  assert.deepEqual(styles(), expected)
  await sync([approved])
  assert.equal(loads, 2)
  await sync([approved], true)
  assert.equal(loads, 3)
  assert.deepEqual(styles(), expected)
  await sync([])
  assert.deepEqual(styles(), [])
  await sync([approved])
  assert.deepEqual(styles(), expected)
  const withdraw = runtime.provide('galleryHost', {})
  await sync([{ ...approved, inject: ['galleryHost'] }])
  const before = loads
  withdraw()
  assert.equal(runtime.getSnapshot()[0].status, 'waiting')
  assert.deepEqual(styles(), [])
  runtime.provide('galleryHost', {})
  assert.equal(runtime.getSnapshot()[0].status, 'active')
  assert.deepEqual(styles(), expected)
  assert.equal(loads, before)
  await sync([])
  assert.deepEqual(styles(), [])
  assert.ok(fakeDoc.head.querySelector('style[data-dsb-dsh-tokens]'))
})

// Exercise the default dynamic import and <script> loader. Keep execution and
// the load event under test control so old and new bundles can finish in either order.
function pendingDshScripts() {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const descriptor = { id: 'dsh:gallery', kind: 'dsh-client', packageName: 'gallery', url: '/gallery/client.js' }
  const scripts = []
  const append = fakeDoc.head.append
  fakeDoc.head.append = el => {
    if (el.tagName === 'SCRIPT') scripts.push(el)
    else append(el)
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const sync = async (plugins) => {
    await mod.syncExternalUiPlugins(runtime, {
      fetchImpl: async () => ({ ok: true, json: async () => ({ plugins }) }),
    })
    await flush()
  }
  const finish = (script, registration) => {
    fakeDoc.currentScript = script
    try {
      sandbox.__ModuleLoader__.load({ id: 'gallery', ...registration })
    } finally {
      fakeDoc.currentScript = null
    }
    script.dispatchEvent(new Event('load'))
    return flush()
  }
  const styles = () => fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === 'gallery').map(el => el.textContent)
  return { mod, runtime, descriptor, scripts, flush, sync, finish, styles, fakeDoc }
}

test('retiring a descriptor during the default bridge import never requests its script (#4849)', async () => {
  const { mod, runtime, descriptor, sync, scripts, flush } = pendingDshScripts()
  await sync([{ ...descriptor, pages: ['gallery'] }])
  runtime.enterPage('gallery')
  assert.equal(runtime.getSnapshot()[0].status, 'loading')
  mod.resetExternalUiPluginsForTest()
  await flush()
  assert.equal(scripts.length, 0)
})

test('a removed DSH bundle cannot run its factory or satisfy a later load (#4849)', async () => {
  const { descriptor, scripts, sync, finish, styles } = pendingDshScripts()
  let ran = false
  await sync([descriptor])
  await sync([])
  await finish(scripts[0], {
    meta: { stylesheets: { sheet: '.old{}' } },
    factory: () => { ran = true; return { apply() {} } },
  })
  assert.equal(ran, false)
  assert.deepEqual(styles(), [])
  await sync([descriptor])
  assert.equal(scripts.length, 2)
  await finish(scripts[1], { factory: () => ({ apply() {} }) })
  await sync([])
})

test('same-URL replacement loads its own entry even when the old script finishes first (#4849)', async () => {
  const { runtime, descriptor, scripts, sync, finish, styles } = pendingDshScripts()
  const applied = []
  const bundle = name => ({
    meta: { stylesheets: { sheet: '.' + name + '{}' } },
    factory: () => ({ apply() { applied.push(name) } }),
  })
  await sync([descriptor])
  await sync([{ ...descriptor, contentHash: 'new' }])
  assert.equal(scripts.length, 2)
  assert.notEqual(scripts[0].src, scripts[1].src)
  for (const script of scripts) assert.equal(script.src.split('?')[0], descriptor.url)
  await finish(scripts[0], bundle('old'))
  assert.deepEqual(styles(), [])
  await finish(scripts[1], bundle('new'))
  assert.equal(runtime.getSnapshot()[0].status, 'active')
  assert.deepEqual(applied, ['new'])
  assert.deepEqual(styles(), ['.new{}'])
  await sync([])
  assert.deepEqual(styles(), [])
})

test('a late DSH chunk cannot replace a new factory or clear the active styles (#4849)', async () => {
  const { descriptor, scripts, sync, finish, styles, flush } = pendingDshScripts()
  let fetchChunk
  const bundle = {
    meta: { stylesheets: { sheet: '.entry{}' } },
    factory: req => ({ apply() { fetchChunk = () => req.async('./client.tiles.js') } }),
  }
  await sync([descriptor])
  await finish(scripts[0], bundle)
  const old = assert.rejects(fetchChunk(), { name: 'AbortError' })
  await sync([{ ...descriptor, contentHash: 'new' }])
  await finish(scripts[2], bundle)
  let staleRuns = 0
  await finish(scripts[1], {
    chunk: 'client.tiles.js',
    factory: () => { staleRuns++; throw new Error('obsolete chunk') },
  })
  await old
  assert.equal(staleRuns, 0)
  assert.deepEqual(styles(), ['.entry{}'])
  const current = fetchChunk()
  await flush()
  assert.equal(scripts.length, 4)
  await finish(scripts[3], { chunk: 'client.tiles.js', factory: () => 'current' })
  assert.equal(await current, 'current')
  await sync([])
  assert.deepEqual(styles(), [])
})

test('a failing lazy chunk removes only its own partial styles (#4849)', async () => {
  const { descriptor, scripts, sync, finish, styles, fakeDoc, flush } = pendingDshScripts()
  let load
  await sync([descriptor])
  await finish(scripts[0], {
    meta: { stylesheets: { sheet: '.entry{}' } },
    factory: req => ({ apply() { load = () => req.async('./client.broken.js') } }),
  })
  const failed = assert.rejects(load(), /broken chunk/)
  await flush()
  await finish(scripts[1], {
    chunk: 'client.broken.js',
    factory() {
      const el = fakeDoc.createElement('style')
      el.textContent = '.partial{}'
      fakeDoc.head.append(el)
      throw new Error('broken chunk')
    },
  })
  await failed
  assert.deepEqual(styles(), ['.entry{}'])
  assert.ok(!fakeDoc.styles.some(el => el.textContent === '.partial{}'))
  await sync([])
  assert.deepEqual(styles(), [])
})

test('invalidating a DSH entry while resolving seeds skips its script (#4849)', async () => {
  const { mod, sandbox } = loadBundleModule()
  const slots = Promise.withResolvers()
  let requests = 0
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedLoaders: { '@deepseek-ai/dsh-client-ui-slots': () => slots.promise },
    scriptLoader: async () => {
      requests++
      sandbox.__ModuleLoader__.load({ id: 'gallery', factory: () => ({ apply() {} }) })
    },
  })
  const loading = loader.loadDshClientPlugin({ packageName: 'gallery', url: '/gallery/client.js' })
  loader.invalidate('gallery')
  slots.resolve({ SlotCore: class {} })
  await loading
  assert.equal(requests, 0)
})

test('a late DSH disposer cannot remove the replacement plugin styles (#4849)', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'gallery', meta: { stylesheets: { sheet: '.gallery{}' } }, factory: () => ({ apply() {} }),
    }),
  })
  const mount = async () => {
    const apply = await loader.loadDshClientPlugin({ packageName: 'gallery', url: '/gallery/client.js' })
    const cleanups = []
    apply({ effect: run => cleanups.push(run()) })
    return () => { for (const cleanup of cleanups.reverse()) cleanup?.() }
  }
  const old = await mount()
  loader.invalidate('gallery')
  const current = await mount()
  const styles = () => fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === 'gallery')
  assert.equal(styles().length, 1)
  old()
  assert.equal(styles().length, 1)
  current()
  assert.equal(styles().length, 0)
})

test('third-party DSH plugin renders sidebar.panellist, main panel, sidebar.entry, footer action, and layout service', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })

  let selectedPanel = null
  runtime.provide('layout', {
    selectPanel: id => { selectedPanel = id },
    closePanel: () => { selectedPanel = null },
    toggleSidebar: () => {},
  })

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dshmarket',
        factory: (req) => {
          const React = req('react')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'sidebar.panellist',
                id: 'dshmarket',
                options: { label: () => 'Plugin Market' },
                component: ({ size }) => React.createElement('span', { 'data-market-ico': size }, 'M'),
              })
              ctx.slots.register({
                name: 'main',
                key: 'dshmarket',
                component: () => React.createElement('div', { 'data-market-panel': '1' }, 'Market catalog ready'),
              })
              ctx.slots.register({
                name: 'sidebar.entry',
                id: 'market-badge',
                component: ({ wide }) => React.createElement('div', { 'data-market-entry': String(wide) }, 'New plugins'),
              })
              ctx.slots.register({
                name: 'sidebar.footer.action',
                id: 'market-sync',
                component: () => React.createElement('button', { type: 'button', 'data-market-foot': '1' }, 'Sync'),
              })
              ctx.layout.selectPanel('dshmarket')
            },
          }
        },
      })
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:dshmarket',
          name: 'Plugin Market',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dshmarket',
          url: '/api/ui-plugins/files/dsh%3Adshmarket/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adshmarket/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(selectedPanel, 'dshmarket', 'third-party plugin can invoke ctx.layout.selectPanel')

  const sidebarHtml = mod.renderToStaticMarkup(h(mod.SidebarSlotRows, {
    registry: slots,
    wide: true,
    activePanel: 'dshmarket',
    onSelectPanel: () => {},
  }))
  assert.match(sidebarHtml, /Plugin Market/)
  assert.match(sidebarHtml, /aria-current="page"/)
  assert.match(sidebarHtml, /data-market-entry="true"/)

  const footerHtml = mod.renderToStaticMarkup(h(mod.SidebarFooterActions, {
    registry: slots,
    wide: true,
    className: 'dsb-sidebar-footer-actions',
  }))
  assert.match(footerHtml, /data-market-foot="1"/)

  const panelEntry = slots.list(mod.MAIN_PANEL_SLOT).find(e => e.key === 'dshmarket')
  assert.ok(panelEntry)
  const panelHtml = mod.renderToStaticMarkup(h(mod.SidebarMainPanel, {
    entry: panelEntry,
    onClose: () => {},
    registry: slots,
  }))
  assert.match(panelHtml, /dsb-sidebar-plugin-panel-title">Plugin Market</)
  assert.match(panelHtml, /dsb-dsh-plugin-surface/)
  assert.match(panelHtml, /Market catalog ready/)
  mod.resetExternalUiPluginsForTest()
})

test('third-party dsh-ui markdown fence renders inside MarkdownText and falls back cleanly when throwing', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const runtime = mod.createPluginRuntime({ slots: mod.defaultSlots })

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-genui',
        factory: (req) => {
          const React = req('react')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'conversation.chat.markdown.fence',
                key: 'dsh-ui',
                id: 'genui-card',
                component: ({ lang, code, streaming, meta, sessionId, children }) => {
                  const parsed = JSON.parse(code)
                  if (parsed.crash) throw new Error('broken card payload')
                  return React.createElement('section', {
                    'data-genui-card': parsed.title,
                    'data-lang': lang,
                    'data-meta': meta ?? '',
                    'data-streaming': String(streaming),
                    'data-session': sessionId ?? '',
                  }, parsed.title)
                },
              })
            },
          }
        },
      })
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:dsh-genui',
          name: 'GenUI',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-genui',
          url: '/api/ui-plugins/files/dsh%3Adsh-genui/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-genui/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  const md = [
    'Before card.',
    '',
    '```dsh-ui mode=card',
    '{"title":"Revenue Q4"}',
    '```',
    '',
    '```js',
    'console.log(42)',
    '```',
  ].join('\n')

  const html = mod.renderToStaticMarkup(h(mod.MarkdownText, {
    text: md,
    sessionId: 'sess-99',
    streaming: false,
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
  }))

  assert.match(html, /dsb-fence-seat dsb-dsh-plugin-surface/, 'dsh-ui fence mounts inside fence seat')
  assert.match(html, /data-genui-card="Revenue Q4"/, 'dsh-ui fence renderer receives parsed code')
  assert.match(html, /data-lang="dsh-ui"/)
  assert.match(html, /data-meta="mode=card"/, 'fence info-string meta is forwarded')
  assert.match(html, /data-session="sess-99"/, 'sessionId is forwarded')
  assert.match(html, /md-code-lang">js</, 'regular js fence still renders normal code block')
  assert.match(html, /console\.log\(42\)/)

  // Verify FenceLayerBoundary falls back cleanly to the inner default code block on crash
  // without breaking sibling fences.
  const fallbackEl = h('div', { className: 'md-code' }, '{"crash":true}')
  const boundaryInst = new mod.FenceLayerBoundary({
    lang: 'dsh-ui',
    entryId: 'bad-fence',
    fallback: fallbackEl,
    children: h('div', null, 'should not render'),
  })
  assert.equal(mod.FenceLayerBoundary.getDerivedStateFromError(new Error('fence crash')).failed, true)
  boundaryInst.state = { failed: true }
  const recoveredHtml = mod.renderToStaticMarkup(boundaryInst.render())
  assert.match(recoveredHtml, /class="md-code"/, 'crashing fence layer falls back to the plain code block')

  // Verify conversation.input.right slot renders cleanly via SlotEntryView.
  const inputSlots = mod.createSlotRegistry()
  inputSlots.register({
    name: mod.CONVERSATION_INPUT_RIGHT_SLOT,
    id: 'voice-plugin-btn',
    component: ({ sessionId }) => h('button', { type: 'button', 'data-input-right': sessionId }, 'Voice'),
  })
  const inputEntry = inputSlots.list(mod.CONVERSATION_INPUT_RIGHT_SLOT)[0]
  const inputHtml = mod.renderToStaticMarkup(h(mod.SlotEntryView, {
    name: mod.CONVERSATION_INPUT_RIGHT_SLOT,
    entry: inputEntry,
    owner: { sessionId: 'sess-99' },
    registry: inputSlots,
  }))
  assert.match(inputHtml, /data-input-right="sess-99"/)

  mod.resetExternalUiPluginsForTest()
})

test('Desktop isolates a DSH client requiring configForms before apply and cleans up on retry and unload', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const applied = []
  const disposed = []
  let needsForms = true
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async (url) => {
      const id = url.includes('editor') ? 'editor' : 'summary'
      sandbox.__ModuleLoader__.load({
        id,
        meta: { stylesheets: { main: '.sample { display: block }' } },
        factory: (req) => ({
          title: 'Sample editor',
          inject: id === 'editor' && needsForms ? ['slots', 'configForms'] : ['slots'],
          apply(ctx) {
            applied.push(id)
            if (!ctx.get('configForms')) {
              ctx.slots.register({
                name: 'settings.section', id, options: { label: () => req('editor').title },
              }, () => null)
            }
            return () => { disposed.push(id) }
          },
        }),
      })
    },
  })
  const plugins = ['editor', 'summary'].map(id => ({
    id, packageName: id, kind: 'dsh-client', url: `/${id}/client.js`,
    dshInject: ['@deepseek-ai/dsh-client-ui-settings'],
  }))
  const fetchImpl = async () => ({ ok: true, json: async () => ({ plugins }) })
  const sections = () => Array.from(slots.list('settings.section'), entry => entry.id)
  const styles = () => fakeDoc.styles.map(el => el.getAttribute('data-plugin')).filter(Boolean)

  await mod.syncExternalUiPlugins(runtime, { dshLoader, fetchImpl })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(applied, ['summary'])
  const editor = runtime.getSnapshot().find(entry => entry.id === 'editor')
  assert.equal(editor.status, 'error')
  assert.match(editor.error, /configForms/)
  assert.deepEqual(sections(), ['summary'])
  assert.equal(slots.list('settings.section')[0].options.label(), 'Sample editor')
  assert.deepEqual(styles(), ['summary'])

  needsForms = false
  await mod.reloadExternalUiPlugins(runtime, { dshLoader, fetchImpl, onlyId: 'editor' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(applied, ['summary', 'editor'])
  assert.deepEqual(sections().sort(), ['editor', 'summary'])
  assert.deepEqual(styles().sort(), ['editor', 'summary'])
  mod.resetExternalUiPluginsForTest()
  assert.deepEqual(disposed.sort(), ['editor', 'summary'])
  assert.deepEqual(sections(), [])
  assert.deepEqual(styles(), [])
})

test('Desktop skips only DSH child scopes requiring configForms and disposes supported siblings', async () => {
  const { mod, sandbox } = loadBundleModule()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const events = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'sample',
      factory: () => ({
        apply(ctx) {
          const skipped = ctx.inject(['slots', 'configForms'], () => events.push('form'))
          const child = ctx.plugin({ default: { inject: { configForms: null }, apply: () => events.push('editor') } })
          skipped.dispose()
          child.dispose()
          ctx.inject({ slots: null }, () => {
            events.push('summary')
            return () => events.push('stop summary')
          })
          ctx.plugin({ inject: ['theme'], apply() {
            events.push('theme')
            return () => events.push('stop theme')
          } })
        },
      }),
    }),
  })
  const apply = await loader.loadDshClientPlugin({ packageName: 'sample', url: '/sample.js' }, { runtime })
  const dispose = runtime.use({ id: 'sample', apply })
  assert.deepEqual(events, ['summary', 'theme'])
  dispose()
  assert.deepEqual(events, ['summary', 'theme', 'stop theme', 'stop summary'])
})

test('a DSH client plugin can use session services from inject and shell.overlay', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const shown = mod.createSource(null)
  const sessions = mod.createSource({ ids: ['part-1', 'part-2'], byId: {
    'part-1': { id: 'part-1' }, 'part-2': { id: 'part-2' },
  } })
  const host = mod.createDshSessionServices({
    shown,
    sessions,
    status: mod.createSource(new Map()),
    roster: mod.createSource({ ready: true, byId: {}, roomsById: {} }),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        items: [{ workspaceId: 'workspace-1', path: '/work', sessionIds: ['part-2'] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      }),
    }),
  })
  for (const name of ['uiSession', 'sessions', 'workspaces']) runtime.provide(name, host[name])
  let injected = false
  const selections = []
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => sandbox.__ModuleLoader__.load({
      id: 'dsh-session-test',
      factory: () => ({
        apply(ctx) {
          ctx.inject(['uiSession', 'sessions', 'workspaces'], (scope) => {
            for (const name of ['uiSession', 'sessions', 'workspaces']) {
              assert.equal(scope.has(name), true)
              assert.equal(scope[name], scope.get(name))
              assert.equal(scope[name], host[name])
            }
            const current = scope.uiSession.adapter.current
            const unsubscribe = current.subscribe(() => selections.push(current.getSnapshot().key))
            const stopWorkspaces = scope.workspaces.list.subscribe(() => {})
            injected = true
            return () => { unsubscribe(); stopWorkspaces() }
          })
          ctx.slots.register({
            name: 'shell.overlay',
            id: 'dsh-session-test',
            component: () => {
              const id = ctx.uiSession.adapter.current.getSnapshot().key
              const cwd = ctx.sessions.list.getSnapshot().byId[id]?.cwd
              const workspace = ctx.workspaces.list.getSnapshot().items.find(row => row.path === cwd)
              return h('span', null, `${id ?? 'none'}:${workspace?.workspaceId ?? 'none'}`)
            },
          })
        },
      }),
    }),
  })
  const apply = await dshLoader.loadDshClientPlugin({ packageName: 'dsh-session-test', url: '/test.js' }, { runtime })
  const dispose = runtime.use({ id: 'dsh-session-test', apply })
  try {
    assert.equal(injected, true)
    await host.refreshWorkspaces()
    const render = () => mod.renderToStaticMarkup(h(mod.ShellOverlayHost, { registry: slots }))
    assert.match(render(), /none:none/)
    shown.set('part-1')
    assert.match(render(), /part-1:none/)
    shown.set('part-2')
    assert.match(render(), /part-2:workspace-1/)
    shown.set(null)
    assert.match(render(), /none:none/)
    assert.deepEqual(selections, ['part-1', 'part-2', undefined])
  } finally {
    dispose()
  }
  shown.set('part-1')
  assert.equal(selections.length, 3)
})

test('desktop session projections are synchronous, deduplicated, and isolated from internal state', async () => {
  const { mod } = loadBundleModule()
  const shown = mod.createSource(null)
  const sessions = mod.createSource({ ids: [], byId: {} })
  const bot = { id: 'bot', sessionId: 'part', name: 'Bot' }
  const externalBot = { id: 'external', name: 'External', workDir: '/external' }
  const room = { id: 'room', sessionId: 'room-part', name: 'Group' }
  const roster = mod.createSource({
    ready: true, bots: [bot, externalBot], rooms: [room], agents: [{ sessions: ['classic'] }],
    byId: { part: bot, external: externalBot }, roomsById: { 'room-part': room },
  })
  const status = mod.createSource(new Map([['part', { running: true, completionUnread: true }]]))
  const services = mod.createDshSessionServices({
    shown, sessions, roster, status,
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    loadTeamWorkspace: async () => '/team',
  })
  const { list } = services.sessions
  const { sessionStatus, adapter: { current } } = services.uiSession
  let listUpdates = 0
  let statusUpdates = 0
  const stopList = list.subscribe(() => { listUpdates += 1 })
  const stopStatus = sessionStatus.subscribe(() => { statusUpdates += 1 })
  const selectedRows = []
  const stopCurrent = current.subscribe(() => selectedRows.push(list.getSnapshot().byId[current.getSnapshot().key]))
  try {
    await services.refreshWorkspaces()
    assert.equal(list.getSnapshot().ids.join(','), 'part,external,room-part,classic')
    assert.equal(list.getSnapshot().byId.part.cwd, '/team')
    assert.equal(list.getSnapshot().byId['room-part'].cwd, '/team')
    assert.equal(list.getSnapshot().byId.external.cwd, '/external')
    shown.set('first-open')
    assert.equal(selectedRows[0]?.id, 'first-open')
    assert.equal(selectedRows[0]?.retainedBy.mainView, 1)
    assert.equal(sessions.getSnapshot().byId['first-open'], undefined)
    const row = {
      id: 'part', retainedBy: { mainView: 0 },
      projectionValues: { turnOutline: [{ prompt: 'private', response: 'private' }] },
    }
    sessions.set({ ids: ['part'], byId: { part: row } })
    const snapshot = list.getSnapshot()
    const count = listUpdates
    assert.equal(Object.hasOwn(snapshot.byId.part, 'projectionValues'), false)
    assert.notEqual(snapshot.byId.part.retainedBy, row.retainedBy)
    sessions.set({ ids: ['part'], byId: { part: { ...row, projectionValues: { turnOutline: [] } } } })
    roster.set({ ...roster.getSnapshot(), unread: 99 })
    status.set(new Map([['part', { running: true, completionUnread: false }]]))
    assert.equal(list.getSnapshot(), snapshot)
    assert.equal(listUpdates, count)
    const statusView = sessionStatus.getSnapshot()
    assert.equal(statusView.get('part').running, true)
    assert.equal(Object.hasOwn(statusView.get('part'), 'completionUnread'), false)
    assert.equal(statusView.clear, undefined)
    statusView.forEach((_value, _key, map) => assert.equal(map, statusView))
    assert.equal(statusUpdates, 0)
    status.set(new Map([['part', { running: false }]]))
    assert.equal(statusUpdates, 1)
    assert.equal(sessionStatus.getSnapshot().get('part').running, false)
  } finally {
    stopCurrent()
    stopStatus()
    stopList()
  }
})

test('workspace subscriptions coalesce in-flight refreshes and pick up newly opened sessions', async () => {
  const { mod } = loadBundleModule()
  const shown = mod.createSource(null)
  const sessions = mod.createSource({ ids: [], byId: {} })
  const requests = []
  const waiters = []
  const services = mod.createDshSessionServices({
    shown, sessions, status: mod.createSource(new Map()),
    roster: mod.createSource({ ready: true, byId: {}, roomsById: {} }),
    fetchImpl: () => new Promise(resolve => {
      requests.push(body => resolve({ ok: true, json: async () => body }))
      waiters.shift()?.()
    }),
  })
  const nextRequest = async (index) => {
    if (!requests[index]) await new Promise(resolve => waiters.push(resolve))
    return requests[index]
  }
  const { list } = services.workspaces
  assert.equal(services.refreshWorkspaces(), undefined)
  assert.equal(requests.length, 0)
  const stop = list.subscribe(() => {})
  try {
    const first = await nextRequest(0)
    const draining = services.refreshWorkspaces()
    assert.equal(services.refreshWorkspaces(), draining)
    first({ items: [{ path: '/old' }], archivedSessionIds: {}, pinnedSessionIds: null })
    const second = await nextRequest(1)
    assert.equal(list.getSnapshot().items[0].sessionIds.length, 0)
    assert.equal(list.getSnapshot().archivedSessionIds.length, 0)
    assert.equal(list.getSnapshot().pinnedSessionIds.length, 0)
    second({})
    await draining
    assert.equal(requests.length, 2)
    shown.set('new')
    sessions.set({ ids: ['new'], byId: { new: { id: 'new' } } })
    const third = await nextRequest(2)
    const received = new Promise(resolve => {
      const off = list.subscribe(() => { off(); resolve() })
    })
    third({ items: [{ workspaceId: 'new-ws', path: '/new', sessionIds: ['new'] }] })
    await received
    assert.equal(services.sessions.list.getSnapshot().byId.new.cwd, '/new')
    assert.equal(requests.length, 3)
  } finally {
    stop()
  }
  assert.equal(services.refreshWorkspaces(), undefined)
})

test('dsh-client-bridge RPC & remote facade speaks DSH client-request / server-response wire format', async () => {
  const { mod } = loadBundleModule()
  const requests = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url, method: init.method, body })
    if (body.method === 'ssh/fail') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: false, error: { code: 'E_DENIED', message: 'Permission denied' } },
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { echo: body.payload } },
      }),
    }
  }

  const rpc = mod.createDshConnectionRpc(fetchImpl)
  const remote = mod.createDshRemote(rpc)

  const okValue = await remote.ssh.listHosts({ group: 'prod' })
  assert.deepEqual(okValue, { echo: { group: 'prod' } })
  assert.equal(requests[0].url, 'api/ssh/listHosts')
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].body.type, 'client-request')
  assert.equal(requests[0].body.method, 'ssh/listHosts')

  const unmount = remote.$mount([{ namespace: 'market', method: 'search' }])
  const searchRes = await remote.market.search({ q: 'genui' })
  assert.deepEqual(searchRes, { echo: { q: 'genui' } })
  assert.equal(requests[1].url, 'api/market/search')
  unmount()

  await assert.rejects(
    () => remote.ssh.fail({}),
    err => err.message === 'Permission denied' && err.code === 'E_DENIED',
  )
})

test('external UI plugin sync awaits and retries setExternalServicePreparer before activating dsh-client plugins', async () => {
  const { mod } = loadBundleModule()
  mod.resetExternalUiPluginsForTest()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const seen = []
  let attempts = 0
  mod.setExternalServicePreparer(runtime, async () => {
    attempts += 1
    if (attempts === 1) throw new Error('chunk fetch failed')
    runtime.provide('uiSession', { id: 'svc-ui-session' })
    runtime.provide('sessions', { id: 'svc-sessions' })
    runtime.provide('workspaces', { id: 'svc-workspaces' })
  })
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      uiPluginsDir: '/tmp/ui-plugins',
      plugins: [{
        id: 'dsh-sample',
        name: 'DSH Sample',
        kind: 'dsh-client',
        url: '/api/ui-plugins/dsh-sample/index.js',
        pages: [],
        inject: [],
      }],
    }),
  })
  const dshLoader = {
    loadDshClientPlugin: async (_desc, { runtime: rt }) => {
      seen.push({
        uiSession: rt.get('uiSession')?.id ?? null,
        sessions: rt.get('sessions')?.id ?? null,
        workspaces: rt.get('workspaces')?.id ?? null,
      })
      return () => {}
    },
  }

  const first = await mod.syncExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  assert.match(first.error, /chunk fetch failed/)
  assert.equal(seen.length, 0)

  const second = await mod.reloadExternalUiPlugins(runtime, { fetchImpl, dshLoader })
  assert.equal(second.error, '')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(attempts, 2)
  assert.deepEqual(seen, [{
    uiSession: 'svc-ui-session',
    sessions: 'svc-sessions',
    workspaces: 'svc-workspaces',
  }])
  mod.resetExternalUiPluginsForTest()
})

test('DSH 0.3 client seeds materialize inline chunks and stylesheets and keep OwnPrimitives when the bundle is only a host stub', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-primitives': async ({ targetGlobal }) => {
        targetGlobal.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          chunk: 'client.rolldown-runtime.js',
          factory: () => ({ marker: 'runtime' }),
        })
        targetGlobal.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          meta: () => ({
            stylesheets: {
              'demo.css': {
                text: ctx => `.demo{background:url(${ctx.asset('plugins/@deepseek-ai/dsh-client-ui-primitives/assets/demo.woff2')})}`,
              },
            },
          }),
          factory: (require) => ({
            Button: 'from-client',
            runtime: require('./client.rolldown-runtime.js').marker,
          }),
        })
        return { apply() {} }
      },
      '@deepseek-ai/dsh-client-ui-slots': async () => ({ apply() {} }),
    },
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'needs-primitives',
        factory: (req) => {
          const ui = req('@deepseek-ai/dsh-client-ui-primitives')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'sidebar.entry',
                id: 'needs-primitives',
                component: () => h('span', { 'data-prim': `${ui.Button}:${ui.runtime}` }),
              })
            },
          }
        },
      })
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:needs-primitives',
          name: 'Needs Primitives',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'needs-primitives',
          url: '/api/ui-plugins/files/needs-primitives/client.js',
          assetsBase: '/api/ui-plugins/files/needs-primitives/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  const html = mod.renderToStaticMarkup(h(mod.SidebarSlotRows, {
    registry: slots,
    wide: true,
    activePanel: null,
    onSelectPanel: () => {},
  }))
  assert.match(html, /data-prim="from-client:runtime"/)
  const sheet = fakeDoc.styles.find(el => el.getAttribute('data-plugin') === '@deepseek-ai/dsh-client-ui-primitives')
  assert.ok(sheet, 'meta().stylesheets must be mounted for the primitives seed')
  assert.match(sheet.textContent, /\/api\/ui-plugins\/files\/%40deepseek-ai%2Fdsh-client-ui-primitives\/assets\/demo\.woff2/)
  mod.resetExternalUiPluginsForTest()

  const fallbackSandbox = { document: fakeDoc }
  fallbackSandbox.window = fallbackSandbox
  fallbackSandbox.globalThis = fallbackSandbox
  const fallbackSlots = mod.createSlotRegistry()
  const fallbackLoader = mod.createDshClientLoader({
    targetGlobal: fallbackSandbox,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-primitives': async () => ({ apply() {} }),
      '@deepseek-ai/dsh-client-ui-slots': async () => ({ apply() {} }),
    },
    scriptLoader: async () => {
      fallbackSandbox.__ModuleLoader__.load({
        id: 'stub-only',
        factory: (req) => {
          const ui = req('@deepseek-ai/dsh-client-ui-primitives')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'sidebar.entry',
                id: 'stub-only',
                component: () => h('span', { 'data-fallback': typeof ui.MarkdownText }),
              })
            },
          }
        },
      })
    },
  })
  const fallbackRuntime = mod.createPluginRuntime({ slots: fallbackSlots })
  await mod.syncExternalUiPlugins(fallbackRuntime, {
    dshLoader: fallbackLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:stub-only',
          name: 'Stub Only',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'stub-only',
          url: '/api/ui-plugins/files/stub-only/client.js',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  const fallbackHtml = mod.renderToStaticMarkup(h(mod.SidebarSlotRows, {
    registry: fallbackSlots,
    wide: true,
    activePanel: null,
    onSelectPanel: () => {},
  }))
  assert.doesNotMatch(fallbackHtml, /data-fallback="undefined"/, 'a host stub must leave OwnPrimitives in place')
  mod.resetExternalUiPluginsForTest()
})
