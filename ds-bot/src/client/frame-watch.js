// The DOM side of the frame layout in frame-layout.js: measuring the shell's
// sidebar track in DSH plugin mode. Shared center-column layout lives in `chat-room.js`.
import { nextCollapsedWidth, trackRoom } from './frame-layout.js'
import { chatRoom, registerHostCollapsed } from './chat-room.js'

export { chatRoom }

const DESKTOP_SIDEBAR_SURFACE = '.dshDesktopSidebarSurface'
const HOST_CENTER_SELECTOR = '[class*="_centerCol"],.dshDesktopConversationSurface'
const HOST_TITLEBAR_SELECTOR = '[data-windows-menu],[data-window-controls],[data-desktop-titlebar],[class*="titlebar" i],[class*="windowControls" i]'
const HOST_CHROME_MIN = 24
const HOST_CHROME_MAX = 96

function parseCssPx(value) {
  const n = Number.parseFloat(String(value ?? '').trim())
  return Number.isFinite(n) ? n : 0
}

function validHostChrome(px) {
  return Number.isFinite(px) && px >= HOST_CHROME_MIN && px <= HOST_CHROME_MAX ? Math.round(px) : 0
}

const hasAttr = (el, name) => typeof el?.hasAttribute === 'function' && Boolean(el.hasAttribute(name))
const getAttr = (el, name) => (typeof el?.getAttribute === 'function' ? el.getAttribute(name) : null)
const queryOne = (node, selector) => (typeof node?.querySelector === 'function' ? node.querySelector(selector) : null)
const cssVar = (style, name) => (typeof style?.getPropertyValue === 'function' ? style.getPropertyValue(name) : '')

// Measures the host top titlebar / window-controls height in DSH plugin mode when
// DSH omits or moves its `:root` titlebar CSS tokens (e.g. Windows DSH Desktop 0.3.0
// using Electron titleBarOverlay or custom desktop chrome above `.centerCol`).
export function hostChromeTop(doc = typeof document === 'undefined' ? null : document) {
  if (!doc?.documentElement) return 0
  const root = doc.documentElement
  if (hasAttr(root, 'data-fullscreen') || getAttr(root, 'data-dsh-app-layout') === 'drawer') return 0
  const desktopPlatform = getAttr(queryOne(doc, '[data-desktop-platform]'), 'data-desktop-platform') ?? ''
  if (root.dataset?.platform === 'darwin' || desktopPlatform === 'darwin') return 0
  const nav = doc.defaultView?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined)
  const wco = nav?.windowControlsOverlay
  if (wco?.visible && typeof wco.getTitlebarAreaRect === 'function') {
    const height = validHostChrome(wco.getTitlebarAreaRect()?.height)
    if (height > 0) return height
  }
  const isWin = hasAttr(root, 'data-windows-titlebar')
    || doc.body?.dataset?.btOs === 'windows'
    || desktopPlatform === 'win32'
    || nav?.userAgentData?.platform === 'Windows'
    || String(nav?.platform ?? '').startsWith('Win')
  const center = queryOne(doc, HOST_CENTER_SELECTOR)
  if (isWin && center && typeof center.getBoundingClientRect === 'function') {
    const rect = center.getBoundingClientRect()
    if (rect && rect.height > 0) {
      const top = validHostChrome(rect.top)
      if (top > 0) return top
    }
  }
  const view = doc.defaultView
  const readStyle = typeof view?.getComputedStyle === 'function'
    ? (el) => view.getComputedStyle(el)
    : (typeof getComputedStyle === 'function' ? (el) => getComputedStyle(el) : null)
  if (readStyle) {
    const rootStyle = readStyle(root)
    const rootHasTitlebar = validHostChrome(parseCssPx(cssVar(rootStyle, '--dsh-windows-titlebar-height'))) > 0
      || validHostChrome(parseCssPx(cssVar(rootStyle, '--dsh-frame-chrome-top'))) > 0
    if (!rootHasTitlebar) {
      const probe = center ?? queryOne(doc, '.dshDesktopFrame,[class*="_frame"]') ?? doc.body
      if (probe && probe !== root) {
        const probeStyle = readStyle(probe)
        const fromVar = Math.max(
          validHostChrome(parseCssPx(cssVar(probeStyle, '--dsh-frame-chrome-top'))),
          validHostChrome(parseCssPx(cssVar(probeStyle, '--dsh-windows-titlebar-height'))),
        )
        if (fromVar > 0) return fromVar
      }
    }
  }
  if (isWin && typeof doc.querySelectorAll === 'function') {
    let best = 0
    for (const el of doc.querySelectorAll(HOST_TITLEBAR_SELECTOR)) {
      if (typeof el?.closest === 'function' && el.closest('.bt-leftcol,.bt-panel,.bt-pane,.bt-ui-dialog-mask')) continue
      if (typeof el?.getBoundingClientRect !== 'function') continue
      const rect = el.getBoundingClientRect()
      if (!rect || rect.width <= 0 || rect.height <= 0) continue
      if (rect.top <= 4) {
        const h = validHostChrome(rect.bottom)
        if (h > best) best = h
      }
    }
    if (best > 0) return best
  }
  return 0
}

export const isDshDrawerLayout = (column = typeof document === 'undefined' ? null : queryOne(document, '[class*="_sidebarCol"]')) => {
  if (typeof document === 'undefined') return false
  if (getAttr(document.documentElement, 'data-dsh-app-layout') === 'drawer') return true
  if (column) return typeof column.closest === 'function' && Boolean(column.closest('[data-sidebar-drawer]'))
  return Boolean(queryOne(document, '[data-sidebar-drawer]'))
}

// True only when DSH Web's narrow overlay drawer is actively open (e.g. clicking
// "Back to DS Bot" from inside it in Classic Agent mode), excluding mobile shells
// that own layout via :root[data-dsh-app-layout="drawer"].
export const hasOpenDshDrawer = () => {
  if (typeof document === 'undefined') return false
  if (getAttr(document.documentElement, 'data-dsh-app-layout') === 'drawer') return false
  return Boolean(queryOne(document, '[data-sidebar-drawer]:not([data-sidebar-collapsed])'))
}

export const sidebarTrackWidth = (column = typeof document === 'undefined' ? null : queryOne(document, '[class*="_sidebarCol"]')) => {
  if (!column) return null
  // Desktop's inner icon rail can stay 56px wide while the grid track changes.
  const track = (typeof column.closest === 'function' ? column.closest(DESKTOP_SIDEBAR_SURFACE) : null) ?? column
  const position = typeof getComputedStyle === 'function' ? getComputedStyle(track)?.position ?? '' : ''
  // A drawer overlays the grid; its visible strip does not reserve a track.
  if (position === 'absolute' || position === 'fixed') return 0
  return typeof track.getBoundingClientRect === 'function' ? trackRoom(track.getBoundingClientRect()) : null
}

// The shell frame marks itself [data-sidebar-collapsed]; null when no collapsible
// desktop sidebar column exists (absent column or mobile/drawer layout).
export const dshCollapsed = (column = typeof document === 'undefined' ? null : queryOne(document, '[class*="_sidebarCol"]')) => {
  if (typeof document === 'undefined') return null
  if (!column || isDshDrawerLayout(column)) return null
  return typeof column.closest === 'function' && Boolean(column.closest('[data-sidebar-collapsed]'))
}

// The track the collapsed shell sidebar keeps: nothing under a frameless window
// (Windows title bar, macOS desktop), its icon rail elsewhere.
export const collapsedTrackWidth = () =>
  typeof document !== 'undefined' && (hasAttr(document.documentElement, 'data-windows-titlebar') || document.documentElement?.dataset?.platform === 'darwin') ? 0 : 56

// Feeds the frame source the geometry the layout rules read: viewport, the
// shell sidebar's collapsed track width, and its collapsed flag. A resize or a
// sidebar slide does not always come with a window event, so the track width
// comes off a ResizeObserver and the flag off a MutationObserver.
const COLUMNS = `[class*="_sidebarCol"],${HOST_CENTER_SELECTOR},${DESKTOP_SIDEBAR_SURFACE}`

export function installFrameWatch(frame) {
  const offCollapsed = registerHostCollapsed(() => dshCollapsed())
  let collapsedWidth = collapsedTrackWidth()
  let lastHostChrome = -1
  let raf = 0
  const watched = new Set()
  let sidebarColumn = null
  let scanned = false
  let added = false
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => schedule()) : null
  const syncHostChrome = () => {
    const next = hostChromeTop(document)
    if (next === lastHostChrome) return
    lastHostChrome = next
    const style = document.documentElement?.style
    if (!style) return
    if (next > 0) {
      if (typeof style.setProperty === 'function') style.setProperty('--bt-host-chrome-top', `${next}px`)
    } else if (typeof style.removeProperty === 'function') {
      style.removeProperty('--bt-host-chrome-top')
    }
  }
  const read = () => {
    syncHostChrome()
    // While the shell slides its sidebar (data-animating on the frame) the
    // track reports in-between widths: keep the last settled ones. The viewport
    // and the collapsed flag still update; the observer refires when the flag
    // clears, so the settled width lands then.
    const column = sidebarColumn?.isConnected ? sidebarColumn : (sidebarColumn = queryOne(document, '[class*="_sidebarCol"]'))
    const drawerLayout = isDshDrawerLayout(column)
    const hasDesktopSidebar = column !== null && !drawerLayout
    const animating = hasDesktopSidebar && typeof column.closest === 'function' && column.closest('[data-animating]') != null
    const width = animating ? null : (hasDesktopSidebar ? sidebarTrackWidth(column) : null)
    const collapsed = hasDesktopSidebar ? (typeof column.closest === 'function' && Boolean(column.closest('[data-sidebar-collapsed]'))) : null
    collapsedWidth = nextCollapsedWidth({ measured: width, collapsed, animating, last: collapsedWidth })
    frame.set((state) => {
      const next = {
        ...state,
        viewport: window.innerWidth,
        collapsedWidth,
        collapsed,
        hasDesktopSidebar,
        drawerLayout,
      }
      return state.viewport === next.viewport
        && state.collapsedWidth === next.collapsedWidth
        && state.collapsed === next.collapsed
        && state.hasDesktopSidebar === next.hasDesktopSidebar
        && state.drawerLayout === next.drawerLayout
        ? state
        : next
    })
  }
  // Scanning a long chat's DOM for the columns costs more than the read, so the
  // scan runs once on mount, when a watched column disconnects, or when a
  // mutation added a matching column (even when the shell only mounts 0 or 1).
  const measure = () => {
    let scan = !scanned || added
    added = false
    for (const column of watched) {
      if (!column.isConnected) {
        watched.delete(column)
        observer?.unobserve(column)
        if (column === sidebarColumn) sidebarColumn = null
        scan = true
      }
    }
    if (scan && typeof document.querySelectorAll === 'function') {
      scanned = true
      for (const column of document.querySelectorAll(COLUMNS)) {
        if (!watched.has(column)) { watched.add(column); observer?.observe(column) }
        if (typeof column.matches === 'function' && column.matches('[class*="_centerCol"]') && !hasAttr(column, 'data-bt-center')) {
          if (typeof column.setAttribute === 'function') column.setAttribute('data-bt-center', '')
        }
        if (!sidebarColumn?.isConnected && typeof column.matches === 'function' && column.matches('[class*="_sidebarCol"]')) sidebarColumn = column
      }
    }
    read()
  }
  const schedule = () => {
    if (raf === 0 && typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(() => { raf = 0; measure() })
  }
  const addsColumn = (record) => [...(record.addedNodes ?? [])].some(node => node?.nodeType === 1 && ((typeof node.matches === 'function' && node.matches(COLUMNS)) || queryOne(node, COLUMNS) !== null))
  const relevant = (records) => {
    let hit = false
    for (const record of records) {
      if (record.type === 'attributes') { hit = true; continue }
      const target = record.target
      if (target?.nodeType === 1 && typeof target.closest === 'function' && target.closest('[data-chat-flow],[data-composer-card]')) continue
      hit = true
      if (!added && addsColumn(record)) added = true
    }
    return hit
  }
  measure()
  const mutations = typeof MutationObserver === 'function' ? new MutationObserver((records) => { if (relevant(records)) schedule() }) : null
  if (mutations && document.documentElement) {
    mutations.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-sidebar-collapsed', 'data-animating', 'data-sidebar-drawer', 'data-dsh-app-layout', 'data-fullscreen', 'data-windows-titlebar', 'data-desktop-platform', 'data-bt-os'] })
  }
  window.addEventListener?.('resize', schedule)
  const wco = window.navigator?.windowControlsOverlay
  wco?.addEventListener?.('geometrychange', schedule)
  return () => {
    offCollapsed()
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    mutations?.disconnect()
    observer?.disconnect()
    window.removeEventListener?.('resize', schedule)
    wco?.removeEventListener?.('geometrychange', schedule)
    const style = document.documentElement?.style
    if (typeof style?.removeProperty === 'function') style.removeProperty('--bt-host-chrome-top')
  }
}
