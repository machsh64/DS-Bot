// A failed answer keeps its card only while another try could work — the host still has
// the proposal. `bot/stale` says it does not, so the card goes; every other failure
// (network, `bot/internal`, a skill of that name already existing) keeps it.
export const answerKeepsCard = failure => failure?.code !== 'bot/stale'

// A waiting card goes after the last turn that ended before it was proposed, else
// after the latest turn, else to the dock. An answered card stays where it was
// answered: when no turn ended before it was proposed, after the last one that
// ended before the answer; it never goes to the dock.
export function proposalPlacement(proposal, turns) {
  const settled = proposal?.outcome !== undefined
  if (!Number.isFinite(proposal?.at) || typeof turns?.values !== 'function') return { kind: settled ? 'none' : 'dock' }
  const lastBy = (time) => {
    let found
    for (const location of turns.values()) {
      const end = location?.end?.time
      if (location?.status !== 'closed' || !Number.isFinite(end) || end > time) continue
      if (found === undefined || end > found.end.time || (end === found.end.time && location.turn > found.turn)) found = location
    }
    return found
  }
  const turn = (lastBy(proposal.at) ?? lastBy(settled ? proposal.settledAt ?? proposal.at : Infinity))?.turn
  if (turn === undefined) return { kind: settled ? 'none' : 'dock' }
  return { kind: 'turn', turn }
}

// Shared failed-answer store and subscription primitives kept React-free so pure
// client/session modules (`transcript-compaction.js`, `request-registry.js`) and
// React hooks (`learning-state.js`, `learning-card.js`) observe the exact same state.
export const failedAnswers = new Map()
const failedAnswerListeners = new Set()
let failedAnswersRev = 0

export const failedAnswersVersion = () => failedAnswersRev

export const notifyFailedAnswers = () => {
  failedAnswersRev += 1
  for (const listener of failedAnswerListeners) listener()
}

export const subscribeFailedAnswers = (listener) => {
  if (typeof listener !== 'function') return () => {}
  failedAnswerListeners.add(listener)
  return () => { failedAnswerListeners.delete(listener) }
}

export function failedLearningProposalsForBot(botId) {
  if (!botId || failedAnswers.size === 0) return []
  const out = []
  for (const entry of failedAnswers.values()) {
    if (entry?.proposal && entry.proposal.botId === botId) out.push(entry.proposal)
  }
  return out
}

export function mergeLearningProposals(proposals = [], settled = [], failedProposals = []) {
  const pendingIds = new Set()
  for (const entry of proposals) if (entry?.id) pendingIds.add(entry.id)
  const visible = []
  const seenIds = new Set()
  for (const entry of settled) {
    if (!entry || (entry.id && pendingIds.has(entry.id))) continue
    visible.push(entry)
    if (entry.id) seenIds.add(entry.id)
  }
  for (const entry of proposals) {
    if (!entry) continue
    visible.push(entry)
    if (entry.id) seenIds.add(entry.id)
  }
  for (const entry of failedProposals) {
    if (!entry || (entry.id && seenIds.has(entry.id))) continue
    visible.push(entry)
    if (entry.id) seenIds.add(entry.id)
  }
  return visible
}
