import { stripReasoning, textOf } from './text.js'

const replaced = event => event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace'

// Whether a tool result reports success, for the receipt and the history alike.
const succeeded = ({ data }) => {
  const msg = data?.message
  const exit = msg?.details?.exitCode ?? data?.exitCode
  return !(data?.error || msg?.isError || data?.isError || msg?.ok === false || data?.ok === false || (Number.isInteger(exit) && exit !== 0))
}
const callIdOf = ({ data }) => data?.subCallId ?? data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.callId

// A script's nested call carries its arguments as an object, a model's own call as JSON.
export const argsText = args => (typeof args === 'string' ? args : JSON.stringify(args ?? {}))

// A local agent CLI runs its tools inside one model call. Its steps are lines of
// the reasoning, and a step that fails is named again.
const CLI_STEP = '▸ '
const CLI_FAILED = ' — failed'
export function addCliStep(steps, raw, redact = value => value) {
  // Hide secrets first: tidying the line could change one past recognition.
  const line = redact(String(raw ?? '').replace(/^\s*▸\s*/, '')).replaceAll('`', '').replace(/\s+/g, ' ').trim()
  const ok = !line.endsWith(CLI_FAILED)
  const note = (ok ? line : line.slice(0, -CLI_FAILED.length)).slice(0, 120)
  if (!note) return
  const started = ok ? undefined : steps.findLast(step => step.note === note && step.ok)
  if (started) started.ok = false
  else steps.push({ role: 'tool', text: note, note, ok })
}

// Keep the large transcript in DSH. Only an explicit inspection by the user reads it.
// A step names what it did (`describe`), never its raw arguments, output or reasoning.
export function workerHistory(events, redact, describe = () => ({})) {
  const lines = []
  const calls = new Map()
  // A script's nested calls stand for it, unless the script itself failed.
  const wrappers = new Set()
  for (const e of events) {
    if (replaced(e)) continue
    const at = Number.isFinite(e.time) ? { at: e.time } : {}
    if (e.type === 'user/message' && e.data?.source?.role === 'worker') {
      lines.push({ role: 'request', text: redact(textOf(e.data.content)), ...at })
    } else if (['tool/call', 'tool/ptc-dispatch-start'].includes(e.type) && !['worker_report', 'worker_ask_router'].includes(e.data?.name)) {
      const name = String(e.data?.name ?? '')
      const line = { role: 'tool', text: redact(name), ...at, ...describe({ name, args: argsText(e.data?.arguments) }) }
      calls.set(callIdOf(e), line)
      if (e.data?.rootCallId) wrappers.add(calls.get(e.data.rootCallId))
      lines.push(line)
    } else if (['tool/result', 'tool/ptc-dispatch'].includes(e.type)) {
      const line = calls.get(callIdOf(e))
      if (line) line.ok = succeeded(e)
    } else if (e.type === 'assistant/message') {
      let said = []
      const say = () => {
        const text = stripReasoning(textOf(said)).trim()
        said = []
        if (text) lines.push({ role: 'answer', text: redact(text), ...at })
      }
      for (const block of e.data?.message?.content ?? []) {
        if (block?.type !== 'reasoning') { said.push(block); continue }
        const steps = []
        for (const line of String(block.text ?? '').split('\n')) if (line.startsWith(CLI_STEP)) addCliStep(steps, line, redact)
        if (!steps.length) continue
        say()
        lines.push(...steps.map(step => ({ ...step, ...at })))
      }
      say()
    }
  }
  return lines.filter(line => !wrappers.has(line) || line.ok === false)
}

// Only read the turn that consumed this delivery. A CLI can replay older turns on
// resume, and a late turn/end from before a revision must not close the new one.
export function workerTurn(events, runId) {
  const at = events.findLastIndex(e => e.type === 'user/message' && !replaced(e) && e.data?.source?.idempotencyKey === runId)
  if (at < 0) return undefined
  const end = events.findIndex((e, i) => i > at && (e.type === 'turn/end' || e.type === 'turn/start'))
  if (end < 0 || events[end].type !== 'turn/end') return undefined
  return events.slice(at, end + 1)
}

// A successful shell tool result can be just a job handle. Its terminal
// event may arrive after turn/end, or be absent after a crash.
export function workerJobOutcome(turn, events) {
  const pending = new Set()
  for (const event of turn) {
    if (event.type === 'job/registered' && event.data?.jobId) pending.add(event.data.jobId)
  }
  if (!pending.size) return
  let failed = 0
  let uncertain = false
  // The launch result only proves acceptance. A job can finish while the
  // model is still composing its answer, as well as after turn/end.
  for (let i = events.lastIndexOf(turn[0]) + 1; i < events.length && pending.size; i++) {
    const { type, data } = events[i]
    if (type !== 'job/settled' || !pending.delete(data?.jobId)) continue
    if (data.producerReported === false || data.cause === 'teardown') uncertain = true
    else if (data.status !== 'completed' || (Number.isInteger(data.exitCode) && data.exitCode !== 0)) failed++
  }
  if (pending.size || uncertain) return { status: 'needs_verification', summary: 'Background command outcome unavailable. Check existing effects before continuing.' }
  if (failed) return { status: 'failed', errors: failed, summary: 'A background command failed or was interrupted.' }
}

// A CLI says what it is about to do in the same message as its conclusion, which follows its last step.
const closingText = (content) => {
  const blocks = Array.isArray(content) ? content : []
  const last = blocks.findLastIndex(block => block?.type === 'reasoning' && String(block.text ?? '').split('\n').some(line => line.startsWith(CLI_STEP)))
  return textOf(blocks.slice(last + 1)) || textOf(blocks)
}

// The host observes execution. Conclusions, checks and artifact references
// belong to the Worker, not to an interpretation of its tool arguments.
export function workerReceipt(turn, candidate, redact, { answerOnly, job } = {}) {
  const end = turn.at(-1)?.data?.reason
  const clean = value => typeof value === 'string' ? redact(stripReasoning(value)).trim().slice(0, 1200) : ''
  // A failed command can be exactly why the Worker needs a decision. It
  // contradicts a success claim, not a question from a completed model turn.
  const waiting = job?.status === 'failed' && end?.kind === 'completed'
    && ['blocked', 'needs_input'].includes(candidate?.status) && clean(candidate.summary)
  if (end?.kind !== 'completed') {
    if (job) return job
    if (end?.kind === 'error') return { status: 'failed', summary: clean(end.error?.code) || 'Worker failed' }
    return { status: 'needs_verification', summary: 'Execution interrupted. Check for partial changes before continuing.' }
  }
  const final = clean(closingText(turn.findLast(e => e.type === 'assistant/message' && !replaced(e))?.data?.message?.content))
  const summary = clean(candidate?.summary) || final
  const calls = new Map()
  const results = []
  const dispatchRoots = new Set()
  for (const e of turn) {
    if (replaced(e)) continue
    if (e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start') {
      const id = e.data?.subCallId ?? e.data?.callId
      if (id) calls.set(id, e.data.name)
      continue
    }
    if (!['tool/result', 'tool/ptc-dispatch'].includes(e.type)) continue
    const msg = e.data?.message
    const callId = callIdOf(e)
    const name = calls.get(callId) ?? msg?.toolName ?? e.data?.name ?? e.data?.toolName
    const exit = msg?.details?.exitCode ?? e.data?.exitCode
    const ok = succeeded(e)
    // Count nested operations once, but never drop a failing script wrapper.
    if (e.type === 'tool/ptc-dispatch' && e.data?.rootCallId) dispatchRoots.add(e.data.rootCallId)
    if (ok && e.type === 'tool/result' && name === 'run_code' && dispatchRoots.has(callId)) continue
    if (ok && (name === 'worker_report' || name === 'worker_ask_router')) continue
    results.push({ seq: e.seq, name, ok, ...(Number.isInteger(exit) ? { exit } : {}) })
  }
  const failures = results.filter(r => !r.ok)
  let gap = [waiting && job.summary, clean(candidate?.gap)].filter(Boolean).join(' ')
  const artifacts = clean(candidate?.artifacts)
  const verification = clean(candidate?.verification)
  const status = job && !waiting ? job.status
    : !summary ? 'needs_verification'
    : candidate?.status === 'needs_input' ? 'needs_input'
    : candidate?.status === 'blocked' ? 'blocked'
    : candidate?.status === 'failed' ? 'failed'
    : candidate?.status === 'partial' || failures.length || gap ? 'partial'
    : answerOnly ? 'completed' : 'reported'
  if (failures.length && !gap) {
    const failedNames = [...new Set(failures.map(r => clean(r.name)).filter(Boolean))].join(', ')
    gap = `Not confirmed: ${failedNames || 'a tool'} failed or was denied.`
  }
  return {
    status, tools: results.length, errors: failures.length + (job?.errors ?? 0), evidence: results,
    ...(job?.status === 'failed' ? { failedJobs: job.errors } : {}),
    summary: job && !waiting ? job.summary : summary || 'No result was returned. Check the execution before continuing.',
    ...(gap ? { gap } : {}),
    ...(candidate?.askRouter && status === 'blocked' ? { askRouter: true } : {}),
    ...(verification ? { verification } : {}),
    ...(artifacts ? { artifacts } : {}),
    reported: !!summary && (!job || !!waiting),
  }
}

export function compactResult(w) {
  const { summary, gap, verification, artifacts, tools, errors, reported } = w.report
  // The full receipt stays accessible through worker_inspect. Keep each field
  // independently so a long summary cannot crowd out a failure or an open issue.
  const short = (text, budget = 150) => {
    if (!text) return undefined
    if (Buffer.byteLength(JSON.stringify(text)) <= budget) return text
    let value = ''
    let remaining = budget - 5
    for (const ch of text) {
      remaining -= Buffer.byteLength(JSON.stringify(ch)) - 2
      if (remaining < 0) break
      value += ch
    }
    return `${value}...`
  }
  return {
    worker_id: w.id, title: short(w.title, 90), revision: w.revision, status: w.status,
    ...(w.edits?.length ? { queued_edits: w.edits.length } : {}),
    summary: short(summary, 420), gap: short(gap, 180), artifacts: short(artifacts, 120),
    worker_check: short(verification, 120),
    // Older SQLite receipts may still include an independently measured artifact.
    measured: w.report.measured && { ...w.report.measured, file: short(w.report.measured.file, 90) },
    confidence: w.report.confidence, reported, tool_results: tools, tool_errors: errors,
  }
}

export const workerEnvelope = w => JSON.stringify(compactResult(w))
