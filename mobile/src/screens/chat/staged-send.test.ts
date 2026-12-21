import assert from 'node:assert/strict'
import { test } from 'node:test'
import { queueStagedSend } from './staged-send.ts'

test('staged sends wait for the same host, even on failure, but not for another host', async () => {
  const order: string[] = []
  let finish!: () => void
  const ready = new Promise<void>(resolve => { finish = resolve })
  const first = queueStagedSend('host-a', async () => {
    order.push('first staging')
    await ready
    order.push('first failed')
    throw new Error('send failed')
  })
  const failed = assert.rejects(first, /send failed/)
  const second = queueStagedSend('host-a', async () => { order.push('second staging') })
  await queueStagedSend('host-b', async () => { order.push('other host') })
  assert.deepEqual(order, ['first staging', 'other host'])
  finish()
  await Promise.all([failed, second])
  assert.deepEqual(order, ['first staging', 'other host', 'first failed', 'second staging'])
})
