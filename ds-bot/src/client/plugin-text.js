// A plugin of the catalog in words, and which ones the user sees: shared by the Plugins page
// and the Settings input, which names plugins without loading that page.
import { isBlockedEngineBundle } from '../shared/engine-bundles.js'
import { language } from './i18n.js'

const RESERVED_CUA_BUNDLE = '@deepseek-ai/dsh-cua-bundle'

export function isUnsupportedPlatform(plugin) {
  return Boolean(plugin?.unsupportedPlatform || plugin?.error === 'unsupported-platform')
}

export function pluginPackageName(plugin) {
  return String(plugin?.packageName ?? (String(plugin?.id ?? '').startsWith('dsh:') ? String(plugin.id).slice(4) : '')).trim()
}

export function isReservedCuaPlugin(plugin) {
  return pluginPackageName(plugin) === RESERVED_CUA_BUNDLE
}

function isHiddenEngineBundle(plugin, { ownWindow = false } = {}) {
  if (plugin.slot) return false
  const pkg = pluginPackageName(plugin)
  // DS Bot owns Computer use under Settings → Tools → Computer use; never surface
  // DSH's PTC-only CUA bundle inside Bot Plugins or Settings intent search (preserve
  // any legacy user-saved custom entry so it remains reachable to remove).
  if (pkg === RESERVED_CUA_BUNDLE && !plugin.custom) return true
  if (plugin.sourceId === 'installed' && !plugin.installed && !plugin.enabled) {
    if (!plugin.error || isUnsupportedPlatform(plugin)) return true
  }
  if (!pkg) return false
  return isBlockedEngineBundle(pkg, { desktop: ownWindow, enabled: Boolean(plugin.enabled || plugin.active || (plugin.installed && plugin.error)) })
}

export function pluginText(plugin, field) {
  const lang = String(language?.() ?? 'en').toLowerCase()
  const locales = plugin.locales
  if (locales && typeof locales === 'object') {
    const exact = locales[lang]?.[field]
    if (exact) return exact
    const base = lang.split('-')[0]
    const primary = locales[base]?.[field]
    if (primary) return primary
  }
  return plugin[field] ?? ''
}

/** The catalog without the engine's own bundles and the read-only stand-in. */
export const shownPlugins = (view, { ownWindow = false } = {}) => (view?.plugins ?? []).filter(plugin => !isHiddenEngineBundle(plugin, { ownWindow }))
