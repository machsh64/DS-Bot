import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

test('--updated launch retries single-instance lock until released, boots cleanly, and releases lock on quit', async () => {
  process.argv.push('--updated')
  process.env.DS_BOT_LOCK_WAIT_MS = '2000'
  process.env.DS_BOT_LOCK_RETRY_MS = '10'

  // Seed a handoff marker to verify primary startup clears it once the lock is acquired.
  const markerPath = join(paths.userData, 'update-handoff.json')
  writeFileSync(markerPath, JSON.stringify({ pid: process.pid + 1, at: Date.now(), reason: 'update' }))

  const calls = []
  app.requestSingleInstanceLock = (data) => {
    calls.push(data)
    return calls.length >= 4
  }

  await startApp()

  await waitFor(() => window() !== undefined, 'open the window after lock recovery')
  await waitFor(() => state.tray !== undefined, 'build the tray after lock recovery')

  assert.equal(state.exits.length, 0, 'must not exit while waiting for exiting predecessor to release lock')
  assert.equal(calls.length, 4, 'must retry until the 4th attempt acquires the lock')
  assert.equal(calls[0]?.attempt, 1)
  assert.equal(calls[0]?.handoffRetry, undefined, 'first probe notifies a live non-quitting instance once')
  assert.equal(calls[1]?.handoffRetry, true, 'subsequent retry probes suppress repeated focus steals')
  assert.equal(calls[3]?.attempt, 4)
  assert.equal(existsSync(markerPath), false, 'must clear update-handoff.json once primary instance acquires lock')

  const win = window()
  hostState.release()
  await handOff()

  // Handoff retry probes from another updating process must not spuriously re-focus a live window.
  const focusBefore = win.focused
  app.emit('second-instance', {}, ['DS Bot.exe', '--updated'], process.cwd(), { handoff: 'update', attempt: 2, handoffRetry: true })
  assert.equal(win.focused, focusBefore, 'handoffRetry probe must not steal focus repeatedly')

  // Normal second-instance activation still focuses the window.
  app.emit('second-instance', {}, ['DS Bot.exe'], process.cwd(), undefined)
  assert.equal(win.focused, focusBefore + 1)

  // Attach a one-shot will-quit blocker BEFORE starting quit so it actually runs after
  // before-quit finishes stopping the Host: a prevented will-quit must NOT drop the lock.
  let willQuitPreventCalls = 0
  const preventWillQuit = (event) => {
    willQuitPreventCalls += 1
    event.preventDefault()
  }
  app.on('will-quit', preventWillQuit)

  const focusWhileQuitting = win.focused
  trayMenu().at(-1).click()
  app.emit('second-instance', {}, ['DS Bot.exe', '--updated'], process.cwd(), { handoff: 'update', attempt: 1 })
  assert.equal(win.focused, focusWhileQuitting, 'quitting instance must ignore non-handoffRetry probes')

  await waitFor(() => willQuitPreventCalls === 1, 'reach and prevent will-quit once after Host stops')
  assert.equal(state.lockReleased ?? 0, 0, 'prevented will-quit must not drop the single-instance lock')
  app.off('will-quit', preventWillQuit)

  // Un-prevented quit releases the single-instance lock on the final quit event.
  app.quit()
  await waitFor(() => (state.lockReleased ?? 0) >= 1, 'quit must release the single-instance lock')
  await waitFor(() => state.tray.destroyed === true, 'dispose the tray')
  assert.equal(state.lockReleased, 1)

  const mainLog = readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')
  assert.match(mainLog, /acquired single-instance lock after 4 attempts/u)
})
