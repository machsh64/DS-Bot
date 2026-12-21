import { Directory, File, FileMode, Paths } from 'expo-file-system'
import { NativeModules, Platform } from 'react-native'
import { t } from '../ui/i18n.ts'
import {
  decodePhotoBytes,
  failPhoto,
  galleryMime,
  galleryName,
  photoUnavailable,
  saveFailure,
  type Photo,
} from './save-image-core.ts'
import { shareFile } from './share-file'

export { galleryMime, galleryName, photoUnavailable, saveFailure, type Photo }

const SHARE_CACHE_DIR = 'shared-photos'
const SHARE_CACHE_TTL_MS = 30 * 60_000

// Android keeps a photo through MediaStore from Android 10 on, which asks for no
// storage permission. Older Android and other platforms have no such path here:
// there the share sheet is the way to keep a photo.
export function canSaveToGallery(): boolean {
  return Platform.OS === 'android' && typeof Platform.Version === 'number' && Platform.Version >= 29
}

export async function saveImageToGallery(photo: Photo): Promise<void> {
  const media = NativeModules.DsBotMedia
  if (!canSaveToGallery() || media?.saveImage === undefined) throw failPhoto('unsupported', t('Saving to the gallery is not available on this phone'))
  await media.saveImage(photo.data, galleryName(photo), galleryMime(photo.mime))
}

function pruneSharedPhotos(root: Directory, now: number): void {
  try {
    if (!root.exists) return
    for (const entry of root.list()) {
      const match = /^(?:photo-)?(\d+)-/.exec(entry.name)
      const createdAt = match !== null ? Number(match[1]) : Number.NaN
      if (Number.isFinite(createdAt) && now - createdAt > SHARE_CACHE_TTL_MS) {
        try { entry.delete() } catch { /* ignore */ }
      }
    }
  } catch {
    // Best-effort cache cleanup must never block sharing.
  }
}

// The share sheet takes a file, so the photo is written to a temp subdir under cache first.
export async function shareImage(photo: Photo): Promise<void> {
  const name = galleryName(photo)
  const mime = galleryMime(photo.mime)
  const bytes = decodePhotoBytes(photo.data)
  const now = Date.now()
  const root = new Directory(Paths.cache, SHARE_CACHE_DIR)
  pruneSharedPhotos(root, now)
  const dir = new Directory(root, `${now}-${Math.random().toString(36).slice(2)}`)
  dir.create({ intermediates: true })
  let handle: ReturnType<File['open']> | undefined
  try {
    const file = new File(dir, name)
    file.create()
    handle = file.open(FileMode.Truncate)
    await handle.writeBytes(bytes)
    handle.close()
    handle = undefined
    await shareFile({ uri: file.uri, name: file.name, mime })
  } catch (error) {
    try { handle?.close() } catch { /* ignore */ }
    handle = undefined
    try { dir.delete() } catch { /* ignore */ }
    throw error
  }
}
