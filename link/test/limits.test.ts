import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { WebSocket as WsClient } from 'ws'
import { HostLink, PROTOCOL_VERSION, RELAY_ERROR_MESSAGES, RelayTransport, RpcClient, SecureTransport, clearRelayCapacityProbeCache, createControlFrame, deviceIdFor, extractHttpCapacityCode, generateKeyPair, probeRelayCapacity, randomToken, relayCapacityCode, relayErrorMessage } from '../src/index.ts'
import { startRelayServer, type RelayServerOptions } from '../server/server.ts'
import { DeviceStore } from '../server/store.ts'

async function relay(options: RelayServerOptions) {
  const server = await startRelayServer(options)
  after(() => server.close())
  return server
}

function device() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), publicKey: keys.publicKey, token: randomToken() }
}

async function open(url: string, headers: Record<string, string> = {}): Promise<WsClient | number> {
  const ws = new WsClient(url, { headers })
  return new Promise(resolve => {
    ws.once('open', () => { after(() => ws.close()); resolve(ws) })
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
  })
}

async function hello(url: string, self = device(), headers: Record<string, string> = {}): Promise<string> {
  const ws = await open(url, headers)
  if (typeof ws === 'number') return String(ws)
  ws.send(JSON.stringify(createControlFrame('hello', {
    role: 'client',
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: self.token,
    protocols: [PROTOCOL_VERSION],
    capabilities: ['transport.relay'],
  })))
  const reply = JSON.parse(String(await new Promise(resolve => ws.once('message', resolve)))) as { type: string; payload: { code?: string } }
  ws.close()
  return reply.type === 'error' ? reply.payload.code ?? 'error' : reply.type
}

test('one address may hold only so many sockets, and gets a slot back when one closes', async () => {
  const server = await relay({ maxSocketsPerAddress: 2 })
  const first = await open(server.url)
  const second = await open(server.url)
  assert.equal(await open(server.url), 429)
  assert.ok(first instanceof WsClient && second instanceof WsClient)
  await new Promise(resolve => { first.once('close', resolve); first.close() })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok((await open(server.url)) instanceof WsClient)
})

test('one address may register only so many new devices an hour, but known devices still come back', async () => {
  const server = await relay({ maxNewDevicesPerHour: 2 })
  const known = device()
  assert.equal(await hello(server.url, known), 'hello.ack')
  assert.equal(await hello(server.url), 'hello.ack')
  assert.equal(await hello(server.url), 'RATE_LIMITED')
  assert.equal(await hello(server.url, known), 'hello.ack')
})

test('behind a trusted proxy, limits apply to the forwarded address only', async () => {
  const server = await relay({ maxNewDevicesPerHour: 1, trustProxy: true })
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '203.0.113.9, 198.51.100.1' }), 'hello.ack')
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.1' }), 'RATE_LIMITED')
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.2' }), 'hello.ack')
})

test('the forwarded header is ignored unless the proxy is trusted', async () => {
  const server = await relay({ maxNewDevicesPerHour: 1 })
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.3' }), 'hello.ack')
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.4' }), 'RATE_LIMITED')
})

test('one address may send only so many bytes an hour across reconnects', async () => {
  const server = await relay({ maxBytesPerHour: 450, trustProxy: true })
  const self = device()
  assert.equal(await hello(server.url, self, { 'x-forwarded-for': '198.51.100.9' }), 'hello.ack')
  assert.equal(await hello(server.url, self, { 'x-forwarded-for': '198.51.100.9' }), 'RATE_LIMITED')
  assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.10' }), 'hello.ack')
})

test('devices not seen for a long time are forgotten, and the file keeps the rest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-store-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'devices.json')
  const now = Date.now()
  const record = (lastSeen: number) => ({ role: 'client', identityKey: 'k', tokenHash: 'h', firstSeen: lastSeen, lastSeen })
  writeFileSync(file, JSON.stringify({ old: record(now - 200 * 86_400_000), recent: record(now - 86_400_000) }))
  const store = new DeviceStore(file)
  assert.equal(store.prune(180 * 86_400_000, now), 1)
  store.flush()
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['recent'])
})

test('DeviceStore throttles lastSeen writes and skips flushing when clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-store-throttle-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'devices.json')
  const t0 = 1_700_000_000_000
  const store = new DeviceStore(file, { lastSeenTouchMs: 3_600_000, saveDebounceMs: 30_000 })
  const self = device()
  store.admit(self.deviceId, 'host', self.publicKey, self.token, t0)
  store.flush()
  const initialRaw = readFileSync(file, 'utf8')
  const sentinel = JSON.stringify({ sentinel: true })
  writeFileSync(file, sentinel)

  // Re-admitting within lastSeenTouchMs must neither mark dirty nor rewrite disk.
  store.admit(self.deviceId, 'host', self.publicKey, self.token, t0 + 60_000)
  store.flush()
  assert.equal(readFileSync(file, 'utf8'), sentinel)
  assert.equal(store.get(self.deviceId)?.lastSeen, t0)

  // Re-admitting after lastSeenTouchMs updates lastSeen and persists on flush.
  store.admit(self.deviceId, 'host', self.publicKey, self.token, t0 + 3_600_000)
  store.flush()
  const updated = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { lastSeen: number }>
  assert.equal(updated[self.deviceId]?.lastSeen, t0 + 3_600_000)
  assert.notEqual(initialRaw, readFileSync(file, 'utf8'))

  // A transient write failure keeps dirty=true so a subsequent flush persists the update.
  const blocker = `${file}.tmp`
  mkdirSync(blocker)
  store.admit(self.deviceId, 'host', self.publicKey, self.token, t0 + 7_200_000)
  assert.throws(() => store.flush())
  rmSync(blocker, { recursive: true, force: true })
  store.flush()
  const recovered = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { lastSeen: number }>
  assert.equal(recovered[self.deviceId]?.lastSeen, t0 + 7_200_000)
})

test('relay server supports listening on a Unix domain socket and validates socketPath', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-unix-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(startRelayServer({ socketPath: 'relative.sock' }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: join(dir, 'bad:name.sock') }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: join(dir, 'with space.sock') }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: join(dir, 'caret^name.sock') }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: join(dir, 'nonascii-é.sock') }), /Invalid Unix socket path/)
  await assert.rejects(startRelayServer({ socketPath: `${dir}/${'a'.repeat(120)}.sock` }), /sun_path limit/)

  const regularFile = join(dir, 'keep.txt')
  writeFileSync(regularFile, 'do-not-delete')
  await assert.rejects(startRelayServer({ socketPath: regularFile, trustProxy: true }), /Refusing to remove non-socket path/)
  assert.equal(readFileSync(regularFile, 'utf8'), 'do-not-delete')

  const socketPath = join(dir, 'relay.sock')
  const server = await startRelayServer({ socketPath, socketMode: 0o660, trustProxy: true })
  try {
    assert.equal(server.url, `ws+unix://${socketPath}:/v1/link`)
    assert.equal(statSync(socketPath).mode & 0o777, 0o660)
    // A second server must not unlink or hijack an actively listening socket.
    await assert.rejects(startRelayServer({ socketPath, trustProxy: true }), { code: 'EADDRINUSE' })
    const health = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ socketPath, path: '/healthz', method: 'GET' }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.once('error', reject)
      req.end()
    })
    assert.deepEqual(health, { status: 200, body: 'ok\n' })
    assert.equal(await hello(server.url, device(), { 'x-forwarded-for': '198.51.100.42' }), 'hello.ack')
  } finally {
    await server.close()
    await server.close()
  }
  assert.equal(existsSync(socketPath), false)
})

test('maxSockets saturation rejects with HTTP 503 while cross-origin stays 403', async () => {
  const server = await relay({ maxSockets: 1, maxSocketsPerAddress: 10 })
  const first = await open(server.url)
  assert.ok(first instanceof WsClient)
  assert.equal(await open(server.url), 503)
  assert.equal(await open(server.url, { origin: 'https://evil.example' }), 403)
  await new Promise(resolve => { first.once('close', resolve); first.close() })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok((await open(server.url)) instanceof WsClient)
})

test('hourly traffic cap sends a clear retryable message and surfaces on HostLink and RpcClient', async () => {
  // Generous enough for host + phone hello and handshake, tight enough to trip on one RPC payload.
  const server = await relay({ maxBytesPerHour: 3_200 })
  const hostKeys = generateKeyPair()
  const hostIdentity = { deviceId: deviceIdFor(hostKeys.publicKey), publicKey: hostKeys.publicKey, privateKey: hostKeys.privateKey }
  const phoneKeys = generateKeyPair()
  const phoneIdentity = { deviceId: deviceIdFor(phoneKeys.publicKey), publicKey: phoneKeys.publicKey, privateKey: phoneKeys.privateKey }

  const host = new HostLink({
    url: server.url,
    identity: hostIdentity,
    accessToken: randomToken(),
    retryMs: [40, 200],
    admits: () => true,
    authorize: () => true,
    handle: async () => ({ big: 'x'.repeat(2_600) }),
  })
  after(() => host.stop())
  host.start()
  await host.waitOnline(5_000)

  const relayTransport = new RelayTransport(server.url, {
    deviceId: phoneIdentity.deviceId,
    identityKey: phoneIdentity.publicKey,
    accessToken: randomToken(),
    targetDeviceId: hostIdentity.deviceId,
  })
  const secure = new SecureTransport(relayTransport, phoneIdentity, {
    deviceId: hostIdentity.deviceId,
    identityKey: hostIdentity.publicKey,
  })
  const client = new RpcClient(secure, 3_000)
  after(() => client.close())
  await client.connect()

  let closed = false
  client.onClose(() => { closed = true })
  await assert.rejects(client.rpc('bot', { payload: 'y'.repeat(2_000) }))

  const deadline = Date.now() + 3_000
  while ((!closed || host.errorCode === undefined) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(host.errorCode, 'RATE_LIMITED')
  assert.equal(host.error, RELAY_ERROR_MESSAGES.RATE_LIMITED)
  assert.equal(closed, true)
  assert.equal((client.closeReason as { code?: string } | undefined)?.code, 'RATE_LIMITED')
  assert.equal(client.closeReason?.message, RELAY_ERROR_MESSAGES.RATE_LIMITED)
})

test('hourly traffic limit control frame carries retryable=true and human-readable message', async () => {
  const server = await relay({ maxBytesPerHour: 450, trustProxy: true })
  const self = device()
  assert.equal(await hello(server.url, self, { 'x-forwarded-for': '198.51.100.77' }), 'hello.ack')
  const ws = await open(server.url, { 'x-forwarded-for': '198.51.100.77' })
  assert.ok(ws instanceof WsClient)
  ws.send(JSON.stringify(createControlFrame('hello', {
    role: 'client',
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: self.token,
    protocols: [PROTOCOL_VERSION],
    capabilities: ['transport.relay'],
  })))
  const reply = JSON.parse(String(await new Promise(resolve => ws.once('message', resolve)))) as {
    type: string
    payload: { code?: string; message?: string; retryable?: boolean }
  }
  ws.close()
  assert.equal(reply.type, 'error')
  assert.equal(reply.payload.code, 'RATE_LIMITED')
  assert.equal(reply.payload.retryable, true)
  assert.equal(reply.payload.message, RELAY_ERROR_MESSAGES.RATE_LIMITED)
})

test('HostLink and RelayTransport recover friendly capacity copy from WebSocket close reasons', async () => {
  const hostKeys = generateKeyPair()
  const hostIdentity = { deviceId: deviceIdFor(hostKeys.publicKey), publicKey: hostKeys.publicKey, privateKey: hostKeys.privateKey }
  let hostFake: { onopen?: () => void; onmessage?: (ev: { data: string }) => void; onclose?: (ev: { code?: number; reason?: string }) => void; readyState: number; binaryType?: string; send: () => void; close: () => void } | undefined
  const host = new HostLink({
    url: 'ws://127.0.0.1:1/v1/link',
    identity: hostIdentity,
    accessToken: randomToken(),
    retryMs: [500, 1_000],
    admits: () => true,
    authorize: () => true,
    handle: async () => ({}),
    createSocket: () => {
      const sock: {
        onopen?: () => void
        onmessage?: (ev: { data: string }) => void
        onclose?: (ev: { code?: number; reason?: string }) => void
        readyState: number
        binaryType?: string
        send: () => void
        close: () => void
      } = {
        readyState: 1,
        binaryType: 'arraybuffer',
        send() {},
        close() { sock.readyState = 3 },
      }
      hostFake = sock
      queueMicrotask(() => sock.onclose?.({ code: 4001, reason: 'SLOW_CONSUMER' }))
      return sock as unknown as WebSocket
    },
  })
  after(() => host.stop())
  host.start()
  const deadline = Date.now() + 2_000
  while (host.errorCode === undefined && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(hostFake)
  assert.equal(host.errorCode, 'SLOW_CONSUMER')
  assert.equal(host.error, RELAY_ERROR_MESSAGES.SLOW_CONSUMER)

  const phoneKeys = generateKeyPair()
  const transport = new RelayTransport('ws://127.0.0.1:1/v1/link', {
    deviceId: deviceIdFor(phoneKeys.publicKey),
    identityKey: phoneKeys.publicKey,
    accessToken: randomToken(),
    targetDeviceId: hostIdentity.deviceId,
    createSocket: () => {
      const sock = {
        readyState: 1,
        binaryType: 'arraybuffer',
        send() {},
        close() { sock.readyState = 3 },
      }
      queueMicrotask(() => (sock as unknown as { onclose?: (ev: { code?: number; reason?: string }) => void }).onclose?.({ code: 4001, reason: 'RATE_LIMITED' }))
      return sock as unknown as WebSocket
    },
  })
  await assert.rejects(
    transport.connect(),
    (error: unknown) => (error as { code?: string })?.code === 'RATE_LIMITED'
      && (error as Error).message === RELAY_ERROR_MESSAGES.RATE_LIMITED,
  )
})

test('HTTP 503 maxSockets upgrade rejection is classified as SERVER_FULL on both RelayTransport and HostLink with probe throttling', async () => {
  clearRelayCapacityProbeCache()
  const server = await relay({ maxSockets: 1, maxSocketsPerAddress: 10 })
  const occupant = await open(server.url)
  assert.ok(occupant instanceof WsClient)

  // /v1/auth-info advertises capacityCode while saturated and omits it once capacity frees up.
  const authUrl = server.url.replace(/^ws:/, 'http:').replace(/\/v1\/link$/, '/v1/auth-info')
  const saturatedInfo = await (await fetch(authUrl)).json() as { authMode: string; capacityCode?: string }
  assert.equal(saturatedInfo.capacityCode, 'SERVER_FULL')

  const phoneKeys = generateKeyPair()
  const hostKeys = generateKeyPair()
  const hostIdentity = { deviceId: deviceIdFor(hostKeys.publicKey), publicKey: hostKeys.publicKey, privateKey: hostKeys.privateKey }

  const transport = new RelayTransport(server.url, {
    deviceId: deviceIdFor(phoneKeys.publicKey),
    identityKey: phoneKeys.publicKey,
    accessToken: randomToken(),
    targetDeviceId: hostIdentity.deviceId,
  })
  await assert.rejects(
    transport.connect(),
    (error: unknown) => (error as { code?: string })?.code === 'SERVER_FULL'
      && (error as Error).message === RELAY_ERROR_MESSAGES.SERVER_FULL,
  )

  const host = new HostLink({
    url: server.url,
    identity: hostIdentity,
    accessToken: randomToken(),
    retryMs: [500, 1_000],
    admits: () => true,
    authorize: () => true,
    handle: async () => ({}),
  })
  after(() => host.stop())
  host.start()
  const deadline = Date.now() + 3_000
  while (host.errorCode === undefined && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(host.errorCode, 'SERVER_FULL')
  assert.equal(host.error, RELAY_ERROR_MESSAGES.SERVER_FULL)

  // Probe cooldown prevents repeated HTTP calls within the cooldown window.
  let probeCalls = 0
  const throttledUrl = 'ws://127.0.0.1:9/v1/link'
  const fakeFetch: typeof fetch = async () => {
    probeCalls += 1
    return new Response('busy', { status: 429 })
  }
  assert.equal(await probeRelayCapacity(throttledUrl, { fetchFn: fakeFetch, cooldownMs: 15_000, now: () => 1_000 }), 'RATE_LIMITED')
  assert.equal(await probeRelayCapacity(throttledUrl, { fetchFn: fakeFetch, cooldownMs: 15_000, now: () => 5_000 }), 'RATE_LIMITED')
  assert.equal(probeCalls, 1)

  await new Promise(resolve => { occupant.once('close', resolve); occupant.close() })
  await new Promise(resolve => setTimeout(resolve, 50))
  const freeInfo = await (await fetch(authUrl)).json() as { authMode: string; capacityCode?: string }
  assert.equal(freeInfo.capacityCode, undefined)
})

test('HostLink updates close reasons across retries and clears stale authError and errorCode on subsequent attempts', async () => {
  const hostKeys = generateKeyPair()
  const hostIdentity = { deviceId: deviceIdFor(hostKeys.publicKey), publicKey: hostKeys.publicKey, privateKey: hostKeys.privateKey }
  let attempt = 0
  const host = new HostLink({
    url: 'ws://127.0.0.1:1/v1/link',
    identity: hostIdentity,
    accessToken: randomToken(),
    retryMs: [20, 40],
    probeCapacity: false,
    admits: () => true,
    authorize: () => true,
    handle: async () => ({}),
    createSocket: () => {
      attempt += 1
      const currentAttempt = attempt
      const sock: {
        onopen?: () => void
        onmessage?: (ev: { data: string }) => void
        onclose?: (ev: { code?: number; reason?: string }) => void
        readyState: number
        binaryType?: string
        send: () => void
        close: () => void
      } = {
        readyState: 1,
        binaryType: 'arraybuffer',
        send() {},
        close() { sock.readyState = 3 },
      }
      queueMicrotask(() => {
        if (currentAttempt === 1) {
          sock.onmessage?.({
            data: JSON.stringify(createControlFrame('error', {
              code: 'ACCOUNT_AUTH_REQUIRED',
              message: 'Sign in required',
              retryable: false,
            })),
          })
        } else if (currentAttempt === 2) {
          // Prior attempt left lastError & lastAuthError set; a new close reason must still be applied and clear stale authError.
          sock.onclose?.({ code: 4001, reason: 'SLOW_CONSUMER' })
        } else {
          // A subsequent plain close without reason must clear stale errorCode rather than sticking on SLOW_CONSUMER.
          sock.onclose?.({ code: 1006, reason: '' })
        }
      })
      return sock as unknown as WebSocket
    },
  })
  after(() => host.stop())
  host.start()

  const waitFor = async (pred: () => boolean) => {
    const deadline = Date.now() + 2_000
    while (!pred() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(pred(), true)
  }

  await waitFor(() => attempt >= 1 && host.authError === 'ACCOUNT_AUTH_REQUIRED')
  assert.equal(host.errorCode, 'ACCOUNT_AUTH_REQUIRED')

  host.reconnectNow()
  await waitFor(() => attempt >= 2 && host.errorCode === 'SLOW_CONSUMER')
  assert.equal(host.error, RELAY_ERROR_MESSAGES.SLOW_CONSUMER)
  assert.equal(host.authError, undefined)

  host.reconnectNow()
  await waitFor(() => attempt >= 3 && host.errorCode === undefined && host.error === 'The Server closed the connection (code 1006).')
  assert.equal(host.diagnostic?.code, 'WS_CLOSE_1006')
  assert.equal(host.diagnostic?.closeCode, 1006)
})

test('RelayTransport still probes capacity when a custom createSocket is supplied without fetch (Android path)', async () => {
  clearRelayCapacityProbeCache()
  const server = await relay({ maxSockets: 1, maxSocketsPerAddress: 10 })
  const occupant = await open(server.url)
  assert.ok(occupant instanceof WsClient)

  const phoneKeys = generateKeyPair()
  const hostKeys = generateKeyPair()
  const transport = new RelayTransport(server.url, {
    deviceId: deviceIdFor(phoneKeys.publicKey),
    identityKey: phoneKeys.publicKey,
    accessToken: randomToken(),
    targetDeviceId: deviceIdFor(hostKeys.publicKey),
    // Mirrors mobile/src/connection.ts on Android: supplies createSocket without passing fetch.
    createSocket: url => new WebSocket(url),
  })
  await assert.rejects(
    transport.connect(),
    (error: unknown) => (error as { code?: string })?.code === 'SERVER_FULL'
      && (error as Error).message === RELAY_ERROR_MESSAGES.SERVER_FULL,
  )
  await new Promise(resolve => { occupant.once('close', resolve); occupant.close() })
})

test('extractHttpCapacityCode matches HTTP status contexts only and ignores host/port/IPv6 tokens', () => {
  assert.equal(extractHttpCapacityCode({ status: 503 }), 'SERVER_FULL')
  assert.equal(extractHttpCapacityCode({ statusCode: 429 }), 'RATE_LIMITED')
  assert.equal(extractHttpCapacityCode({ message: 'Unexpected server response: 503' }), 'SERVER_FULL')
  assert.equal(extractHttpCapacityCode({ message: "Expected HTTP 101 response but was '429 Too Many Requests'" }), 'RATE_LIMITED')
  assert.equal(extractHttpCapacityCode({ error: { message: 'HTTP/1.1 503 Service Unavailable' } }), 'SERVER_FULL')
  assert.equal(extractHttpCapacityCode({ message: 'connect ECONNREFUSED 127.0.0.1:429' }), undefined)
  assert.equal(extractHttpCapacityCode({ message: 'getaddrinfo ENOTFOUND relay-503.example.com' }), undefined)
  assert.equal(extractHttpCapacityCode({ error: { message: 'connect ETIMEDOUT [fd00::503]:8789' } }), undefined)
})

test('relayErrorMessage guards against prototype keys like __proto__, toString, and constructor', () => {
  for (const crafted of ['__proto__', 'toString', 'constructor', 'valueOf']) {
    assert.equal(relayErrorMessage(crafted), crafted)
    assert.equal(relayErrorMessage(crafted, 'Custom relay note'), 'Custom relay note')
  }
  assert.equal(relayErrorMessage('RATE_LIMITED', 'RATE_LIMITED'), RELAY_ERROR_MESSAGES.RATE_LIMITED)
  assert.equal(relayErrorMessage('ACCOUNT_AUTH_REQUIRED'), 'Sign in with your DS Bot account to use this Relay Server.')
})

test('probeRelayCapacity uses short cooldown on network errors, supports per-URL cache clearing, and ignores RPC-layer RATE_LIMITED', async () => {
  const url = 'ws://127.0.0.1:10/v1/link'
  clearRelayCapacityProbeCache(url)
  let calls = 0
  let failNetwork = true
  const fetchFn: typeof fetch = async () => {
    calls += 1
    if (failNetwork) throw new Error('network down')
    return new Response('busy', { status: 503 })
  }
  assert.equal(await probeRelayCapacity(url, { fetchFn, cooldownMs: 15_000, now: () => 1_000 }), undefined)
  // Within the 2s network-error cooldown, do not re-fetch.
  assert.equal(await probeRelayCapacity(url, { fetchFn, cooldownMs: 15_000, now: () => 2_500 }), undefined)
  assert.equal(calls, 1)
  // Once the 2s network-error cooldown expires, recover SERVER_FULL immediately without waiting 15s.
  failNetwork = false
  assert.equal(await probeRelayCapacity(url, { fetchFn, cooldownMs: 15_000, now: () => 3_500 }), 'SERVER_FULL')
  assert.equal(calls, 2)
  // Clearing the URL cache (as hello.ack does on reconnect) allows immediate re-probe.
  clearRelayCapacityProbeCache(url)
  assert.equal(await probeRelayCapacity(url, { fetchFn, cooldownMs: 15_000, now: () => 3_600 }), 'SERVER_FULL')
  assert.equal(calls, 3)

  // Host RPC concurrency errors carry source='rpc' and must not be classified as relay server capacity errors.
  assert.equal(
    relayCapacityCode(Object.assign(new Error('Too many calls at once.'), { code: 'RATE_LIMITED', source: 'rpc' })),
    undefined,
  )
})
