import { stripReasoning, textOf } from './text.js'
import { addCliStep, argsText } from './worker-receipt.js'

// What each running Worker is doing right now. Process-local and rebuilt from
// events, like a Bot's own live entry, which never tracks a Worker's Session.
export function workerLive({ describe, changed }) {
  /** @type {Map<string, { runId: string, calls: Map<string, any>, step?: string, asked?: number, localDoing?: any, steps?: any[] }>} */
  const live = new Map()
  const entryOf = (w) => {
    let entry = live.get(w.id)
    if (entry?.runId !== w.runId) live.set(w.id, entry = { runId: w.runId, calls: new Map() })
    return entry
  }
  const start = (w, id, name, args, since) => {
    if (typeof id !== 'string' || name === 'worker_report' || name === 'worker_ask_router') return
    entryOf(w).calls.set(id, { name: String(name ?? ''), args: argsText(args), since })
    changed()
  }
  const end = (w, id) => {
    if (live.get(w.id)?.calls.delete(id)) changed()
  }
  return {
    event(w, { type, data, time, surfaceOp }) {
      if (surfaceOp === 'replace' || surfaceOp?.op === 'replace') return
      if (type === 'tool/call') start(w, data?.callId, data?.name, data?.arguments, time)
      else if (type === 'tool/ptc-dispatch-start') start(w, data?.subCallId, data?.name, data?.arguments, time)
      else if (type === 'tool/ptc-dispatch') end(w, data?.subCallId)
      else if (type === 'tool/result') end(w, data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.callId)
      else if (type === 'assistant/message') {
        const entry = entryOf(w)
        const step = stripReasoning(textOf(data?.message?.content)).trim() || undefined
        if (step === entry.step && !entry.steps) return
        entry.step = step
        // The record has them now.
        entry.steps = undefined
        changed()
      }
      else if (type === 'user/message') {
        // Tells an open view that its request is on record.
        entryOf(w).asked = time
        changed()
      } else if (type === 'turn/end' && live.delete(w.id)) changed()
    },
    // A CLI that thinks again is done with its last step, but still waits on a request.
    local(w, doing, keepWaiting = false, step) {
      if (step) addCliStep(entryOf(w).steps ??= [], step)
      const before = live.get(w.id)?.localDoing
      if (doing === undefined && (before === undefined || (keepWaiting && before.waiting === true))) return
      entryOf(w).localDoing = doing
      changed()
    },
    // The steps of a CLI's model call, which DSH only records once the call ends.
    steps(w) {
      const entry = live.get(w.id)
      if (entry?.runId !== w.runId) return []
      const steps = entry.steps ?? []
      return steps.map((step, index) => (index === steps.length - 1 && step.ok && step.note === entry.localDoing?.note ? { ...step, ok: undefined } : step))
    },
    forget(w) {
      if (live.delete(w.id)) changed()
    },
    clear: () => live.clear(),
    of(w) {
      const entry = live.get(w.id)
      return entry?.runId === w.runId ? { ...(entry.asked ? { asked: entry.asked } : {}), ...describe(w, entry) } : {}
    },
  }
}
