// Desktop-only lazy wrapper for handoff-card.js (~6.6 KB). Browser handoff cards only
// render while a Bot holds a browser takeover request, not on cold start.
import { createElement as h, Suspense, useRef } from 'react'
import { CellEmpty } from '../../../../ds-bot/src/client/cell-empty.js'
import { probeBrowserHandoff } from '../../../../ds-bot/src/client/request-registry.js'
import { heldCardKey } from '../../../../ds-bot/src/client/sources.js'
import { holdIdOf, isRequestOf } from '../../../../ds-bot/src/shared/closed-cards.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/handoff-card.js'),
  'handoff-card',
)

const LazyHandoffCall = createRetryableLazy(loadMod, m => m.HandoffCall)
const LazyHandoffTail = createRetryableLazy(loadMod, m => m.HandoffTail)

export function HandoffCall(props) {
  const everActiveRef = useRef(false)
  const bot = props.roster?.byId?.[props.sessionId]
  const hold = props.hooks?.useBrowserHolds?.(map => (bot ? map[bot.id] : undefined))
  const gone = !bot || !isRequestOf(hold, props.sessionId, props) || !props.actions?.browserGiveBack
  const held = props.heldCards?.[heldCardKey('handoff', holdIdOf(hold))] > 0
  if (!gone && !held) everActiveRef.current = true
  if (!everActiveRef.current) {
    return gone ? h(CellEmpty, { className: 'bt-q-gone' }) : h(CellEmpty)
  }
  return h(Suspense, { fallback: null }, h(LazyHandoffCall, props))
}

export function HandoffTail(props) {
  const everActiveRef = useRef(false)
  const { ctx } = props
  const botId = ctx.use.roster(value => value.byId?.[ctx.sessionId]?.id ?? null)
  const holds = ctx.use.browserHolds(map => (botId ? { [botId]: map?.[botId] } : null))
  const hold = botId ? holds?.[botId] : undefined
  const holdId = holdIdOf(hold)
  const drawn = ctx.useDrawn(holdId)
  const held = ctx.useHeld('handoff', holdId)
  const active = Boolean(
    botId
    && probeBrowserHandoff({ byId: { [ctx.sessionId]: { id: botId } } }, holds, ctx.sessionId)
    && ctx.actions?.browserGiveBack
    && (!drawn || held),
  )
  if (active) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyHandoffTail, props))
}
