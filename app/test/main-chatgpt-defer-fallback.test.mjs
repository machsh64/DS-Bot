// Startup ChatGPT deferral fallback: if the team window does not reveal within
// DS_BOT_CHATGPT_DEFER_MS after engine ready, deferred `chatgpt:status` flushes via
// the bounded fallback timer so background routes are never starved.
// (Urgent non-status bypass is covered by main-chatgpt-urgent-bypass.test.mjs.)
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { startApp, startWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

before(async () => {
  process.env.DS_BOT_CHATGPT_DEFER_MS = '80'
  state.encryptionAvailable = true
  state.storageBackend = 'gnome_libsecret'
  writeFileSync(
    join(paths.userData, 'chatgpt-signin.enc'),
    JSON.stringify({ version: 1, hostId: 'urn:uuid:22222222-3333-4444-8555-666666666666' }),
    'utf8',
  )
  await startApp()
})

after(async () => {
  delete process.env.DS_BOT_CHATGPT_DEFER_MS
  if (state.tray && !state.tray.destroyed) {
    trayMenu().at(-1).click()
    await waitFor(() => state.tray.destroyed === true, 'quit after test')
  }
})

test('deferred chatgpt:status flushes via bounded fallback timer when team window has not revealed', async () => {
  await waitFor(() => startWindows().length === 1, 'open the start window')
  await waitFor(() => hostState.starts === 1, 'start the Host')

  // Emit before engine is ready: fallback timer must NOT start until engine is ready.
  hostState.emitFromHost({ type: 'ds-bot:chatgpt', id: 'boot-fallback-1', method: 'chatgpt:status' })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.deepEqual(state.safeStorageCalls, [], 'fallback timer must not fire before engine boot completes')
  assert.equal(hostState.sent.some(m => m?.id === 'boot-fallback-1'), false)

  // Once engine finishes booting, the 80ms fallback timer flushes the deferred status even without handOff().
  hostState.release()
  await waitFor(() => window()?.loaded.some(url => url.startsWith('http://127.0.0.1:')), 'load the team view')
  await waitFor(
    () => hostState.sent.some(m => m?.type === 'ds-bot:chatgpt-response' && m.id === 'boot-fallback-1'),
    'flush deferred chatgpt:status via fallback timer',
  )
  const reply = hostState.sent.find(m => m?.type === 'ds-bot:chatgpt-response' && m.id === 'boot-fallback-1')
  assert.equal(reply.error, undefined)
  assert.equal(reply.result?.state, 'signed-out')
})
