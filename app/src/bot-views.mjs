import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path'
import { WebSocketServer } from 'ws'
import { allowedNavigation } from './bot-browser.mjs'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const PLAYWRIGHT_ARTIFACT_PREFIX = 'playwright-artifacts-'
const MAX_LIVE_VIEWS = 4
const IDLE_EVICT_MS = 5 * 60_000
const MAX_TABS_PER_BOT = 12
const MAX_CONSOLE_ERRORS = 20
const CONSOLE_PUBLISH_DEBOUNCE_MS = 120
const PERSIST_DEBOUNCE_MS = 400
const rectOf = (rect, zoom = 1) => ({
  x: Math.max(0, Math.round((rect?.left ?? 0) * zoom)),
  y: Math.max(0, Math.round((rect?.top ?? 0) * zoom)),
  width: Math.max(1, Math.round((rect?.width ?? 800) * zoom)),
  height: Math.max(1, Math.round((rect?.height ?? 600) * zoom)),
})
const BOT_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
export const isBotId = value => typeof value === 'string' && BOT_ID.test(value)

const MAX_DIAGNOSTIC_URL_CHARS = 256

export function redactDiagnosticUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return ''
  const trimmed = rawUrl.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    let out
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const suffix = parsed.search ? '?<redacted>' : ''
      out = `${parsed.origin}${parsed.pathname}${suffix}`
      if (out.length > MAX_DIAGNOSTIC_URL_CHARS) {
        const budget = Math.max(16, MAX_DIAGNOSTIC_URL_CHARS - suffix.length - 1)
        out = `${out.slice(0, budget)}…${suffix}`
      }
      return out
    }
    if (parsed.protocol === 'about:' || parsed.protocol === 'chrome-error:') {
      out = parsed.href.split(/[?#]/u)[0]
      return out.length > MAX_DIAGNOSTIC_URL_CHARS ? `${out.slice(0, MAX_DIAGNOSTIC_URL_CHARS - 1)}…` : out
    }
    return `${parsed.protocol}<redacted>`
  } catch {
    return '<invalid-url>'
  }
}

export function formatDiagnosticViews(views) {
  if (!Array.isArray(views) || views.length === 0) return ''
  const items = views.map(view => {
    const flags = []
    if (view.attached) flags.push('attached')
    else if (view.recentlyAttached) flags.push('recently-attached')
    if (view.visible) flags.push('visible')
    if (view.loading) flags.push('loading')
    if (!view.live) flags.push('closed')
    const parts = [
      `bot=${view.botId}`,
      `tab=${view.tabId}`,
      ...flags,
      `url=${view.url || 'about:blank'}`,
    ]
    if (view.lastUrl && view.lastUrl !== view.url) parts.push(`last=${view.lastUrl}`)
    if (view.error) parts.push(`error=${view.error}`)
    return `[${parts.join(' ')}]`
  })
  return `DS Bot: active browser views at failure (${views.length}): ${items.join(' ')}`
}

function containsPath(root, target) {
  const relative = relativePath(resolve(root), resolve(target))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${sep}`) && !isAbsolute(relative))
}

function isDirectChild(root, target) {
  const relative = relativePath(resolve(root), resolve(target))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${sep}`) && !relative.includes(sep) && !isAbsolute(relative)
}

export class BotViews {
  #window
  #WebContentsView
  #guests
  #origin
  #devTools
  #views = new Map()
  // Evicted tabs kept alive in the UI tab strip and lazily recreated when shown or operated on.
  #dormant = new Map()
  #tokens = new Map()
  #clients = new Map()
  #drainingClients = new Map()
  #server
  #wss
  #address
  #onChange
  #onInputShortcut
  #onProxyLogin
  #downloadPaths = new Map()
  #downloadRoots = new Map()
  #statePath
  #saved = {}
  #active = new Map()
  #held = new Set()
  #covered = false
  #windowHidden = false
  #systemPaused = false
  // The tabs whose view waits for a window to belong to.
  #waiting = new Set()
  #maxLiveViews
  #idleMs
  #maxTabsPerBot
  #persistDebounceMs
  #useSeq = 0
  #idleTimer = null
  #persistTimer = null
  #persistChain = Promise.resolve()
  #persistGen = 0
  #lastPersistedJson = null
  #disposed = false

  constructor({
    window, WebContentsView, guests, origin, devTools = false, onChange = () => {}, onInputShortcut = () => false, onProxyLogin = () => null, statePath,
    maxLiveViews = MAX_LIVE_VIEWS, idleMs = IDLE_EVICT_MS, maxTabsPerBot = MAX_TABS_PER_BOT,
    persistDebounceMs = PERSIST_DEBOUNCE_MS,
  }) {
    this.#window = window
    this.#WebContentsView = WebContentsView
    this.#guests = guests
    this.#origin = origin
    this.#devTools = devTools
    this.#onChange = onChange
    this.#onInputShortcut = onInputShortcut
    this.#onProxyLogin = onProxyLogin
    this.#statePath = statePath
    this.#maxLiveViews = maxLiveViews
    this.#idleMs = idleMs
    this.#maxTabsPerBot = maxTabsPerBot
    this.#persistDebounceMs = persistDebounceMs
    if (statePath !== undefined) {
      try {
        const stored = JSON.parse(readFileSync(statePath, 'utf8'))
        if (stored && typeof stored === 'object' && stored.bots && typeof stored.bots === 'object') {
          const bots = {}
          let changed = false
          for (const [botId, saved] of Object.entries(stored.bots)) {
            if (!saved || !Array.isArray(saved.tabs)) { changed = true; continue }
            const tabs = saved.tabs.flatMap(tab => {
              if (!tab || typeof tab.tabId !== 'string' || tab.tabId.length === 0) { changed = true; return [] }
              const url = typeof tab.url === 'string' ? tab.url : 'about:blank'
              const safeUrl = allowedNavigation(url, this.#origin()) ? url : 'about:blank'
              const title = safeUrl === url && typeof tab.title === 'string' ? tab.title : ''
              if (safeUrl !== url || title !== tab.title) changed = true
              return [{ tabId: tab.tabId, url: safeUrl, title }]
            })
            const active = tabs.some(tab => tab.tabId === saved.active) ? saved.active : tabs[0]?.tabId ?? null
            if (tabs.length !== saved.tabs.length || active !== saved.active) changed = true
            if (tabs.length === 0) { changed = true; continue }
            bots[botId] = { tabs, active }
          }
          if (Object.keys(bots).length !== Object.keys(stored.bots).length) changed = true
          this.#saved = bots
          if (changed) this.#persistSync()
          else this.#lastPersistedJson = this.#serializeState()
        }
      } catch {}
    }
    this.#server = createServer((_request, response) => { response.writeHead(404).end() })
    this.#wss = new WebSocketServer({ noServer: true })
    this.#server.on('upgrade', (request, socket, head) => {
      const peer = request.socket.remoteAddress
      const token = /^\/devtools\/browser\/([a-f0-9]{64})$/u.exec(request.url ?? '')?.[1]
      if (request.headers.origin !== undefined || !LOOPBACK.has(peer) || token === undefined || !this.#tokens.has(token)) {
        socket.destroy()
        return
      }
      this.#wss.handleUpgrade(request, socket, head, client => {
        this.#wss.emit('connection', client, request, this.#tokens.get(token))
      })
    })
    this.#wss.on('connection', (client, _request, botId) => this.#connect(client, botId))
    this.#server.listen(0, '127.0.0.1')
    this.#server.on('listening', () => { this.#address = this.#server.address() })
    if (Number.isFinite(this.#idleMs) && this.#idleMs > 0) {
      const interval = Math.min(Math.max(Math.floor(this.#idleMs / 3), 50), 60_000)
      this.#idleTimer = setInterval(() => this.#evictIdle(), interval)
      this.#idleTimer.unref?.()
    }
  }

  create(botId, { url = 'about:blank', createdByBot = false, openerId, tabId: requestedTabId, activate = true } = {}) {
    const tabId = requestedTabId ?? randomUUID()
    const existing = this.#views.get(tabId)
    if (existing) {
      if (existing.botId !== botId) throw new Error('Browser tab belongs to another Bot')
      this.#touch(existing)
      return existing
    }
    const dormant = this.#dormant.get(tabId)
    const wasDormant = dormant !== undefined
    if (dormant) {
      if (dormant.botId !== botId) throw new Error('Browser tab belongs to another Bot')
      this.#dormant.delete(tabId)
    }
    const { partition } = this.#guests.storageFor(`bot:${botId}`)
    const view = new this.#WebContentsView({
      webPreferences: {
        partition, nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true, devTools: this.#devTools,
      },
    })
    const entry = {
      tabId, botId, view, createdByBot, openerId, shown: false, visibleNow: false,
      bounds: rectOf(null),
      favicon: dormant?.favicon ?? null,
      fallbackUrl: url || dormant?.url || 'about:blank',
      lastNavigatedUrl: url || dormant?.url || 'about:blank',
      fallbackTitle: dormant?.title ?? '',
      sessions: new Map(), sessionMaps: new Map(), detachedChildSessions: new Set(), downloads: new Map(),
      lastAttachedAt: 0,
      downloadPath: this.#downloadPaths.get(botId), mainFrameId: undefined,
      debuggerWired: false, debuggerAttached: false, pendingNativeDetaches: 0,
      previewEmulating: false,
      previewAppearance: dormant?.previewAppearance ?? 'system',
      desiredPreviewAppearance: dormant?.previewAppearance ?? 'system',
      previewZoom: dormant?.previewZoom ?? 1,
      previewEmulationGen: 0,
      previewProcessGen: 0,
      previewEmulationQueue: Promise.resolve(),
      picking: false,
      pickingGen: 0,
      suppressNextEscUp: false,
      consoleErrors: [],
      consolePublishTimer: null,
      initialLoading: false, rawInitialLoad: Promise.resolve(), initialLoad: Promise.resolve(),
      busy: 0,
      lastUsedAt: Date.now(), lastUsedSeq: ++this.#useSeq,
    }
    this.#views.set(tabId, entry)
    const owner = this.#window()
    if (owner !== undefined && owner !== null) owner.contentView.addChildView(view)
    // Without a window the view waits for the next one.
    else this.#waiting.add(tabId)
    view.setBounds(rectOf(null))
    view.setVisible(false)
    const contents = view.webContents
    contents.setAudioMuted?.(true)
    contents.setZoomMode?.('isolated')
    const clients = this.#clients.get(botId) ?? []
    for (const client of clients) {
      if (client.discover) this.#send(client.socket, { method: 'Target.targetCreated', params: { targetInfo: this.#targetInfo(entry) } })
      if (client.autoAttach) client.attach(entry)
    }
    contents.on('did-navigate', () => {
      const navigated = contents.getURL()
      if (navigated) {
        entry.lastNavigatedUrl = navigated
        entry.fallbackTitle = ''
      }
      if (entry.previewZoom !== 1 && typeof contents.setZoomFactor === 'function') contents.setZoomFactor(entry.previewZoom)
      if (entry.desiredPreviewAppearance !== 'system') void this.#applyPreviewEmulation(entry, entry.desiredPreviewAppearance, { internal: true }).catch(() => {})
      this.#publish(entry)
    })
    contents.on('did-navigate-in-page', () => {
      const navigated = contents.getURL()
      if (navigated) entry.lastNavigatedUrl = navigated
      this.#publish(entry)
    })
    contents.on('page-title-updated', () => this.#publish(entry))
    contents.on('page-favicon-updated', (_event, favicons) => { entry.favicon = favicons?.[0] ?? null; this.#publish(entry) })
    contents.on('console-message', (event, levelArg, messageArg, lineArg, sourceArg) => {
      const rawLevel = levelArg !== undefined ? levelArg : event?.level
      if (rawLevel !== 3 && rawLevel !== 'error') return
      const rawMessage = typeof messageArg === 'string' ? messageArg : (typeof event?.message === 'string' ? event.message : '')
      const message = rawMessage.replace(/\s+/g, ' ').trim().slice(0, 300)
      if (message === '') return
      const rawSource = typeof sourceArg === 'string' ? sourceArg : (typeof event?.sourceId === 'string' ? event.sourceId : '')
      let cleanSource = rawSource
      if (/^https?:\/\//i.test(rawSource)) {
        try {
          const u = new URL(rawSource)
          cleanSource = `${u.origin}${u.pathname}`
        } catch {
          cleanSource = rawSource.split(/[?#]/)[0]
        }
      } else {
        cleanSource = rawSource.split(/[?#]/)[0]
      }
      const source = cleanSource.slice(-160)
      const rawLine = typeof lineArg === 'number' ? lineArg : (typeof event?.lineNumber === 'number' ? event.lineNumber : 0)
      const line = Number.isFinite(rawLine) && rawLine > 0 ? Math.trunc(rawLine) : 0
      entry.consoleErrors.push({ message, source, line, at: Date.now() })
      if (entry.consoleErrors.length > MAX_CONSOLE_ERRORS) {
        entry.consoleErrors.splice(0, entry.consoleErrors.length - MAX_CONSOLE_ERRORS)
      }
      this.#scheduleConsolePublish(entry)
    })
    contents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        if (typeof failedUrl === 'string' && failedUrl) entry.lastNavigatedUrl = failedUrl
        entry.initialLoading = false
        entry.error = description
        this.#publish(entry)
      }
    })
    contents.on('render-process-gone', (_event, details) => {
      if (details?.reason === 'clean-exit') return
      if (this.#views.get(tabId) !== entry) return
      const reason = typeof details?.reason === 'string' && details.reason.trim() !== '' ? details.reason.trim() : 'crashed'
      entry.initialLoading = false
      entry.error = reason === 'crashed' ? 'The page crashed.' : `The page crashed (${reason}).`
      entry.picking = false
      entry.pickingGen += 1
      entry.suppressNextEscUp = false
      if (entry.consolePublishTimer !== null) {
        clearTimeout(entry.consolePublishTimer)
        entry.consolePublishTimer = null
      }
      entry.previewEmulationGen += 1
      entry.previewProcessGen += 1
      entry.debuggerAttached = false
      entry.previewEmulating = false
      entry.previewAppearance = 'system'
      entry.mainFrameId = undefined
      entry.detachedChildSessions.clear()
      const detachedSockets = new Set()
      for (const [socket, sessionMap] of [...entry.sessionMaps]) {
        const rootSessionId = entry.sessions.get(socket)
        const childRoutes = []
        for (const [id, route] of [...sessionMap]) {
          if (route.entry !== entry) continue
          if (route.nativeId) {
            childRoutes.push([id, route])
            sessionMap.delete(id)
          }
        }
        // Detach child sessions leaves-first before detaching the root session so
        // Playwright tears down child and root CDP domains cleanly instead of hanging.
        const remaining = new Map(childRoutes)
        while (remaining.size > 0) {
          const leaves = [...remaining.entries()].filter(([id]) => ![...remaining.values()].some(r => r.parentNativeId === id))
          const batch = leaves.length > 0 ? leaves : [...remaining.entries()]
          for (const [id, route] of batch) {
            remaining.delete(id)
            const parentSessionId = route.parentNativeId || rootSessionId
            this.#send(socket, {
              ...(parentSessionId ? { sessionId: parentSessionId } : {}),
              method: 'Target.detachedFromTarget',
              params: { sessionId: id },
            })
          }
        }
        if (rootSessionId) {
          detachedSockets.add(socket)
          sessionMap.delete(rootSessionId)
          entry.sessions.delete(socket)
          entry.lastAttachedAt = Date.now()
          this.#send(socket, { sessionId: rootSessionId, method: 'Inspector.targetCrashed', params: {} })
          this.#send(socket, { method: 'Target.detachedFromTarget', params: { sessionId: rootSessionId, targetId: tabId } })
        }
        entry.sessionMaps.delete(socket)
      }
      for (const [socket, rootSessionId] of [...entry.sessions]) {
        if (detachedSockets.has(socket)) continue
        entry.sessions.delete(socket)
        entry.lastAttachedAt = Date.now()
        this.#send(socket, { sessionId: rootSessionId, method: 'Inspector.targetCrashed', params: {} })
        this.#send(socket, { method: 'Target.detachedFromTarget', params: { sessionId: rootSessionId, targetId: tabId } })
      }
      if (contents.debugger?.isAttached?.() === true) {
        try { contents.debugger.detach() } catch {}
      }
      this.#publish(entry)
    })
    contents.on('did-start-loading', () => this.#publish(entry))
    contents.on('did-stop-loading', () => { entry.initialLoading = false; this.#publish(entry) })
    contents.on('did-start-navigation', event => {
      if (event.isMainFrame && typeof event.url === 'string' && event.url) {
        entry.lastNavigatedUrl = event.url
      }
      if (event.isMainFrame && !event.isSameDocument) {
        entry.error = null
        entry.picking = false
        entry.pickingGen += 1
        entry.suppressNextEscUp = false
        entry.consoleErrors = []
        if (entry.consolePublishTimer !== null) {
          clearTimeout(entry.consolePublishTimer)
          entry.consolePublishTimer = null
        }
        this.#publish(entry)
      }
    })
    contents.on('will-navigate', (event, target) => { if (!allowedNavigation(target, this.#origin())) event.preventDefault() })
    contents.on('will-redirect', (event, target) => { if (!allowedNavigation(target, this.#origin())) event.preventDefault() })
    contents.on('will-frame-navigate', event => {
      if (event.isMainFrame && !allowedNavigation(event.url, this.#origin())) event.preventDefault()
    })
    contents.setWindowOpenHandler(({ url: target, postBody }) => {
      if (this.#views.get(tabId) === entry && postBody === undefined && allowedNavigation(target, this.#origin()) && this.#botTabCount(botId) < this.#maxTabsPerBot) {
        const popup = this.create(botId, { url: target, createdByBot: entry.sessions.size > 0, openerId: tabId })
        this.#publish(popup)
      }
      return { action: 'deny' }
    })
    contents.on('will-attach-webview', event => event.preventDefault())
    contents.on('before-input-event', (event, input) => {
      const type = String(input?.type ?? '')
      if (entry.suppressNextEscUp && input?.key === 'Escape' && type === 'keyUp') {
        entry.suppressNextEscUp = false
        event.preventDefault()
        return
      }
      if (entry.picking) {
        if (type === 'keyDown' || type === 'rawKeyDown' || type === 'keyUp' || type === 'char') {
          event.preventDefault()
          if (input?.key === 'Escape' && (type === 'keyDown' || type === 'rawKeyDown')) {
            const gen = entry.pickingGen
            entry.suppressNextEscUp = true
            void Promise.resolve(contents.executeJavaScript('try{window.__dsbPickerCancel?.()}catch{}'))
              .catch(() => {})
              .finally(() => {
                if (entry.pickingGen === gen) entry.picking = false
              })
          }
          return
        }
      }
      if (this.#onInputShortcut(input) === true) event.preventDefault()
    })
    contents.on('login', (event, details, authInfo, callback) => {
      event.preventDefault()
      const creds = authInfo?.isProxy ? this.#onProxyLogin(details, authInfo) : null
      if (creds) callback(creds.username, creds.password)
      else callback()
    })
    this.#guests.setDownloadHandler(`bot:${botId}`, (event, item, source) => {
      const target = [...this.#views.values()].find(value => value.botId === botId && value.view?.webContents === source)
      if (!target) { event.preventDefault(); return }
      this.#download(target, event, item)
    })
    if (activate) this.#active.set(botId, tabId)
    entry.initialLoading = wasDormant && url !== 'about:blank'
    let rawLoad
    try { rawLoad = Promise.resolve(contents.loadURL(url)) } catch (error) { rawLoad = Promise.reject(error) }
    entry.rawInitialLoad = rawLoad
    entry.initialLoad = rawLoad.then(
      () => {
        entry.initialLoading = false
        if (wasDormant && this.#views.get(tabId) === entry && !contents.isDestroyed()) {
          if (entry.previewZoom !== 1 && typeof contents.setZoomFactor === 'function') contents.setZoomFactor(entry.previewZoom)
          if (entry.desiredPreviewAppearance !== 'system') void this.#applyPreviewEmulation(entry, entry.desiredPreviewAppearance, { internal: true }).catch(() => {})
        }
      },
      () => { entry.initialLoading = false },
    )
    this.#remember(entry)
    this.#onChange({ type: wasDormant ? 'changed' : 'created', ...this.#state(entry) })
    this.#persist()
    this.#evictOverflow(tabId)
    return entry
  }

  #download(entry, event, item) {
    if (entry.downloadPath === undefined || entry.sessions.size === 0) {
      event.preventDefault()
      return
    }
    const downloadPath = this.#allowedDownloadPath(entry.botId, entry.downloadPath)
    if (downloadPath === undefined) {
      event.preventDefault()
      return
    }
    try {
      const guid = randomUUID()
      const savePath = join(downloadPath, guid)
      item.setSavePath(savePath)
      entry.downloads.set(guid, { item, savePath })
      this.#broadcast(entry.botId, { method: 'Browser.downloadWillBegin', params: {
        frameId: entry.tabId, guid, url: item.getURL(), suggestedFilename: item.getFilename(),
      } })
      const progress = state => this.#broadcast(entry.botId, { method: 'Browser.downloadProgress', params: {
        guid, receivedBytes: item.getReceivedBytes(), totalBytes: Math.max(0, item.getTotalBytes()),
        state: state === 'completed' ? 'completed' : state === 'interrupted' || state === 'cancelled' ? 'canceled' : 'inProgress',
      } })
      item.on('updated', (_event, state) => progress(state))
      item.once('done', (_event, state) => {
        progress(state)
        entry.downloads.delete(guid)
        if (state !== 'completed') void rm(savePath, { force: true }).catch(() => {})
      })
    } catch {
      event.preventDefault()
    }
  }

  #allowedDownloadPath(botId, requested) {
    if (typeof requested !== 'string' || !isAbsolute(requested)) return undefined
    const target = resolve(requested)
    const roots = this.#downloadRoots.get(botId) ?? []
    const allowedByRoot = roots.some(root => {
      if (containsPath(root, target)) return true
      try {
        return containsPath(realpathSync(root), target)
      } catch {
        return false
      }
    })
    const temporaryRoot = resolve(tmpdir())
    let temporaryRealRoot
    try {
      temporaryRealRoot = realpathSync(temporaryRoot)
    } catch {}
    const isArtifact = temporaryRealRoot !== undefined && [temporaryRoot, temporaryRealRoot].some(root =>
      isDirectChild(root, target) && basename(target).startsWith(PLAYWRIGHT_ARTIFACT_PREFIX))
    if (!allowedByRoot && !isArtifact) return undefined
    try {
      mkdirSync(target, { recursive: true })
      const realTarget = realpathSync(target)
      const inRoot = roots.some(root => {
        try {
          return containsPath(realpathSync(root), realTarget)
        } catch {
          return false
        }
      })
      const inArtifacts = isArtifact && temporaryRealRoot !== undefined
        && isDirectChild(temporaryRealRoot, realTarget)
        && basename(realTarget).startsWith(PLAYWRIGHT_ARTIFACT_PREFIX)
      return inRoot || inArtifacts ? realTarget : undefined
    } catch {
      return undefined
    }
  }

  place(tabId, rect, visible = rect !== null) {
    let entry = this.#views.get(tabId)
    if (!entry) {
      const dormant = this.#dormant.get(tabId)
      if (!dormant) return false
      if (visible !== true) return true
      const url = allowedNavigation(dormant.url, this.#origin()) ? dormant.url : 'about:blank'
      entry = this.create(dormant.botId, { tabId, url, createdByBot: dormant.createdByBot })
    }
    // The renderer reports CSS pixels; native view bounds are window DIPs.
    if (rect !== null) {
      const bounds = rectOf(rect, this.#window()?.webContents?.getZoomFactor() ?? 1)
      entry.bounds = bounds
      entry.view.setBounds(bounds)
    }
    entry.shown = visible === true
    this.#applyVisibility(entry)
    if (visible === true) {
      this.#touch(entry)
      // Re-apply this tab's own zoom factor when shown so same-origin tabs never drift visually.
      this.#liveContents(entry)?.setZoomFactor?.(entry.previewZoom)
      if (this.#active.get(entry.botId) !== tabId) {
        this.#active.set(entry.botId, tabId)
        this.#remember(entry)
        this.#persist()
      }
    }
    return true
  }

  async operate(botId, action, payload = {}) {
    if (action === 'close') return this.close(botId, payload.tabId)
    let entry = this.#views.get(payload.tabId)
    let resurrected = false
    if (!entry) {
      const dormant = this.#dormant.get(payload.tabId)
      if (dormant && dormant.botId === botId) {
        if (action === 'navigate') {
          const url = String(payload.url)
          if (!allowedNavigation(url, this.#origin())) throw new Error('This address is not allowed')
          entry = this.create(botId, { tabId: dormant.tabId, url, createdByBot: dormant.createdByBot, activate: false })
          this.#touch(entry)
          entry.busy += 1
          try {
            return await entry.rawInitialLoad
          } finally {
            entry.busy = Math.max(0, entry.busy - 1)
          }
        }
        const url = allowedNavigation(dormant.url, this.#origin()) ? dormant.url : 'about:blank'
        entry = this.create(botId, { tabId: dormant.tabId, url, createdByBot: dormant.createdByBot, activate: false })
        resurrected = true
        if (action === 'command' && payload.command === 'reload') return true
      }
    }
    entry = this.#owned(botId, payload.tabId)
    this.#touch(entry)
    entry.busy += 1
    try {
      if (resurrected && action === 'read') await entry.initialLoad
      const contents = this.#liveContents(entry)
      if (!contents) throw new Error('Browser tab is closed')
      switch (action) {
        case 'navigate': {
          const url = String(payload.url)
          if (!allowedNavigation(url, this.#origin())) throw new Error('This address is not allowed')
          entry.lastNavigatedUrl = url
          return await contents.loadURL(url)
        }
        case 'command':
          if (payload.command === 'back' && contents.canGoBack()) contents.goBack()
          else if (payload.command === 'forward' && contents.canGoForward()) contents.goForward()
          else if (payload.command === 'reload') contents.reload()
          else if (payload.command === 'stop') contents.stop()
          return true
        case 'focus':
          if (this.#isVisible(entry)) contents.focus()
          return true
        case 'read': return await contents.executeJavaScript(String(payload.script))
        case 'preview': {
          const options = payload.options && typeof payload.options === 'object' ? payload.options : payload
          let stateChanged = false
          if (typeof options.picking === 'boolean') {
            entry.picking = options.picking
            entry.pickingGen += 1
            if (options.picking) entry.suppressNextEscUp = false
          }
          if (options.clearErrors === true) {
            if (entry.consolePublishTimer !== null) {
              clearTimeout(entry.consolePublishTimer)
              entry.consolePublishTimer = null
            }
            if (entry.consoleErrors.length > 0) {
              entry.consoleErrors = []
              stateChanged = true
            }
          }
          if (typeof options.zoom === 'number' && Number.isFinite(options.zoom)) {
            const factor = Math.max(0.25, Math.min(3, options.zoom))
            if (entry.previewZoom !== factor) stateChanged = true
            entry.previewZoom = factor
            if (typeof contents.setZoomFactor === 'function') contents.setZoomFactor(factor)
          }
          if (typeof options.appearance === 'string') {
            const nextAppearance = options.appearance === 'light' || options.appearance === 'dark' ? options.appearance : 'system'
            entry.desiredPreviewAppearance = nextAppearance
            await this.#applyPreviewEmulation(entry, nextAppearance)
            // Always publish authoritative appearance back so an optimistic UI update
            // reconciles immediately if debugger attachment failed and fell back to 'system'.
            stateChanged = true
          }
          if (stateChanged) this.#publishTransient(entry)
          return true
        }
        default: throw new Error('Unknown browser view operation')
      }
    } finally {
      entry.busy = Math.max(0, entry.busy - 1)
    }
  }

  async close(botId, tabId) {
    const dormant = this.#dormant.get(tabId)
    if (!this.#views.has(tabId) && dormant && dormant.botId === botId) {
      this.#dormant.delete(tabId)
      this.#dropSaved(botId, tabId)
      this.#onChange({ type: 'closed', botId, tabId })
      return true
    }
    const entry = this.#owned(botId, tabId)
    for (const [socket, sessionId] of entry.sessions) {
      this.#send(socket, { method: 'Target.detachedFromTarget', params: { sessionId, targetId: tabId } })
      if ([...(this.#clients.get(botId) ?? [])].some(client => client.socket === socket && client.discover)) {
        this.#send(socket, { method: 'Target.targetDestroyed', params: { targetId: tabId } })
      }
    }
    for (const { item } of entry.downloads.values()) { try { item.cancel?.() } catch {} }
    entry.downloads.clear()
    this.#views.delete(tabId)
    this.#waiting.delete(tabId)
    this.#dormant.delete(tabId)
    this.#dropSaved(botId, tabId)
    const wasVisible = entry.visibleNow === true
    const liveContents = this.#liveContents(entry)
    const wasFocused = liveContents !== null
      && (typeof liveContents.isFocused === 'function' ? liveContents.isFocused() : wasVisible)
    // The view leaves the window too: only closing its contents would keep the child view.
    this.#window()?.contentView.removeChildView(entry.view)
    if (entry.consolePublishTimer !== null) {
      clearTimeout(entry.consolePublishTimer)
      entry.consolePublishTimer = null
    }
    entry.sessions.clear()
    entry.sessionMaps.clear()
    entry.previewEmulating = false
    entry.previewEmulationGen += 1
    this.#releaseDebugger(entry)
    this.#liveContents(entry)?.close({ waitForBeforeUnload: false })
    if (wasVisible && wasFocused) this.#returnFocusToWindow()
    this.#onChange({ type: 'closed', botId, tabId })
    return true
  }

  async forget(botId) {
    for (const [token, id] of this.#tokens) if (id === botId) this.#tokens.delete(token)
    const clients = new Set([
      ...(this.#clients.get(botId) ?? []),
      ...(this.#drainingClients.get(botId) ?? []),
    ])
    for (const client of clients) {
      void client.end?.()
      try { client.socket.close() } catch {}
      try { client.socket.terminate?.() } catch {}
    }
    this.#clients.delete(botId)
    this.#drainingClients.delete(botId)
    for (const entry of [...this.#views.values()]) if (entry.botId === botId) await this.close(botId, entry.tabId)
    for (const [tabId, dormant] of [...this.#dormant]) {
      if (dormant.botId === botId) {
        this.#dormant.delete(tabId)
        this.#onChange({ type: 'closed', botId, tabId })
      }
    }
    this.#downloadPaths.delete(botId)
    this.#downloadRoots.delete(botId)
    this.#held.delete(botId)
    this.#active.delete(botId)
    delete this.#saved[botId]
    this.#persist()
  }

  async endpoint(botId, { downloadRoots } = {}) {
    if (this.#held.has(botId)) throw new Error('The user has taken over this browser.')
    if (downloadRoots !== undefined) {
      if (!Array.isArray(downloadRoots) || downloadRoots.length > 4 || !Array.from(downloadRoots).every(root => typeof root === 'string' && isAbsolute(root))) {
        throw new Error('Invalid browser download roots.')
      }
      this.#downloadRoots.set(botId, [...new Set(downloadRoots.map(root => resolve(root)))])
      this.#downloadPaths.delete(botId)
      for (const entry of this.#views.values()) if (entry.botId === botId) entry.downloadPath = undefined
    }
    if (!this.#address) await new Promise(resolve => this.#server.once('listening', resolve))
    for (const entry of this.#views.values()) if (entry.botId === botId) this.#touch(entry)
    if (this.sync(botId).length === 0) {
      const saved = this.#saved[botId]
      const restored = saved?.tabs?.find(tab => tab.tabId === saved.active) ?? saved?.tabs?.[0]
      const url = restored && allowedNavigation(restored.url, this.#origin()) ? restored.url : 'about:blank'
      this.create(botId, { url, ...(restored?.tabId ? { tabId: restored.tabId } : {}), createdByBot: true })
    }
    for (const [token, id] of this.#tokens) if (id === botId) this.#tokens.delete(token)
    const token = randomBytes(32).toString('hex')
    this.#tokens.set(token, botId)
    return `ws://127.0.0.1:${this.#address.port}/devtools/browser/${token}`
  }

  /**
   * The app's card is up in the window (main.mjs askInWindow). The views are drawn above the
   * page, so they stay hidden until it goes, or they would cover the card.
   * @param {boolean} covered
   */
  cover(covered) {
    this.#covered = covered === true
    this.#syncVisibility()
  }

  /** The host window is hidden to the tray or minimized: hide and mute views without losing card cover state. */
  setWindowHidden(hidden) {
    this.#windowHidden = hidden === true
    this.#syncVisibility()
  }

  /** The machine suspended or locked: hide and mute views without disturbing window or card flags. */
  setSystemPaused(paused) {
    this.#systemPaused = paused === true
    this.#syncVisibility()
  }

  sync(botId) {
    return [...this.#views.values()].filter(entry => entry.botId === botId).map(entry => this.#state(entry))
  }

  /**
   * The window that owned the views is gone. The views that went with it are dropped; the
   * ones that are still alive wait for the window that comes next.
   */
  release() {
    for (const [tabId, entry] of [...this.#views]) {
      if (this.#liveContents(entry)) {
        entry.visibleNow = false
        this.#waiting.add(tabId)
        continue
      }
      for (const { item } of entry.downloads.values()) { try { item.cancel?.() } catch {} }
      entry.downloads.clear()
      entry.sessions.clear()
      entry.sessionMaps.clear()
      this.#views.delete(tabId)
      this.#waiting.delete(tabId)
      if (this.#active.get(entry.botId) === tabId) this.#active.delete(entry.botId)
    }
  }

  /** The views that waited for a window join it, so that the tabs go on. */
  attach(window) {
    if (window === undefined || window === null) return
    for (const [tabId, entry] of [...this.#views]) {
      if (!this.#waiting.has(tabId)) continue
      if (!this.#liveContents(entry)) {
        this.#views.delete(tabId)
        this.#waiting.delete(tabId)
        if (this.#active.get(entry.botId) === tabId) this.#active.delete(entry.botId)
        continue
      }
      window.contentView.addChildView(entry.view)
      this.#waiting.delete(tabId)
      this.#applyVisibility(entry)
    }
  }

  diagnosticViews(now = Date.now()) {
    const RECENT_ATTACH_MS = 10_000
    return [...this.#views.values()]
      .sort((a, b) => Number(b.sessions.size > 0) - Number(a.sessions.size > 0)
        || Number(b.lastAttachedAt > 0 && now - b.lastAttachedAt <= RECENT_ATTACH_MS) - Number(a.lastAttachedAt > 0 && now - a.lastAttachedAt <= RECENT_ATTACH_MS)
        || Number(b.visibleNow === true) - Number(a.visibleNow === true)
        || b.lastUsedSeq - a.lastUsedSeq)
      .map(entry => {
        let contents = null
        let url = ''
        let loading = entry.initialLoading === true
        try {
          contents = this.#liveContents(entry)
          url = redactDiagnosticUrl(this.#urlOf(entry))
          loading = (contents?.isLoading?.() ?? false) || entry.initialLoading === true
        } catch {
          contents = null
          url = redactDiagnosticUrl(entry.fallbackUrl || 'about:blank')
          loading = entry.initialLoading === true
        }
        const attached = entry.sessions.size > 0
        const recentlyAttached = !attached && entry.lastAttachedAt > 0 && now - entry.lastAttachedAt <= RECENT_ATTACH_MS
        return {
          botId: entry.botId,
          tabId: entry.tabId,
          url,
          lastUrl: redactDiagnosticUrl(entry.lastNavigatedUrl || ''),
          attached,
          recentlyAttached,
          visible: entry.visibleNow === true,
          loading,
          live: contents !== null,
          error: entry.error ? String(entry.error).replace(/\s+/gu, ' ').trim().slice(0, 120) : null,
        }
      })
  }

  hasFocusedView() {
    for (const entry of this.#views.values()) {
      const contents = this.#liveContents(entry)
      if (entry.visibleNow && contents?.isFocused?.()) {
        return true
      }
    }
    return false
  }

  hasVisibleViewAt(point) {
    return this.#findVisibleViewAt(point) !== null
  }

  /**
   * Routes a window-level back/forward command (Windows `app-command`) to the Bot browser
   * view under `point` or currently focused so side buttons navigate that webpage instead
   * of switching DS Bot conversations. Returns `true` when a Bot browser view owns the event.
   */
  navigateActiveView(direction, point = null) {
    if (direction !== 'back' && direction !== 'forward') return false
    const entry = this.#findVisibleViewAt(point) ?? this.#findFocusedView()
    if (!entry) return false
    const contents = this.#liveContents(entry)
    if (!contents) return false
    if (direction === 'back' && contents.canGoBack()) contents.goBack()
    else if (direction === 'forward' && contents.canGoForward()) contents.goForward()
    return true
  }

  #findFocusedView() {
    for (const entry of this.#views.values()) {
      const contents = this.#liveContents(entry)
      if (entry.visibleNow && contents?.isFocused?.()) {
        return entry
      }
    }
    return null
  }

  #findVisibleViewAt(point) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null
    for (const entry of this.#views.values()) {
      if (!entry.visibleNow || !this.#liveContents(entry)) continue
      // Bounds reflect the latest renderer `place()` report (in window DIPs).
      const b = entry.bounds
      if (!b) continue
      if (point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height) {
        return entry
      }
    }
    return null
  }

  dispose() {
    this.#disposed = true
    if (this.#idleTimer !== null) { clearInterval(this.#idleTimer); this.#idleTimer = null }
    if (this.#persistTimer !== null) { clearTimeout(this.#persistTimer); this.#persistTimer = null }
    this.#persistSync()
    for (const entry of this.#views.values()) {
      for (const { item } of entry.downloads.values()) { try { item.cancel?.() } catch {} }
      entry.downloads.clear()
      if (entry.consolePublishTimer !== null) {
        clearTimeout(entry.consolePublishTimer)
        entry.consolePublishTimer = null
      }
      entry.sessions.clear()
      entry.sessionMaps.clear()
      entry.previewEmulating = false
      entry.previewEmulationGen += 1
      entry.previewProcessGen += 1
      this.#releaseDebugger(entry)
      this.#liveContents(entry)?.close({ waitForBeforeUnload: false })
    }
    const allClients = new Set()
    for (const clients of this.#clients.values()) for (const client of clients) allClients.add(client)
    for (const clients of this.#drainingClients.values()) for (const client of clients) allClients.add(client)
    for (const client of allClients) {
      void client.end?.()
      try { client.socket.close() } catch {}
      try { client.socket.terminate?.() } catch {}
    }
    this.#views.clear()
    this.#dormant.clear()
    this.#waiting.clear()
    this.#tokens.clear()
    this.#clients.clear()
    this.#drainingClients.clear()
    this.#wss.close()
    this.#server.close()
  }

  async hold(botId, held) {
    if (!held) {
      this.#held.delete(botId)
      return true
    }
    this.#held.add(botId)
    for (const [token, id] of this.#tokens) if (id === botId) this.#tokens.delete(token)
    const clients = [...(this.#clients.get(botId) ?? [])]
    const endings = []
    for (const client of clients) endings.push(client.end?.({ detachNative: true }))
    await Promise.all(endings)
    for (const client of clients) {
      try { client.socket.close() } catch {}
      try { client.socket.terminate?.() } catch {}
      this.#dropDrainingClient(botId, client)
    }
    return true
  }

  #dropDrainingClient(botId, clientState) {
    const draining = this.#drainingClients.get(botId)
    if (draining === undefined) return
    draining.delete(clientState)
    if (draining.size === 0) this.#drainingClients.delete(botId)
  }

  #touch(entry) {
    entry.lastUsedAt = Date.now()
    entry.lastUsedSeq = ++this.#useSeq
  }

  #botTabCount(botId) {
    let count = 0
    for (const entry of this.#views.values()) if (entry.botId === botId) count += 1
    for (const entry of this.#dormant.values()) if (entry.botId === botId) count += 1
    return count
  }

  #isVisible(entry) {
    return entry.shown === true && !this.#covered && !this.#windowHidden && !this.#systemPaused
  }

  #returnFocusToWindow() {
    if (this.#windowHidden || this.#systemPaused) return
    const win = this.#window()
    const main = win?.webContents
    if (!main || main.isDestroyed?.()) return
    if (win.isVisible?.() === false || win.isMinimized?.() === true) return
    if (typeof win.isFocused === 'function' && !win.isFocused()) return
    main.focus?.()
  }

  #applyVisibility(entry) {
    const contents = this.#liveContents(entry)
    if (!contents) return
    const visibleNow = this.#isVisible(entry)
    const wasVisible = entry.visibleNow === true
    const wasFocused = typeof contents.isFocused === 'function' ? contents.isFocused() : wasVisible
    entry.visibleNow = visibleNow
    entry.view.setVisible(visibleNow)
    contents.setAudioMuted?.(!visibleNow)
    contents.setBackgroundThrottling?.(!visibleNow)
    if (wasVisible && !visibleNow && wasFocused) this.#returnFocusToWindow()
  }

  #syncVisibility() {
    for (const entry of this.#views.values()) this.#applyVisibility(entry)
  }

  #evictable(entry) {
    // Never evict the actively shown tab (even while minimized/locked) so open pages
    // keep live DOM, scroll, and form state; #applyVisibility throttles & mutes it instead.
    return entry.shown !== true && entry.busy === 0 && entry.sessions.size === 0 && entry.downloads.size === 0
  }

  #evictEntry(entry) {
    if (!this.#views.has(entry.tabId) || !this.#evictable(entry)) return
    const destroyed = this.#liveContents(entry) === null
    const state = destroyed
      ? {
        botId: entry.botId, tabId: entry.tabId, createdByBot: entry.createdByBot,
        url: this.#saved[entry.botId]?.tabs?.find(tab => tab.tabId === entry.tabId)?.url ?? entry.fallbackUrl ?? 'about:blank',
        title: this.#saved[entry.botId]?.tabs?.find(tab => tab.tabId === entry.tabId)?.title ?? entry.fallbackTitle ?? '',
        loading: false, canGoBack: false, canGoForward: false,
        favicon: entry.favicon ?? null, error: entry.error ?? null, live: false, botAttached: false,
        consoleErrors: [], previewAppearance: entry.previewAppearance, previewZoom: entry.previewZoom,
      }
      : this.#state(entry)
    if (!destroyed) this.#remember(entry)
    for (const client of this.#clients.get(entry.botId) ?? []) {
      if (client.discover) this.#send(client.socket, { method: 'Target.targetDestroyed', params: { targetId: entry.tabId } })
    }
    this.#dormant.set(entry.tabId, {
      botId: entry.botId, tabId: entry.tabId, url: state.url, title: state.title,
      createdByBot: entry.createdByBot, favicon: state.favicon,
      previewAppearance: entry.previewAppearance, previewZoom: entry.previewZoom,
    })
    if (entry.consolePublishTimer !== null) {
      clearTimeout(entry.consolePublishTimer)
      entry.consolePublishTimer = null
    }
    this.#views.delete(entry.tabId)
    this.#waiting.delete(entry.tabId)
    this.#window()?.contentView.removeChildView(entry.view)
    entry.previewEmulating = false
    entry.previewEmulationGen += 1
    this.#releaseDebugger(entry)
    if (!destroyed) this.#liveContents(entry)?.close({ waitForBeforeUnload: false })
  }

  #evictOverflow(keepTabId) {
    if (!Number.isFinite(this.#maxLiveViews) || this.#maxLiveViews <= 0) return
    while (this.#views.size > this.#maxLiveViews) {
      let oldest = null
      for (const entry of this.#views.values()) {
        if (entry.tabId === keepTabId || !this.#evictable(entry)) continue
        if (oldest === null || entry.lastUsedAt < oldest.lastUsedAt
          || (entry.lastUsedAt === oldest.lastUsedAt && entry.lastUsedSeq < oldest.lastUsedSeq)) {
          oldest = entry
        }
      }
      if (oldest === null) break
      this.#evictEntry(oldest)
    }
  }

  #evictIdle() {
    if (this.#disposed || !Number.isFinite(this.#idleMs) || this.#idleMs <= 0) return
    const cutoff = Date.now() - this.#idleMs
    for (const entry of [...this.#views.values()]) {
      if (this.#evictable(entry) && entry.lastUsedAt <= cutoff) this.#evictEntry(entry)
    }
  }

  #owned(botId, tabId) {
    const entry = this.#views.get(tabId)
    if (!entry || entry.botId !== botId) throw new Error('Browser tab does not belong to this Bot')
    return entry
  }

  #liveContents(entry) {
    const contents = entry?.view?.webContents
    return contents && !contents.isDestroyed() ? contents : null
  }

  #urlOf(entry) {
    const current = this.#liveContents(entry)?.getURL()
    return current || entry.fallbackUrl || 'about:blank'
  }

  #titleOf(entry) {
    const current = this.#liveContents(entry)?.getTitle()
    return current || entry.fallbackTitle || ''
  }

  #state(entry) {
    const contents = this.#liveContents(entry)
    return {
      botId: entry.botId, tabId: entry.tabId, createdByBot: entry.createdByBot,
      url: this.#urlOf(entry), title: this.#titleOf(entry), loading: (contents?.isLoading() ?? false) || entry.initialLoading === true,
      canGoBack: contents?.canGoBack() ?? false, canGoForward: contents?.canGoForward() ?? false,
      favicon: entry.favicon ?? null, error: entry.error ?? null, live: contents !== null,
      botAttached: entry.sessions.size > 0,
      consoleErrors: entry.consoleErrors.map(item => ({ ...item })),
      previewAppearance: entry.previewAppearance,
      previewZoom: entry.previewZoom,
    }
  }

  #publish(entry) {
    if (this.#views.get(entry.tabId) !== entry || !this.#liveContents(entry)) return
    if (this.#remember(entry)) this.#persist()
    this.#onChange({ type: 'changed', ...this.#state(entry) })
  }

  #publishTransient(entry) {
    if (this.#views.get(entry.tabId) !== entry || !this.#liveContents(entry)) return
    this.#onChange({ type: 'changed', ...this.#state(entry) })
  }

  #scheduleConsolePublish(entry) {
    if (this.#views.get(entry.tabId) !== entry || !this.#liveContents(entry)) return
    if (entry.consolePublishTimer !== null) return
    entry.consolePublishTimer = setTimeout(() => {
      entry.consolePublishTimer = null
      this.#publishTransient(entry)
    }, CONSOLE_PUBLISH_DEBOUNCE_MS)
    entry.consolePublishTimer.unref?.()
  }

  #remember(entry) {
    const previous = this.#saved[entry.botId] ?? { tabs: [], active: null }
    const url = this.#urlOf(entry)
    const title = this.#titleOf(entry)
    const nextActive = this.#active.get(entry.botId) ?? previous.active ?? entry.tabId
    const existing = previous.tabs.find(tab => tab.tabId === entry.tabId)
    if (existing && existing.url === url && existing.title === title && previous.active === nextActive && previous.tabs.at(-1) === existing) {
      return false
    }
    const tabs = previous.tabs.filter(tab => tab.tabId !== entry.tabId)
    tabs.push({ tabId: entry.tabId, url, title })
    this.#saved[entry.botId] = { tabs, active: nextActive }
    return true
  }

  #dropSaved(botId, tabId) {
    const previous = this.#saved[botId]
    if (!previous) return
    const tabs = previous.tabs.filter(tab => tab.tabId !== tabId)
    const wasActive = this.#active.get(botId) === tabId
    const active = wasActive ? tabs.at(-1)?.tabId ?? null : previous.active
    if (tabs.length === 0) {
      delete this.#saved[botId]
      this.#active.delete(botId)
    } else {
      if (wasActive) this.#active.set(botId, active)
      this.#saved[botId] = { tabs, active }
    }
    this.#persist()
  }

  #serializeState() {
    return JSON.stringify({ version: 1, bots: this.#saved })
  }

  #persist() {
    if (this.#statePath === undefined || this.#disposed) return
    if (this.#persistTimer !== null) return
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = null
      this.#enqueuePersist()
    }, this.#persistDebounceMs)
    this.#persistTimer.unref?.()
  }

  #enqueuePersist() {
    if (this.#statePath === undefined || this.#disposed) return
    const snapshot = this.#serializeState()
    if (snapshot === this.#lastPersistedJson) return
    this.#persistChain = this.#persistChain.then(async () => {
      if (this.#disposed || this.#statePath === undefined) return
      const gen = this.#persistGen
      const latest = this.#serializeState()
      if (latest === this.#lastPersistedJson) return
      const temporary = `${this.#statePath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await mkdir(dirname(this.#statePath), { recursive: true })
        await writeFile(temporary, latest)
        if (this.#disposed || gen !== this.#persistGen) {
          await rm(temporary, { force: true }).catch(() => {})
          return
        }
        await rename(temporary, this.#statePath)
        this.#lastPersistedJson = latest
      } catch {
        await rm(temporary, { force: true }).catch(() => {})
      }
    })
  }

  #persistSync() {
    this.#persistGen += 1
    if (this.#persistTimer !== null) {
      clearTimeout(this.#persistTimer)
      this.#persistTimer = null
    }
    if (this.#statePath === undefined) return
    const latest = this.#serializeState()
    if (latest === this.#lastPersistedJson) return
    const temporary = `${this.#statePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.#statePath), { recursive: true })
      writeFileSync(temporary, latest)
      renameSync(temporary, this.#statePath)
      this.#lastPersistedJson = latest
    } catch {
      try { unlinkSync(temporary) } catch {}
    }
  }

  #rememberDetachedChildSession(entry, id) {
    if (!id) return
    entry.detachedChildSessions.add(id)
    if (entry.detachedChildSessions.size > 256) {
      const drop = entry.detachedChildSessions.size - 128
      let count = 0
      for (const staleId of entry.detachedChildSessions) {
        entry.detachedChildSessions.delete(staleId)
        if (++count >= drop) break
      }
    }
  }

  #ensureDebugger(entry) {
    const contents = this.#liveContents(entry)
    if (!contents) return
    const debuggerApi = contents.debugger
    if (!entry.debuggerWired) {
      entry.debuggerWired = true
      debuggerApi.on('message', (_event, method, params, childSessionId) => {
        if (method === 'Target.attachedToTarget' && params?.sessionId) {
          const alreadyDetached = entry.detachedChildSessions.has(params.sessionId)
            || Boolean(childSessionId && entry.detachedChildSessions.has(childSessionId))
          if (alreadyDetached) {
            this.#rememberDetachedChildSession(entry, params.sessionId)
            return
          }
          if (entry.sessions.size === 0) return
          const parentNativeId = childSessionId && childSessionId !== params.sessionId ? childSessionId : undefined
          for (const [socket, sessionMap] of entry.sessionMaps) {
            if (params.sessionId !== entry.sessions.get(socket)) {
              sessionMap.set(params.sessionId, { entry, nativeId: params.sessionId, parentNativeId })
            }
          }
        } else if (method === 'Target.detachedFromTarget' && params?.sessionId) {
          this.#rememberDetachedChildSession(entry, params.sessionId)
          if (entry.sessions.size === 0) return
          const removed = new Set([params.sessionId])
          let changed = true
          while (changed) {
            changed = false
            for (const sessionMap of entry.sessionMaps.values()) {
              for (const [id, route] of sessionMap) {
                if (removed.has(id) || (route.parentNativeId && removed.has(route.parentNativeId))) {
                  sessionMap.delete(id)
                  removed.add(id)
                  this.#rememberDetachedChildSession(entry, id)
                  changed = true
                }
              }
            }
          }
        } else if (entry.sessions.size === 0) {
          return
        }
        const isChildSession = Boolean(childSessionId)
        this.#sendToSessions(
          entry,
          { method, params: this.#framePayload(entry, method, params, { isChildSession }) },
          childSessionId,
          { registerSession: method !== 'Target.detachedFromTarget' },
        )
      })
      debuggerApi.on('detach', () => {
        entry.debuggerAttached = false
        entry.previewEmulating = false
        entry.mainFrameId = undefined
        entry.detachedChildSessions.clear()
      })
    }
    const attached = typeof debuggerApi.isAttached === 'function' ? debuggerApi.isAttached() : entry.debuggerAttached
    if (!attached) {
      debuggerApi.attach('1.3')
    }
    entry.debuggerAttached = true
  }

  #applyPreviewEmulation(entry, requestedMode, { internal = false } = {}) {
    const gen = ++entry.previewEmulationGen
    const procGen = entry.previewProcessGen
    const run = async () => {
      if (gen !== entry.previewEmulationGen || procGen !== entry.previewProcessGen) return
      if (this.#views.get(entry.tabId) !== entry) return
      const mode = internal ? entry.desiredPreviewAppearance : requestedMode
      const contents = this.#liveContents(entry)
      if (typeof contents?.debugger?.sendCommand !== 'function') {
        entry.previewEmulating = false
        entry.previewAppearance = 'system'
        return
      }
      if (mode === 'light' || mode === 'dark') {
        const prevEmulating = entry.previewEmulating
        const prevAppearance = entry.previewAppearance
        try {
          this.#ensureDebugger(entry)
          await contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: mode }],
          })
          if (procGen !== entry.previewProcessGen || this.#views.get(entry.tabId) !== entry || (!entry.debuggerAttached && contents.debugger.isAttached?.() !== true)) return
          entry.previewEmulating = true
          entry.previewAppearance = mode
          if (internal && gen === entry.previewEmulationGen && prevAppearance !== mode) {
            this.#publishTransient(entry)
          }
        } catch {
          if (procGen !== entry.previewProcessGen || this.#views.get(entry.tabId) !== entry) return
          const stillAttached = entry.debuggerAttached || contents.debugger.isAttached?.() === true
          if (entry.sessions.size > 0 && prevEmulating && stillAttached) {
            entry.previewEmulating = true
            entry.previewAppearance = prevAppearance
          } else {
            entry.previewEmulating = false
            entry.previewAppearance = 'system'
            if (gen === entry.previewEmulationGen) entry.desiredPreviewAppearance = 'system'
            this.#releaseDebugger(entry)
          }
          if (gen === entry.previewEmulationGen) this.#publishTransient(entry)
        }
        return
      }
      const prevAppearance = entry.previewAppearance
      const wasEmulating = entry.previewEmulating
      if (wasEmulating && (entry.debuggerAttached || contents.debugger.isAttached?.() === true)) {
        let cleared = true
        try {
          await contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] })
        } catch {
          cleared = false
        }
        if (procGen !== entry.previewProcessGen || this.#views.get(entry.tabId) !== entry) return
        if (!cleared && entry.sessions.size > 0) {
          // Bot still owns the CDP session so we cannot detach; keep the real emulated state.
          entry.previewEmulating = true
          entry.previewAppearance = prevAppearance
          if (gen === entry.previewEmulationGen) this.#publishTransient(entry)
          return
        }
        entry.previewEmulating = false
        entry.previewAppearance = 'system'
        this.#releaseDebugger(entry)
        return
      }
      entry.previewEmulating = false
      entry.previewAppearance = 'system'
    }
    const next = entry.previewEmulationQueue.then(run, run)
    entry.previewEmulationQueue = next.catch(() => {})
    return next
  }

  #releaseDebugger(entry, { resetForPreview = false } = {}) {
    if (entry.sessions.size > 0) return
    if (!resetForPreview && entry.previewEmulating) return
    const contents = this.#liveContents(entry)
    if (!contents) {
      entry.debuggerAttached = false
      entry.previewEmulating = false
      entry.mainFrameId = undefined
      entry.detachedChildSessions.clear()
      return
    }
    if (entry.pendingNativeDetaches > 0) return
    const debuggerApi = contents.debugger
    const restorePreview = resetForPreview && entry.desiredPreviewAppearance !== 'system'
    if (entry.debuggerAttached || debuggerApi?.isAttached?.() === true) {
      try { debuggerApi?.detach?.() } catch {}
    }
    entry.debuggerAttached = false
    entry.previewEmulating = false
    entry.mainFrameId = undefined
    entry.detachedChildSessions.clear()
    if (restorePreview && this.#views.get(entry.tabId) === entry && !contents.isDestroyed()) {
      void this.#applyPreviewEmulation(entry, entry.desiredPreviewAppearance, { internal: true }).catch(() => {})
    }
  }

  #frameId(entry, frameId) {
    return frameId === entry.mainFrameId ? entry.tabId : frameId
  }

  #framePayload(entry, method, payload, { isChildSession = false } = {}) {
    if (!payload || typeof payload !== 'object') return payload
    if (!isChildSession) {
      if (method === 'Page.getFrameTree' && payload.frameTree?.frame && !payload.frameTree.frame.parentId) {
        entry.mainFrameId = payload.frameTree.frame.id
      }
      if (method === 'Page.frameNavigated' && payload.frame && !payload.frame.parentId) entry.mainFrameId = payload.frame.id
      if (method === 'Page.frameAttached' && !payload.parentFrameId) entry.mainFrameId = payload.frameId
    }
    // Fast path: 99% of CDP payloads (screenshots, DOM/AX trees, network bodies) carry
    // no frame references matching mainFrameId; skip expensive multi-MB structuredClone.
    const mainId = entry.mainFrameId
    if (mainId === undefined || mainId === entry.tabId) return payload
    const hasFrameTree = method === 'Page.getFrameTree' && Boolean(payload.frameTree?.frame)
    const hasFrameObj = Boolean(payload.frame)
    const hasDirectMatch = payload.frameId === mainId
      || payload.parentFrameId === mainId
      || payload.context?.auxData?.frameId === mainId
      || payload.targetInfo?.parentFrameId === mainId
    if (!hasFrameTree && !hasFrameObj && !hasDirectMatch) return payload
    const value = structuredClone(payload)
    const mapFrame = frame => {
      if (!frame) return
      if (frame.id !== undefined) frame.id = this.#frameId(entry, frame.id)
      if (frame.parentId !== undefined) frame.parentId = this.#frameId(entry, frame.parentId)
    }
    const mapFrameTree = node => {
      if (!node) return
      mapFrame(node.frame)
      for (const child of node.childFrames ?? []) mapFrameTree(child)
    }
    if (hasFrameTree) mapFrameTree(value.frameTree)
    if (value.frameId !== undefined) value.frameId = this.#frameId(entry, value.frameId)
    if (value.parentFrameId !== undefined) value.parentFrameId = this.#frameId(entry, value.parentFrameId)
    if (value.frame) mapFrame(value.frame)
    if (value.context?.auxData?.frameId !== undefined) value.context.auxData.frameId = this.#frameId(entry, value.context.auxData.frameId)
    if (value.targetInfo?.parentFrameId !== undefined) value.targetInfo.parentFrameId = this.#frameId(entry, value.targetInfo.parentFrameId)
    return value
  }

  #sendToSessions(entry, message, childSessionId, { registerSession = true } = {}) {
    for (const [socket, rootSessionId] of entry.sessions) {
      if (registerSession && childSessionId && childSessionId !== rootSessionId && !entry.detachedChildSessions.has(childSessionId)) {
        const sessionMap = entry.sessionMaps.get(socket)
        if (sessionMap && !sessionMap.has(childSessionId)) {
          sessionMap.set(childSessionId, { entry, nativeId: childSessionId })
        }
      }
      this.#send(socket, { ...message, sessionId: childSessionId || rootSessionId })
    }
  }

  #broadcast(botId, message) {
    for (const client of this.#clients.get(botId) ?? []) this.#send(client.socket, message)
  }

  #send(socket, message) {
    if (socket.readyState === 1) socket.send(JSON.stringify(message))
  }

  #connect(socket, botId) {
    const sessions = new Map()
    const clientState = { socket, botId, autoAttach: false, discover: false, attach: undefined, sessions, closed: false, end: undefined }
    const clients = this.#clients.get(botId) ?? new Set()
    clients.add(clientState)
    this.#clients.set(botId, clients)
    const targets = () => [...this.#views.values()].filter(entry => entry.botId === botId)
    const info = entry => this.#targetInfo(entry)
    const isActive = () => clientState.closed !== true && this.#disposed !== true && socket.readyState === 1
    const publishDetached = entry => {
      if (this.#views.get(entry.tabId) === entry && this.#liveContents(entry)) {
        this.#onChange({ type: 'changed', ...this.#state(entry) })
      }
    }
    const dropEntrySessions = (entry, { releaseDebugger = true } = {}) => {
      const had = entry.sessions.delete(socket)
      if (had) entry.lastAttachedAt = Date.now()
      entry.sessionMaps.delete(socket)
      let removed = had
      for (const [sessionId, route] of [...sessions]) {
        if (route.entry === entry) {
          sessions.delete(sessionId)
          removed = true
        }
      }
      if (removed && releaseDebugger) this.#releaseDebugger(entry, { resetForPreview: true })
      if (had) publishDetached(entry)
    }
    const detachNativeRoute = async route => {
      route.entry.pendingNativeDetaches += 1
      try {
        const debuggerApi = this.#liveContents(route.entry)?.debugger
        if (debuggerApi) {
          await debuggerApi.sendCommand('Target.detachFromTarget', { sessionId: route.nativeId }, route.parentNativeId)
        }
      } catch {} finally {
        route.entry.pendingNativeDetaches = Math.max(0, route.entry.pendingNativeDetaches - 1)
        this.#releaseDebugger(route.entry, { resetForPreview: true })
      }
    }
    const detachNativeSessions = routes => Promise.all(routes.map(route => detachNativeRoute(route))).then(() => {})
    const pending = []
    let draining = false
    let ending
    const end = ({ detachNative = false } = {}) => {
      if (ending) return ending
      clientState.closed = true
      pending.length = 0
      const nativeRoutes = new Map()
      const affected = new Set()
      for (const route of sessions.values()) {
        if (route?.entry) affected.add(route.entry)
        if (detachNative && route?.nativeId && !nativeRoutes.has(route.nativeId)) nativeRoutes.set(route.nativeId, route)
      }
      for (const entry of this.#views.values()) {
        if (entry.botId === botId && entry.sessions.has(socket)) affected.add(entry)
      }
      const affectedEntries = [...affected]
      const deferRelease = detachNative && nativeRoutes.size > 0
      if (deferRelease) {
        ending = detachNativeSessions([...nativeRoutes.values()]).finally(() => {
          for (const entry of affectedEntries) this.#releaseDebugger(entry, { resetForPreview: true })
        })
      } else {
        ending = Promise.resolve()
      }
      for (const entry of affectedEntries) dropEntrySessions(entry, { releaseDebugger: !deferRelease })
      sessions.clear()
      clients.delete(clientState)
      if (clients.size === 0 && this.#clients.get(botId) === clients) this.#clients.delete(botId)
      // Keep open sockets visible to concurrent forget()/dispose() while hold() awaits
      // native child detaches, so they can be closed immediately without waiting.
      if (socket.readyState !== 3) {
        const drainingSet = this.#drainingClients.get(botId) ?? new Set()
        drainingSet.add(clientState)
        this.#drainingClients.set(botId, drainingSet)
        socket.once('close', () => this.#dropDrainingClient(botId, clientState))
      }
      return ending
    }
    clientState.end = end
    const attach = entry => {
      if (!isActive() || entry === undefined || this.#views.get(entry.tabId) !== entry || !this.#liveContents(entry)) return undefined
      const existing = entry.sessions.get(socket)
      if (existing) return existing
      this.#touch(entry)
      this.#ensureDebugger(entry)
      const sessionId = randomUUID()
      sessions.set(sessionId, { entry, nativeId: undefined })
      entry.sessions.set(socket, sessionId)
      entry.lastAttachedAt = Date.now()
      entry.sessionMaps.set(socket, sessions)
      this.#send(socket, { method: 'Target.attachedToTarget', params: { sessionId, targetInfo: info(entry), waitingForDebugger: false } })
      this.#onChange({ type: 'changed', ...this.#state(entry) })
      if (!isActive()) {
        dropEntrySessions(entry)
        return undefined
      }
      return sessionId
    }
    clientState.attach = attach
    const handleMessage = async raw => {
      if (!isActive()) return
      let request
      try { request = JSON.parse(raw.toString()) } catch { return }
      const { id, method, params = {}, sessionId } = request
      const reply = result => {
        if (!isActive()) return
        this.#send(socket, { id, result, ...(sessionId ? { sessionId } : {}) })
      }
      const fail = error => {
        if (!isActive()) return
        this.#send(socket, { id, error: { code: -32000, message: String(error?.message ?? error) }, ...(sessionId ? { sessionId } : {}) })
      }
      try {
        if (method === 'Browser.getVersion') { reply({ protocolVersion: '1.3', product: `Chrome/${process.versions.chrome}`, userAgent: `Electron/${process.versions.electron} Chrome/${process.versions.chrome}`, jsVersion: process.versions.v8 }); return }
        if (method === 'Browser.setDownloadBehavior') {
          const allowsDownloads = params.behavior === 'allow' || params.behavior === 'allowAndName'
          const downloadPath = allowsDownloads ? this.#allowedDownloadPath(botId, params.downloadPath) : undefined
          this.#downloadPaths.set(botId, downloadPath)
          for (const entry of targets()) entry.downloadPath = downloadPath
          reply({}); return
        }
        if (method === 'Browser.cancelDownload') {
          const download = targets().flatMap(entry => [...entry.downloads.entries()]).find(([guid]) => guid === params.guid)?.[1]
          if (download) await download.item.cancel()
          reply({}); return
        }
        if (method === 'Target.getBrowserContexts') { reply({ browserContextIds: [`bot:${botId}`] }); return }
        if (method === 'Target.getTargets') { reply({ targetInfos: targets().map(info) }); return }
        if (method === 'Target.setDiscoverTargets') {
          clientState.discover = params.discover === true
          if (clientState.discover) for (const entry of targets()) this.#send(socket, { method: 'Target.targetCreated', params: { targetInfo: info(entry) } })
          reply({}); return
        }
        if (!sessionId && method === 'Target.setAutoAttach') {
          clientState.autoAttach = params.autoAttach === true
          if (clientState.autoAttach) for (const entry of targets()) if (!entry.sessions.has(socket)) attach(entry)
          reply({}); return
        }
        if (!sessionId && method === 'Target.attachToTarget') {
          const entry = this.#owned(botId, params.targetId)
          const attached = attach(entry)
          if (attached === undefined) return
          this.#send(socket, { id, result: { sessionId: attached } })
          return
        }
        if (method === 'Target.createTarget') {
          const entry = this.create(botId, { url: params.url ?? 'about:blank', createdByBot: true })
          reply({ targetId: entry.tabId }); return
        }
        if (method === 'Target.closeTarget') { await this.close(botId, params.targetId); reply({ success: true }); return }
        if (method === 'Target.activateTarget') {
          const entry = this.#owned(botId, params.targetId)
          this.#touch(entry)
          reply({}); return
        }
        if (method === 'Target.detachFromTarget') {
          const route = sessions.get(params.sessionId)
          if (route) {
            if (route.nativeId) {
              const removed = new Set([route.nativeId])
              this.#rememberDetachedChildSession(route.entry, route.nativeId)
              const targetMaps = new Set([sessions, ...route.entry.sessionMaps.values()])
              let changed = true
              while (changed) {
                changed = false
                for (const sessionMap of targetMaps) {
                  for (const [id, candidate] of sessionMap) {
                    if (candidate.entry === route.entry && (removed.has(id) || (candidate.parentNativeId && removed.has(candidate.parentNativeId)))) {
                      sessionMap.delete(id)
                      removed.add(id)
                      this.#rememberDetachedChildSession(route.entry, id)
                      changed = true
                    }
                  }
                }
              }
              await detachNativeRoute(route)
            } else {
              dropEntrySessions(route.entry)
            }
          }
          reply({}); return
        }
        if (method === 'Target.getTargetInfo') {
          const entry = params.targetId
            ? this.#owned(botId, params.targetId)
            : sessions.get(sessionId)?.entry ?? targets()[0]
          if (!entry || entry.botId !== botId) throw new Error('Unknown target')
          reply({ targetInfo: info(entry) }); return
        }
        if (method === 'Browser.close') { socket.close(); return }
        if (sessionId) {
          const route = sessions.get(sessionId)
          if (!route) throw new Error('Unknown target session')
          const contents = this.#liveContents(route.entry)
          if (!contents) throw new Error('Browser tab is closed')
          this.#touch(route.entry)
          this.#ensureDebugger(route.entry)
          const nativeParams = { ...params }
          if (!route.nativeId && route.entry.mainFrameId !== undefined && nativeParams.frameId === route.entry.tabId) {
            nativeParams.frameId = route.entry.mainFrameId
          }
          const result = await contents.debugger.sendCommand(method, nativeParams, route.nativeId)
          if (!isActive() || sessions.get(sessionId) !== route) return
          if (method === 'Target.attachToTarget'
            && typeof result?.sessionId === 'string'
            && result.sessionId
            && !route.entry.detachedChildSessions.has(result.sessionId)
            && result.sessionId !== route.entry.sessions.get(socket)
            && !sessions.has(result.sessionId)) {
            sessions.set(result.sessionId, {
              entry: route.entry,
              nativeId: result.sessionId,
              ...(route.nativeId ? { parentNativeId: route.nativeId } : {}),
            })
          }
          reply(this.#framePayload(route.entry, method, result, { isChildSession: Boolean(route.nativeId) }))
          return
        }
        if (['Browser.getBrowserCommandLine', 'Browser.getWindowForTarget', 'Target.setDiscoverTargets'].includes(method)) { reply({}); return }
        throw new Error(`Unsupported CDP method: ${method}`)
      } catch (error) { fail(error) }
    }
    const drain = async () => {
      if (draining) return
      draining = true
      try {
        while (isActive() && pending.length > 0) {
          try { await handleMessage(pending.shift()) } catch {}
        }
      } catch {} finally {
        draining = false
      }
    }
    socket.on('message', raw => {
      if (!isActive()) return
      pending.push(raw)
      void drain()
    })
    socket.on('close', () => { void end() })
  }

  #targetInfo(entry) {
    const contents = this.#liveContents(entry)
    return {
      targetId: entry.tabId, type: 'page', title: contents?.getTitle() ?? entry.fallbackTitle ?? '',
      url: contents?.getURL() ?? entry.fallbackUrl ?? 'about:blank', attached: entry.sessions.size > 0, canAccessOpener: true,
      browserContextId: `bot:${entry.botId}`, ...(entry.openerId ? { openerId: entry.openerId } : {}),
    }
  }
}
