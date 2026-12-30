import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { interactionApprovalOf, isApprovalDrawnInAny } from './approval-match.js'
import { ComputerIslandPod, computerLeasesOf } from './computer.js'
import { currentPart, latestMemoryChange } from './text.js'
import { ArrowUpIcon, CloseIcon, ArrowDownIcon, MemoryIcon, SearchIcon } from './icons.js'
import { botPendingOf, dmMarkState, lastTurnFailed, latestTurnOf, useBotApprovals, useBotHandoff, useBotPreparing, BotAvatar, RoomAvatar } from './mark.js'
import { AgentBadge } from './agent-badge.js'
import { ActivityIndicator } from './activity-row.js'
import { clockLabel, EarlierParts, newDividerIn, openingTurn, subscribeNewDividers, unseenSince } from './cells.js'
import { syncHostAncestors } from './chat-room.js'
import { GoalIsland, goalView } from './goal.js'
import { LearningIslandPod, usePendingLearning } from './learning-card.js'
import { ApprovalIslandPod, MemberWorkIslandPod, memberWorkCount, roomApprovals } from './member-status.js'
import { hasActiveTodos, TodoIslandPod } from './todo-island.js'
import { LiveVoicePod } from './voice.js'
import { isSameLiveTarget, resolveRosterBot } from './live/target.js'
import { EarlierUserAttachments } from './user-message.js'
import { IslandNotice, IslandPod } from './ui/island.js'
import { WorkerIslandPod } from './worker-island.js'
import { isWorkerPending } from './transcript-compaction.js'
import { viewBottom } from './motion.js'
import { botTintStyle } from '../shared/theme-palette.js'
import { t } from './i18n.js'

// -------------------------------------------------------------------------
// Conversation header

// The pill's tail: a → that springs in on hover, flipping to ← while details are open.
const GoArrow = () => h('svg', { width: 14, height: 14, viewBox: '-12 -12 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M-7 0H7M2 -5L7 0L2 5' }))

// How long the pill says "Memory updated" after the change reaches this window.
const MEMORY_NOTICE_MS = 3_200
const noNews = select => select({})
const noConn = () => null

// True while the latest memory change of the Bots in this conversation is news.
function useMemoryNotice(ids, useMemoryNews) {
  const seen = useMemoryNews(map => Math.max(0, ...ids.map(id => map?.[id]?.seen ?? 0)))
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const left = seen + MEMORY_NOTICE_MS - Date.now()
    setShown(seen > 0 && left > 0)
    if (seen === 0 || left <= 0) return undefined
    const timer = setTimeout(() => setShown(false), left)
    return () => clearTimeout(timer)
  }, [seen])
  return shown
}

// The notice the pill stretches to show via the canonical `IslandNotice` carrier.
function MemoryNotice({ shown }) {
  return h(IslandNotice, { shown, icon: h(MemoryIcon), label: t('Memory updated') })
}

export function ConnectionIslandPod({ status, onReconnect }) {
  if (!status || status === 'connected') return null
  const isError = status === 'error'
  return h(IslandPod, {
    dotTone: isError ? 'danger' : 'warn',
    label: isError ? t('Live updates paused: message too large') : t('Reconnecting…'),
    expandable: false,
    barAttrs: {
      role: isError ? 'alert' : 'status',
      'aria-live': isError ? 'assertive' : 'polite',
      'data-tone': isError ? 'error' : 'warn',
    },
    action: isError && typeof onReconnect === 'function'
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-island-conn-btn', onClick: onReconnect }, t('Reconnect'))
      : null,
  })
}

function findCleanHistoryAnchor(scope, ownHost) {
  const hasForeignEarlier = (root) => {
    for (const node of root.querySelectorAll('.bt-earlier')) {
      if (!ownHost || !ownHost.contains(node)) return true
    }
    return false
  }
  const flow = scope.querySelector('[data-bt-flow]')
  if (flow) {
    if (hasForeignEarlier(flow)) return null
    return flow.parentElement ? { parent: flow.parentElement, before: flow } : null
  }
  const scroller = scope.querySelector('[data-bt-scroll]')
  if (!scroller) return null
  const column = scroller.querySelector('[data-bt-column]') ?? scroller
  if (hasForeignEarlier(column)) return null
  return { parent: column, before: column.firstChild }
}

// In stock DSH plugin mode, a clean part (`/new-part` or content-blocked recovery) has no
// model-facing handoff cell to host `EarlierParts`. Mount `EarlierParts` directly at the top
// of the chat transcript column so earlier history stays inline in the chat panel itself.
export function InlineCleanHistory({ sessionId, headRef, roster, actions, useUi, onMountedChange }) {
  const [portal, setPortal] = useState(null)
  const mountedRef = useRef(onMountedChange)
  mountedRef.current = onMountedChange
  useEffect(() => {
    let lastMounted = null
    const report = (mounted) => {
      if (mounted === lastMounted) return
      lastMounted = mounted
      mountedRef.current?.(mounted)
    }
    if (typeof document === 'undefined' || document.documentElement?.hasAttribute?.('data-dsb-desktop')) {
      setPortal(null)
      report(false)
      return undefined
    }
    const host = document.createElement('div')
    host.className = 'bt-clean-earlier'
    host.setAttribute('data-bt-clean-earlier', '')
    let frame = 0
    let scheduled = false
    let active = true
    let watchedScope = null
    let watchedFlow = null
    let watchedMode = ''
    const ATTR_FILTER = ['data-bt-center', 'data-bt-flow', 'data-bt-scroll', 'data-bt-column']
    const STRUCTURE_SELECTOR = '[data-bt-flow],[data-bt-scroll],[data-bt-column]'
    const isRelevantNode = (node, checkEarlier) => {
      if (!node || node.nodeType !== 1) return false
      if (node === host || host.contains(node)) return false
      if (checkEarlier && (node.classList?.contains('bt-earlier') || (node.firstElementChild !== null && node.querySelector?.('.bt-earlier') !== null))) return true
      if (node.hasAttribute?.('data-bt-flow') || node.hasAttribute?.('data-bt-scroll') || node.hasAttribute?.('data-bt-column')) return true
      return node.firstElementChild !== null && node.querySelector?.(STRUCTURE_SELECTOR) !== null
    }
    const scopeOf = () => {
      if (headRef) {
        const head = headRef.current
        if (!head?.isConnected) return null
        let scope = head.closest?.('[data-bt-center]') ?? null
        if (!scope) {
          syncHostAncestors(head)
          scope = head.closest?.('[data-bt-center]') ?? null
        }
        return scope
      }
      return document.querySelector('[data-bt-center]') ?? null
    }
    const root = document.body ?? document.documentElement
    const schedule = () => {
      if (scheduled) return
      scheduled = true
      const id = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(sync) : setTimeout(sync, 0)
      if (scheduled) frame = id
    }
    const observer = typeof MutationObserver === 'function' && root
      ? new MutationObserver((records) => {
        if (records.every(record => host.contains(record.target))) return
        const head = headRef?.current ?? null
        if (watchedMode === 'scope' && watchedScope?.isConnected) {
          let relevant = false
          for (const record of records) {
            if (record.type === 'attributes') {
              relevant = true
              break
            }
            const target = record.target
            if (watchedFlow?.isConnected && target !== watchedFlow && watchedFlow.contains(target)) {
              for (const n of record.addedNodes) {
                if (isRelevantNode(n, true)) { relevant = true; break }
              }
              if (!relevant) {
                for (const n of record.removedNodes) {
                  if (isRelevantNode(n, true)) { relevant = true; break }
                }
              }
              if (relevant) break
              continue
            }
            if (watchedFlow && target === watchedFlow) {
              for (const n of record.addedNodes) {
                if (isRelevantNode(n, true)) { relevant = true; break }
              }
              if (!relevant) {
                for (const n of record.removedNodes) {
                  if (isRelevantNode(n, true)) { relevant = true; break }
                }
              }
              if (relevant) break
              continue
            }
            // Outside `[data-bt-flow]` inside `scope`: ignore composer-internal churn.
            const el = target?.nodeType === 1 ? target : target?.parentElement
            if (el?.closest?.('[data-bt-composer]')) continue
            relevant = true
            break
          }
          if (!relevant) return
        } else if (watchedMode === 'ancestors') {
          let relevant = false
          for (const record of records) {
            if (record.type === 'attributes') { relevant = true; break }
            if (head && [...record.removedNodes].some(n => n === head || n.contains?.(head))) {
              relevant = true
              break
            }
          }
          if (!relevant) return
        } else {
          const scope = host.isConnected ? scopeOf() : null
          if (scope && scope.contains(host)) {
            const touchesScope = records.some(record => (
              record.target === scope
              || scope.contains(record.target)
              || Boolean(record.target?.contains?.(scope))
            ))
            if (!touchesScope) return
          }
        }
        schedule()
      })
      : null
    const rebindObserver = (scope, flow) => {
      if (!observer) return
      observer.disconnect()
      watchedScope = scope
      watchedFlow = flow
      const head = headRef?.current ?? null
      if (scope?.isConnected) {
        watchedMode = 'scope'
        observer.observe(scope, { childList: true, subtree: true, attributes: true, attributeFilter: ATTR_FILTER })
        // Shallow childList watches along ancestors detect `scope` or ancestor replacement/removal
        // without subscribing to `document.body` subtree churn.
        for (let cur = scope.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
          observer.observe(cur, { childList: true })
          if (cur === root) break
        }
        return
      }
      if (head?.isConnected) {
        watchedMode = 'ancestors'
        for (let cur = head.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
          observer.observe(cur, { childList: true, attributes: true, attributeFilter: ATTR_FILTER })
          if (cur === root) break
        }
        return
      }
      watchedMode = 'root'
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ATTR_FILTER })
    }
    const sync = () => {
      scheduled = false
      frame = 0
      if (!active) return
      const scope = scopeOf()
      const target = scope ? findCleanHistoryAnchor(scope, host) : null
      if (!target) {
        if (host.isConnected) host.remove()
        setPortal(null)
        report(false)
        rebindObserver(scope, scope?.querySelector?.('[data-bt-flow]') ?? null)
        return
      }
      const { parent, before } = target
      if (before !== host && (host.parentElement !== parent || host.nextSibling !== before)) {
        parent.insertBefore(host, before)
      }
      const flow = scope.querySelector('[data-bt-flow]') ?? null
      const scroller = scope.querySelector('[data-bt-scroll]') ?? parent
      rebindObserver(scope, flow)
      setPortal(prev => (prev?.host === host && prev?.scroller === scroller ? prev : { host, scroller }))
      report(true)
    }
    sync()
    return () => {
      active = false
      if (frame) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        else clearTimeout(frame)
      }
      observer?.disconnect()
      host.remove()
      setPortal(null)
      report(false)
    }
  }, [sessionId, headRef])
  if (!portal) return null
  return createPortal(
    h(EarlierParts, {
      sessionId,
      roster,
      actions,
      useUi,
      scrollRoot: portal.scroller,
      renderUserAttachments: row => h(EarlierUserAttachments, { row, sessionId }),
    }),
    portal.host,
  )
}

function followsCleanPart(owner, parts, sessionId) {
  if (!Array.isArray(owner?.cleanParts) || !Array.isArray(parts)) return false
  const index = sessionId === owner.sessionId ? parts.length : parts.indexOf(sessionId)
  return index > 0 && owner.cleanParts.includes(parts[index - 1])
}

export function HeaderPill({ sessionId, useRoster, useSessions, useSessionStatus, useSession, useActivity, useMemoryNews, useTurnClock, useUi, useLive, useWork, useUserQuestions, useCards, useBrowserHolds, useBrowserPages, useComputer, useFrame, useSidebarPref, useStore, useConversationViews, useConnection, onReconnect, selectView, actions, PendingLearning, todos, dockOwnsForegroundApprovals = false, CleanHistory }) {
  const roster = useRoster(value => value)
  const selectedView = useStore?.(state => state.view)
  const away = useConversationViews?.(views => views.some(view => view.id === selectedView && view.id !== 'chat')) === true
    && typeof selectView === 'function'
  const title = useSessions(list => list.byId[sessionId]?.displayTitle ?? list.byId[sessionId]?.title ?? '')
  const firstTurns = useSessions((list) => {
    const outline = list.projectionsBySession?.[sessionId]?.values?.turnOutline ?? list.byId[sessionId]?.projectionValues?.turnOutline
    return Array.isArray(outline) ? outline.slice(0, 8).map(entry => entry.turn).join(',') : ''
  })
  const hiddenTurns = roster.exchangeTurns?.[sessionId]
  const visit = useUi(state => state.visits?.[sessionId])
  const bot = resolveRosterBot(roster, sessionId) ?? undefined
  const room = roster.roomsById[sessionId]
  // Desktop renders its own earlier parts. Only the plugin injects the DOM portal.
  const cleanHistory = Boolean(CleanHistory) && !away && typeof actions.earlier === 'function'
    && (followsCleanPart(bot, bot?.parts, sessionId) || followsCleanPart(room, room?.ownParts, sessionId))
  const [cleanHistoryMounted, setCleanHistoryMounted] = useState(false)
  useEffect(() => {
    if (!cleanHistory) setCleanHistoryMounted(false)
  }, [cleanHistory])
  // The opening separator has no turn before it, so the transcript column draws it,
  // unless the opening is unread or inline clean-part history is actually mounted above it.
  const opening = useTurnClock((state) => {
    const first = openingTurn(state[sessionId], firstTurns, hiddenTurns)
    return first && !unseenSince(visit, first.start) ? clockLabel(first.start) : ''
  })
  const suppressOpeningSep = cleanHistory && cleanHistoryMounted
  useEffect(() => {
    if (typeof document === 'undefined' || document.documentElement?.hasAttribute?.('data-dsb-desktop')) return undefined
    const next = !suppressOpeningSep && opening ? JSON.stringify(opening) : ''
    const style = document.body?.style
    if (!style) return undefined
    const cur = style.getPropertyValue?.('--bt-first-sep')
    if (next) {
      if (cur !== next) style.setProperty('--bt-first-sep', next)
    } else if (cur === undefined || cur !== '') {
      style.removeProperty('--bt-first-sep')
    }
    return () => {
      const nowVal = style.getPropertyValue?.('--bt-first-sep')
      if (next && (nowVal === undefined || nowVal === next)) style.removeProperty('--bt-first-sep')
    }
  }, [opening, suppressOpeningSep])
  const running = useSessionStatus(map => map.get(sessionId)?.running === true)
  const preparing = useBotPreparing(bot?.id, useWork)
  const owner = roster.byId[sessionId]?.id ?? sessionId
  const doing = useActivity(map => map[owner])
  const failed = lastTurnFailed(bot, useSessions(list => (bot ? latestTurnOf(list, currentPart(bot)) : undefined)))
  const { fgApproval, bgApproval } = useBotApprovals(bot?.id, useWork, useComputer)
  const handoff = useBotHandoff(bot?.id, useBrowserHolds, useComputer)
  const botMarkState = bot ? dmMarkState({
    running: running || preparing,
    doing,
    failed,
    background: false,
    waitingApproval: false,
    fgApproval,
    bgApproval,
    handoff,
    pending: botPendingOf(roster, bot),
  }) : 'idle'
  const goal = room?.goal
  // Goal panels are keyed by the group, never by its current Session: `composeGoal` and
  // `toggleGoal` store `room.id`, and a group's Session moves to a fresh part when its
  // folder changes, so the two differ for every group whose folder was changed.
  const goalCompose = useUi(state => room !== undefined && state.goalCompose === room.id)
  const goalOpen = useUi(state => room !== undefined && state.goalOpen === room.id)
  const approvalTargetId = room?.id ?? bot?.id
  const approvalOpen = useUi(state => approvalTargetId !== undefined && state.approvalOpen === approvalTargetId)
  // The island's live faces and pending approvals: non-group chats subscribe only
  // to their own Bot's background-task approvals so unrelated group work does not redraw them.
  const roomWorkKey = useWork?.(work => {
    if (!room) return ''
    const list = work.rooms?.[room.id]
    return list && list.length > 0 ? JSON.stringify(list) : ''
  }) ?? ''
  const roomWork = useMemo(() => (room && roomWorkKey ? JSON.parse(roomWorkKey) : []), [room, roomWorkKey])
  const botAwayWorkKey = useWork?.((work) => {
    if (!bot || room) return ''
    // A running own chat already renders its inline activity row.
    if (work.bots?.[bot.id] !== undefined && work.bots[bot.id].roomId === undefined) return ''
    const rooms = work.rooms
    if (!rooms) return ''
    const matched = []
    for (const [roomId, entries] of Object.entries(rooms)) {
      if (!Array.isArray(entries)) continue
      const entry = entries.find(item => item.botId === bot.id)
      if (entry) matched.push([roomId, entry])
    }
    return matched.length > 0 ? JSON.stringify(matched) : ''
  }) ?? ''
  const botAwayWork = useMemo(() => {
    if (!bot || room || !botAwayWorkKey) return []
    return JSON.parse(botAwayWorkKey)
      .map(([roomId, doing]) => {
        const targetRoom = roster.roomsById?.[roomId]
        return targetRoom ? { room: targetRoom, doing, since: doing.since } : null
      })
      .filter(Boolean)
  }, [bot, room, botAwayWorkKey, roster])
  const workApprovalsKey = useWork?.(work => {
    const list = work.approvals
    if (!list || list.length === 0) return ''
    if (room) {
      const matched = list.filter(entry => entry.roomId === room.id)
      return matched.length > 0 ? JSON.stringify(matched) : ''
    }
    if (bot) {
      const matched = list.filter(entry => entry.botId === bot.id
        && !entry.roomId
        && entry.answerable !== false
        && (!dockOwnsForegroundApprovals || Boolean(entry.taskId)))
      return matched.length > 0 ? JSON.stringify(matched) : ''
    }
    return ''
  }) ?? ''
  const computerAsksKey = useComputer?.(comp => {
    if (!room || !comp?.asks) return ''
    const matched = Object.values(comp.asks).filter(ask => ask.roomId === room.id)
    return matched.length > 0 ? JSON.stringify(matched) : ''
  }) ?? ''
  const roomApprovalsRaw = useMemo(() => (room && workApprovalsKey ? JSON.parse(workApprovalsKey) : []), [room, workApprovalsKey])
  const roomComputerAsksRaw = useMemo(() => (room && computerAsksKey ? JSON.parse(computerAsksKey) : []), [room, computerAsksKey])
  const drawnApprovalKeys = useCards?.((state) => {
    if (!state || !sessionId) return ''
    const keys = new Set()
    const collect = (sid) => {
      const bucket = sid ? state[sid] : null
      if (!bucket) return
      for (const [k, count] of Object.entries(bucket)) {
        if (count > 0 && k.startsWith('approval:')) keys.add(k)
      }
    }
    collect(sessionId)
    const partId = bot ? currentPart(bot) : null
    if (partId && partId !== sessionId) collect(partId)
    return keys.size > 0 ? [...keys].sort().join('\n') : ''
  }) ?? ''
  const pendingApprovalKey = useSessionStatus?.((map) => {
    const apv = interactionApprovalOf(map?.get?.(sessionId)?.pendingInteraction)
    if (!apv) return ''
    return JSON.stringify({ id: apv.id, callId: apv.callId })
  }) ?? ''
  const approvals = useMemo(() => {
    if (room) {
      if (roomApprovalsRaw.length === 0 && roomComputerAsksRaw.length === 0) return []
      return roomApprovals(
        room,
        { approvals: roomApprovalsRaw },
        { asks: roomComputerAsksRaw },
        roster,
      )
    }
    if (bot) {
      if (!workApprovalsKey) return []
      const drawnMap = drawnApprovalKeys
        ? { [sessionId]: Object.fromEntries(drawnApprovalKeys.split('\n').map(k => [k, 1])) }
        : null
      const tailApv = pendingApprovalKey ? JSON.parse(pendingApprovalKey) : null
      return JSON.parse(workApprovalsKey)
        .filter((entry) => {
          if (!entry.taskId && drawnMap && isApprovalDrawnInAny(drawnMap, [sessionId], entry)) return false
          if (tailApv && !entry.taskId) {
            if (tailApv.callId && entry.callId && entry.callId === tailApv.callId) return false
            if (tailApv.id && entry.id && entry.id === tailApv.id) return false
          }
          return true
        })
        .map(entry => ({ kind: 'tool', id: entry.id, bot, approval: entry, at: entry.at ?? 0 }))
    }
    return []
  }, [room, bot, sessionId, roomApprovalsRaw, roomComputerAsksRaw, workApprovalsKey, drawnApprovalKeys, pendingApprovalKey, roster])
  const view = goal ? goalView(goal, { roster, roomWork }) : null
  const goalShown = room !== undefined && !away && goal !== undefined
  const subjectId = bot?.id ?? room?.id ?? sessionId
  const detailsOpen = useUi(state => Boolean(state.details) && (state.details === sessionId || (roster.byId[state.details]?.id ?? roster.roomsById[state.details]?.id ?? state.details) === subjectId))
  const name = bot?.name ?? room?.name ?? ''
  const useNews = useMemoryNews ?? noNews
  const memoryIds = bot ? [bot.id] : room ? [room.id, ...room.members] : []
  const notice = useMemoryNotice(memoryIds, useNews)
  // While the notice shows, the pill opens the memory that changed: a Bot's, or the group's.
  const changed = useNews(map => latestMemoryChange(map, memoryIds))
  // The composer placeholder is not localizable per Session, so DSH plugin CSS reads it from here.
  // Desktop mode sets the native textarea placeholder attribute directly and skips mutating `document.body.style`.
  const placeholderText = name ? t('Message {name}', { name }) : t('Message')
  useEffect(() => {
    if (typeof document === 'undefined' || document.documentElement?.hasAttribute?.('data-dsb-desktop')) return
    const style = document.body?.style
    if (!style) return
    const next = JSON.stringify(placeholderText)
    if (style.getPropertyValue?.('--bt-placeholder') !== next) {
      style.setProperty('--bt-placeholder', next)
    }
  }, [placeholderText])
  // The unread label under a pending steering bubble reads its text from here.
  const steerUnreadText = t('Not read yet')
  useEffect(() => {
    const style = document.body?.style
    if (!style) return
    const next = JSON.stringify(steerUnreadText)
    if (style.getPropertyValue?.('--bt-steer-unread') !== next) {
      style.setProperty('--bt-steer-unread', next)
    }
  }, [steerUnreadText])
  useEffect(() => {
    actions.beginVisit(sessionId)
    return () => actions.endVisit(sessionId)
  }, [sessionId])
  // Stands in for DSH's header: a terminal this Session's Agent starts gets its tab.
  useEffect(() => actions.watchAgentTerminals?.(sessionId), [sessionId])
  // Group chats have no voice mode, so DSH plugin CSS reads `body[data-bt-room]`.
  // Desktop mode sets `data-bt-room` directly on `.dsb-chat` to avoid invalidating the sidebar.
  const isRoomHeader = Boolean(room)
  useEffect(() => {
    if (!isRoomHeader || typeof document === 'undefined' || document.documentElement?.hasAttribute?.('data-dsb-desktop')) return undefined
    document.body.dataset.btRoom = ''
    return () => { delete document.body.dataset.btRoom }
  }, [isRoomHeader])
  // The app puts the Bot's tint on `.dsb-chat` (app/ui/src/chat.js); here the body carries it.
  const tintColor = bot === undefined ? undefined : bot.color ?? 'gray'
  useEffect(() => {
    if (tintColor === undefined || typeof document === 'undefined' || document.documentElement?.hasAttribute?.('data-dsb-desktop')) return undefined
    const { dataset, style } = document.body
    if (!dataset || !style?.setProperty) return undefined
    for (const [name, value] of Object.entries(botTintStyle(tintColor))) style.setProperty(name, value)
    dataset.btBotTint = ''
    return () => { delete dataset.btBotTint }
  }, [tintColor])
  const memoryNotice = !away && notice && changed !== null && roster.memory !== false
  const showGoal = room !== undefined && !away && (goal !== undefined || goalCompose)
  const showApprovals = approvalTargetId !== undefined && !away && approvals.length > 0
  const useReadConn = useConnection ?? noConn
  const conn = useReadConn(state => state)
  const connStatus = conn && conn.status !== 'connected' ? conn.status : null
  const learning = usePendingLearning(sessionId, useRoster)
  const showLearning = !away && Boolean(PendingLearning) && learning.proposals.length > 0
  const sessionTodos = useSessions(list => list.projectionsBySession?.[sessionId]?.values?.todos ?? list.byId?.[sessionId]?.projectionValues?.todos)
  const resolvedTodos = todos !== undefined ? todos : sessionTodos
  const showTodos = !away && room === undefined && hasActiveTodos(resolvedTodos)
  const memberWorkItems = away ? 0 : memberWorkCount({ room, bot, roomWork, roomApprovalsRaw, roomComputerAsksRaw, botAwayWork, roster })
  const showMemberWork = memberWorkItems > 0
  const memberWorkExpandable = memberWorkItems > 1
  const hasComputerLeases = useComputer?.(live => computerLeasesOf(live).total > 0) === true
  const showComputer = !away && !globalThis.dsBotApp?.computer && hasComputerLeases
  const voiceTarget = useUi(state => state.voice)
  const liveVoiceSelected = isSameLiveTarget(roster, sessionId, voiceTarget)
  const showLiveVoice = !away && room === undefined && liveVoiceSelected
  const liveSessionId = bot ? currentPart(bot) : sessionId
  // Clear ui.voice when navigating to a different conversation (or away/group view)
  // OR when HeaderPill unmounts (e.g. switching to Agent mode / plain session), so
  // revisiting the previous chat later never silently re-activates the microphone.
  const showLiveVoiceRef = useRef(showLiveVoice)
  showLiveVoiceRef.current = showLiveVoice
  const closeVoiceRef = useRef(actions.closeVoice)
  closeVoiceRef.current = actions.closeVoice
  useEffect(() => {
    if (voiceTarget && !showLiveVoice) actions.closeVoice?.()
  }, [voiceTarget, showLiveVoice, actions])
  useEffect(() => () => {
    if (showLiveVoiceRef.current) closeVoiceRef.current?.()
  }, [])
  const workerOwner = room ?? bot
  const pendingWorkers = !away && (room ? currentPart(room) : bot?.sessionId) === sessionId ? workerOwner?.workers?.filter(isWorkerPending).length ?? 0 : 0
  const workersExpandable = pendingWorkers > 0
  const [openExtraPod, setOpenExtraPod] = useState(null)
  const externalPodOpen = goalOpen || goalCompose || approvalOpen
  const activeExtraPod = !externalPodOpen && openExtraPod?.sessionId === sessionId ? openExtraPod.id : null
  useEffect(() => {
    if (openExtraPod !== null && openExtraPod.sessionId !== sessionId) setOpenExtraPod(null)
  }, [openExtraPod, sessionId])
  useEffect(() => {
    if (activeExtraPod === 'learning' && !showLearning) setOpenExtraPod(null)
    else if (activeExtraPod === 'todo' && !showTodos) setOpenExtraPod(null)
    else if (activeExtraPod === 'computer' && !showComputer) setOpenExtraPod(null)
    else if (activeExtraPod === 'live-voice' && !showLiveVoice) setOpenExtraPod(null)
    else if (activeExtraPod === 'member-work' && !memberWorkExpandable) setOpenExtraPod(null)
    else if (activeExtraPod === 'workers' && !workersExpandable) setOpenExtraPod(null)
  }, [activeExtraPod, showLearning, showTodos, showComputer, showLiveVoice, memberWorkExpandable, workersExpandable])
  useEffect(() => {
    if (externalPodOpen) setOpenExtraPod(null)
  }, [externalPodOpen])
  const toggleExtraPod = (id) => {
    const next = activeExtraPod === id ? null : id
    if (next !== null) {
      if (goalCompose) actions.closeGoalCompose?.()
      if (goalOpen) actions.closeGoal?.()
      if (approvalOpen) actions.closeApproval?.()
    }
    setOpenExtraPod(next === null ? null : { sessionId, id: next })
  }
  const learningOpen = activeExtraPod === 'learning' && showLearning
  const todoOpen = activeExtraPod === 'todo' && showTodos
  const computerOpen = activeExtraPod === 'computer' && showComputer
  const liveVoiceOpen = activeExtraPod === 'live-voice' && showLiveVoice
  const memberWorkOpen = activeExtraPod === 'member-work' && memberWorkExpandable
  const workerOpen = activeExtraPod === 'workers' && workersExpandable
  const extraPods = [
    pendingWorkers > 0 ? {
      id: 'workers', open: workerOpen, inline: true, count: pendingWorkers, fit: pendingWorkers,
      node: ({ inline }) => h(WorkerIslandPod, { bot: workerOwner, roster, actions, useWork, open: workerOpen, inline, onToggle: () => toggleExtraPod('workers'), onClose: () => setOpenExtraPod(null) }),
    } : null,
    connStatus ? { id: 'connection', node: h(ConnectionIslandPod, { status: connStatus, onReconnect }), open: false } : null,
    showLiveVoice ? {
      id: 'live-voice',
      node: h(LiveVoicePod, {
        key: `live:${bot?.id ?? liveSessionId}`,
        sessionId: liveSessionId,
        open: liveVoiceOpen,
        onToggle: () => toggleExtraPod('live-voice'),
        roster,
        actions,
        useUi,
        useSessionStatus,
        useWork,
        useUserQuestions,
        useBrowserPages,
        useFrame,
        useSidebarPref,
      }),
      open: liveVoiceOpen,
    } : null,
    showComputer ? {
      id: 'computer',
      node: h(ComputerIslandPod, {
        useComputer,
        useRoster,
        actions,
        open: computerOpen,
        onToggle: () => toggleExtraPod('computer'),
      }),
      open: computerOpen,
    } : null,
    showLearning ? {
      id: 'learning',
      node: h(LearningIslandPod, {
        proposals: learning.proposals,
        open: learningOpen,
        onToggle: () => toggleExtraPod('learning'),
        actions,
        onFailure: learning.onFailure,
        onResolved: learning.onResolved,
      }),
      open: learningOpen,
      count: learning.proposals.length,
    } : null,
    showTodos ? {
      id: 'todo',
      node: h(TodoIslandPod, {
        todos: resolvedTodos,
        open: todoOpen,
        onToggle: () => toggleExtraPod('todo'),
      }),
      open: todoOpen,
    } : null,
    showMemberWork ? {
      id: 'member-work',
      placement: 'after',
      node: h(MemberWorkIslandPod, {
        sessionId,
        roster,
        roomWork,
        roomApprovalsRaw,
        roomComputerAsksRaw,
        botAwayWork,
        open: memberWorkOpen,
        onToggle: () => toggleExtraPod('member-work'),
        onClose: () => setOpenExtraPod(null),
        actions,
      }),
      open: memberWorkOpen,
      count: memberWorkItems,
    } : null,
  ].filter(Boolean)
  const extraOpen = learningOpen || todoOpen || computerOpen || liveVoiceOpen || memberWorkOpen || workerOpen
  const showIsland = showGoal || showApprovals || extraPods.length > 0
  // Once the last approval is answered, reset approvalOpen so future approvals
  // appear as a compact bar rather than popping straight into a 560px panel.
  useEffect(() => {
    if (approvalOpen && !showApprovals) actions.closeApproval?.()
  }, [approvalOpen, showApprovals])
  const pods = (showGoal ? 1 : 0) + (showApprovals ? 1 : 0) + extraPods.length
  const podRows = pods === 1 && (showApprovals || extraPods[0]?.inline) ? 0 : pods
  // The island pads the transcript so its pod does not cover the first message.
  useEffect(() => {
    if (podRows <= 0) return undefined
    document.body.dataset.btGoal = podRows > 1 ? '2' : ''
    return () => { delete document.body.dataset.btGoal }
  }, [podRows])
  const pill = h('button', {
    type: 'button', className: 'bt-pill', 'data-panel-opener': '', 'aria-expanded': away ? undefined : detailsOpen, 'data-memory': memoryNotice ? 'updated' : undefined,
    'aria-label': away ? t('Back to chat') : memoryNotice ? t('Memory updated. Open {name}\'s memory', { name: roster.byId[changed]?.name ?? name }) : t('View conversation details'),
    title: away ? name : undefined,
    onClick: () => (away ? selectView('chat') : memoryNotice ? actions.openMemory(changed) : actions.toggleDetails(sessionId)),
  },
    bot ? h(BotAvatar, { bot, size: 24, state: botMarkState, badge: false })
      : room ? h(RoomAvatar, { room, roster, size: 24 }) : null,
    goalShown
      ? h('span', { className: 'bt-pill-swap' },
        h('span', { className: 'bt-pill-goal' }, h('span', { className: 'bt-pill-title' }, view.title)),
        h('span', { className: 'bt-pill-name' }, name))
      : h('span', { className: 'bt-pill-name' }, away ? t('Back to chat') : bot?.name ?? room?.name ?? (title || t('New chat')), !away && bot?.engine ? h(AgentBadge, { engine: bot.engine }) : null),
    goalShown && view?.number !== undefined ? h('span', { className: 'bt-pill-count' }, `${view.number}/${view.count}`) : null,
    h(MemoryNotice, { shown: memoryNotice }),
    h('span', { className: 'bt-pill-go', 'aria-hidden': true }, h(GoArrow)))
  const approvalPod = showApprovals ? h(ApprovalIslandPod, { approvals, open: approvalOpen, room, targetId: approvalTargetId, actions, readOnly: Boolean(roster.readOnly) }) : null
  const headRef = useRef(null)
  return h('div', { ref: headRef, className: 'bt-head', 'data-bt-session': sessionId || undefined },
    showIsland ? h(GoalIsland, { room, goal, view, open: goalOpen, composing: goalCompose, approvalPod, approvalOpen, approvalsCount: approvals.length, extraPods, extraOpen, onCloseExtra: () => setOpenExtraPod(null), roomWork, roster, actions, pill }) : pill,
    cleanHistory ? h(CleanHistory, { key: `clean-history:${sessionId}`, sessionId, headRef, roster, actions, useUi, onMountedChange: setCleanHistoryMounted }) : null,
    h('span', { className: 'bt-sr', role: 'status' }, memoryNotice ? t('Memory updated') : ''),
    room !== undefined && !away
      ? h('button', {
        type: 'button', className: 'bt-icon-btn bt-head-search', 'aria-label': t('Search this group'), title: t('Search this group'),
        onClick: () => actions.openGroupSearch(room.id),
      }, h(SearchIcon))
      : null,
    h(NewMessagePills, { key: sessionId, sessionId, headRef, useSessions, useUi, useTurnClock }),
    h(ActivityIndicator, { key: `activity:${sessionId}`, sessionId, away, useRoster, useSessionStatus, useSession, useLive, useWork, actions }))
}

// Checks whether the scroller is currently unpinned from the bottom using DS Bot's
// explicit `data-bt-following-tail` attribute on `[data-bt-scroll]` (set directly by
// desktop `Chat` and mirrored from DSH by `adapter-dsh.js`), falling back to a cached
// `[data-bt-to-bottom]` button lookup so measuring never walks the whole transcript.
export function pinWatch() {
  let button = null
  return (scroller) => {
    const following = scroller.getAttribute?.('data-bt-following-tail')
    if (following === 'true') return false
    if (following === 'false') return true
    if (button?.isConnected && (scroller.contains(button) || scroller.parentElement?.contains(button))) return true
    button = scroller.querySelector?.('[data-bt-to-bottom]')
      ?? scroller.parentElement?.querySelector?.('[data-bt-to-bottom]')
      ?? null
    return button !== null
  }
}

// New-message pills. "N new messages ↓" takes Back to bottom's place when
// replies land while the user is scrolled up; "N new messages ↑" points at an unread
// divider above the viewport until it has been seen.
export function useTranscriptView(headRef) {
  const [view, setView] = useState(null)
  useEffect(() => {
    let frame = 0
    let watched = null
    let watchedHead = null
    let watchedHasTailAttr = false
    let layoutDirty = true
    let cachedBox = null
    let cachedHeaderBottom = 0
    let cachedComposerInset = 0
    const unpinned = pinWatch()
    const inComposer = (record) => {
      const target = record.target
      const el = target?.nodeType === 1 ? target : target?.parentElement
      return typeof el?.closest === 'function' && el.closest('[data-bt-composer]') !== null
    }
    const observer = new MutationObserver((records) => {
      let relevant = false
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.attributeName === 'style') layoutDirty = true
          relevant = true
          continue
        }
        if (!inComposer(record)) relevant = true
      }
      if (!relevant) return
      schedule()
    })
    const bindScrollerObserver = (scroller) => {
      observer.disconnect()
      watchedHasTailAttr = Boolean(scroller?.hasAttribute?.('data-bt-following-tail'))
      if (!scroller) return
      // Both desktop `Chat` and DSH plugin mode (`adapter-dsh.js`) publish
      // `data-bt-following-tail`, and DSH writes `--dsh-composer-height` to
      // `scroller.style`. Avoid `childList + subtree` unless a host omits the flag.
      if (watchedHasTailAttr) {
        observer.observe(scroller, { attributes: true, attributeFilter: ['data-bt-following-tail', 'style'] })
      } else {
        observer.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-bt-following-tail', 'style'] })
      }
    }
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      layoutDirty = true
      schedule()
    }) : null
    const measure = () => {
      frame = 0
      const scroller = watched?.isConnected ? watched : document.querySelector('[data-bt-scroll]')
      const headNode = headRef?.current?.isConnected ? headRef.current : null
      if (scroller !== watched) {
        watched = scroller
        watchedHead = headNode
        ro?.disconnect()
        if (scroller) {
          bindScrollerObserver(scroller)
          ro?.observe(scroller)
          if (headNode) ro?.observe(headNode)
        } else {
          observer.disconnect()
        }
        layoutDirty = true
      } else if (scroller) {
        const hasTailAttr = Boolean(scroller.hasAttribute?.('data-bt-following-tail'))
        if (hasTailAttr !== watchedHasTailAttr) bindScrollerObserver(scroller)
        if (headNode !== watchedHead) {
          if (watchedHead) ro?.unobserve?.(watchedHead)
          watchedHead = headNode
          if (headNode) ro?.observe(headNode)
          layoutDirty = true
        }
      }
      if (!scroller) { setView(null); return }
      if (layoutDirty || !cachedBox) {
        layoutDirty = false
        cachedBox = scroller.getBoundingClientRect()
        cachedHeaderBottom = headNode?.getBoundingClientRect?.().bottom ?? cachedBox.top + 50
        cachedComposerInset = parseFloat(getComputedStyle(scroller).getPropertyValue('--bt-composer-inset')) || 0
      }
      const sep = newDividerIn(scroller)
      let divider = null
      if (sep) {
        const at = sep.getBoundingClientRect()
        divider = at.bottom <= cachedHeaderBottom ? 'above' : at.top >= cachedBox.bottom ? 'below' : 'in-view'
      }
      const next = {
        unpinned: unpinned(scroller),
        divider,
        center: Math.round(cachedBox.left + cachedBox.width / 2),
        top: Math.round(cachedHeaderBottom + 8),
        bottom: Math.round(viewBottom() - cachedBox.bottom + cachedComposerInset + 8),
      }
      setView(prev => (prev && Object.keys(next).every(key => prev[key] === next[key]) ? prev : next))
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure) }
    const scheduleLayout = () => { layoutDirty = true; schedule() }
    const onScroll = (event) => {
      if (watched?.isConnected && event.target !== watched) return
      schedule()
    }
    const unsubscribeDividers = subscribeNewDividers(schedule)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', scheduleLayout)
    window.visualViewport?.addEventListener('resize', scheduleLayout)
    window.visualViewport?.addEventListener('scroll', scheduleLayout)
    scheduleLayout()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      ro?.disconnect()
      unsubscribeDividers()
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', scheduleLayout)
      window.visualViewport?.removeEventListener('resize', scheduleLayout)
      window.visualViewport?.removeEventListener('scroll', scheduleLayout)
    }
  }, [])
  return view
}

function NewMessagePills({ sessionId, headRef, useSessions, useUi, useTurnClock }) {
  const replies = useSessions((list) => {
    const row = list.byId?.[sessionId]
    if (typeof row?.replyCount === 'number') return row.replyCount
    const outline = list.projectionsBySession?.[sessionId]?.values?.turnOutline ?? row?.projectionValues?.turnOutline
    return Array.isArray(outline) ? outline.reduce((count, entry) => count + (entry.response ? 1 : 0), 0) : 0
  })
  const visit = useUi(state => state.visits?.[sessionId])
  const unread = useTurnClock((state) => {
    if (typeof visit?.seen !== 'number') return 0
    let count = 0
    for (const entry of Object.values(state[sessionId] ?? {})) {
      if (entry.first !== undefined && entry.first > visit.seen && entry.first <= visit.entered) count += 1
    }
    return count
  })
  const view = useTranscriptView(headRef)
  const unpinned = view?.unpinned === true
  const [release, setRelease] = useState({ base: null, dismissed: false })
  const [above, setAbove] = useState({ seen: false, dismissed: false })
  useEffect(() => { setRelease({ base: unpinned ? replies : null, dismissed: false }) }, [unpinned])
  useEffect(() => { if (view?.divider === 'in-view') setAbove(state => (state.seen ? state : { ...state, seen: true })) }, [view?.divider])
  const fresh = release.base === null ? 0 : replies - release.base
  const showDown = unpinned && fresh > 0 && !release.dismissed
  const showUp = view?.divider === 'above' && !above.seen && !above.dismissed
  useEffect(() => {
    const scroller = document.querySelector('[data-bt-scroll]')
    if (!scroller) return undefined
    scroller.toggleAttribute('data-bt-news', showDown)
    return () => scroller.removeAttribute('data-bt-news')
  }, [showDown])
  if (!view || (!showDown && !showUp)) return null
  const label = count => (count === 1 ? t('1 new message') : count > 0 ? t('{count} new messages', { count }) : t('New messages'))
  const pill = (direction, count, style, onJump, onDismiss) => h('div', { className: 'bt-news', 'data-direction': direction, style },
    h('button', { type: 'button', className: 'bt-news-jump', onClick: onJump },
      h('span', { className: 'bt-news-ico' }, h(direction === 'up' ? ArrowUpIcon : ArrowDownIcon)), label(count)),
    h('button', {
      type: 'button', className: 'bt-news-x', 'aria-label': t('Dismiss new messages'),
      onClick: (event) => { event.stopPropagation(); onDismiss() },
    }, h(CloseIcon)))
  const toLatest = () => {
    const scroller = document.querySelector('[data-bt-scroll]')
    const scope = scroller?.closest?.('[data-bt-center]') ?? scroller?.parentElement ?? document
    const back = scope?.querySelector?.('[data-bt-to-bottom]')
    if (back) back.click()
    else scroller?.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' })
  }
  const toDivider = () => {
    const scroller = document.querySelector('[data-bt-scroll]')
    if (scroller) newDividerIn(scroller)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }
  return createPortal(h(Fragment, null,
    showUp ? pill('up', unread, { left: view.center, top: view.top }, toDivider, () => setAbove(state => ({ ...state, dismissed: true }))) : null,
    showDown ? pill('down', fresh, { left: view.center, bottom: view.bottom }, toLatest, () => setRelease(state => ({ ...state, dismissed: true }))) : null),
  document.body)
}
