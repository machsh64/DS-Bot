// Lossless cold-cache surface compaction for DS Bot sessions.
// Runs ONLY at cold-cache wakeups (`!isSessionPrefixWarm(session)`) so active
// KV prefix caches are never invalidated. Every replacement preserves the raw
// durable event log for human transcripts and `read_own_chat({ call_id })`
// while folding purely redundant or reloadable working-context payloads:
//   1. Stale loaded `<skill_content>` blocks (reloadable verbatim via `skill(name)`).
//   2. Superseded duplicate `read` outputs for files later re-read or mutated.
//   3. Stale oversized read-only exploration lists (`glob`, `grep`, `list_bots`, `web_search`).
//   4. Earlier `skill-catalog` snapshots strictly superseded by a newer complete catalog.
import { isAbsolute, normalize as normalizePath, resolve as resolvePath } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isBaselineCompleteCatalog, readSkillCatalogEntries } from './skill-catalog-diff.js'
import { estimateTokens, textOf } from './text.js'

export const DEFAULT_MIN_COLD_SAVINGS_TOKENS = 1_500
const MIN_SKILL_ARCHIVE_CHARS = 1_200
const MIN_SUPERSEDED_READ_CHARS = 1_000
const MIN_EXPLORE_FOLD_CHARS = 3_000
const MIN_SUPERSEDED_CATALOG_CHARS = 400
const EXPLORE_PREVIEW_LINES = 5
const EXPLORE_PREVIEW_CHARS = 400
const PROTECTED_TURNS = 2

const EXPLORE_TOOLS = new Set(['glob', 'grep', 'list_bots', 'web_search'])
// Only full-file overwrites (`write`) supersede an earlier full `read`; partial
// edits (`edit`, `apply_patch`) leave untouched lines needed in working context.
const FULL_OVERWRITE_TOOLS = new Set(['write'])
const SKILL_CONTENT_RE = /<skill_content\s+name="([^"]+)">/
const SKILL_OPEN_LINE_RE = /^<skill_content\s+name="([^"]+)">\s*$/
const SKILL_CLOSE_LINE_RE = /^<\/skill_content>\s*$/
// CommonMark fenced code blocks allow only 0-3 leading spaces; 4+ spaces is an
// indented code example and must not open an unclosed fence state.
const FENCE_LINE_RE = /^( {0,3})(`{3,}|~{3,})/

// Locate each top-level `<skill_content name="...">...</skill_content>` wrapper
// block using line-anchored boundaries while ignoring tags inside Markdown fenced
// code blocks. If a stray bare line-level `</skill_content>` appears outside any
// open wrapper, treat the payload as ambiguous and return [] (fail-safe lossless).
function findSkillContentBlocks(text) {
  const blocks = []
  const lines = text.split('\n')
  let offset = 0
  let fenceChar = ''
  let fenceLen = 0
  let depth = 0
  let openStart = -1
  let openName

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const lineEnd = offset + line.length
    const fenceMatch = FENCE_LINE_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[2]
      if (fenceChar === '') {
        // CommonMark §4.5: backtick fence info strings cannot contain backticks
        // (so inline code spans like ```` ```foo``` ```` at line start never open a fence).
        if (marker[0] === '`' && line.slice(fenceMatch[0].length).includes('`')) {
          offset = lineEnd + 1
          continue
        }
        fenceChar = marker[0]
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
        fenceChar = ''
        fenceLen = 0
      }
    } else if (fenceChar === '') {
      const openMatch = SKILL_OPEN_LINE_RE.exec(line)
      if (openMatch) {
        if (depth === 0) {
          openStart = offset
          openName = openMatch[1]
        }
        depth += 1
      } else if (SKILL_CLOSE_LINE_RE.test(line)) {
        if (depth === 0) {
          // Ambiguous unframed closing tag on its own line: abort compaction safely.
          return []
        }
        depth -= 1
        if (depth === 0 && openStart >= 0) {
          blocks.push({
            start: openStart,
            end: lineEnd,
            length: lineEnd - openStart,
            name: openName,
            raw: text.slice(openStart, lineEnd),
          })
          openStart = -1
          openName = undefined
        }
      }
    }
    offset = lineEnd + 1
  }
  return depth === 0 ? blocks : []
}

function formatReadOwnChatCall(callId, recallScope, { pinSeq } = {}) {
  if (typeof callId !== 'string' || callId === '') return ''
  const parts = []
  if (typeof recallScope?.taskId === 'string' && recallScope.taskId !== '') {
    parts.push(`task: ${JSON.stringify(recallScope.taskId)}`)
  } else if (typeof recallScope?.groupName === 'string' && recallScope.groupName !== '') {
    parts.push(`group: ${JSON.stringify(recallScope.groupName)}`)
  }
  parts.push(`call_id: ${JSON.stringify(callId)}`)
  if (Number.isInteger(pinSeq) && pinSeq >= 0) {
    const around = Number.isInteger(recallScope?.partNumber) && recallScope.partNumber > 0
      ? `part ${recallScope.partNumber} #${pinSeq}`
      : `#${pinSeq}`
    parts.push(`around: ${JSON.stringify(around)}`)
  }
  return `read_own_chat({ ${parts.join(', ')} })`
}

function isAlreadyCompactedRead(text) {
  return text.includes('[... tool result middle pruned ...]')
    || text.startsWith('[Superseded read of ')
    || text.includes('archived from earlier')
}

function parseToolArgs(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function normalizeCwd(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || !isAbsolute(trimmed)) return undefined
  try {
    return resolvePath(trimmed)
  } catch {
    return undefined
  }
}

const PRE_CHANGE_CWD = '\0pre-wd-change'

function normalizePathKey(rawPath, cwd) {
  if (typeof rawPath !== 'string') return undefined
  const trimmed = rawPath.trim()
  if (trimmed === '') return undefined
  if (isAbsolute(trimmed)) {
    try {
      return resolvePath(trimmed)
    } catch {
      return trimmed
    }
  }
  if (cwd === PRE_CHANGE_CWD) {
    const rel = normalizePath(trimmed)
    if (rel === '' || rel === '.' || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) return undefined
    return `${PRE_CHANGE_CWD}:${rel}`
  }
  if (typeof cwd === 'string' && cwd !== '') {
    try {
      return resolvePath(cwd, trimmed)
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractTargetPath(args) {
  if (!args) return undefined
  for (const key of ['path', 'file_path', 'file', 'filePath']) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') return args[key].trim()
  }
  return undefined
}

function readRangeOf(args) {
  if (!args) return { full: true, key: 'full' }
  if (args.offset !== undefined || args.limit !== undefined) {
    return { full: false, key: `offset-limit:${args.offset ?? ''}:${args.limit ?? ''}` }
  }
  const startLine = args.startLine ?? args.start_line ?? args.from
  const endLine = args.endLine ?? args.end_line ?? args.lines
  if (startLine !== undefined || endLine !== undefined) {
    return { full: false, key: `line-range:${startLine ?? ''}:${endLine ?? ''}` }
  }
  return { full: true, key: 'full' }
}

// DSH `read` appends `(Output capped. Showing lines X-Y. Use offset=Z to continue.)`
// when byte limits cut a requested slice short, and `... (line truncated to N chars)`
// on overlong lines. Generic truncation/pruning markers are also treated as capped.
function looksCappedRead(text) {
  return /\(Output capped\b/i.test(text)
    || /\b(?:truncated|omitted \d+ lines)\b/i.test(text)
    || text.includes('[... ')
}

// DSH appends `(Showing lines X-Y of Z. Use offset=N to continue.)` whenever a read
// ends before EOF — normal for an explicit ranged read that returned every requested
// line, but incomplete for an unbounded default read.
function looksPartialFileContinuation(text) {
  return /\b(?:showing lines \d|use offset|more lines)\b/i.test(text)
}

function isTextOnlyContent(blocks) {
  return Array.isArray(blocks) && blocks.length > 0 && blocks.every(block => block?.type === 'text' && typeof block.text === 'string')
}

function extractSkillName(text, callArgs, source) {
  if (typeof source?.name === 'string' && source.name !== '') return source.name
  if (typeof callArgs?.name === 'string' && callArgs.name !== '') return callArgs.name
  const match = SKILL_CONTENT_RE.exec(text)
  return match?.[1] || undefined
}

function buildExplorePreview(text) {
  const lines = text.split('\n')
  const kept = []
  let chars = 0
  for (const line of lines) {
    const trimmed = line.trimEnd()
    if (trimmed === '') continue
    if (kept.length >= EXPLORE_PREVIEW_LINES) break
    const clipped = trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed
    if (kept.length > 0 && chars + clipped.length + 1 > EXPLORE_PREVIEW_CHARS) break
    kept.push(clipped)
    chars += clipped.length + 1
  }
  return { preview: kept.join('\n'), totalLines: lines.length }
}

// Protect at least the current turn and the immediately preceding turn so
// active multi-turn continuity is never disturbed on cold wakeup.
export function protectedColdCutoff(session, beforeSeq, { protectedTurns = PROTECTED_TURNS } = {}) {
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq) || session.seq <= 0) {
    return beforeSeq
  }
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  let turnsSeen = 0
  let earliestTurnSeq
  for (let seq = session.seq - 1; seq >= baseSeq; seq -= 1) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      break
    }
    if (event?.type !== 'turn/start') continue
    turnsSeen += 1
    earliestTurnSeq = seq
    if (turnsSeen >= protectedTurns) break
  }
  if (earliestTurnSeq === undefined) return beforeSeq
  if (beforeSeq === undefined) return earliestTurnSeq
  return Math.min(beforeSeq, earliestTurnSeq)
}

function collectToolCalls(session) {
  // Store calls per callId in ascending seq order so providers that reuse short
  // callIds (e.g. `call_0`) across turns never overwrite an earlier turn's metadata.
  // Also track the effective working directory per event sequence so relative
  // `read`/`write` paths resolve against the directory active at that call's seq.
  const callsById = new Map()
  const wdChanges = []
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq)) {
    return { callsById, wdChanges }
  }
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  const headerCwd = normalizeCwd(session.header?.cwd ?? session.header?.meta?.cwd)
  // If a `working-directory/change` event switched to the exact same path that
  // `session.header.cwd` currently holds, `header.cwd` may have been mutated in
  // place to the post-change directory (instead of preserving the creation-time
  // cwd). Use a synthetic pre-change sentinel before the first directory change so
  // pre-change relative reads never collide with post-change reads of the same
  // relative filename, while preserving full matching when `header.cwd` is immutable.
  let lastValidWdChange
  if (baseSeq === 0 && headerCwd !== undefined) {
    for (let seq = baseSeq; seq < session.seq; seq += 1) {
      let ev
      try { ev = session.eventAt(seq) } catch { continue }
      if (ev?.type === 'working-directory/change') {
        const nextCwd = normalizeCwd(ev.data?.cwd)
        if (nextCwd !== undefined) lastValidWdChange = nextCwd
      }
    }
  }
  const headerLooksMutated = lastValidWdChange !== undefined && lastValidWdChange === headerCwd
  let currentCwd = baseSeq === 0
    ? (headerLooksMutated ? PRE_CHANGE_CWD : headerCwd)
    : undefined

  for (let seq = baseSeq; seq < session.seq; seq += 1) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      currentCwd = undefined
      wdChanges.push(seq)
      continue
    }
    if (event?.type === 'working-directory/change') {
      const nextCwd = normalizeCwd(event.data?.cwd)
      if (nextCwd === undefined || nextCwd !== currentCwd) {
        currentCwd = nextCwd
        wdChanges.push(seq)
      }
      continue
    }
    if (event?.type !== 'tool/call') continue
    const callId = event.data?.callId
    if (typeof callId !== 'string' || callId === '') continue
    let list = callsById.get(callId)
    if (!list) callsById.set(callId, list = [])
    list.push({
      seq,
      name: event.data.name,
      args: parseToolArgs(event.data.arguments),
      cwd: currentCwd,
    })
  }
  return { callsById, wdChanges }
}

function effectiveCallCwd(call, resultSeq, wdChanges) {
  if (call?.cwd === undefined) return undefined
  // If a `working-directory/change` (or unreadable gap) occurred between the
  // tool call and its result (e.g. concurrent `cd` in the same step), refuse to
  // assume a relative path's base directory.
  if (wdChanges.some(changeSeq => changeSeq > call.seq && changeSeq < resultSeq)) {
    return undefined
  }
  return call.cwd
}

function resolveToolCallForResult(callsById, callId, resultSeq) {
  if (typeof callId !== 'string' || callId === '') return { call: undefined, reused: false }
  const list = callsById.get(callId)
  if (!list || list.length === 0) return { call: undefined, reused: false }
  const reused = list.length > 1
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].seq < resultSeq) return { call: list[i], reused }
  }
  return { call: undefined, reused }
}

function resolveOriginalSeq(session, event, fallbackSeq) {
  let cur = event
  let seq = fallbackSeq
  const seen = new Set([seq])
  for (let hops = 0; hops < 8; hops += 1) {
    const isReplace = cur?.surfaceOp === 'replace' || cur?.surfaceOp?.op === 'replace'
    if (!isReplace) break
    const srcSeq = Array.isArray(cur.sourceEventSeqs) ? cur.sourceEventSeqs[0] : undefined
    if (!Number.isInteger(srcSeq) || srcSeq < 0 || seen.has(srcSeq)) break
    seen.add(srcSeq)
    seq = srcSeq
    try {
      cur = session.eventAt(srcSeq)
    } catch {
      break
    }
    if (cur === undefined || cur === null) break
  }
  return seq
}

function escapeSkillAttr(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

function escapeSkillText(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

// Mirrors `@deepseek-ai/dsh-skill`'s canonical `renderSkillContent()` output so
// cold-cache verification can prove byte-for-byte identity against the live skill
// definition even when a custom tool stub omits `output.render`. Returns `undefined`
// (fail-closed) when required fields or resourceBase kinds are missing/unknown.
export function renderCanonicalSkillContent(skill) {
  if (skill === null || typeof skill !== 'object') return undefined
  if (typeof skill.name !== 'string' || skill.name === '') return undefined
  if (typeof skill.provider !== 'string' || skill.provider === '') return undefined
  if (typeof skill.content !== 'string') return undefined

  let resourceHint
  const base = skill.resourceBase
  if (base === undefined) {
    resourceHint = [
      `Resources for this skill are managed by provider "${escapeSkillText(skill.provider)}".`,
      'Load referenced resources only as needed.',
    ]
  } else if (base !== null && typeof base === 'object') {
    if (base.kind === 'directory' && typeof base.path === 'string') {
      resourceHint = [
        `Base directory for this skill: ${escapeSkillText(base.path)}`,
        'Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.',
      ]
    } else if (base.kind === 'url' && typeof base.url === 'string') {
      resourceHint = [
        `Base URL for this skill: ${escapeSkillText(base.url)}`,
        'Resolve relative URLs mentioned by this skill against the base URL before using them. Load referenced resources only as needed.',
      ]
    } else if (base.kind === 'opaque' && typeof base.description === 'string') {
      resourceHint = [
        `Resources for this skill: ${escapeSkillText(base.description)}`,
        'Load referenced resources only as needed.',
      ]
    } else {
      return undefined
    }
  } else {
    return undefined
  }

  return [
    `<skill_content name="${escapeSkillAttr(skill.name)}">`,
    '<skill_resources>',
    ...resourceHint,
    '</skill_resources>',
    '',
    '<skill_instructions>',
    skill.content,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
}

// Collect the distinct skill names referenced by archivable `<skill_content>` blocks
// strictly before the protected cutoff so callers only fetch/render those live skills.
export function collectCandidateSkillNames(session, {
  beforeSeq,
  protectedTurns = PROTECTED_TURNS,
} = {}) {
  const names = new Set()
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof session?.eventAt !== 'function') {
    return names
  }
  const cutoff = protectedColdCutoff(session, beforeSeq, { protectedTurns })
  if (cutoff === undefined) return names

  let callsById
  for (let index = 1; index < nodes.length; index += 1) {
    const seq = nodes[index]
    if (seq >= cutoff) continue
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event === undefined || event === null) continue
    let message
    try {
      message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event.type === 'user/message' ? event.data : event.data?.message)
    } catch {
      continue
    }
    if (message === undefined || message === null || !isTextOnlyContent(message.content)) continue
    const rawText = textOf(message.content)
    if (rawText.length < MIN_SKILL_ARCHIVE_CHARS) continue

    if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.kind !== 'skill-invocation' || source.archived === true) continue
      const blocks = findSkillContentBlocks(rawText)
      for (const block of blocks) {
        if (block.length < MIN_SKILL_ARCHIVE_CHARS) continue
        const skillName = block.name || (blocks.length === 1 ? extractSkillName(block.raw, undefined, source) : undefined)
        if (typeof skillName === 'string' && skillName !== '') names.add(skillName)
      }
    } else if (event.type === 'tool/result') {
      const isReplacement = event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace'
      if (isReplacement) continue
      const isError = message.isError === true || message.ok === false || event.data?.isError === true || event.data?.error !== undefined
      if (isError) continue
      if (callsById === undefined) callsById = collectToolCalls(session).callsById
      const callId = message.toolCallId ?? event.data?.message?.source?.callId
      const originSeq = resolveOriginalSeq(session, event, seq)
      const { call } = resolveToolCallForResult(callsById, callId, originSeq)
      if (call?.name !== 'skill') continue
      const skillName = extractSkillName(rawText, call?.args, undefined)
      if (typeof skillName === 'string' && skillName !== '') names.add(skillName)
    }
  }
  return names
}

export function planColdCacheCompaction(session, {
  beforeSeq,
  meter,
  fallbackMessageTokens = message => estimateTokens(textOf(message?.content ?? [])),
  protectedTurns = PROTECTED_TURNS,
  recallScope,
  activeSkillNames,
  activeSkillContents,
  matchesCurrentSkillContent,
} = {}) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof session?.eventAt !== 'function') {
    return { items: [], savedTokens: 0, savedChars: 0 }
  }
  const cutoff = protectedColdCutoff(session, beforeSeq, { protectedTurns })
  if (cutoff === undefined) return { items: [], savedTokens: 0, savedChars: 0 }

  const { callsById, wdChanges } = collectToolCalls(session)
  const priceOf = (message) => {
    if (typeof meter?.estimateMessage === 'function') {
      try {
        const value = meter.estimateMessage(message)
        if (Number.isFinite(value) && value >= 0) return value
      } catch {}
    }
    return fallbackMessageTokens(message)
  }

  // Pass 1: collect surface facts ordered by surface index (not raw event seq,
  // because in-place `surfaceOp: replace` writes replacement events at the log tail).
  const surfaceRecords = []
  // Map pathKey -> array of { index, seq, kind: 'read' | 'write', range, callId }
  const fileOpsByPath = new Map()
  let latestCompleteCatalogIndex = -1

  for (let index = 0; index < nodes.length; index += 1) {
    const seq = nodes[index]
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event === undefined || event === null) continue
    let message
    try {
      message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event.type === 'user/message' ? event.data : event.data?.message)
    } catch {
      continue
    }
    if (message === undefined || message === null) continue
    const originSeq = resolveOriginalSeq(session, event, seq)
    surfaceRecords.push({ index, seq, originSeq, event, message })

    if (event.type === 'user/message' && event.data?.source?.kind === 'skill-catalog') {
      const source = event.data.source
      if (source.archived === true) continue
      const entries = readSkillCatalogEntries(source)
      if (isBaselineCompleteCatalog(source) && entries !== undefined) {
        latestCompleteCatalogIndex = index
      }
      continue
    }

    if (event.type === 'tool/result') {
      const isReplacement = event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace'
      if (isReplacement) continue
      const isError = message.isError === true || message.ok === false || event.data?.isError === true || event.data?.error !== undefined
      if (isError) continue
      const callId = message.toolCallId ?? event.data?.message?.source?.callId
      const { call } = resolveToolCallForResult(callsById, callId, originSeq)
      if (!call) continue
      if (call.name === 'read') {
        const textOnly = isTextOnlyContent(message.content)
        const readText = textOnly ? textOf(message.content) : ''
        const range = readRangeOf(call.args)
        // Never allow empty, non-text, already-pruned, or byte/line-capped reads to
        // supersede an earlier intact snapshot. An unbounded default read (`range.full`)
        // with a continuation footer stopped before EOF and must not act as a full-file
        // superseder, whereas an explicit ranged read with a normal continuation footer
        // returned every requested line and may supersede the same range.
        const completeForRange = !looksCappedRead(readText) && !(range.full && looksPartialFileContinuation(readText))
        if (textOnly && readText.length > 0 && !isAlreadyCompactedRead(readText) && completeForRange) {
          const rawPath = extractTargetPath(call.args)
          const pathKey = normalizePathKey(rawPath, effectiveCallCwd(call, originSeq, wdChanges))
          if (pathKey !== undefined) {
            let list = fileOpsByPath.get(pathKey)
            if (!list) fileOpsByPath.set(pathKey, list = [])
            list.push({ index, seq, kind: 'read', range, callId, displayPath: rawPath })
          }
        }
      } else if (FULL_OVERWRITE_TOOLS.has(call.name)) {
        const rawPath = extractTargetPath(call.args)
        const pathKey = normalizePathKey(rawPath, effectiveCallCwd(call, originSeq, wdChanges))
        if (pathKey !== undefined) {
          let list = fileOpsByPath.get(pathKey)
          if (!list) fileOpsByPath.set(pathKey, list = [])
          list.push({ index, seq, kind: call.name, range: { full: true, key: 'write' }, callId, displayPath: rawPath })
        }
      }
    }
  }

  // Fail-closed content verification: a skill payload is only strictly lossless to
  // archive into a `skill("...")` reload stub when the caller proves the live
  // model-invocable skill currently renders byte-for-byte identical `<skill_content>`
  // (via `matchesCurrentSkillContent` or `activeSkillContents`). If a skill was
  // edited on disk while idle, removed, or cannot be verified, leave it intact.
  const canReloadSkill = (skillName, archivedText) => {
    if (typeof skillName !== 'string' || skillName === '' || typeof archivedText !== 'string' || archivedText === '') {
      return false
    }
    if (activeSkillNames !== undefined && !activeSkillNames.has(skillName)) return false
    if (typeof matchesCurrentSkillContent === 'function') {
      try {
        return matchesCurrentSkillContent(skillName, archivedText) === true
      } catch {
        return false
      }
    }
    if (activeSkillContents instanceof Map) {
      return activeSkillContents.get(skillName) === archivedText
    }
    return false
  }

  // Pass 2: select strictly lossless replacements for nodes before cutoff (never node 0).
  const items = []
  let savedTokens = 0
  let savedChars = 0

  for (const { index, seq, originSeq, event, message } of surfaceRecords) {
    if (index === 0 || seq >= cutoff) continue
    if (!isTextOnlyContent(message.content)) continue
    const rawText = textOf(message.content)
    const rawChars = rawText.length
    if (rawChars === 0) continue

    let replacementText = null
    let reason = null

    if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.kind === 'skill-invocation' && source.archived !== true && rawChars >= MIN_SKILL_ARCHIVE_CHARS) {
        // Only archive slash-invoked skill blocks whose live model-invocable skill
        // renders byte-for-byte identical `<skill_content>` so edited, removed, or
        // user-only (`disable-model-invocation`) skills are never silently lost.
        const blocks = findSkillContentBlocks(rawText)
        if (blocks.length > 0) {
          let cursor = 0
          let rebuilt = ''
          let replacedAny = false
          for (const block of blocks) {
            const skillName = block.name || (blocks.length === 1 ? extractSkillName(block.raw, undefined, source) : undefined)
            if (block.length >= MIN_SKILL_ARCHIVE_CHARS && canReloadSkill(skillName, block.raw)) {
              const stub = `[Skill "${skillName}" archived from working context (${block.length} chars). Call skill("${skillName}") to reload full instructions verbatim if needed.]`
              rebuilt += rawText.slice(cursor, block.start) + stub
              cursor = block.end
              replacedAny = true
            }
          }
          if (replacedAny) {
            rebuilt += rawText.slice(cursor)
            replacementText = rebuilt
            reason = 'skill-invocation'
          }
        }
      } else if (
        source?.kind === 'skill-catalog'
        && source.archived !== true
        && latestCompleteCatalogIndex > index
        && rawChars >= MIN_SUPERSEDED_CATALOG_CHARS
      ) {
        replacementText = '[Earlier skill catalog superseded by a later complete catalog.]'
        reason = 'superseded-skill-catalog'
      }
    } else if (event.type === 'tool/result') {
      const isReplacement = event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace'
      if (isReplacement) continue
      const callId = message.toolCallId ?? event.data?.message?.source?.callId
      const { call, reused: callIdReused } = resolveToolCallForResult(callsById, callId, originSeq)
      const isError = message.isError === true || message.ok === false || event.data?.isError === true || event.data?.error !== undefined

      if (!isError && call?.name === 'skill' && rawChars >= MIN_SKILL_ARCHIVE_CHARS) {
        const skillName = extractSkillName(rawText, call?.args, undefined)
        if (canReloadSkill(skillName, rawText)) {
          const hasPartNumber = Number.isInteger(recallScope?.partNumber) && recallScope.partNumber > 0
          const pinSeq = (callIdReused || hasPartNumber) ? originSeq : undefined
          const recallCall = formatReadOwnChatCall(callId, recallScope, { pinSeq })
          const recallHint = recallCall ? ` Or call ${recallCall} for the exact archived snapshot.` : ''
          replacementText = `[Skill "${skillName}" archived from working context (${rawChars} chars). Call skill("${skillName}") to reload full instructions verbatim if needed.${recallHint}]`
          reason = 'skill-result'
        }
      } else if (!isError && call?.name === 'read' && rawChars >= MIN_SUPERSEDED_READ_CHARS && !isAlreadyCompactedRead(rawText)) {
        const rawPath = extractTargetPath(call.args)
        const pathKey = normalizePathKey(rawPath, effectiveCallCwd(call, originSeq, wdChanges))
        const ops = pathKey === undefined ? undefined : fileOpsByPath.get(pathKey)
        if (ops !== undefined) {
          const myRange = readRangeOf(call.args)
          const superseder = ops.findLast(op =>
            op.index > index && (
              op.kind !== 'read'
              || op.range.full === true
              || op.range.key === myRange.key
            ),
          )
          if (superseder !== undefined) {
            const byRef = superseder.callId ? ` (call_id: ${superseder.callId})` : ''
            const hasPartNumber = Number.isInteger(recallScope?.partNumber) && recallScope.partNumber > 0
            const pinSeq = (callIdReused || hasPartNumber) ? originSeq : undefined
            const recallCall = formatReadOwnChatCall(callId, recallScope, { pinSeq })
            const recallHint = recallCall ? ` Call ${recallCall} if you need the earlier snapshot.` : ''
            replacementText = `[Superseded read of ${rawPath} (${rawChars} chars) — superseded by later ${superseder.kind}${byRef}.${recallHint}]`
            reason = 'superseded-read'
          }
        }
      } else if (!isError && call !== undefined && EXPLORE_TOOLS.has(call.name) && rawChars >= MIN_EXPLORE_FOLD_CHARS) {
        if (!rawText.includes('archived from earlier') && !rawText.includes('[... tool result middle pruned ...]')) {
          const { preview, totalLines } = buildExplorePreview(rawText)
          const hasPartNumber = Number.isInteger(recallScope?.partNumber) && recallScope.partNumber > 0
          const pinSeq = (callIdReused || hasPartNumber) ? originSeq : undefined
          const recallCall = formatReadOwnChatCall(callId, recallScope, { pinSeq })
          const recallHint = recallCall ? ` Call ${recallCall} for the full output.` : ''
          replacementText = `${preview}\n[... ${totalLines} lines / ${rawChars} chars archived from earlier ${call.name}.${recallHint}]`
          reason = 'stale-explore'
        }
      }
    }

    if (replacementText === null || replacementText.length >= rawChars) continue
    const beforeTokens = priceOf(message)
    const candidateMessage = { ...message, content: [{ type: 'text', text: replacementText }] }
    const afterTokens = priceOf(candidateMessage)
    const deltaTokens = Math.max(0, beforeTokens - afterTokens)
    if (deltaTokens === 0) continue

    items.push({
      seq,
      eventType: event.type,
      event,
      original: message,
      replacementText,
      reason,
      charsBefore: rawChars,
      charsAfter: replacementText.length,
      beforeTokens,
      savedTokens: deltaTokens,
    })
    savedTokens += deltaTokens
    savedChars += rawChars - replacementText.length
  }

  return { items, savedTokens, savedChars }
}

export function compactColdCacheSurface(session, {
  beforeSeq,
  meter,
  fallbackMessageTokens = message => estimateTokens(textOf(message?.content ?? [])),
  minSavingsTokens = DEFAULT_MIN_COLD_SAVINGS_TOKENS,
  protectedTurns = PROTECTED_TURNS,
  recallScope,
  activeSkillNames,
  activeSkillContents,
  matchesCurrentSkillContent,
  turnIsOpen = () => true,
  signal,
} = {}) {
  const plan = planColdCacheCompaction(session, {
    beforeSeq,
    meter,
    fallbackMessageTokens,
    protectedTurns,
    recallScope,
    activeSkillNames,
    activeSkillContents,
    matchesCurrentSkillContent,
  })
  if (plan.items.length === 0 || plan.savedTokens < minSavingsTokens) {
    return { replaced: [], savedTokens: 0, savedChars: 0 }
  }

  const replaced = []
  let savedTokens = 0
  let savedChars = 0

  for (const item of plan.items) {
    if (signal?.aborted || !turnIsOpen()) break
    const { seq, eventType, event, original, replacementText, reason, charsBefore, charsAfter, beforeTokens } = item

    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: beforeTokens,
    })

    let replacementEvent
    if (eventType === 'tool/result') {
      const content = Object.freeze([Object.freeze({ type: 'text', text: replacementText })])
      const message = Object.freeze({ ...original, content })
      replacementEvent = session.append('tool/result', { ...event.data, message }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      })
    } else {
      const baseSource = event.data?.source ?? { kind: 'context' }
      let nextSource
      if (reason === 'superseded-skill-catalog') {
        nextSource = { kind: 'skill-catalog', form: 'catalog', archived: true }
      } else {
        const {
          idempotencyKey: _ik,
          rpcId: _rid,
          exchangeId: _eid,
          deliveryId: _did,
          turnId: _tid,
          coordWorkId: _cwid,
          coordNoteSeq: _cnseq,
          ledgerDispatchSeqs: _ldseqs,
          ...cleanSource
        } = baseSource
        nextSource = { ...cleanSource, archived: true }
      }
      const message = createUserMessage({
        content: [{ type: 'text', text: replacementText }],
        source: nextSource,
      })
      replacementEvent = session.append('user/message', message, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      })
    }

    replaced.push({
      originalSeq: seq,
      replacementSeq: replacementEvent.seq,
      reason,
      charsBefore,
      charsAfter,
      savedTokens: item.savedTokens,
    })
    savedTokens += item.savedTokens
    savedChars += charsBefore - charsAfter
  }

  return { replaced, savedTokens, savedChars }
}
