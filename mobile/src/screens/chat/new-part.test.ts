import assert from 'node:assert/strict'
import test from 'node:test'
import { NEW_PART_ARGS_REFUSAL, NEW_PART_ATTACHMENT_REFUSAL, NEW_PART_BROWSER_REFUSAL, NEW_PART_GROUP_REFUSAL, newPartCommand, pageArchived, sendPart } from './new-part.ts'
import { setLang, t } from '../../ui/i18n.ts'

const dm = { chat: 'bot' as const, attachments: 0, allowed: true }

test('bare /new-part and its aliases in a Bot chat start a new part', () => {
  assert.deepEqual(newPartCommand('/new-part', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('  /NEW-PART  ', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('/换段', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('/换到新的一段', dm), { kind: 'run' })
})

test('ordinary text, look-alikes and DSH Agent chats are sent as messages', () => {
  assert.deepEqual(newPartCommand('hello', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('/new-partner', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('please /new-part', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, chat: 'agent' }), { kind: 'none' })
  assert.deepEqual(newPartCommand('hello', { ...dm, chat: 'group' }), { kind: 'none' })
})

test('/new-part in a group chat is refused and never sent to the group', () => {
  assert.deepEqual(newPartCommand('/new-part', { ...dm, chat: 'group' }), { kind: 'refuse', message: NEW_PART_GROUP_REFUSAL })
  assert.deepEqual(newPartCommand('/new-part @Coder', { ...dm, chat: 'group' }), { kind: 'refuse', message: NEW_PART_GROUP_REFUSAL })
  assert.deepEqual(newPartCommand('/换段', { ...dm, chat: 'group' }), { kind: 'refuse', message: NEW_PART_GROUP_REFUSAL })
})

test('/new-part with arguments, attachments or from a browser is refused and kept', () => {
  assert.deepEqual(newPartCommand('/new-part now', dm), { kind: 'refuse', message: NEW_PART_ARGS_REFUSAL })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, attachments: 1 }), { kind: 'refuse', message: NEW_PART_ATTACHMENT_REFUSAL })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, allowed: false }), { kind: 'refuse', message: NEW_PART_BROWSER_REFUSAL })
})

test('every refusal has a Chinese translation', () => {
  setLang('zh')
  try {
    for (const message of [NEW_PART_ARGS_REFUSAL, NEW_PART_ATTACHMENT_REFUSAL, NEW_PART_BROWSER_REFUSAL, NEW_PART_GROUP_REFUSAL]) {
      assert.notEqual(t(message), message)
    }
  } finally {
    setLang('system')
  }
})

test('after a new part from Bot details, messages go to the Bot\'s new part, not the archived page', () => {
  assert.equal(pageArchived('s-old', 's-new', ['s-old']), true)
  assert.equal(sendPart({ shown: 's-old', current: 's-new', parts: ['s-old'], fallback: 's-old' }), 's-new')
})

test('a page newer than a lagging team snapshot keeps its part', () => {
  assert.equal(pageArchived('s-new', 's-old', []), false)
  assert.equal(sendPart({ shown: 's-new', current: 's-old', parts: [], fallback: 's-new' }), 's-new')
})

test('a part this chat just started wins until the page catches up', () => {
  assert.equal(sendPart({ started: 's-new', shown: 's-old', current: 's-old', parts: [], fallback: 's-old' }), 's-new')
  assert.equal(sendPart({ shown: 's-a', current: 's-a', parts: [], fallback: 's-a' }), 's-a')
})

test('a started part that has already been archived does not wedge sends', () => {
  assert.equal(sendPart({ started: 's-2', shown: 's-3', current: 's-3', parts: ['s-1', 's-2'], fallback: 's-3' }), 's-3')
  assert.equal(sendPart({ started: 's-2', shown: 's-1', current: 's-3', parts: ['s-1', 's-2'], fallback: 's-1' }), 's-3')
})
