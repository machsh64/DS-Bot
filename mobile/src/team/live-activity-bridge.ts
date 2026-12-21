import { useEffect, useRef } from 'react'
import { AppState, Platform } from 'react-native'
import type { TeamState } from '../connection.ts'
import type { ChatTarget } from '../screens/TeamList.tsx'
import { onPrefsChange, readPrefs } from '../store.ts'
import { resolvedLang } from '../ui/i18n.ts'
import { useTeam } from './context.tsx'
import {
  buildLiveActivityPreviewPayload,
  emptyLiveActivitySnapshot,
  reduceLiveActivity,
  type LiveActivityPayload,
  type LiveActivitySnapshot,
} from './live-activity.ts'
import {
  clearNativeLiveActivity,
  getNativeLiveActivityStatus,
  isNativeLiveActivityAvailable,
  updateNativeLiveActivity,
} from './live-activity-native'
import { readNotifyPrefsFromRecord } from './notifications.ts'
import { clearIosBadge, refreshNotificationChannels } from './notifications-native'

const PREVIEW_HOLD_MS = 12_000

interface SyncInputs {
  team: TeamState | null
  hostId: string
  activeChat: ChatTarget | null
  isForeground: boolean
}

let snapshot: LiveActivitySnapshot = emptyLiveActivitySnapshot()
let activeHostId = ''
let lastSentJson: string | null = null
let settleTimer: ReturnType<typeof setTimeout> | null = null
let previewTimer: ReturnType<typeof setTimeout> | null = null
let previewUntilMs = 0
let latestInputs: SyncInputs | null = null
let opQueue: Promise<unknown> = Promise.resolve()

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = opQueue.then(fn, fn)
  opQueue = next.then(() => {}, () => {})
  return next
}

function clearTimers(): void {
  if (settleTimer !== null) {
    clearTimeout(settleTimer)
    settleTimer = null
  }
  if (previewTimer !== null) {
    clearTimeout(previewTimer)
    previewTimer = null
  }
}

export async function refreshNativeLocaleChannels(): Promise<void> {
  if (Platform.OS !== 'android') return
  await refreshNotificationChannels(resolvedLang())
}

export async function syncLiveActivityFromTeam(
  team: TeamState | null,
  options: {
    hostId: string
    activeChat: ChatTarget | null
    isForeground?: boolean
    force?: boolean
  },
): Promise<boolean> {
  const isForeground = options.isForeground ?? (AppState.currentState === 'active')
  latestInputs = {
    team,
    hostId: options.hostId,
    activeChat: options.activeChat,
    isForeground,
  }
  if (!isNativeLiveActivityAvailable()) return false

  return enqueue(async () => {
    if (options.hostId !== activeHostId) {
      if (settleTimer !== null) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      snapshot = emptyLiveActivitySnapshot()
      activeHostId = options.hostId
    }

    const rawPrefs = await readPrefs().catch(() => ({} as Record<string, string>))
    const prefs = readNotifyPrefsFromRecord(rawPrefs)
    const nowMs = Date.now()
    const result = reduceLiveActivity(team, {
      hostId: options.hostId,
      prefs,
      locale: resolvedLang(),
      isForeground,
      activeChat: options.activeChat,
      prevSnapshot: snapshot,
      nowMs,
    })
    snapshot = result.nextSnapshot

    if (settleTimer !== null) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
    if (result.settleDelayMs !== undefined && result.settleDelayMs > 0) {
      settleTimer = setTimeout(() => {
        settleTimer = null
        if (latestInputs !== null) {
          void syncLiveActivityFromTeam(latestInputs.team, {
            hostId: latestInputs.hostId,
            activeChat: latestInputs.activeChat,
            isForeground: AppState.currentState === 'active',
          })
        }
      }, result.settleDelayMs + 50)
    }

    // Preserve an active Settings preview until its timer expires unless real work starts or feature is disabled.
    if (previewUntilMs > nowMs && result.payload.enabled && !result.payload.active) {
      return true
    }
    if (result.payload.active || !result.payload.enabled) {
      previewUntilMs = 0
      if (previewTimer !== null) {
        clearTimeout(previewTimer)
        previewTimer = null
      }
    }

    const nextJson = JSON.stringify(result.payload)
    if (options.force !== true && nextJson === lastSentJson) {
      return true
    }
    lastSentJson = nextJson
    const outgoing: LiveActivityPayload = options.force === true
      ? { ...result.payload, forceRefresh: true }
      : result.payload
    return updateNativeLiveActivity(outgoing)
  })
}

export async function triggerLiveActivityPreview(): Promise<boolean> {
  if (!isNativeLiveActivityAvailable()) return false
  return enqueue(async () => {
    const payload = buildLiveActivityPreviewPayload(resolvedLang())
    const ok = await updateNativeLiveActivity(payload)
    if (!ok) return false
    previewUntilMs = Date.now() + PREVIEW_HOLD_MS
    lastSentJson = JSON.stringify(payload)
    if (previewTimer !== null) clearTimeout(previewTimer)
    previewTimer = setTimeout(() => {
      previewTimer = null
      previewUntilMs = 0
      if (latestInputs !== null) {
        void syncLiveActivityFromTeam(latestInputs.team, {
          hostId: latestInputs.hostId,
          activeChat: latestInputs.activeChat,
          isForeground: AppState.currentState === 'active',
          force: true,
        })
      } else {
        lastSentJson = null
        void clearNativeLiveActivity()
      }
    }, PREVIEW_HOLD_MS)
    return true
  })
}

export async function clearLiveActivitySession(): Promise<void> {
  clearTimers()
  previewUntilMs = 0
  snapshot = emptyLiveActivitySnapshot()
  lastSentJson = null
  await clearNativeLiveActivity()
}

export function useLiveActivitySync(activeChat: ChatTarget | null): void {
  const { team, computer } = useTeam()
  const hostId = computer?.hostDeviceId ?? ''
  const teamRef = useRef<TeamState | null>(team)
  const hostRef = useRef(hostId)
  const activeChatRef = useRef<ChatTarget | null>(activeChat)
  teamRef.current = team
  hostRef.current = hostId
  activeChatRef.current = activeChat

  useEffect(() => {
    if (!isNativeLiveActivityAvailable()) return
    void syncLiveActivityFromTeam(team, {
      hostId,
      activeChat,
      isForeground: AppState.currentState === 'active',
    })
  }, [team, hostId, activeChat?.kind, activeChat?.id])

  useEffect(() => {
    if (Platform.OS === 'web') return
    const offPrefs = onPrefsChange(() => {
      void refreshNativeLocaleChannels()
      void syncLiveActivityFromTeam(teamRef.current, {
        hostId: hostRef.current,
        activeChat: activeChatRef.current,
        isForeground: AppState.currentState === 'active',
        force: true,
      })
    })
    const appSub = AppState.addEventListener('change', next => {
      const foreground = next === 'active'
      if (foreground) {
        if (Platform.OS === 'ios') void clearIosBadge()
        void (async () => {
          await getNativeLiveActivityStatus(true).catch(() => null)
          if (AppState.currentState !== 'active') return
          await syncLiveActivityFromTeam(teamRef.current, {
            hostId: hostRef.current,
            activeChat: activeChatRef.current,
            isForeground: true,
            force: true,
          })
        })()
        return
      }
      void syncLiveActivityFromTeam(teamRef.current, {
        hostId: hostRef.current,
        activeChat: activeChatRef.current,
        isForeground: false,
        force: false,
      })
    })
    return () => {
      offPrefs()
      appSub.remove()
    }
  }, [])
}
