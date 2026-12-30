import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  clearAllImageCaches,
  fetchChatImage,
  fetchChatImageEntry,
  fetchMarkdownImage,
  getImageCacheGeneration,
  isImageCacheInvalidatedError,
  markdownImageCache,
  originalImageCache,
  photoFromCachedImage,
  previewImageCache,
  retainImageEntry,
  subscribeImageCacheGeneration,
  type CachedImage,
} from './image-cache.ts'

test('fetchChatImage deduplicates concurrent requests, bounds concurrency to 3, and caches binary responses', async () => {
  clearAllImageCaches()
  let active = 0
  let maxActive = 0
  let totalCalls = 0

  const callBinary = async (_endpoint: string, payload: unknown) => {
    totalCalls += 1
    active += 1
    if (active > maxActive) maxActive = active
    await new Promise(resolve => setTimeout(resolve, 15))
    active -= 1
    const id = (payload as { attachmentId: string }).attachmentId
    return {
      value: { mime: 'image/jpeg', preview: true } as never,
      binary: new TextEncoder().encode(`img:${id}`),
    }
  }

  // Fire 6 distinct images + 2 duplicates simultaneously.
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'a', 'b']
  const uris = await Promise.all(ids.map(id => fetchChatImage(
    async () => { throw new Error('expected binary') },
    callBinary,
    'sess-1',
    id,
    true,
  )))

  assert.equal(totalCalls, 6, 'duplicate in-flight requests must be coalesced')
  assert.ok(maxActive <= 3, `expected max 3 concurrent fetches, saw ${maxActive}`)
  assert.equal(uris[0], uris[6])
  assert.equal(uris[1], uris[7])
  assert.equal(previewImageCache.size(), 6)

  // Subsequent fetch hits LRU cache with zero RPCs.
  await fetchChatImage(async () => { throw new Error('unexpected') }, callBinary, 'sess-1', 'a', true)
  assert.equal(totalCalls, 6)
  clearAllImageCaches()
})

test('fetchMarkdownImage requests preview first and supports unchanged rev refresh', async () => {
  clearAllImageCaches()
  const payloads: unknown[] = []
  const callBinary = async (_endpoint: string, payload: unknown) => {
    payloads.push(payload)
    const p = payload as { knownRev?: string; preview?: boolean }
    if (p.knownRev === '100:abc:p') {
      return { value: { mime: 'image/jpeg', unchanged: true, preview: true, rev: '100:abc:p' } as never }
    }
    return {
      value: { mime: 'image/jpeg', preview: p.preview === true, rev: p.preview ? '100:abc:p' : '100:abc' } as never,
      binary: new Uint8Array([1, 2, 3, 4]),
    }
  }

  const first = await fetchMarkdownImage(async () => null, callBinary, {
    sessionId: 's1', path: './chart.png', preview: true,
  }, 's1::./chart.png')
  assert.equal(first?.isPreview, true)
  assert.equal(first?.rev, '100:abc:p')

  const refreshed = await fetchMarkdownImage(async () => null, callBinary, {
    sessionId: 's1', path: './chart.png', preview: true, knownRev: first?.rev,
  }, 's1::./chart.png')
  assert.equal(refreshed, first, 'unchanged refresh must reuse the same refcounted cache entry object')
  assert.equal(payloads.length, 2)

  // If the cache entry is evicted while a conditional request is sent, unchanged: true triggers a clean retry without knownRev.
  clearAllImageCaches()
  const recovered = await fetchMarkdownImage(async () => null, callBinary, {
    sessionId: 's1', path: './chart.png', preview: true, knownRev: '100:abc:p',
  }, 's1::./chart.png')
  assert.ok(recovered?.uri !== undefined, 'must recover from unchanged response after LRU eviction')
  assert.equal(payloads.length, 4)
  clearAllImageCaches()
})

test('retainImageEntry defers Blob URL revocation until the last mounted consumer releases', async () => {
  clearAllImageCaches()
  const revoked: string[] = []
  const origRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }
  try {
    const entry = { uri: 'blob:test-1', bytes: 1024, objectUrl: true, at: Date.now() }
    markdownImageCache.set('k1', entry)
    const releaseA = retainImageEntry(entry)
    const releaseB = retainImageEntry(entry)

    // Clearing the cache while mounted must NOT revoke yet.
    clearAllImageCaches()
    assert.deepEqual(revoked, [])

    releaseA()
    assert.deepEqual(revoked, [])

    // Final release triggers revocation once and clears entry.uri so revoked blob URLs are never reused.
    releaseB()
    assert.deepEqual(revoked, ['blob:test-1'])
    assert.equal(entry.uri, undefined)
    assert.equal(entry.objectUrl, false)
    releaseB()
    assert.deepEqual(revoked, ['blob:test-1'])

    // Immediate revocation on cache clear (when refCount === 0) also clears entry.uri before any async retain.
    const unheld = { uri: 'blob:test-2', bytes: 1024, objectUrl: true, at: Date.now() }
    markdownImageCache.set('k2', unheld)
    clearAllImageCaches()
    assert.deepEqual(revoked, ['blob:test-1', 'blob:test-2'])
    assert.equal(unheld.uri, undefined)
    assert.equal(unheld.objectUrl, false)
  } finally {
    URL.revokeObjectURL = origRevoke
  }
})

test('fetchChatImage reassembles chunked binary responses seamlessly', async () => {
  clearAllImageCaches()
  const part0 = new Uint8Array([1, 2, 3, 4])
  const part1 = new Uint8Array([5, 6, 7])
  const callBinary = async (_endpoint: string, payload: unknown) => {
    const p = payload as { offset?: number; chunkable?: boolean }
    if (p.offset === undefined) {
      assert.equal(p.chunkable, true)
      return { value: { mime: 'image/png', size: 7, nextOffset: 4, done: false } as never, binary: part0 }
    }
    assert.equal(p.offset, 4)
    return { value: { mime: 'image/png', size: 7, nextOffset: 7, done: true } as never, binary: part1 }
  }
  const uri = await fetchChatImage(async () => { throw new Error('expected binary') }, callBinary, 's-chunk', 'att-big', false)
  assert.ok(uri.startsWith('data:image/png;base64,'))
  const decoded = Buffer.from(uri.slice('data:image/png;base64,'.length), 'base64')
  assert.deepEqual(decoded, Buffer.from([1, 2, 3, 4, 5, 6, 7]))
  clearAllImageCaches()
})

test('photoFromCachedImage extracts Photo from native data URIs and Web off-heap Blobs', async () => {
  const nativeEntry = { uri: 'data:image/png;base64,QUJD', mime: 'image/png', bytes: 4, objectUrl: false, at: 1 }
  assert.deepEqual(photoFromCachedImage(nativeEntry, 'shot.png'), { mime: 'image/png', data: 'QUJD', name: 'shot.png' })

  const blob = new Blob(['webp-bytes'], { type: 'image/webp' })
  const webEntry = { uri: 'blob:http://localhost/1', mime: 'image/webp', blob, bytes: 10, objectUrl: true, at: 1 }
  const fromBlob = photoFromCachedImage(webEntry, 'chart.webp')
  assert.equal(fromBlob?.mime, 'image/webp')
  assert.equal(fromBlob?.name, 'chart.webp')
  assert.equal(fromBlob?.blob, blob)
  assert.equal(await fromBlob?.blob?.text(), 'webp-bytes')

  assert.equal(photoFromCachedImage({ uri: 'https://example.com/a.png', bytes: 0, objectUrl: false, at: 1 }), undefined)
  assert.equal(photoFromCachedImage({ uri: 'data:image/png;base64,', bytes: 0, objectUrl: false, at: 1 }), undefined)
  assert.equal(photoFromCachedImage(null), undefined)
})

test('fetchMarkdownImage decodes base64 UTF-8 image/svg+xml payloads with multi-byte characters', async () => {
  clearAllImageCaches()
  const expectedSvg = '<svg xmlns="http://www.w3.org/2000/svg"><text>架构图 · café 🚀</text></svg>'
  const base64Svg = Buffer.from(expectedSvg, 'utf8').toString('base64')

  const entry = await fetchMarkdownImage(
    async () => ({ mime: 'image/svg+xml', bytes: base64Svg, rev: 'svg-rev-1' }),
    undefined,
    { sessionId: 's-svg', path: './diagram.svg', preview: false },
    's-svg::./diagram.svg',
  )

  assert.equal(entry?.mime, 'image/svg+xml')
  assert.equal(entry?.svg, expectedSvg)
  assert.equal(entry?.rev, 'svg-rev-1')
  assert.equal(entry?.bytes, expectedSvg.length)
  assert.equal(entry?.objectUrl, false)
  clearAllImageCaches()
})

test('P2-16: fetchMarkdownImage reassembles multi-chunk image/svg+xml before UTF-8 decoding (binary & base64 JSON)', async () => {
  clearAllImageCaches()
  const expectedSvg = `<svg xmlns="http://www.w3.org/2000/svg"><text>架构图 · café 🚀 ${'x'.repeat(200)}</text></svg>`
  const fullBytes = new TextEncoder().encode(expectedSvg)
  // Cut deliberately inside the multi-byte UTF-8 sequence for "架构图" so decoding chunk 0 alone would corrupt it.
  const cut1 = expectedSvg.indexOf('构') + 2
  const cut2 = cut1 + 50
  const chunks = [
    fullBytes.slice(0, cut1),
    fullBytes.slice(cut1, cut2),
    fullBytes.slice(cut2),
  ]

  // 1. Binary chunked SVG
  const binaryOffsets: (number | undefined)[] = []
  const callBinary = async (_endpoint: string, payload: unknown) => {
    const p = payload as { offset?: number }
    binaryOffsets.push(p.offset)
    if (p.offset === undefined) {
      return { value: { mime: 'image/svg+xml', rev: 'big-svg-1', size: fullBytes.byteLength, nextOffset: cut1, done: false } as never, binary: chunks[0] }
    }
    if (p.offset === cut1) {
      return { value: { mime: 'image/svg+xml', rev: 'big-svg-1', size: fullBytes.byteLength, nextOffset: cut2, done: false } as never, binary: chunks[1] }
    }
    assert.equal(p.offset, cut2)
    return { value: { mime: 'image/svg+xml', rev: 'big-svg-1', size: fullBytes.byteLength, nextOffset: fullBytes.byteLength, done: true } as never, binary: chunks[2] }
  }
  const binEntry = await fetchMarkdownImage(
    async () => { throw new Error('expected binary') },
    callBinary,
    { sessionId: 's-svg-bin', path: './big.svg', preview: false },
    's-svg-bin::./big.svg',
  )
  assert.deepEqual(binaryOffsets, [undefined, cut1, cut2])
  assert.equal(binEntry?.mime, 'image/svg+xml')
  assert.equal(binEntry?.svg, expectedSvg)
  assert.equal(binEntry?.rev, 'big-svg-1')

  // 2. Base64 JSON chunked SVG
  const jsonOffsets: (number | undefined)[] = []
  const callJson = async (_endpoint: string, payload: unknown) => {
    const p = payload as { offset?: number }
    jsonOffsets.push(p.offset)
    if (p.offset === undefined) {
      return { mime: 'image/svg+xml', rev: 'big-svg-2', bytes: Buffer.from(chunks[0]).toString('base64'), size: fullBytes.byteLength, nextOffset: cut1, done: false }
    }
    if (p.offset === cut1) {
      return { mime: 'image/svg+xml', rev: 'big-svg-2', bytes: Buffer.from(chunks[1]).toString('base64'), size: fullBytes.byteLength, nextOffset: cut2, done: false }
    }
    return { mime: 'image/svg+xml', rev: 'big-svg-2', bytes: Buffer.from(chunks[2]).toString('base64'), size: fullBytes.byteLength, nextOffset: fullBytes.byteLength, done: true }
  }
  const jsonEntry = await fetchMarkdownImage(
    callJson,
    undefined,
    { sessionId: 's-svg-json', path: './big-json.svg', preview: false },
    's-svg-json::./big-json.svg',
  )
  assert.deepEqual(jsonOffsets, [undefined, cut1, cut2])
  assert.equal(jsonEntry?.mime, 'image/svg+xml')
  assert.equal(jsonEntry?.svg, expectedSvg)
  clearAllImageCaches()
})

test('fetchMarkdownImage does not overwrite or revoke a full-res cache entry when a slower chunked preview finishes later', async () => {
  clearAllImageCaches()
  const revoked: string[] = []
  const origRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }
  try {
    let releasePreviewChunk1!: () => void
    const chunk0Done = new Promise<void>(resolve => {
      // resolved once preview chunk 0 has been returned and chunk 1 is paused
      setTimeout(resolve, 0)
    })
    let signalChunk0!: () => void
    const waitChunk0 = new Promise<void>(resolve => { signalChunk0 = resolve })
    const waitChunk1 = new Promise<void>(resolve => { releasePreviewChunk1 = resolve })

    const callBinary = async (_endpoint: string, payload: unknown) => {
      const p = payload as { preview?: boolean; offset?: number }
      if (p.preview === true) {
        if (p.offset === undefined) {
          signalChunk0()
          return {
            value: { mime: 'image/jpeg', preview: true, rev: '500:samehash:p', size: 6, nextOffset: 3, done: false } as never,
            binary: new Uint8Array([1, 2, 3]),
          }
        }
        await waitChunk1
        return {
          value: { mime: 'image/jpeg', preview: true, rev: '500:samehash:p', size: 6, nextOffset: 6, done: true } as never,
          binary: new Uint8Array([4, 5, 6]),
        }
      }
      return {
        value: { mime: 'image/png', preview: false, rev: '500:samehash', size: 8, done: true } as never,
        binary: new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]),
      }
    }

    const cacheKey = 's-race::./diagram.png'
    const previewPromise = fetchMarkdownImage(
      async () => { throw new Error('expected binary') },
      callBinary,
      { sessionId: 's-race', path: './diagram.png', preview: true },
      cacheKey,
    )
    await waitChunk0
    await chunk0Done

    // Full-res image arrives while the preview is still waiting on chunk 1.
    const fullEntry = await fetchMarkdownImage(
      async () => { throw new Error('expected binary') },
      callBinary,
      { sessionId: 's-race', path: './diagram.png', preview: false },
      cacheKey,
    )
    assert.equal(fullEntry?.isPreview, false)
    assert.equal(fullEntry?.rev, '500:samehash')

    // Now let the slower chunked preview finish — it must reuse the cached full-res entry untouched.
    releasePreviewChunk1()
    const previewResult = await previewPromise
    assert.equal(previewResult, fullEntry, 'late chunked preview must return existing full-res entry')
    assert.equal(markdownImageCache.get(cacheKey), fullEntry, 'cache must retain the full-res entry')
    assert.equal(markdownImageCache.get(cacheKey)?.isPreview, false)
    assert.deepEqual(revoked, [], 'full-res entry must never be revoked by a late preview')
  } finally {
    URL.revokeObjectURL = origRevoke
    clearAllImageCaches()
  }
})

test('clearAllImageCaches invalidates in-flight markdown and chat image fetches without poisoning caches or leaking Blob URLs', async () => {
  clearAllImageCaches()
  const revoked: string[] = []
  const origRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }
  try {
    let releaseMd!: () => void
    let releaseChat!: () => void
    let mdCalls = 0
    let chatCalls = 0

    const mdPending = fetchMarkdownImage(
      async () => {
        mdCalls += 1
        if (mdCalls === 1) await new Promise<void>(resolve => { releaseMd = resolve })
        return { mime: 'image/png', rev: `rev-${mdCalls}`, bytes: Buffer.from([1, 2, 3]).toString('base64') }
      },
      undefined,
      { sessionId: 's-gen', path: './shot.png', preview: false },
      's-gen::./shot.png',
    )
    const chatPending = fetchChatImage(
      async () => {
        chatCalls += 1
        if (chatCalls === 1) await new Promise<void>(resolve => { releaseChat = resolve })
        return { mime: 'image/png', data: Buffer.from([4, 5, 6]).toString('base64') }
      },
      undefined,
      's-gen',
      'att-gen',
      true,
    )

    // Allow both RPCs to start, then clear all caches (e.g. host switch / unpair).
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(mdCalls, 1)
    assert.equal(chatCalls, 1)
    clearAllImageCaches()

    // A fresh request after clear must NOT coalesce onto the stale pre-clear in-flight promise.
    const freshMd = await fetchMarkdownImage(
      async () => {
        mdCalls += 1
        return { mime: 'image/png', rev: 'rev-fresh', bytes: Buffer.from([9, 9]).toString('base64') }
      },
      undefined,
      { sessionId: 's-gen', path: './shot.png', preview: false },
      's-gen::./shot.png',
    )
    assert.equal(mdCalls, 2)
    assert.equal(freshMd?.rev, 'rev-fresh')

    // Now resolve the stale pre-clear RPCs: BOTH markdown and chat reject with CACHE_INVALIDATED
    // (never resolving null/undefined or a stale data: URI), and neither may overwrite caches.
    releaseMd()
    releaseChat()
    await assert.rejects(mdPending, isImageCacheInvalidatedError, 'stale pre-clear fetchMarkdownImage must reject with CACHE_INVALIDATED')
    await assert.rejects(chatPending, isImageCacheInvalidatedError, 'stale pre-clear fetchChatImage must reject with CACHE_INVALIDATED')
    assert.equal(markdownImageCache.get('s-gen::./shot.png')?.rev, 'rev-fresh', 'stale markdown fetch must not overwrite fresh cache entry')
    assert.equal(previewImageCache.get('s-gen:att-gen'), undefined, 'stale chat fetch must not repopulate cleared cache')
    assert.deepEqual(revoked, [])
  } finally {
    URL.revokeObjectURL = origRevoke
    clearAllImageCaches()
  }
})

test('fetchChatImageEntry holds handoff ref across concurrent Web LRU eviction and notifies generation subscribers', async () => {
  clearAllImageCaches()
  const gens: number[] = []
  const unsub = subscribeImageCacheGeneration(g => gens.push(g))
  const startGen = getImageCacheGeneration()

  const prevDoc = (globalThis as Record<string, unknown>).document
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  let blobSeq = 0
  const created: string[] = []
  const revoked: string[] = []
  ;(globalThis as Record<string, unknown>).document = {}
  URL.createObjectURL = () => {
    blobSeq += 1
    const u = `blob:handoff-${blobSeq}`
    created.push(u)
    return u
  }
  URL.revokeObjectURL = (url: string) => { revoked.push(url) }

  try {
    // 1. Trigger LRU eviction of victim-0 immediately after cache.set and strictly BEFORE
    //    the caller's `.then()` microtask runs; the handoff hold must keep victim-0's Blob URL
    //    alive until `.then()` retains it, then revoke cleanly once the caller releases!
    let seenUriInThen: string | undefined
    let retainedRelease: (() => void) | undefined
    let evictedBeforeThen = false
    const origSet = originalImageCache.set.bind(originalImageCache)
    let flooding = false
    ;(originalImageCache as { set: typeof originalImageCache.set }).set = (k, v) => {
      origSet(k, v)
      if (!flooding && k === 's-lru:victim-0') {
        flooding = true
        for (let i = 1; i <= 8; i += 1) {
          origSet(`s-lru:flood-${i}`, {
            uri: `blob:flood-${i}`,
            mime: 'image/png',
            bytes: 16,
            objectUrl: true,
            isPreview: false,
            at: Date.now(),
          })
        }
        evictedBeforeThen = v.evicted === true && seenUriInThen === undefined
        flooding = false
      }
    }

    try {
      const firstPromise = fetchChatImageEntry(
        async () => ({ mime: 'image/png', data: Buffer.from([1, 2, 3, 4]).toString('base64') }),
        undefined,
        's-lru',
        'victim-0',
        false,
      )
      await firstPromise.then((entry) => {
        seenUriInThen = entry.uri
        retainedRelease = retainImageEntry(entry)
      })
    } finally {
      ;(originalImageCache as { set: typeof originalImageCache.set }).set = origSet
    }
    assert.equal(evictedBeforeThen, true, 'victim-0 must be evicted strictly before caller .then() runs')
    assert.equal(seenUriInThen, 'blob:handoff-1', 'caller .then() must receive a live non-revoked Blob URL even after immediate LRU eviction')
    assert.equal(revoked.includes('blob:handoff-1'), false, 'retained entry must not be revoked while caller holds it')

    // Drain microtasks to verify handoff release does not revoke while caller still retains.
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(revoked.includes('blob:handoff-1'), false)

    // Releasing the caller's retain revokes the already-evicted Blob URL cleanly.
    retainedRelease!()
    assert.equal(revoked.includes('blob:handoff-1'), true, 'evicted Blob URL must revoke once caller releases')

    // 2. An unretained evicted entry must automatically revoke after the handoff microtask drains (no leak).
    const unretained = await fetchChatImageEntry(
      async () => ({ mime: 'image/png', data: Buffer.from([7, 8]).toString('base64') }),
      undefined,
      's-lru',
      'unretained-0',
      false,
    )
    const unretainedUri = unretained.uri!
    assert.ok(unretainedUri.startsWith('blob:handoff-'))
    clearAllImageCaches()
    assert.deepEqual(gens, [startGen + 1], 'clearAllImageCaches must notify generation subscribers')
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(revoked.includes(unretainedUri), true, 'unretained evicted entry must revoke once handoff drains')

    // 3. fetchMarkdownImage holds the same Web Blob URL handoff reference across immediate LRU eviction.
    let mdSeenUri: string | undefined
    let mdRelease: (() => void) | undefined
    let mdEvictedBeforeThen = false
    const origMdSet = markdownImageCache.set.bind(markdownImageCache)
    let mdFlooding = false
    ;(markdownImageCache as { set: typeof markdownImageCache.set }).set = (k, v) => {
      origMdSet(k, v)
      if (!mdFlooding && k === 's-md-lru::./victim.png') {
        mdFlooding = true
        for (let i = 1; i <= 64; i += 1) {
          origMdSet(`s-md-lru::./flood-${i}.png`, {
            uri: `blob:md-flood-${i}`,
            mime: 'image/png',
            bytes: 16,
            objectUrl: true,
            isPreview: false,
            at: Date.now(),
          })
        }
        mdEvictedBeforeThen = v.evicted === true && mdSeenUri === undefined
        mdFlooding = false
      }
    }
    try {
      const mdPromise = fetchMarkdownImage(
        async () => ({ mime: 'image/png', rev: 'r-md-1', bytes: Buffer.from([9, 8, 7]).toString('base64') }),
        undefined,
        { sessionId: 's-md-lru', path: './victim.png', preview: false },
        's-md-lru::./victim.png',
      )
      await mdPromise.then((entry) => {
        mdSeenUri = entry?.uri
        mdRelease = retainImageEntry(entry)
      })
    } finally {
      ;(markdownImageCache as { set: typeof markdownImageCache.set }).set = origMdSet
    }
    assert.equal(mdEvictedBeforeThen, true, 'markdown victim must be evicted strictly before caller .then() runs')
    assert.ok(mdSeenUri?.startsWith('blob:handoff-'), 'fetchMarkdownImage .then() must receive live non-revoked Blob URL after immediate LRU eviction')
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(revoked.includes(mdSeenUri!), false, 'retained markdown Blob URL must not revoke while held')
    mdRelease!()
    assert.equal(revoked.includes(mdSeenUri!), true, 'evicted markdown Blob URL must revoke once caller releases')

    // 4. Reused cached Blob URL entries returned from fetchMarkdownImage (unchanged:true,
    //    fullResBefore, and fullResAfter) must also hold the handoff ref across concurrent
    //    eviction / clearAllImageCaches() until caller .then() runs retainImageEntry.
    for (const mode of ['unchanged', 'fullResBefore', 'fullResAfter'] as const) {
      clearAllImageCaches()
      revoked.length = 0
      const reusedKey = `s-reuse::./${mode}.png`
      const reusedUri = `blob:reused-${mode}`
      const reusedEntry: CachedImage = {
        uri: reusedUri,
        mime: 'image/png',
        rev: 'rev-same',
        isPreview: false,
        bytes: 16,
        objectUrl: true,
        at: Date.now() - 120_000,
      }
      if (mode !== 'fullResAfter') markdownImageCache.set(reusedKey, reusedEntry)

      let releaseChunk1!: () => void
      const waitChunk1 = new Promise<void>(resolve => { releaseChunk1 = resolve })
      const p = fetchMarkdownImage(
        async (_ep, payload) => {
          const req = payload as { knownRev?: string; offset?: number }
          if (mode === 'unchanged') {
            assert.equal(req.knownRev, 'rev-same')
            return { unchanged: true, rev: 'rev-same' }
          }
          if (mode === 'fullResBefore') {
            return { mime: 'image/png', preview: true, rev: 'rev-same:p', bytes: Buffer.from([1, 2]).toString('base64') }
          }
          if (req.offset === undefined) {
            return { mime: 'image/png', preview: true, rev: 'rev-same:p', bytes: Buffer.from([1, 2]).toString('base64'), nextOffset: 2, done: false }
          }
          await waitChunk1
          return { mime: 'image/png', preview: true, rev: 'rev-same:p', bytes: Buffer.from([3, 4]).toString('base64'), nextOffset: 4, done: true }
        },
        undefined,
        { sessionId: 's-reuse', path: `./${mode}.png`, preview: mode !== 'unchanged', ...(mode === 'unchanged' ? { knownRev: 'rev-same' } : {}) },
        reusedKey,
      )

      if (mode === 'fullResAfter') {
        // Let chunk 0 finish while full-res is absent, then populate full-res before chunk 1 resolves.
        await new Promise(resolve => setTimeout(resolve, 5))
        markdownImageCache.set(reusedKey, reusedEntry)
        releaseChunk1()
      }

      // Trigger eviction strictly after the inner fetch resolves? Attach a microtask flood right as
      // the promise settles by racing LRU eviction after runOnce completes: flood cache immediately
      // once the RPC resolves so refCount === 0 would immediately revoke if handoff were missing.
      let seenReusedUri: string | undefined
      let reuseRelease: (() => void) | undefined
      const origGet = markdownImageCache.get.bind(markdownImageCache)
      let evictedInFlight = false
      ;(markdownImageCache as { get: typeof markdownImageCache.get }).get = (k) => {
        const res = origGet(k)
        if (k === reusedKey && res === reusedEntry && !evictedInFlight) {
          evictedInFlight = true
          // Queue LRU eviction on next microtask right after handoff(reusedEntry) runs
          // and before caller .then() can settle if handoff wasn't held.
          queueMicrotask(() => {
            for (let i = 1; i <= 64; i += 1) {
              markdownImageCache.set(`s-reuse::./flood-${mode}-${i}.png`, {
                uri: `blob:reuse-flood-${mode}-${i}`,
                mime: 'image/png',
                bytes: 16,
                objectUrl: true,
                isPreview: false,
                at: Date.now(),
              })
            }
          })
        }
        return res
      }
      try {
        await p.then((entry) => {
          seenReusedUri = entry?.uri
          reuseRelease = retainImageEntry(entry)
        })
      } finally {
        ;(markdownImageCache as { get: typeof markdownImageCache.get }).get = origGet
      }
      assert.equal(evictedInFlight, true, `${mode}: reuse path must hit cache`)
      assert.equal(seenReusedUri, reusedUri, `${mode}: reused Blob URL must stay live across concurrent LRU eviction`)
      await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(revoked.includes(reusedUri), false, `${mode}: retained reused Blob URL must not revoke while held`)
      reuseRelease!()
      assert.equal(revoked.includes(reusedUri), true, `${mode}: evicted reused Blob URL must revoke once caller releases`)
    }
  } finally {
    unsub()
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = prevDoc
    clearAllImageCaches()
  }
})

test('fetchMarkdownImage rejects with ImageCacheInvalidatedError even on empty SVG payload when cacheGen advances', async () => {
  clearAllImageCaches()
  let release!: () => void
  const pending = fetchMarkdownImage(
    async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { mime: 'image/svg+xml', bytes: '' }
    },
    undefined,
    { sessionId: 's-svg-inv', path: './empty.svg', preview: false },
    's-svg-inv::./empty.svg',
  )
  await new Promise(resolve => setTimeout(resolve, 5))
  clearAllImageCaches()
  release()
  await assert.rejects(pending, isImageCacheInvalidatedError, 'empty SVG after cache clear must reject with ImageCacheInvalidatedError rather than resolving null')
  clearAllImageCaches()
})

test('legacy host without meta.rev does not reuse stale full-res cache on preview refetch after cache bump', async () => {
  clearAllImageCaches()
  const fullBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])
  const updatedPreviewBytes = new Uint8Array([137, 80, 78, 71, 9, 8, 7, 6])
  let calls = 0
  const call = async (_method: string, payload?: unknown) => {
    calls += 1
    const params = (payload ?? {}) as Record<string, unknown>
    if (params.preview) {
      return { mime: 'image/png', bytes: Buffer.from(updatedPreviewBytes).toString('base64'), done: true, preview: true }
    }
    return { mime: 'image/png', bytes: Buffer.from(fullBytes).toString('base64'), done: true }
  }
  const full = await fetchMarkdownImage(call, undefined, { sessionId: 's-norev', path: './chart.png', preview: false }, 's-norev::./chart.png:full')
  assert.ok(full && full.uri, 'full-res entry cached without rev')
  assert.equal(full.isPreview, false)
  const fullUri = full.uri

  // Simulate bumpMarkdownImageCache() invalidating cached timestamps on disk edit.
  const cachedFull = markdownImageCache.get('s-norev::./chart.png:full')
  assert.ok(cachedFull)
  cachedFull.at = 0

  const freshPreview = await fetchMarkdownImage(call, undefined, { sessionId: 's-norev', path: './chart.png', preview: true }, 's-norev::./chart.png')
  assert.equal(calls, 2, 'preview refetch must query host after cache bump')
  assert.ok(freshPreview && freshPreview.uri, 'fresh preview returned')
  assert.equal(freshPreview.isPreview, true, 'must not reuse stale unversioned full-res entry')
  assert.notEqual(freshPreview.uri, fullUri, 'fresh preview must not return stale full-res URI')
  clearAllImageCaches()
})
