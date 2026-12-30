import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TeamState } from '../connection.ts'
import { createPhotoCache, fillTeamPhotos } from './photos.ts'

const team: TeamState = { revision: 1, bots: [{ id: 'chief', name: 'Chief', avatar: { imageRef: 'bot-ref' } }], rooms: [{ id: 'room', name: 'Team', avatar: { imageRef: 'room-ref' } }] }

test('mobile hydrates Bot and group photos from their content refs', () => {
  const next = fillTeamPhotos(team, null, new Map([['bot-ref', 'bot-image'], ['room-ref', 'room-image']]), () => { assert.fail('cached photo was fetched') })
  assert.equal(next.bots[0].avatar?.image, 'bot-image')
  assert.equal(next.rooms![0].avatar?.image, 'room-image')
  assert.equal(team.rooms![0].avatar?.image, undefined)
})

test('new group refs fetch the room endpoint target and keep the old photo until ready', () => {
  const fetches: unknown[] = []
  const prev: TeamState = { ...team, rooms: [{ ...team.rooms![0], avatar: { image: 'old-image' } }] }
  const next = fillTeamPhotos(team, prev, new Map(), (...args) => { fetches.push(args) })
  assert.deepEqual(fetches, [['chief', 'bot-ref', false], ['room', 'room-ref', true]])
  assert.equal(next.rooms![0].avatar?.image, 'old-image')
  const cleared = { ...team, rooms: [{ id: 'room', name: 'Team' }] }
  assert.equal(fillTeamPhotos(cleared, prev, new Map(), () => {}).rooms![0].avatar, undefined)
})

test('teams without group photos or rooms keep the same state object', () => {
  const plain = { revision: 0, bots: [{ id: 'chief', name: 'Chief' }] }
  assert.equal(fillTeamPhotos(plain, null, new Map(), () => {}), plain)
})

test('createPhotoCache enforces LRU entry count and total character budgets', () => {
  const cache = createPhotoCache(3, 15)
  cache.set('a', '12345')
  cache.set('b', '67890')
  cache.set('c', 'abcde')
  assert.equal(cache.size, 3)
  assert.equal(cache.chars, 15)

  // Touching `a` promotes it to most-recently-used so `b` is evicted first on entry overflow.
  assert.equal(cache.get('a'), '12345')
  cache.set('d', 'fghij')
  assert.equal(cache.size, 3)
  assert.equal(cache.chars, 15)
  assert.equal(cache.has('b'), false)
  assert.equal(cache.has('a'), true)

  // Exceeding the character budget evicts oldest entries until within budget.
  cache.set('e', '1234567890')
  assert.equal(cache.size, 2)
  assert.equal(cache.chars, 15)
  assert.equal(cache.has('c'), false)
  assert.equal(cache.has('a'), false)
  assert.equal(cache.has('d'), true)
  assert.equal(cache.has('e'), true)

  // Updating an existing entry adjusts total character count accurately.
  cache.set('d', 'xx')
  assert.equal(cache.size, 2)
  assert.equal(cache.chars, 12)

  // A single entry larger than maxChars is skipped rather than evicting all healthy cached entries.
  cache.set('huge', 'x'.repeat(25))
  assert.equal(cache.size, 2)
  assert.equal(cache.chars, 12)
  assert.equal(cache.has('huge'), false)
  assert.equal(cache.has('d'), true)
  assert.equal(cache.has('e'), true)

  // Updating an existing key with an oversized payload removes the stale cached entry without evicting peers.
  cache.set('d', 'y'.repeat(25))
  assert.equal(cache.size, 1)
  assert.equal(cache.chars, 10)
  assert.equal(cache.has('d'), false)
  assert.equal(cache.has('e'), true)

  // delete() and clear() maintain accurate size and chars.
  assert.equal(cache.delete('e'), true)
  assert.equal(cache.delete('missing'), false)
  assert.equal(cache.size, 0)
  assert.equal(cache.chars, 0)

  cache.set('k', 'val')
  cache.clear()
  assert.equal(cache.size, 0)
  assert.equal(cache.chars, 0)
})

test('fillTeamPhotos reuses already-hydrated photos from prev when active team exceeds cache budget (no refetch loop)', () => {
  // 4 active avatars (3 bots + 1 room) exceed BOTH maxEntries=2 and maxChars=15.
  const cache = createPhotoCache(2, 15)
  const images: Record<string, string> = {
    'ref-0': 'a'.repeat(8),
    'ref-1': 'b'.repeat(8),
    'ref-2': 'c'.repeat(8),
    'ref-room': 'r'.repeat(20), // single oversized avatar (> maxChars)
  }
  const makeServerTeam = (revision: number): TeamState => ({
    revision,
    bots: [
      { id: 'b0', name: 'Bot 0', avatar: { imageRef: 'ref-0' } },
      { id: 'b1', name: 'Bot 1', avatar: { imageRef: 'ref-1' } },
      { id: 'b2', name: 'Bot 2', avatar: { imageRef: 'ref-2' } },
    ],
    rooms: [
      { id: 'r0', name: 'Room 0', avatar: { imageRef: 'ref-room' } },
    ],
  })

  const fetchCounts = new Map<string, number>()
  const pending: { id: string; ref: string; group: boolean }[] = []
  const inFlight = new Set<string>()
  const fetch = (id: string, ref: string, group: boolean) => {
    if (inFlight.has(ref)) return
    inFlight.add(ref)
    fetchCounts.set(ref, (fetchCounts.get(ref) ?? 0) + 1)
    pending.push({ id, ref, group })
  }

  let current = fillTeamPhotos(makeServerTeam(1), null, cache, fetch)
  assert.equal(pending.length, 4)

  // Resolve each pending avatar one by one (causing cache evictions and skipping oversized `ref-room`).
  // Even if the hydration pass is given the real `fetch` callback (not a no-op), `prev` reuse prevents any refetch.
  while (pending.length > 0) {
    const job = pending.shift()!
    const img = images[job.ref]
    cache.set(job.ref, img)
    const overlay = { get: (key: string) => (key === job.ref ? img : cache.get(key)) }
    current = fillTeamPhotos(current, current, overlay, fetch)
    inFlight.delete(job.ref)
  }

  assert.equal(current.bots[0].avatar?.image, images['ref-0'])
  assert.equal(current.bots[1].avatar?.image, images['ref-1'])
  assert.equal(current.bots[2].avatar?.image, images['ref-2'])
  assert.equal(current.rooms![0].avatar?.image, images['ref-room'])
  assert.equal(cache.has('ref-0'), false, 'ref-0 should have been evicted from bounded cache')
  assert.equal(cache.has('ref-room'), false, 'oversized ref-room should not evict healthy cache entries')
  assert.ok(cache.size >= 1 && cache.chars <= 15)

  // Subsequent state polls carrying only `imageRef` must reuse all displayed photos with ZERO refetches.
  for (let rev = 2; rev <= 5; rev += 1) {
    current = fillTeamPhotos(makeServerTeam(rev), current, cache, fetch)
  }
  assert.equal(pending.length, 0)
  for (const ref of Object.keys(images)) {
    assert.equal(fetchCounts.get(ref), 1, `expected ref ${ref} to be fetched at most once`)
  }
  assert.equal(current.bots[0].avatar?.image, images['ref-0'])
  assert.equal(current.bots[1].avatar?.image, images['ref-1'])
  assert.equal(current.bots[2].avatar?.image, images['ref-2'])
  assert.equal(current.rooms![0].avatar?.image, images['ref-room'])
})

test('fillTeamPhotos keeps stale placeholder distinguishable from hydrated ref so failed updates still retry', () => {
  const cache = createPhotoCache(4, 64)
  cache.set('ref-old', 'old-img')
  const v1: TeamState = { revision: 1, bots: [{ id: 'b1', name: 'Chief', avatar: { imageRef: 'ref-old' } }] }
  const hydratedV1 = fillTeamPhotos(v1, null, cache, () => { assert.fail('unexpected fetch for cached ref-old') })
  assert.equal(hydratedV1.bots[0].avatar?.image, 'old-img')

  // Bot switches to `ref-new` (not in cache): keeps `old-img` as a placeholder and fetches `ref-new`.
  const v2: TeamState = { revision: 2, bots: [{ id: 'b1', name: 'Chief', avatar: { imageRef: 'ref-new' } }] }
  const fetches: string[] = []
  const pendingV2 = fillTeamPhotos(v2, hydratedV1, cache, (_id, ref) => { fetches.push(ref) })
  assert.deepEqual(fetches, ['ref-new'])
  assert.equal(pendingV2.bots[0].avatar?.image, 'old-img')

  // If the first fetch failed, a subsequent poll for `ref-new` MUST still retry instead of treating `old-img` as hydrated for `ref-new`.
  const v3: TeamState = { revision: 3, bots: [{ id: 'b1', name: 'Chief', avatar: { imageRef: 'ref-new' } }] }
  const pendingV3 = fillTeamPhotos(v3, pendingV2, cache, (_id, ref) => { fetches.push(ref) })
  assert.deepEqual(fetches, ['ref-new', 'ref-new'])
  assert.equal(pendingV3.bots[0].avatar?.image, 'old-img')

  // Once `ref-new` actually loads (and even after cache eviction), subsequent polls reuse `new-img` without refetching.
  cache.set('ref-new', 'new-img')
  const hydratedV3 = fillTeamPhotos(pendingV3, pendingV3, cache, (_id, ref) => { fetches.push(ref) })
  assert.equal(hydratedV3.bots[0].avatar?.image, 'new-img')
  cache.clear()
  const v4: TeamState = { revision: 4, bots: [{ id: 'b1', name: 'Chief', avatar: { imageRef: 'ref-new' } }] }
  const reusedV4 = fillTeamPhotos(v4, hydratedV3, cache, (_id, ref) => { fetches.push(ref) })
  assert.deepEqual(fetches, ['ref-new', 'ref-new'])
  assert.equal(reusedV4.bots[0].avatar?.image, 'new-img')
})

test('fillTeamPhotos never mistakes an unconfirmed optimistic upload or null avatar for a hydrated ref', () => {
  const cache = createPhotoCache(4, 64)
  // Simulate an unconfirmed optimistic upload that still carries the old `imageRef` alongside an unsaved `image`,
  // plus a room whose optimistic avatar was cleared to `null`.
  const optimisticPrev: TeamState = {
    revision: 1,
    bots: [{ id: 'b1', name: 'Chief', avatar: { imageRef: 'ref-a', image: 'unsaved-upload' } }],
    rooms: [{ id: 'r1', name: 'Team', avatar: null as unknown as { imageRef?: string; image?: string } }],
  }
  const rollbackState: TeamState = {
    revision: 1,
    bots: [
      { id: 'b1', name: 'Chief', avatar: { imageRef: 'ref-a' } },
      { id: 'b2', name: 'Peer', avatar: { imageRef: 'ref-a' } },
    ],
    rooms: [{ id: 'r1', name: 'Team', avatar: { imageRef: 'ref-room' } }],
  }
  const fetches: [string, string, boolean][] = []
  const next = fillTeamPhotos(rollbackState, optimisticPrev, cache, (id, ref, group) => {
    fetches.push([id, ref, group])
  })
  assert.deepEqual(fetches, [['b1', 'ref-a', false], ['b2', 'ref-a', false], ['r1', 'ref-room', true]])
  // Peer must NEVER inherit the unconfirmed upload from b1.
  assert.equal(next.bots[1].avatar?.image, undefined)
})
