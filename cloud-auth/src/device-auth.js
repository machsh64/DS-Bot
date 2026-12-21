// Remote / NAS / Docker device authorization flow for DS Bot Cloud Auth.
// Keeps the OAuth callback on the auth server itself instead of redirecting to 127.0.0.1,
// while protecting against remote phishing (user must enter the code shown in DS Bot,
// bounded attempts, unverified device label framing), form CSRF (browser-cookie-bound
// CSRF token + fail-closed same-origin POST), and Login CSRF (per-attempt nonce stored
// in auth_requests + HttpOnly SameSite=Lax tx cookie).

import {
  constantTimeEqual,
  randomToken,
  sha256Hex,
  verifyPkceS256,
} from './crypto.js'
import {
  buildCookie,
  parseCookies,
} from './oauth-provider.js'
import {
  htmlResponse,
  preferredLang,
  renderDeviceConfirmPage,
  renderDeviceRedirectPage,
  renderDeviceStatusPage,
  renderErrorPage,
} from './oauth-pages.js'
import { getProvider } from './providers.js'

export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
export const DEVICE_REDIRECT_URI = 'urn:dsbot:device'

const MAX_BODY_BYTES = 16 * 1024
const DEVICE_SESSION_TTL_MS = 10 * 60_000
const DEVICE_SESSION_TTL_SEC = 10 * 60
const AUTH_REQUEST_TTL_MS = 10 * 60_000
const DEVICE_POLL_INTERVAL_SEC = 3
const DEVICE_COOKIE_MAX_AGE_SEC = 10 * 60
const MAX_VERIFY_ATTEMPTS = 5
const MAX_TX_NONCES = 4
const TOKEN_RE = /^[A-Za-z0-9_-]{24,64}$/
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g
const USER_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const USER_CODE_REJECT_MIN = Math.floor(256 / USER_CODE_ALPHABET.length) * USER_CODE_ALPHABET.length

function isSecureIssuer(issuer) {
  return typeof issuer === 'string' && issuer.startsWith('https://')
}

export function deviceTxCookieName(issuer) {
  return isSecureIssuer(issuer) ? '__Host-dsb_device_tx' : 'dsb_device_tx'
}

export function deviceCsrfCookieName(issuer) {
  return isSecureIssuer(issuer) ? '__Host-dsb_device_csrf' : 'dsb_device_csrf'
}

export function isMissingDeviceTableError(err) {
  return /no such table:\s*device_auth_sessions/i.test(String(err?.message ?? err ?? ''))
}

function generateUserCode() {
  const chars = []
  const buf = new Uint8Array(16)
  while (chars.length < 8) {
    crypto.getRandomValues(buf)
    for (let i = 0; i < buf.length && chars.length < 8; i += 1) {
      if (buf[i] < USER_CODE_REJECT_MIN) {
        chars.push(USER_CODE_ALPHABET[buf[i] % USER_CODE_ALPHABET.length])
      }
    }
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`
}

function normalizeUserCode(raw) {
  if (typeof raw !== 'string') return ''
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function sanitizeDeviceLabel(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.replace(CONTROL_CHAR_RE, '').trim().slice(0, 80)
  return clean !== '' ? clean : null
}

function parseDeviceTxNonces(request, issuer) {
  const cookies = parseCookies(request)
  const raw = cookies[deviceTxCookieName(issuer)] ?? ''
  if (!raw) return []
  return raw.split('.').filter(item => TOKEN_RE.test(item)).slice(-MAX_TX_NONCES)
}

function buildDeviceTxCookie(issuer, nonces) {
  const secure = isSecureIssuer(issuer)
  if (nonces.length === 0) {
    return buildCookie(deviceTxCookieName(issuer), '', { maxAge: 0, secure })
  }
  return buildCookie(deviceTxCookieName(issuer), nonces.slice(-MAX_TX_NONCES).join('.'), {
    maxAge: DEVICE_COOKIE_MAX_AGE_SEC,
    secure,
  })
}

function parseDeviceCsrfSecret(request, issuer) {
  const cookies = parseCookies(request)
  const raw = cookies[deviceCsrfCookieName(issuer)] ?? ''
  return TOKEN_RE.test(raw) ? raw : null
}

function buildDeviceCsrfCookie(issuer, secret) {
  return buildCookie(deviceCsrfCookieName(issuer), secret, {
    maxAge: DEVICE_COOKIE_MAX_AGE_SEC,
    secure: isSecureIssuer(issuer),
  })
}

async function computeBoundCsrfToken(browserSecret, sessionId, sessionCsrfToken) {
  return sha256Hex(`${browserSecret}:${sessionId}:${sessionCsrfToken}`)
}

function deviceStatusResponse(request, { ok, title, message, zhTitle = '', zhMessage = '', status = 200, extraHeaders = {} }) {
  const lang = preferredLang(request)
  const scriptNonce = randomToken(16)
  return htmlResponse(renderDeviceStatusPage({
    ok,
    title: lang === 'zh' && zhTitle ? zhTitle : title,
    message: lang === 'zh' && zhMessage ? zhMessage : message,
    lang,
    scriptNonce,
  }), {
    status,
    scriptNonce,
    extraHeaders: { 'referrer-policy': 'no-referrer', ...extraHeaders },
  })
}

// Fail closed: require an explicit same-origin proof on form POSTs so stripped headers
// cannot bypass CSRF checks.
function isSameOriginPost(request, issuer) {
  const expectedOrigin = new URL(issuer).origin
  const origin = request.headers.get('origin')
  const fetchSite = request.headers.get('sec-fetch-site')
  if (origin === expectedOrigin) {
    return fetchSite === null || fetchSite === 'same-origin'
  }
  if (origin === 'null' || origin === null) {
    return fetchSite === 'same-origin'
  }
  return false
}

async function readFormUrlEncoded(request, maxBytes = MAX_BODY_BYTES) {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('application/x-www-form-urlencoded')) {
    return { ok: false, status: 415, error: 'unsupported_media_type' }
  }
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: 'payload_too_large' }
  }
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
  const params = new URLSearchParams(new TextDecoder().decode(merged))
  const out = Object.create(null)
  for (const [key, value] of params.entries()) {
    if (key in out) return { ok: false, status: 400, error: 'invalid_request' }
    out[key] = value
  }
  return { ok: true, value: out }
}

export async function revokeUserDeviceSessions(db, userId, nowIso) {
  try {
    await db.prepare(
      `UPDATE device_auth_sessions
       SET status = 'denied', consumed_at = ?
       WHERE user_id = ? AND consumed_at IS NULL`,
    ).bind(nowIso, userId).run()
  } catch (err) {
    if (isMissingDeviceTableError(err)) return
    throw err
  }
}

export async function handleDeviceStart(request, env, { issuer, nowMs, readBoundedJson, jsonResponse }) {
  if (!env?.DB) return jsonResponse({ error: 'storage_unavailable' }, { status: 503, request, env })

  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('application/json')) {
    return jsonResponse({ error: 'unsupported_media_type' }, { status: 415, request, env })
  }
  const parsed = await readBoundedJson(request)
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: parsed.status, request, env })

  const body = parsed.value
  const providerId = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : ''
  const provider = getProvider(providerId)
  if (!provider || !provider.isConfigured(env)) {
    return jsonResponse({ error: 'provider_unavailable' }, { status: 404, request, env })
  }

  const codeChallenge = typeof body.code_challenge === 'string' ? body.code_challenge : ''
  const codeChallengeMethod = typeof body.code_challenge_method === 'string' ? body.code_challenge_method : 'S256'
  if (codeChallengeMethod !== 'S256' || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
    return jsonResponse({ error: 'invalid_pkce_challenge' }, { status: 400, request, env })
  }

  const deviceLabel = sanitizeDeviceLabel(body.device_label)
  const id = `dtx_${randomToken(18)}`
  const deviceCode = `dsbd_${randomToken(32)}`
  const deviceCodeHash = await sha256Hex(deviceCode)
  const userCode = generateUserCode()
  const csrfToken = randomToken(24)
  const nowIso = new Date(nowMs).toISOString()

  try {
    await env.DB.prepare('DELETE FROM device_auth_sessions WHERE expires_at < ?').bind(nowMs).run()
    await env.DB.prepare(
      `INSERT INTO device_auth_sessions (
         id, device_code_hash, user_code, provider, code_challenge, code_challenge_method,
         device_label, csrf_token, verify_attempts, status, user_id, expires_at, consumed_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', NULL, ?, NULL, ?)`,
    ).bind(
      id,
      deviceCodeHash,
      userCode,
      provider.id,
      codeChallenge,
      'S256',
      deviceLabel,
      csrfToken,
      nowMs + DEVICE_SESSION_TTL_MS,
      nowIso,
    ).run()
  } catch (err) {
    if (isMissingDeviceTableError(err)) {
      return jsonResponse({ error: 'device_flow_unavailable' }, { status: 503, request, env })
    }
    throw err
  }

  return jsonResponse({
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: `${issuer}/v1/device/verify?id=${encodeURIComponent(id)}`,
    expires_in: DEVICE_SESSION_TTL_SEC,
    interval: DEVICE_POLL_INTERVAL_SEC,
  }, { status: 200, request, env })
}

export async function handleDeviceVerifyGet(request, env, { issuer, nowMs }) {
  if (!env?.DB) {
    return htmlResponse(renderErrorPage({
      message: 'Authentication storage is temporarily unavailable.',
      code: 'storage_unavailable',
    }), { status: 503 })
  }

  const url = new URL(request.url)
  const txId = (url.searchParams.get('id') ?? '').trim()
  if (!txId || txId.length > 128) {
    return htmlResponse(renderErrorPage({
      title: 'Invalid sign-in link',
      message: 'Return to DS Bot and start signing in again.',
      code: 'invalid_request',
    }), { status: 400 })
  }

  let session
  try {
    session = await env.DB.prepare(
      `SELECT id, provider, device_label, csrf_token, status, expires_at, consumed_at
       FROM device_auth_sessions WHERE id = ?`,
    ).bind(txId).first()
  } catch (err) {
    if (isMissingDeviceTableError(err)) {
      return htmlResponse(renderErrorPage({
        title: 'Remote sign-in unavailable',
        message: 'This authentication server does not have remote device sign-in enabled yet.',
        code: 'device_flow_unavailable',
      }), { status: 503 })
    }
    throw err
  }

  if (!session || session.consumed_at !== null || session.expires_at < nowMs) {
    return htmlResponse(renderErrorPage({
      title: 'Sign-in link expired',
      message: 'Return to DS Bot and start signing in again.',
      code: 'expired_token',
    }), { status: 400 })
  }

  if (session.status === 'approved') {
    return deviceStatusResponse(request, {
      ok: true,
      title: 'Signed in to DS Bot',
      message: 'You can close this tab and return to DS Bot.',
      zhTitle: '已登录 DS Bot',
      zhMessage: '你可以关闭此标签页并返回 DS Bot。',
      status: 200,
    })
  }

  if (session.status === 'denied') {
    return deviceStatusResponse(request, {
      ok: false,
      title: 'Sign-in cancelled',
      message: 'You can close this tab and return to DS Bot.',
      zhTitle: '已取消登录',
      zhMessage: '你可以关闭此标签页并返回 DS Bot。',
      status: 200,
    })
  }

  const provider = getProvider(session.provider)
  if (!provider || !provider.isConfigured(env)) {
    return htmlResponse(renderErrorPage({
      title: 'Provider unavailable',
      message: 'This sign-in provider is not currently available.',
      code: 'provider_unavailable',
    }), { status: 404 })
  }

  const browserSecret = parseDeviceCsrfSecret(request, issuer) ?? randomToken(24)
  const boundCsrf = await computeBoundCsrfToken(browserSecret, session.id, session.csrf_token)

  return htmlResponse(renderDeviceConfirmPage({
    providerLabel: provider.label,
    deviceLabel: session.device_label,
    txId: session.id,
    csrfToken: boundCsrf,
    lang: preferredLang(request),
  }), {
    status: 200,
    extraHeaders: { 'set-cookie': buildDeviceCsrfCookie(issuer, browserSecret) },
  })
}

export async function handleDeviceVerifyPost(request, env, { issuer, nowMs }) {
  if (!env?.DB) {
    return htmlResponse(renderErrorPage({
      message: 'Authentication storage is temporarily unavailable.',
      code: 'storage_unavailable',
    }), { status: 503 })
  }

  if (!isSameOriginPost(request, issuer)) {
    return htmlResponse(renderErrorPage({
      title: 'Request blocked',
      message: 'Cross-origin form submission is not allowed.',
      code: 'invalid_request',
    }), { status: 403 })
  }

  const parsed = await readFormUrlEncoded(request)
  if (!parsed.ok) {
    return htmlResponse(renderErrorPage({
      title: 'Invalid request',
      message: 'Please reopen the sign-in link from DS Bot and try again.',
      code: parsed.error,
    }), { status: parsed.status })
  }

  const txId = typeof parsed.value.tx === 'string' ? parsed.value.tx.trim() : ''
  const csrfToken = typeof parsed.value.csrf_token === 'string' ? parsed.value.csrf_token : ''
  const decision = typeof parsed.value.decision === 'string' ? parsed.value.decision : ''
  const rawUserCode = typeof parsed.value.user_code === 'string' ? parsed.value.user_code : ''

  if (!txId || !csrfToken || (decision !== 'continue' && decision !== 'deny')) {
    return htmlResponse(renderErrorPage({
      title: 'Invalid request',
      message: 'Please reopen the sign-in link from DS Bot and try again.',
      code: 'invalid_request',
    }), { status: 400 })
  }

  const browserSecret = parseDeviceCsrfSecret(request, issuer)
  if (!browserSecret) {
    return htmlResponse(renderErrorPage({
      title: 'Verification failed',
      message: 'Please reopen the sign-in link from DS Bot and try again.',
      code: 'invalid_csrf',
    }), { status: 403 })
  }

  let session
  try {
    session = await env.DB.prepare(
      `SELECT id, user_code, provider, device_label, csrf_token, verify_attempts, status, expires_at, consumed_at
       FROM device_auth_sessions WHERE id = ?`,
    ).bind(txId).first()
  } catch (err) {
    if (isMissingDeviceTableError(err)) {
      return htmlResponse(renderErrorPage({
        title: 'Remote sign-in unavailable',
        message: 'This authentication server does not have remote device sign-in enabled yet.',
        code: 'device_flow_unavailable',
      }), { status: 503 })
    }
    throw err
  }

  if (!session || session.consumed_at !== null || session.expires_at < nowMs || session.status !== 'pending') {
    return htmlResponse(renderErrorPage({
      title: 'Sign-in link expired',
      message: 'Return to DS Bot and start signing in again.',
      code: 'expired_token',
    }), { status: 400 })
  }

  const expectedCsrf = await computeBoundCsrfToken(browserSecret, session.id, session.csrf_token)
  if (!constantTimeEqual(csrfToken, expectedCsrf)) {
    return htmlResponse(renderErrorPage({
      title: 'Verification failed',
      message: 'Please reopen the sign-in link from DS Bot and try again.',
      code: 'invalid_csrf',
    }), { status: 403 })
  }

  if (decision === 'deny') {
    const denied = await env.DB.prepare(
      `UPDATE device_auth_sessions
       SET status = 'denied'
       WHERE id = ? AND status = 'pending' AND consumed_at IS NULL AND expires_at >= ?`,
    ).bind(session.id, nowMs).run()
    if ((denied?.meta?.changes ?? 0) !== 1) {
      return deviceStatusResponse(request, {
        ok: false,
        title: 'Sign-in not completed',
        message: 'This sign-in attempt has already finished or expired.',
        zhTitle: '未完成登录',
        zhMessage: '本次登录已结束或已过期。',
        status: 400,
      })
    }
    return deviceStatusResponse(request, {
      ok: false,
      title: 'Sign-in cancelled',
      message: 'You can close this tab and return to DS Bot.',
      zhTitle: '已取消登录',
      zhMessage: '你可以关闭此标签页并返回 DS Bot。',
      status: 200,
    })
  }

  const provider = getProvider(session.provider)
  if (!provider || !provider.isConfigured(env)) {
    return htmlResponse(renderErrorPage({
      title: 'Provider unavailable',
      message: 'This sign-in provider is not currently available.',
      code: 'provider_unavailable',
    }), { status: 404 })
  }

  const enteredCode = normalizeUserCode(rawUserCode)
  const expectedCode = normalizeUserCode(session.user_code)
  if (!enteredCode || !constantTimeEqual(enteredCode, expectedCode)) {
    const bump = await env.DB.prepare(
      `UPDATE device_auth_sessions
       SET verify_attempts = verify_attempts + 1,
           status = CASE WHEN verify_attempts + 1 >= ? THEN 'denied' ELSE status END
       WHERE id = ? AND status = 'pending' AND consumed_at IS NULL AND expires_at >= ?`,
    ).bind(MAX_VERIFY_ATTEMPTS, session.id, nowMs).run()
    const afterBump = (bump?.meta?.changes ?? 0) === 1
      ? await env.DB.prepare('SELECT status FROM device_auth_sessions WHERE id = ?').bind(session.id).first()
      : null
    if ((bump?.meta?.changes ?? 0) !== 1 || afterBump?.status !== 'pending') {
      return htmlResponse(renderErrorPage({
        title: 'Sign-in cancelled',
        message: 'Too many incorrect confirmation codes. Return to DS Bot and start signing in again.',
        code: 'too_many_attempts',
      }), { status: 400 })
    }
    const lang = preferredLang(request)
    return htmlResponse(renderDeviceConfirmPage({
      providerLabel: provider.label,
      deviceLabel: session.device_label,
      txId: session.id,
      csrfToken: expectedCsrf,
      errorMessage: lang === 'zh'
        ? '确认码不正确，请核对 DS Bot 屏幕后重试。'
        : 'Incorrect confirmation code. Check DS Bot and try again.',
      lang,
    }), { status: 400 })
  }

  const txNonce = randomToken(24)
  const txNonceHash = await sha256Hex(txNonce)
  const state = randomToken(24)
  const nowIso = new Date(nowMs).toISOString()

  await env.DB.prepare('DELETE FROM auth_requests WHERE expires_at < ?').bind(nowMs).run()
  // Store the per-attempt Login CSRF nonce hash in auth_requests.code_challenge so
  // concurrent clicks/tabs each keep an independent nonce without overwriting each other.
  await env.DB.prepare(
    `INSERT INTO auth_requests (state, provider, client_type, redirect_uri, client_state, code_challenge, code_challenge_method, expires_at, created_at)
     VALUES (?, ?, 'device', ?, ?, ?, 'cookie-sha256', ?, ?)`,
  ).bind(
    state,
    provider.id,
    DEVICE_REDIRECT_URI,
    session.id,
    txNonceHash,
    Math.min(session.expires_at, nowMs + AUTH_REQUEST_TTL_MS),
    nowIso,
  ).run()

  const existingNonces = parseDeviceTxNonces(request, issuer)
  const nextCookie = buildDeviceTxCookie(issuer, [...existingNonces, txNonce])
  const callbackUrl = `${issuer}/oauth/${provider.id}/callback`
  const authorizeUrl = provider.buildAuthorizeUrl(env, { state, callbackUrl })

  // Return a 200 HTML meta-refresh hop instead of a cross-origin 302 so Chromium/WebKit
  // CSP3 `form-action 'self'` never blocks the redirect chain to Google/GitHub/Zhihu,
  // while preserving Set-Cookie cleanly across all browsers.
  return htmlResponse(renderDeviceRedirectPage({
    providerLabel: provider.label,
    authorizeUrl,
    lang: preferredLang(request),
  }), {
    status: 200,
    extraHeaders: { 'set-cookie': nextCookie },
  })
}

export async function handleDeviceOAuthCallback(request, env, {
  authReq,
  provider,
  upstreamError,
  upstreamCode,
  issuer,
  nowMs,
  fetchFn,
  upsertIdentity,
}) {
  const txId = typeof authReq.client_state === 'string' ? authReq.client_state : ''
  const expectedNonceHash = typeof authReq.code_challenge === 'string' ? authReq.code_challenge : ''
  if (!txId || !expectedNonceHash || authReq.expires_at < nowMs) {
    return htmlResponse(renderErrorPage({
      title: 'Sign-in expired',
      message: 'Return to DS Bot and start signing in again.',
      code: 'expired_state',
    }), { status: 400 })
  }

  const nonces = parseDeviceTxNonces(request, issuer)
  let matchedIndex = -1
  for (let i = 0; i < nonces.length; i += 1) {
    const hash = await sha256Hex(nonces[i])
    if (constantTimeEqual(hash, expectedNonceHash) && matchedIndex === -1) {
      matchedIndex = i
    }
  }
  if (matchedIndex === -1) {
    return htmlResponse(renderErrorPage({
      title: 'Sign-in could not be verified',
      message: 'Please complete sign-in in the same browser where you opened the link.',
      code: 'login_csrf_detected',
    }), { status: 400 })
  }

  const remainingNonces = nonces.filter((_, idx) => idx !== matchedIndex)
  const cleanedCookie = buildDeviceTxCookie(issuer, remainingNonces)
  const extraHeaders = { 'set-cookie': cleanedCookie }

  let session
  try {
    session = await env.DB.prepare(
      `SELECT id, provider, status, expires_at, consumed_at
       FROM device_auth_sessions WHERE id = ?`,
    ).bind(txId).first()
  } catch (err) {
    if (isMissingDeviceTableError(err)) {
      return htmlResponse(renderErrorPage({
        title: 'Remote sign-in unavailable',
        message: 'Return to DS Bot and try again.',
        code: 'device_flow_unavailable',
      }), { status: 503, extraHeaders })
    }
    throw err
  }

  if (
    !session
    || session.provider !== provider.id
    || session.status !== 'pending'
    || session.consumed_at !== null
    || session.expires_at < nowMs
  ) {
    return htmlResponse(renderErrorPage({
      title: 'Sign-in could not be verified',
      message: 'Return to DS Bot and start signing in again.',
      code: 'invalid_state',
    }), { status: 400, extraHeaders })
  }

  if (upstreamError) {
    if (upstreamError === 'access_denied') {
      const denied = await env.DB.prepare(
        `UPDATE device_auth_sessions
         SET status = 'denied'
         WHERE id = ? AND status = 'pending' AND consumed_at IS NULL AND expires_at >= ?`,
      ).bind(session.id, nowMs).run()
      if ((denied?.meta?.changes ?? 0) !== 1) {
        return deviceStatusResponse(request, {
          ok: false,
          title: 'Sign-in not completed',
          message: 'This sign-in attempt has already finished or expired.',
          zhTitle: '未完成登录',
          zhMessage: '本次登录已结束或已过期。',
          status: 400,
          extraHeaders,
        })
      }
      return deviceStatusResponse(request, {
        ok: false,
        title: 'Sign-in cancelled',
        message: 'You can close this tab and return to DS Bot.',
        zhTitle: '已取消登录',
        zhMessage: '你可以关闭此标签页并返回 DS Bot。',
        status: 200,
        extraHeaders,
      })
    }
    return deviceStatusResponse(request, {
      ok: false,
      title: 'Sign-in failed',
      message: 'Return to DS Bot and try again.',
      zhTitle: '登录失败',
      zhMessage: '请返回 DS Bot 重试。',
      status: 400,
      extraHeaders,
    })
  }

  if (!upstreamCode) {
    return deviceStatusResponse(request, {
      ok: false,
      title: 'Sign-in failed',
      message: 'Return to DS Bot and try again.',
      zhTitle: '登录失败',
      zhMessage: '请返回 DS Bot 重试。',
      status: 400,
      extraHeaders,
    })
  }

  const callbackUrl = `${issuer}/oauth/${provider.id}/callback`
  let profile
  try {
    profile = await provider.exchangeAndFetchProfile(env, { code: upstreamCode, callbackUrl, fetchFn })
  } catch {
    return deviceStatusResponse(request, {
      ok: false,
      title: 'Sign-in failed',
      message: 'Could not verify your account with the provider. Return to DS Bot and try again.',
      zhTitle: '登录失败',
      zhMessage: '无法验证账号信息，请返回 DS Bot 重试。',
      status: 502,
      extraHeaders,
    })
  }

  const nowIso = new Date(nowMs).toISOString()
  let approved
  try {
    const userId = await upsertIdentity(env.DB, profile, nowIso)
    approved = await env.DB.prepare(
      `UPDATE device_auth_sessions
       SET status = 'approved', user_id = ?
       WHERE id = ? AND status = 'pending' AND consumed_at IS NULL AND expires_at >= ?`,
    ).bind(userId, session.id, nowMs).run()
  } catch {
    return deviceStatusResponse(request, {
      ok: false,
      title: 'Sign-in failed',
      message: 'A server error interrupted sign-in. Return to DS Bot and try again.',
      zhTitle: '登录失败',
      zhMessage: '服务器发生错误导致登录中断，请返回 DS Bot 重试。',
      status: 500,
      extraHeaders,
    })
  }

  if ((approved?.meta?.changes ?? 0) !== 1) {
    return deviceStatusResponse(request, {
      ok: false,
      title: 'Sign-in not completed',
      message: 'This sign-in attempt expired or was cancelled. Return to DS Bot and try again.',
      zhTitle: '未完成登录',
      zhMessage: '本次登录已过期或被取消，请返回 DS Bot 重试。',
      status: 400,
      extraHeaders,
    })
  }

  return deviceStatusResponse(request, {
    ok: true,
    title: 'Signed in to DS Bot',
    message: 'You can close this tab and return to DS Bot.',
    zhTitle: '已登录 DS Bot',
    zhMessage: '你可以关闭此标签页并返回 DS Bot。',
    status: 200,
    extraHeaders,
  })
}

export async function handleDeviceTokenExchange(body, env, {
  request,
  issuer,
  audience,
  signing,
  nowMs,
  jsonResponse,
  loadUserSummary,
  issueSessionTokens,
}) {
  const deviceCode = typeof body.device_code === 'string' ? body.device_code : ''
  const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : ''
  const requestedLabel = sanitizeDeviceLabel(body.device_label)
  if (!deviceCode || !codeVerifier) {
    return jsonResponse({ error: 'invalid_request' }, { status: 400, request, env })
  }

  const deviceCodeHash = await sha256Hex(deviceCode)
  let row
  try {
    row = await env.DB.prepare(
      `SELECT id, user_id, code_challenge, device_label, status, expires_at, consumed_at
       FROM device_auth_sessions WHERE device_code_hash = ?`,
    ).bind(deviceCodeHash).first()
  } catch (err) {
    if (isMissingDeviceTableError(err)) {
      return jsonResponse({ error: 'device_flow_unavailable' }, { status: 503, request, env })
    }
    throw err
  }

  if (!row || row.consumed_at !== null) {
    return jsonResponse({ error: 'invalid_grant' }, { status: 400, request, env })
  }

  const pkceOk = await verifyPkceS256(codeVerifier, row.code_challenge)
  if (!pkceOk) {
    return jsonResponse({ error: 'invalid_grant' }, { status: 400, request, env })
  }

  if (row.expires_at < nowMs) {
    return jsonResponse({ error: 'expired_token' }, { status: 400, request, env })
  }

  if (row.status === 'pending') {
    return jsonResponse({ error: 'authorization_pending' }, { status: 400, request, env })
  }

  const nowIso = new Date(nowMs).toISOString()
  if (row.status === 'denied') {
    await env.DB.prepare(
      'UPDATE device_auth_sessions SET consumed_at = ? WHERE device_code_hash = ? AND consumed_at IS NULL',
    ).bind(nowIso, deviceCodeHash).run()
    return jsonResponse({ error: 'access_denied' }, { status: 400, request, env })
  }

  if (row.status !== 'approved' || !row.user_id) {
    return jsonResponse({ error: 'invalid_grant' }, { status: 400, request, env })
  }

  const consume = await env.DB.prepare(
    `UPDATE device_auth_sessions
     SET consumed_at = ?
     WHERE device_code_hash = ? AND status = 'approved' AND consumed_at IS NULL AND expires_at >= ?`,
  ).bind(nowIso, deviceCodeHash, nowMs).run()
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
    clientType: 'desktop',
    deviceLabel: requestedLabel ?? row.device_label ?? null,
    nowMs,
  })
  if (!tokens) return jsonResponse({ error: 'invalid_grant' }, { status: 401, request, env })
  return jsonResponse(tokens, { status: 200, request, env })
}
