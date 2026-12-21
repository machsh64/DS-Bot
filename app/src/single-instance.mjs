// Single-instance lock coordination across in-app updates and self-relaunches.
// Normal second-instance launches probe the lock once and exit immediately so the
// running window comes to the front with zero delay. Update and relaunch handoffs
// retry within a bounded window while the exiting predecessor finishes shutting down.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const UPDATED_ARG = '--updated'
export const UPDATE_HANDOFF_FILE = 'update-handoff.json'
// Covers slow disk / antivirus overhead between quitAndInstall and NSIS relaunch.
export const HANDOFF_MAX_AGE_MS = 180_000
const HANDOFF_CLOCK_SKEW_MS = 5_000
export const DEFAULT_LOCK_WAIT_MS = 10_000
export const DEFAULT_LOCK_RETRY_MS = 100
export const MAX_LOCK_BACKOFF_MS = 1_600

const defaultNow = () => performance.now()

const sanitizeReason = (raw) => {
  if (typeof raw !== 'string') return 'update'
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f\x7f]/gu, '').trim().slice(0, 32)
  return /^[A-Za-z0-9._-]+$/u.test(cleaned) ? cleaned : 'update'
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener?.('abort', done, { once: true })
  })
}

/** True when `argv` carries the updater's `--updated` flag before any `--` sentinel. */
export function hasUpdatedArg(argv = process.argv) {
  if (!Array.isArray(argv)) return false
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') return false
    if (arg === UPDATED_ARG) return true
  }
  return false
}

export const handoffMarkerPath = userData => join(userData, UPDATE_HANDOFF_FILE)

/** Best-effort atomic marker recording that this process is handing off to a replacement launch. */
export function writeUpdateHandoffMarker(userData, {
  reason = 'update',
  pid = process.pid,
  now = Date.now,
  mkdir = mkdirSync,
  writeFile = writeFileSync,
  rename = renameSync,
  rm = rmSync,
} = {}) {
  if (typeof userData !== 'string' || userData === '') return false
  const target = handoffMarkerPath(userData)
  const tmpPath = `${target}.${String(pid)}.${String(now())}.tmp`
  try {
    mkdir(userData, { recursive: true })
    const payload = `${JSON.stringify({ pid, at: now(), reason: sanitizeReason(reason) })}\n`
    writeFile(tmpPath, payload)
    rename(tmpPath, target)
    return true
  } catch {
    try { rm(tmpPath, { force: true }) } catch { /* ignore cleanup errors */ }
    return false
  }
}

export function clearUpdateHandoffMarker(userData, { rm = rmSync } = {}) {
  if (typeof userData !== 'string' || userData === '') return
  try {
    rm(handoffMarkerPath(userData), { force: true })
  } catch {
    // Best-effort cleanup only.
  }
}

/** Reads a fresh, valid handoff marker written by another PID; returns null otherwise. */
export function readUpdateHandoffMarker(userData, {
  now = Date.now,
  currentPid = process.pid,
  maxAgeMs = HANDOFF_MAX_AGE_MS,
  readFile = readFileSync,
} = {}) {
  if (typeof userData !== 'string' || userData === '') return null
  try {
    const parsed = JSON.parse(readFile(handoffMarkerPath(userData), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    const { pid, at, reason } = parsed
    if (typeof at !== 'number' || !Number.isFinite(at)) return null
    if (typeof reason !== 'string' || reason.trim() === '') return null
    if (Number.isInteger(pid) && pid > 0 && pid === currentPid) return null
    const ageMs = now() - at
    if (ageMs < -HANDOFF_CLOCK_SKEW_MS || ageMs > maxAgeMs) return null
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
      at,
      reason: sanitizeReason(reason),
      ageMs: Math.max(0, Math.round(ageMs)),
    }
  } catch {
    return null
  }
}

/** Detects whether this startup is an update or self-relaunch handoff eligible for lock retry. */
export function detectUpdateHandoff({
  argv = process.argv,
  userData,
  now = Date.now,
  currentPid = process.pid,
  maxAgeMs = HANDOFF_MAX_AGE_MS,
  readFile = readFileSync,
} = {}) {
  if (hasUpdatedArg(argv)) return { source: 'argv', reason: 'update' }
  const marker = readUpdateHandoffMarker(userData, { now, currentPid, maxAgeMs, readFile })
  if (marker === null) return null
  return { source: 'marker', reason: marker.reason, pid: marker.pid, ageMs: marker.ageMs }
}

const parsePositiveMs = (raw, fallback, { allowZero = false } = {}) => {
  if (raw === undefined || raw === null) return fallback
  const text = String(raw).trim()
  if (text === '') return fallback
  const value = Number(text)
  if (!Number.isFinite(value)) return fallback
  if (allowZero ? value < 0 : value <= 0) return fallback
  return value
}

export function resolveLockTiming(env = process.env) {
  return {
    maxWaitMs: parsePositiveMs(env?.DS_BOT_LOCK_WAIT_MS, DEFAULT_LOCK_WAIT_MS, { allowZero: true }),
    retryIntervalMs: parsePositiveMs(env?.DS_BOT_LOCK_RETRY_MS, DEFAULT_LOCK_RETRY_MS),
  }
}

/**
 * Acquires the single-instance lock once for normal launches, or retries within `maxWaitMs`
 * for update/relaunch handoffs while the previous process finishes releasing its lock.
 */
export async function acquireSingleInstanceLock({
  requestLock,
  retry = false,
  backoff = false,
  maxWaitMs = DEFAULT_LOCK_WAIT_MS,
  retryIntervalMs = DEFAULT_LOCK_RETRY_MS,
  maxRetryIntervalMs = MAX_LOCK_BACKOFF_MS,
  sleep = defaultSleep,
  now = defaultNow,
  signal,
}) {
  const startedAt = now()
  const boundedWaitMs = Math.max(0, Number.isFinite(maxWaitMs) ? maxWaitMs : DEFAULT_LOCK_WAIT_MS)
  const intervalMs = Math.max(1, Number.isFinite(retryIntervalMs) ? retryIntervalMs : DEFAULT_LOCK_RETRY_MS)
  const maxIntervalMs = Math.max(intervalMs, Number.isFinite(maxRetryIntervalMs) ? maxRetryIntervalMs : MAX_LOCK_BACKOFF_MS)
  const maxAttempts = retry ? Math.ceil(boundedWaitMs / intervalMs) + 2 : 1
  let attempts = 0
  let nextDelayMs = intervalMs

  for (;;) {
    if (signal?.aborted) {
      return { acquired: false, aborted: true, attempts, elapsedMs: Math.round(Math.max(0, now() - startedAt)) }
    }
    attempts += 1
    if (requestLock(attempts)) {
      return { acquired: true, aborted: false, attempts, elapsedMs: Math.round(Math.max(0, now() - startedAt)) }
    }
    const elapsedMs = Math.round(Math.max(0, now() - startedAt))
    if (!retry) {
      return { acquired: false, aborted: false, attempts, elapsedMs }
    }
    if (signal?.aborted) {
      return { acquired: false, aborted: true, attempts, elapsedMs }
    }
    const remainingMs = boundedWaitMs - elapsedMs
    if (remainingMs <= 0 || attempts >= maxAttempts) {
      return { acquired: false, aborted: false, attempts, elapsedMs }
    }
    await sleep(Math.min(nextDelayMs, remainingMs), signal)
    if (backoff) {
      nextDelayMs = Math.min(maxIntervalMs, nextDelayMs * 2)
    }
    if (signal?.aborted) {
      return { acquired: false, aborted: true, attempts, elapsedMs: Math.round(Math.max(0, now() - startedAt)) }
    }
  }
}

const handoffTag = handoff => `${handoff?.source ?? 'unknown'}:${handoff?.reason ?? 'update'}`

export function formatLockRecoveryLog({ attempts, elapsedMs, handoff }) {
  return `DS Bot: acquired single-instance lock after ${String(attempts)} attempts (${String(elapsedMs)} ms, handoff=${handoffTag(handoff)})`
}

export function formatLockFailureDiagnostic({
  version,
  platform = process.platform,
  arch = process.arch,
  attempts,
  elapsedMs,
  handoff,
}) {
  return `DS Bot ${String(version)} (${platform} ${arch}): single-instance lock remained busy after ${String(attempts)} attempts (${String(elapsedMs)} ms, handoff=${handoffTag(handoff)}); exiting`
}
