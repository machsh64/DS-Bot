// Pure mobile official-announcements engine: static feed fetching with mirror fallback
// and ETag support, local dismissed-ID persistence, opt-out preference, and modal state.
// Kept React-Native-free so unit tests run directly under Node 24.
import {
  DEFAULT_ANNOUNCEMENT_URLS,
  MAX_ANNOUNCEMENTS_BYTES,
  MAX_DISMISSED_IDS,
  detectAnnouncementChannel,
  filterEligibleAnnouncements,
  mergeDismissedIds,
  parseAnnouncementSourceUrls,
  parseAnnouncementsDocument,
  type AnnouncementEntry,
} from '../../../ds-bot/src/shared/announcements.js'
import { readBoundedText } from '../../../ds-bot/src/shared/http-bounded-text.js'
import { isPublicIpAddress } from '../../../link/src/push.ts'

export const ANNOUNCEMENTS_STATE_KEY = 'dsbot.announcements.v1'
export const ANNOUNCEMENTS_PREF_KEY = 'announcements'
export const MOBILE_ANNOUNCEMENTS_POLL_MS = 30 * 60_000
export const MOBILE_ANNOUNCEMENTS_TIMEOUT_MS = 10_000
export const MOBILE_MIN_MANUAL_REFRESH_GAP_MS = 5_000
const MAX_REDIRECTS = 3

// Expo/Metro only statically inlines direct literal `process.env.EXPO_PUBLIC_*` member accesses.
function defaultMobileEnv(): Record<string, string | undefined> | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined
  return {
    EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED: process.env.EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED,
    EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: process.env.EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL,
    DS_BOT_ANNOUNCEMENTS_DISABLED: process.env.DS_BOT_ANNOUNCEMENTS_DISABLED,
    DS_BOT_ANNOUNCEMENTS_URL: process.env.DS_BOT_ANNOUNCEMENTS_URL,
  }
}

function isValidMobileFeedUrl(urlText: string, allowHttp = false): boolean {
  let parsed: URL
  try {
    parsed = new URL(urlText)
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) return false
  if (allowHttp) return true
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/u, '').toLowerCase()
  if (!bareHost || bareHost === 'localhost' || bareHost.endsWith('.localhost') || bareHost.endsWith('.local')) {
    return false
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/iu.test(bareHost)) return false
  const looksLikeIpLiteral = bareHost.includes(':') || /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){1,3}$/iu.test(bareHost)
  if (looksLikeIpLiteral && !isPublicIpAddress(bareHost)) return false
  return true
}

export interface AnnouncementsStorage {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
}

export interface MobileAnnouncementPersistedState {
  version: 1
  dismissedIds: string[]
  cached: {
    fetchedAt: number | null
    sourceUrl: string | null
    etag: string | null
    items: AnnouncementEntry[]
  }
}

export interface MobileAnnouncementSnapshot {
  loaded: boolean
  enabled: boolean
  effectiveEnabled: boolean
  disabledByEnv: string | null
  checkedAt: number | null
  checking: boolean
  pending: AnnouncementEntry[]
  active: AnnouncementEntry[]
  modal: {
    open: boolean
    mode: 'auto' | 'manual'
    items: AnnouncementEntry[]
  }
}

export type FeedFetchResult =
  | { status: 'ok'; sourceUrl: string; etag: string | null; items: AnnouncementEntry[] }
  | { status: 'not-modified'; sourceUrl: string; etag: string | null }
  | { status: 'failed' }

export function mobileAnnouncementsDisabledByEnv(env: Record<string, string | undefined> | undefined = defaultMobileEnv()): string | null {
  if (!env) return null
  if (typeof env.EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED === 'string' && env.EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED !== '') {
    return 'EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED'
  }
  if (typeof env.DS_BOT_ANNOUNCEMENTS_DISABLED === 'string' && env.DS_BOT_ANNOUNCEMENTS_DISABLED !== '') {
    return 'DS_BOT_ANNOUNCEMENTS_DISABLED'
  }
  return null
}

export function resolveMobileAnnouncementUrls(
  env: Record<string, string | undefined> | undefined = defaultMobileEnv(),
  { allowHttp = false }: { allowHttp?: boolean } = {},
): string[] {
  const publicOverride = typeof env?.EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL === 'string'
    ? env.EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL.trim()
    : ''
  const override = publicOverride !== '' ? publicOverride : env?.DS_BOT_ANNOUNCEMENTS_URL
  return parseAnnouncementSourceUrls(override, { defaults: DEFAULT_ANNOUNCEMENT_URLS, allowHttp })
}

export async function fetchAnnouncementsFromSources(
  urls: string[],
  {
    etag = null,
    cachedSourceUrl = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = MOBILE_ANNOUNCEMENTS_TIMEOUT_MS,
    allowHttp = false,
    signal,
  }: {
    etag?: string | null
    cachedSourceUrl?: string | null
    fetchImpl?: typeof fetch
    timeoutMs?: number
    allowHttp?: boolean
    signal?: AbortSignal
  } = {},
): Promise<FeedFetchResult> {
  if (typeof fetchImpl !== 'function' || urls.length === 0) return { status: 'failed' }
  // On browser Web, `redirect: 'manual'` yields opaque redirects and `If-None-Match`
  // triggers non-safelisted CORS preflights (browser HTTP cache already handles ETag).
  const isBrowserWeb = typeof document !== 'undefined'
  for (const url of urls) {
    if (signal?.aborted) return { status: 'failed' }
    if (!isValidMobileFeedUrl(url, allowHttp)) continue
    const controller = new AbortController()
    const onParentAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    let currentUrl = url
    let currentEtag = !isBrowserWeb && cachedSourceUrl === url && etag ? etag : null
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const response = await fetchImpl(currentUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(currentEtag ? { 'If-None-Match': currentEtag } : {}),
          },
          redirect: isBrowserWeb ? 'follow' : 'manual',
          signal: controller.signal,
        })
        if (response.type === 'opaqueredirect') {
          await response.body?.cancel?.().catch(() => {})
          break
        }
        if (response.status >= 300 && response.status < 400 && response.status !== 304) {
          const location = response.headers?.get?.('location')
          await response.body?.cancel?.().catch(() => {})
          if (!location || hop === MAX_REDIRECTS) break
          const nextUrl = new URL(location, currentUrl).toString()
          if (!isValidMobileFeedUrl(nextUrl, allowHttp)) break
          if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
            currentEtag = null
          }
          currentUrl = nextUrl
          continue
        }
        if (typeof response.url === 'string' && response.url !== '' && !isValidMobileFeedUrl(response.url, allowHttp)) {
          await response.body?.cancel?.().catch(() => {})
          break
        }
        const finalUrl = typeof response.url === 'string' && response.url !== '' ? response.url : currentUrl
        const sameOrigin = (() => {
          try {
            return new URL(finalUrl).origin === new URL(url).origin
          } catch {
            return false
          }
        })()
        if (response.status === 304) {
          await response.body?.cancel?.().catch(() => {})
          return {
            status: 'not-modified',
            sourceUrl: url,
            etag: sameOrigin ? (response.headers?.get?.('etag') ?? currentEtag) : null,
          }
        }
        if (!response.ok) {
          await response.body?.cancel?.().catch(() => {})
          break
        }
        const text = await readBoundedText(response, MAX_ANNOUNCEMENTS_BYTES, {
          overflowError: () => new Error('Announcements feed too large'),
        })
        const doc = parseAnnouncementsDocument(JSON.parse(text))
        return {
          status: 'ok',
          sourceUrl: url,
          etag: sameOrigin ? (response.headers?.get?.('etag') ?? null) : null,
          items: doc.announcements as AnnouncementEntry[],
        }
      }
    } catch {
      // Fall back to the next mirror URL.
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onParentAbort)
    }
  }
  return { status: 'failed' }
}

function emptyPersisted(): MobileAnnouncementPersistedState {
  return {
    version: 1,
    dismissedIds: [],
    cached: { fetchedAt: null, sourceUrl: null, etag: null, items: [] },
  }
}

function parsePersisted(rawText: string | null): MobileAnnouncementPersistedState {
  if (!rawText) return emptyPersisted()
  try {
    const raw = JSON.parse(rawText) as Partial<MobileAnnouncementPersistedState>
    if (!raw || typeof raw !== 'object') return emptyPersisted()
    const dismissedIds = mergeDismissedIds([], raw.dismissedIds, MAX_DISMISSED_IDS)
    let items: AnnouncementEntry[] = []
    if (Array.isArray(raw.cached?.items)) {
      try {
        items = parseAnnouncementsDocument({ schemaVersion: 1, announcements: raw.cached.items }).announcements as AnnouncementEntry[]
      } catch {
        items = []
      }
    }
    return {
      version: 1,
      dismissedIds,
      cached: {
        fetchedAt: typeof raw.cached?.fetchedAt === 'number' && Number.isFinite(raw.cached.fetchedAt) ? raw.cached.fetchedAt : null,
        sourceUrl: typeof raw.cached?.sourceUrl === 'string' && raw.cached.sourceUrl ? raw.cached.sourceUrl : null,
        etag: typeof raw.cached?.etag === 'string' && raw.cached.etag ? raw.cached.etag : null,
        items,
      },
    }
  } catch {
    return emptyPersisted()
  }
}

export function createMobileAnnouncementStore({
  storage,
  readEnabled,
  writeEnabled,
  getVersion,
  getPlatform,
  env,
  allowHttp = false,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = MOBILE_ANNOUNCEMENTS_TIMEOUT_MS,
}: {
  storage: AnnouncementsStorage
  readEnabled: () => Promise<boolean>
  writeEnabled: (enabled: boolean) => Promise<void>
  getVersion: () => string
  getPlatform: () => string | string[]
  env?: Record<string, string | undefined>
  allowHttp?: boolean
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
}) {
  let persisted = emptyPersisted()
  let loaded = false
  let loadPromise: Promise<MobileAnnouncementSnapshot> | null = null
  let persistQueue: Promise<void> = Promise.resolve()
  let enabledWriteQueue: Promise<void> = Promise.resolve()
  let enabledSeq = 0
  let enabled = true
  let checking = false
  let lastManualCheckAt = 0
  let inFlight: Promise<MobileAnnouncementSnapshot> | null = null
  let inFlightController: AbortController | null = null
  let modal: MobileAnnouncementSnapshot['modal'] = { open: false, mode: 'manual', items: [] }
  const snoozedIds = new Set<string>()
  const listeners = new Set<() => void>()

  const disabledByEnv = () => mobileAnnouncementsDisabledByEnv(env)
  const effectiveEnabled = () => disabledByEnv() === null && enabled

  const computeLists = () => {
    const version = getVersion()
    const base = {
      platform: getPlatform(),
      version,
      channel: detectAnnouncementChannel(version),
      now: now(),
      dismissedIds: persisted.dismissedIds,
    }
    const active = effectiveEnabled()
      ? (filterEligibleAnnouncements(persisted.cached.items, { ...base, includeDismissed: true }) as AnnouncementEntry[])
      : []
    const pending = effectiveEnabled()
      ? (filterEligibleAnnouncements(persisted.cached.items, { ...base, includeDismissed: false }) as AnnouncementEntry[])
      : []
    return { active, pending }
  }

  const buildSnapshot = (): MobileAnnouncementSnapshot => {
    const { active, pending } = computeLists()
    return {
      loaded,
      enabled,
      effectiveEnabled: effectiveEnabled(),
      disabledByEnv: disabledByEnv(),
      checkedAt: persisted.cached.fetchedAt,
      checking,
      pending,
      active,
      modal: modal.mode === 'manual' ? { ...modal, items: active } : modal,
    }
  }

  let snapshot = buildSnapshot()
  const publish = () => {
    snapshot = buildSnapshot()
    listeners.forEach(fn => fn())
  }

  const savePersisted = () => {
    const payload = JSON.stringify(persisted)
    const run = async () => {
      try {
        await storage.setItemAsync(ANNOUNCEMENTS_STATE_KEY, payload)
      } catch {
        // Storage write failures leave in-memory state intact without crashing UI.
      }
    }
    persistQueue = persistQueue.then(run, run)
    return persistQueue
  }

  const load = async (): Promise<MobileAnnouncementSnapshot> => {
    if (loaded) return snapshot
    if (loadPromise !== null) return loadPromise
    const pendingLoad = (async () => {
      const [rawState, prefEnabled] = await Promise.all([
        storage.getItemAsync(ANNOUNCEMENTS_STATE_KEY).catch(() => null),
        readEnabled().catch(() => true),
      ])
      persisted = parsePersisted(rawState)
      enabled = prefEnabled !== false
      loaded = true
      publish()
      return snapshot
    })()
    loadPromise = pendingLoad
    try {
      return await pendingLoad
    } finally {
      if (loadPromise === pendingLoad) loadPromise = null
    }
  }

  const maybeOpenAuto = () => {
    if (!loaded || !effectiveEnabled() || modal.open) return false
    const { pending } = computeLists()
    const unseen = pending.filter(item => !snoozedIds.has(item.id))
    if (unseen.length === 0) return false
    modal = { open: true, mode: 'auto', items: unseen }
    publish()
    return true
  }

  const refresh = async ({
    force = false,
    autoOpen = true,
    respectPollCooldown = true,
  }: {
    force?: boolean
    autoOpen?: boolean
    respectPollCooldown?: boolean
  } = {}): Promise<MobileAnnouncementSnapshot> => {
    await load()
    if (!effectiveEnabled()) return snapshot
    if (inFlight !== null && inFlightController && !inFlightController.signal.aborted) return inFlight
    const currentNow = now()
    if (!force && respectPollCooldown && persisted.cached.fetchedAt !== null && currentNow - persisted.cached.fetchedAt < MOBILE_ANNOUNCEMENTS_POLL_MS) {
      if (autoOpen) maybeOpenAuto()
      return snapshot
    }
    if (force && lastManualCheckAt > 0 && currentNow - lastManualCheckAt < MOBILE_MIN_MANUAL_REFRESH_GAP_MS) {
      return snapshot
    }
    if (force) lastManualCheckAt = currentNow

    const urls = resolveMobileAnnouncementUrls(env, { allowHttp })
    if (urls.length === 0) return snapshot

    const controller = new AbortController()
    inFlightController = controller
    checking = true
    publish()

    const run = async (): Promise<MobileAnnouncementSnapshot> => {
      try {
        const result = await fetchAnnouncementsFromSources(urls, {
          etag: persisted.cached.etag,
          cachedSourceUrl: persisted.cached.sourceUrl,
          fetchImpl,
          timeoutMs,
          allowHttp,
          signal: controller.signal,
        })
        if (controller.signal.aborted || !effectiveEnabled()) return snapshot
        const fetchedAt = now()
        if (result.status === 'not-modified') {
          persisted = {
            ...persisted,
            cached: { ...persisted.cached, fetchedAt, etag: result.etag ?? persisted.cached.etag },
          }
          await savePersisted()
        } else if (result.status === 'ok') {
          persisted = {
            ...persisted,
            cached: {
              fetchedAt,
              sourceUrl: result.sourceUrl,
              etag: result.etag,
              items: result.items,
            },
          }
          await savePersisted()
        }
        if (controller.signal.aborted || inFlightController !== controller || !effectiveEnabled()) {
          return snapshot
        }
        // Reconcile any open auto modal against withdrawn or expired notices (active set),
        // without dropping items merely dismissed mid-session via Next, and close if no pending items remain.
        if (modal.open && modal.mode === 'auto') {
          const { active, pending } = computeLists()
          const activeById = new Map(active.map(item => [item.id, item]))
          const pendingIds = new Set(pending.map(item => item.id))
          const nextItems = modal.items
            .map(item => activeById.get(item.id))
            .filter((item): item is AnnouncementEntry => item !== undefined)
          if (!effectiveEnabled() || nextItems.length === 0 || !nextItems.some(item => pendingIds.has(item.id))) {
            modal = { open: false, mode: 'manual', items: [] }
          } else {
            modal = { ...modal, items: nextItems }
          }
        }
        checking = false
        publish()
        if (autoOpen && effectiveEnabled()) maybeOpenAuto()
        return snapshot
      } finally {
        if (inFlightController === controller) {
          inFlightController = null
          inFlight = null
          if (checking) {
            checking = false
            publish()
          }
        }
      }
    }

    const promise = run()
    inFlight = promise
    return promise
  }

  const dismiss = async (ids: string | string[]): Promise<MobileAnnouncementSnapshot> => {
    await load()
    const list = Array.isArray(ids) ? ids : [ids]
    const next = mergeDismissedIds(persisted.dismissedIds, list, MAX_DISMISSED_IDS)
    const changed = next.length !== persisted.dismissedIds.length
      || next.some((id, idx) => id !== persisted.dismissedIds[idx])
    if (changed) {
      persisted = { ...persisted, dismissedIds: next }
      await savePersisted()
      publish()
    }
    return snapshot
  }

  const setEnabled = async (nextEnabled: boolean): Promise<MobileAnnouncementSnapshot> => {
    const seq = ++enabledSeq
    await load()
    if (seq !== enabledSeq) return snapshot
    enabled = nextEnabled
    if (!nextEnabled) {
      inFlightController?.abort()
      inFlightController = null
      inFlight = null
      checking = false
      if (modal.open && modal.mode === 'auto') {
        modal = { open: false, mode: 'manual', items: [] }
      }
    }
    publish()
    const runWrite = () => writeEnabled(nextEnabled).catch(() => {})
    const writePromise = enabledWriteQueue.then(runWrite, runWrite)
    enabledWriteQueue = writePromise
    await writePromise
    if (seq === enabledSeq && enabled && effectiveEnabled()) {
      void refresh({ force: false, autoOpen: true, respectPollCooldown: false })
    }
    return snapshot
  }

  const openManual = () => {
    modal = { open: true, mode: 'manual', items: computeLists().active }
    publish()
  }

  const closeModal = (mode?: 'auto' | 'manual') => {
    if (!modal.open) return
    if (mode !== undefined && modal.mode !== mode) return
    if (modal.mode === 'auto') {
      for (const item of modal.items) snoozedIds.add(item.id)
    }
    modal = { open: false, mode: 'manual', items: [] }
    publish()
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  const getSnapshot = () => snapshot

  return {
    load,
    refresh,
    dismiss,
    setEnabled,
    openManual,
    closeModal,
    maybeOpenAuto,
    subscribe,
    getSnapshot,
  }
}
