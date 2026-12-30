// Web storage for non-secret official announcements cache and dismissed IDs.
import type { AnnouncementsStorage } from './announcements-core.ts'

export const announcementsStorage: AnnouncementsStorage = {
  async getItemAsync(key: string): Promise<string | null> {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
    } catch {
      return null
    }
  },
  async setItemAsync(key: string, value: string): Promise<void> {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value)
    }
  },
}
