import { useEffect, useLayoutEffect, useRef } from 'react'

export const useSafeLayoutEffect = (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof useLayoutEffect === 'function')
  ? useLayoutEffect
  : useEffect

// Ref-counted inert locks shared across SettingsTour and foreground modals
// (ShortcutsDialog, PresetConfigModal, etc.) so overlapping mount/unmount and
// MutationObserver timing never clobbers another modal's background isolation.
const inertLocks = new WeakMap()

export function acquireInert(element) {
  if (!element || typeof element !== 'object') return
  const existing = inertLocks.get(element)
  if (existing) {
    existing.count += 1
    element.inert = true
    return
  }
  inertLocks.set(element, { count: 1, initial: Boolean(element.inert) })
  element.inert = true
}

export function releaseInert(element) {
  if (!element || typeof element !== 'object') return
  const existing = inertLocks.get(element)
  if (!existing) return
  existing.count -= 1
  if (existing.count <= 0) {
    inertLocks.delete(element)
    element.inert = existing.initial
  }
}

export function useInert(ref, active) {
  useSafeLayoutEffect(() => {
    const element = ref.current
    if (!active || !element) return undefined
    acquireInert(element)
    return () => releaseInert(element)
  }, [ref, active])
}

// -------------------------------------------------------------------------
// Overlays: new chat, bot exchange, details drawer, context menu

// Escape closes only the newest open layer at the highest priority, so a dialog,
// menu, or inline editor over the details pane does not take the pane down with it.
export const ESCAPE_PRIORITY = {
  PANEL: -1,
  DRAWER: 0,
  DIALOG: 0,
  ISLAND: 2,
  TOUR: 5,
  PALETTE: 10,
  INLINE_ACTION: 12,
  MENU: 15,
  SHORTCUTS: 20,
  MODAL_CHILD: 30,
  SELECT_MENU: 35,
  LIGHTBOX: 40,
  ALERT: 40,
  RECORDING: 100,
}

export const CAPTURE_ESCAPE_MIN_PRIORITY = ESCAPE_PRIORITY.INLINE_ACTION

const escapeLayers = []
export function hasEscapeLayer() {
  return escapeLayers.length > 0
}

// True when Settings owns the active keyboard modal layer (not covered by another
// non-leaving modal dialog such as ShortcutsDialog, PresetModal, or a DSH modal).
export function settingsOwnsKeyboard(dialog, doc = typeof document === 'undefined' ? null : document) {
  if (dialog && dialog.isConnected === false) return false
  if (!doc || typeof doc.querySelectorAll !== 'function') return true
  for (const modal of doc.querySelectorAll('[aria-modal="true"], [role="alertdialog"]')) {
    if (modal === dialog) continue
    if (dialog && typeof dialog.contains === 'function' && dialog.contains(modal)) continue
    // `dialog` may be a box inside its own modal, like the Settings window's pages.
    if (dialog && typeof modal.contains === 'function' && modal.contains(dialog)) continue
    if (typeof modal.closest === 'function' && modal.closest('[data-leaving]')) continue
    return false
  }
  return true
}
const topEscapeLayer = () => {
  let top = null
  for (const layer of escapeLayers) {
    if (top === null || layer.priority >= top.priority) top = layer
  }
  return top
}
export function topEscapePriority() {
  const top = topEscapeLayer()
  return top === null ? -Infinity : top.priority
}
const isEscapeEvent = (event) => !event.defaultPrevented && event.key === 'Escape' && !event.isComposing && event.keyCode !== 229

// Transient menus, popovers, selects, shortcuts, lightboxes, and shortcut recording
// handle Escape during `document` capture so they run BEFORE DSH's `Modal` (`useModalLayer`
// listens on `document` bubble in plugin mode). Lower dialog/tour/panel layers stay on
// `window` bubble so a DSH `Modal` or `Menu` opened above Settings still closes first.
const onCaptureEscapeKey = (event) => {
  if (!isEscapeEvent(event)) return
  const top = topEscapeLayer()
  if (!top || top.priority < CAPTURE_ESCAPE_MIN_PRIORITY) return
  event.preventDefault?.()
  event.stopPropagation?.()
  top.ref.current()
}
const onBubbleEscapeKey = (event) => {
  if (!isEscapeEvent(event)) return
  const top = topEscapeLayer()
  if (!top) return
  event.preventDefault?.()
  event.stopPropagation?.()
  top.ref.current()
}
let listening = false
let captureTarget = null
const attachEscapeListeners = () => {
  if (listening) return
  listening = true
  captureTarget = typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null
  if (captureTarget) captureTarget.addEventListener('keydown', onCaptureEscapeKey, true)
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onBubbleEscapeKey, false)
  }
}
const detachEscapeListeners = () => {
  if (!listening) return
  listening = false
  if (captureTarget) captureTarget.removeEventListener('keydown', onCaptureEscapeKey, true)
  captureTarget = null
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('keydown', onBubbleEscapeKey, false)
  }
}
export function useEscape(onClose, active = true, { priority = 0 } = {}) {
  const ref = useRef(onClose)
  ref.current = onClose
  useEffect(() => {
    if (!active) return undefined
    const layer = { ref, priority }
    if (escapeLayers.length === 0) attachEscapeListeners()
    escapeLayers.push(layer)
    return () => {
      const index = escapeLayers.indexOf(layer)
      if (index !== -1) escapeLayers.splice(index, 1)
      if (escapeLayers.length === 0) detachEscapeListeners()
    }
  }, [active, priority])
}

// Separate close-surface stack for Cmd/Ctrl+W (lightboxes, modals, drawers) so transient
// menus, popovers, inline editors, and the blanket right-panel Escape handler never hijack
// granular tab/overlay closing.
const closeLayers = []
export function hasCloseLayer() {
  return closeLayers.length > 0
}
export function closeTopCloseLayer() {
  let top = null
  for (const layer of closeLayers) {
    if (top === null || layer.priority >= top.priority) top = layer
  }
  if (!top) return false
  top.ref.current?.()
  return true
}
export function useCloseLayer(onClose, active = true, { priority = 0 } = {}) {
  const ref = useRef(onClose)
  ref.current = onClose
  useEffect(() => {
    if (!active) return undefined
    const layer = { ref, priority }
    closeLayers.push(layer)
    return () => {
      const index = closeLayers.indexOf(layer)
      if (index !== -1) closeLayers.splice(index, 1)
    }
  }, [active, priority])
}
