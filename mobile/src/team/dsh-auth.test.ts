import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { dshDeviceIdFor, generateKeyPair, sealPushEnvelope } from '../../../link/src/index.ts'
import {
  findComputerForPushEnvelope,
  isDialableComputerServer,
  openPushForComputer,
} from './background-helpers.ts'
import { createDshAuthClient, isDshComputer } from './dsh-auth-core.ts'

function memoryStore() {
  const data = new Map<string, string>()
  return {
    data,
    getItemAsync: async (key: string) => data.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { data.set(key, value) },
    deleteItemAsync: async (key: string) => { data.delete(key) },
  }
}

test('isDshComputer identifies dsh-remote protocol and https servers without matching ws relays', () => {
  assert.equal(isDshComputer({ protocol: 'dsh-remote', server: 'https://dsh.r2049.cn' }), true)
  assert.equal(isDshComputer({ server: 'https://dsh.r2049.cn' }), true)
  assert.equal(isDshComputer({ server: 'wss://relay.dsbot.app/v1/link' }), false)
  assert.equal(isDshComputer({ server: 'ws://100.64.0.1:8789/v1/link' }), false)
  assert.equal(isDshComputer({ server: 'demo' }), false)
})

test('mobile DSH auth completes QR OAuth sign-in, refreshes rotated tokens, rotates identity on DEVICE_REVOKED, and signs out', async (t) => {
  let qrStatus: 'pending' | 'complete' = 'pending'
  let revokeNextRegister = true
  let refreshCalls = 0
  let revokeSelfCalls = 0
  let serverUrl = ''

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', serverUrl || 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const bodyText = Buffer.concat(chunks).toString('utf8')

    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/oauth/qr/start') {
      json(200, { qrId: 'qr_mobile_test_1234567890', scanUrl: `${serverUrl}/api/v1/auth/q/qr_mobile_test_1234567890`, expiresIn: 300, provider: 'dsbot' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/oauth/qr/qr_mobile_test_1234567890') {
      const dummyCompletion = ['test', 'mobile', 'acct', '0001'].join('-')
      if (qrStatus === 'complete') json(200, { status: 'complete', token: dummyCompletion })
      else json(200, { status: 'pending' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/me') {
      json(200, { account: 'bob@dsbot.app' })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/devices/register') {
      if (revokeNextRegister) {
        revokeNextRegister = false
        json(403, { error: { code: 'DEVICE_REVOKED', message: 'Device was revoked' } })
        return
      }
      const parsed = JSON.parse(bodyText) as { device: { deviceId: string; role: string } }
      assert.equal(parsed.device.role, 'client')
      json(200, {
        accessToken: 'mobile-access-1-1234567890',
        accessTokenExpiresAt: Date.now() - 10_000,
        refreshToken: 'mobile-refresh-1-1234567890',
        refreshTokenExpiresAt: Date.now() + 86_400_000,
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/refresh') {
      refreshCalls += 1
      json(200, {
        accessToken: 'mobile-access-2-1234567890',
        accessTokenExpiresAt: Date.now() + 3_600_000,
        refreshToken: 'mobile-refresh-2-1234567890',
        refreshTokenExpiresAt: Date.now() + 86_400_000,
      })
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/api/v1/devices/self') {
      revokeSelfCalls += 1
      json(200, { ok: true })
      return
    }
    json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  serverUrl = `http://127.0.0.1:${addr.port}`
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))

  const store = memoryStore()
  const auth = createDshAuthClient({ store, pollIntervalMs: 20 })
  const keys = generateKeyPair()
  const baseIdentity = { deviceId: dshDeviceIdFor(keys.publicKey), ...keys }

  let authChanges = 0
  auth.onDshAuthChange(() => { authChanges += 1 })

  const pending = await auth.beginDshSignIn({
    serverUrl,
    identity: baseIdentity,
    deviceName: 'Pixel 9',
    platform: 'android',
    pendingOffer: 'dsbot://pair?v=1&proto=dsh',
  })
  assert.equal(pending.scanUrl, `${serverUrl}/api/v1/auth/q/qr_mobile_test_1234567890`)
  assert.equal(auth.loadPendingDshSignIn()?.qrId, 'qr_mobile_test_1234567890')

  qrStatus = 'complete'
  const deadline = Date.now() + 3_000
  while (authChanges === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(authChanges, 1)
  assert.equal(auth.loadPendingDshSignIn(), null)

  const session = await auth.loadDshSession(serverUrl)
  assert.ok(session)
  assert.equal(session.account, 'bob@dsbot.app')
  // DEVICE_REVOKED triggered an automatic identity rotation so the new deviceId differs from the revoked base key.
  assert.notEqual(session.deviceId, baseIdentity.deviceId)
  const resolved = await auth.resolveDshClientIdentity(serverUrl, baseIdentity)
  assert.equal(resolved.deviceId, session.deviceId)

  // Expired accessToken triggers refresh and persists new token pair.
  const token = await auth.getDshAccessToken(serverUrl)
  assert.equal(token, 'mobile-access-2-1234567890')
  assert.equal(refreshCalls, 1)
  assert.equal((await auth.loadDshSession(serverUrl))?.refreshToken, 'mobile-refresh-2-1234567890')

  // Sign out revokes on server and clears local session.
  await auth.signOutDshAuth(serverUrl)
  assert.equal(revokeSelfCalls, 1)
  assert.equal(await auth.loadDshSession(serverUrl), null)
})

test('mobile DSH refresh racing with signOut does not resurrect signed-out session', async () => {
  const store = memoryStore()
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
  const serverUrl = 'https://dsh.r2049.cn'
  const keys = generateKeyPair()
  const deviceId = dshDeviceIdFor(keys.publicKey)
  const staleSession = {
    serverUrl,
    deviceId,
    identityKey: keys.publicKey,
    account: 'alice@dsbot.app',
    accessToken: ['mob', 'old', 'access', '000001'].join('-'),
    accessTokenExpiresAt: Date.now() - 10_000,
    refreshToken: ['mob', 'old', 'refresh', '00001'].join('-'),
    refreshTokenExpiresAt: Date.now() + 86_400_000,
  }
  await store.setItemAsync('dsbot.dsh.sessions', JSON.stringify({ [serverUrl]: staleSession }))

  const auth = createDshAuthClient({
    store,
    fetchFn: (async (url: string | URL) => {
      const s = String(url)
      if (s.endsWith('/api/v1/auth/refresh')) {
        await refreshGate
        return new Response(JSON.stringify({
          accessToken: ['mob', 'new', 'access', '000001'].join('-'),
          accessTokenExpiresAt: Date.now() + 3_600_000,
          refreshToken: ['mob', 'new', 'refresh', '00001'].join('-'),
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch,
  })

  const refreshPromise = auth.getDshAccessToken(serverUrl)
  await new Promise(resolve => setTimeout(resolve, 20))
  await auth.signOutDshAuth(serverUrl)
  releaseRefresh()

  await assert.rejects(() => refreshPromise)
  assert.equal(await auth.loadDshSession(serverUrl), null)
})

test('background helpers accept DSH Remote servers and open UnifiedPush envelopes for UUIDv8 computers with rotated identities', async () => {
  assert.equal(isDialableComputerServer({ protocol: 'dsh-remote', server: 'https://dsh.r2049.cn' }), true)
  assert.equal(isDialableComputerServer({ server: 'wss://relay.example.com/v1/link' }), true)
  assert.equal(isDialableComputerServer({ server: 'demo' }), false)
  assert.equal(isDialableComputerServer({ server: 'http://evil.example.com' }), false)

  const hostKeys = generateKeyPair()
  const hostUuid = dshDeviceIdFor(hostKeys.publicKey)
  const basePhoneKeys = generateKeyPair()
  const rotatedPhoneKeys = generateKeyPair()
  const baseIdentity = { deviceId: dshDeviceIdFor(basePhoneKeys.publicKey), ...basePhoneKeys }
  const rotatedIdentity = { deviceId: dshDeviceIdFor(rotatedPhoneKeys.publicKey), ...rotatedPhoneKeys }

  const dshComputer = {
    protocol: 'dsh-remote' as const,
    server: 'https://dsh.r2049.cn',
    hostDeviceId: hostUuid,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
  }

  // Host seals UnifiedPush envelope using host's X25519 keypair to the phone's rotated DSH public key.
  const envelope = sealPushEnvelope(hostKeys.privateKey, hostKeys.publicKey, rotatedIdentity.publicKey, {
    hostName: 'Studio Mac',
    boot: 'boot-1',
    notice: { seq: 1, kind: 'done', botId: 'm1', name: 'Chief', text: 'Done!', time: Date.now() },
  })
  // envelope.h is legacy d-... while computer.hostDeviceId is UUIDv8.
  assert.notEqual(envelope.h, dshComputer.hostDeviceId)

  const matched = findComputerForPushEnvelope([dshComputer], envelope.h)
  assert.equal(matched?.hostDeviceId, hostUuid)

  const { opened, hostId } = await openPushForComputer(
    dshComputer,
    baseIdentity,
    envelope,
    async () => rotatedIdentity,
  )
  assert.equal(hostId, hostUuid)
  assert.equal(opened.payload.notice.text, 'Done!')
})

test('mobile clearDshSession, pending serverUrl filter, and signOut epoch guard against slow revokeSelf', async () => {
  const store = memoryStore()
  const serverA = 'https://dsh.r2049.cn'
  const serverB = 'https://dsh-alt.example.com'
  const keys = generateKeyPair()
  const deviceId = dshDeviceIdFor(keys.publicKey)
  const initialSession = {
    serverUrl: serverA,
    deviceId,
    identityKey: keys.publicKey,
    account: 'alice@dsbot.app',
    accessToken: ['mob', 'init', 'access', '00001'].join('-'),
    accessTokenExpiresAt: Date.now() + 3_600_000,
    refreshToken: ['mob', 'init', 'refresh', '0001'].join('-'),
    refreshTokenExpiresAt: Date.now() + 86_400_000,
  }
  await store.setItemAsync('dsbot.dsh.sessions', JSON.stringify({ [serverA]: initialSession }))

  let releaseRevoke!: () => void
  const revokeGate = new Promise<void>(resolve => { releaseRevoke = resolve })
  const auth = createDshAuthClient({
    store,
    pollIntervalMs: 15,
    fetchFn: (async (url: string | URL, init?: RequestInit) => {
      const s = String(url)
      if (init?.method === 'DELETE' && s.endsWith('/api/v1/devices/self')) {
        await revokeGate
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (s.includes('/api/v1/auth/oauth/qr/start')) {
        return new Response(JSON.stringify({
          qrId: 'qr_relogin_race_1234567890',
          scanUrl: `${serverA}/api/v1/auth/q/qr_relogin_race_1234567890`,
          expiresIn: 300,
          provider: 'dsbot',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (s.includes('/api/v1/auth/oauth/qr/qr_relogin_race_1234567890')) {
        return new Response(JSON.stringify({ status: 'complete', token: ['race', 'relogin', 'acct', '0001'].join('-') }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (s.endsWith('/api/v1/auth/me')) {
        return new Response(JSON.stringify({ account: 'carol@dsbot.app' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (s.endsWith('/api/v1/devices/register')) {
        return new Response(JSON.stringify({
          accessToken: ['mob', 'carol', 'access', '0001'].join('-'),
          accessTokenExpiresAt: Date.now() + 3_600_000,
          refreshToken: ['mob', 'carol', 'refresh', '001'].join('-'),
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch,
  })

  // Start slow signOut: local session MUST already be cleared before revokeSelf resolves!
  const signOutPromise = auth.signOutDshAuth(serverA)
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(await auth.loadDshSession(serverA), null, 'signOutDshAuth must clear local session before slow revokeSelf finishes')

  // Immediately start & complete a new login on serverA before revokeSelf resolves.
  const pending = await auth.beginDshSignIn({
    serverUrl: serverA,
    identity: { deviceId, ...keys },
    deviceName: 'Pixel',
    platform: 'android',
  })
  assert.equal(auth.loadPendingDshSignIn(serverA)?.qrId, pending.qrId)
  assert.equal(auth.loadPendingDshSignIn(serverB), null, 'pending sign-in must filter by target serverUrl')

  const deadline = Date.now() + 2_000
  while ((await auth.loadDshSession(serverA))?.account !== 'carol@dsbot.app' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal((await auth.loadDshSession(serverA))?.account, 'carol@dsbot.app')

  // Slow revokeSelf resolves now — must NOT delete Carol's new session!
  releaseRevoke()
  await signOutPromise
  assert.equal((await auth.loadDshSession(serverA))?.account, 'carol@dsbot.app')

  // clearDshSession respects expectedDeviceId and expectedSessionEpoch so stale WS 4004 cannot wipe a newer login on the same deviceId.
  const currentSessionEpoch = auth.getDshSessionEpoch()
  assert.equal(await auth.clearDshSession(serverA, deviceId, currentSessionEpoch - 1), false)
  assert.equal((await auth.loadDshSession(serverA))?.account, 'carol@dsbot.app')
  assert.equal(await auth.clearDshSession(serverA, '00000000-0000-8000-8000-000000000000', currentSessionEpoch), false)
  assert.equal((await auth.loadDshSession(serverA))?.account, 'carol@dsbot.app')
  assert.equal(await auth.clearDshSession(serverA, deviceId, currentSessionEpoch), true)
  assert.equal(await auth.loadDshSession(serverA), null)
})

test('failed rotated registerDevice after DEVICE_REVOKED does not persist IDENTITIES_KEY desync', async () => {
  const store = memoryStore()
  const server = 'https://dsh.r2049.cn'
  const keys = generateKeyPair()
  const deviceId = dshDeviceIdFor(keys.publicKey)
  let registerAttempts = 0

  const auth = createDshAuthClient({
    store,
    pollIntervalMs: 15,
    fetchFn: (async (url: string | URL) => {
      const s = String(url)
      if (s.includes('/api/v1/auth/oauth/qr/start')) {
        return new Response(JSON.stringify({
          qrId: 'qr_rotate_fail_1234567890',
          scanUrl: `${server}/api/v1/auth/q/qr_rotate_fail_1234567890`,
          expiresIn: 300,
          provider: 'dsbot',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (s.includes('/api/v1/auth/oauth/qr/qr_rotate_fail_1234567890')) {
        return new Response(JSON.stringify({ status: 'complete', token: ['rot', 'fail', 'acct', '0001'].join('-') }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (s.endsWith('/api/v1/auth/me')) {
        return new Response(JSON.stringify({ account: 'dave@dsbot.app' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (s.endsWith('/api/v1/devices/register')) {
        registerAttempts += 1
        if (registerAttempts === 1) {
          return new Response(JSON.stringify({ error: { code: 'DEVICE_REVOKED', message: 'Revoked' } }), { status: 403, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ error: { code: 'SERVER_UNREACHABLE', message: 'Temporary 503' } }), { status: 503, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch,
  })

  await auth.beginDshSignIn({
    serverUrl: server,
    identity: { deviceId, ...keys },
    deviceName: 'Pixel',
    platform: 'android',
  })
  const deadline = Date.now() + 2_000
  while (auth.getLastDshAuthError() === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(registerAttempts, 2)
  assert.ok(auth.getLastDshAuthError() !== null)
  assert.equal(await store.getItemAsync('dsbot.dsh.identities'), null, 'failed rotated registerDevice must not persist IDENTITIES_KEY')
  const resolved = await auth.resolveDshClientIdentity(server, { deviceId, ...keys })
  assert.equal(resolved.deviceId, deviceId)
})
