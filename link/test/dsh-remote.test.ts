import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { describe, it } from 'node:test'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import {
  DSH_WS_PATH,
  DeviceRegistry,
  DshApiClient,
  DshApiError,
  DshCredentialManager,
  DshHostLink,
  DshRemoteTransport,
  RpcClient,
  SecureTransport,
  clearDshClientRouteCache,
  createDshFrame,
  decodeDshFrame,
  dshDeviceIdFor,
  encodeDshFrame,
  generateKeyPair,
  isDshDeviceId,
  normalizeDshServerUrl,
  pairingUri,
  parseDshGatewayRoute,
  parsePairingUri,
  withBinary,
  type DshCredentials,
} from '../src/index.ts'

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

interface MockDshOptions {
  useDataSocket?: boolean
  delayHostDataReadyMs?: number
  requireRefreshedToken?: string
}

async function startMockDshServer(options: MockDshOptions = {}) {
  const useDataSocket = options.useDataSocket !== false
  const controlWss = new WebSocketServer({ noServer: true })
  const dataWss = new WebSocketServer({ noServer: true })

  let qrStatus: 'pending' | 'complete' | 'expired' = 'pending'
  let qrToken = 'acct-token-1234567890abcdef'
  let validHostToken = options.requireRefreshedToken ? 'host-expired-token-123456' : 'host-access-token-1234567890'
  let validClientToken = options.requireRefreshedToken ? 'client-expired-token-1234' : 'client-access-token-12345678'
  const hostRefreshToken = 'host-refresh-token-123456789'
  const clientRefreshToken = 'client-refresh-token-1234567'
  let refreshedHostCount = 0
  let refreshedClientCount = 0
  let routeHostCalls = 0
  let routeClientCalls = 0
  let dataRelayFrames = 0
  let controlRelayFrames = 0

  const devices = new Map<string, { deviceId: string; identityKey: string; role: string; accessToken: string }>()
  const onlineHosts = new Map<string, WsSocket>()
  const onlineClients = new Map<string, WsSocket>()
  const tunnels = new Map<string, { hostId: string; clientId: string; hostWs: WsSocket; clientWs: WsSocket; ticket: string; hostDataWs?: WsSocket; clientDataWs?: WsSocket }>()
  let serverUrl = ''

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', serverUrl || 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/oauth/providers') {
      sendJson(res, 200, {
        items: [{ id: 'dsbot', displayName: 'DSBot', startUrl: '/api/v1/auth/oauth/dsbot/start', qrStartUrl: '/api/v1/auth/oauth/qr/start?provider=dsbot' }],
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/oauth/qr/start') {
      sendJson(res, 200, {
        qrId: 'qr_1234567890abcdefghij',
        scanUrl: `${serverUrl}/api/v1/auth/q/qr_1234567890abcdefghij`,
        expiresIn: 600,
        provider: url.searchParams.get('provider') ?? 'dsbot',
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/oauth/qr/qr_1234567890abcdefghij') {
      if (qrStatus === 'complete') sendJson(res, 200, { status: 'complete', token: qrToken })
      else sendJson(res, 200, { status: qrStatus })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/me') {
      if (req.headers.authorization !== `Bearer ${qrToken}`) {
        sendJson(res, 401, { error: { code: 'AUTH_INVALID', message: 'Unauthorized' } })
        return
      }
      sendJson(res, 200, { account: 'alice@dsbot.app', isAdmin: false })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/devices/register') {
      if (req.headers.authorization !== `Bearer ${qrToken}`) {
        sendJson(res, 401, { error: { code: 'AUTH_INVALID', message: 'Unauthorized' } })
        return
      }
      const parsed = JSON.parse(await readBody(req)) as { device: { deviceId: string; identityKey: string; role: string } }
      const accessToken = parsed.device.role === 'host' ? validHostToken : validClientToken
      const refreshToken = parsed.device.role === 'host' ? hostRefreshToken : clientRefreshToken
      devices.set(parsed.device.deviceId, { ...parsed.device, accessToken })
      sendJson(res, 200, {
        accessToken,
        accessTokenExpiresAt: Date.now() + 3_600_000,
        refreshToken,
        refreshTokenExpiresAt: Date.now() + 86_400_000,
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/refresh') {
      const parsed = JSON.parse(await readBody(req)) as { deviceId: string; refreshToken: string }
      if (parsed.refreshToken === hostRefreshToken) {
        refreshedHostCount += 1
        validHostToken = options.requireRefreshedToken ?? `host-refreshed-token-${refreshedHostCount}-abcd`
        const dev = devices.get(parsed.deviceId)
        if (dev) dev.accessToken = validHostToken
        sendJson(res, 200, {
          accessToken: validHostToken,
          accessTokenExpiresAt: Date.now() + 3_600_000,
          refreshToken: `${hostRefreshToken}-r${refreshedHostCount}`,
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        })
        return
      }
      if (parsed.refreshToken === clientRefreshToken) {
        refreshedClientCount += 1
        validClientToken = options.requireRefreshedToken ?? `client-refreshed-token-${refreshedClientCount}-ab`
        const dev = devices.get(parsed.deviceId)
        if (dev) dev.accessToken = validClientToken
        sendJson(res, 200, {
          accessToken: validClientToken,
          accessTokenExpiresAt: Date.now() + 3_600_000,
          refreshToken: `${clientRefreshToken}-r${refreshedClientCount}`,
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        })
        return
      }
      sendJson(res, 401, { error: { code: 'AUTH_INVALID', message: 'Invalid refresh token' } })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/routing/host') {
      routeHostCalls += 1
      assert.equal(req.headers['x-dsh-shared-gateway'], '1')
      sendJson(res, 200, {
        lane: 'standard',
        gatewayId: 'gw-test',
        apiBaseUrl: serverUrl,
        deviceWsUrl: `${serverUrl.replace(/^http/, 'ws')}${DSH_WS_PATH}`,
      })
      return
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/v1/routing/hosts/')) {
      routeClientCalls += 1
      sendJson(res, 200, {
        lane: 'standard',
        gatewayId: 'gw-test',
        apiBaseUrl: serverUrl,
        deviceWsUrl: `${serverUrl.replace(/^http/, 'ws')}${DSH_WS_PATH}`,
      })
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/api/v1/devices/self') {
      sendJson(res, 200, { ok: true })
      return
    }
    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } })
  })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', serverUrl || 'http://127.0.0.1')
    if (url.pathname === DSH_WS_PATH) {
      controlWss.handleUpgrade(req, socket, head, ws => controlWss.emit('connection', ws))
    } else if (url.pathname === '/relay/data') {
      dataWss.handleUpgrade(req, socket, head, ws => dataWss.emit('connection', ws))
    } else {
      socket.destroy()
    }
  })

  controlWss.on('connection', ws => {
    let role: 'host' | 'client' | undefined
    let deviceId: string | undefined
    ws.on('message', raw => {
      const frame = decodeDshFrame(String(raw))
      if (frame.type === 'hello') {
        const p = frame.payload as { role: 'host' | 'client'; deviceId: string; accessToken: string; capabilities: string[] }
        const expected = p.role === 'host'
          ? (options.requireRefreshedToken ?? validHostToken)
          : (options.requireRefreshedToken ?? validClientToken)
        if (p.accessToken !== expected) {
          ws.send(encodeDshFrame(createDshFrame('error', { code: 'AUTH_EXPIRED', message: 'Access token expired' })))
          ws.close(4001, 'auth expired')
          return
        }
        role = p.role
        deviceId = p.deviceId
        if (role === 'host') onlineHosts.set(deviceId, ws)
        else onlineClients.set(deviceId, ws)
        const caps = ['transport.relay', ...(useDataSocket && p.capabilities.includes('transport.relay.attach') ? ['transport.relay.attach'] : [])]
        ws.send(encodeDshFrame(createDshFrame('hello.ack', {
          protocol: 1,
          serverVersion: 'mock-dsh-1.0',
          connectionSessionId: 'sess-1',
          heartbeatIntervalMs: 25_000,
          maxControlFrameBytes: 64 * 1024,
          maxRelayFrameBytes: 1024 * 1024,
          capabilities: caps,
        })))
        return
      }
      if (frame.type === 'ping') {
        // Mirror real ds-harness-remote pingPongPayloadSchema: nonce MUST be a non-empty string.
        const nonce = (frame.payload as { nonce?: unknown }).nonce
        if (typeof nonce !== 'string' || nonce.length === 0) {
          ws.send(encodeDshFrame(createDshFrame('error', { code: 'INVALID_MESSAGE', message: 'ping nonce must be a non-empty string' })))
          ws.close(4001, 'INVALID_MESSAGE')
          return
        }
        ws.send(encodeDshFrame(createDshFrame('pong', { nonce })))
        return
      }
      if (frame.type === 'connect.request' && role === 'client' && deviceId !== undefined) {
        const p = frame.payload as { hostDeviceId: string; preferredTransports: string[] }
        assert.deepEqual(p.preferredTransports, ['relay'])
        const hostWs = onlineHosts.get(p.hostDeviceId)
        if (hostWs === undefined) {
          ws.send(encodeDshFrame(createDshFrame('connect.rejected', { connectionId: 'none', code: 'HOST_OFFLINE', message: 'Host offline' })))
          return
        }
        const clientDev = devices.get(deviceId)
        assert.ok(clientDev, 'client device must be registered')
        const connectionId = crypto.randomUUID()
        const ticket = 'relay-ticket-secret-123456'
        tunnels.set(connectionId, { hostId: p.hostDeviceId, clientId: deviceId, hostWs, clientWs: ws, ticket })
        const assignment = useDataSocket
          ? { relayEndpoint: `${serverUrl.replace(/^http/, 'ws')}/relay/data`, relayTicket: ticket, relayNodeId: 'relay-1', relayEpoch: 7 }
          : {}
        hostWs.send(encodeDshFrame(createDshFrame('connect.incoming', {
          connectionId,
          clientDeviceId: deviceId,
          clientIdentityKey: clientDev.identityKey,
          authorization: 'account',
          preferredTransports: ['relay'],
          ...assignment,
        })))
        return
      }
      if (frame.type === 'connect.accepted' && role === 'host') {
        const p = frame.payload as { connectionId: string }
        const t = tunnels.get(p.connectionId)
        if (!t) return
        const assignment = useDataSocket
          ? { relayEndpoint: `${serverUrl.replace(/^http/, 'ws')}/relay/data`, relayTicket: t.ticket, relayNodeId: 'relay-1', relayEpoch: 7 }
          : {}
        t.clientWs.send(encodeDshFrame(createDshFrame('connect.accepted', { connectionId: p.connectionId, ...assignment })))
        return
      }
      if (frame.type === 'connect.rejected') {
        const p = frame.payload as { connectionId: string; code?: string; message?: string }
        const t = tunnels.get(p.connectionId)
        if (!t) return
        const peer = role === 'host' ? t.clientWs : t.hostWs
        peer.send(encodeDshFrame(createDshFrame('connect.rejected', p)))
        tunnels.delete(p.connectionId)
        return
      }
      if (frame.type === 'transport.selected' || frame.type === 'secure.handshake' || frame.type === 'relay') {
        const p = frame.payload as { connectionId: string }
        const t = tunnels.get(p.connectionId)
        if (!t) return
        if (frame.type === 'relay') controlRelayFrames += 1
        const peer = role === 'host' ? t.clientWs : t.hostWs
        peer.send(encodeDshFrame(frame))
      }
    })
    ws.on('close', () => {
      if (role === 'host' && deviceId && onlineHosts.get(deviceId) === ws) onlineHosts.delete(deviceId)
      if (role === 'client' && deviceId && onlineClients.get(deviceId) === ws) onlineClients.delete(deviceId)
    })
  })

  dataWss.on('connection', ws => {
    let attachedConnId: string | undefined
    let attachedDeviceId: string | undefined
    ws.on('message', raw => {
      const frame = decodeDshFrame(String(raw), {}, 'relay-data')
      if (frame.type === 'relay.attach') {
        const p = frame.payload as { connectionId: string; deviceId: string; peerDeviceId: string; ticket: string }
        const t = tunnels.get(p.connectionId)
        if (!t || p.ticket !== t.ticket) {
          ws.send(encodeDshFrame(createDshFrame('error', { code: 'AUTH_INVALID', message: 'Invalid ticket' })))
          ws.close(4001)
          return
        }
        attachedConnId = p.connectionId
        attachedDeviceId = p.deviceId
        const isHost = p.deviceId === t.hostId
        if (isHost) t.hostDataWs = ws
        else t.clientDataWs = ws
        const sendReady = () => {
          if (ws.readyState === 1) {
            ws.send(encodeDshFrame(createDshFrame('relay.ready', { connectionId: p.connectionId, epoch: 7 })))
          }
        }
        if (isHost && (options.delayHostDataReadyMs ?? 0) > 0) {
          setTimeout(sendReady, options.delayHostDataReadyMs)
        } else {
          sendReady()
        }
        return
      }
      if (frame.type === 'ping') {
        // Mirror production Relay Data WS nodes: reject unsolicited client-initiated ping on Data WS.
        ws.send(encodeDshFrame(createDshFrame('error', { code: 'INVALID_MESSAGE', message: 'Unexpected client ping on relay data socket' })))
        ws.close(4001, 'INVALID_MESSAGE')
        return
      }
      if (frame.type === 'relay' && attachedConnId !== undefined) {
        const t = tunnels.get(attachedConnId)
        if (!t) return
        dataRelayFrames += 1
        const peerWs = attachedDeviceId === t.hostId ? t.clientDataWs : t.hostDataWs
        if (peerWs?.readyState === 1) peerWs.send(encodeDshFrame(frame))
      }
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  serverUrl = `http://127.0.0.1:${addr.port}`

  return {
    serverUrl,
    devices,
    tunnels,
    setQrStatus: (next: 'pending' | 'complete' | 'expired') => { qrStatus = next },
    stats: () => ({ routeHostCalls, routeClientCalls, dataRelayFrames, controlRelayFrames, refreshedHostCount, refreshedClientCount }),
    detachAllDataSockets: () => {
      for (const t of tunnels.values()) {
        for (const ds of [t.hostDataWs, t.clientDataWs]) {
          if (ds?.readyState === 1) {
            ds.send(encodeDshFrame(createDshFrame('relay.detach', { connectionId: 'x', reason: 'migrated' })))
          }
        }
      }
    },
    triggerRerouteHost: (hostId: string) => {
      onlineHosts.get(hostId)?.close(1013, 'rediscover gateway')
    },
    revokeHost: (hostId: string) => {
      onlineHosts.get(hostId)?.close(4004, 'device revoked')
    },
    close: async () => {
      for (const ws of [...controlWss.clients, ...dataWss.clients]) ws.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

describe('DSH Remote keys, pairing URI, and API client', () => {
  it('derives deterministic RFC 9562 UUIDv8 device IDs from X25519 keys', () => {
    const a = generateKeyPair()
    const b = generateKeyPair()
    const idA1 = dshDeviceIdFor(a.publicKey)
    const idA2 = dshDeviceIdFor(a.publicKey)
    const idB = dshDeviceIdFor(b.publicKey)
    assert.equal(idA1, idA2)
    assert.notEqual(idA1, idB)
    assert.equal(isDshDeviceId(idA1), true)
    assert.match(idA1, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(isDshDeviceId('d-legacy-id'), false)
  })

  it('round-trips dsh-remote pairing URIs and rejects invalid servers or mismatched keys', () => {
    const hostKeys = generateKeyPair()
    const hostId = dshDeviceIdFor(hostKeys.publicKey)
    const uri = pairingUri({
      protocol: 'dsh-remote',
      server: 'https://dsh.r2049.cn',
      hostDeviceId: hostId,
      hostKey: hostKeys.publicKey,
      code: 'one-time-code-123',
      name: 'Studio Mac',
    })
    assert.match(uri, /proto=dsh/)
    const parsed = parsePairingUri(uri)
    assert.deepEqual(parsed, {
      protocol: 'dsh-remote',
      server: 'https://dsh.r2049.cn',
      hostDeviceId: hostId,
      hostKey: hostKeys.publicKey,
      code: 'one-time-code-123',
      name: 'Studio Mac',
    })

    // Non-loopback HTTP is rejected.
    assert.throws(() => parsePairingUri(uri.replace('https%3A%2F%2Fdsh.r2049.cn', 'http%3A%2F%2Fdsh.r2049.cn')))
    // Mismatched host key is rejected.
    const other = generateKeyPair()
    assert.throws(() => parsePairingUri(pairingUri({
      protocol: 'dsh-remote',
      server: 'https://dsh.r2049.cn',
      hostDeviceId: hostId,
      hostKey: other.publicKey,
      code: 'abc',
      name: 'Fake',
    })))
    // Gateway route validation rejects mismatched deviceWsUrl.
    assert.equal(parseDshGatewayRoute('https://dsh.r2049.cn', {
      lane: 'standard',
      gatewayId: 'gw-1',
      apiBaseUrl: 'https://gw1.r2049.cn',
      deviceWsUrl: 'wss://evil.example/ws/v1/connect',
    }), undefined)
    assert.equal(normalizeDshServerUrl('https://dsh.r2049.cn/'), 'https://dsh.r2049.cn')
  })

  it('completes OAuth QR login, device registration, and single-flight token refresh', async (t) => {
    const mock = await startMockDshServer()
    t.after(() => mock.close())
    const api = new DshApiClient(mock.serverUrl)
    const session = await api.startOAuthQrLogin('dsbot')
    assert.equal(session.provider, 'dsbot')
    assert.equal((await api.pollOAuthQrLogin(session.qrId)).status, 'pending')

    mock.setQrStatus('complete')
    const done = await api.pollOAuthQrLogin(session.qrId)
    assert.equal(done.status, 'complete')
    if (done.status !== 'complete') throw new Error('unreachable')
    const me = await api.accountMe(done.token)
    assert.equal(me.account, 'alice@dsbot.app')

    const keys = generateKeyPair()
    const deviceId = dshDeviceIdFor(keys.publicKey)
    const tokens = await api.registerDevice({
      deviceId,
      name: 'Test Host',
      role: 'host',
      platform: 'darwin',
      identityKey: keys.publicKey,
      clientVersion: '0.5.0',
    }, done.token)
    assert.ok(tokens.accessToken.length >= 16)

    // Single-flight refresh persists rotated token once even under concurrent callers.
    let saved: DshCredentials | null = {
      serverUrl: mock.serverUrl,
      deviceId,
      identityKey: keys.publicKey,
      account: me.account,
      ...tokens,
      accessTokenExpiresAt: Date.now() - 1_000,
    }
    const mgr = new DshCredentialManager({
      api,
      load: () => saved,
      save: next => { saved = next },
    })
    const [r1, r2] = await Promise.all([mgr.getValidCredentials(), mgr.getValidCredentials()])
    assert.equal(r1?.accessToken, r2?.accessToken)
    assert.equal(mock.stats().refreshedHostCount, 1)
    assert.match(saved!.refreshToken, /-r1$/)
  })
})

describe('DshHostLink <-> DshRemoteTransport end-to-end', () => {
  it('tunnels Noise IK + RPC + binary sidecar + events over dedicated Relay Data WS (including delayed host attach)', async (t) => {
    clearDshClientRouteCache()
    const mock = await startMockDshServer({ useDataSocket: true, delayHostDataReadyMs: 80 })
    t.after(() => mock.close())

    const hostKeys = generateKeyPair()
    const hostId = dshDeviceIdFor(hostKeys.publicKey)
    const clientKeys = generateKeyPair()
    const clientId = dshDeviceIdFor(clientKeys.publicKey)

    mock.setQrStatus('complete')
    const api = new DshApiClient(mock.serverUrl)
    const qr = await api.startOAuthQrLogin('dsbot')
    const polled = await api.pollOAuthQrLogin(qr.qrId)
    assert.equal(polled.status, 'complete')
    if (polled.status !== 'complete') throw new Error('unreachable')
    const hostTokens = await api.registerDevice({ deviceId: hostId, name: 'Mac', role: 'host', platform: 'darwin', identityKey: hostKeys.publicKey, clientVersion: '0.5.0' }, polled.token)
    const clientTokens = await api.registerDevice({ deviceId: clientId, name: 'Phone', role: 'client', platform: 'ios', identityKey: clientKeys.publicKey, clientVersion: '0.5.0' }, polled.token)

    const registry = new DeviceRegistry()
    const host = new DshHostLink({
      serverUrl: mock.serverUrl,
      identity: { deviceId: hostId, ...hostKeys },
      name: 'Mac',
      getCredentials: () => ({ deviceId: hostId, accessToken: hostTokens.accessToken }),
      admits: (id, key) => registry.admits(id, key),
      authorize: (id, key, hello) => registry.authorize(id, key, hello),
      handle: async (method, params, req) => {
        if (method === 'bot') {
          const p = params as { endpoint: string; payload?: { text?: string } }
          if (p.endpoint === 'echo') return { ok: true, value: { got: p.payload?.text, deviceId: req.deviceId } }
          if (p.endpoint === 'bin') return withBinary({ ok: true, value: { len: req.binary?.byteLength ?? 0 } }, new Uint8Array([9, 8, 7, 6]))
        }
        throw new Error(`Unknown ${method}`)
      },
    })
    t.after(() => host.stop())
    host.start()
    await host.waitOnline(5_000)

    // Unpaired client is rejected when pairing is closed.
    const rejectTransport = new DshRemoteTransport(mock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId,
      getAccessToken: () => clientTokens.accessToken,
    })
    await assert.rejects(() => rejectTransport.connect(), (err: any) => err?.code === 'NOT_PAIRED')
    await rejectTransport.close()

    // Pair with one-time pairing code, then run RPC, binary sidecar, and live events.
    const { code } = registry.openPairing()
    const transport = new DshRemoteTransport(mock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId,
      getAccessToken: () => clientTokens.accessToken,
    })
    const secure = new SecureTransport(
      transport,
      { deviceId: clientId, ...clientKeys },
      { deviceId: hostId, identityKey: hostKeys.publicKey },
      { hello: { name: 'iPhone', pairingCode: code } },
    )
    const rpc = new RpcClient(secure)
    t.after(() => rpc.close())
    await rpc.connect()

    const events: Array<{ event: string; data: unknown }> = []
    rpc.onEvent((payload) => { events.push({ event: payload.event, data: payload.data }) })

    const res = await rpc.rpc<{ ok: true; value: { got: string; deviceId: string } }>('bot', { endpoint: 'echo', payload: { text: 'hello-dsh' } })
    assert.equal(res.value.got, 'hello-dsh')
    assert.equal(res.value.deviceId, clientId)
    assert.equal(rpc.supportsBinary(), true)

    const binRes = await rpc.rpcBinary<{ ok: true; value: { len: number } }>('bot', { endpoint: 'bin' }, new Uint8Array([1, 2, 3]))
    assert.equal(binRes.result.value.len, 3)
    assert.deepEqual([...(binRes.binary ?? [])], [9, 8, 7, 6])

    host.emit('live', { rev: 42 })
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.deepEqual(events, [{ event: 'live', data: { rev: 42 } }])

    // Confirm ciphertext rode the dedicated Relay Data WS, not the Control WS!
    assert.ok(mock.stats().dataRelayFrames >= 5, `expected data WS frames, got ${mock.stats().dataRelayFrames}`)
    assert.equal(mock.stats().controlRelayFrames, 0)
    assert.deepEqual(host.connectedDevices(), [clientId])

    // Confirm probe() sends string-nonce ping on Control WS only (never unsolicited ping on Data WS).
    transport.probe(2_000)
    await new Promise(resolve => setTimeout(resolve, 60))
    const postProbe = await rpc.rpc<{ ok: true; value: { got: string } }>('bot', { endpoint: 'echo', payload: { text: 'after-probe' } })
    assert.equal(postProbe.value.got, 'after-probe')

    // Data detach drops tunnel cleanly.
    let closed = false
    rpc.onClose(() => { closed = true })
    mock.detachAllDataSockets()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(closed, true)
  })

  it('falls back seamlessly to Control WS when server omits relayEndpoint', async (t) => {
    clearDshClientRouteCache()
    const mock = await startMockDshServer({ useDataSocket: false })
    t.after(() => mock.close())

    const hostKeys = generateKeyPair()
    const hostId = dshDeviceIdFor(hostKeys.publicKey)
    const clientKeys = generateKeyPair()
    const clientId = dshDeviceIdFor(clientKeys.publicKey)

    mock.setQrStatus('complete')
    const api = new DshApiClient(mock.serverUrl)
    const qr = await api.startOAuthQrLogin('dsbot')
    const polled = await api.pollOAuthQrLogin(qr.qrId)
    if (polled.status !== 'complete') throw new Error('unreachable')
    const hostTokens = await api.registerDevice({ deviceId: hostId, name: 'Mac', role: 'host', platform: 'darwin', identityKey: hostKeys.publicKey, clientVersion: '0.5.0' }, polled.token)
    const clientTokens = await api.registerDevice({ deviceId: clientId, name: 'Phone', role: 'client', platform: 'android', identityKey: clientKeys.publicKey, clientVersion: '0.5.0' }, polled.token)

    const registry = new DeviceRegistry([{ deviceId: clientId, identityKey: clientKeys.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' }])
    const host = new DshHostLink({
      serverUrl: mock.serverUrl,
      identity: { deviceId: hostId, ...hostKeys },
      getCredentials: () => ({ deviceId: hostId, accessToken: hostTokens.accessToken }),
      admits: (id, key) => registry.admits(id, key),
      authorize: (id, key, hello) => registry.authorize(id, key, hello),
      handle: async () => ({ ok: true, value: 'via-control' }),
    })
    t.after(() => host.stop())
    host.start()
    await host.waitOnline(5_000)

    const transport = new DshRemoteTransport(mock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId,
      getAccessToken: () => clientTokens.accessToken,
    })
    const secure = new SecureTransport(transport, { deviceId: clientId, ...clientKeys }, { deviceId: hostId, identityKey: hostKeys.publicKey })
    const rpc = new RpcClient(secure)
    t.after(() => rpc.close())
    await rpc.connect()

    const reply = await rpc.rpc<{ ok: true; value: string }>('bot', { endpoint: 'ping' })
    assert.equal(reply.value, 'via-control')
    assert.ok(mock.stats().controlRelayFrames >= 2)
    assert.equal(mock.stats().dataRelayFrames, 0)
  })

  it('auto-refreshes expired tokens once on both host and client, handles reroute 1013 and revoke 4004', async (t) => {
    clearDshClientRouteCache()
    const freshToken = 'fresh-valid-token-1234567890'
    const mock = await startMockDshServer({ useDataSocket: false, requireRefreshedToken: freshToken })
    t.after(() => mock.close())

    const hostKeys = generateKeyPair()
    const hostId = dshDeviceIdFor(hostKeys.publicKey)
    const clientKeys = generateKeyPair()
    const clientId = dshDeviceIdFor(clientKeys.publicKey)
    mock.devices.set(hostId, { deviceId: hostId, identityKey: hostKeys.publicKey, role: 'host', accessToken: freshToken })
    mock.devices.set(clientId, { deviceId: clientId, identityKey: clientKeys.publicKey, role: 'client', accessToken: freshToken })

    let hostRefreshCalls = 0
    let clientRefreshCalls = 0
    const registry = new DeviceRegistry([{ deviceId: clientId, identityKey: clientKeys.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' }])
    const hostAuthErrors: string[] = []
    const host = new DshHostLink({
      serverUrl: mock.serverUrl,
      identity: { deviceId: hostId, ...hostKeys },
      retryMs: [50, 500],
      getCredentials: ({ forceRefresh } = {}) => {
        if (forceRefresh) {
          hostRefreshCalls += 1
          return { deviceId: hostId, accessToken: freshToken }
        }
        return { deviceId: hostId, accessToken: 'stale-expired-token-123456' }
      },
      onAuthError: code => hostAuthErrors.push(code),
      admits: (id, key) => registry.admits(id, key),
      authorize: (id, key, hello) => registry.authorize(id, key, hello),
      handle: async () => ({ ok: true, value: 'refreshed-ok' }),
    })
    t.after(() => host.stop())
    host.start()
    await host.waitOnline(5_000)
    assert.equal(hostRefreshCalls, 1)

    const transport = new DshRemoteTransport(mock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId,
      getAccessToken: ({ forceRefresh } = {}) => {
        if (forceRefresh) {
          clientRefreshCalls += 1
          return freshToken
        }
        return 'stale-client-token-123456'
      },
    })
    const secure = new SecureTransport(transport, { deviceId: clientId, ...clientKeys }, { deviceId: hostId, identityKey: hostKeys.publicKey })
    const rpc = new RpcClient(secure)
    t.after(() => rpc.close())
    await rpc.connect()
    assert.equal(clientRefreshCalls, 1)
    assert.equal((await rpc.rpc<{ ok: true; value: string }>('bot', {})).value, 'refreshed-ok')

    // Reroute (1013) invalidates host gateway cache and reconnects.
    const routesBefore = mock.stats().routeHostCalls
    mock.triggerRerouteHost(hostId)
    await new Promise(resolve => setTimeout(resolve, 200))
    await host.waitOnline(5_000)
    assert.ok(mock.stats().routeHostCalls > routesBefore)

    // Revoke (4004) surfaces DEVICE_REVOKED auth error.
    mock.revokeHost(hostId)
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.authError, 'DEVICE_REVOKED')
    assert.ok(hostAuthErrors.includes('DEVICE_REVOKED'))
  })

  it('DshApiClient fails fast on an already-aborted AbortSignal and DshCredentialManager does not let one caller abort shared refresh', async () => {
    let fetchCalls = 0
    const api = new DshApiClient('https://dsh.r2049.cn', {
      fetch: (async () => {
        fetchCalls += 1
        throw new Error('should not be called when already aborted')
      }) as unknown as typeof fetch,
    })
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      () => api.probeProviders(aborted.signal),
      (err: unknown) => err instanceof DshApiError && err.code === 'LINK_ABORTED',
    )
    assert.equal(fetchCalls, 0)

    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
    let refreshFetches = 0
    const slowApi = new DshApiClient('https://dsh.r2049.cn', {
      fetch: (async () => {
        refreshFetches += 1
        await refreshGate
        return new Response(JSON.stringify({
          accessToken: 'shared-fresh-access-123456',
          accessTokenExpiresAt: Date.now() + 3_600_000,
          refreshToken: 'shared-fresh-refresh-123456',
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof fetch,
    })
    let stored = {
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: dshDeviceIdFor(generateKeyPair().publicKey),
      identityKey: 'k',
      account: 'alice@dsbot.app',
      accessToken: 'stale-access-token-123456',
      accessTokenExpiresAt: Date.now() - 1_000,
      refreshToken: 'stale-refresh-token-123456',
      refreshTokenExpiresAt: Date.now() + 86_400_000,
    }
    const manager = new DshCredentialManager({
      api: slowApi,
      load: () => stored,
      save: (next) => { stored = next },
    })
    const callerA = new AbortController()
    const pA = manager.getValidCredentials({ signal: callerA.signal })
    const pB = manager.getValidCredentials()
    callerA.abort()
    await assert.rejects(() => pA, (err: unknown) => err instanceof DshApiError && err.code === 'LINK_ABORTED')
    releaseRefresh()
    const resultB = await pB
    assert.equal(resultB?.accessToken, 'shared-fresh-access-123456')
    assert.equal(refreshFetches, 1)
  })

  it('buffers Data WS relay frames arriving before Control WS secure.handshake step 2 and keeps Noise nonces aligned', async (t) => {
    clearDshClientRouteCache()
    const validTok = ['race', 'valid', 'tok', '00001'].join('-')
    const mock = await startMockDshServer({ useDataSocket: true, requireRefreshedToken: validTok })
    t.after(() => mock.close())

    const hostKeys = generateKeyPair()
    const hostId = dshDeviceIdFor(hostKeys.publicKey)
    const clientKeys = generateKeyPair()
    const clientId = dshDeviceIdFor(clientKeys.publicKey)
    mock.devices.set(hostId, { deviceId: hostId, identityKey: hostKeys.publicKey, role: 'host', accessToken: validTok })
    mock.devices.set(clientId, { deviceId: clientId, identityKey: clientKeys.publicKey, role: 'client', accessToken: validTok })

    const registry = new DeviceRegistry([{ deviceId: clientId, identityKey: clientKeys.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' }])
    let hostRef!: DshHostLink
    const host = new DshHostLink({
      serverUrl: mock.serverUrl,
      identity: { deviceId: hostId, ...hostKeys },
      getCredentials: () => ({ deviceId: hostId, accessToken: validTok }),
      admits: (id, key) => registry.admits(id, key),
      authorize: (id, key, hello) => registry.authorize(id, key, hello),
      handle: async () => ({ ok: true, value: 'after-race-ok' }),
      onReadyCount: (count) => {
        // Immediately push an encrypted event onto Data WS on join (nonce 0),
        // racing with Control WS secure.handshake step 2.
        if (count === 1) hostRef.emit('live', { rev: 100 })
      },
    })
    hostRef = host
    t.after(() => host.stop())
    host.start()
    await host.waitOnline(5_000)

    // Delay Control WS secure.handshake step 2 on the client socket by 40ms so
    // Data WS relay frame (counter 0 / Noise nonce 0) arrives BEFORE step 2!
    let controlWrapped = false
    const transport = new DshRemoteTransport(mock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId,
      getAccessToken: () => validTok,
      createSocket: (url) => {
        const ws = new WebSocket(url)
        if (!controlWrapped) {
          controlWrapped = true
          const origSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ws), 'onmessage')?.set
          let userHandler: ((ev: MessageEvent) => void) | null = null
          Object.defineProperty(ws, 'onmessage', {
            configurable: true,
            get: () => userHandler,
            set: (fn: ((ev: MessageEvent) => void) | null) => {
              userHandler = fn
              origSetter?.call(ws, fn === null ? null : (ev: MessageEvent) => {
                if (typeof ev.data === 'string' && ev.data.includes('"secure.handshake"')) {
                  setTimeout(() => userHandler?.(ev), 40)
                  return
                }
                userHandler?.(ev)
              })
            },
          })
        }
        return ws
      },
    })
    const secure = new SecureTransport(
      transport,
      { deviceId: clientId, ...clientKeys },
      { deviceId: hostId, identityKey: hostKeys.publicKey },
    )
    const rpc = new RpcClient(secure)
    t.after(() => rpc.close())
    const events: unknown[] = []
    rpc.onEvent(ev => events.push(ev))
    await rpc.connect()
    await new Promise(resolve => setTimeout(resolve, 40))

    // Nonce 0 event buffered and decrypted cleanly, and subsequent RPC (nonce 1) succeeds!
    assert.deepEqual(events, [{ event: 'live', data: { rev: 100 } }])
    const reply = await rpc.rpc<{ ok: true; value: string }>('bot', { endpoint: 'ping' })
    assert.equal(reply.value, 'after-race-ok')
  })

  it('remaps exhausted AUTH_EXPIRED retries to ACCOUNT_AUTH_EXPIRED, rejects CAS-superseded refreshes, preserves tokens on WAF HTML 403, and deduplicates DeviceRegistry upgrades', async (t) => {
    clearDshClientRouteCache()
    const freshRequired = ['never', 'matched', 'tok', '00001'].join('-')
    const mock = await startMockDshServer({ useDataSocket: false, requireRefreshedToken: freshRequired })
    t.after(() => mock.close())

    const hostKeys = generateKeyPair()
    const hostId = dshDeviceIdFor(hostKeys.publicKey)
    const clientKeys = generateKeyPair()
    const clientId = dshDeviceIdFor(clientKeys.publicKey)
    mock.devices.set(hostId, { deviceId: hostId, identityKey: hostKeys.publicKey, role: 'host', accessToken: freshRequired })

    // 1. Exhausted AUTH_EXPIRED retry emits ACCOUNT_AUTH_EXPIRED (never internal AUTH_EXPIRED).
    const transport = new DshRemoteTransport(mock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId,
      getAccessToken: () => ['always', 'expired', 'tok', '00001'].join('-'),
    })
    await assert.rejects(
      () => transport.connect(),
      (err: unknown) => (err as { code?: string })?.code === 'ACCOUNT_AUTH_EXPIRED',
    )
    await transport.close()

    // 2. CAS save returning false rejects with ACCOUNT_AUTH_INVALID instead of resurrecting signed-out session.
    const casApi = new DshApiClient('https://dsh.r2049.cn', {
      fetch: (async () => new Response(JSON.stringify({
        accessToken: ['cas', 'new', 'access', '000001'].join('-'),
        accessTokenExpiresAt: Date.now() + 3_600_000,
        refreshToken: ['cas', 'new', 'refresh', '00001'].join('-'),
        refreshTokenExpiresAt: Date.now() + 86_400_000,
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
    })
    const staleCreds: DshCredentials = {
      serverUrl: 'https://dsh.r2049.cn',
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      account: 'alice@dsbot.app',
      accessToken: ['cas', 'old', 'access', '000001'].join('-'),
      accessTokenExpiresAt: Date.now() - 1_000,
      refreshToken: ['cas', 'old', 'refresh', '00001'].join('-'),
      refreshTokenExpiresAt: Date.now() + 86_400_000,
    }
    const casManager = new DshCredentialManager({
      api: casApi,
      load: () => staleCreds,
      save: () => false,
    })
    await assert.rejects(
      () => casManager.getValidCredentials(),
      (err: unknown) => err instanceof DshApiError && err.code === 'ACCOUNT_AUTH_INVALID',
    )

    // 3. Non-JSON WAF HTML 403 must NOT clear stored credentials.
    let clearedOnWaf = false
    const wafApi = new DshApiClient('https://dsh.r2049.cn', {
      fetch: (async () => new Response('<html>403 Forbidden by WAF</html>', { status: 403, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch,
    })
    const wafManager = new DshCredentialManager({
      api: wafApi,
      load: () => staleCreds,
      save: () => true,
      clear: () => { clearedOnWaf = true },
    })
    await assert.rejects(
      () => wafManager.getValidCredentials(),
      (err: unknown) => err instanceof DshApiError && err.code === 'INVALID_MESSAGE',
    )
    assert.equal(clearedOnWaf, false)

    // 4. DeviceRegistry keeps coexisting direct/custom-relay (`d-...`) and DSH Remote (UUIDv8)
    //    pairings intact for the same phone X25519 keypair so switching transport modes never loses pairing.
    const legacyId = 'd-legacy0123456789'
    const coexistRegistry = new DeviceRegistry([{ deviceId: legacyId, identityKey: clientKeys.publicKey, name: 'Phone', pairedAt: 1, kind: 'phone' }])
    const { code } = coexistRegistry.openPairing()
    assert.equal(coexistRegistry.authorize(clientId, clientKeys.publicKey, { name: 'Phone', pairingCode: code }), true)
    assert.deepEqual(coexistRegistry.list().map(d => d.deviceId).sort(), [legacyId, clientId].sort())
    assert.equal(coexistRegistry.admits(legacyId, clientKeys.publicKey), true)
    assert.equal(coexistRegistry.admits(clientId, clientKeys.publicKey), true)

    // 5. Host connect.rejected(DEVICE_REVOKED) stays DEVICE_REVOKED (not remapped to ACCOUNT_AUTH_INVALID),
    //    evicts clientRouteCache on failConnection(), and local ACCOUNT_AUTH_EXPIRED does not retry with forceRefresh.
    clearDshClientRouteCache()
    let authErrEvents = 0
    const rejectMock = await startMockDshServer({ useDataSocket: false, requireRefreshedToken: freshRequired })
    t.after(() => rejectMock.close())
    let localExpiredCalls = 0
    const localExpiredTransport = new DshRemoteTransport(rejectMock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId,
      getAccessToken: () => {
        localExpiredCalls += 1
        throw new DshApiError('ACCOUNT_AUTH_EXPIRED', 'Your DS Bot session expired. Sign in again.')
      },
      onAuthError: () => { authErrEvents += 1 },
    })
    await assert.rejects(
      () => localExpiredTransport.connect(),
      (err: unknown) => (err as { code?: string })?.code === 'ACCOUNT_AUTH_EXPIRED',
    )
    assert.equal(localExpiredCalls, 1, 'local ACCOUNT_AUTH_EXPIRED must not trigger a second forceRefresh attempt')
    assert.equal(authErrEvents, 0)
    await localExpiredTransport.close()

    // Connect to an online host that rejects via connect.rejected(NOT_PAIRED) and verify:
    // 1) rawCode is preserved without triggering onAuthError, 2) failConnection() evicts clientRouteCache.
    const hostKeys2 = generateKeyPair()
    const hostId2 = dshDeviceIdFor(hostKeys2.publicKey)
    rejectMock.devices.set(hostId2, { deviceId: hostId2, identityKey: hostKeys2.publicKey, role: 'host', accessToken: freshRequired })
    rejectMock.devices.set(clientId, { deviceId: clientId, identityKey: clientKeys.publicKey, role: 'client', accessToken: freshRequired })
    const revokingHost = new DshHostLink({
      serverUrl: rejectMock.serverUrl,
      identity: { deviceId: hostId2, ...hostKeys2 },
      getCredentials: () => ({ deviceId: hostId2, accessToken: freshRequired }),
      admits: () => false,
      authorize: () => false,
      handle: async () => ({ ok: true, value: null }),
    })
    t.after(() => revokingHost.stop())
    revokingHost.start()
    await revokingHost.waitOnline(5_000)

    const routesBeforeReject = rejectMock.stats().routeClientCalls
    const t1 = new DshRemoteTransport(rejectMock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId2,
      getAccessToken: () => freshRequired,
      onAuthError: () => { authErrEvents += 1 },
    })
    await assert.rejects(() => t1.connect(), (err: unknown) => (err as { code?: string })?.code === 'NOT_PAIRED')
    await t1.close()
    assert.equal(authErrEvents, 0)
    // Next connect must re-query /api/v1/routing/hosts/:id because failConnection() evicted clientRouteCache!
    const t2 = new DshRemoteTransport(rejectMock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId2,
      getAccessToken: () => freshRequired,
    })
    await assert.rejects(() => t2.connect(), (err: unknown) => (err as { code?: string })?.code === 'NOT_PAIRED')
    await t2.close()
    assert.ok(rejectMock.stats().routeClientCalls >= routesBeforeReject + 2, 'failConnection must evict clientRouteCache')

    // Host phone-remove (connect.rejected with code=DEVICE_REVOKED) stays DEVICE_REVOKED, never ACCOUNT_AUTH_INVALID!
    const hostKeys3 = generateKeyPair()
    const hostId3 = dshDeviceIdFor(hostKeys3.publicKey)
    rejectMock.devices.set(hostId3, { deviceId: hostId3, identityKey: hostKeys3.publicKey, role: 'host', accessToken: freshRequired })
    const pairReg3 = new DeviceRegistry([{ deviceId: clientId, identityKey: clientKeys.publicKey, name: 'Phone', pairedAt: 1, kind: 'phone' }])
    const unpairHost = new DshHostLink({
      serverUrl: rejectMock.serverUrl,
      identity: { deviceId: hostId3, ...hostKeys3 },
      getCredentials: () => ({ deviceId: hostId3, accessToken: freshRequired }),
      admits: (id, key) => pairReg3.admits(id, key),
      authorize: (id, key, hello) => pairReg3.authorize(id, key, hello),
      handle: async () => ({ ok: true, value: 'ok' }),
    })
    t.after(() => unpairHost.stop())
    unpairHost.start()
    await unpairHost.waitOnline(5_000)
    const unpairTransport = new DshRemoteTransport(rejectMock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId3,
      getAccessToken: () => freshRequired,
      onAuthError: () => { authErrEvents += 1 },
    })
    const unpairSecure = new SecureTransport(unpairTransport, { deviceId: clientId, ...clientKeys }, { deviceId: hostId3, identityKey: hostKeys3.publicKey })
    const unpairRpc = new RpcClient(unpairSecure)
    t.after(() => unpairRpc.close())
    await unpairRpc.connect()
    const closedPromise = new Promise<void>(resolve => { unpairTransport.onClose(resolve) })
    unpairHost.disconnect(clientId)
    await closedPromise
    assert.equal((unpairTransport.closeReason as { code?: string } | undefined)?.code, 'DEVICE_REVOKED')
    assert.equal(authErrEvents, 0, 'host-side unpair must never trigger server onAuthError')

    // 6. DshCredentialManager does not poison a fresh login when an older in-flight refresh finishes late.
    let releaseOld!: () => void
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve })
    let activeCreds: DshCredentials = { ...staleCreds }
    const freshAfterRelogin: DshCredentials = {
      ...staleCreds,
      accessToken: ['relogin', 'fresh', 'access', '001'].join('-'),
      accessTokenExpiresAt: Date.now() + 3_600_000,
      refreshToken: ['relogin', 'fresh', 'refresh', '01'].join('-'),
      refreshTokenExpiresAt: Date.now() + 86_400_000,
    }
    const reloginManager = new DshCredentialManager({
      api: new DshApiClient('https://dsh.r2049.cn', {
        fetch: (async () => {
          await oldGate
          return new Response(JSON.stringify({
            accessToken: ['old', 'refreshed', 'access', '01'].join('-'),
            accessTokenExpiresAt: Date.now() + 3_600_000,
            refreshToken: ['old', 'refreshed', 'refresh', '1'].join('-'),
            refreshTokenExpiresAt: Date.now() + 86_400_000,
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }) as unknown as typeof fetch,
      }),
      load: () => activeCreds,
      save: (next, previous) => {
        if (activeCreds.refreshToken !== previous.refreshToken) return false
        activeCreds = next
        return true
      },
    })
    const staleRefreshPromise = reloginManager.getValidCredentials()
    await new Promise(resolve => setTimeout(resolve, 15))
    // User completes a fresh login while old refresh is still in flight.
    activeCreds = freshAfterRelogin
    // New caller immediately receives the fresh session without waiting on stale inFlight.
    assert.equal((await reloginManager.getValidCredentials())?.accessToken, freshAfterRelogin.accessToken)
    releaseOld()
    // Even the old caller receives the newer valid session instead of throwing ACCOUNT_AUTH_INVALID!
    assert.equal((await staleRefreshPromise)?.accessToken, freshAfterRelogin.accessToken)

    // 7. Transparent 4001 AUTH_EXPIRED retry inside connect() must NOT emit spurious onClose before ready.
    let retryTokenCalls = 0
    let preReadyCloseCount = 0
    const retryTransport = new DshRemoteTransport(rejectMock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId3,
      getAccessToken: ({ forceRefresh } = {}) => {
        retryTokenCalls += 1
        return forceRefresh ? freshRequired : ['expired', 'before', 'retry', '0001'].join('-')
      },
    })
    retryTransport.onClose(() => { preReadyCloseCount += 1 })
    const retrySecure = new SecureTransport(retryTransport, { deviceId: clientId, ...clientKeys }, { deviceId: hostId3, identityKey: hostKeys3.publicKey })
    const retryRpc = new RpcClient(retrySecure)
    t.after(() => retryRpc.close())
    await retryRpc.connect()
    assert.equal(retryTokenCalls, 2)
    assert.equal(preReadyCloseCount, 0, 'pre-ready 4001 refresh retry must not emit premature onClose')
    assert.deepEqual(await retryRpc.rpc('ping', {}), { ok: true, value: 'ok' })

    // 8. Bare JSON {} HTTP 403 (AUTH_FORBIDDEN without explicit server error.code) preserves local refresh tokens.
    let json403Cleared = 0
    const json403Manager = new DshCredentialManager({
      api: new DshApiClient('https://dsh.r2049.cn', {
        fetch: (async () => new Response(JSON.stringify({ detail: 'Forbidden by proxy' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
      }),
      load: () => staleCreds,
      save: () => true,
      clear: () => { json403Cleared += 1 },
    })
    await assert.rejects(
      () => json403Manager.getValidCredentials(),
      (err: unknown) => err instanceof DshApiError && err.code === 'AUTH_FORBIDDEN',
    )
    assert.equal(json403Cleared, 0, 'bare HTTP 403 without explicit server auth code must not clear local tokens')

    // 9. Bare HTTP 403 (WAF HTML or JSON without serverCode) on routing preserves BOTH client and host sessions.
    clearDshClientRouteCache()
    let client403AuthErrs = 0
    for (const [body, ct, expectedCode] of [
      ['<html><body>403 WAF Blocked</body></html>', 'text/html', 'INVALID_MESSAGE'],
      [JSON.stringify({ message: 'Forbidden by CDN' }), 'application/json', 'AUTH_FORBIDDEN'],
    ] as const) {
      const wafClient = new DshRemoteTransport('https://dsh.r2049.cn', {
        deviceId: clientId,
        identityKey: clientKeys.publicKey,
        targetDeviceId: hostId3,
        getAccessToken: () => freshRequired,
        onAuthError: () => { client403AuthErrs += 1 },
        fetch: (async () => new Response(body, { status: 403, headers: { 'content-type': ct } })) as unknown as typeof fetch,
      })
      await assert.rejects(
        () => wafClient.connect(),
        (err: unknown) => (err as { code?: string })?.code === expectedCode,
      )
      await wafClient.close()
    }
    assert.equal(client403AuthErrs, 0, 'bare HTTP 403 on client routing must never trigger ACCOUNT_AUTH_INVALID / onAuthError')

    let host403AuthErrs = 0
    let host403DiagCount = 0
    const wafHost = new DshHostLink({
      serverUrl: 'https://dsh.r2049.cn',
      identity: { deviceId: hostId3, ...hostKeys3 },
      retryMs: [20, 60],
      fetch: (async () => new Response(JSON.stringify({ message: 'Forbidden by CDN' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
      getCredentials: () => ({ deviceId: hostId3, accessToken: freshRequired }),
      onAuthError: () => { host403AuthErrs += 1 },
      onError: () => { host403DiagCount += 1 },
      admits: () => false,
      authorize: () => false,
      handle: async () => ({ ok: true, value: null }),
    })
    t.after(() => wafHost.stop())
    wafHost.start()
    const host403Deadline = Date.now() + 2_000
    while (host403DiagCount === 0 && Date.now() < host403Deadline) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    await wafHost.stop()
    assert.ok(host403DiagCount >= 1)
    assert.equal(host403AuthErrs, 0, 'bare HTTP 403 on host routing must never trigger ACCOUNT_AUTH_INVALID / onAuthError')

    // 10. proto=dsh + device=browser is rejected by both pairingUri and parsePairingUri.
    assert.throws(() => pairingUri({
      protocol: 'dsh-remote',
      server: 'https://dsh.r2049.cn',
      hostDeviceId: hostId3,
      hostKey: hostKeys3.publicKey,
      code: 'once-code',
      name: 'Mac',
      device: 'browser',
    }))
    const validDshUri = pairingUri({
      protocol: 'dsh-remote',
      server: 'https://dsh.r2049.cn',
      hostDeviceId: hostId3,
      hostKey: hostKeys3.publicKey,
      code: 'once-code',
      name: 'Mac',
    })
    assert.throws(() => parsePairingUri(`${validDshUri}&device=browser`))

    // 11. Malformed hello.ack frame limits (NaN / non-positive) fall back safely to MAX_CONTROL_FRAME_BYTES,
    //     and HTTP 401 with structured terminal serverCode (e.g. TOKEN_REVOKED) fires onAuthError immediately.
    assert.throws(
      () => encodeDshFrame(createDshFrame('ping', { pad: 'x'.repeat(70 * 1024) }), { maxControlFrameBytes: Number.NaN }),
      /exceeds/,
    )
    assert.ok(encodeDshFrame(createDshFrame('ping', {}), { maxControlFrameBytes: -1 }).length > 0)
    let client401TerminalErrs = 0
    let client401TokenCalls = 0
    const terminal401Client = new DshRemoteTransport('https://dsh.r2049.cn', {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId3,
      getAccessToken: () => { client401TokenCalls += 1; return freshRequired },
      onAuthError: () => { client401TerminalErrs += 1 },
      fetch: (async () => new Response(JSON.stringify({ error: { code: 'TOKEN_REVOKED', message: 'Revoked' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
    })
    await assert.rejects(
      () => terminal401Client.connect(),
      (err: unknown) => (err as { code?: string })?.code === 'ACCOUNT_AUTH_INVALID',
    )
    await terminal401Client.close()
    assert.equal(client401TokenCalls, 1, 'HTTP 401 with structured TOKEN_REVOKED must not waste a refresh retry')
    assert.equal(client401TerminalErrs, 1)

    // 12. CAS conflict retry propagates caller AbortSignal without breaking un-aborted concurrent callers.
    let casRetryCount = 0
    let releaseFirstRefresh!: () => void
    const firstRefreshGate = new Promise<void>(resolve => { releaseFirstRefresh = resolve })
    let releaseSecondRefresh!: () => void
    const secondRefreshGate = new Promise<void>(resolve => { releaseSecondRefresh = resolve })
    let storeState: DshCredentials = {
      ...staleCreds,
      refreshToken: ['cas', 'sig', 'r1', '00001'].join('-'),
    }
    const replacementNearExpiry: DshCredentials = {
      ...staleCreds,
      accessToken: ['cas', 'sig', 'a2', '00001'].join('-'),
      accessTokenExpiresAt: Date.now() + 1_000, // inside refresh lead window -> triggers retry
      refreshToken: ['cas', 'sig', 'r2', '00001'].join('-'),
      refreshTokenExpiresAt: Date.now() + 86_400_000,
    }
    const casSigApi = new DshApiClient('https://dsh.r2049.cn', {
      fetch: (async () => {
        casRetryCount += 1
        const idx = casRetryCount
        if (idx === 1) await firstRefreshGate
        else await secondRefreshGate
        return new Response(JSON.stringify({
          accessToken: [`cas-sig-fresh-${idx}`, 'tok', '0001'].join('-'),
          accessTokenExpiresAt: Date.now() + 3_600_000,
          refreshToken: [`cas-sig-fresh-ref-${idx}`, '0001'].join('-'),
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof fetch,
    })
    const casSigManager = new DshCredentialManager({
      api: casSigApi,
      load: () => storeState,
      save: (next, previous) => {
        if (storeState.refreshToken !== previous.refreshToken) return false
        storeState = next
        return true
      },
    })
    const sigA = new AbortController()
    const sigB = new AbortController()
    const callA = casSigManager.getValidCredentials({ signal: sigA.signal })
    const callB = casSigManager.getValidCredentials({ signal: sigB.signal })
    await new Promise(resolve => setTimeout(resolve, 15))
    // Swap stored credentials to another near-expiry session so first save returns false -> CAS retry.
    storeState = replacementNearExpiry
    releaseFirstRefresh()
    // Wait until second refresh starts, then abort ONLY caller A.
    const waitSecond = Date.now() + 2_000
    while (casRetryCount < 2 && Date.now() < waitSecond) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(casRetryCount, 2)
    sigA.abort()
    await assert.rejects(() => callA, (err: unknown) => err instanceof DshApiError && err.code === 'LINK_ABORTED')
    releaseSecondRefresh()
    const resB = await callB
    assert.equal(resB?.accessToken, 'cas-sig-fresh-2-tok-0001')
  })

  it('grants Data WS wake grace after device/host sleep jump on both DshRemoteTransport and DshHostLink', async (t) => {
    clearDshClientRouteCache()
    const validTok = ['wake', 'grace', 'tok', '00001'].join('-')
    const mock = await startMockDshServer({ useDataSocket: true, requireRefreshedToken: validTok })
    t.after(() => mock.close())

    const hostKeys = generateKeyPair()
    const hostId = dshDeviceIdFor(hostKeys.publicKey)
    const clientKeys = generateKeyPair()
    const clientId = dshDeviceIdFor(clientKeys.publicKey)
    mock.devices.set(hostId, { deviceId: hostId, identityKey: hostKeys.publicKey, role: 'host', accessToken: validTok })
    mock.devices.set(clientId, { deviceId: clientId, identityKey: clientKeys.publicKey, role: 'client', accessToken: validTok })

    let fakeNow = Date.now()
    const registry = new DeviceRegistry([{ deviceId: clientId, identityKey: clientKeys.publicKey, name: 'Phone', pairedAt: fakeNow, kind: 'phone' }])
    const host = new DshHostLink({
      serverUrl: mock.serverUrl,
      identity: { deviceId: hostId, ...hostKeys },
      getCredentials: () => ({ deviceId: hostId, accessToken: validTok }),
      admits: (id, key) => registry.admits(id, key),
      authorize: (id, key, hello) => registry.authorize(id, key, hello),
      handle: async (_method, params) => ({ ok: true, echo: params }),
      watchdogIntervalMs: 25,
      now: () => fakeNow,
    })
    t.after(() => host.stop())
    host.start()
    await host.waitOnline(5_000)

    const transport = new DshRemoteTransport(mock.serverUrl, {
      deviceId: clientId,
      identityKey: clientKeys.publicKey,
      targetDeviceId: hostId,
      getAccessToken: () => validTok,
      watchdogIntervalMs: 25,
      watchdogSilenceMs: 30_000,
      probeTimeoutMs: 10_000,
      now: () => fakeNow,
    })
    let closedCount = 0
    transport.onClose(() => { closedCount += 1 })
    const secure = new SecureTransport(
      transport,
      { deviceId: clientId, ...clientKeys },
      { deviceId: hostId, identityKey: hostKeys.publicKey },
    )
    const rpc = new RpcClient(secure)
    t.after(() => rpc.close())
    await rpc.connect()
    assert.deepEqual(await rpc.rpc('bot', { step: 1 }), { ok: true, echo: { step: 1 } })

    // Simulate a 120s host+device sleep jump: both watchdogs enter suspend grace, probe Control WS,
    // and grant Data WS a 35s wake grace window so the next tick does NOT drop the live Data WS.
    fakeNow += 120_000
    await new Promise(resolve => setTimeout(resolve, 90))
    // Advance 5s within the 35s wake grace window; Data WS must remain open and usable!
    fakeNow += 5_000
    await new Promise(resolve => setTimeout(resolve, 90))
    assert.equal(closedCount, 0, 'sleep resume must not drop a live Data WS before wake grace elapses')
    assert.equal(host.connectedDevices().length, 1, 'host must not drop a live Data WS tunnel during wake grace')

    // Sending real traffic over Data WS refreshes lastDataHeard and keeps the session alive cleanly.
    assert.deepEqual(await rpc.rpc('bot', { step: 2 }), { ok: true, echo: { step: 2 } })

    // Now simulate a genuinely dead Data WS after another sleep: wake up, then advance normal
    // 5s ticks past the 35s wake grace without any Data WS traffic and verify the half-open
    // channel still times out cleanly.
    fakeNow += 120_000
    await new Promise(resolve => setTimeout(resolve, 80))
    for (let i = 0; i < 8 && closedCount === 0 && host.connectedDevices().length > 0; i += 1) {
      fakeNow += 5_000
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    assert.ok(closedCount > 0 || host.connectedDevices().length === 0, 'half-open Data WS must still time out once wake grace expires')
  })
})
