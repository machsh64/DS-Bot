import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  acquireSingleInstanceLock,
  clearUpdateHandoffMarker,
  DEFAULT_LOCK_RETRY_MS,
  DEFAULT_LOCK_WAIT_MS,
  detectUpdateHandoff,
  formatLockFailureDiagnostic,
  formatLockRecoveryLog,
  HANDOFF_MAX_AGE_MS,
  handoffMarkerPath,
  hasUpdatedArg,
  readUpdateHandoffMarker,
  resolveLockTiming,
  writeUpdateHandoffMarker,
} from '../src/single-instance.mjs'

describe('update handoff detection', () => {
  test('hasUpdatedArg detects --updated before any -- separator', () => {
    assert.equal(hasUpdatedArg(['DS Bot.exe', '--updated']), true)
    assert.equal(hasUpdatedArg(['DS Bot.exe', '--foo', '--updated', '--bar']), true)
    assert.equal(hasUpdatedArg(['DS Bot.exe']), false)
    assert.equal(hasUpdatedArg(['DS Bot.exe', '--', '--updated']), false)
  })

  test('handoff marker round-trips for another PID within TTL and ignores stale, future, corrupt, or self-PID markers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-handoff-'))
    try {
      const t0 = 1_700_000_000_000
      writeUpdateHandoffMarker(dir, { reason: 'update', pid: 4242, now: () => t0 })
      const saved = JSON.parse(readFileSync(handoffMarkerPath(dir), 'utf8'))
      assert.deepEqual(saved, { pid: 4242, at: t0, reason: 'update' })

      const fresh = readUpdateHandoffMarker(dir, { now: () => t0 + 5_000, currentPid: 9999 })
      assert.deepEqual(fresh, { pid: 4242, at: t0, reason: 'update', ageMs: 5_000 })

      // Same PID must not trigger a handoff to itself.
      assert.equal(readUpdateHandoffMarker(dir, { now: () => t0 + 1_000, currentPid: 4242 }), null)

      // Expired marker beyond TTL is ignored.
      assert.equal(readUpdateHandoffMarker(dir, { now: () => t0 + HANDOFF_MAX_AGE_MS + 1, currentPid: 9999 }), null)

      // Far-future timestamp is rejected.
      assert.equal(readUpdateHandoffMarker(dir, { now: () => t0 - 60_000, currentPid: 9999 }), null)

      // Clearing removes the marker cleanly.
      clearUpdateHandoffMarker(dir)
      assert.equal(readUpdateHandoffMarker(dir, { now: () => t0 + 1_000, currentPid: 9999 }), null)

      // Corrupt JSON fails closed to null.
      writeFileSync(handoffMarkerPath(dir), '{not-json')
      assert.equal(readUpdateHandoffMarker(dir, { now: () => t0 + 1_000, currentPid: 9999 }), null)
      // Atomic marker write leaves no leftover .tmp files and strips control characters from reason.
      assert.equal(writeUpdateHandoffMarker(dir, { reason: 'update\n[injected]', pid: 4242, now: () => t0 }), true)
      assert.deepEqual(readdirSync(dir), ['update-handoff.json'])
      assert.deepEqual(JSON.parse(readFileSync(handoffMarkerPath(dir), 'utf8')), { pid: 4242, at: t0, reason: 'update' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('detectUpdateHandoff prioritizes --updated, falls back to fresh marker, and returns null on normal launch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-detect-'))
    try {
      const t0 = 1_700_000_000_000
      assert.equal(detectUpdateHandoff({ argv: ['DS Bot.exe'], userData: dir, now: () => t0 }), null)

      const viaArg = detectUpdateHandoff({ argv: ['DS Bot.exe', '--updated'], userData: dir, now: () => t0 })
      assert.deepEqual(viaArg, { source: 'argv', reason: 'update' })

      writeUpdateHandoffMarker(dir, { reason: 'relaunch', pid: 1111, now: () => t0 })
      const viaMarker = detectUpdateHandoff({ argv: ['DS Bot.exe'], userData: dir, now: () => t0 + 250, currentPid: 2222 })
      assert.deepEqual(viaMarker, { source: 'marker', reason: 'relaunch', pid: 1111, ageMs: 250 })

      // Tampered on-disk marker with newlines or control characters is sanitized on read.
      writeFileSync(handoffMarkerPath(dir), JSON.stringify({ pid: 1111, at: t0, reason: 'update\n[injected]' }))
      const sanitizedOnRead = detectUpdateHandoff({ argv: ['DS Bot.exe'], userData: dir, now: () => t0 + 250, currentPid: 2222 })
      assert.deepEqual(sanitizedOnRead, { source: 'marker', reason: 'update', pid: 1111, ageMs: 250 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('acquireSingleInstanceLock', () => {
  test('normal non-handoff launch returns false immediately with zero sleep when lock is held', async () => {
    const sleeps = []
    const attempts = []
    const result = await acquireSingleInstanceLock({
      requestLock: (attempt) => {
        attempts.push(attempt)
        return false
      },
      retry: false,
      sleep: async (ms) => { sleeps.push(ms) },
      now: () => 1_000,
    })
    assert.deepEqual(result, { acquired: false, aborted: false, attempts: 1, elapsedMs: 0 })
    assert.deepEqual(attempts, [1])
    assert.deepEqual(sleeps, [])
  })

  test('update handoff retries until the exiting instance releases the lock', async () => {
    let clock = 5_000
    const sleeps = []
    const attempts = []
    const result = await acquireSingleInstanceLock({
      requestLock: (attempt) => {
        attempts.push(attempt)
        return attempt >= 4
      },
      retry: true,
      maxWaitMs: 2_000,
      retryIntervalMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
      now: () => clock,
    })
    assert.deepEqual(result, { acquired: true, aborted: false, attempts: 4, elapsedMs: 300 })
    assert.deepEqual(attempts, [1, 2, 3, 4])
    assert.deepEqual(sleeps, [100, 100, 100])
  })

  test('update handoff stops at maxWaitMs without overshooting when lock never releases', async () => {
    let clock = 10_000
    const sleeps = []
    const result = await acquireSingleInstanceLock({
      requestLock: () => false,
      retry: true,
      maxWaitMs: 250,
      retryIntervalMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
      now: () => clock,
    })
    assert.deepEqual(result, { acquired: false, aborted: false, attempts: 4, elapsedMs: 250 })
    assert.deepEqual(sleeps, [100, 100, 50])
  })

  test('abort signal stops pending retry sleep immediately and skips probe when already aborted', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    let preCalls = 0
    const preResult = await acquireSingleInstanceLock({
      requestLock: () => { preCalls += 1; return true },
      retry: true,
      signal: preAborted.signal,
    })
    assert.deepEqual(preResult, { acquired: false, aborted: true, attempts: 0, elapsedMs: 0 })
    assert.equal(preCalls, 0)

    const controller = new AbortController()
    let calls = 0
    const result = await acquireSingleInstanceLock({
      requestLock: () => {
        calls += 1
        if (calls === 2) controller.abort()
        return false
      },
      retry: true,
      maxWaitMs: 10_000,
      retryIntervalMs: 50,
      signal: controller.signal,
    })
    assert.equal(result.acquired, false)
    assert.equal(result.aborted, true)
    assert.equal(calls, 2)
  })

  test('frozen clock cannot infinite-loop past the attempt bound', async () => {
    let sleeps = 0
    const result = await acquireSingleInstanceLock({
      requestLock: () => false,
      retry: true,
      maxWaitMs: 200,
      retryIntervalMs: 100,
      sleep: async () => { sleeps += 1 },
      now: () => 42,
    })
    assert.equal(result.acquired, false)
    assert.ok(result.attempts <= 5, `expected bounded attempts, got ${String(result.attempts)}`)
    assert.ok(sleeps <= 4)
  })

  test('backoff mode bounds probe count over the 10s wait window while staying responsive early', async () => {
    let clock = 0
    const sleeps = []
    const result = await acquireSingleInstanceLock({
      requestLock: () => false,
      retry: true,
      backoff: true,
      maxWaitMs: 10_000,
      retryIntervalMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
      now: () => clock,
    })
    assert.equal(result.acquired, false)
    assert.equal(result.elapsedMs, 10_000)
    assert.deepEqual(sleeps, [100, 200, 400, 800, 1600, 1600, 1600, 1600, 1600, 500])
    assert.equal(result.attempts, 11, 'backoff should reduce 10s probes from ~101 down to ~11')
  })

  test('resolveLockTiming parses optional overrides and falls back to defaults', () => {
    assert.deepEqual(resolveLockTiming({}), { maxWaitMs: DEFAULT_LOCK_WAIT_MS, retryIntervalMs: DEFAULT_LOCK_RETRY_MS })
    assert.deepEqual(resolveLockTiming({ DS_BOT_LOCK_WAIT_MS: '500', DS_BOT_LOCK_RETRY_MS: '25' }), { maxWaitMs: 500, retryIntervalMs: 25 })
    assert.deepEqual(resolveLockTiming({ DS_BOT_LOCK_WAIT_MS: '-1', DS_BOT_LOCK_RETRY_MS: '0' }), { maxWaitMs: DEFAULT_LOCK_WAIT_MS, retryIntervalMs: DEFAULT_LOCK_RETRY_MS })
  })

  test('diagnostic formatters include attempts, elapsed time, and handoff metadata', () => {
    const failMsg = formatLockFailureDiagnostic({
      version: '0.4.12',
      platform: 'win32',
      arch: 'x64',
      attempts: 12,
      elapsedMs: 10_000,
      handoff: { source: 'argv', reason: 'update' },
    })
    assert.match(failMsg, /0\.4\.12/)
    assert.match(failMsg, /12 attempts/)
    assert.match(failMsg, /10000 ms/)
    assert.match(failMsg, /argv:update/)

    const okMsg = formatLockRecoveryLog({
      attempts: 4,
      elapsedMs: 320,
      handoff: { source: 'marker', reason: 'update' },
    })
    assert.match(okMsg, /4 attempts/)
    assert.match(okMsg, /320 ms/)
    assert.match(okMsg, /marker:update/)
  })
})
