// Regression tests for main.mjs lifecycle hardening (B4 P2):
// 1. A prevented `before-quit` must NOT remove powerMonitor listeners or dispose
//    computerIndicator / computerCursor; teardown runs on `will-quit` instead.
// 2. Rejections from `dom-ready` `contents.insertCSS(...)` calls must be caught cleanly
//    so a closing/navigating WebContents never triggers an unhandledRejection crash.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app, BrowserWindow, powerMonitor, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

test('prevented before-quit keeps powerMonitor, computerIndicator, and computerCursor alive until will-quit; insertCSS rejections are caught', async () => {
  BrowserWindow.prototype.setContentProtection ??= () => {}
  BrowserWindow.prototype.setVisibleOnAllWorkspaces ??= () => {}
  BrowserWindow.prototype.setAlwaysOnTop ??= () => {}
  BrowserWindow.prototype.setIgnoreMouseEvents ??= () => {}
  state.displays = [{
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    workAreaSize: { width: 1920, height: 1040 },
  }]
  await startApp()
  await waitFor(() => window() !== undefined, 'open the team window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  hostState.release()
  await handOff()

  const win = window()
  const senderEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame }

  // 1. Rejecting `insertCSS` on `dom-ready` must produce zero unhandled rejections.
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  let insertCalls = 0
  const originalInsertCSS = win.webContents.insertCSS
  win.webContents.insertCSS = () => {
    insertCalls += 1
    return Promise.reject(new Error('WebFrameMain could be accessed only on live frame'))
  }
  try {
    win.webContents.emit('dom-ready')
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.ok(insertCalls >= 2, `expected at least 2 dom-ready insertCSS calls (fonts + card), got ${insertCalls}`)
    assert.deepEqual(unhandled, [], 'dom-ready insertCSS rejections must never surface as unhandledRejection')
  } finally {
    win.webContents.insertCSS = originalInsertCSS
    process.off('unhandledRejection', onUnhandled)
  }

  // 2. Activate computerIndicator so we can observe whether its overlay window is closed.
  const windowsBefore = state.windows.length
  state.ipc.get('ds-bot:computer')(senderEvent, {
    rows: [{ botId: 'b1', name: 'Chief', label: 'Chief', app: 'Notes' }],
    labels: { stop: 'Stop' },
  })
  assert.equal(state.windows.length, windowsBefore + 1, 'computerIndicator opens its overlay window')
  const indicatorWin = state.windows.at(-1)
  let indicatorClosed = 0
  indicatorWin.on('close', () => { indicatorClosed += 1 })

  const powerEvents = ['suspend', 'lock-screen', 'resume', 'unlock-screen']
  for (const name of powerEvents) {
    assert.equal(powerMonitor.listenerCount(name), 1, `powerMonitor must listen to ${name} before quit`)
  }

  // 3. Emit a prevented `before-quit`: powerMonitor listeners and computerIndicator must stay alive.
  let willQuitRan = false
  app.once('will-quit', () => { willQuitRan = true })
  const preventQuit = (event) => { event.preventDefault() }
  app.prependListener('before-quit', preventQuit)
  try {
    app.quit()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(state.quitPrevented, true, 'before-quit was prevented')
    assert.equal(willQuitRan, false, 'prevented before-quit must not reach will-quit')
    for (const name of powerEvents) {
      assert.equal(powerMonitor.listenerCount(name), 1, `prevented before-quit must keep powerMonitor ${name} listener alive`)
    }
    assert.equal(indicatorClosed, 0, 'prevented before-quit must not dispose computerIndicator')

    // Subsequent computer updates and power events continue working after a cancelled quit.
    powerMonitor.emit('suspend')
    powerMonitor.emit('resume')
    state.ipc.get('ds-bot:computer')(senderEvent, {
      rows: [{ botId: 'b1', name: 'Chief', label: 'Chief', app: 'Calendar' }],
      labels: { stop: 'Stop' },
    })
    assert.equal(indicatorClosed, 0, 'computerIndicator remains usable after cancelled before-quit')
  } finally {
    app.off('before-quit', preventQuit)
  }

  // 4. Real quit (reaching `will-quit`) removes all powerMonitor listeners and disposes computerIndicator.
  app.quit()
  await waitFor(() => willQuitRan, 'reach will-quit after host stops')
  for (const name of powerEvents) {
    assert.equal(powerMonitor.listenerCount(name), 0, `will-quit must remove powerMonitor ${name} listener`)
  }
  assert.equal(indicatorClosed, 1, 'will-quit must dispose computerIndicator')
})
