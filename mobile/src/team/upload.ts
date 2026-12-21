// Streaming chunked attachment uploader for remote control (mobile + web).
// Streams 256 KiB slices directly over binary RPC (zero base64 when negotiated),
// falls back gracefully to base64 chunked upload or legacy single-shot stage endpoints,
// holds the relay transfer lock while uploading, and aborts server temp files on cancel.
import type { BinaryCall } from './context.tsx'
import { acquireTransferHold } from './transfer-hold.ts'

export const UPLOAD_CHUNK_BYTES = 256 * 1024
// Legacy single-shot JSON+base64 limit over the 4 MiB encrypted link envelope.
const LEGACY_SINGLE_MAX_BYTES = Math.floor(2.8 * 1024 * 1024)
const MAX_CONFLICT_RETRIES = 3

export interface PickedAttachment {
  id: string
  kind: 'image' | 'file'
  name: string
  mediaType: string
  size: number
  previewUri?: string
  readSlice: (offset: number, length: number) => Promise<Uint8Array>
  cleanup?: () => void
}

export interface UploadOptions {
  call: (endpoint: string, payload?: unknown) => Promise<unknown>
  callBinary?: BinaryCall
  canChunkUpload: boolean
  signal?: AbortSignal
  onProgress?: (loaded: number, total: number) => void
  onUploadId?: (uploadId: string) => void
}

export interface UploadedStage {
  id: string
  kind: 'image' | 'file'
  size: number
}

// Client-side filename cleaning mirrors the host's stage sanitization exactly so
// the echo row's name matches what the optimistic row shows and the outbox can retire.
const MAX_FILENAME_LENGTH = 255

export function sanitizeAttachmentName(raw: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim()
  const dot = base.lastIndexOf('.')
  const extension = dot > 0 && base.length - dot < MAX_FILENAME_LENGTH ? base.slice(dot) : ''
  return base === '' || base === '.' || base === '..' ? 'upload.bin'
    : base.length <= MAX_FILENAME_LENGTH ? base : base.slice(0, MAX_FILENAME_LENGTH - extension.length) + extension
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  const parts: string[] = []
  const step = 0x8000
  for (let i = 0; i < bytes.byteLength; i += step) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + step)))
  }
  return btoa(parts.join(''))
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export async function abortStagedAttachment(
  call: (endpoint: string, payload?: unknown) => Promise<unknown>,
  target: { uploadId?: string; id?: string },
): Promise<void> {
  if (!target.uploadId && !target.id) return
  try {
    await call('stage-upload-abort', target)
  } catch {
    // Best-effort cleanup; host idle sweep handles abandoned uploads too.
  }
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(abortError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export async function uploadAttachment(
  item: PickedAttachment,
  options: UploadOptions,
): Promise<UploadedStage> {
  const { call, callBinary, canChunkUpload, signal, onProgress, onUploadId } = options
  if (signal?.aborted) throw abortError()

  const releaseHold = acquireTransferHold()
  let activeUploadId: string | undefined
  try {
    if (!canChunkUpload) {
      return await uploadLegacy(item, call, signal, onProgress)
    }

    const total = item.size
    const useBinary = callBinary !== undefined

    // 1-RTT fast path for small attachments (<= 256 KiB).
    if (total <= UPLOAD_CHUNK_BYTES) {
      const slice = total > 0 ? await item.readSlice(0, total) : new Uint8Array(0)
      if (signal?.aborted) throw abortError()
      onProgress?.(Math.min(slice.byteLength, total), Math.max(1, total))
      const payload = {
        kind: item.kind,
        name: item.name,
        mediaType: item.mediaType,
        size: slice.byteLength,
        final: true,
        ...(useBinary ? {} : { data: bytesToBase64(slice) }),
      }
      const res = useBinary
        ? (await callBinary<{ id: string; size: number }>('stage-upload-start', payload, slice, { signal })).value
        : (await raceAbort(call('stage-upload-start', payload), signal)) as { id: string; size: number }
      onProgress?.(total, Math.max(1, total))
      return { id: res.id, kind: item.kind, size: res.size ?? total }
    }

    // Streaming chunked path: start with first 256 KiB slice, then stream remaining slices.
    const firstSlice = await item.readSlice(0, Math.min(UPLOAD_CHUNK_BYTES, total))
    if (signal?.aborted) throw abortError()
    const startPayload = {
      kind: item.kind,
      name: item.name,
      mediaType: item.mediaType,
      size: total,
      final: false,
      ...(useBinary ? {} : { data: bytesToBase64(firstSlice) }),
    }
    const started = useBinary
      ? (await callBinary<{ uploadId: string; offset: number; chunkBytes?: number }>('stage-upload-start', startPayload, firstSlice, { signal })).value
      : (await raceAbort(call('stage-upload-start', startPayload), signal)) as { uploadId: string; offset: number; chunkBytes?: number }

    activeUploadId = started.uploadId
    onUploadId?.(activeUploadId)
    let offset = started.offset
    const chunkBytes = typeof started.chunkBytes === 'number' && started.chunkBytes > 0
      ? Math.min(started.chunkBytes, UPLOAD_CHUNK_BYTES)
      : UPLOAD_CHUNK_BYTES
    onProgress?.(offset, total)

    let conflictRetries = 0
    while (offset < total) {
      if (signal?.aborted) throw abortError()
      const end = Math.min(total, offset + chunkBytes)
      const isFinal = end >= total
      const slice = await item.readSlice(offset, end - offset)
      if (signal?.aborted) throw abortError()
      const chunkPayload = {
        uploadId: activeUploadId,
        offset,
        final: isFinal,
        ...(useBinary ? {} : { data: bytesToBase64(slice) }),
      }
      try {
        const ack = useBinary
          ? (await callBinary<{ id?: string; offset: number; done: boolean; size?: number }>('stage-upload-chunk', chunkPayload, slice, { signal })).value
          : (await raceAbort(call('stage-upload-chunk', chunkPayload), signal)) as { id?: string; offset: number; done: boolean; size?: number }
        conflictRetries = 0
        offset = ack.offset
        onProgress?.(offset, total)
        if (ack.done && typeof ack.id === 'string') {
          activeUploadId = undefined
          return { id: ack.id, kind: item.kind, size: ack.size ?? total }
        }
      } catch (failure) {
        const err = failure as { code?: string; details?: { expectedOffset?: number } }
        if (err?.code === 'bot/conflict' && typeof err.details?.expectedOffset === 'number' && conflictRetries < MAX_CONFLICT_RETRIES) {
          conflictRetries += 1
          offset = err.details.expectedOffset
          continue
        }
        throw failure
      }
    }

    if (signal?.aborted) throw abortError()
    const finished = (await raceAbort(call('stage-upload-finish', { uploadId: activeUploadId }), signal)) as { id: string; size?: number }
    activeUploadId = undefined
    onProgress?.(total, total)
    return { id: finished.id, kind: item.kind, size: finished.size ?? total }
  } catch (error) {
    if (activeUploadId !== undefined) {
      void abortStagedAttachment(call, { uploadId: activeUploadId })
    }
    throw error
  } finally {
    releaseHold()
  }
}

async function uploadLegacy(
  item: PickedAttachment,
  call: (endpoint: string, payload?: unknown) => Promise<unknown>,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<UploadedStage> {
  if (item.size > LEGACY_SINGLE_MAX_BYTES) {
    throw Object.assign(new Error('Update DS Bot on the computer to send files larger than 2.8 MB'), { code: 'bot/refused' })
  }
  const bytes = item.size > 0 ? await item.readSlice(0, item.size) : new Uint8Array(0)
  if (signal?.aborted) throw abortError()
  onProgress?.(Math.floor(item.size * 0.5), Math.max(1, item.size))
  const data = bytesToBase64(bytes)
  const rpcPromise = item.kind === 'image'
    ? (call('stage-image', { mediaType: item.mediaType, name: item.name, data }) as Promise<{ id: string }>)
    : (call('stage-file', { name: item.name, data }) as Promise<{ id: string }>)
  // If canceled while the legacy single-shot RPC is in flight, clean up the late-staged id.
  void rpcPromise.then(
    (late) => { if (signal?.aborted && typeof late?.id === 'string') void abortStagedAttachment(call, { id: late.id }) },
    () => {},
  )
  const res = await raceAbort(rpcPromise, signal)
  onProgress?.(item.size, Math.max(1, item.size))
  return { id: res.id, kind: item.kind, size: item.size }
}

function abortError(): Error {
  const err = new Error('Upload aborted')
  err.name = 'AbortError'
  return err
}
