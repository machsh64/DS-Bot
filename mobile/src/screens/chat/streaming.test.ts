import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createStreamingStore,
  feedStreamingStores,
  hasStreamingStore,
  streamingStoreCount,
  streamingStoreFor,
} from './streaming-store.ts'

test('hello clears all attempts before the replay rebuilds them', () => {
  const store = createStreamingStore('s1')
  const emit = (data: Record<string, unknown>) => store.feed('stream', { sessionId: 's1', attemptId: 'a1', ...data })
  emit({ phase: 'start' })
  emit({ text: 'Before' })
  assert.equal(store.getSnapshot(), 'Before')
  store.feed('hello', {})
  assert.equal(store.getSnapshot(), '')
  assert.equal(store.getActive(), false)
  emit({ phase: 'start' })
  emit({ text: 'BeforeGap' })
  emit({ text: 'After' })
  assert.equal(store.getSnapshot(), 'BeforeGapAfter')
  store.feed('hello', {})
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', text: 'New reply' })
  assert.equal(store.getSnapshot(), 'New reply')
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', phase: 'end' })
  assert.equal(store.getSnapshot(), '')
  store.feed('stream', { sessionId: 'other', text: 'ignored' })
  assert.equal(store.getSnapshot(), '')
})

test('drops an attempt whose end was lost with the link, then follows the new one', () => {
  const store = createStreamingStore('s1')
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: '如果想' })
  assert.equal(store.getSnapshot(), '如果想')
  assert.equal(store.getActive(), true)
  // The reply is saved while the phone's link is down, so its `end` never arrives: the new
  // connection says hello, and what the old link left behind goes.
  store.feed('hello', { boot: 'second' } as never)
  assert.equal(store.getSnapshot(), '')
  assert.equal(store.getActive(), false)
  // A turn still streaming on the new connection builds its bubble again and ends clean.
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', text: '接着写' })
  assert.equal(store.getSnapshot(), '接着写')
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', phase: 'end' })
  assert.equal(store.getSnapshot(), '')
  assert.equal(store.getActive(), false)
})

test('shared stores survive a chat remount, fan in every session, and reset on hello', () => {
  const first = streamingStoreFor('shared-one')
  feedStreamingStores('stream', { sessionId: 'shared-one', attemptId: 'a1', phase: 'start' })
  feedStreamingStores('stream', { sessionId: 'shared-one', attemptId: 'a1', text: 'Before' })
  assert.equal(first.getSnapshot(), 'Before')
  // Leaving the chat mid-turn remounts the row against the same shared session state, and
  // later frames still append to the text it already had across both handles.
  const remounted = streamingStoreFor('shared-one')
  assert.equal(remounted.getSnapshot(), 'Before')
  feedStreamingStores('stream', { sessionId: 'shared-one', attemptId: 'a1', text: 'After' })
  assert.equal(first.getSnapshot(), 'BeforeAfter')
  assert.equal(remounted.getSnapshot(), 'BeforeAfter')

  // One mounted chat feeds the registry for every session, not only the one on screen.
  feedStreamingStores('stream', { sessionId: 'shared-two', attemptId: 'a1', phase: 'start' })
  feedStreamingStores('stream', { sessionId: 'shared-two', attemptId: 'a1', text: 'Other' })
  assert.equal(streamingStoreFor('shared-two').getSnapshot(), 'Other')

  feedStreamingStores('hello', {})
  assert.equal(streamingStoreFor('shared-one').getSnapshot(), '')
  assert.equal(streamingStoreFor('shared-two').getSnapshot(), '')
  feedStreamingStores('stream', { sessionId: 'shared-one', attemptId: 'a2', phase: 'start' })
  feedStreamingStores('stream', { sessionId: 'shared-one', attemptId: 'a2', text: 'Replayed' })
  assert.equal(streamingStoreFor('shared-one').getSnapshot(), 'Replayed')
  assert.equal(streamingStoreFor('shared-two').getSnapshot(), '')

  feedStreamingStores('stream', { sessionId: 'shared-one', text: 'missing attempt' })
  feedStreamingStores('stream', { attemptId: 'a3', text: 'missing session' })
  assert.equal(streamingStoreFor('shared-one').getSnapshot(), 'Replayed')
})

test('several attempts join as separate reply parts, dropped ones leave', () => {
  const store = createStreamingStore('s1')
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: 'one' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', text: 'two' })
  assert.equal(store.getSnapshot(), 'one\n\ntwo')
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'end' })
  assert.equal(store.getSnapshot(), 'two')
})

test('the active channel flips only empty-to-non-empty and rapid token bursts coalesce per animation frame', (t) => {
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame
  let nextRafId = 1
  const rafQueue = new Map<number, FrameRequestCallback>()
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id: number | null | undefined) => {
    if (typeof id === 'number') rafQueue.delete(id)
  }
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancelRaf
  })

  const store = createStreamingStore('s1')
  let activeFlips = 0
  let textPushes = 0
  const snapshots: string[] = []
  store.subscribeActive(() => { activeFlips += 1 })
  store.subscribeText(() => {
    textPushes += 1
    snapshots.push(store.getSnapshot())
  })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  assert.equal(activeFlips, 0)
  assert.equal(textPushes, 0)
  assert.equal(store.getActive(), false)

  for (let i = 0; i < 500; i += 1) store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: `t${i}` })
  // First non-empty token flushes immediately so the bubble appears with zero frame delay;
  // the remaining 499 tokens in the same frame coalesce into a single scheduled rAF flush.
  assert.equal(activeFlips, 1)
  assert.equal(textPushes, 1)
  assert.equal(snapshots[0], 't0')
  assert.equal(rafQueue.size, 1)
  assert.equal(store.getActive(), true)

  // Firing the single animation frame delivers all 500 accumulated tokens in one notification.
  const [[id, cb]] = [...rafQueue.entries()]
  rafQueue.delete(id)
  cb(16)
  assert.equal(textPushes, 2)
  assert.ok(snapshots[1].startsWith('t0t1') && snapshots[1].endsWith('t499'))

  // Phase end flushes immediately without waiting for another animation frame.
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: '!' })
  assert.equal(rafQueue.size, 1)
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'end' })
  assert.equal(rafQueue.size, 0)
  assert.equal(activeFlips, 2)
  assert.equal(textPushes, 3)
  assert.equal(snapshots[2], '')
  assert.equal(store.getActive(), false)
})

test('streaming store flushes coalesced tokens via fallback timer when requestAnimationFrame is unavailable', async (t) => {
  const origRaf = globalThis.requestAnimationFrame
  ;(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = undefined
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf
  })

  const store = createStreamingStore('s-timer')
  const seen: string[] = []
  const off = store.subscribeText(() => seen.push(store.getSnapshot()))
  t.after(off)

  store.feed('stream', { sessionId: 's-timer', attemptId: 'a1', text: 'first' })
  assert.deepEqual(seen, ['first'])
  store.feed('stream', { sessionId: 's-timer', attemptId: 'a1', text: ' second' })
  store.feed('stream', { sessionId: 's-timer', attemptId: 'a1', text: ' third' })
  assert.deepEqual(seen, ['first'])

  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(seen, ['first', 'first second third'])
  store.clear()
  assert.deepEqual(seen, ['first', 'first second third', ''])
})

test('start, end, clear, and hello flush pending coalesced text immediately', (t) => {
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame
  let nextRafId = 1
  const rafQueue = new Map<number, FrameRequestCallback>()
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id: number | null | undefined) => {
    if (typeof id === 'number') rafQueue.delete(id)
  }
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancelRaf
  })

  const store = createStreamingStore('s-flush')
  const seen: string[] = []
  const off = store.subscribeText(() => seen.push(store.getSnapshot()))
  t.after(off)

  // First token flushes immediately; second schedules rAF.
  store.feed('stream', { sessionId: 's-flush', attemptId: 'a1', text: 'A' })
  store.feed('stream', { sessionId: 's-flush', attemptId: 'a1', text: 'B' })
  assert.deepEqual(seen, ['A'])
  assert.equal(rafQueue.size, 1)

  // A second attempt's `start` flushes pending text immediately.
  store.feed('stream', { sessionId: 's-flush', attemptId: 'a2', phase: 'start' })
  assert.deepEqual(seen, ['A', 'AB'])
  assert.equal(rafQueue.size, 0)

  // Pending text on a2 flushes immediately when a1 ends.
  store.feed('stream', { sessionId: 's-flush', attemptId: 'a2', text: 'C' })
  assert.equal(rafQueue.size, 1)
  store.feed('stream', { sessionId: 's-flush', attemptId: 'a1', phase: 'end' })
  assert.deepEqual(seen, ['A', 'AB', 'C'])
  assert.equal(rafQueue.size, 0)

  // Pending text flushes immediately on `clear()`.
  store.feed('stream', { sessionId: 's-flush', attemptId: 'a2', text: 'D' })
  assert.equal(rafQueue.size, 1)
  store.clear()
  assert.deepEqual(seen, ['A', 'AB', 'C', ''])
  assert.equal(rafQueue.size, 0)

  // Pending text flushes immediately on `hello`.
  store.feed('stream', { sessionId: 's-flush', attemptId: 'a3', text: 'X' })
  store.feed('stream', { sessionId: 's-flush', attemptId: 'a3', text: 'Y' })
  assert.equal(rafQueue.size, 1)
  store.feed('hello')
  assert.deepEqual(seen, ['A', 'AB', 'C', '', 'X', ''])
  assert.equal(rafQueue.size, 0)
})

test('shared stores prune idle zero-listener sessions on unsubscribe, end, clear, and hello', () => {
  // Clean up any leftover stores from earlier tests.
  feedStreamingStores('hello')
  assert.equal(streamingStoreCount(), 0)

  // Visiting 100 idle chats and leaving them must not accumulate stores.
  for (let i = 0; i < 100; i += 1) {
    const sid = `visited-${i}`
    const store = streamingStoreFor(sid)
    assert.equal(hasStreamingStore(sid), false)
    const offActive = store.subscribeActive(() => {})
    const offText = store.subscribeText(() => {})
    assert.equal(hasStreamingStore(sid), true)
    offText()
    offActive()
    assert.equal(hasStreamingStore(sid), false)
  }
  assert.equal(streamingStoreCount(), 0)

  // Unsolicited `end` or empty non-start frame for an unknown session never allocates a store.
  feedStreamingStores('stream', { sessionId: 'ghost', attemptId: 'a1', phase: 'end' })
  feedStreamingStores('stream', { sessionId: 'ghost', attemptId: 'a1', text: '' })
  assert.equal(hasStreamingStore('ghost'), false)
  assert.equal(streamingStoreCount(), 0)

  // An active stream survives leaving the chat (0 listeners) so returning reads accumulated text,
  // and is pruned as soon as its `end` arrives.
  const activeStore = streamingStoreFor('live-session')
  const off = activeStore.subscribeActive(() => {})
  feedStreamingStores('stream', { sessionId: 'live-session', attemptId: 'a1', phase: 'start' })
  feedStreamingStores('stream', { sessionId: 'live-session', attemptId: 'a1', text: 'still streaming' })
  off()
  assert.equal(hasStreamingStore('live-session'), true)
  feedStreamingStores('stream', { sessionId: 'live-session', attemptId: 'a1', text: ' more' })
  assert.equal(streamingStoreFor('live-session').getSnapshot(), 'still streaming more')
  feedStreamingStores('stream', { sessionId: 'live-session', attemptId: 'a1', phase: 'end' })
  assert.equal(hasStreamingStore('live-session'), false)
  assert.equal(streamingStoreCount(), 0)

  // A started attempt with no tokens yet is not pruned on unsubscribe before `end`, and is pruned on `end`.
  const started = streamingStoreFor('started-only')
  const offStarted = started.subscribeActive(() => {})
  feedStreamingStores('stream', { sessionId: 'started-only', attemptId: 'a1', phase: 'start' })
  offStarted()
  assert.equal(hasStreamingStore('started-only'), true)
  feedStreamingStores('stream', { sessionId: 'started-only', attemptId: 'a1', phase: 'end' })
  assert.equal(hasStreamingStore('started-only'), false)

  // `hello` clears and prunes unsubscribed active streams while retaining mounted ones.
  const mounted = streamingStoreFor('mounted-session')
  const offMounted = mounted.subscribeActive(() => {})
  feedStreamingStores('stream', { sessionId: 'bg-session', attemptId: 'a1', text: 'orphan' })
  assert.equal(streamingStoreCount(), 2)
  feedStreamingStores('hello')
  assert.equal(hasStreamingStore('bg-session'), false)
  assert.equal(hasStreamingStore('mounted-session'), true)
  offMounted()
  assert.equal(hasStreamingStore('mounted-session'), false)
  assert.equal(streamingStoreCount(), 0)
})

test('a remounted row reads the whole accumulated text back (virtualization-safe)', () => {
  const store = createStreamingStore('s1')
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: 'the answer so far' })
  // The row unmounts as the user scrolls up…
  const seen: string[] = []
  const unsubscribe = store.subscribeText(() => seen.push(store.getSnapshot()))
  unsubscribe()
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: ' and more' })
  // …and on the way back down a fresh mount reads the full snapshot, nothing lost.
  assert.equal(store.getSnapshot(), 'the answer so far and more')
  assert.deepEqual(seen, [])
})

test('an emptying start/end pair notifies nobody', () => {
  const store = createStreamingStore('s1')
  let activeFlips = 0
  let textPushes = 0
  store.subscribeActive(() => { activeFlips += 1 })
  store.subscribeText(() => { textPushes += 1 })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'end' })
  assert.equal(activeFlips, 0)
  assert.equal(textPushes, 0)
})

test('render-vs-commit hello and stream replacement never orphans a streamingStoreFor handle', (t) => {
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame
  let nextRafId = 1
  const rafQueue = new Map<number, FrameRequestCallback>()
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id: number | null | undefined) => {
    if (typeof id === 'number') rafQueue.delete(id)
  }
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancelRaf
    feedStreamingStores('hello')
  })

  feedStreamingStores('hello')
  assert.equal(streamingStoreCount(), 0)

  // Render phase acquires a handle via useMemo(() => streamingStoreFor('s-race'), [sessionId]).
  const handle = streamingStoreFor('s-race')
  assert.equal(hasStreamingStore('s-race'), false)

  // Before commit subscribes, a reconnect hello + live stream arrives for the same session.
  feedStreamingStores('hello')
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a1', phase: 'start' })
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a1', text: 'live chunk' })

  // Late commit subscribes via useSyncExternalStore on the handle from render.
  let activeEvents = 0
  const textEvents: string[] = []
  const offActive = handle.subscribeActive(() => { activeEvents += 1 })
  const offText = handle.subscribeText(() => { textEvents.push(handle.getSnapshot()) })
  assert.equal(handle.getActive(), true)
  assert.equal(handle.getSnapshot(), 'live chunk')

  // Further streamed chunks must notify the subscribed handle cleanly.
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a1', text: ' + more' })
  for (const [id, cb] of [...rafQueue.entries()]) {
    rafQueue.delete(id)
    cb(16)
  }
  assert.deepEqual(textEvents, ['live chunk + more'])

  // End clears active + text and notifies both subscribers.
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a1', phase: 'end' })
  assert.equal(activeEvents, 1)
  assert.deepEqual(textEvents, ['live chunk + more', ''])
  assert.equal(handle.getActive(), false)
  assert.equal(handle.getSnapshot(), '')

  // A subsequent turn on the same mounted handle notifies both subscribers too.
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a2', phase: 'start' })
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a2', text: 'second turn' })
  assert.equal(activeEvents, 2)
  assert.deepEqual(textEvents, ['live chunk + more', '', 'second turn'])
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a2', phase: 'end' })
  assert.equal(activeEvents, 3)

  // Unsubscribing prunes the now-idle backing store completely.
  offText()
  offActive()
  assert.equal(hasStreamingStore('s-race'), false)
  assert.equal(streamingStoreCount(), 0)

  // Re-subscribing the same handle after idle eviction + fresh stream binds to the new backing store.
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a3', phase: 'start' })
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a3', text: 'rebound' })
  const offActive2 = handle.subscribeActive(() => { activeEvents += 1 })
  const offText2 = handle.subscribeText(() => { textEvents.push(handle.getSnapshot()) })
  assert.equal(handle.getActive(), true)
  assert.equal(handle.getSnapshot(), 'rebound')
  feedStreamingStores('stream', { sessionId: 's-race', attemptId: 'a3', phase: 'end' })
  assert.equal(activeEvents, 4)
  offText2()
  offActive2()
  assert.equal(hasStreamingStore('s-race'), false)
  assert.equal(streamingStoreCount(), 0)
})
