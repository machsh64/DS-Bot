// Reading an injected service directly throws once the host that provided it is
// disposed; get() returns undefined instead. Work the host started (a model listing, a
// greeting waiting for its model) can still be running at that point, so it reads the
// service through here and stops quietly when the host is gone.
export function serviceOf(ctx, name) {
  try {
    const found = ctx.get?.(name)
    if (found !== undefined) return found
  } catch { /* a disposed context may refuse the lookup itself */ }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

const CORDIS_ROOT = Symbol.for('cordis.root')
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

// In Cordis 4.2 (DSH 0.2.3+), the application root is exposed via the public symbol
// `Context.root` (`Symbol.for('cordis.root')`), while reading the legacy string property
// `ctx.root` throws `cannot get property "root" without inject` synchronously.
// Check the symbol key first (never hits the string-property inject guard), then fall
// back to guarded `ctx.root` for Cordis <= 4.1 hosts and synthetic test doubles.
export function rootOf(ctx) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  try {
    const symRoot = ctx[CORDIS_ROOT]
    if (symRoot !== null && typeof symRoot === 'object') return symRoot
  } catch { /* fall through to legacy string lookup */ }
  try {
    const root = ctx.root
    return root !== null && typeof root === 'object' ? root : undefined
  } catch {
    return undefined
  }
}

// Cordis returns a fresh traceable Proxy on every read of a tracked Service,
// so keying a WeakMap by the raw proxy misses on the next read or plugin reload.
// Unwrapping via `Symbol.for('cordis.original')` yields the stable underlying
// service object without adding a runtime dependency on `@deepseek-ai/cordis`.
export function unwrapService(service) {
  if (service === null || typeof service !== 'object') return service
  try {
    return service[CORDIS_ORIGINAL] ?? service
  } catch {
    return service
  }
}

const sessionInboxFlushState = new WeakMap()

export function markSessionInboxDirty(session) {
  if (session === null || typeof session !== 'object') return false
  const key = unwrapService(session)
  let entry = sessionInboxFlushState.get(key)
  if (entry === undefined) {
    entry = { dirtyGen: 0, flushedGen: 0, inFlight: undefined }
    sessionInboxFlushState.set(key, entry)
  }
  entry.dirtyGen += 1
  return true
}

// DSH removed the deprecated `sessionController.page()` alias in favour of the
// identical `events()`. Read a history page through whichever API the running host
// provides: prefer `events()` (DSH 0.4+ and newer hosts), fall back to `page()`
// for older DSH releases and test doubles. Calling as a method keeps the receiver,
// which Cordis service Proxies need.
export function hasSessionEventsReader(controller) {
  return typeof controller?.events === 'function' || typeof controller?.page === 'function'
}

export function readSessionEventsPage(controller, request, signal) {
  if (typeof controller?.events === 'function') return controller.events(request, signal)
  if (typeof controller?.page === 'function') return controller.page(request, signal)
  return Promise.reject(new TypeError('sessionController.events is not a function'))
}

// DSH 0.4.0 replaced `Workspace.path` with `Workspace.defaultEnvironmentId` resolved
// through `workspaceRegistry.environments.mainDirectory(id)`. Support both 0.4.0 and
// legacy / test-double workspaces exposing `.path`.
export function workspacePathOf(registry, workspace) {
  if (workspace === null || workspace === undefined) return undefined
  if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
  if (workspace.defaultEnvironmentId !== undefined && typeof registry?.environments?.mainDirectory === 'function') {
    try {
      return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
    } catch {
      return undefined
    }
  }
  return undefined
}

// Per-session durability barrier for in-memory inbox mutations (e.g., removing
// cancelled relays or tool-job notices, or `agent.cancel` clearing the inbox,
// before acknowledging stop). Tracks a monotonic dirty generation vs. durably
// flushed generation so overlapping stop calls join an in-flight flush and
// retries after a failed/false flush re-run `sessions.flush(session)` even
// though the item is already gone from memory.
export async function ensureSessionInboxFlushed(ctx, session, { markDirty = false, label = 'session inbox' } = {}) {
  if (session === null || typeof session !== 'object') return false
  const sessions = serviceOf(ctx, 'sessions')
  if (typeof sessions?.flush !== 'function') return false
  const key = unwrapService(session)
  let entry = sessionInboxFlushState.get(key)
  if (entry === undefined) {
    if (!markDirty) return false
    entry = { dirtyGen: 0, flushedGen: 0, inFlight: undefined }
    sessionInboxFlushState.set(key, entry)
  }
  if (markDirty) entry.dirtyGen += 1
  const neededGen = entry.dirtyGen
  while (entry.flushedGen < neededGen) {
    if (entry.inFlight !== undefined) {
      await entry.inFlight
      continue
    }
    const attemptGen = entry.dirtyGen
    let settled = false
    let run
    run = (async () => {
      try {
        const flushed = await sessions.flush(session)
        if (flushed === false) {
          throw new Error(`flushing ${label} failed`)
        }
        if (attemptGen > entry.flushedGen) entry.flushedGen = attemptGen
      } finally {
        settled = true
        if (run !== undefined && entry.inFlight === run) entry.inFlight = undefined
      }
    })()
    if (!settled) entry.inFlight = run
    await run
  }
  return true
}

// Subscribe to model-request failures across DSH versions:
// - DSH <= 0.3.x emits `agent/request-error` with `{ agent, turn, step, provider, failure, retryPolicy, signal }`.
// - DSH 0.4.0+ replaced it with `agent/request-finish`, which fires on every finished attempt and
//   carries `{ agent, turn, step, config: { provider, ... }, reason, retryPolicy, signal }` where
//   failures have `reason.kind === 'error' || reason.kind === 'aborted'` and `reason.failure`.
// Non-failure `agent/request-finish` completions pass straight through to `next()`.
export function onAgentRequestFailure(ctx, handler, options) {
  if (typeof ctx?.on !== 'function') return () => {}
  const register = (event, listener) => (options === undefined ? ctx.on(event, listener) : ctx.on(event, listener, options))
  const offError = register('agent/request-error', (payload, next) => {
    const failure = payload?.failure
    const withFailure = async (nextFailure, run) => {
      const prev = payload.failure
      payload.failure = nextFailure
      try {
        return await run()
      } finally {
        payload.failure = prev
      }
    }
    return handler(payload, next, {
      failure,
      provider: payload?.provider,
      withFailure,
    })
  })
  const offFinish = register('agent/request-finish', (payload, next) => {
    const reason = payload?.reason
    if ((reason?.kind !== 'error' && reason?.kind !== 'aborted') || reason.failure === undefined) {
      return next()
    }
    const failure = reason.failure
    const withFailure = async (nextFailure, run) => {
      const prevReason = payload.reason
      payload.reason = { ...prevReason, failure: nextFailure }
      try {
        return await run()
      } finally {
        payload.reason = prevReason
      }
    }
    return handler(payload, next, {
      failure,
      provider: payload?.config?.provider ?? payload?.provider,
      withFailure,
    })
  })
  return () => {
    offError?.()
    offFinish?.()
  }
}
