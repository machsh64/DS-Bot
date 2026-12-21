import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { demoSideAsk, demoSideCancel, demoSideClose, demoSideNew } from './demo-side.ts'
import { demoData } from './demo-team.ts'

test('demoSideAsk with recent: true reuses the freshest non-answering side chat for a Bot and returns { chatId, entryId }', () => {
  const { state } = demoData()
  // In demoData(), b-chief has sc-1 (done) and sc-2 (answering).
  const res = demoSideAsk(
    state,
    { sessionId: 's-chief', recent: true, text: 'Release blocker?' },
    { now: () => 2000, nextEntryId: () => 'se-new-1' },
  )
  assert.deepEqual(res, { chatId: 'sc-1', entryId: 'se-new-1' })

  const chiefChats = state.sideChats?.['b-chief'] ?? []
  assert.equal(chiefChats.length, 2)
  const sc1 = chiefChats.find(c => c.chatId === 'sc-1')
  assert.equal(sc1?.entries?.at(-1)?.id, 'se-new-1')
  assert.equal(sc1?.entries?.at(-1)?.question, 'Release blocker?')
  assert.equal(sc1?.entries?.at(-1)?.status, 'done')
  assert.equal(sc1?.updatedAt, 2000)
})

test('demoSideAsk with recent: true creates a side chat under bot.id when the Bot has none and reuses it next time', () => {
  const { state } = demoData()
  assert.equal('b-coder' in (state.sideChats ?? {}), false)

  const first = demoSideAsk(
    state,
    { sessionId: 's-coder', recent: true, text: 'Did migration tests pass?' },
    { now: () => 3000, nextChatId: () => 'sc-coder-1', nextEntryId: () => 'se-coder-1' },
  )
  assert.deepEqual(first, { chatId: 'sc-coder-1', entryId: 'se-coder-1' })
  assert.equal('s-coder' in (state.sideChats ?? {}), false, 'sideChats must be keyed by bot.id, not sessionId')
  assert.equal(state.sideChats?.['b-coder']?.length, 1)
  assert.equal(state.sideChats?.['b-coder']?.[0]?.entries?.[0]?.question, 'Did migration tests pass?')

  const second = demoSideAsk(
    state,
    { sessionId: 's-coder', recent: true, text: 'Any flaky tests left?' },
    { now: () => 4000, nextChatId: () => 'sc-coder-2', nextEntryId: () => 'se-coder-2' },
  )
  assert.deepEqual(second, { chatId: 'sc-coder-1', entryId: 'se-coder-2' })
  assert.equal(state.sideChats?.['b-coder']?.length, 1)
  assert.deepEqual(
    state.sideChats?.['b-coder']?.[0]?.entries?.map(e => e.question),
    ['Did migration tests pass?', 'Any flaky tests left?'],
  )
})

test('demoSideAsk with recent: true opens a new side chat if all existing chats for that Bot are answering', () => {
  const { state } = demoData()
  state.sideChats!['b-chief'] = [
    { chatId: 'sc-busy', updatedAt: 1000, entries: [{ id: 'se-busy', question: 'Still going?', status: 'answering' }] },
  ]
  const res = demoSideAsk(
    state,
    { sessionId: 's-chief', recent: true, text: 'Quick check' },
    { now: () => 5000, nextChatId: () => 'sc-fresh', nextEntryId: () => 'se-fresh' },
  )
  assert.deepEqual(res, { chatId: 'sc-fresh', entryId: 'se-fresh' })
  assert.equal(state.sideChats?.['b-chief']?.length, 2)
  assert.equal(state.sideChats?.['b-chief']?.[1]?.entries?.[0]?.question, 'Quick check')
})

test('demoSideNew, explicit chatId, cancel, close, and validation follow the host contract', () => {
  const { state } = demoData()
  const created = demoSideNew(state, { sessionId: 's-writer' }, { now: () => 1000, nextChatId: () => 'sc-writer-1' })
  assert.deepEqual(created, { chatId: 'sc-writer-1' })
  assert.equal(state.sideChats?.['b-writer']?.[0]?.chatId, 'sc-writer-1')

  const asked = demoSideAsk(
    state,
    { sessionId: 's-writer', chatId: 'sc-writer-1', text: 'Is the draft ready?' },
    { now: () => 1100, nextEntryId: () => 'se-w-1' },
  )
  assert.deepEqual(asked, { chatId: 'sc-writer-1', entryId: 'se-w-1' })

  assert.throws(
    () => demoSideAsk(state, { sessionId: 's-writer', recent: true, text: '   ' }),
    /Write a question/,
  )
  assert.throws(
    () => demoSideAsk(state, { sessionId: 'r-launch', recent: true, text: 'group?' }),
    /private chat/,
  )
  assert.throws(
    () => demoSideAsk(state, { sessionId: 's-chief', chatId: 'sc-2', text: 'busy?' }),
    /Wait for the current side answer/,
  )
  assert.throws(
    () => demoSideAsk(state, { sessionId: 's-chief', chatId: 'sc-missing', text: 'gone?' }),
    /closed/,
  )

  demoSideCancel(state, { chatId: 'sc-2', entryId: 'se-3' })
  assert.equal(state.sideChats?.['b-chief']?.find(c => c.chatId === 'sc-2')?.entries?.[0]?.status, 'cancelled')

  demoSideClose(state, { chatId: 'sc-writer-1' })
  assert.deepEqual(state.sideChats?.['b-writer'], [])
})

test('demo.ts wires side-new/side-ask/side-cancel/side-close through demo-side and notifies listeners via touch()', () => {
  const source = readFileSync(new URL('./demo.ts', import.meta.url), 'utf8')
  assert.match(source, /demoSideNew\(state, body\)/)
  assert.match(source, /demoSideAsk\(state, body\)/)
  assert.match(source, /demoSideCancel\(state, body\)/)
  assert.match(source, /demoSideClose\(state, body\)/)
})
