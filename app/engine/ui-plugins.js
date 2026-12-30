// Local desktop UI & theme plugin discovery, consent/kill-list gating, and authenticated static serving.
// Supports:
//   1. Drop-in plugins under `<DSH_HOME>/ui-plugins/<folder>/` (manifest.json or package.json)
//      — ESM code plugins fail closed behind content-hash, kill-list, and explicit user consent gates.
//      — Pure data theme plugins are offline CSSOM-sanitized and still checked against the kill list.
//   2. Enabled DSH/Bot profile bundles declaring `dsBot.ui` or standard DSH Web `dsh.client`
//   3. Enabled custom third-party profile plugins declaring `dsBot.ui` or `dsh.client`
// All routes require the Host session cookie and strictly confine file reads to each plugin's real root.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  UiPluginGateError,
  hashUiPluginTree,
  loadUiPluginKillList,
  matchUiPluginKillList,
  readUiPluginConsentStore,
  uiPluginConsentFingerprint,
  writeUiPluginConsentRecord,
} from './ui-plugin-gate.js'

export const UI_PLUGINS_API_PREFIX = '/api/ui-plugins'
export const UI_PLUGINS_MANIFEST_PATH = `${UI_PLUGINS_API_PREFIX}/manifest`
export const UI_PLUGINS_CONSENT_PATH = `${UI_PLUGINS_API_PREFIX}/consent`
export const UI_PLUGINS_FILES_PREFIX = `${UI_PLUGINS_API_PREFIX}/files/`
const MAX_CONSENT_BODY_BYTES = 16 * 1024

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const THEME_ID_RE = /^[a-z][\w-]{0,31}$/
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i
const THEME_KEYS = ['bg', 'sidebar', 'bubble', 'card', 'text', 'user', 'userText', 'accent']
const MAX_THEME_CSS_BYTES = 64 * 1024
const MAX_MANIFEST_BYTES = 256 * 1024
const STATIC_MISS_CODES = new Set(['ENOENT', 'EISDIR', 'ENOTDIR'])
const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff' }

const ALLOWED_PLUGIN_MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

const CORE_PACKAGES = new Set(['ds-bot', '@deepseek-ai/ds-bot', 'dsbot-engine', '@deepseek-ai/dsh-base'])
const BUILTIN_DSH_SEED_PACKAGES = new Set([
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-slots',
])
// DSH 0.3+/0.4 browser bundles live in `lib/` next to `client.js`, `client.*.js` chunks,
// and `assets/` (KaTeX fonts). The file route serves that directory under the package name.
const engineRequire = createRequire(import.meta.url)

/**
 * Resolve the static `lib/` directory of a built-in DSH client runtime seed package
 * so DSH split language chunks (`client.<lang>.js`) and KaTeX font assets under
 * `lib/assets/**` can be served over `/api/ui-plugins/files/<encodedPkg>/...` without
 * exposing `package.json`, `src/`, or `.map` files.
 */
export function resolveBuiltinSeedLibDir(pkgName, resolvePkg = (spec) => engineRequire.resolve(spec)) {
  if (!BUILTIN_DSH_SEED_PACKAGES.has(pkgName)) return null
  try {
    const pkgJson = resolvePkg(`${pkgName}/package.json`)
    const libDir = join(dirname(pkgJson), 'lib')
    return statSync(libDir, { throwIfNoEntry: false })?.isDirectory() ? libDir : null
  } catch {
    return null
  }
}
const OFFICIAL_DSH_PACKAGE_RE = /^@deepseek-ai\/(?:dsh-|cordis(?:$|[-/]))/i
const BARE_PACKAGE_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

function isOfficialDshPackage(pkgName) {
  const name = typeof pkgName === 'string' ? pkgName.trim() : ''
  if (name === '') return true
  return CORE_PACKAGES.has(name) || OFFICIAL_DSH_PACKAGE_RE.test(name) || name.startsWith('cordis:')
}

/**
 * Extract standard DSH Web `dsh.client` bundle metadata from a parsed `package.json`.
 * Mirrors `@deepseek-ai/dsh-client-modules`'s `parseDshClient` + `clientExportOf`.
 */
export function extractDshWebClient(pkg) {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return null
  const decl = pkg.dsh?.client
  if (!decl || typeof decl !== 'object' || Array.isArray(decl)) return null
  if (decl.platform !== 'web') return null
  const exportsField = pkg.exports
  if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) return null
  const rawExport = exportsField['./client']
  let entry = null
  if (typeof rawExport === 'string' && rawExport.trim() !== '') {
    entry = rawExport.trim()
  } else if (rawExport && typeof rawExport === 'object' && !Array.isArray(rawExport)) {
    const candidate = rawExport.browser ?? rawExport.default ?? rawExport.import
    if (typeof candidate === 'string' && candidate.trim() !== '') entry = candidate.trim()
  }
  if (!entry) return null
  return {
    entry,
    inject: cleanStringList(decl.inject),
    external: cleanStringList(decl.external),
    immediately: decl.immediately === true,
  }
}

function findNearestPackageDir(targetPath, stopDir = '') {
  if (!targetPath) return null
  let dir
  try {
    dir = existsSync(targetPath) && statSync(targetPath).isDirectory() ? targetPath : dirname(targetPath)
  } catch {
    dir = dirname(targetPath)
  }
  const stop = stopDir ? resolve(stopDir) : ''
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(dir, 'package.json'))) return dir
    if (stop && resolve(dir) === stop) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function resolveLocalModulePath(moduleName, baseDir = '') {
  const raw = String(moduleName ?? '').trim()
  if (raw === '' || raw.includes('\0')) return null
  if (raw.startsWith('file://')) {
    try { return fileURLToPath(raw) } catch { return null }
  }
  if (isAbsolute(raw)) return raw
  if ((raw.startsWith('./') || raw.startsWith('../')) && baseDir) {
    return resolve(baseDir, raw)
  }
  return null
}

async function resolvePackageDirForModule(moduleName, { bundleDir = null, profileDir = null, resolveBundleDir = null } = {}) {
  const raw = typeof moduleName === 'string' ? moduleName.trim() : ''
  if (raw === '' || raw.includes('\0') || raw.startsWith('cordis:')) return null
  const localPath = resolveLocalModulePath(raw, profileDir ?? '')
  if (localPath) return findNearestPackageDir(localPath, profileDir ?? '')

  // Bare package or subpath (`@scope/pkg/subpath` -> `@scope/pkg`).
  const parts = raw.split('/')
  const pkgName = raw.startsWith('@')
    ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : '')
    : parts[0]
  if (!BARE_PACKAGE_RE.test(pkgName)) return null
  const pkgSegments = pkgName.split('/')
  const candidates = []
  if (bundleDir) candidates.push(join(bundleDir, 'node_modules', ...pkgSegments))
  if (profileDir) candidates.push(join(profileDir, 'node_modules', ...pkgSegments))
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  if (typeof resolveBundleDir === 'function') {
    try {
      const resolved = await resolveBundleDir(pkgName)
      if (typeof resolved === 'string' && resolved.trim() !== '' && existsSync(join(resolved, 'package.json'))) {
        return resolved
      }
    } catch {
      // Ignore unresolvable bundle lookup.
    }
  }
  return null
}

function withSep(dir) {
  return dir.endsWith(sep) ? dir : dir + sep
}

function isInsideDir(targetPath, parentPath) {
  if (!targetPath || !parentPath) return false
  return targetPath === parentPath || targetPath.startsWith(withSep(parentPath))
}

function bytesBody(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function readJsonFile(path) {
  const info = statSync(path)
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) {
    throw new Error('Manifest file is too large or not a regular file')
  }
  return JSON.parse(readFileSync(path, 'utf8'))
}

function cleanStringList(raw) {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean))]
}

function normalizeRelativeEntry(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (trimmed === '' || trimmed.startsWith('/') || isAbsolute(trimmed) || trimmed.includes('\0') || trimmed.includes(':')) {
    return null
  }
  const normalized = normalize(trimmed).replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null
  const segments = normalized.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || /[. ]$/u.test(seg)) return null
  }
  return normalized
}

function validateThemeDef(raw, fallbackId, fallbackLabel) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Theme definition must be an object')
  }
  const id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : fallbackId
  if (!THEME_ID_RE.test(id)) {
    throw new Error('Theme id must start with a lowercase letter and use only letters, digits, _ or - (max 32 chars)')
  }
  const cleanMode = (modeName) => {
    const mode = raw[modeName]
    if (!mode || typeof mode !== 'object' || Array.isArray(mode)) {
      throw new Error(`Theme is missing "${modeName}" colors`)
    }
    const out = {}
    for (const key of THEME_KEYS) {
      const value = mode[key]
      if (typeof value !== 'string' || !HEX_COLOR_RE.test(value.trim())) {
        throw new Error(`Theme ${modeName}.${key} must be a #rrggbb color`)
      }
      out[key] = value.trim().toLowerCase()
    }
    return out
  }
  const css = typeof raw.css === 'string' ? raw.css : ''
  if (Buffer.byteLength(css, 'utf8') > MAX_THEME_CSS_BYTES) {
    throw new Error('Theme CSS exceeds the 64 KB limit')
  }
  return {
    id,
    label: typeof raw.label === 'string' && raw.label.trim() !== '' ? raw.label.trim() : fallbackLabel,
    light: cleanMode('light'),
    dark: cleanMode('dark'),
    ...(css ? { css } : {}),
  }
}

/**
 * Inspect a package directory's `package.json` for DSH Web client metadata and
 * DS Bot desktop UI declarations (`dsBot.ui`).
 */
export function inspectPackageUiMeta(pkgDir) {
  if (typeof pkgDir !== 'string' || pkgDir.trim() === '') {
    return { hasDshClient: false, dsBotUi: null, pkg: null }
  }
  const pkgPath = join(pkgDir, 'package.json')
  if (!existsSync(pkgPath)) return { hasDshClient: false, dsBotUi: null, pkg: null }
  let pkg
  try {
    pkg = readJsonFile(pkgPath)
  } catch {
    return { hasDshClient: false, dsBotUi: null, pkg: null }
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    return { hasDshClient: false, dsBotUi: null, pkg: null }
  }
  const dshClient = Boolean(pkg.dsh && typeof pkg.dsh === 'object' && pkg.dsh.client && typeof pkg.dsh.client === 'object')
  const clientExport = Boolean(pkg.exports && typeof pkg.exports === 'object' && Object.hasOwn(pkg.exports, './client'))
  const depNames = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]
  const dependsOnDshWeb = depNames.some(dep =>
    dep === '@deepseek-ai/dsh-web-app'
    || dep.startsWith('@deepseek-ai/dsh-client-ui-')
    || dep === '@deepseek-ai/dsh-client-modules'
    || dep === '@deepseek-ai/dsh-cordis-client-runner')
  const rawUi = pkg.dsBot?.ui ?? null
  let dsBotUi = null
  if (typeof rawUi === 'string' && rawUi.trim() !== '') {
    dsBotUi = { entry: rawUi.trim() }
  } else if (rawUi && typeof rawUi === 'object' && !Array.isArray(rawUi)) {
    dsBotUi = rawUi
  }
  return {
    hasDshClient: dshClient || clientExport || dependsOnDshWeb,
    dsBotUi,
    pkg,
  }
}

/** Resolve `<DSH_HOME>` from DSH's profileContext (or an explicit home fallback). */
function resolveDshHome(profileContext, homeFallback = '') {
  const home = typeof profileContext?.home === 'string' && profileContext.home.trim() !== ''
    ? profileContext.home.trim()
    : (typeof profileContext?.dir === 'string' && profileContext.dir.trim() !== ''
      ? dirname(dirname(profileContext.dir.trim()))
      : (typeof homeFallback === 'string' ? homeFallback.trim() : ''))
  return home !== '' ? resolve(home) : null
}

/** Resolve `<DSH_HOME>/ui-plugins` from DSH's profileContext (or an explicit home fallback). */
export function resolveUiPluginsDir(profileContext, homeFallback = '') {
  const home = resolveDshHome(profileContext, homeFallback)
  return home !== null ? join(home, 'ui-plugins') : null
}

/** Resolve `<DSH_HOME>/bot` from DSH's profileContext (or an explicit home fallback). */
export function resolveBotHome(profileContext, homeFallback = '') {
  const home = resolveDshHome(profileContext, homeFallback)
  return home !== null ? join(home, 'bot') : null
}

async function resolveContainedFile(rootDir, relPath) {
  const normalized = normalizeRelativeEntry(relPath)
  if (normalized === null) throw new Error('Plugin entry path must stay inside the plugin folder')
  const root = resolve(rootDir)
  const target = resolve(root, normalized)
  if (!target.startsWith(withSep(root))) {
    throw new Error('Plugin entry path escapes the plugin folder')
  }
  const realRoot = await realpath(root)
  const realTarget = await realpath(target)
  if (!realTarget.startsWith(withSep(realRoot))) {
    throw new Error('Plugin entry symlink escapes the plugin folder')
  }
  const info = statSync(realTarget)
  if (!info.isFile()) throw new Error('Plugin entry must be a file')
  return { normalized, realRoot, realTarget }
}

function pluginFilesUrl(pluginId, relPath) {
  const encodedRel = relPath.split('/').map(encodeURIComponent).join('/')
  return `${UI_PLUGINS_FILES_PREFIX}${encodeURIComponent(pluginId)}/${encodedRel}`
}

async function parseUiPluginSpec({ id, fallbackName, rootDir, spec, source, packageName = null }) {
  const name = typeof spec?.name === 'string' && spec.name.trim() !== '' ? spec.name.trim() : fallbackName
  const pages = cleanStringList(spec?.pages)
  const inject = cleanStringList(spec?.inject)
  const hasEntry = typeof spec?.entry === 'string' && spec.entry.trim() !== ''
  const hasTheme = spec?.theme !== undefined && spec?.theme !== null

  if (!hasEntry && !hasTheme) {
    throw new Error('UI plugin manifest must declare "entry" (JS module) or "theme" (theme object or JSON file)')
  }

  let url = null
  let rootReal = null
  let normalizedEntry = null
  if (hasEntry) {
    const resolved = await resolveContainedFile(rootDir, spec.entry)
    const ext = extname(resolved.normalized).toLowerCase()
    if (ext !== '.js' && ext !== '.mjs') {
      throw new Error('UI plugin entry must be a .js or .mjs module')
    }
    url = pluginFilesUrl(id, resolved.normalized)
    rootReal = resolved.realRoot
    normalizedEntry = resolved.normalized
  }

  let theme = null
  if (hasTheme) {
    let rawTheme = spec.theme
    if (typeof rawTheme === 'string') {
      const resolved = await resolveContainedFile(rootDir, rawTheme)
      rawTheme = readJsonFile(resolved.realTarget)
    }
    const defaultThemeId = id.replace(/^local:|^bundle:/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, 't-')
    theme = validateThemeDef(rawTheme, defaultThemeId.slice(0, 32) || 'custom-theme', name)
  }

  return {
    descriptor: {
      id,
      name,
      source,
      kind: url ? 'esm' : 'theme',
      ...(url ? { url } : {}),
      ...(theme ? { theme } : {}),
      ...(packageName ? { packageName } : {}),
      dir: resolve(rootDir),
      pages,
      inject,
    },
    rootDir: rootReal ?? resolve(rootDir),
    normalizedEntry,
  }
}

async function parseDshClientPluginSpec({ id, fallbackName, rootDir, pkg, dshClient, source, packageName }) {
  const resolved = await resolveContainedFile(rootDir, dshClient.entry)
  const ext = extname(resolved.normalized).toLowerCase()
  if (ext !== '.js' && ext !== '.mjs') {
    throw new Error('DSH client plugin entry must be a .js or .mjs bundle')
  }
  const url = pluginFilesUrl(id, resolved.normalized)
  const assetsBase = `${UI_PLUGINS_FILES_PREFIX}${encodeURIComponent(id)}/`
  const entryDir = dirname(resolved.normalized).replace(/\\/g, '/')
  const clientDir = entryDir && entryDir !== '.' ? entryDir : ''
  const resolvedPkgName = (typeof pkg?.name === 'string' && pkg.name.trim() !== '' ? pkg.name.trim() : '')
    || (typeof packageName === 'string' && packageName.trim() !== '' ? packageName.trim() : '')
    || fallbackName
  const displayName = (typeof pkg?.displayName === 'string' && pkg.displayName.trim() !== '' ? pkg.displayName.trim() : '')
    || resolvedPkgName
  return {
    descriptor: {
      id,
      name: displayName,
      source,
      kind: 'dsh-client',
      url,
      assetsBase,
      ...(clientDir ? { clientDir } : {}),
      packageName: resolvedPkgName,
      dir: resolve(rootDir),
      pages: [],
      inject: [],
      dshInject: dshClient.inject,
      dshExternal: dshClient.external,
    },
    rootDir: resolved.realRoot,
  }
}

/**
 * A bundle may publish desktop UI code only when DSH actually accepts it:
 * enabled in the profile, files present (`availability !== 'missing'`), and no
 * load/compatibility error (e.g. unexempted `incompatible-version` or `unsupported-platform`).
 */
export function isBundleEligibleForUi(bundle) {
  if (!bundle || typeof bundle !== 'object') return false
  if (bundle.enabled !== true) return false
  if (bundle.availability === 'missing') return false
  if (bundle.error) return false
  return true
}

function isCustomPluginEligibleForUi(plugin) {
  if (!plugin || typeof plugin !== 'object') return false
  if (plugin.enabled === false) return false
  if (plugin.error) return false
  if (plugin.fiberPhase === 'failed' || plugin.fiberState === 3) return false
  return true
}

function killErrorMessage(match) {
  return match?.reason ? `Blocked by plugin kill list: ${match.reason}` : 'Blocked by plugin kill list.'
}

function stripExecutableFields(descriptor) {
  const { url: _url, theme: _theme, assetsBase: _assetsBase, ...rest } = descriptor
  return rest
}

async function readLocalDropInCandidate(dir, fallbackSlug) {
  const hasManifest = existsSync(join(dir, 'manifest.json'))
  const hasPkg = existsSync(join(dir, 'package.json'))
  if (!hasManifest && !hasPkg) return null
  const metaFile = hasManifest ? 'manifest.json' : 'package.json'
  const containedMeta = await resolveContainedFile(dir, metaFile)
  const raw = readJsonFile(containedMeta.realTarget)
  const spec = hasManifest
    ? raw
    : (typeof raw?.dsBot?.ui === 'string'
      ? { entry: raw.dsBot.ui, name: raw.name }
      : (raw?.dsBot?.ui && typeof raw.dsBot.ui === 'object' ? { name: raw.name, ...raw.dsBot.ui } : raw))
  const rawId = typeof spec?.id === 'string' && spec.id.trim() !== '' ? spec.id.trim() : fallbackSlug
  if (!PLUGIN_ID_RE.test(rawId)) {
    throw new Error(`Invalid UI plugin id "${rawId}"`)
  }
  const version = typeof raw?.version === 'string' && raw.version.trim() !== ''
    ? raw.version.trim()
    : (typeof spec?.version === 'string' && spec.version.trim() !== '' ? spec.version.trim() : null)
  const id = `local:${rawId}`
  const packageName = !hasManifest && typeof raw?.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : null
  const parsed = await parseUiPluginSpec({
    id,
    fallbackName: fallbackSlug,
    rootDir: dir,
    spec,
    source: 'local',
    packageName,
  })
  return { id, rawId, packageName, version, parsed }
}

/**
 * Scan `<DSH_HOME>/ui-plugins/`, enabled profile bundles, and enabled custom profile plugins
 * for desktop UI / theme plugins (both native `dsBot.ui` and standard DSH Web `dsh.client`).
 * Local drop-in code plugins fail closed behind content hashing, kill-list checks, and explicit
 * consent stored under `<botHome>/ui-plugin-consent.json`; bundle and custom profile plugins
 * still enforce the kill list at discovery and file-serve time.
 */
export async function discoverUiPlugins({
  uiPluginsDir = null,
  botHome = null,
  bundles = [],
  plugins: profilePlugins = [],
  profileDir = null,
  resolveBundleDir = null,
  resolveSeedPackage,
} = {}) {
  const plugins = []
  const roots = new Map()
  const seenIds = new Set()
  const seenPackages = new Set()
  const [killListEntries, consentStore] = await Promise.all([
    loadUiPluginKillList(botHome),
    readUiPluginConsentStore(botHome),
  ])
  const uiPluginsDirReal = typeof uiPluginsDir === 'string' && uiPluginsDir.trim() !== '' && existsSync(uiPluginsDir)
    ? await realpath(resolve(uiPluginsDir)).catch(() => resolve(uiPluginsDir))
    : null

  const registerPackageUi = async ({
    pkgDir,
    fallbackName,
    fallbackVersion = null,
    sourcePrefix,
    dshPrefix,
    source,
    dshSource,
  }) => {
    if (!pkgDir) return
    const realPkgDir = await realpath(resolve(pkgDir)).catch(() => resolve(pkgDir))
    // Drop-in local plugins under `<DSH_HOME>/ui-plugins/` must never bypass Path 1's consent gate.
    if (uiPluginsDirReal && isInsideDir(realPkgDir, uiPluginsDirReal)) return
    const meta = inspectPackageUiMeta(pkgDir)
    const canonicalPkgName = (typeof meta.pkg?.name === 'string' && meta.pkg.name.trim() !== '' ? meta.pkg.name.trim() : '') || fallbackName
    if (!canonicalPkgName || isOfficialDshPackage(canonicalPkgName)) return
    if (seenPackages.has(canonicalPkgName)) return
    const pkgVersion = typeof meta.pkg?.version === 'string' && meta.pkg.version.trim() !== ''
      ? meta.pkg.version.trim()
      : (typeof fallbackVersion === 'string' && fallbackVersion.trim() !== '' ? fallbackVersion.trim() : null)
    const fallbackKillId = typeof fallbackName === 'string'
      && fallbackName.trim() !== ''
      && fallbackName !== canonicalPkgName
      && !isAbsolute(fallbackName)
      && !fallbackName.startsWith('file://')
      ? fallbackName.trim()
      : null

    if (meta.dsBotUi) {
      const id = `${sourcePrefix}:${canonicalPkgName}`
      if (seenIds.has(id)) return
      try {
        const parsed = await parseUiPluginSpec({
          id,
          fallbackName: canonicalPkgName,
          rootDir: pkgDir,
          spec: meta.dsBotUi,
          source,
          packageName: canonicalPkgName,
        })
        seenIds.add(id)
        seenPackages.add(canonicalPkgName)
        const killIds = [...new Set([id, canonicalPkgName, ...(fallbackKillId ? [fallbackKillId] : [])])]
        const killed = matchUiPluginKillList(killListEntries, { ids: killIds, version: pkgVersion })
        if (killed) {
          plugins.push({
            ...stripExecutableFields(parsed.descriptor),
            gateStatus: 'killed',
            killed: true,
            error: killErrorMessage(killed),
          })
          return
        }
        plugins.push(parsed.descriptor)
        if (parsed.descriptor.url) {
          roots.set(id, {
            rootDir: parsed.rootDir,
            expectedHash: null,
            gated: false,
            botHome,
            killIds,
            version: pkgVersion,
          })
        }
      } catch (error) {
        seenIds.add(id)
        seenPackages.add(canonicalPkgName)
        plugins.push({
          id,
          name: canonicalPkgName,
          source,
          kind: 'esm',
          packageName: canonicalPkgName,
          dir: resolve(pkgDir),
          pages: [],
          inject: [],
          error: error?.message ?? String(error),
        })
      }
      return
    }

    const dshClient = extractDshWebClient(meta.pkg)
    if (!dshClient) return
    const id = `${dshPrefix}:${canonicalPkgName}`
    if (seenIds.has(id)) return
    try {
      const parsed = await parseDshClientPluginSpec({
        id,
        fallbackName: canonicalPkgName,
        rootDir: pkgDir,
        pkg: meta.pkg,
        dshClient,
        source: dshSource,
        packageName: canonicalPkgName,
      })
      seenIds.add(id)
      seenPackages.add(canonicalPkgName)
      const killIds = [...new Set([id, canonicalPkgName, ...(fallbackKillId ? [fallbackKillId] : [])])]
      const killed = matchUiPluginKillList(killListEntries, { ids: killIds, version: pkgVersion })
      if (killed) {
        plugins.push({
          ...stripExecutableFields(parsed.descriptor),
          gateStatus: 'killed',
          killed: true,
          error: killErrorMessage(killed),
        })
        return
      }
      plugins.push(parsed.descriptor)
      roots.set(id, {
        rootDir: parsed.rootDir,
        expectedHash: null,
        gated: false,
        botHome,
        killIds,
        version: pkgVersion,
      })
    } catch (error) {
      seenIds.add(id)
      seenPackages.add(canonicalPkgName)
      plugins.push({
        id,
        name: canonicalPkgName,
        source: dshSource,
        kind: 'dsh-client',
        packageName: canonicalPkgName,
        dir: resolve(pkgDir),
        pages: [],
        inject: [],
        error: error?.message ?? String(error),
      })
    }
  }

  // 1. Local drop-in UI / theme plugins under `<DSH_HOME>/ui-plugins/<folder>/`.
  if (typeof uiPluginsDir === 'string' && uiPluginsDir.trim() !== '' && existsSync(uiPluginsDir)) {
    let entries = []
    try {
      entries = readdirSync(uiPluginsDir, { withFileTypes: true })
        .filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
        .sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      entries = []
    }
    for (const entry of entries) {
      const dir = join(uiPluginsDir, entry.name)
      try {
        if (!statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      const hasManifest = existsSync(join(dir, 'manifest.json'))
      const hasPkg = existsSync(join(dir, 'package.json'))
      if (!hasManifest && !hasPkg) continue

      const fallbackSlug = entry.name
      const fallbackId = `local:${fallbackSlug}`
      let recordId = fallbackId
      let recordName = fallbackSlug
      let pushed = false
      try {
        const candidate = await readLocalDropInCandidate(dir, fallbackSlug)
        if (!candidate) continue
        const { id, rawId, packageName, version, parsed } = candidate
        recordId = id
        recordName = parsed.descriptor.name || fallbackSlug
        if (seenIds.has(id)) continue

        const killIds = [id, rawId, ...(packageName ? [packageName] : [])]
        if (parsed.descriptor.kind !== 'theme') {
          const { hash: contentHash } = await hashUiPluginTree(parsed.rootDir)
          const killed = matchUiPluginKillList(killListEntries, { ids: killIds, version, contentHash })
          if (killed) {
            seenIds.add(id)
            pushed = true
            plugins.push({
              ...stripExecutableFields(parsed.descriptor),
              gateStatus: 'killed',
              killed: true,
              contentHash,
              error: killErrorMessage(killed),
            })
            continue
          }
          const fingerprint = uiPluginConsentFingerprint({
            id,
            version,
            entry: parsed.normalizedEntry,
            pages: parsed.descriptor.pages,
            inject: parsed.descriptor.inject,
            contentHash,
          })
          const stored = consentStore[id]
          if (!stored || stored.fingerprint !== fingerprint) {
            const drifted = Boolean(stored)
            seenIds.add(id)
            pushed = true
            plugins.push({
              ...stripExecutableFields(parsed.descriptor),
              gateStatus: 'consent-required',
              consentRequired: true,
              ...(drifted ? { consentDrifted: true } : {}),
              contentHash,
              error: drifted
                ? 'Local UI plugin files changed since last approval. Approve again to run it.'
                : 'Approval required before this local UI plugin can run.',
            })
            continue
          }
          seenIds.add(id)
          pushed = true
          plugins.push({
            ...parsed.descriptor,
            gateStatus: 'granted',
            contentHash,
          })
          roots.set(id, {
            rootDir: parsed.rootDir,
            expectedHash: contentHash,
            gated: true,
            botHome,
            killIds,
            version,
          })
        } else {
          const killed = matchUiPluginKillList(killListEntries, { ids: killIds, version })
          seenIds.add(id)
          pushed = true
          if (killed) {
            plugins.push({
              ...stripExecutableFields(parsed.descriptor),
              gateStatus: 'killed',
              killed: true,
              error: killErrorMessage(killed),
            })
            continue
          }
          plugins.push(parsed.descriptor)
        }
      } catch (error) {
        if (pushed || seenIds.has(recordId)) continue
        seenIds.add(recordId)
        plugins.push({
          id: recordId,
          name: recordName,
          source: 'local',
          kind: 'esm',
          dir: resolve(dir),
          pages: [],
          inject: [],
          gateStatus: 'error',
          error: error?.message ?? String(error),
        })
      }
    }
  }

  // 2. Enabled, eligible profile bundles declaring `dsBot.ui` or standard DSH Web `dsh.client`.
  const bundleEntryIds = new Set()
  const bundleRowIds = new Set()
  if (Array.isArray(bundles)) {
    for (const bundle of bundles) {
      for (const row of bundle?.rows ?? []) {
        if (row?.entryId) bundleEntryIds.add(String(row.entryId))
        if (row?.rowId) bundleRowIds.add(String(row.rowId))
      }
    }
  }
  if (Array.isArray(bundles) && typeof resolveBundleDir === 'function') {
    for (const bundle of bundles) {
      const pkgName = typeof bundle?.name === 'string' ? bundle.name.trim() : ''
      if (!pkgName || isOfficialDshPackage(pkgName) || !isBundleEligibleForUi(bundle)) continue
      let pkgDir = null
      try {
        pkgDir = await resolveBundleDir(pkgName)
      } catch {
        pkgDir = null
      }
      if (!pkgDir) continue
      await registerPackageUi({
        pkgDir,
        fallbackName: pkgName,
        fallbackVersion: typeof bundle?.version === 'string' ? bundle.version : null,
        sourcePrefix: 'bundle',
        dshPrefix: 'dsh',
        source: 'bundle',
        dshSource: 'dsh-bundle',
      })
      // Also inspect any non-official sub-packages referenced by enabled rows of this bundle.
      for (const row of bundle?.rows ?? []) {
        if (row?.enabled === false || row?.error) continue
        const mod = typeof row?.moduleName === 'string' ? row.moduleName.trim() : ''
        if (!mod || isOfficialDshPackage(mod)) continue
        const subDir = await resolvePackageDirForModule(mod, { bundleDir: pkgDir, profileDir, resolveBundleDir })
        if (!subDir || resolve(subDir) === resolve(pkgDir)) continue
        await registerPackageUi({
          pkgDir: subDir,
          fallbackName: mod,
          fallbackVersion: typeof row?.version === 'string' ? row.version : null,
          sourcePrefix: 'bundle',
          dshPrefix: 'dsh',
          source: 'bundle',
          dshSource: 'dsh-bundle',
        })
      }
    }
  }

  // 3. Enabled custom (non-bundle) third-party profile plugins with `dsBot.ui` or `dsh.client`.
  if (Array.isArray(profilePlugins) && profilePlugins.length > 0) {
    for (const plugin of profilePlugins) {
      if (!isCustomPluginEligibleForUi(plugin)) continue
      const entryId = String(plugin.entryId ?? plugin.id ?? '')
      const bareId = entryId.replace(/^include:/, '')
      const patchId = plugin.patchId !== undefined ? String(plugin.patchId) : ''
      const fromBundle = (entryId !== '' && bundleEntryIds.has(entryId))
        || (bareId !== '' && bundleRowIds.has(bareId))
        || (patchId !== '' && bundleRowIds.has(patchId))
        || (entryId !== '' && bundleRowIds.has(entryId))
      if (fromBundle) continue
      const mod = typeof plugin.moduleName === 'string' ? plugin.moduleName.trim() : ''
      if (!mod || isOfficialDshPackage(mod)) continue
      const pkgDir = await resolvePackageDirForModule(mod, { profileDir, resolveBundleDir })
      if (!pkgDir) continue
      await registerPackageUi({
        pkgDir,
        fallbackName: mod,
        fallbackVersion: typeof plugin?.version === 'string' ? plugin.version : null,
        sourcePrefix: 'bundle',
        dshPrefix: 'dsh-custom',
        source: 'bundle',
        dshSource: 'dsh-plugin',
      })
    }
  }

  for (const name of BUILTIN_DSH_SEED_PACKAGES) {
    if (roots.has(name)) continue
    const rootDir = resolveBuiltinSeedLibDir(name, resolveSeedPackage)
    if (!rootDir) continue
    roots.set(name, { rootDir, expectedHash: null, gated: false })
  }

  return {
    uiPluginsDir: uiPluginsDir ? resolve(uiPluginsDir) : null,
    plugins,
    roots,
  }
}

/**
 * Compute fresh content hash and consent fingerprint server-side for one local drop-in ESM UI plugin,
 * reject killed or invalid trees, and persist explicit user approval in `<botHome>/ui-plugin-consent.json`.
 */
export async function grantLocalUiPluginConsent({ uiPluginsDir, botHome, id, writable } = {}) {
  const targetId = typeof id === 'string' ? id.trim() : ''
  if (!targetId.startsWith('local:')) {
    throw new UiPluginGateError('invalid-id', 'Only local drop-in UI plugins can be approved here.', 400)
  }
  if (typeof uiPluginsDir !== 'string' || uiPluginsDir.trim() === '' || !existsSync(uiPluginsDir)) {
    throw new UiPluginGateError('not-found', `Local UI plugin "${targetId}" was not found.`, 404)
  }

  let entries = []
  try {
    entries = readdirSync(uiPluginsDir, { withFileTypes: true })
      .filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    entries = []
  }

  let matched = null
  for (const entry of entries) {
    const dir = join(uiPluginsDir, entry.name)
    try {
      if (!statSync(dir).isDirectory()) continue
      const candidate = await readLocalDropInCandidate(dir, entry.name)
      if (candidate && candidate.id === targetId) {
        matched = candidate
        break
      }
    } catch (error) {
      if (`local:${entry.name}` === targetId) {
        throw new UiPluginGateError('invalid-plugin', error?.message ?? String(error), 400)
      }
    }
  }

  if (!matched) {
    throw new UiPluginGateError('not-found', `Local UI plugin "${targetId}" was not found.`, 404)
  }
  if (matched.parsed.descriptor.kind === 'theme') {
    return { ok: true, id: targetId, contentHash: null, fingerprint: null }
  }

  const { hash: contentHash } = await hashUiPluginTree(matched.parsed.rootDir)
  const killListEntries = await loadUiPluginKillList(botHome)
  const killIds = [matched.id, matched.rawId, ...(matched.packageName ? [matched.packageName] : [])]
  const killed = matchUiPluginKillList(killListEntries, { ids: killIds, version: matched.version, contentHash })
  if (killed) {
    throw new UiPluginGateError('killed', killErrorMessage(killed), 403)
  }

  const fingerprint = uiPluginConsentFingerprint({
    id: matched.id,
    version: matched.version,
    entry: matched.parsed.normalizedEntry,
    pages: matched.parsed.descriptor.pages,
    inject: matched.parsed.descriptor.inject,
    contentHash,
  })
  await writeUiPluginConsentRecord(botHome, matched.id, { fingerprint, contentHash }, { writable })
  return { ok: true, id: matched.id, contentHash, fingerprint }
}

/**
 * Decode and validate the raw encoded relative path portion after `/api/ui-plugins/files/<encodedId>/`.
 * Decodes each segment exactly once so encoded separators (`%2F`, `%5C`) inside a segment are rejected
 * instead of silently turning into path separators or breaking scoped package ids (`@scope/pkg`).
 */
function parseEncodedPluginRelPath(rawRel) {
  if (!rawRel || rawRel.startsWith('/') || rawRel.endsWith('/')) return { status: 403 }
  const rawSegments = rawRel.split('/')
  const decodedSegments = []
  for (const rawSeg of rawSegments) {
    if (rawSeg === '') return { status: 403 }
    let seg
    try {
      seg = decodeURIComponent(rawSeg)
    } catch {
      return { status: 400 }
    }
    if (
      seg === ''
      || seg === '.'
      || seg === '..'
      || seg === '.git'
      || seg.includes('/')
      || seg.includes('\\')
      || seg.includes(':')
      || seg.includes('\0')
      || /[. ]$/u.test(seg)
    ) {
      return { status: 403 }
    }
    decodedSegments.push(seg)
  }
  return { ok: true, relPath: decodedSegments.join('/') }
}

async function readBoundedJson(request, maxBytes = MAX_CONSENT_BODY_BYTES) {
  const buf = Buffer.from(await request.arrayBuffer())
  if (buf.byteLength > maxBytes) {
    throw new UiPluginGateError('payload-too-large', 'Request body is too large.', 413)
  }
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    throw new UiPluginGateError('invalid-json', 'Request body must be valid JSON.', 400)
  }
}

/**
 * Handle an already-authorized `POST /api/ui-plugins/consent` request (for `ctx.connection.fetch.register`).
 */
export function createUiPluginConsentHandler({ getSnapshot, grantConsent }) {
  return async (request) => {
    if (typeof grantConsent !== 'function') {
      return new Response(JSON.stringify({ error: 'UI plugin consent is not configured.' }), {
        status: 501,
        headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    try {
      const body = await readBoundedJson(request)
      const id = typeof body?.id === 'string' ? body.id.trim() : ''
      if (!id) {
        throw new UiPluginGateError('invalid-id', 'Missing UI plugin id.', 400)
      }
      const result = await grantConsent(id)
      await getSnapshot({ refresh: true })
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    } catch (error) {
      const status = error instanceof UiPluginGateError ? error.status : 500
      return new Response(JSON.stringify({ error: error?.message ?? String(error), code: error?.code ?? 'error' }), {
        status,
        headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
  }
}

/**
 * Create the authenticated Fetch handler for `/api/ui-plugins/manifest`, `/api/ui-plugins/consent`,
 * and `/api/ui-plugins/files/*`.
 */
export function createUiPluginsResource({ getSnapshot, authorizeRequest, grantConsent = null, resolveSeedDir = resolveBuiltinSeedLibDir }) {
  const handleConsent = createUiPluginConsentHandler({ getSnapshot, grantConsent })
  return async (request, peer) => {
    const url = new URL(request.url)
    const rawPathname = url.pathname
    const isConsentRoute = rawPathname === UI_PLUGINS_CONSENT_PATH

    if (isConsentRoute) {
      if (request.method !== 'POST') {
        return new Response(null, { status: 405, headers: { ...SECURITY_HEADERS, allow: 'POST' } })
      }
    } else if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { ...SECURITY_HEADERS, allow: 'GET, HEAD' } })
    }

    // Never accept launch-token redirects on API endpoints; require an admitted owner request.
    if (url.searchParams.has('token')) {
      return new Response('unauthorized', { status: 401, headers: SECURITY_HEADERS })
    }
    if (peer !== undefined) {
      if (peer.principal?.kind !== 'owner') {
        return new Response('forbidden', { status: 403, headers: SECURITY_HEADERS })
      }
    } else {
      const refusal = authorizeRequest(request, peer)
      if (refusal !== undefined) return refusal
    }

    if (isConsentRoute) {
      return await handleConsent(request)
    }

    if (rawPathname === UI_PLUGINS_MANIFEST_PATH) {
      const snapshot = await getSnapshot({ refresh: true })
      const body = JSON.stringify({
        uiPluginsDir: snapshot.uiPluginsDir,
        plugins: snapshot.plugins,
      })
      const headers = {
        ...SECURITY_HEADERS,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      }
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
      return new Response(body, { status: 200, headers })
    }

    if (!rawPathname.startsWith(UI_PLUGINS_FILES_PREFIX)) {
      return new Response(null, { status: 404, headers: SECURITY_HEADERS })
    }

    const rawRest = rawPathname.slice(UI_PLUGINS_FILES_PREFIX.length)
    const slash = rawRest.indexOf('/')
    if (slash <= 0) {
      return new Response(null, { status: 404, headers: SECURITY_HEADERS })
    }
    let pluginId
    try {
      pluginId = decodeURIComponent(rawRest.slice(0, slash))
    } catch {
      return new Response(null, { status: 400, headers: SECURITY_HEADERS })
    }
    if (!pluginId || pluginId.includes('\0') || pluginId.includes('\\')) {
      return new Response(null, { status: 403, headers: SECURITY_HEADERS })
    }
    const parsedRel = parseEncodedPluginRelPath(rawRest.slice(slash + 1))
    if (!parsedRel.ok) {
      return new Response(null, { status: parsedRel.status, headers: SECURITY_HEADERS })
    }
    const { relPath } = parsedRel
    const mime = ALLOWED_PLUGIN_MIME[extname(relPath).toLowerCase()]
    if (!mime) {
      return new Response(null, { status: 403, headers: SECURITY_HEADERS })
    }

    const snapshot = await getSnapshot({ refresh: false })
    const rootEntry = snapshot.roots.get(pluginId)
    const rootDir = typeof rootEntry === 'string'
      ? rootEntry
      : (rootEntry?.rootDir ?? (typeof resolveSeedDir === 'function' ? resolveSeedDir(pluginId) : null))
    if (!rootDir) {
      return new Response(null, { status: 404, headers: SECURITY_HEADERS })
    }

    if (typeof rootEntry === 'object' && rootEntry?.gated === true && typeof rootEntry.expectedHash === 'string') {
      // Best-effort pre-serve re-verification (detects drift or newly written kill-list revocations
      // between manifest fetch and file serve; does not eliminate concurrent-disk-mutation TOCTOU).
      let liveHash = null
      try {
        const live = await hashUiPluginTree(rootDir)
        liveHash = live.hash
        if (liveHash !== rootEntry.expectedHash) {
          return new Response(JSON.stringify({
            error: 'Local UI plugin files changed since last approval.',
            code: 'consent-required',
          }), {
            status: 403,
            headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        }
      } catch (error) {
        return new Response(JSON.stringify({
          error: error?.message ?? 'Local UI plugin verification failed.',
          code: error?.code ?? 'verification-failed',
        }), {
          status: 403,
          headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      }
      if (rootEntry.botHome && Array.isArray(rootEntry.killIds)) {
        const liveKills = await loadUiPluginKillList(rootEntry.botHome)
        const killed = matchUiPluginKillList(liveKills, {
          ids: rootEntry.killIds,
          version: rootEntry.version ?? null,
          contentHash: liveHash,
        })
        if (killed) {
          return new Response(JSON.stringify({
            error: killErrorMessage(killed),
            code: 'killed',
          }), {
            status: 403,
            headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        }
      }
    } else if (typeof rootEntry === 'object' && rootEntry?.botHome && Array.isArray(rootEntry.killIds)) {
      const liveKills = await loadUiPluginKillList(rootEntry.botHome)
      const killed = matchUiPluginKillList(liveKills, {
        ids: rootEntry.killIds,
        version: rootEntry.version ?? null,
      })
      if (killed) {
        return new Response(JSON.stringify({
          error: killErrorMessage(killed),
          code: 'killed',
        }), {
          status: 403,
          headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      }
    }

    try {
      const root = resolve(rootDir)
      const target = resolve(root, relPath)
      if (!target.startsWith(withSep(root))) {
        return new Response(null, { status: 403, headers: SECURITY_HEADERS })
      }
      const realRoot = await realpath(root)
      const realTarget = await realpath(target)
      if (!realTarget.startsWith(withSep(realRoot))) {
        return new Response(null, { status: 403, headers: SECURITY_HEADERS })
      }
      const body = await readFile(realTarget)
      const headers = {
        ...SECURITY_HEADERS,
        'content-type': mime,
        'cache-control': 'no-store',
      }
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
      return new Response(bytesBody(body), { status: 200, headers })
    } catch (error) {
      if (STATIC_MISS_CODES.has(error?.code)) {
        return new Response(null, { status: 404, headers: SECURITY_HEADERS })
      }
      throw error
    }
  }
}

export function normalizePluginDisplayName(moduleName, fallbackId) {
  const raw = String(moduleName ?? '').trim()
  if (!raw) return String(fallbackId ?? '')
  if (raw.startsWith('file://') || isAbsolute(raw) || raw.startsWith('.')) {
    const clean = raw.replace(/^file:\/\//i, '').replace(/\/+$/, '')
    const base = basename(clean)
    if (base === 'index.js' || base === 'index.mjs' || base === 'index.cjs') {
      const parent = basename(dirname(clean))
      if (parent && parent !== '.' && parent !== '/') return parent
    }
    return base || String(fallbackId ?? raw)
  }
  return raw
}
