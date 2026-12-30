// Waits between attempts to open an IM connection when the network is down (#1119).
// The first wait is short so a brief drop recovers quickly; it grows to a cap and
// repeats, so a long outage is retried at a steady pace instead of a request loop.
export const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 5_000, 15_000, 30_000]

// Largest signed 32-bit integer accepted by Node's setTimeout before overflowing
// into a 1ms spin. Every timer delay derived from server hints is clamped to it.
export const MAX_TIMER_MS = 2_147_483_647

const NUMERIC_RETRY_AFTER = /^-?\d+(?:\.\d+)?$/u
// RFC 9110 HTTP-dates always contain an alphabetic weekday/month token and a
// clock time; requiring both stops V8's permissive Date.parse() from treating
// rejected numeric forms like "+5" as legacy dates.
const HTTP_DATE_SHAPE = /[A-Za-z]{3}.*\d{1,2}:\d{2}:\d{2}/u

export const retryDelay = (attempt) => {
  const n = Number(attempt)
  const index = Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 0), RETRY_DELAYS_MS.length - 1) : 0
  return RETRY_DELAYS_MS[index]
}

// A wait a stopped adapter leaves behind: it does not hold the process, clamps
// delays so a huge Retry-After never overflows 32-bit setTimeout into a 1ms
// spin, and resolves immediately when `signal` aborts.
export const retryWait = (ms, signal) => {
  if (signal?.aborted) return Promise.resolve()
  const raw = Number(ms)
  const delay = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), MAX_TIMER_MS) : 0
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, delay)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

// Parses an RFC 9110 Retry-After value (numeric seconds or HTTP-date) into delay
// milliseconds. Missing, empty, boolean, non-finite, malformed, or disallowed values
// return undefined (no hint).
export const parseRetryAfterMs = (value, { now = Date.now(), allowZero = true, clampPast = allowZero, maxMs } = {}) => {
  if (value === undefined || value === null || typeof value === 'boolean') return undefined
  const cap = typeof maxMs === 'number' && Number.isFinite(maxMs) && maxMs >= 0 ? maxMs : undefined
  const finalize = (ms) => {
    const bounded = cap !== undefined ? Math.min(ms, cap) : ms
    const normalized = bounded === 0 ? 0 : bounded
    return (allowZero ? normalized >= 0 : normalized > 0) ? normalized : undefined
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    if (allowZero ? value < 0 : value <= 0) return undefined
    return finalize(value * 1000)
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (NUMERIC_RETRY_AFTER.test(trimmed)) {
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds)) return undefined
    if (allowZero ? seconds < 0 : seconds <= 0) return undefined
    return finalize(seconds * 1000)
  }
  if (!HTTP_DATE_SHAPE.test(trimmed)) return undefined
  const at = Date.parse(trimmed)
  if (!Number.isFinite(at)) return undefined
  const deltaMs = at - now
  if (deltaMs > 0) return finalize(deltaMs)
  if (deltaMs === 0) return allowZero ? finalize(0) : undefined
  return clampPast ? finalize(0) : undefined
}

// Parses a Headers-like Retry-After header into seconds.
// Defaults to strictly positive seconds with HTTP-dates rounded up via Math.ceil so
// retries never fire ahead of the server's deadline; callers such as Discord can pass
// { allowZero: true, ceil: false, clampPast: false } to preserve fractional/zero hints.
export const parseRetryAfter = (headers, nowOrOpts = Date.now()) => {
  const raw = headers?.get?.('retry-after')
  if (raw === undefined || raw === null || typeof raw === 'boolean') return undefined
  const opts = typeof nowOrOpts === 'number' ? { now: nowOrOpts } : (nowOrOpts ?? {})
  const { now = Date.now(), allowZero = false, ceil = true, clampPast = allowZero, maxSeconds } = opts
  const cap = typeof maxSeconds === 'number' && Number.isFinite(maxSeconds) && maxSeconds >= 0 ? maxSeconds : undefined
  const finalize = (secs) => {
    const bounded = cap !== undefined ? Math.min(secs, cap) : secs
    const normalized = bounded === 0 ? 0 : bounded
    return (allowZero ? normalized >= 0 : normalized > 0) ? normalized : undefined
  }
  const trimmed = String(raw).trim()
  if (trimmed === '') return undefined
  if (NUMERIC_RETRY_AFTER.test(trimmed)) {
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds)) return undefined
    if (allowZero ? seconds < 0 : seconds <= 0) return undefined
    return finalize(seconds)
  }
  const ms = parseRetryAfterMs(trimmed, { now, allowZero, clampPast })
  if (ms === undefined) return undefined
  const secs = ceil ? Math.ceil(ms / 1000) : ms / 1000
  return finalize(secs)
}
