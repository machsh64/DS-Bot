import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { generateSigningJwk } from '../../../cloud-auth/src/crypto.js'
import { handleRequest as handleCloudAuth } from '../../../cloud-auth/src/index.js'
import {
  AUTH_INFO_CACHE_MS,
  canSendCloudTokenToRelay,
  createCloudAuthClient,
  isAccountAuthError,
  normalizeCloudAuthIssuer,
  parseMobileAuthCallbackUrl,
  relayAuthInfoUrl,
  takeWebAuthCallbackParams,
} from './cloud-auth-core.ts'

const SCHEMA = readFileSync(new URL('../../../cloud-auth/schema.sql', import.meta.url), 'utf8')
const ISSUER = 'https://auth.dsbot.app'

function createMemoryD1() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec(SCHEMA)
  return {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql)
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              const info = stmt.run(...(args as never[]))
              return { success: true, meta: { changes: Number(info.changes ?? 0) } }
            },
            async first() { return stmt.get(...(args as never[])) ?? null },
            async all() { return { results: stmt.all(...(args as never[])) } },
          }
        },
      }
    },
    close() { sqlite.close() },
  }
}

function memoryStore() {
  const bag = new Map<string, string>()
  return {
    bag,
    async getItemAsync(key: string) { return bag.get(key) ?? null },
    async setItemAsync(key: string, value: string) { bag.set(key, value) },
    async deleteItemAsync(key: string) { bag.delete(key) },
  }
}

test('relayAuthInfoUrl and transport guards fail closed on non-loopback plaintext URLs', () => {
  assert.equal(relayAuthInfoUrl('wss://relay.dsbot.app/v1/link'), 'https://relay.dsbot.app/v1/auth-info')
  assert.equal(relayAuthInfoUrl('ws://127.0.0.1:8787/v1/link'), 'http://127.0.0.1:8787/v1/auth-info')
  assert.equal(relayAuthInfoUrl('wss://example.com/prefix/v1/link'), 'https://example.com/prefix/v1/auth-info')
  assert.equal(relayAuthInfoUrl('ws://relay.example.com/v1/link'), null)
  assert.equal(relayAuthInfoUrl('https://not-ws.example'), null)

  assert.equal(canSendCloudTokenToRelay('wss://relay.dsbot.app/v1/link'), true)
  assert.equal(canSendCloudTokenToRelay('ws://127.0.0.1:8787/v1/link'), true)
  assert.equal(canSendCloudTokenToRelay('ws://relay.example.com/v1/link'), false)

  assert.equal(normalizeCloudAuthIssuer('https://auth.dsbot.app'), 'https://auth.dsbot.app')
  assert.equal(normalizeCloudAuthIssuer('http://127.0.0.1:8787'), 'http://127.0.0.1:8787')
  assert.equal(normalizeCloudAuthIssuer('http://auth.example.com'), null)
  assert.equal(normalizeCloudAuthIssuer('javascript:alert(1)'), null)
})

test('takeWebAuthCallbackParams strips code/state from URL and parseMobileAuthCallbackUrl validates deep link', () => {
  let replaced = ''
  const parsed = takeWebAuthCallbackParams(
    { pathname: '/web/', search: '?code=abc&state=xyz&keep=1', hash: '#pair=foo' },
    { replaceState: (_d, _u, url) => { replaced = url } },
  )
  assert.deepEqual(parsed, { code: 'abc', error: undefined, state: 'xyz' })
  assert.equal(replaced, '/web/?keep=1#pair=foo')

  assert.deepEqual(
    parseMobileAuthCallbackUrl('dsbot://auth/callback?code=c1&state=s1'),
    { code: 'c1', error: undefined, state: 's1' },
  )
  assert.deepEqual(
    parseMobileAuthCallbackUrl('  DSBOT://AUTH/callback/?code=c2&state=s2\n'),
    { code: 'c2', error: undefined, state: 's2' },
  )
  assert.equal(parseMobileAuthCallbackUrl('dsbot://user@auth/callback?code=c1&state=s1'), null)
  assert.equal(parseMobileAuthCallbackUrl('https://evil.example/callback?code=c1&state=s1'), null)
  assert.equal(isAccountAuthError({ code: 'ACCOUNT_AUTH_REQUIRED' }), true)
  assert.equal(isAccountAuthError({ code: 'HOST_OFFLINE' }), false)
})

test('web and mobile cloud auth client completes PKCE sign-in, preserves pendingOffer, refreshes single-flight, and signs out', async () => {
  const db = createMemoryD1()
  const jwk = await generateSigningJwk()
  const env = {
    DB: db,
    AUTH_ISSUER: ISSUER,
    AUTH_AUDIENCE: 'dsbot-cloud',
    AUTH_JWT_PRIVATE_JWK: JSON.stringify(jwk),
    ALLOWED_WEB_ORIGINS: 'https://relay.dsbot.app',
    GITHUB_CLIENT_ID: 'gh-cid',
    GITHUB_CLIENT_SECRET: 'gh-sec',
  }
  const upstreamFetch: typeof fetch = async (url) => {
    const key = String(url)
    if (key === 'https://github.com/login/oauth/access_token') {
      return new Response(JSON.stringify({ access_token: 'gh-tok' }), { status: 200 })
    }
    if (key === 'https://api.github.com/user') {
      return new Response(JSON.stringify({ id: 77, login: 'mobiledev', name: 'Mobile Dev' }), { status: 200 })
    }
    if (key === 'https://api.github.com/user/emails') {
      return new Response(JSON.stringify([{ email: 'dev@example.com', primary: true, verified: true }]), { status: 200 })
    }
    return new Response(null, { status: 404 })
  }
  const workerFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init)
    return handleCloudAuth(req, env, { fetchFn: upstreamFetch })
  }

  const store = memoryStore()
  const sessionBag = new Map<string, string>()
  const client = createCloudAuthClient({
    store,
    getSessionStorage: () => ({
      getItem: k => sessionBag.get(k) ?? null,
      setItem: (k, v) => { sessionBag.set(k, v) },
      removeItem: k => { sessionBag.delete(k) },
    }),
    fetchFn: workerFetch,
  })

  try {
    const startUrl = await client.beginCloudSignIn({
      provider: 'github',
      issuer: ISSUER,
      isWeb: true,
      webRedirectUri: 'https://relay.dsbot.app/web/',
      pendingOffer: 'dsbot://pair?server=wss%3A%2F%2Frelay.dsbot.app%2Fv1%2Flink&device=browser',
    })
    const startRes = await workerFetch(startUrl)
    assert.equal(startRes.status, 302)
    const ghState = new URL(startRes.headers.get('location')!).searchParams.get('state')!

    const cbRes = await workerFetch(`${ISSUER}/oauth/github/callback?code=ghcode&state=${encodeURIComponent(ghState)}`)
    assert.equal(cbRes.status, 302)
    const webBack = new URL(cbRes.headers.get('location')!)
    const cb = takeWebAuthCallbackParams(
      { pathname: webBack.pathname, search: webBack.search, hash: '' },
      { replaceState: () => {} },
    )
    assert.ok(cb)

    // A spoofed callback with wrong state must fail WITHOUT clearing the legitimate pending flow
    const spoofed = await client.completeCloudSignIn({ code: 'evil', state: 'wrong-state' }, { isWeb: true })
    assert.equal(spoofed.ok, false)

    // Plaintext non-loopback issuer must be rejected fail-closed
    await assert.rejects(() => client.beginCloudSignIn({
      provider: 'github',
      issuer: 'http://evil.example.com',
      isWeb: false,
    }), /https:\/\//)

    const completed = await client.completeCloudSignIn(cb, { isWeb: true })
    assert.equal(completed.ok, true)
    if (!completed.ok) return
    assert.equal(completed.session.user?.displayName, 'Mobile Dev')
    assert.equal(completed.pendingOffer, 'dsbot://pair?server=wss%3A%2F%2Frelay.dsbot.app%2Fv1%2Flink&device=browser')

    // Concurrent forceRefresh calls share a single in-flight refresh so token rotation never triggers false replay revocation
    const [t1, t2] = await Promise.all([
      client.getCloudAccessToken({ forceRefresh: true }),
      client.getCloudAccessToken({ forceRefresh: true }),
    ])
    assert.ok(t1)
    assert.equal(t1, t2)

    // Mismatched expected issuer must never receive the stored account token
    assert.equal(await client.getCloudAccessToken({ issuer: 'https://other-auth.example.com' }), undefined)
    assert.equal(await client.getCloudAccessToken({ issuer: ISSUER }), t1)

    await client.signOutCloudAuth()
    assert.equal(await client.loadCloudSession(), null)
  } finally {
    db.close()
  }
})

// A client with a stored session and a token endpoint the test answers by hand.
async function heldSessionClient() {
  const held: { body: Record<string, string>; answer: (status: number, json: unknown) => void }[] = []
  const fetchFn: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === '/v1/logout') return new Response('{}', { status: 200 })
    if (path !== '/v1/token') return new Response('{}', { status: 404 })
    const body = JSON.parse(String(init?.body))
    return await new Promise<Response>(resolve => held.push({ body, answer: (status, json) => resolve(new Response(JSON.stringify(json), { status })) }))
  }
  const store = memoryStore()
  store.bag.set('dsbot.cloudAuth', JSON.stringify({ issuer: ISSUER, refreshToken: 'old-refresh', user: null, updatedAt: 1 }))
  const client = createCloudAuthClient({ store, fetchFn })
  assert.equal((await client.loadCloudSession())?.refreshToken, 'old-refresh')
  const waitHeld = async (count: number) => {
    for (let i = 0; i < 200 && held.length < count; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(held.length, count)
  }
  return { client, held, waitHeld }
}

test('a refresh answered after sign-out does not restore the session', async () => {
  const { client, held, waitHeld } = await heldSessionClient()
  const token = client.getCloudAccessToken({ forceRefresh: true })
  await waitHeld(1)
  await client.signOutCloudAuth()
  held[0].answer(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 900 })
  assert.equal(await token, undefined)
  assert.equal(await client.loadCloudSession(), null)
  assert.equal(await client.getCloudAccessToken(), undefined)
})

test('a stale refresh rejected after a new sign-in does not clear the new session', async () => {
  const { client, held, waitHeld } = await heldSessionClient()
  const token = client.getCloudAccessToken({ forceRefresh: true })
  await waitHeld(1)
  const startUrl = await client.beginCloudSignIn({ provider: 'github', issuer: ISSUER, isWeb: false })
  const state = new URL(startUrl).searchParams.get('client_state')!
  const completing = client.completeCloudSignIn({ code: 'c1', state }, { isWeb: false })
  await waitHeld(2)
  assert.equal(held[1].body.grant_type, 'authorization_code')
  held[1].answer(200, { access_token: 'signed-in-access', refresh_token: 'signed-in-refresh', expires_in: 900 })
  assert.equal((await completing).ok, true)

  // The old refresh token was rotated away by the sign-in, so the server rejects it.
  held[0].answer(401, { error: 'invalid_grant' })
  assert.equal(await token, undefined)
  assert.equal((await client.loadCloudSession())?.refreshToken, 'signed-in-refresh')
  assert.equal(await client.getCloudAccessToken(), 'signed-in-access')
})

test('resolveRelayTokenIssuer probes /v1/auth-info, fails closed for third-party relays, and respects explicit off mode', async () => {
  const client = createCloudAuthClient({ store: memoryStore() })

  // Third-party relay with authMode=off -> never send token
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://selfhosted.example.com/v1/link', {
      fetchFn: async () => new Response(JSON.stringify({ authMode: 'off', authIssuer: ISSUER }), { status: 200 }),
    }),
    null,
  )

  // Third-party relay with 404 or network failure -> fail closed
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://evil.example.com/v1/link', {
      fetchFn: async () => new Response(null, { status: 404 }),
    }),
    null,
  )
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://evil.example.com/v1/link', {
      fetchFn: async () => { throw new Error('offline') },
    }),
    null,
  )

  // Malicious third-party relay spoofing official authIssuer MUST still fail closed!
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://evil-spoof.example.com/v1/link', {
      fetchFn: async (url) => {
        if (String(url) === 'https://evil-spoof.example.com/v1/auth-info') {
          return new Response(JSON.stringify({ authMode: 'required', authIssuer: ISSUER }), { status: 200 })
        }
        return new Response(JSON.stringify({ providers: [] }), { status: 200 })
      },
    }),
    null,
  )

  // Same-origin self-hosted relay + issuer is trusted and cached
  let hits = 0
  const reqFetch: typeof fetch = async () => {
    hits += 1
    return new Response(JSON.stringify({ authMode: 'required', authIssuer: 'https://custom.example.com/' }), { status: 200 })
  }
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://custom.example.com/v1/link', { fetchFn: reqFetch }),
    'https://custom.example.com',
  )
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://custom.example.com/v1/link', { fetchFn: reqFetch }),
    'https://custom.example.com',
  )
  assert.equal(hits, 1)

  // Invalidating cache forces a fresh probe
  client.invalidateRelayAuthInfo('wss://custom.example.com/v1/link')
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://custom.example.com/v1/link', { fetchFn: reqFetch }),
    'https://custom.example.com',
  )
  assert.equal(hits, 2)

  // Split-domain self-hosted relay is trusted only when the issuer's /v1/providers lists its origin
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://relay.corp.example/v1/link', {
      fetchFn: async (url) => {
        if (String(url) === 'https://relay.corp.example/v1/auth-info') {
          return new Response(JSON.stringify({ authMode: 'required', authIssuer: 'https://auth.corp.example' }), { status: 200 })
        }
        if (String(url) === 'https://auth.corp.example/v1/providers') {
          return new Response(JSON.stringify({ providers: [], trustedRelays: ['https://relay.corp.example'] }), { status: 200 })
        }
        return new Response(null, { status: 404 })
      },
    }),
    'https://auth.corp.example',
  )

  // Hanging /v1/auth-info fetch (both headers AND slow/stalled body over real HTTP) must time out and fail closed
  const fastTimeoutClient = createCloudAuthClient({ store: memoryStore(), authInfoTimeoutMs: 40 })
  const started = Date.now()
  const timedOut = await fastTimeoutClient.resolveRelayTokenIssuer('wss://hanging-relay.example.com/v1/link', {
    fetchFn: (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  })
  assert.equal(timedOut, null)
  assert.ok(Date.now() - started < 1_000, 'auth-info header probe must time out quickly')

  const openSockets = new Set<import('node:net').Socket>()
  const stalledBodyServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"authMode":"required"')
    // Intentionally never end the response body to simulate a stalled slow-drip server
  })
  stalledBodyServer.on('connection', (sock) => {
    openSockets.add(sock)
    sock.on('close', () => { openSockets.delete(sock) })
  })
  await new Promise<void>(resolve => stalledBodyServer.listen(0, '127.0.0.1', resolve))
  const stalledPort = (stalledBodyServer.address() as { port: number }).port
  try {
    const bodyStart = Date.now()
    const bodyTimedOut = await fastTimeoutClient.resolveRelayTokenIssuer(`ws://127.0.0.1:${stalledPort}/v1/link`)
    assert.equal(bodyTimedOut, null)
    assert.ok(Date.now() - bodyStart < 1_000, 'stalled /v1/auth-info body read must time out quickly')
  } finally {
    for (const sock of openSockets) sock.destroy()
    await new Promise<void>(resolve => stalledBodyServer.close(() => resolve()))
  }

  // Official relay falls back to DEFAULT_CLOUD_AUTH_ISSUER on 404, but respects explicit authMode=off
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', {
      fetchFn: async () => new Response(null, { status: 404 }),
    }),
    ISSUER,
  )
  assert.equal(
    await client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', {
      bypassCache: true,
      fetchFn: async () => new Response(JSON.stringify({ authMode: 'off' }), { status: 200 }),
    }),
    null,
  )

  // fetchCloudAuthProviders returns configured list (including empty) when reachable, fallback when offline
  const emptyRes = await client.fetchCloudAuthProviders(ISSUER, async () => new Response(JSON.stringify({ providers: [] }), { status: 200 }))
  assert.deepEqual(emptyRes, { providers: [], reachable: true })
  const offlineRes = await client.fetchCloudAuthProviders(ISSUER, async () => { throw new Error('offline') })
  assert.equal(offlineRes.reachable, false)
  assert.deepEqual(offlineRes.providers.map(p => p.id), ['google', 'github', 'zhihu'])
})

test('silent getCloudAccessToken refresh rotates stored token without firing onCloudAuthChange listeners', async () => {
  const { client, held, waitHeld } = await heldSessionClient()
  let notifications = 0
  const off = client.onCloudAuthChange(() => { notifications += 1 })
  try {
    const tokenPromise = client.getCloudAccessToken({ forceRefresh: true })
    await waitHeld(1)
    held[0].answer(200, { access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 900 })
    assert.equal(await tokenPromise, 'fresh-access')
    assert.equal((await client.loadCloudSession())?.refreshToken, 'rotated-refresh')
    assert.equal(notifications, 0, 'routine access-token refresh must not trigger link teardown')

    // A 401 expiry clears the session and DOES notify listeners.
    const expiredPromise = client.getCloudAccessToken({ forceRefresh: true })
    await waitHeld(2)
    held[1].answer(401, { error: 'invalid_grant' })
    assert.equal(await expiredPromise, undefined)
    assert.equal(notifications, 1, 'session expiration must notify listeners')
  } finally {
    off()
  }
})

test('resolveRelayTokenIssuer caches HTTP 404 responses until invalidated', async () => {
  const client = createCloudAuthClient({ store: memoryStore() })
  let hits = 0
  const fetch404: typeof fetch = async () => {
    hits += 1
    return new Response(null, { status: 404 })
  }
  assert.equal(await client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetch404 }), ISSUER)
  assert.equal(await client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetch404 }), ISSUER)
  assert.equal(hits, 1, '404 auth-info must be cached across rapid reconnects')

  client.invalidateRelayAuthInfo('wss://relay.dsbot.app/v1/link')
  assert.equal(await client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetch404 }), ISSUER)
  assert.equal(hits, 2)
})

test('resolveRelayTokenIssuer caches for AUTH_INFO_CACHE_MS and respects AbortSignal', async () => {
  let clock = 1_000_000
  const client = createCloudAuthClient({ store: memoryStore(), now: () => clock })
  let hits = 0
  const fetchOk: typeof fetch = async () => {
    hits += 1
    return new Response(JSON.stringify({ authMode: 'required', authIssuer: ISSUER }), { status: 200 })
  }
  assert.equal(await client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetchOk }), ISSUER)
  clock += 120_000 // 2 minutes: still within 5-minute cache
  assert.equal(await client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetchOk }), ISSUER)
  assert.equal(hits, 1)
  clock += AUTH_INFO_CACHE_MS
  assert.equal(await client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetchOk }), ISSUER)
  assert.equal(hits, 2)

  // Aborting signal cancels an in-flight auth-info fetch instead of waiting for timeout.
  client.invalidateRelayAuthInfo('wss://relay.dsbot.app/v1/link')
  let sawAbort = false
  const controller = new AbortController()
  const slowFetch: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      sawAbort = true
      reject(new Error('aborted'))
    }, { once: true })
  })
  const pending = client.resolveRelayTokenIssuer('wss://relay.dsbot.app/v1/link', {
    fetchFn: slowFetch,
    signal: controller.signal,
  })
  controller.abort()
  await pending
  assert.equal(sawAbort, true)
})

test('HarmonyOS mobile browser handoff HTML + manual callback paste completes sign-in and tolerates duplicate callbacks', async () => {
  const db = createMemoryD1()
  const jwk = await generateSigningJwk()
  const env = {
    DB: db,
    AUTH_ISSUER: ISSUER,
    AUTH_AUDIENCE: 'dsbot-cloud',
    AUTH_JWT_PRIVATE_JWK: JSON.stringify(jwk),
    ALLOWED_WEB_ORIGINS: 'https://relay.dsbot.app',
    GITHUB_CLIENT_ID: 'gh-cid',
    GITHUB_CLIENT_SECRET: 'gh-sec',
  }
  const upstreamFetch: typeof fetch = async (url) => {
    const key = String(url)
    if (key === 'https://github.com/login/oauth/access_token') {
      return new Response(JSON.stringify({ access_token: 'gh-tok' }), { status: 200 })
    }
    if (key === 'https://api.github.com/user') {
      return new Response(JSON.stringify({ id: 88, login: 'harmony', name: 'Harmony User' }), { status: 200 })
    }
    if (key === 'https://api.github.com/user/emails') {
      return new Response(JSON.stringify([{ email: 'harmony@example.com', primary: true, verified: true }]), { status: 200 })
    }
    return new Response(null, { status: 404 })
  }
  const workerFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init)
    return handleCloudAuth(req, env, { fetchFn: upstreamFetch })
  }

  const store = memoryStore()
  const client = createCloudAuthClient({ store, fetchFn: workerFetch })

  try {
    const startUrl = await client.beginCloudSignIn({
      provider: 'github',
      issuer: ISSUER,
      isWeb: false,
      pendingOffer: 'dsbot://pair?server=wss%3A%2F%2Frelay.dsbot.app%2Fv1%2Flink',
    })
    const pending = await client.loadPendingCloudSignIn(false)
    assert.ok(pending)
    assert.equal(pending.provider, 'github')
    assert.equal(pending.authUrl, startUrl)
    assert.equal('codeVerifier' in pending, false)

    const startRes = await workerFetch(startUrl)
    assert.equal(startRes.status, 302)
    const ghState = new URL(startRes.headers.get('location')!).searchParams.get('state')!

    // Simulate Huawei / HarmonyOS browser callback with Accept: text/html
    const cbRes = await workerFetch(new Request(
      `${ISSUER}/oauth/github/callback?code=ghcode&state=${encodeURIComponent(ghState)}`,
      { headers: { accept: 'text/html', 'accept-language': 'zh-CN' } },
    ))
    assert.equal(cbRes.status, 200)
    const html = await cbRes.text()
    const match = html.match(/<textarea[^>]*>(dsbot:\/\/auth\/callback\?[^<]+)<\/textarea>/)
    assert.ok(match, 'handoff page must expose copyable callback URL')
    const copiedCallback = match[1].replace(/&amp;/g, '&')

    // Invalid pasted link must fail without clearing the pending flow
    const badPaste = await client.completeCloudSignInFromUrl('https://not-a-callback.example/')
    assert.equal(badPaste.ok, false)
    assert.ok(await client.loadPendingCloudSignIn(false))

    // Concurrent duplicate callback delivery (e.g. cold launch + Linking event) shares one exchange
    const [r1, r2] = await Promise.all([
      client.completeCloudSignInFromUrl(`  ${copiedCallback}  `),
      client.completeCloudSignInFromUrl(copiedCallback),
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    if (!r1.ok) return
    assert.equal(r1.session.user?.displayName, 'Harmony User')
    assert.equal(r1.pendingOffer, 'dsbot://pair?server=wss%3A%2F%2Frelay.dsbot.app%2Fv1%2Flink')
    assert.equal(await client.loadPendingCloudSignIn(false), null)
    assert.equal(client.getLastCloudAuthError(), null)

    // Subsequent duplicate tap of the same callback link returns ok without error or re-opening Pair
    const r3 = await client.completeCloudSignInFromUrl(copiedCallback)
    assert.equal(r3.ok, true)
    if (r3.ok) assert.equal(r3.pendingOffer, null)
  } finally {
    db.close()
  }
})

test('transient network error during callback exchange preserves pending state and exposes error for retry', async () => {
  let attempt = 0
  const fetchFn: typeof fetch = async () => {
    attempt += 1
    if (attempt === 1) throw new Error('network down')
    return new Response(JSON.stringify({
      access_token: 'acc-1',
      refresh_token: 'ref-1',
      expires_in: 900,
      user: { id: 'usr_1', displayName: 'Retry User' },
    }), { status: 200 })
  }
  const client = createCloudAuthClient({ store: memoryStore(), fetchFn })
  const startUrl = await client.beginCloudSignIn({ provider: 'github', issuer: ISSUER, isWeb: false })
  const state = new URL(startUrl).searchParams.get('client_state')!

  const first = await client.completeCloudSignIn({ code: 'one-time', state }, { isWeb: false })
  assert.equal(first.ok, false)
  assert.equal(client.getLastCloudAuthError(), 'Could not reach the sign-in server. Check your network and try again.')
  assert.ok(await client.loadPendingCloudSignIn(false), 'pending flow must survive transient network error')

  const second = await client.completeCloudSignIn({ code: 'one-time', state }, { isWeb: false })
  assert.equal(second.ok, true)
  assert.equal(client.getLastCloudAuthError(), null)
  assert.equal(await client.loadPendingCloudSignIn(false), null)
})

test('cancelling sign-in while token exchange is in flight discards session and revokes issued refresh token', async () => {
  const revoked: string[] = []
  let resolveToken!: (res: Response) => void
  const fetchFn: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === '/v1/logout') {
      const body = JSON.parse(String(init?.body))
      if (typeof body?.refresh_token === 'string') revoked.push(body.refresh_token)
      return new Response('{}', { status: 200 })
    }
    return await new Promise<Response>(resolve => { resolveToken = resolve })
  }
  const client = createCloudAuthClient({ store: memoryStore(), fetchFn })
  const startUrl = await client.beginCloudSignIn({ provider: 'github', issuer: ISSUER, isWeb: false })
  const state = new URL(startUrl).searchParams.get('client_state')!

  const completing = client.completeCloudSignIn({ code: 'c-cancel', state }, { isWeb: false })
  for (let i = 0; i < 100 && !resolveToken; i++) await new Promise(r => setTimeout(r, 5))
  assert.ok(resolveToken)

  await client.cancelCloudSignIn(false)
  resolveToken(new Response(JSON.stringify({
    access_token: 'stale-acc',
    refresh_token: 'stale-ref',
    expires_in: 900,
  }), { status: 200 }))

  const res = await completing
  assert.equal(res.ok, false)
  assert.equal(await client.loadCloudSession(), null)
  for (let i = 0; i < 50 && revoked.length === 0; i++) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual(revoked, ['stale-ref'])
})

test('pending/error UI updates only notify onCloudAuthUiChange and never tear down live session listeners', async () => {
  let sessionEvents = 0
  let uiEvents = 0
  const client = createCloudAuthClient({
    store: memoryStore(),
    fetchFn: async () => new Response(JSON.stringify({
      access_token: 'ok-acc',
      refresh_token: 'ok-ref',
      expires_in: 900,
    }), { status: 200 }),
  })
  const offSession = client.onCloudAuthChange(() => { sessionEvents += 1 })
  const offUi = client.onCloudAuthUiChange(() => { uiEvents += 1 })
  try {
    const startUrl = await client.beginCloudSignIn({
      provider: 'github',
      issuer: ISSUER,
      isWeb: false,
      pendingOffer: 'dsbot://pair?server=wss%3A%2F%2Frelay.dsbot.app%2Fv1%2Flink',
    })
    assert.equal((await client.loadPendingCloudSignIn(false))?.pendingOffer, 'dsbot://pair?server=wss%3A%2F%2Frelay.dsbot.app%2Fv1%2Flink')
    assert.equal(sessionEvents, 0, 'beginCloudSignIn must not tear down active relay link')
    assert.equal(uiEvents, 1)

    // Spoofed callback sets UI error without touching live session listeners
    const bad = await client.completeCloudSignIn({ code: 'x', state: 'wrong' }, { isWeb: false })
    assert.equal(bad.ok, false)
    assert.equal(sessionEvents, 0)
    assert.equal(uiEvents, 2)

    client.clearCloudAuthError()
    assert.equal(sessionEvents, 0)
    assert.equal(uiEvents, 3)

    await client.cancelCloudSignIn(false)
    assert.equal(sessionEvents, 0)
    assert.equal(uiEvents, 4)

    // Real commit fires BOTH session and UI listeners
    const start2 = await client.beginCloudSignIn({ provider: 'github', issuer: ISSUER, isWeb: false })
    const state2 = new URL(start2).searchParams.get('client_state')!
    const ok = await client.completeCloudSignIn({ code: 'good', state: state2 }, { isWeb: false })
    assert.equal(ok.ok, true)
    assert.equal(sessionEvents, 1)
    assert.equal(uiEvents, 6)

    // Unsolicited callback while already signed in must not surface a bogus error banner
    const unsolicited = await client.completeCloudSignIn({ code: 'stale', state: 'old' }, { isWeb: false })
    assert.equal(unsolicited.ok, false)
    assert.equal(client.getLastCloudAuthError(), null)
    assert.equal(sessionEvents, 1)
  } finally {
    offSession()
    offUi()
  }
})

test('storage write failure during commit revokes refresh token and leaves no half-written access token', async () => {
  const revoked: string[] = []
  const baseStore = memoryStore()
  const flakyStore = {
    getItemAsync: (k: string) => baseStore.getItemAsync(k),
    deleteItemAsync: (k: string) => baseStore.deleteItemAsync(k),
    setItemAsync: async (k: string, v: string) => {
      if (k === 'dsbot.cloudAuth') throw new Error('KeyStore full')
      await baseStore.setItemAsync(k, v)
    },
  }
  const fetchFn: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === '/v1/logout') {
      const body = JSON.parse(String(init?.body))
      if (typeof body?.refresh_token === 'string') revoked.push(body.refresh_token)
      return new Response('{}', { status: 200 })
    }
    return new Response(JSON.stringify({
      access_token: 'unpersisted-acc',
      refresh_token: 'unpersisted-ref',
      expires_in: 900,
    }), { status: 200 })
  }
  const client = createCloudAuthClient({ store: flakyStore, fetchFn })
  const startUrl = await client.beginCloudSignIn({ provider: 'github', issuer: ISSUER, isWeb: false })
  const state = new URL(startUrl).searchParams.get('client_state')!

  const res = await client.completeCloudSignIn({ code: 'c-fail-store', state }, { isWeb: false })
  assert.equal(res.ok, false)
  assert.equal(client.getLastCloudAuthError(), 'Could not finish signing in. Please try again.')
  assert.equal(await client.loadCloudSession(), null)
  assert.equal(await client.getCloudAccessToken(), undefined)
  for (let i = 0; i < 50 && revoked.length === 0; i++) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual(revoked, ['unpersisted-ref'])
})

test('stale network rejection after cancelCloudSignIn does not clobber lastAuthError', async () => {
  let rejectToken!: (err: Error) => void
  const fetchFn: typeof fetch = async () => await new Promise<Response>((_res, rej) => { rejectToken = rej })
  const client = createCloudAuthClient({ store: memoryStore(), fetchFn })
  const startUrl = await client.beginCloudSignIn({ provider: 'github', issuer: ISSUER, isWeb: false })
  const state = new URL(startUrl).searchParams.get('client_state')!

  const completing = client.completeCloudSignIn({ code: 'c-timeout', state }, { isWeb: false })
  for (let i = 0; i < 100 && !rejectToken; i++) await new Promise(r => setTimeout(r, 5))
  await client.cancelCloudSignIn(false)
  rejectToken(new Error('timeout'))

  const res = await completing
  assert.equal(res.ok, false)
  assert.equal(client.getLastCloudAuthError(), null, 'stale rejection must not pollute UI error after cancel')
})

test('stalled fire-and-forget /v1/logout revocation unrefs its timeout and does not stall Node exit', () => {
  const coreUrl = new URL('./cloud-auth-core.ts', import.meta.url).href
  const script = `
    import { createCloudAuthClient } from ${JSON.stringify(coreUrl)};
    const map = new Map();
    const store = {
      getItemAsync: async (k) => map.get(k) ?? null,
      deleteItemAsync: async (k) => { map.delete(k) },
      setItemAsync: async (k, v) => {
        if (k === 'dsbot.cloudAuth') throw new Error('KeyStore full');
        map.set(k, v);
      },
    };
    let logoutCalled = false;
    const fetchFn = async (input) => {
      if (new URL(String(input)).pathname === '/v1/logout') {
        logoutCalled = true;
        return await new Promise(() => {});
      }
      return new Response(JSON.stringify({
        access_token: 'acc',
        refresh_token: 'ref-stalled-logout',
        expires_in: 900,
      }), { status: 200 });
    };
    const client = createCloudAuthClient({ store, fetchFn, tokenTimeoutMs: 15_000 });
    const startUrl = await client.beginCloudSignIn({ provider: 'github', issuer: ${JSON.stringify(ISSUER)}, isWeb: false });
    const state = new URL(startUrl).searchParams.get('client_state');
    const res = await client.completeCloudSignIn({ code: 'c-stalled-logout', state }, { isWeb: false });
    if (res.ok) process.exit(2);
    if (!logoutCalled) process.exit(3);
  `
  const started = Date.now()
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 5_000,
    stdio: 'pipe',
  })
  assert.ok(Date.now() - started < 5_000, 'fire-and-forget /v1/logout timeout must be unreffed')
})

test('awaited auth request keeps its timeout referenced so Node waits for timeout instead of exiting early', () => {
  const coreUrl = new URL('./cloud-auth-core.ts', import.meta.url).href
  const script = `
    import { createCloudAuthClient } from ${JSON.stringify(coreUrl)};
    const map = new Map();
    const store = {
      getItemAsync: async (k) => map.get(k) ?? null,
      deleteItemAsync: async (k) => { map.delete(k) },
      setItemAsync: async (k, v) => { map.set(k, v) },
    };
    let tokenCalled = false;
    let tokenSignal = null;
    const fetchFn = async (input, init) => {
      if (new URL(String(input)).pathname === '/v1/token') {
        tokenCalled = true;
        tokenSignal = init?.signal ?? null;
        return await new Promise(() => {});
      }
      throw new Error('Unexpected fetch: ' + String(input));
    };
    const client = createCloudAuthClient({ store, fetchFn, tokenTimeoutMs: 60 });
    const startUrl = await client.beginCloudSignIn({ provider: 'github', issuer: ${JSON.stringify(ISSUER)}, isWeb: false });
    const state = new URL(startUrl).searchParams.get('client_state');
    const res = await client.completeCloudSignIn({ code: 'c-timeout-ref', state }, { isWeb: false });
    if (res.ok) process.exit(2);
    if (!tokenCalled) process.exit(3);
    if (!tokenSignal?.aborted) process.exit(4);
    process.stdout.write('TIMED_OUT');
  `
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 5_000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.equal(stdout, 'TIMED_OUT')
})
