// Browser control/handoff and speech recognition channel routes.
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { handoffReply } from '../parts.js'
import { threadCurrentOfPart } from '../threads.js'

export function browserRoutes(rt, ch) {
  const { ctx } = rt
  return {
    'browser-frame': {
      readOnly: true,
      handler: async ({ body }) => {
        if (rt.browserFrame === undefined && rt.browserChannel === undefined) throw ch.fail('Bot browsers are off on this host', 'bot/browser-off')
        const frame = typeof rt.browserFrame === 'function' ? await rt.browserFrame(String(body.botId ?? '')) : undefined
        if (frame === undefined) throw ch.fail('This Bot has no open browser', 'bot/not-found')
        return frame
      },
    },
    // The Desktop window's long poll for read_browser, and its answers.
    'browser-wait': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        if (rt.browserChannel === undefined) throw ch.fail('Bot browsers are off on this host', 'bot/browser-off')
        const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 100) : ''
        if (clientId === '') throw ch.fail('A browser poll needs a clientId', 'bot/invalid')
        await rt.load()
        const requests = await rt.browserChannel.wait(clientId, rt.browserOpen(body.open), signal)
        return { requests, holds: rt.browserChannel.holdSnapshot() }
      },
    },
    'browser-result': {
      readOnly: true,
      handler: ({ body }) => {
        if (rt.browserChannel === undefined) throw ch.fail('Bot browsers are off on this host', 'bot/browser-off')
        return rt.browserChannel.result(body)
      },
    },
    'browser-takeover': {
      handler: async ({ body }) => {
        if (rt.browserChannel === undefined) throw ch.fail('Bot browsers are off on this host', 'bot/browser-off')
        await rt.load()
        const botId = String(body.botId ?? '')
        if (!rt.botOf(botId)) throw ch.fail('Unknown Bot', 'bot/not-found')
        // Taking over a handoff keeps its reason, note, and call, so its card stays up.
        const asked = rt.browserChannel.holdOf(botId)
        rt.browserChannel.setHold(botId, asked?.callId !== undefined
          ? { ...asked, by: 'user' }
          : { by: 'user', reason: 'takeover', note: 'The user is controlling this browser.' })
        return true
      },
    },
    // A card's 'done' or 'skip' says how the handoff went. The panel's Give back
    // sends no outcome, so its reply only says that control returned to the Bot.
    'browser-give-back': {
      handler: async ({ body }) => {
        if (rt.browserChannel === undefined) throw ch.fail('Bot browsers are off on this host', 'bot/browser-off')
        await rt.load()
        const botId = String(body.botId ?? '')
        if (!rt.botOf(botId)) throw ch.fail('Unknown Bot', 'bot/not-found')
        if (body.outcome !== undefined && !['done', 'skip', 'returned'].includes(body.outcome)) throw ch.fail('Nothing to send', 'bot/invalid')
        const hold = rt.browserChannel.holdOf(botId)
        if (hold === null) throw ch.fail('This browser is not held', 'bot/forbidden')
        if (body.callId !== undefined && body.callId !== hold.callId) throw ch.fail('This handoff is no longer open', 'bot/stale')
        // A later handoff can have the same call id.
        if (body.holdId !== undefined && hold.id !== undefined && body.holdId !== hold.id) throw ch.fail('This handoff is no longer open', 'bot/stale')
        // Claim the hold before queueing so a second answer is refused.
        rt.browserChannel.setHold(botId, null)
        if (hold.callId === undefined) return true
        try {
          // The answer goes back to the thread that raised the handoff: a background
          // part the user was not reading must not be answered in the foreground chat.
          const sessionId = threadCurrentOfPart(rt.botOf(botId), hold.sessionId) ?? rt.chatOf(botId)
          const reply = handoffReply(hold, body.outcome)
          await rt.ensureCapabilities(sessionId, { visible: true })
          const agent = await rt.resolveAgent(sessionId)
          agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: reply.source }))
          await ctx.sessions.flush(agent.session)
        } catch (error) {
          if (rt.browserChannel.holdOf(botId) === null) rt.browserChannel.setHold(botId, hold)
          throw error
        }
        return true
      },
    },
    'browser-stop': {
      handler: async ({ body }) => {
        await rt.load()
        const botId = String(body.botId ?? '')
        if (!rt.botOf(botId)) throw ch.fail('Unknown Bot', 'bot/not-found')
        const sessionId = rt.chatOf(botId)
        if (sessionId) {
          const turn = rt.live.get(sessionId)?.turn
          const running = turn !== undefined && turn !== rt.effortReplayTurn?.(sessionId)
          const stoppedReplay = rt.cancelEffortReplay?.(sessionId)
          if (running) {
            const agent = await rt.resolveAgent(sessionId)
            agent.cancel({ kind: 'user' })
          }
          await stoppedReplay
        }
        for (const room of Object.values(rt.state.rooms ?? {})) {
          if (room.members?.includes(botId)) await rt.stopMemberWork?.(room.id, botId)
        }
        rt.browserChannel?.setHold(botId, { by: 'user', reason: 'stopped', note: 'The user is controlling this browser.' })
        return true
      },
    },
  }
}

export function speechRoutes(rt, ch) {
  const { ctx } = rt
  const requireSpeech = () => {
    const speech = ctx.get?.('speechController')
    if (!speech) throw ch.fail('Speech recognition service is not available on this host', 'bot/unavailable')
    return speech
  }
  return {
    'speech-catalog': {
      readOnly: true,
      handler: async () => await requireSpeech().catalog(),
    },
    'speech-configure': {
      handler: async ({ body }) => {
        const speech = requireSpeech()
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw ch.fail('Speech config patch is required', 'bot/invalid')
        return await speech.configure(body)
      },
    },
    'speech-prepare': {
      handler: async ({ body }) => {
        const speech = requireSpeech()
        const providerId = String(body?.providerId ?? '').trim()
        if (!providerId) throw ch.fail('Speech provider id is required', 'bot/invalid')
        await speech.prepare(providerId, body?.options)
        return true
      },
    },
    'speech-cancel': {
      handler: async ({ body }) => {
        const speech = requireSpeech()
        const providerId = String(body?.providerId ?? '').trim()
        if (!providerId) throw ch.fail('Speech provider id is required', 'bot/invalid')
        return await speech.cancelPreparation(providerId)
      },
    },
    'speech-transcribe': {
      handler: async ({ body, signal }) => {
        const speech = requireSpeech()
        const audioBase64 = typeof body?.audioBase64 === 'string' ? body.audioBase64 : ''
        if (!audioBase64) throw ch.fail('Audio data is required', 'bot/invalid')
        const rawProviderId = typeof body?.providerId === 'string' ? body.providerId.trim() : ''
        const normalizedProviderId = rawProviderId !== '' ? rawProviderId : undefined
        const rawLanguage = typeof body?.language === 'string' ? body.language.trim() : ''
        const normalizedLanguage = rawLanguage !== '' ? rawLanguage : undefined
        const req = {
          audioBase64,
          ...(normalizedProviderId === undefined ? {} : { providerId: normalizedProviderId }),
          ...(normalizedLanguage === undefined ? {} : { language: normalizedLanguage }),
        }
        if (rt.isDeepseekAsrDisabled?.() === true) {
          let effectiveProvider = req.providerId
          if (effectiveProvider === undefined) {
            const rawCatalog = typeof speech.catalog === 'function'
              ? await Promise.resolve().then(() => speech.catalog()).catch(() => null)
              : null
            const catalog = rawCatalog && typeof rawCatalog === 'object'
              ? (typeof rawCatalog.ok === 'boolean'
                  ? (rawCatalog.ok === true && rawCatalog.value && typeof rawCatalog.value === 'object'
                      ? rawCatalog.value
                      : null)
                  : rawCatalog)
              : null
            const providers = Array.isArray(catalog?.providers) ? catalog.providers : []
            const usablePhases = new Set(['ready', 'standby', 'waking'])
            const isUsableNonDeepseek = (item) => (
              typeof item?.id === 'string'
              && item.id.trim() !== ''
              && item.id.trim() !== 'deepseek-asr'
              && (item.preparation === undefined || usablePhases.has(item.preparation?.phase))
            )
            const selectedId = typeof catalog?.selection?.providerId === 'string' ? catalog.selection.providerId.trim() : ''
            const isAuto = catalog?.selection?.mode === 'auto'
            if (selectedId !== '') {
              const matched = providers.find(item => typeof item?.id === 'string' && item.id.trim() === selectedId)
              if (selectedId === 'deepseek-asr') {
                if (isAuto) {
                  effectiveProvider = providers.find(isUsableNonDeepseek)?.id.trim()
                } else {
                  effectiveProvider = 'deepseek-asr'
                }
              } else if (providers.length === 0) {
                effectiveProvider = selectedId
              } else if (matched !== undefined && isUsableNonDeepseek(matched)) {
                effectiveProvider = matched.id.trim()
              } else if (isAuto) {
                effectiveProvider = providers.find(isUsableNonDeepseek)?.id.trim()
              }
            } else {
              effectiveProvider = providers.find(isUsableNonDeepseek)?.id.trim()
            }
          }
          if (!effectiveProvider || effectiveProvider === 'deepseek-asr') {
            throw ch.fail('DeepSeek speech recognition is off. Turn it on in DS Bot settings before using this recognizer.', 'bot/refused')
          }
          req.providerId = effectiveProvider
        }
        return await speech.transcribe(req, signal ?? new AbortController().signal)
      },
    },
  }
}
