// Startup ChatGPT deferral: a background `chatgpt:status` sent while the Host boots
// must never invoke safeStorage / Keychain on the engine or team-loading critical path;
// it flushes automatically after the team window is revealed, and subsequent requests
// execute immediately.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, startWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

before(async () => {
  state.encryptionAvailable = true
  state.storageBackend = 'gnome_libsecret'
  // Seed an encrypted ChatGPT credential record so createChatGPTSignIn() would call
  // safeStorage.decryptString() immediately if invoked during startup.
  writeFileSync(
    join(paths.userData, 'chatgpt-signin.enc'),
    JSON.stringify({ version: 1, hostId: 'urn:uuid:11111111-2222-4333-8444-555555555555' }),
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

test('startup chatgpt:status is deferred past engine and team loading until window reveal, then replies cleanly', async () => {
  await waitFor(() => startWindows().length === 1, 'open the start window')
  await waitFor(() => hostState.starts === 1, 'start the Host')

  // Simulate ds-bot/src/host/chatgpt.js sending chatgpt:status mid-boot before Host ready.
  hostState.emitFromHost({ type: 'ds-bot:chatgpt', id: 'boot-status-1', method: 'chatgpt:status' })
  // Unknown methods must be ignored without opening the startup gate or touching safeStorage.
  hostState.emitFromHost({ type: 'ds-bot:chatgpt', id: 'bogus-0', method: 'chatgpt:unknown-method' })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(state.safeStorageCalls, [], 'safeStorage must not be called while Host is still booting')
  assert.equal(hostState.sent.some(m => m?.id === 'boot-status-1'), false, 'chatgpt:status must wait while engine boots')
  assert.equal(hostState.sent.some(m => m?.id === 'bogus-0'), false, 'unknown methods must be ignored')

  // Release Host boot -> engine is ready and team window begins loading.
  hostState.release()
  await waitFor(() => window()?.loaded.some(url => url.startsWith('http://127.0.0.1:')), 'load the team view')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(state.safeStorageCalls, [], 'safeStorage must stay deferred while the team view is still loading')
  assert.equal(hostState.sent.some(m => m?.id === 'boot-status-1'), false, 'chatgpt:status must stay queued until reveal')

  // Hand off and reveal the team window -> deferred chatgpt:status flushes automatically.
  await handOff()
  await waitFor(
    () => hostState.sent.some(m => m?.type === 'ds-bot:chatgpt-response' && m.id === 'boot-status-1'),
    'flush deferred chatgpt:status after reveal',
  )
  const reply = hostState.sent.find(m => m?.type === 'ds-bot:chatgpt-response' && m.id === 'boot-status-1')
  assert.equal(reply.error, undefined)
  assert.equal(reply.result?.state, 'signed-out')
  assert.ok(
    state.safeStorageCalls.some(call => call.method === 'decryptString'),
    'deferred init should read safeStorage once the team window is revealed',
  )

  // Post-reveal requests bypass deferral immediately.
  hostState.emitFromHost({ type: 'ds-bot:chatgpt', id: 'post-reveal-2', method: 'chatgpt:status' })
  await waitFor(
    () => hostState.sent.some(m => m?.type === 'ds-bot:chatgpt-response' && m.id === 'post-reveal-2'),
    'reply immediately to post-reveal chatgpt:status',
  )
})
