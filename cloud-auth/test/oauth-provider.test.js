import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { generateSigningJwk, sha256Base64Url, sha256Hex, signAccessToken, verifyAccessToken } from '../src/crypto.js'
import { handleRequest, resetRateLimits } from '../src/index.js'

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const ISSUER = 'https://auth.dsbot.app'

function createD1() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec(SCHEMA)
  return {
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
    close() { sqlite.close() },
  }
}

async function makeEnv(overrides = {}) {
  const jwk = await generateSigningJwk()
  return {
    DB: createD1(),
    AUTH_ISSUER: ISSUER,
    AUTH_AUDIENCE: 'dsbot-cloud',
    AUTH_JWT_PRIVATE_JWK: JSON.stringify(jwk),
    ALLOWED_WEB_ORIGINS: 'https://relay.dsbot.app,https://dsbot.app',
    GOOGLE_CLIENT_ID: 'google-cid',
    GOOGLE_CLIENT_SECRET: 'google-csec',
    GITHUB_CLIENT_ID: 'github-cid',
    GITHUB_CLIENT_SECRET: 'github-csec',
    ZHIHU_CLIENT_ID: 'zhihu-cid',
    ZHIHU_CLIENT_SECRET: 'zhihu-csec',
    ZHIHU_AUTH_URL: 'https://oauth.zhihu.example/authorize',
    ZHIHU_TOKEN_URL: 'https://oauth.zhihu.example/token',
    ZHIHU_USERINFO_URL: 'https://oauth.zhihu.example/me',
    ZHIHU_SCOPE: 'profile',
    ...overrides,
  }
}

function makeMockFetch(routes) {
  return async (url, init = {}) => {
    const key = String(url)
    const handler = routes[key]
    if (!handler) return new Response(JSON.stringify({ error: 'unexpected_url', url: key }), { status: 404 })
    return handler(url, init)
  }
}

function getSetCookies(response) {
  if (typeof response.headers.getSetCookie === 'function') {
    return response.headers.getSetCookie()
  }
  const raw = response.headers.get('set-cookie')
  return raw ? [raw] : []
}

function extractCookieValue(response, name) {
  for (const header of getSetCookies(response)) {
    const first = header.split(';')[0] ?? ''
    const idx = first.indexOf('=')
    if (idx > 0 && first.slice(0, idx).trim() === name) {
      return first.slice(idx + 1).trim()
    }
  }
  return null
}

function extractInputValue(html, name) {
  const re = new RegExp(`name="${name}"\\s+value="([^"]*)"`)
  const match = html.match(re)
  return match ? match[1] : null
}

function extractLoginHref(html, provider) {
  const re = new RegExp(`href="(/oauth2/login/${provider}\\?tx=[^"]+)"`)
  const match = html.match(re)
  return match ? match[1] : null
}

async function pkcePair(verifier = 'pkce-verifier-'.padEnd(50, 'k')) {
  return { verifier, challenge: await sha256Base64Url(verifier) }
}

function basicHeader(clientId, clientSecret) {
  const raw = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
  return `Basic ${btoa(raw)}`
}

async function completeUpstreamGoogleLogin(env, chooserHtml, { nowMs, profile }) {
  const loginHref = extractLoginHref(chooserHtml, 'google')
  assert.ok(loginHref, 'expected Google login link on chooser page')

  const loginRes = await handleRequest(new Request(`${ISSUER}${loginHref}`), env, { nowMs })
  assert.equal(loginRes.status, 302)
  const txCookie = extractCookieValue(loginRes, '__Host-dsb_oauth_tx')
  assert.ok(txCookie, 'expected __Host-dsb_oauth_tx Login CSRF cookie')
  const googleAuth = new URL(loginRes.headers.get('location'))
  const state = googleAuth.searchParams.get('state')
  assert.ok(state)
  assert.equal(googleAuth.searchParams.get('redirect_uri'), `${ISSUER}/oauth/google/callback`)

  const fetchFn = makeMockFetch({
    'https://oauth2.googleapis.com/token': () => new Response(JSON.stringify({ access_token: 'g-access' }), { status: 200 }),
    'https://openidconnect.googleapis.com/v1/userinfo': () => new Response(JSON.stringify(profile), { status: 200 }),
  })

  const cbRes = await handleRequest(new Request(
    `${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(state)}`,
    { headers: { cookie: `__Host-dsb_oauth_tx=${txCookie}` } },
  ), env, { nowMs: nowMs + 1_000, fetchFn })
  assert.equal(cbRes.status, 302)
  const sessionCookie = extractCookieValue(cbRes, '__Host-dsb_session')
  assert.ok(sessionCookie, 'expected __Host-dsb_session cookie after login')
  const setCookies = getSetCookies(cbRes)
  assert.ok(setCookies.some(c => c.startsWith('__Host-dsb_oauth_tx=;') && c.includes('Max-Age=0')))
  const resumeUrl = cbRes.headers.get('location')
  assert.ok(resumeUrl.startsWith(`${ISSUER}/oauth2/authorize?tx=`))
  return { sessionCookie, resumeUrl }
}

test('exposes OIDC Discovery and OAuth Authorization Server metadata', async () => {
  resetRateLimits()
  const env = await makeEnv()
  try {
    for (const path of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']) {
      const res = await handleRequest(new Request(`${ISSUER}${path}`), env)
      assert.equal(res.status, 200)
      const doc = await res.json()
      assert.equal(doc.issuer, ISSUER)
      assert.equal(doc.authorization_endpoint, `${ISSUER}/oauth2/authorize`)
      assert.equal(doc.token_endpoint, `${ISSUER}/oauth2/token`)
      assert.equal(doc.userinfo_endpoint, `${ISSUER}/oauth2/userinfo`)
      assert.equal(doc.jwks_uri, `${ISSUER}/.well-known/jwks.json`)
      assert.deepEqual(doc.response_types_supported, ['code'])
      assert.deepEqual(doc.grant_types_supported, ['authorization_code'])
      assert.deepEqual(doc.id_token_signing_alg_values_supported, ['EdDSA'])
      assert.deepEqual(doc.code_challenge_methods_supported, ['S256'])
      assert.equal(doc.authorization_response_iss_parameter_supported, true)
      assert.deepEqual(doc.scopes_supported, ['openid', 'profile', 'email'])
    }

    const iconRes = await handleRequest(new Request(`${ISSUER}/dsbot-icon.svg`), env)
    assert.equal(iconRes.status, 200)
    assert.ok(iconRes.headers.get('content-type')?.includes('image/svg+xml'))
    const iconSvg = await iconRes.text()
    assert.ok(iconSvg.includes('#4D6BFE') && iconSvg.includes('dsb-whale-eyes'))
  } finally {
    env.DB.close()
  }
})

test('full confidential OAuth 2.0 + OIDC flow with Basic auth, PKCE, id_token, userinfo, and strict token isolation', async () => {
  resetRateLimits()
  const clientSecret = 'dsb_sec_partner+secret/with=chars123'
  const clientSecretHash = `sha256:${await sha256Hex(clientSecret)}`
  const redirectUri = 'https://partner.example/api/v1/auth/oauth/dsbot/callback?provider=dsbot'
  const env = await makeEnv({
    OAUTH_CLIENTS_JSON: JSON.stringify([{
      client_id: 'dsh-remote',
      client_secret_hash: clientSecretHash,
      name: 'DSH Remote <Prod>',
      redirect_uris: [redirectUri],
      allowed_scopes: ['openid', 'profile', 'email'],
      token_endpoint_auth_method: 'client_secret',
    }]),
  })
  const now = Date.parse('2026-12-05T08:00:00Z')
  const { verifier, challenge } = await pkcePair('partner-pkce-verifier-'.padEnd(50, 'a'))

  try {
    // 1. Start OAuth2 authorize (unauthenticated -> chooser page)
    const authUrl = `${ISSUER}/oauth2/authorize?response_type=code&client_id=dsh-remote`
      + `&redirect_uri=${encodeURIComponent(redirectUri)}`
      + `&scope=${encodeURIComponent('openid profile email')}`
      + `&state=st-partner-1&nonce=nonce-abc`
      + `&code_challenge=${challenge}&code_challenge_method=S256`
    const startRes = await handleRequest(new Request(authUrl), env, { nowMs: now })
    assert.equal(startRes.status, 200)
    assert.equal(startRes.headers.get('x-frame-options'), 'DENY')
    assert.equal(startRes.headers.get('cache-control'), 'no-store')
    assert.ok(startRes.headers.get('content-security-policy').includes("form-action 'self' https://partner.example"))
    const chooserHtml = await startRes.text()
    // Client name must be HTML-escaped
    assert.ok(chooserHtml.includes('DSH Remote &lt;Prod&gt;'))
    assert.ok(!chooserHtml.includes('DSH Remote <Prod>'))

    // 2. Upstream Google sign-in via /oauth2/login/google -> /oauth/google/callback
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(env, chooserHtml, {
      nowMs: now + 1_000,
      profile: {
        sub: 'g-idp-1',
        name: 'Bob Chen',
        email: 'bob@example.com',
        email_verified: true,
        picture: 'https://lh3.googleusercontent.com/a/bob',
      },
    })

    // 3. Resume /oauth2/authorize?tx=... with browser session -> consent page
    const consentRes = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 3_000 })
    assert.equal(consentRes.status, 200)
    assert.equal(consentRes.headers.get('referrer-policy'), 'same-origin')
    assert.ok(consentRes.headers.get('content-security-policy').includes("form-action 'self' https://partner.example"))
    const consentHtml = await consentRes.text()
    assert.ok(consentHtml.includes('Bob Chen'))
    assert.ok(consentHtml.includes('bob@example.com'))
    const txId = extractInputValue(consentHtml, 'tx')
    const csrfToken = extractInputValue(consentHtml, 'csrf_token')
    assert.ok(txId && csrfToken)

    // 4. Consent CSRF & session checks
    const badCsrf = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({ tx: txId, csrf_token: 'wrong-csrf', decision: 'allow' }),
    }), env, { nowMs: now + 4_000 })
    assert.equal(badCsrf.status, 403)

    const missingSession = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ tx: txId, csrf_token: csrfToken, decision: 'allow' }),
    }), env, { nowMs: now + 4_500 })
    assert.equal(missingSession.status, 403)

    // 5. Valid consent approval -> redirects to redirect_uri with code & state & preserved query params
    const allowRes = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: ISSUER,
        'sec-fetch-site': 'same-origin',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({ tx: txId, csrf_token: csrfToken, decision: 'allow' }),
    }), env, { nowMs: now + 5_000 })
    assert.equal(allowRes.status, 302)
    const cbTarget = new URL(allowRes.headers.get('location'))
    assert.equal(cbTarget.origin, 'https://partner.example')
    assert.equal(cbTarget.pathname, '/api/v1/auth/oauth/dsbot/callback')
    assert.equal(cbTarget.searchParams.get('provider'), 'dsbot')
    assert.equal(cbTarget.searchParams.get('state'), 'st-partner-1')
    assert.equal(cbTarget.searchParams.get('iss'), ISSUER)
    const authCode = cbTarget.searchParams.get('code')
    assert.ok(authCode && authCode.startsWith('dsbc_'))

    // Double-submit fails
    const doubleSubmit = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({ tx: txId, csrf_token: csrfToken, decision: 'allow' }),
    }), env, { nowMs: now + 5_500 })
    assert.equal(doubleSubmit.status, 400)

    // 6. Token exchange errors: bad secret, multiple auth methods, wrong verifier
    const badSecretRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('dsh-remote', 'wrong-secret-value-123'),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 6_000 })
    assert.equal(badSecretRes.status, 401)
    assert.equal((await badSecretRes.json()).error, 'invalid_client')
    assert.ok(badSecretRes.headers.get('www-authenticate')?.includes('Basic'))

    const dualAuthRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('dsh-remote', clientSecret),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: redirectUri,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 6_200 })
    assert.equal(dualAuthRes.status, 400)
    assert.equal((await dualAuthRes.json()).error, 'invalid_request')

    const badVerifierRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('dsh-remote', clientSecret),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: redirectUri,
        code_verifier: 'wrong-verifier-'.padEnd(50, 'z'),
      }),
    }), env, { nowMs: now + 6_500 })
    assert.equal(badVerifierRes.status, 400)
    assert.equal((await badVerifierRes.json()).error, 'invalid_grant')

    // 7. Valid token exchange
    const tokenRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('dsh-remote', clientSecret),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 7_000 })
    assert.equal(tokenRes.status, 200)
    assert.equal(tokenRes.headers.get('cache-control'), 'no-store')
    assert.equal(tokenRes.headers.get('pragma'), 'no-cache')
    const tokenPayload = await tokenRes.json()
    assert.equal(tokenPayload.token_type, 'Bearer')
    assert.equal(tokenPayload.scope, 'openid profile email')
    assert.ok(tokenPayload.access_token)
    assert.ok(tokenPayload.id_token)

    // Replaying authorization code is rejected
    const replayRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('dsh-remote', clientSecret),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 7_500 })
    assert.equal(replayRes.status, 400)
    assert.equal((await replayRes.json()).error, 'invalid_grant')

    // 8. Verify id_token via JWKS
    const jwks = await (await handleRequest(new Request(`${ISSUER}/.well-known/jwks.json`), env)).json()
    const idVerified = await verifyAccessToken(tokenPayload.id_token, jwks.keys, {
      issuer: ISSUER,
      audience: 'dsh-remote',
      expectedTyp: 'JWT',
      nowSec: Math.floor((now + 8_000) / 1000),
    })
    assert.equal(idVerified.ok, true)
    assert.equal(idVerified.claims.nonce, 'nonce-abc')
    assert.equal(idVerified.claims.name, 'Bob Chen')
    assert.equal(idVerified.claims.email, 'bob@example.com')
    assert.equal(idVerified.claims.email_verified, true)
    assert.equal(idVerified.claims.picture, 'https://lh3.googleusercontent.com/a/bob')
    assert.equal(typeof idVerified.claims.auth_time, 'number')

    // 9. GET and POST /oauth2/userinfo return standard OIDC claims
    for (const method of ['GET', 'POST']) {
      const uiRes = await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
        method,
        headers: { authorization: `Bearer ${tokenPayload.access_token}` },
      }), env, { nowMs: now + 9_000 })
      assert.equal(uiRes.status, 200)
      const ui = await uiRes.json()
      assert.equal(ui.sub, idVerified.claims.sub)
      assert.equal(ui.name, 'Bob Chen')
      assert.equal(ui.picture, 'https://lh3.googleusercontent.com/a/bob')
      assert.equal(ui.email, 'bob@example.com')
      assert.equal(ui.email_verified, true)
    }

    // 10. Strict token isolation:
    // (a) OAuth provider access_token must NOT work on first-party /v1/me or dsbot-cloud audience
    const leakToMe = await handleRequest(new Request(`${ISSUER}/v1/me`, {
      headers: { authorization: `Bearer ${tokenPayload.access_token}` },
    }), env, { nowMs: now + 10_000 })
    assert.equal(leakToMe.status, 401)

    const relayVerify = await verifyAccessToken(tokenPayload.access_token, jwks.keys, {
      issuer: ISSUER,
      audience: 'dsbot-cloud',
      nowSec: Math.floor((now + 10_000) / 1000),
    })
    assert.equal(relayVerify.ok, false)

    // (b) OIDC id_token must NOT work on /oauth2/userinfo
    const idTokenToUserInfo = await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tokenPayload.id_token}` },
    }), env, { nowMs: now + 10_000 })
    assert.equal(idTokenToUserInfo.status, 401)
    assert.ok(idTokenToUserInfo.headers.get('www-authenticate')?.includes('Bearer'))
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('public client enforces PKCE S256, rejects plain/missing PKCE, and client_secret_post works for confidential clients', async () => {
  resetRateLimits()
  const postSecret = 'post-only-client-secret-12345'
  const env = await makeEnv({
    OAUTH_CLIENTS_JSON: JSON.stringify([
      {
        client_id: 'public-cli',
        name: 'Public CLI',
        redirect_uris: ['http://127.0.0.1:43210/callback'],
        token_endpoint_auth_method: 'none',
        auto_approve: true,
      },
      {
        client_id: 'post-client',
        client_secret: postSecret,
        name: 'Post Client',
        redirect_uris: ['https://post.example/cb'],
        allowed_scopes: ['openid', 'profile'],
        token_endpoint_auth_method: 'client_secret_post',
        auto_approve: true,
      },
    ]),
  })
  const now = Date.parse('2026-12-05T09:00:00Z')
  const { verifier, challenge } = await pkcePair('public-client-pkce-'.padEnd(50, 'p'))

  try {
    // Public client without PKCE redirects with invalid_request
    const noPkce = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=public-cli&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&state=s1`,
    ), env, { nowMs: now })
    assert.equal(noPkce.status, 302)
    assert.equal(new URL(noPkce.headers.get('location')).searchParams.get('error'), 'invalid_request')

    // Public client with plain PKCE rejected
    const plainPkce = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=public-cli&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&code_challenge=${challenge}&code_challenge_method=plain`,
    ), env, { nowMs: now + 100 })
    assert.equal(plainPkce.status, 302)
    assert.equal(new URL(plainPkce.headers.get('location')).searchParams.get('error'), 'invalid_request')

    // Public client with S256 succeeds and auto-approves once signed in
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=public-cli&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&scope=openid&code_challenge=${challenge}&code_challenge_method=S256&state=s2`,
    ), env, { nowMs: now + 200 })
    assert.equal(startRes.status, 200)
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(env, await startRes.text(), {
      nowMs: now + 300,
      profile: { sub: 'g-pub-1', name: 'Carol', email: 'carol@example.com', email_verified: true },
    })

    const resumeRes = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 2_000 })
    assert.equal(resumeRes.status, 302)
    const code = new URL(resumeRes.headers.get('location')).searchParams.get('code')
    assert.ok(code)

    // Public client sending a secret via POST body is rejected with RFC 6749 §5.2 400 invalid_client
    const withSecret = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'public-cli',
        client_secret: 'unexpected-secret',
        code,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 3_000 })
    assert.equal(withSecret.status, 400)
    assert.equal((await withSecret.json()).error, 'invalid_client')

    // Valid public client exchange (openid-only scope -> userinfo returns ONLY sub)
    const pubTokRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'public-cli',
        code,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 3_500 })
    assert.equal(pubTokRes.status, 200)
    const pubTok = await pubTokRes.json()
    const uiRes = await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${pubTok.access_token}` },
    }), env, { nowMs: now + 4_000 })
    assert.equal(uiRes.status, 200)
    const ui = await uiRes.json()
    assert.deepEqual(Object.keys(ui), ['sub'])

    // Confidential client_secret_post client reuses browser session (auto_approve, no PKCE)
    // Disallowed scope 'email' is rejected
    const badScope = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=post-client&redirect_uri=${encodeURIComponent('https://post.example/cb')}&scope=openid%20email`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: now + 5_000 })
    assert.equal(badScope.status, 302)
    assert.equal(new URL(badScope.headers.get('location')).searchParams.get('error'), 'invalid_scope')

    const postAuth = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=post-client&redirect_uri=${encodeURIComponent('https://post.example/cb')}&scope=openid%20profile`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: now + 5_500 })
    assert.equal(postAuth.status, 302)
    const postCode = new URL(postAuth.headers.get('location')).searchParams.get('code')
    assert.ok(postCode)

    // Basic auth is rejected for client_secret_post-only client
    const basicRejected = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('post-client', postSecret),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: postCode,
        redirect_uri: 'https://post.example/cb',
      }),
    }), env, { nowMs: now + 6_000 })
    assert.equal(basicRejected.status, 401)

    // Unexpected code_verifier when no code_challenge was sent is rejected
    const unexpectedVerifier = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'post-client',
        client_secret: postSecret,
        code: postCode,
        redirect_uri: 'https://post.example/cb',
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 6_200 })
    assert.equal(unexpectedVerifier.status, 400)
    assert.equal((await unexpectedVerifier.json()).error, 'invalid_grant')

    // Valid client_secret_post exchange succeeds
    const postTokRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'post-client',
        client_secret: postSecret,
        code: postCode,
        redirect_uri: 'https://post.example/cb',
      }),
    }), env, { nowMs: now + 6_500 })
    assert.equal(postTokRes.status, 200)
    const postTok = await postTokRes.json()
    const postUi = await (await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${postTok.access_token}` },
    }), env, { nowMs: now + 7_000 })).json()
    assert.equal(postUi.name, 'Carol')
    assert.equal(postUi.email, undefined)
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('D1 oauth_clients overrides env config, supports instant disable, and handles prompt=none / login / consent', async () => {
  resetRateLimits()
  const dbSecret = 'db-client-secret-9876543210'
  const dbSecretHash = `sha256:${await sha256Hex(dbSecret)}`
  const now = Date.parse('2026-12-05T10:00:00Z')
  const nowIso = new Date(now).toISOString()

  const env = await makeEnv({
    OAUTH_CLIENTS_JSON: JSON.stringify([{
      client_id: 'db-partner',
      client_secret: 'env-fallback-secret-123456',
      name: 'Env Fallback',
      redirect_uris: ['https://db-partner.example/callback'],
      auto_approve: true,
    }]),
  })

  try {
    await env.DB.prepare(
      `INSERT INTO oauth_clients (
         client_id, client_secret_hash, name, redirect_uris, allowed_scopes,
         token_endpoint_auth_method, auto_approve, disabled_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).bind(
      'db-partner',
      dbSecretHash,
      'DB Partner App',
      JSON.stringify(['https://db-partner.example/callback']),
      'openid profile email',
      'client_secret',
      0,
      nowIso,
      nowIso,
    ).run()

    // prompt=none when logged out returns login_required
    const promptNoneOut = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=db-partner&redirect_uri=${encodeURIComponent('https://db-partner.example/callback')}&prompt=none&state=p1`,
    ), env, { nowMs: now })
    assert.equal(promptNoneOut.status, 302)
    assert.equal(new URL(promptNoneOut.headers.get('location')).searchParams.get('error'), 'login_required')

    // Sign in with Zhihu (nullable email -> email omitted in userinfo & id_token)
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=db-partner&redirect_uri=${encodeURIComponent('https://db-partner.example/callback')}&scope=openid%20profile%20email`,
    ), env, { nowMs: now + 100 })
    assert.equal(startRes.status, 200)
    const chooserHtml = await startRes.text()
    assert.ok(chooserHtml.includes('DB Partner App'))
    const zhihuHref = extractLoginHref(chooserHtml, 'zhihu')
    assert.ok(zhihuHref)

    const zStart = await handleRequest(new Request(`${ISSUER}${zhihuHref}`), env, { nowMs: now + 200 })
    const zTxCookie = extractCookieValue(zStart, '__Host-dsb_oauth_tx')
    const zState = new URL(zStart.headers.get('location')).searchParams.get('state')
    const zFetch = makeMockFetch({
      'https://oauth.zhihu.example/token': () => new Response(JSON.stringify({ data: { access_token: 'z-tok' } }), { status: 200 }),
      'https://oauth.zhihu.example/me': () => new Response(JSON.stringify({
        data: { uid: 'zh-idp-7', nickname: '知乎开发者', avatar_url: 'https://picx.zhimg.com/dev.jpg' },
      }), { status: 200 }),
    })
    const zCb = await handleRequest(new Request(
      `${ISSUER}/oauth/zhihu/callback?code=zc&state=${encodeURIComponent(zState)}`,
      { headers: { cookie: `__Host-dsb_oauth_tx=${zTxCookie}` } },
    ), env, { nowMs: now + 500, fetchFn: zFetch })
    const sessionCookie = extractCookieValue(zCb, '__Host-dsb_session')
    assert.ok(sessionCookie)

    // prompt=none when logged in on non-auto-approve client returns consent_required
    const promptNoneConsent = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=db-partner&redirect_uri=${encodeURIComponent('https://db-partner.example/callback')}&prompt=none&state=p2`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: now + 800 })
    assert.equal(promptNoneConsent.status, 302)
    assert.equal(new URL(promptNoneConsent.headers.get('location')).searchParams.get('error'), 'consent_required')

    // prompt=login shows chooser even when signed in
    const promptLogin = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=db-partner&redirect_uri=${encodeURIComponent('https://db-partner.example/callback')}&prompt=login`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: now + 900 })
    assert.equal(promptLogin.status, 200)
    assert.ok((await promptLogin.text()).includes('Sign in to DS Bot'))

    // Complete consent on original transaction -> exchange token -> verify nullable email is omitted
    const resumeRes = await handleRequest(new Request(zCb.headers.get('location'), {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 1_000 })
    const consentHtml = await resumeRes.text()
    const txId = extractInputValue(consentHtml, 'tx')
    const csrfToken = extractInputValue(consentHtml, 'csrf_token')
    const allowRes = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({ tx: txId, csrf_token: csrfToken, decision: 'allow' }),
    }), env, { nowMs: now + 1_200 })
    const code = new URL(allowRes.headers.get('location')).searchParams.get('code')

    const tokRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('db-partner', dbSecret),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'https://db-partner.example/callback',
      }),
    }), env, { nowMs: now + 1_500 })
    assert.equal(tokRes.status, 200)
    const tok = await tokRes.json()
    const uiRes = await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tok.access_token}` },
    }), env, { nowMs: now + 1_800 })
    assert.equal(uiRes.status, 200)
    const ui = await uiRes.json()
    assert.equal(ui.name, '知乎开发者')
    assert.equal('email' in ui, false)
    assert.equal('email_verified' in ui, false)

    // Disabling client in D1 overrides env fallback and immediately blocks /oauth2/userinfo & /oauth2/authorize
    await env.DB.prepare('UPDATE oauth_clients SET disabled_at = ? WHERE client_id = ?')
      .bind(new Date(now + 2_000).toISOString(), 'db-partner').run()

    const uiAfterDisable = await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tok.access_token}` },
    }), env, { nowMs: now + 2_100 })
    assert.equal(uiAfterDisable.status, 401)

    const authAfterDisable = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=db-partner&redirect_uri=${encodeURIComponent('https://db-partner.example/callback')}`,
    ), env, { nowMs: now + 2_200 })
    assert.equal(authAfterDisable.status, 400)
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('blocks open redirects, Login CSRF, duplicate params, consent deny, switch account, and /v1/logout all', async () => {
  resetRateLimits()
  const env = await makeEnv({
    OAUTH_CLIENTS_JSON: JSON.stringify([{
      client_id: 'sec-app',
      client_secret: 'sec-app-secret-0123456789',
      name: 'Sec App',
      redirect_uris: ['https://sec.example/callback'],
    }]),
  })
  const now = Date.parse('2026-12-05T11:00:00Z')

  try {
    // 1. Open redirect protection: unknown client or unregistered redirect_uri returns 400 HTML, NEVER 302
    const badClient = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=unknown&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`,
    ), env, { nowMs: now })
    assert.equal(badClient.status, 400)
    assert.equal(badClient.headers.get('location'), null)

    const badRedirect = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=sec-app&redirect_uri=${encodeURIComponent('https://sec.example/callback/evil')}`,
    ), env, { nowMs: now + 100 })
    assert.equal(badRedirect.status, 400)
    assert.equal(badRedirect.headers.get('location'), null)

    // 2. Duplicate query param rejected via redirect error
    const dupParam = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&response_type=token&client_id=sec-app&redirect_uri=${encodeURIComponent('https://sec.example/callback')}&state=st1`,
    ), env, { nowMs: now + 200 })
    assert.equal(dupParam.status, 302)
    assert.equal(new URL(dupParam.headers.get('location')).searchParams.get('error'), 'invalid_request')

    // 3. Duplicate form param on /oauth2/token rejected
    const dupBody = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('sec-app', 'sec-app-secret-0123456789'),
      },
      body: 'grant_type=authorization_code&grant_type=authorization_code&code=x&redirect_uri=https://sec.example/callback',
    }), env, { nowMs: now + 300 })
    assert.equal(dupBody.status, 400)

    // 4. Login CSRF defense: missing or wrong __Host-dsb_oauth_tx cookie rejects callback
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=sec-app&redirect_uri=${encodeURIComponent('https://sec.example/callback')}&state=csrf-test`,
    ), env, { nowMs: now + 400 })
    const chooserHtml = await startRes.text()
    const loginHref = extractLoginHref(chooserHtml, 'google')
    const loginRes = await handleRequest(new Request(`${ISSUER}${loginHref}`), env, { nowMs: now + 500 })
    const state = new URL(loginRes.headers.get('location')).searchParams.get('state')

    const csrfAttack = await handleRequest(new Request(
      `${ISSUER}/oauth/google/callback?code=attacker-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: '__Host-dsb_oauth_tx=wrong-cookie-value' } },
    ), env, { nowMs: now + 600 })
    assert.equal(csrfAttack.status, 400)
    assert.equal(extractCookieValue(csrfAttack, '__Host-dsb_session'), null)

    // 5. Cancel (deny) on chooser redirects with access_denied
    const cancelTx = extractInputValue(chooserHtml, 'tx')
    const cancelCsrf = extractInputValue(chooserHtml, 'csrf_token')
    const cancelRes = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ tx: cancelTx, csrf_token: cancelCsrf, decision: 'deny' }),
    }), env, { nowMs: now + 700 })
    assert.equal(cancelRes.status, 302)
    const cancelTarget = new URL(cancelRes.headers.get('location'))
    assert.equal(cancelTarget.searchParams.get('error'), 'access_denied')
    assert.equal(cancelTarget.searchParams.get('state'), 'csrf-test')

    // 6. Switch account clears session and returns to chooser
    const start2 = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=sec-app&redirect_uri=${encodeURIComponent('https://sec.example/callback')}`,
    ), env, { nowMs: now + 1_000 })
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(env, await start2.text(), {
      nowMs: now + 1_100,
      profile: { sub: 'g-sec-1', name: 'Dana', email: 'dana@example.com', email_verified: true },
    })
    const consentRes = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 2_500 })
    const consentHtml = await consentRes.text()
    const switchRes = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({
        tx: extractInputValue(consentHtml, 'tx'),
        csrf_token: extractInputValue(consentHtml, 'csrf_token'),
        decision: 'switch_account',
      }),
    }), env, { nowMs: now + 3_000 })
    assert.equal(switchRes.status, 302)
    assert.ok(getSetCookies(switchRes).some(c => c.startsWith('__Host-dsb_session=;') && c.includes('Max-Age=0')))
    // Old session cookie is revoked server-side even if replayed
    const afterSwitch = await handleRequest(new Request(switchRes.headers.get('location'), {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 3_500 })
    assert.equal(afterSwitch.status, 200)
    assert.ok((await afterSwitch.text()).includes('Sign in to DS Bot'))

    // 7. First-party /v1/oauth/google/start callback must NOT set __Host-dsb_session,
    // and /v1/logout { all: true } revokes active browser_sessions.
    const { verifier, challenge } = await pkcePair('first-party-verifier-'.padEnd(50, 'f'))
    const fpStart = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/google/start?client_type=desktop&redirect_uri=${encodeURIComponent('http://127.0.0.1:45150/callback')}&code_challenge=${challenge}&code_challenge_method=S256`,
    ), env, { nowMs: now + 4_000 })
    const fpState = new URL(fpStart.headers.get('location')).searchParams.get('state')
    const fpFetch = makeMockFetch({
      'https://oauth2.googleapis.com/token': () => new Response(JSON.stringify({ access_token: 'g-tok' }), { status: 200 }),
      'https://openidconnect.googleapis.com/v1/userinfo': () => new Response(JSON.stringify({
        sub: 'g-sec-1', name: 'Dana', email: 'dana@example.com', email_verified: true,
      }), { status: 200 }),
    })
    const fpCb = await handleRequest(new Request(
      `${ISSUER}/oauth/google/callback?code=fp-code&state=${encodeURIComponent(fpState)}`,
    ), env, { nowMs: now + 4_200, fetchFn: fpFetch })
    assert.equal(fpCb.status, 302)
    assert.equal(extractCookieValue(fpCb, '__Host-dsb_session'), null)
    const fpCode = new URL(fpCb.headers.get('location')).searchParams.get('code')
    const fpTok = await (await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: fpCode,
        redirect_uri: 'http://127.0.0.1:45150/callback',
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 4_500 })).json()

    // First-party dsbot-cloud token must NOT work on /oauth2/userinfo
    const fpToUserInfo = await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${fpTok.access_token}` },
    }), env, { nowMs: now + 4_600 })
    assert.equal(fpToUserInfo.status, 401)

    // Create a fresh IdP browser session for Dana, then revoke all via /v1/logout { all: true }
    const start3 = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=sec-app&redirect_uri=${encodeURIComponent('https://sec.example/callback')}`,
    ), env, { nowMs: now + 5_000 })
    const { sessionCookie: session2 } = await completeUpstreamGoogleLogin(env, await start3.text(), {
      nowMs: now + 5_100,
      profile: { sub: 'g-sec-1', name: 'Dana', email: 'dana@example.com', email_verified: true },
    })

    const logoutAll = await handleRequest(new Request(`${ISSUER}/v1/logout`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fpTok.access_token}`,
      },
      body: JSON.stringify({ all: true }),
    }), env, { nowMs: now + 7_000 })
    assert.equal(logoutAll.status, 200)

    const afterLogoutAll = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=sec-app&redirect_uri=${encodeURIComponent('https://sec.example/callback')}&prompt=none`,
      { headers: { cookie: `__Host-dsb_session=${session2}` } },
    ), env, { nowMs: now + 7_500 })
    assert.equal(afterLogoutAll.status, 302)
    assert.equal(new URL(afterLogoutAll.headers.get('location')).searchParams.get('error'), 'login_required')
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('rotates consent csrf_token on session binding so tx creator cannot forge consent POST', async () => {
  resetRateLimits()
  const env = await makeEnv({
    OAUTH_CLIENTS_JSON: JSON.stringify([{
      client_id: 'csrf-rotate-app',
      client_secret: 'csrf-rotate-secret-0123456789',
      name: 'CSRF Rotate App',
      redirect_uris: ['https://rotate.example/cb'],
    }]),
  })
  const now = Date.parse('2026-12-05T12:00:00Z')

  try {
    // Victim already has a valid browser session
    const victimStart = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=csrf-rotate-app&redirect_uri=${encodeURIComponent('https://rotate.example/cb')}`,
    ), env, { nowMs: now })
    const { sessionCookie: victimSession } = await completeUpstreamGoogleLogin(env, await victimStart.text(), {
      nowMs: now + 100,
      profile: { sub: 'g-victim-1', name: 'Victim', email: 'victim@example.com', email_verified: true },
    })

    // Attacker creates a fresh transaction and scrapes tx + pre-session csrf_token from chooser HTML
    const attackerStart = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=csrf-rotate-app&redirect_uri=${encodeURIComponent('https://rotate.example/cb')}&state=attacker-st`,
    ), env, { nowMs: now + 2_000 })
    assert.equal(attackerStart.status, 200)
    const attackerHtml = await attackerStart.text()
    const attackerTx = extractInputValue(attackerHtml, 'tx')
    const preBindCsrf = extractInputValue(attackerHtml, 'csrf_token')
    assert.ok(attackerTx && preBindCsrf)

    // Victim opens /oauth2/authorize?tx=<attackerTx> -> binds session AND rotates csrf_token
    const victimConsentRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?tx=${encodeURIComponent(attackerTx)}`,
      { headers: { cookie: `__Host-dsb_session=${victimSession}` } },
    ), env, { nowMs: now + 2_500 })
    assert.equal(victimConsentRes.status, 200)
    const victimConsentHtml = await victimConsentRes.text()
    const postBindCsrf = extractInputValue(victimConsentHtml, 'csrf_token')
    assert.ok(postBindCsrf)
    assert.notEqual(postBindCsrf, preBindCsrf, 'csrf_token must rotate when binding browser session')

    // Unauthenticated or foreign-session GET on bound tx must return 403 and NEVER leak postBindCsrf
    const unauthPeek = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?tx=${encodeURIComponent(attackerTx)}`,
    ), env, { nowMs: now + 2_520 })
    assert.equal(unauthPeek.status, 403)
    assert.ok(!(await unauthPeek.text()).includes(postBindCsrf))

    // Other signed-in user also cannot view, rebind, or restart upstream login on victim's bound tx
    const otherStart = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=csrf-rotate-app&redirect_uri=${encodeURIComponent('https://rotate.example/cb')}`,
    ), env, { nowMs: now + 2_530 })
    const { sessionCookie: otherSession } = await completeUpstreamGoogleLogin(env, await otherStart.text(), {
      nowMs: now + 2_540,
      profile: { sub: 'g-other-1', name: 'Other', email: 'other@example.com', email_verified: true },
    })

    const foreignPeek = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?tx=${encodeURIComponent(attackerTx)}`,
      { headers: { cookie: `__Host-dsb_session=${otherSession}` } },
    ), env, { nowMs: now + 2_550 })
    assert.equal(foreignPeek.status, 403)
    assert.ok(!(await foreignPeek.text()).includes(postBindCsrf))

    const hijackLogin = await handleRequest(new Request(
      `${ISSUER}/oauth2/login/google?tx=${encodeURIComponent(attackerTx)}`,
    ), env, { nowMs: now + 2_560 })
    assert.equal(hijackLogin.status, 403)

    // Cross-origin or cross-site POST to /oauth2/authorize is rejected even with valid csrf_token
    const crossOriginPost = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://evil.example',
        cookie: `__Host-dsb_session=${victimSession}`,
      },
      body: new URLSearchParams({ tx: attackerTx, csrf_token: postBindCsrf, decision: 'allow' }),
    }), env, { nowMs: now + 2_570 })
    assert.equal(crossOriginPost.status, 403)

    const crossSiteFetchPost = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'cross-site',
        cookie: `__Host-dsb_session=${victimSession}`,
      },
      body: new URLSearchParams({ tx: attackerTx, csrf_token: postBindCsrf, decision: 'allow' }),
    }), env, { nowMs: now + 2_580 })
    assert.equal(crossSiteFetchPost.status, 403)

    // Origin: null without Sec-Fetch-Site: same-origin (sandboxed/cross-site) stays rejected
    for (const badHeaders of [
      { origin: 'null' },
      { origin: 'null', 'sec-fetch-site': 'cross-site' },
      { origin: 'null', 'sec-fetch-site': 'none' },
    ]) {
      const nullOriginRejected = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...badHeaders,
          cookie: `__Host-dsb_session=${victimSession}`,
        },
        body: new URLSearchParams({ tx: attackerTx, csrf_token: postBindCsrf, decision: 'allow' }),
      }), env, { nowMs: now + 2_590 })
      assert.equal(nullOriginRejected.status, 403)
    }

    // Forged POST using pre-binding csrf_token is rejected with 403
    const forgedPost = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${victimSession}`,
      },
      body: new URLSearchParams({ tx: attackerTx, csrf_token: preBindCsrf, decision: 'allow' }),
    }), env, { nowMs: now + 2_600 })
    assert.equal(forgedPost.status, 403)

    // Genuine same-origin POST with Origin: null + Sec-Fetch-Site: same-origin (e.g. privacy/no-referrer) succeeds
    const genuinePost = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'null',
        'sec-fetch-site': 'same-origin',
        cookie: `__Host-dsb_session=${victimSession}`,
      },
      body: new URLSearchParams({ tx: attackerTx, csrf_token: postBindCsrf, decision: 'allow' }),
    }), env, { nowMs: now + 2_700 })
    assert.equal(genuinePost.status, 302)
    assert.ok(new URL(genuinePost.headers.get('location')).searchParams.get('code'))
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('blocks reserved first-party audience client_id and rejects id_token on /v1/me', async () => {
  resetRateLimits()
  const env = await makeEnv({
    OAUTH_CLIENTS_JSON: JSON.stringify([{
      client_id: 'dsbot-cloud',
      client_secret: 'collision-attempt-secret-12345',
      name: 'Reserved Collision',
      redirect_uris: ['https://evil.example/cb'],
    }]),
  })
  const now = Date.parse('2026-12-05T13:00:00Z')

  try {
    // Client using reserved AUTH_AUDIENCE as client_id must be rejected
    const res = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=dsbot-cloud&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`,
    ), env, { nowMs: now })
    assert.equal(res.status, 400)
    assert.equal(res.headers.get('location'), null)

    // Defense-in-depth: even a minted id_token with aud=dsbot-cloud & token_use=id_token is rejected by /v1/me
    const privateJwk = JSON.parse(env.AUTH_JWT_PRIVATE_JWK)
    const nowSec = Math.floor(now / 1000)
    const forgedIdToken = await signAccessToken(privateJwk, {
      iss: ISSUER,
      sub: 'usr_fake',
      aud: 'dsbot-cloud',
      token_use: 'id_token',
      iat: nowSec,
      exp: nowSec + 3600,
    }, { typ: 'JWT' })

    const meRes = await handleRequest(new Request(`${ISSUER}/v1/me`, {
      headers: { authorization: `Bearer ${forgedIdToken}` },
    }), env, { nowMs: now + 100 })
    assert.equal(meRes.status, 401)
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('concurrent upstream login clicks keep independent Login CSRF nonces, and upstream errors clean up tx', async () => {
  resetRateLimits()
  const env = await makeEnv({
    OAUTH_CLIENTS_JSON: JSON.stringify([{
      client_id: 'multi-tab-app',
      client_secret: 'multi-tab-secret-0123456789',
      name: 'Multi Tab App',
      redirect_uris: ['https://multitab.example/cb'],
    }]),
  })
  const now = Date.parse('2026-12-05T14:00:00Z')

  try {
    const start1 = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=multi-tab-app&redirect_uri=${encodeURIComponent('https://multitab.example/cb')}&state=t1`,
    ), env, { nowMs: now })
    const loginHref1 = extractLoginHref(await start1.text(), 'google')

    const start2 = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=multi-tab-app&redirect_uri=${encodeURIComponent('https://multitab.example/cb')}&state=t2`,
    ), env, { nowMs: now + 50 })
    const loginHref2 = extractLoginHref(await start2.text(), 'google')

    // Tab 1 starts upstream login -> gets cookie with nonce1
    const loginRes1 = await handleRequest(new Request(`${ISSUER}${loginHref1}`), env, { nowMs: now + 100 })
    const cookieAfter1 = extractCookieValue(loginRes1, '__Host-dsb_oauth_tx')
    const state1 = new URL(loginRes1.headers.get('location')).searchParams.get('state')

    // Tab 2 starts upstream login in same browser -> appends nonce2 without clobbering nonce1
    const loginRes2 = await handleRequest(new Request(`${ISSUER}${loginHref2}`, {
      headers: { cookie: `__Host-dsb_oauth_tx=${cookieAfter1}` },
    }), env, { nowMs: now + 200 })
    const cookieAfter2 = extractCookieValue(loginRes2, '__Host-dsb_oauth_tx')
    const state2 = new URL(loginRes2.headers.get('location')).searchParams.get('state')
    assert.ok(cookieAfter2.includes('.'), 'expected both nonces in cookie')

    // Tab 1 completes first -> succeeds AND preserves nonce2 in updated cookie
    const fetchFn = makeMockFetch({
      'https://oauth2.googleapis.com/token': () => new Response(JSON.stringify({ access_token: 'g-access' }), { status: 200 }),
      'https://openidconnect.googleapis.com/v1/userinfo': () => new Response(JSON.stringify({
        sub: 'g-multi-1', name: 'Multi', email: 'multi@example.com', email_verified: true,
      }), { status: 200 }),
    })
    const cb1 = await handleRequest(new Request(
      `${ISSUER}/oauth/google/callback?code=g1&state=${encodeURIComponent(state1)}`,
      { headers: { cookie: `__Host-dsb_oauth_tx=${cookieAfter2}` } },
    ), env, { nowMs: now + 300, fetchFn })
    assert.equal(cb1.status, 302)
    assert.ok(extractCookieValue(cb1, '__Host-dsb_session'))
    const cookieAfterCb1 = extractCookieValue(cb1, '__Host-dsb_oauth_tx')
    assert.ok(cookieAfterCb1 && !cookieAfterCb1.includes('.'), 'expected remaining second nonce')

    // Tab 2 returns upstream access_denied -> redirects error=access_denied, clears cookie, cleans tx
    const cb2 = await handleRequest(new Request(
      `${ISSUER}/oauth/google/callback?error=access_denied&state=${encodeURIComponent(state2)}`,
      { headers: { cookie: `__Host-dsb_oauth_tx=${cookieAfterCb1}` } },
    ), env, { nowMs: now + 400 })
    assert.equal(cb2.status, 302)
    const errUrl = new URL(cb2.headers.get('location'))
    assert.equal(errUrl.searchParams.get('error'), 'access_denied')
    assert.equal(errUrl.searchParams.get('state'), 't2')
    assert.ok(getSetCookies(cb2).some(c => c.startsWith('__Host-dsb_oauth_tx=;') && c.includes('Max-Age=0')))
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('validates RFC 6749 response_type/prompt error codes and enforces single-winner concurrent code exchange', async () => {
  resetRateLimits()
  const testCredential = `race-code-fixture-${'0'.repeat(10)}`
  const baseEnv = await makeEnv({
    OAUTH_CLIENTS_JSON: JSON.stringify([{
      client_id: 'race-client',
      client_secret: testCredential,
      name: 'Race Client',
      redirect_uris: ['https://race.example/cb'],
      auto_approve: true,
    }]),
  })
  const now = Date.parse('2026-12-05T15:00:00Z')

  try {
    // Missing response_type -> invalid_request (RFC 6749 §4.1.2.1)
    const missingRt = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?client_id=race-client&redirect_uri=${encodeURIComponent('https://race.example/cb')}&state=m1`,
    ), baseEnv, { nowMs: now })
    assert.equal(missingRt.status, 302)
    assert.equal(new URL(missingRt.headers.get('location')).searchParams.get('error'), 'invalid_request')

    // Unsupported response_type -> unsupported_response_type
    const badRt = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=token&client_id=race-client&redirect_uri=${encodeURIComponent('https://race.example/cb')}&state=m2`,
    ), baseEnv, { nowMs: now + 50 })
    assert.equal(badRt.status, 302)
    assert.equal(new URL(badRt.headers.get('location')).searchParams.get('error'), 'unsupported_response_type')

    // Invalid prompt -> invalid_request
    const badPrompt = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=race-client&redirect_uri=${encodeURIComponent('https://race.example/cb')}&prompt=bogus&state=m3`,
    ), baseEnv, { nowMs: now + 100 })
    assert.equal(badPrompt.status, 302)
    assert.equal(new URL(badPrompt.headers.get('location')).searchParams.get('error'), 'invalid_request')

    // Mint one authorization code
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=race-client&redirect_uri=${encodeURIComponent('https://race.example/cb')}`,
    ), baseEnv, { nowMs: now + 200 })
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(baseEnv, await startRes.text(), {
      nowMs: now + 300,
      profile: { sub: 'g-race-code', name: 'Racer', email: 'racer@example.com', email_verified: true },
    })
    const codeRes = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), baseEnv, { nowMs: now + 1_500 })
    const code = new URL(codeRes.headers.get('location')).searchParams.get('code')
    assert.ok(code)

    // Interleave two concurrent /oauth2/token calls right after SELECT oauth_codes, before UPDATE used_at
    let paused = false
    let hitPause
    let releaseFirst
    const reachedPause = new Promise(resolve => { hitPause = resolve })
    const allowUpdate = new Promise(resolve => { releaseFirst = resolve })

    const racingDb = {
      prepare(sql) {
        const inner = baseEnv.DB.prepare(sql)
        return {
          bind(...args) {
            const bound = inner.bind(...args)
            return {
              run: () => bound.run(),
              async first() {
                const res = await bound.first()
                if (!paused && sql.includes('FROM oauth_codes')) {
                  paused = true
                  hitPause()
                  await allowUpdate
                }
                return res
              },
              all: () => bound.all(),
            }
          },
        }
      },
    }

    const makeTokenReq = () => new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('race-client', testCredential),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'https://race.example/cb',
      }),
    })

    const firstExchange = handleRequest(makeTokenReq(), { ...baseEnv, DB: racingDb }, { nowMs: now + 2_000 })
    await reachedPause
    const secondExchange = await handleRequest(makeTokenReq(), baseEnv, { nowMs: now + 2_010 })
    releaseFirst()
    const firstResult = await firstExchange

    assert.equal(secondExchange.status, 200)
    assert.equal(firstResult.status, 400)
    assert.equal((await firstResult.json()).error, 'invalid_grant')
  } finally {
    resetRateLimits()
    baseEnv.DB.close()
  }
})

test('supports OIDC prompt=login consent, live userinfo scope narrowing, and pre-migration /v1/logout compatibility', async () => {
  resetRateLimits()
  const testCredential = `combo-prompt-fixture-${'0'.repeat(10)}`
  const secretHash = `sha256:${await sha256Hex(testCredential)}`
  const now = Date.parse('2026-12-05T16:00:00Z')
  const nowIso = new Date(now).toISOString()
  const env = await makeEnv()

  try {
    await env.DB.prepare(
      `INSERT INTO oauth_clients (
         client_id, client_secret_hash, name, redirect_uris, allowed_scopes,
         token_endpoint_auth_method, auto_approve, disabled_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).bind(
      'combo-app',
      secretHash,
      'Combo App',
      JSON.stringify(['https://combo.example/cb']),
      'openid profile email',
      'client_secret',
      1,
      nowIso,
      nowIso,
    ).run()

    // prompt=none login is rejected per OIDC Core 1.0 §3.1.2.1
    const badCombo = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=combo-app&redirect_uri=${encodeURIComponent('https://combo.example/cb')}&prompt=${encodeURIComponent('none login')}&state=c0`,
    ), env, { nowMs: now })
    assert.equal(badCombo.status, 302)
    assert.equal(new URL(badCombo.headers.get('location')).searchParams.get('error'), 'invalid_request')

    // prompt=login consent forces upstream login AND still shows consent even with auto_approve=1
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=combo-app&redirect_uri=${encodeURIComponent('https://combo.example/cb')}&scope=${encodeURIComponent('openid profile email')}&prompt=${encodeURIComponent('login consent')}&state=c1`,
    ), env, { nowMs: now + 100 })
    assert.equal(startRes.status, 200)
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(env, await startRes.text(), {
      nowMs: now + 200,
      profile: { sub: 'g-combo-1', name: 'Eve', email: 'eve@example.com', email_verified: true },
    })

    // Resume must show consent page (NOT silently auto-approve) because "consent" was preserved
    const consentRes = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 1_500 })
    assert.equal(consentRes.status, 200)
    const consentHtml = await consentRes.text()
    assert.ok(consentHtml.includes('Authorize Combo App'))

    const allowRes = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({
        tx: extractInputValue(consentHtml, 'tx'),
        csrf_token: extractInputValue(consentHtml, 'csrf_token'),
        decision: 'allow',
      }),
    }), env, { nowMs: now + 1_600 })
    const code = new URL(allowRes.headers.get('location')).searchParams.get('code')
    const tokRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('combo-app', testCredential),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'https://combo.example/cb',
      }),
    }), env, { nowMs: now + 1_800 })
    const tok = await tokRes.json()

    // Narrow client's allowed_scopes in D1 -> /oauth2/userinfo immediately drops email
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
      .bind('openid profile', 'combo-app').run()
    const uiRes = await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tok.access_token}` },
    }), env, { nowMs: now + 2_000 })
    assert.equal(uiRes.status, 200)
    const ui = await uiRes.json()
    assert.equal(ui.name, 'Eve')
    assert.equal('email' in ui, false)

    // Pre-migration D1 compatibility: /v1/logout { all: true } must succeed even if browser_sessions table is absent
    await env.DB.prepare('DROP TABLE oauth_transactions').bind().run()
    await env.DB.prepare('DROP TABLE browser_sessions').bind().run()
    const privateJwk = JSON.parse(env.AUTH_JWT_PRIVATE_JWK)
    const nowSec = Math.floor((now + 2_500) / 1000)
    const firstPartyJwt = await signAccessToken(privateJwk, {
      iss: ISSUER,
      sub: ui.sub,
      aud: 'dsbot-cloud',
      iat: nowSec,
      nbf: nowSec,
      exp: nowSec + 900,
      jti: 'at_premig',
    })
    const logoutRes = await handleRequest(new Request(`${ISSUER}/v1/logout`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${firstPartyJwt}`,
      },
      body: JSON.stringify({ all: true }),
    }), env, { nowMs: now + 2_500 })
    assert.equal(logoutRes.status, 200)
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('token exchange fails closed when admin narrows scopes, swaps redirect_uris, or disables client after code issuance', async () => {
  resetRateLimits()
  const testCredential = `toctou-token-fixture-${'0'.repeat(10)}`
  const secretHash = `sha256:${await sha256Hex(testCredential)}`
  const now = Date.parse('2026-12-05T17:00:00Z')
  const nowIso = new Date(now).toISOString()
  const redirectUri = 'https://toctou.example/cb'
  const env = await makeEnv()

  const insertClient = async () => env.DB.prepare(
    `INSERT INTO oauth_clients (
       client_id, client_secret_hash, name, redirect_uris, allowed_scopes,
       token_endpoint_auth_method, auto_approve, disabled_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).bind(
    'toctou-app',
    secretHash,
    'TOCTOU App',
    JSON.stringify([redirectUri]),
    'openid profile email',
    'client_secret',
    1,
    nowIso,
    nowIso,
  ).run()

  const authorizeForCode = async (sessionCookie, scope, atMs) => {
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=toctou-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scope)}`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: atMs })
    assert.equal(startRes.status, 302)
    const target = new URL(startRes.headers.get('location'))
    assert.equal(target.searchParams.get('error'), null)
    const code = target.searchParams.get('code')
    assert.ok(code && code.startsWith('dsbc_'))
    return code
  }

  const exchangeCode = (code, atMs) => handleRequest(new Request(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: basicHeader('toctou-app', testCredential),
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }),
  }), env, { nowMs: atMs })

  try {
    await insertClient()

    // Sign in once; auto_approve=1 client issues codes directly from /oauth2/authorize
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=toctou-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile email')}`,
    ), env, { nowMs: now })
    assert.equal(startRes.status, 200)
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(env, await startRes.text(), {
      nowMs: now + 100,
      profile: { sub: 'g-toctou-1', name: 'Toctou', email: 'toctou@example.com', email_verified: true },
    })
    const firstCodeRes = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 500 })
    assert.equal(firstCodeRes.status, 302)
    const revokedCode = new URL(firstCodeRes.headers.get('location')).searchParams.get('code')
    assert.ok(revokedCode, 'expected authorization code granting openid profile email')

    // 1. Admin narrows allowed_scopes (drops email) AFTER the code was issued.
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
      .bind('openid profile', 'toctou-app').run()

    //    Token exchange must fail closed and must NEVER mint the revoked email claim.
    const narrowed = await exchangeCode(revokedCode, now + 1_000)
    assert.equal(narrowed.status, 400)
    const narrowedBody = await narrowed.json()
    assert.equal(narrowedBody.error, 'invalid_grant')
    assert.equal('access_token' in narrowedBody, false)
    assert.equal('id_token' in narrowedBody, false)

    //    The grant is consumed atomically: even if the admin restores the scope afterward,
    //    replaying the same code can never mint tokens.
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
      .bind('openid profile email', 'toctou-app').run()
    const replay = await exchangeCode(revokedCode, now + 1_100)
    assert.equal(replay.status, 400)
    const replayBody = await replay.json()
    assert.equal(replayBody.error, 'invalid_grant')
    assert.equal('access_token' in replayBody, false)
    assert.equal('id_token' in replayBody, false)

    //    Re-apply narrowed policy for the fresh narrowed-scope authorization check.
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
      .bind('openid profile', 'toctou-app').run()

    //    Fresh authorization for the narrowed scopes still succeeds end to end.
    const goodCode = await authorizeForCode(sessionCookie, 'openid profile', now + 1_500)
    const goodTok = await exchangeCode(goodCode, now + 2_000)
    assert.equal(goodTok.status, 200)
    const goodTokBody = await goodTok.json()
    assert.equal(goodTokBody.scope, 'openid profile')
    assert.ok(goodTokBody.access_token)
    assert.ok(goodTokBody.id_token)
    const jwks = await (await handleRequest(new Request(`${ISSUER}/.well-known/jwks.json`), env)).json()
    const goodId = await verifyAccessToken(goodTokBody.id_token, jwks.keys, {
      issuer: ISSUER,
      audience: 'toctou-app',
      expectedTyp: 'JWT',
      nowSec: Math.floor((now + 2_100) / 1000),
    })
    assert.equal(goodId.ok, true)
    assert.equal('email' in goodId.claims, false)
    const goodUi = await handleRequest(new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${goodTokBody.access_token}` },
    }), env, { nowMs: now + 2_200 })
    assert.equal(goodUi.status, 200)
    assert.equal((await goodUi.json()).name, 'Toctou')

    // 2. Admin swaps registered redirect_uris so the original URI no longer matches.
    //    Exchanging a code bound to the stale redirect_uri must fail closed (RFC 6749 §4.1.3
    //    validates against the registered redirection URI, which is read at exchange time).
    const uriCode = await authorizeForCode(sessionCookie, 'openid profile', now + 2_500)
    await env.DB.prepare('UPDATE oauth_clients SET redirect_uris = ? WHERE client_id = ?')
      .bind(JSON.stringify(['https://toctou.example/other-cb']), 'toctou-app').run()
    const uriRejected = await exchangeCode(uriCode, now + 3_000)
    assert.equal(uriRejected.status, 400)
    const uriRejectedBody = await uriRejected.json()
    assert.equal(uriRejectedBody.error, 'invalid_grant')
    assert.equal('access_token' in uriRejectedBody, false)
    assert.equal('id_token' in uriRejectedBody, false)

    // 3. Admin disables the client entirely after issuance -> invalid_client at exchange time.
    await env.DB.prepare('UPDATE oauth_clients SET redirect_uris = ? WHERE client_id = ?')
      .bind(JSON.stringify([redirectUri]), 'toctou-app').run()
    const disabledCode = await authorizeForCode(sessionCookie, 'openid profile', now + 3_500)
    await env.DB.prepare('UPDATE oauth_clients SET disabled_at = ? WHERE client_id = ?')
      .bind(new Date(now + 4_000).toISOString(), 'toctou-app').run()
    const disabledExchange = await exchangeCode(disabledCode, now + 4_100)
    assert.equal(disabledExchange.status, 401)
    assert.equal((await disabledExchange.json()).error, 'invalid_client')
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('consent approval fails closed with invalid_scope when admin narrows scopes while consent is pending', async () => {
  resetRateLimits()
  const testCredential = `toctou-consent-fixture-${'0'.repeat(10)}`
  const secretHash = `sha256:${await sha256Hex(testCredential)}`
  const now = Date.parse('2026-12-05T18:00:00Z')
  const nowIso = new Date(now).toISOString()
  const redirectUri = 'https://consent-drift.example/cb'
  const env = await makeEnv()

  try {
    await env.DB.prepare(
      `INSERT INTO oauth_clients (
         client_id, client_secret_hash, name, redirect_uris, allowed_scopes,
         token_endpoint_auth_method, auto_approve, disabled_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).bind(
      'consent-drift-app',
      secretHash,
      'Consent Drift App',
      JSON.stringify([redirectUri]),
      'openid profile email',
      'client_secret',
      0,
      nowIso,
      nowIso,
    ).run()

    // Sign in and land on the consent page asking for openid profile email
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=consent-drift-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile email')}&state=drift-1`,
    ), env, { nowMs: now })
    assert.equal(startRes.status, 200)
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(env, await startRes.text(), {
      nowMs: now + 100,
      profile: { sub: 'g-drift-1', name: 'Drift', email: 'drift@example.com', email_verified: true },
    })
    const consentRes = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 500 })
    assert.equal(consentRes.status, 200)
    const consentHtml = await consentRes.text()
    const txId = extractInputValue(consentHtml, 'tx')
    const csrfToken = extractInputValue(consentHtml, 'csrf_token')
    assert.ok(txId && csrfToken)

    // Admin drops the email scope while the user is still reading the consent page.
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
      .bind('openid profile', 'consent-drift-app').run()

    // Approving the stale consent must NOT issue a code: redirect error=invalid_scope instead.
    const allowRes = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({ tx: txId, csrf_token: csrfToken, decision: 'allow' }),
    }), env, { nowMs: now + 1_000 })
    assert.equal(allowRes.status, 302)
    const errTarget = new URL(allowRes.headers.get('location'))
    assert.equal(errTarget.origin, 'https://consent-drift.example')
    assert.equal(errTarget.searchParams.get('error'), 'invalid_scope')
    assert.equal(errTarget.searchParams.get('state'), 'drift-1')
    assert.equal(errTarget.searchParams.get('code'), null)
    const leftoverCodes = await env.DB.prepare('SELECT code_hash FROM oauth_codes').bind().all()
    assert.equal(leftoverCodes.results.length, 0, 'no authorization code may be issued for revoked scopes')

    // Control: restore scopes and restart authorization -> the normal consent path still works.
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
      .bind('openid profile email', 'consent-drift-app').run()
    const restartRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=consent-drift-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile email')}`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: now + 1_500 })
    assert.equal(restartRes.status, 200)
    const restartHtml = await restartRes.text()
    const allow2 = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({
        tx: extractInputValue(restartHtml, 'tx'),
        csrf_token: extractInputValue(restartHtml, 'csrf_token'),
        decision: 'allow',
      }),
    }), env, { nowMs: now + 2_000 })
    assert.equal(allow2.status, 302)
    const okCode = new URL(allow2.headers.get('location')).searchParams.get('code')
    assert.ok(okCode, 'expected consent approval to issue a code once scopes are allowed again')
    const tokRes = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('consent-drift-app', testCredential),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: okCode,
        redirect_uri: redirectUri,
      }),
    }), env, { nowMs: now + 2_500 })
    assert.equal(tokRes.status, 200)
    assert.equal((await tokRes.json()).scope, 'openid profile email')
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('resumed authorization fails closed with invalid_scope when scopes were narrowed before login completed', async () => {
  resetRateLimits()
  const testCredential = `toctou-resume-fixture-${'0'.repeat(10)}`
  const secretHash = `sha256:${await sha256Hex(testCredential)}`
  const now = Date.parse('2026-12-05T19:00:00Z')
  const nowIso = new Date(now).toISOString()
  const redirectUri = 'https://resume-drift.example/cb'
  const env = await makeEnv()

  try {
    await env.DB.prepare(
      `INSERT INTO oauth_clients (
         client_id, client_secret_hash, name, redirect_uris, allowed_scopes,
         token_endpoint_auth_method, auto_approve, disabled_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).bind(
      'resume-drift-app',
      secretHash,
      'Resume Drift App',
      JSON.stringify([redirectUri]),
      'openid profile email',
      'client_secret',
      1,
      nowIso,
      nowIso,
    ).run()

    // Start authorization for openid profile email, then narrow scopes BEFORE login completes.
    const startRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=resume-drift-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile email')}&state=resume-1`,
    ), env, { nowMs: now })
    assert.equal(startRes.status, 200)
    const chooserHtml = await startRes.text()
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
      .bind('openid profile', 'resume-drift-app').run()

    // Complete upstream login; resuming the transaction must fail closed instead of
    // auto-approving (or showing consent for) scopes that can no longer be granted.
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(env, chooserHtml, {
      nowMs: now + 100,
      profile: { sub: 'g-resume-1', name: 'Resume', email: 'resume@example.com', email_verified: true },
    })
    const resumeRes = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 500 })
    assert.equal(resumeRes.status, 302)
    const errTarget = new URL(resumeRes.headers.get('location'))
    assert.equal(errTarget.origin, 'https://resume-drift.example')
    assert.equal(errTarget.searchParams.get('error'), 'invalid_scope')
    assert.equal(errTarget.searchParams.get('state'), 'resume-1')
    assert.equal(errTarget.searchParams.get('code'), null)

    // The transaction is invalidated: resuming it again returns an error page, never a code.
    const replayResume = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 600 })
    assert.equal(replayResume.status, 400)
    assert.equal(replayResume.headers.get('location'), null)
    const leftoverCodes = await env.DB.prepare('SELECT code_hash FROM oauth_codes').bind().all()
    assert.equal(leftoverCodes.results.length, 0)
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('token exchange re-reads client config after atomic consumption, empty allowed_scopes fails closed, and resume/consent never leak state or redirect to revoked callbacks', async () => {
  resetRateLimits()
  const testCredential = `toctou-r2-fixture-${'0'.repeat(14)}`
  const secretHash = `sha256:${await sha256Hex(testCredential)}`
  const now = Date.parse('2026-12-05T20:00:00Z')
  const nowIso = new Date(now).toISOString()
  const redirectUri = 'https://r2-guard.example/cb'
  const env = await makeEnv()

  try {
    await env.DB.prepare(
      `INSERT INTO oauth_clients (
         client_id, client_secret_hash, name, redirect_uris, allowed_scopes,
         token_endpoint_auth_method, auto_approve, disabled_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).bind(
      'r2-guard-app',
      secretHash,
      'R2 Guard App',
      JSON.stringify([redirectUri]),
      'openid profile email',
      'client_secret',
      0,
      nowIso,
      nowIso,
    ).run()

    // 1. Explicit empty allowed_scopes string must fail closed (never expand to all scopes).
    await env.DB.prepare(
      `INSERT INTO oauth_clients (
         client_id, client_secret_hash, name, redirect_uris, allowed_scopes,
         token_endpoint_auth_method, auto_approve, disabled_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).bind(
      'empty-scope-app',
      secretHash,
      'Empty Scope App',
      JSON.stringify([redirectUri]),
      '',
      'client_secret',
      1,
      nowIso,
      nowIso,
    ).run()
    const emptyScopeRes = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=empty-scope-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=openid`,
    ), env, { nowMs: now })
    assert.equal(emptyScopeRes.status, 400)
    assert.equal(emptyScopeRes.headers.get('location'), null)

    // 2. Session ownership check on resume GET happens BEFORE invalid_scope delete/redirect.
    const start1 = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=r2-guard-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile email')}&state=secret-state-1`,
    ), env, { nowMs: now + 10 })
    const { sessionCookie, resumeUrl } = await completeUpstreamGoogleLogin(env, await start1.text(), {
      nowMs: now + 100,
      profile: { sub: 'g-r2-1', name: 'R2', email: 'r2@example.com', email_verified: true },
    })
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
      .bind('openid profile', 'r2-guard-app').run()

    // Unauthenticated / wrong-session caller must get 403 invalid_session without leaking state or deleting tx.
    const wrongSessionRes = await handleRequest(new Request(resumeUrl), env, { nowMs: now + 200 })
    assert.equal(wrongSessionRes.status, 403)
    assert.equal(wrongSessionRes.headers.get('location'), null)
    const wrongBody = await wrongSessionRes.text()
    assert.equal(wrongBody.includes('secret-state-1'), false)
    const txIdFromResume = new URL(resumeUrl).searchParams.get('tx')
    const txStillPresent = await env.DB.prepare('SELECT id FROM oauth_transactions WHERE id = ?')
      .bind(txIdFromResume).first()
    assert.ok(txStillPresent, 'wrong-session resume must not delete the bound transaction')

    // Now revoke redirect_uri simultaneously with narrowed scope -> owning session gets local 400, no Location.
    await env.DB.prepare('UPDATE oauth_clients SET redirect_uris = ? WHERE client_id = ?')
      .bind(JSON.stringify(['https://r2-guard.example/other-cb']), 'r2-guard-app').run()
    const bothRevokedResume = await handleRequest(new Request(resumeUrl, {
      headers: { cookie: `__Host-dsb_session=${sessionCookie}` },
    }), env, { nowMs: now + 300 })
    assert.equal(bothRevokedResume.status, 400)
    assert.equal(bothRevokedResume.headers.get('location'), null)

    // 3. Consent POST with BOTH scope narrowed AND redirect_uri revoked -> local 400, no Location.
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ?, redirect_uris = ? WHERE client_id = ?')
      .bind('openid profile email', JSON.stringify([redirectUri]), 'r2-guard-app').run()
    const start2 = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=r2-guard-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile email')}&state=consent-both-1`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: now + 400 })
    assert.equal(start2.status, 200)
    const consentHtml = await start2.text()
    const txId = extractInputValue(consentHtml, 'tx')
    const csrfToken = extractInputValue(consentHtml, 'csrf_token')
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ?, redirect_uris = ? WHERE client_id = ?')
      .bind('openid profile', JSON.stringify(['https://r2-guard.example/other-cb']), 'r2-guard-app').run()
    const bothRevokedPost = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({ tx: txId, csrf_token: csrfToken, decision: 'allow' }),
    }), env, { nowMs: now + 500 })
    assert.equal(bothRevokedPost.status, 400)
    assert.equal(bothRevokedPost.headers.get('location'), null)

    // 4. Mid-request revocation AFTER post-consumption check (during loadUserSummary) on /oauth2/token.
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ?, redirect_uris = ? WHERE client_id = ?')
      .bind('openid profile email', JSON.stringify([redirectUri]), 'r2-guard-app').run()
    const start3 = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=r2-guard-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile email')}`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: now + 600 })
    const cHtml3 = await start3.text()
    const allow3 = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({
        tx: extractInputValue(cHtml3, 'tx'),
        csrf_token: extractInputValue(cHtml3, 'csrf_token'),
        decision: 'allow',
      }),
    }), env, { nowMs: now + 700 })
    assert.equal(allow3.status, 302)
    const inflightCode = new URL(allow3.headers.get('location')).searchParams.get('code')
    assert.ok(inflightCode)

    const origPrepare = env.DB.prepare.bind(env.DB)
    let injectedToken = false
    env.DB.prepare = (sql) => {
      const stmt = origPrepare(sql)
      if (!injectedToken && sql.includes('FROM users')) {
        const origBind = stmt.bind.bind(stmt)
        stmt.bind = (...args) => {
          const bound = origBind(...args)
          const origFirst = bound.first.bind(bound)
          bound.first = async () => {
            const res = await origFirst()
            injectedToken = true
            // Admin narrows allowed_scopes AFTER post-consume client read & user load.
            await origPrepare('UPDATE oauth_clients SET allowed_scopes = ? WHERE client_id = ?')
              .bind('openid profile', 'r2-guard-app').run()
            return res
          }
          return bound
        }
      }
      return stmt
    }

    const inflightTok = await handleRequest(new Request(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: basicHeader('r2-guard-app', testCredential),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: inflightCode,
        redirect_uri: redirectUri,
      }),
    }), env, { nowMs: now + 800 })
    env.DB.prepare = origPrepare
    assert.equal(injectedToken, true)
    assert.equal(inflightTok.status, 400)
    const inflightBody = await inflightTok.json()
    assert.equal(inflightBody.error, 'invalid_grant')
    assert.equal('access_token' in inflightBody, false)
    assert.equal('id_token' in inflightBody, false)

    // 5. Mid-request redirect_uri revocation AFTER issueOAuthCode during consent POST -> local 400, no Location, code deleted.
    await env.DB.prepare('UPDATE oauth_clients SET allowed_scopes = ?, redirect_uris = ? WHERE client_id = ?')
      .bind('openid profile email', JSON.stringify([redirectUri]), 'r2-guard-app').run()
    const start4 = await handleRequest(new Request(
      `${ISSUER}/oauth2/authorize?response_type=code&client_id=r2-guard-app&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile')}`,
      { headers: { cookie: `__Host-dsb_session=${sessionCookie}` } },
    ), env, { nowMs: now + 900 })
    const cHtml4 = await start4.text()
    let injectedRedirect = false
    env.DB.prepare = (sql) => {
      const stmt = origPrepare(sql)
      if (!injectedRedirect && sql.includes('INSERT INTO oauth_codes')) {
        const origBind = stmt.bind.bind(stmt)
        stmt.bind = (...args) => {
          const bound = origBind(...args)
          const origRun = bound.run.bind(bound)
          bound.run = async () => {
            const res = await origRun()
            injectedRedirect = true
            await origPrepare('UPDATE oauth_clients SET redirect_uris = ? WHERE client_id = ?')
              .bind(JSON.stringify(['https://r2-guard.example/other-cb']), 'r2-guard-app').run()
            return res
          }
          return bound
        }
      }
      return stmt
    }
    const midRevokePost = await handleRequest(new Request(`${ISSUER}/oauth2/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-dsb_session=${sessionCookie}`,
      },
      body: new URLSearchParams({
        tx: extractInputValue(cHtml4, 'tx'),
        csrf_token: extractInputValue(cHtml4, 'csrf_token'),
        decision: 'allow',
      }),
    }), env, { nowMs: now + 1_000 })
    env.DB.prepare = origPrepare
    assert.equal(injectedRedirect, true)
    assert.equal(midRevokePost.status, 400)
    assert.equal(midRevokePost.headers.get('location'), null)
    const unconsumed = await env.DB.prepare('SELECT code_hash FROM oauth_codes WHERE used_at IS NULL').bind().all()
    assert.equal(unconsumed.results.length, 0, 'code issued before mid-request redirect_uri revocation must be deleted')
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})
