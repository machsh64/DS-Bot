import type { Photo } from './save-image-core.ts'

// What a phone keeps of an image it read itself: the bytes of a `data:` image in the text.
// An image behind a link is shown as the link; the phone does not download it to keep.

// What a phone holds of one image. Anything larger is shown, never kept.
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024

export type PhotoUnavailable = 'too-large' | 'not-an-image' | 'no-bytes' | 'external'
export type PhotoRead = { photo: Photo; unavailable?: undefined } | { photo?: undefined; unavailable: PhotoUnavailable }

// Base64 as a data image carries it: padding only at the end, and only up to two of it.
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

// The bytes of a `data:` image, when they are base64 that decodes, is not empty, and fits.
// Anything else is shown as it is and has nothing to hand on.
export function photoFromDataUri(uri: string): PhotoRead {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\sA-Za-z0-9+/=]*)$/i.exec(uri)
  if (match === null) return { unavailable: /^data:image\//i.test(uri) ? 'no-bytes' : 'not-an-image' }
  const data = match[2].replace(/\s+/g, '')
  if (data === '') return { unavailable: 'no-bytes' }
  // Only a text with no padding at all is made whole. One that already carries `=` is taken as
  // it is, so a truncated `QQ=` is refused instead of being completed into `QQ==`.
  const padded = data.includes('=') ? data : data + '='.repeat((4 - data.length % 4) % 4)
  if (padded.length % 4 !== 0 || !BASE64.test(padded)) return { unavailable: 'no-bytes' }
  // The size is known from the text, so nothing oversized is decoded.
  const size = Math.floor(padded.length / 4) * 3 - (padded.endsWith('==') ? 2 : padded.endsWith('=') ? 1 : 0)
  if (size > MAX_PHOTO_BYTES) return { unavailable: 'too-large' }
  try {
    atob(padded)
  } catch {
    return { unavailable: 'no-bytes' }
  }
  if (size === 0) return { unavailable: 'no-bytes' }
  return { photo: { mime: match[1].toLowerCase(), data: padded } }
}

// The bytes as the URI a viewer shows, so what is on screen is what a tap hands on.
export const photoUri = (photo: Photo) => `data:${photo.mime};base64,${photo.data}`
