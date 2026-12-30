// Lightweight target/roster resolution helpers shared by eager header/composer
// modules and lazy Live voice modules without pulling workspace context collection
// into the desktop cold-start bundle.
export const resolveRosterBot = (roster, id) => {
  if (!roster || !id) return null
  if (roster.byId?.[id]) return roster.byId[id]
  if (Array.isArray(roster.bots)) {
    const found = roster.bots.find(bot => bot?.id === id || bot?.sessionId === id || (Array.isArray(bot?.parts) && bot.parts.includes(id)))
    if (found) return found
  }
  if (roster.byId && typeof roster.byId === 'object') {
    for (const bot of Object.values(roster.byId)) {
      if (bot?.id === id || bot?.sessionId === id || (Array.isArray(bot?.parts) && bot.parts.includes(id))) return bot
    }
  }
  return null
}

// True when `voiceTarget` refers to the same Bot / conversation as `sessionId`,
// even when `bot.sessionId` differs from `bot.id`, parts rolled over, or `roster.byId`
// is only keyed by `bot.id`.
export const isSameLiveTarget = (roster, sessionId, voiceTarget) => {
  if (!voiceTarget || !sessionId) return false
  if (voiceTarget === sessionId) return true
  const currentBot = resolveRosterBot(roster, sessionId)
  if (!currentBot?.id) return false
  if (voiceTarget === currentBot.id || (currentBot.sessionId && voiceTarget === currentBot.sessionId)) return true
  const targetBot = resolveRosterBot(roster, voiceTarget)
  return Boolean(targetBot?.id && targetBot.id === currentBot.id)
}
