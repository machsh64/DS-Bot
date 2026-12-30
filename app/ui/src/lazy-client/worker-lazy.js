import { isWorkerPending, isWorkerWaiting } from '../../../../ds-bot/src/client/transcript-compaction.js'
import { createChunkLoader, createLazyGate } from '../retryable-lazy.js'

const load = createChunkLoader(() => import('../../../../ds-bot/src/client/worker-result.js'), 'worker-result')

export const WorkerIslandPod = createLazyGate(load, 'WorkerIslandPod', ({ bot }) => bot?.workers?.some(isWorkerPending) === true)
export const WorkerQuestionTail = createLazyGate(load, 'WorkerQuestionTail', ({ ctx }) =>
  ctx.use.roster(r => (r.byId?.[ctx.sessionId] ?? r.roomsById?.[ctx.sessionId])?.workers?.some(w =>
    (isWorkerWaiting(w) && w.report?.askRouter !== true) || (w.resultSessionId === ctx.sessionId && w.resultTurn === null)) === true))
export const WorkerTurnTail = createLazyGate(load, 'WorkerTurnTail', ({ useRoster, turn, sessionId }) =>
  useRoster(r => r.byId?.[sessionId]?.workers?.some(w => (w.resultSessionId ?? w.parentSessionId) === sessionId
    && w.resultTurn !== null && (w.resultTurn ?? w.parentTurn) === turn?.turn && w.report) === true))
