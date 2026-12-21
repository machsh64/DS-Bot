import assert from 'node:assert/strict'
import { test } from 'node:test'
import { orderConversations } from '../../../ds-bot/src/shared/conversation-order.js'

test('mobile drawer sorts pinned chats by section order then pinOrder, then recency', () => {
  const entries = [
    { kind: 'bot', item: { id: 'empty', lastAt: 0, createdAt: 300 } },
    { kind: 'room', item: { id: 'untimed', lastAt: Number.NaN } },
    { kind: 'room', item: { id: 'active', lastAt: 600, createdAt: 100 } },
    { kind: 'bot', item: { id: 'sec2-p0', lastAt: 999, pinned: true, sectionId: 'sec-2', pinOrder: 0 } },
    { kind: 'bot', item: { id: 'sec1-p1', lastAt: 900, pinned: true, sectionId: 'sec-1', pinOrder: 1 } },
    { kind: 'bot', item: { id: 'sec1-p0', lastAt: 10, pinned: true, sectionId: 'sec-1', pinOrder: 0 } },
    { kind: 'bot', item: { id: 'pinned-old', createdAt: 10, pinned: true } },
    { kind: 'bot', item: { id: 'pinned-second', lastAt: 900, pinned: true, pinOrder: 1 } },
    { kind: 'room', item: { id: 'pinned-first', lastAt: 50, pinned: true, pinOrder: 0 } },
    { kind: 'bot', item: { id: 'tied', lastAt: 300 } },
  ]
  const ordered = orderConversations(entries, entry => entry.item.lastAt, {
    sections: [{ id: 'sec-1' }, { id: 'sec-2' }],
  })
  assert.deepEqual(
    ordered.map(entry => entry.item.id),
    ['pinned-first', 'pinned-second', 'pinned-old', 'sec1-p0', 'sec1-p1', 'sec2-p0', 'active', 'empty', 'tied', 'untimed'],
  )
})
