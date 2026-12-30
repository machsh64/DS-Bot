// The rows and the portal of transcript cards: `DeepViewRow` and `IntoTranscript`, re-exported
// by `./deep-view.js`. `DeepViewFileRows` is in `./file-rows.js`, for the first screen.
import { createElement as h, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRightIcon } from '../icons.js'
import { t } from '../i18n.js'
import { Collapse } from './collapse.js'

// Unified collapsible row for tool calls, status events, change summaries, and plan records.
// Freezes `.dsb-tool*` DOM and data attributes so all tool views share one row primitive.
export function DeepViewRow({
  icon = null,
  label,
  summary = null,
  summaryTitle = undefined,
  badges = null,
  headerAction = null,
  phase = undefined,
  isError = false,
  duration = null,
  expanded = false,
  onToggle = null,
  hasBody = false,
  showChevron = true,
  collapsible = true,
  tone = undefined,
  className = '',
  headClassName = '',
  headTitle = undefined,
  headDataAttrs = null,
  dataAttrs = null,
  children = null,
}) {
  const running = phase === 'preparing' || phase === 'start'
  const interactive = hasBody || typeof onToggle === 'function'
  const headContent = [
    h('span', { key: 'dot', className: 'dsb-tool-dot', 'aria-hidden': true }),
    icon ? h('span', { key: 'ico', className: 'dsb-tool-icon', 'aria-hidden': true }, typeof icon === 'function' ? h(icon) : icon) : null,
    h('span', { key: 'name', className: 'dsb-tool-name' }, label),
    summary ? h('span', { key: 'sum', className: 'dsb-tool-summary', title: summaryTitle ?? (typeof summary === 'string' ? summary : undefined) }, summary) : null,
    h('span', { key: 'meta', className: 'dsb-tool-meta' },
      badges,
      running ? h('span', { className: 'dsb-tool-state' }, t('Running'))
        : isError && (!badges || (Array.isArray(badges) && badges.length === 0)) ? h('span', { className: 'dsb-tool-state' }, t('Error'))
          : duration ? h('span', { className: 'dsb-tool-time' }, duration) : null,
      hasBody && showChevron ? h('span', { className: 'dsb-tool-chev', 'aria-hidden': true }, h(ChevronRightIcon)) : null),
  ]
  const headButton = interactive
    ? h('button', {
        type: 'button',
        className: headClassName ? `dsb-tool-head ${headClassName}` : 'dsb-tool-head',
        title: headTitle,
        'aria-expanded': hasBody && collapsible ? expanded : undefined,
        onClick: onToggle,
        ...headDataAttrs,
      }, ...headContent)
    : h('div', {
        className: headClassName ? `dsb-tool-head ${headClassName}` : 'dsb-tool-head',
        title: headTitle,
        ...headDataAttrs,
      }, ...headContent)

  return h('div', {
    className: className ? `dsb-tool ${className}` : 'dsb-tool',
    'data-phase': phase,
    'data-error': isError || undefined,
    'data-open': expanded ? '' : undefined,
    'data-tone': tone,
    ...dataAttrs,
  },
  headerAction
    ? h('div', { className: 'dsb-tool-head-row' },
        headButton,
        h('div', { className: 'dsb-tool-head-action' }, headerAction))
    : headButton,
  hasBody
    ? (collapsible
        ? h(Collapse, { open: expanded }, expanded ? h('div', { className: 'dsb-tool-body' }, children) : null)
        : (expanded ? h('div', { className: 'dsb-tool-body' }, children) : null))
    : null)
}

const DEFAULT_COLUMN_SELECTORS = Object.freeze({
  center: '[data-bt-center], .dsb-chat',
  flow: '[data-bt-flow]',
  seat: '[data-bt-composer], .dsb-composer-root',
})

function findColumnCenter(anchor, selectors) {
  if (!anchor || typeof anchor.closest !== 'function') return null
  return anchor.closest(selectors.center) ?? null
}

function findColumnFlow(center, selectors) {
  if (!center || typeof center.querySelector !== 'function') return null
  return center.querySelector(selectors.flow) ?? null
}

function findComposerSeat(center, anchor, selectors) {
  return center?.querySelector?.(selectors.seat)
    ?? anchor?.closest?.(selectors.seat)
    ?? null
}

function movePreservingFocus(host, move) {
  const doc = host?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const active = doc?.activeElement ?? null
  const inside = Boolean(active && typeof host.contains === 'function' && host.contains(active))
  let selStart = null
  let selEnd = null
  let selDir = undefined
  if (inside && typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
    selStart = active.selectionStart
    selEnd = active.selectionEnd
    selDir = active.selectionDirection
  }
  move()
  if (inside && doc?.activeElement !== active && typeof active.focus === 'function') {
    try { active.focus({ preventScroll: true }) } catch { active.focus() }
    if (selStart !== null && selEnd !== null && typeof active.setSelectionRange === 'function') {
      try { active.setSelectionRange(selStart, selEnd, selDir) } catch { /* non-selectable input */ }
    }
  }
}

/**
 * Persistent unmount-free portal host that projects its children into the current
 * column's transcript flow, or before the composer seat when `blank` is true and no
 * flow exists yet. Never inserts into the composer's own dock when no column center is found.
 */
export function IntoTranscript({ blank = false, selectors = DEFAULT_COLUMN_SELECTORS, children }) {
  const anchorRef = useRef(null)
  const hostRef = useRef(null)
  if (hostRef.current === null && typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const el = document.createElement('div')
    el.className = 'bt-tail-host'
    el.style.display = 'contents'
    hostRef.current = el
  }

  useLayoutEffect(() => {
    const host = hostRef.current
    const anchor = anchorRef.current
    if (!host || !anchor) return undefined

    const detach = () => {
      if (typeof host.remove === 'function') host.remove()
      else host.parentNode?.removeChild?.(host)
    }

    const place = () => {
      const center = findColumnCenter(anchor, selectors)
      if (center === null) {
        // Never mount business cards into the composer's input dock when no
        // conversation column center exists; detach host while keeping React mounted.
        host.classList?.remove('bt-tail-blank-mode')
        if (host.parentNode !== null) detach()
        return
      }
      const flow = findColumnFlow(center, selectors)
      if (flow !== null) {
        host.classList?.remove('bt-tail-blank-mode')
        if (host.parentNode !== flow) {
          movePreservingFocus(host, () => flow.appendChild(host))
        }
        return
      }
      if (blank === true) {
        const seat = findComposerSeat(center, anchor, selectors)
        if (seat?.parentNode) {
          host.classList?.add('bt-tail-blank-mode')
          if (host.parentNode !== seat.parentNode || host.nextSibling !== seat) {
            movePreservingFocus(host, () => seat.parentNode.insertBefore(host, seat))
          }
          return
        }
      }
      if (host.parentNode !== null) detach()
    }

    place()
    if (typeof MutationObserver !== 'function') {
      return detach
    }
    const target = findColumnCenter(anchor, selectors) ?? anchor.parentElement
    if (target === null) {
      return detach
    }
    const observer = new MutationObserver(() => {
      const center = findColumnCenter(anchor, selectors)
      const flowNow = findColumnFlow(center, selectors)
      // O(1) streaming fast path: flow exists and host is already mounted inside it.
      if (flowNow !== null && host.parentNode === flowNow) return
      if (flowNow === null && !blank && host.parentNode === null) return
      if (flowNow === null && blank) {
        const seat = findComposerSeat(center, anchor, selectors)
        if (seat?.parentNode && host.parentNode === seat.parentNode && host.nextSibling === seat) return
      }
      place()
    })
    observer.observe(target, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      detach()
    }
  }, [blank, selectors.center, selectors.flow, selectors.seat])

  return h('span', { ref: anchorRef, className: 'bt-tail-anchor', hidden: true },
    hostRef.current !== null ? createPortal(children, hostRef.current) : children)
}
