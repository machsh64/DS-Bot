import { literalSpans, mentionSpans } from '../../../../ds-bot/src/shared/mentions.js'
import type { Bot, CapabilityItem, Room } from '../../connection.ts'

export const ROOM_ALL_WORDS = ['all', 'everyone', '所有人', '全体'] as const

const TRAILING_ASCII_TOKEN_CHAR = /[A-Za-z0-9_-]/

function insideMentionLiteral(text: string, start: number, end = start + 1): boolean {
  if (start < 0 || start >= text.length) return false
  const rangeEnd = Math.max(start + 1, end)
  const spans = literalSpans(text) as Array<{ start: number; end: number }>
  return spans.some(span => start < span.end && span.start < rangeEnd)
}

export interface ComposerTrigger {
  kind: 'mention' | 'command'
  start: number
  end: number
  query: string
}

export interface MentionPickerItem {
  key: string
  kind: 'mention'
  bot?: Bot
  everyone?: boolean
  label: string
  description: string
  insertText: string
}

export interface SlashPickerItem {
  key: string
  kind: 'command'
  command: string
  label: string
  description: string
  insertText: string
  badge?: string
  aliases?: string[]
}

export type ComposerPickerItem = MentionPickerItem | SlashPickerItem

export type LocalSlashAction =
  | { kind: 'side'; text: string }
  | { kind: 'error'; message: string }
  | { kind: 'schedules' }
  | { kind: 'details' }
  | { kind: 'memory' }

export function mentionCandidates({
  chatKind,
  bot,
  room,
  bots,
}: {
  chatKind: 'bot' | 'room' | 'agent'
  bot?: Bot
  room?: Room
  bots: Bot[]
}): Bot[] {
  if (chatKind === 'agent') return []
  const byId = new Map(bots.map(entry => [entry.id, entry]))
  if (chatKind === 'room' && room !== undefined) {
    return (room.members ?? []).map(id => byId.get(id)).filter((entry): entry is Bot => entry !== undefined)
  }
  if (chatKind === 'bot' && bot !== undefined) {
    return bots.filter(entry => entry.id !== bot.id && entry.hidden !== true)
  }
  return []
}

export function activeComposerTrigger(
  text: string,
  caret?: number,
  options?: { mentionBots?: readonly Pick<Bot, 'name'>[] },
): ComposerTrigger | null {
  if (typeof text !== 'string') return null
  const pos = typeof caret === 'number' && Number.isInteger(caret)
    ? Math.max(0, Math.min(caret, text.length))
    : text.length
  const before = text.slice(0, pos)

  if (before.startsWith('/')) {
    const query = before.slice(1)
    if (!/\s/.test(query)) {
      let end = pos
      while (end < text.length && TRAILING_ASCII_TOKEN_CHAR.test(text[end])) end += 1
      return { kind: 'command', start: 0, end, query }
    }
  }

  const mentionBots = options?.mentionBots
  if (mentionBots !== undefined && mentionBots.length > 0 && text.includes('@')) {
    // Reuse the host's longest-match mention parser so editing inside an existing
    // multi-word mention (e.g. `@Alice Smith`) replaces its full span instead of
    // leaving trailing words behind that still invoke the longer-named Bot.
    const spans = mentionSpans(text, mentionBots as Bot[]) as Array<{ start: number; end: number }>
    for (const span of spans) {
      if (pos <= span.start || pos > span.end) continue
      if (insideMentionLiteral(text, span.start, span.end)) continue
      const charBefore = span.start === 0 ? '' : text[span.start - 1]
      if (span.start > 0 && !/\s/.test(charBefore)) continue
      // Exactly the host span, never more: the host accepts a mention even when CJK
      // prose follows it directly (`@小王请检查…`), and that prose stays the user's
      // even when it happens to spell the start of a longer Bot name (`小王请示`).
      return { kind: 'mention', start: span.start, end: span.end, query: text.slice(span.start + 1, pos) }
    }
  }

  const at = before.lastIndexOf('@')
  if (at >= 0) {
    if (insideMentionLiteral(text, at, Math.max(at + 1, pos))) return null
    const charBefore = at === 0 ? '' : before[at - 1]
    if (at === 0 || /\s/.test(charBefore)) {
      const query = before.slice(at + 1)
      // When the Bot list is known and the host parser did not recognize a full mention
      // span covering `pos`, keep `end` at `pos`: `applyMentionInsert` extends through
      // trailing ASCII chars only if they match the actually picked Bot, so unrelated
      // prose (`@re|view` + Reese, `@|please`, `@小王请|检查`) is never deleted.
      const fallbackEnd = () => {
        if (mentionBots !== undefined) return pos
        let end = pos
        while (end < text.length && TRAILING_ASCII_TOKEN_CHAR.test(text[end])) end += 1
        return end
      }
      if (!/[\s@]/.test(query)) {
        return { kind: 'mention', start: at, end: fallbackEnd(), query }
      }
      if (
        mentionBots !== undefined
        && mentionBots.length > 0
        && !query.includes('@')
        && !/[\r\n]/.test(query)
        && !/\s$/.test(query)
      ) {
        const lowerQuery = query.toLowerCase()
        if (mentionBots.some(entry => entry.name.toLowerCase().startsWith(lowerQuery))) {
          return { kind: 'mention', start: at, end: fallbackEnd(), query }
        }
      }
    }
  }

  return null
}

export function applyTriggerText(
  text: string,
  trigger: Pick<ComposerTrigger, 'start' | 'end'>,
  replacement: string,
): { text: string; caret: number } {
  const start = Math.max(0, Math.min(trigger.start, text.length))
  const end = Math.max(start, Math.min(trigger.end, text.length))
  const needsTrim = replacement.endsWith(' ') && text[end] === ' '
  const after = needsTrim ? text.slice(end + 1) : text.slice(end)
  const next = text.slice(0, start) + replacement + after
  return { text: next, caret: start + replacement.length }
}

/**
 * Applies a picked mention candidate without ever deleting the user's words. The
 * plain splice collapses the pick's trailing space into an existing one; if the
 * host would then read the pick plus the following words as a longer Bot name
 * (`@Ali Smith` → `@Alice Smith`), the original space is kept instead, and more
 * spaces are added only while the host still joins them. The host matches a
 * multi-word name with single spaces, so `@Alice  Smith` calls Alice and keeps
 * "Smith" as text.
 */
export function applyMentionInsert(
  text: string,
  trigger: Pick<ComposerTrigger, 'start' | 'end'>,
  insertText: string,
  mentionBots?: readonly Pick<Bot, 'name'>[],
): { text: string; caret: number } {
  const start = Math.max(0, Math.min(trigger.start, text.length))
  let end = Math.max(start, Math.min(trigger.end, text.length))
  if (insideMentionLiteral(text, start, Math.max(start + 1, end))) return { text, caret: end }
  const pickedName = insertText.trimEnd().replace(/^@/, '').toLowerCase()
  if (pickedName !== '' && end > start + 1 && end < text.length && TRAILING_ASCII_TOKEN_CHAR.test(text[end])) {
    let ext = end
    while (ext < text.length && TRAILING_ASCII_TOKEN_CHAR.test(text[ext])) ext += 1
    const fullToken = text.slice(start + 1, ext).toLowerCase()
    const matchesPick = pickedName.includes(fullToken)
      || ((ROOM_ALL_WORDS as readonly string[]).includes(pickedName)
        && (ROOM_ALL_WORDS as readonly string[]).some(word => word.includes(fullToken)))
    if (matchesPick) end = ext
  }
  const collapsed = applyTriggerText(text, { start, end }, insertText)
  const bots = (mentionBots ?? []) as Bot[]
  if (bots.length === 0) return collapsed
  const nameEnd = start + insertText.trimEnd().length
  const expectHostSpan = pickedName !== '' && (
    (ROOM_ALL_WORDS as readonly string[]).includes(pickedName)
    || bots.some(entry => entry.name.toLowerCase() === pickedName)
  )
  const resolvesToPick = (value: string) => {
    const span = (mentionSpans(value, bots) as Array<{ start: number; end: number }>).find(entry => entry.start === start)
    if (span === undefined) return !expectHostSpan
    return span.end <= nameEnd
  }
  if (resolvesToPick(collapsed.text)) return collapsed
  const head = text.slice(0, start) + insertText
  const tail = text.slice(end)
  const caret = start + insertText.length
  const longestName = bots.reduce((max, entry) => Math.max(max, entry.name?.length ?? 0), 0)
  let separator = ''
  for (let i = 0; i <= longestName; i += 1) {
    const candidate = head + separator + tail
    if (resolvesToPick(candidate)) return { text: candidate, caret }
    separator += ' '
  }
  return { text: head + tail, caret }
}

/**
 * React Native fires `onChangeText` before `onSelectionChange` on Android.
 * Estimating the caret synchronously from the edit diff lets the picker open
 * on the first `@` or `/` keystroke instead of lagging behind by one event.
 */
export function estimateCaretAfterEdit(prevText: string, nextText: string, prevCaret: number): number {
  const clampedPrev = Math.max(0, Math.min(prevCaret, prevText.length))
  if (clampedPrev === prevText.length && nextText.startsWith(prevText)) return nextText.length
  let prefix = 0
  const maxPrefix = Math.min(prevText.length, nextText.length)
  while (prefix < maxPrefix && prevText[prefix] === nextText[prefix]) prefix += 1
  let suffix = 0
  const maxSuffix = Math.min(prevText.length - prefix, nextText.length - prefix)
  while (
    suffix < maxSuffix
    && prevText[prevText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return nextText.length - suffix
}

export function buildMentionItems({
  chatKind,
  bot,
  room,
  bots,
  query,
  everyoneLabel,
  membersLabel,
}: {
  chatKind: 'bot' | 'room' | 'agent'
  bot?: Bot
  room?: Room
  bots: Bot[]
  query: string
  everyoneLabel: string
  membersLabel: (count: number) => string
}): MentionPickerItem[] {
  if (chatKind === 'agent') return []
  const needle = query.trim().toLowerCase()
  const candidates = mentionCandidates({ chatKind, bot, room, bots })

  const matchedBots: Array<{ item: MentionPickerItem; rank: number }> = []
  for (const entry of candidates) {
    const lower = entry.name.toLowerCase()
    if (!lower.includes(needle)) continue
    const rank = needle === '' ? 0 : lower === needle ? 0 : lower.startsWith(needle) ? 2 : 4
    matchedBots.push({
      rank,
      item: {
        key: `bot:${entry.id}`,
        kind: 'mention',
        bot: entry,
        label: entry.name,
        description: entry.role ?? '',
        insertText: `@${entry.name} `,
      },
    })
  }

  let everyoneEntry: { item: MentionPickerItem; rank: number } | null = null
  if (chatKind === 'room' && room !== undefined && candidates.length > 1) {
    const words = [everyoneLabel, ...ROOM_ALL_WORDS].map(word => word.toLowerCase())
    if (words.some(word => word.startsWith(needle))) {
      const everyoneText = ROOM_ALL_WORDS.includes(everyoneLabel.toLowerCase() as (typeof ROOM_ALL_WORDS)[number])
        ? `@${everyoneLabel} `
        : '@everyone '
      const rank = needle === '' ? 5 : words.includes(needle) ? 1 : 3
      everyoneEntry = {
        rank,
        item: {
          key: 'everyone',
          kind: 'mention',
          everyone: true,
          label: everyoneLabel,
          description: membersLabel(candidates.length),
          insertText: everyoneText,
        },
      }
    }
  }

  const ranked = everyoneEntry !== null ? [...matchedBots, everyoneEntry] : matchedBots
  if (needle !== '') ranked.sort((a, b) => a.rank - b.rank)
  return ranked.map(entry => entry.item)
}

function enabledApprovedSkillNames({
  chatKind,
  bot,
  room,
  bots,
  capabilities = [],
}: {
  chatKind: 'bot' | 'room' | 'agent'
  bot?: Bot
  room?: Room
  bots?: Bot[]
  capabilities?: CapabilityItem[]
}): Set<string> {
  const result = new Set<string>()
  if (chatKind !== 'bot' && chatKind !== 'room') return result

  const capByName = new Map(capabilities.map(entry => [entry.name, entry]))
  const expandNames = (roots: readonly string[], into: Set<string>) => {
    const seen = new Set<string>()
    const stack = [...roots]
    while (stack.length > 0) {
      const name = stack.pop()!
      if (seen.has(name)) continue
      seen.add(name)
      into.add(name)
      const entry = capByName.get(name)
      if (entry?.kind === 'pack' && Array.isArray(entry.items)) {
        for (const child of entry.items) stack.push(child)
      }
    }
  }

  const enabledNames = new Set<string>()
  if (chatKind === 'bot' && bot !== undefined) {
    expandNames(Array.isArray(bot.capabilities) ? bot.capabilities : [], enabledNames)
  } else if (chatKind === 'room' && room !== undefined && Array.isArray(bots)) {
    const byId = new Map(bots.map(entry => [entry.id, entry]))
    for (const memberId of room.members ?? []) {
      const member = byId.get(memberId)
      if (member !== undefined) {
        expandNames(Array.isArray(member.capabilities) ? member.capabilities : [], enabledNames)
      }
    }
  }

  for (const cap of capabilities) {
    if (cap.kind !== 'skill' || !cap.name) continue
    if (cap.approved === false || cap.status === 'needs-approval') continue
    if (enabledNames.has(cap.name)) result.add(cap.name.toLowerCase())
  }
  return result
}

export function buildSlashItems({
  chatKind,
  bot,
  room,
  bots,
  capabilities = [],
  canSide = false,
  canSchedules = false,
  canDetails = false,
  canMemory = false,
  query,
  labels,
}: {
  chatKind: 'bot' | 'room' | 'agent'
  bot?: Bot
  room?: Room
  bots?: Bot[]
  capabilities?: CapabilityItem[]
  canSide?: boolean
  canSchedules?: boolean
  canDetails?: boolean
  canMemory?: boolean
  query: string
  labels: {
    sideLabel: string
    sideDesc: string
    scheduleLabel: string
    scheduleDesc: string
    detailsLabel: string
    detailsDesc: string
    memoryLabel: string
    memoryDesc: string
    skillBadge: string
  }
}): SlashPickerItem[] {
  const all: SlashPickerItem[] = []

  if (chatKind === 'bot' && canSide) {
    all.push({
      key: 'cmd:side',
      kind: 'command',
      command: '/side',
      label: labels.sideLabel,
      description: labels.sideDesc,
      insertText: '/side ',
      aliases: ['side'],
    })
  }

  if (chatKind === 'bot' && canSchedules) {
    all.push({
      key: 'cmd:scheduled-task',
      kind: 'command',
      command: '/scheduled-task',
      label: labels.scheduleLabel,
      description: labels.scheduleDesc,
      insertText: '/scheduled-task ',
      aliases: ['schedule', 'scheduled-task', 'cron'],
    })
  }

  if ((chatKind === 'bot' || chatKind === 'room') && canDetails) {
    all.push({
      key: 'cmd:details',
      kind: 'command',
      command: '/details',
      label: labels.detailsLabel,
      description: labels.detailsDesc,
      insertText: '/details ',
      aliases: ['details', 'info'],
    })
  }

  if ((chatKind === 'bot' || chatKind === 'room') && canMemory) {
    all.push({
      key: 'cmd:memory',
      kind: 'command',
      command: '/memory',
      label: labels.memoryLabel,
      description: labels.memoryDesc,
      insertText: '/memory ',
      aliases: ['memory'],
    })
  }

  // Include approved skills available to the active Bot or group members.
  // Plain DSH Agent chats do not load Bot capabilities on the host, so skip skills there.
  if (chatKind === 'bot' || chatKind === 'room') {
    const enabledSkills = enabledApprovedSkillNames({ chatKind, bot, room, bots, capabilities })
    const seenCommands = new Set(all.map(item => item.command.toLowerCase()))
    for (const cap of capabilities) {
      if (cap.kind !== 'skill' || !cap.name) continue
      if (!enabledSkills.has(cap.name.toLowerCase())) continue
      const command = `/${cap.name}`
      if (seenCommands.has(command.toLowerCase())) continue
      seenCommands.add(command.toLowerCase())
      all.push({
        key: `skill:${cap.name}`,
        kind: 'command',
        command,
        label: cap.name,
        description: cap.description ?? '',
        insertText: `${command} `,
        badge: labels.skillBadge,
      })
    }
  }

  const needle = query.trim().toLowerCase()
  if (needle === '') return all
  // Enter takes the top row, so an exact primary command name outranks an alias
  // (`/cron` skill before `/scheduled-task` alias `cron`), and name matches outrank
  // description matches (`/ask` before `/side` "Ask without interrupting").
  const rankOf = (item: SlashPickerItem): number => {
    const primary = item.command.slice(1).toLowerCase()
    const aliases = (item.aliases ?? []).map(name => name.toLowerCase())
    if (primary === needle) return 0
    if (aliases.some(name => name === needle)) return 1
    if (primary.startsWith(needle)) return 2
    if (aliases.some(name => name.startsWith(needle))) return 3
    if (primary.includes(needle) || aliases.some(name => name.includes(needle))) return 4
    if (item.label.toLowerCase().includes(needle)) return 5
    if (item.description.toLowerCase().includes(needle)) return 6
    return -1
  }
  return all
    .map(item => ({ item, rank: rankOf(item) }))
    .filter(entry => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank)
    .map(entry => entry.item)
}

/** One trigger token (its kind and where it starts), so Escape can close just that picker. */
export function composerTriggerKey(trigger: ComposerTrigger | null): string | null {
  return trigger === null ? null : `${trigger.kind}:${trigger.start}`
}

export function parseLocalSlashSubmit(
  rawText: string,
  {
    chatKind,
    bot,
    room,
    bots,
    capabilities,
    hasAttachments,
    canSide,
    canSchedules,
    canDetails,
    canMemory,
    errors,
  }: {
    chatKind: 'bot' | 'room' | 'agent'
    bot?: Bot
    room?: Room
    bots?: Bot[]
    capabilities?: CapabilityItem[]
    hasAttachments: boolean
    canSide: boolean
    canSchedules: boolean
    canDetails: boolean
    canMemory: boolean
    errors: {
      sidePrivateOnly: string
      sideNoAttachments: string
      sideNeedsQuestion: string
      commandUnavailable: (command: string) => string
      commandNoAttachments: (command: string) => string
      commandNoArgs: (command: string) => string
    }
  },
): LocalSlashAction | null {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('/')) return null
  // A Classic Agent chat sends every slash line as typed, `/side` included, the same
  // as the desktop (side-model.js: a non-Bot surface returns before any refusal).
  if (chatKind === 'agent') return null

  const enabledSkills = enabledApprovedSkillNames({ chatKind, bot, room, bots, capabilities })

  const sideMatch = trimmed.match(/^\/side(?:\s+([\s\S]*))?$/i)
  if (sideMatch !== null) {
    if (chatKind !== 'bot' || !canSide) {
      if (enabledSkills.has('side')) return null
      return { kind: 'error', message: errors.sidePrivateOnly }
    }
    if (hasAttachments) return { kind: 'error', message: errors.sideNoAttachments }
    const question = (sideMatch[1] ?? '').trim()
    if (question === '') return { kind: 'error', message: errors.sideNeedsQuestion }
    return { kind: 'side', text: question }
  }

  const localMatch = trimmed.match(/^\/(scheduled-task|details|memory)(?:\s+([\s\S]*))?$/i)
  if (localMatch === null) return null

  const cmd = localMatch[1].toLowerCase() as 'scheduled-task' | 'details' | 'memory'
  const slashCmd = `/${cmd}`
  const available = cmd === 'scheduled-task'
    ? chatKind === 'bot' && canSchedules
    : cmd === 'details'
      ? (chatKind === 'bot' || chatKind === 'room') && canDetails
      : (chatKind === 'bot' || chatKind === 'room') && canMemory
  if (!available) {
    if (enabledSkills.has(cmd)) return null
    return { kind: 'error', message: errors.commandUnavailable(slashCmd) }
  }
  if (hasAttachments) return { kind: 'error', message: errors.commandNoAttachments(slashCmd) }
  if ((localMatch[2] ?? '').trim() !== '') return { kind: 'error', message: errors.commandNoArgs(slashCmd) }
  if (cmd === 'scheduled-task') return { kind: 'schedules' }
  if (cmd === 'details') return { kind: 'details' }
  return { kind: 'memory' }
}

/**
 * Reconciles the composer draft after an async local slash action (like `/side`) resolves:
 * only clears the live input if untouched since submit, and cleans up the persisted draft
 * cache (notifying any remounted composer for the same chatKey) if untouched after unmount.
 */
export function reconcileSubmittedSlashDraft({
  mounted,
  submitted,
  submittedVersion,
  currentText,
  currentVersion,
  storedDraft,
  storedVersion,
  clearMounted,
  clearStored,
}: {
  mounted: boolean
  submitted: string
  submittedVersion?: number
  currentText: string
  currentVersion?: number
  storedDraft: string
  storedVersion?: number
  clearMounted: () => void
  clearStored: () => void
}): 'cleared-mounted' | 'cleared-stored' | 'kept' {
  if (mounted) {
    const versionMatches = submittedVersion === undefined || currentVersion === submittedVersion
    if (currentText === submitted && versionMatches) {
      clearMounted()
      return 'cleared-mounted'
    }
    return 'kept'
  }
  const versionMatches = submittedVersion === undefined || storedVersion === submittedVersion
  if (storedDraft === submitted && versionMatches) {
    clearStored()
    return 'cleared-stored'
  }
  return 'kept'
}

export function shouldOpenSideAfterSubmit({
  mounted,
  focused,
  activeKey,
  latestKey,
}: {
  mounted: boolean
  focused: boolean
  activeKey: string
  latestKey: string
}): boolean {
  return mounted && focused && latestKey === activeKey
}
