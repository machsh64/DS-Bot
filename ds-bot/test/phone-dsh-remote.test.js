import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { apply } from '../index.js'
import {
  DSH_WS_PATH,
  DshApiClient,
  DshRemoteTransport,
  RpcClient,
  SecureTransport,
  clearDshClientRouteCache,
  createDshFrame,
  decodeDshFrame,
  deviceIdFor,
  dshDeviceIdFor,
  encodeDshFrame,
  generateKeyPair,
  openPushEnvelope,
  parsePairingUri,
} from '../link.js'
import { DEFAULT_SERVER, install as installPhone, remoteState } from '../src/host/phone.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

async function until(read, check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  do {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  } while (Date.now() < deadline)
  throw new Error('timed out')
}

async function startMockDshRelay() {
  const controlWss = new WebSocketServer({ noServer: true })
  const dataWss = new WebSocketServer({ noServer: true })
  let qrStatus = 'pending'
  const qrToken = 'acct-token-desktop-e2e-123456'
  const devices = new Map()
  const onlineHosts = new Map()
  const tunnels = new Map()
  let serverUrl = ''
  let revokeSelfCount = 0

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', serverUrl || 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const bodyText = Buffer.concat(chunks).toString('utf8')
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/auth/oauth/providers') {
      json(200, { items: [{ id: 'dsbot', displayName: 'DSBot', startUrl: '/api/v1/auth/oauth/dsbot/start', qrStartUrl: '/api/v1/auth/oauth/qr/start?provider=dsbot' }] })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/oauth/qr/start') {
      json(200, { qrId: 'qr_desktop_e2e_1234567890', scanUrl: `${serverUrl}/api/v1/auth/q/qr_desktop_e2e_1234567890`, expiresIn: 300, provider: 'dsbot' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/oauth/qr/qr_desktop_e2e_1234567890') {
      json(200, qrStatus === 'complete' ? { status: 'complete', token: qrToken } : { status: qrStatus })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/me') {
      json(200, { account: 'feizu@dsbot.app', isAdmin: false })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/devices/register') {
      const parsed = JSON.parse(bodyText)
      const accessToken = `tok-${parsed.device.role}-${parsed.device.deviceId}`
      devices.set(parsed.device.deviceId, { ...parsed.device, accessToken })
      json(200, {
        accessToken,
        accessTokenExpiresAt: Date.now() + 3_600_000,
        refreshToken: `ref-${parsed.device.role}-${parsed.device.deviceId}`,
        refreshTokenExpiresAt: Date.now() + 86_400_000,
      })
      return
    }
    if (req.method === 'GET' && (url.pathname === '/api/v1/routing/host' || url.pathname.startsWith('/api/v1/routing/hosts/'))) {
      json(200, { lane: 'standard', gatewayId: 'gw-1', apiBaseUrl: serverUrl, deviceWsUrl: `${serverUrl.replace(/^http/, 'ws')}${DSH_WS_PATH}` })
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/api/v1/devices/self') {
      revokeSelfCount += 1
      json(200, { ok: true })
      return
    }
    json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } })
  })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', serverUrl || 'http://127.0.0.1')
    if (url.pathname === DSH_WS_PATH) controlWss.handleUpgrade(req, socket, head, ws => controlWss.emit('connection', ws))
    else if (url.pathname === '/relay/data') dataWss.handleUpgrade(req, socket, head, ws => dataWss.emit('connection', ws))
    else socket.destroy()
  })

  controlWss.on('connection', ws => {
    let role
    let deviceId
    ws.on('message', raw => {
      const frame = decodeDshFrame(String(raw))
      if (frame.type === 'hello') {
        const p = frame.payload
        const dev = devices.get(p.deviceId)
        if (!dev || dev.accessToken !== p.accessToken) {
          ws.send(encodeDshFrame(createDshFrame('error', { code: 'AUTH_INVALID', message: 'Invalid token' })))
          ws.close(4001)
          return
        }
        role = p.role
        deviceId = p.deviceId
        if (role === 'host') onlineHosts.set(deviceId, ws)
        ws.send(encodeDshFrame(createDshFrame('hello.ack', {
          protocol: 1,
          serverVersion: 'mock-dsh',
          connectionSessionId: 's1',
          heartbeatIntervalMs: 25_000,
          maxControlFrameBytes: 64 * 1024,
          maxRelayFrameBytes: 1024 * 1024,
          capabilities: ['transport.relay', 'transport.relay.attach'],
        })))
        return
      }
      if (frame.type === 'ping') { ws.send(encodeDshFrame(createDshFrame('pong', frame.payload))); return }
      if (frame.type === 'connect.request' && role === 'client') {
        const hostWs = onlineHosts.get(frame.payload.hostDeviceId)
        if (!hostWs) {
          ws.send(encodeDshFrame(createDshFrame('connect.rejected', { connectionId: 'none', code: 'HOST_OFFLINE', message: 'Host offline' })))
          return
        }
        const connectionId = crypto.randomUUID()
        const ticket = 'ticket-e2e-123456'
        const clientDev = devices.get(deviceId)
        tunnels.set(connectionId, { hostId: frame.payload.hostDeviceId, clientId: deviceId, hostWs, clientWs: ws, ticket })
        hostWs.send(encodeDshFrame(createDshFrame('connect.incoming', {
          connectionId,
          clientDeviceId: deviceId,
          clientIdentityKey: clientDev.identityKey,
          authorization: 'account',
          preferredTransports: ['relay'],
          relayEndpoint: `${serverUrl.replace(/^http/, 'ws')}/relay/data`,
          relayTicket: ticket,
          relayEpoch: 1,
        })))
        return
      }
      if (frame.type === 'connect.accepted' && role === 'host') {
        const t = tunnels.get(frame.payload.connectionId)
        if (!t) return
        t.clientWs.send(encodeDshFrame(createDshFrame('connect.accepted', {
          connectionId: frame.payload.connectionId,
          relayEndpoint: `${serverUrl.replace(/^http/, 'ws')}/relay/data`,
          relayTicket: t.ticket,
          relayEpoch: 1,
        })))
        return
      }
      if (frame.type === 'connect.rejected' || frame.type === 'transport.selected' || frame.type === 'secure.handshake' || frame.type === 'relay') {
        const t = tunnels.get(frame.payload.connectionId)
        if (!t) return
        const peer = role === 'host' ? t.clientWs : t.hostWs
        peer.send(encodeDshFrame(frame))
      }
    })
    ws.on('close', () => {
      if (role === 'host' && deviceId && onlineHosts.get(deviceId) === ws) onlineHosts.delete(deviceId)
      for (const [connectionId, t] of tunnels) {
        if (t.clientWs !== ws && t.hostWs !== ws) continue
        const peer = t.clientWs === ws ? t.hostWs : t.clientWs
        if (peer?.readyState === 1) {
          peer.send(encodeDshFrame(createDshFrame('error', { connectionId, code: 'PEER_DISCONNECTED', message: 'Peer disconnected' })))
        }
        tunnels.delete(connectionId)
      }
    })
  })

  dataWss.on('connection', ws => {
    let connId
    let devId
    ws.on('message', raw => {
      const frame = decodeDshFrame(String(raw), {}, 'relay-data')
      if (frame.type === 'relay.attach') {
        const t = tunnels.get(frame.payload.connectionId)
        if (!t || frame.payload.ticket !== t.ticket) { ws.close(4001); return }
        connId = frame.payload.connectionId
        devId = frame.payload.deviceId
        if (devId === t.hostId) t.hostDataWs = ws
        else t.clientDataWs = ws
        ws.send(encodeDshFrame(createDshFrame('relay.ready', { connectionId: connId, epoch: 1 })))
        return
      }
      if (frame.type === 'relay' && connId) {
        const t = tunnels.get(connId)
        const peer = devId === t?.hostId ? t?.clientDataWs : t?.hostDataWs
        if (peer?.readyState === 1) peer.send(encodeDshFrame(frame))
      }
    })
    ws.on('close', () => {
      if (!connId) return
      const t = tunnels.get(connId)
      if (!t) return
      const peer = devId === t.hostId ? t.clientDataWs : t.hostDataWs
      if (peer?.readyState === 1) peer.send(encodeDshFrame(createDshFrame('relay.detach', { connectionId: connId })))
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  serverUrl = `http://127.0.0.1:${server.address().port}`
  return {
    serverUrl,
    setQrComplete: () => { qrStatus = 'complete' },
    revokeSelfCount: () => revokeSelfCount,
    close: async () => {
      for (const ws of [...controlWss.clients, ...dataWss.clients]) ws.terminate()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('official mode authenticates via DSBot OAuth QR, pairs via DshHostLink + DshRemoteTransport, keeps tokens out of phone.json, and strips dshAuth remotely', async (t) => {
  clearDshClientRouteCache()
  const mock = await startMockDshRelay()
  t.after(() => mock.close())

  assert.equal(DEFAULT_SERVER, 'https://dsh.r2049.cn')

  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-dsh-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const secrets = new Map()
  const rt = {
    home,
    ctx,
    config: { dshRemoteServer: mock.serverUrl },
    version: '0.5.0',
    state: { revision: 1, bots: [{ id: 'm1', name: 'Chief' }] },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secrets.get(name),
    secretEndpoint: async (op, body) => {
      if (op === 'secret-set') secrets.set(body.name, body.value)
      if (op === 'secret-delete') secrets.delete(body.name)
    },
  }
  installPhone(rt, { dshPollIntervalMs: 25, relayRetryMs: [50, 200] })
  rt.phoneServe(async (endpoint) => {
    if (endpoint === 'state') return { ok: true, value: { revision: 1, bots: [{ id: 'm1', name: 'Chief' }], phone: rt.phoneView() } }
    return { ok: true, value: { ok: true } }
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Initial official mode state: server is DSH Remote, webSupported is false, signedIn is false.
  const initial = rt.phoneView()
  assert.equal(initial.mode, 'official')
  assert.equal(initial.server, mock.serverUrl)
  assert.equal(initial.webSupported, false)
  assert.equal(initial.dshAuth.signedIn, false)

  // phone-test probes DSH HTTP(S) server only for explicit official mode, and rejects https:// in custom-relay mode.
  const officialProbe = await rt.phoneEndpoint('phone-test', { mode: 'official', server: mock.serverUrl })
  assert.equal(officialProbe.ok, true)
  const customHttpsProbe = await rt.phoneEndpoint('phone-test', { server: mock.serverUrl })
  assert.equal(customHttpsProbe.ok, false)

  // phone-set accepts DEFAULT_SERVER as an alias for official mode without throwing.
  await rt.phoneEndpoint('phone-set', { server: DEFAULT_SERVER })
  assert.equal(rt.phoneView().mode, 'official')

  // Start DSBot OAuth QR sign-in while Phone access is OFF.
  const pendingView = await rt.phoneEndpoint('phone-auth-start', {})
  assert.equal(pendingView.dshAuth.pending.scanUrl, `${mock.serverUrl}/api/v1/auth/q/qr_desktop_e2e_1234567890`)

  // Complete browser sign-in: host saves tokens in dedicated host-only 0600 dsh-remote-auth.json
  // (NOT in phone.json and NOT in Bot Secrets Vault secrets.json) and respects Phone access OFF.
  mock.setQrComplete()
  const signedInOffView = await until(async () => rt.phoneView(), v => v.dshAuth.signedIn === true)
  assert.equal(signedInOffView.on, false, 'completing OAuth must not silently enable Phone access when turned off')
  assert.equal(signedInOffView.dshAuth.account, 'feizu@dsbot.app')
  assert.equal(signedInOffView.dshAuth.pending, null)
  assert.equal(secrets.size, 0, 'DSH host tokens must stay completely out of Bot Secrets Vault')
  const dshAuthFile = join(home, 'dsh-remote-auth.json')
  assert.equal(existsSync(dshAuthFile), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(dshAuthFile).mode & 0o777, 0o600)
  }
  const phoneJsonText = readFileSync(join(home, 'phone.json'), 'utf8')
  assert.doesNotMatch(phoneJsonText, /tok-host-/)
  assert.doesNotMatch(phoneJsonText, /ref-host-/)

  // Enabling Phone access brings official DSH Remote online.
  await rt.phoneEndpoint('phone-set', { mode: 'official', on: true })
  const onlineView = await until(async () => rt.phoneView(), v => v.status === 'online')
  assert.equal(onlineView.dshAuth.signedIn, true)

  // Generate pairing QR: uses proto=dsh, UUIDv8 hostDeviceId, and omits browserUri.
  const pairedView = await rt.phoneEndpoint('phone-pair', {})
  assert.equal(pairedView.pairing.browserUri, undefined)
  const offer = parsePairingUri(pairedView.pairing.uri)
  assert.equal(offer.protocol, 'dsh-remote')
  assert.equal(offer.server, mock.serverUrl)

  // Mobile client registers on DSH Remote and pairs over Noise IK + dedicated Relay Data WS.
  const clientKeys = generateKeyPair()
  const clientId = dshDeviceIdFor(clientKeys.publicKey)
  const api = new DshApiClient(mock.serverUrl)
  const clientTokens = await api.registerDevice({
    deviceId: clientId,
    name: 'iPhone',
    role: 'client',
    platform: 'ios',
    identityKey: clientKeys.publicKey,
    clientVersion: '0.5.0',
  }, 'acct-token-desktop-e2e-123456')

  const transport = new DshRemoteTransport(offer.server, {
    deviceId: clientId,
    identityKey: clientKeys.publicKey,
    targetDeviceId: offer.hostDeviceId,
    getAccessToken: () => clientTokens.accessToken,
  })
  const secure = new SecureTransport(
    transport,
    { deviceId: clientId, ...clientKeys },
    { deviceId: offer.hostDeviceId, identityKey: offer.hostKey },
    { hello: { name: 'iPhone', pairingCode: offer.code } },
  )
  const rpc = new RpcClient(secure)
  t.after(() => rpc.close())
  await rpc.connect()

  // Remote state strips dshAuth and phone-* auth endpoints are computer-only.
  const remote = await rpc.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(remote.ok, true)
  assert.equal(remote.value.phone.dshAuth, undefined)
  const refused = await rpc.rpc('bot', { endpoint: 'phone-auth-start', payload: {} })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'bot/refused')

  // Direct remoteState helper also strips dshAuth.
  const stripped = remoteState({ phone: rt.phoneView() })
  assert.equal(stripped.phone.dshAuth, undefined)

  // Sign out clears local host-only credential file immediately and revokes on DSH Remote.
  const signedOut = await rt.phoneEndpoint('phone-auth-signout', {})
  assert.equal(signedOut.dshAuth.signedIn, false)
  assert.equal(signedOut.dshAuth.account, null)
  assert.equal(existsSync(dshAuthFile), false)
  assert.equal(secrets.size, 0)
  assert.equal(mock.revokeSelfCount(), 1)
})

test('legacy phone.json with wss://relay.dsbot.app/v1/link migrates cleanly into official mode', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-legacy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  writeFileSync(join(home, 'phone.json'), JSON.stringify({
    server: 'wss://relay.dsbot.app/v1/link',
    on: false,
    devices: [],
  }))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  apply(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const res = await (await ctx.route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'state', payload: {} }),
  }))).json()
  assert.equal(res.value.phone.mode, 'official')
  assert.equal(res.value.phone.server, DEFAULT_SERVER)
  assert.equal(res.value.phone.webSupported, false)
})

test('dual-mode pairings sharing a UnifiedPush endpoint suppress offline pushes while one alias is connected and deduplicate while offline', async (t) => {
  clearDshClientRouteCache()
  const mock = await startMockDshRelay()
  t.after(() => mock.close())

  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-push-dedupe-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const hostKeys = generateKeyPair()
  const phoneKeys = generateKeyPair()
  const legacyPhoneId = deviceIdFor(phoneKeys.publicKey)
  const dshPhoneId = dshDeviceIdFor(phoneKeys.publicKey)
  const sharedEndpoint = 'https://push.example.test/up/shared-phone-token'

  writeFileSync(join(home, 'phone.json'), JSON.stringify({
    mode: 'official',
    on: false,
    identity: { deviceId: deviceIdFor(hostKeys.publicKey), ...hostKeys },
    accessToken: 'legacy-host-token',
    devices: [
      {
        deviceId: legacyPhoneId,
        identityKey: phoneKeys.publicKey,
        name: 'Pixel (Custom)',
        pairedAt: 1,
        kind: 'phone',
        push: { kind: 'unifiedpush', endpoint: sharedEndpoint, updatedAt: 1 },
      },
      {
        deviceId: dshPhoneId,
        identityKey: phoneKeys.publicKey,
        name: 'Pixel (Official)',
        pairedAt: 2,
        kind: 'phone',
        push: { kind: 'unifiedpush', endpoint: sharedEndpoint, updatedAt: 2 },
      },
    ],
  }))

  let feedListener = null
  const pushedBodies = []
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const rt = {
    home,
    ctx,
    config: { dshRemoteServer: mock.serverUrl },
    version: '0.5.0',
    state: { revision: 1, bots: [{ id: 'm1', name: 'Chief' }] },
    load: async () => {},
    readOnly: () => undefined,
    noticeCursor: () => ({ boot: 'boot-push-1', seq: 1 }),
    feedTap: (fn) => {
      feedListener = fn
      return () => { if (feedListener === fn) feedListener = null }
    },
    pushFetch: async (url, init) => {
      pushedBodies.push({ url, body: JSON.parse(String(init?.body ?? '{}')) })
      return new Response('', { status: 201 })
    },
  }
  installPhone(rt, { dshPollIntervalMs: 25, relayRetryMs: [50, 200] })
  rt.phoneServe(async () => ({ ok: true, value: { ok: true } }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Sign in and bring official DSH host online.
  await rt.phoneEndpoint('phone-auth-start', {})
  mock.setQrComplete()
  await until(async () => rt.phoneView(), v => v.dshAuth.signedIn === true)
  await rt.phoneEndpoint('phone-set', { mode: 'official', on: true })
  await until(async () => rt.phoneView(), v => v.status === 'online')

  // Register and connect the phone over official DSH Remote (UUIDv8 alias).
  const api = new DshApiClient(mock.serverUrl)
  const clientTokens = await api.registerDevice({
    deviceId: dshPhoneId,
    name: 'Pixel',
    role: 'client',
    platform: 'android',
    identityKey: phoneKeys.publicKey,
    clientVersion: '0.5.0',
  }, 'acct-token-desktop-e2e-123456')

  const hostDshId = dshDeviceIdFor(hostKeys.publicKey)
  const transport = new DshRemoteTransport(mock.serverUrl, {
    deviceId: dshPhoneId,
    identityKey: phoneKeys.publicKey,
    targetDeviceId: hostDshId,
    getAccessToken: () => clientTokens.accessToken,
  })
  const secure = new SecureTransport(
    transport,
    { deviceId: dshPhoneId, ...phoneKeys },
    { deviceId: hostDshId, identityKey: hostKeys.publicKey },
  )
  const rpc = new RpcClient(secure)
  t.after(() => rpc.close())
  await rpc.connect()
  await until(async () => rt.phoneView().phones.filter(p => p.connected).length, c => c === 1)
  assert.ok(typeof feedListener === 'function', 'feed listener should be tapped when push devices exist')

  // 1. While the phone is connected via official DSH, the inactive legacy alias sharing the
  //    same UnifiedPush endpoint must NOT trigger an offline push notification.
  feedListener('notice', { seq: 2, kind: 'done', botId: 'm1', name: 'Chief', text: 'Online reply', time: Date.now() })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(pushedBodies.length, 0, 'connected phone must not receive offline push via inactive relay alias')

  // 2. Once the phone disconnects, offline push deduplicates by shared endpoint and delivers once.
  await rpc.close()
  await until(async () => rt.phoneView().phones.filter(p => p.connected).length, c => c === 0)
  feedListener('notice', { seq: 3, kind: 'done', botId: 'm1', name: 'Chief', text: 'Offline reply', time: Date.now() })
  await until(async () => pushedBodies.length, n => n >= 1)
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(pushedBodies.length, 1, 'offline dual-mode aliases sharing an endpoint must receive only one push')
  const opened = openPushEnvelope(phoneKeys.privateKey, phoneKeys.publicKey, hostKeys.publicKey, pushedBodies[0].body)
  assert.equal(opened.payload.notice.text, 'Offline reply')
})
