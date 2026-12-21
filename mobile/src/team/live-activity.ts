// Pure, React-Native-free Live Activity / Dynamic Island reducer and vendor
// capability diagnostic helpers. Runs directly under Node for unit tests.

import { RUNNING_STATES } from '../../../ds-bot/src/shared/mark-states.js'
import { lookOf } from '../../../ds-bot/src/shared/characters.js'
import { GRADIENTS, INKS, inkName, isHex } from '../../../ds-bot/src/shared/inks.js'
import type { Bot, Room, TeamState } from '../connection.ts'
import { pendingItemsOf, type PendingItem } from '../nav/pending.ts'
import type { ChatTarget } from '../screens/TeamList.tsx'
import { getLang, setLang, t } from '../ui/i18n.ts'
import { roomTitle, workPhrase, workStage, type WorkDetail, type WorkStage } from '../ui/phrases.ts'
import { buildOpenChatUrl, type NotifyPrefs } from './notifications.ts'

export const LIVE_SETTLE_MS = 15_000

export type LiveActivityKind = 'running' | 'waiting' | 'done' | 'failed'
export type LiveStage = WorkStage | 'waiting' | 'done' | 'failed'
export type LiveActivityBackend = 'activitykit' | 'android16' | 'xiaomi_focus' | 'android16+xiaomi_focus' | 'none'

export interface LiveActivityPayload {
  enabled: boolean
  active: boolean
  kind?: LiveActivityKind
  title?: string
  text?: string
  publicText?: string
  chip?: string
  focusChip?: string
  badgeCount?: number
  sinceMs?: number
  accentHex?: string
  character?: string
  preview?: boolean
  deepLink?: string
  eventId?: string
  locale?: 'zh' | 'en'
  staleLabel?: string
  isForeground?: boolean
  forceRefresh?: boolean
  stage?: LiveStage
  stageLabel?: string
  steps?: LiveStage[]
  avatarColor?: string
  waitGroups?: { kind: string; count: number; label: string }[]
  waitSuffix?: string
  waitBotsText?: string
  leadName?: string
  leadText?: string
  othersText?: string
}

export interface LiveActivityStatus {
  platform: 'android' | 'ios' | 'web'
  supported: boolean
  allowed: boolean
  backend: LiveActivityBackend
  vendor: string
  sdkInt?: number
  canPromote?: boolean
  focusProtocol?: number
  focusAllowed?: boolean
  channelBlocked?: boolean
  canOpenSettings: boolean
  promotableLast?: boolean | null
}

export interface TrackedLiveTarget {
  key: string
  targetKind: 'bot' | 'room' | 'agent'
  targetId: string
  name: string
  character: string
  sessionId?: string
  sinceMs?: number
  // Group round start timestamp (from work.turns), kept separate from the active
  // speaker's sinceMs so switching speakers mid-round does not reset the step rail.
  roundSinceMs?: number
  lastTurn?: number
  lastFailureAt?: number
  stage?: LiveStage
  // Recent action kinds for this turn, oldest first (at most four).
  steps?: LiveStage[]
  // The Bot's own avatar ink (hex) for the island's real avatar shape.
  color?: string
}

export interface LiveSettleState {
  kind: 'done' | 'failed'
  targetKey: string
  targetKind: 'bot' | 'room' | 'needs'
  targetId: string
  title: string
  character: string
  avatarColor?: string
  detailText: string
  publicText: string
  deepLink: string
  eventId: string
  untilMs: number
}

export interface LiveActivitySnapshot {
  tracked: TrackedLiveTarget[]
  settle: LiveSettleState | null
}

export interface ReduceLiveActivityOptions {
  hostId?: string
  prefs: Pick<NotifyPrefs, 'enabled' | 'liveActivity' | 'preview'>
  locale: 'zh' | 'en'
  isForeground: boolean
  activeChat?: ChatTarget | null
  prevSnapshot?: LiveActivitySnapshot | null
  nowMs?: number
  forceRefresh?: boolean
}

export interface ReduceLiveActivityResult {
  payload: LiveActivityPayload
  nextSnapshot: LiveActivitySnapshot
  settleDelayMs?: number
}

export interface LiveActivityStatusDescription {
  badge: string
  tone: 'ok' | 'warn' | 'muted'
  detail: string
  actionLabel?: string
}

export const LIVE_ACCENTS: Record<LiveActivityKind, string> = {
  running: '#4D6BFE',
  waiting: '#E59819',
  done: '#22A06B',
  failed: '#D94848',
}

const ACTIVE_BG_TASK_STATUSES = new Set(['running', 'waiting_work'])
const LONG_NOTE_RE = /^\[A long message:[^\]]*\]\s*/u

export function emptyLiveActivitySnapshot(): LiveActivitySnapshot {
  return { tracked: [], settle: null }
}

function withLocale<T>(locale: 'zh' | 'en', fn: () => T): T {
  const prev = getLang()
  if (prev === locale) return fn()
  setLang(locale)
  try {
    return fn()
  } finally {
    setLang(prev)
  }
}

function cleanLine(raw: string | undefined, maxLen = 120): string {
  if (typeof raw !== 'string') return ''
  const compact = raw.replace(LONG_NOTE_RE, '').replace(/\s+/gu, ' ').trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function validEpochMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
}

function chipFor(kind: LiveActivityKind, locale: 'zh' | 'en'): string {
  if (locale === 'zh') {
    switch (kind) {
      case 'running': return '工作中'
      case 'waiting': return '待处理'
      case 'done': return '已完成'
      case 'failed': return '已失败'
    }
  }
  switch (kind) {
    case 'running': return 'Working'
    case 'waiting': return 'Needs you'
    case 'done': return 'Done'
    case 'failed': return 'Failed'
  }
}

// Xiaomi HyperOS bigIslandArea displays ultra-short 2-6 character chips.
function focusChipFor(kind: LiveActivityKind, locale: 'zh' | 'en'): string {
  if (locale === 'zh') {
    switch (kind) {
      case 'running': return '工作'
      case 'waiting': return '待办'
      case 'done': return '完成'
      case 'failed': return '失败'
    }
  }
  switch (kind) {
    case 'running': return 'Work'
    case 'waiting': return 'Ask'
    case 'done': return 'Done'
    case 'failed': return 'Fail'
  }
}

function staleLabelFor(locale: 'zh' | 'en'): string {
  return locale === 'zh' ? '后台已暂停' : 'Paused in background'
}

// The widget maps a bot's character id to a glyph. Normalize legacy aliases (hex → bloom)
// and unknown ids so the island shows the same character as the app's avatar.
function botCharacter(bot: Bot | undefined): string {
  if (!bot) return 'bot'
  return lookOf(bot).shape
}

// The Bot's own avatar ink as a hex color for the widget's 100-unit shape artwork.
// The island is dark, so use the dark-theme ink; gradients pick their middle stop.
function botAvatarColor(bot: Bot | undefined): string | undefined {
  if (!bot) return undefined
  const color = lookOf(bot).color
  if (isHex(color)) return color
  const gradient = (GRADIENTS as unknown as Record<string, [number, string][]>)[color]
  if (gradient && gradient.length > 0) return gradient[Math.floor(gradient.length / 2)][1]
  return (INKS as Record<string, string[]>)[inkName(color)]?.[1]
}

// Human wording for the stage badge. Reuses the existing work phrases so the island
// never shows a raw tool name.
function stageLabelFor(stage: LiveStage): string {
  switch (stage) {
    case 'thinking': return t('Thinking about it')
    case 'search': return t('Searching online')
    case 'browse': return t('Reading a page')
    case 'command': return t('Running shell commands')
    case 'read': return t('Opening a file')
    case 'write': return t('Writing changes')
    case 'memory': return t('Checking memory')
    case 'send': return t('Sending a message')
    case 'waiting': return t('Waiting for you')
    case 'done': return t('Completed')
    case 'failed': return t('Turn failed')
    default: return t('On it')
  }
}

function genericWaitingText(kind: string): string {
  switch (kind) {
    case 'approval':
    case 'computer':
      return t('Needs your approval')
    case 'question':
      return t('Waiting for your answer')
    case 'view':
      return t('Waiting for your response')
    case 'secret':
      return t('Waiting for a secret')
    case 'connector':
      return t('Needs connector sign-in')
    case 'handoff':
      return t('Your turn in the browser')
    case 'mail':
      return t('Wants to send an email')
    case 'blocked':
    case 'model':
      return t('Needs a fix')
    case 'paused':
    case 'room-paused':
      return t('Paused')
    default:
      return t('Waiting for you')
  }
}

// Waiting items grouped for the island's compact stat tiles. Only the first three
// kinds are shown; anything left is aggregated into "Other".
const WAIT_KIND_ORDER = ['approval', 'question', 'secret', 'connector', 'handoff', 'view', 'blocked', 'mail']
const WAIT_KIND_SET = new Set(WAIT_KIND_ORDER)

function waitKindLabel(kind: string): string {
  switch (kind) {
    case 'approval': return t('Approval')
    case 'question': return t('Question')
    case 'secret': return t('Secrets')
    case 'connector': return t('Connectors')
    case 'handoff': return t('Hand-off')
    case 'view': return t('Form')
    case 'blocked': return t('Stuck')
    case 'mail': return t('Email')
    default: return t('Other')
  }
}

function waitingGroups(items: PendingItem[]): { kind: string; count: number; label: string }[] {
  const counts = new Map<string, number>()
  let otherCount = 0
  for (const item of items) {
    if (WAIT_KIND_SET.has(item.kind)) {
      counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1)
    } else {
      otherCount += 1
    }
  }
  const rank = (kind: string): number => WAIT_KIND_ORDER.indexOf(kind)
  const kinds = [...counts.keys()].sort((a, b) => rank(a) - rank(b))
  const shown = kinds.slice(0, 3)
  const groups = shown.map(kind => ({ kind, count: counts.get(kind) ?? 0, label: waitKindLabel(kind) }))
  const rest = otherCount + kinds.slice(3).reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0)
  if (rest > 0) groups.push({ kind: 'other', count: rest, label: t('Other') })
  return groups
}

const RAW_TOOL_NAMES = new Set([
  'bash', 'exec', 'shell', 'sh', 'zsh', 'terminal', 'cmd', 'powershell',
  'read', 'write', 'edit', 'patch', 'grep', 'glob', 'find', 'ls',
  'fetch', 'search', 'browser', 'computer', 'mail', 'email', 'python', 'node',
])

function isRawToolToken(token: string): boolean {
  const trimmed = token.trim()
  if (!trimmed) return false
  if (/^[a-z][a-z0-9]*(?:_{1,2}[a-z0-9]+)+$/i.test(trimmed)) return true
  return RAW_TOOL_NAMES.has(trimmed.toLowerCase())
}

function stripLeadingToolPrefix(segment: string): string {
  const match = segment.match(/^([A-Za-z][A-Za-z0-9_.-]{1,64}):\s*(.*)$/)
  if (match && isRawToolToken(match[1])) return match[2].trim()
  return segment
}

// Drop raw tool ids ("run_command: deploy", "bash · npm test", bare "run_command")
// from an approval summary so the island never shows a raw tool name to the user.
function waitingLeadLine(summary: string, kind?: string): string {
  const parts = cleanLine(summary)
    .split(/\s+·\s+/)
    .map(part => stripLeadingToolPrefix(part.trim()))
    .filter(part => part !== '' && !isRawToolToken(part))
  const joined = cleanLine(parts.join(' · '), 64)
  if (joined) return joined
  return kind ? cleanLine(genericWaitingText(kind), 64) : ''
}

function startsWithTargetName(leadText: string, targetTitle: string): boolean {
  const title = targetTitle.trim()
  if (!title || !leadText) return false
  if (!leadText.toLowerCase().startsWith(title.toLowerCase())) return false
  const nextChar = leadText.slice(title.length, title.length + 1)
  if (!nextChar) return true
  // For ASCII alphanumeric names (e.g. "Al"), require a word boundary so "Allow deploy"
  // is not misidentified as starting with the Bot's name.
  if (/[A-Za-z0-9]$/.test(title)) return !/[A-Za-z0-9]/.test(nextChar)
  return true
}

function sameChatTarget(
  activeChat: ChatTarget | null | undefined,
  kind: 'bot' | 'room' | 'agent' | 'needs',
  id: string,
): boolean {
  if (!activeChat || !id) return false
  return activeChat.kind === kind && activeChat.id === id
}

function latestFailureOfBot(bot: Bot | undefined, sessionId?: string): { at?: number; turn?: number; code?: string; message?: string } | undefined {
  if (!bot) return undefined
  const part = sessionId ?? bot.sessionId ?? bot.id
  return bot.failures?.[part]
}

interface ActiveEntry {
  tracked: TrackedLiveTarget
  tier: number // 0 = foreground DM/room, 1 = activity/agent, 2 = background task
  detail: string
  stage: WorkStage
  deepLink: string
}

function collectUrgentWaiting(team: TeamState, botById: Map<string, Bot>): PendingItem[] {
  const raw = pendingItemsOf(team).filter(item => item.group === 'decide' || item.group === 'fix')
  const seenTaskIds = new Set(raw.map(item => item.taskId).filter((id): id is string => typeof id === 'string' && id !== ''))
  const extras: PendingItem[] = []
  for (const bot of botById.values()) {
    for (const task of bot.tasks ?? []) {
      if (!task || task.status !== 'waiting_approval' || seenTaskIds.has(task.id)) continue
      extras.push({
        key: `task-approval:${task.id}`,
        kind: 'approval',
        group: 'decide',
        at: validEpochMs(task.updatedAt ?? task.startedAt) ?? 0,
        ref: task.id,
        botId: bot.id,
        ...(task.roomId ? { roomId: task.roomId } : {}),
        sessionId: task.sessionId,
        taskId: task.id,
        summary: cleanLine(task.title) || t('Needs your approval'),
      })
    }
  }
  const combined = [...raw, ...extras]
  combined.sort((a, b) => {
    const groupRank = (g: PendingItem['group']) => (g === 'decide' ? 0 : g === 'fix' ? 1 : 2)
    const gr = groupRank(a.group) - groupRank(b.group)
    if (gr !== 0) return gr
    if (b.at !== a.at) return b.at - a.at
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
  return combined
}

function collectActiveEntries(
  team: TeamState,
  botById: Map<string, Bot>,
  roomById: Map<string, Room>,
  prevTrackedByKey: Map<string, TrackedLiveTarget>,
  hostId: string,
  nowMs: number,
): ActiveEntry[] {
  const entries = new Map<string, ActiveEntry>()
  const botsWorkingInRooms = new Set<string>()
  const turns = team.work?.turns ?? {}

  const addEntry = (entry: ActiveEntry) => {
    const existing = entries.get(entry.tracked.key)
    if (existing === undefined || entry.tier < existing.tier) {
      entries.set(entry.tracked.key, entry)
    }
  }

  // 1. Active group chats (work.rooms)
  for (const [roomId, list] of Object.entries(team.work?.rooms ?? {})) {
    if (!Array.isArray(list) || list.length === 0) continue
    for (const member of list) {
      if (member?.botId) botsWorkingInRooms.add(member.botId)
    }
    const room = roomById.get(roomId)
    const primaryMember = list.find(entry => (entry as { speaking?: boolean }).speaking === true) ?? list[0]
    const speakerBot = primaryMember?.botId ? botById.get(primaryMember.botId) : undefined
    const key = `room:${roomId}`
    const prev = prevTrackedByKey.get(key)
    const sessionId = room?.sessionId ?? roomId
    const memberSince = validEpochMs((primaryMember as { since?: unknown })?.since)
    const turnSince = validEpochMs(turns[sessionId]) ?? validEpochMs(turns[roomId])
    const sinceMs = memberSince ?? turnSince ?? prev?.sinceMs ?? nowMs
    const phrase = workPhrase(primaryMember)
    const detail = speakerBot?.name ? `${speakerBot.name} · ${phrase}` : phrase
    addEntry({
      tier: 0,
      detail,
      stage: workStage(primaryMember),
      deepLink: buildOpenChatUrl({ kind: 'room', id: roomId, ...(hostId ? { hostId } : {}) }),
      tracked: {
        key,
        targetKind: 'room',
        targetId: roomId,
        name: room ? roomTitle(room) : t('a group chat'),
        character: 'room',
        sessionId,
        sinceMs,
        ...(turnSince !== undefined ? { roundSinceMs: turnSince } : (prev?.roundSinceMs !== undefined ? { roundSinceMs: prev.roundSinceMs } : {})),
      },
    })
  }

  // 2. Foreground Bot DMs (work.bots with roomId === undefined)
  for (const [botId, workBot] of Object.entries(team.work?.bots ?? {})) {
    if (!workBot) continue
    if (workBot.roomId !== undefined) {
      botsWorkingInRooms.add(botId)
      continue
    }
    const bot = botById.get(botId)
    const key = `bot:${botId}`
    const prev = prevTrackedByKey.get(key)
    const sessionId = bot?.sessionId ?? botId
    const workSince = validEpochMs((workBot as { since?: unknown }).since)
    const turnSince = validEpochMs(turns[sessionId]) ?? validEpochMs(turns[botId])
    const sinceMs = workSince ?? turnSince ?? prev?.sinceMs ?? nowMs
    const failure = latestFailureOfBot(bot, sessionId)
    addEntry({
      tier: 0,
      detail: workPhrase(workBot),
      stage: workStage(workBot),
      deepLink: buildOpenChatUrl({ kind: 'bot', id: botId, ...(hostId ? { hostId } : {}) }),
      tracked: {
        key,
        targetKind: 'bot',
        targetId: botId,
        name: bot?.name || 'DS Bot',
        character: botCharacter(bot),
        color: botAvatarColor(bot),
        sessionId,
        sinceMs,
        lastTurn: bot?.latestTurn,
        lastFailureAt: validEpochMs(failure?.at) ?? prev?.lastFailureAt,
      },
    })
  }

  // 3. Fallback activity words when work.bots has not populated yet
  for (const [botId, word] of Object.entries(team.activity ?? {})) {
    if (typeof word !== 'string' || !RUNNING_STATES.has(word) || word === 'done') continue
    if (botsWorkingInRooms.has(botId) || entries.has(`bot:${botId}`)) continue
    const bot = botById.get(botId)
    const key = `bot:${botId}`
    const prev = prevTrackedByKey.get(key)
    const sessionId = bot?.sessionId ?? botId
    const sinceMs = validEpochMs(turns[sessionId]) ?? prev?.sinceMs ?? nowMs
    const failure = latestFailureOfBot(bot, sessionId)
    addEntry({
      tier: 1,
      detail: workPhrase(word),
      stage: workStage(word),
      deepLink: buildOpenChatUrl({ kind: 'bot', id: botId, ...(hostId ? { hostId } : {}) }),
      tracked: {
        key,
        targetKind: 'bot',
        targetId: botId,
        name: bot?.name || 'DS Bot',
        character: botCharacter(bot),
        color: botAvatarColor(bot),
        sessionId,
        sinceMs,
        lastTurn: bot?.latestTurn,
        lastFailureAt: validEpochMs(failure?.at) ?? prev?.lastFailureAt,
      },
    })
  }

  // 4. Active DSH Agents (work.agents)
  const agents = Array.isArray(team.agents) ? team.agents : []
  const agentById = new Map(agents.map(agent => [agent.id, agent]))
  for (const [agentId, agentWork] of Object.entries(team.work?.agents ?? {})) {
    if (!agentWork) continue
    const agent = agentById.get(agentId)
    const key = `agent:${agentId}`
    const prev = prevTrackedByKey.get(key)
    const sessionId = agent?.sessions?.at(-1)
    const sinceMs = validEpochMs((agentWork as { since?: unknown }).since)
      ?? (sessionId ? validEpochMs(turns[sessionId]) : undefined)
      ?? prev?.sinceMs
      ?? nowMs
    addEntry({
      tier: 1,
      detail: workPhrase(agentWork as WorkDetail),
      stage: workStage(agentWork as WorkDetail),
      deepLink: buildOpenChatUrl({ kind: 'needs', ...(hostId ? { hostId } : {}) }),
      tracked: {
        key,
        targetKind: 'agent',
        targetId: agentId,
        name: agent?.name || 'DSH Agent',
        character: 'agent',
        sessionId,
        sinceMs,
      },
    })
  }

  // 5. Active background tasks on Bots
  for (const bot of botById.values()) {
    for (const task of bot.tasks ?? []) {
      if (!task || !ACTIVE_BG_TASK_STATUSES.has(task.status)) continue
      if (task.roomId) {
        const roomKey = `room:${task.roomId}`
        if (entries.has(roomKey)) continue
        const room = roomById.get(task.roomId)
        const prev = prevTrackedByKey.get(roomKey)
        const sinceMs = validEpochMs(task.startedAt) ?? prev?.sinceMs ?? nowMs
        addEntry({
          tier: 2,
          detail: cleanLine(task.title) || t('Running background task'),
          stage: 'working',
          deepLink: buildOpenChatUrl({ kind: 'room', id: task.roomId, ...(hostId ? { hostId } : {}) }),
          tracked: {
            key: roomKey,
            targetKind: 'room',
            targetId: task.roomId,
            name: room ? roomTitle(room) : bot.name,
            character: 'room',
            sessionId: task.sessionId,
            sinceMs,
          },
        })
        continue
      }
      const botKey = `bot:${bot.id}`
      if (entries.has(botKey)) continue
      const prev = prevTrackedByKey.get(botKey)
      const sinceMs = validEpochMs(task.startedAt) ?? prev?.sinceMs ?? nowMs
      const failure = latestFailureOfBot(bot, task.sessionId)
      addEntry({
        tier: 2,
        detail: cleanLine(task.title) || t('Running background task'),
        stage: 'working',
        deepLink: buildOpenChatUrl({ kind: 'bot', id: bot.id, ...(hostId ? { hostId } : {}) }),
        tracked: {
          key: botKey,
          targetKind: 'bot',
          targetId: bot.id,
          name: bot.name,
          character: botCharacter(bot),
          color: botAvatarColor(bot),
          sessionId: task.sessionId,
          sinceMs,
          lastTurn: bot.latestTurn,
          lastFailureAt: validEpochMs(failure?.at) ?? prev?.lastFailureAt,
        },
      })
    }
  }

  const collected = [...entries.values()]
  for (const entry of collected) {
    const previous = prevTrackedByKey.get(entry.tracked.key)
    const isNewTurn = entry.tracked.targetKind === 'room'
      ? (previous?.roundSinceMs !== undefined
        && entry.tracked.roundSinceMs !== undefined
        && previous.roundSinceMs !== entry.tracked.roundSinceMs)
      : (previous?.sinceMs !== undefined
        && entry.tracked.sinceMs !== undefined
        && previous.sinceMs !== entry.tracked.sinceMs)
    const previousSteps = isNewTurn ? [] : (previous?.steps ?? [])
    const last = previousSteps[previousSteps.length - 1]
    entry.tracked.stage = entry.stage
    entry.tracked.steps = last === entry.stage ? previousSteps : [...previousSteps, entry.stage].slice(-4)
  }
  return collected
}

function detectFailureForTracked(
  tracked: TrackedLiveTarget,
  team: TeamState,
  botById: Map<string, Bot>,
): { failed: boolean; reason?: string } {
  if (tracked.targetKind === 'bot') {
    const bot = botById.get(tracked.targetId)
    if (!bot) return { failed: false }
    if (bot.blocked != null && bot.blocked.roomId === undefined) {
      return { failed: true, reason: cleanLine(bot.blocked.code) || t('Turn failed') }
    }
    const failure = latestFailureOfBot(bot, tracked.sessionId)
    if (failure !== undefined) {
      const failAt = validEpochMs(failure.at)
      const prevFailAt = tracked.lastFailureAt ?? 0
      const isNewFailureByTime = failAt !== undefined
        && failAt > prevFailAt
        && (tracked.sinceMs === undefined || failAt >= tracked.sinceMs - 5_000)
      const latestTurn = team.botTails?.[bot.id]?.latestTurn ?? bot.latestTurn
      const isUnresolvedTurnFailure = typeof failure.turn === 'number'
        && (tracked.lastTurn === undefined || failure.turn > tracked.lastTurn)
        && !(typeof latestTurn === 'number' && latestTurn > failure.turn)
      if (isNewFailureByTime || isUnresolvedTurnFailure) {
        return { failed: true, reason: cleanLine(failure.message || failure.code) || t('Turn failed') }
      }
    }
    const failedTask = (bot.tasks ?? []).find(task =>
      task
      && task.status === 'failed'
      && (!tracked.sessionId || task.sessionId === tracked.sessionId)
      && (tracked.sinceMs === undefined || (validEpochMs(task.endedAt ?? task.updatedAt) ?? 0) >= tracked.sinceMs - 5_000),
    )
    if (failedTask !== undefined) {
      return { failed: true, reason: cleanLine(failedTask.error || failedTask.title) || t('Turn failed') }
    }
    return { failed: false }
  }
  if (tracked.targetKind === 'room') {
    for (const bot of botById.values()) {
      if (bot.blocked?.roomId === tracked.targetId) {
        return { failed: true, reason: cleanLine(bot.blocked.code) || t('Turn failed') }
      }
    }
  }
  return { failed: false }
}

function buildSettlePayload(
  settle: LiveSettleState,
  opts: { preview: boolean; locale: 'zh' | 'en'; isForeground: boolean },
): LiveActivityPayload {
  return {
    enabled: true,
    active: true,
    kind: settle.kind,
    title: settle.title,
    text: opts.preview ? settle.detailText : settle.publicText,
    publicText: settle.publicText,
    chip: chipFor(settle.kind, opts.locale),
    focusChip: focusChipFor(settle.kind, opts.locale),
    badgeCount: 0,
    accentHex: LIVE_ACCENTS[settle.kind],
    character: settle.character,
    ...(settle.avatarColor ? { avatarColor: settle.avatarColor } : {}),
    preview: opts.preview,
    deepLink: settle.deepLink,
    eventId: settle.eventId,
    locale: opts.locale,
    staleLabel: staleLabelFor(opts.locale),
    isForeground: opts.isForeground,
    stage: settle.kind,
    stageLabel: stageLabelFor(settle.kind),
  }
}

export function reduceLiveActivity(
  team: TeamState | null,
  opts: ReduceLiveActivityOptions,
): ReduceLiveActivityResult {
  const nowMs = opts.nowMs ?? Date.now()
  const locale = opts.locale
  const liveEnabled = opts.prefs.enabled && opts.prefs.liveActivity
  const hostId = (opts.hostId ?? '').trim()
  const withForce = (payload: LiveActivityPayload): LiveActivityPayload => (
    opts.forceRefresh === true ? { ...payload, forceRefresh: true } : payload
  )

  if (!liveEnabled) {
    return {
      payload: withForce({ enabled: false, active: false, locale }),
      nextSnapshot: emptyLiveActivitySnapshot(),
    }
  }

  if (team === null) {
    return {
      payload: withForce({ enabled: true, active: false, locale }),
      nextSnapshot: emptyLiveActivitySnapshot(),
    }
  }

  return withLocale(locale, () => {
    const bots = Array.isArray(team.bots) ? team.bots : []
    const rooms = Array.isArray(team.rooms) ? team.rooms : []
    const botById = new Map(bots.map(bot => [bot.id, bot]))
    const roomById = new Map(rooms.map(room => [room.id, room]))
    const prevTracked = opts.prevSnapshot?.tracked ?? []
    const prevTrackedByKey = new Map(prevTracked.map(item => [item.key, item]))

    const activeEntries = collectActiveEntries(team, botById, roomById, prevTrackedByKey, hostId, nowMs)
    const urgentWaiting = collectUrgentWaiting(team, botById)

    // Priority 1: Urgent waiting (decide / fix items from Inbox or approvals)
    if (urgentWaiting.length > 0) {
      const primary = urgentWaiting[0]
      const totalWaiting = urgentWaiting.length
      const badgeCount = totalWaiting - 1
      const primaryRoom = primary.roomId ? roomById.get(primary.roomId) : undefined
      const primaryBot = primary.botId ? botById.get(primary.botId) : undefined
      const singleTargetTitle = primaryRoom ? roomTitle(primaryRoom) : (primaryBot?.name || 'DS Bot')
      const title = totalWaiting > 1 ? t('Needs you') : singleTargetTitle
      const character = primaryRoom
        ? 'room'
        : botCharacter(primaryBot)
      const publicText = totalWaiting > 1
        ? t('{count} items waiting for you', { count: totalWaiting })
        : genericWaitingText(primary.kind)
      const summary = cleanLine(primary.summary)
      const detailText = totalWaiting > 1
        ? (summary ? `${singleTargetTitle}: ${summary}` : publicText)
        : (summary || publicText)
      const text = opts.prefs.preview ? cleanLine(detailText, 120) : publicText
      const deepLink = totalWaiting > 1 || primary.inboxOnly === true
        ? buildOpenChatUrl({ kind: 'needs', ...(hostId ? { hostId } : {}) })
        : primary.roomId
          ? buildOpenChatUrl({ kind: 'room', id: primary.roomId, ...(hostId ? { hostId } : {}) })
          : primary.botId
            ? buildOpenChatUrl({ kind: 'bot', id: primary.botId, ...(hostId ? { hostId } : {}) })
            : buildOpenChatUrl({ kind: 'needs', ...(hostId ? { hostId } : {}) })
      const sinceMs = validEpochMs(primary.at)
      const avatarColor = primaryRoom ? undefined : botAvatarColor(primaryBot)
      const waitGroups = waitingGroups(urgentWaiting)
      const waitBots = new Set(urgentWaiting.map(item => item.botId ?? item.roomId ?? item.key)).size
      const leadText = opts.prefs.preview ? waitingLeadLine(primary.summary, primary.kind) : ''
      // If the summary already starts with the target name, show it alone instead of "Coder · Coder ...".
      // When previews are disabled, keep leadName empty too so Bot/group names never leak.
      const leadName = opts.prefs.preview && !startsWithTargetName(leadText, singleTargetTitle)
        ? singleTargetTitle
        : ''
      const payload: LiveActivityPayload = {
        enabled: true,
        active: true,
        kind: 'waiting',
        title,
        text,
        publicText,
        chip: chipFor('waiting', locale),
        focusChip: focusChipFor('waiting', locale),
        badgeCount,
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        accentHex: LIVE_ACCENTS.waiting,
        character,
        preview: opts.prefs.preview,
        deepLink,
        eventId: `waiting:${primary.key}:${totalWaiting}`,
        locale,
        staleLabel: staleLabelFor(locale),
        isForeground: opts.isForeground,
        stage: 'waiting',
        stageLabel: genericWaitingText(primary.kind),
        waitGroups,
        waitSuffix: t('waiting for you'),
        waitBotsText: waitBots === 1 ? t('1 Bot') : t('{count} Bots', { count: waitBots }),
        ...(leadName ? { leadName } : {}),
        ...(leadText ? { leadText } : {}),
        ...(avatarColor ? { avatarColor } : {}),
      }
      return {
        payload: withForce(payload),
        nextSnapshot: {
          tracked: activeEntries.map(entry => entry.tracked),
          settle: null,
        },
      }
    }

    // Priority 2: Active running Bots / Rooms / Background tasks
    if (activeEntries.length > 0) {
      activeEntries.sort((a, b) => {
        const aActive = sameChatTarget(opts.activeChat, a.tracked.targetKind, a.tracked.targetId) ? 0 : 1
        const bActive = sameChatTarget(opts.activeChat, b.tracked.targetKind, b.tracked.targetId) ? 0 : 1
        if (aActive !== bActive) return aActive - bActive
        if (a.tier !== b.tier) return a.tier - b.tier
        const sinceDiff = (b.tracked.sinceMs ?? 0) - (a.tracked.sinceMs ?? 0)
        if (sinceDiff !== 0) return sinceDiff
        return a.tracked.key < b.tracked.key ? -1 : a.tracked.key > b.tracked.key ? 1 : 0
      })
      const primary = activeEntries[0]
      const badgeCount = activeEntries.length - 1
      const publicText = badgeCount > 0
        ? t('{count} Bots working', { count: activeEntries.length })
        : t('Working on your request')
      const detail = cleanLine(primary.detail, 120) || publicText
      const text = opts.prefs.preview ? detail : publicText
      const payload: LiveActivityPayload = {
        enabled: true,
        active: true,
        kind: 'running',
        title: primary.tracked.name,
        text,
        publicText,
        chip: chipFor('running', locale),
        focusChip: focusChipFor('running', locale),
        badgeCount,
        ...(primary.tracked.sinceMs !== undefined ? { sinceMs: primary.tracked.sinceMs } : {}),
        accentHex: LIVE_ACCENTS.running,
        character: primary.tracked.character,
        preview: opts.prefs.preview,
        deepLink: primary.deepLink,
        eventId: `running:${primary.tracked.key}:${primary.tracked.sinceMs ?? 0}:${activeEntries.length}`,
        locale,
        staleLabel: staleLabelFor(locale),
        isForeground: opts.isForeground,
        stage: primary.stage,
        stageLabel: stageLabelFor(primary.stage),
        ...(primary.tracked.steps ? { steps: primary.tracked.steps } : {}),
        ...(badgeCount > 0
          ? { othersText: badgeCount === 1 ? t('1 Bot also working') : t('{count} Bots also working', { count: badgeCount }) }
          : {}),
        ...(primary.tracked.color ? { avatarColor: primary.tracked.color } : {}),
      }
      return {
        payload: withForce(payload),
        nextSnapshot: {
          tracked: activeEntries.map(entry => entry.tracked),
          settle: null,
        },
      }
    }

    // Priority 3: Recent settle (running -> done / failed) held for LIVE_SETTLE_MS
    if (prevTracked.length > 0) {
      // When foregrounded, prefer targets outside activeChat so an open chat does not pop a redundant settle card.
      const candidates = opts.isForeground
        ? prevTracked.filter(candidate => !sameChatTarget(opts.activeChat, candidate.targetKind, candidate.targetId))
        : prevTracked
      let chosen: TrackedLiveTarget | undefined
      let chosenFailure: { failed: boolean; reason?: string } = { failed: false }
      if (candidates.length > 0) {
        chosen = candidates[0]
        for (const candidate of candidates) {
          const result = detectFailureForTracked(candidate, team, botById)
          if (result.failed) {
            chosen = candidate
            chosenFailure = result
            break
          }
        }
      } else if (prevTracked.length > 1) {
        for (const candidate of prevTracked) {
          const result = detectFailureForTracked(candidate, team, botById)
          if (result.failed) {
            chosen = candidate
            chosenFailure = result
            break
          }
        }
      }
      if (chosen === undefined) {
        return {
          payload: withForce({ enabled: true, active: false, locale }),
          nextSnapshot: emptyLiveActivitySnapshot(),
        }
      }
      const kind: 'done' | 'failed' = chosenFailure.failed ? 'failed' : 'done'
      const bot = chosen.targetKind === 'bot' ? botById.get(chosen.targetId) : undefined
      const room = chosen.targetKind === 'room' ? roomById.get(chosen.targetId) : undefined
      const title = room ? roomTitle(room) : (bot?.name || chosen.name)
      const publicText = kind === 'failed' ? t('Turn failed') : t('Completed')
      const previewSnippet = kind === 'failed'
        ? (chosenFailure.reason || publicText)
        : (cleanLine(bot?.preview ?? room?.preview, 120) || publicText)
      const targetKind: 'bot' | 'room' | 'needs' = chosen.targetKind === 'room'
        ? 'room'
        : chosen.targetKind === 'bot'
          ? 'bot'
          : 'needs'
      const deepLink = targetKind === 'needs'
        ? buildOpenChatUrl({ kind: 'needs', ...(hostId ? { hostId } : {}) })
        : buildOpenChatUrl({ kind: targetKind, id: chosen.targetId, ...(hostId ? { hostId } : {}) })
      const settle: LiveSettleState = {
        kind,
        targetKey: chosen.key,
        targetKind,
        targetId: chosen.targetId,
        title,
        character: chosen.character,
        ...(chosen.color ? { avatarColor: chosen.color } : {}),
        detailText: previewSnippet,
        publicText,
        deepLink,
        eventId: `${kind}:${chosen.key}:${nowMs}`,
        untilMs: nowMs + LIVE_SETTLE_MS,
      }
      return {
        payload: withForce(buildSettlePayload(settle, {
          preview: opts.prefs.preview,
          locale,
          isForeground: opts.isForeground,
        })),
        nextSnapshot: { tracked: [], settle },
        settleDelayMs: LIVE_SETTLE_MS,
      }
    }

    const prevSettle = opts.prevSnapshot?.settle ?? null
    if (prevSettle !== null) {
      const viewingSettled = opts.isForeground
        && sameChatTarget(opts.activeChat, prevSettle.targetKind, prevSettle.targetId)
      const remaining = prevSettle.untilMs - nowMs
      if (!viewingSettled && remaining > 0) {
        return {
          payload: withForce(buildSettlePayload(prevSettle, {
            preview: opts.prefs.preview,
            locale,
            isForeground: opts.isForeground,
          })),
          nextSnapshot: { tracked: [], settle: prevSettle },
          settleDelayMs: remaining,
        }
      }
    }

    // Priority 4: Idle
    return {
      payload: withForce({ enabled: true, active: false, locale }),
      nextSnapshot: emptyLiveActivitySnapshot(),
    }
  })
}

export function buildLiveActivityPreviewPayload(
  locale: 'zh' | 'en',
  nowMs = Date.now(),
): LiveActivityPayload {
  return withLocale(locale, () => ({
    enabled: true,
    active: true,
    kind: 'running',
    title: 'DS Bot',
    text: t('Previewing Live Activity on this device'),
    publicText: t('Live Activity preview'),
    chip: locale === 'zh' ? '预览中' : 'Preview',
    focusChip: locale === 'zh' ? '预览' : 'Demo',
    badgeCount: 0,
    sinceMs: nowMs,
    accentHex: LIVE_ACCENTS.running,
    character: 'bot',
    preview: true,
    deepLink: buildOpenChatUrl({ kind: 'needs' }),
    eventId: `preview:${nowMs}`,
    locale,
    staleLabel: staleLabelFor(locale),
    isForeground: true,
    forceRefresh: true,
    stage: 'working',
    stageLabel: stageLabelFor('working'),
    steps: ['working'],
  }))
}

export function describeLiveActivityStatus(
  status: LiveActivityStatus | null,
  translate: (key: string, params?: Record<string, string | number>) => string = t,
): LiveActivityStatusDescription {
  if (status === null || status.platform === 'web') {
    return {
      badge: translate('Unavailable'),
      tone: 'muted',
      detail: translate('Live Activities are unavailable on web.'),
    }
  }

  if (status.platform === 'ios') {
    if (status.supported && status.allowed) {
      return {
        badge: translate('Active'),
        tone: 'ok',
        detail: translate('Dynamic Island and Lock Screen Live Activities are enabled.'),
      }
    }
    if (status.supported && !status.allowed) {
      return {
        badge: translate('Off in Settings'),
        tone: 'warn',
        detail: translate('Turn on Live Activities for DS Bot in iOS Settings to show Bot progress on the Dynamic Island and Lock Screen.'),
        actionLabel: translate('Open iOS Settings'),
      }
    }
    return {
      badge: translate('Unavailable'),
      tone: 'muted',
      detail: translate('Requires iOS 16.2 or later with Live Activities support.'),
    }
  }

  // Android multi-vendor capability diagnostics
  if (status.channelBlocked === true) {
    return {
      badge: translate('Channel blocked'),
      tone: 'warn',
      detail: translate('The Live Activity notification channel is disabled or minimized in Android settings. Restore its importance to Default or higher.'),
      actionLabel: translate('Open notification settings'),
    }
  }

  const vendor = (status.vendor || '').toLowerCase()

  if (vendor === 'xiaomi') {
    if (status.backend === 'android16+xiaomi_focus' && status.allowed) {
      return {
        badge: translate('Super Island / Focus'),
        tone: 'ok',
        detail: translate('HyperOS Focus Notification and Android 16 Live Updates are both active.'),
      }
    }
    if (status.backend === 'xiaomi_focus' && status.allowed) {
      return {
        badge: translate('Focus Notification'),
        tone: 'ok',
        detail: translate('Xiaomi HyperOS Focus Notification is active.'),
      }
    }
    if (status.backend === 'android16' && status.allowed) {
      return {
        badge: translate('Live Updates'),
        tone: 'ok',
        detail: translate('Android 16 Live Updates are active on HyperOS.'),
      }
    }
    if ((status.focusProtocol ?? 0) >= 1 && status.focusAllowed === false && !status.allowed) {
      return {
        badge: translate('Needs permission'),
        tone: 'warn',
        detail: translate('Enable Focus Notifications (or Live Updates on HyperOS 3.1+) for DS Bot in system settings. China HyperOS builds may restrict third-party Focus APIs unless Android 16 Live Updates are enabled.'),
        actionLabel: translate('Open system settings'),
      }
    }
    if (status.supported && !status.allowed) {
      return {
        badge: translate('Turn on in Settings'),
        tone: 'warn',
        detail: translate('Enable Focus Notifications (or Live Updates on HyperOS 3.1+) for DS Bot in system settings. China HyperOS builds may restrict third-party Focus APIs unless Android 16 Live Updates are enabled.'),
        actionLabel: translate('Open system settings'),
      }
    }
    return {
      badge: translate('Standard ongoing'),
      tone: 'muted',
      detail: translate('This HyperOS build does not expose Focus Notification or Android 16 Live Updates to third-party apps; Bot status falls back to a standard ongoing notification.'),
    }
  }

  if (vendor === 'oppo') {
    if (status.allowed) {
      return {
        badge: translate('Fluid Cloud'),
        tone: 'ok',
        detail: translate('ColorOS / OxygenOS 16 Fluid Cloud Live Updates are active.'),
      }
    }
    if (status.supported) {
      return {
        badge: translate('Turn on in Settings'),
        tone: 'warn',
        detail: translate('Enable Live Updates / Fluid Cloud for DS Bot in system notification settings (ColorOS 16+).'),
        actionLabel: translate('Open Live Updates settings'),
      }
    }
    return {
      badge: translate('Standard ongoing'),
      tone: 'muted',
      detail: translate('Fluid Cloud for third-party apps requires ColorOS / OxygenOS / Realme UI 16 (Android 16). Earlier builds show a standard ongoing notification.'),
    }
  }

  if (vendor === 'honor') {
    if (status.allowed) {
      return {
        badge: translate('Magic Capsule'),
        tone: 'ok',
        detail: translate('Honor MagicOS 10 Live Capsule (Android 16 Live Updates) is active.'),
      }
    }
    if (status.supported) {
      return {
        badge: translate('Turn on in Settings'),
        tone: 'warn',
        detail: translate('Enable Live Updates for DS Bot in MagicOS notification settings.'),
        actionLabel: translate('Open Live Updates settings'),
      }
    }
    return {
      badge: translate('Standard ongoing'),
      tone: 'muted',
      detail: translate('Magic Capsule for third-party apps requires MagicOS 10 (Android 16). Earlier builds show a standard ongoing notification.'),
    }
  }

  if (vendor === 'samsung') {
    if (status.allowed) {
      return {
        badge: translate('Now Bar'),
        tone: 'ok',
        detail: translate('Samsung One UI 8+ Now Bar Live Updates are active.'),
      }
    }
    if (status.supported) {
      return {
        badge: translate('Turn on in Settings'),
        tone: 'warn',
        detail: translate('Enable Live notifications for DS Bot in Samsung Settings (on early One UI 8 builds, also check Developer Options → Live notifications for all apps).'),
        actionLabel: translate('Open Live Updates settings'),
      }
    }
    return {
      badge: translate('Standard ongoing'),
      tone: 'muted',
      detail: translate('Now Bar for third-party apps requires One UI 8 (Android 16) or later.'),
    }
  }

  if (vendor === 'vivo') {
    if (status.allowed) {
      return {
        badge: translate('Origin Island'),
        tone: 'ok',
        detail: translate('Android 16 Live Updates are active on OriginOS.'),
      }
    }
    if (status.supported) {
      return {
        badge: translate('Restricted by ROM'),
        tone: 'warn',
        detail: translate('OriginOS on this device currently blocks third-party Live Updates. Check system notification settings, or use standard ongoing notifications.'),
        actionLabel: translate('Open notification settings'),
      }
    }
    return {
      badge: translate('Standard ongoing'),
      tone: 'muted',
      detail: translate('Atomic Island on older or China OriginOS builds restricts third-party apps; Bot status shows as a standard ongoing notification.'),
    }
  }

  // Pixel / AOSP / Meizu / other Android vendors
  if (status.allowed) {
    return {
      badge: translate('Live Updates'),
      tone: 'ok',
      detail: translate('Android 16 Live Updates status-bar chip is active.'),
    }
  }
  if (status.supported) {
    return {
      badge: translate('Turn on in Settings'),
      tone: 'warn',
      detail: translate('Allow Live Updates for DS Bot in Android notification settings.'),
      actionLabel: translate('Open Live Updates settings'),
    }
  }
  return {
    badge: translate('Standard ongoing'),
    tone: 'muted',
    detail: translate('Live status-bar chips require Android 16 or a supported vendor ROM. Bot progress shows as a standard ongoing notification.'),
  }
}
