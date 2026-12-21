// The system tray: recent Bot status at a glance, the way back to a hidden window, and an explicit Quit entry.

const VALID_STATES = new Set(['waiting', 'working', 'unread', 'idle'])
const MAX_BOTS = 8
const MAX_ICON_CACHE = 64

function sanitizeLine(value, max) {
  const clean = String(value ?? '')
    .replace(/[\r\n\t\u0000-\u001f\u007f-\u009f\p{Cf}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  const points = [...clean]
  if (points.length <= max) return clean
  return `${points.slice(0, Math.max(1, max - 1)).join('')}…`
}

function hashText(text) {
  let value = 2166136261
  for (let i = 0; i < text.length; i += 1) value = Math.imul(value ^ text.charCodeAt(i), 16777619)
  return (value >>> 0).toString(36)
}

function botsSignature(bots, labels) {
  const rowPart = bots.map((entry) => {
    const iconTag = entry.icon ? `${entry.icon.length}:${hashText(entry.icon)}` : ''
    return `${entry.id}\0${entry.name}\0${entry.role}\0${entry.state}\0${iconTag}`
  }).join('\n')
  return `${rowPart}\u001f${JSON.stringify(labels)}`
}

/** Electron `MenuItem.sublabel` requires macOS 14.4+ (Darwin kernel 23.4+). */
export function supportsTraySublabel(platform, osRelease) {
  if (platform !== 'darwin') return false
  if (typeof osRelease !== 'string' || osRelease.trim() === '') return true
  const match = /^(\d+)\.(\d+)/u.exec(osRelease.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 23 || (major === 23 && minor >= 4)
}

function formatBotBase(entry) {
  const name = sanitizeLine(entry.name, 24) || 'Bot'
  const role = sanitizeLine(entry.role, 16)
  return role ? `${name} · ${role}` : name
}

function formatBotMenuItem(entry, statusLabelOf, useSublabel) {
  const base = formatBotBase(entry)
  if (useSublabel) {
    const sublabel = entry.state === 'idle' ? '' : sanitizeLine(statusLabelOf(entry.state), 24)
    return sublabel ? { label: base, sublabel } : { label: base }
  }
  if (entry.state === 'waiting') {
    const tag = sanitizeLine(statusLabelOf('waiting'), 20)
    return { label: tag ? `• ${base} · ${tag}` : `• ${base}` }
  }
  if (entry.state === 'working') {
    const tag = sanitizeLine(statusLabelOf('working'), 20)
    return { label: tag ? `• ${base} · ${tag}` : `• ${base}` }
  }
  if (entry.state === 'unread') return { label: `• ${base}` }
  return { label: base }
}

function normalizeBots(input) {
  const list = Array.isArray(input) ? input : Array.isArray(input?.bots) ? input.bots : []
  const bots = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : ''
    const name = sanitizeLine(raw.name, 80)
    if (!id || !name) continue
    const role = sanitizeLine(raw.role, 60)
    const state = VALID_STATES.has(raw.state) ? raw.state : 'idle'
    const icon = typeof raw.icon === 'string' && raw.icon.startsWith('data:image/png;base64,') && raw.icon.length <= 16384
      ? raw.icon
      : ''
    bots.push({ id, name, role, state, icon })
    if (bots.length >= MAX_BOTS) break
  }
  const rawLabels = !Array.isArray(input) && input?.labels && typeof input.labels === 'object' ? input.labels : null
  const labels = {}
  if (rawLabels) {
    for (const key of ['recentBots', 'working', 'waiting', 'unread', 'open', 'reloadTeam', 'settings', 'quit', 'stopAll']) {
      if (typeof rawLabels[key] === 'string' && rawLabels[key].trim() !== '') {
        labels[key] = sanitizeLine(rawLabels[key], 40)
      }
    }
  }
  return { bots, labels }
}

/**
 * @param {{
 *   Tray: new (image: object) => object,
 *   Menu: { buildFromTemplate: (template: object[]) => object },
 *   platform: string,
 *   image: object,
 *   tooltip: string,
 *   open: { label: string, run: () => void },
 *   reload?: { label: string, run: () => void },
 *   settings?: { label: string, accelerator?: string, run: () => void },
 *   quit: { label: string, run: () => void },
 *   computer?: { onAction: (kind: string, botId: string | null) => void, stopAll?: () => string },
 *   bots?: {
 *     header?: () => string,
 *     statusLabel?: (state: string) => string,
 *     onOpen: (id: string) => void,
 *     createIcon?: (dataUrl: string) => object | undefined,
 *   },
 *   log?: Pick<Console, 'warn'>,
 * }} options the mark, the tooltip and the entries of the menu
 * @returns {{
 *   tray: object,
 *   relabel: () => void,
 *   setComputer: (entries: object[]) => void,
 *   setBots: (payload: object | object[]) => void,
 *   setBadge: (count: number) => void,
 *   dispose: () => void,
 * }}
 */
export function createTray({ Tray, Menu, platform, osRelease, image, tooltip, open, reload, settings, quit, computer, bots, log = console }) {
  const tray = new Tray(image)
  const useSublabel = supportsTraySublabel(platform, osRelease)
  let disposed = false
  let entries = []
  let computerKey = '[]'
  let botRows = []
  let labelOverrides = {}
  let botsKey = botsSignature([], {})
  let badge = 0
  const iconCache = new Map()

  const iconOf = (dataUrl) => {
    if (!dataUrl || typeof bots?.createIcon !== 'function') return undefined
    if (iconCache.has(dataUrl)) {
      const hit = iconCache.get(dataUrl)
      iconCache.delete(dataUrl)
      iconCache.set(dataUrl, hit)
      return hit
    }
    let created
    try { created = bots.createIcon(dataUrl) } catch { created = undefined }
    if (iconCache.size >= MAX_ICON_CACHE) {
      const oldest = iconCache.keys().next().value
      if (oldest !== undefined) iconCache.delete(oldest)
    }
    iconCache.set(dataUrl, created)
    return created
  }

  const statusLabelOf = (state) => {
    if (state === 'waiting') return labelOverrides.waiting ?? bots?.statusLabel?.('waiting') ?? 'Waiting'
    if (state === 'working') return labelOverrides.working ?? bots?.statusLabel?.('working') ?? 'Working'
    if (state === 'unread') return labelOverrides.unread ?? bots?.statusLabel?.('unread') ?? 'Unread'
    return ''
  }

  const tooltipText = () => {
    const waiting = botRows.filter(entry => entry.state === 'waiting').length
    const working = botRows.filter(entry => entry.state === 'working').length
    const parts = []
    if (waiting > 0) parts.push(`${waiting} ${statusLabelOf('waiting')}`)
    if (working > 0) parts.push(`${working} ${statusLabelOf('working')}`)
    return parts.length > 0 ? `${tooltip} · ${parts.join(', ')}` : tooltip
  }

  const updateTitle = () => {
    if (platform !== 'darwin' || typeof tray.setTitle !== 'function') return
    const title = badge > 0 ? (badge > 99 ? '99+' : String(badge)) : ''
    try { tray.setTitle(title, { fontType: 'monospacedDigit' }) } catch {
      try { tray.setTitle(title) } catch { /* unsupported */ }
    }
  }

  const relabel = () => {
    tray.setToolTip(tooltipText())
    const recentItems = botRows.length > 0 && bots
      ? [
          { label: labelOverrides.recentBots ?? bots.header?.() ?? 'Recent Bots', enabled: false },
          ...botRows.map((entry) => {
            const icon = iconOf(entry.icon)
            const item = {
              ...formatBotMenuItem(entry, statusLabelOf, useSublabel),
              click: () => { bots.onOpen(entry.id) },
            }
            if (icon !== undefined) item.icon = icon
            return item
          }),
          { type: 'separator' },
        ]
      : []

    const computerRows = entries.map(entry => ({
      label: entry.label,
      click: () => { computer?.onAction('stop', entry.botId ?? null) },
    }))
    if (entries.length > 1) computerRows.push({
      label: labelOverrides.stopAll ?? computer?.stopAll?.() ?? 'Stop all',
      click: () => { computer?.onAction('stopall', null) },
    })

    const appItems = [
      { label: labelOverrides.open ?? open.label, click: () => { open.run() } },
    ]
    // A blank or frozen team window cannot show its own recovery card; the tray still works.
    if (reload) appItems.push({ label: labelOverrides.reloadTeam ?? reload.label, click: () => { reload.run() } })
    if (settings) {
      const settingsItem = {
        label: labelOverrides.settings ?? settings.label,
        click: () => { settings.run() },
      }
      if (settings.accelerator) settingsItem.accelerator = settings.accelerator
      appItems.push(settingsItem)
    }

    tray.setContextMenu(Menu.buildFromTemplate([
      ...recentItems,
      ...appItems,
      ...(computerRows.length > 0 ? [{ type: 'separator' }, ...computerRows] : []),
      { type: 'separator' },
      { label: labelOverrides.quit ?? quit.label, click: () => { quit.run() } },
    ]))
  }
  // macOS opens the menu of the icon instead of a click of its own; there the menu is the
  // way back to the window.
  if (platform !== 'darwin') tray.on('click', () => { open.run() })
  relabel()
  return {
    tray,
    relabel,
    /** The same entries the floating indicator shows, while any Bot is on the computer. */
    setComputer(next) {
      const filtered = Array.isArray(next) ? next.filter(entry => entry && typeof entry.label === 'string') : []
      const nextKey = JSON.stringify(filtered.map(entry => [entry.label, entry.botId ?? null]))
      if (nextKey === computerKey) return
      computerKey = nextKey
      entries = filtered
      if (!disposed) relabel()
    },
    /** Recent/active Bots shown in the tray menu, with optional localized copy overrides. */
    setBots(payload) {
      const normalized = normalizeBots(payload)
      const nextKey = botsSignature(normalized.bots, normalized.labels)
      if (nextKey === botsKey) return
      botsKey = nextKey
      botRows = normalized.bots
      labelOverrides = normalized.labels
      if (!disposed) relabel()
    },
    /** Unread/waiting count mirrored beside the macOS menu bar icon. */
    setBadge(count) {
      const n = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0
      if (n === badge) return
      badge = n
      if (!disposed) updateTitle()
    },
    /** Take the icon away; the app leaves no dead icon behind. */
    dispose() {
      if (disposed) return
      disposed = true
      iconCache.clear()
      try { tray.destroy() } catch (error) { log.warn(`DS Bot: the tray icon did not go away: ${error instanceof Error ? error.message : String(error)}`) }
    },
  }
}
