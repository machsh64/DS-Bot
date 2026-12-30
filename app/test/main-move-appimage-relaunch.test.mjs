// A data move on Linux AppImage must relaunch via the persistent $APPIMAGE path rather than
// bare app.relaunch(), because bare relaunch targets process.execPath inside the ephemeral FUSE
// mount (/tmp/.mount_...) that unmounts as soon as this process quits.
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
const origArgv = process.argv
const origAppImage = process.env.APPIMAGE
Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
process.env.APPIMAGE = '/opt/DS-Bot.AppImage'
process.argv = ['/tmp/.mount_DS-Bot123/ds-bot', '--ds-bot-flag', '--', 'extra']

test('data move relaunches through persistent $APPIMAGE with preserved args on Linux AppImage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-move-appimage-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
    process.argv = origArgv
    if (origAppImage === undefined) delete process.env.APPIMAGE
    else process.env.APPIMAGE = origAppImage
  })

  const to = join(dir, 'data')
  await moveFromStart(to)
  await waitFor(() => state.relaunches.length === 1, 'relaunch after moving data')

  assert.deepEqual(state.relaunches, [{
    execPath: '/opt/DS-Bot.AppImage',
    args: ['--ds-bot-flag', '--', 'extra'],
  }])
  assert.equal(JSON.parse(readFileSync(join(paths.userData, 'locations.json'), 'utf8')).dataDir, to)
  const marker = JSON.parse(readFileSync(join(paths.userData, 'update-handoff.json'), 'utf8'))
  assert.equal(marker.reason, 'relaunch')
  assert.deepEqual(messageBoxes(), [], 'no message box on the way')
})
