// The tray's 「Reload team view」 and the crash dumps of the team window's renderer (#3241).
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { hold, state as hostState } from './helpers/fake-host-process.mjs'
import { startAct, startApp, startState, startWindows, teamWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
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
const stripToken = () => {
  const url = new URL(win.url)
  url.searchParams.delete('token')
  win.url = url.href
  contents.mainFrame.url = url.href
}
const waitImmediate = async (check, what) => {
  for (let i = 0; i < 1000; i += 1) {
    if (check()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.fail(`the app did not ${what}`)
}
const resetPreRevealBoot = async ({ enableMockTimers } = {}) => {
  hostState.crash(new Error('The DSH Host stopped (exit 1)'))
  await waitFor(() => startState()?.view === 'failed', 'enter failed view before resetting pre-reveal boot', 1500)
  hold()
  const loadsBefore = win.loaded.length
  enableMockTimers?.()
  await startAct('retry')
  await waitImmediate(() => startState()?.view === 'boot', 'return to boot on retry')
  hostState.release()
  await waitImmediate(() => win.loaded.length > loadsBefore, 'load fresh Host URL on retry')
  // Flush the loadURL().then() continuation that sets hostReady = true.
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  stripToken()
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
  await waitFor(() => win.loaded.some(url => url.startsWith('http://127.0.0.1:')), 'load the team view')
  await new Promise(resolve => setImmediate(resolve))
  stripToken()
})

after(() => app.quit())

test('non-hung pre-reveal tray reload surfaces load, timeout, and crash failures to viewFailed and clears stale boot timer', async (t) => {
  // 1) Initial pre-reveal boot (!mainHadRenderer, hostReady=true, unresponsive=false):
  // non-hung tray reload must surface load failures to viewFailed instead of staying stuck in boot.
  assert.equal(startState()?.view, 'boot')
  assert.equal(contents.forcedCrashes, 0)
  const reloadsBeforeLoad = contents.reloads
  reloadItem().click()
  assert.equal(contents.forcedCrashes, 0, 'healthy pre-reveal view takes non-hung reload path')
  assert.equal(contents.reloads, reloadsBeforeLoad + 1)
  contents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', win.url, true)
  await waitFor(() => startState()?.view === 'viewFailed', 'surface load failure from non-hung pre-reveal tray reload', 1500)
  assert.equal(startState()?.failure?.cause, 'load')

  // 2) Fresh pre-reveal boot with mocked setTimeout: tray reload 15 s into boot clears the stale
  // boot teamView timer (no premature timeout 5 s later), surfaces timeout after a full 20 s,
  // and does not arm a 250 ms retry loop that overwrites a manual Reload from viewFailed.
  await resetPreRevealBoot({ enableMockTimers: () => { t.mock.timers.enable({ apis: ['setTimeout'] }) } })
  try {
    assert.equal(startState()?.view, 'boot')
    t.mock.timers.tick(15_000)
    assert.equal(startState()?.view, 'boot')
    const reloadsBeforeTimeout = contents.reloads
    reloadItem().click()
    assert.equal(contents.forcedCrashes, 0)
    assert.equal(contents.reloads, reloadsBeforeTimeout + 1)
    // 5 s into tray reload (20 s since initial boot): stale boot timer must not fire.
    t.mock.timers.tick(5_000)
    assert.equal(startState()?.view, 'boot', 'no premature timeout 5 s into pre-reveal tray reload')
    t.mock.timers.tick(14_999)
    assert.equal(startState()?.view, 'boot')
    // Full 20 s elapsed since tray reload: surfaces viewFailed with timeout copy.
    t.mock.timers.tick(1)
    assert.equal(startState()?.view, 'viewFailed', 'non-hung pre-reveal tray reload timeout surfaces viewFailed')
    assert.equal(startState()?.failure?.cause, undefined, 'timeout uses default timeout copy')
    // Advance past 250 ms and trigger manual Reload: stale failure must not overwrite manual reload.
    t.mock.timers.tick(300)
    await startAct('reloadView')
    assert.equal(startState()?.view, 'boot')
    t.mock.timers.tick(500)
    assert.equal(startState()?.view, 'boot', 'manual reload from viewFailed stays in boot without stale retry overwrite')
  } finally {
    t.mock.timers.reset()
  }

  // 3) Fresh pre-reveal boot: unexpected renderer exit during non-hung tray reload escalates to
  // viewFailed with its real cause instead of silently returning after clearing mainRecoveryTimer.
  await resetPreRevealBoot()
  const reloadsBeforeCrash = contents.reloads
  reloadItem().click()
  assert.equal(contents.forcedCrashes, 0)
  assert.equal(contents.reloads, reloadsBeforeCrash + 1)
  contents.emit('render-process-gone', {}, { reason: 'oom', exitCode: -1073741820 })
  await waitFor(() => startState()?.view === 'viewFailed', 'unexpected crash during pre-reveal tray reload enters viewFailed', 1500)
  assert.equal(startState()?.failure?.cause, 'oom')

  // Recover via viewFailed and complete initial hand-off for the post-reveal tray tests below.
  await startAct('reloadView')
  assert.equal(startState()?.view, 'boot')
  loaded()
  await waitFor(() => win.visible === true && startWindows().every(start => start.destroyed), 'complete hand-off after pre-reveal recovery', 3000)
  // Reset recovery state via a clean reload cycle so post-reveal tests start with fresh crash history.
  const beforeHandOffReload = contents.reloads
  reloadItem().click()
  await waitFor(() => asks().length > 0, 'ask before clean reset reload')
  answer(asks().at(-1).id, 'go')
  await waitFor(() => contents.reloads === beforeHandOffReload + 1, 'complete clean reset reload', 1500)
  loaded()
  assert.equal(contents.forcedCrashes, 0)
})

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
  await waitFor(() => contents.reloads === reloads + 1, 'recover the crashed renderer', 3000)
  loaded()
})

test('cancelling a tray reload preserves the renderer crash history', async () => {
  const beforeAsk = asks().length
  const reloads = contents.reloads
  reloadItem().click()
  await waitFor(() => asks().length === beforeAsk + 1, 'ask the page before reloading')
  answer(asks().at(-1).id, 'cancel')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(contents.reloads, reloads)
  const cards = cardsShown()
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -2147483645 })
  await waitFor(() => cardsShown() > cards, 'rapid exit after cancelled tray reload still stops into recovery card', 1500)
  assert.equal(contents.reloads, reloads, 'cancelled tray reload did not restore an extra automatic reload')
  // Restore the page cleanly via the recovery card before the next test.
  const viaCard = cardReloads()
  reloadItem().click()
  await waitFor(() => cardReloads() === viaCard + 1 && contents.reloads === reloads + 1, 'recover via card', 1500)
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
    if (await settle(() => cardsShown() > cards, 3000)) return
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
