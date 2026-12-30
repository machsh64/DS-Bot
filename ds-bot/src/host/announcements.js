// Official remote announcements poller and persistence for DS Bot Host.
// Completely separate from telemetry: read-only, stateless GET against public JSON
// feeds (default dsbot.app with GitHub raw mirror fallback), proxy-aware and DNS-pinned,
// with strict opt-out toggle and DS_BOT_ANNOUNCEMENTS_DISABLED kill switch.
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { checkServerIdentity, connect as tlsConnect } from 'node:tls'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  DEFAULT_ANNOUNCEMENT_URLS,
  MAX_ANNOUNCEMENTS_BYTES,
  MAX_DISMISSED_IDS,
  detectAnnouncementChannel,
  filterEligibleAnnouncements,
  mergeDismissedIds,
  parseAnnouncementSourceUrls,
  parseAnnouncementsDocument,
} from '../shared/announcements.js'
import { readBoundedText } from '../shared/http-bounded-text.js'
import { isPublicIpAddress } from '../../link.js'
import { replaceFile } from './files.js'
import { isDesktopAppHost } from './phone.js'
import { resolveCurrentVersion } from './release-notes.js'

export const STORE_FILE = 'announcements.json'
export const STARTUP_DELAY_MS = 12_000
export const POLL_INTERVAL_MS = 30 * 60_000
export const FETCH_TIMEOUT_MS = 10_000
export const MIN_MANUAL_REFRESH_GAP_MS = 5_000
const MAX_REDIRECTS = 3
const USER_AGENT = 'DS-Bot-Announcements/1'

const isTruthyEnv = (value) => {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return clean === '1' || clean === 'true'
}

export function envDisabledReason(env = process.env) {
  if (typeof env?.DS_BOT_ANNOUNCEMENTS_DISABLED === 'string' && env.DS_BOT_ANNOUNCEMENTS_DISABLED !== '') {
    return 'DS_BOT_ANNOUNCEMENTS_DISABLED'
  }
  return null
}

export function automatedEnvReason(env = process.env) {
  if (isTruthyEnv(env?.CI)) return 'CI'
  if (isTruthyEnv(env?.GITHUB_ACTIONS)) return 'GITHUB_ACTIONS'
  if (typeof env?.NODE_TEST_CONTEXT === 'string' && env.NODE_TEST_CONTEXT !== '') return 'NODE_TEST_CONTEXT'
  if (typeof env?.VITEST === 'string' && env.VITEST !== '') return 'VITEST'
  if (typeof env?.JEST_WORKER_ID === 'string' && env.JEST_WORKER_ID !== '') return 'JEST_WORKER_ID'
  if (typeof env?.PLAYWRIGHT_TEST === 'string' && env.PLAYWRIGHT_TEST !== '') return 'PLAYWRIGHT_TEST'
  return null
}

function isPrivateIpAddress(address) {
  return !isPublicIpAddress(String(address ?? ''))
}

function envLookup(env, key) {
  if (!env || typeof env !== 'object') return undefined
  return env[key] ?? env[key.toLowerCase()]
}

function shouldBypassProxy(hostname, port, noProxyRaw) {
  const raw = String(noProxyRaw ?? '').trim()
  if (!raw) return false
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const targetPort = String(port || '443')
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase()
    if (!token) continue
    if (token === '*') return true
    let patternHost = token
    let patternPort = ''
    if (token.startsWith('[')) {
      const end = token.indexOf(']')
      if (end !== -1) {
        patternHost = token.slice(1, end)
        if (token[end + 1] === ':') patternPort = token.slice(end + 2)
      }
    } else {
      const colon = token.lastIndexOf(':')
      if (colon > 0 && token.indexOf(':') === colon) {
        patternHost = token.slice(0, colon)
        patternPort = token.slice(colon + 1)
      }
    }
    if (patternPort && patternPort !== targetPort) continue
    const clean = patternHost.replace(/^\.+/, '').replace(/\.$/, '')
    if (!clean) continue
    if (host === clean || host.endsWith(`.${clean}`)) return true
  }
  return false
}

function resolveProxyForUrl(urlText, env = process.env) {
  if (!env || typeof env !== 'object') return null
  const parsed = new URL(urlText)
  if (shouldBypassProxy(parsed.hostname, parsed.port || (parsed.protocol === 'https:' ? '443' : '80'), envLookup(env, 'NO_PROXY'))) {
    return null
  }
  const candidates = parsed.protocol === 'https:'
    ? ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']
    : ['HTTP_PROXY', 'ALL_PROXY']
  for (const key of candidates) {
    const raw = String(envLookup(env, key) ?? '').trim()
    if (!raw) continue
    try {
      const proxyUrl = new URL(raw)
      if ((proxyUrl.protocol === 'http:' || proxyUrl.protocol === 'https:') && proxyUrl.hostname) {
        return proxyUrl
      }
    } catch { /* ignore malformed proxy string */ }
  }
  return null
}

function validateFeedUrl(rawUrl, { allowHttp = false } = {}) {
  const text = String(rawUrl ?? '').trim()
  if (!text) throw new Error('Announcement URL is empty.')
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('Announcement URL is invalid.')
  }
  const allowedProtocols = allowHttp ? ['https:', 'http:'] : ['https:']
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error('Announcement URLs must use HTTPS.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Announcement URLs must not include embedded credentials.')
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!allowHttp) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      throw new Error('Announcement URLs cannot target local hosts.')
    }
    if (isIP(host) && isPrivateIpAddress(host)) {
      throw new Error('Announcement URLs cannot target private IP addresses.')
    }
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
      throw new Error('Announcement URLs cannot use raw numeric host addresses.')
    }
  }
  return parsed.toString()
}

function safeDecodeUriComponent(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function collectHttpsResponse(res, maxBytes, finish) {
  const status = res.statusCode ?? 0
  const etag = typeof res.headers.etag === 'string' ? res.headers.etag : null
  if (status === 304) {
    res.resume()
    finish(null, { status: 304, etag, location: null, text: '' })
    return
  }
  if (status >= 300 && status < 400) {
    const location = typeof res.headers.location === 'string' ? res.headers.location : null
    res.resume()
    finish(null, { status, etag: null, location, text: '' })
    return
  }
  if (status < 200 || status >= 300) {
    res.resume()
    finish(new Error(`Announcements feed responded with HTTP ${status}.`))
    return
  }
  const lengthHeader = Number(res.headers['content-length'])
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    res.destroy()
    finish(new Error(`Announcements feed exceeds ${maxBytes} bytes.`))
    return
  }
  const chunks = []
  let total = 0
  res.on('data', (chunk) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += bytes.byteLength
    if (total > maxBytes) {
      res.destroy()
      finish(new Error(`Announcements feed exceeds ${maxBytes} bytes.`))
      return
    }
    chunks.push(bytes)
  })
  res.on('end', () => {
    finish(null, { status, etag, location: null, text: Buffer.concat(chunks, total).toString('utf8') })
  })
  res.on('error', err => finish(err))
}

export function proxyConnectOptions(proxyUrl, targetAuthority, proxyAuth = null) {
  const proxyBareHost = proxyUrl.hostname.replace(/^\[|\]$/g, '')
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
  const proxyTlsOpts = proxyUrl.protocol === 'https:'
    ? (isIP(proxyBareHost)
      ? { servername: '', checkServerIdentity: (_host, cert) => checkServerIdentity(proxyBareHost, cert) }
      : { servername: proxyBareHost })
    : {}
  return {
    hostname: proxyBareHost,
    port: proxyPort,
    method: 'CONNECT',
    path: targetAuthority,
    agent: false,
    ...proxyTlsOpts,
    headers: {
      Host: targetAuthority,
      ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
    },
  }
}

async function httpsGetViaProxy(urlText, proxyUrl, { etag, signal, maxBytes = MAX_ANNOUNCEMENTS_BYTES } = {}) {
  const parsed = new URL(urlText)
  const targetPort = Number(parsed.port) || 443
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '')
  const targetAuthority = `${parsed.hostname}:${targetPort}`
  // In explicit proxy mode, let the proxy resolve upstream domain names so Fake-IP
  // proxies (198.18.0.0/15, e.g. Clash/Surge/Mihomo) work and local DNS is not leaked.
  // Literal private IPs and localhost/.local hosts are already rejected by validateFeedUrl.
  const servername = isIP(bareHost) ? undefined : bareHost
  const proxyAuth = (proxyUrl.username || proxyUrl.password)
    ? `Basic ${Buffer.from(`${safeDecodeUriComponent(proxyUrl.username)}:${safeDecodeUriComponent(proxyUrl.password)}`).toString('base64')}`
    : null
  const connectImpl = proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    let settled = false
    let activeTunnel = null
    let activeTls = null
    let activeReq = null
    let connectReq = null
    const cleanup = () => {
      try { activeReq?.destroy() } catch {}
      try { activeTls?.destroy() } catch {}
      try { activeTunnel?.destroy() } catch {}
      try { connectReq?.destroy() } catch {}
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

    connectReq = connectImpl({
      ...proxyConnectOptions(proxyUrl, targetAuthority, proxyAuth),
      signal,
    })

    connectReq.once('response', (proxyRes) => {
      proxyRes.resume()
      finish(new Error(`Proxy refused CONNECT tunnel (HTTP ${proxyRes.statusCode ?? 0}).`))
    })

    connectReq.once('connect', (proxyRes, tunnelSocket, head) => {
      if (settled || signal?.aborted) {
        try { tunnelSocket.destroy() } catch {}
        finish(signal?.reason ?? new Error('Aborted'))
        return
      }
      activeTunnel = tunnelSocket
      tunnelSocket.on('error', err => finish(err))
      if (proxyRes.statusCode !== 200) {
        finish(new Error(`Proxy refused CONNECT tunnel (HTTP ${proxyRes.statusCode ?? 0}).`))
        return
      }
      if (head && head.length > 0) tunnelSocket.unshift(head)
      const tlsSocket = tlsConnect({
        socket: tunnelSocket,
        ...(servername
          ? { servername }
          : { host: bareHost, checkServerIdentity: (_host, cert) => checkServerIdentity(bareHost, cert) }),
      })
      activeTls = tlsSocket
      tlsSocket.on('error', err => finish(err))
      activeReq = httpsRequest({
        protocol: 'https:',
        hostname: bareHost,
        port: targetPort,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        createConnection: () => tlsSocket,
        headers: {
          Host: parsed.host,
          Accept: 'application/json',
          Connection: 'close',
          'User-Agent': USER_AGENT,
          ...(etag ? { 'If-None-Match': etag } : {}),
        },
        signal,
      }, res => collectHttpsResponse(res, maxBytes, finish))
      activeReq.on('error', err => finish(err))
      activeReq.end()
    })

    connectReq.on('error', err => finish(err))
    connectReq.end()
  })
}

function httpsGetPinned(urlText, { dnsLookup = lookup, etag, signal, maxBytes = MAX_ANNOUNCEMENTS_BYTES } = {}) {
  const parsed = new URL(urlText)
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '')
  const servername = isIP(bareHost) ? undefined : bareHost
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value)
    }

    const pinnedLookup = (hostname, options, cb) => {
      const bare = String(hostname ?? '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
      const ipVer = isIP(bare)
      if (ipVer) {
        if (isPrivateIpAddress(bare)) {
          cb(new Error('Announcement URLs cannot target private IP addresses.'))
          return
        }
        if (options?.all) cb(null, [{ address: bare, family: ipVer }])
        else cb(null, bare, ipVer)
        return
      }
      Promise.resolve(dnsLookup(bare, { all: true })).then((records) => {
        if (!Array.isArray(records) || records.length === 0) {
          cb(new Error(`Could not resolve announcements host "${bare}".`))
          return
        }
        for (const rec of records) {
          if (isPrivateIpAddress(rec.address)) {
            cb(new Error(`Announcements host "${bare}" resolved to a private IP address.`))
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

    const req = httpsRequest({
      protocol: parsed.protocol,
      hostname: bareHost,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      ...(servername
        ? { servername }
        : { checkServerIdentity: (_host, cert) => checkServerIdentity(bareHost, cert) }),
      lookup: pinnedLookup,
      agent: false,
      headers: {
        Host: parsed.host,
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...(etag ? { 'If-None-Match': etag } : {}),
      },
      signal,
    }, res => collectHttpsResponse(res, maxBytes, finish))

    req.on('error', err => finish(err))
    req.end()
  })
}

async function fetchFeedUrl(rawUrl, { fetchImpl = globalThis.fetch, dnsLookup = lookup, etag = null, signal, allowHttp = false, env = process.env, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let currentUrl = validateFeedUrl(rawUrl, { allowHttp })
  const initialOrigin = new URL(currentUrl).origin
  for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const sendEtag = etag && new URL(currentUrl).origin === initialOrigin ? etag : null

    if (!allowHttp && fetchImpl === globalThis.fetch) {
      const proxyUrl = resolveProxyForUrl(currentUrl, env)
      const res = proxyUrl
        ? await httpsGetViaProxy(currentUrl, proxyUrl, { dnsLookup, etag: sendEtag, signal: combined, maxBytes: MAX_ANNOUNCEMENTS_BYTES })
        : await httpsGetPinned(currentUrl, { dnsLookup, etag: sendEtag, signal: combined, maxBytes: MAX_ANNOUNCEMENTS_BYTES })
      if (res.status === 304) {
        return { status: 'not-modified', etag: res.etag ?? sendEtag, sourceUrl: currentUrl }
      }
      if (res.status >= 300 && res.status < 400) {
        if (!res.location || hops === MAX_REDIRECTS) throw new Error('Too many redirects while fetching announcements.')
        currentUrl = validateFeedUrl(new URL(res.location, currentUrl).toString(), { allowHttp })
        continue
      }
      const doc = parseAnnouncementsDocument(JSON.parse(res.text))
      return { status: 'ok', etag: res.etag, sourceUrl: currentUrl, items: doc.announcements }
    }

    const response = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...(sendEtag ? { 'If-None-Match': sendEtag } : {}),
      },
      signal: combined,
    })
    if (response.status === 304) {
      await response.body?.cancel?.().catch(() => {})
      return { status: 'not-modified', etag: response.headers?.get?.('etag') ?? sendEtag, sourceUrl: currentUrl }
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {})
      const location = response.headers?.get?.('location')
      if (!location || hops === MAX_REDIRECTS) throw new Error('Too many redirects while fetching announcements.')
      currentUrl = validateFeedUrl(new URL(location, currentUrl).toString(), { allowHttp })
      continue
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`Announcements feed responded with HTTP ${response.status}.`)
    }
    const text = await readBoundedText(response, MAX_ANNOUNCEMENTS_BYTES, {
      overflowError: () => new Error(`Announcements feed exceeds ${MAX_ANNOUNCEMENTS_BYTES} bytes.`),
    })
    const doc = parseAnnouncementsDocument(JSON.parse(text))
    return {
      status: 'ok',
      etag: response.headers?.get?.('etag') ?? null,
      sourceUrl: currentUrl,
      items: doc.announcements,
    }
  }
  throw new Error('Could not fetch announcements.')
}

function defaultState() {
  return {
    version: 1,
    enabled: true,
    dismissedIds: [],
    cached: {
      fetchedAt: null,
      sourceUrl: null,
      etag: null,
      items: [],
    },
  }
}

function readPersistedState(filePath) {
  try {
    if (!existsSync(filePath)) return defaultState()
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultState()
    const enabled = raw.enabled !== false
    const dismissedIds = mergeDismissedIds([], raw.dismissedIds, MAX_DISMISSED_IDS)
    let items = []
    if (Array.isArray(raw.cached?.items)) {
      try {
        items = parseAnnouncementsDocument({ schemaVersion: 1, announcements: raw.cached.items }).announcements
      } catch {
        items = []
      }
    }
    const fetchedAt = Number.isFinite(raw.cached?.fetchedAt) ? raw.cached.fetchedAt : null
    const sourceUrl = typeof raw.cached?.sourceUrl === 'string' && raw.cached.sourceUrl ? raw.cached.sourceUrl : null
    const etag = typeof raw.cached?.etag === 'string' && raw.cached.etag ? raw.cached.etag : null
    return {
      version: 1,
      enabled,
      dismissedIds,
      cached: { fetchedAt, sourceUrl, etag, items },
    }
  } catch {
    return defaultState()
  }
}

export function install(rt) {
  const { ctx, config = {}, home } = rt
  const env = config.announcementsEnv ?? process.env
  const nowFn = typeof config.announcementsNow === 'function' ? config.announcementsNow : () => Date.now()
  const fetchImpl = typeof config.announcementsFetch === 'function' ? config.announcementsFetch : globalThis.fetch
  const dnsLookup = typeof config.announcementsDnsLookup === 'function' ? config.announcementsDnsLookup : lookup
  const allowHttp = config.announcementsAllowHttp === true
  const startupDelayMs = Number.isFinite(config.announcementsStartupDelayMs) ? config.announcementsStartupDelayMs : STARTUP_DELAY_MS
  const pollIntervalMs = Number.isFinite(config.announcementsPollIntervalMs) ? config.announcementsPollIntervalMs : POLL_INTERVAL_MS
  const timeoutMs = Number.isFinite(config.announcementsTimeoutMs) ? config.announcementsTimeoutMs : FETCH_TIMEOUT_MS
  const filePath = join(home, STORE_FILE)

  const configOff = config.announcements === false
  const envReason = () => envDisabledReason(env)
  const autoReason = () => automatedEnvReason(env)
  const hasExplicitFeed = config.announcementsUrl !== undefined
    || (typeof env?.DS_BOT_ANNOUNCEMENTS_URL === 'string' && env.DS_BOT_ANNOUNCEMENTS_URL.trim() !== '')
    || typeof config.announcementsFetch === 'function'

  const sourceUrls = () => {
    const override = config.announcementsUrl ?? env?.DS_BOT_ANNOUNCEMENTS_URL
    return parseAnnouncementSourceUrls(override, { defaults: DEFAULT_ANNOUNCEMENT_URLS, allowHttp })
  }

  let data = readPersistedState(filePath)
  let saving = Promise.resolve()
  let inFlight = null
  let inFlightController = null
  let stopped = false
  let startTimer = null
  let periodicTimer = null
  let lastManualCheckAt = 0

  const isDisabledByEnv = () => configOff || envReason() !== null
  const isEffectivelyEnabled = () => !isDisabledByEnv() && data.enabled === true

  const persist = () => {
    const snapshot = JSON.stringify({
      version: 1,
      enabled: data.enabled,
      dismissedIds: data.dismissedIds,
      cached: data.cached,
    }, null, 2)
    const run = async () => {
      if (rt.readOnly?.() !== undefined) return
      mkdirSync(dirname(filePath), { recursive: true })
      const tempPath = `${filePath}.${randomUUID()}.tmp`
      try {
        await writeFile(tempPath, snapshot, 'utf8')
        await replaceFile(tempPath, filePath)
      } catch (error) {
        await unlink(tempPath).catch(() => {})
        rt.warn?.('ds-bot: could not save announcements state: %s', error?.message ?? error)
      }
    }
    saving = saving.then(run, run)
    return saving
  }

  const currentPlatform = () => (isDesktopAppHost(rt, env) ? 'desktop' : 'plugin')
  const currentVersion = () => (typeof rt.currentReleaseVersion === 'function'
    ? rt.currentReleaseVersion()
    : resolveCurrentVersion(env, config?.appVersion))

  const filterContext = () => {
    const version = currentVersion()
    return {
      platform: currentPlatform(),
      version,
      channel: detectAnnouncementChannel(version),
      now: nowFn(),
      dismissedIds: data.dismissedIds,
    }
  }

  const activeItems = () => (isEffectivelyEnabled()
    ? filterEligibleAnnouncements(data.cached.items, { ...filterContext(), includeDismissed: true })
    : [])
  const pendingItems = () => (isEffectivelyEnabled()
    ? filterEligibleAnnouncements(data.cached.items, { ...filterContext(), includeDismissed: false })
    : [])

  const view = () => {
    const disabledReason = configOff ? 'config' : envReason()
    const enabled = isEffectivelyEnabled()
    return {
      enabled: data.enabled === true,
      effectiveEnabled: enabled,
      disabledByEnv: disabledReason,
      checkedAt: data.cached.fetchedAt,
      pending: pendingItems(),
      active: activeItems(),
    }
  }

  const status = () => ({
    ...view(),
    sourceUrls: sourceUrls(),
    sourceUrl: data.cached.sourceUrl,
    dismissedIds: [...data.dismissedIds],
  })

  const publishLive = () => {
    rt.bumpLive?.('announcements')
    rt.publishLocalFeed?.('live', {})
  }

  const cancelInFlight = () => {
    if (inFlightController) {
      try { inFlightController.abort() } catch {}
      inFlightController = null
    }
    inFlight = null
  }

  const stopTimers = () => {
    if (startTimer !== null) { clearTimeout(startTimer); startTimer = null }
    if (periodicTimer !== null) { clearInterval(periodicTimer); periodicTimer = null }
  }

  const startPeriodicTimer = () => {
    if (stopped || !isEffectivelyEnabled()) return
    if (autoReason() !== null && !hasExplicitFeed) return
    if (periodicTimer === null && pollIntervalMs > 0) {
      periodicTimer = setInterval(() => {
        void refresh({ force: false })
      }, pollIntervalMs)
      periodicTimer.unref?.()
    }
  }

  const startTimers = () => {
    if (stopped || !isEffectivelyEnabled()) return
    // In CI / test suites without an explicit feed override, never talk to the public internet.
    if (autoReason() !== null && !hasExplicitFeed) return
    if (startTimer === null && startupDelayMs >= 0) {
      startTimer = setTimeout(() => {
        startTimer = null
        void refresh({ force: false })
      }, startupDelayMs)
      startTimer.unref?.()
    }
    startPeriodicTimer()
  }

  const refresh = async ({ force = false } = {}) => {
    if (stopped || !isEffectivelyEnabled()) return view()
    if (!force && autoReason() !== null && !hasExplicitFeed) return view()
    if (inFlight !== null && inFlightController && !inFlightController.signal.aborted) return inFlight
    const now = nowFn()
    if (force && lastManualCheckAt > 0 && now - lastManualCheckAt < MIN_MANUAL_REFRESH_GAP_MS) {
      return view()
    }
    if (force) lastManualCheckAt = now

    const urls = sourceUrls()
    if (urls.length === 0) return view()

    const controller = new AbortController()
    inFlightController = controller

    const run = async () => {
      try {
        for (const url of urls) {
          if (stopped || controller.signal.aborted || !isEffectivelyEnabled()) return view()
          const cachedEtag = data.cached.sourceUrl === url ? data.cached.etag : null
          try {
            const result = await fetchFeedUrl(url, {
              fetchImpl,
              dnsLookup,
              etag: cachedEtag,
              signal: controller.signal,
              allowHttp,
              env,
              timeoutMs,
            })
            if (stopped || controller.signal.aborted || !isEffectivelyEnabled()) return view()
            const fetchedAt = nowFn()
            const sameOrigin = (() => {
              try {
                return new URL(result.sourceUrl ?? url).origin === new URL(url).origin
              } catch {
                return false
              }
            })()
            if (result.status === 'not-modified') {
              data.cached = {
                ...data.cached,
                fetchedAt,
                etag: sameOrigin ? (result.etag ?? data.cached.etag) : null,
              }
              await persist()
              publishLive()
              return view()
            }
            data.cached = {
              fetchedAt,
              sourceUrl: url,
              etag: sameOrigin ? (result.etag ?? null) : null,
              items: result.items,
            }
            await persist()
            publishLive()
            return view()
          } catch {
            // Try the next mirror on network, HTTP, timeout, or malformed JSON errors.
          }
        }
        return view()
      } finally {
        if (inFlightController === controller) {
          inFlightController = null
          inFlight = null
        }
      }
    }

    const promise = run()
    inFlight = promise
    return promise
  }

  const dismiss = async (ids) => {
    const list = Array.isArray(ids) ? ids : (typeof ids === 'string' ? [ids] : [])
    const next = mergeDismissedIds(data.dismissedIds, list, MAX_DISMISSED_IDS)
    const changed = next.length !== data.dismissedIds.length
      || next.some((id, index) => id !== data.dismissedIds[index])
    if (changed) {
      data.dismissedIds = next
      await persist()
      publishLive()
    }
    return view()
  }

  const setEnabled = async (enabled) => {
    if (typeof enabled !== 'boolean') {
      throw Object.assign(new Error('Expected boolean "enabled".'), { code: 'bot/invalid' })
    }
    if (data.enabled === enabled) return status()
    data.enabled = enabled
    if (!enabled) {
      cancelInFlight()
      stopTimers()
    }
    await persist()
    publishLive()
    if (enabled && !isDisabledByEnv()) {
      startPeriodicTimer()
      void refresh({ force: false })
    }
    return status()
  }

  startTimers()

  ctx.effect?.(() => () => {
    stopped = true
    cancelInFlight()
    stopTimers()
    return saving
  }, 'ds-bot: announcements')

  rt.announcements = {
    view,
    status,
    refresh,
    dismiss,
    setEnabled,
  }
}

export function announcementRoutes(rt) {
  const refuseRemote = message => Object.assign(new Error(message), { code: 'bot/refused' })
  const requireWritable = () => {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
  }
  return {
    'announcement-status': {
      readOnly: true,
      handler: ({ remote }) => {
        if (remote) throw refuseRemote('Official notices are managed on each device')
        return rt.announcements.status()
      },
    },
    'announcement-refresh': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        if (remote) throw refuseRemote('Official notices are managed on each device')
        return await rt.announcements.refresh({ force: body?.force !== false })
      },
    },
    'announcement-dismiss': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        if (remote) throw refuseRemote('Official notices are managed on each device')
        requireWritable()
        const ids = Array.isArray(body?.ids) ? body.ids : (typeof body?.id === 'string' ? [body.id] : [])
        if (ids.length === 0) throw Object.assign(new Error('Expected announcement id or ids'), { code: 'bot/invalid' })
        return await rt.announcements.dismiss(ids)
      },
    },
    'announcement-set': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        if (remote) throw refuseRemote('Official notices are managed on each device')
        requireWritable()
        return await rt.announcements.setEnabled(body?.enabled)
      },
    },
  }
}
