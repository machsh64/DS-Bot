import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acquireSideSubmitLock,
  clearDraftTextIfUnchanged,
  draftEntryExists,
  draftSnapshotOf,
  draftTextOf,
  draftVersionOf,
  keepDraftText,
  sideSubmitInFlight,
  subscribeDraftText,
} from './draft-text.ts'

test('each chat keeps its own unsent composer text', () => {
  const chief = 'computer-a:bot:chief'
  const coder = 'computer-a:bot:coder'
  const otherChief = 'computer-b:bot:chief'
  const draft = '  First line\nSecond line '

  keepDraftText(chief, draft)
  assert.equal(draftTextOf(coder), '')
  assert.equal(draftTextOf(otherChief), '')
  keepDraftText(coder, 'Coder draft')
  assert.equal(draftTextOf(chief), draft)

  keepDraftText(chief, '')
  assert.equal(draftTextOf(chief), '')
  assert.equal(draftTextOf(coder), 'Coder draft')
  keepDraftText(coder, '')
})

test('clearDraftTextIfUnchanged notifies a remounted composer for the same chatKey only when untouched', () => {
  const key = 'computer-a:bot:side-remount'
  const submitted = '/side status?'
  const submittedVersion = keepDraftText(key, submitted)

  // Simulate switching away and back: a freshly mounted composer reads the snapshot and subscribes.
  let mountedText = draftSnapshotOf(key).text
  let mountedVersion = draftSnapshotOf(key).version
  const unsubscribe = subscribeDraftText(key, (snapshot, expectedText) => {
    if (snapshot.version === mountedVersion) return
    if (expectedText !== undefined && mountedText !== expectedText) return
    mountedText = snapshot.text
    mountedVersion = snapshot.version
  })

  // Delayed /side response clears the persisted cache AND notifies the remounted composer.
  assert.equal(clearDraftTextIfUnchanged(key, submitted, submittedVersion), true)
  assert.equal(draftTextOf(key), '')
  assert.equal(mountedText, '')
  assert.ok(mountedVersion > submittedVersion)
  unsubscribe()
})

test('clearDraftTextIfUnchanged preserves subsequent edits after switching back, even if re-typed identically', () => {
  const key = 'computer-a:bot:side-edited'
  const submitted = '/side check tests'
  const submittedVersion = keepDraftText(key, submitted)

  let notifications = 0
  const unsubscribe = subscribeDraftText(key, () => { notifications += 1 })

  // User switches back and edits the draft.
  keepDraftText(key, 'new message')
  assert.equal(notifications, 1)
  assert.equal(clearDraftTextIfUnchanged(key, submitted, submittedVersion), false)
  assert.equal(draftTextOf(key), 'new message')
  assert.equal(notifications, 1)

  // Even if the user types the exact same text again, the version moved on so the stale /side does not clear it.
  keepDraftText(key, submitted)
  assert.equal(notifications, 2)
  assert.equal(clearDraftTextIfUnchanged(key, submitted, submittedVersion), false)
  assert.equal(draftTextOf(key), submitted)
  assert.equal(notifications, 2)

  unsubscribe()
  keepDraftText(key, '')
})

test('a cleared draft drops its chatKey entirely instead of leaking versions forever', () => {
  const key = 'computer-a:bot:leak-check'
  assert.equal(draftEntryExists(key), false)

  const firstVersion = keepDraftText(key, 'draft')
  assert.equal(draftEntryExists(key), true)

  // Clearing an empty draft removes the record, so long sessions cannot accumulate
  // one dead entry per chat ever opened. The global counter keeps versions unique,
  // so a later draft never collides with a stale version captured before cleanup.
  keepDraftText(key, '')
  assert.equal(draftEntryExists(key), false)
  assert.equal(draftVersionOf(key), 0)
  assert.equal(draftTextOf(key), '')

  const revivedVersion = keepDraftText(key, 'again')
  assert.ok(revivedVersion > firstVersion)
  assert.equal(draftEntryExists(key), true)
  keepDraftText(key, '')
  assert.equal(draftEntryExists(key), false)

  // clearDraftTextIfUnchanged prunes the same way.
  const submittedVersion = keepDraftText(key, '/side prune me')
  assert.equal(clearDraftTextIfUnchanged(key, '/side prune me', submittedVersion), true)
  assert.equal(draftEntryExists(key), false)
})

test('the /side submit lock is shared per chatKey across composer instances', () => {
  const key = 'computer-a:bot:side-lock'
  keepDraftText(key, '/side first')

  // First mount acquires the lock; a remounted composer for the same chatKey must
  // be refused while the first side-ask is still in flight.
  const first = acquireSideSubmitLock(key)
  assert.notEqual(first, null)
  assert.equal(sideSubmitInFlight(key), true)
  assert.equal(acquireSideSubmitLock(key), null)

  // The record cannot be pruned mid-request even if the input gets cleared, so the
  // version the reply reconciles against stays continuous.
  keepDraftText(key, '')
  assert.equal(draftEntryExists(key), true)

  // Releasing reopens submissions and lets the emptied record leave the store.
  first!.release()
  assert.equal(sideSubmitInFlight(key), false)
  assert.equal(draftEntryExists(key), false)

  // A release closure is single-shot: firing it again must not undo a newer lock.
  const second = acquireSideSubmitLock(key)
  assert.notEqual(second, null)
  first!.release()
  assert.equal(sideSubmitInFlight(key), true)
  assert.equal(acquireSideSubmitLock(key), null)
  second!.release()
  assert.equal(sideSubmitInFlight(key), false)

  // Other chats are never blocked by this chat's in-flight /side.
  const other = acquireSideSubmitLock('computer-a:bot:side-lock-other')
  assert.notEqual(other, null)
  other!.release()
})
