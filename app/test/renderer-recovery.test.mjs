import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAIN_RENDERER_STABLE_MS,
  RENDERER_CRASH_WINDOW_MS,
  RENDERER_RELOAD_BACKOFF_MS,
  createRendererRecovery,
  formatExitCodeHex,
  viewFailedCauseForExit,
} from '../src/renderer-recovery.mjs'

test('formatExitCodeHex renders signed 32-bit Windows status codes as unsigned hex', () => {
  assert.equal(formatExitCodeHex(-2147483645), '0x80000003')
  assert.equal(formatExitCodeHex(-1073741819), '0xC0000005')
  assert.equal(formatExitCodeHex(1), '0x00000001')
  assert.equal(formatExitCodeHex(0), undefined)
  assert.equal(formatExitCodeHex(undefined), undefined)
  assert.equal(formatExitCodeHex(Number.NaN), undefined)
})

test('viewFailedCauseForExit maps oom exits to oom and other renderer exits to crashed', () => {
  assert.equal(viewFailedCauseForExit('oom'), 'oom')
  assert.equal(viewFailedCauseForExit('crashed'), 'crashed')
  assert.equal(viewFailedCauseForExit('abnormal-exit'), 'crashed')
  assert.equal(viewFailedCauseForExit('launch-failed'), 'crashed')
  assert.equal(viewFailedCauseForExit(undefined), 'crashed')
})

test('createRendererRecovery backs off crashes instead of reloading immediately and trips on rapid repeat exits', () => {
  let clock = 0
  const recovery = createRendererRecovery({ now: () => clock })
  recovery.markReady()
  clock = 5_000
  assert.equal(recovery.uptimeMs(true), 5_000)

  const first = recovery.decideCrash({ reason: 'crashed' })
  assert.deepEqual(first, {
    action: 'reload',
    delayMs: RENDERER_RELOAD_BACKOFF_MS[0],
    immediate: false,
    attempt: 1,
    crashesInWindow: 1,
  })

  // Renderer came back briefly and exited again before MAIN_RENDERER_STABLE_MS.
  clock += 7_000
  recovery.markReady()
  clock += 5_000
  const second = recovery.decideCrash({ reason: 'oom' })
  assert.deepEqual(second, {
    action: 'stop',
    stopReason: 'another renderer exit',
    cause: 'oom',
    crashesInWindow: 2,
  })
})

test('createRendererRecovery escalates backoff across crashes spaced past stableMs and stops at the window limit', () => {
  let clock = 0
  const recovery = createRendererRecovery({ now: () => clock })

  for (let i = 0; i < RENDERER_RELOAD_BACKOFF_MS.length; i += 1) {
    recovery.markReady()
    clock += MAIN_RENDERER_STABLE_MS + 9_000
    recovery.onMainNavigation()
    const decision = recovery.decideCrash({ reason: 'crashed' })
    assert.deepEqual(decision, {
      action: 'reload',
      delayMs: RENDERER_RELOAD_BACKOFF_MS[i],
      immediate: false,
      attempt: i + 1,
      crashesInWindow: i + 1,
    })
  }

  // Fourth crash inside the 10-minute window pauses auto-reload even after running past stableMs.
  recovery.markReady()
  clock += MAIN_RENDERER_STABLE_MS + 9_000
  const capped = recovery.decideCrash({ reason: 'crashed' })
  assert.deepEqual(capped, {
    action: 'stop',
    stopReason: 'repeated renderer exits',
    cause: 'crashed',
    crashesInWindow: RENDERER_RELOAD_BACKOFF_MS.length + 1,
  })

  // Once the sliding window expires, a fresh crash starts back at the initial backoff delay.
  clock += RENDERER_CRASH_WINDOW_MS + 1
  assert.equal(recovery.crashesInWindow(), 0)
  recovery.markReady()
  clock += MAIN_RENDERER_STABLE_MS
  recovery.onMainNavigation()
  assert.deepEqual(recovery.decideCrash({ reason: 'crashed' }), {
    action: 'reload',
    delayMs: RENDERER_RELOAD_BACKOFF_MS[0],
    immediate: false,
    attempt: 1,
    crashesInWindow: 1,
  })
})

test('asked tray kills reload immediately without spending the recovery budget, and reset clears escalation', () => {
  let clock = 0
  const recovery = createRendererRecovery({ now: () => clock })
  recovery.markReady()
  clock = 10_000

  assert.deepEqual(recovery.decideCrash({ reason: 'killed', asked: true }), {
    action: 'reload',
    delayMs: 0,
    immediate: true,
    attempt: 0,
    crashesInWindow: 0,
  })
  assert.deepEqual(recovery.decideCrash({ reason: 'crashed' }), {
    action: 'reload',
    delayMs: RENDERER_RELOAD_BACKOFF_MS[0],
    immediate: false,
    attempt: 1,
    crashesInWindow: 1,
  })

  recovery.reset()
  assert.equal(recovery.crashesInWindow(), 0)
  assert.deepEqual(recovery.decideCrash({ reason: 'crashed' }), {
    action: 'reload',
    delayMs: RENDERER_RELOAD_BACKOFF_MS[0],
    immediate: false,
    attempt: 1,
    crashesInWindow: 1,
  })
})

test('resetWindow clears the 10-minute escalation history without dropping the stability guard', () => {
  let clock = 0
  const recovery = createRendererRecovery({ now: () => clock })
  for (let i = 0; i < RENDERER_RELOAD_BACKOFF_MS.length; i += 1) {
    recovery.markReady()
    clock += MAIN_RENDERER_STABLE_MS + 1_000
    recovery.onMainNavigation()
    assert.equal(recovery.decideCrash({ reason: 'crashed' }).action, 'reload')
  }
  recovery.resetWindow()
  assert.equal(recovery.crashesInWindow(), 0)
  // An immediate crash before staying ready for stableMs still stops.
  recovery.markReady()
  clock += 5_000
  assert.equal(recovery.decideCrash({ reason: 'crashed' }).action, 'stop')
  // Once the page stays ready past stableMs, recovery starts fresh at the initial backoff
  // (the earlier stopped exit remains counted in the 10-minute window).
  recovery.markReady()
  clock += MAIN_RENDERER_STABLE_MS + 1_000
  recovery.onMainNavigation()
  assert.deepEqual(recovery.decideCrash({ reason: 'crashed' }), {
    action: 'reload',
    delayMs: RENDERER_RELOAD_BACKOFF_MS[0],
    immediate: false,
    attempt: 1,
    crashesInWindow: 2,
  })
})

test('recoveringInStart stops immediately on another exit regardless of stability', () => {
  let clock = 0
  const recovery = createRendererRecovery({ now: () => clock })
  recovery.markReady()
  clock = MAIN_RENDERER_STABLE_MS * 2
  assert.deepEqual(recovery.decideCrash({ reason: 'crashed', recoveringInStart: true }), {
    action: 'stop',
    stopReason: 'another renderer exit',
    cause: 'crashed',
    crashesInWindow: 1,
  })
})
