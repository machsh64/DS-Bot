// Phone link: the computer's end of the DS Bot phone app. A paired phone calls the same
// api/bot endpoints as this window, end to end encrypted through a Relay Server that only
// forwards (link/). The computer only connects out, so it needs no open port.
//
// phone.json keeps this computer's identity key, its Server token and the paired phones.
// Only the dsh that owns the team runs the link: two would push each other off the Server.
import { randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_DSH_SERVER,
  DeviceRegistry,
  DirectHostLink,
  DshApiClient,
  DshApiError,
  DshCredentialManager,
  DshHostLink,
  HostLink,
  LINK_PATH,
  deviceIdFor,
  dshDeviceIdFor,
  generateKeyPair,
  isDshDeviceId,
  isPublicIpAddress,
  isUrgentNoticeKind,
  isValidPushEndpoint,
  normalizeDshPlatform,
  normalizeDshServerUrl,
  pairingUri,
  randomToken,
  sealPushEnvelope,
  withBinary,
} from '../../link.js'
import {
  DEFAULT_DIRECT_PORT,
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_REMOTE_PORT,
  DEFAULT_TAILSCALE_SERVE_PORT,
  SshTunnelBridge,
  TailscaleServeBridge,
  buildSshCommands,
  extractSshHostname,
  isOwnLoopbackTarget,
  normalizePort,
  normalizeWsServerUrl,
  probeSsh,
  probeTailscale,
  testRelayServer,
  validateIdentityFile,
  validateSshTarget,
} from './phone-transports.js'
import { replaceFileSync, syncDirRequiredSync, syncDirSync, writeFileFlushedSync } from './files.js'
import { BROWSER_AGENT_ENDPOINTS, BROWSER_ALLOWED } from '../shared/browser-endpoints.js'
import {
  DEFAULT_CLOUD_AUTH_ISSUER,
  canSendCloudTokenToRelay,
  isOfficialRelayUrl,
  isRelayTrustedForIssuer,
  normalizeStrictIssuer,
  relayAuthInfoUrl,
} from '../shared/cloud-auth-issuer.js'
import { ACCENT_INKS, legacyAccent } from '../shared/inks.js'
import { computerOnlyError, unclassifiedRemoteError } from '../shared/remote-endpoints.js'

const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? '0.5.0'
  } catch {
    return '0.5.0'
  }
})()
const RAW_BYTES = Symbol.for('dsbot.host.rawBytes')

const FILE = 'phone.json'
const DSH_AUTH_FILE = 'dsh-remote-auth.json'
const PHONE_MODES = new Set(['official', 'custom-relay', 'tailscale', 'ssh'])
const AUTH_INFO_CACHE_MS = 30_000
const AUTH_INFO_TIMEOUT_MS = 5_000
const STREAM_COALESCE_MS = 50
const STREAM_COALESCE_MAX_CHARS = 4096
const MAX_PUSH_QUEUE = 16
const PUSH_TIMEOUT_MS = 5_000
const PUSH_TEXT_MAX_BYTES = 600
const PUSH_NAME_MAX_BYTES = 120
const PUSH_HOST_MAX_BYTES = 80
const RELAY_DIAG_COOLDOWN_MS = 5 * 60_000
const DEFAULT_DSH_POLL_INTERVAL_MS = 2_000
export const LEGACY_OFFICIAL_RELAY = `wss://relay.dsbot.app${LINK_PATH}`
export const DEFAULT_SERVER = DEFAULT_DSH_SERVER
export { BROWSER_AGENT_ENDPOINTS, BROWSER_ALLOWED, canSendCloudTokenToRelay, isRelayTrustedForIssuer, relayAuthInfoUrl }

async function fetchIssuerTrustedRelays(authIssuer, { fetchFn = fetch, cache, now = () => Date.now() } = {}) {
  const key = `trusted:${authIssuer}`
  if (cache) {
    const cached = cache.get(key)
    if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.relays
  }
  try {
    const res = await fetchFn(`${authIssuer}/v1/providers`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_INFO_TIMEOUT_MS),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const relays = Array.isArray(json?.trustedRelays)
        ? json.trustedRelays.map(entry => normalizeStrictIssuer(entry)).filter(Boolean)
        : []
      cache?.set(key, { at: now(), relays })
      return relays
    }
  } catch { /* fail closed: no extra trusted relays */ }
  return []
}

export async function resolveRelayCloudIssuer(rawUrl, { fetchFn = fetch, bypassCache = false, cache, now = () => Date.now(), sessionIssuer } = {}) {
  const infoUrl = relayAuthInfoUrl(rawUrl)
  if (!infoUrl) return null
  const normalizedSession = sessionIssuer !== undefined ? normalizeStrictIssuer(sessionIssuer) : null
  if (sessionIssuer !== undefined && normalizedSession === null) return null
  const cacheKey = normalizedSession ? `${infoUrl}|${normalizedSession}` : infoUrl
  if (!bypassCache && cache) {
    const cached = cache.get(cacheKey)
    if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.issuer
  }
  try {
    const res = await fetchFn(infoUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_INFO_TIMEOUT_MS),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const mode = json?.authMode === 'required' || json?.authMode === 'optional' ? json.authMode : 'off'
      const advertisedIssuer = mode === 'off' ? null : normalizeStrictIssuer(json?.authIssuer)
      let trustedIssuer = null
      if (advertisedIssuer !== null && (normalizedSession === null || advertisedIssuer === normalizedSession)) {
        if (isRelayTrustedForIssuer(rawUrl, advertisedIssuer)) {
          trustedIssuer = advertisedIssuer
        } else {
          // Relay claims an issuer on a different origin/host: verify directly with the
          // authoritative issuer's /v1/providers trustedRelays list before trusting it.
          const relays = await fetchIssuerTrustedRelays(advertisedIssuer, { fetchFn, cache, now })
          if (isRelayTrustedForIssuer(rawUrl, advertisedIssuer, relays)) {
            trustedIssuer = advertisedIssuer
          }
        }
      }
      cache?.set(cacheKey, { at: now(), issuer: trustedIssuer })
      return trustedIssuer
    }
    if (res.status === 404 || res.status === 405) {
      await res.body?.cancel?.().catch(() => {})
      const fallback = isOfficialRelayUrl(rawUrl) && (normalizedSession === null || normalizedSession === DEFAULT_CLOUD_AUTH_ISSUER)
        ? DEFAULT_CLOUD_AUTH_ISSUER
        : null
      cache?.set(cacheKey, { at: now(), issuer: fallback })
      return fallback
    }
  } catch { /* fall through to fail-closed / official-relay fallback */ }
  if (isOfficialRelayUrl(rawUrl) && (normalizedSession === null || normalizedSession === DEFAULT_CLOUD_AUTH_ISSUER)) {
    return DEFAULT_CLOUD_AUTH_ISSUER
  }
  return null
}

function trimUtf8(value, maxBytes) {
  const str = String(value ?? '')
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  let used = 0
  for (const ch of str) {
    const bytes = Buffer.byteLength(ch, 'utf8')
    if (used + bytes > maxBytes) break
    out += ch
    used += bytes
  }
  return out
}

export async function resolveVerifiedPushAddresses(hostname, lookupFn = dnsLookup) {
  const entries = await lookupFn(hostname, { all: true, verbatim: true })
  if (!Array.isArray(entries) || entries.length === 0) return []
  if (!entries.every(entry => isPublicIpAddress(entry.address))) {
    throw new Error('Push endpoint resolved to a non-public address')
  }
  return entries.map(({ address, family }) => ({ address, family }))
}

async function postUnifiedPush(endpoint, bodyText, urgency, signal, allowLoopbackHttp, lookupFn = dnsLookup) {
  if (!isValidPushEndpoint(endpoint, { allowLoopbackHttp })) return { status: 0 }
  const parsed = new URL(endpoint)
  const isLoopbackTest = allowLoopbackHttp && parsed.protocol === 'http:'
  const hostBare = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname
  let resolvedList
  if (isLoopbackTest) {
    resolvedList = [{ address: hostBare === 'localhost' ? '127.0.0.1' : hostBare, family: hostBare.includes(':') ? 6 : 4 }]
  } else {
    resolvedList = await resolveVerifiedPushAddresses(hostBare, lookupFn)
    if (resolvedList.length === 0) return { status: 0 }
  }

  const body = Buffer.from(bodyText, 'utf8')
  const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  const combined = AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)])
  return new Promise((resolve, reject) => {
    if (combined.aborted) { reject(new Error('Push aborted')); return }
    const req = transport(parsed, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
        ttl: '86400',
        urgency,
      },
      // Return every verified public IP when Node requests `{ all: true }` so Happy Eyeballs
      // can fall back from IPv6 to IPv4 on dual-stack hosts without risking DNS rebinding.
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') { opts(null, resolvedList[0].address, resolvedList[0].family); return }
        if (opts && opts.all) { cb(null, resolvedList.map(entry => ({ ...entry }))); return }
        cb(null, resolvedList[0].address, resolvedList[0].family)
      },
    }, (res) => {
      const status = res.statusCode ?? 0
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve({ status })
      }
      res.resume()
      res.once('end', done)
      res.once('close', done)
      res.once('error', done)
    })
    const onAbort = () => { req.destroy(new Error('Push aborted')) }
    combined.addEventListener('abort', onAbort, { once: true })
    req.once('close', () => combined.removeEventListener('abort', onAbort))
    req.once('error', reject)
    req.end(body)
  })
}

// Standalone DS Bot Desktop App runs its own isolated `ds-bot` profile (`config.ownWindow`
// or `DS_BOT_APP=1` positively bound to `profileContext.name === 'ds-bot'`), so its Classic
// DSH Agent mode belongs to DS Bot itself rather than an external host DSH installation.
// A child DSH process launched from a DS Bot Desktop terminal can inherit `DS_BOT_APP=1`
// under a shared/non-`ds-bot` profile (e.g. `desktop` or `default`), so bare `DS_BOT_APP=1`
// without positive `ds-bot` profile proof fails closed to plugin mode.
export function isDesktopAppHost(rt, env = process.env) {
  if (rt?.config?.ownWindow === true) return true
  if (rt?.config?.ownWindow === false) return false
  if (env?.DS_BOT_APP !== '1') return false
  let profileName
  try {
    profileName = typeof rt?.ctx?.get === 'function' ? rt.ctx.get('profileContext')?.name : undefined
  } catch {
    profileName = undefined
  }
  return profileName === 'ds-bot'
}

export function remoteAccessError(device, endpoint, { allowBrowserAgents = false } = {}) {
  if (device === undefined) return { code: 'bot/refused', message: 'This device is not paired', details: {} }
  // Pairing, Session logs and external API tokens had their own messages before the
  // classification moved into shared/remote-endpoints.js; browsers keep seeing them.
  if (endpoint.startsWith('phone-') || endpoint.startsWith('session-') || endpoint.startsWith('api-')) return computerOnlyError(endpoint)
  if (device.kind !== 'phone' && (!BROWSER_ALLOWED.has(endpoint) || (!allowBrowserAgents && BROWSER_AGENT_ENDPOINTS.has(endpoint)))) {
    return { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} }
  }
  return computerOnlyError(endpoint) ?? unclassifiedRemoteError(endpoint)
}

// Paired browsers may never target unadopted standalone DSH sessions; in plugin mode
// (non-desktop-app hosts), they are also isolated from Classic DSH Agent chats, media,
// approvals/cards, and state/feed events.
const BROWSER_DENIED = { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} }
const BROWSER_PLUGIN_HIDDEN_CAPABILITIES = new Set(['agents', 'stop-agent'])
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

const REMOTE_LOCAL_FIELDS = [
  'api',
  'telemetryPrompt',
  'releaseNotes',
  'announcements',
  'userQuestions',
  'sessionQueues',
  'sideAppOpens',
  'corruptSessions',
  'cloudAuth',
  'resolvedViews',
  'resolvedViewsRev',
]
const REMOTE_PHONE_LOCAL_FIELDS = ['pairing', 'customServer', 'ssh', 'probe', 'tailscale', 'listening', 'diagnostic', 'dshAuth']
const BROWSER_SESSION_CARD_MAPS = ['questions', 'views', 'closedCards', 'closedCardSeqs']
export const STATE_VIEW_ENDPOINTS = new Set([
  'state',
  'pin-order',
  'delete-bot',
  'private-release',
  'set-main',
  'remove-agent',
  'section-order',
  'section-delete',
  'delete-room',
  'goal-draft',
  'goal-control',
  'task-note',
  'task-cancel',
])
const BROWSER_SESSION_ENDPOINTS = new Set([
  'send',
  'stop-agent',
  'image',
  'file-download',
  'markdown-image',
  'file-text',
  'answer-question',
  'dismiss-question',
  'view-reply',
  'dismiss-view',
  'btw-delete',
  'side-new',
  'side-ask',
  'schedule-delete',
  'schedule-pause',
])
const BROWSER_SCALAR_ID_FIELDS = [
  'sessionId',
  'ownerSessionId',
  'chatId',
  'roomId',
  'botId',
  'agentId',
  'parent',
  'target',
  'questionId',
  'viewId',
  'id',
]
const BROWSER_ITEM_ID_FIELDS = ['botId', 'sessionId', 'ownerSessionId', 'chatId', 'roomId', 'agentId', 'id']
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonNullNonString = value => value !== undefined && value !== null && typeof value !== 'string'
function loadErrorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
    || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))) {
    return 'bot/internal'
  }
  return 'bot/refused'
}

function collectStateTeamIds(state) {
  const ids = new Set()
  if (Array.isArray(state?.bots)) {
    for (const bot of state.bots) {
      if (!bot || typeof bot !== 'object') continue
      if (typeof bot.id === 'string' && bot.id !== '') ids.add(bot.id)
      if (typeof bot.sessionId === 'string' && bot.sessionId !== '') ids.add(bot.sessionId)
      if (Array.isArray(bot.parts)) {
        for (const sid of bot.parts) if (typeof sid === 'string' && sid !== '') ids.add(sid)
      }
      if (Array.isArray(bot.tasks)) {
        for (const task of bot.tasks) {
          if (typeof task?.sessionId === 'string' && task.sessionId !== '') ids.add(task.sessionId)
        }
      }
    }
  }
  if (Array.isArray(state?.rooms)) {
    for (const room of state.rooms) {
      if (!room || typeof room !== 'object') continue
      if (typeof room.id === 'string' && room.id !== '') ids.add(room.id)
      if (typeof room.sessionId === 'string' && room.sessionId !== '') ids.add(room.sessionId)
      for (const list of [room.ownParts, room.parts]) {
        if (!Array.isArray(list)) continue
        for (const sid of list) if (typeof sid === 'string' && sid !== '') ids.add(sid)
      }
      if (room.memberSessions && typeof room.memberSessions === 'object') {
        for (const sid of Object.values(room.memberSessions)) {
          if (typeof sid === 'string' && sid !== '') ids.add(sid)
        }
      }
    }
  }
  return ids
}

function collectStateBotIds(state) {
  const ids = new Set()
  if (Array.isArray(state?.bots)) {
    for (const bot of state.bots) {
      if (typeof bot?.id === 'string' && bot.id !== '') ids.add(bot.id)
    }
  }
  return ids
}

function collectStateRoomIds(state) {
  const ids = new Set()
  if (Array.isArray(state?.rooms)) {
    for (const room of state.rooms) {
      if (typeof room?.id === 'string' && room.id !== '') ids.add(room.id)
    }
  }
  return ids
}

function isBrowserApprovalAllowed(entry, { allowBrowserAgents = false, isAgent, isAllowedTeamSession, isKnownBot }) {
  if (!entry || typeof entry !== 'object') return false
  const botId = typeof entry.botId === 'string' ? entry.botId.trim() : ''
  const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
  const ownerSessionId = typeof entry.ownerSessionId === 'string' ? entry.ownerSessionId.trim() : ''
  const effectiveSessionId = ownerSessionId !== '' ? ownerSessionId : sessionId

  if (botId === '') {
    if (!allowBrowserAgents) return false
    // Standalone DS Bot Desktop App: allow approvals belonging to a registered DS Bot
    // Classic DSH Agent (or a subagent whose ownerSessionId is a registered Agent session),
    // while continuing to refuse unadopted standalone DSH sessions.
    return effectiveSessionId !== '' && isAgent(effectiveSessionId)
  }

  if (isKnownBot !== undefined && isKnownBot(botId) !== true) return false

  // A Bot-attributed approval must never target a Classic DSH Agent session.
  if ((sessionId !== '' && isAgent(sessionId)) || (ownerSessionId !== '' && isAgent(ownerSessionId))) {
    return false
  }

  // Bot subagent approvals run in a child `sessionId` not directly indexed in team maps,
  // while `ownerSessionId` names the owning team parent session (approvals.js:ownerAt).
  if (effectiveSessionId !== '' && isAllowedTeamSession !== undefined && isAllowedTeamSession(effectiveSessionId) !== true) {
    return false
  }
  return true
}

function omitKeys(record, predicate) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return { changed: false, value: record }
  let changed = false
  const out = {}
  for (const [key, val] of Object.entries(record)) {
    if (predicate(key)) {
      changed = true
      continue
    }
    out[key] = val
  }
  return { changed, value: changed ? out : record }
}

export function remoteState(state, { browser = false, allowBrowserAgents = false, isAgentSession, isAgentId, isTeamSession, isKnownBot, isKnownRoom } = {}) {
  if (!state || typeof state !== 'object') return state
  let next = state
  const ensureCopy = () => {
    if (next === state) next = { ...state }
  }
  if (!browser && ACCENT_INKS.includes(next.prefs?.accent)) {
    ensureCopy()
    next.prefs = { ...next.prefs, accent: legacyAccent(next.prefs.accent) }
  }
  for (const field of REMOTE_LOCAL_FIELDS) {
    if (Object.hasOwn(next, field)) {
      ensureCopy()
      delete next[field]
    }
  }
  if (next.phone && typeof next.phone === 'object') {
    let phoneChanged = false
    const phone = { ...next.phone }
    const hadDiagnostic = Object.hasOwn(phone, 'diagnostic')
    for (const field of REMOTE_PHONE_LOCAL_FIELDS) {
      if (Object.hasOwn(phone, field)) {
        delete phone[field]
        phoneChanged = true
      }
    }
    // `phone.error` mirrors local transport diagnostics (which may include private custom relay
    // hostnames, internal IPs, or close reasons); omit it from remote state whenever `diagnostic`
    // was stripped, and always strip non-enum `errorCode` values regardless of `diagnostic`.
    if (hadDiagnostic && Object.hasOwn(phone, 'error')) {
      delete phone.error
      phoneChanged = true
    }
    if (Object.hasOwn(phone, 'errorCode') && (typeof phone.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(phone.errorCode))) {
      delete phone.errorCode
      phoneChanged = true
    }
    if (phoneChanged) {
      ensureCopy()
      next.phone = phone
    }
  }
  const agentSessionIds = new Set()
  const agentIds = new Set()
  if (browser && Array.isArray(next.agents)) {
    for (const agent of next.agents) {
      if (typeof agent?.id === 'string' && agent.id !== '') agentIds.add(agent.id)
      if (Array.isArray(agent?.sessions)) {
        for (const sid of agent.sessions) {
          if (typeof sid === 'string' && sid !== '') agentSessionIds.add(sid)
        }
      }
    }
    if (!allowBrowserAgents && next.agents.length > 0) {
      ensureCopy()
      next.agents = []
    }
  }
  const isAgent = browser
    ? (id) => typeof id === 'string' && id !== '' && (agentSessionIds.has(id) || isAgentSession?.(id) === true)
    : () => false
  const isRegisteredAgentKey = browser
    ? (id) => typeof id === 'string' && id !== '' && (
        agentSessionIds.has(id) || isAgentSession?.(id) === true
        || agentIds.has(id) || isAgentId?.(id) === true
      )
    : () => false
  const stateTeamIds = browser && typeof isTeamSession !== 'function' && (Array.isArray(next.bots) || Array.isArray(next.rooms))
    ? collectStateTeamIds(next)
    : undefined
  const stateBotIds = browser && typeof isKnownBot !== 'function' && Array.isArray(next.bots)
    ? collectStateBotIds(next)
    : undefined
  const stateRoomIds = browser && typeof isKnownRoom !== 'function' && Array.isArray(next.rooms)
    ? collectStateRoomIds(next)
    : undefined
  const isAllowedTeamSession = browser
    ? (typeof isTeamSession === 'function'
        ? isTeamSession
        : (stateTeamIds !== undefined ? (id) => stateTeamIds.has(id) : undefined))
    : undefined
  const isKnownTeamBot = browser
    ? (typeof isKnownBot === 'function'
        ? isKnownBot
        : (stateBotIds !== undefined ? (id) => stateBotIds.has(id) : undefined))
    : undefined
  const isKnownTeamRoom = browser
    ? (typeof isKnownRoom === 'function'
        ? isKnownRoom
        : (stateRoomIds !== undefined ? (id) => stateRoomIds.has(id) : undefined))
    : undefined
  const omitForBrowser = browser
    ? (allowBrowserAgents
        ? (id) => !isAgent(id) && isAllowedTeamSession !== undefined && isAllowedTeamSession(id) !== true
        : (id) => isAgent(id) || (isAllowedTeamSession !== undefined && isAllowedTeamSession(id) !== true))
    : () => false
  const hasTeamOwnership = isKnownTeamBot !== undefined || isKnownTeamRoom !== undefined || isAllowedTeamSession !== undefined
  if (browser && isPlainObject(next.activity)) {
    const filteredActivity = omitKeys(next.activity, (key) => (
      allowBrowserAgents
        ? (hasTeamOwnership && !(
            isRegisteredAgentKey(key)
            || isKnownTeamBot?.(key) === true
            || isKnownTeamRoom?.(key) === true
            || isAllowedTeamSession?.(key) === true
          ))
        : (isRegisteredAgentKey(key)
            || (hasTeamOwnership && !(
              isKnownTeamBot?.(key) === true
              || isKnownTeamRoom?.(key) === true
              || isAllowedTeamSession?.(key) === true
            )))
    ))
    if (filteredActivity.changed) {
      ensureCopy()
      next.activity = filteredActivity.value
    }
  }
  if (browser) {
    for (const mapKey of BROWSER_SESSION_CARD_MAPS) {
      const filtered = omitKeys(next[mapKey], omitForBrowser)
      if (filtered.changed) {
        ensureCopy()
        next[mapKey] = filtered.value
      }
    }
    if (Array.isArray(next.approvalReviews)) {
      const filteredReviews = next.approvalReviews.filter(entry => {
        if (!entry || typeof entry !== 'object') return false
        const botId = typeof entry.botId === 'string' ? entry.botId.trim() : ''
        const roomId = typeof entry.roomId === 'string' ? entry.roomId.trim() : ''
        const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
        const ownerSessionId = typeof entry.ownerSessionId === 'string' ? entry.ownerSessionId.trim() : ''
        if ((sessionId !== '' && isAgent(sessionId)) || (ownerSessionId !== '' && isAgent(ownerSessionId))) {
          return false
        }
        const effectiveSessionId = ownerSessionId !== '' ? ownerSessionId : sessionId
        if (effectiveSessionId !== '' && isAllowedTeamSession !== undefined && isAllowedTeamSession(effectiveSessionId) !== true) {
          return false
        }
        if (botId !== '' && !isRegisteredAgentKey(botId) && (isKnownTeamBot === undefined || isKnownTeamBot(botId) === true)) return true
        if (roomId !== '' && !isRegisteredAgentKey(roomId) && (isKnownTeamRoom === undefined || isKnownTeamRoom(roomId) === true)) return true
        return false
      })
      if (filteredReviews.length !== next.approvalReviews.length) {
        ensureCopy()
        next.approvalReviews = filteredReviews
      }
    }
  }
  if (next.work && typeof next.work === 'object') {
    let work = next.work
    const ensureWorkCopy = () => {
      if (work === next.work) work = { ...next.work }
    }
    if (browser && !allowBrowserAgents && work.agents && typeof work.agents === 'object' && Object.keys(work.agents).length > 0) {
      ensureWorkCopy()
      work.agents = {}
    }
    if (browser) {
      for (const mapKey of ['turns', 'steered']) {
        const filtered = omitKeys(work[mapKey], omitForBrowser)
        if (filtered.changed) {
          ensureWorkCopy()
          work[mapKey] = filtered.value
        }
      }
    }
    if (Array.isArray(work.approvals)) {
      let approvalsChanged = false
      const approvals = []
      for (const entry of work.approvals) {
        if (browser && !isBrowserApprovalAllowed(entry, {
          allowBrowserAgents,
          isAgent,
          isAllowedTeamSession,
          isKnownBot: isKnownTeamBot,
        })) {
          approvalsChanged = true
          continue
        }
        if (entry && Object.hasOwn(entry, 'alwaysAllow')) {
          const { alwaysAllow: _, ...rest } = entry
          approvals.push(rest)
          approvalsChanged = true
        } else {
          approvals.push(entry)
        }
      }
      if (approvalsChanged) {
        ensureWorkCopy()
        work.approvals = approvals
      }
    }
    if (work !== next.work) {
      ensureCopy()
      next.work = work
    }
  }
  return next
}

function remoteFolders(value) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'data')) return value
  const copy = { ...value }
  delete copy.data
  return copy
}

export function sanitizeUsageForBrowser(view, { forceRecomputeMeta = false, agentsExcluded = false } = {}) {
  if (!isPlainObject(view) || !Array.isArray(view.owners) || !Array.isArray(view.rows)) return view
  const ownerMap = new Map()
  const owners = []
  const keptOwnerKeys = new Set()
  for (let i = 0; i < view.owners.length; i += 1) {
    const entry = view.owners[i]
    if (entry?.kind === 'agent' || (typeof entry?.key === 'string' && entry.key.startsWith('agent:'))) continue
    ownerMap.set(i, owners.length)
    owners.push(entry)
    if (typeof entry?.key === 'string' && entry.key !== '') keptOwnerKeys.add(entry.key)
  }
  const strippedAgents = owners.length !== view.owners.length
  const initialModelKeys = new Set(
    Array.isArray(view.models)
      ? view.models.map(entry => entry?.key).filter(key => typeof key === 'string' && key !== '')
      : [],
  )
  const focusInvalid = typeof view.metaFocus === 'string' && (
    view.metaFocus.startsWith('owner:agent:')
    || (!agentsExcluded && (
      (view.metaFocus.startsWith('owner:') && !keptOwnerKeys.has(view.metaFocus.slice('owner:'.length)))
      || (view.metaFocus.startsWith('model:')
        && Array.isArray(view.models)
        && !initialModelKeys.has(view.metaFocus.slice('model:'.length))
        && !(isPlainObject(view.modelTotals) && Object.hasOwn(view.modelTotals, view.metaFocus.slice('model:'.length))))
    ))
  )
  if (!strippedAgents && !focusInvalid && !forceRecomputeMeta) return view
  const rows = []
  const usedModels = new Set()
  const usedKinds = new Set()
  for (const row of view.rows) {
    if (!Array.isArray(row)) continue
    const nextOwner = ownerMap.get(row[1])
    if (nextOwner === undefined) continue
    const nextRow = row.slice()
    nextRow[1] = nextOwner
    rows.push(nextRow)
    if (Number.isInteger(nextRow[2])) usedModels.add(nextRow[2])
    if (Number.isInteger(nextRow[3])) usedKinds.add(nextRow[3])
  }
  let models = view.models
  if (Array.isArray(view.models)) {
    const modelMap = new Map()
    const nextModels = []
    for (let i = 0; i < view.models.length; i += 1) {
      if (!usedModels.has(i)) continue
      modelMap.set(i, nextModels.length)
      nextModels.push(view.models[i])
    }
    models = nextModels
    for (const row of rows) {
      if (modelMap.has(row[2])) row[2] = modelMap.get(row[2])
    }
  }
  let kinds = view.kinds
  if (Array.isArray(view.kinds)) {
    const kindMap = new Map()
    const nextKinds = []
    for (let i = 0; i < view.kinds.length; i += 1) {
      if (!usedKinds.has(i)) continue
      kindMap.set(i, nextKinds.length)
      nextKinds.push(view.kinds[i])
    }
    kinds = nextKinds
    for (const row of rows) {
      if (kindMap.has(row[3])) row[3] = kindMap.get(row[3])
    }
  }
  const keptModelKeys = new Set(
    Array.isArray(models)
      ? models.map(entry => entry?.key).filter(key => typeof key === 'string' && key !== '')
      : [],
  )
  const sanitized = {
    ...view,
    owners,
    models,
    kinds,
    rows,
  }
  // Defense-in-depth when sanitizing an unfiltered view that still included agent rows or
  // an agent/stripped focus: recomputation here is intentionally fail-closed and scoped to
  // the queried `rows` window (clearing metaFocus whenever it points at a stripped owner
  // or model). Normal browser callers pass `excludeAgents: true` into `usageView` whenever
  // `!allowBrowserAgents()` so full 52-week non-agent metadata is filtered at the source.
  const recomputeMeta = strippedAgents || focusInvalid || forceRecomputeMeta
  if (recomputeMeta && ('dailyTotals' in view || 'activeDays' in view || 'modelTotals' in view || 'firstHour' in view || 'metaFocus' in view)) {
    let nextMetaFocus = view.metaFocus ?? null
    if (typeof nextMetaFocus === 'string') {
      if (nextMetaFocus.startsWith('owner:')) {
        const key = nextMetaFocus.slice('owner:'.length)
        if (key.startsWith('agent:') || !keptOwnerKeys.has(key)) nextMetaFocus = null
      } else if (nextMetaFocus.startsWith('model:')) {
        const key = nextMetaFocus.slice('model:'.length)
        if (!keptModelKeys.has(key)) nextMetaFocus = null
      }
    }
    const focusOwnerIdx = typeof nextMetaFocus === 'string' && nextMetaFocus.startsWith('owner:')
      ? owners.findIndex(entry => entry?.key === nextMetaFocus.slice('owner:'.length))
      : -1
    const focusModelIdx = typeof nextMetaFocus === 'string' && nextMetaFocus.startsWith('model:') && Array.isArray(models)
      ? models.findIndex(entry => entry?.key === nextMetaFocus.slice('model:'.length))
      : -1
    const dailyTotals = Object.create(null)
    const activeDays = new Set()
    const modelTotals = Object.create(null)
    let firstHour = null
    for (const row of rows) {
      const hour = typeof row[0] === 'string' ? row[0] : ''
      const total = (Number(row[4]) || 0) + (Number(row[5]) || 0) + (Number(row[6]) || 0) + (Number(row[7]) || 0)
      if (hour !== '' && (firstHour === null || hour < firstHour)) firstHour = hour
      if (Array.isArray(models) && Number.isInteger(row[2])) {
        const modelKey = models[row[2]]?.key
        if (typeof modelKey === 'string' && modelKey !== '') {
          modelTotals[modelKey] = (modelTotals[modelKey] ?? 0) + total
        }
      }
      if (focusOwnerIdx >= 0 && row[1] !== focusOwnerIdx) continue
      if (focusModelIdx >= 0 && row[2] !== focusModelIdx) continue
      if (total > 0 && hour.length >= 10) {
        const day = hour.slice(0, 10)
        activeDays.add(day)
        dailyTotals[day] = (dailyTotals[day] ?? 0) + total
      }
    }
    if ('dailyTotals' in view) sanitized.dailyTotals = dailyTotals
    if ('activeDays' in view) sanitized.activeDays = [...activeDays].sort()
    if ('modelTotals' in view) sanitized.modelTotals = modelTotals
    if ('firstHour' in view) sanitized.firstHour = firstHour
    if ('metaFocus' in view) sanitized.metaFocus = nextMetaFocus
  }
  return sanitized
}

export function phoneRoutes(rt) {
  const forward = (endpoint) => ({
    readOnly: endpoint === 'phone-probe' || endpoint === 'phone-test',
    handler: async ({ body }) => await rt.phoneEndpoint(endpoint, body),
  })
  return {
    'phone-set': forward('phone-set'),
    'phone-pair': forward('phone-pair'),
    'phone-pair-cancel': forward('phone-pair-cancel'),
    'phone-remove': forward('phone-remove'),
    'phone-probe': forward('phone-probe'),
    'phone-test': forward('phone-test'),
    'phone-auth-start': forward('phone-auth-start'),
    'phone-auth-cancel': forward('phone-auth-cancel'),
    'phone-auth-signout': forward('phone-auth-signout'),
  }
}

export function install(rt, {
  fetchFn,
  probeTailscaleFn,
  probeSshFn,
  execFileFn,
  spawnFn,
  sshReadyGraceMs,
  createSocketFn,
  relayRetryMs,
  relayDiagCooldownMs = RELAY_DIAG_COOLDOWN_MS,
  relayDiagStableOnlineMs = 30_000,
  dshPollIntervalMs = DEFAULT_DSH_POLL_INTERVAL_MS,
} = {}) {
  const path = join(rt.home, FILE)
  const dshAuthPath = join(rt.home, DSH_AUTH_FILE)
  let data
  let registry
  let link = null
  let serveBridge = null
  let sshBridge = null
  let feedUntap = null
  let activeKey = null
  let runGen = 0
  let stopTail = Promise.resolve()
  let directRetryTimer = null
  let directRetryDelayMs = 5_000
  let transportStatus = null
  let transportError
  let serve = null
  let pairing = null
  let blocked
  let readyCount = 0
  let probeSnapshot = null
  let probeInFlight = null
  let dshAuthEpoch = 0
  let dshSessionEpoch = 0
  let dshPending = null
  let dshAuthAbort = null
  let dshAuthError = null
  let dshSignedInCache = false
  let dshSecretLoaded = false
  let dshHydrated = false
  let dshSecretTail = Promise.resolve()
  const dshCredManagers = new Map()
  const withDshSecretLock = (fn) => {
    const run = dshSecretTail.then(fn, fn)
    dshSecretTail = run.then(() => {}, () => {})
    return run
  }
  const officialServerUrl = () => {
    const raw = rt.config?.dshRemoteServer ?? process.env.DS_BOT_DSH_REMOTE_URL ?? DEFAULT_SERVER
    try { return normalizeDshServerUrl(raw) } catch { return DEFAULT_SERVER }
  }
  const isOfficialDshServer = (rawUrl) => {
    if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return false
    try {
      const normalized = normalizeDshServerUrl(rawUrl)
      return normalized === officialServerUrl() || normalized === DEFAULT_SERVER
    } catch {
      return false
    }
  }
  const closeDshPending = ({ abort = true } = {}) => {
    if (dshPending) {
      const current = dshPending
      dshPending = null
      if (current.timer) clearTimeout(current.timer)
    }
    if (abort && dshAuthAbort) {
      const controller = dshAuthAbort
      dshAuthAbort = null
      try { controller.abort() } catch {}
    }
  }
  const pushQueues = new Map()
  const pushDraining = new Set()
  let pushAbort = new AbortController()
  // In-memory version of each device's push registration, deviceId → { version, endpoint }.
  // A push delivery to a rotated-away endpoint can finish after the phone registered its
  // new one, so a 404/410 only evicts when the live registration still is the version the
  // request went out with. Kept out of phone.json: a registration loaded from disk lazily
  // gets the next version on first use, which is fine because nothing older is in flight.
  const pushRegistrations = new Map()
  let pushVersionCounter = 0

  const pushVersionFor = (device) => {
    const known = pushRegistrations.get(device.deviceId)
    if (known !== undefined && known.endpoint === device.push.endpoint) return known
    const fresh = { version: ++pushVersionCounter, endpoint: device.push.endpoint }
    pushRegistrations.set(device.deviceId, fresh)
    return fresh
  }

  const hasPushDevices = () => registry?.list().some(entry => entry.kind === 'phone' && entry.push !== undefined) === true

  const clearPushQueue = (deviceId) => {
    pushQueues.delete(deviceId)
  }

  const deliverPush = async (device, notice, urgency, signal) => {
    const registration = device.push
    const sentWith = registration === undefined ? undefined : pushVersionFor(device)
    const hostIdentity = isDshDeviceId(device.deviceId) ? dshIdentity() : identity()
    const boot = rt.noticeCursor?.()?.boot
    const compactNotice = {
      ...notice,
      name: trimUtf8(notice.name, PUSH_NAME_MAX_BYTES),
      text: trimUtf8(notice.text, PUSH_TEXT_MAX_BYTES),
      ...(notice.title !== undefined ? { title: trimUtf8(notice.title, PUSH_NAME_MAX_BYTES) } : {}),
    }
    const envelope = sealPushEnvelope(hostIdentity.privateKey, hostIdentity.publicKey, device.identityKey, {
      hostName: trimUtf8(hostname(), PUSH_HOST_MAX_BYTES),
      ...(typeof boot === 'string' ? { boot } : {}),
      notice: compactNotice,
    })
    if (registration?.kind === 'unifiedpush') {
      const bodyText = JSON.stringify(envelope)
      let status = 0
      if (typeof rt.pushFetch === 'function') {
        const response = await rt.pushFetch(registration.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ttl: '86400', urgency },
          body: bodyText,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)]),
        })
        status = response.status
        await response.body?.cancel?.().catch(() => {})
      } else {
        const res = await postUnifiedPush(
          registration.endpoint,
          bodyText,
          urgency,
          signal,
          rt.pushAllowLoopbackHttp === true,
          rt.pushLookup ?? dnsLookup,
        )
        status = res.status
      }
      if (status === 404 || status === 410) {
        // The endpoint answered Gone, but this delivery may have started before the phone
        // rotated or dropped its subscription: a newer registration must survive the late
        // answer. Evict only when the live registration still is the version and endpoint
        // this request went out with, and leave the queue alone when it is not.
        const current = registry?.list().find(entry => entry.deviceId === device.deviceId)
        const live = current?.push === undefined ? undefined : pushRegistrations.get(device.deviceId)
        if (live !== undefined && live.version === sentWith.version && live.endpoint === sentWith.endpoint && current.push.endpoint === sentWith.endpoint) {
          registry?.setPush(device.deviceId, undefined)
          pushRegistrations.delete(device.deviceId)
          clearPushQueue(device.deviceId)
          reconcileFeed()
        }
      }
    }
  }

  const connectedPushState = (connectedNow) => {
    const connectedEndpoints = new Set()
    const connectedKeys = new Set()
    for (const entry of registry?.list() ?? []) {
      if (entry.kind !== 'phone' || !connectedNow.has(entry.deviceId)) continue
      if (entry.push?.endpoint) connectedEndpoints.add(entry.push.endpoint)
      if (entry.identityKey) connectedKeys.add(entry.identityKey)
    }
    return { connectedEndpoints, connectedKeys }
  }

  const isPushBlockedByConnectedPeer = (device, connectedNow, state = connectedPushState(connectedNow)) => (
    connectedNow.has(device.deviceId)
    || (device.push?.endpoint !== undefined && state.connectedEndpoints.has(device.push.endpoint))
    || (device.identityKey !== undefined && state.connectedKeys.has(device.identityKey))
  )

  const drainPushQueue = (deviceId) => {
    if (pushDraining.has(deviceId)) return
    pushDraining.add(deviceId)
    void (async () => {
      try {
        while (true) {
          const queue = pushQueues.get(deviceId)
          if (!queue || queue.length === 0) {
            pushQueues.delete(deviceId)
            return
          }
          const item = queue.shift()
          const current = registry?.list().find(entry => entry.deviceId === deviceId)
          if (current?.push === undefined || link === null) {
            pushQueues.delete(deviceId)
            return
          }
          const connectedNow = new Set(link.connectedDevices())
          if (isPushBlockedByConnectedPeer(current, connectedNow)) continue
          try {
            await deliverPush(current, item.notice, item.urgency, pushAbort.signal)
          } catch {
            /* offline push is best-effort; notices endpoint catches up on reconnect */
          }
        }
      } finally {
        pushDraining.delete(deviceId)
      }
    })()
  }

  const enqueueOfflinePushes = (notice) => {
    if (link === null || notice === null || typeof notice !== 'object') return
    const connectedNow = new Set(link.connectedDevices())
    const peerState = connectedPushState(connectedNow)
    const urgency = isUrgentNoticeKind(notice.kind) ? 'high' : 'normal'
    const preferDsh = effectiveMode() === 'official'
    // A phone paired in both official DSH Remote and custom-relay/direct modes can register
    // the same UnifiedPush endpoint on both device IDs. Skip any endpoint whose peer alias is
    // currently connected, and deduplicate offline aliases sharing an endpoint (preferring the
    // pairing matching the active transport mode).
    const candidates = (registry?.list() ?? [])
      .filter(device => device.kind === 'phone' && device.push !== undefined && !isPushBlockedByConnectedPeer(device, connectedNow, peerState))
      .sort((a, b) => Number(isDshDeviceId(b.deviceId) === preferDsh) - Number(isDshDeviceId(a.deviceId) === preferDsh))
    const seenEndpoints = new Set()
    for (const device of candidates) {
      const endpoint = device.push.endpoint
      if (endpoint) {
        if (seenEndpoints.has(endpoint)) continue
        seenEndpoints.add(endpoint)
      }
      let queue = pushQueues.get(device.deviceId)
      if (queue === undefined) {
        queue = []
        pushQueues.set(device.deviceId, queue)
      }
      if (queue.length >= MAX_PUSH_QUEUE) {
        const dropIndex = queue.findIndex(entry => entry.urgency !== 'high')
        queue.splice(dropIndex >= 0 ? dropIndex : 0, 1)
      }
      queue.push({ notice, urgency })
      drainPushQueue(device.deviceId)
    }
  }

  const lookupDevice = (deviceId) => (
    typeof deviceId === 'string' && deviceId !== ''
      ? registry?.list().find(entry => entry.deviceId === deviceId)
      : undefined
  )
  const allowBrowserAgents = () => isDesktopAppHost(rt)
  const isAgentSession = (raw) => {
    if (typeof raw !== 'string') return false
    const trimmed = raw.trim()
    if (trimmed === '') return false
    if (rt.agentOf?.(raw) !== undefined || (trimmed !== raw && rt.agentOf?.(trimmed) !== undefined)) return true
    const agents = rt.state?.agents
    if (isPlainObject(agents)) {
      for (const agent of Object.values(agents)) {
        if (!agent || typeof agent !== 'object') continue
        if (Array.isArray(agent.sessions) && (agent.sessions.includes(raw) || (trimmed !== raw && agent.sessions.includes(trimmed)))) return true
      }
    }
    return false
  }
  const isAgentId = (raw) => {
    if (typeof raw !== 'string') return false
    const trimmed = raw.trim()
    if (trimmed === '') return false
    if (rt.agentById?.(raw) !== undefined || (trimmed !== raw && rt.agentById?.(trimmed) !== undefined)) return true
    const agents = rt.state?.agents
    if (!isPlainObject(agents)) return false
    if (Object.hasOwn(agents, raw) || (trimmed !== raw && Object.hasOwn(agents, trimmed))) return true
    for (const agent of Object.values(agents)) {
      if (agent && typeof agent === 'object' && (agent.id === raw || agent.id === trimmed)) return true
    }
    return false
  }
  const isAgentTarget = (raw) => isAgentSession(raw) || isAgentId(raw)
  const hasTeamOwnershipIndex = () => typeof rt.botOf === 'function' && typeof rt.roomOf === 'function'
  const isTeamChatTarget = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id === '' || isAgentTarget(raw)) return false
    return rt.botOf?.(id) !== undefined
      || rt.chatOwners?.has?.(id) === true
      || rt.selfOf?.(id) !== undefined
      || rt.roomOf?.(id) !== undefined
      || rt.roomOwners?.has?.(id) === true
      || rt.pastOwners?.has?.(id) === true
      || rt.taskOwners?.has?.(id) === true
  }
  const isTeamSession = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id === '' || isAgentTarget(raw)) return false
    if (isTeamChatTarget(id) || rt.groupOwners?.has?.(id) === true) return true
    const switching = rt.state?.switching && Object.hasOwn(rt.state.switching, id) ? rt.state.switching[id] : undefined
    return switching !== undefined && (
      (typeof switching.botId === 'string' && switching.botId.trim() !== '')
      || (typeof switching.roomId === 'string' && switching.roomId.trim() !== '')
    )
  }
  const isKnownBot = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    return id !== '' && !isAgentTarget(raw) && rt.botOf?.(id) !== undefined
  }
  const isKnownRoom = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    return id !== '' && !isAgentTarget(raw) && rt.roomOf?.(id) !== undefined
  }
  const isBrowserAllowedSession = (raw) => isTeamSession(raw) || (allowBrowserAgents() && isAgentSession(raw))
  const isBrowserAllowedChatTarget = (raw) => isTeamChatTarget(raw) || (allowBrowserAgents() && isAgentSession(raw))
  const isBrowserDeniedSession = (raw) => {
    if (!allowBrowserAgents() && isAgentTarget(raw)) return true
    if (!hasTeamOwnershipIndex()) return false
    return !isBrowserAllowedSession(raw)
  }
  const isBrowserDeniedChatTarget = (raw) => {
    if (!allowBrowserAgents() && isAgentTarget(raw)) return true
    if (!hasTeamOwnershipIndex()) return false
    return !isBrowserAllowedChatTarget(raw)
  }
  const remoteStateOpts = (browser) => ({
    browser,
    allowBrowserAgents: browser && allowBrowserAgents(),
    isAgentSession,
    isAgentId,
    ...(hasTeamOwnershipIndex() ? { isTeamSession, isKnownBot, isKnownRoom } : {}),
  })

  const sanitizeHelloForBrowser = (value) => {
    if (allowBrowserAgents() || !isPlainObject(value) || !Array.isArray(value.capabilities)) return value
    return {
      ...value,
      capabilities: value.capabilities.filter(cap => !BROWSER_PLUGIN_HIDDEN_CAPABILITIES.has(cap)),
    }
  }

  // Per-device visibility gate for every feed event sent to a non-phone (browser) device.
  // Returning `undefined` causes `HostTunnelController.emit` to skip that tunnel completely
  // without encoding or transmitting any frame.
  const browserFeedPayload = (event, payload) => {
    const agentsAllowed = allowBrowserAgents()
    if (event === 'live') return remoteState(payload, remoteStateOpts(true))
    if (event === 'hello') return sanitizeHelloForBrowser(payload)
    if (event === 'revision') return payload
    if (event === 'room') {
      const roomId = typeof payload?.roomId === 'string' ? payload.roomId.trim() : ''
      if (roomId === '' || isAgentTarget(roomId)) return undefined
      if (hasTeamOwnershipIndex() && rt.roomOf?.(roomId) === undefined) return undefined
      return payload
    }
    if (event === 'send-confirmed') {
      if (isBrowserDeniedChatTarget(payload?.sessionId)) return undefined
      if (typeof payload?.chatId === 'string' && payload.chatId.trim() !== '') {
        if (!agentsAllowed && isAgentTarget(payload.chatId)) return undefined
        if (hasTeamOwnershipIndex() && !isBrowserAllowedChatTarget(payload.chatId) && !(agentsAllowed && isAgentId(payload.chatId))) return undefined
      }
      return payload
    }
    if (event === 'stream' || event === 'message') {
      if (!payload || typeof payload !== 'object') return undefined
      if (!agentsAllowed && (isAgentTarget(payload.sessionId)
        || isAgentTarget(payload.ownerSessionId)
        || isAgentTarget(payload.chatId)
        || isAgentTarget(payload.botId)
        || isAgentTarget(payload.agentId))) {
        return undefined
      }
      if (hasTeamOwnershipIndex()) {
        const sid = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        if (sid === '' || !isBrowserAllowedSession(sid)) return undefined
        if (typeof payload.botId === 'string' && payload.botId.trim() !== '' && !isKnownBot(payload.botId)) return undefined
        if (typeof payload.agentId === 'string' && payload.agentId.trim() !== '' && !(agentsAllowed && isAgentId(payload.agentId))) return undefined
      } else if (event === 'stream') {
        const sid = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        if (sid === '') return undefined
      }
      return payload
    }
    if (event === 'notice') {
      if (!payload || typeof payload !== 'object') return undefined
      if (!agentsAllowed && (isAgentTarget(payload.sessionId)
        || isAgentTarget(payload.ownerSessionId)
        || isAgentTarget(payload.chatId)
        || isAgentTarget(payload.botId)
        || isAgentTarget(payload.agentId))) {
        return undefined
      }
      if (hasTeamOwnershipIndex()) {
        const ownerSid = typeof payload.ownerSessionId === 'string' ? payload.ownerSessionId.trim() : ''
        const sid = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        const chatId = typeof payload.chatId === 'string' ? payload.chatId.trim() : ''
        const botId = typeof payload.botId === 'string' ? payload.botId.trim() : ''
        const roomId = typeof payload.roomId === 'string' ? payload.roomId.trim() : ''
        const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : ''
        if (botId !== '' && !isKnownBot(botId)) return undefined
        if (roomId !== '' && rt.roomOf?.(roomId) === undefined) return undefined
        if (agentId !== '' && !(agentsAllowed && isAgentId(agentId))) return undefined
        if (ownerSid !== '') {
          if (!isBrowserAllowedSession(ownerSid)) return undefined
        } else if (sid !== '') {
          if (!isBrowserAllowedSession(sid)) {
            // Subagent approval notices carry the subagent child `sessionId`; admit only
            // when a matching browser-allowed approval exists for that Bot (or for a
            // registered Classic DSH Agent on a standalone desktop app host).
            const matchesAllowedSubagentApproval = payload.kind === 'approval'
              && (rt.approvalsView?.() ?? []).some(entry => (
                entry?.sessionId === sid
                && (botId === '' ? (entry?.botId === undefined && agentsAllowed) : entry?.botId === botId)
                && isBrowserApprovalAllowed(entry, {
                  allowBrowserAgents: agentsAllowed,
                  isAgent: isAgentSession,
                  isAllowedTeamSession: isTeamSession,
                  isKnownBot,
                })
              ))
            if (!matchesAllowedSubagentApproval) return undefined
          }
        } else if (chatId !== '') {
          if (!isBrowserAllowedSession(chatId)) return undefined
        } else if (botId === '' && roomId === '' && !(agentsAllowed && agentId !== '' && isAgentId(agentId))) {
          return undefined
        }
      }
      return payload
    }
    if (payload && typeof payload === 'object') {
      if (!agentsAllowed && (isAgentTarget(payload.sessionId)
        || isAgentTarget(payload.ownerSessionId)
        || isAgentTarget(payload.chatId)
        || isAgentTarget(payload.botId)
        || isAgentTarget(payload.agentId))) {
        return undefined
      }
      if (hasTeamOwnershipIndex()) {
        const effectiveSid = [payload.ownerSessionId, payload.sessionId, payload.chatId]
          .find(val => typeof val === 'string' && val.trim() !== '')
        if (effectiveSid !== undefined && !isBrowserAllowedSession(effectiveSid)) return undefined
      }
    }
    return payload
  }

  const emitFeed = (running, event, payload) => {
    running.emit(event, undefined, (targetDeviceId) => {
      const target = lookupDevice(targetDeviceId)
      if (target === undefined) return undefined
      if (target.kind === 'phone') {
        return event === 'live' ? remoteState(payload, remoteStateOpts(false)) : payload
      }
      return browserFeedPayload(event, payload)
    })
  }

  const streamBuffers = new Map()
  let streamFlushTimer = null
  const clearStreamBuffers = () => {
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    streamBuffers.clear()
  }
  const flushStreamKey = (running, key) => {
    const entry = streamBuffers.get(key)
    if (entry === undefined) return
    streamBuffers.delete(key)
    if (streamBuffers.size === 0 && streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    if (link === running && readyCount > 0) emitFeed(running, 'stream', entry)
  }
  const flushAllStreams = (running) => {
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    if (streamBuffers.size === 0) return
    const pending = [...streamBuffers.values()]
    streamBuffers.clear()
    if (link !== running || readyCount <= 0) return
    for (const entry of pending) emitFeed(running, 'stream', entry)
  }

  // Forwards one feed event to the connected devices. Live rapid stream deltas are
  // coalesced per attempt (see the flush helpers above); replayed frames bypass the
  // buffers because they carry the accumulated text as one snapshot, and buffering
  // them behind live deltas would corrupt the rebuild.
  const forwardFeedEvent = (running, event, payload, { coalesce = true } = {}) => {
    if (event === 'terminal' || event === 'terminal-exit' || event === 'jobs' || event === 'workspace-changed') return
    if (readyCount > 0) {
      if (coalesce && event === 'stream'
        && payload !== null
        && typeof payload === 'object'
        && payload.phase === undefined
        && typeof payload.text === 'string'
        && typeof payload.sessionId === 'string'
        && typeof payload.attemptId === 'string') {
        const key = `${payload.sessionId}\0${payload.attemptId}`
        const existing = streamBuffers.get(key)
        if (existing !== undefined) {
          existing.text += payload.text
          if (existing.text.length >= STREAM_COALESCE_MAX_CHARS) flushStreamKey(running, key)
        } else {
          streamBuffers.set(key, { ...payload })
          if (payload.text.length >= STREAM_COALESCE_MAX_CHARS) {
            flushStreamKey(running, key)
          } else if (streamFlushTimer === null) {
            streamFlushTimer = setTimeout(() => flushAllStreams(running), STREAM_COALESCE_MS)
            streamFlushTimer.unref?.()
          }
        }
      } else {
        if (coalesce && event === 'stream' && payload && typeof payload.sessionId === 'string' && typeof payload.attemptId === 'string') {
          flushStreamKey(running, `${payload.sessionId}\0${payload.attemptId}`)
        } else if (coalesce && (event === 'message' || event === 'room')) {
          flushAllStreams(running)
        }
        emitFeed(running, event, payload)
      }
    }
    if (event === 'notice') enqueueOfflinePushes(payload)
  }

  const reconcileFeed = (replay = false) => {
    const running = link
    const wantFeed = running !== null && (readyCount > 0 || hasPushDevices())
    if (wantFeed && feedUntap === null) {
      feedUntap = rt.feedTap((event, payload) => forwardFeedEvent(running, event, payload))
    } else if (!wantFeed && feedUntap !== null) {
      clearStreamBuffers()
      feedUntap()
      feedUntap = null
    }
    // A device that (re)connects mid-turn missed the stream frames already published.
    // Replaying the feed opening re-sends the accumulated reply text to every connected
    // device; the ones already tracking it rebuild the same text, the newcomer catches up.
    // Pending coalesced live deltas flush first and the replay bypasses the buffers:
    // its `start` frame resets the client's accumulation and its text frame carries the
    // full snapshot, so a buffered partial delta must never land after it.
    if (replay && running !== null && readyCount > 0 && typeof rt.replayFeed === 'function') {
      flushAllStreams(running)
      rt.replayFeed((event, payload) => forwardFeedEvent(running, event, payload, { coalesce: false }))
    }
  }

  const read = () => {
    if (data !== undefined) return data
    try { data = JSON.parse(readFileSync(path, 'utf8')) } catch { data = {} }
    if (!Array.isArray(data.devices)) data.devices = []
    registry = new DeviceRegistry(data.devices, (devices) => { data.devices = devices; write() })
    return data
  }
  // Revocations whose disk write failed stay owed: the device is already out of
  // the in-memory registry (and its tunnel is dropped) but the pre-failure
  // phone.json still carries it, so a restart would re-pair it. The endpoint
  // can retry the persistence of exactly these ids, and any successful write —
  // of any change — persists the same memory state and clears the debt. The
  // entry keeps a snapshot of the revoked device so the device list can keep
  // showing it (disconnected) while the revocation is unproven: revocation is
  // retryable exactly as long as the user can still see and remove the device.
  const unpersistedRevocations = new Map()
  // The write running inside a revocation is a security-critical durability
  // barrier, not an ordinary flush: a power loss before the rename's entry is
  // proven durable can bring back the pre-revocation phone.json and RE-GRANT
  // access to the revoked device. Ordinary configuration or pairing writes
  // stay lenient (the change is the truth on disk the moment the atomic
  // rename lands; only its power-loss window is unproven), but a write that
  // carries a revocation must surface an unproven flush as a failure so the
  // revocation stays visible and retryable instead of looking done.
  let revokingWrite = false
  const write = () => {
    try {
      mkdirSync(rt.home, { recursive: true })
      // Unique random suffix: a leftover temp from a dead process is never
      // truncated/reused, so the 0600 create-mode always applies to a freshly
      // created file.
      const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      try {
        // Flushed before the rename publishes it: after a crash or power loss, a
        // renamed phone.json whose bytes never reached the disk can come back empty,
        // and an empty file reads as an unconfigured link that silently forgets every
        // paired phone (#2238).
        writeFileFlushedSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
        chmodSync(temp, 0o600)
        replaceFileSync(temp, path)
      } catch (error) {
        try { rmSync(temp, { force: true }) } catch {}
        throw error
      }
      // The rename is already published, so a directory-fsync failure can never
      // un-publish it: it only means the new pairing/revocation may reappear or
      // vanish after a power loss before the next write flushes the directory.
      // The owed revocations settle ONLY behind the proven flush — never behind
      // the rename alone: a power loss inside that window resurrects the
      // pre-revocation phone.json and re-grants the revoked device access, so
      // the revocation must stay visible and retryable until the directory
      // itself is proven flushed.
      if (revokingWrite) {
        // The write carrying a revocation is a strict durability barrier: it
        // throws on POSIX when the flush fails or cannot even be attempted
        // (EINVAL), and Windows degrades to the documented no-op. The caller
        // keeps the revocation in effect (disconnected, blocked) and records
        // the owed persistence while surfacing the retryable failure — success
        // is only ever reported behind the flush that genuinely ran.
        syncDirRequiredSync(rt.home)
        unpersistedRevocations.clear()
        return
      }
      try {
        // An ordinary write stays lenient — the change is already the truth on
        // disk and throwing here would report a failure for a write that is
        // already published — but it still settles owed revocations only when
        // its flush genuinely ran: the published memory state and the durable
        // memory state are only the same thing behind the proven barrier.
        const proven = syncDirSync(rt.home)
        if (proven === true || process.platform === 'win32') unpersistedRevocations.clear()
      } catch (error) {
        rt.warn?.('ds-bot: phone.json is written but its directory could not be flushed, so a power loss before the next write may lose this change: %s', error)
      }
    } finally {
      rt.bumpLive?.('phone')
    }
  }
  const effectiveMode = () => {
    if (PHONE_MODES.has(data.mode)) return data.mode
    return data.server && data.server !== DEFAULT_SERVER && data.server !== LEGACY_OFFICIAL_RELAY ? 'custom-relay' : 'official'
  }
  const tailscaleConfig = () => {
    const ts = data.tailscale && typeof data.tailscale === 'object' ? data.tailscale : {}
    return {
      useServe: ts.useServe !== false,
      servePort: Number.isInteger(ts.servePort) ? ts.servePort : DEFAULT_TAILSCALE_SERVE_PORT,
      localPort: Number.isInteger(ts.localPort) ? ts.localPort : DEFAULT_DIRECT_PORT,
      publicUrl: typeof ts.publicUrl === 'string' ? ts.publicUrl : '',
    }
  }
  const sshConfig = () => {
    const cfg = data.ssh && typeof data.ssh === 'object' ? data.ssh : {}
    return {
      managed: cfg.managed === true,
      target: typeof cfg.target === 'string' ? cfg.target : '',
      sshPort: Number.isInteger(cfg.sshPort) ? cfg.sshPort : DEFAULT_SSH_PORT,
      identityFile: typeof cfg.identityFile === 'string' ? cfg.identityFile : '',
      remoteBind: cfg.remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
      remotePort: Number.isInteger(cfg.remotePort) ? cfg.remotePort : DEFAULT_SSH_REMOTE_PORT,
      localPort: Number.isInteger(cfg.localPort) ? cfg.localPort : DEFAULT_DIRECT_PORT,
      publicUrl: typeof cfg.publicUrl === 'string' ? cfg.publicUrl : '',
    }
  }
  const serverUrl = () => {
    const mode = effectiveMode()
    if (mode === 'official') return officialServerUrl()
    if (mode === 'custom-relay') return data.server || ''
    if (mode === 'tailscale') {
      const ts = tailscaleConfig()
      if (ts.publicUrl) return ts.publicUrl
      const detected = probeSnapshot?.tailscale
      if (ts.useServe && detected?.dnsName) {
        return ts.servePort === 443
          ? `wss://${detected.dnsName}${LINK_PATH}`
          : `wss://${detected.dnsName}:${ts.servePort}${LINK_PATH}`
      }
      if (!ts.useServe && detected?.ip) {
        const port = link?.listeningPort ?? ts.localPort
        return `ws://${detected.ip}:${port}${LINK_PATH}`
      }
      return ''
    }
    if (mode === 'ssh') {
      const ssh = sshConfig()
      if (ssh.publicUrl) return ssh.publicUrl
      if (ssh.managed) {
        if (ssh.remoteBind === '0.0.0.0') {
          const host = extractSshHostname(ssh.target)
          return host ? `ws://${host}:${ssh.remotePort}${LINK_PATH}` : ''
        }
        // Loopback reverse tunnel requires a TLS reverse proxy (or explicit publicUrl)
        // to be reachable from a phone; avoid generating an unreachable 127.0.0.1 QR code.
        return ''
      }
      const port = link?.listeningPort ?? ssh.localPort
      return `ws://127.0.0.1:${port}${LINK_PATH}`
    }
    return DEFAULT_SERVER
  }
  const runProbe = async () => {
    if (probeInFlight !== null) return probeInFlight
    probeInFlight = (async () => {
      const [tailscale, ssh] = await Promise.all([
        (probeTailscaleFn ?? probeTailscale)(execFileFn ? { execFileFn } : undefined),
        (probeSshFn ?? probeSsh)(execFileFn ? { execFileFn } : undefined),
      ])
      probeSnapshot = { tailscale, ssh, checkedAt: Date.now() }
      return probeSnapshot
    })().finally(() => {
      probeInFlight = null
    })
    return probeInFlight
  }
  const configKey = () => {
    const mode = effectiveMode()
    if (mode === 'official') {
      const idHint = data.dsh?.identity?.deviceId ?? data.identity?.deviceId ?? ''
      return `official:${officialServerUrl()}:${idHint}`
    }
    if (mode === 'custom-relay') return `custom-relay:${data.server || ''}`
    if (mode === 'tailscale') {
      const ts = tailscaleConfig()
      return `tailscale:${ts.useServe ? 'serve' : 'ip'}:${ts.servePort}:${ts.localPort}:${ts.publicUrl}`
    }
    if (mode === 'ssh') {
      const ssh = sshConfig()
      return `ssh:${ssh.managed ? 'managed' : 'manual'}:${ssh.target}:${ssh.sshPort}:${ssh.identityFile}:${ssh.remoteBind}:${ssh.remotePort}:${ssh.localPort}:${ssh.publicUrl}`
    }
    return 'official'
  }
  const identity = () => {
    const keys = data.identity
    try {
      if (keys && deviceIdFor(keys.publicKey) === keys.deviceId && typeof keys.privateKey === 'string' && typeof data.accessToken === 'string') return keys
    } catch { /* a broken key is made again */ }
    const fresh = generateKeyPair()
    data.identity = { deviceId: deviceIdFor(fresh.publicKey), ...fresh }
    data.accessToken = randomToken()
    data.devices = []
    registry = new DeviceRegistry([], (devices) => { data.devices = devices; write() })
    write()
    return data.identity
  }

  const dshIdentity = () => {
    const rotated = data.dsh?.identity
    if (rotated && typeof rotated === 'object') {
      try {
        if (typeof rotated.publicKey === 'string' && typeof rotated.privateKey === 'string' && dshDeviceIdFor(rotated.publicKey) === rotated.deviceId) {
          return rotated
        }
      } catch { /* fall back to primary keypair */ }
    }
    const base = identity()
    return { deviceId: dshDeviceIdFor(base.publicKey), publicKey: base.publicKey, privateKey: base.privateKey }
  }

  const parseStoredDshTokens = (raw) => {
    if (typeof raw !== 'string' || raw.trim() === '') return null
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return null
      if (typeof parsed.serverUrl !== 'string'
        || typeof parsed.deviceId !== 'string'
        || typeof parsed.identityKey !== 'string'
        || typeof parsed.accessToken !== 'string'
        || typeof parsed.refreshToken !== 'string'
        || !Number.isSafeInteger(parsed.accessTokenExpiresAt)
        || !Number.isSafeInteger(parsed.refreshTokenExpiresAt)) {
        return null
      }
      return parsed
    } catch {
      return null
    }
  }

  // Host-only 0600 credential file beside phone.json, intentionally isolated from the
  // Bot Secrets Vault (secrets.json) so remote TEAM_ENDPOINTS (secret-*), Bot tools
  // (list_secrets / request_secret), and encrypted vault locks can never inspect,
  // escalate, tamper with, or block official host relay credentials.
  const readRawDshTokens = () => {
    try {
      return readFileSync(dshAuthPath, 'utf8')
    } catch {
      return null
    }
  }

  const writeRawDshTokens = (serialized) => {
    mkdirSync(rt.home, { recursive: true })
    const temp = `${dshAuthPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileFlushedSync(temp, `${serialized}\n`, { mode: 0o600 })
      chmodSync(temp, 0o600)
      replaceFileSync(temp, dshAuthPath)
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch {}
      throw error
    }
    try { syncDirSync(rt.home) } catch {}
  }

  const deleteRawDshTokens = () => {
    try { rmSync(dshAuthPath, { force: true }) } catch {}
    try { syncDirSync(rt.home) } catch {}
  }

  const readDshTokensSync = () => {
    const parsed = parseStoredDshTokens(readRawDshTokens())
    if (!parsed) return null
    const expectedServer = officialServerUrl()
    const hostId = dshIdentity()
    if (parsed.serverUrl !== expectedServer || parsed.deviceId !== hostId.deviceId || parsed.identityKey !== hostId.publicKey) {
      return null
    }
    return parsed
  }

  const readDshTokens = async () => readDshTokensSync()

  const writeDshTokens = async (creds, { expected = null, expectedEpoch = null } = {}) => withDshSecretLock(async () => {
    if (expectedEpoch !== null && expectedEpoch !== dshAuthEpoch) return false
    const matchesExpected = (raw) => {
      if (!expected) return true
      const parsed = parseStoredDshTokens(raw)
      if (!parsed) return false
      if (expected.deviceId && parsed.deviceId !== expected.deviceId) return false
      if (expected.refreshToken && parsed.refreshToken !== expected.refreshToken) return false
      return true
    }
    const currentRaw = readRawDshTokens()
    if (expected !== null && (currentRaw === null || !matchesExpected(currentRaw))) return false
    writeRawDshTokens(JSON.stringify(creds))
    dshSecretLoaded = true
    dshSignedInCache = true
    if (expectedEpoch !== null) dshSessionEpoch += 1
    return true
  })

  const deleteDshTokens = async (expected = null, { expectedEpoch = null, expectedSessionEpoch = null } = {}) => withDshSecretLock(async () => {
    if (expectedEpoch !== null && expectedEpoch !== dshAuthEpoch) return false
    if (expectedSessionEpoch !== null && expectedSessionEpoch !== dshSessionEpoch) return false
    const matchesExpected = (raw) => {
      if (!expected) return true
      const parsed = parseStoredDshTokens(raw)
      if (!parsed) return true
      if (expected.deviceId && parsed.deviceId !== expected.deviceId) return false
      if (expected.refreshToken && parsed.refreshToken !== expected.refreshToken) return false
      return true
    }
    const currentRaw = readRawDshTokens()
    if (currentRaw === null) {
      dshSecretLoaded = true
      dshSignedInCache = false
      return true
    }
    if (!matchesExpected(currentRaw)) return false
    deleteRawDshTokens()
    dshSecretLoaded = true
    dshSignedInCache = false
    return true
  })

  const takeAndDeleteDshTokens = async (expectedEpoch) => withDshSecretLock(async () => {
    if (expectedEpoch !== dshAuthEpoch) return { cleared: false, existing: null }
    const existing = parseStoredDshTokens(readRawDshTokens())
    deleteRawDshTokens()
    dshSecretLoaded = true
    dshSignedInCache = false
    return { cleared: true, existing }
  })

  const hydrateDshAuth = () => {
    if (dshHydrated) return
    // Avoid disk reads or identity creation during cold start when official relay access
    // is off and no DSH account has been recorded.
    if (!data.on && !data.dsh?.account) return
    dshHydrated = true
    const next = readDshTokensSync() !== null
    dshSecretLoaded = true
    dshSignedInCache = next
  }

  const completeDshAuthWithToken = async (targetServer, accountToken, epoch, signal) => {
    const api = new DshApiClient(targetServer, { fetch: fetchFn ?? fetch })
    const { account } = await api.accountMe(accountToken, signal)
    if (epoch !== dshAuthEpoch) return
    let hostId = dshIdentity()
    let rotatedIdentity = null
    const descriptorFor = (id) => ({
      deviceId: id.deviceId,
      name: hostname(),
      role: 'host',
      platform: normalizeDshPlatform(process.platform),
      identityKey: id.publicKey,
      clientVersion: PKG_VERSION,
    })
    let tokens
    try {
      tokens = await api.registerDevice(descriptorFor(hostId), accountToken, signal)
    } catch (error) {
      if (error instanceof DshApiError && error.code === 'DEVICE_REVOKED') {
        if (epoch !== dshAuthEpoch) return
        // Generate rotated identity in memory first; only commit to phone.json after
        // registerDevice succeeds so failed/cancelled rotations never desync host state.
        const fresh = generateKeyPair()
        hostId = { deviceId: dshDeviceIdFor(fresh.publicKey), ...fresh }
        rotatedIdentity = hostId
        tokens = await api.registerDevice(descriptorFor(hostId), accountToken, signal)
      } else {
        throw error
      }
    }
    if (epoch !== dshAuthEpoch) return
    const written = await writeDshTokens({
      serverUrl: targetServer,
      deviceId: hostId.deviceId,
      identityKey: hostId.publicKey,
      account,
      ...tokens,
    }, { expectedEpoch: epoch })
    if (!written) return
    if (epoch !== dshAuthEpoch) {
      await deleteDshTokens({ deviceId: hostId.deviceId, refreshToken: tokens.refreshToken }).catch(() => {})
      return
    }
    try {
      read()
      data.dsh = {
        ...(data.dsh && typeof data.dsh === 'object' ? data.dsh : {}),
        ...(rotatedIdentity ? { identity: rotatedIdentity } : {}),
        serverUrl: targetServer,
        deviceId: hostId.deviceId,
        account,
        authorizedAt: Date.now(),
      }
      if (rotatedIdentity) {
        // Old DSH-paired phones pinned the revoked host keypair and can no longer reconnect
        // or decrypt UnifiedPush envelopes sealed by the rotated keypair; preserve non-DSH
        // (custom-relay / Tailscale / SSH) pairings untouched.
        const prevDevices = Array.isArray(data.devices) ? data.devices : []
        const remaining = prevDevices.filter(entry => !isDshDeviceId(entry.deviceId))
        if (remaining.length !== prevDevices.length) {
          data.devices = remaining
          registry = new DeviceRegistry(remaining, (devices) => { data.devices = devices; write() })
        }
      }
      dshAuthError = null
      dshSignedInCache = true
      write()
    } catch (error) {
      await deleteDshTokens({ deviceId: hostId.deviceId, refreshToken: tokens.refreshToken }).catch(() => {})
      throw error
    }
    reconcile()
    link?.reconnectNow?.()
    rt.notifyLive?.('phone')
  }

  const startDshAuth = async () => {
    read()
    const targetServer = officialServerUrl()
    const epoch = ++dshAuthEpoch
    closeDshPending()
    dshAuthError = null
    const abortController = new AbortController()
    dshAuthAbort = abortController
    const api = new DshApiClient(targetServer, { fetch: fetchFn ?? fetch })
    const session = await api.startOAuthQrLogin('dsbot', abortController.signal)
    if (epoch !== dshAuthEpoch) return
    const startedAt = Date.now()
    const expiresAt = startedAt + session.expiresIn * 1000
    const pending = {
      qrId: session.qrId,
      scanUrl: session.scanUrl,
      serverUrl: targetServer,
      startedAt,
      expiresAt,
      epoch,
      abortController,
      timer: null,
    }
    dshPending = pending
    rt.bumpLive?.('phone')

    const schedulePoll = () => {
      if (dshPending !== pending || epoch !== dshAuthEpoch) return
      if (Date.now() >= expiresAt) {
        closeDshPending()
        dshAuthError = 'Sign-in expired. Please try again.'
        rt.notifyLive?.('phone')
        return
      }
      pending.timer = setTimeout(async () => {
        pending.timer = null
        if (dshPending !== pending || epoch !== dshAuthEpoch) return
        try {
          const result = await api.pollOAuthQrLogin(pending.qrId, abortController.signal)
          if (dshPending !== pending || epoch !== dshAuthEpoch) return
          if (result.status === 'pending') {
            schedulePoll()
            return
          }
          if (result.status === 'expired') {
            closeDshPending()
            dshAuthError = 'Sign-in expired. Please try again.'
            rt.notifyLive?.('phone')
            return
          }
          closeDshPending({ abort: false })
          try {
            await completeDshAuthWithToken(targetServer, result.token, epoch, abortController.signal)
          } finally {
            if (dshAuthAbort === abortController) dshAuthAbort = null
          }
        } catch (error) {
          if (epoch !== dshAuthEpoch || abortController.signal.aborted) return
          if (dshPending === pending && error instanceof DshApiError && error.retryable && Date.now() < expiresAt) {
            schedulePoll()
            return
          }
          closeDshPending()
          dshAuthError = error instanceof Error ? error.message : String(error)
          rt.notifyLive?.('phone')
        }
      }, dshPollIntervalMs)
      pending.timer.unref?.()
    }
    schedulePoll()
  }

  const signOutDshAuth = async () => {
    read()
    const epoch = ++dshAuthEpoch
    dshSessionEpoch += 1
    closeDshPending()
    dshAuthError = null
    const targetServer = officialServerUrl()
    // Local-first sign-out: atomically clear on-disk tokens, metadata, and live link
    // BEFORE attempting best-effort remote revocation so slow networks, app exit, or
    // subsequent sign-in/cancel actions can never leave stale local credentials behind.
    const { cleared, existing } = await takeAndDeleteDshTokens(epoch)
    if (!cleared || epoch !== dshAuthEpoch) return
    read()
    if (data.dsh && typeof data.dsh === 'object') {
      delete data.dsh.serverUrl
      delete data.dsh.deviceId
      delete data.dsh.account
      delete data.dsh.authorizedAt
      if (Object.keys(data.dsh).length === 0) delete data.dsh
    }
    write()
    if (effectiveMode() === 'official' && link !== null) {
      link.reconnectNow()
    }
    rt.notifyLive?.('phone')
    if (existing?.accessToken && existing.serverUrl === targetServer) {
      const api = new DshApiClient(targetServer, { fetch: fetchFn ?? fetch })
      await api.revokeSelf(existing.accessToken).catch(() => {})
    }
  }

  // A phone may call every endpoint but these: pairing stays on the computer.
  // When the call carries `state` (the payload the phone would send `state`) and
  // it moved the team, the reply carries the new state too — one round trip
  // through the relay instead of waiting for the revision event and a read.
  const hasInvalidTargetShape = (endpoint, payload) => {
    if (payload === undefined || payload === null) return false
    if (!isPlainObject(payload)) return true
    for (const field of BROWSER_SCALAR_ID_FIELDS) {
      if (isNonNullNonString(payload[field])) return true
    }
    if (payload.file !== undefined && payload.file !== null) {
      if (!isPlainObject(payload.file)) return true
      if (isNonNullNonString(payload.file.sessionId) || isNonNullNonString(payload.file.ownerSessionId)) return true
    } else if (endpoint === 'file-text' && payload.file === null) {
      return true
    }
    if (payload.items !== undefined && payload.items !== null) {
      if (!Array.isArray(payload.items)) return true
      for (const item of payload.items) {
        if (typeof item === 'string') continue
        if (!isPlainObject(item)) return true
        for (const field of BROWSER_ITEM_ID_FIELDS) {
          if (isNonNullNonString(item[field])) return true
        }
      }
    }
    if (payload.ancestors !== undefined && payload.ancestors !== null) {
      if (!Array.isArray(payload.ancestors)) return true
      for (const hop of payload.ancestors) {
        if (typeof hop === 'string') continue
        if (!isPlainObject(hop)) return true
        if (isNonNullNonString(hop.sessionId) || isNonNullNonString(hop.parent)) return true
      }
    }
    return false
  }
  const payloadTargetsAgent = (payload) => {
    if (!isPlainObject(payload)) return false
    if (isAgentTarget(payload.sessionId)
      || isAgentTarget(payload.ownerSessionId)
      || isAgentTarget(payload.chatId)
      || isAgentTarget(payload.parent)
      || isAgentTarget(payload.botId)
      || isAgentTarget(payload.target)
      || isAgentTarget(payload.agentId)
      || isAgentTarget(payload.file?.sessionId)
      || isAgentTarget(payload.file?.ownerSessionId)) {
      return true
    }
    if (Array.isArray(payload.items)) {
      for (const item of payload.items) {
        if (typeof item === 'string') {
          if (isAgentTarget(item)) return true
        } else if (isPlainObject(item)
          && (isAgentTarget(item.botId)
            || isAgentTarget(item.sessionId)
            || isAgentTarget(item.ownerSessionId)
            || isAgentTarget(item.chatId)
            || isAgentTarget(item.agentId))) {
          return true
        }
      }
    }
    if (Array.isArray(payload.ancestors)) {
      for (const hop of payload.ancestors) {
        if (typeof hop === 'string' ? isAgentTarget(hop) : isAgentTarget(hop?.sessionId)) return true
      }
    }
    return false
  }
  const agentCardDenied = (endpoint, payload) => {
    if (endpoint === 'answer-question' || endpoint === 'dismiss-question') {
      const cardId = typeof payload?.questionId === 'string' && payload.questionId !== ''
        ? payload.questionId
        : (typeof payload?.id === 'string' ? payload.id : '')
      if (cardId !== '') {
        for (const [sid, card] of Object.entries(rt.state?.questions ?? {})) {
          if (card?.id === cardId && isBrowserDeniedSession(sid)) return true
        }
      }
    }
    if (endpoint === 'view-reply' || endpoint === 'dismiss-view') {
      const cardId = typeof payload?.viewId === 'string' && payload.viewId !== ''
        ? payload.viewId
        : (typeof payload?.id === 'string' ? payload.id : '')
      if (cardId !== '') {
        for (const [sid, card] of Object.entries(rt.state?.views ?? {})) {
          if (card?.id === cardId && isBrowserDeniedSession(sid)) return true
        }
      }
    }
    return false
  }
  const agentApprovalDenied = (endpoint, payload) => {
    if (endpoint !== 'approval-answer') return false
    const id = String(payload?.id ?? '')
    if (id === '') return false
    const entry = rt.approvalById?.(id) ?? rt.approvalsView?.()?.find(item => item.id === id)
    if (entry === undefined) return false
    return !isBrowserApprovalAllowed(entry, {
      allowBrowserAgents: allowBrowserAgents(),
      isAgent: isAgentSession,
      ...(hasTeamOwnershipIndex() ? { isAllowedTeamSession: isTeamSession, isKnownBot } : {}),
    })
  }
  const hasParentArg = payload => payload?.parent !== undefined && payload?.parent !== null && String(payload.parent).trim() !== ''
  const agentAccessError = (device, endpoint, payload) => {
    if (endpoint === 'approval-answer' && payload?.choice === 'always') {
      return { code: 'bot/refused', message: 'Always allow is available on the computer', details: {} }
    }
    if (endpoint === 'computer-app-answer' && payload?.answer === 'full') {
      return { code: 'bot/refused', message: 'Full access is available on the computer', details: {} }
    }
    if (endpoint === 'image' && hasParentArg(payload)) {
      return device.kind !== 'phone'
        ? BROWSER_DENIED
        : { code: 'bot/refused', message: 'Session logs are read on the computer', details: {} }
    }
    if (device.kind !== 'phone') {
      const agentsAllowed = allowBrowserAgents()
      if (hasInvalidTargetShape(endpoint, payload)
        || (!agentsAllowed && payloadTargetsAgent(payload))
        || agentApprovalDenied(endpoint, payload)
        || agentCardDenied(endpoint, payload)) {
        return BROWSER_DENIED
      }
      // Browsers may never target unadopted standalone DSH sessions; in plugin mode
      // they are also restricted from Classic DSH Agent sessions and Classic subagents.
      if (BROWSER_SESSION_ENDPOINTS.has(endpoint) && hasTeamOwnershipIndex()) {
        if (typeof payload?.sessionId === 'string' && payload.sessionId.trim() !== '') {
          const allowed = endpoint === 'send'
            ? isBrowserAllowedChatTarget(payload.sessionId)
            : isBrowserAllowedSession(payload.sessionId)
          if (!allowed) return BROWSER_DENIED
        }
        if (typeof payload?.ownerSessionId === 'string' && payload.ownerSessionId.trim() !== ''
          && !isBrowserAllowedSession(payload.ownerSessionId)) {
          return BROWSER_DENIED
        }
        if (endpoint === 'file-text'
          && typeof payload?.file?.sessionId === 'string'
          && payload.file.sessionId.trim() !== ''
          && !isBrowserAllowedSession(payload.file.sessionId)) {
          return BROWSER_DENIED
        }
        if (endpoint === 'file-text'
          && typeof payload?.file?.ownerSessionId === 'string'
          && payload.file.ownerSessionId.trim() !== ''
          && !isBrowserAllowedSession(payload.file.ownerSessionId)) {
          return BROWSER_DENIED
        }
      }
    }
    return undefined
  }
  const callBot = async (params, signal, deviceId, { binary, supportsBinary = false } = {}) => {
    const endpoint = String(params?.endpoint ?? '')
    const agentsAllowed = allowBrowserAgents()
    // Fail closed if the calling device is missing, unknown, or was revoked.
    let device = lookupDevice(deviceId)
    const remoteDenied = remoteAccessError(device, endpoint, { allowBrowserAgents: agentsAllowed })
    if (remoteDenied !== undefined) return { ok: false, error: remoteDenied }
    try {
      await rt.load?.()
    } catch (error) {
      return {
        ok: false,
        error: {
          code: loadErrorCode(error),
          message: error?.message ?? String(error),
          details: error?.details && typeof error.details === 'object' ? error.details : {},
        },
      }
    }
    // Re-check device membership after awaiting load() so a revocation during the
    // async yield cannot proceed with a stale device snapshot.
    device = lookupDevice(deviceId)
    const recheckDenied = remoteAccessError(device, endpoint, { allowBrowserAgents: allowBrowserAgents() })
    if (recheckDenied !== undefined) return { ok: false, error: recheckDenied }
    const agentDenied = agentAccessError(device, endpoint, params?.payload)
    if (agentDenied !== undefined) return { ok: false, error: agentDenied }
    const browser = device.kind !== 'phone'
    if (endpoint === 'push-register') {
      const payload = params?.payload ?? {}
      if (payload?.kind !== 'unifiedpush') {
        return { ok: false, error: { code: 'bot/invalid', message: 'Push kind must be unifiedpush', details: {} } }
      }
      if (!isValidPushEndpoint(payload?.endpoint, { allowLoopbackHttp: rt.pushAllowLoopbackHttp === true })) {
        return { ok: false, error: { code: 'bot/invalid', message: 'Push endpoint must be a valid https:// URL', details: {} } }
      }
      registry.setPush(device.deviceId, { kind: 'unifiedpush', endpoint: payload.endpoint, updatedAt: Date.now() })
      pushRegistrations.set(device.deviceId, { version: ++pushVersionCounter, endpoint: payload.endpoint })
      reconcileFeed()
      // Notices queued before this registration may have been waiting on a delivery that
      // the old endpoint never finished; the new endpoint can carry them now.
      drainPushQueue(device.deviceId)
      return { ok: true, value: { registered: true, kind: 'unifiedpush' } }
    }
    if (endpoint === 'push-unregister') {
      registry.setPush(device.deviceId, undefined)
      pushRegistrations.delete(device.deviceId)
      clearPushQueue(device.deviceId)
      reconcileFeed()
      return { ok: true, value: { registered: false } }
    }
    const wanted = params?.state !== null && typeof params?.state === 'object' && !Array.isArray(params.state) ? params.state : undefined
    const before = rt.state.revision
    const browserAgentsAllowed = allowBrowserAgents()
    let answer = await serve(endpoint, params?.payload ?? null, signal, {
      deviceId: device.deviceId,
      ...(binary !== undefined ? { binary } : {}),
      supportsBinary,
      ...(browser ? { browser: true, allowBrowserAgents: browserAgentsAllowed } : {}),
    })
    // Re-evaluate browser agent access AFTER awaiting `serve(...)`: if access was revoked
    // mid-flight during a `usage` RPC, re-query with `allowBrowserAgents: false` so `usageView`
    // filters out agent sessions at the source (including 52-week `includeMeta` summaries even
    // when the queried rows window has zero agent rows); if re-query fails, force fail-closed
    // metadata recomputation in `sanitizeUsageForBrowser`.
    const browserAgentsStillAllowed = browser ? allowBrowserAgents() : false
    let forceUsageMetaRecompute = false
    if (browser && browserAgentsAllowed && !browserAgentsStillAllowed && endpoint === 'usage' && answer?.ok === true && isPlainObject(answer.value)) {
      const requery = await serve(endpoint, params?.payload ?? null, signal, {
        deviceId: device.deviceId,
        ...(binary !== undefined ? { binary } : {}),
        supportsBinary,
        browser: true,
        allowBrowserAgents: false,
      })
      if (requery?.ok === true && isPlainObject(requery.value)) {
        answer = requery
      } else {
        forceUsageMetaRecompute = true
      }
    }
    const result = STATE_VIEW_ENDPOINTS.has(endpoint) && answer?.ok === true && isPlainObject(answer.value)
      ? { ...answer, value: remoteState(answer.value, remoteStateOpts(browser)) }
      : endpoint === 'folders' && answer?.ok === true
        ? { ...answer, value: remoteFolders(answer.value) }
        : browser && endpoint === 'hello' && answer?.ok === true && isPlainObject(answer.value)
          ? { ...answer, value: sanitizeHelloForBrowser(answer.value) }
          : browser && !browserAgentsStillAllowed && endpoint === 'usage' && answer?.ok === true && isPlainObject(answer.value)
            ? { ...answer, value: sanitizeUsageForBrowser(answer.value, { forceRecomputeMeta: forceUsageMetaRecompute, agentsExcluded: !forceUsageMetaRecompute }) }
            : browser && endpoint === 'notices' && answer?.ok === true && isPlainObject(answer.value) && Array.isArray(answer.value.notices)
              ? {
                  ...answer,
                  value: {
                    ...answer.value,
                    notices: answer.value.notices.filter(entry => browserFeedPayload('notice', entry) !== undefined),
                  },
                }
              : answer
    const rawBytes = supportsBinary && result?.ok === true && result.value?.[RAW_BYTES] instanceof Uint8Array
      ? result.value[RAW_BYTES]
      : undefined
    const wrap = (payload) => (rawBytes !== undefined ? withBinary(payload, rawBytes) : payload)
    if (wanted === undefined || result?.ok !== true || rt.state.revision === before) return wrap(result)
    const state = await serve('state', wanted, signal, { deviceId: device.deviceId }).then(answer => (answer?.ok === true ? answer.value : undefined), () => undefined)
    return wrap(state === undefined ? result : { ...result, state: remoteState(state, remoteStateOpts(browser)) })
  }

  const clearDirectRetry = () => {
    if (directRetryTimer !== null) {
      clearTimeout(directRetryTimer)
      directRetryTimer = null
    }
  }
  const scheduleDirectRetry = (myGen) => {
    clearDirectRetry()
    const wait = directRetryDelayMs
    directRetryDelayMs = Math.min(directRetryDelayMs * 2, 30_000)
    directRetryTimer = setTimeout(() => {
      directRetryTimer = null
      if (myGen !== runGen || !data?.on) return
      activeKey = null
      reconcile()
    }, wait)
    directRetryTimer.unref?.()
  }
  const authInfoCache = new Map()
  const MAX_RELAY_DIAG_DEDUP_KEYS = 16
  const RELAY_DIAG_SKIP_AUTH_CODES = new Set([
    'ACCOUNT_AUTH_REQUIRED',
    'ACCOUNT_AUTH_INVALID',
    'ACCOUNT_AUTH_EXPIRED',
    'DEVICE_REVOKED',
  ])
  const relayDiagRecent = new Map()
  let relayDiagStableTimer = null
  let relayWasOnline = false
  let relayHadErrorSinceOnline = false
  const clearRelayDiagStableTimer = () => {
    if (relayDiagStableTimer !== null) {
      clearTimeout(relayDiagStableTimer)
      relayDiagStableTimer = null
    }
  }
  const resetRelayDiagDedup = () => {
    clearRelayDiagStableTimer()
    relayDiagRecent.clear()
  }
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const redactTruncatedCustomPrefix = (text, candidates) => {
    if (!text.includes('…') || candidates.length === 0) return text
    return text.replace(/([A-Za-z0-9_.:/\[\]%-]{4,})…/g, (match, token) => {
      const lower = token.toLowerCase()
      for (const candidate of candidates) {
        if (candidate.startsWith(lower)) return '[custom-relay]…'
      }
      return match
    })
  }
  const redactCustomRelayHost = (text, rawUrl) => {
    if (typeof text !== 'string' || text === '' || isOfficialRelayUrl(rawUrl) || isOfficialDshServer(rawUrl)) return text
    try {
      const parsed = new URL(rawUrl)
      const rawHostBare = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      const hostBare = rawHostBare.replace(/\.+$/, '')
      if (hostBare === '') return text
      const isLoopback = hostBare === 'localhost' || hostBare === '127.0.0.1' || hostBare === '::1'
      const isIpv6 = hostBare.includes(':')
      const isMultiLabel = isIpv6 || hostBare.includes('.')

      const hostForms = new Set([parsed.hostname])
      if (rawHostBare !== parsed.hostname.toLowerCase()) hostForms.add(rawHostBare)
      if (hostBare !== parsed.hostname.toLowerCase()) hostForms.add(hostBare)
      const orderedHosts = [...hostForms].filter(Boolean).sort((a, b) => b.length - a.length)
      const hostAlt = orderedHosts.map(escapeRegExp).join('|')

      const encodedHostForms = new Set(orderedHosts)
      for (const hostForm of orderedHosts) {
        try {
          const encoded = encodeURIComponent(hostForm)
          if (encoded !== hostForm) encodedHostForms.add(encoded)
        } catch {}
      }
      const orderedEncodedHosts = [...encodedHostForms].filter(Boolean).sort((a, b) => b.length - a.length)
      const encodedHostAlt = orderedEncodedHosts.map(escapeRegExp).join('|')

      const rawPath = parsed.pathname.replace(/\/+$/, '')
      const defaultLinkPath = LINK_PATH.replace(/\/+$/, '')
      const customPaths = new Set()
      const addCustomPath = (candidate) => {
        const clean = typeof candidate === 'string' ? candidate.replace(/\/+$/, '') : ''
        if (clean === '' || clean === '/' || clean === defaultLinkPath || clean === '/v1' || clean === '/api') return
        customPaths.add(clean)
        try {
          const decoded = decodeURIComponent(clean)
          if (decoded !== clean && decoded !== '' && decoded !== '/' && decoded !== defaultLinkPath && decoded !== '/v1' && decoded !== '/api') {
            customPaths.add(decoded)
          }
        } catch {}
      }
      if (rawPath !== '' && rawPath !== defaultLinkPath) {
        addCustomPath(rawPath)
        if (rawPath.endsWith(defaultLinkPath)) {
          addCustomPath(rawPath.slice(0, -defaultLinkPath.length))
        }
      }
      const orderedPaths = [...customPaths].sort((a, b) => b.length - a.length)
      const encodedPaths = new Set()
      for (const pathCandidate of orderedPaths) {
        try {
          const encoded = encodeURIComponent(pathCandidate)
          if (encoded !== pathCandidate) encodedPaths.add(encoded)
        } catch {}
      }
      const orderedEncodedPaths = [...encodedPaths].sort((a, b) => b.length - a.length)
      const encodedDefaultLinkPath = encodeURIComponent(defaultLinkPath)

      const urlPathPart = '(?:\\/(?:[^\\s?#"\'`<>()[\\]{}.,;!?]|[.,;!?](?=[^\\s?#"\'`<>()[\\]{}]))*)'
      const urlEndBoundary = '(?=$|[\\s?#"\'`<>()[\\]{},;!?]|\\.(?=$|[\\s"\'`<>()[\\]{}]))'
      const encodedUrlPathChar = '(?:%(?!(?:3[BbCcEeFf]|2[023679Cc]|0[9AaDd]|5[Dd]|7[Dd]))[0-9A-Fa-f]{2}|[^\\s?#&"\'`<>()[\\]{}%.,;!?]|[.,;!?](?=[^\\s?#&"\'`<>()[\\]{}]))'
      const encodedUrlPathPart = `(?:(?:%2F|\\/)${encodedUrlPathChar}*)`
      const encodedUrlEndBoundary = '(?=$|[\\s?#&"\'`<>()[\\]{},;!?]|%(?:3[BbCcEeFf]|2[023679Cc]|0[9AaDd]|5[Dd]|7[Dd])|\\.(?=$|[\\s"\'`<>()[\\]{}]))'
      const pathEndBoundary = '(?=$|[/&\\s?#"\'`<>),;:}\\]]|\\.(?=$|[\\s"\'`<>),;:}\\]]))'
      const encodedPathEndBoundary = '(?=$|[/&\\s?#"\'`<>),;:}\\]]|%(?:2[023679CF]|3[ABCEF]|0[9AD]|5D|7D)|\\.(?=$|[\\s"\'`<>),;:}\\]]))'
      const encodedStandaloneLeft = '(?:(?<=^|[\\s"\'`([{:;,=\\]&?])|(?<=%[0-9A-Fa-f]{2}))'

      let out = text

      if (isLoopback) {
        if (orderedPaths.length === 0) return out
        // Loopback exempts the local host itself, but private custom path prefixes
        // (e.g. `ws://127.0.0.1:8787/private-org/v1/link`) must still be redacted.
        for (const pathCandidate of orderedPaths) {
          const hostPathRe = new RegExp(`((?:${hostAlt})(?::\\d{1,5})?)${escapeRegExp(pathCandidate)}${pathEndBoundary}`, 'gi')
          out = out.replace(hostPathRe, '$1/[custom-relay]')
        }
        for (const encodedPath of orderedEncodedPaths) {
          const encHostPathRe = new RegExp(`((?:${encodedHostAlt})(?:(?::|%3A)\\d{1,5})?)${escapeRegExp(encodedPath)}${encodedPathEndBoundary}`, 'gi')
          out = out.replace(encHostPathRe, '$1%2F[custom-relay]')
        }
        for (const pathCandidate of orderedPaths) {
          const pathRe = new RegExp(`(?<=^|[\\s"'\`([{:;,=\\]])${escapeRegExp(pathCandidate)}${pathEndBoundary}`, 'gi')
          out = out.replace(pathRe, '[custom-relay]')
        }
        for (const encodedPath of orderedEncodedPaths) {
          const encPathRe = new RegExp(`${encodedStandaloneLeft}${escapeRegExp(encodedPath)}${encodedPathEndBoundary}`, 'gi')
          out = out.replace(encPathRe, '[custom-relay]')
        }
        out = redactTruncatedCustomPrefix(out, [
          ...orderedPaths.map(p => p.toLowerCase()),
          ...orderedEncodedPaths.map(p => p.toLowerCase()),
        ])
        return out
      }

      // 1. Full custom relay URLs (`scheme://[userinfo@]host[:port][/path...]` and percent-encoded forms).
      const urlRe = new RegExp(
        `\\b(?:wss?|https?):\\/\\/(?:[^\\s/?#"\`<>']+@)?(?:${hostAlt})(?::\\d{1,5})?(?:${urlPathPart}|${urlEndBoundary})`,
        'gi',
      )
      out = out.replace(urlRe, '[custom-relay]')
      const encodedUrlLeft = '(?:(?<![A-Za-z0-9_])|(?<=%[0-9A-Fa-f]{2}))'
      const encodedUrlRe = new RegExp(
        `${encodedUrlLeft}(?:wss?|https?)%3A%2F%2F(?:(?:%(?!2[0237F]|3[CcEeFf]|0[9AD])[0-9A-Fa-f]{2}|[^\\s/?#&"\`<>'%@])*(?:@|%40))?(?:${encodedHostAlt})(?:(?::|%3A)\\d{1,5})?(?:${encodedUrlPathPart}|${encodedUrlEndBoundary})`,
        'gi',
      )
      out = out.replace(encodedUrlRe, '[custom-relay]')

      // 2. Explicit `host:port` (including unbracketed IPv6 `fd00::5:8443`, percent-encoded ports) and `host/path` forms.
      const hostLeft = isIpv6
        ? '(?:(?<![0-9A-Fa-f:])|(?<=%[0-9A-Fa-f]{2}))'
        : '(?:(?<![A-Za-z0-9_.-])|(?<=%[0-9A-Fa-f]{2}))'
      const bracketedHostLeft = '(?:(?<![A-Za-z0-9_.:-])|(?<=%[0-9A-Fa-f]{2}))'
      const hostPortTargets = new Set()
      if (parsed.port) {
        hostPortTargets.add(parsed.host)
        if (rawHostBare !== parsed.hostname.toLowerCase()) hostPortTargets.add(`${rawHostBare}:${parsed.port}`)
        if (hostBare !== parsed.hostname.toLowerCase()) hostPortTargets.add(`${hostBare}:${parsed.port}`)
      }
      for (const target of [...hostPortTargets].sort((a, b) => b.length - a.length)) {
        const left = target.startsWith('[') ? bracketedHostLeft : hostLeft
        const targetRe = new RegExp(`${left}${escapeRegExp(target)}${urlPathPart}?(?![0-9A-Za-z_])`, 'gi')
        out = out.replace(targetRe, '[custom-relay]')
      }
      const anyPortRe = new RegExp(`${hostLeft}(?:${encodedHostAlt})(?::|%3A)\\d{1,5}(?:${urlPathPart}|${encodedUrlPathPart})?(?![0-9A-Za-z_])`, 'gi')
      out = out.replace(anyPortRe, '[custom-relay]')

      const hostPathCandidates = orderedPaths.length > 0 ? [...orderedPaths, defaultLinkPath] : [defaultLinkPath]
      for (const pathCandidate of hostPathCandidates) {
        const hostPathRe = new RegExp(`${hostLeft}(?:${hostAlt})${escapeRegExp(pathCandidate)}${pathEndBoundary}`, 'gi')
        out = out.replace(hostPathRe, '[custom-relay]')
      }
      const encodedHostPathCandidates = orderedEncodedPaths.length > 0
        ? [...orderedEncodedPaths, encodedDefaultLinkPath]
        : [encodedDefaultLinkPath]
      for (const encodedPath of encodedHostPathCandidates) {
        const encHostPathRe = new RegExp(`${hostLeft}(?:${encodedHostAlt})${escapeRegExp(encodedPath)}${encodedPathEndBoundary}`, 'gi')
        out = out.replace(encHostPathRe, '[custom-relay]')
      }

      // 3. Standalone non-default custom path and prefix (literal and percent-encoded, e.g. `/private-org`, `%2Fprivate-org`).
      for (const pathCandidate of orderedPaths) {
        const pathRe = new RegExp(`(?<=^|[\\s"'\`([{:;,=\\]])${escapeRegExp(pathCandidate)}${pathEndBoundary}`, 'gi')
        out = out.replace(pathRe, '[custom-relay]')
      }
      for (const encodedPath of orderedEncodedPaths) {
        const encPathRe = new RegExp(`${encodedStandaloneLeft}${escapeRegExp(encodedPath)}${encodedPathEndBoundary}`, 'gi')
        out = out.replace(encPathRe, '[custom-relay]')
      }

      // 4. Bare hostname: boundary-aware anywhere for multi-label FQDNs/IPs;
      // for single-label hostnames (e.g. `server`), require an explicit DNS/network/host
      // marker so ordinary English prose like "The Server did not answer" stays intact.
      if (isMultiLabel) {
        const bareRight = isIpv6 ? '(?![0-9A-Fa-f:])' : '(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])'
        for (const hostForm of orderedEncodedHosts) {
          const left = hostForm.startsWith('[') ? bracketedHostLeft : hostLeft
          const right = hostForm.endsWith(']') || hostForm.toLowerCase().endsWith('%5d') ? '(?![0-9A-Za-z_:])' : bareRight
          out = out.replace(new RegExp(`${left}${escapeRegExp(hostForm)}${right}`, 'gi'), '[custom-relay]')
        }
      } else {
        const contextualRe = new RegExp(
          `(?<=\\b(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_NODATA|EAI_FAIL|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|host|hostname|servername|address)(?:[:=][ \\t]*|[ \\t]+|%20|%3A|%3D))(?:${hostAlt})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
          'gi',
        )
        out = out.replace(contextualRe, '[custom-relay]')
      }

      // 5. Defense-in-depth for externally truncated strings ending in `…`.
      const fullCleanUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
      const prefixCandidates = [
        ...orderedPaths.map(p => p.toLowerCase()),
        ...orderedEncodedPaths.map(p => p.toLowerCase()),
        ...(isMultiLabel ? orderedEncodedHosts.map(h => h.toLowerCase()) : []),
        ...(isMultiLabel ? [...hostPortTargets].map(h => h.toLowerCase()) : []),
        fullCleanUrl.toLowerCase(),
        encodeURIComponent(fullCleanUrl).toLowerCase(),
      ]
      out = redactTruncatedCustomPrefix(out, prefixCandidates)
      if (!isMultiLabel && hostPortTargets.size > 0 && out.includes('…')) {
        const singleLabelHostPorts = [
          ...[...hostPortTargets].map(h => h.toLowerCase()),
          ...[...hostPortTargets].map(h => encodeURIComponent(h).toLowerCase()),
        ]
        out = out.replace(/([A-Za-z0-9_.-]+(?::|%3[Aa])[0-9]{0,5})…/g, (match, token) => {
          const lower = token.toLowerCase()
          for (const candidate of singleLabelHostPorts) {
            if (candidate.startsWith(lower)) return '[custom-relay]…'
          }
          return match
        })
      }

      return out
    } catch {
      const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
      if (trimmed === '') return text
      const sanitizedRaw = trimmed.replace(/\b([a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/?#"'`<>]+@/gi, '$1[hidden]@')
      let out = text
      for (const candidate of new Set([trimmed, sanitizedRaw])) {
        if (candidate.length < 4) continue
        out = out.replace(new RegExp(escapeRegExp(candidate), 'gi'), '[custom-relay]')
      }
      return out
    }
  }
  const relayTargetLabel = (rawUrl, fallbackUrl) => {
    const candidate = rawUrl || fallbackUrl || ''
    if (isOfficialRelayUrl(candidate) || isOfficialDshServer(candidate)) return fallbackUrl || officialServerUrl()
    try {
      const parsed = new URL(candidate)
      const hostBare = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      if (hostBare === 'localhost' || hostBare === '127.0.0.1' || hostBare === '::1') {
        const rawPath = parsed.pathname.replace(/\/+$/, '')
        const defaultLinkPath = LINK_PATH.replace(/\/+$/, '')
        if (rawPath === '' || rawPath === '/' || rawPath === defaultLinkPath) {
          return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
        }
        return `${parsed.protocol}//${parsed.host}/[custom-relay]`
      }
      return `custom relay (${parsed.protocol.replace(/:$/, '')})`
    } catch {
      return 'custom relay'
    }
  }
  const recordRelayDiagnostic = (diagnostic, targetServer) => {
    if (!diagnostic || typeof diagnostic !== 'object') return
    if (typeof diagnostic.code === 'string' && RELAY_DIAG_SKIP_AUTH_CODES.has(diagnostic.code)) return
    const now = Date.now()
    const key = JSON.stringify([
      diagnostic.kind ?? '',
      diagnostic.code ?? '',
      diagnostic.detail ?? '',
      diagnostic.closeCode ?? '',
      diagnostic.closeReason ?? '',
      diagnostic.wasClean ?? null,
      diagnostic.accepted ? 1 : 0,
      diagnostic.message ?? '',
    ])
    const prev = relayDiagRecent.get(key)
    if (prev !== undefined && now - prev.at < relayDiagCooldownMs) {
      prev.suppressed += 1
      return
    }
    const repeatSuffix = prev !== undefined && prev.suppressed > 0
      ? ` (repeated ${prev.suppressed + 1} times)`
      : ''
    relayDiagRecent.delete(key)
    relayDiagRecent.set(key, { at: now, suppressed: 0 })
    while (relayDiagRecent.size > MAX_RELAY_DIAG_DEDUP_KEYS) {
      const oldest = relayDiagRecent.keys().next().value
      if (oldest === undefined) break
      relayDiagRecent.delete(oldest)
    }

    const stage = diagnostic.accepted ? 'connected' : 'handshake'
    const target = relayTargetLabel(targetServer, diagnostic.url)
    const message = redactCustomRelayHost(diagnostic.message, targetServer)
    const detail = diagnostic.detail !== undefined
      ? redactCustomRelayHost(diagnostic.detail, targetServer)
      : undefined
    const detailSuffix = detail && !message.toLowerCase().includes(detail.toLowerCase())
      ? ` (${detail})`
      : ''
    const meta = [target]
    if (diagnostic.closeCode !== undefined) meta.push(`code=${diagnostic.closeCode}`)
    if (diagnostic.wasClean !== undefined) meta.push(`clean=${diagnostic.wasClean}`)
    const action = diagnostic.kind === 'close' ? 'closed' : 'failed'
    const text = `relay ${stage} ${action} (${meta.join(', ')}): ${message}${detailSuffix}${repeatSuffix}`
    const rawCode = diagnostic.code
      ?? (diagnostic.closeCode !== undefined ? `WS_CLOSE_${diagnostic.closeCode}` : 'RELAY_CONNECT_FAILED')
    const code = redactCustomRelayHost(rawCode, targetServer)
    const closeReason = diagnostic.closeReason !== undefined
      ? redactCustomRelayHost(diagnostic.closeReason, targetServer)
      : undefined
    rt.noteFailure?.({
      level: 'warn',
      source: 'host',
      where: 'phone-relay',
      code,
      text,
      stage,
      ...(detail !== undefined && detail !== '' ? { detail } : {}),
      ...(diagnostic.closeCode !== undefined ? { closeCode: diagnostic.closeCode } : {}),
      ...(closeReason !== undefined ? { closeReason } : {}),
      ...(diagnostic.wasClean !== undefined ? { wasClean: diagnostic.wasClean } : {}),
    })
  }
  const stop = ({ resetRetry = true } = {}) => {
    runGen += 1
    clearDirectRetry()
    relayWasOnline = false
    relayHadErrorSinceOnline = false
    resetRelayDiagDedup()
    if (resetRetry) directRetryDelayMs = 5_000
    const running = link
    const runningServe = serveBridge
    const runningSsh = sshBridge
    link = null
    serveBridge = null
    sshBridge = null
    activeKey = null
    transportStatus = null
    transportError = undefined
    readyCount = 0
    pushAbort.abort()
    pushAbort = new AbortController()
    pushQueues.clear()
    feedUntap?.()
    feedUntap = null
    clearStreamBuffers()
    // Chain teardown after any in-flight start/stop transition so a superseded
    // `TailscaleServeBridge.start()` or `DirectHostLink.listen()` finishes and rolls
    // back before the next generation starts or `ctx.dispose()` resolves.
    const next = stopTail.then(() => Promise.all([
      runningSsh?.stop(),
      runningServe?.stop(),
      running?.stop(),
    ])).then(() => undefined, () => undefined)
    stopTail = next
    rt.bumpLive?.('phone')
    return next
  }

  const commonHandlers = (myGen) => ({
    identity: identity(),
    name: hostname(),
    admits: (deviceId, key) => registry.admits(deviceId, key),
    authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
    handle: (method, params, request) => method === 'bot'
      ? callBot(params, request.signal, request.deviceId, { binary: request.binary, supportsBinary: request.supportsBinary === true })
      : Promise.reject(Object.assign(new Error(`Unknown method ${method}`), { code: 'METHOD_NOT_FOUND' })),
    // Feed events ride the link while a phone is connected, and also when an
    // offline phone has an E2E push subscription registered.
    onReadyCount: count => {
      if (myGen !== runGen) return
      const joined = count > readyCount
      readyCount = count
      if (count <= 0) clearStreamBuffers()
      reconcileFeed(joined)
      rt.notifyLive?.('phone')
    },
    onStatus: (status) => {
      if (myGen !== runGen) return
      if (status === 'online') {
        relayWasOnline = true
        relayHadErrorSinceOnline = false
        clearRelayDiagStableTimer()
        if (relayDiagStableOnlineMs <= 0) {
          resetRelayDiagDedup()
        } else {
          relayDiagStableTimer = setTimeout(() => {
            relayDiagStableTimer = null
            if (myGen !== runGen) return
            resetRelayDiagDedup()
          }, relayDiagStableOnlineMs)
          relayDiagStableTimer.unref?.()
        }
      } else if (status === 'offline') {
        clearRelayDiagStableTimer()
        if (relayWasOnline && !relayHadErrorSinceOnline) resetRelayDiagDedup()
        relayWasOnline = false
      }
      rt.notifyLive?.('phone')
    },
  })

  const getDshCredManager = (targetServer) => {
    const cached = dshCredManagers.get(targetServer)
    if (cached !== undefined) return cached
    const api = new DshApiClient(targetServer, { fetch: fetchFn ?? fetch })
    const manager = new DshCredentialManager({
      api,
      load: () => readDshTokens(),
      save: (next, previous) => writeDshTokens(next, { expected: previous }),
      clear: (revoked) => deleteDshTokens(revoked),
    })
    dshCredManagers.set(targetServer, manager)
    return manager
  }

  const startOfficialDshLink = (targetServer, myGen) => {
    const credManager = getDshCredManager(targetServer)
    const hostId = dshIdentity()
    let credSessionEpoch = dshSessionEpoch
    link = new DshHostLink({
      ...commonHandlers(myGen),
      identity: hostId,
      serverUrl: targetServer,
      clientVersion: PKG_VERSION,
      ...(fetchFn ? { fetch: fetchFn } : {}),
      ...(createSocketFn ? { createSocket: createSocketFn } : {}),
      ...(relayRetryMs ? { retryMs: relayRetryMs } : {}),
      getCredentials: async (opts) => {
        const epochBefore = dshSessionEpoch
        const creds = await credManager.getValidCredentials(opts)
        dshSecretLoaded = true
        if (!creds) {
          dshSignedInCache = false
          return null
        }
        const epochAfter = dshSessionEpoch
        if (epochAfter === epochBefore) {
          credSessionEpoch = epochBefore
        } else {
          // A concurrent sign-in/sign-out occurred during async refresh; bind credSessionEpoch
          // to the active session only if the returned credentials match what is currently stored.
          const latestEpoch = dshSessionEpoch
          const current = readDshTokensSync()
          if (current !== null && current.deviceId === creds.deviceId && current.accessToken === creds.accessToken && dshSessionEpoch === latestEpoch) {
            credSessionEpoch = latestEpoch
          } else {
            dshSignedInCache = current !== null
            return null
          }
        }
        dshSignedInCache = true
        return { deviceId: creds.deviceId, accessToken: creds.accessToken }
      },
      onError: (diagnostic) => {
        if (myGen !== runGen) return
        clearRelayDiagStableTimer()
        relayHadErrorSinceOnline = true
        recordRelayDiagnostic(diagnostic, targetServer)
        rt.notifyLive?.('phone')
      },
      onAuthError: (code, message) => {
        if (myGen !== runGen || credSessionEpoch !== dshSessionEpoch) return
        if (code === 'DEVICE_REVOKED' || code === 'ACCOUNT_AUTH_INVALID') {
          dshSignedInCache = false
          dshAuthError = message
          void deleteDshTokens({ deviceId: hostId.deviceId }, { expectedSessionEpoch: credSessionEpoch }).catch(() => {})
        }
        rt.notifyLive?.('phone')
      },
    })
    link.start()
    reconcileFeed()
  }

  const startRelayLink = (targetServer, myGen) => {
    if (!targetServer) {
      transportStatus = 'offline'
      transportError = 'Enter a custom Relay Server URL'
      rt.notifyLive?.('phone')
      return
    }
    const allowCloudToken = canSendCloudTokenToRelay(targetServer)
    link = new HostLink({
      ...commonHandlers(myGen),
      url: targetServer,
      accessToken: data.accessToken,
      ...(fetchFn ? { fetch: fetchFn } : {}),
      ...(createSocketFn ? { createSocket: createSocketFn } : {}),
      ...(relayRetryMs ? { retryMs: relayRetryMs } : {}),
      ...(allowCloudToken ? {
        getAccountToken: async (opts) => {
          const view = rt.cloudAuthView?.()
          if (!view?.signedIn || !view.issuer) return undefined
          const expectedIssuer = await resolveRelayCloudIssuer(targetServer, {
            fetchFn: fetchFn ?? fetch,
            bypassCache: opts?.forceRefresh === true,
            cache: authInfoCache,
            sessionIssuer: view.issuer,
          })
          if (!expectedIssuer || expectedIssuer !== view.issuer) return undefined
          return rt.cloudAuthToken?.({ ...opts, issuer: expectedIssuer })
        },
      } : {}),
      ...(!isOfficialRelayUrl(targetServer) ? {
        redactDiagnosticText: (text) => redactCustomRelayHost(text, targetServer),
      } : {}),
      onError: (diagnostic) => {
        if (myGen !== runGen) return
        clearRelayDiagStableTimer()
        relayHadErrorSinceOnline = true
        recordRelayDiagnostic(diagnostic, targetServer)
        rt.notifyLive?.('phone')
      },
      onAuthError: () => {
        if (myGen !== runGen) return
        authInfoCache.clear()
        rt.notifyLive?.('phone')
      },
    })
    link.start()
    reconcileFeed()
  }

  const startTailscaleLink = (myGen) => {
    const ts = tailscaleConfig()
    transportStatus = 'connecting'
    transportError = undefined
    rt.bumpLive?.('phone')
    const job = stopTail.then(async () => {
      let direct = null
      let bridge = null
      try {
        if (myGen !== runGen) return
        const probed = await runProbe()
        if (myGen !== runGen) return
        const info = probed.tailscale
        if (!info?.running) {
          transportStatus = 'offline'
          transportError = info?.error ?? 'Tailscale is not running on this computer'
          scheduleDirectRetry(myGen)
          rt.notifyLive?.('phone')
          return
        }
        if (ts.useServe) {
          if (!info.cliPath) {
            transportStatus = 'offline'
            transportError = 'Tailscale CLI not found; switch off Tailscale HTTPS to bind the Tailscale IP directly'
            rt.notifyLive?.('phone')
            return
          }
          if (!info.dnsName) {
            transportStatus = 'offline'
            transportError = 'Tailscale MagicDNS is not enabled on this Tailnet'
            rt.notifyLive?.('phone')
            return
          }
          if (info.httpsEnabled === false) {
            transportStatus = 'offline'
            transportError = 'Tailscale HTTPS Certificates are not enabled on this Tailnet; enable HTTPS Certificates in Tailscale Admin DNS, then click Refresh, or turn off Tailscale HTTPS'
            rt.notifyLive?.('phone')
            return
          }
        } else if (!info.ip) {
          transportStatus = 'offline'
          transportError = 'No Tailscale IPv4 address detected on this computer'
          rt.notifyLive?.('phone')
          return
        }

        const bindHost = ts.useServe ? '127.0.0.1' : info.ip
        direct = new DirectHostLink({
          ...commonHandlers(myGen),
          host: bindHost,
          port: ts.localPort,
        })
        link = direct
        direct.start()
        reconcileFeed()
        await direct.waitOnline(10_000)
        if (myGen !== runGen) {
          await direct.stop()
          return
        }

        if (ts.useServe) {
          // phone.json remembers which loopback proxies this computer's bridge owned
          // per serve port. After an unclean exit the persisted `--bg` route stays
          // in tailscaled; the targets recorded here let the next run recognize that
          // stale route as its own (instead of blocking on it as a foreign app) and
          // replace it — an ephemeral `localPort: 0` changes every run, so without
          // this record the phone link could never recover on its own.
          const readOwnedByPort = () => {
            const raw = data.tailscaleServeOwned
            const map = {}
            if (raw === null || typeof raw !== 'object') return map
            const addEntry = (portKey, targets) => {
              const p = Number(portKey)
              if (!Number.isInteger(p) || p < 1 || p > 65535 || !Array.isArray(targets)) return
              const clean = [...new Set(targets.map(t => (typeof t === 'string' ? t.trim() : '')).filter(isOwnLoopbackTarget))]
              if (clean.length > 0) map[String(p)] = clean
            }
            if (raw.byPort !== null && typeof raw.byPort === 'object') {
              for (const [portKey, targets] of Object.entries(raw.byPort)) addEntry(portKey, targets)
            } else {
              // Legacy single-port shape `{ servePort, targets }`.
              addEntry(raw.servePort, raw.targets)
            }
            return map
          }
          const portKey = String(ts.servePort)
          const previousTargets = readOwnedByPort()[portKey] ?? []
          // The record is crash recovery data, never a reason to fail the phone
          // link: a failing write (or a read-only home) just loses the recovery.
          const persistServeOwnedForPort = (targets) => {
            try {
              const nextMap = readOwnedByPort()
              const clean = Array.isArray(targets)
                ? [...new Set(targets.map(t => (typeof t === 'string' ? t.trim() : '')).filter(isOwnLoopbackTarget))]
                : []
              if (clean.length === 0) {
                if (!(portKey in nextMap) && data.tailscaleServeOwned === undefined) return
                delete nextMap[portKey]
                if (Object.keys(nextMap).length === 0) {
                  delete data.tailscaleServeOwned
                } else {
                  data.tailscaleServeOwned = { byPort: nextMap }
                }
                write()
              } else {
                nextMap[portKey] = clean
                data.tailscaleServeOwned = { byPort: nextMap }
                write()
              }
            } catch { /* best-effort: losing the record only costs crash recovery */ }
          }
          bridge = new TailscaleServeBridge({
            cliPath: info.cliPath,
            servePort: ts.servePort,
            localPort: direct.listeningPort ?? ts.localPort,
            ...(execFileFn ? { execFileFn } : {}),
            previousTargets,
            onBeforeWrite: (target) => {
              // Record BOTH the still-valid previous targets and the new one before
              // the write is sent: no matter when a crash hits — before, during, or
              // right after the write — some recorded target always matches what
              // tailscaled actually holds.
              persistServeOwnedForPort([...previousTargets, target])
            },
            onWriteSucceeded: (target) => {
              // Write confirmed: tailscaled now points at exactly this target, so
              // the older entries are gone from this port and no longer need recording.
              persistServeOwnedForPort([target])
            },
            onRouteRemoved: () => {
              persistServeOwnedForPort([])
            },
          })
          await bridge.start()
          if (myGen !== runGen) {
            await bridge.stop()
            await direct.stop()
            return
          }
          serveBridge = bridge
        }
        directRetryDelayMs = 5_000
        transportStatus = 'online'
        transportError = undefined
        rt.notifyLive?.('phone')
      } catch (error) {
        await bridge?.stop().catch(() => {})
        await direct?.stop().catch(() => {})
        if (myGen !== runGen) return
        if (link === direct) link = null
        if (serveBridge === bridge) serveBridge = null
        transportStatus = 'offline'
        transportError = error?.message ?? String(error)
        scheduleDirectRetry(myGen)
        rt.notifyLive?.('phone')
      }
    })
    stopTail = job.then(() => undefined, () => undefined)
  }

  const startSshLink = (myGen) => {
    const ssh = sshConfig()
    if (ssh.managed && !ssh.target) {
      transportStatus = 'offline'
      transportError = 'Enter an SSH target (e.g. user@server) for the reverse tunnel'
      rt.notifyLive?.('phone')
      return
    }
    transportStatus = 'connecting'
    transportError = undefined
    rt.bumpLive?.('phone')

    const job = stopTail.then(async () => {
      let direct = null
      let bridge = null
      try {
        if (myGen !== runGen) return
        direct = new DirectHostLink({
          ...commonHandlers(myGen),
          host: '127.0.0.1',
          port: ssh.localPort,
        })
        link = direct
        direct.start()
        reconcileFeed()
        await direct.waitOnline(10_000)
        if (myGen !== runGen) {
          await direct.stop()
          return
        }

        if (!ssh.managed) {
          directRetryDelayMs = 5_000
          transportStatus = 'online'
          transportError = undefined
          rt.notifyLive?.('phone')
          return
        }

        bridge = new SshTunnelBridge({
          target: ssh.target,
          sshPort: ssh.sshPort,
          identityFile: ssh.identityFile,
          remoteBind: ssh.remoteBind,
          remotePort: ssh.remotePort,
          localPort: direct.listeningPort ?? ssh.localPort,
          ...(spawnFn ? { spawnFn } : {}),
          ...(sshReadyGraceMs !== undefined ? { readyGraceMs: sshReadyGraceMs } : {}),
          onStatus: (status) => {
            if (myGen !== runGen) return
            if (status === 'online') directRetryDelayMs = 5_000
            transportStatus = status
            transportError = bridge.error
            rt.notifyLive?.('phone')
          },
        })
        sshBridge = bridge
        bridge.start()
        rt.notifyLive?.('phone')
      } catch (error) {
        await bridge?.stop().catch(() => {})
        await direct?.stop().catch(() => {})
        if (myGen !== runGen) return
        if (link === direct) link = null
        if (sshBridge === bridge) sshBridge = null
        transportStatus = 'offline'
        transportError = error?.message ?? String(error)
        scheduleDirectRetry(myGen)
        rt.notifyLive?.('phone')
      }
    })
    stopTail = job.then(() => undefined, () => undefined)
  }

  const reconcile = () => {
    read()
    hydrateDshAuth()
    const mode = effectiveMode()
    const needsWebSocket = mode === 'official' || mode === 'custom-relay'
    const nextBlocked = !data.on ? undefined
      : rt.readOnly() !== undefined ? 'Another dsh has this Bot team open, so phones connect to that one'
        : needsWebSocket && typeof WebSocket !== 'function' ? 'This dsh runs on a Node without WebSocket'
          : undefined
    if (nextBlocked !== blocked) {
      blocked = nextBlocked
      rt.bumpLive?.('phone')
    }
    const want = data.on === true && serve !== null && blocked === undefined
    const nextKey = configKey()
    if ((link !== null || activeKey !== null) && (!want || activeKey !== nextKey)) {
      void stop()
      rt.bumpLive?.('phone')
    }
    if (!want || activeKey === nextKey) return
    activeKey = nextKey
    const myGen = ++runGen
    if (mode === 'official') {
      startOfficialDshLink(officialServerUrl(), myGen)
    } else if (mode === 'custom-relay') {
      startRelayLink(serverUrl(), myGen)
    } else if (mode === 'tailscale') {
      startTailscaleLink(myGen)
    } else if (mode === 'ssh') {
      startSshLink(myGen)
    }
  }

  rt.phoneOnCloudAuthChanged = () => {
    authInfoCache.clear()
    if (link === null) return
    // Tear down and immediately reconnect whether signing in, switching accounts,
    // or signing out so optional-mode sessions upgrade/downgrade and mid-handshake
    // attempts never stall behind backoff.
    link.reconnectNow()
  }

  const combinedStatus = () => {
    if (!data.on || blocked !== undefined) return 'off'
    const mode = effectiveMode()
    if (mode === 'official' || mode === 'custom-relay') {
      return transportStatus ?? link?.status ?? 'off'
    }
    if (transportStatus !== null) return transportStatus
    return link?.status ?? 'off'
  }

  rt.sweepPhonePairing = () => {
    reconcile()
    if (pairing !== null && !registry.pairingOpen()) {
      pairing = null
      rt.bumpLive?.('phone')
    }
  }

  rt.phoneView = () => {
    reconcile()
    if (pairing !== null && !registry.pairingOpen()) pairing = null
    const mode = effectiveMode()
    const ts = tailscaleConfig()
    const ssh = sshConfig()
    const connected = new Set(link?.connectedDevices() ?? [])
    const authError = link?.authError
    const authRequired = authError === 'ACCOUNT_AUTH_REQUIRED' || authError === 'ACCOUNT_AUTH_INVALID' || authError === 'DEVICE_REVOKED'
    const officialUrl = officialServerUrl()
    const dshMetaMatches = data.dsh && typeof data.dsh === 'object' && data.dsh.serverUrl === officialUrl
    const dshAuth = {
      server: officialUrl,
      signedIn: Boolean(dshMetaMatches && data.dsh.account && (dshSecretLoaded ? dshSignedInCache : true)),
      account: dshMetaMatches && typeof data.dsh.account === 'string' ? data.dsh.account : null,
      pending: dshPending && dshPending.serverUrl === officialUrl
        ? { scanUrl: dshPending.scanUrl, expiresAt: dshPending.expiresAt, startedAt: dshPending.startedAt }
        : null,
      ...(dshAuthError ? { error: dshAuthError } : {}),
    }
    const reason = blocked ?? transportError ?? link?.error
    const linkErrorVisible = blocked === undefined && transportError === undefined
    const rawDiag = linkErrorVisible ? link?.diagnostic : undefined
    const diagnostic = rawDiag ? {
      kind: rawDiag.kind,
      accepted: rawDiag.accepted,
      at: rawDiag.at,
      ...(rawDiag.code !== undefined ? { code: rawDiag.code } : {}),
      ...(rawDiag.detail !== undefined ? { detail: rawDiag.detail } : {}),
      ...(rawDiag.closeCode !== undefined ? { closeCode: rawDiag.closeCode } : {}),
      ...(rawDiag.closeReason !== undefined ? { closeReason: rawDiag.closeReason } : {}),
      ...(rawDiag.wasClean !== undefined ? { wasClean: rawDiag.wasClean } : {}),
    } : undefined
    const effectivePort = link?.listeningPort ?? ssh.localPort
    return {
      mode,
      server: serverUrl(),
      customServer: data.server || '',
      on: data.on === true,
      status: combinedStatus(),
      webSupported: mode === 'custom-relay',
      dshAuth,
      ...(link?.listeningHost !== undefined && link?.listeningPort !== undefined
        ? { listening: { host: link.listeningHost, port: link.listeningPort } }
        : {}),
      tailscale: ts,
      ssh: {
        ...ssh,
        commands: buildSshCommands({
          localPort: effectivePort,
          remoteBind: ssh.remoteBind,
          remotePort: ssh.remotePort,
          target: ssh.target,
          sshPort: ssh.sshPort,
          identityFile: ssh.identityFile,
          hostLabel: hostname(),
        }),
      },
      ...(probeSnapshot !== null ? { probe: probeSnapshot } : {}),
      ...(authRequired ? { authRequired: true } : {}),
      ...(authError ? { authError } : {}),
      ...(linkErrorVisible && link?.errorCode ? { errorCode: link.errorCode } : {}),
      ...(reason === undefined ? {} : { error: reason }),
      ...(diagnostic === undefined ? {} : { diagnostic }),
      phones: [
        ...registry.list().map(({ deviceId, name, pairedAt, kind, push }) => ({
          id: deviceId,
          name,
          pairedAt,
          kind,
          connected: connected.has(deviceId),
          ...(push !== undefined ? { push: { kind: push.kind } } : {}),
        })),
        // A device whose revocation persistence failed is revoked for real —
        // out of the registry, disconnected, unable to reconnect — but the
        // disk file may still re-pair it on restart, so it must stay visible
        // (disconnected) and retryable until the revocation is durably on
        // disk. Devices that re-paired in the meantime are listed live above.
        ...[...unpersistedRevocations.entries()]
          .filter(([deviceId]) => !registry.list().some(entry => entry.deviceId === deviceId))
          .map(([deviceId, snapshot]) => ({
            id: deviceId,
            name: snapshot?.name ?? '',
            pairedAt: snapshot?.pairedAt ?? 0,
            kind: snapshot?.kind ?? 'phone',
            connected: false,
            revoking: true,
          })),
      ],
      pairing,
    }
  }

  rt.phoneEndpoint = async (endpoint, body = {}) => {
    read()
    switch (endpoint) {
      case 'phone-set': {
        const beforeUrl = serverUrl()
        const beforeMode = effectiveMode()
        if (body.mode !== undefined) {
          const nextMode = String(body.mode)
          if (!PHONE_MODES.has(nextMode)) throw invalid('Unknown phone connection mode')
          data.mode = nextMode
        }
        if (body.server !== undefined) {
          const rawServer = String(body.server ?? '').trim()
          const wantsOfficialServer = body.mode !== 'custom-relay'
            && (rawServer === '' || rawServer === LEGACY_OFFICIAL_RELAY || isOfficialDshServer(rawServer))
          if (wantsOfficialServer) {
            data.server = ''
            if (body.mode === undefined) data.mode = 'official'
          } else {
            let normalized
            try { normalized = normalizeWsServerUrl(body.server) } catch (error) { throw invalid(error.message) }
            data.server = normalized
            // Preserve legacy callers that pass only `{ server }` without `mode`.
            if (body.mode === undefined) {
              data.mode = normalized === '' || normalized === LEGACY_OFFICIAL_RELAY ? 'official' : 'custom-relay'
            }
          }
        }
        if (body.tailscale !== undefined && body.tailscale !== null && typeof body.tailscale === 'object') {
          const prev = tailscaleConfig()
          const patch = body.tailscale
          let publicUrl = prev.publicUrl
          if (patch.publicUrl !== undefined) {
            try { publicUrl = normalizeWsServerUrl(patch.publicUrl) } catch (error) { throw invalid(error.message) }
          }
          let servePort = prev.servePort
          let localPort = prev.localPort
          try {
            if (patch.servePort !== undefined) servePort = normalizePort(patch.servePort, DEFAULT_TAILSCALE_SERVE_PORT, { min: 1, max: 65535 })
            if (patch.localPort !== undefined) localPort = normalizePort(patch.localPort, DEFAULT_DIRECT_PORT, { min: 1024, max: 65535, allowZero: true })
          } catch (error) { throw invalid(error.message) }
          data.tailscale = {
            useServe: patch.useServe !== undefined ? patch.useServe === true : prev.useServe,
            servePort,
            localPort,
            publicUrl,
          }
        }
        if (body.ssh !== undefined && body.ssh !== null && typeof body.ssh === 'object') {
          const prev = sshConfig()
          const patch = body.ssh
          let target = prev.target
          let identityFile = prev.identityFile
          let publicUrl = prev.publicUrl
          let sshPort = prev.sshPort
          let remotePort = prev.remotePort
          let localPort = prev.localPort
          try {
            if (patch.target !== undefined) target = validateSshTarget(patch.target)
            if (patch.identityFile !== undefined) identityFile = validateIdentityFile(patch.identityFile)
            if (patch.publicUrl !== undefined) publicUrl = normalizeWsServerUrl(patch.publicUrl)
            if (patch.sshPort !== undefined) sshPort = normalizePort(patch.sshPort, DEFAULT_SSH_PORT, { min: 1, max: 65535 })
            if (patch.remotePort !== undefined) remotePort = normalizePort(patch.remotePort, DEFAULT_SSH_REMOTE_PORT, { min: 1024, max: 65535 })
            if (patch.localPort !== undefined) localPort = normalizePort(patch.localPort, DEFAULT_DIRECT_PORT, { min: 1024, max: 65535, allowZero: true })
          } catch (error) { throw invalid(error.message) }
          data.ssh = {
            managed: patch.managed !== undefined ? patch.managed === true : prev.managed,
            target,
            sshPort,
            identityFile,
            remoteBind: patch.remoteBind !== undefined ? (patch.remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1') : prev.remoteBind,
            remotePort,
            localPort,
            publicUrl,
          }
        }
        if (body.on !== undefined) data.on = body.on === true
        if (beforeUrl !== serverUrl() || beforeMode !== effectiveMode()) {
          pairing = null
          registry?.closePairing()
        }
        identity()
        write()
        break
      }
      case 'phone-probe': {
        await runProbe()
        // If Tailscale or SSH direct mode is offline, clear failed state so reconcile retries immediately.
        const mode = effectiveMode()
        if ((mode === 'tailscale' || mode === 'ssh') && data.on && combinedStatus() === 'offline') {
          void stop()
        }
        rt.bumpLive?.('phone')
        break
      }
      case 'phone-test': {
        const isOfficialProbe = body.mode === 'official' || (body.server === undefined && effectiveMode() === 'official')
        if (isOfficialProbe) {
          const target = body.server !== undefined ? String(body.server).trim() : officialServerUrl()
          try {
            const api = new DshApiClient(target, { fetch: fetchFn ?? fetch })
            const res = await api.probeProviders()
            if (!res.hasDsBot) {
              return {
                ok: false,
                url: api.baseUrl,
                latencyMs: res.latencyMs,
                status: 200,
                error: 'This relay server does not have DS Bot sign-in enabled.',
              }
            }
            return { ok: true, url: api.baseUrl, latencyMs: res.latencyMs, authMode: 'required', status: 200 }
          } catch (error) {
            return { ok: false, url: target, error: error instanceof Error ? error.message : String(error) }
          }
        }
        const target = body.server !== undefined ? String(body.server) : (data.server || '')
        return await testRelayServer(target, { fetchFn: fetchFn ?? fetch })
      }
      case 'phone-auth-start': {
        await startDshAuth()
        break
      }
      case 'phone-auth-cancel': {
        dshAuthEpoch += 1
        closeDshPending()
        dshAuthError = null
        rt.bumpLive?.('phone')
        break
      }
      case 'phone-auth-signout': {
        await signOutDshAuth()
        break
      }
      case 'phone-pair': {
        reconcile()
        if (link === null || combinedStatus() !== 'online') {
          throw invalid(blocked ?? transportError ?? link?.error ?? 'Turn on phone access first')
        }
        const targetServer = serverUrl()
        if (!targetServer) {
          const mode = effectiveMode()
          if (mode === 'ssh' && sshConfig().managed && sshConfig().remoteBind === '127.0.0.1') {
            throw invalid('Enter a wss:// Public address (e.g. behind Nginx or Caddy) before pairing')
          }
          throw invalid('No remote address is ready yet')
        }
        const { code, browserCode, expiresAt } = registry.openPairing()
        const mode = effectiveMode()
        const hostId = mode === 'official' ? dshIdentity() : identity()
        const offer = {
          ...(mode === 'official' ? { protocol: 'dsh-remote' } : {}),
          server: targetServer,
          hostDeviceId: hostId.deviceId,
          hostKey: hostId.publicKey,
          name: hostname(),
        }
        const webSupported = mode === 'custom-relay'
        pairing = {
          uri: pairingUri({ ...offer, code }),
          ...(webSupported ? { browserUri: pairingUri({ ...offer, code: browserCode, device: 'browser' }) } : {}),
          expiresAt,
        }
        rt.bumpLive?.('phone')
        break
      }
      case 'phone-pair-cancel':
        registry.closePairing()
        pairing = null
        rt.bumpLive?.('phone')
        break
      case 'phone-remove': {
        const id = String(body.id ?? '')
        // `revoke` throws only out of the write() inside its change callback, and
        // that callback runs only after the device already left the in-memory
        // registry — so a throw here always means the pairing is revoked in memory
        // even though phone.json may still carry it. Whatever happens to the disk
        // write, the device must never keep its live access: the tunnel and queues
        // drop first, then the error surfaces so the failure is not silent.
        let diskError
        let removed = false
        // Captured BEFORE the revoke: the registry entry is gone by the time a
        // write failure surfaces, and the snapshot is what keeps the revoked
        // device visible in the list while its persistence is owed.
        const snapshotBeforeRevoke = registry.list().find(entry => entry.deviceId === id) ?? null
        // `revokingWrite` arms the strict durability barrier for the write the
        // revocation itself triggers (and for its retries): the revoke callback
        // runs write() synchronously inside revoke(), and the flag is scoped to
        // exactly these synchronous calls so no other write turns strict.
        revokingWrite = true
        try {
          removed = registry.revoke(id) === true
        } catch (error) {
          diskError = error
          removed = true
          // The memory revocation must not become unreachable: without this
          // record a retry would report "not paired" and never write again,
          // while the pre-failure phone.json on disk would re-pair the device
          // on the next start. The id stays owed until any write publishes
          // the memory state that no longer carries it. The snapshot keeps
          // the device visible in the list so the retry stays reachable from
          // the UI exactly like a first removal.
          unpersistedRevocations.set(id, unpersistedRevocations.get(id) ?? snapshotBeforeRevoke)
        } finally {
          revokingWrite = false
          rt.bumpLive?.('phone')
        }
        if (!removed && unpersistedRevocations.has(id)) {
          // Retry of a revocation whose first write failed: the device is
          // already out of memory and disconnects stay revoked, only the disk
          // persistence is owed. A successful DURABLE write settles the debt
          // (and any successful durable write of an unrelated change does too,
          // since every write serializes the same memory state).
          revokingWrite = true
          try {
            write()
            removed = true
          } catch (error) {
            diskError = error
            removed = true
          } finally {
            revokingWrite = false
          }
        }
        if (!removed) throw invalid('This phone is not paired')
        // Revocation is a security operation: a failing fsync, rename or directory
        // flush must never skip disconnecting the revoked device's active sessions.
        pushRegistrations.delete(id)
        clearPushQueue(id)
        link?.disconnect(id)
        reconcileFeed()
        if (diskError !== undefined) throw diskError
        break
      }
      default:
        throw invalid(`Unknown endpoint ${endpoint}`)
    }
    return rt.phoneView()
  }

  // channel.js hands over its endpoint handler once it has one.
  rt.phoneServe = (handle) => {
    serve = handle
    rt.ctx.effect(() => {
      void rt.load().then(reconcile, () => {})
      return () => {
        dshAuthEpoch += 1
        closeDshPending()
        return stop()
      }
    }, 'ds-bot: phone link')
  }
}
