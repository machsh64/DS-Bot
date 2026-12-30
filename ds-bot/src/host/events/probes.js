// External polling Watch engines driven by the unified Watch store (`router`):
//   - `github` : ETag 304 zero-quota polling for `pr_ci`, `pr_review`, `pr_state`, `issues`, `events`
//   - `http`   : SSRF-hardened (`ssrf.js`) `health`, `change`, `both`, and `rss` (RSS/Atom) polling
//   - `folder` : Local directory snapshot diffing with strict host/DSH/private-Bot/symlink fences
//   - `mail`   : Reuses existing mail connector (`mail_search`) with `offFor` and graceful degradation
//
// Invariants:
//   - Only the lock-holding host (`rt.readOnly?.() === undefined`) schedules or executes polls.
//   - First poll establishes baseline without flooding historical state.
//   - Runtime state (`<home>/events/runtime/<watchId>.json`) commits ONLY after `onEvent` succeeds.
//   - 401/403 auth errors or consecutive failures pause the Watch (`status: 'error'`) instead of spinning.
import { createHash } from 'node:crypto'
import {
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs'
import {
  lstat as lstatAsync,
  open as openAsync,
  readdir as readdirAsync,
  realpath as realpathAsync,
  stat as statAsync,
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { within } from '../folders.js'
import { getsThrough } from './only.js'
import { foldHostPath, pathsOverlap, realOrResolve, redactUrlForBot, sameHostPath, writeJsonAtomic } from './router.js'
import { assertSafeProbeUrl, fetchSafeProbe, readBoundedText } from './ssrf.js'

export const EXTERNAL_WATCH_KINDS = new Set(['github', 'http', 'folder', 'mail'])
export const GITHUB_WATCH_MODES = new Set(['pr_ci', 'pr_review', 'pr_state', 'issues', 'events'])
const HTTP_METHODS = new Set(['GET', 'HEAD'])
const HTTP_MODES = new Set(['health', 'change', 'both', 'rss'])
const FORBIDDEN_CUSTOM_HEADERS = new Set(['authorization', 'cookie', 'host', 'proxy-authorization'])

const DEFAULT_INTERVALS = {
  github: 90,
  http: 60,
  folder: 15,
  mail: 120,
}
const MIN_INTERVAL_SEC = 5
const MAX_INTERVAL_SEC = 86_400
const DEFAULT_MAX_PRS = 15
const MAX_PRS_CAP = 30
const DEFAULT_MAX_BODY_BYTES = 256 * 1024
const MAX_ALLOWED_BODY_BYTES = 2 * 1024 * 1024
const DEFAULT_FETCH_TIMEOUT_MS = 15_000
const MAX_CONSECUTIVE_ERRORS = 5
const SEEN_CAP = 2_000
const ISSUES_PAGE = 30
// How often issues set aside are asked for again. Without a token GitHub answers 60 times an hour.
const ISSUES_AGAIN_MS = 10 * 60_000
const TRACKED_PRS_CAP = 200
const DEFAULT_MAX_PR_STATE_OVERFLOW_CHECKS = 10
const DEFAULT_FOLDER_MAX_DEPTH = 6
const MAX_FOLDER_DEPTH = 12
const DEFAULT_FOLDER_MAX_FILES = 2_000
const MAX_FOLDER_FILES = 10_000
const DEFAULT_FOLDER_MAX_VISITED = 20_000
const MAX_FOLDER_VISITED = 100_000
const DEFAULT_FOLDER_MAX_WALK_MS = 2_000
const MAX_FOLDER_WALK_MS = 15_000
const FOLDER_WALK_YIELD_EVERY = 32
const DEFAULT_MAX_CONCURRENT_PROBES = 8
const DEFAULT_FOLDER_IGNORES = new Set(['.git', 'node_modules', '.DS_Store', '.svn', '.hg'])

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const forbidden = message => Object.assign(new Error(message), { code: 'bot/refused' })
const sha256 = text => createHash('sha256').update(String(text ?? '')).digest('hex')

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function valuesOf(collection) {
  if (Array.isArray(collection)) return collection
  if (collection && typeof collection === 'object') return Object.values(collection)
  return []
}

function defaultRuntimeState() {
  return {
    baselined: false,
    lastRunAt: 0,
    lastOkAt: 0,
    lastError: null,
    errorCount: 0,
    backoffUntilMs: 0,
    pausedReason: null,
    changeSeq: 0,
    etags: {},
    trackedPrs: {},
    prCi: {},
    seenReviewIds: [],
    seenIssueIds: [],
    seenEventIds: [],
    etag: null,
    lastModified: null,
    lastStatus: null,
    lastHealthy: null,
    lastHash: null,
    seenRssIds: [],
    folderSnapshot: null,
    folderAt: 0,
    seenMailUids: [],
    selfActor: null,
  }
}

export function normalizeCheckRunsRollup(checkRuns) {
  const list = Array.isArray(checkRuns) ? checkRuns : []
  if (list.length === 0) {
    return { state: 'none', total: 0, passed: 0, pending: 0, failed: [] }
  }
  const latestByName = new Map()
  for (const run of list) {
    if (!run || typeof run !== 'object') continue
    const name = String(run.name ?? run.id ?? 'check')
    const prev = latestByName.get(name)
    if (!prev || Number(run.id ?? 0) >= Number(prev.id ?? 0)) {
      latestByName.set(name, run)
    }
  }
  let passed = 0
  let pending = 0
  const failed = []
  for (const run of latestByName.values()) {
    const status = String(run.status ?? '').toLowerCase()
    const conclusion = String(run.conclusion ?? '').toLowerCase()
    if (status !== 'completed') {
      pending += 1
    } else if (conclusion === 'success' || conclusion === 'neutral' || conclusion === 'skipped') {
      passed += 1
    } else {
      failed.push({
        name: String(run.name ?? 'check'),
        conclusion: conclusion || 'failure',
        url: String(run.html_url ?? run.details_url ?? ''),
      })
    }
  }
  failed.sort((a, b) => a.name.localeCompare(b.name))
  const total = latestByName.size
  let state = 'passing'
  if (failed.length > 0) state = 'failing'
  else if (pending > 0) state = 'pending'
  return { state, total, passed, pending, failed }
}

export function normalizeCommitStatusRollup(statusObj) {
  const rawState = String(statusObj?.state ?? '').toLowerCase()
  const statuses = Array.isArray(statusObj?.statuses) ? statusObj.statuses : []
  if (statuses.length === 0) return { state: 'none', total: 0, passed: 0, pending: 0, failed: [] }
  let passed = 0
  let pending = 0
  const failed = []
  for (const st of statuses) {
    const s = String(st?.state ?? '').toLowerCase()
    if (s === 'success') passed += 1
    else if (s === 'pending') pending += 1
    else failed.push({ name: String(st?.context ?? 'status'), conclusion: s || 'failure', url: String(st?.target_url ?? '') })
  }
  failed.sort((a, b) => a.name.localeCompare(b.name))
  const state = failed.length > 0 || rawState === 'failure' || rawState === 'error'
    ? 'failing'
    : (pending > 0 || rawState === 'pending' ? 'pending' : 'passing')
  return { state, total: statuses.length, passed, pending, failed }
}

function decodeXmlEntities(text) {
  return String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function extractXmlTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i')
  const m = re.exec(block)
  return m ? decodeXmlEntities(m[1]) : ''
}

function extractAtomLink(block) {
  const hrefMatch = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*>/i.exec(block)
  if (hrefMatch) return hrefMatch[1].trim()
  return extractXmlTag(block, 'link')
}

export function parseFeedItems(xml) {
  const text = String(xml ?? '')
  const items = []
  const rssRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi
  let m
  while ((m = rssRe.exec(text)) !== null && items.length < 100) {
    const block = m[1]
    const title = extractXmlTag(block, 'title')
    const link = extractXmlTag(block, 'link')
    const guid = extractXmlTag(block, 'guid')
    const summary = extractXmlTag(block, 'description') || extractXmlTag(block, 'content:encoded')
    const published = extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date')
    const id = guid || link || sha256(`${title}|${published}`).slice(0, 24)
    if (!id && !title) continue
    items.push({ id, title: title || (link ? redactUrlForBot(link) : 'RSS item'), link, summary: summary.slice(0, 1000), published })
  }
  if (items.length > 0) return items

  const atomRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
  while ((m = atomRe.exec(text)) !== null && items.length < 100) {
    const block = m[1]
    const title = extractXmlTag(block, 'title')
    const link = extractAtomLink(block)
    const idTag = extractXmlTag(block, 'id')
    const summary = extractXmlTag(block, 'summary') || extractXmlTag(block, 'content')
    const published = extractXmlTag(block, 'published') || extractXmlTag(block, 'updated')
    const id = idTag || link || sha256(`${title}|${published}`).slice(0, 24)
    if (!id && !title) continue
    items.push({ id, title: title || (link ? redactUrlForBot(link) : 'Atom entry'), link, summary: summary.slice(0, 1000), published })
  }
  return items
}

function computeRateLimitBackoffMs(res, nowMs) {
  const retryAfter = Number(res.headers?.get?.('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(3_600_000, Math.max(5_000, retryAfter * 1000))
  }
  const resetEpoch = Number(res.headers?.get?.('x-ratelimit-reset'))
  if (Number.isFinite(resetEpoch) && resetEpoch > 0) {
    const delta = resetEpoch * 1000 - nowMs + 2_000
    if (delta > 0) return Math.min(3_600_000, Math.max(10_000, delta))
  }
  return 60_000
}

export function createProbeRunner(rt, router, { leaseFence, onEvent, onPausedTrailingEvent, onPauseAlert } = {}) {
  const dir = join(rt.home, 'events')
  const runtimeDir = join(dir, 'runtime')

  const timers = new Map()
  const running = new Set()
  let disposed = false

  const eventsCfg = () => rt.config?.events ?? {}
  // Object-identity (device/inode) comparison for folder-watch root pinning. When either
  // side reports a real inode both fields must match exactly; zero-inode filesystems fall
  // back to the path-string fences that guard every resolution step.
  const identityMatches = (a, b) => {
    if (!a || !b) return false
    if (a.ino || b.ino) return a.dev === b.dev && a.ino === b.ino
    return true
  }
  const fetchImpl = () => eventsCfg().fetch
  const requestImpl = () => eventsCfg().request
  const lookupImpl = () => eventsCfg().lookup
  const proxyEnv = () => (requestImpl() !== undefined ? null : eventsCfg().env)
  const allowLoopbackHttp = () => eventsCfg().allowLoopbackHttp === true
  const fetchTimeoutMs = () => {
    const raw = Number(eventsCfg().fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS)
    return Number.isFinite(raw) && raw >= 500 ? Math.min(60_000, raw) : DEFAULT_FETCH_TIMEOUT_MS
  }

  const writes = () => rt.readOnly?.() === undefined
  const isTokenValid = (token) => {
    if (disposed || !writes()) return false
    if (leaseFence) return token ? leaseFence.isCurrent(token) : leaseFence.isWritable()
    return true
  }
  const captureToken = (explicitToken) => {
    if (explicitToken) {
      leaseFence?.assertCurrent(explicitToken, 'probes')
      if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
      return explicitToken
    }
    if (leaseFence) return leaseFence.capture()
    if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
    return null
  }
  const runtimePath = id => join(runtimeDir, `${String(id).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)

  function readRuntime(id) {
    return { ...defaultRuntimeState(), ...readJson(runtimePath(id), {}) }
  }

  function saveRuntime(id, state, token) {
    if (!isTokenValid(token)) {
      if (leaseFence && token) leaseFence.assertCurrent(token, `runtime:${id}`)
      return
    }
    mkdirSync(runtimeDir, { recursive: true })
    writeJsonAtomic(rt, runtimePath(id), state, { leaseFence, token })
  }

  function clearRuntime(id) {
    try { unlinkSync(runtimePath(id)) } catch { /* ignore */ }
  }

  function originOf(rawUrl) {
    try {
      return new URL(String(rawUrl ?? '')).origin
    } catch {
      return ''
    }
  }

  function officialGithubOrigin() {
    return originOf(rt.config?.github?.api || 'https://api.github.com') || 'https://api.github.com'
  }

  function parseGithubApiBase(raw) {
    const candidate = typeof raw === 'string' && raw.trim() !== ''
      ? raw.trim()
      : 'https://api.github.com'
    let parsed
    try {
      parsed = new URL(candidate)
    } catch {
      throw invalid('GitHub watch apiBase must be a valid http(s) URL')
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw invalid('GitHub watch apiBase must not include URL credentials')
    }
    if (parsed.search !== '' || candidate.includes('?')) {
      throw invalid('GitHub watch apiBase must not include a query string')
    }
    if (parsed.hash !== '' || candidate.includes('#')) {
      throw invalid('GitHub watch apiBase must not include a URL fragment')
    }
    const strippedPath = parsed.pathname.replace(/\/+$/, '')
    return {
      parsed,
      normalized: strippedPath ? `${parsed.origin}${strippedPath}` : parsed.origin,
      isOfficial: parsed.origin === officialGithubOrigin(),
      hasNonRootPath: parsed.pathname !== '/',
    }
  }

  function isGithubConnectorAuthorizedForBot(botId) {
    if (!botId || rt.config?.github === false) return false
    const gh = rt.state?.connectors?.github
    if (!gh || typeof gh !== 'object') return false
    const connected = Boolean(gh.connectedAt || gh.login || gh.account || gh.connected === true)
    if (!connected) return false
    const offFor = Array.isArray(gh.offFor) ? gh.offFor : []
    return !offFor.includes(botId)
  }

  function isBotAuthorizedForSecret(botId, secretName, { kind, urlOrigin } = {}) {
    if (!botId || !secretName) return false
    if (rt.botOf?.(botId) === undefined) return false
    if (typeof rt.canUseSecret === 'function' && rt.canUseSecret(secretName, botId)) {
      return true
    }
    if (kind === 'github' && secretName === 'GITHUB_TOKEN' && urlOrigin === officialGithubOrigin()) {
      return isGithubConnectorAuthorizedForBot(botId)
    }
    return false
  }

  // Enforced at save time (`validateConfig`): computes authoritative server-side
  // `approvedOrigin` and `secretApprovedBy` and never trusts caller-supplied fields.
  function authorizeSecretAtSave({ kind, secretName, urlOrigin, isUser, callerBotId }) {
    if (!secretName) {
      return { approvedOrigin: null, secretApprovedBy: null }
    }
    if (!urlOrigin) {
      throw invalid('Cannot bind a secret to an invalid URL origin')
    }
    if (kind === 'http') {
      if (!isUser) {
        throw forbidden('Bots cannot attach authSecret to HTTP watches; ask the user to configure an authenticated HTTP watch')
      }
      return { approvedOrigin: urlOrigin, secretApprovedBy: 'user' }
    }
    if (kind === 'github') {
      if (!isUser) {
        const official = officialGithubOrigin()
        if (urlOrigin !== official) {
          throw forbidden(`Bots cannot send secrets to a custom GitHub apiBase (${urlOrigin}); only ${official} is allowed`)
        }
        if (!callerBotId || !isBotAuthorizedForSecret(callerBotId, secretName, { kind: 'github', urlOrigin })) {
          throw forbidden(`You are not authorized to use secret "${secretName}" for GitHub watches`)
        }
        return { approvedOrigin: official, secretApprovedBy: callerBotId }
      }
      return { approvedOrigin: urlOrigin, secretApprovedBy: 'user' }
    }
    throw forbidden(`Secrets are not supported on "${kind}" watches`)
  }

  // Re-enforced BEFORE reading `rt.secretValue` on every poll and before re-enable.
  function verifyWatchSecretAtRuntime(watchObj) {
    const cfg = watchObj?.config ?? {}
    const kind = watchObj?.kind
    const secretName = kind === 'github' ? String(cfg.tokenSecret ?? '').trim() : (kind === 'http' ? String(cfg.authSecret ?? '').trim() : '')
    if (!secretName) return { status: 'ok', secretName: '' }

    if (rt.secretStoreStatus?.().locked === true) {
      return { status: 'locked', secretName }
    }

    const urlOrigin = originOf(kind === 'github' ? cfg.apiBase : cfg.url)
    if (!urlOrigin || typeof cfg.approvedOrigin !== 'string' || cfg.approvedOrigin === '' || cfg.approvedOrigin !== urlOrigin) {
      return {
        status: 'revoked',
        secretName,
        reason: `Secret "${secretName}" is not approved for origin "${urlOrigin || 'unknown'}"`,
      }
    }

    const creator = watchObj.createdBy
    if (creator !== 'user') {
      if (kind === 'http') {
        return {
          status: 'revoked',
          secretName,
          reason: `Bot-created HTTP watch cannot use secret "${secretName}"`,
        }
      }
      if (kind === 'github') {
        const official = officialGithubOrigin()
        if (urlOrigin !== official) {
          return {
            status: 'revoked',
            secretName,
            reason: `Bot-created GitHub watch cannot send secret "${secretName}" to custom origin "${urlOrigin}"`,
          }
        }
        if (!isBotAuthorizedForSecret(creator, secretName, { kind: 'github', urlOrigin })) {
          return {
            status: 'revoked',
            secretName,
            reason: `Bot "${creator}" is no longer authorized to use secret "${secretName}"`,
          }
        }
      }
      if (cfg.secretApprovedBy && cfg.secretApprovedBy !== creator && cfg.secretApprovedBy !== 'user') {
        return {
          status: 'revoked',
          secretName,
          reason: `Secret approval metadata mismatch for watch "${watchObj.id}"`,
        }
      }
    } else if (cfg.secretApprovedBy && cfg.secretApprovedBy !== 'user') {
      return {
        status: 'revoked',
        secretName,
        reason: `User watch secret approval metadata mismatch for watch "${watchObj.id}"`,
      }
    }

    return { status: 'ok', secretName }
  }

  function checkMailOffForAccess({ target, createdBy } = {}) {
    const offFor = Array.isArray(rt.state?.connectors?.mail?.offFor) ? rt.state.connectors.mail.offFor : []
    if (offFor.length === 0) return { allowed: true }
    if (createdBy && createdBy !== 'user' && offFor.includes(createdBy)) {
      return {
        allowed: false,
        skipped: 'mail_off_for_creator',
        reason: `Mail connector access is disabled for Bot "${createdBy}"`,
      }
    }
    if (target?.kind === 'bot') {
      const rawRef = String(target.botId ?? target.id ?? '').trim()
      const resolvedBotId = (rt.botOf?.(rawRef) ?? rt.findBot?.(rawRef))?.id ?? rawRef
      if (resolvedBotId && offFor.includes(resolvedBotId)) {
        return {
          allowed: false,
          skipped: 'mail_off_for_target',
          reason: `Mail connector access is disabled for target Bot "${resolvedBotId}"`,
        }
      }
    }
    if (target?.kind === 'room' || target?.kind === 'group') {
      const rawRef = String(target.roomId ?? target.groupId ?? target.id ?? '').trim()
      const room = rt.roomOf?.(rawRef) ?? rt.findRooms?.(rawRef)?.[0]
      if (!room) {
        return {
          allowed: false,
          skipped: 'mail_target_room_missing',
          reason: `Target group chat "${rawRef}" no longer exists`,
        }
      }
      const members = Array.isArray(room.members) ? room.members : []
      const blocked = members.find(memberId => offFor.includes(memberId))
      if (blocked) {
        return {
          allowed: false,
          skipped: 'mail_off_for_room_member',
          reason: `Mail connector access is disabled for group member "${blocked}" in group chat "${room.id}"`,
        }
      }
    }
    return { allowed: true }
  }

  // Why a Mail Watch that is on sees no mail. A poll skips it then and calls that no error.
  function mailBlocked({ target, createdBy }) {
    const access = checkMailOffForAccess({ target, createdBy })
    if (!access.allowed) return access.reason
    if (typeof eventsCfg().mailSearch === 'function' || rt.mailView === undefined) return undefined
    return rt.mailView().accounts.length === 0 ? 'no mailbox is connected' : undefined
  }

  function verifyWatchEnable(watchObj, { isUser = true, callerBotId } = {}) {
    if (!watchObj) return
    if (watchObj.kind === 'mail') {
      const mailAccess = checkMailOffForAccess({
        target: watchObj.target,
        createdBy: isUser ? watchObj.createdBy : (callerBotId ?? watchObj.createdBy),
      })
      if (!mailAccess.allowed) {
        throw forbidden(mailAccess.reason)
      }
      return
    }
    if (watchObj.kind !== 'github' && watchObj.kind !== 'http') return
    const check = verifyWatchSecretAtRuntime(watchObj)
    if (check.status === 'revoked') {
      throw forbidden(check.reason)
    }
    if (!isUser && check.secretName) {
      const urlOrigin = originOf(watchObj.kind === 'github' ? watchObj.config?.apiBase : watchObj.config?.url)
      authorizeSecretAtSave({
        kind: watchObj.kind,
        secretName: check.secretName,
        urlOrigin,
        isUser: false,
        callerBotId,
      })
    }
  }

  function sanitizeHeaders(raw) {
    if (raw === undefined || raw === null) return {}
    if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('headers must be a key-value object')
    const out = {}
    for (const [k, v] of Object.entries(raw)) {
      const key = String(k ?? '').trim()
      if (!key || !/^[a-zA-Z0-9-]+$/.test(key)) throw invalid(`Invalid HTTP header name: ${key}`)
      if (FORBIDDEN_CUSTOM_HEADERS.has(key.toLowerCase())) {
        throw invalid(`Header "${key}" is not allowed in probe config; use authSecret instead`)
      }
      const val = String(v ?? '')
      if (/[\r\n]/.test(val)) throw invalid(`Header "${key}" contains invalid newline characters`)
      out[key] = val.slice(0, 512)
    }
    return out
  }

  function dataRoots() {
    return [rt.dshHome, rt.home, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)
  }

  function teamWorkspaceReal() {
    const raw = rt.teamFolder?.() ?? rt.defaultTeamFolder?.() ?? rt.workDirOf?.()
    return raw ? realOrResolve(raw) : undefined
  }

  function isGuardedDataPath(realPath) {
    const candidate = realOrResolve(realPath)
    const team = teamWorkspaceReal()
    for (const root of dataRoots()) {
      const data = realOrResolve(root)
      if (within(data, candidate)) return true
      if (within(candidate, data) && !(team !== undefined && within(candidate, team) && !sameHostPath(team, data) && within(team, data))) {
        return true
      }
    }
    return false
  }

  function findPrivateOwnerBotIdForFolder(candidatePath) {
    const bots = valuesOf(rt.state?.bots)
    for (const b of bots) {
      if (!b?.private) continue
      const privDirs = [b.workDir, ...(Array.isArray(b.extraDirs) ? b.extraDirs : [])].filter(Boolean)
      for (const dirPath of privDirs) {
        if (pathsOverlap(candidatePath, dirPath)) return b.id
      }
    }
    return undefined
  }

  async function assertSafeFolderPath(rawPath, { isUser = true, callerBotId, target, withIdentity = false } = {}) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
      throw invalid('Folder watch requires a valid directory path')
    }
    const trimmed = rawPath.trim()
    let absPath
    if (isAbsolute(trimmed)) {
      absPath = resolve(trimmed)
    } else {
      const base = (!isUser && callerBotId)
        ? (rt.workDirOf?.({ botId: callerBotId }) ?? teamWorkspaceReal())
        : teamWorkspaceReal()
      if (!base) throw invalid('Folder watch requires an absolute directory path')
      absPath = resolve(base, trimmed)
    }

    // Pre-stat security checks prevent existence-oracle probing of guarded data
    // roots, private Bot folders, or out-of-workspace paths before touching disk.
    const checkFolderPolicy = async (candidatePath, { preStat = false } = {}) => {
      // 1. Block host data roots (`rt.home`, `rt.dshHome`, `DS_BOT_USER_DSH_HOME`) and their ancestors,
      //    preserving the exact team-workspace-inside-data-root exception used by `folders.js`.
      if (isGuardedDataPath(candidatePath)) {
        throw forbidden('Folder watch cannot access DS Bot or DeepSeek Harness internal data directories')
      }
      if (typeof rt.guarded === 'function' && (await rt.guarded(realOrResolve(candidatePath)))) {
        throw forbidden('Folder watch cannot access DS Bot or DeepSeek Harness internal data directories')
      }

      // 2. Enforce private Bot directory isolation.
      const resolvedTargetBotId = target?.kind === 'bot'
        ? (() => {
            const rawRef = String(target.botId ?? target.id ?? '').trim()
            if (!rawRef) return null
            return (rt.botOf?.(rawRef) ?? rt.findBot?.(rawRef))?.id ?? rawRef
          })()
        : null
      const bots = valuesOf(rt.state?.bots)
      for (const b of bots) {
        if (!b?.private) continue
        const privDirs = [b.workDir, ...(Array.isArray(b.extraDirs) ? b.extraDirs : [])].filter(Boolean)
        for (const dirPath of privDirs) {
          if (!pathsOverlap(candidatePath, dirPath)) continue
          if (!isUser && callerBotId !== b.id) {
            throw forbidden('Folder watch cannot access another private Bot directory')
          }
          if (target !== null && target !== undefined && resolvedTargetBotId !== b.id) {
            throw forbidden('Cannot attach a private Bot directory watch to a shared or non-owner target')
          }
        }
      }

      // 3. When created by a Bot, constrain folder watches to that Bot's permitted working folders.
      //    Fail closed when neither an explicit workDir nor team workspace resolves.
      if (!isUser && callerBotId) {
        const bot = rt.botOf?.(callerBotId)
        const rawAllowed = [
          rt.workDirOf?.({ botId: callerBotId }) ?? teamWorkspaceReal(),
          ...(Array.isArray(bot?.extraDirs) ? bot.extraDirs : []),
        ].filter(Boolean)
        const allowed = rawAllowed.map(dir => realOrResolve(dir))
        const candidateReal = realOrResolve(candidatePath)
        const ok = allowed.some(root => within(candidateReal, root))
          || (preStat && rawAllowed.some(root => within(candidatePath, resolve(root))))
        if (allowed.length === 0 || !ok) {
          throw forbidden('Bots can only watch folders inside their own working directory or extra directories')
        }
      }
    }

    await checkFolderPolicy(absPath, { preStat: true })

    let st
    try {
      st = await statAsync(absPath)
    } catch {
      throw invalid(`Folder watch path does not exist: ${trimmed}`)
    }
    if (!st.isDirectory()) throw invalid(`Folder watch path is not a directory: ${trimmed}`)

    let realPath
    try {
      realPath = await realpathAsync(absPath)
    } catch {
      throw invalid(`Folder watch path cannot be resolved: ${trimmed}`)
    }

    // Capture the candidate directory's filesystem object identity (device/inode) BEFORE
    // running async policy checks, and verify it matches the initial stat target.
    let prePolicyLst
    try { prePolicyLst = await lstatAsync(realPath) } catch { prePolicyLst = null }
    if (!prePolicyLst || prePolicyLst.isSymbolicLink() || !prePolicyLst.isDirectory()) {
      throw invalid(`Folder watch root cannot be verified: ${trimmed}`)
    }
    const prePolicyIdentity = { dev: prePolicyLst.dev, ino: prePolicyLst.ino }
    if (!identityMatches(prePolicyIdentity, { dev: st.dev, ino: st.ino })) {
      throw invalid(`Folder watch root changed during validation: ${trimmed}`)
    }

    // Re-check policy strictly on the resolved realpath to defeat symlinks pointing outside allowed roots.
    await checkFolderPolicy(realPath, { preStat: false })

    // Re-verify the approved root's filesystem object identity AFTER async policy checks
    // complete: if a real-directory rename swap landed during policy evaluation, the post-policy
    // dev/ino (or canonical path) diverges from prePolicyIdentity and validation MUST fail
    // closed instead of blessing the newly swapped directory object as approved.
    let postPolicyLst
    try { postPolicyLst = await lstatAsync(realPath) } catch { postPolicyLst = null }
    if (!postPolicyLst || postPolicyLst.isSymbolicLink() || !postPolicyLst.isDirectory()) {
      throw invalid(`Folder watch root cannot be verified: ${trimmed}`)
    }
    const postPolicyIdentity = { dev: postPolicyLst.dev, ino: postPolicyLst.ino }
    if (!identityMatches(postPolicyIdentity, prePolicyIdentity)) {
      throw invalid(`Folder watch root changed during validation: ${trimmed}`)
    }
    let postRealPath
    try { postRealPath = await realpathAsync(realPath) } catch { postRealPath = null }
    if (!postRealPath || !sameHostPath(postRealPath, realPath)) {
      throw invalid(`Folder watch root changed during validation: ${trimmed}`)
    }
    const rootIdentity = postPolicyIdentity

    if (withIdentity === true) return { realPath, rootIdentity }
    return realPath
  }

  // resolveSafeFolderRoot applies the exact assertSafeFolderPath validation and additionally
  // returns the approved root's object identity verified both before and after policy checks.
  // Security boundary: Node.js `node:fs` exposes no cross-platform `openat`/`fdopendir`
  // fd-relative traversal (and Windows lacks POSIX `openat`), so folder watches enforce
  // best-effort object-identity pinning across validation and traversal checkpoints. A same-UID
  // local process capable of racing bidirectional renames against a private directory already
  // holds direct read access to that directory outside folder watches.
  async function resolveSafeFolderRoot(rawPath, options = {}) {
    return await assertSafeFolderPath(rawPath, { ...options, withIdentity: true })
  }

  async function validateConfig(kind, rawConfig, ctx = {}) {
    const cfg = rawConfig && typeof rawConfig === 'object' ? { ...rawConfig } : {}
    if (kind === 'github') {
      const rawOwner = typeof cfg.owner === 'string' ? cfg.owner.trim() : ''
      const rawRepo = String(cfg.repo ?? '').trim()
      const repo = rawRepo.includes('/')
        ? rawRepo
        : (rawOwner && rawRepo ? `${rawOwner}/${rawRepo}` : rawRepo)
      const [owner, name] = repo.split('/')
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || owner === '.' || owner === '..' || name === '.' || name === '..') {
        throw invalid('GitHub watch requires repo in "owner/name" format')
      }
      const rawWatch = Array.isArray(cfg.watch) && cfg.watch.length > 0
        ? cfg.watch.map(String)
        : ['pr_ci', 'pr_review', 'pr_state']
      const watch = [...new Set(rawWatch.filter(item => GITHUB_WATCH_MODES.has(item)))]
      if (watch.length === 0) {
        throw invalid('GitHub watch requires at least one signal (pr_ci, pr_review, pr_state, issues, events)')
      }
      let prNumbers = []
      const rawPrList = Array.isArray(cfg.prNumbers) ? cfg.prNumbers : (Array.isArray(cfg.prs) ? cfg.prs : null)
      const rawSinglePr = cfg.prNumber ?? cfg.pr
      if (rawPrList) {
        prNumbers = [...new Set(rawPrList.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, MAX_PRS_CAP)
      } else if (Number.isSafeInteger(Number(rawSinglePr)) && Number(rawSinglePr) > 0) {
        prNumbers = [Number(rawSinglePr)]
      }
      const rawMaxPrs = Number(cfg.maxPrs ?? DEFAULT_MAX_PRS)
      const maxPrs = Math.max(1, Math.min(MAX_PRS_CAP, Number.isFinite(rawMaxPrs) ? Math.round(rawMaxPrs) : DEFAULT_MAX_PRS))
      const parsedBase = parseGithubApiBase(cfg.apiBase)
      const rawBase = parsedBase.normalized
      // Save-time DNS validation is bounded so offline or slow resolvers never stall watch
      // creation; only definitive SSRF rejections (`bot/invalid`) fail saving while poll-time
      // `fetchSafeProbe` enforces full SSRF validation on every live connection.
      const githubValidateCtrl = new AbortController()
      const githubValidateTimer = setTimeout(() => githubValidateCtrl.abort(new Error('Validation DNS lookup timed out')), 5_000)
      githubValidateTimer.unref?.()
      try {
        await assertSafeProbeUrl(rawBase, {
          lookup: lookupImpl(),
          allowLoopbackHttp: allowLoopbackHttp(),
          env: proxyEnv(),
          signal: githubValidateCtrl.signal,
        })
      } catch (error) {
        if (error?.code === 'bot/invalid') throw error
      } finally {
        clearTimeout(githubValidateTimer)
      }
      // Never default tokenSecret to 'GITHUB_TOKEN': public repos poll unauthenticated
      // unless a secret is explicitly requested and authorized for the caller + origin.
      const tokenSecret = typeof cfg.tokenSecret === 'string' && cfg.tokenSecret.trim() !== ''
        ? cfg.tokenSecret.trim().slice(0, 80)
        : ''
      if (tokenSecret !== '') await rt.loadSecrets?.()
      const isUser = ctx.isUser !== false
      const { approvedOrigin, secretApprovedBy } = authorizeSecretAtSave({
        kind: 'github',
        secretName: tokenSecret,
        urlOrigin: originOf(rawBase),
        isUser,
        callerBotId: ctx.callerBotId,
      })
      if ((parsedBase.isOfficial || !isUser) && parsedBase.hasNonRootPath) {
        throw invalid('GitHub watch apiBase must not include a path on the official GitHub host or for Bot-created watches')
      }
      const ignoreActors = Array.isArray(cfg.ignoreActors)
        ? [...new Set(cfg.ignoreActors.map(a => String(a ?? '').trim().toLowerCase()).filter(Boolean))].slice(0, 50)
        : []
      return {
        config: {
          ...(cfg.fastPath ? { fastPath: cfg.fastPath } : {}),
          repo,
          apiBase: rawBase,
          watch,
          prNumbers,
          maxPrs,
          tokenSecret,
          ...(approvedOrigin ? { approvedOrigin, secretApprovedBy } : {}),
          ignoreActors,
          ignoreSelf: cfg.ignoreSelf !== false,
          includeCommitStatus: cfg.includeCommitStatus !== false,
        },
        intervalSec: clampInterval(ctx.intervalSec, DEFAULT_INTERVALS.github),
      }
    }

    if (kind === 'http') {
      const url = String(cfg.url ?? '').trim()
      if (url === '') throw invalid('HTTP watch requires a url')
      // Save-time DNS validation is bounded so offline or slow resolvers never stall watch
      // creation; only definitive SSRF rejections (`bot/invalid`) fail saving while poll-time
      // `fetchSafeProbe` enforces full SSRF validation on every live connection.
      const httpValidateCtrl = new AbortController()
      const httpValidateTimer = setTimeout(() => httpValidateCtrl.abort(new Error('Validation DNS lookup timed out')), 5_000)
      httpValidateTimer.unref?.()
      try {
        await assertSafeProbeUrl(url, {
          lookup: lookupImpl(),
          allowLoopbackHttp: allowLoopbackHttp(),
          env: proxyEnv(),
          signal: httpValidateCtrl.signal,
        })
      } catch (error) {
        if (error?.code === 'bot/invalid') throw error
      } finally {
        clearTimeout(httpValidateTimer)
      }
      const method = String(cfg.method ?? 'GET').trim().toUpperCase()
      if (!HTTP_METHODS.has(method)) throw invalid(`Unsupported HTTP watch method: ${method}`)
      const mode = String(cfg.mode ?? 'both').trim().toLowerCase()
      if (!HTTP_MODES.has(mode)) throw invalid(`Unsupported HTTP watch mode: ${mode}`)
      let expectedStatus = null
      if (cfg.expectedStatus !== undefined && cfg.expectedStatus !== null) {
        const list = Array.isArray(cfg.expectedStatus) ? cfg.expectedStatus : [cfg.expectedStatus]
        const nums = [...new Set(list.map(Number).filter(n => Number.isInteger(n) && n >= 100 && n <= 599))]
        if (nums.length === 0) throw invalid('expectedStatus must be HTTP status code(s) between 100 and 599')
        expectedStatus = nums
      }
      const headers = sanitizeHeaders(cfg.headers)
      const authSecret = typeof cfg.authSecret === 'string' && cfg.authSecret.trim() !== ''
        ? cfg.authSecret.trim().slice(0, 80)
        : ''
      if (authSecret !== '') await rt.loadSecrets?.()
      const { approvedOrigin, secretApprovedBy } = authorizeSecretAtSave({
        kind: 'http',
        secretName: authSecret,
        urlOrigin: originOf(url),
        isUser: ctx.isUser !== false,
        callerBotId: ctx.callerBotId,
      })
      const rawMaxBytes = Number(cfg.maxBodyBytes ?? eventsCfg().maxHttpBodyBytes ?? DEFAULT_MAX_BODY_BYTES)
      const maxBodyBytes = Math.max(1024, Math.min(MAX_ALLOWED_BODY_BYTES, Number.isFinite(rawMaxBytes) ? Math.round(rawMaxBytes) : DEFAULT_MAX_BODY_BYTES))
      return {
        config: {
          ...(cfg.fastPath ? { fastPath: cfg.fastPath } : {}),
          url,
          method,
          mode,
          expectedStatus,
          headers,
          authSecret,
          ...(approvedOrigin ? { approvedOrigin, secretApprovedBy } : {}),
          maxBodyBytes,
        },
        intervalSec: clampInterval(ctx.intervalSec, DEFAULT_INTERVALS.http),
      }
    }

    if (kind === 'folder') {
      const realPath = await assertSafeFolderPath(cfg.path, ctx)
      const extensions = Array.isArray(cfg.extensions)
        ? [...new Set(cfg.extensions.map(e => String(e ?? '').trim().toLowerCase()).filter(Boolean).map(e => (e.startsWith('.') ? e : `.${e}`)))]
        : []
      const ignore = Array.isArray(cfg.ignore)
        ? [...new Set(cfg.ignore.map(s => String(s ?? '').trim()).filter(Boolean))].slice(0, 50)
        : []
      const rawDepth = Number(cfg.maxDepth ?? DEFAULT_FOLDER_MAX_DEPTH)
      const maxDepth = Math.max(1, Math.min(MAX_FOLDER_DEPTH, Number.isFinite(rawDepth) ? Math.round(rawDepth) : DEFAULT_FOLDER_MAX_DEPTH))
      const rawFiles = Number(cfg.maxFiles ?? DEFAULT_FOLDER_MAX_FILES)
      const maxFiles = Math.max(10, Math.min(MAX_FOLDER_FILES, Number.isFinite(rawFiles) ? Math.round(rawFiles) : DEFAULT_FOLDER_MAX_FILES))
      const rawVisited = cfg.maxVisitedEntries !== undefined ? Number(cfg.maxVisitedEntries) : undefined
      const maxVisitedEntries = rawVisited !== undefined && Number.isFinite(rawVisited)
        ? Math.max(10, Math.min(MAX_FOLDER_VISITED, Math.round(rawVisited)))
        : undefined
      const rawWalkMs = cfg.maxWalkMs !== undefined ? Number(cfg.maxWalkMs) : undefined
      const maxWalkMs = rawWalkMs !== undefined && Number.isFinite(rawWalkMs)
        ? Math.max(50, Math.min(MAX_FOLDER_WALK_MS, Math.round(rawWalkMs)))
        : undefined
      return {
        config: {
          ...(cfg.fastPath ? { fastPath: cfg.fastPath } : {}),
          path: realPath,
          extensions,
          ignore,
          maxDepth,
          maxFiles,
          ...(maxVisitedEntries !== undefined ? { maxVisitedEntries } : {}),
          ...(maxWalkMs !== undefined ? { maxWalkMs } : {}),
        },
        intervalSec: clampInterval(ctx.intervalSec, DEFAULT_INTERVALS.folder),
      }
    }

    if (kind === 'mail') {
      const creator = ctx.isUser === false
        ? (ctx.callerBotId ?? ctx.existing?.createdBy)
        : (ctx.existing?.createdBy ?? 'user')
      const mailAccess = checkMailOffForAccess({ target: ctx.target, createdBy: creator })
      if (!mailAccess.allowed) {
        throw forbidden(mailAccess.reason)
      }
      // A Bot would count on it. The user may set one up before they connect the mailbox.
      if (ctx.isUser === false && !ctx.existing && mailBlocked({ target: ctx.target, createdBy: creator }) !== undefined) {
        throw invalid('No mailbox is connected, so this would never wake you. When you cannot do without mail, ask the user for it with request_connector (id "mail"); otherwise watch where else it shows, or come_back.')
      }
      const folder = String(cfg.folder ?? 'INBOX').trim().slice(0, 80) || 'INBOX'
      const account = typeof cfg.account === 'string' && cfg.account.trim() !== '' ? cfg.account.trim().slice(0, 120) : ''
      const from = typeof cfg.from === 'string' && cfg.from.trim() !== '' ? cfg.from.trim().slice(0, 120) : ''
      const subject = typeof cfg.subject === 'string' && cfg.subject.trim() !== '' ? cfg.subject.trim().slice(0, 120) : ''
      const rawLimit = Number(cfg.limit ?? 20)
      const limit = Math.max(1, Math.min(50, Number.isFinite(rawLimit) ? Math.round(rawLimit) : 20))
      const unreadOnly = cfg.unreadOnly !== false
      return {
        config: {
          ...(cfg.fastPath ? { fastPath: cfg.fastPath } : {}),
          folder,
          ...(account ? { account } : {}),
          ...(from ? { from } : {}),
          ...(subject ? { subject } : {}),
          unreadOnly,
          limit,
        },
        intervalSec: clampInterval(ctx.intervalSec, DEFAULT_INTERVALS.mail),
      }
    }

    throw invalid(`Unsupported external watch kind: ${kind}`)
  }

  function clampInterval(raw, fallback) {
    if (raw === undefined || raw === null) return fallback
    const n = Number(raw)
    if (!Number.isFinite(n)) return fallback
    return Math.max(MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, Math.round(n)))
  }

  // --- GitHub Pull Watch (ETag 304 + pr_ci / pr_review / pr_state / issues / events) ---

  async function githubGetJson(url, { headers, etag, nowMs }) {
    const reqHeaders = { ...headers }
    if (typeof etag === 'string' && etag !== '') reqHeaders['If-None-Match'] = etag
    const { response: res } = await fetchSafeProbe(url, {
      method: 'GET',
      headers: reqHeaders,
      fetchImpl: fetchImpl(),
      requestImpl: requestImpl(),
      lookup: lookupImpl(),
      allowLoopbackHttp: allowLoopbackHttp(),
      timeoutMs: fetchTimeoutMs(),
      env: proxyEnv(),
    })
    if (res.status === 304) {
      await res.body?.cancel?.().catch(() => {})
      return { notModified: true, status: 304, etag: res.headers?.get?.('etag') || etag || null, data: null }
    }
    if (res.status === 429 || (res.status === 403 && res.headers?.get?.('x-ratelimit-remaining') === '0')) {
      await res.body?.cancel?.().catch(() => {})
      const backoffMs = computeRateLimitBackoffMs(res, nowMs)
      throw Object.assign(new Error(`GitHub API rate limit reached (${res.status})`), { rateLimited: true, backoffMs })
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.().catch(() => {})
      throw Object.assign(new Error(`GitHub authentication failed (${res.status})`), { authFailed: true })
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {})
      throw new Error(`GitHub API returned ${res.status}`)
    }
    const text = await readBoundedText(res, MAX_ALLOWED_BODY_BYTES)
    const data = JSON.parse(text)
    return {
      notModified: false,
      status: res.status,
      etag: res.headers?.get?.('etag') || etag || null,
      data,
    }
  }

  function prStateEvent(watch, cfg, prev, curr, rtState) {
    if (!prev || !curr) return null
    let transition = null
    if (!prev.merged && curr.merged) transition = 'merged'
    else if (prev.state !== curr.state) transition = curr.state === 'closed' ? 'closed' : 'reopened'
    else if (prev.draft !== curr.draft) transition = curr.draft ? 'converted_to_draft' : 'ready_for_review'
    if (!transition) return null
    rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
    return {
      watchId: watch.id,
      source: { kind: 'github', id: watch.id, name: watch.name, actor: curr.actor || curr.author || 'github', actorTrusted: false },
      trust: 'external_untrusted',
      threadKey: `github:${cfg.repo}#${curr.number}`,
      entityKey: `github:${cfg.repo}#${curr.number}:state`,
      eventType: 'github.pr.state_changed',
      dedupeKey: `github:${watch.id}:state:${curr.number}:${transition}:seq${rtState.changeSeq}`,
      title: `PR #${curr.number} ${transition}`,
      summary: `PR #${curr.number} ${transition}: ${curr.title}`,
      body: [
        `PR: #${curr.number} ${curr.title}`,
        `Transition: ${transition}`,
        `State: ${prev.state}${prev.draft ? ' (draft)' : ''} -> ${curr.merged ? 'merged' : curr.state}${curr.draft ? ' (draft)' : ''}`,
      ].join('\n'),
      meta: {
        repo: cfg.repo,
        prNumber: curr.number,
        transition,
        previousState: prev.state,
        state: curr.state,
        merged: curr.merged,
        draft: curr.draft,
        url: curr.url,
      },
    }
  }

  async function probeGithub(watchObj, rtState, nowMs) {
    const cfg = watchObj.config
    if (Number.isFinite(rtState.backoffUntilMs) && rtState.backoffUntilMs > nowMs) {
      return { events: [], changed: false, rateLimited: true }
    }
    const parsedBase = parseGithubApiBase(cfg.apiBase)
    const isUser = watchObj.createdBy === 'user'
    if ((parsedBase.isOfficial || !isUser) && parsedBase.hasNonRootPath) {
      throw invalid('GitHub watch apiBase must not include a path on the official GitHub host or for Bot-created watches')
    }
    const apiBase = parsedBase.normalized
    let token = ''
    if (cfg.tokenSecret) {
      await rt.loadSecrets?.()
      const authCheck = verifyWatchSecretAtRuntime(watchObj)
      if (authCheck.status === 'locked') {
        return { events: [], changed: false, skippedLocked: true }
      }
      if (authCheck.status === 'revoked') {
        throw Object.assign(new Error(authCheck.reason), { authRevoked: true })
      }
      token = String(rt.secretValue?.(cfg.tokenSecret) ?? '')
      if (token === '' && cfg.tokenSecret === 'GITHUB_TOKEN' && watchObj.createdBy === 'user') {
        token = String(eventsCfg().githubToken ?? '')
      }
      if (token === '') {
        throw Object.assign(new Error(`Secret "${cfg.tokenSecret}" is not configured`), { authFailed: true })
      }
    }
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ds-bot',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token !== '' ? { Authorization: `Bearer ${token}` } : {}),
    }

    const etags = { ...(rtState.etags && typeof rtState.etags === 'object' ? rtState.etags : {}) }
    const trackedPrs = { ...(rtState.trackedPrs && typeof rtState.trackedPrs === 'object' ? rtState.trackedPrs : {}) }
    const prCi = { ...(rtState.prCi && typeof rtState.prCi === 'object' ? rtState.prCi : {}) }
    const seenReviews = new Set(Array.isArray(rtState.seenReviewIds) ? rtState.seenReviewIds : [])
    const seenIssues = new Set(Array.isArray(rtState.seenIssueIds) ? rtState.seenIssueIds : [])
    // Issues without a word of `only` so far.
    const issuesAside = new Set(Array.isArray(rtState.issuesAside) ? rtState.issuesAside : [])
    const seenEvents = new Set(Array.isArray(rtState.seenEventIds) ? rtState.seenEventIds : [])
    const ignoreActors = new Set(cfg.ignoreActors ?? [])

    if (cfg.ignoreSelf !== false) {
      if (!rtState.selfActor && typeof eventsCfg().githubSelfLogin === 'string' && eventsCfg().githubSelfLogin !== '') {
        rtState.selfActor = eventsCfg().githubSelfLogin.toLowerCase()
      } else if (!rtState.selfActor && token !== '') {
        try {
          const me = await githubGetJson(`${apiBase}/user`, { headers, nowMs })
          if (typeof me.data?.login === 'string' && me.data.login !== '') {
            rtState.selfActor = me.data.login.toLowerCase()
          }
        } catch { /* best-effort */ }
      }
      if (rtState.selfActor) ignoreActors.add(rtState.selfActor)
    }

    const signals = new Set(cfg.watch ?? ['pr_ci', 'pr_review', 'pr_state'])
    const emitted = []
    const activeEtagKeys = new Set()
    const isBaselined = rtState.baselined === true

    // 1. PR discovery (`pr_ci`, `pr_review`, `pr_state`)
    let activePrs = []
    if (signals.has('pr_ci') || signals.has('pr_review') || signals.has('pr_state')) {
      if (Array.isArray(cfg.prNumbers) && cfg.prNumbers.length > 0) {
        for (const num of cfg.prNumbers) {
          const key = `pr:${num}`
          activeEtagKeys.add(key)
          const prevPr = trackedPrs[String(num)]
          const res = await githubGetJson(`${apiBase}/repos/${cfg.repo}/pulls/${num}`, {
            headers,
            etag: etags[key],
            nowMs,
          })
          if (res.etag) etags[key] = res.etag
          if (!res.notModified && res.data && typeof res.data === 'object') {
            const currPr = {
              number: Number(res.data.number ?? num),
              title: String(res.data.title ?? ''),
              state: String(res.data.state ?? 'open'),
              merged: res.data.merged === true || Boolean(res.data.merged_at),
              draft: res.data.draft === true,
              headSha: String(res.data.head?.sha ?? ''),
              url: String(res.data.html_url ?? `https://github.com/${cfg.repo}/pull/${num}`),
              author: String(res.data.user?.login ?? ''),
              actor: String(res.data.merged_by?.login ?? res.data.user?.login ?? ''),
            }
            trackedPrs[String(num)] = currPr
            if (isBaselined && signals.has('pr_state') && prevPr) {
              const ev = prStateEvent(watchObj, cfg, prevPr, currPr, rtState)
              if (ev && !(ev.source.actor && ignoreActors.has(ev.source.actor.toLowerCase()))) emitted.push(ev)
            }
          }
          const pr = trackedPrs[String(num)]
          if (pr && pr.state === 'open') activePrs.push(pr)
        }
      } else {
        activeEtagKeys.add('pulls')
        const prevTracked = { ...trackedPrs }
        const res = await githubGetJson(`${apiBase}/repos/${cfg.repo}/pulls?state=open&sort=updated&direction=desc&per_page=${cfg.maxPrs}`, {
          headers,
          etag: etags.pulls,
          nowMs,
        })
        if (res.etag && (res.notModified === true || Array.isArray(res.data))) etags.pulls = res.etag
        const nextTracked = {}
        const openPagePrs = []
        if (!res.notModified && Array.isArray(res.data)) {
          rtState.openPageTracked = true
          for (const item of res.data.slice(0, cfg.maxPrs)) {
            const num = Number(item?.number)
            if (!Number.isSafeInteger(num) || num <= 0) continue
            const currPr = {
              number: num,
              title: String(item.title ?? ''),
              state: String(item.state ?? 'open'),
              merged: item.merged === true || Boolean(item.merged_at),
              draft: item.draft === true,
              headSha: String(item.head?.sha ?? ''),
              url: String(item.html_url ?? `https://github.com/${cfg.repo}/pull/${num}`),
              author: String(item.user?.login ?? ''),
              actor: String(item.user?.login ?? ''),
              trackedAt: nowMs,
              onOpenPage: true,
            }
            nextTracked[String(num)] = currPr
            if (currPr.state === 'open') openPagePrs.push(currPr)
            if (isBaselined && signals.has('pr_state') && prevTracked[String(num)]) {
              const ev = prStateEvent(watchObj, cfg, prevTracked[String(num)], currPr, rtState)
              if (ev && !(ev.source.actor && ignoreActors.has(ev.source.actor.toLowerCase()))) emitted.push(ev)
            }
          }
        } else if (res.notModified === true) {
          // On HTTP 304 Not Modified, keep page-1 open PRs intact while STILL reconciling
          // previously tracked overflow open PRs off page 1 and preserving overflow ETags.
          const pageEntries = rtState.openPageTracked === true
            ? Object.entries(prevTracked).filter(([, pr]) => pr && pr.state === 'open' && pr.onOpenPage === true)
            : Object.entries(prevTracked)
                .filter(([, pr]) => pr && pr.state === 'open')
                .sort(([, a], [, b]) => {
                  const aOn = a?.onOpenPage === false ? 0 : 1
                  const bOn = b?.onOpenPage === false ? 0 : 1
                  if (aOn !== bOn) return bOn - aOn
                  return (b.trackedAt ?? 0) - (a.trackedAt ?? 0)
                })
                .slice(0, cfg.maxPrs)
          for (const [numKey, pr] of pageEntries) {
            nextTracked[numKey] = pr
            openPagePrs.push(pr)
          }
        } else {
          // Unexpected non-array 200 payload: keep previously tracked PRs untouched rather
          // than treating it as a 304 or running false-closed overflow reconciliation.
          for (const [numKey, pr] of Object.entries(prevTracked)) {
            if (!pr) continue
            nextTracked[numKey] = pr
            if (pr.state === 'open' && (rtState.openPageTracked !== true || pr.onOpenPage === true)) {
              openPagePrs.push(pr)
            }
          }
        }

        // Check previously tracked open PRs that are NOT on page 1 whenever `pr_state` is enabled
        // (on BOTH 200 and 304 open-list responses), retaining still-open overflow PRs AND
        // closed/merged baselines (bounded by TRACKED_PRS_CAP) so neither late merges nor
        // closed->open reopens are silently dropped.
        if (signals.has('pr_state')) {
          const overflowOpen = []
          for (const [numKey, prevPr] of Object.entries(prevTracked)) {
            if (nextTracked[numKey] || !prevPr) continue
            if (isBaselined && prevPr.state === 'open') {
              overflowOpen.push([numKey, prevPr])
            } else {
              nextTracked[numKey] = { ...prevPr, onOpenPage: false }
            }
          }
          if (overflowOpen.length > 0) {
            const rawCap = Number(eventsCfg().maxGithubOverflowChecksPerPoll)
            const overflowCap = Number.isFinite(rawCap) && rawCap >= 1
              ? Math.min(TRACKED_PRS_CAP, Math.floor(rawCap))
              : DEFAULT_MAX_PR_STATE_OVERFLOW_CHECKS
            const resolvedViaClosedBatch = new Set()
            const needsMergedByDetail = new Set()
            // When overflow exceeds the per-poll detail cap, run a single ETag-cached batch query
            // for recently updated closed PRs so closed/merged tracked PRs are detected in O(1).
            if (overflowOpen.length > overflowCap) {
              activeEtagKeys.add('pullsClosed')
              try {
                const closedRes = await githubGetJson(
                  `${apiBase}/repos/${cfg.repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
                  { headers, etag: etags.pullsClosed, nowMs },
                )
                if (closedRes.etag && (closedRes.notModified === true || Array.isArray(closedRes.data))) etags.pullsClosed = closedRes.etag
                if (!closedRes.notModified && Array.isArray(closedRes.data)) {
                  const closedByNum = new Map()
                  for (const item of closedRes.data) {
                    const num = Number(item?.number)
                    if (Number.isSafeInteger(num) && num > 0) closedByNum.set(String(num), item)
                  }
                  for (const [numKey, prevPr] of overflowOpen) {
                    const closedItem = closedByNum.get(numKey)
                    if (!closedItem) continue
                    const isMerged = closedItem.merged === true || Boolean(closedItem.merged_at)
                    // GitHub's list-pulls endpoint omits `merged_by`; when any actor-filtering
                    // rules are active (`ignoreSelf` with resolved `selfActor` or custom
                    // `ignoreActors`), defer every merged overflow PR lacking `merged_by` to
                    // the single-PR `/pulls/{num}` detail fetch so both `source.actor` and
                    // `ignoreActors` filtering evaluate the real merger instead of PR author.
                    if (isMerged && !closedItem.merged_by?.login && ignoreActors.size > 0) {
                      needsMergedByDetail.add(numKey)
                      continue
                    }
                    const currPr = {
                      number: Number(closedItem.number ?? numKey),
                      title: String(closedItem.title ?? prevPr.title ?? ''),
                      state: String(closedItem.state ?? 'closed'),
                      merged: isMerged,
                      draft: closedItem.draft === true,
                      headSha: String(closedItem.head?.sha ?? prevPr.headSha ?? ''),
                      url: String(closedItem.html_url ?? prevPr.url),
                      author: String(closedItem.user?.login ?? prevPr.author ?? ''),
                      actor: String(closedItem.merged_by?.login ?? closedItem.user?.login ?? ''),
                      trackedAt: nowMs,
                      overflowCheckedAt: nowMs,
                      onOpenPage: false,
                    }
                    nextTracked[numKey] = currPr
                    resolvedViaClosedBatch.add(numKey)
                    const ev = prStateEvent(watchObj, cfg, prevPr, currPr, rtState)
                    if (ev && !(ev.source.actor && ignoreActors.has(ev.source.actor.toLowerCase()))) emitted.push(ev)
                  }
                }
              } catch (err) {
                if (err?.rateLimited === true || err?.authFailed === true) throw err
              }
            }

            // Round-robin check remaining still-open overflow PRs oldest-checked-first
            // (prioritizing merged PRs needing `merged_by` resolution), passing & retaining
            // per-PR ETags and strictly capping per-poll requests.
            const remainingOverflow = overflowOpen
              .filter(([numKey]) => !resolvedViaClosedBatch.has(numKey))
              .sort(([kA, a], [kB, b]) => {
                const prioA = needsMergedByDetail.has(kA) ? 0 : 1
                const prioB = needsMergedByDetail.has(kB) ? 0 : 1
                if (prioA !== prioB) return prioA - prioB
                return (Number(a?.overflowCheckedAt ?? a?.trackedAt ?? 0)) - (Number(b?.overflowCheckedAt ?? b?.trackedAt ?? 0))
              })

            let checkedCount = 0
            for (const [numKey, prevPr] of remainingOverflow) {
              if (checkedCount >= overflowCap) {
                nextTracked[numKey] = { ...prevPr, onOpenPage: false }
                continue
              }
              checkedCount += 1
              const prKey = `pr:${numKey}`
              try {
                const detail = await githubGetJson(`${apiBase}/repos/${cfg.repo}/pulls/${numKey}`, {
                  headers,
                  etag: etags[prKey],
                  nowMs,
                })
                if (detail.etag) etags[prKey] = detail.etag
                if (detail.notModified) {
                  nextTracked[numKey] = { ...prevPr, overflowCheckedAt: nowMs, onOpenPage: false }
                  continue
                }
                if (detail.data) {
                  const currPr = {
                    number: Number(detail.data.number ?? numKey),
                    title: String(detail.data.title ?? prevPr.title ?? ''),
                    state: String(detail.data.state ?? 'closed'),
                    merged: detail.data.merged === true || Boolean(detail.data.merged_at),
                    draft: detail.data.draft === true,
                    headSha: String(detail.data.head?.sha ?? prevPr.headSha ?? ''),
                    url: String(detail.data.html_url ?? prevPr.url),
                    author: String(detail.data.user?.login ?? prevPr.author ?? ''),
                    actor: String(detail.data.merged_by?.login ?? detail.data.user?.login ?? ''),
                    trackedAt: Number.isFinite(Number(prevPr.trackedAt)) ? prevPr.trackedAt : 0,
                    overflowCheckedAt: nowMs,
                    onOpenPage: false,
                  }
                  nextTracked[numKey] = currPr
                  const ev = prStateEvent(watchObj, cfg, prevPr, currPr, rtState)
                  if (ev && !(ev.source.actor && ignoreActors.has(ev.source.actor.toLowerCase()))) emitted.push(ev)
                  continue
                }
              } catch (err) {
                if (err?.rateLimited === true || err?.authFailed === true) throw err
                /* best-effort disappeared PR check; retain prevPr and rotate to back of queue */
              }
              nextTracked[numKey] = { ...prevPr, overflowCheckedAt: nowMs, onOpenPage: false }
            }
          }
        } else if (res.notModified) {
          for (const [numKey, prevPr] of Object.entries(prevTracked)) {
            if (!nextTracked[numKey] && prevPr) nextTracked[numKey] = prevPr
          }
        }

        const entries = Object.entries(nextTracked)
        if (entries.length > TRACKED_PRS_CAP) {
          entries.sort(([, a], [, b]) => {
            const aOpen = a?.state === 'open' ? 1 : 0
            const bOpen = b?.state === 'open' ? 1 : 0
            if (aOpen !== bOpen) return bOpen - aOpen
            return (b?.trackedAt ?? 0) - (a?.trackedAt ?? 0)
          })
          const kept = Object.fromEntries(entries.slice(0, TRACKED_PRS_CAP))
          for (const key of Object.keys(trackedPrs)) delete trackedPrs[key]
          Object.assign(trackedPrs, kept)
        } else {
          for (const key of Object.keys(trackedPrs)) delete trackedPrs[key]
          Object.assign(trackedPrs, nextTracked)
        }
        // Preserve overflow ETags (`pullsClosed` and per-PR `pr:<num>`) across BOTH 200 and 304 responses.
        if (signals.has('pr_state')) {
          if (typeof etags.pullsClosed === 'string' && etags.pullsClosed !== '') {
            activeEtagKeys.add('pullsClosed')
          }
          for (const [numKey, pr] of Object.entries(trackedPrs)) {
            if (pr?.state === 'open' && typeof etags[`pr:${numKey}`] === 'string' && etags[`pr:${numKey}`] !== '') {
              activeEtagKeys.add(`pr:${numKey}`)
            }
          }
        }
        activePrs = openPagePrs
          .sort((a, b) => (b.trackedAt ?? 0) - (a.trackedAt ?? 0))
          .slice(0, cfg.maxPrs)
      }
    }

    // 2. PR CI check-runs / commit status transitions
    if (signals.has('pr_ci')) {
      for (const pr of activePrs) {
        if (!pr.headSha) continue
        const checksKey = `checks:${pr.headSha}`
        activeEtagKeys.add(checksKey)
        const checkRes = await githubGetJson(`${apiBase}/repos/${cfg.repo}/commits/${pr.headSha}/check-runs?per_page=100`, {
          headers,
          etag: etags[checksKey],
          nowMs,
        })
        if (checkRes.etag) etags[checksKey] = checkRes.etag

        let rollup = null
        if (!checkRes.notModified) {
          rollup = normalizeCheckRunsRollup(checkRes.data?.check_runs)
          if (rollup.total === 0 && cfg.includeCommitStatus !== false) {
            const statusKey = `status:${pr.headSha}`
            activeEtagKeys.add(statusKey)
            const statusRes = await githubGetJson(`${apiBase}/repos/${cfg.repo}/commits/${pr.headSha}/status`, {
              headers,
              etag: etags[statusKey],
              nowMs,
            })
            if (statusRes.etag) etags[statusKey] = statusRes.etag
            if (!statusRes.notModified) rollup = normalizeCommitStatusRollup(statusRes.data)
          }
        } else if (prCi[String(pr.number)]?.source !== 'check_runs' && cfg.includeCommitStatus !== false) {
          const statusKey = `status:${pr.headSha}`
          activeEtagKeys.add(statusKey)
          const statusRes = await githubGetJson(`${apiBase}/repos/${cfg.repo}/commits/${pr.headSha}/status`, {
            headers,
            etag: etags[statusKey],
            nowMs,
          })
          if (statusRes.etag) etags[statusKey] = statusRes.etag
          if (!statusRes.notModified) rollup = normalizeCommitStatusRollup(statusRes.data)
        }

        if (rollup === null || rollup.state === 'none') continue
        const failedNames = rollup.failed.map(f => f.name)
        const sig = `${pr.headSha}|${rollup.state}|${failedNames.join(',')}`
        const prev = prCi[String(pr.number)]
        prCi[String(pr.number)] = {
          sha: pr.headSha,
          state: rollup.state,
          failed: failedNames,
          sig,
          source: checkRes.data?.check_runs?.length > 0 ? 'check_runs' : 'status',
        }
        if (!isBaselined || prev?.sig === sig) continue

        rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
        const prevLabel = prev?.state ?? 'unknown'
        const failedDetails = rollup.failed.map(f => `- ${f.name}: ${f.conclusion}${f.url ? ` (${f.url})` : ''}`).join('\n')
        const bodyLines = [
          `PR: #${pr.number} ${pr.title}`,
          `Commit: ${pr.headSha.slice(0, 12)}`,
          `CI transition: ${prevLabel} -> ${rollup.state} (passed ${rollup.passed}/${rollup.total}, pending ${rollup.pending}, failed ${rollup.failed.length})`,
          ...(failedDetails !== '' ? ['', 'Failed checks:', failedDetails] : []),
        ]
        emitted.push({
          watchId: watchObj.id,
          source: { kind: 'github', id: watchObj.id, name: watchObj.name, actor: pr.author || 'github-ci', actorTrusted: false },
          trust: 'external_untrusted',
          threadKey: `github:${cfg.repo}#${pr.number}`,
          entityKey: `github:${cfg.repo}#${pr.number}:ci`,
          eventType: 'github.pr.ci_changed',
          dedupeKey: `github:${watchObj.id}:ci:${pr.number}:${sha256(sig).slice(0, 12)}:seq${rtState.changeSeq}`,
          title: `PR #${pr.number} CI ${rollup.state}`,
          summary: `PR #${pr.number} CI ${rollup.state} (${prevLabel} -> ${rollup.state}): ${pr.title}`,
          body: bodyLines.join('\n'),
          meta: {
            repo: cfg.repo,
            prNumber: pr.number,
            headSha: pr.headSha,
            previousState: prevLabel,
            state: rollup.state,
            failedChecks: failedNames,
            url: pr.url,
          },
        })
      }
    }

    // 3. PR review changes
    if (signals.has('pr_review')) {
      for (const pr of activePrs) {
        const revKey = `reviews:${pr.number}`
        activeEtagKeys.add(revKey)
        const revRes = await githubGetJson(`${apiBase}/repos/${cfg.repo}/pulls/${pr.number}/reviews?per_page=50`, {
          headers,
          etag: etags[revKey],
          nowMs,
        })
        if (revRes.etag && (revRes.notModified === true || Array.isArray(revRes.data))) etags[revKey] = revRes.etag
        if (revRes.notModified || !Array.isArray(revRes.data)) continue
        for (const rev of revRes.data) {
          const revId = String(rev?.id ?? '')
          const state = String(rev?.state ?? '').toUpperCase()
          if (!revId || state === 'PENDING') continue
          const revKeyId = `${pr.number}:${revId}:${state}`
          if (seenReviews.has(revKeyId)) {
            // LRU touch: keep every review observed in this poll at the tail so capping
            // never evicts an active PR's review and re-emits it on the next poll.
            seenReviews.delete(revKeyId)
            seenReviews.add(revKeyId)
            continue
          }
          seenReviews.add(revKeyId)
          if (!isBaselined) continue
          const actor = String(rev?.user?.login ?? '')
          if (actor && ignoreActors.has(actor.toLowerCase())) continue
          emitted.push({
            watchId: watchObj.id,
            source: { kind: 'github', id: watchObj.id, name: watchObj.name, actor, actorTrusted: false },
            trust: 'external_untrusted',
            threadKey: `github:${cfg.repo}#${pr.number}`,
            entityKey: `github:${cfg.repo}#${pr.number}:review`,
            eventType: 'github.pr.review',
            dedupeKey: `github:${watchObj.id}:review:${revKeyId}`,
            title: `${state} review on PR #${pr.number}`,
            summary: `${actor || 'reviewer'} submitted ${state} review on PR #${pr.number}: ${pr.title}`,
            body: String(rev?.body ?? ''),
            meta: {
              repo: cfg.repo,
              prNumber: pr.number,
              reviewId: revId,
              reviewState: state,
              url: String(rev?.html_url ?? pr.url),
            },
          })
        }
      }
    }

    // 4. New Issues
    const issueId = issue => (issue && issue.pull_request === undefined ? String(issue.id ?? issue.number ?? '') : '')
    const issueEvent = (issue, dedupe = '') => {
      const actor = String(issue.user?.login ?? '')
      return {
        watchId: watchObj.id,
        source: { kind: 'github', id: watchObj.id, name: watchObj.name, actor, actorTrusted: false },
        trust: 'external_untrusted',
        threadKey: `github:${cfg.repo}#${issue.number}`,
        entityKey: `github:${cfg.repo}#${issue.number}`,
        eventType: 'github.issue.opened',
        dedupeKey: `github:${watchObj.id}:issue:${issueId(issue)}${dedupe}`,
        title: `Issue #${issue.number}: ${issue.title ?? ''}`,
        summary: `${actor || 'someone'} opened Issue #${issue.number}: ${issue.title ?? ''}`,
        body: String(issue.body ?? ''),
        meta: {
          repo: cfg.repo,
          issueNumber: issue.number,
          labels: Array.isArray(issue.labels)
            ? issue.labels.map(l => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
            : [],
          url: String(issue.html_url ?? `https://github.com/${cfg.repo}/issues/${issue.number}`),
        },
      }
    }
    // One set aside can get through later: whoever sorts the issues adds a label, or it says more.
    // Asked for by when they changed, oldest first, so what came while the app was closed is
    // caught up on, however much it was. A page can hold a single second, when many were labelled
    // at once: then the next page of it follows. Closed ones come too, and are no longer waited for.
    if (signals.has('issues') && watchObj.only !== undefined && issuesAside.size > 0 && rtState.issuesTo && nowMs >= (rtState.issuesNextAt ?? 0)) {
      const { data } = await githubGetJson(`${apiBase}/repos/${cfg.repo}/issues?state=all&sort=updated&direction=asc&since=${encodeURIComponent(rtState.issuesTo)}&per_page=${ISSUES_PAGE}&page=${rtState.issuesPage ?? 1}`, { headers, nowMs })
      const changed = Array.isArray(data) ? data : []
      for (const issue of changed) {
        if (!issuesAside.has(issueId(issue))) continue
        const event = issueEvent(issue, ':through')
        const through = issue.state !== 'closed' && getsThrough(watchObj.only, event)
        if (through || issue.state === 'closed') issuesAside.delete(issueId(issue))
        if (through) emitted.push(event)
      }
      const full = changed.length >= ISSUES_PAGE
      const to = changed.at(-1)?.updated_at ?? rtState.issuesTo
      rtState.issuesPage = full && to === rtState.issuesTo ? (rtState.issuesPage ?? 1) + 1 : 1
      // A second that is over and was read to its end is not read again.
      const over = !full && changed.length > 0 && Date.parse(to) < nowMs - 60_000
      rtState.issuesTo = over ? new Date(Date.parse(to) + 1000).toISOString().replace('.000Z', 'Z') : to
      rtState.issuesNextAt = full ? 0 : nowMs + ISSUES_AGAIN_MS
    }
    if (signals.has('issues')) {
      activeEtagKeys.add('issues')
      const issRes = await githubGetJson(`${apiBase}/repos/${cfg.repo}/issues?state=open&sort=created&direction=desc&per_page=${ISSUES_PAGE}`, {
        headers,
        etag: etags.issues,
        nowMs,
      })
      if (issRes.etag && (issRes.notModified === true || Array.isArray(issRes.data))) etags.issues = issRes.etag
      if (!issRes.notModified && Array.isArray(issRes.data)) {
        for (const issue of [...issRes.data].reverse()) {
          const id = issueId(issue)
          if (id === '') continue
          if (seenIssues.has(id)) {
            seenIssues.delete(id)
            seenIssues.add(id)
            continue
          }
          seenIssues.add(id)
          if (!isBaselined) continue
          const event = issueEvent(issue)
          if (event.source.actor && ignoreActors.has(event.source.actor.toLowerCase())) continue
          if (!getsThrough(watchObj.only, event)) {
            if (issuesAside.size === 0) Object.assign(rtState, { issuesTo: issue.created_at, issuesPage: 1 })
            issuesAside.add(id)
          }
          emitted.push(event)
        }
      }
    }

    // 5. Optional raw repo events stream
    if (signals.has('events')) {
      activeEtagKeys.add('events')
      const evRes = await githubGetJson(`${apiBase}/repos/${cfg.repo}/events?per_page=30`, {
        headers,
        etag: etags.events,
        nowMs,
      })
      if (evRes.etag && (evRes.notModified === true || Array.isArray(evRes.data))) etags.events = evRes.etag
      if (!evRes.notModified && Array.isArray(evRes.data)) {
        for (const item of [...evRes.data].reverse()) {
          const id = String(item?.id ?? '')
          if (!id) continue
          if (seenEvents.has(id)) {
            seenEvents.delete(id)
            seenEvents.add(id)
            continue
          }
          seenEvents.add(id)
          if (!isBaselined) continue
          const actor = String(item.actor?.login ?? '')
          if (actor && ignoreActors.has(actor.toLowerCase())) continue
          const num = item.payload?.pull_request?.number ?? item.payload?.issue?.number
          const title = item.payload?.pull_request?.title ?? item.payload?.issue?.title ?? item.type
          const body = item.payload?.comment?.body ?? item.payload?.review?.body ?? item.payload?.pull_request?.body ?? item.payload?.issue?.body ?? ''
          const url = item.payload?.comment?.html_url ?? item.payload?.review?.html_url ?? item.payload?.pull_request?.html_url ?? item.payload?.issue?.html_url ?? `https://github.com/${cfg.repo}`
          const threadKey = num !== undefined ? `github:${cfg.repo}#${num}` : `github:${cfg.repo}`
          emitted.push({
            watchId: watchObj.id,
            source: { kind: 'github', id: watchObj.id, name: watchObj.name, actor, actorTrusted: false },
            trust: 'external_untrusted',
            threadKey,
            entityKey: threadKey,
            eventType: `github.${item.type}`,
            dedupeKey: `github:${watchObj.id}:ev:${id}`,
            title: String(title),
            summary: `${actor || 'someone'} · ${item.type}${num !== undefined ? ` #${num}` : ''}: ${title}`,
            body: String(body ?? ''),
            meta: { repo: cfg.repo, ...(num !== undefined ? { number: num } : {}), url },
          })
        }
      }
    }

    const nextEtags = {}
    for (const key of activeEtagKeys) {
      if (typeof etags[key] === 'string' && etags[key] !== '') nextEtags[key] = etags[key]
    }
    const activeNumSet = new Set(activePrs.map(pr => String(pr.number)))
    const nextPrCi = {}
    for (const [k, v] of Object.entries(prCi)) {
      if (activeNumSet.has(k)) nextPrCi[k] = v
    }

    const reviewCap = Math.max(SEEN_CAP, (cfg.maxPrs ?? DEFAULT_MAX_PRS) * 60)
    rtState.etags = nextEtags
    rtState.trackedPrs = trackedPrs
    rtState.prCi = nextPrCi
    rtState.seenReviewIds = [...seenReviews].slice(-reviewCap)
    rtState.seenIssueIds = [...seenIssues].slice(-SEEN_CAP)
    rtState.issuesAside = [...issuesAside].slice(-SEEN_CAP)
    rtState.seenEventIds = [...seenEvents].slice(-SEEN_CAP)
    rtState.baselined = true
    return { events: emitted, changed: emitted.length > 0 }
  }

  // --- HTTP Health / Content Change / RSS Watch ---

  async function probeHttp(watchObj, rtState) {
    const cfg = watchObj.config
    const headers = { 'User-Agent': 'ds-bot', ...cfg.headers }
    if (cfg.authSecret) {
      await rt.loadSecrets?.()
      const authCheck = verifyWatchSecretAtRuntime(watchObj)
      if (authCheck.status === 'locked') {
        return { events: [], changed: false, skippedLocked: true }
      }
      if (authCheck.status === 'revoked') {
        throw Object.assign(new Error(authCheck.reason), { authRevoked: true })
      }
      const secretVal = String(rt.secretValue?.(cfg.authSecret) ?? '')
      if (secretVal === '') {
        throw Object.assign(new Error(`Secret "${cfg.authSecret}" is not configured`), { authFailed: true })
      }
      headers.Authorization = `Bearer ${secretVal}`
    }
    if (rtState.etag) headers['If-None-Match'] = rtState.etag
    if (rtState.lastModified) headers['If-Modified-Since'] = rtState.lastModified

    const tracksHealth = cfg.mode === 'health' || cfg.mode === 'both'
    const tracksChange = cfg.method !== 'HEAD' && (cfg.mode === 'change' || cfg.mode === 'both')
    const tracksRss = cfg.mode === 'rss'
    const safeUrl = redactUrlForBot(cfg.url)
    const sanitizeHttpError = (rawMessage) => {
      let msg = String(rawMessage ?? '')
      if (cfg.url && safeUrl && cfg.url !== safeUrl && msg.includes(cfg.url)) {
        msg = msg.split(cfg.url).join(safeUrl)
      }
      return msg.replace(/https?:\/\/[^\s"'<>]+/gi, m => redactUrlForBot(m))
    }

    let res
    try {
      const fetched = await fetchSafeProbe(cfg.url, {
        method: cfg.method,
        headers,
        fetchImpl: fetchImpl(),
        requestImpl: requestImpl(),
        lookup: lookupImpl(),
        allowLoopbackHttp: allowLoopbackHttp(),
        timeoutMs: fetchTimeoutMs(),
        env: proxyEnv(),
      })
      res = fetched.response
    } catch (error) {
      const safeErrMsg = sanitizeHttpError(error?.message ?? String(error))
      if (tracksHealth && error?.code !== 'bot/invalid') {
        const wasHealthy = rtState.lastHealthy
        rtState.lastHealthy = false
        rtState.lastStatus = 0
        if (rtState.baselined && wasHealthy !== false) {
          rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
          return {
            events: [{
              watchId: watchObj.id,
              source: { kind: 'http', id: watchObj.id, name: watchObj.name, actor: '', actorTrusted: false },
              trust: 'external_untrusted',
              threadKey: `http:${watchObj.id}`,
              entityKey: `http:${watchObj.id}:health`,
              eventType: 'http.health_down',
              dedupeKey: `http:${watchObj.id}:down:seq${rtState.changeSeq}`,
              title: `${watchObj.name} unreachable`,
              summary: `${watchObj.name} is unreachable (${safeErrMsg})`,
              body: `URL: ${safeUrl}\nError: ${safeErrMsg}`,
              meta: { url: safeUrl, status: 0, healthy: false },
            }],
            changed: true,
          }
        }
        rtState.baselined = true
        return { events: [], changed: false }
      }
      if (safeErrMsg !== String(error?.message ?? '')) {
        throw Object.assign(new Error(safeErrMsg), {
          ...(error?.code ? { code: error.code } : {}),
          ...(error?.authFailed ? { authFailed: true } : {}),
          ...(error?.rateLimited ? { rateLimited: true, backoffMs: error.backoffMs } : {}),
          ...(error?.authRevoked ? { authRevoked: true } : {}),
        })
      }
      throw error
    }

    const emitted = []
    if (res.status === 304) {
      await res.body?.cancel?.().catch(() => {})
      if (tracksHealth && rtState.baselined && rtState.lastHealthy === false) {
        rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
        emitted.push({
          watchId: watchObj.id,
          source: { kind: 'http', id: watchObj.id, name: watchObj.name, actor: '', actorTrusted: false },
          trust: 'external_untrusted',
          threadKey: `http:${watchObj.id}`,
          entityKey: `http:${watchObj.id}:health`,
          eventType: 'http.health_recovered',
          dedupeKey: `http:${watchObj.id}:recovered:seq${rtState.changeSeq}`,
          title: `${watchObj.name} recovered`,
          summary: `${watchObj.name} recovered (HTTP 304 Not Modified)`,
          body: `URL: ${safeUrl}\nStatus: 304`,
          meta: { url: safeUrl, status: 304, healthy: true },
        })
      }
      rtState.lastHealthy = true
      rtState.lastStatus = 304
      rtState.baselined = true
      return { events: emitted, changed: emitted.length > 0 }
    }

    const healthy = Array.isArray(cfg.expectedStatus) && cfg.expectedStatus.length > 0
      ? cfg.expectedStatus.includes(res.status)
      : (res.status >= 200 && res.status < 400)

    if (!healthy && !tracksHealth) {
      await res.body?.cancel?.().catch(() => {})
      if ((res.status === 401 || res.status === 403) && cfg.authSecret) {
        throw Object.assign(new Error(`HTTP authentication failed (${res.status})`), { authFailed: true })
      }
      throw new Error(`HTTP probe returned unexpected status ${res.status}`)
    }

    if (healthy) {
      const etag = res.headers?.get?.('etag')
      const lastModified = res.headers?.get?.('last-modified')
      if (etag) rtState.etag = etag
      if (lastModified) rtState.lastModified = lastModified
    }

    const prevHealthy = rtState.lastHealthy
    const prevHash = rtState.lastHash

    let text = ''
    if (tracksChange || tracksRss || !healthy) {
      text = await readBoundedText(res, cfg.maxBodyBytes)
    } else {
      await res.body?.cancel?.().catch(() => {})
    }

    if (tracksHealth && rtState.baselined && prevHealthy !== null && prevHealthy !== healthy) {
      rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
      emitted.push({
        watchId: watchObj.id,
        source: { kind: 'http', id: watchObj.id, name: watchObj.name, actor: '', actorTrusted: false },
        trust: 'external_untrusted',
        threadKey: `http:${watchObj.id}`,
        entityKey: `http:${watchObj.id}:health`,
        eventType: healthy ? 'http.health_recovered' : 'http.health_down',
        dedupeKey: `http:${watchObj.id}:${healthy ? 'up' : 'down'}:${res.status}:seq${rtState.changeSeq}`,
        title: healthy ? `${watchObj.name} recovered` : `${watchObj.name} unhealthy`,
        summary: healthy
          ? `${watchObj.name} recovered (HTTP ${res.status})`
          : `${watchObj.name} unhealthy (HTTP ${res.status})`,
        body: `URL: ${safeUrl}\nStatus: ${res.status}${text ? `\n\n${text.slice(0, 1500)}` : ''}`,
        meta: { url: safeUrl, status: res.status, healthy },
      })
    }

    if (tracksChange && healthy) {
      const hash = sha256(text)
      if (rtState.baselined && prevHash !== null && prevHash !== hash) {
        rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
        emitted.push({
          watchId: watchObj.id,
          source: { kind: 'http', id: watchObj.id, name: watchObj.name, actor: '', actorTrusted: false },
          trust: 'external_untrusted',
          threadKey: `http:${watchObj.id}`,
          entityKey: `http:${watchObj.id}:content`,
          eventType: 'http.content_changed',
          dedupeKey: `http:${watchObj.id}:hash:${hash.slice(0, 16)}:seq${rtState.changeSeq}`,
          title: `${watchObj.name} changed`,
          summary: `${watchObj.name} content changed (HTTP ${res.status}, sha256 ${hash.slice(0, 10)})`,
          body: `URL: ${safeUrl}\nStatus: ${res.status}\nPrevious hash: ${prevHash.slice(0, 12)}\nNew hash: ${hash.slice(0, 12)}\n\n${text.slice(0, 2000)}`,
          meta: { url: safeUrl, status: res.status, previousHash: prevHash, hash },
        })
      }
      rtState.lastHash = hash
    }

    if (tracksRss && healthy) {
      const seenRss = new Set(Array.isArray(rtState.seenRssIds) ? rtState.seenRssIds : [])
      const feedItems = parseFeedItems(text)
      for (const item of [...feedItems].reverse()) {
        if (seenRss.has(item.id)) {
          seenRss.delete(item.id)
          seenRss.add(item.id)
          continue
        }
        seenRss.add(item.id)
        if (!rtState.baselined) continue
        emitted.push({
          watchId: watchObj.id,
          source: { kind: 'http', id: watchObj.id, name: watchObj.name, actor: '', actorTrusted: false },
          trust: 'external_untrusted',
          threadKey: `rss:${watchObj.id}`,
          entityKey: `rss:${watchObj.id}:${sha256(item.id).slice(0, 12)}`,
          eventType: 'http.rss_item',
          dedupeKey: `rss:${watchObj.id}:${sha256(item.id).slice(0, 16)}`,
          title: item.title,
          summary: `${watchObj.name}: ${item.title}`,
          body: [
            item.title,
            ...(item.published ? [`Published: ${item.published}`] : []),
            ...(item.summary ? ['', item.summary] : []),
          ].join('\n'),
          meta: {
            url: item.link ? redactUrlForBot(item.link) : safeUrl,
            feedUrl: safeUrl,
            itemId: /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(item.id) ? redactUrlForBot(item.id) : item.id,
          },
        })
      }
      rtState.seenRssIds = [...seenRss].slice(-SEEN_CAP)
    }

    rtState.lastHealthy = healthy
    rtState.lastStatus = res.status
    rtState.baselined = true
    return { events: emitted, changed: emitted.length > 0 }
  }

  // --- Local Folder Snapshot Watch (strict path + symlink TOCTOU + budget fences) ---

  async function walkFolderSafe(rootReal, cfg = {}) {
    const extSet = Array.isArray(cfg.extensions) && cfg.extensions.length > 0 ? new Set(cfg.extensions) : null
    const ignores = new Set([...DEFAULT_FOLDER_IGNORES, ...(cfg.ignore ?? [])])
    const maxDepth = cfg.maxDepth ?? DEFAULT_FOLDER_MAX_DEPTH
    const maxFiles = cfg.maxFiles ?? DEFAULT_FOLDER_MAX_FILES
    const rawVisited = Number(cfg.maxVisitedEntries ?? eventsCfg().maxFolderVisitedEntries ?? DEFAULT_FOLDER_MAX_VISITED)
    const maxVisited = Math.max(10, Math.min(MAX_FOLDER_VISITED, Number.isFinite(rawVisited) ? Math.round(rawVisited) : DEFAULT_FOLDER_MAX_VISITED))
    const rawWalkMs = Number(cfg.maxWalkMs ?? eventsCfg().maxFolderWalkMs ?? DEFAULT_FOLDER_MAX_WALK_MS)
    const maxWalkMs = Math.max(50, Math.min(MAX_FOLDER_WALK_MS, Number.isFinite(rawWalkMs) ? Math.round(rawWalkMs) : DEFAULT_FOLDER_MAX_WALK_MS))

    const now = typeof cfg.now === 'function' ? cfg.now : () => Date.now()
    const startedAt = now()
    const snapshot = {}
    const visitedDirs = new Set()
    let count = 0
    let visitedEntries = 0
    let truncated = false
    let truncatedReason = null
    let rootWalked = false

    const canNoFollowDir = process.platform !== 'win32'
      && fsConstants.O_NOFOLLOW !== undefined
      && fsConstants.O_DIRECTORY !== undefined
    const yieldToEventLoop = () => new Promise(resolveYield => setImmediate(resolveYield))

    const reject = () => ({
      snapshot,
      truncated,
      truncatedReason,
      visitedEntries,
      elapsedMs: Date.now() - startedAt,
      canonicalRoot: null,
      rootIdentity: null,
      rootErrorCode: rootError?.code ?? null,
      rootErrorMessage: rootError?.message ?? null,
    })

    // Permission/IO failures on the ROOT directory (EACCES/EPERM/EIO) are NOT the same as a
    // transient root swap: the watch path is broken and the operator must find out through
    // consecutive-error circuit breaking instead of a silent healthy-looking no-op. Only the
    // first root-level failure is recorded; swap rejections (symlink, identity mismatch,
    // ENOENT/ENOTDIR disappearance) never set it.
    const ROOT_IO_CODES = new Set(['EACCES', 'EPERM', 'EIO'])
    let rootError = null
    const recordRootIoError = (error) => {
      if (rootError === null && error && ROOT_IO_CODES.has(error.code)) {
        rootError = { code: error.code, message: String(error.message ?? error.code) }
      }
    }

    const rootAbs = resolve(String(rootReal))
    let rootLst
    try { rootLst = await lstatAsync(rootAbs) } catch (error) { recordRootIoError(error); rootLst = null }
    if (!rootLst || rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
      return reject()
    }
    const rootIdentity = { dev: rootLst.dev, ino: rootLst.ino }
    // When the caller pins the root identity approved during policy validation (probeFolder),
    // the object observed at walk start must BE that very object — otherwise the path was
    // re-pointed at a different real directory between validation and traversal.
    if (cfg.expectedRootIdentity && !identityMatches(rootIdentity, cfg.expectedRootIdentity)) {
      return reject()
    }
    // Open the root itself with O_NOFOLLOW and confirm the opened directory is the same
    // filesystem object lstat just saw. lstat, realpathSync and realpathAsync are separate
    // lookups; without this an attacker racing a rename/symlink swap between them could
    // redirect the canonical resolution into another Bot's private tree while every string
    // check still passes for the pre-swap path. Same discipline verifyRealDir applies below.
    if (canNoFollowDir) {
      let rootHandle = null
      try {
        rootHandle = await openAsync(rootAbs, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
        const fst = await rootHandle.stat()
        if (!fst.isDirectory() || fst.dev !== rootLst.dev || fst.ino !== rootLst.ino) return reject()
      } catch (error) {
        recordRootIoError(error)
        return reject()
      } finally {
        if (rootHandle !== null) {
          try { await rootHandle.close() } catch { /* ignore */ }
        }
      }
    }
    // Reject any symlink or NTFS junction in ancestor segments (JS realpathSync resolves
    // symlinks/junctions while preserving Windows 8.3 short names, so mismatch proves a link).
    let jsRealRoot
    try { jsRealRoot = realpathSync(rootAbs) } catch (error) { recordRootIoError(error); jsRealRoot = null }
    if (!jsRealRoot || !sameHostPath(jsRealRoot, rootAbs)) {
      return reject()
    }
    let canonicalRoot
    try { canonicalRoot = await realpathAsync(rootAbs) } catch (error) { recordRootIoError(error); canonicalRoot = null }
    if (!canonicalRoot || isGuardedDataPath(canonicalRoot)) {
      return reject()
    }
    // Re-verify the RESOLVED root's own identity: lstat the canonical path, require a real
    // directory (never a symlink), and when either side reports an inode demand both paths
    // resolve to the same filesystem object. Re-resolving the canonical path must be a
    // fixpoint and it must stay outside guarded data roots — otherwise the two independent
    // resolutions disagreed mid-flight (a swap) and nothing about this root is trustworthy.
    let canonLst
    try { canonLst = await lstatAsync(canonicalRoot) } catch (error) { recordRootIoError(error); canonLst = null }
    if (!canonLst || canonLst.isSymbolicLink() || !canonLst.isDirectory()) {
      return reject()
    }
    if ((rootLst.ino || canonLst.ino) && (canonLst.dev !== rootLst.dev || canonLst.ino !== rootLst.ino)) {
      return reject()
    }
    let canonFixpoint
    try { canonFixpoint = await realpathAsync(canonicalRoot) } catch (error) { recordRootIoError(error); canonFixpoint = null }
    if (!canonFixpoint || !sameHostPath(canonFixpoint, canonicalRoot) || isGuardedDataPath(canonicalRoot)) {
      return reject()
    }
    if (cfg.strictRootReal === true && !sameHostPath(canonicalRoot, rootAbs)) {
      return reject()
    }

    async function verifyRealDir(dirPath, expectedParentReal, entryName, errSink = null) {
      let lst
      try { lst = await lstatAsync(dirPath) } catch (error) { errSink?.(error); return null }
      if (lst.isSymbolicLink() || !lst.isDirectory()) return null
      if (canNoFollowDir) {
        let handle = null
        try {
          handle = await openAsync(dirPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
          const fst = await handle.stat()
          if (!fst.isDirectory() || fst.dev !== lst.dev || fst.ino !== lst.ino) return null
        } catch (error) {
          errSink?.(error)
          return null
        } finally {
          if (handle !== null) {
            try { await handle.close() } catch { /* ignore */ }
          }
        }
      }
      let real
      try { real = await realpathAsync(dirPath) } catch (error) { errSink?.(error); return null }
      if (!within(real, canonicalRoot) || isGuardedDataPath(real)) return null
      if (expectedParentReal !== null && !sameHostPath(real, resolve(expectedParentReal, entryName))) return null
      const key = lst.ino ? `${lst.dev}:${lst.ino}` : foldHostPath(real)
      return { real, key, dev: lst.dev, ino: lst.ino }
    }

    // Re-observe the ROOT directory object at any point during the walk: lstat the canonical
    // path, require a real directory (never a symlink), and demand the device/inode identity
    // observed at walk start. On non-Windows the O_NOFOLLOW fd cross-check closes the
    // lstat-then-open window. A mid-walk real-directory rename swap never involves a symlink
    // and leaves every path string unchanged, so only this object re-verification can catch
    // it; a compromised or unreadable root yields ok:false and the entire snapshot must be
    // discarded rather than committed partially.
    async function verifyRootObject() {
      let obs
      try { obs = await lstatAsync(canonicalRoot) } catch (error) {
        recordRootIoError(error)
        return { ok: false, identity: null }
      }
      if (!obs || obs.isSymbolicLink() || !obs.isDirectory()) return { ok: false, identity: null }
      if (canNoFollowDir) {
        let handle = null
        try {
          handle = await openAsync(canonicalRoot, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
          const fst = await handle.stat()
          if (!fst.isDirectory() || fst.dev !== obs.dev || fst.ino !== obs.ino) return { ok: false, identity: null }
        } catch (error) {
          recordRootIoError(error)
          return { ok: false, identity: null }
        } finally {
          if (handle !== null) {
            try { await handle.close() } catch { /* ignore */ }
          }
        }
      }
      if (!identityMatches({ dev: obs.dev, ino: obs.ino }, rootIdentity)) return { ok: false, identity: null }
      return { ok: true, identity: { dev: obs.dev, ino: obs.ino } }
    }

    // Control-flow signal for a compromised/unreadable root or swapped child directory
    // detected mid-walk: the outer driver catches it, discards the whole snapshot, and fails closed.
    const rootCompromised = () => Object.assign(new Error('folder watch directory object changed or became unreadable mid-walk'), { code: 'dsbot/root-compromised' })

    // Start the traversal time budget AFTER initial root verification succeeds so slow root
    // pre-flight syscalls cannot exhaust maxWalkMs before depth-0 is walked and misclassify a
    // budget timeout as a root-verification security failure.
    const walkStartedAt = now()

    async function visit(dirReal, depth, expectedDirIdentity = null) {
      if (depth > maxDepth) return
      if (count >= maxFiles) {
        truncated = true
        truncatedReason ??= 'max_files'
        return
      }
      if (visitedEntries >= maxVisited) {
        truncated = true
        truncatedReason ??= 'max_visited'
        return
      }
      if (depth > 0 && now() - walkStartedAt >= maxWalkMs) {
        truncated = true
        truncatedReason ??= 'max_walk_ms'
        return
      }

      const dirInfo = await verifyRealDir(dirReal, null, null, depth === 0 ? recordRootIoError : null)
      if (!dirInfo || !sameHostPath(dirInfo.real, dirReal)) return
      // Pin EVERY visited directory (depth-0 root AND every descended child directory) to the
      // filesystem object identity verified before entering visit(). A real-directory rename
      // swap on either the root or a child directory leaves path strings unchanged and never
      // involves a symlink, so only device/inode comparison catches it.
      const pinnedIdentity = depth === 0 ? rootIdentity : expectedDirIdentity
      if (pinnedIdentity && !identityMatches({ dev: dirInfo.dev, ino: dirInfo.ino }, pinnedIdentity)) {
        if (depth === 0) return
        throw rootCompromised()
      }
      if (visitedDirs.has(dirInfo.key)) return
      visitedDirs.add(dirInfo.key)

      // Internal seam (never part of the public watch config surface — validateConfig strips
      // unknown keys and probeFolder pins it through rt.config.events): lets regression tests
      // inject a deterministic root swap exactly between root validation and readdir.
      if (depth === 0) {
        const rootHook = cfg._onBeforeRootReaddir ?? eventsCfg()._onBeforeRootReaddir
        if (typeof rootHook === 'function') await rootHook(dirReal)
        // Deterministic root IO fault injection: containers running as root (Colab, most CI)
        // bypass chmod-based permission enforcement entirely, so EACCES on the root listing
        // cannot be reproduced with real permissions there. This seam reproduces the exact
        // state transition a failed listing produces; every downstream behavior — error
        // surfacing, circuit breaking, snapshot preservation — is real production code.
        const ioFault = cfg._rootIoFault ?? eventsCfg()._rootIoFault
        if (typeof ioFault === 'function') {
          const injected = await ioFault(dirReal)
          if (injected) {
            const injectedError = injected instanceof Error
              ? injected
              : Object.assign(new Error(`simulated root IO failure: ${injected}`), { code: String(injected) })
            recordRootIoError(injectedError)
            return
          }
        }
      }

      let entries
      try {
        entries = await readdirAsync(dirReal, { withFileTypes: true })
      } catch (error) {
        if (depth === 0) recordRootIoError(error)
        return
      }
      // Post-readdir checks close swap windows: the path must still resolve to the same
      // real location, and the directory object itself must still match its pinned dev/ino
      // identity (both for the depth-0 root and for every descended child directory).
      try {
        const afterReal = await realpathAsync(dirReal)
        if (!sameHostPath(afterReal, dirReal) || !within(afterReal, canonicalRoot) || isGuardedDataPath(afterReal)) {
          if (depth === 0) return
          throw rootCompromised()
        }
      } catch (error) {
        if (error?.code === 'dsbot/root-compromised') throw error
        if (depth === 0) recordRootIoError(error)
        return
      }
      if (pinnedIdentity) {
        let afterLst
        let afterLstErr = null
        try { afterLst = await lstatAsync(dirReal) } catch (error) {
          afterLstErr = error
          if (depth === 0) recordRootIoError(error)
          afterLst = null
        }
        if (!afterLst) {
          if (depth === 0 || afterLstErr?.code === 'ENOENT') return
          throw rootCompromised()
        }
        if (afterLst.isSymbolicLink() || !afterLst.isDirectory()) {
          if (depth === 0) return
          throw rootCompromised()
        }
        if (canNoFollowDir) {
          let afterHandle = null
          try {
            afterHandle = await openAsync(dirReal, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
            const fst = await afterHandle.stat()
            if (!fst.isDirectory() || fst.dev !== afterLst.dev || fst.ino !== afterLst.ino) {
              if (depth === 0) return
              throw rootCompromised()
            }
          } catch (error) {
            if (error?.code === 'dsbot/root-compromised') throw error
            if (depth === 0) {
              recordRootIoError(error)
              return
            }
            if (error?.code === 'ELOOP' || error?.code === 'ENOTDIR') throw rootCompromised()
            return
          } finally {
            if (afterHandle !== null) {
              try { await afterHandle.close() } catch { /* ignore */ }
            }
          }
        }
        if (!identityMatches({ dev: afterLst.dev, ino: afterLst.ino }, pinnedIdentity)) {
          if (depth === 0) return
          throw rootCompromised()
        }
        if (depth === 0) rootWalked = true
      }

      for (const entry of entries) {
        visitedEntries += 1
        if ((visitedEntries % FOLDER_WALK_YIELD_EVERY) === 0) {
          await yieldToEventLoop()
        }
        if (visitedEntries > maxVisited) {
          truncated = true
          truncatedReason ??= 'max_visited'
          break
        }
        if ((typeof cfg.now === 'function' || (visitedEntries & 63) === 0) && now() - walkStartedAt >= maxWalkMs) {
          truncated = true
          truncatedReason ??= 'max_walk_ms'
          break
        }
        if (count >= maxFiles) {
          truncated = true
          truncatedReason ??= 'max_files'
          break
        }
        if (ignores.has(entry.name)) continue
        // Never follow ANY symbolic link (file or directory) during folder walks.
        if (entry.isSymbolicLink()) continue

        const full = join(dirReal, entry.name)
        let lst
        try {
          lst = await lstatAsync(full)
        } catch {
          continue
        }
        if (lst.isSymbolicLink()) continue

        if (lst.isDirectory()) {
          const child = await verifyRealDir(full, dirReal, entry.name)
          if (!child) continue
          if (!identityMatches({ dev: child.dev, ino: child.ino }, { dev: lst.dev, ino: lst.ino })) {
            throw rootCompromised()
          }
          // Internal seam (same discipline as _onBeforeRootReaddir): regression tests inject a
          // deterministic swap (root OR child directory) exactly before descending.
          const descendHook = cfg._onBeforeChildDescend ?? eventsCfg()._onBeforeChildDescend
          if (typeof descendHook === 'function') await descendHook({ childReal: child.real, parentReal: dirReal, depth })
          // Re-verify the ROOT object before every descent, and pass the verified child's
          // dev/ino into visit() so swapping either the root OR the child directory is caught
          // within Node.js's path-based `node:fs` API (no cross-platform `openat`/`fdopendir`
          // primitive exists in `node:fs` or on Windows).
          const rootCheck = await verifyRootObject()
          if (!rootCheck.ok) throw rootCompromised()
          await visit(child.real, depth + 1, { dev: child.dev, ino: child.ino })
          continue
        }
        if (!lst.isFile()) continue
        if (extSet && !extSet.has(extOf(entry.name))) continue

        let fileReal
        try { fileReal = await realpathAsync(full) } catch { continue }
        if (!sameHostPath(fileReal, resolve(dirReal, entry.name)) || !within(fileReal, canonicalRoot) || isGuardedDataPath(fileReal)) {
          continue
        }
        const rel = relative(canonicalRoot, fileReal).replace(/\\/g, '/')
        snapshot[rel] = { size: lst.size, mtimeMs: Math.round(lst.mtimeMs) }
        count += 1
      }
    }

    try {
      await visit(canonicalRoot, 0, rootIdentity)
    } catch (error) {
      if (error?.code !== 'dsbot/root-compromised') throw error
      // The root object changed or became unreadable mid-walk: every byte already collected
      // may belong to a foreign tree, so the entire snapshot is discarded and the walk fails
      // closed. Permission/IO failures surface through rootErrorCode for circuit breaking.
      for (const key of Object.keys(snapshot)) delete snapshot[key]
      return reject()
    }
    // Final post-walk verification: the object identity is re-read NOW (never the stale
    // walk-start copy), so a swap landing inside the iteration window but stable at walk end
    // is still caught, and probeFolder's approval-time comparison binds to a fresh identity.
    const finalRoot = await verifyRootObject()
    if (!finalRoot.ok) {
      for (const key of Object.keys(snapshot)) delete snapshot[key]
      return reject()
    }
    // canonicalRoot is exposed ONLY when the root itself was verified, read, and re-verified
    // as the approved filesystem object. When depth-0 verification or reading fails (swap,
    // deletion, permission loss) the walk may hold a partial or empty snapshot but callers
    // must fail closed instead of committing it — hence canonicalRoot/rootIdentity null.
    return {
      snapshot,
      truncated,
      truncatedReason,
      visitedEntries,
      elapsedMs: Date.now() - startedAt,
      canonicalRoot: rootWalked ? canonicalRoot : null,
      rootIdentity: rootWalked ? finalRoot.identity : null,
      rootErrorCode: rootError?.code ?? null,
      rootErrorMessage: rootError?.message ?? null,
    }
  }

  function extOf(name) {
    const idx = name.lastIndexOf('.')
    return idx > 0 ? name.slice(idx).toLowerCase() : ''
  }

  async function probeFolder(watchObj, rtState) {
    const cfg = watchObj.config
    const isUser = watchObj.createdBy === 'user'
    const callerBotId = isUser ? undefined : watchObj.createdBy
    // Re-validate path on EVERY poll against symlink swaps or deleted/moved roots, and capture
    // the approved root's filesystem object identity at validation time.
    const approvedRoot = await resolveSafeFolderRoot(cfg.path, { isUser, callerBotId, target: watchObj.target })
    const realRoot = approvedRoot.realPath
    const privateOwnerBotId = findPrivateOwnerBotIdForFolder(realRoot)
    const walkedAt = Date.now()
    const walk = await walkFolderSafe(realRoot, { ...cfg, strictRootReal: true, expectedRootIdentity: approvedRoot.rootIdentity })
    // A permission/IO failure on the root directory is NOT a transient swap: the watch path
    // is broken and must surface through consecutive-error circuit breaking instead of a
    // silent healthy-looking no-op. The previous folderSnapshot is preserved untouched by
    // throwing before any commit — pollWatch increments errorCount and eventually pauses the
    // watch with an operator-visible alert.
    if (walk.rootErrorCode) {
      throw Object.assign(
        new Error(`Folder watch root unreadable (${walk.rootErrorCode}): ${walk.rootErrorMessage ?? realRoot}`),
        { code: 'bot/folder-root-unreadable' },
      )
    }
    // Fail closed — never commit a snapshot — unless the walk re-verified the root it actually
    // traversed is the very same directory object resolveSafeFolderRoot approved. Throwing
    // `bot/folder-root-unverified` preserves the prior snapshot untouched and surfaces the
    // failure to pollWatch (incrementing errorCount/lastError) instead of treating repeated
    // root-swap rejections as healthy polls that silently reset errorCount to zero.
    if (!walk.canonicalRoot
      || !sameHostPath(walk.canonicalRoot, realRoot)
      || !identityMatches(walk.rootIdentity, approvedRoot.rootIdentity)
      || findPrivateOwnerBotIdForFolder(walk.canonicalRoot) !== privateOwnerBotId) {
      throw Object.assign(
        new Error(`Folder watch root verification failed during walk: ${realRoot}`),
        { code: 'bot/folder-root-unverified' },
      )
    }
    const current = walk.snapshot
    const prev = rtState.folderSnapshot
    // A Bot that looks after a folder also works in it. Its own changes must not wake it: what
    // it runs may write there each time, and it would never come to rest. What somebody else
    // changed in the meantime it sees in that turn, or in its next look.
    const own = watchObj.duty !== undefined && rt.workedSince?.(watchObj.duty, rtState.folderAt ?? 0) === true
    rtState.folderAt = walkedAt

    let nextSnapshot
    if (walk.truncated && prev && typeof prev === 'object') {
      const maxFiles = cfg.maxFiles ?? DEFAULT_FOLDER_MAX_FILES
      const snapshotCap = Math.max(Object.keys(current).length, maxFiles * 2)
      const merged = { ...prev, ...current }
      if (Object.keys(merged).length > snapshotCap) {
        const currentKeys = new Set(Object.keys(current))
        const unseenPrev = Object.entries(prev)
          .filter(([rel]) => !currentKeys.has(rel))
          .sort(([, a], [, b]) => (Number(b?.mtimeMs) || 0) - (Number(a?.mtimeMs) || 0))
        const keepUnseenCount = Math.max(0, snapshotCap - currentKeys.size)
        nextSnapshot = { ...current }
        for (const [rel, meta] of unseenPrev.slice(0, keepUnseenCount)) {
          nextSnapshot[rel] = meta
        }
      } else {
        nextSnapshot = merged
      }
    } else {
      nextSnapshot = current
    }
    rtState.folderSnapshot = nextSnapshot
    rtState.lastWalkStats = {
      visitedEntries: walk.visitedEntries,
      elapsedMs: walk.elapsedMs,
      truncated: walk.truncated,
      truncatedReason: walk.truncatedReason,
    }
    if (!rtState.baselined || !prev || typeof prev !== 'object' || own) {
      rtState.baselined = true
      return { events: [], changed: false }
    }

    const created = []
    const modified = []
    const deleted = []
    for (const [rel, meta] of Object.entries(current)) {
      if (!Object.prototype.hasOwnProperty.call(prev, rel)) {
        created.push(rel)
      } else if (prev[rel].size !== meta.size || prev[rel].mtimeMs !== meta.mtimeMs) {
        modified.push(rel)
      }
    }
    if (!walk.truncated) {
      for (const rel of Object.keys(prev)) {
        if (!Object.prototype.hasOwnProperty.call(current, rel)) {
          deleted.push(rel)
        }
      }
    }

    if (created.length === 0 && modified.length === 0 && deleted.length === 0) {
      return { events: [], changed: false }
    }

    created.sort()
    modified.sort()
    deleted.sort()
    rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
    const parts = []
    if (created.length > 0) parts.push(`+${created.length} created`)
    if (modified.length > 0) parts.push(`~${modified.length} modified`)
    if (deleted.length > 0) parts.push(`-${deleted.length} deleted`)

    const bodyLines = [`Folder: ${realRoot}`]
    if (created.length > 0) bodyLines.push('', `Created (${created.length}):`, ...created.slice(0, 30).map(p => `+ ${p}`))
    if (modified.length > 0) bodyLines.push('', `Modified (${modified.length}):`, ...modified.slice(0, 30).map(p => `~ ${p}`))
    if (deleted.length > 0) bodyLines.push('', `Deleted (${deleted.length}):`, ...deleted.slice(0, 30).map(p => `- ${p}`))

    const diffSig = sha256(JSON.stringify({ created, modified, deleted })).slice(0, 16)
    return {
      events: [{
        watchId: watchObj.id,
        source: { kind: 'folder', id: watchObj.id, name: watchObj.name, actor: '', actorTrusted: false },
        trust: 'external_untrusted',
        threadKey: `folder:${watchObj.id}`,
        entityKey: `folder:${watchObj.id}`,
        eventType: 'folder.changed',
        dedupeKey: `folder:${watchObj.id}:${diffSig}:seq${rtState.changeSeq}`,
        title: `${watchObj.name}: ${parts.join(', ')}`,
        summary: `Folder ${watchObj.name} changed (${parts.join(', ')})`,
        body: bodyLines.join('\n'),
        ...(privateOwnerBotId ? {
          privateBotId: privateOwnerBotId,
          sourceScope: { kind: 'folder', botId: privateOwnerBotId, private: true },
        } : {}),
        meta: {
          path: realRoot,
          created: created.slice(0, 50),
          modified: modified.slice(0, 50),
          deleted: deleted.slice(0, 50),
        },
      }],
      changed: true,
    }
  }

  // --- Mail Unread Watch (reuses existing mail connector, degrades gracefully) ---

  async function probeMail(watchObj, rtState) {
    const cfg = watchObj.config
    const offFor = Array.isArray(rt.state?.connectors?.mail?.offFor) ? rt.state.connectors.mail.offFor : []
    const mailAccess = checkMailOffForAccess({ target: watchObj.target, createdBy: watchObj.createdBy })
    if (!mailAccess.allowed) {
      return { events: [], changed: false, skipped: mailAccess.skipped }
    }
    await rt.loadSecrets?.()
    if (rt.secretStoreStatus?.().locked === true) {
      return { events: [], changed: false, skippedLocked: true }
    }

    const unreadOnly = cfg.unreadOnly !== false
    let messages = null
    if (typeof eventsCfg().mailSearch === 'function') {
      const res = await eventsCfg().mailSearch({
        unread: unreadOnly,
        unreadOnly,
        folder: cfg.folder || 'INBOX',
        ...(cfg.account ? { account: cfg.account } : {}),
        ...(cfg.from ? { from: cfg.from } : {}),
        ...(cfg.subject ? { subject: cfg.subject } : {}),
        limit: cfg.limit ?? 20,
      })
      messages = Array.isArray(res) ? res : (Array.isArray(res?.messages) ? res.messages : [])
    } else if (typeof rt.mailSearchUnread === 'function') {
      const candidateBotId = watchObj.createdBy !== 'user'
        ? watchObj.createdBy
        : (watchObj.target?.kind === 'bot' ? watchObj.target.botId : undefined)
      const res = await rt.mailSearchUnread({
        botId: candidateBotId,
        folder: cfg.folder || 'INBOX',
        ...(cfg.account ? { account: cfg.account } : { perAccount: true }),
        ...(cfg.from ? { from: cfg.from } : {}),
        ...(cfg.subject ? { subject: cfg.subject } : {}),
        unread: unreadOnly,
        limit: cfg.limit ?? 20,
      })
      if (res?.skipped) {
        if (res.skipped === 'mail_account_ambiguous') {
          throw new Error('Multiple mail accounts are connected; specify config.account on the Mail Watch')
        }
        return { events: [], changed: false, skipped: res.skipped }
      }
      if (res?.error) {
        if (/not configured|no mail|not set up|off/i.test(String(res.error))) {
          return { events: [], changed: false, skipped: 'mail_not_configured' }
        }
        throw new Error(String(res.error))
      }
      messages = Array.isArray(res?.messages) ? res.messages : (Array.isArray(res) ? res : [])
    } else {
      const view = rt.mailView?.()
      const accounts = Array.isArray(view?.accounts) ? view.accounts : []
      const searchTool = Array.isArray(rt.teamTools) ? rt.teamTools.find(t => t?.name === 'mail_search') : null
      if (accounts.length === 0 || !searchTool) {
        // Graceful degradation when mail is not configured.
        return { events: [], changed: false, skipped: 'mail_not_configured' }
      }
      const candidateBotId = watchObj.createdBy !== 'user'
        ? watchObj.createdBy
        : (watchObj.target?.kind === 'bot' ? watchObj.target.botId : valuesOf(rt.state?.bots).find(b => !b.private && !offFor.includes(b.id))?.id)
      const sessionId = candidateBotId ? rt.chatOf?.(candidateBotId) : undefined
      if (!sessionId) {
        return { events: [], changed: false, skipped: 'mail_no_session' }
      }
      const rawRes = await searchTool.execute(
        {
          unread: unreadOnly,
          folder: cfg.folder || 'INBOX',
          ...(cfg.account ? { account: cfg.account } : {}),
          ...(cfg.from ? { from: cfg.from } : {}),
          ...(cfg.subject ? { subject: cfg.subject } : {}),
          limit: cfg.limit ?? 20,
        },
        { agent: { id: sessionId }, sessionId },
      )
      const rawText = typeof rawRes === 'string'
        ? rawRes
        : (typeof rawRes?.content === 'string' ? rawRes.content : null)
      const parsed = rawText !== null ? safeJsonParse(rawText, null) : rawRes
      if (parsed && typeof parsed === 'object') {
        if (parsed.error) {
          if (/not configured|no mail|not set up|off/i.test(String(parsed.error))) {
            return { events: [], changed: false, skipped: 'mail_not_configured' }
          }
          throw new Error(String(parsed.error))
        }
        messages = Array.isArray(parsed.messages) ? parsed.messages : (Array.isArray(parsed) ? parsed : [])
      } else if (typeof rawText === 'string') {
        const trimmed = rawText.trim()
        if (/^no matching mail\.?$/i.test(trimmed)) {
          messages = []
        } else if (/no mail account|turned off|not configured/i.test(trimmed)) {
          return { events: [], changed: false, skipped: 'mail_not_configured' }
        } else if (/^only bots on the team/i.test(trimmed) || /^name the account:/i.test(trimmed)) {
          throw new Error(trimmed)
        } else {
          // Parse formatted mail_search lines: `- [uid] date from → to — subject (unread)`
          messages = []
          for (const line of trimmed.split(/\r?\n/)) {
            const m = /^-\s*\[([^\]]+)\]\s+(\S+)\s+(.+?)\s+→\s+(.+?)\s+—\s+(.+?)(?:\s+\(unread\))?(?:\s+★)?$/.exec(line.trim())
            if (m) {
              messages.push({ uid: m[1], date: m[2], from: m[3].trim(), to: m[4].trim(), subject: m[5].trim() })
            }
          }
        }
      } else {
        return { events: [], changed: false }
      }
    }

    const seenUids = new Set(Array.isArray(rtState.seenMailUids) ? rtState.seenMailUids : [])
    const maxEmit = Math.max(1, Number.isFinite(Number(cfg.limit)) ? Math.floor(Number(cfg.limit)) : 20)
    const folderName = cfg.folder || 'INBOX'
    const emitted = []

    if (!rtState.baselined) {
      // Seed baseline with every bounded candidate across all accounts without emitting events.
      for (const msg of [...messages].reverse()) {
        const uid = String(msg?.uid ?? msg?.id ?? '')
        if (!uid) continue
        const msgAccount = String(cfg.account || msg?.accountId || msg?.accountEmail || '')
        const key = `${msgAccount}:${folderName}:${uid}`
        seenUids.delete(key)
        seenUids.add(key)
      }
      rtState.seenMailUids = [...seenUids].slice(-SEEN_CAP)
      rtState.baselined = true
      return { events: [], changed: false }
    }

    // Filter out already-seen account-scoped UIDs BEFORE applying the fair global limit so
    // old unchanged unread mail in one account never crowds out newly arrived mail in another,
    // and excess unseen arrivals remain unmarked for delivery on subsequent polls.
    const unseenByAccount = new Map()
    const seenInBatch = new Set()
    for (let order = 0; order < messages.length; order += 1) {
      const msg = messages[order]
      const uid = String(msg?.uid ?? msg?.id ?? '')
      if (!uid) continue
      const msgAccount = String(cfg.account || msg?.accountId || msg?.accountEmail || '')
      const key = `${msgAccount}:${folderName}:${uid}`
      if (seenUids.has(key)) {
        seenUids.delete(key)
        seenUids.add(key)
        continue
      }
      if (seenInBatch.has(key)) continue
      seenInBatch.add(key)
      let bucket = unseenByAccount.get(msgAccount)
      if (!bucket) {
        bucket = []
        unseenByAccount.set(msgAccount, bucket)
      }
      bucket.push({ msg, uid, msgAccount, key, order })
    }

    const selected = []
    if (unseenByAccount.size <= 1) {
      const only = unseenByAccount.values().next().value ?? []
      selected.push(...only.slice(0, maxEmit))
    } else {
      const buckets = [...unseenByAccount.values()]
      for (let round = 0; selected.length < maxEmit; round += 1) {
        let progressed = false
        for (const bucket of buckets) {
          if (round < bucket.length) {
            selected.push(bucket[round])
            progressed = true
            if (selected.length >= maxEmit) break
          }
        }
        if (!progressed) break
      }
    }

    // Restore oldest-first emission order from the newest-first input order so multi-account
    // round-robin interleaving never causes out-of-order alerts (e.g., one-shot watches).
    selected.sort((a, b) => b.order - a.order)
    for (const { msg, uid, msgAccount, key } of selected) {
      seenUids.add(key)
      const from = String(msg.from ?? '')
      const subject = String(msg.subject ?? '(no subject)')
      emitted.push({
        watchId: watchObj.id,
        source: { kind: 'mail', id: watchObj.id, name: watchObj.name, actor: from, actorTrusted: false },
        trust: 'external_untrusted',
        threadKey: `mail:${folderName}:${msgAccount ? `${msgAccount}:` : ''}${uid}`,
        entityKey: `mail:${watchObj.id}:${msgAccount ? `${msgAccount}:` : ''}${uid}`,
        eventType: 'mail.unread',
        dedupeKey: `mail:${watchObj.id}:${key}`,
        title: subject,
        summary: `New mail from ${from || 'unknown'}: ${subject}`,
        body: [
          `From: ${from}`,
          `Subject: ${subject}`,
          ...(msg.date ? [`Date: ${msg.date}`] : []),
          ...(msg.snippet || msg.text ? ['', String(msg.snippet ?? msg.text).slice(0, 1500)] : []),
        ].join('\n'),
        meta: {
          uid,
          folder: folderName,
          ...(msgAccount ? { account: msgAccount } : {}),
          ...(msg.accountEmail ? { accountEmail: msg.accountEmail } : {}),
          from,
          subject,
        },
      })
    }

    rtState.seenMailUids = [...seenUids].slice(-SEEN_CAP)
    rtState.baselined = true
    return { events: emitted, changed: emitted.length > 0 }
  }

  function safeJsonParse(str, fallback) {
    try { return JSON.parse(str) } catch { return fallback }
  }

  // --- Polling execution + scheduling (lock-holding host only) ---

  const queuedPollIds = new Set()
  const probeWaiters = []
  let activeProbeCount = 0

  function maxConcurrentProbes() {
    const raw = eventsCfg().maxConcurrentProbes
    if (raw === Infinity || raw === false) return Infinity
    if (raw === undefined || raw === null) return DEFAULT_MAX_CONCURRENT_PROBES
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_CONCURRENT_PROBES
    return Math.floor(n)
  }

  async function acquireProbeSlot(watchId) {
    const cap = maxConcurrentProbes()
    if (activeProbeCount < cap) {
      activeProbeCount += 1
      return true
    }
    queuedPollIds.add(watchId)
    let granted = false
    try {
      granted = await new Promise((resolveSlot) => {
        probeWaiters.push({ watchId, resolve: resolveSlot })
      })
    } finally {
      queuedPollIds.delete(watchId)
    }
    return granted
  }

  function releaseProbeSlot() {
    if (disposed) {
      activeProbeCount = Math.max(0, activeProbeCount - 1)
      while (probeWaiters.length > 0) {
        const waiter = probeWaiters.shift()
        waiter.resolve(false)
      }
      return
    }
    const cap = maxConcurrentProbes()
    if (probeWaiters.length > 0 && activeProbeCount <= cap) {
      // Transfer the slot directly to the next FIFO waiter without decrementing
      // activeProbeCount so concurrent arrivals cannot overtake or exceed cap.
      const waiter = probeWaiters.shift()
      waiter.resolve(true)
      return
    }
    activeProbeCount = Math.max(0, activeProbeCount - 1)
  }

  function drainProbeWaiters() {
    while (probeWaiters.length > 0) {
      const waiter = probeWaiters.shift()
      waiter.resolve(false)
    }
    queuedPollIds.clear()
  }

  async function pollWatch(id, { nowMs, manual = false, token: explicitToken } = {}) {
    const token = captureToken(explicitToken)
    const initialWatch = router.getWatch(id)
    if (!initialWatch || !EXTERNAL_WATCH_KINDS.has(initialWatch.kind)) {
      throw invalid(`Unknown external watch "${id}"`)
    }
    if (!initialWatch.enabled || initialWatch.status !== 'active') {
      return { ok: true, skipped: 'inactive', emitted: 0, watch: initialWatch }
    }
    if (running.has(id)) return { ok: true, skipped: 'in_flight', emitted: 0, watch: initialWatch }
    if (!manual && queuedPollIds.has(id)) {
      return { ok: true, skipped: 'queued', emitted: 0, watch: initialWatch }
    }

    const granted = await acquireProbeSlot(id)
    if (!granted) {
      return { ok: false, skipped: 'stale_lease', emitted: 0 }
    }

    let slotReleased = false
    const releaseOnce = () => {
      if (!slotReleased) {
        slotReleased = true
        releaseProbeSlot()
      }
    }

    if (!isTokenValid(token)) {
      releaseOnce()
      return { ok: false, skipped: 'stale_lease', emitted: 0 }
    }
    const watchObj = router.getWatch(id)
    if (!watchObj || !EXTERNAL_WATCH_KINDS.has(watchObj.kind) || !watchObj.enabled || watchObj.status !== 'active') {
      releaseOnce()
      return { ok: true, skipped: 'inactive', emitted: 0, watch: watchObj }
    }
    if (running.has(id)) {
      releaseOnce()
      return { ok: true, skipped: 'in_flight', emitted: 0, watch: watchObj }
    }

    const effectiveNowMs = nowMs ?? Date.now()
    const startVersion = watchObj.version
    running.add(id)
    const rtState = readRuntime(id)
    rtState.lastRunAt = effectiveNowMs
    // Work on a deep clone during probing so any mid-poll API failure NEVER persists
    // mutated cursors/seen-sets/trackedPrs for events that were never delivered.
    const workingRtState = structuredClone(rtState)
    let deliveredCount = 0
    let pollPauseReason = null
    let pollPauseDetail = null
    let trailingDeadLettered = 0

    try {
      let result
      if (watchObj.kind === 'github') result = await probeGithub(watchObj, workingRtState, effectiveNowMs)
      else if (watchObj.kind === 'http') result = await probeHttp(watchObj, workingRtState)
      else if (watchObj.kind === 'folder') result = await probeFolder(watchObj, workingRtState)
      else if (watchObj.kind === 'mail') result = await probeMail(watchObj, workingRtState)
      else throw invalid(`Unsupported external watch kind: ${watchObj.kind}`)

      // Fence in-flight poll completion against lock takeover or watch disable/delete/edit.
      if (!isTokenValid(token)) {
        return { ok: false, skipped: 'stale_lease', emitted: 0 }
      }
      if (!router.isWatchCurrent(id, startVersion)) {
        return { ok: true, skipped: 'stale_watch', emitted: 0, watch: router.getWatch(id) }
      }

      // Commit-after-intake: deliver every emitted event BEFORE persisting cursor/runtime state.
      for (let i = 0; i < result.events.length; i += 1) {
        const ev = result.events[i]
        if (!isTokenValid(token)) {
          return { ok: false, skipped: 'stale_lease', emitted: deliveredCount }
        }
        if (!router.isWatchCurrent(id, startVersion)) break
        const intakeRes = await onEvent?.(ev, watchObj, { nowMs: effectiveNowMs, expectedVersion: startVersion, token })
        const decisions = Array.isArray(intakeRes?.decisions) ? intakeRes.decisions : []
        if (intakeRes?.skipped || (decisions.length > 0 && decisions.every(d => d?.outcome === 'skipped_stale_watch'))) {
          break
        }
        deliveredCount += 1
        // Only abort this poll batch when the POLLING watch itself was paused — a secondary
        // matching push Watch hitting rate-limit or context-queue overflow must never interrupt
        // or dead-letter the source Watch's remaining events.
        const pauseDecision = decisions.find(
          d => d?.watchId === watchObj.id
            && (d?.outcome === 'paused_rate_limit'
              || d?.outcome === 'blocked_causal_loop'
              || d?.outcome === 'paused_context_queue_full'),
        )
        if (pauseDecision) {
          const liveAfterPause = router.getWatch(id)
          const pauseCommitted = Boolean(
            pauseDecision.bookkeepingComplete !== false
            && liveAfterPause
            && liveAfterPause.status === 'paused'
            && liveAfterPause.version === startVersion + 1,
          )
          if (!pauseCommitted) {
            return {
              ok: false,
              emitted: deliveredCount,
              error: pauseDecision.reason || 'Watch pause failed to persist',
              watch: liveAfterPause,
            }
          }
          pollPauseReason = pauseDecision.pauseReason ?? (
            pauseDecision.outcome === 'paused_rate_limit'
              ? 'rate_limit'
              : (pauseDecision.outcome === 'paused_context_queue_full' ? 'context_queue_full' : 'causal_loop')
          )
          pollPauseDetail = pauseDecision.reason ?? `Watch paused (${pollPauseReason})`
          // Preserve all trailing events from this poll batch into ledger + DLQ so advancing
          // rtState cursor/seen-markers never silently drops remaining events from the batch.
          for (let j = i + 1; j < result.events.length; j += 1) {
            if (!isTokenValid(token)) {
              return { ok: false, skipped: 'stale_lease', emitted: deliveredCount }
            }
            const liveTrailing = router.getWatch(id)
            if (
              !liveTrailing
              || liveTrailing.status !== 'paused'
              || liveTrailing.pauseReason !== pollPauseReason
              || liveTrailing.version !== startVersion + 1
            ) {
              break
            }
            if (typeof onPausedTrailingEvent === 'function') {
              const trailingRes = await onPausedTrailingEvent(result.events[j], watchObj, {
                nowMs: effectiveNowMs,
                pauseReason: pollPauseReason,
                reason: pollPauseDetail,
                token,
              })
              if (trailingRes?.dlqEntry != null) trailingDeadLettered += 1
            }
          }
          break
        }
      }

      if (!isTokenValid(token)) {
        return { ok: false, skipped: 'stale_lease', emitted: deliveredCount }
      }
      const afterWatch = router.getWatch(id)
      const completedOneShot = Boolean(afterWatch && watchObj.persistent === false && afterWatch.status === 'completed' && deliveredCount > 0)
      const pausedByThisPoll = Boolean(
        afterWatch
        && pollPauseReason
        && afterWatch.status === 'paused'
        && afterWatch.pauseReason === pollPauseReason
        && afterWatch.version === startVersion + 1,
      )
      if (!afterWatch || (afterWatch.version !== startVersion && !completedOneShot && !pausedByThisPoll)) {
        return { ok: true, skipped: 'stale_watch', emitted: deliveredCount, watch: afterWatch }
      }

      workingRtState.lastOkAt = effectiveNowMs
      workingRtState.errorCount = 0
      if (pausedByThisPoll) {
        workingRtState.pausedReason = pollPauseDetail
      } else {
        workingRtState.lastError = null
      }
      if (!result.rateLimited) workingRtState.backoffUntilMs = 0
      saveRuntime(id, workingRtState, token)
      router.recordWatchCheck(id, {
        nowMs: effectiveNowMs,
        ...(pausedByThisPoll ? {} : { lastError: null }),
        expectedVersion: afterWatch.version,
        token,
      })
      return {
        ok: true,
        emitted: deliveredCount,
        ...(pausedByThisPoll ? { paused: true, pauseReason: pollPauseReason, trailingDeadLettered } : {}),
        ...(result.skipped ? { skipped: result.skipped } : {}),
        ...(result.skippedLocked ? { skippedLocked: true } : {}),
        ...(result.rateLimited ? { rateLimited: true } : {}),
        watch: router.getWatch(id),
      }
    } catch (error) {
      if (error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only' || !isTokenValid(token)) {
        return { ok: false, skipped: 'stale_lease', emitted: 0 }
      }
      const liveWatch = router.getWatch(id)
      const msg = String(rt.redactSecrets?.(error?.message ?? String(error)) ?? error?.message ?? error).slice(0, 300)
      const pausedByThisPoll = Boolean(
        liveWatch
        && pollPauseReason
        && liveWatch.status === 'paused'
        && liveWatch.pauseReason === pollPauseReason
        && liveWatch.version === startVersion + 1,
      )
      if (pausedByThisPoll) {
        if (!manual) rt.warn?.('ds-bot: external watch %s (%s) paused trailing-event preservation error: %s', watchObj.name, watchObj.id, msg)
        return { ok: false, error: msg, paused: true, pauseReason: pollPauseReason, emitted: deliveredCount, watch: liveWatch }
      }
      if (!liveWatch || liveWatch.version !== startVersion) {
        return { ok: true, skipped: 'stale_watch', emitted: 0, watch: liveWatch }
      }
      rtState.lastError = msg
      if (error?.authRevoked === true) {
        rtState.pausedReason = `Authorization revoked: ${msg}`
        saveRuntime(id, rtState, token)
        router.pauseWatch(id, 'auth_revoked', { status: 'paused', lastError: msg, nowMs: effectiveNowMs, token })
        unschedule(id)
        await onPauseAlert?.(router.getWatch(id) ?? watchObj, rtState.pausedReason)
        return { ok: false, error: msg, paused: true, pauseReason: 'auth_revoked', emitted: 0, watch: router.getWatch(id) }
      }
      if (error?.rateLimited === true) {
        rtState.backoffUntilMs = effectiveNowMs + (error.backoffMs ?? 60_000)
        saveRuntime(id, rtState, token)
        router.recordWatchCheck(id, { nowMs: effectiveNowMs, lastError: msg, expectedVersion: startVersion, token })
        return { ok: false, error: msg, rateLimited: true, emitted: 0, watch: router.getWatch(id) }
      }
      rtState.errorCount = (rtState.errorCount ?? 0) + 1
      if (error?.authFailed === true) {
        rtState.pausedReason = `Authentication failed: ${msg}`
        saveRuntime(id, rtState, token)
        router.pauseWatch(id, 'auth_failed', { status: 'error', lastError: msg, nowMs: effectiveNowMs, token })
        unschedule(id)
        await onPauseAlert?.(router.getWatch(id) ?? watchObj, rtState.pausedReason)
        return { ok: false, error: msg, paused: true, emitted: 0, watch: router.getWatch(id) }
      }
      if (rtState.errorCount >= MAX_CONSECUTIVE_ERRORS) {
        rtState.pausedReason = `Paused after ${rtState.errorCount} consecutive errors: ${msg}`
        saveRuntime(id, rtState, token)
        router.pauseWatch(id, 'consecutive_errors', { status: 'error', lastError: msg, nowMs: effectiveNowMs, token })
        unschedule(id)
        await onPauseAlert?.(router.getWatch(id) ?? watchObj, rtState.pausedReason)
        return { ok: false, error: msg, paused: true, emitted: 0, watch: router.getWatch(id) }
      }
      saveRuntime(id, rtState, token)
      router.recordWatchCheck(id, { nowMs: effectiveNowMs, lastError: msg, expectedVersion: startVersion, token })
      if (!manual) rt.warn?.('ds-bot: external watch %s (%s) error: %s', watchObj.name, watchObj.id, msg)
      return { ok: false, error: msg, emitted: 0, watch: router.getWatch(id) }
    } finally {
      running.delete(id)
      releaseOnce()
    }
  }

  function unschedule(id) {
    const t = timers.get(id)
    if (t !== undefined) {
      clearInterval(t)
      timers.delete(id)
    }
  }

  function reschedule(watchObj, token) {
    unschedule(watchObj.id)
    if (!isTokenValid(token) || !watchObj.enabled || watchObj.status !== 'active' || !EXTERNAL_WATCH_KINDS.has(watchObj.kind)) return
    const boundToken = token ?? leaseFence?.tryCapture() ?? null
    if (leaseFence && !boundToken) return
    const ms = Math.max(MIN_INTERVAL_SEC, watchObj.intervalSec || DEFAULT_INTERVALS[watchObj.kind] || 60) * 1000
    const timer = setInterval(() => {
      if (!isTokenValid(boundToken)) {
        unschedule(watchObj.id)
        return
      }
      if (running.has(watchObj.id) || queuedPollIds.has(watchObj.id)) return
      void pollWatch(watchObj.id, { token: boundToken }).catch(err => rt.warn?.('ds-bot: watch poll crashed: %s', err))
    }, ms)
    timer.unref?.()
    timers.set(watchObj.id, timer)
  }

  function onWatchResume(watchObj) {
    if (!watchObj || !EXTERNAL_WATCH_KINDS.has(watchObj.kind)) return
    const token = leaseFence ? leaseFence.tryCapture() : null
    if (leaseFence && !token) return
    const rtState = readRuntime(watchObj.id)
    rtState.errorCount = 0
    rtState.lastError = null
    rtState.pausedReason = null
    rtState.backoffUntilMs = 0
    saveRuntime(watchObj.id, rtState, token)
    reschedule(watchObj, token)
  }

  function onWatchChanged(watchObj, action) {
    if (!watchObj) {
      reconcile()
      return
    }
    if (!EXTERNAL_WATCH_KINDS.has(watchObj.kind)) return
    if (action === 'deleted') {
      unschedule(watchObj.id)
      clearRuntime(watchObj.id)
      return
    }
    if (watchObj.enabled && watchObj.status === 'active') reschedule(watchObj)
    else unschedule(watchObj.id)
  }

  function reconcile(token) {
    if (disposed) return
    const activeToken = token ?? leaseFence?.tryCapture() ?? null
    if (!writes() || (leaseFence && !activeToken)) {
      for (const id of Array.from(timers.keys())) unschedule(id)
      return
    }
    const activeIds = new Set()
    for (const w of router.listWatches({ isUser: true })) {
      if (!EXTERNAL_WATCH_KINDS.has(w.kind)) continue
      if (w.enabled && w.status === 'active') {
        activeIds.add(w.id)
        if (!timers.has(w.id)) reschedule(w, activeToken)
      } else {
        unschedule(w.id)
      }
    }
    for (const id of Array.from(timers.keys())) {
      if (!activeIds.has(id)) unschedule(id)
    }
  }

  function reloadForLease(token) {
    for (const id of Array.from(timers.keys())) unschedule(id)
    reconcile(token)
  }

  function stopForLostLease() {
    for (const id of Array.from(timers.keys())) unschedule(id)
    drainProbeWaiters()
  }

  function dispose() {
    disposed = true
    for (const t of timers.values()) clearInterval(t)
    timers.clear()
    drainProbeWaiters()
  }

  function getProbe(id) {
    const w = router.getWatch(id)
    return w ? { ...w, runtime: readRuntime(id) } : null
  }

  return {
    validateConfig,
    mailBlocked,
    verifyWatchEnable,
    verifyWatchSecretAtRuntime,
    assertSafeFolderPath,
    resolveSafeFolderRoot,
    walkFolderSafe,
    readRuntime,
    clearRuntime,
    getProbe,
    pollWatch,
    pollNow: async (id, opts) => {
      const res = await pollWatch(id, opts)
      return { ...res, eventsEmitted: res.emitted ?? 0 }
    },
    onWatchResume,
    onWatchChanged,
    reconcile,
    reloadForLease,
    stopForLostLease,
    dispose,
  }
}
