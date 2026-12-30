// Pure foreground-state and in-flight-deduped chained polling helpers.
// Kept free of React/RN imports so unit tests can exercise scheduling directly in Node.

export function isAppStateActive(state: string | null | undefined): boolean {
  return (state ?? 'active') === 'active'
}

export interface ChainedPollOptions {
  task: () => Promise<void> | void
  intervalMs: number
  immediate?: boolean
  active?: boolean
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
}

export interface ChainedPoller {
  trigger(): void
  setActive(active: boolean, options?: { immediate?: boolean }): void
  stop(): void
}

// Schedules the next poll `intervalMs` AFTER the previous run settles, preventing
// overlapping RPC pileups on slow links. Calling `trigger()` or resuming via
// `setActive(true)` while a run is still in flight coalesces into at most one
// immediate follow-up run once it completes, so rapid background/foreground
// toggles never launch overlapping duplicate requests.
export function startChainedPoll({
  task,
  intervalMs,
  immediate = true,
  active: initialActive = true,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}: ChainedPollOptions): ChainedPoller {
  let stopped = false
  let active = initialActive
  let running = false
  let rerun = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeoutFn(timer)
      timer = undefined
    }
  }

  const scheduleNext = () => {
    if (stopped || !active) return
    clearTimer()
    timer = setTimeoutFn(() => {
      timer = undefined
      void run()
    }, intervalMs)
  }

  const run = async () => {
    if (stopped || !active) return
    if (running) {
      rerun = true
      return
    }
    clearTimer()
    running = true
    try {
      await task()
    } catch {
      // Errors are handled inside `task`; keep the poll chain alive across transient failures.
    } finally {
      running = false
      if (!stopped && active) {
        if (rerun) {
          rerun = false
          void run()
        } else {
          scheduleNext()
        }
      } else {
        rerun = false
      }
    }
  }

  if (active) {
    if (immediate) void run()
    else scheduleNext()
  }

  return {
    trigger() {
      if (stopped || !active) return
      void run()
    },
    setActive(nextActive, options) {
      if (stopped || nextActive === active) return
      active = nextActive
      if (!active) {
        rerun = false
        clearTimer()
        return
      }
      const runImmediately = options?.immediate ?? true
      if (runImmediately) {
        void run()
      } else if (!running) {
        scheduleNext()
      }
    },
    stop() {
      stopped = true
      active = false
      rerun = false
      clearTimer()
    },
  }
}
