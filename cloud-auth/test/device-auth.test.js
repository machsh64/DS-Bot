import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { generateSigningJwk, sha256Base64Url, verifyAccessToken } from '../src/crypto.js'
import { DEVICE_GRANT_TYPE } from '../src/device-auth.js'
import { handleRequest, resetRateLimits } from '../src/index.js'

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const ISSUER = 'https://auth.dsbot.app'

function createMemoryD1(schemaSql = SCHEMA) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec(schemaSql)
  return {
    sqlite,
    prepare(sql) {
      const stmt = sqlite.prepare(sql)
      return {
        bind(...args) {
          return {
            async run() {
              const info = stmt.run(...args)
              return { success: true, meta: { changes: Number(info.changes ?? 0) } }
            },
            async first() {
              return stmt.get(...args) ?? null
            },
            async all() {
              return { results: stmt.all(...args) }
            },
          }
        },
      }
    },
  }
}

async function makeEnv({ schemaSql = SCHEMA } = {}) {
  resetRateLimits()
  const db = createMemoryD1(schemaSql)
  const jwk = await generateSigningJwk()
  return {
    DB: db,
    AUTH_ISSUER: ISSUER,
    AUTH_AUDIENCE: 'dsbot-cloud',
    AUTH_JWT_PRIVATE_JWK: JSON.stringify(jwk),
    GOOGLE_CLIENT_ID: 'google-cid',
    GOOGLE_CLIENT_SECRET: 'google-sec',
    GITHUB_CLIENT_ID: 'github-cid',
    GITHUB_CLIENT_SECRET: 'github-sec',
  }
}

async function makePkce(seed = 'remote-device-verifier-0123456789abcdefghijklmnopqrstuvwxyz') {
  const verifier = seed
  const challenge = await sha256Base64Url(verifier)
  return { verifier, challenge }
}

function extractHidden(html, name) {
  const re = new RegExp(`name="${name}"\\s+value="([^"]+)"`)
  const m = html.match(re)
  return m ? m[1] : ''
}

function extractMetaRefreshUrl(html) {
  const m = html.match(/http-equiv="refresh"\s+content="0;url=([^"]+)"/i)
  if (!m) return ''
  return m[1]
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function cookiePairFromSetCookie(header) {
  if (!header) return ''
  return header.split(';')[0]
}

test('full remote device flow requires user-entered code, avoids CSP form-action redirect block, enforces single consumption, and verifies /v1/me', async () => {
  const env = await makeEnv()
  const { verifier, challenge } = await makePkce()
  const nowMs = 1_780_000_000_000

  const startRes = await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'google',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      device_label: 'my-nas <script>alert(1)</script>',
    }),
  }), env, { nowMs })
  assert.equal(startRes.status, 200)
  const started = await startRes.json()
  assert.match(started.device_code, /^dsbd_/)
  assert.match(started.user_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.ok(started.verification_uri.startsWith(`${ISSUER}/v1/device/verify?id=dtx_`))
  assert.equal(started.interval, 3)

  // Before browser approval, token polling answers authorization_pending.
  const pendingRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: DEVICE_GRANT_TYPE,
      device_code: started.device_code,
      code_verifier: verifier,
    }),
  }), env, { nowMs: nowMs + 2_000 })
  assert.equal(pendingRes.status, 400)
  assert.equal((await pendingRes.json()).error, 'authorization_pending')

  // Wrong PKCE verifier never reveals session state.
  const badPkce = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: DEVICE_GRANT_TYPE,
      device_code: started.device_code,
      code_verifier: 'wrong-verifier-0123456789abcdefghijklmnopqrstuvwxyz012345',
    }),
  }), env, { nowMs: nowMs + 2_500 })
  assert.equal(badPkce.status, 400)
  assert.equal((await badPkce.json()).error, 'invalid_grant')

  // Browser visits verification_uri: NEVER displays user_code or device_code, frames device_label as unverified,
  // and binds a per-browser HttpOnly CSRF cookie.
  const verifyGet = await handleRequest(new Request(started.verification_uri), env, { nowMs: nowMs + 3_000 })
  assert.equal(verifyGet.status, 200)
  assert.equal(verifyGet.headers.get('x-frame-options'), 'DENY')
  assert.match(verifyGet.headers.get('content-security-policy') ?? '', /default-src 'none'/)
  const csrfCookieHeader = verifyGet.headers.get('set-cookie') ?? ''
  assert.match(csrfCookieHeader, /^__Host-dsb_device_csrf=/)
  assert.match(csrfCookieHeader, /HttpOnly/)
  assert.match(csrfCookieHeader, /Secure/)
  const csrfCookie = cookiePairFromSetCookie(csrfCookieHeader)

  const html = await verifyGet.text()
  assert.ok(!html.includes(started.user_code))
  assert.ok(!html.includes(started.device_code))
  assert.ok(html.includes('unverified'))
  assert.ok(html.includes('my-nas &lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(!html.includes('<script>alert(1)</script>'))

  const tx = extractHidden(html, 'tx')
  const csrfToken = extractHidden(html, 'csrf_token')
  assert.ok(tx && csrfToken)

  // Browser posts confirmation form with normalized/lowercase user_code -> returns 200 HTML meta-refresh
  // (immune to CSP3 form-action 'self' blocking cross-origin 302 redirects) + __Host-dsb_device_tx cookie.
  const verifyPost = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: ISSUER,
      'sec-fetch-site': 'same-origin',
      cookie: csrfCookie,
    },
    body: new URLSearchParams({
      tx,
      csrf_token: csrfToken,
      user_code: started.user_code.toLowerCase().replace('-', ' '),
      decision: 'continue',
    }).toString(),
  }), env, { nowMs: nowMs + 4_000 })
  assert.equal(verifyPost.status, 200)
  const setTxCookie = verifyPost.headers.get('set-cookie') ?? ''
  assert.match(setTxCookie, /^__Host-dsb_device_tx=/)
  assert.match(setTxCookie, /HttpOnly/)
  assert.match(setTxCookie, /Secure/)

  const redirectHtml = await verifyPost.text()
  const googleHref = extractMetaRefreshUrl(redirectHtml)
  assert.ok(googleHref)
  const googleUrl = new URL(googleHref)
  assert.equal(googleUrl.origin, 'https://accounts.google.com')
  const upstreamState = googleUrl.searchParams.get('state')

  // Upstream Google callback returns to auth.dsbot.app (never 127.0.0.1).
  const mockFetch = async (url) => {
    const key = String(url)
    if (key === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'g-tok' }), { status: 200 })
    }
    if (key === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return new Response(JSON.stringify({
        sub: 'google-nas-1',
        name: 'NAS Owner',
        email: 'nas@example.com',
        email_verified: true,
      }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }

  const cbRes = await handleRequest(new Request(`${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(upstreamState)}`, {
    headers: { cookie: cookiePairFromSetCookie(setTxCookie), accept: 'text/html' },
  }), env, { nowMs: nowMs + 5_000, fetchFn: mockFetch })
  assert.equal(cbRes.status, 200)
  const cbHtml = await cbRes.text()
  assert.match(cbHtml, /Signed in to DS Bot/)
  assert.match(cbHtml, /id="dsb-whale"/)
  assert.match(cbHtml, /mark-badge-ok/)
  const cspMatch = (cbRes.headers.get('content-security-policy') ?? '').match(/script-src 'nonce-([A-Za-z0-9_-]{16,64})'/)
  assert.ok(cspMatch, 'device status page should attach a per-request CSP script nonce')
  assert.ok(cbHtml.includes(`<script nonce="${cspMatch[1]}">`))
  assert.equal(cbRes.headers.get('referrer-policy'), 'no-referrer')
  assert.match(cbRes.headers.get('set-cookie') ?? '', /Max-Age=0/)

  // Reloading the consumed callback URL in a browser renders HTML instead of raw JSON.
  const reloadCb = await handleRequest(new Request(`${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(upstreamState)}`, {
    headers: { accept: 'text/html' },
  }), env, { nowMs: nowMs + 5_500 })
  assert.equal(reloadCb.status, 400)
  assert.match(reloadCb.headers.get('content-type') ?? '', /text\/html/)

  // Concurrent token polls: only one winner can consume the approved device session.
  const pollReq = () => new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: DEVICE_GRANT_TYPE,
      device_code: started.device_code,
      code_verifier: verifier,
      device_label: 'my-nas',
    }),
  })
  const [t1, t2] = await Promise.all([
    handleRequest(pollReq(), env, { nowMs: nowMs + 6_000 }),
    handleRequest(pollReq(), env, { nowMs: nowMs + 6_000 }),
  ])
  const statuses = [t1.status, t2.status].sort((a, b) => a - b)
  assert.deepEqual(statuses, [200, 400])
  const winner = t1.status === 200 ? t1 : t2
  const loser = t1.status === 200 ? t2 : t1
  assert.equal((await loser.json()).error, 'invalid_grant')

  const tokens = await winner.json()
  assert.ok(tokens.access_token)
  assert.match(tokens.refresh_token, /^dsbr_/)
  assert.equal(tokens.user.displayName, 'NAS Owner')

  // Issued JWT verifies against JWKS and works with /v1/me.
  const jwks = await (await handleRequest(new Request(`${ISSUER}/.well-known/jwks.json`), env, { nowMs: nowMs + 6_000 })).json()
  const verified = await verifyAccessToken(tokens.access_token, jwks.keys, {
    issuer: ISSUER,
    audience: 'dsbot-cloud',
    nowSec: Math.floor((nowMs + 6_000) / 1000),
  })
  assert.equal(verified.ok, true)
  const meRes = await handleRequest(new Request(`${ISSUER}/v1/me`, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  }), env, { nowMs: nowMs + 6_000 })
  assert.equal(meRes.status, 200)
  assert.equal((await meRes.json()).user.email, 'nas@example.com')
})

test('enforces fail-closed CSRF, cookie-bound csrf_token, brute-force attempt limit, concurrent tab nonces, Login CSRF, and /v1/logout all', async () => {
  const env = await makeEnv()
  const { verifier, challenge } = await makePkce('second-device-verifier-0123456789abcdefghijklmnopqrstuvwxyz')
  const nowMs = 1_780_000_000_000

  const started = await (await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', code_challenge: challenge, code_challenge_method: 'S256' }),
  }), env, { nowMs })).json()

  const getRes = await handleRequest(new Request(started.verification_uri), env, { nowMs })
  const csrfCookie = cookiePairFromSetCookie(getRes.headers.get('set-cookie') ?? '')
  const html = await getRes.text()
  const tx = extractHidden(html, 'tx')
  const csrfToken = extractHidden(html, 'csrf_token')

  // Missing Origin + Sec-Fetch-Site headers fail closed (403).
  const strippedHeaders = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: csrfCookie },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, user_code: started.user_code, decision: 'continue' }).toString(),
  }), env, { nowMs })
  assert.equal(strippedHeaders.status, 403)

  // Sec-Fetch-Site: none with no Origin fails closed (403).
  const fetchSiteNone = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'none', cookie: csrfCookie },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, user_code: started.user_code, decision: 'continue' }).toString(),
  }), env, { nowMs })
  assert.equal(fetchSiteNone.status, 403)

  // Missing browser CSRF cookie rejects a scraped csrf_token (403).
  const noCookie = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ISSUER, 'sec-fetch-site': 'same-origin' },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, user_code: started.user_code, decision: 'continue' }).toString(),
  }), env, { nowMs })
  assert.equal(noCookie.status, 403)

  // Two concurrent clicks on Continue keep independent per-attempt nonces in auth_requests.
  const post1 = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'null',
      'sec-fetch-site': 'same-origin',
      cookie: csrfCookie,
    },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, user_code: started.user_code, decision: 'continue' }).toString(),
  }), env, { nowMs })
  assert.equal(post1.status, 200)
  const txCookie1 = cookiePairFromSetCookie(post1.headers.get('set-cookie') ?? '')
  const state1 = new URL(extractMetaRefreshUrl(await post1.text())).searchParams.get('state')

  const post2 = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: ISSUER,
      'sec-fetch-site': 'same-origin',
      cookie: `${csrfCookie}; ${txCookie1}`,
    },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, user_code: started.user_code, decision: 'continue' }).toString(),
  }), env, { nowMs })
  assert.equal(post2.status, 200)
  const txCookie2 = cookiePairFromSetCookie(post2.headers.get('set-cookie') ?? '')
  const state2 = new URL(extractMetaRefreshUrl(await post2.text())).searchParams.get('state')

  // Callback WITHOUT tx cookie is blocked (Login CSRF).
  const csrfCb = await handleRequest(new Request(`${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(state2)}`), env, { nowMs })
  assert.equal(csrfCb.status, 400)
  assert.match(await csrfCb.text(), /login_csrf_detected/)

  // Earlier tab (state1) still succeeds because its nonce is stored independently on auth_requests.
  const mockFetch = async (url) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'g-tok' }), { status: 200 })
    }
    return new Response(JSON.stringify({ sub: 'g-logout-test', name: 'Tester', email: 't@example.com', email_verified: true }), { status: 200 })
  }
  const cb1 = await handleRequest(new Request(`${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(state1)}`, {
    headers: { cookie: txCookie2 },
  }), env, { nowMs, fetchFn: mockFetch })
  assert.equal(cb1.status, 200)
  assert.match(await cb1.text(), /Signed in to DS Bot/)

  // Start another device session for the same user, approve it, then revoke everything via /v1/logout { all: true }.
  const firstTokens = await (await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: DEVICE_GRANT_TYPE, device_code: started.device_code, code_verifier: verifier }),
  }), env, { nowMs })).json()
  assert.ok(firstTokens.access_token)

  const started2 = await (await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', code_challenge: challenge, code_challenge_method: 'S256' }),
  }), env, { nowMs })).json()
  const get2 = await handleRequest(new Request(started2.verification_uri), env, { nowMs })
  const cookie2 = cookiePairFromSetCookie(get2.headers.get('set-cookie') ?? '')
  const html2 = await get2.text()
  const p2 = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ISSUER, 'sec-fetch-site': 'same-origin', cookie: cookie2 },
    body: new URLSearchParams({
      tx: extractHidden(html2, 'tx'),
      csrf_token: extractHidden(html2, 'csrf_token'),
      user_code: started2.user_code,
      decision: 'continue',
    }).toString(),
  }), env, { nowMs })
  const txC2 = cookiePairFromSetCookie(p2.headers.get('set-cookie') ?? '')
  const st2 = new URL(extractMetaRefreshUrl(await p2.text())).searchParams.get('state')
  await handleRequest(new Request(`${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(st2)}`, {
    headers: { cookie: txC2 },
  }), env, { nowMs, fetchFn: mockFetch })

  // Logout all revokes the unconsumed approved device session too.
  const logoutAll = await handleRequest(new Request(`${ISSUER}/v1/logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${firstTokens.access_token}` },
    body: JSON.stringify({ all: true }),
  }), env, { nowMs })
  assert.equal(logoutAll.status, 200)

  const afterLogoutPoll = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: DEVICE_GRANT_TYPE, device_code: started2.device_code, code_verifier: verifier }),
  }), env, { nowMs })
  assert.equal(afterLogoutPoll.status, 400)
  assert.equal((await afterLogoutPoll.json()).error, 'invalid_grant')

  // Brute-forcing wrong confirmation codes 5 times cancels the session.
  const started3 = await (await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', code_challenge: challenge, code_challenge_method: 'S256' }),
  }), env, { nowMs })).json()
  const get3 = await handleRequest(new Request(started3.verification_uri), env, { nowMs })
  const cookie3 = cookiePairFromSetCookie(get3.headers.get('set-cookie') ?? '')
  const html3 = await get3.text()
  const tx3 = extractHidden(html3, 'tx')
  const csrf3 = extractHidden(html3, 'csrf_token')

  for (let i = 0; i < 5; i += 1) {
    const wrong = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ISSUER, 'sec-fetch-site': 'same-origin', cookie: cookie3 },
      body: new URLSearchParams({ tx: tx3, csrf_token: csrf3, user_code: 'AAAA-AAAA', decision: 'continue' }).toString(),
    }), env, { nowMs })
    assert.equal(wrong.status, 400)
    const bodyText = await wrong.text()
    if (i < 4) assert.match(bodyText, /Incorrect confirmation code/)
    else assert.match(bodyText, /too_many_attempts/)
  }

  const pollLocked = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: DEVICE_GRANT_TYPE, device_code: started3.device_code, code_verifier: verifier }),
  }), env, { nowMs })
  assert.equal(pollLocked.status, 400)
  assert.equal((await pollLocked.json()).error, 'access_denied')
})

test('fails gracefully with 503 device_flow_unavailable when D1 schema has not been migrated yet', async () => {
  const legacySchema = SCHEMA.replace(/CREATE TABLE IF NOT EXISTS device_auth_sessions[\s\S]*$/u, '')
  const env = await makeEnv({ schemaSql: legacySchema })
  const { verifier, challenge } = await makePkce('legacy-schema-verifier-0123456789abcdefghijklmnopqrstuvwxyz')

  const startRes = await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', code_challenge: challenge, code_challenge_method: 'S256' }),
  }), env)
  assert.equal(startRes.status, 503)
  assert.equal((await startRes.json()).error, 'device_flow_unavailable')

  const verifyRes = await handleRequest(new Request(`${ISSUER}/v1/device/verify?id=dtx_missing`), env)
  assert.equal(verifyRes.status, 503)

  const tokenRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: DEVICE_GRANT_TYPE, device_code: 'dsbd_x', code_verifier: verifier }),
  }), env)
  assert.equal(tokenRes.status, 503)
  assert.equal((await tokenRes.json()).error, 'device_flow_unavailable')
})
