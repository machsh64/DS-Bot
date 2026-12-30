import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { carryPrefixReusableCompaction, isPrefixReusableCompaction } from './cache-prefix.js'
import { ScriptRunManager } from './code-mode/manager.js'
import { sanitizeLogSegment } from './code-mode/output.js'
import { ScriptWorkerPool } from './code-mode/sandbox-host.js'
import { ScriptSessionStore } from './code-mode/session-store.js'
import { renderDeltaBindings } from './code-mode/sdk-gen.js'
import {
  hasScriptToolCalls,
  hasUndeclaredToolCalls,
  projectDirectToolCallsForCodeMode,
  projectMessagesFromScriptRuns,
} from './code-mode/projection.js'
import { hasPtcExecutorSection, isPtcToolRoot } from './dsh-tools-compat.js'
import { serviceOf } from './services.js'
import { estimateTokens } from './text.js'
import { isHiddenPeerTurnFor } from './steer.js'
import { currentSession, isActiveTask } from './threads.js'

// Track native fallback disposers across plugin reloads without mutating DSH services.
const FALLBACKS_KEY = Symbol.for('ds-bot:code-mode-fallbacks')
const fallbackMap = () => (globalThis[FALLBACKS_KEY] ??= new WeakMap())

const ACTIVE_MODES = new Set(['layered', 'hybrid', 'script', 'code-only'])
// Only irreversible deletion / part-rollover / task-retirement reasons may delete script-logs;
// reversible/transient reasons ('idle-unload', 'archived', 'agent-archived', 'replace', 'shutdown', etc.)
// keep logs intact so unarchiving or remounting never loses spilled output pointers.
const PERMANENT_LOG_CLEANUP_REASONS = new Set([
  'bot-deleted',
  'room-deleted',
  'part-switched',
  'group-new-part',
  'task-archived',
  'task-pruned',
])

function emptyStopRetryReminder(mode, declaredTools) {
  const hasToolSearch = Array.isArray(declaredTools) && declaredTools.some(tool => tool?.name === 'tool_search')
  const discoverHint = hasToolSearch
    ? 'or use tool_search / searchTools(...) inside run_code to find them'
    : 'or use searchTools(...) inside run_code to find them'
  const scope = mode === 'hybrid' || mode === 'script'
    ? 'Tools that are not top-level must be called'
    : 'Workspace, shell, chat-history, and MCP tools are not top-level tools here — call them'
  return `[code-mode] Your previous response ended and no tool call arrived. ${scope} inside run_code via tools.<name>(args) (${discoverHint}). If you did not mean to call a tool, finish as you intended.`
}

// Fewest unexplained output tokens that count as a tool call the provider dropped.
const MIN_DROPPED_CALL_TOKENS = 16

// What an attempt that ended with `stop` and no tool call lost on the way, judged by the
// provider's own count: output tokens that are neither reasoning nor received text.
// Undefined when the provider does not report reasoning apart, so nothing can be told.
export function droppedOutputEvidence(usage, text) {
  const output = usage?.outputTokens
  const reasoning = usage?.reasoningTokens
  if (!Number.isFinite(output) || !Number.isFinite(reasoning)) return undefined
  let received = estimateTokens(text)
  // Scripts below CJK (Cyrillic, Arabic, Thai…) can take a token per character.
  for (const char of text) if (char > '\u007f' && char <= '\u2e7f') received += 0.66
  const visible = output - reasoning
  return visible - received >= MIN_DROPPED_CALL_TOKENS && visible >= received * 2
}

// Adds a stream chunk to what the attempt delivered: its text, or any other output.
function recordAttemptChunk(attempt, chunk) {
  if (chunk == null || typeof chunk !== 'object') return
  if (chunk.type === 'text-delta') {
    if (typeof chunk.text === 'string') attempt.text += chunk.text
  } else if (chunk.type === 'tool-call-delta') {
    attempt.hasOtherOutput = true
  } else if (chunk.type === 'block-start') {
    if (typeof chunk.blockType === 'string' && chunk.blockType !== 'text' && chunk.blockType !== 'reasoning') attempt.hasOtherOutput = true
  } else if (chunk.type === 'block-end') {
    const block = chunk.block
    if (block == null || typeof block !== 'object' || block.type === 'reasoning') return
    // A finished block repeats the text of its deltas.
    if (block.type === 'text') {
      if (typeof block.text === 'string' && !attempt.text.includes(block.text)) attempt.text += block.text
    } else attempt.hasOtherOutput = true
  }
}

export function deliverCodeModeNotice(agent, text, warn, images = []) {
  if (!agent || agent.ctx?.fiber?.disposed === true) return false
  const body = typeof text === 'string' ? text : String(text ?? '')
  if (body === '') return false
  const hasFollowup = typeof agent.followup === 'function'
  const hasInject = typeof agent.inject === 'function'
  const hasEnqueue = typeof agent.enqueue === 'function'
  if (!hasFollowup && !hasInject && !hasEnqueue) return false
  const message = createUserMessage({
    content: [{ type: 'text', text: body }, ...images],
    source: { kind: 'code-mode', internal: true },
  })
  try {
    let result
    if (agent.status === 'idle' && hasFollowup) {
      result = agent.followup(message)
    } else if (hasInject) {
      result = agent.inject(message)
    } else if (hasFollowup) {
      result = agent.followup(message)
    } else {
      result = agent.enqueue(message)
    }
    if (result && typeof result.catch === 'function') {
      result.catch(error => {
        warn?.('ds-bot: failed to deliver background script notice: %s', error)
      })
    }
    return true
  } catch (error) {
    warn?.('ds-bot: failed to deliver background script notice: %s', error)
    return false
  }
}

function collectPtcDispatchEvents(session) {
  if (!session) return []
  if (typeof session.eventAt === 'function' && Number.isInteger(session.seq) && session.seq > 0) {
    const events = []
    for (let seq = 0; seq < session.seq; seq += 1) {
      const ev = session.eventAt(seq)
      if (ev && (ev.type === 'tool/ptc-dispatch-start' || ev.type === 'tool/ptc-dispatch')) {
        events.push(ev)
      }
    }
    return events
  }
  if (typeof session.events === 'function') {
    const all = session.events()
    if (Array.isArray(all)) {
      return all.filter(ev => ev && (ev.type === 'tool/ptc-dispatch-start' || ev.type === 'tool/ptc-dispatch'))
    }
  }
  if (Array.isArray(session.events)) {
    return session.events.filter(ev => ev && (ev.type === 'tool/ptc-dispatch-start' || ev.type === 'tool/ptc-dispatch'))
  }
  return []
}

export function installBotCodeMode(rt, { ctx: scopeCtx = rt.ctx, plugin, config = {}, defaultEnabled = true }) {
  const scopes = new Map()
  const managers = new Map()
  const sessionStores = new Map()
  const storeKeys = new Map()
  const pendingSettlements = new Map()
  const disposedAgents = new WeakSet()
  const releasedAgents = new WeakSet()
  const fallbackKeys = new Map()
  const restoring = new WeakMap()
  const projectedMessages = new WeakMap()
  const attemptOutput = new Map()
  const retriedEmptyStop = new Map()
  const pendingEmptyStopRetries = new Map()
  const stepHadRunCode = new Map()
  // Sessions whose turn in progress still carries direct calls from before Code Mode.
  const legacyCallTurns = new Set()
  const fallbacks = fallbackMap()
  let sharedPool

  const trackPendingSettlement = (id, settledTask) => {
    if (typeof id !== 'string' || id === '' || settledTask === undefined || settledTask === null) return undefined
    const settled = Promise.resolve(settledTask).catch(() => {})
    let set = pendingSettlements.get(id)
    if (set === undefined) {
      set = new Set()
      pendingSettlements.set(id, set)
    }
    set.add(settled)
    void settled.finally(() => {
      const current = pendingSettlements.get(id)
      if (current === undefined) return
      current.delete(settled)
      if (current.size === 0) pendingSettlements.delete(id)
    })
    return settled
  }

  const getWorkerPool = () => {
    if (sharedPool === undefined) sharedPool = new ScriptWorkerPool({ idleTtlMs: 30_000 })
    return sharedPool
  }

  // A peer request changes which tools this turn may use, not the executor
  // installed on the underlying DM or group member Session.
  const routerSession = id => rt.isRouterPrimarySession?.(id, { includePeerTurns: true })
  const effectiveModeFor = id => {
    if (!rt.isBotSession(id)) return 'off'
    if (routerSession(id) || rt.workerOwners?.has(id)) return 'off'
    const self = rt.selfOf?.(id)
    const bot = self === undefined ? undefined : rt.botOf?.(self)
    if (bot !== undefined && rt.isLocalAgentRef?.(bot.model ?? bot.appliedModel) === true) return 'off'
    if (bot?.codeMode === 'off') return 'off'
    if (ACTIVE_MODES.has(bot?.codeMode)) return bot.codeMode
    if (!defaultEnabled) return 'off'
    return ACTIVE_MODES.has(config.mode) ? config.mode : 'layered'
  }

  const getUnloadedPacks = sessionId => {
    const self = rt.selfOf?.(sessionId)
    const bot = self === undefined ? undefined : rt.botOf?.(self)
    if (!bot || !Array.isArray(bot.packs) || bot.packs.length === 0) return []
    const items = rt.state?.capabilities?.items ?? {}
    const loaded = rt.loadedPacksOf?.(sessionId) ?? new Set()
    const out = []
    for (const packName of bot.packs) {
      if (loaded.has(packName)) continue
      const item = items[packName]
      if (!item) continue
      if (item.kind === 'mcp') {
        out.push({ packName, serverName: packName, prefix: `mcp__${packName}__` })
      } else if (item.kind === 'pack') {
        for (const child of item.items ?? []) {
          const childItem = items[child]
          if (childItem?.kind === 'mcp') {
            out.push({ packName, serverName: child, prefix: `mcp__${child}__` })
          }
        }
      }
    }
    return out
  }

  const clearFallback = (key, dispose = true, sessionId) => {
    if (sessionId !== undefined && fallbackKeys.get(sessionId)?.key === key) fallbackKeys.delete(sessionId)
    const entry = fallbacks.get(key)
    if (entry === undefined) return
    fallbacks.delete(key)
    if (!dispose) return
    const selectors = []
    if (typeof scopeCtx.tools.selectBaseRoot === 'function') selectors.push(() => scopeCtx.tools.selectBaseRoot(key))
    if (typeof scopeCtx.tools.selectExecutor === 'function') selectors.push(() => scopeCtx.tools.selectExecutor(key))
    if (selectors.length > 0) {
      const matched = selectors.some((select) => {
        try { return select() === entry.executor } catch { return false }
      })
      if (matched) return entry.dispose()
      // Even if another executor replaced ours, still dispose our own fallback fiber.
      try {
        const done = entry.fiber?.dispose?.()
        return done !== null && done !== undefined && typeof done.then === 'function' ? Promise.resolve(done).catch(() => {}) : undefined
      } catch { /* ignore fallback disposal error */ }
      return
    }
    return entry.dispose()
  }

  // DSH's tools.setExecutor() / tools.setRoot() leaves a disposed scope fail-closed
  // rather than falling back to the root registry. Re-mount a native fallback on the Agent's own
  // context so live Sessions keep working after losing Bot ownership, turning off codeMode, or unload.
  const restoreNative = async (id, agent, key) => {
    if (agent === undefined || key === undefined || disposedAgents.has(agent) || releasedAgents.has(agent)) return
    const createFallback = typeof scopeCtx.tools.setRoot === 'function'
      ? (plugin.createFallbackRegistry ?? plugin.createFallbackExecutor)
      : (plugin.createFallbackExecutor ?? plugin.createFallbackRegistry)
    if (typeof createFallback !== 'function' || typeof agent.ctx?.plugin !== 'function') return
    if (agent.ctx.fiber?.disposed === true) return
    try {
      if (typeof scopeCtx.tools.selectExecutor === 'function') {
        const selected = scopeCtx.tools.selectExecutor(key)
        // A PTC root refuses direct tool calls and its synthesized run_code
        // cannot be restricted. Override only the Router's own Agent scope.
        if (!routerSession(id) || !hasPtcExecutorSection(selected?.sections)) return
      } else {
        const entries = scopeCtx.tools.getAll(key)
        if (!routerSession(id) || !isPtcToolRoot(entries)) return
      }
    } catch { /* expected: scope is currently unavailable and needs a native fallback */ }
    try {
      let fiber
      fiber = agent.ctx.plugin({
        name: 'ds-bot-code-mode-fallback',
        inject: ['tools'],
        apply(child) {
          if (scopes.get(id)?.agent === agent || disposedAgents.has(agent) || releasedAgents.has(agent)) {
            void fiber?.dispose?.().catch?.(() => {})
            return
          }
          const executor = createFallback(child)
          const disposeExecutor = typeof child.tools.setRoot === 'function'
            ? child.tools.setRoot(executor)
            : child.tools.setExecutor(executor)
          fallbackKeys.set(id, { agent, key })
          fallbacks.set(key, {
            executor,
            fiber,
            dispose: () => {
              // Dispose the tools.setRoot() / tools.setExecutor() effect synchronously so a same-tick re-scope succeeds.
              disposeExecutor?.()
              try {
                const done = fiber?.dispose?.()
                return done !== null && done !== undefined && typeof done.then === 'function' ? Promise.resolve(done).catch(() => {}) : undefined
              } catch { /* ignore fallback disposal error */ }
            },
          })
        },
      })
      await fiber
    } catch { /* Agent context is already disposing or replaced */ }
    // A mask pass during teardown saw a temporarily unavailable registry.
    // Re-enumerate inherited tools once the replacement root is installed.
    if (routerSession(id) && fallbackKeys.get(id)?.agent === agent) rt.syncScopedSession?.(id)
  }

  const sanitizeStoreKey = raw => String(raw ?? 'default').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'default'

  const storeKeyFor = id => {
    const taskOwner = rt.taskOwners?.get?.(id)
    if (taskOwner?.taskId) return `task-${taskOwner.taskId}`
    const groupOwner = rt.groupOwners?.get?.(id)
    if (groupOwner?.roomId && groupOwner?.botId) return `group-${groupOwner.roomId}-${groupOwner.botId}`
    const chatBotId = rt.chatOwners?.get?.(id)
    if (chatBotId) return `bot-${chatBotId}`
    const pastOwner = rt.pastOwners?.get?.(id)
    if (pastOwner?.roomId && pastOwner?.botId) return `group-${pastOwner.roomId}-${pastOwner.botId}`
    if (pastOwner?.botId) return `bot-${pastOwner.botId}`
    return `session-${id}`
  }

  const disposeSessionManager = id => {
    // Only stop active/background script runs here; keep durable ScriptSessionStore intact
    // across mode off->on toggles, part rollovers (new sessionId), idle unloads, and restarts.
    const manager = managers.get(id)
    if (manager === undefined) return
    managers.delete(id)
    try {
      manager.disposeSession(id)
      manager.disposeAll()
    } catch (error) {
      rt.warn?.('ds-bot: disposing code-mode run manager for %s failed: %s', id, error)
    }
  }

  const storeDir = rt.home ? join(rt.home, 'script-stores') : undefined
  const logDir = rt.home ? join(rt.home, 'script-logs') : undefined
  const storeFileName = key => `${sanitizeStoreKey(key)}.json`
  const sanitizeLogSession = id => sanitizeLogSegment(id, 'session')
  // Pre-upgrade live sessions with 81..255-byte IDs may still have logs under the
  // unsliced sanitized directory name; keep them while live and clean them on release.
  const legacyLogSession = id => {
    const clean = String(id ?? '').replace(/[^a-zA-Z0-9._-]/g, '_')
    return /^\.*$/.test(clean) || clean.length > 255 ? undefined : clean
  }
  // Task and unowned Sessions lose their store when they are released, so it never reaches the disk.
  const isDurableStoreKey = key => key.startsWith('bot-') || key.startsWith('group-')
  // Writes here are synchronous, so holding the lease when one starts is enough.
  const canWriteTeam = () => rt.readOnly?.() === undefined
    && (typeof rt.teamWriteAccess !== 'function' || rt.teamWriteAccess() !== undefined)
    && (typeof rt.teamWriteLease !== 'function' || rt.teamWriteLease() !== undefined)

  const evictEphemeralStoreFor = id => {
    // By now the task may be gone from the team, and with it what storeKeyFor() goes by.
    const key = storeKeys.get(id) ?? storeKeyFor(id)
    storeKeys.delete(id)
    if (!isDurableStoreKey(key)) sessionStores.delete(key)
  }

  const collectActiveLogSessions = ({ ignoreTaskSessionId } = {}) => {
    const active = new Set()
    const keep = sid => {
      if (typeof sid === 'string' && sid !== '') {
        active.add(sanitizeLogSession(sid))
        const legacy = legacyLogSession(sid)
        if (legacy !== undefined) active.add(legacy)
      }
    }
    for (const sid of scopes.keys()) keep(sid)
    for (const sid of managers.keys()) keep(sid)
    for (const sid of fallbackKeys.keys()) keep(sid)
    for (const sid of rt.chatOwners?.keys?.() ?? []) keep(sid)
    for (const sid of rt.groupOwners?.keys?.() ?? []) keep(sid)
    for (const sid of rt.taskOwners?.keys?.() ?? []) keep(sid)
    for (const sid of rt.roomOwners?.keys?.() ?? []) keep(sid)
    for (const [id, bot] of Object.entries(rt.state?.bots ?? {})) {
      const botId = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : id
      keep(rt.chatOf?.(botId) ?? currentSession(bot) ?? botId)
      // Keep every background task still present in bot.tasks (including finished tasks
      // awaiting archiving or pruning) so reversible unloads/restarts never break their
      // log pointers; only omit a terminal task explicitly being retired via task-archived.
      for (const task of bot?.tasks ?? []) {
        if (!task) continue
        if (ignoreTaskSessionId !== undefined && task.sessionId === ignoreTaskSessionId && !isActiveTask(task)) continue
        keep(task.sessionId)
      }
    }
    for (const [id, room] of Object.entries(rt.state?.rooms ?? {})) {
      const roomId = typeof room?.id === 'string' && room.id !== '' ? room.id : id
      keep(rt.sessionOfRoom?.(room) ?? (typeof room?.sessionId === 'string' && room.sessionId !== '' ? room.sessionId : roomId))
      const members = new Set(Array.isArray(room?.members) ? room.members : [])
      for (const [botId, sid] of Object.entries(room?.sessions ?? {})) {
        if (members.has(botId)) keep(sid)
      }
    }
    for (const [oldSid, sw] of Object.entries(rt.state?.switching ?? {})) {
      keep(oldSid)
      keep(sw?.next)
    }
    return active
  }

  const removeSessionLogs = (id, { reason } = {}) => {
    if (logDir === undefined || typeof id !== 'string' || id === '' || rt.hasLoaded?.() === false || !canWriteTeam()) return
    // Never delete logs for a session that is live in runtime registries or owned by an active agent.
    if (scopes.has(id) || managers.has(id) || fallbackKeys.has(id) || rt.agentOf?.(id) !== undefined) return
    const dirNames = new Set([sanitizeLogSession(id)])
    const legacy = legacyLogSession(id)
    if (legacy !== undefined) dirNames.add(legacy)
    const active = collectActiveLogSessions({
      ignoreTaskSessionId: reason === 'task-archived' ? id : undefined,
    })
    let removedAny = false
    for (const dirName of dirNames) {
      if (active.has(dirName)) continue
      try {
        rmSync(join(logDir, dirName), { recursive: true, force: true })
        removedAny = true
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          rt.warn?.('ds-bot: removing script logs for %s failed: %s', id, error)
        }
      }
    }
    if (removedAny) prunedLogs = undefined
  }

  // The team state decides which stores and script-logs live: a Bot or group may be deleted
  // while its files are not in memory, for example right after a restart.
  let prunedOwners
  let prunedLogs
  const pruneDeletedOwnerStores = () => {
    if ((storeDir === undefined && logDir === undefined) || rt.hasLoaded?.() !== true || !canWriteTeam()) return
    const bots = Object.keys(rt.state.bots)
    // A member that leaves a group loses its conversation there, so its store goes too.
    const members = Object.values(rt.state.rooms).flatMap(room => (room.members ?? []).map(botId => `group-${room.id}-${botId}`))
    if (storeDir !== undefined) {
      const owners = JSON.stringify([bots, members])
      if (owners !== prunedOwners) {
        const live = new Set([
          ...bots.map(botId => `bot-${botId}`),
          ...members,
        ].map(storeFileName))
        try {
          for (const [key, store] of sessionStores) {
            if (!isDurableStoreKey(key) || live.has(storeFileName(key))) continue
            sessionStores.delete(key)
            store.destroy()
          }
          for (const name of readdirSync(storeDir)) {
            // A name with `.json.tmp.` is what a write cut short by a crash left.
            if (/^(?:bot|group|task|session)-.*\.json(?:\.tmp\..*)?$/.test(name) && !live.has(name)) {
              rmSync(join(storeDir, name), { force: true })
            }
          }
          prunedOwners = owners
        } catch (error) {
          if (error?.code === 'ENOENT') prunedOwners = owners
          else rt.warn?.('ds-bot: removing the script stores of deleted Bots failed: %s', error)
        }
      }
    }
    if (logDir !== undefined) {
      const liveLogSessions = collectActiveLogSessions()
      const logSnapshot = JSON.stringify([...liveLogSessions].sort())
      if (logSnapshot !== prunedLogs) {
        try {
          for (const entry of readdirSync(logDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue
            if (!liveLogSessions.has(entry.name)) {
              rmSync(join(logDir, entry.name), { recursive: true, force: true })
            }
          }
          prunedLogs = logSnapshot
        } catch (error) {
          if (error?.code === 'ENOENT') prunedLogs = logSnapshot
          else rt.warn?.('ds-bot: removing orphaned script logs failed: %s', error)
        }
      }
    }
  }

  const releaseEntry = async (id, held, { restore, disposeManager = false }) => {
    if (scopes.get(id) === held) scopes.delete(id)
    trackPendingSettlement(id, held.executor?.settled)
    if (disposeManager && !scopes.has(id)) disposeSessionManager(id)
    // Detach executor synchronously before async scope disposal so rapid off -> active
    // toggles on the same agent key never race or overlap tools.setExecutor() slots.
    let detachedSync = false
    try {
      if (typeof held.executor?.disposeSync === 'function') {
        held.executor.disposeSync()
        detachedSync = true
      }
    } catch (error) {
      rt.warn?.('ds-bot: synchronously detaching code-mode executor for %s failed: %s', id, error)
    }
    // Mount the native fallback immediately after synchronous detach (before awaiting
    // held.scope.dispose()) so live Agents never suffer a transient fail-closed gap.
    const restoreTask = restore && detachedSync && scopes.get(id)?.agent !== held.agent
      ? restoreNative(id, held.agent, held.key)
      : undefined
    try {
      await held.scope.dispose()
    } catch (error) {
      rt.warn?.('ds-bot: disposing code-mode scope for %s failed: %s', id, error)
    }
    if (restoreTask !== undefined) await restoreTask
    if (restore && scopes.get(id)?.agent !== held.agent) await restoreNative(id, held.agent, held.key)
  }

  const deliverBackgroundNotice = (sessionId, text, images) => {
    const agent = scopes.get(sessionId)?.agent ?? scopeCtx.get?.('agents')?.get?.(sessionId)
    if (!agent || disposedAgents.has(agent) || releasedAgents.has(agent)) return false
    // A tool result is masked on its way to the model. A notice does not go that way.
    return deliverCodeModeNotice(agent, rt.redactSecrets?.(text) ?? text, (_fmt, error) => {
      rt.warn?.('ds-bot: failed to deliver background script notice to %s: %s', sessionId, error)
    }, images)
  }

  const onBackgroundComplete = ({ sessionId, toolCallId, status, blocks, closingLine, error }) => {
    const textParts = [
      `[Background script ${toolCallId} ${status}]`,
      ...(blocks ?? []).filter(b => b.type === 'text').map(b => b.text),
      closingLine,
      error ? `Error: ${error}` : '',
    ].filter(Boolean)
    deliverBackgroundNotice(sessionId, textParts.join('\n'), (blocks ?? []).filter(b => b.type === 'image'))
  }

  const onNotify = ({ sessionId, toolCallId, message }) => {
    deliverBackgroundNotice(sessionId, `[Script notify (${toolCallId})]: ${message}`)
  }

  const getSessionStore = id => {
    const key = storeKeyFor(id)
    storeKeys.set(id, key)
    let store = sessionStores.get(key)
    if (store === undefined) {
      store = new ScriptSessionStore({
        redact: rt.redactSecrets,
        filePath: storeDir !== undefined && isDurableStoreKey(key) ? join(storeDir, storeFileName(key)) : undefined,
        canPersist: canWriteTeam,
        onPersistError: (op, error) => {
          rt.warn?.('ds-bot: failed to %s code-mode store for %s: %s', op, key, error)
        },
      })
      sessionStores.set(key, store)
    }
    return store
  }

  const getSessionManager = id => {
    let manager = managers.get(id)
    if (manager === undefined) {
      manager = new ScriptRunManager({
        foregroundWaitMs: config.foregroundWaitMs,
        onBackgroundComplete,
        onNotify,
      })
      managers.set(id, manager)
    }
    return manager
  }

  const policyFingerprintFor = sessionId => {
    const hidden = [...(rt.hiddenToolsFor?.(sessionId) ?? [])].sort()
    const offPrefixes = [...(rt.connectorOffFor?.(rt.selfOf?.(sessionId)) ?? [])].sort()
    return `${hidden.join(',')}|${offPrefixes.join(',')}`
  }

  const connectedToolsOf = (sessionId, tools) => {
    const prefixes = rt.connectorOffFor?.(rt.selfOf?.(sessionId)) ?? []
    return prefixes.length === 0 ? tools : tools.filter(tool => !prefixes.some(prefix => prefix && tool.name.startsWith(prefix)))
  }

  // The tools a Bot may be told of. With Code Mode on, the tools cannot be listed where the masks of
  // tools.js would hide the others, so each text that names tools goes through this.
  const visibleToolsOf = (sessionId, tools) => {
    const hidden = rt.hiddenToolsFor?.(sessionId)
    const botId = rt.selfOf?.(sessionId)
    const blocked = botId ? rt.pluginToolBlockerFor?.(botId) : undefined
    return connectedToolsOf(sessionId, tools).filter(tool => !hidden?.has(tool.name) && !blocked?.(tool.name))
  }

  const scopeCodeMode = agent => {
    const id = agent?.session?.id
    if (id === undefined) return
    const held = scopes.get(id)
    const mode = effectiveModeFor(id)
    if (mode === 'off') {
      if (!held && restoring.has(agent)) return restoring.get(agent)
      let pending
      if (held === undefined) {
        disposeSessionManager(id)
        if (!routerSession(id) || !agent.ctx || fallbackKeys.get(id)?.agent === agent) return
        pending = restoreNative(id, agent, scopeOf(agent.ctx))
      } else {
        pending = releaseEntry(id, held, { restore: true, disposeManager: true })
      }
      const ready = pending.finally(() => {
        if (restoring.get(agent) === ready) restoring.delete(agent)
      })
      restoring.set(agent, ready)
      return ready
    }
    if (held?.agent === agent && held.mode === mode) {
      // Policy changes (Main Bot promotion/demotion, hidden tools, connector revocations)
      // must invalidate the static SDK cache without tearing down active script runs.
      const nextPolicyFp = policyFingerprintFor(id)
      if (held.policyFingerprint !== nextPolicyFp) {
        held.policyFingerprint = nextPolicyFp
        held.executor?.invalidatePrefixLock?.(id, 'policy')
      }
      return
    }
    if (held !== undefined) {
      // Synchronously detach prior executor before re-mounting on the same agent key;
      // the session's ScriptRunManager stays intact so active/background runs survive hot-switches.
      scopes.delete(id)
      const priorSettled = trackPendingSettlement(id, held.executor?.settled)
      try {
        held.executor?.disposeSync?.()
      } catch (error) {
        rt.warn?.('ds-bot: detaching replaced code-mode executor for %s failed: %s', id, error)
      }
      // A script that outlives the switch calls tools and hears of approvals through this scope.
      void Promise.resolve(priorSettled).then(() => held.scope.dispose()).catch(error => {
        rt.warn?.('ds-bot: disposing replaced code-mode scope for %s failed: %s', id, error)
      })
    }
    const key = scopeOf(agent.ctx)
    if (key === undefined) throw new Error('DS Bot code-mode requires an Agent registration scope')
    releasedAgents.delete(agent)
    clearFallback(key, true, id)
    const scope = createScope(scopeCtx, key)
    const hadManager = managers.has(id)
    const manager = getSessionManager(id)
    const effectiveConfig = { ...config, mode }
    const canYieldOnSteer = (sessionId) => {
      if (sessionId === undefined || rt.readOnly?.() !== undefined) return false
      if (rt.groupOwners?.has(sessionId) || rt.taskOwners?.has(sessionId)) return false
      const botId = rt.chatOwners?.get(sessionId)
      if (botId === undefined) return rt.agentOf?.(sessionId) !== undefined
      if (typeof rt.chatOf === 'function' && rt.chatOf(botId) !== sessionId) return false
      if (isHiddenPeerTurnFor(rt, sessionId)) return false
      if (rt.isHandingOff?.(sessionId) || rt.mustIsolateHiddenWork?.(rt.botOf?.(botId), sessionId)) return false
      // Do not gate on waitsForApproval: waitWithApprovalPause defers yielding via
      // yieldPending while run.pauseDepth > 0 and yields as soon as approval resolves.
      return true
    }
    try {
      const policyFingerprint = policyFingerprintFor(id)
      const executor = plugin.apply(scope.ctx, effectiveConfig, {
        filterTools: tools => visibleToolsOf(id, tools),
        filterConnectorTools: tools => connectedToolsOf(id, tools),
        policyFingerprint: () => policyFingerprintFor(id),
        workerPool: getWorkerPool(),
        manager,
        sessionStore: getSessionStore(id),
        logDir,
        redactSecrets: rt.redactSecrets,
        getUnloadedPacks,
        canYieldOnSteer,
        onBackgroundComplete,
        onNotify,
      })
      scopes.set(id, { agent, key, scope, mode, executor, policyFingerprint })
    } catch (error) {
      if (!hadManager) disposeSessionManager(id)
      void Promise.resolve().then(() => scope.dispose()).catch(disposeError => {
        rt.warn?.('ds-bot: disposing failed code-mode scope for %s failed: %s', id, disposeError)
      })
      throw error
    }
  }

  const projectCodeModeHistory = (messages, events) => projectMessagesFromScriptRuns(messages, events)
  rt.scopeCodeMode = scopeCodeMode
  rt.codeModeFor = effectiveModeFor
  rt.codeModeDeltaFor = (sessionId, newToolSchemas) => {
    const mode = effectiveModeFor(sessionId)
    if (mode === 'off' || !Array.isArray(newToolSchemas) || newToolSchemas.length === 0) return ''
    return renderDeltaBindings(visibleToolsOf(sessionId, newToolSchemas), mode)
  }
  rt.projectCodeModeHistory = projectCodeModeHistory

  const resolveSession = sessionId => (
    scopes.get(sessionId)?.agent?.session
    ?? fallbackKeys.get(sessionId)?.agent?.session
    ?? scopeCtx.get?.('agents')?.get?.(sessionId)?.session
    ?? scopeCtx.get?.('sessions')?.get?.(sessionId)
    ?? rt.ctx?.get?.('agents')?.get?.(sessionId)?.session
    ?? rt.ctx?.get?.('sessions')?.get?.(sessionId)
  )

  const resolveLlm = () => serviceOf(scopeCtx, 'llm') ?? serviceOf(rt.ctx, 'llm')

  const clearEmptyStopState = id => {
    attemptOutput.delete(id)
    retriedEmptyStop.delete(id)
    pendingEmptyStopRetries.delete(id)
    stepHadRunCode.delete(id)
    legacyCallTurns.delete(id)
  }

  const toolNamesFingerprint = tools => (
    Array.isArray(tools) ? tools.map(tool => (typeof tool?.name === 'string' ? tool.name : '')).join('\0') : ''
  )

  const projectCodeModeRequest = options => {
    const sessionId = options.sessionId
    if (!rt.isBotSession?.(sessionId)) return undefined
    const mode = effectiveModeFor(sessionId)
    const incoming = options.messages
    const toolsKey = toolNamesFingerprint(options.tools)
    if (mode === 'off') {
      clearEmptyStopState(sessionId)
      if (Array.isArray(options.tools) && options.tools.some(tool => tool?.name === 'run_code')) return undefined
      if (!hasScriptToolCalls(incoming)) return undefined
      const events = collectPtcDispatchEvents(resolveSession(sessionId))
      const projector = typeof rt.projectCodeModeHistory === 'function' ? rt.projectCodeModeHistory : projectCodeModeHistory
      const projected = projector(incoming, events)
      if (projected === incoming) return undefined
      projectedMessages.set(projected, toolsKey)
      rt.carryUsageTag?.(incoming, projected)
      return carryPrefixReusableCompaction(options, { ...options, messages: projected })
    }
    const declaredTools = Array.isArray(options.tools) ? options.tools : []
    const hasRunCode = declaredTools.some(tool => tool?.name === 'run_code')
    const isCompaction = isPrefixReusableCompaction(options)
    if (!isCompaction) {
      stepHadRunCode.set(sessionId, hasRunCode)
    }
    let nextMessages = incoming
    if (hasRunCode && hasUndeclaredToolCalls(incoming, declaredTools)) {
      nextMessages = projectDirectToolCallsForCodeMode(incoming, declaredTools)
      // Kept for the turn: a downstream rewriter re-enters with the calls already projected.
      if (!isCompaction) legacyCallTurns.add(sessionId)
    }
    if (!isCompaction && hasRunCode && pendingEmptyStopRetries.has(sessionId)) {
      const reminderText = emptyStopRetryReminder(mode, declaredTools)
      const tail = nextMessages.at(-1)
      if (tail?.source?.kind === 'code-mode' && tail?.source?.emptyStopRetry === true) {
        if (tail.content?.[0]?.text !== reminderText) {
          nextMessages = [
            ...nextMessages.slice(0, -1),
            createUserMessage({
              content: [{ type: 'text', text: reminderText }],
              source: { kind: 'code-mode', internal: true, emptyStopRetry: true },
            }),
          ]
        }
      } else {
        nextMessages = [
          ...nextMessages,
          createUserMessage({
            content: [{ type: 'text', text: reminderText }],
            source: { kind: 'code-mode', internal: true, emptyStopRetry: true },
          }),
        ]
      }
    }
    if (nextMessages === incoming) return undefined
    projectedMessages.set(nextMessages, toolsKey)
    rt.carryUsageTag?.(incoming, nextMessages)
    return carryPrefixReusableCompaction(options, { ...options, messages: nextMessages })
  }

  const hasAnyToolCall = messages => {
    for (const message of messages) {
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block?.type === 'tool-call') return true
      }
    }
    return false
  }

  // Project tool history in both directions on the fly without mutating persisted logs:
  // - `off` mode: project prior script runs into direct tool calls;
  // - active Code Mode: project legacy undeclared direct calls into `run_code` calls and
  //   append one-shot reminders when an empty-stop retry fires after a silent upstream drop.
  scopeCtx.on?.('llm/stream', function projectCodeModeHistoryOnStream(options, next) {
    const incoming = options?.messages
    const isReusableCompaction = isPrefixReusableCompaction(options)
    if (
      rt.isCacheAffinityRewritten?.(options)
      || options?.sessionId === undefined
      || (!isReusableCompaction && (options?.purpose !== undefined || rt.ownRequest?.(options)))
      || !Array.isArray(incoming)
      || incoming.length === 0
    ) {
      return next()
    }
    const toolsKey = toolNamesFingerprint(options.tools)
    if (projectedMessages.get(incoming) === toolsKey) return next()
    const llm = resolveLlm()
    if (typeof llm?.stream !== 'function') return next()
    if (rt.hasLoaded?.() === false && typeof rt.load === 'function') {
      const hasRunCode = Array.isArray(options.tools) && options.tools.some(tool => tool?.name === 'run_code')
      if (!hasRunCode && !pendingEmptyStopRetries.has(options.sessionId) && !hasAnyToolCall(incoming)) {
        return next()
      }
      return (async function* projectAfterLoad() {
        await rt.load()
        const rewritten = projectCodeModeRequest(options)
        yield* rewritten === undefined ? next() : llm.stream(rewritten)
      })()
    }
    const rewritten = projectCodeModeRequest(options)
    return rewritten === undefined ? next() : llm.stream(rewritten)
  }, { prepend: true })

  const offAssistantStream = typeof scopeCtx.on === 'function'
    ? scopeCtx.on('agent/assistant-stream', ({ agent, frame } = {}) => {
        const id = agent?.id
        if (id === undefined || frame === undefined) return
        if (frame.type === 'start') {
          attemptOutput.set(id, {
            attemptId: frame.attemptId,
            turn: frame.turn,
            step: frame.step,
            text: '',
            hasOtherOutput: false,
          })
          const pendingStep = pendingEmptyStopRetries.get(id)
          if (pendingStep !== undefined && pendingStep !== `${frame.turn}:${frame.step}`) {
            pendingEmptyStopRetries.delete(id)
          }
          return
        }
        if (frame.type === 'chunk') {
          const current = attemptOutput.get(id)
          if (current !== undefined && current.attemptId === frame.attemptId) recordAttemptChunk(current, frame.chunk)
          return
        }
        if (frame.type === 'end' && frame.outcome?.kind === 'committed' && frame.outcome?.eventType === 'assistant/message') {
          const current = attemptOutput.get(id)
          if (current !== undefined && current.attemptId === frame.attemptId) {
            pendingEmptyStopRetries.delete(id)
          }
        }
      })
    : undefined

  const offRequestFinish = typeof scopeCtx.on === 'function'
    ? scopeCtx.on('agent/request-finish', async (payload, next) => {
        const upstream = await next()
        if (upstream !== undefined) return upstream
        const id = payload?.agent?.id
        const reasonKind = payload?.reason?.kind
        if (typeof id === 'string' && id !== '' && reasonKind !== 'error') {
          pendingEmptyStopRetries.delete(id)
        }
        if (reasonKind !== 'stop' || payload?.signal?.aborted === true) return undefined
        if (
          typeof id !== 'string'
          || id === ''
          || !rt.isBotSession?.(id)
          || effectiveModeFor(id) === 'off'
          || stepHadRunCode.get(id) !== true
          || !legacyCallTurns.has(id)
        ) {
          return undefined
        }
        const seen = attemptOutput.get(id)
        if (
          seen === undefined
          || seen.attemptId !== payload.attemptId
          || seen.turn !== payload.turn
          || seen.step !== payload.step
          || seen.hasOtherOutput === true
        ) {
          return undefined
        }
        // Text with nothing missing is a reply. An empty stop with nothing missing is a Bot
        // that chose to end silently; one that cannot be told is retried.
        const dropped = droppedOutputEvidence(payload.usage, seen.text)
        if (dropped !== true && (dropped === false || seen.text.trim() !== '')) return undefined
        const stepKey = `${payload.turn}:${payload.step}`
        if (retriedEmptyStop.get(id) === stepKey) return undefined
        retriedEmptyStop.set(id, stepKey)
        pendingEmptyStopRetries.set(id, stepKey)
        rt.warn?.('ds-bot: code-mode step stopped without its tool call for %s (turn %d step %d); retrying once with run_code reminder', id, payload.turn, payload.step)
        return { kind: 'retry' }
      })
    : undefined

  const sync = () => {
    pruneDeletedOwnerStores()
    for (const agent of serviceOf(scopeCtx, 'agents')?.list?.() ?? []) {
      try {
        scopeCodeMode(agent)?.catch(error => rt.warn?.('ds-bot: restoring native tools for %s failed: %s', agent.session.id, error))
      } catch (error) {
        rt.warn?.('ds-bot: scoping code-mode for %s failed: %s', agent?.session?.id, error)
      }
    }
  }
  const offSaved = rt.onSaved(sync)
  const offLoaded = rt.onLoad?.(pruneDeletedOwnerStores)
  // The host that held the team until now may have written these stores after they were read here.
  const offAdopted = rt.onAdopted?.(() => {
    // The host that wrote before may have deleted a Bot and closed before it removed the store.
    prunedOwners = undefined
    prunedLogs = undefined
    pruneDeletedOwnerStores()
    for (const store of sessionStores.values()) store.reload()
  })
  const offReleased = rt.onSessionReleased?.((id, { agent, reason } = {}) => {
    const held = scopes.get(id)
    const trackedFallback = fallbackKeys.get(id)
    const isStaleAgentRelease = agent !== undefined && (
      (held !== undefined && held.agent !== agent)
      || (held === undefined && trackedFallback !== undefined && trackedFallback.agent !== agent)
    )
    const targetAgent = agent ?? held?.agent ?? trackedFallback?.agent
    if (targetAgent !== undefined) releasedAgents.add(targetAgent)
    if (!isStaleAgentRelease) clearEmptyStopState(id)
    const tasks = []
    if (held !== undefined && (agent === undefined || held.agent === agent)) {
      tasks.push(releaseEntry(id, held, { restore: false, disposeManager: true }))
    } else if (held === undefined && (agent === undefined || trackedFallback?.agent === agent || trackedFallback === undefined)) {
      disposeSessionManager(id)
    }
    if (!isStaleAgentRelease) evictEphemeralStoreFor(id)
    const key = isStaleAgentRelease
      ? (agent.ctx === undefined ? undefined : scopeOf(agent.ctx))
      : (held?.key ?? trackedFallback?.key ?? (targetAgent?.ctx === undefined ? undefined : scopeOf(targetAgent.ctx)))
    // Archived Agents stay alive in DSH without firing `agent/disposed`, so actively dispose
    // any mounted native fallback fiber instead of dropping its only disposer.
    if (key !== undefined) {
      const fallbackTask = clearFallback(key, true, isStaleAgentRelease ? undefined : id)
      if (fallbackTask !== undefined) tasks.push(fallbackTask)
    }
    const shouldPruneLogs = !isStaleAgentRelease && PERMANENT_LOG_CLEANUP_REASONS.has(reason)
    const trackedSettlements = shouldPruneLogs ? [...(pendingSettlements.get(id) ?? [])] : []
    if (shouldPruneLogs && trackedSettlements.length > 0) {
      const allSettled = Promise.all(trackedSettlements).catch(() => {})
      let timer
      const bounded = Promise.race([
        allSettled,
        new Promise(resolve => {
          timer = setTimeout(resolve, 5_000)
          timer.unref?.()
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer)
      })
      tasks.push(bounded)
      void allSettled.then(() => {
        removeSessionLogs(id, { reason })
      })
    }
    if (tasks.length > 0) {
      return Promise.all(tasks).then(() => {
        if (shouldPruneLogs) removeSessionLogs(id, { reason })
      })
    }
    if (shouldPruneLogs) removeSessionLogs(id, { reason })
    return undefined
  })
  const offUnarchiving = rt.onSessionUnarchiving?.(async (id, { agent } = {}) => {
    const targetAgent = agent ?? serviceOf(scopeCtx, 'agents')?.get?.(id)
    if (targetAgent === undefined) return
    releasedAgents.delete(targetAgent)
    if (disposedAgents.has(targetAgent) || rt.isBotSession?.(id)) return
    // Idempotent even across plugin hot-reloads: `restoreNative` returns immediately when
    // `tools.selectExecutor(key)` already resolves, and remounts a native fallback when
    // an earlier code-mode scope teardown left the live Agent's executor slot fail-closed.
    const key = targetAgent.ctx === undefined ? undefined : scopeOf(targetAgent.ctx)
    if (key !== undefined) await restoreNative(id, targetAgent, key)
  })
  scopeCtx.on('agent/disposed', ({ agent }) => {
    if (agent !== undefined) {
      disposedAgents.add(agent)
      releasedAgents.delete(agent)
    }
    const id = agent?.session?.id
    if (id !== undefined) {
      const held = scopes.get(id)
      const trackedFallback = fallbackKeys.get(id)
      const isStaleDisposed = agent !== undefined && (
        (held !== undefined && held.agent !== agent)
        || (held === undefined && trackedFallback !== undefined && trackedFallback.agent !== agent)
      )
      if (held !== undefined && held.agent === agent) {
        void releaseEntry(id, held, { restore: false, disposeManager: true })
      } else if (held === undefined && trackedFallback?.agent === agent) {
        disposeSessionManager(id)
      }
      evictEphemeralStoreFor(id)
      if (!isStaleDisposed) clearEmptyStopState(id)
      if (trackedFallback?.agent === agent) fallbackKeys.delete(id)
    }
    const key = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (key !== undefined) clearFallback(key, false, id)
  })
  const offCompactionEvent = typeof scopeCtx.on === 'function'
    ? scopeCtx.on('session/event', (session, event) => {
        // A summary rewrites the history, so the prompt is sent anew anyway. A prune only replaces
        // old tool results after it, and must not cost the cached prompt.
        if (session?.id && event?.type === 'compaction/summary') {
          scopes.get(session.id)?.executor?.invalidatePrefixLock?.(session.id, event.type)
        }
        if (session?.id && event?.type === 'turn/end') {
          clearEmptyStopState(session.id)
        }
      })
    : undefined

  scopeCtx.effect(() => async () => {
    offSaved()
    offLoaded?.()
    offAdopted?.()
    offAssistantStream?.()
    offRequestFinish?.()
    offCompactionEvent?.()
    offReleased?.()
    offUnarchiving?.()
    attemptOutput.clear()
    retriedEmptyStop.clear()
    pendingEmptyStopRetries.clear()
    stepHadRunCode.clear()
    legacyCallTurns.clear()
    fallbackKeys.clear()
    if (rt.scopeCodeMode === scopeCodeMode) rt.scopeCodeMode = undefined
    if (rt.codeModeFor === effectiveModeFor) rt.codeModeFor = undefined
    if (rt.codeModeDeltaFor !== undefined) rt.codeModeDeltaFor = undefined
    if (rt.projectCodeModeHistory === projectCodeModeHistory) rt.projectCodeModeHistory = undefined
    const entries = [...scopes.entries()]
    await Promise.all(entries.map(([id, held]) => releaseEntry(id, held, { restore: true, disposeManager: true })))
    pendingSettlements.clear()
    for (const id of managers.keys()) disposeSessionManager(id)
    sharedPool?.dispose()
    sharedPool = undefined
  }, 'ds-bot: code-mode scopes')
  sync()
}
