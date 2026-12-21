import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { createProxyBridge } from '../src/proxy-bridge.mjs'

const execFileAsync = promisify(execFile)

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function closeServer(server) {
  server.closeAllConnections?.()
  return new Promise(resolve => server.close(() => resolve()))
}

/** Real HTTP forward + CONNECT proxy server for contract tests. */
async function createMockHttpProxy({ expectedAuth = null } = {}) {
  const seen = { http: [], connect: [] }
  const stats = { connections: 0 }
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="upstream"' }).end()
      return
    }
    seen.http.push(req.url)
    const target = new URL(req.url)
    const fwdHeaders = { ...req.headers, host: target.host }
    delete fwdHeaders['proxy-authorization']
    const up = http.request({
      host: target.hostname,
      port: Number(target.port || 80),
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: fwdHeaders,
    }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, { ...upRes.headers, 'x-via-http-proxy': '1' })
      upRes.pipe(res)
    })
    up.on('error', () => { if (!res.headersSent) res.writeHead(502).end() })
    req.pipe(up)
  })
  server.on('connect', (req, client, head) => {
    sockets.add(client)
    client.once('close', () => sockets.delete(client))
    if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    seen.connect.push(req.url)
    const [host, portStr] = req.url.split(':')
    const up = net.connect(Number(portStr), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      client.pipe(up)
      up.pipe(client)
    })
    sockets.add(up)
    up.once('close', () => sockets.delete(up))
    up.on('error', () => client.destroy())
    client.on('error', () => up.destroy())
  })
  server.on('connection', () => { stats.connections += 1 })
  const port = await listen(server)
  return {
    port,
    seen,
    stats,
    close: async () => { for (const s of sockets) s.destroy(); await closeServer(server) },
  }
}

/** Real RFC 1928 / RFC 1929 SOCKS5 proxy server for contract tests. */
async function createMockSocks5Proxy({ username = '', password = '', coalesceReply = false } = {}) {
  const seen = []
  const stats = { connections: 0 }
  const sockets = new Set()
  const requireAuth = Boolean(username || password)
  const server = net.createServer((client) => {
    stats.connections += 1
    sockets.add(client)
    client.once('close', () => sockets.delete(client))
    let buf = Buffer.alloc(0)
    let stage = 'greeting'
    const advance = () => {
      if (stage === 'greeting') {
        if (buf.length < 2) return
        const nMethods = buf[1]
        if (buf.length < 2 + nMethods) return
        const methods = buf.subarray(2, 2 + nMethods)
        buf = buf.subarray(2 + nMethods)
        if (requireAuth) {
          if (!methods.includes(0x02)) { client.end(Buffer.from([0x05, 0xff])); return }
          client.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        } else {
          client.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return
        const uLen = buf[1]
        if (buf.length < 2 + uLen + 1) return
        const user = buf.subarray(2, 2 + uLen).toString('utf8')
        const pLen = buf[2 + uLen]
        if (buf.length < 3 + uLen + pLen) return
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
        buf = buf.subarray(3 + uLen + pLen)
        if (user !== username || pass !== password) {
          client.end(Buffer.from([0x01, 0x01]))
          return
        }
        client.write(Buffer.from([0x01, 0x00]))
        stage = 'request'
      }
      if (stage === 'request') {
        if (buf.length < 4) return
        const atyp = buf[3]
        let host
        let offset = 4
        if (atyp === 0x01) {
          if (buf.length < 10) return
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
          offset = 8
        } else if (atyp === 0x03) {
          if (buf.length < 5) return
          const len = buf[4]
          if (buf.length < 5 + len + 2) return
          host = buf.subarray(5, 5 + len).toString('utf8')
          offset = 5 + len
        } else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          return
        }
        const port = buf.readUInt16BE(offset)
        const leftover = buf.subarray(offset + 2)
        buf = Buffer.alloc(0)
        stage = 'tunneled'
        client.off('data', onData)
        seen.push({ host, port, atyp })
        const up = net.connect(port, host === 'remote.test' ? '127.0.0.1' : host, () => {
          const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
          if (leftover.length) up.write(leftover)
          if (!coalesceReply) {
            client.write(reply)
            client.pipe(up)
            up.pipe(client)
            return
          }
          // Worst-case framing: the final handshake reply is concatenated with the upstream
          // target's first bytes into a single write, so the bridge cannot tell where the
          // handshake ends without exact-length reads.
          up.once('data', (firstBytes) => {
            client.write(Buffer.concat([reply, firstBytes]))
            client.pipe(up)
            up.pipe(client)
          })
        })
        sockets.add(up)
        up.once('close', () => sockets.delete(up))
        up.on('error', () => client.destroy())
        client.on('error', () => up.destroy())
      }
    }
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      advance()
    }
    client.on('data', onData)
  })
  const port = await listen(server)
  return {
    port,
    seen,
    stats,
    close: async () => { for (const s of sockets) s.destroy(); await closeServer(server) },
  }
}

/** Send one absolute-form request through the bridge with raw node http (no CONNECT). */
function rawForwardThroughBridge(bridgePort, authHeader, absoluteUrl, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(absoluteUrl)
    const req = http.request({
      host: '127.0.0.1',
      port: bridgePort,
      method: 'GET',
      path: absoluteUrl,
      headers: {
        host: target.host,
        'proxy-authorization': authHeader,
        connection: 'close',
        ...extraHeaders,
      },
    }, (resp) => {
      const parts = []
      resp.on('data', d => parts.push(d))
      resp.once('end', () => resolve({ status: resp.statusCode, body: Buffer.concat(parts).toString('utf8') }))
    })
    req.once('error', reject)
    req.end()
  })
}

/** Perform an HTTP CONNECT through the bridge and send/read a raw TCP payload. */
function connectThroughBridge(bridgePort, authHeader, authority) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(bridgePort, '127.0.0.1', () => {
      const headers = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
      if (authHeader) headers.push(`Proxy-Authorization: ${authHeader}`)
      socket.write(`${headers.join('\r\n')}\r\n\r\n`)
    })
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf('\r\n\r\n')
      if (end === -1) return
      socket.off('data', onData)
      const statusLine = buf.subarray(0, end).toString('latin1').split('\r\n')[0]
      resolve({ statusLine, socket, rest: buf.subarray(end + 4) })
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

test('proxy bridge enforces auth and blocks loopback targets in production mode', async () => {
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
  })
  try {
    const unauth = await connectThroughBridge(bridge.port, null, 'api.openai.com:443')
    assert.match(unauth.statusLine, /407/)
    unauth.socket.destroy()

    const wrongAuth = await connectThroughBridge(bridge.port, 'Basic d3Jvbmc6d3Jvbmc=', 'api.openai.com:443')
    assert.match(wrongAuth.statusLine, /407/)
    wrongAuth.socket.destroy()

    const authHeader = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`
    for (const target of [
      '127.0.0.1:8080',
      '127.1:8080',
      '2130706433:8080',
      '0x7f000001:8080',
      '[0:0:0:0:0:0:0:1]:8080',
      '[::0:1]:8080',
      '[::ffff:0:7f00:1]:8080',
    ]) {
      const loopbackBlocked = await connectThroughBridge(bridge.port, authHeader, target)
      assert.match(loopbackBlocked.statusLine, /403/, `expected 403 for ${target}`)
      loopbackBlocked.socket.destroy()
    }

    const env = bridge.applyHostEnv({ ALL_PROXY: 'socks5://127.0.0.1:1080', PATH: '/usr/bin' })
    assert.equal(env.HTTP_PROXY, bridge.proxyUrl)
    assert.equal(env.HTTPS_PROXY, bridge.proxyUrl)
    assert.equal(env.ALL_PROXY, '')
    assert.equal(env.all_proxy, '')
    assert.match(env.NO_PROXY, /127\.0\.0\.1/)
  } finally {
    await bridge.close()
  }
})

test('proxy bridge routes HTTP, SSE, redirect:manual, SOCKS5 auth, fallback chains, and live mode switching', async () => {
  const targetHits = []
  const targetServer = http.createServer((req, res) => {
    targetHits.push(req.url)
    if (req.url === '/redir') {
      res.writeHead(302, { location: 'https://example.com/elsewhere' })
      res.end()
      return
    }
    if (req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: chunk-1\n\n')
      setTimeout(() => { res.write('data: chunk-2\n\n'); res.end() }, 15)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  const targetPort = await listen(targetServer)

  const echoServer = net.createServer((sock) => {
    sock.once('data', (chunk) => {
      sock.end(Buffer.concat([Buffer.from('ECHO:'), chunk]))
    })
  })
  const echoPort = await listen(echoServer)

  const upstreamAuth = `Basic ${Buffer.from('upuser:uppass').toString('base64')}`
  const httpProxy = await createMockHttpProxy({ expectedAuth: upstreamAuth })
  const plainHttpProxy = await createMockHttpProxy()
  const socksProxy = await createMockSocks5Proxy({ username: 'suser', password: 'spass' })

  let prefs = { mode: 'system', url: '', bypass: '' }
  let pacAnswer = `PROXY 127.0.0.1:${String(plainHttpProxy.port)}`

  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => pacAnswer,
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
  })

  try {
    const appFetch = bridge.createFetch()
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

    // 1. System mode resolves OS/PAC HTTP proxy and preserves redirect: 'manual' + SSE streaming.
    const r1 = await appFetch(`http://127.0.0.1:${String(targetPort)}/hello`)
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get('x-via-http-proxy'), '1')
    assert.deepEqual(await r1.json(), { ok: true, path: '/hello' })
    assert.equal(plainHttpProxy.seen.http.length, 1)

    const rRedir = await appFetch(`http://127.0.0.1:${String(targetPort)}/redir`, { redirect: 'manual' })
    assert.equal(rRedir.status, 302)
    assert.equal(rRedir.headers.get('location'), 'https://example.com/elsewhere')

    const rSse = await appFetch(`http://127.0.0.1:${String(targetPort)}/sse`)
    assert.equal(rSse.status, 200)
    const sseChunks = []
    for await (const chunk of Readable.fromWeb(rSse.body)) sseChunks.push(chunk.toString('utf8'))
    assert.equal(sseChunks.join(''), 'data: chunk-1\n\ndata: chunk-2\n\n')

    // 2. Live PAC fallback: dead first proxy falls back cleanly to live second proxy.
    pacAnswer = `PROXY 127.0.0.1:1; PROXY 127.0.0.1:${String(plainHttpProxy.port)}`
    const rFallback = await appFetch(`http://127.0.0.1:${String(targetPort)}/fallback`)
    assert.equal(rFallback.status, 200)
    assert.equal(rFallback.headers.get('x-via-http-proxy'), '1')

    // 3. Hot-switch to Direct mode (no restart): bypasses proxy completely.
    prefs = { mode: 'direct', url: '', bypass: '' }
    const beforeProxyHits = plainHttpProxy.seen.http.length
    const rDirect = await appFetch(`http://127.0.0.1:${String(targetPort)}/direct`)
    assert.equal(rDirect.status, 200)
    assert.equal(rDirect.headers.get('x-via-http-proxy'), null)
    assert.equal(plainHttpProxy.seen.http.length, beforeProxyHits)

    // 4. Hot-switch to Custom authenticated HTTP proxy: forwards Proxy-Authorization upstream.
    prefs = { mode: 'custom', url: `http://upuser:uppass@127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
    const rCustomAuth = await appFetch(`http://127.0.0.1:${String(targetPort)}/auth-http`)
    assert.equal(rCustomAuth.status, 200)
    assert.equal(rCustomAuth.headers.get('x-via-http-proxy'), '1')
    assert.equal(httpProxy.seen.http.length, 1)

    // 5. Custom bypass rule sends matching target direct while non-matching goes through proxy.
    prefs = { mode: 'custom', url: `http://upuser:uppass@127.0.0.1:${String(httpProxy.port)}`, bypass: '127.0.0.1' }
    const rBypassed = await appFetch(`http://127.0.0.1:${String(targetPort)}/bypassed`)
    assert.equal(rBypassed.status, 200)
    assert.equal(rBypassed.headers.get('x-via-http-proxy'), null)
    assert.equal(httpProxy.seen.http.length, 1)

    // 6. Hot-switch to Custom authenticated SOCKS5 proxy + CONNECT tunnel with remote DNS (ATYP 0x03).
    prefs = { mode: 'custom', url: `socks5://suser:spass@127.0.0.1:${String(socksProxy.port)}`, bypass: '' }
    const rSocksHttp = await appFetch(`http://127.0.0.1:${String(targetPort)}/via-socks5`)
    assert.equal(rSocksHttp.status, 200)
    assert.deepEqual(await rSocksHttp.json(), { ok: true, path: '/via-socks5' })
    assert.equal(socksProxy.seen.length, 1)

    const tun = await connectThroughBridge(bridge.port, bridgeAuth, `remote.test:${String(echoPort)}`)
    assert.match(tun.statusLine, /200 Connection Established/)
    tun.socket.write('ping-socks5')
    const echoed = await new Promise((resolve, reject) => {
      const parts = tun.rest.length ? [tun.rest] : []
      tun.socket.on('data', d => parts.push(d))
      tun.socket.once('end', () => resolve(Buffer.concat(parts).toString('utf8')))
      tun.socket.once('error', reject)
    })
    assert.equal(echoed, 'ECHO:ping-socks5')
    // Verify domain name was sent remotely (ATYP 0x03) instead of local DNS resolution.
    assert.deepEqual(socksProxy.seen.at(-1), { host: 'remote.test', port: echoPort, atyp: 0x03 })

    // 7. Self-recursion to bridge's own port is ALWAYS rejected with 403.
    const selfLoop = await connectThroughBridge(bridge.port, bridgeAuth, `127.0.0.1:${String(bridge.port)}`)
    assert.match(selfLoop.statusLine, /403/)
    selfLoop.socket.destroy()
  } finally {
    await bridge.close()
    await Promise.all([
      httpProxy.close(),
      plainHttpProxy.close(),
      socksProxy.close(),
      closeServer(targetServer),
      closeServer(echoServer),
    ])
  }
})

test('plain HTTP strips Connection + hop-by-hop headers without leaking sockets, system env NO_PROXY skips OS proxy, and SOCKS4a CONNECT works', async () => {
  let openUpstreamSockets = 0
  let lastSeenHeaders = null
  const targetServer = http.createServer((req, res) => {
    lastSeenHeaders = req.headers
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  targetServer.on('connection', (sock) => {
    openUpstreamSockets += 1
    sock.once('close', () => { openUpstreamSockets -= 1 })
  })
  const targetPort = await listen(targetServer)

  const echoServer = net.createServer((sock) => {
    sock.once('data', chunk => sock.end(Buffer.concat([Buffer.from('S4A:'), chunk])))
  })
  const echoPort = await listen(echoServer)

  // Real SOCKS4a mock proxy.
  const socks4Seen = []
  const socks4Sockets = new Set()
  const socks4Server = net.createServer((client) => {
    socks4Sockets.add(client)
    client.once('close', () => socks4Sockets.delete(client))
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length < 9) return
      const userEnd = buf.indexOf(0x00, 8)
      if (userEnd === -1) return
      const isSocks4a = buf[4] === 0 && buf[5] === 0 && buf[6] === 0 && buf[7] !== 0
      let host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
      let restStart = userEnd + 1
      if (isSocks4a) {
        const hostEnd = buf.indexOf(0x00, userEnd + 1)
        if (hostEnd === -1) return
        host = buf.subarray(userEnd + 1, hostEnd).toString('utf8')
        restStart = hostEnd + 1
      }
      const port = buf.readUInt16BE(2)
      const leftover = buf.subarray(restStart)
      client.off('data', onData)
      socks4Seen.push({ host, port })
      const up = net.connect(port, host === 's4a.test' ? '127.0.0.1' : host, () => {
        client.write(Buffer.from([0x00, 0x5a, 0, 0, 127, 0, 0, 1]))
        if (leftover.length) up.write(leftover)
        client.pipe(up)
        up.pipe(client)
      })
      socks4Sockets.add(up)
      up.once('close', () => socks4Sockets.delete(up))
      up.on('error', () => client.destroy())
      client.on('error', () => up.destroy())
    }
    client.on('data', onData)
  })
  const socks4Port = await listen(socks4Server)

  let osProxyCalls = 0
  let prefs = { mode: 'system', url: '', bypass: '' }
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => { osProxyCalls += 1; return 'PROXY 127.0.0.1:1' },
    getEnvProxy: () => ({
      http: { type: 'http', host: '127.0.0.1', port: 1, username: '', password: '' },
      https: { type: 'http', host: '127.0.0.1', port: 1, username: '', password: '' },
      noProxy: '127.0.0.1',
    }),
    allowLoopbackTargets: true,
  })

  try {
    const appFetch = bridge.createFetch()
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

    // 1a. Raw HTTP request through bridge: strips Connection + headers named in Connection and closes upstream cleanly.
    const rawStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'GET',
        path: `http://127.0.0.1:${String(targetPort)}/hop-raw`,
        headers: {
          host: `127.0.0.1:${String(targetPort)}`,
          'proxy-authorization': bridgeAuth,
          connection: 'keep-alive, x-custom-hop',
          'x-custom-hop': 'secret-hop',
          'x-keep': 'yes',
        },
      }, (resp) => {
        resp.resume()
        resp.once('end', () => resolve(resp.statusCode))
      })
      req.once('error', reject)
      req.end()
    })
    assert.equal(rawStatus, 200)
    assert.equal(osProxyCalls, 0, 'env NO_PROXY match must return DIRECT without calling resolveSystemProxy')
    assert.equal(lastSeenHeaders['x-custom-hop'], undefined, 'hop-by-hop header named in Connection must be stripped')
    assert.equal(lastSeenHeaders['x-keep'], 'yes')
    assert.equal(lastSeenHeaders.connection, 'close')
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(openUpstreamSockets, 0, 'upstream TCP socket must close cleanly after raw plain HTTP response')

    // 1b. appFetch through bridge also leaves zero leaked upstream sockets.
    const res = await appFetch(`http://127.0.0.1:${String(targetPort)}/hop-fetch`, { headers: { 'x-keep': 'fetch' } })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.equal(osProxyCalls, 0)
    assert.equal(lastSeenHeaders['x-keep'], 'fetch')
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(openUpstreamSockets, 0, 'upstream TCP socket must close cleanly after appFetch response')

    // 2. Custom SOCKS4a CONNECT tunnel works with remote hostname.
    prefs = { mode: 'custom', url: `socks4a://127.0.0.1:${String(socks4Port)}`, bypass: '' }
    const tun = await connectThroughBridge(bridge.port, bridgeAuth, `s4a.test:${String(echoPort)}`)
    assert.match(tun.statusLine, /200 Connection Established/)
    tun.socket.write('hello')
    const echoed = await new Promise((resolve, reject) => {
      const parts = tun.rest.length ? [tun.rest] : []
      tun.socket.on('data', d => parts.push(d))
      tun.socket.once('end', () => resolve(Buffer.concat(parts).toString('utf8')))
      tun.socket.once('error', reject)
    })
    assert.equal(echoed, 'S4A:hello')
    assert.deepEqual(socks4Seen, [{ host: 's4a.test', port: echoPort }])
  } finally {
    await bridge.close()
    for (const s of socks4Sockets) s.destroy()
    await Promise.all([closeServer(socks4Server), closeServer(targetServer), closeServer(echoServer)])
  }
})

test('plain HTTP forwarding uses exactly one upstream connection per request (no bypass, no duplicate dial)', async () => {
  let targetConnections = 0
  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  targetServer.on('connection', () => { targetConnections += 1 })
  const targetPort = await listen(targetServer)

  const plainHttpProxy = await createMockHttpProxy()
  const socksProxy = await createMockSocks5Proxy()

  let prefs = { mode: 'direct', url: '', bypass: '' }
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
  })

  try {
    const appFetch = bridge.createFetch()

    // 1. Direct mode: pre-dialed socket must BE the request socket — not one idle pre-dial
    //    plus a second Agent-dialed connection.
    let before = targetConnections
    const rDirect = await appFetch(`http://127.0.0.1:${String(targetPort)}/single-direct`)
    assert.equal(rDirect.status, 200)
    assert.deepEqual(await rDirect.json(), { ok: true, path: '/single-direct' })
    assert.equal(targetConnections - before, 1, 'direct forwarding must open exactly 1 TCP connection to the target')

    // 2. Upstream HTTP proxy: exactly one connection to the proxy, which itself dials the target once.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(plainHttpProxy.port)}`, bypass: '' }
    before = plainHttpProxy.stats.connections
    const beforeTarget = targetConnections
    const rProxy = await appFetch(`http://127.0.0.1:${String(targetPort)}/single-via-http-proxy`)
    assert.equal(rProxy.status, 200)
    assert.equal(rProxy.headers.get('x-via-http-proxy'), '1')
    assert.equal(plainHttpProxy.stats.connections - before, 1, 'forwarding must open exactly 1 TCP connection to the upstream proxy')
    assert.equal(targetConnections - beforeTarget, 1, 'upstream proxy must dial the target exactly once')

    // 3. SOCKS5 with a proxy-only hostname: remote.test is not locally resolvable, so a 200
    //    already proves the request traveled through the tunnel instead of bypassing it —
    //    and the target must see exactly the one connection the SOCKS5 server made.
    prefs = { mode: 'custom', url: `socks5://127.0.0.1:${String(socksProxy.port)}`, bypass: '' }
    before = targetConnections
    const beforeSocksSeen = socksProxy.seen.length
    const rSocks = await appFetch(`http://remote.test:${String(targetPort)}/via-socks5-remote`)
    assert.equal(rSocks.status, 200)
    assert.deepEqual(await rSocks.json(), { ok: true, path: '/via-socks5-remote' })
    assert.deepEqual(socksProxy.seen.at(-1), { host: 'remote.test', port: targetPort, atyp: 0x03 })
    assert.equal(socksProxy.seen.length - beforeSocksSeen, 1)
    assert.equal(targetConnections - before, 1, 'proxy-only host must arrive through exactly the one tunneled connection')
  } finally {
    await bridge.close()
    await Promise.all([plainHttpProxy.close(), socksProxy.close(), closeServer(targetServer)])
  }
})

test('SOCKS5 reply coalesced with early target bytes keeps response framing intact, and CONNECT tunnel via upstream HTTP proxy works', async () => {
  // Speak-first target: writes its full HTTP response before reading anything, then ends once
  // it has seen the client's request bytes. Paired with coalesceReply the SOCKS5 final reply and
  // the response head are delivered inside a single chunk — the regression window in which
  // flowing-mode reads plus socket.unshift() used to drop or reorder buffered bytes.
  const body = 'early-framed'
  const targetServer = net.createServer((sock) => {
    sock.write(`HTTP/1.1 200 OK\r\ncontent-length: ${String(body.length)}\r\nconnection: close\r\n\r\n${body}`)
    sock.once('data', () => sock.end())
  })
  const targetPort = await listen(targetServer)

  const echoServer = net.createServer((sock) => {
    sock.once('data', chunk => sock.end(Buffer.concat([Buffer.from('CONNECT-ECHO:'), chunk])))
  })
  const echoPort = await listen(echoServer)

  const socksProxy = await createMockSocks5Proxy({ coalesceReply: true })
  const httpProxy = await createMockHttpProxy()

  let prefs = { mode: 'custom', url: `socks5://127.0.0.1:${String(socksProxy.port)}`, bypass: '' }
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 5000,
  })

  try {
    const appFetch = bridge.createFetch()
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

    // 1. Early target bytes coalesced into the SOCKS5 reply must reach the HTTP parser intact.
    const rEarly = await appFetch(`http://remote.test:${String(targetPort)}/early`)
    assert.equal(rEarly.status, 200)
    assert.equal(await rEarly.text(), body)
    assert.deepEqual(socksProxy.seen.at(-1), { host: 'remote.test', port: targetPort, atyp: 0x03 })

    // 2. CONNECT tunnel through an upstream HTTP proxy: exercises the byte-exact header-block
    //    reader end to end (dialHttpConnect is the only user of readHeaderBlock).
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
    const tun = await connectThroughBridge(bridge.port, bridgeAuth, `127.0.0.1:${String(echoPort)}`)
    assert.match(tun.statusLine, /200 Connection Established/)
    assert.deepEqual(httpProxy.seen.connect, [`127.0.0.1:${String(echoPort)}`])
    tun.socket.write('via-http-connect')
    const echoed = await new Promise((resolve, reject) => {
      const parts = tun.rest.length ? [tun.rest] : []
      tun.socket.on('data', d => parts.push(d))
      tun.socket.once('end', () => resolve(Buffer.concat(parts).toString('utf8')))
      tun.socket.once('error', reject)
    })
    assert.equal(echoed, 'CONNECT-ECHO:via-http-connect')
  } finally {
    await bridge.close()
    await Promise.all([socksProxy.close(), httpProxy.close(), closeServer(targetServer), closeServer(echoServer)])
  }
})

// Generate a throwaway self-signed X.509 v3 certificate for 127.0.0.1 (SAN iPAddress 127.0.0.1)
// with node:crypto alone, so tests need neither an openssl binary nor a committed private key.
function createSelfSignedLoopbackCert() {
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts)
    const size = body.length < 128 ? Buffer.from([body.length])
      : body.length < 256 ? Buffer.from([0x81, body.length])
        : Buffer.from([0x82, body.length >> 8, body.length & 0xff])
    return Buffer.concat([Buffer.from([tag]), size, body])
  }
  const oid = bytes => der(0x06, Buffer.from(bytes))
  const ecdsaSha256 = oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])
  const commonName = oid([0x55, 0x04, 0x03])
  const subjectAltName = oid([0x55, 0x1d, 0x11])
  const basicConstraints = oid([0x55, 0x1d, 0x13])
  const utcTime = date => der(0x17, Buffer.from(`${date.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`))
  const pem = (label, bytes) => `-----BEGIN ${label}-----\n${bytes.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`

  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const name = der(0x30, der(0x31, der(0x30, commonName, der(0x0c, Buffer.from('127.0.0.1')))))
  const now = Date.now()
  const extensions = der(0xa3, der(0x30,
    // GeneralName [7] iPAddress = 127.0.0.1 (0x87)
    der(0x30, subjectAltName, der(0x04, der(0x30, der(0x87, Buffer.from([127, 0, 0, 1]))))),
    der(0x30, basicConstraints, der(0x01, Buffer.from([0xff])), der(0x04, der(0x30, der(0x01, Buffer.from([0xff]))))),
  ))
  const tbs = der(0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    der(0x30, ecdsaSha256),
    name,
    der(0x30, utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 2 * 86_400_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  )
  const signature = sign('sha256', tbs, privateKey)
  const certificate = der(0x30, tbs, der(0x30, ecdsaSha256), der(0x03, Buffer.concat([Buffer.from([0]), signature])))
  return { cert: pem('CERTIFICATE', certificate), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
}

test('forwarded https:// request with untrusted or broken TLS fails as a contained 502, never uncaught', async () => {
  const { key, cert } = createSelfSignedLoopbackCert()
  const tlsTarget = https.createServer({ key, cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('should-never-be-trusted')
  })
  const tlsPort = await listen(tlsTarget)

  let plainHits = 0
  const plainServer = http.createServer((req, res) => {
    plainHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('plain-ok')
  })
  const plainPort = await listen(plainServer)

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 4000,
  })

  try {
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

    // 1. Absolute-form https:// URL forwarded to a target presenting a self-signed certificate:
    //    the TLS handshake runs inside the bridge now, verification must reject it, and the
    //    error must surface as a clean 502 — not as an uncaught 'error' on the TLS or TCP socket.
    const untrusted = await rawForwardThroughBridge(bridge.port, bridgeAuth, `https://127.0.0.1:${String(tlsPort)}/tls`)
    assert.equal(untrusted.status, 502)
    assert.equal(untrusted.body, 'Bad Gateway')

    // 2. TLS spoken to a plain-HTTP server: the handshake failure must be contained the same way.
    const mismatch = await rawForwardThroughBridge(bridge.port, bridgeAuth, `https://127.0.0.1:${String(plainPort)}/not-tls`)
    assert.equal(mismatch.status, 502)
    assert.equal(mismatch.body, 'Bad Gateway')

    // 3. Positive control: the same bridge instance still forwards plain HTTP fine afterwards,
    //    proving the failures above neither wedged the bridge nor crashed sockets out from under it.
    const control = await rawForwardThroughBridge(bridge.port, bridgeAuth, `http://127.0.0.1:${String(plainPort)}/control`)
    assert.equal(control.status, 200)
    assert.equal(control.body, 'plain-ok')
    assert.equal(plainHits, 1)
  } finally {
    await bridge.close()
    await Promise.all([closeServer(tlsTarget), closeServer(plainServer)])
  }
})

test('forwarded requests time out stalled TLS handshakes and optional headersTimeoutMs, close upstream sockets, and disarm timeout once headers arrive', async () => {
  const openSilentSockets = new Set()
  const silentServer = net.createServer((sock) => {
    openSilentSockets.add(sock)
    sock.once('close', () => openSilentSockets.delete(sock))
    // Drain incoming bytes (HTTP request or TLS ClientHello) but never reply.
    sock.resume()
  })
  const silentPort = await listen(silentServer)

  const slowBodyServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.write('part1-')
    const timer = setTimeout(() => {
      if (!res.destroyed) res.end('part2')
    }, 350)
    timer.unref?.()
  })
  const slowBodyPort = await listen(slowBodyServer)

  const warnings = []
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 200,
    headersTimeoutMs: 200,
    log: { warn: line => warnings.push(String(line)) },
  })

  try {
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

    // 1. With explicit headersTimeoutMs, a stalled plain-HTTP upstream returns 502 promptly and tears down the socket.
    const t0 = Date.now()
    const stalledHttp = await rawForwardThroughBridge(bridge.port, bridgeAuth, `http://127.0.0.1:${String(silentPort)}/hang-http`)
    assert.equal(stalledHttp.status, 502)
    assert.equal(stalledHttp.body, 'Bad Gateway')
    assert.ok(Date.now() - t0 < 2500, 'stalled HTTP request must fail near headersTimeoutMs rather than hanging')
    assert.ok(warnings.some(line => line.includes('Upstream request timed out')), 'stalled HTTP timeout must log allowlisted reason')

    // 2. Stalled TLS handshake upstream must likewise time out at timeoutMs into 502.
    const t1 = Date.now()
    const stalledTls = await rawForwardThroughBridge(bridge.port, bridgeAuth, `https://127.0.0.1:${String(silentPort)}/hang-tls`)
    assert.equal(stalledTls.status, 502)
    assert.equal(stalledTls.body, 'Bad Gateway')
    assert.ok(Date.now() - t1 < 2500, 'stalled TLS handshake must fail near timeoutMs rather than hanging')
    assert.ok(warnings.some(line => line.includes('TLS handshake timed out')), 'stalled TLS handshake must log allowlisted reason')

    // Give FIN/RST a brief turn to reach the server side and confirm zero leaked sockets.
    const deadline = Date.now() + 1500
    while (openSilentSockets.size > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(openSilentSockets.size, 0, 'timed-out upstream sockets must be destroyed cleanly')

    // 3. Once response headers arrive, upstreamReq.setTimeout(0) disarms the timer so a slower
    //    streaming body (350ms > 200ms headersTimeoutMs) completes intact.
    const streamed = await rawForwardThroughBridge(bridge.port, bridgeAuth, `http://127.0.0.1:${String(slowBodyPort)}/stream`)
    assert.equal(streamed.status, 200)
    assert.equal(streamed.body, 'part1-part2')
  } finally {
    for (const sock of openSilentSockets) sock.destroy()
    await bridge.close()
    await Promise.all([closeServer(silentServer), closeServer(slowBodyServer)])
  }
})

test('client aborting during a stalled TLS handshake tears down the exact upstream connection, cancels the handshake timer, and never hangs the bridge', async () => {
  // Deterministic synchronization: the client abort is driven by the silent server observing
  // the first TLS handshake bytes of THIS connection — never by a fixed sleep. The handshake is
  // therefore provably in flight when the abort lands.
  const silentConnections = []
  let notifyHello = null
  const helloSeen = new Promise((resolve) => { notifyHello = resolve })
  const silentServer = net.createServer((sock) => {
    silentConnections.push(sock)
    sock.once('data', () => notifyHello?.())
    // Swallow the TLS ClientHello but never complete the handshake.
    sock.resume()
  })
  const silentPort = await listen(silentServer)

  const plainServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('plain-ok')
  })
  const plainPort = await listen(plainServer)

  const warnings = []
  // 300ms handshake deadline: the abort lands within milliseconds of the ClientHello (loopback),
  // so a correctly cancelled timer never fires; a leaked one logs 'TLS handshake timed out' at
  // 300ms, which the explicit post-deadline window below would catch. This keeps the teardown
  // causally attributable to the abort AND turns timer cancellation into a positive proof.
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 300,
    log: { warn: line => warnings.push(String(line)) },
  })

  try {
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

    // Client aborts the moment the upstream peer has received this connection's handshake bytes.
    const outcome = await new Promise((resolve) => {
      const abortReq = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'GET',
        path: `https://127.0.0.1:${String(silentPort)}/hang-tls`,
        headers: { host: `127.0.0.1:${String(silentPort)}`, 'proxy-authorization': bridgeAuth },
      })
      let settled = false
      const settle = (tag) => {
        if (settled) return
        settled = true
        resolve(tag)
      }
      abortReq.once('response', () => settle('unexpected-response'))
      abortReq.once('error', () => settle('error'))
      abortReq.once('close', () => settle('close'))
      void helloSeen.then(() => abortReq.destroy())
      abortReq.end()
    })
    assert.ok(['error', 'close'].includes(outcome), `client abort mid-handshake must end the request, got ${outcome}`)

    // Exactly one upstream connection carries the forward (single-connection contract), and the
    // exact instance the bytes arrived on must itself close — never an empty-set inference.
    assert.equal(silentConnections.length, 1, 'forward must use exactly one upstream connection')
    const upstreamSock = silentConnections[0]
    const closeDeadline = Date.now() + 120
    while (!upstreamSock.destroyed && Date.now() < closeDeadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(upstreamSock.destroyed, true, 'the exact upstream connection must be torn down promptly after the client abort (well before the 300ms handshake deadline)')

    // Wait past the 300ms handshake deadline: proof by absence that the abort-driven teardown
    // cancelled the handshake timer instead of letting it fire.
    await new Promise(resolve => setTimeout(resolve, 450))
    assert.ok(!warnings.some(line => line.includes('TLS handshake timed out')), `abort teardown must cancel the handshake timer, warnings=${JSON.stringify(warnings)}`)

    // Positive control: the same bridge instance forwards plain HTTP fine afterwards, proving
    // the aborted handoff neither wedged it nor leaked uncaught socket errors into the process.
    const control = await rawForwardThroughBridge(bridge.port, bridgeAuth, `http://127.0.0.1:${String(plainPort)}/control`)
    assert.equal(control.status, 200)
    assert.equal(control.body, 'plain-ok')
  } finally {
    for (const sock of silentConnections) sock.destroy()
    await bridge.close()
    await Promise.all([closeServer(silentServer), closeServer(plainServer)])
  }
})

test('forwarded https:// to a trusted IP-literal target verifies IP SAN without SNI over a single upstream connection', async () => {
  // Node snapshots NODE_EXTRA_CA_CERTS at process start, so spin up a minimal child process
  // trusting the self-signed 127.0.0.1 fixture cert to verify the positive TLS forwarding path
  // end to end (single connection, IP SAN check via tlsTargetOptions, no IP SNI per RFC 6066).
  let serverConnections = 0
  let seenServername
  const tlsErrors = []
  const { key, cert } = createSelfSignedLoopbackCert()
  const tlsTarget = https.createServer({ key, cert }, (req, res) => {
    seenServername = req.socket.servername
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`tls-ok:${req.url}`)
  })
  tlsTarget.on('connection', () => { serverConnections += 1 })
  // Server-side TLS failures (client aborts mid-handshake, alert rejections) never
  // surface through the client; capture them so a flake run reports both ends.
  tlsTarget.on('tlsClientError', (error) => tlsErrors.push(`${error.code ?? 'err'}: ${error.message}`))
  const tlsPort = await listen(tlsTarget)

  const dir = mkdtempSync(join(tmpdir(), 'dsb-proxy-tls-'))
  try {
    const caPath = join(dir, 'ca.pem')
    writeFileSync(caPath, cert)
    const bridgeModuleUrl = new URL('../src/proxy-bridge.mjs', import.meta.url).href
    const scriptPath = join(dir, 'probe.mjs')
    writeFileSync(scriptPath, [
      "import http from 'node:http'",
      `import { createProxyBridge } from ${JSON.stringify(bridgeModuleUrl)}`,
      'const bridge = await createProxyBridge({',
      "  getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),",
      "  resolveSystemProxy: async () => 'DIRECT',",
      "  getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),",
      '  allowLoopbackTargets: true,',
      '  timeoutMs: 4000,',
      // The bridge otherwise swallows the upstream error identity behind a 502;
      // capture its warning so a failure names the exact upstream error code.
      '  log: { warn: (msg) => process.stderr.write(`bridge-warn: ${msg}\\n`) },',
      '})',
      'try {',
      "  const auth = 'Basic ' + Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')",
      '  const out = await new Promise((resolve, reject) => {',
      '    const req = http.request({',
      "      host: '127.0.0.1', port: bridge.port, method: 'GET',",
      `      path: 'https://127.0.0.1:${String(tlsPort)}/verified-ip',`,
      `      headers: { host: '127.0.0.1:${String(tlsPort)}', 'proxy-authorization': auth },`,
      '    }, (res) => {',
      '      const chunks = []',
      '      res.on("data", chunk => chunks.push(chunk))',
      '      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }))',
      '    })',
      '    req.on("error", reject)',
      '    req.end()',
      '  })',
      '  process.stdout.write(JSON.stringify(out))',
      '} finally {',
      '  await bridge.close()',
      '}',
    ].join('\n'))
    let child
    try {
      child = await execFileAsync(process.execPath, [scriptPath], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: caPath },
        timeout: 10_000,
      })
    } catch (error) {
      throw new Error(`probe child failed: ${String(error.message).slice(0, 300)} stderr=${String(error.stderr ?? '').slice(0, 500)} serverConnections=${String(serverConnections)} tlsErrors=${JSON.stringify(tlsErrors)}`)
    }
    let result
    try {
      result = JSON.parse(child.stdout)
    } catch {
      throw new Error(`probe child output unparsable: stdout=${child.stdout.slice(0, 200)} stderr=${child.stderr.slice(0, 500)}`)
    }
    assert.deepEqual(
      result,
      { status: 200, body: 'tls-ok:/verified-ip' },
      `bridge-warnings=${child.stderr.trim() || '(none)'} serverConnections=${String(serverConnections)} tlsErrors=${JSON.stringify(tlsErrors)}`,
    )
    assert.equal(serverConnections, 1, 'positive HTTPS forwarding must open exactly 1 TCP connection')
    assert.equal(Boolean(seenServername), false, 'IP literal target must not emit TLS SNI (RFC 6066)')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    await closeServer(tlsTarget)
  }
})

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

test('repeated large POSTs (8KB–2MB) succeed intact in direct mode and via upstream HTTP proxy', async () => {
  const targetServer = http.createServer((req, res) => {
    const hash = createHash('sha256')
    let len = 0
    req.on('data', (chunk) => {
      len += chunk.length
      hash.update(chunk)
    })
    req.once('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, len, sha: hash.digest('hex') }))
    })
  })
  const targetPort = await listen(targetServer)
  const upstreamProxy = await createMockHttpProxy()

  let prefs = { mode: 'direct', url: '', bypass: '' }
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 10_000,
  })

  try {
    const appFetch = bridge.createFetch()
    const sizes = [8 * 1024, 128 * 1024, 512 * 1024, 2 * 1024 * 1024]

    // Direct mode: repeated POSTs at every size must pass 100% with exact byte integrity.
    for (const size of sizes) {
      const payload = Buffer.alloc(size, (size % 251) + 1)
      const expectedSha = sha256Hex(payload)
      for (let i = 0; i < 3; i += 1) {
        const res = await appFetch(`http://127.0.0.1:${String(targetPort)}/v1/responses?mode=direct&size=${String(size)}&i=${String(i)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: payload,
        })
        assert.equal(res.status, 200, `direct POST ${String(size)} #${String(i)} must return 200`)
        assert.deepEqual(await res.json(), { ok: true, len: size, sha: expectedSha })
      }
    }

    // Upstream HTTP proxy mode: same payloads forwarded through upstream HTTP proxy.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(upstreamProxy.port)}`, bypass: '' }
    for (const size of sizes) {
      const payload = Buffer.alloc(size, (size % 239) + 2)
      const expectedSha = sha256Hex(payload)
      const res = await appFetch(`http://127.0.0.1:${String(targetPort)}/v1/responses?mode=proxy&size=${String(size)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: payload,
      })
      assert.equal(res.status, 200, `proxied POST ${String(size)} must return 200`)
      assert.equal(res.headers.get('x-via-http-proxy'), '1')
      assert.deepEqual(await res.json(), { ok: true, len: size, sha: expectedSha })
    }
  } finally {
    await bridge.close()
    await Promise.all([upstreamProxy.close(), closeServer(targetServer)])
  }
})

test('early upstream 401/400/500 closing before draining 512KB–2MB POST returns real status and keeps client socket clean', async () => {
  const openSockets = new Set()
  let upstreamHits = 0
  // Simulates Go net/http early rejection: stops reading body, writes status + FIN,
  // then destroys socket after a short rstAvoidance window (or omits Connection: close).
  const goGateway = net.createServer({ allowHalfOpen: true }, (sock) => {
    openSockets.add(sock)
    sock.once('close', () => openSockets.delete(sock))
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf('\r\n\r\n')
      if (end === -1) return
      sock.off('data', onData)
      upstreamHits += 1
      const head = buf.subarray(0, end).toString('latin1')
      const path = (head.split('\r\n')[0] ?? '').split(' ')[1] ?? '/'
      const cl = Number((head.match(/\r\ncontent-length:\s*(\d+)/iu) ?? [])[1] ?? 0)
      const bodyStart = buf.subarray(end + 4)

      const rejectMatch = path.match(/^\/early-(400|401|500)(?:-noclose)?$/u)
      if (rejectMatch) {
        const status = Number(rejectMatch[1])
        const omitClose = path.endsWith('-noclose')
        sock.pause()
        const body = JSON.stringify({ error: `early-${String(status)}` })
        const connLine = omitClose ? '' : 'Connection: close\r\n'
        const resp = `HTTP/1.1 ${String(status)} Error\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\n${connLine}\r\n${body}`
        sock.end(resp, () => {
          const timer = setTimeout(() => sock.destroy(), 35)
          timer.unref?.()
        })
        return
      }

      const hash = createHash('sha256')
      let got = bodyStart.length
      if (bodyStart.length > 0) hash.update(bodyStart)
      const done = () => {
        const body = JSON.stringify({ ok: true, len: got, sha: hash.digest('hex') })
        sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\nConnection: close\r\n\r\n${body}`)
      }
      if (got >= cl) { done(); return }
      sock.on('data', (c) => {
        hash.update(c)
        got += c.length
        if (got >= cl) done()
      })
    }
    sock.on('data', onData)
    sock.on('error', () => {})
  })
  const gatewayPort = await listen(goGateway)

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 10_000,
  })

  try {
    const appFetch = bridge.createFetch()
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

    // 1. undici.fetch + ProxyAgent: 512KB and 2MB POSTs hitting early 401/400/500 must
    //    never turn into 502 Bad Gateway or ECONNRESET.
    for (const status of [401, 400, 500]) {
      for (const size of [512 * 1024, 2 * 1024 * 1024]) {
        const payload = Buffer.alloc(size, 0x61)
        for (let i = 0; i < 3; i += 1) {
          const res = await appFetch(`http://127.0.0.1:${String(gatewayPort)}/early-${String(status)}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: payload,
          })
          assert.equal(res.status, status, `expected ${String(status)} for ${String(size)}B POST #${String(i)}`)
          assert.deepEqual(await res.json(), { error: `early-${String(status)}` })
        }
      }
    }

    // 2. Keep-alive http.Agent (maxSockets: 1) streaming a slow 512KB POST to an upstream
    //    that replies early 401 WITHOUT Connection: close must NOT poison the next POST
    //    on the same client socket.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    const keepAliveSockets = new Set()
    const sendKeepAlive = (path, payload, slow = false) => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        agent,
        method: 'POST',
        path: `http://127.0.0.1:${String(gatewayPort)}${path}`,
        headers: {
          host: `127.0.0.1:${String(gatewayPort)}`,
          'proxy-authorization': bridgeAuth,
          'content-length': String(payload.length),
          connection: 'keep-alive',
        },
      }, (resp) => {
        keepAliveSockets.add(resp.socket)
        const chunks = []
        resp.on('data', c => chunks.push(c))
        resp.once('end', () => resolve({
          status: resp.statusCode,
          headers: resp.headers,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        }))
        resp.once('error', reject)
      })
      req.once('error', reject)
      if (!slow) {
        req.end(payload)
        return
      }
      let offset = 0
      const timer = setInterval(() => {
        if (req.destroyed) { clearInterval(timer); return }
        const end = Math.min(offset + 16_384, payload.length)
        if (end > offset) {
          req.write(payload.subarray(offset, end))
          offset = end
        }
        if (offset >= payload.length) {
          clearInterval(timer)
          req.end()
        }
      }, 2)
    })

    try {
      const rEarly = await sendKeepAlive('/early-401-noclose', Buffer.alloc(512 * 1024, 0x62), true)
      assert.equal(rEarly.status, 401)
      assert.deepEqual(rEarly.body, { error: 'early-401' })

      const followPayload = Buffer.alloc(16 * 1024, 0x63)
      const hitsBefore = upstreamHits
      const rNext = await sendKeepAlive('/ok', followPayload, false)
      assert.equal(rNext.status, 200)
      assert.equal(upstreamHits - hitsBefore, 1, 'follow-up POST on reused keep-alive socket must reach upstream')
      assert.deepEqual(rNext.body, { ok: true, len: followPayload.length, sha: sha256Hex(followPayload) })
      assert.equal(keepAliveSockets.size, 1, 'drained early 401 and follow-up POST must reuse the exact same TCP socket')
    } finally {
      agent.destroy()
    }
  } finally {
    for (const s of openSockets) s.destroy()
    await bridge.close()
    await closeServer(goGateway)
  }
})

test('Expect: 100-continue handles upstream 100 Continue, ignored Expect, early 200, immediate 401+RST, and impatient clients', async () => {
  const openSockets = new Set()
  const reject401States = new Map()
  const getReject401State = (key) => {
    let state = reject401States.get(key)
    if (!state) {
      state = { sawHeaders: false, trigger: null, done: false }
      reject401States.set(key, state)
    }
    return state
  }
  const upstream = net.createServer({ allowHalfOpen: true }, (sock) => {
    openSockets.add(sock)
    sock.once('close', () => openSockets.delete(sock))
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf('\r\n\r\n')
      if (end === -1) return
      sock.off('data', onData)
      const head = buf.subarray(0, end).toString('latin1')
      const path = (head.split('\r\n')[0] ?? '').split(' ')[1] ?? '/'
      const hasExpect = /\r\nexpect:\s*100-continue/iu.test(head)
      const cl = Number((head.match(/\r\ncontent-length:\s*(\d+)/iu) ?? [])[1] ?? 0)
      const bodyStart = buf.subarray(end + 4)

      if (path.startsWith('/reject-401-rst')) {
        sock.pause()
        const state = getReject401State(path)
        const body = JSON.stringify({ error: 'unauthorized', hasExpect, earlyBodyBytes: bodyStart.length })
        sock.write(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\nConnection: close\r\n\r\n${body}`, () => {
          if (sock.destroyed) {
            state.done = true
            reject401States.delete(path)
            return
          }
          // On Windows Winsock loopback, SO_LINGER(0) inside sock.write's callback purges unread
          // bytes from the peer's receive buffer before the proxy reads the 401. Wait until the
          // client receives the flushed 401 headers (single small TCP write already drained from
          // Winsock), with a short unref'd fallback timer, then send TCP RST.
          const resetNow = () => {
            if (state.done) return
            state.done = true
            state.trigger = null
            clearTimeout(fallbackTimer)
            reject401States.delete(path)
            if (!sock.destroyed) {
              if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy()
              else sock.destroy()
            }
          }
          const fallbackTimer = setTimeout(resetNow, 200)
          fallbackTimer.unref?.()
          state.trigger = resetNow
          if (state.sawHeaders) { resetNow(); return }
          sock.once('close', () => {
            clearTimeout(fallbackTimer)
            if (state.trigger === resetNow) state.trigger = null
            reject401States.delete(path)
          })
        })
        return
      }
      if (path === '/immediate-200') {
        sock.pause()
        const body = JSON.stringify({ ok: 'immediate', hasExpect, earlyBodyBytes: bodyStart.length })
        sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\nConnection: close\r\n\r\n${body}`)
        return
      }
      if (path === '/continue-200' && hasExpect) {
        sock.write('HTTP/1.1 100 Continue\r\n\r\n')
      }
      // `/ignore-expect-wait` deliberately skips 100 Continue and waits for body bytes.
      const hash = createHash('sha256')
      let got = bodyStart.length
      if (bodyStart.length > 0) hash.update(bodyStart)
      const finish = () => {
        const body = JSON.stringify({ ok: true, hasExpect, len: got, sha: hash.digest('hex') })
        sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\nConnection: close\r\n\r\n${body}`)
      }
      if (got >= cl) { finish(); return }
      sock.on('data', (c) => {
        hash.update(c)
        got += c.length
        if (got >= cl) finish()
      })
    }
    sock.on('data', onData)
    sock.on('error', () => {})
  })
  const upstreamPort = await listen(upstream)

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 4000,
  })

  const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

  /** Real raw TCP HTTP/1.1 client exercising exact Expect: 100-continue wire semantics. */
  const rawExpectPost = (path, payload, { sendBodyImmediately = false } = {}) => new Promise((resolve, reject) => {
    const rejectState = path.startsWith('/reject-401-rst') ? getReject401State(path) : null
    const socket = net.connect(bridge.port, '127.0.0.1', () => {
      const headers = [
        `POST http://127.0.0.1:${String(upstreamPort)}${path} HTTP/1.1`,
        `Host: 127.0.0.1:${String(upstreamPort)}`,
        `Proxy-Authorization: ${bridgeAuth}`,
        'Content-Type: application/octet-stream',
        `Content-Length: ${String(payload.length)}`,
        'Expect: 100-continue',
        'Connection: close',
        '',
        '',
      ].join('\r\n')
      socket.write(headers)
      if (sendBodyImmediately) socket.write(payload)
    })
    let raw = Buffer.alloc(0)
    let sawContinue = false
    let bodyWritten = sendBodyImmediately
    socket.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk])
      if (!sawContinue) {
        const text = raw.toString('latin1')
        const idx = text.indexOf('HTTP/1.1 100 Continue\r\n\r\n')
        if (idx === 0) {
          sawContinue = true
          raw = raw.subarray('HTTP/1.1 100 Continue\r\n\r\n'.length)
          if (!bodyWritten) {
            bodyWritten = true
            socket.write(payload)
          }
        }
      }
      if (rejectState && !rejectState.sawHeaders && raw.includes('\r\n\r\n')) {
        rejectState.sawHeaders = true
        rejectState.trigger?.()
      }
    })
    socket.once('end', () => {
      const headerEnd = raw.indexOf('\r\n\r\n')
      const headText = headerEnd === -1 ? raw.toString('latin1') : raw.subarray(0, headerEnd).toString('latin1')
      const bodyBuf = headerEnd === -1 ? Buffer.alloc(0) : raw.subarray(headerEnd + 4)
      const status = Number((headText.split('\r\n')[0] ?? '').split(' ')[1] ?? 0)
      const bodyText = bodyBuf.toString('utf8')
      let body
      try {
        body = JSON.parse(bodyText)
      } catch (err) {
        reject(new Error(`Expected JSON response for ${path} (HTTP ${String(status)}), got: ${bodyText.slice(0, 120)} (${err.message})`))
        return
      }
      resolve({ sawContinue, status, headText, body })
    })
    socket.once('error', reject)
  })

  try {
    const body64k = Buffer.alloc(64 * 1024, 0x71)
    const sha64k = sha256Hex(body64k)

    // 1. Upstream sends 100 Continue -> proxy relays 100 Continue -> 200 OK with full body.
    const r1 = await rawExpectPost('/continue-200', body64k)
    assert.equal(r1.sawContinue, true)
    assert.equal(r1.status, 200)
    assert.deepEqual(r1.body, { ok: true, hasExpect: true, len: body64k.length, sha: sha64k })

    // 2. Upstream ignores Expect and waits for body -> fallback continue fires -> 200 OK.
    const r2 = await rawExpectPost('/ignore-expect-wait', body64k)
    assert.equal(r2.sawContinue, true)
    assert.equal(r2.status, 200)
    assert.deepEqual(r2.body, { ok: true, hasExpect: true, len: body64k.length, sha: sha64k })

    // 3. Upstream ignores Expect and replies 200 immediately -> no 100 Continue, Connection: close.
    const r3 = await rawExpectPost('/immediate-200', body64k)
    assert.equal(r3.sawContinue, false)
    assert.equal(r3.status, 200)
    assert.match(r3.headText, /\r\nConnection: close/iu)
    assert.deepEqual(r3.body, { ok: 'immediate', hasExpect: true, earlyBodyBytes: 0 })

    // 4. Upstream immediately rejects with 401 + brutal RST on a 2MB declared body ->
    //    proxy NEVER sends 100 Continue, sends 0 body bytes, returns 401 (never 502).
    const body2m = Buffer.alloc(2 * 1024 * 1024, 0x72)
    for (let i = 0; i < 5; i += 1) {
      const r4 = await rawExpectPost(`/reject-401-rst?i=${String(i)}`, body2m)
      assert.equal(r4.sawContinue, false, 'must not send 100 Continue when upstream rejects 401')
      assert.equal(r4.status, 401, `attempt ${String(i)} must return 401, never 502`)
      assert.deepEqual(r4.body, { error: 'unauthorized', hasExpect: true, earlyBodyBytes: 0 })
    }

    // 5. Impatient client streams body immediately without waiting for 100 Continue ->
    //    proxy pipes body without sending a stray 100 Continue and returns 200 OK.
    const r5 = await rawExpectPost('/ignore-expect-wait', body64k, { sendBodyImmediately: true })
    assert.equal(r5.sawContinue, false)
    assert.equal(r5.status, 200)
    assert.deepEqual(r5.body, { ok: true, hasExpect: true, len: body64k.length, sha: sha64k })
  } finally {
    for (const s of openSockets) s.destroy()
    await bridge.close()
    await closeServer(upstream)
  }
})

test('slow proxy resolution preserves streamed POST bodies, response hop-by-hop headers are stripped on keep-alive reuse, and 502 logs redact secrets', async () => {
  let targetHits = 0
  const targetServer = http.createServer((req, res) => {
    targetHits += 1
    const hash = createHash('sha256')
    let len = 0
    req.on('data', (chunk) => {
      len += chunk.length
      hash.update(chunk)
    })
    req.once('end', () => {
      res.writeHead(200, {
        'content-type': 'application/json',
        connection: 'close, x-secret-hop',
        'x-secret-hop': 'must-be-stripped',
        'keep-alive': 'timeout=99, max=123',
        'proxy-authenticate': 'Basic realm="upstream"',
        'x-end-to-end': 'preserved',
      })
      res.end(JSON.stringify({ ok: true, len, sha: hash.digest('hex') }))
    })
  })
  const targetPort = await listen(targetServer)

  // Find a closed port for testing diagnostic 502 logging without hitting a real listener.
  const closedServer = net.createServer()
  const closedPort = await listen(closedServer)
  await closeServer(closedServer)

  const warnings = []
  let resolveDelayMs = 45
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),
    resolveSystemProxy: async () => {
      if (resolveDelayMs > 0) await new Promise(resolve => setTimeout(resolve, resolveDelayMs))
      return 'DIRECT'
    },
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 4000,
    log: { warn: msg => warnings.push(String(msg)) },
  })

  try {
    const appFetch = bridge.createFetch()
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

    // 1. Slow resolveSystemProxy (unique paths bypass the 5s PAC cache) while client streams
    //    8KB, 128KB, and 512KB immediately: paused req preserves every byte without truncation.
    for (const size of [8 * 1024, 128 * 1024, 512 * 1024]) {
      const payload = Buffer.alloc(size, (size % 199) + 3)
      const res = await appFetch(`http://127.0.0.1:${String(targetPort)}/slow-${String(size)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: payload,
      })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('x-secret-hop'), null, 'dynamic hop-by-hop response header must be stripped')
      assert.equal(res.headers.get('proxy-authenticate'), null, 'upstream proxy-authenticate hop-by-hop header must be stripped')
      assert.notEqual(res.headers.get('keep-alive'), 'timeout=99, max=123', 'upstream keep-alive header must not leak through')
      assert.equal(res.headers.get('x-end-to-end'), 'preserved')
      assert.deepEqual(await res.json(), { ok: true, len: size, sha: sha256Hex(payload) })
    }

    // 2. Keep-alive client socket reuse across multiple requests even though upstream always
    //    replied `connection: close`: bridge strips upstream connection header so the same
    //    client TCP socket serves both requests cleanly.
    resolveDelayMs = 0
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    const socketsSeen = new Set()
    const doKa = (path, body) => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        agent,
        method: 'POST',
        path: `http://127.0.0.1:${String(targetPort)}${path}`,
        headers: {
          host: `127.0.0.1:${String(targetPort)}`,
          'proxy-authorization': bridgeAuth,
          'content-length': String(body.length),
          connection: 'keep-alive',
        },
      }, (resp) => {
        socketsSeen.add(resp.socket)
        const chunks = []
        resp.on('data', c => chunks.push(c))
        resp.once('end', () => resolve({
          status: resp.statusCode,
          headers: resp.headers,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        }))
        resp.once('error', reject)
      })
      req.once('error', reject)
      req.end(body)
    })
    try {
      const p1 = Buffer.from('first-keep-alive-post')
      const p2 = Buffer.from('second-keep-alive-post')
      const r1 = await doKa('/ka-1', p1)
      const r2 = await doKa('/ka-2', p2)
      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal(r1.headers['x-secret-hop'], undefined)
      assert.equal(r1.headers.connection, 'keep-alive')
      assert.deepEqual(r1.body, { ok: true, len: p1.length, sha: sha256Hex(p1) })
      assert.deepEqual(r2.body, { ok: true, len: p2.length, sha: sha256Hex(p2) })
      assert.equal(socketsSeen.size, 1, 'both requests should reuse the single client keep-alive socket')
    } finally {
      agent.destroy()
    }
    assert.equal(targetHits, 5)

    // 3. Genuine 502 logs a concise warning with target host:port and error code, never auth headers.
    const secretToken = 'test-placeholder-bearer-token-999'
    const failed = await rawForwardThroughBridge(bridge.port, bridgeAuth, `http://127.0.0.1:${String(closedPort)}/unreachable`, {
      authorization: `Bearer ${secretToken}`,
    })
    assert.equal(failed.status, 502)
    assert.equal(failed.body, 'Bad Gateway')
    assert.ok(warnings.some(line => line.includes(`127.0.0.1:${String(closedPort)}`) && line.includes('502')), `expected 502 warning log, got: ${JSON.stringify(warnings)}`)
    for (const line of warnings) {
      assert.equal(line.includes(secretToken), false, '502 log must never leak Authorization header')
      assert.equal(line.includes(new URL(bridge.proxyUrl).password), false, '502 log must never leak proxy secret')
    }
  } finally {
    await bridge.close()
    await closeServer(targetServer)
  }
})

test('full-duplex POST uploads survive early 200/409 responses and headers-only 200 flushes without deadlock', async () => {
  const receivedBodies = new Map()
  const rawEarly200Sockets = new Set()
  const rawEarly200Server = net.createServer({ allowHalfOpen: true }, (sock) => {
    rawEarly200Sockets.add(sock)
    sock.once('close', () => rawEarly200Sockets.delete(sock))
    sock.on('error', () => {})
    let buf = Buffer.alloc(0)
    let responded = false
    let bodyBuf = Buffer.alloc(0)
    let cl = 0
    sock.on('data', (chunk) => {
      if (!responded) {
        buf = Buffer.concat([buf, chunk])
        const idx = buf.indexOf('\r\n\r\n')
        if (idx === -1) return
        const head = buf.subarray(0, idx).toString('latin1')
        cl = Number((head.match(/\r\ncontent-length:\s*(\d+)/iu) ?? [])[1] ?? 0)
        bodyBuf = buf.subarray(idx + 4)
        responded = true
        // Reply complete 200 immediately while keeping read side open for the remaining request body.
        sock.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nok')
      } else {
        bodyBuf = Buffer.concat([bodyBuf, chunk])
      }
      if (bodyBuf.length >= cl) {
        receivedBodies.set('/early-complete-200', bodyBuf.subarray(0, cl).toString('utf8'))
        sock.end()
      }
    })
  })
  const rawEarly200Port = await listen(rawEarly200Server)

  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))

    if (req.url === '/node-early-200') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' })
      res.end('ok')
      req.once('end', () => { receivedBodies.set('/node-early-200', Buffer.concat(chunks)) })
      return
    }

    if (req.url === '/node-early-200-expect') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' })
      res.end('ok')
      req.once('end', () => { receivedBodies.set('/node-early-200-expect', Buffer.concat(chunks)) })
      return
    }

    if (req.url === '/streaming-409') {
      // Emit 409 + first chunk immediately, then wait for the rest of the POST body before finishing.
      res.writeHead(409, { 'content-type': 'text/plain' })
      res.write('head:')
      req.once('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        receivedBodies.set('/streaming-409', body)
        res.end(`tail:${body}`)
      })
      return
    }

    if (req.url === '/headers-only-200') {
      // Flush 200 headers only and wait for the client to finish uploading before writing body.
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.flushHeaders()
      req.once('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        receivedBodies.set('/headers-only-200', body)
        res.end(`echo:${body}`)
      })
      return
    }

    res.writeHead(404).end()
  })
  const upstreamPort = await listen(upstream)

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 4000,
  })
  const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

  try {
    // 1. Upstream completes 200 immediately while client sends a 1 MiB tail of a POST after receiving 200
    //    (exercising socket backpressure past the 64 KiB highWaterMark).
    const tail1m = Buffer.alloc(1024 * 1024, 0x78)
    const fullPayload1m = Buffer.concat([Buffer.from('1234'), tail1m])
    const r200 = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'POST',
        path: `http://127.0.0.1:${String(rawEarly200Port)}/early-complete-200`,
        headers: {
          host: `127.0.0.1:${String(rawEarly200Port)}`,
          'proxy-authorization': bridgeAuth,
          'content-length': String(fullPayload1m.length),
          connection: 'keep-alive',
        },
      }, (resp) => {
        const chunks = []
        resp.on('data', c => chunks.push(c))
        resp.once('end', () => {
          setTimeout(() => {
            req.end(tail1m)
            resolve({ status: resp.statusCode, body: Buffer.concat(chunks).toString('utf8') })
          }, 25)
        })
        resp.once('error', reject)
      })
      req.once('error', reject)
      req.write('1234')
    })
    assert.equal(r200.status, 200)
    assert.equal(r200.body, 'ok')
    const deadline200 = Date.now() + 3000
    while (!receivedBodies.has('/early-complete-200') && Date.now() < deadline200) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(receivedBodies.get('/early-complete-200')?.length, fullPayload1m.length)
    assert.equal(receivedBodies.get('/early-complete-200'), fullPayload1m.toString('utf8'))

    // 1b. Standard Node http.Server upstream completing 200 early STILL receives all 1,048,580 bytes
    //     both without Expect and with an impatient Expect: 100-continue client.
    for (const [path, extraHeaders] of [
      ['/node-early-200', {}],
      ['/node-early-200-expect', { expect: '100-continue' }],
    ]) {
      const rNode = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: bridge.port,
          method: 'POST',
          path: `http://127.0.0.1:${String(upstreamPort)}${path}`,
          headers: {
            host: `127.0.0.1:${String(upstreamPort)}`,
            'proxy-authorization': bridgeAuth,
            'content-length': String(fullPayload1m.length),
            connection: 'keep-alive',
            ...extraHeaders,
          },
        }, (resp) => {
          const chunks = []
          resp.on('data', c => chunks.push(c))
          resp.once('end', () => {
            setTimeout(() => {
              req.end(tail1m)
              resolve({ status: resp.statusCode, body: Buffer.concat(chunks).toString('utf8') })
            }, 25)
          })
          resp.once('error', reject)
        })
        req.once('error', reject)
        req.write('1234')
      })
      assert.equal(rNode.status, 200)
      assert.equal(rNode.body, 'ok')
      const dl = Date.now() + 3000
      while (!receivedBodies.has(path) && Date.now() < dl) {
        await new Promise(r => setTimeout(r, 15))
      }
      assert.equal(receivedBodies.get(path)?.length, fullPayload1m.length, `${path} must receive full 1 MiB body`)
      assert.equal(sha256Hex(receivedBodies.get(path)), sha256Hex(fullPayload1m))
    }

    // 2. Upstream sends 409 + first chunk and waits for the remaining POST body before ending response.
    const r409 = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'POST',
        path: `http://127.0.0.1:${String(upstreamPort)}/streaming-409`,
        headers: {
          host: `127.0.0.1:${String(upstreamPort)}`,
          'proxy-authorization': bridgeAuth,
          'content-length': '8',
          connection: 'close',
        },
      }, (resp) => {
        const chunks = []
        let sentTail = false
        resp.on('data', (c) => {
          chunks.push(c)
          if (!sentTail) {
            sentTail = true
            req.end('5678')
          }
        })
        resp.once('end', () => resolve({ status: resp.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
        resp.once('error', reject)
      })
      req.once('error', reject)
      req.write('1234')
    })
    assert.equal(r409.status, 409)
    assert.equal(r409.body, 'head:tail:12345678')
    assert.equal(receivedBodies.get('/streaming-409'), '12345678')

    // 3. Headers-only 200 flush: client waits for 200 headers before sending tail; upstream waits for tail before sending body.
    const order = []
    const rDuplex = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'POST',
        path: `http://127.0.0.1:${String(upstreamPort)}/headers-only-200`,
        headers: {
          host: `127.0.0.1:${String(upstreamPort)}`,
          'proxy-authorization': bridgeAuth,
          'content-length': '8',
          connection: 'close',
        },
      }, (resp) => {
        order.push('client-got-headers')
        const chunks = []
        resp.on('data', c => chunks.push(c))
        resp.once('end', () => {
          order.push('client-got-body')
          resolve({ status: resp.statusCode, body: Buffer.concat(chunks).toString('utf8') })
        })
        resp.once('error', reject)
        order.push('client-send-tail')
        req.end('5678')
      })
      req.once('error', reject)
      req.write('1234')
    })
    assert.equal(rDuplex.status, 200)
    assert.equal(rDuplex.body, 'echo:12345678')
    assert.deepEqual(order, ['client-got-headers', 'client-send-tail', 'client-got-body'])
  } finally {
    for (const s of rawEarly200Sockets) s.destroy()
    await bridge.close()
    await closeServer(upstream)
    await closeServer(rawEarly200Server)
  }
})

test('preserves non-chunked Transfer-Encoding codings, distinguishes complete-401-then-upload-RST from mid-response abort, and strictly allowlists 502 log output', async () => {
  const gzipPayload = zlib.gzipSync(Buffer.from('transfer-encoded-gzip-body'))
  const openSockets = new Set()
  let upstreamAbortedClosed = false
  let complete401ClientSawHeaders = false
  let complete401ResetSent = false
  let resolveComplete401Reset = null
  const complete401ResetPromise = new Promise((resolve) => { resolveComplete401Reset = resolve })
  let armComplete401Reset = null
  const rawUpstream = net.createServer({ allowHalfOpen: true }, (sock) => {
    openSockets.add(sock)
    sock.once('close', () => openSockets.delete(sock))
    sock.on('error', () => {})
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf('\r\n\r\n')
      if (end === -1) return
      sock.off('data', onData)
      const head = buf.subarray(0, end).toString('latin1')
      const path = (head.split('\r\n')[0] ?? '').split(' ')[1] ?? '/'

      if (path === '/te-gzip') {
        const chunkHex = gzipPayload.length.toString(16)
        sock.end(Buffer.concat([
          Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\nConnection: close\r\n\r\n'),
          Buffer.from(`${chunkHex}\r\n`),
          gzipPayload,
          Buffer.from('\r\n0\r\n\r\n'),
        ]))
        return
      }
      if (path === '/te-quoted-param') {
        sock.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: Foo; key="Value, Test", chunked\r\nConnection: close\r\n\r\n2\r\nok\r\n0\r\n\r\n')
        return
      }
      if (path === '/get-then-rst-on-fin') {
        sock.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
        sock.once('end', () => {
          if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy()
          else sock.destroy()
        })
        return
      }
      if (path === '/early-401-keepopen') {
        // Sends complete 401 without closing so we can verify client upload abort still closes upstream promptly.
        const body = JSON.stringify({ error: 'abort-check' })
        sock.write(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\n\r\n${body}`)
        sock.once('end', () => { upstreamAbortedClosed = true; sock.end() })
        sock.once('close', () => { upstreamAbortedClosed = true })
        return
      }
      if (path === '/complete-401-then-rst') {
        const body = JSON.stringify({ error: 'auth-failed' })
        sock.write(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${String(body.length)}\r\nConnection: close\r\n\r\n${body}`,
          () => {
            if (sock.destroyed) return
            // Wait until the client receives the flushed 401 headers so Windows Winsock's
            // SO_LINGER(0) RST cannot purge the single small 401 write out of the bridge's
            // loopback receive buffer, then RST on the next incoming upload chunk.
            let resetDone = false
            let fallbackTimer = null
            const resetNow = () => {
              if (resetDone) return
              resetDone = true
              if (fallbackTimer !== null) clearTimeout(fallbackTimer)
              if (armComplete401Reset === arm) armComplete401Reset = null
              if (!sock.destroyed) {
                complete401ResetSent = true
                if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy()
                else sock.destroy()
              }
              resolveComplete401Reset?.()
            }
            const arm = () => {
              if (resetDone) return
              if (sock.readableEnded) { resetNow(); return }
              if (fallbackTimer !== null) return
              fallbackTimer = setTimeout(resetNow, 200)
              fallbackTimer.unref?.()
            }
            armComplete401Reset = arm
            if (complete401ClientSawHeaders) arm()
            sock.on('data', () => {
              if (complete401ClientSawHeaders) resetNow()
            })
            sock.once('end', () => {
              if (complete401ClientSawHeaders) resetNow()
            })
            sock.once('close', () => {
              if (fallbackTimer !== null) clearTimeout(fallbackTimer)
              if (armComplete401Reset === arm) armComplete401Reset = null
              resolveComplete401Reset?.()
            })
          },
        )
        return
      }
      if (path === '/mid-response-abort') {
        sock.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nConnection: close\r\n\r\npartial-only', () => {
          setTimeout(() => sock.destroy(), 15)
        })
        return
      }
      if (path.startsWith('/secret-error-target')) {
        sock.destroy()
      }
    }
    sock.on('data', onData)
  })
  const upstreamPort = await listen(rawUpstream)

  const warnings = []
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 4000,
    log: { warn: msg => warnings.push(String(msg)) },
  })
  const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`

  try {
    // 1. Transfer-Encoding: gzip, chunked preserves `gzip` coding and raw gzip bytes.
    const teRes = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'GET',
        path: `http://127.0.0.1:${String(upstreamPort)}/te-gzip`,
        headers: { host: `127.0.0.1:${String(upstreamPort)}`, 'proxy-authorization': bridgeAuth, connection: 'close' },
      }, (resp) => {
        const chunks = []
        resp.on('data', c => chunks.push(c))
        resp.once('end', () => resolve({ status: resp.statusCode, headers: resp.headers, body: Buffer.concat(chunks) }))
        resp.once('error', reject)
      })
      req.once('error', reject)
      req.end()
    })
    assert.equal(teRes.status, 200)
    assert.equal(teRes.headers['transfer-encoding'], 'gzip, chunked')
    assert.equal(zlib.gunzipSync(teRes.body).toString('utf8'), 'transfer-encoded-gzip-body')

    // 1b. Transfer-Encoding with quoted parameters preserves casing and comma inside quotes verbatim.
    const teQuoted = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'GET',
        path: `http://127.0.0.1:${String(upstreamPort)}/te-quoted-param`,
        headers: { host: `127.0.0.1:${String(upstreamPort)}`, 'proxy-authorization': bridgeAuth, connection: 'close' },
      }, (resp) => {
        const chunks = []
        resp.on('data', c => chunks.push(c))
        resp.once('end', () => resolve({ status: resp.statusCode, headers: resp.headers, body: Buffer.concat(chunks).toString('utf8') }))
        resp.once('error', reject)
      })
      req.once('error', reject)
      req.end()
    })
    assert.equal(teQuoted.status, 200)
    assert.equal(teQuoted.headers['transfer-encoding'], 'Foo; key="Value, Test", chunked')
    assert.equal(teQuoted.body, 'ok')

    // 1c. Peer replying TCP RST after bridge FIN following a normal GET 200 must never throw uncaughtException.
    const uncaught = []
    const onUncaught = (err) => uncaught.push(err)
    process.on('uncaughtException', onUncaught)
    try {
      const rGet = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: bridge.port,
          method: 'GET',
          path: `http://127.0.0.1:${String(upstreamPort)}/get-then-rst-on-fin`,
          headers: { host: `127.0.0.1:${String(upstreamPort)}`, 'proxy-authorization': bridgeAuth, connection: 'close' },
        }, (resp) => {
          const chunks = []
          resp.on('data', c => chunks.push(c))
          resp.once('end', () => resolve({ status: resp.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
          resp.once('error', reject)
        })
        req.once('error', reject)
        req.end()
      })
      assert.equal(rGet.status, 200)
      assert.equal(rGet.body, 'ok')
      await new Promise(r => setTimeout(r, 60))
      assert.deepEqual(uncaught, [], 'late upstream RST after FIN must be swallowed cleanly')
    } finally {
      process.off('uncaughtException', onUncaught)
    }

    // 1d. Client aborting upload after receiving complete 401 must release the upstream socket immediately.
    await new Promise((resolve, reject) => {
      const sock = net.connect(bridge.port, '127.0.0.1', () => {
        sock.write([
          `POST http://127.0.0.1:${String(upstreamPort)}/early-401-keepopen HTTP/1.1`,
          `Host: 127.0.0.1:${String(upstreamPort)}`,
          `Proxy-Authorization: ${bridgeAuth}`,
          'Content-Length: 100000',
          'Connection: keep-alive',
          '',
          'head',
        ].join('\r\n'))
      })
      let buf = ''
      sock.on('data', (c) => {
        buf += c.toString('latin1')
        if (buf.includes('abort-check')) {
          sock.destroy()
          resolve()
        }
      })
      sock.once('error', reject)
    })
    const abortDeadline = Date.now() + 1000
    while (!upstreamAbortedClosed && Date.now() < abortDeadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(upstreamAbortedClosed, true, 'upstream socket must close promptly when client aborts upload after 401')

    // 2. Complete 401 delivered, then upload-side RST during large streamed POST -> intact 401, never 502.
    // Use Connection: keep-alive (standard HTTP/1.1 client behavior) so Node's ServerResponse does
    // not close the client-side socket with unread POST bytes still arriving (which triggers a TCP
    // RST on Windows Winsock before the client reads the 401). Keep streaming until upstream RST runs.
    let r401Interval = null
    let r401Req = null
    const r401Uncaught = []
    const onR401Uncaught = (err) => r401Uncaught.push(err)
    process.on('uncaughtException', onR401Uncaught)
    let r401
    try {
      r401 = await new Promise((resolve, reject) => {
        const payload = Buffer.alloc(256 * 1024, 0x61)
        let settled = false
        let gotResponse = false
        const finish = (fn, val) => {
          if (settled) return
          settled = true
          fn(val)
        }
        const req = http.request({
          host: '127.0.0.1',
          port: bridge.port,
          agent: false,
          method: 'POST',
          path: `http://127.0.0.1:${String(upstreamPort)}/complete-401-then-rst`,
          headers: {
            host: `127.0.0.1:${String(upstreamPort)}`,
            'proxy-authorization': bridgeAuth,
            'content-length': String(payload.length),
            connection: 'keep-alive',
          },
        }, (resp) => {
          gotResponse = true
          complete401ClientSawHeaders = true
          armComplete401Reset?.()
          const chunks = []
          resp.on('data', c => chunks.push(c))
          resp.once('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            try {
              finish(resolve, { status: resp.statusCode, body: JSON.parse(text) })
            } catch (err) {
              finish(reject, new Error(`step 2 expected JSON for /complete-401-then-rst (HTTP ${String(resp.statusCode)}), got: ${text.slice(0, 120)} (${err.message})`))
            }
          })
          resp.once('error', err => finish(reject, new Error(`step 2 resp error: ${err.message}`, { cause: err })))
          resp.once('close', () => {
            if (!resp.complete) finish(reject, new Error(`step 2 response closed before end (HTTP ${String(resp.statusCode)})`))
          })
        })
        r401Req = req
        req.on('error', (err) => {
          if (!gotResponse) finish(reject, new Error(`step 2 req error before response: ${err.message}`, { cause: err }))
        })
        let off = 0
        r401Interval = setInterval(() => {
          if (complete401ResetSent || req.destroyed) { clearInterval(r401Interval); r401Interval = null; return }
          const next = Math.min(off + 16_384, payload.length)
          if (next > off) { req.write(payload.subarray(off, next)); off = next }
          if (off >= payload.length) { clearInterval(r401Interval); r401Interval = null; req.end() }
        }, 2)
      })
      let rstWaitTimer = null
      try {
        await Promise.race([
          complete401ResetPromise,
          new Promise((_, reject) => {
            rstWaitTimer = setTimeout(() => reject(new Error('step 2 timed out waiting for upstream RST during active upload')), 2000)
            rstWaitTimer.unref?.()
          }),
        ])
      } finally {
        if (rstWaitTimer !== null) clearTimeout(rstWaitTimer)
      }
      await new Promise(r => setTimeout(r, 25))
    } finally {
      if (r401Interval !== null) { clearInterval(r401Interval); r401Interval = null }
      r401Req?.destroy()
      process.off('uncaughtException', onR401Uncaught)
    }
    assert.equal(complete401ResetSent, true, 'upstream must actually send TCP RST during the streamed POST')
    assert.deepEqual(r401Uncaught, [], 'upload-side TCP RST after 401 must not throw uncaughtException')
    assert.equal(r401.status, 401)
    assert.deepEqual(r401.body, { error: 'auth-failed' })

    // 3. Mid-response disconnect must deliver 200 + partial body and then surface an error/abort, never clean EOF.
    let midStatus = 0
    let midPartial = ''
    const midAbortOutcome = await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'GET',
        path: `http://127.0.0.1:${String(upstreamPort)}/mid-response-abort`,
        headers: { host: `127.0.0.1:${String(upstreamPort)}`, 'proxy-authorization': bridgeAuth, connection: 'close' },
      }, (resp) => {
        midStatus = resp.statusCode ?? 0
        let settled = false
        const done = (tag) => { if (!settled) { settled = true; resolve(tag) } }
        resp.on('data', (c) => { midPartial += c.toString('utf8') })
        resp.once('end', () => done('clean-eof'))
        resp.once('error', () => done('error'))
        resp.once('aborted', () => done('aborted'))
        resp.once('close', () => done('closed-incomplete'))
      })
      req.once('error', () => resolve('req-error'))
      req.end()
    })
    assert.equal(midStatus, 200)
    assert.equal(midPartial, 'partial-only')
    assert.ok(['error', 'aborted', 'closed-incomplete'].includes(midAbortOutcome), `expected mid-response abort, got ${midAbortOutcome}`)

    // 4. 502 log allowlist never logs query secrets or arbitrary exception text.
    const r502 = await rawForwardThroughBridge(
      bridge.port,
      bridgeAuth,
      `http://127.0.0.1:${String(upstreamPort)}/secret-error-target?api_key=TOPSECRET_QUERY_999`,
      { authorization: 'Bearer TOPSECRET_BEARER_999' },
    )
    assert.equal(r502.status, 502)
    assert.ok(warnings.some(line => line.includes('502') && line.includes('upstream connection failed')))
    for (const line of warnings) {
      assert.equal(line.includes('TOPSECRET_QUERY_999'), false)
      assert.equal(line.includes('TOPSECRET_BEARER_999'), false)
    }
  } finally {
    for (const s of openSockets) s.destroy()
    await bridge.close()
    await closeServer(rawUpstream)
  }
})

test('plain-HTTP POST waiting longer than connect timeoutMs for response headers succeeds without 502 (#3471)', async () => {
  const openSilentSockets = new Set()
  const silentServer = net.createServer((sock) => {
    openSilentSockets.add(sock)
    sock.once('close', () => openSilentSockets.delete(sock))
    sock.resume()
  })
  const silentPort = await listen(silentServer)

  const slowHeadersServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.once('end', () => {
      const bodyLen = Buffer.concat(chunks).length
      // Wait longer than connect timeoutMs (180ms) before committing HTTP 200 SSE headers,
      // mirroring a reasoning model gateway (e.g. /v1/responses) with slow TTFT.
      const headerTimer = setTimeout(() => {
        if (res.destroyed) return
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`data: {"event":"first","bytes":${String(bodyLen)}}\n\n`)
        const bodyTimer = setTimeout(() => {
          if (!res.destroyed) res.end('data: {"event":"done"}\n\n')
        }, 220)
        bodyTimer.unref?.()
      }, 360)
      headerTimer.unref?.()
    })
  })
  const slowPort = await listen(slowHeadersServer)
  const upstreamProxy = await createMockHttpProxy()

  let prefs = { mode: 'direct', url: '', bypass: '' }
  const warnings = []
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 180,
    log: { warn: line => warnings.push(String(line)) },
  })

  try {
    const appFetch = bridge.createFetch()
    const payload = JSON.stringify({ model: 'gpt-reasoning', stream: true, input: 'x'.repeat(16 * 1024) })
    const expectedLen = Buffer.byteLength(payload)

    // 1. Direct mode: slow-header SSE POST completes with 200 (never cut off as 502 at timeoutMs).
    const directRes = await appFetch(`http://127.0.0.1:${String(slowPort)}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    })
    assert.equal(directRes.status, 200, 'slow plain-HTTP headers must not turn into 502 after connect timeoutMs')
    assert.equal(
      await directRes.text(),
      `data: {"event":"first","bytes":${String(expectedLen)}}\n\ndata: {"event":"done"}\n\n`,
    )

    // 2. Upstream HTTP proxy mode: slow-header SSE POST also succeeds intact.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(upstreamProxy.port)}`, bypass: '' }
    const proxiedRes = await appFetch(`http://127.0.0.1:${String(slowPort)}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    })
    assert.equal(proxiedRes.status, 200, 'slow proxied plain-HTTP headers must not turn into 502 after connect timeoutMs')
    assert.equal(proxiedRes.headers.get('x-via-http-proxy'), '1')
    assert.equal(
      await proxiedRes.text(),
      `data: {"event":"first","bytes":${String(expectedLen)}}\n\ndata: {"event":"done"}\n\n`,
    )

    // 3. Stalled TLS handshake still fails at timeoutMs even with default headersTimeoutMs (0).
    prefs = { mode: 'direct', url: '', bypass: '' }
    const bridgeAuth = `Basic ${Buffer.from(new URL(bridge.proxyUrl).username + ':' + new URL(bridge.proxyUrl).password).toString('base64')}`
    const tTls = Date.now()
    const stalledTls = await rawForwardThroughBridge(bridge.port, bridgeAuth, `https://127.0.0.1:${String(silentPort)}/hang-tls`)
    assert.equal(stalledTls.status, 502)
    assert.equal(stalledTls.body, 'Bad Gateway')
    assert.ok(Date.now() - tTls < 2500, 'stalled TLS handshake must still respect connect timeoutMs')
    assert.ok(warnings.some(line => line.includes('TLS handshake timed out')))

    // 4. With default headersTimeoutMs (0), caller abort while waiting for plain-HTTP headers closes upstream socket cleanly.
    const ac = new AbortController()
    const abortTimer = setTimeout(() => ac.abort(), 250)
    abortTimer.unref?.()
    await assert.rejects(() => appFetch(`http://127.0.0.1:${String(silentPort)}/hang-http-abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: ac.signal,
    }))
    const deadline = Date.now() + 1500
    while (openSilentSockets.size > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(openSilentSockets.size, 0, 'aborted slow plain-HTTP request must tear down upstream socket')
  } finally {
    for (const sock of openSilentSockets) sock.destroy()
    await bridge.close()
    await Promise.all([upstreamProxy.close(), closeServer(slowHeadersServer), closeServer(silentServer)])
  }
})

test('forwarded https:// allows slow response headers past connect timeoutMs and honors explicit headersTimeoutMs after TLS handshake', async () => {
  const { key, cert } = createSelfSignedLoopbackCert()
  const slowTlsServer = https.createServer({ key, cert }, (req, res) => {
    const delayMs = req.url === '/timeout' ? 600 : 450
    const timer = setTimeout(() => {
      if (res.destroyed) return
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`tls-slow-ok:${req.url}`)
    }, delayMs)
    timer.unref?.()
  })
  const tlsPort = await listen(slowTlsServer)

  const dir = mkdtempSync(join(tmpdir(), 'dsb-proxy-tls-slow-'))
  try {
    const caPath = join(dir, 'ca.pem')
    writeFileSync(caPath, cert)
    const bridgeModuleUrl = new URL('../src/proxy-bridge.mjs', import.meta.url).href
    const script = [
      "import assert from 'node:assert/strict'",
      "import http from 'node:http'",
      `import { createProxyBridge } from ${JSON.stringify(bridgeModuleUrl)}`,
      'const forward = (port, auth, url) => new Promise((resolve, reject) => {',
      '  const req = http.request({',
      "    host: '127.0.0.1', port, method: 'GET', path: url,",
      "    headers: { host: new URL(url).host, 'proxy-authorization': auth, connection: 'close' },",
      '  }, (res) => {',
      '    const chunks = []',
      "    res.on('data', c => chunks.push(c))",
      "    res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))",
      '  })',
      "  req.once('error', reject)",
      '  req.end()',
      '})',
      'const bDefault = await createProxyBridge({',
      "  getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),",
      "  resolveSystemProxy: async () => 'DIRECT',",
      "  getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),",
      '  allowLoopbackTargets: true,',
      '  timeoutMs: 250,',
      '})',
      'const bBounded = await createProxyBridge({',
      "  getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),",
      "  resolveSystemProxy: async () => 'DIRECT',",
      "  getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),",
      '  allowLoopbackTargets: true,',
      '  timeoutMs: 2000,',
      '  headersTimeoutMs: 150,',
      '})',
      'try {',
      "  const auth1 = 'Basic ' + Buffer.from(new URL(bDefault.proxyUrl).username + ':' + new URL(bDefault.proxyUrl).password).toString('base64')",
      `  const ok = await forward(bDefault.port, auth1, ${JSON.stringify(`https://127.0.0.1:${String(tlsPort)}/slow`)})`,
      '  assert.equal(ok.status, 200)',
      "  assert.equal(ok.body, 'tls-slow-ok:/slow')",
      "  const auth2 = 'Basic ' + Buffer.from(new URL(bBounded.proxyUrl).username + ':' + new URL(bBounded.proxyUrl).password).toString('base64')",
      `  const timedOut = await forward(bBounded.port, auth2, ${JSON.stringify(`https://127.0.0.1:${String(tlsPort)}/timeout`)})`,
      '  assert.equal(timedOut.status, 502)',
      "  assert.equal(timedOut.body, 'Bad Gateway')",
      '} finally {',
      '  await Promise.all([bDefault.close(), bBounded.close()])',
      '}',
    ].join('\n')

    await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: caPath },
      timeout: 15_000,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await closeServer(slowTlsServer)
  }
})

test('createFetch({ headersTimeoutMs }) aborts stalled proxies/upstreams cleanly, tears down upstream sockets, and disarms once headers arrive', async () => {
  const openSilentSockets = new Set()
  const silentProxy = net.createServer((sock) => {
    openSilentSockets.add(sock)
    sock.once('close', () => openSilentSockets.delete(sock))
    sock.on('error', () => sock.destroy())
    sock.resume()
  })
  const silentProxyPort = await listen(silentProxy)

  const slowBodyServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.write('chunk-1:')
    const delay = req.url === '/abort-body' ? 2000 : 320
    const timer = setTimeout(() => {
      if (!res.destroyed) res.end('chunk-2')
    }, delay)
    timer.unref?.()
    res.once('close', () => clearTimeout(timer))
  })
  const slowBodyPort = await listen(slowBodyServer)

  let prefs = { mode: 'custom', url: `http://127.0.0.1:${String(silentProxyPort)}`, bypass: '' }
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 400,
  })

  try {
    const boundedFetch = bridge.createFetch({ headersTimeoutMs: 150 })

    // 1. Stalled upstream HTTP proxy fails near headersTimeoutMs and releases upstream socket.
    const t0 = Date.now()
    await assert.rejects(
      () => boundedFetch('http://example.invalid/check'),
      err => err instanceof Error && /Request headers timed out/u.test(err.message),
    )
    assert.ok(Date.now() - t0 < 2000, 'bounded createFetch must fail promptly on stalled proxy')
    const deadline = Date.now() + 1500
    while (openSilentSockets.size > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(openSilentSockets.size, 0, 'timed-out createFetch must tear down stalled upstream socket')

    // 2. Once headers arrive, slow response body streaming (320ms > 150ms) completes intact.
    prefs = { mode: 'direct', url: '', bypass: '' }
    const streamed = await boundedFetch(`http://127.0.0.1:${String(slowBodyPort)}/stream`)
    assert.equal(streamed.status, 200)
    assert.equal(await streamed.text(), 'chunk-1:chunk-2')

    // 3. Caller AbortSignal still cancels an in-flight body read after headers arrive.
    const ac = new AbortController()
    const abortRes = await boundedFetch(`http://127.0.0.1:${String(slowBodyPort)}/abort-body`, { signal: ac.signal })
    assert.equal(abortRes.status, 200)
    setTimeout(() => ac.abort(new Error('caller-cancelled')), 60).unref?.()
    await assert.rejects(() => abortRes.text())
  } finally {
    for (const sock of openSilentSockets) sock.destroy()
    await bridge.close()
    await Promise.all([closeServer(silentProxy), closeServer(slowBodyServer)])
  }
})

test('proxy bridge pins verified direct DNS IPs to defeat cloud metadata rebinding and exposes guestSessionProxy', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.headers.host ?? ''}`)
  })
  const originPort = await listen(origin)

  let lookupCount = 0
  const seenLookupHosts = []
  let stalledDestroyed = false
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 1200,
    dialDirect(opts) {
      if (opts.host === '2001:db8::1') {
        const stalled = Object.assign(new EventEmitter(), {
          destroyed: false,
          destroy() {
            if (!this.destroyed) {
              this.destroyed = true
              stalledDestroyed = true
              this.emit('close')
            }
          },
        })
        return stalled
      }
      return net.connect(opts)
    },
    dnsLookup: async (host) => {
      lookupCount += 1
      seenLookupHosts.push(host)
      if (host === 'reports.example.') return [{ address: '127.0.0.1', family: 4 }]
      if (host === 'rebind-meta.example') return [{ address: '169.254.169.254', family: 4 }]
      if (host === 'rebind-ali.example') return [{ address: '100.100.100.200', family: 4 }]
      if (host === 'rebind-azure.example') return [{ address: '168.63.129.16', family: 4 }]
      if (host === 'rebind-ll6.example') return [{ address: 'fe80::1', family: 6 }]
      if (host === 'dualstack-pinned.example') {
        return [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
        ]
      }
      if (host === 'stalled-dualstack.example') {
        return [
          { address: '2001:db8::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
        ]
      }
      if (host === 'pinned-safe.example') {
        // Return safe loopback IP on the single lookup; if code re-resolved DNS a second time it would hit metadata.
        return lookupCount === 1
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }]
      }
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  const auth = `Basic ${Buffer.from(`${new URL(bridge.proxyUrl).username}:${new URL(bridge.proxyUrl).password}`).toString('base64')}`

  const sendHttp = (targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.port,
      method: 'GET',
      path: targetUrl,
      headers: { host: hostHeader, 'proxy-authorization': auth, connection: 'close' },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })

  const sendConnect = (authority) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.port,
      method: 'CONNECT',
      path: authority,
      headers: { 'proxy-authorization': auth },
    })
    req.on('connect', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })

  try {
    const guestProxy = bridge.guestSessionProxy()
    assert.equal(guestProxy.mode, 'fixed_servers')
    assert.equal(guestProxy.proxyBypassRules, '<-loopback>;localhost;*.localhost;127.0.0.1;[::1]')

    // Single DNS lookup is pinned directly to the TCP socket (no second DNS lookup / rebinding TOCTOU) while preserving Host.
    const safeRes = await sendHttp(`http://pinned-safe.example:${String(originPort)}/hello`, `pinned-safe.example:${String(originPort)}`)
    assert.deepEqual(safeRes, { status: 200, body: `ok:pinned-safe.example:${String(originPort)}` })
    assert.equal(lookupCount, 1)

    // Literal and DNS-resolved cloud metadata targets return 403 Forbidden for both HTTP and CONNECT.
    assert.equal((await sendHttp('http://169.254.169.254/latest/meta-data/', '169.254.169.254')).status, 403)
    assert.equal((await sendHttp('http://rebind-meta.example/latest/meta-data/', 'rebind-meta.example')).status, 403)
    assert.equal((await sendHttp('http://rebind-ali.example/latest/meta-data/', 'rebind-ali.example')).status, 403)
    assert.equal((await sendHttp('http://rebind-azure.example/', 'rebind-azure.example')).status, 403)
    assert.equal((await sendHttp('http://rebind-ll6.example/', 'rebind-ll6.example')).status, 403)
    assert.equal(await sendConnect('rebind-meta.example:443'), 403)
    assert.equal(await sendConnect('metadata.google.internal:443'), 403)

    // Multi-address pinned lookup uses Happy Eyeballs to fail over promptly across unreachable/stalled addresses.
    const dualRes = await sendHttp(`http://dualstack-pinned.example:${String(originPort)}/dual`, `dualstack-pinned.example:${String(originPort)}`)
    assert.deepEqual(dualRes, { status: 200, body: `ok:dualstack-pinned.example:${String(originPort)}` })
    const tDual = Date.now()
    const stalledRes = await sendHttp(`http://stalled-dualstack.example:${String(originPort)}/stalled`, `stalled-dualstack.example:${String(originPort)}`)
    assert.deepEqual(stalledRes, { status: 200, body: `ok:stalled-dualstack.example:${String(originPort)}` })
    assert.equal(stalledDestroyed, true, 'losing stalled IPv6 attempt must be destroyed once IPv4 connects')
    assert.ok(Date.now() - tDual < 900, 'stalled first address must fall over via Happy Eyeballs well before full connect timeout')

    // Trailing dot on an absolute FQDN must be preserved verbatim when calling dnsLookup.
    const fqdnRes = await sendHttp(`http://reports.example.:${String(originPort)}/fqdn`, `reports.example.:${String(originPort)}`)
    assert.deepEqual(fqdnRes, { status: 200, body: `ok:reports.example.:${String(originPort)}` })
    assert.equal(seenLookupHosts.includes('reports.example.'), true, 'absolute FQDN trailing dot must reach dnsLookup intact')
  } finally {
    await bridge.close()
    await closeServer(origin)
  }

  // Slow/hanging DNS lookup must be bounded by the same unified timeoutMs deadline and never dial late.
  let lateDialCalls = 0
  let releaseLateDns
  const slowDnsBridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 80,
    dnsLookup: () => new Promise(resolve => { releaseLateDns = () => resolve([{ address: '127.0.0.1', family: 4 }]) }),
    dialDirect(opts) {
      lateDialCalls += 1
      return net.connect(opts)
    },
  })
  const slowAuth = `Basic ${Buffer.from(`${new URL(slowDnsBridge.proxyUrl).username}:${new URL(slowDnsBridge.proxyUrl).password}`).toString('base64')}`
  try {
    const t0 = Date.now()
    const slowRes = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: slowDnsBridge.port,
        method: 'GET',
        path: 'http://slow-dns.example:80/check',
        headers: { host: 'slow-dns.example', 'proxy-authorization': slowAuth, connection: 'close' },
      }, res => {
        res.resume()
        res.once('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(slowRes, 502)
    assert.ok(Date.now() - t0 < 500, 'hanging DNS lookup must fail within unified timeoutMs')
    releaseLateDns?.()
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(lateDialCalls, 0, 'late DNS resolution after timeout must never initiate a TCP dial')
  } finally {
    await slowDnsBridge.close()
  }
})
