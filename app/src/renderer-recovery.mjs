// Renderer crash recovery policy for the desktop team window (#4644).
// Delays automatic reloads after a crash so teardown/Crashpad/Windows commit settle
// instead of looping in 2-6 ms, escalates backoff across clustered crashes even if
// each run crosses the 60 s stability threshold, and pauses into the recovery card
// on rapid repeat exits or sustained crash storms inside a sliding window.

export const MAIN_RENDERER_STABLE_MS = 60_000
export const MAIN_RENDERER_READY_MS = 20_000
export const RENDERER_RELOAD_BACKOFF_MS = Object.freeze([1_000, 3_000, 8_000])
export const RENDERER_CRASH_WINDOW_MS = 10 * 60_000

/** Formats a non-zero 32-bit integer exit code as unsigned hex (e.g. -2147483645 -> 0x80000003). */
export function formatExitCodeHex(exitCode) {
  if (!Number.isInteger(exitCode) || exitCode === 0) return undefined
  return `0x${(exitCode >>> 0).toString(16).toUpperCase().padStart(8, '0')}`
}

/** Maps an Electron render-process-gone reason to the recovery card's user-facing cause. */
export function viewFailedCauseForExit(reason) {
  return reason === 'oom' ? 'oom' : 'crashed'
}

export function createRendererRecovery({
  stableMs = MAIN_RENDERER_STABLE_MS,
  backoffMs = RENDERER_RELOAD_BACKOFF_MS,
  windowMs = RENDERER_CRASH_WINDOW_MS,
  now = () => performance.now(),
} = {}) {
  let readySince
  let loadStartedAt
  let triedSinceStable = false
  let crashTimes = []
  let autoReloadTimes = []

  const prune = (at) => {
    const cutoff = at - windowMs
    if (crashTimes.length > 0) crashTimes = crashTimes.filter(ts => ts > cutoff)
    if (autoReloadTimes.length > 0) autoReloadTimes = autoReloadTimes.filter(ts => ts > cutoff)
  }

  return {
    markReady() {
      readySince = now()
    },
    clearReady() {
      readySince = undefined
    },
    isStable() {
      return readySince !== undefined && now() - readySince >= stableMs
    },
    uptimeMs(wasReady) {
      const origin = wasReady ? readySince : loadStartedAt
      if (origin === undefined) return undefined
      return Math.max(0, Math.round(now() - origin))
    },
    onMainNavigation() {
      const at = now()
      if (readySince !== undefined && at - readySince >= stableMs) triedSinceStable = false
      readySince = undefined
      loadStartedAt = at
    },
    crashesInWindow() {
      prune(now())
      return crashTimes.length
    },
    resetWindow() {
      crashTimes = []
      autoReloadTimes = []
    },
    reset() {
      triedSinceStable = false
      crashTimes = []
      autoReloadTimes = []
    },
    decideCrash({ reason, asked = false, recoveringInStart = false } = {}) {
      const at = now()
      prune(at)
      const stable = readySince !== undefined && at - readySince >= stableMs
      readySince = undefined
      if (asked) {
        return {
          action: 'reload',
          delayMs: 0,
          immediate: true,
          attempt: 0,
          crashesInWindow: crashTimes.length,
        }
      }
      crashTimes.push(at)
      const crashesInWindow = crashTimes.length
      if (recoveringInStart || (triedSinceStable && !stable)) {
        return {
          action: 'stop',
          stopReason: 'another renderer exit',
          cause: viewFailedCauseForExit(reason),
          crashesInWindow,
        }
      }
      if (autoReloadTimes.length >= backoffMs.length) {
        return {
          action: 'stop',
          stopReason: 'repeated renderer exits',
          cause: viewFailedCauseForExit(reason),
          crashesInWindow,
        }
      }
      const attempt = autoReloadTimes.length + 1
      const delayMs = backoffMs[autoReloadTimes.length]
      triedSinceStable = true
      autoReloadTimes.push(at)
      return {
        action: 'reload',
        delayMs,
        immediate: false,
        attempt,
        crashesInWindow,
      }
    },
  }
}
