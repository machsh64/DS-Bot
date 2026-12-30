import type { Bot, Room, TeamState } from '../connection.ts'
import { engineOfRef } from './model-picker.ts'

// The write's effect on the team state, guessed before the reply lands, so a
// remote edit feels instant. Only the writes the screens fire often are
// mirrored here; anything else (or an unknown id) returns the same object.
// The reply's state, or a full reload after a failure, always wins afterwards.
export const OPTIMISTIC = new Set(['update-bot', 'set-main', 'bot-capability', 'update-room'])

export function optimistic(team: TeamState | null, endpoint: string, payload: Record<string, unknown>): TeamState | null {
  if (team === null) return null
  switch (endpoint) {
    case 'update-bot': {
      const index = team.bots.findIndex(bot => bot.id === payload.id)
      if (index === -1) return team
      const { id: _id, changeEngine, ...patch } = payload
      const prev = team.bots[index]
      const bot: Bot = { ...prev, ...patch }
      // A switch or a text alone keeps the other half.
      if (typeof patch.duty === 'object' && patch.duty !== null) bot.duty = { text: '', on: false, ...prev.duty, ...patch.duty }
      // The computer reads `null`/`''` as "clear"; the state omits the key.
      if (patch.effort === null) delete bot.effort
      if (patch.workDir === '') delete bot.workDir
      if (patch.avatar === null) delete bot.avatar
      if (patch.model !== undefined && patch.model !== prev.model) {
        delete bot.blocked
        if (changeEngine === true && typeof patch.model === 'string') {
          const nextEngine = engineOfRef(patch.model)
          if (nextEngine !== undefined) bot.engine = nextEngine
          else delete bot.engine
        }
      }
      const bots = [...team.bots]
      bots[index] = bot
      return { ...team, bots }
    }
    case 'set-main': {
      const id = String(payload.id ?? '')
      if (!team.bots.some(bot => bot.id === id)) return team
      const mains = new Set(team.mainBotIds ?? [])
      if (payload.main === false) mains.delete(id)
      else mains.add(id)
      const mainBotIds = [...mains]
      return { ...team, mainBotIds, mainBotId: mainBotIds[0] ?? null }
    }
    case 'bot-capability': {
      const index = team.bots.findIndex(bot => bot.id === payload.botId)
      if (index === -1) return team
      const attached = new Set(team.bots[index].capabilities ?? [])
      if (payload.attached === true) attached.add(String(payload.name))
      else attached.delete(String(payload.name))
      const bots = [...team.bots]
      bots[index] = { ...team.bots[index], capabilities: [...attached] }
      return { ...team, bots }
    }
    case 'update-room': {
      const rooms = team.rooms ?? []
      const index = rooms.findIndex(room => room.id === payload.id)
      if (index === -1) return team
      const { id: _id, ...patch } = payload
      const next: Room[] = [...rooms]
      const room: Room = { ...rooms[index], ...patch }
      if (typeof patch.name === 'string') {
        room.named = patch.name.trim() !== ''
        // A cleared name is the members', put together as the computer does (store.js autoRoomName).
        if (!room.named) {
          delete room.named
          room.name = ['You', ...(room.members ?? []).map(member => team.bots.find(bot => bot.id === member)?.name).filter(Boolean)].join(', ')
        }
      }
      // The computer reads `''`/`null` as "clear" and the state omits the key.
      if (patch.workDir === '') delete room.workDir
      if (patch.permission === null || patch.permission === '') delete room.permission
      if (patch.avatar === null) delete room.avatar
      next[index] = room
      return { ...team, rooms: next }
    }
    default:
      return team
  }
}

export interface Write { endpoint: string; payload: Record<string, unknown> }

// A state read that left before a write landed would undo the write's guess, so
// every write still in flight is laid over each state the phone takes in.
export function withWrites(team: TeamState, writes: Write[]): TeamState {
  return writes.reduce<TeamState>((next, write) => optimistic(next, write.endpoint, write.payload) ?? next, team)
}
