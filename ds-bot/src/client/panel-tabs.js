// The right panel's tabs as one list. Every kind of page (browser, side chat, workspace,
// file app, plugin app) is one entry in KINDS that turns its own state into tabs of the
// same shape; the strip knows nothing about kinds. Order, reordering, "go back to the tab
// used before" and the tab menu then work for each kind without code of its own.
//
// A tab: { key, attr: [name, value], label, title, icon | favicon, closable, closeLabel,
//          select(), close(), bulk, collapses }
//   bulk      false keeps it out of "Close others" (closing deletes something for good)
//   collapses it was opened over a closed panel: closing it closes the panel again
import { t } from './i18n.js'
import { FileIcon, SideIcon } from './icons.js'
import { getSideApp, isFileApp, tabLabels } from './side-apps.js'
import { STORAGE } from './storage.js'

export const DETAILS_KEY = 'details'

const EMPTY_PAGE = { url: '', title: '', favicon: null }
const isBlankUrl = url => !url || url === 'about:blank' || String(url).startsWith('about:blank#')
export const visibleUrl = url => (isBlankUrl(url) ? '' : String(url))
export const shortAddress = url => visibleUrl(url).replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '')
const pageLabel = page => page.title || shortAddress(page.url) || t('New tab')
// A side chat tab names itself after its first question.
const sideTitle = chat => chat?.entries?.[0]?.question?.trim() || t('Side chat')
const appLabel = (app, subject) => (typeof app.label === 'function' ? app.label({ subject }) : (app.title ?? app.label ?? app.id))

const KINDS = {
  browser: ({ ids = [], pages = {}, browserId, actions, onView }) => ids.map((id) => {
    const page = pages[id] ?? EMPTY_PAGE
    return {
      key: `browser:${id}`, attr: ['data-tab', id], label: pageLabel(page), title: visibleUrl(page.url) || t('New tab'), favicon: page.favicon ?? null,
      select: () => { actions.browserActivate(browserId, id); onView('browser') },
      close: () => { void actions.browserCloseTab(browserId, id) },
    }
  }),
  side: ({ sides = [], subject, actions }) => sides.map(chat => ({
    key: `side:${chat.id}`, attr: ['data-side', chat.id], label: sideTitle(chat), icon: SideIcon, closeLabel: t('Close side chat'), bulk: false,
    select: () => actions.openSideChat(subject, chat.id),
    close: () => { void actions.closeSideChat(chat.id) },
  })),
  worker: ({ workers = [], subject, actions }) => workers.map(tab => ({
    key: `worker:${tab.id}`, attr: ['data-worker', tab.id], label: tab.title, title: tab.title, workerTone: tab.tone,
    select: () => actions.openWorker(subject, tab),
    close: () => actions.closeWorker(subject, tab.id),
  })),
  workspace: ({ workspace, view, onView }) => (workspace?.tabs ?? []).map(tab => ({
    key: `ws:${tab.id}`, attr: ['data-ws-tab', tab.id], label: tab.label, title: tab.title, icon: tab.icon, closable: tab.closable !== false, collapses: tab.collapses === true,
    select: () => { if (view !== 'workspace') onView('workspace'); workspace.onSelect?.(tab.id) },
    close: () => { workspace.onCloseTab?.(tab.id) },
  })),
  file: ({ files = [], subject, actions }) => {
    const labels = tabLabels(files)
    return files.map(file => ({
      key: `file:${file.key}`, attr: ['data-file', file.key], label: labels.get(file.key) ?? file.displayPath, title: file.displayPath, icon: getSideApp(file.app)?.icon ?? FileIcon, closeLabel: t('Close file tab'),
      select: () => actions.activateSideApp(subject, file.key),
      close: () => { actions.closeSideAppTab(subject, file.key) },
    }))
  },
  app: ({ apps = [], subject, onView, onCloseSideApp }) => apps.map(app => ({
    key: `app:${app.id}`, attr: ['data-side-app', app.id], label: appLabel(app, subject), icon: typeof app.icon === 'function' ? app.icon : FileIcon,
    select: () => onView(app.id),
    close: () => onCloseSideApp?.(app.id),
  })),
}

/** Every open tab, kind after kind; `arrange` puts them in the order they were opened. */
export const listPanelTabs = source => Object.values(KINDS).flatMap(list => list(source))
  .map(tab => ({ closable: true, collapses: false, bulk: true, closeLabel: t('Close tab'), ...tab, title: tab.title ?? tab.label }))

/** The key of the tab the panel shows, `details` for the Bot's own page. */
export function activeTabKey({ view, active, side, worker, workspace, fileKey }) {
  if (view === 'details') return DETAILS_KEY
  if (view === 'browser') return `browser:${active}`
  if (view === 'side') return `side:${side}`
  if (view === 'worker') return `worker:${worker}`
  if (view === 'workspace') return `ws:${workspace?.active}`
  return isFileApp(view) ? `file:${fileKey}` : `app:${view}`
}

/** The saved order with keys it does not know yet at the end; keys not open now keep their place. */
export function mergeOrder(order, keys) {
  const fresh = keys.filter(key => !order.includes(key))
  return fresh.length > 0 ? [...order, ...fresh] : order
}

export function arrange(tabs, order) {
  const at = new Map(order.map((key, index) => [key, index]))
  return [...tabs].sort((a, b) => (at.get(a.key) ?? Infinity) - (at.get(b.key) ?? Infinity) || 0)
}

/** `key` moved to where `target` stands among the open keys; closed ones stay where they were. */
export function moveKey(order, key, target) {
  const from = order.indexOf(key)
  const to = order.indexOf(target)
  if (from < 0 || to < 0 || from === to) return order
  const next = order.filter(item => item !== key)
  next.splice(to, 0, key)
  return next
}

/** Where closing `key` leads: the open tab used last before it, else its neighbour. */
export function tabAfterClose(tabs, trail, key, hasDetails = true, prevKeys = null) {
  const open = new Set(tabs.map(tab => tab.key))
  if (hasDetails) open.add(DETAILS_KEY)
  open.delete(key)
  const used = trail.findLast(item => open.has(item))
  if (used !== undefined) return used
  const index = tabs.findIndex(tab => tab.key === key)
  if (index >= 0) return tabs[index + 1]?.key ?? tabs[index - 1]?.key ?? (hasDetails ? DETAILS_KEY : null)
  if (Array.isArray(prevKeys)) {
    const prevIndex = prevKeys.indexOf(key)
    if (prevIndex >= 0) {
      for (let i = prevIndex + 1; i < prevKeys.length; i += 1) {
        if (open.has(prevKeys[i])) return prevKeys[i]
      }
      for (let i = prevIndex - 1; i >= 0; i -= 1) {
        if (open.has(prevKeys[i])) return prevKeys[i]
      }
    }
  }
  return tabs[0]?.key ?? (hasDetails ? DETAILS_KEY : null)
}

// Per Bot, group or session: the tab order (kept across restarts) and the trail of tabs
// used, latest last (this window only).
const trails = new Map()
export const trailOf = subject => trails.get(subject) ?? []
export function noteUsed(subject, key) {
  trails.set(subject, [...trailOf(subject).filter(item => item !== key), key])
}
export function forgetTab(subject, key) {
  trails.set(subject, trailOf(subject).filter(item => item !== key))
  const order = orderOf(subject)
  if (order.includes(key)) saveOrder(subject, order.filter(item => item !== key))
}
export function replaceTab(subject, oldKey, newKey) {
  trails.set(subject, [...trailOf(subject).filter(item => item !== oldKey && item !== newKey), newKey])
  const order = orderOf(subject)
  const next = order.includes(oldKey)
    ? order.filter(item => item !== newKey).map(item => (item === oldKey ? newKey : item))
    : mergeOrder(order, [newKey])
  if (next !== order) saveOrder(subject, next)
}

let orders = null
const readOrders = () => {
  if (orders !== null) return orders
  orders = Object.create(null)
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE.panelTabs) ?? 'null')
    for (const [subject, keys] of Object.entries(saved ?? {})) {
      if (Array.isArray(keys)) orders[subject] = keys.filter(key => typeof key === 'string')
    }
  } catch { /* storage unavailable or damaged: tabs fall back to opening order */ }
  return orders
}
const NO_ORDER = Object.freeze([])
const MAX_STORED_SUBJECTS = 40
const MAX_KEYS_PER_SUBJECT = 64
export const orderOf = subject => readOrders()[subject] ?? NO_ORDER
export function saveOrder(subject, order) {
  const map = readOrders()
  const bounded = order.length > MAX_KEYS_PER_SUBJECT ? order.slice(-MAX_KEYS_PER_SUBJECT) : order
  delete map[subject]
  map[subject] = bounded
  const keys = Object.keys(map)
  while (keys.length > MAX_STORED_SUBJECTS) delete map[keys.shift()]
  try { globalThis.localStorage?.setItem(STORAGE.panelTabs, JSON.stringify(map)) } catch { /* storage unavailable */ }
}
