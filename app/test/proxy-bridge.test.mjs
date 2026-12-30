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
import { PassThrough, Readable } from 'node:stream'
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
        const up = net.connect(port, (host === 'remote.test' || host.endsWith('.remote.test')) ? '127.0.0.1' : host, () => {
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

    // 6. Hot-switch to Custom authenticated SOCKS5h proxy + CONNECT tunnel with remote DNS (ATYP 0x03).
    prefs = { mode: 'custom', url: `socks5h://suser:spass@127.0.0.1:${String(socksProxy.port)}`, bypass: '' }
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

    // 3. SOCKS5h with a proxy-only hostname: remote.test is not locally resolvable, so a 200
    //    already proves the request traveled through the tunnel instead of bypassing it —
    //    and the target must see exactly the one connection the SOCKS5 server made.
    prefs = { mode: 'custom', url: `socks5h://127.0.0.1:${String(socksProxy.port)}`, bypass: '' }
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

  let prefs = { mode: 'custom', url: `socks5h://127.0.0.1:${String(socksProxy.port)}`, bypass: '' }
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
    // HTTP upstream proxies fail closed on local ENOTFOUND, so resolve the synthetic
    // `.invalid` target hermetically to TEST-NET-2 so the request actually dials silentProxy.
    dnsLookup: async (host) => {
      if (host === 'example.invalid') return [{ address: '198.51.100.10', family: 4 }]
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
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
    allowGuestLoopbackTargets: true,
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
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const auth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const sendHttp = (targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.guestPort,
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
      port: bridge.guestPort,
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
    assert.equal(guestProxy.proxyRules, `http=127.0.0.1:${String(bridge.guestPort)};https=127.0.0.1:${String(bridge.guestPort)}`)
    assert.notEqual(bridge.guestPort, bridge.port)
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

test('proxy bridge enforces cloud metadata DNS SSRF guard and IP pinning across HTTP/HTTPS/SOCKS5/SOCKS4 upstream proxies and proxy hosts', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.headers.host ?? ''}:${req.url ?? ''}`)
  })
  const originPort = await listen(origin)

  const echoServer = net.createServer((sock) => {
    sock.once('data', chunk => sock.end(Buffer.concat([Buffer.from('UP:'), chunk])))
  })
  const echoPort = await listen(echoServer)

  const httpProxy = await createMockHttpProxy()
  const socks5Proxy = await createMockSocks5Proxy()

  let httpsProxyConnections = 0
  const httpsProxySeenConnect = []
  const { key: httpsProxyKey, cert: httpsProxyCert } = createSelfSignedLoopbackCert()
  const httpsProxySockets = new Set()
  const httpsProxyServer = https.createServer({ key: httpsProxyKey, cert: httpsProxyCert }, (req, res) => {
    res.writeHead(502).end()
  })
  httpsProxyServer.on('connection', () => { httpsProxyConnections += 1 })
  httpsProxyServer.on('connect', (req, client, head) => {
    httpsProxySeenConnect.push(req.url)
    httpsProxySockets.add(client)
    client.once('close', () => httpsProxySockets.delete(client))
    const [host, portStr] = req.url.split(':')
    const up = net.connect(Number(portStr), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      client.pipe(up)
      up.pipe(client)
    })
    httpsProxySockets.add(up)
    up.once('close', () => httpsProxySockets.delete(up))
    up.on('error', () => client.destroy())
    client.on('error', () => up.destroy())
  })
  const httpsProxyPort = await listen(httpsProxyServer)

  let socks4Connections = 0
  const socks4Seen = []
  const socks4Sockets = new Set()
  const socks4Server = net.createServer((client) => {
    socks4Connections += 1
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
      socks4Seen.push({ host, port, isSocks4a })
      const up = net.connect(port, host === 's4a-slow.test' ? '127.0.0.1' : host, () => {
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

  let prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
  let pacResult = `PROXY 127.0.0.1:${String(httpProxy.port)}; DIRECT`
  let directDialCount = 0
  const lookupCounts = new Map()

  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => pacResult,
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    timeoutMs: 300,
    dialDirect(opts) {
      directDialCount += 1
      return net.connect(opts)
    },
    dnsLookup: async (host) => {
      lookupCounts.set(host, (lookupCounts.get(host) ?? 0) + 1)
      if (host === 'rebind-meta.example') return [{ address: '169.254.169.254', family: 4 }]
      if (host === 'rebind-meta-v6.example') return [{ address: 'fd00:ec2::254', family: 6 }]
      if (host === 'meta-proxy.example') return [{ address: '169.254.169.254', family: 4 }]
      if (host === 'self-loop-proxy.example') return [{ address: '127.0.0.1', family: 4 }]
      if (host === 'pinned-http.example') {
        // Flip to metadata on any second lookup to prove single-lookup IP pinning through HTTP proxy.
        return lookupCounts.get(host) === 1
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }]
      }
      if (host === 'pinned-socks5.example' || host === 'pinned-socks4.example') {
        return [{ address: '127.0.0.1', family: 4 }]
      }
      if (host === 'stall-dns.example' || host === 'remote.test' || host === 's4a-slow.test') {
        return new Promise(() => {})
      }
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  const trustedAuth = `Basic ${Buffer.from(`${new URL(bridge.proxyUrl).username}:${new URL(bridge.proxyUrl).password}`).toString('base64')}`
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const auth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const sendHttpOn = (port, proxyAuth, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: targetUrl,
      headers: { host: hostHeader, 'proxy-authorization': proxyAuth, connection: 'close' },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  const sendHttp = (targetUrl, hostHeader) => sendHttpOn(bridge.guestPort, auth, targetUrl, hostHeader)
  const sendTrustedHttp = (targetUrl, hostHeader) => sendHttpOn(bridge.port, trustedAuth, targetUrl, hostHeader)

  const sendConnect = (authority) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.guestPort,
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
    // 1. Metadata DNS targets are blocked with 403 and 0 upstream proxy connections across HTTP/HTTPS/SOCKS5/SOCKS5h/SOCKS4/SOCKS4a.
    const proxyCases = [
      { label: 'http', url: `http://127.0.0.1:${String(httpProxy.port)}`, hits: () => httpProxy.stats.connections },
      { label: 'https', url: `https://127.0.0.1:${String(httpsProxyPort)}`, hits: () => httpsProxyConnections },
      { label: 'socks5', url: `socks5://127.0.0.1:${String(socks5Proxy.port)}`, hits: () => socks5Proxy.stats.connections },
      { label: 'socks5h', url: `socks5h://127.0.0.1:${String(socks5Proxy.port)}`, hits: () => socks5Proxy.stats.connections },
      { label: 'socks4', url: `socks4://127.0.0.1:${String(socks4Port)}`, hits: () => socks4Connections },
      { label: 'socks4a', url: `socks4a://127.0.0.1:${String(socks4Port)}`, hits: () => socks4Connections },
    ]
    for (const item of proxyCases) {
      prefs = { mode: 'custom', url: item.url, bypass: '' }
      const before = item.hits()
      const httpRes = await sendHttp('http://rebind-meta.example/latest/meta-data/', 'rebind-meta.example')
      assert.equal(httpRes.status, 403, `${item.label} HTTP must reject metadata DNS target with 403`)
      assert.equal(await sendConnect('rebind-meta.example:443'), 403, `${item.label} CONNECT must reject metadata DNS target with 403`)
      assert.equal(await sendConnect('rebind-meta-v6.example:443'), 403, `${item.label} CONNECT must reject IPv6 metadata DNS target with 403`)
      assert.equal(item.hits(), before, `${item.label} upstream proxy must receive 0 connections when target resolves to metadata`)
    }

    // PAC fallback chain must abort immediately on 403 and never fall back to DIRECT.
    prefs = { mode: 'system', url: '', bypass: '' }
    pacResult = `PROXY 127.0.0.1:${String(httpProxy.port)}; DIRECT`
    const httpBeforePac = httpProxy.stats.connections
    assert.equal((await sendHttp('http://rebind-meta.example/pac', 'rebind-meta.example')).status, 403)
    assert.equal(await sendConnect('rebind-meta.example:443'), 403)
    assert.equal(httpProxy.stats.connections, httpBeforePac)
    assert.equal(directDialCount, 0, 'METADATA_BLOCKED must never fall back to DIRECT')

    // 2. Upstream proxy candidate.host resolving to metadata (or bridge self-port loopback) is refused with 403 and 0 dials.
    for (const badProxyUrl of [
      'http://meta-proxy.example:8080',
      'https://meta-proxy.example:8443',
      'socks5://meta-proxy.example:1080',
      'socks4://meta-proxy.example:1080',
    ]) {
      prefs = { mode: 'custom', url: badProxyUrl, bypass: '' }
      assert.equal((await sendHttp(`http://127.0.0.1:${String(originPort)}/p`, `127.0.0.1:${String(originPort)}`)).status, 403, `HTTP via ${badProxyUrl}`)
      assert.equal(await sendConnect(`127.0.0.1:${String(echoPort)}`), 403, `CONNECT via ${badProxyUrl}`)
    }
    prefs = { mode: 'system', url: '', bypass: '' }
    pacResult = 'PROXY meta-proxy.example:8080; DIRECT'
    assert.equal((await sendHttp(`http://127.0.0.1:${String(originPort)}/pac-bad-proxy`, `127.0.0.1:${String(originPort)}`)).status, 403)
    assert.equal(directDialCount, 0, 'metadata upstream proxy must not silently fall back to DIRECT')

    prefs = { mode: 'custom', url: `http://self-loop-proxy.example:${String(bridge.port)}`, bypass: '' }
    assert.equal((await sendHttp(`http://127.0.0.1:${String(originPort)}/self-proxy`, `127.0.0.1:${String(originPort)}`)).status, 403)
    assert.equal(await sendConnect(`127.0.0.1:${String(echoPort)}`), 403)

    // 3. Stalled local DNS on non-remote-DNS HTTP proxy fails closed (502) without contacting upstream proxy.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
    const hitsBeforeStall = httpProxy.stats.connections
    assert.equal((await sendHttp('http://stall-dns.example:80/stall', 'stall-dns.example')).status, 502)
    assert.equal(await sendConnect('stall-dns.example:443'), 502)
    assert.equal(httpProxy.stats.connections, hitsBeforeStall, 'stalled DNS on HTTP proxy must fail closed without dialing upstream')

    // 4. Positive controls: locally-resolved safe hostnames are IP-pinned across HTTP, SOCKS5, and SOCKS4,
    //    while explicit remote-DNS schemes (socks5h/socks4a) fall back cleanly when local DNS times out.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
    const pinnedHttpRes = await sendHttp(`http://pinned-http.example:${String(originPort)}/via-pinned`, `pinned-http.example:${String(originPort)}`)
    assert.deepEqual(pinnedHttpRes, { status: 200, body: `ok:pinned-http.example:${String(originPort)}:/via-pinned` })
    assert.equal(lookupCounts.get('pinned-http.example'), 1, 'HTTP proxy path must resolve hostname once and pin IP')
    assert.equal(httpProxy.seen.connect.at(-1), `127.0.0.1:${String(originPort)}`, 'HTTP proxy must receive IP-pinned CONNECT')

    prefs = { mode: 'custom', url: `socks5://127.0.0.1:${String(socks5Proxy.port)}`, bypass: '' }
    const pinnedSocks5Res = await sendHttp(`http://pinned-socks5.example:${String(originPort)}/s5`, `pinned-socks5.example:${String(originPort)}`)
    assert.deepEqual(pinnedSocks5Res, { status: 200, body: `ok:pinned-socks5.example:${String(originPort)}:/s5` })
    assert.deepEqual(socks5Proxy.seen.at(-1), { host: '127.0.0.1', port: originPort, atyp: 0x01 })

    prefs = { mode: 'custom', url: `socks5h://127.0.0.1:${String(socks5Proxy.port)}`, bypass: '' }
    const s5hHitsBeforeGuestStall = socks5Proxy.stats.connections
    assert.equal((await sendHttp(`http://remote.test:${String(originPort)}/s5h-guest-stall`, `remote.test:${String(originPort)}`)).status, 502)
    assert.equal(socks5Proxy.stats.connections, s5hHitsBeforeGuestStall, 'guest listener must fail closed on stalled DNS even with socks5h://')
    const remoteSocks5hRes = await sendTrustedHttp(`http://remote.test:${String(originPort)}/s5h`, `remote.test:${String(originPort)}`)
    assert.deepEqual(remoteSocks5hRes, { status: 200, body: `ok:remote.test:${String(originPort)}:/s5h` })
    assert.deepEqual(socks5Proxy.seen.at(-1), { host: 'remote.test', port: originPort, atyp: 0x03 })

    prefs = { mode: 'custom', url: `socks4://127.0.0.1:${String(socks4Port)}`, bypass: '' }
    const pinnedSocks4Res = await sendHttp(`http://pinned-socks4.example:${String(originPort)}/s4`, `pinned-socks4.example:${String(originPort)}`)
    assert.deepEqual(pinnedSocks4Res, { status: 200, body: `ok:pinned-socks4.example:${String(originPort)}:/s4` })
    assert.deepEqual(socks4Seen.at(-1), { host: '127.0.0.1', port: originPort, isSocks4a: false })

    prefs = { mode: 'custom', url: `socks4a://127.0.0.1:${String(socks4Port)}`, bypass: '' }
    const s4aHitsBeforeGuestStall = socks4Connections
    assert.equal((await sendHttp(`http://s4a-slow.test:${String(originPort)}/s4a-guest-stall`, `s4a-slow.test:${String(originPort)}`)).status, 502)
    assert.equal(socks4Connections, s4aHitsBeforeGuestStall, 'guest listener must fail closed on stalled DNS even with socks4a://')
    const remoteSocks4aRes = await sendTrustedHttp(`http://s4a-slow.test:${String(originPort)}/s4a`, `s4a-slow.test:${String(originPort)}`)
    assert.deepEqual(remoteSocks4aRes, { status: 200, body: `ok:s4a-slow.test:${String(originPort)}:/s4a` })
    assert.deepEqual(socks4Seen.at(-1), { host: 's4a-slow.test', port: originPort, isSocks4a: true })

    // Positive control for HTTPS upstream proxy (`dialProxySocket` -> `connectTlsOverSocket` -> IP-pinned CONNECT).
    const tlsTmpDir = mkdtempSync(join(tmpdir(), 'dsb-https-proxy-ca-'))
    try {
      const caPath = join(tlsTmpDir, 'ca.pem')
      writeFileSync(caPath, httpsProxyCert)
      const bridgeModuleUrl = new URL('../src/proxy-bridge.mjs', import.meta.url).href
      const childScript = [
        `import { createProxyBridge } from ${JSON.stringify(bridgeModuleUrl)}`,
        'const bridge = await createProxyBridge({',
        `  getPrefs: () => ({ mode: 'custom', url: 'https://127.0.0.1:${String(httpsProxyPort)}', bypass: '' }),`,
        "  resolveSystemProxy: async () => 'DIRECT',",
        "  getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),",
        '  allowLoopbackTargets: true,',
        '  allowGuestLoopbackTargets: true,',
        "  dnsLookup: async (h) => h === 'pinned-https.example' ? [{ address: '127.0.0.1', family: 4 }] : (() => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) })(),",
        '})',
        'try {',
        "  const gCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })",
        "  const gAuth = `Basic ${Buffer.from(`${gCreds.username}:${gCreds.password}`).toString('base64')}`",
        "  const httpMod = await import('node:http')",
        '  const out = await new Promise((resolve, reject) => {',
        `    const req = httpMod.default.request({ host: '127.0.0.1', port: bridge.guestPort, method: 'GET', path: 'http://pinned-https.example:${String(originPort)}/via-https-proxy', headers: { host: 'pinned-https.example:${String(originPort)}', 'proxy-authorization': gAuth, connection: 'close' } }, res => {`,
        '      const chunks = []',
        "      res.on('data', c => chunks.push(c))",
        "      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))",
        '    })',
        "    req.on('error', reject)",
        '    req.end()',
        '  })',
        '  process.stdout.write(JSON.stringify(out))',
        '} finally {',
        '  await bridge.close()',
        '}',
      ].join('\n')
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', childScript], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: caPath },
        timeout: 15_000,
      })
      assert.deepEqual(JSON.parse(stdout), {
        status: 200,
        body: `ok:pinned-https.example:${String(originPort)}:/via-https-proxy`,
      })
      assert.equal(httpsProxySeenConnect.at(-1), `127.0.0.1:${String(originPort)}`)
    } finally {
      rmSync(tlsTmpDir, { recursive: true, force: true })
    }
  } finally {
    await bridge.close()
    for (const s of httpsProxySockets) s.destroy()
    for (const s of socks4Sockets) s.destroy()
    await Promise.all([
      httpProxy.close(),
      socks5Proxy.close(),
      closeServer(httpsProxyServer),
      closeServer(socks4Server),
      closeServer(origin),
      closeServer(echoServer),
    ])
  }
})

test('proxy bridge blocks DNS-rebound loopback targets in production mode and self-port rebinding', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.headers.host ?? ''}`)
  })
  const originPort = await listen(origin)
  const httpProxy = await createMockHttpProxy()

  let prefs = { mode: 'direct', url: '', bypass: '' }
  let dialDirectCalls = 0
  const dnsLookup = async (host) => {
    if (host === 'rebind-v4.example') return [{ address: '127.0.0.1', family: 4 }]
    if (host === 'rebind-v6.example') return [{ address: '::1', family: 6 }]
    if (host === 'rebind-zero.example') return [{ address: '0.0.0.0', family: 4 }]
    if (host === 'rebind-mapped.example') return [{ address: '::ffff:127.0.0.1', family: 6 }]
    if (host === 'mixed-loopback.example') {
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]
    }
    if (host === 'safe-public.example') return [{ address: '93.184.216.34', family: 4 }]
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  }

  // Production default: allowLoopbackTargets is false.
  const prodBridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    dnsLookup,
    dialDirect(opts) {
      dialDirectCalls += 1
      // Redirect the synthetic public IP to our local mock origin for positive control only.
      return net.connect({ host: opts.host === '93.184.216.34' ? '127.0.0.1' : opts.host, port: opts.port })
    },
  })
  const prodAuth = `Basic ${Buffer.from(`${new URL(prodBridge.proxyUrl).username}:${new URL(prodBridge.proxyUrl).password}`).toString('base64')}`

  // Even when allowLoopbackTargets is true, DNS rebinding to bridge's own port must be refused.
  let selfPortDialCalls = 0
  const allowLoopbackBridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    dnsLookup,
    dialDirect(opts) {
      selfPortDialCalls += 1
      return net.connect(opts)
    },
  })
  const allowLoopbackAuth = `Basic ${Buffer.from(`${new URL(allowLoopbackBridge.proxyUrl).username}:${new URL(allowLoopbackBridge.proxyUrl).password}`).toString('base64')}`

  const sendHttp = (port, auth, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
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

  const sendConnect = (port, auth, authority) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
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
    // 1. Direct mode under production default blocks all DNS-rebound loopback targets with 403 and 0 dials.
    for (const host of [
      'rebind-v4.example',
      'rebind-v6.example',
      'rebind-zero.example',
      'rebind-mapped.example',
      'mixed-loopback.example',
    ]) {
      const httpRes = await sendHttp(prodBridge.port, prodAuth, `http://${host}:${String(originPort)}/api`, `${host}:${String(originPort)}`)
      assert.equal(httpRes.status, 403, `direct HTTP to ${host} must return 403`)
      assert.equal(httpRes.body, 'Loopback target refused')
      assert.equal(await sendConnect(prodBridge.port, prodAuth, `${host}:${String(originPort)}`), 403, `direct CONNECT to ${host} must return 403`)
    }
    assert.equal((await sendHttp(prodBridge.port, prodAuth, `http://rebind-v4.example:${String(prodBridge.port)}/`, `rebind-v4.example:${String(prodBridge.port)}`)).status, 403)
    assert.equal(await sendConnect(prodBridge.port, prodAuth, `rebind-v6.example:${String(prodBridge.port)}`), 403)
    assert.equal(dialDirectCalls, 0, 'DNS-rebound loopback targets must never invoke dialDirect')

    // 2. Upstream proxy mode under production default also blocks DNS-rebound loopback with 0 proxy connections.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
    assert.equal((await sendHttp(prodBridge.port, prodAuth, `http://rebind-v4.example:${String(originPort)}/api`, `rebind-v4.example:${String(originPort)}`)).status, 403)
    assert.equal(await sendConnect(prodBridge.port, prodAuth, `rebind-v6.example:${String(originPort)}`), 403)
    assert.equal(httpProxy.stats.connections, 0, 'upstream proxy must receive 0 connections for DNS-rebound loopback target')

    // 3. Positive control: non-loopback public target succeeds normally in production direct mode.
    prefs = { mode: 'direct', url: '', bypass: '' }
    const okRes = await sendHttp(prodBridge.port, prodAuth, `http://safe-public.example:${String(originPort)}/ok`, `safe-public.example:${String(originPort)}`)
    assert.deepEqual(okRes, { status: 200, body: `ok:safe-public.example:${String(originPort)}` })
    assert.equal(dialDirectCalls, 1)

    // 4. Even with allowLoopbackTargets: true, DNS rebinding to bridge's own port is refused with 0 dials.
    assert.equal((await sendHttp(allowLoopbackBridge.port, allowLoopbackAuth, `http://rebind-v4.example:${String(allowLoopbackBridge.port)}/`, `rebind-v4.example:${String(allowLoopbackBridge.port)}`)).status, 403)
    assert.equal(await sendConnect(allowLoopbackBridge.port, allowLoopbackAuth, `rebind-v4.example:${String(allowLoopbackBridge.port)}`), 403)
    assert.equal(selfPortDialCalls, 0)
  } finally {
    await Promise.all([prodBridge.close(), allowLoopbackBridge.close(), httpProxy.close(), closeServer(origin)])
  }
})

test('proxy bridge refuses RFC 9112 Host-rewriting fallback for hostnames while preserving literal-IP and candidate fallback', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`${req.method}:${req.url}:${req.headers.host ?? ''}`)
  })
  const originPort = await listen(origin)

  // RFC 9112 §3.2.2 forward-only proxy: rejects CONNECT (403/405) and derives Host from
  // the absolute-URI authority on plain HTTP requests.
  let connectRejectStatus = 403
  const seenConnects = []
  const seenHttpRequests = []
  const rfcForwardOnlyProxy = http.createServer((req, res) => {
    const target = new URL(req.url)
    seenHttpRequests.push({ method: req.method, url: req.url, host: target.host })
    const upstream = http.request({
      host: target.hostname,
      port: Number(target.port || 80),
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: { ...req.headers, host: target.host },
    }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end('Bad Gateway')
    })
    req.pipe(upstream)
  })
  rfcForwardOnlyProxy.on('connect', (req, clientSocket) => {
    seenConnects.push(req.url)
    clientSocket.end(`HTTP/1.1 ${String(connectRejectStatus)} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
  })
  const forwardOnlyPort = await listen(rfcForwardOnlyProxy)
  const connectCapableProxy = await createMockHttpProxy()

  const dnsLookup = async (host) => {
    if (host === 'portal.example') return [{ address: '127.0.0.1', family: 4 }]
    if (host === 'meta-evil.example') return [{ address: '169.254.169.254', family: 4 }]
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  }

  let prefs = { mode: 'custom', url: `http://127.0.0.1:${String(forwardOnlyPort)}`, bypass: '' }
  let pacString = 'DIRECT'
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => pacString,
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    dnsLookup,
    timeoutMs: 3000,
  })
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const auth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const sendReq = (targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.guestPort,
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

  try {
    // 1. Resolved hostname when single configured proxy refuses CONNECT (403/405): fails closed
    //    with 502 and sends 0 absolute-form requests so RFC 9112 §3.2.2 cannot overwrite Host.
    for (const status of [403, 405]) {
      connectRejectStatus = status
      seenConnects.length = 0
      seenHttpRequests.length = 0
      const r = await sendReq(`http://portal.example:${String(originPort)}/page`, `portal.example:${String(originPort)}`)
      assert.equal(r.status, 502, `CONNECT ${String(status)} for resolved hostname must fail closed instead of misrouting Host`)
      assert.deepEqual(seenConnects, [`127.0.0.1:${String(originPort)}`])
      assert.equal(seenHttpRequests.length, 0)
    }

    // 2. Literal-IP targets still use absolute-form HTTP directly (Host === IP, no virtual-host conflict).
    seenConnects.length = 0
    seenHttpRequests.length = 0
    const ipRes = await sendReq(`http://127.0.0.1:${String(originPort)}/literal-ip`, `127.0.0.1:${String(originPort)}`)
    assert.deepEqual(ipRes, { status: 200, body: `GET:/literal-ip:127.0.0.1:${String(originPort)}` })
    assert.equal(seenConnects.length, 0)
    assert.equal(seenHttpRequests.length, 1)

    // 3. Multi-candidate PAC fallback advances cleanly past CONNECT refusal to a CONNECT-capable proxy
    //    while keeping the original virtual host intact.
    connectRejectStatus = 403
    seenConnects.length = 0
    seenHttpRequests.length = 0
    prefs = { mode: 'system', url: '', bypass: '' }
    pacString = `PROXY 127.0.0.1:${String(forwardOnlyPort)}; PROXY 127.0.0.1:${String(connectCapableProxy.port)}`
    const fallbackRes = await sendReq(`http://portal.example:${String(originPort)}/fallback`, `portal.example:${String(originPort)}`)
    assert.deepEqual(fallbackRes, { status: 200, body: `GET:/fallback:portal.example:${String(originPort)}` })
    assert.deepEqual(seenConnects, [`127.0.0.1:${String(originPort)}`])
    assert.equal(seenHttpRequests.length, 0)
    assert.deepEqual(connectCapableProxy.seen.connect, [`127.0.0.1:${String(originPort)}`])

    // 4. Metadata DNS targets remain blocked with 403 and 0 connections to any proxy candidate.
    seenConnects.length = 0
    const beforeCapable = connectCapableProxy.stats.connections
    const metaRes = await sendReq(`http://meta-evil.example:${String(originPort)}/latest/meta-data/`, `meta-evil.example:${String(originPort)}`)
    assert.equal(metaRes.status, 403)
    assert.equal(seenConnects.length, 0)
    assert.equal(connectCapableProxy.stats.connections, beforeCapable)
  } finally {
    await Promise.all([bridge.close(), closeServer(rfcForwardOnlyProxy), connectCapableProxy.close(), closeServer(origin)])
  }
})

test('proxy bridge fails over across verified multi-address DNS records without re-resolving or starving proxy setup', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.url}:${req.headers.host ?? ''}`)
  })
  const originPort = await listen(origin)

  // 1. Mock IPv4-only HTTP CONNECT proxy rejecting IPv6 with 502 and accepting 127.0.0.1.
  const seenHttpConnects = []
  const httpFailoverProxy = http.createServer((_req, res) => res.writeHead(405).end())
  const httpProxySockets = new Set()
  httpFailoverProxy.on('connect', (req, clientSocket, head) => {
    httpProxySockets.add(clientSocket)
    clientSocket.once('close', () => httpProxySockets.delete(clientSocket))
    seenHttpConnects.push(req.url)
    if (req.url.startsWith('[')) {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    const colon = req.url.lastIndexOf(':')
    const upstream = net.connect({ host: req.url.slice(0, colon), port: Number(req.url.slice(colon + 1)) }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    httpProxySockets.add(upstream)
    upstream.once('close', () => httpProxySockets.delete(upstream))
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  const httpProxyPort = await listen(httpFailoverProxy)

  // 2. Mock IPv4-only SOCKS5 proxy rejecting ATYP 0x04 (IPv6) with code 0x04 and accepting 0x01 (IPv4),
  //    with configurable greeting delay to verify multi-address DNS does not cut proxy setup budget.
  const seenSocks5Atyps = []
  const socks5Sockets = new Set()
  let socks5GreetingDelayMs = 0
  const socks5FailoverServer = net.createServer((client) => {
    socks5Sockets.add(client)
    client.once('close', () => socks5Sockets.delete(client))
    let stage = 'greeting'
    let buf = Buffer.alloc(0)
    const handleRequest = () => {
      if (stage !== 'request' || buf.length < 4) return
      const atyp = buf[3]
      const needed = atyp === 0x01 ? 10 : atyp === 0x04 ? 22 : -1
      if (needed < 0 || buf.length < needed) return
      seenSocks5Atyps.push(atyp)
      const port = buf.readUInt16BE(needed - 2)
      if (atyp === 0x04) {
        client.end(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        return
      }
      const host = `${String(buf[4])}.${String(buf[5])}.${String(buf[6])}.${String(buf[7])}`
      const leftover = buf.subarray(needed)
      client.off('data', onData)
      const upstream = net.connect({ host, port }, () => {
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
        if (leftover.length) upstream.write(leftover)
        client.pipe(upstream)
        upstream.pipe(client)
      })
      socks5Sockets.add(upstream)
      upstream.once('close', () => socks5Sockets.delete(upstream))
      upstream.on('error', () => client.destroy())
      client.on('error', () => upstream.destroy())
    }
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 'greeting') {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return
        buf = buf.subarray(2 + buf[1])
        stage = 'greeting-wait'
        const finishGreeting = () => {
          if (client.destroyed) return
          client.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
          handleRequest()
        }
        if (socks5GreetingDelayMs > 0) {
          const timer = setTimeout(finishGreeting, socks5GreetingDelayMs)
          timer.unref?.()
        } else {
          finishGreeting()
        }
        return
      }
      handleRequest()
    }
    client.on('data', onData)
  })
  const socks5Port = await listen(socks5FailoverServer)

  // 3. Mock SOCKS4 proxy rejecting first IPv4 (198.51.100.1) with 0x5b and accepting 127.0.0.1.
  const seenSocks4Ips = []
  const socks4Sockets = new Set()
  const socks4FailoverServer = net.createServer((client) => {
    socks4Sockets.add(client)
    client.once('close', () => socks4Sockets.delete(client))
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length < 9) return
      const nul = buf.indexOf(0x00, 8)
      if (nul < 0) return
      const port = buf.readUInt16BE(2)
      const ip = `${String(buf[4])}.${String(buf[5])}.${String(buf[6])}.${String(buf[7])}`
      const leftover = buf.subarray(nul + 1)
      seenSocks4Ips.push(ip)
      client.off('data', onData)
      if (ip !== '127.0.0.1') {
        client.end(Buffer.from([0x00, 0x5b, 0, 0, 0, 0, 0, 0]))
        return
      }
      const upstream = net.connect({ host: ip, port }, () => {
        client.write(Buffer.from([0x00, 0x5a, 0, 0, 0, 0, 0, 0]))
        if (leftover.length) upstream.write(leftover)
        client.pipe(upstream)
        upstream.pipe(client)
      })
      socks4Sockets.add(upstream)
      upstream.once('close', () => socks4Sockets.delete(upstream))
      upstream.on('error', () => client.destroy())
      client.on('error', () => upstream.destroy())
    }
    client.on('data', onData)
  })
  const socks4Port = await listen(socks4FailoverServer)

  let dnsCalls = 0
  const dnsLookup = async (host) => {
    dnsCalls += 1
    if (host === 'dualstack.example') {
      return [
        { address: '2001:db8::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ]
    }
    if (host === 'multi-v4.example') {
      return [
        { address: '2001:db8::1', family: 6 },
        { address: '198.51.100.1', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]
    }
    if (host === 'slow-setup.example') {
      return [
        { address: '127.0.0.1', family: 4 },
        { address: '198.51.100.1', family: 4 },
      ]
    }
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  }

  let prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxyPort)}`, bypass: '' }
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    dnsLookup,
    timeoutMs: 4000,
  })
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const auth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const slowSetupBridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'custom', url: `socks5://127.0.0.1:${String(socks5Port)}`, bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    dnsLookup,
    timeoutMs: 900,
  })
  const slowSetupAuth = `Basic ${Buffer.from(`${new URL(slowSetupBridge.proxyUrl).username}:${new URL(slowSetupBridge.proxyUrl).password}`).toString('base64')}`

  const sendHttp = (port, proxyAuth, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: targetUrl,
      headers: { host: hostHeader, 'proxy-authorization': proxyAuth, connection: 'close' },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })

  try {
    // 1. HTTP CONNECT fails over from rejected IPv6 to verified IPv4 without re-resolving DNS (guest strict listener).
    dnsCalls = 0
    const httpRes = await sendHttp(bridge.guestPort, auth, `http://dualstack.example:${String(originPort)}/via-http`, `dualstack.example:${String(originPort)}`)
    assert.deepEqual(httpRes, { status: 200, body: `ok:/via-http:dualstack.example:${String(originPort)}` })
    assert.deepEqual(seenHttpConnects, [`[2001:db8::1]:${String(originPort)}`, `127.0.0.1:${String(originPort)}`])
    assert.equal(dnsCalls, 1, 'HTTP CONNECT failover must reuse initial DNS records without re-resolving')

    // 2. SOCKS5 fails over from rejected IPv6 (0x04) to verified IPv4 (0x01) without re-resolving DNS.
    prefs = { mode: 'custom', url: `socks5://127.0.0.1:${String(socks5Port)}`, bypass: '' }
    dnsCalls = 0
    const s5Res = await sendHttp(bridge.guestPort, auth, `http://dualstack.example:${String(originPort)}/via-s5`, `dualstack.example:${String(originPort)}`)
    assert.deepEqual(s5Res, { status: 200, body: `ok:/via-s5:dualstack.example:${String(originPort)}` })
    assert.deepEqual(seenSocks5Atyps, [0x04, 0x01])
    assert.equal(dnsCalls, 1, 'SOCKS5 failover must reuse initial DNS records without re-resolving')

    // 3. SOCKS4 skips IPv6, fails over from rejected 198.51.100.1 to verified 127.0.0.1 without re-resolving DNS.
    prefs = { mode: 'custom', url: `socks4://127.0.0.1:${String(socks4Port)}`, bypass: '' }
    dnsCalls = 0
    const s4Res = await sendHttp(bridge.guestPort, auth, `http://multi-v4.example:${String(originPort)}/via-s4`, `multi-v4.example:${String(originPort)}`)
    assert.deepEqual(s4Res, { status: 200, body: `ok:/via-s4:multi-v4.example:${String(originPort)}` })
    assert.deepEqual(seenSocks4Ips, ['198.51.100.1', '127.0.0.1'])
    assert.equal(dnsCalls, 1, 'SOCKS4 failover must reuse initial DNS records without re-resolving')

    // 4. Slow proxy greeting exceeding one address's slice (> 450ms of 900ms budget for 2 DNS records)
    //    must still succeed because proxy setup uses the full candidate deadline.
    socks5GreetingDelayMs = 550
    dnsCalls = 0
    const slowRes = await sendHttp(
      slowSetupBridge.port,
      slowSetupAuth,
      `http://slow-setup.example:${String(originPort)}/slow-setup`,
      `slow-setup.example:${String(originPort)}`,
    )
    assert.deepEqual(slowRes, { status: 200, body: `ok:/slow-setup:slow-setup.example:${String(originPort)}` })
    assert.equal(dnsCalls, 1)
  } finally {
    socks5GreetingDelayMs = 0
    await Promise.all([bridge.close(), slowSetupBridge.close()])
    for (const s of httpProxySockets) s.destroy()
    for (const s of socks5Sockets) s.destroy()
    for (const s of socks4Sockets) s.destroy()
    await Promise.all([
      closeServer(httpFailoverProxy),
      closeServer(socks5FailoverServer),
      closeServer(socks4FailoverServer),
      closeServer(origin),
    ])
  }
})

test('proxy bridge stops multi-address and candidate retries on bridge.close() and downstream client disconnect', async () => {
  const origin = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  const originPort = await listen(origin)

  const dnsLookup = async (host) => {
    if (host === 'cancel-dual.example') {
      return [
        { address: '2001:db8::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ]
    }
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  }

  // Helper mock HTTP proxy that holds the first CONNECT until released, tracking all TCP
  // connections and CONNECT authorities (including after close/abort).
  const createHoldHttpProxy = async () => {
    const sockets = new Set()
    const seenConnects = []
    let tcpConnections = 0
    let firstConnectArrived
    let firstSocketClosed
    const waitForFirstConnect = () => new Promise(resolve => { firstConnectArrived = resolve })
    const waitForFirstSocketClose = () => new Promise(resolve => { firstSocketClosed = resolve })
    let heldSocket = null
    const server = http.createServer((_req, res) => res.writeHead(405).end())
    server.on('connection', (sock) => {
      tcpConnections += 1
      sockets.add(sock)
      sock.on('error', () => {})
      sock.once('close', () => sockets.delete(sock))
    })
    server.on('connect', (req, clientSocket) => {
      seenConnects.push(req.url)
      if (!heldSocket) {
        heldSocket = clientSocket
        clientSocket.resume()
        const onPeerGone = () => { firstSocketClosed?.() }
        clientSocket.once('end', onPeerGone)
        clientSocket.once('close', onPeerGone)
        firstConnectArrived?.(clientSocket)
        return
      }
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
    const port = await listen(server)
    return {
      port,
      get tcpConnections() { return tcpConnections },
      seenConnects,
      waitForFirstConnect,
      waitForFirstSocketClose,
      releaseHeldWith502() {
        const sock = heldSocket
        heldSocket = null
        if (sock && !sock.destroyed && sock.writable) {
          sock.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        }
      },
      resetCounts() {
        tcpConnections = 0
        seenConnects.length = 0
        heldSocket = null
      },
      async close() {
        for (const s of sockets) s.destroy()
        await closeServer(server)
      },
    }
  }

  // Helper mock SOCKS5 proxy that completes greeting then holds the first CONNECT reply.
  const createHoldSocks5Proxy = async () => {
    const sockets = new Set()
    const seenAtyps = []
    let tcpConnections = 0
    let firstRequestArrived
    let heldSocket = null
    const waitForFirstRequest = () => new Promise(resolve => { firstRequestArrived = resolve })
    const server = net.createServer((client) => {
      tcpConnections += 1
      sockets.add(client)
      client.on('error', () => {})
      client.once('close', () => sockets.delete(client))
      let stage = 'greeting'
      let buf = Buffer.alloc(0)
      client.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (stage === 'greeting') {
          if (buf.length < 2 || buf.length < 2 + buf[1]) return
          buf = buf.subarray(2 + buf[1])
          client.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        }
        if (stage === 'request') {
          if (buf.length < 4) return
          const atyp = buf[3]
          const needed = atyp === 0x01 ? 10 : atyp === 0x04 ? 22 : -1
          if (needed < 0 || buf.length < needed) return
          buf = buf.subarray(needed)
          seenAtyps.push(atyp)
          if (!heldSocket) {
            heldSocket = client
            firstRequestArrived?.(client)
            return
          }
          client.end(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        }
      })
    })
    const port = await listen(server)
    return {
      port,
      get tcpConnections() { return tcpConnections },
      seenAtyps,
      waitForFirstRequest,
      releaseHeldWithError() {
        const sock = heldSocket
        heldSocket = null
        if (sock && !sock.destroyed && sock.writable) {
          sock.end(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        }
      },
      async close() {
        for (const s of sockets) s.destroy()
        await closeServer(server)
      },
    }
  }

  const httpProxy1 = await createHoldHttpProxy()
  const httpProxy2 = await createHoldHttpProxy()
  const socks5Proxy = await createHoldSocks5Proxy()

  try {
    // 1. bridge.close() during pending multi-address HTTP CONNECT tunnel must tear down the
    //    in-flight proxy socket and never dial the second DNS address or fallback proxy after close().
    const closeBridge = await createProxyBridge({
      getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),
      resolveSystemProxy: async () => `PROXY 127.0.0.1:${String(httpProxy1.port)}; PROXY 127.0.0.1:${String(httpProxy2.port)}`,
      getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
      allowLoopbackTargets: true,
      allowGuestLoopbackTargets: true,
      dnsLookup,
      timeoutMs: 4000,
    })
    const closeGuestCreds = closeBridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: closeBridge.guestPort, realm: 'DS Bot' })
    const closeAuth = `Basic ${Buffer.from(`${closeGuestCreds.username}:${closeGuestCreds.password}`).toString('base64')}`
    const firstConnectP = httpProxy1.waitForFirstConnect()
    const firstCloseP = httpProxy1.waitForFirstSocketClose()
    const connectReq = http.request({
      host: '127.0.0.1',
      port: closeBridge.guestPort,
      method: 'CONNECT',
      path: `cancel-dual.example:${String(originPort)}`,
      headers: { 'proxy-authorization': closeAuth },
    })
    connectReq.on('error', () => {})
    connectReq.end()

    await firstConnectP
    assert.deepEqual(httpProxy1.seenConnects, [`[2001:db8::1]:${String(originPort)}`])
    await closeBridge.close()
    const closedByBridge = await Promise.race([
      firstCloseP.then(() => true),
      new Promise(r => setTimeout(() => r(false), 150)),
    ])
    httpProxy1.releaseHeldWith502()
    await new Promise(r => setTimeout(r, 80))
    assert.equal(httpProxy1.tcpConnections, 1, 'bridge.close() must prevent any second TCP dial to upstream proxy')
    assert.deepEqual(httpProxy1.seenConnects, [`[2001:db8::1]:${String(originPort)}`])
    assert.equal(httpProxy2.tcpConnections, 0, 'bridge.close() must prevent candidate fallback after close')
    assert.equal(closedByBridge, true, 'bridge.close() must tear down in-flight proxy handshake socket immediately')

    // 2. Downstream client disconnect during pending multi-address HTTP CONNECT tunnel and plain HTTP
    //    forwarding must abort in-flight handshake and never dial the second DNS address.
    httpProxy1.resetCounts()
    httpProxy2.resetCounts()
    const liveBridge = await createProxyBridge({
      getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),
      resolveSystemProxy: async () => `PROXY 127.0.0.1:${String(httpProxy1.port)}; PROXY 127.0.0.1:${String(httpProxy2.port)}`,
      getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
      allowLoopbackTargets: true,
      allowGuestLoopbackTargets: true,
      dnsLookup,
      timeoutMs: 4000,
    })
    const liveGuestCreds = liveBridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: liveBridge.guestPort, realm: 'DS Bot' })
    const liveAuth = `Basic ${Buffer.from(`${liveGuestCreds.username}:${liveGuestCreds.password}`).toString('base64')}`

    try {
      // 2a. CONNECT tunnel client disconnect.
      const connArrived = httpProxy1.waitForFirstConnect()
      const connClosed = httpProxy1.waitForFirstSocketClose()
      const abortConnectReq = http.request({
        host: '127.0.0.1',
        port: liveBridge.guestPort,
        method: 'CONNECT',
        path: `cancel-dual.example:${String(originPort)}`,
        headers: { 'proxy-authorization': liveAuth },
      })
      abortConnectReq.on('error', () => {})
      abortConnectReq.end()
      await connArrived
      abortConnectReq.destroy()
      const closedOnConnectAbort = await Promise.race([
        connClosed.then(() => true),
        new Promise(r => setTimeout(() => r(false), 150)),
      ])
      httpProxy1.releaseHeldWith502()
      await new Promise(r => setTimeout(r, 80))
      assert.equal(httpProxy1.tcpConnections, 1, 'CONNECT client disconnect must stop multi-address retry')
      assert.deepEqual(httpProxy1.seenConnects, [`[2001:db8::1]:${String(originPort)}`])
      assert.equal(httpProxy2.tcpConnections, 0, 'CONNECT client disconnect must stop candidate fallback')
      assert.equal(closedOnConnectAbort, true, 'CONNECT client disconnect must tear down in-flight proxy socket')

      // 2b. Plain HTTP forwarding client disconnect during IP-pinned CONNECT.
      httpProxy1.resetCounts()
      httpProxy2.resetCounts()
      const httpArrived = httpProxy1.waitForFirstConnect()
      const httpClosed = httpProxy1.waitForFirstSocketClose()
      const abortHttpReq = http.request({
        host: '127.0.0.1',
        port: liveBridge.guestPort,
        method: 'GET',
        path: `http://cancel-dual.example:${String(originPort)}/abort-me`,
        headers: { host: `cancel-dual.example:${String(originPort)}`, 'proxy-authorization': liveAuth, connection: 'close' },
      })
      abortHttpReq.on('error', () => {})
      abortHttpReq.end()
      await httpArrived
      abortHttpReq.destroy()
      const closedOnHttpAbort = await Promise.race([
        httpClosed.then(() => true),
        new Promise(r => setTimeout(() => r(false), 150)),
      ])
      httpProxy1.releaseHeldWith502()
      await new Promise(r => setTimeout(r, 80))
      assert.equal(httpProxy1.tcpConnections, 1, 'HTTP client disconnect must stop multi-address CONNECT retry')
      assert.deepEqual(httpProxy1.seenConnects, [`[2001:db8::1]:${String(originPort)}`])
      assert.equal(httpProxy2.tcpConnections, 0, 'HTTP client disconnect must stop candidate fallback')
      assert.equal(closedOnHttpAbort, true, 'HTTP client disconnect must tear down in-flight proxy socket')
    } finally {
      await liveBridge.close()
    }

    // 3. bridge.close() during pending multi-address SOCKS5 handshake must stop IPv4 retry after close().
    const socksCloseBridge = await createProxyBridge({
      getPrefs: () => ({ mode: 'custom', url: `socks5://127.0.0.1:${String(socks5Proxy.port)}`, bypass: '' }),
      resolveSystemProxy: async () => 'DIRECT',
      getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
      allowLoopbackTargets: true,
      dnsLookup,
      timeoutMs: 4000,
    })
    const socksAuth = `Basic ${Buffer.from(`${new URL(socksCloseBridge.proxyUrl).username}:${new URL(socksCloseBridge.proxyUrl).password}`).toString('base64')}`
    const socksArrived = socks5Proxy.waitForFirstRequest()
    const socksReq = http.request({
      host: '127.0.0.1',
      port: socksCloseBridge.port,
      method: 'CONNECT',
      path: `cancel-dual.example:${String(originPort)}`,
      headers: { 'proxy-authorization': socksAuth },
    })
    socksReq.on('error', () => {})
    socksReq.end()

    await socksArrived
    assert.deepEqual(socks5Proxy.seenAtyps, [0x04])
    await socksCloseBridge.close()
    socks5Proxy.releaseHeldWithError()
    await new Promise(r => setTimeout(r, 80))
    assert.equal(socks5Proxy.tcpConnections, 1, 'bridge.close() must prevent second SOCKS5 dial after close')
    assert.deepEqual(socks5Proxy.seenAtyps, [0x04])
  } finally {
    await Promise.all([httpProxy1.close(), httpProxy2.close(), socks5Proxy.close(), closeServer(origin)])
  }
})

test('proxy bridge handles CONNECT early data cancellation, 64 KiB cap, trailing-data error close, and lossless ordering', async () => {
  // Raw TCP origin that collects exact tunnel payload bytes until client EOF and echoes length.
  let originReceived = Buffer.alloc(0)
  let originDoneResolve
  const waitOriginDone = () => new Promise(resolve => { originDoneResolve = resolve })
  const originSockets = new Set()
  const tcpOrigin = net.createServer((sock) => {
    originSockets.add(sock)
    sock.on('error', () => {})
    sock.once('close', () => originSockets.delete(sock))
    const chunks = []
    sock.on('data', (c) => chunks.push(c))
    sock.once('end', () => {
      originReceived = Buffer.concat(chunks)
      sock.end(`LEN:${String(originReceived.length)}`)
      originDoneResolve?.(originReceived)
    })
  })
  const originPort = await listen(tcpOrigin)

  // Controllable upstream HTTP CONNECT proxy.
  let proxyMode = 'hold-502' // 'hold-502' | 'immediate-502' | 'hold-ok'
  let proxyAttempts = 0
  const proxySockets = new Set()
  let heldProxyConnect = null
  let firstConnectArrived
  let firstProxySocketEnded
  const waitForConnect = () => new Promise(resolve => { firstConnectArrived = resolve })
  const waitForProxyPeerEnd = () => new Promise(resolve => { firstProxySocketEnded = resolve })
  const upstreamProxy = http.createServer((_req, res) => res.writeHead(405).end())
  upstreamProxy.on('connection', (sock) => {
    proxySockets.add(sock)
    sock.on('error', () => {})
    sock.once('close', () => proxySockets.delete(sock))
  })
  upstreamProxy.on('connect', (req, clientSocket, head) => {
    proxyAttempts += 1
    if (proxyMode === 'immediate-502') {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    if (!heldProxyConnect) {
      heldProxyConnect = { req, clientSocket, head }
      clientSocket.resume()
      const onEnd = () => { firstProxySocketEnded?.() }
      clientSocket.once('end', onEnd)
      clientSocket.once('close', onEnd)
      firstConnectArrived?.(heldProxyConnect)
      return
    }
    clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  })
  const proxyPort = await listen(upstreamProxy)

  const releaseHeldProxy = () => {
    const held = heldProxyConnect
    heldProxyConnect = null
    if (!held) return
    const { req, clientSocket, head } = held
    if (clientSocket.destroyed || !clientSocket.writable) return
    if (proxyMode === 'hold-502') {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    // hold-ok: connect to the pinned target authority and establish tunnel.
    const colon = req.url.lastIndexOf(':')
    const host = req.url.slice(0, colon)
    const port = Number(req.url.slice(colon + 1))
    const up = net.connect({ host, port }, () => {
      if (clientSocket.destroyed) { up.destroy(); return }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      clientSocket.pipe(up)
      up.pipe(clientSocket)
    })
    proxySockets.add(up)
    up.once('close', () => proxySockets.delete(up))
    up.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => up.destroy())
  }

  const dnsLookup = async (host) => {
    if (host === 'early-abort-dual.example') {
      return [
        { address: '2001:db8::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ]
    }
    if (host === 'early-overflow.example') {
      // Short yield so multi-packet >64 KiB early data arrives before proxy dial starts.
      await new Promise(r => setTimeout(r, 30))
      return [{ address: '127.0.0.1', family: 4 }]
    }
    if (host === 'early-fail.example' || host === 'early-ok.example') {
      return [{ address: '127.0.0.1', family: 4 }]
    }
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  }

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'custom', url: `http://127.0.0.1:${String(proxyPort)}`, bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    dnsLookup,
    timeoutMs: 4000,
  })
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const auth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const connectRaw = () => new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: bridge.guestPort }, () => resolve(sock))
    sock.once('error', reject)
  })

  try {
    // 1. Negative: client sends CONNECT, writes early tunnel bytes during first upstream handshake,
    //    then calls end() (FIN). Bridge must consume early bytes so 'end' fires immediately,
    //    canceling the in-flight proxy dial and preventing retry to the second DNS address.
    proxyMode = 'hold-502'
    proxyAttempts = 0
    heldProxyConnect = null
    const c1Arrived = waitForConnect()
    const c1PeerEnd = waitForProxyPeerEnd()
    const sock1 = await connectRaw()
    sock1.on('error', () => {})
    sock1.write(
      `CONNECT early-abort-dual.example:${String(originPort)} HTTP/1.1\r\n`
      + `Host: early-abort-dual.example:${String(originPort)}\r\n`
      + `Proxy-Authorization: ${auth}\r\n\r\n`,
    )
    await c1Arrived
    assert.equal(proxyAttempts, 1)
    // Write early tunnel payload and half-close before proxy replies.
    sock1.write('EARLY-BEFORE-END')
    sock1.end()
    const peerEndedEarly = await Promise.race([
      c1PeerEnd.then(() => true),
      new Promise(r => setTimeout(() => r(false), 150)),
    ])
    releaseHeldProxy()
    await new Promise(r => setTimeout(r, 80))
    assert.equal(proxyAttempts, 1, 'early data + end() during CONNECT handshake must cancel retry to second DNS address')
    assert.equal(peerEndedEarly, true, 'bridge must tear down upstream proxy socket immediately after early data + FIN')
    sock1.destroy()

    // 2. Negative: >64 KiB early data before 200 returns 413 Payload Too Large with 0 proxy attempts.
    proxyMode = 'hold-502'
    proxyAttempts = 0
    heldProxyConnect = null
    const sock2 = await connectRaw()
    sock2.on('error', () => {})
    const resp2 = new Promise((resolve) => {
      const chunks = []
      sock2.on('data', (c) => chunks.push(c))
      sock2.once('close', () => resolve(Buffer.concat(chunks).toString('latin1')))
    })
    const oversized = Buffer.alloc(64 * 1024 + 128, 0x78)
    sock2.write(Buffer.concat([
      Buffer.from(
        `CONNECT early-overflow.example:${String(originPort)} HTTP/1.1\r\n`
        + `Host: early-overflow.example:${String(originPort)}\r\n`
        + `Proxy-Authorization: ${auth}\r\n\r\n`,
      ),
      oversized,
    ]))
    const rawResp2 = await Promise.race([
      resp2,
      new Promise((_, reject) => setTimeout(() => reject(new Error('413 response timed out')), 1500)),
    ])
    assert.match(rawResp2, /^HTTP\/1\.1 413 Payload Too Large\r\n/u)
    assert.equal(proxyAttempts, 0, 'oversized >64 KiB early CONNECT data must return 413 with 0 proxy dials')

    // 3. Negative (FD leak guard): failed CONNECT with unread trailing client bytes must still
    //    close the server-side socket promptly even when the client never calls end().
    proxyMode = 'immediate-502'
    proxyAttempts = 0
    heldProxyConnect = null
    const sock3 = await connectRaw()
    sock3.on('error', () => {})
    const sock3ClosedP = new Promise((resolve) => {
      sock3.once('close', () => resolve(true))
    })
    const resp3 = new Promise((resolve) => {
      const chunks = []
      sock3.on('data', (c) => chunks.push(c))
      sock3.once('end', () => resolve(Buffer.concat(chunks).toString('latin1')))
      sock3.once('close', () => resolve(Buffer.concat(chunks).toString('latin1')))
    })
    sock3.write(
      `CONNECT early-fail.example:${String(originPort)} HTTP/1.1\r\n`
      + `Host: early-fail.example:${String(originPort)}\r\n`
      + `Proxy-Authorization: ${auth}\r\n\r\n`
      + 'TRAILING-CLIENT-BYTES-WITHOUT-FIN',
    )
    const rawResp3 = await Promise.race([
      resp3,
      new Promise((_, reject) => setTimeout(() => reject(new Error('502 trailing-data close timed out')), 1500)),
    ])
    assert.match(rawResp3, /^HTTP\/1\.1 502 Bad Gateway\r\n/u)
    assert.equal(proxyAttempts, 1)
    // Probe the peer without calling sock3.end(): if the bridge destroyed its server-side FD
    // (instead of leaving it half-open after pause()+end()), the kernel immediately RSTs this write.
    if (!sock3.destroyed && sock3.writable) sock3.write('FD-CLOSED-PROBE')
    const serverFdClosed = await Promise.race([
      sock3ClosedP,
      new Promise(r => setTimeout(() => r(false), 300)),
    ])
    assert.equal(serverFdClosed, true, 'bridge must destroy failed CONNECT socket FD rather than leaving it half-open')
    sock3.destroy()

    // 4. Positive: early tunnel bytes sent in head + additional chunks while upstream handshake is
    //    in-flight (client stays open) must arrive at origin in exact lossless order followed by
    //    post-200 tunnel bytes.
    proxyMode = 'hold-ok'
    proxyAttempts = 0
    heldProxyConnect = null
    originReceived = Buffer.alloc(0)
    const originDoneP = waitOriginDone()
    const c4Arrived = waitForConnect()
    const sock4 = await connectRaw()
    sock4.on('error', () => {})
    const headPart = 'HEAD-PART|'
    const earlyPart1 = 'EARLY-1|'
    const earlyPart2 = 'E'.repeat(16 * 1024) + '|EARLY-2|'
    const post200Part = 'AFTER-200-END'
    sock4.write(
      `CONNECT early-ok.example:${String(originPort)} HTTP/1.1\r\n`
      + `Host: early-ok.example:${String(originPort)}\r\n`
      + `Proxy-Authorization: ${auth}\r\n\r\n`
      + headPart,
    )
    await c4Arrived
    sock4.write(earlyPart1)
    sock4.write(earlyPart2)
    await new Promise(r => setTimeout(r, 30))

    let respBuf = Buffer.alloc(0)
    let established = false
    const tunnelReplyP = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Tunnel reply timed out')), 2000)
      const tailChunks = []
      sock4.on('data', (chunk) => {
        if (!established) {
          respBuf = Buffer.concat([respBuf, chunk])
          const sep = respBuf.indexOf('\r\n\r\n')
          if (sep >= 0) {
            const header = respBuf.subarray(0, sep).toString('latin1')
            assert.match(header, /^HTTP\/1\.1 200 Connection Established/u)
            established = true
            const extra = respBuf.subarray(sep + 4)
            if (extra.length) tailChunks.push(extra)
            sock4.write(post200Part)
            sock4.end()
          }
        } else {
          tailChunks.push(chunk)
        }
      })
      sock4.once('end', () => {
        clearTimeout(timer)
        resolve(Buffer.concat(tailChunks).toString('utf8'))
      })
    })

    releaseHeldProxy()
    const [originBytes, tunnelEcho] = await Promise.all([originDoneP, tunnelReplyP])
    const expectedPayload = `${headPart}${earlyPart1}${earlyPart2}${post200Part}`
    assert.equal(originBytes.toString('utf8'), expectedPayload, 'origin must receive head + early chunks + post-200 bytes in exact order')
    assert.equal(tunnelEcho, `LEN:${String(Buffer.byteLength(expectedPayload))}`)
    assert.equal(proxyAttempts, 1)
    sock4.destroy()
  } finally {
    await bridge.close()
    for (const s of proxySockets) s.destroy()
    for (const s of originSockets) s.destroy()
    await Promise.all([closeServer(upstreamProxy), closeServer(tcpOrigin)])
  }
})

test('proxy bridge fails closed on empty/NXDOMAIN/ENODATA DNS across HTTP/HTTPS/socks5/socks4 proxies, blocks SIIT/non-RFC5952 IPv6 metadata, and canonicalizes non-canonical IPv4 CONNECT targets', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.headers.host ?? ''}:${req.url ?? ''}`)
  })
  const originPort = await listen(origin)

  const echoServer = net.createServer((sock) => {
    sock.once('data', chunk => sock.end(Buffer.concat([Buffer.from('UP:'), chunk])))
  })
  const echoPort = await listen(echoServer)

  const httpProxy = await createMockHttpProxy()
  const socks5Proxy = await createMockSocks5Proxy()

  let httpsProxyConnections = 0
  const { key: httpsProxyKey, cert: httpsProxyCert } = createSelfSignedLoopbackCert()
  const httpsProxySockets = new Set()
  const httpsProxyServer = https.createServer({ key: httpsProxyKey, cert: httpsProxyCert }, (_req, res) => {
    res.writeHead(502).end()
  })
  httpsProxyServer.on('connection', () => { httpsProxyConnections += 1 })
  httpsProxyServer.on('connect', (_req, client) => {
    httpsProxySockets.add(client)
    client.once('close', () => httpsProxySockets.delete(client))
    client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
  })
  const httpsProxyPort = await listen(httpsProxyServer)

  let socks4Connections = 0
  const socks4Seen = []
  const socks4Sockets = new Set()
  const socks4Server = net.createServer((client) => {
    socks4Connections += 1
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
      socks4Seen.push({ host, port, isSocks4a })
      const up = net.connect(port, host === 'remote.test' ? '127.0.0.1' : host, () => {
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

  const dnsCalls = []
  const dnsMap = new Map([
    // P1: empty / NXDOMAIN / ENODATA / EAI_NONAME authoritative DNS responses
    ['empty-dns.example', () => []],
    ['nxdomain.example', () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) }],
    ['enodata.example', () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }) }],
    ['eai-noname.example', () => { throw Object.assign(new Error('EAI_NONAME'), { code: 'EAI_NONAME' }) }],
    ['remote.test', () => []],
    // P2 #1: non-RFC-5952 / SIIT / IPv4-compatible IPv6 metadata responses
    ['dns-fd00-padded.example', () => [{ address: 'fd00:0ec2::254', family: 6 }]],
    ['dns-fd00-expanded.example', () => [{ address: 'fd00:ec2:0:0:0:0:0:254', family: 6 }]],
    ['dns-v4mapped-zero.example', () => [{ address: '0::ffff:169.254.169.254', family: 6 }]],
    ['dns-siit-meta.example', () => [{ address: '::ffff:0:a9fe:a9fe', family: 6 }]],
    ['dns-v4compat-meta.example', () => [{ address: '::a9fe:a9fe', family: 6 }]],
    ['dns-siit-azure.example', () => [{ address: '::ffff:0:168.63.129.16', family: 6 }]],
    ['dns-v4compat-ali.example', () => [{ address: '::100.100.100.200', family: 6 }]],
    ['dns-fe80-zone.example', () => [{ address: 'fe80:0000::1%en0', family: 6 }]],
    ['dns-febf.example', () => [{ address: 'febf::1', family: 6 }]],
    ['dns-nat64-meta.example', () => [{ address: '64:ff9b::a9fe:a9fe', family: 6 }]],
    ['dns-nat64-local-meta.example', () => [{ address: '64:ff9b:1::a9fe:a9fe', family: 6 }]],
    // Negative controls (valid non-metadata IPv6 addresses)
    ['dns-fec0-safe.example', () => [{ address: 'fec0::1', family: 6 }]],
    ['dns-fd00-255-safe.example', () => [{ address: 'fd00:ec2::255', family: 6 }]],
    ['dns-siit-public.example', () => [{ address: '::ffff:0:93.184.216.34', family: 6 }]],
    ['dns-nat64-public.example', () => [{ address: '64:ff9b::0808:0808', family: 6 }]],
    // P2 #2: FQDN trailing dot preservation
    ['fqdn-dot.example.', () => [{ address: '127.0.0.1', family: 4 }]],
  ])
  const dnsLookup = async (host) => {
    dnsCalls.push(host)
    const handler = dnsMap.get(host)
    if (handler) return handler()
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  }

  let prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
  const dialedDirectHosts = []
  const prodBridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: false,
    timeoutMs: 300,
    dnsLookup,
    dialDirect(opts) {
      dialedDirectHosts.push({ host: opts.host, port: opts.port })
      return net.connect(opts)
    },
  })
  const prodGuestCreds = prodBridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: prodBridge.guestPort, realm: 'DS Bot' })
  const prodAuth = `Basic ${Buffer.from(`${prodGuestCreds.username}:${prodGuestCreds.password}`).toString('base64')}`

  let allowPrefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
  const allowDialedDirect = []
  const allowBridge = await createProxyBridge({
    getPrefs: () => allowPrefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    timeoutMs: 300,
    dnsLookup,
    dialDirect(opts) {
      allowDialedDirect.push({ host: opts.host, port: opts.port })
      // Redirect synthetic/IPv6 test IPs to local IPv4 echo server only for positive control.
      const dialHost = (opts.host === '8.8.8.8' || opts.host === '::1') ? '127.0.0.1' : opts.host
      return net.connect({ host: dialHost, port: opts.port })
    },
  })
  const allowTrustedAuth = `Basic ${Buffer.from(`${new URL(allowBridge.proxyUrl).username}:${new URL(allowBridge.proxyUrl).password}`).toString('base64')}`
  const allowGuestCreds = allowBridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: allowBridge.guestPort, realm: 'DS Bot' })
  const allowAuth = `Basic ${Buffer.from(`${allowGuestCreds.username}:${allowGuestCreds.password}`).toString('base64')}`

  const sendHttp = (port, auth, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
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

  const sendConnect = (port, auth, authority) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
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
    // 1. P1: Non-remote-DNS proxies (http://, https://, socks5://, socks4://) MUST fail closed
    //    on empty/NXDOMAIN/ENODATA/EAI_NONAME in production mode with 0 upstream connections.
    const failClosedProxies = [
      { label: 'http', url: `http://127.0.0.1:${String(httpProxy.port)}`, hits: () => httpProxy.stats.connections },
      { label: 'https', url: `https://127.0.0.1:${String(httpsProxyPort)}`, hits: () => httpsProxyConnections },
      { label: 'socks5', url: `socks5://127.0.0.1:${String(socks5Proxy.port)}`, hits: () => socks5Proxy.stats.connections },
      { label: 'socks4', url: `socks4://127.0.0.1:${String(socks4Port)}`, hits: () => socks4Connections },
    ]
    for (const proxy of failClosedProxies) {
      prefs = { mode: 'custom', url: proxy.url, bypass: '' }
      const before = proxy.hits()
      for (const host of ['empty-dns.example', 'nxdomain.example', 'enodata.example', 'eai-noname.example']) {
        const httpRes = await sendHttp(prodBridge.guestPort, prodAuth, `http://${host}/latest/meta-data/`, host)
        assert.equal(httpRes.status, 502, `${proxy.label} HTTP must fail closed on ${host}`)
        assert.equal(await sendConnect(prodBridge.guestPort, prodAuth, `${host}:443`), 502, `${proxy.label} CONNECT must fail closed on ${host}`)
      }
      assert.equal(proxy.hits(), before, `${proxy.label} must open 0 upstream connections on empty/NXDOMAIN/ENODATA`)
    }

    // Verify remote-DNS schemes (socks5h://, socks4a://) fall back cleanly on empty/ENOTFOUND
    // ONLY on the trusted listener, while guestServer fails closed with 0 upstream connections.
    allowPrefs = { mode: 'custom', url: `socks5h://127.0.0.1:${String(socks5Proxy.port)}`, bypass: '' }
    const s5hBeforeGuest = socks5Proxy.stats.connections
    assert.equal((await sendHttp(allowBridge.guestPort, allowAuth, `http://remote.test:${String(originPort)}/s5h-guest-empty`, `remote.test:${String(originPort)}`)).status, 502)
    assert.equal(socks5Proxy.stats.connections, s5hBeforeGuest, 'guestServer must fail closed on empty DNS for socks5h://')
    const s5hRes = await sendHttp(allowBridge.port, allowTrustedAuth, `http://remote.test:${String(originPort)}/s5h-empty`, `remote.test:${String(originPort)}`)
    assert.deepEqual(s5hRes, { status: 200, body: `ok:remote.test:${String(originPort)}:/s5h-empty` })
    assert.deepEqual(socks5Proxy.seen.at(-1), { host: 'remote.test', port: originPort, atyp: 0x03 })

    allowPrefs = { mode: 'custom', url: `socks4a://127.0.0.1:${String(socks4Port)}`, bypass: '' }
    const s4aBeforeGuest = socks4Connections
    assert.equal((await sendHttp(allowBridge.guestPort, allowAuth, `http://remote.test:${String(originPort)}/s4a-guest-empty`, `remote.test:${String(originPort)}`)).status, 502)
    assert.equal(socks4Connections, s4aBeforeGuest, 'guestServer must fail closed on empty DNS for socks4a://')
    const s4aRes = await sendHttp(allowBridge.port, allowTrustedAuth, `http://remote.test:${String(originPort)}/s4a-empty`, `remote.test:${String(originPort)}`)
    assert.deepEqual(s4aRes, { status: 200, body: `ok:remote.test:${String(originPort)}:/s4a-empty` })
    assert.deepEqual(socks4Seen.at(-1), { host: 'remote.test', port: originPort, isSocks4a: true })

    // 2. P2 #1: isMetadataHost blocks SIIT, IPv4-compatible, and non-RFC-5952 IPv6 literals and DNS hits.
    prefs = { mode: 'direct', url: '', bypass: '' }
    dialedDirectHosts.length = 0
    for (const literal of [
      '[::ffff:0:169.254.169.254]:80',
      '[::169.254.169.254]:80',
      '[::ffff:0:168.63.129.16]:80',
      '[::100.100.100.200]:80',
      '[fd00:0ec2::254]:80',
      '[fd00:ec2:0:0:0:0:0:254]:80',
      '[fe80:0000:0000:0000::1]:80',
      '[febf::1]:80',
      '[64:ff9b::a9fe:a9fe]:80',
      '[64:ff9b::169.254.169.254]:80',
      '[64:ff9b::6464:64c8]:80',
      '[64:ff9b::a83f:8110]:80',
      '[64:ff9b:1::a9fe:a9fe]:80',
    ]) {
      const httpRes = await sendHttp(prodBridge.guestPort, prodAuth, `http://${literal}/meta`, literal)
      assert.equal(httpRes.status, 403, `literal HTTP ${literal} must return 403`)
      assert.equal(await sendConnect(prodBridge.guestPort, prodAuth, literal), 403, `literal CONNECT ${literal} must return 403`)
    }
    for (const dnsHost of [
      'dns-fd00-padded.example',
      'dns-fd00-expanded.example',
      'dns-v4mapped-zero.example',
      'dns-siit-meta.example',
      'dns-v4compat-meta.example',
      'dns-siit-azure.example',
      'dns-v4compat-ali.example',
      'dns-fe80-zone.example',
      'dns-febf.example',
      'dns-nat64-meta.example',
      'dns-nat64-local-meta.example',
    ]) {
      const httpRes = await sendHttp(prodBridge.guestPort, prodAuth, `http://${dnsHost}/meta`, dnsHost)
      assert.equal(httpRes.status, 403, `DNS HTTP ${dnsHost} must return 403`)
      assert.equal(await sendConnect(prodBridge.guestPort, prodAuth, `${dnsHost}:443`), 403, `DNS CONNECT ${dnsHost} must return 403`)
    }
    assert.equal(dialedDirectHosts.length, 0, 'blocked IPv6 metadata targets must never dial')

    // Negative controls: non-metadata IPv6 DNS targets must not be rejected with 403 (they dial and fail with 502).
    for (const safeHost of ['dns-fec0-safe.example', 'dns-fd00-255-safe.example', 'dns-siit-public.example', 'dns-nat64-public.example']) {
      assert.notEqual(await sendConnect(prodBridge.guestPort, prodAuth, `${safeHost}:443`), 403, `${safeHost} must not be classified as metadata`)
    }

    // 3. P2 #2: CONNECT passes canonicalized IP to dialWithFallback for non-canonical IPv4/IPv6 literals,
    //    without triggering bogus dnsLookup calls, while preserving trailing FQDN dot on hostnames.
    allowPrefs = { mode: 'direct', url: '', bypass: '' }
    allowDialedDirect.length = 0
    dnsCalls.length = 0
    assert.equal(await sendConnect(allowBridge.guestPort, allowAuth, `0x08080808:${String(echoPort)}`), 200)
    assert.equal(await sendConnect(allowBridge.guestPort, allowAuth, `134744072:${String(echoPort)}`), 200)
    assert.equal(await sendConnect(allowBridge.guestPort, allowAuth, `127.1:${String(echoPort)}`), 200)
    assert.equal(await sendConnect(allowBridge.guestPort, allowAuth, `[0:0:0:0:0:0:0:1]:${String(echoPort)}`), 200)
    assert.deepEqual(dnsCalls, [], 'literal non-canonical IP CONNECT targets must never invoke dnsLookup')
    assert.deepEqual(allowDialedDirect.map(d => d.host), ['8.8.8.8', '8.8.8.8', '127.0.0.1', '::1'])

    allowPrefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
    const connectsBefore = httpProxy.seen.connect.length
    assert.equal(await sendConnect(allowBridge.guestPort, allowAuth, `0x7f000001:${String(echoPort)}`), 200)
    assert.equal(dnsCalls.length, 0, 'non-canonical IPv4 CONNECT via HTTP proxy must not invoke dnsLookup')
    assert.deepEqual(httpProxy.seen.connect.slice(connectsBefore), [`127.0.0.1:${String(echoPort)}`])

    assert.equal(await sendConnect(allowBridge.guestPort, allowAuth, `fqdn-dot.example.:${String(echoPort)}`), 200)
    assert.deepEqual(dnsCalls, ['fqdn-dot.example.'], 'trailing FQDN dot must still be preserved for DNS hostnames')
    assert.equal(httpProxy.seen.connect.at(-1), `127.0.0.1:${String(echoPort)}`)
  } finally {
    await Promise.all([prodBridge.close(), allowBridge.close()])
    for (const s of httpsProxySockets) s.destroy()
    for (const s of socks4Sockets) s.destroy()
    await Promise.all([
      httpProxy.close(),
      socks5Proxy.close(),
      closeServer(httpsProxyServer),
      closeServer(socks4Server),
      closeServer(origin),
      closeServer(echoServer),
    ])
  }
})

test('proxy bridge uses full timeoutMs DNS budget for fail-closed proxies and restricts remote-DNS timeout fallback to explicit DNS error codes', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.headers.host ?? ''}:${req.url ?? ''}`)
  })
  const originPort = await listen(origin)

  const httpProxy = await createMockHttpProxy()
  const socks5Proxy = await createMockSocks5Proxy()

  let prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    timeoutMs: 3000,
    dnsLookup: async (host) => {
      if (host === 'slow-valid.example') {
        await new Promise(resolve => setTimeout(resolve, 1150))
        return [{ address: '127.0.0.1', family: 4 }]
      }
      if (host === 'remote.test') {
        // Stall far past timeoutMs so remote-DNS socks5h:// must cap local check at 1s and fall back promptly.
        return new Promise(() => {})
      }
      if (host === 'eai-again.remote.test') throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })
      if (host === 'eai-fail.remote.test') throw Object.assign(new Error('EAI_FAIL'), { code: 'EAI_FAIL' })
      if (host === 'unexpected-dns-bug.example') throw new TypeError('unexpected dns bug')
      if (host === 'unexpected-code.example') throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' })
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  const trustedAuth = `Basic ${Buffer.from(`${new URL(bridge.proxyUrl).username}:${new URL(bridge.proxyUrl).password}`).toString('base64')}`
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const auth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const sendHttpOn = (port, proxyAuth, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: targetUrl,
      headers: { host: hostHeader, 'proxy-authorization': proxyAuth, connection: 'close' },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  const sendHttp = (targetUrl, hostHeader) => sendHttpOn(bridge.guestPort, auth, targetUrl, hostHeader)
  const sendTrustedHttp = (targetUrl, hostHeader) => sendHttpOn(bridge.port, trustedAuth, targetUrl, hostHeader)

  try {
    // 1. P1: Fail-closed HTTP (guest listener), socks5://, and guest socks5h:// proxies allow >1s legitimate DNS within timeoutMs (3000ms).
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
    const slowHttpRes = await sendHttp(`http://slow-valid.example:${String(originPort)}/slow-http`, `slow-valid.example:${String(originPort)}`)
    assert.deepEqual(slowHttpRes, { status: 200, body: `ok:slow-valid.example:${String(originPort)}:/slow-http` })
    assert.equal(httpProxy.seen.connect.at(-1), `127.0.0.1:${String(originPort)}`)

    prefs = { mode: 'custom', url: `socks5://127.0.0.1:${String(socks5Proxy.port)}`, bypass: '' }
    const slowSocks5Res = await sendHttp(`http://slow-valid.example:${String(originPort)}/slow-s5`, `slow-valid.example:${String(originPort)}`)
    assert.deepEqual(slowSocks5Res, { status: 200, body: `ok:slow-valid.example:${String(originPort)}:/slow-s5` })
    assert.deepEqual(socks5Proxy.seen.at(-1), { host: '127.0.0.1', port: originPort, atyp: 0x01 })

    prefs = { mode: 'custom', url: `socks5h://127.0.0.1:${String(socks5Proxy.port)}`, bypass: '' }
    const slowGuestSocks5hRes = await sendHttp(`http://slow-valid.example:${String(originPort)}/slow-guest-s5h`, `slow-valid.example:${String(originPort)}`)
    assert.deepEqual(slowGuestSocks5hRes, { status: 200, body: `ok:slow-valid.example:${String(originPort)}:/slow-guest-s5h` })
    assert.deepEqual(socks5Proxy.seen.at(-1), { host: '127.0.0.1', port: originPort, atyp: 0x01 })

    // 2. P1 parity: trusted remote-DNS socks5h:// still caps local DNS pre-check at ~1s before falling back to ATYP 0x03.
    const t0 = Date.now()
    const stallFallbackRes = await sendTrustedHttp(`http://remote.test:${String(originPort)}/cap-1s`, `remote.test:${String(originPort)}`)
    const elapsedMs = Date.now() - t0
    assert.deepEqual(stallFallbackRes, { status: 200, body: `ok:remote.test:${String(originPort)}:/cap-1s` })
    assert.ok(elapsedMs < 2200, `socks5h:// local DNS cap must fall back around 1s, took ${String(elapsedMs)}ms`)
    assert.deepEqual(socks5Proxy.seen.at(-1), { host: 'remote.test', port: originPort, atyp: 0x03 })

    // 3. P2: allowTimeoutFallback falls back only on explicit timeout/transient DNS codes (ETIMEDOUT/EAI_AGAIN/EAI_FAIL),
    //    and does NOT swallow unexpected runtime errors or unrelated error codes into unpinned remote DNS.
    const hitsBeforeErrors = socks5Proxy.stats.connections
    assert.equal((await sendTrustedHttp(`http://unexpected-dns-bug.example:${String(originPort)}/bug`, `unexpected-dns-bug.example:${String(originPort)}`)).status, 502)
    assert.equal((await sendTrustedHttp(`http://unexpected-code.example:${String(originPort)}/einval`, `unexpected-code.example:${String(originPort)}`)).status, 502)
    assert.equal(socks5Proxy.stats.connections, hitsBeforeErrors, 'unexpected DNS errors must fail closed without dialing socks5h proxy')

    // Explicit transient DNS codes (EAI_AGAIN, EAI_FAIL) still trigger ATYP 0x03 remote-DNS fallback on trusted socks5h://.
    const seenBeforeTransient = socks5Proxy.seen.length
    const transient1 = await sendTrustedHttp(`http://eai-again.remote.test:${String(originPort)}/transient1`, `eai-again.remote.test:${String(originPort)}`)
    const transient2 = await sendTrustedHttp(`http://eai-fail.remote.test:${String(originPort)}/transient2`, `eai-fail.remote.test:${String(originPort)}`)
    assert.deepEqual(transient1, { status: 200, body: `ok:eai-again.remote.test:${String(originPort)}:/transient1` })
    assert.deepEqual(transient2, { status: 200, body: `ok:eai-fail.remote.test:${String(originPort)}:/transient2` })
    assert.deepEqual(
      socks5Proxy.seen.slice(seenBeforeTransient),
      [
        { host: 'eai-again.remote.test', port: originPort, atyp: 0x03 },
        { host: 'eai-fail.remote.test', port: originPort, atyp: 0x03 },
      ],
    )
  } finally {
    await bridge.close()
    await Promise.all([httpProxy.close(), socks5Proxy.close(), closeServer(origin)])
  }
})

test('trusted desktop HTTP/HTTPS proxy preserves hostnames while blocking metadata/loopback, and guestServer enforces strict IP pinning and independent loopback isolation', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.headers.host ?? ''}:${req.url ?? ''}`)
  })
  const originPort = await listen(origin)

  const echoServer = net.createServer((sock) => {
    sock.once('data', chunk => sock.end(Buffer.concat([Buffer.from('UP:'), chunk])))
  })
  const echoPort = await listen(echoServer)

  const seenHttp = []
  const seenConnects = []
  const proxySockets = new Set()
  const upstreamProxy = http.createServer((req, res) => {
    seenHttp.push({ method: req.method, url: req.url, host: req.headers.host })
    const target = new URL(req.url)
    const up = http.request({
      host: '127.0.0.1',
      port: Number(target.port || originPort),
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: { ...req.headers, host: target.host },
    }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    up.on('error', () => { if (!res.headersSent) res.writeHead(502).end() })
    req.pipe(up)
  })
  upstreamProxy.on('connect', (req, client, head) => {
    seenConnects.push(req.url)
    proxySockets.add(client)
    client.once('close', () => proxySockets.delete(client))
    const colon = req.url.lastIndexOf(':')
    const portStr = req.url.slice(colon + 1)
    const up = net.connect(Number(portStr), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      client.pipe(up)
      up.pipe(client)
    })
    proxySockets.add(up)
    up.once('close', () => proxySockets.delete(up))
    up.on('error', () => client.destroy())
    client.on('error', () => up.destroy())
  })
  const proxyPort = await listen(upstreamProxy)

  const guestRebindLookups = new Map()
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'custom', url: `http://127.0.0.1:${String(proxyPort)}`, bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: false,
    timeoutMs: 3000,
    dnsLookup: async (host) => {
      if (host === 'poisoned-or-fake.example') return [{ address: '198.18.0.1', family: 4 }]
      if (host === 'guest-rebind-http.example' || host === 'guest-rebind-connect.example') {
        const count = (guestRebindLookups.get(host) ?? 0) + 1
        guestRebindLookups.set(host, count)
        // Return a verified public IP on the single local lookup; any second resolution would flip to metadata.
        return count === 1
          ? [{ address: '198.51.100.10', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }]
      }
      if (host === 'nxdomain-corp.example') throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
      if (host === 'enodata-corp.example') throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' })
      if (host === 'eai-again-corp.example') throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })
      if (host === 'stalled-corp.example') return new Promise(() => {})
      if (host === 'meta-hit.example') return [{ address: '169.254.169.254', family: 4 }]
      if (host === 'ali-meta-hit.example') return [{ address: '100.100.100.200', family: 4 }]
      if (host === 'azure-meta-hit.example') return [{ address: '168.63.129.16', family: 4 }]
      if (host === 'imds-v6-hit.example') return [{ address: 'fd00:ec2::254', family: 6 }]
      if (host === 'll-v6-hit.example') return [{ address: 'fe80::1', family: 6 }]
      if (host === 'loopback-hit.example') return [{ address: '127.0.0.1', family: 4 }]
      if (host === 'loopback-zone-hit.example') return [{ address: '::1%lo0', family: 6 }]
      if (host === 'dns-bug.example') throw new TypeError('unexpected dns bug')
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  const trustedAuth = `Basic ${Buffer.from(`${new URL(bridge.proxyUrl).username}:${new URL(bridge.proxyUrl).password}`).toString('base64')}`
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const guestAuth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const sendHttp = (port, auth, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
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

  const sendConnect = (port, auth, authority) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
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
    // 1. Privilege separation: trusted and guest listeners use distinct secrets and reject cross-use.
    assert.notEqual(guestAuth, trustedAuth)
    assert.equal((await sendHttp(bridge.port, guestAuth, `http://nxdomain-corp.example:${String(originPort)}/`, `nxdomain-corp.example:${String(originPort)}`)).status, 407)
    assert.equal((await sendHttp(bridge.guestPort, trustedAuth, `http://nxdomain-corp.example:${String(originPort)}/`, `nxdomain-corp.example:${String(originPort)}`)).status, 407)

    // 2. Trusted desktop listener preserves hostnames (standard absolute-form HTTP and CONNECT
    //    <host>:<port>) for both DNS-poisoned/fake-IP local DNS (Clash/GFW/Squid :80) and
    //    corporate proxy-only-DNS (ENOTFOUND/ENODATA/EAI_AGAIN/ETIMEDOUT, capped at ~1s).
    for (const host of ['poisoned-or-fake.example', 'nxdomain-corp.example', 'enodata-corp.example', 'eai-again-corp.example']) {
      const httpRes = await sendHttp(bridge.port, trustedAuth, `http://${host}:${String(originPort)}/api`, `${host}:${String(originPort)}`)
      assert.deepEqual(httpRes, { status: 200, body: `ok:${host}:${String(originPort)}:/api` })
      assert.equal(await sendConnect(bridge.port, trustedAuth, `${host}:${String(echoPort)}`), 200)
    }
    const t0 = Date.now()
    assert.equal(await sendConnect(bridge.port, trustedAuth, `stalled-corp.example:${String(echoPort)}`), 200)
    assert.ok(Date.now() - t0 < 2200, 'trusted HTTP proxy local DNS check must cap at ~1s before remote-DNS fallback')
    assert.deepEqual(seenHttp.map(r => r.url), [
      `http://poisoned-or-fake.example:${String(originPort)}/api`,
      `http://nxdomain-corp.example:${String(originPort)}/api`,
      `http://enodata-corp.example:${String(originPort)}/api`,
      `http://eai-again-corp.example:${String(originPort)}/api`,
    ])
    assert.deepEqual(seenConnects, [
      `poisoned-or-fake.example:${String(echoPort)}`,
      `nxdomain-corp.example:${String(echoPort)}`,
      `enodata-corp.example:${String(echoPort)}`,
      `eai-again-corp.example:${String(echoPort)}`,
      `stalled-corp.example:${String(echoPort)}`,
    ])

    // 3. Untrusted guestServer MUST enforce strict single-lookup IP-pinned CONNECT for BOTH
    //    plain HTTP forwarding and CONNECT tunnels (defeating DNS rebinding while preserving Host).
    const httpBeforeGuestPin = seenHttp.length
    const connectBeforeGuestPin = seenConnects.length
    const pinnedGuestHttp = await sendHttp(bridge.guestPort, guestAuth, `http://guest-rebind-http.example:${String(originPort)}/api`, `guest-rebind-http.example:${String(originPort)}`)
    assert.deepEqual(pinnedGuestHttp, { status: 200, body: `ok:guest-rebind-http.example:${String(originPort)}:/api` })
    assert.equal(await sendConnect(bridge.guestPort, guestAuth, `guest-rebind-connect.example:${String(echoPort)}`), 200)
    assert.equal(guestRebindLookups.get('guest-rebind-http.example'), 1, 'guest plain HTTP must resolve DNS once and pin IP')
    assert.equal(guestRebindLookups.get('guest-rebind-connect.example'), 1, 'guest CONNECT must resolve DNS once and pin IP')
    assert.equal(seenHttp.length, httpBeforeGuestPin, 'guest plain HTTP hostname must never use unpinned absolute-form URL')
    assert.deepEqual(seenConnects.slice(connectBeforeGuestPin), [
      `198.51.100.10:${String(originPort)}`,
      `198.51.100.10:${String(echoPort)}`,
    ])

    // 4. Locally-resolved metadata, loopback (including IPv6 zone ID), and unexpected runtime errors
    //    are STILL rejected with 0 upstream proxy hits on BOTH trusted and guest listeners.
    const httpBefore = seenHttp.length
    const connectBefore = seenConnects.length
    for (const [port, auth] of [[bridge.port, trustedAuth], [bridge.guestPort, guestAuth]]) {
      for (const badHost of [
        'meta-hit.example',
        'ali-meta-hit.example',
        'azure-meta-hit.example',
        'imds-v6-hit.example',
        'll-v6-hit.example',
        'loopback-hit.example',
        'loopback-zone-hit.example',
      ]) {
        assert.equal((await sendHttp(port, auth, `http://${badHost}:${String(originPort)}/`, `${badHost}:${String(originPort)}`)).status, 403)
        assert.equal(await sendConnect(port, auth, `${badHost}:${String(echoPort)}`), 403)
      }
      assert.equal((await sendHttp(port, auth, `http://dns-bug.example:${String(originPort)}/`, `dns-bug.example:${String(originPort)}`)).status, 502)
      assert.equal(await sendConnect(port, auth, `dns-bug.example:${String(echoPort)}`), 502)
    }
    assert.equal(seenHttp.length, httpBefore)
    assert.equal(seenConnects.length, connectBefore)

    // 5. Guest listener still fails closed on ENOTFOUND/ENODATA/EAI_AGAIN for HTTP proxy.
    for (const host of ['nxdomain-corp.example', 'enodata-corp.example', 'eai-again-corp.example']) {
      assert.equal((await sendHttp(bridge.guestPort, guestAuth, `http://${host}:${String(originPort)}/`, `${host}:${String(originPort)}`)).status, 502)
      assert.equal(await sendConnect(bridge.guestPort, guestAuth, `${host}:${String(echoPort)}`), 502)
    }
    assert.equal(seenHttp.length, httpBefore)
    assert.equal(seenConnects.length, connectBefore)

    // 6. HTTPS upstream proxy matches the same trust boundary: trusted listener preserves hostnames
    //    (standard absolute-form HTTP and CONNECT <host>:<port>) after local metadata/loopback
    //    pre-check, while guestServer enforces strict IP-pinned CONNECT.
    const { key: httpsProxyKey, cert: httpsProxyCert } = createSelfSignedLoopbackCert()
    const httpsProxyConnects = []
    const httpsProxyHttp = []
    const httpsProxySockets = new Set()
    const httpsProxyServer = https.createServer({ key: httpsProxyKey, cert: httpsProxyCert }, (req, res) => {
      httpsProxyHttp.push(req.url)
      const target = new URL(req.url)
      const up = http.request({
        host: '127.0.0.1',
        port: Number(target.port || originPort),
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers: { ...req.headers, host: target.host },
      }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      })
      up.on('error', () => { if (!res.headersSent) res.writeHead(502).end() })
      req.pipe(up)
    })
    httpsProxyServer.on('connect', (req, client, head) => {
      httpsProxyConnects.push(req.url)
      httpsProxySockets.add(client)
      client.once('close', () => httpsProxySockets.delete(client))
      const colon = req.url.lastIndexOf(':')
      const portStr = req.url.slice(colon + 1)
      const up = net.connect(Number(portStr), '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) up.write(head)
        client.pipe(up)
        up.pipe(client)
      })
      httpsProxySockets.add(up)
      up.once('close', () => httpsProxySockets.delete(up))
      up.on('error', () => client.destroy())
      client.on('error', () => up.destroy())
    })
    const httpsProxyPort = await listen(httpsProxyServer)
    const tlsTmpDir = mkdtempSync(join(tmpdir(), 'dsb-trusted-https-proxy-ca-'))
    try {
      const caPath = join(tlsTmpDir, 'ca.pem')
      writeFileSync(caPath, httpsProxyCert)
      const bridgeModuleUrl = new URL('../src/proxy-bridge.mjs', import.meta.url).href
      const childScript = [
        `import { createProxyBridge } from ${JSON.stringify(bridgeModuleUrl)}`,
        "import httpMod from 'node:http'",
        'const counts = new Map()',
        'const bridge = await createProxyBridge({',
        `  getPrefs: () => ({ mode: 'custom', url: 'https://127.0.0.1:${String(httpsProxyPort)}', bypass: '' }),`,
        "  resolveSystemProxy: async () => 'DIRECT',",
        "  getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),",
        '  allowLoopbackTargets: false,',
        '  dnsLookup: async (h) => {',
        '    const n = (counts.get(h) ?? 0) + 1; counts.set(h, n)',
        "    if (h === 'trusted-https-http.example' || h === 'trusted-https-conn.example') return [{ address: '198.18.0.2', family: 4 }]",
        "    if (h === 'guest-https-http.example' || h === 'guest-https-conn.example') return n === 1 ? [{ address: '198.51.100.11', family: 4 }] : [{ address: '169.254.169.254', family: 4 }]",
        "    if (h === 'meta-https.example') return [{ address: '169.254.169.254', family: 4 }]",
        "    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })",
        '  },',
        '})',
        'try {',
        "  const tAuth = `Basic ${Buffer.from(`${new URL(bridge.proxyUrl).username}:${new URL(bridge.proxyUrl).password}`).toString('base64')}`",
        "  const gCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })",
        "  const gAuth = `Basic ${Buffer.from(`${gCreds.username}:${gCreds.password}`).toString('base64')}`",
        '  const reqHttp = (port, auth, url, host) => new Promise((resolve, reject) => {',
        "    const req = httpMod.request({ host: '127.0.0.1', port, method: 'GET', path: url, headers: { host, 'proxy-authorization': auth, connection: 'close' } }, res => {",
        '      const chunks = []',
        "      res.on('data', c => chunks.push(c))",
        "      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))",
        '    })',
        "    req.on('error', reject)",
        '    req.end()',
        '  })',
        '  const reqConn = (port, auth, authority) => new Promise((resolve, reject) => {',
        "    const req = httpMod.request({ host: '127.0.0.1', port, method: 'CONNECT', path: authority, headers: { 'proxy-authorization': auth } })",
        "    req.on('connect', (res, sock) => { sock.destroy(); resolve(res.statusCode) })",
        "    req.on('error', reject)",
        '    req.end()',
        '  })',
        `  const trustedHttp = await reqHttp(bridge.port, tAuth, 'http://trusted-https-http.example:${String(originPort)}/via-https', 'trusted-https-http.example:${String(originPort)}')`,
        `  const trustedConn = await reqConn(bridge.port, tAuth, 'trusted-https-conn.example:${String(echoPort)}')`,
        `  const trustedMeta = await reqConn(bridge.port, tAuth, 'meta-https.example:${String(echoPort)}')`,
        `  const guestHttp = await reqHttp(bridge.guestPort, gAuth, 'http://guest-https-http.example:${String(originPort)}/via-https', 'guest-https-http.example:${String(originPort)}')`,
        `  const guestConn = await reqConn(bridge.guestPort, gAuth, 'guest-https-conn.example:${String(echoPort)}')`,
        '  process.stdout.write(JSON.stringify({ trustedHttp, trustedConn, trustedMeta, guestHttp, guestConn, lookups: Object.fromEntries(counts) }))',
        '} finally {',
        '  await bridge.close()',
        '}',
      ].join('\n')
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', childScript], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: caPath },
        timeout: 15_000,
      })
      assert.deepEqual(JSON.parse(stdout), {
        trustedHttp: { status: 200, body: `ok:trusted-https-http.example:${String(originPort)}:/via-https` },
        trustedConn: 200,
        trustedMeta: 403,
        guestHttp: { status: 200, body: `ok:guest-https-http.example:${String(originPort)}:/via-https` },
        guestConn: 200,
        lookups: {
          'trusted-https-http.example': 1,
          'trusted-https-conn.example': 1,
          'meta-https.example': 1,
          'guest-https-http.example': 1,
          'guest-https-conn.example': 1,
        },
      })
      assert.deepEqual(httpsProxyHttp, [`http://trusted-https-http.example:${String(originPort)}/via-https`])
      assert.deepEqual(httpsProxyConnects, [
        `trusted-https-conn.example:${String(echoPort)}`,
        `198.51.100.11:${String(originPort)}`,
        `198.51.100.11:${String(echoPort)}`,
      ])
    } finally {
      rmSync(tlsTmpDir, { recursive: true, force: true })
      for (const s of httpsProxySockets) s.destroy()
      await closeServer(httpsProxyServer)
    }
  } finally {
    await bridge.close()
    for (const s of proxySockets) s.destroy()
    await Promise.all([closeServer(upstreamProxy), closeServer(origin), closeServer(echoServer)])
  }
})

test('guestServer enforces independent loopback isolation even when allowLoopbackTargets is true', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.headers.host ?? ''}:${req.url ?? ''}`)
  })
  const originPort = await listen(origin)

  const echoServer = net.createServer((sock) => {
    sock.once('data', chunk => sock.end(Buffer.concat([Buffer.from('LOOP:'), chunk])))
  })
  const echoPort = await listen(echoServer)

  const httpProxy = await createMockHttpProxy()
  let directDials = 0
  let prefs = { mode: 'direct', url: '', bypass: '' }
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    // Intentionally omit allowGuestLoopbackTargets so it defaults to false.
    dialDirect(opts) {
      directDials += 1
      return net.connect(opts)
    },
    dnsLookup: async (host) => {
      if (host === 'local-svc.example') return [{ address: '127.0.0.1', family: 4 }]
      if (host === 'local-svc-v6.example') return [{ address: '::1', family: 6 }]
      if (host === 'local-svc-zone.example') return [{ address: '::1%lo0', family: 6 }]
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  const trustedAuth = `Basic ${Buffer.from(`${new URL(bridge.proxyUrl).username}:${new URL(bridge.proxyUrl).password}`).toString('base64')}`
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const guestAuth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const sendHttp = (port, auth, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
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

  const sendConnect = (port, auth, authority) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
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
    // 1. Direct mode: trusted bridge.port reaches literal and DNS-resolved loopback targets,
    //    while guestPort still rejects all literal and DNS-resolved loopback targets with 403 and 0 dials.
    assert.deepEqual(
      await sendHttp(bridge.port, trustedAuth, `http://127.0.0.1:${String(originPort)}/trusted-literal`, `127.0.0.1:${String(originPort)}`),
      { status: 200, body: `ok:127.0.0.1:${String(originPort)}:/trusted-literal` },
    )
    assert.deepEqual(
      await sendHttp(bridge.port, trustedAuth, `http://local-svc.example:${String(originPort)}/trusted-dns`, `local-svc.example:${String(originPort)}`),
      { status: 200, body: `ok:local-svc.example:${String(originPort)}:/trusted-dns` },
    )
    assert.equal(await sendConnect(bridge.port, trustedAuth, `127.0.0.1:${String(echoPort)}`), 200)
    assert.equal(await sendConnect(bridge.port, trustedAuth, `local-svc.example:${String(echoPort)}`), 200)

    const dialsBeforeGuest = directDials
    for (const target of [
      `127.0.0.1:${String(originPort)}`,
      `localhost:${String(originPort)}`,
      `[::1]:${String(originPort)}`,
      `local-svc.example:${String(originPort)}`,
      `local-svc-v6.example:${String(originPort)}`,
      `local-svc-zone.example:${String(originPort)}`,
    ]) {
      const r = await sendHttp(bridge.guestPort, guestAuth, `http://${target}/guest-blocked`, target)
      assert.equal(r.status, 403, `guest direct HTTP to ${target} must return 403`)
      assert.equal(r.body, 'Loopback target refused')
      assert.equal(await sendConnect(bridge.guestPort, guestAuth, target), 403, `guest direct CONNECT to ${target} must return 403`)
    }
    assert.equal(directDials, dialsBeforeGuest, 'guestPort loopback rejections must never dial direct')

    // 2. Upstream proxy mode: trusted bridge.port reaches loopback target through proxy,
    //    while guestPort still rejects both literal and DNS-resolved loopback with 403 and 0 proxy hits.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(httpProxy.port)}`, bypass: '' }
    assert.deepEqual(
      await sendHttp(bridge.port, trustedAuth, `http://127.0.0.1:${String(originPort)}/trusted-proxy`, `127.0.0.1:${String(originPort)}`),
      { status: 200, body: `ok:127.0.0.1:${String(originPort)}:/trusted-proxy` },
    )
    const proxyHitsBeforeGuest = httpProxy.stats.connections
    for (const target of [`127.0.0.1:${String(originPort)}`, `local-svc.example:${String(originPort)}`, `local-svc-v6.example:${String(originPort)}`]) {
      assert.equal((await sendHttp(bridge.guestPort, guestAuth, `http://${target}/guest-proxy-blocked`, target)).status, 403)
      assert.equal(await sendConnect(bridge.guestPort, guestAuth, target), 403)
    }
    assert.equal(httpProxy.stats.connections, proxyHitsBeforeGuest, 'guestPort loopback rejections must never dial upstream proxy')
  } finally {
    await bridge.close()
    await Promise.all([httpProxy.close(), closeServer(origin), closeServer(echoServer)])
  }
})

test('guestServer enforces strict IP pinning and fail-closed DNS across OS/PAC SOCKS, socks:, socks5h:, and socks4a:', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.headers.host ?? ''}:${req.url ?? ''}`)
  })
  const originPort = await listen(origin)

  const echoServer = net.createServer((sock) => {
    sock.once('data', chunk => sock.end(Buffer.concat([Buffer.from('UP:'), chunk])))
  })
  const echoPort = await listen(echoServer)

  // Mock SOCKS5 server routing synthetic pinned IP 198.51.100.20 to local origin/echo so
  // production mode (allowLoopbackTargets: false) can verify pinned IPv4 ATYP 0x01 delivery.
  const socks5Seen = []
  let socks5Connections = 0
  const socks5Sockets = new Set()
  const socks5Server = net.createServer((client) => {
    socks5Connections += 1
    socks5Sockets.add(client)
    client.once('close', () => socks5Sockets.delete(client))
    let stage = 'greeting'
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 'greeting') {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return
        buf = buf.subarray(2 + buf[1])
        client.write(Buffer.from([0x05, 0x00]))
        stage = 'request'
      }
      if (stage === 'request') {
        if (buf.length < 4) return
        const atyp = buf[3]
        let host = ''
        let portOff = 4
        if (atyp === 0x01) {
          if (buf.length < 10) return
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
          portOff = 8
        } else if (atyp === 0x03) {
          if (buf.length < 5) return
          const len = buf[4]
          if (buf.length < 5 + len + 2) return
          host = buf.subarray(5, 5 + len).toString('utf8')
          portOff = 5 + len
        } else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          return
        }
        const port = buf.readUInt16BE(portOff)
        const leftover = buf.subarray(portOff + 2)
        client.off('data', onData)
        socks5Seen.push({ host, port, atyp })
        const dialHost = host === '198.51.100.20' ? '127.0.0.1' : host
        const up = net.connect(port, dialHost, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (leftover.length) up.write(leftover)
          client.pipe(up)
          up.pipe(client)
        })
        socks5Sockets.add(up)
        up.once('close', () => socks5Sockets.delete(up))
        up.on('error', () => client.destroy())
        client.on('error', () => up.destroy())
      }
    }
    client.on('data', onData)
  })
  const socks5Port = await listen(socks5Server)

  // Mock SOCKS4/4a server routing synthetic pinned IP 198.51.100.20 to local origin/echo.
  const socks4Seen = []
  let socks4Connections = 0
  const socks4Sockets = new Set()
  const socks4Server = net.createServer((client) => {
    socks4Connections += 1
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
      socks4Seen.push({ host, port, isSocks4a })
      const dialHost = host === '198.51.100.20' ? '127.0.0.1' : host
      const up = net.connect(port, dialHost, () => {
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

  let prefs = { mode: 'system', url: '', bypass: '' }
  let pacResult = `SOCKS 127.0.0.1:${String(socks5Port)}`
  const lookupCounts = new Map()
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => pacResult,
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: false,
    timeoutMs: 300,
    dnsLookup: async (host) => {
      lookupCounts.set(host, (lookupCounts.get(host) ?? 0) + 1)
      if (host.startsWith('rebind-safe-')) {
        // Flip to metadata on any 2nd lookup to prove guestServer never re-resolves or forwards hostname.
        return lookupCounts.get(host) === 1
          ? [{ address: '198.51.100.20', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }]
      }
      if (host === 'guest-nxdomain.example') throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
      if (host === 'guest-enodata.example') throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' })
      if (host === 'guest-eai-again.example') throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })
      if (host === 'guest-stall.example') return new Promise(() => {})
      if (host === 'guest-meta.example') return [{ address: '169.254.169.254', family: 4 }]
      if (host === 'guest-loopback.example') return [{ address: '127.0.0.1', family: 4 }]
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    },
  })
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const guestAuth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  const sendGuestHttp = (targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.guestPort,
      method: 'GET',
      path: targetUrl,
      headers: { host: hostHeader, 'proxy-authorization': guestAuth, connection: 'close' },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })

  const sendGuestConnect = (authority) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.guestPort,
      method: 'CONNECT',
      path: authority,
      headers: { 'proxy-authorization': guestAuth },
    })
    req.on('connect', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })

  try {
    const socks5Configs = [
      { label: 'PAC SOCKS', setup: () => { prefs = { mode: 'system', url: '', bypass: '' }; pacResult = `SOCKS 127.0.0.1:${String(socks5Port)}` } },
      { label: 'PAC SOCKS5', setup: () => { prefs = { mode: 'system', url: '', bypass: '' }; pacResult = `SOCKS5 127.0.0.1:${String(socks5Port)}` } },
      { label: 'socks://', setup: () => { prefs = { mode: 'custom', url: `socks://127.0.0.1:${String(socks5Port)}`, bypass: '' } } },
      { label: 'socks5h://', setup: () => { prefs = { mode: 'custom', url: `socks5h://127.0.0.1:${String(socks5Port)}`, bypass: '' } } },
    ]
    for (let i = 0; i < socks5Configs.length; i += 1) {
      const cfg = socks5Configs[i]
      cfg.setup()
      const httpHost = `rebind-safe-s5-http-${String(i)}.example`
      const connectHost = `rebind-safe-s5-conn-${String(i)}.example`

      // Positive: locally-resolved hostname dials pinned IPv4 (ATYP 0x01), NEVER raw hostname (ATYP 0x03).
      const httpRes = await sendGuestHttp(`http://${httpHost}:${String(originPort)}/p`, `${httpHost}:${String(originPort)}`)
      assert.deepEqual(httpRes, { status: 200, body: `ok:${httpHost}:${String(originPort)}:/p` }, cfg.label)
      assert.deepEqual(socks5Seen.at(-1), { host: '198.51.100.20', port: originPort, atyp: 0x01 }, `${cfg.label} HTTP must pin IPv4 ATYP 0x01`)
      assert.equal(lookupCounts.get(httpHost), 1)

      assert.equal(await sendGuestConnect(`${connectHost}:${String(echoPort)}`), 200, cfg.label)
      assert.deepEqual(socks5Seen.at(-1), { host: '198.51.100.20', port: echoPort, atyp: 0x01 }, `${cfg.label} CONNECT must pin IPv4 ATYP 0x01`)
      assert.equal(lookupCounts.get(connectHost), 1)

      // Negative: DNS errors/timeouts fail closed with 502 and 0 upstream SOCKS5 connections.
      const before = socks5Connections
      for (const badDns of ['guest-nxdomain.example', 'guest-enodata.example', 'guest-eai-again.example', 'guest-stall.example']) {
        assert.equal((await sendGuestHttp(`http://${badDns}:${String(originPort)}/`, `${badDns}:${String(originPort)}`)).status, 502, `${cfg.label} HTTP ${badDns}`)
        assert.equal(await sendGuestConnect(`${badDns}:${String(echoPort)}`), 502, `${cfg.label} CONNECT ${badDns}`)
      }
      // Negative: metadata and loopback DNS hits return 403 with 0 upstream connections.
      for (const blocked of ['guest-meta.example', 'guest-loopback.example']) {
        assert.equal((await sendGuestHttp(`http://${blocked}:${String(originPort)}/`, `${blocked}:${String(originPort)}`)).status, 403, `${cfg.label} HTTP ${blocked}`)
        assert.equal(await sendGuestConnect(`${blocked}:${String(echoPort)}`), 403, `${cfg.label} CONNECT ${blocked}`)
      }
      assert.equal(socks5Connections, before, `${cfg.label} must open 0 upstream connections on DNS errors/timeouts/blocks`)
    }

    const socks4Configs = [
      { label: 'PAC SOCKS4', setup: () => { prefs = { mode: 'system', url: '', bypass: '' }; pacResult = `SOCKS4 127.0.0.1:${String(socks4Port)}` } },
      { label: 'socks4a://', setup: () => { prefs = { mode: 'custom', url: `socks4a://127.0.0.1:${String(socks4Port)}`, bypass: '' } } },
    ]
    for (let i = 0; i < socks4Configs.length; i += 1) {
      const cfg = socks4Configs[i]
      cfg.setup()
      const httpHost = `rebind-safe-s4-http-${String(i)}.example`
      const connectHost = `rebind-safe-s4-conn-${String(i)}.example`

      // Positive: locally-resolved hostname dials pinned IPv4 (isSocks4a: false), NEVER SOCKS4a hostname.
      const httpRes = await sendGuestHttp(`http://${httpHost}:${String(originPort)}/p`, `${httpHost}:${String(originPort)}`)
      assert.deepEqual(httpRes, { status: 200, body: `ok:${httpHost}:${String(originPort)}:/p` }, cfg.label)
      assert.deepEqual(socks4Seen.at(-1), { host: '198.51.100.20', port: originPort, isSocks4a: false }, `${cfg.label} HTTP must pin IPv4 without SOCKS4a`)
      assert.equal(lookupCounts.get(httpHost), 1)

      assert.equal(await sendGuestConnect(`${connectHost}:${String(echoPort)}`), 200, cfg.label)
      assert.deepEqual(socks4Seen.at(-1), { host: '198.51.100.20', port: echoPort, isSocks4a: false }, `${cfg.label} CONNECT must pin IPv4 without SOCKS4a`)
      assert.equal(lookupCounts.get(connectHost), 1)

      // Negative: DNS errors/timeouts fail closed with 502 and 0 upstream SOCKS4 connections.
      const before = socks4Connections
      for (const badDns of ['guest-nxdomain.example', 'guest-enodata.example', 'guest-eai-again.example', 'guest-stall.example']) {
        assert.equal((await sendGuestHttp(`http://${badDns}:${String(originPort)}/`, `${badDns}:${String(originPort)}`)).status, 502, `${cfg.label} HTTP ${badDns}`)
        assert.equal(await sendGuestConnect(`${badDns}:${String(echoPort)}`), 502, `${cfg.label} CONNECT ${badDns}`)
      }
      for (const blocked of ['guest-meta.example', 'guest-loopback.example']) {
        assert.equal((await sendGuestHttp(`http://${blocked}:${String(originPort)}/`, `${blocked}:${String(originPort)}`)).status, 403, `${cfg.label} HTTP ${blocked}`)
        assert.equal(await sendGuestConnect(`${blocked}:${String(echoPort)}`), 403, `${cfg.label} CONNECT ${blocked}`)
      }
      assert.equal(socks4Connections, before, `${cfg.label} must open 0 upstream connections on DNS errors/timeouts/blocks`)
    }
  } finally {
    await bridge.close()
    for (const s of socks5Sockets) s.destroy()
    for (const s of socks4Sockets) s.destroy()
    await Promise.all([closeServer(socks5Server), closeServer(socks4Server), closeServer(origin), closeServer(echoServer)])
  }
})

test('readExact and readHeaderBlock reject promptly on truncated or abruptly closed upstream proxy handshakes without waiting for timeout', async () => {
  const echoServer = net.createServer((sock) => {
    sock.once('data', chunk => sock.end(Buffer.concat([Buffer.from('OK:'), chunk])))
  })
  const echoPort = await listen(echoServer)

  // 1. Truncated SOCKS5 proxy: completes greeting, then sends ONLY the 4-byte reply header
  //    (ATYP 0x01, expecting 6 more bytes) and immediately ends+closes the TCP socket.
  const truncatedSocks5 = net.createServer((client) => {
    let stage = 'greeting'
    let buf = Buffer.alloc(0)
    client.on('error', () => {})
    client.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 'greeting') {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return
        buf = buf.subarray(2 + buf[1])
        client.write(Buffer.from([0x05, 0x00]))
        stage = 'request'
      }
      if (stage === 'request') {
        if (buf.length < 10) return
        // Send truncated 4-byte header + FIN immediately in one turn.
        client.end(Buffer.from([0x05, 0x00, 0x00, 0x01]))
      }
    })
  })
  const truncatedSocks5Port = await listen(truncatedSocks5)

  // 2. Abruptly closing HTTP CONNECT proxy: closes socket before sending \r\n\r\n.
  const closingHttpProxy = net.createServer((client) => {
    client.on('error', () => {})
    client.once('data', () => {
      client.end('HTTP/1.1 200 Partial-Without-CRLF')
    })
  })
  const closingHttpProxyPort = await listen(closingHttpProxy)

  // 3. Abruptly closing SOCKS4 proxy: closes after 3 bytes (< 8 byte reply).
  const truncatedSocks4 = net.createServer((client) => {
    client.on('error', () => {})
    client.once('data', () => {
      client.end(Buffer.from([0x00, 0x5a, 0x00]))
    })
  })
  const truncatedSocks4Port = await listen(truncatedSocks4)

  const healthyHttpProxy = await createMockHttpProxy()

  let pacResult = `SOCKS5 127.0.0.1:${String(truncatedSocks5Port)}; PROXY 127.0.0.1:${String(healthyHttpProxy.port)}`
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),
    resolveSystemProxy: async () => pacResult,
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 5000,
  })
  const auth = `Basic ${Buffer.from(`${new URL(bridge.proxyUrl).username}:${new URL(bridge.proxyUrl).password}`).toString('base64')}`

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
    // 1. Truncated SOCKS5 reply must fail fast (not stall 5s) and immediately fall over to healthy HTTP proxy.
    const t1 = Date.now()
    assert.equal(await sendConnect(`127.0.0.1:${String(echoPort)}`), 200)
    assert.ok(Date.now() - t1 < 1500, `truncated SOCKS5 handshake must fail fast instead of waiting for 5s timeout, took ${String(Date.now() - t1)}ms`)

    // 2. Truncated/closed HTTP CONNECT reply must fail fast and fall over immediately.
    pacResult = `PROXY 127.0.0.1:${String(closingHttpProxyPort)}; PROXY 127.0.0.1:${String(healthyHttpProxy.port)}`
    const t2 = Date.now()
    assert.equal(await sendConnect(`127.0.0.1:${String(echoPort)}`), 200)
    assert.ok(Date.now() - t2 < 1500, `abruptly closed HTTP CONNECT handshake must fail fast, took ${String(Date.now() - t2)}ms`)

    // 3. Truncated SOCKS4 reply must fail fast and fall over immediately.
    pacResult = `SOCKS4 127.0.0.1:${String(truncatedSocks4Port)}; PROXY 127.0.0.1:${String(healthyHttpProxy.port)}`
    const t3 = Date.now()
    assert.equal(await sendConnect(`127.0.0.1:${String(echoPort)}`), 200)
    assert.ok(Date.now() - t3 < 1500, `truncated SOCKS4 handshake must fail fast, took ${String(Date.now() - t3)}ms`)
  } finally {
    await bridge.close()
    await Promise.all([
      closeServer(truncatedSocks5),
      closeServer(closingHttpProxy),
      closeServer(truncatedSocks4),
      healthyHttpProxy.close(),
      closeServer(echoServer),
    ])
  }
})

test('CONNECT gracefully drains buffered tail response on clean upstream EOF under backpressure without truncating or leaking sockets', async () => {
  // Large 4 MiB payload sent by upstream followed by immediate clean FIN (end()).
  // Client pauses reading briefly to force heavy TCP backpressure on the bridge's clientSocket
  // so upstream emits 'end' + 'close' while clientSocket still holds buffered response bytes.
  const payloadSize = 4 * 1024 * 1024
  const expectedPayload = Buffer.alloc(payloadSize)
  for (let i = 0; i < payloadSize; i += 1024) {
    expectedPayload.writeUInt32BE(i, i)
  }
  const expectedSha = sha256Hex(expectedPayload)

  const upstreamSockets = new Set()
  const bulkServer = net.createServer((sock) => {
    upstreamSockets.add(sock)
    sock.on('error', () => {})
    sock.once('close', () => upstreamSockets.delete(sock))
    sock.end(expectedPayload)
  })
  const bulkPort = await listen(bulkServer)

  const finGate = Promise.withResolvers()
  const writeEntered = Promise.withResolvers()
  const dnsEntered = Promise.withResolvers()
  const dnsGate = Promise.withResolvers()
  const earlyFinServer = net.createServer((sock) => {
    upstreamSockets.add(sock)
    sock.on('error', () => {})
    sock.once('close', () => upstreamSockets.delete(sock))
    sock.pause()
    finGate.promise.then(() => {
      if (!sock.destroyed) sock.end('EARLY-UPSTREAM-FIN')
    })
  })
  const earlyFinPort = await listen(earlyFinServer)

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    dnsLookup: async (host) => {
      if (host === 'early-fin.example') {
        dnsEntered.resolve()
        await dnsGate.promise
        return [{ address: '127.0.0.1', family: 4 }]
      }
      return [{ address: '127.0.0.1', family: 4 }]
    },
    dialDirect(opts) {
      const sock = net.connect(opts)
      if (opts.port === earlyFinPort) {
        const origWrite = sock.write.bind(sock)
        sock.write = (...args) => {
          origWrite(...args)
          writeEntered.resolve()
          return false
        }
      }
      return sock
    },
  })
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const auth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  try {
    // 1. High-backpressure 4 MiB download through CONNECT must arrive byte-for-byte intact without truncation.
    const client = net.connect({ host: '127.0.0.1', port: bridge.guestPort })
    const received = await new Promise((resolve, reject) => {
      let headerDone = false
      let headerBuf = Buffer.alloc(0)
      const bodyChunks = []
      let pausedOnce = false
      client.on('error', reject)
      client.on('data', (chunk) => {
        if (!headerDone) {
          headerBuf = Buffer.concat([headerBuf, chunk])
          const sep = headerBuf.indexOf('\r\n\r\n')
          if (sep < 0) return
          const head = headerBuf.subarray(0, sep).toString('latin1')
          assert.match(head, /^HTTP\/1\.1 200 Connection Established/u)
          headerDone = true
          const rest = headerBuf.subarray(sep + 4)
          if (rest.length > 0) bodyChunks.push(rest)
        } else {
          bodyChunks.push(chunk)
        }
        if (headerDone && !pausedOnce) {
          pausedOnce = true
          client.pause()
          setTimeout(() => client.resume(), 120)
        }
      })
      client.once('end', () => resolve(Buffer.concat(bodyChunks)))
      client.write(
        `CONNECT 127.0.0.1:${String(bulkPort)} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${String(bulkPort)}\r\n`
        + `Proxy-Authorization: ${auth}\r\n\r\n`,
      )
    })
    assert.equal(received.length, payloadSize, 'backpressured CONNECT tail response must not be truncated on upstream close')
    assert.equal(sha256Hex(received), expectedSha)
    client.destroy()

    // 2. Clean upstream EOF during early-data flush backpressure delivers full response and closes allowHalfOpen client cleanly.
    const earlyClient = net.connect({ host: '127.0.0.1', port: bridge.guestPort, allowHalfOpen: true })
    let earlyResp = ''
    const earlyEnded = Promise.withResolvers()
    earlyClient.on('error', () => {})
    earlyClient.on('data', (c) => { earlyResp += c.toString('latin1') })
    earlyClient.once('end', () => earlyEnded.resolve())
    earlyClient.write(
      `CONNECT early-fin.example:${String(earlyFinPort)} HTTP/1.1\r\n`
      + `Host: early-fin.example:${String(earlyFinPort)}\r\n`
      + `Proxy-Authorization: ${auth}\r\n\r\n`,
    )
    await dnsEntered.promise
    await new Promise(resolve => earlyClient.write(Buffer.alloc(1024, 0x42), resolve))
    dnsGate.resolve()
    await writeEntered.promise
    await new Promise(resolve => earlyClient.write('TRAILING-AFTER-PAUSE', resolve))
    await new Promise(resolve => setTimeout(resolve, 20))
    finGate.resolve()
    await Promise.race([
      earlyEnded.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('early-fin client did not receive FIN')), 3000)),
    ])
    assert.equal(earlyResp, 'HTTP/1.1 200 Connection Established\r\n\r\nEARLY-UPSTREAM-FIN')
    earlyClient.destroy()
  } finally {
    dnsGate.resolve()
    finGate.resolve()
    await bridge.close()
    for (const s of upstreamSockets) s.destroy()
    await Promise.all([closeServer(bulkServer), closeServer(earlyFinServer)])
  }
})

test('CONNECT bounds slow-client drain wait after clean upstream EOF so stalled clients cannot leak bridge FDs', async () => {
  const stallChunk = Buffer.alloc(1024 * 1024, 0x5a)
  const maxStallOfferBytes = 256 * 1024 * 1024
  let currentUpstream = null
  const upstreamClosed = Promise.withResolvers()
  const bridgeWrites = new WeakMap()

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    clientDrainTimeoutMs: 150,
    dialDirect() {
      const upstream = new PassThrough()
      upstream.setNoDelay = () => upstream
      currentUpstream = upstream
      const pipe = upstream.pipe.bind(upstream)
      upstream.pipe = (dest, ...args) => {
        const stats = { socket: dest, bytes: 0, backpressured: false }
        const write = dest.write.bind(dest)
        dest.write = (chunk, ...writeArgs) => {
          stats.bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))
          const result = write(chunk, ...writeArgs)
          if (result === false) stats.backpressured = true
          return result
        }
        bridgeWrites.set(upstream, stats)
        return pipe(dest, ...args)
      }
      upstream.once('end', () => {
        upstream.destroy()
      })
      upstream.once('close', () => upstreamClosed.resolve())
      setImmediate(() => upstream.emit('connect'))
      return upstream
    },
  })
  const guestCreds = bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.guestPort, realm: 'DS Bot' })
  const auth = `Basic ${Buffer.from(`${guestCreds.username}:${guestCreds.password}`).toString('base64')}`

  try {
    // 1. Feed a paused TCP client until the bridge-side clientSocket really stays write-stalled
    //    (Windows loopback can absorb more than a fixed 16 MiB burst before applying backpressure),
    //    then push clean upstream EOF. The 150ms drain timeout must destroy that clientSocket instead
    //    of hanging forever in `writableEnded && !writableFinished`.
    const stalledClient = net.connect({ host: '127.0.0.1', port: bridge.guestPort })
    const headerSeen = Promise.withResolvers()
    const clientDone = Promise.withResolvers()
    let headerDone = false
    let headerBuf = Buffer.alloc(0)
    let bodyBytes = 0
    stalledClient.on('error', () => clientDone.resolve())
    stalledClient.on('close', () => clientDone.resolve())
    stalledClient.on('data', (chunk) => {
      if (!headerDone) {
        headerBuf = Buffer.concat([headerBuf, chunk])
        const sep = headerBuf.indexOf('\r\n\r\n')
        if (sep < 0) return
        headerDone = true
        bodyBytes += headerBuf.length - (sep + 4)
        stalledClient.pause()
        headerSeen.resolve()
      } else {
        bodyBytes += chunk.length
      }
    })
    stalledClient.write(
      'CONNECT 127.0.0.1:443 HTTP/1.1\r\n'
      + 'Host: 127.0.0.1:443\r\n'
      + `Proxy-Authorization: ${auth}\r\n\r\n`,
    )
    await headerSeen.promise
    const stalledWrite = bridgeWrites.get(currentUpstream)
    assert.ok(stalledWrite, 'test harness must observe the upstream pipe attachment')
    const stalledSocket = stalledWrite.socket
    let offeredBytes = 0
    const offerChunk = () => {
      currentUpstream.write(stallChunk)
      offeredBytes += stallChunk.length
      if (offeredBytes > maxStallOfferBytes) {
        throw new Error(`loopback did not sustain clientSocket backpressure after ${String(maxStallOfferBytes)} offered bytes`)
      }
    }
    for (;;) {
      while (!stalledSocket.writableNeedDrain) {
        offerChunk()
        await new Promise(resolve => setImmediate(resolve))
      }
      // Stop feeding briefly: write backpressure that drains anyway only means the kernel still
      // accepts more data. A genuinely stalled paused client keeps the socket write-stalled.
      await new Promise(resolve => setTimeout(resolve, 50))
      if (stalledSocket.writableNeedDrain) break
    }
    assert.equal(stalledWrite.backpressured, true, 'test setup must observe clientSocket.write() backpressure')
    // Resume past pipe()'s backpressure pause so upstream emits clean EOF immediately while the
    // paused TCP clientSocket stays in `writableEnded && !writableFinished`.
    currentUpstream.end(stallChunk)
    setImmediate(() => currentUpstream.resume())
    await Promise.race([
      upstreamClosed.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('upstream did not emit clean EOF')), 2000)),
    ])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(stalledSocket.writableEnded, true, 'clean upstream EOF must end the bridge client socket')
    assert.equal(stalledSocket.writableFinished, false, 'test setup must leave the stalled client socket draining')
    // Wait past clientDrainTimeoutMs (150ms) before resuming so the bridge drain timer reaps clientSocket.
    await new Promise(resolve => setTimeout(resolve, 400))
    stalledClient.resume()
    await Promise.race([
      clientDone.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('stalled client socket was not reaped by drain timeout')), 2000)),
    ])
    assert.ok(bodyBytes < stalledWrite.bytes, `drain timeout must cut off stalled client before flushing all ${String(stalledWrite.bytes)} bytes written to the bridge socket, got ${String(bodyBytes)}`)
    stalledClient.destroy()

    // 2. Small clean upstream EOF (`writableFinished === true`) waits for client FIN and closes cleanly.
    const smallClient = net.connect({ host: '127.0.0.1', port: bridge.guestPort, allowHalfOpen: true })
    const smallHeader = Promise.withResolvers()
    const smallClosed = Promise.withResolvers()
    let smallBuf = ''
    let smallErr = null
    smallClient.on('error', (err) => { smallErr = err; smallClosed.resolve() })
    smallClient.on('close', () => smallClosed.resolve())
    smallClient.on('data', (chunk) => {
      smallBuf += chunk.toString('latin1')
      if (smallBuf.includes('\r\n\r\n')) smallHeader.resolve()
    })
    smallClient.write(
      'CONNECT 127.0.0.1:443 HTTP/1.1\r\n'
      + 'Host: 127.0.0.1:443\r\n'
      + `Proxy-Authorization: ${auth}\r\n\r\n`,
    )
    await smallHeader.promise
    currentUpstream.end('SMALL-EOF')
    smallClient.end('TLS-CLOSE-NOTIFY')
    await Promise.race([
      smallClosed.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('small clean EOF client did not close cleanly')), 2000)),
    ])
    assert.equal(smallErr, null, 'small clean EOF must not trigger TCP RST on clientSocket')
    assert.equal(smallBuf, 'HTTP/1.1 200 Connection Established\r\n\r\nSMALL-EOF')
    smallClient.destroy()

    // 3. Upstream closes while clientSocket is `writableEnded && !writableFinished`, then client
    //    resumes to read the response and sends trailing TLS close_notify + FIN after `'finish'`:
    //    bridge must wait for client FIN (bounded by drain timeout) instead of sending TCP RST.
    const delayedPayload = Buffer.alloc(2 * 1024 * 1024, 0x6b)
    const finClient = net.connect({ host: '127.0.0.1', port: bridge.guestPort, allowHalfOpen: true })
    const finHeader = Promise.withResolvers()
    const finEnded = Promise.withResolvers()
    const finClosed = Promise.withResolvers()
    let finHeaderDone = false
    let finHeaderBuf = Buffer.alloc(0)
    let finBytes = 0
    let finErr = null
    finClient.on('error', (err) => { finErr = err; finEnded.resolve(); finClosed.resolve() })
    finClient.once('end', () => finEnded.resolve())
    finClient.once('close', () => finClosed.resolve())
    finClient.on('data', (chunk) => {
      if (!finHeaderDone) {
        finHeaderBuf = Buffer.concat([finHeaderBuf, chunk])
        const sep = finHeaderBuf.indexOf('\r\n\r\n')
        if (sep < 0) return
        finHeaderDone = true
        finBytes += finHeaderBuf.length - (sep + 4)
        finClient.pause()
        finHeader.resolve()
      } else {
        finBytes += chunk.length
      }
    })
    finClient.write(
      'CONNECT 127.0.0.1:443 HTTP/1.1\r\n'
      + 'Host: 127.0.0.1:443\r\n'
      + `Proxy-Authorization: ${auth}\r\n\r\n`,
    )
    await finHeader.promise
    currentUpstream.end(delayedPayload)
    setImmediate(() => currentUpstream.resume())
    // Let upstream close while finClient is still paused (`writableEnded && !writableFinished`),
    // then resume well inside the 150ms drain window so client finishes reading and sends close_notify + FIN.
    await new Promise(resolve => setTimeout(resolve, 25))
    finClient.resume()
    await Promise.race([
      finEnded.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('delayed-fin client did not receive full response + FIN')), 2000)),
    ])
    finClient.end('TLS-CLOSE-NOTIFY-AFTER-FINISH')
    await Promise.race([
      finClosed.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('delayed-fin client did not close cleanly after FIN')), 2000)),
    ])
    assert.equal(finErr, null, 'client sending close_notify + FIN after finish must not receive TCP RST')
    assert.equal(finBytes, delayedPayload.length)
    finClient.destroy()
  } finally {
    await bridge.close()
  }
})

test('proxy bridge DS_BOT_PUBLIC_HTTPS_PROXY enforces strict public-only SSRF & IP pinning on direct hops while tolerating TUN fake-IP over active upstream proxies', async () => {
  const origin = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.end('pong')
  })
  const originPort = await listen(origin)

  // Mock upstream HTTP CONNECT proxy that routes any *.example CONNECT to our local echo origin.
  const upstreamConnects = []
  const upstreamProxySockets = new Set()
  const upstreamProxy = http.createServer((_req, res) => res.writeHead(405).end())
  upstreamProxy.on('connect', (req, clientSocket, head) => {
    upstreamConnects.push(req.url)
    upstreamProxySockets.add(clientSocket)
    clientSocket.once('close', () => upstreamProxySockets.delete(clientSocket))
    clientSocket.on('error', () => clientSocket.destroy())
    const up = net.connect({ host: '127.0.0.1', port: originPort }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      clientSocket.pipe(up)
      up.pipe(clientSocket)
    })
    upstreamProxySockets.add(up)
    up.once('close', () => upstreamProxySockets.delete(up))
    up.on('error', () => clientSocket.destroy())
    clientSocket.on('close', () => up.destroy())
  })
  const upstreamProxyPort = await listen(upstreamProxy)

  const dnsMap = new Map([
    ['lan-10.example', [{ address: '10.0.0.5', family: 4 }]],
    ['lan-192.example', [{ address: '192.168.1.10', family: 4 }]],
    ['cgnat.example', [{ address: '100.64.0.10', family: 4 }]],
    ['ula.example', [{ address: 'fd00::1', family: 6 }]],
    ['fakeip.example', [{ address: '198.18.7.6', family: 4 }]],
    ['meta.example', [{ address: '169.254.169.254', family: 4 }]],
    ['public-ok.example', [{ address: '93.184.216.34', family: 4 }]],
  ])
  const dnsLookup = async (host) => {
    const bare = String(host).replace(/\.$/, '')
    if (bare === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }]
    const rec = dnsMap.get(bare)
    if (rec) return rec
    throw Object.assign(new Error(`ENOTFOUND ${bare}`), { code: 'ENOTFOUND' })
  }

  let prefs = { mode: 'direct', url: '', bypass: '' }
  const dialedDirectHosts = []
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    dnsLookup,
    dialDirect: (opts) => {
      dialedDirectHosts.push(opts.host)
      return net.connect({ host: '127.0.0.1', port: originPort })
    },
    allowLoopbackTargets: true,
    timeoutMs: 3000,
  })

  const hostEnv = bridge.applyHostEnv({ ds_bot_public_https_proxy: 'http://stale.example:9999' })
  assert.equal(hostEnv.DS_BOT_PUBLIC_HTTPS_PROXY, bridge.publicProxyUrl)
  assert.equal(hostEnv.ds_bot_public_https_proxy, bridge.publicProxyUrl)
  const parsedPub = new URL(bridge.publicProxyUrl)
  assert.equal(parsedPub.username, 'dsbot-public')
  assert.equal(parsedPub.port, String(bridge.port))

  const publicAuth = `Basic ${Buffer.from(`${parsedPub.username}:${parsedPub.password}`).toString('base64')}`
  const normalParsed = new URL(bridge.proxyUrl)
  const normalAuth = `Basic ${Buffer.from(`${normalParsed.username}:${normalParsed.password}`).toString('base64')}`

  const sendConnect = (auth, authority) => new Promise((resolve, reject) => {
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

  const sendHttp = (auth, targetUrl, hostHeader) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.port,
      method: 'GET',
      path: targetUrl,
      headers: { host: hostHeader, 'proxy-authorization': auth, connection: 'close' },
    }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })

  try {
    // 1. Plain HTTP requests with dsbot-public credentials are rejected with 407 (CONNECT-only identity).
    assert.equal(await sendHttp(publicAuth, `http://public-ok.example:${String(originPort)}/`, `public-ok.example:${String(originPort)}`), 407)

    // 2. In mode: 'direct', dsbot-public blocks literal AND DNS-resolved RFC 1918, CGNAT, ULA, loopback,
    //    local/internal, and RFC 2544 fake-IP with 403 and 0 direct dials (even when allowLoopbackTargets: true).
    for (const authority of [
      `10.0.0.1:${String(originPort)}`,
      `192.168.1.1:${String(originPort)}`,
      `100.64.0.1:${String(originPort)}`,
      `198.18.0.1:${String(originPort)}`,
      `127.0.0.1:${String(originPort)}`,
      `[fd00::1]:${String(originPort)}`,
      `[64:ff9b::10.0.0.1]:${String(originPort)}`,
      `[64:ff9b::168.63.129.16]:${String(originPort)}`,
      `[2002:a83f:8110::1]:${String(originPort)}`,
      `printer.local:${String(originPort)}`,
      `api.internal:${String(originPort)}`,
      `lan-10.example:${String(originPort)}`,
      `lan-192.example:${String(originPort)}`,
      `cgnat.example:${String(originPort)}`,
      `ula.example:${String(originPort)}`,
      `fakeip.example:${String(originPort)}`,
      `meta.example:${String(originPort)}`,
    ]) {
      assert.equal(await sendConnect(publicAuth, authority), 403, `direct dsbot-public CONNECT to ${authority} must return 403`)
    }
    assert.deepEqual(dialedDirectHosts, [], 'blocked direct dsbot-public targets must never dial')

    // 3. Normal dsbot identity still permits private/LAN targets in direct mode (no regression for user LAN endpoints).
    assert.equal(await sendConnect(normalAuth, `lan-10.example:${String(originPort)}`), 200)
    assert.deepEqual(dialedDirectHosts, ['10.0.0.5'])

    // 4. Positive control: public target via dsbot-public in direct mode succeeds with pinned public IP.
    assert.equal(await sendConnect(publicAuth, `public-ok.example:${String(originPort)}`), 200)
    assert.deepEqual(dialedDirectHosts, ['10.0.0.5', '93.184.216.34'])

    // 5. With an active upstream HTTP CONNECT proxy, dsbot-public tolerates TUN fake-IP DNS (198.18.7.6)
    //    and forwards the hostname to the upstream proxy, while STILL blocking literal 198.18.0.1 and
    //    real private/metadata DNS rebinds with 403 and 0 upstream proxy connects.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(upstreamProxyPort)}`, bypass: '' }
    assert.equal(await sendConnect(publicAuth, `fakeip.example:${String(originPort)}`), 200)
    assert.deepEqual(upstreamConnects, [`fakeip.example:${String(originPort)}`])

    for (const blocked of [
      `198.18.0.1:${String(originPort)}`,
      `10.0.0.1:${String(originPort)}`,
      `lan-10.example:${String(originPort)}`,
      `meta.example:${String(originPort)}`,
    ]) {
      assert.equal(await sendConnect(publicAuth, blocked), 403, `proxied dsbot-public CONNECT to ${blocked} must return 403`)
    }
    assert.equal(upstreamConnects.length, 1, 'blocked private/literal targets must never reach upstream proxy')
  } finally {
    await bridge.close()
    for (const sock of upstreamProxySockets) sock.destroy()
    await Promise.all([closeServer(upstreamProxy), closeServer(origin)])
  }
})

test('createProxyBridge PAC DIRECT + PROXY fallback advances past TUN fake-IP on DIRECT while keeping literal and mixed/private blocks terminal', async () => {
  const origin = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.end('ok')
  })
  const originPort = await listen(origin)

  const upstreamConnects = []
  const upstreamSockets = new Set()
  const upstreamProxy = http.createServer((_req, res) => { res.writeHead(405).end() })
  upstreamProxy.on('connect', (req, clientSocket) => {
    upstreamConnects.push(req.url)
    upstreamSockets.add(clientSocket)
    clientSocket.once('close', () => upstreamSockets.delete(clientSocket))
    const upstream = net.connect(originPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  const upstreamProxyPort = await listen(upstreamProxy)

  const dialedDirectHosts = []
  let pacString = `DIRECT; PROXY 127.0.0.1:${String(upstreamProxyPort)}`
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),
    resolveSystemProxy: async () => pacString,
    getEnvProxy: () => ({ http: null, https: null, all: null, bypass: '' }),
    allowLoopbackTargets: true,
    dnsLookup: async (host) => {
      const bare = String(host).toLowerCase().replace(/\.+$/u, '')
      if (bare === 'fakeip.example' || bare === 'fakeip-direct-only.example' || bare === 'fakeip-dead-proxy.example') return [{ address: '198.18.7.6', family: 4 }]
      if (bare === 'mixed-fake-public.example') return [{ address: '198.18.7.6', family: 4 }, { address: '93.184.216.34', family: 4 }]
      if (bare === 'mixed-fake-lan.example') return [{ address: '198.18.7.6', family: 4 }, { address: '10.0.0.5', family: 4 }]
      if (bare === 'lan-10.example') return [{ address: '10.0.0.5', family: 4 }]
      if (bare === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }]
      return [{ address: '93.184.216.34', family: 4 }]
    },
    dialDirect: ({ host }) => {
      dialedDirectHosts.push(host)
      return net.connect({ host: '127.0.0.1', port: originPort })
    },
    log: { warn: () => {} },
  })

  const hostEnv = bridge.applyHostEnv({})
  const publicUrl = new URL(hostEnv.DS_BOT_PUBLIC_HTTPS_PROXY)
  const publicAuth = `Basic ${Buffer.from(`${publicUrl.username}:${publicUrl.password}`).toString('base64')}`

  const sendConnectDetail = authority => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.port,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, 'proxy-authorization': publicAuth },
    })
    req.once('connect', (res, socket) => {
      socket.destroy()
      resolve({ status: res.statusCode, headers: res.headers })
    })
    req.once('response', (res) => {
      res.resume()
      resolve({ status: res.statusCode, headers: res.headers })
    })
    req.once('error', reject)
    req.end()
  })
  const sendConnect = async authority => (await sendConnectDetail(authority)).status

  try {
    // 1. PAC "DIRECT; PROXY ..." with pure DNS fake-IP skips DIRECT (0 direct dials) and succeeds via PROXY.
    assert.equal(await sendConnect(`fakeip.example:${String(originPort)}`), 200)
    assert.deepEqual(dialedDirectHosts, [], 'DIRECT hop must never dial RFC 2544 fake-IP')
    assert.deepEqual(upstreamConnects, [`fakeip.example:${String(originPort)}`])

    // 2. Literal 198.18.0.1, mixed fake-IP + LAN, mixed fake-IP + public, and genuine private DNS remain
    //    terminal 403 (with X-DS-Bot-Proxy-Block: ssrf) and never touch PROXY.
    for (const blocked of [
      `198.18.0.1:${String(originPort)}`,
      `mixed-fake-lan.example:${String(originPort)}`,
      `mixed-fake-public.example:${String(originPort)}`,
      `lan-10.example:${String(originPort)}`,
    ]) {
      const reply = await sendConnectDetail(blocked)
      assert.equal(reply.status, 403, `terminal blocked target ${blocked} must return 403`)
      assert.equal(reply.headers['x-ds-bot-proxy-block'], 'ssrf', `SSRF 403 for ${blocked} must carry X-DS-Bot-Proxy-Block: ssrf`)
    }
    assert.equal(upstreamConnects.length, 1, 'terminal private/mixed/literal targets must never advance to PROXY')

    // 3. PAC "DIRECT" only (no subsequent proxy) still fails closed with 403 and 0 direct dials.
    pacString = 'DIRECT'
    assert.equal(await sendConnect(`fakeip-direct-only.example:${String(originPort)}`), 403)
    assert.deepEqual(dialedDirectHosts, [])

    // 4. PAC "PROXY <dead>; DIRECT" preserves the upstream proxy's 502 transport failure instead of
    //    overwriting it with the trailing DIRECT hop's fakeIpDirectOnly 403 error.
    const deadServer = net.createServer()
    const deadPort = await listen(deadServer)
    await closeServer(deadServer)
    pacString = `PROXY 127.0.0.1:${String(deadPort)}; DIRECT`
    assert.equal(await sendConnect(`fakeip-dead-proxy.example:${String(originPort)}`), 502)
    assert.deepEqual(dialedDirectHosts, [])
  } finally {
    await bridge.close()
    for (const sock of upstreamSockets) sock.destroy()
    await Promise.all([closeServer(upstreamProxy), closeServer(origin)])
  }
})
