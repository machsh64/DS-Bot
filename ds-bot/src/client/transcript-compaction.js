// Pure presentation-layer transcript compaction shared by DM `SessionTranscript`,
// earlier-part / group `ChatRows`, and `GroupReplies`:
//   1. Collapse consecutive identical failures into one entry carrying `repeatCount`.
//   2. Group runs of >= 2 consecutive quiet system/collaboration events into one `event-group`.
//   3. Attach a same-turn DM `changes` row to its owning assistant reply as one changes group.
import { failedLearningProposalsForBot, mergeLearningProposals, proposalPlacement } from '../shared/learning-answer.js'
import { owningTurn, turnClosed } from './btw-model.js'
import { extractProviderReason, shouldShowProviderReason } from './diagnostics.js'
import { contentText, currentPart, isHiddenTurn, isScheduleChangeText, toolArgs, toolName } from './text.js'

const GAP_MS = 18e5
export const EVENT_TOOLS = new Set('message_bot,delegate_work,ask_back,answer_work,cancel_work,note_bot,stop_bot,create_bot,update_bot,create_group,update_group,delete_group,post_to_group,read_group_chat,bot_remember,bot_forget,remember,forget,wait_for_script,tool_search'.split(','))
export const CARD_TOOLS = new Set('group_relay,ask_user,request_secret,request_connector,mail_send,ask_user_question,show_view,browser_handoff,computer_handoff,open_canvas,open_reader'.split(','))
const FOLD_EVENTS = new Set('update,resume,retry,continue,schedule,report,request,reply,stopped,cancelled,note,ask_back,answer'.split(','))
const FOLD_RELAYS = new Set('goal,lookup,missed,admin-passed,resumed,cut,approval,working,folder,schedule,stopped,done'.split(','))
const MEM_OK = /^(?:Saved to|Updated in|Removed from|Already in) /
const GRP_OK = /^(?:Created group|Updated|Nothing changed in|Deleted|Posted in) "([^"]+)"/
const REQ_ID_TAIL = /\s*[([]\s*(?:request[-_ ]?id|x-request-id)\s*[:=]\s*[^\])]+[)\]]\s*$/i
export const isCua = n => n === 'cua' || n === 'cua_run_code' || n?.startsWith('cua_driver_native__') === true
const isDone = c => c?.kind === 'tool-result' || c?.phase === 'result'
const hasGap = (a, b, g) => Number.isFinite(a) && Number.isFinite(b) && (b - a) >= g
const unseenAt = (v, ts) => typeof v?.seen === 'number' && Number.isFinite(ts) && ts > v.seen && ts <= v.entered
const rowTime = r => (Number.isFinite(r?.time) ? r.time : r?.reply?.time)
const normErrMsg = raw => (typeof raw === 'string' ? raw.replace(REQ_ID_TAIL, '').replace(/\s+/g, ' ').trim() : '')

// Stable 64-bit digest used strictly for signature equality so non-detail-bearing errors
// (such as AUTH 403 content audits vs rejected API keys) never collide and never expose raw text.
const hashText = (s) => {
  let a = 0x811c9dc5
  let b = 0x9e3779b1
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charCodeAt(i)
    a = Math.imul(a ^ ch, 0x01000193) >>> 0
    b = Math.imul(b ^ ch, 0x85ebca6b) >>> 0
  }
  return `${a.toString(36)}_${b.toString(36)}`
}

export function walkCalls(root) {
  if (!root || typeof root !== 'object') return []
  const out = []
  const seen = new Set()
  const st = Array.isArray(root.computerGroup) ? [...root.computerGroup].reverse() : [root]
  while (st.length > 0) {
    const c = st.pop()
    if (!c || typeof c !== 'object' || seen.has(c.callId ?? c)) continue
    seen.add(c.callId ?? c)
    out.push(c)
    if (Array.isArray(c.subCalls)) for (let i = c.subCalls.length - 1; i >= 0; i -= 1) st.push(c.subCalls[i])
  }
  return out
}

const findBot = (roster, ref) => (ref && roster
  ? (roster.byId?.[ref] ?? roster.bots?.find(b => typeof b?.name === 'string' && b.name.toLowerCase() === String(ref).toLowerCase()))
  : undefined)

function isEventOnlyTool(block, roster, sid, turn) {
  if (!block || typeof block !== 'object' || (roster?.exchangeTurns && sid && isHiddenTurn(roster, sid, turn ?? block.turn))) return false
  let vis = 0
  for (const c of walkCalls(block)) {
    const n = toolName(c)
    if (CARD_TOOLS.has(n) || isCua(n)) return false
    if (!EVENT_TOOLS.has(n)) { if (!isDone(c)) return false; continue }
    if (!isDone(c) || c.isError === true) return false
    const { text: arg } = toolArgs(c)
    const res = contentText(c.content)
    if (n === 'create_bot') { if (findBot(roster, arg('name'))) vis += 1 }
    else if (n === 'update_bot') { if (!res.startsWith('Updated ')) return false; if (findBot(roster, arg('name')) || findBot(roster, arg('bot')) || (!arg('bot') && roster?.byId?.[sid])) vis += 1 }
    else if (n === 'read_group_chat') { if (roster?.rooms?.some(r => r?.name === arg('group'))) vis += 1 }
    else if (n.endsWith('_group') || n === 'post_to_group') { if (!GRP_OK.test(res)) return false; vis += 1 }
    else if (n.includes('remember') || n.includes('forget')) { if (!MEM_OK.test(res)) return false; vis += 1 }
    else vis += 1
  }
  return vis > 0
}

const isFoldSessionEv = (r, roster, sid) => Boolean(r && typeof r === 'object' && (
  r.kind === 'event'
    ? FOLD_EVENTS.has(r.eventKind) && !(r.eventKind === 'schedule' && typeof r.fullText === 'string' && r.fullText.trim() !== '')
    : r.kind === 'tool' && isEventOnlyTool(r.block, roster, sid, r.turn)
))

export const isWorkerWaiting = w => w?.status === 'needs_input' || w?.status === 'blocked'
// Under way, or stopped short of an end by a question.
export const isWorkerPending = w => isWorkerWaiting(w) || ['queued', 'starting', 'running', 'stopping'].includes(w?.status)
// The Bot's own reply covers a partial result, but a batch replies only once it
// closes. A failure or a failed tool always keeps its card as evidence.
export const isVisibleWorkerReceipt = w => Boolean(w?.report) && !isWorkerWaiting(w)
  && (!w.delivery || w.delivery === 'direct' || ['failed', 'needs_verification', 'stopped'].includes(w.status)
    || (w.status === 'partial' && ((w.delivery !== 'synthesize' && !(w.delivery === 'aggregate' && w.batchClosed)) || w.report.errors > 0)))

function learningProposalTurn(proposal, turns) {
  const placement = proposalPlacement(proposal, turns)
  return placement.kind === 'turn' ? placement.turn : undefined
}

function deriveTurnsFromRows(rows) {
  const turns = new Map()
  const bounds = new Map()
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue
    if (r.kind === 'turn-tail' && r.turnInfo && Number.isInteger(r.turnInfo.turn)) {
      turns.set(r.turnInfo.turn, r.turnInfo)
      continue
    }
    if (!Number.isInteger(r.turn)) continue
    let entry = bounds.get(r.turn)
    if (!entry) {
      entry = { turn: r.turn, minSeq: undefined, maxSeq: undefined, minTime: undefined, maxTime: undefined, closed: false }
      bounds.set(r.turn, entry)
    }
    if (Number.isFinite(r.seq)) {
      if (entry.minSeq === undefined || r.seq < entry.minSeq) entry.minSeq = r.seq
      if (entry.maxSeq === undefined || r.seq > entry.maxSeq) entry.maxSeq = r.seq
    }
    if (Array.isArray(r.seqs)) {
      for (const s of r.seqs) {
        if (!Number.isFinite(s)) continue
        if (entry.minSeq === undefined || s < entry.minSeq) entry.minSeq = s
        if (entry.maxSeq === undefined || s > entry.maxSeq) entry.maxSeq = s
      }
    }
    const ts = rowTime(r)
    if (Number.isFinite(ts)) {
      if (entry.minTime === undefined || ts < entry.minTime) entry.minTime = ts
      if (entry.maxTime === undefined || ts > entry.maxTime) entry.maxTime = ts
    }
    if (r.kind === 'turn-tail') entry.closed = true
  }
  for (const entry of bounds.values()) {
    if (turns.has(entry.turn)) continue
    if (entry.minSeq === undefined && entry.maxSeq === undefined && entry.maxTime === undefined) continue
    const startSeq = entry.minSeq ?? entry.maxSeq
    const endSeq = entry.maxSeq ?? entry.minSeq
    if (entry.closed) {
      turns.set(entry.turn, {
        turn: entry.turn,
        status: 'closed',
        ...(startSeq !== undefined ? { start: { seq: startSeq, ...(entry.minTime !== undefined ? { time: entry.minTime } : {}) } } : {}),
        end: {
          ...(endSeq !== undefined ? { seq: endSeq } : {}),
          ...(entry.maxTime !== undefined ? { time: entry.maxTime } : {}),
        },
      })
    } else if (startSeq !== undefined) {
      turns.set(entry.turn, {
        turn: entry.turn,
        status: 'open',
        start: { seq: startSeq, ...(entry.minTime !== undefined ? { time: entry.minTime } : {}) },
      })
    }
  }
  return turns
}

// Identifies closed turn numbers whose `turn-tail` row currently owns a visible
// BTW, Worker receipt, or Learning card (including client-retained failed Learning
// answers) so compaction never collapses/reorders rows across them and virtual scroll
// preserves non-zero heights for them.
export function visibleTurnTailSet(rows, roster, sessionId, knownTurns = null) {
  if (!Array.isArray(rows) || !roster || !sessionId || roster.roomsById?.[sessionId]) return null
  const bot = roster.byId?.[sessionId]
  if (!bot) return null
  const rawBtw = !roster?.ready ? null : roster.btwCards?.[bot.id]
  const btwCards = Array.isArray(rawBtw) ? rawBtw.filter(card => card && card.partId === sessionId) : []
  const onCurrentPart = currentPart(bot) === sessionId
  const rawLearning = onCurrentPart && Array.isArray(roster.learning?.[bot.id]) ? roster.learning[bot.id] : []
  const rawSettled = onCurrentPart && Array.isArray(roster.learningSettled?.[bot.id]) ? roster.learningSettled[bot.id] : []
  const rawFailed = onCurrentPart ? failedLearningProposalsForBot(bot.id) : []
  const learningCards = (rawLearning.length > 0 || rawSettled.length > 0 || rawFailed.length > 0)
    ? mergeLearningProposals(rawLearning, rawSettled, rawFailed)
    : []
  const workerTurns = []
  if (Array.isArray(bot.workers)) {
    for (const worker of bot.workers) {
      if (!worker || (worker.resultSessionId ?? worker.parentSessionId) !== sessionId) continue
      if (worker.resultTurn === null || !isVisibleWorkerReceipt(worker)) continue
      const turn = worker.resultTurn ?? worker.parentTurn
      if (Number.isInteger(turn)) workerTurns.push(turn)
    }
  }
  if (btwCards.length === 0 && learningCards.length === 0 && workerTurns.length === 0) return null

  const turns = (knownTurns && typeof knownTurns.values === 'function' && knownTurns.size > 0)
    ? knownTurns
    : deriveTurnsFromRows(rows)
  const visible = new Set(workerTurns)
  for (const card of btwCards) {
    if (turns.size > 0) {
      const owner = owningTurn(card, turns)
      if (owner && turnClosed(owner) && Number.isInteger(owner.turn)) visible.add(owner.turn)
      continue
    }
    const explicitTurn = Number.isInteger(card.turn) ? card.turn : (Number.isInteger(card.atTurn) ? card.atTurn : undefined)
    if (explicitTurn !== undefined) visible.add(explicitTurn)
    else return 'all'
  }
  for (const proposal of learningCards) {
    if (turns.size > 0) {
      const targetTurn = learningProposalTurn(proposal, turns)
      if (targetTurn !== undefined) visible.add(targetTurn)
      continue
    }
    if (Number.isInteger(proposal?.turn)) visible.add(proposal.turn)
    else return 'all'
  }
  return visible.size > 0 ? visible : null
}

function isInvisible(r, classic, showThinking, visibleTurnTails = null) {
  if (!r) return true
  if (r.kind === 'turn-tail') {
    if (visibleTurnTails === 'all') return false
    return !(visibleTurnTails !== null && Number.isInteger(r.turn) && visibleTurnTails.has(r.turn))
  }
  if (!classic && (r.kind === 'compaction' || r.kind === 'context')) return true
  if (!classic && r.kind === 'tool' && !walkCalls(r.block).some(c => { const n = toolName(c); return EVENT_TOOLS.has(n) || CARD_TOOLS.has(n) || isCua(n) })) return r.block?.kind === 'tool-result'
  return r.kind === 'assistant' && (r.texts?.length ?? 0) === 0 && (r.images?.length ?? 0) === 0 && !(showThinking && ((r.activity?.length ?? 0) > 0 || r.reasoning !== ''))
}

export function turnErrorSignature(e) {
  if (!e || typeof e !== 'object') return 'unknown\0\0'
  const c = typeof e.code === 'string' ? e.code.trim() : ''
  const s = e.status != null && e.status !== '' ? String(e.status) : ''
  const reason = shouldShowProviderReason(c, e.status, e.message) ? extractProviderReason(e.message, c, e.status) : ''
  const detail = reason !== '' ? reason : (() => { const m = normErrMsg(e.message); return m !== '' ? `h:${hashText(m)}` : '' })()
  return `${c}\0${s}\0${detail}`
}

export const groupFailureSignature = r => (!r || typeof r !== 'object' ? '' : `${r.botId ?? ''}\0${turnErrorSignature({ code: r.code, status: r.status, message: r.text })}`)
export const isFoldableRelay = r => Boolean(r && typeof r === 'object' && FOLD_RELAYS.has(r.kind) && !(r.kind === 'done' && r.changes !== undefined) && !(r.kind === 'schedule' && isScheduleChangeText(r.text)))
export const isFoldableChatEventRow = r => Boolean(r && typeof r === 'object' && (
  (r.kind === 'event'
    && FOLD_EVENTS.has(r.role)
    && !(r.role === 'schedule' && ((typeof r.text === 'string' && r.text.trim() !== '') || (typeof r.fullText === 'string' && r.fullText.trim() !== ''))))
  || (r.kind === 'relay' && isFoldableRelay(r.reply))
))

function collectRun(list, start, { gap = GAP_MS, skip, keep, match }) {
  const run = [list[start]]
  const bridged = []
  let lastTs = rowTime(list[start])
  let cur = start + 1
  while (cur < list.length) {
    let p = cur
    const step = []
    if (skip) while (p < list.length && skip(list[p], lastTs)) { if (!keep || keep(list[p])) step.push(list[p]); p += 1 }
    const next = list[p]
    const ts = rowTime(next)
    if (next && !hasGap(lastTs, ts, gap) && match(next, ts)) {
      bridged.push(...step); run.push(next)
      if (Number.isFinite(ts)) lastTs = ts
      cur = p + 1
    } else break
  }
  return { run, bridged, lastTs, end: cur - 1 }
}

export function compactSessionRows(rows, { classic = false, roster = null, sessionId = '', showThinking = false, firstUnreadKey = null, separatorGapMs = GAP_MS, turns = null } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows
  const visibleTurnTails = visibleTurnTailSet(rows, roster, sessionId, turns)
  const inv = r => isInvisible(r, classic, showThinking, visibleTurnTails)
  const isUnread = r => firstUnreadKey !== null && r?.key === firstUnreadKey
  const hostFailure = sessionId ? roster?.byId?.[sessionId]?.failures?.[sessionId] : undefined
  const errOf = r => (hostFailure !== undefined && hostFailure.turn === r?.turn ? { ...r.error, ...hostFailure } : r?.error)
  const afterErr = []
  let changed = false
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row?.kind !== 'turn-error') { afterErr.push(row); continue }
    const sig = turnErrorSignature(errOf(row))
    const { run, bridged, end } = collectRun(rows, i, {
      gap: separatorGapMs,
      skip: (r, lastTs) => !isUnread(r) && (inv(r) || (r?.kind === 'event' && (r.eventKind === 'continue' || r.eventKind === 'retry') && !hasGap(lastTs, rowTime(r), separatorGapMs))),
      keep: r => r?.kind !== 'event',
      match: r => !isUnread(r) && r.kind === 'turn-error' && turnErrorSignature(errOf(r)) === sig,
    })
    if (run.length > 1) {
      changed = true
      const latest = run[run.length - 1]
      afterErr.push({ ...latest, repeatCount: run.length, ...(isUnread(row) && latest.key !== firstUnreadKey ? { unreadHere: true } : {}) }, ...bridged)
      i = end
    } else afterErr.push(row)
  }
  if (classic) return changed ? afterErr : rows

  const afterEv = []
  for (let i = 0; i < afterErr.length; i += 1) {
    const row = afterErr[i]
    if (!isFoldSessionEv(row, roster, sessionId)) { afterEv.push(row); continue }
    const { run, bridged, lastTs, end } = collectRun(afterErr, i, {
      gap: separatorGapMs,
      skip: r => !isUnread(r) && inv(r),
      match: r => !isUnread(r) && isFoldSessionEv(r, roster, sessionId),
    })
    if (run.length >= 2) {
      changed = true
      afterEv.push({ kind: 'event-group', key: `event-group:${run[0].key}`, items: run, time: run[0].time, endTime: lastTs ?? run[0].time, ...(isUnread(run[0]) ? { unreadHere: true } : {}) }, ...bridged)
      i = end
    } else afterEv.push(row)
  }

  const out = afterEv.slice()
  for (let i = 0; i < out.length; i += 1) {
    const row = out[i]
    if (row?.kind !== 'assistant' || row.streaming || !Number.isInteger(row.turn) || ((row.texts?.length ?? 0) === 0 && (row.images?.length ?? 0) === 0)) continue
    let p = i + 1
    while (p < out.length && !isUnread(out[p]) && inv(out[p])) p += 1
    const next = out[p]
    if (next?.kind === 'changes' && next.turn === row.turn && !isUnread(next) && !hasGap(row.time, next.time, separatorGapMs)) {
      changed = true
      const groupTime = Number.isFinite(row.time) ? row.time : next.time
      out[p] = { ...next, attachedToAssistant: true, ...(Number.isFinite(groupTime) ? { groupTime } : {}) }
    }
  }
  return changed ? out : rows
}

function compactRelayList(list, o) {
  if (!Array.isArray(list) || list.length === 0) return list
  const pass1 = []
  let changed = false
  let unreadFail = false
  for (let i = 0; i < list.length; i += 1) {
    const cur = list[i]
    if (o.visit && !unreadFail && cur?.kind !== 'divider' && unseenAt(o.visit, rowTime(cur))) unreadFail = true
    if (!o.isFail(cur)) { pass1.push(cur); continue }
    const sig = groupFailureSignature(cur.reply)
    const { run, lastTs, end } = collectRun(list, i, {
      gap: o.gap,
      match: (r, ts) => o.isFail(r) && !(o.visit && !unreadFail && unseenAt(o.visit, ts)) && groupFailureSignature(r.reply) === sig,
    })
    if (run.length > 1) { changed = true; pass1.push(o.mergeFail(cur, run[run.length - 1], run.length, lastTs)); i = end }
    else pass1.push(cur)
  }
  const out = []
  let unreadEv = false
  for (let i = 0; i < pass1.length; i += 1) {
    const cur = pass1[i]
    if (o.visit && !unreadEv && cur?.kind !== 'divider' && unseenAt(o.visit, rowTime(cur))) unreadEv = true
    if (!o.isEv(cur)) { out.push(cur); continue }
    const { run, lastTs, end } = collectRun(pass1, i, {
      gap: o.gap,
      match: (r, ts) => o.isEv(r) && !(o.visit && !unreadEv && unseenAt(o.visit, ts)),
    })
    if (run.length >= 2) { changed = true; out.push(o.group(run, lastTs)); i = end }
    else out.push(cur)
  }
  return changed ? out : list
}

export const compactChatRows = (rows, { visit = null, separatorGapMs = GAP_MS } = {}) => compactRelayList(rows, {
  visit, gap: separatorGapMs,
  isFail: r => r?.kind === 'relay' && r.reply?.kind === 'failed',
  isEv: isFoldableChatEventRow,
  mergeFail: (a, b, repeatCount, end) => ({ ...b, reply: { ...b.reply, repeatCount }, time: rowTime(a) ?? rowTime(b), end: end ?? rowTime(b) }),
  group: (items, end) => ({ kind: 'event-group', items, time: rowTime(items[0]), end: end ?? rowTime(items[0]) }),
})

export const compactGroupReplies = (stacked, { separatorGapMs = GAP_MS } = {}) => compactRelayList(stacked, {
  gap: separatorGapMs,
  isFail: e => e?.reply?.kind === 'failed',
  isEv: e => isFoldableRelay(e?.reply),
  mergeFail: (_a, b, repeatCount) => ({ ...b, reply: { ...b.reply, repeatCount } }),
  group: items => ({ kind: 'event-group', index: items[0].index, items }),
})
