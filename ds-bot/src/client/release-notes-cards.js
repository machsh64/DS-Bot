// One release, one ordered deck. Only the face-up card can commit a choice.
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FOIL } from '../shared/release-foil.js'
import { safeHttpsUrl } from '../shared/release-notes.js'
import { t } from './i18n.js'
import { ArrowUpRightIcon, ChevronLeftIcon, ChevronRightIcon, SlidersIcon, CheckIcon } from './icons.js'
import { SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, reducedEffects, spring } from './motion.js'
import { ReleaseFoil } from './release-foil.js'
import { installCompiledStyles } from './style-install.js'
import { Segmented, Switch } from './ui/controls.js'

// Allowlisted preference actions that declarative release-notes.json cards may bind to.
// Unknown keys fail closed (rendering the card copy without mutating host state).
export const FEATURE_ACTION_REGISTRY = Object.freeze({
  settingsLayout: {
    kind: 'choice',
    read: ctx => (ctx?.prefs?.settingsExpanded === false ? 'intent' : 'legacy'),
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (value, actions) => actions.setPrefs({ settingsExpanded: value === 'legacy' }),
  },
  updateChannel: {
    kind: 'choice',
    read: ctx => (ctx?.updateChannel === 'alpha' ? 'alpha' : 'stable'),
    source: ctx => ctx?.updateChannel,
    isAvailable: (ctx, actions) => (
      (ctx?.updateChannel === 'stable' || ctx?.updateChannel === 'alpha')
      && typeof actions?.setOwnAppUpdateChannel === 'function'
    ),
    canWrite: (ctx, actions) => (
      (ctx?.updateChannel === 'stable' || ctx?.updateChannel === 'alpha')
      && typeof actions?.setOwnAppUpdateChannel === 'function'
    ),
    write: (value, actions) => actions.setOwnAppUpdateChannel(value === 'alpha' ? 'alpha' : 'stable'),
    clearOnSettle: true,
    isWriteAccepted: (result, expected) => result === undefined || (typeof result === 'object' && result !== null && result.channel === expected),
    fallbackPreviewValue: 'alpha',
    fallbackLink: true,
  },
  enterToSend: {
    kind: 'toggle',
    read: ctx => ctx?.prefs?.enterToSend !== false,
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (on, actions) => actions.setPrefs({ enterToSend: Boolean(on) }),
  },
  memoryAutoRecall: {
    kind: 'toggle',
    read: ctx => ctx?.prefs?.memoryAutoRecall !== false,
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (on, actions) => actions.setPrefs({ memoryAutoRecall: Boolean(on) }),
  },
})

// Ref-counted lazy style installation so desktop cold start pays zero bytes when
// the release-notes dialog is closed, and both desktop and plugin host stay styled.
let styleMountCount = 0
let disposeStyles = null

function useReleaseNotesCardsStyles() {
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined
    if (styleMountCount === 0) {
      disposeStyles = installCompiledStyles(RELEASE_NOTES_CARDS_CSS, 'release-notes-cards')
    }
    styleMountCount += 1
    return () => {
      styleMountCount = Math.max(0, styleMountCount - 1)
      if (styleMountCount === 0 && disposeStyles) {
        disposeStyles()
        disposeStyles = null
      }
    }
  }, [])
}

function resolveActionBinding(action) {
  if (!action || action.type === 'navigate') return null
  if (!Object.prototype.hasOwnProperty.call(FEATURE_ACTION_REGISTRY, action.key)) return null
  const binding = FEATURE_ACTION_REGISTRY[action.key]
  if (!binding || binding.kind !== action.type) return null
  return binding
}

function FeatureCardSlide({ card, changelogHref, position, number, total, leaving, prefs, updateChannel, readOnly, actions, onClose }) {
  const active = position === 0
  const action = card.action ?? null
  const binding = resolveActionBinding(action)
  const ctx = { prefs, updateChannel }
  const bindingAvailable = binding
    ? (typeof binding.isAvailable === 'function' ? binding.isAvailable(ctx, actions) : true)
    : false
  const authSource = binding?.source ? binding.source(ctx) : prefs

  const liveValue = (() => {
    if (!action) return undefined
    if (binding && bindingAvailable) return binding.read(ctx)
    if (binding && !bindingAvailable && binding.fallbackPreviewValue !== undefined) return binding.fallbackPreviewValue
    if (action.type === 'choice') return action.defaultValue ?? action.options[0]?.value
    if (action.type === 'toggle') return action.defaultValue ?? false
    return undefined
  })()

  // Optimistic local state keeps controls responsive while persistence runs,
  // and relinquishes control once authoritative state settles or updates.
  const [pending, setPending] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // Clear local override once authoritative state matches or updates after the write settles.
  useEffect(() => {
    if (pending === null) return
    if (!bindingAvailable || pending.value === liveValue || (pending.settled && authSource !== pending.sourceAtCommit)) {
      setPending(null)
    }
  }, [pending, bindingAvailable, liveValue, authSource])

  const displayValue = pending !== null ? pending.value : liveValue
  const canPersist = !readOnly
    && Boolean(binding)
    && bindingAvailable
    && (typeof binding.canWrite === 'function' ? binding.canWrite(ctx, actions) : typeof actions?.setPrefs === 'function')
  const canNavigate = !readOnly && action?.type === 'navigate' && typeof actions?.openSettings === 'function'
  const safeFallbackHref = safeHttpsUrl(changelogHref)
  const showFallbackLink = Boolean(binding && !bindingAvailable && binding.fallbackLink === true && safeFallbackHref)
  const showChoiceControl = action?.type === 'choice' && Boolean(binding) && bindingAvailable
  const showToggleControl = action?.type === 'toggle' && Boolean(binding) && bindingAvailable

  const commitValue = (nextValue) => {
    if (leaving || !active || saving || !canPersist || nextValue === displayValue) return
    const previousPending = pending
    const commitToken = { value: nextValue, settled: false, sourceAtCommit: authSource }
    setError('')
    setPending(commitToken)
    setSaving(true)
    void Promise.resolve()
      .then(() => binding.write(nextValue, actions))
      .then((result) => {
        if (!mountedRef.current) return
        if (typeof binding.isWriteAccepted === 'function' && !binding.isWriteAccepted(result, nextValue)) {
          setPending(previousPending)
          setSaving(false)
          setError(t('Could not save. Try again.'))
          return
        }
        setSaving(false)
        setPending((cur) => {
          if (cur !== commitToken) return cur
          return binding.clearOnSettle ? null : { ...cur, settled: true }
        })
      })
      .catch(() => {
        if (!mountedRef.current) return
        setPending(previousPending)
        setSaving(false)
        setError(t('Could not save. Try again.'))
      })
  }

  const handleNavigate = () => {
    if (leaving || !active || !canNavigate || action?.type !== 'navigate') return
    onClose?.()
    actions.openSettings(action.page, action.targetId)
  }

  const statusText = (() => {
    if (!action || !binding || !bindingAvailable) return ''
    if (action.type === 'choice') {
      const matched = action.options.find(opt => opt.value === displayValue)
      return matched?.statusLabel ?? ''
    }
    if (action.type === 'toggle') {
      return displayValue ? (action.onLabel ?? '') : (action.offLabel ?? '')
    }
    return ''
  })()

  const tabIndex = active ? undefined : -1
  const settings = binding === FEATURE_ACTION_REGISTRY.settingsLayout
  return h('article', {
    className: 'bt-rn-slide',
    'data-card-id': card.id,
    'data-value': displayValue !== undefined ? String(displayValue) : undefined,
    'data-active': active ? 'true' : 'false',
    'data-place': position < 0 ? 'drawn' : Math.min(3, position),
    style: { zIndex: total - number },
    'aria-hidden': active ? undefined : true,
  },
  h('div', { className: 'bt-rn-card-panel' },
    position >= -1 && position <= 2 ? h(ReleaseFoil, { preview: card.preview }) : null,
    h('span', { className: 'bt-rn-number', 'aria-hidden': true },
      String(number).padStart(2, '0'), ' / ', String(total).padStart(2, '0')),
    settings ? h('button', {
      type: 'button',
      className: 'bt-rn-settings',
      tabIndex,
      disabled: readOnly || saving || typeof actions?.openSettings !== 'function',
      'aria-label': t('Open settings'),
      onClick: () => {
        if (!active || leaving) return
        onClose?.()
        actions.openSettings('overview', null, { reopen: true })
      },
    }, displayValue === 'legacy' ? t('All settings') : t('What would you like to change?'), h(SlidersIcon)) : null,
    h('div', { className: 'bt-rn-card-copy' },
      h('h3', { className: 'bt-rn-card-title' }, card.title),
      card.summary ? h('p', { className: 'bt-rn-card-summary' }, card.summary) : null),
    statusText ? h('span', { className: 'bt-rn-card-status' }, statusText) : null,
    action?.type === 'navigate'
      ? h('button', {
          type: 'button',
          tabIndex,
          className: 'bt-soft bt-soft-sm bt-rn-card-cta',
          disabled: !canNavigate,
          onClick: handleNavigate,
        }, h('span', null, action.label), h(ArrowUpRightIcon))
      : null,
    showFallbackLink
      ? h('a', {
          tabIndex,
          className: 'bt-soft bt-soft-sm bt-rn-card-cta bt-rn-card-cta-link',
          href: safeFallbackHref,
          target: '_blank',
          rel: 'noopener noreferrer',
          onClick: (event) => { if (leaving || !active) event.preventDefault() },
        }, h('span', null, t('View releases')), h(ArrowUpRightIcon))
      : null,
    showChoiceControl
      ? h(Segmented, {
          label: card.title,
          value: displayValue,
          className: 'bt-rn-card-seg',
        }, action.options.map(option => h('button', {
          key: option.value,
          type: 'button',
          tabIndex,
          'aria-pressed': displayValue === option.value,
          disabled: !canPersist || saving,
          onClick: () => commitValue(option.value),
        }, displayValue === option.value ? h(CheckIcon) : null, option.label)))
      : null,
    showToggleControl
      ? h('div', { className: 'bt-rn-card-toggle' },
          h('span', { className: 'bt-rn-card-toggle-label' },
            displayValue ? (action.onLabel || t('Enabled')) : (action.offLabel || t('Disabled'))),
          h(Switch, {
            label: card.title,
            on: Boolean(displayValue),
            disabled: !active || !canPersist || saving,
            onChange: next => commitValue(Boolean(next)),
          }))
      : null,
    error ? h('p', { className: 'bt-rn-card-error', role: 'alert' }, error) : null))
}

export function ReleaseNotesCardCarousel({
  cards = [],
  focusRef,
  changelogHref = null,
  leaving = false,
  prefs = null,
  updateChannel = null,
  readOnly = false,
  actions = null,
  onClose = null,
}) {
  useReleaseNotesCardsStyles()
  const count = cards.length
  const [index, setIndex] = useState(0)
  const safeIndex = count === 0 ? 0 : Math.min(index, count - 1)
  const localRef = useRef(null)
  const carouselRef = focusRef ?? localRef
  const dragRef = useRef(null)

  useEffect(() => {
    setIndex(0)
  }, [count, cards[0]?.id])

  // If keyboard or pointer navigation hides the slide that currently holds focus,
  // move focus into the newly active slide (or the carousel container) so Tab order stays intact.
  useLayoutEffect(() => {
    const root = carouselRef.current
    if (!root || typeof document === 'undefined') return
    const dots = root.querySelector('.bt-rn-dots')
    const dot = dots?.querySelector('[aria-current=true]')
    if (dot && dots.scrollWidth > dots.clientWidth) dots.scrollLeft = dot.offsetLeft - (dots.clientWidth - dot.offsetWidth) / 2
    const activeEl = document.activeElement
    if (!activeEl || !root.contains(activeEl)) return
    const hiddenSlide = activeEl.closest?.('.bt-rn-slide[data-active="false"]')
    if (!hiddenSlide) return
    const activeSlide = root.querySelector('.bt-rn-slide[data-active="true"]')
    const nextFocusable = activeSlide?.querySelector('button:not(:disabled),a[href]')
    if (nextFocusable && typeof nextFocusable.focus === 'function') {
      nextFocusable.focus({ preventScroll: true })
    } else if (typeof root.focus === 'function') {
      root.focus({ preventScroll: true })
    }
  }, [safeIndex])

  if (count === 0) return null

  const hasMultiple = count > 1
  const canPrev = safeIndex > 0
  const canNext = safeIndex < count - 1

  const step = (delta) => {
    if (leaving) return
    setIndex(current => Math.max(0, Math.min(count - 1, current + delta)))
  }

  const handleKeyDown = (event) => {
    if (leaving || !hasMultiple) return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const tag = event.target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    if (event.key === 'ArrowLeft' && canPrev) {
      event.preventDefault()
      step(-1)
    } else if (event.key === 'ArrowRight' && canNext) {
      event.preventDefault()
      step(1)
    }
  }

  const handlePointerDown = (event) => {
    if (leaving || !hasMultiple || dragRef.current || event.isPrimary === false) return
    if (event.button !== undefined && event.button !== 0) return
    if (event.target?.closest?.('button,a,input,select,textarea')) return
    dragRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId }
    if (event.pointerId !== undefined) {
      try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* synthetic/unsupported */ }
    }
  }

  const reflect = (event) => {
    const drag = dragRef.current
    if (leaving || reducedEffects() || (drag && event.pointerId !== drag.pointerId)) return
    const node = event.currentTarget
    const box = node.getBoundingClientRect()
    if (!(box.width > 0) || !(box.height > 0)) return
    const x = Math.max(-1, Math.min(1, 2 * (event.clientX - box.left) / box.width - 1))
    const y = Math.max(-1, Math.min(1, 2 * (event.clientY - box.top) / box.height - 1))
    node.style.setProperty('--rn-x', String(x))
    node.style.setProperty('--rn-y', String(y))
    if (!drag) return
    const dx = event.clientX - drag.x
    if (Math.abs(dx) <= Math.abs(event.clientY - drag.y)) return
    const resistance = (dx < 0 ? canNext : canPrev) ? 1 : 0.14
    node.style.setProperty('--rn-drag', String(Math.tanh(dx / box.width) * resistance))
    node.dataset.dragging = ''
  }

  const resetLight = (node) => {
    node.style.removeProperty('--rn-x')
    node.style.removeProperty('--rn-y')
  }
  const matchesDrag = (drag, event) => (
    Boolean(drag) && (drag.pointerId === undefined || event.pointerId === undefined || event.pointerId === drag.pointerId)
  )
  const clearDrag = (event) => {
    const node = event.currentTarget
    if (!matchesDrag(dragRef.current, event)) return
    dragRef.current = null
    delete node.dataset.dragging
    node.style.removeProperty('--rn-drag')
    resetLight(node)
    if (event.pointerId !== undefined && node.hasPointerCapture?.(event.pointerId)) node.releasePointerCapture(event.pointerId)
  }

  const handlePointerUp = (event) => {
    const start = dragRef.current
    if (!matchesDrag(start, event)) return
    clearDrag(event)
    if (leaving || !hasMultiple) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.abs(dx) < 36 || Math.abs(dx) <= Math.abs(dy) * 1.2) return
    if (dx < 0 && canNext) step(1)
    else if (dx > 0 && canPrev) step(-1)
  }

  return h('div', {
    ref: carouselRef,
    tabIndex: -1,
    className: 'bt-rn-carousel-wrap',
    role: 'region',
    'aria-roledescription': hasMultiple ? 'carousel' : undefined,
    'aria-label': t('Feature highlights'),
    onKeyDown: handleKeyDown,
  },
  h('div', {
    className: 'bt-rn-carousel',
    onPointerDown: handlePointerDown,
    onPointerMove: reflect,
    onPointerLeave: event => { if (!dragRef.current) resetLight(event.currentTarget) },
    onPointerUp: handlePointerUp,
    onPointerCancel: clearDrag,
    onLostPointerCapture: clearDrag,
  },
  h('div', {
    className: 'bt-rn-track',
    'data-multiple': hasMultiple ? '' : undefined,
  }, cards.map((card, idx) => h(FeatureCardSlide, {
    key: card.id,
    card,
    changelogHref,
    position: idx - safeIndex,
    number: idx + 1,
    total: count,
    leaving,
    prefs,
    updateChannel,
    readOnly,
    actions,
    onClose,
  })))),
  h('span', { className: 'bt-rn-card-status', role: 'status' },
    t('Slide {current} of {total}', { current: safeIndex + 1, total: count }), ' ', cards[safeIndex].title),
  hasMultiple
    ? h('div', { className: 'bt-rn-controls' },
        h('button', {
          type: 'button',
          className: 'bt-rn-nav bt-rn-nav-prev',
          'aria-label': t('Previous feature'),
          disabled: !canPrev,
          onClick: () => step(-1),
        }, h(ChevronLeftIcon)),
        h('div', { className: 'bt-rn-dots', role: 'group', 'aria-label': t('Feature highlights') },
          cards.map((card, idx) => h('button', {
            key: card.id,
            type: 'button',
            className: 'bt-rn-dot-btn',
            'aria-label': t('Slide {current} of {total}', { current: idx + 1, total: count }),
            'aria-current': idx === safeIndex ? 'true' : undefined,
            onClick: () => { if (!leaving) setIndex(idx) },
          }, h('span', { className: 'bt-rn-dot-pill', 'aria-hidden': true })))),
        h('button', {
          type: 'button',
          className: canNext ? 'bt-rn-nav bt-rn-nav-next' : 'bt-rn-nav bt-rn-nav-next bt-rn-ok',
          title: canNext ? t('Next feature') : undefined,
          onClick: () => {
            if (canNext) step(1)
            else if (!leaving) onClose?.()
          },
        }, canNext ? t('Draw next card') : t('Got it'), canNext ? h(ChevronRightIcon) : h(CheckIcon)))
    : null)
}

export const RELEASE_NOTES_CARDS_CSS = `
.bt-rn-dialog-rich{width:min(458px,100%);max-height:min(740px,calc(100dvh - 48px))}
.bt-rn-dialog-rich .bt-rn-body{padding:0 20px 12px;overflow-x:hidden}
.bt-rn-dialog-rich .bt-rn-section{gap:6px;min-width:0}
.bt-rn-dialog-rich .bt-rn-head{padding-bottom:4px}
.bt-rn-more summary{cursor:pointer;text-align:center;color:var(--bt-ink-2);font-size:13px;line-height:30px}
.bt-rn-more .bt-rn-section{gap:12px;padding:8px 2px 14px}
.bt-rn-carousel-wrap{min-width:0;outline:none}
.bt-rn-carousel{position:relative;touch-action:pan-y pinch-zoom;user-select:none;isolation:isolate}
.bt-rn-track{display:grid;margin:auto;max-width:368px;padding:30px 0 18px;perspective:1100px}
.bt-rn-track[data-multiple]{cursor:grab}
.bt-rn-slide{position:relative;grid-area:1/1;min-width:0;display:flex;pointer-events:none;transform-origin:50% 86%;transition:${spring(SPRING_SLIDE,'transform')},opacity .18s ease}
.bt-rn-slide[data-place="3"]{visibility:hidden}
.bt-rn-slide[data-place="2"]{transform:translateY(-14px) rotate(4deg) scale(.963)}
.bt-rn-slide[data-place="1"]{transform:translateY(-7px) rotate(-4deg) scale(.98)}
.bt-rn-slide[data-place="0"]{pointer-events:auto;transform:translateX(calc(100% * var(--rn-drag,0))) rotate(calc(12deg * var(--rn-drag,0))) rotateY(calc(4deg * var(--rn-x,0))) rotateX(calc(-3deg * var(--rn-y,0)))}
.bt-rn-slide[data-place=drawn]{opacity:0;transform:translate(-102%,-6%) rotate(-14deg)}
.bt-rn-carousel[data-dragging] .bt-rn-slide[data-active=true]{transition:none;cursor:grabbing}
.bt-rn-slide:is([data-place="1"],[data-place="2"]) .bt-rn-number{opacity:0}
.bt-rn-card-panel{
  --bt-rn-gilt:linear-gradient(124deg,${FOIL.gold.join(',')},${FOIL.gold.join(',')});
  --bt-rn-glint:${FOIL.glint};
  --bt-rn-paper:var(--bt-solid-main,var(--bt-main));
  position:relative;isolation:isolate;overflow:hidden;flex:1;min-width:0;display:flex;flex-direction:column;
  border:2px solid transparent;border-radius:22px;padding:0 22px 22px;
  background:linear-gradient(var(--bt-rn-paper),var(--bt-rn-paper)) padding-box,var(--bt-rn-gilt) border-box;
  box-shadow:0 9px 15px -5px rgba(0,0,0,.17),0 2px 5px rgba(0,0,0,.12)}
.bt-rn-card-panel::before{content:"";position:absolute;inset:0;pointer-events:none;opacity:.11;background:linear-gradient(113deg,transparent 16%,var(--bt-ink-sky) 35%,var(--bt-rn-glint) 50%,var(--bt-ink-violet) 62%,transparent 82%);mask:linear-gradient(transparent 50%,#000)}
.bt-rn-card-panel::after{content:"";position:absolute;inset:6px;border-radius:16px;border:1px solid transparent;background:var(--bt-rn-gilt) border-box;mask:linear-gradient(currentColor 0 0) padding-box,linear-gradient(currentColor 0 0);mask-composite:exclude;pointer-events:none;opacity:.82}
.bt-rn-print{position:relative;display:grid;place-items:center;margin:0 -22px;overflow:hidden;aspect-ratio:400/248;pointer-events:none}
.bt-rn-print>svg,.bt-rn-print::after{position:absolute;inset:0;width:100%;height:100%}
.bt-rn-print::after{content:"";height:calc(100% + 1px);background:linear-gradient(transparent 62%,var(--bt-rn-paper) 98%)}
.bt-rn-cast{position:absolute;top:43.5%;display:flex;align-items:center;translate:calc(5px * var(--rn-x,0)) calc(-50% + 4px * var(--rn-y,0));transition:${spring(SPRING_SLIDE,'translate')};filter:drop-shadow(0 4px 3px rgba(0,0,0,.17))}
.bt-rn-cast .bt-mark:only-child{rotate:-12deg}
.bt-rn-cast .bt-mark:nth-child(2){translate:0 -18px;margin-inline:-10px;z-index:1}
.bt-rn-shine{position:absolute;inset:-50%;mix-blend-mode:screen;opacity:.43;translate:calc(23% * var(--rn-x,0)) calc(15% * var(--rn-y,0));transition:${spring(SPRING_SLIDE,'translate')};background:repeating-linear-gradient(123deg,transparent 11%,${FOIL.spectrum.map((ink, i) => ink + ' ' + (16 + i * 1.7) + '%').join(',')},transparent 28%,transparent 33%);mask:linear-gradient(transparent 22%,#000 54%,rgba(0,0,0,.47) 78%)}
.bt-rn-number{position:absolute;top:18px;left:22px;font:600 12px/18px var(--bt-mono,monospace);letter-spacing:.08em;color:var(--bt-rn-glint);text-shadow:0 1px 3px rgba(0,0,0,.5)}
.bt-rn-settings{position:relative;display:flex;align-items:center;justify-content:space-between;gap:8px;margin:-56px 6px 0;padding:0 15px 0 18px;min-height:46px;border-radius:999px;border:1px solid var(--bt-line);background:var(--bt-rn-paper);box-shadow:0 7px 19px -5px rgba(0,0,0,.17),0 2px 3px rgba(0,0,0,.08);color:var(--bt-ink-2);font:inherit;font-size:14px;cursor:pointer}
.bt-rn-settings svg{width:20px;height:20px;flex:none}
.bt-rn-settings:hover:not(:disabled){color:var(--bt-ink);border-color:var(--bt-line-2)}
.bt-rn-settings:disabled{cursor:default}
.bt-rn-card-copy{position:relative;flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:8px;margin:16px 0 20px;text-wrap:balance;overflow-wrap:anywhere}
.bt-rn-card-title{margin:0;font-size:22px;line-height:30px;font-weight:600;letter-spacing:-.02em;color:var(--bt-ink)}
.bt-rn-card-summary{margin:0;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
.bt-rn-card-status{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
.bt-rn-card-seg.bt-seg{width:100%;padding:3px;border-radius:12px}
.bt-rn-card-seg.bt-seg button{flex:1 1 0;min-width:0;min-height:34px;line-height:18px;padding:5px 4px;white-space:normal;overflow-wrap:anywhere;text-wrap:balance}
.bt-rn-card-seg button svg{width:14px;height:14px;display:inline;vertical-align:-2px;margin-inline-end:4px}
.bt-rn-card-toggle{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 10px;border-radius:8px;background:var(--bt-sidebar)}
.bt-rn-card-toggle-label{font-size:13px;line-height:18px}
.bt-rn-card-cta.bt-soft{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;text-decoration:none;font-size:13px}
.bt-rn-card-cta svg{width:15px;height:15px}
.bt-rn-card-error{margin:6px 0 0;font-size:12px;line-height:16px;color:var(--bt-danger)}
.bt-rn-controls{display:flex;align-items:center;justify-content:center;gap:12px}
.bt-rn-nav,.bt-rn-dot-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-width:32px;height:32px;padding:0;border-radius:20px;border:1px solid var(--bt-line-2);background:var(--bt-main);font:inherit;font-size:13px;color:var(--bt-ink);cursor:pointer;transition:background-color .15s ease,opacity .15s ease,${spring(SPRING_TAP,'scale')}}
.bt-rn-nav.bt-rn-nav-next{padding:0 14px;min-width:104px;height:36px;white-space:nowrap;color:var(--bt-main);border-color:transparent;background:var(--bt-ink)}
.bt-rn-nav.bt-rn-nav-next:hover:not(:disabled){background:color-mix(in srgb,var(--bt-ink) 85%,var(--bt-main))}
.bt-rn-nav:hover:not(:disabled){background:var(--bt-hover)}
.bt-rn-nav:active:not(:disabled){scale:.95}
.bt-rn-nav:disabled{opacity:.35;cursor:default}
.bt-rn-carousel-wrap :is(button,a):focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-rn-nav svg{width:16px;height:16px}
.bt-rn-dots{position:relative;display:flex;align-items:center;min-width:0;overflow-x:auto;scrollbar-width:thin}
.bt-rn-dot-btn{min-width:28px;border:0;background:transparent}
.bt-rn-dot-pill{display:block;width:6px;height:6px;border-radius:999px;background:color-mix(in srgb,var(--bt-ink) 20%,transparent);transition:background-color .18s ease,${spring(SPRING_SHAPE,'width')}}
.bt-rn-dot-btn:hover .bt-rn-dot-pill{background:color-mix(in srgb,var(--bt-ink) 38%,transparent)}
.bt-rn-dot-btn[aria-current=true] .bt-rn-dot-pill{width:18px;background:var(--bt-ink)}
@media (max-width:460px){
  .bt-rn-dialog-rich .bt-rn-body{padding-inline:12px}
  .bt-rn-track{width:90%}
  .bt-rn-settings{font-size:13px;min-height:40px;margin:-42px 0 0;text-align:left;padding-inline:11px}
  .bt-rn-cast{scale:.76;transform-origin:center}
  .bt-rn-card-copy{margin:14px 0}
  .bt-rn-controls{gap:6px}
  .bt-rn-nav.bt-rn-nav-next{min-width:auto;padding-inline:10px}
  .bt-rn-card-panel{padding-inline:16px}
  .bt-rn-print{margin-inline:-16px}
  .bt-rn-card-seg.bt-seg button{font-size:12px}
  .bt-rn-number{font-size:11px;top:13px;left:15px}
}
body[data-bt-effects=off] :is(.bt-rn-slide,.bt-rn-nav,.bt-rn-dot-pill,.bt-rn-cast,.bt-rn-shine),body[data-bt-effects=reduced] :is(.bt-rn-slide,.bt-rn-nav,.bt-rn-dot-pill,.bt-rn-cast,.bt-rn-shine){transition:none}
@media (prefers-reduced-motion:reduce){
  .bt-rn-slide,.bt-rn-nav,.bt-rn-dot-pill,.bt-rn-cast,.bt-rn-shine{transition:none}
}
`
