// Byte-budgeted LRU image cache with bounded concurrent fetching and binary RPC support.
// Uses Blob URLs (with automatic URL.revokeObjectURL on eviction) on Web to keep base64
// strings out of JS heap & DOM, and bounded concurrency (max 3) to protect Relay & Host.
import type { BinaryCall } from './context.tsx'
import type { Photo } from './save-image-core.ts'
import { bytesToBase64 } from './upload.ts'

const MAX_CONCURRENT_FETCHES = 3
const PREVIEW_BUDGET_BYTES = 16 * 1024 * 1024
const PREVIEW_MAX_ENTRIES = 120
const ORIGINAL_BUDGET_BYTES = 24 * 1024 * 1024
const ORIGINAL_MAX_ENTRIES = 8
const MD_BUDGET_BYTES = 16 * 1024 * 1024
const MD_MAX_ENTRIES = 64

export interface CachedImage {
  uri?: string
  mime?: string
  blob?: Blob
  svg?: string
  rev?: string
  isPreview?: boolean
  bytes: number
  objectUrl: boolean
  at: number
  /** Active UI holders on Web so an evicted Blob URL is revoked only after unmount. */
  refCount?: number
  evicted?: boolean
}

export function photoFromCachedImage(entry: CachedImage | undefined | null, name?: string): Photo | undefined {
  if (entry === undefined || entry === null) return undefined
  if (typeof Blob === 'function' && entry.blob instanceof Blob && entry.blob.size > 0) {
    const mime = entry.mime ?? (entry.blob.type || 'image/png')
    return name === undefined ? { mime, data: '', blob: entry.blob } : { mime, data: '', blob: entry.blob, name }
  }
  if (typeof entry.uri === 'string') {
    const match = /^data:([^;]+);base64,/i.exec(entry.uri)
    if (match !== null) {
      const data = entry.uri.slice(match[0].length)
      if (data !== '') {
        const mime = entry.mime ?? match[1].toLowerCase()
        return name === undefined ? { mime, data } : { mime, data, name }
      }
    }
  }
  return undefined
}

function canUseBlobUrls(): boolean {
  return typeof Blob === 'function'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
    && typeof URL.revokeObjectURL === 'function'
    && typeof document !== 'undefined'
}

function revokeNow(entry: CachedImage): void {
  if (!entry.objectUrl || entry.uri === undefined) return
  const uri = entry.uri
  entry.objectUrl = false
  entry.uri = undefined
  try { URL.revokeObjectURL(uri) } catch { /* ignore */ }
}

function revokeOrDefer(entry: CachedImage | undefined): void {
  if (entry === undefined || !entry.objectUrl) return
  entry.evicted = true
  if ((entry.refCount ?? 0) <= 0) revokeNow(entry)
}

export function retainImageEntry(entry: CachedImage | undefined | null): () => void {
  if (entry === undefined || entry === null || !entry.objectUrl) return () => {}
  entry.refCount = (entry.refCount ?? 0) + 1
  let released = false
  return () => {
    if (released) return
    released = true
    entry.refCount = Math.max(0, (entry.refCount ?? 1) - 1)
    if (entry.refCount === 0 && entry.evicted) revokeNow(entry)
  }
}

export function bytesToImageUri(bytes: Uint8Array, mime: string): { uri: string; objectUrl: boolean; bytes: number; blob?: Blob } {
  if (canUseBlobUrls()) {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const blob = new Blob([copy], { type: mime })
    const uri = URL.createObjectURL(blob)
    return { uri, objectUrl: true, bytes: bytes.byteLength, blob }
  }
  const b64 = bytesToBase64(bytes)
  return { uri: `data:${mime};base64,${b64}`, objectUrl: false, bytes: b64.length }
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const raw = atob(base64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return bytes
}

export function base64ToImageUri(base64: string, mime: string): { uri: string; objectUrl: boolean; bytes: number; blob?: Blob } {
  if (canUseBlobUrls()) {
    const bytes = base64ToBytes(base64)
    const blob = new Blob([bytes], { type: mime })
    const uri = URL.createObjectURL(blob)
    return { uri, objectUrl: true, bytes: bytes.byteLength, blob }
  }
  return { uri: `data:${mime};base64,${base64}`, objectUrl: false, bytes: base64.length }
}

class BoundedImageLru {
  private readonly map = new Map<string, CachedImage>()
  private totalBytes = 0
  private readonly maxBytes: number
  private readonly maxEntries: number

  constructor(maxBytes: number, maxEntries: number) {
    this.maxBytes = maxBytes
    this.maxEntries = maxEntries
  }

  get(key: string): CachedImage | undefined {
    const entry = this.map.get(key)
    if (entry === undefined) return undefined
    this.map.delete(key)
    this.map.set(key, entry)
    return entry
  }

  set(key: string, entry: CachedImage): void {
    const prev = this.map.get(key)
    if (prev !== undefined) {
      this.totalBytes -= prev.bytes
      if (prev.uri !== entry.uri) revokeOrDefer(prev)
      this.map.delete(key)
    }
    this.map.set(key, entry)
    this.totalBytes += entry.bytes
    while (this.map.size > this.maxEntries || (this.totalBytes > this.maxBytes && this.map.size > 1)) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.map.get(oldestKey)
      this.map.delete(oldestKey)
      if (oldest !== undefined) {
        this.totalBytes -= oldest.bytes
        revokeOrDefer(oldest)
      }
    }
  }

  values(): IterableIterator<CachedImage> {
    return this.map.values()
  }

  size(): number {
    return this.map.size
  }

  bytes(): number {
    return this.totalBytes
  }

  clear(): void {
    for (const entry of this.map.values()) revokeOrDefer(entry)
    this.map.clear()
    this.totalBytes = 0
  }
}

// Shared bounded concurrency limiter so fast scrolling never floods Relay or Host preview worker.
let activeFetches = 0
const waitQueue: (() => void)[] = []
function runBounded<T>(task: () => Promise<T>): Promise<T> {
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches += 1
    return task().finally(() => {
      activeFetches -= 1
      waitQueue.shift()?.()
    })
  }
  return new Promise<T>((resolve, reject) => {
    waitQueue.push(() => {
      activeFetches += 1
      task().then(resolve, reject).finally(() => {
        activeFetches -= 1
        waitQueue.shift()?.()
      })
    })
  })
}

export const previewImageCache = new BoundedImageLru(PREVIEW_BUDGET_BYTES, PREVIEW_MAX_ENTRIES)
export const originalImageCache = new BoundedImageLru(ORIGINAL_BUDGET_BYTES, ORIGINAL_MAX_ENTRIES)
export const markdownImageCache = new BoundedImageLru(MD_BUDGET_BYTES, MD_MAX_ENTRIES)

let cacheGen = 0
const cacheGenListeners = new Set<(gen: number) => void>()
const inFlightImages = new Map<string, Promise<CachedImage>>()
const inFlightMarkdown = new Map<string, Promise<CachedImage | null>>()

export class ImageCacheInvalidatedError extends Error {
  readonly code = 'CACHE_INVALIDATED'
  constructor(message = 'Image cache cleared while request was in flight') {
    super(message)
    this.name = 'ImageCacheInvalidatedError'
  }
}

export function isImageCacheInvalidatedError(error: unknown): boolean {
  return error instanceof ImageCacheInvalidatedError
    || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'CACHE_INVALIDATED')
}

export function getImageCacheGeneration(): number {
  return cacheGen
}

export function subscribeImageCacheGeneration(listener: (gen: number) => void): () => void {
  cacheGenListeners.add(listener)
  return () => { cacheGenListeners.delete(listener) }
}

function decodeBase64Slice(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const raw = atob(base64)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i)
  return out
}

function concatUint8Arrays(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!
  let total = 0
  for (const part of parts) total += part.byteLength
  const joined = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  return joined
}

interface ChunkedImageMeta {
  mime?: string
  data?: string
  bytes?: string
  rev?: string
  unchanged?: boolean
  preview?: boolean
  size?: number
  nextOffset?: number
  done?: boolean
}

async function readRemainingImageChunks(
  endpoint: 'image' | 'markdown-image',
  field: 'data' | 'bytes',
  basePayload: Record<string, unknown>,
  firstMeta: ChunkedImageMeta,
  firstBinary: Uint8Array | undefined,
  call: (endpoint: string, payload?: unknown) => Promise<unknown>,
  callBinary: BinaryCall | undefined,
): Promise<Uint8Array> {
  const firstSlice = firstBinary instanceof Uint8Array
    ? firstBinary
    : typeof firstMeta[field] === 'string' && firstMeta[field] !== ''
      ? decodeBase64Slice(firstMeta[field]!)
      : new Uint8Array(0)
  const parts: Uint8Array[] = [firstSlice]
  let offset = firstMeta.nextOffset!
  const version = firstMeta.rev
  for (;;) {
    const req = {
      ...basePayload,
      offset,
      ...(version ? { version } : {}),
    }
    let meta: ChunkedImageMeta
    let bin: Uint8Array | undefined
    if (callBinary) {
      const res = await callBinary<ChunkedImageMeta>(endpoint, req)
      meta = res.value ?? {}
      bin = res.binary
    } else {
      meta = ((await call(endpoint, req)) as ChunkedImageMeta) ?? {}
    }
    const slice = bin instanceof Uint8Array
      ? bin
      : typeof meta[field] === 'string' && meta[field] !== ''
        ? decodeBase64Slice(meta[field]!)
        : new Uint8Array(0)
    if (meta.nextOffset !== offset + slice.byteLength || (meta.done !== true && slice.byteLength === 0)) {
      throw new Error('Image transfer failed')
    }
    parts.push(slice)
    offset = meta.nextOffset
    if (meta.done === true) break
  }
  return concatUint8Arrays(parts)
}

export function fetchChatImageEntry(
  call: (endpoint: string, payload?: unknown) => Promise<unknown>,
  callBinary: BinaryCall | undefined,
  sessionId: string,
  attachmentId: string,
  preview: boolean,
): Promise<CachedImage> {
  const cache = preview ? previewImageCache : originalImageCache
  const cacheKey = `${sessionId}:${attachmentId}`
  const hit = cache.get(cacheKey)
  if (hit?.uri !== undefined) {
    if (!hit.objectUrl) return Promise.resolve(hit)
    let releaseHit: (() => void) | undefined = retainImageEntry(hit)
    const resolved = Promise.resolve(hit)
    const clearHitHandoff = () => {
      if (releaseHit === undefined) return
      const release = releaseHit
      releaseHit = undefined
      release()
    }
    void resolved.then(() => { queueMicrotask(clearHitHandoff) }, clearHitHandoff)
    return resolved
  }

  const flightKey = `${preview ? 'p' : 'o'}:${cacheKey}`
  const existing = inFlightImages.get(flightKey)
  if (existing !== undefined) return existing

  const ownGen = cacheGen
  let releaseHandoff: (() => void) | undefined
  const promise = runBounded(async () => {
    const basePayload: Record<string, unknown> = {
      sessionId,
      attachmentId,
      chunkable: true,
      ...(preview ? { preview: true } : {}),
      ...(callBinary ? { binary: true } : {}),
    }
    let meta: ChunkedImageMeta
    let rawBinary: Uint8Array | undefined
    if (callBinary) {
      const res = await callBinary<ChunkedImageMeta>('image', basePayload)
      meta = res.value ?? {}
      rawBinary = res.binary
    } else {
      meta = ((await call('image', basePayload)) as ChunkedImageMeta) ?? {}
    }
    if (ownGen !== cacheGen) {
      throw new ImageCacheInvalidatedError()
    }
    const mime = meta.mime ?? 'image/png'
    let fullBytes: Uint8Array | undefined
    if (meta.done === false && typeof meta.nextOffset === 'number') {
      fullBytes = await readRemainingImageChunks('image', 'data', basePayload, meta, rawBinary, call, callBinary)
      if (ownGen !== cacheGen) {
        throw new ImageCacheInvalidatedError()
      }
    }
    let encoded: { uri: string; objectUrl: boolean; bytes: number; blob?: Blob } | undefined
    if (fullBytes !== undefined) {
      if (fullBytes.byteLength > 0) encoded = bytesToImageUri(fullBytes, mime)
    } else if (rawBinary instanceof Uint8Array && rawBinary.byteLength > 0) {
      encoded = bytesToImageUri(rawBinary, mime)
    } else if (typeof meta.data === 'string' && meta.data !== '') {
      encoded = base64ToImageUri(meta.data, mime)
    }
    if (encoded === undefined) throw new Error('Empty image response')
    const entry: CachedImage = {
      uri: encoded.uri,
      mime,
      ...(encoded.blob !== undefined ? { blob: encoded.blob } : {}),
      bytes: encoded.bytes,
      objectUrl: encoded.objectUrl,
      isPreview: preview,
      at: Date.now(),
    }
    if (ownGen !== cacheGen) {
      revokeNow(entry)
      entry.uri = undefined
      throw new ImageCacheInvalidatedError()
    }
    // Hold a brief handoff reference across promise settlement so concurrent LRU eviction
    // cannot revoke a newly created Blob URL before callers' `.then()` runs `retainImageEntry`.
    if (entry.objectUrl) releaseHandoff = retainImageEntry(entry)
    cache.set(cacheKey, entry)
    return entry
  }).finally(() => {
    if (inFlightImages.get(flightKey) === promise) inFlightImages.delete(flightKey)
  })
  // Attach handoff release directly to the returned `promise` (not inside `.finally()`, which
  // introduces extra Promise resolution microtask hops) so every direct `.then()` / `await`
  // attached by callers runs strictly before the handoff hold releases.
  const clearHandoff = () => {
    if (releaseHandoff === undefined) return
    const release = releaseHandoff
    releaseHandoff = undefined
    release()
  }
  void promise.then(() => { queueMicrotask(clearHandoff) }, clearHandoff)

  inFlightImages.set(flightKey, promise)
  return promise
}

export async function fetchChatImage(
  call: (endpoint: string, payload?: unknown) => Promise<unknown>,
  callBinary: BinaryCall | undefined,
  sessionId: string,
  attachmentId: string,
  preview: boolean,
): Promise<string> {
  const entry = await fetchChatImageEntry(call, callBinary, sessionId, attachmentId, preview)
  if (entry.uri === undefined) throw new ImageCacheInvalidatedError()
  return entry.uri
}

export function fetchMarkdownImage(
  call: (endpoint: string, payload?: unknown) => Promise<unknown>,
  callBinary: BinaryCall | undefined,
  params: { sessionId: string; path: string; botId?: string; preview: boolean; knownRev?: string },
  cacheKey: string,
): Promise<CachedImage | null> {
  const flightKey = `${params.preview ? 'p' : 'o'}:${cacheKey}`
  const existing = inFlightMarkdown.get(flightKey)
  if (existing !== undefined) return existing

  const basePayload: Record<string, unknown> = {
    sessionId: params.sessionId,
    path: params.path,
    chunkable: true,
    ...(params.botId ? { botId: params.botId } : {}),
    ...(params.preview ? { preview: true } : {}),
    ...(callBinary ? { binary: true } : {}),
  }

  const runOnce = async (knownRev: string | undefined): Promise<{ meta: ChunkedImageMeta; rawBinary?: Uint8Array }> => {
    const payload = {
      ...basePayload,
      ...(knownRev ? { knownRev } : {}),
    }
    if (callBinary) {
      const res = await callBinary<ChunkedImageMeta>('markdown-image', payload)
      return { meta: res.value ?? {}, rawBinary: res.binary }
    }
    return { meta: ((await call('markdown-image', payload)) as ChunkedImageMeta) ?? {} }
  }

  const ownGen = cacheGen
  let releaseHandoff: (() => void) | undefined
  // Hold a brief handoff reference across promise settlement so concurrent LRU eviction
  // or cache clears cannot revoke a Blob URL (newly allocated or reused) before callers'
  // `.then()` runs `retainImageEntry`.
  const handoff = (entry: CachedImage): CachedImage => {
    if (entry.objectUrl) releaseHandoff = retainImageEntry(entry)
    return entry
  }
  const promise = runBounded(async () => {
    let { meta, rawBinary } = await runOnce(params.knownRev)
    if (ownGen !== cacheGen) throw new ImageCacheInvalidatedError()
    let cached = markdownImageCache.get(cacheKey)
    // If the cached entry was LRU-evicted while our conditional request was in flight,
    // re-fetch once without knownRev so we never turn an unchanged response into a broken image.
    if (meta.unchanged === true && (cached === undefined || (cached.uri === undefined && cached.svg === undefined)) && params.knownRev !== undefined) {
      const retried = await runOnce(undefined)
      if (ownGen !== cacheGen) throw new ImageCacheInvalidatedError()
      meta = retried.meta
      rawBinary = retried.rawBinary
      cached = markdownImageCache.get(cacheKey)
    }
    if (meta.unchanged === true && cached !== undefined && (cached.uri !== undefined || cached.svg !== undefined)) {
      // Mutate in place so refCount ownership on the existing Blob URL entry stays unified.
      cached.rev = meta.rev ?? cached.rev
      cached.at = Date.now()
      return handoff(cached)
    }

    const mime = meta.mime ?? 'image/png'
    const reusableFullRes = (entry: CachedImage | undefined): CachedImage | undefined => {
      if (
        params.preview
        && entry !== undefined
        && entry.isPreview === false
        && (entry.uri !== undefined || entry.svg !== undefined)
        && typeof meta.rev === 'string'
        && meta.rev !== ''
        && (
          entry.rev === meta.rev
          || (meta.rev.endsWith(':p') && entry.rev === meta.rev.slice(0, -2))
        )
      ) {
        entry.at = Date.now()
        return entry
      }
      return undefined
    }
    const findReusableFullRes = (): CachedImage | undefined => (
      reusableFullRes(markdownImageCache.get(cacheKey))
      ?? (params.preview ? reusableFullRes(markdownImageCache.get(`${cacheKey}:full`)) : undefined)
    )
    // If a full-res copy is already cached and this was only a preview request with same rev,
    // reuse it without leaking a Blob URL or reading remaining chunks unnecessarily.
    const fullResBefore = findReusableFullRes()
    if (fullResBefore !== undefined) return handoff(fullResBefore)

    let fullBytes: Uint8Array | undefined
    if (meta.done === false && typeof meta.nextOffset === 'number') {
      fullBytes = await readRemainingImageChunks('markdown-image', 'bytes', basePayload, meta, rawBinary, call, callBinary)
      if (ownGen !== cacheGen) throw new ImageCacheInvalidatedError()
      // A concurrent full-res fetch may have completed while remaining chunks were streaming;
      // re-check before decoding or allocating/overwriting a Blob URL in the cache.
      const fullResAfter = findReusableFullRes()
      if (fullResAfter !== undefined) return handoff(fullResAfter)
    }

    if (mime === 'image/svg+xml') {
      if (ownGen !== cacheGen) throw new ImageCacheInvalidatedError()
      const svgBytes = fullBytes
        ?? (rawBinary instanceof Uint8Array
          ? rawBinary
          : typeof meta.bytes === 'string' && meta.bytes !== ''
            ? base64ToBytes(meta.bytes)
            : undefined)
      if (svgBytes === undefined) return null
      const svg = new TextDecoder().decode(svgBytes)
      const entry: CachedImage = { svg, mime, rev: meta.rev, isPreview: false, bytes: svg.length, objectUrl: false, at: Date.now() }
      if (ownGen !== cacheGen) throw new ImageCacheInvalidatedError()
      markdownImageCache.set(cacheKey, entry)
      return entry
    }

    if (ownGen !== cacheGen) throw new ImageCacheInvalidatedError()
    let encoded: { uri: string; objectUrl: boolean; bytes: number; blob?: Blob } | undefined
    if (fullBytes !== undefined) {
      if (fullBytes.byteLength > 0) encoded = bytesToImageUri(fullBytes, mime)
    } else if (rawBinary instanceof Uint8Array && rawBinary.byteLength > 0) {
      encoded = bytesToImageUri(rawBinary, mime)
    } else if (typeof meta.bytes === 'string' && meta.bytes !== '') {
      encoded = base64ToImageUri(meta.bytes, mime)
    }
    if (encoded === undefined) return null

    const entry: CachedImage = {
      uri: encoded.uri,
      mime,
      ...(encoded.blob !== undefined ? { blob: encoded.blob } : {}),
      rev: meta.rev,
      isPreview: meta.preview === true,
      bytes: encoded.bytes,
      objectUrl: encoded.objectUrl,
      at: Date.now(),
    }
    if (ownGen !== cacheGen) {
      revokeNow(entry)
      entry.uri = undefined
      throw new ImageCacheInvalidatedError()
    }
    handoff(entry)
    markdownImageCache.set(cacheKey, entry)
    return entry
  }).finally(() => {
    if (inFlightMarkdown.get(flightKey) === promise) inFlightMarkdown.delete(flightKey)
  })
  const clearHandoff = () => {
    if (releaseHandoff === undefined) return
    const release = releaseHandoff
    releaseHandoff = undefined
    release()
  }
  void promise.then(() => { queueMicrotask(clearHandoff) }, clearHandoff)

  inFlightMarkdown.set(flightKey, promise)
  return promise
}

export function clearAllImageCaches(): void {
  cacheGen += 1
  inFlightImages.clear()
  inFlightMarkdown.clear()
  previewImageCache.clear()
  originalImageCache.clear()
  markdownImageCache.clear()
  for (const listener of Array.from(cacheGenListeners)) {
    try { listener(cacheGen) } catch { /* ignore */ }
  }
}
