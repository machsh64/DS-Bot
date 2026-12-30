// Shared SSRF IP classification and explicit HTTP(S) proxy environment resolution
// used by outbound host fetchers (Event Probes and Plugin Catalog) so private-range
// policy and proxy precedence cannot drift across modules.
import { isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'

export function normalizeHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  while (host.endsWith('.')) host = host.slice(0, -1)
  return host
}

export function stripIpBrackets(rawIp) {
  let text = String(rawIp ?? '').trim().toLowerCase()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  return text
}

export function isBenchmarkIpv4Parts(a, b) {
  return a === 198 && (b === 18 || b === 19)
}

export function isPrivateIpv4Parts(a, b, c, d, { allowBenchmarkIp = false } = {}) {
  if (![a, b, c, d].every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
  if (a === 168 && b === 63 && c === 129 && d === 16) return true // Azure WireServer metadata
  if (a === 169 && b === 254) return true // link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true // RFC 1918
  if (isBenchmarkIpv4Parts(a, b)) return !allowBenchmarkIp // RFC 2544 benchmarking / TUN fake-IP
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast / reserved
  return false
}

export function expandIpv6Hextets(ip) {
  let text = ip
  const lastColon = text.lastIndexOf(':')
  if (lastColon !== -1 && text.slice(lastColon + 1).includes('.')) {
    const v4 = text.slice(lastColon + 1)
    if (isIP(v4) !== 4) return null
    const octets = v4.split('.').map(Number)
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  for (const part of left) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
  }
  for (const part of right) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
  }
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (groups.length !== 8) return null
  const nums = groups.map(g => Number.parseInt(g, 16))
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null
  return nums
}

export function canonicalizeIp(rawIp) {
  const clean = stripIpBrackets(rawIp).split('%')[0]
  const kind = isIP(clean)
  if (kind === 4) return clean
  if (kind === 6) {
    const h = expandIpv6Hextets(clean)
    return h ? h.map(n => n.toString(16)).join(':') : ''
  }
  return ''
}

export function isBenchmarkIp(rawIp) {
  const raw = stripIpBrackets(rawIp)
  if (raw === '' || raw.includes('%')) return false
  const kind = isIP(raw)
  if (kind === 4) {
    const parts = raw.split('.').map(Number)
    return parts.length === 4 && isBenchmarkIpv4Parts(parts[0], parts[1])
  }
  if (kind === 6) {
    const h = expandIpv6Hextets(raw)
    if (!h) return false
    const allZero5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    if (allZero5 && (h[5] === 0xffff || h[5] === 0)) {
      return isBenchmarkIpv4Parts((h[6] >> 8) & 0xff, h[6] & 0xff)
    }
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return isBenchmarkIpv4Parts((h[6] >> 8) & 0xff, h[6] & 0xff)
    }
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return isBenchmarkIpv4Parts((h[6] >> 8) & 0xff, h[6] & 0xff)
    }
    if (h[0] === 0x2002) {
      return isBenchmarkIpv4Parts((h[1] >> 8) & 0xff, h[1] & 0xff)
    }
  }
  return false
}

function groupsToIpv4Private(hi, lo, options) {
  return isPrivateIpv4Parts((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff, options)
}

export function isLoopbackIp(rawIp) {
  const raw = stripIpBrackets(rawIp)
  if (raw.includes('%')) return false
  const kind = isIP(raw)
  if (kind === 4) return raw.startsWith('127.')
  if (kind === 6) {
    const h = expandIpv6Hextets(raw)
    if (!h) return false
    const allZero5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    if (allZero5 && h[5] === 0 && h[6] === 0 && h[7] === 1) return true
    if (allZero5 && (h[5] === 0xffff || h[5] === 0)) {
      const a = h[6] >> 8
      return a === 127
    }
  }
  return false
}

export function isLoopbackHost(hostname) {
  const host = normalizeHost(hostname)
  return host === 'localhost' || isLoopbackIp(host)
}

export function isPrivateIp(rawIp, { allowBenchmarkIp = false } = {}) {
  const raw = stripIpBrackets(rawIp)
  if (raw === '' || raw.includes('%')) return true
  const kind = isIP(raw)
  if (kind === 4) {
    const parts = raw.split('.').map(Number)
    if (parts.length !== 4) return true
    return isPrivateIpv4Parts(parts[0], parts[1], parts[2], parts[3], { allowBenchmarkIp })
  }
  if (kind === 6) {
    const h = expandIpv6Hextets(raw)
    if (!h) return true
    const allZero5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    // Unspecified (::) and loopback (::1)
    if (allZero5 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true
    // IPv4-mapped (::ffff:0:0/96) or deprecated IPv4-compatible (::a.b.c.d)
    if (allZero5 && (h[5] === 0xffff || h[5] === 0)) {
      return groupsToIpv4Private(h[6], h[7], { allowBenchmarkIp })
    }
    // IPv4-translated (::ffff:0:0:0/96)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return groupsToIpv4Private(h[6], h[7], { allowBenchmarkIp })
    }
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 0x0001) return true
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return groupsToIpv4Private(h[6], h[7], { allowBenchmarkIp })
      }
    }
    // Discard-only (100::/64)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true
    // Teredo (2001::/32), benchmarking (2001:2::/48), documentation (2001:db8::/32)
    if (h[0] === 0x2001 && (h[1] === 0 || h[1] === 0x0db8 || (h[1] === 0x0002 && h[2] === 0))) return true
    // 6to4 (2002::/16) with embedded IPv4
    if (h[0] === 0x2002) return groupsToIpv4Private(h[1], h[2], { allowBenchmarkIp })
    if ((h[0] & 0xfe00) === 0xfc00) return true // ULA fc00::/7
    if ((h[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
    if ((h[0] & 0xffc0) === 0xfec0) return true // deprecated site-local fec0::/10
    if ((h[0] & 0xff00) === 0xff00) return true // multicast ff00::/8
    return false
  }
  return true
}

function envSlot(env, lower) {
  const raw = env[lower] ?? env[lower.toUpperCase()]
  if (typeof raw !== 'string' || raw.trim() === '') return { present: false, raw: '' }
  return { present: true, raw: raw.trim() }
}

function parseValidPort(text) {
  if (!/^\d+$/u.test(text)) return undefined
  const port = Number(text)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

function splitNoProxyRule(entry) {
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']')
    if (end === -1) return null
    const host = entry.slice(1, end).toLowerCase()
    if (host === '' || isIP(host) !== 6) return null
    const rest = entry.slice(end + 1)
    if (rest === '') return { host, port: undefined }
    if (!rest.startsWith(':')) return null
    const port = parseValidPort(rest.slice(1))
    return port === undefined ? null : { host, port }
  }
  const colon = entry.indexOf(':')
  if (colon !== -1 && entry.indexOf(':', colon + 1) === -1) {
    const port = parseValidPort(entry.slice(colon + 1))
    return port === undefined ? null : { host: entry.slice(0, colon).toLowerCase(), port }
  }
  return { host: entry.toLowerCase(), port: undefined }
}

export function isProxyBypassed(noProxyRaw, host, port) {
  if (typeof noProxyRaw !== 'string' || noProxyRaw.trim() === '') return false
  const target = canonicalizeIp(host) || normalizeHost(host)
  if (!target) return false
  for (const part of noProxyRaw.split(/[,\s]+/u)) {
    const entry = part.trim()
    if (!entry) continue
    const parsed = splitNoProxyRule(entry)
    if (!parsed) continue
    if (parsed.port !== undefined && Number(port) !== parsed.port) continue
    const ruleRaw = parsed.host.replace(/^\*?\.+/u, '')
    const rule = canonicalizeIp(ruleRaw) || normalizeHost(ruleRaw)
    if (!rule) continue
    if (rule === '*') return true
    if (target === rule || target.endsWith(`.${rule}`)) return true
  }
  return false
}

function isNonProxyLocalHost(host) {
  return isLoopbackHost(host) || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::'
}

function parseHttpProxyUrl(raw) {
  let proxyUrl
  try {
    proxyUrl = new URL(raw.includes('://') ? raw : `http://${raw}`)
  } catch {
    return null
  }
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') return null
  if (!proxyUrl.hostname) return null
  return proxyUrl
}

/**
 * Resolve an explicit HTTP(S) proxy URL following Node 24 / undici / dsh-http-proxy
 * precedence:
 * - For `https:` targets, prefers `DS_BOT_PUBLIC_HTTPS_PROXY` (the desktop proxy bridge's
 *   CONNECT-only public-only identity) when `https_proxy`/`http_proxy` points to the same
 *   bridge host or when `https_proxy`/`HTTPS_PROXY` is unset.
 * - Lowercase env vars shadow uppercase even when blank; `https_proxy` falls back to
 *   `http_proxy` only when absent/blank; non-HTTP(S) schemes (e.g. SOCKS) do not fall back;
 *   `all_proxy` is ignored (matches `NODE_USE_ENV_PROXY` and `im/platforms/socket.js`).
 * - Loopback / `*.localhost` / unspecified targets never route through an external proxy.
 */
export function resolveExplicitHttpProxyUrl(rawOrUrl, env = process.env, { allowHttpTarget = false } = {}) {
  if (!env || typeof env !== 'object') return null
  let parsed
  try {
    parsed = rawOrUrl instanceof URL ? rawOrUrl : new URL(String(rawOrUrl ?? ''))
  } catch {
    return null
  }
  const isHttps = parsed.protocol === 'https:'
  if (!isHttps && !(allowHttpTarget && parsed.protocol === 'http:')) return null
  const host = normalizeHost(parsed.hostname)
  if (!host || isNonProxyLocalHost(host)) return null
  const targetPort = parsed.port !== '' ? Number(parsed.port) : (isHttps ? 443 : 80)
  const noProxy = env.no_proxy ?? env.NO_PROXY
  if (isProxyBypassed(noProxy, host, targetPort)) return null

  const publicBridge = isHttps ? envSlot(env, 'ds_bot_public_https_proxy') : { present: false, raw: '' }
  const publicUrl = publicBridge.present ? parseHttpProxyUrl(publicBridge.raw) : null
  const upgradePublicBridge = url => (
    url && publicUrl && url.protocol === publicUrl.protocol && url.host === publicUrl.host
      ? publicUrl
      : url
  )

  if (isHttps) {
    const hasExplicitHttpsProxy = env.https_proxy !== undefined || env.HTTPS_PROXY !== undefined
    const own = envSlot(env, 'https_proxy')
    if (own.present) return upgradePublicBridge(parseHttpProxyUrl(own.raw))
    if (!hasExplicitHttpsProxy && publicUrl) return publicUrl
  }
  const fallbackHttp = envSlot(env, 'http_proxy')
  return fallbackHttp.present ? upgradePublicBridge(parseHttpProxyUrl(fallbackHttp.raw)) : null
}

function safeDecodeUriComponent(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Build deterministic CONNECT dial and TLS options for an HTTP(S) proxy URL.
 * Preserves any trailing FQDN dot in `hostname` for DNS lookup so OS search suffixes
 * are skipped, while normalizing `servername` / `checkServerIdentity` per RFC 6066 and
 * forcing `rejectUnauthorized: true` with `{ ca }` as the only accepted custom TLS option.
 */
export function buildProxyConnectConfig(proxyUrl, tlsOptions) {
  const proxyHost = stripIpBrackets(proxyUrl.hostname)
  const normalizedProxyHost = normalizeHost(proxyHost)
  const isLiteralIp = isIP(normalizedProxyHost) !== 0
  const hostname = isLiteralIp ? normalizedProxyHost : proxyHost
  const port = proxyUrl.port !== '' ? Number(proxyUrl.port) : (proxyUrl.protocol === 'https:' ? 443 : 80)
  const proxyAuth = (proxyUrl.username || proxyUrl.password)
    ? `Basic ${Buffer.from(`${safeDecodeUriComponent(proxyUrl.username)}:${safeDecodeUriComponent(proxyUrl.password)}`).toString('base64')}`
    : null
  const caOption = tlsOptions?.ca !== undefined ? { ca: tlsOptions.ca } : {}
  const proxyTlsOptions = proxyUrl.protocol === 'https:'
    ? {
      rejectUnauthorized: true,
      ...caOption,
      ...(!isLiteralIp
        ? { servername: normalizedProxyHost }
        : { servername: '', checkServerIdentity: (_h, cert) => checkServerIdentity(normalizedProxyHost, cert) }),
    }
    : {}
  return { hostname, normalizedProxyHost, port, proxyAuth, caOption, proxyTlsOptions }
}
