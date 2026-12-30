// The streaming turn's text, kept outside React state on two separate channels:
//
// - the text channel (subscribeText / getSnapshot) carries the token stream itself.
//   Only StreamingRow subscribes to it, so 500 token pushes redraw one bubble and
//   never the chat list or the tail rows around it. Because the store is external,
//   a row remounted after virtualization reads the whole accumulated text back.
//   Rapid token pushes are coalesced per animation frame (with a ~33 ms timer
//   fallback when rAF is absent or paused) while first non-empty text, start, end,
//   clear, and hello flush immediately.
// - the active channel (subscribeActive / getActive) is one boolean: does any
//   attempt hold non-empty text. It flips only empty↔non-empty, so ChatView — which
//   needs it only to place the streaming seam row and the empty state — renders at
//   most twice per turn regardless of the token rate.

const FALLBACK_FLUSH_MS = 33

export interface StreamingFrame {
  sessionId?: string
  attemptId?: string
  phase?: string
  text?: string
}

export interface StreamingStore {
  feed(event: string, data?: StreamingFrame): void
  subscribeText(listener: () => void): () => void
  subscribeActive(listener: () => void): () => void
  getSnapshot(): string
  getActive(): boolean
  clear(): void
}

interface StreamingStoreHooks {
  onIdle?: () => void
}

export function createStreamingStore(sessionId: string, hooks?: StreamingStoreHooks): StreamingStore {
  // Each attempt is its own reply part; the saved message shows them as separate bubbles.
  const attempts = new Map<string, string>()
  const textListeners = new Set<() => void>()
  const activeListeners = new Set<() => void>()
  let text = ''
  let active = false
  let pendingFlush = false
  let rafId: number | undefined
  let timerId: ReturnType<typeof setTimeout> | undefined

  const cancelScheduledFlush = (): boolean => {
    const hadPending = pendingFlush
    pendingFlush = false
    if (rafId !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      rafId = undefined
    }
    if (timerId !== undefined) {
      clearTimeout(timerId)
      timerId = undefined
    }
    return hadPending
  }

  const notifyActive = () => {
    for (const listener of activeListeners) listener()
  }

  const notifyText = () => {
    for (const listener of textListeners) listener()
  }

  const flushTextNow = () => {
    cancelScheduledFlush()
    notifyText()
  }

  const scheduleTextFlush = () => {
    if (textListeners.size === 0 || pendingFlush) return
    pendingFlush = true
    const runFromRaf = () => {
      rafId = undefined
      if (!pendingFlush) return
      flushTextNow()
    }
    const runFromTimer = () => {
      timerId = undefined
      if (!pendingFlush) return
      flushTextNow()
    }
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(runFromRaf)
    }
    const handle = setTimeout(runFromTimer, FALLBACK_FLUSH_MS)
    if (typeof handle === 'object' && handle !== null && typeof (handle as { unref?: () => void }).unref === 'function') {
      ;(handle as { unref: () => void }).unref()
    }
    timerId = handle
  }

  const checkIdle = () => {
    if (attempts.size === 0 && text === '' && !active && textListeners.size === 0 && activeListeners.size === 0) {
      cancelScheduledFlush()
      hooks?.onIdle?.()
    }
  }

  const join = (): string => {
    if (attempts.size === 0) return ''
    if (attempts.size === 1) return attempts.values().next().value ?? ''
    let joined = ''
    for (const part of attempts.values()) {
      if (part === '') continue
      joined = joined === '' ? part : `${joined}\n\n${part}`
    }
    return joined
  }

  const resetAll = () => {
    const hadPending = cancelScheduledFlush()
    const hadText = text !== ''
    attempts.clear()
    text = ''
    if (active) {
      active = false
      notifyActive()
    }
    if (hadText || hadPending) notifyText()
    checkIdle()
  }

  return {
    feed(event, data) {
      if (event === 'hello') {
        // A reconnect replays the stream from scratch: drop every partial attempt.
        resetAll()
        return
      }
      if (event !== 'stream' || data?.sessionId !== sessionId || typeof data.attemptId !== 'string') return
      const attemptId = data.attemptId
      const isStart = data.phase === 'start'
      const isEnd = data.phase === 'end'
      if (isStart) attempts.set(attemptId, '')
      else if (typeof data.text === 'string') attempts.set(attemptId, (attempts.get(attemptId) ?? '') + data.text)
      else if (isEnd) attempts.delete(attemptId)
      else return

      const next = join()
      const changed = next !== text
      text = next

      if (text !== '') {
        if (!active) {
          active = true
          notifyActive()
          // First non-empty text flushes immediately so the bubble appears on the first token.
          flushTextNow()
        } else if (isStart || isEnd) {
          const hadPending = cancelScheduledFlush()
          if (changed || hadPending) notifyText()
        } else if (changed) {
          scheduleTextFlush()
        }
      } else {
        const hadPending = cancelScheduledFlush()
        if (active) {
          active = false
          notifyActive()
          if (changed || hadPending) notifyText()
        } else if (changed || hadPending) {
          // An emptying stream that never showed text (a start/end pair) notifies nobody.
          if (hadPending) notifyText()
        }
        if (isEnd) checkIdle()
      }
    },
    subscribeText(listener) {
      textListeners.add(listener)
      return () => {
        textListeners.delete(listener)
        if (textListeners.size === 0) cancelScheduledFlush()
        checkIdle()
      }
    },
    subscribeActive(listener) {
      activeListeners.add(listener)
      return () => {
        activeListeners.delete(listener)
        checkIdle()
      }
    },
    getSnapshot: () => text,
    getActive: () => active,
    clear() {
      resetAll()
    },
  }
}

// Chats replace one another on the phone, so the accumulation lives in shared stores
// keyed by session: the next chat screen keeps feeding every open stream, and returning
// to a chat reads the whole text received meanwhile. Idle entries with zero listeners
// are pruned on end/clear/hello/unsubscribe so visited sessions never accumulate forever.
const stores = new Map<string, StreamingStore>()

function acquireBackingStore(sessionId: string): StreamingStore {
  let store = stores.get(sessionId)
  if (store === undefined) {
    const created: StreamingStore = createStreamingStore(sessionId, {
      onIdle: () => {
        if (stores.get(sessionId) === created) stores.delete(sessionId)
      },
    })
    stores.set(sessionId, created)
    store = created
  }
  return store
}

// Returns a lightweight session-keyed facade that dynamically resolves the active
// backing store for `sessionId`. Even if `hello`/`end` evicts an idle backing store
// between React render (`useMemo`) and commit (`useSyncExternalStore` subscribe) and
// a later frame allocates a new backing store, subscribing through the facade always
// attaches to the live backing store and never leaves a screen orphaned.
export function streamingStoreFor(sessionId: string): StreamingStore {
  return {
    feed(event, data) {
      if (event === 'hello') {
        stores.get(sessionId)?.feed(event, data)
        return
      }
      if (event !== 'stream' || data?.sessionId !== sessionId || typeof data.attemptId !== 'string') return
      if (!stores.has(sessionId)) {
        if (data.phase === 'end') return
        if (data.phase !== 'start' && (typeof data.text !== 'string' || data.text === '')) return
      }
      acquireBackingStore(sessionId).feed(event, data)
    },
    subscribeText(listener) {
      return acquireBackingStore(sessionId).subscribeText(listener)
    },
    subscribeActive(listener) {
      return acquireBackingStore(sessionId).subscribeActive(listener)
    },
    getSnapshot() {
      return stores.get(sessionId)?.getSnapshot() ?? ''
    },
    getActive() {
      return stores.get(sessionId)?.getActive() ?? false
    },
    clear() {
      stores.get(sessionId)?.clear()
    },
  }
}

export function feedStreamingStores(event: string, data?: StreamingFrame): void {
  if (event === 'hello') {
    for (const store of [...stores.values()]) store.feed('hello')
    return
  }
  if (event !== 'stream') return
  const sessionId = data?.sessionId
  if (typeof sessionId !== 'string' || typeof data?.attemptId !== 'string') return
  if (!stores.has(sessionId)) {
    if (data.phase === 'end') return
    if (data.phase !== 'start' && (typeof data.text !== 'string' || data.text === '')) return
  }
  acquireBackingStore(sessionId).feed(event, data)
}

export function streamingStoreCount(): number {
  return stores.size
}

export function hasStreamingStore(sessionId: string): boolean {
  return stores.has(sessionId)
}
