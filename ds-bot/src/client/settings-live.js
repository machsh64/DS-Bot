// Settings under the input (docs/plans/2026-12-18-settings-intent.md): what has no small
// control of its own is not a link to a page but the page's own row, alive in the window.
// One setting shows its row alone; a page, a Bot or a group opens in place, and whatever it
// leads to opens there too.
import { createElement as h, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BotAvatar, RoomAvatar } from './mark.js'
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from './icons.js'
import { t } from './i18n.js'
import { PageBoundary, settingsPage, settingsRoute, settingsRoutePage } from './settings-part.js'

// A row that a switch above it hides, or that the engine draws, is found by what stands for it.
const STAND_INS = {
  'enter-while-running': '[data-item="composer-enter"]',
  'color-mode': '[data-item="appearance"]',
  'svc-voice': '[data-setting="svc-tts"]',
  'cloud-sign-in': '.bt-dsh-section',
  ...Object.fromEntries(['ws-results-per-search', 'ws-rate-limit', 'ws-send-original', 'ws-search-billing'].map(id => [id, '[data-setting="ws-search-provider"]'])),
  'ws-fetch-billing': '[data-setting="ws-fetch-provider"]',
}
const quoted = text => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
  ? CSS.escape(text)
  // eslint-disable-next-line no-control-regex
  : text.replace(/[\0-\x1f\x7f"\\]/g, ch => `\\${ch.codePointAt(0).toString(16)} `))
/** The first selector that finds a setting on its page, or undefined while it is not there. */
export function settingSelector(box, settingId) {
  const raw = String(settingId ?? '')
  if (!box || raw === '') return undefined
  const selectors = ['data-setting', 'data-item', 'data-diagnostic-item'].map(name => `[${name}="${quoted(raw)}"]`)
  return [...selectors, STAND_INS[raw]].filter(Boolean).find((selector) => {
    try { return box.querySelector?.(selector) != null } catch { return false }
  })
}

// A page whose row never comes (it needs something this computer does not have) is shown whole.
const GIVE_UP_MS = 2_500

/**
 * The window's rows as the user meets them: the settings of one page share one live copy of
 * it, and a page that is open in full leaves no row of its own beside it.
 * @param {{ id: string, hit?: any }[]} rows
 * @param {{ controls: Map<string, any>, places: Map<string, any>, homes?: Map<string, any> }} catalog
 * @returns {{ key: string, kind: 'control' | 'settings' | 'thing' | 'page', row?: any, hit?: any, hits?: any[] }[]}
 */
export function liveBlocks(rows, catalog) {
  const blocks = []
  for (const row of rows) {
    if (catalog.controls.has(row.id)) { blocks.push({ key: row.id, kind: 'control', row }); continue }
    const hit = row.hit ?? catalog.places.get(row.id)
    if (!hit) continue
    if (hit.settingId) {
      const key = `settings:${hit.page}:${hit.target ?? ''}`
      const block = blocks.find(one => one.key === key)
      if (block) block.hits.push(hit)
      else blocks.push({ key, kind: 'settings', hits: [hit] })
    } else if (hit.only) blocks.push({ key: row.id, kind: 'thing', hit })
    else blocks.push({ key: row.id, kind: 'page', hit })
  }
  return blocks
}

// The actions that open one settings page by name.
const DOORS = { openModels: 'models', openPlugins: 'plugins', openConnectors: 'connectors' }

// What a page needs to run here: its own errors, and links that open in place.
function useLive({ env, start }) {
  const [trail, setTrail] = useState([start])
  const [error, setError] = useState('')
  const pluginsView = useRef(env.plugins ?? null)
  const connectorStateRef = useRef({ nav: null, scrollTop: null })
  const at = trail.at(-1)
  const go = useCallback((page, id = null) => setTrail((list) => {
    // Back to a place already on the way there, rather than the same place twice.
    const back = list.findIndex(one => one.page === page && (one.id ?? null) === id)
    return back >= 0 ? list.slice(0, back + 1) : [...list, { page, id }]
  }), [])
  const actions = useMemo(() => new Proxy(env.actions, {
    get: (target, key) => (key === 'openSettings' ? go : DOORS[key] && target[key] ? id => go(DOORS[key], typeof id === 'string' ? id : null) : target[key]),
  }), [env.actions, go])
  const run = useCallback(promise => Promise.resolve(promise)
    .then(() => { setError(''); return true })
    .catch((failure) => { setError(failure?.message ?? String(failure)); return false }), [])
  return {
    at, moved: trail.length > 1, back: () => { setError(''); setTrail(list => list.slice(0, -1)) },
    env: { ...env, actions, run, pluginsView, connectorStateRef, jump: trail.length },
    error: error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
  }
}

function Trail({ live, title }) {
  return live.moved ? h('button', { type: 'button', className: 'bt-live-back', onClick: live.back }, h(ChevronLeftIcon), title) : null
}

function LivePage({ live, only = null }) {
  const { roster, actions, dsh } = live.env
  const { page, id = null } = live.at
  if (only !== null && !live.moved) return settingsPage(page, id, { ...live.env, only })
  return settingsRoutePage(settingsRoute({ page, id, roster, actions, dsh }), live.env)
}

// What a page says about what was just done there (an error, a new token shown once), as
// opposed to what one of its other parts says.
const SAID = ':is([role=alert],[role=status]):not(:is(.bt-set-section,.bt-set-card,[data-setting],[data-item]) *)'
/** Shows the rows alone: all that neither holds them, belongs to them nor speaks for the page steps aside. */
export const aloneStyle = (scope, found) => `[data-live="${scope}"]>.bt-live-page :not(:has(:is(${found}))):not(:is(${found},${SAID})):not(:is(${found},${SAID}) *){display:none}[data-live="${scope}"] :is(${found}):not(:is(${found})~*){border-top:0}`

/** The rows of some settings of one page, without the page around them. */
export function LiveSettings({ hits, env }) {
  const [first] = hits
  const start = useMemo(() => ({ page: first.page, id: first.target ?? null }), [first.page, first.target])
  const live = useLive({ env: { ...env, openAdvanced: Number(hits.some(hit => hit.expandAdvanced)), openMoreColors: Number(hits.some(hit => hit.expandColorsMore)) }, start })
  const scope = useId().replace(/[^\w-]/g, '')
  const box = useRef(null)
  const ids = hits.map(hit => hit.settingId)
  const [found, setFound] = useState('')
  const [late, setLate] = useState(false)
  useLayoutEffect(() => {
    const look = () => setFound([...new Set(ids.map(id => settingSelector(box.current, id)).filter(Boolean))].join(','))
    look()
    if (typeof MutationObserver !== 'function') return undefined
    const observer = new MutationObserver(look)
    observer.observe(box.current, { childList: true, subtree: true })
    const timer = setTimeout(() => setLate(true), GIVE_UP_MS)
    return () => { observer.disconnect(); clearTimeout(timer) }
  }, [ids.join(' ')])
  const alone = !live.moved && found !== ''
  return h('div', { className: 'bt-live', 'data-live': scope, 'data-moved': live.moved ? '' : undefined, 'data-wait': !live.moved && found === '' && !late ? '' : undefined, 'aria-busy': found === '' && !late ? true : undefined },
    alone ? h('style', null, aloneStyle(scope, found)) : null,
    h(Trail, { live, title: first.title }),
    live.error,
    h('div', { ref: box, className: 'bt-live-page', 'data-alone': alone ? '' : undefined }, h(PageBoundary, null, h(LivePage, { live }))),
    !live.moved && found === '' && !late ? h('div', { className: 'bt-live-wait' }, h('span', { className: 'bt-shimmer' }, hits.map(hit => hit.title).join(' · '))) : null)
}

/** One app, plugin or IM platform: its own row, with what it opens under it. */
export function LiveThing({ hit, env }) {
  const start = useMemo(() => ({ page: hit.page, id: hit.target ?? null }), [hit.page, hit.target])
  const live = useLive({ env, start })
  return h('div', { className: 'bt-live', 'data-moved': live.moved ? '' : undefined }, h(Trail, { live, title: hit.title }), live.error,
    h('div', { className: 'bt-live-page' }, h(PageBoundary, null, h(LivePage, { live, only: hit.only }))))
}

const face = (hit, roster) => (hit.kind === 'bot' ? h(BotAvatar, { bot: hit.bot, size: 22, badge: false, live: false })
  : hit.kind === 'room' ? h(RoomAvatar, { room: hit.room, roster, size: 22 }) : null)
const headText = hit => h('span', { className: 'bt-set-copy' }, h('span', null, hit.title), hit.meta && hit.meta !== hit.title ? h('span', { className: 'bt-set-hint' }, hit.meta) : null)

/** A whole page, a Bot or a group: one row that opens in place. */
export function LiveFold({ hit, env, open, onToggle }) {
  const start = useMemo(() => ({ page: hit.page, id: hit.target ?? hit.dshId ?? null }), [hit.page, hit.target, hit.dshId])
  const live = useLive({ env, start })
  return h('div', { className: 'bt-live', 'data-open': open ? '' : undefined },
    h('button', { type: 'button', className: 'bt-set-row bt-intent-row bt-live-head', 'aria-expanded': open, onClick: onToggle },
      face(hit, env.roster), headText(hit), h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': open || undefined }, h(ChevronDownIcon))),
    open ? h('div', { className: 'bt-live-body' }, h(Trail, { live, title: t('Back') }), live.error,
      h('div', { className: 'bt-live-page', 'data-page': live.at.page }, h(PageBoundary, { reset: `${live.at.page}:${live.at.id ?? ''}` }, h(LivePage, { live })))) : null)
}

/** With the pages open below, a whole page is a place to go. */
export function PlaceRow({ hit, roster, open }) {
  return h('button', { type: 'button', className: 'bt-set-row bt-intent-row bt-intent-place', onClick: () => open(hit) },
    face(hit, roster), headText(hit), h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))
}

export const SETTINGS_LIVE_CSS = `
.bt-live{display:flex;flex-direction:column;min-width:0}
.bt-live-page{display:flex;flex-direction:column;gap:24px;min-width:0;container-type:inline-size}
.bt-live>.bt-live-page{padding:4px 16px}
.bt-live>.bt-live-page:has(h3){padding-block:12px 4px}
.bt-live[data-moved]>.bt-live-page{padding:6px 16px 14px}
.bt-live:has(>.bt-live-page :is(.bt-plg-subview,.bt-app-sub))>.bt-live-page{padding:10px 16px 14px}
.bt-live:has(>.bt-live-page :is(.bt-plg-sub-head,.bt-app-sub-head))>.bt-live-back,.bt-live-body:has(>.bt-live-page :is(.bt-plg-sub-head,.bt-app-sub-head))>.bt-live-back{display:none}
.bt-live-page :is(.bt-app-grid,.bt-plg-grid):has(>:only-child){grid-template-columns:minmax(0,1fr)}
.bt-live[data-wait]>.bt-live-page{position:absolute;visibility:hidden;pointer-events:none}
.bt-live-wait{padding:14px 16px;font-size:13px;line-height:18px}
.bt-live-back{align-self:flex-start;display:inline-flex;align-items:center;gap:4px;margin:10px 0 2px 6px;padding:4px 10px 4px 6px;border:0;border-radius:8px;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;line-height:18px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-live-body>.bt-live-back{margin:0 0 8px -10px}
.bt-live-back:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-live-back>svg{width:14px;height:14px}
.bt-live-body{padding:8px 16px 20px;animation:bt-veil-in .2s ease-out}
.bt-live .bt-error{margin:8px 16px}
.bt-live-body .bt-error{margin:0 0 12px}
.bt-intent-item:not(:only-child):has(>.bt-live:is([data-moved],[data-open]),>.bt-live>.bt-live-page :is(.bt-plg-subview,.bt-app-sub)){margin-block:6px 10px;border-radius:12px;border-top:0;background:color-mix(in srgb,var(--bt-card) 72%,var(--bt-main));box-shadow:inset 0 0 0 .5px var(--bt-line)}
.bt-intent-item:not(:only-child):has(>.bt-live:is([data-moved],[data-open]),>.bt-live>.bt-live-page :is(.bt-plg-subview,.bt-app-sub))+.bt-intent-item{border-top:0}
`
