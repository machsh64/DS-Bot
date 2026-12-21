import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clearDrafts, keepDrafts } from './draft-state.ts'

const store = () => new Map<string, unknown>([
  ['view:s:1/form', { name: 'x' }],
  ['view:s:2/form', { name: 'y' }],
  ['question:s:1/custom', 'c'],
])

test('answering a card drops only its own drafts', () => {
  const drafts = store()
  clearDrafts(drafts, 'view:s:1')
  assert.deepEqual([...drafts.keys()], ['view:s:2/form', 'question:s:1/custom'])
  clearDrafts(drafts, undefined)
  assert.equal(drafts.size, 2)
})

test('a request that stops waiting takes its typed input with it', () => {
  const drafts = store()
  keepDrafts(drafts, 'view:', ['view:s:2'])
  assert.deepEqual([...drafts.keys()], ['view:s:2/form', 'question:s:1/custom'])
  keepDrafts(drafts, 'view:', [''])
  assert.deepEqual([...drafts.keys()], ['question:s:1/custom'])
})

test('secret plaintext never enters the draft store', () => {
  const cards = readFileSync(new URL('./pending-cards.tsx', import.meta.url), 'utf8')
  const body = cards.slice(cards.indexOf('export function SecretBody'), cards.indexOf('export function secretTitle'))
  assert.doesNotMatch(body, /usePersistentState/)
  assert.doesNotMatch(body, /clearDrafts|keepDrafts|useDrafts/)
  assert.match(body, /useSensitiveWipe/)
  // The question body is the non-sensitive counterpart: its drafts are keyed per
  // session and question so group cards never share input.
  const question = cards.slice(cards.indexOf('export function QuestionBody'), cards.indexOf('export function SecretBody'))
  assert.match(question, /usePersistentState/)
  assert.match(question, /`question:\$\{sessionId\}:\$\{question.id\}`/)
})

test('past cards are told apart by their row, and no store outlives its chat', () => {
  const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
  assert.match(read('./items.tsx'), /draftId=\{rowKey\}/)
  assert.match(read('../Chat.tsx'), /<Item rowKey=\{row\.rawKey\}/)
  assert.match(read('../Chat.tsx'), /useMemo<Drafts>\(\(\) => new Map\(\), \[chatKey\]\)/)
  assert.doesNotMatch(read('./draft-state.ts'), /^const \w+ = new Map/m)
})
