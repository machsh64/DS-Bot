import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import v8 from 'node:v8'
import vm from 'node:vm'
import { createRuntime } from '../index.js'
import { install as installAvatarLibrary } from '../src/host/avatar-library.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { createEventLedger, eventBookName, prevMonthKey } from '../src/host/events/ledger.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { install as installLedger } from '../src/host/ledger.js'
import { fakeContext } from './fake-ctx.js'

const makeHome = prefix => mkdtempSync(join(tmpdir(), `ds-bot-${prefix}-`))
const pngBytes = (seed) => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([seed & 0xff, (seed >> 8) & 0xff, (seed >> 16) & 0xff, 1, 2, 3, 4, 5]),
])
const asPngDataUrl = seed => `data:image/png;base64,${pngBytes(seed).toString('base64')}`

test('events/ledger: per-book dedupe index avoids O(N^2) scans and honors latest-wins, dryRun, rollback, drop, prev-month, and resetCaches', async () => {
  const nowMs = Date.UTC(2026, 6, 15, 12, 0, 0)
  const curBook = eventBookName({ nowMs })
  const prevBook = `events-${prevMonthKey(nowMs)}`

  let elementReads = 0
  const wrapTracked = (arr) => new Proxy(arr, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) elementReads += 1
      return Reflect.get(target, prop, receiver)
    },
  })

  const rawBooks = new Map()
  const wrappedBooks = new Map()
  const gens = new Map()
  const setBookRecords = (book, list, { bumpGen = false, resetGen = false } = {}) => {
    rawBooks.set(book, list)
    wrappedBooks.set(book, wrapTracked(list))
    if (resetGen) gens.delete(book)
    else if (bumpGen) gens.set(book, (gens.get(book) ?? 0) + 1)
  }

  const rt = {
    ledger: {
      hasBook: book => rawBooks.has(book),
      records: book => wrappedBooks.get(book) ?? [],
      lastSeq: book => (rawBooks.get(book)?.length ?? 0),
      persistedGen: book => gens.get(book) ?? 0,
      append: (book, record) => {
        if (!rawBooks.has(book)) setBookRecords(book, [])
        rawBooks.get(book).push(record)
        return record
      },
      written: async (book) => {
        gens.set(book, (gens.get(book) ?? 0) + 1)
      },
    },
  }

  // Seed previous-month book and current-month edge cases:
  // - duplicate dedupeKey where later non-dryRun event MUST win over earlier one
  // - dryRun: true after real event MUST NOT shadow the real event
  // - standalone dryRun: true MUST NOT trigger dedupe
  // - non-event decision record with dedupeKey MUST be ignored
  setBookRecords(prevBook, [
    { recordKind: 'event', seq: 1, id: 'ev_prev_only', dedupeKey: 'prev-only', dryRun: false },
    { recordKind: 'event', seq: 2, id: 'ev_prev_shadowed', dedupeKey: 'both-months', dryRun: false },
  ])
  setBookRecords(curBook, [
    { recordKind: 'event', seq: 1, id: 'ev_dup_old', dedupeKey: 'dup-key', dryRun: false },
    { recordKind: 'event', seq: 2, id: 'ev_dup_latest', dedupeKey: 'dup-key', dryRun: false },
    { recordKind: 'event', seq: 3, id: 'ev_dup_dry', dedupeKey: 'dup-key', dryRun: true },
    { recordKind: 'event', seq: 4, id: 'ev_dry_only', dedupeKey: 'dry-only', dryRun: true },
    { recordKind: 'decision', seq: 5, eventId: 'ev_dup_old', dedupeKey: 'decision-key', outcome: 'delivered' },
    { recordKind: 'event', seq: 6, id: 'ev_cur_wins', dedupeKey: 'both-months', dryRun: false },
  ])

  const eventLedger = createEventLedger(rt)

  assert.equal(eventLedger.findDedupeEventId('dup-key', { nowMs }), 'ev_dup_latest')
  assert.equal(eventLedger.findDedupeEventId('dry-only', { nowMs }), undefined)
  assert.equal(eventLedger.findDedupeEventId('decision-key', { nowMs }), undefined)
  assert.equal(eventLedger.findDedupeEventId('prev-only', { nowMs }), 'ev_prev_only')
  assert.equal(eventLedger.findDedupeEventId('both-months', { nowMs }), 'ev_cur_wins')

  // Sustain 300 unique events via withDedupeGuard + recordEvent + recordDecision.
  // An O(N^2) scan would perform >90,000 element reads; an incremental per-book index stays linear O(N)
  // (~8 constant boundary + delta reads per event, independent of book length).
  elementReads = 0
  const N = 300
  let readsAt100 = 0
  for (let i = 0; i < N; i += 1) {
    const key = `unique-${i}`
    const res = await eventLedger.withDedupeGuard(key, { nowMs }, async () => {
      const ev = await eventLedger.recordEvent({ dedupeKey: key, title: `E${i}` }, { nowMs })
      await eventLedger.recordDecision({ eventId: ev.id, outcome: 'delivered' }, { nowMs })
      return { deduplicated: false, eventId: ev.id }
    })
    assert.equal(res.deduplicated, false)
    if (i === 99) readsAt100 = elementReads
  }
  const readsNext200 = elementReads - readsAt100
  assert.ok(
    elementReads <= N * 10,
    `expected O(N) element reads across ${N} unique events, got ${elementReads}`,
  )
  assert.ok(
    readsNext200 <= readsAt100 * 2.5,
    `expected linear scaling (first 100: ${readsAt100}, next 200: ${readsNext200})`,
  )

  // Duplicate check after resetCaches() rebuilds cleanly and finds the latest recorded event.
  eventLedger.resetCaches()
  const dup = await eventLedger.withDedupeGuard('unique-42', { nowMs }, async () => {
    assert.fail('duplicate key must not execute fn')
  })
  assert.equal(dup.deduplicated, true)
  assert.ok(dup.eventId)

  // Simulate rollback (new records array ref without 'unique-99') + resetCaches(): must not stale-hit.
  const without99 = rawBooks.get(curBook).filter(r => r.dedupeKey !== 'unique-99')
  setBookRecords(curBook, without99, { bumpGen: true })
  eventLedger.resetCaches()
  assert.equal(eventLedger.findDedupeEventId('unique-99', { nowMs }), undefined)
  assert.equal(eventLedger.findDedupeEventId('dup-key', { nowMs }), 'ev_dup_latest')

  // Simulate drop() (hasBook returns false, then book recreated with persistedGen reset).
  rawBooks.delete(curBook)
  wrappedBooks.delete(curBook)
  gens.delete(curBook)
  eventLedger.resetCaches()
  assert.equal(eventLedger.findDedupeEventId('dup-key', { nowMs }), undefined)
  setBookRecords(curBook, [{ recordKind: 'event', seq: 1, id: 'ev_reborn', dedupeKey: 'dup-key' }], { resetGen: true })
  assert.equal(eventLedger.findDedupeEventId('dup-key', { nowMs }), 'ev_reborn')
})

test('events/ledger: WeakMap book dedupe index releases evicted monthly books and payloads on real ledger eviction', async (t) => {
  const home = makeHome('events-ledger-evict')
  const ctx = fakeContext()
  const rt = { ctx, home, warn() {} }
  installLedger(rt)
  const eventLedger = createEventLedger(rt)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc')
  const nowMs = Date.UTC(2026, 7, 15, 12, 0, 0)
  const book0 = eventBookName({ privateBotId: 'bot0', nowMs })

  // Populate book0 in an isolated helper scope so no local binding keeps its records or payload alive.
  const seedBook0 = async () => {
    await eventLedger.recordEvent({
      id: 'ev_bot0_old',
      dedupeKey: 'evict-dup',
      title: 'old',
      payload: { blob: 'A'.repeat(32_000) },
    }, { privateBotId: 'bot0', nowMs })
    await eventLedger.recordEvent({
      id: 'ev_bot0_latest',
      dedupeKey: 'evict-dup',
      title: 'latest',
      payload: { blob: 'B'.repeat(32_000) },
    }, { privateBotId: 'bot0', nowMs })
    await eventLedger.recordEvent({
      id: 'ev_bot0_dry',
      dedupeKey: 'evict-dup',
      title: 'dry',
      dryRun: true,
    }, { privateBotId: 'bot0', nowMs })
    await eventLedger.recordEvent({
      id: 'ev_bot0_dry_only',
      dedupeKey: 'evict-dry-only',
      title: 'dry-only',
      dryRun: true,
    }, { privateBotId: 'bot0', nowMs })

    // Force a cache-miss scan of book0 so bookDedupeIndexes builds an index for book0's live records array.
    assert.equal(eventLedger.findDedupeEventId('nonexistent-key-0', { privateBotId: 'bot0', nowMs }), undefined)
    assert.equal(rt.ledger.isCached(book0), true)

    const liveRecords = rt.ledger.records(book0)
    assert.equal(liveRecords.length, 4)
    return {
      recordsRef: new WeakRef(liveRecords),
      payloadRef: new WeakRef(liveRecords[0].payload),
    }
  }

  const { recordsRef, payloadRef } = await seedBook0()

  // Write and index 35 additional books so the real ledger LRU (MAX_BOOKS = 32) evicts book0.
  for (let i = 1; i <= 35; i += 1) {
    const privateBotId = `bot${i}`
    await eventLedger.recordEvent({
      dedupeKey: `k-${i}`,
      title: `book-${i}`,
      payload: { seq: i },
    }, { privateBotId, nowMs })
    assert.equal(eventLedger.findDedupeEventId(`miss-${i}`, { privateBotId, nowMs }), undefined)
  }

  assert.equal(rt.ledger.isCached(book0), false, 'real ledger LRU must have evicted book0')
  assert.ok(rt.ledger.cachedBooks() <= 32, `expected <= 32 cached ledger books, got ${rt.ledger.cachedBooks()}`)

  // Without calling resetCaches(), GC must reclaim BOTH the evicted records array and its event payload.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    await gc({ type: 'major', execution: 'async' })
    if (recordsRef.deref() === undefined && payloadRef.deref() === undefined) break
  }
  assert.equal(recordsRef.deref(), undefined, 'bookDedupeIndexes must not retain evicted ledger records array')
  assert.equal(payloadRef.deref(), undefined, 'bookDedupeIndexes must not retain payloads from evicted books')

  // Reloading book0 after resetCaches() rebuilds its index from disk and preserves latest-wins + dryRun semantics.
  eventLedger.resetCaches()
  assert.equal(eventLedger.findDedupeEventId('evict-dup', { privateBotId: 'bot0', nowMs }), 'ev_bot0_latest')
  assert.equal(eventLedger.findDedupeEventId('evict-dry-only', { privateBotId: 'bot0', nowMs }), undefined)
})

test('avatar-library: importPhotos flushes index.json once per batch, preserves partial progress on unexpected throw, and handles index write failure cleanly', async (t) => {
  const home = makeHome('avlib-batch')
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const rt = { home }
  installAvatarLibrary(rt)

  // Seed one pre-existing photo so we can test existing-dup + intra-batch-dup + invalid + new together.
  const seedRes = await rt.avatarLibraryImport([{ name: 'seed.png', image: asPngDataUrl(999) }])
  assert.equal(seedRes.imported.length, 1)

  const indexPrefix = join(home, 'avatars', 'index.json')
  const origWriteFile = fsp.writeFile
  let indexWrites = 0
  fsp.writeFile = async (path, ...rest) => {
    if (String(path).startsWith(indexPrefix)) indexWrites += 1
    return origWriteFile(path, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  })

  // 1) Batch of 25 new photos + 1 pre-existing dup + 1 intra-batch dup + 1 invalid image -> EXACTLY 1 index write!
  const batch = [
    { name: 'seed-dup.png', image: asPngDataUrl(999) },
    { name: 'bad.png', image: 'data:image/png;base64,bm90YW5pbWFnZQ==' },
    ...Array.from({ length: 25 }, (_, i) => ({ name: `p-${i}.png`, image: asPngDataUrl(i + 1) })),
    { name: 'intra-dup.png', image: asPngDataUrl(5) },
  ]
  const res = await rt.avatarLibraryImport(batch)
  assert.equal(res.imported.length, 25)
  assert.equal(res.duplicates.length, 2)
  assert.deepEqual(res.duplicates.map(d => d.name), ['seed.png', 'p-4.png'])
  assert.equal(res.failed.length, 1)
  assert.equal(res.failed[0].name, 'bad.png')
  assert.equal(indexWrites, 1, `expected exactly 1 index.json write for 25-photo batch, got ${indexWrites}`)
  assert.equal((await rt.avatarLibraryView()).total, 26)

  // 2) Unexpected mid-batch exception from iterable still flushes partial progress once in finally.
  indexWrites = 0
  function* throwingItems() {
    yield { name: 'partial-1.png', image: asPngDataUrl(501) }
    yield { name: 'partial-2.png', image: asPngDataUrl(502) }
    throw new Error('unexpected mid-batch boom')
  }
  await assert.rejects(() => rt.avatarLibraryImport(throwingItems()), /unexpected mid-batch boom/)
  assert.equal(indexWrites, 1, 'partial progress before unexpected mid-batch throw must flush index once')
  assert.equal((await rt.avatarLibraryView()).total, 28)

  // 3) Unwritable index.json: pre-existing dup stays duplicate, staged imports + intra-batch dup become failed,
  //    AND newly staged image files + temp files are rolled back (zero orphans left on disk).
  const home2 = makeHome('avlib-fail')
  t.after(() => rmSync(home2, { recursive: true, force: true, maxRetries: 5 }))
  const rt2 = { home: home2, warn() {} }
  installAvatarLibrary(rt2)
  const indexDir = join(home2, 'avatars', 'index.json')
  mkdirSync(indexDir, { recursive: true })
  const failedRes = await rt2.avatarLibraryImport([
    { name: 'a.png', image: asPngDataUrl(10) },
    { name: 'a-dup.png', image: asPngDataUrl(10) },
    { name: 'b.png', image: asPngDataUrl(11) },
  ])
  assert.equal(failedRes.imported.length, 0)
  assert.equal(failedRes.duplicates.length, 0)
  assert.equal(failedRes.failed.length, 3)
  assert.deepEqual(failedRes.failed.map(f => f.name), ['a.png', 'a-dup.png', 'b.png'])
  assert.deepEqual(
    readdirSync(join(home2, 'avatars', 'files')),
    [],
    'failed writeIndex must rollback newly staged image files instead of leaving disk orphans',
  )
  assert.deepEqual(
    readdirSync(join(home2, 'avatars')).filter(name => name.endsWith('.tmp')),
    [],
    'failed writeIndex must not leave orphan .tmp files in avatars directory',
  )

  // 4) When BOTH the input iterable throws mid-batch AND the finally partial-progress writeIndex fails,
  //    the original iterable error must propagate unmasked AND staged files must be rolled back.
  const home3 = makeHome('avlib-both-fail')
  t.after(() => rmSync(home3, { recursive: true, force: true, maxRetries: 5 }))
  const warnings = []
  const rt3 = { home: home3, warn: (...args) => warnings.push(args) }
  installAvatarLibrary(rt3)
  mkdirSync(join(home3, 'avatars', 'index.json'), { recursive: true })
  function* throwingItemsWithBadIndex() {
    yield { name: 'orphan-1.png', image: asPngDataUrl(601) }
    yield { name: 'orphan-2.png', image: asPngDataUrl(602) }
    throw new Error('original iterable boom')
  }
  await assert.rejects(
    () => rt3.avatarLibraryImport(throwingItemsWithBadIndex()),
    /original iterable boom/,
    'finally writeIndex failure must not mask the original iterable error',
  )
  assert.ok(warnings.length >= 1, 'finally writeIndex failure should log a warning')
  assert.deepEqual(
    readdirSync(join(home3, 'avatars', 'files')),
    [],
    'staged image files must be rolled back when finally partial-progress flush fails',
  )
  assert.deepEqual(
    readdirSync(join(home3, 'avatars')).filter(name => name.endsWith('.tmp')),
    [],
    'failed finally writeIndex must not leave orphan .tmp files',
  )
})

test('avatar-library: rollbackStagedFiles never unlinks pre-existing saved photo when readIndex and writeIndex fail', async (t) => {
  const home = makeHome('avlib-preserve-existing')
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const rt = { home, warn() {} }
  installAvatarLibrary(rt)

  // Seed saved photo a.png so both index.json and files/<hash>.png exist on disk.
  const aUrl = asPngDataUrl(777)
  const bUrl = asPngDataUrl(888)
  const seeded = await rt.avatarLibraryImport([{ name: 'a.png', image: aUrl }])
  assert.equal(seeded.imported.length, 1)
  const aId = seeded.imported[0].id
  const aFile = join(home, 'avatars', 'files', `${aId}.png`)
  const aBytesBefore = readFileSync(aFile)
  assert.equal(existsSync(join(home, 'avatars', 'index.json')), true)
  assert.equal(existsSync(aFile), true)

  // Make index.json unreadable AND unwritable (EACCES) while files/ stays writable.
  const indexPath = join(home, 'avatars', 'index.json')
  const origReadFile = fsp.readFile
  const origWriteFile = fsp.writeFile
  const eacces = (op, p) => Object.assign(new Error(`EACCES: permission denied, ${op} '${p}'`), { code: 'EACCES' })
  fsp.readFile = async (path, ...rest) => {
    if (String(path) === indexPath) throw eacces('open', path)
    return origReadFile(path, ...rest)
  }
  fsp.writeFile = async (path, ...rest) => {
    if (String(path).startsWith(indexPath)) throw eacces('open', path)
    return origWriteFile(path, ...rest)
  }
  syncBuiltinESMExports()
  const restoreFs = () => {
    fsp.readFile = origReadFile
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }
  t.after(restoreFs)

  // Re-import a.png (plus intra-batch dup) alongside brand-new b.png.
  const res = await rt.avatarLibraryImport([
    { name: 'a.png', image: aUrl },
    { name: 'a-dup.png', image: aUrl },
    { name: 'b.png', image: bUrl },
  ])
  assert.equal(res.imported.length, 0)
  assert.equal(res.duplicates.length, 0)
  assert.deepEqual(res.failed.map(f => f.name), ['a.png', 'a-dup.png', 'b.png'])

  // Pre-existing a.png MUST remain intact on disk while newly staged orphan b.png WAS rolled back and deleted.
  assert.equal(existsSync(aFile), true, 'rollbackStagedFiles must NEVER delete a pre-existing saved photo')
  assert.deepEqual(readFileSync(aFile), aBytesBefore, 'pre-existing saved photo bytes must remain intact')
  assert.deepEqual(
    readdirSync(join(home, 'avatars', 'files')),
    [`${aId}.png`],
    'brand-new orphan b.png must be rolled back while pre-existing a.png remains',
  )
  assert.deepEqual(
    readdirSync(join(home, 'avatars')).filter(name => name.endsWith('.tmp')),
    [],
    'no orphan .tmp files may remain after failed writeIndex',
  )

  // Once transient index.json permission error clears, the original library view still serves a.png intact.
  restoreFs()
  const view = await rt.avatarLibraryView()
  assert.equal(view.total, 1)
  assert.equal(view.items.length, 1)
  assert.equal(view.items[0].id, aId)
  assert.equal(view.items[0].image, aUrl)
})

test('channel: waitForHandoffSettlement polls at 150ms, wakes immediately on session/event, and caches unchanged session event replays', async (t) => {
  const home = makeHome('channel-handoff')
  const ctx = fakeContext()
  const agents = new Map()
  const origGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : origGet(name))

  const makeTrackedEvent = (ev, onTypeRead) => {
    const type = ev.type
    const clone = { ...ev }
    Object.defineProperty(clone, 'type', {
      enumerable: true,
      get() {
        onTypeRead()
        return type
      },
    })
    return clone
  }

  let replacementTypeReads = 0
  const oldEvents = [
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm-req', source: { rpcId: 'req-handoff-1' } }] } },
  ]
  const replacementEvents = Array.from({ length: 400 }, (_, i) =>
    makeTrackedEvent({ seq: i + 1, type: 'assistant/text', data: { text: `chunk-${i}` } }, () => { replacementTypeReads += 1 }))

  const oldSession = { id: 's-old', snapshotEvents: () => [...oldEvents] }
  const newSession = { id: 's-new', snapshotEvents: () => [...replacementEvents] }
  agents.set('s-old', { id: 's-old', status: 'idle', session: oldSession, inbox: { nextStep: [], nextTurn: [] } })
  agents.set('s-new', { id: 's-new', status: 'idle', session: newSession, inbox: { nextStep: [], nextTurn: [] } })

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's-old' }),
      resolveAgent: async sid => ({ agent: agents.get(sid) }),
      selectModel: async () => {},
      prompt: async () => ({ ok: true }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      get: sid => agents.get(sid)?.session,
      flush: async () => true,
    },
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: {
        id: 'b1',
        name: 'Chief',
        role: 'Lead',
        sessionId: 's-new',
        segments: [{ sessionId: 's-old', endedAt: Date.now() - 1000 }],
        instructions: '',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const rt = createRuntime(ctx, { home, memory: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  // Simulate send delivered onto retired s-old while part switch is actively forwarding onto s-new.
  rt.pastOwners.set('s-old', { botId: 'b1' })
  let switching = true
  rt.isSwitchingPart = sid => sid === 's-old' && switching
  let admittedSid = 's-old'
  rt.findAdmittedForSend = async ({ requestId }) => {
    // Reset counter right before confirmSendDurable + waitForHandoffSettlement begin.
    replacementTypeReads = 0
    return { admitted: true, sessionId: admittedSid, requestId, durable: false }
  }
  rt.confirmSessionFlushed = async (sid) => sid === 's-new'

  const handoffIntervals = []
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = (fn, ms, ...args) => {
    if ((new Error().stack ?? '').includes('waitForHandoffSettlement')) handoffIntervals.push(ms)
    return realSetInterval(fn, ms, ...args)
  }
  t.after(() => { globalThis.setInterval = realSetInterval })

  const sendPromise = rt.channelCall('send', { sessionId: 'b1', requestId: 'req-handoff-1', text: 'hello' })

  // Wait until waitForHandoffSettlement arms its fallback interval AND runs at least one 150ms fallback tick.
  const deadline = Date.now() + 2000
  while (handoffIntervals.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(handoffIntervals, [150], `expected 150ms fallback poll interval, got ${JSON.stringify(handoffIntervals)}`)
  await new Promise(resolve => setTimeout(resolve, 180))

  // Across tryConfirmReplacements, handoffInFlight, initial check, and a 150ms poll tick,
  // the 400 unchanged events on s-new must have been replayed ONCE (400 reads), not re-scanned on every check.
  assert.equal(replacementTypeReads, 400, `expected 400 cached replay reads, got ${replacementTypeReads}`)

  // Append 1 user/message event on s-new and emit session/event -> immediate wakeup + O(1) incremental advance!
  // Track deliveredEv separately from the 400 prior events (other runtime session/event listeners inspect deliveredEv.type).
  let newEventTypeReads = 0
  const deliveredEv = makeTrackedEvent(
    { seq: 401, type: 'user/message', data: { id: 'm-new', source: { rpcId: 'req-handoff-1' } } },
    () => { newEventTypeReads += 1 },
  )
  replacementEvents.push(deliveredEv)
  switching = false
  const wakeAt = Date.now()
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener(newSession, deliveredEv)
  }

  const res = await sendPromise
  const wakeMs = Date.now() - wakeAt
  assert.deepEqual(res, { ok: true, value: true })
  assert.ok(wakeMs < 120, `session/event must wake waitForHandoffSettlement immediately, took ${wakeMs}ms`)
  // ZERO re-reads of the 400 prior events — only the newly appended event was replayed incrementally!
  assert.equal(replacementTypeReads, 400, `expected 0 re-reads of prior 400 events, got ${replacementTypeReads}`)
  assert.ok(newEventTypeReads >= 1, 'newly appended event must be replayed')

  // Verify cache invalidates cleanly when events shrink (tail removed):
  // remove deliveredEv so req-handoff-1 is no longer a user/message, then mark s-new superseded
  // and verify a fresh send with the same requestId triggers a clean rebuild and fails closed.
  replacementEvents.pop()
  rt.chatOwners.delete('s-new')
  rt.chatOwners.set('s-third', 'b1')
  rt.pastOwners.set('s-new', { botId: 'b1' })
  rt.state.bots.b1.sessionId = 's-third'
  admittedSid = 's-new'
  rt.confirmSessionFlushed = async () => true
  rt.sendConfirmWaitMs = 120
  const afterPop = await rt.channelCall('send', { sessionId: 'b1', requestId: 'req-handoff-1', text: 'hello' })
  delete rt.sendConfirmWaitMs
  assert.equal(afterPop.ok, false, 'shrunk snapshotEvents must invalidate cached user/message evidence')
  assert.equal(replacementTypeReads, 400, 'shrunk snapshotEvents must rebuild once (400 reads) and reuse cache thereafter')

  // Verify large `inserted` splices (>150k items) do not overflow the JS call stack (`...inserted` spread).
  // Keep admittedSid on retired s-old so confirmLiveCandidate strictly gates on sessionRequestState('s-big', ...).
  const bigInserted = Array.from({ length: 150_000 }, (_, i) => ({
    id: i === 123_456 ? 'req-huge-mid' : `filler-${i}`,
  }))
  const bigEvents = [
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } },
    { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 1, removedCount: 1, inserted: bigInserted } },
    { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
  ]
  const bigSession = { id: 's-big', snapshotEvents: () => [...bigEvents] }
  agents.set('s-big', { id: 's-big', status: 'idle', session: bigSession, inbox: { nextStep: [], nextTurn: [] } })
  rt.chatOwners.delete('s-third')
  rt.chatOwners.set('s-big', 'b1')
  rt.state.bots.b1.sessionId = 's-big'
  admittedSid = 's-old'
  rt.confirmSessionFlushed = async (sid) => sid === 's-big'
  rt.sendConfirmWaitMs = 40
  const hugeHit = await rt.channelCall('send', { sessionId: 'b1', requestId: 'req-huge-mid', text: 'hello' })
  assert.deepEqual(hugeHit, { ok: true, value: true })
  const tailPreserved = await rt.channelCall('send', { sessionId: 'b1', requestId: 'c', text: 'hello' })
  assert.deepEqual(tailPreserved, { ok: true, value: true })
  const splicedOut = await rt.channelCall('send', { sessionId: 'b1', requestId: 'b', text: 'hello' })
  assert.equal(splicedOut.ok, false, 'replaced item must be removed during large mid-array splice')
  const canceledHead = await rt.channelCall('send', { sessionId: 'b1', requestId: 'a', text: 'hello' })
  assert.equal(canceledHead.ok, false, 'canceled head item must not remain pending')

  // Verify an error mid-incremental-replay evicts the half-mutated cache entry so the next replay rebuilds cleanly.
  const errEvents = [
    { seq: 1, type: 'assistant/text', data: { text: 'warmup' } },
  ]
  const errSession = { id: 's-err', snapshotEvents: () => [...errEvents] }
  agents.set('s-err', { id: 's-err', status: 'idle', session: errSession, inbox: { nextStep: [], nextTurn: [] } })
  rt.chatOwners.delete('s-big')
  rt.chatOwners.set('s-err', 'b1')
  rt.state.bots.b1.sessionId = 's-err'
  admittedSid = 's-old'
  rt.confirmSessionFlushed = async (sid) => sid === 's-err'
  rt.sendConfirmWaitMs = 20
  // Warm cache at len = 1.
  const warmErr = await rt.channelCall('send', { sessionId: 'b1', requestId: 'req-err-evict', text: 'hello' })
  assert.equal(warmErr.ok, false)

  // Append seq 2 (pushes req-err-evict into pending) and seq 3 (throws on first read, then cancels req-err-evict).
  // Without cache eviction on throw, seq 2 would be replayed a second time onto the corrupted pending queue,
  // leaving a phantom duplicate after seq 3 removes only 1 item (which would falsely return ok: true!).
  let throwOnce = true
  const flakyEvent = {
    seq: 3,
    data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    get type() {
      if (throwOnce) {
        throwOnce = false
        throw new Error('transient replay boom')
      }
      return 'agent/inbox/spliced'
    },
  }
  errEvents.push(
    { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'req-err-evict' }] } },
    flakyEvent,
  )
  const errCall = await rt.channelCall('send', { sessionId: 'b1', requestId: 'req-err-evict', text: 'hello' })
  assert.equal(errCall.ok, false)
  assert.match(String(errCall.error?.message ?? errCall.error ?? ''), /transient replay boom/)

  const afterErr = await rt.channelCall('send', { sessionId: 'b1', requestId: 'req-err-evict', text: 'hello' })
  assert.equal(
    afterErr.ok,
    false,
    'evicted cache must rebuild cleanly from 0 so seq 2 is not replayed twice into pending inbox',
  )
  // Positive control: a real pending item appended after recovery is still confirmed on s-err.
  errEvents.push({ seq: 4, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'req-err-recovered' }] } })
  const recovered = await rt.channelCall('send', { sessionId: 'b1', requestId: 'req-err-recovered', text: 'hello' })
  delete rt.sendConfirmWaitMs
  assert.deepEqual(recovered, { ok: true, value: true })
})

test('handoffs: result file tracking maps stay bounded at 1024 while pinning actively staged files', async (t) => {
  const home = makeHome('handoff-bounds')
  const db = openCoordinationDb({ home })
  const rt = {
    home,
    coordDb: db,
    state: {},
    botOf: () => undefined,
    readOnly: () => undefined,
    warn() {},
    save: async () => {},
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const body = `BODY-${'Z'.repeat(2500)}`
  const body2 = `BODY2-${'Y'.repeat(2500)}`

  // 1) Stage one active work and keep its staged ref open across 1,100 subsequent result writes.
  let activeGen
  const activeRef = await rt.keepResultAsync('w-pinned', body, {
    stage: true,
    onStaged: (gen) => { activeGen = gen },
  })
  assert.equal(activeRef, 'w-pinned.txt')
  assert.equal(activeGen, 1)

  // 2) Also write an inactive file before the 1,100 writes so it gets evicted from publishedFileGen.
  // Skip per-file kernel fsync only during this 1,100-file temp-dir LRU stress loop so CI stays fast.
  const origWriteFileSync = fs.writeFileSync
  const patchWrite = t.mock.method(fs, 'writeFileSync', (path, data, opts) => {
    if (opts && typeof opts === 'object' && opts.flush === true) {
      return origWriteFileSync(path, data, { ...opts, flush: false })
    }
    return origWriteFileSync(path, data, opts)
  })
  const patchFsync = t.mock.method(fs, 'fsyncSync', () => {})
  syncBuiltinESMExports()
  t.after(() => {
    patchWrite.mock.restore()
    patchFsync.mock.restore()
    syncBuiltinESMExports()
  })

  const oldRef = rt.keepResultFile('w-evictable', body)
  assert.equal(oldRef, 'w-evictable.txt')

  for (let i = 0; i < 1100; i += 1) {
    assert.equal(rt.keepResultFile(`w-bulk-${i}`, body), `w-bulk-${i}.txt`)
  }

  // Active staged file was NOT evicted: ensureStagedResultFile matches expectedGen without rewriting disk.
  const ensuredActive = rt.ensureStagedResultFile('w-pinned', activeRef, body2, { expectedGen: activeGen })
  assert.deepEqual(ensuredActive, { ref: activeRef, gen: activeGen })
  assert.equal(readFileSync(join(home, 'handoff-results', activeRef), 'utf8'), body)
  rt.commitStagedResultFile('w-pinned', activeRef, body, { expectedGen: activeGen })

  // Evicted inactive file is no longer in publishedFileGen (currentGen === 0 !== oldGen), so ensureStagedResultFile
  // republishes body2 to disk with a strictly monotonic generation (> 1, never ABA reset back to 1).
  const ensuredEvicted = rt.ensureStagedResultFile('w-evictable', oldRef, body2, { expectedGen: 2 })
  assert.equal(ensuredEvicted.ref, oldRef)
  assert.ok(
    ensuredEvicted.gen > 1100,
    `expected monotonic publishedFileGen > 1100 after eviction (no ABA reset to 1), got ${ensuredEvicted.gen}`,
  )
  assert.equal(readFileSync(join(home, 'handoff-results', oldRef), 'utf8'), body2)
})

test('handoffs: commitStagedResultFile and discardStagedResultFile do not self-evict pinned entries when >1024 inactive entries exist', async (t) => {
  const home = makeHome('handoff-self-evict')
  const db = openCoordinationDb({ home })
  const rt = {
    home,
    coordDb: db,
    state: {},
    botOf: () => undefined,
    readOnly: () => undefined,
    warn() {},
    save: async () => {},
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const commitBody = `COMMIT-PINNED-${'C'.repeat(2500)}`
  const discardBody = `DISCARD-PINNED-${'D'.repeat(2500)}`

  // Stage two works FIRST so both sit at the oldest (head) positions of publishedFileGen and resultFileGen.
  let commitGen
  const commitRef = await rt.keepResultAsync('w-commit-pinned', commitBody, {
    stage: true,
    onStaged: (gen) => { commitGen = gen },
  })
  assert.equal(commitRef, 'w-commit-pinned.txt')
  assert.ok(Number.isInteger(commitGen) && commitGen >= 1)

  const discardRef = await rt.keepResultAsync('w-discard-pinned', discardBody, { stage: true })
  assert.equal(discardRef, 'w-discard-pinned.txt')
  assert.equal(existsSync(join(home, 'handoff-results', discardRef)), true)

  // Fill >1024 inactive entries while skipping kernel fsync in the temp-dir stress loop.
  const origWriteFileSync = fs.writeFileSync
  const patchWrite = t.mock.method(fs, 'writeFileSync', (path, data, opts) => {
    if (opts && typeof opts === 'object' && opts.flush === true) {
      return origWriteFileSync(path, data, { ...opts, flush: false })
    }
    return origWriteFileSync(path, data, opts)
  })
  const patchFsync = t.mock.method(fs, 'fsyncSync', () => {})
  syncBuiltinESMExports()
  t.after(() => {
    patchWrite.mock.restore()
    patchFsync.mock.restore()
    syncBuiltinESMExports()
  })

  for (let i = 0; i < 1100; i += 1) {
    assert.equal(rt.keepResultFile(`w-fill-${i}`, commitBody), `w-fill-${i}.txt`)
  }

  // 1) commitStagedResultFile must NOT self-evict `w-commit-pinned.txt` before checking `expectedGen`:
  //    setWhole('w-commit-pinned', commitBody) must run so answerText returns the full body even after disk removal.
  const { work: parentWork } = db.createWork({
    workId: 'w-parent-check',
    kind: 'task',
    botId: 'chief',
    title: 'Parent',
    meta: {
      legacyResults: [{
        id: 'w-commit-pinned',
        name: 'Helper',
        resultRef: commitRef,
        resultSummary: 'SHORT-SUMMARY',
        length: commitBody.length,
      }],
    },
  })
  rt.commitStagedResultFile('w-commit-pinned', commitRef, commitBody, { expectedGen: commitGen })
  rmSync(join(home, 'handoff-results', commitRef), { force: true })
  const answer = rt.answerText(parentWork.workId, 'ok', 'Chief')
  assert.ok(
    answer.includes(commitBody),
    'commitStagedResultFile must validate expectedGen before pruning and cache full body in whole',
  )

  // 2) discardStagedResultFile must NOT self-evict `w-discard-pinned.txt` from resultFileGen before enqueueResultFileOp:
  //    the queued discard op must match `gen`, return true, and unlink the orphan file on disk.
  const discarded = await rt.discardStagedResultFile('w-discard-pinned', discardRef)
  assert.equal(discarded, true, 'discardStagedResultFile must unlink staged file even with >1024 inactive entries')
  assert.equal(
    existsSync(join(home, 'handoff-results', discardRef)),
    false,
    'discarded staged file must be removed from disk',
  )
})

test('chat-index: forgetGen still guards in-flight catchUp races and does not accumulate for idle forgotten sessions', async (t) => {
  const home = makeHome('chat-index-forget')
  const ctx = fakeContext()
  let releasePage
  const pageEntered = new Promise((resolve) => {
    ctx.sessionController = {
      page: async ({ address }) => {
        if (address.sessionId === 's-race') {
          resolve()
          await new Promise(done => { releasePage = done })
          return {
            records: [
              { event: { seq: 0, time: 1000, type: 'user/message', data: { content: [{ type: 'text', text: 'run probe' }] } } },
              { event: { seq: 1, time: 1001, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: { command: 'echo ok' } } } },
              { event: { seq: 2, time: 1002, type: 'tool/result', data: { message: { toolCallId: 'c1', toolName: 'bash', ok: true, content: [{ type: 'text', text: 'needle-tool-output' }] } } } },
            ],
            hasMore: false,
          }
        }
        return { records: [], hasMore: false }
      },
    }
  })

  const bot = { id: 'b1', name: 'Alpha', sessionId: 's-race', createdAt: 1000 }
  const rt = {
    ctx,
    home,
    state: { bots: { b1: bot }, rooms: {} },
    botOf: id => (id === 'b1' ? bot : undefined),
    isBotSession: sid => sid === 's-race',
    partsOf: () => [{ sessionId: 's-race', number: 1, startedAt: 1000 }],
    partsOfThread: () => [{ sessionId: 's-race', number: 1, startedAt: 1000 }],
    historyEntry: (ev) => (ev.type === 'user/message' ? { who: 'user', text: 'run probe', keepAnswers: true } : undefined),
    clock: () => '12:00',
    warn() {},
  }
  installChatIndex(rt)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Start catchUp on s-race, pause mid-read, then call forgetChatIndexSession('s-race') concurrently.
  assert.deepEqual(rt.chatIndexStats(), { sessionOps: 0, forgetGen: 0 })
  const searchPromise = rt.searchOwnChat('b1', 'probe')
  await pageEntered
  assert.equal(rt.chatIndexStats().sessionOps, 1)
  assert.equal(rt.chatIndexStats().forgetGen, 0)
  rt.forgetChatIndexSession('s-race')
  assert.equal(rt.chatIndexStats().forgetGen, 1, 'forgetGen must track active in-flight session')
  releasePage()
  await searchPromise
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    rt.chatIndexStats(),
    { sessionOps: 0, forgetGen: 0 },
    'sessionOps and forgetGen must return to 0 after in-flight catchUp settles',
  )

  // Because forgetChatIndexSession ran while catchUp was reading, catchUp skipped syncing stale tool rows.
  // Subsequent tool recall/search rebuilds tool outputs cleanly once the in-flight op has drained and cleared forgetGen.
  ctx.sessionController.page = async () => ({
    records: [
      { event: { seq: 0, time: 1000, type: 'user/message', data: { content: [{ type: 'text', text: 'run probe' }] } } },
      { event: { seq: 1, time: 1001, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: { command: 'echo ok' } } } },
      { event: { seq: 2, time: 1002, type: 'tool/result', data: { message: { toolCallId: 'c1', toolName: 'bash', ok: true, content: [{ type: 'text', text: 'rebuilt-needle' }] } } } },
    ],
    hasMore: false,
  })
  const rebuilt = await rt.recallToolOutput('b1', 'c1')
  assert.equal(rebuilt.found, true)
  assert.match(rebuilt.text, /rebuilt-needle/)

  // Idle forget calls on many archived sessions must NOT allocate or retain any forgetGen entries.
  for (let i = 0; i < 1000; i += 1) rt.forgetChatIndexSession(`archived-session-${i}`)
  assert.deepEqual(
    rt.chatIndexStats(),
    { sessionOps: 0, forgetGen: 0 },
    'idle forgetChatIndexSession calls must leave forgetGen strictly at 0',
  )
})

test('computer/index: appRevokeEpochs is bounded fail-closed via per-bot evicted floor and cleaned on bot delete', async (t) => {
  const home = makeHome('computer-bounds')
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: '', instructions: '', createdAt: 2, computer: { level: 'foreground' } },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memory: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-bounds' }, async () => ({
    windows: [
      { pid: 60, name: 'Notes', path: '/Applications/Notes.app' },
      { pid: 61, name: 'Calculator', path: '/Applications/Calculator.app' },
    ],
  }))

  // Open an ask for Notes (captures openRevokeEpochs before revoke).
  const oldAskPending = gate(
    { name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId: 'c-old-revoke' },
    async () => 'allowed',
  )
  await new Promise(resolve => setImmediate(resolve))
  const oldAsk = Object.values(rt.computerLive().asks).find(item => item.callId === 'c-old-revoke')
  assert.ok(oldAsk)

  // Revoke Notes, then revoke 2,100 other distinct app keys so Notes' entry is evicted from appRevokeEpochs.
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' })
  for (let i = 0; i < 2100; i += 1) {
    await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: `app-evict-${i}` })
  }

  // The old ask was captured BEFORE the evicted revoke -> answering 'always' MUST STILL fail closed
  // (never granting Notes and denying the pending call via the per-bot evicted epoch floor)!
  assert.equal(await rt.computerEndpoint('app-answer', { id: oldAsk.id, answer: 'always' }), true)
  const oldOutcome = await oldAskPending
  assert.equal(oldOutcome.kind, 'deny')
  assert.match(oldOutcome.reason, /revoked|stopped/i)
  assert.equal(rt.botOf('w1').computer?.apps?.['/Applications/Notes.app'], undefined)

  // A fresh ask started AFTER the evictions MUST succeed (evicted floor <= fresh captured.at).
  const freshAskPending = gate(
    { name: 'cua_driver_native__click', arguments: { pid: 61 }, agent: { id: 'w1' }, callId: 'c-fresh-ok' },
    async () => 'allowed',
  )
  await new Promise(resolve => setImmediate(resolve))
  const freshAsk = Object.values(rt.computerLive().asks).find(item => item.callId === 'c-fresh-ok')
  assert.ok(freshAsk)
  assert.equal(await rt.computerEndpoint('app-answer', { id: freshAsk.id, answer: 'always' }), true)
  assert.equal(await freshAskPending, 'allowed')

  // Deleting the bot cleans all per-bot epoch maps and appRevokeEpochs cleanly.
  await rt.channelCall('delete-bot', { id: 'w1' })
  assert.equal(rt.botOf('w1'), undefined)
})

test('computer/index: cross-bot appRevokeEpochs eviction does not falsely revoke another bot\'s fresh ask', async (t) => {
  const home = makeHome('computer-cross-bot')
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: '', instructions: '', createdAt: 2, computer: { level: 'foreground' } },
      w2: { id: 'w2', sessionId: 'w2', name: 'Runner', role: '', instructions: '', createdAt: 3, computer: { level: 'foreground' } },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memory: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')

  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-cross' }, async () => ({
    windows: [{ pid: 70, name: 'Notes', path: '/Applications/Notes.app' }],
  }))

  // 1) w1 revokes Notes (recording a non-zero epoch for w1\0/Applications/Notes.app).
  await rt.computerEndpoint('revoke-app', { botId: 'w1', appKey: '/Applications/Notes.app' })

  // 2) w1 opens a FRESH ask for Notes (captures seen['/Applications/Notes.app'] > 0 and at >= revoke epoch).
  const freshAskPending = gate(
    { name: 'cua_driver_native__click', arguments: { pid: 70 }, agent: { id: 'w1' }, callId: 'c-cross-fresh' },
    async () => 'allowed',
  )
  await new Promise(resolve => setImmediate(resolve))
  const freshAsk = Object.values(rt.computerLive().asks).find(item => item.callId === 'c-cross-fresh')
  assert.ok(freshAsk)

  // 3) w2 revokes 2,100 apps, evicting w1\0/Applications/Notes.app from shared appRevokeEpochs.
  for (let i = 0; i < 2100; i += 1) {
    await rt.computerEndpoint('revoke-app', { botId: 'w2', appKey: `w2-app-${i}` })
  }

  // 4) w1 answers 'always': MUST return 'allowed' (eviction to 0 must NOT look like a new revoke!).
  assert.equal(await rt.computerEndpoint('app-answer', { id: freshAsk.id, answer: 'always' }), true)
  assert.equal(await freshAskPending, 'allowed')
})

test('im/index: serializedConnectionOp serializes concurrent ops and recovers cleanly after rejection without leaking chains', async (t) => {
  const home = makeHome('im-ops')
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Helper', role: 'Dev', sessionId: 'b2', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const origAdapter = adapters.telegram
  const events = []
  let releaseFirstSave
  let holdNextSave = false
  adapters.telegram = {
    id: 'telegram',
    async check() { return { account: { id: 'tg1', name: '@tg1' } } },
    connect(_fields, _env, handlers) {
      handlers.onStatus({ state: 'ready', account: { id: 'tg1', name: '@tg1' } })
      return { send: async () => ({ messageId: '1' }), stop() {} }
    },
  }
  t.after(() => { adapters.telegram = origAdapter })

  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memory: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  const added = await rt.channelCall('im-add', {
    platform: 'telegram',
    botId: 'b1',
    fields: { token: '123456:fake-token-value' },
  })
  assert.equal(added.ok, true)
  const connId = added.value.id

  // Hold the first im-update during rt.save() while a second im-update arrives for the same connection.
  const origSave = rt.save
  const firstEntered = Promise.withResolvers()
  rt.save = async (...args) => {
    if (holdNextSave) {
      holdNextSave = false
      events.push('op1-save-start')
      firstEntered.resolve()
      await new Promise(resolve => { releaseFirstSave = resolve })
      events.push('op1-save-end')
    }
    return origSave(...args)
  }

  holdNextSave = true
  const op1 = rt.channelCall('im-update', { id: connId, botId: 'b2' })
  await firstEntered.promise
  const op2 = rt.channelCall('im-update', { id: connId, enabled: false }).then((res) => {
    events.push('op2-done')
    return res
  })

  // Give op2 a turn on the event loop; it must remain queued behind op1.
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(events, ['op1-save-start'])
  assert.equal(rt.imStats().connectionOps, 1, 'in-flight connection ops must be tracked in connectionOps')
  releaseFirstSave()

  const [r1, r2] = await Promise.all([op1, op2])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.deepEqual(events, ['op1-save-start', 'op1-save-end', 'op2-done'])
  assert.equal(r2.value.botId, 'b2')
  assert.equal(r2.value.enabled, false)
  assert.equal(rt.imStats().connectionOps, 0, 'connectionOps must drain back to 0 after successful im-update')

  // A rejected im-update cleans up its connectionOps tail so a subsequent update still succeeds.
  const bad = await rt.channelCall('im-update', { id: connId, botId: 'nonexistent-bot' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bad.ok, false)
  assert.equal(rt.imStats().connectionOps, 0, 'connectionOps must drain back to 0 after rejected im-update')
  const afterBad = await rt.channelCall('im-update', { id: connId, enabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(afterBad.ok, true)
  assert.equal(afterBad.value.enabled, true)
  assert.equal(rt.imStats().connectionOps, 0, 'connectionOps must drain back to 0 after follow-up im-update')

  // Removal also settles cleanly and leaves connectionOps empty.
  const removed = await rt.channelCall('im-remove', { id: connId })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(removed.ok, true)
  assert.equal(rt.imStats().connectionOps, 0, 'connectionOps must drain back to 0 after im-remove')
})
