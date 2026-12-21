import type { TeamState } from '../connection.ts'

// Demo stand-ins for the host's side-chat endpoints (ds-bot/src/host/side.js),
// matching the host's `recent: true` reuse/create logic and `{ chatId, entryId }` shape.

export interface DemoSideEntry {
  id: string
  question?: string
  answer?: string
  status?: string
  failure?: string
}

export interface DemoSideChat {
  chatId: string
  id?: string
  updatedAt?: number
  entries?: DemoSideEntry[]
}

const DEFAULT_DEMO_ANSWER = '从目前的进展看：这一步还卡在迁移脚本上，其余都在轨。'

const sideIdOf = (chat: DemoSideChat): string => chat.chatId ?? chat.id ?? ''
const isAnswering = (chat: DemoSideChat): boolean => (chat.entries ?? []).some(entry => entry.status === 'answering')

function resolveSideBotId(state: TeamState, sessionId: unknown): string | undefined {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (raw === '') return undefined
  const bots = state.bots ?? []
  const bySessionOrId = bots.find(bot =>
    bot.sessionId === raw
    || bot.id === raw
    || (bot.parts ?? []).includes(raw)
    || bot.id === raw.split(':')[0],
  )
  return bySessionOrId?.id
}

function findChatAcrossBots(state: TeamState, chatId: string): DemoSideChat | undefined {
  for (const list of Object.values(state.sideChats ?? {})) {
    const match = list.find(chat => sideIdOf(chat) === chatId)
    if (match !== undefined) return match
  }
  return undefined
}

export function demoSideNew(
  state: TeamState,
  body: Record<string, unknown>,
  {
    now = () => Date.now(),
    nextChatId = () => `sc-${Math.random().toString(36).slice(2, 8)}`,
  }: { now?: () => number; nextChatId?: () => string } = {},
): { chatId: string } {
  const botId = resolveSideBotId(state, body.sessionId)
  if (botId === undefined) {
    throw Object.assign(new Error("Side chat is only available in a Bot's private chat."), { code: 'bot/invalid' })
  }
  const chatId = nextChatId()
  ;((state.sideChats ??= {})[botId] ??= []).push({ chatId, updatedAt: now(), entries: [] })
  return { chatId }
}

export function demoSideAsk(
  state: TeamState,
  body: Record<string, unknown>,
  {
    now = () => Date.now(),
    nextChatId = () => `sc-${Math.random().toString(36).slice(2, 8)}`,
    nextEntryId = () => `se-${Math.random().toString(36).slice(2, 8)}`,
  }: { now?: () => number; nextChatId?: () => string; nextEntryId?: () => string } = {},
): { chatId: string; entryId: string } {
  const question = typeof body.text === 'string' ? body.text : ''
  if (question.trim() === '') {
    throw Object.assign(new Error('Write a question.'), { code: 'bot/invalid' })
  }

  const requestedChatId = typeof body.chatId === 'string' && body.chatId !== '' ? body.chatId : undefined
  const botId = resolveSideBotId(state, body.sessionId)
  let chat: DemoSideChat | undefined

  if (requestedChatId !== undefined) {
    const list = botId !== undefined ? (state.sideChats?.[botId] ?? []) : undefined
    chat = list !== undefined
      ? list.find(item => sideIdOf(item) === requestedChatId)
      : findChatAcrossBots(state, requestedChatId)
    if (chat === undefined) {
      throw Object.assign(new Error('This side chat was closed.'), { code: 'bot/not-found' })
    }
    if (isAnswering(chat)) {
      throw Object.assign(new Error('Wait for the current side answer to finish.'), { code: 'bot/invalid' })
    }
  } else {
    if (botId === undefined) {
      throw Object.assign(new Error("Side chat is only available in a Bot's private chat."), { code: 'bot/invalid' })
    }
    const list = ((state.sideChats ??= {})[botId] ??= [])
    if (body.recent === true) {
      // Reuse the freshest side chat for this Bot that is not currently answering.
      let bestIndex = -1
      let bestUpdated = -1
      for (let i = 0; i < list.length; i += 1) {
        const candidate = list[i]
        if (isAnswering(candidate)) continue
        const updated = candidate.updatedAt ?? i
        if (updated >= bestUpdated) {
          bestUpdated = updated
          bestIndex = i
        }
      }
      if (bestIndex >= 0) chat = list[bestIndex]
    }
    if (chat === undefined) {
      chat = { chatId: nextChatId(), updatedAt: now(), entries: [] }
      list.push(chat)
    }
  }

  const entryId = nextEntryId()
  const entry: DemoSideEntry = {
    id: entryId,
    question,
    answer: DEFAULT_DEMO_ANSWER,
    status: 'done',
  }
  ;(chat.entries ??= []).push(entry)
  chat.updatedAt = now()
  return { chatId: sideIdOf(chat), entryId }
}

export function demoSideCancel(state: TeamState, body: Record<string, unknown>): { ok: true } {
  const chatId = typeof body.chatId === 'string' ? body.chatId : ''
  const chat = findChatAcrossBots(state, chatId)
  const entry = (chat?.entries ?? []).find(item => item.id === body.entryId)
  if (entry !== undefined) entry.status = 'cancelled'
  return { ok: true }
}

export function demoSideClose(state: TeamState, body: Record<string, unknown>): { ok: true } {
  const chatId = typeof body.chatId === 'string' ? body.chatId : ''
  for (const [botId, chats] of Object.entries(state.sideChats ?? {})) {
    state.sideChats![botId] = chats.filter(chat => sideIdOf(chat) !== chatId)
  }
  return { ok: true }
}
