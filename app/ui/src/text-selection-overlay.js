import { createElement as h, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { TextSelectionAction } from '../../../ds-bot/src/client/text-annotation.js'
import { ChatErrorBoundary } from './error-boundary.js'
import { readContainerSelection } from './text-selection.js'

const SELECTION_SESSION_STATE = Object.freeze({ removed: false, subagent: null })
const useSelectionSession = selector => selector(SELECTION_SESSION_STATE)
const selectionHostT = key => (key === 'quote.add' ? t('Quote') : t(key))

function isMacPlatform() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
}

async function copySelectedText(text) {
  if (!text) return false
  try {
    const ok = await writeClipboard(text)
    if (ok !== false) return true
  } catch { /* fall through to navigator.clipboard */ }
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* ignore */ }
  return false
}

export const TextSelectionOverlay = memo(function TextSelectionOverlay({
  sessionId,
  containerRef,
  insertQuoteRef,
  canQuote = true,
  actions,
  useRoster,
  captureOnMount = false,
}) {
  const [selection, setSelection] = useState(null)
  const [box, setBox] = useState(null)
  const hostRef = useRef(null)
  const seqRef = useRef(0)
  const interactingRef = useRef(false)
  const didMountCaptureRef = useRef(false)

  const dismiss = useCallback(() => {
    interactingRef.current = false
    setSelection(null)
    setBox(null)
  }, [])

  const clearSelection = useCallback(() => {
    try { window.getSelection?.()?.removeAllRanges?.() } catch { /* ignore */ }
  }, [])

  const readText = useCallback(() => {
    const raw = window.getSelection?.()?.toString?.() ?? ''
    if (raw.trim() !== '') return raw.trim()
    return selection?.text ?? null
  }, [selection])

  const readCopyText = useCallback(() => {
    const raw = window.getSelection?.()?.toString?.() ?? ''
    if (raw.trim() !== '') return raw
    return selection?.rawText ?? selection?.text ?? null
  }, [selection])

  const inputActions = useMemo(() => {
    const insertQuote = (raw, annotation) => insertQuoteRef?.current?.(raw, annotation) === true
    return { insertQuote, insertAnnotation: insertQuote }
  }, [insertQuoteRef])

  const place = useCallback((rect) => {
    if (!rect || typeof window === 'undefined') return null
    const pad = 12
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 800
    const measuredW = hostRef.current?.offsetWidth || 210
    const measuredH = hostRef.current?.offsetHeight || 36
    const centerX = rect.left + rect.width / 2
    const left = Math.max(pad, Math.min(vw - measuredW - pad, Math.round(centerX - measuredW / 2)))
    const preferTop = Math.round(rect.top - measuredH - 8)
    const top = preferTop >= pad ? preferTop : Math.max(pad, Math.min(vh - measuredH - pad, Math.round(rect.bottom + 8)))
    return { left, top }
  }, [])

  const hasSelection = selection !== null

  useEffect(() => {
    interactingRef.current = false
    dismiss()
  }, [sessionId, dismiss])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
    const isInHost = (node) => Boolean(hostRef.current && node && hostRef.current.contains(node))
    const capture = (event) => {
      if (event?.type === 'mouseup' && (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform()))) return
      if (isInHost(event?.target) || isInHost(document.activeElement) || interactingRef.current) return
      const found = readContainerSelection(containerRef.current, window.getSelection?.())
      if (!found) {
        dismiss()
        return
      }
      setSelection((prev) => {
        if (event?.type !== 'mouseup'
          && prev
          && prev.text === found.text
          && prev.rawText === found.rawText
          && prev.quotable === found.quotable
          && Math.abs(prev.rect.top - found.rect.top) < 2
          && Math.abs(prev.rect.left - found.rect.left) < 2) {
          return prev
        }
        seqRef.current += 1
        return { key: seqRef.current, text: found.text, rawText: found.rawText, rect: found.rect, quotable: found.quotable }
      })
    }
    // Never preventDefault on contextmenu so the OS/browser native right-click menu
    // opens with full system actions (Look Up, Copy, Speech, Services, etc.). Hide
    // the floating pill bar so it does not overlap the native menu.
    const onContextMenu = (event) => {
      if (isInHost(event?.target) || isInHost(document.activeElement) || interactingRef.current) return
      setSelection(prev => (prev ? null : prev))
      setBox(prev => (prev ? null : prev))
    }
    document.addEventListener('mouseup', capture)
    document.addEventListener('keyup', capture)
    document.addEventListener('contextmenu', onContextMenu)
    if (captureOnMount && !didMountCaptureRef.current) {
      didMountCaptureRef.current = true
      capture({ type: 'mount' })
    }
    return () => {
      document.removeEventListener('mouseup', capture)
      document.removeEventListener('keyup', capture)
      document.removeEventListener('contextmenu', onContextMenu)
    }
  }, [containerRef, dismiss, captureOnMount])

  useEffect(() => {
    if (!hasSelection || typeof document === 'undefined' || typeof window === 'undefined') {
      interactingRef.current = false
      return undefined
    }
    const isInHost = (node) => Boolean(hostRef.current && node && hostRef.current.contains(node))
    const onPointerDown = (event) => {
      if (isInHost(event.target)) {
        interactingRef.current = true
        return
      }
      // Keep selection intact on right-click so the native OS context menu receives it.
      if (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform())) return
      interactingRef.current = false
      setSelection(prev => (prev ? null : prev))
      setBox(prev => (prev ? null : prev))
    }
    const onFocusIn = (event) => {
      if (isInHost(event.target)) interactingRef.current = true
    }
    const onSelectionChange = () => {
      if (interactingRef.current || isInHost(document.activeElement)) return
      const sel = window.getSelection?.()
      if (!sel || sel.isCollapsed || sel.toString().trim() === '') dismiss()
    }
    const onScroll = () => {
      if (interactingRef.current || isInHost(document.activeElement)) return
      dismiss()
    }
    const scroller = containerRef.current
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      scroller?.removeEventListener('scroll', onScroll)
    }
  }, [hasSelection, containerRef, dismiss])

  const repositionRef = useRef(null)
  const onActionReady = useCallback(() => { repositionRef.current?.() }, [])

  useLayoutEffect(() => {
    if (!selection) { repositionRef.current = null; setBox(null); return undefined }
    const reposition = () => setBox(place(selection.rect))
    repositionRef.current = reposition
    reposition()
    window.addEventListener('resize', reposition)
    const node = hostRef.current
    const ro = node && typeof ResizeObserver === 'function' ? new ResizeObserver(reposition) : null
    ro?.observe?.(node)
    return () => {
      window.removeEventListener('resize', reposition)
      ro?.disconnect?.()
    }
  }, [selection, place])

  if (!selection || typeof document === 'undefined' || !document.body) return null
  const style = box ? { left: `${box.left}px`, top: `${box.top}px` } : { left: `${Math.max(12, Math.round(selection.rect.left))}px`, top: `${Math.max(12, Math.round(selection.rect.top - 44))}px`, visibility: 'hidden' }
  return createPortal(
    h('div', { ref: hostRef, className: 'dsb-selection-host', style },
      h(ChatErrorBoundary, {
        name: 'text-selection',
        variant: 'compact',
        resetKey: selection.key,
        onRetry: () => TextSelectionAction.reset?.(),
      },
      h(TextSelectionAction, {
        key: selection.key,
        sessionId,
        dismiss,
        readText,
        readCopyText,
        clearSelection,
        inputActions,
        useSession: useSelectionSession,
        useRoster,
        actions,
        t: selectionHostT,
        onCopy: copySelectedText,
        canQuote: Boolean(canQuote && selection.quotable !== false),
        onReady: onActionReady,
      }))),
    document.body,
  )
})
