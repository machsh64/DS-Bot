import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

test('fresh update-handoff.json marker retries single-instance lock even without --updated flag', async () => {
  process.env.DS_BOT_LOCK_WAIT_MS = '2000'
  process.env.DS_BOT_LOCK_RETRY_MS = '10'

  const markerPath = join(paths.userData, 'update-handoff.json')
  writeFileSync(markerPath, JSON.stringify({ pid: process.pid + 1, at: Date.now(), reason: 'relaunch' }))

  let attempts = 0
  app.requestSingleInstanceLock = () => {
    attempts += 1
    return attempts >= 3
  }

  await startApp()

  await waitFor(() => window() !== undefined, 'open the window after marker-triggered lock retry')
  await waitFor(() => state.tray !== undefined, 'build the tray')

  assert.equal(attempts, 3)
  assert.equal(state.exits.length, 0)
  assert.equal(existsSync(markerPath), false, 'must clear marker once lock is acquired')

  // While the start window is open, a normal second-instance probe focuses it,
  // whereas once quitting begins (shell.isQuitting() === true) even a non-handoffRetry
  // first probe must NOT re-focus the still-open start window.
  const startWin = state.windows.find(w => (w.options.webPreferences?.additionalArguments ?? []).some(a => a.startsWith('--ds-bot-start=')))
  assert.ok(startWin, 'expected an open start window before hand-off')
  const focusBefore = startWin.focused
  app.emit('second-instance', {}, ['DS Bot.exe'], process.cwd(), undefined)
  assert.equal(startWin.focused, focusBefore + 1, 'normal probe focuses the open start window')

  const focusWhileQuitting = startWin.focused
  const shownWhileQuitting = startWin.shown
  app.quit()
  assert.equal(startWin.destroyed, false, 'start window stays open while Host stops asynchronously')
  app.emit('second-instance', {}, ['DS Bot.exe', '--updated'], process.cwd(), { handoff: 'update', attempt: 1 })
  assert.equal(startWin.focused, focusWhileQuitting, 'shell.isQuitting() must suppress startWindow.focus()')
  assert.equal(startWin.shown, shownWhileQuitting, 'shell.isQuitting() must not re-show start window')
  await waitFor(() => state.tray.destroyed === true, 'dispose the tray')

  const mainLog = readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')
  assert.match(mainLog, /acquired single-instance lock after 3 attempts.*handoff=marker:relaunch/u)
})
