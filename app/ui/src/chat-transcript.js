import { createElement as h, Fragment, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { ChatRows, Shimmer } from '../../../ds-bot/src/client/cells.js'
import { isHiddenTurn } from '../../../ds-bot/src/client/text.js'
import { retryShownForFailure } from '../../../ds-bot/src/client/turn-error.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ArrowDownIcon } from '../../../ds-bot/src/client/icons.js'
import { useRosterPick } from '../../../ds-bot/src/client/memo.js'
import { findMessageRow, highlightMessage, messageJumpStep } from '../../../ds-bot/src/client/message-jump.js'
import { noteScrollTop, reducedMotion } from '../../../ds-bot/src/client/motion.js'
import { pageBefore, writingBlocks } from '../../../ds-bot/src/client/session-log.js'
import { mentionableBots } from '../../../ds-bot/src/client/user-message.js'
import { AgentEmptyHero } from './classic-sidebar.js'
import { EMPTY_AUTO_FILL_PAGE_SIZE, SessionTranscript, UserAttachments, baseTurnTailKey, rowSessionOf, useSessionFollow } from './session-chat.js'
import { hasUserInputTurn, isBareHandoffTurn, resolvePendingInboxUsers } from './session-transcript.js'
import { resolveSubagentCatalog } from './subagent-job-tool-views.js'
import { SubagentLineageBar } from './subagent-viewer.js'
import { useTailEase } from './use-tail-ease.js'
import { UserMessageText } from './user-text.js'

// The chat follows its end while the user is this close to it.
const FOLLOW_PX = 80
// Window after a pointer/keyboard interaction inside the transcript flow during which
// column-only resizes (expanding/collapsing cards, tools, long messages, chart tables)
// keep the clicked control anchored instead of pinning the tail.
const LOCAL_INTERACT_MS = 600
const DISCLOSURE_TARGET_SELECTOR = [
  '.bt-q-fold',
  '.bt-q-settled[data-expandable]:not([data-open])',
  '.dsb-tool-head',
  '.dsb-tool-fold',
  '.dsb-turn-proc-head',
  '.dsb-compaction-pill:not([data-static])',
  '.dsb-json-toggle',
  '.bt-more',
  '.bt-learning-more',
  'summary',
  '[aria-expanded]:not([aria-haspopup]):not(.bt-tool)',
].join(',')
const INTERACTIVE_FLOW_SELECTOR = `${DISCLOSURE_TARGET_SELECTOR},button,a,input,select,textarea,label,[role="button"],[role="tab"],[role="switch"],[role="checkbox"],[role="radio"]`
const MAX_JUMP_PAGES = 20
export const MAX_AUTO_FILL_PAGES = 8
const MAX_RESTORE_PAGES = 20
// Cross-part anchors may need to catch up a current segment's paged tail before
// EarlierParts mounts; bound that catch-up separately from the restore budget.
const MAX_CROSS_PART_CATCHUP_PAGES = 80
const MAX_ANCHOR_POSITION_ATTEMPTS = 20
const MAX_SCROLL_CACHE = 100
const scrollPositionCache = new Map()

function rememberScrollPosition(key, entry) {
  if (!key) return
  if (scrollPositionCache.has(key)) scrollPositionCache.delete(key)
  scrollPositionCache.set(key, entry)
  if (scrollPositionCache.size > MAX_SCROLL_CACHE) {
    const oldest = scrollPositionCache.keys().next().value
    if (oldest !== undefined) scrollPositionCache.delete(oldest)
  }
}

export function getCachedScrollPosition(key) {
  return key ? (scrollPositionCache.get(key) ?? null) : null
}

export function clearScrollPositionCache() {
  scrollPositionCache.clear()
}

const scrollEnd = node => Math.max(0, node.scrollHeight - node.clientHeight)
const readComposerInset = (cs) => {
  const inset = Number.parseFloat(cs?.getPropertyValue?.('--bt-composer-inset'))
  if (Number.isFinite(inset) && inset >= 0) return inset
  const legacy = Number.parseFloat(cs?.getPropertyValue?.('--bt-composer-h'))
  return Number.isFinite(legacy) && legacy >= 0 ? legacy : 88
}

const anchorSessionOf = anchor => (
  anchor?.kind === 'msg' ? anchor.session : (anchor?.rowSession ?? anchor?.msgSession)
)

const rowSessionWithDescendant = el => rowSessionOf(el, true)

function normalizeScrollAnchor(value) {
  if (!value || typeof value !== 'object') return null
  if (value.kind !== 'vrow' && value.kind !== 'msg') return null
  if (typeof value.key !== 'string' || value.key === '') return null
  if (!Number.isFinite(value.offset)) return null
  const out = { kind: value.kind, key: value.key, offset: value.offset }
  if (value.kind === 'vrow') {
    if (typeof value.rowSession === 'string' && value.rowSession !== '') out.rowSession = value.rowSession
    if (typeof value.msgKey === 'string' && value.msgKey !== '') out.msgKey = value.msgKey
    if (typeof value.msgSession === 'string' && value.msgSession !== '') out.msgSession = value.msgSession
    if (Number.isFinite(value.msgOffset)) out.msgOffset = value.msgOffset
  } else if (typeof value.session === 'string' && value.session !== '') {
    out.session = value.session
  }
  return out
}

// Capture the first readable row/element at the viewport top as a compact, pageable
// anchor. Virtual rows use their stable row key; non-virtual rows fall back to the
// message anchor (with its session id to prevent cross-part event:N collisions).
export function captureScrollAnchor(node) {
  if (!node || typeof node.getBoundingClientRect !== 'function') return null
  const flow = node.querySelector?.('[data-bt-flow]')
  if (!flow || typeof flow.querySelectorAll !== 'function') return null
  const scrollerRect = node.getBoundingClientRect()
  const top = scrollerRect.top
  const bottom = scrollerRect.bottom
  let firstVisible = null
  let firstBelow = null
  let last = null
  for (const el of flow.querySelectorAll('[data-bt-vrow], [data-bt-message-id], [data-bt-row-key]')) {
    const isVrow = el.getAttribute('data-bt-vrow') !== null
    // An inline virtualized `part-start` row wraps the entire `EarlierParts` feed;
    // step inside it so we anchor on the visible earlier message instead of the wrapper.
    if (isVrow && el.querySelector?.('.bt-earlier')) continue
    if (!isVrow) {
      const parentVrow = el.closest?.('[data-bt-vrow]')
      if (parentVrow && !parentVrow.querySelector?.('.bt-earlier')) continue
      if (el.parentElement?.closest?.('[data-bt-row-key]')) continue
    }
    const rect = el.getBoundingClientRect()
    if (!(rect.height > 0)) continue
    const entry = { el, rect }
    last = entry
    if (rect.bottom > top && rect.top < bottom) {
      firstVisible = entry
      break
    }
    if (firstBelow === null && rect.top >= top) firstBelow = entry
  }
  const picked = firstVisible ?? firstBelow ?? last
  if (!picked) return null
  const virtual = picked.el.hasAttribute('data-bt-vrow')
  const hasMessageId = !virtual && picked.el.hasAttribute('data-bt-message-id')
  const hasRowKey = !virtual && !hasMessageId && picked.el.hasAttribute('data-bt-row-key')
  const key = virtual
    ? picked.el.getAttribute('data-bt-vrow')
    : (hasMessageId ? picked.el.getAttribute('data-bt-message-id') : picked.el.getAttribute('data-bt-row-key'))
  if (!key) return null
  if (virtual || hasRowKey) {
    const msgEl = picked.el.hasAttribute('data-bt-message-id')
      ? picked.el
      : picked.el.querySelector?.('[data-bt-message-id]')
    const msgKey = msgEl?.getAttribute?.('data-bt-message-id') || undefined
    const msgSession = msgEl?.getAttribute?.('data-bt-message-session') || undefined
    const rowSession = rowSessionWithDescendant(picked.el) || msgSession
    const out = { kind: 'vrow', key, offset: picked.rect.top - top }
    if (rowSession) out.rowSession = rowSession
    if (msgKey) out.msgKey = msgKey
    if (msgSession) out.msgSession = msgSession
    if (virtual && msgEl && msgEl !== picked.el && typeof msgEl.getBoundingClientRect === 'function') {
      const msgRect = msgEl.getBoundingClientRect()
      if (msgRect.height > 0) {
        const msgOffset = msgRect.top - top
        if (Math.abs(msgOffset - out.offset) > 0.5) out.msgOffset = msgOffset
      }
    }
    return out
  }
  const session = picked.el.getAttribute?.('data-bt-message-session') || undefined
  return session
    ? { kind: 'msg', key, session, offset: picked.rect.top - top }
    : { kind: 'msg', key, offset: picked.rect.top - top }
}

export function findAnchorElement(root, anchor) {
  if (!root || !anchor || typeof root.querySelectorAll !== 'function') return null
  const matchesRowSession = (el) => {
    if (anchor.rowSession) {
      const curRowSession = rowSessionWithDescendant(el)
      if (curRowSession) return curRowSession === anchor.rowSession
      const msgEl = el.hasAttribute('data-bt-message-id') ? el : el.querySelector?.('[data-bt-message-id]')
      const curMsgSession = msgEl?.getAttribute?.('data-bt-message-session')
      return curMsgSession === anchor.rowSession
    }
    if (anchor.msgSession) {
      const msgEl = el.hasAttribute('data-bt-message-id') ? el : el.querySelector?.('[data-bt-message-id]')
      const curSession = msgEl?.getAttribute?.('data-bt-message-session')
      if (curSession && curSession !== anchor.msgSession) return false
    }
    return true
  }
  const attr = anchor.kind === 'vrow' ? 'data-bt-vrow' : 'data-bt-message-id'
  const baseKey = anchor.kind === 'vrow' ? baseTurnTailKey(anchor.key) : anchor.key
  // When a turn-tail anchor specifically targets `:btw` or `:learning`, match the exact
  // `[data-bt-row-key]` child before falling back to the enclosing `[data-bt-vrow="turn-tail:N"]`
  // wrapper so a Learning card below a BTW card keeps its exact scroll offset.
  if (anchor.kind === 'vrow' && baseKey !== anchor.key) {
    const exactRows = root.querySelectorAll('[data-bt-row-key]')
    for (let i = 0; i < exactRows.length; i += 1) {
      const el = exactRows[i]
      if (el.getAttribute('data-bt-row-key') !== anchor.key) continue
      if (!matchesRowSession(el)) continue
      const parentVrow = el.closest?.('[data-bt-vrow]')
      if (parentVrow && !parentVrow.querySelector?.('.bt-earlier')
        && typeof parentVrow.getBoundingClientRect === 'function'
        && !(parentVrow.getBoundingClientRect().height > 0)) continue
      if (typeof el.getBoundingClientRect !== 'function' || el.getBoundingClientRect().height > 0) return el
    }
  }
  const elements = root.querySelectorAll(`[${attr}]`)
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i]
    const elKey = el.getAttribute(attr)
    if (elKey !== anchor.key && !(anchor.kind === 'vrow' && elKey === baseKey)) continue
    if (anchor.kind === 'msg' && anchor.session && el.getAttribute('data-bt-message-session') !== anchor.session) continue
    if (anchor.kind === 'vrow' && !matchesRowSession(el)) continue
    if (typeof el.getBoundingClientRect !== 'function' || el.getBoundingClientRect().height > 0) return el
  }
  // Fallback for `kind: 'vrow'` anchors not found in `[data-bt-vrow]`:
  // - When non-virtualized (`elements.length === 0`, e.g. evicted >250-event DM reloading
  //   a <=48-row opening tail), match committed rows by `data-bt-row-key` or `msgKey`.
  // - When virtualized (`elements.length > 0`), still match live non-message rows and
  //   `EarlierParts` rows rendered outside regular committed `[data-bt-vrow]` wrappers
  //   (skipping non-earlier `[data-bt-vrow]` subtrees so zero-height committed rows are never bypassed).
  if (anchor.kind === 'vrow') {
    const rowElements = root.querySelectorAll('[data-bt-row-key]')
    for (let i = 0; i < rowElements.length; i += 1) {
      const el = rowElements[i]
      const elKey = el.getAttribute('data-bt-row-key')
      if (elKey !== anchor.key && baseTurnTailKey(elKey) !== anchor.key) continue
      if (elements.length > 0) {
        const parentVrow = el.closest?.('[data-bt-vrow]')
        if (parentVrow && !parentVrow.querySelector?.('.bt-earlier')) continue
      }
      if (!matchesRowSession(el)) continue
      if (typeof el.getBoundingClientRect !== 'function' || el.getBoundingClientRect().height > 0) return el
    }
    if (elements.length === 0 && anchor.msgKey) {
      const expectedMsgSession = anchor.msgSession || anchor.rowSession
      const msgElements = root.querySelectorAll('[data-bt-message-id]')
      for (let i = 0; i < msgElements.length; i += 1) {
        const el = msgElements[i]
        if (el.getAttribute('data-bt-message-id') !== anchor.msgKey) continue
        if (expectedMsgSession && el.getAttribute('data-bt-message-session') !== expectedMsgSession) continue
        if (typeof el.getBoundingClientRect !== 'function' || el.getBoundingClientRect().height > 0) return el
      }
    }
  }
  return null
}

function anchorOffsetForElement(el, anchor) {
  if (
    anchor?.kind === 'vrow'
    && el
    && !el.hasAttribute?.('data-bt-vrow')
    && anchor.msgKey
    && el.getAttribute?.('data-bt-message-id') === anchor.msgKey
    && Number.isFinite(anchor.msgOffset)
  ) {
    return anchor.msgOffset
  }
  return anchor?.offset
}

function isAnchorVisibleInViewport(node, anchor, checkSavedOffset = false) {
  if (!node || !anchor || typeof node.getBoundingClientRect !== 'function') return false
  const el = findAnchorElement(node, anchor)
  if (!el || typeof el.getBoundingClientRect !== 'function') return false
  const sr = node.getBoundingClientRect()
  const rect = el.getBoundingClientRect()
  const bottom = Number.isFinite(sr.bottom) ? sr.bottom : sr.top + (node.clientHeight || 0)
  if (!(rect.height > 0 && rect.bottom > sr.top && rect.top < bottom)) return false
  if (checkSavedOffset) {
    const savedOffset = anchorOffsetForElement(el, anchor)
    if (!Number.isFinite(savedOffset)) return false
    const viewHeight = node.clientHeight > 0 ? node.clientHeight : (bottom - sr.top)
    // Reject stale `firstBelow` offsets (>= viewport height) and stale `last` offsets
    // strictly above the viewport (savedOffset + rect.height <= 0), while keeping valid
    // tall rows spanning across the top edge (savedOffset < 0 && savedOffset + rect.height > 0).
    if (viewHeight > 0 && savedOffset >= viewHeight) return false
    if (savedOffset + rect.height <= 0) return false
  }
  return true
}

const EMPTY_OBJ = {}
const EMPTY_WORK = { bots: {}, approvals: [] }
const EMPTY_SESSIONS = { ids: [], byId: {} }
const NO_OBJ_HOOK = selector => selector(EMPTY_OBJ)
const NO_WORK_HOOK = selector => selector(EMPTY_WORK)
const NO_SESSIONS_HOOK = selector => selector(EMPTY_SESSIONS)
const MemoChatRows = memo(ChatRows)

function watchMessageCenter(node, row, onStop) {
  if (typeof ResizeObserver !== 'function') return undefined
  const column = row.closest('.dsb-column')
  if (!column) return undefined
  const observer = new ResizeObserver(() => {
    const rect = row.getBoundingClientRect()
    const center = node.getBoundingClientRect().top + node.clientHeight / 2
    if (Math.abs(rect.top + rect.height / 2 - center) > 1) {
      row.scrollIntoView({ block: 'center', behavior: 'instant' })
    }
  })
  let watching = true
  const stop = () => {
    if (!watching) return
    watching = false
    observer.disconnect()
    node.removeEventListener('pointerdown', stop)
    node.removeEventListener('wheel', stop)
    node.ownerDocument.removeEventListener('keydown', stop, true)
    onStop()
  }
  node.addEventListener('pointerdown', stop)
  node.addEventListener('wheel', stop, { passive: true })
  node.ownerDocument.addEventListener('keydown', stop, true)
  observer.observe(column)
  observer.observe(row)
  observer.observe(node)
  return stop
}

const itemIdKey = item => (item?.id !== undefined && item?.id !== null
  ? `${item.sessionId ?? ''}:${item.id}`
  : null)

const roomCursorKey = (cursor) => {
  if (!cursor) return null
  if (typeof cursor !== 'object') return String(cursor)
  if (Number.isInteger(cursor.part)) {
    return `${cursor.part}:${Number.isInteger(cursor.beforeSeq) ? cursor.beforeSeq : 'start'}`
  }
  try { return JSON.stringify(cursor) } catch { return null }
}

// Prepends earlier room rows without duplicating items already present in the transcript.
export function prependRoomItems(currentItems, earlierItems) {
  if (!Array.isArray(earlierItems) || earlierItems.length === 0) return currentItems
  if (!Array.isArray(currentItems) || currentItems.length === 0) return earlierItems
  const existing = new Set()
  for (const item of currentItems) {
    const key = itemIdKey(item)
    if (key !== null) existing.add(key)
  }
  const unique = earlierItems.filter((item) => {
    const key = itemIdKey(item)
    return key === null || !existing.has(key)
  })
  return unique.length === 0 ? currentItems : [...unique, ...currentItems]
}

// Decides whether an open transcript following the tail should automatically fetch an
// earlier page: triggers when visible content is empty or fails to fill the viewport
// (so the user cannot scroll up to activate the top IntersectionObserver), bounded by
// `maxPages` and cursor deduplication so runaway scans pause cleanly at `Load earlier`.
export function shouldAutoFillEarlier({
  messageJump = false,
  canAutoLoadEarlier = false,
  deferringHead = false,
  following = true,
  isEmpty = false,
  scroller = null,
  cursorKey = null,
  fillCount = 0,
  tried = null,
  maxPages = MAX_AUTO_FILL_PAGES,
}) {
  if (messageJump || !canAutoLoadEarlier || deferringHead || !following) return false
  if (cursorKey === null || fillCount >= maxPages) return false
  if (tried && tried.has(cursorKey)) return false
  if (isEmpty) return true
  const clientHeight = scroller?.clientHeight
  if (!Number.isFinite(clientHeight) || clientHeight <= 0) return false
  return (scroller?.scrollHeight ?? 0) <= clientHeight + 1
}

// Identity match for merging incremental room pages (`itemsEqual` compares rendered content).
const sameRoomItemIdentity = (a, b) => (a.id !== undefined && b.id !== undefined
  ? a.id === b.id && (a.sessionId ?? null) === (b.sessionId ?? null) && a.kind === b.kind && (a.time ?? null) === (b.time ?? null)
  : a.kind === b.kind && (a.sessionId ?? null) === (b.sessionId ?? null) && a.time === b.time && a.text === b.text)

// `room-chat` speaks the mobile API contract (kind: 'bot' with botId/name/color,
// kind: 'event' with event: 'done'|'failed'|'schedule'|...). `ChatRows` expects
// group rows as 'post' and 'relay' so members stay distinct and round events render
// with RelayEvent instead of falling into the 1:1 'Message from a Bot' row.
export function adaptRoomItem(item) {
  if (!item || typeof item !== 'object') return item
  const seg = item.sessionId !== undefined ? { sessionId: item.sessionId } : {}
  if (item.kind === 'bot') {
    return {
      ...seg,
      id: item.id,
      kind: 'post',
      seq: item.id,
      ...(item.messageId ? { messageId: item.messageId } : {}),
      ...(Number.isInteger(item.turn) ? { turn: item.turn } : {}),
      botId: item.botId,
      name: item.name,
      color: item.color,
      text: item.text,
      ...(item.mentionRefs === undefined ? {} : { mentionRefs: item.mentionRefs }),
      time: item.time,
      ...(Number.isFinite(item.duration) ? { duration: item.duration } : {}),
      ...(item.changes ? { changes: item.changes } : {}),
      ...(item.claims && typeof item.claims === 'object' && !Array.isArray(item.claims)
        && (item.claims.inProgress === true || (Array.isArray(item.claims.missingFiles) && item.claims.missingFiles.length > 0))
        ? { claims: item.claims } : {}),
      ...(Array.isArray(item.files) && item.files.length > 0 ? { presented: item.files } : {}),
      ...(item.whole?.file ? {
        file: item.whole.file,
        length: item.whole.length,
        ...(Number.isFinite(item.whole.displayLength) ? { displayLength: item.whole.displayLength } : {}),
        ...(item.whole.mentionRefs === undefined ? {} : { wholePostMentionRefs: item.whole.mentionRefs }),
      } : {}),
    }
  }
  if (item.kind === 'event') {
    return {
      ...seg,
      id: item.id,
      kind: 'relay',
      time: item.time,
      reply: {
        kind: item.event,
        botId: item.botId,
        name: item.name,
        color: item.color,
        text: item.text,
        code: item.code,
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.requestId ? { requestId: item.requestId } : {}),
        time: item.time,
      },
    }
  }
  if (item.kind === 'user' && item.seq === undefined && typeof item.id === 'string' && /^\d+$/.test(item.id)) {
    const seq = Number.parseInt(item.id, 10)
    if (Number.isSafeInteger(seq)) return { ...item, seq }
  }
  return item
}

export const adaptRoomItems = items => (Array.isArray(items) ? items.map(adaptRoomItem) : [])

// Structural equality with cycle protection (`seen` allocated lazily on nested objects).
function valuesEqual(a, b, seen) {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const visited = seen ?? new WeakMap()
  let pairs = visited.get(a)
  if (pairs) {
    if (pairs.has(b)) return true
    pairs.add(b)
  } else {
    visited.set(a, new Set([b]))
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!valuesEqual(a[i], b[i], visited)) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !valuesEqual(a[key], b[key], visited)) return false
  }
  return true
}

const itemsEqual = (a, b) => a === b || (sameRoomItemIdentity(a, b) && valuesEqual(a, b))

// Appends incremental room delta items while preserving exact object references of
// unchanged existing rows so memoized `ChatRows` entries skip re-rendering.
export function mergeIncrementalItems(currentItems, deltaItems) {
  if (!Array.isArray(deltaItems) || deltaItems.length === 0) return currentItems
  if (!Array.isArray(currentItems) || currentItems.length === 0) return deltaItems
  const byId = new Map()
  for (let i = 0; i < currentItems.length; i += 1) {
    const key = itemIdKey(currentItems[i])
    if (key !== null) byId.set(key, i)
  }
  let next = null
  for (const incoming of deltaItems) {
    const key = itemIdKey(incoming)
    const existingIdx = key !== null ? byId.get(key) : undefined
    if (existingIdx !== undefined) {
      const cur = (next ?? currentItems)[existingIdx]
      if (itemsEqual(cur, incoming)) continue
      if (next === null) next = currentItems.slice()
      next[existingIdx] = incoming
    } else {
      if (next === null) next = currentItems.slice()
      if (key !== null) byId.set(key, next.length)
      next.push(incoming)
    }
  }
  return next ?? currentItems
}

// Merges a refreshed newest page onto already-loaded history without discarding
// earlier pages, rewinding the cursor, or churning unchanged row object references.
export function mergeLatestPage(currentItems, currentCursor, nextItems, nextCursor, { emptyScanCheckpoint = false } = {}) {
  if (currentItems.length === 0) return { items: nextItems, cursor: nextCursor }
  if (nextItems.length === 0) {
    // A freshly rolled-over empty new part (`cursor: { part: N - 1 }` with no `beforeSeq`
    // and without hitting the empty-scan budget) keeps already-displayed earlier-part history
    // on screen until messages arrive in it. Any empty-scan checkpoint (intra-part `beforeSeq`
    // or cross-part `emptyScanCheckpoint`) returns the host's resumable cursor so auto-fill /
    // `Load earlier` can recover sandwiched newer messages in order.
    if (!emptyScanCheckpoint && nextCursor && nextCursor.beforeSeq === undefined && Number.isInteger(nextCursor.part)) {
      return { items: currentItems, cursor: currentCursor }
    }
    return { items: [], cursor: nextCursor }
  }
  const existingById = new Map()
  for (const item of currentItems) {
    const key = itemIdKey(item)
    if (key !== null) existingById.set(key, item)
  }
  const stableNext = nextItems.map((item) => {
    const key = itemIdKey(item)
    const prev = key !== null ? existingById.get(key) : undefined
    return prev && itemsEqual(prev, item) ? prev : item
  })
  let cut = -1
  for (const next of stableNext) {
    for (let i = currentItems.length - 1; i >= 0; i -= 1) {
      if (sameRoomItemIdentity(currentItems[i], next)) { cut = i; break }
    }
    if (cut !== -1) break
  }
  if (cut > 0) {
    const merged = [...currentItems.slice(0, cut), ...stableNext]
    const identical = merged.length === currentItems.length && merged.every((item, idx) => item === currentItems[idx])
    return { items: identical ? currentItems : merged, cursor: currentCursor }
  }
  if (cut === 0) {
    const identical = stableNext.length === currentItems.length && stableNext.every((item, idx) => item === currentItems[idx])
    return { items: identical ? currentItems : stableNext, cursor: nextCursor }
  }
  if (nextCursor && nextCursor.beforeSeq === undefined && Number.isInteger(nextCursor.part)) {
    return { items: [...currentItems, ...stableNext], cursor: currentCursor }
  }
  return { items: stableNext, cursor: nextCursor }
}

const userItemKey = item => (item.id !== undefined
  ? `id:${item.sessionId ?? ''}:${item.id}`
  : `t:${item.sessionId ?? ''}:${item.time ?? ''}:${item.text}`)

const MAX_ROOM_CHAT_CACHE = 8
const MAX_CACHED_ROOM_ITEMS = 250
const ROOM_TAIL_MOUNT_SIZE = 16
const ROOM_TAIL_HYDRATE_BATCH = 16
const ROOM_TAIL_MOUNT_THRESHOLD = 24
const feedRoomChatCaches = new WeakMap()

function getRoomChatCache(feed, fallbackRef) {
  if (feed && typeof feed === 'object') {
    let cache = feedRoomChatCaches.get(feed)
    if (!cache) {
      cache = new Map()
      feedRoomChatCaches.set(feed, cache)
    }
    return cache
  }
  if (!fallbackRef || !(fallbackRef.current instanceof Map)) {
    const map = new Map()
    if (fallbackRef) fallbackRef.current = map
    return map
  }
  return fallbackRef.current
}

function readCachedRoomChat(cache, roomId) {
  if (!cache || !roomId || !cache.has(roomId)) return null
  const entry = cache.get(roomId)
  cache.delete(roomId)
  cache.set(roomId, entry)
  return entry
}

function writeCachedRoomChat(cache, roomId, entry) {
  if (!cache || !roomId || !Array.isArray(entry?.view?.items) || entry.view.items.length === 0) return
  if (entry.view.items.length > MAX_CACHED_ROOM_ITEMS) {
    cache.delete(roomId)
    return
  }
  if (cache.has(roomId)) cache.delete(roomId)
  cache.set(roomId, entry)
  if (cache.size > MAX_ROOM_CHAT_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

const EMPTY_PENDING_INBOX = Object.freeze([])

function samePendingInboxList(a, b) {
  const listA = Array.isArray(a) ? a : EMPTY_PENDING_INBOX
  const listB = Array.isArray(b) ? b : EMPTY_PENDING_INBOX
  if (listA === listB) return true
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i += 1) {
    if (!itemsEqual(listA[i], listB[i])) return false
  }
  return true
}

function reduceLatestRoomView(current, { pageSessionId, pagePartSessionId, pageItems, pagePendingInbox = EMPTY_PENDING_INBOX, pageCursor, isIncremental, refresh, emptyScanCheckpoint = false }) {
  const curEpoch = current.windowEpoch ?? 0
  const nextPendingInbox = samePendingInboxList(current.pendingInbox, pagePendingInbox)
    ? (current.pendingInbox ?? EMPTY_PENDING_INBOX)
    : (pagePendingInbox.length > 0 ? pagePendingInbox : EMPTY_PENDING_INBOX)
  if (isIncremental) {
    if (
      current.sessionId === pageSessionId
      && (pagePartSessionId === null || current.partSessionId === pagePartSessionId)
    ) {
      const nextItems = mergeIncrementalItems(current.items, pageItems)
      const nextEmptyTailKey = pageItems.length > 0 ? null : (current.emptyTailKey ?? null)
      if (nextItems === current.items && nextPendingInbox === (current.pendingInbox ?? EMPTY_PENDING_INBOX) && nextEmptyTailKey === (current.emptyTailKey ?? null) && !current.loading && !current.failed) return current
      return { ...current, items: nextItems, pendingInbox: nextPendingInbox, emptyTailKey: nextEmptyTailKey, loading: false, failed: false, refreshFailed: false }
    }
    return current.loading ? { ...current, loading: false } : current
  }
  const nextCursor = pageCursor ?? null
  const nextEmptyTailKey = pageItems.length === 0 && nextCursor !== null
    ? `${pagePartSessionId ?? ''}|${roomCursorKey(nextCursor)}`
    : null
  const prevEmptyTailKey = current.emptyTailKey ?? null
  if (refresh && current.sessionId === pageSessionId && nextEmptyTailKey !== null && nextEmptyTailKey === prevEmptyTailKey) {
    const pendingChanged = nextPendingInbox !== (current.pendingInbox ?? EMPTY_PENDING_INBOX)
    return pendingChanged || current.loading || current.failed || current.refreshFailed || current.partSessionId !== pagePartSessionId
      ? { ...current, partSessionId: pagePartSessionId, pendingInbox: nextPendingInbox, loading: false, failed: false, refreshFailed: false }
      : current
  }
  if (refresh && current.sessionId === pageSessionId && current.items.length > 0) {
    const merged = mergeLatestPage(current.items, current.cursor, pageItems, pageCursor, { emptyScanCheckpoint })
    const mergedCursor = merged.cursor ?? null
    const cursorChanged = roomCursorKey(mergedCursor) !== roomCursorKey(current.cursor)
    const windowReset = (merged.items.length === 0 && mergedCursor !== null)
      || (merged.items.length > 0 && cursorChanged && !sameRoomItemIdentity(merged.items[0], current.items[0]))
    const nextEpoch = windowReset ? curEpoch + 1 : curEpoch
    if (merged.items === current.items && nextPendingInbox === (current.pendingInbox ?? EMPTY_PENDING_INBOX) && mergedCursor === (current.cursor ?? null) && current.partSessionId === pagePartSessionId && nextEmptyTailKey === prevEmptyTailKey && nextEpoch === curEpoch && !current.loading && !current.failed) return current
    return { ...current, partSessionId: pagePartSessionId, items: merged.items, pendingInbox: nextPendingInbox, cursor: mergedCursor, emptyTailKey: nextEmptyTailKey, windowEpoch: nextEpoch, loading: false, failed: false, refreshFailed: false }
  }
  const baseEpoch = current.sessionId === pageSessionId ? curEpoch : 0
  const resetOnEmptyRefresh = refresh && current.sessionId === pageSessionId && nextEmptyTailKey !== null && nextEmptyTailKey !== prevEmptyTailKey
  return { sessionId: pageSessionId, partSessionId: pagePartSessionId, items: pageItems, pendingInbox: nextPendingInbox, cursor: nextCursor, emptyTailKey: nextEmptyTailKey, windowEpoch: resetOnEmptyRefresh ? baseEpoch + 1 : baseEpoch, loading: false, failed: false, refreshFailed: false }
}

function reduceEarlierRoomView(current, { pageSessionId, requestKey, pageItems, pageCursor }) {
  if (current.sessionId !== pageSessionId) return current
  if (roomCursorKey(current.cursor) !== requestKey) {
    return current.loading ? { ...current, loading: false } : current
  }
  return {
    ...current,
    items: prependRoomItems(current.items, pageItems),
    cursor: pageCursor ?? null,
    loading: false,
    failed: false,
    refreshFailed: false,
  }
}

// Group chat: pages from `room-chat`, incrementally appended when the live feed announces room activity.
function useRoomChat(roomId, part, feed, keep, onUserMatch) {
  const active = roomId !== undefined
  const localCacheRef = useRef(null)
  const feedRef = useRef(feed)
  feedRef.current = feed
  const [view, setView] = useState(() => {
    const cached = active ? readCachedRoomChat(getRoomChatCache(feed, localCacheRef), roomId) : null
    return cached ? cached.view : { sessionId: null, partSessionId: null, items: [], pendingInbox: EMPTY_PENDING_INBOX, cursor: null, windowEpoch: 0, loading: active, failed: false }
  })
  const [refreshing, setRefreshing] = useState(false)
  const viewRef = useRef(view)
  viewRef.current = view
  const cursorRef = useRef(view.cursor)
  cursorRef.current = view.cursor
  const ready = useRef(false)
  const busy = useRef(false)
  const reloadQueued = useRef(false)
  const reloadFullQueued = useRef(false)
  const earlierQueued = useRef(null)
  const reloadYieldTimer = useRef(0)
  const tipRef = useRef(null)
  const gen = useRef(0)
  const hasLoaded = useRef(false)
  const knownUserIds = useRef(new Set())
  const knownDurableUserIds = useRef(new Set())
  const onUserMatchRef = useRef(onUserMatch)
  onUserMatchRef.current = onUserMatch

  const load = useCallback(async (cursor, scroller, refresh = false, { incremental = false } = {}) => {
    if (!active) return
    if (busy.current) {
      if (cursor === undefined) {
        reloadQueued.current = true
        if (!incremental) reloadFullQueued.current = true
      } else {
        earlierQueued.current = { cursor, scroller }
      }
      return
    }
    const myGen = gen.current
    busy.current = true
    if (cursor === undefined && !refresh) ready.current = false
    if (refresh) setRefreshing(true)
    else setView(current => (current.loading && !current.failed ? current : { ...current, loading: true, failed: false }))
    try {
      const after = cursor === undefined && incremental ? tipRef.current : null
      const page = await call('room-chat', {
        roomId,
        ...(cursor ? { cursor } : {}),
        ...(after ? { after } : {}),
      })
      if (gen.current !== myGen) return
      const pageItems = adaptRoomItems(page.items)
      const pagePendingInbox = Array.isArray(page.pendingInbox) && page.pendingInbox.length > 0
        ? adaptRoomItems(page.pendingInbox)
        : EMPTY_PENDING_INBOX
      const pageSessionId = roomId ?? part
      const pagePartSessionId = page.tip?.sessionId ?? null
      if (cursor === undefined) {
        if (page.incremental === true) {
          const snap = viewRef.current
          const matchesSnap = snap.sessionId === pageSessionId
            && (pagePartSessionId === null || snap.partSessionId === pagePartSessionId)
          if (!matchesSnap) {
            tipRef.current = null
            reloadQueued.current = true
            reloadFullQueued.current = true
            setView(current => (current.loading ? { ...current, loading: false } : current))
            return
          }
        }
        ready.current = true
        if (page.tip !== undefined) tipRef.current = page.tip
        const latestParams = {
          pageSessionId,
          pagePartSessionId,
          pageItems,
          pagePendingInbox,
          pageCursor: page.cursor,
          isIncremental: page.incremental === true,
          refresh,
          emptyScanCheckpoint: page.emptyScanCheckpoint === true,
        }
        const nextSnap = reduceLatestRoomView(viewRef.current, latestParams)
        viewRef.current = nextSnap
        cursorRef.current = nextSnap.cursor ?? null
        setView(current => reduceLatestRoomView(current, latestParams))
        const initial = !hasLoaded.current
        hasLoaded.current = true
        const freshUsers = []
        for (const item of pagePendingInbox.length > 0 ? [...pageItems, ...pagePendingInbox] : pageItems) {
          if (item.kind !== 'user') continue
          const key = userItemKey(item)
          const alreadySeen = knownUserIds.current.has(key)
          const newlyDurable = item.durable === true && !knownDurableUserIds.current.has(key)
          if (alreadySeen && !newlyDurable) continue
          knownUserIds.current.add(key)
          if (item.durable === true) knownDurableUserIds.current.add(key)
          freshUsers.push(alreadySeen ? { ...item, pendingAlreadyCleared: true } : item)
        }
        if (freshUsers.length > 0) onUserMatchRef.current?.(freshUsers, initial)
      } else {
        for (const item of pageItems) {
          if (item.kind === 'user') {
            const key = userItemKey(item)
            knownUserIds.current.add(key)
            if (item.durable === true) knownDurableUserIds.current.add(key)
          }
        }
        const earlierParams = {
          pageSessionId,
          requestKey: roomCursorKey(cursor),
          pageItems,
          pageCursor: page.cursor,
        }
        const nextSnap = reduceEarlierRoomView(viewRef.current, earlierParams)
        viewRef.current = nextSnap
        cursorRef.current = nextSnap.cursor ?? null
        // Content added above the viewport would push the view down; keep its distance from the end.
        if (scroller) keep.current = scroller.scrollHeight - scroller.scrollTop
        setView(current => reduceEarlierRoomView(current, earlierParams))
      }
    } catch {
      if (gen.current !== myGen) return
      ready.current = cursor !== undefined || refresh || ready.current
      if (!refresh || viewRef.current.items.length === 0) {
        viewRef.current = { ...viewRef.current, loading: false, failed: true, ...(refresh ? { refreshFailed: true } : {}) }
        setView(current => ({ ...current, loading: false, failed: true, ...(refresh ? { refreshFailed: true } : {}) }))
      }
    } finally {
      if (gen.current === myGen) {
        busy.current = false
        const runQueuedReload = () => {
          if (reloadYieldTimer.current) { clearTimeout(reloadYieldTimer.current); reloadYieldTimer.current = 0 }
          const forceFull = reloadFullQueued.current
          reloadQueued.current = false
          reloadFullQueued.current = false
          void loadRef.current(undefined, undefined, true, { incremental: !forceFull })
        }
        const pendingEarlier = earlierQueued.current
        earlierQueued.current = null
        const activeCursorKey = roomCursorKey(cursorRef.current)
        if (pendingEarlier !== null && activeCursorKey !== null && roomCursorKey(pendingEarlier.cursor) === activeCursorKey) {
          if (refresh) setRefreshing(false)
          void loadRef.current(pendingEarlier.cursor, pendingEarlier.scroller)
        } else if (reloadQueued.current) {
          // When the room is still empty with a resumable cursor, yield one turn so auto-fill
          // can claim the slot before another queued background refresh starves it.
          if (refresh && viewRef.current.items.length === 0 && cursorRef.current !== null) {
            setRefreshing(false)
            if (reloadYieldTimer.current) clearTimeout(reloadYieldTimer.current)
            reloadYieldTimer.current = setTimeout(() => {
              reloadYieldTimer.current = 0
              if (gen.current === myGen && !busy.current && reloadQueued.current) runQueuedReload()
            }, 0)
          } else {
            runQueuedReload()
          }
        } else if (refresh) {
          setRefreshing(false)
        }
      }
    }
  }, [active, roomId, part, keep])
  const loadRef = useRef(load)
  loadRef.current = load

  const prevPartRef = useRef(part)
  useEffect(() => {
    const myGen = ++gen.current
    prevPartRef.current = part
    busy.current = false
    reloadQueued.current = false
    reloadFullQueued.current = false
    earlierQueued.current = null
    if (reloadYieldTimer.current) { clearTimeout(reloadYieldTimer.current); reloadYieldTimer.current = 0 }
    const cache = getRoomChatCache(feedRef.current, localCacheRef)
    const cached = active ? readCachedRoomChat(cache, roomId) : null
    tipRef.current = cached ? cached.tip : null
    ready.current = Boolean(cached)
    hasLoaded.current = false
    knownUserIds.current.clear()
    knownDurableUserIds.current.clear()
    if (cached) {
      viewRef.current = cached.view
      cursorRef.current = cached.view.cursor ?? null
      setRefreshing(false)
      setView(cached.view)
      void loadRef.current(undefined, undefined, true, { incremental: false })
    } else {
      const emptyView = { sessionId: null, partSessionId: null, items: [], pendingInbox: EMPTY_PENDING_INBOX, cursor: null, windowEpoch: 0, loading: active, failed: false }
      viewRef.current = emptyView
      cursorRef.current = null
      setRefreshing(false)
      setView(emptyView)
      if (active) void loadRef.current(undefined)
    }
    return () => {
      if (active && viewRef.current.sessionId === roomId && viewRef.current.items.length > 0 && !viewRef.current.failed) {
        const cachedTip = tipRef.current && tipRef.current.pendingInboxSig !== undefined
          ? { ...tipRef.current, pendingInboxSig: undefined }
          : tipRef.current
        writeCachedRoomChat(cache, roomId, {
          view: { ...viewRef.current, pendingInbox: EMPTY_PENDING_INBOX, loading: false, failed: false },
          tip: cachedTip,
        })
      }
      if (gen.current === myGen) gen.current += 1
      busy.current = false
      reloadQueued.current = false
      reloadFullQueued.current = false
      if (reloadYieldTimer.current) { clearTimeout(reloadYieldTimer.current); reloadYieldTimer.current = 0 }
      earlierQueued.current = null
    }
  }, [active, roomId])

  // When the same room rolls over to a new part (`part` changes while `roomId` stays equal),
  // refresh without wiping already-displayed earlier-part history on screen.
  useEffect(() => {
    const prevPart = prevPartRef.current
    prevPartRef.current = part
    if (!active || prevPart === part || !ready.current) return
    void loadRef.current(undefined, undefined, true, { incremental: false })
  }, [active, roomId, part])

  useEffect(() => {
    if (!active || !feed) return undefined
    return feed.on((event, data) => {
      if (event === 'hello') { if (data?.resumed !== true && ready.current) void loadRef.current(undefined, undefined, true, { incremental: false }); return }
      if (event === 'room' && data?.roomId === roomId) void loadRef.current(undefined, undefined, true, { incremental: true })
    })
  }, [active, feed, roomId])

  return { view, load, refreshing }
}

const PendingUserRows = memo(function PendingUserRows({ items, sessionId, classic = false, reconnecting = false }) {
  if (!items || items.length === 0) return null
  const meta = h('div', { className: 'dsb-pending-meta', 'data-reconnecting': reconnecting || undefined },
    h('span', { className: 'dsb-pending-dot', 'aria-hidden': true }),
    h('span', null, reconnecting ? t('Waiting to confirm…') : t('Sending…')))
  const rowCls = classic ? 'dsb-dsh-user' : 'bt-umsg'
  const stackCls = classic ? 'dsb-dsh-user-stack' : 'bt-ustack'
  const bodyCls = classic ? 'dsb-dsh-user-bubble' : 'bt-ubody'
  return h('div', { className: 'dsb-pending' }, items.map((entry, index) => h('div', { key: `${entry.time}:${index}`, className: rowCls },
    h('div', { className: stackCls },
      entry.attachments?.length ? h(UserAttachments, { attachments: entry.attachments, sessionId }) : null,
      entry.text !== '' ? h('div', { className: bodyCls }, h(UserMessageText, { text: entry.text, interactive: false })) : null,
      meta))))
})

const NON_RETRYABLE_CLASSIC_CODES = new Set([
  'INPUT_CONTENT_BLOCKED',
  'CONTENT_POLICY',
  'CONTENT_REFUSED',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'AUTH',
])
const PAUSED_FAILURE_CODES = new Set(['TURN_PAUSED_LOOP', 'TURN_PAUSED_SWITCH_LIMIT'])

function latestRetryableFailure(events, { bot, roster, sessionId, isAgent }) {
  if (!Array.isArray(events) || events.length === 0) return null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'turn/start' || ev.type === 'turn/end') return null
    if (ev.type === 'turn/error') {
      const data = ev.data ?? {}
      const host = bot?.failures?.[sessionId]
      const merged = host !== undefined && host.turn === data.turn ? { ...data, ...host } : data
      const code = typeof merged.code === 'string' ? merged.code : ''
      if (isAgent) {
        if (NON_RETRYABLE_CLASSIC_CODES.has(code)) return null
        return { turn: merged.turn, code, paused: PAUSED_FAILURE_CODES.has(code) }
      }
      if (!bot || isHiddenTurn(roster, sessionId, merged.turn)) return null
      if (!retryShownForFailure(bot, code, sessionId)) return null
      return { turn: merged.turn, code, paused: PAUSED_FAILURE_CODES.has(code) }
    }
  }
  return null
}

const TRANSCRIPT_ROSTER_FIELDS = [
  'bots', 'byId', 'rooms', 'roomsById', 'agentOf', 'prefs', 'workspace',
  'api', 'apiVia', 'imVia',
  'exchangeTurns', 'questions', 'views', 'resolvedViews', 'resolvedViewsRev', 'closedCards', 'closedCardSeqs', 'secrets', 'secretRequests',
  'connectors', 'connectorRequests', 'mailRequests', 'learning', 'learningSettled',
  'btwCards', 'browser', 'computer', 'readOnly', 'ready',
]

// Scrollable conversation transcript that owns the live streaming subscription
// (`useSessionFollow` for DM / Classic / Subagent sessions and `useRoomChat` for group chats).
export const Transcript = memo(function Transcript({
  sessionId,
  activeSessionId,
  viewedSessionId,
  viewingSubagent,
  subagentStack,
  subagentAncestors,
  bot,
  room,
  isRoom,
  isAgent,
  isClassic,
  classicData,
  name,
  readOnly,
  pending,
  transcriptPending,
  tail = null,
  scrollerRef,
  transcriptRef,
  onClearPendingUsers,
  onSessionUser,
  onPendingInboxIdsChange,
  onWritingChange,
  onRetryableFailureChange,
  onOpenSubagent,
  onPopSubagent,
  onSelectSubagentDepth,
  onSubagentCatalogChange,
  actions,
  hooks,
  feed,
  registry,
}) {
  const roster = useRosterPick(hooks.useRoster, TRANSCRIPT_ROSTER_FIELDS)
  const {
    useSessions = NO_SESSIONS_HOOK,
    useWork = NO_WORK_HOOK,
    useHeldCards = NO_OBJ_HOOK,
    useComputer = NO_OBJ_HOOK,
    useBrowserHolds = NO_OBJ_HOOK,
    useBrowserTabs = NO_OBJ_HOOK,
    useBrowserPages = NO_OBJ_HOOK,
  } = hooks

  const sessionBlank = useSessions(list => list.byId[activeSessionId]?.blank === true)
  const viewedUpdatedAt = useSessions(list => list.byId[viewedSessionId]?.updatedAt)
  const messageJump = hooks.useUi?.(state => state?.messageJump?.sessionId === sessionId ? state.messageJump : null)
  const sessionRunning = hooks.useSessionStatus(map => map.get(activeSessionId)?.running === true)
  const hasCorruptRecord = hooks.useRoster(r => Boolean(activeSessionId && r?.corruptSessions?.[activeSessionId]))
  const feedDisconnected = hooks.useConnection ? hooks.useConnection(state => state.status !== 'connected') : false

  // Seed non-bottom cached restore synchronously on mount so keyed remounts (sidebar switches)
  // never render frame 1 in tail-following mode or trigger child pinTail before parent layout.
  const initCacheRef = useRef(undefined)
  if (initCacheRef.current === undefined) {
    const cached = !messageJump && !viewingSubagent && activeSessionId
      ? scrollPositionCache.get(activeSessionId)
      : null
    const hasSaved = Boolean(cached && cached.atBottom === false && Number.isFinite(cached.scrollTop))
    const anchor = hasSaved ? normalizeScrollAnchor(cached.anchor) : null
    initCacheRef.current = hasSaved
      ? { sessionId: activeSessionId, scrollTop: cached.scrollTop, ...(anchor ? { anchor } : {}) }
      : null
  }
  const initPending = initCacheRef.current

  const earlierTopRef = useRef(null)
  const follow = useRef(!initPending)
  const userBrokeFollowRef = useRef(Boolean(initPending))
  const localInteractUntilRef = useRef(0)
  const localDisclosureUntilRef = useRef(0)
  const compactRevealRef = useRef(null)
  const suppressColumnPinRef = useRef(false)
  const tailActivityRef = useRef(null)
  const lastScrollTopRef = useRef(0)
  const lastScrollEndRef = useRef(0)
  const lastVisibleSnapshotRef = useRef(initPending
    ? { sessionId: initPending.sessionId, atBottom: false, scrollTop: initPending.scrollTop, ...(initPending.anchor ? { anchor: initPending.anchor } : {}) }
    : null)
  const wasHiddenRef = useRef(false)
  const earlierObserverRef = useRef(null)
  const earlierCtrlRef = useRef(null)
  const activeSessionIdRef = useRef(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const dmDisplaySessionIdRef = useRef(viewedSessionId)
  const touchStartYRef = useRef(null)
  const smoothScrollRef = useRef(null)
  const [following, setFollowing] = useState(!initPending)
  const [, setRestoreCleared] = useState(0)
  const keep = useRef(null)
  const pendingRestoreRef = useRef(initPending)
  const restoreSettleRafRef = useRef(0)
  const restoreInitSessionRef = useRef(initPending ? initPending.sessionId : null)
  const initSeededSessionRef = useRef(initPending ? initPending.sessionId : null)
  const jumpProgress = useRef(null)
  const stopJumpCentering = useRef()
  const messageJumpRef = useRef(messageJump)
  messageJumpRef.current = messageJump
  const programmaticScrollRef = useRef(false)

  // Programmatic positioning must never read back as user scrolling: sync the tracked
  // offsets first, and ignore any scroll event a synchronous setter fires before the
  // write's matching ref update.
  const writeScrollTop = (node, top) => {
    lastScrollTopRef.current = top
    lastScrollEndRef.current = scrollEnd(node)
    programmaticScrollRef.current = true
    try {
      node.scrollTop = top
      noteScrollTop(node)
    } finally {
      programmaticScrollRef.current = false
    }
    lastScrollTopRef.current = node.scrollTop ?? top
  }

  const pinTail = useCallback((node, end = scrollEnd(node)) => {
    lastScrollEndRef.current = end
    if (Math.abs(end - node.scrollTop) > 1) {
      smoothScrollRef.current = null
      writeScrollTop(node, end)
    }
    lastScrollTopRef.current = node.scrollTop
  }, [])

  const isInsideNestedScrollable = (target, root, direction = 'up') => {
    let el = target
    while (el && el !== root && el.nodeType === 1) {
      const sh = el.scrollHeight ?? 0
      const ch = el.clientHeight ?? 0
      if (sh > ch + 1) {
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : el.style
        const oy = style?.overflowY || ''
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay' || oy === '') {
          // Only treat `<pre>` / scrollable elements with overflow as nested scrollers;
          // elements with explicit `overflowY: visible` or `hidden` pass through.
          if (oy !== '' || el.tagName === 'PRE' || el.tagName === 'TEXTAREA') {
            const st = el.scrollTop ?? 0
            if (direction === 'down' ? st + ch < sh - 1 : st > 0) return true
            const oby = style?.overscrollBehaviorY || style?.overscrollBehavior || ''
            if (oby === 'contain' || oby === 'none') return true
          }
        }
      }
      el = el.parentNode
    }
    return false
  }

  const deferHeadRef = useRef(false)
  const dmVisibleRef = useRef({ count: 0, hasEarlierBridge: false, preparing: false })
  const maybeAutoFillRef = useRef(null)
  const beforeBreakFollowRef = useRef(null)
  const reconcileAnchorRef = useRef(null)
  const resolveAnchorRef = useRef(null)
  const notifyBreakFollow = () => {
    if (typeof beforeBreakFollowRef.current === 'function') beforeBreakFollowRef.current()
  }
  const cancelRestoreSettle = () => {
    if (restoreSettleRafRef.current) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(restoreSettleRafRef.current)
      restoreSettleRafRef.current = 0
    }
  }
  const clearPendingRestore = ({ syncViewport = true } = {}) => {
    cancelRestoreSettle()
    const prev = pendingRestoreRef.current
    if (!prev) {
      resolveAnchorRef.current?.clearRestorePending?.()
      return { cleared: false, synced: false }
    }
    pendingRestoreRef.current = null
    let synced = false
    if (syncViewport) synced = Boolean(resolveAnchorRef.current?.syncViewport?.())
    else resolveAnchorRef.current?.clearRestorePending?.()
    const s = anchorSessionOf(prev.anchor)
    if (s && s !== dmDisplaySessionIdRef.current) setRestoreCleared(n => n + 1)
    return { cleared: true, synced }
  }
  const breakFollow = useCallback((target) => {
    const node = scrollerRef.current
    if (!node || (target && isInsideNestedScrollable(target, node))) return
    // A wheel gesture can precede the first snapshot, while the scroller is still empty.
    let cancelledRestore = false
    let syncedRestore = false
    if (pendingRestoreRef.current) {
      const res = clearPendingRestore()
      cancelledRestore = res.cleared
      syncedRestore = res.synced
    } else if ((node.scrollHeight ?? 0) <= (node.clientHeight ?? 0) + 1) return
    wasHiddenRef.current = false
    smoothScrollRef.current = null
    compactRevealRef.current = null
    userBrokeFollowRef.current = true
    lastScrollTopRef.current = node.scrollTop ?? 0
    if (deferHeadRef.current && keep.current === null) {
      keep.current = node.scrollHeight - node.scrollTop
    }
    if (follow.current) {
      notifyBreakFollow()
      follow.current = false
    }
    if (
      activeSessionIdRef.current
      && !viewingSubagentRef.current
      && (node.scrollHeight ?? 0) > (node.clientHeight ?? 0) + 1
      && node.clientHeight > 0
      && node.clientWidth > 0
    ) {
      // When cancelling an active pending restore while `syncViewport()` is still waiting to commit
      // (or while at scrollTop <= 1 with a pre-sync `topSpacer`), omit the pre-sync anchor so the
      // snapshot is never poisoned by a row sitting outside the target slice.
      const anchor = syncedRestore || (cancelledRestore && (node.scrollTop ?? 0) <= 1)
        ? null
        : captureScrollAnchor(node)
      saveSnap(false, node.scrollTop ?? 0, anchor)
    }
    setFollowing(prev => (prev ? false : prev))
  }, [scrollerRef])

  useLayoutEffect(() => () => stopJumpCentering.current?.(), [viewedSessionId])

  const viewingSubagentRef = useRef(Boolean(viewingSubagent))
  const returningFromSubagent = viewingSubagentRef.current && !viewingSubagent
  const clearEarlierObserver = () => {
    earlierObserverRef.current?.disconnect?.()
    earlierObserverRef.current = null
  }
  const saveSnap = (atBottom, scrollTop = 0, anchor = null) => {
    const sid = activeSessionIdRef.current
    if (!sid || viewingSubagentRef.current) return
    lastVisibleSnapshotRef.current = atBottom
      ? { sessionId: sid, atBottom: true, scrollTop: 0 }
      : { sessionId: sid, atBottom: false, scrollTop, ...(anchor ? { anchor } : {}) }
  }
  const armCachedRestore = (node, cached) => {
    const sid = activeSessionIdRef.current
    const cachedAnchor = normalizeScrollAnchor(cached?.anchor)
    follow.current = false
    userBrokeFollowRef.current = true
    lastScrollTopRef.current = node?.scrollTop ?? 0
    lastScrollEndRef.current = node ? scrollEnd(node) : 0
    cancelRestoreSettle()
    pendingRestoreRef.current = {
      sessionId: sid,
      scrollTop: cached.scrollTop,
      ...(cachedAnchor ? { anchor: cachedAnchor } : {}),
    }
    saveSnap(false, cached.scrollTop, cachedAnchor)
    setFollowing(false)
  }
  useLayoutEffect(() => {
    const wasViewing = viewingSubagentRef.current
    const isViewing = Boolean(viewingSubagent)
    viewingSubagentRef.current = isViewing
    if (!wasViewing || isViewing || restoreInitSessionRef.current !== activeSessionId || messageJumpRef.current || !activeSessionId) return
    const cached = scrollPositionCache.get(activeSessionId)
    if (cached && cached.atBottom === false && Number.isFinite(cached.scrollTop)) {
      armCachedRestore(scrollerRef.current, cached)
    }
  }, [viewingSubagent, activeSessionId, scrollerRef])
  useLayoutEffect(() => {
    const seededOnMount = initSeededSessionRef.current === activeSessionId
    initSeededSessionRef.current = null
    restoreInitSessionRef.current = activeSessionId
    const initNode = scrollerRef.current
    wasHiddenRef.current = Boolean(initNode && (initNode.clientHeight === 0 || initNode.clientWidth === 0))
    if (!seededOnMount) {
      keep.current = null
      smoothScrollRef.current = null
      localInteractUntilRef.current = 0
      localDisclosureUntilRef.current = 0
      compactRevealRef.current = null
      suppressColumnPinRef.current = false
      const cached = !messageJumpRef.current && !viewingSubagentRef.current && activeSessionId ? scrollPositionCache.get(activeSessionId) : null
      if (cached && cached.atBottom === false && Number.isFinite(cached.scrollTop)) {
        armCachedRestore(initNode, cached)
      } else {
        follow.current = true
        userBrokeFollowRef.current = false
        lastScrollTopRef.current = initNode?.scrollTop ?? 0
        lastScrollEndRef.current = initNode ? scrollEnd(initNode) : 0
        cancelRestoreSettle()
        pendingRestoreRef.current = null
        resolveAnchorRef.current?.clearRestorePending?.()
        lastVisibleSnapshotRef.current = activeSessionId ? { sessionId: activeSessionId, atBottom: true, scrollTop: 0 } : null
        setFollowing(true)
      }
    } else {
      lastScrollTopRef.current = initNode?.scrollTop ?? 0
      lastScrollEndRef.current = initNode ? scrollEnd(initNode) : 0
    }
    return () => {
      cancelRestoreSettle()
      clearEarlierObserver()
      const node = scrollerRef.current
      if (!activeSessionId || !node || viewingSubagentRef.current) return
      // A hidden conversation seat reports scrollTop 0; never overwrite the last visible cache with it.
      if (!(node.clientHeight > 0 && node.clientWidth > 0)) return
      // Don't overwrite a pending restore that never got a chance to apply (e.g. switched away while still loading).
      if (pendingRestoreRef.current?.sessionId === activeSessionId) return
      const atBottom = follow.current
      const snap = lastVisibleSnapshotRef.current?.sessionId === activeSessionId ? lastVisibleSnapshotRef.current : null
      const keepSnap = snap && snap.atBottom === false
        ? { atBottom: false, scrollTop: snap.scrollTop, ...(snap.anchor ? { anchor: snap.anchor } : {}) }
        : null
      if (wasHiddenRef.current && (node.scrollTop ?? 0) <= 1 && !atBottom && keepSnap && keepSnap.scrollTop > 0) {
        rememberScrollPosition(activeSessionId, keepSnap)
        return
      }
      if (activeSessionIdRef.current !== activeSessionId) {
        if (atBottom) {
          if (snap) rememberScrollPosition(activeSessionId, { atBottom: true, scrollTop: 0 })
        } else {
          rememberScrollPosition(activeSessionId, keepSnap ?? {
            atBottom: false,
            scrollTop: lastScrollTopRef.current ?? 0,
          })
        }
        return
      }
      const anchor = atBottom ? null : captureScrollAnchor(node)
      if (!atBottom && anchor === null && keepSnap) {
        rememberScrollPosition(activeSessionId, keepSnap)
        return
      }
      rememberScrollPosition(activeSessionId, {
        atBottom,
        scrollTop: node.scrollTop ?? lastScrollTopRef.current ?? 0,
        ...(anchor ? { anchor } : {}),
      })
    }
  }, [activeSessionId, scrollerRef])

  if (transcriptRef) {
    transcriptRef.current = {
      followBottom() {
        stopJumpCentering.current?.()
        clearPendingRestore({ syncViewport: false })
        localInteractUntilRef.current = 0
        localDisclosureUntilRef.current = 0
        compactRevealRef.current = null
        suppressColumnPinRef.current = false
        follow.current = true
        userBrokeFollowRef.current = false
        setFollowing(true)
        if (activeSessionId && !viewingSubagentRef.current) {
          saveSnap(true)
          rememberScrollPosition(activeSessionId, { atBottom: true, scrollTop: 0 })
        }
      },
      resetFollow({ preserveCache = false } = {}) {
        stopJumpCentering.current?.()
        clearPendingRestore({ syncViewport: false })
        localInteractUntilRef.current = 0
        localDisclosureUntilRef.current = 0
        compactRevealRef.current = null
        suppressColumnPinRef.current = false
        follow.current = true
        userBrokeFollowRef.current = false
        setFollowing(true)
        keep.current = null
        if (!preserveCache && activeSessionId && !viewingSubagentRef.current) {
          saveSnap(true)
          rememberScrollPosition(activeSessionId, { atBottom: true, scrollTop: 0 })
        }
      },
    }
  }

  const subagentReadOnly = Boolean(viewingSubagent && viewingSubagent.mode !== 'continuable')
  const roomChat = useRoomChat(room?.id, sessionId, feed, keep, onClearPendingUsers)
  const dmChat = useSessionFollow({
    sessionId: viewedSessionId,
    parent: viewingSubagent?.parentSessionId,
    mode: viewingSubagent?.mode,
    enabled: !isRoom && Boolean(viewedSessionId),
    feed,
    readOnly,
    readOnlyUpdatedAt: readOnly ? viewedUpdatedAt : undefined,
    onUserMessage: subagentReadOnly ? undefined : onSessionUser,
    onPendingInboxIdsChange: subagentReadOnly ? undefined : onPendingInboxIdsChange,
    onClassicStats: viewingSubagent ? undefined : classicData?.onStats,
    keep,
    ownerKey: !isRoom && !viewingSubagent && bot ? bot.id : null,
    preloadEarlier: !isRoom && !viewingSubagent && typeof actions?.earlier === 'function' ? actions.earlier : null,
  })
  useEffect(() => {
    if (!viewingSubagent) classicData?.setCursor(dmChat.log.cursor)
  }, [classicData, viewingSubagent, dmChat.log.cursor])

  const dmDisplaySessionId = dmChat.displaySessionId ?? viewedSessionId
  dmDisplaySessionIdRef.current = dmDisplaySessionId
  const dmWritingHidden = !isRoom
    && dmChat.log.writing !== null
    && !hasUserInputTurn(dmChat.log, dmChat.log.writing.turn)
    && (
      (roster?.exchangeTurns && dmDisplaySessionId ? isHiddenTurn(roster, dmDisplaySessionId, dmChat.log.writing.turn) : false)
      || isBareHandoffTurn(dmChat.log, dmChat.log.writing.turn)
    )
  const dmWriting = !isRoom && dmChat.log.writing !== null && !dmWritingHidden
  useEffect(() => {
    onWritingChange?.(dmWriting)
  }, [dmWriting, onWritingChange])

  const retryableFailure = useMemo(() => {
    if (isRoom || viewingSubagent || dmWriting) return null
    return latestRetryableFailure(dmChat.log.events, { bot, roster, sessionId: activeSessionId, isAgent })
  }, [isRoom, viewingSubagent, dmWriting, dmChat.log.events, bot, roster, activeSessionId, isAgent])
  useEffect(() => {
    onRetryableFailureChange?.(retryableFailure)
  }, [retryableFailure, onRetryableFailureChange])

  // While a DM reply streams text through `api/bot/session`, mark it live with its
  // cumulative text length so `ActivityIndicator` yields immediately and recovers
  // cleanly when streaming resumes after a subagent wait pause.
  const dmWritingBlocks = isRoom || dmWritingHidden ? [] : writingBlocks(dmChat.log)
  let dmWritingTextLen = 0
  for (const block of dmWritingBlocks) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      dmWritingTextLen += block.text.length
    }
  }
  const dmWritingText = dmWritingTextLen > 0
  const dmLiveReplyRef = useRef({ active: false, sessionId: null, actions: null })
  useEffect(() => {
    const prev = dmLiveReplyRef.current
    const nextActive = !isRoom && Boolean(activeSessionId) && typeof actions.noteLive === 'function' && dmWritingText
    if (prev.active && (!nextActive || prev.sessionId !== activeSessionId || prev.actions !== actions)) {
      prev.actions?.noteLive?.(prev.sessionId, 'session-reply', null)
    }
    if (nextActive) {
      actions.noteLive(activeSessionId, 'session-reply', { text: true, len: dmWritingTextLen })
    }
    dmLiveReplyRef.current = { active: nextActive, sessionId: activeSessionId, actions }
  }, [isRoom, activeSessionId, dmWritingText, dmWritingTextLen, actions])
  useEffect(() => () => {
    const prev = dmLiveReplyRef.current
    if (prev.active) prev.actions?.noteLive?.(prev.sessionId, 'session-reply', null)
    dmLiveReplyRef.current = { active: false, sessionId: null, actions: null }
  }, [])

  const question = roster.questions?.[activeSessionId] ?? roster.questions?.[sessionId]
  const running = sessionRunning || dmWriting

  const contentRevision = isRoom ? roomChat.view.items : dmChat.log.revision
  const contentLoading = isRoom ? roomChat.view.loading : dmChat.loading
  const dmHeaderPresent = dmChat.log.header !== null
  const contentMatches = isRoom
    ? (Boolean(room?.id) && roomChat.view.sessionId === room.id)
    : (dmChat.displaySessionId === viewedSessionId && dmHeaderPresent)
  const contentLoadingRef = useRef(contentLoading)
  contentLoadingRef.current = contentLoading
  const locateAnchorInLoaded = useCallback((anchor) => {
    const node = scrollerRef.current
    if (!node || !anchor) return { found: false }
    const el = findAnchorElement(node, anchor)
    if (el) return { found: true, el }
    const resolved = resolveAnchorRef.current?.(anchor)
    if (resolved?.found) return { found: true, top: resolved.top, virtual: true }
    if (resolved?.collapsed) return { found: false, collapsed: true }
    return { found: false }
  }, [scrollerRef])
  const restorePosition = useCallback(node => {
    const target = pendingRestoreRef.current
    if (!target || target.sessionId !== activeSessionId) {
      resolveAnchorRef.current?.clearRestorePending?.()
      return false
    }
    // Wait until the target session's DOM is mounted, visible, and not truncated by tail-first
    // head deferral before applying or clearing `pendingRestoreRef`.
    if (!(node.clientHeight > 0) || deferHeadRef.current || !contentMatches) return 'pending'
    const end = scrollEnd(node)
    const finishPending = (fallbackAnchor = null, synced = false) => {
      clearPendingRestore({ syncViewport: false })
      if (!follow.current) {
        const anchor = synced ? fallbackAnchor : (captureScrollAnchor(node) ?? fallbackAnchor)
        saveSnap(false, node.scrollTop ?? 0, anchor)
      }
    }
    if (target.anchor) {
      const found = locateAnchorInLoaded(target.anchor)
      if (found.found) {
        let nextTop
        if (found.el) {
          const currentOffset = found.el.getBoundingClientRect().top - node.getBoundingClientRect().top
          nextTop = (node.scrollTop ?? 0) + currentOffset - anchorOffsetForElement(found.el, target.anchor)
        } else if (Number.isFinite(found.top)) {
          nextTop = found.top
        }
        if (Number.isFinite(nextTop)) {
          const prevTop = node.scrollTop ?? 0
          const clamped = Math.max(0, Math.min(nextTop, end))
          const moved = Math.abs(clamped - prevTop) > 0.5
          let synced = false
          if (moved) {
            writeScrollTop(node, clamped)
            resolveAnchorRef.current?.clearRestorePending?.()
          } else {
            // Even when `clamped === prevTop` (typically `0`), notify the virtual window so a stale
            // `activeMetrics.scrollTop > 0` syncs immediately instead of deadlocking on a blank `topSpacer`.
            synced = Boolean(resolveAnchorRef.current?.syncViewport?.())
          }
          keep.current = null
          if (found.el) {
            // Non-virtualized rows use `content-visibility: auto`, so re-verify once after
            // paint before clearing `pendingRestoreRef` in case real bubble heights expand.
            const virtualized = Boolean(node.hasAttribute?.('data-bt-virtual'))
            if (!virtualized && typeof requestAnimationFrame === 'function' && (!target.paintVerified || moved)) {
              // Count frames, not calls: several layout callbacks can land here within one frame.
              if (restoreSettleRafRef.current) return 'positioned'
              target.positionAttempts = (target.positionAttempts ?? 0) + 1
              if (target.positionAttempts < MAX_ANCHOR_POSITION_ATTEMPTS) {
                restoreSettleRafRef.current = requestAnimationFrame(() => {
                  restoreSettleRafRef.current = 0
                  if (pendingRestoreRef.current !== target) return
                  target.paintVerified = true
                  const liveNode = scrollerRef.current
                  if (liveNode) restorePositionRef.current?.(liveNode)
                })
                return 'positioned'
              }
            }
            finishPending(target.anchor, synced)
          } else {
            target.positionAttempts = (target.positionAttempts ?? 0) + 1
            if ((!moved && !synced) || target.positionAttempts >= MAX_ANCHOR_POSITION_ATTEMPTS) {
              finishPending(target.anchor, synced)
            }
          }
          return 'positioned'
        }
      }
      // The anchor has not entered the loaded window yet, collapsed to zero height, or the page
      // source is exhausted. When older history still exists (`partialTail`), land at the oldest
      // loaded edge (0) instead of clamping a historical offset straight to the bottom (`end`).
      if (found.collapsed) target.exhausted = true
      if (target.exhausted) {
        const fallback = target.partialTail ? 0 : Math.max(0, Math.min(target.scrollTop, end))
        let synced = false
        if (Math.abs(fallback - (node.scrollTop ?? 0)) > 0.5) {
          writeScrollTop(node, fallback)
        } else {
          synced = Boolean(resolveAnchorRef.current?.syncViewport?.())
        }
        keep.current = null
        finishPending(null, synced)
        return 'positioned'
      }
      return 'pending'
    }
    if (!contentLoading || end >= target.scrollTop) {
      const nextTop = Math.max(0, Math.min(target.scrollTop, end))
      const moved = Math.abs(nextTop - (node.scrollTop ?? 0)) > 0.5
      writeScrollTop(node, nextTop)
      const synced = !moved && Boolean(resolveAnchorRef.current?.syncViewport?.())
      finishPending(null, synced)
      return 'positioned'
    }
    return 'pending'
  }, [activeSessionId, contentLoading, contentMatches, locateAnchorInLoaded])
  const restorePositionRef = useRef(restorePosition)
  restorePositionRef.current = restorePosition
  useLayoutEffect(() => {
    const prev = tailActivityRef.current
    const sessionOrSendChanged = prev !== null && (
      prev.activeSessionId !== activeSessionId
      || prev.viewedSessionId !== viewedSessionId
      || (prev.pending !== pending && (pending?.length ?? 0) > 0)
    )
    if (prev !== null && prev.pending !== pending && (pending?.length ?? 0) > 0) clearPendingRestore({ syncViewport: false })
    const disclosureActive = Date.now() < localDisclosureUntilRef.current
    const tailActivityChanged = sessionOrSendChanged || (prev !== null && !disclosureActive && (
      prev.contentRevision !== contentRevision
      || (!prev.running && running)
      || (prev.question !== question && Boolean(question))
    ))
    tailActivityRef.current = { activeSessionId, viewedSessionId, contentRevision, pending, running, question }
    if (tailActivityChanged) {
      localInteractUntilRef.current = 0
      compactRevealRef.current = null
      if (sessionOrSendChanged) localDisclosureUntilRef.current = 0
      suppressColumnPinRef.current = false
    }
    const node = scrollerRef.current
    if (!node || messageJump || stopJumpCentering.current) return
    if (!isRoom && dmVisibleRef.current.preparing) return
    if (restorePosition(node)) return
    if (keep.current !== null) {
      writeScrollTop(node, node.scrollHeight - keep.current)
      keep.current = null
    } else if (follow.current && !suppressColumnPinRef.current && Date.now() >= localInteractUntilRef.current) {
      pinTail(node)
    }
    if (!follow.current && !userBrokeFollowRef.current && node.scrollHeight - node.scrollTop - node.clientHeight < FOLLOW_PX) {
      follow.current = true
      setFollowing(true)
    }
  }, [activeSessionId, viewedSessionId, contentRevision, contentLoading, pending, running, question, scrollerRef, messageJump, pinTail, restorePosition, isRoom])

  useLayoutEffect(() => {
    const node = scrollerRef.current
    if (!node || messageJump || typeof ResizeObserver !== 'function') return undefined
    const column = node.querySelector?.(':scope > .dsb-column')
    if (!column) return undefined
    let wasHidden = node.clientHeight === 0 || node.clientWidth === 0
    wasHiddenRef.current = wasHidden
    const observer = new ResizeObserver((entries) => {
      if (keep.current !== null || stopJumpCentering.current) return
      // A hidden conversation seat (`display: none`) collapses scrollHeight/clientHeight/scrollTop
      // to 0; never treat that transient zero box as reaching the tail or overwriting last offsets.
      if (node.clientHeight === 0 || node.clientWidth === 0) {
        wasHidden = true
        wasHiddenRef.current = true
        return
      }
      const revealed = wasHidden
      wasHidden = false
      wasHiddenRef.current = false
      const prevEnd = lastScrollEndRef.current
      const end = scrollEnd(node)
      let top = node.scrollTop ?? 0
      let dist = end - top
      const now = Date.now()
      const scrollerResized = Array.isArray(entries) && entries.some(entry => entry.target === node)
      const localActive = now < localInteractUntilRef.current
      if (follow.current) {
        if (!scrollerResized && (localActive || suppressColumnPinRef.current)) {
          if (end !== prevEnd) {
            const reveal = compactRevealRef.current
            if (reveal && now < reveal.until && end > prevEnd && dist > 1 && node.contains?.(reveal.el)
              && typeof node.getBoundingClientRect === 'function' && typeof reveal.el.getBoundingClientRect === 'function') {
              const sRect = node.getBoundingClientRect()
              const cRect = reveal.el.getBoundingClientRect()
              const cs = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
              const padTop = Number.parseFloat(cs?.scrollPaddingTop)
              const topSafe = sRect.top + (Number.isFinite(padTop) && padTop > 0 ? padTop : 68)
              const bottomSafe = sRect.bottom - readComposerInset(cs) - 14
              const overflow = cRect.bottom - bottomSafe
              const maxShift = Math.max(0, cRect.top - topSafe)
              const shift = overflow > 1 ? Math.min(overflow, dist, maxShift) : 0
              if (shift > 0.5) {
                writeScrollTop(node, Math.min(end, top + shift))
                top = node.scrollTop ?? 0
                dist = end - top
              }
            }
            lastScrollEndRef.current = end
            lastScrollTopRef.current = top
            if (dist > 1) {
              suppressColumnPinRef.current = true
              const disclosure = end > prevEnd && now < localDisclosureUntilRef.current
              if (disclosure || dist >= FOLLOW_PX) {
                if (disclosure) userBrokeFollowRef.current = true
                if (deferHeadRef.current && keep.current === null) keep.current = node.scrollHeight - top
                notifyBreakFollow()
                follow.current = false
                setFollowing(prev => (prev ? false : prev))
              }
            } else {
              suppressColumnPinRef.current = false
            }
          }
          if (end === 0) maybeAutoFillRef.current?.()
          return
        }
        if (end !== prevEnd) {
          suppressColumnPinRef.current = false
          pinTail(node, end)
        }
        if (end === 0) maybeAutoFillRef.current?.()
      } else {
        if (!revealed && pendingRestoreRef.current === null && typeof reconcileAnchorRef.current === 'function' && reconcileAnchorRef.current()) {
          top = node.scrollTop ?? 0
          dist = end - top
        }
        const liveSessionId = activeSessionIdRef.current
        const snap = lastVisibleSnapshotRef.current
        if (
          revealed
          && pendingRestoreRef.current === null
          && !viewingSubagentRef.current
          && liveSessionId
          && top <= 1
          && snap?.sessionId === liveSessionId
          && snap.atBottom === false
          && snap.scrollTop > 0
        ) {
          pendingRestoreRef.current = {
            sessionId: liveSessionId,
            scrollTop: snap.scrollTop,
            ...(snap.anchor ? { anchor: snap.anchor } : {}),
          }
          if (node.clientHeight > 0 && !dmVisibleRef.current.preparing) {
            restorePositionRef.current?.(node)
            maybeAdvanceAnchorRestoreRef.current?.()
          }
          return
        }
        lastScrollEndRef.current = end
        lastScrollTopRef.current = top
        if (pendingRestoreRef.current !== null) {
          if (node.clientHeight > 0 && !dmVisibleRef.current.preparing) {
            restorePositionRef.current?.(node)
            if (revealed) maybeAdvanceAnchorRestoreRef.current?.()
          }
          return
        }
        if (
          !viewingSubagentRef.current
          && liveSessionId
          && (snap?.sessionId !== liveSessionId || snap.atBottom !== false || Math.abs(snap.scrollTop - top) > 0.5)
        ) {
          const anchor = captureScrollAnchor(node)
          if (anchor || top > 0) {
            lastVisibleSnapshotRef.current = {
              sessionId: liveSessionId,
              atBottom: false,
              scrollTop: top,
              ...(anchor ? { anchor } : {}),
            }
          }
        }
        if ((end === 0 && !contentLoadingRef.current && !userBrokeFollowRef.current) || (!userBrokeFollowRef.current && dist < FOLLOW_PX) || (dist <= 1 && end < prevEnd)) {
          if (end === 0) pinTail(node, end)
          userBrokeFollowRef.current = false
          suppressColumnPinRef.current = end > 0 && dist > 1
          follow.current = true
          setFollowing(true)
          if (end === 0) maybeAutoFillRef.current?.()
        }
      }
    })
    const onRevealGroup = (event) => {
      event.preventDefault()
      if (keep.current !== null || stopJumpCentering.current || pendingRestoreRef.current !== null || messageJumpRef.current) return
      const shift = Number(event.detail?.shift) || 0
      if (shift > 0.5) writeScrollTop(node, Math.min(scrollEnd(node), (node.scrollTop ?? 0) + shift))
    }
    node.addEventListener?.('bt:reveal-group', onRevealGroup)
    observer.observe(column)
    observer.observe(node)
    return () => {
      node.removeEventListener?.('bt:reveal-group', onRevealGroup)
      observer.disconnect()
    }
  }, [messageJump, scrollerRef, pinTail])
  useTailEase(scrollerRef, activeSessionId, writeScrollTop, [messageJump, pinTail])

  const onScroll = () => {
    const node = scrollerRef.current
    if (!node || messageJump || stopJumpCentering.current) return
    // Ignore transient zero-box scroll events fired while a conversation seat is `display: none`.
    if (node.clientHeight === 0 || node.clientWidth === 0) {
      wasHiddenRef.current = true
      return
    }
    if (programmaticScrollRef.current) return
    const top = node.scrollTop ?? 0
    if (wasHiddenRef.current && top <= 1 && !follow.current && lastVisibleSnapshotRef.current?.sessionId === activeSessionId && lastVisibleSnapshotRef.current.atBottom === false && lastVisibleSnapshotRef.current.scrollTop > 0) {
      return
    }
    wasHiddenRef.current = false
    const delta = top - lastScrollTopRef.current
    const prevEnd = lastScrollEndRef.current
    const end = scrollEnd(node)
    const visible = node.clientHeight > 0 && node.clientWidth > 0
    const grew = end > prevEnd
    lastScrollTopRef.current = top
    lastScrollEndRef.current = end
    const dist = end - top
    const localSuppress = suppressColumnPinRef.current || Date.now() < localInteractUntilRef.current
    // A queued scroll event can run before ResizeObserver exposes the new tail.
    if (follow.current && keep.current === null && !localSuppress && grew && delta >= 0 && dist > 1) {
      pinTail(node, end)
      return
    }
    let syncedPending = false
    // Upward user scrolling via scrollbar drag or non-wheel gestures (when scrollEnd did
    // not shrink-clamp scrollTop) breaks tail following so async image loads never yank back.
    if (delta < -0.5 && end >= prevEnd - 1 && dist > 1) {
      smoothScrollRef.current = null
      userBrokeFollowRef.current = true
      if (visible && pendingRestoreRef.current?.sessionId === activeSessionId) {
        syncedPending = clearPendingRestore().synced || syncedPending
      }
    }
    if (dist <= 1) suppressColumnPinRef.current = false
    // With a scroll range, a reader who scrolled away must travel back down to rejoin the tail.
    const pendingForActive = pendingRestoreRef.current?.sessionId === activeSessionId
    const atBottom = (end === 0 && keep.current === null && !pendingForActive) || (userBrokeFollowRef.current
      ? (dist <= 1 && delta > 0)
      : dist < FOLLOW_PX)
    // Ignore prepend-anchoring scroll shifts (e.g. EarlierParts keeping distance from end)
    // so they never cancel an active cross-part anchor restore before the row mounts.
    const isPrependShift = grew && Math.abs(delta - (end - prevEnd)) <= 2
    if (visible && pendingForActive && delta > 0.5 && end > 0 && !isPrependShift) {
      syncedPending = clearPendingRestore().synced || syncedPending
    }
    if (atBottom) {
      smoothScrollRef.current = null
      userBrokeFollowRef.current = false
    } else if (smoothScrollRef.current !== null) {
      // Keep following during an in-flight smooth scroll to bottom unless the user scrolls back up.
      if (top < smoothScrollRef.current.lastTop - 2 || Date.now() > smoothScrollRef.current.until) {
        smoothScrollRef.current = null
      } else {
        smoothScrollRef.current.lastTop = top
        return
      }
    }
    if (follow.current && !atBottom) notifyBreakFollow()
    follow.current = atBottom
    setFollowing(prev => (prev === atBottom ? prev : atBottom))
    if (visible && !viewingSubagent && activeSessionId && pendingRestoreRef.current?.sessionId !== activeSessionId) {
      const anchor = atBottom || syncedPending ? null : captureScrollAnchor(node)
      saveSnap(atBottom, top, anchor)
      rememberScrollPosition(activeSessionId, { atBottom, scrollTop: top, ...(anchor ? { anchor } : {}) })
    }
  }

  const noteFlowInteraction = (target, committed = false) => {
    const el = target?.nodeType === 1 ? target : target?.parentElement
    if (!el || typeof el.closest !== 'function') return
    if (!el.closest(INTERACTIVE_FLOW_SELECTOR)) return
    const compactGroup = el.closest('.bt-event-group-toggle')?.closest?.('.bt-event-group') ?? null
    if (compactGroup && follow.current) {
      const until = Date.now() + LOCAL_INTERACT_MS
      compactRevealRef.current = { el: compactGroup, until }
      localInteractUntilRef.current = until
      if (committed && !compactGroup.hasAttribute?.('data-open')) {
        localDisclosureUntilRef.current = until
      }
      return
    }
    if (running) {
      if (committed && el.closest(DISCLOSURE_TARGET_SELECTOR)) {
        const until = Date.now() + LOCAL_INTERACT_MS
        localInteractUntilRef.current = until
        localDisclosureUntilRef.current = until
      }
      return
    }
    localInteractUntilRef.current = Date.now() + LOCAL_INTERACT_MS
  }

  const onFlowPointerDownCapture = (event) => noteFlowInteraction(event.target, false)
  const onFlowClickCapture = (event) => noteFlowInteraction(event.target, true)
  const onFlowKeyDownCapture = (event) => {
    if (event.key === 'Enter' || event.key === ' ') noteFlowInteraction(event.target, true)
  }

  const onWheel = (event) => {
    if (event.deltaY < 0) {
      breakFollow(event.target)
    } else if (
      event.deltaY > 0
      && pendingRestoreRef.current?.sessionId === activeSessionId
      && !isInsideNestedScrollable(event.target, scrollerRef.current, 'down')
    ) {
      clearPendingRestore()
    }
  }

  const onTouchStart = (event) => {
    touchStartYRef.current = event.touches?.[0]?.clientY ?? null
  }

  const onTouchMove = (event) => {
    const y = event.touches?.[0]?.clientY
    if (touchStartYRef.current === null || typeof y !== 'number') return
    const dy = y - touchStartYRef.current
    if (dy > 4) {
      breakFollow(event.target)
    } else if (
      dy < -4
      && pendingRestoreRef.current?.sessionId === activeSessionId
      && !isInsideNestedScrollable(event.target, scrollerRef.current, 'down')
    ) {
      clearPendingRestore()
    }
  }

  const onTouchEnd = () => {
    touchStartYRef.current = null
  }

  const onTranscriptKeyDown = (event) => {
    // A focused control that handles the key itself (menus, radio groups, lists) does not scroll the transcript.
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    const tag = String(event.target?.tagName ?? '').toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return
    if (event.key === 'PageUp' || event.key === 'Home' || event.key === 'ArrowUp') {
      breakFollow(event.target)
    } else if (
      (event.key === 'PageDown' || event.key === 'End' || event.key === 'ArrowDown')
      && pendingRestoreRef.current?.sessionId === activeSessionId
      && !isInsideNestedScrollable(event.target, scrollerRef.current, 'down')
    ) {
      clearPendingRestore()
    }
  }

  const scrollToBottom = () => {
    stopJumpCentering.current?.()
    clearPendingRestore({ syncViewport: false })
    localInteractUntilRef.current = 0
    localDisclosureUntilRef.current = 0
    compactRevealRef.current = null
    suppressColumnPinRef.current = false
    follow.current = true
    userBrokeFollowRef.current = false
    setFollowing(true)
    if (activeSessionId && !viewingSubagentRef.current) {
      saveSnap(true)
      rememberScrollPosition(activeSessionId, { atBottom: true, scrollTop: 0 })
    }
    const node = scrollerRef.current
    if (!node) return
    const end = scrollEnd(node)
    lastScrollEndRef.current = end
    if (typeof node.scrollTo === 'function' && !reducedMotion()) {
      smoothScrollRef.current = { lastTop: node.scrollTop, until: Date.now() + 1500 }
      node.scrollTo({ top: end, behavior: 'smooth' })
    } else {
      smoothScrollRef.current = null
      pinTail(node, end)
    }
  }

  const roomMatches = Boolean(room?.id) && roomChat.view.sessionId === room.id
  const dmMatches = dmChat.displaySessionId === viewedSessionId
  const busy = isRoom ? roomChat.view.loading : (dmChat.loading || dmChat.paging)
  const canAutoLoadEarlier = isRoom
    ? Boolean(roomMatches && roomChat.view.cursor && !roomChat.view.loading && !roomChat.refreshing && !roomChat.view.failed)
    : Boolean(dmMatches && dmChat.hasMore && !dmChat.loading && !dmChat.paging && !dmChat.pageFailed)
  const earlierCursorKey = isRoom
    ? (roomMatches ? roomCursorKey(roomChat.view.cursor) : null)
    : (dmMatches && pageBefore(dmChat.log) !== undefined ? String(pageBefore(dmChat.log)) : null)
  const autoLoadKey = isRoom
    ? (room?.id ? `room:${room.id}:${roomChat.view.windowEpoch ?? 0}` : '')
    : (viewedSessionId ? `dm:${viewedSessionId}:${dmChat.reloadEpoch}` : '')
  const freshAutoLoad = key => ({
    key,
    fillCount: 0,
    emptyScrollCount: 0,
    emptyScanActive: false,
    lastFillVisibleCount: null,
    lastFillHasEarlierBridge: false,
    tried: new Set(),
    pendingScrollBaseCount: null,
  })
  const autoLoadRef = useRef(freshAutoLoad(''))
  if (autoLoadRef.current.key !== autoLoadKey) autoLoadRef.current = freshAutoLoad(autoLoadKey)
  const resetAutoLoad = useCallback(() => { autoLoadRef.current = freshAutoLoad(autoLoadKey) }, [autoLoadKey])
  const loadEarlierRef = useRef(null)
  loadEarlierRef.current = (preserveScroll = true, options) => {
    const scroller = preserveScroll ? scrollerRef.current : undefined
    if (isRoom) {
      if (roomMatches && roomChat.view.cursor) void roomChat.load(roomChat.view.cursor, scroller)
    } else if (dmMatches && dmChat.hasMore) {
      void dmChat.loadEarlier(scroller, options)
    }
  }
  const jumpViewRef = useRef(viewedSessionId)
  useLayoutEffect(() => {
    const viewChanged = jumpViewRef.current !== viewedSessionId
    jumpViewRef.current = viewedSessionId
    if (!messageJump) {
      jumpProgress.current = null
      return undefined
    }
    const node = scrollerRef.current
    if (!node) return undefined
    if (viewingSubagent) {
      onSelectSubagentDepth(0)
      return undefined
    }
    if (viewChanged) return undefined
    const failed = isRoom ? roomChat.view.failed : (dmChat.failed || dmChat.pageFailed || dmChat.terminalError)
    if (jumpProgress.current?.target !== messageJump) {
      stopJumpCentering.current?.()
      jumpProgress.current = { target: messageJump, tried: new Set(), followedTail: follow.current, retryPreviousPage: busy || failed }
    }
    cancelRestoreSettle()
    pendingRestoreRef.current = null
    resolveAnchorRef.current?.clearRestorePending?.()
    follow.current = false
    smoothScrollRef.current = null
    keep.current = null
    setFollowing(false)
    const roomCursor = roomChat.view.cursor
    const cursor = isRoom
      ? (Number.isInteger(roomCursor?.part) ? `${roomCursor.part}:${roomCursor.beforeSeq ?? 'start'}` : null)
      : (pageBefore(dmChat.log) ?? null)
    const tried = jumpProgress.current.tried
    if (!busy && !failed) jumpProgress.current.retryPreviousPage = false
    const willRetry = !busy && failed && jumpProgress.current.retryPreviousPage
    const reachedTurnStart = !isRoom && dmChat.log.events.some(event => event.type === 'turn/start' && event.data?.turn === messageJump.turn)
    const unverifiedSyntheticDm = !isRoom && messageJump.synthetic && !messageJump.messageId && (dmChat.log.hasMore || failed)
    const allowFallback = reachedTurnStart || cursor == null || (failed && !willRetry) || tried.has(cursor)
    const row = busy || unverifiedSyntheticDm ? undefined : findMessageRow(node, messageJump, allowFallback)
    if (!row && willRetry) {
      jumpProgress.current.retryPreviousPage = false
      if (cursor !== null) loadEarlierRef.current(false)
      else if (isRoom) void roomChat.load(undefined)
      else dmChat.retry()
      return undefined
    }
    const step = messageJumpStep({ row, waiting: busy, failed, cursor }, tried)
    if (step === 'load' && tried.size < MAX_JUMP_PAGES) {
      tried.add(cursor)
      if (earlierCursorKey !== null) autoLoadRef.current.tried.add(earlierCursorKey)
      loadEarlierRef.current(false)
    } else if (step === 'found') {
      setJumpPinned(true)
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          keep.current = null
          stopJumpCentering.current = watchMessageCenter(node, row, () => {
            stopJumpCentering.current = undefined
            setJumpPinned(false)
          })
          highlightMessage(row, stopJumpCentering.current)
          actions.finishMessageJump(messageJump)
        })
      })
      return () => cancelAnimationFrame(frame)
    } else if (step === 'stop' || step === 'load') {
      if (jumpProgress.current.followedTail) {
        follow.current = true
        setFollowing(true)
      }
      const notice = failed || (cursor !== null && tried.has(cursor))
        ? t('Could not load earlier messages')
        : cursor !== null
          ? t('Message is further back; scroll up to load more')
          : t('Message not found in history')
      actions.notice?.(notice)
      actions.finishMessageJump(messageJump)
    }
    return undefined
  }, [messageJump, isRoom, busy, dmChat.log, dmChat.failed, dmChat.pageFailed, dmChat.terminalError, roomChat.view, viewedSessionId, viewingSubagent, onSelectSubagentDepth, actions, scrollerRef])

  const [roomTailWindow, setRoomTailWindow] = useState({ roomId: null, count: ROOM_TAIL_MOUNT_SIZE })
  const roomTotal = isRoom ? roomChat.view.items.length : 0
  const rawRoomMounted = roomTailWindow.roomId === room?.id ? roomTailWindow.count : ROOM_TAIL_MOUNT_SIZE
  const forceRoomFull = Boolean(messageJump) || !following
  const roomHydrated = forceRoomFull || rawRoomMounted === Infinity || (roomTotal > 0 && roomTotal <= ROOM_TAIL_MOUNT_THRESHOLD)
  const roomMounted = roomHydrated ? Infinity : rawRoomMounted
  const deferRoomHead = isRoom
    && !roomHydrated
    && roomTotal > ROOM_TAIL_MOUNT_THRESHOLD
    && roomMounted < roomTotal
    && typeof requestAnimationFrame === 'function'
    && globalThis.IS_REACT_ACT_ENVIRONMENT !== true
  if (isRoom) deferHeadRef.current = deferRoomHead

  const visibleCountOf = () => (isRoom ? roomChat.view.items.length : dmVisibleRef.current.count)
  maybeAutoFillRef.current = () => {
    const tracker = autoLoadRef.current
    const scroller = scrollerRef.current
    const visibleCount = visibleCountOf()
    const hasEarlierBridge = !isRoom && Boolean(dmVisibleRef.current.hasEarlierBridge)
    const isEmpty = isRoom
      ? roomChat.view.items.length === 0
      : (visibleCount === 0 && !hasEarlierBridge)
    const underfilled = isEmpty || Boolean(scroller && scroller.clientHeight > 0 && scroller.scrollHeight <= scroller.clientHeight + 1)
    if (!busy && !isEmpty && scroller?.clientHeight > 0 && !underfilled) {
      tracker.emptyScanActive = false
      tracker.lastFillVisibleCount = null
      tracker.lastFillHasEarlierBridge = false
    }
    if (!shouldAutoFillEarlier({
      messageJump: Boolean(messageJump),
      canAutoLoadEarlier,
      deferringHead: deferHeadRef.current || (!isRoom && dmVisibleRef.current.preparing),
      following: follow.current,
      isEmpty,
      scroller,
      cursorKey: earlierCursorKey,
      fillCount: tracker.fillCount,
      tried: tracker.tried,
      maxPages: MAX_AUTO_FILL_PAGES,
    })) return
    const stalledUnderfilled = !isRoom
      && underfilled
      && tracker.lastFillVisibleCount !== null
      && visibleCount <= tracker.lastFillVisibleCount
      && hasEarlierBridge === tracker.lastFillHasEarlierBridge
    if (!isRoom && (isEmpty || stalledUnderfilled)) tracker.emptyScanActive = true
    const useEmptyPageSize = !isRoom && (isEmpty || (tracker.emptyScanActive && underfilled))
    tracker.fillCount += 1
    tracker.tried.add(earlierCursorKey)
    tracker.lastFillVisibleCount = visibleCount
    tracker.lastFillHasEarlierBridge = hasEarlierBridge
    loadEarlierRef.current?.(false, useEmptyPageSize ? { maxMessages: EMPTY_AUTO_FILL_PAGE_SIZE } : undefined)
  }

  // While following the tail (`following === true`), automatically pull earlier pages when
  // the opening/current window has zero visible rows or does not fill the viewport yet.
  useEffect(() => {
    maybeAutoFillRef.current?.()
  }, [messageJump, canAutoLoadEarlier, following, isRoom, earlierCursorKey, contentRevision, deferRoomHead, autoLoadKey])

  // Auto-load the previous page when the user scrolls near the top, mirroring `EarlierParts`.
  // Gated on `!following` so tail-following filled views never trigger it; non-empty scrollback
  // stays unlimited while consecutive empty pages pause at `MAX_AUTO_FILL_PAGES` on `Load earlier`.
  useEffect(() => {
    const tracker = autoLoadRef.current
    if (!busy && tracker.pendingScrollBaseCount !== null) {
      const failed = isRoom ? roomChat.view.failed : dmChat.pageFailed
      if (!failed) {
        if (visibleCountOf() > tracker.pendingScrollBaseCount) tracker.emptyScrollCount = 0
        else tracker.emptyScrollCount += 1
      }
      tracker.pendingScrollBaseCount = null
    }
    if (messageJump || !canAutoLoadEarlier || following || earlierCursorKey === null || typeof IntersectionObserver !== 'function') return undefined
    if (tracker.emptyScrollCount >= MAX_AUTO_FILL_PAGES || tracker.tried.has(earlierCursorKey)) return undefined
    const topNode = earlierTopRef.current
    const rootNode = scrollerRef.current
    if (!topNode || !rootNode) return undefined
    const observer = new IntersectionObserver((entries) => {
      if (follow.current || pendingRestoreRef.current !== null) return
      const currentTracker = autoLoadRef.current
      if (currentTracker.emptyScrollCount >= MAX_AUTO_FILL_PAGES || currentTracker.tried.has(earlierCursorKey)) return
      if (entries.some(entry => entry.isIntersecting)) {
        currentTracker.tried.add(earlierCursorKey)
        currentTracker.pendingScrollBaseCount = visibleCountOf()
        loadEarlierRef.current?.(true)
      }
    }, { root: rootNode, rootMargin: '600px 0px 0px 0px' })
    observer.observe(topNode)
    return () => observer.disconnect()
  }, [messageJump, busy, canAutoLoadEarlier, following, isRoom, earlierCursorKey, contentRevision, roomChat.view.failed, dmChat.pageFailed, scrollerRef])

  // A bounded session log is restored from the tail after the 250-event cache eviction.
  // Page earlier records until the persisted anchor enters the loaded window, then let
  // `restorePosition` place it exactly. Stop on exhaustion/error/user action/switch.
  const maybeAdvanceAnchorRestore = useCallback(() => {
    const target = pendingRestoreRef.current
    if (!target || target.sessionId !== activeSessionId || !target.anchor || messageJump) {
      clearEarlierObserver()
      return
    }
    const node = scrollerRef.current
    if (!node || !(node.clientHeight > 0)) return
    if (contentLoading || !contentMatches) return
    if (!isRoom && (dmVisibleRef.current.preparing || deferHeadRef.current)) return
    const located = locateAnchorInLoaded(target.anchor)
    if (located.found) {
      clearEarlierObserver()
      // If a child layout flush (e.g. `useTurnFacts` hydrating `BtwTurnTail` / `LearningTurnTail`)
      // mounted the anchor after `SessionTranscript`'s `useLayoutEffect` ran, position it now.
      if ((located.el || (target.positionAttempts ?? 0) === 0) && !restoreSettleRafRef.current) {
        restorePositionRef.current?.(node)
      }
      return
    }
    if (located.collapsed) {
      clearEarlierObserver()
      target.exhausted = true
      restorePositionRef.current?.(scrollerRef.current)
      return
    }
    if (target.exhausted) {
      clearEarlierObserver()
      restorePositionRef.current?.(scrollerRef.current)
      return
    }
    if (busy) return
    const anchorSession = anchorSessionOf(target.anchor)
    const crossPart = !isRoom && Boolean(anchorSession) && Boolean(dmDisplaySessionId) && anchorSession !== dmDisplaySessionId
    if (crossPart && !dmChat.hasMore && !dmChat.pageFailed) {
      const ctrl = earlierCtrlRef.current
      if (ctrl && ctrl.sessionId === dmDisplaySessionId) {
        clearEarlierObserver()
        if (ctrl.loading) return
        if (ctrl.hasMore && !ctrl.failed) {
          if ((target.attempts ?? 0) < MAX_RESTORE_PAGES) {
            if (ctrl.loadMore()) {
              target.attempts = (target.attempts ?? 0) + 1
              return
            }
            if (ctrl.isBusy?.()) return
          }
        }
      } else if (typeof MutationObserver === 'function') {
        const earlierEl = node.querySelector?.('.bt-earlier')
        if (earlierEl?.getAttribute?.('aria-busy') === 'true') {
          if (earlierObserverRef.current?.__target !== earlierEl) {
            clearEarlierObserver()
            const observer = new MutationObserver(() => {
              if (earlierEl.getAttribute?.('aria-busy') === 'true') return
              clearEarlierObserver()
              const liveNode = scrollerRef.current
              if (liveNode) restorePositionRef.current?.(liveNode)
              maybeAdvanceAnchorRestoreRef.current?.()
            })
            observer.__target = earlierEl
            observer.observe(earlierEl, { attributes: true, attributeFilter: ['aria-busy'] })
            earlierObserverRef.current = observer
          }
          return
        }
      }
    }
    clearEarlierObserver()
    const catchUp = crossPart && dmChat.hasMore
    const used = catchUp ? (target.catchUpAttempts ?? 0) : (target.attempts ?? 0)
    // A live room refresh does not mean older history ran out. Queue the next page behind it once:
    // the room loader runs a queued page before another refresh, so steady messages can't starve it.
    const refreshingRoom = isRoom && roomChat.refreshing
    if (refreshingRoom && earlierCursorKey !== null && target.queuedPage === earlierCursorKey) return
    const canPage = canAutoLoadEarlier || (refreshingRoom && earlierCursorKey !== null && !roomChat.view.failed)
    if (!canPage || used >= (catchUp ? MAX_CROSS_PART_CATCHUP_PAGES : MAX_RESTORE_PAGES)) {
      const earlierCtrl = crossPart && earlierCtrlRef.current?.sessionId === dmDisplaySessionId ? earlierCtrlRef.current : null
      const hasOlderHistory = isRoom ? Boolean(roomChat.view.cursor) : Boolean(dmChat.hasMore || earlierCtrl?.hasMore)
      target.exhausted = true
      target.partialTail = hasOlderHistory
      if (hasOlderHistory && earlierCursorKey !== null) {
        autoLoadRef.current.tried.add(earlierCursorKey)
      }
      restorePositionRef.current?.(scrollerRef.current)
      return
    }
    if (catchUp) target.catchUpAttempts = used + 1
    else target.attempts = used + 1
    if (refreshingRoom) target.queuedPage = earlierCursorKey
    loadEarlierRef.current(false)
  }, [activeSessionId, isRoom, dmDisplaySessionId, dmChat.hasMore, dmChat.pageFailed, roomChat.view.cursor, roomChat.refreshing, earlierCursorKey, contentLoading, contentMatches, messageJump, canAutoLoadEarlier, busy, locateAnchorInLoaded, scrollerRef])
  const maybeAdvanceAnchorRestoreRef = useRef(maybeAdvanceAnchorRestore)
  maybeAdvanceAnchorRestoreRef.current = maybeAdvanceAnchorRestore
  const onEarlierState = useCallback(() => {
    const liveNode = scrollerRef.current
    const target = pendingRestoreRef.current
    if (!target || target.sessionId !== activeSessionIdRef.current) return
    if (liveNode) restorePositionRef.current?.(liveNode)
    maybeAdvanceAnchorRestoreRef.current?.()
  }, [scrollerRef])
  useEffect(() => {
    maybeAdvanceAnchorRestore()
  }, [maybeAdvanceAnchorRestore, viewedSessionId, contentRevision, dmMatches, roomMatches, dmChat.hasMore, dmChat.paging, dmChat.pageFailed, dmChat.loading, roomChat.view.cursor, roomChat.view.loading, roomChat.view.failed])

  const syncScrollAfterHydration = useCallback((alreadyAnchored = false) => {
    const node = scrollerRef.current
    if (!node || messageJump || stopJumpCentering.current) return false
    if (!isRoom && dmVisibleRef.current.preparing) return false
    if (!deferHeadRef.current) {
      const restored = restorePosition(node)
      if (restored) return restored
    }
    if (keep.current !== null) {
      if (!alreadyAnchored) {
        writeScrollTop(node, node.scrollHeight - keep.current)
      }
      keep.current = null
      // When virtualized (`alreadyAnchored === true`), let `SessionTranscript` run `applyScrollDrift`
      // so the anchored bubble compensates for the prepended slice instead of both sides skipping.
      return !alreadyAnchored
    } else if (follow.current) {
      if (suppressColumnPinRef.current || Date.now() < localInteractUntilRef.current) {
        const end = scrollEnd(node)
        const delta = end - lastScrollEndRef.current
        if (delta > 0) {
          writeScrollTop(node, Math.max(0, Math.min(end, (node.scrollTop ?? 0) + delta)))
        } else {
          lastScrollEndRef.current = end
          lastScrollTopRef.current = node.scrollTop ?? 0
        }
      } else {
        pinTail(node)
      }
      if (!deferHeadRef.current) maybeAutoFillRef.current?.()
    } else if (
      alreadyAnchored
      && contentMatches
      && !wasHiddenRef.current
      && !viewingSubagentRef.current
      && pendingRestoreRef.current === null
      && activeSessionId
      && activeSessionId === activeSessionIdRef.current
      && node.clientHeight > 0
      && node.clientWidth > 0
    ) {
      // After a virtualized slice slides across a blank top/bottom spacer (large jump or
      // post-cancel `syncViewport()`), replace any missing or off-screen fallback anchor
      // (both `firstBelow` below the viewport and `last` above the viewport with `offset < 0`)
      // with the newly mounted visible row.
      const curTop = node.scrollTop ?? 0
      const snap = lastVisibleSnapshotRef.current?.sessionId === activeSessionId ? lastVisibleSnapshotRef.current : null
      const existing = scrollPositionCache.get(activeSessionId)
      const needsRefresh = entry => entry?.atBottom === false
        && Math.abs(entry.scrollTop - curTop) <= 1
        && (!entry.anchor || !isAnchorVisibleInViewport(node, entry.anchor, true))
      if (needsRefresh(snap) || needsRefresh(existing)) {
        const anchor = captureScrollAnchor(node)
        if (anchor && isAnchorVisibleInViewport(node, anchor, true)) {
          saveSnap(false, curTop, anchor)
          if (needsRefresh(existing)) {
            rememberScrollPosition(activeSessionId, { atBottom: false, scrollTop: curTop, anchor })
          }
        }
      }
    }
    return false
  }, [scrollerRef, messageJump, pinTail, restorePosition, isRoom, activeSessionId, contentMatches])
  const onProgrammaticScroll = useCallback((delta) => {
    const node = scrollerRef.current
    if (!node || !Number.isFinite(delta) || delta === 0) return
    lastScrollTopRef.current = node.scrollTop ?? (lastScrollTopRef.current + delta)
    lastScrollEndRef.current = scrollEnd(node)
  }, [scrollerRef])
  const onDmDeferState = useCallback((deferring, _mounted, visibleCount = 0, hasEarlierBridge = false, preparing = false) => {
    const wasPreparing = dmVisibleRef.current.preparing
    const nextPreparing = Boolean(preparing)
    deferHeadRef.current = deferring
    dmVisibleRef.current = { count: visibleCount, hasEarlierBridge, preparing: nextPreparing }
    // `SessionTranscript` clears `preparing` locally without re-rendering `Transcript`; resume any
    // waiting anchor paging / exhaustion fallback on a microtask once the hidden seat reveals.
    if (wasPreparing && !nextPreparing) {
      queueMicrotask(() => {
        if (!dmVisibleRef.current.preparing) {
          maybeAdvanceAnchorRestoreRef.current?.()
          maybeAutoFillRef.current?.()
        }
      })
    }
  }, [])
  const cachedRestoreEntry = !messageJump && !viewingSubagent && activeSessionId ? scrollPositionCache.get(activeSessionId) : null
  const cachedInitialScrollTop = cachedRestoreEntry && cachedRestoreEntry.atBottom === false && Number.isFinite(cachedRestoreEntry.scrollTop)
    ? cachedRestoreEntry.scrollTop
    : undefined
  const initialScrollTop = messageJump
    ? undefined
    : pendingRestoreRef.current?.sessionId === activeSessionId
      ? pendingRestoreRef.current.scrollTop
      : ((restoreInitSessionRef.current !== activeSessionId || returningFromSubagent) ? cachedInitialScrollTop : undefined)
  const activePendingAnchor = pendingRestoreRef.current?.sessionId === activeSessionId
    ? pendingRestoreRef.current.anchor
    : ((restoreInitSessionRef.current !== activeSessionId || returningFromSubagent) ? normalizeScrollAnchor(cachedRestoreEntry?.anchor) : null)
  const activePendingAnchorSession = anchorSessionOf(activePendingAnchor)
  const forceEarlierParts = Boolean(
    !isRoom
    && !messageJump
    && activePendingAnchorSession
    && dmDisplaySessionId
    && activePendingAnchorSession !== dmDisplaySessionId,
  )

  const initialLoading = () => h('span', { className: 'dsb-initial-loading', role: 'status' }, h(Shimmer, null, t('Loading…')))
  const earlier = isRoom
    ? (roomChat.view.loading && roomMatches ? h(Shimmer, null, t('Loading earlier messages…'))
      : roomChat.view.loading && !roomMatches
        ? initialLoading()
      : roomChat.view.failed && (roomMatches || roomChat.view.sessionId === null)
        ? h('button', {
          type: 'button',
          className: 'bt-soft',
          onClick: () => {
            resetAutoLoad()
            void roomChat.load(
              roomChat.view.refreshFailed ? undefined : (roomChat.view.cursor ?? undefined),
              scrollerRef.current,
              Boolean(roomChat.view.refreshFailed && roomChat.view.items.length > 0),
              { incremental: false },
            )
          },
        }, t('Couldn’t load earlier messages · Retry'))
        : roomMatches && roomChat.view.cursor
          ? h('button', {
            type: 'button',
            className: 'bt-soft',
            onClick: () => {
              resetAutoLoad()
              void roomChat.load(roomChat.view.cursor, scrollerRef.current)
            },
          }, t('Load earlier'))
          : null)
    : (dmMatches && dmChat.paging ? h(Shimmer, null, t('Loading earlier messages…'))
      : dmMatches && dmChat.loading && !sessionBlank && dmChat.log?.header === null && (dmChat.log?.events?.length ?? 0) === 0
        ? initialLoading()
      : dmMatches && dmChat.pageFailed
        ? h('button', {
          type: 'button',
          className: 'bt-soft',
          onClick: () => {
            resetAutoLoad()
            void dmChat.loadEarlier(scrollerRef.current)
          },
        }, t('Couldn’t load earlier messages · Retry'))
        : dmMatches && dmChat.hasMore
          ? h('button', {
            type: 'button',
            className: 'bt-soft',
            onClick: () => {
              resetAutoLoad()
              void dmChat.loadEarlier(scrollerRef.current)
            },
          }, t('Load earlier'))
          : null)

  const hasRecoveryCard = !isRoom
    && !viewingSubagent
    && viewedSessionId === activeSessionId
    && dmChat.terminalError?.code === 'bot/session-corrupt'
    && hasCorruptRecord
  const sessionNotice = !isRoom && !hasRecoveryCard && (dmChat.terminalError || dmChat.failed)
    ? h('div', { className: 'dsb-session-error', role: 'alert' },
      h('span', null, dmChat.terminalError?.code === 'bot/stream-overflow'
        ? t('Live updates paused: message too large')
        : dmChat.terminalError ? t('Session unavailable') : t('Couldn’t load this conversation')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: dmChat.retry }, t('Retry')))
    : null

  const renderRoomUserAttachments = useCallback((row) => {
    const blocks = [
      ...(Array.isArray(row.imageRefs) ? row.imageRefs.map(ref => ({ type: 'image', attachment: ref })) : []),
      ...(Array.isArray(row.fileRefs) ? row.fileRefs.map(ref => ({ type: 'file', attachment: ref })) : []),
    ]
    if (blocks.length === 0) return null
    return h(UserAttachments, { attachments: blocks, sessionId: row.sessionId ?? activeSessionId })
  }, [activeSessionId])

  const scopeRoomTarget = (target, extra) => (typeof target === 'string'
    ? { path: target, sessionId: activeSessionId, ...extra }
    : { ...target, sessionId: target?.sessionId ?? activeSessionId, ...extra })
  const openRoomFile = useMemo(
    () => (typeof actions?.openFile === 'function' ? target => actions.openFile(scopeRoomTarget(target)) : undefined),
    [actions, activeSessionId],
  )
  const revealRoomFolder = useMemo(() => (typeof actions?.revealFolder === 'function'
    ? target => actions.revealFolder(scopeRoomTarget(target))
    : openRoomFile ? target => openRoomFile(scopeRoomTarget(target, { isDir: true })) : undefined), [actions, activeSessionId, openRoomFile])
  const roomMentionBots = useMemo(
    () => (Array.isArray(roster?.bots) ? mentionableBots(roster, activeSessionId) : []),
    [roster, activeSessionId],
  )
  const renderRoomUserText = useCallback(({ text, fullText, time, mentionRefs, revealedSecrets, onToggleSecret }) => h(UserMessageText, {
    text,
    fullText,
    time,
    mentionRefs,
    bots: roomMentionBots,
    revealedSecrets,
    onToggleSecret,
    onOpenBot: actions?.openSession,
    onOpenFile: openRoomFile,
    onRevealFolder: revealRoomFolder,
  }), [roomMentionBots, actions, openRoomFile, revealRoomFolder])

  const subagentProjection = dmChat.log?.projections?.values?.subagentCatalog
  const rootSubagentCatalog = useMemo(() => {
    if (isRoom || viewingSubagent) return null
    return resolveSubagentCatalog({
      events: dmChat.log?.events,
      projections: subagentProjection === undefined ? null : { values: { subagentCatalog: subagentProjection } },
    })
  }, [isRoom, viewingSubagent, dmChat.log?.events, subagentProjection])
  const rootSubagentCatalogKey = useMemo(
    () => (rootSubagentCatalog === null ? null : JSON.stringify(rootSubagentCatalog)),
    [rootSubagentCatalog],
  )
  useEffect(() => {
    if (typeof onSubagentCatalogChange !== 'function' || rootSubagentCatalog === null) return
    onSubagentCatalogChange(rootSubagentCatalog)
  }, [rootSubagentCatalogKey, onSubagentCatalogChange])

  const hasAgentMessages = isAgent && !isRoom && (
    (Array.isArray(dmChat.log?.events)
      && dmChat.log.events.some(ev => ev?.type === 'user/message' || ev?.type === 'assistant/message' || ev?.type === 'turn/start' || ev?.type === 'tool/call'))
    || resolvePendingInboxUsers(dmChat.log).length > 0
  )
  const showAgentHero = isAgent
    && (!dmChat.loading || sessionBlank)
    && !dmChat.failed
    && !dmChat.terminalError
    && !dmChat.hasMore
    && pending.length === 0
    && dmChat.log.writing === null
    && !hasAgentMessages
  const heroCwd = dmChat.log?.header?.cwd || roster.workspace || ''

  const [jumpPinned, setJumpPinned] = useState(false)
  useEffect(() => { setJumpPinned(false) }, [viewedSessionId])
  useLayoutEffect(() => {
    if (isRoom) syncScrollAfterHydration()
  }, [isRoom, roomMounted, deferRoomHead, syncScrollAfterHydration])
  useEffect(() => {
    if (isRoom && roomHydrated && rawRoomMounted !== Infinity) {
      setRoomTailWindow({ roomId: room?.id ?? null, count: Infinity })
      return undefined
    }
    if (!deferRoomHead) return undefined
    let cancelled = false
    let idleId = null
    let timerId = setTimeout(() => {
      timerId = null
      if (cancelled) return
      const step = () => {
        if (cancelled) return
        startTransition(() => {
          setRoomTailWindow((prev) => {
            const base = prev.roomId === room?.id ? prev.count : ROOM_TAIL_MOUNT_SIZE
            const next = base + ROOM_TAIL_HYDRATE_BATCH
            return { roomId: room?.id ?? null, count: next >= roomTotal ? Infinity : next }
          })
        })
      }
      if (typeof requestIdleCallback === 'function') idleId = requestIdleCallback(step, { timeout: 600 })
      else step()
    }, 60)
    return () => {
      cancelled = true
      if (timerId !== null) clearTimeout(timerId)
      if (idleId !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
    }
  }, [isRoom, deferRoomHead, roomHydrated, rawRoomMounted, room?.id, roomMounted, roomTotal])
  const visibleRoomItems = useMemo(() => {
    const base = deferRoomHead ? roomChat.view.items.slice(-roomMounted) : roomChat.view.items
    const pendingInbox = roomChat.view.pendingInbox
    if (!Array.isArray(pendingInbox) || pendingInbox.length === 0) return base
    const committedRids = new Set()
    for (const item of roomChat.view.items) {
      if (item?.kind === 'user' && typeof item.requestId === 'string' && item.requestId.trim() !== '') {
        committedRids.add(item.requestId.trim())
      }
    }
    const tail = pendingInbox.filter(item => !(
      typeof item?.requestId === 'string'
      && item.requestId.trim() !== ''
      && committedRids.has(item.requestId.trim())
    ))
    return tail.length > 0 ? [...base, ...tail] : base
  }, [deferRoomHead, roomChat.view.items, roomChat.view.pendingInbox, roomMounted])

  return h(Fragment, null,
    viewingSubagent ? h(SubagentLineageBar, {
      stack: subagentStack,
      rootLabel: name || t('Parent session'),
      running: dmChat.log.writing !== null,
      onBack: onPopSubagent,
      onSelectDepth: onSelectSubagentDepth,
    }) : null,
    h('div', {
      ref: scrollerRef,
      className: 'dsb-scroll',
      'data-bt-scroll': '',
      'data-bt-session': (isRoom ? sessionId : (dmChat.displaySessionId ?? viewedSessionId)) || undefined,
      'data-tail-ease': '',
      'data-bt-following-tail': following ? 'true' : 'false',
      'data-empty-hero': !viewingSubagent && showAgentHero ? '' : undefined,
      tabIndex: -1,
      onScroll,
      onWheel,
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onKeyDown: onTranscriptKeyDown,
    },
      !viewingSubagent && showAgentHero ? h(AgentEmptyHero, { cwd: heroCwd, sessionId: activeSessionId, actions, readOnly }) : null,
      h('div', { className: 'dsb-column' },
        earlier ? h('div', { ref: earlierTopRef, className: 'bt-earlier-top' }, earlier) : null,
        sessionNotice,
        h('div', {
          className: 'dsb-flow',
          'data-bt-flow': '',
          role: 'feed',
          'aria-label': name,
          'aria-busy': busy,
          onPointerDownCapture: onFlowPointerDownCapture,
          onClickCapture: onFlowClickCapture,
          onKeyDownCapture: onFlowKeyDownCapture,
        },
          !isRoom && dmChat.historyReloaded ? h('div', { key: 'history-reloaded', className: 'bt-time-sep', role: 'separator', 'data-bt-history-reloaded': '' }, t('Conversation history was reloaded')) : null,
          isRoom
            ? h(MemoChatRows, { items: visibleRoomItems, sessionId, roster, actions, useUi: hooks.useUi, clock: true, renderUserAttachments: renderRoomUserAttachments, renderUserText: renderRoomUserText })
            : h(SessionTranscript, {
              log: dmChat.log,
              sessionId: dmChat.displaySessionId ?? viewedSessionId,
              parent: viewingSubagent?.parentSessionId,
              mode: viewingSubagent?.mode,
              ancestors: subagentAncestors,
              bot,
              roster,
              actions,
              classic: isClassic,
              feed,
              readOnly: readOnly || subagentReadOnly,
              onOpenSubagent: onOpenSubagent,
              useUi: hooks.useUi,
              useRoster: hooks.useRoster,
              useWork,
              useTurnClock: hooks.useTurnClock,
              useHeldCards,
              useBrowserHolds,
              useBrowserTabs,
              useBrowserPages,
              useComputer,
              thinkingAt: dmChat.thinkingAt,
              hasMore: dmChat.hasMore,
              quietSeq: dmChat.quietSeq,
              reloadEpoch: dmChat.reloadEpoch,
              forceFullMount: Boolean(messageJump) || jumpPinned,
              forceEarlierParts,
              scrollerRef,
              following,
              initialScrollTop,
              followRef: follow,
              beforeBreakFollowRef,
              reconcileAnchorRef,
              onDeferState: onDmDeferState,
              onTailHydrated: syncScrollAfterHydration,
              onProgrammaticScroll,
              resolveAnchorRef,
              earlierRestoreRef: earlierCtrlRef,
              onEarlierState,
              registry,
            }),
          !subagentReadOnly ? h(PendingUserRows, { items: transcriptPending, sessionId: viewedSessionId, classic: isClassic, reconnecting: feedDisconnected }) : null,
          tail,
          // The Bot views' activity row (from the header pill) draws itself in here.
          !viewingSubagent ? h('div', { 'data-bt-running': '' }) : null))),
    !following ? h('button', {
      type: 'button',
      className: 'bt-to-bottom',
      'data-bt-to-bottom': '',
      'aria-label': t('Back to bottom'),
      title: t('Back to bottom'),
      onClick: scrollToBottom,
    }, h(ArrowDownIcon)) : null)
})
