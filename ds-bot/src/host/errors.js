// Shared error classification for host channel endpoints and session-follow streams.

export const SESSION_OBSERVATION_ABORT_MESSAGE = 'Reading session history timed out. Try again.'

export function isSessionObservationAbort(error) {
  let current = error
  for (let depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    if (current.code === 'SESSION_QUERY_ABORTED') return true
    if (typeof current.message === 'string' && /^session observation was aborted$/i.test(current.message.trim())) return true
    current = current.cause
  }
  return false
}

// Programming and file system errors are DS Bot's own faults, logged with their stack;
// any other error is a refusal whose message is meant for the user.
export function isInternalError(error) {
  return error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
    || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))
}

export function errorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  if (isSessionObservationAbort(error)) return 'bot/unavailable'
  return isInternalError(error) ? 'bot/internal' : 'bot/refused'
}

export const WRITE_LEASE_LOSS_CODES = new Set([
  'ELOCKLOST',
  'bot/read-only',
  'coordination/readonly',
  'coordination/closed',
  'plugin/disposed',
])

export function isWriteLeaseLossError(error) {
  return WRITE_LEASE_LOSS_CODES.has(error?.code)
}

// Primary SQLite result codes 5 (SQLITE_BUSY, incl. BUSY_RECOVERY / BUSY_SNAPSHOT /
// BUSY_TIMEOUT) and 6 (SQLITE_LOCKED, incl. LOCKED_SHAREDCACHE) represent transient lock
// contention. Never classify disk-full, I/O, corrupt, constraint, or lease-loss errors as busy.
const SQLITE_BUSY_PRIMARY_CODES = new Set([5, 6])
const SQLITE_BUSY_MESSAGE_RE = /\b(?:SQLITE_BUSY|SQLITE_LOCKED)\b|database (?:is|table is) locked/i

export function isSqliteBusyError(error) {
  let current = error
  for (let depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    if (isWriteLeaseLossError(current)) return false
    if (current.code === 'SQLITE_BUSY' || current.code === 'SQLITE_LOCKED') return true
    if (current.code === 'ERR_SQLITE_ERROR') {
      if (typeof current.errcode === 'number' && Number.isFinite(current.errcode)) {
        return SQLITE_BUSY_PRIMARY_CODES.has(current.errcode & 0xff)
      }
      return SQLITE_BUSY_MESSAGE_RE.test(String(current.errstr ?? current.message ?? ''))
    }
    current = current.cause ?? (current.code === 'coordination/open_failed' ? current.details?.cause : undefined)
  }
  return false
}

export function warnPersistenceError(rt, operation, error, { disposed = false } = {}) {
  if (disposed || isWriteLeaseLossError(error)) return false
  rt?.warn?.('ds-bot: %s failed: %s', operation, error?.message ?? error)
  return true
}
