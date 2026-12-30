// The engine's frontend server and host-only directory picker: claims the
// webserver fallback seat to exchange DSH's one-time launch token for the Host
// cookie on `/` and serve DS Bot's own built interface (app/ui/dist) on the
// same loopback origin as `/api/bot`, and mounts only the host-side directory
// picker backend (never DSH Web's `dsh-client-ui-directory-picker-*` rows).
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { delimiter, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import BrowseDirectoryPicker from '@deepseek-ai/dsh-host-directory-picker-browse'
import NativeDirectoryPicker from '@deepseek-ai/dsh-host-directory-picker-native'
import {
  UI_PLUGINS_API_PREFIX,
  UI_PLUGINS_CONSENT_PATH,
  UI_PLUGINS_MANIFEST_PATH,
  createUiPluginConsentHandler,
  createUiPluginsResource,
  discoverUiPlugins,
  grantLocalUiPluginConsent,
  resolveBotHome,
  resolveUiPluginsDir,
} from './ui-plugins.js'

const APP_BOOT_MODULE = '@deepseek-ai/dsh-app-boot'

export const name = 'dsbot-engine'
export const inject = ['webServer', 'connection']

const HTML_MIME = 'text/html; charset=utf-8'
const MIME = {
  '.html': HTML_MIME,
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
}

const STATIC_MISS_CODES = new Set(['ENOENT', 'EISDIR', 'ENOTDIR'])
const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff' }
const IMMUTABLE_ASSET_RE = /^\/assets\/.+-[A-Za-z0-9_-]{8}\.(?:js|mjs|css|woff|woff2|ttf|svg|png|jpe?g|webp|gif|ico|wasm)$/u
const MAX_STATIC_CACHE_ENTRIES = 160
const MAX_STATIC_CACHE_BYTES = 24 * 1024 * 1024

/** Resolve DS Bot's built UI directory in dev, asar, or unpacked layouts. */
export function resolveDistDir(config, { env = process.env, moduleUrl = import.meta.url, exists = existsSync } = {}) {
  const configured = typeof config?.distDir === 'string' && config.distDir.trim() !== ''
    ? config.distDir.trim()
    : (typeof env.DS_BOT_UI_DIR === 'string' && env.DS_BOT_UI_DIR.trim() !== '' ? env.DS_BOT_UI_DIR.trim() : '')
  if (configured !== '') return resolve(configured)
  const here = dirname(fileURLToPath(moduleUrl))
  // Installed under app/node_modules/dsbot-engine -> ../../ui/dist; direct checkout -> ../ui/dist.
  for (const candidate of [join(here, '..', '..', 'ui', 'dist'), join(here, '..', 'ui', 'dist')]) {
    if (exists(join(candidate, 'index.html'))) return resolve(candidate)
  }
  return resolve(join(here, '..', '..', 'ui', 'dist'))
}

function canExecute(file) {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** True when the local desktop host can open a native OS folder chooser without DSH Web UI. */
export function shouldUseNativeDirectoryPicker({
  platform = process.platform,
  env = process.env,
  executable = canExecute,
} = {}) {
  if (platform === 'darwin' || platform === 'win32') return true
  if (platform !== 'linux') return false
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false
  const dirs = String(env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    if (executable(join(dir, 'zenity')) || executable(join(dir, 'kdialog'))) return true
  }
  return false
}

function withSep(dir) {
  return dir.endsWith(sep) ? dir : dir + sep
}

function etagMatches(header, etag) {
  if (typeof header !== 'string' || header.trim() === '') return false
  const target = etag.replace(/^W\//u, '')
  for (const raw of header.split(',')) {
    const token = raw.trim()
    if (token === '*') return true
    if (token === etag || token.replace(/^W\//u, '') === target) return true
  }
  return false
}

/**
 * Validate a decoded URL pathname before touching the filesystem:
 * blocks null bytes, Windows backslashes, NTFS Alternate Data Streams (`:`),
 * `.` / `..` traversal segments, and NTFS trailing-dot / trailing-space aliases.
 */
function sanitizePathname(decodedPath) {
  if (decodedPath.includes('\0')) return { status: 400 }
  if (decodedPath.includes('\\') || decodedPath.includes(':')) return { status: 403 }
  if (!decodedPath.startsWith('/')) return { status: 400 }
  if (decodedPath.startsWith('//')) return { status: 403 }
  if (decodedPath !== '/' && decodedPath.endsWith('/')) return { status: 404 }
  const segments = decodedPath.slice(1).split('/')
  if (decodedPath !== '/') {
    for (const seg of segments) {
      if (seg === '.' || seg === '..') return { status: 403 }
      if (seg !== '' && /[. ]$/u.test(seg)) return { status: 403 }
    }
  }
  return { ok: true }
}

/**
 * Create the Fetch resource serving DS Bot's built UI from `distDir`.
 * Index and HTML requests pass `authorizeIndex` first (case-insensitively) so
 * the Host launch token is traded for the session cookie; static assets are
 * strictly confined inside `distDir` (including `realpath` checks outside asar).
 */
export function createUiResource({
  distDir, authorizeIndex = () => new Response(null, { status: 401, headers: SECURITY_HEADERS }), uiPluginsResource = null,
}) {
  const distRoot = resolve(distDir)
  const distRootPrefix = withSep(distRoot)
  const distIndex = join(distRoot, 'index.html')
  const checkRealpath = !/\.asar(?:[\\/]|$)/u.test(distRoot)
  let realDistRootPromise = null
  const getRealDistRoot = () => {
    if (!checkRealpath) return Promise.resolve(null)
    realDistRootPromise ??= realpath(distRoot).catch(() => {
      realDistRootPromise = null
      return null
    })
    return realDistRootPromise
  }

  // Bounded in-memory static asset cache keyed by resolved path and validated by
  // lstat stamp (dev/ino/size/mtimeMs) so repeated loads skip disk reads and SHA-1 hashing
  // while immediately noticing rebuilt files or replaced symlinks.
  const staticCache = new Map()
  let staticCacheBytes = 0
  let cachedIndex = null

  const touchCache = (key, entry) => {
    staticCache.delete(key)
    staticCache.set(key, entry)
  }
  const putCache = (key, entry) => {
    const prev = staticCache.get(key)
    if (prev) {
      staticCacheBytes -= prev.body.byteLength
      staticCache.delete(key)
    }
    if (entry.body.byteLength > MAX_STATIC_CACHE_BYTES / 2) return
    while (staticCache.size >= MAX_STATIC_CACHE_ENTRIES || staticCacheBytes + entry.body.byteLength > MAX_STATIC_CACHE_BYTES) {
      const oldestKey = staticCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = staticCache.get(oldestKey)
      staticCacheBytes -= oldest?.body?.byteLength ?? 0
      staticCache.delete(oldestKey)
    }
    staticCache.set(key, entry)
    staticCacheBytes += entry.body.byteLength
  }
  const statStamp = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`

  return async (request, peer) => {
    if (uiPluginsResource !== null) {
      let rawPathname = ''
      try { rawPathname = new URL(request.url).pathname } catch { /* handled below */ }
      if (rawPathname === UI_PLUGINS_API_PREFIX || rawPathname.startsWith(`${UI_PLUGINS_API_PREFIX}/`)) {
        return await uiPluginsResource(request, peer)
      }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { ...SECURITY_HEADERS, allow: 'GET, HEAD' } })
    }
    let decodedPath
    try {
      decodedPath = decodeURIComponent(new URL(request.url).pathname)
    } catch {
      return new Response(null, { status: 400, headers: SECURITY_HEADERS })
    }
    const checked = sanitizePathname(decodedPath)
    if (!checked.ok) {
      return new Response(null, { status: checked.status, headers: SECURITY_HEADERS })
    }

    const lowerPath = decodedPath.toLowerCase()
    const isIndex = lowerPath === '/' || lowerPath === '/index.html'
    const isHtml = isIndex || extname(lowerPath) === '.html' || extname(lowerPath) === '.htm'

    if (isHtml && peer === undefined) {
      const refusal = authorizeIndex(request)
      if (refusal !== undefined) return refusal
    }

    let body
    let headers
    try {
      if (isIndex) {
        let indexFile = distIndex
        let stamp = 'asar'
        if (checkRealpath) {
          const realRoot = await getRealDistRoot()
          if (realRoot === null) return new Response(null, { status: 404, headers: SECURITY_HEADERS })
          indexFile = await realpath(distIndex)
          if (!indexFile.startsWith(withSep(realRoot))) {
            return new Response(null, { status: 403, headers: SECURITY_HEADERS })
          }
          stamp = statStamp(await stat(indexFile))
        }
        if (cachedIndex !== null && cachedIndex.file === indexFile && cachedIndex.stamp === stamp) {
          body = cachedIndex.body
        } else {
          body = await readFile(indexFile, 'utf8')
          cachedIndex = { file: indexFile, stamp, body }
        }
        headers = { ...SECURITY_HEADERS, 'content-type': HTML_MIME, 'cache-control': 'no-store' }
      } else {
        const target = resolve(distRoot, decodedPath.slice(1))
        if (!target.startsWith(distRootPrefix) || target.toLowerCase() === distIndex.toLowerCase()) {
          return new Response(null, { status: 403, headers: SECURITY_HEADERS })
        }
        let cacheKey = target
        let stamp = 'asar'
        if (checkRealpath) {
          const realRoot = await getRealDistRoot()
          if (realRoot === null) return new Response(null, { status: 404, headers: SECURITY_HEADERS })
          const realTarget = await realpath(target)
          if (!realTarget.startsWith(withSep(realRoot))) {
            return new Response(null, { status: 403, headers: SECURITY_HEADERS })
          }
          const st = await stat(realTarget)
          if (st.isDirectory()) return new Response(null, { status: 404, headers: SECURITY_HEADERS })
          cacheKey = realTarget
          stamp = statStamp(st)
        }
        const cached = !isHtml ? staticCache.get(cacheKey) : undefined
        if (cached && cached.stamp === stamp) {
          touchCache(cacheKey, cached)
          const cache = { 'cache-control': cached.cacheControl, etag: cached.etag }
          if (etagMatches(request.headers.get('if-none-match'), cached.etag)) {
            return new Response(null, { status: 304, headers: { ...SECURITY_HEADERS, ...cache } })
          }
          body = cached.body
          headers = { ...SECURITY_HEADERS, 'content-type': cached.contentType, ...cache }
        } else {
          body = await readFile(cacheKey)
          if (isHtml) {
            headers = { ...SECURITY_HEADERS, 'content-type': HTML_MIME, 'cache-control': 'no-store' }
          } else {
            const etag = `W/"${createHash('sha1').update(body).digest('base64url')}"`
            const cacheControl = IMMUTABLE_ASSET_RE.test(decodedPath) ? 'public, max-age=31536000, immutable' : 'no-cache'
            const contentType = MIME[extname(target).toLowerCase()] ?? 'application/octet-stream'
            putCache(cacheKey, { stamp, body, etag, cacheControl, contentType })
            const cache = { 'cache-control': cacheControl, etag }
            if (etagMatches(request.headers.get('if-none-match'), etag)) {
              return new Response(null, { status: 304, headers: { ...SECURITY_HEADERS, ...cache } })
            }
            headers = {
              ...SECURITY_HEADERS,
              'content-type': contentType,
              ...cache,
            }
          }
        }
      }
    } catch (error) {
      if (!STATIC_MISS_CODES.has(error?.code)) throw error
      return new Response(null, { status: 404, headers: SECURITY_HEADERS })
    }

    if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
    return new Response(body, { status: 200, headers })
  }
}

export function apply(ctx, config) {
  // Host-only directory picker: provides `ctx.directoryPicker` for DS Bot's folder chooser
  // without dynamically mounting DSH Web's `dsh-client-ui-directory-picker-*` front-end rows.
  ctx.plugin(shouldUseNativeDirectoryPicker() ? NativeDirectoryPicker : BrowseDirectoryPicker)

  const distDir = resolveDistDir(config)
  let cachedUiSnapshot = null
  let appBootPromise = null
  const loadAppBoot = () => {
    appBootPromise ??= (async () => {
      try {
        const loader = ctx.get?.('loader')
        if (typeof loader?.import === 'function') {
          const exports = await loader.import(APP_BOOT_MODULE)
          return loader.unwrapExports?.(exports) ?? exports?.default ?? exports
        }
        return await import(APP_BOOT_MODULE)
      } catch {
        return null
      }
    })()
    return appBootPromise
  }

  const resolveUiPaths = () => {
    const profileContext = ctx.get?.('profileContext') ?? null
    const uiPluginsDir = typeof config?.uiPluginsDir === 'string' && config.uiPluginsDir.trim() !== ''
      ? resolve(config.uiPluginsDir.trim())
      : resolveUiPluginsDir(profileContext, process.env.DSH_HOME ?? '')
    const botHome = typeof config?.botHome === 'string' && config.botHome.trim() !== ''
      ? resolve(config.botHome.trim())
      : resolveBotHome(profileContext, process.env.DSH_HOME ?? '')
    return { profileContext, uiPluginsDir, botHome }
  }

  const getUiSnapshot = async ({ refresh = false } = {}) => {
    if (!refresh && cachedUiSnapshot !== null) return cachedUiSnapshot
    const { profileContext, uiPluginsDir, botHome } = resolveUiPaths()
    const pm = ctx.get?.('pluginManager') ?? null
    let bundles = []
    if (typeof pm?.listBundles === 'function') {
      try { bundles = await pm.listBundles() } catch { bundles = [] }
    }
    let profilePlugins = []
    if (typeof pm?.listPlugins === 'function') {
      try { profilePlugins = await pm.listPlugins() } catch { profilePlugins = [] }
    }
    const appBoot = profileContext?.installAnchor && profileContext?.dir ? await loadAppBoot() : null
    const resolveBundleDir = typeof appBoot?.resolveBundleDir === 'function' && profileContext?.installAnchor && profileContext?.dir
      ? (pkgName) => {
        try {
          const dir = appBoot.resolveBundleDir('dsh', pkgName, profileContext.installAnchor, profileContext.dir)
          return typeof dir === 'string' && dir !== '' ? dir : null
        } catch {
          return null
        }
      }
      : null
    cachedUiSnapshot = await discoverUiPlugins({
      uiPluginsDir,
      botHome,
      bundles,
      plugins: profilePlugins,
      profileDir: typeof profileContext?.dir === 'string' && profileContext.dir.trim() !== '' ? profileContext.dir.trim() : null,
      resolveBundleDir,
    })
    return cachedUiSnapshot
  }

  const authorizeUiPlugins = (request) => {
    const admission = typeof ctx.connection.admit === 'function'
      ? ctx.connection.admit(request)
      : { rejection: 401 }
    if ('rejection' in admission) {
      return new Response(admission.rejection === 403 ? 'forbidden' : 'unauthorized', {
        status: admission.rejection,
        headers: SECURITY_HEADERS,
      })
    }
    if (admission.peer?.principal?.kind !== 'owner') {
      return new Response('forbidden', { status: 403, headers: SECURITY_HEADERS })
    }
    return undefined
  }

  const grantConsent = async (id) => {
    const { uiPluginsDir, botHome } = resolveUiPaths()
    return await grantLocalUiPluginConsent({ uiPluginsDir, botHome, id })
  }
  const uiPluginsResource = createUiPluginsResource({
    getSnapshot: getUiSnapshot,
    authorizeRequest: authorizeUiPlugins,
    grantConsent,
  })
  const uiPluginConsentHandler = createUiPluginConsentHandler({
    getSnapshot: getUiSnapshot,
    grantConsent,
  })
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: UI_PLUGINS_MANIFEST_PATH, resource: uiPluginsResource }),
    'dsbot-engine: ui plugins manifest route',
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: `${UI_PLUGINS_API_PREFIX}/files`, resource: uiPluginsResource }),
    'dsbot-engine: ui plugins files route',
  )
  ctx.inject(['workspaceRegistry'], (scope) => {
    scope.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: `${UI_PLUGINS_API_PREFIX}/workspaces`,
      resource: (request, peer) => {
        if (new URL(request.url).searchParams.has('token')) {
          return new Response('unauthorized', { status: 401, headers: SECURITY_HEADERS })
        }
        if (peer?.principal?.kind !== 'owner') {
          return new Response('forbidden', { status: 403, headers: SECURITY_HEADERS })
        }
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...SECURITY_HEADERS, allow: 'GET' } })
        const registry = scope.workspaceRegistry
        const resolveWorkspacePath = (workspace) => {
          if (typeof workspace?.path === 'string' && workspace.path !== '') return workspace.path
          if (workspace?.defaultEnvironmentId !== undefined && typeof registry.environments?.mainDirectory === 'function') {
            try {
              return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
            } catch {
              return undefined
            }
          }
          return undefined
        }
        const items = registry.list().map((workspace) => ({
          workspaceId: workspace.id,
          ...(workspace.defaultEnvironmentId === undefined ? {} : { defaultEnvironmentId: workspace.defaultEnvironmentId }),
          path: resolveWorkspacePath(workspace),
          title: workspace.title,
          sessionIds: Array.from(workspace.sessionIds ?? []),
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        }))
        return Response.json({
          items,
          archivedSessionIds: Array.from(registry.archivedSessionIds ?? []),
          pinnedSessionIds: Array.from(registry.pinnedSessionIds ?? []),
        }, { headers: { ...SECURITY_HEADERS, 'cache-control': 'no-store' } })
      },
    }), 'dsbot-engine: ui plugins workspaces route')
  })
  if (typeof ctx.connection?.fetch?.register === 'function') {
    ctx.effect(
      () => ctx.connection.fetch.register({
        path: UI_PLUGINS_CONSENT_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: uiPluginConsentHandler,
      }),
      'dsbot-engine: ui plugins consent route',
    )
  }
  const resource = createUiResource({ distDir, uiPluginsResource })
  const auth = ({ url }) => {
    let path
    try { path = decodeURIComponent(url.pathname).toLowerCase() } catch { return 'required' }
    const trimmed = path.length > 1 ? path.replace(/\/+$/u, '') : path
    return trimmed === '/' || trimmed === '/index.html' || ['.html', '.htm'].includes(extname(trimmed))
      ? 'required' : 'anonymous'
  }
  ctx.effect(() => ctx.webServer.registerFallback({ resource, auth }), 'dsbot-engine: ui dist fallback')
}
