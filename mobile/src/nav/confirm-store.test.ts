import assert from 'node:assert/strict'
import { test } from 'node:test'
import { askConfirm, claimConfirm, hostConfirm, settleConfirm, type ConfirmRequest } from './confirm-store.ts'

const request = (title: string): ConfirmRequest => ({ title, action: 'Delete', onConfirm: () => {} })

test('a question reaches the mounted panel, and with none mounted the caller hears so and asks its own way', () => {
  const shown: string[] = []
  assert.equal(askConfirm(request('early')), false)
  const release = hostConfirm(asked => { shown.push(asked.title) })
  assert.equal(askConfirm(request('Delete Chief?')), true)
  release()
  assert.equal(askConfirm(request('late')), false)
  assert.deepEqual(shown, ['Delete Chief?'])
})

test('a panel that unmounts late does not silence the one that replaced it', () => {
  const shown: string[] = []
  const releaseOld = hostConfirm(() => shown.push('old'))
  const releaseNew = hostConfirm(() => shown.push('new'))
  releaseOld()
  assert.equal(askConfirm(request('Delete Chief?')), true)
  assert.deepEqual(shown, ['new'])
  releaseNew()
})

test('a double tap asks once, and the question can be asked again once settled', () => {
  const first = request('Delete Chief?')
  assert.equal(claimConfirm(first), true)
  assert.equal(claimConfirm(request('Delete Chief?')), false)
  assert.equal(claimConfirm(request('Delete Coder?')), true)
  settleConfirm(first)
  assert.equal(claimConfirm(request('Delete Chief?')), true)
  hostConfirm(() => {})()
  assert.equal(claimConfirm(request('Delete Coder?')), true)
})
