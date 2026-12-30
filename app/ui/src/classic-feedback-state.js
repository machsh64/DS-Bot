// State hook and error formatting for Classic Agent reply feedback.
// Kept separate from the modal/action components so Bot-mode cold start never
// downloads or parses Classic feedback dialogs.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'

export const FEEDBACK_CATEGORIES = [
  { id: 'task-result', labelKey: 'Task result' },
  { id: 'instruction-following', labelKey: 'Instruction following' },
  { id: 'product-interaction', labelKey: 'Interaction' },
  { id: 'service-stability', labelKey: 'Stability' },
  { id: 'resource-cost', labelKey: 'Cost & speed' },
  { id: 'security-privacy-permission', labelKey: 'Safety & permissions' },
  { id: 'other', labelKey: 'Other' },
]

export function feedbackErrorMessage(error, fallback) {
  switch (error?.code) {
    case 'version-conflict':
      return t('Feedback changed elsewhere. Try again.')
    case 'note-too-large':
      return Number.isFinite(error?.maxBytes)
        ? t('Note is too long (max {bytes} bytes)', { bytes: error.maxBytes })
        : t('Note is too long')
    case 'note-blank':
      return t('Feedback note cannot be blank')
    case 'target-not-found':
      return t('This message can no longer receive feedback')
    case 'session-not-found':
    case 'session/not-found':
      return t('This session is no longer available')
    case 'session/agent-busy':
      return t('Session is busy. Try again shortly.')
    case 'session/writer-held':
      return t('Session is open in another window')
    case 'gateway/internal':
      return t('Could not load session feedback')
    case 'bot/read-only':
      return t('This window is read-only')
    case 'bot/unavailable':
      return t('Message feedback is unavailable')
    default:
      return hostText(error?.message ?? fallback)
  }
}

export async function listSessionFeedbackRpc(sessionId) {
  try {
    const res = await call('engine-feedback-list', { sessionId })
    const map = new Map()
    for (const item of Array.isArray(res?.items) ? res.items : []) {
      if (typeof item?.messageId === 'string' && item.messageId !== '') {
        map.set(item.messageId, item)
      }
    }
    return { available: res?.available === true, items: map }
  } catch {
    return { available: false, items: new Map() }
  }
}

export async function submitSessionFeedbackRpc(sessionId, messageId, { rating, category, note }, current) {
  let res
  try {
    res = await call('engine-feedback-put', {
      sessionId,
      messageId,
      rating,
      ...(category ? { category } : {}),
      ...(typeof note === 'string' && note.trim() !== '' ? { note: note.trim() } : {}),
      ifVersion: current?.version ?? null,
    })
  } catch (failure) {
    return { ok: false, code: failure?.code, message: feedbackErrorMessage(failure, t('Could not submit feedback')) }
  }
  if (res?.ok && res.item) {
    return { ok: true, item: res.item }
  }
  if (res?.error?.code === 'version-conflict') {
    return {
      ok: false,
      conflict: true,
      code: 'version-conflict',
      current: res.error.current ?? null,
      message: feedbackErrorMessage(res.error, t('Could not submit feedback')),
    }
  }
  return {
    ok: false,
    code: res?.error?.code,
    message: feedbackErrorMessage(res?.error, t('Could not submit feedback')),
  }
}

export async function retractSessionFeedbackRpc(sessionId, messageId, current) {
  if (!current?.version) return { ok: true, absent: true }
  let res
  try {
    res = await call('engine-feedback-delete', {
      sessionId,
      messageId,
      ifVersion: current.version,
    })
  } catch (failure) {
    return { ok: false, code: failure?.code, message: feedbackErrorMessage(failure, t('Could not remove feedback')) }
  }
  if (res?.ok) {
    return { ok: true, absent: true }
  }
  if (res?.error?.code === 'version-conflict') {
    return {
      ok: !res.error.current,
      conflict: Boolean(res.error.current),
      code: 'version-conflict',
      current: res.error.current ?? null,
      message: feedbackErrorMessage(res.error, t('Could not remove feedback')),
    }
  }
  return {
    ok: false,
    code: res?.error?.code,
    message: feedbackErrorMessage(res?.error, t('Could not remove feedback')),
  }
}

export function createSessionFeedbackController(sessionId, onUpdate) {
  let disposed = false
  let available = false
  let items = new Map()
  let pendingIds = new Set()
  const queues = new Map()
  const emit = () => {
    if (!disposed) onUpdate({ available, items, pendingIds })
  }
  const enqueue = (messageId, fn) => {
    const prev = queues.get(messageId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(async () => {
      if (disposed) return { ok: false, stale: true }
      pendingIds = new Set(pendingIds).add(messageId)
      emit()
      try {
        return await fn()
      } finally {
        if (!disposed) {
          const next = new Set(pendingIds)
          next.delete(messageId)
          pendingIds = next
          emit()
        }
      }
    })
    queues.set(messageId, run)
    return run
  }
  const applyConflict = (current) => {
    const next = new Map(items)
    return (messageId) => {
      if (current) next.set(messageId, current)
      else next.delete(messageId)
      items = next
    }
  }
  void listSessionFeedbackRpc(sessionId).then((res) => {
    if (disposed) return
    available = res.available
    items = res.items
    emit()
  })
  return {
    submit: (messageId, payload) => enqueue(messageId, async () => {
      const outcome = await submitSessionFeedbackRpc(sessionId, messageId, payload, items.get(messageId) ?? null)
      if (disposed) return { ok: false, stale: true }
      if (outcome.ok && outcome.item) {
        const next = new Map(items)
        next.set(messageId, outcome.item)
        items = next
        emit()
      } else if (outcome.code === 'version-conflict') {
        applyConflict(outcome.current)(messageId)
        emit()
      }
      return outcome
    }),
    retract: messageId => enqueue(messageId, async () => {
      const outcome = await retractSessionFeedbackRpc(sessionId, messageId, items.get(messageId) ?? null)
      if (disposed) return { ok: false, stale: true }
      if (outcome.ok && outcome.absent) {
        const next = new Map(items)
        next.delete(messageId)
        items = next
        emit()
      } else if (outcome.code === 'version-conflict') {
        applyConflict(outcome.current)(messageId)
        emit()
      }
      return outcome
    }),
    dispose: () => {
      disposed = true
      queues.clear()
    },
  }
}

/**
 * Manages per-session classic reply feedback state, serialized CAS mutations, and
 * version-conflict reconciliation for a single Classic Agent session.
 */
export function useSessionFeedback(sessionId, enabled) {
  const [state, setState] = useState(() => ({ available: false, items: new Map(), pendingIds: new Set() }))
  const ctrlRef = useRef(null)
  useEffect(() => {
    setState({ available: false, items: new Map(), pendingIds: new Set() })
    if (!enabled || !sessionId) {
      ctrlRef.current = null
      return undefined
    }
    const ctrl = createSessionFeedbackController(sessionId, setState)
    ctrlRef.current = ctrl
    return () => {
      ctrl.dispose()
      if (ctrlRef.current === ctrl) ctrlRef.current = null
    }
  }, [sessionId, enabled])
  const submit = useCallback(
    (messageId, payload) => ctrlRef.current?.submit(messageId, payload) ?? Promise.resolve({ ok: false, stale: true }),
    [],
  )
  const retract = useCallback(
    messageId => ctrlRef.current?.retract(messageId) ?? Promise.resolve({ ok: false, stale: true }),
    [],
  )
  return useMemo(() => ({ ...state, submit, retract }), [state, submit, retract])
}
