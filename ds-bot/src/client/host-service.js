// Safe Cordis service member access across DSH versions.
//
// A Cordis `Service` instance is wrapped in a traceable proxy whose `get` trap redirects
// `service.<prop>` to `ctx['<service>.<prop>']` (DSH 0.2.3-alpha.2+ / 0.3.x) or
// `ctx['<service>:<prop>']` (DSH 0.4.0+ / Cordis 4.2.2+) whenever that associated service
// is registered in `ctx.reflect.props`. Reading `ctx.get('uiSession')?.sessionStatus`
// therefore throws `cannot get property "uiSession.sessionStatus" without inject` (or
// `"uiSession:sessionStatus"`) even though `ctx.get('uiSession')` itself bypasses inject.
// Conversely, declaring `uiSession.sessionStatus` / `uiSession:sessionStatus` in top-level
// `inject` would prevent `ds-bot` from activating on DSH hosts where `sessionStatus` is a
// plain property on `uiSession` (such as 0.2.2-rc.5).

const EMPTY_SESSION_STATUS = new Map()
const EMPTY_PENDING_INTERACTIONS = new Map()

function mergeSessionStatusAndPending(statusMap, pendingMap) {
  if (!pendingMap || pendingMap.size === 0) return statusMap ?? EMPTY_SESSION_STATUS
  const base = statusMap ?? EMPTY_SESSION_STATUS
  const merged = new Map(base)
  for (const [sessionId, entry] of pendingMap) {
    const interaction = entry?.pendingInteraction ?? (entry?.kind ? entry : undefined)
    if (interaction === undefined) continue
    const existing = merged.get(sessionId)
    merged.set(sessionId, { ...(existing ?? { running: false }), pendingInteraction: interaction })
  }
  return merged
}

export function contextPropertyKeys(name) {
  if (typeof name !== 'string' || name.length === 0) return []
  if (name.includes('.')) return [name, name.replaceAll('.', ':')]
  if (name.includes(':')) return [name, name.replaceAll(':', '.')]
  return [name]
}

export function hasContextProperty(ctx, name) {
  const props = ctx?.reflect?.props
  if (!props) return false
  return contextPropertyKeys(name).some(key => Object.hasOwn(props, key))
}

export function resolveServiceKey(ctx, serviceName, propName) {
  const dotted = `${serviceName}.${propName}`
  const colon = `${serviceName}:${propName}`
  const props = ctx?.reflect?.props
  if (props && Object.hasOwn(props, colon) && !Object.hasOwn(props, dotted)) return colon
  return dotted
}

export function resolveServiceInjectKeys(ctx, serviceName, propName) {
  const dotted = `${serviceName}.${propName}`
  const colon = `${serviceName}:${propName}`
  const props = ctx?.reflect?.props
  if (props) {
    const hasColon = Object.hasOwn(props, colon)
    const hasDotted = Object.hasOwn(props, dotted)
    if (hasColon && !hasDotted) return [colon]
    if (hasDotted && !hasColon) return [dotted]
  }
  return [dotted, colon]
}

export function readServiceMember(ctx, serviceName, propName) {
  const keys = contextPropertyKeys(`${serviceName}.${propName}`)
  for (const key of keys) {
    const direct = ctx?.get?.(key)
    if (direct !== undefined) return direct
  }
  if (hasContextProperty(ctx, keys[0])) return undefined
  return ctx?.get?.(serviceName)?.[propName]
}

export function callServiceMethod(ctx, serviceName, methodName, ...args) {
  const keys = contextPropertyKeys(`${serviceName}.${methodName}`)
  for (const key of keys) {
    const direct = ctx?.get?.(key)
    if (typeof direct === 'function') return direct(...args)
  }
  if (hasContextProperty(ctx, keys[0])) return undefined
  const service = ctx?.get?.(serviceName)
  return typeof service?.[methodName] === 'function' ? service[methodName](...args) : undefined
}

// Reactive `HostObservable` bridge for `uiSession.sessionStatus` / `uiSession:sessionStatus`
// (plus DSH 0.3.0+ split `uiSession.pendingInteractions` / `uiSession:pendingInteractions`).
// Reading `ctx.uiSession` directly enforces the top-level `uiSession` inject declaration.
// Supports all DSH layouts: plain properties on `uiSession` (0.2.2-rc.5), split dotted
// Cordis services (`'uiSession.sessionStatus'`, `'uiSession.pendingInteractions'` in
// 0.2.3-alpha.2+ / 0.3.x), and colon-separated Cordis services (`'uiSession:sessionStatus'`,
// `'uiSession:pendingInteractions'` in 0.4.0+), subscribing through child `ctx.inject`
// fibers so hosts without them never block.
export function createSessionStatusSource(ctx) {
  const uiSession = ctx.uiSession
  const listeners = new Set()
  const pendingListeners = new Set()
  let disposed = false
  let active = null
  let unsubActive = null
  let injectedSource = null
  let fallbackSource = null
  let activePending = null
  let unsubPending = null
  let injectedPending = null
  let fallbackPending = null
  let cachedStatusRef
  let cachedPendingRef
  let cachedMerged = EMPTY_SESSION_STATUS

  const emit = () => {
    if (disposed) return
    for (const listener of Array.from(listeners)) {
      try { listener() } catch {}
    }
  }
  const emitPending = () => {
    if (disposed) return
    for (const listener of Array.from(pendingListeners)) {
      try { listener() } catch {}
    }
    emit()
  }

  const rebind = () => {
    if (disposed) return
    const next = injectedSource ?? fallbackSource ?? null
    if (next === active) return
    unsubActive?.()
    unsubActive = null
    active = next
    if (active && typeof active.subscribe === 'function') {
      unsubActive = active.subscribe(emit)
    }
    emit()
  }

  const rebindPending = () => {
    if (disposed) return
    const next = injectedPending ?? fallbackPending ?? null
    if (next === activePending) return
    unsubPending?.()
    unsubPending = null
    activePending = next
    if (activePending && typeof activePending.subscribe === 'function') {
      unsubPending = activePending.subscribe(emitPending)
    }
    emitPending()
  }

  const fibers = []
  const watchSplitObservable = (serviceName, propName, onUpdate) => {
    if (typeof ctx.inject !== 'function') return
    const keys = resolveServiceInjectKeys(ctx, serviceName, propName)
    const values = new Map()
    const colonKey = `${serviceName}:${propName}`
    const dottedKey = `${serviceName}.${propName}`
    const publish = () => {
      onUpdate(values.get(colonKey) ?? values.get(dottedKey) ?? null)
    }
    for (const key of keys) {
      const fiber = ctx.inject([key], (scope) => {
        scope.effect(() => {
          if (disposed) return () => {}
          const observable = scope[key]
          values.set(key, observable && typeof observable.getSnapshot === 'function' ? observable : null)
          publish()
          return () => {
            values.delete(key)
            publish()
          }
        }, `ds-bot: ${key}`)
      })
      if (fiber) fibers.push(fiber)
    }
  }

  watchSplitObservable('uiSession', 'sessionStatus', (source) => {
    injectedSource = source
    rebind()
  })

  watchSplitObservable('uiSession', 'pendingInteractions', (pending) => {
    injectedPending = pending
    rebindPending()
  })

  if (!hasContextProperty(ctx, 'uiSession.sessionStatus')) {
    const direct = uiSession?.sessionStatus
    if (direct && typeof direct.getSnapshot === 'function') {
      fallbackSource = direct
      rebind()
    }
  }
  if (!hasContextProperty(ctx, 'uiSession.pendingInteractions')) {
    const directPending = uiSession?.pendingInteractions
    if (directPending && typeof directPending.getSnapshot === 'function') {
      fallbackPending = directPending
      rebindPending()
    }
  }

  const getMergedSnapshot = () => {
    if (disposed) return EMPTY_SESSION_STATUS
    const statusMap = active?.getSnapshot?.() ?? EMPTY_SESSION_STATUS
    const pendingMap = activePending?.getSnapshot?.() ?? EMPTY_PENDING_INTERACTIONS
    if (statusMap === cachedStatusRef && pendingMap === cachedPendingRef) return cachedMerged
    cachedStatusRef = statusMap
    cachedPendingRef = pendingMap
    cachedMerged = mergeSessionStatusAndPending(statusMap, pendingMap)
    return cachedMerged
  }

  return {
    hasActiveSource: () => !disposed && (active !== null || activePending !== null),
    source: {
      getSnapshot: getMergedSnapshot,
      subscribe: (listener) => {
        if (disposed) return () => {}
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    pendingInteractions: {
      getSnapshot: () => (disposed ? EMPTY_PENDING_INTERACTIONS : activePending?.getSnapshot?.() ?? EMPTY_PENDING_INTERACTIONS),
      subscribe: (listener) => {
        if (disposed) return () => {}
        pendingListeners.add(listener)
        return () => { pendingListeners.delete(listener) }
      },
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      unsubActive?.()
      unsubActive = null
      active = null
      injectedSource = null
      fallbackSource = null
      unsubPending?.()
      unsubPending = null
      activePending = null
      injectedPending = null
      fallbackPending = null
      cachedStatusRef = undefined
      cachedPendingRef = undefined
      cachedMerged = EMPTY_SESSION_STATUS
      listeners.clear()
      pendingListeners.clear()
      for (const fiber of fibers.splice(0)) {
        fiber?.dispose?.()
      }
    },
  }
}
