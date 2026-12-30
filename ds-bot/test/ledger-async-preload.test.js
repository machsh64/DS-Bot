import assert from 'node:assert/strict'
import fs, { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { createApiRoutes } from '../src/host/api/routes.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { bookFile, install as installLedger } from '../src/host/ledger.js'
import { createRoomReports } from '../src/host/room-reports.js'
import { install as installStore } from '../src/host/store.js'
import { cleanup } from './cleanup.js'
import { fakeContext } from './fake-ctx.js'

function patchFsSync(methods, observer) {
  const originals = {}
  for (const name of methods) {
    originals[name] = fs[name]
    fs[name] = function (...args) {
      observer(name, args[0])
      return originals[name].apply(this, args)
    }
  }
  syncBuiltinESMExports()
  return () => {
    for (const name of methods) fs[name] = originals[name]
    syncBuiltinESMExports()
  }
}

function makeTempHome(t, prefix) {
  const home = mkdtempSync(join(tmpdir(), prefix))
  cleanup(t, () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return home
}

function writeBookFile(home, book, records) {
  const dir = join(home, 'ledger')
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, bookFile(book))
  writeFileSync(filePath, records.map(r => `${JSON.stringify(r)}\n`).join(''))
  return filePath
}

test('hasBookAsync checks ledger existence asynchronously without invoking statSync and respects drop()', async (t) => {
  const home = makeTempHome(t, 'dsb-hasbook-async-')
  const rt = { home, readOnly: () => undefined, warn: () => {} }
  installLedger(rt)

  writeBookFile(home, 'group-present', [{ seq: 1, text: 'hello' }])

  const syncCalls = []
  const restore = patchFsSync(['statSync', 'openSync', 'readFileSync'], (method, target) => {
    if (typeof target === 'string' && target.includes(join(home, 'ledger'))) {
      syncCalls.push(`${method}:${target}`)
    }
  })
  try {
    assert.equal(await rt.ledger.hasBookAsync('group-present'), true)
    assert.equal(await rt.ledger.hasBookAsync('group-missing'), false)
    assert.deepEqual(syncCalls, [], `expected zero sync fs calls, saw: ${syncCalls.join(', ')}`)
  } finally {
    restore()
  }

  // Drop removes the file and marks it absent while in flight and after flush.
  rt.ledger.drop('group-present')
  assert.equal(await rt.ledger.hasBookAsync('group-present'), false)
  await rt.ledger.flush('group-present')
  assert.equal(await rt.ledger.hasBookAsync('group-present'), false)
})

test('read-only openAsync loads external appends via async I/O and skips statSync on immediate in-turn facade reads', async (t) => {
  const home = makeTempHome(t, 'dsb-ro-fresh-')
  const writer = { home, readOnly: () => undefined, warn: () => {} }
  const reader = { home, readOnly: () => 'another host holds lock', warn: () => {} }
  installLedger(writer)
  installLedger(reader)

  const book = 'group-live-ro'
  writer.ledger.append(book, { seq: 1, text: 'first' })
  writer.ledger.append(book, { seq: 2, text: 'second' })
  await writer.ledger.flush(book)

  const syncCalls = []
  const restore = patchFsSync(['statSync', 'openSync', 'fstatSync', 'readFileSync', 'readSync'], (method, target) => {
    if (typeof target === 'string' && target.includes(join(home, 'ledger'))) {
      syncCalls.push(`${method}:${target}`)
    }
  })
  try {
    // 1. Initial async open on cache miss loads records without sync fs calls.
    await reader.ledger.openAsync(book)
    assert.deepEqual(reader.ledger.records(book).map(r => r.seq), [1, 2])
    assert.equal(reader.ledger.lastSeq(book), 2)
    assert.equal(reader.ledger.firstSeq(book), 1)
    assert.equal(reader.ledger.record(book, 2)?.text, 'second')
    assert.deepEqual(reader.ledger.after(book, 1).map(r => r.seq), [2])
    assert.deepEqual(reader.ledger.range(book, 1, 2).map(r => r.seq), [1, 2])
    assert.deepEqual(syncCalls, [], `expected zero sync fs calls after initial openAsync, saw: ${syncCalls.join(', ')}`)

    // 2. External writer appends new records; awaiting openAsync picks them up via async tail read
    //    and subsequent in-turn facade reads still execute zero statSync/readSync calls.
    const filePath = join(home, 'ledger', bookFile(book))
    appendFileSync(filePath, `${JSON.stringify({ seq: 3, text: 'third' })}\n${JSON.stringify({ seq: 4, text: 'fourth' })}\n`)
    syncCalls.length = 0

    await reader.ledger.openAsync(book)
    assert.deepEqual(reader.ledger.records(book).map(r => r.seq), [1, 2, 3, 4])
    assert.equal(reader.ledger.lastSeq(book), 4)
    assert.equal(reader.ledger.record(book, 4)?.text, 'fourth')
    assert.deepEqual(syncCalls, [], `expected zero sync fs calls after tail openAsync, saw: ${syncCalls.join(', ')}`)

    // 3. After the short freshness TTL expires, synchronous open still observes external appends.
    await delay(40)
    appendFileSync(filePath, `${JSON.stringify({ seq: 5, text: 'fifth' })}\n`)
    assert.equal(reader.ledger.lastSeq(book), 5)
    assert.ok(syncCalls.some(c => c.startsWith('statSync:')), 'sync fallback after TTL expiry should stat disk')
  } finally {
    restore()
  }
})

test('HTTP ingestEvent and async group read paths avoid synchronous disk reads on cache miss (>32 books)', async (t) => {
  const home = makeTempHome(t, 'dsb-cache-miss-async-')
  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())

  const now = new Date()
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const eventBook = `events-${ym}`
  const targetRoomId = 'room-target'
  const targetRoomBook = `group-${targetRoomId}`

  // Seed event book, target room book, and 40 filler books (> MAX_BOOKS = 32) on disk.
  writeBookFile(home, eventBook, [
    { recordKind: 'event', seq: 1, id: 'ev_seed_1', dedupeKey: 'seed-key', time: Date.now() - 1000 },
  ])
  writeBookFile(home, targetRoomBook, [
    { seq: 1, who: 'Chief', botId: 'b1', text: 'alpha message', time: Date.now() - 2000 },
    { seq: 2, who: 'Worker', botId: 'b2', text: 'beta needle result', time: Date.now() - 1000 },
  ])
  for (let i = 0; i < 40; i += 1) {
    writeBookFile(home, `group-filler-${i}`, [{ seq: 1, who: 'Chief', botId: 'b1', text: `filler ${i}`, time: Date.now() }])
  }

  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
    state: {
      bots: {
        b1: { id: 'b1', name: 'Chief', sessionId: 'sess-b1', main: true },
        b2: { id: 'b2', name: 'Worker', sessionId: 'sess-b2' },
      },
      rooms: {
        [targetRoomId]: { id: targetRoomId, name: 'Target Room', members: ['b1', 'b2'], seq: 2, log: [], seen: {} },
      },
      exchanges: [],
      works: {},
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    sessionOfRoom: room => room?.sessionId ?? `room-sess-${room?.id}`,
    chatOf: id => rt.state.bots[id]?.sessionId,
    roomProgress: new Map(),
    teamTools: [],
    save: async () => {},
    load: async () => {},
  }
  installLedger(rt)
  installGroups(rt)

  // Warm 40 filler books so both eventBook and targetRoomBook are guaranteed cache misses.
  for (let i = 0; i < 40; i += 1) {
    await rt.ledger.openAsync(`group-filler-${i}`)
  }
  assert.equal(rt.ledger.cachedBooks(), 32)

  const routes = createApiRoutes(rt, {
    auth: { listTokens: () => [], reloadTokensAsync: async () => {} },
    emitGlobal: () => {},
  })
  cleanup(t, () => routes.dispose())

  const syncCalls = []
  const restore = patchFsSync(['statSync', 'openSync', 'fstatSync', 'readFileSync', 'readSync'], (method, target) => {
    if (typeof target === 'string' && target.includes(join(home, 'ledger')) && target.endsWith('.jsonl')) {
      syncCalls.push(`${method}:${target}`)
    }
  })
  try {
    // 1. HTTP ingestEvent on a cold (evicted) event book must use openAsync, zero sync reads.
    const principal = { keyId: 'k1', name: 'Webhook', scopes: ['event:ingest'], hasScope: () => true, allBots: true, allGroups: true }
    const ingested = await routes.service.ingestEvent(principal, {
      source: 'github',
      type: 'push',
      eventId: 'evt-new-1',
      title: 'Deploy succeeded',
    })
    assert.equal(ingested.status, 'accepted')
    assert.ok(ingested.ledgerEventId)
    assert.deepEqual(syncCalls, [], `HTTP ingestEvent fell back to sync disk I/O: ${syncCalls.join(', ')}`)

    // 2. Evict targetRoomBook again and exercise async group read paths with zero sync reads.
    for (let i = 0; i < 34; i += 1) await rt.ledger.openAsync(`group-filler-${i}`)
    syncCalls.length = 0

    const after = await rt.groupLinesAfter(targetRoomId, 0)
    assert.deepEqual(after.map(r => r.seq), [1, 2])
    assert.deepEqual(syncCalls, [], `groupLinesAfter fell back to sync disk I/O: ${syncCalls.join(', ')}`)

    for (let i = 0; i < 34; i += 1) await rt.ledger.openAsync(`group-filler-${i}`)
    syncCalls.length = 0

    const line = await rt.groupLine(targetRoomId, 2)
    assert.equal(line?.text, 'beta needle result')
    assert.deepEqual(syncCalls, [], `groupLine fell back to sync disk I/O: ${syncCalls.join(', ')}`)

    for (let i = 0; i < 34; i += 1) await rt.ledger.openAsync(`group-filler-${i}`)
    syncCalls.length = 0

    const hits = await rt.searchGroupLog(targetRoomId, 'needle')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].seq, 2)
    assert.deepEqual(syncCalls, [], `searchGroupLog fell back to sync disk I/O: ${syncCalls.join(', ')}`)
  } finally {
    restore()
  }
  await rt.ledger.flush()
})

test('deliverRoomReport, delivery markLedgerDelivered/deliver, and handoffs markPairExchangeDelivered warm via openAsync on cache miss', async (t) => {
  const home = makeTempHome(t, 'dsb-handlers-openasync-')
  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())

  const roomBook = 'group-r-report'
  const pairBook = 'pair-a-b'
  writeBookFile(home, roomBook, [
    { seq: 1, who: 'Worker', botId: 'b', text: 'report finding', time: Date.now() },
  ])
  writeBookFile(home, pairBook, [
    { id: 'ex-1', from: 'a', to: 'b', role: 'request', text: 'hi', time: Date.now() },
  ])

  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
    state: {
      bots: {
        a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
        b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
      },
      rooms: {
        'r-report': { id: 'r-report', name: 'Report Room', members: ['a', 'b'], seq: 1, log: [], seen: {} },
      },
      exchanges: [],
      works: {},
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    chatOf: id => rt.state.bots[id]?.sessionId,
    sessionOfRoom: room => `room-sess-${room?.id}`,
    isMain: id => id === 'a',
    save: async () => {},
    load: async () => {},
    teamTools: [],
  }
  installLedger(rt)
  installHandoffs(rt)
  installDelivery(rt)

  // Spy on openAsync calls while ensuring zero sync reads hit the ledger directory.
  const openedAsync = []
  const origOpenAsync = rt.ledger.openAsync
  rt.ledger.openAsync = async (book) => {
    openedAsync.push(book)
    return origOpenAsync(book)
  }

  const deliveredReports = []
  rt.deliver = async (args) => { deliveredReports.push(args); return { ok: true } }
  const reports = createRoomReports(rt, {
    hasActiveRoomCalls: () => false,
    exitMemberRoomCalls: () => {},
    activeInRoom: () => false,
    runningRound: () => undefined,
    isFinalizing: () => false,
    laterPostsOf: () => [],
    bookOf: id => `group-${id}`,
    ensureRoomLog: () => {},
    rowOf: rec => ({ name: rec.who, botId: rec.botId, text: rec.text }),
    saveSoon: () => {},
    nextRoomSeq: () => 1,
  })

  const syncCalls = []
  const restore = patchFsSync(['statSync', 'openSync', 'fstatSync', 'readFileSync', 'readSync'], (method, target) => {
    if (typeof target === 'string' && target.includes(join(home, 'ledger')) && target.endsWith('.jsonl')) {
      syncCalls.push(`${method}:${target}`)
    }
  })
  try {
    // 1. room-reports.js deliverRoomReport
    await reports.deliverRoomReport(rt.state.rooms['r-report'], {
      id: 'rep-1',
      botId: 'a',
      workId: 'w-rep-1',
      fromSeq: 1,
      at: Date.now() - 1000,
    })
    assert.ok(openedAsync.includes(roomBook), 'deliverRoomReport must await openAsync(roomBook)')
    assert.equal(deliveredReports.length, 1)
    assert.match(deliveredReports[0].text, /report finding/)

    // 2. handoffs.js markPairExchangeDelivered
    const markedId = await rt.markPairExchangeDelivered({
      id: 'ex-1',
      from: 'a',
      to: 'b',
      sessionId: 'sess-b',
      work: 'w-1',
    })
    assert.equal(markedId, 'ex-1')
    assert.ok(openedAsync.includes(pairBook), 'markPairExchangeDelivered must await openAsync(pairBook)')
    assert.deepEqual(syncCalls, [], `expected zero sync disk reads, saw: ${syncCalls.join(', ')}`)
  } finally {
    restore()
  }
  await rt.ledger.flush()
})

test('store startup load() and read-only adoption call rt.ledger.preload with active room, pair, and event books', async (t) => {
  const home = makeTempHome(t, 'dsb-store-preload-')
  const statePath = join(home, 'state.json')
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['a'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: {
      a: { id: 'a', sessionId: 'sess-a', name: 'Chief', role: 'Lead', capabilities: [], packs: [] },
      b: { id: 'b', sessionId: 'sess-b', name: 'Worker', role: 'Dev', private: true, capabilities: [], packs: [] },
    },
    rooms: {
      r1: { id: 'r1', name: 'Alpha', members: ['a', 'b'], mode: 'everyone', admin: 'a', notice: '', seq: 0, log: [], seen: {} },
    },
    agents: {},
    sections: [],
    exchanges: [],
    works: {},
  }))

  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())
  const preloadCalls = []
  const rt = {
    ctx,
    home,
    statePath,
    warn: () => {},
  }
  installStore(rt)
  installLedger(rt)
  const origPreload = rt.ledger.preload
  rt.ledger.preload = async (books) => {
    preloadCalls.push(books)
    return origPreload(books)
  }
  await rt.load()
  await delay(10)

  assert.ok(preloadCalls.length >= 1, 'store.load() must schedule ledger.preload via store subscription')
  const warmed = preloadCalls[0]
  const now = new Date()
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  assert.ok(warmed.includes(`events-${ym}`), `expected current-month events book in preload list: ${warmed}`)
  assert.ok(warmed.includes(`events-priv-b-${ym}`), `expected private bot events book in preload list: ${warmed}`)
  assert.ok(warmed.includes('group-r1'), `expected active room book in preload list: ${warmed}`)
  assert.ok(warmed.includes('pair-a-b'), `expected active bot pair book in preload list: ${warmed}`)
})

test('openAsync and preload have active callers across store, routes, groups, delivery, room-reports, and handoffs', () => {
  const root = join(import.meta.dirname, '..')
  const check = (relPath, pattern) => {
    const src = readFileSync(join(root, relPath), 'utf8')
    assert.match(src, pattern, `${relPath} must contain ${pattern}`)
  }
  check('src/host/ledger.js', /ledger\.preload\(/)
  check('src/host/api/routes.js', /rt\.ledger(?:\?)?\.openAsync\(/)
  check('src/host/groups.js', /rt\.ledger(?:\?)?\.openAsync\(/)
  check('src/host/groups.js', /rt\.ledger(?:\?)?\.hasBookAsync/)
  check('src/host/delivery.js', /rt\.ledger(?:\?)?\.openAsync\(/)
  check('src/host/room-reports.js', /rt\.ledger(?:\?)?\.openAsync\(/)
  check('src/host/handoffs.js', /rt\.ledger(?:\?)?\.openAsync\(/)
})

test('preload/openAsync on a legacy unversioned room imports room.log lines with 1-based seq', async (t) => {
  const home = makeTempHome(t, 'dsb-legacy-room-preload-')
  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())
  const room = {
    id: 'r1',
    name: 'Legacy',
    members: ['a', 'b'],
    mode: 'everyone',
    admin: 'a',
    notice: '',
    log: [
      { who: 'User', text: 'Original prompt' },
      { who: 'Writer', botId: 'b', text: 'Legacy reply body' },
    ],
  }
  const rt = {
    ctx,
    home,
    state: {
      bots: {
        a: { id: 'a', name: 'Chief', sessionId: 's-a' },
        b: { id: 'b', name: 'Writer', sessionId: 's-b' },
      },
      rooms: { r1: room },
    },
    readOnly: () => undefined,
    warn: () => {},
    botOf: id => rt.state.bots[id],
    roomOf: id => (id === 'r1' ? room : undefined),
    sessionOfRoom: r => r?.sessionId ?? `room-sess-${r?.id}`,
    chatOf: id => rt.state.bots[id]?.sessionId,
    roomProgress: new Map(),
    teamTools: [],
    pastOwners: new Map(),
    save: async () => {},
    load: async () => {},
    onStoreAdopt: () => {},
  }
  installLedger(rt)
  installGroups(rt)

  // Opening/preloading before ensureRoomLog(room) must still import the unversioned lines.
  await rt.ledger.preload(['group-r1'])
  const imported = rt.ledger.records('group-r1')
  assert.deepEqual(
    imported.map(r => [r.seq, r.who, r.text]),
    [
      [1, 'User', 'Original prompt'],
      [2, 'Writer', 'Legacy reply body'],
    ],
  )
  rt.ensureRoomLog(room)
  assert.equal(room.seq, 2)
  assert.equal(rt.ledger.records('group-r1').length, 2)
})

test('preload() does not pin empty non-existent books in cache or flip hasBook() to true', async (t) => {
  const home = makeTempHome(t, 'dsb-preload-no-empty-pin-')
  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())
  const rt = { ctx, home, readOnly: () => undefined, warn: () => {} }
  installLedger(rt)

  // Seed one real book on disk; leave unused pair books absent.
  rt.ledger.append('pair-a-b', { id: 'm1', from: 'a', to: 'b', text: 'hello' })
  await rt.ledger.flush()

  // Fresh host instance to simulate startup preload.
  const ctx2 = fakeContext()
  cleanup(t, () => ctx2.dispose?.())
  const rt2 = { ctx: ctx2, home, readOnly: () => undefined, warn: () => {} }
  installLedger(rt2)

  const loaded = await rt2.ledger.preload(['pair-a-b', 'pair-c-d', 'events-2099-01'])
  assert.equal(loaded, 1)
  assert.equal(rt2.ledger.cachedBooks(), 1)
  assert.equal(rt2.ledger.hasBook('pair-a-b'), true)
  assert.equal(rt2.ledger.hasBook('pair-c-d'), false)
  assert.equal(await rt2.ledger.hasBookAsync('pair-c-d'), false)
  assert.equal(rt2.ledger.hasBook('events-2099-01'), false)
})

test('activeLedgerBooks() caps at 32 books and preload() keeps hottest books at the MRU end of the LRU cache', async (t) => {
  const home = makeTempHome(t, 'dsb-preload-lru-priority-')
  const statePath = join(home, 'state.json')
  const now = new Date()
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const eventBook = `events-${ym}`

  // Create 50 bots (which would be 1,225 O(N^2) pairs if uncapped) and 40 rooms with distinct timestamps.
  const bots = {}
  for (let i = 0; i < 50; i += 1) {
    const id = `bot-${String(i).padStart(2, '0')}`
    bots[id] = { id, sessionId: `sess-${id}`, name: id, role: 'Dev', capabilities: [], packs: [] }
  }
  const rooms = {}
  const baseTime = Date.now() - 100_000
  for (let i = 0; i < 40; i += 1) {
    const id = `r-${String(i).padStart(2, '0')}`
    rooms[id] = {
      id,
      name: `Room ${i}`,
      members: ['bot-00', 'bot-01'],
      mode: 'everyone',
      admin: 'bot-00',
      notice: '',
      seq: 1,
      log: [],
      seen: {},
      updatedAt: baseTime + i * 1000, // r-39 is hottest, r-00 is coldest
    }
    writeBookFile(home, `group-${id}`, [{ seq: 1, who: 'bot-00', botId: 'bot-00', text: `msg ${i}`, time: baseTime + i * 1000 }])
  }
  writeBookFile(home, eventBook, [{ recordKind: 'event', seq: 1, id: 'ev-1', time: Date.now() }])
  writeBookFile(home, 'group-evictor', [{ seq: 1, who: 'bot-00', botId: 'bot-00', text: 'extra', time: Date.now() }])

  writeFileSync(statePath, JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['bot-00'],
    whaleStored: true,
    localRoutesMoved: true,
    bots,
    rooms,
    agents: {},
    sections: [],
    exchanges: [],
    works: {},
  }))

  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())
  const preloadCalls = []
  const preloadPromises = []
  const rt = {
    ctx,
    home,
    statePath,
    warn: () => {},
  }
  installStore(rt)
  installLedger(rt)
  const origPreload = rt.ledger.preload
  rt.ledger.preload = (bookNames) => {
    preloadCalls.push(bookNames)
    const p = origPreload(bookNames)
    preloadPromises.push(p)
    return p
  }
  await rt.load()
  await Promise.all(preloadPromises)

  assert.ok(preloadCalls.length >= 1, 'store.load() must schedule preload')
  const requested = preloadCalls[0]
  assert.equal(requested.length, 32, 'activeLedgerBooks() must cap to MAX_BOOKS (32) instead of enumerating all rooms and O(N^2) pairs')
  assert.equal(requested[0], eventBook, 'current-month events book must be highest priority')
  assert.equal(requested[1], 'group-r-39', 'most-recently-active room must come immediately after events book')
  assert.equal(requested[31], 'group-r-09', '32nd slot must be the 31st most-active room')

  // Verify LRU priority: opening one additional book must evict the coldest preloaded book (`group-r-09`),
  // NOT `events-${ym}` or the hottest room (`group-r-39`).
  assert.equal(rt.ledger.cachedBooks(), 32)
  assert.equal(rt.ledger.isCached(eventBook), true)
  assert.equal(rt.ledger.isCached('group-r-39'), true)
  assert.equal(rt.ledger.isCached('group-r-09'), true)

  await rt.ledger.openAsync('group-evictor')
  assert.equal(rt.ledger.cachedBooks(), 32)
  assert.equal(rt.ledger.isCached(eventBook), true, 'current-month events book must remain MRU and survive eviction')
  assert.equal(rt.ledger.isCached('group-r-39'), true, 'hottest room must remain MRU and survive eviction')
  assert.equal(rt.ledger.isCached('group-r-09'), false, 'coldest preloaded room must be evicted first')
})

test('room-progress RPC does not openAsync or pin empty books for unknown rooms or idle rooms', async (t) => {
  const home = makeTempHome(t, 'dsb-room-progress-guard-')
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['a'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: {
      a: { id: 'a', sessionId: 'sess-a', name: 'Chief', role: 'Lead', capabilities: [], packs: [] },
      b: { id: 'b', sessionId: 'sess-b', name: 'Worker', role: 'Dev', capabilities: [], packs: [] },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', notice: '', seq: 0, log: [], seen: {} },
    },
    agents: {},
    sections: [],
    exchanges: [],
    works: {},
  }))

  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  cleanup(t, async () => {
    await rt.ledger.flush()
    await ctx.dispose()
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }

  await rt.load()
  await delay(20)

  const openedAsync = []
  const origOpenAsync = rt.ledger.openAsync
  rt.ledger.openAsync = async (book) => {
    openedAsync.push(book)
    return origOpenAsync(book)
  }

  // 1. Unknown roomId must NOT call openAsync or pin an empty book in cache.
  assert.deepEqual(await call('room-progress', { roomId: 'nonexistent-room' }), { ok: true, value: [] })
  assert.deepEqual(openedAsync, [])
  assert.equal(rt.ledger.hasBook('group-nonexistent-room'), false)
  assert.equal(rt.ledger.isCached('group-nonexistent-room'), false)

  // 2. Known room with NO active roomProgress entry must NOT call openAsync or pin an empty book.
  assert.deepEqual(await call('room-progress', { roomId: 'r1' }), { ok: true, value: [] })
  assert.deepEqual(openedAsync, [])
  assert.equal(rt.ledger.hasBook('group-r1'), false)

  // 3. Known room WITH an active roomProgress entry MUST warm via openAsync.
  rt.roomProgress.set('call-1', { roomId: 'r1', from: 1, anchor: undefined, slots: [{ id: 'b', status: 'speaking' }] })
  const activeRes = await call('room-progress', { roomId: 'r1' })
  assert.equal(activeRes.ok, true)
  assert.equal(activeRes.value.length, 1)
  assert.deepEqual(openedAsync, ['group-r1'])
})

test('markPairExchangeDelivered appends synchronously when cached and uses openAsync on cache miss', async (t) => {
  const home = makeTempHome(t, 'dsb-mark-pair-sync-fastpath-')
  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())

  const pairBook = 'pair-a-b'
  writeBookFile(home, pairBook, [
    { id: 'ex-cold', from: 'a', to: 'b', role: 'request', text: 'cold', time: Date.now() },
    { id: 'ex-warm', from: 'a', to: 'b', role: 'request', text: 'warm', time: Date.now() },
  ])

  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
    state: {
      bots: {
        a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
        b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
      },
      rooms: {},
      exchanges: [],
      works: {},
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    chatOf: id => rt.state.bots[id]?.sessionId,
    isMain: id => id === 'a',
    save: async () => {},
    load: async () => {},
    teamTools: [],
  }
  installLedger(rt)
  installHandoffs(rt)

  const openedAsync = []
  const origOpenAsync = rt.ledger.openAsync
  rt.ledger.openAsync = async (book) => {
    openedAsync.push(book)
    return origOpenAsync(book)
  }

  // 1. Cold (cache miss): warms asynchronously via openAsync with zero sync reads.
  const syncCalls = []
  const restore = patchFsSync(['statSync', 'openSync', 'fstatSync', 'readFileSync', 'readSync'], (method, target) => {
    if (typeof target === 'string' && target.includes(join(home, 'ledger')) && target.endsWith('.jsonl')) {
      syncCalls.push(`${method}:${target}`)
    }
  })
  try {
    assert.equal(rt.ledger.isCached(pairBook), false)
    const coldResult = await rt.markPairExchangeDelivered({
      id: 'ex-cold',
      from: 'a',
      to: 'b',
      sessionId: 'sess-b',
      work: 'w-cold',
    })
    assert.equal(coldResult, 'ex-cold')
    assert.deepEqual(openedAsync, [pairBook])
    assert.deepEqual(syncCalls, [], `cold markPairExchangeDelivered should not do sync reads, saw: ${syncCalls.join(', ')}`)

    // 2. Warm (already cached): appends synchronously before returning to the event loop and skips openAsync.
    openedAsync.length = 0
    assert.equal(rt.ledger.isCached(pairBook), true)
    const warmPromise = rt.markPairExchangeDelivered({
      id: 'ex-warm',
      from: 'a',
      to: 'b',
      sessionId: 'sess-b',
      work: 'w-warm',
    })
    // Visible IMMEDIATELY (synchronously, before awaiting warmPromise)!
    const deliveredWarm = rt.ledger.records(pairBook).filter(r => r.event === 'delivered' && r.id === 'ex-warm')
    assert.equal(deliveredWarm.length, 1, 'cached markPairExchangeDelivered must append synchronously before yielding')
    assert.deepEqual(openedAsync, [], 'cached markPairExchangeDelivered must skip openAsync')
    assert.equal(await warmPromise, 'ex-warm')
    assert.deepEqual(syncCalls, [], `warm markPairExchangeDelivered should not do sync reads, saw: ${syncCalls.join(', ')}`)
  } finally {
    restore()
  }
  await rt.ledger.flush()
})

test('delivery markLedgerDelivered uses sync fast-path when cached, re-checks readOnly after openAsync, and catches errors', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-delivery-guard-'))
  const ctx = fakeContext()
  cleanup(t, () => {
    ctx.dispose?.()
    rmSync(home, { recursive: true, force: true })
  })
  mkdirSync(join(home, 'ledger'), { recursive: true })

  const state = {
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'sess-a', private: false },
      b: { id: 'b', name: 'Beta', sessionId: 'sess-b', private: false },
    },
    exchanges: [],
    rooms: {},
    works: {},
  }
  let readOnlyReason
  const warnings = []
  let openGate
  let rejectOpen = false
  let openAsyncCalls = 0
  const appended = []
  const cachedBooks = new Set()

  let flushGate
  ctx.sessions = { flush: () => new Promise(resolve => { flushGate = resolve }) }
  const agent = {
    session: { id: 'sess-b' },
    followup: () => {},
    steer: () => {},
    appendNote: () => {},
  }
  const rt = {
    ctx,
    home,
    state,
    readOnly: () => readOnlyReason,
    botOf: (id) => state.bots[id],
    roomOf: (id) => state.rooms[id],
    chatOf: (id) => state.bots[id]?.sessionId,
    resolveAgent: async () => agent,
    ensureBot: async () => agent,
    withSessionLease: async (_id, fn) => fn(),
    dispatchFlushTimeoutMs: 20,
    warn: (...args) => warnings.push(args),
    ledger: {
      importer: () => {},
      isCached: (book) => cachedBooks.has(book),
      openAsync: async () => {
        openAsyncCalls += 1
        if (rejectOpen) throw new Error('boom-open')
        if (openGate) await openGate
      },
      records: () => [],
      append: (book, rec) => { appended.push({ book, rec }) },
      written: async () => {},
      flush: async () => {},
    },
    teamTools: [],
  }
  installDelivery(rt)

  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  cleanup(t, () => process.off('unhandledRejection', onUnhandled))

  // Case 1: uncached openAsync loses write lock before resolving -> must skip delivered append.
  await rt.deliver({ fromId: 'a', toId: 'b', text: 'hello 1', role: 'request' }).catch(() => {})
  assert.equal(typeof flushGate, 'function')
  let releaseOpen
  openGate = new Promise(resolve => { releaseOpen = resolve })
  appended.length = 0
  openAsyncCalls = 0
  flushGate(true)
  await delay(10)
  assert.equal(openAsyncCalls, 1)
  readOnlyReason = 'lost-lock'
  releaseOpen()
  await delay(15)
  assert.deepEqual(appended, [], 'must not append delivered mark after readOnly flips during openAsync')

  // Case 2: openAsync rejects during late flush settlement -> caught cleanly, no unhandledRejection.
  readOnlyReason = undefined
  openGate = undefined
  flushGate = undefined
  await rt.deliver({ fromId: 'a', toId: 'b', text: 'hello 2', role: 'request' }).catch(() => {})
  rejectOpen = true
  appended.length = 0
  warnings.length = 0
  flushGate(true)
  await delay(25)
  assert.deepEqual(appended, [])
  assert.equal(unhandled.length, 0, 'rejected openAsync must not emit unhandledRejection')
  assert.ok(warnings.some(args => String(args[0]).includes('failed to mark ledger delivered')))

  // Case 3: cached book takes sync fast-path without calling openAsync.
  rejectOpen = false
  cachedBooks.add('pair-a-b')
  flushGate = undefined
  await rt.deliver({ fromId: 'a', toId: 'b', text: 'hello 3', role: 'request' }).catch(() => {})
  openAsyncCalls = 0
  appended.length = 0
  flushGate(true)
  await delay(15)
  assert.equal(openAsyncCalls, 0, 'cached book must skip openAsync')
  assert.equal(appended.filter(e => e.rec.event === 'delivered').length, 1)
  assert.equal(unhandled.length, 0)
})

test('ledger invalidateReadOnlyFreshness forces immediate re-stat after external write', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ledger-ro-inv-'))
  const ctx = fakeContext()
  cleanup(t, () => {
    ctx.dispose?.()
    rmSync(home, { recursive: true, force: true })
  })
  const book = 'group-ro-inv'
  const file = writeBookFile(home, book, [{ seq: 1, text: 'first' }])

  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {}, exchanges: [] },
    readOnly: () => 'other-holder',
    warn: () => {},
  }
  installLedger(rt)

  const initial = await rt.ledger.openAsync(book)
  assert.equal(initial.records.length, 1)
  assert.equal(rt.ledger.isCached(book), true)

  // External writer appends a second line within the 25ms fresh window.
  appendFileSync(file, `${JSON.stringify({ seq: 2, text: 'second' })}\n`)
  // Still fresh before invalidation.
  assert.equal(rt.ledger.records(book).length, 1)
  // After invalidation (called by store.adopt()), re-stats immediately and sees seq 2.
  rt.ledger.invalidateReadOnlyFreshness()
  assert.equal(rt.ledger.isCached(book), false)
  assert.equal(rt.ledger.records(book).length, 2)
})

test('ledger mutators (append, prepend, mergeRecords, drop) short-circuit after dispose without disk writes', async (t) => {
  const { existsSync } = await import('node:fs')
  const home = makeTempHome(t, 'dsb-ledger-dispose-guard-')
  const ctx = fakeContext()
  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
  }
  installLedger(rt)

  const seedBook = 'pair-seed'
  rt.ledger.append(seedBook, { seq: 1, text: 'before-dispose' })
  await rt.ledger.flush(seedBook)
  const seedFile = join(home, 'ledger', bookFile(seedBook))
  assert.equal(existsSync(seedFile), true)

  await ctx.dispose()
  assert.equal(rt.ledger.isDisposed?.(), true)

  const zombieBook = 'pair-zombie'
  const zombieRec = { seq: 1, id: 'z1', text: 'after-dispose' }
  assert.throws(
    () => rt.ledger.append(zombieBook, zombieRec),
    err => err?.code === 'ledger/disposed',
    'post-dispose append must throw ledger/disposed instead of silently succeeding',
  )
  assert.equal(rt.ledger.isPersisted(zombieBook, zombieRec), false)
  assert.equal(rt.ledger.prepend(zombieBook, [{ seq: 0, text: 'prepend-after-dispose' }]), 0)
  assert.equal(await rt.ledger.mergeRecords(zombieBook, [{ id: 'm1', text: 'merge-after-dispose' }]), false)
  rt.ledger.drop(seedBook)

  await rt.ledger.flush()
  await delay(20)
  assert.equal(existsSync(join(home, 'ledger', bookFile(zombieBook))), false, 'post-dispose mutators must never create book files')
  assert.equal(existsSync(seedFile), true, 'post-dispose drop must never unlink existing book files')
})

test('post-openAsync write guards prevent dropped pair/group books from resurrecting on deleteBot, deleteRoom, readOnly, or dispose', async (t) => {
  const { existsSync } = await import('node:fs')
  const home = makeTempHome(t, 'dsb-post-openasync-guards-')

  // 1. handoffs.markPairExchangeDelivered: bot deleted + pair book dropped during openAsync -> must NOT resurrect file.
  {
    const ctx = fakeContext()
    cleanup(t, () => ctx.dispose?.())
    const state = {
      bots: {
        a: { id: 'a', name: 'Alpha', sessionId: 'sess-a' },
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: {},
      exchanges: [],
    }
    const rt = {
      ctx,
      home: join(home, 'handoff-pair'),
      state,
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => undefined,
      warn: () => {},
      load: async () => {},
      save: async () => {},
    }
    installLedger(rt)
    installHandoffs(rt)
    const book = 'pair-a-b'
    const file = writeBookFile(rt.home, book, [{ id: 'ex-1', from: 'a', to: 'b', role: 'request', text: 'hi' }])
    const origOpenAsync = rt.ledger.openAsync
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    rt.ledger.openAsync = async (b) => {
      entered.resolve()
      await gate.promise
      return origOpenAsync(b)
    }

    const markPromise = rt.markPairExchangeDelivered({ id: 'ex-1', from: 'a', to: 'b', sessionId: 'sess-b' })
    await entered.promise
    // Delete bot b and drop pair-a-b while openAsync is in flight.
    delete state.bots.b
    rt.ledger.drop(book)
    await rt.ledger.flush(book)
    assert.equal(existsSync(file), false)

    gate.resolve()
    await markPromise
    await rt.ledger.flush(book)
    assert.equal(existsSync(file), false, 'markPairExchangeDelivered must not resurrect dropped pair book after deleteBot')
  }

  // 2. delivery.deliver + delivery.markReplyDelivered: bot deleted / readOnly during openAsync -> must NOT append/resurrect.
  {
    const ctx = fakeContext()
    cleanup(t, () => ctx.dispose?.())
    const state = {
      bots: {
        a: { id: 'a', name: 'Alpha', sessionId: 'sess-a' },
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: {},
      exchanges: [],
    }
    let readOnlyReason
    const injected = []
    const agent = {
      session: { id: 'sess-b' },
      followup: (...args) => injected.push(['followup', ...args]),
      steer: (...args) => injected.push(['steer', ...args]),
      appendNote: (...args) => injected.push(['appendNote', ...args]),
    }
    const rt = {
      ctx,
      home: join(home, 'delivery-pair'),
      state,
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => readOnlyReason,
      resolveAgent: async () => agent,
      ensureBot: async () => agent,
      withSessionLease: async (_id, fn) => fn(),
      warn: () => {},
      teamTools: [],
    }
    installLedger(rt)
    installDelivery(rt)
    const book = 'pair-a-b'
    const file = writeBookFile(rt.home, book, [{ id: 'rep-1', from: 'a', to: 'b', role: 'reply', replyTo: 'w-1', text: 'done' }])
    const origOpenAsync = rt.ledger.openAsync

    // 2a. deliver(): bot a deleted + pair book dropped during openAsync -> must NOT resurrect pair-a-b.jsonl or inject into agent.
    const gateDeliver = Promise.withResolvers()
    const enteredDeliver = Promise.withResolvers()
    rt.ledger.openAsync = async (b) => {
      enteredDeliver.resolve()
      await gateDeliver.promise
      return origOpenAsync(b)
    }
    const deliverPromise = rt.deliver({ fromId: 'a', toId: 'b', text: 'hello', role: 'request' })
    await enteredDeliver.promise
    delete state.bots.a
    rt.dropBotLedgers('a')
    await rt.ledger.flush(book)
    assert.equal(existsSync(file), false)
    gateDeliver.resolve()
    await assert.rejects(
      deliverPromise,
      err => err?.code === 'bot/sender-deleted' && err?.delivered === false,
      'deliver() must reject with bot/sender-deleted and delivered=false when sender bot is deleted during openAsync',
    )
    await rt.ledger.flush(book)
    assert.deepEqual(injected, [], 'deliver() must NOT inject into agent when sender bot is deleted during openAsync')
    assert.equal(existsSync(file), false, 'deliver() must not resurrect dropped pair book after sender bot deletion')

    // 2b. markReplyDelivered(): readOnly flips during openAsync -> must return false and NOT append.
    state.bots.a = { id: 'a', name: 'Alpha', sessionId: 'sess-a' }
    writeBookFile(rt.home, book, [{ id: 'rep-2', from: 'a', to: 'b', role: 'reply', replyTo: 'w-2', text: 'done 2' }])
    const gateReply = Promise.withResolvers()
    const enteredReply = Promise.withResolvers()
    rt.ledger.openAsync = async (b) => {
      enteredReply.resolve()
      await gateReply.promise
      return origOpenAsync(b)
    }
    const replyPromise = rt.markReplyDelivered('a', 'b', 'w-2', { sessionId: 'sess-b' })
    await enteredReply.promise
    readOnlyReason = 'lost-lease'
    gateReply.resolve()
    const marked = await replyPromise
    assert.equal(marked, false, 'markReplyDelivered must return false when readOnly flips during openAsync')
    readOnlyReason = undefined
  }

  // 3. groups.supersedeRoomLedgerLine: room deleted + group book dropped during second openAsync -> must NOT resurrect group-r1.jsonl.
  {
    const ctx = fakeContext()
    cleanup(t, () => ctx.dispose?.())
    const room = { id: 'r1', name: 'Ops', members: ['a'], mode: 'everyone', admin: 'a', notice: '', seq: 1, log: [], seen: {}, sessionId: 'room-sess-1' }
    const state = {
      bots: { a: { id: 'a', name: 'Alpha', sessionId: 'sess-a' } },
      rooms: { r1: room },
      exchanges: [],
    }
    const deletingRooms = new Set()
    const rt = {
      ctx,
      home: join(home, 'groups-supersede'),
      state,
      deletingRooms,
      roomProgress: new Map(),
      groupOwners: new Map([['room-sess-1', 'r1']]),
      pastOwners: new Map(),
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id] ?? (id === 'room-sess-1' ? state.rooms.r1 : undefined),
      sessionOfRoom: r => r.sessionId,
      readOnly: () => undefined,
      readSessionEvidence: async () => ({
        status: 'ok',
        persisted: true,
        events: [{
          type: 'user/message',
          data: {
            id: 'msg-1',
            source: { kind: 'user', rpcId: 'rpc-1' },
            content: [{ type: 'text', text: 'hello room' }],
          },
        }],
      }),
      warn: () => {},
      save: async () => {},
      touch: () => {},
      teamTools: [],
    }
    installLedger(rt)
    installGroups(rt)
    const book = 'group-r1'
    const file = writeBookFile(rt.home, book, [
      { seq: 1, who: 'You', text: 'hello room', rpcId: 'rpc-1', messageId: 'msg-1', originTime: Date.now(), time: Date.now() },
    ])
    // Warm cache once so `findRawActiveLedgerUserRecords` sees seq 1, then intercept the 2nd openAsync inside supersedeRoomLedgerLine.
    await rt.ledger.openAsync(book)
    const origOpenAsync = rt.ledger.openAsync
    let openCount = 0
    const gateSecondOpen = Promise.withResolvers()
    const enteredSecondOpen = Promise.withResolvers()
    rt.ledger.openAsync = async (b) => {
      if (b === book) {
        openCount += 1
        if (openCount === 2) {
          enteredSecondOpen.resolve()
          await gateSecondOpen.promise
        }
      }
      return origOpenAsync(b)
    }

    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener({ id: 'room-sess-1' }, {
        type: 'user/message',
        data: {
          id: 'msg-1',
          source: { kind: 'user', rpcId: 'rpc-1' },
          content: [{ type: 'text', text: 'hello room' }],
        },
      })
    }

    await enteredSecondOpen.promise
    // Simulate concurrent deleteRoom while the second openAsync in supersedeRoomLedgerLine is awaiting.
    deletingRooms.add('r1')
    delete state.rooms.r1
    rt.ledger.drop(book)
    await rt.ledger.flush(book)
    assert.equal(existsSync(file), false)

    gateSecondOpen.resolve()
    await delay(30)
    await rt.ledger.flush(book)
    assert.equal(existsSync(file), false, 'supersedeRoomLedgerLine must not resurrect dropped group book after deleteRoom')
  }
})

test('deliverRoomReport bails out on dispose/readOnly/closed coordDb across openAsync without falling through to rt.deliver, and marks mid-openAsync group deletion as stopped', async (t) => {
  const home = makeTempHome(t, 'dsb-room-report-r1-')

  // 1. Dispose / readOnly / closed coordDb across openAsync must NOT settle SQLite or fall through to rt.deliver().
  for (const mode of ['dispose', 'readOnly', 'closedDb']) {
    const subHome = join(home, `guard-${mode}`)
    const db = openCoordinationDb({ home: subHome })
    cleanup(t, () => { try { db.close() } catch {} })
    const room = { id: 'r1', name: 'Ops', members: ['a', 'b'], seq: 1, log: [], seen: {} }
    writeBookFile(subHome, 'group-r1', [{ seq: 1, who: 'Beta', botId: 'b', text: 'done', time: Date.now() }])

    let disposed = false
    let readOnlyReason
    const deliverCalls = []
    const kickCalls = []
    const state = {
      bots: {
        a: { id: 'a', name: 'Alpha', sessionId: 'sess-a', main: true },
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: { r1: room },
      exchanges: [],
      works: {},
    }
    const rt = {
      home: subHome,
      coordDb: db,
      state,
      roomInbox: new Map(),
      live: new Map(),
      deletingRooms: new Set(),
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => readOnlyReason,
      warn: () => {},
      deliver: async (args) => { deliverCalls.push(args); return { ok: true } },
      kickScheduler: async (args) => { kickCalls.push(args) },
    }
    installLedger(rt)

    const origOpenAsync = rt.ledger.openAsync
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    rt.ledger.openAsync = async (book) => {
      entered.resolve()
      await gate.promise
      return origOpenAsync(book)
    }

    const reports = createRoomReports(rt, {
      hasActiveRoomCalls: () => false,
      exitMemberRoomCalls: () => {},
      activeInRoom: () => false,
      runningRound: () => undefined,
      isFinalizing: () => false,
      isDisposed: () => disposed,
      laterPostsOf: () => [],
      bookOf: id => `group-${id}`,
      ensureRoomLog: () => {},
      rowOf: rec => ({ name: rec.who, botId: rec.botId, text: rec.text }),
      saveSoon: () => {},
      nextRoomSeq: () => 1,
    })

    const opened = reports.openRoomReportCall(room, { id: `rep-${mode}`, botId: 'a', name: 'Alpha', fromSeq: 1 })
    assert.ok(opened)

    const deliverPromise = reports.deliverRoomReport(room, opened)
    await entered.promise
    if (mode === 'dispose') disposed = true
    else if (mode === 'readOnly') readOnlyReason = 'lost-lease'
    else if (mode === 'closedDb') db.close()

    gate.resolve()
    await deliverPromise

    assert.deepEqual(deliverCalls, [], `mode=${mode}: must never fall through to legacy rt.deliver()`)
    assert.deepEqual(kickCalls, [], `mode=${mode}: must not kickScheduler after ${mode}`)
    if (mode !== 'closedDb') {
      assert.equal(db.getWork(opened.workId)?.status, 'waiting', `mode=${mode}: must not settle SQLite work after ${mode}`)
    }
  }

  // 2. Group deletion detected after await openAsync must set deleted = true and settle as stopped (not done)
  //    on BOTH the SQLite kickScheduler path and the non-kickScheduler coordDb fallback path.
  for (const withScheduler of [true, false]) {
    const subHome = join(home, `deleted-mid-open-${withScheduler ? 'sched' : 'fallback'}`)
    const db = openCoordinationDb({ home: subHome })
    cleanup(t, () => { try { db.close() } catch {} })
    const room = { id: 'r-del', name: 'Ephemeral', members: ['a', 'b'], seq: 1, log: [], seen: {} }
    writeBookFile(subHome, 'group-r-del', [{ seq: 1, who: 'Beta', botId: 'b', text: 'partial', time: Date.now() }])

    const deletingRooms = new Set()
    const deliverCalls = []
    const state = {
      bots: {
        a: { id: 'a', name: 'Alpha', sessionId: 'sess-a', main: true },
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: { 'r-del': room },
      exchanges: [],
      works: {},
    }
    const rt = {
      home: subHome,
      coordDb: db,
      state,
      roomInbox: new Map(),
      live: new Map(),
      deletingRooms,
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => undefined,
      warn: () => {},
      deliver: async (args) => { deliverCalls.push(args); return { ok: true } },
      ...(withScheduler ? { kickScheduler: async () => {} } : {}),
    }
    installLedger(rt)

    const origOpenAsync = rt.ledger.openAsync
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    rt.ledger.openAsync = async (book) => {
      entered.resolve()
      await gate.promise
      return origOpenAsync(book)
    }

    const reports = createRoomReports(rt, {
      hasActiveRoomCalls: () => false,
      exitMemberRoomCalls: () => {},
      activeInRoom: () => false,
      runningRound: () => undefined,
      isFinalizing: () => false,
      isDisposed: () => false,
      laterPostsOf: () => [],
      bookOf: id => `group-${id}`,
      ensureRoomLog: () => {},
      rowOf: rec => ({ name: rec.who, botId: rec.botId, text: rec.text }),
      saveSoon: () => {},
      nextRoomSeq: () => 1,
    })

    const opened = reports.openRoomReportCall(room, { id: `rep-del-${withScheduler}`, botId: 'a', name: 'Alpha', fromSeq: 1 })
    const p = reports.deliverRoomReport(room, opened)
    await entered.promise
    // Group deletion begins while openAsync is in flight.
    deletingRooms.add('r-del')
    gate.resolve()
    await p

    const settled = db.getWork(opened.workId)
    assert.equal(settled?.status, 'stopped', `withScheduler=${withScheduler}: group deleted mid-openAsync must settle as stopped, not done`)
    assert.match(String(settled?.resultSummary ?? ''), /was deleted before it finished/)
    if (!withScheduler) {
      assert.equal(deliverCalls.length, 1)
    }
  }

  // 3. settleRoomReports stops mid-loop when disposed flips during the first deliverRoomReport's openAsync.
  {
    const subHome = join(home, 'settle-mid-loop-dispose')
    const db = openCoordinationDb({ home: subHome })
    cleanup(t, () => { try { db.close() } catch {} })
    const room = { id: 'r-loop', name: 'LoopRoom', members: ['a', 'b'], seq: 1, log: [], seen: {} }
    writeBookFile(subHome, 'group-r-loop', [{ seq: 1, who: 'Beta', botId: 'b', text: 'done', time: Date.now() }])

    let disposed = false
    let openCalls = 0
    const deliverCalls = []
    const kickCalls = []
    const state = {
      bots: {
        a: { id: 'a', name: 'Alpha', sessionId: 'sess-a', main: true },
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: { 'r-loop': room },
      exchanges: [],
      works: {},
    }
    const rt = {
      home: subHome,
      coordDb: db,
      state,
      roomInbox: new Map(),
      live: new Map(),
      deletingRooms: new Set(),
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => undefined,
      warn: () => {},
      deliver: async (args) => { deliverCalls.push(args); return { ok: true } },
      kickScheduler: async (args) => { kickCalls.push(args) },
    }
    installLedger(rt)

    const origOpenAsync = rt.ledger.openAsync
    rt.ledger.openAsync = async (book) => {
      openCalls += 1
      disposed = true
      return origOpenAsync(book)
    }

    const reports = createRoomReports(rt, {
      hasActiveRoomCalls: () => false,
      exitMemberRoomCalls: () => {},
      activeInRoom: () => false,
      runningRound: () => undefined,
      isFinalizing: () => false,
      isDisposed: () => disposed,
      laterPostsOf: () => [],
      bookOf: id => `group-${id}`,
      ensureRoomLog: () => {},
      rowOf: rec => ({ name: rec.who, botId: rec.botId, text: rec.text }),
      saveSoon: () => {},
      nextRoomSeq: () => 1,
    })

    const r1 = reports.openRoomReportCall(room, { id: 'rep-loop-1', botId: 'a', name: 'Alpha', fromSeq: 1 })
    const r2 = reports.openRoomReportCall(room, { id: 'rep-loop-2', botId: 'a', name: 'Alpha', fromSeq: 1 })
    await reports.settleRoomReports(room.id)

    assert.equal(openCalls, 1, 'settleRoomReports must stop iterating ready reports once disposed flips')
    assert.deepEqual(deliverCalls, [])
    assert.deepEqual(kickCalls, [])
    assert.equal(db.getWork(r1.workId)?.status, 'waiting')
    assert.equal(db.getWork(r2.workId)?.status, 'waiting')
  }
})

test('ingestEvent refuses appending to shared team ledger if target Bot switches to private: true during openAsync', async (t) => {
  const home = makeTempHome(t, 'dsb-ingest-privacy-race-')
  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())

  const now = new Date()
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const sharedBook = `events-${ym}`

  for (const allowPrivateAfterFlip of [false, true]) {
    const subHome = join(home, allowPrivateAfterFlip ? 'auth-private' : 'unauth-private')
    const state = {
      bots: {
        b1: { id: 'b1', name: 'TargetBot', sessionId: 'sess-b1', private: false },
      },
      rooms: {},
      exchanges: [],
      works: {},
    }
    const rt = {
      ctx,
      home: subHome,
      readOnly: () => undefined,
      warn: () => {},
      state,
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      save: async () => {},
      load: async () => {},
    }
    installLedger(rt)

    const origOpenAsync = rt.ledger.openAsync
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    rt.ledger.openAsync = async (book) => {
      if (book === sharedBook) {
        entered.resolve()
        await gate.promise
      }
      return origOpenAsync(book)
    }

    const routes = createApiRoutes(rt, {
      auth: { listTokens: () => [], reloadTokensAsync: async () => {} },
      emitGlobal: () => {},
    })
    cleanup(t, () => routes.dispose())

    const principal = {
      keyId: 'k1',
      name: 'Webhook',
      scopes: ['event:ingest'],
      hasScope: () => true,
      canAccessBot: (id) => {
        const bot = state.bots[id]
        if (!bot) return false
        return bot.private === true ? allowPrivateAfterFlip : true
      },
      assertBotAccess: (id) => {
        const bot = state.bots[id]
        if (!bot) return { ok: false, status: 404, code: 'bot/not-found', message: 'Bot not found' }
        if (bot.private === true && !allowPrivateAfterFlip) {
          return { ok: false, status: 404, code: 'bot/not-found', message: 'Bot not found' }
        }
        return { ok: true, bot }
      },
    }

    const ingestPromise = routes.service.ingestEvent(principal, {
      source: 'github',
      type: 'issue.opened',
      eventId: `evt-priv-${allowPrivateAfterFlip}`,
      title: 'Sensitive issue',
      botId: 'b1',
    })
    await entered.promise
    // Bot flips to private while openAsync(sharedBook) is awaiting.
    state.bots.b1.private = true
    gate.resolve()

    await assert.rejects(
      ingestPromise,
      (err) => {
        if (allowPrivateAfterFlip) {
          return err?.status === 409 && err?.code === 'bot/privacy-changed'
        }
        return err?.status === 404 && err?.code === 'bot/not-found'
      },
      `allowPrivateAfterFlip=${allowPrivateAfterFlip}: must refuse writing newly-private bot event into shared ledger`,
    )
    await rt.ledger.flush()
    assert.deepEqual(
      rt.ledger.records(sharedBook),
      [],
      `allowPrivateAfterFlip=${allowPrivateAfterFlip}: shared team ledger must have zero records for newly-private bot`,
    )
  }
})

test('deliver() aborts without injecting when recipient or sender Bot is deleted after openAsync (during ledger.written, resolveAgent, or ensureCapabilities)', async (t) => {
  const home = makeTempHome(t, 'dsb-delivery-late-delete-')

  for (const stage of ['written', 'resolveAgent', 'ensureCapabilities-steer', 'ensureCapabilities-note']) {
    const ctx = fakeContext()
    cleanup(t, () => ctx.dispose?.())
    const state = {
      bots: {
        a: { id: 'a', name: 'Alpha', sessionId: 'sess-a' },
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: {},
      exchanges: [],
    }
    const injected = []
    const pendingDeliveries = []
    const agent = {
      session: { id: 'sess-b' },
      followup: (...args) => injected.push(['followup', ...args]),
      steer: (...args) => injected.push(['steer', ...args]),
      appendNote: (...args) => injected.push(['appendNote', ...args]),
    }
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()

    const rt = {
      ctx,
      home: join(home, stage),
      state,
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => undefined,
      resolveAgent: async () => {
        if (stage === 'resolveAgent') {
          entered.resolve()
          await gate.promise
        }
        return agent
      },
      ensureCapabilities: async () => {
        if (stage.startsWith('ensureCapabilities')) {
          entered.resolve()
          await gate.promise
        }
      },
      notePendingDelivery: (...args) => pendingDeliveries.push(args),
      withSessionLease: async (_id, fn) => fn(),
      warn: () => {},
      teamTools: [],
    }
    installLedger(rt)
    installDelivery(rt)

    if (stage === 'written') {
      const origWritten = rt.ledger.written
      rt.ledger.written = async (book) => {
        entered.resolve()
        await gate.promise
        return origWritten(book)
      }
    }

    const deliverPromise = rt.deliver({
      fromId: 'a',
      toId: 'b',
      text: `hello-${stage}`,
      role: 'request',
      steer: stage === 'ensureCapabilities-steer',
      wake: stage !== 'ensureCapabilities-note',
    })
    await entered.promise
    // Delete recipient Bot AFTER openAsync has already completed.
    delete state.bots.b
    gate.resolve()

    await assert.rejects(
      deliverPromise,
      err => /Unknown Bot b/.test(String(err?.message)) && err?.delivered === false,
      `stage=${stage}: deliver() must reject with Unknown Bot and delivered=false when recipient is deleted mid-dispatch`,
    )
    assert.deepEqual(injected, [], `stage=${stage}: must never inject into deleted recipient agent`)
    assert.deepEqual(pendingDeliveries, [], `stage=${stage}: must never register pending delivery for deleted recipient`)
  }

  // Sender Bot deleted inside session lease during ensureCapabilities must abort cleanly with zero injection.
  {
    const ctx = fakeContext()
    cleanup(t, () => ctx.dispose?.())
    const state = {
      bots: {
        a: { id: 'a', name: 'Alpha', sessionId: 'sess-a' },
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: {},
      exchanges: [],
    }
    const injected = []
    const pendingDeliveries = []
    const agent = {
      session: { id: 'sess-b' },
      followup: (...args) => injected.push(['followup', ...args]),
      steer: (...args) => injected.push(['steer', ...args]),
      appendNote: (...args) => injected.push(['appendNote', ...args]),
    }
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const rt = {
      ctx,
      home: join(home, 'sender-delete-in-lease'),
      state,
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => undefined,
      resolveAgent: async () => agent,
      ensureCapabilities: async () => {
        entered.resolve()
        await gate.promise
      },
      notePendingDelivery: (...args) => pendingDeliveries.push(args),
      withSessionLease: async (_id, fn) => fn(),
      warn: () => {},
      teamTools: [],
    }
    installLedger(rt)
    installDelivery(rt)

    const p = rt.deliver({ fromId: 'a', toId: 'b', text: 'hello-sender-del', role: 'request' })
    await entered.promise
    delete state.bots.a
    gate.resolve()
    await assert.rejects(
      p,
      err => err?.code === 'bot/sender-deleted' && err?.delivered === false,
      'deliver() must reject with bot/sender-deleted and delivered=false when sender Bot is deleted during ensureCapabilities',
    )
    assert.deepEqual(injected, [], 'deliver() must never inject when sender Bot is deleted inside session lease')
    assert.deepEqual(pendingDeliveries, [], 'deliver() must never register pending delivery when sender Bot is deleted')
  }

  // System/report deliveries where fromId/bookPeer is undefined must still succeed normally.
  {
    const ctx = fakeContext()
    cleanup(t, () => ctx.dispose?.())
    const state = {
      bots: {
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: {},
      exchanges: [],
    }
    const injected = []
    const agent = {
      session: { id: 'sess-b' },
      followup: (...args) => injected.push(['followup', ...args]),
      steer: (...args) => injected.push(['steer', ...args]),
      appendNote: (...args) => injected.push(['appendNote', ...args]),
    }
    const rt = {
      ctx,
      home: join(home, 'system-delivery'),
      state,
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => undefined,
      resolveAgent: async () => agent,
      withSessionLease: async (_id, fn) => fn(),
      warn: () => {},
      teamTools: [],
    }
    installLedger(rt)
    installDelivery(rt)
    const id = await rt.deliver({ toId: 'b', fromName: 'System', text: 'system notice', role: 'report' })
    assert.equal(typeof id, 'string')
    assert.equal(injected.length, 1)
    assert.equal(injected[0][0], 'followup')
  }
})

test('deliverRoomReport bails out without settling as deleted/stopped when state adoption replaces room object or write lease changes during openAsync', async (t) => {
  const home = makeTempHome(t, 'dsb-room-report-adopt-')

  for (const mode of ['room-replaced-and-reclaimed-db', 'room-replaced-same-db', 'lease-epoch-changed']) {
    const subHome = join(home, mode)
    const db1 = openCoordinationDb({ home: subHome })
    cleanup(t, () => { try { db1.close() } catch {} })
    let db2 = null
    cleanup(t, () => { try { db2?.close() } catch {} })

    const room = { id: 'r-adopt', name: 'Ops', members: ['a', 'b'], seq: 1, log: [], seen: {} }
    writeBookFile(subHome, 'group-r-adopt', [{ seq: 1, who: 'Beta', botId: 'b', text: 'real report body', time: Date.now() }])

    let leaseEpoch = 1
    let currentDb = db1
    const deliverCalls = []
    const kickCalls = []
    const state = {
      bots: {
        a: { id: 'a', name: 'Alpha', sessionId: 'sess-a', main: true },
        b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
      },
      rooms: { 'r-adopt': room },
      exchanges: [],
      works: {},
    }
    const rt = {
      home: subHome,
      get coordDb() { return currentDb },
      existingCoordDb: () => (currentDb && !currentDb.isClosed?.() ? currentDb : null),
      teamWriteLease: () => Object.freeze({ epoch: leaseEpoch, serial: leaseEpoch, access: 'locked' }),
      assertTeamWriteLease: (lease) => {
        if (!lease || lease.epoch !== leaseEpoch) {
          throw Object.assign(new Error('stale write lease'), { code: 'ELOCKLOST' })
        }
      },
      state,
      roomInbox: new Map(),
      live: new Map(),
      deletingRooms: new Set(),
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      chatOf: id => state.bots[id]?.sessionId,
      readOnly: () => undefined,
      warn: () => {},
      deliver: async (args) => { deliverCalls.push(args); return { ok: true } },
      kickScheduler: async (args) => { kickCalls.push(args) },
    }
    installLedger(rt)

    const origOpenAsync = rt.ledger.openAsync
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    rt.ledger.openAsync = async (book) => {
      entered.resolve()
      await gate.promise
      return origOpenAsync(book)
    }

    const reports = createRoomReports(rt, {
      hasActiveRoomCalls: () => false,
      exitMemberRoomCalls: () => {},
      activeInRoom: () => false,
      runningRound: () => undefined,
      isFinalizing: () => false,
      isDisposed: () => false,
      laterPostsOf: () => [],
      bookOf: id => `group-${id}`,
      ensureRoomLog: () => {},
      rowOf: rec => ({ name: rec.who, botId: rec.botId, text: rec.text }),
      saveSoon: () => {},
      nextRoomSeq: () => 1,
    })

    const opened = reports.openRoomReportCall(room, { id: `rep-${mode}`, botId: 'a', name: 'Alpha', fromSeq: 1 })
    assert.ok(opened)

    const deliverPromise = reports.deliverRoomReport(room, opened)
    await entered.promise

    if (mode === 'room-replaced-and-reclaimed-db') {
      // Simulate store.adopt() reclaiming write lease: room object instance replaced in state.rooms,
      // lease epoch bumped, and coordDb reopened under the new lease while the group STILL EXISTS.
      leaseEpoch += 1
      state.rooms['r-adopt'] = { ...room }
      db1.close()
      db2 = openCoordinationDb({ home: subHome })
      currentDb = db2
    } else if (mode === 'room-replaced-same-db') {
      // Simulate state.rooms replacing the room object instance while group still exists.
      state.rooms['r-adopt'] = { ...room }
    } else if (mode === 'lease-epoch-changed') {
      // Simulate lease epoch bump even if room reference wasn't swapped yet.
      leaseEpoch += 1
    }

    gate.resolve()
    await deliverPromise

    const checkDb = db2 ?? db1
    assert.equal(
      checkDb.getWork(opened.workId)?.status,
      'waiting',
      `mode=${mode}: deliverRoomReport must bail out without settling still-existing group report as deleted/stopped`,
    )
    assert.deepEqual(kickCalls, [], `mode=${mode}: must not kickScheduler when bailing out on adopt/lease change`)
    assert.deepEqual(deliverCalls, [], `mode=${mode}: must not fall through to rt.deliver when bailing out`)
  }
})

test('R2 P1 #1: disposed ledger throws ledger/disposed on append, aborts delivery before injection, and prevents handoffs.recordPairExchange false-success', async (t) => {
  const { existsSync } = await import('node:fs')
  const home = makeTempHome(t, 'dsb-disposed-ledger-r2p1-')

  // Use separate contexts so ledger disposes BEFORE delivery/handoffs cleanup runs (teardown ordering race).
  const ledgerCtx = fakeContext()
  const moduleCtx = fakeContext()
  cleanup(t, () => moduleCtx.dispose?.())

  const state = {
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'sess-a' },
      b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
    },
    rooms: {},
    exchanges: [],
    works: {},
  }
  const injected = []
  const agent = {
    session: { id: 'sess-b' },
    followup: (...args) => injected.push(['followup', ...args]),
    steer: (...args) => injected.push(['steer', ...args]),
    appendNote: (...args) => injected.push(['appendNote', ...args]),
  }
  const rt = {
    ctx: ledgerCtx,
    home,
    state,
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    readOnly: () => undefined,
    resolveAgent: async () => agent,
    ensureBot: async () => agent,
    withSessionLease: async (_id, fn) => fn(),
    warn: () => {},
    teamTools: [],
  }
  installLedger(rt)
  rt.ctx = moduleCtx
  installDelivery(rt)
  installHandoffs(rt)

  // Case A: ledger disposes mid-openAsync while delivery/handoffs modules are still live.
  const origOpenAsync = rt.ledger.openAsync
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  rt.ledger.openAsync = async (book) => {
    entered.resolve()
    await gate.promise
    return origOpenAsync(book)
  }
  const midDeliverPromise = rt.deliver({ fromId: 'a', toId: 'b', text: 'mid-openAsync dispose', role: 'request' })
  await entered.promise
  await ledgerCtx.dispose()
  assert.equal(rt.ledger.isDisposed?.(), true, 'rt.ledger.isDisposed() must report true after ledger disposal')
  gate.resolve()
  const midDeliverResult = await midDeliverPromise
  assert.equal(midDeliverResult, undefined, 'deliver() must abort when ledger disposes during openAsync')
  assert.deepEqual(injected, [], 'deliver() must NOT inject into agent when ledger disposes mid-openAsync')
  assert.equal(existsSync(join(home, 'ledger', bookFile('pair-a-b'))), false)
  rt.ledger.openAsync = origOpenAsync

  const zombieRec = { id: 'z-1', from: 'a', to: 'b', role: 'request', text: 'after dispose' }
  assert.throws(
    () => rt.ledger.append('pair-a-b', zombieRec),
    err => err?.code === 'ledger/disposed',
    'disposed ledger.append() must throw a typed ledger/disposed error instead of silently succeeding',
  )
  assert.equal(rt.ledger.isPersisted('pair-a-b', zombieRec), false)

  // Case B: already-disposed ledger aborts delivery.deliver() before session injection.
  const deliverResult = await rt.deliver({ fromId: 'a', toId: 'b', text: 'must not bypass write-before-delivery', role: 'request' })
  assert.equal(deliverResult, undefined, 'deliver() must abort when ledger is disposed')
  assert.deepEqual(injected, [], 'deliver() must NOT inject into agent when ledger is disposed')
  assert.equal(existsSync(join(home, 'ledger', bookFile('pair-a-b'))), false)

  // Case C: handoffs.recordPairExchange() must return undefined (never false-success entryId) when ledger is disposed.
  const recorded = await rt.recordPairExchange({ from: 'a', to: 'b', role: 'request', text: 'must not pretend persisted' })
  assert.equal(recorded, undefined, 'recordPairExchange() must return undefined when ledger is disposed')
  assert.equal(existsSync(join(home, 'ledger', bookFile('pair-a-b'))), false)
})

test('R2 P1 #2: group_relay does not resurrect deleted group ledger after ensureRoomLogAsync when deletingRooms is already cleared', async (t) => {
  const { existsSync } = await import('node:fs')
  const home = makeTempHome(t, 'dsb-relay-delete-resurrect-')
  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())

  const room = { id: 'r-del', name: 'Ephemeral', members: ['a'], mode: 'everyone', admin: 'a', notice: '', seq: 1, log: [], seen: {}, sessionId: 'room-sess-del' }
  const state = {
    bots: { a: { id: 'a', name: 'Alpha', sessionId: 'sess-a' } },
    rooms: { 'r-del': room },
    exchanges: [],
  }
  const deletingRooms = new Set()
  const rt = {
    ctx,
    home,
    state,
    deletingRooms,
    roomProgress: new Map(),
    roomInbox: new Map([['r-del', [{ text: 'queued user prompt', logged: 1 }]]]),
    groupOwners: new Map([['room-sess-del', { roomId: 'r-del' }]]),
    pastOwners: new Map(),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id] ?? (id === 'room-sess-del' ? state.rooms['r-del'] : undefined),
    sessionOfRoom: r => r.sessionId,
    load: async () => {},
    readOnly: () => undefined,
    warn: () => {},
    save: async () => {},
    touch: () => {},
    teamTools: [],
  }
  installLedger(rt)
  installGroups(rt)

  const book = 'group-r-del'
  const file = writeBookFile(home, book, [{ seq: 1, who: 'You', text: 'before delete', time: Date.now() }])
  const origOpenAsync = rt.ledger.openAsync
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  rt.ledger.openAsync = async (b) => {
    if (b === book) {
      entered.resolve()
      await gate.promise
    }
    return origOpenAsync(b)
  }

  const relayTool = rt.teamTools.find(tool => tool.name === 'group_relay')
  assert.ok(relayTool)
  const relayPromise = relayTool.execute({ roundId: 'rd-1' }, { agent: { id: 'r-del' }, callId: 'c-1', concludeTurn: () => {} })
  await entered.promise

  // Simulate roster.deleteRoom() finishing completely (including clearing deletingRooms in its finally block)
  // while group_relay is awaiting ensureRoomLogAsync(room).
  deletingRooms.add('r-del')
  delete state.rooms['r-del']
  rt.ledger.drop(book)
  await rt.ledger.flush(book)
  deletingRooms.delete('r-del')
  assert.equal(existsSync(file), false, 'deleted room book must be unlinked before openAsync resumes')

  gate.resolve()
  const rawResult = await relayPromise
  const parsed = JSON.parse(rawResult)
  await rt.ledger.flush(book)
  assert.equal(parsed.error, 'Not a group chat', 'group_relay must abort cleanly after room deletion')
  assert.equal(existsSync(file), false, 'group_relay must NOT append anchor or resurrect deleted group ledger file')
})

test('R2 P2 #1: legacy migrated room report with caller Bot deleted during attachLong does not recreate fg:<botId> or wake deleted Bot', async (t) => {
  const home = makeTempHome(t, 'dsb-legacy-report-deleted-caller-')
  const db = openCoordinationDb({ home })
  cleanup(t, () => { try { db.close() } catch {} })

  const room = { id: 'r-leg', name: 'Ops', members: ['a', 'b'], seq: 1, log: [], seen: {} }
  // Long body (> MESSAGE_INLINE_MAX) so deliverRoomReport awaits rt.attachLong after the openAsync roster check.
  writeBookFile(home, 'group-r-leg', [{ seq: 1, who: 'Beta', botId: 'b', text: 'x'.repeat(20_000), time: Date.now() }])

  const state = {
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'sess-a', main: true },
      b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
    },
    rooms: { 'r-leg': room },
    exchanges: [],
    works: {},
  }
  const kickCalls = []
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const rt = {
    home,
    coordDb: db,
    existingCoordDb: () => (db.isClosed?.() ? null : db),
    state,
    roomInbox: new Map(),
    live: new Map(),
    deletingRooms: new Set(),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    readOnly: () => undefined,
    warn: () => {},
    attachLong: async (text) => {
      entered.resolve()
      await gate.promise
      return { text: `${text.slice(0, 60)}…`, files: [{ attachmentId: 'att-1' }], length: text.length }
    },
    kickScheduler: async (args) => { kickCalls.push(args) },
  }
  installLedger(rt)

  // Seed a legacy migrated room_work row WITHOUT any calls row (as importLegacyState creates),
  // and without a foreground row for bot `a` (deleted mid-flight during attachLong).
  const created = db.createWork({
    workId: 'room-report:leg-1',
    botId: 'a',
    kind: 'room_work',
    logicalAddress: 'room:r-leg:a',
    status: 'waiting',
    priority: 'background',
    roomId: 'r-leg',
    originKind: 'group',
    meta: { migratedFrom: 'state.roomReports', reportId: 'leg-1', fromSeq: 1, name: 'Alpha' },
  })
  assert.ok(created.work)
  assert.equal(db.getForegroundWork('a'), undefined, 'precondition: no fg:a row exists yet')

  const reports = createRoomReports(rt, {
    hasActiveRoomCalls: () => false,
    exitMemberRoomCalls: () => {},
    activeInRoom: () => false,
    runningRound: () => undefined,
    isFinalizing: () => false,
    isDisposed: () => false,
    laterPostsOf: () => [],
    bookOf: id => `group-${id}`,
    ensureRoomLog: () => {},
    rowOf: rec => ({ name: rec.who, botId: rec.botId, text: rec.text }),
    saveSoon: () => {},
    nextRoomSeq: () => 1,
  })

  const active = reports.listActiveReports('r-leg')
  assert.equal(active.length, 1)
  const deliverPromise = reports.deliverRoomReport(room, active[0])
  await entered.promise

  // Delete caller Bot `a` while deliverRoomReport is awaiting attachLong (past openAsync check).
  delete state.bots.a
  gate.resolve()
  await deliverPromise

  assert.equal(db.getWork('room-report:leg-1')?.status, 'done', 'tracker work still settles honestly')
  assert.equal(db.getForegroundWork('a'), undefined, 'legacy fallback must NOT recreate fg:<deletedBotId> for deleted caller')
  assert.deepEqual(kickCalls, [], 'legacy fallback must NOT kickScheduler for deleted caller Bot')
})

test('adopted idle room re-settles waiting room report once after in-flight deliverRoomReport bails on state adoption', async (t) => {
  const home = makeTempHome(t, 'dsb-room-report-adopt-resettle-')
  const db1 = openCoordinationDb({ home })
  cleanup(t, () => { try { db1.close() } catch {} })
  let db2 = null
  cleanup(t, () => { try { db2?.close() } catch {} })

  const room = { id: 'r-resettle', name: 'Ops', members: ['a', 'b'], seq: 1, log: [], seen: {} }
  writeBookFile(home, 'group-r-resettle', [{ seq: 1, who: 'Beta', botId: 'b', text: 'adopted report body', time: Date.now() }])

  let leaseEpoch = 1
  let currentDb = db1
  const adoptListeners = new Set()
  const kickCalls = []
  const state = {
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'sess-a', main: true },
      b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
    },
    rooms: { 'r-resettle': room },
    exchanges: [],
    works: {},
  }
  const rt = {
    home,
    get coordDb() { return currentDb },
    existingCoordDb: () => (currentDb && !currentDb.isClosed?.() ? currentDb : null),
    hasLoaded: () => true,
    onAdopted: (fn) => {
      adoptListeners.add(fn)
      return () => adoptListeners.delete(fn)
    },
    teamWriteLease: () => Object.freeze({ epoch: leaseEpoch, serial: leaseEpoch, access: 'locked' }),
    assertTeamWriteLease: (lease) => {
      if (!lease || lease.epoch !== leaseEpoch) {
        throw Object.assign(new Error('stale write lease'), { code: 'ELOCKLOST' })
      }
    },
    state,
    roomInbox: new Map(),
    live: new Map(),
    deletingRooms: new Set(),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    readOnly: () => undefined,
    warn: () => {},
    kickScheduler: async (args) => { kickCalls.push(args) },
  }
  installLedger(rt)

  const origOpenAsync = rt.ledger.openAsync
  let firstCall = true
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  rt.ledger.openAsync = async (book) => {
    if (firstCall) {
      firstCall = false
      entered.resolve()
      await gate.promise
    }
    return origOpenAsync(book)
  }

  const reports = createRoomReports(rt, {
    hasActiveRoomCalls: () => false,
    exitMemberRoomCalls: () => {},
    activeInRoom: () => false,
    runningRound: () => undefined,
    isFinalizing: () => false,
    isDisposed: () => false,
    laterPostsOf: () => [],
    bookOf: id => `group-${id}`,
    ensureRoomLog: () => {},
    rowOf: rec => ({ name: rec.who, botId: rec.botId, text: rec.text }),
    saveSoon: () => {},
    nextRoomSeq: () => 1,
  })

  const opened = reports.openRoomReportCall(room, { id: 'rep-adopt-once', botId: 'a', name: 'Alpha', fromSeq: 1 })
  assert.ok(opened)

  const staleDeliver = reports.deliverRoomReport(room, opened)
  await entered.promise

  // Simulate writable state adoption: new room instance, bumped lease epoch, reopened coordDb, and onAdopted listeners firing.
  leaseEpoch += 1
  state.rooms['r-resettle'] = { ...room }
  db1.close()
  db2 = openCoordinationDb({ home })
  currentDb = db2
  for (const listener of adoptListeners) listener()

  gate.resolve()
  await staleDeliver
  for (let i = 0; i < 40 && db2.getWork(opened.workId)?.status === 'waiting'; i += 1) {
    await delay(10)
  }

  assert.equal(db2.getWork(opened.workId)?.status, 'done', 'adopted idle room must settle waiting report as done (not stranded or stopped)')
  assert.equal(kickCalls.length, 1, 'adopted idle room must wake caller exactly once')
})

test('R3 P1 #1: deliverRoomReport bails out when rt.ledger disposes mid-openAsync instead of settling an empty report', async (t) => {
  const home = makeTempHome(t, 'dsb-report-ledger-dispose-')
  const db = openCoordinationDb({ home })
  cleanup(t, () => { try { db.close() } catch {} })

  // Separate context so rt.ledger disposes while groups' isDisposed() is still false (teardown ordering race).
  const ledgerCtx = fakeContext()
  cleanup(t, () => ledgerCtx.dispose?.())

  const room = { id: 'r-ledger-dispose', name: 'Ops', members: ['a', 'b'], seq: 1, log: [], seen: {} }
  writeBookFile(home, 'group-r-ledger-dispose', [
    { seq: 1, who: 'Beta', botId: 'b', text: 'Critical reply that must not be replaced by Nobody replied', time: Date.now() },
  ])

  const state = {
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'sess-a', main: true },
      b: { id: 'b', name: 'Beta', sessionId: 'sess-b' },
    },
    rooms: { 'r-ledger-dispose': room },
    exchanges: [],
    works: {},
  }
  const kickCalls = []
  const rt = {
    ctx: ledgerCtx,
    home,
    coordDb: db,
    existingCoordDb: () => (db.isClosed?.() ? null : db),
    state,
    roomInbox: new Map(),
    live: new Map(),
    deletingRooms: new Set(),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    readOnly: () => undefined,
    warn: () => {},
    kickScheduler: async (args) => { kickCalls.push(args) },
  }
  installLedger(rt)

  const origOpenAsync = rt.ledger.openAsync
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  rt.ledger.openAsync = async (book) => {
    entered.resolve()
    await gate.promise
    return origOpenAsync(book)
  }

  const reports = createRoomReports(rt, {
    hasActiveRoomCalls: () => false,
    exitMemberRoomCalls: () => {},
    activeInRoom: () => false,
    runningRound: () => undefined,
    isFinalizing: () => false,
    isDisposed: () => false,
    laterPostsOf: () => [],
    bookOf: id => `group-${id}`,
    ensureRoomLog: () => {},
    rowOf: rec => ({ name: rec.who, botId: rec.botId, text: rec.text }),
    saveSoon: () => {},
    nextRoomSeq: () => 1,
  })

  const opened = reports.openRoomReportCall(room, { id: 'rep-ledger-dispose', botId: 'a', name: 'Alpha', fromSeq: 1 })
  assert.ok(opened)
  assert.equal(db.getWork(opened.workId)?.status, 'waiting')

  const deliverPromise = reports.deliverRoomReport(room, opened)
  await entered.promise

  // Dispose only rt.ledger while deliverRoomReport is suspended inside openAsync(book).
  await ledgerCtx.dispose()
  assert.equal(rt.ledger.isDisposed?.(), true, 'rt.ledger.isDisposed() must report true after ledger disposal')

  gate.resolve()
  await deliverPromise

  const workAfter = db.getWork(opened.workId)
  assert.equal(
    workAfter?.status,
    'waiting',
    `deliverRoomReport must bail out without settling empty report when ledger disposes mid-openAsync (got status=${workAfter?.status}, summary=${workAfter?.resultSummary})`,
  )
  assert.deepEqual(kickCalls, [], 'deliverRoomReport must not kickScheduler when bailing out on disposed ledger')

  // Subsequent entry while rt.ledger is already disposed must also bail immediately via captureWriteLease().
  rt.ledger.openAsync = origOpenAsync
  await reports.deliverRoomReport(room, opened)
  assert.equal(db.getWork(opened.workId)?.status, 'waiting')
  assert.deepEqual(kickCalls, [])
})

test('R4 P1 #2: postToRoom rejects with delivered:false on deleted/read-only/disposed room and post_to_group reports failure + drops room report', async (t) => {
  const { install: installTools } = await import('../src/host/tools.js')
  const home = makeTempHome(t, 'dsb-post-to-room-unavailable-')
  const ctx = fakeContext()
  cleanup(t, () => ctx.dispose?.())

  const makeRoom = (id, name) => ({
    id,
    name,
    members: ['a', 'b'],
    mode: 'everyone',
    admin: 'a',
    notice: '',
    seq: 1,
    log: [],
    seen: {},
    sessionId: `room-sess-${id}`,
  })
  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'sess-a', main: true },
      b: { id: 'b', name: 'Worker', sessionId: 'sess-b' },
    },
    rooms: {
      'r-open-del': makeRoom('r-open-del', 'DeleteDuringOpen'),
      'r-open-ro': makeRoom('r-open-ro', 'ReadOnlyDuringOpen'),
      'r-entry-del': makeRoom('r-entry-del', 'DeleteBeforeEntry'),
    },
    exchanges: [],
    works: {},
  }
  for (const id of Object.keys(state.rooms)) {
    writeBookFile(home, `group-${id}`, [{ seq: 1, event: 'anchor', time: Date.now() }])
  }

  let readOnlyReason
  const droppedReports = []
  const deletingRooms = new Set()
  const rt = {
    ctx,
    home,
    state,
    deletingRooms,
    roomProgress: new Map(),
    roomInbox: new Map(),
    live: new Map(),
    chatOwners: new Map([['sess-a', 'a']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    teamTools: [],
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    findRooms: query => Object.values(state.rooms).filter(r => r.id === query || r.name === query),
    selfOf: sid => (sid === 'sess-a' ? 'a' : undefined),
    isMain: id => id === 'a',
    isAdminOf: (room, id) => room.admin === id,
    chatOf: id => state.bots[id]?.sessionId,
    sessionOfRoom: room => room.sessionId,
    readOnly: () => readOnlyReason,
    attachLong: async text => ({ text, files: [] }),
    load: async () => {},
    save: async () => {},
    warn: () => {},
    touch: () => {},
  }
  installLedger(rt)
  installGroups(rt)
  installTools(rt)

  const origDropRoomReport = rt.dropRoomReport
  rt.dropRoomReport = (reportId) => {
    droppedReports.push(reportId)
    return origDropRoomReport?.(reportId)
  }

  const postToGroup = rt.teamTools.find(tool => tool.name === 'post_to_group')
  assert.ok(postToGroup)

  const origOpenAsync = rt.ledger.openAsync
  const openGates = new Map()
  rt.ledger.openAsync = async (book) => {
    const hook = openGates.get(book)
    if (hook !== undefined) {
      openGates.delete(book)
      hook.entered.resolve()
      await hook.gate.promise
    }
    return origOpenAsync(book)
  }

  // 1. Group deleted during postToRoom's openAsync: direct postToRoom rejects with delivered:false.
  const delHook1 = { entered: Promise.withResolvers(), gate: Promise.withResolvers() }
  openGates.set('group-r-open-del', delHook1)
  const directDelPromise = rt.postToRoom(state.rooms['r-open-del'], state.bots.a, '@Worker check this', {
    externalPost: true,
    mentions: { ids: ['b'], all: false },
  })
  await delHook1.entered.promise
  deletingRooms.add('r-open-del')
  delete state.rooms['r-open-del']
  delHook1.gate.resolve()
  await assert.rejects(
    directDelPromise,
    err => err instanceof Error && err.code === 'bot/unavailable' && err.delivered === false,
    'postToRoom must reject with code bot/unavailable and delivered:false when room is deleted during openAsync',
  )

  // 2. Host becomes read-only during post_to_group -> postToRoom's openAsync:
  //    post_to_group must report failure (NOT "Posted in ...") and drop the registered reportId.
  const roHook = { entered: Promise.withResolvers(), gate: Promise.withResolvers() }
  openGates.set('group-r-open-ro', roHook)
  droppedReports.length = 0
  const roToolPromise = postToGroup.execute(
    { group: 'ReadOnlyDuringOpen', message: '@Worker handle this', report_back: true },
    { agent: { id: 'sess-a' } },
  )
  await roHook.entered.promise
  readOnlyReason = 'another host holds state.lock'
  roHook.gate.resolve()
  const roToolResult = await roToolPromise
  assert.match(roToolResult, /^Could not post in "ReadOnlyDuringOpen":/, `post_to_group must report failure on read-only host, got: ${roToolResult}`)
  assert.equal(droppedReports.length, 1, 'post_to_group must drop reportId when postToRoom rejects with delivered:false')
  readOnlyReason = undefined

  // 3. Group deleted before postToRoom entry (e.g. during post_to_group's await attachLong):
  //    postToRoom entry guard must reject with delivered:false (not return undefined) and post_to_group must report failure + drop reportId.
  const origAttachLong = rt.attachLong
  const attachEntered = Promise.withResolvers()
  const attachGate = Promise.withResolvers()
  rt.attachLong = async (text) => {
    attachEntered.resolve()
    await attachGate.promise
    return { text, files: [] }
  }
  droppedReports.length = 0
  const entryDelToolPromise = postToGroup.execute(
    { group: 'DeleteBeforeEntry', message: '@Worker check before entry', report_back: true },
    { agent: { id: 'sess-a' } },
  )
  await attachEntered.promise
  delete state.rooms['r-entry-del']
  attachGate.resolve()
  const entryDelToolResult = await entryDelToolPromise
  rt.attachLong = origAttachLong
  assert.match(entryDelToolResult, /^Could not post in "DeleteBeforeEntry":/, `post_to_group must report failure when room disappears before postToRoom entry, got: ${entryDelToolResult}`)
  assert.equal(droppedReports.length, 1, 'post_to_group must drop reportId when postToRoom entry guard rejects')

  // 4. Direct postToRoom when host/ledger is already disposed must also reject with delivered:false.
  await ctx.dispose()
  await assert.rejects(
    rt.postToRoom(state.rooms['r-open-ro'], state.bots.a, 'after dispose'),
    err => err instanceof Error && err.code === 'bot/unavailable' && err.delivered === false,
    'postToRoom after dispose must reject with code bot/unavailable and delivered:false',
  )
})
