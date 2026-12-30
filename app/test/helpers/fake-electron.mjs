// The Electron parts of the app, as a test double: enough of the API for the main process
// of src/main.mjs to run without a display, without DSH and without the user's data.
// The loader (test/helpers/loader.mjs) puts this module in place of "electron".
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const countStartWindows = () => state.windows.filter(win => (win.options.webPreferences?.additionalArguments ?? []).some(arg => arg.startsWith('--ds-bot-start='))).length

export const safeStorage = {
  isEncryptionAvailable: () => {
    state.safeStorageCalls.push({ method: 'isEncryptionAvailable', startWindows: countStartWindows() })
    return state.encryptionAvailable === true
  },
  getSelectedStorageBackend: () => {
    state.safeStorageCalls.push({ method: 'getSelectedStorageBackend', startWindows: countStartWindows() })
    return state.storageBackend ?? 'basic_text'
  },
  decryptString: (buffer) => {
    state.safeStorageCalls.push({ method: 'decryptString', startWindows: countStartWindows() })
    return Buffer.from(buffer).toString('utf8')
  },
  encryptString: (text) => {
    state.safeStorageCalls.push({ method: 'encryptString', startWindows: countStartWindows() })
    return Buffer.from(String(text), 'utf8')
  },
}

// The data of the app in this process: a folder of its own, so that a test never writes
// into the data of the user.
const root = mkdtempSync(join(tmpdir(), 'ds-bot-fake-user-data-'))
export const paths = {
  root,
  userData: join(root, 'userData'),
  downloads: join(root, 'downloads'),
  exe: join(root, 'DS Bot.exe'),
  // The folder of the app itself: the Host's pnpm lives in it.
  appPath: join(root, 'app'),
}
for (const folder of [paths.userData, paths.downloads]) mkdirSync(folder, { recursive: true })

export const state = {
  windows: [],
  menus: [],
  dialogs: [],
  pickers: [],
  quits: 0,
  relaunches: [],
  exits: [],
  ipc: new Map(),
  tray: undefined,
  // The tray cannot always be built; a test says so before the app starts.
  trayFails: false,
  // The app is a packaged one: it has an updater. It is set after the app starts, so that
  // the paths of the packaged app do not come into the way of the start.
  packaged: false,
  // No page of the browser comes through.
  rejectLoads: false,
  holdLoads: false,
  // The cookies of the browser: the Host's address keeps one after the launch URL was used.
  cookies: [],
  // Every cookies.remove() call the app made, in order: { url, name }.
  cookieRemovals: [],
  paths: {},
  switches: new Map(),
  safeStorageCalls: [],
  proxyConfigs: [],
  // The same proxy configurations, by partition ('default' for the default session).
  partitionProxies: new Map(),
  resolvedProxy: 'DIRECT',
  dock: { setIcon: () => {} },
}

// The cookies of the browser: the Host's address keeps one after the launch URL was used.
// The jar answers the Electron Cookies surface the app relies on — get(), remove() and the
// 'changed' event — with the host-only entries of state.cookies as its backing store.
const cookieJar = new EventEmitter()
const cookieDomainOf = (entry) => String(entry?.domain ?? '').replace(/^\.+/, '')
const cookiePathMatchesUrl = (cookiePath, urlPath) => {
  const normalized = cookiePath || '/'
  if (normalized === '/' || urlPath === normalized) return true
  if (normalized.endsWith('/')) return urlPath.startsWith(normalized)
  return urlPath.startsWith(`${normalized}/`)
}
const cookieMatches = (entry, { hostname, path = undefined, name = undefined }) =>
  cookieDomainOf(entry) === hostname
  && (path === undefined || (entry.path ?? '/') === path)
  && (name === undefined || entry.name === name)
Object.assign(cookieJar, {
  get: async ({ url } = {}) => {
    if (url === undefined) return state.cookies.map(entry => ({ ...entry }))
    const wanted = new URL(url)
    return state.cookies.filter(entry => cookieMatches(entry, { hostname: wanted.hostname })).map(entry => ({ ...entry }))
  },
  // Real Electron `cookies.remove(url, name)` matches Chromium's URL-send semantics: every
  // cookie of `name` on that host whose path prefix-matches `url` is deleted — including
  // HttpOnly entries on `/` when `url` is `/api`. Model that accurately so tests catch any
  // regression back to `cookies.remove`.
  remove: async (url, name) => {
    const wanted = new URL(url)
    const removalPath = wanted.pathname === '' ? '/' : wanted.pathname
    const kept = []
    const removed = []
    for (const entry of state.cookies) {
      if (
        entry.name === name
        && cookieDomainOf(entry) === wanted.hostname.toLowerCase()
        && cookiePathMatchesUrl(entry.path ?? '/', removalPath)
      ) {
        removed.push(entry)
        continue
      }
      kept.push(entry)
    }
    if (removed.length === 0) return
    state.cookies = kept
    state.cookieRemovals.push({ url, name })
    for (const entry of removed) {
      cookieJar.emit('changed', {}, { ...entry }, 'explicit', true)
    }
  },
  // Real Electron `cookies.set(details)` targets the exact (name, domain, path) key. An
  // `expirationDate` in the past deletes only that exact entry without touching HttpOnly
  // cookies of the same name at a shorter path such as `/`.
  set: async (details) => {
    const wanted = new URL(details.url)
    const hostname = (details.domain ?? wanted.hostname).replace(/^\.+/, '').toLowerCase()
    const path = details.path ?? (wanted.pathname === '' ? '/' : wanted.pathname)
    const name = details.name
    const expired = typeof details.expirationDate === 'number' && details.expirationDate <= Date.now() / 1000
    const keyMatches = entry =>
      entry.name === name
      && cookieDomainOf(entry) === hostname
      && (entry.path ?? '/') === path
    const existing = state.cookies.find(keyMatches)
    state.cookies = state.cookies.filter(entry => !keyMatches(entry))
    if (expired) {
      state.cookieRemovals.push({ url: details.url, name, path, expirationDate: details.expirationDate })
      if (existing) cookieJar.emit('changed', {}, { ...existing }, 'expired', true)
      return
    }
    const next = {
      name,
      value: details.value ?? '',
      domain: details.domain ?? wanted.hostname,
      path,
      secure: details.secure === true,
      httpOnly: details.httpOnly === true,
      hostOnly: !details.domain,
    }
    state.cookies.push(next)
    cookieJar.emit('changed', {}, { ...next }, 'explicit', false)
  },
  // The test's way of saying what a renderer's document.cookie or a Set-Cookie did, with
  // real jar semantics: the entry is in the jar (under its (name, domain, path) key, with
  // overwrite) BEFORE the 'changed' event fires, and a removal takes it out again.
  emitChanged: (cookie, cause = 'explicit', removed = false) => {
    const keyMatches = entry =>
      entry.name === cookie.name
      && cookieDomainOf(entry) === cookieDomainOf(cookie)
      && (entry.path ?? '/') === (cookie.path ?? '/')
    state.cookies = state.cookies.filter(entry => !keyMatches(entry))
    if (!removed) state.cookies.push({ ...cookie })
    cookieJar.emit('changed', {}, { ...cookie }, cause, removed)
  },
})

const makeSession = (partition = 'default') => {
  const webRequest = {
    beforeRequest: null,
    beforeSendHeaders: null,
    headersReceived: null,
    onBeforeRequest(filterOrListener, maybeListener) {
      const listener = typeof filterOrListener === 'function' ? filterOrListener : maybeListener
      webRequest.beforeRequest = typeof listener === 'function' ? listener : null
    },
    onBeforeSendHeaders(filterOrListener, maybeListener) {
      const listener = typeof filterOrListener === 'function' ? filterOrListener : maybeListener
      webRequest.beforeSendHeaders = typeof listener === 'function' ? listener : null
    },
    onHeadersReceived(filterOrListener, maybeListener) {
      const listener = typeof filterOrListener === 'function' ? filterOrListener : maybeListener
      webRequest.headersReceived = typeof listener === 'function' ? listener : null
    },
  }
  return Object.assign(new EventEmitter(), {
    cookies: cookieJar,
    webRequest,
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    clearStorageData: async () => {},
    clearCache: async () => {},
    resolveProxy: async (url) => (typeof state.resolvedProxy === 'function' ? state.resolvedProxy(url) : (state.resolvedProxy ?? 'DIRECT')),
    setProxy: async (config) => {
      state.proxyConfigs.push(config)
      if (!state.partitionProxies.has(partition)) state.partitionProxies.set(partition, [])
      state.partitionProxies.get(partition).push(config)
    },
    closeAllConnections: async () => {
      state.closedConnections ??= new Map()
      state.closedConnections.set(partition, (state.closedConnections.get(partition) ?? 0) + 1)
    },
    setPermissionRequestHandler: (handler) => {
      state.permissionRequestHandlers ??= new Map()
      state.permissionRequestHandlers.set(partition, handler)
    },
    setPermissionCheckHandler: (handler) => {
      state.permissionCheckHandlers ??= new Map()
      state.permissionCheckHandlers.set(partition, handler)
    },
  })
}

const defaultSession = makeSession()
const partitionSessions = new Map()

export const session = {
  defaultSession,
  fromPartition: (partition) => {
    if (!partitionSessions.has(partition)) partitionSessions.set(partition, makeSession(partition))
    return partitionSessions.get(partition)
  },
}

export class FakeWindow extends EventEmitter {
  constructor(options = {}) {
    super()
    this.options = options
    this.title = options.title ?? ''
    this.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? 800,
      height: options.height ?? 600,
    }
    this.visible = false
    this.minimized = false
    this.maximized = false
    this.fullScreen = false
    this.destroyed = false
    this.url = ''
    this.loaded = []
    this.shown = 0
    this.focused = 0
    this.webContents = new FakeWebContents(this)
    if (!options._popup) state.windows.push(this)
  }

  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isMinimized() { return this.minimized }
  isMaximized() { return this.maximized }
  isFullScreen() { return this.fullScreen }
  setFullScreen(value) { this.fullScreen = value; if (!value) this.emit('leave-full-screen') }
  show() { this.visible = true; this.shown += 1; this.emit('show') }
  hide() { this.visible = false; this.emit('hide') }
  setOpacity(value) { this.opacity = value }
  focus() { this.focused += 1 }
  restore() { this.minimized = false; this.visible = true; this.emit('restore') }
  minimize() { this.minimized = true }
  maximize() { this.maximized = true; this.emit('maximize') }
  unmaximize() { this.maximized = false; this.emit('unmaximize') }
  destroy() { this.destroyed = true; this.emit('closed') }
  close() { this.emit('close', { preventDefault: () => { this.prevented = true } }) }
  setTitle(title) { this.title = title }
  setTitleBarOverlay() {}
  setVibrancy() {}
  setProgressBar() {}
  setMinimumSize() {}
  moveTop() {}
  getBounds() { return { ...this.bounds } }
  // What the start window asks of a window: its rect, its growth into the team window's rect
  // and the hand-off, at which the team window shows behind it.
  getNormalBounds() { return this.getBounds() }
  setBounds(rect) { if (rect && typeof rect === 'object') this.bounds = { ...this.bounds, ...rect } }
  setContentBounds(rect) { if (rect && typeof rect === 'object') this.bounds = { ...this.bounds, ...rect } }
  setBackgroundColor() {}
  setSkipTaskbar() {}
  isFocused() { return false }
  showInactive() { this.visible = true; this.shown += 1; this.emit('show') }
  moveAbove() {}
  getMediaSourceId() { return 'window:1:0' }
  flashFrame() {}
  hold() {
    return new Promise((_resolve, reject) => {
      this.webContents.once('render-process-gone', () => { reject(Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED', errno: -3 })) })
    })
  }
  async loadURL(url) {
    this.url = url
    this.webContents.mainFrame.url = url
    try { this.webContents.mainFrame.origin = new URL(url).origin } catch { this.webContents.mainFrame.origin = '' }
    this.loaded.push(url)
    if (state.rejectLoads || this.rejectLoads) throw new Error(`the page ${url} did not load`)
    // 'request': the load stalls before the Host answers, so no cookie comes of it.
    if (state.holdLoads === 'request') await this.hold()
    // The Host trades the token of the launch URL for a cookie of the browser's session.
    // The real session cookie is `HttpOnly; SameSite=Strict` — attributes document.cookie
    // can never produce, which the Host cookie isolation watcher relies on.
    try {
      const parsed = new URL(url)
      const token = parsed.searchParams.get('token')
      if (token !== null) {
        const authority = parsed.protocol === 'https:' ? parsed.origin : parsed.host
        const name = `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`
        cookieJar.emitChanged({ name, value: token, domain: parsed.hostname, path: '/', httpOnly: true, sameSite: 'strict' }, 'explicit', false)
      }
    } catch { /* a page without an address of its own */ }
    // A page that hangs on its first load: the load ends only when its renderer goes.
    if (state.holdLoads === true) await this.hold()
    // The window is on the screen once its first page is there.
    if (!this.ready) {
      this.ready = true
      setImmediate(() => { if (!this.destroyed) this.emit('ready-to-show') })
    }
  }
}

// The page's side of the app's picker (preload.cjs showPicker): it shows, then answers with
// state.openAnswer, the shape of the system picker's answer that the tests set.
function answerPicker(contents, request) {
  state.pickers.push(request)
  setImmediate(async () => {
    const event = { sender: contents, senderFrame: contents.mainFrame }
    state.ipc.get('ds-bot:app-picker-shown')(event, request.id)
    const answer = typeof state.openAnswer === 'function' ? state.openAnswer(request) : (state.openAnswer ?? { canceled: true, filePaths: [] })
    if (answer.canceled || answer.filePaths[0] === undefined) {
      state.ipc.get('ds-bot:app-picker-cancel')(event, request.id)
      return
    }
    // The user makes a folder that is not there yet with 〔新建文件夹〕, then chooses it.
    if (request.mode === 'folder') {
      try { mkdirSync(answer.filePaths[0], { recursive: true }) } catch {}
    }
    const chosen = await state.ipc.get('ds-bot:app-picker-choose')(event, request.id, answer.filePaths[0])
    // A path that the picker refuses leaves it open; the user then cancels.
    if (chosen?.error !== undefined) state.ipc.get('ds-bot:app-picker-cancel')(event, request.id)
  })
}

class FakeWebContents extends EventEmitter {
  constructor(win) {
    super()
    this.win = win
    this.session = win?.options?.webPreferences?.session
      ?? (win?.options?.webPreferences?.partition ? session.fromPartition(win.options.webPreferences.partition) : defaultSession)
    this.mainFrame = { url: '', origin: '', parent: null, frameTreeNodeId: 1 }
    this.opener = win?.options?.opener ?? null
    this.isDestroyed = () => this.win.destroyed
    this.getURL = () => this.win.url
    this.isLoading = () => false
    this.isLoadingMainFrame = () => false
    this.getTitle = () => 'DS Bot'
    this.sent = []
    this.send = (...args) => {
      this.sent.push(args)
      if (args[0] === 'ds-bot:app-picker') answerPicker(this, args[1])
    }
    this.windowOpenHandler = null
    this.openedWindows = []
    this.setWindowOpenHandler = (handler) => { this.windowOpenHandler = typeof handler === 'function' ? handler : null }
    this.openWindow = (details, { opener = null } = {}) => {
      const response = this.windowOpenHandler ? this.windowOpenHandler(details) : { action: 'allow' }
      if (response?.action !== 'allow') return { response, child: null }
      const child = new FakeWindow({ ...response.overrideBrowserWindowOptions, opener, _popup: true })
      this.openedWindows.push(child)
      this.emit('did-create-window', child, details)
      return { response, child }
    }
    this.insertCSS = async () => {}
    this.toggleDevTools = () => {}
    this.loadURL = async url => { await this.win.loadURL(url) }
    this.reloads = 0
    this.reload = () => { this.reloads += 1 }
    this.osPid = 0
    this.getOSProcessId = () => this.osPid
    this.crashed = false
    this.isCrashed = () => this.crashed
    this.forcedCrashes = 0
    this.forcefullyCrashRenderer = () => {
      this.forcedCrashes += 1
      this.crashed = true
      setImmediate(() => { this.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 }) })
    }
    this.drags = []
    this.startDrag = (item) => { this.drags.push(item) }
  }
}

class FakeApp extends EventEmitter {
  constructor() {
    super()
    this.name = 'DS Bot'
    this.getVersion = () => '0.2.2'
    this.getLocale = () => 'en-US'
    this.getPath = (name) => paths[name] ?? join(root, String(name))
    this.getAppPath = () => paths.appPath
    this.setPath = (name, value) => { state.paths[name] = value }
    this.setName = (name) => { this.name = name }
    this.setAppUserModelId = (id) => { state.appId = id }
    this.commandLine = {
      appendSwitch: (name, value = '') => { state.switches.set(name, value) },
      hasSwitch: (name) => state.switches.has(name),
      getSwitchValue: (name) => state.switches.get(name) ?? '',
    }
    // The app starts a tick later, so that a test has its say before the app begins.
    this.whenReady = () => new Promise((done) => { setImmediate(done) })
    this.requestSingleInstanceLock = () => true
    this.releaseSingleInstanceLock = () => { state.lockReleased = (state.lockReleased ?? 0) + 1 }
    this.relaunch = (options) => { state.relaunches.push(options) }
    this.exit = (code) => { state.exits.push(code); this.emit('exit', code) }
    this.quit = () => {
      state.quits += 1
      const beforeQuitEvent = {
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true },
      }
      this.emit('before-quit', beforeQuitEvent)
      state.quitPrevented = beforeQuitEvent.defaultPrevented
      if (beforeQuitEvent.defaultPrevented) return
      const willQuitEvent = {
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true },
      }
      this.emit('will-quit', willQuitEvent)
      if (willQuitEvent.defaultPrevented) {
        state.quitPrevented = true
        return
      }
      // The windows go with the app, and their timers with them.
      for (const win of state.windows) if (!win.destroyed) win.destroy()
      this.emit('quit', { defaultPrevented: false, preventDefault() {} }, 0)
    }
    this.show = () => { state.appShown = (state.appShown ?? 0) + 1 }
    this.hide = () => { state.appHidden = (state.appHidden ?? 0) + 1 }
    this.focus = () => {}
    this.setAboutPanelOptions = () => {}
    this.setAsDefaultProtocolClient = () => {}
  }

  get isPackaged() { return state.packaged === true }
}

export const app = new FakeApp()

export const BrowserWindow = FakeWindow

export const WebContentsView = class {
  constructor(options) { this.options = options; this.webContents = new FakeWebContents({ destroyed: false, url: '' }) }
  setBounds() {}
  setVisible() {}
}

// Crashpad's options; the minidumps would go into app.getPath('crashDumps').
export const crashReporter = {
  start: (options) => { state.crashReporter = options },
}

export const Menu = {
  buildFromTemplate: (template) => ({ template }),
  setApplicationMenu: (menu) => { state.menus.push(menu) },
}

export const Tray = class extends EventEmitter {
  constructor(image) {
    super()
    if (state.trayFails) throw new Error('no system tray here')
    this.image = image
    this.menu = undefined
    state.tray = this
  }
  setToolTip(value) { this.tooltip = value }
  setContextMenu(menu) { this.menu = menu }
  destroy() { this.destroyed = true }
}

export const nativeImage = {
  createFromPath: () => ({
    empty: false,
    isEmpty: () => false,
    getSize: () => ({ width: 32, height: 32 }),
    toPNG: () => Buffer.alloc(8),
    resize() { return this },
    addRepresentation() {},
    setTemplateImage() {},
  }),
  createFromBuffer: (buf) => ({
    empty: !buf || buf.length === 0,
    isEmpty: () => !buf || buf.length === 0,
    getSize: () => ({ width: 32, height: 32 }),
    toPNG: () => Buffer.isBuffer(buf) ? buf : Buffer.alloc(8),
    resize() { return this },
  }),
}

export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false, themeSource: 'system' })

// One display, where the start window opens and the team window grows to.
const display = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
export const screen = {
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  getDisplayNearestPoint: () => state.displays?.[0] ?? display,
  getDisplayMatching: () => state.displays?.[0] ?? display,
  getPrimaryDisplay: () => state.displays?.[0] ?? display,
  getAllDisplays: () => state.displays ?? [display],
}

export const systemPreferences = {
  getAnimationSettings: () => ({ prefersReducedMotion: true }),
  // macOS reports the notification permission here; the shell reads it before showing.
  getNotificationSettings: () => ({ authorizationStatus: 'authorized' }),
  getMediaAccessStatus: () => state.microphoneStatus ?? 'granted',
  askForMediaAccess: async () => (state.microphoneGrant ?? true),
}

// Notifications the shell puts up: recorded, never shown (#1504).
export const notifications = []
export const Notification = class extends EventEmitter {
  static isSupported() { return true }
  constructor(options) { super(); this.options = options; notifications.push(this) }
  show() { this.shown = true }
  close() { this.closed = true; this.emit('close') }
}

export class ClipboardItem {
  constructor(items = {}) {
    this.items = items
    this.types = Object.keys(items)
  }
  async getType(type) { return this.items[type] }
}

export const clipboard = {
  writeText: async () => {},
  write: async (items) => { state.clipboardItems = items },
}

export const powerMonitor = new EventEmitter()

export const ipcMain = {
  handle: (channel, handler) => { state.ipc.set(channel, handler) },
  on: (channel, handler) => { state.ipc.set(channel, handler) },
}

export const dialog = {
  showMessageBox: async (...args) => {
    // Electron takes the window as the first argument and the box as the second.
    const options = args.length > 1 ? args[1] : args[0]
    state.dialogs.push(options)
    const answer = state.dialogAnswer ?? { response: 1 }
    return typeof answer === 'function' ? answer(options) : answer
  },
  showErrorBox: (title, message) => { state.dialogs.push({ title, message }) },
  showOpenDialog: async (...args) => {
    const options = args.length > 1 ? args[1] : args[0]
    state.dialogs.push(options)
    const answer = state.openAnswer ?? { canceled: true, filePaths: [] }
    return typeof answer === 'function' ? answer(options) : answer
  },
}

export const shell = {
  openExternal: async (url) => { state.opened = (state.opened ?? []).concat(url) },
  openPath: async () => '',
}
