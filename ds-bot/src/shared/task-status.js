// Shared Bot background/scheduled task status constants and archived task session
// helpers used by host retirement/recovery, client session tracking, and tray status.

export const TERMINAL_TASK_STATUSES = new Set([
  'done',
  'completed',
  'cancelled',
  'failed',
  'interrupted',
  'stopped',
])

export const isTerminalTaskStatus = status => TERMINAL_TASK_STATUSES.has(status)

/**
 * Collect historical task part/segment session ids (`task.parts` and `task.segments`),
 * excluding the task's current leaf `task.sessionId`.
 */
export function collectArchivedTaskSessionIds(task, out = null) {
  if (!task || typeof task !== 'object') return out
  let target = out
  const add = (sid) => {
    if (typeof sid !== 'string' || sid === '') return
    if (target === null) target = new Set()
    target.add(sid)
  }
  if (Array.isArray(task.parts)) {
    for (const part of task.parts) add(part)
  }
  if (Array.isArray(task.segments)) {
    for (const seg of task.segments) add(typeof seg === 'string' ? seg : seg?.sessionId)
  }
  return target
}
