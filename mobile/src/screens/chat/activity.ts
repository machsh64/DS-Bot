// Pure stabilization logic for the chat bottom status row (ActionRow) and the
// header's Reconnecting indicator. Kept React-Native-free so unit tests run
// directly under Node 24.

export const ACTION_ROW_HEIGHT = 36
// Match desktop activity-row.js PHRASE_HOLD_MS so rapid tool transitions stay readable.
export const ACTIVITY_PHRASE_HOLD_MS = 800
// Bridge brief true -> false -> true poll gaps (multi-turn handoffs, group speaker
// switches, relay RTT) without unmounting LiveMark or flashing the row.
export const ACTIVITY_EXIT_GRACE_MS = 600
export const ACTIVITY_FADE_MS = 150
// Suppress brief sub-second reconnect flashes in the chat header; auth errors show at once.
export const RECONNECT_BANNER_DELAY_MS = 1_500

export interface ActivityTarget<TBot extends { id: string } = { id: string }> {
  bot: TBot
  doing: string
  state: string
}

export interface ActivitySnapshot<TBot extends { id: string } = { id: string }> {
  entry: ActivityTarget<TBot> | null
  visible: boolean
  shownAt: number
}

export interface ActivityTransition<TBot extends { id: string } = { id: string }> {
  snapshot: ActivitySnapshot<TBot>
  /** Delay (ms) before applying a deferred phrase swap, or null if none. */
  swapAfterMs: number | null
  /** Delay (ms) before hiding a running row after target turns null, or null if none. */
  hideAfterMs: number | null
}

export function sameActivityDisplay<TBot extends { id: string }>(
  a: ActivityTarget<TBot>,
  b: ActivityTarget<TBot>,
): boolean {
  return a.bot.id === b.bot.id && a.doing === b.doing && a.state === b.state
}

/**
 * Compute the next visible status snapshot given the current state and latest target.
 * - Entering from idle shows immediately (no sluggish delay after sending).
 * - Rapid phrase/state changes on the same Bot wait until ACTIVITY_PHRASE_HOLD_MS elapses.
 * - Switching to a different Bot (group speaker change) updates immediately.
 * - Leaving to idle holds the last row for ACTIVITY_EXIT_GRACE_MS so brief gaps do not flicker.
 */
export function resolveActivityTransition<TBot extends { id: string }>(
  current: ActivitySnapshot<TBot>,
  target: ActivityTarget<TBot> | null,
  now: number,
  options: { phraseHoldMs?: number; exitGraceMs?: number } = {},
): ActivityTransition<TBot> {
  const phraseHoldMs = options.phraseHoldMs ?? ACTIVITY_PHRASE_HOLD_MS
  const exitGraceMs = options.exitGraceMs ?? ACTIVITY_EXIT_GRACE_MS

  if (target === null) {
    if (current.entry === null || !current.visible) {
      return { snapshot: current, swapAfterMs: null, hideAfterMs: null }
    }
    return { snapshot: current, swapAfterMs: null, hideAfterMs: exitGraceMs }
  }

  if (current.entry === null) {
    return {
      snapshot: { entry: target, visible: true, shownAt: now },
      swapAfterMs: null,
      hideAfterMs: null,
    }
  }

  if (sameActivityDisplay(current.entry, target)) {
    const needsUpdate = !current.visible || current.entry.bot !== target.bot
    return {
      snapshot: needsUpdate
        ? { entry: target, visible: true, shownAt: current.visible ? current.shownAt : now }
        : current,
      swapAfterMs: null,
      hideAfterMs: null,
    }
  }

  const botChanged = current.entry.bot.id !== target.bot.id
  const elapsed = now - current.shownAt
  if (!current.visible || botChanged || elapsed >= phraseHoldMs) {
    return {
      snapshot: { entry: target, visible: true, shownAt: now },
      swapAfterMs: null,
      hideAfterMs: null,
    }
  }

  return {
    snapshot: current.entry.bot !== target.bot
      ? { ...current, entry: { ...current.entry, bot: target.bot } }
      : current,
    swapAfterMs: Math.max(0, phraseHoldMs - elapsed),
    hideAfterMs: null,
  }
}

export function shouldShowReconnectImmediately(params: {
  hasTeam: boolean
  online: boolean
  hasAuthError: boolean
}): boolean {
  return params.hasTeam && !params.online && params.hasAuthError
}

export type HeaderBannerMode = 'none' | 'auth-inline' | 'reconnecting-float'

/**
 * Auth-error banners include an interactive `Sign in` Pressable, so they must stay
 * in normal document flow inside the Header's native Android/iOS touch bounds.
 * Read-only `Reconnecting…` uses a non-interactive floating overlay after the delay
 * so brief reconnects never shift chat layout.
 */
export function resolveHeaderBannerMode(params: {
  hasTeam: boolean
  online: boolean
  hasAuthError: boolean
  delayedOffline: boolean
}): HeaderBannerMode {
  if (!params.hasTeam || params.online) return 'none'
  if (params.hasAuthError) return 'auth-inline'
  return params.delayedOffline ? 'reconnecting-float' : 'none'
}
