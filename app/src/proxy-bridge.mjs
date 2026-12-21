// Local loopback HTTP/CONNECT proxy bridge in the Electron main process.
//
// The main process (`createFetch()`), Electron's own net requests of the updater
// (`sessionProxy()`) and the DSH Host child process (`applyHostEnv()`) route outbound HTTP(S)
// traffic through this bridge so every request honors:
// 1) DS Bot's proxy setting (`system` / `custom` / `direct`) with live hot-switching,
// 2) macOS/Windows/Linux OS system proxy, PAC scripts, HTTP/HTTPS proxies, and SOCKS4/SOCKS5
//    (including remote DNS resolution via SOCKS5 ATYP 0x03),
// 3) explicit launch environment variables or `$DSH_HOME/.env` when in `system` mode.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup as defaultDnsLookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net, { isIP } from 'node:net'
import tls from 'node:tls'
import {
  formatHost,
  isLoopbackHost,
  matchesBypass,
  parseAuthority,
  parseIpv6Bytes,
  parsePacProxyList,
  parseProxyUrl,
  readEnvProxyConfig,
  stripBrackets,
} from './proxy-prefs.mjs'

const CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_HEADERS_TIMEOUT_MS = 0
const EXPECT_CONTINUE_TIMEOUT_MS = 500
const MAX_UPSTREAM_HEADER_BYTES = 16 * 1024
const LOOPBACK_NO_PROXY = 'localhost,127.0.0.1,::1,[::1],0.0.0.0'

function isMetadataHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/u, '')
  const mapped = host.match(/^(?:(?:0+:){5}|::)ffff:(?:(\d+)\.(\d+)\.(\d+)\.(\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/)
  const ipv4Host = mapped && mapped[1] !== undefined ? `${mapped[1]}.${mapped[2]}.${mapped[3]}.${mapped[4]}`
    : mapped ? [parseInt(mapped[5], 16) >> 8, parseInt(mapped[5], 16) & 0xff, parseInt(mapped[6], 16) >> 8, parseInt(mapped[6], 16) & 0xff].join('.')
    : host
  return /^169\.254\.\d+\.\d+$/.test(ipv4Host)
    || ipv4Host === '168.63.129.16'
    || ipv4Host === '100.100.100.200'
    || /^fe[89ab][0-9a-f]:/.test(host)
    || host === 'fd00:ec2::254'
    || host === 'metadata.google.internal'
}

function metadataBlockedError() {
  return Object.assign(new Error('Metadata target refused'), { code: 'METADATA_BLOCKED', status: 403 })
}

async function resolvePinnedDirectAddresses(host, dnsLookup) {
  const lookupHost = String(host ?? '').trim().replace(/^\[|\]$/g, '')
  const bare = lookupHost.toLowerCase().replace(/\.$/u, '')
  if (!bare || isMetadataHost(bare)) throw metadataBlockedError()
  const family = isIP(bare)
  if (family !== 0) return [{ address: bare, family }]
  // Pass `lookupHost` with any trailing dot intact so absolute FQDNs skip OS DNS search domains.
  const records = await dnsLookup(lookupHost, { all: true, verbatim: true })
  const valid = Array.isArray(records) ? records.filter(r => typeof r?.address === 'string') : []
  if (valid.length === 0) throw Object.assign(new Error(`DNS lookup returned no records for ${bare}`), { code: 'ENOTFOUND' })
  if (valid.some(r => isMetadataHost(r.address))) throw metadataBlockedError()
  const seen = new Set()
  const out = []
  for (const r of valid) {
    if (seen.has(r.address)) continue
    seen.add(r.address)
    out.push({ address: r.address, family: r.family || isIP(r.address) || 4 })
  }
  return out
}

async function connectDirectPinned(targetHost, targetPort, timeoutMs, dnsLookup, dial = net.connect) {
  const deadline = Date.now() + timeoutMs
  let dnsTimer
  const addresses = await Promise.race([
    resolvePinnedDirectAddresses(targetHost, dnsLookup),
    new Promise((_, reject) => {
      dnsTimer = setTimeout(() => reject(new Error('Connection timed out')), timeoutMs)
      dnsTimer.unref?.()
    }),
  ]).finally(() => {
    if (dnsTimer !== undefined) clearTimeout(dnsTimer)
  })
  const remainingMs = deadline - Date.now()
  if (remainingMs <= 0) throw new Error('Connection timed out')
  if (addresses.length === 1 && dial === net.connect) {
    return connectSocket({ host: addresses[0].address, port: targetPort, family: addresses[0].family }, remainingMs)
  }
  // Staggered Happy Eyeballs across ALL verified non-metadata addresses (both dual-stack
  // IPv6+IPv4 and multi-A/AAAA records) under the remaining unified `timeoutMs` deadline.
  const staggerMs = Math.min(250, Math.max(20, Math.floor(remainingMs / 4)))
  return new Promise((resolve, reject) => {
    let settled = false
    let nextIndex = 0
    let lastError = null
    let staggerTimer = null
    const pending = new Set()

    const clearStagger = () => {
      if (staggerTimer !== null) {
        clearTimeout(staggerTimer)
        staggerTimer = null
      }
    }
    const destroyPending = (keep = null) => {
      for (const sock of pending) {
        if (sock !== keep) {
          sock.on('error', () => {})
          sock.destroy()
        }
      }
      pending.clear()
    }
    const overallTimer = setTimeout(() => {
      if (settled) return
      settled = true
      clearStagger()
      destroyPending()
      reject(new Error('Connection timed out'))
    }, remainingMs)
    overallTimer.unref?.()

    const finishReject = (error) => {
      if (settled) return
      settled = true
      clearTimeout(overallTimer)
      clearStagger()
      destroyPending()
      reject(error ?? new Error('Connection failed'))
    }

    const scheduleNext = () => {
      clearStagger()
      if (settled || nextIndex >= addresses.length) return
      staggerTimer = setTimeout(() => {
        staggerTimer = null
        startNext()
      }, staggerMs)
      staggerTimer.unref?.()
    }

    const startNext = () => {
      if (settled || nextIndex >= addresses.length) {
        if (!settled && pending.size === 0) finishReject(lastError)
        return
      }
      const addr = addresses[nextIndex++]
      const socket = dial({ host: addr.address, port: targetPort, family: addr.family })
      pending.add(socket)
      const onError = (error) => {
        pending.delete(socket)
        socket.off('connect', onConnect)
        socket.destroy()
        if (settled) return
        lastError = error
        if (nextIndex < addresses.length && pending.size === 0) {
          clearStagger()
          startNext()
        } else if (pending.size === 0 && nextIndex >= addresses.length) {
          finishReject(lastError)
        }
      }
      const onConnect = () => {
        pending.delete(socket)
        socket.off('error', onError)
        if (settled) {
          socket.destroy()
          return
        }
        settled = true
        clearTimeout(overallTimer)
        clearStagger()
        destroyPending(socket)
        attachPreHandoffGuard(socket)
        socket.setNoDelay?.(true)
        resolve(socket)
      }
      socket.once('error', onError)
      socket.once('connect', onConnect)
      if (nextIndex < addresses.length) scheduleNext()
    }

    startNext()
  })
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
])

// Guards a pre-dialed socket against uncaught 'error' events between connect/handshake
// resolution and handoff to http.request() or CONNECT piping.
const preHandoffGuards = new WeakMap()

function attachPreHandoffGuard(socket) {
  if (preHandoffGuards.has(socket)) return
  const entry = { error: null, onError: null }
  entry.onError = (error) => {
    entry.error ??= error
    if (!socket.destroyed) socket.destroy()
  }
  preHandoffGuards.set(socket, entry)
  socket.on('error', entry.onError)
}

function assertPreHandoffHealthy(socket) {
  const entry = preHandoffGuards.get(socket)
  if (entry?.error) throw entry.error
  if (socket.destroyed) throw new Error('Upstream socket closed before handoff')
}

function detachPreHandoffGuard(socket) {
  const entry = preHandoffGuards.get(socket)
  if (!entry) return
  preHandoffGuards.delete(socket)
  socket.off('error', entry.onError)
}

const tlsServername = (host) => {
  const bare = stripBrackets(host)
  return bare && isIP(bare) === 0 ? bare : undefined
}

// Options for tls.connect() wrapping an already-connected socket that tunnels to `host`.
// `host` must always be passed: when a custom createConnection hands https.request a
// pre-established socket, Node performs certificate chain and hostname verification inside
// tls.connect() itself (never in the http layer), and verification matches against
// servername ?? host. Without `host`, an IP-literal target (which carries no servername,
// per RFC 6066) verifies against `undefined` and always fails with
// ERR_TLS_CERT_ALTNAME_INVALID. `servername` is added only for real hostnames so IP targets
// neither send a forbidden IP SNI nor trip DEP0123.
const tlsTargetOptions = (socket, host) => {
  const bare = stripBrackets(host)
  const servername = tlsServername(bare)
  return { socket, host: bare, ...(servername ? { servername } : {}) }
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  return left.length === right.length && timingSafeEqual(left, right)
}

function basicAuthHeader(username, password) {
  if (!username && !password) return undefined
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
}

function parseConnectAuthority(raw) {
  return parseAuthority(raw)
}

// Handshake bytes are read in paused mode ('readable' + read(n)), never in flowing mode, and
// only the exact handshake bytes are consumed. Bytes that already belong to the tunneled
// protocol (e.g. an early HTTP response or TLS records coalesced into the same TCP segment as
// the proxy reply) therefore stay inside the socket's internal buffer, where Node's HTTP parser
// and TLS layer pick them up natively once the socket is handed over. Never use 'data' listeners
// plus socket.unshift() here: on a socket that has entered flowing mode, unshifted bytes are
// reordered past or silently dropped by Node's HTTP parser (llhttp consumes the internal buffer,
// not the streams2 unshift queue), corrupting or hanging the forwarded response.
function readExact(socket, count, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0)
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Proxy handshake timed out'))
    }, timeoutMs)
    const drain = () => {
      let chunk
      while (buffered.length < count && (chunk = socket.read(count - buffered.length)) !== null) {
        buffered = Buffer.concat([buffered, chunk])
      }
      if (buffered.length >= count) {
        cleanup()
        resolve(buffered)
      }
    }
    const onError = (error) => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error('Proxy connection closed during handshake')) }
    const onEnd = () => { cleanup(); reject(new Error('Proxy connection closed during handshake')) }
    function cleanup() {
      clearTimeout(timer)
      socket.off('readable', drain)
      socket.off('error', onError)
      socket.off('close', onClose)
      socket.off('end', onEnd)
    }
    socket.on('readable', drain)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.on('end', onEnd)
    drain()
  })
}

// Reads one byte at a time in paused mode into a preallocated growing buffer (avoiding
// O(H^2) Buffer.concat copies while never pulling a single byte of the tunneled protocol
// out of the socket's internal buffer and never touching socket.unshift()).
function readHeaderBlock(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.allocUnsafe(2048)
    let len = 0
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Upstream proxy CONNECT timed out'))
    }, timeoutMs)
    const drain = () => {
      let chunk
      while ((chunk = socket.read(1)) !== null) {
        if (len === buf.length) {
          const grown = Buffer.allocUnsafe(Math.min(buf.length * 2, MAX_UPSTREAM_HEADER_BYTES + 1))
          buf.copy(grown, 0, 0, len)
          buf = grown
        }
        buf[len] = chunk[0]
        len += 1
        if (len >= 4
          && buf[len - 4] === 0x0d && buf[len - 3] === 0x0a
          && buf[len - 2] === 0x0d && buf[len - 1] === 0x0a) {
          cleanup()
          resolve({ headerText: buf.subarray(0, len - 4).toString('latin1') })
          return
        }
        if (len > MAX_UPSTREAM_HEADER_BYTES) {
          cleanup()
          reject(new Error('Upstream proxy response headers too large'))
          return
        }
      }
    }
    const onError = (error) => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error('Upstream proxy closed before CONNECT completed')) }
    const onEnd = () => { cleanup(); reject(new Error('Upstream proxy closed before CONNECT completed')) }
    function cleanup() {
      clearTimeout(timer)
      socket.off('readable', drain)
      socket.off('error', onError)
      socket.off('close', onClose)
      socket.off('end', onEnd)
    }
    socket.on('readable', drain)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.on('end', onEnd)
    drain()
  })
}

function connectSocket(options, timeoutMs, useTls = false) {
  return new Promise((resolve, reject) => {
    const socket = useTls ? tls.connect(options) : net.connect(options)
    const event = useTls ? 'secureConnect' : 'connect'
    const timer = setTimeout(() => {
      cleanup()
      socket.on('error', () => {})
      socket.destroy()
      reject(new Error('Connection timed out'))
    }, timeoutMs)
    const onConnect = () => {
      attachPreHandoffGuard(socket)
      cleanup()
      socket.setNoDelay(true)
      resolve(socket)
    }
    const onError = (error) => {
      cleanup()
      socket.on('error', () => {})
      socket.destroy()
      reject(error)
    }
    function cleanup() {
      clearTimeout(timer)
      socket.off(event, onConnect)
      socket.off('error', onError)
    }
    socket.once(event, onConnect)
    socket.once('error', onError)
  })
}

function ipv6ToBuffer(address) {
  const bytes = parseIpv6Bytes(address)
  if (!bytes) throw new Error('Invalid IPv6 address')
  return Buffer.from(bytes)
}

async function dialHttpConnect(candidate, targetHost, targetPort, timeoutMs) {
  const useTls = candidate.type === 'https'
  const servername = tlsServername(candidate.host)
  const socket = await connectSocket(
    useTls ? { host: candidate.host, port: candidate.port, ...(servername ? { servername } : {}) } : { host: candidate.host, port: candidate.port },
    timeoutMs,
    useTls,
  )
  try {
    const authority = `${formatHost(targetHost)}:${String(targetPort)}`
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
    const auth = basicAuthHeader(candidate.username, candidate.password)
    if (auth) lines.push(`Proxy-Authorization: ${auth}`)
    lines.push('Proxy-Connection: Keep-Alive', '', '')
    socket.write(lines.join('\r\n'))
    const { headerText } = await readHeaderBlock(socket, timeoutMs)
    const statusLine = headerText.split('\r\n')[0] ?? ''
    const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/u)
    const status = match ? Number(match[1]) : 0
    if (status < 200 || status >= 300) {
      throw new Error(`Upstream proxy rejected CONNECT with HTTP ${String(status)}`)
    }
    return { socket }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

async function dialSocks5(candidate, targetHost, targetPort, timeoutMs) {
  const socket = await connectSocket({ host: candidate.host, port: candidate.port }, timeoutMs)
  try {
    const hasAuth = Boolean(candidate.username || candidate.password)
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))
    const greeting = await readExact(socket, 2, timeoutMs)
    if (greeting[0] !== 0x05) throw new Error('Invalid SOCKS5 greeting version')
    const method = greeting[1]
    if (method === 0x02) {
      if (!hasAuth) throw new Error('SOCKS5 proxy requires authentication')
      const userBuf = Buffer.from(candidate.username, 'utf8')
      const passBuf = Buffer.from(candidate.password, 'utf8')
      if (userBuf.length > 255 || passBuf.length > 255) throw new Error('SOCKS5 credentials exceed 255 bytes')
      socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]))
      const authReply = await readExact(socket, 2, timeoutMs)
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw new Error('SOCKS5 authentication failed')
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 proxy selected unsupported auth method ${String(method)}`)
    }
    const bareHost = stripBrackets(targetHost)
    const ipKind = isIP(bareHost)
    let addrPart
    if (ipKind === 4) {
      addrPart = Buffer.from([0x01, ...bareHost.split('.').map(Number)])
    } else if (ipKind === 6) {
      addrPart = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(bareHost)])
    } else {
      const hostBuf = Buffer.from(bareHost, 'utf8')
      if (hostBuf.length > 255) throw new Error('Target hostname exceeds SOCKS5 limit')
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
    }
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(targetPort, 0)
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]))

    const headReply = await readExact(socket, 4, timeoutMs)
    if (headReply[0] !== 0x05 || headReply[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed with code ${String(headReply[1])}`)
    }
    const atyp = headReply[3]
    let remaining = 0
    if (atyp === 0x01) remaining = 4 + 2
    else if (atyp === 0x04) remaining = 16 + 2
    else if (atyp === 0x03) {
      const lenReply = await readExact(socket, 1, timeoutMs)
      remaining = lenReply[0] + 2
    } else {
      throw new Error(`Unsupported SOCKS5 address type ${String(atyp)}`)
    }
    await readExact(socket, remaining, timeoutMs)
    return { socket }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

async function dialSocks4(candidate, targetHost, targetPort, timeoutMs) {
  const socket = await connectSocket({ host: candidate.host, port: candidate.port }, timeoutMs)
  try {
    const bareHost = stripBrackets(targetHost)
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(targetPort, 0)
    const userBuf = Buffer.from(candidate.username || '', 'utf8')
    let payload
    if (isIP(bareHost) === 4) {
      payload = Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, Buffer.from(bareHost.split('.').map(Number)), userBuf, Buffer.from([0x00])])
    } else {
      // SOCKS4a remote DNS resolution.
      payload = Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, Buffer.from([0x00, 0x00, 0x00, 0x01]), userBuf, Buffer.from([0x00]), Buffer.from(bareHost, 'utf8'), Buffer.from([0x00])])
    }
    socket.write(payload)
    const reply = await readExact(socket, 8, timeoutMs)
    if (reply[0] !== 0x00 || reply[1] !== 0x5a) throw new Error(`SOCKS4 CONNECT failed with code ${String(reply[1])}`)
    return { socket }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

async function dialCandidate(candidate, targetHost, targetPort, timeoutMs, dnsLookup, dial = net.connect) {
  if (candidate.type === 'direct') {
    const socket = await connectDirectPinned(targetHost, targetPort, timeoutMs, dnsLookup, dial)
    return { socket }
  }
  if (candidate.type === 'http' || candidate.type === 'https') {
    return dialHttpConnect(candidate, targetHost, targetPort, timeoutMs)
  }
  if (candidate.type === 'socks5') {
    return dialSocks5(candidate, targetHost, targetPort, timeoutMs)
  }
  if (candidate.type === 'socks4') {
    return dialSocks4(candidate, targetHost, targetPort, timeoutMs)
  }
  throw new Error(`Unsupported proxy candidate type: ${String(candidate.type)}`)
}

async function dialWithFallback(candidates, targetHost, targetPort, timeoutMs, dnsLookup, dial = net.connect) {
  let lastError
  for (const candidate of candidates) {
    try {
      return await dialCandidate(candidate, targetHost, targetPort, timeoutMs, dnsLookup, dial)
    } catch (error) {
      if (error?.code === 'METADATA_BLOCKED') throw error
      lastError = error
    }
  }
  throw lastError ?? new Error('No proxy candidate succeeded')
}

function collectDynamicHopByHop(headers) {
  const dynamicHopByHop = new Set()
  const rawConn = headers?.connection
  const connValues = Array.isArray(rawConn) ? rawConn : (typeof rawConn === 'string' ? [rawConn] : [])
  for (const entry of connValues) {
    for (const token of entry.split(',')) {
      const name = token.trim().toLowerCase()
      if (name) dynamicHopByHop.add(name)
    }
  }
  return dynamicHopByHop
}

function hasIncomingRequestBody(headers) {
  if (!headers) return false
  if (headers['transfer-encoding'] !== undefined) return true
  const rawCl = headers['content-length']
  if (rawCl === undefined) return false
  const parsed = Number(Array.isArray(rawCl) ? rawCl[0] : rawCl)
  return Number.isFinite(parsed) && parsed > 0
}

function cleanForwardHeaders(headers, hostHeader, { keepExpect = false, closeUpstream = true } = {}) {
  const dynamicHopByHop = collectDynamicHopByHop(headers)
  const out = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || dynamicHopByHop.has(lower)) continue
    if (!keepExpect && lower === 'expect') continue
    out[key] = value
  }
  if (hostHeader) out.host = hostHeader
  // Bodyless requests can ask upstream to close right after the response; body-bearing
  // requests omit `connection: close` so full-duplex HTTP/1.1 servers keep the read side
  // open for remaining POST bytes even after finishing an early response (`maybeCloseUpstream`
  // still half-closes our single-use socket as soon as both upload and response complete).
  if (closeUpstream) out.connection = 'close'
  return out
}

function splitHeaderList(value) {
  const entries = Array.isArray(value) ? value : [String(value)]
  const tokens = []
  for (const entry of entries) {
    let start = 0
    let inQuotes = false
    let escaped = false
    for (let i = 0; i < entry.length; i += 1) {
      const ch = entry[i]
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\' && inQuotes) {
        escaped = true
        continue
      }
      if (ch === '"') {
        inQuotes = !inQuotes
        continue
      }
      if (ch === ',' && !inQuotes) {
        const part = entry.slice(start, i).trim()
        if (part) tokens.push(part)
        start = i + 1
      }
    }
    const tail = entry.slice(start).trim()
    if (tail) tokens.push(tail)
  }
  return tokens
}

function cleanResponseHeaders(headers, { forceClose = false, forceKeepAlive = false, statusCode = 200, method = 'GET' } = {}) {
  const dynamicHopByHop = collectDynamicHopByHop(headers)
  const out = {}
  let nonChunkedCodings = []
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (lower === 'transfer-encoding') {
      // Preserve non-chunked codings and their quoted parameters verbatim; only strip
      // the outer `chunked` token that Node's HTTP parser already decoded.
      nonChunkedCodings = splitHeaderList(value).filter(token => token.toLowerCase() !== 'chunked')
      continue
    }
    // Strip hop-by-hop headers (especially upstream `connection: close`, which otherwise tears
    // down the local client keep-alive socket and resets in-flight POST uploads).
    if (HOP_BY_HOP_HEADERS.has(lower) || dynamicHopByHop.has(lower)) continue
    out[key] = value
  }
  const bodyless = method === 'HEAD' || statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200)
  if (nonChunkedCodings.length > 0 && !bodyless) {
    // Node decoded only the outer `chunked` framing; preserve any remaining transfer-codings
    // (e.g. `gzip`) and re-frame with `chunked` so downstream receives accurate representation metadata.
    for (const key of Object.keys(out)) {
      if (key.toLowerCase() === 'content-length') delete out[key]
    }
    out['transfer-encoding'] = [...nonChunkedCodings, 'chunked'].join(', ')
  }
  if (forceClose) out.connection = 'close'
  else if (forceKeepAlive) out.connection = 'keep-alive'
  return out
}

const ALLOWED_BAD_GATEWAY_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'ERR_SOCKET_CLOSED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'HPE_INVALID_CONSTANT',
  'HPE_INVALID_EOF_STATE',
])

function safeBadGatewayReason(error) {
  const msg = error instanceof Error ? error.message : ''
  if (msg === 'Connection timed out'
    || msg === 'TLS handshake timed out'
    || msg === 'Upstream request timed out'
    || msg === 'Proxy handshake timed out'
    || msg === 'Proxy connection closed during handshake'
    || msg === 'Upstream proxy CONNECT timed out'
    || msg === 'Upstream proxy closed before CONNECT completed'
    || msg === 'No proxy candidate succeeded'
    || msg === 'Upstream proxy response headers too large'
    || msg === 'Invalid SOCKS5 greeting version'
    || msg === 'SOCKS5 proxy requires authentication'
    || msg === 'SOCKS5 authentication failed'
    || msg === 'Invalid IPv6 address'
    || msg === 'SOCKS5 credentials exceed 255 bytes'
    || msg === 'Target hostname exceeds SOCKS5 limit') {
    return msg
  }
  if (/^Upstream proxy rejected CONNECT with HTTP \d{3}$/u.test(msg)) return msg
  if (/^SOCKS[45] CONNECT failed with code \d+$/u.test(msg)) return msg
  if (/^(?:SOCKS5 proxy selected unsupported auth method|Unsupported SOCKS5 address type) \d+$/u.test(msg)) return msg
  return 'upstream connection failed'
}

/**
 * Start the loopback HTTP/CONNECT proxy bridge.
 * @param {{
 *   getPrefs: () => { mode: 'system'|'custom'|'direct', url: string, bypass: string },
 *   resolveSystemProxy?: (url: string) => Promise<string>,
 *   getEnvProxy?: () => { http: any, https: any, noProxy: string },
 *   timeoutMs?: number,
 *   headersTimeoutMs?: number,
 *   allowLoopbackTargets?: boolean,
 *   log?: { warn?: Function, error?: Function },
 * }} options
 */
export async function createProxyBridge({
  getPrefs,
  resolveSystemProxy = async () => 'DIRECT',
  getEnvProxy = () => readEnvProxyConfig(process.env),
  dnsLookup = defaultDnsLookup,
  dialDirect = net.connect,
  timeoutMs = CONNECT_TIMEOUT_MS,
  headersTimeoutMs = DEFAULT_HEADERS_TIMEOUT_MS,
  allowLoopbackTargets = false,
  log = console,
  badGatewayLogWindowMs = 60_000,
  now = Date.now,
} = {}) {
  const effectiveHeadersTimeoutMs = Number.isFinite(headersTimeoutMs) && headersTimeoutMs > 0
    ? headersTimeoutMs
    : 0
  const secret = randomBytes(24).toString('hex')
  const expectedAuth = `Basic ${Buffer.from(`dsbot:${secret}`).toString('base64')}`
  const activeSockets = new Set()
  const activeDispatchers = new Set()
  let bridgePort = 0
  let closed = false

  const trackSocket = (socket) => {
    activeSockets.add(socket)
    // Keep a lifecycle fallback error guard on every bridge-owned socket until close:
    // once ClientRequest detaches its own error listener after response completion, a late
    // peer RST after FIN would otherwise throw an uncaught ECONNRESET and crash the process.
    const onLateSocketError = () => {
      if (socket.listenerCount('error') === 1 && !socket.destroyed) socket.destroy()
    }
    socket.on('error', onLateSocketError)
    socket.once('close', () => {
      socket.off('error', onLateSocketError)
      activeSockets.delete(socket)
    })
    return socket
  }

  const isAuthorized = (req) => safeEqual(req.headers['proxy-authorization'] ?? '', expectedAuth)

  const isSelfProxy = (candidate) => candidate.type !== 'direct'
    && isLoopbackHost(candidate.host)
    && Number(candidate.port) === bridgePort

  const SYSTEM_PROXY_TTL_MS = 30_000
  const SYSTEM_PROXY_LOOKUP_TIMEOUT_MS = 10_000
  const MAX_SYSTEM_PROXY_CACHE = 256
  const systemProxyCache = new Map()
  const systemProxyInFlight = new Map()
  const systemProxyCacheKeyOf = (targetUrl, protocol, targetHost, targetPort) => {
    try {
      const parsed = new URL(targetUrl)
      return `${protocol}//${targetHost}:${targetPort}${parsed.pathname}`
    } catch {
      return `${protocol}//${targetHost}:${targetPort}`
    }
  }
  const invalidateSystemProxyCache = (cacheKey) => {
    if (cacheKey) systemProxyCache.delete(cacheKey)
  }
  const lookupSystemProxy = async (targetUrl, cacheKey) => {
    const now = Date.now()
    const cached = systemProxyCache.get(cacheKey)
    if (cached !== undefined && now < cached.expiresAt) return cached.value
    const pending = systemProxyInFlight.get(cacheKey)
    if (pending !== undefined) return pending
    const promise = (async () => {
      let pacResult = 'DIRECT'
      let timer
      try {
        pacResult = await Promise.race([
          resolveSystemProxy(targetUrl),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('System proxy lookup timed out')), SYSTEM_PROXY_LOOKUP_TIMEOUT_MS)
          }),
        ])
      } catch (error) {
        log?.warn?.(`DS Bot: system proxy lookup failed: ${error instanceof Error ? error.message : String(error)}`)
        return pacResult
      } finally {
        clearTimeout(timer)
      }
      if (systemProxyCache.size >= MAX_SYSTEM_PROXY_CACHE) {
        const oldest = systemProxyCache.keys().next().value
        if (oldest !== undefined) systemProxyCache.delete(oldest)
      }
      systemProxyCache.set(cacheKey, { value: pacResult, expiresAt: Date.now() + SYSTEM_PROXY_TTL_MS })
      return pacResult
    })().finally(() => {
      systemProxyInFlight.delete(cacheKey)
    })
    systemProxyInFlight.set(cacheKey, promise)
    return promise
  }

  const resolveCandidates = async (targetUrl, targetHost, targetPort, protocol) => {
    const prefs = getPrefs?.() ?? { mode: 'system', url: '', bypass: '' }
    if (prefs.mode === 'direct') return [{ type: 'direct' }]
    if (prefs.mode === 'custom') {
      if (matchesBypass(targetHost, targetPort, prefs.bypass, { bypassLoopback: !allowLoopbackTargets })) {
        return [{ type: 'direct' }]
      }
      try {
        const parsed = parseProxyUrl(prefs.url)
        return isSelfProxy(parsed) ? [{ type: 'direct' }] : [parsed]
      } catch {
        return [{ type: 'direct' }]
      }
    }
    // System mode: explicit launch environment / $DSH_HOME/.env wins over OS probe if set.
    const envProxy = getEnvProxy?.()
    if (envProxy) {
      const chosen = protocol === 'http:' ? envProxy.http : envProxy.https
      if (chosen && !isSelfProxy(chosen)) {
        if (matchesBypass(targetHost, targetPort, envProxy.noProxy, { bypassLoopback: !allowLoopbackTargets })) {
          return [{ type: 'direct' }]
        }
        return [chosen]
      }
    }
    const cacheKey = systemProxyCacheKeyOf(targetUrl, protocol, targetHost, targetPort)
    const pacResult = await lookupSystemProxy(targetUrl, cacheKey)
    const candidates = parsePacProxyList(pacResult).filter(candidate => !isSelfProxy(candidate))
    const resolved = candidates.length > 0 ? candidates : [{ type: 'direct' }]
    resolved._systemProxyCacheKey = cacheKey
    return resolved
  }

  const MAX_BAD_GATEWAY_LOG_WINDOW_MS = 5 * 60_000
  const MAX_BAD_GATEWAY_LOG_KEYS = 256
  const effectiveBadGatewayWindowMs = Number.isFinite(badGatewayLogWindowMs) && badGatewayLogWindowMs > 0
    ? badGatewayLogWindowMs
    : 0
  const maxBadGatewayWindowMs = Math.max(MAX_BAD_GATEWAY_LOG_WINDOW_MS, effectiveBadGatewayWindowMs)
  const badGatewayLogState = new Map()

  const warnBadGateway = (method, host, port, error) => {
    const rawCode = typeof error?.code === 'string' ? error.code : ''
    const code = ALLOWED_BAD_GATEWAY_CODES.has(rawCode) ? rawCode : 'UPSTREAM_ERROR'
    const reason = safeBadGatewayReason(error)
    const summary = `${method} ${formatHost(host)}:${String(port)} (${code}: ${reason})`
    if (effectiveBadGatewayWindowMs === 0) {
      log?.warn?.(`DS Bot: proxy bridge 502 for ${summary}`)
      return
    }
    const currentTime = now()
    if (!Number.isFinite(currentTime)) {
      log?.warn?.(`DS Bot: proxy bridge 502 for ${summary}`)
      return
    }
    const entry = badGatewayLogState.get(summary)
    const elapsed = entry === undefined ? Infinity : currentTime - entry.lastLoggedAt
    if (entry !== undefined && elapsed >= 0 && elapsed < entry.windowMs) {
      entry.suppressed += 1
      badGatewayLogState.delete(summary)
      badGatewayLogState.set(summary, entry)
      return
    }
    const suppressed = entry ? entry.suppressed : 0
    let nextWindowMs = effectiveBadGatewayWindowMs
    if (entry !== undefined && elapsed >= 0 && elapsed < maxBadGatewayWindowMs * 2) {
      nextWindowMs = suppressed > 0
        ? Math.min(entry.windowMs * 2, maxBadGatewayWindowMs)
        : entry.windowMs
    }
    badGatewayLogState.delete(summary)
    if (badGatewayLogState.size >= MAX_BAD_GATEWAY_LOG_KEYS) {
      const oldestKey = badGatewayLogState.keys().next().value
      if (oldestKey !== undefined) badGatewayLogState.delete(oldestKey)
    }
    badGatewayLogState.set(summary, { lastLoggedAt: currentTime, windowMs: nextWindowMs, suppressed: 0 })
    const suffix = suppressed > 0 ? ` (suppressed ${String(suppressed)} similar warnings)` : ''
    log?.warn?.(`DS Bot: proxy bridge 502 for ${summary}${suffix}`)
  }

  const handleHttpRequest = (req, res, { expectContinue = false } = {}) => {
    if (closed) { res.writeHead(503, { connection: 'close' }).end(); return }
    if (!isAuthorized(req)) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="DS Bot"', connection: 'close' })
      res.end('Proxy authentication required')
      return
    }
    let target
    try {
      target = new URL(req.url ?? '')
    } catch {
      res.writeHead(400, { connection: 'close' }).end('Invalid proxy target URL')
      return
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      res.writeHead(400, { connection: 'close' }).end('Unsupported target protocol')
      return
    }
    const rawTargetHost = target.hostname.replace(/^\[|\]$/g, '')
    const targetHost = stripBrackets(target.hostname)
    const targetPort = target.port ? Number(target.port) : (target.protocol === 'https:' ? 443 : 80)
    if (isMetadataHost(targetHost)) {
      res.writeHead(403, { connection: 'close' }).end('Metadata target refused')
      return
    }
    if (isLoopbackHost(targetHost) && (targetPort === bridgePort || !allowLoopbackTargets)) {
      res.writeHead(403, { connection: 'close' }).end('Loopback target refused')
      return
    }

    // Keep the incoming request body paused across async proxy resolution and TCP dialing so
    // early body chunks stay buffered under TCP backpressure and are never lost.
    req.pause()

    let aborted = false
    let responseReceived = false
    let upstreamResEnded = false
    let responseFinished = false
    let uploadStarted = false
    let uploadFinished = false
    let uploadFailed = false
    let clientNeverSentBody = false
    let continueSent = false
    let continueTimer
    let tlsHandshakeTimer
    let upstreamCloseTimer
    let upstreamReq
    let upstreamSocket
    let upstreamTlsSocket

    const clientSocket = req.socket
    let clientCloseGuarded = false
    const detachClientCloseGuard = () => {
      if (!clientCloseGuarded) return
      clientCloseGuarded = false
      clientSocket?.off('close', onClientSocketClose)
    }

    const clearContinueWait = () => {
      if (continueTimer) {
        clearTimeout(continueTimer)
        continueTimer = undefined
      }
    }

    const clearTlsHandshakeTimer = () => {
      if (tlsHandshakeTimer) {
        clearTimeout(tlsHandshakeTimer)
        tlsHandshakeTimer = undefined
      }
    }

    const clearUpstreamCloseTimer = () => {
      if (upstreamCloseTimer) {
        clearTimeout(upstreamCloseTimer)
        upstreamCloseTimer = undefined
      }
    }

    const maybeCloseUpstream = () => {
      const uploadDone = uploadFinished || uploadFailed || clientNeverSentBody || !upstreamReq || upstreamReq.destroyed
      if (uploadDone) detachClientCloseGuard()
      if (!uploadDone || !responseFinished || !upstreamResEnded) return
      if (!upstreamSocket || upstreamSocket.destroyed) return
      if (uploadFailed || clientNeverSentBody) {
        clearUpstreamCloseTimer()
        upstreamSocket.destroy()
        return
      }
      // Graceful half-close lets any final uploaded bytes flush to upstream with FIN instead of RST.
      upstreamSocket.end()
      if (!upstreamCloseTimer) {
        const sock = upstreamSocket
        sock.once('close', clearUpstreamCloseTimer)
        upstreamCloseTimer = setTimeout(() => {
          upstreamCloseTimer = undefined
          if (!sock.destroyed) sock.destroy()
        }, 1000)
        upstreamCloseTimer.unref?.()
      }
    }

    const onEarlyClientBody = () => {
      if (req.readableLength > 0) startBodyUpload(false)
    }

    const startBodyUpload = (sendContinue) => {
      if (uploadStarted || aborted || responseReceived || closed || res.destroyed || !upstreamReq) return
      uploadStarted = true
      clearContinueWait()
      req.off('readable', onEarlyClientBody)
      if (sendContinue && !continueSent && !res.headersSent) {
        continueSent = true
        res.writeContinue()
      }
      req.pipe(upstreamReq)
    }

    const destroyUpstream = () => {
      clearContinueWait()
      clearTlsHandshakeTimer()
      clearUpstreamCloseTimer()
      detachClientCloseGuard()
      req.off('readable', onEarlyClientBody)
      if (upstreamReq) req.unpipe(upstreamReq)
      upstreamReq?.destroy()
      upstreamTlsSocket?.destroy()
      if (upstreamSocket) {
        detachPreHandoffGuard(upstreamSocket)
        upstreamSocket.destroy()
      }
    }

    const sendBadGateway = (error) => {
      if (responseReceived || res.headersSent || res.destroyed) return
      warnBadGateway(req.method ?? 'HTTP', targetHost, targetPort, error)
      if (!expectContinue && !req.complete) req.resume()
      res.writeHead(502, { connection: 'close' }).end('Bad Gateway')
    }

    const onClientSocketClose = () => {
      if (!req.complete && !uploadFinished) {
        uploadFailed = true
        destroyUpstream()
      } else {
        detachClientCloseGuard()
      }
    }
    if (clientSocket && !req.complete) {
      clientCloseGuarded = true
      clientSocket.once('close', onClientSocketClose)
    }

    req.on('error', () => {
      if (responseFinished) {
        onClientSocketClose()
        return
      }
      aborted = true
      destroyUpstream()
      if (!res.destroyed) res.destroy()
    })
    req.once('close', () => {
      if (!req.complete && !uploadFinished) {
        uploadFailed = true
        destroyUpstream()
      }
    })
    res.on('close', () => {
      if (!res.writableFinished) {
        aborted = true
        destroyUpstream()
      }
    })

    void (async () => {
      const candidates = await resolveCandidates(target.href, targetHost, targetPort, target.protocol)
      if (closed || aborted || res.destroyed) return
      const headers = cleanForwardHeaders(req.headers, target.host, {
        keepExpect: expectContinue,
        closeUpstream: !hasIncomingRequestBody(req.headers),
      })
      const transport = target.protocol === 'https:' ? https : http
      const createTargetConnection = (socket, oncreate) => {
        if (target.protocol !== 'https:') return socket
        // The deferred handoff below requires the async createConnection callback contract,
        // which Node always honors (both the no-agent path in ClientRequest and
        // Agent.createSocket). Never hand back a synchronously rewrapped TLS socket: it would
        // bypass both the handshake timer and the post-`secureConnect` response-header timeout
        // below, leaving a stuck peer without any deadline. When the callback contract is
        // somehow broken, fail closed instead — destroy the pre-dialed socket and throw, which
        // Node routes onto the upstream request 'error' path (surfacing as a contained 502).
        if (typeof oncreate !== 'function') {
          socket.destroy()
          throw new Error('createConnection callback contract missing; refusing unsafe synchronous TLS handoff')
        }
        // Hand the TLS socket to the request only after `secureConnect`, never synchronously
        // mid-handshake. Since Node 24.24.0 `onSocketNT` probes any freshly assigned socket
        // with `Agent.hasPendingRead` (a keep-alive corruption guard meant for REUSED pooled
        // sockets) and tears the request down with ECONNRESET when the kernel buffer is not
        // empty. A just-spawned TLSSocket starts its handshake immediately, so a fast/loopback
        // peer's ServerHello is very likely already sitting in the kernel buffer when the
        // next-tick probe runs — the request is then killed before any byte is written, and
        // both ends report ECONNRESET (which the bridge surfaces as a 502). Completing the
        // handshake first — exactly what Node's own HTTPS-over-CONNECT tunnel implementation
        // does in `establishTunnel` — leaves the kernel buffer drained at handoff time, so the
        // probe sees a clean socket.
        const tlsSocket = trackSocket(tls.connect(tlsTargetOptions(socket, targetHost)))
        upstreamTlsSocket = tlsSocket
        let timer
        let handedOff = false
        const failHandoff = (error) => {
          if (handedOff) return
          handedOff = true
          detachHandshake()
          tlsSocket.off('error', onHandshakeError)
          tlsSocket.destroy()
          oncreate(error)
        }
        const detachHandshake = () => {
          if (timer) {
            clearTimeout(timer)
            if (tlsHandshakeTimer === timer) tlsHandshakeTimer = undefined
            timer = undefined
          }
          tlsSocket.off('secureConnect', onHandshakeDone)
          tlsSocket.off('close', onHandshakeClose)
        }
        const onHandshakeError = (error) => {
          failHandoff(error)
        }
        const onHandshakeClose = () => {
          failHandoff(new Error('TLS socket closed before the handshake completed'))
        }
        const onHandshakeDone = () => {
          if (handedOff) return
          handedOff = true
          detachHandshake()
          tlsSocket.off('error', onHandshakeError)
          if (upstreamTlsSocket === tlsSocket
            && effectiveHeadersTimeoutMs > 0 && !responseReceived && !aborted && !closed && upstreamReq && !upstreamReq.destroyed) {
            upstreamReq.setTimeout(effectiveHeadersTimeoutMs)
          }
          // Always complete the handoff: dropping the callback here would leave the request
          // hung forever. If the bridge already tore this socket down, `close` fired first
          // and handedOff is already true, so this path only runs for a live socket.
          oncreate(null, tlsSocket)
        }
        timer = setTimeout(() => {
          if (tlsHandshakeTimer === timer) tlsHandshakeTimer = undefined
          timer = undefined
          failHandoff(new Error('TLS handshake timed out'))
        }, timeoutMs)
        timer.unref?.()
        tlsHandshakeTimer = timer
        tlsSocket.once('secureConnect', onHandshakeDone)
        tlsSocket.once('close', onHandshakeClose)
        tlsSocket.once('error', onHandshakeError)
        return undefined
      }

      let lastError
      for (const candidate of candidates) {
        if (closed || aborted || res.destroyed) return
        try {
          if (candidate.type === 'direct') {
            const socket = await connectDirectPinned(rawTargetHost, targetPort, timeoutMs, dnsLookup, dialDirect)
            if (closed || aborted || res.destroyed) { detachPreHandoffGuard(socket); socket.destroy(); return }
            upstreamSocket = trackSocket(socket)
            assertPreHandoffHealthy(socket)
            // `agent` must stay unset: with `agent: false` Node constructs a throwaway Agent
            // whose createSocket ignores options.createConnection entirely, silently discarding
            // the pre-dialed socket and opening a second, direct connection (bypassing the
            // tunnel and leaking DNS). With no agent at all, ClientRequest invokes
            // createConnection exactly once and never pools into globalAgent.
            upstreamReq = transport.request({
              host: targetHost,
              port: targetPort,
              method: req.method,
              path: `${target.pathname}${target.search}`,
              headers,
              createConnection: (_opts, oncreate) => createTargetConnection(socket, oncreate),
            })
            break
          }
          if ((candidate.type === 'http' || candidate.type === 'https') && target.protocol === 'http:') {
            const useTls = candidate.type === 'https'
            const proxySni = tlsServername(candidate.host)
            const socket = await connectSocket(
              useTls ? { host: candidate.host, port: candidate.port, ...(proxySni ? { servername: proxySni } : {}) } : { host: candidate.host, port: candidate.port },
              timeoutMs,
              useTls,
            )
            if (closed || aborted || res.destroyed) { detachPreHandoffGuard(socket); socket.destroy(); return }
            upstreamSocket = trackSocket(socket)
            assertPreHandoffHealthy(socket)
            const proxyTransport = useTls ? https : http
            const proxyAuth = basicAuthHeader(candidate.username, candidate.password)
            upstreamReq = proxyTransport.request({
              host: candidate.host,
              port: candidate.port,
              method: req.method,
              path: target.href,
              headers: proxyAuth ? { ...headers, 'proxy-authorization': proxyAuth } : headers,
              createConnection: () => socket,
            })
            break
          }
          const { socket } = await dialCandidate(candidate, targetHost, targetPort, timeoutMs, dnsLookup, dialDirect)
          if (closed || aborted || res.destroyed) { detachPreHandoffGuard(socket); socket.destroy(); return }
          upstreamSocket = trackSocket(socket)
          assertPreHandoffHealthy(socket)
          upstreamReq = transport.request({
            host: targetHost,
            port: targetPort,
            method: req.method,
            path: `${target.pathname}${target.search}`,
            headers,
            createConnection: (_opts, oncreate) => createTargetConnection(socket, oncreate),
          })
          break
        } catch (error) {
          // The socket is pre-dialed before the request adopts it, so a throw after the dial
          // (e.g. request construction) must not leak it; the error handler below would only
          // destroy it once every candidate has failed.
          clearTlsHandshakeTimer()
          if (upstreamTlsSocket) {
            upstreamTlsSocket.destroy()
            upstreamTlsSocket = undefined
          }
          if (upstreamSocket) {
            detachPreHandoffGuard(upstreamSocket)
            upstreamSocket.destroy()
            upstreamSocket = undefined
          }
          if (error?.code === 'METADATA_BLOCKED') throw error
          lastError = error
        }
      }
      if (closed || aborted || res.destroyed) { destroyUpstream(); return }
      if (!upstreamReq) {
        invalidateSystemProxyCache(candidates._systemProxyCacheKey)
        throw lastError ?? new Error('No proxy candidate succeeded')
      }

      // `timeoutMs` bounds only connect/proxy/TLS handshakes (matching HTTPS CONNECT tunnels).
      // Leave HTTP response-header waiting to the caller unless `headersTimeoutMs` is explicitly
      // configured, so slow plain-HTTP LLM gateways (reasoning TTFT > 15s) are not cut off with 502.
      // ClientRequest ignores options.timeout when agent is unset with a custom createConnection,
      // so arm the optional timer explicitly (for forwarded `https:`, armed on `secureConnect`).
      if (effectiveHeadersTimeoutMs > 0 && !upstreamTlsSocket) {
        upstreamReq.setTimeout(effectiveHeadersTimeoutMs)
      }

      // Keep the single-use socket writable across an early response end when upstream did not
      // ask to close yet; maybeCloseUpstream() closes the socket once both upload and response end.
      upstreamReq.shouldKeepAlive = true
      upstreamReq.once('finish', () => {
        uploadFinished = true
        maybeCloseUpstream()
      })
      upstreamReq.once('close', () => {
        if (!uploadFinished) {
          uploadFailed = true
          req.unpipe(upstreamReq)
          if (responseReceived && !clientNeverSentBody && !req.complete) req.resume()
        }
        maybeCloseUpstream()
      })

      upstreamReq.on('response', (upRes) => {
        responseReceived = true
        clearContinueWait()
        req.off('readable', onEarlyClientBody)
        upstreamReq.setTimeout(0)
        if (aborted || res.headersSent || res.destroyed) {
          upRes.resume()
          destroyUpstream()
          return
        }
        const statusCode = upRes.statusCode ?? 502
        const clientBodyIncomplete = !req.complete
        clientNeverSentBody = expectContinue && !uploadStarted && clientBodyIncomplete
        // Keep the upload stream independent of response status/completion so full-duplex
        // 2xx and 4xx handlers that reply early while still reading the POST body receive
        // every byte. Force Connection: close only when the client never started sending a
        // body (ungranted Expect: 100-continue per RFC 9110 §10.1.1); forcing close while
        // undici is still writing a large POST makes Node tear down the client socket with EPIPE.
        const forceClose = clientNeverSentBody
        // When an impatient Expect: 100-continue client already started streaming its body
        // without receiving 100 Continue, Node's ServerResponse would otherwise auto-inject
        // `Connection: close` and tear down the client socket before the upload finishes.
        const clientAskedClose = splitHeaderList(req.headers.connection ?? '').some(t => t.toLowerCase() === 'close')
        const forceKeepAlive = !forceClose && expectContinue && uploadStarted && !continueSent && clientBodyIncomplete && !clientAskedClose
        const responseHeaders = cleanResponseHeaders(upRes.headers, {
          forceClose,
          forceKeepAlive,
          statusCode,
          method: req.method,
        })
        res.writeHead(statusCode, responseHeaders)
        // Flush response headers immediately so full-duplex clients waiting on headers before
        // sending the rest of the request body cannot deadlock with an upstream waiting on the body.
        res.flushHeaders()
        upRes.once('end', () => {
          upstreamResEnded = true
          // Node's ClientRequest detaches its socket `drain` bridge when the response finishes,
          // which otherwise stalls large POST uploads past the 64 KiB highWaterMark. Re-bridge
          // socket `drain` to `upstreamReq` while the upload is still actively writing.
          if (!uploadFinished && !uploadFailed && !clientNeverSentBody && upstreamReq && !upstreamReq.destroyed) {
            const reqSock = upstreamReq.socket
            if (reqSock && !reqSock.destroyed && reqSock.writable && reqSock.listenerCount('drain') === 0) {
              const onDrain = () => {
                if (!uploadFinished && !uploadFailed && upstreamReq && !upstreamReq.destroyed) {
                  upstreamReq.emit('drain')
                }
              }
              reqSock.on('drain', onDrain)
              const detachDrain = () => { reqSock.off('drain', onDrain) }
              upstreamReq.once('finish', detachDrain)
              upstreamReq.once('close', detachDrain)
              upstreamReq.once('error', detachDrain)
              if (reqSock.writableLength < reqSock.writableHighWaterMark && upstreamReq.writableNeedDrain) {
                queueMicrotask(onDrain)
              }
            }
          }
          maybeCloseUpstream()
        })
        upRes.on('error', () => {
          destroyUpstream()
          if (!res.writableFinished && !res.destroyed) res.destroy()
        })
        upRes.on('aborted', () => {
          destroyUpstream()
          if (!res.writableFinished && !res.destroyed) res.destroy()
        })
        res.once('finish', () => {
          responseFinished = true
          maybeCloseUpstream()
        })
        upRes.pipe(res)
      })
      upstreamReq.on('error', (error) => {
        clearContinueWait()
        req.off('readable', onEarlyClientBody)
        if (aborted) {
          destroyUpstream()
          return
        }
        if (responseReceived) {
          // Upstream already delivered response headers; a late upload-side EPIPE/ECONNRESET
          // (e.g. peer closed after 401 without draining a large POST body) must not discard
          // or reset the in-flight response.
          uploadFailed = true
          req.unpipe(upstreamReq)
          if (!clientNeverSentBody && !req.complete) req.resume()
          maybeCloseUpstream()
          return
        }
        destroyUpstream()
        sendBadGateway(error)
      })
      upstreamReq.on('timeout', () => {
        if (responseReceived) return
        clearContinueWait()
        upstreamReq.destroy(new Error('Upstream request timed out'))
        upstreamSocket?.destroy()
      })
      if (upstreamSocket) detachPreHandoffGuard(upstreamSocket)

      if (expectContinue) {
        upstreamReq.flushHeaders()
        upstreamReq.once('continue', () => startBodyUpload(true))
        if (req.readableLength > 0 || req.complete) {
          startBodyUpload(false)
        } else {
          req.on('readable', onEarlyClientBody)
          const continueWaitMs = Math.min(EXPECT_CONTINUE_TIMEOUT_MS, Math.max(50, Math.floor(timeoutMs / 2)))
          continueTimer = setTimeout(() => startBodyUpload(true), continueWaitMs)
          continueTimer.unref?.()
        }
      } else {
        startBodyUpload(false)
      }
    })().catch((error) => {
      destroyUpstream()
      if (error?.code === 'METADATA_BLOCKED') {
        if (!responseReceived && !res.headersSent && !res.destroyed) {
          res.writeHead(403, { connection: 'close' }).end('Metadata target refused')
        } else if (!responseFinished && !res.destroyed) {
          res.destroy()
        }
        return
      }
      if (!responseReceived && !res.headersSent && !res.destroyed) sendBadGateway(error)
      else if (!responseFinished && !res.destroyed) res.destroy()
    })
  }

  const server = http.createServer((req, res) => handleHttpRequest(req, res, { expectContinue: false }))
  server.on('checkContinue', (req, res) => handleHttpRequest(req, res, { expectContinue: true }))

  server.on('connect', (req, clientSocket, head) => {
    trackSocket(clientSocket)
    clientSocket.on('error', () => { clientSocket.destroy() })
    if (closed) {
      clientSocket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    if (!isAuthorized(req)) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="DS Bot"\r\nConnection: close\r\n\r\n')
      return
    }
    const authority = parseConnectAuthority(req.url)
    if (!authority) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    const rawConnectMatch = String(req.url ?? '').trim().match(/^(\[[^\]]+\]|[^:]+):\d+$/)
    const rawConnectHost = rawConnectMatch ? rawConnectMatch[1].replace(/^\[|\]$/g, '') : authority.host
    if (isMetadataHost(authority.host)) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    if (isLoopbackHost(authority.host) && (authority.port === bridgePort || !allowLoopbackTargets)) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    void (async () => {
      const targetUrl = `https://${formatHost(authority.host)}:${String(authority.port)}`
      const candidates = await resolveCandidates(targetUrl, authority.host, authority.port, 'https:')
      let upstream
      try {
        ;({ socket: upstream } = await dialWithFallback(candidates, rawConnectHost, authority.port, timeoutMs, dnsLookup, dialDirect))
      } catch (error) {
        invalidateSystemProxyCache(candidates._systemProxyCacheKey)
        throw error
      }
      trackSocket(upstream)
      if (closed || clientSocket.destroyed) {
        detachPreHandoffGuard(upstream)
        upstream.destroy()
        return
      }
      try {
        assertPreHandoffHealthy(upstream)
      } catch (error) {
        detachPreHandoffGuard(upstream)
        upstream.destroy()
        throw error
      }
      clientSocket.setNoDelay(true)
      upstream.setNoDelay(true)
      upstream.on('error', () => { clientSocket.destroy(); upstream.destroy() })
      detachPreHandoffGuard(upstream)
      clientSocket.on('error', () => { upstream.destroy(); clientSocket.destroy() })
      clientSocket.on('close', () => { upstream.destroy() })
      upstream.on('close', () => { clientSocket.destroy() })

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      // Any bytes the upstream target sent while the handshake was being read (paused mode)
      // never left the socket's internal buffer, so piping flushes them ahead of live data.
      if (head && head.length > 0) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })().catch((error) => {
      if (error?.code === 'METADATA_BLOCKED') {
        if (!clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        }
        return
      }
      warnBadGateway('CONNECT', authority.host, authority.port, error)
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      }
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  bridgePort = server.address().port
  const proxyUrl = `http://dsbot:${secret}@127.0.0.1:${String(bridgePort)}`

  const applyHostEnv = (baseEnv = {}) => {
    const next = { ...baseEnv }
    // Explicitly shadow ALL_PROXY with empty string rather than deleting so @deepseek-ai/dsh-app-boot's
    // loadLayeredEnv does not backfill a SOCKS ALL_PROXY from $DSH_HOME/.env.
    next.ALL_PROXY = ''
    next.all_proxy = ''
    next.HTTP_PROXY = proxyUrl
    next.HTTPS_PROXY = proxyUrl
    next.http_proxy = proxyUrl
    next.https_proxy = proxyUrl
    next.NO_PROXY = LOOPBACK_NO_PROXY
    next.no_proxy = LOOPBACK_NO_PROXY
    return next
  }

  let undiciPromise
  let proxyDispatcher
  let directDispatcher
  const ensureUndici = async () => {
    if (!undiciPromise) {
      undiciPromise = import('undici').then((mod) => {
        // allowH2: false prevents undici's idle h2 session informational UND_ERR_INFO errors.
        proxyDispatcher = new mod.ProxyAgent({ uri: proxyUrl, allowH2: false })
        directDispatcher = new mod.Agent({ allowH2: false })
        activeDispatchers.add(proxyDispatcher)
        activeDispatchers.add(directDispatcher)
        return mod
      })
    }
    return undiciPromise
  }

  const createFetch = ({ headersTimeoutMs: fetchHeadersTimeoutOption = effectiveHeadersTimeoutMs } = {}) => {
    const fetchHeadersTimeoutMs = Number.isFinite(fetchHeadersTimeoutOption) && fetchHeadersTimeoutOption > 0
      ? fetchHeadersTimeoutOption
      : 0
    return async (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
      let useDirect = false
      if (typeof rawUrl === 'string') {
        try {
          const parsed = new URL(rawUrl)
          if (!allowLoopbackTargets && isLoopbackHost(parsed.hostname)) useDirect = true
        } catch { /* let fetch report invalid URL */ }
      }
      const mod = await ensureUndici()
      const dispatcher = useDirect ? directDispatcher : proxyDispatcher
      if (fetchHeadersTimeoutMs <= 0) {
        return mod.fetch(input, init ? { ...init, dispatcher } : { dispatcher })
      }
      const timeoutController = new AbortController()
      const timer = setTimeout(() => {
        timeoutController.abort(new Error('Request headers timed out'))
      }, fetchHeadersTimeoutMs)
      timer.unref?.()
      const callerSignal = init?.signal ?? (input && typeof input === 'object' && 'signal' in input ? input.signal : undefined)
      const signal = callerSignal
        ? AbortSignal.any([callerSignal, timeoutController.signal])
        : timeoutController.signal
      try {
        return await mod.fetch(input, init ? { ...init, dispatcher, signal } : { dispatcher, signal })
      } finally {
        clearTimeout(timer)
      }
    }
  }

  // Electron's own net stack (electron-updater on Windows and in an AppImage) cannot take an
  // undici dispatcher, so its session reaches the bridge as a fixed proxy instead and answers
  // the bridge's Basic challenge through the request's `login` event.
  const sessionProxy = () => (closed
    ? null
    : {
        mode: 'fixed_servers',
        proxyRules: `http=127.0.0.1:${String(bridgePort)};https=127.0.0.1:${String(bridgePort)}`,
      })
  // Guest Bot Browser partitions route through the bridge so direct connections are DNS-pinned
  // against cloud-metadata rebinding while still honoring DS Bot's live proxy settings (system,
  // PAC, HTTP/HTTPS, SOCKS4/5). `<-loopback>` prevents Chromium's implicit link-local bypass so
  // literal 169.254.0.0/16 stays guarded while local previews bypass directly.
  const guestSessionProxy = () => (closed
    ? null
    : {
        mode: 'fixed_servers',
        proxyRules: `http=127.0.0.1:${String(bridgePort)};https=127.0.0.1:${String(bridgePort)}`,
        proxyBypassRules: '<-loopback>;localhost;*.localhost;127.0.0.1;[::1]',
      })
  const answerLogin = authInfo => (!closed
    && authInfo?.isProxy === true
    && String(authInfo.scheme ?? '').toLowerCase() === 'basic'
    && authInfo.realm === 'DS Bot'
    && stripBrackets(authInfo.host) === '127.0.0.1'
    && Number(authInfo.port) === bridgePort
    ? { username: 'dsbot', password: secret }
    : null)

  const close = async () => {
    if (closed) return
    closed = true
    for (const socket of activeSockets) socket.destroy()
    activeSockets.clear()
    badGatewayLogState.clear()
    for (const dispatcher of activeDispatchers) {
      try { await dispatcher.close() } catch { /* ignore close errors */ }
    }
    activeDispatchers.clear()
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(() => resolve()))
  }

  return { port: bridgePort, proxyUrl, applyHostEnv, createFetch, sessionProxy, guestSessionProxy, answerLogin, close }
}
