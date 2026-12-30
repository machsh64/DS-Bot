// End-to-end main-process IPC contract for desktop version rollback:
// listing older versions, downloading without arming quit-install, cancelling cleanly,
// and persisting autoUpdate=false + target channel in update-prefs.json only on install commit.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { HostProcess, state as hostState } from './helpers/fake-host-process.mjs'
import { state as updaterState, updater } from './helpers/fake-updater.mjs'
import { handOff, startApp, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

Object.defineProperty(process, 'platform', { value: 'win32' })
app.getVersion = () => '0.4.16-alpha.5'

const winEvent = (win) => {
  win.webContents.mainFrame.url = win.url
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame }
}

test('main IPC lists versions, downloads/cancels rollback, and persists autoUpdate=false + target channel on install', async () => {
  mkdirSync(paths.userData, { recursive: true })
  writeFileSync(join(paths.userData, 'update-prefs.json'), JSON.stringify({ autoUpdate: true, channel: 'alpha' }))

  updater.listVersions = async () => ({
    supported: true,
    canInstall: true,
    versions: [
      { version: '0.4.16-alpha.4', tag: 'v0.4.16-alpha.4', prerelease: true, canInstall: true },
      { version: '0.4.15', tag: 'v0.4.15', prerelease: false, canInstall: true },
    ],
  })
  let resolveDownload = null
  let discarded = 0
  let stagedRollback = null
  updater.getStagedRollbackVersion = () => stagedRollback
  updater.discardRollback = () => { discarded += 1; stagedRollback = null }
  updater.downloadRollback = async (version, token) => {
    updater.emit('download-progress', { percent: 50, transferred: 50 * 1024 * 1024, total: 100 * 1024 * 1024 })
    await new Promise((resolve, reject) => {
      resolveDownload = resolve
      token?.onCancel?.(() => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })))
    })
    if (token?.cancelled) return []
    stagedRollback = version
    updater.emit('update-downloaded', { version, isRollback: true })
    return ['C:\\fake\\DS-Bot-0.4.15-win-x64.exe']
  }

  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  const win = window()
  hostState.release()
  await handOff()

  const listed = await state.ipc.get('ds-bot:app-update-versions')(winEvent(win), { fresh: true })
  assert.equal(listed.supported, true)
  assert.equal(listed.canInstall, true)
  assert.deepEqual(listed.versions.map(v => v.version), ['0.4.16-alpha.4', '0.4.15'])

  await assert.rejects(() => state.ipc.get('ds-bot:app-update-rollback')(winEvent(win), ''), /non-empty string/u)
  await assert.rejects(() => state.ipc.get('ds-bot:app-update-rollback')(winEvent(win), '0.4.16-alpha.5'), /older/u)

  // Start rollback download, then cancel before completion -> prefs remain untouched.
  const started = await state.ipc.get('ds-bot:app-update-rollback')(winEvent(win), '0.4.15')
  assert.equal(started.phase, 'downloading')
  assert.equal(started.action, 'rollback')
  assert.equal(started.version, '0.4.15')
  assert.equal(updaterState.autoInstallOnAppQuit, false)

  const cancelled = await state.ipc.get('ds-bot:app-update-cancel-rollback')(winEvent(win))
  assert.equal(cancelled.phase, 'idle')
  assert.ok(discarded >= 1)
  assert.equal(
    await state.ipc.get('ds-bot:app-update-install')(winEvent(win)),
    false,
    'app-update-install IPC must return false when no update/rollback is downloaded',
  )
  assert.deepEqual(
    JSON.parse(readFileSync(join(paths.userData, 'update-prefs.json'), 'utf8')),
    { autoUpdate: true, channel: 'alpha' },
    'cancelling rollback must not alter update-prefs.json',
  )

  // Start rollback to 0.4.15 again and complete download -> ready, no modal card, prefs still untouched.
  resolveDownload = null
  await state.ipc.get('ds-bot:app-update-rollback')(winEvent(win), '0.4.15')
  await waitFor(() => typeof resolveDownload === 'function', 'wait for downloadRollback')
  resolveDownload()
  await waitFor(async () => (await state.ipc.get('ds-bot:app-update-state')(winEvent(win)))?.phase === 'downloaded', 'rollback downloaded')

  const ready = await state.ipc.get('ds-bot:app-update-state')(winEvent(win))
  assert.equal(ready.action, 'rollback')
  assert.equal(ready.version, '0.4.15')
  assert.equal(ready.autoInstall, false)
  assert.equal(updaterState.autoInstallOnAppQuit, false)
  assert.deepEqual(windowCards(win), [], 'rollback completion must not pop a forced restart card')
  assert.deepEqual(
    JSON.parse(readFileSync(join(paths.userData, 'update-prefs.json'), 'utf8')),
    { autoUpdate: true, channel: 'alpha' },
    'update-prefs.json only flips when the user explicitly commits Restart to roll back',
  )

  // Explicit install commits autoUpdate=false + channel=stable (matching 0.4.15) and calls quitAndInstall.
  // A channel change IPC arriving while beforeInstall() is shutting down Host must not overwrite prefs or abort rollback.
  let releaseStop = null
  const origStop = HostProcess.prototype.stop
  HostProcess.prototype.stop = async function (...args) {
    await new Promise((resolve) => { releaseStop = resolve })
    return await origStop.apply(this, args)
  }
  try {
    const installPromise = state.ipc.get('ds-bot:app-update-install')(winEvent(win))
    await waitFor(() => typeof releaseStop === 'function', 'wait for beforeInstall host stop')
    // Prefs are not mutated until beforeInstall completes, and channel/autoUpdate IPCs
    // during rollback handoff must be ignored instead of mutating prefs or aborting rollback.
    await state.ipc.get('ds-bot:app-update-channel')(winEvent(win), 'stable')
    await state.ipc.get('ds-bot:app-update-auto')(winEvent(win), false)
    assert.deepEqual(
      JSON.parse(readFileSync(join(paths.userData, 'update-prefs.json'), 'utf8')),
      { autoUpdate: true, channel: 'alpha' },
      'channel/autoUpdate IPCs during rollback handoff must be ignored without touching prefs',
    )
    releaseStop()
    assert.equal(await installPromise, true, 'app-update-install IPC must return true when install commits')
  } finally {
    HostProcess.prototype.stop = origStop
  }
  assert.deepEqual(
    JSON.parse(readFileSync(join(paths.userData, 'update-prefs.json'), 'utf8')),
    { autoUpdate: false, channel: 'stable' },
  )
  assert.equal(updaterState.quitAndInstall.length, 1)
  assert.deepEqual(updaterState.quitAndInstall[0], [true, true])
})

test('the app ends cleanly', async () => {
  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
