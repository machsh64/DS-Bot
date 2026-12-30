import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildChatRows, buildTailCards, emptyOf, focusSettled, resolveFocusTarget, tailScrollDecision, withTimeDividers, type TailCardSpec } from './tail-model.ts'

const approvalCard: TailCardSpec = { kind: 'approval', id: 'approval:a1', focusKey: 'approval:a1', approval: { id: 'a1' } as never }
const btwCard: TailCardSpec = { kind: 'btw', id: 'btw:x', focusKey: 'btw:x', card: { id: 'x' }, sessionId: 's1' }
const messages = [
  { key: 'bot-3', rawKey: 'bot-3', item: { kind: 'bot', text: 'newest' } },
  { key: 'user-2', rawKey: 'user-2', item: { kind: 'user', text: 'older' } },
]

test('inverted rows walk the tail backwards, then the seam, then newest-first messages', () => {
  const rows = buildChatRows(messages, [approvalCard, btwCard], true, 's1')
  assert.deepEqual(rows.map(row => row.key), ['tail:btw:x', 'tail:approval:a1', 'stream:s1', 'msg:bot-3', 'msg:user-2'])
  // The visual order (bottom index 0 upward) is: aside, approval, streaming, newest message —
  // so a stream that settles into messageRows[0] lands exactly where the seam row stood.
  const settled = buildChatRows(messages, [approvalCard, btwCard], false, 's1')
  assert.deepEqual(settled.map(row => row.key), ['tail:btw:x', 'tail:approval:a1', 'msg:bot-3', 'msg:user-2'])
})

test('message keys are namespaced and never collide with tail or stream keys', () => {
  const rows = buildChatRows(messages, [approvalCard], true, 's1')
  const keys = rows.map(row => row.key)
  assert.equal(new Set(keys).size, keys.length)
  assert.ok(keys.every(key => key.startsWith('msg:') || key.startsWith('tail:') || key.startsWith('stream:')))
})

test('with neither tail nor stream the message rows pass through unchanged', () => {
  const rows = buildChatRows(messages, [], false, 's1')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].kind, 'message')
  assert.deepEqual(rows.map(row => row.key), ['msg:bot-3', 'msg:user-2'])
})

test('withTimeDividers adds desktop-style 30-minute time separators without duplicating part dividers', () => {
  const t0 = 1_700_000_000_000
  const rows = [
    { kind: 'user' as const, text: 'a', time: t0 },
    { kind: 'bot' as const, text: 'b', time: t0 + 60_000 },
    { kind: 'user' as const, text: 'c', time: t0 + 31 * 60_000 },
    { kind: 'divider' as const, time: t0 + 32 * 60_000 },
    { kind: 'bot' as const, text: 'd', time: t0 + 33 * 60_000 },
  ]
  const out = withTimeDividers(rows)
  assert.deepEqual(out.map(item => item.kind), ['divider', 'user', 'bot', 'divider', 'user', 'divider', 'bot'])
  assert.equal(out[0].time, t0)
  assert.equal(out[3].time, t0 + 31 * 60_000)
  assert.equal(out[5].time, t0 + 32 * 60_000, 'host part divider is kept once and resets the gap')
  assert.equal(out.filter(item => item.kind === 'divider').length, 3)
  // Mobile's part divider already prints its own clock label, so a close first
  // message shares that opening time instead of stacking two labels; a real >30m
  // idle gap still gets a fresh separator (desktop PartLine has no clock, so it
  // always opens the next row with its own separator).
  const afterIdle = withTimeDividers([
    { kind: 'divider' as const, time: t0 },
    { kind: 'bot' as const, text: 'later', time: t0 + 45 * 60_000 },
  ])
  assert.deepEqual(afterIdle.map(item => item.kind), ['divider', 'divider', 'bot'])
  assert.equal(afterIdle[1].time, t0 + 45 * 60_000)
  const nearDivider = withTimeDividers([
    { kind: 'divider' as const, time: t0 },
    { kind: 'bot' as const, text: 'soon', time: t0 + 60_000 },
  ])
  assert.deepEqual(nearDivider.map(item => item.kind), ['divider', 'bot'])
  // A timeless host divider still lets the next timed row open with its clock.
  const timeless = withTimeDividers([
    { kind: 'divider' as const },
    { kind: 'bot' as const, text: 'later', time: t0 },
  ])
  assert.deepEqual(timeless.map(item => item.kind), ['divider', 'divider', 'bot'])
  // A non-rendering pending view does not own an orphan divider; the next visible row does.
  const pending = withTimeDividers([
    { kind: 'view' as const, pending: true, time: t0 },
    { kind: 'user' as const, text: 'hi', time: t0 + 60_000 },
  ])
  assert.deepEqual(pending.map(item => item.kind), ['view', 'divider', 'user'])
  assert.equal(pending[1].time, t0 + 60_000)
  // An inline pending view is visible and owns the divider.
  const inlinePending = withTimeDividers(
    [{ kind: 'view' as const, pending: true, time: t0 }],
    { inlineView: () => true },
  )
  assert.deepEqual(inlinePending.map(item => item.kind), ['divider', 'view'])
  // Image-count fallback without imageRefs renders null, so it must not own a divider.
  const imageFallback = withTimeDividers([
    { kind: 'bot' as const, images: 2, time: t0 },
    { kind: 'user' as const, text: 'hi', time: t0 + 60_000 },
  ])
  assert.deepEqual(imageFallback.map(item => item.kind), ['bot', 'divider', 'user'])
  assert.equal(imageFallback[1].time, t0 + 60_000)
  // A non-empty texts array wins over item.text in Item, so whitespace-only
  // texts hide the row even when a fallback item.text exists.
  const blankTexts = withTimeDividers([
    { kind: 'post' as const, texts: [' '], text: 'fallback', time: t0 },
    { kind: 'user' as const, text: 'hi', time: t0 + 60_000 },
  ])
  assert.deepEqual(blankTexts.map(item => item.kind), ['post', 'divider', 'user'])
  assert.equal(blankTexts[1].time, t0 + 60_000)
})

test('the empty state waits for messages, tail cards and the stream all to be empty', () => {
  assert.equal(emptyOf(true, 0, 0, false), true)
  // A new Bot whose model key is missing: the blocked card is a tail card, so the
  // empty overlay must not cover it.
  assert.equal(emptyOf(true, 0, 1, false), false)
  assert.equal(emptyOf(true, 0, 0, true), false)
  assert.equal(emptyOf(true, 3, 0, false), false)
  // A page that has not loaded yet is not empty either.
  assert.equal(emptyOf(false, 0, 0, false), false)
})

test('group-chat questions and views are namespaced by session and never share keys', () => {
  const cards = buildTailCards({
    sessionId: 'room1',
    questions: [
      { sessionId: 'botA:part1', question: { id: 'q1', question: 'Pick' } as never, botName: 'A' },
      { sessionId: 'botB:part1', question: { id: 'q1', question: 'Pick' } as never, botName: 'B' },
    ],
    views: [
      { sessionId: 'botA:part1', view: { id: 'v1' } as never },
      { sessionId: 'botB:part1', view: { id: 'v1' } as never },
    ],
  })
  const ids = cards.map(card => card.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.includes('question:botA:part1:q1'))
  assert.ok(ids.includes('question:botB:part1:q1'))
  assert.ok(ids.includes('view:botA:part1:v1'))
  assert.ok(ids.includes('view:botB:part1:v1'))
})

test('duplicate cards dedupe first-come-first and the tail order matches the design', () => {
  const cards = buildTailCards({
    sessionId: 's1',
    blocked: { bot: { id: 'b', name: 'B', blocked: { code: 'AUTH' } } as never },
    approvals: [{ id: 'a1' } as never, { id: 'a1' } as never],
    btw: [{ id: 'x' }],
  })
  assert.equal(cards.filter(card => card.id === 'approval:a1').length, 1)
  assert.deepEqual(cards.map(card => card.kind), ['blocked', 'approval', 'btw'])
})

test('only a genuinely new tail card scrolls, only near the bottom, never on dismiss', () => {
  // First sight of a chat: no scroll, the position restore wins.
  assert.deepEqual(tailScrollDecision(null, ['tail:a'], 0, false), { scroll: false, next: new Set(['tail:a']) })
  const prev = new Set(['tail:a'])
  // A new card while reading the latest: scroll.
  assert.equal(tailScrollDecision(prev, ['tail:a', 'tail:b'], 0, false).scroll, true)
  // A card answered or dropped away: never scroll.
  assert.equal(tailScrollDecision(prev, [], 0, false).scroll, false)
  // Scrolled up reading history: no scroll.
  assert.equal(tailScrollDecision(prev, ['tail:a', 'tail:b'], 500, false).scroll, false)
  // A focus jump in flight: no scroll.
  assert.equal(tailScrollDecision(prev, ['tail:a', 'tail:b'], 0, true).scroll, false)
})

test('focus resolution prefers the inline transcript card over the tail ghost', () => {
  const inline = [{ focusKey: 'view:s1:v1', rowKey: 'msg:view-v1', viewId: 'v1' }]
  const tailRows = [{ key: 'tail:view:s1:v1', focusKey: 'view:s1:v1' }, { key: 'tail:question:s1:q1', focusKey: 'question:s1:q1' }]
  assert.deepEqual(resolveFocusTarget('view:s1:v1', inline, tailRows), { rowKey: 'msg:view-v1', kind: 'inline' })
  assert.deepEqual(resolveFocusTarget('question:s1:q1', inline, tailRows), { rowKey: 'tail:question:s1:q1', kind: 'tail' })
  // Legacy hosts without a session id: question::q1 matches the namespaced card.
  assert.deepEqual(resolveFocusTarget('question::q1', inline, tailRows), { rowKey: 'tail:question:s1:q1', kind: 'tail' })
  assert.deepEqual(resolveFocusTarget('view::v1', inline, tailRows), { rowKey: 'msg:view-v1', kind: 'inline' })
  assert.equal(resolveFocusTarget('approval:a9', inline, tailRows), undefined)
})

test('a tail landing is provisional for views: the inline upgrade may jump once more', () => {
  const tailJump = { focus: 'view:s1:v1', kind: 'tail' as const }
  assert.equal(focusSettled(tailJump, 'view:s1:v1', 'inline'), false)
  assert.equal(focusSettled(tailJump, 'view:s1:v1', 'tail'), true)
  const inlineJump = { focus: 'view:s1:v1', kind: 'inline' as const }
  assert.equal(focusSettled(inlineJump, 'view:s1:v1', 'inline'), true)
  assert.equal(focusSettled(inlineJump, 'view:s1:v1', 'tail'), true)
  assert.equal(focusSettled(undefined, 'view:s1:v1', 'inline'), false)
})
