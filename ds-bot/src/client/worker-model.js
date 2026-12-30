// What a Worker Session is at, for every surface that shows one: the island pod, the
// panel list, its own view and the cards in the chat.
import { FAILURE_SHORT_LABELS } from '../shared/failure-reason.js'
import { hostText, t } from './i18n.js'
import { isWorkerPending, isWorkerWaiting } from './transcript-compaction.js'

const STATES = {
  queued: ['Queued', 'idle'], starting: ['Working', 'live'], running: ['Working', 'live'], stopping: ['Stopping...', 'idle'],
  needs_input: ['Waiting for your answer', 'ask'], blocked: ['Blocked', 'idle'],
  completed: ['Completed', 'done'], reported: ['Completed', 'done'], partial: ['Partial result', 'warn'],
  needs_verification: ['Check required', 'warn'], failed: ['Failed', 'fail'], stopped: ['Stopped', 'idle'],
}

/** `approval` is the tool approval this run waits on, if any. */
export function workerState(worker, approval) {
  if (approval) return { label: 'Waiting for your approval', tone: 'ask' }
  // A question its own Bot answers asks nothing of the user.
  if (worker.status === 'blocked' && worker.report?.askRouter !== true) return { label: 'Waiting for your answer', tone: 'ask' }
  const [label, tone] = STATES[worker.status] ?? ['Worker', 'idle']
  return { label, tone }
}

/** What the run returned. A run that broke off carries a failure code instead. */
export function workerSummary({ status, report }) {
  const label = status === 'failed' && Object.hasOwn(FAILURE_SHORT_LABELS, report?.summary) ? FAILURE_SHORT_LABELS[report.summary] : undefined
  if (label) return t(label)
  // DS Bot itself closes these two, with a fixed line.
  return report && ['stopped', 'needs_verification'].includes(status) ? hostText(report.summary) : report?.summary
}

/** Whether the user can start one themself: a group's Workers belong to its Bots. */
export const canStartWorker = (bot, roster) => bot?.workMode === 'router' && !roster.readOnly

export const asksUser = worker => isWorkerWaiting(worker) && worker.report?.askRouter !== true

export const approvalOf = (approvals, worker) => approvals?.find(entry => entry.workerId === worker.id)

const GROUPS = ['Needs you', 'In progress', 'Finished']
const groupOf = (worker, approval) => (approval || asksUser(worker) ? 0 : isWorkerPending(worker) ? 1 : 2)

/** Workers by what they need: the user first, then the work under way, then the rest, latest first. */
export function groupWorkers(workers, approvals) {
  const groups = GROUPS.map(label => ({ label, workers: [] }))
  for (const worker of workers) groups[groupOf(worker, approvalOf(approvals, worker))].workers.push(worker)
  groups[0].workers.sort((a, b) => b.updatedAt - a.updatedAt)
  groups[1].workers.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || a.updatedAt - b.updatedAt)
  groups[2].workers.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
  return groups.filter(group => group.workers.length > 0)
}

const FILE = /^(?:[A-Za-z]:)?[^\n:*?"<>|]*[^\s/\\:*?"<>|.]\.[A-Za-z0-9]{1,8}$/

/** The files a report names, or none when it names anything else: that stays text. */
export function reportFiles(artifacts) {
  const parts = String(artifacts ?? '').split(/[\n,;]+/).map(part => part.trim().replace(/^[-*]\s+/, '')).filter(Boolean)
  const files = parts.map((part) => {
    const [, quoted] = /^`(.*)`$/.exec(part) ?? []
    const path = quoted ?? part
    // Unquoted, a space before the first folder reads as a sentence: "Wrote output to dist/app.js".
    return FILE.test(path) && !/^\w+:\/\//.test(path) && (quoted !== undefined || !/^[^/\\]*\s/.test(path)) ? path : undefined
  })
  return files.includes(undefined) ? [] : [...new Set(files)]
}

/** The steps of a live run that ended. Those under way are its live line, several at once included. */
export function endedSteps(lines) {
  const run = lines.findLastIndex(line => line.role === 'request')
  return lines.filter((line, index) => index < run || line.role !== 'tool' || line.ok !== undefined)
}

/** Consecutive tool steps read as one stretch of work between two messages. */
export function groupSteps(lines) {
  const out = []
  for (const line of lines) {
    if (line.role !== 'tool') out.push(line)
    else if (out.at(-1)?.role === 'tools') out.at(-1).steps.push(line)
    else out.push({ role: 'tools', steps: [line] })
  }
  return out
}
