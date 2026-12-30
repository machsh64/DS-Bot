// Shared inbound media helpers for IM platform adapters: strict magic-byte
// detection matching DSH's accepted image types (png/jpeg/gif/webp only),
// size-capped downloads with stream cancellation, HTTP(S) URL checks, and
// crash-safe per-chat ordering queues.

export const IMAGE_LIMIT = 20 * 1024 * 1024
export const FILE_LIMIT = 50 * 1024 * 1024
export const MEDIA_TIMEOUT_MS = 20_000

export function mediaSignal(signal, timeoutMs = MEDIA_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
}

// The fetch adapters get: a call that sets no signal of its own gives up when
// no response has started after `timeoutMs`, so one stalled connection cannot
// hold a chat's send queue forever. Only the wait for the response head is
// bounded: an aborted body read reaches the adapters as an empty or unparsable
// body, which some take for success or a refused key. A timeout is not marked
// unknown: the stalled call may be a token lookup that sent nothing yet, so the
// send is retried and, when retries run out, kept for Try again.
export const FETCH_TIMEOUT_MS = 60_000

export function fetchTimeoutOf(env, fallback = FETCH_TIMEOUT_MS) {
  const configured = Number(env?.config?.fetchTimeoutMs)
  return Number.isFinite(configured) && configured > 0 ? configured : fallback
}

function raceSignal(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(signal.aborted ? signal.reason : error)
      },
    )
  })
}

export function boundedFetch(fetchImpl = (...args) => globalThis.fetch(...args), timeoutMs = FETCH_TIMEOUT_MS) {
  return async (url, init) => {
    if (init?.signal != null) return fetchImpl(url, init)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new DOMException('The request timed out', 'TimeoutError')), timeoutMs)
    timer.unref?.()
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }
}

// Full-lifecycle HTTP deadline helper: keeps the timeout timer armed across
// BOTH response headers and body consumption inside `consume(response, signal)`,
// and always clears the timer in `finally` once consumption finishes or fails.
// Preserves `AbortSignal.any([parent, controller.signal])` so caller stop and
// outer deadline signals still abort headers and stalled body reads immediately.
export async function fetchWithDeadline(fetchImpl, url, init, consume, timeoutMs = FETCH_TIMEOUT_MS) {
  const parent = init?.signal ?? undefined
  const controller = new AbortController()
  const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal])
  const timer = setTimeout(() => controller.abort(new DOMException('The request timed out', 'TimeoutError')), timeoutMs)
  timer.unref?.()
  let response
  let failed = false
  try {
    response = await fetchImpl(url, { ...init, signal })
    return await consume(response, signal)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      if (failed && !controller.signal.aborted) {
        controller.abort(new DOMException('Response consumption aborted', 'AbortError'))
      }
      if (response !== undefined && (failed || response.bodyUsed !== true)) {
        await raceSignal(discardBody(response), signal).catch(() => {})
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

// Reads and parses a JSON response body while keeping transport/abort/timeout
// errors distinct from JSON syntax errors: a TimeoutError or AbortError from a
// stalled body read is NEVER swallowed into `{}` even when `allowInvalid` is
// true (e.g. for HTML 502 error pages).
export async function readJson(response, { allowInvalid = false, signal } = {}) {
  const raw = typeof response.text === 'function'
    ? await raceSignal(response.text(), signal)
    : undefined
  if (signal?.aborted) throw signal.reason
  if (raw === undefined) {
    try {
      const value = await raceSignal(response.json(), signal)
      if (signal?.aborted) throw signal.reason
      return { ok: true, value }
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (allowInvalid && error instanceof SyntaxError) return { ok: false, value: {} }
      throw error
    }
  }
  try {
    return { ok: true, value: JSON.parse(raw), raw }
  } catch (error) {
    if (allowInvalid) return { ok: false, value: {}, raw }
    throw error
  }
}

// Legacy head-only helper kept for callers that need a raw Response; when a
// `consume` callback is provided, delegates to `fetchWithDeadline` so the
// deadline covers both headers and body consumption.
export async function timedFetch(fetchImpl, url, init, timeoutMs = FETCH_TIMEOUT_MS, consume) {
  if (typeof consume === 'function') return fetchWithDeadline(fetchImpl, url, init, consume, timeoutMs)
  const parent = init?.signal ?? undefined
  const controller = new AbortController()
  const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal])
  const timer = setTimeout(() => controller.abort(new DOMException('The request timed out', 'TimeoutError')), timeoutMs)
  timer.unref?.()
  try {
    return await fetchImpl(url, { ...init, signal })
  } finally {
    clearTimeout(timer)
  }
}

export function isHttpUrl(raw) {
  try {
    const { protocol } = new URL(String(raw ?? ''))
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

// Enforces a single SSRF boundary for server-supplied webhook and media URLs:
// rejects non-HTTP(S) schemes before origin comparison (so `blob:https://...`
// cannot inherit inner origin trust), rejects embedded URL userinfo, allows
// exact origin matches against explicitly configured custom bases, and
// otherwise requires default-port HTTPS on a known official host suffix.
export function isTrustedUrl(raw, { hosts, customBases = [] } = {}) {
  let parsed
  try {
    parsed = raw instanceof URL ? raw : new URL(String(raw ?? '').trim())
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  for (const base of customBases) {
    if (base === undefined || base === null || base === '') continue
    try {
      const candidate = base instanceof URL ? base : new URL(String(base).trim())
      if ((candidate.protocol === 'http:' || candidate.protocol === 'https:')
        && candidate.username === '' && candidate.password === ''
        && candidate.origin === parsed.origin) {
        return parsed
      }
    } catch { /* ignore malformed configured base */ }
  }
  if (parsed.protocol === 'https:'
    && (parsed.port === '' || parsed.port === '443')
    && hosts?.test(parsed.hostname) === true) {
    return parsed
  }
  return undefined
}

const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])

function stripSensitiveHeaders(headers) {
  if (headers === undefined || headers === null) return undefined
  const cleaned = {}
  const entries = headers instanceof Headers
    ? headers.entries()
    : Array.isArray(headers)
      ? headers
      : Object.entries(headers)
  for (const [key, value] of entries) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(String(key).toLowerCase())) cleaned[key] = value
  }
  return cleaned
}

function resolveTrustedCandidate(candidate, isTrusted) {
  const result = isTrusted?.(candidate)
  if (result instanceof URL) return result
  if (result === true) {
    try { return candidate instanceof URL ? candidate : new URL(String(candidate)) } catch { return undefined }
  }
  return undefined
}

// Fetches server-supplied media URLs with manual hop-by-hop redirect validation
// so a trusted host cannot 3xx-redirect the download onto loopback, LAN, cloud
// metadata, userinfo-smuggled, or downgraded URLs. Strips sensitive headers once
// a redirect leaves the initial origin.
export async function fetchTrustedMedia(rawUrl, {
  fetch: fetchImpl = (...args) => globalThis.fetch(...args),
  signal,
  isTrusted,
  maxRedirects = 3,
  headers,
} = {}) {
  let currentUrl = resolveTrustedCandidate(rawUrl, isTrusted)
  if (currentUrl === undefined) return { rejected: 'untrusted' }
  let sameOrigin = true
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (signal?.aborted) throw signal.reason
    const reqHeaders = sameOrigin ? headers : stripSensitiveHeaders(headers)
    const response = await fetchImpl(currentUrl.href, {
      redirect: 'manual',
      ...(reqHeaders !== undefined ? { headers: reqHeaders } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location')
      await discardBody(response)
      if (!location) return { rejected: 'redirect', status: response.status }
      if (hop === maxRedirects) return { rejected: 'too-many-redirects', status: response.status }
      let nextUrl
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        return { rejected: 'untrusted-redirect', status: response.status }
      }
      const trusted = resolveTrustedCandidate(nextUrl, isTrusted)
      if (trusted === undefined) return { rejected: 'untrusted-redirect', status: response.status, url: nextUrl.href }
      if (trusted.origin !== currentUrl.origin) sameOrigin = false
      currentUrl = trusted
      continue
    }
    return { response, url: currentUrl }
  }
  return { rejected: 'too-many-redirects' }
}

export function fileExtension(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name ?? '').trim())
  return match ? match[1].toLowerCase() : ''
}

// Strips CR/LF/NUL and path separators from inbound/outbound attachment names
// and rejects dot-directory names (`.` / `..`) so neither multipart headers nor
// upload stores ever receive control bytes or path traversal segments.
export function sanitizeFilename(raw, fallback = 'file') {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .replaceAll('\r', '')
    .replaceAll('\n', '')
    .replaceAll('\0', '')
    .replaceAll('/', '')
    .replaceAll('\\', '')
    .trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

// Strict magic-byte check returning only the four image types accepted by DSH
// AttachmentStore (`image/png`, `image/jpeg`, `image/gif`, `image/webp`).
// Unknown, empty, or unsupported formats (e.g. BMP/HEIC/SVG) return undefined
// so callers never poison DSH's atomic prompt admission.
export function detectImageMediaType(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  const at = (offset, ...seq) => buf.length >= offset + seq.length && seq.every((b, i) => buf[offset + i] === b)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61)) return 'image/gif'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  return undefined
}

export async function discardBody(response) {
  await response?.body?.cancel?.().catch(() => {})
}

export async function readCappedBytes(response, limit, signal) {
  if (signal?.aborted) {
    await discardBody(response)
    throw signal.reason
  }
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await discardBody(response)
    return { overLimit: true }
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await raceSignal(response.arrayBuffer(), signal))
    if (signal?.aborted) throw signal.reason
    return buf.length > limit ? { overLimit: true } : { bytes: buf }
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await raceSignal(reader.read(), signal)
      if (done) break
      const chunk = Buffer.isBuffer(value)
        ? value
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      total += chunk.length
      if (total > limit) {
        await reader.cancel().catch(() => {})
        return { overLimit: true }
      }
      chunks.push(chunk)
    }
  } catch (error) {
    const cancelling = reader.cancel().catch(() => {})
    if (!signal?.aborted) await cancelling
    throw error
  } finally {
    try { reader.releaseLock?.() } catch { /* pending cancel */ }
  }
  return { bytes: Buffer.concat(chunks, total) }
}

// Error codes that prove a fetch failed before any HTTP request bytes could
// reach the peer (DNS, refused/unreachable connect, TLS handshake, invalid URL).
// Non-idempotent delivery sends may safely retry these; any other pre-headers
// transport break (e.g. ECONNRESET, EPIPE, UND_ERR_SOCKET, TimeoutError) leaves
// delivery outcome unknown so the queue never double-posts.
const PRE_CONNECT_ERROR_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_FAIL', 'EAI_NODATA', 'EAI_ADDRFAMILY',
  'ECONNREFUSED', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN',
  'EADDRNOTAVAIL', 'EACCES', 'EPERM',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_UNSUPPORTED_PROTOCOL',
  'ERR_SSL_NO_PROTOCOLS_AVAILABLE', 'ERR_SSL_VERSION_OR_CIPHER_MISMATCH',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'ERR_SSL_TLSV1_ALERT_UNRECOGNIZED_NAME',
  'ERR_INVALID_URL', 'ERR_HTTP_INVALID_HEADER_VALUE',
])

export function isPreConnectError(error, depth = 0) {
  if (error === null || error === undefined || typeof error !== 'object' || depth > 5) return false
  const code = typeof error.code === 'string' ? error.code.trim().toUpperCase() : ''
  if (code !== '') return PRE_CONNECT_ERROR_CODES.has(code)
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    return error.errors.every(item => isPreConnectError(item, depth + 1))
  }
  if (error.cause !== undefined) return isPreConnectError(error.cause, depth + 1)
  return false
}

// Serializes async handlers per chat key without creating an orphan `.finally()`
// rejection chain when a task throws.
export function createChatQueue() {
  const queues = new Map()
  return (key, run) => {
    const prev = queues.get(key) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(run)
    queues.set(key, next)
    const cleanup = () => { if (queues.get(key) === next) queues.delete(key) }
    next.then(cleanup, cleanup)
    return next
  }
}
