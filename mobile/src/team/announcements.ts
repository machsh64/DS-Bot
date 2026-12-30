import { useSyncExternalStore } from 'react'
import { AppState, Platform } from 'react-native'
import { readPrefs, writePrefs } from '../store.ts'
import { currentAppVersion } from './app-version.ts'
import {
  ANNOUNCEMENTS_PREF_KEY,
  MOBILE_ANNOUNCEMENTS_POLL_MS,
  createMobileAnnouncementStore,
  type MobileAnnouncementSnapshot,
} from './announcements-core.ts'
import { announcementsStorage } from './announcements-storage'

export type { MobileAnnouncementSnapshot }

const store = createMobileAnnouncementStore({
  storage: announcementsStorage,
  readEnabled: async () => {
    const prefs = await readPrefs()
    return prefs[ANNOUNCEMENTS_PREF_KEY] !== 'off'
  },
  writeEnabled: async (enabled) => {
    await writePrefs({ [ANNOUNCEMENTS_PREF_KEY]: enabled ? 'on' : 'off' })
  },
  getVersion: () => currentAppVersion(),
  getPlatform: () => (Platform.OS === 'ios' || Platform.OS === 'android' ? ['mobile', Platform.OS] : ['mobile', 'web']),
  // Expo/Metro only statically inlines direct literal `process.env.EXPO_PUBLIC_*` member accesses.
  env: {
    EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED: process.env.EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED,
    EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: process.env.EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL,
  },
})

let manualHostCount = 0
let manualOpenSeq = 0

export function registerManualAnnouncementHost(): () => void {
  manualHostCount += 1
  return () => {
    manualHostCount = Math.max(0, manualHostCount - 1)
    if (manualHostCount === 0) {
      manualOpenSeq += 1
      store.closeModal('manual')
    }
  }
}

export function useMobileAnnouncements(): MobileAnnouncementSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

export function openMobileAnnouncements(): void {
  const seq = ++manualOpenSeq
  void store.load().then(() => {
    if (seq === manualOpenSeq && manualHostCount > 0) {
      store.openManual()
    }
  })
}

export function closeMobileAnnouncements(mode?: 'auto' | 'manual'): void {
  if (!mode || mode === 'manual') manualOpenSeq += 1
  store.closeModal(mode)
}

export function dismissMobileAnnouncement(ids: string | string[]): Promise<MobileAnnouncementSnapshot> {
  return store.dismiss(ids)
}

export function refreshMobileAnnouncements(force = true): Promise<MobileAnnouncementSnapshot> {
  return store.refresh({ force, autoOpen: false })
}

export function setMobileAnnouncementsEnabled(enabled: boolean): Promise<MobileAnnouncementSnapshot> {
  return store.setEnabled(enabled)
}

/**
 * Starts periodic (chained after completion so no 30-minute tick is skipped by RTT drift)
 * and foreground-resume official announcement checks on mobile.
 * Returns a cleanup callback suitable for `useEffect`.
 */
export function startMobileAnnouncementMonitor(): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const scheduleNext = () => {
    if (stopped) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (stopped) return
      void store.refresh({ force: false, autoOpen: true, respectPollCooldown: false }).finally(scheduleNext)
    }, MOBILE_ANNOUNCEMENTS_POLL_MS)
  }

  void store.load()
    .then(() => (stopped ? undefined : store.refresh({ force: false, autoOpen: true, respectPollCooldown: true })))
    .finally(scheduleNext)

  const sub = AppState.addEventListener('change', (nextState) => {
    if (!stopped && nextState === 'active') {
      void store.refresh({ force: false, autoOpen: true, respectPollCooldown: true })
    }
  })
  return () => {
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    sub.remove()
  }
}
