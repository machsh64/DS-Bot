import type { Bot, InboxItem, Question, Room, SecretRequest, ShownView, TeamState } from '../connection.ts'
import { inboxSummary } from '../../../ds-bot/src/shared/inbox-text.js'
import { isComputerHandoff } from '../../../ds-bot/src/shared/mark-states.js'
import { hasUnreadBotReply } from '../team/mark-state.ts'
import { t } from '../ui/i18n.ts'

export type PendingGroup = 'decide' | 'fix' | 'suggest'

/** One thing that waits for the user, in the order the Inbox lists it. */
export interface PendingItem {
  key: string
  kind: string
  group: PendingGroup
  at: number
  ref?: string
  botId?: string
  roomId?: string
  sessionId?: string
  taskId?: string
  surface?: string
  inboxOnly?: boolean
  summary: string
}

export interface UnreadReply {
  id: string
  kind: 'bot' | 'room'
  bot?: Bot
  room?: Room
  at: number
  preview?: string
}

const GROUPS: PendingGroup[] = ['decide', 'fix', 'suggest']

export function secretRequestOf(team: TeamState | null, item: Pick<PendingItem, 'botId' | 'ref'>): SecretRequest | undefined {
  if (!item.botId || !item.ref) return undefined
  return (team?.secretRequests?.[item.botId] ?? []).find(request => request.id === item.ref)
}

// Group-origin secret requests (#2925) are handled solely in the owner's private Inbox,
// never routed to or rendered inside the group or the member's private chat tail.
export function isInboxOnlySecret(team: TeamState | null, item: Pick<PendingItem, 'kind' | 'botId' | 'ref' | 'inboxOnly'>): boolean {
  if (item.kind !== 'secret') return false
  return item.inboxOnly === true || secretRequestOf(team, item)?.roomId !== undefined
}

// Everything the Inbox Waiting tab lists. The count, the drawer badge, the team-list
// marks and the page all derive from this one list. A host that sends its inbox
// (src/host/inbox.js) decides it, so the phone lists what the computer lists; an older
// host's team is read the way it was before.
export function pendingItemsOf(team: TeamState | null): PendingItem[] {
  if (team === null) return []
  if (Array.isArray(team.inbox?.items)) return fromInbox(team, team.inbox.items)
  return fromTeam(team)
}

function fromInbox(team: TeamState, items: InboxItem[]): PendingItem[] {
  const names = new Map((Array.isArray(team.bots) ? team.bots : []).map(bot => [bot.id, bot.name]))
  return items
    .filter(item => typeof item?.id === 'string' && GROUPS.includes(item.group))
    .map(item => {
      const ref = typeof item.ref === 'string' && item.ref !== '' ? item.ref : undefined
      const inboxOnly = item.kind === 'secret' && secretRequestOf(team, { botId: item.botId, ref })?.roomId !== undefined
      return {
        key: item.id,
        kind: item.kind,
        group: item.group,
        at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
        ...(ref !== undefined ? { ref } : {}),
        ...(item.botId !== undefined ? { botId: item.botId } : {}),
        ...(item.roomId !== undefined ? { roomId: item.roomId } : {}),
        ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}),
        ...(item.taskId !== undefined ? { taskId: item.taskId } : {}),
        ...(item.surface !== undefined ? { surface: item.surface } : {}),
        ...(inboxOnly ? { inboxOnly: true } : {}),
        summary: inboxSummary(item, t, (id: string) => names.get(id)),
      }
    })
}

// An older host (or demo mode without a prebuilt inbox): derive from team state fields.
function fromTeam(team: TeamState): PendingItem[] {
  const bots = Array.isArray(team.bots) ? team.bots : []
  const botById = new Map(bots.map(bot => [bot.id, bot]))
  const botBySession = new Map(bots.map(bot => [bot.sessionId ?? bot.id, bot]))
  const items: PendingItem[] = []

  for (const [sessionId, question] of Object.entries(team.questions ?? {})) {
    const bot = botBySession.get(sessionId)
    if (bot !== undefined && question !== undefined) {
      items.push({ kind: 'question', group: 'decide', key: `q-${question.id}`, at: 0, ref: question.id, botId: bot.id, sessionId, summary: question.question })
    }
  }
  for (const approval of team.work?.approvals ?? []) {
    if (approval.answerable === false || !botById.has(approval.botId)) continue
    items.push({
      kind: 'approval',
      group: 'decide',
      key: `a-${approval.id}`,
      at: typeof approval.at === 'number' && Number.isFinite(approval.at) ? approval.at : 0,
      ref: approval.id,
      botId: approval.botId,
      sessionId: approval.sessionId,
      ...(approval.roomId !== undefined ? { roomId: approval.roomId } : {}),
      ...(approval.taskId !== undefined ? { taskId: approval.taskId } : {}),
      summary: [approval.taskTitle, approval.tool, approval.reason].filter(Boolean).join(' · '),
    })
  }
  for (const [botId, list] of Object.entries(team.secretRequests ?? {})) {
    if (!botById.has(botId)) continue
    for (const req of list ?? []) {
      if (req.status === 'pending') {
        const inboxOnly = req.roomId !== undefined
        items.push({
          kind: 'secret',
          group: 'decide',
          key: `s-${req.id}`,
          at: 0,
          ref: req.id,
          botId,
          ...(inboxOnly ? { inboxOnly: true } : req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
          summary: req.name
            ? (req.kind === 'replace' ? t('Asks to update the secret {name}', { name: req.name }) : t('Asks for the secret {name}', { name: req.name }))
            : t('A secret is needed'),
        })
      }
    }
  }
  for (const [botId, list] of Object.entries(team.connectorRequests ?? {})) {
    const bot = botById.get(botId)
    if (bot === undefined) continue
    for (const req of list ?? []) {
      if (req.status !== 'pending') continue
      const name = req.name || req.connectorId
      items.push({
        kind: 'connector',
        group: 'decide',
        key: `c-${req.id}`,
        at: 0,
        ref: req.id,
        botId,
        summary: req.purpose ? `${name} · ${req.purpose}` : t('{bot} needs {name}', { bot: bot.name, name }),
      })
    }
  }
  for (const [botId, list] of Object.entries(team.mailRequests ?? {})) {
    if (!botById.has(botId)) continue
    for (const req of list ?? []) {
      if (req.status !== 'pending') continue
      const subject = req.subject ?? ''
      items.push({
        kind: 'mail',
        group: 'decide',
        key: `m-${req.id}`,
        at: 0,
        ref: req.id,
        botId,
        ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
        summary: req.to
          ? t('Wants to send “{subject}” to {to}', { subject, to: req.to })
          : subject !== '' ? t('Wants to send “{subject}”', { subject }) : t('Wants to send an email'),
      })
    }
  }
  for (const ask of Object.values(team.computerLive?.asks ?? {})) {
    if (!botById.has(ask.botId)) continue
    items.push({
      kind: 'computer',
      group: 'decide',
      key: `ca-${ask.id}`,
      at: 0,
      ref: ask.id,
      botId: ask.botId,
      ...(ask.roomId !== undefined ? { roomId: ask.roomId } : {}),
      summary: t('Wants to use {app}', { app: ask.appName ?? '' }),
    })
  }
  for (const [botId, hold] of Object.entries(team.computerLive?.holds ?? {})) {
    if (!botById.has(botId) || !isComputerHandoff(hold)) continue
    items.push({
      kind: 'handoff',
      group: 'decide',
      key: `ch-${hold.id ?? botId}`,
      at: 0,
      ref: hold.id ?? botId,
      botId,
      surface: 'computer',
      summary: hold.note ?? hold.reason ?? t('Handed you the computer'),
    })
  }
  const holds = team.browserHolds ?? {}
  for (const [botId, hold] of Object.entries(holds)) {
    if (hold.callId !== undefined && botById.has(botId)) {
      items.push({ kind: 'handoff', group: 'decide', key: `h-${hold.callId}`, at: 0, ref: hold.callId, botId, surface: 'browser', summary: hold.note ?? hold.reason ?? t('Browser handoff') })
    }
  }
  for (const [sessionId, view] of Object.entries(team.views ?? {})) {
    const bot = botBySession.get(sessionId)
    if (bot !== undefined && view !== undefined) {
      items.push({ kind: 'view', group: 'decide', key: `v-${view.id ?? sessionId}`, at: 0, ref: view.id ?? sessionId, botId: bot.id, sessionId, summary: view.title ?? 'View' })
    }
  }
  for (const bot of bots) {
    if (bot.blocked == null) continue
    const code = String(bot.blocked.code ?? '')
    items.push({
      kind: 'blocked',
      group: 'fix',
      key: `blocked-${bot.id}`,
      at: typeof bot.blocked.at === 'number' && Number.isFinite(bot.blocked.at) ? bot.blocked.at : 0,
      ref: bot.id,
      botId: bot.id,
      ...(bot.blocked.roomId !== undefined ? { roomId: bot.blocked.roomId } : {}),
      ...(bot.blocked.sessionId !== undefined ? { sessionId: bot.blocked.sessionId } : bot.sessionId !== undefined ? { sessionId: bot.sessionId } : {}),
      summary: bot.blocked.status !== undefined
        ? t('The model failed ({code} {status})', { code, status: bot.blocked.status })
        : t('The model failed ({code})', { code }),
    })
  }
  for (const [botId, proposals] of Object.entries(team.learning ?? {})) {
    if (!botById.has(botId)) continue
    for (const proposal of proposals) {
      items.push({ kind: 'learning', group: 'suggest', key: `learning-${proposal.id}`, at: 0, ref: proposal.id, botId, summary: proposal.kind === 'agents' ? `${proposal.folder}/AGENTS.md` : `skills/${proposal.name}/SKILL.md` })
    }
  }
  return items
}

export function pendingCountOf(team: TeamState | null): number {
  return pendingItemsOf(team).length
}

export function formatInboxBadge(count: number): string {
  return count > 99 ? '99+' : String(count)
}

/** Distinct source IDs (room when in a group, else Bot) in first-seen order, matching desktop inbox.js. */
export function inboxSourcesOf(items: readonly Pick<PendingItem, 'botId' | 'roomId'>[]): string[] {
  const sources: string[] = []
  for (const item of items) {
    const id = item.roomId ?? item.botId
    if (id !== undefined && !sources.includes(id)) sources.push(id)
  }
  return sources
}

/** Filters waiting Inbox items by selected source pill ('all', a botId, or a roomId). */
export function filterInboxItems<T extends Pick<PendingItem, 'botId' | 'roomId'>>(items: readonly T[], who: string): T[] {
  if (who === 'all') return [...items]
  return items.filter(item => item.botId === who || item.roomId === who)
}

/** Conversations with unread replies (Bot DMs + groups), newest first, for Inbox "New replies". */
export function inboxUnreadRepliesOf(
  team: TeamState | null,
  hostId: string,
  isUnreadFn: (hostId: string, id: string, lastAt: number | undefined, open: boolean) => boolean,
): UnreadReply[] {
  if (team === null || hostId === '') return []
  const bots = Array.isArray(team.bots) ? team.bots : []
  const rooms = Array.isArray(team.rooms) ? team.rooms : []
  const replies: UnreadReply[] = []
  for (const bot of bots) {
    if (bot.hidden === true) continue
    const unread = hasUnreadBotReply(bot, isUnreadFn(hostId, bot.id, bot.lastBotAt, false))
    if (!unread) continue
    replies.push({ id: bot.id, kind: 'bot', bot, at: bot.lastBotAt ?? bot.lastAt ?? 0, preview: bot.preview })
  }
  for (const room of rooms) {
    if (room.hidden === true) continue
    if (!isUnreadFn(hostId, room.id, room.lastAt, false)) continue
    replies.push({ id: room.id, kind: 'room', room, at: room.lastAt ?? 0, preview: room.preview })
  }
  return replies.sort((a, b) => b.at - a.at)
}

/** Compact relative wait/reply duration for narrow mobile Inbox card headers. */
export function formatInboxElapsed(ms: number): string {
  const total = Math.max(1, Math.floor(ms / 1000))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

// A card asked in a group waits in that group, not in the member's own chat (#1623);
// a group-origin secret waits only in the owner's private Inbox (#2925).
export function botHasPending(team: TeamState | null, bot: Bot): boolean {
  return pendingItemsOf(team).some(item => item.botId === bot.id && item.roomId === undefined && !isInboxOnlySecret(team, item))
}

export function roomHasPending(team: TeamState | null, room: Room): boolean {
  return pendingItemsOf(team).some(item => item.roomId === room.id)
}

// Where a Needs-you row lands inside its chat: the focus key of the matching tail
// or inline card. Question and view keys carry the session so two members of one
// group never share a focus; a host without session ids in its inbox degrades to
// `question::ref`, which the chat's resolver still matches by suffix.
export function chatFocusKeyOf(item: Pick<PendingItem, 'kind' | 'ref' | 'sessionId'> & { surface?: string }): string | undefined {
  const ref = item.ref
  switch (item.kind) {
    case 'question': return item.sessionId !== undefined ? `question:${item.sessionId}:${ref ?? ''}` : (ref ? `question::${ref}` : undefined)
    case 'view': return item.sessionId !== undefined ? `view:${item.sessionId}:${ref ?? ''}` : (ref ? `view::${ref}` : undefined)
    case 'approval': return ref ? `approval:${ref}` : undefined
    case 'secret': return ref ? `secret:${ref}` : undefined
    case 'connector': return ref ? `connector:${ref}` : undefined
    case 'mail': return ref ? `mail:${ref}` : undefined
    case 'learning': return ref ? `learning:${ref}` : undefined
    case 'computer': return ref ? `computer-ask:${ref}` : undefined
    case 'blocked': return 'blocked'
    case 'handoff': return item.surface === 'computer' ? 'handoff:computer' : 'handoff:browser'
    default: return undefined
  }
}

// The pre-PR-4 name, kept for any caller of the old key format.
export function dockFocusKeyOf(item: Pick<PendingItem, 'kind' | 'ref' | 'sessionId'> & { surface?: string }): string | undefined {
  return chatFocusKeyOf(item)
}

export function chatTargetOf(row: Omit<PendingItem, 'at'> & { at?: number }): { kind: 'bot' | 'room'; id: string; focus?: string } | null {
  if (row.inboxOnly === true) return null
  const base = row.roomId ? { kind: 'room' as const, id: row.roomId } : row.botId ? { kind: 'bot' as const, id: row.botId } : null
  if (base === null) return null
  const focus = chatFocusKeyOf(row)
  return focus !== undefined ? { ...base, focus } : base
}

export function questionsForChat(
  team: TeamState | null,
  target: { room?: Room; sessionId: string },
): { sessionId: string; question: Question; botName?: string }[] {
  const result: { sessionId: string; question: Question; botName?: string }[] = []
  const seen = new Set<string>()
  const names = new Map((Array.isArray(team?.bots) ? team.bots : []).map(bot => [bot.id, bot.name]))
  const direct = target.sessionId !== '' ? team?.questions?.[target.sessionId] : undefined
  if (direct !== undefined) {
    seen.add(target.sessionId)
    result.push({ sessionId: target.sessionId, question: direct })
  }
  if (target.room !== undefined) {
    for (const item of team?.inbox?.items ?? []) {
      if (item.roomId !== target.room.id || item.kind !== 'question' || typeof item.sessionId !== 'string') continue
      if (seen.has(item.sessionId)) continue
      const question = team?.questions?.[item.sessionId]
      if (question === undefined) continue
      seen.add(item.sessionId)
      result.push({
        sessionId: item.sessionId,
        question,
        ...(item.botId !== undefined && names.has(item.botId) ? { botName: names.get(item.botId) } : {}),
      })
    }
  }
  return result
}

export function viewsForChat(
  team: TeamState | null,
  target: { room?: Room; sessionId: string },
): { sessionId: string; view: ShownView }[] {
  const result: { sessionId: string; view: ShownView }[] = []
  const seen = new Set<string>()
  const direct = target.sessionId !== '' ? team?.views?.[target.sessionId] : undefined
  if (direct !== undefined) {
    seen.add(target.sessionId)
    result.push({ sessionId: target.sessionId, view: direct })
  }
  if (target.room !== undefined) {
    for (const item of team?.inbox?.items ?? []) {
      if (item.roomId !== target.room.id || item.kind !== 'view' || typeof item.sessionId !== 'string') continue
      if (seen.has(item.sessionId)) continue
      const view = team?.views?.[item.sessionId]
      if (view === undefined) continue
      seen.add(item.sessionId)
      result.push({ sessionId: item.sessionId, view })
    }
  }
  return result
}

export function computerAsksForChat(
  team: TeamState | null,
  target: { bot?: Bot; room?: Room },
): { id: string; botId: string; botName: string; appName?: string; roomId?: string }[] {
  const asks = team?.computerLive?.asks ?? {}
  const names = new Map((Array.isArray(team?.bots) ? team.bots : []).map(bot => [bot.id, bot.name]))
  const list = Object.values(asks).filter(ask => {
    if (target.room !== undefined) return ask.roomId === target.room.id
    if (target.bot !== undefined) return ask.botId === target.bot.id && ask.roomId === undefined
    return false
  })
  return list.map(ask => ({
    ...ask,
    botName: names.get(ask.botId) ?? target.bot?.name ?? '',
  }))
}
