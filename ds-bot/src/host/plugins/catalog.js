// Plugin registry catalog fetching, schema validation, offline caching,
// and MCP argument/security validation for DS Bot's plugin system.
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { checkServerIdentity, connect as tlsConnect } from 'node:tls'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, posix, win32 } from 'node:path'
import { isBlockedEngineBundle } from '../../shared/engine-bundles.js'
import { replaceFile } from '../files.js'
import { buildProxyConnectConfig, isPrivateIp, resolveExplicitHttpProxyUrl } from '../net-safety.js'
import { readBoundedText } from '../../shared/http-bounded-text.js'
import { childPathEntry, transportPathEnv, userPathDirs } from './user-path.js'
import { BUNDLED_PLUGIN_CATALOG, defaultRegistryUrl } from './registry-url.js'
import { PLUGIN_CATEGORIES } from './sdk.js'
import { normalizeExecutionWithImplied } from './tiers.js'
import { validateKillListDocument } from './kill-list.js'

const CATALOG_CACHE_TTL_MS = 60 * 60 * 1000
export const CATALOG_RETRY_TTL_MS = 20 * 1000
const FETCH_TIMEOUT_MS = 10_000
const PROXY_LOCAL_DNS_TIMEOUT_MS = 1_000
const PROXY_DNS_FALLBACK_CODES = new Set(['ENOTFOUND', 'EAI_NONAME', 'ENODATA', 'ETIMEDOUT', 'EAI_AGAIN', 'EAI_FAIL'])
const MAX_REGISTRY_BYTES = 8 * 1024 * 1024
const MAX_REGISTRY_MB_LABEL = `${Math.round(MAX_REGISTRY_BYTES / (1024 * 1024))} MB`
const MAX_REDIRECTS = 3
const MAX_ENTRIES_PER_SOURCE = 5000
const SECRET_REF_GLOBAL = /\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g
const SAFE_AUTH_PREFIX_RE = /^(?:(?:Bearer|Basic|Token|ApiKey|Api-Key)\s+)?$/i
const SENSITIVE_KEY_RE = /(?:^|[_-])(auth|authorization|cookie|token|secret|password|passwd|pass|api[_-]?key|access[_-]?key|private[_-]?key|credential|session)(?:$|[_-])/i
const ENTRY_ID_RE = /^[a-z0-9][a-z0-9:._/@-]{1,120}$/i
const SLOT_RE = /^[a-z][a-z0-9-]{0,31}$/
const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const EXACT_SEMVER_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/
const GIT_SHA40_RE = /^[0-9a-f]{40}$/i
const SUBPATH_SEG_RE = /^[A-Za-z0-9._-]+$/
const RESERVED_HOST_TOOL_NAMES = new Set([
  'bash',
  'read',
  'read_file',
  'read_image',
  'write',
  'write_file',
  'edit',
  'edit_file',
  'apply_patch',
  'grep',
  'glob',
  'working_directory',
  'web_search',
  'web_fetch',
  'skill',
  'run_code',
  'plugin_manager',
  'dsh_plugins',
  'dsh_docs',
  'present',
  'schedule_create',
  'schedule_edit',
  'schedule_delete',
  'schedule_list',
  'schedule_view',
])
const FORMAT1_EXCLUDED_PACKAGES = new Set([
  'ds-bot',
  '@deepseek-ai/ds-bot',
  '@deepseek-ai/dsh-cua-bundle',
  '@deepseek-ai/dsh-computer-use',
  '@deepseek-ai/dsh-experimental-cua-macos',
  '@deepseek-ai/dsh-cua',
  '@deepseek-ai/dsh-cua-macos',
  '@deepseek-ai/dsh-cua-windows',
  '@deepseek-ai/dsh-desktop-host',
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
])
const FORMAT1_CATEGORY_MAP = Object.freeze(Object.assign(Object.create(null), {
  browser: 'browser',
  workflow: 'productivity',
  productivity: 'productivity',
  automation: 'productivity',
  sessions: 'productivity',
  interface: 'productivity',
  appearance: 'productivity',
  dev: 'dev',
  development: 'dev',
  code: 'dev',
  memory: 'data',
  data: 'data',
  knowledge: 'data',
  usage: 'data',
  tools: 'tools',
  skills: 'tools',
  integrations: 'tools',
  providers: 'tools',
  models: 'tools',
  search: 'tools',
  im: 'tools',
}))

function isPrivateIpAddress(address, { allowBenchmark = false } = {}) {
  return isPrivateIp(address, { allowBenchmarkIp: allowBenchmark })
}

/**
 * Validate an external plugin registry URL (HTTPS only, no credentials, no local/private hosts).
 */
export function validateRegistryUrl(rawUrl, { allowHttp = false } = {}) {
  const text = String(rawUrl ?? '').trim()
  if (!text) throw new Error('Enter a registry URL.')
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('Enter a valid URL.')
  }
  const allowedProtocols = allowHttp ? ['https:', 'http:'] : ['https:']
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error('Plugin registry URLs must use HTTPS.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Plugin registry URLs must not contain embedded credentials.')
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/u, '')
  const bare = host.replace(/^\[|\]$/g, '')
  if (!allowHttp) {
    if (!bare || bare.includes('%') || bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local') || bare.endsWith('.internal')) {
      throw new Error('Plugin registry URLs cannot target local or private hosts.')
    }
    const ipVersion = isIP(bare)
    if (ipVersion === 4 && isPrivateIpAddress(bare)) {
      throw new Error('Plugin registry URLs cannot target private IP addresses.')
    }
    if (ipVersion === 6 && isPrivateIpAddress(bare)) {
      throw new Error('Plugin registry URLs cannot target private IPv6 addresses.')
    }
    if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i.test(bare)) {
      throw new Error('Plugin registry URLs cannot use raw numeric host addresses.')
    }
  }
  return parsed.toString()
}

async function assertPublicDns(urlText, { dnsLookup = lookup } = {}) {
  const host = new URL(urlText).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/u, '')
  if (isIP(host)) {
    if (isPrivateIpAddress(host)) throw new Error('Plugin registry URLs cannot target private IP addresses.')
    return
  }
  const records = await dnsLookup(host, { all: true })
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Could not resolve registry host "${host}".`)
  }
  for (const record of records) {
    if (isPrivateIpAddress(record.address)) {
      throw new Error(`Registry host "${host}" resolved to a private IP address.`)
    }
  }
}

/**
 * Split a shell-like argument string into an argv array.
 * - Preserves quoted empty strings (`""` / `''` → `""`)
 * - Preserves Windows paths and UNC paths (`\\server\share\file`) without stripping backslashes
 */
export function splitArgs(input) {
  if (Array.isArray(input)) return input.map(v => String(v))
  const text = String(input ?? '')
  const args = []
  let current = ''
  let hasToken = false
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '\\' && i + 1 < text.length && text[i + 1] === '"') {
        current += '"'
        i += 1
      } else current += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === "'")) {
      current += text[i + 1]
      hasToken = true
      i += 1
      continue
    }
    current += ch
    hasToken = true
  }
  if (quote !== null) throw new Error('Unclosed quote in arguments.')
  if (hasToken) args.push(current)
  return args
}

// Allow empty values or `$DSH_SECRET_<NAME>` references (including `Bearer $DSH_SECRET_TOKEN`),
// while rejecting any plaintext secret material in sensitive headers/env/query values.
function isSafeSecretValue(value) {
  const text = String(value ?? '').trim()
  if (text === '') return true
  if (!SECRET_REF_GLOBAL.test(text)) {
    SECRET_REF_GLOBAL.lastIndex = 0
    return false
  }
  SECRET_REF_GLOBAL.lastIndex = 0
  const stripped = text.replace(SECRET_REF_GLOBAL, '').trim()
  return stripped === '' || SAFE_AUTH_PREFIX_RE.test(`${stripped} `)
}

function cleanStringList(list, max = 32) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map(v => String(v ?? '').trim()).filter(Boolean))].slice(0, max)
}

function cleanLocales(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const [lang, entry] of Object.entries(raw)) {
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(lang)) continue
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const loc = {}
    if (typeof entry.name === 'string' && entry.name.trim()) loc.name = entry.name.trim().slice(0, 120)
    if (typeof entry.description === 'string' && entry.description.trim()) loc.description = entry.description.trim().slice(0, 600)
    if (Object.keys(loc).length > 0) out[lang.toLowerCase()] = loc
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function cleanSafeHttpUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return undefined
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    if (parsed.username || parsed.password) return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

export function validateMcpConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('MCP configuration must be an object.')
  }
  const transport = raw.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  if (transport === 'stdio') {
    const packageSpec = typeof raw.packageSpec === 'string' ? raw.packageSpec.trim() : ''
    const command = typeof raw.command === 'string' ? raw.command.trim() : ''
    if (!packageSpec && !command) throw new Error('Enter a command or npm package for the stdio MCP plugin.')
    if (command.includes('\0') || /[\r\n]/.test(command) || packageSpec.includes('\0') || /[\r\n]/.test(packageSpec)) {
      throw new Error('Command must not contain control characters.')
    }
    const args = Array.isArray(raw.args)
      ? raw.args.map(v => String(v))
      : typeof raw.args === 'string' ? splitArgs(raw.args) : []
    const env = {}
    if (raw.env !== undefined) {
      if (raw.env === null || typeof raw.env !== 'object' || Array.isArray(raw.env)) {
        throw new Error('Environment variables must be key/value text pairs.')
      }
      for (const [k, v] of Object.entries(raw.env)) {
        const key = String(k).trim()
        if (!key) continue
        const val = String(v ?? '')
        if (SENSITIVE_KEY_RE.test(key) && !isSafeSecretValue(val)) {
          throw new Error(`Environment variable "${key}" looks sensitive; store it in Secrets and reference it as $DSH_SECRET_<NAME>.`)
        }
        env[key] = val
      }
    }
    return {
      transport: 'stdio',
      ...(packageSpec ? { packageSpec } : {}),
      ...(command ? { command } : {}),
      args,
      env,
    }
  }
  const urlText = String(raw.url ?? '').trim()
  let parsed
  try {
    parsed = new URL(urlText)
  } catch {
    throw new Error('Enter a valid HTTP or HTTPS URL for the MCP server.')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('MCP server URL must use HTTP or HTTPS.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('MCP server URL must not contain embedded credentials.')
  }
  for (const [param, value] of parsed.searchParams.entries()) {
    if (SENSITIVE_KEY_RE.test(param) && !isSafeSecretValue(value)) {
      throw new Error(`Query parameter "${param}" looks sensitive; pass credentials via a $DSH_SECRET_<NAME> header instead.`)
    }
  }
  const headers = {}
  if (raw.headers !== undefined) {
    if (raw.headers === null || typeof raw.headers !== 'object' || Array.isArray(raw.headers)) {
      throw new Error('Headers must be key/value text pairs.')
    }
    for (const [k, v] of Object.entries(raw.headers)) {
      const key = String(k).trim()
      if (!key) continue
      const val = String(v ?? '')
      if (SENSITIVE_KEY_RE.test(key) && !isSafeSecretValue(val)) {
        throw new Error(`Header "${key}" looks sensitive; store it in Secrets and reference it as $DSH_SECRET_<NAME>.`)
      }
      headers[key] = val
    }
  }
  return {
    transport: 'streamable-http',
    url: parsed.toString(),
    headers,
  }
}

export function sanitizeMcpConfig(mcp) {
  if (!mcp || typeof mcp !== 'object') return undefined
  if (mcp.transport === 'streamable-http') {
    let safeUrl = mcp.url
    try {
      const parsed = new URL(String(mcp.url ?? ''))
      parsed.username = ''
      parsed.password = ''
      for (const key of parsed.searchParams.keys()) {
        if (SENSITIVE_KEY_RE.test(key)) parsed.searchParams.set(key, '***')
      }
      safeUrl = parsed.toString()
    } catch { /* keep as-is */ }
    const headerKeys = Object.keys(mcp.headers ?? {})
    return {
      transport: 'streamable-http',
      url: safeUrl,
      headerKeys,
    }
  }
  const envKeys = Object.keys(mcp.env ?? {})
  return {
    transport: 'stdio',
    ...(mcp.packageSpec ? { packageSpec: mcp.packageSpec } : {}),
    ...(mcp.command ? { command: mcp.command } : {}),
    args: Array.isArray(mcp.args) ? [...mcp.args] : [],
    envKeys,
  }
}

export function expandSecretValue(text, secretValueOf) {
  if (typeof text !== 'string' || !text.includes('$DSH_SECRET_')) return text
  return text.replace(SECRET_REF_GLOBAL, (_match, name) => {
    const resolved = secretValueOf?.(name)
    if (typeof resolved !== 'string') {
      throw new Error(`Missing secret "${name}" referenced as $DSH_SECRET_${name}. Add it in Settings → Tools → Secrets.`)
    }
    return resolved
  })
}

const EXECUTABLE_NEGATIVE_TTL_MS = 30_000
const EXECUTABLE_NEGATIVE_CACHE_MAX = 200
const negativeExecutableCache = new Map()
let cachedRunnerKey = null
let cachedRunner = null

function envLookup(env, name) {
  if (!env || typeof env !== 'object') return undefined
  if (Object.hasOwn(env, name)) return env[name]
  const target = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target) return env[key]
  }
  return undefined
}

function isExecutableFile(filePath, platform) {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile()) return false
    if (platform === 'win32') return true
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function hasExecutable(bin, { env = process.env, platform = process.platform, now = Date.now, isFile } = {}) {
  if (!bin || typeof bin !== 'string') return false
  const isWin = platform === 'win32'
  const pathApi = isWin ? win32 : posix
  const pathEnv = String(isWin ? (envLookup(env, 'PATH') ?? '') : (env?.PATH ?? ''))
  const pathExtRaw = isWin ? String(envLookup(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD') : ''
  const useCache = isFile === undefined
  const cacheKey = `${platform}\0${pathEnv}\0${pathExtRaw}\0${bin}`
  if (useCache) {
    const negativeUntil = negativeExecutableCache.get(cacheKey)
    if (negativeUntil !== undefined) {
      if (now() < negativeUntil) return false
      negativeExecutableCache.delete(cacheKey)
    }
  }

  const checkFile = isFile ?? (filePath => isExecutableFile(filePath, platform))
  const pathExts = isWin
    ? pathExtRaw.split(';').map(e => e.trim()).filter(Boolean)
    : []
  const effectiveExts = isWin && pathExts.length === 0 ? ['.COM', '.EXE', '.BAT', '.CMD'] : pathExts
  const binExt = isWin ? win32.extname(bin).toLowerCase() : ''
  const hasKnownWinExt = isWin && binExt !== '' && effectiveExts.some(ext => ext.toLowerCase() === binExt)
  const exts = isWin ? (hasKnownWinExt ? [''] : effectiveExts) : ['']

  if (pathApi.isAbsolute(bin) || bin.includes('/') || (isWin && bin.includes('\\'))) {
    for (const ext of exts) {
      if (checkFile(`${bin}${ext}`)) return true
    }
  } else {
    const sep = isWin ? ';' : ':'
    for (const rawDir of pathEnv.split(sep)) {
      const dir = isWin ? rawDir.replace(/^"|"$/g, '') : rawDir
      if (!dir) continue
      for (const ext of exts) {
        if (checkFile(pathApi.join(dir, `${bin}${ext}`))) return true
      }
    }
  }

  if (useCache) {
    negativeExecutableCache.delete(cacheKey)
    negativeExecutableCache.set(cacheKey, now() + EXECUTABLE_NEGATIVE_TTL_MS)
    while (negativeExecutableCache.size > EXECUTABLE_NEGATIVE_CACHE_MAX) {
      negativeExecutableCache.delete(negativeExecutableCache.keys().next().value)
    }
  }
  return false
}

export function parsePackageManagerEnv(raw) {
  if (!raw || typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const command = typeof parsed.command === 'string' ? parsed.command.trim() : ''
    if (!command) return null
    const args = Array.isArray(parsed.args) ? parsed.args.map(v => String(v)) : []
    const env = {}
    if (parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)) {
      for (const [k, v] of Object.entries(parsed.env)) {
        if (typeof v === 'string') env[k] = v
      }
    }
    return { command, args, env }
  } catch {
    return null
  }
}

/**
 * Resolve how to launch an npm-packaged MCP preset (e.g. `@playwright/mcp@latest`),
 * preferring `npx`, then desktop-bundled pnpm (`DS_BOT_PACKAGE_MANAGER`), then `DS_BOT_PNPM` / `pnpm` on PATH.
 *
 * Issue #2406: a macOS Dock launch hands the host a sparse launchd PATH, so probing
 * and the returned child env both run against the user's reconstructed PATH
 * (login-shell entries, the running Node's bin dir, Homebrew/version-manager folders —
 * see `./user-path.js`). Every runner shape, including an explicit custom `command`,
 * carries that augmented PATH in its `env`: the npm packages npx/pnpm download are
 * `#!/usr/bin/env node` shims, and `env` resolves `node` in the CHILD's PATH — without
 * it the wrapper dies with `exec: node: not found`. An explicit PATH in the package
 * manager's own env still wins over the computed one; the plugin manifest's declared
 * env wins over everything downstream in `sanitizePluginEnv`.
 */
export function resolveMcpPresetCommand(mcp, {
  probe = hasExecutable,
  pnpmPath = process.env.DS_BOT_PNPM,
  packageManager = parsePackageManagerEnv(process.env.DS_BOT_PACKAGE_MANAGER),
  env = process.env,
  platform = process.platform,
  extraPathDirs = userPathDirs({ env, platform }),
} = {}) {
  const childPath = childPathEntry(env, { extraDirs: extraPathDirs, platform })
  const childEnv = { [childPath.key]: childPath.value }
  // Child-env layering: the computed PATH first, the runner's own env over it (an
  // explicit runner PATH wins on identical spelling; the sanitizePluginEnv allowlist
  // downstream keeps PATH either way).
  // Windows treats env names case-insensitively, so the runner's own PATH first
  // wins as one logical value here; `transportPathEnv` then writes that winning
  // value under the spellings needed to survive DSH's parent-env merge.
  const isPathKey = key => (platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH')
  const withChildEnv = (result) => {
    const merged = { ...childEnv }
    for (const [key, value] of Object.entries(result.env ?? {})) {
      if (isPathKey(key)) {
        for (const existing of Object.keys(merged)) {
          if (isPathKey(existing)) delete merged[existing]
        }
      }
      merged[key] = value
    }
    return { ...result, env: transportPathEnv(merged, { platform, parentEnv: env }) }
  }
  const probeEnv = { ...env }
  for (const key of Object.keys(probeEnv)) {
    if (isPathKey(key) && key !== childPath.key) delete probeEnv[key]
  }
  probeEnv[childPath.key] = childPath.value
  const probeWithPath = (bin) => probe(bin, { env: probeEnv, platform })
  if (mcp.command) return withChildEnv({ command: mcp.command, args: [...(mcp.args ?? [])] })
  const pkg = mcp.packageSpec
  if (!pkg) throw new Error('MCP plugin has neither command nor packageSpec.')
  const extra = [...(mcp.args ?? [])]
  // The cache key must include the effective child PATH: a runner choice made against
  // one PATH is invalid the moment another PATH would resolve differently.
  const cacheKey = `${platform}|${childPath.value}|${pnpmPath ?? ''}|${packageManager ? JSON.stringify(packageManager) : ''}`
  if (probe === hasExecutable && cachedRunner !== null && cachedRunnerKey === cacheKey) {
    return withChildEnv(cachedRunner(pkg, extra))
  }
  const npxBin = platform === 'win32' ? 'npx.cmd' : 'npx'
  const pnpmBin = platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const npxRunner = () => (probeWithPath(npxBin)
    ? (spec, args) => ({ command: npxBin, args: ['-y', spec, ...args] })
    : null)
  const packageManagerRunner = () => {
    if (!packageManager?.command || !probeWithPath(packageManager.command)) return null
    const pmArgs = [...(packageManager.args ?? [])]
    const pmEnv = { ...packageManager.env }
    const hasPmEnv = Object.keys(pmEnv).length > 0
    return (spec, args) => ({
      command: packageManager.command,
      args: [...pmArgs, 'dlx', spec, ...args],
      ...(hasPmEnv ? { env: { ...pmEnv } } : {}),
    })
  }
  const configuredPnpmRunner = () => (pnpmPath && probeWithPath(pnpmPath)
    ? (spec, args) => ({ command: pnpmPath, args: ['dlx', spec, ...args] })
    : null)
  const pathPnpmRunner = (bin = pnpmBin) => (probeWithPath(bin)
    ? (spec, args) => ({ command: bin, args: ['dlx', spec, ...args] })
    : null)
  // Windows batch wrappers are not directly executable for the MCP client's
  // `shell: false` spawn. A bundled executable runner therefore outranks an
  // npx.cmd merely discovered on the augmented PATH; the batch wrappers remain
  // explicit fallbacks when no directly executable runner exists.
  const runner = platform === 'win32'
    ? (packageManagerRunner() ?? configuredPnpmRunner() ?? pathPnpmRunner('pnpm.exe') ?? npxRunner() ?? pathPnpmRunner())
    : (npxRunner() ?? packageManagerRunner() ?? configuredPnpmRunner() ?? pathPnpmRunner())
  if (runner === null) {
    throw new Error('Neither npx nor pnpm is available on PATH to run this MCP plugin.')
  }
  if (probe === hasExecutable) {
    cachedRunnerKey = cacheKey
    cachedRunner = runner
  }
  return withChildEnv(runner(pkg, extra))
}

/**
 * Analyze an npm package spec for pinning. Exact semver (`name@1.2.3`, including
 * scoped names) is pinned: the version is executable truth and can feed the consent
 * fingerprint and kill-list version matching. Dist-tags (`@latest`, `@beta`), ranges
 * (`@^1`, `@~1.2`), bare names, and wildcard/tag forms are floating: what runs is
 * whatever the registry serves at spawn time, which no local consent can pre-bind.
 *
 * @returns {{ pinned: string | null, floating: boolean }}
 */
export function analyzePackageSpecPin(spec) {
  const text = String(spec ?? '').trim()
  if (!text) return { pinned: null, floating: false }
  const at = text.startsWith('@') ? text.indexOf('@', 1) : text.indexOf('@')
  if (at === -1) {
    // A bare package name resolves through the default dist-tag: floating.
    return { pinned: null, floating: true }
  }
  const range = text.slice(at + 1).trim()
  // Exact pinned semver: one release version, optionally with prerelease/build.
  // npm accepts a `v` prefix on exact versions (`pkg@v1.2.3`); it normalizes away
  // for semver comparisons and kill-list version matching.
  const exact = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(range)
  if (exact) {
    return { pinned: exact[1], floating: false }
  }
  return { pinned: null, floating: true }
}

function localizedFieldFrom(value, fallback = '') {
  if (typeof value === 'string') return value.trim() || fallback
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const pick = value.en ?? value['en-US'] ?? Object.values(value).find(v => typeof v === 'string' && v.trim())
    if (typeof pick === 'string' && pick.trim()) return pick.trim()
  }
  return fallback
}

function localesFromDshFields(title, description) {
  const out = {}
  const collect = (field, raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    for (const [lang, text] of Object.entries(raw)) {
      if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(lang)) continue
      if (typeof text !== 'string' || !text.trim()) continue
      const key = lang.toLowerCase()
      out[key] ??= {}
      out[key][field] = text.trim().slice(0, field === 'name' ? 120 : 600)
    }
  }
  collect('name', title)
  collect('description', description)
  return Object.keys(out).length > 0 ? out : undefined
}

function cleanSafeSubpath(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed || trimmed.includes('\\')) return null
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return null
  }
  const segs = trimmed.split('/')
  if (segs.some(seg => !seg || seg === '.' || seg === '..' || !SUBPATH_SEG_RE.test(seg))) return null
  return segs.join('/')
}

const GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]+$/
const SEMVER_PARTS_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseSemverParts(raw) {
  const m = SEMVER_PARTS_RE.exec(String(raw ?? '').trim())
  if (!m) return null
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  const prerelease = m[4] ? m[4].split('.') : []
  return { major, minor, patch, prerelease }
}

function compareExactSemver(a, b) {
  const pa = parseSemverParts(a)
  const pb = parseSemverParts(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === bi) continue
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) return Number(ai) - Number(bi)
    if (aNum) return -1
    if (bNum) return 1
    return ai < bi ? -1 : 1
  }
  return 0
}

function format1InstallSpec(pkgName, versions) {
  if (!Array.isArray(versions) || versions.length === 0) return null
  const ordered = [...versions]
    .filter(v => v && typeof v === 'object')
    .sort((a, b) => compareExactSemver(b.version, a.version))
  for (const item of ordered) {
    const rawVer = typeof item.version === 'string' ? item.version.trim() : ''
    const exactMatch = EXACT_SEMVER_RE.exec(rawVer)
    const version = exactMatch ? exactMatch[1] : undefined
    const src = item.source
    const type = typeof src?.type === 'string' ? src.type.trim().toLowerCase() : 'npm'
    if (type === 'npm') {
      if (!exactMatch) continue
      let registry
      if (src?.registry !== undefined && String(src.registry).trim() !== '') {
        try {
          registry = validateRegistryUrl(String(src.registry).trim())
        } catch {
          continue
        }
      }
      return {
        spec: `${pkgName}@${exactMatch[1]}`,
        version,
        ...(registry ? { registry } : {}),
      }
    }
    if (type === 'git') {
      let urlText
      try {
        urlText = validateRegistryUrl(src?.url)
      } catch {
        continue
      }
      const commit = typeof src?.commit === 'string' ? src.commit.trim() : ''
      if (!GIT_SHA40_RE.test(commit)) continue
      // Canonical DSH format-1 field is `source.path`; tolerate legacy `source.directory`.
      const rawDir = src?.path !== undefined ? src.path : src?.directory
      const hasDir = rawDir != null && String(rawDir).trim() !== ''
      const subpath = hasDir ? cleanSafeSubpath(String(rawDir)) : null
      if (hasDir && !subpath) continue
      const parsed = new URL(urlText)
      const suffix = subpath ? `&path:${subpath}` : ''
      if (parsed.hostname.toLowerCase() === 'github.com') {
        const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/')
        if (
          parts.length === 2
          && GITHUB_SLUG_RE.test(parts[0]) && parts[0] !== '.' && parts[0] !== '..'
          && GITHUB_SLUG_RE.test(parts[1]) && parts[1] !== '.' && parts[1] !== '..'
        ) {
          return { spec: `github:${parts[0]}/${parts[1]}#${commit}${suffix}`, version }
        }
        continue
      }
      const cleanGitUrl = urlText.split('#')[0].split('?')[0]
      return { spec: `git+${cleanGitUrl}#${commit}${suffix}`, version }
    }
  }
  return null
}

function isTrustedKillListSource(sourceId) {
  return sourceId === 'official' || sourceId === 'bundled'
}

function isAllowedRegistryDshPackageName(name) {
  const pkgName = String(name ?? '').trim()
  if (!pkgName || pkgName.length > 214 || pkgName.includes('..') || !NPM_PACKAGE_NAME_RE.test(pkgName)) return false
  const lower = pkgName.toLowerCase()
  if (FORMAT1_EXCLUDED_PACKAGES.has(lower) || isBlockedEngineBundle(lower, { desktop: false })) return false
  return true
}

function isValidPinnedGitRefAndPath(refAndPath) {
  if (!refAndPath || refAndPath.includes('?') || refAndPath.includes('#')) return false
  const pathMarker = '&path:'
  const pathIdx = refAndPath.indexOf(pathMarker)
  if (pathIdx === -1) {
    return GIT_SHA40_RE.test(refAndPath)
  }
  const commit = refAndPath.slice(0, pathIdx)
  if (!GIT_SHA40_RE.test(commit)) return false
  const rawSubpath = refAndPath.slice(pathIdx + pathMarker.length)
  if (!rawSubpath || rawSubpath.includes('&')) return false
  return cleanSafeSubpath(rawSubpath) !== null
}

// Validate a remote DSH `install.spec` delivered by a schemaVersion: 1 registry document.
// Blocks local paths (`file:`, `link:`, relative/absolute paths), CLI flag injection (`-...`),
// `npm:` alias smuggling, private/non-HTTPS URLs, and unpinned git specs.
function plainNpmSpecPackageName(rawSpec) {
  const spec = String(rawSpec ?? '').trim()
  if (!spec || spec.startsWith('-') || spec.startsWith('.') || spec.startsWith('/')) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return ''
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@')
  return (at === -1 ? spec : spec.slice(0, at)).trim()
}

function isValidRemoteDshSpec(rawSpec) {
  const spec = String(rawSpec ?? '').trim()
  if (!spec || spec.length > 512 || spec.startsWith('-')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f]/.test(spec)) return false
  if (spec.includes('..') || spec.includes('\\')) return false

  if (spec.startsWith('github:')) {
    const rest = spec.slice('github:'.length)
    const hashIdx = rest.indexOf('#')
    if (hashIdx <= 0) return false
    const repoPart = rest.slice(0, hashIdx)
    const refAndPath = rest.slice(hashIdx + 1)
    const parts = repoPart.split('/')
    if (
      parts.length !== 2
      || !GITHUB_SLUG_RE.test(parts[0]) || parts[0] === '.' || parts[0] === '..'
      || !GITHUB_SLUG_RE.test(parts[1]) || parts[1] === '.' || parts[1] === '..'
    ) {
      return false
    }
    return isValidPinnedGitRefAndPath(refAndPath)
  }

  if (spec.startsWith('git+https://')) {
    const rest = spec.slice('git+'.length)
    const hashIdx = rest.indexOf('#')
    if (hashIdx <= 0) return false
    const urlPart = rest.slice(0, hashIdx)
    const refAndPath = rest.slice(hashIdx + 1)
    if (urlPart.includes('?')) return false
    try {
      validateRegistryUrl(urlPart)
    } catch {
      return false
    }
    return isValidPinnedGitRefAndPath(refAndPath)
  }

  // Reject any other protocol scheme (file:, link:, workspace:, portal:, npm:, http:, https:, ssh:, git:, etc.)
  // and local/Windows path forms.
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec) || spec.startsWith('.') || spec.startsWith('/')) {
    return false
  }

  // Plain npm package spec: `<pkg>` or `<pkg>@<version-or-tag>`.
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@')
  const pkgPart = (at === -1 ? spec : spec.slice(0, at)).trim()
  if (!isAllowedRegistryDshPackageName(pkgPart)) return false
  if (at === -1) return true
  const versionPart = spec.slice(at + 1).trim()
  if (!versionPart || versionPart.startsWith('-') || /[:\\/?#\s]/.test(versionPart)) return false
  return true
}

function cleanRegistryToolPrefixes(value, max, { trusted = false } = {}) {
  const cleaned = cleanStringList(value, max)
  return cleaned.filter((prefix) => {
    // Broad prefixes of `mcp__` (e.g. "m", "mc", "mcp", "mcp_", "mcp__") would mask every MCP server.
    if ('mcp__'.startsWith(prefix)) return false
    if (trusted) return true
    // Reject overly short prefixes (< 3 chars) and prefixes matching built-in DSH host tools
    // (e.g. "w", "web", "write", "read", "bash") from third-party/community registries.
    if (prefix.length < 3) return false
    for (const builtin of RESERVED_HOST_TOOL_NAMES) {
      if (builtin.startsWith(prefix)) return false
    }
    return true
  })
}

function parseDshFormat1Registry(doc, { sourceId = 'custom', sourceName = 'Community', sourceUrl = null } = {}) {
  const plugins = []
  const seen = new Set()
  for (const raw of doc.plugins.slice(0, MAX_ENTRIES_PER_SOURCE)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const pkgName = String(raw.name ?? '').trim()
    if (!pkgName || pkgName.length > 214 || pkgName.includes('..') || !NPM_PACKAGE_NAME_RE.test(pkgName)) continue
    if (FORMAT1_EXCLUDED_PACKAGES.has(pkgName.toLowerCase()) || isBlockedEngineBundle(pkgName.toLowerCase(), { desktop: false })) continue
    const id = `dsh:${pkgName}`
    if (!ENTRY_ID_RE.test(id) || seen.has(id)) continue
    const resolved = format1InstallSpec(pkgName, raw.versions)
    if (!resolved) continue
    seen.add(id)
    const rawCat = String(raw.metadata?.category ?? '').trim().toLowerCase()
    const mappedCat = FORMAT1_CATEGORY_MAP[rawCat] ?? (PLUGIN_CATEGORIES.includes(rawCat) ? rawCat : 'other')
    const name = localizedFieldFrom(raw.title, pkgName).slice(0, 120)
    const description = localizedFieldFrom(raw.description, '').slice(0, 600)
    const author = typeof raw.author === 'string'
      ? raw.author.trim().slice(0, 80) || undefined
      : (typeof raw.author?.name === 'string' ? raw.author.name.trim().slice(0, 80) || undefined : undefined)
    const repoUrl = typeof raw.repository === 'string'
      ? cleanSafeHttpUrl(raw.repository)
      : cleanSafeHttpUrl(raw.repository?.url)
    plugins.push({
      id,
      name,
      description,
      author,
      version: resolved.version,
      category: mappedCat,
      slot: null,
      kind: 'dsh',
      execution: 'trusted-worker',
      capabilities: ['entry', 'process', 'worker'],
      featured: false,
      verified: false,
      tags: cleanStringList(raw.metadata?.keywords, 12),
      toolPrefixes: cleanRegistryToolPrefixes(raw.toolPrefixes ?? raw.metadata?.toolPrefixes, 16, {
        trusted: isTrustedKillListSource(sourceId),
      }),
      install: {
        packageName: pkgName,
        spec: resolved.spec,
        ...(resolved.registry ? { registry: resolved.registry } : {}),
      },
      replaces: [],
      homepage: cleanSafeHttpUrl(raw.homepage),
      repository: repoUrl,
      locales: localesFromDshFields(raw.title, raw.description),
      sourceId,
      sourceName,
      sourceUrl,
    })
  }
  return {
    schemaVersion: 1,
    updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
    plugins,
    killList: null,
  }
}

/**
 * Parse and validate a DS Bot plugin registry document (schemaVersion: 1)
 * or a DSH standard plugin index document (format: 1).
 */
export function parsePluginRegistry(doc, { sourceId = 'official', sourceName = 'Official', sourceUrl = null, allowKillList = isTrustedKillListSource(sourceId) } = {}) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('Registry document must be a JSON object.')
  }
  if (doc.schemaVersion == null && doc.format === 1) {
    if (!Array.isArray(doc.plugins)) {
      throw new Error('Registry document must contain a "plugins" array.')
    }
    return parseDshFormat1Registry(doc, { sourceId, sourceName, sourceUrl })
  }
  if (doc.schemaVersion !== 1) {
    throw new Error(`Unsupported plugin registry schemaVersion: ${doc.schemaVersion}.`)
  }
  if (!Array.isArray(doc.plugins)) {
    throw new Error('Registry document must contain a "plugins" array.')
  }
  const plugins = []
  const seen = new Set()
  for (const raw of doc.plugins.slice(0, MAX_ENTRIES_PER_SOURCE)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const id = String(raw.id ?? '').trim()
    const name = String(raw.name ?? '').trim()
    const kind = raw.kind
    if (!ENTRY_ID_RE.test(id) || !name || !['dsh', 'mcp'].includes(kind)) continue
    if (seen.has(id)) continue
    const slot = raw.slot == null || raw.slot === '' ? null : String(raw.slot).trim().toLowerCase()
    if (slot !== null && !SLOT_RE.test(slot)) continue
    const rawCat = String(raw.category ?? (slot === 'browser' ? 'browser' : 'tools')).trim().toLowerCase()
    const category = PLUGIN_CATEGORIES.includes(rawCat) ? rawCat : 'other'
    const install = {}
    if (kind === 'dsh') {
      const spec = String(raw.install?.spec ?? raw.install?.packageName ?? '').trim()
      const explicitPkg = String(raw.install?.packageName ?? '').trim()
      const packageName = explicitPkg || plainNpmSpecPackageName(spec)
      if (!spec || !packageName) continue
      if (!isAllowedRegistryDshPackageName(packageName) || !isValidRemoteDshSpec(spec)) continue
      install.spec = spec
      install.packageName = packageName
      if (raw.install?.registry !== undefined && String(raw.install.registry).trim() !== '') {
        try {
          install.registry = validateRegistryUrl(String(raw.install.registry).trim())
        } catch {
          continue
        }
      }
      const aliases = cleanStringList(raw.install?.aliases, 10)
      if (aliases.some(alias => !isAllowedRegistryDshPackageName(alias))) continue
      if (aliases.length > 0) install.aliases = aliases
    } else {
      let mcp
      try {
        mcp = validateMcpConfig(raw.install?.mcp ?? raw.mcp)
      } catch {
        continue
      }
      install.mcp = mcp
    }
    seen.add(id)
    // Execution tier normalization is fail-closed: entries declaring an invalid tier
    // or an impossible tier/capability combination are dropped like any other malformed
    // entry, so a registry cannot smuggle executable powers past the boundary. DSH
    // bundles and stdio MCP servers always execute trusted host/subprocess code, which
    // no confined tier may claim; streamable HTTP entries declare no implied execution.
    const impliedExecution = kind === 'dsh' || install.mcp?.transport !== 'streamable-http'
      ? ['entry', 'process', 'worker']
      : []
    const normalizedExecution = normalizeExecutionWithImplied({ execution: raw.execution, capabilities: raw.capabilities }, impliedExecution)
    if (!normalizedExecution) continue
    plugins.push({
      id,
      name: name.slice(0, 120),
      description: String(raw.description ?? '').trim().slice(0, 600),
      author: String(raw.author ?? '').trim().slice(0, 80) || undefined,
      version: raw.version ? String(raw.version).trim().slice(0, 40) : undefined,
      category,
      slot,
      kind,
      execution: normalizedExecution.execution,
      capabilities: normalizedExecution.capabilities,
      featured: (sourceId === 'official' || sourceId === 'bundled') && raw.featured === true,
      verified: (sourceId === 'official' || sourceId === 'bundled') && raw.verified === true,
      tags: cleanStringList(raw.tags, 12),
      toolPrefixes: cleanRegistryToolPrefixes(raw.toolPrefixes, 24, {
        trusted: isTrustedKillListSource(sourceId),
      }),
      install,
      replaces: cleanStringList(raw.replaces, 8),
      homepage: cleanSafeHttpUrl(raw.homepage),
      repository: cleanSafeHttpUrl(raw.repository),
      locales: cleanLocales(raw.locales),
      sourceId,
      sourceName,
      sourceUrl,
    })
  }
  // Optional embedded kill list. Only official/bundled registries may carry global
  // kill-list revocations so third-party custom sources cannot DoS official or host plugins.
  let killList = null
  if (doc.killList != null && allowKillList === true) {
    try {
      killList = validateKillListDocument(doc.killList)
    } catch { /* a malformed kill list is inert */ }
  }
  return {
    schemaVersion: 1,
    updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
    plugins,
    killList,
  }
}

export function resolveProxyForUrl(urlText, env = process.env) {
  return resolveExplicitHttpProxyUrl(urlText, env, { allowHttpTarget: true })
}

function collectHttpsResponse(res, maxBytes, finish) {
  const status = res.statusCode ?? 0
  if (status >= 300 && status < 400) {
    const location = typeof res.headers.location === 'string' ? res.headers.location : null
    res.resume()
    finish(null, { status, location, text: '' })
    return
  }
  if (status < 200 || status >= 300) {
    res.resume()
    finish(new Error(`Registry responded with HTTP ${status}.`))
    return
  }
  const lengthHeader = Number(res.headers['content-length'])
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    res.destroy()
    finish(new Error(`Plugin registry response exceeds ${MAX_REGISTRY_MB_LABEL} limit.`))
    return
  }
  const chunks = []
  let total = 0
  res.on('data', (chunk) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += bytes.byteLength
    if (total > maxBytes) {
      res.destroy()
      finish(new Error(`Plugin registry response exceeds ${MAX_REGISTRY_MB_LABEL} limit.`))
      return
    }
    chunks.push(bytes)
  })
  res.on('end', () => {
    finish(null, { status, location: null, text: Buffer.concat(chunks, total).toString('utf8') })
  })
  res.on('error', err => finish(err))
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    void Promise.resolve(promise).catch(() => {})
    return Promise.reject(signal.reason ?? new Error('Aborted'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

// Perform an HTTPS GET through an explicit HTTP(S) CONNECT proxy (such as DS Bot desktop's
// local proxy-bridge or a corporate proxy). Target URL validation (HTTPS-only, public host)
// has already run before this function is called; if local DNS resolves the target to a
// private IP, fail closed before asking the proxy to connect.
async function httpsGetViaProxy(urlText, proxyUrl, { dnsLookup = lookup, signal, maxBytes = MAX_REGISTRY_BYTES, tlsOptions } = {}) {
  const parsed = new URL(urlText)
  const targetPort = Number(parsed.port) || 443
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '')
  const normalizedHost = bareHost.toLowerCase().replace(/\.+$/u, '')
  const isLiteralIp = isIP(normalizedHost) !== 0
  const targetHost = isLiteralIp ? normalizedHost : bareHost
  const authorityHost = targetHost.includes(':') ? `[${targetHost}]` : targetHost
  const targetAuthority = `${authorityHost}:${targetPort}`
  if (!isLiteralIp) {
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
    const localDnsCtrl = new AbortController()
    const localDnsTimer = setTimeout(() => {
      localDnsCtrl.abort(Object.assign(new Error('Local DNS pre-check timed out'), { code: 'ETIMEDOUT' }))
    }, PROXY_LOCAL_DNS_TIMEOUT_MS)
    localDnsTimer.unref?.()
    const precheckSignal = signal ? AbortSignal.any([signal, localDnsCtrl.signal]) : localDnsCtrl.signal
    try {
      const rawRecords = await raceWithSignal(dnsLookup(bareHost, { all: true }), precheckSignal)
      const records = Array.isArray(rawRecords)
        ? rawRecords
        : (rawRecords && typeof rawRecords === 'object' && typeof rawRecords.address === 'string' ? [rawRecords] : [])
      for (const rec of records) {
        // Allow RFC 2544 (198.18.0.0/15) on explicit proxy routes so mixed-mode TUN fake-IP
        // resolvers do not break proxied registry fetches, while still rejecting real private IPs.
        if (isPrivateIpAddress(rec.address, { allowBenchmark: true })) {
          throw new Error(`Registry host "${bareHost}" resolved to a private IP address.`)
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      if (err?.message?.includes('private IP')) throw err
      if (!localDnsCtrl.signal.aborted && !PROXY_DNS_FALLBACK_CODES.has(err?.code)) {
        throw err
      }
      // Fall back to remote proxy DNS on bounded local timeout or explicit not-found/transient codes.
    } finally {
      clearTimeout(localDnsTimer)
    }
  }
  const servername = isLiteralIp ? undefined : normalizedHost
  const { hostname: connectProxyHost, port: proxyPort, proxyAuth, caOption, proxyTlsOptions } = buildProxyConnectConfig(proxyUrl, tlsOptions)
  const connectImpl = proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    let settled = false
    let activeTunnel = null
    let activeTls = null
    let activeAgent = null
    let activeReq = null
    let connectReq = null
    const cleanup = () => {
      try { activeReq?.destroy() } catch { /* ignore */ }
      try { activeAgent?.destroy() } catch { /* ignore */ }
      try { activeTls?.destroy() } catch { /* ignore */ }
      try { activeTunnel?.destroy() } catch { /* ignore */ }
      try { connectReq?.destroy() } catch { /* ignore */ }
    }
    const onAbort = () => finish(signal.reason ?? new Error('Aborted'))
    const finish = (err, value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener?.('abort', onAbort)
      cleanup()
      if (err) reject(err)
      else resolve(value)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })

    try {
      connectReq = connectImpl({
        hostname: connectProxyHost,
        port: proxyPort,
        method: 'CONNECT',
        path: targetAuthority,
        agent: false,
        headers: {
          Host: targetAuthority,
          ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
        },
        signal,
        ...proxyTlsOptions,
      })
    } catch (err) {
      finish(err)
      return
    }

    connectReq.once('response', (proxyRes) => {
      proxyRes.on?.('error', () => {})
      proxyRes.resume()
      finish(new Error(`Proxy refused CONNECT tunnel (HTTP ${proxyRes.statusCode ?? 0}).`))
    })

    connectReq.once('connect', (proxyRes, tunnelSocket, head) => {
      if (settled || signal?.aborted) {
        try { tunnelSocket.on?.('error', () => {}) } catch { /* ignore */ }
        try { tunnelSocket.destroy() } catch { /* ignore */ }
        finish(signal?.reason ?? new Error('Aborted'))
        return
      }
      activeTunnel = tunnelSocket
      tunnelSocket.on('error', err => finish(err))
      tunnelSocket.once('close', () => {
        if (!settled) finish(new Error('Proxy tunnel closed before response.'))
      })
      if (proxyRes.statusCode !== 200) {
        finish(new Error(`Proxy refused CONNECT tunnel (HTTP ${proxyRes.statusCode ?? 0}).`))
        return
      }
      if (head && head.length > 0) tunnelSocket.unshift(head)
      let tlsSocket
      try {
        tlsSocket = tlsConnect({
          socket: tunnelSocket,
          rejectUnauthorized: true,
          ...caOption,
          ...(servername
            ? { servername }
            : { host: targetHost, checkServerIdentity: (_host, cert) => checkServerIdentity(targetHost, cert) }),
        })
      } catch (err) {
        finish(err)
        return
      }
      activeTls = tlsSocket
      tlsSocket.on('error', err => finish(err))
      tlsSocket.once('close', () => {
        if (!settled) finish(new Error('TLS connection over proxy closed before response.'))
      })
      tlsSocket.once('secureConnect', () => {
        if (settled || signal?.aborted) {
          finish(signal?.reason ?? new Error('Aborted'))
          return
        }
        if (!tlsSocket.authorized) {
          finish(tlsSocket.authorizationError instanceof Error
            ? tlsSocket.authorizationError
            : new Error(`TLS verification failed: ${String(tlsSocket.authorizationError ?? 'unauthorized')}`))
          return
        }
        const tunnelAgent = new HttpsAgent({ keepAlive: false })
        tunnelAgent.createConnection = () => tlsSocket
        activeAgent = tunnelAgent
        try {
          activeReq = httpsRequest({
            protocol: 'https:',
            hostname: targetHost,
            port: targetPort,
            path: `${parsed.pathname}${parsed.search}`,
            method: 'GET',
            agent: tunnelAgent,
            headers: {
              Host: parsed.host,
              Accept: 'application/json',
              Connection: 'close',
              'User-Agent': 'DS-Bot-Plugin-Catalog/1',
            },
            signal,
          }, (res) => {
            if ((res.socket ?? activeReq.socket) !== tlsSocket) {
              res.destroy()
              finish(new Error('Refused registry response because proxy tunnel was bypassed.'))
              return
            }
            collectHttpsResponse(res, maxBytes, finish)
          })
        } catch (err) {
          finish(err)
          return
        }
        activeReq.on('error', err => finish(err))
        activeReq.end()
      })
    })

    connectReq.on('error', err => finish(err))
    connectReq.end()
  })
}

// Perform an HTTPS GET whose TCP socket connects strictly to a DNS-validated public IP
// (eliminating the DNS rebinding TOCTOU window between validation and connection).
export function httpsGetPinned(urlText, { dnsLookup = lookup, signal, maxBytes = MAX_REGISTRY_BYTES, tlsOptions, requestImpl = httpsRequest } = {}) {
  const parsed = new URL(urlText)
  const caOption = tlsOptions?.ca !== undefined ? { ca: tlsOptions.ca } : {}
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value)
    }

    const pinnedLookup = (hostname, options, cb) => {
      const bare = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/u, '')
      const ipVer = isIP(bare)
      if (ipVer) {
        if (isPrivateIpAddress(bare)) {
          cb(new Error('Plugin registry URLs cannot target private IP addresses.'))
          return
        }
        if (options?.all) cb(null, [{ address: bare, family: ipVer }])
        else cb(null, bare, ipVer)
        return
      }
      Promise.resolve(dnsLookup(bare, { all: true })).then((records) => {
        if (!Array.isArray(records) || records.length === 0) {
          cb(new Error(`Could not resolve registry host "${bare}".`))
          return
        }
        for (const rec of records) {
          if (isPrivateIpAddress(rec.address)) {
            cb(new Error(`Registry host "${bare}" resolved to a private IP address.`))
            return
          }
        }
        const validated = records.map(rec => ({
          address: rec.address,
          family: rec.family ?? (isIP(rec.address) || 4),
        }))
        if (options?.all) cb(null, validated)
        else cb(null, validated[0].address, validated[0].family)
      }, err => cb(err))
    }

    const normalizedHostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/u, '')
    const req = requestImpl({
      protocol: parsed.protocol,
      hostname: normalizedHostname,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      rejectUnauthorized: true,
      ...caOption,
      ...(isIP(normalizedHostname) === 0 ? { servername: normalizedHostname } : {}),
      lookup: pinnedLookup,
      agent: false,
      headers: {
        Host: parsed.host,
        Accept: 'application/json',
        'User-Agent': 'DS-Bot-Plugin-Catalog/1',
      },
      signal,
    }, res => collectHttpsResponse(res, maxBytes, finish))

    req.on('error', err => finish(err))
    req.end()
  })
}

async function fetchJsonWithGuard(rawUrl, { fetchImpl = globalThis.fetch, dnsLookup = lookup, signal, allowHttp = false, env = process.env, tlsOptions } = {}) {
  let currentUrl = validateRegistryUrl(rawUrl, { allowHttp })
  for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

    // Real HTTPS traffic routes through the configured HTTP(S) proxy (e.g. desktop proxy-bridge)
    // when present, or uses pinned-DNS `https.request` directly so the validated IP is connected to.
    if (!allowHttp && fetchImpl === globalThis.fetch) {
      const proxyUrl = resolveProxyForUrl(currentUrl, env)
      const res = proxyUrl
        ? await httpsGetViaProxy(currentUrl, proxyUrl, { dnsLookup, signal: combined, maxBytes: MAX_REGISTRY_BYTES, tlsOptions })
        : await httpsGetPinned(currentUrl, { dnsLookup, signal: combined, maxBytes: MAX_REGISTRY_BYTES, tlsOptions })
      if (res.status >= 300 && res.status < 400) {
        if (!res.location || hops === MAX_REDIRECTS) throw new Error('Too many redirects while fetching plugin registry.')
        currentUrl = validateRegistryUrl(new URL(res.location, currentUrl).toString(), { allowHttp })
        continue
      }
      return JSON.parse(res.text)
    }

    if (!allowHttp && dnsLookup !== lookup) {
      await assertPublicDns(currentUrl, { dnsLookup })
    }
    const response = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json', 'User-Agent': 'DS-Bot-Plugin-Catalog/1' },
      signal: combined,
    })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {})
      const location = response.headers?.get?.('location')
      if (!location || hops === MAX_REDIRECTS) throw new Error('Too many redirects while fetching plugin registry.')
      currentUrl = validateRegistryUrl(new URL(location, currentUrl).toString(), { allowHttp })
      continue
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`Registry responded with HTTP ${response.status}.`)
    }
    const text = await readBoundedText(response, MAX_REGISTRY_BYTES, {
      overflowError: () => new Error(`Plugin registry response exceeds ${MAX_REGISTRY_MB_LABEL} limit.`),
    })
    return JSON.parse(text)
  }
  throw new Error('Could not fetch plugin registry.')
}

export function createCatalogManager({
  cachePath,
  fetchImpl = globalThis.fetch,
  dnsLookup = lookup,
  env = process.env,
  allowHttp = false,
  now = Date.now,
  writable = true,
  captureWriteLease = null,
  assertWriteLease = null,
  bundledCatalog = BUNDLED_PLUGIN_CATALOG,
  tlsOptions,
} = {}) {
  const isWritable = typeof writable === 'function' ? writable : () => writable !== false
  const hasLeaseFence = typeof captureWriteLease === 'function' && typeof assertWriteLease === 'function'
  const bundledIds = new Set(bundledCatalog.map(entry => entry.id))
  let memoryCache = null
  let fallbackBundledSnapshot = null
  let writeChain = Promise.resolve()
  let loadSeq = 0
  let latestCommittedSeq = 0
  const inFlightLoads = new Map()
  const inFlightForcedLoads = new Map()

  // Attach non-enumerable lookup indexes so hot-path denial rule checks avoid
  // linear catalog scans without polluting disk cache JSON serialization.
  function attachSnapshotIndexes(snapshot, reuseFrom = null) {
    if (!snapshot || typeof snapshot !== 'object') return snapshot
    const entries = Array.isArray(snapshot.entries) ? snapshot.entries : []
    let byId = reuseFrom?.entries === entries && reuseFrom.byId instanceof Map ? reuseFrom.byId : null
    let dshSlotEntries = reuseFrom?.entries === entries && Array.isArray(reuseFrom.dshSlotEntries) ? reuseFrom.dshSlotEntries : null
    if (!byId || !dshSlotEntries) {
      byId = new Map()
      dshSlotEntries = []
      for (const entry of entries) {
        if (!entry) continue
        if (entry.id && !byId.has(entry.id)) byId.set(entry.id, entry)
        if (entry.slot && entry.kind === 'dsh') dshSlotEntries.push(entry)
      }
    }
    Object.defineProperties(snapshot, {
      byId: { value: byId, enumerable: false, configurable: true },
      dshSlotEntries: { value: dshSlotEntries, enumerable: false, configurable: true },
    })
    return snapshot
  }

  // Upgrades that retire bundled presets must not resurrect them from a pre-upgrade
  // disk catalog cache (including offline restarts). User-installed plugins remain
  // preserved independently in state.plugins.snapshots.
  function pruneRetiredBundled(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.entries)) return snapshot
    const entries = snapshot.entries.filter(entry => entry?.sourceId !== 'bundled' || bundledIds.has(entry.id))
    return entries.length === snapshot.entries.length ? snapshot : { ...snapshot, entries }
  }

  const waitWithSignal = (promise, signal) => {
    if (signal === undefined) return promise
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error('aborted'))
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value) },
        error => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  async function readDiskCache() {
    if (!cachePath) return null
    try {
      const text = await readFile(cachePath, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) return attachSnapshotIndexes(pruneRetiredBundled(parsed))
    } catch { /* missing or corrupt cache falls back */ }
    return null
  }

  // Atomic write through a unique sibling temp file: `replaceFile` moves a real
  // temp path over the destination (it takes `(temp, path)`, not `(path, content)`),
  // and the temp file is cleaned up whatever happens so a failed write never leaves debris.
  async function writeDiskCache(payload, expectedSeq = null) {
    if (!cachePath) return
    // An incomplete snapshot must never overwrite a good persisted remote catalog:
    // bundled-only offline entries are a strict subset of a healthy cache, and a
    // partial multi-source refresh is missing whichever source failed. The surviving
    // complete cache is what offline restarts hydrate from.
    if (payload?.offline === true || (Array.isArray(payload?.errors) && payload.errors.length > 0)) return
    // Read-only windows share the team's data directory: the cache belongs to the
    // continuous write-lease owner, so stale writers never replace it (mirroring kill-list).
    let lease
    if (hasLeaseFence) {
      lease = captureWriteLease()
      if (!lease) return
    } else if (!isWritable()) {
      return
    }
    const ensureWritable = () => {
      if (expectedSeq !== null && expectedSeq < latestCommittedSeq) {
        throw new Error('catalog cache write superseded by newer load')
      }
      if (hasLeaseFence) {
        assertWriteLease(lease)
      } else if (!isWritable()) {
        throw new Error('catalog cache is read-only')
      }
    }
    const payloadText = JSON.stringify(payload, null, 2)
    const op = writeChain.then(async () => {
      const temp = `${cachePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      try {
        ensureWritable()
        await mkdir(dirname(cachePath), { recursive: true })
        ensureWritable()
        await writeFile(temp, payloadText, 'utf8')
        // Writability or lease ownership can change while the temp file is being written
        // (including ABA lock loss + reclaim). Re-check at the commit boundary so a stale
        // writer never replaces the shared cache.
        ensureWritable()
        await replaceFile(temp, cachePath, ensureWritable, { sync: hasLeaseFence })
      } catch {
        await unlink(temp).catch(() => {})
        // cache write is best-effort
      }
    }).catch(() => {})
    writeChain = op
    return op
  }

  function bundledEntries() {
    return bundledCatalog.map(entry => ({
      ...entry,
      sourceId: 'bundled',
      sourceName: 'Built-in catalog',
      sourceUrl: null,
    }))
  }

  function mergeEntries(sourceLists) {
    const byId = new Map()
    for (const list of sourceLists) {
      for (const entry of list) {
        if (!byId.has(entry.id)) byId.set(entry.id, entry)
      }
    }
    return [...byId.values()]
  }

  const completeSnapshots = new Map()
  const completeSnapshotFor = (signature, snapshot) => (
    snapshot
    && snapshot.signature === signature
    && snapshot.offline !== true
    && (!Array.isArray(snapshot.errors) || snapshot.errors.length === 0)
      ? snapshot
      : null
  )
  const rememberCompleteSnapshot = (signature, snapshot) => {
    if (completeSnapshotFor(signature, snapshot)) completeSnapshots.set(signature, snapshot)
  }

  const RESERVED_SOURCE_IDS = new Set(['official', 'bundled'])

  function activeSourcesFor(sources = []) {
    const officialUrl = defaultRegistryUrl(env)
    return [
      { id: 'official', name: 'DS Bot Official Registry', url: officialUrl, enabled: true, official: true },
      ...(Array.isArray(sources) ? sources : [])
        .filter(s => s
          && s.enabled !== false
          && typeof s.url === 'string' && s.url.trim()
          && !RESERVED_SOURCE_IDS.has(String(s.id ?? '').trim().toLowerCase()))
        .map(s => ({ ...s, official: false })),
    ]
  }

  function signatureOf(activeSources) {
    return activeSources.map(s => `${s.id}:${s.url}`).join('|')
  }

  function signatureFor(sources = []) {
    if (!Array.isArray(sources) || sources.length === 0) {
      return `official:${defaultRegistryUrl(env)}`
    }
    return signatureOf(activeSourcesFor(sources))
  }

  const isHealthySnapshot = snapshot => Boolean(
    snapshot
    && snapshot.offline !== true
    && (!Array.isArray(snapshot.errors) || snapshot.errors.length === 0),
  )

  async function load({ sources = [], force = false, signal } = {}) {
    const activeSources = activeSourcesFor(sources)
    const sourceSignature = signatureOf(activeSources)

    const cacheTtl = isHealthySnapshot(memoryCache) ? CATALOG_CACHE_TTL_MS : CATALOG_RETRY_TTL_MS
    const cachedAt = memoryCache ? (memoryCache.checkedAt ?? memoryCache.fetchedAt ?? 0) : 0
    if (!force && memoryCache && memoryCache.signature === sourceSignature && now() - cachedAt < cacheTtl) {
      return memoryCache
    }
    const existing = force
      ? inFlightForcedLoads.get(sourceSignature)
      : (inFlightForcedLoads.get(sourceSignature) ?? inFlightLoads.get(sourceSignature))
    if (existing !== undefined) {
      return await waitWithSignal(existing, signal)
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    }

    const bucket = force ? inFlightForcedLoads : inFlightLoads
    const mySeq = ++loadSeq
    const task = (async () => {
      let diskRead = false
      let diskSnapshot = null
      const readDiskOnce = async () => {
        if (!diskRead) {
          diskSnapshot = await readDiskCache()
          diskRead = true
        }
        return diskSnapshot
      }
      if (!force && memoryCache?.signature !== sourceSignature) {
        const disk = await readDiskOnce()
        if (disk && disk.signature === sourceSignature && isHealthySnapshot(disk) && now() - (disk.fetchedAt ?? 0) < CATALOG_CACHE_TTL_MS) {
          rememberCompleteSnapshot(sourceSignature, disk)
          if (mySeq >= latestCommittedSeq) {
            latestCommittedSeq = mySeq
            memoryCache = disk
          }
          return disk
        }
      }

      const errors = []
      let officialList = []
      let officialReached = false
      const customLists = []
      const killLists = []
      // A source counts as reached only when its document fetched AND parsed: an empty
      // `plugins` array is a perfectly healthy response (e.g. a registry retracting
      // entries while pushing fresh kill-list revocations), never a sign of being offline.
      // Offline fallback is reserved for actual request failures — otherwise a stale
      // cached catalog (and its stale kill lists) would resurrect revoked plugins.
      let reachedSources = 0
      const results = await Promise.all(activeSources.map(async (src) => {
        try {
          const json = await fetchJsonWithGuard(src.url, { fetchImpl, dnsLookup, allowHttp, env, tlsOptions })
          const parsed = parsePluginRegistry(json, {
            sourceId: src.id,
            sourceName: src.name || src.id,
            sourceUrl: src.url,
            allowKillList: src.official === true,
          })
          return { src, ok: true, parsed }
        } catch (error) {
          return { src, ok: false, error }
        }
      }))
      for (const item of results) {
        if (item.ok) {
          reachedSources += 1
          if (item.src.official) {
            officialReached = true
            officialList = item.parsed.plugins
          } else {
            customLists.push(item.parsed.plugins)
          }
          if (item.parsed.killList && item.src.official === true) {
            killLists.push({ sourceId: item.src.id, killList: item.parsed.killList })
          }
        } else {
          errors.push({ sourceId: item.src.id, url: item.src.url, message: item.error?.message ?? String(item.error) })
        }
      }

      // Precedence: live official registry (when reachable) > bundled curated snapshot (when
      // official is offline) > third-party custom sources, so a third-party source cannot
      // hijack official/curated plugin IDs when the official registry is offline, while entries
      // intentionally removed from the live official registry do not resurrect from the bundle.
      const entries = officialReached
        ? mergeEntries([officialList, ...customLists])
        : mergeEntries([bundledEntries(), ...customLists])
      const checkedAt = now()
      let snapshot = attachSnapshotIndexes({
        fetchedAt: checkedAt,
        checkedAt,
        signature: sourceSignature,
        entries,
        errors,
        offline: reachedSources === 0,
        killLists,
      })
      if (snapshot.offline) {
        const diskFallback = completeSnapshotFor(sourceSignature, await readDiskOnce())
        const fallback = completeSnapshotFor(sourceSignature, memoryCache)
          ?? completeSnapshots.get(sourceSignature)
          ?? diskFallback
        if (fallback) {
          rememberCompleteSnapshot(sourceSignature, fallback)
          snapshot = attachSnapshotIndexes({
            ...fallback,
            checkedAt,
            errors,
            offline: true,
            killLists: fallback.killLists ?? [],
          }, fallback)
        }
      } else {
        rememberCompleteSnapshot(sourceSignature, snapshot)
      }
      if (mySeq >= latestCommittedSeq) {
        latestCommittedSeq = mySeq
        memoryCache = snapshot
        await writeDiskCache(snapshot, mySeq)
      }
      return snapshot
    })().finally(() => {
      if (bucket.get(sourceSignature) === task) bucket.delete(sourceSignature)
    })

    bucket.set(sourceSignature, task)
    return await waitWithSignal(task, signal)
  }

  async function hydrate({ sources = [] } = {}) {
    const sourceSignature = signatureFor(sources)
    if (memoryCache && memoryCache.signature === sourceSignature) return memoryCache
    const disk = await readDiskCache()
    if (disk && disk.signature === sourceSignature) {
      rememberCompleteSnapshot(sourceSignature, disk)
      memoryCache = disk
      return disk
    }
    return peek({ sources })
  }

  function getFallbackBundledSnapshot() {
    if (!fallbackBundledSnapshot) {
      fallbackBundledSnapshot = attachSnapshotIndexes({
        fetchedAt: 0,
        signature: '',
        entries: bundledEntries(),
        errors: [],
        offline: true,
        killLists: [],
      })
    }
    return fallbackBundledSnapshot
  }

  function peek({ sources = [] } = {}) {
    const sourceSignature = signatureFor(sources)
    if (memoryCache && memoryCache.signature === sourceSignature) return memoryCache
    return getFallbackBundledSnapshot()
  }

  return { load, peek, hydrate }
}
