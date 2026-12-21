import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createStreamingStore, feedStreamingStores, streamingStoreFor } from './streaming-store.ts'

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
  // Leaving the chat mid-turn remounts the row against the same store, and later
  // frames still append to the text it already had.
  const remounted = streamingStoreFor('shared-one')
  assert.equal(remounted, first)
  assert.equal(remounted.getSnapshot(), 'Before')
  feedStreamingStores('stream', { sessionId: 'shared-one', attemptId: 'a1', text: 'After' })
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

test('the active channel flips only empty-to-non-empty, never per token', () => {
  const store = createStreamingStore('s1')
  let activeFlips = 0
  let textPushes = 0
  store.subscribeActive(() => { activeFlips += 1 })
  store.subscribeText(() => { textPushes += 1 })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  assert.equal(activeFlips, 0)
  assert.equal(store.getActive(), false)
  for (let i = 0; i < 500; i += 1) store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: `t${i}` })
  // 500 tokens: one active flip, and the text channel — which only the streaming
  // bubble subscribes to — carries every push.
  assert.equal(activeFlips, 1)
  assert.equal(textPushes, 500)
  assert.equal(store.getActive(), true)
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'end' })
  assert.equal(activeFlips, 2)
  assert.equal(store.getActive(), false)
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
