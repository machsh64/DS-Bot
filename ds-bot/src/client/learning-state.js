// Lightweight pending-learning hook & failed-answer memory shared by learning-card.js
// and the desktop lazy wrapper without pulling the full card renderer eagerly.
import { useEffect, useState } from 'react'
import {
  answerKeepsCard,
  failedAnswers,
  failedAnswersVersion,
  failedLearningProposalsForBot,
  notifyFailedAnswers,
  subscribeFailedAnswers,
} from '../shared/learning-answer.js'
import { lruGet, lruSet } from '../shared/lru.js'
import { currentPart } from './text.js'

export { failedAnswers, failedAnswersVersion, failedLearningProposalsForBot, subscribeFailedAnswers }
const MAX_FAILED_ANSWERS = 128

export const recordFailedAnswer = (proposal, failure) => {
  if (answerKeepsCard(failure)) {
    lruSet(failedAnswers, proposal.id, { proposal, error: failure?.message ?? String(failure) }, MAX_FAILED_ANSWERS)
    notifyFailedAnswers()
  } else if (failedAnswers.delete(proposal.id)) {
    notifyFailedAnswers()
  }
}

export const clearFailedAnswer = (id) => {
  if (failedAnswers.delete(id)) notifyFailedAnswers()
}

export const failedAnswerError = id => lruGet(failedAnswers, id)?.error

export function useFailedAnswersVersion() {
  const [version, setVersion] = useState(failedAnswersVersion)
  useEffect(() => {
    setVersion(failedAnswersVersion())
    return subscribeFailedAnswers(() => setVersion(failedAnswersVersion()))
  }, [])
  return version
}

export function usePendingLearning(sessionId, useRoster) {
  const roster = useRoster(value => value)
  const bot = roster.byId?.[sessionId]
  const proposals = bot && currentPart(bot) === sessionId ? roster.learning?.[bot.id] ?? [] : []
  const settledIds = (bot === undefined ? [] : roster.learningSettled?.[bot.id] ?? []).map(entry => entry.id)
  useEffect(() => {
    if (settledIds.length === 0) return
    for (const id of settledIds) clearFailedAnswer(id)
  }, [settledIds.join('|')])
  return { proposals, onFailure: recordFailedAnswer, onResolved: clearFailedAnswer }
}
