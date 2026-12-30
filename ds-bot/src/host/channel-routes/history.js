// History, Classic session read, and usage channel routes.
import { listClassicSubagents, readClassicTrace } from '../classic-session.js'
import { windowError } from '../session-follow.js'

const RUN_STATS = ['sessionStats', 'tokenUsage', 'contextPressure']
const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)

export function historyRoutes(rt, ch) {
  const { ctx, state } = rt
  return {
    exchange: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.exchangesOf(body.a, body.b)
      },
    },
    'exchange-text': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const hasPair = body.a !== undefined && body.b !== undefined
        const entry = (hasPair ? rt.exchangeOf(body.id, body.a, body.b) : rt.exchangeById?.(body.id))
          ?? state.exchanges.find(item => item.id === body.id)
        if (entry === undefined) throw ch.fail('This message is no longer kept', 'bot/stale')
        return await rt.exchangeText(entry)
      },
    },
    // A long Bot post's file (attachLong), for the group chat's "Show all".
    'file-text': {
      readOnly: true,
      handler: async ({ body, remote, meta }) => {
        if (typeof body.file?.attachmentId !== 'string' || body.file.attachmentId.trim() === '') throw ch.fail('No file named', 'bot/invalid')
        await rt.load()
        await rt.loadSecrets()
        // Remote callers must never pass an unverified attachmentId (or spoof a team
        // sessionId) to read attachments belonging to isolated Classic Agents or
        // unadopted standalone DSH sessions. Resolve the server-owned attachment record
        // strictly within the caller's authorized sessions before reading bytes.
        const resolvedFile = remote
          ? (typeof rt.mobileEndpoint === 'function'
              ? await rt.mobileEndpoint('file-text-resolve', body, {
                  allowAgents: meta?.browser === true ? meta?.allowBrowserAgents === true : true,
                })
              : undefined)
          : body.file
        if (resolvedFile === undefined) throw ch.fail('This file cannot be read here', 'bot/unavailable')
        const read = await rt.fileText(resolvedFile, undefined, rt.roomFileTextMask())
        if (read === undefined) throw ch.fail('This file cannot be read here', 'bot/unavailable')
        return read
      },
    },
    earlier: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return await rt.earlierPage(String(body.sessionId ?? ''), body.cursor ?? undefined, body.deliverables === true)
      },
    },
    chat: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return await rt.chatPage(String(body.botId ?? ''), body.cursor ?? undefined, body.steps === true)
      },
    },
    // DSH's own whole-log figures for the current part of a Bot's chat, the ones its
    // status bar shows; a window without that bar shows them in the Bot's details.
    // Local CLI agents run many internal tool steps inside one DSH turn, so their
    // `assistant/message.usage` carries cumulative billed tokens; replace DSH's
    // cumulative `contextPressure` with the CLI's own per-step context occupancy.
    'run-stats': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const bot = rt.botOf(String(body.botId ?? ''))
        if (bot === undefined) throw ch.fail('Unknown Bot', 'bot/not-found')
        const projections = ctx.get?.('sessionProjections')
        if (projections === undefined) return null
        const sessionId = rt.chatOf(bot.id)
        const agent = await rt.resolveAgent(sessionId)
        const values = projections.snapshot(agent.session, RUN_STATS).values
        const measured = rt.contextRuntime?.measure?.(agent.session)
        const isLocal = measured?.isLocal === true
        if (values && isLocal) {
          const resolved = await rt.contextRuntime.resolveWindow(agent.session).catch(() => undefined)
          const size = (resolved?.source !== 'default' ? positiveInt(resolved?.window) : undefined) ?? positiveInt(measured.reportedWindow)
          return ch.runStatsValues(values, {
            used: measured.workingTokens,
            size,
            stale: measured.stale,
          })
        }
        return values
      },
    },
    // Whether a turn's change review can still be opened: the Host serves a turn's
    // summary until its Session is disposed.
    'changes-check': {
      readOnly: true,
      handler: ({ body }) => rt.changesAvailable?.(String(body.sessionId ?? ''), Number(body.seq)) === true,
    },
  }
}

export function sessionReadRoutes(rt, ch) {
  const classicRead = (endpoint) => async ({ body, signal }) => {
    const deadline = AbortSignal.timeout(30_000)
    const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
      return await (endpoint === 'session-trace'
        ? readClassicTrace(rt, body, readSignal)
        : listClassicSubagents(rt, body.sessionId, readSignal))
    } catch (error) {
      if (readSignal.aborted) throw ch.fail('The Classic session read was cancelled or timed out', 'bot/unavailable')
      if (error?.code === 'SESSION_QUERY_CORRUPT_SESSION' || error?.code === 'SESSION_QUERY_SOURCE_CONFLICT') {
        throw ch.fail('The Classic session journal could not be read', 'bot/unavailable')
      }
      throw windowError(error)
    }
  }

  return {
    'session-trace': {
      readOnly: true,
      handler: classicRead('session-trace'),
    },
    'session-subagents': {
      readOnly: true,
      handler: classicRead('session-subagents'),
    },
    'session-mentions': {
      readOnly: true,
      handler: async ({ body }) => {
        const { sessionId, seqs } = body
        if (typeof sessionId !== 'string' || !/^[\w-]{1,128}$/.test(sessionId)
          || !Array.isArray(seqs) || seqs.length > 64 || seqs.some(seq => !Number.isSafeInteger(seq) || seq < 0)) {
          throw ch.fail('Expected a Session and up to 64 message sequence numbers', 'bot/invalid')
        }
        await rt.load()
        return Object.fromEntries([...new Set(seqs)].flatMap(seq => {
          const refs = rt.sessionMentionData?.(sessionId, seq)
          return refs === undefined ? [] : [[seq, refs]]
        }))
      },
    },
  }
}

export function usageRoutes(rt) {
  return {
    usage: {
      readOnly: true,
      handler: async ({ body, meta }) => {
        await rt.load()
        const excludeAgents = meta?.browser === true && meta?.allowBrowserAgents !== true
        const timeZone = typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined
        const sinceMs = typeof body.sinceMs === 'number' && Number.isFinite(body.sinceMs) ? body.sinceMs : undefined
        const untilMs = typeof body.untilMs === 'number' && Number.isFinite(body.untilMs) ? body.untilMs : undefined
        const ownerKey = typeof body.ownerKey === 'string' && body.ownerKey !== '' ? body.ownerKey.slice(0, 128) : undefined
        const focusKey = typeof body.focusKey === 'string' && body.focusKey !== '' ? body.focusKey.slice(0, 192) : undefined
        const includeMeta = body.includeMeta === true ? true : undefined
        return await rt.usageView({
          timeZone,
          ...(sinceMs !== undefined ? { sinceMs } : {}),
          ...(untilMs !== undefined ? { untilMs } : {}),
          ...(ownerKey !== undefined ? { ownerKey } : {}),
          ...(focusKey !== undefined ? { focusKey } : {}),
          ...(includeMeta ? { includeMeta } : {}),
          ...(excludeAgents ? { excludeAgents: true } : {}),
        })
      },
    },
  }
}
