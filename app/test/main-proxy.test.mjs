// Network proxy preferences persist in userData, configure Electron sessions on boot and on live
// IPC changes, and expose the loopback proxy bridge to the DSH Host environment.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

const winEvent = (win) => {
  win.webContents.mainFrame.url = win.url
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame }
}

test('saved proxy settings apply on startup, inject Host proxy env, and update live over IPC', async () => {
  mkdirSync(paths.userData, { recursive: true })
  writeFileSync(join(paths.userData, 'proxy-prefs.json'), JSON.stringify({
    mode: 'custom',
    url: 'http://127.0.0.1:7890',
    bypass: '.corp.local',
  }))

  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  const win = window()
  hostState.release()
  await handOff()

  // Startup applied saved custom proxy to defaultSession with loopback bypass.
  const initialSessionProxy = state.partitionProxies.get('default')?.[0]
  assert.equal(initialSessionProxy?.mode, 'fixed_servers')
  assert.equal(initialSessionProxy?.proxyRules, 'http=127.0.0.1:7890;https=127.0.0.1:7890')
  assert.match(initialSessionProxy?.proxyBypassRules ?? '', /127\.0\.0\.1/)
  assert.match(initialSessionProxy?.proxyBypassRules ?? '', /\.corp\.local/)

  // Host child process received loopback proxy bridge env vars and shadowed ALL_PROXY empty.
  const hostEnv = hostState.envs.at(-1)
  assert.ok(hostEnv, 'host process launched')
  assert.match(hostEnv.HTTP_PROXY ?? '', /^http:\/\/dsbot:[0-9a-f]+@127\.0\.0\.1:\d+$/u)
  assert.equal(hostEnv.HTTPS_PROXY, hostEnv.HTTP_PROXY)
  assert.equal(hostEnv.ALL_PROXY, '')
  assert.equal(hostEnv.all_proxy, '')

  // electron-updater's session goes through the same bridge on Windows and Linux AppImage;
  // other platforms (macOS, Linux deb) skip allocating the unused partition.
  const bridgePort = new URL(hostEnv.HTTP_PROXY).port
  const updaterProxy = { mode: 'fixed_servers', proxyRules: `http=127.0.0.1:${bridgePort};https=127.0.0.1:${bridgePort}` }
  const usesElectronUpdater = process.platform === 'win32' || (process.platform === 'linux' && process.env.APPIMAGE !== undefined)
  if (usesElectronUpdater) {
    assert.deepEqual(state.partitionProxies.get('electron-updater')?.at(-1), updaterProxy)
  } else {
    assert.equal(state.partitionProxies.get('electron-updater'), undefined)
  }

  // Authenticated custom proxy answers Electron login events once per 2s window and denies repeats.
  await state.ipc.get('ds-bot:proxy-set')(winEvent(win), { mode: 'custom', url: 'http://alice:pw@127.0.0.1:7890', bypass: '' })
  const loginAnswers = []
  let prevented = 0
  app.emit('login', { preventDefault: () => { prevented += 1 } }, {}, { url: 'https://example.com' }, { isProxy: true, host: '127.0.0.1', port: 7890 }, (u, p) => loginAnswers.push([u, p]))
  app.emit('login', { preventDefault: () => { prevented += 1 } }, {}, { url: 'https://example.com' }, { isProxy: true, host: '127.0.0.1', port: 7890 }, (u, p) => loginAnswers.push([u, p]))
  assert.equal(prevented, 2)
  assert.deepEqual(loginAnswers, [['alice', 'pw'], [undefined, undefined]])
  // Restore custom settings without auth for the remaining assertions.
  await state.ipc.get('ds-bot:proxy-set')(winEvent(win), { mode: 'custom', url: 'http://127.0.0.1:7890', bypass: '.corp.local' })

  // Service Worker requests (null webContents) hitting proxyBridge (both bridgePort and guestPort)
  // are answered by app.on('login') even when no custom proxy credentials are configured.
  const acquired = await state.ipc.get('ds-bot:browser-acquire')(winEvent(win), 'bot:sw-test')
  await waitFor(() => state.partitionProxies.get(acquired.partition)?.length > 0, 'configure guest partition proxy')
  const guestProxyRules = state.partitionProxies.get(acquired.partition).at(-1).proxyRules
  const guestPort = Number(guestProxyRules.match(/127\.0\.0\.1:(\d+)/u)?.[1])
  assert.ok(Number.isInteger(guestPort) && guestPort > 0, `expected guestPort in ${guestProxyRules}`)

  const bridgeAnswers = []
  let bridgePrevented = 0
  // Guest listener challenge (Service Worker -> webContents is null).
  app.emit(
    'login',
    { preventDefault: () => { bridgePrevented += 1 } },
    null,
    { url: 'https://notion.so/sw.js' },
    { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: guestPort, realm: 'DS Bot' },
    (u, p) => bridgeAnswers.push([u, p]),
  )
  // Main bridge listener challenge.
  app.emit(
    'login',
    { preventDefault: () => { bridgePrevented += 1 } },
    null,
    { url: 'https://example.com/' },
    { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: Number(bridgePort), realm: 'DS Bot' },
    (u, p) => bridgeAnswers.push([u, p]),
  )
  // Non-proxy HTTP 401 or foreign proxy challenge must NOT be prevented.
  app.emit(
    'login',
    { preventDefault: () => { bridgePrevented += 1 } },
    null,
    { url: 'https://example.com/' },
    { isProxy: false, scheme: 'basic', host: '127.0.0.1', port: guestPort, realm: 'DS Bot' },
    (u, p) => bridgeAnswers.push([u, p]),
  )
  app.emit(
    'login',
    { preventDefault: () => { bridgePrevented += 1 } },
    null,
    { url: 'https://example.com/' },
    { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: guestPort, realm: 'Other' },
    (u, p) => bridgeAnswers.push([u, p]),
  )
  assert.equal(bridgePrevented, 2)
  assert.equal(bridgeAnswers.length, 2)
  assert.equal(bridgeAnswers[0][0], 'dsbot')
  assert.match(bridgeAnswers[0][1] ?? '', /^[0-9a-f]{48}$/u)
  assert.equal(bridgeAnswers[1][0], 'dsbot')
  assert.equal(bridgeAnswers[1][1], new URL(hostEnv.HTTP_PROXY).password)
  assert.notEqual(bridgeAnswers[0][1], bridgeAnswers[1][1], 'guest and main bridge secrets must remain distinct')

  // IPC get returns saved settings.
  const got = await state.ipc.get('ds-bot:proxy-get')(winEvent(win))
  assert.deepEqual(got, { mode: 'custom', url: 'http://127.0.0.1:7890', bypass: '.corp.local' })

  // Switching to direct via IPC updates disk and re-applies Chromium session proxy live.
  const direct = await state.ipc.get('ds-bot:proxy-set')(winEvent(win), { mode: 'direct', url: 'http://127.0.0.1:7890', bypass: '.corp.local' })
  assert.deepEqual(direct, { mode: 'direct', url: 'http://127.0.0.1:7890', bypass: '.corp.local' })
  assert.deepEqual(state.partitionProxies.get('default').at(-1), { mode: 'direct' })
  if (usesElectronUpdater) {
    assert.deepEqual(state.partitionProxies.get('electron-updater').at(-1), updaterProxy)
  } else {
    assert.equal(state.partitionProxies.get('electron-updater'), undefined)
  }
  assert.deepEqual(JSON.parse(readFileSync(join(paths.userData, 'proxy-prefs.json'), 'utf8')), direct)

  // Switching to system updates disk and restores Chromium system proxy mode.
  const sys = await state.ipc.get('ds-bot:proxy-set')(winEvent(win), { mode: 'system', url: 'http://127.0.0.1:7890', bypass: '' })
  assert.deepEqual(sys, { mode: 'system', url: 'http://127.0.0.1:7890', bypass: '' })
  assert.deepEqual(state.partitionProxies.get('default').at(-1), { mode: 'system' })

  // Invalid custom URL is rejected without overwriting persisted settings.
  await assert.rejects(() => state.ipc.get('ds-bot:proxy-set')(winEvent(win), { mode: 'custom', url: 'ftp://bad:21', bypass: '' }))
  assert.deepEqual(await state.ipc.get('ds-bot:proxy-get')(winEvent(win)), sys)
})

test('the app ends cleanly', async () => {
  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
