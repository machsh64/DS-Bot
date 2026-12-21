// Native (iOS / Android) attachment picker with sequential image preparation
// and O(1)-RAM chunked file reading via expo-file-system FileHandle.
import { File, FileMode } from 'expo-file-system'
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator'
import * as ImagePicker from 'expo-image-picker'
import { sanitizeAttachmentName, type PickedAttachment } from './upload.ts'

const LONG_SIDE = 2048
let nextLocalSeq = 1
const makeId = () => `att-${Date.now()}-${nextLocalSeq++}`

async function readNativeSlice(uri: string, offset: number, length: number): Promise<Uint8Array> {
  const file = new File(uri)
  const handle = file.open(FileMode.ReadOnly)
  try {
    handle.offset = offset
    return await handle.readBytes(length)
  } finally {
    handle.close()
  }
}

function safeDeleteUri(uri: string): void {
  try {
    const file = new File(uri)
    if (file.exists) file.delete()
  } catch { /* ignore */ }
}

function fileSizeOf(uri: string, fallback = 0): number {
  try {
    const size = new File(uri).size
    return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : fallback
  } catch {
    return fallback
  }
}

async function prepareNativePhoto(asset: ImagePicker.ImagePickerAsset): Promise<PickedAttachment | null> {
  const long = Math.max(asset.width ?? 0, asset.height ?? 0)
  const resize = long > LONG_SIDE
    ? [{ resize: (asset.width ?? 0) >= (asset.height ?? 0) ? { width: LONG_SIDE } : { height: LONG_SIDE } }]
    : []
  // base64: false keeps decoded/encoded photo bytes out of JS heap; chunks stream from disk.
  const out = await manipulateAsync(asset.uri, resize, { compress: 0.82, format: SaveFormat.JPEG, base64: false })
  const size = fileSizeOf(out.uri)
  if (size === 0) {
    if (out.uri !== asset.uri) safeDeleteUri(out.uri)
    return null
  }
  const baseName = (asset.fileName ?? 'photo').replace(/\.[^.]+$/, '')
  return {
    id: makeId(),
    kind: 'image',
    name: `${baseName}.jpg`,
    mediaType: 'image/jpeg',
    size,
    previewUri: out.uri,
    readSlice: (offset, length) => readNativeSlice(out.uri, offset, length),
    cleanup: () => { if (out.uri !== asset.uri) safeDeleteUri(out.uri) },
  }
}

/** Picks one or more photos and resizes them sequentially (concurrency 1) to avoid phone OOM. */
export async function pickImages(): Promise<PickedAttachment[]> {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: true,
    selectionLimit: 0,
    quality: 1,
    orderedSelection: true,
  })
  if (result.canceled || result.assets.length === 0) return []
  const ready: PickedAttachment[] = []
  for (const asset of result.assets) {
    const prepared = await prepareNativePhoto(asset)
    if (prepared !== null) ready.push(prepared)
  }
  return ready
}

/** Picks one or more documents via expo-document-picker and streams chunks from disk. */
export async function pickFiles(): Promise<PickedAttachment[]> {
  const picker = await import('expo-document-picker')
  const result = await picker.getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
    type: '*/*',
  })
  if (result.canceled || !Array.isArray(result.assets) || result.assets.length === 0) return []
  const out: PickedAttachment[] = []
  for (const asset of result.assets) {
    if (!asset.uri) continue
    const size = typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : fileSizeOf(asset.uri)
    const uri = asset.uri
    out.push({
      id: makeId(),
      kind: 'file',
      name: sanitizeAttachmentName(asset.name || 'file'),
      mediaType: asset.mimeType || 'application/octet-stream',
      size,
      readSlice: (offset, length) => readNativeSlice(uri, offset, length),
      cleanup: () => safeDeleteUri(uri),
    })
  }
  return out
}

export async function prepareWebFiles(_files: readonly unknown[], _mode?: 'image' | 'file' | 'auto'): Promise<PickedAttachment[]> {
  return []
}
