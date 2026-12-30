// Settings is one window with one input (docs/plans/2026-12-18-settings-intent.md). The
// user says what they want; the model picks the settings and values; the same pane of glass
// opens to show them and closes to a drop once they are saved. Anything the window has no
// small control for runs in it as its page draws it (settings-live.js), so nothing has to be
// looked up on a page first. The settings pages open in that pane too, under the same input:
// typing there covers the page with what was found, and clearing the words brings the page
// back. A control the user moves by hand saves at
// once, like everywhere else in Settings; what the model proposes waits for one Enter.
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ArrowUpIcon, CheckIcon, ChevronLeftIcon, CloseIcon, SearchIcon, SlidersIcon } from './icons.js'
import { BotAvatar, RoomAvatar } from './mark.js'
import { ModelMenu } from './model-menu.js'
import { isImeComposing } from './enter-key.js'
import { triggerColorMorph } from './appearance.js'
import { hostText, t } from './i18n.js'
import { SPRING_SLIDE, SPRING_TAP } from './motion.js'
import { changeNotify, useNotifyPrefs } from './notification-watcher.js'
import { settingsOwnsKeyboard } from './overlay-hooks.js'
import { isShortcutRecording } from './shortcuts-model.js'
import { AccentSwatches, THEME_CARD_CSS, ThemeCard, useDarkMode, useResting } from './theme-card.js'
import { Choice, InlineText, SelectMenu, SettingRow, Switch } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { LiquidSurface, LIQUID_PROPERTY_CSS, LIQUID_RULES_CSS } from './ui/liquid.js'
import { Slider } from './ui/slider.js'
import { ensureManagedStyle } from './managed-style.js'
import { acceptValue } from '../shared/settings-intent.js'
import { liveBlocks, LiveFold, LiveSettings, LiveThing, PlaceRow, SETTINGS_LIVE_CSS } from './settings-live.js'
import { SETTINGS_LOOK_CSS } from './settings-look.js'
import { holdsSecret, impliedChange, intentCatalog, intentModels, intentSpecs, namedRows, planRows, previewRows, proposedChanges, saveChanges, valueText } from './settings-intent-model.js'

const PREVIEW_DELAY = 140
const DONE_MS = 6_000
// Enter that asked for the plan must not also agree to it when a quick model answers first.
const AGREE_AFTER = 350
const SLIDER_STEPS = 60
const INPUT_HEIGHT = 60
// Over a settings page there is room for a longer list than under the input alone.
const PAGE_ROWS = 10
const PHONE = 768
// The input's own width, and the width a page needs when one opens under it.
const NARROW = 620
const ROOMY = 780

// Upper bound on waiting for in-flight proxy/telemetry/plugins IPC before planning:
// long enough for normal local plugin scans and IPC round-trips, short enough that a
// stalled desktop bridge or registry fetch never swallows Enter.
export const DEVICE_SETTLE_TIMEOUT_MS = 450
const DEVICE_SETTING_IDS = new Set([
  'network',
  'network-proxy-address',
  'network-proxy-bypass',
  'privacy-usage',
  'privacy-errors',
])

const EMPTY_CATALOG = Object.freeze({
  controls: new Map(),
  places: new Map(),
  homes: new Map(),
  namedEntries: [],
  searchIndex: null,
  models: [],
})

export const INTENT_PROPERTY_CSS = `${LIQUID_PROPERTY_CSS}
@property --bt-overlay-top{syntax:"<length>";inherits:true;initial-value:32px}
@property --bt-chrome-top{syntax:"<length>";inherits:true;initial-value:0px}`

let intentRulesCss = null

function ensureIntentStyles() {
  // Keep `@property` in a dedicated non-moving sheet so lazy page sheet insertions never
  // force Chromium to re-parse the registered property, while keeping intent override rules
  // after lazy page stylesheets and before `user-stylesheet`.
  intentRulesCss ??= LIQUID_RULES_CSS + THEME_CARD_CSS + SETTINGS_INTENT_CSS + SETTINGS_LIVE_CSS + SETTINGS_LOOK_CSS
  ensureManagedStyle(INTENT_PROPERTY_CSS, 'liquid-property')
  ensureManagedStyle(intentRulesCss, 'settings-intent', { afterLazy: true })
}

const isMac = () => typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? '')
const hasKeyboard = () => typeof window.matchMedia !== 'function' || !window.matchMedia('(pointer: coarse)').matches

const viewport = () => ({ width: window.innerWidth, height: window.innerHeight })
function useWindowSize() {
  const [size, setSize] = useState(viewport)
  useEffect(() => {
    const sync = () => setSize(viewport())
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [])
  return size
}

const PLAIN_PX = /^[+-]?(?:\d+\.?\d*|\.\d+)px$/i
const ZERO_LEN = /^[+-]?0+(?:\.0+)?(?:[a-z%]+)?$/i

function splitTopLevel(text, sep, maxParts = Infinity) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === sep && depth === 0 && parts.length + 1 < maxParts) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

// Fallback CSS length expression evaluator for environments where custom properties do not
// compute to px via `@property` or CSSOM layout probes (e.g. JSDOM or stubbed computed styles).
export function evalCssLength(raw, style, screen, depth = 0) {
  if (depth > 8) return Number.NaN
  const text = String(raw ?? '').trim()
  if (text === '') return Number.NaN
  let pos = 0
  const skip = () => { while (pos < text.length && /\s/.test(text[pos])) pos += 1 }
  const readParens = () => {
    if (text[pos] !== '(') return null
    pos += 1
    const start = pos
    let nest = 1
    while (pos < text.length && nest > 0) {
      const ch = text[pos]
      if (ch === '(') nest += 1
      else if (ch === ')') nest -= 1
      pos += 1
    }
    return nest === 0 ? text.slice(start, pos - 1) : null
  }
  const unitFactor = (unit) => {
    switch (unit.toLowerCase()) {
      case '':
      case 'px': return 1
      case 'rem': {
        const root = typeof document !== 'undefined' && document.documentElement
          ? Number.parseFloat(getComputedStyle(document.documentElement)?.fontSize)
          : Number.NaN
        return Number.isFinite(root) && root > 0 ? root : 16
      }
      case 'em': {
        const em = Number.parseFloat(style?.fontSize)
        return Number.isFinite(em) && em > 0 ? em : 16
      }
      case 'vh':
      case 'dvh':
      case 'svh':
      case 'lvh':
      case '%': return (screen?.height ?? 0) / 100
      case 'vw':
      case 'dvw':
      case 'svw':
      case 'lvw': return (screen?.width ?? 0) / 100
      default: return Number.NaN
    }
  }
  const parsePrimary = () => {
    skip()
    if (text[pos] === '(') {
      const inner = readParens()
      return inner === null ? Number.NaN : evalCssLength(inner, style, screen, depth + 1)
    }
    const fn = text.slice(pos).match(/^([a-z-]+)\s*(?=\()/i)
    if (fn) {
      const name = fn[1].toLowerCase()
      pos += fn[0].length
      const inner = readParens()
      if (inner === null) return Number.NaN
      if (name === 'var') {
        const [prop, fallback] = splitTopLevel(inner, ',', 2)
        const key = prop.trim()
        if (!key.startsWith('--')) return Number.NaN
        const resolved = style?.getPropertyValue?.(key)?.trim() ?? ''
        if (resolved !== '') return evalCssLength(resolved, style, screen, depth + 1)
        return fallback !== undefined ? evalCssLength(fallback, style, screen, depth + 1) : Number.NaN
      }
      if (name === 'env') {
        const [, fallback] = splitTopLevel(inner, ',', 2)
        return fallback !== undefined ? evalCssLength(fallback, style, screen, depth + 1) : 0
      }
      if (name === 'calc') return evalCssLength(inner, style, screen, depth + 1)
      if (name === 'min' || name === 'max' || name === 'clamp') {
        const values = splitTopLevel(inner, ',').map(part => evalCssLength(part, style, screen, depth + 1))
        if (values.length === 0 || values.some(v => !Number.isFinite(v))) return Number.NaN
        if (name === 'min') return Math.min(...values)
        if (name === 'max') return Math.max(...values)
        return values.length === 3 ? Math.min(values[2], Math.max(values[0], values[1])) : Number.NaN
      }
      return Number.NaN
    }
    const num = text.slice(pos).match(/^(?:\d+\.?\d*|\.\d+)([a-z%]*)/i)
    if (!num) return Number.NaN
    pos += num[0].length
    const n = Number.parseFloat(num[0])
    return n * unitFactor(num[1])
  }
  const parseUnary = () => {
    skip()
    if (text[pos] === '+') { pos += 1; return parseUnary() }
    if (text[pos] === '-') { pos += 1; return -parseUnary() }
    return parsePrimary()
  }
  const parseMul = () => {
    let left = parseUnary()
    while (Number.isFinite(left)) {
      skip()
      const op = text[pos]
      if (op !== '*' && op !== '/') break
      pos += 1
      const right = parseUnary()
      if (!Number.isFinite(right) || (op === '/' && right === 0)) return Number.NaN
      left = op === '*' ? left * right : left / right
    }
    return left
  }
  const parseAdd = () => {
    let left = parseMul()
    while (Number.isFinite(left)) {
      skip()
      const op = text[pos]
      if (op !== '+' && op !== '-') break
      pos += 1
      const right = parseMul()
      if (!Number.isFinite(right)) return Number.NaN
      left = op === '+' ? left + right : left - right
    }
    return left
  }
  const value = parseAdd()
  skip()
  return pos === text.length && Number.isFinite(value) ? value : Number.NaN
}

function resolveCssLengthProbe(name) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || typeof document.body?.appendChild !== 'function') return null
  const probe = document.createElement('div')
  if (!probe?.style) return null
  probe.style.cssText = 'position:fixed;left:0;width:0;height:0;margin:0;padding:0;border:0;visibility:hidden;pointer-events:none'
  probe.style.top = `var(${name},0px)`
  if (!probe.style.top) return null
  document.body.appendChild(probe)
  try {
    const resolved = String(getComputedStyle(probe)?.top ?? '').trim()
    return PLAIN_PX.test(resolved) ? Number.parseFloat(resolved) : null
  } finally {
    probe.remove?.()
  }
}

export function readCssLength(name, bodyStyle, screen) {
  const raw = String(bodyStyle?.getPropertyValue?.(name) ?? '').trim()
  if (raw === '' || ZERO_LEN.test(raw)) return 0
  if (PLAIN_PX.test(raw)) return Math.max(0, Number.parseFloat(raw) || 0)
  const probed = resolveCssLengthProbe(name)
  if (probed !== null && probed !== 0) return Math.max(0, probed)
  const evaluated = evalCssLength(raw, bodyStyle, screen)
  return Number.isFinite(evaluated) ? Math.max(0, evaluated) : 0
}

// The pane while the settings pages are open: a stable console frame sized to the
// viewport so switching pages or toggling sections never bounces the window; full screen
// at phone width.
export function pagesBox({ width, height }) {
  const style = getComputedStyle(document.body)
  const screen = { width, height }
  const chromeTop = readCssLength('--bt-chrome-top', style, screen)
  const avail = Math.max(0, height - chromeTop)
  if (width <= PHONE) return { width, height: Math.max(120, avail), y: 0, radius: 0 }
  const margin = Math.max(32, readCssLength('--bt-overlay-top', style, screen))
  const tall = Math.max(120, Math.min(820, avail - 2 * margin))
  const centered = Math.round((avail - tall) / 2)
  const y = centered < margin && margin + tall <= avail ? margin : Math.max(0, centered)
  return { width: Math.min(1100, width - 48), height: tall, y, radius: 26 }
}

// Shallow equality for small flat device snapshots (proxy / telemetry) so a re-read on
// typing that returns identical values skips redundant SettingsIntent re-renders.
const sameFlat = (prev, next) => {
  if (prev === next) return true
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return false
  const keys = Object.keys(next)
  return keys.length === Object.keys(prev).length && keys.every(key => prev[key] === next[key])
}

const sameDeps = (a, b) => a !== null && b !== null && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

// A value that lives outside the team's settings, kept as saved. The page below has its own
// copy, so it is read again each time the user turns to the input.
function useHeld(read, epoch, deps, equals = Object.is) {
  const [value, setValue] = useState(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const stateRef = useRef({ value: null, pending: null, startedEpoch: 0, startedDeps: null, seq: 0 })
  const commit = useCallback((next) => {
    stateRef.current.value = next
    setValue(prev => (equals(prev, next) ? prev : next))
  }, [])
  const setTracked = useCallback((next) => {
    stateRef.current.seq += 1
    commit(next)
  }, [commit])
  const start = useCallback(() => {
    if (epoch === 0) return Promise.resolve(stateRef.current.value)
    if (stateRef.current.startedEpoch === epoch && sameDeps(stateRef.current.startedDeps, deps)) {
      return stateRef.current.pending ?? Promise.resolve(stateRef.current.value)
    }
    const mySeq = ++stateRef.current.seq
    stateRef.current.startedEpoch = epoch
    stateRef.current.startedDeps = deps
    const req = Promise.resolve().then(read).then((next) => {
      if (mountedRef.current && next && stateRef.current.seq === mySeq) {
        commit(next)
      }
      return stateRef.current.value
    }, () => {
      if (stateRef.current.seq === mySeq) {
        stateRef.current.startedEpoch = 0
        stateRef.current.startedDeps = null
      }
      return stateRef.current.value
    })
    stateRef.current.pending = req
    void req.finally(() => {
      if (stateRef.current.pending === req) stateRef.current.pending = null
    })
    return req
  }, [epoch, commit, ...deps])
  useEffect(() => {
    if (epoch === 0) return undefined
    void start()
    return undefined
  }, [epoch, start])
  return [value, setTracked, stateRef, start]
}

export const raceWith = (promise, signal, timeoutMs = 0) => {
  if (!promise) return Promise.resolve()
  if (signal?.aborted) return Promise.resolve()
  if (!signal && !(timeoutMs > 0)) return promise
  let onAbort = null
  let timer = null
  const cleanup = () => {
    if (onAbort && signal) {
      signal.removeEventListener('abort', onAbort)
      onAbort = null
    }
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  const racers = [promise]
  if (signal) {
    racers.push(new Promise((resolve) => {
      onAbort = () => { cleanup(); resolve() }
      signal.addEventListener('abort', onAbort, { once: true })
    }))
  }
  if (timeoutMs > 0) {
    racers.push(new Promise((resolve) => {
      timer = setTimeout(() => { cleanup(); resolve() }, timeoutMs)
    }))
  }
  return Promise.race(racers).finally(cleanup)
}

const proxyOf = (info, before = {}) => ({ mode: info?.mode ?? before.mode ?? 'system', url: info?.url ?? before.url ?? '', bypass: info?.bypass ?? before.bypass ?? '' })
/**
 * The computer's proxy and notifications, the app's updates, what it may report, and the
 * plugins there are.
 * `askEpoch` increments each time typing begins from empty; `onSaved` tells the page below to read again.
 */
function useDevice({ actions, ownWindow, useUpdate, askEpoch, onSaved }) {
  const bridge = globalThis.dsBotApp
  // Read proxy & telemetry immediately on mount and refresh monotonically each time typing begins.
  const deviceEpoch = 1 + askEpoch
  const [proxy, setProxy, proxyRef, kickProxy] = useHeld(
    () => bridge?.proxy?.get().then(proxyOf),
    bridge?.proxy?.get ? deviceEpoch : 0,
    [bridge],
    sameFlat,
  )
  const [telemetry, setTelemetry, telemetryRef, kickTelemetry] = useHeld(
    () => actions.telemetryStatus?.(),
    typeof actions.telemetryStatus === 'function' ? deviceEpoch : 0,
    [actions.telemetryStatus],
    sameFlat,
  )
  const [plugins, , pluginsRef, kickPlugins] = useHeld(
    () => actions.pluginsList?.(false),
    typeof actions.pluginsList === 'function' ? askEpoch : 0,
    [actions.pluginsList],
  )
  const notify = useNotifyPrefs()
  const update = useUpdate?.(value => value)
  const buildDevice = useCallback((p, tel, plg) => ({
    proxy: bridge?.proxy && p ? { value: p, save: async (patch) => {
      // On top of what is set by now, wherever that was changed.
      const next = { ...proxyOf(await bridge.proxy.get()), ...patch }
      setProxy(proxyOf(await bridge.proxy.set(next), next))
      onSaved()
    } } : null,
    telemetry: tel && typeof actions.telemetryUpdate === 'function' ? { value: tel, save: async (patch) => { setTelemetry(await actions.telemetryUpdate(patch)); onSaved() } } : null,
    notify: ownWindow ? { on: notify.enabled === true, save: enabled => changeNotify({ enabled }) } : null,
    updates: update?.source === 'app' ? update.ownApp : null,
    plugins: plg,
  }), [bridge, setProxy, setTelemetry, notify, update, ownWindow, actions, onSaved])
  const buildDeviceRef = useRef(buildDevice)
  buildDeviceRef.current = buildDevice
  const readDevice = useCallback(() => buildDeviceRef.current(
    proxyRef.current.value,
    telemetryRef.current.value,
    pluginsRef.current.value,
  ), [])
  const settle = useCallback(async (signal) => {
    const waits = []
    if (bridge?.proxy?.get) waits.push(kickProxy())
    if (typeof actions.telemetryStatus === 'function') waits.push(kickTelemetry())
    if (typeof actions.pluginsList === 'function') waits.push(kickPlugins())
    if (waits.length > 0) await raceWith(Promise.allSettled(waits), signal, DEVICE_SETTLE_TIMEOUT_MS)
    if (signal?.aborted) return null
    return readDevice()
  }, [bridge, actions.telemetryStatus, actions.pluginsList, kickProxy, kickTelemetry, kickPlugins, readDevice])
  const device = useMemo(() => buildDevice(proxy, telemetry, plugins), [buildDevice, proxy, telemetry, plugins])
  return { device, readDevice, settle }
}

// The system's color picker reports every color the pointer passes; only the one it rests on
// is saved.
function ColorWell({ value, label, disabled, set, delay }) {
  const [shown, pick] = useResting(value, set, delay)
  return h('input', { type: 'color', className: 'bt-look-well', value: shown, disabled, 'aria-label': label, onChange: event => pick(event.target.value) })
}

function ControlField({ control, value, models, roster, actions, set, disabled, planned = false }) {
  const { kind, label } = control
  // In a plan nothing is saved until Apply, so the row follows at once and Apply never
  // leaves behind what the control still held back.
  const rest = delay => (planned ? 0 : delay)
  if (kind === 'switch') return h(Switch, { label, on: value === true, disabled, onChange: set })
  if (kind === 'choice') {
    const short = control.options.length <= 3 && control.options.every(([, text]) => text.length <= 12)
    return short
      ? h(Choice, { label, value, options: control.options, translate: false, disabled, pick: set })
      : h(SelectMenu, { 'aria-label': label, value, disabled, options: control.options.map(([id, text]) => ({ value: id, label: text })), onChange: set })
  }
  if (kind === 'number') {
    const { min, max, step } = control
    if ((max - min) / step <= SLIDER_STEPS) return h(Slider, { label, value, min, max, step, format: control.format ?? String, delay: rest(250), disabled, onCommit: set })
    const keep = (text) => { const accepted = acceptValue(control, text); if (accepted) set(accepted.value) }
    return h(InlineText, { label, className: 'bt-input bt-set-number', value: String(value), disabled, onSave: keep })
  }
  if (control.swatches) return h(AccentSwatches, { value, fallback: control.fallback, disabled, pick: set, delay: rest(350) })
  if (kind === 'color') {
    return h(Fragment, null,
      control.nullable && value !== null ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => set(null) }, t('Reset')) : null,
      h(ColorWell, { value: value ?? control.fallback, label, disabled, set, delay: rest(350) }))
  }
  if (kind === 'model') {
    return h(Fragment, null,
      control.nullable && value !== null ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => set(null) }, t('Reset')) : null,
      h(ModelMenu, {
        bot: { id: control.id, name: label, model: value ?? undefined }, roster: { ...roster, models }, actions, run: promise => promise,
        wide: true, withEfforts: false, disabled, fallbackModel: control.fallback, onPick: set,
      }))
  }
  return h(InlineText, { label, className: 'bt-input bt-intent-text', value: value ?? '', placeholder: control.placeholder ?? t('Default'), required: control.required, maxLength: 200, disabled, onSave: text => set(text === '' ? null : text) })
}

// Themes are picked by how they look, not by their names.
function ThemePicker({ control, value, set, disabled }) {
  const dark = useDarkMode()
  return h('div', { className: 'bt-look-themes', role: 'group', 'aria-label': control.label },
    Object.entries(control.themes).map(([id, theme]) => h(ThemeCard, { key: id, id, theme, current: value, dark, disabled, pick: set })))
}

function ControlRow({ row, control, catalog, roster, actions, set, failure, disabled, order }) {
  const proposed = 'proposed' in row
  const value = proposed ? row.proposed : control.value
  const now = proposed && value !== control.value ? t('Now {value}', { value: valueText(control, control.value, catalog.models) }) : null
  const owner = control.bot ?? control.room
  const label = owner
    ? h('span', { className: 'bt-intent-bot' },
        control.bot ? h(BotAvatar, { bot: control.bot, size: 22, badge: false, live: false }) : h(RoomAvatar, { room: control.room, roster, size: 22 }),
        h('span', null, `${owner.name} · ${control.label}`))
    : control.label
  const line = h(SettingRow, {
    label,
    hint: failure ? h('span', { className: 'bt-danger', role: 'alert' }, failure) : now,
    className: `bt-intent-row${control.kind === 'model' ? ' bt-set-model' : ''}${now ? ' bt-intent-new' : ''}`,
    settingId: `intent:${order}`,
  }, control.themes ? null : h(ControlField, { control, value, models: catalog.models, roster, actions, set, disabled, planned: proposed }))
  return control.themes ? h(Fragment, null, line, h(ThemePicker, { control, value, set, disabled })) : line
}

const FOCUSABLE = 'button:not(:disabled),input:not(:disabled),[tabindex="0"]'
// A button the arrows may leave: one with a menu or a choice behind it uses them itself.
const PLAIN_BUTTON = 'button:not([aria-haspopup]):not([aria-pressed]):not([role]),[role=switch]'
// A live row keeps the rest of its page beside it, out of sight.
const firstFocusable = (item) => {
  const all = [...item.querySelectorAll(FOCUSABLE)]
  const shown = all.filter(node => node.getClientRects().length > 0)
  // The setting's own control before the button that only explains it.
  return shown.find(node => !node.classList.contains('bt-info-btn')) ?? shown[0] ?? all[0]
}

/**
 * @param {object} props
 * @param {object} props.context - what the search and the controls read: roster, actions, dsh, extra, pageAvailable, hasSurface
 * @param {(hit: object | null) => void} props.onOpen - opens the settings pages, on a hit or on Overview
 * @param {null | ((view: { covered: boolean, leave: () => void, deviceSaves: number }) => unknown)} props.pages - draws the open settings pages; `covered` while what was found lies over them, `deviceSaves` grows when a value the pages read by themselves was saved here
 * @param {{ current: HTMLElement | null }} props.frameRef - the box that holds the input and the pages
 * @param {{ current: { dismissTour?: () => void } | null }} props.pagesRef
 */
export function SettingsIntent({ context: base, useUpdate, leaving = false, onOpen, onClose, pages = null, frameRef, pagesRef }) {
  // Install before child commit/useLayoutEffect so LiquidSurface and SettingsPages never
  // measure unstyled DOM on the first open; subsequent renders short-circuit on isConnected.
  ensureIntentStyles()
  const { roster, actions, dsh } = base
  const paged = pages !== null
  const readOnly = Boolean(roster.readOnly)
  const dark = useDarkMode()
  const [text, setText] = useState('')
  const [askEpoch, setAskEpoch] = useState(0)
  const [deviceSaves, setDeviceSaves] = useState(0)
  const onDeviceSaved = useCallback(() => setDeviceSaves(count => count + 1), [])
  const [entry] = useState(paged ? 'pages' : 'input')
  // idle · preview (found while typing) · thinking · plan · saving · done
  const [phase, setPhase] = useState('idle')
  const [rows, setRows] = useState([])
  const [note, setNote] = useState('')
  const [failures, setFailures] = useState({})
  const [done, setDone] = useState(null)
  // Pages the user opened or closed by hand among the rows, by row.
  const [folds, setFolds] = useState({})
  const catalogNeeded = !paged || text !== '' || phase !== 'idle' || rows.length > 0
  const { device, readDevice, settle: settleDevice } = useDevice({ actions, ownWindow: dsh?.ownWindow ?? (dsh === undefined), useUpdate, askEpoch, onSaved: onDeviceSaved })
  const context = useMemo(() => ({ ...base, device, dark }), [base, device, dark])
  const catalog = useMemo(() => (catalogNeeded ? intentCatalog(context) : EMPTY_CATALOG), [catalogNeeded, context])
  const screen = useWindowSize()
  const wasPaged = useRef(paged)
  const snapPages = paged && wasPaged.current
  useEffect(() => { wasPaged.current = paged }, [paged])
  const dialog = useRef(null)
  const barRef = useRef(null)
  const input = useRef(null)
  const found = useRef(null)
  const asked = useRef({ text: '', at: Infinity, abort: null, settling: false })
  const latest = useRef({})
  Object.assign(latest.current, { context, catalog, phase, rows, paged, text, leaving })
  const needsModel = (catalogNeeded ? catalog.models.length : intentModels(roster).length) === 0 && typeof actions.providers === 'function'

  const toInput = useCallback((select = false) => {
    input.current?.focus({ preventScroll: true })
    if (select) input.current?.select()
  }, [])
  useEffect(() => {
    if (leaving) return
    // Over the pages a touch screen would answer the focus with its keyboard.
    if (paged && !hasKeyboard()) dialog.current?.focus({ preventScroll: true })
    else toInput()
  }, [leaving, toInput])
  useEffect(() => {
    if (!leaving) return
    asked.current.abort?.abort()
    asked.current.settling = false
  }, [leaving])
  useEffect(() => () => { asked.current.abort?.abort() }, [])
  // The button that opened the pages is gone, and the keyboard with it, unless a first
  // walkthrough has taken it.
  useEffect(() => {
    if (!paged || leaving || (document.activeElement !== document.body && document.activeElement !== null)) return
    if (hasKeyboard()) toInput()
    else dialog.current?.focus({ preventScroll: true })
  }, [paged])
  // ⌘K on a Mac, Ctrl+K elsewhere, goes to the input from anywhere in Settings. Ctrl+K on a
  // Mac stays the text fields' delete-to-end. A letter with nowhere to go does the same.
  useEffect(() => {
    if (leaving) return undefined
    const mac = isMac()
    const onKeyDown = (event) => {
      latest.current.catchLetter(event)
      if (event.defaultPrevented || event.repeat || isImeComposing(event) || isShortcutRecording()) return
      const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      if (!modifier || event.altKey || event.shiftKey || (event.code !== 'KeyK' && String(event.key).toLowerCase() !== 'k')) return
      if (!settingsOwnsKeyboard(dialog.current)) return
      event.preventDefault()
      event.stopPropagation()
      // The walkthrough keeps the keyboard to its own card, so it ends first.
      flushSync(() => { pagesRef?.current?.dismissTour() })
      latest.current.leaveDone()
      toInput(true)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [leaving, toInput, pagesRef])

  const show = (nextPhase, nextRows = [], nextNote = '') => {
    setFailures({})
    setRows(nextRows)
    setNote(nextNote)
    setPhase(nextPhase)
  }
  const clear = useCallback(() => {
    if (latest.current.phase === 'saving') return
    asked.current.abort?.abort()
    asked.current.settling = false
    setText('')
    setDone(null)
    show('idle')
  }, [])
  const open = useCallback((hit) => { clear(); onOpen(hit) }, [clear, onOpen])
  // What the words already name shows up while the user is still typing.
  useEffect(() => {
    if (phase !== 'idle' && phase !== 'preview') return undefined
    const wish = text.trim()
    if (wish === '') { if (phase === 'preview') show('idle'); return undefined }
    const timer = setTimeout(() => {
      // The request went out before the pause ended: its answer decides what shows.
      if (latest.current.phase !== 'idle' && latest.current.phase !== 'preview') return
      const hits = previewRows(wish, latest.current.context, latest.current.catalog, latest.current.paged ? PAGE_ROWS : undefined)
      show(hits.length > 0 ? 'preview' : 'idle', hits)
    }, PREVIEW_DELAY)
    return () => clearTimeout(timer)
    // Plugins, proxy, and telemetry may resolve after typing starts: refresh hits when they arrive.
  }, [text, device.plugins, device.proxy, device.telemetry])
  useEffect(() => {
    if (phase !== 'done') return undefined
    const timer = setTimeout(() => { if (latest.current.phase === 'done') { setDone(null); show('idle') } }, DONE_MS)
    return () => clearTimeout(timer)
  }, [phase, done])
  // The input comes back with every shape that has one, and takes the keyboard again: one
  // Enter asks, the next one agrees.
  useEffect(() => {
    // Counted from when the plan is on screen: a slow first draw is no time to read it.
    if (phase === 'plan' && asked.current.at === Infinity) asked.current.at = Date.now()
    if (leaving || (phase !== 'idle' && phase !== 'plan') || (paged && phase === 'idle')) return
    toInput()
    const end = input.current?.value.length ?? 0
    input.current?.setSelectionRange(end, end)
  }, [phase])

  const openNamed = (named) => {
    // A page has no place of its own for one app, plugin or IM platform: its row stays.
    if ((paged && !named.some(({ hit }) => hit.only)) || named[0].hit.page === 'overview') open(named[0].hit)
    else { setFolds({}); show('preview', named) }
  }
  const fallBack = (wish, message, fallbackContext = latest.current.context, fallbackCatalog = latest.current.catalog) =>
    show('plan', previewRows(wish, fallbackContext, fallbackCatalog), message)
  const ask = async () => {
    const wish = text.trim()
    if (wish === '' || phase === 'thinking' || phase === 'saving') return
    if (asked.current.settling && asked.current.text === wish && !asked.current.abort?.signal.aborted) return
    asked.current.abort?.abort()
    const abort = new AbortController()
    asked.current = { text: wish, at: Infinity, abort, settling: true }
    // A key typed here never leaves the computer: its own page takes it.
    if (holdsSecret(wish)) {
      asked.current.settling = false
      show('plan', planRows((wish.includes('://') ? ['network-proxy-address'] : ['add-provider', 'secrets']).map(id => ({ id })), catalog), t('That looks like a key, so it was not sent to a model. Add it here:'))
      return
    }
    // Exact local setting/page names that do not depend on async device IPC or plugin lists
    // resolve immediately so a slow or stalled desktop bridge/registry never blocks Enter.
    const localNamed = namedRows(wish, latest.current.catalog)
    if (localNamed.length > 0 && localNamed.every(({ id, hit }) => !hit.only && !DEVICE_SETTING_IDS.has(id))) {
      asked.current.settling = false
      openNamed(localNamed)
      return
    }
    // Wait briefly (bounded by DEVICE_SETTLE_TIMEOUT_MS) for in-flight proxy/telemetry/plugins
    // snapshots so fast paste+Enter plans against authoritative latest device state without
    // ever hanging if an IPC stalls.
    let settledDevice = null
    try {
      settledDevice = await settleDevice(abort.signal)
    } finally {
      if (asked.current.abort === abort) asked.current.settling = false
    }
    if (abort.signal.aborted || latest.current.leaving || latest.current.text.trim() !== wish) return
    const activeContext = settledDevice
      ? { ...latest.current.context, device: settledDevice }
      : latest.current.context
    const activeCatalog = settledDevice ? intentCatalog(activeContext) : latest.current.catalog
    // The name of a setting says which one; there is nothing to think about.
    const named = namedRows(wish, activeCatalog)
    if (named.length > 0) {
      openNamed(named)
      return
    }
    if (activeCatalog.models.length === 0 || typeof actions.planSettings !== 'function') {
      fallBack(wish, needsModel ? t('Add a model and you can ask in your own words.') : '', activeContext, activeCatalog)
      return
    }
    // Over a page what was found stays in view while the model thinks.
    show('thinking', paged ? latest.current.rows.map(({ id, hit }) => ({ id, hit })) : [])
    let plan
    try {
      plan = await actions.planSettings({ text: wish, settings: intentSpecs(activeCatalog), models: activeCatalog.models.map(({ ref, name }) => ({ ref, name })) }, abort.signal)
    } catch (error) {
      if (abort.signal.aborted || latest.current.leaving) return
      const errorContext = { ...latest.current.context, device: readDevice() }
      fallBack(wish, hostText(error?.message ?? String(error)), errorContext, intentCatalog(errorContext))
      return
    }
    if (abort.signal.aborted || latest.current.leaving) return
    const resolvedContext = { ...latest.current.context, device: readDevice() }
    const resolvedCatalog = intentCatalog(resolvedContext)
    let next = planRows(plan.items ?? [], resolvedCatalog)
    // An empty answer does not take away what the words found by themselves.
    if (next.length === 0 && !plan.note) next = previewRows(wish, resolvedContext, resolvedCatalog)
    const place = next.length === 1 && !plan.note ? resolvedCatalog.places.get(next[0].id) : undefined
    if (place?.page === 'overview') { open(place); return }
    show('plan', next, plan.note || (next.length === 0 ? t('No setting matches that yet.') : ''))
  }

  const proposals = proposedChanges(rows, catalog)
  const commit = async (changes, after) => {
    if (changes.some(({ control }) => control.recolors)) triggerColorMorph()
    const before = changes.map(({ control }) => ({ control, value: control.value }))
    const { saved, failed } = await saveChanges(changes)
    const kept = new Set(saved.map(({ control }) => control.id))
    setFailures(Object.fromEntries(failed.map(({ control, message }) => [control.id, hostText(message)])))
    after({ failed, undo: before.filter(({ control }) => kept.has(control.id)) })
  }
  const apply = () => {
    if (proposals.length === 0 || readOnly || phase !== 'plan') return
    setPhase('saving')
    void commit(proposals, ({ failed, undo: saved }) => {
      // A second try after a refusal is still the same round: Undo takes all of it back.
      const undo = [...(done?.undo ?? []), ...saved]
      if (failed.length > 0) {
        // Saved rows leave, with their Undo; what was refused stays with its reason.
        const refused = new Set(failed.map(({ control }) => control.id))
        setRows(list => list.filter(row => refused.has(row.id) || !('proposed' in row)))
        setDone(undo.length > 0 ? { count: undo.length, undo } : null)
        setPhase('plan')
        return
      }
      setText('')
      setRows([])
      setNote('')
      setDone({ count: undo.length, undo })
      setPhase('done')
    })
  }
  const undo = () => {
    const changes = done?.undo ?? []
    if ((phase !== 'done' && phase !== 'plan') || changes.length === 0) return
    setPhase('saving')
    void commit(changes, ({ failed }) => {
      if (failed.length > 0) {
        // What could not go back opens again, with its old value ready for another try.
        setRows(failed.map(({ control, value }) => ({ id: control.id, proposed: value })))
        setDone(null)
        setPhase('plan')
        return
      }
      setText('')
      setRows([])
      setNote('')
      setDone({ count: changes.length, undone: true, undo: [] })
      setPhase('done')
    })
  }
  const setValue = (row, control, value) => {
    if (readOnly || value === control.value && !('proposed' in row)) return
    if ('proposed' in row) { setRows(list => list.map(item => (item.id === row.id ? { ...item, proposed: value } : item))); return }
    const implied = impliedChange({ control, value }, catalog)
    void commit(implied ? [{ control, value }, implied] : [{ control, value }], () => {})
  }

  const stop = () => {
    if (phase === 'saving') return
    if (phase === 'thinking' || (asked.current.settling && !asked.current.abort?.signal.aborted)) {
      asked.current.abort?.abort()
      asked.current.settling = false
      show('idle')
      return
    }
    if (phase === 'plan' && !paged) { setDone(null); show('idle'); toInput(true); return }
    if (phase === 'done' && !paged) { setDone(null); show('idle'); return }
    // The first Escape clears the words and what they brought, the next one closes.
    if (text !== '' || rows.length > 0) { clear(); toInput() } else onClose()
  }
  const submit = () => {
    if (phase === 'plan' && text.trim() === asked.current.text) {
      if (Date.now() - asked.current.at >= AGREE_AFTER) apply()
      return
    }
    void ask()
  }
  const type = (value) => {
    asked.current.abort?.abort()
    asked.current.settling = false
    if (latest.current.text === '' && value !== '') setAskEpoch(count => count + 1)
    setText(value)
    if (phase === 'done') { setDone(null); show('idle') }
    // What was proposed is off the table; the rows stay until the new words are looked up.
    if (phase === 'plan') { setDone(null); show('preview', rows.map(({ id, hit }) => ({ id, hit }))) }
  }
  // What was just changed stands where the input was; this brings it back.
  latest.current.leaveDone = () => { if (phase === 'done' && !paged) flushSync(() => { setDone(null); show('idle') }) }
  // Typing with nothing to type in goes to the input: over a finished round, after a click
  // on a switch, on any settings page. The key just pressed is its first letter.
  latest.current.catchLetter = (event) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || (event.key?.length !== 1 && event.key !== 'Process') || event.key === ' ') return
    if (phase === 'thinking' || phase === 'saving' || isShortcutRecording() || !settingsOwnsKeyboard(dialog.current)) return
    if (event.target?.nodeType !== 1 || (event.target !== document.body && !dialog.current?.contains(event.target))) return
    if (event.target.closest('input,textarea,select,[contenteditable],[role=listbox],[role=menu],[aria-haspopup][aria-expanded=true],.bt-tour-layer')) return
    if (dialog.current.querySelector('.bt-tour-layer')) return
    latest.current.leaveDone()
    toInput(true)
  }
  // The arrows walk from the input down the rows and back.
  const walk = (event) => {
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.defaultPrevented || isImeComposing(event)) return
    const from = event.target.closest('.bt-intent-item')
    if (from !== null && !event.target.matches(PLAIN_BUTTON)) return
    const items = [...(found.current?.querySelectorAll('.bt-intent-item') ?? [])].map(firstFocusable).filter(Boolean)
    const at = from === null ? -1 : items.findIndex(node => from.contains(node))
    const next = at + (event.key === 'ArrowDown' ? 1 : -1)
    if (next >= items.length || (from === null && next < 0)) return
    event.preventDefault()
    if (next < 0) toInput()
    else items[next].focus()
  }

  const filled = rows.length > 0 || note !== ''
  const ready = text.trim() !== ''
  const drop = !paged && (phase === 'thinking' || phase === 'done' || (phase === 'saving' && !filled))
  const full = Math.min(NARROW, screen.width - 24)
  const blocks = liveBlocks(rows, catalog)
  // One page asked for by name opens at once; beside other rows it waits for a click. With
  // the pages open below, it is a place to go.
  const isOpen = block => block.hit?.page !== 'overview' && (folds[block.key] ?? (blocks.length === 1 && blocks[0]?.key === block.key))
  const roomy = blocks.some(block => block.kind === 'page' && isOpen(block))
  const dropRef = useRef(null)
  const [dropWidth, setDropWidth] = useState(220)
  useEffect(() => {
    const node = dropRef.current
    if (!drop || !node) return undefined
    // The drop hugs its own words, and they can grow with it: "bigger text" does exactly that.
    const fit = () => setDropWidth(Math.ceil(node.offsetWidth))
    fit()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(fit)
    observer.observe(node)
    return () => observer.disconnect()
  }, [drop, phase])
  const top = Math.round(roomy ? Math.max(36, screen.height * 0.07) : Math.max(56, screen.height * 0.22))
  const box = useMemo(() => (paged ? pagesBox(screen) : null), [paged, screen])
  const shape = box ?? (drop ? { width: dropWidth, height: 48, radius: 24, y: top + 6 }
    : { width: roomy ? Math.min(ROOMY, screen.width - 24) : full, radius: filled || needsModel ? 26 : INPUT_HEIGHT / 2, y: top })

  const env = {
    roster, actions, dsh, useUpdate, deviceSaves, plugins: device.plugins, close: onClose,
    startTour: () => open({ tour: true }),
  }
  const blockNode = (block) => {
    const { key, kind, hit, row } = block
    if (kind === 'control') {
      const control = catalog.controls.get(row.id)
      return h(ControlRow, { row, control, catalog, roster, actions, failure: failures[row.id], disabled: readOnly || phase === 'saving' || phase === 'thinking', order: row.id, set: value => setValue(row, control, value) })
    }
    if (kind === 'settings') return h(LiveSettings, { hits: block.hits, env })
    if (kind === 'thing') return h(LiveThing, { hit, env })
    // Overview is the pages themselves.
    if (hit.page === 'overview') return h(PlaceRow, { hit, roster, open })
    const opened = isOpen(block)
    return h(LiveFold, { hit, env, open: opened, onToggle: () => setFolds(all => ({ ...all, [key]: !opened })) })
  }
  const blockRow = (block, index) => h('div', { key: block.key, className: 'bt-intent-item', style: { '--i': index } }, blockNode(block))
  const doneText = done?.undone ? t('Changed back') : done?.count === 1 ? t('1 setting changed') : t('{count} settings changed', { count: done?.count ?? 0 })
  const doneLine = h(Fragment, null,
    h('span', { className: 'bt-intent-ok', 'aria-hidden': true }, h(CheckIcon)),
    h('span', null, doneText),
    done?.undo?.length > 0 ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: undo }, t('Undo')) : null)
  // Some of a plan was refused: what was saved can still go back.
  const undoable = phase === 'plan' && done?.undo?.length > 0
  const round = (key, label, icon, rest) => h('button', { key, type: 'button', className: 'bt-round bt-intent-go', 'aria-label': label, title: label, ...rest }, h(icon))
  const send = () => h('button', { key: 'go', type: 'submit', className: 'bt-round bt-intent-go', 'data-kind': 'send', 'aria-label': t('Send') }, h(ArrowUpIcon))

  const askBar = h('form', { ref: barRef, className: 'bt-intent-ask', 'data-tour': 'search', onSubmit: (event) => { event.preventDefault(); submit() } },
    h('span', { className: 'bt-intent-lead' }, paged
      ? (filled ? round('back', t('Back'), ChevronLeftIcon, { disabled: phase === 'saving', onClick: () => { clear(); toInput() } }) : h(SearchIcon))
      : null),
    h('input', {
      ref: input, className: 'bt-intent-input', value: text, autoComplete: 'off', spellCheck: false, enterKeyHint: 'go', readOnly: phase === 'saving' || phase === 'thinking',
      placeholder: t('What would you like to change?'), 'aria-label': t('What would you like to change?'), 'aria-keyshortcuts': isMac() ? 'Meta+K' : 'Control+K',
      onChange: event => type(event.target.value),
      onKeyDown: (event) => { if (event.key === 'Enter' && (isImeComposing(event) || event.repeat)) event.preventDefault(); else walk(event) },
    }),
    paged
      ? h(Fragment, null,
          phase === 'done' ? h('span', { className: 'bt-intent-said', role: 'status' }, doneLine)
            : ready ? (phase === 'plan' || phase === 'saving' || phase === 'thinking' ? null : send())
              : h('kbd', { className: 'bt-intent-kbd', 'aria-hidden': true }, isMac() ? '⌘K' : 'Ctrl K'),
          h('button', { key: 'close', type: 'button', className: 'bt-round bt-intent-go bt-settings-close', 'aria-label': t('Close settings'), title: t('Close settings'), onClick: onClose }, h(CloseIcon)))
      : phase === 'plan' || phase === 'saving' ? round('drop', t('Cancel'), CloseIcon, { disabled: phase === 'saving', onClick: stop })
        : ready ? send()
          : round('all', t('All settings'), SlidersIcon, { onClick: () => open(null) }))

  const list = filled || (needsModel && !paged)
  const results = list ? h('div', { key: 'found', ref: found, className: paged ? 'bt-intent-found bt-intent-cover' : 'bt-intent-found', onKeyDown: walk },
    h('div', { className: 'bt-intent-body', style: paged ? undefined : { maxHeight: Math.max(160, screen.height - top - INPUT_HEIGHT - 48) } },
      note ? h('p', { className: 'bt-intent-note', role: 'status' }, note) : null,
      blocks.map(blockRow),
      needsModel && !rows.some(row => row.id === 'add-provider') && catalog.places.has('add-provider') ? blockRow({ key: 'add-provider', kind: 'page', hit: catalog.places.get('add-provider') }, rows.length) : null),
    proposals.length > 0 || undoable ? h('div', { className: 'bt-intent-foot' },
      undoable ? h('span', { className: 'bt-intent-said', role: 'status' }, doneLine) : null,
      proposals.length === 0 ? null : h('button', { type: 'button', className: 'bt-send bt-intent-apply', disabled: phase === 'saving' || readOnly, onClick: apply },
        proposals.length === 1 ? t('Apply') : t('Apply {count}', { count: proposals.length }))) : null) : null

  return h(Dialog, {
    variant: 'console',
    scrim: 'none',
    frame: 'none',
    leaving,
    dialogRef: dialog,
    label: t('Settings'),
    onClose: stop,
    // A save under way may still have something to say.
    onBackdrop: () => { if (phase !== 'saving') onClose() },
    autoFocus: false,
    className: 'bt-intent',
    dataAttrs: { 'data-shortcut-modal': 'settings', 'data-phase': phase, 'data-entry': entry, 'data-pages': paged ? '' : undefined },
  },
  !paged ? h('span', { className: 'bt-intent-aura', 'aria-hidden': true, style: { top: shape.y, width: Math.min(shape.width, full), height: drop ? 48 : INPUT_HEIGHT } }) : null,
  h(LiquidSurface, { ...shape, follow: barRef, plain: paged, snap: snapPages, className: 'bt-intent-pane' },
    drop
      ? h('div', { key: `drop:${phase}`, ref: dropRef, className: 'bt-intent-drop', role: 'status', style: { maxWidth: full } },
          phase === 'done' ? doneLine : h('span', { className: 'bt-shimmer' }, text.trim() || t('Saving…')))
      : h('div', { key: 'sheet', ref: frameRef, className: paged ? 'bt-intent-sheet bt-settings' : 'bt-intent-sheet', style: box ? { height: box.height } : undefined },
          askBar,
          paged ? pages({ covered: results !== null, leave: clear, deviceSaves }) : null,
          results)))
}

export const SETTINGS_INTENT_CSS = `
.bt-ui-dialog-mask[data-variant=console]:has(>.bt-intent){background:color-mix(in srgb,var(--bt-main) 58%,transparent);animation:none;transition:background-color .28s ease-out}
.bt-ui-dialog-mask[data-variant=console]:has(>.bt-intent[data-pages]){background:color-mix(in srgb,rgba(0,0,0,.34) 46%,color-mix(in srgb,var(--bt-main) 58%,transparent))}
.bt-ui-dialog-mask[data-variant=console]>.bt-intent{position:absolute;inset:0;width:auto;height:auto;pointer-events:none;outline:none}
.bt-intent[data-pages] .bt-liquid-glass{background:linear-gradient(var(--bt-sidebar),var(--bt-sidebar)),var(--bt-main)}
.bt-intent-aura{position:absolute;left:50%;translate:-50% 0;border-radius:999px;background:linear-gradient(100deg,transparent 4%,color-mix(in srgb,var(--bt-accent) 42%,transparent) 30%,color-mix(in srgb,var(--bt-accent) 16%,transparent) 58%,color-mix(in srgb,var(--bt-accent) 34%,transparent) 80%,transparent 98%);filter:blur(16px);opacity:.7;transition:opacity .22s ease-out;animation:bt-fade .22s ease-out}
.bt-intent:is([data-phase=thinking],[data-phase=done]) .bt-intent-aura{opacity:1}
.bt-intent[data-pages] .bt-intent-aura,.bt-ui-dialog-mask[data-leaving] .bt-intent-aura{opacity:0}
body:is([data-bt-effects=reduced],[data-bt-effects=off],[data-bt-os=windows]) .bt-intent-aura{display:none}
body:is([data-bt-effects=reduced],[data-bt-effects=off],[data-bt-os=windows]) .bt-intent[data-pages] .bt-liquid-glass{background:linear-gradient(var(--bt-sidebar),var(--bt-sidebar)),var(--bt-main)}
.bt-intent-pane{pointer-events:auto}
.bt-intent[data-entry=input] .bt-intent-pane{animation:bt-intent-in ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing} backwards,bt-veil-in .16s ease-out}
.bt-intent[data-entry=pages] .bt-intent-pane{animation:bt-intent-rise ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing} backwards,bt-veil-in .16s ease-out}
.bt-ui-dialog-mask[data-leaving] .bt-intent:not([data-pages]) .bt-intent-pane{scale:.96;transition:scale .14s ease}
@keyframes bt-intent-in{from{scale:.96}}
@keyframes bt-intent-rise{from{scale:.98}}
.bt-intent-sheet{position:relative;padding-top:${INPUT_HEIGHT}px;box-sizing:border-box}
.bt-intent-ask{position:absolute;z-index:1;top:0;left:50%;display:flex;align-items:center;gap:8px;height:${INPUT_HEIGHT}px;padding:0 12px 0 24px;box-sizing:border-box}
.bt-intent-lead{flex:none;display:inline-flex;align-items:center;width:0;margin-right:-8px;color:var(--bt-ink-2);transition:width .22s ease-out}
.bt-intent[data-pages] .bt-intent-lead{width:17px;margin-right:2px}
.bt-intent-lead>svg{flex:none;width:17px;height:17px}
.bt-intent-lead>.bt-round{width:30px;height:30px;margin:0 -7px}
.bt-intent-input{flex:1;min-width:0;height:100%;padding:0;border:0;outline:none;background:none;color:var(--bt-ink);font:inherit;font-family:var(--bt-font);font-size:17px;line-height:24px}
.bt-intent-input::placeholder{color:var(--bt-ink-2)}
.bt-intent[data-phase=thinking] .bt-intent-input{color:transparent;background:linear-gradient(90deg,var(--bt-shimmer-base) 0% 25%,var(--bt-ink) 60%,var(--bt-shimmer-base) 75% 100%) 0 0/200% 100%;-webkit-background-clip:text;background-clip:text;animation:bt-shimmer 2.2s linear infinite}
.bt-intent-kbd{flex:none;padding:0 6px;border-radius:6px;background:var(--bt-hover);color:var(--bt-ink-2);font:500 11px/20px var(--bt-mono)}
.bt-intent-said{flex:none;display:inline-flex;align-items:center;gap:8px;font-size:13px;line-height:18px;color:var(--bt-ink);animation:bt-veil-in .2s ease-out}
.bt-intent .bt-intent-go{border:0;background:transparent;color:var(--bt-ink-2);animation:bt-intent-pop ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing}}
.bt-intent .bt-intent-go:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-intent .bt-intent-go[data-kind=send]{background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-intent .bt-intent-go:active{scale:.92}
@keyframes bt-intent-pop{from{scale:.4}}
.bt-intent-body{overflow-y:auto;scrollbar-width:thin;overscroll-behavior:contain;padding:0 8px 8px}
.bt-intent-item{animation:bt-intent-row ${SPRING_TAP.duration}ms ${SPRING_TAP.easing} backwards,bt-veil-in .22s ease-out backwards;animation-delay:calc(70ms + min(var(--i,0),8)*34ms)}
.bt-intent-item+.bt-intent-item{border-top:.5px solid var(--bt-line)}
@keyframes bt-intent-row{from{translate:0 -8px}}
.bt-intent-row.bt-set-row{border-radius:12px}
.bt-intent-item>.bt-look-themes{grid-template-columns:repeat(auto-fill,minmax(104px,1fr));padding:0 16px 16px}
.bt-intent-new .bt-set-copy>span:first-child{font-weight:600}
.bt-intent-bot{display:inline-flex;align-items:center;gap:8px;min-width:0}
.bt-intent-text{width:240px;max-width:100%}
.bt-intent-note{margin:0;padding:4px 16px 10px;font-size:13px;line-height:18px;color:var(--bt-ink-2);text-wrap:pretty}
.bt-intent-foot{display:flex;justify-content:flex-end;align-items:center;gap:8px;padding:4px 24px 20px;animation:bt-veil-in .22s ease-out .16s backwards}
.bt-intent-apply{height:28px;font-size:12px;font-weight:500}
.bt-intent-drop{display:flex;align-items:center;gap:10px;position:absolute;left:50%;translate:-50% 0;width:max-content;height:48px;padding:0 20px;box-sizing:border-box;font-size:14px;line-height:20px;white-space:nowrap;animation:bt-veil-in .2s ease-out .06s backwards}
.bt-intent-drop>.bt-shimmer{overflow:hidden;text-overflow:ellipsis}
.bt-intent-drop>.bt-soft{margin-right:-8px}
.bt-intent-ok{display:inline-flex;color:var(--bt-green);animation:bt-intent-pop ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing} .08s backwards}
/* The settings pages in the pane: the rail lies on the glass, the page is a sheet of paper
   on it. What was found while typing is another sheet over that one, on the same spot. */
.bt-intent-sheet.bt-settings{display:grid;grid-template:${INPUT_HEIGHT}px minmax(0,1fr) / var(--bt-set-nav-w) minmax(0,1fr);width:100%;padding:0;border:0;border-radius:0;background:none;box-shadow:none;animation:none}
.bt-intent-sheet :is(.bt-settings-rail,.bt-settings-main){animation:bt-fade .2s ease-out}
.bt-intent-cover{grid-area:2/2;z-index:2;display:flex;flex-direction:column;min-height:0;margin:0 10px 10px 0;border-radius:16px;background:var(--bt-main);box-shadow:0 0 0 .5px var(--bt-line);animation:bt-veil-in .14s ease-out}
.bt-intent-cover>.bt-intent-body{flex:1;min-height:0;padding:12px 16px}
.bt-intent-foot>.bt-intent-said{margin-right:auto}
.bt-intent-cover>.bt-intent-foot{padding:12px 32px 20px;border-top:.5px solid var(--bt-line)}
@media (max-width:768px){
  .bt-intent-sheet.bt-settings{grid-template-columns:minmax(0,1fr)}
  :is(html[data-windows-titlebar],html[data-platform=darwin]):not([data-fullscreen]) .bt-intent-sheet.bt-settings{padding-top:var(--bt-modal-drag-h,0px)}
  :is(html[data-windows-titlebar],html[data-platform=darwin]):not([data-fullscreen]) .bt-intent[data-pages] .bt-intent-ask{top:var(--bt-modal-drag-h,0px)}
  .bt-intent-cover{grid-area:2/1;margin:0;border-radius:0}
  .bt-intent[data-pages] .bt-intent-ask{padding:0 10px 0 16px}
  .bt-intent-kbd{display:none}
}
@media (prefers-reduced-motion:reduce){.bt-intent :is(.bt-intent-pane,.bt-intent-item,.bt-intent-go,.bt-intent-ok,.bt-intent-cover,.bt-settings-rail,.bt-settings-main){animation:none}}
body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-intent :is(.bt-intent-pane,.bt-intent-item,.bt-intent-go,.bt-intent-ok,.bt-intent-cover,.bt-settings-rail,.bt-settings-main){animation:none}
`
