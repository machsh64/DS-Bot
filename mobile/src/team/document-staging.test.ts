import assert from 'node:assert/strict'
import { test } from 'node:test'
import { probeDocumentStaging } from './document-staging.ts'

test('legacy hosts distinguish rejected input from unavailable staging without accepting a file', async () => {
  for (const code of ['bot/invalid', 'bot/refused', 'bot/unavailable']) {
    const supported = await probeDocumentStaging(async (endpoint, payload) => {
      assert.equal(endpoint, 'stage-file')
      assert.deepEqual(payload, {})
      throw Object.assign(new Error(), { code })
    })
    assert.equal(supported, code === 'bot/invalid')
  }
})
