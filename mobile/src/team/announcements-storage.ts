// Native (iOS / Android) app-private file storage for non-secret official announcements
// cache and dismissed IDs. Avoids expo-secure-store's 2048-byte Keychain/Keystore limit
// and uses sibling temp-file staging + backup recovery so mid-write crashes never wipe state.
import { File, FileMode, Paths } from 'expo-file-system'
import type { AnnouncementsStorage } from './announcements-core.ts'

const FILE_NAME = 'dsbot-announcements.json'
const TEMP_FILE_NAME = 'dsbot-announcements.json.tmp'
const BACKUP_FILE_NAME = 'dsbot-announcements.json.bak'
const MAX_READ_BYTES = 1024 * 1024

function fileAt(name: string): File {
  return new File(Paths.document, name)
}

async function readUtf8(file: File): Promise<string | null> {
  if (!file.exists) return null
  const size = file.size
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0 || size > MAX_READ_BYTES) {
    return null
  }
  const handle = file.open(FileMode.ReadOnly)
  try {
    const bytes = await handle.readBytes(size)
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } finally {
    handle.close()
  }
}

async function writeUtf8(file: File, bytes: Uint8Array): Promise<void> {
  if (!file.exists) file.create()
  const handle = file.open(FileMode.Truncate)
  try {
    await handle.writeBytes(bytes)
  } finally {
    handle.close()
  }
}

export const announcementsStorage: AnnouncementsStorage = {
  async getItemAsync(_key: string): Promise<string | null> {
    const primary = await readUtf8(fileAt(FILE_NAME)).catch(() => null)
    if (primary !== null) return primary
    // Recover from backup if a previous atomic swap was interrupted before completing.
    return await readUtf8(fileAt(BACKUP_FILE_NAME)).catch(() => null)
  },
  async setItemAsync(_key: string, value: string): Promise<void> {
    const bytes = new TextEncoder().encode(value)
    // Never reuse a File handle after calling .move() on it because expo-file-system
    // mutates the receiver's .uri in place to the moved destination.
    const tmp = fileAt(TEMP_FILE_NAME)
    await writeUtf8(tmp, bytes)
    if (typeof tmp.move === 'function') {
      try {
        if (fileAt(FILE_NAME).exists) {
          const staleBak = fileAt(BACKUP_FILE_NAME)
          if (staleBak.exists) {
            try { staleBak.delete() } catch { /* ignore stale backup */ }
          }
          fileAt(FILE_NAME).move(fileAt(BACKUP_FILE_NAME))
          try {
            fileAt(TEMP_FILE_NAME).move(fileAt(FILE_NAME))
          } catch (error) {
            if (!fileAt(FILE_NAME).exists && fileAt(BACKUP_FILE_NAME).exists) {
              try { fileAt(BACKUP_FILE_NAME).move(fileAt(FILE_NAME)) } catch { /* best-effort rollback */ }
            }
            throw error
          }
          const oldBak = fileAt(BACKUP_FILE_NAME)
          if (oldBak.exists) {
            try { oldBak.delete() } catch { /* best-effort cleanup */ }
          }
        } else {
          fileAt(TEMP_FILE_NAME).move(fileAt(FILE_NAME))
        }
        return
      } catch {
        // Fall through to direct write if the platform move API rejected the rename.
        const leftoverTmp = fileAt(TEMP_FILE_NAME)
        if (leftoverTmp.exists) {
          try { leftoverTmp.delete() } catch { /* ignore */ }
        }
      }
    }
    await writeUtf8(fileAt(FILE_NAME), bytes)
  },
}
