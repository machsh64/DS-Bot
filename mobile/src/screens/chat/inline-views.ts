import type { ShownView } from '../../connection.ts'

// Controls that give a view card a frame in the chat transcript (docs/plans/2026-10-20-widget-views.md):
// display-only views sit frameless in the conversation flow; views with local inputs or
// reply actions carry a light card frame.
const CONTROL_TYPES = new Set(['slider', 'number', 'choice', 'toggle', 'input', 'options', 'confirm', 'form', 'submit'])

export interface ViewLikeItem {
  kind: string
  id?: string
  callId?: string
  pending?: boolean
  sessionId?: string
  views?: { id: string }[]
}

export interface ChatViewEntry {
  sessionId: string
  view: ShownView
}

export interface InlineViewMatch {
  sessionId: string
  view: ShownView
  rowIndex: number
  rowKey: string
}

export function viewHasControls(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(viewHasControls)
  const rec = node as Record<string, unknown>
  if (typeof rec.type === 'string' && CONTROL_TYPES.has(rec.type)) return true
  if (rec.type === 'chart' && rec.kind === 'scatter' && typeof rec.id === 'string' && rec.id !== '') return true
  if (Array.isArray(rec.children) && rec.children.some(viewHasControls)) return true
  return false
}

// A pending transcript row matches its view card by id, or by callId only when one
// side has no id. Ids that both exist and disagree never fall back to the callId.
export function matchesPendingView(item: ViewLikeItem, pending: ShownView): boolean {
  if (item.kind !== 'view' || item.pending !== true) return false
  if (pending.id !== undefined && item.id !== undefined) return item.id === pending.id
  if (pending.callId !== undefined && item.callId !== undefined) return item.callId === pending.callId
  return false
}

// The same identity, whatever the row's pending flag: the overlap check that keeps a
// view already saved into the transcript from reappearing as a tail ghost.
function sameViewIdentity(item: ViewLikeItem, view: ShownView): boolean {
  if (item.kind !== 'view') return false
  if (view.id !== undefined && item.id !== undefined) return item.id === view.id
  if (view.callId !== undefined && item.callId !== undefined) return item.callId === view.callId
  return false
}

// Split a chat's pending show_view cards into three groups, matching the desktop's
// WidgetCell + WidgetDock and closing the overlap window between team state and the
// transcript:
// - `inline`: the transcript holds the view's tool call still pending — the card
//   renders at its call site inside the transcript.
// - `suppressed`: the transcript already shows the same view settled (or an answer
//   that carries it), so the team-state copy is a stale ghost: no tail card, no
//   duplicate key, no double render.
// - `tail`: missing from the loaded transcript (hidden turn, rolled-over part,
//   unloaded history, or older host) — a full card at the tail as the fallback.
export function splitChatViews<R extends { item: ViewLikeItem; key: string }>(
  rows: readonly R[],
  shownViews: readonly ChatViewEntry[],
): {
  inline: InlineViewMatch[]
  tail: ChatViewEntry[]
  suppressed: ChatViewEntry[]
  inlineByKey: Map<string, ChatViewEntry>
} {
  const inline: InlineViewMatch[] = []
  const tail: ChatViewEntry[] = []
  const suppressed: ChatViewEntry[] = []
  const inlineByKey = new Map<string, ChatViewEntry>()
  const seenTail = new Set<string>()
  for (const entry of shownViews) {
    const rowIndex = rows.findIndex(row => matchesPendingView(row.item, entry.view))
    if (rowIndex >= 0) {
      const rowKey = rows[rowIndex].key
      inline.push({ sessionId: entry.sessionId, view: entry.view, rowIndex, rowKey })
      inlineByKey.set(rowKey, entry)
      continue
    }
    const settled = rows.some(row =>
      sameViewIdentity(row.item, entry.view)
      || (row.item.kind === 'answer' && entry.view.id !== undefined
        && (row.item.views ?? []).some(reply => reply.id === entry.view.id)))
    if (settled) {
      suppressed.push(entry)
      continue
    }
    const dedupe = `${entry.sessionId}:${entry.view.id ?? entry.view.callId ?? ''}`
    if (seenTail.has(dedupe)) continue
    seenTail.add(dedupe)
    tail.push(entry)
  }
  return { inline, tail, suppressed, inlineByKey }
}

export function viewReminderLabel(
  botName: string | undefined,
  title: string | undefined,
  translate: (key: string, params?: Record<string, string | number>) => string,
): string {
  const bot = botName?.trim() || translate('the Bot')
  const cleanTitle = title?.trim() ?? ''
  return cleanTitle !== ''
    ? translate('{bot} is waiting for your reply: {title}', { bot, title: cleanTitle })
    : translate('{bot} is waiting for your reply', { bot })
}

// The focus key a pending view answers to, namespaced by its session so two group
// members' cards never collide. Matches the tail card id in tail-model.ts.
export function viewFocusKey(entry: ChatViewEntry): string {
  return `view:${entry.sessionId}:${entry.view.id ?? entry.view.callId ?? ''}`
}

export function toggleOptionSelection(
  picked: ReadonlySet<string>,
  customText: string,
  value: string,
  opts: { multi: boolean; allowCustom: boolean },
): { picked: Set<string>; customText: string } {
  const nextPicked = new Set(picked)
  if (nextPicked.has(value)) nextPicked.delete(value)
  else if (opts.multi) nextPicked.add(value)
  else {
    nextPicked.clear()
    nextPicked.add(value)
  }
  const nextCustom = (!opts.multi && opts.allowCustom && customText !== '') ? '' : customText
  return { picked: nextPicked, customText: nextCustom }
}

export function applyCustomOptionText(
  picked: ReadonlySet<string>,
  text: string,
  opts: { multi: boolean },
): { picked: Set<string>; customText: string } {
  const nextPicked = (!opts.multi && text.trim() !== '' && picked.size > 0) ? new Set<string>() : new Set(picked)
  return { picked: nextPicked, customText: text }
}

export function effectiveOptionSelection(
  picked: ReadonlySet<string>,
  customText: string,
  opts: { multi: boolean; allowCustom: boolean },
): string[] {
  const trimmed = customText.trim()
  if (opts.multi) {
    return [...picked, ...(opts.allowCustom && trimmed !== '' && !picked.has(trimmed) ? [trimmed] : [])]
  }
  return opts.allowCustom && trimmed !== '' ? [trimmed] : [...picked]
}

export function applyChoiceCustomDraft(
  current: unknown,
  raw: string,
  declaredValues: ReadonlySet<unknown>,
  fallbackValue: unknown,
  multi: boolean,
): { draft: string; nextValue: unknown } {
  const trimmed = raw.trim()
  if (multi) {
    const list = Array.isArray(current) ? current : []
    const base = list.filter(item => declaredValues.has(item))
    if (trimmed === '') return { draft: raw, nextValue: base }
    if (declaredValues.has(trimmed)) {
      return { draft: raw, nextValue: base.includes(trimmed) ? base : [...base, trimmed] }
    }
    return { draft: raw, nextValue: [...base, trimmed] }
  }
  return { draft: raw, nextValue: trimmed === '' ? fallbackValue : trimmed }
}

export function initialChoiceCustomDraft(
  current: unknown,
  declaredValues: ReadonlySet<unknown>,
  multi: boolean,
): string {
  const found = multi
    ? (Array.isArray(current) ? current.find(item => !declaredValues.has(item)) : undefined)
    : (current !== undefined && !declaredValues.has(current) ? current : undefined)
  return typeof found === 'string' ? found : ''
}
