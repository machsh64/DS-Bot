import type { Approval, Bot, ConnectorRequest, MailRequest, Question, SecretRequest, ShownView } from '../../connection.ts'
import type { ChatItem } from './items.tsx'
import type { LearningProposal } from './learning.ts'

// The pending-tail data model, pure and testable: what cards hang under the newest
// message of a chat, in what order, under what keys, and how the inverted list's rows
// are laid out. Chat.tsx maps these specs to components; nothing here knows React.

export interface TailComputerAsk { id: string; botId: string; botName?: string; appName?: string; roomId?: string }
export interface TailComputerHold { reason?: string; note?: string }
export interface TailBrowserHandoff { callId: string; reason?: string; note?: string }
export interface TailBtwCard { id: string; partId?: string; question?: string; answer?: string; failure?: string; status?: string }

export type TailCardSpec =
  | { kind: 'blocked'; id: 'blocked'; focusKey: 'blocked'; bot: Bot; providerName?: string }
  | { kind: 'failure'; id: 'failure'; focusKey: 'failure'; failure: { code?: string; message?: string; provider?: string; status?: number }; botId: string; botName: string; sessionId: string; providerName?: string }
  | { kind: 'computer-ask'; id: string; focusKey: string; ask: TailComputerAsk }
  | { kind: 'computer-hold'; id: 'handoff:computer'; focusKey: 'handoff:computer'; hold: TailComputerHold; botId: string }
  | { kind: 'learning'; id: string; focusKey: string; proposal: LearningProposal }
  | { kind: 'approval'; id: string; focusKey: string; approval: Approval }
  | { kind: 'question'; id: string; focusKey: string; sessionId: string; question: Question; botName?: string }
  | { kind: 'secret'; id: string; focusKey: string; secret: SecretRequest; botName?: string }
  | { kind: 'connector'; id: string; focusKey: string; request: ConnectorRequest; botName?: string }
  | { kind: 'mail'; id: string; focusKey: string; request: MailRequest }
  | { kind: 'handoff'; id: 'handoff:browser'; focusKey: 'handoff:browser'; handoff: TailBrowserHandoff; botId: string }
  | { kind: 'view'; id: string; focusKey: string; sessionId: string; view: ShownView }
  | { kind: 'view-jump'; id: string; focusKey: string; rowKey: string; label: string }
  | { kind: 'btw'; id: string; focusKey: string; card: TailBtwCard; sessionId: string }

export interface TailInput {
  blocked?: { bot: Bot; providerName?: string }
  failure?: { failure: { code?: string; message?: string; provider?: string; status?: number }; botId: string; botName: string; sessionId: string; providerName?: string }
  computerAsks?: TailComputerAsk[]
  computerHold?: { hold: TailComputerHold; botId: string }
  learning?: LearningProposal[]
  approvals?: Approval[]
  questions?: { sessionId: string; question: Question; botName?: string }[]
  secrets?: SecretRequest[]
  botName?: string
  connectorRequests?: ConnectorRequest[]
  mailRequests?: MailRequest[]
  handoff?: TailBrowserHandoff
  handoffBotId?: string
  views?: { sessionId: string; view: ShownView }[]
  jumpRows?: { rowKey: string; label: string; viewId: string; sessionId: string }[]
  btw?: TailBtwCard[]
  sessionId: string
}

// Visual order, newest message upward: the seam holds the streaming bubble, then the
// tail cards walk away from the composer — what blocks the Bot first, the computer
// and browser handoffs, the decisions, the open view cards, the jump reminders, and
// the passive asides last. Ids carry their session so two group members asking the
// same-shaped question never share a key; the final pass dedupes first-come-first.
export function buildTailCards(input: TailInput): TailCardSpec[] {
  const cards: TailCardSpec[] = []
  if (input.blocked !== undefined) cards.push({ kind: 'blocked', id: 'blocked', focusKey: 'blocked', bot: input.blocked.bot, ...(input.blocked.providerName !== undefined ? { providerName: input.blocked.providerName } : {}) })
  if (input.failure !== undefined) cards.push({ kind: 'failure', id: 'failure', focusKey: 'failure', failure: input.failure.failure, botId: input.failure.botId, botName: input.failure.botName, sessionId: input.failure.sessionId, ...(input.failure.providerName !== undefined ? { providerName: input.failure.providerName } : {}) })
  for (const ask of input.computerAsks ?? []) {
    cards.push({ kind: 'computer-ask', id: `computer-ask:${ask.id}`, focusKey: `computer-ask:${ask.id}`, ask })
  }
  if (input.computerHold !== undefined) {
    cards.push({ kind: 'computer-hold', id: 'handoff:computer', focusKey: 'handoff:computer', hold: input.computerHold.hold, botId: input.computerHold.botId })
  }
  for (const proposal of input.learning ?? []) {
    cards.push({ kind: 'learning', id: `learning:${proposal.id}`, focusKey: `learning:${proposal.id}`, proposal })
  }
  for (const approval of input.approvals ?? []) {
    cards.push({ kind: 'approval', id: `approval:${approval.id}`, focusKey: `approval:${approval.id}`, approval })
  }
  for (const entry of input.questions ?? []) {
    const id = `question:${entry.sessionId}:${entry.question.id ?? ''}`
    cards.push({ kind: 'question', id, focusKey: id, sessionId: entry.sessionId, question: entry.question, ...(entry.botName !== undefined ? { botName: entry.botName } : {}) })
  }
  for (const secret of input.secrets ?? []) {
    cards.push({ kind: 'secret', id: `secret:${secret.id}`, focusKey: `secret:${secret.id}`, secret, ...(input.botName !== undefined ? { botName: input.botName } : {}) })
  }
  for (const request of input.connectorRequests ?? []) {
    cards.push({ kind: 'connector', id: `connector:${request.id}`, focusKey: `connector:${request.id}`, request, ...(input.botName !== undefined ? { botName: input.botName } : {}) })
  }
  for (const request of input.mailRequests ?? []) {
    cards.push({ kind: 'mail', id: `mail:${request.id}`, focusKey: `mail:${request.id}`, request })
  }
  if (input.handoff !== undefined) {
    cards.push({ kind: 'handoff', id: 'handoff:browser', focusKey: 'handoff:browser', handoff: input.handoff, botId: input.handoffBotId ?? input.sessionId.split(':')[0] })
  }
  for (const entry of input.views ?? []) {
    const vid = entry.view.id ?? entry.view.callId ?? ''
    const id = `view:${entry.sessionId}:${vid}`
    cards.push({ kind: 'view', id, focusKey: id, sessionId: entry.sessionId, view: entry.view })
  }
  for (const jump of input.jumpRows ?? []) {
    const id = `view-jump:${jump.sessionId}:${jump.viewId}`
    cards.push({ kind: 'view-jump', id, focusKey: id, rowKey: jump.rowKey, label: jump.label })
  }
  for (const card of input.btw ?? []) {
    cards.push({ kind: 'btw', id: `btw:${card.id}`, focusKey: `btw:${card.id}`, card, sessionId: input.sessionId })
  }
  const seen = new Set<string>()
  return cards.filter(card => {
    if (seen.has(card.id)) return false
    seen.add(card.id)
    return true
  })
}

// The three row kinds of the inverted list never share keys: message rows carry the
// transcript key under msg:, the seam streaming row its session under stream:, the
// tail cards their spec id under tail:.
export type ChatRow<T = unknown> =
  | { kind: 'tail'; key: string; focusKey: string; card: TailCardSpec }
  | { kind: 'streaming'; key: string }
  | { kind: 'message'; key: string; rawKey: string; item: T; stamp?: string }

// The desktop breaks the stream at pauses of 30 minutes with a centered time
// separator. Mobile has no hover title, so the same separators keep history
// readable even inside a long single-part session.
export const TIME_SEPARATOR_GAP_MS = 30 * 60 * 1000

const RELAY_EVENT_VISIBLE = new Set(['failed', 'lookup', 'missed', 'admin-passed', 'resumed', 'cut', 'approval', 'working', 'stopped', 'done'])

// Rows Item draws as null must not own a time separator; otherwise a divider
// can hang above nothing (especially below the latest transcript row).
function rendersInline(item: ChatItem, inlineView: boolean): boolean {
  if (item.kind === 'view') return item.pending !== true || inlineView
  if (item.kind === 'relay') {
    const kind = item.reply?.kind ?? item.reply?.event
    if (kind === 'paused') return true
    if (kind === undefined) return false
    if (kind === 'folder' || kind === 'schedule') return Boolean(item.reply?.text)
    return RELAY_EVENT_VISIBLE.has(kind)
  }
  if (item.kind === 'bot' || item.kind === 'post') {
    const hasText = item.texts !== undefined && item.texts.length > 0
      ? item.texts.some(text => typeof text === 'string' && text.trim() !== '')
      : typeof item.text === 'string' && item.text !== ''
    const hasImages = (item.imageRefs?.length ?? 0) > 0
    const hasChips = (item.fileRefs?.length ?? 0) > 0 || (item.files?.length ?? 0) > 0
    const hasFullMessage = item.file?.attachmentId !== undefined || item.whole?.file?.attachmentId !== undefined
    return hasText || hasImages || hasChips || hasFullMessage
  }
  return true
}

export function withTimeDividers(
  items: readonly ChatItem[],
  { gapMs = TIME_SEPARATOR_GAP_MS, inlineView = () => false }: { gapMs?: number; inlineView?: (item: ChatItem, index: number) => boolean } = {},
): ChatItem[] {
  const out: ChatItem[] = []
  let before: number | undefined
  for (const [index, item] of items.entries()) {
    const visible = rendersInline(item, inlineView(item, index))
    const time = visible && typeof item.time === 'number' && Number.isFinite(item.time) ? item.time : undefined
    if (item.kind === 'divider') {
      // Mobile's part divider renders clockLabel(time) itself (desktop PartLine shows
      // only a day label and always opens the next row with its own separator), so a
      // timed divider covers the opening time unless a real >= gapMs idle gap follows.
      // A timeless divider leaves the next visible row to carry the opening separator.
      before = time
      out.push(item)
      continue
    }
    if (time !== undefined) {
      if (before === undefined || time - before >= gapMs) out.push({ kind: 'divider', time })
      before = time
    }
    out.push(item)
  }
  return out
}

/**
 * The inverted FlatList data (index 0 = screen bottom). Visual order top→bottom is
 * the oldest message … the newest message … the streaming seam … the tail cards, so
 * the data walks the tail backwards, then the seam, then the newest-first messages.
 */
export function buildChatRows<T>(
  messageRows: readonly { rawKey?: string; key?: string; item: T; stamp?: string }[],
  tailCards: readonly TailCardSpec[],
  streamActive: boolean,
  sessionId: string,
): ChatRow<T>[] {
  const messages: ChatRow<T>[] = messageRows.map(row => ({
    kind: 'message' as const,
    key: `msg:${row.rawKey ?? row.key ?? ''}`,
    rawKey: row.rawKey ?? row.key ?? '',
    item: row.item,
    ...(row.stamp !== undefined ? { stamp: row.stamp } : {}),
  }))
  const tail: ChatRow<T>[] = tailCards.map(card => ({ kind: 'tail' as const, key: `tail:${card.id}`, focusKey: card.focusKey, card }))
  if (tail.length === 0 && !streamActive) return messages
  return [
    ...tail.reverse(),
    ...(streamActive ? [{ kind: 'streaming' as const, key: `stream:${sessionId}` }] : []),
    ...messages,
  ]
}

// The empty-state overlay must never cover a pending card or a live stream: it shows
// only once the transcript, the tail and the stream are all empty.
export function emptyOf(pageLoaded: boolean, messageCount: number, tailCount: number, streamActive: boolean): boolean {
  return pageLoaded && messageCount === 0 && tailCount === 0 && !streamActive
}

// Only a genuinely new tail card (not an answered or dropped one) may pull the list
// to the bottom, and only while the user already sits there and no focus jump is in
// flight. `prev` is null on a chat switch, where restoring the scroll position wins.
export function tailScrollDecision(prev: ReadonlySet<string> | null, nextKeys: readonly string[], offset: number, focusJumping: boolean): { scroll: boolean; next: Set<string> } {
  const next = new Set(nextKeys)
  if (prev === null) return { scroll: false, next }
  const added = nextKeys.some(key => !prev.has(key))
  return { scroll: added && offset <= 80 && !focusJumping, next }
}

export interface InlineFocusEntry {
  focusKey: string
  rowKey: string
  viewId?: string
}

export interface FocusTarget {
  rowKey: string
  kind: 'inline' | 'tail'
}

/**
 * Where a Needs-you focus lands. Inline transcript cards win over tail cards (the
 * live card beats its ghost); a tail row is the fallback while the transcript has
 * not loaded the view's tool call yet. Hosts without session ids in their inbox
 * produce legacy keys (`question::q1`), which match a namespaced tail card by suffix.
 */
export function resolveFocusTarget(
  focus: string,
  inlineEntries: readonly InlineFocusEntry[],
  tailRows: readonly { key: string; focusKey: string }[],
): FocusTarget | undefined {
  const inline = inlineEntries.find(entry => entry.focusKey === focus)
  if (inline !== undefined) return { rowKey: inline.rowKey, kind: 'inline' }
  const tail = tailRows.find(row => row.focusKey === focus)
  if (tail !== undefined) return { rowKey: tail.key, kind: 'tail' }
  // Legacy keys lack the session segment: `question::q1` matches `question:s1:q1`,
  // and a bare `view::v1` may also land on an inline transcript view.
  const legacy = focus.match(/^(question|view)::(.+)$/)
  if (legacy !== null) {
    const [, kind, ref] = legacy
    if (kind === 'view') {
      const inlineLegacy = inlineEntries.find(entry => entry.viewId === ref || entry.focusKey === `view::${ref}` || entry.focusKey.endsWith(`:${ref}`))
      if (inlineLegacy !== undefined) return { rowKey: inlineLegacy.rowKey, kind: 'inline' }
    }
    const tailLegacy = tailRows.find(row => row.focusKey === `${kind}::${ref}` || row.focusKey.endsWith(`:${ref}`) && row.focusKey.startsWith(`${kind}:`))
    if (tailLegacy !== undefined) return { rowKey: tailLegacy.key, kind: 'tail' }
  }
  return undefined
}

// A focus jump that landed on a tail ghost is not final: once the transcript catches
// up the same focus resolves inline, and the jump may run once more. Only an inline
// landing locks the focus for good.
export function focusSettled(prev: { focus: string; kind: 'inline' | 'tail' } | undefined, focus: string, kind: 'inline' | 'tail'): boolean {
  if (prev === undefined || prev.focus !== focus) return false
  return prev.kind === 'inline' || kind !== 'inline'
}
