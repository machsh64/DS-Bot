import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOutboxHistory, outboxWindow, reconcileOutbox, sendBaseline, type Outgoing } from './rows.ts'
import type { ChatItem } from './items.tsx'

const initial = outboxWindow('part', 1, null)
const latest = outboxWindow('part', 2, null)
const outgoing = (id: string, before?: ChatItem[], from = initial): Outgoing => ({
  item: { kind: 'user', text: 'checking', localId: id, local: 'sending' }, attachments: [], sessionId: 'bot-session',
  attempt: before === undefined ? undefined : sendBaseline(before, from),
})
const echo = (seq: number): ChatItem => ({ kind: 'user', text: ' checking ', seq })

test('a new host echo replaces the local send even while its acknowledgment is pending', () => {
  const pending = [outgoing('first', [echo(1)])]
  assert.equal(reconcileOutbox(pending, [echo(1)], latest), pending)
  assert.deepEqual(reconcileOutbox(pending, [echo(1), echo(2)], latest), [])
})

test('a room echo with the send request ID replaces the local bubble even if its display text changed', () => {
  const window = outboxWindow(0, 2, null)
  const pending = [outgoing('phone', [], window)]
  const echo: ChatItem = { kind: 'user', id: 'round:0', text: '[secret]', requestId: 'phone' }
  assert.deepEqual(reconcileOutbox(pending, [echo], { ...window, read: 1 }), [])
})

test('identified echoes cannot be spent on a different send with the same text', () => {
  const first = outgoing('first', [])
  const second = outgoing('second', [])
  const pending = [first, second]
  const other = { ...echo(1), requestId: 'another-device' }
  assert.equal(reconcileOutbox(pending, [other], latest), pending)
  const exact = { ...echo(3), requestId: 'first' }
  const remaining = reconcileOutbox(pending, [other, exact], latest)
  assert.deepEqual(remaining.map(entry => entry.item.localId), ['second'])
  assert.equal(reconcileOutbox(remaining, [other, exact], latest), remaining)
  assert.deepEqual(reconcileOutbox(pending, [other, echo(2), exact], latest), [])
})

test('a document-only send waits for the host echo carrying that document', () => {
  const entry = outgoing('document', [])
  entry.item.text = ''
  entry.item.fileRefs = [{ name: 'Quarterly report.pdf' }]
  const pending = [entry]
  const other: ChatItem = { kind: 'user', seq: 1, fileRefs: [{ name: 'Budget.xlsx' }] }
  assert.equal(reconcileOutbox(pending, [other], latest), pending)
  const report: ChatItem = { kind: 'user', seq: 2, fileRefs: [{ name: 'Quarterly report.pdf', attachmentId: 'attachment' }] }
  assert.deepEqual(reconcileOutbox(pending, [other, report], latest), [])
})

test('two identical sends consume distinct host rows across repeated polls', () => {
  const pending = [outgoing('first', []), outgoing('second', [])]
  const remaining = reconcileOutbox(pending, [echo(1)], latest)
  assert.deepEqual(remaining.map(o => o.item.localId), ['second'])
  assert.equal(reconcileOutbox(remaining, [echo(1)], latest), remaining)
  assert.deepEqual(reconcileOutbox(remaining, [echo(1), echo(2)], latest), [])
  assert.deepEqual(reconcileOutbox(pending, [echo(1), echo(2)], latest), [])
})

test('a late poll from a newer part settles two identical sends that straddle the read', () => {
  const pending = [
    outgoing('first', [], outboxWindow('old', 2, null)),
    outgoing('second', [], outboxWindow('old', 4, null)),
  ]
  const late = outboxWindow('new', 3, { part: 0 })
  const echoes = [echo(1), echo(2)]
  assert.deepEqual(reconcileOutbox(pending, echoes, late), [])
  const oneLeft = reconcileOutbox(pending, [echo(1)], late)
  assert.deepEqual(oneLeft.map(entry => entry.item.localId), ['second'])
  assert.equal(reconcileOutbox(oneLeft, [echo(1)], { ...late, read: 6 }), oneLeft)
  assert.deepEqual(reconcileOutbox(oneLeft, echoes, { ...late, read: 6 }), [])
})

test('a deferred echo stays eligible on a fresh read while the consumed echo cannot be reused', () => {
  const first = outgoing('first', [], outboxWindow('old', 2, null))
  const second = outgoing('second', [], outboxWindow('old', 4, null))
  const late = outboxWindow('new', 3, null)
  const echoes = [echo(1), echo(2)]
  const oneLeft = reconcileOutbox([first, second], echoes, late)
  assert.deepEqual(oneLeft.map(entry => entry.item.localId), ['second'])
  assert.equal(reconcileOutbox(oneLeft, echoes, late), oneLeft)
  const fresh = { ...late, read: 6 }
  assert.equal(reconcileOutbox(oneLeft, [echo(1)], fresh), oneLeft)
  assert.deepEqual(reconcileOutbox(oneLeft, echoes, fresh), [])
})

test('an archive read before the second acknowledgment cannot spend the second echo', () => {
  const from = outboxWindow('old', 1, null)
  const first = outgoing('first', [], from)
  const second = outgoing('second', [], from)
  first.confirmedAfter = 2
  second.confirmedAfter = 4
  const archive = outboxWindow('new', 3, { part: 1, beforeSeq: 80 })
  const echoes = [echo(1), echo(2)]
  const oneLeft = reconcileOutbox([first, second], echoes, archive, true)
  assert.deepEqual(oneLeft.map(entry => entry.item.localId), ['second'])
  const fresh = { ...archive, read: 5 }
  assert.equal(reconcileOutbox(oneLeft, [echo(1)], fresh, true), oneLeft)
  assert.deepEqual(reconcileOutbox(oneLeft, echoes, fresh, true), [])
})

test('a delayed page from an earlier part cannot settle a send in the current part', () => {
  const from = outboxWindow('new', 4, { part: 0 })
  const pending = [outgoing('second', [], from)]
  const previous = outboxWindow('old', 3, null)
  assert.equal(reconcileOutbox(pending, [echo(75)], previous), pending)
  assert.equal(reconcileOutbox(pending, [echo(75)], { ...previous, read: 6 }), pending)
})

test('unsubmitted uploads, assistant replies and different attachment counts do not consume a send', () => {
  const upload = outgoing('upload')
  const photo = outgoing('photo', [])
  photo.item.localImages = ['test-photo']
  const pending = [upload, photo]
  assert.equal(reconcileOutbox(pending, [echo(1), { ...echo(2), kind: 'bot', images: 1 }], latest), pending)
  assert.deepEqual(reconcileOutbox(pending, [{ ...echo(3), images: 1 }], latest), [upload])
})

test('a failed send stays available for retry when another send has the same text', () => {
  const failed = outgoing('first', [])
  failed.item.local = 'failed'
  const sending = outgoing('second', [])
  const remaining = reconcileOutbox([failed, sending], [echo(1)], latest)
  assert.deepEqual(remaining.map(o => o.item.localId), ['first'])
  const retry = [{ ...remaining[0], item: { ...remaining[0].item, local: 'sending' as const } }]
  assert.equal(reconcileOutbox(retry, [echo(1)], latest), retry)
  assert.deepEqual(reconcileOutbox(retry, [echo(1), echo(2)], latest), [])
})

test('a private chat row marked as relayed cannot confirm a phone send', () => {
  const pending = [outgoing('first', [])]
  assert.equal(reconcileOutbox(pending, [{ ...echo(1), via: 'slack' }], latest), pending)
})

test('a host echo still settles a send whose acknowledgment was lost', () => {
  const failed = outgoing('first', [])
  failed.item.local = 'failed'
  assert.deepEqual(reconcileOutbox([failed], [echo(1)], latest), [])
})

test('a new part can echo the same sequence number as the previous part', () => {
  const pending = [outgoing('first', [echo(1)], outboxWindow('old', 1, null))]
  assert.deepEqual(reconcileOutbox(pending, [echo(1)], outboxWindow('new', 2, { part: 0 })), [])
  // A host may return a single page without a part cursor for either session.
  assert.deepEqual(reconcileOutbox(pending, [echo(1)], outboxWindow('new', 2, null)), [])
  const room = [outgoing('room', [{ ...echo(1), sessionId: 'room-part-1' }], outboxWindow(1, 1, null))]
  const nextPart = outboxWindow(2, 2, { part: 1 })
  assert.equal(reconcileOutbox(room, [{ ...echo(1), sessionId: 'room-part-1' }], nextPart), room)
  assert.deepEqual(reconcileOutbox(room, [{ ...echo(1), sessionId: 'room-part-2' }], nextPart), [])
})

test('display ids do not advance a journal sequence; room user ids do', () => {
  const card: ChatItem = { kind: 'view', id: '999', title: 'Vote' }
  assert.deepEqual(reconcileOutbox([outgoing('first', [card])], [echo(0)], latest), [])
  const from = outboxWindow(0, 1, null)
  const roomUser: ChatItem = { kind: 'user', id: '4', text: 'checking', sessionId: 'room-part' }
  const pending = [outgoing('room', [roomUser], from)]
  assert.equal(reconcileOutbox(pending, [{ ...roomUser, id: '3' }], { ...from, read: 2 }), pending)
  assert.deepEqual(reconcileOutbox(pending, [{ ...roomUser, id: '5' }], from), [])
})

test('a stale page cannot take a failed retry or match a send before dispatch', () => {
  const failed = outgoing('retry', [echo(11)], outboxWindow('part', 3, null))
  failed.item.local = 'failed'
  const pending = [failed]
  assert.equal(reconcileOutbox(pending, [echo(7)], { head: 'part', read: 2 }), pending)
  assert.equal(reconcileOutbox(pending, [echo(11)], { head: 'part', read: 4 }), pending)
  assert.equal(reconcileOutbox(pending, [echo(7)], { head: 'part', read: 4 }), pending)
  assert.equal(reconcileOutbox(pending, [echo(12)], { head: 'other', read: 2 }), pending)
  assert.deepEqual(reconcileOutbox(pending, [echo(12)], { head: 'part', read: 2 }), [])
  const unsent = [outgoing('before-dispatch')]
  unsent[0].item.local = 'failed'
  assert.equal(reconcileOutbox(unsent, [echo(11)], { head: 'part', read: 4 }), unsent)
})

test('an old row sliding back into the page cannot settle a second identical send', () => {
  const old = { ...echo(1), time: 1001, seq: undefined }
  const first = outgoing('first', [old])
  const second = outgoing('second', [old])
  const remaining = reconcileOutbox([first, second], [echo(2)], latest)
  assert.deepEqual(remaining.map(entry => entry.item.localId), ['second'])
  assert.equal(reconcileOutbox(remaining, [old, echo(2)], latest), remaining)
  assert.deepEqual(reconcileOutbox(remaining, [old, echo(2), echo(3)], latest), [])
})

test('queue admission alone keeps the bubble through rollover and a sliding page', () => {
  const pending = [outgoing('queued', [echo(4)])]
  pending[0].confirmedAfter = 2
  const pages = [
    outboxWindow('part', 3, { part: 0, beforeSeq: 80 }),
    outboxWindow('next', 4, { part: 0 }),
  ]
  for (const page of pages) {
    assert.equal(reconcileOutbox(pending, [], page), pending)
    assert.equal(reconcileOutbox(pending, [{ kind: 'user', text: 'another send', seq: 81 }], page), pending)
    assert.deepEqual(reconcileOutbox(pending, [echo(82)], page), [])
  }
})

test('room user posts and round replies have display ids and no channel marker', () => {
  const window = outboxWindow(0, 1, null)
  const post: ChatItem = { kind: 'user', id: '12', text: 'checking', sessionId: 'room-session', time: 100 }
  const reply: ChatItem = { ...post, id: 'relay:0', time: 101 }
  for (const row of [post, reply]) {
    const pending = [outgoing('phone', [row], window)]
    assert.equal(reconcileOutbox(pending, [row], { ...window, read: 2 }), pending)
    const fresh = { ...row, id: row === post ? '13' : 'relay:1', time: 102 }
    assert.deepEqual(reconcileOutbox(pending, [row, fresh], { ...window, read: 2 }), [])
  }
})

test('a missed echo must be newer than the baseline and the admission must precede the lookup', () => {
  const from = outboxWindow('part', 2, null)
  const entry = outgoing('phone', [echo(4)], from)
  const pending = [entry]
  const page = outboxWindow('part', 6, { part: 0, beforeSeq: 80 })
  assert.equal(reconcileOutbox(pending, [echo(5)], page, true), pending)
  entry.confirmedAfter = 5
  assert.equal(reconcileOutbox(pending, [echo(5)], { ...page, read: 5 }, true), pending)
  assert.equal(reconcileOutbox(pending, [echo(3), echo(4)], page, true), pending)
  assert.deepEqual(reconcileOutbox(pending, [echo(5)], page, true), [])
})

test('an echo seen live cannot settle another identical send when read from an archived part', () => {
  const from = outboxWindow('first', 1, null)
  const pending = [outgoing('a', [], from), outgoing('b', [], from)]
  for (const entry of pending) entry.confirmedAfter = 2
  const second = outboxWindow('second', 3, { part: 0 })
  const remaining = reconcileOutbox(pending, [echo(1)], second)
  assert.deepEqual(remaining.map(entry => entry.item.localId), ['b'])
  const archived = { ...second, head: 'third', read: 4 }
  assert.equal(reconcileOutbox(remaining, [echo(1)], archived, true), remaining)
  assert.deepEqual(reconcileOutbox(remaining, [echo(1), echo(2)], archived, true), [])
})

test('an older agent session and a room round without a journal sequence cannot confirm an archived send', () => {
  const agent = [outgoing('a', [], outboxWindow('old', 1, null, true))]
  agent[0].confirmedAfter = 2
  assert.equal(reconcileOutbox(agent, [echo(1)], outboxWindow('new', 3, null, true), true), agent)
  const room = [outgoing('r', [], outboxWindow(1, 1, { part: 0 }))]
  room[0].confirmedAfter = 2
  const older = outboxWindow(0, 4, null)
  assert.equal(reconcileOutbox(room, [{ kind: 'user', id: '100', text: 'checking' }], older, true), room)
  const current = outboxWindow(1, 4, { part: 0 })
  assert.equal(reconcileOutbox(room, [{ kind: 'user', id: 'round:2', text: 'checking' }], current, true), room)
})

test('history recovery retries a missed read, advances one page per refresh, and skips checked ranges', async () => {
  const read = createOutboxHistory()
  const pending = [outgoing('a', [echo(4)])]
  pending[0].confirmedAfter = 2
  const tip = { part: 0, beforeSeq: 180 }
  const window = outboxWindow('part', 4, tip)
  const older = { part: 0, beforeSeq: 80 }
  const cursors: unknown[] = []
  const load = async (cursor: { part: number; beforeSeq?: number }) => {
    cursors.push(cursor)
    if (cursors.length === 1) return undefined
    return { items: cursor.beforeSeq === 80 ? [echo(5)] : [], cursor: cursor.beforeSeq === 180 ? older : null }
  }
  assert.equal(await read(pending, { ...window, read: 2 }, tip, load), undefined)
  assert.equal(await read(pending, window, tip, load), undefined)
  const empty = await read(pending, window, tip, load)
  assert.deepEqual(empty?.items, [])
  const match = await read(pending, window, tip, load)
  assert.ok(match)
  assert.deepEqual(reconcileOutbox(pending, match.items, match.window, true), [])
  assert.equal(await read(pending, window, tip, load), undefined)
  const moved = { part: 0, beforeSeq: 240 }
  await read(pending, window, moved, load)
  assert.deepEqual(cursors, [tip, tip, older, moved])
})

test('outbox reconciliation requires matching file attachment names', () => {
  const withFile: Outgoing = {
    ...outgoing('file-send', []),
    item: { kind: 'user', text: 'checking', localId: 'file-send', local: 'sending', fileRefs: [{ name: 'spec.pdf', bytes: 128 }] },
  }
  const pending = [withFile]
  assert.equal(reconcileOutbox(pending, [echo(1)], latest), pending)
  assert.equal(reconcileOutbox(pending, [{ ...echo(2), fileRefs: [{ attachmentId: 'att-1', name: 'other.pdf', bytes: 128 }] }], latest), pending)
  assert.deepEqual(reconcileOutbox(pending, [{ ...echo(2), fileRefs: [{ attachmentId: 'att-1', name: 'spec.pdf', bytes: 128 }] }], latest), [])
})
