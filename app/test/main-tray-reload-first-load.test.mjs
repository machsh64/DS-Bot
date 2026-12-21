// The tray's 「Reload team view」 for a team view that hung on its first load (#3241).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { app, paths } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { startApp, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

const log = () => readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')

before(async () => {
  await startApp()
  await waitFor(() => window() !== undefined, 'build the team window')
  hostState.release()
  await waitFor(() => window().loaded.some(url => url.startsWith('http://127.0.0.1:')), 'load the team view')
})

after(() => app.quit())

test('a team view that hangs before it is ready is stopped and loaded again from the tray', async () => {
  const win = window()
  const contents = win.webContents
  const loads = win.loaded.length
  const reloads = contents.reloads
  contents.emit('unresponsive')
  trayMenu().find(item => item.label === 'Reload team view').click()
  assert.equal(contents.forcedCrashes, 1)
  await waitFor(() => win.loaded.length > loads || contents.reloads > reloads, 'load the stopped team view again', 3000)
  await waitFor(() => /main renderer gone \(reason=killed/u.test(log()), 'log the stopped renderer')
})
