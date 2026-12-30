// Side Apps: the unified registry for the single right-hand sidebar (`BotPanel`).
// Built-in views (details, browser, side chat, workspace, Canvas, Reader) and future
// plugin-provided Side Apps all register through one contract here so the strip,
// width rules, layout minimums and view dispatch share a single source of truth.
// Design: docs/plans/2026-11-25-side-app-workbench.md. Everything here is pure.
import {
  _sideAppRegistry as registry,
  _syncSideApps as sync,
  FILE_TABS_MAX,
  MODES,
  PANEL_MINIMUMS,
  SIDE_APPS,
  closeFileTab,
  fileOf,
  fileTabKey,
  getSideApp,
  isFileApp,
  isSideApp,
  modeOf,
  openFileTab,
  panelMinWidthOf,
  parseDescriptor,
  persistAll,
  persistTabs,
  reopenBody,
  restoreAll,
  restoreTabs,
  setTabMode,
  tabFromDescriptor,
} from './side-apps-core.js'

export {
  FILE_TABS_MAX,
  MODES,
  PANEL_MINIMUMS,
  SIDE_APPS,
  closeFileTab,
  fileOf,
  fileTabKey,
  getSideApp,
  isFileApp,
  isSideApp,
  modeOf,
  openFileTab,
  panelMinWidthOf,
  parseDescriptor,
  persistAll,
  persistTabs,
  reopenBody,
  restoreAll,
  restoreTabs,
  setTabMode,
  tabFromDescriptor,
}

// The window keeps this many chat columns' worth of room: the panel never takes it.
export const SIDE_MIN_CHAT = 420
export const SOURCE_SHOW_MAX = 512 * 1024

const normWidth = (w) => {
  const min = Number.isFinite(w?.min) && w.min >= 240 ? Math.round(w.min) : 360
  const max = w?.max === null ? null : (Number.isFinite(w?.max) && w.max >= min ? Math.round(w.max) : null)
  const raw = Number.isFinite(w?.initial) ? Math.round(w.initial) : Math.max(min, 480)
  return { min, initial: max === null ? Math.max(min, raw) : Math.max(min, Math.min(max, raw)), max }
}

const listeners = new Set()
let version = 0

const notify = () => { version += 1; sync(); for (const fn of [...listeners]) fn() }

export const subscribeSideApps = (fn) => {
  if (typeof fn !== 'function') return () => {}
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export const sideAppsVersion = () => version

export function registerSideApp(spec) {
  const id = typeof spec?.id === 'string' ? spec.id.trim() : ''
  if (!id) throw new Error('Side App id must be non-empty')
  if (registry.get(id)?.source === 'builtin') throw new Error(`Cannot overwrite built-in Side App "${id}"`)
  const entry = {
    id, order: Number.isFinite(spec.order) ? spec.order : 100, width: normWidth(spec.width), files: spec.files === true,
    source: spec.source === 'builtin' ? 'builtin' : 'plugin',
  }
  if (Array.isArray(spec.extensions)) entry.extensions = spec.extensions.map(e => String(e).toLowerCase())
  if (typeof spec.title === 'string' && spec.title) entry.title = spec.title
  if (spec.icon !== undefined) entry.icon = spec.icon
  if (spec.label !== undefined) entry.label = spec.label
  if (typeof spec.render === 'function') entry.render = spec.render
  if (typeof spec.onOpen === 'function') entry.onOpen = spec.onOpen
  if (typeof spec.pluginId === 'string' && spec.pluginId) entry.pluginId = spec.pluginId
  if (spec.teamOnly === true) entry.teamOnly = true
  registry.set(id, entry)
  notify()
  let active = true
  return () => {
    if (!active) return
    active = false
    if (registry.get(id) === entry) { registry.delete(id); notify() }
  }
}

export function attachSideAppView(id, bindings) {
  const cur = registry.get(id)
  if (!cur || !bindings || typeof bindings !== 'object') return undefined
  const next = { ...cur }
  if (bindings.icon !== undefined) next.icon = bindings.icon
  if (bindings.label !== undefined) next.label = bindings.label
  if (typeof bindings.render === 'function') next.render = bindings.render
  registry.set(id, next)
  notify()
  return next
}

export const listSideApps = () => [...registry.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
export const isSideAppAvailable = (app, { hasSubjectDetails = true } = {}) => Boolean(app && (!app.teamOnly || hasSubjectDetails))
export const menuSideApps = (options) => listSideApps().filter(app => (app.source === 'plugin' || app.menu === true) && !app.files && typeof app.render === 'function' && isSideAppAvailable(app, options))
export function fileAppForPath(filePath) {
  const ext = /[^./\\](\.[^./\\]+)$/.exec(String(filePath ?? '').trim().toLowerCase())?.[1]
  return ext ? listSideApps().find(app => app.files && app.extensions?.includes(ext)) : undefined
}
export const defaultWidthOf = view => getSideApp(view)?.width.initial ?? 320

/**
 * The width range of an App in a window whose panel-and-chat room is `room`.
 * @returns {[number, number]} the low and high bound; high never drops below low
 */
export function widthRangeOf(view, room) {
  const { min, max } = (getSideApp(view) ?? registry.get('details')).width
  const fits = room - SIDE_MIN_CHAT
  return [min, Math.max(min, max === null ? fits : Math.min(max, fits))]
}
export const clampWidth = (width, [low, high]) => Math.round(Math.max(low, Math.min(width, high)))

// The first line of an open tool's result is its descriptor as JSON.
export function descriptorFromResult(text) {
  const first = String(text ?? '').split('\n', 1)[0]
  if (!first.startsWith('{')) return undefined
  try { return parseDescriptor(JSON.parse(first)) } catch { return undefined }
}

/** The shortest label that tells same-named files apart: the name, else parent/name. */
export function tabLabels(tabs) {
  const name = path => path.split('/').pop()
  const counts = new Map()
  for (const tab of tabs) counts.set(name(tab.displayPath), (counts.get(name(tab.displayPath)) ?? 0) + 1)
  return new Map(tabs.map((tab) => {
    const parts = tab.displayPath.split('/')
    const own = parts.pop()
    return [tab.key, counts.get(own) > 1 && parts.length > 0 ? `${parts.at(-1)}/${own}` : own]
  }))
}
