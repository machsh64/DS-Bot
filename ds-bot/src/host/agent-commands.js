import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'

// The DSH slash commands do not run in a Bot's chat or in a group chat.
//
// DSH's command registry has no "remove for this Session" call: it offers register,
// list, find and execute only. An agent-scoped registration, though, shadows the global
// and ancestor-scope (e.g. preset) definitions of the same name for that agent alone.
// This module mounts one small plugin under each agent, reads the commands service
// through reflection, and — once the Session is known to be a Bot chat or a group's
// own Session — maintains an incremental diff of same-name shadows for every inherited
// command that agent sees (global + parent/preset scopes), coalescing bursts of external
// `commands/change` events and tearing down shadows inside `applying` before an agent
// scope disposes. A typed `/name args` in those Sessions then reaches this error result
// instead of the DSH command.
//
// What it cannot do, by design of the documented API: take the rows out of the `/` menu.
// The menu rows remain (first-party rows keep their own localized copy; the shadow carries
// the host descriptor's identity and input hint so the client still claims them); only
// execution is stopped here. Skills are a separate `/` source and are not touched.
//
// The whole shield is one module and one switch: `config.commandShield: false` in the
// host config turns it off, and removing this module (and its MODULES entry in index.js)
// removes it entirely — expected when DSH enables session-scoped trigger sources upstream.
const PROBE_AGENT = Object.freeze({ session: Object.freeze({ id: '__ds_bot_command_shield_probe__' }) })

export function install(rt) {
  if (rt.config?.commandShield === false) return
  const { ctx } = rt
  // Which Sessions are a Bot's own chat or a group's own relay Session. A Bot's group
  // member Sessions are not either: the group's own Session is the one whose `/` menu
  // the user sees in a group chat.
  // A Bot created moments ago may not be indexed in chatOwners yet when its first agent
  // is created, so also match the Session in the saved state.
  const botChat = sessionId => Object.values(rt.state?.bots ?? {}).some(bot => rt.chatOf?.(bot.id) === sessionId)
  const roomChat = sessionId => rt.roomOf?.(sessionId) !== undefined
    || Object.values(rt.state?.rooms ?? {}).some(room => rt.sessionOfRoom?.(room) === sessionId)
  const covered = sessionId => rt.chatOwners?.has?.(sessionId) === true || roomChat(sessionId) || botChat(sessionId)
  const isGroup = sessionId => roomChat(sessionId)
  const refusal = (sessionId, name) => {
    const where = isGroup(sessionId) ? 'a group chat' : "a Bot's chat"
    const goal = name === 'goal' && isGroup(sessionId) ? ' Use the group Goal in the group details panel instead.' : ''
    return `The DSH /${name} command does not run in ${where}.${goal}`
  }
  const rowCopy = sessionId => isGroup(sessionId)
    ? 'Not available in a group chat — use the group’s own controls'
    : 'Not available in a Bot chat — use the Bot’s own controls'
  // DSH's `commands.list(agent)` returns only descriptor fields (no scope), so an
  // existing command in the exact agent scope surfaces only as this scoped-layer
  // collision error from `CommandLayer` in `@deepseek-ai/dsh-commands`.
  const isSameScopeCollision = (error, name) => (
    typeof error?.message === 'string'
    && error.message === `command "${name}" is already registered in this scope`
  )
  const shadowSignature = (definition, group) => JSON.stringify([
    group ? 1 : 0,
    definition.definitionId === undefined ? 0 : 1,
    definition.definitionId ?? '',
    definition.input === undefined ? 0 : 1,
    definition.input?.hint ?? '',
    definition.input?.attachments === true ? 1 : 0,
  ])
  // Session id → the shield mounted under that Session's agent.
  const shields = new Map()
  // Re-entrant depth guard: our own lifts/registrations notify `commands/change` too.
  // `applying` brackets every pass; `ownChangeEvents` accounts for the synchronous
  // notification each shield-owned register/lift is about to emit. Any further
  // commands/change (and any tools/change — the shield never emits it) observed while
  // applying is external and recorded in `resyncPending`, then flushed once at zero.
  let applying = 0
  let disposed = false
  let resyncScheduled = false
  let resyncPending = false
  let ownChangeEvents = 0

  // Run one shield-owned commands mutation. ScopedLayers emits commands/change once
  // synchronously per successful register/lift; consume exactly that echo. If a
  // listener fired another external change inside the same call, its extra event
  // still ends up in `resyncPending`.
  const ownChange = (run) => {
    const owed = ownChangeEvents
    ownChangeEvents += 1
    try { return run() } finally { ownChangeEvents = Math.min(ownChangeEvents, owed) }
  }

  const isFiberInactive = (fiber) => (
    fiber !== undefined && (fiber.uid === null || (typeof fiber.state === 'number' && fiber.state >= 3))
  )

  const isShieldActive = (shield) => (
    !shield.disposed
    && !isFiberInactive(shield.child?.fiber)
    && !isFiberInactive(shield.fiber)
    && !isFiberInactive(shield.agent?.ctx?.fiber)
  )

  const liftAllShadows = (shield) => {
    if (shield.shadows.size === 0) return
    const entries = Array.from(shield.shadows.values())
    shield.shadows.clear()
    for (const entry of entries) {
      try { ownChange(() => entry.lift()) } catch { /* already lifted */ }
    }
  }

  const teardownShield = (shield, { fromScopeGuard = false } = {}) => {
    if (shield.disposed) return
    shield.disposed = true
    if (shields.get(shield.sessionId) === shield) shields.delete(shield.sessionId)
    if (shields.size === 0) resyncPending = false
    shield.resolveReady?.()
    shield.warned.clear()
    const guard = shield.scopeGuard
    shield.scopeGuard = undefined
    if (!fromScopeGuard) {
      try { guard?.() } catch { /* already disposed */ }
    }
    applying += 1
    try {
      liftAllShadows(shield)
    } finally {
      endApplying()
    }
  }

  // Query the unshadowed inherited commands for this agent (global + parent/preset
  // scopes) so existing shadows never hide removed or updated underlying commands.
  const listUnderlying = (shield) => {
    const { commands } = shield
    const scopeKey = shield.scopeKey
      ?? (shield.child !== undefined ? scopeOf(shield.child) : undefined)
      ?? (shield.agent?.ctx !== undefined ? scopeOf(shield.agent.ctx) : undefined)
    if (scopeKey !== undefined) {
      shield.scopeKey = scopeKey
      try {
        const inherited = commands.list(scopeParentOf(scopeKey))
        if (Array.isArray(inherited)) return { definitions: inherited, exact: true }
      } catch { /* hybrid mock requires an agent-shaped argument; fall back below */ }
    }
    try {
      const probed = commands.list(PROBE_AGENT)
      if (Array.isArray(probed)) {
        // Match against the copy recorded when the shadow was registered, not the
        // session's current copy: after a Bot↔group flip the old shadow still
        // carries the previous copy and must still be recognised as our own.
        const leaksOwnShadow = shield.shadows.size > 0 && probed.some(def => {
          const own = shield.shadows.get(def?.name)
          return own !== undefined && def?.description === own.copy
        })
        if (!leaksOwnShadow) return { definitions: probed, exact: true }
      }
    } catch { /* mock inspects custom fields on agent; fall back to merged agent view */ }
    return { definitions: commands.list(shield.agent), exact: false }
  }

  const sync = (shield) => {
    if (!isShieldActive(shield)) {
      teardownShield(shield)
      return
    }
    const commands = shield.commands
    if (commands === undefined) return
    // The agent can arrive before its Bot or group is in the state (a Bot created a
    // moment ago); the shield mounts for every agent and waits for that Session to
    // become known, then registers its shadows on the next sync.
    const isCovered = covered(shield.sessionId)
    const group = isCovered && isGroup(shield.sessionId)
    shield.wasCovered = isCovered
    shield.wasGroup = group
    if (!isCovered) {
      liftAllShadows(shield)
      shield.warned.clear()
      return
    }

    const { definitions, exact } = listUnderlying(shield)
    const copy = rowCopy(shield.sessionId)
    const desired = new Map()
    for (const definition of definitions) {
      if (typeof definition?.name !== 'string') continue
      // A shadow keeps the copy string it was registered with. Comparing against the
      // session's *current* copy misses it after a Bot↔group flip, which would leave
      // the stale descriptor in `desired` and skip the lift-and-re-query refresh.
      const own = exact ? undefined : shield.shadows.get(definition.name)
      if (own !== undefined && definition.description === own.copy) {
        if (!desired.has(definition.name)) desired.set(definition.name, null)
        continue
      }
      desired.set(definition.name, definition)
    }

    for (const name of Array.from(shield.warned.keys())) {
      if (!desired.has(name)) shield.warned.delete(name)
    }

    // Lift only shadows whose underlying command disappeared or changed signature.
    for (const [name, entry] of Array.from(shield.shadows.entries())) {
      if (!desired.has(name)) {
        shield.shadows.delete(name)
        try { ownChange(() => entry.lift()) } catch { /* already lifted */ }
        continue
      }
      const definition = desired.get(name)
      if (definition === null) {
        if (entry.group !== group) {
          shield.shadows.delete(name)
          try { ownChange(() => entry.lift()) } catch { /* already lifted */ }
          const refreshed = commands.list(shield.agent).find(d => d?.name === name)
          if (refreshed !== undefined) desired.set(name, refreshed)
          else desired.delete(name)
        }
        continue
      }
      if (entry.signature !== shadowSignature(definition, group)) {
        shield.shadows.delete(name)
        try { ownChange(() => entry.lift()) } catch { /* already lifted */ }
      }
    }

    // Register shadows only for added or replaced commands.
    for (const [name, definition] of desired.entries()) {
      if (definition === null || shield.shadows.has(name)) continue
      if (!isShieldActive(shield)) {
        teardownShield(shield)
        return
      }
      try {
        // Keep the host descriptor's identity and input hint: the client uses them to
        // claim a typed line with arguments and to keep the row's first-party face.
        // Dropping them would leave `/name args` as a plain prompt.
        const lift = ownChange(() => commands.register({
          name,
          description: copy,
          ...(definition.definitionId === undefined ? {} : { definitionId: definition.definitionId }),
          ...(definition.input === undefined ? {} : { input: definition.input }),
          handler: () => ({ kind: 'error', text: refusal(shield.sessionId, name) }),
        }))
        shield.shadows.set(name, {
          lift: typeof lift === 'function' ? lift : () => {},
          signature: shadowSignature(definition, group),
          group,
          copy,
        })
        shield.warned.delete(name)
      } catch (error) {
        // A same-name command already in this exact agent scope keeps its own handler.
        if (isSameScopeCollision(error, name)) {
          shield.warned.delete(name)
          continue
        }
        if (error?.code === 'INACTIVE_EFFECT' || !isShieldActive(shield)) {
          teardownShield(shield)
          return
        }
        const reason = String(error?.message ?? error)
        let reasons = shield.warned.get(name)
        if (reasons === undefined) {
          reasons = new Set()
          shield.warned.set(name, reasons)
        }
        if (!reasons.has(reason)) {
          reasons.add(reason)
          rt.warn?.('ds-bot: the DSH /%s command could not be shadowed for %s: %s', name, shield.sessionId, reason)
        }
      }
    }
  }
  const queueResync = () => {
    if (disposed || resyncScheduled) return
    resyncScheduled = true
    queueMicrotask(() => {
      resyncScheduled = false
      if (disposed) return
      if (applying > 0) {
        resyncPending = true
        return
      }
      resyncPending = false
      resync()
    })
  }
  const endApplying = () => {
    applying -= 1
    if (applying === 0 && resyncPending) queueResync()
  }
  const resync = () => {
    if (disposed || applying > 0) return
    applying += 1
    try {
      for (const shield of Array.from(shields.values())) sync(shield)
    } finally {
      endApplying()
    }
  }
  const scheduleResync = () => {
    if (disposed) return
    if (applying > 0) {
      resyncPending = true
      return
    }
    queueResync()
  }
  const onCommandsChange = () => {
    if (disposed) return
    if (ownChangeEvents > 0) {
      ownChangeEvents -= 1
      return
    }
    scheduleResync()
  }
  const resyncSaved = () => {
    if (disposed) return
    if (applying > 0) {
      resyncPending = true
      return
    }
    applying += 1
    try {
      for (const shield of Array.from(shields.values())) {
        if (!isShieldActive(shield)) {
          teardownShield(shield)
          continue
        }
        const isCovered = covered(shield.sessionId)
        const group = isCovered && isGroup(shield.sessionId)
        if (isCovered !== shield.wasCovered || group !== shield.wasGroup) sync(shield)
      }
    } finally {
      endApplying()
    }
  }

  const mount = (agent) => {
    const sessionId = agent?.session?.id
    if (disposed || typeof sessionId !== 'string' || shields.has(sessionId)) return undefined
    // Test doubles and non-interactive hosts have no plugin seam; a Bot without it simply
    // keeps the DSH commands.
    if (typeof agent.ctx?.plugin !== 'function') return undefined
    const shield = {
      sessionId,
      agent,
      child: undefined,
      commands: undefined,
      scopeKey: scopeOf(agent.ctx),
      shadows: new Map(),
      warned: new Map(),
      wasCovered: false,
      wasGroup: false,
      disposed: false,
      fiber: undefined,
      scopeGuard: undefined,
    }
    shield.ready = new Promise((resolve) => { shield.resolveReady = resolve })
    shields.set(sessionId, shield)
    try {
      // The plugin must be mounted beneath the agent's context: reading
      // `agent.ctx.commands` directly throws "cannot get property commands without
      // inject", and only a registration from inside this plugin belongs to the agent's
      // scope (its fiber goes with the agent). It reads the service through reflection
      // rather than `inject: ['commands']`: in a spike the injection resolved under the
      // first agent but stayed undefined for the agents mounted after it, while `get`
      // answers on every child context.
      shield.fiber = agent.ctx.plugin({
        name: 'ds-bot-command-shield',
        inject: [],
        apply(child) {
          shield.child = child
          if (shield.disposed || !isShieldActive(shield)) {
            teardownShield(shield)
            return
          }
          shield.commands = child.get?.('commands')
          child.effect?.(() => () => teardownShield(shield), 'ds-bot: command shield cleanup')
          applying += 1
          try { if (shield.commands !== undefined) sync(shield) } finally {
            endApplying()
            shield.resolveReady?.()
          }
        },
      })
      // Register AFTER `agent.ctx.plugin(...)` on `agent.ctx`: Cordis disposes fiber
      // effects in LIFO order, so when DSH tears down an agent via `scope.dispose()`
      // before emitting `agent/disposed`, this guard removes the shield and lifts all
      // shadows inside `applying` before `shield.fiber` unwinds individual registrations.
      if (!shield.disposed && typeof agent.ctx.effect === 'function') {
        shield.scopeGuard = agent.ctx.effect(
          () => () => teardownShield(shield, { fromScopeGuard: true }),
          'ds-bot: command shield scope guard',
        )
      }
    } catch (error) {
      teardownShield(shield)
      try { shield.fiber?.dispose?.() } catch { /* already gone */ }
      rt.warn?.('ds-bot: the DSH command shield could not mount for %s: %s', sessionId, error?.message ?? error)
    }
    return shield
  }
  // `agent/created` is serial: wait for the injected plugin to register its shadows, so
  // the first command a fresh chat can send already meets the shield. The cap keeps a
  // host without the commands service from holding agent creation open.
  const mountReady = async (agent) => {
    const shield = mount(agent)
    if (shield === undefined) return
    let timer
    await Promise.race([
      shield.ready,
      new Promise((resolve) => { timer = setTimeout(resolve, 2_000); timer.unref?.() }),
    ])
    clearTimeout(timer)
  }
  const unmount = (sessionId) => {
    const shield = shields.get(sessionId)
    if (shield === undefined) return
    teardownShield(shield)
    try {
      const done = shield.fiber?.dispose?.()
      return done !== null && done !== undefined && typeof done.then === 'function' ? Promise.resolve(done).catch(() => {}) : undefined
    } catch { /* already gone */ }
  }

  ctx.on('agent/created', ({ agent }) => mountReady(agent))
  ctx.on('agent/disposed', ({ agent }) => { unmount(agent?.session?.id) })
  rt.onSessionReleased?.((sessionId) => unmount(sessionId))
  ctx.on('commands/change', onCommandsChange)
  // A preset rebind (agent-preset-registry select() -> recompose() -> rebind()) emits
  // only tools/change, never commands/change, and when both old and new presets stay
  // in use no generation is disposed/re-registered. Resync on tools/change too; the
  // incremental diff turns an unchanged command list into zero lifts/registrations.
  ctx.on('tools/change', scheduleResync)
  const offSaved = rt.onSaved?.(() => resyncSaved())
  ctx.effect(() => () => {
    disposed = true
    resyncScheduled = false
    resyncPending = false
    ownChangeEvents = 0
    offSaved?.()
    applying += 1
    try {
      for (const sessionId of Array.from(shields.keys())) unmount(sessionId)
    } finally {
      endApplying()
    }
  }, 'ds-bot: command shield cleanup')
  // A reload can inherit live agents; agent/created will not fire for them again.
  for (const agent of ctx.get?.('agents')?.list?.() ?? []) void mountReady(agent)
}
