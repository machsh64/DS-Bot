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
import { shareFile } from './share-file.web.ts'

export { galleryMime, galleryName, photoUnavailable, saveFailure, type Photo }

export function canSaveToGallery(): boolean {
  return false
}

export async function saveImageToGallery(_photo: Photo): Promise<void> {
  throw failPhoto('unsupported', t('Saving to the gallery is not available on this phone'))
}

export async function shareImage(photo: Photo): Promise<void> {
  const name = galleryName(photo)
  const mime = galleryMime(photo.mime)
  let blob: Blob
  if (typeof Blob === 'function' && photo.blob instanceof Blob && photo.blob.size > 0) {
    blob = photo.blob.type === mime ? photo.blob : new Blob([photo.blob], { type: mime })
  } else {
    const bytes = decodePhotoBytes(photo.data)
    blob = new Blob([bytes], { type: mime })
  }
  const uri = URL.createObjectURL(blob)
  try {
    await shareFile({ uri, name, mime })
  } catch (error) {
    try { URL.revokeObjectURL(uri) } catch { /* ignore */ }
    throw error
  }
}
