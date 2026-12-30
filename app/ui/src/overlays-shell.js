// Desktop-only retryable lazy shell for Overlays: keeps overlay orchestration,
// lazy modal wrappers, and idle preloading out of the first-paint eager JS bundle
// while keeping `coversConversation` synchronous. Only chunk-load failures are
// caught here (clearing covering overlays so `<main>` is never stranded inert);
// runtime errors inside Overlays bubble straight to App's `Contain/closeOverlays`.
import { Suspense, createElement as h, useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { ChatErrorBoundary } from './error-boundary.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'

let overlaysChunkFailed = false
const overlaysFailedListeners = new Set()
const setOverlaysChunkFailed = (next) => {
  if (overlaysChunkFailed === next) return
  overlaysChunkFailed = next
  for (const listener of overlaysFailedListeners) listener()
}
const subscribeOverlaysChunkFailed = (listener) => {
  overlaysFailedListeners.add(listener)
  return () => { overlaysFailedListeners.delete(listener) }
}
export const useOverlaysChunkFailed = () => useSyncExternalStore(
  subscribeOverlaysChunkFailed,
  () => overlaysChunkFailed,
  () => false,
)
export const coversConversation = ui => Boolean(ui.newChat) || ui.inbox === true

const CHUNK_LOAD_TAG = Symbol('overlays-chunk-load')
const isChunkLoadError = error => Boolean(error?.[CHUNK_LOAD_TAG])
const loadOverlaysImpl = createChunkLoader(
  () => import('./overlays-lazy.js'),
  /\/overlays-lazy(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadNotificationWatcherWarm = createChunkLoader(
  () => import('../../../ds-bot/src/client/notification-watcher.js'),
  /\/notification-watcher(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

function tagChunkError(error) {
  if (error && typeof error === 'object') {
    try {
      error[CHUNK_LOAD_TAG] = true
      return error
    } catch { /* frozen error object */ }
  }
  const wrapped = new Error(error?.message ?? String(error), { cause: error })
  wrapped[CHUNK_LOAD_TAG] = true
  return wrapped
}

const LazyOverlays = createRetryableLazy(
  async (attempt) => {
    try {
      const mod = await loadOverlaysImpl(attempt)
      return { Overlays: mod.Overlays }
    } catch (error) {
      throw tagChunkError(error)
    }
  },
  mod => mod.Overlays,
)

function closeCoveringOverlays(actions) {
  if (!actions) return
  actions.closeSettings?.()
  actions.closeReleaseNotes?.()
  actions.closeMemory?.()
  actions.closeMenu?.()
  actions.closePanel?.()
  actions.closePalette?.()
  actions.closeVoice?.()
  actions.closeShortcuts?.()
  actions.closeSignIn?.()
  actions.closeInbox?.()
  actions.closeOverlay?.()
}

function LoadedSignal({ onLoaded, onMounted }) {
  useEffect(() => {
    onMounted?.()
    const id = setTimeout(() => { onLoaded?.() }, 0)
    return () => clearTimeout(id)
  }, [onLoaded, onMounted])
  return null
}

export function Overlays(props) {
  const boundaryRef = useRef(null)
  const onMounted = useCallback(() => { setOverlaysChunkFailed(false) }, [])
  const onLoaded = useCallback(() => { boundaryRef.current?.confirmRecovery?.() }, [])
  useEffect(() => {
    // Warm notification-watcher in parallel with overlays-lazy so cold-start transitions aren't serialized.
    void loadNotificationWatcherWarm(0).catch(() => {})
  }, [])
  return h(ChatErrorBoundary, {
    ref: boundaryRef,
    name: 'overlays',
    variant: 'compact',
    actions: props?.actions,
    shouldCatch: isChunkLoadError,
    deferRetryReset: true,
    onError: () => {
      setOverlaysChunkFailed(true)
      closeCoveringOverlays(props?.actions)
    },
    onRetry: () => LazyOverlays.reset(),
  }, h(Suspense, { fallback: null }, h(LazyOverlays, props), h(LoadedSignal, { onLoaded, onMounted })))
}
