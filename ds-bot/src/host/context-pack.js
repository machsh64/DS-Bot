// Unified context rebuilder for DS Bot (D3 / B5).
//
// Consolidates the active context-packing paths across parts.js, local-agents/adapter.js,
// and chat-index.js onto one budget-aware, recency-first foundation:
//   - extractToolTrail: redacted recent tool calls + outcomes (with call_id for recall)
//   - buildCheckpointPack: checkpoint verbatim recent tail + messages to the Bot
//   - buildReplayPack: local CLI fresh-session replay blocks
//   - buildCompactDigest: deterministic fallback compaction digest for local CLIs
//   - formatOwnChatBrief: private-chat brief injected into a fresh group session
import { VAULT_SHELL_TOOL } from './constants.js'
import { isContextOnlyMessage } from './context-messages.js'
import { utf8Bytes } from './handoff-budget.js'
import { clip as clipText, estimateTokens as defaultEstimateTokens, textOf } from './text.js'

const DEFAULT_TOOL_SKIP = new Set(['ask_user', 'show_view', 'request_secret', 'group_relay', VAULT_SHELL_TOOL])
const DEFAULT_TOOL_ARG_KEYS = ['path', 'file_path', 'file', 'target', 'command', 'cmd', 'query', 'pattern', 'url', 'to', 'task', 'topic', 'dir', 'cwd', 'title', 'description', 'name']

// Preserves both the start (context/request) and end (final conclusions/user corrections)
// of long messages so handoff and checkpoint packs never chop off critical tail instructions.
export function clipHeadTail(text, max, note) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  if (max <= 120) return clipText(s, max, note)
  const marker = note ? `\n[… middle omitted; ${note} …]\n` : '\n[… middle omitted …]\n'
  const keep = Math.max(40, max - marker.length)
  const head = Math.ceil(keep * 0.65)
  const tail = keep - head
  return `${s.slice(0, head)}${marker}${s.slice(s.length - tail)}`
}

export function toolArgSummary(rawArgs, { redact = value => String(value ?? ''), argKeys = DEFAULT_TOOL_ARG_KEYS } = {}) {
  let args = rawArgs
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return redact(args).replace(/\s+/g, ' ').trim().slice(0, 120) }
  }
  if (args === null || typeof args !== 'object') return ''
  for (const key of argKeys) {
    const val = args[key]
    if (typeof val === 'string' && val.trim() !== '') {
      const clean = redact(val).replace(/\s+/g, ' ').trim()
      return clean.length > 120 ? `${clean.slice(0, 120)}…` : clean
    }
  }
  return ''
}

// Walks events newest-first (async iterable or array) and builds a redacted,
// budget-bounded trail of recent tool calls and outcomes, oldest first.
// Appends `[call_id: ...]` when a callId is present so pruned/archived outputs
// remain recallable via `read_own_chat({ call_id })`.
// Only surface replacement events (`surfaceOp.op === 'replace'`) are pruned
// replacements; ordinary DSH `tool/result` events also carry `sourceEventSeqs`
// pointing at their originating `tool/call` event and must NOT be skipped.
export const isReplacementToolResult = event => event?.surfaceOp?.op === 'replace'

function unpackToolInvocation(rawName, rawArgs, { redact, argKeys }) {
  if (rawName === 'mcp_call') {
    let parsed = rawArgs
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed) } catch { parsed = null }
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const targetName = typeof parsed.name === 'string' ? parsed.name.trim() : ''
      if (targetName.startsWith('mcp__') && targetName.length > 'mcp__'.length) {
        return {
          name: targetName,
          arg: toolArgSummary(parsed.arguments, { redact, argKeys }),
        }
      }
    }
  }
  return {
    name: rawName,
    arg: toolArgSummary(rawArgs, { redact, argKeys }),
  }
}

function ptcDispatchErrorText(data) {
  if (typeof data?.content === 'string' && data.content.trim() !== '') return data.content
  if (Array.isArray(data?.content)) {
    const text = textOf(data.content)
    if (text.trim() !== '') return text
  }
  if (typeof data?.error === 'string' && data.error.trim() !== '') return data.error
  if (typeof data?.error?.message === 'string' && data.error.message.trim() !== '') return data.error.message
  return ''
}

export async function extractToolTrail(events, {
  maxCalls = 18,
  maxTokens = 1_500,
  skipNames = DEFAULT_TOOL_SKIP,
  argKeys = DEFAULT_TOOL_ARG_KEYS,
  redact = value => String(value ?? ''),
  clock = () => '',
  estimateTokens = defaultEstimateTokens,
} = {}) {
  if (maxCalls <= 0 || maxTokens <= 0) return []
  const results = new Map()
  const entries = []
  let used = 0
  try {
    for await (const event of events) {
      if (event.type === 'tool/result') {
        if (isReplacementToolResult(event)) continue
        const message = event.data?.message
        const callId = message?.toolCallId
        if (typeof callId === 'string' && !results.has(callId)) {
          const failed = message.ok === false || message.isError === true
          const detail = failed ? redact(textOf(message.content)).replace(/\s+/g, ' ').trim().slice(0, 120) : ''
          results.set(callId, failed ? (detail ? `error: ${detail}` : 'error') : 'ok')
        }
        continue
      }
      if (event.type === 'tool/ptc-dispatch') {
        const subCallId = event.data?.subCallId ?? event.data?.callId
        if (typeof subCallId === 'string' && subCallId !== '' && !results.has(subCallId)) {
          const failed = event.data?.isError === true || event.data?.ok === false || event.data?.error != null
          const detail = failed ? redact(ptcDispatchErrorText(event.data)).replace(/\s+/g, ' ').trim().slice(0, 120) : ''
          results.set(subCallId, failed ? (detail ? `error: ${detail}` : 'error') : 'ok')
        }
        continue
      }
      if (event.type !== 'tool/call' && event.type !== 'tool/ptc-dispatch-start') continue
      const rawName = event.data?.name ?? event.data?.toolName
      if (typeof rawName !== 'string' || rawName === '' || skipNames.has(rawName)) continue
      const { name, arg } = unpackToolInvocation(rawName, event.data?.arguments, { redact, argKeys })
      if (skipNames.has(name)) continue
      const rawCallId = event.type === 'tool/ptc-dispatch-start'
        ? (event.data?.subCallId ?? event.data?.callId)
        : event.data?.callId
      const callId = typeof rawCallId === 'string' && rawCallId !== '' ? rawCallId : undefined
      const outcome = callId !== undefined ? results.get(callId) : undefined
      const head = arg === '' ? name : `${name}(${arg})`
      const idTag = callId !== undefined ? ` [call_id: ${callId}]` : ''
      const line = `- [${clock(event.time)}] ${head}${outcome === undefined ? '' : ` -> ${outcome}`}${idTag}`
      const cost = estimateTokens(line)
      if (entries.length > 0 && used + cost > maxTokens) break
      entries.push(line)
      used += cost
      if (entries.length >= maxCalls) break
    }
  } catch {
    return entries.reverse()
  }
  return entries.reverse()
}

// Checkpoint packer: preserves messages to the Bot (and optionally the latest
// user+Bot exchanges verbatim when the backend did not retain a multi-message tail).
export async function buildCheckpointPack({
  lines,
  budget,
  recentLineMax = 4_000,
  toolMaxTokens = 1_500,
  group = false,
  number = 1,
  includeRecent = false,
  tailText = '',
  clock = () => '',
  clip = clipHeadTail,
  estimateTokens = defaultEstimateTokens,
  read,
  onKept,
}) {
  const recent = []
  const kept = []
  const recentBudget = includeRecent ? Math.floor(budget * 0.5) : 0
  const toolBudget = includeRecent ? Math.min(toolMaxTokens, Math.floor(budget * 0.15)) : 0
  const keptBudget = Math.max(0, budget - recentBudget - toolBudget)
  let recentUsed = 0
  let recentFull = !includeRecent
  let keptUsed = 0
  let more = false
  let skippedTail = false
  const stamp = line => (group ? `[${clock(line.time)}]` : `[part ${number} #${line.seq} · ${clock(line.time)}]`)
  for await (const line of lines) {
    // Skip duplicating the single assistant reply DSH already kept verbatim right
    // after the checkpoint on the surface.
    if (includeRecent && !skippedTail && tailText !== '' && line.who === 'you' && line.text === `You: ${tailText}`) {
      skippedTail = true
      continue
    }
    if (!recentFull) {
      const text = `${stamp(line)} ${clip(line.text, recentLineMax, 'read_own_chat shows all of it')}`
      const cost = estimateTokens(text)
      if (recent.length === 0 || recentUsed + cost <= recentBudget) {
        recent.push(text)
        onKept?.()
        recentUsed += cost
        if (read?.capped) {
          more = true
          break
        }
        continue
      }
      recentFull = true
    }
    if (line.who === 'you') continue
    const text = `${stamp(line)} ${clip(line.text, recentLineMax, 'read_own_chat shows all of it')}`
    const cost = estimateTokens(text)
    if ((kept.length > 0 || recent.length > 0) && keptUsed + cost > keptBudget) {
      more = true
      break
    }
    kept.push(text)
    onKept?.()
    keptUsed += cost
    if (read?.capped) {
      more = true
      break
    }
  }
  more ||= read?.complete !== true
  return { recent: recent.reverse(), kept: kept.reverse(), more, toolBudget }
}

// Local CLI fresh-session replay packer: optional team instructions (for ACP),
// fresh memory snapshots, and bounded recent messages with current unread input,
// latest memory snapshots, and latest handoff kept verbatim.
export async function buildReplayPack({
  messages,
  system = '',
  resolveImage,
  blocksOfMessage,
  mergeTextBlocks,
  preserve = [],
  freshMemory,
  memoryNote = '',
  includeSystem = true,
  isClockSource,
  ownMemorySource,
  groupMemorySource,
  memoryUpdateSource,
  ownHeading,
  limits = {},
}) {
  const replayMessages = limits.messages ?? 12
  const replayTotalMax = limits.totalMax ?? 36
  const replayBytes = limits.bytes ?? 24 * 1024
  const replayLineMax = limits.lineMax ?? 2_000
  const memUpdateMax = limits.memoryUpdateMax ?? 6
  const memUpdateBytes = limits.memoryUpdateBytes ?? 8 * 1024

  const picked = []
  let used = 0
  let conversationCount = 0
  let memoryUpdates = 0
  let memoryUpdateBytes = 0
  const body = (messages ?? []).filter(message => message.role !== 'system')
  const lastAnswer = body.findLastIndex((message, index) => message.role === 'assistant'
    && body[index + 1]?.role !== 'tool'
    && !message.content?.some(block => block?.type === 'tool-call'))
  const currentTurn = body.slice(lastAnswer + 1)
  const unanswered = currentTurn
    .filter(message => message.role === 'user' && !isContextOnlyMessage(message) && message.source?.handoff !== true)
  const currentInputs = new Set(unanswered)
  const currentInstructions = new Set(currentTurn
    .filter(message => message.role === 'user' && (message.source?.form === 'instructions' || message.source?.kind === 'agent-instructions')))
  const latest = body.at(-1)
  const latestNonClock = [...body].reverse().find(message => !isClockSource(message.source))
  const injectFreshOwn = freshMemory?.own !== undefined && !system.includes(ownHeading)
  const latestOwnMem = injectFreshOwn ? undefined : [...body].reverse().find(message => message.source?.kind === ownMemorySource)
  const latestGroupMem = freshMemory?.group !== undefined ? undefined : [...body].reverse().find(message => message.source?.kind === groupMemorySource)
  const latestHandoff = [...body].reverse().find(message => message.source?.handoff === true)
  const preserveSet = new Set(preserve)
  let full = false
  const entryTextBytes = blocks => blocks.reduce((sum, block) => sum + (block?.type === 'text' ? utf8Bytes(block.text) : 0), 0)
  for (const message of [...body].reverse()) {
    const sourceKind = message.source?.kind
    const isCurrentInput = currentInputs.has(message)
    const keepWhole = isCurrentInput || currentInstructions.has(message) || message === latest || message === latestNonClock || preserveSet.has(message)
    if (!keepWhole && isClockSource(message.source)) continue
    if (sourceKind === ownMemorySource && message !== latestOwnMem) continue
    if (sourceKind === groupMemorySource && message !== latestGroupMem) continue
    const prefix = `${message.role === 'assistant' ? 'You' : message.role === 'tool' ? `Tool result (${message.toolCallId ?? 'call'})` : 'User'}:`
    if (sourceKind === memoryUpdateSource) {
      if (freshMemory !== undefined) continue
      if (memoryUpdates >= memUpdateMax || (memoryUpdates > 0 && memoryUpdateBytes >= memUpdateBytes)) continue
      const maxBytes = Math.max(500, memUpdateBytes - memoryUpdateBytes)
      const blocks = await blocksOfMessage(message, { maxBytes, maxText: maxBytes, resolveImage, includeToolCalls: true })
      if (blocks.length === 0) continue
      const entry = blocks[0].type === 'text'
        ? [{ type: 'text', text: `${prefix} ${blocks[0].text}` }, ...blocks.slice(1)]
        : [{ type: 'text', text: prefix }, ...blocks]
      const entryBytes = entryTextBytes(entry)
      if (memoryUpdates > 0 && memoryUpdateBytes + entryBytes > memUpdateBytes) continue
      picked.unshift(entry)
      memoryUpdates += 1
      memoryUpdateBytes += entryBytes
      continue
    }
    const whole = keepWhole || message === latestHandoff || message === latestOwnMem || message === latestGroupMem
    if (!whole) {
      full ||= conversationCount >= replayMessages || picked.length >= replayTotalMax || used + utf8Bytes(prefix) + 1 > replayBytes
      if (full) continue
    }
    const cap = whole ? Infinity : replayLineMax
    const blocks = await blocksOfMessage(message, { maxBytes: cap, maxText: cap, resolveImage, includeToolCalls: true })
    if (blocks.length === 0 && !whole) continue
    const entry = blocks.length > 0 && blocks[0].type === 'text'
      ? [{ type: 'text', text: `${prefix} ${blocks[0].text}` }, ...blocks.slice(1)]
      : blocks.length > 0
        ? [{ type: 'text', text: prefix }, ...blocks]
        : [{ type: 'text', text: `${prefix} ` }]
    if (isCurrentInput) entry.push({ type: 'text', text: '[Current input]' })
    const entryBytes = entryTextBytes(entry)
    if (!whole && used + entryBytes > replayBytes) {
      full = true
      continue
    }
    picked.unshift(entry)
    if (!whole) used += entryBytes
    if (message.role !== 'tool' && sourceKind !== ownMemorySource && sourceKind !== groupMemorySource && !isClockSource(message.source)) {
      conversationCount += 1
    }
  }
  if (picked.length === 0) return []
  const headerParts = []
  if (includeSystem && system !== '') headerParts.push(`The team instructions for this conversation:\n${system}`)
  if (memoryNote !== '') headerParts.push(memoryNote)
  if (injectFreshOwn) headerParts.push(freshMemory.own)
  if (freshMemory?.group !== undefined) headerParts.push(freshMemory.group)
  headerParts.push('The conversation so far (oldest first):')
  const continuation = unanswered.length > 0
    ? 'Answer user messages followed by [Current input] and continue any explicitly pending work described by a handoff or a new tool result.'
    : 'Continue any explicitly pending work described by a handoff or a new tool result.'
  return mergeTextBlocks([
    { type: 'text', text: headerParts.join('\n\n') },
    ...picked.flat(),
    { type: 'text', text: `Earlier messages and tool actions are reference only. Do not rerun completed work. ${continuation}` },
  ])
}

// Deterministic condensation digest for non-model local CLI compaction requests.
export function buildCompactDigest(messages, { maxBytes = 8 * 1024, maxLineChars = 300 } = {}) {
  const lines = []
  let used = 0
  for (const message of [...(messages ?? [])].reverse()) {
    if (message?.role === 'system') continue
    const text = textOf(message.content).replace(/\s+/g, ' ').trim()
    if (text === '') continue
    const line = `${message.role}: ${text.slice(0, maxLineChars)}`
    if (lines.length > 0 && used + line.length > maxBytes) break
    lines.push(line)
    used += line.length
  }
  return `[Earlier conversation, condensed]\n${lines.reverse().join('\n')}`
}

// Private-chat brief injected when opening a member's fresh group Session.
export function formatOwnChatBrief(lines = []) {
  return [
    'Your own chat with the user so far (latest messages, oldest first; private, so share only what the group needs):',
    lines.length > 0 ? lines.join('\n') : 'Nothing yet.',
    'This brief does not change. Call read_own_chat when you need something newer or older from your own chat.',
  ].join('\n')
}
