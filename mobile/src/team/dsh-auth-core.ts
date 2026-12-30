import {
  DEFAULT_DSH_SERVER,
  DshApiClient,
  DshApiError,
  DshCredentialManager,
  dshDeviceIdFor,
  generateKeyPair,
  normalizeDshPlatform,
  normalizeDshServerUrl,
  type DeviceIdentity,
  type DshCredentials,
} from '../../../link/src/index.ts'

export { DEFAULT_DSH_SERVER, normalizeDshServerUrl }

export interface KeyValueStore {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

export type StoredDshSession = DshCredentials

export interface PendingDshSignIn {
  serverUrl: string
  qrId: string
  scanUrl: string
  startedAt: number
  expiresAt: number
  pendingOffer: string | null
}

const SESSIONS_KEY = 'dsbot.dsh.sessions'
const IDENTITIES_KEY = 'dsbot.dsh.identities'
const DEFAULT_POLL_INTERVAL_MS = 2_000

export function isDshComputer(computer: { protocol?: string; server?: string } | null | undefined): boolean {
  if (!computer) return false
  if (computer.protocol === 'dsh-remote') return true
  return typeof computer.server === 'string' && /^https?:\/\//i.test(computer.server.trim())
}

function parseJsonRecord(text: string | null): Record<string, unknown> {
  if (text === null || text === '') return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function validSession(value: unknown, expectedServer: string): value is StoredDshSession {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const s = value as Record<string, unknown>
  return s.serverUrl === expectedServer
    && typeof s.deviceId === 'string' && s.deviceId.length > 0
    && typeof s.identityKey === 'string' && s.identityKey.length > 0
    && typeof s.account === 'string' && s.account.length > 0
    && typeof s.accessToken === 'string' && s.accessToken.length >= 16
    && typeof s.refreshToken === 'string' && s.refreshToken.length >= 16
    && typeof s.accessTokenExpiresAt === 'number' && Number.isSafeInteger(s.accessTokenExpiresAt)
    && typeof s.refreshTokenExpiresAt === 'number' && Number.isSafeInteger(s.refreshTokenExpiresAt)
}

function validRotatedIdentity(value: unknown): value is DeviceIdentity {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const id = value as Record<string, unknown>
  if (typeof id.deviceId !== 'string' || typeof id.publicKey !== 'string' || typeof id.privateKey !== 'string') return false
  try { return dshDeviceIdFor(id.publicKey) === id.deviceId } catch { return false }
}

export function createDshAuthClient(deps: {
  store: KeyValueStore
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  now?: () => number
}) {
  const now = deps.now ?? Date.now
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const authListeners = new Set<() => void>()
  const uiListeners = new Set<() => void>()
  const managers = new Map<string, DshCredentialManager>()

  let authEpoch = 0
  let sessionEpoch = 0
  let lastError: string | null = null
  let pendingState: (PendingDshSignIn & { epoch: number; abort: AbortController; timer?: ReturnType<typeof setTimeout> }) | null = null
  let activeAuthAbort: AbortController | null = null
  let storeTail: Promise<unknown> = Promise.resolve()

  const withStoreLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = storeTail.then(fn, fn)
    storeTail = run.then(() => undefined, () => undefined)
    return run
  }

  const notifyUi = () => {
    for (const listener of [...uiListeners]) {
      try { listener() } catch {}
    }
  }

  const notifyAuth = () => {
    for (const listener of [...authListeners]) {
      try { listener() } catch {}
    }
    notifyUi()
  }

  const closePending = ({ abort = true }: { abort?: boolean } = {}) => {
    if (pendingState !== null) {
      const current = pendingState
      pendingState = null
      if (current.timer !== undefined) clearTimeout(current.timer)
    }
    if (abort && activeAuthAbort !== null) {
      const controller = activeAuthAbort
      activeAuthAbort = null
      try { controller.abort() } catch {}
    }
  }

  const readSessionsMap = async (): Promise<Record<string, StoredDshSession>> => {
    const raw = parseJsonRecord(await deps.store.getItemAsync(SESSIONS_KEY))
    const out: Record<string, StoredDshSession> = {}
    for (const [key, val] of Object.entries(raw)) {
      if (validSession(val, key)) out[key] = val
    }
    return out
  }

  const writeSessionIfEpoch = async (
    serverUrl: string,
    session: StoredDshSession,
    expectedEpoch: number,
    rotatedIdentity?: DeviceIdentity,
  ): Promise<boolean> => withStoreLock(async () => {
    if (expectedEpoch !== authEpoch) return false
    const prevIdentitiesRaw = rotatedIdentity !== undefined
      ? await deps.store.getItemAsync(IDENTITIES_KEY)
      : undefined
    if (rotatedIdentity !== undefined) {
      const idMap = parseJsonRecord(prevIdentitiesRaw ?? null)
      idMap[serverUrl] = rotatedIdentity
      await deps.store.setItemAsync(IDENTITIES_KEY, JSON.stringify(idMap))
    }
    try {
      const map = await readSessionsMap()
      map[serverUrl] = session
      await deps.store.setItemAsync(SESSIONS_KEY, JSON.stringify(map))
    } catch (error) {
      if (rotatedIdentity !== undefined) {
        try {
          if (prevIdentitiesRaw === null || prevIdentitiesRaw === undefined) {
            await deps.store.deleteItemAsync(IDENTITIES_KEY)
          } else {
            await deps.store.setItemAsync(IDENTITIES_KEY, prevIdentitiesRaw)
          }
        } catch {}
      }
      throw error
    }
    sessionEpoch += 1
    return true
  })

  const saveSessionIfMatches = async (serverUrl: string, next: StoredDshSession, previous: StoredDshSession): Promise<boolean> => withStoreLock(async () => {
    const map = await readSessionsMap()
    const current = map[serverUrl]
    if (!current || current.deviceId !== previous.deviceId || current.refreshToken !== previous.refreshToken) {
      return false
    }
    map[serverUrl] = next
    await deps.store.setItemAsync(SESSIONS_KEY, JSON.stringify(map))
    return true
  })

  const clearSessionIfMatches = async (
    serverUrl: string,
    expected: { deviceId?: string; refreshToken?: string } | null,
    expectedEpoch?: number,
    expectedSessionEpoch?: number,
  ): Promise<boolean> => withStoreLock(async () => {
    if (expectedEpoch !== undefined && expectedEpoch !== authEpoch) return false
    if (expectedSessionEpoch !== undefined && expectedSessionEpoch !== sessionEpoch) return false
    const map = await readSessionsMap()
    const current = map[serverUrl]
    if (!current) return false
    if (expected?.deviceId && current.deviceId !== expected.deviceId) return false
    if (expected?.refreshToken && current.refreshToken !== expected.refreshToken) return false
    delete map[serverUrl]
    if (Object.keys(map).length === 0) await deps.store.deleteItemAsync(SESSIONS_KEY)
    else await deps.store.setItemAsync(SESSIONS_KEY, JSON.stringify(map))
    return true
  })

  const getDshSessionEpoch = (): number => sessionEpoch

  const clearDshSession = async (
    serverUrl: string = DEFAULT_DSH_SERVER,
    expectedDeviceId?: string,
    expectedSessionEpoch?: number,
  ): Promise<boolean> => {
    let normalized: string
    try { normalized = normalizeDshServerUrl(serverUrl) } catch { return false }
    const cleared = await clearSessionIfMatches(
      normalized,
      expectedDeviceId ? { deviceId: expectedDeviceId } : null,
      undefined,
      expectedSessionEpoch,
    )
    if (cleared) notifyAuth()
    return cleared
  }

  const takeAndClearSession = async (
    serverUrl: string,
    expectedEpoch: number,
  ): Promise<{ cleared: boolean; existing: StoredDshSession | null }> => withStoreLock(async () => {
    if (expectedEpoch !== authEpoch) return { cleared: false, existing: null }
    const map = await readSessionsMap()
    const existing = map[serverUrl] ?? null
    if (existing !== null) {
      delete map[serverUrl]
      if (Object.keys(map).length === 0) await deps.store.deleteItemAsync(SESSIONS_KEY)
      else await deps.store.setItemAsync(SESSIONS_KEY, JSON.stringify(map))
    }
    return { cleared: true, existing }
  })

  const readRotatedIdentity = async (serverUrl: string): Promise<DeviceIdentity | undefined> => {
    const map = parseJsonRecord(await deps.store.getItemAsync(IDENTITIES_KEY))
    const entry = map[serverUrl]
    return validRotatedIdentity(entry) ? entry : undefined
  }

  const resolveDshClientIdentity = async (serverUrl: string, baseIdentity: DeviceIdentity): Promise<DeviceIdentity> => {
    const normalized = normalizeDshServerUrl(serverUrl)
    const rotated = await readRotatedIdentity(normalized)
    if (rotated !== undefined) return rotated
    return {
      deviceId: dshDeviceIdFor(baseIdentity.publicKey),
      publicKey: baseIdentity.publicKey,
      privateKey: baseIdentity.privateKey,
    }
  }

  const loadDshSession = async (serverUrl: string = DEFAULT_DSH_SERVER): Promise<StoredDshSession | null> => {
    let normalized: string
    try { normalized = normalizeDshServerUrl(serverUrl) } catch { return null }
    const map = await readSessionsMap()
    return map[normalized] ?? null
  }

  const getManager = (serverUrl: string): DshCredentialManager => {
    const existing = managers.get(serverUrl)
    if (existing !== undefined) return existing
    const api = new DshApiClient(serverUrl, { fetch: deps.fetchFn })
    const manager = new DshCredentialManager({
      api,
      now,
      load: () => loadDshSession(serverUrl),
      save: (next, previous) => saveSessionIfMatches(serverUrl, next, previous),
      clear: async (revoked) => {
        const cleared = await clearSessionIfMatches(serverUrl, revoked)
        if (cleared) notifyAuth()
      },
    })
    managers.set(serverUrl, manager)
    return manager
  }

  const getDshAccessToken = async (
    serverUrl: string = DEFAULT_DSH_SERVER,
    options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<string | null> => {
    const normalized = normalizeDshServerUrl(serverUrl)
    const creds = await getManager(normalized).getValidCredentials(options)
    return creds?.accessToken ?? null
  }

  const loadPendingDshSignIn = (serverUrl?: string): PendingDshSignIn | null => {
    if (pendingState === null) return null
    if (now() >= pendingState.expiresAt) {
      closePending()
      return null
    }
    if (serverUrl !== undefined) {
      let normalized: string
      try { normalized = normalizeDshServerUrl(serverUrl) } catch { return null }
      if (pendingState.serverUrl !== normalized) return null
    }
    return {
      serverUrl: pendingState.serverUrl,
      qrId: pendingState.qrId,
      scanUrl: pendingState.scanUrl,
      startedAt: pendingState.startedAt,
      expiresAt: pendingState.expiresAt,
      pendingOffer: pendingState.pendingOffer,
    }
  }

  const getLastDshAuthError = (): string | null => lastError
  const clearDshAuthError = (): void => { lastError = null }

  const beginDshSignIn = async (options: {
    serverUrl?: string
    identity: DeviceIdentity
    deviceName: string
    platform: string
    clientVersion?: string
    pendingOffer?: string | null
  }): Promise<PendingDshSignIn> => {
    const serverUrl = normalizeDshServerUrl(options.serverUrl ?? DEFAULT_DSH_SERVER)
    const epoch = ++authEpoch
    closePending()
    lastError = null
    const abort = new AbortController()
    activeAuthAbort = abort
    const api = new DshApiClient(serverUrl, { fetch: deps.fetchFn })
    const qr = await api.startOAuthQrLogin('dsbot', abort.signal)
    if (epoch !== authEpoch) {
      throw new Error('Sign-in was cancelled.')
    }
    const startedAt = now()
    const expiresAt = startedAt + qr.expiresIn * 1000
    const current = {
      serverUrl,
      qrId: qr.qrId,
      scanUrl: qr.scanUrl,
      startedAt,
      expiresAt,
      pendingOffer: options.pendingOffer ?? null,
      epoch,
      abort,
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
    }
    pendingState = current
    notifyUi()

    const schedulePoll = () => {
      if (pendingState !== current || epoch !== authEpoch) return
      if (now() >= expiresAt) {
        closePending()
        lastError = 'Sign-in expired. Please try again.'
        notifyUi()
        return
      }
      current.timer = setTimeout(async () => {
        current.timer = undefined
        if (pendingState !== current || epoch !== authEpoch) return
        try {
          const result = await api.pollOAuthQrLogin(current.qrId, abort.signal)
          if (pendingState !== current || epoch !== authEpoch) return
          if (result.status === 'pending') {
            schedulePoll()
            return
          }
          if (result.status === 'expired') {
            closePending()
            lastError = 'Sign-in expired. Please try again.'
            notifyUi()
            return
          }
          closePending({ abort: false })
          try {
            const { account } = await api.accountMe(result.token, abort.signal)
            if (epoch !== authEpoch) return
            let clientId = await resolveDshClientIdentity(serverUrl, options.identity)
            let rotatedIdentity: DeviceIdentity | undefined
            const descriptorFor = (id: DeviceIdentity) => ({
              deviceId: id.deviceId,
              name: options.deviceName.trim().slice(0, 64) || 'DS Bot Phone',
              role: 'client' as const,
              platform: normalizeDshPlatform(options.platform),
              identityKey: id.publicKey,
              clientVersion: options.clientVersion ?? '0.5.0',
            })
            let tokens
            try {
              tokens = await api.registerDevice(descriptorFor(clientId), result.token, abort.signal)
            } catch (error) {
              if (error instanceof DshApiError && error.code === 'DEVICE_REVOKED') {
                if (epoch !== authEpoch) return
                // Generate rotated keypair in memory; persist IDENTITIES_KEY only after
                // registerDevice succeeds (rolling back if SESSIONS_KEY write fails, with
                // openLink also guarding against crash-between-writes mismatch).
                const keys = generateKeyPair()
                clientId = { deviceId: dshDeviceIdFor(keys.publicKey), ...keys }
                rotatedIdentity = clientId
                tokens = await api.registerDevice(descriptorFor(clientId), result.token, abort.signal)
              } else {
                throw error
              }
            }
            if (epoch !== authEpoch) return
            const written = await writeSessionIfEpoch(serverUrl, {
              serverUrl,
              deviceId: clientId.deviceId,
              identityKey: clientId.publicKey,
              account,
              ...tokens,
            }, epoch, rotatedIdentity)
            if (!written || epoch !== authEpoch) return
            lastError = null
            notifyAuth()
          } finally {
            if (activeAuthAbort === abort) activeAuthAbort = null
          }
        } catch (error) {
          if (epoch !== authEpoch || abort.signal.aborted) return
          if (pendingState === current && error instanceof DshApiError && error.retryable && now() < expiresAt) {
            schedulePoll()
            return
          }
          closePending()
          lastError = error instanceof Error ? error.message : String(error)
          notifyUi()
        }
      }, pollIntervalMs)
      ;(current.timer as { unref?: () => void }).unref?.()
    }
    schedulePoll()

    return {
      serverUrl: current.serverUrl,
      qrId: current.qrId,
      scanUrl: current.scanUrl,
      startedAt: current.startedAt,
      expiresAt: current.expiresAt,
      pendingOffer: current.pendingOffer,
    }
  }

  const cancelDshSignIn = (): void => {
    authEpoch += 1
    closePending()
    lastError = null
    notifyUi()
  }

  const signOutDshAuth = async (serverUrl: string = DEFAULT_DSH_SERVER): Promise<void> => {
    const normalized = normalizeDshServerUrl(serverUrl)
    const epoch = ++authEpoch
    sessionEpoch += 1
    closePending()
    lastError = null
    // Local-first sign-out: atomically remove local credentials and notify UI BEFORE
    // best-effort remote revocation so slow networks, app exit, or subsequent login/cancel
    // actions can never leave stale local credentials persisted.
    const { cleared, existing } = await takeAndClearSession(normalized, epoch)
    if (!cleared) return
    notifyAuth()
    if (existing?.accessToken) {
      const api = new DshApiClient(normalized, { fetch: deps.fetchFn })
      await api.revokeSelf(existing.accessToken).catch(() => {})
    }
  }

  const onDshAuthChange = (listener: () => void): (() => void) => {
    authListeners.add(listener)
    return () => { authListeners.delete(listener) }
  }

  const onDshAuthUiChange = (listener: () => void): (() => void) => {
    uiListeners.add(listener)
    return () => { uiListeners.delete(listener) }
  }

  return {
    resolveDshClientIdentity,
    loadDshSession,
    getDshSessionEpoch,
    clearDshSession,
    getDshAccessToken,
    loadPendingDshSignIn,
    getLastDshAuthError,
    clearDshAuthError,
    beginDshSignIn,
    cancelDshSignIn,
    signOutDshAuth,
    onDshAuthChange,
    onDshAuthUiChange,
  }
}
