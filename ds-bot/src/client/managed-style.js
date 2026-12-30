// Managed singleton stylesheets (per document) installed lazily on demand (e.g. Settings
// intent styles). Kept separate from style-install.js so desktop cold-start eager JS only
// pays for the tiny tail-ordering hook while lazy chunks own the management logic.
import { scaleCss } from './css-scale.js'
import { syncTailOrder, tailSheets } from './style-install.js'

const PLUGIN_ID = 'ds-bot'
const managedDocs = new WeakMap()

/**
 * Installs or refreshes a ds-bot-owned singleton stylesheet in `document.head`.
 * Fast-paths when the cached node is already connected with up-to-date text, re-attaches
 * if detached, updates `textContent` on plugin upgrade, and participates in `disposeManagedStyles`.
 */
export function ensureManagedStyle(text, tag, { afterLazy = false } = {}) {
  if (typeof document === 'undefined' || !document.head) return null
  let map = managedDocs.get(document)
  if (!map) {
    map = new Map()
    managedDocs.set(document, map)
  }
  let entry = map.get(tag)
  if (entry && entry.raw === text && entry.afterLazy === afterLazy && entry.style.isConnected) {
    return entry.style
  }
  const scaled = entry && entry.raw === text ? entry.scaled : scaleCss(text)
  const isNew = !entry
  const wasAfterLazy = Boolean(entry?.afterLazy)
  if (!entry) {
    let style = null
    for (const node of document.head.querySelectorAll(`style[data-plugin="${PLUGIN_ID}"]`)) {
      if (node.dataset?.dshBot === tag) { style = node; break }
    }
    if (!style) {
      style = document.createElement('style')
      style.dataset.dshBot = tag
      style.dataset.plugin = PLUGIN_ID
    }
    entry = { style, raw: text, scaled, afterLazy }
    map.set(tag, entry)
  } else {
    entry.raw = text
    entry.scaled = scaled
    entry.afterLazy = afterLazy
  }
  if (afterLazy) tailSheets.add(entry.style)
  else tailSheets.delete(entry.style)
  if (entry.style.textContent !== scaled) entry.style.textContent = scaled
  if (!entry.style.isConnected) {
    document.head.appendChild(entry.style)
    syncTailOrder()
  } else if (afterLazy && (isNew || !wasAfterLazy)) {
    syncTailOrder()
  }
  return entry.style
}

export function disposeManagedStyles(doc = typeof document !== 'undefined' ? document : undefined) {
  if (!doc) return
  const map = managedDocs.get(doc)
  if (!map) return
  for (const entry of map.values()) {
    tailSheets.delete(entry.style)
    entry.style.remove()
  }
  map.clear()
}
