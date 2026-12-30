// Pure URL safety and diagnostic redaction helpers for Bot browsers.
// Kept free of @deepseek-ai/* imports so isolated browser worker child processes
// can load session.js and proxy.js directly under plain Node / ELECTRON_RUN_AS_NODE.
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

function parseIpv6Bytes(address) {
  const bare = String(address ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/u, '').replace(/\.$/u, '')
  if (!bare || isIP(bare) !== 6) return null
  const [leftRaw, rightRaw] = bare.split('::')
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : []
  const right = rightRaw !== undefined ? rightRaw.split(':').filter(Boolean) : []
  const expandPart = (list) => {
    const out = []
    for (const part of list) {
      if (part.includes('.')) {
        const octets = part.split('.').map(Number)
        if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        const word = Number.parseInt(part, 16)
        if (!Number.isInteger(word) || word < 0 || word > 0xffff) return null
        out.push(word)
      }
    }
    return out
  }
  const head = expandPart(left)
  const tail = expandPart(right)
  if (!head || !tail) return null
  const missing = 8 - head.length - tail.length
  if (missing < 0 || (rightRaw === undefined && missing !== 0)) return null
  const words = [...head, ...Array(missing).fill(0), ...tail]
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (words[i] >> 8) & 0xff
    bytes[i * 2 + 1] = words[i] & 0xff
  }
  return bytes
}

function isMetadataIpv4(a, b, c, d) {
  return (a === 169 && b === 254)
    || (a === 168 && b === 63 && c === 129 && d === 16)
    || (a === 100 && b === 100 && c === 100 && d === 200)
}

function canonicalizeHost(hostname) {
  const bare = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/u, '').replace(/\.$/u, '')
  if (!bare) return ''
  try {
    const parsed = new URL(`http://${bare.includes(':') ? `[${bare}]` : bare}`)
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/u, '')
  } catch {
    return bare
  }
}

/** Whether a hostname targets a cloud instance metadata service (including IPv4-mapped/compatible/SIIT/NAT64 IPv6). */
export function isMetadataBrowserHost(hostname) {
  const host = canonicalizeHost(hostname)
  if (!host) return false
  if (host === 'metadata.google.internal') return true
  if (isIP(host) === 4) {
    const [a, b, c, d] = host.split('.').map(Number)
    return isMetadataIpv4(a, b, c, d)
  }
  const v6 = parseIpv6Bytes(host)
  if (!v6) return false
  // fe80::/10 (IPv6 link-local, covers fe80:: through febf::)
  if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) return true
  // fd00:ec2::254 (AWS EC2 IPv6 IMDS)
  if (
    v6[0] === 0xfd && v6[1] === 0x00 && v6[2] === 0x0e && v6[3] === 0xc2
    && v6[4] === 0 && v6[5] === 0 && v6[6] === 0 && v6[7] === 0
    && v6[8] === 0 && v6[9] === 0 && v6[10] === 0 && v6[11] === 0
    && v6[12] === 0 && v6[13] === 0 && v6[14] === 0x02 && v6[15] === 0x54
  ) {
    return true
  }
  // RFC 6052 well-known NAT64 (64:ff9b::/96)
  if (
    v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b
    && v6[4] === 0x00 && v6[5] === 0x00
    && v6[6] === 0 && v6[7] === 0 && v6[8] === 0 && v6[9] === 0 && v6[10] === 0 && v6[11] === 0
  ) {
    return isMetadataIpv4(v6[12], v6[13], v6[14], v6[15])
  }
  // RFC 8215 local-use NAT64 (64:ff9b:1::/48): check all RFC 6052 §2.2 layouts
  // valid within a /48 allocation (/48, /56, /64 with zero u-octet at byte 8, and /96).
  if (
    v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b
    && v6[4] === 0x00 && v6[5] === 0x01
  ) {
    if (v6[8] === 0) {
      if (isMetadataIpv4(v6[6], v6[7], v6[9], v6[10])) return true
      if (isMetadataIpv4(v6[7], v6[9], v6[10], v6[11])) return true
      if (isMetadataIpv4(v6[9], v6[10], v6[11], v6[12])) return true
    }
    return isMetadataIpv4(v6[12], v6[13], v6[14], v6[15])
  }
  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), and SIIT IPv4-translated (::ffff:0:0:0/96)
  let first8Zero = true
  for (let i = 0; i < 8; i += 1) {
    if (v6[i] !== 0) { first8Zero = false; break }
  }
  if (!first8Zero) return false
  const isV4Mapped = v6[8] === 0 && v6[9] === 0 && v6[10] === 0xff && v6[11] === 0xff
  const isV4Compat = v6[8] === 0 && v6[9] === 0 && v6[10] === 0 && v6[11] === 0
  const isV4Translated = v6[8] === 0xff && v6[9] === 0xff && v6[10] === 0 && v6[11] === 0
  if (isV4Mapped || isV4Compat || isV4Translated) {
    return isMetadataIpv4(v6[12], v6[13], v6[14], v6[15])
  }
  return false
}

/**
 * Resolve a DNS hostname and check whether any returned address targets a cloud
 * metadata service. Preserves IP literals and local preview names (`localhost`,
 * `*.localhost`, `127.0.0.1`, `::1`) without unnecessary DNS lookups.
 */
export async function hostResolvesToMetadata(hostname, lookupFn = dnsLookup, timeoutMs = 1500) {
  const bare = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!bare) return false
  if (isMetadataBrowserHost(bare)) return true
  if (isIP(bare) !== 0 || bare === 'localhost' || bare.endsWith('.localhost')) return false
  let timer
  try {
    const records = await Promise.race([
      lookupFn(bare, { all: true, verbatim: true }),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(null), Math.max(1, timeoutMs))
        timer.unref?.()
      }),
    ])
    return Array.isArray(records) && records.some(r => typeof r?.address === 'string' && isMetadataBrowserHost(r.address))
  } catch {
    // Only pre-block when local DNS confirms a metadata address so proxy-only intranet hosts
    // remain reachable; direct-route transport guards (`proxy.js` / `proxy-bridge.mjs`) still
    // fail closed on unresolved DNS before dialing any TCP socket.
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** The only addresses `open_browser` and `browser_open` may open: credential-free http(s), never a metadata service. */
export function safeOpenBrowserUrl(value, { maxLength = 2000 } = {}) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || (maxLength > 0 && trimmed.length > maxLength)) return null
  let parsed
  try { parsed = new URL(trimmed) } catch { return null }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (isMetadataBrowserHost(parsed.hostname)) return null
  return parsed.href
}

/** Request-layer URL check for the interactive browser (covers redirects, popups, iframes, and subresources). */
export function safeBrowserRequestUrl(value, { navigation = false } = {}) {
  if (typeof value !== 'string') return false
  let parsed
  try { parsed = new URL(value) } catch { return false }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return parsed.username === '' && parsed.password === '' && !isMetadataBrowserHost(parsed.hostname)
  }
  if (!navigation && (parsed.protocol === 'ws:' || parsed.protocol === 'wss:')) {
    return parsed.username === '' && parsed.password === '' && !isMetadataBrowserHost(parsed.hostname)
  }
  if (parsed.protocol === 'blob:') {
    // Reject blob URLs carrying a cloud metadata origin; allow ordinary blob documents and subresources.
    try {
      const inner = new URL(parsed.pathname)
      if (isMetadataBrowserHost(inner.hostname)) return false
    } catch { /* opaque/null blob origin */ }
    return true
  }
  if (parsed.protocol === 'data:'
    || parsed.href === 'about:blank'
    || parsed.href === 'about:srcdoc'
    || parsed.protocol === 'chrome-error:'
    || parsed.protocol === 'chrome-extension:') {
    return true
  }
  return !navigation && parsed.protocol === 'about:'
}

const MAX_DIAGNOSTIC_URL_CHARS = 256

/** Redact credentials, query values, fragments, and non-http payloads before writing URLs to crash diagnostics. */
export function redactBrowserDiagnosticUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return ''
  const trimmed = rawUrl.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const suffix = parsed.search ? '?<redacted>' : ''
      let out = `${parsed.origin}${parsed.pathname}${suffix}`
      if (out.length > MAX_DIAGNOSTIC_URL_CHARS) {
        const budget = Math.max(16, MAX_DIAGNOSTIC_URL_CHARS - suffix.length - 1)
        out = `${out.slice(0, budget)}…${suffix}`
      }
      return out
    }
    if (parsed.protocol === 'about:' || parsed.protocol === 'chrome-error:') {
      const out = parsed.href.split(/[?#]/u)[0]
      return out.length > MAX_DIAGNOSTIC_URL_CHARS ? `${out.slice(0, MAX_DIAGNOSTIC_URL_CHARS - 1)}…` : out
    }
    return `${parsed.protocol}<redacted>`
  } catch {
    return '<invalid-url>'
  }
}

export const OPEN_BROWSER_BAD_URL = 'That address cannot open in your browser panel. Give a credential-free http(s) URL (a local preview such as http://localhost:5173/ works).'
