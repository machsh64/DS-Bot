// The tray's 「Reload team view」 for a team view that hung before its first load came through (#3241).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { startApp, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

const log = () => readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')

before(async () => {
  await startApp()
  await waitFor(() => window() !== undefined, 'build the team window')
  state.holdLoads = true
  hostState.release()
  await waitFor(() => window().loaded.some(url => url.includes('token=')), 'start the first load')
  state.holdLoads = false
})

after(() => app.quit())

test('a team view that hangs before its first load comes through is stopped and loaded again', async () => {
  const win = window()
  const contents = win.webContents
  const loads = win.loaded.length
  contents.emit('unresponsive')
  trayMenu().find(item => item.label === 'Reload team view').click()
  assert.equal(contents.forcedCrashes, 1)
  await waitFor(() => win.loaded.length > loads, 'load the team view again', 3000)
  assert.ok(win.loaded.at(-1).startsWith('http://127.0.0.1:') && !win.loaded.at(-1).includes('token='), 'the spent launch URL is not used again')
  await waitFor(() => /main renderer gone \(reason=killed/u.test(log()), 'log the stopped renderer')
})
