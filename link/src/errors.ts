/**
 * Shared relay error classification, user-facing copy, and throttled HTTP upgrade
 * capacity probing. Keeps wire protocol codes unchanged for backwards compatibility
 * while turning raw capacity / traffic limits (and HTTP 429/503 upgrade rejections)
 * into clear messages and backoff signals on every surface.
 */
export const RELAY_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  RATE_LIMITED: 'The relay server is busy right now due to high traffic. Please try again later.',
  SERVER_FULL: 'The relay server is currently at capacity. Please try again later.',
  HOST_BUSY: 'The computer has too many remote connections right now. Please try again shortly.',
  SLOW_CONSUMER: 'The relay connection was interrupted by heavy traffic. Please try again shortly.',
}

const RELAY_CAPACITY_CODES = new Set(Object.keys(RELAY_ERROR_MESSAGES))

const RELAY_BACKOFF_CODES = new Set([
  'RATE_LIMITED',
  'SERVER_FULL',
  'SLOW_CONSUMER',
])

const KNOWN_CLOSE_REASON_CODES = new Set([
  ...RELAY_CAPACITY_CODES,
  'ACCOUNT_AUTH_REQUIRED',
  'ACCOUNT_AUTH_EXPIRED',
  'ACCOUNT_AUTH_INVALID',
])

const ACCOUNT_AUTH_FALLBACK_MESSAGES: Readonly<Record<string, string>> = {
  ACCOUNT_AUTH_REQUIRED: 'Sign in with your DS Bot account to use this Relay Server.',
  ACCOUNT_AUTH_EXPIRED: 'Your DS Bot session expired. Sign in again.',
  ACCOUNT_AUTH_INVALID: 'Your DS Bot session is no longer valid. Sign in again.',
}

export type RelayCapacityProbeCode = 'RATE_LIMITED' | 'SERVER_FULL'

const DEFAULT_PROBE_COOLDOWN_MS = 15_000
const DEFAULT_PROBE_ERROR_COOLDOWN_MS = 2_000
const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const MAX_PROBE_BODY_BYTES = 4_096
const MAX_PROBE_CACHE_ENTRIES = 64

const probeCache = new Map<string, { at: number; ttlMs: number; code: RelayCapacityProbeCode | undefined }>()

export function clearRelayCapacityProbeCache(wsUrl?: string): void {
  if (wsUrl === undefined) {
    probeCache.clear()
    return
  }
  const probeUrl = relayAuthInfoProbeUrl(wsUrl)
  if (probeUrl !== undefined) probeCache.delete(probeUrl)
}

export function relayErrorMessage(code: string, fallback?: string): string {
  if (Object.hasOwn(RELAY_ERROR_MESSAGES, code)) return RELAY_ERROR_MESSAGES[code]
  if (fallback !== undefined && fallback !== '') return fallback
  if (Object.hasOwn(ACCOUNT_AUTH_FALLBACK_MESSAGES, code)) return ACCOUNT_AUTH_FALLBACK_MESSAGES[code]
  return code
}

export function relayErrorCodeFromText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return KNOWN_CLOSE_REASON_CODES.has(trimmed) ? trimmed : undefined
}

export function relayCapacityCode(error: unknown): string | undefined {
  if ((error as { source?: unknown } | null | undefined)?.source === 'rpc') return undefined
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'string' && RELAY_CAPACITY_CODES.has(code)) return code
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined
  if (typeof message === 'string') {
    const trimmed = message.trim()
    if (RELAY_CAPACITY_CODES.has(trimmed)) return trimmed
  }
  return undefined
}

export function isRelayCapacityError(error: unknown): boolean {
  return relayCapacityCode(error) !== undefined
}

export function isRelayBackoffCode(code: string | undefined): boolean {
  return code !== undefined && RELAY_BACKOFF_CODES.has(code)
}

const HTTP_503_CONTEXT_RE = /\b(?:HTTP\/\d(?:\.\d)?\s+503\b|status(?:\s+code)?\s*[:=]?\s*503\b|unexpected server response:\s*503\b|was\s+['"]?503\b|503\s+service unavailable\b)/i
const HTTP_429_CONTEXT_RE = /\b(?:HTTP\/\d(?:\.\d)?\s+429\b|status(?:\s+code)?\s*[:=]?\s*429\b|unexpected server response:\s*429\b|was\s+['"]?429\b|429\s+too many requests\b)/i

function safeRead(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return undefined
  try {
    return (obj as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

/**
 * Extracts HTTP 429 / 503 capacity codes when a platform or custom WebSocket
 * error event exposes the upgrade status (standard WHATWG WebSockets hide it).
 */
export function extractHttpCapacityCode(event: unknown): RelayCapacityProbeCode | undefined {
  if (event === null || event === undefined || typeof event !== 'object') return undefined
  const nestedError = safeRead(event, 'error')
  const numeric = [
    safeRead(event, 'status'),
    safeRead(event, 'statusCode'),
    safeRead(nestedError, 'status'),
    safeRead(nestedError, 'statusCode'),
  ]
  for (const status of numeric) {
    if (status === 503) return 'SERVER_FULL'
    if (status === 429) return 'RATE_LIMITED'
  }
  const texts = [safeRead(event, 'message'), safeRead(nestedError, 'message')]
  for (const text of texts) {
    if (typeof text !== 'string' || text === '') continue
    if (HTTP_503_CONTEXT_RE.test(text)) return 'SERVER_FULL'
    if (HTTP_429_CONTEXT_RE.test(text)) return 'RATE_LIMITED'
  }
  return undefined
}

function relayAuthInfoProbeUrl(wsUrl: string): string | undefined {
  try {
    const parsed = new URL(wsUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return undefined
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    const prefix = parsed.pathname.replace(/\/v1\/link\/?$/, '').replace(/\/+$/, '')
    parsed.pathname = `${prefix}/v1/auth-info`
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return undefined
  }
}

function cacheProbeResult(key: string, code: RelayCapacityProbeCode | undefined, now: number, ttlMs: number): void {
  if (ttlMs <= 0) return
  if (probeCache.has(key)) probeCache.delete(key)
  probeCache.set(key, { at: now, ttlMs, code })
  while (probeCache.size > MAX_PROBE_CACHE_ENTRIES) {
    const oldest = probeCache.keys().next().value
    if (oldest === undefined) break
    probeCache.delete(oldest)
  }
}

async function readBoundedProbeText(res: Response): Promise<string | undefined> {
  const reader = res.body?.getReader?.()
  if (reader === undefined) {
    const text = await res.text()
    return text.length <= MAX_PROBE_BODY_BYTES ? text : undefined
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > MAX_PROBE_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(value)
    }
  } catch {
    return undefined
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

/**
 * Throttled, bounded HTTP check against `/v1/auth-info` after a pre-open WebSocket
 * upgrade failure. Recovers HTTP 429/503 proxy limits and relay `capacityCode`
 * (`SERVER_FULL` / `RATE_LIMITED`) that standard WebSocket error events hide,
 * without hammering an already-saturated server (at most one probe per URL per cooldown).
 */
export async function probeRelayCapacity(
  wsUrl: string,
  options: {
    fetchFn?: typeof fetch
    signal?: AbortSignal
    timeoutMs?: number
    cooldownMs?: number
    now?: () => number
  } = {},
): Promise<RelayCapacityProbeCode | undefined> {
  const probeUrl = relayAuthInfoProbeUrl(wsUrl)
  if (probeUrl === undefined) return undefined
  const fetchFn = options.fetchFn ?? globalThis.fetch
  if (typeof fetchFn !== 'function') return undefined
  if (options.signal?.aborted) return undefined

  const nowFn = options.now ?? Date.now
  const now = nowFn()
  const cooldownMs = options.cooldownMs ?? DEFAULT_PROBE_COOLDOWN_MS
  const cached = probeCache.get(probeUrl)
  if (cached !== undefined && cooldownMs > 0 && now - cached.at < Math.min(cooldownMs, cached.ttlMs)) {
    return cached.code
  }

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  ;(timer as { unref?: () => void }).unref?.()
  try {
    const res = await fetchFn(probeUrl, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    })
    let code: RelayCapacityProbeCode | undefined
    if (res.status === 503) {
      code = 'SERVER_FULL'
      await res.body?.cancel?.().catch(() => {})
    } else if (res.status === 429) {
      code = 'RATE_LIMITED'
      await res.body?.cancel?.().catch(() => {})
    } else if (res.ok) {
      const body = await readBoundedProbeText(res)
      if (body !== undefined) {
        try {
          const json = JSON.parse(body) as { capacityCode?: unknown }
          if (json?.capacityCode === 'SERVER_FULL' || json?.capacityCode === 'RATE_LIMITED') {
            code = json.capacityCode
          }
        } catch { /* ignore non-JSON body */ }
      }
    } else {
      await res.body?.cancel?.().catch(() => {})
    }
    cacheProbeResult(probeUrl, code, nowFn(), cooldownMs)
    return code
  } catch {
    if (!options.signal?.aborted) {
      cacheProbeResult(probeUrl, undefined, nowFn(), Math.min(cooldownMs, DEFAULT_PROBE_ERROR_COOLDOWN_MS))
    }
    return undefined
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
