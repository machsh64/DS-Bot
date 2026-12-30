// Internal zero-token Watch engines + Watchdog:
//   - `session`  : observes a Bot's session lifecycle (`turn_done`, `idle`, `blocked`, `error`, `reply`, `part_switch`)
//   - `work`     : observes a delegated work (`#W…`) lifecycle (`completed`, `blocked`, `failed`, `stale`)
//   - `room`     : observes a group chat (`message`, `member_done`, `goal_change`, `task_change`)
//   - `watchdog` : detects stalled active Bot turns or works exceeding `staleAfterSec` with no progress
//
// Invariants:
//   - Zero LLM overhead; purely driven by host hooks (`session/event`, `agent/status`, `agent/assistant-stream`,
//     `rt.onSaved`, `eventsOnSessionSignal`, `eventsOnRoomSignal`) plus bounded interval checks for `stale`/`watchdog`.
//   - Only the lock-holding host (`rt.readOnly?.() === undefined`) fires internal watches or runs watchdog timers.
//   - First capture establishes baseline to prevent historical storms.
//   - Strict self-trigger suppression and private Bot / group membership fences.
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { canWatchReceiveEvent, mergeCausalChains } from './envelope.js'
import { writeJsonAtomic } from './router.js'

export const INTERNAL_WATCH_KINDS = new Set(['session', 'work', 'room', 'watchdog'])
export const SESSION_EVENTS = new Set(['turn_done', 'idle', 'blocked', 'error', 'reply', 'part_switch'])
export const WORK_EVENTS = new Set(['completed', 'blocked', 'failed', 'stale'])
export const ROOM_EVENTS = new Set(['message', 'member_done', 'goal_change', 'task_change'])

const DEFAULT_SESSION_EVENTS = ['turn_done', 'blocked', 'error']
const DEFAULT_WORK_EVENTS = ['completed', 'blocked', 'failed']
const DEFAULT_ROOM_EVENTS = ['message', 'member_done', 'goal_change', 'task_change']
const DEFAULT_STALE_AFTER_SEC = 300
const DEFAULT_WATCHDOG_INTERVAL_SEC = 15
const DEFAULT_WORK_INTERVAL_SEC = 15
const MIN_INTERNAL_INTERVAL_SEC = 2
const MAX_INTERNAL_INTERVAL_SEC = 3_600

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const forbidden = message => Object.assign(new Error(message), { code: 'bot/refused' })

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function valuesOf(collection) {
  if (Array.isArray(collection)) return collection
  if (collection && typeof collection === 'object') return Object.values(collection)
  return []
}

function normalizeWorkRef(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  const bare = text.startsWith('#') ? text.slice(1).trim() : text
  const m = /^w(\d+)$/i.exec(bare)
  return m ? `W${m[1]}` : bare
}

const ACTIVE_AGENT_STATUSES = new Set(['running', 'thinking', 'working'])
const ACTIVITY_SESSION_EVENTS = new Set([
  'turn/start',
  'turn_start',
  'tool/call',
  'tool/result',
  'tool/ptc-dispatch-start',
  'tool/ptc-dispatch',
  'assistant/message',
])

function normalizeWorkStatus(rawStatus) {
  const s = String(rawStatus ?? '').toLowerCase()
  if (s === 'done' || s === 'completed') return 'completed'
  if (s === 'failed' || s === 'stopped' || s === 'cancelled' || s === 'canceled') return 'failed'
  if (s === 'blocked' || s === 'paused' || s === 'waiting_user' || s === 'waiting_caller' || s === 'waiting_approval' || s === 'needs_verification') return 'blocked'
  if (s === 'idle') return 'idle'
  if (s === 'stopping' || s === 'running' || s === 'queued' || s === 'waiting' || s === 'waiting_children' || s === 'open' || s === 'active') return 'active'
  return s || 'unknown'
}

function isIdleForegroundWork(work) {
  if (!work) return false
  const isFg = work.kind === 'foreground' || (work.kind === undefined && typeof work.workId === 'string' && work.workId.startsWith('fg:'))
  return isFg && String(work.status ?? '').toLowerCase() === 'idle'
}

// Delegated works (`task`, `room_work`) sitting in `idle` are unsettled and can stall,
// whereas permanent `foreground` works (`fg:<botId>`) in `idle` are simply waiting for the user.
function isWorkActiveForStale(work, normalizedStatus = normalizeWorkStatus(work?.status)) {
  if (!work || isIdleForegroundWork(work)) return false
  return normalizedStatus === 'active' || normalizedStatus === 'idle'
}

function goalFingerprint(goal) {
  if (!goal || typeof goal !== 'object') return 'none'
  const stages = Array.isArray(goal.stages)
    ? goal.stages.map(s => `${s?.id ?? ''}:${s?.status ?? ''}:${s?.title ?? ''}`).join('|')
    : ''
  return `${goal.status ?? ''}|${goal.title ?? ''}|${goal.current ?? ''}|${goal.idle ?? ''}|${goal.finishedAt ?? ''}|${stages}`
}

function taskFingerprint(task) {
  if (!task || typeof task !== 'object') return 'none'
  const blockedCause = task.blocked && typeof task.blocked === 'object'
    ? `${task.blocked.by ?? ''}:${task.blocked.cause ?? ''}:${task.blocked.code ?? ''}:${task.blocked.from ?? ''}`
    : ''
  const notesCount = Array.isArray(task.notes) ? task.notes.length : 0
  const lastNoteAt = notesCount > 0 ? (task.notes[notesCount - 1]?.at ?? '') : ''
  return `${task.status ?? ''}|${task.botId ?? ''}|${task.updatedBy ?? ''}|${task.goal ?? ''}|${task.progress ?? ''}|${task.result ?? ''}|${task.reason ?? ''}|${blockedCause}|${notesCount}:${lastNoteAt}`
}

function snapshotRoomTasks(tasks) {
  const map = new Map()
  if (tasks && typeof tasks === 'object' && !Array.isArray(tasks)) {
    for (const [key, task] of Object.entries(tasks)) {
      if (!task || typeof task !== 'object') continue
      const taskId = String(task.id ?? key)
      map.set(taskId, {
        status: task.status ?? null,
        botId: task.botId ?? null,
        goal: task.goal ?? '',
        fingerprint: taskFingerprint(task),
      })
    }
  }
  return map
}

export function createInternalWatchRunner(rt, router, { leaseFence, onEvent, getActiveCausalChain, onPartSwitch } = {}) {
  const runtimeDir = join(rt.home, 'events', 'runtime')
  const timers = new Map()
  const activeSessions = new Map() // sessionId -> { botId, roomId, startedAt, lastActivityAt }
  const sessionStatus = new Map() // sessionId -> { status, botId, roomId }
  const knownChatSessions = new Map() // botId -> current own-chat sessionId
  const knownRoomGoals = new Map() // roomId -> goalFingerprint
  const knownRoomTasks = new Map() // roomId -> Map<taskId, { status, fingerprint }>
  let disposed = false
  let signalSeq = 0

  const writes = () => rt.readOnly?.() === undefined
  const isTokenValid = (token) => {
    if (disposed || !writes()) return false
    if (leaseFence) return token ? leaseFence.isCurrent(token) : leaseFence.isWritable()
    return true
  }
  const tryCaptureToken = (explicitToken) => {
    if (explicitToken) return isTokenValid(explicitToken) ? explicitToken : null
    if (leaseFence) return leaseFence.tryCapture()
    return writes() ? null : undefined
  }
  const captureToken = (explicitToken) => {
    if (explicitToken) {
      leaseFence?.assertCurrent(explicitToken, 'internal')
      if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
      return explicitToken
    }
    if (leaseFence) return leaseFence.capture()
    if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
    return null
  }
  const runtimePath = id => join(runtimeDir, `${String(id).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)

  function readRuntime(id) {
    return readJson(runtimePath(id), {})
  }

  function saveRuntime(id, state, token) {
    if (!isTokenValid(token)) return
    mkdirSync(runtimeDir, { recursive: true })
    writeJsonAtomic(rt, runtimePath(id), state, { leaseFence, token })
  }

  function clearRuntime(id) {
    try { unlinkSync(runtimePath(id)) } catch { /* ignore */ }
  }

  function workAllowedBotIds(work) {
    const allowed = new Set()
    if (!work) return []
    if (work.botId) allowed.add(work.botId)
    if (work.meta?.callerBotId) allowed.add(work.meta.callerBotId)
    if (work.meta?.fromId) allowed.add(work.meta.fromId)
    const call = rt.coordDb?.getIncomingCallForChildWork?.(work.workId)
    if (call?.callerBotId) allowed.add(call.callerBotId)
    return [...allowed]
  }

  function buildWorkSourceScope(work) {
    const priv = isWorkPrivate(work)
    return {
      kind: 'work',
      workId: work.workId,
      ...(work.botId ? { botId: work.botId } : {}),
      ...(work.roomId ? { roomId: work.roomId } : {}),
      ...(priv ? { private: true, allowedBotIds: workAllowedBotIds(work) } : {}),
    }
  }

  function resolveBotId(raw, { isUser = true, callerBotId } = {}) {
    const text = String(raw ?? '').trim()
    if (!text) return null
    const bot = rt.botOf?.(text) ?? rt.findBot?.(text)
    if (!bot) return null
    // When called by a Bot, hide unauthorized private Bots so missing and private
    // Bot refs produce the exact same not-found error (no existence oracle).
    if (!isUser && bot.private === true && bot.id !== callerBotId) return null
    return bot.id
  }

  function resolveRoomId(raw) {
    const text = String(raw ?? '').trim()
    if (!text) return null
    const room = rt.roomOf?.(text) ?? rt.findRooms?.(text)?.[0]
    return room ? room.id : null
  }

  function lookupWorkRecord(cfg) {
    const workId = cfg?.workId ? String(cfg.workId).trim() : ''
    const workRef = normalizeWorkRef(cfg?.workRef)
    if (rt.coordDb) {
      if (workId) {
        const w = rt.coordDb.getWork?.(workId)
        if (w) return w
      }
      if (workRef) {
        const w = rt.coordDb.getWorkByRef?.(workRef) ?? rt.coordDb.getWork?.(workRef)
        if (w) return w
      }
    }
    const ref = workRef || workId
    if (ref && typeof rt.resolveWork === 'function') {
      const resolved = rt.resolveWork(ref)
      if (resolved) {
        const inner = resolved.dbWork ?? resolved.work ?? resolved
        const compat = resolved.work ?? {}
        return {
          workId: inner.workId ?? resolved.workId ?? resolved.id ?? ref,
          workRef: inner.workRef ?? inner.ref ?? compat.ref ?? resolved.workRef ?? resolved.ref ?? ref,
          ...(inner.kind || compat.kind || resolved.kind ? { kind: inner.kind ?? compat.kind ?? resolved.kind } : {}),
          botId: inner.botId ?? inner.toId ?? compat.botId ?? compat.toId ?? resolved.botId ?? resolved.toId ?? null,
          roomId: inner.roomId ?? compat.roomId ?? resolved.roomId ?? null,
          status: inner.status ?? compat.status ?? resolved.status ?? (resolved.closed ? 'done' : 'running'),
          visibility: inner.visibility ?? compat.visibility ?? resolved.visibility ?? 'team',
          privacyScoped: Boolean(inner.privacyScoped || compat.privacyScoped || resolved.privacyScoped),
          pauseReason: inner.pauseReason ?? compat.pauseReason ?? resolved.pauseReason ?? null,
          resultSummary: inner.resultSummary ?? compat.resultSummary ?? resolved.resultSummary ?? null,
          error: inner.error ?? compat.error ?? resolved.error ?? null,
          meta: inner.meta ?? compat.meta ?? resolved.meta ?? null,
          createdAt: inner.createdAt ?? compat.createdAt ?? resolved.createdAt ?? 0,
          updatedAt: inner.updatedAt ?? inner.startedAt ?? inner.createdAt ?? compat.updatedAt ?? resolved.updatedAt ?? resolved.startedAt ?? resolved.createdAt ?? 0,
          startedAt: inner.startedAt ?? inner.createdAt ?? compat.startedAt ?? resolved.startedAt ?? resolved.createdAt ?? 0,
          finishedAt: inner.finishedAt ?? compat.finishedAt ?? resolved.finishedAt ?? null,
        }
      }
    }
    if (ref && typeof rt.closedWorkOf === 'function') {
      const closed = rt.closedWorkOf(ref)
      if (closed) {
        const inner = closed.dbWork ?? closed.work ?? closed
        const compat = closed.work ?? {}
        return {
          workId: inner.workId ?? closed.workId ?? closed.id ?? ref,
          workRef: inner.workRef ?? inner.ref ?? compat.ref ?? closed.workRef ?? closed.ref ?? ref,
          ...(inner.kind || compat.kind || closed.kind ? { kind: inner.kind ?? compat.kind ?? closed.kind } : {}),
          botId: inner.botId ?? inner.toId ?? compat.botId ?? compat.toId ?? closed.botId ?? closed.toId ?? null,
          roomId: inner.roomId ?? compat.roomId ?? closed.roomId ?? null,
          status: inner.status ?? compat.status ?? closed.status ?? 'done',
          visibility: inner.visibility ?? compat.visibility ?? closed.visibility ?? 'team',
          privacyScoped: Boolean(inner.privacyScoped || compat.privacyScoped || closed.privacyScoped),
          resultSummary: inner.resultSummary ?? compat.resultSummary ?? closed.resultSummary ?? null,
          error: inner.error ?? compat.error ?? closed.error ?? null,
          meta: inner.meta ?? compat.meta ?? closed.meta ?? null,
          createdAt: inner.createdAt ?? compat.createdAt ?? closed.createdAt ?? 0,
          updatedAt: inner.updatedAt ?? inner.finishedAt ?? compat.updatedAt ?? closed.updatedAt ?? closed.finishedAt ?? 0,
          finishedAt: inner.finishedAt ?? compat.finishedAt ?? closed.finishedAt ?? null,
        }
      }
    }
    return null
  }

  function isWorkPrivate(work) {
    if (!work) return false
    if (work.privacyScoped === true || work.visibility === 'private') return true
    if (work.botId && rt.botOf?.(work.botId)?.private === true) return true
    return false
  }

  function isBotAuthorizedForWork(work, botId) {
    if (!work || !botId) return false
    if (work.botId === botId) return true
    if (work.meta?.callerBotId === botId || work.meta?.fromId === botId) return true
    const call = rt.coordDb?.getIncomingCallForChildWork?.(work.workId)
    if (call?.callerBotId === botId) return true
    return false
  }

  function validatePrivateBotAccess(watchedBotId, { isUser = true, callerBotId, target } = {}) {
    const bot = rt.botOf?.(watchedBotId)
    if (!bot?.private) return
    if (!isUser && callerBotId !== bot.id) {
      throw forbidden('Private Bot sessions and watchdogs cannot be watched by other Bots')
    }
    if (target !== null && target !== undefined && !(target.kind === 'bot' && target.botId === bot.id)) {
      throw forbidden('Events from a private Bot can only target that private Bot or notify the user')
    }
  }

  function clampInterval(raw, fallback) {
    if (raw === undefined || raw === null) return fallback
    const n = Number(raw)
    if (!Number.isFinite(n)) return fallback
    return Math.max(MIN_INTERNAL_INTERVAL_SEC, Math.min(MAX_INTERNAL_INTERVAL_SEC, Math.round(n)))
  }

  function validateConfig(kind, rawConfig, ctx = {}) {
    const cfg = rawConfig && typeof rawConfig === 'object' ? { ...rawConfig } : {}
    const { isUser = true, callerBotId, target } = ctx

    if (kind === 'session') {
      const botId = resolveBotId(cfg.botId ?? cfg.bot ?? cfg.botName, { isUser, callerBotId })
      if (!botId) throw invalid('Session watch requires a valid botId or Bot name (not found)')
      validatePrivateBotAccess(botId, { isUser, callerBotId, target })
      const rawEvents = Array.isArray(cfg.events) && cfg.events.length > 0 ? cfg.events.map(String) : DEFAULT_SESSION_EVENTS
      const events = [...new Set(rawEvents.filter(e => SESSION_EVENTS.has(e)))]
      if (events.length === 0) {
        throw invalid(`Session watch requires at least one event (${[...SESSION_EVENTS].join(', ')})`)
      }
      return {
        config: {
          ...(cfg.fastPath ? { fastPath: cfg.fastPath } : {}),
          botId,
          events,
          ignoreSelf: cfg.ignoreSelf !== false,
        },
        intervalSec: null,
      }
    }

    if (kind === 'work') {
      const workRef = normalizeWorkRef(cfg.workRef ?? cfg.ref)
      const workId = typeof cfg.workId === 'string' ? cfg.workId.trim() : ''
      if (!workRef && !workId) throw invalid('Work watch requires workRef (e.g. "W12") or workId')
      const work = lookupWorkRecord({ workRef, workId })
      if (!isUser) {
        if (!work || (isWorkPrivate(work) && !isBotAuthorizedForWork(work, callerBotId))) {
          // Uniform not-found error prevents Bots from enumerating private works.
          throw invalid(`Work "${workRef || workId}" not found`)
        }
      }
      if (work && isWorkPrivate(work)) {
        if (target !== null && target !== undefined && !(target.kind === 'bot' && isBotAuthorizedForWork(work, target.botId))) {
          throw forbidden('A private Bot work can only notify the user or an authorized participant Bot')
        }
      }
      const rawEvents = Array.isArray(cfg.events) && cfg.events.length > 0 ? cfg.events.map(String) : DEFAULT_WORK_EVENTS
      const events = [...new Set(rawEvents.filter(e => WORK_EVENTS.has(e)))]
      if (events.length === 0) {
        throw invalid(`Work watch requires at least one event (${[...WORK_EVENTS].join(', ')})`)
      }
      const rawStale = Number(cfg.staleAfterSec ?? DEFAULT_STALE_AFTER_SEC)
      const staleAfterSec = Math.max(1, Math.min(86_400, Number.isFinite(rawStale) ? Math.round(rawStale) : DEFAULT_STALE_AFTER_SEC))
      return {
        config: {
          ...(cfg.fastPath ? { fastPath: cfg.fastPath } : {}),
          ...(workRef ? { workRef } : {}),
          ...(workId || work?.workId ? { workId: workId || work.workId } : {}),
          events,
          staleAfterSec,
        },
        intervalSec: events.includes('stale') ? clampInterval(ctx.intervalSec, DEFAULT_WORK_INTERVAL_SEC) : null,
      }
    }

    if (kind === 'room') {
      const roomId = resolveRoomId(cfg.roomId ?? cfg.room ?? cfg.groupId)
      if (!roomId) throw invalid('Room watch requires a valid roomId or group chat name')
      const room = rt.roomOf?.(roomId)
      if (!room) throw invalid(`Unknown group chat "${roomId}"`)
      if (!isUser && (!callerBotId || !room.members.includes(callerBotId))) {
        throw forbidden('Only members of a group chat or the user can watch that group chat')
      }
      if (target?.kind === 'bot' && !room.members.includes(target.botId)) {
        throw forbidden('Room watch target Bot must be a member of that group chat')
      }
      if (target?.kind === 'room' && target.roomId !== room.id) {
        const targetRoom = rt.roomOf?.(target.roomId)
        if (!targetRoom || !targetRoom.members.every(m => room.members.includes(m))) {
          throw forbidden('Room watch cannot forward group events to a group chat containing non-members')
        }
      }
      const rawEvents = Array.isArray(cfg.events) && cfg.events.length > 0 ? cfg.events.map(String) : DEFAULT_ROOM_EVENTS
      const events = [...new Set(rawEvents.filter(e => ROOM_EVENTS.has(e)))]
      if (events.length === 0) {
        throw invalid(`Room watch requires at least one event (${[...ROOM_EVENTS].join(', ')})`)
      }
      return {
        config: {
          ...(cfg.fastPath ? { fastPath: cfg.fastPath } : {}),
          roomId,
          events,
          ignoreSelf: cfg.ignoreSelf !== false,
        },
        intervalSec: null,
      }
    }

    if (kind === 'watchdog') {
      let botId = null
      if (cfg.botId || cfg.bot || cfg.botName) {
        botId = resolveBotId(cfg.botId ?? cfg.bot ?? cfg.botName, { isUser, callerBotId })
        if (!botId) throw invalid(`Unknown Bot "${cfg.botId ?? cfg.bot ?? cfg.botName}" for watchdog`)
        validatePrivateBotAccess(botId, { isUser, callerBotId, target })
      }
      const workRef = normalizeWorkRef(cfg.workRef ?? cfg.ref)
      const workId = typeof cfg.workId === 'string' ? cfg.workId.trim() : ''
      if (workRef || workId) {
        const work = lookupWorkRecord({ workRef, workId })
        if (!isUser) {
          if (!work || (isWorkPrivate(work) && !isBotAuthorizedForWork(work, callerBotId))) {
            // Uniform not-found error prevents Bots from enumerating private works.
            throw invalid(`Work "${workRef || workId}" not found`)
          }
        }
        if (work && isWorkPrivate(work)) {
          if (target !== null && target !== undefined && !(target.kind === 'bot' && isBotAuthorizedForWork(work, target.botId))) {
            throw forbidden('A private work watchdog can only notify the user or an authorized participant Bot')
          }
        }
      }
      const rawStale = Number(cfg.staleAfterSec ?? DEFAULT_STALE_AFTER_SEC)
      const staleAfterSec = Math.max(1, Math.min(86_400, Number.isFinite(rawStale) ? Math.round(rawStale) : DEFAULT_STALE_AFTER_SEC))
      return {
        config: {
          ...(cfg.fastPath ? { fastPath: cfg.fastPath } : {}),
          ...(botId ? { botId } : {}),
          ...(workRef ? { workRef } : {}),
          ...(workId ? { workId } : {}),
          staleAfterSec,
        },
        intervalSec: clampInterval(ctx.intervalSec, DEFAULT_WATCHDOG_INTERVAL_SEC),
      }
    }

    throw invalid(`Unsupported internal watch kind: ${kind}`)
  }

  // --- Baseline initialization (prevents historical floods) ---

  // Read own-chat session ID directly from state rather than invoking `rt.chatOf`
  // on every routine save so non-ownership saves never trigger usage owner-map probes.
  const botOwnChatId = bot => (typeof bot?.sessionId === 'string' && bot.sessionId !== '' ? bot.sessionId : bot?.id)

  function seedBaselines() {
    const liveBotIds = new Set()
    for (const bot of valuesOf(rt.state?.bots)) {
      liveBotIds.add(bot.id)
      if (!knownChatSessions.has(bot.id)) {
        const chatId = botOwnChatId(bot)
        if (chatId) knownChatSessions.set(bot.id, chatId)
      }
    }
    for (const id of knownChatSessions.keys()) {
      if (!liveBotIds.has(id)) knownChatSessions.delete(id)
    }
    const liveRoomIds = new Set()
    for (const room of valuesOf(rt.state?.rooms)) {
      liveRoomIds.add(room.id)
      if (!knownRoomGoals.has(room.id)) {
        knownRoomGoals.set(room.id, goalFingerprint(room.goal))
      }
      if (!knownRoomTasks.has(room.id)) {
        knownRoomTasks.set(room.id, snapshotRoomTasks(room.tasks))
      }
    }
    for (const id of knownRoomGoals.keys()) {
      if (!liveRoomIds.has(id)) knownRoomGoals.delete(id)
    }
    for (const id of knownRoomTasks.keys()) {
      if (!liveRoomIds.has(id)) knownRoomTasks.delete(id)
    }
  }

  function baselineWorkWatch(watchObj, token) {
    if (!isTokenValid(token) || watchObj.kind !== 'work') return
    const existing = readRuntime(watchObj.id)
    if (existing.baselined) return
    const work = lookupWorkRecord(watchObj.config)
    const state = {
      baselined: true,
      lastStatus: work ? normalizeWorkStatus(work.status) : null,
      lastUpdatedAt: work?.updatedAt ?? 0,
      lastStaleKey: null,
    }
    saveRuntime(watchObj.id, state, token)
  }

  // --- Session & Room real-time activity tracking ---

  function markSessionActivity(sessionId, { active = true, nowMs = Date.now() } = {}) {
    if (!sessionId || !writes()) return
    const botId = rt.selfOf?.(sessionId) ?? rt.chatOwners?.get(sessionId)
    const roomId = rt.groupOwners?.get(sessionId)?.roomId ?? rt.roomOwners?.get?.(sessionId) ?? null
    if (!active) {
      activeSessions.delete(sessionId)
      return
    }
    const prev = activeSessions.get(sessionId)
    activeSessions.set(sessionId, {
      botId: botId ?? prev?.botId ?? null,
      roomId: roomId ?? prev?.roomId ?? null,
      startedAt: prev?.startedAt ?? nowMs,
      lastActivityAt: nowMs,
    })
  }

  function onAgentStatus({ agent, status, nowMs = Date.now() } = {}) {
    const sessionId = agent?.id ?? agent?.session?.id
    if (!sessionId) return
    const prevEntry = sessionStatus.get(sessionId)
    const prev = prevEntry?.status
    const botId = rt.selfOf?.(sessionId) ?? rt.chatOwners?.get(sessionId) ?? prevEntry?.botId ?? null
    const roomId = rt.groupOwners?.get(sessionId)?.roomId ?? rt.roomOwners?.get?.(sessionId) ?? prevEntry?.roomId ?? null
    sessionStatus.set(sessionId, { status, botId, roomId })
    if (status === 'idle') {
      activeSessions.delete(sessionId)
      if (prev && prev !== 'idle' && writes()) {
        if (botId) {
          void onSessionSignal({
            type: 'idle',
            botId,
            sessionId,
            roomId: roomId ?? undefined,
            nowMs,
          }).catch(err => rt.warn?.('ds-bot: session idle watch failed: %s', err))
        }
      }
    } else if (ACTIVE_AGENT_STATUSES.has(status)) {
      markSessionActivity(sessionId, { active: true, nowMs })
    } else {
      activeSessions.delete(sessionId)
    }
  }

  function onSessionReleased(sessionId) {
    if (!sessionId) return
    activeSessions.delete(sessionId)
    sessionStatus.delete(sessionId)
  }

  function onEntityDeleted(kind, id) {
    if (!id) return
    if (kind === 'bot') {
      knownChatSessions.delete(id)
      for (const [sid, info] of Array.from(activeSessions.entries())) {
        if (info?.botId === id || sid === id) {
          activeSessions.delete(sid)
          sessionStatus.delete(sid)
        }
      }
      for (const [sid, meta] of Array.from(sessionStatus.entries())) {
        if (meta?.botId === id || sid === id || rt.selfOf?.(sid) === id || rt.chatOwners?.get(sid) === id) {
          sessionStatus.delete(sid)
        }
      }
    } else if (kind === 'room') {
      knownRoomGoals.delete(id)
      knownRoomTasks.delete(id)
      for (const [sid, info] of Array.from(activeSessions.entries())) {
        if (info?.roomId === id || sid === id || rt.groupOwners?.get(sid)?.roomId === id || rt.roomOwners?.get?.(sid) === id) {
          activeSessions.delete(sid)
          sessionStatus.delete(sid)
        }
      }
      for (const [sid, meta] of Array.from(sessionStatus.entries())) {
        if (meta?.roomId === id || sid === id || rt.groupOwners?.get(sid)?.roomId === id || rt.roomOwners?.get?.(sid) === id) {
          sessionStatus.delete(sid)
        }
      }
    }
  }

  function onSessionEvent({ session, event, nowMs = Date.now() } = {}) {
    const sid = session?.id
    if (!sid || !event) return
    if (ACTIVITY_SESSION_EVENTS.has(event.type)) {
      markSessionActivity(sid, { active: true, nowMs })
    } else if (event.type === 'turn/end' || event.type === 'turn_end') {
      activeSessions.delete(sid)
      if (writes()) {
        void checkWorkWatches({ nowMs }).catch(err => rt.warn?.('ds-bot: work watch check failed: %s', err))
      }
    }
  }

  function onAssistantStream({ agent, nowMs = Date.now() } = {}) {
    const sessionId = agent?.id ?? agent?.session?.id
    if (sessionId) markSessionActivity(sessionId, { active: true, nowMs })
  }

  // --- Signal dispatchers ---

  async function onSessionSignal(signal) {
    const token = tryCaptureToken()
    if (disposed || token === undefined || (leaseFence && !token) || !signal || !signal.botId) return 0
    const nowMs = signal.nowMs ?? Date.now()
    const bot = rt.botOf?.(signal.botId)
    if (!bot) return 0

    const causalChain = mergeCausalChains([
      signal.causalChain,
      signal.triggerCausalChain,
      getActiveCausalChain?.({ sessionId: signal.sessionId, botId: signal.botId }),
    ])
    const sourceScope = signal.roomId
      ? { kind: 'room', roomId: signal.roomId, botId: bot.id, ...(bot.private ? { private: true } : {}) }
      : { kind: 'bot', botId: bot.id, ...(bot.private ? { private: true } : {}) }

    const watches = router.listWatches({ isUser: true })
    let emittedCount = 0

    // Determine which session event types this signal produces.
    const typesToEmit = []
    if (signal.type === 'turn_done') {
      typesToEmit.push('turn_done')
      const replyText = String(signal.reply ?? '').trim()
      if (replyText !== '' && replyText !== '[PASS]') typesToEmit.push('reply')
    } else if (SESSION_EVENTS.has(signal.type)) {
      typesToEmit.push(signal.type)
    }

    for (const w of watches) {
      if (!isTokenValid(token)) break
      if (!w.enabled || w.status !== 'active' || w.kind !== 'session') continue
      if (w.config?.botId !== signal.botId) continue
      // Self-trigger suppression.
      if (signal.triggerWatchId && signal.triggerWatchId === w.id) continue
      if (
        w.config?.ignoreSelf !== false
        && w.target?.kind === 'bot'
        && w.target.botId === signal.botId
        && (signal.triggerRole === 'event' || (signal.type === 'idle' && w.mode === 'wake'))
      ) {
        continue
      }

      const startVersion = w.version
      const subscribed = Array.isArray(w.config?.events) ? w.config.events : DEFAULT_SESSION_EVENTS
      for (const evKind of typesToEmit) {
        if (!subscribed.includes(evKind)) continue
        if (!isTokenValid(token) || !router.isWatchCurrent(w.id, startVersion)) break
        signalSeq += 1
        const replyPreview = String(signal.reply ?? '').trim()
        const errText = String(signal.error ?? signal.code ?? '').trim()
        let title = `${bot.name}: ${evKind}`
        let summary = `${bot.name} session ${evKind}`
        const bodyLines = [`Bot: ${bot.name} (${bot.id})`, `Event: ${evKind}`]
        if (signal.sessionId) bodyLines.push(`Session: ${signal.sessionId}`)
        if (evKind === 'turn_done') {
          summary = `${bot.name} finished a turn${replyPreview ? `: ${replyPreview.slice(0, 140)}` : ''}`
          if (replyPreview) bodyLines.push('', replyPreview.slice(0, 2000))
        } else if (evKind === 'reply') {
          title = `${bot.name} replied`
          summary = `${bot.name} replied: ${replyPreview.slice(0, 180)}`
          bodyLines.push('', replyPreview.slice(0, 3000))
        } else if (evKind === 'blocked') {
          title = `${bot.name} blocked`
          summary = `${bot.name} is blocked (${signal.code ?? 'error'}${signal.status ? ` HTTP ${signal.status}` : ''})`
          if (signal.provider) bodyLines.push(`Provider: ${signal.provider}`)
        } else if (evKind === 'error') {
          title = `${bot.name} turn error`
          summary = `${bot.name} encountered an error: ${errText || 'unknown error'}`
          if (errText) bodyLines.push('', errText)
        } else if (evKind === 'idle') {
          title = `${bot.name} idle`
          summary = `${bot.name} became idle`
        } else if (evKind === 'part_switch') {
          title = `${bot.name} switched conversation part`
          summary = `${bot.name} switched to a new conversation part (${signal.sessionId ?? ''})`
          if (signal.previousSessionId) bodyLines.push(`Previous session: ${signal.previousSessionId}`)
        }

        const candidate = {
          watchId: w.id,
          source: { kind: 'session', id: w.id, name: w.name, actor: bot.name, actorTrusted: true },
          trust: 'internal',
          sourceScope,
          ...(causalChain ? { causalChain } : {}),
          threadKey: `session:${bot.id}`,
          entityKey: `session:${bot.id}:${evKind}`,
          eventType: `session.${evKind}`,
          dedupeKey: `session:${w.id}:${bot.id}:${evKind}:${signal.turn ?? signalSeq}:${nowMs}`,
          title,
          summary,
          body: bodyLines.join('\n'),
          meta: {
            botId: bot.id,
            botName: bot.name,
            sessionId: signal.sessionId ?? null,
            ...(signal.roomId ? { roomId: signal.roomId } : {}),
            ...(signal.code ? { code: signal.code } : {}),
          },
        }
        // Live runtime enforcement of private Bot and room membership permissions (P1-2)
        if (!canWatchReceiveEvent(rt, w, candidate).allowed) continue

        await onEvent?.(candidate, w, { nowMs, expectedVersion: startVersion, token })
        emittedCount += 1
        // If watch was `once: true`, stop after first emitted event for this watch.
        if (w.persistent === false) break
      }
    }

    // If this turn_done happened inside a group chat, also fire `room` watches subscribed to `member_done`.
    if (signal.roomId && (signal.type === 'turn_done' || signal.type === 'error')) {
      emittedCount += await onRoomSignal({
        type: 'member_done',
        roomId: signal.roomId,
        botId: signal.botId,
        botName: bot.name,
        reply: signal.reply,
        error: signal.error,
        triggerWatchId: signal.triggerWatchId,
        ...(causalChain ? { causalChain } : {}),
        nowMs,
      })
    }

    return emittedCount
  }

  async function onRoomSignal(signal) {
    const token = tryCaptureToken()
    if (disposed || token === undefined || (leaseFence && !token) || !signal || !signal.roomId) return 0
    const nowMs = signal.nowMs ?? Date.now()
    const room = rt.roomOf?.(signal.roomId)
    if (!room) return 0

    const rawActorId = signal.type === 'task_change'
      ? (signal.actorId !== undefined ? signal.actorId : (signal.task?.updatedBy ?? null))
      : undefined
    const taskActorBotId = typeof rawActorId === 'string' && rawActorId !== '' && rawActorId !== 'user' && rawActorId !== 'system'
      ? rawActorId
      : null
    const senderBotId = signal.type === 'task_change'
      ? taskActorBotId
      : (signal.botId ?? (signal.record?.from && signal.record.from !== 'user' && signal.record.from !== 'event' ? signal.record.from : null))
    const causalChain = mergeCausalChains([
      signal.causalChain,
      signal.record?.causalChain,
      signal.record?.source?.causalChain,
      senderBotId ? getActiveCausalChain?.({ botId: senderBotId, roomId: room.id }) : null,
    ])
    const sourceScope = { kind: 'room', roomId: room.id }

    const watches = router.listWatches({ isUser: true })
    let emittedCount = 0

    for (const w of watches) {
      if (!isTokenValid(token)) break
      if (!w.enabled || w.status !== 'active' || w.kind !== 'room') continue
      if (w.config?.roomId !== room.id) continue
      const subscribed = Array.isArray(w.config?.events) ? w.config.events : DEFAULT_ROOM_EVENTS
      if (!subscribed.includes(signal.type)) continue

      // Self-trigger suppression.
      const triggerWatchId = signal.triggerWatchId ?? signal.record?.watchId ?? signal.record?.source?.watchId
      if (triggerWatchId && triggerWatchId === w.id) continue
      if (signal.type === 'message') {
        const fromId = signal.record?.from
        if (w.config?.ignoreSelf !== false && w.target?.kind === 'bot' && fromId === w.target.botId) continue
        if (w.target?.kind === 'room' && w.target.roomId === room.id && fromId === 'event') continue
      } else if (signal.type === 'member_done') {
        if (w.config?.ignoreSelf !== false && w.target?.kind === 'bot' && signal.botId === w.target.botId) continue
      } else if (signal.type === 'task_change') {
        if (w.config?.ignoreSelf !== false && w.target?.kind === 'bot' && taskActorBotId && taskActorBotId === w.target.botId) continue
      }

      const startVersion = w.version
      if (!router.isWatchCurrent(w.id, startVersion)) continue

      signalSeq += 1
      let title = `${room.name}: ${signal.type}`
      let summary = `Group "${room.name}" ${signal.type}`
      let actor = ''
      let taskPayload
      const bodyLines = [`Group: ${room.name} (${room.id})`, `Event: ${signal.type}`]

      if (signal.type === 'message') {
        const rec = signal.record ?? {}
        actor = rec.fromName ?? (rec.from === 'user' ? 'User' : (rt.botOf?.(rec.from)?.name ?? String(rec.from ?? '')))
        const text = String(rec.text ?? '').trim()
        title = `${room.name}: message from ${actor || 'member'}`
        summary = `${actor || 'Someone'} posted in ${room.name}: ${text.slice(0, 160)}`
        if (text) bodyLines.push('', text.slice(0, 3000))
      } else if (signal.type === 'member_done') {
        actor = signal.botName ?? rt.botOf?.(signal.botId)?.name ?? String(signal.botId ?? '')
        const reply = String(signal.reply ?? '').trim()
        title = `${room.name}: ${actor} finished`
        summary = `${actor} finished in ${room.name}${reply ? `: ${reply.slice(0, 140)}` : ''}`
        if (reply) bodyLines.push('', reply.slice(0, 2000))
        if (signal.error) bodyLines.push(`Error: ${signal.error}`)
      } else if (signal.type === 'goal_change') {
        const g = signal.goal
        title = `${room.name}: goal updated`
        summary = g
          ? `Goal in ${room.name} updated (${g.status ?? 'active'}): ${g.title ?? ''}`
          : `Goal in ${room.name} was cleared`
        if (g?.title) bodyLines.push(`Title: ${g.title}`)
        if (g?.status) bodyLines.push(`Status: ${g.status}`)
      } else if (signal.type === 'task_change') {
        const taskId = String(signal.taskId ?? signal.task?.id ?? '')
        const status = signal.status ?? signal.task?.status ?? 'active'
        const prevStatus = signal.prevStatus ?? null
        const goal = String(signal.goal ?? signal.task?.goal ?? '').trim()
        const progress = String(signal.progress ?? signal.task?.progress ?? '').trim()
        const result = String(signal.result ?? signal.task?.result ?? '').trim()
        const reason = String(signal.reason ?? signal.task?.reason ?? '').trim()
        const ownerBotId = signal.botId ?? signal.task?.botId ?? null
        const ownerName = ownerBotId ? (rt.botOf?.(ownerBotId)?.name ?? String(ownerBotId)) : ''
        const actorId = rawActorId ?? null
        const actorName = actorId === 'user'
          ? 'User'
          : (actorId === 'system'
            ? 'System'
            : (actorId ? (rt.botOf?.(actorId)?.name ?? String(actorId)) : ''))
        actor = actorName || ownerName
        const isDeleted = status === 'deleted' || signal.deleted === true
        const transition = isDeleted
          ? (prevStatus ? `${prevStatus} -> deleted` : 'deleted')
          : (prevStatus && prevStatus !== status ? `${prevStatus} -> ${status}` : status)
        title = `${room.name}: task ${taskId || 'update'} (${status})`
        const actorSuffix = actorName && actorId !== ownerBotId ? ` by ${actorName}` : ''
        summary = isDeleted
          ? `Task ${taskId || ''}${ownerName ? ` (${ownerName})` : ''} deleted${prevStatus ? ` (was ${prevStatus})` : ''}${actorSuffix}${goal ? `: ${goal.slice(0, 140)}` : ''}`.replace(/\s+/g, ' ').trim()
          : `Task ${taskId || ''}${ownerName ? ` (${ownerName})` : ''} ${prevStatus ? `moved ${transition}` : `opened (${status})`}${actorSuffix}${goal ? `: ${goal.slice(0, 140)}` : ''}`.replace(/\s+/g, ' ').trim()
        if (taskId) bodyLines.push(`Task: ${taskId}`)
        if (ownerName) bodyLines.push(`Owner: ${ownerName}${ownerBotId ? ` (${ownerBotId})` : ''}`)
        if (actorName && actorId !== ownerBotId) {
          bodyLines.push(`Actor: ${actorName}${actorId && actorId !== 'user' && actorId !== 'system' ? ` (${actorId})` : ''}`)
        }
        bodyLines.push(`Status: ${transition}`)
        if (goal) bodyLines.push(`Goal: ${goal}`)
        if (progress) bodyLines.push(`Progress: ${progress}`)
        if (result) bodyLines.push(`Result: ${result}`)
        if (reason) bodyLines.push(`Reason: ${reason}`)
        taskPayload = {
          roomId: room.id,
          taskId,
          botId: ownerBotId,
          ...(actorId ? { actorId } : {}),
          status,
          prevStatus,
          goal,
          progress,
          result,
          ...(reason ? { reason } : {}),
          ...(isDeleted ? { deleted: true } : {}),
        }
      }

      const candidate = {
        watchId: w.id,
        source: { kind: 'room', id: w.id, name: w.name, actor, actorTrusted: true },
        trust: 'internal',
        sourceScope,
        ...(causalChain ? { causalChain } : {}),
        threadKey: `room:${room.id}`,
        entityKey: signal.type === 'task_change'
          ? `room:${room.id}:task:${taskPayload?.taskId || 'unknown'}`
          : `room:${room.id}:${signal.type}`,
        eventType: `room.${signal.type}`,
        dedupeKey: signal.type === 'task_change'
          ? `room:${w.id}:${room.id}:task_change:${taskPayload?.taskId ?? ''}:${taskPayload?.status ?? ''}:${signal.task?.updatedAt ?? signalSeq}:${signalSeq}`
          : `room:${w.id}:${room.id}:${signal.type}:${signal.record?.seq ?? signalSeq}:${nowMs}`,
        title,
        summary,
        body: bodyLines.join('\n'),
        ...(taskPayload ? { payload: taskPayload } : {}),
        meta: {
          roomId: room.id,
          roomName: room.name,
          ...(signal.botId ? { botId: signal.botId } : {}),
          ...(signal.record?.seq !== undefined ? { seq: signal.record.seq } : {}),
          ...(taskPayload ? {
            taskId: taskPayload.taskId,
            ...(taskPayload.actorId ? { actorId: taskPayload.actorId } : {}),
            status: taskPayload.status,
            prevStatus: taskPayload.prevStatus,
            goal: taskPayload.goal,
            progress: taskPayload.progress,
            result: taskPayload.result,
            ...(taskPayload.reason ? { reason: taskPayload.reason } : {}),
            ...(taskPayload.deleted ? { deleted: true } : {}),
          } : {}),
        },
      }
      // Live room membership re-verification before emitting (P1-2)
      if (!canWatchReceiveEvent(rt, w, candidate).allowed) continue

      await onEvent?.(candidate, w, { nowMs, expectedVersion: startVersion, token })
      emittedCount += 1
    }

    return emittedCount
  }

  // --- State diff hooks (`part_switch`, `goal_change`, `work` transitions) ---

  async function onStateSaved({ nowMs = Date.now() } = {}) {
    if (disposed || !writes()) return
    // 1. Detect `part_switch` on any Bot own-chat
    for (const bot of valuesOf(rt.state?.bots)) {
      const current = botOwnChatId(bot)
      if (!current) continue
      const prev = knownChatSessions.get(bot.id)
      knownChatSessions.set(bot.id, current)
      if (prev && prev !== current) {
        try {
          await onSessionSignal({
            type: 'part_switch',
            botId: bot.id,
            sessionId: current,
            previousSessionId: prev,
            nowMs,
          })
        } finally {
          activeSessions.delete(prev)
          sessionStatus.delete(prev)
          onPartSwitch?.({ botId: bot.id, previousSessionId: prev, sessionId: current })
        }
      }
    }

    // 2. Detect `goal_change` and `task_change` on any Room
    for (const room of valuesOf(rt.state?.rooms)) {
      const fp = goalFingerprint(room.goal)
      const prev = knownRoomGoals.get(room.id)
      knownRoomGoals.set(room.id, fp)
      if (prev !== undefined && prev !== fp) {
        await onRoomSignal({
          type: 'goal_change',
          roomId: room.id,
          goal: room.goal ?? null,
          nowMs,
        })
      }

      const currTasks = snapshotRoomTasks(room.tasks)
      const prevTasks = knownRoomTasks.get(room.id)
      knownRoomTasks.set(room.id, currTasks)
      if (prevTasks !== undefined) {
        for (const [taskId, snap] of currTasks.entries()) {
          const oldSnap = prevTasks.get(taskId)
          if (oldSnap && oldSnap.fingerprint === snap.fingerprint) continue
          const task = room.tasks?.[taskId] ?? Object.values(room.tasks ?? {}).find(t => t?.id === taskId)
          if (!task) continue
          await onRoomSignal({
            type: 'task_change',
            roomId: room.id,
            taskId,
            botId: task.botId ?? null,
            actorId: task.updatedBy ?? null,
            status: task.status ?? null,
            prevStatus: oldSnap?.status ?? null,
            goal: task.goal ?? '',
            progress: task.progress ?? '',
            result: task.result ?? '',
            reason: task.reason ?? '',
            task,
            nowMs,
          })
        }
        for (const [taskId, oldSnap] of prevTasks.entries()) {
          if (currTasks.has(taskId)) continue
          await onRoomSignal({
            type: 'task_change',
            roomId: room.id,
            taskId,
            botId: oldSnap.botId ?? null,
            actorId: null,
            status: 'deleted',
            prevStatus: oldSnap.status ?? null,
            goal: oldSnap.goal ?? '',
            progress: '',
            result: '',
            reason: '',
            deleted: true,
            nowMs,
          })
        }
      }
    }

    // 3. Check active `work` watches for transitions
    await checkWorkWatches({ nowMs })
  }

  const runningPolls = new Set()

  async function pollWorkWatch(watchObj, { nowMs = Date.now(), token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token) || !watchObj.enabled || watchObj.status !== 'active') return 0
    if (runningPolls.has(watchObj.id)) return 0
    runningPolls.add(watchObj.id)
    try {
      return await pollWorkWatchInner(watchObj, { nowMs, token })
    } finally {
      runningPolls.delete(watchObj.id)
    }
  }

  async function pollWorkWatchInner(watchObj, { nowMs = Date.now(), token } = {}) {
    const startVersion = watchObj.version
    const work = lookupWorkRecord(watchObj.config)
    const rtState = readRuntime(watchObj.id)
    if (!work) {
      router.recordWatchCheck(watchObj.id, { nowMs, expectedVersion: startVersion, token })
      return 0
    }
    const sourceScope = buildWorkSourceScope(work)
    if (!canWatchReceiveEvent(rt, watchObj, { source: { kind: 'work' }, trust: 'internal', sourceScope }).allowed) {
      router.recordWatchCheck(watchObj.id, { nowMs, expectedVersion: startVersion, token })
      return 0
    }

    const currStatus = normalizeWorkStatus(work.status)
    const prevStatus = rtState.lastStatus ?? null
    const baselined = rtState.baselined === true
    const subscribed = Array.isArray(watchObj.config?.events) ? watchObj.config.events : DEFAULT_WORK_EVENTS
    const workLabel = work.workRef ? `#${work.workRef}` : work.workId
    const staleAfterMs = (watchObj.config?.staleAfterSec ?? DEFAULT_STALE_AFTER_SEC) * 1000
    let emittedCount = 0

    if (baselined && prevStatus !== currStatus && subscribed.includes(currStatus)) {
      const botName = work.botId ? (rt.botOf?.(work.botId)?.name ?? work.botId) : 'Bot'
      const detail = currStatus === 'completed'
        ? (work.resultSummary ? String(work.resultSummary) : 'Work completed')
        : (currStatus === 'blocked'
          ? (work.pauseReason ? `Paused/blocked: ${work.pauseReason}` : 'Work is blocked waiting for input')
          : (work.error ? JSON.stringify(work.error) : `Work ended with status ${work.status}`))
      await onEvent?.({
        watchId: watchObj.id,
        source: { kind: 'work', id: watchObj.id, name: watchObj.name, actor: botName, actorTrusted: true },
        trust: 'internal',
        sourceScope,
        threadKey: `work:${work.workRef || work.workId}`,
        entityKey: `work:${work.workId}:${currStatus}`,
        eventType: `work.${currStatus}`,
        dedupeKey: `work:${watchObj.id}:${work.workId}:${currStatus}:${work.updatedAt || nowMs}`,
        title: `Work ${workLabel} ${currStatus}`,
        summary: `Work ${workLabel} (${botName}) ${currStatus}: ${String(detail).slice(0, 180)}`,
        body: [
          `Work: ${workLabel} (${work.workId})`,
          `Assignee: ${botName}`,
          `Status: ${prevStatus ?? 'unknown'} -> ${currStatus} (raw: ${work.status})`,
          ...(detail ? ['', String(detail).slice(0, 2000)] : []),
        ].join('\n'),
        meta: {
          workId: work.workId,
          workRef: work.workRef ?? null,
          botId: work.botId ?? null,
          ...(work.roomId ? { roomId: work.roomId } : {}),
          status: currStatus,
          rawStatus: work.status,
        },
      }, watchObj, { nowMs, expectedVersion: startVersion, token })
      emittedCount += 1
    } else if (isWorkActiveForStale(work, currStatus) && subscribed.includes('stale')) {
      const lastProgress = Number(work.updatedAt || work.startedAt || work.createdAt || 0)
      if (lastProgress > 0 && nowMs - lastProgress >= staleAfterMs) {
        const staleKey = `${work.workId}:${lastProgress}`
        if (rtState.lastStaleKey !== staleKey) {
          const botName = work.botId ? (rt.botOf?.(work.botId)?.name ?? work.botId) : 'Bot'
          const elapsedSec = Math.round((nowMs - lastProgress) / 1000)
          await onEvent?.({
            watchId: watchObj.id,
            source: { kind: 'work', id: watchObj.id, name: watchObj.name, actor: botName, actorTrusted: true },
            trust: 'internal',
            sourceScope,
            threadKey: `work:${work.workRef || work.workId}`,
            entityKey: `work:${work.workId}:stale`,
            eventType: 'work.stale',
            dedupeKey: `work:${watchObj.id}:stale:${staleKey}`,
            title: `Work ${workLabel} stalled`,
            summary: `Work ${workLabel} (${botName}) has had no progress for ${elapsedSec}s`,
            body: `Work: ${workLabel} (${work.workId})\nAssignee: ${botName}\nStatus: ${work.status}\nIdle for: ${elapsedSec}s`,
            meta: {
              workId: work.workId,
              workRef: work.workRef ?? null,
              botId: work.botId ?? null,
              ...(work.roomId ? { roomId: work.roomId } : {}),
              elapsedSec,
            },
          }, watchObj, { nowMs, expectedVersion: startVersion, token })
          rtState.lastStaleKey = staleKey
          emittedCount += 1
        }
      }
    }

    if (!isTokenValid(token)) return emittedCount
    const afterWatch = router.getWatch(watchObj.id)
    const completedOneShot = Boolean(afterWatch && watchObj.persistent === false && afterWatch.status === 'completed' && emittedCount > 0)
    if (!afterWatch || (afterWatch.version !== startVersion && !completedOneShot)) return emittedCount

    rtState.baselined = true
    rtState.lastStatus = currStatus
    rtState.lastUpdatedAt = work.updatedAt ?? nowMs
    if (!isWorkActiveForStale(work, currStatus)) rtState.lastStaleKey = null
    saveRuntime(watchObj.id, rtState, token)
    router.recordWatchCheck(watchObj.id, { nowMs, expectedVersion: afterWatch.version, token })
    return emittedCount
  }

  async function checkWorkWatches({ nowMs = Date.now(), token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (disposed || token === undefined || (leaseFence && !token)) return 0
    let total = 0
    for (const w of router.listWatches({ isUser: true, kind: 'work' })) {
      if (!isTokenValid(token)) break
      if (!w.enabled || w.status !== 'active') continue
      total += await pollWorkWatch(w, { nowMs, token })
    }
    return total
  }

  // --- Watchdog stall detector ---

  async function pollWatchdog(watchObj, { nowMs = Date.now(), token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token) || !watchObj.enabled || watchObj.status !== 'active') return 0
    if (runningPolls.has(watchObj.id)) return 0
    runningPolls.add(watchObj.id)
    try {
      return await pollWatchdogInner(watchObj, { nowMs, token })
    } finally {
      runningPolls.delete(watchObj.id)
    }
  }

  async function pollWatchdogInner(watchObj, { nowMs = Date.now(), token } = {}) {
    const startVersion = watchObj.version
    const cfg = watchObj.config ?? {}
    const staleAfterMs = (cfg.staleAfterSec ?? DEFAULT_STALE_AFTER_SEC) * 1000
    const rtState = readRuntime(watchObj.id)
    const alerted = { ...(rtState.alerted && typeof rtState.alerted === 'object' ? rtState.alerted : {}) }
    const stillActiveKeys = new Set()
    let emittedCount = 0

    // 1. Check active Bot sessions tracked via session/event + agent/status + assistant-stream
    if (!cfg.workRef && !cfg.workId) {
      for (const [sessionId, info] of Array.from(activeSessions.entries())) {
        if (!isTokenValid(token) || !router.isWatchCurrent(watchObj.id, startVersion)) break
        const resolvedBotId = info.botId ?? rt.selfOf?.(sessionId) ?? rt.chatOwners?.get?.(sessionId) ?? rt.groupOwners?.get?.(sessionId)?.botId ?? null
        const resolvedRoomId = info.roomId ?? rt.groupOwners?.get?.(sessionId)?.roomId ?? rt.roomOwners?.get?.(sessionId) ?? null
        const liveBot = resolvedBotId ? (typeof rt.botOf === 'function' ? rt.botOf(resolvedBotId) : true) : null
        const liveRoom = resolvedRoomId ? (typeof rt.roomOf === 'function' ? rt.roomOf(resolvedRoomId) : true) : null
        if ((resolvedBotId && !liveBot) || (resolvedRoomId && !liveRoom) || (!liveBot && !liveRoom)) {
          activeSessions.delete(sessionId)
          sessionStatus.delete(sessionId)
          continue
        }
        if (cfg.botId && resolvedBotId !== cfg.botId) continue
        const bot = resolvedBotId ? rt.botOf?.(resolvedBotId) : null
        const sourceScope = resolvedRoomId
          ? { kind: 'room', roomId: resolvedRoomId, ...(resolvedBotId ? { botId: resolvedBotId } : {}), ...(bot?.private ? { private: true } : {}) }
          : { kind: 'bot', ...(resolvedBotId ? { botId: resolvedBotId } : {}), ...(bot?.private ? { private: true } : {}) }
        if (!canWatchReceiveEvent(rt, watchObj, { source: { kind: 'watchdog' }, trust: 'internal', sourceScope }).allowed) {
          continue
        }
        const key = `session:${sessionId}`
        stillActiveKeys.add(key)
        const elapsedMs = nowMs - info.lastActivityAt
        if (elapsedMs < staleAfterMs) {
          delete alerted[key]
          continue
        }
        const stamp = String(info.lastActivityAt)
        if (alerted[key] === stamp) continue
        const elapsedSec = Math.round(elapsedMs / 1000)
        const name = bot?.name ?? resolvedBotId ?? sessionId
        await onEvent?.({
          watchId: watchObj.id,
          source: { kind: 'watchdog', id: watchObj.id, name: watchObj.name, actor: 'watchdog', actorTrusted: true },
          trust: 'internal',
          sourceScope,
          threadKey: `watchdog:session:${resolvedBotId ?? sessionId}`,
          entityKey: `watchdog:session:${sessionId}`,
          eventType: 'watchdog.stalled',
          dedupeKey: `watchdog:${watchObj.id}:session:${sessionId}:${stamp}`,
          title: `Watchdog: ${name} stalled`,
          summary: `${name} has had no turn progress for ${elapsedSec}s (threshold ${cfg.staleAfterSec}s)`,
          body: [
            `Bot: ${name}${resolvedBotId ? ` (${resolvedBotId})` : ''}`,
            `Session: ${sessionId}`,
            `Stalled for: ${elapsedSec}s (threshold ${cfg.staleAfterSec}s)`,
          ].join('\n'),
          meta: {
            kind: 'session',
            botId: resolvedBotId ?? null,
            ...(resolvedRoomId ? { roomId: resolvedRoomId } : {}),
            sessionId,
            elapsedSec,
            staleAfterSec: cfg.staleAfterSec,
          },
        }, watchObj, { nowMs, expectedVersion: startVersion, token })
        alerted[key] = stamp
        emittedCount += 1
        if (watchObj.persistent === false) break
      }
    }

    // 2. Check active works in coordDb
    if ((emittedCount === 0 || watchObj.persistent !== false) && isTokenValid(token) && router.isWatchCurrent(watchObj.id, startVersion)) {
      const activeWorks = []
      if (cfg.workRef || cfg.workId) {
        const one = lookupWorkRecord(cfg)
        if (one && isWorkActiveForStale(one)) activeWorks.push(one)
      } else if (rt.coordDb?.listWorks) {
        const list = rt.coordDb.listWorks({
          ...(cfg.botId ? { botId: cfg.botId } : {}),
          activeOnly: true,
          limit: 200,
        })
        for (const w of list ?? []) {
          if (isWorkActiveForStale(w)) activeWorks.push(w)
        }
      }

      for (const work of activeWorks) {
        if (!isTokenValid(token) || !router.isWatchCurrent(watchObj.id, startVersion)) break
        const sourceScope = buildWorkSourceScope(work)
        if (!canWatchReceiveEvent(rt, watchObj, { source: { kind: 'watchdog' }, trust: 'internal', sourceScope }).allowed) {
          continue
        }
        const key = `work:${work.workId}`
        stillActiveKeys.add(key)
        const lastProgress = Number(work.updatedAt || work.startedAt || work.createdAt || 0)
        if (lastProgress <= 0) continue
        const elapsedMs = nowMs - lastProgress
        if (elapsedMs < staleAfterMs) {
          delete alerted[key]
          continue
        }
        const stamp = String(lastProgress)
        if (alerted[key] === stamp) continue
        const elapsedSec = Math.round(elapsedMs / 1000)
        const workLabel = work.workRef ? `#${work.workRef}` : work.workId
        const botName = work.botId ? (rt.botOf?.(work.botId)?.name ?? work.botId) : 'Bot'
        await onEvent?.({
          watchId: watchObj.id,
          source: { kind: 'watchdog', id: watchObj.id, name: watchObj.name, actor: 'watchdog', actorTrusted: true },
          trust: 'internal',
          sourceScope,
          threadKey: `watchdog:work:${work.workRef || work.workId}`,
          entityKey: `watchdog:work:${work.workId}`,
          eventType: 'watchdog.stalled',
          dedupeKey: `watchdog:${watchObj.id}:work:${work.workId}:${stamp}`,
          title: `Watchdog: work ${workLabel} stalled`,
          summary: `Work ${workLabel} (${botName}) has had no progress for ${elapsedSec}s (threshold ${cfg.staleAfterSec}s)`,
          body: [
            `Work: ${workLabel} (${work.workId})`,
            `Assignee: ${botName}`,
            `Status: ${work.status}`,
            `Stalled for: ${elapsedSec}s (threshold ${cfg.staleAfterSec}s)`,
          ].join('\n'),
          meta: {
            kind: 'work',
            workId: work.workId,
            workRef: work.workRef ?? null,
            botId: work.botId ?? null,
            ...(work.roomId ? { roomId: work.roomId } : {}),
            elapsedSec,
            staleAfterSec: cfg.staleAfterSec,
          },
        }, watchObj, { nowMs, expectedVersion: startVersion, token })
        alerted[key] = stamp
        emittedCount += 1
        if (watchObj.persistent === false) break
      }
    }

    if (!isTokenValid(token)) return emittedCount
    const afterWatch = router.getWatch(watchObj.id)
    const completedOneShot = Boolean(afterWatch && watchObj.persistent === false && afterWatch.status === 'completed' && emittedCount > 0)
    if (!afterWatch || (afterWatch.version !== startVersion && !completedOneShot)) return emittedCount

    // Prune cleared keys so runtime file stays small.
    const nextAlerted = {}
    for (const [k, v] of Object.entries(alerted)) {
      if (stillActiveKeys.has(k)) nextAlerted[k] = v
    }
    rtState.alerted = nextAlerted
    saveRuntime(watchObj.id, rtState, token)
    router.recordWatchCheck(watchObj.id, { nowMs, expectedVersion: afterWatch.version, token })
    return emittedCount
  }

  async function pollWatch(id, { nowMs = Date.now(), token: explicitToken } = {}) {
    const token = captureToken(explicitToken)
    const w = router.getWatch(id)
    if (!w || !INTERNAL_WATCH_KINDS.has(w.kind)) throw invalid(`Unknown internal watch "${id}"`)
    if (!w.enabled || w.status !== 'active') {
      return { ok: true, skipped: 'inactive', emitted: 0, watch: w }
    }
    let emitted = 0
    if (w.kind === 'work') emitted = await pollWorkWatch(w, { nowMs, token })
    else if (w.kind === 'watchdog') emitted = await pollWatchdog(w, { nowMs, token })
    else router.recordWatchCheck(id, { nowMs, expectedVersion: w.version, token })
    return { ok: true, emitted, watch: router.getWatch(id) }
  }

  // --- Timer management (only for `watchdog` and `work` with `stale`) ---

  function unschedule(id) {
    const t = timers.get(id)
    if (t !== undefined) {
      clearInterval(t)
      timers.delete(id)
    }
  }

  function needsTimer(watchObj) {
    if (!watchObj?.enabled || watchObj.status !== 'active') return false
    if (watchObj.kind === 'watchdog') return true
    if (watchObj.kind === 'work' && Array.isArray(watchObj.config?.events) && watchObj.config.events.includes('stale')) return true
    return false
  }

  function reschedule(watchObj, token) {
    unschedule(watchObj.id)
    if (!isTokenValid(token) || !needsTimer(watchObj)) return
    const boundToken = token ?? leaseFence?.tryCapture() ?? null
    if (leaseFence && !boundToken) return
    const fallback = watchObj.kind === 'watchdog' ? DEFAULT_WATCHDOG_INTERVAL_SEC : DEFAULT_WORK_INTERVAL_SEC
    const ms = Math.max(MIN_INTERNAL_INTERVAL_SEC, watchObj.intervalSec || fallback) * 1000
    const timer = setInterval(() => {
      if (!isTokenValid(boundToken)) {
        unschedule(watchObj.id)
        return
      }
      void pollWatch(watchObj.id, { token: boundToken }).catch(err => rt.warn?.('ds-bot: internal watch poll failed: %s', err))
    }, ms)
    timer.unref?.()
    timers.set(watchObj.id, timer)
  }

  function onWatchChanged(watchObj, action) {
    if (!watchObj) {
      reconcile()
      return
    }
    if (!INTERNAL_WATCH_KINDS.has(watchObj.kind)) return
    if (action === 'deleted') {
      unschedule(watchObj.id)
      clearRuntime(watchObj.id)
      return
    }
    const token = tryCaptureToken()
    if (watchObj.kind === 'work' && (action === 'created' || action === 'updated')) {
      if (token !== undefined && (!leaseFence || token)) baselineWorkWatch(watchObj, token)
    }
    if (watchObj.enabled && watchObj.status === 'active') reschedule(watchObj, token)
    else unschedule(watchObj.id)
  }

  function reconcile(token) {
    if (disposed) return
    const activeToken = token ?? leaseFence?.tryCapture() ?? null
    if (!writes() || (leaseFence && !activeToken)) {
      for (const id of Array.from(timers.keys())) unschedule(id)
      return
    }
    seedBaselines()
    const activeIds = new Set()
    for (const w of router.listWatches({ isUser: true })) {
      if (!INTERNAL_WATCH_KINDS.has(w.kind)) continue
      if (w.kind === 'work' && w.enabled && w.status === 'active') baselineWorkWatch(w, activeToken)
      if (needsTimer(w)) {
        activeIds.add(w.id)
        if (!timers.has(w.id)) reschedule(w, activeToken)
      } else {
        unschedule(w.id)
      }
    }
    for (const id of Array.from(timers.keys())) {
      if (!activeIds.has(id)) unschedule(id)
    }
  }

  function reloadForLease(token) {
    for (const id of Array.from(timers.keys())) unschedule(id)
    activeSessions.clear()
    sessionStatus.clear()
    knownChatSessions.clear()
    knownRoomGoals.clear()
    knownRoomTasks.clear()
    reconcile(token)
  }

  function stopForLostLease() {
    for (const id of Array.from(timers.keys())) unschedule(id)
    activeSessions.clear()
    sessionStatus.clear()
  }

  function dispose() {
    disposed = true
    for (const t of timers.values()) clearInterval(t)
    timers.clear()
    activeSessions.clear()
    sessionStatus.clear()
    knownChatSessions.clear()
    knownRoomGoals.clear()
    knownRoomTasks.clear()
  }

  return {
    validateConfig,
    seedBaselines,
    markSessionActivity,
    onAgentStatus,
    onSessionReleased,
    onEntityDeleted,
    onSessionEvent,
    onAssistantStream,
    onSessionSignal,
    onRoomSignal,
    onStateSaved,
    pollWatch,
    onWatchChanged,
    reconcile,
    reloadForLease,
    stopForLostLease,
    dispose,
  }
}
