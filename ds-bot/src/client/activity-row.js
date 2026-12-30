import { createElement as h, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BotMark, RoomAvatar, dmPreparingOf } from './mark.js'
import { Elapsed, Shimmer, PHRASES, localActivityNote, workPhrase } from './cells.js'
import { noteClientError } from './diagnostics.js'
import { reducedEffects, reducedMotion } from './motion.js'
import { currentPart } from './text.js'
import { t } from './i18n.js'

// -------------------------------------------------------------------------
// The activity row: the Bot's mark and a shimmering phrase at the transcript
// tail while it works. It lives in the shell's running status, steps aside while a
// reply streams, and holds each phrase long enough to read.

const PHRASE_HOLD_MS = 800
// When a local CLI emits a brief handoff line ("Waiting for subagent...") and
// then pauses silently while waiting on background work, resurface the waiting
// activity row once text streaming goes quiet for this long.
const STREAM_PAUSE_MS = 3_000
const drawPhrase = pool => t(pool[Math.min(pool.length - 1, Math.floor(Math.random() * pool.length))])
export { reducedMotion }

// A turn that streams text first and runs a tool after keeps its row once the
// tool starts: streaming alone hides it, but running work must not. Pre-turn DM
// capability preparation (`preparing`) surfaces before `running` flips true.
export const rowVisible = ({ running, preparing = false, streaming, tools, relaying, bot, room }) =>
  (running || preparing) && (!streaming || tools.length > 0) && !relaying && (bot !== undefined || room !== undefined)

// Pick the newest in-flight activity across chat live-notes and host work status,
// so visibility, steer freshness, and copy all agree on the same entry. Host work
// stays set through final text streaming (turns.js clears it on turn/end), so it
// only competes while no reply text is streaming, a chat tool is already active,
// or reply streaming has paused while waiting on an async local subagent.
export function pickActivity({ tools, localNote, localAt = 0, streaming = false, streamPaused = false }) {
  const chatTool = tools.at(-1)
  const hostTool = localNote && (!streaming || tools.length > 0 || (localNote.waiting === true && streamPaused))
    ? { ...localNote, at: localAt, source: 'local' }
    : undefined
  if (hostTool && (!chatTool || hostTool.at > (chatTool.at ?? 0))) return hostTool
  return chatTool ? { ...chatTool, source: 'tool' } : undefined
}

// Retired: per-Bot background task sessions no longer exist (#2808).
export function backgroundActivity() {
  return null
}

// Only a host-confirmed mid-turn steer (`steeredAt`, set once the Bot actually
// reads the interjection) restarts a running turn's phrase and clock. Optimistic
// or unread `pendingSubmissions` (queued or waiting unread in inbox['next-step'])
// must never fake a fresh turn clock while the previous turn is still running.
export const freshInputAt = (_submissions, steeredAt) =>
  typeof steeredAt === 'number' && Number.isFinite(steeredAt) && steeredAt > 0 ? steeredAt : 0

// The shell's running status renders inside the flow, before its pending steering
// rows, so hosting the row there puts it above an interjection's echo and it jumps
// below the message once the echo commits. The flow is the column around the shell's
// slot: the row mounts at its end, after every row the shell draws, and stays there.
// The slot can sit under wrappers the shell adds around the flow, so the search is a
// descendant one; a flow without a slot falls back to the first flow. No flow at all
// is a mount failure, noted once per page — the observer keeps retrying in case the
// transcript is only mid-mount.
// The slot sits at the end of the flow, so the search walks the whole transcript; it
// runs every frame the transcript changes, so the last slot found is kept while it
// stays in its flow and running. The row lets it go when it stops, so a chat left
// behind is not held in memory.
let mountMissed = false
let runningSlot = null
export function findHost() {
  const kept = runningSlot?.slot
  if (kept?.ownerDocument === document && kept?.isConnected && runningSlot.host?.isConnected && kept.hasAttribute('data-bt-running') && kept.closest('[data-bt-flow]') === runningSlot.host) return runningSlot.host
  const slot = document.querySelector('[data-bt-flow] [data-bt-running]')
  const node = slot?.closest('[data-bt-flow]') ?? document.querySelector('[data-bt-flow]')
  runningSlot = slot ? { slot, host: node } : null
  if (node === null && !mountMissed) {
    mountMissed = true
    noteClientError('activity row', new Error('[data-bt-flow] not found'))
  }
  return node
}

export function releaseHost() {
  runningSlot = null
}

function nodeMatchesOrContains(node, selector) {
  if (!node || node.nodeType !== 1) return false
  if (node.matches?.(selector)) return true
  return node.firstElementChild !== null && node.querySelector?.(selector) !== null
}

function useRunningHost(active) {
  const [host, setHost] = useState(null)
  useEffect(() => {
    if (!active) { releaseHost(); setHost(null); return undefined }
    let frame = 0
    let currentHost = null
    let currentSlot = null
    let watchMode = ''
    let watchRoot = null
    const hasValidSlot = () => Boolean(
      currentHost?.isConnected
      && currentHost.hasAttribute('data-bt-flow')
      && currentSlot?.isConnected
      && currentSlot.hasAttribute('data-bt-running')
      && currentHost.contains(currentSlot),
    )
    const observeAncestors = (node) => {
      for (let cur = node.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
        observer.observe(cur, { childList: true })
        if (cur === document.body) break
      }
    }
    const attachSubtree = (rootNode) => {
      watchRoot = rootNode
      watchMode = 'global-subtree'
      observer.disconnect()
      if (!rootNode) return
      observer.observe(rootNode, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-bt-flow', 'data-bt-running', 'data-bt-scroll'],
      })
      if (rootNode !== document.body && rootNode !== document.documentElement) observeAncestors(rootNode)
    }
    const attachNarrow = (node, slot) => {
      watchRoot = node
      watchMode = 'narrow'
      observer.disconnect()
      observer.observe(node, { childList: true, attributes: true, attributeFilter: ['data-bt-flow'] })
      observeAncestors(node)
      observer.observe(slot, { attributes: true, attributeFilter: ['data-bt-running'] })
      for (let cur = slot.parentElement; cur && cur !== node; cur = cur.parentElement) {
        observer.observe(cur, { childList: true })
      }
    }
    const syncObserver = () => {
      if (hasValidSlot()) {
        attachNarrow(currentHost, currentSlot)
        return
      }
      // Keep observing scrollRoot (not a single flow) until a valid [data-bt-running]
      // slot exists, so sibling branches under scrollRoot can mount another flow.
      const scrollRoot = document.querySelector('[data-bt-scroll]') ?? document.body
      attachSubtree(scrollRoot)
    }
    const find = () => {
      frame = 0
      const prevHost = currentHost
      const prevSlot = currentSlot
      const node = findHost()
      currentHost = node
      currentSlot = node && runningSlot?.host === node ? runningSlot.slot : null
      const staleRoot = watchMode === 'global-subtree' && !watchRoot?.isConnected
      if (!watchMode || staleRoot || node !== prevHost || currentSlot !== prevSlot || (hasValidSlot() ? watchMode !== 'narrow' : watchMode === 'narrow')) {
        syncObserver()
      }
      setHost(prev => (prev === node ? prev : node))
    }
    const isRelevantAncestorChange = (record) => {
      if (!watchRoot || watchRoot.contains?.(record.target)) return false
      if (!watchRoot.isConnected) return true
      for (const removed of record.removedNodes) {
        if (removed.nodeType === 1 && removed.contains?.(watchRoot)) return true
      }
      for (const added of record.addedNodes) {
        if (nodeMatchesOrContains(added, '[data-bt-flow],[data-bt-running],[data-bt-scroll]')) return true
      }
      return false
    }
    const observer = new MutationObserver((records) => {
      if (hasValidSlot()) return
      if (watchMode === 'global-subtree') {
        const selector = '[data-bt-flow],[data-bt-running]'
        let relevant = false
        let ancestorChanged = false
        for (const record of records) {
          if (record.type === 'attributes') {
            relevant = true
            if (record.attributeName === 'data-bt-scroll') ancestorChanged = true
          } else if (watchRoot && !watchRoot.contains?.(record.target)) {
            if (isRelevantAncestorChange(record)) {
              relevant = true
              ancestorChanged = true
            }
          } else if (currentHost && !currentHost.isConnected) {
            relevant = true
          } else {
            for (const added of record.addedNodes) {
              if (nodeMatchesOrContains(added, selector)) { relevant = true; break }
            }
            if (!relevant && !currentHost) {
              for (const removed of record.removedNodes) {
                if (nodeMatchesOrContains(removed, selector)) { relevant = true; break }
              }
            }
          }
          if (relevant && ancestorChanged) break
        }
        if (!relevant) return
        if (ancestorChanged) syncObserver()
      } else if (watchMode === 'narrow') {
        syncObserver()
      }
      if (!frame) frame = requestAnimationFrame(find)
    })
    find()
    return () => { cancelAnimationFrame(frame); observer.disconnect(); releaseHost() }
  }, [active])
  return host
}

// New rows slide in. The first paint of a transcript, history
// loaded above, and bulk loads arrive without motion.
function useRowEntrances(replacing) {
  const check = useRef(replacing)
  check.current = replacing
  useEffect(() => {
    const seen = new WeakSet()
    const deferred = new Set()
    const pendingAdded = new Set()
    const started = Date.now()
    let column = null
    let lastSeen = null
    let seeded = false
    let frame = 0
    let waiting = false
    const settle = (event) => {
      if (event.target !== event.currentTarget || !event.animationName.startsWith('bt-row')) return
      delete event.currentTarget.dataset.btEnter
      event.currentTarget.removeEventListener('animationend', settle)
    }
    const isAfterLastSeen = (item) => {
      if (!lastSeen || !lastSeen.isConnected || lastSeen.parentElement !== column) return false
      return Boolean(lastSeen.compareDocumentPosition(item) & 4)
    }
    // Walk backward from the tail so a 1,457-row transcript reads at most the last
    // visible row plus any trailing 0-height placeholders (never every historical row).
    const seedFromTail = (col) => {
      const trailingZero = []
      let found = null
      for (let el = col.lastElementChild; el; el = el.previousElementSibling) {
        if (!el.hasAttribute('data-bt-flow-key')) continue
        if (el.offsetHeight > 0) {
          seen.add(el)
          found = el
          break
        }
        trailingZero.push(el)
      }
      if (found) {
        lastSeen = found
        for (let i = trailingZero.length - 1; i >= 0; i -= 1) deferred.add(trailingZero[i])
        return true
      }
      // If every row is still 0px high, hold only trailing placeholders until one lays out.
      for (let i = trailingZero.length - 1; i >= 0; i -= 1) deferred.add(trailingZero[i])
      return false
    }
    const recoverLastSeen = (col) => {
      let fallback = null
      for (let el = col.lastElementChild; el; el = el.previousElementSibling) {
        if (!el.hasAttribute('data-bt-flow-key')) continue
        if (seen.has(el)) return el
        if (fallback === null && !pendingAdded.has(el) && !deferred.has(el) && el.offsetHeight > 0) {
          fallback = el
        }
      }
      if (fallback) seen.add(fallback)
      return fallback
    }
    const scan = () => {
      frame = 0
      const next = column?.isConnected ? column : document.querySelector('[data-bt-flow]')
      if (next !== column) {
        observer.disconnect()
        column = next
        lastSeen = null
        seeded = false
        deferred.clear()
        pendingAdded.clear()
        if (column) {
          waiting = false
          observer.observe(column, { childList: true })
        }
      }
      if (!column) {
        if (!waiting) {
          waiting = true
          observer.observe(document.querySelector('[data-bt-scroll]') ?? document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-bt-flow'],
          })
        }
        return
      }
      if (reducedEffects()) {
        pendingAdded.clear()
        deferred.clear()
        return
      }
      if (!seeded) {
        seeded = seedFromTail(column)
        pendingAdded.clear()
        return
      }
      if (lastSeen && (!lastSeen.isConnected || lastSeen.parentElement !== column)) {
        lastSeen = recoverLastSeen(column)
      }
      const candidates = new Set()
      for (const item of deferred) {
        if (!item.isConnected || item.parentElement !== column) { deferred.delete(item); continue }
        if (seen.has(item)) { deferred.delete(item); continue }
        candidates.add(item)
      }
      for (const item of pendingAdded) {
        if (!item.isConnected || item.parentElement !== column) continue
        // Filter by `data-bt-flow-key` inside rAF (after adapter-dsh's observer flushes)
        // so observer creation order never drops newly appended rows.
        if (!item.hasAttribute('data-bt-flow-key')) continue
        if (seen.has(item)) continue
        candidates.add(item)
      }
      pendingAdded.clear()
      if (candidates.size === 0) return
      const inGrace = Date.now() - started < 800
      if (!lastSeen || inGrace) {
        for (const item of candidates) {
          if (item.offsetHeight > 0) {
            seen.add(item)
            deferred.delete(item)
            if (!lastSeen || isAfterLastSeen(item)) lastSeen = item
          } else {
            deferred.add(item)
          }
        }
        return
      }
      const fresh = []
      for (const item of candidates) {
        // History prepended above `lastSeen` never animates and must not linger in `deferred`.
        if (!isAfterLastSeen(item)) {
          deferred.delete(item)
          seen.add(item)
          continue
        }
        if (item.offsetHeight > 0) {
          deferred.delete(item)
          fresh.push(item)
        } else {
          deferred.add(item)
        }
      }
      if (fresh.length === 0) return
      for (const item of fresh) {
        seen.add(item)
        if (!lastSeen || isAfterLastSeen(item)) lastSeen = item
      }
      if (fresh.length > 3) return
      for (const item of fresh) {
        const reply = [undefined, 'assistant-step', 'tool-call'].includes(item.dataset.btFlowKind)
        item.dataset.btEnter = reply && check.current() ? 'after-collapse' : 'new'
        item.addEventListener('animationend', settle)
      }
    }
    const observer = new MutationObserver((records) => {
      if (waiting) {
        let foundFlow = false
        for (const record of records) {
          if (record.type === 'attributes') { foundFlow = true; break }
          for (const added of record.addedNodes) {
            if (nodeMatchesOrContains(added, '[data-bt-flow]')) { foundFlow = true; break }
          }
          if (foundFlow) break
        }
        if (!foundFlow) return
      } else if (column) {
        for (const record of records) {
          for (const added of record.addedNodes) {
            if (added.nodeType === 1 && !added.classList?.contains('bt-typing')) pendingAdded.add(added)
          }
          for (const removed of record.removedNodes) {
            if (removed.nodeType !== 1) continue
            deferred.delete(removed)
            pendingAdded.delete(removed)
          }
        }
        if (seeded && pendingAdded.size === 0 && deferred.size === 0) return
      }
      if (!frame) frame = requestAnimationFrame(scan)
    })
    scan()
    return () => { cancelAnimationFrame(frame); observer.disconnect() }
  }, [])
}

// Resolve the server-side start timestamp for a running conversation so switching
// away and back continues the elapsed timer instead of resetting to client mount time.
export function serverTurnStart({ sessionId, bot, room, agentId, work }) {
  const validTime = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined)
  const direct = validTime(work?.turns?.[sessionId])
  if (direct !== undefined) return direct
  if (room !== undefined) {
    const part = currentPart(room)
    const roomTurn = validTime(work?.turns?.[part]) ?? validTime(work?.turns?.[room.id])
    if (roomTurn !== undefined) return roomTurn
    const entries = (work?.rooms?.[room.id] ?? []).filter(item => item?.switching !== true && validTime(item?.since) !== undefined)
    const active = entries.filter(item => item.tool !== 'task')
    const pool = active.length > 0 ? active : entries
    if (pool.length > 0) return Math.min(...pool.map(item => item.since))
  }
  if (bot !== undefined) {
    const part = currentPart(bot)
    const botTurn = validTime(work?.turns?.[part]) ?? validTime(work?.turns?.[bot.id])
    if (botTurn !== undefined) return botTurn
    const entry = work?.bots?.[bot.id]
    if (entry && entry.roomId === undefined && entry.switching !== true) {
      const since = validTime(entry.since)
      if (since !== undefined) return since
    }
  }
  if (agentId !== undefined) {
    const since = validTime(work?.agents?.[agentId]?.since)
    if (since !== undefined) return since
  }
  return undefined
}

export function serverSteeredAt({ sessionId, bot, room, work }) {
  const validTime = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined)
  const direct = validTime(work?.steered?.[sessionId])
  if (direct !== undefined) return direct
  if (room !== undefined) return validTime(work?.steered?.[currentPart(room)]) ?? validTime(work?.steered?.[room.id])
  if (bot !== undefined) return validTime(work?.steered?.[currentPart(bot)]) ?? validTime(work?.steered?.[bot.id])
  return undefined
}

export function ActivityIndicator({ sessionId, away = false, useRoster, useSessionStatus, useLive, useWork, actions }) {
  const roster = useRoster(value => value)
  const bot = roster.byId[sessionId]
  const room = roster.roomsById[sessionId]
  const agentId = !bot && !room ? roster.agentOf?.[sessionId] : undefined
  const running = useSessionStatus(map => map.get(sessionId)?.running === true)
  const turnAt = useWork?.(work => serverTurnStart({ sessionId, bot, room, agentId, work }))
  // Until the host reports the turn's start, the clock counts from when this window
  // saw the run begin.
  const runAt = useRef(0)
  if (!running) runAt.current = 0
  else if (runAt.current === 0) runAt.current = Date.now()
  const steeredAt = useWork?.(work => serverSteeredAt({ sessionId, bot, room, work }))
  const inputAt = running ? freshInputAt(undefined, steeredAt) : 0
  // The one switch the row names: a working-folder move jumps the chat to a fresh
  // part while a turn is not running, so without it the conversation just empties.
  const moveAt = useWork?.((work) => {
    const entry = bot !== undefined ? work.bots?.[bot.id]
      : room !== undefined ? work.rooms?.[room.id]?.find(item => item.self === true) : undefined
    return entry?.switching === true && entry.folder === true && entry.roomId === undefined ? entry.since : 0
  }) ?? 0
  // Pre-turn DM capability preparation (cold MCP startup before message injection):
  // surfaces immediately even while `uiSession.sessionStatus.running` is still false.
  const dmPrepKey = useWork?.((work) => {
    const entry = bot !== undefined ? dmPreparingOf(work, bot.id) : undefined
    if (!entry) return ''
    const since = typeof entry.since === 'number' && Number.isFinite(entry.since) && entry.since > 0 ? entry.since : 0
    const note = typeof entry.note === 'string' ? entry.note : ''
    return JSON.stringify({ since, note })
  }) ?? ''
  const dmPrep = useMemo(() => (dmPrepKey ? JSON.parse(dmPrepKey) : null), [dmPrepKey])
  const preparing = dmPrep !== null
  const localWorkKey = useWork?.((work) => {
    if (!running || bot === undefined) return ''
    const entry = work.bots?.[bot.id]
    if (!entry || entry.switching === true || entry.roomId !== undefined) return ''
    if (entry.tool !== 'read' && entry.tool !== 'cli') return ''
    return JSON.stringify({ tool: entry.tool, note: entry.note ?? '' })
  }) ?? ''
  const localSeen = useRef({ key: '', at: 0 })
  if (localSeen.current.key !== localWorkKey) {
    localSeen.current = { key: localWorkKey, at: localWorkKey ? Date.now() : 0 }
  }
  const localNote = useMemo(() => {
    if (!localWorkKey) return null
    const parsed = JSON.parse(localWorkKey)
    return localActivityNote(parsed.note, parsed.tool)
  }, [localWorkKey])
  const waitingLocal = localNote?.waiting === true
  const liveKey = useLive((state) => {
    const bucket = state[sessionId]
    if (!bucket) return '{}'
    if (waitingLocal) return JSON.stringify(bucket)
    // Outside local-agent subagent wait, `len` is unused — ignore growing char counts
    // so streaming tokens do not trigger 60 extra React commits/sec in ActivityIndicator.
    const compact = {}
    for (const key of Object.keys(bucket)) {
      const entry = bucket[key]
      compact[key] = entry?.text ? { text: true } : entry
    }
    return JSON.stringify(compact)
  })
  const entries = useMemo(() => Object.values(JSON.parse(liveKey)), [liveKey])
  const textEntries = entries.filter(entry => entry.text)
  const streaming = textEntries.length > 0
  const textProgressKey = textEntries.map(entry => `${entry.at ?? 0}:${entry.len ?? 0}`).join('|')
  const [pausedKey, setPausedKey] = useState(null)
  const waitKey = running && streaming && waitingLocal ? `${sessionId}:${textProgressKey}` : null
  const streamPaused = waitKey !== null && pausedKey === waitKey
  useEffect(() => {
    if (waitKey === null) return undefined
    const timer = setTimeout(() => setPausedKey(waitKey), STREAM_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [waitKey])
  const tools = entries.filter(entry => !entry.text).sort((a, b) => a.at - b.at)
  // Group chats show who is typing on their own while members speak.
  const relaying = tools.some(entry => entry.relay)
  const selected = pickActivity({ tools, localNote, localAt: localSeen.current.at, streaming, streamPaused })
  const fgVisible = rowVisible({ running, preparing, streaming, tools: selected ? [selected] : [], relaying, bot, room })
  const visible = moveAt !== 0 || fgVisible
  const prepLabel = preparing ? workPhrase({ tool: 'capabilities', ...(dmPrep.note ? { note: dmPrep.note } : {}) }) : ''
  const want = !visible ? null
    : moveAt !== 0 ? { mode: 'move', key: 'move', label: t('Switching working folder'), state: 'thinking' }
      : preparing
        ? { mode: 'prepare', key: `prepare:${prepLabel}`, label: prepLabel, state: 'working' }
        : inputAt > (selected?.at ?? 0)
          ? { mode: 'fg', key: `input:${inputAt}`, pool: PHRASES.thinking, state: 'thinking' }
          : selected
            ? { mode: 'fg', key: selected.label ? `${selected.source}:${selected.label}` : `${selected.source}:working`, label: selected.label, pool: PHRASES.working, state: selected.state ?? 'working' }
            : { mode: 'fg', key: 'thinking', pool: PHRASES.thinking, state: 'thinking' }
  const [shown, setShown] = useState(null)
  const wantKey = want?.key ?? null
  const markState = useRef('thinking')
  if (want) markState.current = want.state
  useEffect(() => {
    if (wantKey === null || shown?.key === wantKey) return undefined
    const make = () => setShown({ key: wantKey, mode: want.mode, text: want.label ?? drawPhrase(want.pool), bg: want.bg ?? null, at: Date.now() })
    // Mode switches (FG <-> BG / folder move / capability preparation) and live status
    // updates apply immediately so the text stays in sync with the avatar and clock.
    const immediate = !shown || shown.mode !== want.mode || want.mode === 'bg' || want.mode === 'prepare'
    const wait = immediate ? 0 : shown.at + PHRASE_HOLD_MS - Date.now()
    if (wait <= 0) { make(); return undefined }
    const timer = setTimeout(make, wait)
    return () => clearTimeout(timer)
  }, [wantKey, shown])
  const [phase, setPhase] = useState(null)
  const endedAt = useRef(0)
  const shift = useRef(null)
  const leaving = useRef(false)
  leaving.current = phase !== null && !visible
  useEffect(() => {
    if (away) { setPhase(null); return undefined }
    if (visible) { setPhase('in'); return undefined }
    setPhase(current => (current === 'in' ? 'out' : current))
    const timer = setTimeout(() => {
      shift.current = document.querySelector('[data-bt-scroll]')?.scrollTop ?? null
      setPhase(current => (current === 'out' ? null : current))
    }, reducedMotion() ? 0 : 140)
    return () => clearTimeout(timer)
  }, [away, visible])
  // Removing the row at a pinned tail moves the transcript down; a tail
  // shift eases that collapse instead of jumping.
  useLayoutEffect(() => {
    if (phase !== null) return
    endedAt.current = Date.now()
    setShown(null)
    const before = shift.current
    shift.current = null
    const scroller = document.querySelector('[data-bt-scroll]')
    // The app eases every change at the tail itself.
    if (before === null || !scroller || scroller.dataset?.tailEase !== undefined || reducedMotion()) return
    const delta = before - scroller.scrollTop
    if (delta > 0) scroller.querySelector('[data-bt-flow]')?.animate([{ transform: `translateY(${-delta}px)` }, { transform: 'none' }], { duration: 140, easing: 'cubic-bezier(.23,1,.32,1)' })
  }, [phase])
  // Cancelled tools never report a result, so their notes end with the run.
  useEffect(() => { if (!running) actions.clearLive(sessionId) }, [running, sessionId])
  // Only rows that take the activity row's place grow out of it.
  useRowEntrances(() => leaving.current || Date.now() - endedAt.current < 300)
  const host = useRunningHost(!away && (running || moveAt !== 0 || preparing || phase !== null))
  if (!host || phase === null || !shown) return null
  const exiting = phase === 'out'
  const elapsedAt = moveAt !== 0 ? moveAt : preparing ? (dmPrep.since || turnAt || runAt.current) : Math.max(turnAt ?? runAt.current, inputAt)
  const textContent = [
    h('span', { key: `${shown.key}:${shown.at}`, className: 'bt-typing-label' }, h(Shimmer, null, `${shown.text}…`)),
    elapsedAt > 0 ? h(Elapsed, { key: 'time', at: elapsedAt, className: 'bt-typing-time' }) : null,
  ]
  return createPortal(h('div', {
    className: 'bt-typing',
    'data-exiting': exiting ? '' : undefined,
  },
    h('span', { className: 'bt-typing-mark', 'aria-hidden': true },
      bot ? h(BotMark, { bot, size: 28, state: markState.current, live: true, pokeable: true }) : h(RoomAvatar, { room, roster, size: 28 })),
    h('span', { className: 'bt-typing-text', 'aria-hidden': true }, ...textContent)), host)
}
