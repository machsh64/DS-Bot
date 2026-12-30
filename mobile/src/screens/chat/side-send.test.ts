import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { sideChatGone, sideSendPlan } from './side-send.ts'

const CHATS = [{ chatId: 'sc-1', entries: [] }, { id: 'sc-legacy' }]

test('sideSendPlan only starts a new side chat when none is open', () => {
  assert.deepEqual(sideSendPlan({ openId: null, chats: CHATS, gone: false }), { kind: 'new' })
  assert.deepEqual(sideSendPlan({ openId: null, chats: [], gone: true }), { kind: 'new' })
  assert.deepEqual(sideSendPlan({ openId: 'sc-1', chats: CHATS, gone: false }), { kind: 'ask', chatId: 'sc-1' })
  assert.deepEqual(sideSendPlan({ openId: 'sc-legacy', chats: CHATS, gone: false }), { kind: 'ask', chatId: 'sc-legacy' })
  // An open side chat that is not in the list yet waits; it never falls back to side-new.
  assert.deepEqual(sideSendPlan({ openId: 'sc-new', chats: CHATS, gone: false }), { kind: 'loading' })
  // An open side chat that was closed or deleted refuses to send, so the draft stays.
  assert.deepEqual(sideSendPlan({ openId: 'sc-gone', chats: CHATS, gone: true }), { kind: 'gone' })
  // A chat that is present wins over a stale "gone" mark.
  assert.deepEqual(sideSendPlan({ openId: 'sc-1', chats: CHATS, gone: true }), { kind: 'ask', chatId: 'sc-1' })
})

test('sideChatGone confirms removal only from evidence, never from a list that has not caught up', () => {
  const seen = new Set(['sc-old'])
  assert.equal(sideChatGone({ openId: null, chats: [], seen, botId: 'b' }), false)
  assert.equal(sideChatGone({ openId: 'sc-1', chats: CHATS, seen, botId: 'b' }), false)
  // Seen in the list before and missing now: closed or deleted.
  assert.equal(sideChatGone({ openId: 'sc-old', chats: CHATS, seen, botId: 'b' }), true)
  // Never seen and no fresh state yet: still loading.
  assert.equal(sideChatGone({ openId: 'sc-new', chats: CHATS, seen, botId: 'b' }), false)
  // A fresh full state asked for after opening that still lacks it: gone.
  assert.equal(sideChatGone({ openId: 'sc-new', chats: CHATS, seen, botId: 'b', fresh: { sideChats: { b: [{ chatId: 'sc-1' }] } } }), true)
  assert.equal(sideChatGone({ openId: 'sc-new', chats: CHATS, seen, botId: 'b', fresh: { sideChats: {} } }), true)
  assert.equal(sideChatGone({ openId: 'sc-new', chats: CHATS, seen, botId: 'b', fresh: { sideChats: { b: [{ chatId: 'sc-new' }] } } }), false)
  assert.equal(sideChatGone({ openId: 'sc-new', chats: CHATS, seen, botId: 'b', fresh: { sideChats: { b: [{ id: 'sc-new' }] } } }), false)
  // An "unchanged" answer or an older host without side chats proves nothing.
  assert.equal(sideChatGone({ openId: 'sc-new', chats: CHATS, seen, botId: 'b', fresh: { unchanged: true } }), false)
  assert.equal(sideChatGone({ openId: 'sc-new', chats: CHATS, seen, botId: 'b', fresh: null }), false)
})

test('the Side screen sends through sideSendPlan, guards concurrent draft edits, and keeps the draft when the chat is gone', () => {
  const side = readFileSync(new URL('../side.tsx', import.meta.url), 'utf8')
  assert.match(side, /sideSendPlan\(\{ openId, chats, gone \}\)/)
  assert.match(side, /plan\.kind === 'new'/)
  assert.match(side, /sideChatGone\(/)
  assert.match(side, /const submittedVersion = draftVersionRef\.current/)
  assert.match(side, /if \(draftVersionRef\.current === submittedVersion\) setDraft\(''\)/)
  assert.match(side, /onChangeText=\{updateDraft\}/)
  assert.match(side, /useForegroundActive\(\)/)
  assert.match(side, /startChainedPoll\(/)
  assert.match(side, /immediate:\s*plan\.kind === 'loading' \|\| resumed/)
  assert.match(side, /call\('state', \{ since: -1, avatars: 'ref' \}\)/)
  assert.doesNotMatch(side, /setInterval\(/, 'Side polling uses chained timeouts instead of overlapping setInterval')
  assert.doesNotMatch(side, /if \(chat === undefined\) \{\s*const created = await call\('side-new'/, 'a missing open chat no longer silently creates another one')
})
