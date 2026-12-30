// Byte-budgeted refcounted LRU cache for decoded attachment image previews,
// plus blob URL creation/revocation helpers for full-size lightbox images.
const MIB = 1024 * 1024
const IMAGE_CACHE_MIN_BYTES = 32 * MIB
const IMAGE_CACHE_DEFAULT_BYTES = 64 * MIB
const IMAGE_CACHE_MAX_BYTES = 128 * MIB

/**
 * Derives the preview image cache byte budget from device memory (`navigator.deviceMemory`),
 * scaling between 32 MiB and 128 MiB with a 64 MiB fallback when unavailable.
 */
export function computeImageCacheBudgetBytes(deviceMemory = typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined) {
  if (!Number.isFinite(deviceMemory) || deviceMemory <= 0) return IMAGE_CACHE_DEFAULT_BYTES
  const scaled = Math.round(deviceMemory * 16) * MIB
  return Math.max(IMAGE_CACHE_MIN_BYTES, Math.min(IMAGE_CACHE_MAX_BYTES, scaled))
}

export function decodeBase64ToBytes(base64) {
  if (typeof base64 !== 'string' || base64 === '') return new Uint8Array(0)
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  }
  if (typeof globalThis.Buffer === 'function') {
    const buf = globalThis.Buffer.from(base64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  return new Uint8Array(0)
}

export function buildImageUrl(mime, base64, { blob: preferBlob = false, createObjectURL } = {}) {
  const createUrl = preferBlob
    ? (createObjectURL ?? (typeof URL?.createObjectURL === 'function' ? value => URL.createObjectURL(value) : null))
    : null
  if (preferBlob && typeof Blob === 'function' && createUrl) {
    try {
      const bytes = decodeBase64ToBytes(base64)
      const blob = new Blob([bytes], { type: mime })
      return { url: createUrl(blob), bytes: Math.max(1, bytes.byteLength), isBlob: true }
    } catch { /* fall through to data URL when Blob/createObjectURL is unavailable across realms */ }
  }
  const url = `data:${mime};base64,${base64}`
  return { url, bytes: Math.max(1, url.length), isBlob: false }
}

export function revokeBlobUrl(url, revokeObjectURL) {
  if (typeof url !== 'string' || !url.startsWith('blob:')) return
  const revoke = revokeObjectURL ?? (typeof URL?.revokeObjectURL === 'function' ? value => URL.revokeObjectURL(value) : null)
  if (typeof revoke !== 'function') return
  try { revoke(url) } catch { /* already revoked */ }
}

/**
 * Byte-budgeted refcounted LRU cache for decoded preview images.
 * Evicted blob URLs are revoked immediately when unreferenced, or deferred until their
 * last mounted consumer releases them; evicted keys transparently reload on next access.
 */
export function createImageCache({ maxBytes = computeImageCacheBudgetBytes(), revokeObjectURL } = {}) {
  const entries = new Map()
  const byUrl = new Map()
  // Map<url, Map<key, entry>> so multiple keys sharing one URL keep independent deferred ownership.
  const deferred = new Map()
  // Bounded per-key generation history survives eviction/delete so stale async completions
  // cannot roll back either live cache entries or revision-scoped dimension provenance.
  const keyGenerations = new Map()
  const invalidationWatermarks = new Map()
  const deferredKeyCounts = new Map()
  const pinnedKeyCounts = new Map()
  const invalidationListeners = new Map()
  const BASELINE_FP = Symbol('baseline')
  const MAX_KEY_GEN_ENTRIES = 2048
  const MAX_INVALIDATION_ENTRIES = 2048
  let tombstoneCount = 0
  let invalidationFloorGen = 0
  let nextGen = 0
  let totalBytes = 0

  const urlFingerprint = (url) => {
    if (typeof url !== 'string' || !url.startsWith('data:')) return url
    // Hash data URLs so generation history never pins multi-megabyte base64 strings past eviction.
    let h1 = 0x811c9dc5
    let h2 = 0x9e3779b9
    for (let i = 0; i < url.length; i += 1) {
      const c = url.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193)
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
    }
    return `d:${url.length}:${h1 >>> 0}:${h2 >>> 0}`
  }

  const touchKeyGen = (key) => {
    const entry = keyGenerations.get(key)
    if (!entry) return
    keyGenerations.delete(key)
    keyGenerations.set(key, entry)
  }

  const pruneKeyGenerations = (protectedKey) => {
    // Active invalidation tombstones (fp === null) are bounded by pruneInvalidations;
    // live, deferred, and pinned keys are never evicted here.
    if (keyGenerations.size - entries.size - tombstoneCount <= MAX_KEY_GEN_ENTRIES) return
    let unpinned = 0
    for (const [candidate, record] of keyGenerations) {
      if (record.fp !== null && !entries.has(candidate) && !deferredKeyCounts.has(candidate) && !pinnedKeyCounts.has(candidate)) unpinned += 1
    }
    if (unpinned <= MAX_KEY_GEN_ENTRIES) return
    for (const [candidate, record] of keyGenerations) {
      if (unpinned <= MAX_KEY_GEN_ENTRIES) break
      if (candidate === protectedKey || record.fp === null) continue
      if (entries.has(candidate) || deferredKeyCounts.has(candidate) || pinnedKeyCounts.has(candidate)) continue
      keyGenerations.delete(candidate)
      unpinned -= 1
    }
  }

  const pruneInvalidations = (protectedKey) => {
    // Bound both `invalidationWatermarks` and tombstone records in `keyGenerations`.
    // Entries are kept in ascending `gen` insertion order, so evicting oldest entries
    // and raising `invalidationFloorGen` preserves monotonic staleness protection in
    // O(1) amortized time without unbounded 24/7 growth.
    if (invalidationWatermarks.size > MAX_INVALIDATION_ENTRIES) {
      for (const [candidate, gen] of invalidationWatermarks) {
        if (invalidationWatermarks.size <= MAX_INVALIDATION_ENTRIES) break
        if (candidate === protectedKey || invalidationListeners.has(candidate) || pinnedKeyCounts.has(candidate) || deferredKeyCounts.has(candidate)) continue
        invalidationWatermarks.delete(candidate)
        if (gen > invalidationFloorGen) invalidationFloorGen = gen
        const record = keyGenerations.get(candidate)
        if (record && record.fp === null && !entries.has(candidate) && !deferredKeyCounts.has(candidate)) {
          if (record.gen > invalidationFloorGen) invalidationFloorGen = record.gen
          keyGenerations.delete(candidate)
          tombstoneCount -= 1
        }
      }
    }
    if (tombstoneCount > MAX_INVALIDATION_ENTRIES) {
      for (const [candidate, record] of keyGenerations) {
        if (tombstoneCount <= MAX_INVALIDATION_ENTRIES) break
        if (candidate === protectedKey || record.fp !== null) continue
        if (entries.has(candidate) || deferredKeyCounts.has(candidate) || invalidationListeners.has(candidate) || pinnedKeyCounts.has(candidate)) continue
        keyGenerations.delete(candidate)
        tombstoneCount -= 1
        if (record.gen > invalidationFloorGen) invalidationFloorGen = record.gen
        const wm = invalidationWatermarks.get(candidate)
        if (wm !== undefined) {
          if (wm > invalidationFloorGen) invalidationFloorGen = wm
          invalidationWatermarks.delete(candidate)
        }
      }
    }
  }

  // Pins a stable baseline generation record for a mounted or in-flight key so
  // unrelated evictions raising `invalidationFloorGen` never drift `getGen(key)` or
  // `getInvalidatedGen(key)` underneath active callers. Releasing the last pin
  // drops any synthetic baseline-only record and restores the steady-state bounds.
  const pinKey = (key) => {
    if (!key) return () => {}
    pinnedKeyCounts.set(key, (pinnedKeyCounts.get(key) ?? 0) + 1)
    if (!keyGenerations.has(key)) {
      const wm = invalidationWatermarks.get(key)
      const baseline = wm !== undefined ? wm : invalidationFloorGen
      keyGenerations.set(key, { gen: baseline, fp: BASELINE_FP, rev: null, lastInvalidatedGen: baseline })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (pinnedKeyCounts.get(key) ?? 1) - 1
      if (next > 0) {
        pinnedKeyCounts.set(key, next)
        return
      }
      pinnedKeyCounts.delete(key)
      const record = keyGenerations.get(key)
      if (record && record.fp === BASELINE_FP) {
        keyGenerations.delete(key)
      }
      pruneInvalidations()
      pruneKeyGenerations()
    }
  }

  const bumpKeyGen = (key, url, rev) => {
    const fp = urlFingerprint(url)
    const prev = keyGenerations.get(key)
    if (prev && prev.fp === fp && prev.rev === rev) {
      keyGenerations.delete(key)
      keyGenerations.set(key, prev)
      return prev.gen
    }
    const gen = ++nextGen
    const lastInvalidatedGen = Math.max(
      prev?.lastInvalidatedGen ?? 0,
      invalidationWatermarks.get(key) ?? 0,
      prev ? 0 : invalidationFloorGen,
    )
    if (prev) {
      if (prev.fp === null) tombstoneCount -= 1
      keyGenerations.delete(key)
    }
    keyGenerations.set(key, { gen, fp, rev, lastInvalidatedGen })
    pruneKeyGenerations(key)
    return gen
  }

  const touch = (k, e) => { entries.delete(k); entries.set(k, e) }
  const addDeferred = (entry) => {
    let bucket = deferred.get(entry.url)
    if (!bucket) { bucket = new Map(); deferred.set(entry.url, bucket) }
    const prev = bucket.get(entry.key)
    if (prev === entry) return
    bucket.set(entry.key, entry)
    if (!prev) deferredKeyCounts.set(entry.key, (deferredKeyCounts.get(entry.key) ?? 0) + 1)
  }
  const getDeferred = (url, key) => deferred.get(url)?.get(key) ?? null
  const anyDeferredForUrl = (url) => {
    const bucket = deferred.get(url)
    if (!bucket || bucket.size === 0) return null
    return bucket.values().next().value ?? null
  }
  const removeDeferred = (entry) => {
    const bucket = deferred.get(entry.url)
    if (!bucket || bucket.get(entry.key) !== entry) return
    bucket.delete(entry.key)
    const count = (deferredKeyCounts.get(entry.key) ?? 1) - 1
    if (count <= 0) deferredKeyCounts.delete(entry.key)
    else deferredKeyCounts.set(entry.key, count)
    if (bucket.size === 0) deferred.delete(entry.url)
  }
  const findLiveByUrl = (url) => {
    for (const candidate of entries.values()) {
      if (candidate.url === url) return candidate
    }
    return null
  }
  const revokeEntry = (entry) => {
    if (!entry.isBlob) return
    if (byUrl.has(entry.url) || deferred.has(entry.url)) return
    revokeBlobUrl(entry.url, revokeObjectURL)
  }

  const retire = (entry) => {
    entry.evicted = true
    if (byUrl.get(entry.url) === entry) {
      const replacement = findLiveByUrl(entry.url)
      if (replacement) byUrl.set(entry.url, replacement)
      else byUrl.delete(entry.url)
    }
    if (entry.refs <= 0) {
      revokeEntry(entry)
    } else {
      addDeferred(entry)
    }
  }

  const evictIfNeeded = (protectKey) => {
    while (totalBytes > maxBytes && entries.size > 1) {
      let victimKey
      for (const key of entries.keys()) {
        if (key !== protectKey) { victimKey = key; break }
      }
      if (victimKey === undefined) break
      const victim = entries.get(victimKey)
      entries.delete(victimKey)
      totalBytes -= victim.bytes
      retire(victim)
    }
  }

  const acquireEntry = (entry) => {
    entry.refs += 1
    let released = false
    return () => {
      if (released) return
      released = true
      entry.refs = Math.max(0, entry.refs - 1)
      if (entry.evicted && entry.refs === 0) {
        removeDeferred(entry)
        revokeEntry(entry)
        pruneInvalidations()
        pruneKeyGenerations()
      }
    }
  }

  return {
    get maxBytes() { return maxBytes },
    get totalBytes() { return totalBytes },
    get size() { return entries.size },
    has(key) { return entries.has(key) },
    peek(key) { return entries.get(key)?.url ?? null },
    getGen(key) {
      const record = keyGenerations.get(key)
      const wm = invalidationWatermarks.get(key)
      if (record !== undefined) return Math.max(record.gen, wm ?? 0)
      if (wm !== undefined) return wm
      return invalidationFloorGen
    },
    getInvalidatedGen(key) {
      const wm = invalidationWatermarks.get(key)
      if (wm !== undefined) return wm
      const record = keyGenerations.get(key)
      if (record !== undefined) return record.lastInvalidatedGen
      return invalidationFloorGen
    },
    peekGen(key, url = null) {
      const entry = entries.get(key)
      if (url !== null) {
        if (entry && entry.url === url) return entry.gen ?? 0
        return getDeferred(url, key)?.gen ?? null
      }
      return entry?.gen ?? 0
    },
    isInvalidated(key) {
      const entry = keyGenerations.get(key)
      return Boolean(entry && entry.fp === null)
    },
    pinKey,
    subscribeInvalidation(key, listener) {
      if (!key || typeof listener !== 'function') return () => {}
      const unpin = pinKey(key)
      let bucket = invalidationListeners.get(key)
      if (!bucket) { bucket = new Set(); invalidationListeners.set(key, bucket) }
      bucket.add(listener)
      let unsubscribed = false
      return () => {
        if (unsubscribed) return
        unsubscribed = true
        bucket.delete(listener)
        if (bucket.size === 0 && invalidationListeners.get(key) === bucket) invalidationListeners.delete(key)
        unpin()
      }
    },
    peekRev(key, url = null) {
      const entry = entries.get(key)
      if (url !== null) {
        if (entry && entry.url === url) return entry.rev ?? null
        return getDeferred(url, key)?.rev ?? null
      }
      return entry?.rev ?? null
    },
    get(key) {
      const entry = entries.get(key)
      if (!entry) return null
      touch(key, entry)
      touchKeyGen(key)
      return entry.url
    },
    set(key, { url, bytes, isBlob = false, rev = null }) {
      const cost = Math.max(1, Number.isFinite(bytes) ? bytes : 1)
      const nextRev = typeof rev === 'string' && rev !== '' ? rev : null
      const existing = entries.get(key)
      if (existing && existing.url === url) {
        totalBytes += cost - existing.bytes
        existing.bytes = cost
        existing.isBlob = isBlob
        existing.rev = nextRev
        existing.evicted = false
        removeDeferred(existing)
        touch(key, existing)
        byUrl.set(url, existing)
        existing.gen = bumpKeyGen(key, existing.url, nextRev)
        evictIfNeeded(key)
        return existing.url
      }
      if (existing) {
        entries.delete(key)
        totalBytes -= existing.bytes
        retire(existing)
      }
      const revived = getDeferred(url, key)
      let entry
      if (revived) {
        removeDeferred(revived)
        revived.bytes = cost
        revived.isBlob = isBlob
        revived.rev = nextRev
        revived.evicted = false
        entry = revived
      } else {
        entry = { key, url, bytes: cost, isBlob, rev: nextRev, gen: 0, refs: 0, evicted: false }
      }
      entries.set(key, entry)
      byUrl.set(url, entry)
      totalBytes += cost
      entry.gen = bumpKeyGen(key, entry.url, nextRev)
      evictIfNeeded(key)
      return entry.url
    },
    tryAcquire(key, url) {
      if (!key || typeof url !== 'string' || url === '') return null
      const entry = entries.get(key)
      if (entry && entry.url === url) {
        touch(key, entry)
        touchKeyGen(key)
        return acquireEntry(entry)
      }
      const pending = getDeferred(url, key)
      if (!pending) return null
      touchKeyGen(key)
      return acquireEntry(pending)
    },
    acquire(key, url) {
      return this.tryAcquire(key, url) ?? this.acquireUrl(url)
    },
    acquireUrl(url) {
      if (typeof url !== 'string' || url === '') return () => {}
      const entry = byUrl.get(url) ?? anyDeferredForUrl(url)
      return entry ? acquireEntry(entry) : () => {}
    },
    delete(key) {
      const entry = entries.get(key)
      if (!entry) return false
      entries.delete(key)
      totalBytes -= entry.bytes
      retire(entry)
      return true
    },
    invalidate(key) {
      const entry = entries.get(key)
      if (entry) {
        entries.delete(key)
        totalBytes -= entry.bytes
        retire(entry)
      }
      const prev = keyGenerations.get(key)
      const gen = ++nextGen
      if (prev) {
        if (prev.fp !== null) tombstoneCount += 1
        keyGenerations.delete(key)
      } else {
        tombstoneCount += 1
      }
      keyGenerations.set(key, { gen, fp: null, rev: null, lastInvalidatedGen: gen })
      invalidationWatermarks.delete(key)
      invalidationWatermarks.set(key, gen)
      pruneInvalidations(key)
      pruneKeyGenerations(key)
      const listeners = invalidationListeners.get(key)
      if (listeners && listeners.size > 0) {
        for (const listener of Array.from(listeners)) listener()
      }
      return gen
    },
    clear() {
      const stale = [...entries.values()]
      const listeners = [...invalidationListeners.values()].flatMap(bucket => [...bucket])
      entries.clear()
      keyGenerations.clear()
      invalidationWatermarks.clear()
      tombstoneCount = 0
      // Keep the invalidation floor strictly monotonic across `clear()` so in-flight loads
      // that started before `clear()` observe `getInvalidatedGen(key) > reqGen` and cannot
      // repopulate or display cleared data.
      const floor = ++nextGen
      invalidationFloorGen = floor
      totalBytes = 0
      for (const pinnedKey of pinnedKeyCounts.keys()) {
        keyGenerations.set(pinnedKey, { gen: floor, fp: BASELINE_FP, rev: null, lastInvalidatedGen: floor })
      }
      for (const entry of stale) retire(entry)
      for (const listener of listeners) listener()
    },
  }
}

export const previewImageCache = createImageCache()

const DEFAULT_IMAGE_SIZE_CACHE_MAX = 512
const validDims = (w, h) => Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0

/**
 * Bounded LRU cache remembering intrinsic `{ width, height }` for loaded transcript images
 * so virtualized remounts reserve the exact rendered box before decode completes.
 */
export function createImageSizeCache({ maxEntries = DEFAULT_IMAGE_SIZE_CACHE_MAX } = {}) {
  const entries = new Map()
  const revs = new Map()
  return {
    get size() { return entries.size },
    peek(key) { return key ? (entries.get(key) ?? null) : null },
    peekRev(key) { return key ? (revs.has(key) ? revs.get(key) : undefined) : undefined },
    get(key) {
      if (!key) return null
      const value = entries.get(key)
      if (!value) return null
      entries.delete(key)
      entries.set(key, value)
      return value
    },
    set(key, width, height, rev) {
      if (!key || !validDims(width, height)) return null
      const dims = { width: Math.round(width), height: Math.round(height) }
      if (entries.has(key)) entries.delete(key)
      entries.set(key, dims)
      if (rev !== undefined) revs.set(key, typeof rev === 'string' && rev !== '' ? rev : null)
      else revs.delete(key)
      if (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) {
          entries.delete(oldest)
          revs.delete(oldest)
        }
      }
      return dims
    },
    delete(key) { if (key) { entries.delete(key); revs.delete(key) } },
    clear() { entries.clear(); revs.clear() },
  }
}

export const imageSizeCache = createImageSizeCache()

export const isInlineImageUrl = (url) => typeof url === 'string' && (url.startsWith('data:') || url.startsWith('blob:'))

/**
 * Computes an inline `{ width, aspectRatio }` style that reserves an image's exact
 * rendered box before decode even when author CSS specifies `width: auto; height: auto`.
 * Avoids `%` inside `width` so shrink-to-fit `<button>` / flex parents resolve a
 * definite intrinsic width; responsive clamping comes from author `max-width`.
 */
export function reservedImageStyle(dims, maxHeightCss, maxWidthCss) {
  if (!dims || !validDims(dims.width, dims.height)) return undefined
  const ratio = dims.width / dims.height
  const limits = [`${dims.width}px`]
  if (maxWidthCss) limits.push(maxWidthCss)
  if (maxHeightCss) limits.push(`calc((${maxHeightCss}) * ${ratio})`)
  const width = limits.length > 1 ? `min(${limits.join(', ')})` : limits[0]
  return { width, aspectRatio: `${dims.width} / ${dims.height}` }
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB']
export function fileSizeText(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) { value /= 1024; unit += 1 }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${SIZE_UNITS[unit]}`
}
