import { PROTOCOL_VERSION } from './frames.ts'

export const DEFAULT_DSH_SERVER = 'https://dsh.r2049.cn'
export const DSH_WS_PATH = '/ws/v1/connect'
export const DSH_GATEWAY_CACHE_MS = 5 * 60_000
export const DSH_RELAY_ATTACH_CAPABILITY = 'transport.relay.attach'
export const DSH_GATEWAY_DISCOVERY_CAPABILITY = 'gateway.discovery.v1'
export const DSH_CONTROL_CAPABILITIES = [
  'transport.relay',
  DSH_RELAY_ATTACH_CAPABILITY,
  DSH_GATEWAY_DISCOVERY_CAPABILITY,
] as const

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const REFRESH_LEAD_MS = 60_000
const DEVICE_PLATFORM_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/

export interface DshDeviceTokenPair {
  accessToken: string
  accessTokenExpiresAt: number
  refreshToken: string
  refreshTokenExpiresAt: number
}

export interface DshCredentials extends DshDeviceTokenPair {
  serverUrl: string
  deviceId: string
  identityKey: string
  account: string
}

export interface DshDeviceDescriptorInput {
  deviceId: string
  name: string
  role: 'host' | 'client'
  platform: string
  identityKey: string
  clientVersion: string
  harnessVersion?: string
}

export interface DshOAuthQrSession {
  qrId: string
  scanUrl: string
  expiresIn: number
  provider: string
}

export type DshOAuthQrPollResult =
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'complete'; token: string }

export interface DshGatewayRoute {
  lane: 'standard' | 'pro'
  origin: string
  wsUrl: string
}

export interface DshRemoteDevice {
  deviceId: string
  name: string
  role: 'host' | 'client'
  platform: string
  identityKey: string
  clientVersion: string
}

export class DshApiError extends Error {
  readonly code: string
  readonly serverCode?: string
  readonly status?: number
  readonly retryable: boolean

  constructor(code: string, message: string, options: { status?: number; retryable?: boolean; serverCode?: string } = {}) {
    super(message)
    this.name = 'DshApiError'
    this.code = code
    this.serverCode = options.serverCode
    this.status = options.status
    this.retryable = options.retryable ?? false
  }
}

export function isDshLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase())
}

/**
 * Normalizes a DSH Remote server base URL (`https://...`, or loopback `http://` for local tests).
 * Rejects embedded credentials, query strings, fragments, and non-HTTPS remote origins.
 */
export function normalizeDshServerUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '')
  if (trimmed === '') throw new Error('DSH Remote server URL is required.')
  let parsed: URL
  try { parsed = new URL(trimmed) } catch { throw new Error('Invalid DSH Remote server URL.') }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('DSH Remote server URL must not contain credentials, query, or fragment.')
  }
  const isHttps = parsed.protocol === 'https:'
  const isLoopback = parsed.protocol === 'http:' && isDshLoopbackHost(parsed.hostname)
  if ((!isHttps && !isLoopback) || parsed.host === '') {
    throw new Error('DSH Remote server URL must use https://.')
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return cleanPath === '' || cleanPath === '/' ? parsed.origin : `${parsed.origin}${cleanPath}`
}

export function isDshServerUrl(raw: string): boolean {
  try {
    normalizeDshServerUrl(raw)
    return true
  } catch {
    return false
  }
}

export function dshDefaultWsUrl(serverUrl: string): string {
  const normalized = normalizeDshServerUrl(serverUrl)
  const parsed = new URL(normalized)
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  const prefix = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = `${prefix}${DSH_WS_PATH}`
  return parsed.toString()
}

export function normalizeDshPlatform(raw: string | undefined): string {
  const cleaned = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 32)
  if (cleaned !== '' && DEVICE_PLATFORM_RE.test(cleaned)) return cleaned
  return 'unknown'
}

function isGatewayOrigin(serverOrigin: string, api: unknown): api is string {
  if (typeof api !== 'string') return false
  try {
    const url = new URL(api)
    return url.origin === api && url.port !== '0'
      && (url.protocol === 'https:' || (url.protocol === 'http:' && api === serverOrigin))
  } catch {
    return false
  }
}

/** Validates a `/api/v1/routing/*` response; trusts only complete, well-formed endpoint pairs. */
export function parseDshGatewayRoute(serverUrl: string, value: unknown): DshGatewayRoute | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const serverOrigin = new URL(normalizeDshServerUrl(serverUrl)).origin
  const { lane, gatewayId, apiBaseUrl, deviceWsUrl } = value as Record<string, unknown>
  if (lane !== 'standard' && lane !== 'pro') return undefined
  if (gatewayId !== undefined && (lane !== 'standard' || typeof gatewayId !== 'string' || gatewayId.trim() === '')) {
    return undefined
  }
  if (lane === 'standard' && gatewayId === undefined && deviceWsUrl === undefined
    && (apiBaseUrl === undefined || apiBaseUrl === serverOrigin || apiBaseUrl === serverUrl)) {
    return { lane, origin: serverOrigin, wsUrl: dshDefaultWsUrl(serverUrl) }
  }
  if (!isGatewayOrigin(serverOrigin, apiBaseUrl)) return undefined
  const expectedWsUrl = `${apiBaseUrl.replace(/^http/, 'ws')}${DSH_WS_PATH}`
  if (deviceWsUrl !== expectedWsUrl) return undefined
  return { lane, origin: apiBaseUrl, wsUrl: deviceWsUrl }
}

/**
 * Validates an assigned `relayEndpoint` URL from `connect.incoming` / `connect.accepted`.
 * Only accepts `wss:` (or loopback `ws:` when the control server itself is loopback `http:`).
 */
export function validateDshRelayEndpoint(raw: unknown, serverUrl: string): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  let parsed: URL
  try { parsed = new URL(raw) } catch { return undefined }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '' || parsed.host === '') return undefined
  if (parsed.protocol === 'wss:') return parsed.toString()
  if (parsed.protocol === 'ws:') {
    try {
      const base = new URL(normalizeDshServerUrl(serverUrl))
      if (base.protocol === 'http:' && isDshLoopbackHost(base.hostname) && isDshLoopbackHost(parsed.hostname)) {
        return parsed.toString()
      }
    } catch { /* reject */ }
  }
  return undefined
}

function sameOriginScanUrl(raw: unknown, baseUrl: string): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = new URL(raw)
    const base = new URL(baseUrl)
    if (parsed.origin !== base.origin || parsed.username !== '' || parsed.password !== '') return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseTokenPair(body: unknown): DshDeviceTokenPair {
  if (!isRecord(body)
    || typeof body.accessToken !== 'string' || body.accessToken.length < 16
    || typeof body.refreshToken !== 'string' || body.refreshToken.length < 16
    || typeof body.accessTokenExpiresAt !== 'number' || !Number.isSafeInteger(body.accessTokenExpiresAt) || body.accessTokenExpiresAt <= 0
    || typeof body.refreshTokenExpiresAt !== 'number' || !Number.isSafeInteger(body.refreshTokenExpiresAt) || body.refreshTokenExpiresAt <= 0) {
    throw new DshApiError('INVALID_MESSAGE', 'The server returned invalid device tokens.')
  }
  return {
    accessToken: body.accessToken,
    accessTokenExpiresAt: body.accessTokenExpiresAt,
    refreshToken: body.refreshToken,
    refreshTokenExpiresAt: body.refreshTokenExpiresAt,
  }
}

function mapHttpStatusToCode(status: number, serverCode: unknown): string {
  if (typeof serverCode === 'string' && serverCode.trim() !== '') return serverCode.trim()
  if (status === 401) return 'AUTH_INVALID'
  if (status === 403) return 'AUTH_FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 429) return 'RATE_LIMITED'
  if (status >= 500) return 'SERVER_UNREACHABLE'
  return 'INVALID_MESSAGE'
}

export function isDshTerminalAuthCode(code: string | undefined): boolean {
  return code === 'DEVICE_REVOKED'
    || code === 'AUTH_INVALID'
    || code === 'ACCOUNT_AUTH_REQUIRED'
    || code === 'ACCOUNT_AUTH_INVALID'
    || code === 'INVALID_REFRESH_TOKEN'
    || code === 'TOKEN_REVOKED'
}

/**
 * True only when the DSH server itself returned a structured JSON error `code`
 * representing terminal auth revocation/invalidation — never for bare HTTP 403
 * (`AUTH_FORBIDDEN`) or WAF/CDN/proxy HTML error responses lacking `serverCode`.
 */
export function isDshExplicitTerminalAuthError(error: DshApiError): boolean {
  return error.serverCode !== undefined && isDshTerminalAuthCode(error.code)
}

export function isDshAuthExpiredCode(code: string | undefined): boolean {
  return code === 'AUTH_EXPIRED' || code === 'TOKEN_EXPIRED' || code === 'ACCOUNT_AUTH_EXPIRED'
}

export interface DshApiClientOptions {
  fetch?: typeof fetch
  timeoutMs?: number
}

export class DshApiClient {
  readonly baseUrl: string
  private readonly fetchFn: typeof fetch
  private readonly timeoutMs: number

  constructor(serverUrl: string = DEFAULT_DSH_SERVER, options: DshApiClientOptions = {}) {
    this.baseUrl = normalizeDshServerUrl(serverUrl)
    this.fetchFn = options.fetch ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  async startOAuthQrLogin(provider = 'dsbot', signal?: AbortSignal): Promise<DshOAuthQrSession> {
    const path = `/api/v1/auth/oauth/qr/start?provider=${encodeURIComponent(provider)}`
    const body = await this.request<unknown>(path, { method: 'POST', body: '{}' }, undefined, signal)
    if (!isRecord(body)
      || typeof body.qrId !== 'string' || body.qrId.length < 16
      || typeof body.expiresIn !== 'number' || !Number.isSafeInteger(body.expiresIn) || body.expiresIn <= 0
      || (body.provider !== undefined && body.provider !== provider)) {
      throw new DshApiError('INVALID_MESSAGE', 'The server returned an invalid sign-in session.')
    }
    const scanUrl = sameOriginScanUrl(body.scanUrl, this.baseUrl)
    if (scanUrl === undefined) {
      throw new DshApiError('INVALID_MESSAGE', 'The server returned an invalid sign-in URL.')
    }
    return { qrId: body.qrId, scanUrl, expiresIn: body.expiresIn, provider }
  }

  async pollOAuthQrLogin(qrId: string, signal?: AbortSignal): Promise<DshOAuthQrPollResult> {
    const body = await this.request<unknown>(`/api/v1/auth/oauth/qr/${encodeURIComponent(qrId)}`, { method: 'GET' }, undefined, signal)
    if (!isRecord(body)) throw new DshApiError('INVALID_MESSAGE', 'The server returned an invalid sign-in status.')
    if (body.status === 'pending' || body.status === 'expired') return { status: body.status }
    if (body.status !== 'complete' || typeof body.token !== 'string' || body.token.length < 16) {
      throw new DshApiError('INVALID_MESSAGE', 'The server returned an invalid sign-in completion.')
    }
    return { status: 'complete', token: body.token }
  }

  async accountMe(accountToken: string, signal?: AbortSignal): Promise<{ account: string }> {
    const body = await this.request<unknown>('/api/v1/auth/me', { method: 'GET' }, accountToken, signal)
    if (!isRecord(body) || typeof body.account !== 'string' || body.account.trim() === '') {
      throw new DshApiError('INVALID_MESSAGE', 'The server returned an invalid account profile.')
    }
    return { account: body.account.trim() }
  }

  async registerDevice(device: DshDeviceDescriptorInput, accountToken: string, signal?: AbortSignal): Promise<DshDeviceTokenPair> {
    const payload = {
      v: PROTOCOL_VERSION,
      device: {
        deviceId: device.deviceId,
        name: device.name.trim().slice(0, 64) || 'DS Bot',
        role: device.role,
        platform: normalizeDshPlatform(device.platform),
        identityKey: device.identityKey,
        clientVersion: device.clientVersion.trim().slice(0, 64) || '0.0.0',
        ...(device.role === 'host' && device.harnessVersion ? { harnessVersion: device.harnessVersion.trim().slice(0, 64) } : {}),
      },
    }
    const body = await this.request<unknown>('/api/v1/devices/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }, accountToken, signal)
    return parseTokenPair(body)
  }

  async refreshTokens(deviceId: string, refreshToken: string, signal?: AbortSignal): Promise<DshDeviceTokenPair> {
    const body = await this.request<unknown>('/api/v1/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ deviceId, refreshToken }),
    }, undefined, signal)
    return parseTokenPair(body)
  }

  async routeHost(accessToken: string, signal?: AbortSignal): Promise<DshGatewayRoute> {
    try {
      const body = await this.request<unknown>('/api/v1/routing/host', {
        method: 'GET',
        headers: { 'X-DSH-Shared-Gateway': '1' },
      }, accessToken, signal)
      const route = parseDshGatewayRoute(this.baseUrl, body)
      if (route === undefined) throw new DshApiError('INVALID_MESSAGE', 'The server returned an invalid host gateway route.')
      return route
    } catch (error) {
      if (error instanceof DshApiError && error.status === 404) {
        return { lane: 'standard', origin: new URL(this.baseUrl).origin, wsUrl: dshDefaultWsUrl(this.baseUrl) }
      }
      throw error
    }
  }

  async routeHostForClient(hostDeviceId: string, accessToken: string, signal?: AbortSignal): Promise<DshGatewayRoute> {
    try {
      const body = await this.request<unknown>(`/api/v1/routing/hosts/${encodeURIComponent(hostDeviceId)}`, {
        method: 'GET',
      }, accessToken, signal)
      const route = parseDshGatewayRoute(this.baseUrl, body)
      if (route === undefined) throw new DshApiError('INVALID_MESSAGE', 'The server returned an invalid gateway route.')
      return route
    } catch (error) {
      if (error instanceof DshApiError && error.status === 404) {
        return { lane: 'standard', origin: new URL(this.baseUrl).origin, wsUrl: dshDefaultWsUrl(this.baseUrl) }
      }
      throw error
    }
  }

  async listDevices(accessToken: string, signal?: AbortSignal): Promise<DshRemoteDevice[]> {
    const body = await this.request<unknown>('/api/v1/devices', { method: 'GET' }, accessToken, signal)
    const rawItems = Array.isArray(body) ? body : (isRecord(body) && Array.isArray(body.devices) ? body.devices : (isRecord(body) && Array.isArray(body.items) ? body.items : null))
    if (rawItems === null) throw new DshApiError('INVALID_MESSAGE', 'The server returned an invalid device list.')
    const out: DshRemoteDevice[] = []
    for (const item of rawItems) {
      if (!isRecord(item)
        || typeof item.deviceId !== 'string'
        || typeof item.name !== 'string'
        || (item.role !== 'host' && item.role !== 'client')
        || typeof item.platform !== 'string'
        || typeof item.identityKey !== 'string') continue
      out.push({
        deviceId: item.deviceId,
        name: item.name,
        role: item.role,
        platform: item.platform,
        identityKey: item.identityKey,
        clientVersion: typeof item.clientVersion === 'string' ? item.clientVersion : '',
      })
    }
    return out
  }

  async revokeSelf(accessToken: string, signal?: AbortSignal): Promise<void> {
    await this.request<unknown>('/api/v1/devices/self', { method: 'DELETE' }, accessToken, signal)
  }

  async probeProviders(signal?: AbortSignal): Promise<{ ok: boolean; latencyMs: number; hasDsBot: boolean }> {
    const started = Date.now()
    const body = await this.request<unknown>('/api/v1/auth/oauth/providers', { method: 'GET' }, undefined, signal)
    const items = isRecord(body) && Array.isArray(body.items) ? body.items : []
    const hasDsBot = items.some(item => isRecord(item) && item.id === 'dsbot')
    return { ok: true, latencyMs: Math.max(0, Date.now() - started), hasDsBot }
  }

  private async request<T>(
    path: string,
    init: { method: string; body?: string; headers?: Record<string, string> },
    bearerToken?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new DshApiError('LINK_ABORTED', 'Request aborted.', { retryable: false })
    }
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    ;(timer as { unref?: () => void }).unref?.()
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
      ...(init.headers ?? {}),
    }
    try {
      const response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: init.method,
        headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: 'error',
        signal: controller.signal,
      })
      const text = await response.text()
      let parsed: unknown = undefined
      if (text.length > 0) {
        try {
          parsed = JSON.parse(text)
        } catch {
          if (response.status === 429) {
            throw new DshApiError('RATE_LIMITED', 'The relay server is busy right now due to high traffic. Please try again later.', { status: 429, retryable: true })
          }
          if (response.status >= 500) {
            throw new DshApiError('SERVER_UNREACHABLE', 'The relay server is temporarily unavailable.', { status: response.status, retryable: true })
          }
          throw new DshApiError('INVALID_MESSAGE', 'The server returned invalid JSON.', { status: response.status, retryable: false })
        }
      }
      if (!response.ok) {
        const errObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined
        const rawServerCode = errObj?.code ?? (isRecord(parsed) ? parsed.code : undefined)
        const serverCode = typeof rawServerCode === 'string' && rawServerCode.trim() !== '' ? rawServerCode.trim() : undefined
        const code = mapHttpStatusToCode(response.status, serverCode)
        const detail = typeof errObj?.message === 'string' && errObj.message !== ''
          ? errObj.message
          : (isRecord(parsed) && typeof parsed.detail === 'string' && parsed.detail !== ''
            ? parsed.detail
            : `Server returned HTTP ${response.status}.`)
        const retryable = errObj?.retryable === true || response.status === 429 || response.status >= 500
        throw new DshApiError(code, detail, { status: response.status, retryable, serverCode })
      }
      return parsed as T
    } catch (error) {
      if (error instanceof DshApiError) throw error
      if (signal?.aborted) {
        throw new DshApiError('LINK_ABORTED', 'Request aborted.', { retryable: false })
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new DshApiError('SERVER_UNREACHABLE', message || 'Could not reach the relay server.', { retryable: true })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

export interface DshCredentialProviderOptions {
  api: DshApiClient
  load(): DshCredentials | null | undefined | Promise<DshCredentials | null | undefined>
  /**
   * Persists a refreshed token pair. Callers that enforce compare-and-swap against
   * `previous` may return `false` when the stored session was signed out or replaced
   * while refresh was in flight, causing `getValidCredentials` to reject instead of
   * returning superseded credentials.
   */
  save(next: DshCredentials, previous: DshCredentials): boolean | void | Promise<boolean | void>
  clear?(revoked: DshCredentials): void | Promise<void>
  now?: () => number
  refreshLeadMs?: number
}

/**
 * Serializes device token refreshes (dsh.r2049.cn rotates refreshToken on every refresh)
 * and persists the updated token pair before handing out the fresh accessToken.
 */
export class DshCredentialManager {
  private readonly options: DshCredentialProviderOptions
  private readonly now: () => number
  private readonly refreshLeadMs: number
  private inFlight?: { key: string; promise: Promise<{ kind: 'creds'; value: DshCredentials | null } | { kind: 'retry' }> }

  constructor(options: DshCredentialProviderOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.refreshLeadMs = options.refreshLeadMs ?? REFRESH_LEAD_MS
  }

  async getValidCredentials(options: { forceRefresh?: boolean; signal?: AbortSignal } = {}): Promise<DshCredentials | null> {
    return await this.getValidCredentialsInternal(options, 0)
  }

  private async getValidCredentialsInternal(
    options: { forceRefresh?: boolean; signal?: AbortSignal },
    attempt: number,
  ): Promise<DshCredentials | null> {
    const current = await this.options.load()
    if (current === null || current === undefined) return null
    const now = this.now()
    const needsRefresh = options.forceRefresh === true
      || current.accessTokenExpiresAt - now <= this.refreshLeadMs
    if (!needsRefresh) return current
    if (current.refreshTokenExpiresAt <= now) {
      await this.options.clear?.(current)
      throw new DshApiError('ACCOUNT_AUTH_EXPIRED', 'Your DS Bot session expired. Sign in again.')
    }
    type InFlightResult = { kind: 'creds'; value: DshCredentials | null } | { kind: 'retry' }
    const waitWithSignal = async (promise: Promise<InFlightResult>): Promise<InFlightResult> => {
      const signal = options.signal
      if (signal === undefined) return promise
      if (signal.aborted) throw new DshApiError('LINK_ABORTED', 'Request aborted.', { retryable: false })
      return await new Promise<InFlightResult>((resolve, reject) => {
        const onAbort = () => reject(new DshApiError('LINK_ABORTED', 'Request aborted.', { retryable: false }))
        signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
          val => { signal.removeEventListener('abort', onAbort); resolve(val) },
          err => { signal.removeEventListener('abort', onAbort); reject(err) },
        )
      })
    }
    const resolveOutcome = async (outcome: InFlightResult): Promise<DshCredentials | null> => {
      if (outcome.kind === 'creds') return outcome.value
      if (attempt < 1) {
        return await this.getValidCredentialsInternal({ forceRefresh: false, signal: options.signal }, attempt + 1)
      }
      throw new DshApiError('ACCOUNT_AUTH_INVALID', 'Your DS Bot session changed during refresh.', { retryable: false })
    }
    const sessionKey = `${current.deviceId}\0${current.refreshToken}`
    if (this.inFlight !== undefined && this.inFlight.key === sessionKey) {
      return await resolveOutcome(await waitWithSignal(this.inFlight.promise))
    }
    const task = (async (): Promise<InFlightResult> => {
      const loaded = await this.options.load()
      if (loaded === null || loaded === undefined) return { kind: 'creds', value: null }
      const latest = loaded
      if (options.forceRefresh !== true && latest.accessTokenExpiresAt - this.now() > this.refreshLeadMs) {
        return { kind: 'creds', value: latest }
      }
      let refreshed: DshDeviceTokenPair
      try {
        refreshed = await this.options.api.refreshTokens(latest.deviceId, latest.refreshToken)
      } catch (error) {
        // Only clear local credentials on an explicit server-level auth failure (or HTTP 401),
        // never on a bare HTTP 403 / WAF / CDN AUTH_FORBIDDEN response lacking an explicit error code.
        const shouldClear = error instanceof DshApiError
          && (error.serverCode !== undefined || error.status === 401)
          && (isDshTerminalAuthCode(error.code) || isDshAuthExpiredCode(error.code))
        if (shouldClear) {
          await this.options.clear?.(latest)
          const mappedCode = error.code === 'DEVICE_REVOKED' ? 'DEVICE_REVOKED' : 'ACCOUNT_AUTH_EXPIRED'
          throw new DshApiError(mappedCode, error.message, { status: error.status, retryable: false, serverCode: error.serverCode })
        }
        throw error
      }
      const updated: DshCredentials = {
        ...latest,
        ...refreshed,
      }
      const persisted = await this.options.save(updated, latest)
      if (persisted === false) {
        const after = await this.options.load()
        if (after === null || after === undefined) {
          throw new DshApiError('ACCOUNT_AUTH_REQUIRED', 'Sign in with your DS Bot account to use this Relay Server.', { retryable: false })
        }
        if (after.deviceId !== latest.deviceId || after.refreshToken !== latest.refreshToken) {
          if (after.accessTokenExpiresAt - this.now() > this.refreshLeadMs) {
            return { kind: 'creds', value: after }
          }
          if (after.refreshTokenExpiresAt > this.now()) {
            return { kind: 'retry' }
          }
        }
        throw new DshApiError('ACCOUNT_AUTH_INVALID', 'Your DS Bot session changed during refresh.', { retryable: false })
      }
      return { kind: 'creds', value: updated }
    })()
    const entry = { key: sessionKey, promise: task }
    this.inFlight = entry
    const cleanup = () => { if (this.inFlight === entry) this.inFlight = undefined }
    task.then(cleanup, cleanup)
    return await resolveOutcome(await waitWithSignal(task))
  }
}
