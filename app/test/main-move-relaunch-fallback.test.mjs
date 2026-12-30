// On Linux outside an AppImage (e.g. a .deb install with APPIMAGE unset), a data move falls
// back to bare app.relaunch() without overriding execPath.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { paths, state } from './helpers/fake-electron.mjs'
import { messageBoxes, moveFromStart, waitFor } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

const origPlatform = process.platform
const origAppImage = process.env.APPIMAGE
const origUpdateUrl = process.env.DS_BOT_UPDATE_URL
Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
process.env.DS_BOT_UPDATE_URL = 'data:application/json,%5B%5D'

test('data move uses bare app.relaunch() on non-AppImage Linux', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-move-linux-deb-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
    if (origAppImage === undefined) delete process.env.APPIMAGE
    else process.env.APPIMAGE = origAppImage
    if (origUpdateUrl === undefined) delete process.env.DS_BOT_UPDATE_URL
    else process.env.DS_BOT_UPDATE_URL = origUpdateUrl
  })

  const to = join(dir, 'data')
  await moveFromStart(to, {
    // startApp() fills APPIMAGE on Linux by default; clear it before runMove() to simulate a .deb.
    before: () => { delete process.env.APPIMAGE },
  })
  await waitFor(() => state.relaunches.length === 1, 'relaunch after moving data')

  assert.deepEqual(state.relaunches, [undefined])
  assert.equal(JSON.parse(readFileSync(join(paths.userData, 'locations.json'), 'utf8')).dataDir, to)
  assert.deepEqual(messageBoxes(), [], 'no message box on the way')
})
