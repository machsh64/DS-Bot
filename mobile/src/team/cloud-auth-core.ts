import { randomToken } from '../../../link/src/index.ts'

export const DEFAULT_CLOUD_AUTH_ISSUER = 'https://auth.dsbot.app'
export const MOBILE_AUTH_REDIRECT_URI = 'dsbot://auth/callback'
export const CLOUD_AUTH_PROVIDERS = ['google', 'github', 'zhihu'] as const
export type CloudAuthProviderId = typeof CLOUD_AUTH_PROVIDERS[number]

export interface CloudAuthUser {
  id: string
  displayName?: string | null
  avatarUrl?: string | null
  email?: string | null
  providers?: string[]
}

export interface StoredCloudSession {
  issuer: string
  refreshToken: string
  user: CloudAuthUser | null
  updatedAt: number
}

export interface RelayAuthInfo {
  authMode: 'off' | 'optional' | 'required'
  authIssuer?: string
}

export interface KeyValueStore {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

export interface PendingCloudSignIn {
  provider: CloudAuthProviderId
  issuer: string
  authUrl: string
  pendingOffer: string | null
  createdAt: number
  expiresAt: number
}

interface PendingAuthFlow {
  provider: CloudAuthProviderId
  issuer: string
  state: string
  codeVerifier: string
  redirectUri: string
  authUrl?: string
  pendingOffer?: string | null
  createdAt: number
}

export type CompleteCloudSignInResult =
  | { ok: true; session: StoredCloudSession; pendingOffer: string | null }
  | { ok: false; error: string; pendingOffer: string | null }

const SESSION_KEY = 'dsbot.cloudAuth'
const PENDING_KEY = 'dsbot.cloudAuthPending'
const TOKEN_REFRESH_MARGIN_MS = 60_000
const PENDING_TTL_MS = 10 * 60_000

export function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.toLowerCase()
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '[::1]' || bare === '::1'
}

export function normalizeCloudAuthIssuer(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed = new URL(raw.trim())
    if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return null
    const isHttps = parsed.protocol === 'https:'
    const isLoopbackHttp = parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)
    if (!isHttps && !isLoopbackHttp) return null
    return parsed.origin
  } catch {
    return null
  }
}

export function canSendCloudTokenToRelay(relayWsUrl: string): boolean {
  try {
    const parsed = new URL(relayWsUrl)
    if (parsed.username !== '' || parsed.password !== '') return false
    if (parsed.protocol === 'wss:') return parsed.host.length > 0
    if (parsed.protocol === 'ws:') return isLoopbackHostname(parsed.hostname)
    return false
  } catch {
    return false
  }
}

export function isOfficialRelayUrl(relayWsUrl: string): boolean {
  try {
    const parsed = new URL(relayWsUrl)
    if (parsed.protocol !== 'wss:' || parsed.username !== '' || parsed.password !== '') return false
    if (parsed.hostname.toLowerCase() !== 'relay.dsbot.app') return false
    if (parsed.port !== '' && parsed.port !== '443') return false
    return parsed.pathname === '/v1/link' || parsed.pathname === '/v1/link/'
  } catch {
    return false
  }
}

export function relayHttpOrigin(relayWsUrl: string): string | null {
  if (!canSendCloudTokenToRelay(relayWsUrl)) return null
  try {
    const parsed = new URL(relayWsUrl)
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    return parsed.origin
  } catch {
    return null
  }
}

export function isRelayTrustedForIssuer(
  relayWsUrl: string,
  authIssuer: string | undefined,
  trustedRelayOrigins: readonly string[] = [],
): boolean {
  const normalizedIssuer = normalizeCloudAuthIssuer(authIssuer)
  const relayOrigin = relayHttpOrigin(relayWsUrl)
  if (!normalizedIssuer || !relayOrigin) return false

  if (normalizedIssuer === DEFAULT_CLOUD_AUTH_ISSUER) {
    if (isOfficialRelayUrl(relayWsUrl)) return true
  } else {
    const relayParsed = new URL(relayOrigin)
    const issuerParsed = new URL(normalizedIssuer)
    if (isLoopbackHostname(relayParsed.hostname) && isLoopbackHostname(issuerParsed.hostname)) {
      return true
    }
    if (relayOrigin === normalizedIssuer) return true
  }

  for (const entry of trustedRelayOrigins) {
    const normalized = normalizeCloudAuthIssuer(entry)
    if (normalized && normalized === relayOrigin) return true
  }
  return false
}

const DEFAULT_AUTH_INFO_TIMEOUT_MS = 5_000
const DEFAULT_TOKEN_TIMEOUT_MS = 15_000
export const AUTH_INFO_CACHE_MS = 5 * 60_000

async function fetchJsonWithTimeout<T>(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  options?: { unref?: boolean },
): Promise<{ ok: boolean; status: number; json: T | null }> {
  const controller = typeof AbortController === 'function' && timeoutMs > 0 ? new AbortController() : null
  const upstream = init.signal
  const onUpstreamAbort = () => { controller?.abort() }
  if (controller && upstream) {
    if (upstream.aborted) controller.abort()
    else upstream.addEventListener('abort', onUpstreamAbort, { once: true })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = timeoutMs > 0
    ? new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller?.abort()
        reject(new Error('Request timed out'))
      }, timeoutMs)
      if (options?.unref) (timer as { unref?: () => void }).unref?.()
    })
    : null
  const work = (async () => {
    const res = await fetchFn(url, controller ? { ...init, signal: controller.signal } : init)
    const json = await res.json().catch(() => null) as T | null
    return { ok: res.ok, status: res.status, json }
  })()
  try {
    return timeoutPromise ? await Promise.race([work, timeoutPromise]) : await work
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    upstream?.removeEventListener('abort', onUpstreamAbort)
    void work.catch(() => {})
  }
}

export function relayAuthInfoUrl(relayWsUrl: string): string | null {
  try {
    const parsed = new URL(relayWsUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null
    if (parsed.protocol === 'ws:' && !isLoopbackHostname(parsed.hostname)) return null
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    parsed.pathname = parsed.pathname.replace(/\/v1\/link\/?$/, '') + '/v1/auth-info'
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return null
  }
}

function toBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64url')
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export async function pkceChallengeS256(verifier: string, digestSha256?: (data: Uint8Array) => Promise<Uint8Array>): Promise<string> {
  const data = new TextEncoder().encode(verifier)
  if (digestSha256) return toBase64Url(await digestSha256(data))
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', data)
    return toBase64Url(new Uint8Array(digest))
  }
  throw new Error('SHA-256 digest is not available')
}

export function takeWebAuthCallbackParams(
  locationLike: { pathname: string; search: string; hash: string },
  historyLike: { replaceState: (data: unknown, unused: string, url: string) => void },
): { code?: string; error?: string; state: string } | null {
  const params = new URLSearchParams(locationLike.search)
  const state = params.get('state')
  const code = params.get('code') ?? undefined
  const error = params.get('error') ?? undefined
  if (!state || (!code && !error)) return null
  params.delete('code')
  params.delete('state')
  params.delete('error')
  const rest = params.toString()
  historyLike.replaceState(null, '', `${locationLike.pathname}${rest ? `?${rest}` : ''}${locationLike.hash}`)
  return { code, error, state }
}

export function parseMobileAuthCallbackUrl(rawUrl: string): { code?: string; error?: string; state: string } | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (trimmed === '') return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.username !== '' || parsed.password !== '') return null
    if (parsed.protocol.toLowerCase() !== 'dsbot:' || parsed.host.toLowerCase() !== 'auth') return null
    if (parsed.pathname !== '/callback' && parsed.pathname !== '/callback/') return null
    const state = parsed.searchParams.get('state')
    const code = parsed.searchParams.get('code') ?? undefined
    const error = parsed.searchParams.get('error') ?? undefined
    if (!state || (!code && !error)) return null
    return { code, error, state }
  } catch {
    return null
  }
}

export function isAccountAuthError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  return code === 'ACCOUNT_AUTH_REQUIRED' || code === 'ACCOUNT_AUTH_EXPIRED' || code === 'ACCOUNT_AUTH_INVALID'
}

export function createCloudAuthClient(deps: {
  store: KeyValueStore
  getSessionStorage?: () => { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } | null
  digestSha256?: (data: Uint8Array) => Promise<Uint8Array>
  fetchFn?: typeof fetch
  now?: () => number
  authInfoTimeoutMs?: number
  tokenTimeoutMs?: number
}) {
  const sessionListeners = new Set<() => void>()
  const uiListeners = new Set<() => void>()
  const authInfoCache = new Map<string, { at: number; ok: boolean; info: RelayAuthInfo }>()
  const trustedRelaysCache = new Map<string, { at: number; relays: string[] }>()
  let cachedAccess: { issuer: string; token: string; expiresAt: number } | null = null
  let refreshInFlight: Promise<string | undefined> | null = null
  // Bumped whenever the session is replaced (signed in or out): a refresh already on
  // the wire carries the old session, and its answer must not overwrite the new one.
  let sessionGen = 0
  // Bumped whenever an auth flow starts, cancels, or session clears so an in-flight
  // code exchange from a cancelled attempt never persists after the user moved on.
  let authGen = 0
  let lastAuthError: string | null = null
  let sessionLock: Promise<void> = Promise.resolve()
  const inflightCompletions = new Map<string, Promise<CompleteCloudSignInResult>>()
  let recentSuccess: { key: string; result: Extract<CompleteCloudSignInResult, { ok: true }>; at: number } | null = null
  const now = deps.now ?? (() => Date.now())
  const defaultFetch = deps.fetchFn ?? fetch
  const authInfoTimeoutMs = deps.authInfoTimeoutMs ?? DEFAULT_AUTH_INFO_TIMEOUT_MS
  const tokenTimeoutMs = deps.tokenTimeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS

  const withSessionLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = sessionLock
    let release!: () => void
    sessionLock = new Promise<void>(resolve => { release = resolve })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  const notifyUi = () => {
    for (const listener of [...uiListeners]) listener()
  }

  // Only fire session listeners when the persisted account session actually changes
  // (sign-in committed, sign-out, or 401 expiry). useTeamLink tears down live sockets
  // on onCloudAuthChange, so pending/error UI updates must stay on notifyUi().
  const notifySession = () => {
    for (const listener of [...sessionListeners]) listener()
    notifyUi()
  }

  const getLastCloudAuthError = (): string | null => lastAuthError

  const clearCloudAuthError = (): void => {
    if (lastAuthError === null) return
    lastAuthError = null
    notifyUi()
  }

  const onCloudAuthChange = (listener: () => void) => {
    sessionListeners.add(listener)
    return () => { sessionListeners.delete(listener) }
  }

  const onCloudAuthUiChange = (listener: () => void) => {
    uiListeners.add(listener)
    return () => { uiListeners.delete(listener) }
  }

  const invalidateRelayAuthInfo = (relayWsUrl: string): void => {
    const url = relayAuthInfoUrl(relayWsUrl)
    if (url) authInfoCache.delete(url)
  }

  const probeRelayAuthInfo = async (
    relayWsUrl: string,
    options: { bypassCache?: boolean; fetchFn?: typeof fetch; signal?: AbortSignal } = {},
  ): Promise<{ ok: boolean; info: RelayAuthInfo }> => {
    const fetchFn = options.fetchFn ?? defaultFetch
    const url = relayAuthInfoUrl(relayWsUrl)
    if (!url) return { ok: false, info: { authMode: 'off' } }
    if (!options.bypassCache) {
      const cached = authInfoCache.get(url)
      if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return { ok: cached.ok, info: cached.info }
    }
    try {
      const res = await fetchJsonWithTimeout<Partial<RelayAuthInfo>>(
        fetchFn,
        url,
        { headers: { accept: 'application/json' }, ...(options.signal ? { signal: options.signal } : {}) },
        authInfoTimeoutMs,
      )
      if (!res.ok || !res.json) {
        if (res.status === 404 || res.status === 405) {
          authInfoCache.set(url, { at: now(), ok: false, info: { authMode: 'off' } })
        }
        return { ok: false, info: { authMode: 'off' } }
      }
      const json = res.json
      const mode = json.authMode === 'required' || json.authMode === 'optional' ? json.authMode : 'off'
      const safeIssuer = normalizeCloudAuthIssuer(typeof json.authIssuer === 'string' ? json.authIssuer : undefined)
      const info: RelayAuthInfo = {
        authMode: mode,
        ...(safeIssuer !== null ? { authIssuer: safeIssuer } : {}),
      }
      authInfoCache.set(url, { at: now(), ok: true, info })
      return { ok: true, info }
    } catch {
      return { ok: false, info: { authMode: 'off' } }
    }
  }

  const fetchIssuerTrustedRelays = async (
    authIssuer: string,
    options: { bypassCache?: boolean; fetchFn?: typeof fetch; signal?: AbortSignal } = {},
  ): Promise<string[]> => {
    const fetchFn = options.fetchFn ?? defaultFetch
    if (!options.bypassCache) {
      const cached = trustedRelaysCache.get(authIssuer)
      if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.relays
    }
    try {
      const res = await fetchJsonWithTimeout<{ trustedRelays?: unknown }>(
        fetchFn,
        `${authIssuer}/v1/providers`,
        { headers: { accept: 'application/json' }, ...(options.signal ? { signal: options.signal } : {}) },
        authInfoTimeoutMs,
      )
      if (!res.ok) return []
      const json = res.json
      const relays = Array.isArray(json?.trustedRelays)
        ? json.trustedRelays
          .map(entry => (typeof entry === 'string' ? normalizeCloudAuthIssuer(entry) : null))
          .filter((entry): entry is string => entry !== null)
        : []
      trustedRelaysCache.set(authIssuer, { at: now(), relays })
      return relays
    } catch {
      return []
    }
  }

  const fetchRelayAuthInfo = async (relayWsUrl: string, fetchFn: typeof fetch = defaultFetch): Promise<RelayAuthInfo> => {
    const probed = await probeRelayAuthInfo(relayWsUrl, { fetchFn })
    return probed.info
  }

  const resolveRelayTokenIssuer = async (
    relayWsUrl: string,
    options: { bypassCache?: boolean; fetchFn?: typeof fetch; sessionIssuer?: string; signal?: AbortSignal } = {},
  ): Promise<string | null> => {
    if (!canSendCloudTokenToRelay(relayWsUrl)) return null
    const normalizedSession = options.sessionIssuer !== undefined ? normalizeCloudAuthIssuer(options.sessionIssuer) : null
    if (options.sessionIssuer !== undefined && normalizedSession === null) return null
    const probed = await probeRelayAuthInfo(relayWsUrl, options)
    if (probed.ok) {
      if ((probed.info.authMode === 'optional' || probed.info.authMode === 'required') && probed.info.authIssuer) {
        const advertisedIssuer = probed.info.authIssuer
        if (normalizedSession !== null && advertisedIssuer !== normalizedSession) return null
        if (isRelayTrustedForIssuer(relayWsUrl, advertisedIssuer)) {
          return advertisedIssuer
        }
        const trustedRelays = await fetchIssuerTrustedRelays(advertisedIssuer, options)
        return isRelayTrustedForIssuer(relayWsUrl, advertisedIssuer, trustedRelays)
          ? advertisedIssuer
          : null
      }
      return null
    }
    if (isOfficialRelayUrl(relayWsUrl) && (normalizedSession === null || normalizedSession === DEFAULT_CLOUD_AUTH_ISSUER)) {
      return DEFAULT_CLOUD_AUTH_ISSUER
    }
    return null
  }

  const fetchCloudAuthProviders = async (
    rawIssuer: string = DEFAULT_CLOUD_AUTH_ISSUER,
    fetchFn: typeof fetch = defaultFetch,
  ): Promise<{ providers: { id: CloudAuthProviderId; label: string }[]; reachable: boolean }> => {
    const safeIssuer = normalizeCloudAuthIssuer(rawIssuer)
    const fallback = CLOUD_AUTH_PROVIDERS.map(id => ({
      id,
      label: id === 'github' ? 'GitHub' : id === 'zhihu' ? 'Zhihu' : 'Google',
    }))
    if (!safeIssuer) return { providers: fallback, reachable: false }
    try {
      const res = await fetchJsonWithTimeout<{ providers?: { id?: unknown; label?: unknown }[] }>(
        fetchFn,
        `${safeIssuer}/v1/providers`,
        { headers: { accept: 'application/json' } },
        authInfoTimeoutMs,
      )
      if (!res.ok || !res.json) return { providers: fallback, reachable: false }
      const json = res.json
      const items = Array.isArray(json?.providers)
        ? json.providers
          .filter((entry): entry is { id: CloudAuthProviderId; label?: string } => (
            Boolean(entry) && typeof entry.id === 'string' && (CLOUD_AUTH_PROVIDERS as readonly string[]).includes(entry.id)
          ))
          .map(entry => ({
            id: entry.id,
            label: typeof entry.label === 'string' && entry.label ? entry.label : entry.id,
          }))
        : []
      return { providers: items, reachable: true }
    } catch {
      return { providers: fallback, reachable: false }
    }
  }

  const loadCloudSession = async (): Promise<StoredCloudSession | null> => {
    try {
      const raw = await deps.store.getItemAsync(SESSION_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<StoredCloudSession>
      const safeIssuer = normalizeCloudAuthIssuer(parsed?.issuer)
      if (!safeIssuer || typeof parsed?.refreshToken !== 'string' || parsed.refreshToken === '') return null
      return {
        issuer: safeIssuer,
        refreshToken: parsed.refreshToken,
        user: parsed.user ?? null,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : now(),
      }
    } catch {
      return null
    }
  }

  const clearCloudSession = async (): Promise<void> => {
    sessionGen += 1
    cachedAccess = null
    recentSuccess = null
    await withSessionLock(async () => {
      await deps.store.deleteItemAsync(SESSION_KEY).catch(() => {})
    })
    notifySession()
  }

  const savePending = async (flow: PendingAuthFlow, isWeb: boolean): Promise<void> => {
    const serialized = JSON.stringify(flow)
    const webStore = isWeb ? deps.getSessionStorage?.() ?? null : null
    if (webStore) { webStore.setItem(PENDING_KEY, serialized); return }
    await deps.store.setItemAsync(PENDING_KEY, serialized)
  }

  const loadPending = async (isWeb: boolean): Promise<PendingAuthFlow | null> => {
    try {
      const webStore = isWeb ? deps.getSessionStorage?.() ?? null : null
      const raw = webStore ? webStore.getItem(PENDING_KEY) : await deps.store.getItemAsync(PENDING_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<PendingAuthFlow>
      if (typeof parsed?.state !== 'string' || typeof parsed.codeVerifier !== 'string' || typeof parsed.issuer !== 'string' || typeof parsed.redirectUri !== 'string') {
        return null
      }
      return parsed as PendingAuthFlow
    } catch {
      return null
    }
  }

  const clearPending = async (isWeb: boolean): Promise<void> => {
    const webStore = isWeb ? deps.getSessionStorage?.() ?? null : null
    if (webStore) { webStore.removeItem(PENDING_KEY); return }
    await deps.store.deleteItemAsync(PENDING_KEY).catch(() => {})
  }

  const loadPendingCloudSignIn = async (isWeb: boolean): Promise<PendingCloudSignIn | null> => {
    const readGen = authGen
    const pending = await loadPending(isWeb)
    if (!pending) return null
    const createdAt = typeof pending.createdAt === 'number' ? pending.createdAt : 0
    if (now() - createdAt > PENDING_TTL_MS) {
      if (authGen === readGen) await clearPending(isWeb)
      return null
    }
    return {
      provider: pending.provider,
      issuer: pending.issuer,
      authUrl: typeof pending.authUrl === 'string' ? pending.authUrl : '',
      pendingOffer: typeof pending.pendingOffer === 'string' ? pending.pendingOffer : null,
      createdAt,
      expiresAt: createdAt + PENDING_TTL_MS,
    }
  }

  const cancelCloudSignIn = async (isWeb: boolean): Promise<void> => {
    authGen += 1
    lastAuthError = null
    recentSuccess = null
    await clearPending(isWeb)
    notifyUi()
  }

  const beginCloudSignIn = async (options: {
    provider: CloudAuthProviderId
    issuer?: string
    isWeb: boolean
    webRedirectUri?: string
    pendingOffer?: string | null
  }): Promise<string> => {
    const issuer = normalizeCloudAuthIssuer(options.issuer || DEFAULT_CLOUD_AUTH_ISSUER)
    if (issuer === null) {
      throw new Error('Auth server address must use https://')
    }
    authGen += 1
    const myGen = authGen
    lastAuthError = null
    recentSuccess = null
    const state = randomToken(24)
    const codeVerifier = randomToken(48)
    const codeChallenge = await pkceChallengeS256(codeVerifier, deps.digestSha256)
    const redirectUri = options.isWeb
      ? (options.webRedirectUri || 'https://relay.dsbot.app/web/')
      : MOBILE_AUTH_REDIRECT_URI

    const url = new URL(`${issuer}/v1/oauth/${options.provider}/start`)
    url.searchParams.set('client_type', options.isWeb ? 'web' : 'mobile')
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('client_state', state)
    const authUrl = url.toString()

    if (authGen !== myGen) return authUrl
    await savePending({
      provider: options.provider,
      issuer,
      state,
      codeVerifier,
      redirectUri,
      authUrl,
      pendingOffer: options.pendingOffer ?? null,
      createdAt: now(),
    }, options.isWeb)
    if (authGen === myGen) notifyUi()
    return authUrl
  }

  const revokeDiscardedRefreshToken = (issuer: string, refreshToken: string, fetchFn: typeof fetch) => {
    void fetchJsonWithTimeout(fetchFn, `${issuer}/v1/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    }, tokenTimeoutMs, { unref: true }).catch(() => {})
  }

  const completeCloudSignIn = async (
    callback: { code?: string; error?: string; state: string },
    options: { isWeb: boolean; fetchFn?: typeof fetch },
  ): Promise<CompleteCloudSignInResult> => {
    const dedupKey = `${options.isWeb ? 'w' : 'n'}:${callback.state}:${callback.code ?? ''}:${callback.error ?? ''}`
    if (recentSuccess && recentSuccess.key === dedupKey && now() - recentSuccess.at < 30_000) {
      return { ok: true, session: recentSuccess.result.session, pendingOffer: null }
    }
    const existing = inflightCompletions.get(dedupKey)
    if (existing) return existing

    const run = (async (): Promise<CompleteCloudSignInResult> => {
      // Capture authGen BEFORE any await so cancelCloudSignIn / beginCloudSignIn racing
      // with loadPending or token exchange cannot let a stale completion commit or clobber state.
      const myGen = authGen
      const fetchFn = options.fetchFn ?? defaultFetch
      const fail = (error: string, pendingOffer: string | null): CompleteCloudSignInResult => {
        if (authGen === myGen) {
          lastAuthError = error
          notifyUi()
        }
        return { ok: false, error, pendingOffer }
      }
      const clearPendingIfCurrent = async () => {
        if (authGen === myGen) await clearPending(options.isWeb)
      }

      const pending = await loadPending(options.isWeb)
      if (authGen !== myGen) {
        return { ok: false, error: 'Sign-in was cancelled.', pendingOffer: null }
      }
      if (!pending) {
        // Avoid surfacing a bogus error banner when an already-signed-in device receives
        // an unsolicited or stale (>30s) duplicate callback with no active sign-in flow.
        const existingSession = await loadCloudSession()
        if (existingSession !== null) {
          return { ok: false, error: 'Sign-in could not be verified. Please try again.', pendingOffer: null }
        }
        return fail('Sign-in could not be verified. Please try again.', null)
      }
      if (now() - pending.createdAt > PENDING_TTL_MS) {
        await clearPendingIfCurrent()
        return fail('Sign-in expired. Please try again.', pending.pendingOffer ?? null)
      }
      // Verify state BEFORE clearing pending so a spoofed/unsolicited callback
      // cannot cancel an in-flight legitimate sign-in attempt.
      if (pending.state !== callback.state) {
        return fail('Sign-in could not be verified. Please try again.', null)
      }

      const safeIssuer = normalizeCloudAuthIssuer(pending.issuer)
      const pendingOffer = pending.pendingOffer ?? null
      if (!safeIssuer) {
        await clearPendingIfCurrent()
        return fail('Auth server address must use https://', pendingOffer)
      }
      if (callback.error) {
        await clearPendingIfCurrent()
        const errorMessage = callback.error === 'access_denied'
          ? 'Sign-in was cancelled.'
          : callback.error === 'expired_state'
            ? 'Sign-in expired. Please try again.'
            : 'Sign-in failed. Please try again.'
        return fail(errorMessage, pendingOffer)
      }
      if (!callback.code) {
        await clearPendingIfCurrent()
        return fail('Missing authorization code.', pendingOffer)
      }

      let res: {
        ok: boolean
        status: number
        json: {
          access_token?: string
          refresh_token?: string
          expires_in?: number
          user?: CloudAuthUser
        } | null
      }
      try {
        res = await fetchJsonWithTimeout(fetchFn, `${safeIssuer}/v1/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            grant_type: 'authorization_code',
            code: callback.code,
            redirect_uri: pending.redirectUri,
            code_verifier: pending.codeVerifier,
            device_label: options.isWeb ? 'Web remote' : 'Mobile app',
          }),
        }, tokenTimeoutMs)
      } catch {
        if (authGen !== myGen) {
          return { ok: false, error: 'Sign-in was cancelled.', pendingOffer: null }
        }
        // Keep pending flow intact on transient network errors so the user can retry.
        return fail('Could not reach the sign-in server. Check your network and try again.', pendingOffer)
      }

      const json = res.json
      if (authGen !== myGen) {
        if (res.ok && typeof json?.refresh_token === 'string') {
          revokeDiscardedRefreshToken(safeIssuer, json.refresh_token, fetchFn)
        }
        return { ok: false, error: 'Sign-in was cancelled.', pendingOffer: null }
      }
      if (!res.ok) {
        if (res.status >= 500 || res.status === 429) {
          return fail('Could not reach the sign-in server. Check your network and try again.', pendingOffer)
        }
        await clearPendingIfCurrent()
        return fail('Could not finish signing in. Please try again.', pendingOffer)
      }
      if (typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') {
        await clearPendingIfCurrent()
        return fail('Could not finish signing in. Please try again.', pendingOffer)
      }

      const ttlSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) ? json.expires_in : 900
      const session: StoredCloudSession = {
        issuer: pending.issuer,
        refreshToken: json.refresh_token,
        user: json.user ?? null,
        updatedAt: now(),
      }
      const success: Extract<CompleteCloudSignInResult, { ok: true }> = { ok: true, session, pendingOffer }
      let commitState: 'committed' | 'cancelled'
      try {
        commitState = await withSessionLock(async () => {
          if (authGen !== myGen) return 'cancelled'
          let previousRaw: string | null = null
          try { previousRaw = await deps.store.getItemAsync(SESSION_KEY) } catch { previousRaw = null }
          if (authGen !== myGen) return 'cancelled'
          // Persist BEFORE mutating in-memory sessionGen/cachedAccess so storage failure leaves no half-written state.
          await deps.store.setItemAsync(SESSION_KEY, JSON.stringify(session))
          if (authGen !== myGen) {
            if (previousRaw !== null) await deps.store.setItemAsync(SESSION_KEY, previousRaw).catch(() => {})
            else await deps.store.deleteItemAsync(SESSION_KEY).catch(() => {})
            return 'cancelled'
          }
          sessionGen += 1
          cachedAccess = {
            issuer: pending.issuer,
            token: json.access_token!,
            expiresAt: now() + ttlSec * 1000,
          }
          await clearPending(options.isWeb)
          lastAuthError = null
          recentSuccess = { key: dedupKey, result: success, at: now() }
          return 'committed'
        })
      } catch {
        revokeDiscardedRefreshToken(safeIssuer, json.refresh_token, fetchFn)
        return fail('Could not finish signing in. Please try again.', pendingOffer)
      }
      if (commitState !== 'committed') {
        revokeDiscardedRefreshToken(safeIssuer, json.refresh_token, fetchFn)
        return { ok: false, error: 'Sign-in was cancelled.', pendingOffer: null }
      }
      notifySession()
      return success
    })()

    inflightCompletions.set(dedupKey, run)
    try {
      return await run
    } finally {
      inflightCompletions.delete(dedupKey)
    }
  }

  const completeCloudSignInFromUrl = async (
    rawUrl: string,
    options: { isWeb?: boolean; fetchFn?: typeof fetch } = {},
  ): Promise<CompleteCloudSignInResult> => {
    const parsed = parseMobileAuthCallbackUrl(rawUrl)
    if (!parsed) {
      return { ok: false, error: 'That is not a DS Bot sign-in callback link.', pendingOffer: null }
    }
    return completeCloudSignIn(parsed, { isWeb: options.isWeb ?? false, fetchFn: options.fetchFn })
  }

  const getCloudAccessToken = async (
    options: { issuer?: string; forceRefresh?: boolean; fetchFn?: typeof fetch } = {},
  ): Promise<string | undefined> => {
    const fetchFn = options.fetchFn ?? defaultFetch
    // Taken before the session is read, so a sign-out during the read still counts.
    const gen = sessionGen
    const session = await loadCloudSession()
    if (!session) return undefined
    const expectedIssuer = options.issuer?.replace(/\/+$/, '')
    if (expectedIssuer && session.issuer !== expectedIssuer) return undefined

    if (!options.forceRefresh && cachedAccess && cachedAccess.issuer === session.issuer && now() + TOKEN_REFRESH_MARGIN_MS < cachedAccess.expiresAt) {
      return cachedAccess.token
    }
    if (refreshInFlight !== null) return refreshInFlight

    refreshInFlight = (async () => {
      const res = await fetchJsonWithTimeout<{
        access_token?: string
        refresh_token?: string
        expires_in?: number
        user?: CloudAuthUser
      }>(fetchFn, `${session.issuer}/v1/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: session.refreshToken }),
      }, tokenTimeoutMs)
      const json = res.json
      if (gen !== sessionGen) return undefined
      if (!res.ok) {
        if (res.status === 400 || res.status === 401) {
          const cleared = await withSessionLock(async () => {
            if (gen !== sessionGen) return false
            sessionGen += 1
            cachedAccess = null
            recentSuccess = null
            await deps.store.deleteItemAsync(SESSION_KEY).catch(() => {})
            return true
          })
          if (cleared) notifySession()
        }
        return undefined
      }
      if (typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') return undefined
      const ttlSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) ? json.expires_in : 900
      // Rotating a refresh token does not change the signed-in session; notifying
      // cloud-auth listeners here would tear down the live or in-flight relay socket.
      const saved = await withSessionLock(async () => {
        if (gen !== sessionGen) return false
        await deps.store.setItemAsync(SESSION_KEY, JSON.stringify({
          issuer: session.issuer,
          refreshToken: json.refresh_token,
          user: json.user ?? session.user,
          updatedAt: now(),
        }))
        if (gen !== sessionGen) return false
        cachedAccess = {
          issuer: session.issuer,
          token: json.access_token!,
          expiresAt: now() + ttlSec * 1000,
        }
        return true
      })
      if (!saved || gen !== sessionGen) return undefined
      return json.access_token
    })()
      .catch(() => undefined)
      .finally(() => { refreshInFlight = null })

    return refreshInFlight
  }

  const signOutCloudAuth = async (fetchFn: typeof fetch = defaultFetch): Promise<void> => {
    authGen += 1
    sessionGen += 1
    lastAuthError = null
    const session = await loadCloudSession()
    await clearCloudSession()
    if (session) {
      await fetchJsonWithTimeout(fetchFn, `${session.issuer}/v1/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ refresh_token: session.refreshToken }),
      }, tokenTimeoutMs).catch(() => {})
    }
  }

  return {
    onCloudAuthChange,
    onCloudAuthUiChange,
    getLastCloudAuthError,
    clearCloudAuthError,
    invalidateRelayAuthInfo,
    fetchRelayAuthInfo,
    resolveRelayTokenIssuer,
    fetchCloudAuthProviders,
    loadCloudSession,
    clearCloudSession,
    loadPendingCloudSignIn,
    cancelCloudSignIn,
    beginCloudSignIn,
    completeCloudSignIn,
    completeCloudSignInFromUrl,
    getCloudAccessToken,
    signOutCloudAuth,
  }
}
