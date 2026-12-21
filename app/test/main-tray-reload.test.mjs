// The tray's 「Reload team view」 and the crash dumps of the team window's renderer (#3241).
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, teamWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'
import { minidump } from './helpers/minidump.mjs'

await installHooks()

let win
let contents
const mainFrameEvent = () => ({ sender: contents, senderFrame: contents.mainFrame })
// Each load is a new renderer process with its own id, as its crash dump records.
const loaded = () => {
  contents.crashed = false
  contents.osPid = contents.osPid > 0 ? contents.osPid + 1 : 1000
  contents.emit('did-finish-load')
  state.ipc.get('ds-bot:ready')(mainFrameEvent())
}
const log = () => readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')
const reloadItem = () => trayMenu().find(item => item.label === 'Reload team view' || item.label === '重新载入团队界面')
const hostUntouched = (before) => {
  assert.equal(hostState.starts, before.starts)
  assert.equal(hostState.stops, before.stops)
  assert.equal(hostState.sent.length, before.sent)
  assert.equal(teamWindows().length, 1)
}
const asks = () => contents.sent.filter(([channel]) => channel === 'ds-bot:reload-team').map(([, ask]) => ask)
const answer = (id, verdict) => { state.ipc.get('ds-bot:reload-team-reply')(mainFrameEvent(), { id, verdict }) }
const hostNow = () => ({ starts: hostState.starts, stops: hostState.stops, sent: hostState.sent.length })

before(async () => {
  await startApp()
  await waitFor(() => window() !== undefined, 'build the team window')
  win = window()
  contents = win.webContents
  hostState.release()
  await handOff()
  const url = new URL(win.url)
  url.searchParams.delete('token')
  win.url = url.href
  contents.mainFrame.url = url.href
  loaded()
})

after(() => app.quit())

test('Crashpad keeps crash dumps locally from the start and never uploads them', async () => {
  assert.deepEqual(state.crashReporter, { uploadToServer: false })
  await waitFor(() => /crash dumps are kept in /u.test(log()), 'log where the crash dumps go')
})

test('the tray reloads the team view without restarting the Host', async () => {
  const item = reloadItem()
  assert.ok(item, 'the tray has a Reload team view entry')
  const before = hostNow()
  const reloads = contents.reloads
  const asked = asks().length
  item.click()
  await waitFor(() => asks().length === asked + 1, 'ask the page before reloading it')
  answer(asks().at(-1).id, 'go')
  await waitFor(() => contents.reloads === reloads + 1, 'reload the team view from the tray', 1500)
  hostUntouched(before)
  assert.equal(contents.forcedCrashes, 0, 'a page that still answers is not stopped')
  await waitFor(() => /reloading the team view from the tray/u.test(log()), 'log the tray reload')
  loaded()
})

test('the tray waits while the page confirms dropping unsent attachments, and a cancel keeps it', async () => {
  const reloads = contents.reloads
  reloadItem().click()
  await waitFor(() => asks().length > 0 && contents.reloads === reloads, 'ask the page')
  const { id } = asks().at(-1)
  answer(id, 'asking')
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(contents.reloads, reloads, 'no reload while the page asks')
  answer(id, 'cancel')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(contents.reloads, reloads, 'a cancelled reload keeps the page and its attachments')
  reloadItem().click()
  await waitFor(() => asks().at(-1).id !== id, 'ask again')
  answer(asks().at(-1).id, 'asking')
  answer(asks().at(-1).id, 'go')
  await waitFor(() => contents.reloads === reloads + 1, 'reload once confirmed', 1500)
  loaded()
})

test('a preview still loading in the page does not skip asking about unsent attachments', async () => {
  const reloads = contents.reloads
  const asked = asks().length
  const isLoading = contents.isLoading
  contents.isLoading = () => true
  try {
    reloadItem().click()
  } finally {
    contents.isLoading = isLoading
  }
  await waitFor(() => asks().length === asked + 1, 'ask the page while only a subframe loads')
  assert.equal(contents.reloads, reloads, 'no reload before the page answers')
  answer(asks().at(-1).id, 'go')
  await waitFor(() => contents.reloads === reloads + 1, 'reload once the page agrees', 1500)
  loaded()
})

test('a slow page that answers late is still asked, not reloaded under it', async () => {
  const reloads = contents.reloads
  const asked = asks().length
  reloadItem().click()
  await waitFor(() => asks().length === asked + 1, 'ask the page')
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(contents.reloads, reloads, 'no reload before the page answers')
  answer(asks().at(-1).id, 'asking')
  answer(asks().at(-1).id, 'go')
  await waitFor(() => contents.reloads === reloads + 1, 'reload once the page agrees', 1500)
  loaded()
})

test('a second click while the page confirms asks nothing more, and its cancel reaches the app', async () => {
  const reloads = contents.reloads
  const forced = contents.forcedCrashes
  reloadItem().click()
  await waitFor(() => asks().length > 0 && contents.reloads === reloads, 'ask the page')
  const { id } = asks().at(-1)
  const asked = asks().length
  answer(id, 'asking')
  reloadItem().click()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(asks().length, asked, 'one question at a time')
  assert.equal(contents.reloads, reloads)
  answer(id, 'cancel')
  reloadItem().click()
  await waitFor(() => asks().length === asked + 1, 'ask again after the cancel')
  answer(asks().at(-1).id, 'go')
  await waitFor(() => contents.reloads === reloads + 1, 'reload once agreed', 1500)
  assert.equal(contents.forcedCrashes, forced)
  loaded()
})

test('a hung team view is stopped first, then reloaded once from the tray', async () => {
  const before = hostNow()
  const reloads = contents.reloads
  contents.emit('unresponsive')
  reloadItem().click()
  reloadItem().click()
  assert.equal(contents.forcedCrashes, 1)
  await waitFor(() => contents.reloads === reloads + 1, 'reload the stopped renderer', 1500)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(contents.reloads, reloads + 1, 'one reload, not one per path')
  hostUntouched(before)
  await waitFor(() => /main renderer gone \(reason=killed/u.test(log()), 'log the stopped renderer')
  loaded()
})

test('stopping a hung view leaves the automatic recovery for a real crash', async () => {
  const reloads = contents.reloads
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -2147483645 })
  await waitFor(() => contents.reloads === reloads + 1, 'recover the crashed renderer', 1500)
  loaded()
})

const cardsShown = () => (log().match(/the team view failed to load: The team window could not recover \(another renderer exit\)/gu) ?? []).length
const settle = async (done, ms) => {
  for (const until = Date.now() + ms; !done() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20))
  return done()
}
// Crashes the team renderer until the automatic recovery gives up and the recovery card shows.
// A crash during the previous hand-off's fade gives up without a card, so it may take another.
const showRecoveryCard = async () => {
  const cards = cardsShown()
  for (let crash = 0; crash < 3; crash += 1) {
    const reloads = contents.reloads
    contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -2147483645 })
    if (await settle(() => cardsShown() > cards, 1500)) return
    if (contents.reloads > reloads) loaded()
  }
  assert.fail('the recovery card did not show')
}
const cardReloads = () => (log().match(/start window: reloading the team view/gu) ?? []).length

test('the tray reloads the team view through the recovery card once the automatic recovery is used up', async () => {
  await showRecoveryCard()
  const reloads = contents.reloads
  const viaCard = cardReloads()
  reloadItem().click()
  await waitFor(() => contents.reloads === reloads + 1, 'reload from the tray', 1500)
  await waitFor(() => cardReloads() === viaCard + 1, 'reload through the recovery card')
  assert.equal(contents.forcedCrashes, 1, 'a page that still answers is not stopped')
  loaded()
})

test('a hung team view behind the recovery card is stopped before the card reloads it', async () => {
  await showRecoveryCard()
  const reloads = contents.reloads
  const forced = contents.forcedCrashes
  const viaCard = cardReloads()
  contents.emit('unresponsive')
  reloadItem().click()
  assert.equal(contents.forcedCrashes, forced + 1)
  await waitFor(() => contents.reloads === reloads + 1, 'reload the stopped renderer', 1500)
  await waitFor(() => cardReloads() === viaCard + 1, 'reload through the recovery card')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(contents.reloads, reloads + 1, 'one reload, not one per path')
  loaded()
})

test('a crashed team renderer names its crash dump in the log', async () => {
  const dir = app.getPath('crashDumps')
  contents.osPid = 4242
  contents.emit('did-finish-load')
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -2147483645 })
  mkdirSync(join(dir, 'reports'), { recursive: true })
  const file = join(dir, 'reports', 'renderer-3241.dmp')
  writeFileSync(file, minidump(4242))
  // The GPU process went down a moment later: its dump is not the renderer's.
  setTimeout(() => { writeFileSync(join(dir, 'reports', 'gpu-3241.dmp'), minidump(9999)) }, 20)
  await waitFor(() => log().includes(`main renderer crash dump ${file}`), 'log the crash dump', 5000)
  assert.doesNotMatch(log(), /crash dump .*gpu-3241\.dmp/u)
  loaded()
})

test('a page that does not take the question at all is stopped as hung and loaded again', async () => {
  const reloads = contents.reloads
  const forced = contents.forcedCrashes
  const asked = asks().length
  reloadItem().click()
  await waitFor(() => asks().length === asked + 1, 'ask the page')
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(contents.forcedCrashes, forced, 'a page gets time to answer')
  await waitFor(() => contents.forcedCrashes === forced + 1, 'stop the silent page', 8000)
  await waitFor(() => contents.reloads === reloads + 1, 'load it again', 3000)
  loaded()
})

test('a renderer that crashed before its process was known names no other process\'s dump', async () => {
  const dir = app.getPath('crashDumps')
  contents.osPid = 0
  contents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 })
  mkdirSync(join(dir, 'reports'), { recursive: true })
  writeFileSync(join(dir, 'reports', 'gpu-early.dmp'), minidump(7777))
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -2147483645 })
  await waitFor(() => /went before its process was known/u.test(log()), 'say where dumps are kept', 3000)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.doesNotMatch(log(), /crash dump .*gpu-early\.dmp/u)
})
