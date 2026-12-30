// Lazy compatibility runtime for standard third-party DSH Web client plugins (`dsh.client`).
// This module is dynamically imported by `ui-plugin-loader.js` ONLY when `/api/ui-plugins/manifest`
// contains a `kind: 'dsh-client'` plugin, keeping zero eager bytes in the desktop first-load bundle.
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as Cordis from '@deepseek-ai/cordis'
import * as DshClientStore from './dsh-client-store-compat.js'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { getAppLocale } from './locale.js'
import { bustImportUrl } from './import-url.js'
import * as OwnPrimitives from './primitives.js'

const CLIENT_CHUNK_RE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
const CHANNEL_RE = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_RE = /^[A-Za-z0-9_$.-]+$/

const DSH_TOKEN_BRIDGE_CSS = `
html body {
  --dsw-font-family: var(--bt-font, system-ui, -apple-system, sans-serif);
  --dsw-font-markdown-code-font-family: var(--bt-mono, ui-monospace, SFMono-Regular, monospace);
  --dsw-font-xs-13: 13px;
  --dsw-font-markdown-base: 14px;
  --dsw-font-markdown-base-strong: 600;
  --dsw-font-markdown-code: 13px;
  --dsw-font-markdown-code-block: 13px;
  --dsw-font-markdown-h1: 20px;
  --dsw-font-markdown-h2: 17px;
  --dsw-font-markdown-h3: 15px;
  --dsw-font-markdown-h4: 14px;
  --dsw-font-markdown-table: 13px;
  --dsw-font-markdown-table-head: 13px;
  --dsw-radius-xs: 4px;
  --dsw-radius-sm: 6px;
  --dsw-radius-md: 8px;
  --dsw-radius-lg: 12px;
  --dsw-radius-xl: 16px;
  --dsw-radius-panel: 12px;
  --dsw-focus-ring-width: 2px;
  --dsw-focus-ring-color: var(--bt-accent);
  --dsw-alias-bg-base: var(--bt-main);
  --dsw-alias-bg-layer-1: var(--bt-sidebar);
  --dsw-alias-bg-layer-2: var(--bt-card);
  --dsw-alias-bg-layer-3: var(--bt-hover);
  --dsw-alias-bg-layer-4: var(--bt-active);
  --dsw-alias-bg-mask-1: color-mix(in srgb, var(--bt-ink) 32%, transparent);
  --dsw-alias-bg-module-platform: var(--bt-card);
  --dsw-alias-bg-skeleton: var(--bt-hover);
  --dsw-alias-border-l1: var(--bt-line);
  --dsw-alias-border-l2: var(--bt-line-2);
  --dsw-alias-border-l2-darkmode-thin: var(--bt-line);
  --dsw-alias-border-l3: var(--bt-line-2);
  --dsw-alias-border-l4: var(--bt-line-2);
  --dsw-alias-brand-primary: var(--bt-accent);
  --dsw-alias-link: var(--bt-accent);
  --dsw-alias-label-primary: var(--bt-ink);
  --dsw-alias-label-primary-foreground: #fff;
  --dsw-alias-label-secondary: var(--bt-ink-2);
  --dsw-alias-label-tertiary: var(--bt-ink-3);
  --dsw-alias-label-caption: var(--bt-ink-3);
  --dsw-alias-label-dimmed: var(--bt-ink-3);
  --dsw-alias-label-error: var(--bt-danger);
  --dsw-alias-label-shimmer: var(--bt-ink-2);
  --dsw-alias-button-primary-fill: var(--bt-accent);
  --dsw-alias-button-primary-hover: color-mix(in srgb, var(--bt-accent) 88%, var(--bt-ink));
  --dsw-alias-button-ghost-active-fill: var(--bt-active);
  --dsw-alias-button-ghost-active-border: var(--bt-line-2);
  --dsw-alias-button-tool-bar-fill: var(--bt-hover);
  --dsw-alias-button-tool-bar-hover: var(--bt-active);
  --dsw-alias-interactive-bg-hover: var(--bt-hover);
  --dsw-alias-interactive-bg-active: var(--bt-active);
  --dsw-alias-interactive-bg-hover-danger: var(--bt-danger-soft);
  --dsw-alias-state-business-primary: var(--bt-accent);
  --dsw-alias-state-error-primary: var(--bt-danger);
  --dsw-alias-state-idle-primary: var(--bt-ink-3);
  --dsw-alias-state-success-primary: var(--bt-ok, #16a34a);
  --dsw-alias-state-success-tertiary: color-mix(in srgb, var(--bt-ok, #16a34a) 14%, transparent);
  --dsw-alias-state-warn-primary: var(--bt-warn, #d97706);
  --dsw-alias-state-warn-label: var(--bt-warn, #d97706);
  --dsw-alias-state-warn-tertiary: color-mix(in srgb, var(--bt-warn, #d97706) 14%, transparent);
  --dsw-alias-hovercard-bg: var(--bt-card);
  --dsw-alias-hovercard-label-primary: var(--bt-ink);
  --dsw-alias-tooltip-bg: var(--bt-ink);
  --dsw-alias-tooltip-label: var(--bt-main);
  --dsw-alias-tooltip-key-bg: color-mix(in srgb, var(--bt-main) 18%, transparent);
  --dsw-alias-toast-bg: var(--bt-card);
  --dsw-alias-toast-label: var(--bt-ink);
  --dsw-alias-toast-action: var(--bt-accent);
  --dsw-alias-switch-thumb: #fff;
  --dsw-alias-menu-group-header-fill: var(--bt-sidebar);
  --dsw-alias-menu-icon: var(--bt-ink-2);
  --dsw-alias-markdown-code-block: color-mix(in srgb, var(--bt-ink) 4%, var(--bt-main));
  --dsw-alias-markdown-code-block-banner: color-mix(in srgb, var(--bt-ink) 6%, var(--bt-main));
  --dsw-alias-markdown-inline-code: var(--bt-hover);
  --dsw-alias-code-diff-added: color-mix(in srgb, var(--bt-ok, #16a34a) 16%, transparent);
  --dsw-alias-code-diff-deleted: color-mix(in srgb, var(--bt-danger) 16%, transparent);
  --dsw-alias-file-diff-added-bg: color-mix(in srgb, var(--bt-ok, #16a34a) 14%, transparent);
  --dsw-alias-file-diff-added-marker: var(--bt-ok, #16a34a);
  --dsw-alias-file-diff-deleted-bg: color-mix(in srgb, var(--bt-danger) 14%, transparent);
  --dsw-alias-file-diff-deleted-marker: var(--bt-danger);
  --dsw-alias-json-tree-hover: var(--bt-hover);
  --dsw-alias-json-tree-icon: var(--bt-ink-3);
  --dsw-alias-json-tree-keyword: var(--bt-accent);
  --dsw-alias-json-tree-number: var(--bt-warn, #d97706);
  --dsw-alias-json-tree-property: var(--bt-ink);
  --dsw-alias-json-tree-punctuation: var(--bt-ink-3);
  --dsw-alias-json-tree-string: var(--bt-ok, #16a34a);
  --dsw-alias-scrollbar-bg-l2: var(--bt-line-2);
  --dsw-alias-scrollbar-hover-l2: var(--bt-ink-3);
  --dsw-specific-bubble: var(--bt-card);
  --dsw-specific-input-major: var(--bt-card);
  --dsw-specific-menu: var(--bt-card);
  --dsw-menu-surface-fill: var(--bt-card);
  --dsw-menu-backdrop-filter: blur(16px);
  --dsw-mask-blur: blur(4px);
  --dsw-elevation-stroke-color: var(--bt-line);
  --dsw-elevation-soft: 0 2px 8px color-mix(in srgb, var(--bt-ink) 8%, transparent);
  --dsw-elevation-panel: var(--bt-dialog-shadow, 0 8px 24px rgba(0, 0, 0, .14));
  --dsw-elevation-prominent: var(--bt-dialog-shadow, 0 12px 32px rgba(0, 0, 0, .2));
  --dsw-shadow-lv3: var(--bt-dialog-shadow, 0 12px 32px rgba(0, 0, 0, .2));
  --dsw-static-amber-400: #fbbf24;
  --dsw-static-amber-500: #f59e0b;
  --dsw-static-deepseek-450: #4d6bfe;
  --dsw-static-deepseek-500: #3b5bfd;
  --dsw-static-green-500: #22c55e;
  --dsw-static-neutral-bluish-300: #94a3b8;
  --dsw-static-red-600: #dc2626;
}
html body[data-ds-dark-theme] {
  --dsw-alias-bg-mask-1: rgba(0, 0, 0, .56);
  --dsw-elevation-soft: 0 2px 10px rgba(0, 0, 0, .32);
}
`

export function stripClientSuffix(spec) {
  return typeof spec === 'string' && spec.endsWith('/client') ? spec.slice(0, -7) : spec
}

export function ensureDshTokenStyles(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.head) return
  if (doc.head.querySelector('style[data-dsb-dsh-tokens]')) return
  const style = doc.createElement('style')
  style.setAttribute('data-dsb-dsh-tokens', '1')
  style.textContent = DSH_TOKEN_BRIDGE_CSS
  doc.head.append(style)
}

function untaggedStyles(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return new Set()
  return new Set(doc.querySelectorAll('style:not([data-plugin])'))
}

function addedStyles(before) {
  return Array.from(untaggedStyles()).filter(el => !before.has(el) && !el.hasAttribute('data-dsb-dsh-tokens'))
}

export function removeOwnedPluginStyles(ownerId, doc = typeof document !== 'undefined' ? document : null) {
  const removed = []
  if (!doc || !ownerId) return removed
  for (const el of doc.querySelectorAll('style[data-plugin]')) {
    if (el.getAttribute('data-plugin') !== ownerId) continue
    el.remove()
    removed.push(el)
  }
  return removed
}

function randomRpcId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function assertRpcTarget(channel, endpoint) {
  if (typeof channel !== 'string' || !CHANNEL_RE.test(channel)) {
    throw new TypeError(`dsh-bridge: invalid RPC channel ${JSON.stringify(channel)}`)
  }
  if (typeof endpoint !== 'string' || endpoint === '') {
    throw new TypeError(`dsh-bridge: invalid RPC endpoint ${JSON.stringify(endpoint)}`)
  }
  const segments = endpoint.split('/')
  if (segments.some(seg => !ENDPOINT_SEGMENT_RE.test(seg))) {
    throw new TypeError(`dsh-bridge: invalid RPC endpoint ${JSON.stringify(endpoint)}`)
  }
}

function createStaticObservable(initial) {
  const listeners = new Set()
  let value = initial
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of Array.from(listeners)) {
        try { listener() } catch { /* ignore */ }
      }
    },
  }
}

/**
 * Create a browser DSH Connection unary RPC caller matching `@deepseek-ai/dsh-client-connection`'s wire format.
 */
export function createDshConnectionRpc(fetchImpl = globalThis.fetch) {
  const send = (input, init) => {
    if (typeof fetchImpl !== 'function') {
      return Promise.reject(new Error('dsh-bridge: fetch is unavailable'))
    }
    return fetchImpl(input, init)
  }
  return {
    async call(channel, endpoint, payload, signal) {
      assertRpcTarget(channel, endpoint)
      const rpcId = randomRpcId()
      const route = `${channel}/${endpoint}`.slice(1)
      const response = await send(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId,
          method: endpoint,
          payload,
        }),
        ...(signal === undefined ? {} : { signal }),
      })
      if (!response.ok) {
        throw new Error(`transport failure for ${channel}/${endpoint}: HTTP ${response.status}`)
      }
      const envelope = await response.json()
      signal?.throwIfAborted?.()
      if (!envelope || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || !envelope.result) {
        throw new Error(`invalid RPC response envelope for ${endpoint}`)
      }
      return envelope.result
    },
  }
}

function makeRemoteError(err) {
  const message = typeof err?.message === 'string' && err.message !== '' ? err.message : 'Remote call failed'
  const error = new Error(message)
  if (err && typeof err === 'object') {
    if (err.code !== undefined) error.code = err.code
    if (err.details !== undefined) error.details = err.details
  }
  return error
}

/**
 * Create a DSH `ctx.remote` facade backed by `connection.rpc.call('/api', '<ns>/<method>', ...)`.
 * Supports both generated `$mount(contribution)` namespaces and dynamic `remote.<ns>.<method>(payload)` calls.
 */
export function createDshRemote(rpc) {
  const namespaces = new Map()
  const eventListeners = new Map()

  const invoke = async (namespace, method, payload, signal) => {
    const result = await rpc.call('/api', `${namespace}/${method}`, payload, signal)
    if (result?.ok) return result.value
    throw makeRemoteError(result?.error)
  }

  const getNamespaceProxy = (namespace) => {
    let nsObj = namespaces.get(namespace)
    if (nsObj) return nsObj
    const installed = Object.create(null)
    nsObj = new Proxy(installed, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return target[prop]
        if (prop in target) return target[prop]
        const method = String(prop)
        return (payload, options) => invoke(namespace, method, payload, options?.signal ?? (options instanceof AbortSignal ? options : undefined))
      },
    })
    namespaces.set(namespace, nsObj)
    return nsObj
  }

  const hostFacts = {
    get home() { return undefined },
    get isLoopback() {
      const hostname = typeof globalThis.location?.hostname === 'string' ? globalThis.location.hostname : '127.0.0.1'
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
    },
  }

  const base = {
    $host: hostFacts,
    $on(event, listener) {
      if (typeof listener !== 'function') return () => {}
      let set = eventListeners.get(event)
      if (!set) {
        set = new Set()
        eventListeners.set(event, set)
      }
      set.add(listener)
      return () => { set.delete(listener) }
    },
    $mount(contribution) {
      const descriptors = Array.isArray(contribution)
        ? contribution
        : (Array.isArray(contribution?.descriptors) ? contribution.descriptors : [])
      const mounted = []
      for (const desc of descriptors) {
        if (!desc?.namespace || !desc?.method) continue
        const ns = getNamespaceProxy(desc.namespace)
        const fn = (payload, options) => invoke(
          desc.namespace,
          desc.method,
          payload,
          options?.signal ?? (options instanceof AbortSignal ? options : undefined),
        )
        ns[desc.method] = fn
        mounted.push([ns, desc.method, fn])
      }
      return () => {
        for (const [ns, method, fn] of mounted) {
          if (ns[method] === fn) delete ns[method]
        }
      }
    },
  }

  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol' || prop === 'then') return undefined
      return getNamespaceProxy(String(prop))
    },
  })
}

function createThemeBridge(doc = typeof document !== 'undefined' ? document : null) {
  const readMode = () => (doc?.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light')
  const mode = createStaticObservable(readMode())
  let observer = null
  if (doc?.body && typeof globalThis.MutationObserver === 'function') {
    observer = new globalThis.MutationObserver(() => { mode.set(readMode()) })
    observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  }
  return {
    service: {
      mode,
      getSnapshot: mode.getSnapshot,
      subscribe: mode.subscribe,
    },
    dispose() {
      observer?.disconnect()
      observer = null
    },
  }
}

function extractModuleNamespace(mod) {
  if (!mod || typeof mod !== 'object') return null
  const keys = Object.keys(mod).filter(k => k !== 'default' && k !== '__esModule')
  // DSH 0.3.0 package roots are empty Host plugin stubs exporting only `{ apply() {} }`,
  // while `/client` bundles are side-effect `__ModuleLoader__.load(...)` scripts with zero
  // ESM exports. Require at least one real client export before treating `mod` as an ESM seed.
  if (keys.length > 0 && !(keys.length === 1 && keys[0] === 'apply')) return mod
  if (mod.default && typeof mod.default === 'object') {
    const defKeys = Object.keys(mod.default).filter(k => k !== '__esModule')
    if (defKeys.length > 0 && !(defKeys.length === 1 && defKeys[0] === 'apply')) return mod.default
  }
  return null
}

const DEFAULT_SEED_DESCRIPTORS = new Map([
  ['@deepseek-ai/dsh-client-ui-primitives', {
    packageName: '@deepseek-ai/dsh-client-ui-primitives',
    assetsBase: '/api/ui-plugins/files/%40deepseek-ai%2Fdsh-client-ui-primitives/',
    clientDir: '',
  }],
  ['@deepseek-ai/dsh-client-ui-slots', {
    packageName: '@deepseek-ai/dsh-client-ui-slots',
    assetsBase: '/api/ui-plugins/files/%40deepseek-ai%2Fdsh-client-ui-slots/',
    clientDir: '',
  }],
])

const SHARED_LOADER_SYM = Symbol.for('ds-bot.dsh-client-bridge.shared-loader')

// Removing a classic script cannot prevent an already scheduled execution.
// Reject its registrations before they reach any loader sharing the global.
const scriptSignals = new WeakMap()

function ensureSharedModuleLoader(targetGlobal) {
  const existing = targetGlobal.__ModuleLoader__
  if (existing && existing[SHARED_LOADER_SYM]) return existing[SHARED_LOADER_SYM]
  const listeners = new Set()
  const upstreamLoad = existing && typeof existing.load === 'function' ? existing.load.bind(existing) : null
  const queued = existing && Array.isArray(existing.pendingQueue) ? existing.pendingQueue.splice(0) : []
  const buffered = [...queued]
  const dispatch = (registration) => {
    if (typeof document !== 'undefined' && scriptSignals.get(document.currentScript)?.aborted) return
    if (listeners.size === 0) {
      buffered.push(registration)
    } else {
      let firstError = null
      for (const listener of Array.from(listeners)) {
        try {
          listener(registration)
        } catch (error) {
          firstError ??= error
        }
      }
      if (firstError !== null) throw firstError
    }
    if (upstreamLoad) upstreamLoad(registration)
  }
  const api = {
    add(listener) {
      listeners.add(listener)
      if (buffered.length > 0) {
        const items = buffered.splice(0)
        for (const item of items) {
          try { listener(item) } catch { /* ignore stale queued item */ }
        }
      }
      return () => { listeners.delete(listener) }
    },
    dispatch,
  }
  const loaderObj = { mode: 'live', load: dispatch }
  Object.defineProperty(loaderObj, SHARED_LOADER_SYM, { value: api, enumerable: false })
  targetGlobal.__ModuleLoader__ = loaderObj
  return api
}

const defaultBundledModules = new Map()
function loadDefaultBundledModule(pkgId, importFn, targetGlobal) {
  let cached = defaultBundledModules.get(pkgId)
  if (!cached) {
    cached = (async () => {
      const registrations = []
      const shared = targetGlobal ? ensureSharedModuleLoader(targetGlobal) : null
      const unsubscribe = shared
        ? shared.add((registration) => {
            if (registration && stripClientSuffix(registration.id) === pkgId) {
              registrations.push(registration)
            }
          })
        : null
      const needWindowShim = targetGlobal === globalThis && typeof globalThis.window === 'undefined'
      if (needWindowShim) {
        try { globalThis.window = targetGlobal } catch { /* ignore non-writable global */ }
      }
      try {
        const mod = await importFn()
        if (extractModuleNamespace(mod) === null && registrations.length === 0) {
          defaultBundledModules.delete(pkgId)
        }
        return { mod, registrations }
      } finally {
        unsubscribe?.()
        if (needWindowShim && globalThis.window === targetGlobal) {
          try { delete globalThis.window } catch { /* ignore */ }
        }
      }
    })().catch((error) => {
      defaultBundledModules.delete(pkgId)
      throw error
    })
    defaultBundledModules.set(pkgId, cached)
  }
  return cached
}

let scriptRequest = 0
function defaultLoadScript(url, signal) {
  if (typeof document === 'undefined' || !document.head) {
    return Promise.reject(new Error(`dsh-bridge: cannot load script ${url} without a DOM document`))
  }
  return new Promise((resolve, reject) => {
    const el = document.createElement('script')
    scriptSignals.set(el, signal)
    el.async = true
    // Chromium can coalesce equal URLs before the first no-store response
    // arrives, even after the old <script> was detached.
    el.src = bustImportUrl(url, ++scriptRequest)
    const finish = () => {
      signal.removeEventListener('abort', finish)
      el.remove()
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
    el.addEventListener('load', finish, { once: true })
    el.addEventListener('error', () => {
      signal.removeEventListener('abort', finish)
      el.remove()
      reject(new Error(`dsh-bridge: bundle script ${url} failed to load`))
    }, { once: true })
    document.head.append(el)
  })
}

function resolvePluginAssetUrl(descriptor, reference) {
  if (typeof reference !== 'string' || reference.trim() === '') return ''
  const raw = reference.trim()
  if (/^(?:https?:|data:|blob:)/i.test(raw)) return raw
  const base = descriptor?.assetsBase
  if (typeof base !== 'string' || base === '') return raw
  const cleaned = raw
    .replace(/^\/?plugins\/(?:@[^/]+\/[^/]+|[^@/][^/]*)\//, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
  const encoded = cleaned.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  return `${base}${encoded}`
}

function resolveChunkUrl(descriptor, fileName) {
  const base = descriptor?.assetsBase ?? ''
  const dir = descriptor?.clientDir ? `${descriptor.clientDir.replace(/^\/+|\/+$/g, '')}/` : ''
  const rel = `${dir}${fileName}`
  const encoded = rel.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  return `${base}${encoded}`
}

/**
 * Create an isolated DSH `window.__ModuleLoader__` registry + plugin loader.
 */
export function createDshClientLoader({
  targetGlobal = globalThis,
  scriptLoader = defaultLoadScript,
  fetchImpl = globalThis.fetch,
  seedOverrides = null,
  seedLoaders = null,
  seedDescriptors = null,
} = {}) {
  const factories = new Map()
  const loadCache = new Map()
  const materializedMeta = new Map()
  const descriptors = new Map(DEFAULT_SEED_DESCRIPTORS)
  if (seedDescriptors && typeof seedDescriptors === 'object') {
    for (const [key, desc] of Object.entries(seedDescriptors)) {
      if (desc && typeof desc === 'object') descriptors.set(stripClientSuffix(key), desc)
    }
  }
  const materializing = new Set()
  const generations = new Map()
  const invalidatedSeeds = new Set()
  const activeSeedEpochs = new Map()
  const inFlightSeedLoads = new Map()
  let detachGlobalLoader = null
  let seedsPromise = null
  let seedEpoch = 0
  let latestSeeds = null
  let latestSeedsEpoch = -1

  // A manifest replacement can reuse both the package name and the exact URL.
  // Share requests only within the lifetime of this owner's module cache.
  const generationFor = (ownerId) => {
    let generation = generations.get(ownerId)
    if (!generation) {
      generation = {
        controller: new AbortController(),
        pendingScripts: new Map(),
        mountedMetaSheets: new Set(),
        mount: null,
        suspendedStyles: [],
      }
      generations.set(ownerId, generation)
    }
    return generation
  }

  const clearFailedStyles = (ownerId, generation) => {
    if (generation.controller.signal.aborted || generation.mount) return
    removeOwnedPluginStyles(ownerId)
    generation.mountedMetaSheets.clear()
  }

  const mountMetaStylesheets = (ownerId, meta, requireFn, doc = typeof document !== 'undefined' ? document : null) => {
    if (!doc?.head || !meta) return
    let resolvedMeta = meta
    if (typeof meta === 'function') {
      try { resolvedMeta = meta() } catch { return }
    }
    const sheets = resolvedMeta?.stylesheets
    if (!sheets || typeof sheets !== 'object') return
    const { mountedMetaSheets } = generationFor(ownerId)
    const context = { asset: requireFn.asset }
    for (const [sheetId, sheet] of Object.entries(sheets)) {
      const sheetKey = `${ownerId}:${sheetId}`
      if (mountedMetaSheets.has(sheetKey)) continue
      let cssText = ''
      try {
        cssText = typeof sheet?.text === 'function'
          ? sheet.text(context)
          : (typeof sheet?.text === 'string' ? sheet.text : (typeof sheet === 'string' ? sheet : ''))
      } catch {
        continue
      }
      if (!cssText) continue
      const style = doc.createElement('style')
      style.setAttribute('data-plugin', ownerId)
      style.setAttribute('data-dsh-sheet', sheetKey)
      style.textContent = cssText
      doc.head.append(style)
      mountedMetaSheets.add(sheetKey)
    }
  }

  const register = (registration) => {
    if (!registration || typeof registration.id !== 'string' || typeof registration.factory !== 'function') {
      throw new TypeError('dsh-bridge: __ModuleLoader__.load requires { id, factory }')
    }
    const ownerId = stripClientSuffix(registration.id)
    if (DEFAULT_SEED_DESCRIPTORS.has(ownerId)) {
      if (registration.chunk === undefined) {
        if (seedEpoch > 0 && activeSeedEpochs.get(ownerId) !== seedEpoch) return
      } else if (invalidatedSeeds.has(ownerId) && activeSeedEpochs.get(ownerId) !== seedEpoch) {
        return
      }
    }
    if (registration.chunk !== undefined && !CLIENT_CHUNK_RE.test(registration.chunk)) {
      throw new Error(`dsh-bridge: invalid package-local chunk ${JSON.stringify(registration.chunk)}`)
    }
    const key = registration.chunk === undefined ? ownerId : `${ownerId}/${registration.chunk}`
    const deps = Array.isArray(registration.deps)
      ? registration.deps.filter(item => typeof item === 'string' && item !== '')
      : []
    factories.set(key, { factory: registration.factory, meta: registration.meta, deps })
  }

  const installGlobalLoader = () => {
    if (detachGlobalLoader !== null) return
    const shared = ensureSharedModuleLoader(targetGlobal)
    detachGlobalLoader = shared.add(register)
  }

  const resolveBundledSeed = async (pkgId, customLoader, defaultImport, seeds, seedsEpoch, fallback) => {
    while (inFlightSeedLoads.has(pkgId)) {
      await inFlightSeedLoads.get(pkgId).catch(() => {})
      if (seedsEpoch !== seedEpoch) return fallback
    }
    if (seedsEpoch !== seedEpoch) return fallback
    const materializeIfRegistered = () => {
      if (seedsEpoch !== seedEpoch) return null
      if (!loadCache.has(pkgId) && !factories.has(pkgId)) return null
      try {
        const ns = extractModuleNamespace(materialize(pkgId, pkgId, seeds, seedsEpoch))
        if (!ns) loadCache.delete(pkgId)
        return ns
      } catch {
        return null
      }
    }

    if (!invalidatedSeeds.has(pkgId)) {
      const preRegistered = materializeIfRegistered()
      if (preRegistered) return preRegistered
    }

    let finishSeedLoad = null
    const seedLoadGate = new Promise((resolve) => { finishSeedLoad = resolve })
    inFlightSeedLoads.set(pkgId, seedLoadGate)
    activeSeedEpochs.set(pkgId, seedsEpoch)
    let mod = null
    try {
      try {
        if (typeof customLoader === 'function') {
          mod = await customLoader({
            targetGlobal,
            register: (reg) => { if (seedsEpoch === seedEpoch) register(reg) },
          })
          if (seedsEpoch !== seedEpoch) return fallback
        } else {
          const loaded = await loadDefaultBundledModule(pkgId, defaultImport, targetGlobal)
          if (seedsEpoch !== seedEpoch) return fallback
          mod = loaded.mod
          for (const reg of loaded.registrations) {
            const ownerId = stripClientSuffix(reg.id)
            const key = reg.chunk === undefined ? ownerId : `${ownerId}/${reg.chunk}`
            if (!factories.has(key)) register(reg)
          }
        }
      } catch {
        // Fall through: __ModuleLoader__.load may still have registered before throwing,
        // otherwise we fall back cleanly (e.g. OwnPrimitives in Node/SSR).
      }

      if (seedsEpoch !== seedEpoch) return fallback

      // DSH 0.2.2-rc.5: direct ESM named exports.
      const direct = extractModuleNamespace(mod)
      if (direct) return direct

      // DSH 0.3.0-rc.2: `/client` side-effect script registering via `__ModuleLoader__.load`.
      const materialized = materializeIfRegistered()
      if (materialized) return materialized

      return fallback
    } finally {
      if (activeSeedEpochs.get(pkgId) === seedsEpoch) activeSeedEpochs.delete(pkgId)
      if (inFlightSeedLoads.get(pkgId) === seedLoadGate) inFlightSeedLoads.delete(pkgId)
      finishSeedLoad?.()
    }
  }

  const resolveSeeds = (seeds, seedsEpoch) => (
    latestSeeds !== null && latestSeedsEpoch >= seedsEpoch
      ? { seeds: latestSeeds, epoch: latestSeedsEpoch }
      : { seeds, epoch: seedsEpoch }
  )

  const getSeeds = () => {
    if (!seedsPromise) {
      const epoch = ++seedEpoch
      const pending = (async () => {
        installGlobalLoader()
        const baseSeeds = new Map([
          ['react', React],
          ['react/jsx-runtime', ReactJsxRuntime],
          ['react-dom', ReactDom],
          ['react-dom/client', ReactDomClient],
          ['@deepseek-ai/cordis', Cordis],
          ['@deepseek-ai/dsh-client-store', DshClientStore],
        ])
        if (seedOverrides && typeof seedOverrides === 'object') {
          for (const [key, value] of Object.entries(seedOverrides)) {
            if (value !== undefined) baseSeeds.set(key, value)
          }
        }
        let slotsFromFallback = false
        if (!baseSeeds.has('@deepseek-ai/dsh-client-ui-slots')) {
          const slots = await resolveBundledSeed(
            '@deepseek-ai/dsh-client-ui-slots',
            seedLoaders?.['@deepseek-ai/dsh-client-ui-slots'],
            () => import('./dsh-client-slots-entry.js'),
            baseSeeds,
            epoch,
            null,
          )
          if (epoch !== seedEpoch) return { seeds: baseSeeds, epoch }
          invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-slots')
          if (slots) {
            baseSeeds.set('@deepseek-ai/dsh-client-ui-slots', slots)
          } else {
            slotsFromFallback = true
            baseSeeds.set('@deepseek-ai/dsh-client-ui-slots', {})
          }
        } else {
          invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-slots')
        }
        if (epoch !== seedEpoch) return { seeds: baseSeeds, epoch }
        if (!baseSeeds.has('@deepseek-ai/dsh-client-ui-primitives')) {
          const primitives = await resolveBundledSeed(
            '@deepseek-ai/dsh-client-ui-primitives',
            seedLoaders?.['@deepseek-ai/dsh-client-ui-primitives'],
            () => import('./dsh-client-primitives-entry.js'),
            baseSeeds,
            epoch,
            OwnPrimitives,
          )
          if (epoch !== seedEpoch) return { seeds: baseSeeds, epoch }
          invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-primitives')
          baseSeeds.set('@deepseek-ai/dsh-client-ui-primitives', primitives)
        }
        if (epoch === seedEpoch) {
          invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-slots')
          invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-primitives')
          latestSeeds = baseSeeds
          latestSeedsEpoch = epoch
        }
        if (slotsFromFallback && seedsPromise === pending) {
          // Do not pin an empty slots fallback across subsequent loads after global setup changes.
          seedsPromise = null
        }
        return { seeds: baseSeeds, epoch }
      })().catch((error) => {
        if (seedsPromise === pending) seedsPromise = null
        throw error
      })
      if (epoch === seedEpoch) {
        seedsPromise = pending
      }
      return pending
    }
    return seedsPromise
  }

  const loadScriptOnce = (url, generation) => {
    const { pendingScripts, controller: { signal } } = generation
    let pending = pendingScripts.get(url)
    if (!pending) {
      pending = Promise.resolve().then(() => {
        if (!signal.aborted) return scriptLoader(url, signal)
      }).finally(() => {
        pendingScripts.delete(url)
      })
      pendingScripts.set(url, pending)
    }
    return pending
  }

  const materialize = (key, ownerId, seeds, seedsEpoch = seedEpoch) => {
    const cached = loadCache.get(key)
    if (cached !== undefined) {
      const savedMeta = materializedMeta.get(key)
      if (savedMeta) mountMetaStylesheets(ownerId, savedMeta.meta, savedMeta.requireFn)
      return cached
    }
    const registered = factories.get(key)
    if (!registered) {
      throw new Error(`dsh-bridge: no registered factory for "${key}"`)
    }
    if (materializing.has(key)) {
      throw new Error(`dsh-bridge: require cycle through "${key}"`)
    }
    const generation = generationFor(ownerId)
    const { signal } = generation.controller
    materializing.add(key)
    const before = untaggedStyles()
    try {
      const requireFn = (spec) => {
        signal.throwIfAborted()
        const active = resolveSeeds(seeds, seedsEpoch)
        if (typeof spec === 'string' && spec.startsWith('./')) {
          const fileName = spec.slice(2)
          if (!CLIENT_CHUNK_RE.test(fileName)) {
            throw new Error(`dsh-bridge: invalid chunk request ${JSON.stringify(spec)}`)
          }
          const chunkKey = `${ownerId}/${fileName}`
          const chunkHit = loadCache.get(chunkKey)
          if (chunkHit !== undefined) return chunkHit
          if (factories.has(chunkKey)) return materialize(chunkKey, ownerId, active.seeds, active.epoch)
          throw new Error(`dsh-bridge: chunk "${chunkKey}" is not registered`)
        }
        const normalized = stripClientSuffix(spec)
        if (invalidatedSeeds.has(normalized)) {
          throw new Error(`dsh-bridge: require("${spec}") is not available in DS Bot desktop`)
        }
        if (active.seeds.has(spec)) return active.seeds.get(spec)
        if (active.seeds.has(normalized)) return active.seeds.get(normalized)
        if (!DEFAULT_SEED_DESCRIPTORS.has(normalized)) {
          const hit = loadCache.get(normalized)
          if (hit !== undefined) return hit
          if (factories.has(normalized)) return materialize(normalized, normalized, active.seeds, active.epoch)
        }
        throw new Error(`dsh-bridge: require("${spec}") is not available in DS Bot desktop`)
      }
      requireFn.asset = (ref) => resolvePluginAssetUrl(descriptors.get(ownerId), ref)
      const ensureChunkWithDeps = async (chunkFile, extraDeps = [], seen = new Set()) => {
        signal.throwIfAborted()
        if (!CLIENT_CHUNK_RE.test(chunkFile)) {
          throw new Error(`dsh-bridge: invalid chunk request ${JSON.stringify(`./${chunkFile}`)}`)
        }
        const chunkKey = `${ownerId}/${chunkFile}`
        if (seen.has(chunkKey)) return chunkKey
        seen.add(chunkKey)
        const desc = descriptors.get(ownerId)
        if (!factories.has(chunkKey) && !loadCache.has(chunkKey)) {
          const chunkUrl = resolveChunkUrl(desc, chunkFile)
          await loadScriptOnce(chunkUrl, generation)
          signal.throwIfAborted()
          if (!factories.has(chunkKey)) {
            throw new Error(`dsh-bridge: chunk ${chunkUrl} loaded without registering "${chunkKey}"`)
          }
        }
        const depSpecs = [
          ...(Array.isArray(extraDeps) ? extraDeps : []),
          ...(factories.get(chunkKey)?.deps ?? []),
        ]
        const localDeps = []
        for (const dep of depSpecs) {
          if (typeof dep !== 'string' || !dep.startsWith('./')) continue
          const depFile = dep.slice(2)
          if (!CLIENT_CHUNK_RE.test(depFile)) {
            throw new Error(`dsh-bridge: invalid chunk dependency ${JSON.stringify(dep)}`)
          }
          localDeps.push(depFile)
        }
        if (localDeps.length > 0) {
          await Promise.all(localDeps.map(depFile => ensureChunkWithDeps(depFile, [], seen)))
        }
        return chunkKey
      }
      requireFn.async = async (spec, options) => {
        if (typeof spec === 'string' && spec.startsWith('./')) {
          const fileName = spec.slice(2)
          const extraDeps = Array.isArray(options)
            ? options
            : (Array.isArray(options?.deps) ? options.deps : [])
          const chunkKey = await ensureChunkWithDeps(fileName, extraDeps)
          signal.throwIfAborted()
          if (loadCache.has(chunkKey)) return loadCache.get(chunkKey)
          const active = resolveSeeds(seeds, seedsEpoch)
          return materialize(chunkKey, ownerId, active.seeds, active.epoch)
        }
        return requireFn(spec)
      }
      const exportsObj = registered.factory(requireFn)
      signal.throwIfAborted()
      mountMetaStylesheets(ownerId, registered.meta, requireFn)
      for (const el of addedStyles(before)) el.setAttribute('data-plugin', ownerId)
      loadCache.set(key, exportsObj)
      if (registered.meta !== undefined) materializedMeta.set(key, { meta: registered.meta, requireFn })
      return exportsObj
    } catch (error) {
      // A failed lazy chunk must not remove the entry's already active styles.
      for (const el of addedStyles(before)) el.remove()
      clearFailedStyles(ownerId, generation)
      throw error
    } finally {
      materializing.delete(key)
    }
  }

  const invalidate = (packageName) => {
    const normalized = stripClientSuffix(packageName)
    if (!normalized) return
    const generation = generations.get(normalized)
    if (generation) {
      generations.delete(normalized)
      generation.suspendedStyles = []
      generation.controller.abort()
    }
    for (const key of Array.from(factories.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) factories.delete(key)
    }
    for (const key of Array.from(loadCache.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) loadCache.delete(key)
    }
    for (const key of Array.from(materializedMeta.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) materializedMeta.delete(key)
    }
    if (DEFAULT_SEED_DESCRIPTORS.has(normalized)) {
      seedEpoch += 1
      seedsPromise = null
      invalidatedSeeds.add(normalized)
      activeSeedEpochs.delete(normalized)
      if (latestSeeds) {
        latestSeeds.delete(normalized)
        latestSeedsEpoch = seedEpoch
      }
      if (normalized === '@deepseek-ai/dsh-client-ui-slots') {
        invalidate('@deepseek-ai/dsh-client-ui-primitives')
      }
    }
    removeOwnedPluginStyles(normalized)
  }

  const createDshContext = (ctx, runtime, ownerId) => {
    const rpc = createDshConnectionRpc(fetchImpl)
    const connectionState = createStaticObservable('connected')
    const connection = {
      rpc,
      state: connectionState,
      on: () => () => {},
    }
    const remote = createDshRemote(rpc)
    const themeBridge = createThemeBridge()
    ctx.effect(() => () => themeBridge.dispose())

    const locale = getAppLocale()
    const uiResponsive = {
      isMobile: () => (
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? Boolean(window.matchMedia('(pointer: coarse) and (max-width: 767px)').matches)
          : false
      ),
      matchMedia: (query) => (
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? window.matchMedia(query)
          : {
              matches: false,
              media: String(query ?? ''),
              onchange: null,
              addEventListener: () => {},
              removeEventListener: () => {},
              addListener: () => {},
              removeListener: () => {},
              dispatchEvent: () => false,
            }
      ),
    }
    const resources = { resolve: () => undefined, read: () => undefined }
    const eventBus = new Map()
    const localServices = new Map([
      ['slots', ctx.slots],
      ['locale', locale],
      ['connection', connection],
      ['remote', remote],
      ['theme', themeBridge.service],
      ['uiResponsive', uiResponsive],
      ['resources', resources],
    ])

    const fallbackLayout = {
      activePanel: createStaticObservable(null),
      selectPanel: () => {},
      closePanel: () => {},
      toggleSidebar: () => {},
    }

    const resolveLayout = () => runtime?.get?.('layout') ?? ctx.get?.('layout') ?? fallbackLayout

    const resolveService = (name) => {
      if (name === 'layout') return resolveLayout()
      if (localServices.has(name)) return localServices.get(name)
      if (typeof name === 'string' && (name.startsWith('remote.') || name.startsWith('remote:'))) {
        const ns = name.slice('remote.'.length)
        if (ns === '' || ns === '__proto__' || Object.hasOwn(Object.prototype, ns)) return undefined
        return remote[ns]
      }
      if (typeof name === 'string' && (name.startsWith('uiSession.') || name.startsWith('uiSession:'))) {
        const prop = name.slice('uiSession.'.length)
        if (prop === '' || prop === '__proto__' || Object.hasOwn(Object.prototype, prop)) return undefined
        const altName = name.includes(':') ? `uiSession.${prop}` : `uiSession:${prop}`
        const direct = ctx.get?.(name) ?? runtime?.get?.(name) ?? ctx.get?.(altName) ?? runtime?.get?.(altName)
        if (direct !== undefined) return direct
        const sessionService = resolveService('uiSession')
        if (sessionService && typeof sessionService === 'object' && Object.hasOwn(sessionService, prop)) {
          return sessionService[prop]
        }
        return undefined
      }
      return ctx.get?.(name) ?? runtime?.get?.(name)
    }

    const logger = {
      info: (...args) => console.info(`[dsh-plugin:${ownerId}]`, ...args),
      warn: (...args) => console.warn(`[dsh-plugin:${ownerId}]`, ...args),
      error: (...args) => console.error(`[dsh-plugin:${ownerId}]`, ...args),
      debug: (...args) => console.debug(`[dsh-plugin:${ownerId}]`, ...args),
    }

    const runIsolated = (label, fn, ...args) => {
      try {
        return fn(...args)
      } catch (error) {
        console.error(`ds-bot: third-party plugin "${ownerId}" (${label}) failed`, error)
        noteClientError?.(`dsh-plugin:${ownerId}:${label}`, error)
        return undefined
      }
    }

    const dshCtx = {
      id: ctx.id,
      slots: ctx.slots,
      locale,
      connection,
      remote,
      theme: themeBridge.service,
      uiResponsive,
      resources,
      get layout() { return resolveLayout() },
      get uiSession() { return resolveService('uiSession') },
      get 'uiSession.adapter'() { return resolveService('uiSession.adapter') },
      get 'uiSession:adapter'() { return resolveService('uiSession:adapter') },
      get 'uiSession.sessionStatus'() { return resolveService('uiSession.sessionStatus') },
      get 'uiSession:sessionStatus'() { return resolveService('uiSession:sessionStatus') },
      get 'uiSession.pendingInteractions'() { return resolveService('uiSession.pendingInteractions') },
      get 'uiSession:pendingInteractions'() { return resolveService('uiSession:pendingInteractions') },
      get sessions() { return resolveService('sessions') },
      get workspaces() { return resolveService('workspaces') },
      logger,
      get: resolveService,
      has: (name) => resolveService(name) !== undefined,
      provide: (name, value) => {
        localServices.set(name, value)
        const disposeRuntime = ctx.provide?.(name, value)
        return ctx.effect(() => () => {
          if (localServices.get(name) === value) localServices.delete(name)
          disposeRuntime?.()
        })
      },
      reflect: {
        provide: (name, value) => dshCtx.provide(name, value),
      },
      effect: (fn, _label) => {
        if (typeof fn !== 'function') return () => {}
        return ctx.effect(() => {
          const cleanup = fn()
          return typeof cleanup === 'function' ? cleanup : undefined
        })
      },
      inject: (deps, callback) => {
        const fn = typeof deps === 'function' ? deps : callback
        if (typeof fn !== 'function' || requiresConfigForms(deps)) return { dispose: () => {} }
        let disposed = false
        let cleanup = null
        const result = runIsolated('inject', fn, dshCtx)
        if (typeof result === 'function') cleanup = result
        else if (result && typeof result.dispose === 'function') cleanup = () => result.dispose()
        const dispose = () => {
          if (disposed) return
          disposed = true
          try { cleanup?.() } catch { /* ignore */ }
        }
        ctx.effect(() => dispose)
        return { dispose }
      },
      plugin: (subPlugin, subConfig) => {
        const plugin = resolveClientPlugin(subPlugin)
        if (!plugin || plugin.needsForms) return { dispose: () => {} }
        const result = runIsolated('plugin', plugin.apply, dshCtx, subConfig)
        const dispose = typeof result === 'function' ? result : (typeof result?.dispose === 'function' ? () => result.dispose() : () => {})
        ctx.effect(() => dispose)
        return { dispose }
      },
      on: (event, listener) => {
        if (typeof listener !== 'function') return () => {}
        let set = eventBus.get(event)
        if (!set) {
          set = new Set()
          eventBus.set(event, set)
        }
        set.add(listener)
        return ctx.effect(() => () => { set.delete(listener) })
      },
      once: (event, listener) => {
        if (typeof listener !== 'function') return () => {}
        let off = () => {}
        off = dshCtx.on(event, (...args) => {
          off()
          return listener(...args)
        })
        return off
      },
      emit: (event, ...args) => {
        const set = eventBus.get(event)
        if (!set) return
        for (const listener of Array.from(set)) {
          runIsolated(`event:${String(event)}`, listener, ...args)
        }
      },
    }

    return dshCtx
  }

  const loadDshClientPlugin = async (descriptor, { url, runtime } = {}) => {
    ensureDshTokenStyles()
    installGlobalLoader()
    const ownerId = stripClientSuffix(descriptor?.packageName || descriptor?.id || '')
    if (!ownerId) throw new Error('dsh-bridge: plugin descriptor is missing packageName')
    const generation = generationFor(ownerId)
    const { signal } = generation.controller
    descriptors.set(ownerId, descriptor)

    const ensureFreshSeeds = async (current) => {
      let state = current
      while (!state || state.epoch !== seedEpoch) {
        state = await getSeeds()
        if (signal.aborted) return null
      }
      return state
    }

    let seedState = await ensureFreshSeeds(null)
    if (!seedState) return
    if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
      const targetUrl = url || descriptor.url
      if (!targetUrl) throw new Error(`dsh-bridge: plugin "${ownerId}" has no bundle URL`)
      await loadScriptOnce(targetUrl, generation)
      if (signal.aborted) return
      if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
        throw new Error(`dsh-bridge: bundle ${targetUrl} loaded without registering "${ownerId}" via __ModuleLoader__.load`)
      }
    }
    seedState = await ensureFreshSeeds(seedState)
    if (!seedState) return

    const mod = materialize(ownerId, ownerId, seedState.seeds, seedState.epoch)
    const plugin = resolveClientPlugin(mod)
    if (!plugin || plugin.needsForms) {
      // The factory may have installed styles, but other clients can still require its exports.
      clearFailedStyles(ownerId, generation)
      if (!plugin) throw new TypeError(`DSH client plugin "${ownerId}" did not export an apply function`)
      throw new Error(`DSH client plugin "${ownerId}" requires configForms, which is unavailable in DS Bot Desktop`)
    }

    const applyFn = plugin.apply
    return (ctx) => {
      if (signal.aborted) return
      const dshCtx = createDshContext(ctx, runtime, ownerId)
      ctx.effect(() => {
        const mount = Symbol(ownerId)
        generation.mount = mount
        // The runtime reuses this apply function when a dependency comes back.
        // Restore the actual factory and chunk styles without rerunning plugin code.
        for (const el of generation.suspendedStyles) document.head.append(el)
        generation.suspendedStyles = []
        return () => {
          if (signal.aborted || generation.mount !== mount) return
          generation.mount = null
          generation.suspendedStyles = removeOwnedPluginStyles(ownerId)
        }
      })
      return applyFn(dshCtx, {})
    }
  }

  return {
    loadDshClientPlugin,
    invalidate,
    installGlobalLoader,
  }
}

// Desktop has no owner-scoped form service. Only Cordis service declarations
// require it; dsh.client.inject lists package dependencies, even for optional users.
function requiresConfigForms(deps) {
  return deps != null && typeof deps === 'object' && Object.hasOwn(Cordis.Inject.resolve(deps), 'configForms')
}

function resolveClientPlugin(mod) {
  const plugin = typeof mod === 'function' || typeof mod?.apply === 'function' ? mod : mod?.default
  const apply = typeof plugin === 'function' ? plugin : plugin?.apply
  if (typeof apply !== 'function') return null
  return {
    apply,
    needsForms: requiresConfigForms(mod.inject) || (plugin !== mod && requiresConfigForms(plugin.inject)),
  }
}

let defaultBridge = null
export function getDefaultDshClientBridge() {
  defaultBridge ??= createDshClientLoader()
  return defaultBridge
}

export function loadDshClientPlugin(descriptor, options) {
  return getDefaultDshClientBridge().loadDshClientPlugin(descriptor, options)
}

export function invalidateDshClientPlugin(packageName) {
  defaultBridge?.invalidate(packageName)
}
