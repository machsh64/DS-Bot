// Desktop-only lazy wrapper for text-selection-overlay.js so text selection/quote
// machinery stays out of first-paint eager JS and loads on idle or first selection.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { createChunkLoader, scheduleIdlePreload } from '../retryable-lazy.js'

const rawLoadOverlay = createChunkLoader(
  () => import('../text-selection-overlay.js'),
  'text-selection-overlay',
)
let cachedOverlay = null
let inflightOverlay = null
let overlayAttempt = 0

function loadOverlay() {
  if (cachedOverlay !== null) return Promise.resolve(cachedOverlay)
  if (inflightOverlay !== null) return inflightOverlay
  const attempt = overlayAttempt
  const promise = Promise.resolve()
    .then(() => rawLoadOverlay(attempt))
    .then((mod) => {
      cachedOverlay = mod
      return mod
    })
    .catch((err) => {
      overlayAttempt += 1
      throw err
    })
    .finally(() => {
      if (inflightOverlay === promise) inflightOverlay = null
    })
  inflightOverlay = promise
  return promise
}

const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')

export function TextSelectionOverlay(props) {
  const [mod, setMod] = useState(() => cachedOverlay)
  const captureOnMountRef = useRef(false)
  const containerRef = props.containerRef

  useEffect(() => {
    if (mod !== null || typeof document === 'undefined' || typeof window === 'undefined') return undefined
    let live = true
    const activate = (fromUser) => {
      if (fromUser) captureOnMountRef.current = true
      void loadOverlay().then((m) => { if (live) setMod(m) }, () => {})
    }
    const onSelect = (event) => {
      if (event?.type === 'mouseup' && (event.button === 2 || (event.button === 0 && event.ctrlKey && isMac()))) return
      const sel = window.getSelection?.()
      if (!sel || sel.isCollapsed || sel.toString().trim() === '') return
      const container = containerRef?.current
      if (!container) return
      if (!(sel.anchorNode && container.contains(sel.anchorNode)) && !(sel.focusNode && container.contains(sel.focusNode))) return
      activate(true)
    }
    const onContextMenu = () => { captureOnMountRef.current = false }
    document.addEventListener('mouseup', onSelect)
    document.addEventListener('keyup', onSelect)
    document.addEventListener('contextmenu', onContextMenu)
    const cancelPreload = scheduleIdlePreload(() => activate(false), 1500)
    return () => {
      live = false
      cancelPreload()
      document.removeEventListener('mouseup', onSelect)
      document.removeEventListener('keyup', onSelect)
      document.removeEventListener('contextmenu', onContextMenu)
    }
  }, [mod, containerRef])

  if (mod === null) return null
  return h(mod.TextSelectionOverlay, { ...props, captureOnMount: captureOnMountRef.current })
}
