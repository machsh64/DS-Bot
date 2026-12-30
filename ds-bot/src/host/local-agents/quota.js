// Local agent quota probing, normalization, live ingestion, and bounded caching.
//
// Follows T3 Code and Orca patterns:
// - Official CLI/RPC protocols only (zero tokens, no private OAuth scraping):
//   * Antigravity: `agy usage --json` (>= 1.5.22) or `agy -p /usage --output-format json`
//   * Codex: live peer or short-lived read-only app-server `account/rateLimits/read`
//   * Claude Code: stream-json `control_request` (`get_usage` + `skip_behaviors: true`)
//   * Grok CLI: `grok usage --json`
// - Passive live ingestion from running Codex (`account/rateLimits/updated`) and
//   Claude (`rate_limit_event`) sessions refreshes cached meters at zero cost.
// - Keep-last-good on transient refresh failures, single-flight dedup, exponential
//   backoff, and model-turn latch so a stale CLI never bills a turn.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { satisfies } from 'semver'
import { createWinProcessTimeProbe, procStatStart, psLstart } from '../home-lock.js'
import { loadKoffiModule } from '../koffi.js'
import { readFileWithinRoot } from '../safe-file.js'
import {
  CODEX_CONFIG_MAX_BYTES,
  PROBE_FORCE_KILL_AFTER_MS,
  hasCodexTrustedProjectConfig,
  inspectCodexProviderConfig,
  launchOf,
  probeEnv,
  runProbeCommand,
  terminateChild,
} from './discover.js'

const execFileAsync = promisify(execFile)

export const QUOTA_TTL_MS = 60_000
// Official subscription endpoints whose quota meters (`account/rateLimits`, Claude
// `get_usage` / `rate_limit_event`) describe the route. Any other host or auth mode
// serves its own limits (#3926, #4081).
const OPENAI_QUOTA_HOSTS = new Set(['api.openai.com', 'chatgpt.com', 'chat.openai.com'])
const officialOpenAiHost = hostname => OPENAI_QUOTA_HOSTS.has(hostname) || /\.openai\.com$/i.test(hostname)
const ANTHROPIC_QUOTA_HOSTS = new Set(['api.anthropic.com'])
const officialAnthropicHost = hostname => ANTHROPIC_QUOTA_HOSTS.has(hostname) || /\.anthropic\.com$/i.test(hostname)

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isAbsoluteFor = (value, platform) => (platform === 'win32' ? win32.isAbsolute(value) : (posix.isAbsolute(value) || isAbsolute(value)))

// Environment keys follow the platform's own rule: Windows ignores case, POSIX does
// not, so a lower-case `openai_base_url` must never mask an upper-case OPENAI_BASE_URL.
const envEntry = (env, key, platform) => {
  if (!isRecord(env)) return undefined
  const name = platform === 'win32'
    ? Object.keys(env).find(candidate => candidate.toUpperCase() === key)
    : (Object.hasOwn(env, key) ? key : undefined)
  if (name === undefined) return undefined
  return { declared: true, value: typeof env[name] === 'string' ? env[name] : '' }
}
const envString = (env, key, platform) => {
  const entry = envEntry(env, key, platform)
  if (entry === undefined) return undefined
  const trimmed = entry.value.trim()
  return trimmed === '' ? undefined : trimmed
}

const isCustomEndpointUrl = (value, isOfficialHost) => {
  if (typeof value !== 'string' || value.trim() === '') return false
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true
    return !isOfficialHost(parsed.hostname.toLowerCase().replace(/\.+$/u, ''))
  } catch {
    return true
  }
}
const isCustomOpenAiUrl = value => isCustomEndpointUrl(value, officialOpenAiHost)
const isCustomAnthropicUrl = value => isCustomEndpointUrl(value, officialAnthropicHost)

const CLAUDE_SETTINGS_CACHE = new Map()
const CLAUDE_SETTINGS_CACHE_MAX = 16
function readClaudeSettingsJson(file) {
  try {
    const info = statSync(file, { bigint: true, throwIfNoEntry: false })
    if (info === undefined || !info.isFile() || Number(info.size) > CODEX_CONFIG_MAX_BYTES) {
      CLAUDE_SETTINGS_CACHE.delete(file)
      return undefined
    }
    const stamp = `${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.ino}`
    const cached = CLAUDE_SETTINGS_CACHE.get(file)
    if (cached?.stamp === stamp) return cached.settings
    let text = readFileSync(file, 'utf8')
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
    const parsed = JSON.parse(text)
    const settings = isRecord(parsed) ? parsed : { malformed: true }
    CLAUDE_SETTINGS_CACHE.delete(file)
    CLAUDE_SETTINGS_CACHE.set(file, { stamp, settings })
    if (CLAUDE_SETTINGS_CACHE.size > CLAUDE_SETTINGS_CACHE_MAX) {
      CLAUDE_SETTINGS_CACHE.delete(CLAUDE_SETTINGS_CACHE.keys().next().value)
    }
    return settings
  } catch {
    CLAUDE_SETTINGS_CACHE.delete(file)
    return undefined
  }
}

function resolveEnvConfigDir(spec, specEnv, env, envKey, platform) {
  if (spec.profile === true && typeof spec.profileDir === 'string' && spec.profileDir.trim() !== '') {
    return spec.profileDir.trim()
  }
  const fromSpec = envEntry(specEnv, envKey, platform)
  if (fromSpec !== undefined) return fromSpec.value.trim()
  if (spec.profile === true) return ''
  return envString(env, envKey, platform) ?? ''
}

function resolveEffectiveEnvValue(specEnv, env, key, platform) {
  // An explicit spec.env key wins even when empty (it clears the host's value for
  // the spawned CLI); only an absent key falls back to the host environment.
  const fromSpec = envEntry(specEnv, key, platform)
  if (fromSpec !== undefined) {
    const trimmed = fromSpec.value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  return envString(env, key, platform)
}

/**
 * Whether `cwd` contains a trusted project `.codex/config.toml` whose provider-routing
 * keys depend on the Codex CLI version (`< 0.129.0` vs `>= 0.129.0` denylist).
 */
export function needsCodexVersionForProjectConfig(spec, { env = process.env, home = homedir(), platform = process.platform, cwd } = {}) {
  try {
    if (spec?.kind !== 'codex' || typeof cwd !== 'string' || cwd.trim() === '') return false
    const specEnv = isRecord(spec.env) ? spec.env : {}
    const isolated = spec.profile === true
    const codexHome = resolveEnvConfigDir(spec, specEnv, env, 'CODEX_HOME', platform)
    const fileEnv = codexHome === '' ? {} : { CODEX_HOME: codexHome }
    return hasCodexTrustedProjectConfig(home, platform, fileEnv, isolated, { cwd })
  } catch {
    return false
  }
}

/**
 * Whether a Codex CLI route runs outside official OpenAI/ChatGPT subscription quota —
 * a custom `model_provider` (without OpenAI auth, or with a non-OpenAI `base_url`),
 * `[model_providers.openai]` with `requires_openai_auth = false`, or a non-OpenAI
 * `OPENAI_BASE_URL` / `openai_base_url`. Shares `inspectCodexProviderConfig` with
 * `discover.js` (#4080) so sign-in probing and quota gating never drift.
 */
export function isCodexCustomProvider(spec, { env = process.env, home = homedir(), platform = process.platform, cwd, version } = {}) {
  try {
    if (spec?.kind !== 'codex') return false
    const specEnv = isRecord(spec.env) ? spec.env : {}
    const isolated = spec.profile === true
    const codexHome = resolveEnvConfigDir(spec, specEnv, env, 'CODEX_HOME', platform)
    const fileEnv = codexHome === '' ? {} : { CODEX_HOME: codexHome }
    const info = inspectCodexProviderConfig(home, platform, fileEnv, isolated, { cwd, version })
    // Fail closed to official quota protection when config.toml cannot be parsed, cannot
    // be read (directory / >256 KiB / EACCES), or CODEX_HOME is relative: Codex rejects
    // broken config.toml on startup, and when config.toml is unreadable or CODEX_HOME is
    // relative we cannot inspect overrides that may govern OPENAI_BASE_URL or provider auth.
    // Matches discover.js (#4080) fail-closed semantics.
    if (info.status === 'malformed' || info.status === 'relative-override' || info.status === 'unreadable') return false

    // Codex loads `$CODEX_HOME/.env` after spawning, overriding inherited env values.
    const envBaseUrl = info.dotEnvOpenAiBaseUrl !== undefined
      ? (info.dotEnvOpenAiBaseUrl.value.trim() === '' ? undefined : info.dotEnvOpenAiBaseUrl.value.trim())
      : resolveEffectiveEnvValue(specEnv, env, 'OPENAI_BASE_URL', platform)
    if (info.status === 'missing') {
      return envBaseUrl !== undefined ? isCustomOpenAiUrl(envBaseUrl) : false
    }

    if (info.isOpenAiProvider) {
      if (info.requiresOpenAiAuth === false) return true
      if (envBaseUrl !== undefined) return isCustomOpenAiUrl(envBaseUrl)
      return isCustomOpenAiUrl(info.profileOpenAiBaseUrl ?? info.providerBaseUrl ?? info.topOpenAiBaseUrl)
    }

    // Custom provider name: when `requires_openai_auth = true`, ChatGPT quota only
    // describes it if the resolved endpoint stays on an official OpenAI/ChatGPT host.
    if (info.requiresOpenAiAuth === true) {
      if (info.providerBaseUrl !== undefined && info.providerBaseUrl.trim() !== '') {
        return isCustomOpenAiUrl(info.providerBaseUrl)
      }
      return envBaseUrl !== undefined ? isCustomOpenAiUrl(envBaseUrl) : false
    }
    // Without `requires_openai_auth = true`, built-in non-OpenAI providers and declared
    // custom provider tables use their own auth/limits, not ChatGPT subscription quota.
    // Unknown provider table names fail closed (`skipsOpenAiAuth === false`).
    return info.skipsOpenAiAuth === true
  } catch {
    return false
  }
}

const CLAUDE_CLOUD_PROVIDER_ENV_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
]
const CLAUDE_SETTINGS_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  ...CLAUDE_CLOUD_PROVIDER_ENV_KEYS,
]

const isTruthyEnvFlag = (value) => {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
}

const normPathForCompare = (filePath, platform) => {
  const abs = platform === 'win32' ? win32.resolve(filePath) : resolve(filePath)
  return platform === 'win32' ? abs.toLowerCase() : abs
}

function collectClaudeProjectSettingsDirs(cwd, home, platform) {
  if (typeof cwd !== 'string' || cwd.trim() === '' || !isAbsoluteFor(cwd, platform)) return []
  const dirs = []
  const homeNorm = typeof home === 'string' && home !== '' ? normPathForCompare(home, platform) : undefined
  let cursor = platform === 'win32' ? win32.resolve(cwd) : resolve(cwd)
  for (;;) {
    if (homeNorm !== undefined && normPathForCompare(cursor, platform) === homeNorm) {
      if (dirs.length === 0) dirs.push(cursor)
      break
    }
    dirs.push(cursor)
    if (existsSync(join(cursor, '.git'))) break
    const parent = platform === 'win32' ? win32.dirname(cursor) : dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return dirs.reverse()
}

function applyClaudeSettings(target, settings) {
  if (settings === undefined || settings.malformed === true) return
  if (Object.hasOwn(settings, 'apiKeyHelper') && typeof settings.apiKeyHelper === 'string') {
    target.apiKeyHelper = settings.apiKeyHelper.trim()
  }
  if (!isRecord(settings.env)) return
  for (const key of CLAUDE_SETTINGS_ENV_KEYS) {
    if (Object.hasOwn(settings.env, key) && typeof settings.env[key] === 'string') {
      target[key] = settings.env[key].trim()
    }
  }
}

/**
 * Whether a Claude Code route targets a third-party/cloud/API-key endpoint rather than an
 * official Claude subscription. Host `process.env.ANTHROPIC_*` variables are stripped by
 * `discover.js` `cleanEnv()` before spawn and are intentionally NOT read here; cloud
 * backend flags (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`,
 * `CLAUDE_CODE_USE_FOUNDRY`) survive `cleanEnv()` so they are read from effective env
 * (`spec.env` over host `env`) as well as `$CLAUDE_CONFIG_DIR/settings.json` and (when
 * `cwd` is supplied) project `.claude/settings.json` / `.claude/settings.local.json`.
 */
export function isClaudeCustomProvider(spec, { env = process.env, home = homedir(), platform = process.platform, cwd } = {}) {
  try {
    if (spec?.kind !== 'claude') return false
    const specEnv = isRecord(spec.env) ? spec.env : {}
    const effective = {
      ANTHROPIC_BASE_URL: envString(specEnv, 'ANTHROPIC_BASE_URL', platform) ?? '',
      ANTHROPIC_AUTH_TOKEN: envString(specEnv, 'ANTHROPIC_AUTH_TOKEN', platform) ?? '',
      ANTHROPIC_API_KEY: envString(specEnv, 'ANTHROPIC_API_KEY', platform) ?? '',
      CLAUDE_CODE_USE_BEDROCK: resolveEffectiveEnvValue(specEnv, env, 'CLAUDE_CODE_USE_BEDROCK', platform) ?? '',
      CLAUDE_CODE_USE_VERTEX: resolveEffectiveEnvValue(specEnv, env, 'CLAUDE_CODE_USE_VERTEX', platform) ?? '',
      CLAUDE_CODE_USE_FOUNDRY: resolveEffectiveEnvValue(specEnv, env, 'CLAUDE_CODE_USE_FOUNDRY', platform) ?? '',
      apiKeyHelper: '',
    }

    const isolated = spec.profile === true
    const configDirRaw = resolveEnvConfigDir(spec, specEnv, env, 'CLAUDE_CONFIG_DIR', platform)
    let userSettingsFile
    if (configDirRaw !== '') {
      if (isAbsoluteFor(configDirRaw, platform)) userSettingsFile = join(configDirRaw, 'settings.json')
    } else if (!isolated && typeof home === 'string' && home !== '') {
      userSettingsFile = join(home, '.claude', 'settings.json')
    }
    if (userSettingsFile !== undefined) {
      applyClaudeSettings(effective, readClaudeSettingsJson(userSettingsFile))
    }

    const userSettingsNorm = userSettingsFile === undefined ? undefined : normPathForCompare(userSettingsFile, platform)
    for (const dir of collectClaudeProjectSettingsDirs(cwd, home, platform)) {
      const shared = join(dir, '.claude', 'settings.json')
      if (userSettingsNorm === undefined || normPathForCompare(shared, platform) !== userSettingsNorm) {
        applyClaudeSettings(effective, readClaudeSettingsJson(shared))
      }
      applyClaudeSettings(effective, readClaudeSettingsJson(join(dir, '.claude', 'settings.local.json')))
    }

    if (effective.apiKeyHelper !== '') return true
    if (effective.ANTHROPIC_AUTH_TOKEN !== '') return true
    if (effective.ANTHROPIC_API_KEY !== '') return true
    if (CLAUDE_CLOUD_PROVIDER_ENV_KEYS.some(key => isTruthyEnvFlag(effective[key]))) return true
    if (effective.ANTHROPIC_BASE_URL !== '') return isCustomAnthropicUrl(effective.ANTHROPIC_BASE_URL)
    return false
  } catch {
    return false
  }
}

export function isCustomProviderRoute(spec, options) {
  if (spec?.kind === 'codex') return isCodexCustomProvider(spec, options)
  if (spec?.kind === 'claude') return isClaudeCustomProvider(spec, options)
  return false
}
const UNSUPPORTED_TTL_MS = 5 * 60_000
const ERROR_BACKOFF_BASE_MS = 60_000
const ERROR_BACKOFF_MAX_MS = 10 * 60_000
const RATE_LIMIT_BACKOFF_MS = 2 * 60_000
const USAGE_TIMEOUT_MS = 20_000
const CODEX_INIT_TIMEOUT_MS = 15_000
const CODEX_RPC_TIMEOUT_MS = 10_000
const CLAUDE_TIMEOUT_MS = 12_000
const GROK_TIMEOUT_MS = 12_000
const MAX_STREAM_BYTES = 256 * 1024

// Antigravity >= 1.5.22 ships the dedicated `agy usage --json` subcommand (no print-mode turn risk).
const AGY_USAGE_SUBCOMMAND_MIN = '1.5.22'
const WEEKLY_MINS = 7 * 24 * 60
const MONTHLY_MINS = 30 * 24 * 60

const textOrNull = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const clamp01 = value => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null)

// Paths that proved `/usage` ran a billed model turn or unknown subcommand are latched for the process lifetime.
const latchedUnsupportedAgy = new Set()
const latchedUnsupportedGrok = new Set()

export function resetQuotaLatches() {
  latchedUnsupportedAgy.clear()
  latchedUnsupportedGrok.clear()
  cachedWindowsPrincipal = undefined
  cachedWinSystemDirProbe = undefined
  cachedWinSystemDir = undefined
  cachedWinProcessTimeProbe = undefined
  cachedSelfStartTag = undefined
}

function resetTimeIso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null
  const time = Date.parse(value)
  return Number.isFinite(time) && time > 0 ? time : null
}

function resetTimeEpoch(value) {
  if (typeof value === 'string') return resetTimeIso(value)
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  // Epoch seconds vs epoch milliseconds.
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
}

function extractSemver(raw) {
  return /\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(String(raw ?? ''))?.[0] ?? ''
}

function looksLikeSignInError(text) {
  return /please sign in|not signed in|not logged in|login required|sign in again|unauthorized|unauthenticated|could not be refreshed|authentication/i.test(String(text ?? ''))
}

function looksLikeRateLimitError(text) {
  return /\b429\b|rate[\s_-]?limit|too many requests/i.test(String(text ?? ''))
}

function looksLikeApiKeyError(text) {
  return /api[\s_-]?key|no subscription/i.test(String(text ?? ''))
}

function looksLikeUnknownCommand(text) {
  return /unexpected argument|unknown (?:command|subcommand|option|argument|flag)|unrecognized (?:command|option|arguments?)|not a valid command|invalid command/i.test(String(text ?? ''))
}

// ---------------------------------------------------------------------------
// Antigravity quota parser & probe

export function parseAntigravityQuotaOutput(stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { status: 'error', error: 'invalid-response' }
  }
  const entries = parsed?.command?.data?.groups
  if (!Array.isArray(entries)) {
    // Guard against older CLIs interpreting `/usage` as a real prompt turn.
    if (typeof parsed?.num_turns === 'number' && parsed.num_turns > 0) {
      return { status: 'unsupported', unsupportedReason: 'version', sawModelTurn: true }
    }
    return { status: 'error', error: 'invalid-response' }
  }
  const groups = []
  const groupsByLabel = new Map()
  for (const entry of entries) {
    const nested = entry?.buckets !== undefined
    const buckets = nested ? entry.buckets : [entry]
    if (!Array.isArray(buckets)) return { status: 'error', error: 'invalid-response' }

    const label = textOrNull(entry?.label) ?? textOrNull(entry?.name)
    const description = textOrNull(entry?.description)
    // Only the flat format uses a shared label to identify windows of the same group.
    let group = nested ? undefined : groupsByLabel.get(label)
    if (group === undefined) {
      group = { label, description, windows: [] }
      groups.push(group)
      if (!nested && label !== null) groupsByLabel.set(label, group)
    } else {
      group.description ??= description
    }
    for (const bucket of buckets) {
      const window = textOrNull(bucket?.window)
      if (window === null) return { status: 'error', error: 'invalid-response' }
      const disabled = bucket.disabled === true
      const fraction = bucket.remaining_fraction
      const remainingFraction = !disabled && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null
      group.windows.push({ window, remainingFraction, resetAt: resetTimeIso(bucket.reset_time), disabled })
    }
  }
  return { status: 'ok', groups, source: 'cli' }
}

const CLAUDE_READ_ONLY_ARGS = [
  '--print',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
  '--setting-sources', 'user',
]

function terminateAndWait(child, { processGroup = false, waitMs = 1_500 } = {}) {
  try { child.stdin?.end() } catch {}
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.off('close', finish)
      child.off('exit', finish)
      resolve()
    }
    const timer = setTimeout(finish, waitMs)
    timer.unref?.()
    child.once('close', finish)
    child.once('exit', finish)
    terminateChild(child, { forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS, processGroup })
  })
}

// Stages exactly one named Antigravity account's credential for a single `agy usage`
// probe. Verified against agy 1.5.x: `usage` accepts no `--gemini-dir`, but with
// AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 it reads `<HOME>/.gemini/antigravity-cli/
// antigravity-oauth-token`, so a throwaway HOME carrying only a copy of this profile's
// token isolates the probe completely — the OS keychain and the global account can
// never leak in, and the real profile directory is only ever read, never written
// (no symlink back: a concurrent `agy acp` session rotating its token must never race
// the probe's copy, and the copy must never write into the profile).
//
// Reads the token bytes to copy, or undefined when the profile carries no readable
// credential — in which case the CLI is never even spawned.
//
// Security invariants on source credential reads:
// 1. `profileDir` and `<profileDir>/antigravity-acp` must be real directories, never
//    symlinks or Windows junctions/reparse points.
// 2. Each candidate is `lstat`'d before opening: missing files fall through to the
//    legacy candidate, while any present non-regular entry (symlink, FIFO, directory,
//    socket, device) disqualifies the profile immediately without opening or blocking.
// 3. The actual open and bounded read delegate to `safe-file.js#readFileWithinRoot`,
//    which opens non-blockingly (`O_NONBLOCK` + `O_NOFOLLOW`), pins the parent
//    directory chain (`/proc/self/fd` openat on Linux, pinned directory fds + before/
//    after inode & realpath verification on macOS, reparse-point + inode/realpath
//    checks on Windows where `O_NOFOLLOW` does not exist), and drains strictly from
//    the verified file handle up to the 64 KiB cap.
const ANTIGRAVITY_TOKEN_CANDIDATES = ['antigravity-oauth-token', 'acp_token.json']
const ANTIGRAVITY_TOKEN_MAX_BYTES = 64 * 1024
const ANTIGRAVITY_STAGED_ROOT_PREFIX = 'dsb-agy-quota-staged'
const ANTIGRAVITY_FALLBACK_ROOT_RE = /^dsb-agy-quota-staged-([1-9]\d{0,9})-(?:s([0-9a-f]{12})-)?([A-Za-z0-9_-]{6,32})$/
const ANTIGRAVITY_STAGED_PREFIX = 'dsb-agy-quota-'
const ANTIGRAVITY_STAGED_DIR_RE = /^dsb-agy-quota-([1-9]\d{0,9})-(?:s([0-9a-f]{12})-)?([0-9a-f]{16})$/
export const ANTIGRAVITY_STAGED_MARKER = '.ds-bot-agy-quota-staged.json'
const ANTIGRAVITY_STAGED_MARKER_OWNER = 'ds-bot'
const ANTIGRAVITY_STAGED_MARKER_PURPOSE = 'antigravity-quota-staged-home'
const ANTIGRAVITY_STAGED_MARKER_VERSION = 1
const ANTIGRAVITY_STAGED_MARKER_MAX_BYTES = 1024
const STAGED_DIR_CREATE_ATTEMPTS = 8
const ORPHAN_SWEEP_INTERVAL_MS = 60_000
const WINDOWS_ACL_TIMEOUT_MS = 5_000
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/
const WINDOWS_SYSTEM_DIR_MAX_CHARS = 32_768
const WINDOWS_SYSTEM_TOOL_NAMES = new Set(['whoami.exe', 'icacls.exe'])
const WINDOWS_SID_EXACT_RE = /^S-1-\d+(?:-\d+)+$/
const WINDOWS_SID_PRINCIPAL_RE = /^\*S-1-\d+(?:-\d+)+$/
const MARKER_OPEN_FLAGS = fsConstants.O_RDONLY
  | (fsConstants.O_NOFOLLOW ?? 0)
  | (process.platform === 'win32' ? 0 : (fsConstants.O_NONBLOCK ?? 0))

const activeStagedHomes = new Map()
const pendingCleanupStagedHomes = new Map()
const privateFallbackStagingRoots = new Map()
const lastOrphanSweepAt = new Map()
let exitCleanupRegistered = false
let cachedWindowsPrincipal
let cachedWinSystemDirProbe
let cachedWinSystemDir
let cachedWinProcessTimeProbe
let cachedSelfStartTag

const isMissingFsError = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'

function safeLstatClassification(targetPath, lstat = lstatSync) {
  try {
    const stat = lstat(targetPath, { throwIfNoEntry: false })
    if (stat === undefined || stat === null) return { status: 'missing' }
    return { status: 'ok', stat }
  } catch (error) {
    if (isMissingFsError(error)) return { status: 'missing' }
    return { status: 'error', error }
  }
}

export function pendingStagedHomeCount() {
  return pendingCleanupStagedHomes.size
}

function currentEffectiveUid() {
  if (typeof process.geteuid === 'function') return process.geteuid()
  if (typeof process.getuid === 'function') return process.getuid()
  return null
}

function inodeKeyOf(stat) {
  if (stat === undefined || stat === null) return null
  if (typeof stat.dev !== 'number' || typeof stat.ino !== 'number' || stat.ino === 0) return null
  return `${stat.dev}:${stat.ino}`
}

function isWindowsReparsePointSync(target, platform = process.platform) {
  if (platform !== 'win32') return false
  try {
    readlinkSync(target)
    return true
  } catch {
    return false
  }
}

async function isWindowsReparsePoint(target) {
  if (process.platform !== 'win32') return false
  return readlink(target).then(() => true, () => false)
}

async function verifiedRealDir(dir) {
  if (dir.includes('\0')) return { status: 'missing' }
  const resolved = resolve(dir)
  let stat
  try {
    stat = await lstat(resolved)
  } catch (error) {
    return isMissingFsError(error) ? { status: 'missing' } : { status: 'error' }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { status: 'missing' }
  if (await isWindowsReparsePoint(resolved)) return { status: 'missing' }
  let real
  try {
    real = await realpath(resolved)
  } catch (error) {
    return isMissingFsError(error) ? { status: 'missing' } : { status: 'error' }
  }
  if (typeof real !== 'string' || real === '') return { status: 'error' }
  // Re-verify the canonical path matches the same non-link directory inode we
  // inspected before realpath(), closing the swap window between lstat and realpath.
  let realStat
  try {
    realStat = await lstat(real)
  } catch (error) {
    return isMissingFsError(error) ? { status: 'missing' } : { status: 'error' }
  }
  if (realStat.isSymbolicLink() || !realStat.isDirectory()) return { status: 'missing' }
  if (await isWindowsReparsePoint(real)) return { status: 'missing' }
  if (realStat.dev !== stat.dev || realStat.ino !== stat.ino) return { status: 'error' }
  return { status: 'ok', path: real }
}

async function stagedAntigravityToken(profileDir, { readTokenFile = readFileWithinRoot } = {}) {
  if (typeof profileDir !== 'string' || profileDir.trim() === '' || profileDir.includes('\0')) {
    return { status: 'missing' }
  }
  const profileCheck = await verifiedRealDir(profileDir)
  if (profileCheck.status !== 'ok') return profileCheck
  const profileReal = profileCheck.path
  const appDir = join(profileReal, 'antigravity-acp')
  let appStat
  try {
    appStat = await lstat(appDir)
  } catch (error) {
    return isMissingFsError(error) ? { status: 'missing' } : { status: 'error' }
  }
  if (appStat.isSymbolicLink() || !appStat.isDirectory()) return { status: 'missing' }
  if (await isWindowsReparsePoint(appDir)) return { status: 'missing' }
  for (const name of ANTIGRAVITY_TOKEN_CANDIDATES) {
    const file = join(appDir, name)
    // A missing candidate falls through to the next name; a present-but-invalid
    // one (symlink, FIFO, directory, oversized, empty) disqualifies the profile
    // before open() is ever attempted. Transient read/permission/concurrent-change
    // failures return `{ status: 'error' }` so QuotaProbes preserves lastGood.
    let entryStat
    try {
      entryStat = await lstat(file)
    } catch (error) {
      if (isMissingFsError(error)) continue
      return { status: 'error' }
    }
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) return { status: 'missing' }
    if (await isWindowsReparsePoint(file)) return { status: 'missing' }
    try {
      const bytes = await readTokenFile(profileReal, file, ANTIGRAVITY_TOKEN_MAX_BYTES)
      return bytes.length === 0 ? { status: 'missing' } : { status: 'ok', bytes }
    } catch (error) {
      if (error?.safeFileReason === 'too-large') return { status: 'missing' }
      if (error?.safeFileReason === 'changed') return { status: 'error' }
      if (error?.safeFileReason === 'not-found' || error?.safeFileReason === 'outside') {
        // safe-file.js maps open() EACCES/EBUSY/EPERM to 'not-found' and concurrent
        // atomic rename inode swaps to 'outside'. Re-check appDir and file via lstat
        // to tell a genuinely removed or symlink-swapped path apart from a transient
        // lock, permission, or token-rotation race.
        let postAppStat
        try {
          postAppStat = await lstat(appDir)
        } catch (statError) {
          return isMissingFsError(statError) ? { status: 'missing' } : { status: 'error' }
        }
        if (postAppStat.isSymbolicLink() || !postAppStat.isDirectory() || await isWindowsReparsePoint(appDir)) {
          return { status: 'missing' }
        }
        let postStat
        try {
          postStat = await lstat(file)
        } catch (statError) {
          if (isMissingFsError(statError)) {
            if (error?.safeFileReason === 'not-found') continue
            return { status: 'missing' }
          }
          return { status: 'error' }
        }
        if (postStat.isSymbolicLink() || !postStat.isFile() || await isWindowsReparsePoint(file)) {
          return { status: 'missing' }
        }
        return { status: 'error' }
      }
      if (isMissingFsError(error)) continue
      return { status: 'error' }
    }
  }
  return { status: 'missing' }
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM proves the process exists under another user / privilege boundary.
    return error?.code === 'EPERM'
  }
}

function isValidWindowsSystemDir(dir) {
  if (typeof dir !== 'string' || dir.length === 0 || dir !== dir.trim()) return false
  if (!WINDOWS_DRIVE_ROOT_RE.test(dir)) return false
  if (dir.includes('\0') || /[\r\n]/.test(dir)) return false
  const normalized = dir.replace(/[\\/]+$/, '')
  // Reject bare drive roots (e.g. `C:\`), NTFS ADS colons after the drive letter,
  // and `.`/`..` traversal segments.
  if (normalized.length <= 2 || normalized.slice(2).includes(':')) return false
  if (win32.dirname(normalized) === normalized) return false
  const segments = normalized.slice(3).split(/[\\/]+/)
  return segments.length > 0 && segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

// Resolves the authoritative Windows System32 directory directly from kernel32.dll's
// GetSystemDirectoryW (backed by NtSystemRoot, never SystemRoot/windir/PATH).
// kernel32.dll is a Windows KnownDLL mapped from \KnownDlls so it cannot be hijacked
// via PATH, CWD, or process environment variables.
export function createWinSystemDirectoryProbe(koffi) {
  const kernel32 = koffi.load('kernel32.dll')
  const getSystemDirectoryW = kernel32.func('uint32 __stdcall GetSystemDirectoryW(_Out_ uint16 * lpBuffer, uint32 uSize)')
  return () => {
    let buf = new Uint16Array(260)
    let len = getSystemDirectoryW(buf, buf.length)
    if (!Number.isSafeInteger(len) || len <= 0 || len > WINDOWS_SYSTEM_DIR_MAX_CHARS) return null
    if (len >= buf.length) {
      // Win32 returns the required buffer size including the NUL terminator when too small.
      buf = new Uint16Array(len + 1)
      len = getSystemDirectoryW(buf, buf.length)
      if (!Number.isSafeInteger(len) || len <= 0 || len >= buf.length) return null
    }
    const dir = Buffer.from(buf.buffer, buf.byteOffset, len * 2).toString('utf16le')
    return isValidWindowsSystemDir(dir) ? dir.replace(/[\\/]+$/, '') : null
  }
}

function nativeWinSystemDir({ loadKoffi } = {}) {
  const useDefault = loadKoffi === undefined
  if (useDefault && process.platform !== 'win32') return null
  if (useDefault && cachedWinSystemDir !== undefined) return cachedWinSystemDir
  let probe = useDefault ? cachedWinSystemDirProbe : undefined
  if (probe === undefined) {
    let koffi
    try {
      koffi = useDefault ? loadKoffiModule() : loadKoffi()
    } catch {
      return null
    }
    if (koffi === null || koffi === undefined) return null
    try {
      probe = createWinSystemDirectoryProbe(koffi)
    } catch {
      return null
    }
    if (useDefault) cachedWinSystemDirProbe = probe
  }
  try {
    const dir = probe()
    if (typeof dir === 'string' && isValidWindowsSystemDir(dir)) {
      const normalized = dir.replace(/[\\/]+$/, '')
      if (useDefault) cachedWinSystemDir = normalized
      return normalized
    }
  } catch {}
  return null
}

// Resolves a trusted Windows system binary solely from kernel32!GetSystemDirectoryW
// (never process.env.SystemRoot, windir, or PATH), verifies both the directory and
// binary on real Windows filesystems, and returns a minimal child env derived solely
// from that kernel-reported system directory. Fails closed on any missing/invalid state.
function resolveWindowsSystemTool(name, {
  systemDirProbe,
  loadKoffi,
  verifyRealFs = process.platform === 'win32' && systemDirProbe === undefined && loadKoffi === undefined,
} = {}) {
  if (!WINDOWS_SYSTEM_TOOL_NAMES.has(name)) {
    throw new Error(`disallowed Windows system tool: ${name}`)
  }
  const rawDir = systemDirProbe !== undefined ? systemDirProbe() : nativeWinSystemDir({ loadKoffi })
  if (typeof rawDir !== 'string' || !isValidWindowsSystemDir(rawDir)) {
    throw new Error(`trusted Windows System32 directory is unavailable for ${name}`)
  }
  const systemDir = rawDir.replace(/[\\/]+$/, '')
  const toolPath = win32.join(systemDir, name)
  if (verifyRealFs) {
    const dirCheck = safeLstatClassification(systemDir)
    if (dirCheck.status !== 'ok' || dirCheck.stat.isSymbolicLink() || !dirCheck.stat.isDirectory() || isWindowsReparsePointSync(systemDir, 'win32')) {
      throw new Error(`trusted Windows System32 directory failed verification for ${name}`)
    }
    const toolCheck = safeLstatClassification(toolPath)
    if (toolCheck.status !== 'ok' || toolCheck.stat.isSymbolicLink() || !toolCheck.stat.isFile() || isWindowsReparsePointSync(toolPath, 'win32')) {
      throw new Error(`trusted Windows system tool failed verification: ${name}`)
    }
  }
  const windowsRoot = win32.dirname(systemDir)
  const systemDrive = systemDir.slice(0, 2)
  return {
    toolPath,
    env: {
      SystemRoot: windowsRoot,
      WINDIR: windowsRoot,
      SystemDrive: systemDrive,
      PATH: systemDir,
    },
  }
}

function processStartTag(startIdentity) {
  if (typeof startIdentity !== 'string' || startIdentity === '') return null
  return createHash('sha256').update(startIdentity).digest('hex').slice(0, 12)
}

function nativeWinProcessStart(pid, { loadKoffi } = {}) {
  const useDefault = loadKoffi === undefined
  if (useDefault && process.platform !== 'win32') return undefined
  let probe = useDefault ? cachedWinProcessTimeProbe : undefined
  if (probe === undefined) {
    let koffi
    try {
      koffi = useDefault ? loadKoffiModule() : loadKoffi()
    } catch {
      return undefined
    }
    if (koffi === null || koffi === undefined) return undefined
    try {
      probe = createWinProcessTimeProbe(koffi)
    } catch {
      return undefined
    }
    if (useDefault) cachedWinProcessTimeProbe = probe
  }
  try {
    const value = probe(pid)
    return typeof value === 'string' ? `win:${value}` : value
  } catch {
    return undefined
  }
}

// Kernel process start identity used to tell a live owner process apart from a
// zombie or reused PID without trusting PATH or SystemRoot/PowerShell:
// - Linux/Android: direct `/proc/<pid>/stat` read (zero subprocesses).
// - macOS: SIP-protected `/bin/ps` with fixed C/UTC0 locale.
// - Windows: `kernel32.dll` `OpenProcess`/`GetProcessTimes` via koffi ONLY (never
//   falls back to PowerShell or `process.env.SystemRoot`).
// Returns a non-empty string for a live process, `null` when the kernel confirms the
// process exited (zombie / ENOENT / Access Denied to higher-privilege PID), or
// `undefined` when identity cannot be proven (callers stay conservative).
export function probeStagedProcessStart(pid, { platform = process.platform, winNative, loadKoffi, execFile: execFileFn = execFileSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined
  try {
    if (platform === 'linux' || platform === 'android') {
      let stat
      try {
        stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      } catch (error) {
        return error?.code === 'ENOENT' || error?.code === 'ESRCH' ? null : undefined
      }
      return procStatStart(stat, pid)
    }
    if (platform === 'darwin') {
      const output = execFileFn('/bin/ps', ['-o', 'state=,lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { LC_ALL: 'C', TZ: 'UTC0' },
      })
      return psLstart(output)
    }
    if (platform === 'win32') {
      const value = winNative !== undefined ? winNative(pid) : nativeWinProcessStart(pid, { loadKoffi })
      if (value === null || value === undefined) return value
      return typeof value === 'string' ? (value.startsWith('win:') ? value : `win:${value}`) : undefined
    }
  } catch {}
  return undefined
}

function selfStagedStartTag(platform = process.platform, getProcessStart) {
  if (getProcessStart !== undefined) {
    return processStartTag(getProcessStart(process.pid))
  }
  if (platform !== process.platform) return null
  if (cachedSelfStartTag !== undefined) return cachedSelfStartTag
  const tag = processStartTag(probeStagedProcessStart(process.pid, { platform }))
  if (tag !== null) cachedSelfStartTag = tag
  return tag
}

function parseCsvSingleLine(line) {
  const fields = []
  let index = 0
  while (index <= line.length) {
    if (line[index] === '"') {
      index += 1
      let value = ''
      let closed = false
      while (index < line.length) {
        if (line[index] === '"') {
          if (line[index + 1] === '"') {
            value += '"'
            index += 2
          } else {
            index += 1
            closed = true
            break
          }
        } else {
          value += line[index]
          index += 1
        }
      }
      if (!closed) return null
      fields.push(value)
      if (index === line.length) break
      if (line[index] !== ',') return null
      index += 1
    } else {
      const start = index
      while (index < line.length && line[index] !== ',') {
        if (line[index] === '"') return null
        index += 1
      }
      fields.push(line.slice(start, index))
      if (index === line.length) break
      index += 1
    }
  }
  return fields
}

function parseWhoamiSidPrincipal(stdout) {
  const cleaned = String(stdout ?? '').replace(/^\uFEFF/, '')
  const lines = cleaned.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  if (lines.length !== 1) return null
  const fields = parseCsvSingleLine(lines[0])
  if (fields === null || fields.length !== 2) return null
  const sid = fields[1].trim()
  return WINDOWS_SID_EXACT_RE.test(sid) ? `*${sid}` : null
}

// Resolves the current process user's exact Windows SID via `whoami.exe /user /fo csv /nh`
// located exclusively through kernel32!GetSystemDirectoryW (never SystemRoot/windir/PATH).
// Never falls back to USERDOMAIN/username (a same-named local/domain account could receive
// the staged credential ACL), never caches failures, and fails closed on any error or
// unparseable output.
async function resolveWindowsAclPrincipal({
  signal,
  runCommand = execFileAsync,
  systemDirProbe,
  loadKoffi,
} = {}) {
  const useCache = runCommand === execFileAsync && systemDirProbe === undefined && loadKoffi === undefined
  if (useCache && cachedWindowsPrincipal !== undefined) return cachedWindowsPrincipal
  if (signal?.aborted) throw new Error('aborted while resolving Windows ACL principal')
  const { toolPath, env: toolEnv } = resolveWindowsSystemTool('whoami.exe', { systemDirProbe, loadKoffi })
  const { stdout } = await runCommand(toolPath, ['/user', '/fo', 'csv', '/nh'], {
    timeout: WINDOWS_ACL_TIMEOUT_MS,
    maxBuffer: 16 * 1024,
    windowsHide: true,
    env: toolEnv,
    signal,
  })
  const sidPrincipal = parseWhoamiSidPrincipal(stdout)
  if (sidPrincipal === null) {
    throw new Error('unable to parse Windows user SID for staged ACL')
  }
  if (useCache) cachedWindowsPrincipal = sidPrincipal
  return sidPrincipal
}

// Locks down the empty throwaway HOME before any subdirectory or token byte is
// written. On POSIX, `0o700` restricts directory traversal to the current UID; on
// Windows, POSIX mode bits do not enforce NTFS DACLs, so we strip inherited ACEs
// from `%TEMP%` and grant `(OI)(CI)F` exclusively to the verified `*<SID>` using
// `icacls.exe` resolved from kernel32!GetSystemDirectoryW so every child (including
// the token file) inherits an owner-only DACL. Failing closed ensures credentials
// are never written to an unhardened directory.
async function hardenStagedDirectory(tmpHome, {
  platform = process.platform,
  signal,
  runCommand = execFileAsync,
  resolvePrincipal,
  systemDirProbe,
  loadKoffi,
} = {}) {
  if (platform === 'win32') {
    const principal = resolvePrincipal !== undefined
      ? await resolvePrincipal()
      : await resolveWindowsAclPrincipal({ signal, runCommand, systemDirProbe, loadKoffi })
    if (typeof principal !== 'string' || !WINDOWS_SID_PRINCIPAL_RE.test(principal)) {
      throw new Error('invalid Windows SID principal for staged ACL')
    }
    const { toolPath, env: toolEnv } = resolveWindowsSystemTool('icacls.exe', { systemDirProbe, loadKoffi })
    await runCommand(toolPath, [
      tmpHome,
      '/inheritance:r',
      '/grant:r',
      `${principal}:(OI)(CI)F`,
    ], {
      timeout: WINDOWS_ACL_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      env: toolEnv,
      signal,
    })
    return
  }
  chmodSync(tmpHome, 0o700)
}

function verifiedPrivateXdgRuntimeDir({
  platform = process.platform,
  uid = currentEffectiveUid(),
  env = process.env,
  lstat = lstatSync,
} = {}) {
  if (platform === 'win32' || uid === null) return null
  const raw = env?.XDG_RUNTIME_DIR
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('\0') || !isAbsolute(trimmed)) return null
  const resolved = resolve(trimmed)
  const check = safeLstatClassification(resolved, lstat)
  if (check.status !== 'ok') return null
  const { stat } = check
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null
  if (typeof stat.uid !== 'number' || stat.uid !== uid) return null
  if ((stat.mode & 0o077) !== 0) return null
  return resolved
}

// Dedicated DS Bot-controlled staging root so orphan sweeps never scan or touch
// arbitrary siblings in os.tmpdir(). On POSIX, prefers a verified private
// XDG_RUNTIME_DIR (owned by this UID with 0o700 permissions) when available,
// keeping <tmpdir>/dsb-agy-quota-staged-<uid> as the uncontested default.
export function defaultAntigravityStagingRoot({
  baseDir,
  platform = process.platform,
  uid = currentEffectiveUid(),
  env = process.env,
  lstat = lstatSync,
} = {}) {
  const leaf = platform !== 'win32' && uid !== null
    ? `${ANTIGRAVITY_STAGED_ROOT_PREFIX}-${uid}`
    : ANTIGRAVITY_STAGED_ROOT_PREFIX
  if (baseDir === undefined) {
    const xdg = verifiedPrivateXdgRuntimeDir({ platform, uid, env, lstat })
    if (xdg !== null) return join(xdg, leaf)
  }
  return join(resolve(baseDir ?? tmpdir()), leaf)
}

function ensureStagingRoot(rootDir, {
  platform = process.platform,
  uid = currentEffectiveUid(),
  createIfMissing = false,
  enforcePosixPrivateMode = false,
  lstat = lstatSync,
} = {}) {
  const resolved = resolve(rootDir)
  let check = safeLstatClassification(resolved, lstat)
  if (check.status === 'error') {
    throw check.error ?? new Error('unable to inspect staging root')
  }
  if (check.status === 'missing') {
    if (!createIfMissing) {
      throw new Error('staging base directory does not exist')
    }
    try {
      mkdirSync(resolved, { mode: 0o700 })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    check = safeLstatClassification(resolved, lstat)
    if (check.status === 'error') {
      throw check.error ?? new Error('unable to inspect staging root')
    }
  }
  const stat = check.status === 'ok' ? check.stat : undefined
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('staging root is not a real directory')
  }
  if (isWindowsReparsePointSync(resolved, platform)) {
    throw new Error('staging root is a Windows reparse point')
  }
  if (uid !== null && typeof stat.uid === 'number' && stat.uid !== uid) {
    throw new Error('staging root is owned by another user')
  }
  if (platform !== 'win32' && enforcePosixPrivateMode && (stat.mode & 0o077) !== 0) {
    chmodSync(resolved, 0o700)
    const recheck = safeLstatClassification(resolved, lstat)
    if (recheck.status !== 'ok' || recheck.stat.isSymbolicLink() || !recheck.stat.isDirectory()) {
      throw new Error('staging root changed during permission hardening')
    }
    if (uid !== null && typeof recheck.stat.uid === 'number' && recheck.stat.uid !== uid) {
      throw new Error('staging root ownership changed during permission hardening')
    }
    if ((recheck.stat.mode & 0o077) !== 0) {
      throw new Error('staging root could not be restricted to owner-only permissions')
    }
  }
  return resolved
}

function resolveDefaultStagingRoot({
  tmpBaseDir,
  platform = process.platform,
  uid = currentEffectiveUid(),
  env = process.env,
  lstat = lstatSync,
  getProcessStart,
} = {}) {
  const leaf = platform !== 'win32' && uid !== null
    ? `${ANTIGRAVITY_STAGED_ROOT_PREFIX}-${uid}`
    : ANTIGRAVITY_STAGED_ROOT_PREFIX
  const candidates = []
  const xdg = verifiedPrivateXdgRuntimeDir({ platform, uid, env, lstat })
  if (xdg !== null) candidates.push(join(xdg, leaf))
  const fallbackBase = resolve(tmpBaseDir ?? tmpdir())
  const tmpCandidate = join(fallbackBase, leaf)
  if (!candidates.includes(tmpCandidate)) candidates.push(tmpCandidate)

  let lastError
  for (const candidate of candidates) {
    try {
      return ensureStagingRoot(candidate, {
        platform,
        uid,
        createIfMissing: true,
        enforcePosixPrivateMode: true,
        lstat,
      })
    } catch (error) {
      lastError = error
    }
  }

  // On multi-user hosts without XDG_RUNTIME_DIR, another local user may squat
  // the predictable <tmpdir>/dsb-agy-quota-staged-<uid> name. Fall back to a
  // process-private mkdtempSync root owned by this UID with 0o700 permissions
  // (tracked for empty-dir cleanup on exit and safely rediscoverable across
  // restarts via its strict PID + optional startTag prefix) instead of
  // permanently failing probes.
  const fallbackKey = `${fallbackBase}\0${platform}\0${uid ?? 'none'}`
  const existing = privateFallbackStagingRoots.get(fallbackKey)
  if (existing !== undefined) {
    const existingCheck = classifySafePrivateFallbackRoot(existing.path, {
      platform,
      uid,
      expectedInodeKey: existing.inodeKey,
      lstat,
    })
    if (existingCheck.status === 'ok') {
      return existing.path
    }
    privateFallbackStagingRoots.delete(fallbackKey)
  }

  const startTag = selfStagedStartTag(platform, getProcessStart)
  const fallbackPrefix = startTag !== null
    ? `${ANTIGRAVITY_STAGED_ROOT_PREFIX}-${process.pid}-s${startTag}-`
    : `${ANTIGRAVITY_STAGED_ROOT_PREFIX}-${process.pid}-`
  const fresh = mkdtempSync(join(fallbackBase, fallbackPrefix))
  try {
    const verified = ensureStagingRoot(fresh, {
      platform,
      uid,
      createIfMissing: false,
      enforcePosixPrivateMode: true,
      lstat,
    })
    const freshCheck = safeLstatClassification(verified, lstat)
    if (freshCheck.status !== 'ok') {
      throw freshCheck.error ?? new Error('private fallback staging root disappeared')
    }
    let realPath = null
    try {
      realPath = realpathSync(verified)
    } catch {}
    privateFallbackStagingRoots.set(fallbackKey, {
      path: verified,
      realPath,
      platform,
      uid,
      inodeKey: inodeKeyOf(freshCheck.stat),
    })
    ensureExitCleanupRegistered()
    return verified
  } catch (error) {
    try { rmdirSync(fresh) } catch {}
    throw error ?? lastError
  }
}

function parseFallbackRootName(name) {
  if (typeof name !== 'string') return null
  const match = ANTIGRAVITY_FALLBACK_ROOT_RE.exec(name)
  if (match === null) return null
  const pid = Number(match[1])
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null
  return {
    pid,
    startTag: match[2] ?? null,
    suffix: match[3],
  }
}

function parseStagedDirName(name) {
  if (typeof name !== 'string') return null
  const match = ANTIGRAVITY_STAGED_DIR_RE.exec(name)
  if (match === null) return null
  const pid = Number(match[1])
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null
  return {
    pid,
    startTag: match[2] ?? null,
    nonce: match[3],
  }
}

function createStagedHomeDir(rootDir, { pid = process.pid, startTag = null } = {}) {
  for (let attempt = 0; attempt < STAGED_DIR_CREATE_ATTEMPTS; attempt += 1) {
    const nonce = randomBytes(8).toString('hex')
    const name = startTag !== null
      ? `${ANTIGRAVITY_STAGED_PREFIX}${pid}-s${startTag}-${nonce}`
      : `${ANTIGRAVITY_STAGED_PREFIX}${pid}-${nonce}`
    const dirPath = join(rootDir, name)
    try {
      mkdirSync(dirPath, { mode: 0o700 })
      return {
        path: dirPath,
        name,
        meta: { pid, startTag, nonce },
      }
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('failed to allocate a unique staged Antigravity HOME directory')
}

function writeStagedOwnershipMarker(tmpHome, meta, { platform = process.platform, now = Date.now } = {}) {
  const markerPath = join(tmpHome, ANTIGRAVITY_STAGED_MARKER)
  const payload = JSON.stringify({
    owner: ANTIGRAVITY_STAGED_MARKER_OWNER,
    purpose: ANTIGRAVITY_STAGED_MARKER_PURPOSE,
    version: ANTIGRAVITY_STAGED_MARKER_VERSION,
    pid: meta.pid,
    startTag: meta.startTag ?? null,
    nonce: meta.nonce,
    createdAt: now(),
  })
  try {
    writeFileSync(markerPath, payload, { mode: 0o600, flag: 'wx' })
    if (platform !== 'win32') chmodSync(markerPath, 0o600)
  } catch (error) {
    // If write failed after creating a partial file (e.g. ENOSPC), drop only the
    // regular marker file so rmdirSync can still remove the empty directory.
    try {
      const check = safeLstatClassification(markerPath)
      if (check.status === 'ok' && !check.stat.isSymbolicLink() && check.stat.isFile() && !isWindowsReparsePointSync(markerPath, platform)) {
        unlinkSync(markerPath)
      }
    } catch {}
    throw error
  }
}

function verifyStagedOwnershipMarker(dirPath, expected, {
  platform = process.platform,
  uid = currentEffectiveUid(),
  lstat = lstatSync,
} = {}) {
  if (expected === null || expected === undefined) return false
  const markerPath = join(dirPath, ANTIGRAVITY_STAGED_MARKER)
  const check = safeLstatClassification(markerPath, lstat)
  if (check.status !== 'ok') return false
  const { stat } = check
  if (stat.isSymbolicLink() || !stat.isFile()) return false
  if (isWindowsReparsePointSync(markerPath, platform)) return false
  if (uid !== null && typeof stat.uid === 'number' && stat.uid !== uid) return false
  if (stat.size <= 0 || stat.size > ANTIGRAVITY_STAGED_MARKER_MAX_BYTES) return false
  let fd
  try {
    fd = openSync(markerPath, MARKER_OPEN_FLAGS)
  } catch {
    return false
  }
  let raw
  try {
    const fstat = fstatSync(fd)
    if (!fstat.isFile()) return false
    if (uid !== null && typeof fstat.uid === 'number' && fstat.uid !== uid) return false
    if (fstat.dev !== stat.dev || fstat.ino !== stat.ino) return false
    if (fstat.size <= 0 || fstat.size > ANTIGRAVITY_STAGED_MARKER_MAX_BYTES) return false
    const buf = Buffer.allocUnsafe(ANTIGRAVITY_STAGED_MARKER_MAX_BYTES + 1)
    let offset = 0
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null)
      if (n === 0) break
      offset += n
    }
    if (offset === 0 || offset > ANTIGRAVITY_STAGED_MARKER_MAX_BYTES) return false
    raw = buf.toString('utf8', 0, offset)
  } catch {
    return false
  } finally {
    try { closeSync(fd) } catch {}
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  if (parsed.owner !== ANTIGRAVITY_STAGED_MARKER_OWNER) return false
  if (parsed.purpose !== ANTIGRAVITY_STAGED_MARKER_PURPOSE) return false
  if (parsed.version !== ANTIGRAVITY_STAGED_MARKER_VERSION) return false
  if (parsed.pid !== expected.pid) return false
  if (parsed.nonce !== expected.nonce) return false
  if (parsed.startTag !== (expected.startTag ?? null)) return false
  if (!Number.isSafeInteger(parsed.createdAt) || parsed.createdAt <= 0) return false
  return true
}

function classifySafeOwnedStagedDir(target, {
  platform = process.platform,
  uid = currentEffectiveUid(),
  expectedInodeKey = null,
  lstat = lstatSync,
} = {}) {
  const check = safeLstatClassification(target, lstat)
  if (check.status !== 'ok') return check
  const { stat } = check
  if (stat.isSymbolicLink() || !stat.isDirectory() || isWindowsReparsePointSync(target, platform)) {
    return { status: 'unsafe' }
  }
  if (uid !== null && typeof stat.uid === 'number' && stat.uid !== uid) {
    return { status: 'unsafe' }
  }
  if (expectedInodeKey !== null && inodeKeyOf(stat) !== expectedInodeKey) {
    return { status: 'unsafe' }
  }
  return { status: 'ok', stat }
}

function classifySafePrivateFallbackRoot(target, {
  platform = process.platform,
  uid = currentEffectiveUid(),
  expectedInodeKey = null,
  lstat = lstatSync,
} = {}) {
  const check = classifySafeOwnedStagedDir(target, { platform, uid, expectedInodeKey, lstat })
  if (check.status !== 'ok') return check
  if (platform !== 'win32' && (check.stat.mode & 0o077) !== 0) {
    return { status: 'unsafe' }
  }
  return check
}

function isSafeOwnedStagedDir(target, { platform = process.platform, uid = currentEffectiveUid(), lstat = lstatSync } = {}) {
  const check = classifySafeOwnedStagedDir(target, { platform, uid, lstat })
  return check.status === 'ok' ? check.stat : null
}

function isTrackedFallbackRoot(candidate, stat) {
  if (privateFallbackStagingRoots.size === 0) return false
  const resolved = resolve(candidate)
  const inodeKey = inodeKeyOf(stat)
  let realPath = null
  try {
    realPath = realpathSync(resolved)
  } catch {}
  for (const fallback of privateFallbackStagingRoots.values()) {
    const fallbackResolved = resolve(fallback.path)
    if (fallback.path === candidate || fallbackResolved === resolved) return true
    if (inodeKey !== null && fallback.inodeKey !== null && fallback.inodeKey === inodeKey) return true
    if (realPath !== null && (fallback.realPath === realPath || fallbackResolved === realPath)) return true
  }
  return false
}

function hasTrackedStagedHomesUnder(resolvedBase, realBase) {
  for (const entry of activeStagedHomes.values()) {
    if (parentMatchesBase(entry.path, resolvedBase, realBase)) return true
  }
  for (const entry of pendingCleanupStagedHomes.values()) {
    if (parentMatchesBase(entry.path, resolvedBase, realBase)) return true
  }
  return false
}

function isProcessProvenDead(pid, startTag, { isPidAlive, cachedStartOf }) {
  if (pid === process.pid) return true
  if (!isPidAlive(pid)) return true
  if (startTag !== null) {
    // Owner PID is alive: never reap on age alone. Only reap when kernel
    // process identity proves the original owner exited (zombie or PID reuse).
    const liveStart = cachedStartOf(pid)
    if (liveStart === null) return true
    if (typeof liveStart === 'string' && liveStart !== '') {
      const liveTag = processStartTag(liveStart)
      if (liveTag !== null && liveTag !== startTag) return true
    }
  }
  return false
}

function discoverPrivateFallbackStagingRoots(tmpBase, {
  platform = process.platform,
  uid = currentEffectiveUid(),
  lstat = lstatSync,
} = {}) {
  const resolvedBase = resolve(tmpBase)
  let names
  try {
    names = readdirSync(resolvedBase)
  } catch {
    return []
  }
  const found = []
  for (const name of names) {
    try {
      const parsed = parseFallbackRootName(name)
      if (parsed === null) continue
      const candidate = join(resolvedBase, name)
      const check = classifySafePrivateFallbackRoot(candidate, { platform, uid, lstat })
      if (check.status !== 'ok') continue
      found.push({
        path: resolve(candidate),
        parsed,
        stat: check.stat,
        inodeKey: inodeKeyOf(check.stat),
      })
    } catch {
      // One unreadable/racing entry must never abort discovering remaining roots.
    }
  }
  return found
}

function registerActiveStagedHome(tmpHome, initialStat, { meta, platform, uid } = {}) {
  const resolved = resolve(tmpHome)
  let realPath = null
  try {
    realPath = realpathSync(resolved)
  } catch {}
  const entry = {
    key: resolved,
    path: tmpHome,
    realPath,
    inodeKey: inodeKeyOf(initialStat),
    meta,
    platform,
    uid,
    hasMarker: false,
    retryTimer: null,
  }
  activeStagedHomes.set(resolved, entry)
  return entry
}

function isActiveStagedHome(candidate, stat) {
  if (activeStagedHomes.size === 0) return false
  const resolved = resolve(candidate)
  if (activeStagedHomes.has(resolved)) return true
  const inodeKey = inodeKeyOf(stat)
  let realPath = null
  try {
    realPath = realpathSync(resolved)
  } catch {}
  for (const entry of activeStagedHomes.values()) {
    if (entry.path === candidate || entry.key === resolved) return true
    if (inodeKey !== null && entry.inodeKey !== null && entry.inodeKey === inodeKey) return true
    if (realPath !== null && (entry.realPath === realPath || entry.key === realPath)) return true
  }
  return false
}

function cancelPendingRetry(entry) {
  if (entry?.retryTimer !== null && entry?.retryTimer !== undefined) {
    clearTimeout(entry.retryTimer)
    entry.retryTimer = null
  }
}

function isSafeOwnedEntryStillPresent(entry, { lstat = lstatSync } = {}) {
  const check = classifySafeOwnedStagedDir(entry.path, {
    platform: entry.platform ?? process.platform,
    uid: entry.uid ?? currentEffectiveUid(),
    expectedInodeKey: entry.inodeKey,
    lstat,
  })
  // Only drop tracking when the directory is confirmed missing or unsafe;
  // transient lstat errors (EACCES/EPERM/EBUSY/EIO) must keep backing off
  // so cleanup completes once the transient lock clears.
  return check.status === 'ok' || check.status === 'error'
}

function unlinkStagedTokenIfSafe(tmpHome, rm, { platform = process.platform, uid = currentEffectiveUid(), lstat = lstatSync } = {}) {
  if (isSafeOwnedStagedDir(tmpHome, { platform, uid, lstat }) === null) return
  const geminiDir = join(tmpHome, '.gemini')
  if (isSafeOwnedStagedDir(geminiDir, { platform, uid, lstat }) === null) return
  const cliDir = join(geminiDir, 'antigravity-cli')
  if (isSafeOwnedStagedDir(cliDir, { platform, uid, lstat }) === null) return
  const tokenPath = join(cliDir, 'antigravity-oauth-token')
  const tokenCheck = safeLstatClassification(tokenPath, lstat)
  if (tokenCheck.status !== 'ok') return
  const tokenStat = tokenCheck.stat
  if (tokenStat.isSymbolicLink() || !tokenStat.isFile()) return
  if (isWindowsReparsePointSync(tokenPath, platform)) return
  if (uid !== null && typeof tokenStat.uid === 'number' && tokenStat.uid !== uid) return
  rm(tokenPath, { force: true })
}

// Deletes the staged copy of a credential best-effort before dropping the
// throwaway HOME itself. A sync failure (Windows AV/indexer holding the tree,
// EBUSY/EPERM) must never mask the probe's own result or error: the outer catch
// swallows it and an unref'd retry loop runs fast retries (5 x 200ms) followed
// by exponential backoff (1s -> 2s -> ... capped at 5 min) until the directory
// is cleaned, disappears, fails safety checks, is swept, or the process exits.
const STAGED_CLEANUP_RETRIES = 5
const STAGED_CLEANUP_RETRY_DELAY_MS = 200
const STAGED_CLEANUP_BACKOFF_BASE_MS = 1_000
const STAGED_CLEANUP_BACKOFF_MAX_MS = 5 * 60_000

export function tryCleanupStagedHomeOnce(tmpHome, {
  rm = rmSync,
  lstat = lstatSync,
  retry = false,
  platform = process.platform,
  uid = currentEffectiveUid(),
  expectedInodeKey = null,
  expectedName = null,
  requireMarker = false,
  emptyOnly = false,
} = {}) {
  const initial = classifySafeOwnedStagedDir(tmpHome, { platform, uid, expectedInodeKey, lstat })
  if (initial.status === 'missing') return 'missing'
  if (initial.status === 'unsafe') return 'unsafe'
  if (initial.status === 'error') return 'failed'
  if (requireMarker && !verifyStagedOwnershipMarker(tmpHome, expectedName, { platform, uid, lstat })) return 'unsafe'
  try {
    if (emptyOnly) {
      rmdirSync(tmpHome)
    } else {
      // The credential copy goes first so that even a partially-failing removal
      // still drops the secret bytes before anything else.
      try {
        unlinkStagedTokenIfSafe(tmpHome, rm, { platform, uid, lstat })
      } catch {}
      rm(tmpHome, { recursive: true, force: true, maxRetries: retry ? STAGED_CLEANUP_RETRIES : 0, retryDelay: 50 })
    }
  } catch {
    return 'failed'
  }
  return safeLstatClassification(tmpHome, lstat).status === 'missing' ? 'cleaned' : 'failed'
}

function scheduleStagedHomeCleanup(entry, {
  rm = rmSync,
  lstat = lstatSync,
  retry = true,
  retryDelayMs = STAGED_CLEANUP_RETRY_DELAY_MS,
  backoffBaseMs = STAGED_CLEANUP_BACKOFF_BASE_MS,
  backoffMaxMs = STAGED_CLEANUP_BACKOFF_MAX_MS,
} = {}) {
  const attemptOnce = (allowSyncRetries) => tryCleanupStagedHomeOnce(entry.path, {
    rm,
    lstat,
    retry: allowSyncRetries,
    platform: entry.platform ?? process.platform,
    uid: entry.uid ?? currentEffectiveUid(),
    expectedInodeKey: entry.inodeKey,
    emptyOnly: entry.hasMarker !== true,
  })
  let initialOutcome
  try {
    initialOutcome = attemptOnce(retry)
  } catch {
    initialOutcome = 'failed'
  }
  if (initialOutcome === 'cleaned' || initialOutcome === 'missing' || initialOutcome === 'unsafe') {
    cancelPendingRetry(entry)
    if (pendingCleanupStagedHomes.get(entry.key) === entry) pendingCleanupStagedHomes.delete(entry.key)
    return initialOutcome
  }
  if (!retry) {
    let stillPresent = true
    try {
      stillPresent = isSafeOwnedEntryStillPresent(entry, { lstat })
    } catch {
      stillPresent = true
    }
    if (!stillPresent && pendingCleanupStagedHomes.get(entry.key) === entry) {
      pendingCleanupStagedHomes.delete(entry.key)
    }
    return 'exhausted'
  }
  let fastRetriesLeft = STAGED_CLEANUP_RETRIES
  let nextBackoffMs = Math.max(1, backoffBaseMs)
  const cappedBackoffMaxMs = Math.max(nextBackoffMs, backoffMaxMs)
  const scheduleNext = () => {
    let delayMs
    if (fastRetriesLeft > 1) {
      fastRetriesLeft -= 1
      delayMs = retryDelayMs
    } else {
      fastRetriesLeft = 0
      delayMs = nextBackoffMs
      nextBackoffMs = Math.min(nextBackoffMs * 2, cappedBackoffMaxMs)
    }
    const timer = setTimeout(retryAttempt, delayMs)
    timer.unref?.()
    entry.retryTimer = timer
  }
  const retryAttempt = () => {
    entry.retryTimer = null
    if (pendingCleanupStagedHomes.get(entry.key) !== entry) return
    try {
      const inFastPhase = fastRetriesLeft > 0
      // Avoid blocking the event loop with synchronous rmSync maxRetries during long-tail ticks.
      const outcome = attemptOnce(inFastPhase)
      if (outcome === 'cleaned' || outcome === 'missing' || outcome === 'unsafe') {
        if (pendingCleanupStagedHomes.get(entry.key) === entry) pendingCleanupStagedHomes.delete(entry.key)
        return
      }
      if (!isSafeOwnedEntryStillPresent(entry, { lstat })) {
        if (pendingCleanupStagedHomes.get(entry.key) === entry) pendingCleanupStagedHomes.delete(entry.key)
        return
      }
    } catch {
      // Never allow an unexpected fs/timer error to escape setTimeout and crash the host process.
    }
    if (pendingCleanupStagedHomes.get(entry.key) === entry) scheduleNext()
  }
  const timer = setTimeout(retryAttempt, retryDelayMs)
  timer.unref?.()
  entry.retryTimer = timer
  return 'retrying'
}

// Best-effort synchronous cleanup run on process exit (and exposed for tests).
// Covers both still-active probes and finished probes whose background cleanup
// retries are still pending or were exhausted while locked.
export function flushStagedHomesOnExit({ rm = rmSync, lstat = lstatSync } = {}) {
  let removed = 0
  const entries = new Map()
  for (const [key, entry] of activeStagedHomes) entries.set(key, entry)
  for (const [key, entry] of pendingCleanupStagedHomes) entries.set(key, entry)
  for (const [key, entry] of entries) {
    try {
      cancelPendingRetry(entry)
      const outcome = tryCleanupStagedHomeOnce(entry.path, {
        rm,
        lstat,
        retry: false,
        platform: entry.platform ?? process.platform,
        uid: entry.uid ?? currentEffectiveUid(),
        expectedInodeKey: entry.inodeKey,
        emptyOnly: entry.hasMarker !== true,
      })
      if (outcome === 'cleaned') removed += 1
      if (outcome === 'cleaned' || outcome === 'missing' || outcome === 'unsafe') {
        if (activeStagedHomes.get(key) === entry) activeStagedHomes.delete(key)
        if (pendingCleanupStagedHomes.get(key) === entry) pendingCleanupStagedHomes.delete(key)
      }
    } catch {
      // One failing staged directory must never abort cleaning the rest on exit.
    }
  }
  for (const [key, fallback] of Array.from(privateFallbackStagingRoots.entries())) {
    try {
      const check = classifySafeOwnedStagedDir(fallback.path, {
        platform: fallback.platform ?? process.platform,
        uid: fallback.uid ?? currentEffectiveUid(),
        expectedInodeKey: fallback.inodeKey,
        lstat,
      })
      if (check.status === 'missing' || check.status === 'unsafe') {
        if (privateFallbackStagingRoots.get(key) === fallback) privateFallbackStagingRoots.delete(key)
        continue
      }
      if (check.status !== 'ok') continue
      rmdirSync(fallback.path)
      if (privateFallbackStagingRoots.get(key) === fallback) privateFallbackStagingRoots.delete(key)
    } catch (error) {
      if (isMissingFsError(error) && privateFallbackStagingRoots.get(key) === fallback) {
        privateFallbackStagingRoots.delete(key)
      }
    }
  }
  return removed
}

function ensureExitCleanupRegistered() {
  if (exitCleanupRegistered) return
  exitCleanupRegistered = true
  process.once('exit', () => {
    flushStagedHomesOnExit()
  })
}

function parentMatchesBase(entryPath, resolvedBase, realBase) {
  const parent = resolve(dirname(entryPath))
  if (parent === resolvedBase) return true
  if (realBase === null) return false
  try {
    return realpathSync(parent) === realBase
  } catch {
    return false
  }
}

function sweepSingleStagingRoot(resolvedBase, {
  isPidAlive = isProcessAlive,
  getProcessStart,
  cachedStartOf: sharedCachedStartOf,
  rm = rmSync,
  lstat = lstatSync,
  platform = process.platform,
  uid = currentEffectiveUid(),
  requirePosixPrivateMode = false,
} = {}) {
  const rootCheck = requirePosixPrivateMode
    ? classifySafePrivateFallbackRoot(resolvedBase, { platform, uid, lstat })
    : classifySafeOwnedStagedDir(resolvedBase, { platform, uid, lstat })
  if (rootCheck.status !== 'ok') return 0
  let realBase = null
  try {
    realBase = realpathSync(resolvedBase)
  } catch {}

  let removed = 0
  const handledPendingKeys = new Set()
  const handledPendingInodes = new Set()
  for (const [key, entry] of Array.from(pendingCleanupStagedHomes.entries())) {
    try {
      if (!parentMatchesBase(entry.path, resolvedBase, realBase)) continue
      handledPendingKeys.add(entry.key)
      if (entry.realPath !== null) handledPendingKeys.add(entry.realPath)
      if (entry.inodeKey !== null) handledPendingInodes.add(entry.inodeKey)
      const outcome = tryCleanupStagedHomeOnce(entry.path, {
        rm,
        lstat,
        retry: false,
        platform,
        uid,
        expectedInodeKey: entry.inodeKey,
        emptyOnly: entry.hasMarker !== true,
      })
      if (outcome === 'cleaned') removed += 1
      if (outcome === 'cleaned' || outcome === 'missing' || outcome === 'unsafe') {
        cancelPendingRetry(entry)
        if (pendingCleanupStagedHomes.get(key) === entry) pendingCleanupStagedHomes.delete(key)
      }
    } catch {
      // One failing pending entry must never abort sweeping remaining entries.
    }
  }

  let entries
  try {
    entries = readdirSync(resolvedBase)
  } catch {
    return removed
  }
  const cachedStartOf = sharedCachedStartOf ?? (() => {
    const resolveStart = getProcessStart ?? (pid => probeStagedProcessStart(pid, { platform }))
    const startCache = new Map()
    return (pid) => {
      if (startCache.has(pid)) return startCache.get(pid)
      const value = resolveStart(pid)
      startCache.set(pid, value)
      return value
    }
  })()
  for (const name of entries) {
    try {
      const parsed = parseStagedDirName(name)
      if (parsed === null) continue
      const candidate = join(resolvedBase, name)
      const resolvedCandidate = resolve(candidate)
      if (handledPendingKeys.has(resolvedCandidate)) continue
      const candidateCheck = safeLstatClassification(candidate, lstat)
      if (candidateCheck.status !== 'ok') continue
      const { stat } = candidateCheck
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue
      if (isWindowsReparsePointSync(candidate, platform)) continue
      if (isActiveStagedHome(candidate, stat)) continue
      const candidateInode = inodeKeyOf(stat)
      if (candidateInode !== null && handledPendingInodes.has(candidateInode)) continue
      if (uid !== null && typeof stat.uid === 'number' && stat.uid !== uid) continue
      if (!verifyStagedOwnershipMarker(candidate, parsed, { platform, uid, lstat })) continue

      // Active probes belonging to THIS process were already skipped above.
      if (!isProcessProvenDead(parsed.pid, parsed.startTag, { isPidAlive, cachedStartOf })) continue
      const outcome = tryCleanupStagedHomeOnce(candidate, {
        rm,
        lstat,
        retry: false,
        platform,
        uid,
        expectedInodeKey: candidateInode,
        expectedName: parsed,
        requireMarker: true,
      })
      if (outcome === 'cleaned') removed += 1
    } catch {
      // One failing directory entry must never abort sweeping remaining entries.
    }
  }
  return removed
}

function tryRemoveEmptyDeadFallbackRoot(candidate, {
  parsed,
  stat,
  inodeKey,
  isPidAlive,
  cachedStartOf,
  platform,
  uid,
  lstat,
}) {
  if (parsed === null || parsed === undefined) return false
  if (isTrackedFallbackRoot(candidate, stat)) return false
  let realBase = null
  try {
    realBase = realpathSync(candidate)
  } catch {}
  if (hasTrackedStagedHomesUnder(candidate, realBase)) return false
  if (!isProcessProvenDead(parsed.pid, parsed.startTag, { isPidAlive, cachedStartOf })) return false
  const recheck = classifySafePrivateFallbackRoot(candidate, {
    platform,
    uid,
    expectedInodeKey: inodeKey,
    lstat,
  })
  if (recheck.status !== 'ok') return false
  try {
    // Strictly empty-only removal: any foreign or uncleaned entry causes
    // ENOTEMPTY and leaves the directory untouched.
    rmdirSync(candidate)
    return true
  } catch {
    return false
  }
}

// Removes staged Antigravity HOME directories abandoned by an abnormal exit
// (`SIGKILL`, crash, power loss) inside DS Bot's dedicated staging roots.
// When `baseDir` is omitted (startup and default pre-probe sweeps), checks:
// 1. Both fixed defaults (verified private XDG_RUNTIME_DIR root when present
//    AND fixed OS temp root, so switching between XDG and /tmp across restarts
//    never leaves orphans behind).
// 2. Any in-memory tracked private fallback roots for this process.
// 3. Prior process-private mkdtemp fallback roots rediscovered under `tmpBaseDir`
//    (default `os.tmpdir()`), strictly gated on the fallback root naming format,
//    non-symlink / non-reparse-point directory, UID ownership, and POSIX 0o700
//    permissions.
// Never scans arbitrary os.tmpdir() siblings and never deletes on name prefix
// or age alone: every staged HOME candidate must match the strict PID + 16-hex
// nonce naming format, carry a verified ownership marker matching the directory
// name, belong to this UID, and be proven orphaned by process liveness / kernel
// process start identity (never reaping live peers).
export function sweepOrphanStagedAntigravityHomes({
  baseDir,
  tmpBaseDir,
  isPidAlive = isProcessAlive,
  getProcessStart,
  rm = rmSync,
  lstat = lstatSync,
  platform = process.platform,
  uid = currentEffectiveUid(),
  env = process.env,
} = {}) {
  const resolveStart = getProcessStart ?? (pid => probeStagedProcessStart(pid, { platform }))
  const startCache = new Map()
  const cachedStartOf = (pid) => {
    if (startCache.has(pid)) return startCache.get(pid)
    const value = resolveStart(pid)
    startCache.set(pid, value)
    return value
  }
  if (baseDir !== undefined) {
    return sweepSingleStagingRoot(resolve(baseDir), {
      isPidAlive,
      getProcessStart,
      cachedStartOf,
      rm,
      lstat,
      platform,
      uid,
    })
  }

  const leaf = platform !== 'win32' && uid !== null
    ? `${ANTIGRAVITY_STAGED_ROOT_PREFIX}-${uid}`
    : ANTIGRAVITY_STAGED_ROOT_PREFIX
  const fallbackBase = resolve(tmpBaseDir ?? tmpdir())
  let realFallbackBase = null
  try {
    realFallbackBase = realpathSync(fallbackBase)
  } catch {}

  const fixedRoots = new Set()
  const xdg = verifiedPrivateXdgRuntimeDir({ platform, uid, env, lstat })
  if (xdg !== null) fixedRoots.add(resolve(join(xdg, leaf)))
  fixedRoots.add(resolve(join(fallbackBase, leaf)))

  const seenPaths = new Set()
  const seenInodes = new Set()
  let removed = 0

  for (const root of fixedRoots) {
    if (seenPaths.has(root)) continue
    seenPaths.add(root)
    const rootCheck = classifySafeOwnedStagedDir(root, { platform, uid, lstat })
    if (rootCheck.status !== 'ok') continue
    const rootInode = inodeKeyOf(rootCheck.stat)
    if (rootInode !== null) {
      if (seenInodes.has(rootInode)) continue
      seenInodes.add(rootInode)
    }
    removed += sweepSingleStagingRoot(root, {
      isPidAlive,
      getProcessStart,
      cachedStartOf,
      rm,
      lstat,
      platform,
      uid,
    })
  }

  const fallbackCandidates = []
  for (const fallback of privateFallbackStagingRoots.values()) {
    if ((fallback.platform ?? process.platform) !== platform || (fallback.uid ?? null) !== uid) continue
    if (tmpBaseDir !== undefined && !parentMatchesBase(fallback.path, fallbackBase, realFallbackBase)) continue
    const resolvedPath = resolve(fallback.path)
    const check = classifySafePrivateFallbackRoot(resolvedPath, {
      platform,
      uid,
      expectedInodeKey: fallback.inodeKey,
      lstat,
    })
    if (check.status !== 'ok') continue
    fallbackCandidates.push({
      path: resolvedPath,
      parsed: null,
      stat: check.stat,
      inodeKey: inodeKeyOf(check.stat),
      tracked: true,
    })
  }
  for (const discovered of discoverPrivateFallbackStagingRoots(fallbackBase, { platform, uid, lstat })) {
    fallbackCandidates.push({ ...discovered, tracked: false })
  }

  for (const candidate of fallbackCandidates) {
    if (seenPaths.has(candidate.path)) continue
    if (candidate.inodeKey !== null && seenInodes.has(candidate.inodeKey)) continue
    seenPaths.add(candidate.path)
    if (candidate.inodeKey !== null) seenInodes.add(candidate.inodeKey)
    removed += sweepSingleStagingRoot(candidate.path, {
      isPidAlive,
      getProcessStart,
      cachedStartOf,
      rm,
      lstat,
      platform,
      uid,
      requirePosixPrivateMode: true,
    })
    if (!candidate.tracked) {
      tryRemoveEmptyDeadFallbackRoot(candidate.path, {
        parsed: candidate.parsed,
        stat: candidate.stat,
        inodeKey: candidate.inodeKey,
        isPidAlive,
        cachedStartOf,
        platform,
        uid,
        lstat,
      })
    }
  }
  return removed
}

function maybeSweepOrphanStagedHomes(baseDir, {
  isDefaultRoot = false,
  tmpBaseDir,
  platform = process.platform,
  uid = currentEffectiveUid(),
  env = process.env,
  lstat = lstatSync,
  getProcessStart,
} = {}) {
  const resolvedBase = resolve(baseDir)
  const xdgKey = typeof env?.XDG_RUNTIME_DIR === 'string' ? env.XDG_RUNTIME_DIR.trim() : ''
  const key = isDefaultRoot
    ? `default\0${resolve(tmpBaseDir ?? tmpdir())}\0${xdgKey}\0${platform}\0${uid ?? 'none'}`
    : `explicit\0${resolvedBase}`
  const currentTime = Date.now()
  const last = lastOrphanSweepAt.get(key) ?? 0
  if (currentTime - last < ORPHAN_SWEEP_INTERVAL_MS) return
  if (lastOrphanSweepAt.size >= 64) lastOrphanSweepAt.clear()
  lastOrphanSweepAt.set(key, currentTime)
  try {
    if (isDefaultRoot) {
      sweepOrphanStagedAntigravityHomes({ tmpBaseDir, platform, uid, env, lstat, getProcessStart })
    } else {
      sweepOrphanStagedAntigravityHomes({ baseDir: resolvedBase, platform, uid, lstat, getProcessStart })
    }
  } catch {}
}

// Removes every case-spelling of `name` (plus `undefined` holes): Node copies an
// env object verbatim, and POSIX children can receive BOTH `home` and `HOME` at
// once — the survivor Go's os.Getenv picks is then undefined behavior. The staged
// HOME/USERPROFILE pin only means something when no variant can override it.
function dropEnvCaseInsensitive(env, ...names) {
  const uppers = names.map(name => name.toUpperCase())
  for (const key of Object.keys(env)) {
    if (uppers.includes(key.toUpperCase())) delete env[key]
  }
}

export async function probeAntigravityQuota(path, {
  signal,
  timeoutMs = USAGE_TIMEOUT_MS,
  env = {},
  version,
  profileDir,
  readTokenFile,
  cleanupRm,
  cleanupLstat,
  cleanupRetryDelayMs,
  cleanupBackoffBaseMs,
  cleanupBackoffMaxMs,
  stagingBaseDir,
  stagingTmpDir,
  stagingEnv,
  stagingUid,
  stagingLstat,
  platform = process.platform,
  hardenCommand,
  hardenPrincipal,
  winSystemDir,
  loadKoffi,
  getProcessStart,
} = {}) {
  if (latchedUnsupportedAgy.has(path)) {
    return { status: 'unsupported', unsupportedReason: 'version' }
  }
  if (signal?.aborted) {
    return { status: 'error', error: 'probe-failed' }
  }
  let token
  if (profileDir !== undefined) {
    const tokenResult = await stagedAntigravityToken(profileDir, { readTokenFile })
    if (tokenResult.status === 'missing') return { status: 'unsupported', unsupportedReason: 'not-signed-in' }
    if (tokenResult.status !== 'ok') return { status: 'error', error: 'probe-failed' }
    token = tokenResult.bytes
    if (signal?.aborted) {
      token.fill(0)
      return { status: 'error', error: 'probe-failed' }
    }
  }
  let tmpHome
  let activeEntry
  try {
    if (token !== undefined) {
      // From here on the staged tree exists conceptually: staging, hardening,
      // probing and cleanup share this one try/finally, and any staging or ACL
      // failure fails closed without ever writing token bytes into an unhardened
      // directory or masking cleanup in the finally below.
      try {
        const isDefaultRoot = stagingBaseDir === undefined
        const effectiveUid = stagingUid !== undefined ? stagingUid : currentEffectiveUid()
        const resolvedStagingBase = isDefaultRoot
          ? resolveDefaultStagingRoot({
              tmpBaseDir: stagingTmpDir,
              platform,
              uid: effectiveUid,
              env: stagingEnv,
              lstat: stagingLstat,
              getProcessStart,
            })
          : ensureStagingRoot(stagingBaseDir, {
              platform,
              uid: effectiveUid,
              createIfMissing: false,
              enforcePosixPrivateMode: false,
              lstat: stagingLstat,
            })
        maybeSweepOrphanStagedHomes(resolvedStagingBase, {
          isDefaultRoot,
          tmpBaseDir: stagingTmpDir,
          platform,
          uid: effectiveUid,
          env: stagingEnv,
          lstat: stagingLstat,
          getProcessStart,
        })
        const startTag = selfStagedStartTag(platform, getProcessStart)
        const created = createStagedHomeDir(resolvedStagingBase, { pid: process.pid, startTag })
        tmpHome = created.path
        const initialCheck = safeLstatClassification(tmpHome, stagingLstat)
        if (initialCheck.status !== 'ok') {
          try { rmdirSync(tmpHome) } catch {}
          throw initialCheck.error ?? new Error('staged home disappeared')
        }
        const initialStat = initialCheck.stat
        activeEntry = registerActiveStagedHome(tmpHome, initialStat, {
          meta: created.meta,
          platform,
          uid: effectiveUid,
        })
        ensureExitCleanupRegistered()
        await hardenStagedDirectory(tmpHome, {
          platform,
          signal,
          runCommand: hardenCommand,
          resolvePrincipal: hardenPrincipal,
          systemDirProbe: winSystemDir,
          loadKoffi,
        })
        if (signal?.aborted) return { status: 'error', error: 'probe-failed' }
        // Confirm tmpHome was not swapped for a symlink/junction during async ACL hardening.
        const postHardenStat = isSafeOwnedStagedDir(tmpHome, { platform, uid: effectiveUid, lstat: stagingLstat })
        if (postHardenStat === null || postHardenStat.dev !== initialStat.dev || postHardenStat.ino !== initialStat.ino) {
          return { status: 'error', error: 'probe-failed' }
        }
        writeStagedOwnershipMarker(tmpHome, created.meta, { platform })
        activeEntry.hasMarker = true
        const geminiDir = join(tmpHome, '.gemini')
        const stagedDir = join(geminiDir, 'antigravity-cli')
        const stagedTokenPath = join(stagedDir, 'antigravity-oauth-token')
        mkdirSync(geminiDir, { mode: 0o700 })
        mkdirSync(stagedDir, { mode: 0o700 })
        if (platform !== 'win32') {
          chmodSync(geminiDir, 0o700)
          chmodSync(stagedDir, 0o700)
        }
        writeFileSync(stagedTokenPath, token, { mode: 0o600, flag: 'wx' })
        if (platform !== 'win32') {
          chmodSync(stagedTokenPath, 0o600)
        }
      } catch {
        return { status: 'error', error: 'probe-failed' }
      } finally {
        token.fill(0)
      }
    }
    // Keep the default global account free of AGY_CLI_FORCE_FILE_TOKEN_STORAGE so
    // macOS Keychain / Windows Credential Manager sign-ins continue to work; only
    // staged named-profile probes force file-backed token storage inside tmpHome.
    const agyEnv = probeEnv({ ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
    if (tmpHome !== undefined) {
      dropEnvCaseInsensitive(agyEnv, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')
      agyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
      // agy resolves its home through Go's os.UserHomeDir(): $HOME on POSIX,
      // %USERPROFILE% on Windows — and Go even consults %HOMEDRIVE%%HOMEPATH%
      // when USERPROFILE is unset. The staged pin only holds when every spelling
      // of those variables is gone: POSIX children can carry `home` and `HOME`
      // side by side (Node copies the env object verbatim), and Windows'
      // case-insensitive block merges duplicates unpredictably. Strip every
      // case variant first, then write exactly one canonical key. On Windows libuv
      // copies HOMEDRIVE and HOMEPATH from the host whenever they are missing, so
      // they must point at the staged HOME instead of being left out.
      if (platform === 'win32') {
        dropEnvCaseInsensitive(agyEnv, 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH')
        const drive = win32.parse(tmpHome).root.replace(/[\\/]+$/, '')
        agyEnv.USERPROFILE = tmpHome
        agyEnv.HOMEDRIVE = drive
        agyEnv.HOMEPATH = tmpHome.slice(drive.length)
      } else {
        dropEnvCaseInsensitive(agyEnv, 'HOME')
        agyEnv.HOME = tmpHome
      }
    }
    const semver = extractSemver(version)
    const useSubcommand = semver !== '' && satisfies(semver, `>=${AGY_USAGE_SUBCOMMAND_MIN}`)
    const launch = launchOf(path, useSubcommand ? ['usage', '--json'] : ['-p', '/usage', '--output-format', 'json'])
    const result = await runProbeCommand(launch.file, launch.args, {
      signal, timeoutMs, env: agyEnv, spawnOptions: launch.options,
    })
    if (!result.ok) {
      if (result.timedOut) return { status: 'error', error: 'timeout' }
      // Never fall back from an unknown `usage` subcommand to `-p /usage` (could bill a prompt turn).
      if (useSubcommand && looksLikeUnknownCommand(result.stderr)) {
        latchedUnsupportedAgy.add(path)
        return { status: 'unsupported', unsupportedReason: 'version' }
      }
      if (looksLikeSignInError(result.stderr)) return { status: 'unsupported', unsupportedReason: 'not-signed-in' }
      if (looksLikeRateLimitError(result.stderr)) return { status: 'error', error: 'rate-limited' }
      return { status: 'error', error: 'probe-failed' }
    }
    const parsed = parseAntigravityQuotaOutput(result.stdout)
    if (parsed.sawModelTurn) {
      latchedUnsupportedAgy.add(path)
      return { status: 'unsupported', unsupportedReason: 'version' }
    }
    return parsed
  } finally {
    // The staged token copy is a credential: it leaves the filesystem no matter how
    // the probe ended — success, error, timeout, abort or a half-built staging —
    // and a cleanup that itself throws must never overwrite the probe's outcome.
    if (activeEntry !== undefined) {
      if (activeStagedHomes.get(activeEntry.key) === activeEntry) {
        activeStagedHomes.delete(activeEntry.key)
      }
      pendingCleanupStagedHomes.set(activeEntry.key, activeEntry)
      scheduleStagedHomeCleanup(activeEntry, {
        rm: cleanupRm,
        lstat: cleanupLstat,
        retryDelayMs: cleanupRetryDelayMs,
        backoffBaseMs: cleanupBackoffBaseMs,
        backoffMaxMs: cleanupBackoffMaxMs,
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Codex quota parser & probe (reuses live peer or spawns short-lived read-only app-server)

function codexWindowKind(mins, fallback) {
  const duration = typeof mins === 'number' && Number.isFinite(mins) && mins > 0 ? mins : fallback
  if (duration >= MONTHLY_MINS) return 'monthly'
  if (duration >= WEEKLY_MINS) return 'weekly'
  if (duration === 300) return '5h'
  if (duration >= 1_440 && duration % 1_440 === 0) return `${duration / 1_440}d`
  if (duration >= 60) return `${Math.round(duration / 60)}h`
  return `${Math.round(duration)}m`
}

export function parseCodexRateLimits(payload, { source = 'rpc', ignoreNonMain = false } = {}) {
  if (payload === undefined || payload === null || typeof payload !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  const snapshot = payload.rateLimitsByLimitId?.codex ?? payload.rateLimits ?? payload
  if (snapshot === undefined || snapshot === null || typeof snapshot !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  // Model-specific sub-limits (e.g. codex_bengalfox) must not replace the main Codex allowance.
  if (snapshot.limitId && snapshot.limitId !== 'codex') {
    if (ignoreNonMain) return null
    return { status: 'ok', groups: [], ...(textOrNull(snapshot.planType) ? { planType: textOrNull(snapshot.planType) } : {}), source }
  }
  const planType = textOrNull(snapshot.planType)
  const isMonthlyPlan = planType === 'free' || planType === 'go'
  const windows = []
  const seen = new Set()
  const addWindow = (raw, fallbackMins, label = null) => {
    if (raw === undefined || raw === null || typeof raw !== 'object') return
    if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return
    const window = codexWindowKind(raw.windowDurationMins, fallbackMins)
    const key = `${window}:${label ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    windows.push({
      window,
      ...(label !== null ? { label } : {}),
      remainingFraction: clamp01(1 - raw.usedPercent / 100),
      resetAt: resetTimeEpoch(raw.resetsAt),
      disabled: false,
    })
  }
  addWindow(snapshot.primary, isMonthlyPlan ? MONTHLY_MINS : 300)
  addWindow(snapshot.secondary, WEEKLY_MINS)
  if (snapshot.individualLimit && typeof snapshot.individualLimit.remainingPercent === 'number' && Number.isFinite(snapshot.individualLimit.remainingPercent)) {
    const remaining = clamp01(snapshot.individualLimit.remainingPercent / 100)
    if (windows.length === 0) {
      windows.push({
        window: 'monthly',
        remainingFraction: remaining,
        resetAt: resetTimeEpoch(snapshot.individualLimit.resetsAt),
        disabled: false,
      })
    }
  }
  const groups = windows.length > 0 ? [{ label: null, description: null, windows }] : []
  return {
    status: 'ok',
    groups,
    ...(planType !== null ? { planType } : {}),
    source,
  }
}

export async function probeCodexQuota(path, {
  signal,
  timeoutMs = CODEX_INIT_TIMEOUT_MS,
  rpcTimeoutMs = CODEX_RPC_TIMEOUT_MS,
  env = {},
  readLive,
  args = ['-c', 'approval_policy=never', '-c', 'features.plugins=false', 'app-server', '--listen', 'stdio://'],
} = {}) {
  if (signal?.aborted) return { status: 'error', error: 'probe-failed' }
  if (typeof readLive === 'function') {
    try {
      const live = await readLive(signal)
      if (live !== undefined && live !== null) {
        const parsed = parseCodexRateLimits(live, { source: 'rpc' })
        if (parsed?.status === 'ok') return parsed
      }
    } catch (error) {
      if (signal?.aborted) return { status: 'error', error: 'probe-failed' }
      const message = error?.message ?? String(error ?? '')
      if (looksLikeApiKeyError(message)) return { status: 'unsupported', unsupportedReason: 'api-key' }
      if (looksLikeSignInError(message)) return { status: 'unsupported', unsupportedReason: 'not-signed-in' }
      if (looksLikeRateLimitError(message)) return { status: 'error', error: 'rate-limited' }
    }
  }

  let launch
  try {
    launch = launchOf(path, args)
  } catch {
    return { status: 'error', error: 'probe-failed' }
  }
  const processGroup = process.platform !== 'win32'
  let child
  try {
    child = spawn(launch.file, launch.args, {
      ...launch.options,
      cwd: tmpdir(),
      env: probeEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: processGroup,
    })
  } catch {
    return { status: 'error', error: 'probe-failed' }
  }

  return new Promise((resolve) => {
    let settled = false
    let buffer = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let timer
    let rateLimitsId = null
    const decoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      void terminateAndWait(child, { processGroup }).then(() => resolve(result))
    }

    const armTimer = (ms) => {
      clearTimeout(timer)
      timer = setTimeout(() => settle({ status: 'error', error: 'timeout' }), ms)
      timer.unref?.()
    }

    const onAbort = () => settle({ status: 'error', error: 'probe-failed' })
    signal?.addEventListener('abort', onAbort, { once: true })
    armTimer(timeoutMs)

    const send = (payload) => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch {
        settle({ status: 'error', error: 'probe-failed' })
      }
    }

    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk) => {
      if (settled || stderrBytes >= 32 * 1024) return
      stderrBytes += chunk.length
      stderr += stderrDecoder.write(chunk)
    })
    child.stdout.on('data', (chunk) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_STREAM_BYTES) {
        settle({ status: 'error', error: 'invalid-response' })
        return
      }
      buffer += decoder.write(chunk)
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.id === 1) {
          armTimer(rpcTimeoutMs)
          send({ jsonrpc: '2.0', method: 'initialized', params: {} })
          rateLimitsId = 2
          send({ jsonrpc: '2.0', id: rateLimitsId, method: 'account/rateLimits/read', params: {} })
          continue
        }
        if (rateLimitsId !== null && message.id === rateLimitsId) {
          if (message.error) {
            const msg = `${message.error.message ?? ''} ${stderr}`
            if (looksLikeApiKeyError(msg)) settle({ status: 'unsupported', unsupportedReason: 'api-key' })
            else if (looksLikeSignInError(msg)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
            else if (looksLikeRateLimitError(msg)) settle({ status: 'error', error: 'rate-limited' })
            else if (message.error.code === -32601) settle({ status: 'unsupported', unsupportedReason: 'version' })
            else settle({ status: 'error', error: 'probe-failed' })
            return
          }
          settle(parseCodexRateLimits(message.result, { source: 'rpc' }))
          return
        }
      }
    })
    child.once('error', () => settle({ status: 'error', error: 'probe-failed' }))
    child.once('close', () => {
      if (settled) return
      if (looksLikeApiKeyError(stderr)) settle({ status: 'unsupported', unsupportedReason: 'api-key' })
      else if (looksLikeSignInError(stderr)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
      else if (looksLikeRateLimitError(stderr)) settle({ status: 'error', error: 'rate-limited' })
      else settle({ status: 'error', error: 'probe-failed' })
    })

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'ds-bot', title: null, version: '1' } } })
  })
}

// ---------------------------------------------------------------------------
// Claude Code quota parser & probe (control_request `get_usage` + live `rate_limit_event`)

function ratioPercent(used, limit) {
  if (typeof used !== 'number' || typeof limit !== 'number' || !Number.isFinite(used) || !Number.isFinite(limit) || used < 0 || limit <= 0) {
    return null
  }
  return (used / limit) * 100
}

const CLAUDE_RATE_LIMIT_TYPES = {
  five_hour: { window: '5h', label: null },
  seven_day: { window: 'weekly', label: null },
  seven_day_opus: { window: 'weekly', label: 'Opus' },
  seven_day_sonnet: { window: 'weekly', label: 'Sonnet' },
  seven_day_oauth_apps: { window: 'weekly', label: 'OAuth apps' },
  seven_day_overage_included: { window: 'weekly', label: 'Overage' },
  overage: { window: 'weekly', label: 'Overage' },
}

export function parseClaudeUsageResponse(response, { source = 'cli' } = {}) {
  if (response === undefined || response === null || typeof response !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  if (response.rate_limits_available === false) {
    return { status: 'unsupported', unsupportedReason: 'api-key' }
  }
  const limits = response.rate_limits
  // Claude schema permits `rate_limits: null` when available before a turn populates headers.
  if (limits === null) {
    return { status: 'ok', groups: [], source }
  }
  if (limits === undefined || typeof limits !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  const windows = []
  const seen = new Set()
  const addWindow = (window, entry, label = null) => {
    if (entry === undefined || entry === null || typeof entry !== 'object') return
    if (typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) return
    const key = `${window}:${label ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    windows.push({
      window,
      ...(label !== null ? { label } : {}),
      remainingFraction: clamp01(1 - entry.utilization / 100),
      resetAt: resetTimeEpoch(entry.resets_at ?? entry.resetsAt),
      disabled: false,
    })
  }
  addWindow('5h', limits.five_hour)
  addWindow('weekly', limits.seven_day)
  addWindow('weekly', limits.seven_day_opus, 'Opus')
  addWindow('weekly', limits.seven_day_sonnet, 'Sonnet')
  addWindow('weekly', limits.seven_day_oauth_apps, 'OAuth apps')
  addWindow('weekly', limits.overage, 'Overage')
  if (Array.isArray(limits.model_scoped)) {
    for (const scoped of limits.model_scoped) {
      const displayName = textOrNull(scoped?.display_name)
      if (displayName === null) continue
      addWindow('weekly', scoped, displayName)
    }
  }
  let spendPct = null
  const spend = limits.spend
  if (spend?.enabled === true && spend.used && spend.limit
    && textOrNull(spend.used.currency) !== null
    && spend.used.currency === spend.limit.currency
    && spend.used.exponent === spend.limit.exponent) {
    spendPct = ratioPercent(spend.used.amount_minor, spend.limit.amount_minor)
  }
  if (spendPct === null && limits.extra_usage?.is_enabled === true) {
    spendPct = ratioPercent(limits.extra_usage.used_credits, limits.extra_usage.monthly_limit)
      ?? (typeof limits.extra_usage.utilization === 'number' && Number.isFinite(limits.extra_usage.utilization) ? limits.extra_usage.utilization : null)
  }
  if (spendPct !== null) {
    windows.push({
      window: 'monthly',
      label: 'Monthly spend',
      remainingFraction: clamp01(1 - spendPct / 100),
      resetAt: null,
      disabled: false,
    })
  }
  const groups = windows.length > 0 ? [{ label: null, description: null, windows }] : []
  return { status: 'ok', groups, source }
}

function parseClaudeLiveEntry(entry) {
  if (entry === undefined || entry === null || typeof entry !== 'object') return null
  const rawType = entry.rateLimitType ?? entry.rate_limit_type ?? entry.type ?? entry.window
  const mapped = typeof rawType === 'string' && Object.hasOwn(CLAUDE_RATE_LIMIT_TYPES, rawType)
    ? CLAUDE_RATE_LIMIT_TYPES[rawType]
    : null
  if (mapped === null) return null
  if (typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) return null
  // Stream utilization is 0..1, whereas some structured payloads report 0..100.
  const fractionUsed = entry.utilization > 1 ? entry.utilization / 100 : entry.utilization
  const customLabel = textOrNull(entry.displayName ?? entry.display_name ?? entry.label) ?? mapped.label
  return {
    window: mapped.window,
    ...(customLabel !== null ? { label: customLabel } : {}),
    remainingFraction: clamp01(1 - fractionUsed),
    resetAt: resetTimeEpoch(entry.resetsAt ?? entry.resets_at),
    disabled: false,
  }
}

// Handles both top-level `rate_limit_info` fields and Team/Enterprise `unifiedWindows` entries.
export function parseClaudeRateLimitEvent(info) {
  if (info === undefined || info === null || typeof info !== 'object') return null
  const windows = []
  const seen = new Set()
  const push = (parsed) => {
    if (parsed === null) return
    const key = `${parsed.window}:${parsed.label ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    windows.push(parsed)
  }
  const unified = info.unifiedWindows ?? info.unified_windows
  if (Array.isArray(unified)) {
    for (const item of unified) push(parseClaudeLiveEntry(item))
  } else if (unified !== undefined && unified !== null && typeof unified === 'object') {
    for (const [key, item] of Object.entries(unified)) {
      if (item !== null && typeof item === 'object') {
        push(parseClaudeLiveEntry({ rateLimitType: key, ...item }))
      }
    }
  }
  push(parseClaudeLiveEntry(info))
  return windows.length > 0 ? windows : null
}

export async function probeClaudeQuota(path, {
  signal,
  timeoutMs = CLAUDE_TIMEOUT_MS,
  env = {},
  args = CLAUDE_READ_ONLY_ARGS,
  cwd = tmpdir(),
} = {}) {
  if (signal?.aborted) return { status: 'error', error: 'probe-failed' }
  let launch
  try {
    launch = launchOf(path, args)
  } catch {
    return { status: 'error', error: 'probe-failed' }
  }
  const processGroup = process.platform !== 'win32'
  let child
  try {
    child = spawn(launch.file, launch.args, {
      ...launch.options,
      cwd,
      env: probeEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: processGroup,
    })
  } catch {
    return { status: 'error', error: 'probe-failed' }
  }

  return new Promise((resolve) => {
    let settled = false
    let buffer = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let usageRequested = false
    const decoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      void terminateAndWait(child, { processGroup }).then(() => resolve(result))
    }

    const onAbort = () => settle({ status: 'error', error: 'probe-failed' })
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => settle({ status: 'error', error: 'timeout' }), timeoutMs)
    timer.unref?.()

    const send = (payload) => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch {
        settle({ status: 'error', error: 'probe-failed' })
      }
    }

    const requestUsage = () => {
      if (usageRequested || settled) return
      usageRequested = true
      send({
        type: 'control_request',
        request_id: 'usage-1',
        request: { subtype: 'get_usage', skip_behaviors: true },
      })
    }

    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk) => {
      if (settled || stderrBytes >= 32 * 1024) return
      stderrBytes += chunk.length
      stderr += stderrDecoder.write(chunk)
    })
    child.stdout.on('data', (chunk) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_STREAM_BYTES) {
        settle({ status: 'error', error: 'invalid-response' })
        return
      }
      buffer += decoder.write(chunk)
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let event
        try { event = JSON.parse(line) } catch { continue }
        if (event?.type === 'control_response') {
          const resp = event.response ?? {}
          if (resp.request_id === 'init-1') {
            if (resp.subtype === 'error') {
              const msg = `${resp.error ?? ''} ${stderr}`
              if (looksLikeSignInError(msg)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
              else settle({ status: 'unsupported', unsupportedReason: 'version' })
              return
            }
            requestUsage()
            continue
          }
          if (resp.request_id === 'usage-1') {
            if (resp.subtype === 'error') {
              const msg = `${resp.error ?? ''} ${stderr}`
              if (looksLikeApiKeyError(msg)) settle({ status: 'unsupported', unsupportedReason: 'api-key' })
              else if (looksLikeSignInError(msg)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
              else if (looksLikeRateLimitError(msg)) settle({ status: 'error', error: 'rate-limited' })
              else if (/unknown|unsupported|invalid|subtype/i.test(msg)) settle({ status: 'unsupported', unsupportedReason: 'version' })
              else settle({ status: 'error', error: 'probe-failed' })
              return
            }
            settle(parseClaudeUsageResponse(resp.response ?? resp, { source: 'cli' }))
            return
          }
        }
      }
    })
    child.once('error', () => settle({ status: 'error', error: 'probe-failed' }))
    child.once('close', () => {
      if (settled) return
      if (looksLikeApiKeyError(stderr)) settle({ status: 'unsupported', unsupportedReason: 'api-key' })
      else if (looksLikeSignInError(stderr)) settle({ status: 'unsupported', unsupportedReason: 'not-signed-in' })
      else if (looksLikeRateLimitError(stderr)) settle({ status: 'error', error: 'rate-limited' })
      else settle({ status: 'error', error: 'probe-failed' })
    })

    send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } })
  })
}

// ---------------------------------------------------------------------------
// Grok CLI quota parser & probe (`grok usage --json`)

function parseMoneyNumber(value) {
  const raw = typeof value === 'object' && value !== null ? value.val : value
  const num = typeof raw === 'string' ? Number.parseFloat(raw) : raw
  return typeof num === 'number' && Number.isFinite(num) ? num : null
}

export function parseGrokUsagePayload(stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { status: 'error', error: 'invalid-response' }
  }
  if (parsed === null || typeof parsed !== 'object') {
    return { status: 'error', error: 'invalid-response' }
  }
  const config = parsed.config ?? parsed
  const windows = []
  const periodEnd = resetTimeEpoch(config.currentPeriod?.end ?? config.billingPeriodEnd ?? config.resetAt ?? config.reset_time)
  const usedPercent = typeof config.creditUsagePercent === 'number' && Number.isFinite(config.creditUsagePercent)
    ? config.creditUsagePercent
    : typeof config.usedPercent === 'number' && Number.isFinite(config.usedPercent)
      ? config.usedPercent
      : null
  if (usedPercent !== null) {
    const isMonthly = /month/i.test(String(config.currentPeriod?.type ?? ''))
    windows.push({
      window: isMonthly ? 'monthly' : 'weekly',
      remainingFraction: clamp01(1 - usedPercent / 100),
      resetAt: periodEnd,
      disabled: false,
    })
  } else {
    const limit = parseMoneyNumber(config.monthlyLimit)
    const used = parseMoneyNumber(config.used)
    if (limit !== null && used !== null && limit > 0) {
      windows.push({
        window: 'monthly',
        remainingFraction: clamp01(1 - used / limit),
        resetAt: periodEnd,
        disabled: false,
      })
    }
  }
  if (windows.length === 0 && Array.isArray(config.windows)) {
    for (const item of config.windows) {
      const window = textOrNull(item?.window) ?? textOrNull(item?.name)
      if (window === null) continue
      const remaining = typeof item.remainingFraction === 'number'
        ? clamp01(item.remainingFraction)
        : typeof item.remaining_fraction === 'number'
          ? clamp01(item.remaining_fraction)
          : typeof item.usedPercent === 'number'
            ? clamp01(1 - item.usedPercent / 100)
            : null
      windows.push({
        window,
        remainingFraction: remaining,
        resetAt: resetTimeEpoch(item.resetAt ?? item.reset_time ?? item.resetsAt),
        disabled: item.disabled === true,
      })
    }
  }
  if (windows.length === 0) return { status: 'error', error: 'invalid-response' }
  const planType = textOrNull(config.subscriptionTier ?? config.planType)
  return {
    status: 'ok',
    groups: [{ label: null, description: null, windows }],
    ...(planType !== null ? { planType } : {}),
    source: 'cli',
  }
}

function hasInvalidPathChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0 || code === 10 || code === 13) return true
  }
  return false
}

function prepareGrokSocketPath(socketDir) {
  if (typeof socketDir !== 'string' || socketDir.trim() === '' || hasInvalidPathChars(socketDir)) {
    return null
  }
  let stat
  try {
    stat = lstatSync(socketDir)
  } catch (error) {
    if (error?.code !== 'ENOENT') return null
  }
  if (stat === undefined) {
    try {
      mkdirSync(socketDir, { recursive: true, mode: 0o700 })
      stat = lstatSync(socketDir)
    } catch {
      return null
    }
  }
  if (!stat.isDirectory()) return null
  if (process.platform !== 'win32') {
    if ((stat.mode & 0o077) !== 0) return null
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined && stat.uid !== uid) return null
  }
  try { chmodSync(socketDir, 0o700) } catch {}
  return join(socketDir, 'leader.sock')
}

export async function probeGrokQuota(path, { signal, timeoutMs = GROK_TIMEOUT_MS, env = {}, socketDir } = {}) {
  if (latchedUnsupportedGrok.has(path)) {
    return { status: 'unsupported', unsupportedReason: 'version' }
  }
  const args = ['usage']
  if (socketDir !== undefined && socketDir !== null) {
    const socketPath = prepareGrokSocketPath(socketDir)
    if (socketPath === null) return { status: 'error', error: 'probe-failed' }
    args.push('--leader-socket', socketPath)
  }
  args.push('--json')
  const launch = launchOf(path, args)
  const result = await runProbeCommand(launch.file, launch.args, {
    signal, timeoutMs, env: probeEnv(env), spawnOptions: launch.options,
  })
  if (!result.ok) {
    if (result.timedOut) return { status: 'error', error: 'timeout' }
    if (looksLikeUnknownCommand(result.stderr)) {
      // Only latch process-wide when probing the default global CLI without profile flags.
      if (socketDir === undefined || socketDir === null) latchedUnsupportedGrok.add(path)
      return { status: 'unsupported', unsupportedReason: 'version' }
    }
    if (looksLikeSignInError(result.stderr)) return { status: 'unsupported', unsupportedReason: 'not-signed-in' }
    if (looksLikeRateLimitError(result.stderr)) return { status: 'error', error: 'rate-limited' }
    return { status: 'error', error: 'probe-failed' }
  }
  return parseGrokUsagePayload(result.stdout)
}

// ---------------------------------------------------------------------------
// Normalized quota view + single-flight cache with keep-last-good & backoff

const quotaView = (result, fetchedAt = null, extras = {}) => ({
  status: result.status,
  fetchedAt,
  groups: result.groups ?? [],
  unsupportedReason: result.unsupportedReason ?? null,
  error: result.error ?? null,
  ...(result.planType ? { planType: result.planType } : {}),
  ...(extras.stale ? { stale: true, staleError: extras.staleError ?? null } : {}),
  ...(extras.source ?? result.source ? { source: extras.source ?? result.source } : {}),
})

export const unsupportedQuota = unsupportedReason => quotaView({ status: 'unsupported', unsupportedReason })

export class QuotaProbes {
  constructor(now = Date.now) {
    this.now = now
    this.cache = new Map()      // route -> { checkedAt, retryAt, view }
    this.lastGood = new Map()   // route -> { fetchedAt, groups, planType, source }
    this.failureStreak = new Map()
    this.inFlight = new Map()
  }

  // Returns the latest cached snapshot without starting a probe.
  peek(route) {
    return this.cache.get(route)?.view ?? null
  }

  // Merges live-streamed rate-limit windows from an active Codex/Claude session
  // directly into the cache at zero probe cost.
  ingestLive(route, windows, { planType = null } = {}) {
    if (!route || !Array.isArray(windows) || windows.length === 0) return null
    const checkedAt = this.now()
    const prev = this.lastGood.get(route)
    const mergedWindows = [...(prev?.groups?.[0]?.windows ?? [])]
    for (const incoming of windows) {
      const idx = mergedWindows.findIndex(w => w.window === incoming.window && (w.label ?? null) === (incoming.label ?? null))
      if (idx === -1) mergedWindows.push(incoming)
      else mergedWindows[idx] = incoming
    }
    const groups = [{ label: null, description: null, windows: mergedWindows }]
    const resolvedPlan = planType ?? prev?.planType ?? null
    const good = { fetchedAt: checkedAt, groups, planType: resolvedPlan, source: 'live' }
    this.lastGood.set(route, good)
    this.failureStreak.delete(route)
    const view = quotaView({ status: 'ok', groups, planType: resolvedPlan, source: 'live' }, checkedAt)
    this.cache.set(route, { checkedAt, retryAt: checkedAt + QUOTA_TTL_MS, view })
    return view
  }

  read(route, { refresh = false, probe }) {
    const pending = this.inFlight.get(route)
    if (pending !== undefined) return pending.promise
    const cached = this.cache.get(route)
    const now = this.now()
    if (!refresh && cached !== undefined && now < cached.retryAt) {
      return cached.view
    }

    const controller = new AbortController()
    const { signal } = controller
    const promise = Promise.resolve()
      .then(() => probe(signal))
      .catch(() => ({ status: 'error', error: 'probe-failed' }))
      .then((result) => {
        if (signal.aborted) {
          const good = this.lastGood.get(route)
          return good
            ? quotaView({ status: 'ok', groups: good.groups, planType: good.planType, source: good.source }, good.fetchedAt, { stale: true, staleError: 'probe-failed' })
            : quotaView({ status: 'error', error: 'probe-failed' })
        }
        const checkedAt = this.now()
        if (result.status === 'ok') {
          this.failureStreak.delete(route)
          const good = {
            fetchedAt: checkedAt,
            groups: result.groups ?? [],
            planType: result.planType ?? null,
            source: result.source ?? null,
          }
          this.lastGood.set(route, good)
          const view = quotaView(result, checkedAt)
          this.cache.set(route, { checkedAt, retryAt: checkedAt + QUOTA_TTL_MS, view })
          return view
        }
        if (result.status === 'unsupported') {
          this.failureStreak.delete(route)
          const ttl = result.unsupportedReason === 'version' || result.unsupportedReason === 'api-key'
            ? UNSUPPORTED_TTL_MS
            : QUOTA_TTL_MS
          // Preserve live-ingested session readings (e.g. Claude Team/Enterprise where `get_usage`
          // reports `rate_limits_available: false` while real turns stream `rate_limit_event`).
          const good = this.lastGood.get(route)
          if (good?.source === 'live' && result.unsupportedReason === 'api-key') {
            const view = quotaView({ status: 'ok', groups: good.groups, planType: good.planType, source: good.source }, good.fetchedAt)
            this.cache.set(route, { checkedAt, retryAt: checkedAt + ttl, view })
            return view
          }
          this.lastGood.delete(route)
          const view = quotaView(result, null)
          this.cache.set(route, { checkedAt, retryAt: checkedAt + ttl, view })
          return view
        }
        // Transient error: apply exponential backoff and keep the last good reading visible.
        const streak = (this.failureStreak.get(route) ?? 0) + 1
        this.failureStreak.set(route, streak)
        const baseBackoff = result.error === 'rate-limited' ? RATE_LIMIT_BACKOFF_MS : ERROR_BACKOFF_BASE_MS
        const backoffMs = Math.min(baseBackoff * (2 ** Math.min(streak - 1, 4)), ERROR_BACKOFF_MAX_MS)
        const good = this.lastGood.get(route)
        const view = good !== undefined
          ? quotaView(
              { status: 'ok', groups: good.groups, planType: good.planType, source: good.source },
              good.fetchedAt,
              { stale: true, staleError: result.error ?? 'probe-failed' },
            )
          : quotaView(result, null)
        this.cache.set(route, { checkedAt, retryAt: checkedAt + backoffMs, view })
        return view
      })
      .finally(() => {
        if (this.inFlight.get(route)?.controller === controller) this.inFlight.delete(route)
      })
    this.inFlight.set(route, { controller, promise })
    return promise
  }

  invalidate(route, { dropLastGood = true } = {}) {
    this.cache.delete(route)
    this.failureStreak.delete(route)
    if (dropLastGood) this.lastGood.delete(route)
    const pending = this.inFlight.get(route)
    if (pending !== undefined) {
      this.inFlight.delete(route)
      pending.controller.abort()
    }
  }

  async dispose() {
    this.cache.clear()
    this.lastGood.clear()
    this.failureStreak.clear()
    const pending = [...this.inFlight.values()]
    this.inFlight.clear()
    for (const { controller } of pending) controller.abort()
    await Promise.all(pending.map(({ promise }) => promise))
  }
}
