import { createHash } from 'node:crypto'
import { WORKER_TOOLS } from '../constants.js'

// Top level: tools that talk to the user, change the conversation, or that a Bot must think of
// by itself (delegating, creating a Bot, keeping a to-do list). Management that only follows an
// explicit request (editing Bots, groups, capabilities, schedules or Watches) is long tail: its
// names stay in the namespace index, and its schemas would cost every request about 11 KB.
export const CONTROL_PLANE_TOOLS = new Set([
  // Interactive / UI / handoffs / secrets / connectors / approvals
  'ask_user',
  'ask_user_question',
  'show_view',
  'present',
  'request_secret',
  'request_connector',
  'browser_handoff',
  'browser_resume',
  'computer_handoff',
  'open_canvas',
  'open_reader',
  'open_browser',
  'mail_send',
  'approve_agent_action',
  // Team dispatch and coordination
  ...WORKER_TOOLS,
  'delegate_work',
  'ask_back',
  'answer_work',
  'cancel_work',
  'note_bot',
  'stop_bot',
  'post_to_group',
  'group_relay',
  'im_send_message',
  'create_bot',
  'group_goal',
  'group_task',
  'group_todo',
  // Scheduling, planning, packs, skills and subagent control
  'schedule_create',
  'group_schedule_create',
  'watch',
  'come_back',
  'todo_write',
  'create_goal',
  'update_goal',
  'use_pack',
  'drop_pack',
  'skill',
  'send_message',
  'interrupt_agent',
  'team_task_create',
  'team_task_update',
  // Code Mode meta tools
  'tool_search',
  'run_code',
  'wait_for_script',
])

export const HOT_DATA_PLANE_TOOLS = new Set([
  // Core workspace / filesystem / search / shell / web
  'read',
  'read_image',
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'glob',
  'grep',
  'bash',
  'pwsh',
  'vault_shell',
  'web_fetch',
  'web_search',
  // Team chat and memory
  'read_own_chat',
  'read_group_chat',
  'bot_recall',
  'bot_remember',
  'bot_forget',
  'list_bots',
  // Background job, goal and subagent polling
  'job_list',
  'job_output',
  'job_kill',
  'get_goal',
  'list_agents',
  'wait_agent',
  'team_task_get',
  'team_task_list',
])

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function classifyToolTier(tool) {
  const name = toolNameOf(tool)
  if (CONTROL_PLANE_TOOLS.has(name)) return 'control'
  if (HOT_DATA_PLANE_TOOLS.has(name)) return 'hot-data'
  return 'long-tail'
}

export function buildSoftDirectCallNudge(toolName, dotPath) {
  return `[code-mode] "${toolName}" is available inside run_code as tools.${dotPath}(args). Next time batch it in run_code to save turns.`
}

export function computeCatalogPrefixHash({ mode = 'layered-v3', topLevelNames = [], staticSdkText = '' } = {}) {
  const canonical = JSON.stringify({
    mode: String(mode ?? ''),
    topLevelNames: [...new Set(topLevelNames.map(String))].sort(cmpCodeUnit),
    staticSdkText: String(staticSdkText ?? ''),
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function freezeSnapshot(entry) {
  return Object.freeze({
    mode: entry.mode,
    topLevelNames: entry.topLevelNames,
    staticSdkText: entry.staticSdkText,
    prefixHash: entry.prefixHash,
  })
}

export class SessionCatalogLock {
  constructor({ onInvalidate } = {}) {
    this._locks = new Map()
    this._unlocked = new Map()
    this._invalidations = new Map()
    this._onInvalidate = typeof onInvalidate === 'function' ? onInvalidate : null
  }

  lockOrGet(sessionId, computeFn) {
    const key = String(sessionId ?? '')
    const existing = this._locks.get(key)
    if (existing) return freezeSnapshot(existing)

    const computed = typeof computeFn === 'function' ? computeFn() : (computeFn ?? {})
    const mode = String(computed.mode ?? 'layered-v3')
    const topLevelNames = Object.freeze([...new Set((computed.topLevelNames ?? []).map(String))].sort(cmpCodeUnit))
    const staticSdkText = String(computed.staticSdkText ?? '')
    const prefixHash = computed.prefixHash
      ? String(computed.prefixHash)
      : computeCatalogPrefixHash({ mode, topLevelNames, staticSdkText })

    const entry = {
      mode,
      topLevelNames,
      staticSdkText,
      prefixHash,
      lockedAt: Date.now(),
    }
    this._locks.set(key, entry)
    if (!this._unlocked.has(key)) this._unlocked.set(key, new Set())
    return freezeSnapshot(entry)
  }

  get(sessionId) {
    const entry = this._locks.get(String(sessionId ?? ''))
    return entry ? freezeSnapshot(entry) : null
  }

  isLocked(sessionId) {
    return this._locks.has(String(sessionId ?? ''))
  }

  unlockTools(sessionId, toolNames) {
    const key = String(sessionId ?? '')
    let set = this._unlocked.get(key)
    if (!set) {
      set = new Set()
      this._unlocked.set(key, set)
    }
    const list = typeof toolNames === 'string'
      ? [toolNames]
      : (toolNames && typeof toolNames[Symbol.iterator] === 'function' ? [...toolNames] : [])
    const added = []
    for (const raw of list) {
      const name = toolNameOf(raw)
      if (!name || set.has(name)) continue
      set.add(name)
      added.push(name)
    }
    added.sort(cmpCodeUnit)
    return added
  }

  unlockedTools(sessionId) {
    const set = this._unlocked.get(String(sessionId ?? ''))
    if (!set || set.size === 0) return []
    return [...set].sort(cmpCodeUnit)
  }

  hasPendingChange(sessionId, nextMode) {
    const entry = this._locks.get(String(sessionId ?? ''))
    if (!entry) return false
    return entry.mode !== String(nextMode ?? '')
  }

  invalidateOnBoundary(sessionId, reason = 'boundary') {
    const key = String(sessionId ?? '')
    const existed = this._locks.delete(key)
    this._unlocked.delete(key)
    if (existed) {
      const note = { reason: String(reason ?? 'boundary'), at: Date.now() }
      this._invalidations.set(key, note)
      if (this._onInvalidate) this._onInvalidate(key, note.reason)
    }
    return existed
  }

  lastInvalidation(sessionId) {
    return this._invalidations.get(String(sessionId ?? '')) ?? null
  }

  forgetSession(sessionId) {
    const key = String(sessionId ?? '')
    const removedLock = this._locks.delete(key)
    const removedUnlocked = this._unlocked.delete(key)
    const removedInvalidation = this._invalidations.delete(key)
    return removedLock || removedUnlocked || removedInvalidation
  }

  clear() {
    this._locks.clear()
    this._unlocked.clear()
    this._invalidations.clear()
  }
}
