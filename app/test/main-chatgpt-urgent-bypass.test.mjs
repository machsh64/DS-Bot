// Non-`chatgpt:status` IPC requests bypass startup deferral immediately and flush
// any previously queued `chatgpt:status` requests ahead of them in FIFO order.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { startApp, startWindows, trayMenu, waitFor } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

before(async () => {
  state.encryptionAvailable = true
  state.storageBackend = 'gnome_libsecret'
  writeFileSync(
    join(paths.userData, 'chatgpt-signin.enc'),
    JSON.stringify({ version: 1, hostId: 'urn:uuid:33333333-4444-4555-8666-777777777777' }),
    'utf8',
  )
  await startApp()
})

after(async () => {
  if (state.tray && !state.tray.destroyed) {
    trayMenu().at(-1).click()
    await waitFor(() => state.tray.destroyed === true, 'quit after test')
  }
})

test('explicit non-status ChatGPT request immediately flushes deferred startup status in FIFO order', async () => {
  await waitFor(() => startWindows().length === 1, 'open the start window')
  await waitFor(() => hostState.starts === 1, 'start the Host')

  // Background startup status stays deferred while Host is still booting.
  hostState.emitFromHost({ type: 'ds-bot:chatgpt', id: 'queued-status-1', method: 'chatgpt:status' })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(state.safeStorageCalls, [])
  assert.equal(hostState.sent.length, 0)

  // Explicit user-initiated request (`chatgpt:cancel`) opens the gate immediately without waiting for reveal.
  hostState.emitFromHost({ type: 'ds-bot:chatgpt', id: 'urgent-cancel-2', method: 'chatgpt:cancel' })
  await waitFor(
    () => hostState.sent.filter(m => m?.type === 'ds-bot:chatgpt-response').length === 2,
    'reply to both queued status and urgent cancel immediately',
  )
  const replies = hostState.sent.filter(m => m?.type === 'ds-bot:chatgpt-response')
  assert.deepEqual(replies.map(r => r.id), ['queued-status-1', 'urgent-cancel-2'])
  assert.equal(replies[0].result?.state, 'signed-out')
  assert.equal(replies[1].result?.state, 'signed-out')
})
