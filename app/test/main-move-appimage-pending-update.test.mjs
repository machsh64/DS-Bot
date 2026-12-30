// Regression test for versioned Linux AppImage data migration while an update is downloaded:
// relaunchApp() must disarm electron-updater's autoInstallOnAppQuit synchronously before
// app.quit() so AppImageUpdater.doInstall() does not unlink the running versioned $APPIMAGE
// and strand Electron's scheduled relaunch dead.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as updaterState, updater } from './helpers/fake-updater.mjs'
import { messageBoxes, startAct, startApp, startState, waitFor } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

const origPlatform = process.platform
const origArgv = process.argv
const origAppImage = process.env.APPIMAGE
const appImageDir = mkdtempSync(join(tmpdir(), 'ds-bot-appimage-bin-'))
const appImagePath = join(appImageDir, 'DS-Bot-0.4.12-linux-x86_64.AppImage')
writeFileSync(appImagePath, 'old-appimage')

Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
process.env.APPIMAGE = appImagePath
process.argv = ['/tmp/.mount_DS-Bot123/ds-bot', '--ds-bot-flag']

test('data move on versioned Linux AppImage disarms pending quit-install before app.quit()', async (t) => {
  const moveDir = mkdtempSync(join(tmpdir(), 'ds-bot-move-pending-'))
  t.after(() => {
    rmSync(moveDir, { recursive: true, force: true })
    rmSync(appImageDir, { recursive: true, force: true })
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
    process.argv = origArgv
    if (origAppImage === undefined) delete process.env.APPIMAGE
    else process.env.APPIMAGE = origAppImage
  })

  await startApp({ saved: { freeAtStart: Number.MAX_SAFE_INTEGER } })
  await waitFor(() => startState()?.place !== undefined, 'show the place line')
  await waitFor(() => updaterState.checks >= 1, 'start the update watcher')

  // Simulate electron-updater having finished downloading 0.4.13 and registering its
  // BaseUpdater.addQuitHandler() listener (which reads updater.autoInstallOnAppQuit on quit
  // and unlinks the old versioned $APPIMAGE before renaming the new version).
  updater.emit('update-downloaded', { version: '0.4.13' })
  assert.equal(updater.autoInstallOnAppQuit, true, 'downloaded update starts armed for quit-install')

  let autoInstallAtBeforeQuit
  let quitInstallRan = false
  let quitEmitted = false
  app.once('before-quit', () => {
    autoInstallAtBeforeQuit = updater.autoInstallOnAppQuit
  })
  app.on('quit', (_event, exitCode = 0) => {
    quitEmitted = true
    if (quitInstallRan || !updater.autoInstallOnAppQuit || exitCode !== 0) return
    quitInstallRan = true
    unlinkSync(appImagePath)
    writeFileSync(join(appImageDir, 'DS-Bot-0.4.13-linux-x86_64.AppImage'), 'new-appimage')
  })

  const to = join(moveDir, 'data')
  state.openAnswer = { canceled: false, filePaths: [to] }
  await startAct('pick', 'changePlace')
  await waitFor(() => startState().card?.kind === 'move', 'ask about the move')
  await startAct('answer', 'move')
  await waitFor(() => state.relaunches.length === 1 && quitEmitted, 'relaunch and quit after data move')

  assert.equal(autoInstallAtBeforeQuit, false, 'autoInstallOnAppQuit must be disarmed before before-quit runs')
  assert.equal(updater.autoInstallOnAppQuit, false, 'autoInstallOnAppQuit must stay false through quit')
  assert.equal(quitInstallRan, false, 'quit-install must not run during data-move relaunch')
  assert.equal(existsSync(appImagePath), true, 'versioned $APPIMAGE target must remain intact on disk')
  assert.deepEqual(state.relaunches, [{
    execPath: appImagePath,
    args: ['--ds-bot-flag'],
  }])
  assert.equal(JSON.parse(readFileSync(join(paths.userData, 'locations.json'), 'utf8')).dataDir, to)
  assert.deepEqual(messageBoxes(), [], 'no message box on the way')
})
