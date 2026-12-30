import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { FEATURE_PACKS_UPDATE_SOURCE_KIND } from './context-messages.js'

const SOURCE = 'ds-bot-time-context'
const isClock = source => source?.kind === SOURCE || source?.kind === 'time-context'
const CLOCK_CACHE_MAX = 2_000

export function install(rt) {
  const { ctx, config } = rt
  const interval = config.timeRefreshIntervalMs ?? 600_000
  if (!Number.isSafeInteger(interval) || interval < 0) throw new TypeError('timeRefreshIntervalMs must be a non-negative safe integer')
  const formatter = new Intl.DateTimeFormat('en-CA', {
    ...(config.timeZone ? { timeZone: config.timeZone } : {}),
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    timeZoneName: 'longOffset',
  })
  const zone = formatter.resolvedOptions().timeZone
  // Per-session last clock timestamp so the fallback clock scans history at most once
  // on a cold miss rather than calling eventsBackwards on every step.
  const lastClockAt = new Map()
  const rememberClock = (sessionId, time) => {
    lastClockAt.delete(sessionId)
    lastClockAt.set(sessionId, time)
    if (lastClockAt.size > CLOCK_CACHE_MAX) lastClockAt.delete(lastClockAt.keys().next().value)
  }
  rt.onBotDelete?.((botId) => {
    const bot = rt.botOf?.(botId)
    const ids = [
      botId,
      rt.chatOf?.(botId),
      ...(bot?.segments ?? []).map(seg => seg?.sessionId),
      ...(bot?.tasks ?? []).flatMap(task => [task?.sessionId, ...(task?.segments ?? []).map(seg => seg?.sessionId)]),
      ...(rt.groupSessionsOf?.(botId) ?? []),
    ]
    for (const sid of ids) if (sid !== undefined) lastClockAt.delete(sid)
  })

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    if (!signal?.aborted && typeof rt.browserPreStep === 'function') {
      try {
        await rt.browserPreStep({ agent, signal })
      } catch (error) {
        if (signal?.aborted) throw error
        rt.warn?.('ds-bot: browser pre-step failed: %s', error)
      }
    }
    if (!signal?.aborted && typeof rt.eventsPreStep === 'function') {
      try {
        await rt.load?.()
      } catch (error) {
        if (signal?.aborted) throw error
        rt.warn?.('ds-bot: pre-step load failed before eventsPreStep: %s', error)
      }
    }
    const runNext = typeof rt.eventsPreStep === 'function'
      ? () => rt.eventsPreStep({ agent, signal }, next)
      : next
    const decision = await runNext()
    const rollbackHandedOff = () => {
      try { rt.rollbackEventsPreStep?.(agent.id, decision) } catch { /* best effort */ }
    }
    if (decision.kind === 'reject' || signal.aborted) {
      rollbackHandedOff()
      return decision
    }
    try {
      await rt.load()
      if (signal.aborted) {
        rollbackHandedOff()
        return decision
      }
      if (!rt.isBotSession(agent.id)) return decision
      const appended = rt.appendImChannelContext?.(decision.messages)
      const base = appended && appended !== decision.messages ? { ...decision, messages: appended } : decision
      // Consume feature-pack deltas only at the final non-aborted return so an aborted
      // pre-step or interrupted eventsBackwards scan never drops an undelivered delta.
      const withPackDelta = (target) => {
        if (signal.aborted) return target
        const packDelta = rt.consumeFeaturePackDelta?.(agent.id, agent.session)
        if (!packDelta) return target
        const text = typeof packDelta === 'string' ? packDelta : packDelta.text
        if (typeof text !== 'string' || text === '') return target
        const entries = typeof packDelta === 'object' && packDelta !== null && packDelta.entries && typeof packDelta.entries === 'object'
          ? packDelta.entries
          : undefined
        return {
          ...target,
          messages: [...target.messages, createUserMessage({
            content: [{ type: 'text', text }],
            source: {
              kind: FEATURE_PACKS_UPDATE_SOURCE_KIND,
              form: 'snapshot',
              ...(entries ? { entries } : {}),
              sections: [{ name: FEATURE_PACKS_UPDATE_SOURCE_KIND, text }],
            },
          })],
        }
      }
      // A loaded DSH clock covers every step itself. Its listener may run before or
      // after this one (a reload reorders them), so its presence is read from its
      // projection, not from the messages added so far.
      if (ctx.get?.('sessionProjections')?.stateOf(agent.session, 'timeContext') !== undefined) return withPackDelta(base)
      const now = Date.now()
      if (base.messages.some(message => isClock(message.source))) {
        rememberClock(agent.id, now)
        return withPackDelta(base)
      }
      const cached = lastClockAt.get(agent.id)
      if (cached !== undefined) {
        if (now >= cached && now - cached < interval) {
          rememberClock(agent.id, cached)
          return withPackDelta(base)
        }
      } else {
        for await (const event of rt.eventsBackwards(agent.id, signal, Infinity)) {
          if (event.type === 'user/message' && isClock(event.data.source)) {
            rememberClock(agent.id, event.time)
            if (now >= event.time && now - event.time < interval) return withPackDelta(base)
            break
          }
          if (event.time <= now - interval) break
        }
      }
      if (signal.aborted) {
        rollbackHandedOff()
        return base
      }
      rememberClock(agent.id, now)
      const text = `Current time: ${formatter.format(now)} (${zone}).`
      return withPackDelta({
        ...base,
        messages: [...base.messages, createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: SOURCE, form: 'snapshot', sections: [{ name: SOURCE, text }] },
        })],
      })
    } catch (error) {
      rollbackHandedOff()
      throw error
    }
  }, { prepend: true })
}
