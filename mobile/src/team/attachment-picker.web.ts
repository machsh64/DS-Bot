// Web remote attachment picker & hardware-accelerated Canvas image compressor.
// Reads slices lazily via Blob.slice().arrayBuffer() so large files keep O(1) JS heap.
import { sanitizeAttachmentName, type PickedAttachment } from './upload.ts'

const LONG_SIDE = 2048
const JPEG_QUALITY = 0.82
const COMPRESS_MIN_BYTES = 256 * 1024
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

let nextLocalSeq = 1
const makeId = () => `att-${Date.now()}-${nextLocalSeq++}`

function pickFromInput(accept?: string): Promise<File[]> {
  return new Promise(resolve => {
    if (typeof document === 'undefined') { resolve([]); return }
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    if (accept) input.accept = accept
    input.style.display = 'none'
    let settled = false
    const done = (files: File[]) => {
      if (settled) return
      settled = true
      input.remove()
      resolve(files)
    }
    input.onchange = () => done(Array.from(input.files ?? []))
    input.oncancel = () => done([])
    // Fallback for browsers that do not fire `cancel` on <input type="file">.
    const onFocus = () => {
      window.removeEventListener('focus', onFocus)
      setTimeout(() => { if (!settled) done(Array.from(input.files ?? [])) }, 350)
    }
    window.addEventListener('focus', onFocus, { once: true })
    document.body.appendChild(input)
    input.click()
  })
}

async function compressWebImage(file: File): Promise<{ blob: Blob; mediaType: string; name: string }> {
  const mime = (file.type || '').toLowerCase()
  // Keep animated GIFs and already-small images untouched to preserve quality & save CPU.
  if (mime === 'image/gif' || file.size <= COMPRESS_MIN_BYTES) {
    return { blob: file, mediaType: IMAGE_TYPES.has(mime) ? mime : 'image/jpeg', name: file.name || 'image.jpg' }
  }
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    return { blob: file, mediaType: IMAGE_TYPES.has(mime) ? mime : 'image/jpeg', name: file.name || 'image.jpg' }
  }
  let bitmap: ImageBitmap | undefined
  try {
    bitmap = await createImageBitmap(file)
    const { width, height } = bitmap
    const long = Math.max(width, height)
    const scale = long > LONG_SIDE ? LONG_SIDE / long : 1
    const w = Math.max(1, Math.round(width * scale))
    const h = Math.max(1, Math.round(height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (ctx === null) return { blob: file, mediaType: IMAGE_TYPES.has(mime) ? mime : 'image/jpeg', name: file.name || 'image.jpg' }
    // Fill white background before JPEG encoding so transparent PNGs/WebPs don't turn black.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, w, h)
    ctx.drawImage(bitmap, 0, 0, w, h)
    const out = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY))
    if (out === null || (scale === 1 && out.size >= file.size)) {
      return { blob: file, mediaType: IMAGE_TYPES.has(mime) ? mime : 'image/jpeg', name: file.name || 'image.jpg' }
    }
    const baseName = (file.name || 'image').replace(/\.[^.]+$/, '')
    return { blob: out, mediaType: 'image/jpeg', name: `${baseName}.jpg` }
  } catch {
    return { blob: file, mediaType: IMAGE_TYPES.has(mime) ? mime : 'image/jpeg', name: file.name || 'image.jpg' }
  } finally {
    bitmap?.close?.()
  }
}

function makeBlobAttachment(
  kind: 'image' | 'file',
  blob: Blob,
  name: string,
  mediaType: string,
): PickedAttachment {
  const previewUri = kind === 'image' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
    ? URL.createObjectURL(blob)
    : undefined
  return {
    id: makeId(),
    kind,
    name: name || (kind === 'image' ? 'image.jpg' : 'file'),
    mediaType,
    size: blob.size,
    previewUri,
    readSlice: async (offset: number, length: number) => {
      const buf = await blob.slice(offset, offset + length).arrayBuffer()
      return new Uint8Array(buf)
    },
    cleanup: () => {
      if (previewUri !== undefined) {
        try { URL.revokeObjectURL(previewUri) } catch { /* ignore */ }
      }
    },
  }
}

/** Converts browser File objects (from picker, paste, or drag-and-drop) sequentially to bound RAM. */
export async function prepareWebFiles(
  files: readonly File[],
  mode: 'image' | 'file' | 'auto' = 'auto',
): Promise<PickedAttachment[]> {
  const out: PickedAttachment[] = []
  for (const file of files) {
    const mime = (file.type || '').toLowerCase()
    const isImage = mode === 'image' || (mode === 'auto' && IMAGE_TYPES.has(mime))
    if (isImage) {
      const compressed = await compressWebImage(file)
      out.push(makeBlobAttachment('image', compressed.blob, compressed.name, compressed.mediaType))
    } else {
      out.push(makeBlobAttachment('file', file, sanitizeAttachmentName(file.name || 'file'), mime || 'application/octet-stream'))
    }
  }
  return out
}

export async function pickImages(): Promise<PickedAttachment[]> {
  const files = await pickFromInput('image/jpeg,image/png,image/webp,image/gif')
  if (files.length === 0) return []
  return prepareWebFiles(files, 'image')
}

export async function pickFiles(): Promise<PickedAttachment[]> {
  const files = await pickFromInput()
  if (files.length === 0) return []
  return prepareWebFiles(files, 'auto')
}
