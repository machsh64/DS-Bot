// Main-window Electron media/microphone permission controller & OS TCC helper.
// Scopes audio capture strictly to the main DS Bot Host origin and main frame
// (never allowing camera/video, subframes, or foreign origins), requests macOS
// TCC microphone access when undetermined, and opens system privacy settings.

export const MAC_MICROPHONE_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
export const WIN_MICROPHONE_SETTINGS_URL = 'ms-settings:privacy-microphone'

// Desktop native notifications route through main-process `dsBotApp.notify`
// (`app/src/notifications.mjs`, bypassing renderer Web `Notification` in
// `approval-notices.js`), so `notifications` is intentionally excluded here.
// `local-fonts` backs the Appearance font picker (`window.queryLocalFonts()`).
const ALLOWED_MAIN_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'local-fonts'])
const AUDIO_PERMISSIONS = new Set(['media', 'audioCapture'])

function originOf(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  try {
    return new URL(raw).origin
  } catch {
    return ''
  }
}

export function isTrustedHostMainFrame({
  webContents,
  requestingOrigin,
  details,
  hostOrigin,
  mainWebContents,
}) {
  const expected = originOf(hostOrigin)
  if (!expected) return false
  if (!mainWebContents || !webContents || webContents !== mainWebContents) return false
  const reqOrigin = originOf(requestingOrigin) || originOf(details?.securityOrigin) || originOf(details?.requestingUrl)
  if (reqOrigin !== expected) return false
  if (typeof details?.securityOrigin === 'string' && details.securityOrigin.trim() !== '') {
    if (originOf(details.securityOrigin) !== expected) return false
  }
  if (details?.isMainFrame === false) return false
  if (details?.frame && details.frame.parent) return false
  if (typeof details?.requestingUrl === 'string' && details.requestingUrl !== '') {
    if (originOf(details.requestingUrl) !== expected) return false
  }
  return true
}

export function isAudioOnlyMediaPermission(permission, details) {
  if (!AUDIO_PERMISSIONS.has(permission)) return false
  if (permission === 'audioCapture') return true
  if (Array.isArray(details?.mediaTypes)) {
    return details.mediaTypes.length > 0 && details.mediaTypes.every(kind => kind === 'audio')
  }
  if (typeof details?.mediaType === 'string' && details.mediaType !== '') {
    return details.mediaType === 'audio'
  }
  return false
}

export function getMicrophoneAccessStatus({ platform = process.platform, systemPreferences } = {}) {
  if (platform === 'darwin' && typeof systemPreferences?.getMediaAccessStatus === 'function') {
    try {
      const raw = String(systemPreferences.getMediaAccessStatus('microphone') ?? '')
      if (['granted', 'denied', 'restricted', 'not-determined', 'unknown'].includes(raw)) {
        return { status: raw, platform, canOpenSettings: true }
      }
    } catch { /* fall through */ }
    return { status: 'unknown', platform, canOpenSettings: true }
  }
  return {
    status: 'unknown',
    platform,
    canOpenSettings: platform === 'darwin' || platform === 'win32',
  }
}

export async function requestMicrophoneAccess({ platform = process.platform, systemPreferences } = {}) {
  if (platform === 'darwin' && typeof systemPreferences?.askForMediaAccess === 'function') {
    const current = getMicrophoneAccessStatus({ platform, systemPreferences })
    if (current.status === 'granted') return { granted: true, status: 'granted', platform }
    if (current.status === 'denied' || current.status === 'restricted') {
      return { granted: false, status: current.status, platform }
    }
    try {
      const granted = await systemPreferences.askForMediaAccess('microphone') === true
      const after = getMicrophoneAccessStatus({ platform, systemPreferences })
      return {
        granted,
        status: granted ? 'granted' : (after.status === 'not-determined' ? 'denied' : after.status),
        platform,
      }
    } catch {
      return { granted: false, status: 'denied', platform }
    }
  }
  return { granted: true, status: 'unknown', platform }
}

export async function openMicrophoneSettings({ platform = process.platform, openExternal } = {}) {
  const url = platform === 'darwin'
    ? MAC_MICROPHONE_SETTINGS_URL
    : platform === 'win32'
      ? WIN_MICROPHONE_SETTINGS_URL
      : ''
  if (!url || typeof openExternal !== 'function') return { opened: false }
  try {
    await openExternal(url)
    return { opened: true }
  } catch {
    return { opened: false }
  }
}

export function installMainSessionPermissionHandlers(ses, {
  getHostOrigin,
  getMainWebContents,
  platform = process.platform,
  systemPreferences,
} = {}) {
  if (!ses) return false
  if (typeof ses.setPermissionCheckHandler === 'function') {
    ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
      const trusted = isTrustedHostMainFrame({
        webContents,
        requestingOrigin,
        details,
        hostOrigin: getHostOrigin?.(),
        mainWebContents: getMainWebContents?.(),
      })
      if (!trusted) return false
      if (ALLOWED_MAIN_PERMISSIONS.has(permission)) return true
      if (isAudioOnlyMediaPermission(permission, details)) {
        if (platform === 'darwin') {
          const { status } = getMicrophoneAccessStatus({ platform, systemPreferences })
          return status !== 'denied' && status !== 'restricted'
        }
        return true
      }
      return false
    })
  }
  if (typeof ses.setPermissionRequestHandler === 'function') {
    ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const trusted = isTrustedHostMainFrame({
        webContents,
        requestingOrigin: details?.requestingUrl ?? webContents?.getURL?.() ?? '',
        details,
        hostOrigin: getHostOrigin?.(),
        mainWebContents: getMainWebContents?.(),
      })
      if (!trusted) {
        callback(false)
        return
      }
      if (ALLOWED_MAIN_PERMISSIONS.has(permission)) {
        callback(true)
        return
      }
      if (isAudioOnlyMediaPermission(permission, details)) {
        if (platform === 'darwin') {
          void requestMicrophoneAccess({ platform, systemPreferences })
            .then(result => callback(result.granted === true))
            .catch(() => callback(false))
          return
        }
        callback(true)
        return
      }
      callback(false)
    })
  }
  return true
}
