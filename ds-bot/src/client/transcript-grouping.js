// Unified expandable `EventGroup`, `RelayEvent`, `MemoryEvent`, and `GroupReplies`
// components shared by DM `SessionTranscript`, `ChatRows`, and `ToolCell`.
// Re-exports pure compaction helpers from `./transcript-compaction.js`.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { CellEmpty } from './cell-empty.js'
import { ChangesCard } from './changes-card.js'
import { goalEventText } from './goal-model.js'
import { t } from './i18n.js'
import { ChevronDownIcon, GoalIcon, MemoryIcon } from './icons.js'
import { BotMark, toolState } from './mark.js'
import { lruGet, lruSet } from './memo.js'
import { SPRING_SLIDE, reducedMotion, useLinger, useMorph } from './motion.js'
import { postReactionIdentity } from './reaction-key.js'
import { contentText, isScheduleChangeText, toolArgs, toolName } from './text.js'
import { GroupFailureEvent } from './turn-error.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { compressedRelayPreview, parseReplies, relayRange, stackReplies } from '../shared/group-replies.js'
import { compactGroupReplies, walkCalls } from './transcript-compaction.js'
export {
  compactChatRows,
  compactGroupReplies,
  compactSessionRows,
  groupFailureSignature,
  isFoldableChatEventRow,
  isFoldableRelay,
  turnErrorSignature,
} from './transcript-compaction.js'

const ROLE_PREFIX = { stopped: 'Stopped by', cancelled: 'Cancelled by', note: 'Note from', ask_back: 'Question from', answer: 'Answer from', reply: 'Reply from' }
const GROUP_ACTION_RE = /^(Created group|Updated|Nothing changed in|Deleted|Posted in) "([^"]+)"/
const MEMORY_SAVED = /^(Saved to|Updated in|Removed from) /
const MEMORY_ALREADY = /^Already in /
const MEMORY_TEAM = /^(team|团队|共享)$/i
const MEMORY_OWN = /^(own|me|mine|self|yours?|自己|我)$/i
const MEMORY_GROUP = /^(group|this group|群|本群|群聊)$/i
const joinLabel = (p, n) => (!n ? p : /[:：]$/.test(p) ? `${p}${n}` : `${p} ${n}`)
const UPDATE_BOT_FIELDS = ['instructions', 'model', 'role', 'name', 'effort', 'work_dir', 'extra_dirs', 'color', 'avatar', 'section']
const BATCH_ACTIONS = {
  update_bot: { headline: 'Updated {count} Bots', prefix: 'Updated', openKind: 'session' },
  create_bot: { headline: 'Created {count} Bots', prefix: 'Created', openKind: 'session' },
  message_bot: { headline: 'Messaged {count} Bots', prefix: 'Messaged', openKind: 'exchange' },
  delegate_work: { headline: 'Delegated to {count} Bots', prefix: 'Delegated to', openKind: 'exchange' },
  note_bot: { headline: 'Left notes for {count} Bots', prefix: 'Left a note for', openKind: 'exchange' },
  stop_bot: { headline: 'Stopped {count} Bots', prefix: 'Stopped', openKind: 'exchange' },
  cancel_work: { headline: 'Cancelled work for {count} Bots', prefix: 'Cancelled work for', openKind: 'exchange' },
}

function findRosterBot(roster, ref) {
  if (!ref || !roster) return undefined
  if (roster.byId?.[ref]) return roster.byId[ref]
  const low = String(ref).toLowerCase()
  return Array.isArray(roster.bots) ? roster.bots.find(b => typeof b?.name === 'string' && b.name.toLowerCase() === low) : undefined
}

function changedBotFields(argValue) {
  if (typeof argValue !== 'function') return ''
  const fields = []
  for (const field of UPDATE_BOT_FIELDS) {
    if (argValue(field) !== undefined) fields.push(field)
  }
  return fields.join(', ')
}

export function summarizeEventGroup(items, { roster = null, sessionId = '' } = {}) {
  const bots = []
  const seen = new Set()
  const addBot = (bot) => {
    const key = bot?.id || bot?.name
    if (!key || seen.has(key)) return
    seen.add(key)
    bots.push(bot)
  }
  let preview = ''
  let batchTool = null
  let homogeneous = true
  const batchEntries = []
  const batchBotKeys = new Set()
  const recordBatch = (tool, target, key, detail = '') => {
    if (!homogeneous || !BATCH_ACTIONS[tool] || !target?.id) { homogeneous = false; return }
    const botKey = target.id
    if (batchTool === null) batchTool = tool
    else if (batchTool !== tool) { homogeneous = false; return }
    if (batchBotKeys.has(botKey)) { homogeneous = false; return }
    batchBotKeys.add(botKey)
    const spec = BATCH_ACTIONS[tool]
    const base = joinLabel(t(spec.prefix), target.name)
    batchEntries.push({
      key,
      bot: target,
      openKind: spec.openKind,
      title: detail ? `${base} · ${detail}` : base,
    })
  }
  const self = roster?.byId?.[sessionId]
  let idx = 0
  for (const item of Array.isArray(items) ? items : []) {
    idx += 1
    if (!item) continue
    if (item.kind === 'event') {
      homogeneous = false
      const evKind = item.eventKind ?? item.role
      switch (evKind) {
        case 'update': preview = t('Profile updated'); break
        case 'resume': preview = t('Picked up its work after a restart'); break
        case 'retry': preview = t('Asked to make the tool call it wrote as text'); break
        case 'continue': preview = t('Went on after the failed turn'); break
        case 'schedule': preview = item.text ? t('Scheduled task: {text}', { text: item.text }) : t('Routine started'); break
        case 'report': preview = joinLabel(t('Replies from'), roster?.roomsById?.[item.roomId]?.name ?? t('a group chat')); break
        default: {
          const sender = roster?.byId?.[item.botId] ?? { id: item.botId, name: item.name ?? t('a Bot'), color: 'gray' }
          addBot(sender)
          preview = joinLabel(t(ROLE_PREFIX[evKind] ?? 'Message from'), sender.name)
          break
        }
      }
      continue
    }
    if (item.kind === 'tool' && item.block) {
      let itemCalls = 0
      for (const call of walkCalls(item.block)) {
        const tool = toolName(call)
        const { text: arg, value: argValue } = toolArgs(call)
        const res = contentText(call.content)
        const entryKey = `${call.callId ?? item.key ?? idx}:${itemCalls}`
        switch (tool) {
          case 'tool_search': {
            homogeneous = false
            const q = arg('query')
            preview = q ? t('Searched tools: {query}', { query: q }) : t('Searched tools')
            break
          }
          case 'wait_for_script':
            homogeneous = false
            preview = arg('action') === 'kill' ? t('Stopped script') : arg('action') === 'status' ? t('Checked script status') : t('Script finished')
            break
          case 'message_bot': {
            const target = findRosterBot(roster, arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
            addBot(target); preview = joinLabel(t('Messaged'), target.name)
            recordBatch(tool, target, entryKey)
            itemCalls += 1
            break
          }
          case 'delegate_work': {
            const target = findRosterBot(roster, arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
            const paused = /^Paused work\b/.test(res)
            addBot(target); preview = joinLabel(paused ? t('Paused delegation to') : t('Delegated to'), target.name)
            if (paused) homogeneous = false
            else recordBatch(tool, target, entryKey)
            itemCalls += 1
            break
          }
          case 'note_bot': {
            const target = findRosterBot(roster, arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
            addBot(target); preview = joinLabel(t('Left a note for'), target.name)
            recordBatch(tool, target, entryKey)
            itemCalls += 1
            break
          }
          case 'cancel_work': {
            const raw = arg('target')
            const target = findRosterBot(roster, raw)
            if (target) {
              addBot(target); preview = joinLabel(t('Cancelled work for'), target.name)
              recordBatch(tool, target, entryKey)
            } else {
              homogeneous = false
              preview = raw ? t('Cancelled work {ref}', { ref: raw }) : t('Cancelled work')
            }
            itemCalls += 1
            break
          }
          case 'ask_back': homogeneous = false; preview = t('Asked caller for input'); break
          case 'answer_work': homogeneous = false; preview = t('Answered teammate'); break
          case 'stop_bot': {
            const target = findRosterBot(roster, arg('bot')) ?? { name: arg('bot') ?? '…', color: 'gray' }
            addBot(target); preview = joinLabel(t('Stopped'), target.name)
            recordBatch(tool, target, entryKey)
            itemCalls += 1
            break
          }
          case 'create_bot': {
            const created = findRosterBot(roster, arg('name'))
            if (created) {
              addBot(created); preview = joinLabel(t('Created'), created.name)
              recordBatch(tool, created, entryKey)
            } else homogeneous = false
            itemCalls += 1
            break
          }
          case 'update_bot': {
            const target = findRosterBot(roster, arg('name')) ?? findRosterBot(roster, arg('bot')) ?? (!arg('bot') ? self : undefined)
            if (target) {
              addBot(target); preview = joinLabel(t('Updated'), target.name)
              recordBatch(tool, target, entryKey, changedBotFields(argValue))
            } else homogeneous = false
            itemCalls += 1
            break
          }
          case 'create_group':
          case 'update_group':
          case 'delete_group':
          case 'post_to_group': {
            homogeneous = false
            const m = GROUP_ACTION_RE.exec(res)
            const verb = { create_group: 'Created group', update_group: 'Updated group', delete_group: 'Deleted group', post_to_group: 'Posted in' }[tool]
            if (m) preview = joinLabel(t(verb), m[2])
            break
          }
          case 'read_group_chat': {
            homogeneous = false
            const room = (roster?.rooms ?? []).find(r => r?.name === arg('group'))
            if (room) preview = joinLabel(t('Read'), room.name)
            break
          }
          case 'bot_remember':
          case 'remember':
          case 'bot_forget':
          case 'forget': {
            homogeneous = false
            if (MEMORY_ALREADY.test(res)) { preview = t('Already saved'); break }
            const named = String(arg('scope') ?? '').trim()
            const team = MEMORY_TEAM.test(named)
            const other = team || named === '' ? undefined : findRosterBot(roster, named)
            const target = other && other.id !== self?.id ? other : self
            if (target) {
              if (target !== self && !MEMORY_OWN.test(named) && !MEMORY_GROUP.test(named)) addBot(target)
              preview = team ? t('Team memory updated') : target === self ? t('Memory updated') : t("Updated {name}'s memory", { name: target.name })
            }
            break
          }
          default: break
        }
      }
      continue
    }
    if (item.reply) {
      homogeneous = false
      const r = item.reply
      const bot = roster?.byId?.[r.botId] ?? (r.name ? { id: r.botId, name: r.name, color: r.color ?? 'gray' } : null)
      if (r.kind === 'goal' || r.kind === 'folder') preview = r.text ? String(r.text) : t('Goal updated')
      else if (bot?.name) preview = bot.name
      addBot(bot)
    }
  }
  const hasBatch = homogeneous && batchTool !== null && batchEntries.length >= 2
  const headline = hasBatch ? t(BATCH_ACTIONS[batchTool].headline, { count: batchEntries.length }) : null
  const batchPreview = hasBatch
    ? (batchEntries.length <= 3 ? batchEntries.map(e => e.bot.name).join(', ') : '')
    : null
  return {
    bots: bots.slice(0, 3),
    preview,
    headline,
    batchPreview,
    batchChips: hasBatch ? batchEntries : null,
  }
}

const MAX_EXPANDED_GROUPS = 200
const expandedEventGroups = new Set()

export function readComposerInset(cs) {
  const inset = Number.parseFloat(cs?.getPropertyValue?.('--bt-composer-inset'))
  if (Number.isFinite(inset) && inset >= 0) return inset
  const legacy = Number.parseFloat(cs?.getPropertyValue?.('--bt-composer-h'))
  if (Number.isFinite(legacy) && legacy >= 0) return legacy
  return 88
}

function revealExpandedGroup(root) {
  if (!root || typeof root.closest !== 'function' || typeof root.getBoundingClientRect !== 'function') return () => {}
  const scroller = root.closest('[data-bt-scroll]')
  if (!scroller || typeof scroller.getBoundingClientRect !== 'function') return () => {}
  const readPx = (value, fallback) => {
    const n = Number.parseFloat(value)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  const adjust = () => {
    const sRect = scroller.getBoundingClientRect()
    const cRect = root.getBoundingClientRect()
    if (!sRect || !cRect || sRect.height <= 0) return
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(scroller) : null
    const topSafe = sRect.top + readPx(cs?.scrollPaddingTop, 68)
    const composerInset = readComposerInset(cs)
    const bottomSafe = sRect.bottom - composerInset - 14
    const overflow = cRect.bottom - bottomSafe
    if (overflow <= 1) return
    const maxShift = Math.max(0, cRect.top - topSafe)
    const shift = Math.min(overflow, maxShift)
    if (shift <= 0.5) return
    if (typeof CustomEvent === 'function' && typeof scroller.dispatchEvent === 'function') {
      const ev = new CustomEvent('bt:reveal-group', { cancelable: true, detail: { shift, overflow, el: root } })
      if (!scroller.dispatchEvent(ev)) return
    }
    scroller.scrollTop += shift
  }
  let stopped = false
  let ro = null
  let raf = 0
  let timer = 0
  const stop = () => {
    if (stopped) return
    stopped = true
    ro?.disconnect()
    if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    clearTimeout(timer)
    scroller.removeEventListener?.('wheel', stop)
    scroller.removeEventListener?.('pointerdown', stop)
    scroller.removeEventListener?.('touchstart', stop)
    scroller.removeEventListener?.('keydown', stop)
  }
  scroller.addEventListener?.('wheel', stop, { passive: true })
  scroller.addEventListener?.('pointerdown', stop, { passive: true })
  scroller.addEventListener?.('touchstart', stop, { passive: true })
  scroller.addEventListener?.('keydown', stop, { passive: true })
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(() => { if (!stopped) adjust() })
    ro.observe(root)
  }
  if (typeof requestAnimationFrame === 'function') {
    raf = requestAnimationFrame(() => { if (!stopped) adjust() })
  }
  const settleMs = reducedMotion() ? 60 : SPRING_SLIDE.duration + 80
  timer = setTimeout(() => {
    if (!stopped) adjust()
    stop()
  }, settleMs)
  return stop
}

export function EventGroup({ groupKey, items, roster = null, sessionId = '', actions = null, align = 'center', count, bots, preview, className = '', dataAttrs = null, children }) {
  const [open, setOpen] = useState(() => Boolean(groupKey && expandedEventGroups.has(groupKey)))
  const [shownBody, leaving] = useLinger(open, SPRING_SLIDE.duration)
  const rootRef = useRef(null)
  const toggleRef = useRef(null)
  const scrollRef = useRef(null)
  const justOpenedRef = useRef(false)
  const closingRef = useRef({ width: 0, headHeight: 28 })
  const list = Array.isArray(items) ? items : null
  const derived = list !== null && bots === undefined && preview === undefined
    ? summarizeEventGroup(list, { roster, sessionId })
    : null
  const shown = Array.isArray(derived ? derived.bots : bots) ? (derived ? derived.bots : bots).slice(0, 3) : []
  const total = count ?? list?.length ?? 0
  const headline = derived?.headline ?? t('{count} activity updates', { count: total })
  const labelPreview = derived
    ? (derived.headline ? derived.batchPreview : derived.preview)
    : (preview ?? '')
  const batchChips = derived?.batchChips ?? null
  const isChips = Boolean(batchChips && batchChips.length >= 2 && (typeof actions?.openSession === 'function' || typeof actions?.openExchange === 'function'))
  const selfId = roster?.byId?.[sessionId]?.id ?? sessionId

  useMorph(rootRef, open, { width: true, curve: SPRING_SLIDE, preserveScroll: true })

  useEffect(() => {
    if (!open || !justOpenedRef.current) return undefined
    justOpenedRef.current = false
    return revealExpandedGroup(rootRef.current)
  }, [open])

  useScrollFade(scrollRef, { axis: 'y', active: open, syncKey: `${total}:${isChips}` })

  const persistOpen = (next) => {
    if (!groupKey) return
    if (next) {
      expandedEventGroups.delete(groupKey)
      expandedEventGroups.add(groupKey)
      if (expandedEventGroups.size > MAX_EXPANDED_GROUPS) {
        expandedEventGroups.delete(expandedEventGroups.values().next().value)
      }
    } else {
      expandedEventGroups.delete(groupKey)
    }
  }

  const toggle = () => {
    const next = !open
    if (next) {
      justOpenedRef.current = true
    } else {
      const morphW = Number.parseFloat(rootRef.current?.style?.getPropertyValue?.('--bt-morph-w') || '')
      const width = (Number.isFinite(morphW) && morphW > 0 ? morphW : 0)
        || scrollRef.current?.offsetWidth
        || rootRef.current?.offsetWidth
        || 0
      const headHeight = toggleRef.current?.offsetHeight ?? 28
      closingRef.current = { width, headHeight: headHeight > 0 ? headHeight : 28 }
    }
    persistOpen(next)
    setOpen(next)
  }

  const onKeyDown = (event) => {
    if (event.key !== 'Escape' || !open) return
    event.preventDefault()
    event.stopPropagation()
    toggle()
    toggleRef.current?.focus?.()
  }

  const openChip = (chip) => {
    const bot = chip?.bot
    if (!bot?.id || !actions) return
    if (chip.openKind === 'exchange' && typeof actions.openExchange === 'function') {
      actions.openExchange(selfId, bot.id)
    } else if (typeof actions.openSession === 'function') {
      actions.openSession(bot.id)
    }
  }

  const panelStyle = leaving && closingRef.current.width > 0
    ? { '--bt-eg-close-w': `${closingRef.current.width}px`, '--bt-eg-head': `${closingRef.current.headHeight}px` }
    : undefined

  return h('div', {
    ref: rootRef,
    className: className ? `bt-event-group ${className}` : 'bt-event-group',
    'data-align': align === 'start' ? 'start' : undefined,
    'data-open': open ? '' : undefined,
    'data-leaving': leaving ? '' : undefined,
    'data-mode': isChips ? 'chips' : 'list',
    'data-event-count': String(total),
    ...dataAttrs,
    onKeyDown,
  },
  h('button', { ref: toggleRef, type: 'button', className: 'bt-event-group-toggle', 'aria-expanded': open, onClick: toggle },
    shown.length > 0 ? h('span', { className: 'bt-event-group-marks', 'aria-hidden': true }, shown.map((bot, i) => h('span', { key: bot.id ?? bot.name ?? i, className: 'bt-event-group-mark' }, h(BotMark, { bot, size: 15 })))) : null,
    h('span', { className: 'bt-event-group-label' }, headline),
    labelPreview ? h('span', { className: 'bt-event-group-sep', 'aria-hidden': true }, '·') : null,
    labelPreview ? h('span', { className: 'bt-event-group-preview' }, labelPreview) : null,
    h('span', { className: 'bt-event-group-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
  shownBody
    ? h('div', {
      ref: (node) => { if (node && 'inert' in node) node.inert = leaving },
      className: 'bt-event-group-panel',
      'data-leaving': leaving ? '' : undefined,
      'aria-hidden': leaving || undefined,
      style: panelStyle,
    },
    h('div', {
      ref: scrollRef,
      className: isChips ? 'bt-event-group-list bt-event-group-chips' : 'bt-event-group-list',
      role: 'region',
      'aria-label': headline,
    },
    isChips
      ? batchChips.map(chip => h('button', {
        key: chip.key,
        type: 'button',
        className: 'bt-event-chip',
        title: chip.title,
        tabIndex: leaving ? -1 : undefined,
        onClick: () => openChip(chip),
      },
      h(BotMark, { bot: chip.bot, size: 15 }),
      h('span', { className: 'bt-event-chip-name' }, chip.bot.name)))
      : children))
    : null)
}

function memoryFailure(code) {
  if (!code) return undefined
  switch (code) {
    case 'memory/empty': return t('Write something to save')
    case 'memory/no-match': return t('No saved entry matched')
    case 'memory/refused':
    case 'memory/denied': return t('The memory refused this change')
    default: return t('The memory could not be changed')
  }
}

export function MemoryEvent({ sessionId, scope, tool, result, failed, code, roster, actions, findBot }) {
  const self = roster.byId[sessionId]
  const room = roster.roomsById[sessionId]
  const named = String(scope ?? '').trim()
  const team = MEMORY_TEAM.test(named)
  const other = team || named === '' ? undefined : findBot(named)
  const target = other && other.id !== self?.id ? other : self
  const panel = team ? self?.id
    : MEMORY_OWN.test(named) ? self?.id
      : MEMORY_GROUP.test(named) ? room?.id
        : named === '' ? (room?.id ?? self?.id)
          : other?.id
  if (!failed && MEMORY_ALREADY.test(result)) {
    return h('div', { className: 'bt-event' },
      panel === undefined ? h('span', null, h(MemoryIcon), t('Already saved')) : h('button', { type: 'button', onClick: () => actions.openMemory(panel) }, h(MemoryIcon), t('Already saved')))
  }
  if (!failed && MEMORY_SAVED.test(result)) {
    if (!target) return h(CellEmpty)
    const label = team ? t('Team memory updated') : target === self ? t('Memory updated') : t("Updated {name}'s memory", { name: target.name })
    return h('div', { className: 'bt-event' },
      h('button', { type: 'button', title: result, onClick: () => actions.openMemory(target.id) }, h(MemoryIcon), label))
  }
  const reason = memoryFailure(code)
  const label = failed
    ? ((tool === 'forget' || tool === 'bot_forget') ? t("Couldn't remove from memory") : t("Couldn't save to memory"))
    : t('Memory not changed')
  return h('div', { className: 'bt-event bt-event-error', role: 'status', title: code },
    h('span', null, h(MemoryIcon), label),
    reason ? h('span', null, ` · ${reason}`) : null,
    panel === undefined ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openMemory(panel) }, t('Manage')))
}

function helperFailureReason(reply) {
  let why
  switch (reply.stopReason) {
    case 'max-tokens': why = t('Reached the output limit'); break
    case 'aborted': why = t('Stopped before finishing'); break
    case 'refusal': why = t('Declined the task'); break
    case 'error': why = t('Run failed'); break
    default: why = reply.stopReason ? `${t('Run failed')} (${reply.stopReason})` : (reply.text || t('Run failed')); break
  }
  return reply.helper ? `${reply.helper} (${why})` : why
}

function RoomPauseEvent({ reply, bot, room, canResume, actions }) {
  const [busy, setBusy] = useState(false)
  const onContinue = () => {
    if (busy || !room?.id) return
    setBusy(true)
    Promise.resolve(actions.resumeRoomPause(room.id))
      .catch(error => actions.reportError?.(error, 'room-pause'))
      .finally(() => setBusy(false))
  }
  return h('div', { className: 'bt-event' },
    h('span', null, reply.idle
      ? t('{names} went back and forth {count} times without progress and paused. Write here to go on', { count: reply.count, names: [bot.name, ...(reply.names ?? [])].join(t(' and ')) })
      : t('Paused after {count} Bot relays. Waiting: {names}', { count: reply.count, names: (reply.names ?? []).join(t(' and ')) })),
    canResume
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onContinue }, t('Continue'))
      : null)
}

export function RelayEvent({ reply, bot, room, sessionId, actions, latestPaused = false }) {
  if (reply.kind === 'failed') {
    return h(GroupFailureEvent, { reply, bot })
  }
  if (reply.kind === 'helper-failed') {
    return h('div', { className: 'bt-event bt-event-error', role: 'status', title: reply.text || undefined },
      t("{name}'s background helper did not finish: {reason}. Ask it to go on if it still matters.", { name: bot.name, reason: helperFailureReason(reply) }))
  }
  if (reply.kind === 'lookup') {
    return h('div', { className: 'bt-event' },
      reply.text ? t('{name} looked up its own chat for “{text}”', { name: bot.name, text: reply.text }) : t('{name} looked up its own chat', { name: bot.name }))
  }
  if (reply.kind === 'missed') {
    return h('div', { className: 'bt-event' }, t("{name} didn't answer in time", { name: bot.name }))
  }
  if (reply.kind === 'admin-passed') {
    return h('div', { className: 'bt-event' },
      t('{name} did not answer or delegate to anyone. The user can address a member with @Name.', { name: bot.name }))
  }
  if (reply.kind === 'paused') {
    const canResume = latestPaused && room?.idlePaused !== undefined && typeof actions?.resumeRoomPause === 'function'
    return h(RoomPauseEvent, { reply, bot, room, canResume, actions })
  }
  if (reply.kind === 'resumed') {
    return h('div', { className: 'bt-event' }, t('{name} was cut off by a restart and picked its work back up', { name: bot.name }))
  }
  if (reply.kind === 'cut') {
    return h('div', { className: 'bt-event' }, t('{name} was cut off by a restart again and stopped', { name: bot.name }))
  }
  if (reply.kind === 'approval' || reply.kind === 'working') {
    return h('div', { className: 'bt-event' },
      h('button', { type: 'button', className: 'bt-event-whole', onClick: () => actions.showDetails(sessionId) },
        h(BotMark, { bot, size: 16 }), h('span', { className: 'bt-event-name' }, t(reply.kind === 'working' ? '{name} started on it' : '{name} paused for your approval', { name: bot.name }))))
  }
  if (reply.kind === 'folder') {
    return h('div', { className: 'bt-event' }, reply.text)
  }
  if (reply.kind === 'schedule') {
    if (isScheduleChangeText(reply.text)) return null
    return h('div', { className: 'bt-event' }, reply.text ? t('Scheduled task: {text}', { text: reply.text.slice(0, 80) }) : t('Routine started'))
  }
  if (reply.kind === 'stopped') {
    return h('div', { className: 'bt-event' }, t("You stopped {name}'s work", { name: bot.name }))
  }
  if (reply.kind === 'done') {
    const line = h('div', { className: 'bt-event' }, t('{name} finished its work', { name: bot.name }))
    return reply.changes === undefined ? line : h(Fragment, null, line, h(ChangesCard, { changes: reply.changes, actions }))
  }
  return null
}

const MAX_SETTLED_ROWS = 120
export const settledRows = new Map()

// One poller per (actions, room) while any unsettled relay row is mounted: the room's
// progress is one request per tick regardless of how many rows wait on it. The entry
// is dropped (and its timer cleared) as soon as the last row unsubscribes.
const roomProgressPolls = new WeakMap()
function startRoomProgressPoll(actions, sessionId, poll) {
  poll.started = true
  const tick = async () => {
    poll.timer = undefined
    if (poll.stopped) return
    let result
    let ok = false
    try {
      result = await actions.roomProgress(sessionId)
      ok = Array.isArray(result)
    } catch { ok = false }
    if (poll.stopped) return
    if (ok) {
      poll.delay = 1000
      poll.last = result
      poll.hasLast = true
      for (const listener of Array.from(poll.listeners)) {
        if (!poll.listeners.has(listener)) continue
        try { listener(result) } catch { /* one row's failure does not stop the room */ }
      }
    } else {
      poll.delay = Math.min(poll.delay * 2, 30_000)
    }
    if (poll.stopped) return
    const hidden = typeof document !== 'undefined' && document.hidden === true
    poll.timer = setTimeout(tick, hidden ? Math.max(5000, poll.delay) : poll.delay)
  }
  void tick()
}
function subscribeRoomProgress(actions, sessionId, listener) {
  if (typeof actions?.roomProgress !== 'function') return () => {}
  let bySession = roomProgressPolls.get(actions)
  if (bySession === undefined) { bySession = new Map(); roomProgressPolls.set(actions, bySession) }
  let poll = bySession.get(sessionId)
  if (poll === undefined) {
    poll = { listeners: new Set(), timer: undefined, delay: 1000, last: undefined, hasLast: false, started: false, stopped: false }
    bySession.set(sessionId, poll)
  }
  poll.listeners.add(listener)
  if (!poll.started) startRoomProgressPoll(actions, sessionId, poll)
  else if (poll.hasLast) listener(poll.last)
  return () => {
    if (!poll.listeners.delete(listener)) return
    if (poll.listeners.size > 0) return
    poll.stopped = true
    clearTimeout(poll.timer)
    if (bySession.get(sessionId) === poll) {
      bySession.delete(sessionId)
      if (bySession.size === 0) roomProgressPolls.delete(actions)
    }
  }
}

// Rows that name the same range and revision scope ask the host for the same slice
// at the same time; share the in-flight promise only while subscribers stay active so
// a restarted effect or remount never reuses a stale response from an earlier snapshot.
const groupRowsInflight = new WeakMap()
function groupRowsOnce(actions, sessionId, range, scopeKey = '') {
  if (typeof actions?.groupRows !== 'function') {
    return { promise: Promise.resolve(null), release() {} }
  }
  let byKey = groupRowsInflight.get(actions)
  if (byKey === undefined) { byKey = new Map(); groupRowsInflight.set(actions, byKey) }
  const key = `${sessionId}:${range.from}:${range.to ?? ''}:${range.anchor ?? ''}:${scopeKey}`
  let entry = byKey.get(key)
  const drop = () => {
    if (byKey.get(key) === entry) {
      byKey.delete(key)
      if (byKey.size === 0) groupRowsInflight.delete(actions)
    }
  }
  if (entry === undefined) {
    const shared = Promise.resolve()
      .then(() => actions.groupRows(sessionId, range.from, range.to, range.anchor))
      .finally(drop)
    entry = { promise: shared, refs: 0 }
    byKey.set(key, entry)
  }
  entry.refs += 1
  let released = false
  return {
    promise: entry.promise,
    release() {
      if (released) return
      released = true
      entry.refs -= 1
      if (entry.refs <= 0) drop()
    },
  }
}

export function GroupReplies({ sessionId, callId, done, content, roster, actions, useRoster, useUi, useWork, openFile, parts }) {
  const { GroupMessage, EarlierUser, Shimmer, workPhrase } = parts
  const [live, setLive] = useState({ replies: [], speaking: [] })
  useEffect(() => {
    if (done) return undefined
    let disposed = false
    let seen = ''
    const receive = (result) => {
      if (disposed || !Array.isArray(result)) return
      const entry = result.find(item => item.callId === callId) ?? result[0]
      const key = entry ? JSON.stringify([entry.replies, entry.speaking]) : ''
      if (entry && key !== seen) { seen = key; setLive({ replies: entry.replies ?? [], speaking: [entry.speaking ?? []].flat() }) }
    }
    const unsubscribe = subscribeRoomProgress(actions, sessionId, receive)
    return () => { disposed = true; unsubscribe() }
  }, [done, sessionId, callId])
  const resultText = done ? contentText(content) : ''
  const range = done ? relayRange(resultText) : undefined
  const preview = compressedRelayPreview(resultText)
  const [recovered, setRecovered] = useState(null)
  useEffect(() => {
    if (preview === undefined) return undefined
    let stop = false
    void actions.groupRelayReplies(sessionId, preview).then(replies => {
      if (!stop) setRecovered({ sessionId, preview, replies })
    })
    return () => { stop = true }
  }, [sessionId, preview])
  const rowsKey = range === undefined ? undefined : `${sessionId}:${range.from}:${range.to ?? ''}:${range.anchor ?? ''}`
  const [view, setView] = useState(() => (rowsKey === undefined ? null : lruGet(settledRows, rowsKey) ?? null))
  const quiet = view?.open === true && view.active !== true
  const quietRevision = useRoster?.(value => (quiet ? value.revision : undefined))
  const quietKey = quiet ? (quietRevision ?? roster.revision) : undefined
  useEffect(() => {
    if (rowsKey === undefined) return undefined
    const known = lruGet(settledRows, rowsKey)
    if (known !== undefined) { setView(known); return undefined }
    let stop = false
    let timer
    let seen = ''
    let delay = 1000
    const pendingRows = new Set()
    const scopeKey = quietKey === undefined ? '' : `quiet:${quietKey}`
    const tick = async () => {
      const req = groupRowsOnce(actions, sessionId, range, scopeKey)
      pendingRows.add(req)
      try {
        const next = await req.promise
        if (stop) return
        if (next !== null && Array.isArray(next?.rows)) {
          delay = 1000
          if (!next.open) lruSet(settledRows, rowsKey, next, MAX_SETTLED_ROWS)
          const key = JSON.stringify(next)
          if (key !== seen) { seen = key; setView(next) }
          if (!next.open || next.active !== true) return
        } else {
          delay = Math.min(delay * 2, 30_000)
        }
      } catch {
        if (stop) return
        delay = Math.min(delay * 2, 30_000)
      } finally {
        pendingRows.delete(req)
        req.release()
      }
      timer = setTimeout(tick, document.hidden ? Math.max(5000, delay) : delay)
    }
    void tick()
    return () => {
      stop = true
      clearTimeout(timer)
      for (const req of pendingRows) req.release()
      pendingRows.clear()
    }
  }, [rowsKey, quietKey])
  let replies = live.replies
  let broken = false
  if (range !== undefined) {
    replies = view?.rows ?? live.replies
  } else if (done) {
    const restored = recovered?.sessionId === sessionId && recovered.preview === preview ? recovered.replies : null
    if (Array.isArray(restored)) replies = restored
    else {
      const parsed = parseReplies(resultText)
      replies = parsed.replies.length ? parsed.replies : live.replies
      broken = parsed.broken
    }
  }
  const pending = range !== undefined ? (view?.open ? view.speaking ?? [] : []) : done ? [] : live.speaking
  const doing = JSON.parse(useWork?.(work => JSON.stringify(pending.map((id) => {
    const entry = work.rooms?.[roster.roomsById[sessionId]?.id]?.find(item => item.botId === id)
    return entry ? [entry.tool, entry.tool ? workPhrase(entry) : '', entry.since, entry.switching === true] : []
  }))) ?? '[]')
  if (replies.length === 0 && pending.length === 0) {
    return broken ? h('div', { className: 'bt-group-replies' }, h('div', { className: 'bt-event' }, t('The group replies could not be shown'))) : h(CellEmpty)
  }
  const room = roster.roomsById[sessionId]
  const stacked = stackReplies(replies)
  const compacted = compactGroupReplies(stacked)
  const latestRound = range === undefined || view?.open === true
  let lastPausedIndex = -1
  if (latestRound) {
    for (let at = compacted.length - 1; at >= 0; at -= 1) {
      if (compacted[at].reply?.kind === 'paused') { lastPausedIndex = at; break }
    }
  }
  const renderRelayEntry = (entry, at) => {
    const { reply, index } = entry
    const bot = roster.byId[reply.botId] ?? { id: reply.botId, name: reply.name, color: reply.color ?? 'gray' }
    if (reply.kind === 'goal') {
      return h('div', { key: `goal-${index}`, className: 'bt-event', title: reply.text || undefined },
        h('span', { className: 'bt-event-ico', 'aria-hidden': true }, h(GoalIcon)), goalEventText(reply))
    }
    return h(RelayEvent, { key: `${reply.botId ?? reply.kind}-${index}`, reply, bot, room, sessionId, actions, latestPaused: at === lastPausedIndex })
  }
  return h('div', { className: 'bt-group-replies' },
    compacted.map((entry, at) => {
      if (entry.kind === 'event-group') {
        const gKey = `${sessionId}:${callId ?? ''}:event-group:${entry.index}`
        return h(EventGroup, { key: `event-group-${entry.index}`, groupKey: gKey, items: entry.items, roster, sessionId, actions, align: 'center' },
          entry.items.map(sub => renderRelayEntry(sub, -1)))
      }
      const { reply, index, texts, roomSeqs, files, time, duration, claims, changes, mentionRefsByText, mentionTimesByText } = entry
      const bot = roster.byId[reply.botId] ?? { id: reply.botId, name: reply.name, color: reply.color ?? 'gray' }
      if (reply.kind === 'user') {
        return h(EarlierUser, {
          key: `user-${index}`,
          row: { ...reply, time },
          sessionId,
          roster,
          actions,
        })
      }
      if (reply.kind === 'goal' || reply.kind !== undefined) {
        return renderRelayEntry(entry, at)
      }
      const postMessageId = Number.isInteger(reply.roomSeq) ? `line:${reply.roomSeq}` : undefined
      const postMessageIds = roomSeqs.length > 1 ? roomSeqs.map(seq => `line:${seq}`) : undefined
      const reactionId = postReactionIdentity({
        partSessionId: sessionId,
        sessionId,
        roster,
        callId,
        index,
        messageId: postMessageId,
        time,
      })
      return h(GroupMessage, { key: `${reply.botId}-${index}`, bot, texts, files, openFile, room, sessionId, roster, actions, msgKey: reactionId?.key, legacyMsgKeys: reactionId?.legacy, anchorSessionId: sessionId, messageId: postMessageId, messageIds: postMessageIds, useUi, time, duration, claims, changes, mentionRefsByText, mentionTimesByText })
    }),
    pending.map((id, at) => {
      const bot = roster.byId[id]
      if (!bot) return null
      const [tool, phrase, since, switching] = doing[at] ?? []
      const text = phrase ? `${bot.name} · ${phrase}…` : t('{name} is typing…', { name: bot.name })
      const canOpen = room && actions.openGroupActivity
      const label = t('View {name}’s group activity', { name: bot.name })
      return h(canOpen ? 'button' : 'div', {
        key: `pending-${id}`, className: canOpen ? 'bt-activity bt-activity-open' : 'bt-activity',
        ...(canOpen ? { type: 'button', title: label, 'aria-label': `${text} · ${label}`, onClick: () => actions.openGroupActivity(room.id, id, since, switching) } : {}),
      },
        h(BotMark, { bot: bot, size: 22, state: tool ? toolState(tool) : 'thinking' }),
        h(Shimmer, null, text))
    }))
}
