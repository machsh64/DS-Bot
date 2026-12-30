// What a theme and an accent look like wherever they are picked: Settings → Appearance and
// the Settings input (settings-intent.js) draw the same cards and swatches.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { ACCENT_INKS, ACCENTS, accentPreset, isAccent } from '../shared/inks.js'
import { t } from './i18n.js'
import { SPRING_POP, SPRING_TAP } from './motion.js'

const capitalize = word => word[0].toUpperCase() + word.slice(1)

export const isDark = () => typeof document?.body?.hasAttribute === 'function' && document.body.hasAttribute('data-ds-dark-theme')
export function useDarkMode() {
  const [dark, setDark] = useState(isDark)
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body || typeof MutationObserver !== 'function') return undefined
    const sync = () => setDark(isDark())
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => observer.disconnect()
  }, [])
  return dark
}

// A value that saves once the control rests, like the accent and width sliders do; a
// change still waiting when the page closes is saved, not dropped. A change saves where it
// was made: the save of the moment of the pick, not one a later render brings (another
// theme picked meanwhile).
// A control that stays while what it edits changes (`scope`, another theme) saves its waiting
// change at once and shows the new value.
export function useResting(value, save, delay = 350, scope = undefined) {
  const [shown, setShown] = useState(value)
  const pending = useRef(undefined)
  const timer = useRef(0)
  const flush = () => {
    clearTimeout(timer.current)
    const next = pending.current
    pending.current = undefined
    if (next !== undefined) next.save(next.value)
  }
  const scoped = useRef(scope)
  useEffect(() => {
    if (scoped.current !== scope) {
      scoped.current = scope
      flush()
    }
    if (pending.current === undefined) setShown(value)
  }, [value, scope])
  useEffect(() => flush, [])
  const pick = (next) => {
    setShown(next)
    pending.current = { value: next, save }
    clearTimeout(timer.current)
    if (delay === 0) flush()
    else timer.current = setTimeout(flush, delay)
  }
  // Another control set the value: the change still waiting must not land after it.
  const cancel = () => {
    clearTimeout(timer.current)
    pending.current = undefined
  }
  return [shown, pick, cancel]
}

export function ThemeCard({ id, theme, current, dark, pick, disabled = false, children }) {
  const mode = dark ? theme.dark : theme.light
  const label = theme.own ? theme.label : t(theme.label)
  const active = id === current
  const hasActions = Array.isArray(children) ? children.some(Boolean) : Boolean(children)
  const swatchStyle = { '--s': mode.sidebar, '--m': mode.bg, '--a': mode.accent, '--b': mode.bubble }
  const swatch = h('span', { className: 'bt-look-swatch', 'aria-hidden': true, style: swatchStyle }, h('span'), h('span'))
  if (!hasActions) {
    return h('button', {
      type: 'button',
      className: 'bt-look-theme',
      disabled,
      'data-on': active ? '' : undefined,
      'aria-pressed': active,
      onClick: () => { if (!disabled) pick(id) },
    },
    swatch,
    h('span', { className: 'bt-look-tname' }, h('span', null, label)))
  }
  return h('div', {
    className: 'bt-look-theme',
    'data-on': active ? '' : undefined,
    onClick: () => { if (!disabled) pick(id) },
  },
  h('button', {
    type: 'button',
    className: 'bt-look-theme-pick',
    disabled,
    'aria-pressed': active,
    onClick: (event) => { event.stopPropagation(); if (!disabled) pick(id) },
  },
  swatch,
  h('span', { className: 'bt-look-tname bt-look-tname-own' }, h('span', null, label))),
  h('div', { className: 'bt-look-tfoot', onClick: event => event.stopPropagation() }, children))
}

/**
 * The accent: the theme's own, the preset inks, or any color.
 * @param {{ value: string | null, fallback: string, disabled?: boolean, pick: (accent: string | null) => unknown }} props
 */
export function AccentSwatches({ value: saved, fallback, disabled = false, pick, delay }) {
  // An accent that is neither a preset nor a color shows as the theme's, as the page paints it.
  const value = isAccent(saved) ? saved : null
  const preset = value === null ? undefined : accentPreset(value)
  const shown = value === null ? fallback : preset === undefined ? value : ACCENTS[preset][0]
  const [accent, pickAccent, dropAccent] = useResting(shown, pick, delay)
  const custom = value !== null && preset === undefined
  const choose = (next) => { if (disabled) return; dropAccent(); void pick(next) }
  return h('div', { className: 'bt-swatches' },
    h('button', { type: 'button', className: 'bt-swatch bt-swatch-default', disabled, title: t('Theme accent'), 'aria-label': t('Theme accent'), 'aria-pressed': value === null, onClick: () => choose(null) }),
    ACCENT_INKS.map(ink => h('button', {
      key: ink, type: 'button', className: 'bt-swatch', disabled, title: t(capitalize(ink)), 'aria-label': t(capitalize(ink)), 'aria-pressed': preset === ink,
      style: { background: `var(--bt-preset-${ink})` }, onClick: () => choose(ink),
    })),
    h('label', { className: 'bt-swatch bt-swatch-custom', title: t('Custom accent'), 'data-on': custom },
      h('input', { type: 'color', value: accent, disabled, 'aria-label': t('Custom accent'), onChange: event => { if (!disabled) pickAccent(event.target.value) } })))
}

export const THEME_CARD_CSS = `
.bt-look-themes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;padding:12px 16px}
@media (max-width:440px){.bt-look-themes{grid-template-columns:repeat(2,minmax(0,1fr))}}
.bt-look-theme{display:flex;flex-direction:column;width:100%;padding:0;margin:0;border:.5px solid var(--bt-line-2);border-radius:12px;overflow:hidden;background:var(--bt-card);color:inherit;font:inherit;text-align:left;box-sizing:border-box;transition:border-color .18s ease,box-shadow .18s ease,transform ${SPRING_TAP.duration}ms ${SPRING_TAP.easing}}
button.bt-look-theme{cursor:pointer}
button.bt-look-theme:active,.bt-look-theme-pick:active{transform:scale(.98)}
.bt-look-theme:not([data-on]):not(.bt-look-new):hover{border-color:color-mix(in srgb,var(--bt-ink) 26%,transparent)}
.bt-look-theme[data-on]{border-color:var(--bt-accent);box-shadow:0 0 0 1px var(--bt-accent)}
.bt-look-theme-pick{display:flex;flex-direction:column;width:100%;padding:0;margin:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-look-swatch{display:grid;grid-template-columns:30% 1fr;width:100%;height:52px;padding:0;border:0;background:none}
.bt-look-swatch span:first-child{background:var(--s)}
.bt-look-swatch span:last-child{position:relative;background:var(--m)}
.bt-look-swatch span:last-child::before{content:"";position:absolute;left:8px;top:9px;width:44%;height:10px;border-radius:999px;background:var(--b)}
.bt-look-swatch span:last-child::after{content:"";position:absolute;right:8px;bottom:9px;width:28%;height:10px;border-radius:999px;background:var(--a)}
.bt-look-tname{display:flex;flex-direction:column;gap:2px;padding:6px 8px;font-size:12px;line-height:16px;color:var(--bt-ink)}
.bt-swatch{transition:transform ${SPRING_TAP.duration}ms ${SPRING_TAP.easing},box-shadow .18s ease,border-color .18s ease}
.bt-swatch:hover{transform:scale(1.12)}
.bt-swatch:active{transform:scale(.92)}
@keyframes bt-swatch-pop{from{transform:scale(.84)}}
.bt-swatch[aria-pressed=true],.bt-swatch[data-on=true]{animation:bt-swatch-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing}}
.bt-look-well{width:28px;height:28px;padding:0;border:.5px solid var(--bt-line-2);border-radius:8px;background:none;cursor:pointer}
.bt-look-well::-webkit-color-swatch-wrapper{padding:0}
.bt-look-well::-webkit-color-swatch{border:0;border-radius:8px}
body[data-bt-effects=off] :is(.bt-swatch,.bt-look-theme){animation:none;transition:none}
@media (prefers-reduced-motion:reduce){.bt-swatch,.bt-look-theme{animation:none;transition:none}}
`
