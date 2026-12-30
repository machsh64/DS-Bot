import { createViewT, english, uiEn, uiZh } from '../deep-view/react.js'
import { inReaderScript, language, t } from './i18n.js'

// ds-bot's dictionary first, then the engine's own copy, so a card never falls back to
// English or a raw key for wording only the engine knows.
export const engineT = (key, params) => {
  const en = uiEn[key]
  if (en !== undefined) {
    const translated = t(en, params)
    if (translated !== english(en, params)) return translated
  }
  const active = language() || globalThis.document?.documentElement?.lang
  const zh = /^zh\b/i.test(active) ? uiZh[key] : undefined
  return english(zh === undefined ? en ?? key : inReaderScript(zh, active), params)
}

const engineViewT = createViewT(engineT)

// Submit keeps ds-bot's wording.
export const viewT = (key, params) => {
  if (key === 'Send') return t('Send to Bot')
  const translated = t(key, params)
  if (translated !== english(key, params)) return translated
  return uiEn[key] === undefined ? engineViewT(key, params) : engineT(key, params)
}
