import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { startApp } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

test('normal non-update second instance exits immediately on first lock failure without waiting', async () => {
  process.env.DS_BOT_LOCK_WAIT_MS = '10000'
  process.env.DS_BOT_LOCK_RETRY_MS = '100'

  let attempts = 0
  app.requestSingleInstanceLock = () => {
    attempts += 1
    return false
  }

  const startedAt = Date.now()
  await startApp()
  const elapsedMs = Date.now() - startedAt

  assert.equal(attempts, 1, 'normal second instance must probe lock only once')
  assert.deepEqual(state.exits, [0], 'normal second instance must exit synchronously')
  assert.ok(elapsedMs < 1000, `normal second instance must not wait (took ${String(elapsedMs)} ms)`)
  assert.equal(state.windows.length, 0)
  assert.equal(state.tray, undefined)
  assert.equal(hostState.starts, 0)
})
