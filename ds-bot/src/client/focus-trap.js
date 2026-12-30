// Keeps Tab inside the foreground modal. Apart from overlay-hooks.js, which loads at start:
// only dialogs and the settings tour need it.
import { useRef } from 'react'
import { acquireInert, releaseInert, useSafeLayoutEffect } from './overlay-hooks.js'
import { ownedPopups } from './popup-ownership.js'

const FOCUSABLE_SELECTOR = 'button,input,select,textarea,a[href],[tabindex],[contenteditable],summary,audio[controls],video[controls]'

function isElementFocusable(element, doc, requireRects) {
  if (!element || typeof element.focus !== 'function') return false
  if (element.tabIndex < 0) return false
  if (typeof element.matches === 'function' && element.matches(':disabled')) return false
  if (element.disabled === true || element.hidden === true) return false
  if (typeof element.closest === 'function' && (element.closest('[inert]') || element.closest('[hidden]'))) return false
  const style = doc?.defaultView?.getComputedStyle?.(element)
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
  if (requireRects && typeof element.getClientRects === 'function' && element.getClientRects().length === 0) return false
  return true
}

export function collectFocusableControls(roots, doc) {
  const seen = new Set()
  const controls = []
  for (const root of roots) {
    if (!root || typeof root.querySelectorAll !== 'function') continue
    const requireRects = typeof root.getClientRects === 'function' && root.getClientRects().length > 0
    const candidates = [root, ...root.querySelectorAll(FOCUSABLE_SELECTOR)]
    for (const element of candidates) {
      if (seen.has(element)) continue
      if (!isElementFocusable(element, doc, requireRects)) continue
      seen.add(element)
      controls.push(element)
    }
  }
  return controls
}

function activeModalsIn(doc) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return []
  return [...doc.querySelectorAll('[aria-modal="true"], [role="alertdialog"]')]
    .filter(modal => !(typeof modal.closest === 'function' && modal.closest('[data-leaving]')))
}

// Desktop-loaded shared modules use DS Bot's explicit `data-bt-*` contract; in DSH plugin
// mode `adapter-dsh.js` mirrors DSH's chat flow, scroll, and composer containers onto them.
// Popups registered via `registerPopupOwner()` portal onto `document.body` (or outside
// stream containers), so their mount/unmount already triggers sync via `target === doc?.body`
// or `!insideStream`.
const STREAM_MUTATION_CONTAINERS = '[data-bt-flow], [data-bt-scroll], [data-bt-composer]'
const MODAL_OR_POPUP_SELECTOR = '[aria-modal], [role="alertdialog"], [role="dialog"]'

function nodeTouchesModal(node) {
  if (!node || node.nodeType !== 1) return false
  if (typeof node.matches === 'function' && node.matches(MODAL_OR_POPUP_SELECTOR)) return true
  return node.firstElementChild !== null
    && typeof node.querySelector === 'function'
    && node.querySelector(MODAL_OR_POPUP_SELECTOR) !== null
}

// Skip high-frequency chat transcript / composer childList mutations unless an added or
// removed element carries a modal or dialog (`[aria-modal]`, `[role="alertdialog"]`,
// `[role="dialog"]`), preventing full-document
// querySelectorAll('[aria-modal="true"], [role="alertdialog"]') scans on every streamed token.
export function hasRelevantModalMutation(records, doc) {
  if (!Array.isArray(records) || records.length === 0) return true
  for (const record of records) {
    if (record.type === 'attributes') return true
    if (record.type !== 'childList') continue
    const target = record.target
    if (target === doc?.body) return true
    const insideStream = target?.nodeType === 1
      && typeof target.closest === 'function'
      && target.closest(STREAM_MUTATION_CONTAINERS) !== null
    if (!insideStream) return true
    for (const node of record.addedNodes ?? []) {
      if (nodeTouchesModal(node)) return true
    }
    for (const node of record.removedNodes ?? []) {
      if (nodeTouchesModal(node)) return true
    }
  }
  return false
}

function hasHigherModalThan(container, doc) {
  const modals = activeModalsIn(doc)
  if (modals.length === 0) return false
  let selfIdx = -1
  for (let i = 0; i < modals.length; i += 1) {
    const modal = modals[i]
    if (modal === container || (typeof container.contains === 'function' && container.contains(modal))) {
      selfIdx = i
    }
  }
  if (selfIdx < 0) return modals.length > 0
  for (let i = selfIdx + 1; i < modals.length; i += 1) {
    const modal = modals[i]
    if (modal === container || (typeof container.contains === 'function' && container.contains(modal))) continue
    return true
  }
  return false
}

// Traps Tab / Shift+Tab and isolates background siblings with ref-counted `inert`
// while a foreground modal (such as ShortcutsDialog or PresetConfigModal) is open.
export function useModalFocusTrap(containerRef, active = true, { initialFocusRef, isolateRootRef } = {}) {
  const trapActiveRef = useRef(false)
  useSafeLayoutEffect(() => {
    if (!active) return undefined
    const container = containerRef?.current ?? null
    const doc = container?.ownerDocument ?? (typeof document === 'undefined' ? null : document)
    if (!doc) return undefined

    trapActiveRef.current = true
    const returnFocus = doc.activeElement
    const restorePreviousFocus = () => {
      const activeEl = doc.activeElement
      const insideClosing = Boolean(container && typeof container.contains === 'function' && container.contains(activeEl))
      const shouldRestore = !activeEl || activeEl === doc.body || activeEl === doc.documentElement || insideClosing
      if (!shouldRestore) return
      const remainingModals = activeModalsIn(doc).filter(m => m !== container && !(container && typeof container.contains === 'function' && container.contains(m)))
      if (returnFocus && returnFocus.isConnected !== false && typeof returnFocus.focus === 'function' && !returnFocus.closest?.('[inert]')) {
        if (remainingModals.length === 0 || remainingModals.some(m => typeof m.contains === 'function' && m.contains(returnFocus))) {
          returnFocus.focus({ preventScroll: true })
          return
        }
      }
      const fallbackModal = remainingModals.at(-1)
      if (fallbackModal && !fallbackModal.closest?.('[inert]')) {
        const controls = collectFocusableControls([fallbackModal], doc)
        ;(controls[0] ?? fallbackModal).focus?.({ preventScroll: true })
      }
    }
    const restoreAfterCommit = () => {
      restorePreviousFocus()
      // React runs useLayoutEffect cleanups inside flushMutationEffects before
      // resetAfterCommit restores the pre-commit activeElement. While a closing
      // modal lingers in the DOM (e.g. exit animation), React can pull focus back
      // onto the still-connected leaving node right after cleanup; re-apply once
      // commit finishes so focus does not drop to document.body on unmount.
      if (container?.isConnected) {
        queueMicrotask(() => {
          if (trapActiveRef.current || doc.defaultView === null) return
          restorePreviousFocus()
        })
      }
    }

    if (!container || !doc.body || typeof doc.addEventListener !== 'function') {
      initialFocusRef?.current?.focus?.({ preventScroll: true })
      return () => {
        trapActiveRef.current = false
        restoreAfterCommit()
      }
    }

    const held = new Set()
    let allowedRoots = [container]
    let disposed = false

    const releaseAll = () => {
      for (const el of held) releaseInert(el)
      held.clear()
    }

    const isolateBody = (roots) => {
      const nextHeld = new Set()
      const walk = (element) => {
        if (!element || roots.includes(element)) return
        if (roots.some(root => typeof element.contains === 'function' && element.contains(root))) {
          for (const child of element.children ?? []) walk(child)
        } else {
          nextHeld.add(element)
        }
      }
      walk(doc.body)
      for (const el of nextHeld) {
        if (!held.has(el)) {
          acquireInert(el)
          held.add(el)
        }
      }
      for (const el of held) {
        if (!nextHeld.has(el)) {
          releaseInert(el)
          held.delete(el)
        }
      }
    }

    const focusInside = () => {
      const preferred = initialFocusRef?.current
      if (preferred && container.contains(preferred) && !preferred.closest?.('[inert]')) {
        preferred.focus?.({ preventScroll: true })
        return
      }
      const controls = collectFocusableControls(allowedRoots, doc)
      ;(controls[0] ?? container).focus?.({ preventScroll: true })
    }

    const isAllowed = (element) => Boolean(element) && allowedRoots.some(root => root.contains(element))

    const sync = () => {
      if (disposed) return
      if (hasHigherModalThan(container, doc)) {
        releaseAll()
        allowedRoots = [container]
        return
      }
      const popups = ownedPopups([container])
      allowedRoots = [container, ...popups]
      const isolationRoot = isolateRootRef?.current
      const isolationRoots = isolationRoot && typeof isolationRoot.contains === 'function' && isolationRoot.contains(container)
        ? [isolationRoot, ...popups]
        : allowedRoots
      isolateBody(isolationRoots)
      if (!isAllowed(doc.activeElement)) focusInside()
    }

    let syncQueued = false
    const scheduleSync = () => {
      if (disposed || syncQueued) return
      syncQueued = true
      queueMicrotask(() => {
        syncQueued = false
        if (!disposed) sync()
      })
    }

    const onFocusIn = () => {
      scheduleSync()
    }

    const onKeyDown = (event) => {
      if (event.key !== 'Tab') return
      if (hasHigherModalThan(container, doc)) return
      sync()
      const controls = collectFocusableControls(allowedRoots, doc)
      event.preventDefault()
      event.stopPropagation()
      if (controls.length === 0) {
        container.focus?.({ preventScroll: true })
        return
      }
      const current = controls.indexOf(doc.activeElement)
      const nextIndex = current < 0
        ? (event.shiftKey ? controls.length - 1 : 0)
        : (current + (event.shiftKey ? -1 : 1) + controls.length) % controls.length
      controls[nextIndex]?.focus?.({ preventScroll: true })
    }

    sync()
    const onMutate = (records) => {
      if (disposed || !hasRelevantModalMutation(records, doc)) return
      scheduleSync()
    }
    let observer = null
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutate)
      observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-leaving', 'aria-modal', 'role'] })
    }
    const win = doc.defaultView && doc.defaultView !== doc && typeof doc.defaultView.addEventListener === 'function' ? doc.defaultView : null
    const onWinKeyDown = (event) => {
      if (event.target === win) onKeyDown(event)
    }
    doc.addEventListener('focusin', onFocusIn, true)
    doc.addEventListener('keydown', onKeyDown, true)
    win?.addEventListener('keydown', onWinKeyDown, true)

    return () => {
      disposed = true
      trapActiveRef.current = false
      observer?.disconnect()
      doc.removeEventListener('focusin', onFocusIn, true)
      doc.removeEventListener('keydown', onKeyDown, true)
      win?.removeEventListener('keydown', onWinKeyDown, true)
      releaseAll()
      restoreAfterCommit()
    }
  }, [active, containerRef, initialFocusRef, isolateRootRef])
}
