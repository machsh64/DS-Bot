import type { ChatItem } from './items.tsx'
import type { DraftAttachment } from './composer.tsx'
import { roomHeadPart } from '../../team/chat-cache.ts'

// Row keys that stay the same when older pages load above or new rows arrive below,
// so the list moves rows instead of rebuilding them. A row is named by its sequence
// number or time; rows that share one are told apart by their order.
export function keysOf(items: ChatItem[]): string[] {
  const seen = new Map<string, number>()
  return items.map(item => {
    const base = item.localId !== undefined
      ? `local-${item.localId}`
      : item.kind === 'view' && (item.id !== undefined || item.callId !== undefined)
        ? `view-${item.id ?? item.callId}`
        : `${item.kind}-${item.seq ?? item.time ?? (item.kind === 'steps' ? `t${item.turn ?? ''}` : '')}`
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count === 0 ? base : `${base}#${count}`
  })
}

// Fast zero-allocation structural equality for JSON-shaped ChatItem trees, replacing
// `JSON.stringify(a) === JSON.stringify(b)` during page refresh reconciliation.
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return Number.isNaN(a) && Number.isNaN(b)
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
  }
  const aIsArr = Array.isArray(a)
  const bIsArr = Array.isArray(b)
  if (aIsArr !== bIsArr) return false
  if (aIsArr) {
    const arrA = a as unknown[]
    const arrB = b as unknown[]
    if (arrA.length !== arrB.length) return false
    for (let i = 0; i < arrA.length; i += 1) {
      if (!deepEqual(arrA[i], arrB[i])) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  let countA = 0
  for (const key in objA) {
    if (!Object.hasOwn(objA, key)) continue
    const valA = objA[key]
    if (valA === undefined) continue
    countA += 1
    if (!Object.hasOwn(objB, key)) return false
    if (!deepEqual(valA, objB[key])) return false
  }
  let countB = 0
  for (const key in objB) {
    if (!Object.hasOwn(objB, key)) continue
    if (objB[key] === undefined) continue
    countB += 1
  }
  return countA === countB
}

// A refreshed page reuses the item objects that did not change, so the memoized
// rows keep their identity and only new or changed rows render again.
export function keepSame(prev: ChatItem[], next: ChatItem[]): ChatItem[] {
  if (prev.length === 0 && next.length === 0) return prev
  const prevKeys = keysOf(prev)
  const known = new Map<string, ChatItem>()
  for (let i = 0; i < prev.length; i += 1) known.set(prevKeys[i], prev[i])
  const nextKeys = keysOf(next)
  let same = prev.length === next.length
  const merged = next.map((item, index) => {
    const old = known.get(nextKeys[index])
    if (old !== undefined && deepEqual(old, item)) {
      if (prev[index] !== old) same = false
      return old
    }
    same = false
    return item
  })
  return same ? prev : merged
}

type Head = string | number | null | undefined
interface OutboxWindow { head: Head; read: number; part?: number; beforeSeq?: number; singleSession?: boolean }

export function outboxWindow(head: Head, read: number, cursor: unknown, singleSession = false): OutboxWindow {
  const beforeSeq = typeof cursor === 'object' && cursor !== null && 'beforeSeq' in cursor ? cursor.beforeSeq : undefined
  return { head, read, part: roomHeadPart(cursor), singleSession, beforeSeq: typeof beforeSeq === 'number' ? beforeSeq : undefined }
}

// Unlike list keys, an echo's identity includes the part that owns its sequence.
// Room ledger rows supply their own session and carry the sequence in id.
function userRows(items: ChatItem[], window: OutboxWindow) {
  const rows: { item: ChatItem; key: string }[] = []
  const counts = new Map<string, number>()
  // A null cursor has no part identity: two different sessions can both return
  // one page. Positive part indices also identify archived pages whose response
  // carries the newest sessionId. Standalone agents always use their sessionId.
  const part = window.singleSession || !window.part ? window.head : window.part
  for (const item of items) {
    // Private chat rows can identify an IM relay. Room posts and round replies omit via.
    if (item.kind !== 'user' || item.via) continue
    const source = typeof window.head === 'number' ? item.sessionId ?? part : part
    const base = JSON.stringify([source, item.seq ?? item.id ?? item.time])
    const count = counts.get(base) ?? 0
    counts.set(base, count + 1)
    rows.push({ item, key: count === 0 ? base : `${base}#${count}` })
  }
  return rows
}

function journalSeq(item: ChatItem, head: Head) {
  if (item.seq !== undefined) return item.seq
  // Only room user rows use a journal sequence as their display id.
  return typeof head === 'number' && item.kind === 'user' ? Number(item.id) : NaN
}

export function sendBaseline(items: ChatItem[], window: OutboxWindow) {
  let lastSeq = window.beforeSeq ?? -1
  for (const item of items) {
    const seq = journalSeq(item, window.head)
    if (Number.isSafeInteger(seq)) lastSeq = Math.max(lastSeq, seq)
  }
  const known = new Set(userRows(items, window).map(row => row.key))
  return { head: window.head, part: window.part, read: window.read, lastSeq, known }
}

export interface Outgoing {
  item: ChatItem
  attachments: DraftAttachment[]
  sessionId: string
  agentId?: string
  attempt?: ReturnType<typeof sendBaseline>
  confirmedAfter?: number
}

// Older hosts can omit the send requestId. An identical unmarked message
// from another device can also look like the phone's echo.
function sameMessage(item: ChatItem, sent: ChatItem): boolean {
  const files = item.fileRefs ?? []
  const sentFiles = sent.fileRefs ?? []
  return (item.text ?? '').trim() === (sent.text ?? '').trim()
    && (item.imageRefs?.length ?? item.images ?? 0) === (sent.localImages?.length ?? 0)
    && files.length === sentFiles.length
    && files.every((file, index) => file.name === sentFiles[index]?.name)
}

export function reconcileOutbox(pending: Outgoing[], items: ChatItem[], window: OutboxWindow, archived = false): Outgoing[] {
  const rows = userRows(items, window)
  const byRequest = new Map(pending.map(entry => [entry.item.localId, entry]))
  const identified = new Set(rows.map(({ item }) => item.requestId))
  const remaining = new Set(pending)
  const consumed: string[] = []
  for (const { item, key } of rows) {
    const seq = journalSeq(item, window.head)
    let match: Outgoing | undefined
    if (item.requestId !== undefined) {
      const entry = byRequest.get(item.requestId)
      if (entry !== undefined && remaining.has(entry)) match = entry
    } else for (const entry of remaining) {
      const from = entry.attempt
      if (from === undefined || from.known.has(key) || (entry.item.localId !== undefined && identified.has(entry.item.localId)) || !sameMessage(item, entry.item)) continue
      if (archived) {
        if (entry.confirmedAfter === undefined || window.read <= entry.confirmedAfter
          || from.part === undefined || window.part === undefined || window.part < from.part) continue
        // Only a journal sequence can order an archived row within the sending part.
        if (window.part === from.part && (window.head !== from.head || !Number.isSafeInteger(seq) || seq <= from.lastSeq)) continue
      }
      // A slow read can return a later part. Use journal order when the host
      // identifies the parts, and read order when the rows cannot be ordered.
      if (!window.singleSession && window.part !== undefined && from.part !== undefined && window.part !== from.part) {
        if (window.part < from.part) continue
      } else {
        const samePart = archived ? window.part === from.part : window.head === from.head
        const comparable = samePart && Number.isSafeInteger(seq)
        if (comparable ? seq <= from.lastSeq : window.read <= from.read) continue
      }
      match ??= entry
      // Prefer a live send. A failed one can still echo if only its acknowledgment was lost.
      if (entry.item.local !== 'failed') { match = entry; break }
    }
    if (match !== undefined) {
      remaining.delete(match)
      consumed.push(key)
    }
  }
  if (consumed.length === 0) return pending
  // An unmatched row from a stale read may still confirm a send on a fresh read.
  return Array.from(remaining, entry => entry.attempt === undefined ? entry : {
    ...entry, attempt: { ...entry.attempt, known: new Set([...entry.attempt.known, ...consumed]) },
  })
}

// A bare part cursor points to its end. The host returns earlier pages in descending order.
interface HistoryCursor { part: number; beforeSeq?: number }
function historyCursor(cursor: unknown): HistoryCursor | undefined {
  if (cursor === null || typeof cursor !== 'object' || !('part' in cursor)
    || typeof cursor.part !== 'number' || !Number.isSafeInteger(cursor.part) || cursor.part < 0) return undefined
  if (!('beforeSeq' in cursor)) return { part: cursor.part }
  return typeof cursor.beforeSeq === 'number' && Number.isSafeInteger(cursor.beforeSeq) && cursor.beforeSeq >= 0
    ? { part: cursor.part, beforeSeq: cursor.beforeSeq } : undefined
}

function later(a: HistoryCursor, b: HistoryCursor) {
  return a.part === b.part ? (a.beforeSeq ?? Infinity) > (b.beforeSeq ?? Infinity) : a.part > b.part
}

// An ack can mean "queued". If the latest page missed the echo, check at most one
// older page per refresh until we reach the send baseline. Never retire on a gap alone.
export function createOutboxHistory() {
  let batch: string | undefined
  let top: HistoryCursor | undefined
  let scan: { next: HistoryCursor; floor: HistoryCursor } | undefined
  return async (pending: Outgoing[], window: OutboxWindow, cursor: unknown,
    load: (cursor: HistoryCursor) => Promise<{ items: ChatItem[]; cursor: unknown } | undefined>) => {
    const tip = historyCursor(cursor)
    if (!tip) return
    let start = tip
    const ids: string[] = []
    for (const entry of pending) {
      const from = entry.attempt
      if (from?.part === undefined || entry.confirmedAfter === undefined || window.read <= entry.confirmedAfter) continue
      if (window.singleSession && window.head !== from.head) continue
      const baseline = { part: from.part, beforeSeq: from.lastSeq + 1 }
      if (later(start, baseline)) start = baseline
      ids.push(entry.item.localId!)
    }
    if (!ids.length) return
    const key = JSON.stringify(ids)
    if (key !== batch) {
      batch = key
      top = scan = undefined
    }
    if (!scan) {
      const floor = top ?? start
      if (!later(tip, floor)) return
      scan = { next: tip, floor }
      top = tip
    }
    const probe = scan.next
    const page = await load(probe)
    if (!page) return
    const previous = historyCursor(page.cursor)
    if (previous && later(probe, previous) && later(previous, scan.floor)) scan.next = previous
    else scan = undefined
    const from = pending.find(entry => entry.attempt?.part === probe.part)?.attempt
    const head = typeof window.head === 'number' ? probe.part : (probe.part === window.part ? window.head : from?.head)
    return { items: page.items, window: { ...window, head, part: probe.part } }
  }
}
