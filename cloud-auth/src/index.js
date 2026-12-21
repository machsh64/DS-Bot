// DS Bot Cloud Auth Worker (Cloudflare Workers + D1).
// Issues stateless Ed25519 (EdDSA) JWT access tokens and rotating refresh tokens
// for Google, GitHub, and Zhihu OAuth 2.0 sign-in across desktop, mobile, and web remote.

import {
  parseSigningConfig,
  randomToken,
  sha256Hex,
  signAccessToken,
  verifyAccessToken,
  verifyPkceS256,
} from './crypto.js'
import {
  DSBOT_FAVICON_SVG,
  htmlResponse,
  preferredLang,
  renderErrorPage,
  renderMobileHandoffPage,
} from './oauth-pages.js'
import {
  DEVICE_GRANT_TYPE,
  handleDeviceOAuthCallback,
  handleDeviceStart,
  handleDeviceTokenExchange,
  handleDeviceVerifyGet,
  handleDeviceVerifyPost,
  revokeUserDeviceSessions,
} from './device-auth.js'
import {
  handleOAuth2AuthorizeGet,
  handleOAuth2AuthorizePost,
  handleOAuth2IdpCallback,
  handleOAuth2LoginStart,
  handleOAuth2Token,
  handleOAuth2UserInfo,
  handleOpenIdConfiguration,
  revokeUserBrowserSessions,
} from './oauth-provider.js'
import { getProvider, listConfiguredProviders } from './providers.js'

const MAX_BODY_BYTES = 16 * 1024
const AUTH_REQUEST_TTL_MS = 10 * 60_000
const AUTH_CODE_TTL_MS = 2 * 60_000
const ACCESS_TOKEN_TTL_SEC = 60 * 60
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000
const DEFAULT_AUDIENCE = 'dsbot-cloud'
const DEFAULT_MOBILE_REDIRECTS = ['dsbot://auth/callback']
const DEFAULT_WEB_ORIGINS = ['https://relay.dsbot.app', 'https://dsbot.app']
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/
const RATE_WINDOW_MS = 60_000
const DEFAULT_RATE_LIMIT_MAX = 120
const MAX_RATE_BUCKETS = 2048

const rateBuckets = new Map()

export function resetRateLimits() {
  rateBuckets.clear()
}

function checkRateLimit(bucketKey, env, nowMs) {
  const configured = Number(env?.AUTH_RATE_LIMIT_MAX)
  const limit = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_RATE_LIMIT_MAX
  let entry = rateBuckets.get(bucketKey)
  if (!entry || nowMs - entry.start >= RATE_WINDOW_MS) {
    if (rateBuckets.size >= MAX_RATE_BUCKETS) {
      for (const [k, v] of rateBuckets) {
        if (nowMs - v.start >= RATE_WINDOW_MS) rateBuckets.delete(k)
      }
      if (rateBuckets.size >= MAX_RATE_BUCKETS) rateBuckets.clear()
    }
    entry = { start: nowMs, count: 0 }
    rateBuckets.set(bucketKey, entry)
  }
  if (entry.count >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.start + RATE_WINDOW_MS - nowMs) / 1000))
    return { allowed: false, retryAfterSec }
  }
  entry.count += 1
  return { allowed: true, retryAfterSec: 0 }
}

function rateLimitKey(request, group) {
  const ip = request.headers.get('cf-connecting-ip')
    ?? request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()
    ?? 'global'
  return `${group}:${ip.slice(0, 64)}`
}

const BASE_SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

function parseList(raw, fallback) {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  return raw.split(',').map(item => item.trim()).filter(Boolean)
}

function allowedWebOrigins(env) {
  return parseList(env?.ALLOWED_WEB_ORIGINS, DEFAULT_WEB_ORIGINS)
    .map((entry) => {
      try { return new URL(entry).origin } catch { return null }
    })
    .filter(Boolean)
}

function trustedRelayOrigins(env) {
  return parseList(env?.TRUSTED_RELAY_ORIGINS, [])
    .map((entry) => {
      try {
        const parsed = new URL(entry)
        if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return null
        const host = parsed.hostname.toLowerCase()
        const isLoopback = parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1')
        return parsed.protocol === 'https:' || isLoopback ? parsed.origin : null
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

function corsHeaders(request, env) {
  const origin = request.headers.get('origin')
  if (!origin) return {}
  if (!allowedWebOrigins(env).includes(origin)) return {}
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type',
    'access-control-max-age': '600',
    vary: 'Origin',
  }
}

function jsonResponse(body, { status = 200, cache = 'no-store', request, env, extraHeaders = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...BASE_SECURITY_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cache,
      ...(request ? corsHeaders(request, env) : {}),
      ...extraHeaders,
    },
  })
}

function redirectResponse(location) {
  return new Response(null, {
    status: 302,
    headers: {
      ...BASE_SECURITY_HEADERS,
      'cache-control': 'no-store',
      location,
    },
  })
}

function resolveIssuer(request, env) {
  const configured = typeof env?.AUTH_ISSUER === 'string' ? env.AUTH_ISSUER.trim().replace(/\/+$/, '') : ''
  if (configured !== '') return configured
  return new URL(request.url).origin
}

function resolveAudience(env) {
  const configured = typeof env?.AUTH_AUDIENCE === 'string' ? env.AUTH_AUDIENCE.trim() : ''
  return configured !== '' ? configured : DEFAULT_AUDIENCE
}

export function isAllowedRedirectUri(clientType, rawUri, env) {
  if (typeof rawUri !== 'string' || rawUri.length === 0 || rawUri.length > 512) return false
  let parsed
  try { parsed = new URL(rawUri) } catch { return false }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return false

  if (clientType === 'desktop') {
    if (parsed.protocol !== 'http:') return false
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false
    const port = Number(parsed.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
    return parsed.pathname === '/callback' && parsed.search === ''
  }

  if (clientType === 'mobile') {
    const allowed = parseList(env?.ALLOWED_MOBILE_REDIRECTS, DEFAULT_MOBILE_REDIRECTS)
    return allowed.includes(rawUri)
  }

  if (clientType === 'web') {
    if (!allowedWebOrigins(env).includes(parsed.origin)) return false
    if (parsed.pathname.includes('..') || parsed.search !== '') return false
    return parsed.pathname === '/web' || parsed.pathname === '/web/' || parsed.pathname === '/auth/callback'
  }

  return false
}

async function readBoundedJson(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413, error: 'payload_too_large' }
  if (!request.body) return { ok: false, status: 400, error: 'invalid_request' }
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return { ok: false, status: 413, error: 'payload_too_large' }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  const text = new TextDecoder().decode(merged)
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'invalid_request' }
    }
    return { ok: true, value: parsed }
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' }
  }
}

async function loadUserSummary(db, userId) {
  const user = await db.prepare(
    'SELECT id, display_name, avatar_url, email, created_at FROM users WHERE id = ?',
  ).bind(userId).first()
  if (!user) return null
  const identitiesRes = await db.prepare(
    'SELECT provider, display_name, avatar_url, email, email_verified FROM identities WHERE user_id = ? ORDER BY created_at ASC',
  ).bind(userId).all()
  const rows = Array.isArray(identitiesRes?.results) ? identitiesRes.results : []
  return {
    id: user.id,
    displayName: user.display_name ?? null,
    avatarUrl: user.avatar_url ?? null,
    email: user.email ?? null,
    providers: rows.map(row => row.provider),
    identities: rows.map(row => ({
      provider: row.provider,
      displayName: row.display_name ?? null,
      avatarUrl: row.avatar_url ?? null,
      email: row.email ?? null,
      emailVerified: Boolean(row.email_verified),
    })),
  }
}

async function updateExistingIdentity(db, userId, profile, nowIso) {
  await db.prepare(
    `UPDATE identities
     SET email = ?, email_verified = ?, display_name = ?, avatar_url = ?, updated_at = ?
     WHERE provider = ? AND provider_user_id = ?`,
  ).bind(
    profile.email,
    profile.emailVerified ? 1 : 0,
    profile.displayName,
    profile.avatarUrl,
    nowIso,
    profile.provider,
    profile.providerUserId,
  ).run()
  await db.prepare(
    `UPDATE users
     SET display_name = COALESCE(?, display_name),
         avatar_url = COALESCE(?, avatar_url),
         email = COALESCE(?, email),
         updated_at = ?
     WHERE id = ?`,
  ).bind(
    profile.displayName,
    profile.avatarUrl,
    profile.emailVerified ? profile.email : null,
    nowIso,
    userId,
  ).run()
  return userId
}

async function upsertIdentity(db, profile, nowIso) {
  const existing = await db.prepare(
    'SELECT user_id FROM identities WHERE provider = ? AND provider_user_id = ?',
  ).bind(profile.provider, profile.providerUserId).first()

  if (existing?.user_id) {
    return updateExistingIdentity(db, existing.user_id, profile, nowIso)
  }

  // Never auto-merge accounts across providers by email: identities are keyed strictly by
  // (provider, provider_user_id), and email stays nullable for providers such as Zhihu.
  const userId = `usr_${randomToken(16)}`
  await db.prepare(
    `INSERT INTO users (id, display_name, avatar_url, email, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(
    userId,
    profile.displayName,
    profile.avatarUrl,
    profile.emailVerified ? profile.email : null,
    nowIso,
    nowIso,
  ).run()

  try {
    await db.prepare(
      `INSERT INTO identities (provider, provider_user_id, user_id, email, email_verified, display_name, avatar_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      profile.provider,
      profile.providerUserId,
      userId,
      profile.email,
      profile.emailVerified ? 1 : 0,
      profile.displayName,
      profile.avatarUrl,
      nowIso,
      nowIso,
    ).run()
    return userId
  } catch (err) {
    // Concurrent first-time callback race: clean up the unlinked user row and
    // adopt the winning identity if another request inserted it first.
    await db.prepare('DELETE FROM users WHERE id = ?').bind(userId).run().catch(() => {})
    const raced = await db.prepare(
      'SELECT user_id FROM identities WHERE provider = ? AND provider_user_id = ?',
    ).bind(profile.provider, profile.providerUserId).first()
    if (raced?.user_id) {
      return updateExistingIdentity(db, raced.user_id, profile, nowIso)
    }
    throw err
  }
}

async function revokeFamily(db, familyId, nowIso) {
  await db.prepare(
    'UPDATE token_families SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
  ).bind(nowIso, familyId).run()
  await db.prepare(
    'UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL',
  ).bind(nowIso, familyId).run()
}

async function issueSessionTokens({ db, signing, issuer, audience, user, clientType, familyId, deviceLabel, nowMs }) {
  const nowSec = Math.floor(nowMs / 1000)
  const nowIso = new Date(nowMs).toISOString()
  const refreshRaw = `dsbr_${randomToken(32)}`
  const refreshHash = await sha256Hex(refreshRaw)
  const tokenId = `rt_${randomToken(12)}`
  const isNewFamily = familyId === undefined
  const resolvedFamily = familyId ?? `fam_${randomToken(12)}`

  if (isNewFamily) {
    await db.prepare(
      `INSERT INTO token_families (id, user_id, created_at, revoked_at)
       VALUES (?, ?, ?, NULL)`,
    ).bind(resolvedFamily, user.id, nowIso).run()
  }

  // Conditionally insert the child refresh token only if its family is still unrevoked.
  // This closes the concurrency window where a concurrent replay revokes the family
  // between rotating the parent row and inserting the child row.
  const inserted = await db.prepare(
    `INSERT INTO refresh_tokens (id, token_hash, user_id, family_id, client_type, device_label, created_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM token_families WHERE id = ? AND revoked_at IS NULL)`,
  ).bind(
    tokenId,
    refreshHash,
    user.id,
    resolvedFamily,
    clientType,
    deviceLabel ?? null,
    nowIso,
    nowMs + REFRESH_TOKEN_TTL_MS,
    resolvedFamily,
  ).run()

  if ((inserted?.meta?.changes ?? 0) !== 1) return null

  const accessToken = await signAccessToken(signing.privateJwk, {
    iss: issuer,
    sub: user.id,
    aud: audience,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + ACCESS_TOKEN_TTL_SEC,
    jti: `at_${randomToken(12)}`,
    providers: user.providers,
  })
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshRaw,
    user,
  }
}

function appendRedirectParams(redirectUri, params) {
  const target = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') target.searchParams.set(k, String(v))
  }
  return target.toString()
}

async function handleOAuthStart(request, env, providerId, nowMs) {
  const provider = getProvider(providerId)
  if (!provider || !provider.isConfigured(env)) {
    return jsonResponse({ error: 'provider_unavailable' }, { status: 404, request, env })
  }
  if (!env?.DB) return jsonResponse({ error: 'storage_unavailable' }, { status: 503, request, env })

  const url = new URL(request.url)
  const clientType = url.searchParams.get('client_type') ?? ''
  const redirectUri = url.searchParams.get('redirect_uri') ?? ''
  const codeChallenge = url.searchParams.get('code_challenge') ?? ''
  const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? 'S256'
  const clientState = (url.searchParams.get('client_state') ?? '').slice(0, 128)

  if (!['desktop', 'mobile', 'web'].includes(clientType)) {
    return jsonResponse({ error: 'invalid_client_type' }, { status: 400, request, env })
  }
  if (!isAllowedRedirectUri(clientType, redirectUri, env)) {
    return jsonResponse({ error: 'invalid_redirect_uri' }, { status: 400, request, env })
  }
  if (codeChallengeMethod !== 'S256' || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
    return jsonResponse({ error: 'invalid_pkce_challenge' }, { status: 400, request, env })
  }

  const state = randomToken(24)
  const nowIso = new Date(nowMs).toISOString()
  await env.DB.prepare('DELETE FROM auth_requests WHERE expires_at < ?').bind(nowMs).run()
  await env.DB.prepare(
    `INSERT INTO auth_requests (state, provider, client_type, redirect_uri, client_state, code_challenge, code_challenge_method, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    state,
    provider.id,
    clientType,
    redirectUri,
    clientState || null,
    codeChallenge,
    'S256',
    nowMs + AUTH_REQUEST_TTL_MS,
    nowIso,
  ).run()

  const issuer = resolveIssuer(request, env)
  const callbackUrl = `${issuer}/oauth/${provider.id}/callback`
  const authorizeUrl = provider.buildAuthorizeUrl(env, { state, callbackUrl })
  return redirectResponse(authorizeUrl)
}

function wantsHtml(request) {
  return (request.headers.get('accept') ?? '').toLowerCase().includes('text/html')
}

async function handleOAuthCallback(request, env, providerId, nowMs, fetchFn) {
  const provider = getProvider(providerId)
  if (!provider || !provider.isConfigured(env)) {
    return jsonResponse({ error: 'provider_unavailable' }, { status: 404, request, env })
  }
  if (!env?.DB) return jsonResponse({ error: 'storage_unavailable' }, { status: 503, request, env })

  const url = new URL(request.url)
  const state = url.searchParams.get('state') ?? ''
  const upstreamError = url.searchParams.get('error')
  const upstreamCode = url.searchParams.get('code') ?? ''

  const invalidStateResponse = () => {
    if (wantsHtml(request)) {
      const lang = preferredLang(request)
      return htmlResponse(renderErrorPage({
        title: lang === 'zh' ? '登录链接已失效' : 'Sign-in link expired',
        message: lang === 'zh'
          ? '该登录回调已使用或已过期，请返回 DS Bot 重新发起登录。'
          : 'This sign-in callback has already been used or expired. Return to DS Bot and try again.',
        code: 'invalid_state',
        lang,
      }), { status: 400, extraHeaders: { 'referrer-policy': 'no-referrer' } })
    }
    return jsonResponse({ error: 'invalid_state' }, { status: 400, request, env })
  }

  if (state === '') return invalidStateResponse()

  const authReq = await env.DB.prepare(
    'SELECT state, provider, client_type, redirect_uri, client_state, code_challenge, expires_at FROM auth_requests WHERE state = ?',
  ).bind(state).first()

  if (!authReq || authReq.provider !== provider.id) {
    return invalidStateResponse()
  }

  const consumed = await env.DB.prepare('DELETE FROM auth_requests WHERE state = ?').bind(state).run()
  if ((consumed?.meta?.changes ?? 0) !== 1) {
    return invalidStateResponse()
  }

  if (authReq.client_type === 'oauth_idp') {
    return handleOAuth2IdpCallback(request, env, {
      authReq,
      provider,
      upstreamError,
      upstreamCode,
      issuer: resolveIssuer(request, env),
      nowMs,
      fetchFn,
      upsertIdentity,
    })
  }

  if (authReq.client_type === 'device') {
    return handleDeviceOAuthCallback(request, env, {
      authReq,
      provider,
      upstreamError,
      upstreamCode,
      issuer: resolveIssuer(request, env),
      nowMs,
      fetchFn,
      upsertIdentity,
    })
  }

  const finishClientCallback = (params, { ok, errorCode = '' }) => {
    const targetUrl = appendRedirectParams(authReq.redirect_uri, params)
    if (authReq.client_type === 'mobile' && wantsHtml(request)) {
      const scriptNonce = randomToken(16)
      return htmlResponse(renderMobileHandoffPage({
        ok,
        targetUrl,
        allowedRedirectUri: authReq.redirect_uri,
        providerLabel: provider.label,
        errorCode,
        lang: preferredLang(request),
        scriptNonce,
      }), {
        status: 200,
        scriptNonce,
        extraHeaders: { 'referrer-policy': 'no-referrer' },
      })
    }
    return redirectResponse(targetUrl)
  }

  if (authReq.expires_at < nowMs) {
    return finishClientCallback({
      error: 'expired_state',
      state: authReq.client_state,
    }, { ok: false, errorCode: 'expired_state' })
  }

  if (upstreamError) {
    const safeError = upstreamError === 'access_denied' ? 'access_denied' : 'provider_error'
    return finishClientCallback({
      error: safeError,
      state: authReq.client_state,
    }, { ok: false, errorCode: safeError })
  }

  if (upstreamCode === '') {
    return finishClientCallback({
      error: 'provider_error',
      state: authReq.client_state,
    }, { ok: false, errorCode: 'provider_error' })
  }

  const issuer = resolveIssuer(request, env)
  const callbackUrl = `${issuer}/oauth/${provider.id}/callback`
  let profile
  try {
    profile = await provider.exchangeAndFetchProfile(env, { code: upstreamCode, callbackUrl, fetchFn })
  } catch {
    return finishClientCallback({
      error: 'provider_error',
      state: authReq.client_state,
    }, { ok: false, errorCode: 'provider_error' })
  }

  const nowIso = new Date(nowMs).toISOString()
  let oneTimeCode
  try {
    const userId = await upsertIdentity(env.DB, profile, nowIso)
    oneTimeCode = randomToken(32)
    const codeHash = await sha256Hex(oneTimeCode)

    await env.DB.prepare('DELETE FROM auth_codes WHERE expires_at < ?').bind(nowMs).run()
    await env.DB.prepare(
      `INSERT INTO auth_codes (code_hash, user_id, provider, client_type, redirect_uri, code_challenge, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      codeHash,
      userId,
      provider.id,
      authReq.client_type,
      authReq.redirect_uri,
      authReq.code_challenge,
      nowMs + AUTH_CODE_TTL_MS,
      nowIso,
    ).run()
  } catch {
    return finishClientCallback({
      error: 'server_error',
      state: authReq.client_state,
    }, { ok: false, errorCode: 'server_error' })
  }

  return finishClientCallback({
    code: oneTimeCode,
    state: authReq.client_state,
  }, { ok: true })
}

async function handleToken(request, env, nowMs) {
  if (!env?.DB) return jsonResponse({ error: 'storage_unavailable' }, { status: 503, request, env })
  let signing
  try { signing = await parseSigningConfig(env) } catch {
    return jsonResponse({ error: 'signing_unavailable' }, { status: 503, request, env })
  }

  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('application/json')) {
    return jsonResponse({ error: 'unsupported_media_type' }, { status: 415, request, env })
  }
  const parsed = await readBoundedJson(request)
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: parsed.status, request, env })

  const body = parsed.value
  const grantType = body.grant_type
  const issuer = resolveIssuer(request, env)
  const audience = resolveAudience(env)
  const nowIso = new Date(nowMs).toISOString()

  if (grantType === 'authorization_code') {
    const code = typeof body.code === 'string' ? body.code : ''
    const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : ''
    const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : ''
    const deviceLabel = typeof body.device_label === 'string' ? body.device_label.trim().slice(0, 80) : null
    if (!code || !redirectUri || !codeVerifier) {
      return jsonResponse({ error: 'invalid_request' }, { status: 400, request, env })
    }

    const codeHash = await sha256Hex(code)
    const row = await env.DB.prepare(
      'SELECT code_hash, user_id, client_type, redirect_uri, code_challenge, expires_at, used_at FROM auth_codes WHERE code_hash = ?',
    ).bind(codeHash).first()

    if (!row || row.used_at !== null || row.expires_at < nowMs || row.redirect_uri !== redirectUri) {
      return jsonResponse({ error: 'invalid_grant' }, { status: 400, request, env })
    }
    const pkceOk = await verifyPkceS256(codeVerifier, row.code_challenge)
    if (!pkceOk) {
      return jsonResponse({ error: 'invalid_grant' }, { status: 400, request, env })
    }

    const consume = await env.DB.prepare(
      'UPDATE auth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL',
    ).bind(nowIso, codeHash).run()
    if ((consume?.meta?.changes ?? 0) !== 1) {
      return jsonResponse({ error: 'invalid_grant' }, { status: 400, request, env })
    }

    const user = await loadUserSummary(env.DB, row.user_id)
    if (!user) return jsonResponse({ error: 'invalid_grant' }, { status: 400, request, env })

    const tokens = await issueSessionTokens({
      db: env.DB,
      signing,
      issuer,
      audience,
      user,
      clientType: row.client_type,
      deviceLabel,
      nowMs,
    })
    if (!tokens) return jsonResponse({ error: 'invalid_grant' }, { status: 401, request, env })
    return jsonResponse(tokens, { status: 200, request, env })
  }

  if (grantType === 'refresh_token') {
    const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : ''
    if (!refreshToken) return jsonResponse({ error: 'invalid_request' }, { status: 400, request, env })

    const tokenHash = await sha256Hex(refreshToken)
    const row = await env.DB.prepare(
      `SELECT rt.id, rt.user_id, rt.family_id, rt.client_type, rt.device_label, rt.expires_at, rt.rotated_at, rt.revoked_at,
              tf.revoked_at AS family_revoked_at
       FROM refresh_tokens rt
       JOIN token_families tf ON tf.id = rt.family_id
       WHERE rt.token_hash = ?`,
    ).bind(tokenHash).first()

    if (!row) return jsonResponse({ error: 'invalid_grant' }, { status: 401, request, env })

    // Replay of an already-rotated token compromises the session family: revoke family + all descendants.
    if (row.rotated_at !== null) {
      await revokeFamily(env.DB, row.family_id, nowIso)
      return jsonResponse({ error: 'invalid_grant' }, { status: 401, request, env })
    }

    if (row.revoked_at !== null || row.family_revoked_at !== null || row.expires_at < nowMs) {
      return jsonResponse({ error: 'invalid_grant' }, { status: 401, request, env })
    }

    const rotate = await env.DB.prepare(
      `UPDATE refresh_tokens
       SET rotated_at = ?
       WHERE id = ? AND rotated_at IS NULL AND revoked_at IS NULL
         AND EXISTS (SELECT 1 FROM token_families WHERE id = ? AND revoked_at IS NULL)`,
    ).bind(nowIso, row.id, row.family_id).run()
    if ((rotate?.meta?.changes ?? 0) !== 1) {
      await revokeFamily(env.DB, row.family_id, nowIso)
      return jsonResponse({ error: 'invalid_grant' }, { status: 401, request, env })
    }

    const user = await loadUserSummary(env.DB, row.user_id)
    if (!user) return jsonResponse({ error: 'invalid_grant' }, { status: 401, request, env })

    const tokens = await issueSessionTokens({
      db: env.DB,
      signing,
      issuer,
      audience,
      user,
      clientType: row.client_type,
      familyId: row.family_id,
      deviceLabel: row.device_label,
      nowMs,
    })
    if (!tokens) return jsonResponse({ error: 'invalid_grant' }, { status: 401, request, env })
    return jsonResponse(tokens, { status: 200, request, env })
  }

  if (grantType === DEVICE_GRANT_TYPE) {
    return handleDeviceTokenExchange(body, env, {
      request,
      issuer,
      audience,
      signing,
      nowMs,
      jsonResponse,
      loadUserSummary,
      issueSessionTokens,
    })
  }

  return jsonResponse({ error: 'unsupported_grant_type' }, { status: 400, request, env })
}

async function authenticateBearer(request, env, nowMs) {
  const header = request.headers.get('authorization') ?? ''
  const match = header.match(/^Bearer\s+(.+)$/i)
  if (!match) return { ok: false, code: 'ACCOUNT_AUTH_REQUIRED' }
  const signing = await parseSigningConfig(env)
  const verified = await verifyAccessToken(match[1].trim(), signing.publicKeys, {
    issuer: resolveIssuer(request, env),
    audience: resolveAudience(env),
    expectedTyp: 'JWT',
    nowSec: Math.floor(nowMs / 1000),
  })
  if (!verified.ok) return verified
  // Reject third-party OAuth / OIDC tokens even if an audience collision were ever misconfigured.
  if (verified.claims.token_use === 'id_token' || verified.claims.token_use === 'oauth_access') {
    return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  }
  return verified
}

async function handleMe(request, env, nowMs) {
  if (!env?.DB) return jsonResponse({ error: 'storage_unavailable' }, { status: 503, request, env })
  let verified
  try { verified = await authenticateBearer(request, env, nowMs) } catch {
    return jsonResponse({ error: 'signing_unavailable' }, { status: 503, request, env })
  }
  if (!verified.ok) return jsonResponse({ error: verified.code }, { status: 401, request, env })

  const user = await loadUserSummary(env.DB, verified.claims.sub)
  if (!user) return jsonResponse({ error: 'user_not_found' }, { status: 404, request, env })
  return jsonResponse({ user }, { status: 200, request, env })
}

async function handleLogout(request, env, nowMs) {
  if (!env?.DB) return jsonResponse({ error: 'storage_unavailable' }, { status: 503, request, env })
  const nowIso = new Date(nowMs).toISOString()

  let body = {}
  if (request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    const parsed = await readBoundedJson(request)
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: parsed.status, request, env })
    body = parsed.value
  }

  if (body.all === true) {
    let verified
    try { verified = await authenticateBearer(request, env, nowMs) } catch {
      return jsonResponse({ error: 'signing_unavailable' }, { status: 503, request, env })
    }
    if (!verified.ok) return jsonResponse({ error: verified.code }, { status: 401, request, env })
    await env.DB.prepare(
      'UPDATE token_families SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
    ).bind(nowIso, verified.claims.sub).run()
    await env.DB.prepare(
      'UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
    ).bind(nowIso, verified.claims.sub).run()
    await revokeUserBrowserSessions(env.DB, verified.claims.sub, nowIso)
    await revokeUserDeviceSessions(env.DB, verified.claims.sub, nowIso)
    return jsonResponse({ ok: true }, { status: 200, request, env })
  }

  const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : ''
  if (refreshToken) {
    const tokenHash = await sha256Hex(refreshToken)
    const row = await env.DB.prepare('SELECT family_id FROM refresh_tokens WHERE token_hash = ?').bind(tokenHash).first()
    if (row?.family_id) {
      await revokeFamily(env.DB, row.family_id, nowIso)
    }
  }
  return jsonResponse({ ok: true }, { status: 200, request, env })
}

function isBrowserRoute(pathname) {
  return pathname === '/oauth2/authorize'
    || pathname === '/v1/device/verify'
    || /^\/v1\/oauth\/[a-z0-9_-]+\/start$/.test(pathname)
    || /^\/oauth\/[a-z0-9_-]+\/callback$/.test(pathname)
    || /^\/oauth2\/login\/[a-z0-9_-]+$/.test(pathname)
}

function serviceUnavailableResponse(request, env, pathname) {
  if (isBrowserRoute(pathname) && wantsHtml(request)) {
    const lang = preferredLang(request)
    return htmlResponse(renderErrorPage({
      title: lang === 'zh' ? '登录服务暂时不可用' : 'Sign-in temporarily unavailable',
      message: lang === 'zh'
        ? '账号服务当前繁忙或正在维护，请稍后返回 DS Bot 重试。'
        : 'The account service is temporarily unavailable. Please wait a moment and try again from DS Bot.',
      code: 'temporarily_unavailable',
      lang,
    }), {
      status: 503,
      extraHeaders: {
        'referrer-policy': 'no-referrer',
        'retry-after': '60',
      },
    })
  }
  return jsonResponse({ error: 'temporarily_unavailable' }, {
    status: 503,
    request,
    env,
    extraHeaders: { 'retry-after': '60' },
  })
}

async function routeRequest(request, env, url, { nowMs, fetchFn }) {

  if (request.method === 'OPTIONS') {
    const cors = corsHeaders(request, env)
    return new Response(null, { status: Object.keys(cors).length ? 204 : 403, headers: { ...BASE_SECURITY_HEADERS, ...cors } })
  }

  if (request.method === 'GET' && url.pathname === '/healthz') {
    return new Response('ok\n', {
      status: 200,
      headers: { ...BASE_SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  if (request.method === 'GET' && url.pathname === '/dsbot-icon.svg') {
    return new Response(DSBOT_FAVICON_SVG, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        'content-type': 'image/svg+xml; charset=utf-8',
        'cache-control': 'public, max-age=86400',
      },
    })
  }

  if (request.method === 'GET' && url.pathname === '/.well-known/jwks.json') {
    let signing
    try { signing = await parseSigningConfig(env) } catch {
      return jsonResponse({ error: 'signing_unavailable' }, { status: 503, request, env })
    }
    return jsonResponse({ keys: signing.publicKeys }, { status: 200, cache: 'public, max-age=300', request, env })
  }

  if (
    request.method === 'GET'
    && (url.pathname === '/.well-known/openid-configuration' || url.pathname === '/.well-known/oauth-authorization-server')
  ) {
    return handleOpenIdConfiguration(resolveIssuer(request, env))
  }

  if (request.method === 'GET' && (url.pathname === '/v1/providers' || url.pathname === '/v1/config')) {
    const issuer = resolveIssuer(request, env)
    const trustedRelays = trustedRelayOrigins(env)
    return jsonResponse({
      issuer,
      audience: resolveAudience(env),
      jwks_uri: `${issuer}/.well-known/jwks.json`,
      providers: listConfiguredProviders(env),
      ...(trustedRelays.length > 0 ? { trustedRelays } : {}),
    }, { status: 200, cache: 'public, max-age=60', request, env })
  }

  const enforceWriteQuota = (group) => {
    const quota = checkRateLimit(rateLimitKey(request, group), env, nowMs)
    if (!quota.allowed) {
      return jsonResponse({ error: 'rate_limit_exceeded' }, {
        status: 429,
        request,
        env,
        extraHeaders: { 'retry-after': String(quota.retryAfterSec) },
      })
    }
    return null
  }

  const startMatch = url.pathname.match(/^\/v1\/oauth\/([a-z0-9_-]+)\/start$/)
  if (request.method === 'GET' && startMatch) {
    return enforceWriteQuota('oauth-start') ?? handleOAuthStart(request, env, startMatch[1], nowMs)
  }

  if (url.pathname === '/v1/device/start') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    return enforceWriteQuota('device-start') ?? handleDeviceStart(request, env, {
      issuer: resolveIssuer(request, env),
      nowMs,
      readBoundedJson,
      jsonResponse,
    })
  }

  if (url.pathname === '/v1/device/verify') {
    if (request.method === 'GET') {
      return handleDeviceVerifyGet(request, env, {
        issuer: resolveIssuer(request, env),
        nowMs,
      })
    }
    if (request.method === 'POST') {
      return enforceWriteQuota('device-verify') ?? handleDeviceVerifyPost(request, env, {
        issuer: resolveIssuer(request, env),
        nowMs,
      })
    }
    return new Response(null, { status: 405, headers: { allow: 'GET, POST' } })
  }

  const cbMatch = url.pathname.match(/^\/oauth\/([a-z0-9_-]+)\/callback$/)
  if (request.method === 'GET' && cbMatch) {
    return enforceWriteQuota('oauth-cb') ?? handleOAuthCallback(request, env, cbMatch[1], nowMs, fetchFn)
  }

  if (url.pathname === '/v1/token') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    return enforceWriteQuota('token') ?? handleToken(request, env, nowMs)
  }

  if (url.pathname === '/v1/me') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
    return handleMe(request, env, nowMs)
  }

  if (url.pathname === '/oauth2/authorize') {
    if (request.method === 'GET') {
      return enforceWriteQuota('oauth2-authorize') ?? handleOAuth2AuthorizeGet(request, env, {
        issuer: resolveIssuer(request, env),
        nowMs,
        loadUserSummary,
      })
    }
    if (request.method === 'POST') {
      return enforceWriteQuota('oauth2-authorize') ?? handleOAuth2AuthorizePost(request, env, {
        issuer: resolveIssuer(request, env),
        nowMs,
        loadUserSummary,
      })
    }
    return new Response(null, { status: 405, headers: { allow: 'GET, POST' } })
  }

  const idpLoginMatch = url.pathname.match(/^\/oauth2\/login\/([a-z0-9_-]+)$/)
  if (idpLoginMatch) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
    return enforceWriteQuota('oauth-start') ?? handleOAuth2LoginStart(request, env, idpLoginMatch[1], {
      issuer: resolveIssuer(request, env),
      nowMs,
    })
  }

  if (url.pathname === '/oauth2/token') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    return enforceWriteQuota('oauth2-token') ?? handleOAuth2Token(request, env, {
      issuer: resolveIssuer(request, env),
      nowMs,
      loadUserSummary,
    })
  }

  if (url.pathname === '/oauth2/userinfo') {
    if (request.method !== 'GET' && request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'GET, POST' } })
    }
    return handleOAuth2UserInfo(request, env, {
      issuer: resolveIssuer(request, env),
      nowMs,
      loadUserSummary,
    })
  }

  if (url.pathname === '/v1/logout') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    return enforceWriteQuota('logout') ?? handleLogout(request, env, nowMs)
  }

  return jsonResponse({ error: 'not_found' }, { status: 404, request, env })
}

export async function handleRequest(request, env, { nowMs = Date.now(), fetchFn = fetch } = {}) {
  let url
  try {
    url = new URL(request.url)
  } catch {
    return jsonResponse({ error: 'invalid_request' }, { status: 400, request, env })
  }
  try {
    return await routeRequest(request, env, url, { nowMs, fetchFn })
  } catch (err) {
    console.error('cloud-auth unhandled error:', JSON.stringify({
      method: request.method,
      pathname: url.pathname.slice(0, 128),
      errorName: err?.name ?? 'Error',
      message: err?.message ?? String(err),
      stack: typeof err?.stack === 'string' ? err.stack : undefined,
    }))
    return serviceUnavailableResponse(request, env, url.pathname)
  }
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env)
  },
}
