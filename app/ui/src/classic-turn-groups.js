// Classic Agent per-turn process folding split out of eager session-transcript.js so
// Bot-mode cold start never ships Classic TurnProcessBar grouping logic.
const PROCESS_STEP_KINDS = new Set(['tool', 'assistant', 'context'])

function isClosingAnswerRow(row) {
  return row?.kind === 'assistant' && ((row.texts?.length ?? 0) > 0 || (row.images?.length ?? 0) > 0)
}

/**
 * Groups settled/live Classic-mode rows per turn so intermediate steps (tool calls,
 * pre-answer assistant/reasoning rows, and turn-scoped context injections) fold behind
 * a collapsible `TurnProcessBar` while keeping user messages, the closing final answer,
 * deliverables, changes, and errors outside — matching official DSH's Turn folding.
 */
export function groupClassicTurnRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return []

  // Collect per-turn metadata (closed tail, errors, input boundaries, last tool / closing answer positions).
  const turnMeta = new Map()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!Number.isInteger(row?.turn)) continue
    let info = turnMeta.get(row.turn)
    if (!info) {
      info = {
        turn: row.turn,
        tail: null,
        hasError: false,
        failed: false,
        stopped: false,
        firstProcessEvidenceIdx: -1,
        openingInputIdx: -1,
        hasInterleavedInput: false,
        lastToolIdx: -1,
        closingAnswerIdx: -1,
        minTime: Infinity,
        maxTime: -Infinity,
      }
      turnMeta.set(row.turn, info)
    }
    const startTs = Number.isFinite(row.block?.callTime) ? row.block.callTime : row.time
    if (Number.isFinite(startTs) && startTs < info.minTime) info.minTime = startTs
    if (Number.isFinite(row.time) && row.time > info.maxTime) info.maxTime = row.time
    if (row.kind === 'turn-tail') {
      info.tail = row
      if (row.turnInfo?.failed === true) { info.hasError = true; info.failed = true }
      if (row.turnInfo?.aborted === true) { info.hasError = true; info.stopped = true }
      if (Number.isFinite(row.turnInfo?.start?.time) && row.turnInfo.start.time < info.minTime) {
        info.minTime = row.turnInfo.start.time
      }
      if (Number.isFinite(row.turnInfo?.end?.time) && row.turnInfo.end.time > info.maxTime) {
        info.maxTime = row.turnInfo.end.time
      }
    } else if (row.kind === 'turn-error') {
      info.hasError = true
      info.failed = true
    } else if (row.kind === 'user' || row.kind === 'turn-trigger') {
      if (info.firstProcessEvidenceIdx === -1) info.openingInputIdx = i
      else info.hasInterleavedInput = true
    } else if (row.kind === 'tool') {
      if (info.firstProcessEvidenceIdx === -1) info.firstProcessEvidenceIdx = i
      info.lastToolIdx = i
      if (row.block?.error?.code === 'interrupted') { info.hasError = true; info.stopped = true }
    } else if (row.kind === 'assistant') {
      if (info.firstProcessEvidenceIdx === -1) info.firstProcessEvidenceIdx = i
      if (isClosingAnswerRow(row)) info.closingAnswerIdx = i
    }
  }

  // Decide which rows belong to each turn's collapsible process group.
  const processIndicesByTurn = new Map()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!Number.isInteger(row?.turn) || !PROCESS_STEP_KINDS.has(row.kind)) continue
    const info = turnMeta.get(row.turn)
    if (!info || info.hasInterleavedInput) continue
    // Keep the closing final answer outside the process bar when it follows all tool calls.
    const hasClosingAnswer = info.closingAnswerIdx > info.lastToolIdx
    if (hasClosingAnswer && i === info.closingAnswerIdx) continue
    // Context injections arriving after the closing answer stay outside the folded process.
    if (row.kind === 'context' && hasClosingAnswer && i > info.closingAnswerIdx) continue
    let list = processIndicesByTurn.get(row.turn)
    if (!list) {
      list = []
      processIndicesByTurn.set(row.turn, list)
    }
    list.push(i)
  }

  const emittedTurnGroups = new Set()
  const groupedIndices = new Set()
  const groupAtFirstIndex = new Map()
  const groupAfterIndex = new Map()
  for (const [turn, indices] of processIndicesByTurn) {
    if (indices.length === 0) continue
    const info = turnMeta.get(turn)
    const groupRows = indices.map(idx => rows[idx])
    const toolCount = groupRows.filter(r => r.kind === 'tool').length
    const nonContextCount = groupRows.filter(r => r.kind !== 'context').length
    const contextCount = groupRows.length - nonContextCount
    const hasClosingAnswer = info.closingAnswerIdx > info.lastToolIdx
    // Skip wrapping a turn with zero tool calls and no closing answer (e.g. a lone streaming/thinking reply or standalone context).
    if (toolCount === 0 && !hasClosingAnswer) continue
    const running = info.tail === null
    const errored = info.hasError
    const tailStart = info.tail?.turnInfo?.start?.time
    const tailEnd = info.tail?.turnInfo?.end?.time
    const durationMs = Number.isFinite(tailStart) && Number.isFinite(tailEnd)
      ? Math.max(0, tailEnd - tailStart)
      : (Number.isFinite(info.minTime) && Number.isFinite(info.maxTime) && info.maxTime >= info.minTime
        ? info.maxTime - info.minTime
        : undefined)
    for (const idx of indices) groupedIndices.add(idx)
    const group = {
      kind: 'turn-process',
      key: `turn-process:${turn}`,
      turn,
      rows: groupRows,
      running,
      errored,
      failed: info.failed,
      stopped: info.stopped,
      toolCount,
      stepCount: nonContextCount,
      contextCount,
      durationMs,
    }
    // Always keep opening user/trigger inputs above the Turn process control (official DSH order).
    if (info.openingInputIdx !== -1 && indices[0] < info.openingInputIdx) {
      groupAfterIndex.set(info.openingInputIdx, group)
    } else {
      groupAtFirstIndex.set(indices[0], group)
    }
  }

  const out = []
  for (let i = 0; i < rows.length; i += 1) {
    const group = groupAtFirstIndex.get(i)
    if (group && !emittedTurnGroups.has(group.turn)) {
      emittedTurnGroups.add(group.turn)
      out.push(group)
      continue
    }
    if (groupedIndices.has(i)) continue
    out.push({ kind: 'row', row: rows[i] })
    const trailingGroup = groupAfterIndex.get(i)
    if (trailingGroup && !emittedTurnGroups.has(trailingGroup.turn)) {
      emittedTurnGroups.add(trailingGroup.turn)
      out.push(trailingGroup)
    }
  }
  return out
}

export function splitClassicTrailingOpenTurn(committed, live) {
  if (!Array.isArray(live) || live.length === 0) return { settled: committed, trailing: [] }
  const liveTurn = live.find(row => Number.isInteger(row?.turn))?.turn
  if (!Number.isInteger(liveTurn)) return { settled: committed, trailing: [] }
  let splitAt = committed.length
  for (let i = committed.length - 1; i >= 0; i -= 1) {
    const row = committed[i]
    if (row?.turn === liveTurn) splitAt = i
    else if (Number.isInteger(row?.turn) && row.turn !== liveTurn) break
    else if (row?.kind === 'turn-tail') break
  }
  if (splitAt === committed.length) return { settled: committed, trailing: [] }
  return { settled: committed.slice(0, splitAt), trailing: committed.slice(splitAt) }
}
