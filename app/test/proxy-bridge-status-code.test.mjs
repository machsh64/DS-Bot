import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'
import { createProxyBridge } from '../src/proxy-bridge.mjs'

const STATUS_RESPONSES = new Map([
  ['/000', 'HTTP/1.1 000 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'],
  ['/099', 'HTTP/1.1 099 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'],
  ['/200', 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'],
  ['/404', 'HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found'],
])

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

function createRawStatusServer() {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let received = Buffer.alloc(0)
    const onData = (chunk) => {
      received = Buffer.concat([received, chunk])
      const end = received.indexOf('\r\n\r\n')
      if (end === -1) return
      socket.off('data', onData)
      const requestLine = received.subarray(0, end).toString('latin1').split('\r\n')[0]
      const path = requestLine.split(' ')[1]
      socket.end(STATUS_RESPONSES.get(path) ?? 'HTTP/1.1 500 Unknown\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    }
    socket.on('data', onData)
  })
  return {
    server,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await closeServer(server)
    },
  }
}

function requestThroughBridge(port, authHeader, targetUrl, timeoutMs = 600) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = (outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    const target = new URL(targetUrl)
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: targetUrl,
      headers: {
        host: target.host,
        'proxy-authorization': authHeader,
        connection: 'close',
      },
    }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.once('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      res.once('error', error => finish({ responseError: error.code }))
      res.once('aborted', () => finish({ aborted: true }))
    })
    req.once('error', error => finish({ error: error.code }))
    timer = setTimeout(() => {
      req.destroy()
      finish({ timeout: true })
    }, timeoutMs)
    timer.unref?.()
    req.end()
  })
}

async function assertMalformedStatusGuard(role, malformedPath) {
  const raw = createRawStatusServer()
  const rawPort = await listen(raw.server)
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    resolveSystemProxy: async () => 'DIRECT',
    getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
    allowLoopbackTargets: true,
    allowGuestLoopbackTargets: true,
    timeoutMs: 2000,
    log: { warn() {} },
  })

  const uncaught = []
  const onUncaught = (error) => { uncaught.push(error) }
  process.on('uncaughtException', onUncaught)
  try {
    let port = bridge.port
    let authHeader
    if (role === 'guest') {
      port = bridge.guestPort
      const creds = bridge.answerLogin({
        isProxy: true,
        scheme: 'basic',
        host: '127.0.0.1',
        port: bridge.guestPort,
        realm: 'DS Bot',
      })
      authHeader = `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`
    } else {
      const url = new URL(bridge.proxyUrl)
      authHeader = `Basic ${Buffer.from(`${url.username}:${url.password}`).toString('base64')}`
    }
    const target = path => `http://127.0.0.1:${String(rawPort)}${path}`

    const outcome = await requestThroughBridge(port, authHeader, target(malformedPath))
    assert.deepEqual(
      uncaught.map(error => error.code),
      [],
      `malformed upstream status must not escape as uncaughtException: ${uncaught.map(error => `${error.code}: ${error.message}`).join('; ')}`,
    )
    assert.deepEqual(
      { status: outcome.status },
      { status: 502 },
      `${role} ${malformedPath} must return a controlled 502, got ${JSON.stringify(outcome)}`,
    )

    const ok = await requestThroughBridge(port, authHeader, target('/200'))
    assert.deepEqual(ok, { status: 200, body: 'ok' }, `${role} bridge must keep serving a normal 200 after malformed status lines`)
    const missing = await requestThroughBridge(port, authHeader, target('/404'))
    assert.deepEqual(missing, { status: 404, body: 'not found' }, `${role} bridge must preserve normal 404 responses`)
    assert.deepEqual(uncaught, [])
  } finally {
    process.off('uncaughtException', onUncaught)
    await bridge.close()
    await raw.close()
  }
}

for (const role of ['main', 'guest']) {
  for (const malformedPath of ['/000', '/099']) {
    test(`${role} proxy bridge converts malformed ${malformedPath.slice(1)} upstream status into 502 without uncaught exceptions`, async () => {
      await assertMalformedStatusGuard(role, malformedPath)
    })
  }
}
