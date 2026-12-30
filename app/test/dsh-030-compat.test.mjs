// Desktop compatibility tests for DeepSeek Harness (DSH) 0.3.0-rc.2:
// - Vite `/client` subpath resolution for `dsh-client-ui-primitives` & `dsh-client-ui-slots`
// - `GlobalStandardProps` (`useTheme`, `useMediaQuery`, `useMobile`, `useDocumentPortal`, `useDocumentViewport`)
// - `uiSession.pendingInteractions`, dotted `uiSession.*`, and `uiResponsive` in third-party DSH plugin bridge
// - `session/not-found` feedback error code
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { build } from 'esbuild'
import { createOwnPrimitivesPlugin, resolveDshClientEntry, tryResolveDshClientEntry, tryResolveDshClientSubpath } from '../vite.config.js'
import { createUiPluginsResource } from '../engine/ui-plugins.js'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const appRequire = createRequire(import.meta.url)

const entryCode = `
  import * as React from 'react'
  export { React }
  export { renderToStaticMarkup } from 'react-dom/server'
  export { createSlotRegistry, SlotComponent, SlotOutlet } from './ui/src/slots.js'
  export { createDshSessionServices } from './ui/src/dsh-session-services.js'
  export { createDshClientLoader } from './ui/src/dsh-client-bridge.js'
  export { feedbackErrorMessage } from './ui/src/classic-feedback-state.js'
  export { createSource } from '../ds-bot/src/client/sources.js'
  export { InteractionTail, PLUGIN_REQUEST_KINDS } from '../ds-bot/src/client/plugin-tail.js'
  export { DESKTOP_REQUEST_KINDS } from './ui/src/chat-tail.js'
  export { makeTailContext, visibleKinds } from '../ds-bot/src/client/request-registry.js'
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  nodePaths: [`${appDir}/node_modules`],
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server', '@deepseek-ai/dsh-client-ui-primitives', 'qrcode-generator', '@dagrejs/dagre', 'jsonrepair', '@xyflow/react', 'mafs', 'maplibre-gl'],
  plugins: [{
    name: 'stub-dsh-primitives',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives', namespace: 'stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          import { createElement as h } from 'react'
          const Dummy = ({ children }) => h('div', null, children)
          export const MarkdownText = ({ text, children }) => h('div', null, text ?? children)
          export const Tooltip = Dummy
          export const writeClipboard = async () => {}
          export const Shimmer = Dummy
          export const Button = ({ children, ...p }) => h('button', p, children)
          export const Modal = Dummy
          export const ConnectionIndicator = () => null
          export const useDshLocale = () => 'en'
          export const IconDownloadOutlineRegular = () => null
          export const IconLoadingOutlineRegular = () => null
          export const IconCheckOutlineRegular = () => null
          export const IconCopyOutlineRegular = () => null
          export const IconCloseOutlineRegular = () => null
          export const IconChevronDownOutlineRegular = () => null
          export const IconChevronRightOutlineRegular = () => null
        `,
        loader: 'js',
      }))
    },
  }],
})

const mod = { exports: {} }
const vmGlobals = {
  module: mod,
  exports: mod.exports,
  require: (id) => {
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
    return appRequire(id)
  },
  console,
  process,
  URL,
  URLSearchParams,
  AbortController,
  AbortSignal,
  setTimeout,
  clearTimeout,
  queueMicrotask,
  Promise,
  Map,
  Set,
  WeakMap,
  Proxy,
  Reflect,
  Symbol,
  Object,
  Array,
  String,
  Number,
  Boolean,
  JSON,
  Date,
  Math,
  RegExp,
  Error,
  TypeError,
}
runInNewContext(outputFiles[0].text, vmGlobals)

const {
  React,
  renderToStaticMarkup,
  createSlotRegistry,
  SlotComponent,
  SlotOutlet,
  createDshSessionServices,
  createDshClientLoader,
  feedbackErrorMessage,
  createSource,
  InteractionTail,
  makeTailContext,
} = mod.exports
const h = React.createElement

test('vite resolveDshClientEntry prefers /client subpath on DSH 0.3.0 and maps lazy bridge entries instead of bare slots alias', () => {
  // Use a POSIX URL-to-path converter for synthetic `file:///app/...` fixtures because
  // Node's `fileURLToPath` rejects drive-less file URLs on Windows (ERR_INVALID_FILE_URL_PATH).
  const posixUrlToPath = url => new URL(url).pathname
  const resolve030 = (spec) => {
    if (spec === '@deepseek-ai/dsh-client-ui-primitives/client') return 'file:///app/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js'
    if (spec === '@deepseek-ai/dsh-client-ui-slots/client') return 'file:///app/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js'
    return `file:///app/node_modules/${spec}/lib/index.js`
  }
  assert.equal(
    resolveDshClientEntry('@deepseek-ai/dsh-client-ui-primitives', resolve030, posixUrlToPath, '/'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js',
  )
  assert.equal(
    resolveDshClientEntry('@deepseek-ai/dsh-client-ui-slots', resolve030, posixUrlToPath, '/'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js',
  )
  assert.equal(
    tryResolveDshClientSubpath('@deepseek-ai/dsh-client-ui-slots', resolve030, posixUrlToPath, '/'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js',
  )

  const resolve022 = (spec) => {
    if (spec.endsWith('/client')) throw new Error('ERR_PACKAGE_PATH_NOT_EXPORTED')
    return `file:///app/node_modules/${spec}/dist/index.js`
  }
  assert.equal(
    resolveDshClientEntry('@deepseek-ai/dsh-client-ui-primitives', resolve022, posixUrlToPath, '/'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/dist/index.js',
  )
  assert.equal(
    tryResolveDshClientEntry('@deepseek-ai/dsh-client-ui-slots', resolve022, posixUrlToPath, '/'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-slots/dist/index.js',
  )
  assert.equal(
    tryResolveDshClientSubpath('@deepseek-ai/dsh-client-ui-slots', resolve022, posixUrlToPath, '/'),
    null,
  )
  assert.equal(
    tryResolveDshClientEntry('@deepseek-ai/nonexistent-pkg', () => { throw new Error('ERR_MODULE_NOT_FOUND') }, posixUrlToPath, '/'),
    null,
  )

  // Lazy bridge entry files redirect to the resolved /client or root target, while bare
  // `@deepseek-ai/dsh-client-ui-slots` is NOT aliased to a zero-export `/client` script.
  const plugin030 = createOwnPrimitivesPlugin({
    sep: '/',
    primitives: '/app/ui/src/primitives.js',
    dshClientPrimitivesReal: '/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js',
    dshClientSlotsReal: '/app/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js',
  })
  assert.equal(
    plugin030.resolveId('./dsh-client-primitives-entry.js', '/app/ui/src/dsh-client-bridge.js'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js',
  )
  assert.equal(
    plugin030.resolveId('./dsh-client-slots-entry.js', '/app/ui/src/dsh-client-bridge.js'),
    '/app/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js',
  )
  assert.equal(
    plugin030.resolveId('@deepseek-ai/dsh-client-ui-slots', '/app/ui/src/dsh-client-bridge.js'),
    null,
  )
  assert.equal(
    plugin030.resolveId('@deepseek-ai/dsh-client-ui-slots/client', '/app/ui/src/dsh-client-bridge.js'),
    null,
  )
})

test('createDshClientLoader materializes both 0.2.2 ESM and 0.3.0 __ModuleLoader__.load slots & primitives without throwing in Node/SSR', async () => {
  // 1. DSH 0.2.2-rc.5 shape: direct ESM named exports for slots & primitives.
  const Slots022 = { SlotCore: class SlotCore022 {}, resolveSlotLabel: label => String(label) }
  const Prims022 = { Button: () => 'btn-022', MarkdownText: () => 'md-022' }
  const target022 = {}
  let seen022 = null
  const loader022 = createDshClientLoader({
    targetGlobal: target022,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-slots': async () => Slots022,
      '@deepseek-ai/dsh-client-ui-primitives': async () => Prims022,
    },
    scriptLoader: async () => {
      target022.__ModuleLoader__.load({
        id: 'plugin-022',
        factory: (req) => ({
          apply() {
            seen022 = {
              slots: req('@deepseek-ai/dsh-client-ui-slots'),
              primitives: req('@deepseek-ai/dsh-client-ui-primitives'),
            }
          },
        }),
      })
    },
  })
  const mount022 = await loader022.loadDshClientPlugin({ packageName: 'plugin-022', url: '/plugins/p022/client.js' })
  mount022({ id: 'plugin-022', slots: createSlotRegistry(), effect: () => () => {} })
  assert.equal(seen022?.slots, Slots022)
  assert.equal(seen022?.primitives, Prims022)

  // 2. DSH 0.3.0-rc.2 shape: `/client` scripts have ZERO ESM exports (`{}`) and register via
  // `window.__ModuleLoader__.load({ id, meta, factory })` (plus inline local chunks).
  const SlotCore030 = class SlotCore030 {}
  const Button030 = () => 'btn-030'
  const target030 = {}
  let loaderReadyBeforeSlots = false
  let loaderReadyBeforePrims = false
  let seen030 = null
  const loader030 = createDshClientLoader({
    targetGlobal: target030,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-slots': async () => {
        loaderReadyBeforeSlots = typeof target030.__ModuleLoader__?.load === 'function'
        target030.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-slots',
          meta: () => ({}),
          factory: () => ({
            SlotCore: SlotCore030,
            resolveSlotLabel: label => (typeof label === 'function' ? label() : label),
            apply() {},
          }),
        })
        return {}
      },
      '@deepseek-ai/dsh-client-ui-primitives': async () => {
        loaderReadyBeforePrims = typeof target030.__ModuleLoader__?.load === 'function'
        target030.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          chunk: 'client.rolldown-runtime.js',
          factory: () => ({ runtimeTag: 'rolldown-ok' }),
        })
        target030.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          deps: ['./client.rolldown-runtime.js'],
          meta: () => ({
            stylesheets: {
              'src/client/Button.module.css': { text: () => '.btn-030{display:inline-flex}' },
            },
          }),
          factory: (req) => {
            const rt = req('./client.rolldown-runtime.js')
            const reactMod = req('react')
            return {
              Button: Button030,
              runtimeTag: rt.runtimeTag,
              hasReact: typeof reactMod?.createElement === 'function',
              apply() {},
            }
          },
        })
        return {}
      },
    },
    scriptLoader: async () => {
      target030.__ModuleLoader__.load({
        id: 'plugin-030',
        factory: (req) => ({
          apply() {
            seen030 = {
              slots: req('@deepseek-ai/dsh-client-ui-slots'),
              slotsClient: req('@deepseek-ai/dsh-client-ui-slots/client'),
              primitives: req('@deepseek-ai/dsh-client-ui-primitives'),
              primitivesClient: req('@deepseek-ai/dsh-client-ui-primitives/client'),
            }
          },
        }),
      })
    },
  })
  const mount030 = await loader030.loadDshClientPlugin({ packageName: 'plugin-030', url: '/plugins/p030/client.js' })
  mount030({ id: 'plugin-030', slots: createSlotRegistry(), effect: () => () => {} })
  assert.equal(loaderReadyBeforeSlots, true, '__ModuleLoader__ must be installed before slots /client script runs')
  assert.equal(loaderReadyBeforePrims, true, '__ModuleLoader__ must be installed before primitives /client script runs')
  assert.equal(seen030?.slots?.SlotCore, SlotCore030)
  assert.equal(seen030?.slotsClient, seen030?.slots)
  assert.equal(seen030?.primitives?.Button, Button030)
  assert.equal(seen030?.primitives?.runtimeTag, 'rolldown-ok')
  assert.equal(seen030?.primitives?.hasReact, true)
  assert.equal(seen030?.primitivesClient, seen030?.primitives)

  // 3. Fallback safety: empty `{}`, 0.3.0 host-stub `{ apply() {} }`, or SSR-throwing factory
  // must NEVER seed empty `{}` for primitives — always fall back cleanly to OwnPrimitives.
  for (const [label, primLoader] of [
    ['empty-esm', async () => ({})],
    ['host-stub-apply-only', async () => ({ apply() {} })],
    ['empty-factory', async ({ targetGlobal }) => {
      targetGlobal.__ModuleLoader__.load({ id: '@deepseek-ai/dsh-client-ui-primitives', factory: () => ({}) })
      return {}
    }],
    ['ssr-throwing-factory', async ({ targetGlobal }) => {
      targetGlobal.__ModuleLoader__.load({
        id: '@deepseek-ai/dsh-client-ui-primitives',
        factory: () => { throw new ReferenceError('document is not defined') },
      })
      return {}
    }],
  ]) {
    const targetFallback = {}
    let seenFallback = null
    const loaderFallback = createDshClientLoader({
      targetGlobal: targetFallback,
      seedLoaders: {
        '@deepseek-ai/dsh-client-ui-slots': async () => ({ apply() {} }),
        '@deepseek-ai/dsh-client-ui-primitives': primLoader,
      },
      scriptLoader: async () => {
        targetFallback.__ModuleLoader__.load({
          id: `plugin-fallback-${label}`,
          factory: (req) => ({
            apply() {
              seenFallback = req('@deepseek-ai/dsh-client-ui-primitives')
            },
          }),
        })
      },
    })
    const mountFallback = await loaderFallback.loadDshClientPlugin({
      packageName: `plugin-fallback-${label}`,
      url: `/plugins/${label}/client.js`,
    })
    mountFallback({ id: `plugin-fallback-${label}`, slots: createSlotRegistry(), effect: () => () => {} })
    assert.ok(
      seenFallback
        && Object.keys(seenFallback).length > 0
        && typeof seenFallback.Button === 'function'
        && typeof seenFallback.Modal === 'function'
        && seenFallback.MarkdownText !== undefined,
      `${label}: primitives seed must fall back to non-empty OwnPrimitives instead of {}`,
    )
  }
})

test('SlotComponent and SlotOutlet supply DSH 0.3.0 GlobalStandardProps', () => {
  const registry = createSlotRegistry()
  let received = null
  function PluginView(props) {
    received = {
      scheme: props.useTheme?.(s => s.active.colorScheme),
      narrow: props.useMediaQuery?.('(max-width: 600px)'),
      mobile: props.useMobile?.(),
      viewport: props.useDocumentViewport?.(),
      hasPortal: typeof props.useDocumentPortal === 'function',
    }
    const Portal = props.useDocumentPortal()
    return h('div', null, h(Portal, null, h('span', null, 'portal-child')))
  }
  registry.register({ name: 'tool.call.toolview', key: 'demo', pluginId: 'pkg-demo' }, PluginView)
  const html = renderToStaticMarkup(h(SlotOutlet, {
    registry,
    name: 'tool.call.toolview',
    slotKey: 'demo',
    props: { value: 1 },
  }))
  assert.equal(received?.scheme, 'light')
  assert.equal(received?.narrow, false)
  assert.equal(received?.mobile, false)
  assert.equal(typeof received?.viewport?.width, 'number')
  assert.equal(typeof received?.viewport?.height, 'number')
  assert.equal(received?.hasPortal, true)
  assert.match(html, /data-document-portal/)
  assert.match(html, /data-plugin="pkg-demo"/)
  assert.match(html, /portal-child/)

  // Explicit entry.inject hooks override standard defaults cleanly.
  let overridden = null
  const CustomView = ({ useTheme }) => { overridden = useTheme(s => s.active.colorScheme); return null }
  const entry = {
    component: CustomView,
    inject: { useTheme: sel => sel({ active: { colorScheme: 'dark' } }) },
  }
  renderToStaticMarkup(h(SlotComponent, { entry, owner: {}, registry }))
  assert.equal(overridden, 'dark')

  // Settings sections without custom bindings and right-pane plugin tabs also route through SlotComponent.
  let settingsTheme = null
  const PlainSettingsSection = ({ useTheme }) => { settingsTheme = useTheme?.(s => s.active.colorScheme); return null }
  registry.register({ name: 'settings.section', id: 'plain-sec', pluginId: 'pkg-plain' }, PlainSettingsSection)
  renderToStaticMarkup(h(SlotComponent, { entry: registry.list('settings.section').find(e => e.id === 'plain-sec'), owner: {}, registry }))
  assert.equal(settingsTheme, 'light', 'plain settings section receives useTheme via SlotComponent')

  let paneMobile = null
  let paneTheme = null
  const PlainRightTab = ({ useMobile, useTheme }) => {
    paneMobile = useMobile?.()
    paneTheme = useTheme?.(s => s.active.colorScheme)
    return null
  }
  registry.register({
    name: 'sidebar.right.pane.tab',
    id: 'plain-tab',
    pluginId: 'pkg-plain',
    inject: { useTheme: sel => sel({ active: { colorScheme: 'dark' } }) },
  }, PlainRightTab)
  renderToStaticMarkup(h(SlotComponent, { entry: registry.list('sidebar.right.pane.tab').find(e => e.id === 'plain-tab'), owner: { visible: true }, registry }))
  assert.equal(paneMobile, false, 'right-pane plugin tab receives default useMobile via SlotComponent')
  assert.equal(paneTheme, 'dark', 'right-pane plugin tab keeps entry.inject hook overrides via SlotComponent')
})

test('dsh-session-services and dsh-client-bridge expose pendingInteractions, dotted uiSession.*, and uiResponsive', async () => {
  const shown = createSource('s1')
  const sessions = createSource({ ids: ['s1'], byId: { s1: { title: 'Test' } } })
  const approval = { kind: 'approval', id: 'a1', toolName: 'bash' }
  const status = createSource(new Map([['s1', { running: true, pendingInteraction: approval }]]))
  const roster = createSource({ ready: true, bots: [], rooms: [], agents: [], byId: {}, roomsById: {} })
  const sessionServices = createDshSessionServices({ shown, sessions, status, roster })

  assert.equal(sessionServices.uiSession.pendingInteractions.getSnapshot().get('s1'), approval)
  assert.equal(sessionServices.uiSession.sessionStatus.getSnapshot().get('s1')?.running, true)

  const targetGlobal = {}
  const loader = createDshClientLoader({
    targetGlobal,
    scriptLoader: async () => {
      targetGlobal.__ModuleLoader__.load({
        id: 'test-030-plugin',
        factory: () => ({
          apply(dshCtx) {
            seen = {
              hasResponsive: dshCtx.has('uiResponsive'),
              mobile: dshCtx.get('uiResponsive')?.isMobile(),
              hasRuntimeOnlyUiSession: dshCtx.has('uiSession'),
              hasRemoteSpeech: dshCtx.has('remote.speech'),
              hasColonRemoteSpeech: dshCtx.has('remote:speech'),
              hasRemoteProto: dshCtx.has('remote.toString'),
              hasColonRemoteProto: dshCtx.has('remote:toString'),
              remoteProto: dshCtx.get('remote.toString'),
              hasRemoteEmpty: dshCtx.has('remote.'),
              hasColonRemoteEmpty: dshCtx.has('remote:'),
              hasDottedAdapter: dshCtx.has('uiSession.adapter'),
              hasColonAdapter: dshCtx.has('uiSession:adapter'),
              hasDottedStatus: dshCtx.has('uiSession.sessionStatus'),
              hasColonStatus: dshCtx.has('uiSession:sessionStatus'),
              hasDottedPending: dshCtx.has('uiSession.pendingInteractions'),
              hasColonPending: dshCtx.has('uiSession:pendingInteractions'),
              hasDottedProto: dshCtx.has('uiSession.toString'),
              hasColonProto: dshCtx.has('uiSession:toString'),
              dottedProto: dshCtx.get('uiSession.toString'),
              hasDottedConstructor: dshCtx.has('uiSession.constructor'),
              dottedConstructor: dshCtx.get('uiSession.constructor'),
              hasDottedEmpty: dshCtx.has('uiSession.'),
              hasColonEmpty: dshCtx.has('uiSession:'),
              hasMissing: dshCtx.has('nonexistentService'),
              dottedAdapter: dshCtx.get('uiSession.adapter')?.current?.getSnapshot()?.key,
              colonAdapter: dshCtx.get('uiSession:adapter')?.current?.getSnapshot()?.key,
              propAdapter: dshCtx['uiSession.adapter']?.current?.getSnapshot()?.key,
              propColonAdapter: dshCtx['uiSession:adapter']?.current?.getSnapshot()?.key,
              dottedPending: dshCtx.get('uiSession.pendingInteractions')?.getSnapshot()?.get('s1'),
              colonPending: dshCtx.get('uiSession:pendingInteractions')?.getSnapshot()?.get('s1'),
              dottedStatus: dshCtx.get('uiSession.sessionStatus')?.getSnapshot()?.get('s1'),
              colonStatus: dshCtx.get('uiSession:sessionStatus')?.getSnapshot()?.get('s1'),
              propPending: dshCtx['uiSession.pendingInteractions']?.getSnapshot()?.get('s1'),
              propColonPending: dshCtx['uiSession:pendingInteractions']?.getSnapshot()?.get('s1'),
              propStatus: dshCtx['uiSession.sessionStatus']?.getSnapshot()?.get('s1'),
              propColonStatus: dshCtx['uiSession:sessionStatus']?.getSnapshot()?.get('s1'),
            }
          },
        }),
      })
    },
  })
  let seen = null
  const mount = await loader.loadDshClientPlugin(
    { packageName: 'test-030-plugin', url: '/plugins/test-030-plugin/client.js' },
    {
      runtime: {
        get: name => sessionServices[name],
      },
    },
  )
  const cleanups = []
  // Omit `uiSession` from ctx.get/ctx.has so runtime-only injection + `has()` parity is exercised.
  mount({
    id: 'test-030-plugin',
    slots: createSlotRegistry(),
    get: () => undefined,
    has: () => false,
    effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); return () => {} },
  })
  assert.equal(seen?.hasResponsive, true)
  assert.equal(seen?.mobile, false)
  assert.equal(seen?.hasRuntimeOnlyUiSession, true)
  assert.equal(seen?.hasRemoteSpeech, true)
  assert.equal(seen?.hasColonRemoteSpeech, true)
  assert.equal(seen?.hasRemoteProto, false)
  assert.equal(seen?.hasColonRemoteProto, false)
  assert.equal(seen?.remoteProto, undefined)
  assert.equal(seen?.hasRemoteEmpty, false)
  assert.equal(seen?.hasColonRemoteEmpty, false)
  assert.equal(seen?.hasDottedAdapter, true)
  assert.equal(seen?.hasColonAdapter, true)
  assert.equal(seen?.hasDottedStatus, true)
  assert.equal(seen?.hasColonStatus, true)
  assert.equal(seen?.hasDottedPending, true)
  assert.equal(seen?.hasColonPending, true)
  assert.equal(seen?.hasDottedProto, false)
  assert.equal(seen?.hasColonProto, false)
  assert.equal(seen?.dottedProto, undefined)
  assert.equal(seen?.hasDottedConstructor, false)
  assert.equal(seen?.dottedConstructor, undefined)
  assert.equal(seen?.hasDottedEmpty, false)
  assert.equal(seen?.hasColonEmpty, false)
  assert.equal(seen?.hasMissing, false)
  assert.equal(seen?.dottedAdapter, 's1')
  assert.equal(seen?.colonAdapter, 's1')
  assert.equal(seen?.propAdapter, 's1')
  assert.equal(seen?.propColonAdapter, 's1')
  assert.equal(seen?.dottedPending, approval)
  assert.equal(seen?.colonPending, approval)
  assert.equal(seen?.dottedStatus?.running, true)
  assert.equal(seen?.colonStatus?.running, true)
  assert.equal(seen?.propPending, approval)
  assert.equal(seen?.propColonPending, approval)
  assert.equal(seen?.propStatus?.running, true)
  assert.equal(seen?.propColonStatus?.running, true)
  for (const fn of cleanups) fn()
})

test('classic-feedback-state maps all four DSH 0.3.0 feedback rejection codes', () => {
  assert.equal(
    feedbackErrorMessage({ code: 'session/not-found' }, 'fallback'),
    feedbackErrorMessage({ code: 'session-not-found' }, 'fallback'),
  )
  assert.match(feedbackErrorMessage({ code: 'session/agent-busy' }, 'fallback'), /busy/i)
  assert.match(feedbackErrorMessage({ code: 'session/writer-held' }, 'fallback'), /another window/i)
  assert.match(feedbackErrorMessage({ code: 'gateway/internal' }, 'fallback'), /feedback/i)
})

test('slots registry declares DSH 0.3.0 general group item slots, settings.notice, useResource, and full ThemeSnapshot', () => {
  const reg = createSlotRegistry()
  assert.ok(reg.spec('settings.notice'))
  assert.ok(reg.spec('settings.general.group'))
  for (const group of ['display', 'interaction', 'notifications', 'data', 'updates']) {
    assert.ok(reg.spec(`settings.general.group.${group}.item`), `missing group slot ${group}`)
  }
  let captured
  const Probe = (props) => {
    captured = { theme: props.useTheme(s => s), hasUseResource: typeof props.useResource === 'function' }
    return h('div', null, 'ok')
  }
  renderToStaticMarkup(h(SlotComponent, { entry: { component: Probe, pluginId: 'p1' }, owner: {}, registry: reg }))
  assert.equal(captured.hasUseResource, true)
  assert.equal(typeof captured.theme?.active?.tokens, 'object')
  assert.ok(Array.isArray(captured.theme?.themes))
  assert.equal(typeof captured.theme?.revision, 'number')
})

test('desktop and plugin admit group Worker questions without exposing private cards', () => {
  const { DESKTOP_REQUEST_KINDS, PLUGIN_REQUEST_KINDS, visibleKinds } = mod.exports
  const question = { id: 'w1', botId: 'a', roomId: 'r', status: 'needs_input', title: 'Group check', report: { summary: 'Which file?' } }
  const room = { id: 'r', sessionId: 'r-current', workers: [question] }
  const ctx = makeTailContext({
    sessionId: room.sessionId, isRoom: true,
    hooks: { useRoster: select => select({ roomsById: { r: room, [room.sessionId]: room }, byId: {} }) },
  })
  for (const registry of [DESKTOP_REQUEST_KINDS, PLUGIN_REQUEST_KINDS]) {
    const kinds = visibleKinds(registry, ctx).map(item => item.kind)
    assert.ok(kinds.includes('worker-question'))
    assert.ok(!kinds.includes('request_secret'))
  }
  const card = PLUGIN_REQUEST_KINDS.find(item => item.kind === 'worker-question')
  assert.match(renderToStaticMarkup(card.render(ctx)), /Which file\?/)
  assert.equal(renderToStaticMarkup(card.render({ ...ctx, sessionId: room.id })), '')
  assert.equal(renderToStaticMarkup(card.render({ ...ctx, sessionId: 'another-room' })), '')
})

test('PluginTail InteractionTail renders DSH 0.3.0 split usePendingInteractions even when useSessionStatus omits pendingInteraction', () => {
  const approval = { kind: 'approval', id: 'apv-030', toolName: 'bash', command: 'echo hi', answer: () => {} }
  const tailCtx = makeTailContext({
    sessionId: 's1',
    botId: 'b1',
    hooks: {
      useSessionStatus: sel => sel(new Map([['s1', { running: true }]])),
      usePendingInteractions: sel => sel(new Map([['s1', approval]])),
      useCards: sel => sel({}),
      useRoster: sel => sel({ byId: { b1: { name: 'Alpha' } } }),
    },
  })
  const html = renderToStaticMarkup(h(InteractionTail, { ctx: tailCtx }))
  assert.match(html, /data-approval-card/)
  assert.match(html, /echo hi/)
  assert.match(html, /Allow Alpha to run this command/)
})

test('createUiPluginsResource serves built-in DSH 0.3.0 seed split chunks and KaTeX fonts while blocking .map and traversal', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-seed-assets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const libDir = join(root, 'lib')
  mkdirSync(join(libDir, 'assets', 'vendor', 'katex', 'dist', 'fonts'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"name":"@deepseek-ai/dsh-client-ui-primitives"}')
  writeFileSync(join(libDir, 'client.python.js'), 'window.__ModuleLoader__.load({id:"@deepseek-ai/dsh-client-ui-primitives",chunk:"client.python.js",factory:()=>({lang:"python"})})')
  writeFileSync(join(libDir, 'client.python.js.map'), '{"version":3}')
  writeFileSync(join(libDir, 'assets', 'vendor', 'katex', 'dist', 'fonts', 'KaTeX_Main-Regular.woff2'), 'woff2-bytes')

  const handler = createUiPluginsResource({
    getSnapshot: async () => ({ uiPluginsDir: root, plugins: [], roots: new Map() }),
    authorizeRequest: () => undefined,
    resolveSeedDir: (pkg) => (pkg === '@deepseek-ai/dsh-client-ui-primitives' ? libDir : null),
  })
  const base = 'http://127.0.0.1/api/ui-plugins/files/%40deepseek-ai%2Fdsh-client-ui-primitives/'

  const chunkRes = await handler(new Request(`${base}client.python.js`), { principal: { kind: 'owner' } })
  assert.equal(chunkRes.status, 200)
  assert.match(chunkRes.headers.get('content-type') ?? '', /javascript/)
  assert.match(await chunkRes.text(), /client\.python\.js/)

  const fontRes = await handler(new Request(`${base}assets/vendor/katex/dist/fonts/KaTeX_Main-Regular.woff2`), { principal: { kind: 'owner' } })
  assert.equal(fontRes.status, 200)
  assert.equal(fontRes.headers.get('content-type'), 'font/woff2')
  assert.equal(await fontRes.text(), 'woff2-bytes')

  const mapRes = await handler(new Request(`${base}client.python.js.map`), { principal: { kind: 'owner' } })
  assert.equal(mapRes.status, 403, '.map source maps must stay blocked')

  const traversalRes = await handler(new Request(`${base}..%2Fpackage.json`), { principal: { kind: 'owner' } })
  assert.equal(traversalRes.status, 403, 'path traversal outside lib/ must stay blocked')
})

test('createDshClientLoader resolves primitives require.async split chunks, KaTeX asset URLs, concurrent loaders, and stylesheet remounts after invalidate', async () => {
  const sharedTarget = {}
  const loadedUrls = []
  let resolvedFontUrl = ''
  let loadedLang = null

  const makeSeedLoaders = () => ({
    '@deepseek-ai/dsh-client-ui-slots': async () => {
      sharedTarget.__ModuleLoader__.load({
        id: '@deepseek-ai/dsh-client-ui-slots',
        factory: () => ({ SlotCore: class SlotCore {}, apply() {} }),
      })
      return {}
    },
    '@deepseek-ai/dsh-client-ui-primitives': async () => {
      sharedTarget.__ModuleLoader__.load({
        id: '@deepseek-ai/dsh-client-ui-primitives',
        meta: () => ({
          stylesheets: {
            katex: {
              text: ({ asset }) => {
                resolvedFontUrl = asset('plugins/@deepseek-ai/dsh-client-ui-primitives/assets/vendor/katex/dist/fonts/KaTeX_Main-Regular.woff2')
                return `@font-face{src:url(${resolvedFontUrl})}`
              },
            },
          },
        }),
        factory: (req) => ({
          Button: () => 'btn',
          loadPython: () => req.async('./client.python.js'),
          loadRuby: () => req.async('./client.ruby.js', { deps: ['./client.c.js'] }),
          fontAsset: () => req.asset('plugins/@deepseek-ai/dsh-client-ui-primitives/assets/vendor/katex/dist/fonts/KaTeX_Main-Regular.woff2'),
          apply() {},
        }),
      })
      return {}
    },
  })

  const loaderA = createDshClientLoader({
    targetGlobal: sharedTarget,
    seedLoaders: makeSeedLoaders(),
    scriptLoader: async (url) => {
      loadedUrls.push(url)
      if (url.endsWith('/client.python.js')) {
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          chunk: 'client.python.js',
          factory: () => ({ lang: 'python' }),
        })
        return
      }
      if (url.endsWith('/client.ruby.js')) {
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          chunk: 'client.ruby.js',
          deps: ['./client.c.js'],
          factory: (req) => ({ lang: 'ruby', dep: req('./client.c.js').lang }),
        })
        return
      }
      if (url.endsWith('/client.c.js')) {
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          chunk: 'client.c.js',
          factory: () => ({ lang: 'c' }),
        })
        return
      }
      sharedTarget.__ModuleLoader__.load({
        id: 'plugin-a',
        factory: (req) => ({
          apply() {
            const prims = req('@deepseek-ai/dsh-client-ui-primitives')
            resolvedFontUrl = prims.fontAsset()
            loadedLang = Promise.all([prims.loadPython(), prims.loadRuby()])
          },
        }),
      })
    },
  })
  const loaderB = createDshClientLoader({
    targetGlobal: sharedTarget,
    seedLoaders: makeSeedLoaders(),
    scriptLoader: async () => {
      sharedTarget.__ModuleLoader__.load({
        id: 'plugin-b',
        factory: (req) => ({
          apply() {
            assert.equal(typeof req('@deepseek-ai/dsh-client-ui-slots').SlotCore, 'function')
          },
        }),
      })
    },
  })

  const [mountA, mountB] = await Promise.all([
    loaderA.loadDshClientPlugin({ packageName: 'plugin-a', url: '/plugins/a/client.js' }),
    loaderB.loadDshClientPlugin({ packageName: 'plugin-b', url: '/plugins/b/client.js' }),
  ])
  mountA({ id: 'plugin-a', slots: createSlotRegistry(), effect: () => () => {} })
  mountB({ id: 'plugin-b', slots: createSlotRegistry(), effect: () => () => {} })

  assert.equal(
    resolvedFontUrl,
    '/api/ui-plugins/files/%40deepseek-ai%2Fdsh-client-ui-primitives/assets/vendor/katex/dist/fonts/KaTeX_Main-Regular.woff2',
  )
  const [pyChunk, rbChunk] = await loadedLang
  assert.deepEqual(pyChunk, { lang: 'python' })
  assert.deepEqual(rbChunk, { lang: 'ruby', dep: 'c' })
  assert.ok(
    loadedUrls.includes('/api/ui-plugins/files/%40deepseek-ai%2Fdsh-client-ui-primitives/client.python.js'),
    `expected split chunk URL, got ${JSON.stringify(loadedUrls)}`,
  )
  assert.ok(
    loadedUrls.includes('/api/ui-plugins/files/%40deepseek-ai%2Fdsh-client-ui-primitives/client.c.js'),
    `expected transitive dep chunk URL, got ${JSON.stringify(loadedUrls)}`,
  )

  // Verify stylesheet remounts after invalidate() when document.head exists.
  const prevDoc = vmGlobals.document
  const styles = []
  vmGlobals.document = {
    head: {
      append(el) { styles.push(el) },
      querySelector: () => null,
      querySelectorAll(sel) {
        const m = /data-plugin="([^"]+)"/.exec(sel)
        if (!m) return []
        return styles.filter(el => el.attrs['data-plugin'] === m[1])
      },
    },
    querySelectorAll(sel) {
      const m = /data-plugin="([^"]+)"/.exec(sel)
      if (!m) return []
      return styles.filter(el => el.attrs['data-plugin'] === m[1])
    },
    getElementById: () => null,
    createElement() {
      const el = {
        attrs: {},
        textContent: '',
        setAttribute(k, v) { this.attrs[k] = v },
        remove() {
          const i = styles.indexOf(el)
          if (i >= 0) styles.splice(i, 1)
        },
      }
      return el
    },
  }
  try {
    loaderA.invalidate('@deepseek-ai/dsh-client-ui-primitives')
    // Before reload, an already-materialized plugin must not receive the aborted seed module.
    assert.throws(
      () => mountA({ id: 'plugin-a', slots: createSlotRegistry(), effect: () => () => {} }),
      /not available in DS Bot desktop/,
    )
    loadedLang = null
    const mountA2 = await loaderA.loadDshClientPlugin({ packageName: 'plugin-a', url: '/plugins/a/client.js' })
    mountA2({ id: 'plugin-a', slots: createSlotRegistry(), effect: () => () => {} })
    const [pyChunk2, rbChunk2] = await loadedLang
    assert.deepEqual(pyChunk2, { lang: 'python' })
    assert.deepEqual(rbChunk2, { lang: 'ruby', dep: 'c' })
    assert.ok(
      styles.some(el => el.attrs['data-plugin'] === '@deepseek-ai/dsh-client-ui-primitives' && el.textContent.includes('KaTeX_Main-Regular.woff2')),
      'seed meta stylesheets must re-mount after invalidate()',
    )
  } finally {
    if (prevDoc === undefined) delete vmGlobals.document
    else vmGlobals.document = prevDoc
  }
})

test('createDshClientLoader does not resurrect invalidated seeds across overlapping in-flight getSeeds reloads', async () => {
  const sharedTarget = {}
  let slotsLoadCount = 0
  let primsLoadCount = 0
  let releaseFirstSlots = null
  let releaseSecondSlots = null

  let seen = null
  const loader = createDshClientLoader({
    targetGlobal: sharedTarget,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-slots': async () => {
        slotsLoadCount += 1
        const gen = slotsLoadCount
        if (gen === 2) await new Promise((resolve) => { releaseFirstSlots = resolve })
        if (gen === 3) await new Promise((resolve) => { releaseSecondSlots = resolve })
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-slots',
          factory: () => ({ slotGen: gen, apply() {} }),
        })
        return {}
      },
      '@deepseek-ai/dsh-client-ui-primitives': async () => {
        primsLoadCount += 1
        const gen = primsLoadCount
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          factory: (req) => ({
            primGen: gen,
            depSlotGen: req('@deepseek-ai/dsh-client-ui-slots').slotGen,
            apply() {},
          }),
        })
        return {}
      },
    },
    scriptLoader: async () => {
      sharedTarget.__ModuleLoader__.load({
        id: 'plugin-overlap',
        factory: (req) => ({
          apply() {
            const prims = req('@deepseek-ai/dsh-client-ui-primitives')
            seen = {
              slotGen: req('@deepseek-ai/dsh-client-ui-slots').slotGen,
              primGen: prims.primGen,
              depSlotGen: prims.depSlotGen,
            }
          },
        }),
      })
    },
  })

  // Warm initial epoch (gen 1).
  const mount1 = await loader.loadDshClientPlugin({ packageName: 'plugin-overlap', url: '/plugins/overlap/client.js' })
  mount1({ id: 'plugin-overlap', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual(seen, { slotGen: 1, primGen: 1, depSlotGen: 1 })

  // Start reload (gen 2), invalidate primitives while slots gen 2 is suspended,
  // then start gen 3 and invalidate slots again while gen 3 is suspended.
  loader.invalidate('@deepseek-ai/dsh-client-ui-slots')
  const pendingLoad = loader.loadDshClientPlugin({ packageName: 'plugin-overlap', url: '/plugins/overlap/client.js' })
  await Promise.resolve()
  assert.equal(typeof releaseFirstSlots, 'function')

  loader.invalidate('@deepseek-ai/dsh-client-ui-primitives')
  releaseFirstSlots()
  await new Promise(resolve => setTimeout(resolve, 10))
  // While gen 3 is suspended, primitives must remain unavailable (not resurrected by stale gen 2).
  assert.throws(
    () => mount1({ id: 'plugin-overlap', slots: createSlotRegistry(), effect: () => () => {} }),
    /not available in DS Bot desktop/,
  )
  assert.equal(typeof releaseSecondSlots, 'function')

  // Trigger an overlapping second invalidation during retry; while-loop must converge to clean gen 4.
  loader.invalidate('@deepseek-ai/dsh-client-ui-slots')
  releaseSecondSlots()

  const mount2 = await pendingLoad
  seen = null
  mount2({ id: 'plugin-overlap', slots: createSlotRegistry(), effect: () => () => {} })
  assert.equal(seen.slotGen, 4)
  assert.equal(seen.primGen, 2)
  assert.equal(seen.depSlotGen, 4)
})

test('createDshClientLoader refreshes invalidated primitives even when slots falls back to {}', async () => {
  const sharedTarget = {}
  let primsLoadCount = 0
  let seenPrim = null
  const loader = createDshClientLoader({
    targetGlobal: sharedTarget,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-slots': async () => ({}),
      '@deepseek-ai/dsh-client-ui-primitives': async () => {
        primsLoadCount += 1
        const gen = primsLoadCount
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          factory: (req) => ({
            primGen: gen,
            loadChunk: () => req.async('./client.extra.js'),
            apply() {},
          }),
        })
        return {}
      },
    },
    scriptLoader: async (url) => {
      if (url.endsWith('/client.extra.js')) {
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          chunk: 'client.extra.js',
          factory: () => ({ ok: primsLoadCount }),
        })
        return
      }
      sharedTarget.__ModuleLoader__.load({
        id: 'plugin-fallback-slots',
        factory: (req) => ({
          apply() {
            const slots = req('@deepseek-ai/dsh-client-ui-slots')
            const prims = req('@deepseek-ai/dsh-client-ui-primitives')
            seenPrim = { slots, gen: prims.primGen, chunk: prims.loadChunk() }
          },
        }),
      })
    },
  })

  const mount1 = await loader.loadDshClientPlugin({ packageName: 'plugin-fallback-slots', url: '/plugins/fs/client.js' })
  mount1({ id: 'plugin-fallback-slots', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual({ ...seenPrim.slots }, {})
  assert.equal(seenPrim.gen, 1)
  assert.deepEqual(await seenPrim.chunk, { ok: 1 })

  loader.invalidate('@deepseek-ai/dsh-client-ui-primitives')
  assert.throws(
    () => mount1({ id: 'plugin-fallback-slots', slots: createSlotRegistry(), effect: () => () => {} }),
    /not available in DS Bot desktop/,
  )

  const mount2 = await loader.loadDshClientPlugin({ packageName: 'plugin-fallback-slots', url: '/plugins/fs/client.js' })
  seenPrim = null
  mount2({ id: 'plugin-fallback-slots', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual({ ...seenPrim.slots }, {})
  assert.equal(seenPrim.gen, 2)
  assert.deepEqual(await seenPrim.chunk, { ok: 2 })

  // Invalidating slots while slots resolves to {} fallback must still allow subsequent loads to use {}.
  loader.invalidate('@deepseek-ai/dsh-client-ui-slots')
  assert.throws(
    () => mount2({ id: 'plugin-fallback-slots', slots: createSlotRegistry(), effect: () => () => {} }),
    /not available in DS Bot desktop/,
  )
  const mount3 = await loader.loadDshClientPlugin({ packageName: 'plugin-fallback-slots', url: '/plugins/fs/client.js' })
  seenPrim = null
  mount3({ id: 'plugin-fallback-slots', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual({ ...seenPrim.slots }, {})
  assert.equal(seenPrim.gen, 3)
  assert.deepEqual(await seenPrim.chunk, { ok: 3 })
})

test('createDshClientLoader drops stale concurrent multi-plugin seed registrations and post-completion late arrivals', async () => {
  const sharedTarget = {}
  let slotsLoadCount = 0
  let releaseGen2 = null
  let seenSlot = null

  const loader = createDshClientLoader({
    targetGlobal: sharedTarget,
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-slots': async () => {
        slotsLoadCount += 1
        const gen = slotsLoadCount
        if (gen === 2) await new Promise((resolve) => { releaseGen2 = resolve })
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-slots',
          factory: () => ({ slotGen: gen, apply() {} }),
        })
        return {}
      },
      '@deepseek-ai/dsh-client-ui-primitives': async () => {
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          factory: (req) => ({ depSlotGen: req('@deepseek-ai/dsh-client-ui-slots').slotGen, apply() {} }),
        })
        return {}
      },
    },
    scriptLoader: async (url) => {
      const id = url.includes('/a/') ? 'plugin-conc-a' : 'plugin-conc-b'
      sharedTarget.__ModuleLoader__.load({
        id,
        factory: (req) => ({
          apply() {
            seenSlot = {
              slotGen: req('@deepseek-ai/dsh-client-ui-slots').slotGen,
              depSlotGen: req('@deepseek-ai/dsh-client-ui-primitives').depSlotGen,
            }
          },
        }),
      })
    },
  })

  // Warm epoch 1.
  const mountA1 = await loader.loadDshClientPlugin({ packageName: 'plugin-conc-a', url: '/plugins/a/client.js' })
  mountA1({ id: 'plugin-conc-a', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual(seenSlot, { slotGen: 1, depSlotGen: 1 })

  // Plugin A starts reload (gen 2, suspended), then invalidate fires and Plugin B concurrently starts reload.
  loader.invalidate('@deepseek-ai/dsh-client-ui-slots')
  const loadA = loader.loadDshClientPlugin({ packageName: 'plugin-conc-a', url: '/plugins/a/client.js' })
  await Promise.resolve()
  assert.equal(typeof releaseGen2, 'function')

  loader.invalidate('@deepseek-ai/dsh-client-ui-slots')
  const loadB = loader.loadDshClientPlugin({ packageName: 'plugin-conc-b', url: '/plugins/b/client.js' })
  await Promise.resolve()

  // Release stale gen 2: its global __ModuleLoader__.load must be dropped, and both plugins must converge on gen 3.
  releaseGen2()
  const [mountA2, mountB2] = await Promise.all([loadA, loadB])
  seenSlot = null
  mountA2({ id: 'plugin-conc-a', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual(seenSlot, { slotGen: 3, depSlotGen: 3 })
  seenSlot = null
  mountB2({ id: 'plugin-conc-b', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual(seenSlot, { slotGen: 3, depSlotGen: 3 })

  // Post-completion late arrival on the global __ModuleLoader__ must not poison factories.
  sharedTarget.__ModuleLoader__.load({
    id: '@deepseek-ai/dsh-client-ui-slots',
    factory: () => ({ slotGen: 999, apply() {} }),
  })
  const mountA3 = await loader.loadDshClientPlugin({ packageName: 'plugin-conc-a', url: '/plugins/a/client.js' })
  seenSlot = null
  mountA3({ id: 'plugin-conc-a', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual(seenSlot, { slotGen: 3, depSlotGen: 3 })
})

test('createDshClientLoader keeps overridden slots usable when primitives reloads after invalidate(slots)', async () => {
  const sharedTarget = {}
  const customSlots = { SlotCore: class CustomSlotCore {}, marker: 'override' }
  let primsLoadCount = 0
  let seen = null
  const loader = createDshClientLoader({
    targetGlobal: sharedTarget,
    seedOverrides: { '@deepseek-ai/dsh-client-ui-slots': customSlots },
    seedLoaders: {
      '@deepseek-ai/dsh-client-ui-primitives': async () => {
        primsLoadCount += 1
        const gen = primsLoadCount
        sharedTarget.__ModuleLoader__.load({
          id: '@deepseek-ai/dsh-client-ui-primitives',
          factory: (req) => ({
            primGen: gen,
            slotsMarker: req('@deepseek-ai/dsh-client-ui-slots').marker,
            apply() {},
          }),
        })
        return {}
      },
    },
    scriptLoader: async () => {
      sharedTarget.__ModuleLoader__.load({
        id: 'plugin-override-slots',
        factory: (req) => ({
          apply() {
            const prims = req('@deepseek-ai/dsh-client-ui-primitives')
            seen = { primGen: prims.primGen, slotsMarker: prims.slotsMarker }
          },
        }),
      })
    },
  })

  const mount1 = await loader.loadDshClientPlugin({ packageName: 'plugin-override-slots', url: '/plugins/os/client.js' })
  mount1({ id: 'plugin-override-slots', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual(seen, { primGen: 1, slotsMarker: 'override' })

  loader.invalidate('@deepseek-ai/dsh-client-ui-slots')
  const mount2 = await loader.loadDshClientPlugin({ packageName: 'plugin-override-slots', url: '/plugins/os/client.js' })
  seen = null
  mount2({ id: 'plugin-override-slots', slots: createSlotRegistry(), effect: () => () => {} })
  assert.deepEqual(seen, { primGen: 2, slotsMarker: 'override' })
})

test('engine/preset-ptc.patch.yml configures and resolves customSkillDirs matching preset-standard.patch.yml', () => {
  const ptcPath = join(appDir, 'engine', 'preset-ptc.patch.yml')
  const stdPath = join(appDir, 'engine', 'preset-standard.patch.yml')
  const extractCustomSkillDirs = (patchPath, presetId) => {
    const patches = parseEntryYaml(readFileSync(patchPath, 'utf8'))
    const preset = patches.flatMap(patch => patch.insert ?? [patch]).find(row => row?.id === presetId)
    assert.ok(preset, `${presetId} must exist in ${patchPath}`)
    const skillFs = (preset.config?.plugins ?? []).find(plugin => plugin?.id === 'skill-filesystem')
    assert.ok(skillFs, `${presetId} must mount skill-filesystem`)
    return skillFs.config?.customSkillDirs
  }
  const ptcDirs = extractCustomSkillDirs(ptcPath, 'preset-ptc')
  const stdDirs = extractCustomSkillDirs(stdPath, 'preset-standard')
  assert.ok(Array.isArray(ptcDirs) && ptcDirs.length > 0, 'preset-ptc customSkillDirs must be a non-empty list')
  assert.deepEqual(ptcDirs, stdDirs, 'preset-ptc customSkillDirs must match preset-standard')
  const baseUrl = pathToFileURL(ptcPath).href
  const resolved = ptcDirs.map(entry => (typeof entry === 'string'
    ? entry
    : new Function('baseUrl', `return (${entry.__jsExpr})`)(baseUrl)))
  assert.ok(resolved.some(dir => existsSync(dir) && existsSync(join(dir, 'dsh-doc', 'SKILL.md'))), `expected dsh-doc/SKILL.md in ${resolved.join(', ')}`)
})
