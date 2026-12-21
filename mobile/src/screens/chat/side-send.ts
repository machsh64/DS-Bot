// What sending from the Side screen does. Only a screen with no side chat open
// starts a new one; an open chat that has not reached the list yet waits, and one
// that was closed or deleted refuses, so the draft is never sent somewhere else.

export interface SideChatLike { chatId?: string; id?: string }

export const sideChatIdOf = (chat: SideChatLike): string => chat.chatId ?? chat.id ?? ''

export type SideSendPlan =
  | { kind: 'new' }
  | { kind: 'ask'; chatId: string }
  | { kind: 'loading' }
  | { kind: 'gone' }

export function sideSendPlan({ openId, chats, gone }: {
  openId: string | null
  chats: readonly SideChatLike[]
  gone: boolean
}): SideSendPlan {
  if (openId === null) return { kind: 'new' }
  if (chats.some(chat => sideChatIdOf(chat) === openId)) return { kind: 'ask', chatId: openId }
  return gone ? { kind: 'gone' } : { kind: 'loading' }
}

// Missing is "gone" only with evidence: the chat was in the list before, or a full
// state asked for after it was opened (the host makes a chat before it returns
// its id) still lacks it. A list that simply has not caught up is not evidence.
export function sideChatGone({ openId, chats, seen, botId, fresh }: {
  openId: string | null
  chats: readonly SideChatLike[]
  seen: ReadonlySet<string>
  botId: string
  fresh?: unknown
}): boolean {
  if (openId === null || chats.some(chat => sideChatIdOf(chat) === openId)) return false
  if (seen.has(openId)) return true
  const sideChats = (fresh as { sideChats?: unknown } | null | undefined)?.sideChats
  if (sideChats === null || typeof sideChats !== 'object') return false
  const list = (sideChats as Record<string, unknown>)[botId]
  return !(Array.isArray(list) && list.some(chat => chat !== null && typeof chat === 'object' && sideChatIdOf(chat as SideChatLike) === openId))
}
