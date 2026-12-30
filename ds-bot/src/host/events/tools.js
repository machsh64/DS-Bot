// Bot native Watch tools registered in `rt.teamTools`:
//   - `watch`        : attach a persistent (or one-shot) Watch to any internal or external source
//   - `unwatch`      : delete a Watch owned by the calling Bot
//   - `list_watches` : list Watches visible to the calling Bot (strict privacy + room fencing)
//   - `read_event`   : read the full EventEnvelope and routing decisions of an event by ID
import { defineTool } from '@deepseek-ai/dsh-tools'
import { canBotReadEvent } from './envelope.js'
import { ONLY_PARAM } from './only.js'
import { WATCH_KINDS } from './router.js'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const forbidden = message => Object.assign(new Error(message), { code: 'bot/refused' })

function parseMaybeJsonObject(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return {}
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* fall through */ }
  }
  throw invalid('config must be a JSON object')
}

export function registerWatchTools(rt, { saveWatch, deleteWatch, router, eventLedger }) {
  if (!Array.isArray(rt.teamTools)) return

  function callerOf(exec) {
    const sessionId = exec?.agent?.id ?? exec?.sessionId
    const botId = sessionId ? (rt.selfOf?.(sessionId) ?? rt.chatOwners?.get(sessionId)) : undefined
    const roomId = sessionId ? (rt.groupOwners?.get(sessionId)?.roomId ?? undefined) : undefined
    if (!botId) throw forbidden('Watch tools can only be called from an active Bot session')
    const bot = rt.botOf?.(botId)
    if (!bot) throw forbidden(`Unknown calling Bot "${botId}"`)
    return { botId, bot, sessionId, roomId }
  }

  const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
  const openOutput = { schema: { type: 'object', additionalProperties: true }, render: renderJson }

  const defs = [
    defineTool({
      name: 'watch',
      description: 'Attach a zero-token persistent (or one-shot) Watch to a Bot session, delegated work (#W…), group chat, stalled watchdog, GitHub PR/repo, HTTP/RSS URL, local workspace folder, mail inbox, or push filter. Survives restarts.',
      parameters: {
        kind: { type: 'string', enum: [...WATCH_KINDS], required: true, description: 'Watch source kind.' },
        name: { type: 'string', description: 'Short label for this Watch.' },
        mode: { type: 'string', enum: ['wake', 'context', 'notify'], description: 'Delivery mode: wake (default), context (next-turn silent inject), or notify (user inbox/IM).' },
        persistent: { type: 'boolean', description: 'Keep watching after firing (default true). Set false or once:true for one-shot.' },
        once: { type: 'boolean', description: 'Trigger once then auto-complete (status: completed).' },
        intervalSec: { type: 'number', description: 'Optional polling interval in seconds for polling/watchdog kinds.' },
        config: { type: 'object', additionalProperties: true, description: 'Kind-specific config: session{botId,events}, work{workRef,events}, room{roomId,events}, watchdog{botId?,workRef?,staleAfterSec}, github{repo,watch,prNumbers}, http{url,mode}, folder{path,extensions}, mail{folder,from}, push{match}.' },
        only: ONLY_PARAM,
        target: {
          type: 'object',
          description: 'Optional delivery target (defaults to your own chat, or current group when in a group).',
          properties: {
            kind: { type: 'string', enum: ['bot', 'room'] },
            botId: { type: 'string' },
            roomId: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      output: openOutput,
      async execute(args, exec) {
        await rt.load?.()
        if (args.kind === 'github' || args.kind === 'http') await rt.loadSecrets?.()
        const { botId, roomId, sessionId } = callerOf(exec)
        const over = rt.dutyOver?.(sessionId)
        if (over !== undefined) throw invalid(over)
        // What a Bot starts in its own time wakes nobody but itself: whoever ends the duty would
        // not know of the rest.
        if (rt.askedByOwn?.(sessionId) === true) {
          throw invalid('The Bot that asked for this did so in its own time, not for the user, so set nothing that wakes Bots later. Do what can be done now and answer with what is still to wait for. If a watch would serve the user, answer that this is for the user to decide.')
        }
        const config = parseMaybeJsonObject(args.config)
        const defaultTarget = roomId ? { kind: 'room', roomId } : { kind: 'bot', botId }
        const target = args.target !== undefined ? args.target : defaultTarget
        // Another Bot is no target for anyone but the user: saveWatch refuses it.
        const elsewhere = target?.kind !== 'bot'
        if (elsewhere && rt.startedItself?.(sessionId) === true) {
          throw invalid('In your own time a watch can only wake you, in your own chat. Leave target out, and pass on what it finds when it wakes you.')
        }
        const duty = !elsewhere && rt.watchesForDuty?.(sessionId) === true
        const watch = await saveWatch({
          kind: args.kind,
          name: args.name,
          mode: args.mode,
          persistent: args.once === true ? false : args.persistent,
          once: args.once,
          intervalSec: args.intervalSec,
          config,
          only: args.only,
          target,
          duty,
        }, {
          isUser: false,
          callerBotId: botId,
          // Checking the config can take a while, and the user can end the duty meanwhile.
          beforeSave: () => {
            const ended = duty ? rt.dutyEnded?.(botId) : undefined
            if (ended !== undefined) throw invalid(ended)
          },
        })
        return { watch }
      },
    }),

    defineTool({
      name: 'unwatch',
      description: 'Remove a Watch that you created by its watch ID.',
      parameters: {
        id: { type: 'string', required: true, description: 'Watch ID (e.g. wch_...) to delete.' },
      },
      output: openOutput,
      async execute(args, exec) {
        await rt.load?.()
        const { botId } = callerOf(exec)
        const id = String(args.id ?? '').trim()
        if (!id) throw invalid('Provide the watch id to remove')
        return deleteWatch(id, { isUser: false, callerBotId: botId })
      },
    }),

    defineTool({
      name: 'list_watches',
      description: 'List Watches visible to you, with status counts.',
      parameters: {
        kind: { type: 'string', enum: [...WATCH_KINDS], description: 'Optional filter by kind.' },
        status: { type: 'string', enum: ['active', 'paused', 'error', 'disabled', 'completed'], description: 'Optional filter by status.' },
      },
      output: openOutput,
      async execute(args, exec) {
        await rt.load?.()
        const { botId } = callerOf(exec)
        const watches = router.listWatches({
          isUser: false,
          callerBotId: botId,
          kind: args.kind,
          status: args.status,
        })
        return { watches, summary: router.summarizeWatches(watches) }
      },
    }),

    defineTool({
      name: 'read_event',
      description: 'Read full EventEnvelope details and delivery decisions for an event ID from the ledger.',
      parameters: {
        id: { type: 'string', required: true, description: 'Event ID (e.g. ev_...).' },
      },
      output: openOutput,
      async execute(args, exec) {
        await rt.load?.()
        const { botId, bot } = callerOf(exec)
        const id = String(args.id ?? '').trim()
        if (!id) throw invalid('Provide the event id to read')
        // Private Bots can read their own private book + shared book; non-private Bots only read shared book.
        const event = eventLedger.readEvent(id, {
          privateBotId: bot.private ? botId : undefined,
          includeShared: true,
        })
        if (!event) throw invalid(`Event "${id}" not found`)
        const access = canBotReadEvent(rt, botId, event)
        if (!access.allowed) {
          throw forbidden(access.reason)
        }
        const safeEvent = { ...event }
        delete safeEvent.deliveryPlan
        if (Array.isArray(safeEvent.decisions)) {
          safeEvent.decisions = safeEvent.decisions.filter((d) => {
            if (d?.target?.kind === 'bot' && d.target.botId !== botId) {
              return false
            }
            if (d?.target == null) {
              const w = d?.watchId ? router.getWatch(d.watchId) : null
              if (!w || w.createdBy !== botId) return false
            }
            if (d?.target?.kind === 'room') {
              const r = rt.roomOf?.(d.target.roomId)
              if (!r || (!rt.isMain?.(botId) && !r.members.includes(botId))) return false
            }
            return true
          })
        }
        return { event: safeEvent }
      },
    }),
  ]

  // Keep Desktop-only `read_browser` at the tail of `rt.teamTools` so Web vs Desktop
  // tool-prefix stability is preserved.
  const browserIdx = rt.teamTools.findIndex(t => t?.name === 'read_browser')
  const toInsert = defs.filter(def => !rt.teamTools.some(t => t?.name === def.name))
  if (toInsert.length > 0) {
    if (browserIdx >= 0) rt.teamTools.splice(browserIdx, 0, ...toInsert)
    else rt.teamTools.push(...toInsert)
  }
}
