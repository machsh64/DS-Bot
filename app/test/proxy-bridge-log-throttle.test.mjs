// Proxy bridge 502 log throttling: repeated identical 502 errors (e.g. play.googleapis.com:443
// ENOTFOUND every 5s) are throttled with exponential backoff and suppressed counts while
// preserving every HTTP/CONNECT 502 response and logging distinct targets immediately.
import assert from 'node:assert/strict'
import { createConnection, createServer } from 'node:net'
import { test } from 'node:test'
import { createProxyBridge } from '../src/proxy-bridge.mjs'

async function getClosedPort() {
  const srv = createServer()
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  await new Promise(resolve => srv.close(resolve))
  return port
}

function connectThroughBridge(bridgePort, authHeader, authority) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: bridgePort })
    let buf = ''
    socket.once('connect', () => {
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\n`
        + `Host: ${authority}\r\n`
        + `Proxy-Authorization: ${authHeader}\r\n`
        + '\r\n',
      )
    })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const end = buf.indexOf('\r\n\r\n')
      if (end !== -1) {
        const statusLine = buf.slice(0, buf.indexOf('\r\n'))
        socket.destroy()
        resolve(statusLine)
      }
    })
    socket.once('error', reject)
  })
}

test('createProxyBridge throttles identical 502 warnings with exponential backoff and suppressed counts', async () => {
  const portA = await getClosedPort()
  const portB = await getClosedPort()
  const warnings = []
  let nowMs = 1_000_000

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 2_000,
    badGatewayLogWindowMs: 60_000,
    now: () => nowMs,
    log: { warn: msg => warnings.push(String(msg)) },
  })
  const parsed = new URL(bridge.proxyUrl)
  const auth = `Basic ${Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64')}`

  try {
    // 10 rapid CONNECT failures to portA within 25s -> all return 502, only 1 warning logged.
    for (let i = 0; i < 10; i += 1) {
      const status = await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`)
      assert.match(status, /^HTTP\/1\.1 502\b/)
      nowMs += 2_500
    }
    assert.equal(warnings.length, 1, `expected 1 warning in first 60s window, got ${JSON.stringify(warnings)}`)
    assert.match(warnings[0], new RegExp(`CONNECT 127\\.0\\.0\\.1:${String(portA)}`))
    assert.doesNotMatch(warnings[0], /suppressed/)

    // A failure on a distinct target portB logs immediately without waiting on portA's cooldown.
    const statusB = await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portB)}`)
    assert.match(statusB, /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 2, 'distinct target must log immediately')
    assert.match(warnings[1], new RegExp(`CONNECT 127\\.0\\.0\\.1:${String(portB)}`))

    // Advance past portA's initial 60s window -> logs with suppressed count (9) and backs off to 120s.
    nowMs = 1_060_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 3)
    assert.match(warnings[2], /\(suppressed 9 similar warnings\)$/)

    // Inside the 120s backoff window (at +90s) -> suppressed.
    nowMs = 1_150_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 3)

    // Past the 120s window (at +120s) -> logs with (suppressed 1 similar warnings) and backs off to 240s.
    nowMs = 1_180_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 4)
    assert.match(warnings[3], /\(suppressed 1 similar warnings\)$/)

    // Inside the 240s backoff (at +180s) -> suppressed; past 240s -> logs and caps backoff at 300s (not 480s).
    nowMs = 1_360_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 4)

    nowMs = 1_420_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 5)
    assert.match(warnings[4], /\(suppressed 1 similar warnings\)$/)

    // Backoff must cap at 300s (not 480s): firing at +300s logs again.
    nowMs = 1_720_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 6)
    assert.doesNotMatch(warnings[5], /suppressed/)

    // After a long quiet period (>= 600s) even WITH prior suppressed warnings, backoff resets to 60s.
    nowMs = 1_730_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 6, 'suppressed inside 300s window before long quiet gap')
    nowMs = 2_400_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 7)
    assert.match(warnings[6], /\(suppressed 1 similar warnings\)$/)
    nowMs = 2_460_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 8, 'long quiet period must reset backoff back to 60s even when suppressed > 0')

    // Backward clock jump (NTP correction) must fail open and reset backoff instead of suppressing.
    nowMs = 2_000_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 9, 'backward clock jump must not suppress warnings')

    // Non-finite now() fails open without poisoning subsequent finite throttling.
    nowMs = Number.POSITIVE_INFINITY
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 10)
    nowMs = 2_010_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 10, 'finite window after non-finite now() must remain intact')
  } finally {
    await bridge.close()
  }
})

test('createProxyBridge supports badGatewayLogWindowMs <= 0 (unthrottled) and > 300s without shrinking', async () => {
  const closedPort = await getClosedPort()

  // 1. windowMs = 0 disables throttling.
  const rawWarnings = []
  const rawBridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    allowLoopbackTargets: true,
    badGatewayLogWindowMs: 0,
    log: { warn: msg => rawWarnings.push(String(msg)) },
  })
  const rawUrl = new URL(rawBridge.proxyUrl)
  const rawAuth = `Basic ${Buffer.from(`${rawUrl.username}:${rawUrl.password}`).toString('base64')}`
  try {
    for (let i = 0; i < 3; i += 1) {
      assert.match(await connectThroughBridge(rawBridge.port, rawAuth, `127.0.0.1:${String(closedPort)}`), /^HTTP\/1\.1 502\b/)
    }
    assert.equal(rawWarnings.length, 3)
  } finally {
    await rawBridge.close()
  }

  // 2. windowMs = 600_000 (> default 300_000 max) stays at 600_000 instead of shrinking to 300_000.
  let nowMs = 1_000_000
  const longWarnings = []
  const longBridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    allowLoopbackTargets: true,
    badGatewayLogWindowMs: 600_000,
    now: () => nowMs,
    log: { warn: msg => longWarnings.push(String(msg)) },
  })
  const longUrl = new URL(longBridge.proxyUrl)
  const longAuth = `Basic ${Buffer.from(`${longUrl.username}:${longUrl.password}`).toString('base64')}`
  try {
    await connectThroughBridge(longBridge.port, longAuth, `127.0.0.1:${String(closedPort)}`)
    nowMs += 10_000
    await connectThroughBridge(longBridge.port, longAuth, `127.0.0.1:${String(closedPort)}`)
    nowMs = 1_600_000
    await connectThroughBridge(longBridge.port, longAuth, `127.0.0.1:${String(closedPort)}`)
    assert.equal(longWarnings.length, 2)
    // At +400s (>300s default max, <600s configured window), must still be suppressed.
    nowMs = 2_000_000
    await connectThroughBridge(longBridge.port, longAuth, `127.0.0.1:${String(closedPort)}`)
    assert.equal(longWarnings.length, 2, 'configured window > 300s must never shrink to 300s')
  } finally {
    await longBridge.close()
  }
})
