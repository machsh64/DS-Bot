// Client channel: the team view the browser renders, and the POST /api/bot endpoints.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PUBLISH_ISSUE } from './issue-report.js'
import { install as installBtw } from './btw.js'
import { install as installSide } from './side.js'
import { partsRoutes, questionReply, viewReply } from './parts.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'
import { validateViewAnswer } from '../deep-view/core.js'
import { validateOnePasswordConfig } from './secret-providers/onepassword.js'
import { splitRef } from './text.js'
import { BACKGROUND_AFTER_MAX_SEC, COLORS, EXTRA_COLORS, MAX_USAGE_MODEL_COLORS, ROUTE, SEND_CONFIRM_CLAIM_WAIT_MS, SEND_CONFIRM_REMOTE_WAIT_MS, SEND_CONFIRM_WAIT_MS, safeSendConfirmErrorCode } from './constants.js'
import { isAccent } from '../shared/inks.js'
import { presentedFileName } from '../shared/group-replies.js'
import { COMPUTER_APPEARANCE_FIELDS } from '../shared/appearance.js'
import { SESSION_OBSERVATION_ABORT_MESSAGE, errorCode, isSessionObservationAbort } from './errors.js'
import { createStagedUploads } from './staged-uploads.js'
import { createChannelRegistry } from './channel-registry.js'
import { cloudAuthRoutes } from './cloud-auth.js'
import { diagnosticsRoutes } from './diagnostics.js'
import { phoneRoutes } from './phone.js'
import { providerRoutes } from './providers.js'
import { telemetryRoutes } from './telemetry.js'
import { announcementRoutes } from './announcements.js'
import { mcpCallsRoutes } from './mcp-calls.js'
import { isHiddenPeerTurnFor } from './steer.js'
import { sideAppRoutes } from './side-app.js'
import { localAgentAccountRoutes } from './local-agents/index.js'
import { xaiPlanRoutes } from './xai-plan.js'
import { scheduleScriptRoutes } from './script-schedules.js'
import { REMOTE_CORRUPT_SESSION_MESSAGE } from '../shared/session-corruption.js'
import { sessionRecoveryRoutes } from './session-recovery.js'
import { settingsIntentRoutes } from './settings-intent.js'
import { inboxRoutes } from './inbox.js'
import { normalizeWorkerConfig } from './worker-routing.js'
import { resolvedViewsRoutes } from './resolved-views.js'
import { LIVE_DOMAINS, REMOTE_EXCLUDED_LIVE_DOMAINS, install as installLiveVersions } from './live-versions.js'
import { initiativeRoutes } from './initiative.js'
import {
  createLivePcmWorkletRoute,
  createLiveRealtimeWsRelay,
  liveVoiceRoutes,
} from './live-realtime.js'
import { chatgptRoutes, modelRoutes, prefsRoutes, stateRoutes } from './channel-routes/core.js'
import { historyRoutes, sessionReadRoutes, usageRoutes } from './channel-routes/history.js'
import { appearanceRoutes, avatarRoutes, botRoutes, workRoutes } from './channel-routes/bots.js'
import { agentRoutes, folderRoutes, goalTaskRoutes, roomRoutes, sectionRoutes } from './channel-routes/rooms.js'
import { btwSideRoutes, cardRoutes, messagingRoutes } from './channel-routes/messaging.js'
import {
  apiRoutes,
  capabilityRoutes,
  connectorRoutes,
  deepseekRoutes,
  imRoutes,
  learningRoutes,
  localAgentRoutes,
  memoryRoutes,
  mobileRoutes,
  scheduleRoutes,
  secretRoutes,
  updateRoutes,
} from './channel-routes/domains.js'
import { browserRoutes, speechRoutes } from './channel-routes/browser-speech.js'

// Remaining inline `switch (endpoint)` cases in `handle()` below. All non-prefix
// endpoints have migrated onto `registerChannelRoutes` (guarded by `test/channel-registry.test.js`).
export const INLINE_CHANNEL_ROUTES = Object.freeze([])

// Prefix-dispatched route families handled by the `default:` fallback of `handle()`.
// Verified 1-for-1 against every dispatcher's AST in `test/channel-registry.test.js`.
export const PREFIX_CHANNEL_ROUTES = Object.freeze([
  Object.freeze({
    domain: 'computer',
    prefix: 'computer-',
    names: Object.freeze([
      'set-enabled', 'cursor-wait', 'set-level', 'revoke-app', 'provider-retry', 'system-status',
      'permission', 'open-settings', 'stop', 'takeover', 'handback', 'allow-foreground',
      'user-active', 'shot', 'target-icon', 'app-answer', 'hold-answer',
    ]),
  }),
  Object.freeze({
    domain: 'workspace',
    prefix: 'workspace-',
    names: Object.freeze(['changes', 'unwatch', 'search', 'read', 'open', 'list', 'watch']),
  }),
  Object.freeze({
    domain: 'terminal',
    prefix: 'terminal-',
    names: Object.freeze(['shells', 'list', 'open', 'read', 'clear', 'rename', 'input', 'resize', 'close']),
  }),
  Object.freeze({
    domain: 'engine',
    prefix: 'engine-',
    names: Object.freeze([
      'settings-list', 'settings-open-file', 'settings-mutate',
      'account-state', 'account-signin', 'account-cancel', 'account-signout', 'account-running-tasks',
      'plugins-list', 'plugins-inventory', 'plugins-open-ui-dir', 'plugins-exempt-version',
      'plugins-toggle-bundle', 'plugins-toggle-plugin', 'plugins-install', 'plugins-remove',
      'presets-list', 'presets-read', 'presets-default',
      'archived-list', 'archived-unarchive',
      'web-providers', 'credentials-describe', 'credentials-set', 'credentials-unset',
      'model-catalog', 'classic-sessions', 'inactive-sessions-set', 'inactive-sessions',
    ]),
  }),
  Object.freeze({
    domain: 'engine-feedback',
    prefix: 'engine-feedback-',
    names: Object.freeze(['list', 'put', 'delete']),
  }),
  Object.freeze({
    domain: 'plugins',
    prefix: 'plugins-',
    names: Object.freeze([
      'list', 'catalog-refresh', 'install', 'toggle', 'remove', 'update',
      'slot-set', 'bot-toggle', 'consent', 'custom-save', 'custom-remove',
      'source-save', 'source-remove', 'retry', 'versions', 'detail', 'surface',
    ]),
  }),
  Object.freeze({
    domain: 'session-follow',
    prefix: 'session-',
    names: Object.freeze(['page']),
  }),
  Object.freeze({
    domain: 'session-controls',
    prefix: 'session-',
    names: Object.freeze([
      'controls', 'model', 'permission', 'commands', 'command-run', 'skills', 'files',
      'question-answer', 'question-dismiss', 'question-hold', 'queue-update', 'feedback',
    ]),
  }),
  Object.freeze({
    domain: 'jobs',
    prefix: 'job-',
    names: Object.freeze(['list', 'read', 'kill']),
  }),
])

const STAGED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const STAGED_MS = 30 * 60_000
const STAGED_SWEEP_MS = 5 * 60_000
const STAGED_FILE_MAX = 16 * 1024 * 1024
const UPLOAD_FILE_MAX = 64 * 1024 * 1024
const STAGED_TOTAL_MAX = 64 * 1024 * 1024
const STAGED_MAX_ENTRIES = 20

function decodeHeaderFileName(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  try {
    return sanitizeFileName(decodeURIComponent(raw))
  } catch {
    return sanitizeFileName(raw)
  }
}

async function readBoundedBytes(stream, maxBytes, signal) {
  if (!stream) return { bytes: Buffer.alloc(0) }
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted?.()
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return { tooLarge: true }
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  return { bytes: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total) }
}

function sanitizeFileName(raw) {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? ''
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 255)
  return clean === '.' || clean === '..' ? '' : clean
}

function decodeCanonicalBase64(data, maxBytes, { allowEmpty = false } = {}) {
  if (typeof data !== 'string') return { invalid: true }
  if (data === '') return allowEmpty ? { bytes: Buffer.alloc(0) } : { invalid: true }
  const maxEncoded = Math.ceil(maxBytes / 3) * 4
  if (data.length > maxEncoded) return { tooLarge: true }
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { invalid: true }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > maxBytes) return { tooLarge: true }
  if (bytes.toString('base64') !== data) return { invalid: true }
  return { bytes }
}

const LANGUAGES = {
  zh: 'Chinese (简体中文)',
  'zh-tw': 'Traditional Chinese (繁體中文)',
  'zh-hk': 'Traditional Chinese (繁體中文)',
  'zh-mo': 'Traditional Chinese (繁體中文)',
  'zh-hant': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  de: 'German (Deutsch)',
}
const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)
const nonNegativeInt = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined)

// Local CLI agents run many internal tool steps inside one DSH turn, so their
// `assistant/message.usage` carries cumulative billed tokens. Replace DSH's
// cumulative `contextPressure` wholesale with the CLI's per-step occupancy, or
// omit it when the CLI has no fresh occupancy sample yet (e.g. after compaction).
export function runStatsValues(values, localContext) {
  if (values === null || values === undefined || typeof values !== 'object') return values
  const used = localContext?.stale === true ? undefined : nonNegativeInt(localContext?.used)
  const contextWindow = positiveInt(localContext?.size) ?? positiveInt(values.contextPressure?.contextWindow)
  return {
    ...values,
    contextPressure: used !== undefined && contextWindow !== undefined
      ? { pressureTokens: used, projectedTokens: used, contextWindow }
      : undefined,
  }
}

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const MEMORY_LIMIT_SCOPES = new Set(['group', 'bot', 'team'])
const MEMORY_LIMIT_MIN = 1_000
const MEMORY_LIMIT_MAX = 200_000

export { errorCode }

export function install(rt) {
  installBtw(rt)
  installSide(rt)
  const { ctx, state } = rt

  // The DSH interface language of the last browser that asked for the team.
  let uiLocale
  rt.uiLocale = () => uiLocale
  rt.uiLanguage = () => {
    if (uiLocale === undefined) return undefined
    const lower = uiLocale.toLowerCase()
    return LANGUAGES[lower] ?? LANGUAGES[lower.split('-')[0]] ?? uiLocale
  }

  // Photos and files staged by `stage-image` / `stage-file` / `stage-upload-*`, kept until the message that names them is sent.
  const staged = new Map()
  const stagedFiles = new Map()
  const stagedTotalBytes = () => {
    let total = 0
    for (const entry of staged.values()) if (!entry.path) total += entry.byteLength ?? 0
    for (const entry of stagedFiles.values()) if (!entry.path) total += entry.byteLength ?? 0
    return total
  }
  const sweepStaged = (now = Date.now()) => {
    for (const [id, entry] of staged) if (entry.at < now - STAGED_MS) { staged.delete(id); entry.dispose?.() }
    for (const [id, entry] of stagedFiles) if (entry.at < now - STAGED_MS) { stagedFiles.delete(id); entry.dispose?.() }
  }
  const evictOldestStaged = () => {
    const oldestImg = staged.entries().next().value
    const oldestFile = stagedFiles.entries().next().value
    if (oldestImg === undefined && oldestFile === undefined) return false
    if (oldestFile === undefined || (oldestImg !== undefined && oldestImg[1].at <= oldestFile[1].at)) {
      staged.delete(oldestImg[0])
      oldestImg[1].dispose?.()
    } else {
      stagedFiles.delete(oldestFile[0])
      oldestFile[1].dispose?.()
    }
    return true
  }
  const pruneStaged = (map, incomingBytes, now) => {
    sweepStaged(now)
    while (map.size >= STAGED_MAX_ENTRIES) {
      const oldest = map.entries().next().value
      if (oldest === undefined) break
      map.delete(oldest[0])
      oldest[1].dispose?.()
    }
    while (stagedTotalBytes() + incomingBytes > STAGED_TOTAL_MAX && evictOldestStaged()) { /* evict oldest across both maps */ }
  }
  const maxImageBytesOf = () => {
    const hostImageMax = ctx.get?.('attachments')?.imageLimits?.maxImageBytes
    return Number.isFinite(hostImageMax) && hostImageMax > 0
      ? Math.min(hostImageMax, STAGED_FILE_MAX)
      : STAGED_FILE_MAX
  }
  const stagedUploads = createStagedUploads({
    staged,
    stagedFiles,
    stagedTypes: STAGED_TYPES,
    uploadFileMax: UPLOAD_FILE_MAX,
    maxImageBytesOf,
    sanitizeFileName,
    decodeCanonicalBase64,
    hasFileUploads: () => typeof ctx.get?.('fileUploads')?.uploadStream === 'function',
    pruneStaged,
    sweepStaged,
  })
  const ok = value => ({ ok: true, value })
  const fail = (message, code = 'bot/error', details = {}) => ({ ok: false, error: { code, message, details } })
  // Models come from DSH, not state.json, so a provider added on the Models pages of Settings
  // changes the view without a new revision.
  let cachedModelsKeyCatalog
  let cachedModelsKeyDefault
  let cachedModelsKeyStr = ''
  const modelsKey = () => {
    const catalog = rt.cachedCatalog()
    const def = rt.cachedDefault() ?? ''
    if (catalog === cachedModelsKeyCatalog && def === cachedModelsKeyDefault) return cachedModelsKeyStr
    cachedModelsKeyCatalog = catalog
    cachedModelsKeyDefault = def
    cachedModelsKeyStr = `${catalog.map(entry => `${entry.ref}${entry.needsKey ? '!' : ''}${entry.reasoning ? `:${JSON.stringify(entry.reasoning)}` : ''}`).join(',')}|${def}`
    return cachedModelsKeyStr
  }
  const publicCards = (cards, decorate) => Object.fromEntries(Object.entries(cards ?? {}).map(([sessionId, raw]) => {
    const { imOrigin: _imOrigin, ...card } = raw
    const extra = decorate?.(sessionId, raw)
    return [sessionId, extra === undefined ? card : { ...card, ...extra }]
  }))

  // Secondary (read-only) windows read coordination.sqlite directly in readonly mode
  // (WAL on Unix/macOS; DELETE journal mode on Windows) without taking write locks or scheduling.
  const existingCoord = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const readOnlyCoord = () => (rt.readOnly() !== undefined ? existingCoord() : null)

  const coordTaskStatus = (work, openWaits) => {
    if (work.status === 'done') return 'completed'
    if (work.status === 'failed') return 'failed'
    if (work.status === 'stopped') return 'stopped'
    if (openWaits.some(w => w.kind === 'approval')) return 'waiting_approval'
    if (work.status === 'waiting' || openWaits.length > 0) return 'waiting_work'
    return 'running'
  }

  const readOnlyTasksForBot = (bot) => {
    const base = rt.taskViewOf?.(bot) ?? []
    const db = readOnlyCoord()
    if (!db) return base
    try {
      const works = db.listWorks({ botId: bot.id, kind: 'task', limit: 100 }).filter(w => w.apiRunId === null && w.originKind !== 'request_dedup')
      if (works.length === 0) return base
      const seen = new Set(base.map(item => item.id))
      const merged = [...base]
      for (const work of works) {
        const taskId = work.meta?.taskId ?? work.meta?.legacyTaskId ?? (work.workId.startsWith('task:') ? work.workId.slice(5) : work.workId)
        if (seen.has(taskId)) continue
        seen.add(taskId)
        const waits = db.listWaits({ workId: work.workId, status: 'open', limit: 20 })
        merged.push({
          id: taskId,
          sessionId: work.sessionId ?? work.logicalAddress,
          title: work.title ?? 'Background task',
          status: coordTaskStatus(work, waits),
          createdAt: work.createdAt,
          updatedAt: work.updatedAt,
          ...(work.startedAt != null ? { startedAt: work.startedAt } : {}),
          ...(work.finishedAt != null ? { finishedAt: work.finishedAt } : {}),
          ...(work.roomId != null ? { roomId: work.roomId } : {}),
          ...(work.resultSummary != null ? { summary: work.resultSummary } : {}),
          ...(work.error?.message ? { error: work.error.message } : {}),
        })
      }
      return merged
    } catch {
      return base
    }
  }

  const readOnlyLiveOverlay = (baseLive) => {
    const db = readOnlyCoord()
    if (!db) return baseLive
    try {
      const activeWorks = db.listWorks({ activeOnly: true, limit: 500 }).filter(w => w.apiRunId === null && w.originKind !== 'request_dedup')
      const botsWork = { ...baseLive.work.bots }
      const activity = { ...baseLive.activity }
      const paused = [...baseLive.work.paused]
      const seenPaused = new Set(paused.map(item => item?.id).filter(Boolean))

      for (const work of activeWorks) {
        if (work.status === 'running' && work.botId && rt.botOf(work.botId)) {
          if (botsWork[work.botId] === undefined) {
            botsWork[work.botId] = {
              sessionId: work.sessionId ?? rt.chatOf(work.botId),
              since: work.claimedAt ?? work.startedAt ?? work.updatedAt,
              ...(work.kind === 'task' ? { taskId: work.meta?.taskId ?? work.meta?.legacyTaskId ?? (work.workId.startsWith('task:') ? work.workId.slice(5) : work.workId) } : {}),
            }
          }
          if (activity[work.botId] === undefined || activity[work.botId] === 'idle') {
            activity[work.botId] = 'working'
          }
        }
        if ((work.status === 'paused' || work.status === 'needs_verification') && !seenPaused.has(work.workId)) {
          seenPaused.add(work.workId)
          paused.push({
            id: work.workId,
            ...(work.workRef ? { ref: work.workRef } : {}),
            botId: work.botId,
            to: work.botId,
            reason: work.pauseReason ?? work.status,
            detail: work.pauseDetail ?? null,
            status: work.status,
            at: work.updatedAt,
          })
        }
      }

      // `baseLive.work.waiting` (`rt.waitingView()`) already reads `rt.coordDb` directly
      // and returns `{ bots, rooms, for, waits }`; keep its exact shape intact.
      const delegations = rt.roomDelegationsView?.(db) ?? baseLive.work?.delegations ?? {}
      return {
        ...baseLive,
        activity,
        work: {
          ...baseLive.work,
          bots: botsWork,
          delegations,
          paused,
        },
      }
    } catch {
      return baseLive
    }
  }

  const findUserQuestionWaits = ({ kind, cardId, callId, includeClosed = false, exactCardOnly = false }) => {
    const db = existingCoord()
    if (!db || db.readonly || db.isClosed?.()) return { db, matches: [] }
    const matches = db.findUserQuestionWaitsByCard({
      cardKind: kind,
      cardId,
      callId,
      includeClosed,
      exactCardOnly,
    })
    return { db, matches }
  }

  // The card answer is sent as a real user/card reply, not as a coordination relay batch.
  // Carry the owning work on that reply so the continuation turn can rejoin the delegation
  // tree; only non-foreground works need lifecycle adoption.
  const userQuestionReplySource = ({ sessionId, kind, cardId, callId }) => {
    const found = findUserQuestionWaits({ sessionId, kind, cardId, callId })
    const { db } = found
    if (!db) return {}
    let { matches } = found
    const foregroundSource = () => {
      const botId = rt.chatOwners?.get?.(sessionId) ?? rt.selfOf?.(sessionId)
      const work = botId === undefined ? undefined : (db.getForegroundWork?.(botId) ?? rt.ensureForegroundWorkForBot?.(botId))
      return work === undefined ? {} : { coordWorkId: work.workId }
    }
    if (matches.length === 0 && typeof cardId === 'string' && cardId !== '') {
      // Cancellation closes the wait before the user necessarily closes the card. The wait row
      // is still the durable card→work binding: use it to route the late answer into the
      // terminal discard path instead of falling back to the foreground work.
      matches = findUserQuestionWaits({ kind, cardId, includeClosed: true, exactCardOnly: true }).matches
        .filter(wait => wait.status !== 'open')
    }
    if (matches.length === 0) return foregroundSource()
    let fallback
    let terminal
    for (const wait of matches) {
      const work = db.getWork(wait.workId)
      if (!work) continue
      const base = { coordWorkId: work.workId, coordWaitTarget: wait.targetId }
      if (work.status === 'done' || work.status === 'failed' || work.status === 'stopped' || wait.status === 'cancelled') {
        if (work.kind !== 'foreground') {
          terminal ??= {
            ...base,
            coordDirectContinuation: true,
            coordDiscardContinuation: true,
            idempotencyKey: `coord-direct:${work.workId}:${kind}:${cardId}:${randomUUID()}`,
          }
        }
        continue
      }
      if (work.kind === 'foreground') {
        fallback ??= base
        continue
      }
      return {
        ...base,
        coordDirectContinuation: true,
        idempotencyKey: `coord-direct:${work.workId}:${kind}:${cardId}:${randomUUID()}`,
      }
    }
    return terminal ?? fallback ?? foregroundSource()
  }

  // Closes any open `waits(kind='user_question')` matching a question or view card when the
  // user submits or dismisses it. Runs only on the writable lock-holding host.
  const resolveUserQuestionWait = ({ sessionId, kind, cardId, callId, status = 'resolved', resolution }) => {
    const { db, matches } = findUserQuestionWaits({ sessionId, kind, cardId, callId })
    if (!db || db.readonly || db.isClosed?.()) return undefined
    try {
      if (matches.length === 0) return { matches: [], resolvedWorkIds: [] }
      const realWokenWorkIds = []
      db.transaction(() => {
        for (const w of matches) {
          db.resolveWait({
            waitId: w.waitId,
            status,
            resolution: { kind, cardId, sessionId, ...resolution },
            wake: false,
          })
          // `answerQuestion` / `answerView` already delivered the reply via `agent.followup`
          // (and `dismiss-*` must not start a turn). Wake the work only when no required waits
          // remain open AND there is at least one unread waking message waiting in its inbox,
          // so we never fire a phantom `"(continue work)"` turn when inbox is empty.
          const openReq = db.listWaits({ workId: w.workId, status: 'open', limit: 20 })
            .filter(item => item.required)
          if (openReq.length === 0) {
            const work = db.getWork(w.workId)
            if (work && (work.status === 'waiting' || work.status === 'idle')) {
              const unreadWaking = db.listInbox(w.workId, { unreadOnly: true, includeNotes: false, limit: 1 })
              if (unreadWaking.length > 0) {
                const requeued = db.requeueInterruptedWork(w.workId, { reason: 'pending_inbox_after_user_question' })
                if (requeued?.requeued === true) realWokenWorkIds.push(w.workId)
              }
            }
          }
        }
      })
      for (const workId of realWokenWorkIds) {
        void Promise.resolve(rt.kickScheduler?.({ workId })).catch(() => {})
      }
      return { matches, resolvedWorkIds: matches.map(w => w.workId) }
    } catch (error) {
      rt.warn?.('ds-bot: resolving user_question wait (%s) failed: %s', cardId ?? sessionId, error?.message ?? error)
      return undefined
    }
  }

  const botTailOf = (botId) => {
    const partId = rt.chatOf?.(botId) ?? botId
    const tail = rt.chatTail?.(partId)
    const liveTurn = rt.latestTurnOf?.(partId)
    const latestTurn = tail?.latestTurn !== undefined && liveTurn !== undefined
      ? Math.max(tail.latestTurn, liveTurn)
      : (liveTurn ?? tail?.latestTurn)
    return {
      ...(tail ? { lastAt: tail.lastAt, preview: tail.preview, ...(tail.lastBotAt !== undefined ? { lastBotAt: tail.lastBotAt } : {}) } : {}),
      ...(latestTurn !== undefined ? { latestTurn } : {}),
    }
  }
  const cleanPartsView = segments => {
    const cleanParts = segments.filter(segment => segment.cleanPart === true).map(segment => segment.sessionId)
    return cleanParts.length > 0 ? { cleanParts } : {}
  }
  const view = ({ omitModels = false } = {}) => ({
    revision: state.revision,
    workspaceId: state.workspaceId ?? null,
    // `mainBotId` is the first Main Bot, which the sidebar shows as its tile.
    mainBotId: state.mainBotIds[0] ?? null,
    mainBotIds: state.mainBotIds,
    // `sessionId` is the Bot's current own-chat part; `parts` its earlier ones.
    // `waiting`: the Bot holds its greeting until the user picks its model or fixes
    // what failed it. `blocked`: the facts of a failure only the user can fix (turns.js).
    bots: Object.values(state.bots).map(({ segments, kickoff, agentPresetDefault, agentPresetDefaultPending, tasks: _rawTasks, pace: _pace, ...bot }) => {
      const partId = rt.chatOf(bot.id)
      const botTasks = readOnlyTasksForBot(state.bots[bot.id])
      const workers = rt.publicWorkersOf?.(bot.id)
      return {
        ...bot, sessionId: partId, parts: (segments ?? []).map(segment => segment.sessionId),
        ...cleanPartsView(segments ?? []),
        ...(botTasks.length > 0 ? { tasks: botTasks } : {}),
        ...(workers?.length ? { workers } : {}),
        ...(kickoff ? { waiting: true } : {}),
        // The return the Bot set, and where it is with what it takes care of (initiative.js).
        ...rt.initiativeView?.(state.bots[bot.id]),
        // `engine` is the Bot's local-agent route, present only on abots.
        ...(rt.localAgentBadge?.(bot.model ?? bot.appliedModel) !== undefined ? { engine: rt.localAgentBadge(bot.model ?? bot.appliedModel) } : {}),
        ...botTailOf(bot.id),
      }
    }),
    // `sessionId` is the group's own Session's current part, `ownParts` its earlier
    // ones; `parts` the members' hidden group Sessions and their earlier segments,
    // for usage.
    rooms: Object.values(state.rooms).map(({ log, seen, seenGaps, cleanFloor, cleanFloorGaps, paused, forDuty, sessions, segments, parts: ownParts, ...room }) => {
      const archived = [...Object.values(segments ?? {}).flat(), ...(ownParts ?? [])]
      const workers = rt.publicWorkersOf?.(undefined, room.id) ?? []
      const parts = [...Object.values(sessions ?? {}), ...archived.map(segment => segment.sessionId)]
      const memberSessions = Object.fromEntries(room.members.filter(id => typeof sessions?.[id] === 'string').map(id => [id, sessions[id]]))
      const raw = (log ?? []).filter(line => line.kind === undefined).at(-1)
      const last = raw === undefined ? undefined : rt.projectRoomLine(room, raw)
      const lastBody = last ? (last.text || (Array.isArray(last.presented) ? last.presented.map(file => presentedFileName(file.path)).join(', ') : '')) : ''
      return { ...room, ...(workers.length ? { workers } : {}), sessionId: rt.sessionOfRoom(room), ownParts: (ownParts ?? []).map(segment => segment.sessionId), parts, memberSessions, ...cleanPartsView(archived), ...(last ? { lastAt: last.time, preview: last.who === 'User' ? lastBody : `${last.who}：${lastBody}` } : {}) }
    }),
    // Deleted private Bots whose folder, memory and chats stay closed to the others.
    privateArchives: rt.archivesView(),
    exchangeTurns: state.exchangeTurns,
    questions: publicCards(state.questions, (sessionId, card) => {
      const imWithheld = rt.questionImWithheld?.(sessionId, card)
      return imWithheld === undefined ? undefined : { imWithheld }
    }),
    views: publicCards(state.views),
    closedCards: state.closedCards ?? {},
    closedCardSeqs: state.closedCardSeqs ?? {},
    // Aside answers of each Bot's current part, newest first. Not part of the
    // model-visible history; earlier parts send their cards on their own pages.
    btwCards: rt.btwView?.() ?? {},
    // Each Bot's side chats, in creation order. The answers never join the
    // model-visible history; the side panel reads them here.
    sideChats: rt.sideView?.() ?? {},
    // The team's DSH Agent (at most one): plain dsh Sessions, not Bots.
    agents: Object.values(state.agents),
    // Sidebar sections that group Bots, group chats and the DSH Agent by workflow.
    sections: state.sections ?? [],
    // Key names and who may use them; values never leave the host.
    secrets: rt.secretsView(),
    // How the secrets file is stored and whether this process can read it now.
    secretStore: rt.secretStoreStatus(),
    capabilities: rt.capabilityLibraryView(),
    secretRequests: Object.fromEntries(Object.entries(state.secretRequests ?? {}).map(([botId, requests]) => [
      botId, requests.filter(request => request.roomId === undefined
        || (request.status !== 'pending' && request.answerPending !== true)
        || rt.isLocalAgentSession?.(rt.groupSecretSession(botId, request)) !== true)
        .map(request => request.answerPending === true ? { ...request, status: 'pending' } : request),
    ])),
    connectorRequests: state.connectorRequests ?? {},
    mailRequests: state.mailRequests ?? {},
    colors: [...COLORS, ...EXTRA_COLORS],
    ...(omitModels ? {} : { models: rt.cachedCatalog() }),
    defaultModel: rt.cachedDefault() ?? null,
    profileDefaultModel: rt.defaultRef() ?? null,
    permissions: rt.permissionCatalog?.() ?? null,
    modelsKey: modelsKey(),
    prefs: state.prefs,
    imageLimits: (() => {
      const hostLimits = ctx.get?.('attachments')?.imageLimits
      const hostImageMax = hostLimits?.maxImageBytes
      const maxImageBytes = Number.isFinite(hostImageMax) && hostImageMax > 0
        ? Math.min(hostImageMax, STAGED_FILE_MAX)
        : STAGED_FILE_MAX
      const mediaTypes = Array.isArray(hostLimits?.mediaTypes)
        ? hostLimits.mediaTypes.filter(type => STAGED_TYPES.has(type))
        : undefined
      const maxImagesPerMessage = Number.isFinite(hostLimits?.maxImagesPerMessage) && hostLimits.maxImagesPerMessage > 0
        ? hostLimits.maxImagesPerMessage
        : undefined
      const maxMessageImageBytes = Number.isFinite(hostLimits?.maxMessageImageBytes) && hostLimits.maxMessageImageBytes > 0
        ? hostLimits.maxMessageImageBytes
        : undefined
      return {
        maxImageBytes,
        maxFileBytes: UPLOAD_FILE_MAX,
        maxBatchBytes: STAGED_TOTAL_MAX,
        ...(maxImagesPerMessage !== undefined ? { maxImagesPerMessage } : {}),
        ...(maxMessageImageBytes !== undefined ? { maxMessageImageBytes } : {}),
        ...(mediaTypes && mediaTypes.length > 0 ? { mediaTypes } : {}),
      }
    })(),
    approvalReviews: rt.approvalReviewsView?.() ?? [],
    // Whether a Desktop window should serve Bot browser reads (see browser.js).
    browser: rt.browserEnabled,
    // False when config.memory turns memory off: no Memory row or panel.
    memory: rt.memoryEnabled !== false,
    memoryReview: rt.memoryReviewEnabled?.() === true,
    memoryReviewAvailable: rt.memoryEnabled === true && rt.config?.memoryReview !== false,
    learningEnabled: rt.learningEnabled?.() === true,
    learningAvailable: rt.learningAvailable?.() === true,
    codeModeAvailable: typeof rt.codeModeFor === 'function',
    // Set while another dsh host holds the team (store.js): why this one cannot change it.
    readOnly: rt.readOnly() ?? null,
    // IM connections (settings → IM): one per chat-app bot the user added.
    im: rt.imView?.() ?? { connections: [], platforms: [] },
    // The computer-use switch, the provider it mounts, and each Bot's level and app grants.
    computer: rt.computerView?.() ?? { enabled: false },
  })
  // Per-domain live state caching: each live domain tracks an integer
  // version counter prefixed by `liveRun`. Subviews rebuild lazily only when their
  // cached version lags behind the current version, eliminating full rebuilds and
  // `JSON.stringify` hashing on unchanged `state` polls.
  if (rt.liveVersions === undefined) installLiveVersions(rt)
  const { versionOf: liveVersionOf, tokenOf: liveTokenOf, key: liveKeyOf } = rt.liveVersions
  const bumpLive = (...domains) => rt.bumpLive(...domains)

  // State-derived live domains that may change when `state.json` saves or adopts.
  const STATE_DERIVED_LIVE_DOMAINS = [
    'inbox', 'botTails', 'releaseNotes', 'work', 'activity', 'memoryNews',
    'secrets', 'secretStore', 'connectors', 'capabilityStatuses',
    'phone', 'imStatus', 'imVia', 'plugins', 'learning', 'learningSettled',
    'api', 'apiVia', 'computerLive', 'resolvedViewsRev',
  ]
  const offLiveSaved = rt.onSaved?.(() => bumpLive(...STATE_DERIVED_LIVE_DOMAINS))
  const offLiveAdopted = rt.onAdopted?.(() => bumpLive(...STATE_DERIVED_LIVE_DOMAINS))
  const offLiveApproval = rt.onApproval?.(() => bumpLive('work', 'activity', 'inbox'))
  const offLiveHolds = rt.browserChannel?.subscribeHolds?.(() => bumpLive('browserHolds', 'inbox'))
  const offLiveInbox = rt.onInboxChanged?.(() => bumpLive('inbox'))

  // O(1) scalar probes for cheap external flags so lock transitions, Voice Input
  // attach/detach, privacy prompt dismissal, memory review counts, and release notes
  // never go stale without touching any heavy subview builder.
  let probeInitialized = false
  let lastProbeReadOnly
  let lastProbeSpeech
  let lastProbeTelemetryPrompt
  let lastProbeMemoryReviews
  let lastProbeReleaseNotesKey
  let lastProbeModelsKey
  let lastCoordDb = null
  let lastCoordChangeVersion
  let lastCoordDbView = null
  const deepEqualValue = (a, b) => {
    if (Object.is(a, b)) return true
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
    const aArr = Array.isArray(a)
    if (aArr !== Array.isArray(b)) return false
    if (aArr) {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) if (!deepEqualValue(a[i], b[i])) return false
      return true
    }
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    if (keysA.length !== keysB.length) return false
    for (const key of keysA) {
      if (!Object.hasOwn(b, key) || !deepEqualValue(a[key], b[key])) return false
    }
    return true
  }
  const readCoordDbView = () => ({
    waiting: rt.waitingView?.() ?? {},
    paused: rt.pausedWorksView?.() ?? [],
    delegations: rt.roomDelegationsView?.() ?? {},
  })
  const readCoordChangeVersion = (db) => {
    if (!db || db.isClosed?.()) return undefined
    try {
      if (typeof db.changeVersion === 'function') return db.changeVersion()
      const row = db.raw?.prepare?.('PRAGMA data_version')?.get?.()
      return row?.data_version
    } catch {
      return undefined
    }
  }
  const syncCheapLiveDomains = () => {
    const ro = rt.readOnly() ?? null
    const speech = Boolean(ctx.get?.('speechController'))
    const telemetryPrompt = rt.telemetry?.shouldPromptNotice?.() === true
    const memoryReviews = rt.memoryReviews()
    const releaseNotesKey = `${rt.currentReleaseVersion?.() ?? ''}|${state.lastSeenVersion ?? ''}`
    const currentModelsKey = modelsKey()
    rt.sweepSideAppOpens?.()
    rt.sweepPhonePairing?.()
    const coordDb = ro !== null ? readOnlyCoord() : (rt.existingCoordDb?.() ?? null)
    const coordVer = readCoordChangeVersion(coordDb)
    if (!probeInitialized) {
      probeInitialized = true
      lastProbeReadOnly = ro
      lastProbeSpeech = speech
      lastProbeTelemetryPrompt = telemetryPrompt
      lastProbeMemoryReviews = memoryReviews
      lastProbeReleaseNotesKey = releaseNotesKey
      lastProbeModelsKey = currentModelsKey
      lastCoordDb = coordDb
      lastCoordChangeVersion = coordVer
      lastCoordDbView = ro === null && coordDb !== null ? readCoordDbView() : null
      return
    }
    if (ro !== lastProbeReadOnly) {
      lastProbeReadOnly = ro
      // DAG in live-versions.js expands `readOnly` to `work`, `activity`, `api`, `phone`, `inbox`.
      bumpLive('readOnly')
    }
    if (speech !== lastProbeSpeech) {
      lastProbeSpeech = speech
      bumpLive('speech')
    }
    if (telemetryPrompt !== lastProbeTelemetryPrompt) {
      lastProbeTelemetryPrompt = telemetryPrompt
      bumpLive('telemetryPrompt')
    }
    if (memoryReviews !== lastProbeMemoryReviews) {
      lastProbeMemoryReviews = memoryReviews
      bumpLive('memoryReviews')
    }
    if (releaseNotesKey !== lastProbeReleaseNotesKey) {
      lastProbeReleaseNotesKey = releaseNotesKey
      bumpLive('releaseNotes')
    }
    if (currentModelsKey !== lastProbeModelsKey) {
      lastProbeModelsKey = currentModelsKey
      bumpLive('inbox')
    }
    if (coordDb !== lastCoordDb || (coordDb !== null && (coordVer === undefined || coordVer !== lastCoordChangeVersion))) {
      lastCoordDb = coordDb
      lastCoordChangeVersion = coordVer
      if (ro !== null) {
        lastCoordDbView = null
        // Read-only hosts detect external DB commits via PRAGMA data_version.
        bumpLive('work', 'activity', 'botTails')
      } else if (coordDb !== null) {
        // On writable hosts, `changeVersion()` combines `PRAGMA data_version` and
        // `total_changes()`, so it fires on both external and local SQLite writes
        // (including call/API metadata that does not affect `work`/`activity`). Only
        // bump when the DB-derived `work`/`activity` projections actually changed.
        const nextView = readCoordDbView()
        const prevView = lastCoordDbView
        lastCoordDbView = nextView
        if (prevView === null) {
          bumpLive('work', 'activity')
        } else {
          const waitingChanged = !deepEqualValue(nextView.waiting, prevView.waiting)
          if (waitingChanged) {
            bumpLive('work', 'activity')
          } else if (!deepEqualValue(nextView.paused, prevView.paused) || !deepEqualValue(nextView.delegations, prevView.delegations)) {
            bumpLive('work')
          }
        }
      } else {
        lastCoordDbView = null
        bumpLive('work', 'activity')
      }
    }
  }

  /** @type {Record<string, { version: number, value: any }>} */
  const domainCache = Object.create(null)

  const buildBotTails = () => Object.fromEntries(Object.values(state.bots).flatMap((bot) => {
    const entry = botTailOf(bot.id)
    const hasData = (entry.lastAt ?? 0) > 0
      || (entry.preview ?? '') !== ''
      || entry.lastBotAt !== undefined
      || entry.latestTurn !== undefined
    return hasData ? [[bot.id, entry]] : []
  }))

  const buildWorkBase = (approvals) => ({
    bots: rt.workView(),
    agents: rt.agentWorkView?.() ?? {},
    rooms: rt.roomWorkView(),
    workers: rt.workerWorkView?.() ?? {},
    delegations: rt.roomDelegationsView?.() ?? {},
    activeRooms: Object.values(state.rooms ?? {}).filter(room => rt.roomActive?.(room.id) === true).map(room => room.id),
    approvals,
    waiting: rt.waitingView?.() ?? {},
    paused: rt.pausedWorksView?.() ?? [],
    turns: rt.turnsView?.() ?? {},
    steered: rt.steeredView?.() ?? {},
    canBackground: rt.canBackgroundView?.() ?? {},
  })

  const DOMAIN_BUILDERS = {
    secretStore: () => rt.secretStoreStatus(),
    secrets: () => rt.secretsView(),
    activity: () => {
      const baseActivity = rt.activityView()
      if (!readOnlyCoord()) return baseActivity
      const overlaid = readOnlyLiveOverlay({ activity: baseActivity, work: { bots: {}, paused: [], delegations: {} } })
      return overlaid.activity
    },
    work: (shared) => {
      const approvals = shared.approvals ?? (shared.approvals = rt.approvalsView())
      const baseWork = buildWorkBase(approvals)
      if (!readOnlyCoord()) return baseWork
      const overlaid = readOnlyLiveOverlay({ activity: {}, work: baseWork })
      return overlaid.work
    },
    memoryNews: () => rt.memoryNews(),
    memoryReviews: () => rt.memoryReviews(),
    learning: () => rt.learningView(),
    learningSettled: () => rt.learningSettledView(),
    connectors: () => rt.connectorsView(),
    capabilityStatuses: () => rt.capabilityStatusesView(),
    phone: () => rt.phoneView(),
    cloudAuth: () => rt.cloudAuthView?.() ?? null,
    api: () => rt.apiView?.() ?? null,
    imStatus: () => rt.imStatusView?.() ?? {},
    imVia: () => rt.imViaView?.() ?? {},
    apiVia: () => rt.apiViaView?.() ?? {},
    readOnly: () => rt.readOnly() ?? null,
    computerLive: () => rt.computerLive?.() ?? {},
    browserHolds: () => rt.browserChannel?.holdSnapshot?.() ?? {},
    inbox: (shared) => {
      // Share cached/precomputed subviews so rebuilding `inbox` avoids double evaluation.
      const approvals = shared.approvals ?? (domainCache.work?.version === liveVersionOf('work') ? domainCache.work.value?.approvals : undefined) ?? (shared.approvals = rt.approvalsView())
      const computerLive = getDomainValue('computerLive', shared)
      const browserHolds = getDomainValue('browserHolds', shared)
      const learning = getDomainValue('learning', shared)
      return rt.inboxView?.({ approvals, computerLive, browserHolds, learning }) ?? null
    },
    plugins: () => rt.pluginsSummary?.() ?? null,
    speech: () => Boolean(ctx.get?.('speechController')),
    userQuestions: () => rt.userQuestionsView?.() ?? [],
    sessionQueues: () => rt.sessionQueuesView?.() ?? {},
    botTails: () => buildBotTails(),
    telemetryPrompt: () => rt.telemetry?.shouldPromptNotice?.() === true,
    releaseNotes: () => rt.releaseNotesView?.() ?? null,
    announcements: () => rt.announcements?.view?.() ?? null,
    sideAppOpens: () => rt.sideAppOpensView?.() ?? {},
    corruptSessions: () => rt.corruptSessionsView?.() ?? {},
    resolvedViewsRev: () => rt.resolvedViewsRevView?.() ?? {},
  }
  const buildDomain = (domain, shared) => (Object.hasOwn(DOMAIN_BUILDERS, domain) ? DOMAIN_BUILDERS[domain](shared) : undefined)

  const getDomainValue = (domain, shared, { fresh = false } = {}) => {
    const version = liveVersionOf(domain)
    const cached = domainCache[domain]
    if (!fresh && cached !== undefined && cached.version === version) return cached.value
    const value = buildDomain(domain, shared)
    domainCache[domain] = { version, value }
    return value
  }

  const redactDomainValue = (domain, value, remote) => {
    if (!remote) return value
    if (domain === 'work' && Array.isArray(value?.approvals)) {
      return {
        ...value,
        approvals: value.approvals.map(({ alwaysAllow: _aa, ...entry }) => entry),
      }
    }
    return value
  }

  const liveAnswer = ({ remote = false, clientVersions = null } = {}) => {
    syncCheapLiveDomains()
    const key = liveKeyOf({ remote })
    if (clientVersions !== null) {
      const shared = {}
      const delta = {}
      const changedVersions = {}
      let changedCount = 0
      for (const domain of LIVE_DOMAINS) {
        if (remote && REMOTE_EXCLUDED_LIVE_DOMAINS.has(domain)) continue
        const token = liveTokenOf(domain)
        if (clientVersions[domain] === token) continue
        const raw = getDomainValue(domain, shared)
        delta[domain] = redactDomainValue(domain, raw, remote)
        changedVersions[domain] = token
        changedCount += 1
      }
      return { key, delta, changedVersions, changedCount }
    }
    return {
      key,
      buildAll: ({ fresh = false } = {}) => {
        const shared = {}
        const out = {}
        for (const domain of LIVE_DOMAINS) {
          if (remote && REMOTE_EXCLUDED_LIVE_DOMAINS.has(domain)) continue
          out[domain] = redactDomainValue(domain, getDomainValue(domain, shared, { fresh }), remote)
        }
        return out
      },
    }
  }
  // Prefix-dispatched routes allowed when this host only reads the team.
  // Explicitly registered domain routes declare `readOnly: true` on their own entries.
  const READS = new Set([
    'computer-system-status', 'computer-shot',
    'session-page',
    'job-list', 'job-read',
    'session-controls', 'session-commands', 'session-skills', 'session-files',
    'workspace-list', 'workspace-search', 'workspace-read', 'workspace-changes', 'workspace-watch', 'workspace-unwatch', 'workspace-open',
    'terminal-shells',
    'engine-settings-list', 'engine-account-state', 'engine-account-running-tasks', 'engine-plugins-list', 'engine-plugins-inventory', 'engine-presets-list', 'engine-presets-read', 'engine-archived-list', 'engine-classic-sessions', 'engine-feedback-list', 'engine-web-providers', 'engine-credentials-describe', 'engine-model-catalog', 'engine-inactive-sessions',
    'plugins-list', 'plugins-catalog-refresh', 'plugins-versions', 'plugins-detail',
  ])

  const registry = createChannelRegistry({
    inlineRoutes: INLINE_CHANNEL_ROUTES,
    prefixRoutes: PREFIX_CHANNEL_ROUTES,
  })
  const registerChannelRoutes = (domain, routes) => registry.register(domain, routes)

  const channelFail = (message, code = 'bot/error', details = {}) => Object.assign(new Error(message), {
    code,
    details,
    channelFailure: true,
  })
  const unconfirmedSendFailureError = (confirmed, callerRequestId) => {
    const res = unconfirmedSendFailure(confirmed, callerRequestId)
    return channelFail(res.error.message, res.error.code, res.error.details)
  }

  const modelRequests = { approvalModel: 0, auxiliaryModel: 0, defaultBotModel: 0, memoryReviewModel: 0 }

  // Narrow shared channel context passed to domain route factories that rely on channel-owned helpers.
  const channelCtx = {
    view,
    liveAnswer,
    modelsKey,
    setUiLocale: (locale) => { uiLocale = locale },
    setPrefs: (...args) => setPrefs(...args),
    modelRequests,
    staged,
    stagedFiles,
    stagedUploads,
    stagedTypes: STAGED_TYPES,
    stagedMs: STAGED_MS,
    stagedFileMax: STAGED_FILE_MAX,
    pruneStaged,
    decodeCanonicalBase64,
    sanitizeFileName,
    resolveSendTarget: (...args) => resolveSendTarget(...args),
    confirmSendForHttp: (...args) => confirmSendForHttp(...args),
    isConfirmedDurableNow: (...args) => isConfirmedDurableNow(...args),
    notifySendConfirmed: (...args) => notifySendConfirmed(...args),
    unconfirmedSendFailureError,
    resolveUserQuestionWait,
    runStatsValues,
    fail: channelFail,
  }

  // Explicit single-place composition of domain route tables (#3140 Step 2).
  const unwrapStagedResult = (res) => {
    if (res?.ok === true) return res.value
    const err = new Error(res?.error?.message ?? 'Upload failed')
    err.code = res?.error?.code ?? 'bot/error'
    if (res?.error?.details !== undefined) err.details = res.error.details
    throw err
  }
  registerChannelRoutes('diagnostics', diagnosticsRoutes(rt))
  registerChannelRoutes('telemetry', telemetryRoutes(rt))
  registerChannelRoutes('announcements', announcementRoutes(rt))
  registerChannelRoutes('worker-sessions', {
    'worker-page': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        if (body.roomId ? !rt.roomOf(body.roomId) || body.botId : !rt.botOf(body.botId)) throw invalid('Unknown conversation')
        if (body.workerId) return [rt.publicWorkerOf(body.botId, body.roomId, body.workerId)]
        return rt.publicWorkersOf(body.botId, body.roomId, body.before)
      },
    },
    'worker-inspect': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.inspectWorker(body.botId, body.workerId, body.roomId)
      },
    },
    'worker-start': {
      handler: async ({ body }) => {
        await rt.load()
        const key = body.requestId && JSON.stringify(['user-start', body.botId, body.requestId])
        return rt.startUserWorker(body.botId, body, key)
      },
    },
    'worker-send': {
      handler: async ({ body }) => {
        await rt.load()
        const key = body.requestId && JSON.stringify(['user', body.botId, body.roomId, body.workerId, body.requestId])
        return rt.sendWorker(body.botId, body.workerId, body.message, key, body.revision, undefined, body.roomId)
      },
    },
    'worker-stop': {
      handler: async ({ body }) => {
        await rt.load()
        return rt.stopWorker(body.botId, body.workerId, body.roomId, body.revision)
      },
    },
  })
  registerChannelRoutes('mcp-calls', mcpCallsRoutes(rt))
  registerChannelRoutes('sidebar', {
    'pin-order': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.reorderPinned(body)
        return view()
      },
    },
  })
  registerChannelRoutes('side-app', sideAppRoutes(rt))
  registerChannelRoutes('cloud-auth', cloudAuthRoutes(rt))
  registerChannelRoutes('staged-uploads', {
    'stage-upload-start': { handler: async ({ body, meta }) => unwrapStagedResult(await stagedUploads.start(body, meta)) },
    'stage-upload-chunk': { handler: async ({ body, meta }) => unwrapStagedResult(await stagedUploads.chunk(body, meta)) },
    'stage-upload-finish': { handler: async ({ body, meta }) => unwrapStagedResult(await stagedUploads.finish(body, meta)) },
    'stage-upload-abort': { handler: async ({ body, meta }) => unwrapStagedResult(await stagedUploads.abort(body, meta)) },
  })
  registerChannelRoutes('xai-plan', xaiPlanRoutes(rt))
  registerChannelRoutes('phone', phoneRoutes(rt))
  registerChannelRoutes('local-agent-accounts', localAgentAccountRoutes(rt))
  registerChannelRoutes('providers', providerRoutes(rt))
  registerChannelRoutes('parts', partsRoutes(rt))
  registerChannelRoutes('script-schedules', scheduleScriptRoutes(rt))
  registerChannelRoutes('inbox', inboxRoutes(rt))
  registerChannelRoutes('resolved-views', resolvedViewsRoutes(rt))
  registerChannelRoutes('initiative', initiativeRoutes(rt))
  registerChannelRoutes('session-recovery', sessionRecoveryRoutes(rt))
  registerChannelRoutes('settings-intent', settingsIntentRoutes(rt))
  const liveVoiceLifetime = new AbortController()
  const liveVoiceRelay = createLiveRealtimeWsRelay(rt, { signal: liveVoiceLifetime.signal })
  liveVoiceRelay.register()
  registerChannelRoutes('live-voice', liveVoiceRoutes(rt, { signal: liveVoiceLifetime.signal, relay: liveVoiceRelay }))
  registerChannelRoutes('state', stateRoutes(rt, channelCtx))
  registerChannelRoutes('models', modelRoutes(rt, channelCtx))
  registerChannelRoutes('prefs', prefsRoutes(rt, channelCtx))
  registerChannelRoutes('chatgpt', chatgptRoutes(rt))
  registerChannelRoutes('history', historyRoutes(rt, channelCtx))
  registerChannelRoutes('session-reads', sessionReadRoutes(rt, channelCtx))
  registerChannelRoutes('usage', usageRoutes(rt))
  registerChannelRoutes('bots', botRoutes(rt, channelCtx))
  registerChannelRoutes('work', workRoutes(rt, channelCtx))
  registerChannelRoutes('appearance', appearanceRoutes(rt))
  registerChannelRoutes('avatars', avatarRoutes(rt))
  registerChannelRoutes('rooms', roomRoutes(rt, channelCtx))
  registerChannelRoutes('goals-tasks', goalTaskRoutes(rt, channelCtx))
  registerChannelRoutes('folders', folderRoutes(rt))
  registerChannelRoutes('agents', agentRoutes(rt, channelCtx))
  registerChannelRoutes('sections', sectionRoutes(rt, channelCtx))
  registerChannelRoutes('messaging', messagingRoutes(rt, channelCtx))
  registerChannelRoutes('cards', cardRoutes(rt, channelCtx))
  registerChannelRoutes('btw-side', btwSideRoutes(rt, channelCtx))
  registerChannelRoutes('secrets', secretRoutes(rt))
  registerChannelRoutes('connectors', connectorRoutes(rt))
  registerChannelRoutes('api', apiRoutes(rt))
  registerChannelRoutes('capabilities', capabilityRoutes(rt))
  registerChannelRoutes('schedules', scheduleRoutes(rt))
  registerChannelRoutes('memory', memoryRoutes(rt))
  registerChannelRoutes('learning', learningRoutes(rt))
  registerChannelRoutes('mobile', mobileRoutes(rt, channelCtx))
  registerChannelRoutes('im', imRoutes(rt))
  registerChannelRoutes('local-agents', localAgentRoutes(rt))
  registerChannelRoutes('deepseek-services', deepseekRoutes(rt))
  registerChannelRoutes('updates', updateRoutes(rt, channelCtx))
  registerChannelRoutes('browser', browserRoutes(rt, channelCtx))
  registerChannelRoutes('speech', speechRoutes(rt, channelCtx))

  // A change is all or nothing: one field the host refuses leaves every other field of it
  // unsaved too, so a refused change never shows up later with the next save.
  // Model catalog checks run before anything changes; the rest applies in one step so a
  // refused change cannot roll back another request's save.
  async function setPrefs(body, requests = {}, { remote = false } = {}) {
    if (remote && body.appearance !== null && typeof body.appearance === 'object' && !Array.isArray(body.appearance)) {
      const blocked = Object.keys(body.appearance).filter(field => COMPUTER_APPEARANCE_FIELDS.has(field))
      if (blocked.length > 0) {
        throw Object.assign(new Error(`These appearance fields can only be changed on this computer: ${blocked.join(', ')}`), { code: 'bot/refused' })
      }
    }
    const model = await defaultModelOf(body)
    const defaultBotPreset = await defaultPresetOf(body)
    const reviewRef = body.memoryReviewModel
    let memoryReviewModel
    if (reviewRef !== undefined && reviewRef !== null) {
      if (!splitRef(reviewRef)?.model || rt.isLocalAgentRef?.(reviewRef)) throw invalid('Choose a model API for automatic memory review')
      memoryReviewModel = await rt.resolveModel(reviewRef)
    }
    const auxRef = body.auxiliaryModel
    let auxiliaryModel
    if (auxRef !== undefined && auxRef !== null) {
      if (!splitRef(auxRef)?.model || rt.isLocalAgentRef?.(auxRef)) throw invalid('Choose a model API for auxiliary tasks')
      auxiliaryModel = await rt.resolveModel(auxRef)
    }
    let approvalModel
    if (body.approvalModel !== undefined) {
      const ref = body.approvalModel
      if (ref !== null && typeof ref !== 'string') throw invalid('Choose an approval model')
      if (rt.isLocalAgentRef?.(ref)) throw invalid('Choose a model API for approval review')
      approvalModel = ref ? await rt.resolveModel(ref) : undefined
    }
    const before = structuredClone(state.prefs)
    let secretChanges
    try {
      secretChanges = applyPrefs(body, model, approvalModel, memoryReviewModel, auxiliaryModel, defaultBotPreset, requests)
    } catch (error) {
      for (const key of Object.keys(state.prefs)) delete state.prefs[key]
      Object.assign(state.prefs, before)
      throw error
    }
    if (before.memoryReview !== state.prefs.memoryReview) rt.memoryReviewChanged?.()
    if (before.learning !== state.prefs.learning) rt.learningChanged?.()
    // The appearance and the user themes (appearance.js); a picture a change stops using is removed later.
    await rt.save()
    if (body.workerConfig !== undefined) rt.syncLocalAgentRoutes?.()
    if (secretChanges.secretShellModeChanged || secretChanges.secretProvidersChanged) {
      rt.onSecretPrefsChanged?.({
        shellModeChanged: secretChanges.secretShellModeChanged,
        providersChanged: secretChanges.secretProvidersChanged,
      })
    }
    if (body.appearance !== undefined || body.themes !== undefined) void rt.backgroundSweep()
    if (body.defaultBotModel !== undefined) await rt.syncRoomSessions?.()
  }

  // The model new Bots start on when a create names none. It resolves now, so the
  // saved ref is one the catalog served at save time; a create still re-checks it.
  async function defaultModelOf(body) {
    const ref = body.defaultBotModel
    if (ref === undefined || ref === null || ref === '') return ref
    if (rt.isLocalAgentRef?.(ref) === true) throw invalid('A local agent cannot be the default model: a new Bot chooses to run on one when it is created')
    return rt.resolveModel(ref)
  }

  // The agent preset new Bots start on when a create names none. It is checked now, so
  // a missing, broken or incompatible preset is refused when the user chooses it.
  async function defaultPresetOf(body) {
    const raw = body.defaultBotPreset
    if (raw === undefined || raw === null) return raw
    if (typeof raw !== 'string') throw invalid('An agent preset must be named by its id')
    const id = raw.trim()
    if (id === '') return null
    return rt.checkedPreset(id)
  }
  modelRequests.defaultBotPreset = 0

  function applyPrefs(body, model, approvalModel, memoryReviewModel, auxiliaryModel, defaultBotPreset, requests) {
    if (body.theme !== undefined) {
      if (typeof body.theme !== 'string' || !/^[a-z][\w-]{0,31}$/.test(body.theme)) throw invalid('Unknown theme')
      state.prefs.theme = body.theme
    }
    if (body.accent !== undefined) {
      if (body.accent === null || body.accent === '') delete state.prefs.accent
      else if (isAccent(body.accent)) state.prefs.accent = body.accent
      else throw invalid('Accent must be a preset name or a #rrggbb color')
    }
    if (body.motion !== undefined) {
      if (body.motion === null || body.motion === 'normal') delete state.prefs.motion
      else if (body.motion === 'quiet' || body.motion === 'lively') state.prefs.motion = body.motion
      else throw invalid('Motion must be quiet, normal or lively')
    }
    if (body.effects !== undefined) {
      if (body.effects === null || body.effects === 'full') delete state.prefs.effects
      else if (body.effects === 'reduced' || body.effects === 'off') state.prefs.effects = body.effects
      else throw invalid('Effects must be full, reduced or off')
    }
    if (body.layout !== undefined) {
      if (body.layout === null || body.layout === 'bubble') delete state.prefs.layout
      else if (body.layout === 'flat') state.prefs.layout = body.layout
      else throw invalid('Layout must be bubble or flat')
    }
    if (body.width !== undefined) {
      if (body.width === null || body.width === 80) delete state.prefs.width
      else if (Number.isInteger(body.width) && body.width >= 50 && body.width <= 100) state.prefs.width = body.width
      else throw invalid('Width must be a whole percent from 50 to 100')
    }
    if (body.flatWidth !== undefined) {
      if (body.flatWidth === null || body.flatWidth === 100) delete state.prefs.flatWidth
      else if (Number.isInteger(body.flatWidth) && body.flatWidth >= 50 && body.flatWidth <= 100) state.prefs.flatWidth = body.flatWidth
      else throw invalid('Flat text width must be a whole percent from 50 to 100')
    }
    if (body.defaultBotModel !== undefined) {
      if (requests.defaultBotModel === undefined || requests.defaultBotModel === modelRequests.defaultBotModel) {
        // Resolution may yield while new reviews start on the old default.
        if (!state.prefs.approvalModel) rt.cancelApprovalReviews?.({})
        if (model === null || model === '' || model === undefined) delete state.prefs.defaultBotModel
        else state.prefs.defaultBotModel = model
      }
    }
    if (body.defaultBotPreset !== undefined) {
      if (requests.defaultBotPreset === undefined || requests.defaultBotPreset === modelRequests.defaultBotPreset) {
        if (defaultBotPreset === null || defaultBotPreset === undefined) delete state.prefs.defaultBotPreset
        else state.prefs.defaultBotPreset = defaultBotPreset
      }
    }
    if (body.defaultWorkMode !== undefined) {
      if (body.defaultWorkMode === 'router') state.prefs.defaultWorkMode = 'router'
      else if (body.defaultWorkMode === 'direct' || body.defaultWorkMode === null) delete state.prefs.defaultWorkMode
      else throw invalid('Unknown Bot work mode')
    }
    if (body.thinking !== undefined) {
      // A value this version does not know is ignored, not refused: the toggle
      // may grow more states later.
      if (body.thinking === true) state.prefs.thinking = true
      else if (body.thinking === false || body.thinking === null) delete state.prefs.thinking
    }
    if (body.enterToSend !== undefined) {
      if (body.enterToSend === false) state.prefs.enterToSend = false
      else if (body.enterToSend === true || body.enterToSend === null) delete state.prefs.enterToSend
    }
    if (body.runningEnter !== undefined) {
      if (body.runningEnter === 'steer') state.prefs.runningEnter = 'steer'
      else if (body.runningEnter === 'queue' || body.runningEnter === null) delete state.prefs.runningEnter
    }
    if (body.settingsExpanded !== undefined) {
      if (body.settingsExpanded === false) state.prefs.settingsExpanded = false
      else if (body.settingsExpanded === true || body.settingsExpanded === null) delete state.prefs.settingsExpanded
    }
    if (body.backgroundAfterSec !== undefined) {
      const seconds = body.backgroundAfterSec
      if (seconds === null) delete state.prefs.backgroundAfterSec
      else if (Number.isInteger(seconds) && seconds >= 0 && seconds <= BACKGROUND_AFTER_MAX_SEC) state.prefs.backgroundAfterSec = seconds
      else throw invalid(`The background wait is 0 to ${BACKGROUND_AFTER_MAX_SEC} seconds`)
    }
    if (body.restHours !== undefined) {
      if (body.restHours === null) delete state.prefs.restHours
      else if (Number.isFinite(body.restHours) && body.restHours >= 0) state.prefs.restHours = body.restHours
      else throw invalid('The break before a new part is a number of hours, or 0 for never')
    }
    if (body.memoryAutoRecall !== undefined) {
      if (body.memoryAutoRecall === false) state.prefs.memoryAutoRecall = false
      else delete state.prefs.memoryAutoRecall
    }
    if (body.memoryReview !== undefined) {
      if (body.memoryReview === false) state.prefs.memoryReview = false
      else if (body.memoryReview === true) delete state.prefs.memoryReview
      else throw invalid('Automatic memory review must be on or off')
    }
    if (body.learning !== undefined) {
      if (body.learning === false) state.prefs.learning = false
      else if (body.learning === true) delete state.prefs.learning
      else throw invalid('Automatic learning must be on or off')
    }
    if (body.memoryReviewModel !== undefined && requests.memoryReviewModel === modelRequests.memoryReviewModel) {
      if (memoryReviewModel === undefined) delete state.prefs.memoryReviewModel
      else state.prefs.memoryReviewModel = memoryReviewModel
    }
    if (body.auxiliaryModel !== undefined && requests.auxiliaryModel === modelRequests.auxiliaryModel) {
      if (auxiliaryModel === undefined) delete state.prefs.auxiliaryModel
      else state.prefs.auxiliaryModel = auxiliaryModel
    }
    if (body.memoryLimits !== undefined) {
      const sizes = Object.entries(body.memoryLimits ?? {}).filter(([scope, size]) => MEMORY_LIMIT_SCOPES.has(scope) && Number.isInteger(size) && size >= MEMORY_LIMIT_MIN && size <= MEMORY_LIMIT_MAX)
      if (sizes.length === 0) delete state.prefs.memoryLimits
      else state.prefs.memoryLimits = { ...state.prefs.memoryLimits, ...Object.fromEntries(sizes) }
    }
    if (body.usageModelColors !== undefined) {
      if (body.usageModelColors === null) {
        delete state.prefs.usageModelColors
      } else if (typeof body.usageModelColors === 'object' && !Array.isArray(body.usageModelColors)) {
        const allowedInks = new Set([...COLORS, ...EXTRA_COLORS])
        const existing = state.prefs.usageModelColors && typeof state.prefs.usageModelColors === 'object' && !Array.isArray(state.prefs.usageModelColors)
          ? state.prefs.usageModelColors
          : null
        const next = Object.create(null)
        if (existing) {
          for (const [k, v] of Object.entries(existing)) {
            if (k && k.length <= 256 && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') next[k] = v
          }
        }
        for (const [key, value] of Object.entries(body.usageModelColors)) {
          if (!key || key.length > 256 || key === '__proto__' || key === 'constructor' || key === 'prototype') {
            throw invalid('Invalid model color key')
          }
          if (value === null || value === '') {
            delete next[key]
          } else if (typeof value === 'string' && (allowedInks.has(value) || /^#[0-9a-f]{6}$/i.test(value))) {
            next[key] = value
          } else {
            throw invalid('Model color must be a known ink or #rrggbb color')
          }
        }
        const entries = Object.entries(next)
        if (entries.length > MAX_USAGE_MODEL_COLORS) {
          throw invalid(`At most ${MAX_USAGE_MODEL_COLORS} custom model colors can be saved`)
        }
        if (entries.length === 0) delete state.prefs.usageModelColors
        else state.prefs.usageModelColors = Object.fromEntries(entries)
      } else {
        throw invalid('Model colors must be an object')
      }
    }
    let secretShellModeChanged = false
    let secretProvidersChanged = false
    if (body.secretShellMode !== undefined) {
      const prevMode = state.prefs.secretShellMode ?? 'env'
      if (body.secretShellMode === null || body.secretShellMode === 'env') delete state.prefs.secretShellMode
      else if (body.secretShellMode === 'file') state.prefs.secretShellMode = 'file'
      else throw invalid('Secret shell exposure must be env or file')
      secretShellModeChanged = (state.prefs.secretShellMode ?? 'env') !== prevMode
    }
    if (body.secretProviders !== undefined) {
      const prevJson = JSON.stringify(state.prefs.secretProviders ?? {})
      if (body.secretProviders === null) {
        delete state.prefs.secretProviders
      } else if (typeof body.secretProviders === 'object' && !Array.isArray(body.secretProviders)) {
        const next = { ...state.prefs.secretProviders }
        if (body.secretProviders.onepassword !== undefined) {
          if (body.secretProviders.onepassword === null) {
            delete next.onepassword
          } else {
            let cleaned
            try {
              cleaned = validateOnePasswordConfig(body.secretProviders.onepassword)
            } catch (error) {
              throw invalid(error?.message ?? 'Invalid 1Password configuration.')
            }
            if (cleaned.account === '') delete next.onepassword
            else next.onepassword = cleaned
          }
        }
        if (Object.keys(next).length === 0) delete state.prefs.secretProviders
        else state.prefs.secretProviders = next
      } else {
        throw invalid('Secret providers settings must be an object')
      }
      secretProvidersChanged = JSON.stringify(state.prefs.secretProviders ?? {}) !== prevJson
    }
    if (body.approvalModel !== undefined && (requests.approvalModel === undefined || requests.approvalModel === modelRequests.approvalModel)) {
      rt.cancelApprovalReviews?.({})
      if (approvalModel) state.prefs.approvalModel = approvalModel
      else delete state.prefs.approvalModel
    }
    if (body.workerConfig !== undefined) {
      try {
        const config = normalizeWorkerConfig(body.workerConfig)
        if (config) state.prefs.workerConfig = config
        else delete state.prefs.workerConfig
      } catch (error) {
        throw invalid(error.message)
      }
    }
    rt.appearancePrefs(body)
    return { secretShellModeChanged, secretProvidersChanged }
  }

  const handle = async (endpoint, payload, signal, metaOrRemote = false) => {
    const remote = metaOrRemote === true || metaOrRemote?.remote === true
    const meta = metaOrRemote && typeof metaOrRemote === 'object' ? metaOrRemote : undefined
    try {
      const body = payload ?? {}
      const requests = {}
      if (endpoint === 'set-prefs') {
        for (const key of Object.keys(modelRequests)) if (body[key] !== undefined) requests[key] = ++modelRequests[key]
      }
      await rt.refresh()
      const registered = registry.get(endpoint)
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) {
        rt.refreshCoordDb?.()
        const allowedInReadOnly = registered !== undefined
          ? registered.readOnly === true
          : READS.has(endpoint)
        if (!allowedInReadOnly) return fail(readOnly, 'bot/read-only')
      }
      if (registered !== undefined) {
        return ok(await registered.handler({ body, signal, remote, meta, readOnly, requests }))
      }
      switch (endpoint) {
        default:
          if (endpoint.startsWith('session-')) {
            const name = endpoint.slice('session-'.length)
            if (name === 'command-run') {
              const ids = Array.isArray(body.images) ? body.images.map(String) : []
              const fileIds = Array.isArray(body.files) ? body.files.map(String) : []
              if (new Set(ids).size !== ids.length || new Set(fileIds).size !== fileIds.length) return fail('Duplicate attachment reference', 'bot/invalid')
              // Defer claiming staged attachments and uploading to DSH until `runCommand` validates
              // write permission, Classic ownership, slash syntax, and command availability.
              const ownerId = stagedUploads.resolveOwner(meta)
              let claimedForDispose = []
              let lastRestore = null
              let restored = false
              const claimAttachments = async (targetSessionId, sig) => {
                if (ids.length === 0 && fileIds.length === 0) return { submittedAttachments: [], restore: () => {} }
                stagedUploads.sweep(Date.now())
                const images = ids.map(id => {
                  const entry = staged.get(id)
                  return entry !== undefined && stagedUploads.ownerMatches(entry, ownerId) ? entry : undefined
                })
                if (images.some(entry => entry === undefined)) {
                  throw Object.assign(new Error('A photo did not arrive. Send it again.'), { code: 'bot/stale' })
                }
                const files = fileIds.map(id => {
                  const entry = stagedFiles.get(id)
                  return entry !== undefined && stagedUploads.ownerMatches(entry, ownerId) ? entry : undefined
                })
                if (files.some(entry => entry === undefined)) {
                  throw Object.assign(new Error('A file did not arrive. Send it again.'), { code: 'bot/stale' })
                }
                const claimedImages = ids.map((id, i) => [id, images[i]])
                const claimedFiles = fileIds.map((id, i) => [id, files[i]])
                claimedForDispose = [...images, ...files]
                restored = false
                const restore = () => {
                  restored = true
                  const now = Date.now()
                  for (const [id, entry] of claimedImages) {
                    if (entry.at >= now - STAGED_MS && !staged.has(id)) {
                      pruneStaged(staged, entry.path ? 0 : (entry.byteLength ?? entry.data?.length ?? 0), now)
                      staged.set(id, entry)
                    } else {
                      entry.dispose?.()
                    }
                  }
                  for (const [id, entry] of claimedFiles) {
                    if (entry.at >= now - STAGED_MS && !stagedFiles.has(id)) {
                      pruneStaged(stagedFiles, entry.path ? 0 : (entry.byteLength ?? entry.bytes?.length ?? 0), now)
                      stagedFiles.set(id, entry)
                    } else {
                      entry.dispose?.()
                    }
                  }
                }
                for (const id of ids) staged.delete(id)
                for (const id of fileIds) stagedFiles.delete(id)
                try {
                  const uploaded = []
                  if (files.length > 0) {
                    const uploads = ctx.get?.('fileUploads')
                    if (typeof uploads?.uploadStream !== 'function') {
                      throw Object.assign(new Error('File uploads are not available on this host'), { code: 'bot/refused' })
                    }
                    for (const file of files) {
                      if (typeof file.receiptId === 'string' && file.receiptId !== '' && file.targetSessionId === targetSessionId) {
                        uploaded.push({ type: 'file', receiptId: file.receiptId })
                        continue
                      }
                      if (file.bytes === undefined && file.stream === undefined) {
                        throw Object.assign(new Error('A file did not arrive. Send it again.'), { code: 'bot/stale' })
                      }
                      const sigUse = sig ?? AbortSignal.timeout(30_000)
                      sigUse.throwIfAborted?.()
                      const dataStream = file.stream !== undefined
                        ? file.stream(sigUse)
                        : (async function* () { yield file.bytes })()
                      try {
                        const receipt = await uploads.uploadStream({
                          sessionId: targetSessionId,
                          name: file.name,
                          data: dataStream,
                          signal: sigUse,
                        })
                        uploaded.push({ type: 'file', receiptId: receipt.receiptId })
                      } catch (err) {
                        dataStream?.destroy?.()
                        throw err
                      }
                    }
                  }
                  const imageBlocks = await Promise.all(images.map(async (entry) => ({
                    type: 'image',
                    mediaType: entry.mediaType,
                    data: await stagedUploads.loadStagedImage(entry),
                    ...(entry.name ? { name: entry.name } : {}),
                  })))
                  return {
                    submittedAttachments: [
                      ...imageBlocks,
                      ...uploaded,
                    ],
                    restore,
                  }
                } catch (error) {
                  restore()
                  throw error
                }
              }
              const commandResult = await rt.sessionControlsEndpoint('command-run', {
                ...body,
                claimAttachments: async (targetSessionId, sig) => {
                  const claimed = await claimAttachments(targetSessionId, sig)
                  lastRestore = claimed.restore
                  return claimed
                },
              }, signal)
              if (commandResult?.matched === false && !restored) {
                lastRestore?.()
              } else if (!restored) {
                for (const entry of claimedForDispose) entry.dispose?.()
              }
              return ok(commandResult)
            }
            if (rt.hasSessionControlEndpoint?.(name)) return ok(await rt.sessionControlsEndpoint(name, body, signal))
            return ok(await rt.sessionEndpoint(name, body, signal))
          }
          if (endpoint.startsWith('job-')) return ok(await rt.jobEndpoint(endpoint.slice('job-'.length), body, signal))
          if (endpoint.startsWith('workspace-')) return ok(await rt.workspaceEndpoint(endpoint.slice('workspace-'.length), body, signal, { ...meta, remote }))
          if (endpoint.startsWith('terminal-')) return ok(await rt.terminalEndpoint(endpoint.slice('terminal-'.length), body, signal))
          if (endpoint.startsWith('engine-feedback-')) return ok(await rt.feedbackEndpoint(endpoint.slice('engine-feedback-'.length), body, signal))
          if (endpoint.startsWith('engine-')) return ok(await rt.engineEndpoint(endpoint.slice('engine-'.length), body, signal, meta))
          if (endpoint.startsWith('computer-')) {
            if (remote && endpoint === 'computer-app-answer' && body?.answer === 'full') {
              return fail('Full access is available on the computer', 'bot/refused')
            }
            await rt.load()
            return ok(await rt.computerEndpoint(endpoint.slice('computer-'.length), body, signal))
          }
          if (endpoint.startsWith('plugins-')) {
            if (remote && endpoint === 'plugins-surface') return fail('Plugin surface is controlled by the local window', 'bot/refused')
            return ok(await rt.pluginEndpoint(endpoint.slice('plugins-'.length), body, signal))
          }
          return fail(`Unknown endpoint ${endpoint}`, 'bot/not-found')
      }
    } catch (error) {
      if (error?.channelFailure === true) {
        return fail(error.message ?? String(error), error.code ?? 'bot/error', error.details && typeof error.details === 'object' ? error.details : {})
      }
      if (remote && (error?.corruptSession !== undefined || error?.code === 'bot/session-corrupt' || rt.isCorruptSessionError?.(error))) {
        return fail(REMOTE_CORRUPT_SESSION_MESSAGE, 'bot/session-corrupt', {})
      }
      const code = errorCode(error)
      const observationAborted = isSessionObservationAbort(error)
      const rawMessage = error?.message ?? String(error)
      const message = observationAborted ? SESSION_OBSERVATION_ABORT_MESSAGE : rawMessage
      const details = error?.details && typeof error.details === 'object' ? error.details : {}
      if (code === 'bot/internal') {
        rt.noteFailure?.({
          source: 'api',
          text: `${endpoint}: ${rawMessage}`,
          errorName: typeof error?.name === 'string' && error.name !== '' ? error.name : undefined,
          code: error?.code ?? error?.name,
          stack: error?.stack,
        })
      } else if (observationAborted) {
        rt.noteFailure?.({
          level: 'warn',
          source: 'api',
          text: `${endpoint}: ${rawMessage}`,
          code: 'SESSION_QUERY_ABORTED',
        })
      }
      return fail(message, code, details)
    }
  }

  rt.channelCall = handle
  rt.registerChannelRoutes = registerChannelRoutes
  rt.channelRoutes = () => registry.list()
  rt.phoneServe((endpoint, payload, signal, meta) => handle(endpoint, payload, signal, { remote: true, ownerComposer: true, ...meta }))

  const ownerPrompts = new Map()
  const forgetOwnerPrompt = (sid, requestId) => {
    const pending = ownerPrompts.get(sid)
    const marked = pending?.delete(requestId) === true
    if (pending?.size === 0) ownerPrompts.delete(sid)
    return marked
  }
  rt.takeOwnerComposerPrompt = forgetOwnerPrompt
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    if (rt.isMovingInboxMessage?.(message?.id)) return
    forgetOwnerPrompt(agent.id, message.source.rpcId)
  })
  ctx.on('agent/disposed', ({ agent }) => ownerPrompts.delete(agent.id))
  rt.onSessionReleased?.((id) => ownerPrompts.delete(id))

  // How a user message reaches a Session: a Bot id, a group chat's id, or an earlier
  // part of either resolves to its current part. `content` is the prompt blocks DSH
  // takes (text, image, file receipts); `requestId` lands on the message's source.
  function ownThreadTarget(ref, past = rt.pastOwners.get(ref)) {
    if (rt.botOf(ref)) return rt.chatOf(ref)
    const taskOwner = rt.taskOwners?.get(ref)
    if (taskOwner !== undefined) {
      if (taskOwner.roomId !== undefined) {
        const room = rt.roomOf(taskOwner.roomId)
        return room === undefined ? undefined : rt.sessionOfRoom(room)
      }
      return rt.chatOf(taskOwner.botId)
    }
    if (past !== undefined && past.roomId === undefined) {
      const bot = rt.botOf(past.botId)
      if (threadOfPart(bot, ref)?.thread === 'task') return rt.chatOf(past.botId)
      return threadCurrentOfPart(bot, ref) ?? rt.chatOf(past.botId)
    }
    return undefined
  }

  function resolveSendTarget(ref) {
    const past = rt.pastOwners.get(ref)
    const room = rt.roomOf(ref) ?? (past?.roomId !== undefined ? rt.roomOf(past.roomId) : undefined)
    return ownThreadTarget(ref, past) ?? (room !== undefined ? rt.sessionOfRoom(room) : ref)
  }

  const HANDOFF_POLL_INTERVAL_MS = 150
  const sessionEventsStateCache = new WeakMap()

  function createRequestEventsState() {
    return {
      userMessageIds: new Set(),
      pending: { __proto__: null, 'next-turn': [], 'next-step': [] },
      claimed: new Set(),
      completedRoomClaims: new Set(),
    }
  }

  function replayRequestEvents(replay, events, fromIndex = 0) {
    const { userMessageIds, pending, claimed, completedRoomClaims } = replay
    for (let i = fromIndex; i < events.length; i += 1) {
      const ev = events[i]
      const type = ev?.type
      if (type === 'turn/end') {
        if (ev.data?.reason?.kind === 'completed') {
          for (const id of claimed) completedRoomClaims.add(id)
        }
        claimed.clear()
      } else if (type === 'user/message') {
        if (typeof ev.data?.id === 'string' && ev.data.id !== '') userMessageIds.add(ev.data.id)
        if (typeof ev.data?.message?.id === 'string' && ev.data.message.id !== '') userMessageIds.add(ev.data.message.id)
        if (typeof ev.data?.source?.rpcId === 'string' && ev.data.source.rpcId !== '') userMessageIds.add(ev.data.source.rpcId)
      } else if (type === 'agent/inbox/spliced' && ev.data) {
        const inbox = pending[ev.data.target]
        if (inbox !== undefined) {
          const start = ev.data.start
          const removedCount = ev.data.removedCount ?? 0
          const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : []
          if (Number.isSafeInteger(start) && start >= 0 && start <= inbox.length
            && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= inbox.length) {
            let removed
            if (inserted.length === 0) {
              removed = inbox.splice(start, removedCount)
            } else if (start === inbox.length) {
              removed = []
              for (const item of inserted) inbox.push(item)
            } else {
              const tail = inbox.slice(start + removedCount)
              removed = inbox.slice(start, start + removedCount)
              inbox.length = start
              for (const item of inserted) inbox.push(item)
              for (const item of tail) inbox.push(item)
            }
            if (inserted.length === 0 && ev.data.outcome !== 'canceled') {
              for (const msg of removed) {
                if (msg?.id !== undefined) claimed.add(msg.id)
                if (msg?.source?.rpcId !== undefined) claimed.add(msg.source.rpcId)
              }
            }
          }
        }
      }
    }
    return replay
  }

  function requestStateFromReplay(replay, requestId) {
    let hasPendingInbox = false
    for (const list of [replay.pending['next-turn'], replay.pending['next-step']]) {
      if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) {
        hasPendingInbox = true
        break
      }
    }
    return {
      hasUserMessage: replay.userMessageIds.has(requestId),
      hasPendingInbox,
      hasClaimed: replay.claimed.has(requestId),
      hasCompletedRoomClaim: replay.completedRoomClaims.has(requestId),
    }
  }

  function eventsHaveRequestState(events, requestId) {
    if (!Array.isArray(events) || typeof requestId !== 'string' || requestId === '') {
      return { hasUserMessage: false, hasPendingInbox: false, hasClaimed: false, hasCompletedRoomClaim: false }
    }
    return requestStateFromReplay(replayRequestEvents(createRequestEventsState(), events, 0), requestId)
  }

  function sessionEventsRequestState(session, requestId) {
    const snapshotFn = session.snapshotEvents
    const events = snapshotFn.call(session)
    if (!Array.isArray(events) || typeof requestId !== 'string' || requestId === '') {
      return { hasUserMessage: false, hasPendingInbox: false, hasClaimed: false, hasCompletedRoomClaim: false }
    }
    const len = events.length
    const cached = sessionEventsStateCache.get(session)
    const canReuse = cached !== undefined
      && cached.snapshotFn === snapshotFn
      && len >= cached.len
      && (cached.len === 0 || (
        cached.first !== undefined
        && cached.last !== undefined
        && events[0] === cached.first
        && events[cached.len - 1] === cached.last
        && events[cached.len - 1]?.seq === cached.lastSeq
      ))
    let entry
    if (canReuse) {
      entry = cached
      if (len > entry.len) {
        try {
          replayRequestEvents(entry.replay, events, entry.len)
        } catch (error) {
          sessionEventsStateCache.delete(session)
          throw error
        }
        entry.len = len
        entry.first = events[0]
        entry.last = events[len - 1]
        entry.lastSeq = events[len - 1]?.seq
      }
    } else {
      if (cached !== undefined) sessionEventsStateCache.delete(session)
      const replay = replayRequestEvents(createRequestEventsState(), events, 0)
      entry = {
        snapshotFn,
        len,
        first: len > 0 ? events[0] : undefined,
        last: len > 0 ? events[len - 1] : undefined,
        lastSeq: len > 0 ? events[len - 1]?.seq : undefined,
        replay,
      }
      sessionEventsStateCache.set(session, entry)
    }
    return requestStateFromReplay(entry.replay, requestId)
  }

  function isRoomSession(sid) {
    if (typeof sid !== 'string' || sid === '') return false
    return rt.roomOf?.(sid) !== undefined || rt.pastOwners?.get?.(sid)?.roomId !== undefined
  }

  function sessionRequestState(sid, requestId) {
    if (typeof sid !== 'string' || sid === '' || typeof requestId !== 'string' || requestId === '') {
      return { live: false, hasUserMessage: false, hasPendingInbox: false, hasClaimed: false, hasEvidence: false }
    }
    const agent = ctx.get?.('agents')?.get?.(sid)
    const session = agent?.session ?? ctx.sessions?.get?.(sid)
    if (agent === undefined && session === undefined) {
      return { live: false, hasUserMessage: false, hasPendingInbox: false, hasClaimed: false, hasEvidence: false }
    }
    let hasPendingInbox = false
    for (const list of [agent?.inbox?.nextStep ?? [], agent?.inbox?.nextTurn ?? []]) {
      if (list.some(msg => msg?.id === requestId || msg?.source?.rpcId === requestId)) {
        hasPendingInbox = true
        break
      }
    }
    if (typeof session?.snapshotEvents === 'function') {
      const evState = sessionEventsRequestState(session, requestId)
      const hasUserMessage = evState.hasUserMessage
      const hasCompletedRoomClaim = isRoomSession(sid) && !isSupersededPart(sid) && evState.hasCompletedRoomClaim
      hasPendingInbox = hasPendingInbox || evState.hasPendingInbox
      const hasClaimed = agent?.status === 'running' && evState.hasClaimed && !hasUserMessage && !hasPendingInbox && !hasCompletedRoomClaim
      return {
        live: true,
        hasUserMessage,
        hasPendingInbox,
        hasClaimed,
        hasEvidence: hasUserMessage || hasPendingInbox || hasClaimed || hasCompletedRoomClaim,
      }
    }
    let hasUserMessage = false
    for (const msg of session?.deriveMessages?.() ?? []) {
      if (msg?.role === 'user' && (msg.id === requestId || msg.source?.rpcId === requestId)) {
        hasUserMessage = true
        break
      }
    }
    return {
      live: true,
      hasUserMessage,
      hasPendingInbox,
      hasClaimed: false,
      hasEvidence: hasUserMessage || hasPendingInbox,
    }
  }

  function isSupersededPart(sid) {
    if (rt.pastOwners?.has?.(sid) !== true) return false
    if (rt.isBotSession?.(sid) === true || rt.roomOwners?.has?.(sid) === true) return false
    const current = resolveSendTarget(sid)
    return typeof current === 'string' && current !== '' && current !== sid
  }

  function replacementSessionsFor(deliveredSid, ref) {
    const candidates = []
    const seen = new Set()
    const add = (sid) => {
      if (typeof sid !== 'string' || sid === '' || seen.has(sid)) return
      seen.add(sid)
      candidates.push(sid)
    }
    const addBotReplacements = (bot) => {
      if (bot === undefined) return
      add(rt.chatOf?.(bot.id))
      add(bot.sessionId)
      const segments = Array.isArray(bot.segments) ? bot.segments : []
      const idx = segments.findIndex(seg => seg?.sessionId === deliveredSid)
      if (idx !== -1) {
        for (let i = segments.length - 1; i > idx && i >= segments.length - 6; i -= 1) {
          add(segments[i]?.sessionId)
        }
      }
    }
    const addRoomReplacements = (room) => {
      if (room === undefined) return
      add(rt.sessionOfRoom?.(room))
      const parts = Array.isArray(room.parts) ? room.parts : []
      const idOf = part => (typeof part === 'string' ? part : part?.sessionId)
      const idx = parts.findIndex(part => idOf(part) === deliveredSid)
      if (idx !== -1) {
        for (let i = parts.length - 1; i > idx && i >= parts.length - 4; i -= 1) {
          add(idOf(parts[i]))
        }
      }
    }
    add(resolveSendTarget(deliveredSid))
    if (ref !== undefined) add(resolveSendTarget(ref))
    const switching = state.switching?.[deliveredSid]
    if (typeof switching?.next === 'string') add(switching.next)

    const resolveOwner = (id) => {
      if (typeof id !== 'string' || id === '') return
      const directBot = rt.botOf?.(id)
      if (directBot !== undefined) { addBotReplacements(directBot); return }
      const chatBotId = rt.chatOwners?.get?.(id)
      if (chatBotId !== undefined) addBotReplacements(rt.botOf?.(chatBotId))
      const directRoom = rt.roomOf?.(id)
      if (directRoom !== undefined) { addRoomReplacements(directRoom); return }
      const past = rt.pastOwners?.get?.(id)
      if (past !== undefined) {
        if (past.roomId !== undefined) addRoomReplacements(rt.roomOf?.(past.roomId))
        else if (past.botId !== undefined) addBotReplacements(rt.botOf?.(past.botId))
      }
      const taskOwner = rt.taskOwners?.get?.(id)
      if (taskOwner !== undefined) {
        if (taskOwner.roomId !== undefined) addRoomReplacements(rt.roomOf?.(taskOwner.roomId))
        else if (taskOwner.botId !== undefined) addBotReplacements(rt.botOf?.(taskOwner.botId))
      }
    }
    resolveOwner(deliveredSid)
    if (ref !== undefined && ref !== deliveredSid) resolveOwner(ref)
    if (switching?.roomId !== undefined) addRoomReplacements(rt.roomOf?.(switching.roomId))
    else if (switching?.botId !== undefined) addBotReplacements(rt.botOf?.(switching.botId))
    return candidates
  }

  const MAX_TIMER_MS = 2_147_483_647
  const activeHandoffWaiters = new Set()
  let disposed = false
  // The fiber may be disposing before this module's own disposer ran.
  const hostStopped = () => disposed || ctx.fiber?.uid === null

  // Resolves how the wait ended: 'settled', 'timeout', 'aborted' or 'disposed'.
  function waitForHandoffSettlement(deliveredSid, requestId, ref, isInFlight, timeoutMs = SEND_CONFIRM_CLAIM_WAIT_MS, signal) {
    return new Promise((resolve) => {
      let settled = false
      let offEvent
      let interval
      let timer
      const finish = (outcome) => {
        if (settled) return
        settled = true
        activeHandoffWaiters.delete(onHostDispose)
        clearTimeout(timer)
        clearInterval(interval)
        signal?.removeEventListener?.('abort', onAbort)
        try { offEvent?.() } catch {}
        resolve(outcome)
      }
      const onHostDispose = () => finish('disposed')
      const onAbort = () => finish('aborted')
      if (hostStopped()) {
        finish('disposed')
        return
      }
      if (signal?.aborted === true) {
        finish('aborted')
        return
      }
      const hasReplacementEvidence = () => {
        for (const candidateSid of replacementSessionsFor(deliveredSid, ref)) {
          if (candidateSid === deliveredSid) continue
          const st = sessionRequestState(candidateSid, requestId)
          if (st.live && st.hasEvidence && (!isSupersededPart(candidateSid) || st.hasUserMessage)) return true
        }
        return false
      }
      const check = () => {
        try {
          if (hostStopped()) finish('disposed')
          else if (hasReplacementEvidence() || !isInFlight()) finish('settled')
        } catch {
          finish('settled')
        }
      }
      if (typeof ctx.on === 'function') {
        // A context that is being disposed refuses new listeners: answer now, before
        // any timer exists.
        try {
          offEvent = ctx.on('session/event', (_evSession, ev) => {
            if (ev?.type === 'user/message' || ev?.type === 'agent/inbox/spliced' || ev?.type === 'turn/end') check()
          })
        } catch {
          finish('disposed')
          return
        }
      }
      activeHandoffWaiters.add(onHostDispose)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      interval = setInterval(check, HANDOFF_POLL_INTERVAL_MS)
      interval.unref?.()
      // Keep the bounded timeout timer ref'd while waiting for an active handoff so
      // in-process callers (and Node 22's test runner) do not exit the event loop early;
      // dispose clears every waiter immediately so host shutdown never hangs.
      const clampedTimeoutMs = Number.isFinite(timeoutMs) ? Math.min(Math.max(0, timeoutMs), MAX_TIMER_MS) : 0
      timer = setTimeout(() => finish('timeout'), clampedTimeoutMs)
      check()
    })
  }

  // Records why the latest check failed. Fields of an earlier check never carry over.
  const setTrace = (trace, fields) => {
    delete trace.errorCode
    delete trace.sessionId
    delete trace.waitedMs
    Object.assign(trace, { checkStage: trace.stage }, fields)
  }

  const PERSISTED_READ_MS = 5000
  // Failures of a part that a retry within the same confirmation cannot change.
  const HARD_CHECK_FAILURES = new Set(['no-flush', 'flush-false', 'flush-threw', 'flush-timeout', 'check-threw', 'persisted-read-threw'])

  // `budget` ({ deadline, signal }) bounds every wait of one confirmation; `trace`
  // collects why the proof failed, for one diagnostics entry.
  async function confirmSendDurable(delivered, fallbackRequestId, ref, { budget, trace = {} } = {}) {
    const confirmedRequestId = typeof delivered?.requestId === 'string' && delivered.requestId !== ''
      ? delivered.requestId
      : fallbackRequestId
    const deliveredSid = typeof delivered?.sessionId === 'string' && delivered.sessionId !== ''
      ? delivered.sessionId
      : undefined
    // Re-check supersession for inbox-only durability flags across async hops
    // (e.g. a real part switch committing between `findAdmittedForSend` and here).
    if (delivered?.durable === true
      && (delivered?.userMessage === true || (deliveredSid !== undefined && !isSupersededPart(deliveredSid)))) {
      return {
        durable: true,
        requestId: confirmedRequestId,
        sessionId: deliveredSid,
        userMessage: delivered?.userMessage === true,
      }
    }
    if (deliveredSid === undefined || typeof rt.confirmSessionFlushed !== 'function') {
      trace.reason ??= deliveredSid === undefined ? 'no-session' : 'no-check'
      return { durable: false, requestId: confirmedRequestId }
    }
    const remaining = () => (budget === undefined ? SEND_CONFIRM_CLAIM_WAIT_MS : Math.max(0, budget.deadline - Date.now()))
    // The caller went away or the host is shutting down: answer now, without
    // further flushes or disk reads.
    const stopped = () => budget?.signal?.aborted === true || hostStopped()
    const unconfirmed = () => ({ durable: false, requestId: confirmedRequestId })
    const halt = () => {
      setTrace(trace, { reason: hostStopped() ? 'disposed' : 'aborted' })
      return unconfirmed()
    }
    // One persisted read, bounded by what is left of the wait and cancelled with it.
    const readSignal = () => {
      const ms = Math.min(PERSISTED_READ_MS, remaining())
      if (stopped() || ms <= 0) return undefined
      const timeout = AbortSignal.timeout(ms)
      return budget?.signal instanceof AbortSignal ? AbortSignal.any([budget.signal, timeout]) : timeout
    }
    let checks = 0
    let replacementHardFailed = false
    const failed = (sid, fields) => {
      setTrace(trace, { ...fields, ...(sid !== undefined ? { sessionId: sid } : {}) })
      if (sid !== undefined && sid !== deliveredSid && HARD_CHECK_FAILURES.has(fields.reason)) replacementHardFailed = true
      return false
    }
    const failedWith = (reason, error, sid) => failed(sid, { reason, ...(error !== undefined ? { errorCode: safeSendConfirmErrorCode(error) } : {}) })

    let confirmedSid
    let confirmedUserMessage = false
    const recordConfirmed = (sid, userMessage) => {
      confirmedSid = sid
      confirmedUserMessage = userMessage === true
      return true
    }
    const durableResult = () => ({
      durable: true,
      requestId: confirmedRequestId,
      sessionId: confirmedSid,
      userMessage: confirmedUserMessage,
    })

    const tryConfirm = async (sid) => {
      if (stopped()) return false
      checks += 1
      const attempt = {}
      try {
        if (await rt.confirmSessionFlushed(sid, confirmedRequestId, {
          claimWaitMs: remaining(),
          signal: budget?.signal,
          trace: attempt,
        }) === true) return true
        return failed(sid, { ...attempt, reason: attempt.reason ?? 'unproven' })
      } catch (error) {
        return failedWith('check-threw', error, sid)
      }
    }

    // `confirmSessionFlushed` re-checks supersession on its own verified inbox-only
    // acks, but it also returns true for evidence shapes it cannot classify (stub
    // sessions without snapshotEvents), and its caller must never ack a retired
    // part whose only proof is a stranded, unconsumed inbox entry: such a part
    // never runs again, so the replacement part is where durability must be shown.
    // A `user/message` on the retired part is different — a turn that started there
    // stays append-only on its transcript and counts as durable history.
    const hasPersistedRoomLedger = (sid, reqId) => {
      if (typeof sid !== 'string' || sid === '' || typeof reqId !== 'string' || reqId.trim() === '') return false
      const roomId = rt.roomOwners?.get?.(sid) ?? rt.pastOwners?.get?.(sid)?.roomId ?? rt.roomOf?.(sid)?.id
      return roomId !== undefined && rt.findRoomLedgerRpc?.(roomId, reqId)?.persisted === true
    }

    const durableEvidenceOnPart = async (sid) => {
      if (hasPersistedRoomLedger(sid, confirmedRequestId)) return recordConfirmed(sid, true)
      const st = sessionRequestState(sid, confirmedRequestId)
      if (!isSupersededPart(sid)) return recordConfirmed(sid, st.hasUserMessage === true)
      if (st.live) return st.hasUserMessage === true ? recordConfirmed(sid, true) : failedWith('superseded', undefined, sid)
      // Rarely the session detaches right after its flush resolved; fall back to one
      // persisted read and fail closed when it cannot be proven to be a started turn.
      const signal = typeof rt.readSessionEvidence === 'function' ? readSignal() : undefined
      if (signal === undefined) return failedWith('superseded', undefined, sid)
      try {
        const read = await rt.readSessionEvidence(sid, signal, { preferPersisted: true })
        if (read?.status !== 'ok' || read.persisted !== true) return failedWith('persisted-unverified', undefined, sid)
        return eventsHaveRequestState(read.events, confirmedRequestId).hasUserMessage === true
          ? recordConfirmed(sid, true)
          : failedWith('superseded', undefined, sid)
      } catch (error) {
        return failedWith('persisted-read-threw', error, sid)
      }
    }

    const confirmPartDurable = async (sid) => {
      if (!await tryConfirm(sid)) return false
      return await durableEvidenceOnPart(sid)
    }

    const confirmLiveCandidate = async (sid) => {
      const st = sessionRequestState(sid, confirmedRequestId)
      if (!st.live || !st.hasEvidence) return false
      if (isSupersededPart(sid) && !st.hasUserMessage) return false
      if (await confirmPartDurable(sid)) return true
      if (stopped() || replacementHardFailed) return false
      // If a part-switch parked the claimed prompt back into this part's inbox while
      // confirmSessionFlushed was waiting for claimed admission, re-confirm once now
      // that it sits in the inbox (still fails closed if flush fails).
      const switchedInPlace = rt.live?.get?.(sid)?.switched === true
        || rt.live?.get?.(sid)?.lastSwitched === true
        || rt.isSwitchingPart?.(sid) === true
      if (switchedInPlace) {
        const after = sessionRequestState(sid, confirmedRequestId)
        if (after.live && after.hasEvidence && (!isSupersededPart(sid) || after.hasUserMessage)) {
          if (await confirmPartDurable(sid)) return true
        }
      }
      return false
    }

    const confirmPersistedCold = async (sid) => {
      if (typeof rt.readSessionEvidence !== 'function') return false
      const signal = readSignal()
      if (signal === undefined) return false
      try {
        const read = await rt.readSessionEvidence(sid, signal, { preferPersisted: true })
        if (read?.status === 'ok' && read.persisted === true) {
          const disk = eventsHaveRequestState(read.events, confirmedRequestId)
          const hasTranscript = disk.hasUserMessage
          const hasLivePartEvidence = (disk.hasPendingInbox || (isRoomSession(sid) && disk.hasCompletedRoomClaim)) && !isSupersededPart(sid)
          if (hasTranscript || hasLivePartEvidence) {
            rt.noteAdmittedRpc?.(sid, confirmedRequestId, { durable: true, userMessage: hasTranscript })
            return recordConfirmed(sid, hasTranscript)
          }
          return false
        }
        if (read?.status !== 'ok' && read?.status !== 'not_found') return false
        if (stopped()) return false
        // Either `readSessionEvidence` switched to live (or an unverified reader) while
        // awaiting persistence I/O, or the session attached right as `stat` saw not_found.
        // Never treat an unverified/live read as disk evidence: prove durability via
        // `confirmLiveCandidate(sid)` if live, or do one persisted re-check if it
        // already detached cleanly.
        const after = sessionRequestState(sid, confirmedRequestId)
        if (after.live) {
          return await confirmLiveCandidate(sid)
        }
        if (read?.status === 'ok') {
          const again = readSignal()
          if (again === undefined) return false
          const recheck = await rt.readSessionEvidence(sid, again, { preferPersisted: true })
          if (recheck?.status === 'ok' && recheck.persisted === true) {
            const disk = eventsHaveRequestState(recheck.events, confirmedRequestId)
            const hasTranscript = disk.hasUserMessage
            const hasLivePartEvidence = (disk.hasPendingInbox || (isRoomSession(sid) && disk.hasCompletedRoomClaim)) && !isSupersededPart(sid)
            if (hasTranscript || hasLivePartEvidence) {
              rt.noteAdmittedRpc?.(sid, confirmedRequestId, { durable: true, userMessage: hasTranscript })
              return recordConfirmed(sid, hasTranscript)
            }
          }
        }
        return false
      } catch (error) {
        return failedWith('persisted-read-threw', error, sid)
      }
    }

    // 1. Primary path: confirm the exact session that accepted the prompt, unless it is
    // already a superseded past part without a logged user/message (whose pre-step will
    // forward the prompt onto its replacement part).
    trace.stage = 'primary'
    if (stopped()) return halt()
    const initialDeliveredState = sessionRequestState(deliveredSid, confirmedRequestId)
    if (!isSupersededPart(deliveredSid) || initialDeliveredState.hasUserMessage) {
      if (await confirmPartDurable(deliveredSid)) {
        return durableResult()
      }
      if (stopped()) return halt()
      if (remaining() <= 0) return unconfirmed()
      const switchedInPlace = rt.live?.get?.(deliveredSid)?.switched === true
        || rt.live?.get?.(deliveredSid)?.lastSwitched === true
        || rt.isSwitchingPart?.(deliveredSid) === true
      if (switchedInPlace) {
        const after = sessionRequestState(deliveredSid, confirmedRequestId)
        if (after.live && after.hasEvidence && (!isSupersededPart(deliveredSid) || after.hasUserMessage)) {
          if (await confirmPartDurable(deliveredSid)) {
            return durableResult()
          }
          if (stopped()) return halt()
          if (remaining() <= 0) return unconfirmed()
        }
      }
      if (!sessionRequestState(deliveredSid, confirmedRequestId).live && await confirmPersistedCold(deliveredSid)) {
        return durableResult()
      }
    } else {
      // A retired part hands what it holds on: the proof belongs on the replacement.
      setTrace(trace, { reason: 'superseded', sessionId: deliveredSid })
      if (!initialDeliveredState.live && await confirmPersistedCold(deliveredSid)) {
        return durableResult()
      }
    }
    if (stopped()) return halt()
    if (remaining() <= 0) return unconfirmed()

    // 2. Part-switch / foreground handoff fallback: confirm only a replacement part of the
    // same Bot or Room that actually holds evidence of confirmedRequestId.
    const tryConfirmReplacements = async () => {
      for (let hop = 0; hop < 4; hop += 1) {
        const candidates = replacementSessionsFor(deliveredSid, ref)
        let sawHandoffProgress = false
        for (const candidateSid of candidates) {
          if (stopped() || replacementHardFailed || remaining() <= 0) return false
          if (candidateSid === deliveredSid) continue
          const st = sessionRequestState(candidateSid, confirmedRequestId)
          if (st.live) {
            if (!st.hasEvidence) continue
            if (isSupersededPart(candidateSid) && !st.hasUserMessage) {
              sawHandoffProgress = true
              continue
            }
            if (await confirmLiveCandidate(candidateSid)) return true
            if (isSupersededPart(candidateSid) || rt.isSwitchingPart?.(candidateSid) === true) {
              sawHandoffProgress = true
            }
            continue
          }
          const wasSuperseded = isSupersededPart(candidateSid)
          if (await confirmPersistedCold(candidateSid)) return true
          if ((!wasSuperseded && isSupersededPart(candidateSid))
            || rt.isSwitchingPart?.(candidateSid) === true
            || (sessionRequestState(candidateSid, confirmedRequestId).live && isSupersededPart(candidateSid))) {
            sawHandoffProgress = true
          }
        }
        if (!sawHandoffProgress) break
      }
      return false
    }

    trace.stage = 'replacement'
    if (await tryConfirmReplacements()) {
      return durableResult()
    }
    if (stopped()) return halt()
    if (remaining() <= 0) return unconfirmed()

    // 3. DS Bot is still moving the request: wait for that work to place it on a part,
    // then confirm there. Chained switches each take one hop.
    const agentRunning = sid => ctx.get?.('agents')?.get?.(sid)?.status === 'running'
    // Work that ends by placing the request on a part: a part switch that is running,
    // or a retired part's own step handing on what it claimed. A retired part that
    // only holds it while idle waits for a retry timer instead, and waiting on that
    // would only delay the honest answer.
    const movingFrom = (sid, isDelivered) => {
      const st = sessionRequestState(sid, confirmedRequestId)
      if (st.hasUserMessage) return false
      const superseded = isSupersededPart(sid)
      if (rt.isSwitchingPart?.(sid) === true) {
        return isDelivered ? (!st.hasEvidence || superseded) : (st.hasEvidence && superseded)
      }
      if (!superseded || !st.live) return false
      return st.hasClaimed || (st.hasPendingInbox && agentRunning(sid))
    }
    const handoffInFlight = () => {
      if (movingFrom(deliveredSid, true)) return true
      for (const sid of replacementSessionsFor(deliveredSid, ref)) {
        if (sid !== deliveredSid && movingFrom(sid, false)) return true
      }
      return false
    }

    // A replacement that failed for good is the answer: waiting again cannot change it.
    for (let hop = 0; hop < 4 && remaining() > 0 && !replacementHardFailed && handoffInFlight(); hop += 1) {
      trace.stage = 'handoff'
      trace.hops = hop + 1
      const checksBefore = checks
      const outcome = await waitForHandoffSettlement(deliveredSid, confirmedRequestId, ref, handoffInFlight, remaining(), budget?.signal)
      if (stopped()) return halt()
      if (outcome === 'timeout' || remaining() <= 0) {
        if (handoffInFlight() || trace.reason === undefined) setTrace(trace, { reason: 'handoff-timeout' })
        break
      }
      if (await tryConfirmReplacements()) {
        return durableResult()
      }
      if (stopped()) return halt()
      if (remaining() <= 0) break
      if (!isSupersededPart(deliveredSid) && await confirmLiveCandidate(deliveredSid)) {
        return durableResult()
      }
      if (stopped()) return halt()
      if (remaining() <= 0) break
      // The move ended without placing the request on any part.
      if (checks === checksBefore && !handoffInFlight()) setTrace(trace, { reason: 'not-forwarded' })
    }
    if (handoffInFlight()) trace.handoffInFlight = true

    return unconfirmed()
  }

  function notifySendConfirmed(confirmed, callerRequestId) {
    const reqId = typeof confirmed?.requestId === 'string' && confirmed.requestId.trim() !== ''
      ? confirmed.requestId.trim()
      : ''
    const callerId = typeof callerRequestId === 'string' && callerRequestId.trim() !== ''
      ? callerRequestId.trim()
      : ''
    if (reqId === '' && callerId === '') return
    const sid = typeof confirmed?.sessionId === 'string' && confirmed.sessionId !== ''
      ? confirmed.sessionId
      : undefined
    const botId = sid ? (rt.chatOwners?.get?.(sid) ?? rt.pastOwners?.get?.(sid)?.botId) : undefined
    const roomId = sid ? (rt.roomOwners?.get?.(sid) ?? rt.pastOwners?.get?.(sid)?.roomId) : undefined
    const chatId = botId ?? roomId
    const emit = (id) => {
      rt.publishFeed?.('send-confirmed', {
        requestId: id,
        ...(sid ? { sessionId: sid } : {}),
        ...(chatId ? { chatId } : {}),
      })
    }
    if (reqId !== '') emit(reqId)
    if (callerId !== '' && callerId !== reqId) emit(callerId)
  }

  function unconfirmedSendFailure(confirmed, callerRequestId) {
    if (confirmed?.turnError !== undefined) {
      return fail(
        confirmed.turnError.message || 'Turn failed before saving message',
        'bot/error',
        confirmed.turnError.code ? { turnErrorCode: confirmed.turnError.code } : {},
      )
    }
    const callerId = typeof callerRequestId === 'string' && callerRequestId.trim() !== ''
      ? callerRequestId.trim()
      : (typeof confirmed?.requestId === 'string' && confirmed.requestId.trim() !== '' ? confirmed.requestId.trim() : undefined)
    return fail('The message could not be confirmed saved to disk. Retry with the same requestId.', 'bot/unavailable', { requestId: callerId })
  }

  // Synchronous zero-await check called right before returning HTTP `ok(true)` so a
  // part switch committing on the microtask hop after `confirmSendForHttp` resolves
  // can never turn a retired inbox-only proof into a false 200 ack.
  function isConfirmedDurableNow(confirmed) {
    if (confirmed?.durable !== true) return false
    if (confirmed.userMessage === true) return true
    if (typeof confirmed.sessionId !== 'string' || confirmed.sessionId === '') return false
    const roomId = rt.roomOwners?.get?.(confirmed.sessionId)
      ?? rt.pastOwners?.get?.(confirmed.sessionId)?.roomId
      ?? rt.roomOf?.(confirmed.sessionId)?.id
    if (roomId !== undefined && typeof confirmed.requestId === 'string' && confirmed.requestId.trim() !== '') {
      if (rt.findRoomLedgerRpc?.(roomId, confirmed.requestId)?.persisted === true) return true
    }
    if (!isSupersededPart(confirmed.sessionId)) return true
    return sessionRequestState(confirmed.sessionId, confirmed.requestId).hasUserMessage === true
  }

  // How long one send may wait for its proof. A send from the phone must answer
  // before the phone link gives up on the call.
  const sendConfirmLimitMs = (remote) => {
    const override = Number(rt.sendConfirmWaitMs)
    const limit = Number.isFinite(override) && override > 0 && override <= MAX_TIMER_MS ? override : SEND_CONFIRM_WAIT_MS
    return remote ? Math.min(limit, SEND_CONFIRM_REMOTE_WAIT_MS) : limit
  }

  // Final guard around `confirmSendDurable`: if a part switch retired the inbox-only
  // confirmed part on the microtask hop between resolution and return, re-verify once
  // against the replacement part (and fail closed if still superseded).
  async function confirmSendForHttp(delivered, fallbackRequestId, ref, signal, { remote = false } = {}) {
    const limitMs = sendConfirmLimitMs(remote === true)
    const startedAt = Date.now()
    const budget = { deadline: startedAt + limitMs, signal, limitMs }
    const trace = {}
    let confirmed = await confirmSendDurable(delivered, fallbackRequestId, ref, { budget, trace })
    if (confirmed.durable === true && !isConfirmedDurableNow(confirmed)) {
      setTrace(trace, { reason: 'superseded-after-check', checkStage: 'final' })
      confirmed = await confirmSendDurable({ ...delivered, durable: false }, fallbackRequestId, ref, { budget, trace })
    }
    if (confirmed.durable === true && !isConfirmedDurableNow(confirmed)) {
      setTrace(trace, { reason: 'superseded-after-check', checkStage: 'final' })
      confirmed = { durable: false, requestId: confirmed.requestId }
    }
    if (confirmed.durable !== true) {
      const deliveredSid = typeof delivered?.sessionId === 'string' && delivered.sessionId !== ''
        ? delivered.sessionId
        : undefined
      const checkSid = typeof trace.sessionId === 'string' && trace.sessionId !== ''
        ? trace.sessionId
        : deliveredSid
      if (checkSid !== undefined
        && (trace.reason === 'claim-ended' || trace.reason === 'no-evidence')
        && !isSupersededPart(checkSid)
        && rt.isSwitchingPart?.(checkSid) !== true
        && rt.chatOwners?.has?.(checkSid) === true) {
        const burned = await rt.inspectBurnedPrompt?.(checkSid, confirmed.requestId)
        if (burned?.burned === true && burned.turnError !== undefined) {
          confirmed = { ...confirmed, turnError: burned.turnError }
        }
      }
      noteUnconfirmedSend(delivered, confirmed.requestId, trace, { startedAt, budget })
    }
    return confirmed
  }

  // One diagnostics entry for each send that could not be proven saved: which check
  // failed and what state the receiving part was in. Never the message or its requestId.
  function noteUnconfirmedSend(delivered, requestId, trace, { startedAt, budget }) {
    try {
      const deliveredSid = typeof delivered?.sessionId === 'string' && delivered.sessionId !== '' ? delivered.sessionId : undefined
      const st = sessionRequestState(deliveredSid, requestId)
      const yes = value => (value === true ? 'yes' : 'no')
      const fields = [
        `reason=${trace.reason ?? 'unknown'}`,
        `stage=${trace.checkStage ?? trace.stage ?? 'none'}`,
        ...(trace.errorCode !== undefined ? [`error=${safeSendConfirmErrorCode(trace.errorCode)}`] : []),
        ...(trace.stage !== undefined && trace.checkStage !== undefined && trace.stage !== trace.checkStage ? [`reached=${trace.stage}`] : []),
        ...(trace.sessionId !== undefined && trace.sessionId !== deliveredSid ? ['checked=replacement'] : []),
        `superseded=${yes(deliveredSid !== undefined && isSupersededPart(deliveredSid))}`,
        `switching=${yes(deliveredSid !== undefined && rt.isSwitchingPart?.(deliveredSid) === true)}`,
        `live=${yes(st.live)}`,
        `pending=${yes(st.hasPendingInbox)}`,
        `claimed=${yes(st.hasClaimed)}`,
        ...(trace.hops !== undefined ? [`hops=${trace.hops}`] : []),
        ...(trace.handoffInFlight === true ? ['handoff=in-flight'] : []),
        ...(budget.signal?.aborted === true ? ['aborted=yes'] : []),
        `waited=${Date.now() - startedAt}ms`,
        `limit=${budget.limitMs}ms`,
      ]
      const text = `send not confirmed saved (${fields.join(', ')})`
      ctx.logger?.warn?.('ds-bot: %s on %s', text, deliveredSid ?? 'no session')
      rt.noteFailure?.({ level: 'warn', source: 'host', code: 'SEND_UNCONFIRMED', text, sessionId: deliveredSid })
    } catch {}
  }

  // DSH 0.3.0 rejects non-IANA or unrecognised timeZone values on `session/prompt`;
  // only forward `'UTC'` or a valid IANA Area/Location string.
  const validPromptTimeZone = (raw) => {
    if (typeof raw !== 'string') return undefined
    const zone = raw.trim()
    if (zone === '') return undefined
    if (zone !== 'UTC' && !/^[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?$/.test(zone)) return undefined
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone })
      return zone
    } catch {
      return undefined
    }
  }

  async function sendUser({ sessionId: ref, content, files = [], requestId: providedRequestId, callerSupplied = providedRequestId !== undefined, freshAttempt = false, mode = 'queue', canSteer, ownerComposer = false, timeZone: providedTimeZone, checkFileDispatch, beforePrompt, dispatchSignal, fileReceipts }) {
    const requestId = providedRequestId ?? randomUUID()
    const beforeGroupPrompt = rt.prepareApiGroupPrompt?.(requestId)
    const resolveTarget = () => resolveSendTarget(ref)
    const transition = rt.workModeTransition?.(rt.chatOwners.get(resolveTarget()))
    if (transition) await transition
    const sessionId = resolveTarget()
    const reconcileCommittedRoomRetry = async (sid, { skipColdRecovery = false } = {}) => {
      if (typeof sid !== 'string' || sid === '') return
      const roomId = rt.roomOwners?.get?.(sid) ?? rt.pastOwners?.get?.(sid)?.roomId ?? rt.roomOf?.(sid)?.id
      if (roomId === undefined) return
      const liveRoomAgent = ctx.get?.('agents')?.get?.(sid)
      if (liveRoomAgent !== undefined) rt.pruneCommittedRoomInbox?.(roomId, liveRoomAgent)
      else if (skipColdRecovery) return
      await rt.recoverPendingRoomLedgerDispatches?.(roomId, liveRoomAgent)
    }
    const admittedBefore = await rt.findAdmittedForSend?.({ ref, sessionId, requestId, callerSupplied, freshAttempt })
    if (admittedBefore?.admitted === true) {
      await reconcileCommittedRoomRetry(admittedBefore.sessionId ?? sessionId)
      return {
        sessionId: admittedBefore.sessionId,
        requestId: admittedBefore.requestId ?? requestId,
        alreadyAdmitted: true,
        durable: admittedBefore.durable === true,
        userMessage: admittedBefore.userMessage === true,
      }
    }
    let blocks = content
    const hasFiles = Array.isArray(files) && files.length > 0
    if (hasFiles) {
      const uploads = ctx.get?.('fileUploads')
      if (typeof uploads?.uploadStream !== 'function') {
        throw Object.assign(new Error('File uploads are not available on this host'), { code: 'bot/refused' })
      }
      blocks = Array.isArray(content) ? [...content] : []
      for (const file of files) {
        if (checkFileDispatch !== undefined) await checkFileDispatch()
        if (typeof file.receiptId === 'string' && file.receiptId !== '' && file.targetSessionId === sessionId) {
          blocks.splice(file.contentIndex ?? blocks.length, 0, { type: 'file', receiptId: file.receiptId })
          continue
        }
        const cached = fileReceipts?.get(file.id)
        if (cached?.sessionId === sessionId) {
          blocks.splice(file.contentIndex ?? blocks.length, 0, { type: 'file', receiptId: cached.receiptId })
          continue
        }
        if (file.load === undefined && file.bytes === undefined && file.stream === undefined) {
          throw Object.assign(new Error('A file did not arrive. Send it again.'), { code: 'bot/stale' })
        }
        const timeout = AbortSignal.timeout(60_000)
        const signal = dispatchSignal ? AbortSignal.any([dispatchSignal, timeout]) : timeout
        if (checkFileDispatch !== undefined) await checkFileDispatch()
        signal.throwIfAborted()
        const dataStream = file.stream !== undefined
          ? file.stream(signal)
          : (async function* () {
              const bytes = file.load !== undefined ? await file.load(signal) : file.bytes
              if (checkFileDispatch !== undefined) await checkFileDispatch()
              signal.throwIfAborted()
              yield bytes
            })()
        let receipt
        try {
          receipt = await uploads.uploadStream({
            sessionId,
            name: sanitizeFileName(file.name) || 'upload.bin',
            data: dataStream,
            signal,
          })
        } catch (err) {
          dataStream?.destroy?.()
          throw err
        }
        if (checkFileDispatch !== undefined) await checkFileDispatch()
        fileReceipts?.set(file.id, { sessionId, receiptId: receipt.receiptId })
        blocks.splice(file.contentIndex ?? blocks.length, 0, { type: 'file', receiptId: receipt.receiptId })
      }
    }
    const isHiddenPeerTurnNow = () => isHiddenPeerTurnFor(rt, sessionId)
    const canSteerNow = () => mode === 'steer' && !isHiddenPeerTurnNow() && (typeof canSteer !== 'function' || canSteer(sessionId) === true)
    const capabilitiesReadyNow = rt.capabilitiesReady?.(sessionId) === true
    // When steering an already-running session (not downgraded to 'queue' by a
    // hidden peer turn or caller steer guard) AND capabilities are already
    // prepared/healthy, do not stall mid-turn user input behind a background
    // reconciliation pass.
    const liveRunningSteer = canSteerNow()
      && ctx.get?.('agents')?.get?.(sessionId)?.status === 'running'
      && capabilitiesReadyNow
    if (liveRunningSteer) {
      void Promise.resolve(rt.ensureCapabilities(sessionId)).catch(() => {})
    } else {
      await rt.ensureCapabilities(sessionId, { visible: true })
    }
    // DSH's SessionCommandController.hasPromptRequest permanently deduplicates historical
    // inbox insertions even after a pre-user/message failure kills the claim; mint a fresh
    // internal rpcId once `findAdmittedForSend` proved the prior attempt is dead.
    // Room sessions keep the caller's requestId: stop/cancel tombstones and same-ID
    // retries must stay DSH no-ops (or bot/unavailable), never a fresh prompt.
    const canReissueBurned = callerSupplied
      && rt.chatOwners.has(sessionId)
      && !requestId.startsWith('im:')
      && !requestId.startsWith('api:')
    const issuePrompt = async () => {
    // resumeBot may have delivered this prompt while capabilities were loading.
    if (canReissueBurned) {
      const admittedAgain = await rt.findAdmittedForSend?.({ ref, sessionId, requestId, callerSupplied, freshAttempt })
      if (admittedAgain?.admitted === true) {
        await reconcileCommittedRoomRetry(admittedAgain.sessionId ?? sessionId)
        return {
          sessionId: admittedAgain.sessionId,
          requestId: admittedAgain.requestId ?? requestId,
          alreadyAdmitted: true,
          durable: admittedAgain.durable === true,
          userMessage: admittedAgain.userMessage === true,
        }
      }
    }
    const burnedBefore = canReissueBurned
      ? await rt.inspectBurnedPrompt?.(sessionId, requestId, { checkCold: true, freshAttempt, ref })
      : undefined
    const promptRequestId = burnedBefore?.burned === true ? randomUUID() : requestId
    // Never inject user `mode: 'steer'` into a running hidden peer delegation turn
    // or a turn that failed the caller's live steer guard: degrade cleanly to
    // `'queue'` so foreground user input stays in the user's turn.
    const promptMode = canSteerNow() ? 'steer' : 'queue'
    let ensuredVisible = !liveRunningSteer
    const ensureVisibleIfNeeded = async () => {
      if (ensuredVisible) return
      ensuredVisible = true
      await rt.ensureCapabilities(sessionId, { visible: true })
    }
    // Linked clients choose their own idempotency key; it must not claim another channel's ID.
    const registerOwner = ownerComposer && !promptRequestId.startsWith('im:') && !promptRequestId.startsWith('api:')
    if (registerOwner) {
      const pending = ownerPrompts.get(sessionId) ?? new Set()
      pending.add(promptRequestId)
      ownerPrompts.set(sessionId, pending)
    }
    let accepted = false
    try {
      const sendPrompt = async (modeToUse) => {
        if (checkFileDispatch !== undefined) await checkFileDispatch()
        if (checkFileDispatch !== undefined && hasFiles && sessionId !== resolveTarget()) {
          throw Object.assign(new Error('The destination chat changed while staging attachments. Retry with a new Idempotency-Key.'), {
            status: 409, code: 'api/attachment-target-changed',
          })
        }
        try {
          if (beforeGroupPrompt?.(sessionId) === false) return false
          // When the room agent is cold, `sessionController.prompt` immediately loads it and
          // serially awaits `agent/created` recovery against the in-memory session; skip the
          // redundant cold disk pre-read here so large historical rooms never double-read on send.
          await reconcileCommittedRoomRetry(sessionId, { skipColdRecovery: true })
          await rt.drainPendingNotes?.(sessionId)
          if (callerSupplied && !requestId.startsWith('im:') && !requestId.startsWith('api:')) {
            rt.recordSendAttempt?.({
              ref,
              sessionId,
              requestId,
              ...(promptRequestId !== requestId ? { promptRequestId } : {}),
            })
          }
          let effectiveMode = modeToUse
          if (effectiveMode === 'steer' && !canSteerNow()) {
            await ensureVisibleIfNeeded()
            effectiveMode = 'queue'
          }
          beforePrompt?.()
          const timeZone = validPromptTimeZone(providedTimeZone)
          await ctx.sessionController.prompt({
            requestId: promptRequestId,
            sessionId,
            mode: effectiveMode,
            ...(timeZone !== undefined ? { timeZone } : {}),
            content: blocks,
          }, AbortSignal.timeout(30_000))
          return true
        } catch (error) {
          if (rt.isCorruptSessionError?.(error)) {
            throw await rt.decorateCorruptSessionError(sessionId, error)
          }
          throw error
        }
      }
      if (promptMode === 'queue') await ensureVisibleIfNeeded()
      try {
        if (!await sendPrompt(promptMode)) return { sessionId, requestId: promptRequestId, deferred: true }
      } catch (error) {
        if (promptMode !== 'steer' || error?.code !== 'session/steer-unavailable') throw error
        await ensureVisibleIfNeeded()
        if (!await sendPrompt('queue')) return { sessionId, requestId: promptRequestId, deferred: true }
      }
      rt.clearCorruptSession?.(sessionId)
      accepted = true
      if (promptRequestId !== requestId) rt.noteReissuedPrompt?.(sessionId, requestId, promptRequestId)
      rt.clearLostUserPrompt?.(sessionId, { unlessRpcId: promptRequestId })
      rt.noteSendPrompted?.(sessionId, promptRequestId)
      return { sessionId, requestId: promptRequestId, alreadyAdmitted: false, durable: false }
    } finally {
      if (registerOwner && !accepted) forgetOwnerPrompt(sessionId, promptRequestId)
    }
    }
    if (canReissueBurned && typeof rt.withLostPromptRecovery === 'function') {
      return rt.withLostPromptRecovery(sessionId, issuePrompt)
    }
    return issuePrompt()
  }

  // The user's answer to an ask_user card, from the web or an IM chat. A Bot id or an
  // earlier part of its own chat means the current one.
  async function answerQuestion(sessionRef, questionId, answer, requestId) {
    const sessionId = ownThreadTarget(sessionRef) ?? sessionRef
    const question = rt.own(state.questions, sessionId)
    if (question === undefined || question.id !== questionId) throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' })
    const reply = questionReply(question, answer)
    if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
    const coordinationSource = userQuestionReplySource({ sessionId, kind: 'question', cardId: questionId, callId: question.callId })
    // Claim the question before queueing so a second answer is refused.
    delete state.questions[sessionId]
    try {
      const content = [{ type: 'text', text: reply.text }]
      const source = { ...reply.source, ...coordinationSource, ...(requestId === undefined ? {} : { rpcId: requestId }) }
      if (coordinationSource.coordDirectContinuation === true && typeof rt.sendDirectContinuation === 'function') {
        await rt.sendDirectContinuation({
          sessionId,
          workId: coordinationSource.coordWorkId,
          coordWaitTarget: coordinationSource.coordWaitTarget,
          idempotencyKey: coordinationSource.idempotencyKey,
          content,
          source,
        })
      } else {
        await rt.ensureCapabilities(sessionId, { visible: true })
        const agent = await rt.resolveAgent(sessionId)
        await rt.drainPendingNotes?.(sessionId, { agent })
        agent.followup(createUserMessage({ content, source }))
        await ctx.sessions.flush(agent.session)
      }
    } catch (error) {
      state.questions[sessionId] ??= question
      throw error
    }
    resolveUserQuestionWait({
      sessionId,
      kind: 'question',
      cardId: questionId,
      callId: question.callId,
      status: 'resolved',
      resolution: { answer },
    })
    await rt.save()
    return true
  }

  async function answerView(sessionRef, viewId, action, values, requestId) {
    const sessionId = ownThreadTarget(sessionRef) ?? sessionRef
    const pending = rt.own(state.views, sessionId)
    if (pending === undefined || pending.id !== viewId) throw Object.assign(new Error('This view is no longer open'), { code: 'bot/stale' })
    const checked = validateViewAnswer(pending.view, action, values)
    if (checked.error !== undefined) throw Object.assign(new Error(checked.error), { code: 'bot/invalid' })
    const reply = viewReply(pending, action, values)
    if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
    const coordinationSource = userQuestionReplySource({ sessionId, kind: 'view', cardId: viewId, callId: pending.callId })
    // Claim the view before queueing so a second answer is refused.
    delete state.views[sessionId]
    let consumed = false
    let issueReportResult
    try {
      await rt.ensureCapabilities(sessionId, { visible: true })
      const agent = await rt.resolveAgent(sessionId)
      if (pending.issueDraft !== undefined && action === PUBLISH_ISSUE && checked.confirmed === true) {
        // Persist the claim before sending a write that cannot be safely retried.
        await rt.save({ required: true })
        consumed = true
        issueReportResult = await rt.settleIssueReport(sessionId, pending.issueDraft)
        reply.text = JSON.stringify({ ...JSON.parse(reply.text), issueReportResult })
      }
      const content = [{ type: 'text', text: reply.text }]
      const source = { ...reply.source, ...coordinationSource, ...(requestId === undefined ? {} : { rpcId: requestId }) }
      if (coordinationSource.coordDirectContinuation === true && typeof rt.sendDirectContinuation === 'function') {
        await rt.sendDirectContinuation({
          sessionId,
          workId: coordinationSource.coordWorkId,
          coordWaitTarget: coordinationSource.coordWaitTarget,
          idempotencyKey: coordinationSource.idempotencyKey,
          content,
          source,
        })
      } else {
        await rt.drainPendingNotes?.(sessionId, { agent })
        agent.followup(createUserMessage({ content, source }))
        await ctx.sessions.flush(agent.session)
      }
    } catch (error) {
      if (!consumed) state.views[sessionId] ??= pending
      throw error
    }
    resolveUserQuestionWait({
      sessionId,
      kind: 'view',
      cardId: viewId,
      callId: pending.callId,
      status: 'resolved',
      resolution: { action, ...(values !== undefined ? { values } : {}) },
    })
    await rt.save()
    return issueReportResult === undefined ? true : { issueReportResult }
  }

  // Caller-supplied requestIds must not overlap: two retries of a burned DM
  // key can both observe admitted:false before either records the reissue alias.
  const inFlightCallerSends = new Map()
  async function sendUserSerialized(args) {
    const requestId = args?.requestId
    const callerSupplied = args?.callerSupplied ?? requestId !== undefined
    if (callerSupplied !== true || typeof requestId !== 'string' || requestId === '') {
      return sendUser(args)
    }
    const sessionId = resolveSendTarget(args.sessionId)
    const owner = rt.chatOwners?.get?.(sessionId) ?? rt.roomOwners?.get?.(sessionId) ?? sessionId
    const key = `${owner}\0${requestId}`
    const previous = inFlightCallerSends.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(() => sendUser(args))
    inFlightCallerSends.set(key, run)
    try {
      return await run
    } finally {
      if (inFlightCallerSends.get(key) === run) inFlightCallerSends.delete(key)
    }
  }

  Object.assign(rt, { sendUser: sendUserSerialized, answerQuestion, answerView, resolveUserQuestionWait })

  async function handleBinaryUpload(request) {
    const jsonRes = (payload, status = 200) => new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })
    try {
      const readOnlyReason = rt.readOnly?.()
      if (readOnlyReason !== undefined) {
        return jsonRes(fail(readOnlyReason, 'bot/read-only'), 200)
      }
      const kind = String(request.headers.get('x-upload-kind') ?? 'file').trim().toLowerCase()
      const name = decodeHeaderFileName(request.headers.get('x-file-name') ?? '')
      const rawMediaType = String(request.headers.get('x-media-type') ?? request.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase()
      const rawSessionId = String(request.headers.get('x-session-id') ?? '').trim()
      const rawIdempotencyKey = String(request.headers.get('x-upload-idempotency-key') ?? '').trim()
      const idempotencyKey = /^[\w-]{1,128}$/.test(rawIdempotencyKey) ? rawIdempotencyKey : ''
      const findIdempotentStaged = (map, expectedSessionId) => {
        if (idempotencyKey === '') return undefined
        sweepStaged(Date.now())
        for (const [existingId, entry] of map) {
          if (entry.ownerId !== 'local' || entry.idempotencyKey !== idempotencyKey) continue
          if (expectedSessionId !== undefined && (entry.targetSessionId ?? null) !== expectedSessionId) continue
          return existingId
        }
        return undefined
      }

      if (kind === 'image') {
        if (!STAGED_TYPES.has(rawMediaType)) {
          return jsonRes(fail('This is not a photo DS Bot can send', 'bot/invalid'), 200)
        }
        const existingId = findIdempotentStaged(staged)
        if (existingId !== undefined) {
          void request.body?.cancel?.().catch(() => {})
          return jsonRes(ok({ id: existingId }), 200)
        }
        const hostImageMax = ctx.get?.('attachments')?.imageLimits?.maxImageBytes
        const maxBytes = Number.isFinite(hostImageMax) && hostImageMax > 0
          ? Math.min(hostImageMax, STAGED_FILE_MAX)
          : STAGED_FILE_MAX
        const read = await readBoundedBytes(request.body, maxBytes, request.signal)
        if (read.tooLarge) {
          const label = maxBytes >= 1024 * 1024
            ? `${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MB`
            : `${Math.max(1, Math.round(maxBytes / 1024))} KB`
          return jsonRes(fail(`This file is too large to send (max ${label})`, 'bot/refused'), 200)
        }
        if (!read.bytes || read.bytes.length === 0) {
          return jsonRes(fail('This is not a photo DS Bot can send', 'bot/invalid'), 200)
        }
        const existingAfterRead = findIdempotentStaged(staged)
        if (existingAfterRead !== undefined) {
          return jsonRes(ok({ id: existingAfterRead }), 200)
        }
        const data = read.bytes.toString('base64')
        const now = Date.now()
        const byteLength = data.length
        pruneStaged(staged, byteLength, now)
        const id = randomUUID()
        staged.set(id, {
          mediaType: rawMediaType,
          data,
          byteLength,
          ...(name ? { name } : {}),
          ...(idempotencyKey !== '' ? { idempotencyKey } : {}),
          at: now,
          ownerId: 'local',
        })
        return jsonRes(ok({ id }), 200)
      }

      const uploads = ctx.get?.('fileUploads')
      if (typeof uploads?.uploadStream !== 'function') {
        return jsonRes(fail('File uploads are not available on this host', 'bot/refused'), 200)
      }
      if (name === '') {
        return jsonRes(fail('This is not a file DS Bot can send', 'bot/invalid'), 200)
      }
      const declaredLength = Number(request.headers.get('content-length') ?? '')
      if (Number.isFinite(declaredLength) && declaredLength > UPLOAD_FILE_MAX) {
        const label = `${Math.round((UPLOAD_FILE_MAX / (1024 * 1024)) * 10) / 10} MB`
        return jsonRes(fail(`This file is too large to send (max ${label})`, 'bot/refused'), 200)
      }

      let targetSessionId = null
      if (rawSessionId !== '' && /^[\w-]{1,128}$/.test(rawSessionId)) {
        await rt.load()
        const past = rt.pastOwners.get(rawSessionId)
        const room = rt.roomOf(rawSessionId) ?? (past?.roomId !== undefined ? rt.roomOf(past.roomId) : undefined)
        const resolved = ownThreadTarget(rawSessionId, past) ?? (room !== undefined ? rt.sessionOfRoom(room) : rawSessionId)
        const isOwned = rt.agentOf?.(resolved) !== undefined
          || rt.selfOf?.(resolved) !== undefined
          || rt.chatOwners?.has?.(resolved) === true
          || rt.roomOf?.(resolved) !== undefined
          || rt.botOf?.(resolved) !== undefined
        if (isOwned) targetSessionId = resolved
      }

      const existingFileId = findIdempotentStaged(stagedFiles, targetSessionId)
      if (existingFileId !== undefined) {
        void request.body?.cancel?.().catch(() => {})
        return jsonRes(ok({ id: existingFileId }), 200)
      }

      if (targetSessionId !== null && request.body) {
        let totalBytes = 0
        let tooLarge = false
        const reader = request.body.getReader()
        async function* streamChunks() {
          try {
            for (;;) {
              request.signal?.throwIfAborted?.()
              const { value, done } = await reader.read()
              if (done) break
              if (!value || value.byteLength === 0) continue
              totalBytes += value.byteLength
              if (totalBytes > UPLOAD_FILE_MAX) {
                tooLarge = true
                await reader.cancel().catch(() => {})
                throw Object.assign(new Error(`This file is too large to send (max ${Math.round((UPLOAD_FILE_MAX / (1024 * 1024)) * 10) / 10} MB)`), { code: 'bot/refused' })
              }
              yield value
            }
          } finally {
            try { reader.releaseLock() } catch { /* already released */ }
          }
        }
        try {
          const receipt = await uploads.uploadStream({
            sessionId: targetSessionId,
            name,
            data: streamChunks(),
            signal: request.signal ?? AbortSignal.timeout(120_000),
          })
          const existingAfterStream = findIdempotentStaged(stagedFiles, targetSessionId)
          if (existingAfterStream !== undefined) return jsonRes(ok({ id: existingAfterStream }), 200)
          const now = Date.now()
          pruneStaged(stagedFiles, 0, now)
          const id = randomUUID()
          stagedFiles.set(id, {
            name,
            receiptId: receipt.receiptId,
            targetSessionId,
            byteLength: 0,
            fileSize: totalBytes,
            ...(idempotencyKey !== '' ? { idempotencyKey } : {}),
            at: now,
            ownerId: 'local',
          })
          return jsonRes(ok({ id }), 200)
        } catch (error) {
          if (tooLarge || error?.code === 'bot/refused') {
            return jsonRes(fail(error?.message || 'This file is too large to send', 'bot/refused'), 200)
          }
          throw error
        }
      }

      const read = await readBoundedBytes(request.body, UPLOAD_FILE_MAX, request.signal)
      if (read.tooLarge) {
        const label = `${Math.round((UPLOAD_FILE_MAX / (1024 * 1024)) * 10) / 10} MB`
        return jsonRes(fail(`This file is too large to send (max ${label})`, 'bot/refused'), 200)
      }
      const now = Date.now()
      pruneStaged(stagedFiles, read.bytes.length, now)
      const id = randomUUID()
      stagedFiles.set(id, {
        name,
        bytes: read.bytes,
        byteLength: read.bytes.length,
        ...(idempotencyKey !== '' ? { idempotencyKey } : {}),
        at: now,
        ownerId: 'local',
      })
      return jsonRes(ok({ id }), 200)
    } catch (error) {
      if (request.signal?.aborted) return jsonRes(fail('Upload aborted', 'bot/aborted'), 200)
      return jsonRes(fail(error?.message || 'Upload failed', errorCode(error)), 200)
    }
  }

  const offCardClosed = rt.onCardClosed?.(({ sessionId, card, outcome }) => {
    resolveUserQuestionWait({
      sessionId,
      kind: card?.view !== undefined ? 'view' : 'question',
      cardId: card?.id,
      status: outcome === 'replied' ? 'resolved' : 'cancelled',
      resolution: { outcome },
    })
  })
  // An exact Fetch route on the shared /api channel; the browser authenticates with its session cookie.
  ctx.effect(() => {
    const timer = setInterval(() => stagedUploads.sweep(Date.now()), STAGED_SWEEP_MS)
    timer.unref?.()
    const stopUploadRoute = ctx.connection.fetch.register({
      path: `${ROUTE}/upload`,
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: handleBinaryUpload,
    })
    const stopMediaRoute = typeof rt.workspaceMediaRequest === 'function'
      ? ctx.connection.fetch.register({
        path: `${ROUTE}/workspace-media`,
        methods: ['GET', 'HEAD'],
        requestBody: 'buffered',
        fetch: rt.workspaceMediaRequest,
      })
      : null
    const stopWorkletRoute = ctx.connection.fetch.register(createLivePcmWorkletRoute())
    const stopRoute = ctx.connection.fetch.register({
      path: ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body
        try { body = await request.json() } catch { body = {} }
        const requestHost = request.headers?.get?.('host') ?? undefined
        let requestOrigin
        try { requestOrigin = new URL(request.url).origin } catch { requestOrigin = undefined }
        const endpoint = String(body?.endpoint ?? '')
        const result = await handle(endpoint, body?.payload, request.signal, { requestOrigin, requestHost })
        const headers = { 'content-type': 'application/json' }
        if (endpoint === 'session-trace' || endpoint === 'session-subagents') headers['cache-control'] = 'no-store'
        return new Response(JSON.stringify(result), { status: 200, headers })
      },
    })
    return () => {
      offLiveSaved?.()
      offLiveAdopted?.()
      offLiveApproval?.()
      offLiveHolds?.()
      offLiveInbox?.()
      offCardClosed?.()
      clearInterval(timer)
      void stagedUploads.dispose()
      staged.clear()
      stagedFiles.clear()
      stopRoute?.()
      stopWorkletRoute?.()
      stopMediaRoute?.()
      stopUploadRoute?.()
      return rt.terminalDispose?.()
    }
  }, 'ds-bot: api route')

  ctx.effect(() => {
    void rt.load()
    // Registered last, so this disposer runs before the state lock is released.
    // In-flight side questions abort here; their entries stay answering for the
    // next owner.
    return () => {
      disposed = true
      liveVoiceLifetime.abort()
      liveVoiceRelay.dispose()
      for (const finish of Array.from(activeHandoffWaiters)) finish()
      stagedUploads.disposeSync()
      staged.clear()
      stagedFiles.clear()
      return Promise.all([rt.btwDispose?.(), rt.sideDispose?.()])
    }
  }, 'ds-bot: load state')
}
