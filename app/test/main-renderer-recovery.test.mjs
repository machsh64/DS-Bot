import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { app, notifications, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startAct, startApp, startState, startWindows, teamWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

let win
let contents
const loaded = () => {
  contents.emit('did-finish-load')
  state.ipc.get('ds-bot:ready')(mainFrameEvent())
}
const mainFrameEvent = () => ({ sender: contents, senderFrame: contents.mainFrame })
const gone = (reason, exitCode) => contents.emit('render-process-gone', {}, { reason, exitCode })
const log = () => readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')

before(async () => {
  await startApp()
  await waitFor(() => window() !== undefined, 'build the team window')
  win = window()
  contents = win.webContents
  hostState.release()
  await handOff()
  // The fake window records the launch request but does not follow the Host's redirect.
  const url = new URL(win.url)
  url.searchParams.delete('token')
  win.url = url.href
  contents.mainFrame.url = url.href
  loaded()
})

after(() => app.quit())

test('a gone team renderer reloads automatically at most once without restarting the Host or replaying sends', async () => {
  const before = {
    hostStarts: hostState.starts, hostStops: hostState.stops, hostMessages: hostState.sent.length,
    windows: teamWindows().length, loads: win.loaded.length, url: contents.getURL(),
  }
  const navigation = ['ds-bot:open-session', 'bot-recovery-fixture']
  const opens = () => contents.sent.filter(([channel]) => channel === navigation[0])
  state.ipc.get('ds-bot:tray-bots')(mainFrameEvent(), { bots: [{ id: navigation[1], name: 'Recovery fixture', state: 'idle' }] })
  const trayBot = trayMenu().find(item => item.label === 'Recovery fixture')
  assert.ok(trayBot, 'the recent Bot remains available from the tray')

  const reloads = contents.reloads
  const crashAt = Date.now()
  gone('crashed', -1073741819)
  await waitFor(() => contents.reloads > reloads, 'reload the crashed renderer', 3000)
  assert.ok(Date.now() - crashAt >= 900, 'automatic reload waits for backoff instead of looping in a few ms')
  assert.equal(contents.reloads, reloads + 1)
  assert.equal(hostState.starts, before.hostStarts)
  assert.equal(hostState.stops, before.hostStops)
  assert.equal(teamWindows().length, before.windows)
  assert.equal(win.loaded.length, before.loads, 'recovery does not use a second launch URL')
  assert.equal(contents.getURL(), before.url, 'the existing renderer URL is retained')

  trayBot.click()
  assert.deepEqual(opens(), [], 'tray navigation waits for renderer readiness')
  loaded()
  assert.deepEqual(opens(), [navigation], 'the new renderer receives the requested conversation exactly once')
  loaded()
  assert.deepEqual(opens(), [navigation])

  gone('oom', -1073741820)
  await waitFor(() => startState()?.view === 'viewFailed', 'show the recovery page after the repeat renderer exit', 1500)
  assert.equal(startState()?.failure?.cause, 'oom', 'repeat oom exit reports oom cause instead of a 20 s timeout')
  assert.equal(contents.reloads, reloads + 1, 'another failure after only a moment of readiness does not cause a retry loop')
  const firstExit = /reason=crashed[^\n]*exitCode=-1073741819[^\n]*hex=0xC0000005/u
  const repeatExit = /reason=oom[^\n]*exitCode=-1073741820[^\n]*hex=0xC0000004/u
  const postBackoffLog = /reloading the main renderer after 1000 ms \(attempt=1 crashesInWindow=1\)/u
  await waitFor(() => {
    const diagnostics = log()
    return firstExit.test(diagnostics) && repeatExit.test(diagnostics) && postBackoffLog.test(diagnostics)
  }, 'log both renderer exit reasons with their exit codes and accurate post-backoff timing')
  assert.doesNotMatch(log(), /reloading the main renderer in \d+ ms/u, 'post-backoff reload log uses "after", not "in"')

  await startAct('reloadView')
  assert.equal(contents.reloads, reloads + 2, 'the user can retry the team view from the recovery page')
  loaded()
  await waitFor(() => win.visible, 'show the team window after manual recovery')
  assert.deepEqual(opens(), [navigation])
  assert.equal(hostState.starts, before.hostStarts)
  assert.equal(hostState.stops, before.hostStops)
  assert.equal(hostState.sent.length, before.hostMessages, 'renderer recovery sends no Host mutations')
})

test('locale sync skips a disposed frame and resumes after a successful load', () => {
  loaded()
  const send = contents.send
  const frame = contents.mainFrame
  const localeUpdates = () => contents.sent.filter(([channel]) => channel === 'ds-bot:system-language')
  let disposed = false
  let failedSend = 0
  contents.send = (channel, ...args) => {
    if (disposed && channel === 'ds-bot:system-language') {
      failedSend += 1
      throw new Error('Render frame was disposed before WebFrameMain could be accessed')
    }
    send(channel, ...args)
  }
  try {
    const url = new URL(contents.getURL())
    contents.emit('did-start-navigation', { url: url.href, isMainFrame: true, isSameDocument: false })
    disposed = true
    assert.doesNotThrow(() => win.emit('focus'))
    assert.equal(failedSend, 0, 'do not attempt locale delivery before the main frame is available')
    disposed = false
    contents.mainFrame = { ...frame }
    const priorUpdates = localeUpdates().length
    loaded()
    assert.deepEqual(localeUpdates().slice(priorUpdates), [['ds-bot:system-language', 'en-US']])
    disposed = true
    assert.doesNotThrow(() => win.emit('focus'), 'one frame disappearing between guard and send is harmless')
    assert.equal(failedSend, 1, 'exercise the disappearance during an otherwise valid send')
  } finally {
    contents.send = send
    contents.mainFrame = frame
  }
})

const showNotification = (sessionId) => {
  assert.equal(state.ipc.get('ds-bot:notify')(mainFrameEvent(), {
    sessionId, title: 'Synthetic notification', body: 'Task ready.',
  }), true)
  return notifications.at(-1)
}
const openedSessions = () => contents.sent.filter(([channel]) => channel === 'ds-bot:open-session').map(([, id]) => id)

test('notification clicks keep their conversation through a team window reload', () => {
  loaded()
  const conversation = 'notification-after-reload'
  const notification = showNotification(conversation)
  const withoutTarget = showNotification()
  const firstOpen = openedSessions().length
  const focused = win.focused
  const send = contents.send
  const frame = contents.mainFrame
  let disposed = true
  let earlyAttempts = 0
  contents.send = (channel, ...args) => {
    if (disposed && channel === 'ds-bot:open-session') {
      earlyAttempts += 1
      throw new Error('Render frame was disposed before WebFrameMain could be accessed')
    }
    send(channel, ...args)
  }
  try {
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    notification.emit('click')
    withoutTarget.emit('click')
    assert.equal(win.focused, focused + 2, 'both clicks bring the window forward immediately')
    assert.deepEqual(openedSessions().slice(firstOpen), [], 'the old page does not receive navigation')
    disposed = false
    contents.mainFrame = { ...frame }
    loaded()
    assert.deepEqual(openedSessions().slice(firstOpen), [conversation], 'the targetless click does not replace the pending conversation')
    assert.equal(earlyAttempts, 0)
    notification.emit('click')
    loaded()
    assert.deepEqual(openedSessions().slice(firstOpen), [conversation], 'the click is delivered only once')
  } finally {
    contents.send = send
    contents.mainFrame = frame
  }
})

test('notification clicks open immediately after the team page is ready, even while a child frame loads', () => {
  loaded()
  const firstOpen = openedSessions().length
  const conversation = 'notification-during-child-load'
  const notification = showNotification(conversation)
  const isLoading = contents.isLoading
  contents.isLoading = () => true
  try {
    contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    notification.emit('click')
    assert.deepEqual(openedSessions().slice(firstOpen), [conversation])
  } finally {
    contents.isLoading = isLoading
  }
})

test('a delivered notification click supersedes a pending click from a disposed frame', () => {
  loaded()
  const older = showNotification('notification-older')
  const latest = 'notification-newer'
  const newer = showNotification(latest)
  const firstOpen = openedSessions().length
  const send = contents.send
  contents.send = (channel, ...args) => {
    if (channel === 'ds-bot:open-session') throw new Error('Render frame was disposed before WebFrameMain could be accessed')
    send(channel, ...args)
  }
  try { older.emit('click') } finally { contents.send = send }
  assert.deepEqual(openedSessions().slice(firstOpen), [])
  newer.emit('click')
  assert.deepEqual(openedSessions().slice(firstOpen), [latest])
  loaded()
  assert.deepEqual(openedSessions().slice(firstOpen), [latest])
})

test('manual reload second crash returns to viewFailed immediately and disposed sends never tear down the Host', async () => {
  loaded()
  const beforeStops = hostState.stops

  // Since test 1 already used the auto-reload budget within MAIN_RENDERER_STABLE_MS,
  // another renderer exit goes straight to the recovery page.
  gone('oom', -1073741820)
  await waitFor(() => startState()?.view === 'viewFailed', 'recovery page opens on repeat exit', 1500)
  assert.equal(startState()?.failure?.cause, 'oom')
  assert.equal(win.visible, false, 'team window hides while recovery page is shown')

  // Background IPC sends to a disposed main frame while startWindow is open must not throw or kill the Host.
  const origSend = contents.send
  contents.send = () => { throw new Error('Render frame was disposed before WebFrameMain could be accessed') }
  try {
    assert.doesNotThrow(() => win.emit('enter-full-screen'))
    assert.doesNotThrow(() => win.emit('leave-full-screen'))
  } finally {
    contents.send = origSend
  }
  assert.equal(hostState.stops, beforeStops, 'disposed sends during recovery do not stop the Host')

  // Click "Reload team view", finish document load, then crash again before ds-bot:ready.
  await startAct('reloadView')
  assert.equal(startState()?.view, 'boot')
  contents.emit('did-finish-load')
  gone('crashed', -1073741819)
  await waitFor(() => startState()?.view === 'viewFailed', 'second crash during manual reload shows viewFailed immediately', 500)
  assert.equal(startState()?.failure?.cause, 'crashed')
  assert.equal(hostState.stops, beforeStops)

  // Crash during pre-reveal handoff after manual reload aborts handoff straight back to viewFailed without focusing dead window.
  await startAct('reloadView')
  loaded()
  assert.equal(startState()?.view, 'handoff')
  const focusedBefore = win.focused
  gone('crashed', -1073741819)
  await waitFor(() => startState()?.view === 'viewFailed', 'mid-handoff crash aborts immediately to viewFailed', 500)
  assert.equal(startState()?.failure?.cause, 'crashed')
  assert.equal(win.visible, false, 'aborted handoff keeps dead team window hidden')
  assert.equal(win.focused, focusedBefore, 'aborted handoff never focuses dead team window')
  assert.equal(hostState.stops, beforeStops)

  // Recover cleanly on the next manual reload and wait for the hand-off to complete.
  await startAct('reloadView')
  loaded()
  await waitFor(() => win.visible === true && startWindows().every(start => start.destroyed), 'team window returns after manual recovery', 3000)
  assert.equal(hostState.stops, beforeStops)
})

test('stale recoveryFailure and 250 ms retry never overwrite a user onReload from viewFailed', async () => {
  loaded()
  const beforeStops = hostState.stops

  // Enter viewFailed on repeat exit.
  gone('oom', -1073741820)
  await waitFor(() => startState()?.view === 'viewFailed', 'enter viewFailed on repeat exit', 1500)
  assert.equal(startState()?.failure?.cause, 'oom')

  // Emit another renderer exit and trigger tray Open while already in viewFailed:
  // showRecoveryFailure() must treat the failure as consumed without arming a 250 ms retry loop.
  gone('crashed', -1073741819)
  const openItem = trayMenu().find(item => item.label === 'Open DS Bot')
  assert.ok(openItem)
  openItem.click()
  assert.equal(startState()?.view, 'viewFailed')

  // User clicks Reload on viewFailed: startWindow transitions to boot and must NOT be
  // overwritten back to viewFailed by any stale failure or 250 ms retry timer.
  const reloadsBefore = contents.reloads
  await startAct('reloadView')
  assert.equal(startState()?.view, 'boot')
  assert.equal(contents.reloads, reloadsBefore + 1)
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.equal(startState()?.view, 'boot', 'manual reload from viewFailed stays in boot past 250 ms')

  // Complete recovery cleanly and also verify pre-reveal backoff reload after tray reset:
  // stop a hung view behind viewFailed to reset recovery history, enter pre-reveal handoff,
  // then crash during handoff so backoff cancels handoff and reloads after delayMs.
  gone('crashed', -1073741819)
  await waitFor(() => startState()?.view === 'viewFailed', 'crash during manual reload returns to viewFailed', 500)
  contents.emit('unresponsive')
  const reloadTray = trayMenu().find(item => item.label === 'Reload team view' || item.label === '重新载入团队界面')
  assert.ok(reloadTray)
  const reloadsBeforeHung = contents.reloads
  reloadTray.click()
  await waitFor(() => contents.reloads > reloadsBeforeHung && startState()?.view === 'boot', 'hung tray reload restarts through recovery card', 1500)
  contents.crashed = false
  loaded()
  assert.equal(startState()?.view, 'handoff', 'ready enters pre-reveal handoff')

  // Crash during pre-reveal handoff after reset: schedules 1000 ms backoff, cancels handoff,
  // stays in boot during backoff, then reloads after 1000 ms and logs "after 1000 ms".
  const reloadsBeforeBackoff = contents.reloads
  const crashAt = Date.now()
  gone('crashed', -1073741819)
  assert.equal(startState()?.view, 'boot', 'pre-reveal crash holds handoff back to boot during backoff')
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(contents.reloads, reloadsBeforeBackoff, 'no reload before backoff expires')
  assert.equal(startState()?.view, 'boot', 'stays in boot throughout backoff')
  await waitFor(() => contents.reloads === reloadsBeforeBackoff + 1, 'backoff reload fires after delay', 2500)
  assert.ok(Date.now() - crashAt >= 900, 'pre-reveal backoff waits full delay before reloading')
  await waitFor(() => /reloading the main renderer after 1000 ms \(attempt=1 crashesInWindow=1\)/u.test(log()), 'logs post-backoff reload with "after"')
  assert.doesNotMatch(log(), /reloading the main renderer in \d+ ms/u)

  loaded()
  await waitFor(() => win.visible === true && startWindows().every(start => start.destroyed), 'team window returns after pre-reveal backoff reload', 3000)

  // Explicit main-frame navigation clears any deferred recoveryFailure so showing the window
  // does not overwrite the in-flight navigation with an earlier crash card.
  win.hide()
  gone('oom', -1073741820)
  await new Promise(resolve => setTimeout(resolve, 50))
  contents.emit('did-start-navigation', { url: contents.getURL(), isMainFrame: true, isSameDocument: false })
  win.show()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.notEqual(startState()?.view, 'viewFailed', 'explicit main-frame navigation clears stale deferred recoveryFailure')
  loaded()
  assert.equal(hostState.stops, beforeStops)
})

test('hidden recovery failure opens startWindow on tray reveal without flashing the blank team window', async () => {
  loaded()
  const beforeStops = hostState.stops

  // Hide the window to the tray, then trigger a repeat renderer exit.
  win.hide()
  assert.equal(win.visible, false)
  gone('oom', -1073741820)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.notEqual(startState()?.view, 'viewFailed', 'recovery page waits while team window is hidden')

  let shownDuringReveal = false
  const origShow = win.show.bind(win)
  win.show = () => { shownDuringReveal = true; origShow() }
  try {
    const openItem = trayMenu().find(item => item.label === 'Open DS Bot')
    assert.ok(openItem, 'tray menu has Open DS Bot')
    openItem.click()
    await waitFor(() => startState()?.view === 'viewFailed', 'tray open switches directly to recovery page', 1500)
    assert.equal(startState()?.failure?.cause, 'oom')
    assert.equal(shownDuringReveal, false, 'blank team window does not flash before recovery page opens')
  } finally {
    win.show = origShow
  }

  await startAct('reloadView')
  loaded()
  await waitFor(() => win.visible === true && startWindows().every(start => start.destroyed), 'team window recovers from tray-triggered recovery page', 3000)
  assert.equal(hostState.stops, beforeStops)
})

test('GPU child-process-gone logs diagnostics and invalidates the visible team window without stopping the Host', async () => {
  loaded()
  const beforeStops = hostState.stops
  let invalidated = 0
  contents.invalidate = () => { invalidated += 1 }
  let vibrancyCalls = 0
  const origVibrancy = win.setVibrancy.bind(win)
  win.setVibrancy = (value) => { vibrancyCalls += 1; origVibrancy(value) }
  try {
    app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    assert.equal(invalidated, 1, 'visible team window invalidates compositor frame after GPU crash')
    if (process.platform === 'darwin') {
      assert.equal(vibrancyCalls, 1, 'macOS re-applies sidebar vibrancy after GPU crash')
    }
    await waitFor(() => /child process gone \(type=GPU reason=crashed exitCode=1\)/u.test(log()), 'logs GPU child process exit')
    assert.equal(hostState.stops, beforeStops)
  } finally {
    delete contents.invalidate
    win.setVibrancy = origVibrancy
  }
})

test('macOS View -> Reload menu uses safe reloadTeamView when URL still carries a one-use token', async () => {
  loaded()
  const menu = state.menus.at(-1)?.template
  if (!menu) return
  const reloadItem = menu.find(item => item.role === 'viewMenu')?.submenu?.find(item => item.accelerator === 'CommandOrControl+R')
  if (!reloadItem) return
  const cleanUrl = win.url
  const tokenUrl = `${cleanUrl}?token=spent-launch-token`
  win.url = tokenUrl
  contents.mainFrame.url = tokenUrl
  const loadsBefore = win.loaded.length
  const reloadsBefore = contents.reloads
  try {
    reloadItem.click(reloadItem, win)
    const pending = contents.sent.filter(([ch]) => ch === 'ds-bot:reload-active').at(-1)?.[1]
    assert.ok(pending?.id > 0)
    state.ipc.get('ds-bot:reload-active-reply')(mainFrameEvent(), { id: pending.id, handled: false })
    await waitFor(() => win.loaded.length > loadsBefore, 'reloads clean origin without reusing spent token', 1000)
    assert.equal(contents.reloads, reloadsBefore, 'does not call raw webContents.reload on a tokenized URL')
    assert.equal(win.loaded.at(-1), cleanUrl)
  } finally {
    win.url = cleanUrl
    contents.mainFrame.url = cleanUrl
    loaded()
  }
})
