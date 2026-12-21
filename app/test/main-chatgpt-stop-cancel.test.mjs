// Quitting (`before-quit` -> `stopHost()`) while a startup `chatgpt:status` is still
// deferred must cancel its fallback timer immediately so `safeStorage` / Keychain is
// never invoked during shutdown even if `host.stop()` takes longer than the defer cap.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { paths, state } from './helpers/fake-electron.mjs'
import { HostProcess, state as hostState } from './helpers/fake-host-process.mjs'
import { startApp, startWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

let origStop
before(async () => {
  process.env.DS_BOT_CHATGPT_DEFER_MS = '250'
  origStop = HostProcess.prototype.stop
  HostProcess.prototype.stop = async function slowStop() {
    await new Promise(resolve => setTimeout(resolve, 400))
    return origStop.call(this)
  }
  state.encryptionAvailable = true
  state.storageBackend = 'gnome_libsecret'
  writeFileSync(
    join(paths.userData, 'chatgpt-signin.enc'),
    JSON.stringify({ version: 1, hostId: 'urn:uuid:44444444-5555-4666-8777-888888888888' }),
    'utf8',
  )
  await startApp()
})

after(() => {
  delete process.env.DS_BOT_CHATGPT_DEFER_MS
  if (origStop) HostProcess.prototype.stop = origStop
})

test('stopHost() cancels deferred chatgpt:status timer before slow host shutdown completes', async () => {
  await waitFor(() => startWindows().length === 1, 'open the start window')
  await waitFor(() => hostState.starts === 1, 'start the Host')

  hostState.emitFromHost({ type: 'ds-bot:chatgpt', id: 'boot-quit-1', method: 'chatgpt:status' })
  hostState.release()
  await waitFor(() => window()?.loaded.some(url => url.startsWith('http://127.0.0.1:')), 'load the team view')

  // Trigger quit BEFORE the 250ms fallback fires; host.stop() sleeps 400ms (past the 250ms mark).
  assert.deepEqual(state.safeStorageCalls, [], 'safeStorage must still be untouched right before Quit')
  trayMenu().at(-1).click()
  await waitFor(() => state.tray.destroyed === true, 'complete slow quit')
  assert.deepEqual(state.safeStorageCalls, [], 'safeStorage must never be called while stopHost() is shutting down')
  assert.equal(hostState.sent.some(m => m?.id === 'boot-quit-1'), false, 'cancelled gate must not reply to stopped host')
})
