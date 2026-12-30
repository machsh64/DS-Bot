// Shared SSE stream lifecycle and backpressure pacer for the external API
// gateway. Owned in one place so every SSE transport (/v1/* and
// /compat/openai/v1/*) shares identical two-phase teardown, token/state
// revocation listeners, 32-bit clamped expiry timers, and drain pacing.
import { createSseEnder, destroyResponseAndSocket } from './sse-leases.js'

// A stalled slow consumer must never grow the kernel/app write buffer without
// bound: past 2 MiB of unsent bytes the SSE stream is torn down instead.
const SSE_BACKPRESSURE_LIMIT = 2 * 1024 * 1024
// During Last-Event-ID replay, pause for 'drain' once the response requests
// backpressure or buffers this many bytes so healthy >2 MiB replays make
// progress instead of tripping SSE_BACKPRESSURE_LIMIT in one synchronous tick.
const SSE_REPLAY_PAUSE_BYTES = 256 * 1024
const SSE_REPLAY_DRAIN_TIMEOUT_MS = 15_000

// Shared no-op 'error' absorber: keeps late EPIPE/ECONNRESET events on torn-down
// SSE responses from surfacing as unhandled 'error' events that crash the host.
export function noopErrorListener() {}

export function createSsePacer(res, { isDead, onCleanup, isCurrent, onUnauthorized, onDestroy, req } = {}) {
  const queue = []
  let replaying = false
  let collectingReplay = false
  let liveQueuedBytes = 0
  let waitingDrain = false
  let drainListener = null
  let drainTimer = null

  const clearDrainWait = () => {
    if (drainTimer !== null) {
      clearTimeout(drainTimer)
      drainTimer = null
    }
    if (drainListener !== null) {
      res.removeListener?.('drain', drainListener)
      drainListener = null
    }
    waitingDrain = false
  }

  const reset = () => {
    clearDrainWait()
    queue.length = 0
    liveQueuedBytes = 0
    replaying = false
    collectingReplay = false
  }

  const destroySlow = () => {
    reset()
    onCleanup()
    // A wedged connection is torn down completely — response AND socket — so
    // even a pipelined response that was never attached cannot be flushed
    // behind its predecessor once that predecessor finishes.
    destroyResponseAndSocket(res, req)
    // The socket is destroyed NOW, not after a grace window: any resource
    // accounting tied to the connection (the SSE lease) ends here even when
    // no 'close' event ever follows the destroy.
    try { onDestroy?.() } catch { /* accounting must never throw into teardown */ }
  }

  const writeRaw = (chunk) => {
    if (isDead()) { onCleanup(); return false }
    try {
      res.write(chunk)
    } catch {
      onCleanup()
      return false
    }
    if ((res.writableLength ?? 0) > SSE_BACKPRESSURE_LIMIT) {
      destroySlow()
      return false
    }
    return true
  }

  const pump = () => {
    if (waitingDrain) return
    while (queue.length > 0) {
      if (isDead()) { reset(); onCleanup(); return }
      if (isCurrent?.() === false) { reset(); onUnauthorized(); return }
      const item = queue.shift()
      if (item.live) liveQueuedBytes = Math.max(0, liveQueuedBytes - item.bytes)
      if (item.canSend && !item.canSend()) continue
      let ok = true
      try {
        ok = res.write(item.chunk) !== false
      } catch {
        reset()
        onCleanup()
        return
      }
      if (item.afterWrite) {
        item.afterWrite()
        if (isDead()) { reset(); return }
      }
      const needsDrain = !ok || (res.writableLength ?? 0) >= SSE_REPLAY_PAUSE_BYTES
      if (needsDrain) {
        if (typeof res.once === 'function') {
          waitingDrain = true
          const onDrain = () => {
            clearDrainWait()
            pump()
          }
          drainListener = onDrain
          drainTimer = setTimeout(() => {
            destroySlow()
          }, SSE_REPLAY_DRAIN_TIMEOUT_MS)
          drainTimer.unref?.()
          res.once('drain', onDrain)
          return
        }
        if ((res.writableLength ?? 0) > SSE_BACKPRESSURE_LIMIT) {
          destroySlow()
          return
        }
      }
    }
    replaying = false
  }

  const enqueue = (chunk, { afterWrite, canSend } = {}) => {
    if (isDead()) { onCleanup(); return false }
    if (isCurrent?.() === false) { onUnauthorized(); return false }
    if (canSend && !canSend()) return false
    if (replaying) {
      const bytes = Buffer.byteLength(chunk)
      const live = !collectingReplay
      if (live) {
        liveQueuedBytes += bytes
        if (liveQueuedBytes > SSE_BACKPRESSURE_LIMIT) {
          destroySlow()
          return false
        }
      }
      queue.push({ chunk, bytes, live, afterWrite, canSend })
      if (!collectingReplay && !waitingDrain) pump()
      return true
    }
    const ok = writeRaw(chunk)
    if (ok && afterWrite) afterWrite()
    return ok
  }

  return {
    beginReplay: () => {
      if (isDead()) return
      replaying = true
      collectingReplay = true
    },
    endReplay: () => {
      collectingReplay = false
      if (!replaying) return
      pump()
    },
    enqueue,
    writeRaw,
    isReplaying: () => replaying,
    reset,
  }
}

export function createSseStreamLifecycle({
  res,
  req,
  lease,
  sseLeases,
  sseClients,
  auth,
  principal,
  authorized = (opts) => principal?.isCurrent?.(opts) !== false,
  shutdownFrame,
  onStateChange,
  onCleanup,
} = {}) {
  let offTokenChange
  let offStateChange
  let expiryTimer
  let cleaned = false
  let pacer
  const dead = () => cleaned || res.writableEnded || res.destroyed === true

  // Teardown runs in two phases. cleanup() fires the instant the stream stops
  // producing (end, eviction, disconnect): the pacer queue is dropped, the
  // client leaves the shutdown set, and endpoint-specific producers stop. The
  // connection-lifecycle listeners — token revocation, scope/privacy changes,
  // expiry — must survive end() for exactly as long as already-committed
  // frames can still flush: a token revoked while the terminal frame is
  // buffered behind a pipelined predecessor (or mid-flush on a slow socket)
  // must still reach client.close(), whose terminate() then destroys the
  // response and its socket so zero frames ever reach the revoked client. Only
  // the response's real end — finish, close, destroy, or the lease release
  // that always accompanies connection death — runs teardown(), which detaches
  // those listeners. lease.onRelease is the catch-all trigger: the lease is
  // bound to every connection-death signal including the pipelined shapes
  // whose response object never emits close by itself.
  let tornDown = false
  const teardown = () => {
    if (tornDown) return
    tornDown = true
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer)
      expiryTimer = undefined
    }
    offTokenChange?.()
    offTokenChange = undefined
    offStateChange?.()
    offStateChange = undefined
    res.removeListener?.('finish', teardown)
    res.removeListener?.('close', teardown)
    res.removeListener?.('error', cleanup)
    // A half-closed socket can still emit 'error' (EPIPE/ECONNRESET) after the
    // stream is torn down; without a listener that would crash the host with an
    // unhandled 'error' event. Absorb it until the response object dies.
    res.on?.('error', noopErrorListener)
  }

  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    pacer?.reset()
    sseClients.delete(client)
    onCleanup?.()
    // When the response is already gone the revocation and expiry window is
    // closed for good, so the lifecycle listeners and expiry timer detach
    // immediately instead of waiting for a finish/close/lease-release that can
    // never come again.
    if (res.writableFinished === true || res.destroyed === true || res.closed === true) teardown()
  }

  // Every closing path of this stream — normal completion, replay exhaustion,
  // subscription failure, revocation, expiry, shutdown — goes through this
  // ender so a stalled socket is always destroyed after the grace window and
  // its lease evicted, never leaking behind a zombie connection.
  const ender = createSseEnder({ res, req, lease, isCurrent: authorized })

  const client = {
    res,
    close: () => {
      pacer.reset()
      // terminate() runs even when the stream already ended: its bytes may
      // still be unsent (queued behind a pipelined predecessor or flushing on
      // a slow socket), and eviction must retract them instead of letting them
      // reach a revoked or expired client. The ender decides — graceful end
      // for a live attached stream, outright destroy whenever committed frames
      // are still retractable.
      if (!res.writableEnded && !ender.isPreFlush() && shutdownFrame) {
        pacer.writeRaw(shutdownFrame)
      }
      ender.terminate()
      cleanup()
    },
  }

  pacer = createSsePacer(res, {
    isDead: dead,
    onCleanup: cleanup,
    isCurrent: authorized,
    onUnauthorized: () => client.close(),
    onDestroy: () => sseLeases.evict(lease),
    req,
  })

  sseClients.add(client)
  offTokenChange = auth?.onTokenChange?.(() => {
    if (!authorized()) client.close()
  })
  offStateChange = onStateChange?.(() => {
    if (!authorized()) client.close()
  })

  const scheduleExpiry = () => {
    if (typeof principal?.expiresAt !== 'number' || !Number.isFinite(principal.expiresAt)) return
    const remaining = principal.expiresAt - Date.now()
    if (remaining <= 0) {
      client.close()
      return
    }
    const delayMs = Math.min(2_147_483_647, remaining)
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined
      if (!authorized()) client.close()
      else if (!tornDown) scheduleExpiry()
    }, delayMs)
    expiryTimer.unref?.()
  }
  scheduleExpiry()

  // The lifecycle listeners are registered last, once every teardown piece
  // exists: finish/close end the revocation window when the response really
  // dies, and the lease release — bound to every connection-death signal,
  // including the pipelined shapes whose response object never emits close by
  // itself — is the catch-all that also covers a lease released before this
  // stream even opened (the hook fires synchronously in that case).
  res.once?.('finish', teardown)
  res.once?.('close', teardown)
  lease.onRelease?.(() => {
    cleanup()
    teardown()
  })

  if (!cleaned && !authorized({ force: true })) {
    client.close()
  } else if (!cleaned) {
    // No req close listener here: a consumed POST body closes the request
    // stream on healthy connections (verified on Node 22/24), so it is not a
    // disconnect signal. Every real teardown — res close, socket close,
    // premature request death, abort — reaches cleanup through the lease's
    // onRelease hook, which is bound to exactly those signals.
    res.on?.('error', cleanup)
  }

  return {
    pacer,
    ender,
    client,
    cleanup,
    dead,
    isCleaned: () => cleaned,
  }
}
