import { t } from '../ui/i18n.ts'

// A photo as the computer sends it: original bytes in base64 (native / inline data URI)
// or an off-heap Blob (Web image cache), along with its MIME type and optional filename.
export interface Photo {
  mime: string
  data: string
  name?: string
  blob?: Blob
}

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
}

// The type the gallery and share sheet are told, which is the standard spelling of the photo's type.
export const galleryMime = (mime: string): string => {
  const lower = mime.toLowerCase()
  return lower === 'image/jpg' ? 'image/jpeg' : lower
}

export const failPhoto = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code })

// Why a photo cannot be handed on at all, or undefined when it can. A format the gallery
// does not take (an SVG, say) is still shown, but it is never saved or shared.
export function photoUnavailable(photo: Photo): string | undefined {
  return EXTENSIONS[galleryMime(photo.mime)] === undefined
    ? t('This image format cannot be saved or shared')
    : undefined
}

// The gallery and share sheet show the file under the name it is given, and its extension
// decides which apps handle it (notably iOS share sheet UTI inference): the name follows
// the bytes, strips path separators and leading dots, and falls back to DS Bot.
export function galleryName(photo: Photo): string {
  const extension = EXTENSIONS[photo.mime.toLowerCase()]
  if (extension === undefined) throw failPhoto('unsupported-format', t('This image format cannot be saved to the gallery'))
  const raw = (photo.name ?? '').replace(/[\\/:\u0000-\u001f]/g, '_').trim()
  const base = raw.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/^[.\s]+/, '').trim()
  return `${base === '' ? 'DS Bot' : base}.${extension}`
}

// What the viewer tells the user when a save does not go through.
export function saveFailure(error: unknown): string {
  const code = String((error as { code?: string })?.code ?? '')
  if (code === 'unsupported-format') return t('This image format cannot be saved to the gallery')
  if (code === 'unsupported') return t('Saving to the gallery is not available on this phone')
  return t('Could not save this photo to the gallery')
}

export function decodePhotoBytes(data: string): Uint8Array<ArrayBuffer> {
  const trimmed = data.trim()
  if (trimmed === '') throw failPhoto('empty-photo', t('Could not share this photo'))
  const decoded = atob(trimmed)
  if (decoded.length === 0) throw failPhoto('empty-photo', t('Could not share this photo'))
  const bytes = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i)
  return bytes
}
