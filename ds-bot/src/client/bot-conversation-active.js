import { currentPart } from './text.js'

// Keeps DSH's conversation surface active (never inert hero / workspace-picker mode)
// for blank Bot and group sessions in plugin mode.
//
// Bots with a custom working folder (`bot.workDir`) outside registered DSH workspaces
// intentionally create sessions by `cwd` alone (`#710`) so DSH's Agent-mode workspace
// sidebar is not polluted. When `/new-part`, TurnError recovery, or session recovery
// starts a clean (`bare: true`) part, that session has no turns (`blank: true`) and
// belongs to no DSH workspace. DSH's `ConversationContent` treats any blank session
// without a workspace as `inert` (locking `InputBar` with `disabled: true` and
// `contentEditable="false"` as a workspace-picker trigger), while DS Bot's conversation
// styles hide the workspace picker row — leaving the composer permanently dead.
//
// Registering a lightweight view target on `ctx.uiConversation.views` (only while DS Bot's
// conversation group is mounted, so Agent mode and Classic Agent `plain` sessions stay
// untouched) and activating it for blank team sessions causes DSH's `conversationPhase()`
// to report `'active'`, keeping `ConversationMainPanel` out of `hero` phase and `InputBar`
// editable immediately — without touching DSH's workspace registry or patching DSH.
export const BOT_ACTIVE_VIEW_TARGET = 'ds-bot:active'

const NOOP = () => {}

const isTeamSession = (snap, sessionId) => Boolean(
  sessionId !== undefined
  && (snap?.byId?.[sessionId] !== undefined || snap?.roomsById?.[sessionId] !== undefined),
)

export function installBotConversationActive({ uiConversation, sessions, uiSession, roster }) {
  if (
    typeof uiConversation?.views?.register !== 'function'
    || typeof uiConversation?.binding !== 'function'
    || typeof sessions?.binding !== 'function'
  ) {
    return NOOP
  }

  let disposed = false
  const activated = new WeakSet()
  const sessionUnsubs = new Map()
  const retainUnsubs = new Map()

  const disposeView = uiConversation.views.register({
    target: BOT_ACTIVE_VIEW_TARGET,
    create: () => ({
      empty: true,
      replace: () => true,
      apply: () => true,
    }),
    isActive: () => true,
  })

  const stopWatchingSession = (sessionId) => {
    const entry = sessionUnsubs.get(sessionId)
    if (entry !== undefined) {
      sessionUnsubs.delete(sessionId)
      entry.off()
    }
  }

  const stopWatchingRetain = (sessionId) => {
    const off = retainUnsubs.get(sessionId)
    if (off !== undefined) {
      retainUnsubs.delete(sessionId)
      off()
    }
  }

  const activateIfBlank = (sessionId, row) => {
    if (disposed || !sessionId) return
    let binding
    try {
      binding = sessions.binding(sessionId)
    } catch {
      return
    }
    if (binding === undefined) return
    const existingWatch = sessionUnsubs.get(sessionId)
    if (existingWatch !== undefined && existingWatch.binding !== binding) {
      stopWatchingSession(sessionId)
    }
    if (activated.has(binding)) {
      stopWatchingSession(sessionId)
      return
    }
    const snap = binding.session?.getSnapshot?.()
    const summaryBlank = row?.blank
    // Match DSH's `ConversationMainPanel` hero condition 1-to-1 so `settling` is
    // preserved for non-blank sessions across the full `cold -> loading -> open`
    // retain sequence: activate immediately when the list summary already proves the
    // session blank, or once the session has settled `open` as blank.
    const isBlank = summaryBlank === true
      || (snap?.blank === true && snap?.openState === 'open')
    if (isBlank) {
      stopWatchingSession(sessionId)
      activated.add(binding)
      try {
        uiConversation.binding(binding).activate(BOT_ACTIVE_VIEW_TARGET)
      } catch {
        activated.delete(binding)
      }
      return
    }
    // While a team session is still `cold` (just retained before `open()` runs),
    // `loading`, or `error` (may retry `open()` / `resync()` on the same binding
    // without re-emitting `sessions.list`), watch its session binding until it
    // settles in `open` so a stale-summary blank session activates as soon as it
    // opens.
    const unsettled = snap?.openState === 'cold' || snap?.openState === 'loading' || snap?.openState === 'error'
    if (unsettled && typeof binding.session?.subscribe === 'function' && !sessionUnsubs.has(sessionId)) {
      const off = binding.session.subscribe(() => {
        if (disposed) return
        if (sessionUnsubs.get(sessionId)?.binding !== binding) return
        const latest = binding.session?.getSnapshot?.()
        if (latest?.openState === 'open') {
          stopWatchingSession(sessionId)
        }
        sync()
      })
      sessionUnsubs.set(sessionId, { binding, off })
    }
  }

  const sync = () => {
    if (disposed) return
    const rosterSnap = roster?.getSnapshot?.()
    if (!rosterSnap?.ready) return
    const byId = sessions.list?.getSnapshot?.()?.byId ?? {}
    const candidateIds = new Set()
    const retainCandidateIds = new Set()
    for (const row of Object.values(byId)) {
      if (isTeamSession(rosterSnap, row?.id)) {
        candidateIds.add(row.id)
        if (row.blank === true) retainCandidateIds.add(row.id)
      }
    }
    for (const bot of rosterSnap.bots ?? []) {
      const id = currentPart(bot)
      if (id) {
        candidateIds.add(id)
        retainCandidateIds.add(id)
      }
    }
    for (const room of rosterSnap.rooms ?? []) {
      const id = room?.sessionId ?? room?.id
      if (id) {
        candidateIds.add(id)
        retainCandidateIds.add(id)
      }
    }
    const activeIds = new Set()
    const wantedRetainIds = new Set()
    for (const id of candidateIds) {
      let binding
      try {
        binding = sessions.binding(id)
      } catch {
        continue
      }
      if (binding === undefined) {
        // Watch retention directly only for current Bot/group parts and blank team rows so
        // late bindings (e.g. retainAgentScope or pre-list-flush retain) activate without
        // allocating root-lifetime retain observers for non-blank historical sessions.
        if (retainCandidateIds.has(id) && typeof sessions.retainInfo === 'function') {
          wantedRetainIds.add(id)
          if (!retainUnsubs.has(id)) {
            try {
              const off = sessions.retainInfo(id)?.subscribe?.(sync)
              if (typeof off === 'function') retainUnsubs.set(id, off)
            } catch { /* ignore unavailable retainInfo observer */ }
          }
        }
        continue
      }
      stopWatchingRetain(id)
      activeIds.add(id)
      activateIfBlank(id, byId[id])
    }
    for (const id of Array.from(retainUnsubs.keys())) {
      if (!wantedRetainIds.has(id)) stopWatchingRetain(id)
    }
    for (const id of Array.from(sessionUnsubs.keys())) {
      if (!activeIds.has(id)) stopWatchingSession(id)
    }
  }

  const offList = sessions.list?.subscribe?.(sync) ?? NOOP
  const offRoster = roster?.subscribe?.(sync) ?? NOOP
  // Also follow main-view selection changes in case a binding arrives without re-emitting list/roster.
  const offCurrent = uiSession?.adapter?.current?.subscribe?.(sync) ?? NOOP
  sync()

  return () => {
    if (disposed) return
    disposed = true
    offList()
    offRoster()
    offCurrent()
    for (const id of Array.from(retainUnsubs.keys())) stopWatchingRetain(id)
    for (const id of Array.from(sessionUnsubs.keys())) stopWatchingSession(id)
    disposeView()
  }
}
