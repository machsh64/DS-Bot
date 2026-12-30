import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import {
  ANNOUNCEMENTS_STATE_KEY,
  createMobileAnnouncementStore,
  fetchAnnouncementsFromSources,
  mobileAnnouncementsDisabledByEnv,
  resolveMobileAnnouncementUrls,
} from './announcements-core.ts'

const MOBILE_FEED = {
  schemaVersion: 1,
  announcements: [
    {
      id: '2026-12-25-mobile-info',
      publishedAt: '2026-12-25',
      startsAt: '2026-12-25T00:00:00Z',
      expiresAt: '2026-12-31T23:59:59Z',
      severity: 'info',
      platforms: ['mobile'],
      minVersion: '0.4.0',
      locales: {
        zh: { title: '移动端通知', body: '这是一条官方公告。' },
        en: { title: 'Mobile notice', body: 'This is an official notice.' },
      },
    },
    {
      id: '2026-12-25-desktop-only',
      publishedAt: '2026-12-25',
      severity: 'critical',
      platforms: ['desktop'],
      locales: {
        en: { title: 'Desktop only', body: 'Should not show on phone.' },
      },
    },
  ],
}

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    storage: {
      async getItemAsync(key: string) { return map.get(key) ?? null },
      async setItemAsync(key: string, value: string) { map.set(key, value) },
    },
  }
}

test('fetchAnnouncementsFromSources falls back across mirrors, respects empty primary, and handles 304', async () => {
  const seen: Array<{ url: string; etag: string | null }> = []
  let scenario: 'fallback' | 'not-modified' | 'empty-primary' = 'fallback'
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined
    seen.push({ url, etag: headers?.['If-None-Match'] ?? null })
    if (scenario === 'fallback') {
      if (url.includes('primary.example')) return new Response('down', { status: 502 })
      return new Response(JSON.stringify(MOBILE_FEED), {
        status: 200,
        headers: { etag: '"m1"' },
      })
    }
    if (scenario === 'not-modified') {
      if (url.includes('primary.example')) return new Response('down', { status: 502 })
      return new Response(null, { status: 304, headers: { etag: '"m1"' } })
    }
    if (url.includes('primary.example')) {
      return new Response(JSON.stringify({ schemaVersion: 1, announcements: [] }), { status: 200 })
    }
    throw new Error('mirror should not run after valid empty primary')
  }) as unknown as typeof fetch

  const urls = ['https://primary.example/announcements.json', 'https://mirror.example/announcements.json']
  const first = await fetchAnnouncementsFromSources(urls, { fetchImpl: fakeFetch })
  assert.equal(first.status, 'ok')
  if (first.status === 'ok') {
    assert.equal(first.sourceUrl, urls[1])
    assert.equal(first.etag, '"m1"')
    assert.equal(first.items.length, 2)
  }

  scenario = 'not-modified'
  const second = await fetchAnnouncementsFromSources(urls, {
    fetchImpl: fakeFetch,
    cachedSourceUrl: urls[1],
    etag: '"m1"',
  })
  assert.equal(second.status, 'not-modified')
  assert.equal(seen.at(-1)?.etag, '"m1"')

  scenario = 'empty-primary'
  const third = await fetchAnnouncementsFromSources(urls, { fetchImpl: fakeFetch })
  assert.equal(third.status, 'ok')
  if (third.status === 'ok') {
    assert.deepEqual(third.items, [])
  }
})

test('mobile announcement store filters by platform, auto-opens once, persists dismiss, and honors toggles and env', async () => {
  const { map, storage } = makeMemoryStorage()
  let enabledPref = true
  let fetchCount = 0
  let clock = Date.parse('2026-12-25T12:00:00Z')

  const fakeFetch = (async () => {
    fetchCount += 1
    return new Response(JSON.stringify(MOBILE_FEED), {
      status: 200,
      headers: { etag: '"e1"' },
    })
  }) as unknown as typeof fetch

  const store = createMobileAnnouncementStore({
    storage,
    readEnabled: async () => enabledPref,
    writeEnabled: async (next) => { enabledPref = next },
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: fakeFetch,
    now: () => clock,
  })

  const snap = await store.refresh({ force: true, autoOpen: true })
  assert.equal(fetchCount, 1)
  assert.deepEqual(snap.pending.map(a => a.id), ['2026-12-25-mobile-info'])
  assert.equal(snap.modal.open, true)
  assert.equal(snap.modal.mode, 'auto')

  // Dismissing persists and removes from pending while keeping in active list for manual view.
  await store.dismiss('2026-12-25-mobile-info')
  store.closeModal('auto')
  const afterDismiss = store.getSnapshot()
  assert.equal(afterDismiss.pending.length, 0)
  assert.equal(afterDismiss.active.length, 1)
  assert.equal(afterDismiss.modal.open, false)
  assert.ok(map.get(ANNOUNCEMENTS_STATE_KEY)?.includes('2026-12-25-mobile-info'))

  // Manual open shows active notices even after dismissal.
  store.openManual()
  assert.equal(store.getSnapshot().modal.open, true)
  assert.equal(store.getSnapshot().modal.mode, 'manual')
  assert.equal(store.getSnapshot().modal.items.length, 1)
  store.closeModal('manual')

  // Disabling preference stops future fetches.
  await store.setEnabled(false)
  assert.equal(enabledPref, false)
  clock += 60 * 60_000
  await store.refresh({ force: true })
  assert.equal(fetchCount, 1)

  // Env helpers.
  assert.equal(mobileAnnouncementsDisabledByEnv({ EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED: '1' }), 'EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED')
  assert.equal(mobileAnnouncementsDisabledByEnv({ DS_BOT_ANNOUNCEMENTS_DISABLED: 'true' }), 'DS_BOT_ANNOUNCEMENTS_DISABLED')
  assert.deepEqual(resolveMobileAnnouncementUrls({ EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://custom.example/a.json' }), ['https://custom.example/a.json'])
})

test('mobile store deduplicates concurrent load(), respects timer vs resume cooldown, and recovers after toggle OFF->ON', async () => {
  const { storage } = makeMemoryStorage()
  let readCalls = 0
  let releaseRead!: () => void
  const readGate = new Promise<void>(resolve => { releaseRead = resolve })
  const slowStorage = {
    async getItemAsync(key: string) {
      readCalls += 1
      await readGate
      return storage.getItemAsync(key)
    },
    setItemAsync: storage.setItemAsync,
  }
  let enabledPref = true
  let fetchCalls = 0
  let clock = Date.parse('2026-12-25T12:00:00Z')
  let firstFetchStarted!: () => void
  const firstFetchGate = new Promise<void>(resolve => { firstFetchStarted = resolve })

  const store = createMobileAnnouncementStore({
    storage: slowStorage,
    readEnabled: async () => enabledPref,
    writeEnabled: async (next) => { enabledPref = next },
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: ((_url: string, init?: RequestInit) => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        firstFetchStarted()
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return Promise.resolve(new Response(JSON.stringify(MOBILE_FEED), { status: 200 }))
    }) as unknown as typeof fetch,
    now: () => clock,
  })

  // Concurrent load() calls hydrate storage once and never clobber subsequent mutations.
  const p1 = store.load()
  const p2 = store.load()
  releaseRead()
  await Promise.all([p1, p2])
  assert.equal(readCalls, 1)

  // Abort in-flight fetch via setEnabled(false), then setEnabled(true) starts a new fetch.
  const abortedRefresh = store.refresh({ force: true, autoOpen: false })
  await firstFetchGate
  await store.setEnabled(false)
  await abortedRefresh
  await store.setEnabled(true)
  for (let i = 0; i < 40 && store.getSnapshot().pending.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(fetchCalls, 2)
  assert.equal(store.getSnapshot().pending.length, 1)

  // Foreground resume within cooldown skips fetch; timer poll with respectPollCooldown=false runs.
  clock += 10 * 60_000
  await store.refresh({ force: false, autoOpen: false, respectPollCooldown: true })
  assert.equal(fetchCalls, 2)
  await store.refresh({ force: false, autoOpen: false, respectPollCooldown: false })
  assert.equal(fetchCalls, 3)
})

test('mobile setEnabled cancels synchronously and serializes rapid OFF->ON toggles without aborting newer fetch', async () => {
  const { storage } = makeMemoryStorage()
  const written: boolean[] = []
  let markFirstWriteStarted!: () => void
  const firstWriteStarted = new Promise<void>(resolve => { markFirstWriteStarted = resolve })
  let releaseFirstWrite!: () => void
  const firstWriteGate = new Promise<void>(resolve => { releaseFirstWrite = resolve })
  let fetchCalls = 0
  let firstFetchAborted = false
  let markFirstFetchStarted!: () => void
  const firstFetchStarted = new Promise<void>(resolve => { markFirstFetchStarted = resolve })
  const store = createMobileAnnouncementStore({
    storage,
    readEnabled: async () => true,
    writeEnabled: async (value) => {
      if (written.length === 0) {
        markFirstWriteStarted()
        await firstWriteGate
      }
      written.push(value)
    },
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: async (_url, init) => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        markFirstFetchStarted()
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            firstFetchAborted = true
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      return new Response(JSON.stringify(MOBILE_FEED), { status: 200 })
    },
    now: () => Date.parse('2026-12-26T00:00:00Z'),
  })

  await store.load()
  const inflight = store.refresh({ force: true, autoOpen: false })
  await firstFetchStarted
  // Toggle OFF: in-flight fetch must abort BEFORE writeEnabled(false) finishes.
  const offPromise = store.setEnabled(false)
  await firstWriteStarted
  assert.equal(firstFetchAborted, true)
  // Rapidly toggle ON while writeEnabled(false) is still pending on disk.
  const onPromise = store.setEnabled(true)
  releaseFirstWrite()
  await Promise.all([inflight, offPromise, onPromise])
  for (let i = 0; i < 40 && store.getSnapshot().pending.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(written, [false, true])
  assert.equal(store.getSnapshot().enabled, true)
  assert.equal(fetchCalls, 2)
  assert.equal(store.getSnapshot().pending.length, 1)
})

test('mobile fetch validates redirects, strips If-None-Match cross-origin, and auto modal closes on withdrawal/expiry', async () => {
  const seenHeaders: Array<{ url: string; etag: string | null }> = []
  const res = await fetchAnnouncementsFromSources(
    [
      'https://localhost./a.json',
      'https://foo.local./a.json',
      'https://2130706433/a.json',
      'https://bad-http.example/a.json',
      'https://bad-ip.example/a.json',
      'https://primary.example/a.json',
    ],
    {
      etag: '"etag-1"',
      cachedSourceUrl: 'https://primary.example/a.json',
      fetchImpl: async (input, init) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        seenHeaders.push({ url, etag: headers['If-None-Match'] ?? null })
        if (url === 'https://bad-http.example/a.json') {
          return new Response('', { status: 302, headers: { location: 'http://downgrade.example/a.json' } })
        }
        if (url === 'https://bad-ip.example/a.json') {
          return new Response('', { status: 302, headers: { location: 'https://127.0.0.1/a.json' } })
        }
        if (url === 'https://primary.example/a.json') {
          return new Response('', { status: 302, headers: { location: 'https://cdn.example/a.json' } })
        }
        if (url === 'https://cdn.example/a.json') {
          return new Response(JSON.stringify(MOBILE_FEED), { status: 200, headers: { etag: '"cdn-etag"' } })
        }
        throw new Error(`unexpected url ${url}`)
      },
    },
  )
  assert.equal(res.status, 'ok')
  // Cross-origin redirect must NOT bind cdn.example's ETag to primary.example.
  if (res.status === 'ok') assert.equal(res.etag, null)
  assert.deepEqual(seenHeaders, [
    { url: 'https://bad-http.example/a.json', etag: null },
    { url: 'https://bad-ip.example/a.json', etag: null },
    { url: 'https://primary.example/a.json', etag: '"etag-1"' },
    { url: 'https://cdn.example/a.json', etag: null },
  ])

  // 3-item auto modal: dismissing item A mid-session + background 304 does NOT drop A from modal.items,
  // while withdrawing A remotely prunes A cleanly, and withdrawing all closes the modal.
  const THREE_FEED = {
    schemaVersion: 1,
    announcements: [
      { id: 'n-a', severity: 'critical', platforms: ['mobile'], locales: { en: { title: 'A', body: 'Body A' } } },
      { id: 'n-b', severity: 'warning', platforms: ['mobile'], locales: { en: { title: 'B', body: 'Body B' } } },
      { id: 'n-c', severity: 'info', platforms: ['mobile'], locales: { en: { title: 'C', body: 'Body C' } } },
    ],
  }
  const { storage } = makeMemoryStorage()
  let clock = Date.parse('2026-12-26T00:00:00Z')
  let mode: 'all' | '304' | 'drop-a' | 'empty' = 'all'
  const store = createMobileAnnouncementStore({
    storage,
    readEnabled: async () => true,
    writeEnabled: async () => {},
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: async () => {
      if (mode === '304') return new Response(null, { status: 304 })
      if (mode === 'drop-a') {
        return new Response(JSON.stringify({ schemaVersion: 1, announcements: THREE_FEED.announcements.slice(1) }), { status: 200 })
      }
      if (mode === 'empty') {
        return new Response(JSON.stringify({ schemaVersion: 1, announcements: [] }), { status: 200 })
      }
      return new Response(JSON.stringify(THREE_FEED), { status: 200, headers: { etag: '"v1"' } })
    },
    now: () => clock,
  })
  await store.refresh({ force: true, autoOpen: true })
  assert.deepEqual(store.getSnapshot().modal.items.map(i => i.id), ['n-a', 'n-b', 'n-c'])

  // User clicks Next on A -> A is dismissed, then 304 refresh fires while reading B: queue stays [A, B, C].
  await store.dismiss('n-a')
  mode = '304'
  clock += 31 * 60_000
  await store.refresh({ force: false, autoOpen: true, respectPollCooldown: false })
  assert.equal(store.getSnapshot().modal.open, true)
  assert.deepEqual(store.getSnapshot().modal.items.map(i => i.id), ['n-a', 'n-b', 'n-c'])

  // Maintainer withdraws A remotely -> A is pruned cleanly while B & C stay open.
  mode = 'drop-a'
  clock += 31 * 60_000
  await store.refresh({ force: false, autoOpen: true, respectPollCooldown: false })
  assert.equal(store.getSnapshot().modal.open, true)
  assert.deepEqual(store.getSnapshot().modal.items.map(i => i.id), ['n-b', 'n-c'])

  // Maintainer withdraws all -> auto modal closes immediately.
  mode = 'empty'
  clock += 31 * 60_000
  await store.refresh({ force: false, autoOpen: true, respectPollCooldown: false })
  assert.equal(store.getSnapshot().modal.open, false)
  assert.deepEqual(store.getSnapshot().pending, [])
})

test('mobile native announcementsStorage survives repeated atomic writes when File.move mutates receiver uri', async () => {
  const files = new Map<string, Uint8Array>()
  ;(globalThis as unknown as Record<string, unknown>).__announcementsFsMock = files
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'expo-file-system') return { url: 'mock:expo-file-system-announcements', shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:expo-file-system-announcements') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const store = () => globalThis.__announcementsFsMock
            export const Paths = { document: '/mock-doc' }
            export const FileMode = { ReadOnly: 'read', Truncate: 'truncate' }
            export class File {
              constructor(base, name) {
                const prefix = typeof base === 'string' ? base : base.uri
                this.uri = prefix + '/' + name
                this.name = name
              }
              get exists() { return store().has(this.uri) }
              get size() { return store().get(this.uri)?.byteLength ?? 0 }
              create() { if (!store().has(this.uri)) store().set(this.uri, new Uint8Array(0)) }
              delete() { store().delete(this.uri) }
              move(dest) {
                const data = store().get(this.uri)
                if (!data) throw new Error('missing source ' + this.uri)
                if (store().has(dest.uri)) throw new Error('destination exists ' + dest.uri)
                store().delete(this.uri)
                store().set(dest.uri, data)
                // Mirror expo-file-system contract: File.move mutates receiver uri in place.
                this.uri = dest.uri
              }
              open() {
                const uri = this.uri
                return {
                  async readBytes() { return store().get(uri) ?? new Uint8Array(0) },
                  async writeBytes(bytes) { store().set(uri, new Uint8Array(bytes)) },
                  close() {},
                }
              }
            }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  try {
    const { announcementsStorage } = await import('./announcements-storage.ts')
    assert.equal(await announcementsStorage.getItemAsync(ANNOUNCEMENTS_STATE_KEY), null)

    // 1st write (initial creation)
    await announcementsStorage.setItemAsync(ANNOUNCEMENTS_STATE_KEY, '{"v":1,"d":[]}')
    assert.equal(await announcementsStorage.getItemAsync(ANNOUNCEMENTS_STATE_KEY), '{"v":1,"d":[]}')
    assert.deepEqual([...files.keys()], ['/mock-doc/dsbot-announcements.json'])

    // 2nd & 3rd writes (atomic swap over existing file — must keep primary intact and clean up .tmp/.bak)
    await announcementsStorage.setItemAsync(ANNOUNCEMENTS_STATE_KEY, '{"v":1,"d":["a"]}')
    assert.equal(await announcementsStorage.getItemAsync(ANNOUNCEMENTS_STATE_KEY), '{"v":1,"d":["a"]}')
    assert.deepEqual([...files.keys()], ['/mock-doc/dsbot-announcements.json'])

    await announcementsStorage.setItemAsync(ANNOUNCEMENTS_STATE_KEY, '{"v":1,"d":["a","b"]}')
    assert.equal(await announcementsStorage.getItemAsync(ANNOUNCEMENTS_STATE_KEY), '{"v":1,"d":["a","b"]}')
    assert.deepEqual([...files.keys()], ['/mock-doc/dsbot-announcements.json'])

    // Recovery from .bak if primary is missing after an interrupted swap
    files.set('/mock-doc/dsbot-announcements.json.bak', new TextEncoder().encode('{"v":1,"d":["bak"]}'))
    files.delete('/mock-doc/dsbot-announcements.json')
    assert.equal(await announcementsStorage.getItemAsync(ANNOUNCEMENTS_STATE_KEY), '{"v":1,"d":["bak"]}')
  } finally {
    hooks.deregister()
    delete (globalThis as unknown as Record<string, unknown>).__announcementsFsMock
  }
})

test('mobile stale refresh finishing savePersisted does not clear checking while newer refresh is active', async () => {
  let writeCount = 0
  let releaseFirstSave!: () => void
  const firstSaveGate = new Promise<void>(resolve => { releaseFirstSave = resolve })
  let markFirstSaveStarted!: () => void
  const firstSaveStarted = new Promise<void>(resolve => { markFirstSaveStarted = resolve })
  let releaseSecondFetch!: () => void
  const secondFetchGate = new Promise<void>(resolve => { releaseSecondFetch = resolve })
  let fetchCalls = 0
  const map = new Map<string, string>()
  const store = createMobileAnnouncementStore({
    storage: {
      async getItemAsync(key: string) { return map.get(key) ?? null },
      async setItemAsync(key: string, value: string) {
        writeCount += 1
        if (writeCount === 1) {
          markFirstSaveStarted()
          await firstSaveGate
        }
        map.set(key, value)
      },
    },
    readEnabled: async () => true,
    writeEnabled: async () => {},
    getVersion: () => '0.4.15',
    getPlatform: () => ['mobile', 'ios'],
    env: { EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: 'https://primary.example/announcements.json' },
    fetchImpl: async () => {
      fetchCalls += 1
      if (fetchCalls === 2) await secondFetchGate
      return new Response(JSON.stringify(MOBILE_FEED), { status: 200 })
    },
    now: () => Date.parse('2026-12-26T00:00:00Z'),
  })

  await store.load()
  const r1 = store.refresh({ force: true, autoOpen: false })
  await firstSaveStarted
  // Toggle OFF->ON while r1 is blocked inside savePersisted()
  await store.setEnabled(false)
  assert.deepEqual(store.getSnapshot().active, [])
  await store.setEnabled(true)
  // r2 is now in flight; release r1's savePersisted() and ensure checking stays true.
  for (let i = 0; i < 40 && fetchCalls < 2; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(store.getSnapshot().checking, true)
  releaseFirstSave()
  await r1
  assert.equal(store.getSnapshot().checking, true)
  releaseSecondFetch()
  for (let i = 0; i < 40 && store.getSnapshot().checking; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(store.getSnapshot().checking, false)
  assert.equal(store.getSnapshot().pending.length, 1)
})

test('mobile fetch works without global Buffer (Hermes/Web), allows hex-letter domains, and handles empty EXPO_PUBLIC URL', async () => {
  // Empty EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL falls back to DS_BOT_ANNOUNCEMENTS_URL.
  assert.deepEqual(
    resolveMobileAnnouncementUrls({
      EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL: '',
      DS_BOT_ANNOUNCEMENTS_URL: 'https://cafe.de/announcements.json',
    }),
    ['https://cafe.de/announcements.json'],
  )

  const originalBuffer = globalThis.Buffer
  ;(globalThis as unknown as { Buffer?: unknown }).Buffer = undefined
  try {
    // 1) Streaming Response (Expo Web path, splitting a multi-byte UTF-8 character across chunks) with cafe.de
    const payloadBytes = new TextEncoder().encode(JSON.stringify(MOBILE_FEED))
    const splitAt = Math.floor(payloadBytes.byteLength / 2)
    const streamRes = await fetchAnnouncementsFromSources(['https://cafe.de/announcements.json'], {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        type: 'basic',
        url: 'https://cafe.de/announcements.json',
        headers: new Headers(),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(payloadBytes.subarray(0, splitAt))
            controller.enqueue(payloadBytes.subarray(splitAt))
            controller.close()
          },
        }),
      }) as unknown as Response,
    })
    assert.equal(streamRes.status, 'ok')
    if (streamRes.status === 'ok') assert.equal(streamRes.items.length, 2)

    // 2) Non-streaming Response with only .text() (React Native Hermes path) + feed.ac domain
    const textOnlyRes = await fetchAnnouncementsFromSources(['https://feed.ac/announcements.json'], {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        type: 'basic',
        url: 'https://feed.ac/announcements.json',
        headers: new Headers(),
        text: async () => JSON.stringify(MOBILE_FEED),
      }) as unknown as Response,
    })
    assert.equal(textOnlyRes.status, 'ok')

    // 3) Non-streaming Response with only .arrayBuffer()
    const arrayBufRes = await fetchAnnouncementsFromSources(['https://fax.de/announcements.json'], {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        type: 'basic',
        url: 'https://fax.de/announcements.json',
        headers: new Headers(),
        arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(MOBILE_FEED)).buffer,
      }) as unknown as Response,
    })
    assert.equal(arrayBufRes.status, 'ok')

    // 4) Non-decimal IPv4 literals (e.g. 0x7f.0.0.1) remain blocked.
    const hexIpRes = await fetchAnnouncementsFromSources(['https://0x7f.0.0.1/announcements.json'], {
      fetchImpl: async () => { throw new Error('must not be called') },
    })
    assert.equal(hexIpRes.status, 'failed')
  } finally {
    globalThis.Buffer = originalBuffer
  }
})
