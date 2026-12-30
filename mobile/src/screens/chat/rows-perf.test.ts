import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatItem } from './items.tsx'
import { deepEqual, keepSame } from './rows.ts'

test('deepEqual compares JSON-shaped ChatItem trees accurately without JSON.stringify', () => {
  assert.equal(deepEqual(1, 1), true)
  assert.equal(deepEqual(NaN, NaN), true)
  assert.equal(deepEqual(null, null), true)
  assert.equal(deepEqual(null, {}), false)
  assert.equal(deepEqual([], {}), false)
  assert.equal(deepEqual(new Date(1000), new Date(1000)), true)
  assert.equal(deepEqual(new Date(1000), new Date(2000)), false)

  // Equivalent objects with different key insertion order or omitted undefined fields match.
  assert.equal(
    deepEqual({ a: 1, b: [2, { c: 'x', d: undefined }] }, { b: [2, { c: 'x' }], a: 1 }),
    true,
  )
  assert.equal(
    deepEqual({ a: 1, b: undefined }, { a: 1 }),
    true,
  )
  assert.equal(
    deepEqual({ a: 1 }, { a: 1, b: null }),
    false,
  )
  assert.equal(
    deepEqual([1, 2], [1, 2, 3]),
    false,
  )
  assert.equal(
    deepEqual([undefined], [null]),
    false,
  )
})

test('keepSame reuses unchanged item object identities and returns prev array when nothing changed', () => {
  const row1: ChatItem = {
    kind: 'user',
    seq: 1,
    text: 'hello',
    fileRefs: [{ attachmentId: 'att-1', name: 'notes.md', bytes: 42 }],
  }
  const row2: ChatItem = {
    kind: 'bot',
    seq: 2,
    text: 'reply',
    tools: [{ name: 'search', ok: true }],
  }
  const prev = [row1, row2]

  // Empty arrays return prev identity.
  const empty: ChatItem[] = []
  assert.strictEqual(keepSame(empty, []), empty)

  // Deeply identical refreshed page returns exact `prev` array reference.
  const identicalNext: ChatItem[] = [
    { kind: 'user', seq: 1, text: 'hello', fileRefs: [{ name: 'notes.md', bytes: 42, attachmentId: 'att-1' }] },
    { kind: 'bot', seq: 2, text: 'reply', tools: [{ ok: true, name: 'search' }] },
  ]
  assert.strictEqual(keepSame(prev, identicalNext), prev)

  // When one row changes and a new row appends, unchanged rows keep exact object identity.
  const updatedNext: ChatItem[] = [
    { kind: 'user', seq: 1, text: 'hello', fileRefs: [{ attachmentId: 'att-1', name: 'notes.md', bytes: 42 }] },
    { kind: 'bot', seq: 2, text: 'reply edited', tools: [{ name: 'search', ok: true }] },
    { kind: 'bot', seq: 3, text: 'new message' },
  ]
  const merged = keepSame(prev, updatedNext)
  assert.notStrictEqual(merged, prev)
  assert.equal(merged.length, 3)
  assert.strictEqual(merged[0], row1)
  assert.strictEqual(merged[1], updatedNext[1])
  assert.strictEqual(merged[2], updatedNext[2])

  // Reordering identical items reuses their object identities while returning a new array.
  const reordered = keepSame(prev, [
    { ...row2 },
    { ...row1 },
  ])
  assert.notStrictEqual(reordered, prev)
  assert.strictEqual(reordered[0], row2)
  assert.strictEqual(reordered[1], row1)
})
