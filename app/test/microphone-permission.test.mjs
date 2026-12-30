import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  getMicrophoneAccessStatus,
  installMainSessionPermissionHandlers,
  isAudioOnlyMediaPermission,
  isTrustedHostMainFrame,
  MAC_MICROPHONE_SETTINGS_URL,
  openMicrophoneSettings,
  requestMicrophoneAccess,
  WIN_MICROPHONE_SETTINGS_URL,
} from '../src/microphone-permission.mjs'

const appDir = dirname(dirname(fileURLToPath(import.meta.url)))
const ORIGIN = 'http://127.0.0.1:4123'

test('electron-builder.yml declares macOS NSMicrophoneUsageDescription', () => {
  const yml = readFileSync(join(appDir, 'electron-builder.yml'), 'utf8')
  assert.match(yml, /NSMicrophoneUsageDescription:\s*\S+/)
})

test('preload.cjs exposes dsBotApp.microphone status/request/openSettings bridge', () => {
  const preload = readFileSync(join(appDir, 'src/preload.cjs'), 'utf8')
  assert.match(preload, /microphone:\s*\{[\s\S]*status:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ds-bot:microphone-status'\)/)
  assert.match(preload, /request:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ds-bot:microphone-request'\)/)
  assert.match(preload, /openSettings:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ds-bot:microphone-open-settings'\)/)
})

test('trusted host main-frame and audio-only permission guards reject video, subframes, and foreign origins', () => {
  const mainFrame = { url: `${ORIGIN}/`, parent: null }
  const subFrame = { url: `${ORIGIN}/api/bot-canvas/t1/entry.html`, parent: mainFrame }
  const mainWc = { id: 1 }
  const otherWc = { id: 2 }

  assert.equal(isTrustedHostMainFrame({ webContents: mainWc, mainWebContents: mainWc, requestingOrigin: ORIGIN, details: { isMainFrame: true, requestingUrl: `${ORIGIN}/` }, hostOrigin: ORIGIN }), true)
  assert.equal(isTrustedHostMainFrame({ webContents: otherWc, mainWebContents: mainWc, requestingOrigin: ORIGIN, details: { isMainFrame: true }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: null, mainWebContents: mainWc, requestingOrigin: ORIGIN, details: { isMainFrame: true }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: mainWc, mainWebContents: null, requestingOrigin: ORIGIN, details: { isMainFrame: true }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: null, mainWebContents: null, requestingOrigin: ORIGIN, details: { isMainFrame: true }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: mainWc, mainWebContents: mainWc, requestingOrigin: ORIGIN, details: { isMainFrame: false, requestingUrl: `${ORIGIN}/` }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: mainWc, mainWebContents: mainWc, requestingOrigin: ORIGIN, details: { frame: subFrame }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: mainWc, mainWebContents: mainWc, requestingOrigin: 'https://evil.example', details: { isMainFrame: true }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: mainWc, mainWebContents: mainWc, requestingOrigin: ORIGIN, details: { isMainFrame: true, requestingUrl: 'https://evil.example/' }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: mainWc, mainWebContents: mainWc, requestingOrigin: ORIGIN, details: { isMainFrame: true, requestingUrl: `${ORIGIN}/`, securityOrigin: 'null' }, hostOrigin: ORIGIN }), false)
  assert.equal(isTrustedHostMainFrame({ webContents: mainWc, mainWebContents: mainWc, requestingOrigin: ORIGIN, details: { isMainFrame: true, requestingUrl: `${ORIGIN}/`, securityOrigin: 'https://evil.example' }, hostOrigin: ORIGIN }), false)

  assert.equal(isAudioOnlyMediaPermission('media', { mediaTypes: ['audio'] }), true)
  assert.equal(isAudioOnlyMediaPermission('media', { mediaType: 'audio' }), true)
  assert.equal(isAudioOnlyMediaPermission('audioCapture', {}), true)
  assert.equal(isAudioOnlyMediaPermission('media', {}), false)
  assert.equal(isAudioOnlyMediaPermission('media', undefined), false)
  assert.equal(isAudioOnlyMediaPermission('media', { mediaTypes: [] }), false)
  assert.equal(isAudioOnlyMediaPermission('media', { mediaTypes: ['audio', 'video'] }), false)
  assert.equal(isAudioOnlyMediaPermission('media', { mediaTypes: ['video'] }), false)
  assert.equal(isAudioOnlyMediaPermission('media', { mediaType: 'video' }), false)
  assert.equal(isAudioOnlyMediaPermission('geolocation', {}), false)
})

test('installMainSessionPermissionHandlers grants audio + clipboard on trusted main frame, prompts macOS TCC, and blocks video/foreign', async () => {
  let reqHandler = null
  let checkHandler = null
  const fakeSession = {
    setPermissionRequestHandler(fn) { reqHandler = fn },
    setPermissionCheckHandler(fn) { checkHandler = fn },
  }
  let tccStatus = 'not-determined'
  let askCalls = 0
  const fakeSystemPreferences = {
    getMediaAccessStatus: () => tccStatus,
    askForMediaAccess: async (kind) => {
      assert.equal(kind, 'microphone')
      askCalls += 1
      tccStatus = 'granted'
      return true
    },
  }
  const mainWc = { id: 1, getURL: () => `${ORIGIN}/` }

  installMainSessionPermissionHandlers(fakeSession, {
    getHostOrigin: () => ORIGIN,
    getMainWebContents: () => mainWc,
    platform: 'darwin',
    systemPreferences: fakeSystemPreferences,
  })

  assert.equal(typeof reqHandler, 'function')
  assert.equal(typeof checkHandler, 'function')
  assert.equal(checkHandler(mainWc, 'media', `${ORIGIN}/`, { mediaType: 'audio' }), true)
  assert.equal(checkHandler(mainWc, 'clipboard-sanitized-write', `${ORIGIN}/`, {}), true)
  assert.equal(checkHandler(mainWc, 'fullscreen', `${ORIGIN}/`, {}), true)
  assert.equal(checkHandler(mainWc, 'local-fonts', `${ORIGIN}/`, { isMainFrame: true, requestingUrl: `${ORIGIN}/` }), true)
  assert.equal(checkHandler(null, 'media', `${ORIGIN}/`, { mediaType: 'audio' }), false)
  assert.equal(checkHandler(mainWc, 'media', `${ORIGIN}/`, { mediaType: 'video' }), false)
  assert.equal(checkHandler(mainWc, 'media', 'https://evil.example/', { mediaType: 'audio' }), false)
  assert.equal(checkHandler(mainWc, 'fullscreen', 'https://evil.example/', {}), false)
  assert.equal(checkHandler(null, 'local-fonts', `${ORIGIN}/`, { isMainFrame: true }), false)
  assert.equal(checkHandler({ id: 2, getURL: () => `${ORIGIN}/` }, 'local-fonts', `${ORIGIN}/`, { isMainFrame: true }), false)
  assert.equal(checkHandler(mainWc, 'local-fonts', `${ORIGIN}/`, { isMainFrame: false, requestingUrl: `${ORIGIN}/` }), false)
  assert.equal(checkHandler(mainWc, 'local-fonts', `${ORIGIN}/`, { frame: { url: `${ORIGIN}/sub`, parent: { url: `${ORIGIN}/`, parent: null } } }), false)
  assert.equal(checkHandler(mainWc, 'local-fonts', 'https://evil.example/', { isMainFrame: true }), false)
  assert.equal(checkHandler(mainWc, 'local-fonts', `${ORIGIN}/`, { isMainFrame: true, securityOrigin: 'null' }), false)
  assert.equal(checkHandler(mainWc, 'geolocation', `${ORIGIN}/`, { isMainFrame: true }), false)
  assert.equal(checkHandler(mainWc, 'notifications', `${ORIGIN}/`, { isMainFrame: true }), false)
  assert.equal(checkHandler(mainWc, 'unknown', `${ORIGIN}/`, { isMainFrame: true }), false)

  const granted = await new Promise((resolve) => {
    reqHandler(mainWc, 'media', resolve, { isMainFrame: true, requestingUrl: `${ORIGIN}/`, mediaTypes: ['audio'] })
  })
  assert.equal(granted, true)
  assert.equal(askCalls, 1)

  const clipOk = await new Promise((resolve) => {
    reqHandler(mainWc, 'clipboard-read', resolve, { isMainFrame: true, requestingUrl: `${ORIGIN}/` })
  })
  assert.equal(clipOk, true)

  const fontsOk = await new Promise((resolve) => {
    reqHandler(mainWc, 'local-fonts', resolve, { isMainFrame: true, requestingUrl: `${ORIGIN}/` })
  })
  assert.equal(fontsOk, true)

  const fontsOtherWcDenied = await new Promise((resolve) => {
    reqHandler({ id: 2, getURL: () => `${ORIGIN}/` }, 'local-fonts', resolve, { isMainFrame: true, requestingUrl: `${ORIGIN}/` })
  })
  assert.equal(fontsOtherWcDenied, false)

  const fontsSubframeDenied = await new Promise((resolve) => {
    reqHandler(mainWc, 'local-fonts', resolve, { isMainFrame: false, requestingUrl: `${ORIGIN}/` })
  })
  assert.equal(fontsSubframeDenied, false)

  const fontsParentFrameDenied = await new Promise((resolve) => {
    reqHandler(mainWc, 'local-fonts', resolve, {
      requestingUrl: `${ORIGIN}/`,
      frame: { url: `${ORIGIN}/api/bot-canvas/t1/entry.html`, parent: { url: `${ORIGIN}/`, parent: null } },
    })
  })
  assert.equal(fontsParentFrameDenied, false)

  const fontsForeignDenied = await new Promise((resolve) => {
    reqHandler(mainWc, 'local-fonts', resolve, { isMainFrame: true, requestingUrl: 'https://evil.example/' })
  })
  assert.equal(fontsForeignDenied, false)

  const fontsOpaqueOriginDenied = await new Promise((resolve) => {
    reqHandler(mainWc, 'local-fonts', resolve, { isMainFrame: true, requestingUrl: `${ORIGIN}/`, securityOrigin: 'null' })
  })
  assert.equal(fontsOpaqueOriginDenied, false)

  for (const deniedPerm of ['geolocation', 'notifications', 'unknown']) {
    const allowed = await new Promise((resolve) => {
      reqHandler(mainWc, deniedPerm, resolve, { isMainFrame: true, requestingUrl: `${ORIGIN}/` })
    })
    assert.equal(allowed, false, `${deniedPerm} must stay denied by default`)
  }

  const videoDenied = await new Promise((resolve) => {
    reqHandler(mainWc, 'media', resolve, { isMainFrame: true, requestingUrl: `${ORIGIN}/`, mediaTypes: ['audio', 'video'] })
  })
  assert.equal(videoDenied, false)

  // If TCC is denied, request handler returns false without prompting again.
  tccStatus = 'denied'
  assert.equal(checkHandler(mainWc, 'media', `${ORIGIN}/`, { mediaType: 'audio' }), false)
  const denied = await new Promise((resolve) => {
    reqHandler(mainWc, 'media', resolve, { isMainFrame: true, requestingUrl: `${ORIGIN}/`, mediaTypes: ['audio'] })
  })
  assert.equal(denied, false)
  assert.equal(askCalls, 1)
})

test('microphone status, request, and openSettings helpers handle macOS and Windows cleanly', async () => {
  let status = 'not-determined'
  const prefs = {
    getMediaAccessStatus: () => status,
    askForMediaAccess: async () => { status = 'granted'; return true },
  }
  assert.deepEqual(getMicrophoneAccessStatus({ platform: 'darwin', systemPreferences: prefs }), {
    platform: 'darwin',
    status: 'not-determined',
    canOpenSettings: true,
  })
  const after = await requestMicrophoneAccess({ platform: 'darwin', systemPreferences: prefs })
  assert.equal(after.status, 'granted')
  assert.equal(after.granted, true)

  const opened = []
  const openExternal = async (url) => { opened.push(url) }
  assert.deepEqual(await openMicrophoneSettings({ platform: 'darwin', openExternal }), { opened: true })
  assert.deepEqual(await openMicrophoneSettings({ platform: 'win32', openExternal }), { opened: true })
  assert.deepEqual(await openMicrophoneSettings({ platform: 'linux', openExternal }), { opened: false })
  assert.equal(opened[0], MAC_MICROPHONE_SETTINGS_URL)
  assert.equal(opened[1], WIN_MICROPHONE_SETTINGS_URL)
})
