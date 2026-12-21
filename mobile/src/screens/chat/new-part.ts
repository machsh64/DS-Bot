import { parseNewPartLine } from '../../../../ds-bot/src/shared/new-part-syntax.js'

export type NewPartCommand =
  | { kind: 'none' }
  | { kind: 'refuse'; message: string }
  | { kind: 'run' }

export const NEW_PART_ATTACHMENT_REFUSAL = '/new-part does not take attachments.'
export const NEW_PART_ARGS_REFUSAL = 'Use /new-part with no arguments in a direct chat.'
export const NEW_PART_BROWSER_REFUSAL = 'Not available from a browser. Use the phone app or the computer.'
export const NEW_PART_GROUP_REFUSAL = 'Start a new part in a group chat from the computer.'

// A command line never reaches a group as a message: groups are refused (draft kept)
// until the phone can run `group-new-part`. DSH Agent chats pass it through to DSH.
export function newPartCommand(text: string, { chat, attachments, allowed }: { chat: 'bot' | 'group' | 'agent'; attachments: number; allowed: boolean }): NewPartCommand {
  if (chat === 'agent') return { kind: 'none' }
  const parsed = parseNewPartLine(text)
  if (parsed === null) return { kind: 'none' }
  if (chat === 'group') return { kind: 'refuse', message: NEW_PART_GROUP_REFUSAL }
  if (attachments > 0) return { kind: 'refuse', message: NEW_PART_ATTACHMENT_REFUSAL }
  if (!parsed.bare) return { kind: 'refuse', message: NEW_PART_ARGS_REFUSAL }
  if (!allowed) return { kind: 'refuse', message: NEW_PART_BROWSER_REFUSAL }
  return { kind: 'run' }
}

// The page on screen is an earlier part once the Bot has moved on and archived it.
export function pageArchived(shown: string | undefined, current: string | undefined, parts: readonly string[] | undefined): boolean {
  return shown !== undefined && current !== undefined && shown !== current && (parts ?? []).includes(shown)
}

// Where a new message goes: a part this chat just started wins until the page shows it
// (unless the Bot has already archived it and moved further ahead), the Bot's current part
// wins over an archived page, and otherwise the page on screen (team state may lag it).
export function sendPart({ started, shown, current, parts, fallback }: { started?: string; shown?: string; current?: string; parts?: readonly string[]; fallback: string }): string {
  if (started !== undefined && !pageArchived(started, current, parts)) return started
  if (pageArchived(shown, current, parts)) return current!
  return fallback
}
