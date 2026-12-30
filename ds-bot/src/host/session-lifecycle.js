// Unified runtime cleanup for archived and retired Sessions.
// DSH's session controller does not dispose live Agents when a Session is archived, so
// `agent/disposed` never fires during the process lifetime. Modules that attach per-session
// state, scoped tools, or Cordis child fibers subscribe via `rt.onSessionReleased` so
// archived segments, retired tasks, and removed chats release their runtime footprint at once.
import { serviceOf } from './services.js'

export function install(rt) {
  const { ctx } = rt
  const preListeners = new Set()
  /** @type {Map<Function, {includeActiveOwnerOnArchive: boolean, notifyOnRetroactiveFlush: boolean}>} */
  const listeners = new Map()
  const unarchivingListeners = new Set()
  const pendingReleases = new Map()
  const deferredSiblingReleases = new Map()
  const preListenerFlushScopes = new Map()
  /** @type {Set<string>} sessions currently inside `workspace/session-unarchiving` */
  const inFlightUnarchiving = new Set()
  /** @type {Map<string, {ref:WeakRef<object>, expiresAt:number}>} sessions unarchiving while DSH's workspaceRegistry.archivedSessionIds still holds the pre-setState snapshot */
  const unarchivingSessions = new Map()
  const UNARCHIVING_GRACE_MS = 5_000
  let disposed = false

  const registryContainsArchived = (archived, sessionId) => {
    if (typeof archived?.has === 'function') return archived.has(sessionId)
    if (Array.isArray(archived)) return archived.includes(sessionId)
    if (typeof archived?.[Symbol.iterator] === 'function') {
      for (const item of archived) if (item === sessionId) return true
    }
    return false
  }

  const pruneStaleUnarchivingSessions = (archived = ctx.workspaceRegistry?.archivedSessionIds) => {
    if (unarchivingSessions.size === 0) return
    const now = Date.now()
    for (const [sid, entry] of unarchivingSessions.entries()) {
      const captured = entry?.ref?.deref?.()
      if (captured === undefined
        || captured !== archived
        || !registryContainsArchived(archived, sid)
        || (!inFlightUnarchiving.has(sid) && now >= entry.expiresAt)) {
        unarchivingSessions.delete(sid)
      }
    }
  }

  function isSessionUnarchiving(sessionId) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return false
    if (inFlightUnarchiving.has(sessionId)) return true
    const archived = ctx.workspaceRegistry?.archivedSessionIds
    pruneStaleUnarchivingSessions(archived)
    if (!registryContainsArchived(archived, sessionId)) {
      unarchivingSessions.delete(sessionId)
      return false
    }
    const entry = unarchivingSessions.get(sessionId)
    if (entry !== undefined) {
      if (entry.ref.deref() === archived && Date.now() < entry.expiresAt) return true
      unarchivingSessions.delete(sessionId)
    }
    return false
  }

  const isActiveOwner = (sessionId) => (
    rt.chatOwners?.has(sessionId) === true
    || rt.groupOwners?.has(sessionId) === true
    || rt.roomOwners?.has(sessionId) === true
    || rt.agentOf?.(sessionId) !== undefined
  )

  const liveAgentOf = (sessionId) => serviceOf(ctx, 'agents')?.get?.(sessionId)

  /**
   * Subscribe to permanent or idle session release.
   * @param {(sessionId: string, info: { agent: any, reason: string }) => any} listener
   * @param {{ beforeSiblings?: boolean, includeActiveOwnerOnArchive?: boolean, notifyOnRetroactiveFlush?: boolean }} [options]
   */
  function onSessionReleased(listener, { beforeSiblings = false, includeActiveOwnerOnArchive = false, notifyOnRetroactiveFlush = false } = {}) {
    if (disposed || typeof listener !== 'function') return () => {}
    if (beforeSiblings) {
      preListeners.add(listener)
      return () => { preListeners.delete(listener) }
    }
    listeners.set(listener, {
      includeActiveOwnerOnArchive: Boolean(includeActiveOwnerOnArchive),
      notifyOnRetroactiveFlush: Boolean(notifyOnRetroactiveFlush),
    })
    return () => { listeners.delete(listener) }
  }

  function onSessionUnarchiving(listener) {
    if (disposed || typeof listener !== 'function') return () => {}
    unarchivingListeners.add(listener)
    return () => { unarchivingListeners.delete(listener) }
  }

  function awaitSessionRelease(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve()
    return pendingReleases.get(sessionId) ?? Promise.resolve()
  }

  function trackPendingRelease(sessionId, promise) {
    const previous = pendingReleases.get(sessionId)
    const joined = Promise.all(previous === undefined ? [promise] : [previous, promise]).then(() => {})
    pendingReleases.set(sessionId, joined)
    joined.finally(() => {
      if (pendingReleases.get(sessionId) === joined) pendingReleases.delete(sessionId)
    })
    return joined
  }

  function dispatchListeners(targetListeners, sessionId, { agent, reason }) {
    const pending = []
    for (const listener of targetListeners) {
      try {
        const result = listener(sessionId, { agent, reason })
        if (result !== null && result !== undefined && typeof result.then === 'function') {
          pending.push(Promise.resolve(result).catch(error => {
            rt.warn?.('ds-bot: session release cleanup (%s) for %s failed: %s', reason, sessionId, error)
          }))
        }
      } catch (error) {
        rt.warn?.('ds-bot: session release cleanup (%s) for %s failed: %s', reason, sessionId, error)
      }
    }
    if (pending.length > 0) {
      trackPendingRelease(sessionId, Promise.all(pending).then(() => {}))
    }
    return pending.length > 0 ? Promise.all(pending).then(() => {}) : undefined
  }

  const isUnarchivableReleaseReason = (reason) => (
    reason === undefined || reason === 'archived' || reason === 'task-archived'
  )
  const isPermanentNonArchiveReason = (reason) => (
    typeof reason === 'string'
    && reason !== ''
    && reason !== 'released'
    && reason !== 'idle-unload'
    && !isUnarchivableReleaseReason(reason)
  )

  function markPreListenerFlushed(sessionId, targetListeners, dispatchedReason) {
    const scopes = preListenerFlushScopes.get(sessionId)
    if (scopes === undefined) return
    for (const scope of scopes) {
      // Only suppress the outer `releaseSession` dispatch when the synchronous flush
      // actually dispatched with a reason covering the outer release (exact match, any
      // non-volatile reason covering the generic `'released'` default, or a permanent
      // non-archive retirement covering a reversible archive release).
      const covers = scope.reason === dispatchedReason
        || (scope.reason === 'released'
          && typeof dispatchedReason === 'string'
          && dispatchedReason !== ''
          && dispatchedReason !== 'idle-unload')
        || (isUnarchivableReleaseReason(scope.reason) && isPermanentNonArchiveReason(dispatchedReason))
      if (!covers) continue
      for (const listener of targetListeners) scope.flushedListeners.add(listener)
    }
  }

  const resolveFlushReason = (deferredReason, explicitReason) => {
    if (isPermanentNonArchiveReason(deferredReason)) {
      return isPermanentNonArchiveReason(explicitReason) ? explicitReason : deferredReason
    }
    if (typeof explicitReason === 'string' && explicitReason !== '' && explicitReason !== 'idle-unload') {
      if (explicitReason !== 'released' || deferredReason === 'idle-unload' || !deferredReason) {
        return explicitReason
      }
    }
    return deferredReason ?? explicitReason ?? 'released'
  }

  const selectDeferredFlushListeners = (sessionId, entry, effectiveReason = entry.reason) => {
    if (entry.force || !isActiveOwner(sessionId)) return Array.from(entry.listeners.keys())
    if (effectiveReason !== 'archived') return []
    const selected = []
    for (const [listener, meta] of entry.listeners.entries()) {
      if (meta?.includeActiveOwnerOnArchive === true) selected.push(listener)
    }
    return selected
  }

  function flushDeferredSessionRelease(sessionId, { deferMicrotask = false, reason } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return false
    const deferred = deferredSiblingReleases.get(sessionId)
    if (deferred === undefined) {
      const selectRetroactive = () => {
        const selected = []
        for (const [listener, meta] of listeners.entries()) {
          if (meta?.notifyOnRetroactiveFlush === true) selected.push(listener)
        }
        return selected
      }
      const retroactiveListeners = selectRetroactive()
      if (retroactiveListeners.length === 0) return false
      const effectiveReason = reason ?? 'released'
      if (deferMicrotask) {
        const scheduled = Promise.resolve().then(() => {
          if (disposed || rt.isSessionReleaseDeferred?.(sessionId) === true) return
          const toDispatch = selectRetroactive()
          if (toDispatch.length === 0) return
          const agent = liveAgentOf(sessionId)
          return dispatchListeners(toDispatch, sessionId, { agent, reason: effectiveReason })
        })
        trackPendingRelease(sessionId, scheduled)
        return true
      }
      markPreListenerFlushed(sessionId, retroactiveListeners, effectiveReason)
      const agent = liveAgentOf(sessionId)
      dispatchListeners(retroactiveListeners, sessionId, { agent, reason: effectiveReason })
      return true
    }
    const effectiveReason = resolveFlushReason(deferred.reason, reason)
    if (deferMicrotask) {
      const entry = deferred
      entry.reason = effectiveReason
      const scheduled = Promise.resolve().then(() => {
        if (disposed || deferredSiblingReleases.get(sessionId) !== entry) return
        if (rt.isSessionReleaseDeferred?.(sessionId) === true) return
        deferredSiblingReleases.delete(sessionId)
        const flushReason = resolveFlushReason(entry.reason, reason)
        const toDispatch = selectDeferredFlushListeners(sessionId, entry, flushReason)
        if (toDispatch.length === 0) return
        const agent = liveAgentOf(sessionId)
        return dispatchListeners(toDispatch, sessionId, { agent, reason: flushReason })
      })
      trackPendingRelease(sessionId, scheduled)
      return true
    }
    deferredSiblingReleases.delete(sessionId)
    const flushed = selectDeferredFlushListeners(sessionId, deferred, effectiveReason)
    if (flushed.length === 0) return false
    markPreListenerFlushed(sessionId, flushed, effectiveReason)
    const agent = liveAgentOf(sessionId)
    dispatchListeners(flushed, sessionId, { agent, reason: effectiveReason })
    return true
  }

  function releaseSession(sessionId, { reason = 'released', force = false } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return false
    const forced = Boolean(force)
    const skipNonDeferredSiblings = !forced && isActiveOwner(sessionId)
    if (skipNonDeferredSiblings && (reason !== 'archived' || preListeners.size === 0)) return false
    if (reason !== 'idle-unload') unarchivingSessions.delete(sessionId)
    if (preListeners.size === 0 && listeners.size === 0) return false
    const agent = liveAgentOf(sessionId)
    let flushedDuringPre
    if (preListeners.size > 0) {
      const scope = { flushedListeners: new Set(), reason }
      let scopes = preListenerFlushScopes.get(sessionId)
      if (scopes === undefined) preListenerFlushScopes.set(sessionId, scopes = new Set())
      scopes.add(scope)
      try {
        dispatchListeners(Array.from(preListeners), sessionId, { agent, reason })
      } finally {
        scopes.delete(scope)
        if (scopes.size === 0) preListenerFlushScopes.delete(sessionId)
        flushedDuringPre = scope.flushedListeners
      }
    }
    if (rt.isSessionReleaseDeferred?.(sessionId) === true) {
      if (reason === 'idle-unload') return true
      // Preserve live-turn runtime mounts (tools, command shields, capabilities, turn state)
      // while dsh-adapter retains an active turn across permanent release; flush them once
      // deferred release finalizes (or discard if the session unarchives first).
      if (listeners.size > 0) {
        let entry = deferredSiblingReleases.get(sessionId)
        if (entry === undefined) {
          entry = { listeners: new Map(listeners), reason, force: forced }
          deferredSiblingReleases.set(sessionId, entry)
        } else {
          for (const [listener, meta] of listeners.entries()) entry.listeners.set(listener, meta)
          entry.reason = resolveFlushReason(entry.reason, reason)
          if (forced) entry.force = true
        }
      }
      return true
    }
    if (skipNonDeferredSiblings) return false
    const existingDeferred = deferredSiblingReleases.get(sessionId)
    const effectiveReason = existingDeferred !== undefined
      ? resolveFlushReason(existingDeferred.reason, reason)
      : reason
    deferredSiblingReleases.delete(sessionId)
    if (listeners.size > 0) {
      const remaining = flushedDuringPre !== undefined && flushedDuringPre.size > 0
        ? Array.from(listeners.keys()).filter(fn => !flushedDuringPre.has(fn))
        : Array.from(listeners.keys())
      if (remaining.length > 0) {
        dispatchListeners(remaining, sessionId, { agent, reason: effectiveReason })
      }
    }
    return true
  }

  ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    unarchivingSessions.delete(sessionId)
    pruneStaleUnarchivingSessions()
    // Per DSH's workspace contract, `workspace/session-archived` runs inside the registry's
    // serialized write queue: admit/start cleanup and record its completion promise in
    // `pendingReleases` so `workspace/session-unarchiving` drains it before reactivation.
    releaseSession(sessionId, { reason: 'archived' })
  })

  // DSH 0.4.0 permanent deletion (`workspaceRegistry.deleteSession`) removes stored
  // history without dispatching `workspace/session-archived`; release runtime state for
  // every deleted member when `workspace/session-deleted` announces them gone.
  ctx.on?.('workspace/session-deleted', ({ sessionIds } = {}) => {
    if (!Array.isArray(sessionIds)) return
    for (const sessionId of sessionIds) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      unarchivingSessions.delete(sessionId)
      releaseSession(sessionId, { reason: 'deleted', force: true })
    }
  })

  ctx.on?.('workspace/session-unarchiving', async ({ sessionId } = {}) => {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return
    const archivedNow = ctx.workspaceRegistry?.archivedSessionIds
    pruneStaleUnarchivingSessions(archivedNow)
    if (archivedNow !== null && typeof archivedNow === 'object' && registryContainsArchived(archivedNow, sessionId)) {
      if (unarchivingSessions.size >= 256 && !unarchivingSessions.has(sessionId)) {
        unarchivingSessions.delete(unarchivingSessions.keys().next().value)
      }
      unarchivingSessions.set(sessionId, { ref: new WeakRef(archivedNow), expiresAt: Date.now() + UNARCHIVING_GRACE_MS })
    } else {
      unarchivingSessions.delete(sessionId)
    }
    inFlightUnarchiving.add(sessionId)
    try {
      const existingDeferred = deferredSiblingReleases.get(sessionId)
      if (existingDeferred !== undefined && isUnarchivableReleaseReason(existingDeferred.reason)) {
        deferredSiblingReleases.delete(sessionId)
      }
      while (pendingReleases.has(sessionId)) {
        await pendingReleases.get(sessionId)
      }
      if (disposed) return
      const agent = liveAgentOf(sessionId)
      const tasks = []
      for (const listener of Array.from(unarchivingListeners)) {
        try {
          const result = listener(sessionId, { agent })
          if (result !== null && result !== undefined && typeof result.then === 'function') {
            tasks.push(Promise.resolve(result).catch(error => {
              rt.warn?.('ds-bot: session unarchiving hook for %s failed: %s', sessionId, error)
            }))
          }
        } catch (error) {
          rt.warn?.('ds-bot: session unarchiving hook for %s failed: %s', sessionId, error)
        }
      }
      if (tasks.length > 0) await Promise.all(tasks)
    } finally {
      inFlightUnarchiving.delete(sessionId)
      const entry = unarchivingSessions.get(sessionId)
      if (entry !== undefined) {
        const archivedAfter = ctx.workspaceRegistry?.archivedSessionIds
        if (entry.ref.deref() !== archivedAfter || !registryContainsArchived(archivedAfter, sessionId)) {
          unarchivingSessions.delete(sessionId)
        } else {
          entry.expiresAt = Date.now() + UNARCHIVING_GRACE_MS
        }
      }
    }
  })

  ctx.effect?.(() => () => {
    disposed = true
    preListeners.clear()
    listeners.clear()
    unarchivingListeners.clear()
    pendingReleases.clear()
    deferredSiblingReleases.clear()
    preListenerFlushScopes.clear()
    inFlightUnarchiving.clear()
    unarchivingSessions.clear()
  }, 'ds-bot: session lifecycle')

  Object.assign(rt, { onSessionReleased, onSessionUnarchiving, releaseSession, awaitSessionRelease, flushDeferredSessionRelease, isSessionUnarchiving })
}
