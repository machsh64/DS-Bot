// Cold-start core of the unified Side Apps registry & file-tab state.
// Split out of `side-apps.js` so cold-start store/actions/frame-layout only bundle
// lookup and tab persistence, leaving registration, width clamping, menu filtering,
// and label disambiguation in `side-apps.js` for on-demand panel chunks.
export const FILE_TABS_MAX = 8
export const NEW_WORKER = 'new'

const builtin = (id, order, min, initial, max, extra) => [id, { id, order, width: { min, initial, max }, files: false, source: 'builtin', ...extra }]

export const _sideAppRegistry = new Map([
  builtin('details', 0, 320, 320, 520),
  builtin('browser', 1, 360, 520, null),
  builtin('side', 2, 320, 320, 520),
  builtin('worker', 3, 320, 320, 520),
  builtin('workspace', 4, 360, 440, null),
  builtin('canvas', 5, 400, 520, null, { title: 'Canvas', files: true, extensions: ['.html', '.htm'] }),
  builtin('reader', 6, 360, 520, 720, { title: 'Reader', files: true, extensions: ['.md', '.markdown', '.mdx'] }),
])

export const SIDE_APPS = {}
export const PANEL_MINIMUMS = {}

export const _syncSideApps = () => {
  for (const k of Object.keys(SIDE_APPS)) if (!_sideAppRegistry.has(k)) { delete SIDE_APPS[k]; delete PANEL_MINIMUMS[k] }
  for (const [id, e] of _sideAppRegistry) { SIDE_APPS[id] = e; PANEL_MINIMUMS[id] = e.width.min }
}
_syncSideApps()

export const getSideApp = id => (typeof id === 'string' ? _sideAppRegistry.get(id) : undefined)
export const isSideApp = id => typeof id === 'string' && _sideAppRegistry.has(id)
export const isFileApp = id => getSideApp(id)?.files === true
export const panelMinWidthOf = view => getSideApp(view)?.width.min ?? 320

// ---- file tabs ------------------------------------------------------------------

// A file tab names a file by what the host signed (app, workspace tag, path), never by
// an absolute path: the key is only an identity, not a credential.
export const fileTabKey = (app, workspaceTag, displayPath) => `${app}\u0000${workspaceTag}\u0000${displayPath}`

export const MODES = ['preview', 'source', 'diff']
export const modeOf = value => (MODES.includes(value) ? value : 'preview')

/** A card or tool-result descriptor, validated; undefined for anything else. */
export function parseDescriptor(value) {
  if (value === null || typeof value !== 'object') return undefined
  if (value.v !== 1 || !isFileApp(value.app)) return undefined
  if (typeof value.workspaceTag !== 'string' || value.workspaceTag === '') return undefined
  if (typeof value.displayPath !== 'string' || value.displayPath === '') return undefined
  const sessionId = typeof value.sessionId === 'string' && value.sessionId !== '' ? value.sessionId : undefined
  return {
    v: 1, app: value.app, workspaceTag: value.workspaceTag, displayPath: value.displayPath,
    ...(sessionId ? { sessionId } : {}),
    ...(MODES.includes(value.tab) ? { tab: value.tab } : {}),
  }
}

// `asked` is whether the card or tool named a view: an open that names none leaves an
// open tab where it is, one that names `preview` too is a request to go back to it.
export const tabFromDescriptor = (descriptor, sessionId) => ({
  key: fileTabKey(descriptor.app, descriptor.workspaceTag, descriptor.displayPath),
  app: descriptor.app,
  workspaceTag: descriptor.workspaceTag,
  displayPath: descriptor.displayPath,
  sessionId: descriptor.sessionId ?? sessionId,
  mode: modeOf(descriptor.tab),
  asked: MODES.includes(descriptor.tab),
})

/** The file descriptor the host endpoints take, from a tab. */
export const fileOf = tab => ({ app: tab.app, displayPath: tab.displayPath, workspaceTag: tab.workspaceTag })

/** What `side-app-open` is asked when a card is reopened: the card's own conversation and file. */
export const reopenBody = tab => ({ app: tab.app, sessionId: tab.sessionId, file: fileOf(tab) })

/**
 * Open or focus a tab. An open tab is focused and keeps its own mode unless the
 * descriptor names one. A full strip refuses instead of dropping a tab that may hold
 * an unreviewed diff.
 * @returns {{tabs: object[], active: string|null, full: boolean}}
 */
export function openFileTab(tabs, tab) {
  const at = tabs.findIndex(item => item.key === tab.key)
  const stored = ({ asked: _asked, ...rest }) => rest
  if (at >= 0) {
    const asked = tab.asked === true || tab.mode !== 'preview'
    const next = tabs.map((item, index) => (index === at ? { ...item, sessionId: tab.sessionId ?? item.sessionId, ...(asked ? { mode: tab.mode } : {}) } : item))
    return { tabs: next, active: tab.key, full: false }
  }
  if (tabs.length >= FILE_TABS_MAX) return { tabs, active: null, full: true }
  return { tabs: [...tabs, stored(tab)], active: tab.key, full: false }
}

export const closeFileTab = (tabs, key) => tabs.filter(item => item.key !== key)
export const setTabMode = (tabs, key, mode) => tabs.map(item => (item.key === key ? { ...item, mode: modeOf(mode) } : item))

// What storage keeps of a subject's tabs: identity and mode, never text or addresses.
export const persistTabs = tabs => tabs.map(({ key, app, workspaceTag, displayPath, sessionId, mode }) => ({ key, app, workspaceTag, displayPath, sessionId, mode }))
export function restoreTabs(value) {
  if (!Array.isArray(value)) return []
  const tabs = []
  for (const item of value) {
    const descriptor = parseDescriptor({ v: 1, ...item, tab: item?.mode })
    if (descriptor === undefined) continue
    const tab = tabFromDescriptor(descriptor, typeof item.sessionId === 'string' ? item.sessionId : undefined)
    if (tab.sessionId === undefined || tabs.some(known => known.key === tab.key)) continue
    tabs.push(tab)
    if (tabs.length >= FILE_TABS_MAX) break
  }
  return tabs
}

/** Every subject's tabs as storage keeps them, and back (a damaged entry is skipped). */
export const persistAll = all => Object.fromEntries(Object.entries(all ?? {}).filter(([, tabs]) => tabs.length > 0).map(([subject, tabs]) => [subject, persistTabs(tabs)]))
export function restoreAll(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const all = {}
  for (const [subject, tabs] of Object.entries(value)) {
    const restored = restoreTabs(tabs)
    if (restored.length > 0) all[subject] = restored
  }
  return all
}
