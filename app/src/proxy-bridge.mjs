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
  isMetadataHost,
  matchesBypass,
  parseAuthority,
  parseIpv6Bytes,
  parsePacProxyList,
  parseProxyUrl,
  readEnvProxyConfig,
  stripBrackets,
} from './proxy-prefs.mjs'

const CONNECT_TIMEOUT_MS = 15_000
const PROXY_LOCAL_DNS_TIMEOUT_MS = 1_000
const DEFAULT_HEADERS_TIMEOUT_MS = 0
const EXPECT_CONTINUE_TIMEOUT_MS = 500
const CLIENT_FIN_DRAIN_TIMEOUT_MS = 2_000
const MAX_UPSTREAM_HEADER_BYTES = 16 * 1024
const MAX_CONNECT_EARLY_DATA_BYTES = 64 * 1024
const LOOPBACK_NO_PROXY = 'localhost,127.0.0.1,::1,[::1],0.0.0.0'

const CONNECT_SSRF_FORBIDDEN_RESPONSE = 'HTTP/1.1 403 Forbidden\r\nX-DS-Bot-Proxy-Block: ssrf\r\nConnection: close\r\n\r\n'

function isPrivateIpv4Parts(a, b, c, d, { allowBenchmarkIp = false } = {}) {
  if (![a, b, c, d].every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
  if (a === 168 && b === 63 && c === 129 && d === 16) return true // Azure WireServer metadata
  if (a === 169 && b === 254) return true // link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return !allowBenchmarkIp // RFC 2544 benchmarking / TUN fake-IP
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast / reserved
  return false
}

function isPrivateIp(rawIp, { allowBenchmarkIp = false } = {}) {
  const raw = String(rawIp ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!raw || raw.includes('%')) return true
  const kind = isIP(raw)
  if (kind === 4) {
    const [a, b, c, d] = raw.split('.').map(Number)
    return isPrivateIpv4Parts(a, b, c, d, { allowBenchmarkIp })
  }
  const v6 = parseIpv6Bytes(raw)
  if (!v6) return true
  const h = [
    (v6[0] << 8) | v6[1],
    (v6[2] << 8) | v6[3],
    (v6[4] << 8) | v6[5],
    (v6[6] << 8) | v6[7],
    (v6[8] << 8) | v6[9],
    (v6[10] << 8) | v6[11],
    (v6[12] << 8) | v6[13],
    (v6[14] << 8) | v6[15],
  ]
  const allZero5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
  if (allZero5 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true
  if (allZero5 && (h[5] === 0xffff || h[5] === 0)) {
    return isPrivateIpv4Parts(v6[12], v6[13], v6[14], v6[15], { allowBenchmarkIp })
  }
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return isPrivateIpv4Parts(v6[12], v6[13], v6[14], v6[15], { allowBenchmarkIp })
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    if (h[2] === 0x0001) return true
    if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return isPrivateIpv4Parts(v6[12], v6[13], v6[14], v6[15], { allowBenchmarkIp })
    }
  }
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true
  if (h[0] === 0x2001 && (h[1] === 0 || h[1] === 0x0db8 || (h[1] === 0x0002 && h[2] === 0))) return true
  if (h[0] === 0x2002) return isPrivateIpv4Parts(v6[2], v6[3], v6[4], v6[5], { allowBenchmarkIp })
  if ((h[0] & 0xfe00) === 0xfc00) return true // ULA fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfec0) return true // deprecated site-local fec0::/10
  if ((h[0] & 0xff00) === 0xff00) return true // multicast ff00::/8
  return false
}

function isBenchmarkIp(rawIp) {
  const raw = String(rawIp ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!raw || raw.includes('%')) return false
  const kind = isIP(raw)
  if (kind === 4) {
    const [a, b] = raw.split('.').map(Number)
    return a === 198 && (b === 18 || b === 19)
  }
  const v6 = parseIpv6Bytes(raw)
  if (!v6) return false
  const h = [
    (v6[0] << 8) | v6[1],
    (v6[2] << 8) | v6[3],
    (v6[4] << 8) | v6[5],
    (v6[6] << 8) | v6[7],
    (v6[8] << 8) | v6[9],
    (v6[10] << 8) | v6[11],
    (v6[12] << 8) | v6[13],
    (v6[14] << 8) | v6[15],
  ]
  const isBenchV4 = (a, b) => a === 198 && (b === 18 || b === 19)
  const allZero5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
  if (allZero5 && (h[5] === 0xffff || h[5] === 0)) return isBenchV4(v6[12], v6[13])
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return isBenchV4(v6[12], v6[13])
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return isBenchV4(v6[12], v6[13])
  if (h[0] === 0x2002) return isBenchV4(v6[2], v6[3])
  return false
}

function isPrivateHostOrIp(hostname, { allowBenchmarkIp = false } = {}) {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/u, '')
  if (!host || host.includes('%')) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  if (isMetadataHost(host)) return true
  if (isIP(host) !== 0 || parseIpv6Bytes(host)) {
    return isPrivateIp(host, { allowBenchmarkIp })
  }
  return false
}

function metadataBlockedError() {
  return Object.assign(new Error('Metadata target refused'), { code: 'METADATA_BLOCKED', status: 403 })
}

function loopbackBlockedError() {
  return Object.assign(new Error('Loopback target refused'), { code: 'LOOPBACK_BLOCKED', status: 403 })
}

function privateBlockedError() {
  return Object.assign(new Error('Private target refused'), { code: 'PRIVATE_BLOCKED', status: 403 })
}

function isSecurityBlockedError(error) {
  return error?.code === 'METADATA_BLOCKED' || error?.code === 'LOOPBACK_BLOCKED' || error?.code === 'PRIVATE_BLOCKED'
}

function requestCanceledError() {
  return Object.assign(new Error('Request canceled'), { code: 'REQUEST_CANCELED' })
}

function isCanceledError(error) {
  return error?.code === 'REQUEST_CANCELED'
}

function createCancelToken(onTrackSocket) {
  let canceled = false
  const listeners = new Set()
  const ownedSockets = new Map()
  const cancel = () => {
    if (canceled) return
    canceled = true
    const sockets = Array.from(ownedSockets.entries())
    ownedSockets.clear()
    for (const [sock, remove] of sockets) {
      sock.off?.('close', remove)
      sock.on?.('error', () => {})
      sock.destroy?.()
    }
    const fns = Array.from(listeners)
    listeners.clear()
    for (const fn of fns) {
      try { fn() } catch { /* ignore cancel listener errors */ }
    }
  }
  const release = () => {
    for (const [sock, remove] of ownedSockets) {
      sock.off?.('close', remove)
    }
    ownedSockets.clear()
    listeners.clear()
  }
  return {
    isCanceled: () => canceled,
    throwIfCanceled() {
      if (canceled) throw requestCanceledError()
    },
    onCancel(fn) {
      if (canceled) {
        try { fn() } catch { /* ignore */ }
        return () => {}
      }
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    trackPendingSocket(socket) {
      onTrackSocket?.(socket)
      if (canceled) {
        socket.on?.('error', () => {})
        socket.destroy?.()
        throw requestCanceledError()
      }
      if (ownedSockets.has(socket)) return socket
      const remove = () => { ownedSockets.delete(socket) }
      ownedSockets.set(socket, remove)
      socket.once?.('close', remove)
      return socket
    },
    cancel,
    release,
  }
}

async function resolvePinnedDirectAddresses(host, dnsLookup, { blockLoopback = false, blockPrivate = false, allowBenchmarkIp = false } = {}) {
  const lookupHost = String(host ?? '').trim().replace(/^\[|\]$/g, '')
  const bare = lookupHost.toLowerCase().replace(/\.+$/u, '')
  if (!bare || isMetadataHost(bare)) throw metadataBlockedError()
  if (blockLoopback && isLoopbackHost(bare)) throw loopbackBlockedError()
  if (blockPrivate && isPrivateHostOrIp(bare, { allowBenchmarkIp: false })) throw privateBlockedError()
  const family = isIP(bare)
  if (family !== 0) return [{ address: bare, family }]
  // Pass `lookupHost` with any trailing dot intact so absolute FQDNs skip OS DNS search domains.
  const records = await dnsLookup(lookupHost, { all: true, verbatim: true })
  const valid = Array.isArray(records) ? records.filter(r => typeof r?.address === 'string') : []
  if (valid.length === 0) throw Object.assign(new Error(`DNS lookup returned no records for ${bare}`), { code: 'ENOTFOUND' })
  if (valid.some(r => isMetadataHost(r.address))) throw metadataBlockedError()
  if (blockLoopback && valid.some(r => isLoopbackHost(r.address))) throw loopbackBlockedError()
  if (blockPrivate && valid.some(r => isPrivateIp(r.address, { allowBenchmarkIp }))) {
    // Distinguish a DNS-only RFC 2544 fake-IP answer (198.18.0.0/15) on a direct/local-DNS
    // hop from literal/genuine/mixed private targets: direct hops never dial 198.18.0.0/15,
    // but `dialWithFallback` may advance to a subsequent hostname-forwarding proxy candidate
    // (e.g. PAC `DIRECT; PROXY host:port`). When no later proxy exists, `PRIVATE_BLOCKED`
    // terminates the request with 403; if a later proxy exists and fails, its transport error
    // surfaces (502) and invalidates any stale PAC cache.
    if (!allowBenchmarkIp && valid.every(r => isBenchmarkIp(r.address))) {
      throw Object.assign(privateBlockedError(), { fakeIpDirectOnly: true })
    }
    throw privateBlockedError()
  }
  const seen = new Set()
  const out = []
  for (const r of valid) {
    if (seen.has(r.address)) continue
    seen.add(r.address)
    out.push({ address: r.address, family: r.family || isIP(r.address) || 4 })
  }
  return out
}

async function resolvePinnedAddressesWithTimeout(host, dnsLookup, timeoutMs, options) {
  const cancelToken = options?.cancelToken
  cancelToken?.throwIfCanceled()
  let dnsTimer
  let offCancel
  return Promise.race([
    resolvePinnedDirectAddresses(host, dnsLookup, options),
    new Promise((_, reject) => {
      dnsTimer = setTimeout(() => reject(Object.assign(new Error('Connection timed out'), { code: 'ETIMEDOUT' })), Math.max(1, timeoutMs))
      dnsTimer.unref?.()
      offCancel = cancelToken?.onCancel(() => reject(requestCanceledError()))
    }),
  ]).finally(() => {
    if (dnsTimer !== undefined) clearTimeout(dnsTimer)
    offCancel?.()
  })
}

async function connectPinnedAddresses(addresses, targetPort, remainingMs, dial = net.connect, cancelToken = null) {
  cancelToken?.throwIfCanceled()
  if (remainingMs <= 0) throw new Error('Connection timed out')
  if (addresses.length === 1 && dial === net.connect) {
    return connectSocket({ host: addresses[0].address, port: targetPort, family: addresses[0].family }, remainingMs, false, cancelToken)
  }
  // Staggered Happy Eyeballs across ALL verified non-metadata addresses (both dual-stack
  // IPv6+IPv4 and multi-A/AAAA records) under the remaining unified `timeoutMs` deadline.
  const staggerMs = Math.min(250, Math.max(20, Math.floor(remainingMs / 4)))
  return new Promise((resolve, reject) => {
    if (cancelToken?.isCanceled()) {
      reject(requestCanceledError())
      return
    }
    let settled = false
    let nextIndex = 0
    let lastError = null
    let staggerTimer = null
    let offCancel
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
      offCancel?.()
      clearStagger()
      destroyPending()
      reject(new Error('Connection timed out'))
    }, remainingMs)
    overallTimer.unref?.()

    const finishReject = (error) => {
      if (settled) return
      settled = true
      clearTimeout(overallTimer)
      offCancel?.()
      clearStagger()
      destroyPending()
      reject(error ?? new Error('Connection failed'))
    }

    offCancel = cancelToken?.onCancel(() => finishReject(requestCanceledError()))

    const scheduleNext = () => {
      clearStagger()
      if (settled || cancelToken?.isCanceled() || nextIndex >= addresses.length) return
      staggerTimer = setTimeout(() => {
        staggerTimer = null
        startNext()
      }, staggerMs)
      staggerTimer.unref?.()
    }

    const startNext = () => {
      if (settled || cancelToken?.isCanceled() || nextIndex >= addresses.length) {
        if (!settled && pending.size === 0) {
          finishReject(cancelToken?.isCanceled() ? requestCanceledError() : lastError)
        }
        return
      }
      const addr = addresses[nextIndex++]
      const socket = dial({ host: addr.address, port: targetPort, family: addr.family })
      try {
        cancelToken?.trackPendingSocket(socket)
      } catch (error) {
        finishReject(error)
        return
      }
      pending.add(socket)
      const onError = (error) => {
        pending.delete(socket)
        socket.off('connect', onConnect)
        socket.destroy()
        if (settled) return
        if (cancelToken?.isCanceled()) {
          finishReject(requestCanceledError())
          return
        }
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
        if (settled || cancelToken?.isCanceled()) {
          socket.destroy()
          if (!settled) finishReject(requestCanceledError())
          return
        }
        settled = true
        clearTimeout(overallTimer)
        offCancel?.()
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

async function connectDirectPinned(targetHost, targetPort, timeoutMs, dnsLookup, dial = net.connect, { blockLoopback = false, blockPrivate = false, cancelToken = null } = {}) {
  cancelToken?.throwIfCanceled()
  const deadline = Date.now() + timeoutMs
  const addresses = await resolvePinnedAddressesWithTimeout(targetHost, dnsLookup, timeoutMs, {
    blockLoopback,
    blockPrivate,
    allowBenchmarkIp: false,
    cancelToken,
  })
  cancelToken?.throwIfCanceled()
  return connectPinnedAddresses(addresses, targetPort, deadline - Date.now(), dial, cancelToken)
}

function connectTlsOverSocket(rawSocket, targetHost, timeoutMs, cancelToken = null) {
  return new Promise((resolve, reject) => {
    if (cancelToken?.isCanceled()) {
      detachPreHandoffGuard(rawSocket)
      rawSocket.destroy()
      reject(requestCanceledError())
      return
    }
    try {
      assertPreHandoffHealthy(rawSocket)
    } catch (error) {
      detachPreHandoffGuard(rawSocket)
      rawSocket.destroy()
      reject(error)
      return
    }
    detachPreHandoffGuard(rawSocket)
    const tlsSocket = tls.connect(tlsTargetOptions(rawSocket, targetHost))
    try {
      cancelToken?.trackPendingSocket(tlsSocket)
    } catch (error) {
      tlsSocket.on('error', () => {})
      tlsSocket.destroy()
      rawSocket.destroy()
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      tlsSocket.on('error', () => {})
      tlsSocket.destroy()
      rawSocket.destroy()
      reject(new Error('TLS handshake timed out'))
    }, Math.max(1, timeoutMs))
    timer.unref?.()
    const offCancel = cancelToken?.onCancel(() => {
      cleanup()
      tlsSocket.on('error', () => {})
      tlsSocket.destroy()
      rawSocket.destroy()
      reject(requestCanceledError())
    })
    const onSecureConnect = () => {
      cleanup()
      if (cancelToken?.isCanceled()) {
        tlsSocket.destroy()
        rawSocket.destroy()
        reject(requestCanceledError())
        return
      }
      attachPreHandoffGuard(tlsSocket)
      tlsSocket.setNoDelay(true)
      resolve(tlsSocket)
    }
    const onError = (error) => {
      cleanup()
      tlsSocket.on('error', () => {})
      tlsSocket.destroy()
      rawSocket.destroy()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : error)
    }
    const onClose = () => {
      cleanup()
      tlsSocket.destroy()
      rawSocket.destroy()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : new Error('TLS socket closed before the handshake completed'))
    }
    function cleanup() {
      clearTimeout(timer)
      offCancel?.()
      tlsSocket.off('secureConnect', onSecureConnect)
      tlsSocket.off('error', onError)
      tlsSocket.off('close', onClose)
    }
    tlsSocket.once('secureConnect', onSecureConnect)
    tlsSocket.once('error', onError)
    tlsSocket.once('close', onClose)
  })
}

async function resolveProxyAddresses(candidate, timeoutMs, dnsLookup, { bridgePort = 0, bridgePorts = null, cancelToken = null } = {}) {
  cancelToken?.throwIfCanceled()
  const blockSelfLoop = bridgePorts
    ? bridgePorts.has(Number(candidate.port))
    : (bridgePort > 0 && Number(candidate.port) === bridgePort)
  return resolvePinnedAddressesWithTimeout(
    candidate.host,
    dnsLookup,
    timeoutMs,
    { blockLoopback: blockSelfLoop, cancelToken },
  )
}

async function connectProxySocket(candidate, proxyAddresses, timeoutMs, cancelToken = null) {
  cancelToken?.throwIfCanceled()
  const deadline = Date.now() + timeoutMs
  const rawSocket = await connectPinnedAddresses(proxyAddresses, candidate.port, deadline - Date.now(), net.connect, cancelToken)
  if (cancelToken?.isCanceled()) {
    detachPreHandoffGuard(rawSocket)
    rawSocket.destroy()
    throw requestCanceledError()
  }
  if (candidate.type !== 'https') return rawSocket
  const remainingMs = deadline - Date.now()
  if (remainingMs <= 0) {
    detachPreHandoffGuard(rawSocket)
    rawSocket.destroy()
    throw new Error('TLS handshake timed out')
  }
  return connectTlsOverSocket(rawSocket, candidate.host, remainingMs, cancelToken)
}

const DNS_NOT_FOUND_CODES = new Set(['ENOTFOUND', 'EAI_NONAME', 'ENODATA'])
const DNS_TIMEOUT_FALLBACK_CODES = new Set(['ETIMEDOUT', 'EAI_AGAIN', 'EAI_FAIL'])

// Validate target host before opening any connection to an upstream proxy:
// - Rejects literal or locally DNS-resolved metadata targets (and loopback targets when
//   `blockLoopback` is set) with 403 before dialing the proxy.
// - Returns verified pinned IP(s) when local DNS succeeds so strict fail-closed proxy hops
//   (untrusted Bot Browser guest HTTP/HTTPS and ALL guest SOCKS schemes, plus `socks5:`/`socks4:`)
//   pin the verified IP(s) and eliminate DNS-rebinding TOCTOU while keeping Host/SNI intact
//   inside the tunnel.
// - Remote-DNS-capable trusted hops (trusted desktop HTTP/HTTPS forward proxies per RFC 9110
//   §9.3.6, plus explicit trusted `socks5h:`/`socks4a:`/`socks:` and PAC SOCKS) cap the local
//   pre-check at `PROXY_LOCAL_DNS_TIMEOUT_MS`, reject any local metadata/loopback hit with 403,
//   and allow remote-DNS hostname forwarding (falling back only on explicit DNS timeout/transient
//   `ETIMEDOUT`/`EAI_AGAIN`/`EAI_FAIL` or not-found `ENOTFOUND`/`EAI_NONAME`/`ENODATA` codes)
//   so DNS-poisoned networks (Clash/Mihomo/Surge/V2Ray), Squid domain ACLs / `SSL_ports 443`,
//   and corporate proxy-only-DNS (#3548) keep working.
// - Strict fail-closed hops (untrusted Bot Browser `guestServer` across HTTP/HTTPS and ALL SOCKS
//   schemes, plus `socks5:`/`socks4:`) use the full `timeoutMs` budget and fail closed on DNS
//   errors (including empty/NXDOMAIN/ENODATA/timeout) so attacker-controlled DNS cannot force
//   unpinned hostname forwarding to an upstream proxy and slow (>1s) legitimate DNS does not
//   spuriously 502 (matches `ds-bot/src/host/browser/proxy.js`).
async function resolveTargetForProxy(rawTargetHost, dnsLookup, timeoutMs, {
  blockLoopback = false,
  blockPrivate = false,
  allowBenchmarkIp = false,
  allowTimeoutFallback = false,
  allowNotFoundFallback = false,
  cancelToken = null,
} = {}) {
  cancelToken?.throwIfCanceled()
  const bare = stripBrackets(rawTargetHost)
  if (!bare || isMetadataHost(bare)) throw metadataBlockedError()
  if (blockLoopback && isLoopbackHost(bare)) throw loopbackBlockedError()
  if (blockPrivate && isPrivateHostOrIp(bare, { allowBenchmarkIp: false })) throw privateBlockedError()
  const family = isIP(bare)
  if (family !== 0) {
    return { pinnedAddresses: [{ address: bare, family }], pinnedHost: bare, isLiteralIp: true }
  }
  const dnsBudgetMs = allowTimeoutFallback
    ? Math.min(Math.max(1, Math.floor(timeoutMs / 2)), PROXY_LOCAL_DNS_TIMEOUT_MS)
    : Math.max(1, timeoutMs)
  try {
    const addresses = await resolvePinnedAddressesWithTimeout(rawTargetHost, dnsLookup, dnsBudgetMs, {
      blockLoopback,
      blockPrivate,
      allowBenchmarkIp,
      cancelToken,
    })
    return { pinnedAddresses: addresses, pinnedHost: addresses[0].address, isLiteralIp: false }
  } catch (error) {
    if (isSecurityBlockedError(error) || isCanceledError(error) || cancelToken?.isCanceled()) {
      throw isSecurityBlockedError(error) ? error : requestCanceledError()
    }
    if (allowTimeoutFallback && DNS_TIMEOUT_FALLBACK_CODES.has(error?.code)) {
      return { pinnedAddresses: null, pinnedHost: null, isLiteralIp: false }
    }
    if (allowNotFoundFallback && DNS_NOT_FOUND_CODES.has(error?.code)) {
      return { pinnedAddresses: null, pinnedHost: null, isLiteralIp: false }
    }
    throw error
  }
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
function readExact(socket, count, timeoutMs, cancelToken = null) {
  return new Promise((resolve, reject) => {
    if (cancelToken?.isCanceled()) {
      reject(requestCanceledError())
      return
    }
    let settled = false
    let buffered = Buffer.alloc(0)
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('Proxy handshake timed out'))
    }, timeoutMs)
    timer.unref?.()
    const offCancel = cancelToken?.onCancel(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(requestCanceledError())
    })
    const drain = () => {
      if (settled) return
      let chunk
      while (buffered.length < count && (chunk = socket.read(count - buffered.length)) !== null) {
        buffered = Buffer.concat([buffered, chunk])
      }
      if (buffered.length >= count) {
        settled = true
        cleanup()
        resolve(buffered)
      }
    }
    const onError = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : error)
    }
    const onClose = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : new Error('Proxy connection closed during handshake'))
    }
    const onEnd = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : new Error('Proxy connection closed during handshake'))
    }
    function cleanup() {
      clearTimeout(timer)
      offCancel?.()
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
    if (!settled && (socket.destroyed || socket.readableEnded)) {
      settled = true
      cleanup()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : new Error('Proxy connection closed during handshake'))
    }
  })
}

// Reads one byte at a time in paused mode into a preallocated growing buffer (avoiding
// O(H^2) Buffer.concat copies while never pulling a single byte of the tunneled protocol
// out of the socket's internal buffer and never touching socket.unshift()).
function readHeaderBlock(socket, timeoutMs, cancelToken = null) {
  return new Promise((resolve, reject) => {
    if (cancelToken?.isCanceled()) {
      reject(requestCanceledError())
      return
    }
    let settled = false
    let buf = Buffer.allocUnsafe(2048)
    let len = 0
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('Upstream proxy CONNECT timed out'))
    }, timeoutMs)
    timer.unref?.()
    const offCancel = cancelToken?.onCancel(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(requestCanceledError())
    })
    const drain = () => {
      if (settled) return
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
          settled = true
          cleanup()
          resolve({ headerText: buf.subarray(0, len - 4).toString('latin1') })
          return
        }
        if (len > MAX_UPSTREAM_HEADER_BYTES) {
          settled = true
          cleanup()
          reject(new Error('Upstream proxy response headers too large'))
          return
        }
      }
    }
    const onError = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : error)
    }
    const onClose = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : new Error('Upstream proxy closed before CONNECT completed'))
    }
    const onEnd = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : new Error('Upstream proxy closed before CONNECT completed'))
    }
    function cleanup() {
      clearTimeout(timer)
      offCancel?.()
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
    if (!settled && (socket.destroyed || socket.readableEnded)) {
      settled = true
      cleanup()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : new Error('Upstream proxy closed before CONNECT completed'))
    }
  })
}

function connectSocket(options, timeoutMs, useTls = false, cancelToken = null) {
  return new Promise((resolve, reject) => {
    if (cancelToken?.isCanceled()) {
      reject(requestCanceledError())
      return
    }
    const socket = useTls ? tls.connect(options) : net.connect(options)
    try {
      cancelToken?.trackPendingSocket(socket)
    } catch (error) {
      reject(error)
      return
    }
    const event = useTls ? 'secureConnect' : 'connect'
    const timer = setTimeout(() => {
      cleanup()
      socket.on('error', () => {})
      socket.destroy()
      reject(new Error('Connection timed out'))
    }, timeoutMs)
    timer.unref?.()
    const offCancel = cancelToken?.onCancel(() => {
      cleanup()
      socket.on('error', () => {})
      socket.destroy()
      reject(requestCanceledError())
    })
    const onConnect = () => {
      cleanup()
      if (cancelToken?.isCanceled()) {
        socket.destroy()
        reject(requestCanceledError())
        return
      }
      attachPreHandoffGuard(socket)
      socket.setNoDelay(true)
      resolve(socket)
    }
    const onError = (error) => {
      cleanup()
      socket.on('error', () => {})
      socket.destroy()
      reject(cancelToken?.isCanceled() ? requestCanceledError() : error)
    }
    function cleanup() {
      clearTimeout(timer)
      offCancel?.()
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

async function dialHttpConnect(candidate, targetHost, targetPort, timeoutMs, dnsLookup, {
  blockLoopback = false,
  blockPrivate = false,
  bridgePort = 0,
  bridgePorts = null,
  strictHttpProxy = false,
  resolvedTarget = null,
  proxyAddresses = null,
  cancelToken = null,
} = {}) {
  cancelToken?.throwIfCanceled()
  const deadline = Date.now() + timeoutMs
  const targetInfo = resolvedTarget ?? await resolveTargetForProxy(targetHost, dnsLookup, timeoutMs, {
    blockLoopback,
    blockPrivate,
    allowBenchmarkIp: blockPrivate && !strictHttpProxy,
    allowTimeoutFallback: !strictHttpProxy,
    allowNotFoundFallback: !strictHttpProxy,
    cancelToken,
  })
  cancelToken?.throwIfCanceled()
  if (strictHttpProxy && !targetInfo.pinnedAddresses?.length) {
    throw Object.assign(new Error(`DNS lookup returned no records for ${stripBrackets(targetHost)}`), { code: 'ENOTFOUND' })
  }
  // Trust boundary:
  // - Untrusted Bot Browser guest traffic (`guestServer`, `strictHttpProxy: true`) and all
  //   `direct` hops enforce strict single-lookup IP pinning (`CONNECT <pinned-ip>:<port>`)
  //   with zero remote-DNS fallback so attacker DNS cannot rebind to metadata/loopback.
  // - Trusted desktop/Host/updater traffic (`bridgePort`, `strictHttpProxy: false`) talking
  //   to a user-configured upstream HTTP/HTTPS proxy runs the bounded `resolveTargetForProxy`
  //   pre-check to reject local metadata/loopback hits (403), then forwards `[targetHost]`
  //   (consistent with `dialSocks5`/`dialSocks4` remote-DNS schemes) so DNS-poisoned networks
  //   (GFW/Clash/Mihomo/Surge/V2Ray), Squid domain ACLs, and corporate proxy-only-DNS (#3548)
  //   continue working without breaking on poisoned local IPs.
  const targetHosts = (strictHttpProxy && targetInfo.pinnedAddresses?.length)
    ? targetInfo.pinnedAddresses.map(entry => entry.address)
    : [targetHost]
  const proxyDnsTimeoutMs = deadline - Date.now()
  if (proxyDnsTimeoutMs <= 0) throw new Error('Connection timed out')
  const resolvedProxyAddresses = proxyAddresses
    ?? await resolveProxyAddresses(candidate, proxyDnsTimeoutMs, dnsLookup, { bridgePort, bridgePorts, cancelToken })
  let lastError
  for (let i = 0; i < targetHosts.length; i += 1) {
    cancelToken?.throwIfCanceled()
    const dialTargetHost = targetHosts[i]
    const setupRemainingMs = deadline - Date.now()
    if (setupRemainingMs <= 0) {
      lastError ??= new Error('Connection timed out')
      break
    }
    // Budget proxy TCP/TLS setup against the full remaining candidate deadline so
    // multi-address DNS records never cut proxy connection setup short; proxy TCP/TLS
    // failure means the upstream proxy itself is unreachable and ends this candidate.
    const socket = await connectProxySocket(candidate, resolvedProxyAddresses, setupRemainingMs, cancelToken)
    try {
      cancelToken?.throwIfCanceled()
      const destRemainingTotal = deadline - Date.now()
      if (destRemainingTotal <= 0) throw new Error('Upstream proxy CONNECT timed out')
      const remainingAttempts = targetHosts.length - i
      const headerTimeoutMs = remainingAttempts > 1
        ? Math.max(1, Math.floor(destRemainingTotal / remainingAttempts))
        : destRemainingTotal
      const authority = `${formatHost(dialTargetHost)}:${String(targetPort)}`
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
      const auth = basicAuthHeader(candidate.username, candidate.password)
      if (auth) lines.push(`Proxy-Authorization: ${auth}`)
      lines.push('Proxy-Connection: Keep-Alive', '', '')
      socket.write(lines.join('\r\n'))
      const { headerText } = await readHeaderBlock(socket, headerTimeoutMs, cancelToken)
      cancelToken?.throwIfCanceled()
      const statusLine = headerText.split('\r\n')[0] ?? ''
      const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/u)
      const status = match ? Number(match[1]) : 0
      if (status < 200 || status >= 300) {
        throw Object.assign(
          new Error(`Upstream proxy rejected CONNECT with HTTP ${String(status)}`),
          { proxyConnectStatus: status },
        )
      }
      return { socket }
    } catch (error) {
      socket.destroy()
      if (isCanceledError(error) || cancelToken?.isCanceled()) {
        throw requestCanceledError()
      }
      if (error?.proxyConnectStatus === 407 || error?.proxyConnectStatus === 405 || error?.proxyConnectStatus === 501) {
        throw error
      }
      lastError = error
    }
  }
  cancelToken?.throwIfCanceled()
  throw lastError ?? new Error('Connection timed out')
}

async function dialSocks5(candidate, targetHost, targetPort, timeoutMs, dnsLookup, {
  blockLoopback = false,
  blockPrivate = false,
  bridgePort = 0,
  bridgePorts = null,
  strictHttpProxy = false,
  cancelToken = null,
} = {}) {
  cancelToken?.throwIfCanceled()
  const deadline = Date.now() + timeoutMs
  const preferRemoteDns = !strictHttpProxy && (candidate.protocol === 'socks5h:' || candidate.protocol === 'socks:' || !candidate.protocol)
  const targetInfo = await resolveTargetForProxy(targetHost, dnsLookup, timeoutMs, {
    blockLoopback,
    blockPrivate,
    allowBenchmarkIp: blockPrivate && preferRemoteDns,
    allowTimeoutFallback: preferRemoteDns,
    allowNotFoundFallback: preferRemoteDns,
    cancelToken,
  })
  cancelToken?.throwIfCanceled()
  if (strictHttpProxy && !targetInfo.pinnedAddresses?.length) {
    throw Object.assign(new Error(`DNS lookup returned no records for ${stripBrackets(targetHost)}`), { code: 'ENOTFOUND' })
  }
  const targetHosts = (!preferRemoteDns && targetInfo.pinnedAddresses?.length)
    ? targetInfo.pinnedAddresses.map(entry => entry.address)
    : [targetHost]
  const proxyDnsTimeoutMs = deadline - Date.now()
  if (proxyDnsTimeoutMs <= 0) throw new Error('Connection timed out')
  const proxyAddresses = await resolveProxyAddresses(candidate, proxyDnsTimeoutMs, dnsLookup, { bridgePort, bridgePorts, cancelToken })
  let lastError
  for (let i = 0; i < targetHosts.length; i += 1) {
    cancelToken?.throwIfCanceled()
    const dialTargetHost = targetHosts[i]
    const setupRemainingMs = deadline - Date.now()
    if (setupRemainingMs <= 0) {
      lastError ??= new Error('Connection timed out')
      break
    }
    // Budget proxy connect + SOCKS5 greeting/auth against the full remaining candidate
    // deadline so multi-address DNS never cuts proxy setup short; failures before auth
    // completes are terminal for this candidate.
    const socket = await connectProxySocket(candidate, proxyAddresses, setupRemainingMs, cancelToken)
    let authCompleted = false
    try {
      cancelToken?.throwIfCanceled()
      const setupBudget = () => {
        const left = deadline - Date.now()
        if (left <= 0) throw new Error('Proxy handshake timed out')
        return left
      }
      const hasAuth = Boolean(candidate.username || candidate.password)
      socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))
      const greeting = await readExact(socket, 2, setupBudget(), cancelToken)
      if (greeting[0] !== 0x05) throw new Error('Invalid SOCKS5 greeting version')
      const method = greeting[1]
      if (method === 0x02) {
        if (!hasAuth) throw new Error('SOCKS5 proxy requires authentication')
        const userBuf = Buffer.from(candidate.username, 'utf8')
        const passBuf = Buffer.from(candidate.password, 'utf8')
        if (userBuf.length > 255 || passBuf.length > 255) throw new Error('SOCKS5 credentials exceed 255 bytes')
        socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]))
        const authReply = await readExact(socket, 2, setupBudget(), cancelToken)
        if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw new Error('SOCKS5 authentication failed')
      } else if (method !== 0x00) {
        throw new Error(`SOCKS5 proxy selected unsupported auth method ${String(method)}`)
      }
      authCompleted = true
      cancelToken?.throwIfCanceled()

      // Slice only the time remaining AFTER proxy setup among remaining destination attempts.
      const destRemainingTotal = deadline - Date.now()
      if (destRemainingTotal <= 0) throw new Error('Proxy handshake timed out')
      const remainingAttempts = targetHosts.length - i
      const destSliceMs = remainingAttempts > 1
        ? Math.max(1, Math.floor(destRemainingTotal / remainingAttempts))
        : destRemainingTotal
      const destDeadline = Date.now() + destSliceMs
      const destBudget = () => {
        const left = destDeadline - Date.now()
        if (left <= 0) throw new Error('Proxy handshake timed out')
        return left
      }
      const bareHost = stripBrackets(dialTargetHost)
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

      const headReply = await readExact(socket, 4, destBudget(), cancelToken)
      if (headReply[0] !== 0x05 || headReply[1] !== 0x00) {
        throw new Error(`SOCKS5 CONNECT failed with code ${String(headReply[1])}`)
      }
      const atyp = headReply[3]
      let remaining = 0
      if (atyp === 0x01) remaining = 4 + 2
      else if (atyp === 0x04) remaining = 16 + 2
      else if (atyp === 0x03) {
        const lenReply = await readExact(socket, 1, destBudget(), cancelToken)
        remaining = lenReply[0] + 2
      } else {
        throw new Error(`Unsupported SOCKS5 address type ${String(atyp)}`)
      }
      await readExact(socket, remaining, destBudget(), cancelToken)
      cancelToken?.throwIfCanceled()
      return { socket }
    } catch (error) {
      socket.destroy()
      if (isCanceledError(error) || cancelToken?.isCanceled()) throw requestCanceledError()
      if (!authCompleted) throw error
      lastError = error
    }
  }
  cancelToken?.throwIfCanceled()
  throw lastError ?? new Error('Connection timed out')
}

async function dialSocks4(candidate, targetHost, targetPort, timeoutMs, dnsLookup, {
  blockLoopback = false,
  blockPrivate = false,
  bridgePort = 0,
  bridgePorts = null,
  strictHttpProxy = false,
  cancelToken = null,
} = {}) {
  cancelToken?.throwIfCanceled()
  const deadline = Date.now() + timeoutMs
  const allowRemoteDns = !strictHttpProxy && (candidate.protocol === 'socks4a:' || !candidate.protocol)
  const targetInfo = await resolveTargetForProxy(targetHost, dnsLookup, timeoutMs, {
    blockLoopback,
    blockPrivate,
    allowBenchmarkIp: blockPrivate && allowRemoteDns,
    allowTimeoutFallback: allowRemoteDns,
    allowNotFoundFallback: allowRemoteDns,
    cancelToken,
  })
  cancelToken?.throwIfCanceled()
  const bareHost = stripBrackets(targetHost)
  const ipv4Targets = (targetInfo.pinnedAddresses ?? [])
    .filter(entry => isIP(entry.address) === 4)
    .map(entry => entry.address)
  if (!allowRemoteDns && ipv4Targets.length === 0) {
    throw new Error('SOCKS4 requires an IPv4 target address')
  }
  const useSocks4a = allowRemoteDns && isIP(bareHost) !== 4
  const targetHosts = !allowRemoteDns ? ipv4Targets : [bareHost]
  const proxyDnsTimeoutMs = deadline - Date.now()
  if (proxyDnsTimeoutMs <= 0) throw new Error('Connection timed out')
  const proxyAddresses = await resolveProxyAddresses(candidate, proxyDnsTimeoutMs, dnsLookup, { bridgePort, bridgePorts, cancelToken })
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(targetPort, 0)
  const userBuf = Buffer.from(candidate.username || '', 'utf8')
  let lastError
  for (let i = 0; i < targetHosts.length; i += 1) {
    cancelToken?.throwIfCanceled()
    const dialTargetHost = targetHosts[i]
    const setupRemainingMs = deadline - Date.now()
    if (setupRemainingMs <= 0) {
      lastError ??= new Error('Connection timed out')
      break
    }
    // Budget proxy connect against the full remaining candidate deadline; slice only the
    // destination-specific SOCKS4 reply timeout across remaining IPv4 targets.
    const socket = await connectProxySocket(candidate, proxyAddresses, setupRemainingMs, cancelToken)
    try {
      cancelToken?.throwIfCanceled()
      const destRemainingTotal = deadline - Date.now()
      if (destRemainingTotal <= 0) throw new Error('Proxy handshake timed out')
      const remainingAttempts = targetHosts.length - i
      const replyTimeoutMs = remainingAttempts > 1
        ? Math.max(1, Math.floor(destRemainingTotal / remainingAttempts))
        : destRemainingTotal
      const payload = useSocks4a
        // SOCKS4a remote DNS resolution (after local metadata/loopback check passed).
        ? Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, Buffer.from([0x00, 0x00, 0x00, 0x01]), userBuf, Buffer.from([0x00]), Buffer.from(dialTargetHost, 'utf8'), Buffer.from([0x00])])
        : Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, Buffer.from(dialTargetHost.split('.').map(Number)), userBuf, Buffer.from([0x00])])
      socket.write(payload)
      const reply = await readExact(socket, 8, replyTimeoutMs, cancelToken)
      cancelToken?.throwIfCanceled()
      if (reply[0] !== 0x00 || reply[1] !== 0x5a) throw new Error(`SOCKS4 CONNECT failed with code ${String(reply[1])}`)
      return { socket }
    } catch (error) {
      socket.destroy()
      if (isCanceledError(error) || cancelToken?.isCanceled()) throw requestCanceledError()
      lastError = error
    }
  }
  cancelToken?.throwIfCanceled()
  throw lastError ?? new Error('Connection timed out')
}

async function dialCandidate(candidate, targetHost, targetPort, timeoutMs, dnsLookup, dial = net.connect, options = {}) {
  options.cancelToken?.throwIfCanceled()
  if (candidate.type === 'direct') {
    const socket = await connectDirectPinned(targetHost, targetPort, timeoutMs, dnsLookup, dial, options)
    return { socket }
  }
  if (candidate.type === 'http' || candidate.type === 'https') {
    return dialHttpConnect(candidate, targetHost, targetPort, timeoutMs, dnsLookup, options)
  }
  if (candidate.type === 'socks5') {
    return dialSocks5(candidate, targetHost, targetPort, timeoutMs, dnsLookup, options)
  }
  if (candidate.type === 'socks4') {
    return dialSocks4(candidate, targetHost, targetPort, timeoutMs, dnsLookup, options)
  }
  throw new Error(`Unsupported proxy candidate type: ${String(candidate.type)}`)
}

async function dialWithFallback(candidates, targetHost, targetPort, timeoutMs, dnsLookup, dial = net.connect, options = {}) {
  let lastError
  for (const candidate of candidates) {
    options.cancelToken?.throwIfCanceled()
    try {
      return await dialCandidate(candidate, targetHost, targetPort, timeoutMs, dnsLookup, dial, options)
    } catch (error) {
      if (isCanceledError(error) || options.cancelToken?.isCanceled()) {
        throw requestCanceledError()
      }
      if (isSecurityBlockedError(error)) {
        if (error.fakeIpDirectOnly && !options.strictHttpProxy) {
          if (!lastError || isSecurityBlockedError(lastError)) lastError = error
          continue
        }
        throw error
      }
      lastError = error
    }
  }
  options.cancelToken?.throwIfCanceled()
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
    || msg === 'Target hostname exceeds SOCKS5 limit'
    || msg === 'SOCKS4 requires an IPv4 target address') {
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
 *   allowGuestLoopbackTargets?: boolean,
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
  clientDrainTimeoutMs = CLIENT_FIN_DRAIN_TIMEOUT_MS,
  allowLoopbackTargets = false,
  allowGuestLoopbackTargets = false,
  log = console,
  badGatewayLogWindowMs = 60_000,
  now = Date.now,
} = {}) {
  const effectiveHeadersTimeoutMs = Number.isFinite(headersTimeoutMs) && headersTimeoutMs > 0
    ? headersTimeoutMs
    : 0
  const effectiveClientDrainTimeoutMs = Number.isFinite(clientDrainTimeoutMs) && clientDrainTimeoutMs > 0
    ? clientDrainTimeoutMs
    : CLIENT_FIN_DRAIN_TIMEOUT_MS
  const secret = randomBytes(24).toString('hex')
  const expectedAuth = `Basic ${Buffer.from(`dsbot:${secret}`).toString('base64')}`
  const publicSecret = randomBytes(24).toString('hex')
  const expectedPublicAuth = `Basic ${Buffer.from(`dsbot-public:${publicSecret}`).toString('base64')}`
  const guestSecret = randomBytes(24).toString('hex')
  const expectedGuestAuth = `Basic ${Buffer.from(`dsbot:${guestSecret}`).toString('base64')}`
  const activeSockets = new Set()
  const activeDispatchers = new Set()
  const activeRequestCancels = new Set()
  let bridgePort = 0
  let guestPort = 0
  const bridgePorts = new Set()
  const isSelfBridgePort = port => bridgePorts.has(Number(port))
  let closed = false

  const trackSocket = (socket) => {
    if (activeSockets.has(socket)) return socket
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

  const createRequestCancelScope = () => {
    const cancelToken = createCancelToken(trackSocket)
    if (closed) {
      cancelToken.cancel()
      return { cancelToken, release: () => {} }
    }
    activeRequestCancels.add(cancelToken.cancel)
    return {
      cancelToken,
      release: () => {
        activeRequestCancels.delete(cancelToken.cancel)
        cancelToken.release()
      },
    }
  }

  const isAuthorized = (req, expected = expectedAuth) => safeEqual(req.headers['proxy-authorization'] ?? '', expected)

  const isSelfProxy = (candidate) => candidate.type !== 'direct'
    && isLoopbackHost(candidate.host)
    && isSelfBridgePort(candidate.port)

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

  const resolveCandidates = async (targetUrl, targetHost, targetPort, protocol, { allowLoopback = allowLoopbackTargets } = {}) => {
    const prefs = getPrefs?.() ?? { mode: 'system', url: '', bypass: '' }
    if (prefs.mode === 'direct') return [{ type: 'direct' }]
    if (prefs.mode === 'custom') {
      if (matchesBypass(targetHost, targetPort, prefs.bypass, { bypassLoopback: !allowLoopback })) {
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
        if (matchesBypass(targetHost, targetPort, envProxy.noProxy, { bypassLoopback: !allowLoopback })) {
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

  const handleHttpRequest = (req, res, { expectContinue = false, strictHttpProxy = false } = {}) => {
    if (closed) { res.writeHead(503, { connection: 'close' }).end(); return }
    if (!isAuthorized(req, strictHttpProxy ? expectedGuestAuth : expectedAuth)) {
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
    const allowLoopback = strictHttpProxy ? allowGuestLoopbackTargets : allowLoopbackTargets
    if (isMetadataHost(targetHost)) {
      res.writeHead(403, { connection: 'close' }).end('Metadata target refused')
      return
    }
    if (isLoopbackHost(targetHost) && (isSelfBridgePort(targetPort) || !allowLoopback)) {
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

    const { cancelToken, release: releaseCancelScope } = createRequestCancelScope()
    const onClientSocketClose = () => {
      if (!req.complete && !uploadFinished) {
        uploadFailed = true
        cancelToken.cancel()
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
      cancelToken.cancel()
      destroyUpstream()
      if (!res.destroyed) res.destroy()
    })
    req.once('close', () => {
      if (!req.complete && !uploadFinished) {
        uploadFailed = true
        cancelToken.cancel()
        destroyUpstream()
      }
    })
    res.on('close', () => {
      if (!res.writableFinished) {
        aborted = true
        cancelToken.cancel()
        destroyUpstream()
      }
    })

    void (async () => {
      const candidates = await resolveCandidates(target.href, targetHost, targetPort, target.protocol, { allowLoopback })
      if (closed || aborted || res.destroyed || cancelToken.isCanceled()) {
        releaseCancelScope()
        return
      }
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

      const blockLoopback = !allowLoopback || isSelfBridgePort(targetPort)
      const dialOptions = { blockLoopback, bridgePort, bridgePorts, strictHttpProxy, cancelToken }
      let lastError
      try {
        for (const candidate of candidates) {
          if (closed || aborted || res.destroyed || cancelToken.isCanceled()) return
          try {
            if (candidate.type === 'direct') {
              const socket = await connectDirectPinned(rawTargetHost, targetPort, timeoutMs, dnsLookup, dialDirect, dialOptions)
              if (closed || aborted || res.destroyed || cancelToken.isCanceled()) { detachPreHandoffGuard(socket); socket.destroy(); return }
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
              const candidateDeadline = Date.now() + timeoutMs
              const resolvedTarget = await resolveTargetForProxy(rawTargetHost, dnsLookup, timeoutMs, {
                ...dialOptions,
                allowTimeoutFallback: !strictHttpProxy,
                allowNotFoundFallback: !strictHttpProxy,
              })
              if (closed || aborted || res.destroyed || cancelToken.isCanceled()) return
              const remainingProxyMs = candidateDeadline - Date.now()
              if (remainingProxyMs <= 0) throw new Error('Connection timed out')
              const proxyAddresses = await resolveProxyAddresses(candidate, remainingProxyMs, dnsLookup, { bridgePort, bridgePorts, cancelToken })
              if (closed || aborted || res.destroyed || cancelToken.isCanceled()) return
              // Trust boundary:
              // - Untrusted Bot Browser guests (`strictHttpProxy: true`) pin locally-resolved
              //   hostnames via IP-pinned CONNECT so the upstream HTTP/HTTPS proxy cannot
              //   re-resolve DNS into cloud metadata or blocked loopback while preserving the
              //   original Host header (and intentionally never falling back to RFC 9112 §3.2.2
              //   absolute-form Host-rewriting when CONNECT is refused).
              // - Trusted desktop traffic (`strictHttpProxy: false`) keeps the bounded
              //   `resolveTargetForProxy` local metadata/loopback pre-check above and forwards
              //   via standard absolute-form HTTP so RFC forward proxies (e.g. Squid/Tinyproxy
              //   `SSL_ports 443`) and DNS-poisoned/rule-based proxies (Clash/Mihomo/Surge/V2Ray)
              //   keep working.
              if (strictHttpProxy && !resolvedTarget.isLiteralIp && resolvedTarget.pinnedAddresses?.length) {
                const connectBudgetMs = candidateDeadline - Date.now()
                if (connectBudgetMs <= 0) throw new Error('Connection timed out')
                const { socket } = await dialHttpConnect(candidate, rawTargetHost, targetPort, connectBudgetMs, dnsLookup, {
                  ...dialOptions,
                  resolvedTarget,
                  proxyAddresses,
                })
                if (closed || aborted || res.destroyed || cancelToken.isCanceled()) { detachPreHandoffGuard(socket); socket.destroy(); return }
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
              }
              if (strictHttpProxy && !resolvedTarget.isLiteralIp) {
                throw Object.assign(new Error(`DNS lookup returned no records for ${stripBrackets(rawTargetHost)}`), { code: 'ENOTFOUND' })
              }
              const forwardBudgetMs = candidateDeadline - Date.now()
              if (forwardBudgetMs <= 0) throw new Error('Connection timed out')
              const useTls = candidate.type === 'https'
              const socket = await connectProxySocket(candidate, proxyAddresses, forwardBudgetMs, cancelToken)
              if (closed || aborted || res.destroyed || cancelToken.isCanceled()) { detachPreHandoffGuard(socket); socket.destroy(); return }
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
            const { socket } = await dialCandidate(candidate, rawTargetHost, targetPort, timeoutMs, dnsLookup, dialDirect, dialOptions)
            if (closed || aborted || res.destroyed || cancelToken.isCanceled()) { detachPreHandoffGuard(socket); socket.destroy(); return }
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
            if (isCanceledError(error) || closed || aborted || res.destroyed || cancelToken.isCanceled()) return
            if (isSecurityBlockedError(error)) throw error
            lastError = error
          }
        }
      } finally {
        releaseCancelScope()
      }
      if (closed || aborted || res.destroyed || cancelToken.isCanceled()) { destroyUpstream(); return }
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
        const statusCode = upRes.statusCode
        if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 999) {
          // Node's HTTP parser accepts malformed `HTTP/1.1 000`-`099` status lines while
          // ServerResponse.writeHead rejects them; fail closed instead of throwing from this
          // event callback (which is outside the async request chain).
          upRes.on('error', () => {})
          upRes.resume()
          destroyUpstream()
          if (!expectContinue && !req.complete) req.resume()
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(502, { connection: 'close' }).end('Bad Gateway')
          }
          return
        }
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
        upRes.on('close', () => {
          if (upRes.complete) return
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
      releaseCancelScope()
      destroyUpstream()
      if (isCanceledError(error) || closed || aborted || res.destroyed) return
      if (isSecurityBlockedError(error)) {
        if (!responseReceived && !res.headersSent && !res.destroyed) {
          const reason = error.code === 'LOOPBACK_BLOCKED' ? 'Loopback target refused' : 'Metadata target refused'
          res.writeHead(403, { connection: 'close' }).end(reason)
        } else if (!responseFinished && !res.destroyed) {
          res.destroy()
        }
        return
      }
      if (!responseReceived && !res.headersSent && !res.destroyed) sendBadGateway(error)
      else if (!responseFinished && !res.destroyed) res.destroy()
    })
  }

  const server = http.createServer((req, res) => handleHttpRequest(req, res, { expectContinue: false, strictHttpProxy: false }))
  server.on('checkContinue', (req, res) => handleHttpRequest(req, res, { expectContinue: true, strictHttpProxy: false }))
  const guestServer = http.createServer((req, res) => handleHttpRequest(req, res, { expectContinue: false, strictHttpProxy: true }))
  guestServer.on('checkContinue', (req, res) => handleHttpRequest(req, res, { expectContinue: true, strictHttpProxy: true }))

  const endConnectWithError = (socket, responseText) => {
    if (socket.destroyed) return
    // Ensure a paused socket never stalls on unread trailing bytes, then destroy after
    // flushing the error response so half-open CONNECT sockets (allowHalfOpen: true) close cleanly.
    socket.resume()
    if (!socket.writable || socket.writableEnded) {
      socket.destroy()
      return
    }
    socket.end(responseText, () => {
      if (!socket.destroyed) socket.destroy()
    })
  }

  const attachConnectHandler = (targetServer, { strictHttpProxy }) => targetServer.on('connect', (req, clientSocket, head) => {
    trackSocket(clientSocket)
    clientSocket.on('error', () => { clientSocket.destroy() })
    if (closed) {
      endConnectWithError(clientSocket, 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    const isPublicOnly = !strictHttpProxy && isAuthorized(req, expectedPublicAuth)
    if (!isPublicOnly && !isAuthorized(req, strictHttpProxy ? expectedGuestAuth : expectedAuth)) {
      endConnectWithError(clientSocket, 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="DS Bot"\r\nConnection: close\r\n\r\n')
      return
    }
    const authority = parseConnectAuthority(req.url)
    if (!authority) {
      endConnectWithError(clientSocket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    const rawConnectMatch = String(req.url ?? '').trim().match(/^(\[[^\]]+\]|[^:]+):\d+$/)
    // Only preserve rawConnectHost (e.g. a trailing FQDN dot) for non-IP hostnames;
    // literal IPs (including non-canonical IPv4 like 0x08080808 or 127.1) must use the
    // canonicalized authority.host so isIP() recognizes them without spurious DNS lookups.
    const connectTargetHost = (isIP(authority.host) === 0 && rawConnectMatch)
      ? rawConnectMatch[1].replace(/^\[|\]$/g, '')
      : authority.host
    const allowLoopback = isPublicOnly ? false : (strictHttpProxy ? allowGuestLoopbackTargets : allowLoopbackTargets)
    if (isMetadataHost(authority.host)) {
      endConnectWithError(clientSocket, CONNECT_SSRF_FORBIDDEN_RESPONSE)
      return
    }
    if (isLoopbackHost(authority.host) && (isSelfBridgePort(authority.port) || !allowLoopback)) {
      endConnectWithError(clientSocket, CONNECT_SSRF_FORBIDDEN_RESPONSE)
      return
    }
    if (isPublicOnly && isPrivateHostOrIp(authority.host, { allowBenchmarkIp: false })) {
      endConnectWithError(clientSocket, CONNECT_SSRF_FORBIDDEN_RESPONSE)
      return
    }
    if (head && head.length > MAX_CONNECT_EARLY_DATA_BYTES) {
      endConnectWithError(clientSocket, 'HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n')
      return
    }

    const earlyChunks = []
    let earlyBytes = head?.length ?? 0
    let earlyOverflow = false
    let earlyListenerAttached = false
    const { cancelToken, release: releaseCancelScope } = createRequestCancelScope()
    const clearEarlyChunks = () => {
      earlyChunks.length = 0
      earlyBytes = 0
    }
    const detachEarlyHandlers = ({ pause = false } = {}) => {
      if (earlyListenerAttached) {
        earlyListenerAttached = false
        if (pause && !clientSocket.destroyed) clientSocket.pause()
        clientSocket.off('data', onEarlyData)
      }
      clientSocket.off('end', onClientAbort)
      clientSocket.off('close', onClientAbort)
      clientSocket.off('error', onClientAbort)
      releaseCancelScope()
    }
    const onClientAbort = () => {
      cancelToken.cancel()
      detachEarlyHandlers()
      clearEarlyChunks()
      if (!clientSocket.destroyed) clientSocket.destroy()
    }
    const onEarlyData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      earlyBytes += buf.length
      if (earlyBytes > MAX_CONNECT_EARLY_DATA_BYTES) {
        earlyOverflow = true
        cancelToken.cancel()
        detachEarlyHandlers()
        clearEarlyChunks()
        endConnectWithError(clientSocket, 'HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n')
        return
      }
      earlyChunks.push(buf)
    }
    clientSocket.once('end', onClientAbort)
    clientSocket.once('close', onClientAbort)
    clientSocket.once('error', onClientAbort)
    // Consume and bound-buffer any early tunnel bytes written before 200 Connection Established
    // so a client FIN after early data immediately triggers 'end' and cancels in-flight proxy dials.
    earlyListenerAttached = true
    clientSocket.on('data', onEarlyData)
    if (earlyOverflow || clientSocket.destroyed || clientSocket.readableEnded || closed) {
      cancelToken.cancel()
      detachEarlyHandlers()
      clearEarlyChunks()
      return
    }
    void (async () => {
      let upstream
      let pendingInitialChunks = null
      try {
        const targetUrl = `https://${formatHost(authority.host)}:${String(authority.port)}`
        const candidates = await resolveCandidates(targetUrl, authority.host, authority.port, 'https:', { allowLoopback })
        if (earlyOverflow || closed || clientSocket.destroyed || clientSocket.readableEnded || cancelToken.isCanceled()) return
        const blockLoopback = !allowLoopback || isSelfBridgePort(authority.port)
        try {
          ;({ socket: upstream } = await dialWithFallback(
            candidates,
            connectTargetHost,
            authority.port,
            timeoutMs,
            dnsLookup,
            dialDirect,
            { blockLoopback, blockPrivate: isPublicOnly, bridgePort, bridgePorts, strictHttpProxy, cancelToken },
          ))
        } catch (error) {
          if (!isSecurityBlockedError(error) && !isCanceledError(error) && !cancelToken.isCanceled()) {
            invalidateSystemProxyCache(candidates._systemProxyCacheKey)
          }
          throw error
        }
        trackSocket(upstream)
        if (earlyOverflow || closed || clientSocket.destroyed || clientSocket.readableEnded || cancelToken.isCanceled()) {
          detachPreHandoffGuard(upstream)
          upstream.destroy()
          return
        }
        // Pause before removing the temporary 'data' listener so subsequent client bytes wait
        // in the socket buffer until head + buffered early chunks finish flushing to upstream.
        detachEarlyHandlers({ pause: true })
        pendingInitialChunks = []
        if (head && head.length > 0) pendingInitialChunks.push(head)
        for (const chunk of earlyChunks) pendingInitialChunks.push(chunk)
        clearEarlyChunks()
      } finally {
        detachEarlyHandlers()
        clearEarlyChunks()
      }
      if (!upstream || !pendingInitialChunks) return
      try {
        assertPreHandoffHealthy(upstream)
      } catch (error) {
        pendingInitialChunks.length = 0
        detachPreHandoffGuard(upstream)
        upstream.destroy()
        throw error
      }
      let clientTeardownStarted = false
      const closeClientAfterUpstreamEnd = () => {
        if (clientTeardownStarted) return
        clientTeardownStarted = true
        if (clientSocket.destroyed) return
        if (closed || !upstream.readableEnded) {
          clientSocket.destroy()
          return
        }
        // `upstream` ended cleanly before or after `clientSocket.pipe(upstream)`.
        // Resume the allowHalfOpen `clientSocket` so unread client bytes (e.g. TLS close_notify)
        // and FIN drain, and destroy it once the flushed response finishes (bounded by a
        // drain timeout so a stalled slow client cannot pin a bridge FD indefinitely).
        clientSocket.resume()
        const armBoundedDestroy = () => {
          let timer = setTimeout(() => {
            timer = null
            if (!clientSocket.destroyed) clientSocket.destroy()
          }, effectiveClientDrainTimeoutMs)
          timer.unref?.()
          const clearTimer = () => {
            if (timer !== null) {
              clearTimeout(timer)
              timer = null
            }
          }
          clientSocket.once('close', clearTimer)
          return () => {
            clearTimer()
            if (!clientSocket.destroyed) clientSocket.destroy()
          }
        }
        const waitForClientFinOrDestroy = (finishAndDestroy) => {
          if (clientSocket.destroyed || clientSocket.readableEnded) {
            finishAndDestroy()
          } else {
            clientSocket.once('end', finishAndDestroy)
          }
        }
        if (clientSocket.writableFinished) {
          // Wait for the client's FIN (or bounded drain timeout) so residual RX bytes
          // (e.g. TLS close_notify) drain across poll turns instead of triggering TCP RST.
          if (clientSocket.readableEnded) {
            clientSocket.destroy()
          } else {
            const finishAndDestroy = armBoundedDestroy()
            clientSocket.once('end', finishAndDestroy)
          }
        } else if (clientSocket.writableEnded) {
          const finishAndDestroy = armBoundedDestroy()
          clientSocket.once('finish', () => waitForClientFinOrDestroy(finishAndDestroy))
        } else if (clientSocket.writable) {
          const finishAndDestroy = armBoundedDestroy()
          try {
            clientSocket.end(() => waitForClientFinOrDestroy(finishAndDestroy))
          } catch {
            finishAndDestroy()
          }
        } else {
          clientSocket.destroy()
        }
      }
      const onUpstreamClose = () => {
        closeClientAfterUpstreamEnd()
      }

      clientSocket.setNoDelay(true)
      upstream.setNoDelay(true)
      upstream.on('error', () => { clientSocket.destroy(); upstream.destroy() })
      detachPreHandoffGuard(upstream)
      clientSocket.on('error', () => { upstream.destroy(); clientSocket.destroy() })
      clientSocket.once('close', () => {
        upstream.off('close', onUpstreamClose)
        if (!upstream.destroyed) upstream.destroy()
      })

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      // Any bytes the upstream target sent while the handshake was being read (paused mode)
      // never left the socket's internal buffer, so piping flushes them ahead of live data.
      upstream.pipe(clientSocket)
      let pipedClientToUpstream = false
      const flushEarlyAndPipe = () => {
        while (pendingInitialChunks.length > 0) {
          if (closed || clientSocket.destroyed || upstream.destroyed || upstream.writableEnded) {
            pendingInitialChunks.length = 0
            if (!upstream.destroyed) upstream.destroy()
            closeClientAfterUpstreamEnd()
            return
          }
          const chunk = pendingInitialChunks.shift()
          if (!upstream.write(chunk)) {
            upstream.once('drain', flushEarlyAndPipe)
            return
          }
        }
        if (closed || clientSocket.destroyed || upstream.destroyed || upstream.writableEnded) {
          if (!upstream.destroyed) upstream.destroy()
          closeClientAfterUpstreamEnd()
          return
        }
        pipedClientToUpstream = true
        clientSocket.pipe(upstream)
        // Register after `clientSocket.pipe(upstream)` so `pipe`'s `close` -> `unpipe()`
        // -> `pause()` runs first and `closeClientAfterUpstreamEnd()` re-resumes `clientSocket`.
        upstream.off('close', onUpstreamClose)
        upstream.once('close', onUpstreamClose)
        if (upstream.destroyed) closeClientAfterUpstreamEnd()
      }
      const abortPendingFlush = () => {
        pendingInitialChunks.length = 0
        upstream.off('drain', flushEarlyAndPipe)
        if (!pipedClientToUpstream) closeClientAfterUpstreamEnd()
      }
      upstream.once('close', abortPendingFlush)
      clientSocket.once('close', abortPendingFlush)
      flushEarlyAndPipe()
    })().catch((error) => {
      detachEarlyHandlers()
      clearEarlyChunks()
      if (earlyOverflow || isCanceledError(error) || closed || clientSocket.destroyed) return
      if (isSecurityBlockedError(error)) {
        endConnectWithError(clientSocket, CONNECT_SSRF_FORBIDDEN_RESPONSE)
        return
      }
      warnBadGateway('CONNECT', authority.host, authority.port, error)
      endConnectWithError(clientSocket, 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
    })
  })
  attachConnectHandler(server, { strictHttpProxy: false })
  attachConnectHandler(guestServer, { strictHttpProxy: true })

  await Promise.all([
    new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    }),
    new Promise((resolve, reject) => {
      guestServer.once('error', reject)
      guestServer.listen(0, '127.0.0.1', resolve)
    }),
  ])
  bridgePort = server.address().port
  guestPort = guestServer.address().port
  bridgePorts.add(bridgePort)
  bridgePorts.add(guestPort)
  const proxyUrl = `http://dsbot:${secret}@127.0.0.1:${String(bridgePort)}`
  const publicProxyUrl = `http://dsbot-public:${publicSecret}@127.0.0.1:${String(bridgePort)}`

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
    next.DS_BOT_PUBLIC_HTTPS_PROXY = publicProxyUrl
    next.ds_bot_public_https_proxy = publicProxyUrl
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
  // Guest Bot Browser partitions route through the dedicated strict listener so both direct
  // connections and all upstream proxy hops (HTTP/HTTPS, SOCKS4/4a, SOCKS5/5h, and OS/PAC SOCKS)
  // are DNS-pinned and fail closed against cloud-metadata/loopback rebinding while still honoring
  // DS Bot's live proxy settings. `<-loopback>` prevents Chromium's implicit link-local bypass so
  // literal 169.254.0.0/16 stays guarded while local previews bypass directly.
  const guestSessionProxy = () => (closed
    ? null
    : {
        mode: 'fixed_servers',
        proxyRules: `http=127.0.0.1:${String(guestPort)};https=127.0.0.1:${String(guestPort)}`,
        proxyBypassRules: '<-loopback>;localhost;*.localhost;127.0.0.1;[::1]',
      })
  const answerLogin = (authInfo) => {
    if (closed
      || authInfo?.isProxy !== true
      || String(authInfo.scheme ?? '').toLowerCase() !== 'basic'
      || authInfo.realm !== 'DS Bot'
      || stripBrackets(authInfo.host) !== '127.0.0.1') {
      return null
    }
    const portNum = Number(authInfo.port)
    if (portNum === bridgePort) return { username: 'dsbot', password: secret }
    if (portNum === guestPort) return { username: 'dsbot', password: guestSecret }
    return null
  }

  const close = async () => {
    if (closed) return
    closed = true
    const cancels = Array.from(activeRequestCancels)
    activeRequestCancels.clear()
    for (const cancel of cancels) cancel()
    for (const socket of activeSockets) socket.destroy()
    activeSockets.clear()
    badGatewayLogState.clear()
    for (const dispatcher of activeDispatchers) {
      try { await dispatcher.close() } catch { /* ignore close errors */ }
    }
    activeDispatchers.clear()
    server.closeAllConnections?.()
    guestServer.closeAllConnections?.()
    await Promise.all([
      new Promise(resolve => server.close(() => resolve())),
      new Promise(resolve => guestServer.close(() => resolve())),
    ])
  }

  return { port: bridgePort, guestPort, proxyUrl, publicProxyUrl, applyHostEnv, createFetch, sessionProxy, guestSessionProxy, answerLogin, close }
}
