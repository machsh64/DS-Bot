// Gives the page that the app's Host serves the app's own bridge, and the app's start page its
// own, smaller one; each window's arguments name the one page that gets it. On Windows and
// macOS it also marks the Host's page for the frameless window the way DSH Desktop's preload
// does on Windows (apps/desktop/src/preload-windows.ts, preload-platform.ts and
// preload-theme.ts; see NOTICE), but without data-platform: that puts DSH's shortcuts on
// native menu input, which this window does not have. So macOS takes DSH's caption-band
// layout too, with the traffic lights where Windows has its caption buttons' band.
const { contextBridge, ipcRenderer } = require('electron')

const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const startPage = argument('ds-bot-start')
const host = argument('ds-bot-origin')
if (startPage !== undefined) {
  if (location.href.split(/[?#]/u)[0] === startPage) {
    contextBridge.exposeInMainWorld('dsBotStart', startBridge())
    // The start page's folder pickers (换个位置…, a data move) are the app's own too.
    ipcRenderer.on('ds-bot:app-picker', (_event, request) => { showPicker(request) })
  }
} else if (host !== undefined && location.origin === host) {
  let ready = false
  // The tray's 「Reload team view」 asks the page first. A page that never mounted has nothing
  // to lose and is reloaded at once; one that holds unsent attachments confirms first.
  let reloadTeam
  ipcRenderer.on('ds-bot:reload-team', (_event, payload) => {
    const id = Number.isSafeInteger(payload?.id) ? payload.id : 0
    if (id <= 0) return
    let replied = false
    const reply = (verdict) => {
      if (replied && verdict !== 'go' && verdict !== 'cancel') return
      replied = true
      ipcRenderer.send('ds-bot:reload-team-reply', { id, verdict })
    }
    if (reloadTeam === undefined) { reply('go'); return }
    let outcome
    try {
      outcome = reloadTeam({ go: () => { reply('go') }, cancel: () => { reply('cancel') } })
    } catch {
      outcome = undefined
    }
    if (outcome === 'confirming') reply('asking')
    else if (outcome === 'cancelled' || outcome === 'blocked') reply('cancel')
    else if (outcome !== 'reloaded') reply('go')
  })
  contextBridge.exposeInMainWorld('dsBotApp', {
    // The team view has mounted: the start window hands over to this one. With it, where the
    // Main Bot's avatar is drawn, for the start window's whale to land on (start-window §8).
    ready: (place) => {
      if (ready) return
      ready = true
      ipcRenderer.send('ds-bot:ready', placeOf(place))
    },
    // The start window hands its whale over at the top of its jump (start-window.mjs): `run`
    // draws it where it is on this page, and once that is painted the main process cross-fades
    // the two windows.
    onHandoff: (run) => {
      if (typeof run !== 'function') return
      ipcRenderer.removeAllListeners('ds-bot:handoff')
      ipcRenderer.on('ds-bot:handoff', (_event, value) => {
        const from = handoffOf(value)
        if (from === undefined) return
        try { run(from) } finally { requestAnimationFrame(() => { requestAnimationFrame(() => { ipcRenderer.send('ds-bot:handoff-ready') }) }) }
      })
    },
    // DS Bot's settings show and move the app's data location through this.
    dataLocation: () => ipcRenderer.invoke('ds-bot:data-location'),
    moveData: (workspace) => ipcRenderer.invoke('ds-bot:move-data', typeof workspace === 'string' ? workspace : undefined),
    teamWorkspaceChanged: (path) => { ipcRenderer.send('ds-bot:team-workspace', String(path)) },
    // The Bot browsers, in the shape of DSH Desktop's browser bridge so that ds-bot drives both
    // alike; `forget` clears a key's storage, which here outlives the app.
    browser: browserBridge(),
    // The app's own updater, for the About row's state and buttons.
    updates: updatesBridge(),
    // The app's own network proxy setting (system / custom / direct), applied live.
    proxy: proxyBridge(),
    // Native OS microphone permission status, request prompt, and privacy settings link.
    microphone: {
      status: () => ipcRenderer.invoke('ds-bot:microphone-status'),
      request: () => ipcRenderer.invoke('ds-bot:microphone-request'),
      openSettings: () => ipcRenderer.invoke('ds-bot:microphone-open-settings'),
    },
    // Computer use: the OS idle time behind the foreground gate, and the floating
    // indicator's entries; the window answers its buttons.
    idleSeconds: () => ipcRenderer.invoke('ds-bot:idle-seconds'),
    // Notifications: the window asks, the shell decides whether the operator is looking,
    // and a click comes back as the Session to open (#1504).
    notify: (notice) => {
      if (notice === null || typeof notice !== 'object') return Promise.resolve(false)
      const clean = { title: String(notice.title ?? '').slice(0, 120), body: String(notice.body ?? '').slice(0, 200) }
      if (typeof notice.sessionId === 'string') clean.sessionId = notice.sessionId
      return ipcRenderer.invoke('ds-bot:notify', clean)
    },
    notifyStatus: () => ipcRenderer.invoke('ds-bot:notify-status'),
    setBadge: (count) => { ipcRenderer.send('ds-bot:badge', Number(count) || 0) },
    setTrayBots: (payload) => { const clean = trayBotsOf(payload); if (clean !== undefined) ipcRenderer.send('ds-bot:tray-bots', clean) },
    onOpenSession: (run) => {
      if (typeof run !== 'function') return () => {}
      ipcRenderer.removeAllListeners('ds-bot:open-session')
      const handler = (_event, sessionId) => { if (typeof sessionId === 'string') run(sessionId) }
      ipcRenderer.on('ds-bot:open-session', handler)
      return () => { ipcRenderer.removeListener('ds-bot:open-session', handler) }
    },
    onOpenSettings: (run) => {
      if (typeof run !== 'function') return () => {}
      ipcRenderer.removeAllListeners('ds-bot:open-settings')
      const handler = () => { run() }
      ipcRenderer.on('ds-bot:open-settings', handler)
      return () => { ipcRenderer.removeListener('ds-bot:open-settings', handler) }
    },
    computer: (entries) => { ipcRenderer.send('ds-bot:computer', computerEntriesOf(entries)) },
    computerCursor: (event) => { const clean = cursorEventOf(event); if (clean !== undefined) ipcRenderer.send('ds-bot:computer-cursor', clean) },
    onComputerAction: (run) => {
      if (typeof run !== 'function') return () => {}
      ipcRenderer.removeAllListeners('ds-bot:computer-action')
      const handler = (_event, action) => {
        if (action === null || typeof action !== 'object' || typeof action.kind !== 'string') return
        run({ kind: action.kind, botId: typeof action.botId === 'string' ? action.botId : null })
      }
      ipcRenderer.on('ds-bot:computer-action', handler)
      return () => { ipcRenderer.removeListener('ds-bot:computer-action', handler) }
    },
    // Syncs active desktop shortcut bindings to the main process so focused Bot browser views
    // forward matching global shortcuts back to the window without hijacking ordinary web keys.
    syncShortcuts: (bindings) => {
      if (!Array.isArray(bindings)) return
      const clean = bindings.slice(0, 64).map((entry) => {
        if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || typeof entry.code !== 'string') return null
        return {
          id: entry.id.slice(0, 64),
          code: entry.code.slice(0, 32),
          mod: entry.mod === true,
          ctrl: entry.ctrl === true,
          alt: entry.alt === true,
          shift: entry.shift === true,
        }
      }).filter(Boolean)
      ipcRenderer.send('ds-bot:sync-shortcuts', clean)
    },
    onShortcut: (run) => {
      if (typeof run !== 'function') return () => {}
      ipcRenderer.removeAllListeners('ds-bot:shortcut')
      const handler = (_event, id) => { if (typeof id === 'string' && id) run(id) }
      ipcRenderer.on('ds-bot:shortcut', handler)
      return () => { ipcRenderer.removeListener('ds-bot:shortcut', handler) }
    },
    onNavigateHistory: (run) => {
      if (typeof run !== 'function') return () => {}
      const handler = (_event, direction) => {
        if (direction === 'back' || direction === 'forward') run(direction)
      }
      ipcRenderer.on('ds-bot:navigate-history', handler)
      return () => { ipcRenderer.removeListener('ds-bot:navigate-history', handler) }
    },
    onCloseActive: (run) => {
      if (typeof run !== 'function') return () => {}
      ipcRenderer.removeAllListeners('ds-bot:close-active')
      const handler = (_event, payload) => {
        const id = Number.isSafeInteger(payload?.id) ? payload.id : 0
        const fromBrowserView = payload?.fromBrowserView === true
        let handled = false
        try { handled = run({ fromBrowserView }) === true } catch { handled = false }
        if (id > 0) ipcRenderer.send('ds-bot:close-active-reply', { id, handled })
      }
      ipcRenderer.on('ds-bot:close-active', handler)
      return () => { ipcRenderer.removeListener('ds-bot:close-active', handler) }
    },
    onReloadActive: (run) => {
      if (typeof run !== 'function') return () => {}
      ipcRenderer.removeAllListeners('ds-bot:reload-active')
      const handler = (_event, payload) => {
        const id = Number.isSafeInteger(payload?.id) ? payload.id : 0
        const fromBrowserView = payload?.fromBrowserView === true
        let handled = false
        try { handled = run({ fromBrowserView }) === true } catch { handled = false }
        if (id > 0) ipcRenderer.send('ds-bot:reload-active-reply', { id, handled })
      }
      ipcRenderer.on('ds-bot:reload-active', handler)
      return () => { ipcRenderer.removeListener('ds-bot:reload-active', handler) }
    },
    // The tray's reload: `run` gets `go` to call once the page may reload (requestWindowReload).
    onReloadTeam: (run) => {
      if (typeof run !== 'function') return () => {}
      reloadTeam = run
      return () => { if (reloadTeam === run) reloadTeam = undefined }
    },
    // Right-panel local integrations: open in external app, native file drag-out, image copy/save.
    openInApp: {
      list: (target) => ipcRenderer.invoke('ds-bot:open-in-app-list', workspaceTargetOf(target)),
      open: (appId, target, dirPath) => ipcRenderer.invoke(
        'ds-bot:open-in-app-open',
        String(appId ?? ''),
        workspaceTargetOf(target, dirPath),
      ),
    },
    startDrag: (target) => {
      const req = workspaceTargetOf(target)
      if (req.path || req.sessionId) ipcRenderer.send('ds-bot:start-drag', req)
    },
    copyText: (text) => ipcRenderer.invoke('ds-bot:copy-text', String(text ?? '')),
    copyImage: (base64, mime) => ipcRenderer.invoke('ds-bot:copy-image', String(base64 ?? ''), typeof mime === 'string' ? mime : ''),
    saveImage: (base64, name) => ipcRenderer.invoke('ds-bot:save-image', String(base64 ?? ''), typeof name === 'string' ? name : 'image.png'),
    systemLanguage: () => ipcRenderer.invoke('ds-bot:system-language'),
    onSystemLanguage: (run) => {
      if (typeof run !== 'function') return () => {}
      const handler = (_event, tag) => { if (typeof tag === 'string' && tag) run(tag) }
      ipcRenderer.on('ds-bot:system-language', handler)
      return () => { ipcRenderer.removeListener('ds-bot:system-language', handler) }
    },
  })
  // Only plain numbers cross; the main process checks that they make a box inside the page.
  const placeOf = (value) => {
    if (value === null || typeof value !== 'object') return undefined
    const place = {}
    for (const key of ['x', 'y', 'width', 'height', 'viewportWidth', 'viewportHeight']) {
      const number = Number(value[key])
      if (!Number.isFinite(number)) return undefined
      place[key] = number
    }
    return place
  }
  // Cursor events carry the Bot's last point: finite numbers, an enum, booleans,
  // bounded strings, a hex color and an optional bounded avatar data URL.
  const workspaceTargetOf = (target, dirPath) => {
    if (target !== null && typeof target === 'object') {
      return {
        sessionId: typeof target.sessionId === 'string' ? target.sessionId : '',
        botId: typeof target.botId === 'string' ? target.botId : '',
        path: typeof target.path === 'string' ? target.path : '',
        dirPath: typeof target.dirPath === 'string' ? target.dirPath : (typeof dirPath === 'string' ? dirPath : ''),
        expectedRoot: typeof target.expectedRoot === 'string' ? target.expectedRoot : '',
      }
    }
    return {
      sessionId: '',
      botId: '',
      path: typeof target === 'string' ? target : '',
      dirPath: typeof dirPath === 'string' ? dirPath : '',
      expectedRoot: '',
    }
  }
  const cursorEventOf = (value) => {
    if (value === null || typeof value !== 'object') return undefined
    const clean = {}
    for (const key of ['x', 'y']) {
      const number = Number(value[key])
      if (!Number.isFinite(number)) return undefined
      clean[key] = number
    }
    clean.mode = value.mode === 'point' ? 'point' : 'window'
    clean.ripple = value.ripple === true
    clean.botId = String(value.botId ?? '').slice(0, 80)
    if (clean.botId === '') return undefined
    if (typeof value.windowId === 'number' && Number.isFinite(value.windowId)) clean.windowId = value.windowId
    if (Number.isInteger(value.pid)) clean.pid = value.pid
    if (Number.isFinite(value.seq)) clean.seq = value.seq
    if (Number.isFinite(value.t)) clean.t = value.t
    if (typeof value.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(value.color)) clean.color = value.color
    if (typeof value.avatar === 'string' && /^data:image\/(png|jpeg|webp|svg\+xml);base64,[a-zA-Z0-9+/=]+$/.test(value.avatar) && value.avatar.length <= 12000) clean.avatar = value.avatar
    return clean
  }
  const computerEntriesOf = (value) => {
    const rows = Array.isArray(value?.rows) ? value.rows : []
    const labels = value?.labels ?? {}
    return {
      rows: rows.map((entry) => {
        if (entry === null || typeof entry !== 'object' || typeof entry.label !== 'string') return undefined
        const clean = {
          label: String(entry.label).slice(0, 80),
          botId: typeof entry.botId === 'string' ? entry.botId : null,
          waiting: entry.waiting === true,
        }
        if (typeof entry.name === 'string' && entry.name.trim() !== '') clean.name = entry.name.slice(0, 60)
        if (typeof entry.app === 'string' && entry.app.trim() !== '') clean.app = entry.app.slice(0, 60)
        if (typeof entry.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(entry.color)) clean.color = entry.color
        if (typeof entry.avatar === 'string' && /^data:image\/(png|jpeg|webp|svg\+xml);base64,[a-zA-Z0-9+/=]+$/.test(entry.avatar) && entry.avatar.length <= 12000) clean.avatar = entry.avatar
        return clean
      }).filter(entry => entry !== undefined),
      labels: {
        stop: typeof labels.stop === 'string' ? String(labels.stop).slice(0, 30) : undefined,
        stopAll: typeof labels.stopAll === 'string' ? String(labels.stopAll).slice(0, 30) : undefined,
        letGo: typeof labels.letGo === 'string' ? String(labels.letGo).slice(0, 30) : undefined,
      },
    }
  }
  const TRAY_STATES = new Set(['waiting', 'working', 'unread', 'idle'])
  const trayBotsOf = (value) => {
    if (value === null || typeof value !== 'object') return undefined
    const list = Array.isArray(value) ? value : Array.isArray(value.bots) ? value.bots : []
    const bots = []
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object') continue
      const id = typeof entry.id === 'string' ? entry.id.trim().slice(0, 120) : ''
      const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, 80) : ''
      if (!id || !name) continue
      const clean = {
        id,
        name,
        role: typeof entry.role === 'string' ? entry.role.trim().slice(0, 60) : '',
        state: TRAY_STATES.has(entry.state) ? entry.state : 'idle',
      }
      if (typeof entry.icon === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(entry.icon) && entry.icon.length <= 16384) {
        clean.icon = entry.icon
      }
      bots.push(clean)
      if (bots.length >= 8) break
    }
    const labels = {}
    const rawLabels = !Array.isArray(value) && value.labels !== null && typeof value.labels === 'object' ? value.labels : null
    if (rawLabels !== null) {
      for (const key of ['recentBots', 'working', 'waiting', 'unread', 'open', 'reloadTeam', 'settings', 'quit', 'stopAll']) {
        if (typeof rawLabels[key] === 'string' && rawLabels[key].trim() !== '') {
          labels[key] = rawLabels[key].trim().slice(0, 40)
        }
      }
    }
    return { bots, labels }
  }
  const handoffOf = (value) => {
    if (value === null || typeof value !== 'object') return undefined
    const from = {}
    for (const key of ['x', 'y', 'size', 'hold']) {
      const number = Number(value[key])
      if (!Number.isFinite(number)) return undefined
      from[key] = number
    }
    return from
  }
  // A preload runs before the document root exists.
  const loaded = (run) => {
    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', run, { once: true })
    else run()
  }
  loaded(reportLook)
  // The frameless titlebar marker is shared with macOS. Only the Windows team view needs this guard.
  if (process.platform === 'win32') loaded(() => { document.documentElement.dataset.dsbWindows = '' })
  // The app's own questions (the tray notice, an update, a data move), on a card over the page.
  ipcRenderer.on('ds-bot:app-card', (_event, card) => { loaded(() => { showCard(card) }) })
  ipcRenderer.on('ds-bot:app-picker', (_event, request) => { loaded(() => { showPicker(request) }) })
  const caption = process.argv.find(value => value.startsWith('--ds-bot-caption='))
  if (caption !== undefined) {
    ipcRenderer.on('ds-bot:fullscreen', (_event, fullscreen) => {
      const root = document.documentElement
      if (root === null) return
      if (fullscreen) root.dataset.fullscreen = 'true'
      else delete root.dataset.fullscreen
    })
    loaded(() => { frameless(caption.slice('--ds-bot-caption='.length), argument('ds-bot-material')) })
  }
}

// The card that the team window shows in place of a message box (main.mjs askInWindow): a line,
// an optional detail and the buttons, styled by page-card.css, which the main process inserts.
// The answer is the index of the button; -1 when a newer card takes its place. Enter is the
// focused button; Escape is `cancel`, when the card has one; Tab stays on the card's buttons.
let openCard
function showCard(card) {
  if (card === null || typeof card !== 'object' || !Number.isInteger(card.id) || !Array.isArray(card.buttons)) return
  openCard?.close(-1)
  const make = (tag, className, text) => Object.assign(document.createElement(tag), { className, ...(text === undefined ? {} : { textContent: String(text) }) })
  const layer = make('div', 'dsb-card-layer')
  const box = make('section', 'dsb-card')
  box.setAttribute('role', 'alertdialog')
  box.setAttribute('aria-modal', 'true')
  const title = make('h2', 'dsb-card-title', card.message ?? '')
  title.id = `dsb-card-title-${String(card.id)}`
  box.setAttribute('aria-labelledby', title.id)
  box.append(title)
  if (typeof card.detail === 'string' && card.detail !== '') {
    const detail = make('p', 'dsb-card-detail', card.detail)
    detail.id = `dsb-card-detail-${String(card.id)}`
    box.setAttribute('aria-describedby', detail.id)
    box.append(detail)
  }
  const actions = make('div', 'dsb-card-actions')
  const buttons = card.buttons.map((entry, index) => {
    const button = make('button', 'dsb-card-btn', entry?.label ?? '')
    button.type = 'button'
    button.dataset.look = entry?.primary ? 'primary' : 'soft'
    button.addEventListener('click', () => { close(index) })
    return button
  })
  actions.append(...buttons)
  box.append(actions)
  layer.append(box)
  const before = document.activeElement
  let done = false
  const keys = (event) => {
    if (event.key === 'Escape' && Number.isInteger(card.cancel) && card.cancel >= 0) {
      event.preventDefault()
      close(card.cancel)
    } else if (event.key === 'Tab' && buttons.length > 0) {
      const at = buttons.indexOf(document.activeElement)
      event.preventDefault()
      buttons[(at + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus()
    }
    // The page's own shortcuts wait while the card is up.
    event.stopPropagation()
  }
  // Focus that leaves for the page comes back to the card.
  const keep = (event) => { if (!layer.contains(event.target)) (buttons.find(button => button.dataset.look === 'primary') ?? buttons[0])?.focus() }
  function close(index) {
    if (done) return
    done = true
    if (openCard?.close === close) openCard = undefined
    document.removeEventListener('keydown', keys, true)
    document.removeEventListener('focusin', keep, true)
    ipcRenderer.send('ds-bot:app-card-answer', card.id, index)
    delete layer.dataset.open
    layer.dataset.leaving = ''
    layer.inert = true
    const off = document.body?.dataset.btEffects === 'off' || document.documentElement?.dataset.effects === 'off'
    setTimeout(() => { layer.remove() }, off ? 0 : 220)
    if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true })
  }
  document.addEventListener('keydown', keys, true)
  document.addEventListener('focusin', keep, true)
  ;(document.body ?? document.documentElement).append(layer)
  // The layer is laid out once before it opens, so that the opening transitions run.
  void layer.offsetWidth
  layer.dataset.open = ''
  ;(buttons.find(button => button.dataset.look === 'primary') ?? buttons[0])?.focus({ preventScroll: true })
  openCard = { close }
  ipcRenderer.send('ds-bot:app-card-shown', card.id)
}

// The app's own folder and file picker, in place of the system's (main.mjs askPicker,
// picker-host.mjs): the same card layer with a side column of places and drives, a breadcrumb, a
// path field, the folder's entries (folders first) and, to save, a file name. The page only
// draws: the main process lists, makes folders and checks the answer. What goes wrong (a folder
// without permission, a drive that is gone, a name that cannot be used) is said in place.
let openPicker
function showPicker(request) {
  if (request === null || typeof request !== 'object' || !Number.isInteger(request.id)) return
  openPicker?.close()
  const { id, mode } = request
  const label = key => String(request.labels?.[key] ?? key)
  const say = (key, vars) => label(key).replace(/\{(\w+)\}/gu, (all, name) => (name in vars ? String(vars[name]) : all))
  const call = (channel, ...args) => ipcRenderer.invoke(`ds-bot:app-picker-${channel}`, id, ...args)
  const make = (tag, className, text) => Object.assign(document.createElement(tag), { className, ...(text === undefined ? {} : { textContent: String(text) }) })
  const button = (className, text, look) => {
    const element = make('button', className, text)
    element.type = 'button'
    if (look !== undefined) element.dataset.look = look
    return element
  }
  const field = (className) => {
    const input = make('input', className)
    input.type = 'text'
    input.spellcheck = false
    input.autocomplete = 'off'
    return input
  }
  // A folder, a file or a drive, drawn in the page's ink.
  const glyph = (kind) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('aria-hidden', 'true')
    svg.classList.add('dsb-picker-glyph')
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', {
      dir: 'M1.5 4.5v8a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-6.5a1 1 0 0 0-1-1H8L6.5 3.5h-4a1 1 0 0 0-1 1Z',
      file: 'M3.5 1.5h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Zm6 0v3h3',
      drive: 'M2.5 4.5h11a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1ZM11.5 8h.01',
    }[kind])
    svg.append(path)
    return svg
  }

  const layer = make('div', 'dsb-card-layer')
  layer.dataset.kind = 'picker'
  const box = make('section', 'dsb-card dsb-picker')
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-modal', 'true')
  const title = make('h2', 'dsb-card-title', request.title ?? '')
  title.id = `dsb-picker-title-${String(id)}`
  box.setAttribute('aria-labelledby', title.id)

  const bar = make('div', 'dsb-picker-bar')
  const up = button('dsb-picker-up')
  up.setAttribute('aria-label', label('up'))
  up.title = label('up')
  const trail = make('nav', 'dsb-picker-crumbs')
  trail.setAttribute('aria-label', label('path'))
  bar.append(up, trail)

  const pathRow = make('form', 'dsb-picker-row-form')
  const pathField = field('dsb-picker-input')
  pathField.setAttribute('aria-label', label('path'))
  const go = button('dsb-card-btn dsb-picker-small', label('go'), 'soft')
  go.type = 'submit'
  pathRow.append(pathField, go)

  const main = make('div', 'dsb-picker-main')
  const side = make('nav', 'dsb-picker-side')
  side.setAttribute('aria-label', label('places'))
  const pane = make('div', 'dsb-picker-pane')
  const note = make('p', 'dsb-picker-note')
  note.hidden = true
  const rows = make('div', 'dsb-picker-list')
  rows.setAttribute('role', 'listbox')
  rows.setAttribute('aria-labelledby', title.id)
  rows.tabIndex = 0
  pane.append(note, rows)
  main.append(side, pane)

  const fresh = make('form', 'dsb-picker-row-form')
  fresh.hidden = true
  const freshName = field('dsb-picker-input')
  freshName.setAttribute('aria-label', label('newFolder'))
  const freshMake = button('dsb-card-btn dsb-picker-small', label('create'), 'soft')
  freshMake.type = 'submit'
  fresh.append(freshName, freshMake)

  const nameRow = make('label', 'dsb-picker-name')
  const nameField = field('dsb-picker-input')
  nameField.value = String(request.name ?? '')
  nameRow.append(make('span', 'dsb-picker-name-label', label('name')), nameField)

  const ask = make('div', 'dsb-picker-ask')
  ask.setAttribute('role', 'alert')
  ask.hidden = true

  const actions = make('div', 'dsb-card-actions dsb-picker-actions')
  const newFolder = button('dsb-card-btn dsb-picker-newbtn', label('newFolder'), 'soft')
  const cancel = button('dsb-card-btn', label('cancel'), 'soft')
  const primary = button('dsb-card-btn', label(mode === 'save' ? 'save' : mode === 'file' ? 'open' : 'chooseFolder'), 'primary')
  actions.append(newFolder, cancel, primary)

  box.append(title, bar, pathRow, main, fresh)
  if (mode === 'save') box.append(nameRow)
  box.append(ask, actions)
  layer.append(box)

  let here
  let entries = []
  let picked = -1
  let asked = 0
  let done = false

  const tell = (text, tone) => {
    note.textContent = text ?? ''
    note.hidden = !text
    if (tone === undefined) delete note.dataset.tone
    else note.dataset.tone = tone
    note.setAttribute('role', tone === 'error' ? 'alert' : 'status')
  }
  const hideAsk = () => {
    ask.hidden = true
    ask.replaceChildren()
  }
  const choice = () => entries[picked]
  const refresh = () => {
    const entry = choice()
    primary.disabled = here === undefined || (mode === 'file' && (entry === undefined || entry.dir))
    for (const [index, row] of [...rows.children].entries()) row.setAttribute('aria-selected', String(index === picked))
    if (entry === undefined) { rows.removeAttribute('aria-activedescendant'); return }
    rows.setAttribute('aria-activedescendant', rows.children[picked].id)
    rows.children[picked].scrollIntoView({ block: 'nearest' })
  }
  const select = (index) => {
    picked = Math.max(-1, Math.min(index, entries.length - 1))
    const entry = choice()
    if (mode === 'save' && entry !== undefined && !entry.dir) nameField.value = entry.name
    hideAsk()
    refresh()
  }
  const draw = (listing) => {
    here = listing.path
    pathField.value = listing.path
    up.disabled = listing.parent === undefined
    trail.replaceChildren(...listing.crumbs.map((step, index) => {
      const crumb = button('dsb-picker-crumb', step.name)
      crumb.title = step.path
      if (index === listing.crumbs.length - 1) crumb.setAttribute('aria-current', 'location')
      crumb.addEventListener('click', () => { void open(step.path) })
      return crumb
    }))
    trail.scrollLeft = trail.scrollWidth
    entries = listing.entries
    picked = -1
    rows.replaceChildren(...entries.map((entry, index) => {
      const row = make('div', 'dsb-picker-row')
      row.id = `dsb-picker-row-${String(id)}-${String(index)}`
      row.setAttribute('role', 'option')
      row.dataset.dir = String(entry.dir)
      row.title = entry.name
      row.append(glyph(entry.dir ? 'dir' : 'file'), make('span', 'dsb-picker-row-name', entry.name))
      row.addEventListener('click', () => { select(index) })
      row.addEventListener('dblclick', () => { void enter(index) })
      return row
    }))
    if (listing.more !== undefined) tell(say('more', { count: entries.length }))
    else if (entries.length === 0) tell(label(mode === 'folder' ? 'noFolders' : 'empty'))
    else tell()
    for (const root of side.querySelectorAll('.dsb-picker-root')) {
      if (root.dataset.path === here) root.setAttribute('aria-current', 'location')
      else root.removeAttribute('aria-current')
    }
    refresh()
  }
  // A listing that comes back after a newer one was asked for is dropped. A failed one keeps
  // the folder that was shown and says why next to it.
  const open = async (path) => {
    const turn = (asked += 1)
    rows.setAttribute('aria-busy', 'true')
    const listing = await call('list', String(path), here).catch(() => undefined)
    if (done || turn !== asked) return false
    rows.removeAttribute('aria-busy')
    if (listing === undefined || listing === null) return false
    if (listing.error !== undefined) {
      tell(label(`error.${listing.error}`), 'error')
      return false
    }
    hideAsk()
    draw(listing)
    return true
  }
  const enter = async (index) => {
    const entry = entries[index]
    if (entry === undefined) return
    if (entry.dir) await open(entry.path)
    else if (mode === 'file') await choose(entry.path)
    else select(index)
  }
  const choose = async (path, replace = false) => {
    if (done || path === undefined) return
    const name = nameField.value.trim()
    const answer = await call('choose', path, mode === 'save' ? { name, replace } : undefined).catch(() => undefined)
    if (done || answer === undefined || answer === null) return
    if (answer.error !== undefined) { tell(label(`error.${answer.error}`), 'error'); return }
    if (answer.exists) {
      const yes = button('dsb-card-btn dsb-picker-small', label('replace'), 'primary')
      yes.addEventListener('click', () => { void choose(path, true) })
      ask.replaceChildren(make('span', 'dsb-picker-ask-text', say('error.replace', { name })), yes)
      ask.hidden = false
      yes.focus()
      return
    }
    close(false)
  }
  const commit = () => {
    if (mode === 'save') { void choose(here); return }
    const entry = choice()
    if (mode === 'file') { if (entry !== undefined && !entry.dir) void choose(entry.path); return }
    void choose(entry?.dir ? entry.path : here)
  }

  up.addEventListener('click', () => { const steps = trail.children; if (steps.length > 1) steps[steps.length - 2].click() })
  pathRow.addEventListener('submit', (event) => { event.preventDefault(); void open(pathField.value) })
  newFolder.addEventListener('click', () => {
    fresh.hidden = false
    freshName.value = label('newName')
    freshName.focus()
    freshName.select()
  })
  fresh.addEventListener('submit', (event) => {
    event.preventDefault()
    void call('folder', here, freshName.value.trim()).catch(() => undefined).then(async (made) => {
      if (done || made === undefined || made === null) return
      if (made.error !== undefined) { tell(label(`error.${made.error}`), 'error'); freshName.focus(); return }
      fresh.hidden = true
      if (await open(here)) {
        select(entries.findIndex(entry => entry.path === made.path))
        rows.focus()
      }
    })
  })
  nameField.addEventListener('input', hideAsk)
  nameField.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); commit() } })
  cancel.addEventListener('click', () => { close(true) })
  primary.addEventListener('click', commit)
  rows.addEventListener('keydown', (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[event.key]
    if (step !== undefined && !event.altKey) { event.preventDefault(); select(picked < 0 ? 0 : picked + step) }
    else if (event.key === 'Home') { event.preventDefault(); select(0) }
    else if (event.key === 'End') { event.preventDefault(); select(entries.length - 1) }
    else if (event.key === 'Enter') { event.preventDefault(); if (choice()?.dir) void enter(picked); else commit() }
    else if (event.key === 'Backspace' || (event.key === 'ArrowUp' && event.altKey)) { event.preventDefault(); up.click() }
  })

  const focusables = () => [...box.querySelectorAll('button, input, [tabindex="0"]')].filter(element => !element.disabled && element.offsetParent !== null)
  const keys = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      if (!ask.hidden) hideAsk()
      else if (!fresh.hidden) { fresh.hidden = true; rows.focus() } else close(true)
    } else if (event.key === 'Tab') {
      const list = focusables()
      const at = list.indexOf(document.activeElement)
      event.preventDefault()
      list[(at + (event.shiftKey ? -1 : 1) + list.length) % list.length]?.focus()
    }
    // The page's own shortcuts wait while the picker is up.
    event.stopPropagation()
  }
  const keep = (event) => { if (!layer.contains(event.target)) rows.focus() }
  const before = document.activeElement
  function close(cancelled) {
    if (done) return
    done = true
    if (openPicker?.close === quit) openPicker = undefined
    document.removeEventListener('keydown', keys, true)
    document.removeEventListener('focusin', keep, true)
    if (cancelled) ipcRenderer.send('ds-bot:app-picker-cancel', id)
    delete layer.dataset.open
    layer.dataset.leaving = ''
    layer.inert = true
    const off = document.body?.dataset.btEffects === 'off' || document.documentElement?.dataset.effects === 'off'
    setTimeout(() => { layer.remove() }, off ? 0 : 220)
    if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true })
  }
  const quit = () => { close(true) }
  document.addEventListener('keydown', keys, true)
  document.addEventListener('focusin', keep, true)
  ;(document.body ?? document.documentElement).append(layer)
  // The layer is laid out once before it opens, so that the opening transitions run.
  void layer.offsetWidth
  layer.dataset.open = ''
  openPicker = { close: quit }
  ipcRenderer.send('ds-bot:app-picker-shown', id)
  refresh()
  if (mode === 'save') {
    nameField.focus({ preventScroll: true })
    const dot = nameField.value.lastIndexOf('.')
    nameField.setSelectionRange(0, dot > 0 ? dot : nameField.value.length)
  } else rows.focus({ preventScroll: true })

  void open(request.start ?? '').then((ok) => { if (!ok && !done && here === undefined && note.hidden) tell(label('error.unreadable'), 'error') })
  void call('roots').then((found) => {
    if (done || found === undefined || found === null) return
    const group = (heading, items, kind) => {
      if (items.length === 0) return []
      return [make('h3', 'dsb-picker-head', heading), ...items.map((item) => {
        // The name has a box of its own: as bare text beside the glyph it would be an anonymous
        // flex item, which no ellipsis reaches.
        const root = button('dsb-picker-root')
        root.append(make('span', 'dsb-picker-root-name', item.label))
        root.dataset.path = item.path
        root.title = item.path
        root.prepend(glyph(kind))
        if (item.path === here) root.setAttribute('aria-current', 'location')
        root.addEventListener('click', () => { void open(item.path) })
        return root
      })]
    }
    side.replaceChildren(
      ...group(label('places'), found.places.map(place => ({ path: place.path, label: label(place.key) })), 'dir'),
      ...group(label('drives'), found.drives, 'drive'),
    )
  }, () => {})
}

// The app's theme (DSH's) and the Bot animation tier (ds-bot's), which the start window takes
// at the next start.
function reportLook() {
  const root = document.documentElement
  const sent = {}
  const send = (channel, value) => {
    if (value === null || value === sent[channel]) return
    sent[channel] = value
    ipcRenderer.send(channel, value)
  }
  const report = () => {
    send('ds-bot:native-theme', root.getAttribute('data-ds-theme-source'))
    send('ds-bot:motion', document.body?.getAttribute('data-bt-motion') ?? null)
    send('ds-bot:effects', document.body?.getAttribute('data-bt-effects') ?? null)
  }
  const observer = new MutationObserver(report)
  observer.observe(root, { attributeFilter: ['data-ds-theme-source'] })
  if (document.body !== null) observer.observe(document.body, { attributeFilter: ['data-bt-motion', 'data-bt-effects'] })
  report()
}

// The main process sends the whole state on every change; a page that subscribes late, or again,
// gets the last one first.
function startBridge() {
  const listeners = new Set()
  let last
  const tell = (listener, state) => {
    try { listener(state) } catch (error) { console.error('DS Bot: a start state listener failed', error) }
  }
  ipcRenderer.on('ds-bot:start-state', (_event, state) => {
    last = state
    for (const listener of [...listeners]) tell(listener, state)
  })
  return {
    onState(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      if (last !== undefined) tell(listener, last)
      return () => { listeners.delete(listener) }
    },
    act: (name, payload) => ipcRenderer.invoke('ds-bot:start-act', String(name), payload),
  }
}

function browserBridge() {
  const listeners = new Map()
  const viewListeners = new Set()
  ipcRenderer.on('ds-bot:browser-view-changed', (_event, change) => {
    for (const listener of [...viewListeners]) {
      try { listener(change) } catch (error) { console.error('DS Bot: a browser view listener failed', error) }
    }
  })
  ipcRenderer.on('ds-bot:browser-open-requested', (_event, request) => {
    if (typeof request?.lease !== 'string' || typeof request.url !== 'string') return
    for (const listener of [...(listeners.get(request.lease) ?? [])]) {
      try { listener(request.url) } catch (error) { console.error('DS Bot: a browser link handler failed', error) }
    }
  })
  return {
    acquire: key => ipcRenderer.invoke('ds-bot:browser-acquire', String(key)),
    release: lease => ipcRenderer.invoke('ds-bot:browser-release', String(lease)),
    forget: key => ipcRenderer.invoke('ds-bot:browser-forget', String(key)),
    views: {
      create: (botId, tabId, url) => ipcRenderer.invoke('ds-bot:browser-view-create', String(botId), String(tabId), typeof url === 'string' ? url : undefined),
      sync: botId => ipcRenderer.invoke('ds-bot:browser-view-sync', String(botId)),
      place: (tabId, rect, visible) => ipcRenderer.invoke('ds-bot:browser-view-place', String(tabId), rect, visible === true),
      navigate: (botId, tabId, url) => ipcRenderer.invoke('ds-bot:browser-view-navigate', String(botId), String(tabId), String(url)),
      command: (botId, tabId, command) => ipcRenderer.invoke('ds-bot:browser-view-command', String(botId), String(tabId), String(command)),
      focus: (botId, tabId) => ipcRenderer.invoke('ds-bot:browser-view-focus', String(botId), String(tabId)),
      read: (botId, tabId, script) => ipcRenderer.invoke('ds-bot:browser-view-read', String(botId), String(tabId), String(script)),
      preview: (botId, tabId, options) => ipcRenderer.invoke('ds-bot:browser-view-preview', String(botId), String(tabId), options && typeof options === 'object' ? {
        ...(typeof options.zoom === 'number' ? { zoom: options.zoom } : {}),
        ...(typeof options.appearance === 'string' ? { appearance: options.appearance } : {}),
        ...(options.clearErrors === true ? { clearErrors: true } : {}),
        ...(typeof options.picking === 'boolean' ? { picking: options.picking } : {}),
      } : {}),
      close: (botId, tabId) => ipcRenderer.invoke('ds-bot:browser-view-close', String(botId), String(tabId)),
      hold: (botId, held) => ipcRenderer.invoke('ds-bot:browser-view-hold', String(botId), held === true),
      subscribe(listener) { viewListeners.add(listener); return () => viewListeners.delete(listener) },
    },
    // Cookie imports, only in the app: sources and a two-step pick/harvest/paste → preview → apply.
    importSources: () => ipcRenderer.invoke('ds-bot:browser-import-sources'),
    importProbe: (source) => ipcRenderer.invoke('ds-bot:browser-import-probe', String(source)),
    importPick: () => ipcRenderer.invoke('ds-bot:browser-import-pick'),
    importPaste: (text, defaultUrl) => ipcRenderer.invoke('ds-bot:browser-import-paste', String(text), typeof defaultUrl === 'string' ? defaultUrl : undefined),
    importLaunch: (source) => ipcRenderer.invoke('ds-bot:browser-import-launch', String(source)),
    importOpenPermission: () => ipcRenderer.invoke('ds-bot:browser-import-open-permission'),
    importLive: (source, close, requestId) => ipcRenderer.invoke('ds-bot:browser-import-live', String(source), close === true, typeof requestId === 'string' ? requestId : undefined),
    importApply: (key, pending, options) => ipcRenderer.invoke(
      'ds-bot:browser-import-apply',
      Array.isArray(key) ? key.map(String) : String(key),
      String(pending),
      options && typeof options === 'object'
        ? {
            ...(Array.isArray(options.sites) ? { sites: options.sites.map(String) } : {}),
            persistSession: options.persistSession === true,
          }
        : undefined,
    ),
    importCancel: (pending) => ipcRenderer.invoke('ds-bot:browser-import-cancel', typeof pending === 'string' ? pending : ''),
    onOpenRequested(lease, listener) {
      const id = String(lease)
      let set = listeners.get(id)
      if (set === undefined) { set = new Set(); listeners.set(id, set) }
      set.add(listener)
      return () => {
        set.delete(listener)
        if (set.size === 0 && listeners.get(id) === set) listeners.delete(id)
      }
    },
  }
}

function proxyBridge() {
  return {
    get: () => ipcRenderer.invoke('ds-bot:proxy-get'),
    set: (next) => {
      if (next === null || typeof next !== 'object') return Promise.reject(new Error('Invalid proxy settings'))
      return ipcRenderer.invoke('ds-bot:proxy-set', {
        mode: typeof next.mode === 'string' ? next.mode : '',
        url: typeof next.url === 'string' ? next.url : '',
        bypass: typeof next.bypass === 'string' ? next.bypass : '',
      })
    },
  }
}

function updatesBridge() {
  const listeners = new Set()
  ipcRenderer.on('ds-bot:app-update-changed', (_event, state) => {
    for (const listener of [...listeners]) {
      try { listener(state) } catch (error) { console.error('DS Bot: an update state handler failed', error) }
    }
  })
  return {
    state: () => ipcRenderer.invoke('ds-bot:app-update-state'),
    check: () => ipcRenderer.invoke('ds-bot:app-update-check'),
    install: () => ipcRenderer.invoke('ds-bot:app-update-install'),
    open: () => ipcRenderer.invoke('ds-bot:app-update-open'),
    download: () => ipcRenderer.invoke('ds-bot:app-update-download'),
    setAutoUpdate: enabled => ipcRenderer.invoke('ds-bot:app-update-auto', enabled === true),
    setChannel: channel => ipcRenderer.invoke('ds-bot:app-update-channel', channel),
    listVersions: options => ipcRenderer.invoke('ds-bot:app-update-versions', options?.fresh === true ? { fresh: true } : undefined),
    rollback: version => ipcRenderer.invoke('ds-bot:app-update-rollback', typeof version === 'string' ? version : ''),
    cancelRollback: () => ipcRenderer.invoke('ds-bot:app-update-cancel-rollback'),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function frameless(height, material) {
  const root = document.documentElement
  root.dataset.windowsTitlebar = ''
  root.style.setProperty('--bt-titlebar-h', `${height}px`)
  // The band is part of the page, so dialog masks cover it too.
  root.style.setProperty('--bt-chrome-top', '0px')
  // The traffic lights take their colors from the system.
  if (process.platform === 'win32') captionColors(material === 'mica')
}

// The caption buttons stand on the rightmost visible column (the right panel or the
// conversation). Theme variables can resolve apart from what is painted, so the color
// comes from the element itself: the first one up from it that is not transparent.
function captionColors() {
  const COALESCE_MS = 80
  const RGB_RE = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/u
  const HEX_RE = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu
  let fallbackContext
  const clampByte = value => Math.max(0, Math.min(255, Math.round(value)))
  const parseRgb = (color) => {
    if (typeof color !== 'string') return undefined
    const trimmed = color.trim()
    if (trimmed === '' || trimmed === 'transparent') return [0, 0, 0, 0]
    const rgb = RGB_RE.exec(trimmed)
    if (rgb !== null) {
      const red = Number(rgb[1])
      const green = Number(rgb[2])
      const blue = Number(rgb[3])
      const alpha = rgb[4] === undefined ? 1 : (rgb[5] === '%' ? Number(rgb[4]) / 100 : Number(rgb[4]))
      if (!Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue) || !Number.isFinite(alpha)) return undefined
      return [clampByte(red), clampByte(green), clampByte(blue), Math.max(0, Math.min(1, alpha))]
    }
    const hex = HEX_RE.exec(trimmed)
    if (hex !== null) {
      const digits = hex[1]
      if (digits.length === 3 || digits.length === 4) {
        const red = parseInt(digits[0] + digits[0], 16)
        const green = parseInt(digits[1] + digits[1], 16)
        const blue = parseInt(digits[2] + digits[2], 16)
        const alpha = digits.length === 4 ? parseInt(digits[3] + digits[3], 16) / 255 : 1
        return [red, green, blue, alpha]
      }
      const red = parseInt(digits.slice(0, 2), 16)
      const green = parseInt(digits.slice(2, 4), 16)
      const blue = parseInt(digits.slice(4, 6), 16)
      const alpha = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1
      return [red, green, blue, alpha]
    }
    return undefined
  }
  const parseColor = (color) => {
    const parsed = parseRgb(color)
    if (parsed !== undefined) return parsed
    if (fallbackContext === undefined) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      fallbackContext = canvas.getContext('2d', { willReadFrequently: true })
    }
    if (fallbackContext === null) return undefined
    fallbackContext.clearRect(0, 0, 1, 1)
    fallbackContext.fillStyle = 'rgba(0, 0, 0, 0)'
    fallbackContext.fillStyle = color
    fallbackContext.fillRect(0, 0, 1, 1)
    const [red, green, blue, alpha] = fallbackContext.getImageData(0, 0, 1, 1).data
    return [red, green, blue, alpha / 255]
  }
  const opaqueRgb = (color) => {
    const parsed = parseColor(color)
    return parsed === undefined || parsed[3] === 0 ? undefined : [parsed[0], parsed[1], parsed[2]]
  }
  const compositeOver = (base, layer) => {
    const alpha = layer[3]
    if (alpha <= 0) return base
    if (alpha >= 1) return [layer[0], layer[1], layer[2]]
    const inverse = 1 - alpha
    return [
      Math.round(layer[0] * alpha + base[0] * inverse),
      Math.round(layer[1] * alpha + base[1] * inverse),
      Math.round(layer[2] * alpha + base[2] * inverse),
    ]
  }
  // The surface's color with the layers above the caption buttons (a dialog's mask) painted over it.
  const covered = (baseRgb, frame) => {
    const layers = []
    for (const element of document.elementsFromPoint(innerWidth - 1, 1)) {
      if (frame !== null && (element === frame || element.contains(frame) || frame.contains(element))) break
      for (const pseudo of ['::after', null, '::before']) layers.push(getComputedStyle(element, pseudo).backgroundColor)
    }
    let rgb = baseRgb
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const layer = parseColor(layers[index])
      if (layer !== undefined && layer[3] > 0) rgb = compositeOver(rgb, layer)
    }
    return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`
  }
  const column = () => {
    const right = document.querySelector('.bt-panel, div[class*="_rightbarCol"]')
    return right !== null && right.getBoundingClientRect().width > 0
      ? right
      : (document.querySelector('.dsb-main, div[class*="_centerCol"]') ?? document.querySelector('.dsb-frame'))
  }
  const FRAME_ATTRS = [
    'style', 'class', 'data-rightbar-collapsed', 'data-rightbar-fullscreen',
    'data-sidebar-collapsed', 'data-sidebar-drawer', 'data-drawer-open',
    'data-collapsed', 'data-surface',
  ]
  const observedFrames = new WeakSet()
  const observedPortals = new WeakSet()
  const watchPortal = (node) => {
    if (!node || node.nodeType !== 1 || node.id === 'root' || observedPortals.has(node)) return
    observedPortals.add(node)
    observer.observe(node, { childList: true })
  }
  const watchFrame = (node) => {
    if (!node || observedFrames.has(node)) return
    observedFrames.add(node)
    observer.observe(node, { attributes: true, attributeFilter: FRAME_ATTRS, childList: true })
  }
  const blendOver = (base, layer) => {
    const alpha = layer[3]
    if (alpha <= 0) return base
    if (alpha >= 1 || base === undefined) return [layer[0], layer[1], layer[2]]
    const inverse = 1 - alpha
    return [
      layer[0] * alpha + base[0] * inverse,
      layer[1] * alpha + base[1] * inverse,
      layer[2] * alpha + base[2] * inverse,
    ]
  }
  const ANGLE_RE = /^(-?[\d.]+)(deg|rad|grad|turn)$/iu
  const STOP_POS_RE = /\s+(-?[\d.]+)%\s*$/u
  const URL_RE = /^url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)$/iu
  const BLUR_RE = /blur\(\s*([\d.]+)px\s*\)/iu
  const viewportSize = () => [
    typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : (typeof window?.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1200),
    typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : (typeof window?.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 800),
  ]
  const captionHeight = () => {
    const raw = Number.parseFloat(document.documentElement?.style?.getPropertyValue?.('--bt-titlebar-h') ?? '')
    return Number.isFinite(raw) && raw > 0 ? raw : 52
  }
  const splitTopLevel = (value) => {
    const parts = []
    let depth = 0
    let quote = ''
    let start = 0
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i]
      if (quote !== '') {
        if (ch === '\\') i += 1
        else if (ch === quote) quote = ''
        continue
      }
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '(') depth += 1
      else if (ch === ')') depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) {
        const item = value.slice(start, i).trim()
        if (item !== '') parts.push(item)
        start = i + 1
      }
    }
    const tail = value.slice(start).trim()
    if (tail !== '') parts.push(tail)
    return parts
  }
  const gradientAngle = (token, width, height) => {
    const angle = ANGLE_RE.exec(token)
    if (angle !== null) {
      const n = Number(angle[1])
      if (!Number.isFinite(n)) return undefined
      const unit = angle[2].toLowerCase()
      if (unit === 'deg') return n * Math.PI / 180
      if (unit === 'rad') return n
      if (unit === 'grad') return n * Math.PI / 200
      return n * Math.PI * 2
    }
    if (!/^to\s+/iu.test(token)) return undefined
    const words = token.toLowerCase().split(/\s+/u).slice(1)
    let dx = 0
    let dy = 0
    for (const word of words) {
      if (word === 'left') dx = -1
      else if (word === 'right') dx = 1
      else if (word === 'top') dy = -1
      else if (word === 'bottom') dy = 1
      else return undefined
    }
    if (dx === 0 && dy === 0) return undefined
    if (dx === 0) return dy < 0 ? 0 : Math.PI
    if (dy === 0) return dx > 0 ? Math.PI / 2 : -Math.PI / 2
    return Math.atan2(dx * height, -dy * width)
  }
  const parseGradientStop = (raw) => {
    let text = raw.trim()
    let pos
    const match = STOP_POS_RE.exec(text)
    if (match !== null) {
      pos = Number(match[1]) / 100
      text = text.slice(0, match.index).trim()
    } else if (/\s+0\s*$/u.test(text)) {
      pos = 0
      text = text.replace(/\s+0\s*$/u, '').trim()
    }
    const color = parseColor(text)
    return color === undefined ? undefined : { color, pos }
  }
  const lerpPremul = (a, b, t) => {
    const alpha = a[3] + (b[3] - a[3]) * t
    if (alpha <= 0) return [0, 0, 0, 0]
    return [
      (a[0] * a[3] + (b[0] * b[3] - a[0] * a[3]) * t) / alpha,
      (a[1] * a[3] + (b[1] * b[3] - a[1] * a[3]) * t) / alpha,
      (a[2] * a[3] + (b[2] * b[3] - a[2] * a[3]) * t) / alpha,
      alpha,
    ]
  }
  const evalLinearGradient = (layer, width, height) => {
    const open = layer.indexOf('(')
    if (open === -1 || !layer.endsWith(')')) return undefined
    const args = splitTopLevel(layer.slice(open + 1, -1))
    if (args.length < 2) return undefined
    let angle = gradientAngle(args[0], width, height)
    let stopStart = 1
    if (angle === undefined) {
      angle = Math.PI
      stopStart = 0
    }
    const stops = []
    for (let i = stopStart; i < args.length; i += 1) {
      const stop = parseGradientStop(args[i])
      if (stop === undefined) return undefined
      stops.push(stop)
    }
    if (stops.length < 2) return undefined
    const first = stops[0].color
    if (stops.every(s => s.color[0] === first[0] && s.color[1] === first[1] && s.color[2] === first[2] && s.color[3] === first[3])) {
      return first
    }
    if (stops[0].pos === undefined) stops[0].pos = 0
    if (stops[stops.length - 1].pos === undefined) stops[stops.length - 1].pos = 1
    let maxPos = stops[0].pos
    for (let i = 1; i < stops.length; i += 1) {
      if (stops[i].pos === undefined) continue
      if (stops[i].pos < maxPos) stops[i].pos = maxPos
      else maxPos = stops[i].pos
    }
    let runStart = 0
    for (let i = 1; i < stops.length; i += 1) {
      if (stops[i].pos === undefined) continue
      const gap = i - runStart
      if (gap > 1) {
        const p0 = stops[runStart].pos
        const p1 = stops[i].pos
        for (let j = 1; j < gap; j += 1) stops[runStart + j].pos = p0 + (p1 - p0) * (j / gap)
      }
      runStart = i
    }
    const dx = Math.sin(angle)
    const dy = -Math.cos(angle)
    const halfLen = (Math.abs(width * dx) + Math.abs(height * dy)) / 2
    const t = halfLen <= 0 ? 0 : Math.max(0, Math.min(1, 0.5 + (width * dx - height * dy) / (4 * halfLen)))
    if (t <= stops[0].pos) return stops[0].color
    if (t >= stops[stops.length - 1].pos) return stops[stops.length - 1].color
    for (let i = 1; i < stops.length; i += 1) {
      const a = stops[i - 1]
      const b = stops[i]
      if (t <= b.pos) {
        const span = b.pos - a.pos
        return span <= 0 ? b.color : lerpPremul(a.color, b.color, (t - a.pos) / span)
      }
    }
    return stops[stops.length - 1].color
  }
  let bgImageCanvas
  let bgImageContext
  let bgImageCache = { url: '', state: 'idle', img: undefined, sampleKey: '', sampleColor: undefined }
  const resetBgImage = () => {
    if (bgImageCache.img) {
      bgImageCache.img.onload = null
      bgImageCache.img.onerror = null
    }
    bgImageCache = { url: '', state: 'idle', img: undefined, sampleKey: '', sampleColor: undefined }
  }
  const sampleBgImage = (layer, style, width, height) => {
    const match = URL_RE.exec(layer)
    if (match === null) return undefined
    const url = match[1] ?? match[2] ?? match[3] ?? ''
    if (!url.startsWith('blob:') && !url.startsWith('data:image/')) {
      if (bgImageCache.url !== '') resetBgImage()
      return undefined
    }
    if (bgImageCache.url !== url) {
      resetBgImage()
      if (typeof Image !== 'function') {
        bgImageCache = { url, state: 'failed', img: undefined, sampleKey: '', sampleColor: undefined }
        return undefined
      }
      const img = new Image()
      const entry = { url, state: 'loading', img, sampleKey: '', sampleColor: undefined }
      bgImageCache = entry
      img.onload = () => {
        if (bgImageCache !== entry) return
        entry.state = 'ready'
        entry.sampleKey = ''
        entry.sampleColor = undefined
        send()
      }
      img.onerror = () => {
        if (bgImageCache !== entry) return
        entry.state = 'failed'
        send()
      }
      img.src = url
      if (img.complete && img.naturalWidth > 0 && entry.state === 'loading') {
        entry.state = 'ready'
      }
    }
    const entry = bgImageCache
    if (entry.state !== 'ready' || !entry.img || !(entry.img.naturalWidth > 0 && entry.img.naturalHeight > 0)) {
      return undefined
    }
    const size = String(style.backgroundSize ?? 'auto').trim().toLowerCase()
    const repeat = String(style.backgroundRepeat ?? 'repeat').trim().toLowerCase()
    const blurMatch = BLUR_RE.exec(String(style.filter ?? ''))
    const blurPx = blurMatch === null ? 0 : Math.max(0, Number(blurMatch[1]) || 0)
    const capH = Math.min(height, captionHeight())
    const key = `${url}|${size}|${repeat}|${blurPx}|${width}x${height}|${capH}`
    if (entry.sampleKey === key) return entry.sampleColor
    entry.sampleKey = key
    entry.sampleColor = undefined
    const capW = Math.min(width, 138)
    const sw = Math.max(1, Math.min(35, Math.round(capW / 4)))
    const sh = Math.max(1, Math.min(13, Math.round(capH / 4)))
    if (bgImageContext === undefined) {
      bgImageCanvas = document.createElement('canvas')
      bgImageCanvas.width = sw
      bgImageCanvas.height = sh
      bgImageContext = bgImageCanvas.getContext('2d', { willReadFrequently: true })
    }
    if (!bgImageContext) return undefined
    bgImageCanvas.width = sw
    bgImageCanvas.height = sh
    const iw = entry.img.naturalWidth
    const ih = entry.img.naturalHeight
    const inset = blurPx * 2
    const bx = -inset
    const by = -inset
    const bw = width + inset * 2
    const bh = height + inset * 2
    const rx = width - capW
    bgImageContext.clearRect(0, 0, sw, sh)
    try {
      if (repeat.includes('repeat') && !repeat.includes('no-repeat') && (iw < 16 || ih < 16)) {
        bgImageContext.drawImage(entry.img, 0, 0, sw, sh)
      } else {
        bgImageContext.save()
        bgImageContext.scale(sw / capW, sh / capH)
        bgImageContext.translate(-rx, 0)
        if (size === 'cover' || size === 'contain') {
          const scale = size === 'cover' ? Math.max(bw / iw, bh / ih) : Math.min(bw / iw, bh / ih)
          const dw = iw * scale
          const dh = ih * scale
          const dx = bx + (bw - dw) / 2
          const dy = by + (bh - dh) / 2
          bgImageContext.drawImage(entry.img, dx, dy, dw, dh)
        } else if (repeat.includes('repeat') && !repeat.includes('no-repeat')) {
          const startX = bx + Math.floor((rx - bx) / iw) * iw
          const startY = by + Math.floor((0 - by) / ih) * ih
          for (let y = startY; y < capH; y += ih) {
            for (let x = startX; x < width; x += iw) {
              bgImageContext.drawImage(entry.img, x, y, iw, ih)
            }
          }
        } else {
          bgImageContext.drawImage(entry.img, bx + (bw - iw) / 2, by + (bh - ih) / 2, iw, ih)
        }
        bgImageContext.restore()
      }
      const data = bgImageContext.getImageData(0, 0, sw, sh).data
      let sumA = 0
      let sumR = 0
      let sumG = 0
      let sumB = 0
      const pixels = data.length / 4
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3] / 255
        sumA += a
        sumR += data[i] * a
        sumG += data[i + 1] * a
        sumB += data[i + 2] * a
      }
      entry.sampleColor = pixels <= 0 || sumA <= 0
        ? [0, 0, 0, 0]
        : [sumR / sumA, sumG / sumA, sumB / sumA, sumA / pixels]
    } catch {
      entry.sampleColor = undefined
    }
    return entry.sampleColor
  }
  const isRenderedPseudo = (style) => {
    if (!style) return false
    return style.content !== 'none' && style.content !== 'normal' && style.display !== 'none' && style.visibility !== 'hidden'
  }
  const paintStyle = (base, style, width, height, allowImage) => {
    if (!style) return { rgb: base, usedImage: false }
    let rgb = base
    let usedImage = false
    const bg = parseColor(style.backgroundColor)
    if (bg !== undefined && bg[3] > 0) rgb = blendOver(rgb, bg)
    const bgImage = typeof style.backgroundImage === 'string' ? style.backgroundImage.trim() : ''
    if (bgImage !== '' && bgImage !== 'none') {
      const layers = splitTopLevel(bgImage)
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        const layer = layers[i]
        let painted
        if (/^linear-gradient\(/iu.test(layer)) painted = evalLinearGradient(layer, width, height)
        else if (allowImage && /^url\(/iu.test(layer)) {
          usedImage = true
          painted = sampleBgImage(layer, style, width, height)
        }
        if (painted !== undefined && painted[3] > 0) rgb = blendOver(rgb, painted)
      }
    }
    return { rgb, usedImage }
  }
  let frame
  const surface = () => {
    const start = column()
    // Opening or closing the right sidebar, drawer mask, or overlay layer changes the frame.
    const nextFrame = start?.classList?.contains?.('bt-panel')
      ? (document.querySelector('.dsb-frame') ?? start.parentElement)
      : (start?.classList?.contains?.('dsb-frame') ? start : start?.parentElement ?? null)
    if (nextFrame !== null && nextFrame !== document.body && nextFrame !== frame) {
      frame = nextFrame
      watchFrame(frame)
    }
    const overlays = []
    let fg
    for (let element = start; element !== null; element = element.parentElement) {
      const style = getComputedStyle(element)
      const bg = parseColor(style.backgroundColor)
      if (element === document.body) {
        const [width, height] = viewportSize()
        const hasCustomBg = Boolean(element.hasAttribute?.('data-bt-bg'))
        const before = getComputedStyle(element, '::before')
        const after = getComputedStyle(element, '::after')
        const paintPseudo = hasCustomBg || isRenderedPseudo(before) || isRenderedPseudo(after)
        let rgb = bg !== undefined && bg[3] > 0 ? [bg[0], bg[1], bg[2]] : undefined
        let usedImage = false
        rgb = paintStyle(rgb, { backgroundColor: 'transparent', backgroundImage: style.backgroundImage }, width, height, false).rgb
        if (paintPseudo && isRenderedPseudo(before)) {
          const res = paintStyle(rgb, before, width, height, true)
          rgb = res.rgb
          usedImage = usedImage || res.usedImage
        }
        if (paintPseudo && isRenderedPseudo(after)) {
          rgb = paintStyle(rgb, after, width, height, false).rgb
        }
        if (!usedImage && bgImageCache.url !== '') resetBgImage()
        if (rgb !== undefined) {
          for (let i = overlays.length - 1; i >= 0; i -= 1) rgb = blendOver(rgb, overlays[i])
          const fgRgb = fg ?? opaqueRgb(style.color)
          return [
            covered([clampByte(rgb[0]), clampByte(rgb[1]), clampByte(rgb[2])], frame ?? null),
            fgRgb === undefined ? undefined : `rgb(${fgRgb[0]}, ${fgRgb[1]}, ${fgRgb[2]})`,
          ]
        }
        continue
      }
      if (bg !== undefined && bg[3] > 0) {
        if (fg === undefined) fg = opaqueRgb(style.color)
        if (bg[3] >= 1) {
          if (bgImageCache.url !== '') resetBgImage()
          let rgb = [bg[0], bg[1], bg[2]]
          for (let i = overlays.length - 1; i >= 0; i -= 1) rgb = blendOver(rgb, overlays[i])
          return [
            covered([clampByte(rgb[0]), clampByte(rgb[1]), clampByte(rgb[2])], frame ?? null),
            fg === undefined ? undefined : `rgb(${fg[0]}, ${fg[1]}, ${fg[2]})`,
          ]
        }
        overlays.push(bg)
      }
    }
    return undefined
  }
  let sent = ''
  let tries = 0
  let retryTimer
  const send = () => {
    if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
    if (document.hidden) return
    const colors = surface()
    // The frame appears once DSH has booted; until then the main process's colors hold.
    if (colors === undefined || colors[1] === undefined) {
      if (tries++ < 120) retryTimer = setTimeout(send, 250)
      return
    }
    const current = colors.join()
    if (current === sent) return
    sent = current
    ipcRenderer.send('ds-bot:caption-colors', ...colors)
  }
  // Theme flips update on the next animation frame; layout and style churn coalesce.
  let rafId
  let debounceTimer
  const cancelPending = () => {
    if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
    if (debounceTimer !== undefined) { clearTimeout(debounceTimer); debounceTimer = undefined }
    if (rafId !== undefined) { cancelAnimationFrame(rafId); rafId = undefined }
  }
  const scheduleFrame = () => {
    if (rafId !== undefined || document.hidden) return
    rafId = requestAnimationFrame(() => { rafId = undefined; send() })
  }
  const queue = (urgent = false) => {
    if (document.hidden) return
    if (urgent) {
      if (debounceTimer !== undefined) { clearTimeout(debounceTimer); debounceTimer = undefined }
      scheduleFrame()
      return
    }
    if (debounceTimer !== undefined || rafId !== undefined) return
    debounceTimer = setTimeout(() => { debounceTimer = undefined; scheduleFrame() }, COALESCE_MS)
  }
  const isStyleNode = node => node?.nodeName === 'STYLE' || node?.nodeName === 'LINK'
  const isRelevantHeadMutation = (record) => {
    const target = record.target
    if (target === document.head) {
      for (const node of record.addedNodes ?? []) if (isStyleNode(node)) return true
      for (const node of record.removedNodes ?? []) if (isStyleNode(node)) return true
      return false
    }
    const element = target?.nodeType === 1 ? target : target?.parentElement
    return isStyleNode(element)
  }
  const observer = new MutationObserver((records) => {
    let relevant = false
    let urgent = false
    for (const record of records) {
      if (record.target === document.head || document.head?.contains?.(record.target)) {
        if (!isRelevantHeadMutation(record)) continue
        relevant = true
      } else {
        if (record.target === document.body && record.type === 'childList') {
          for (const node of record.addedNodes ?? []) watchPortal(node)
        }
        relevant = true
        if (record.type === 'attributes' && (record.target === document.documentElement || record.target === document.body)) {
          urgent = true
        }
      }
    }
    if (relevant) queue(urgent)
  })
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'data-bt-material', 'data-bt-bg', 'style'], childList: true })
  for (const child of document.body.children ?? []) watchPortal(child)
  observer.observe(document.head, { childList: true, subtree: true })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ds-theme-source', 'style'] })
  // A stylesheet link is added before it loads; its rules apply without another mutation.
  document.head.addEventListener('load', () => queue(true), true)
  window.addEventListener('resize', () => queue(false))
  document.addEventListener('ds-bot:user-stylesheet', () => queue(true))
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelPending()
    else { cancelPending(); send() }
  })
  send()
}
