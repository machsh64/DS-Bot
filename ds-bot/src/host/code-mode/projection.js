import { createHash } from 'node:crypto'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { bindingAccessForToolName } from './sdk-gen.js'

const SCRIPT_TOOL_NAMES = new Set(['run_code', 'wait_for_script', 'tool_search'])
// Safe across Anthropic (^[a-zA-Z0-9_-]{1,64}$), OpenAI Chat Completions (<= 40 chars),
// OpenAI Responses (no `|` collision, no trailing `_`, <= 64 chars), Gemini (<= 64 chars), and Bedrock.
const MAX_PROJECTED_CALL_ID_LEN = 40
// What Code Mode adds after the output: the closing line or, for a script that is still
// running, its progress, why the wait ended, and its status. Only at the end, because a
// script can print lines of the same shape.
const TRAILER_RE = /(^|\n)(\[Script (?:(?:completed|cancelled)\b[^\n]*\]|running\b[^\n]*\]\n(?:Yielded foreground wait [^\n]*\n)?\{[^\n]*\}))\s*$/
// In the message of a script that failed, the reason comes after that line.
const FAILED_RE = /^(?:Error: )?([\s\S]*\n)?(\[Script failed · [^\n]*\])\n+(?=Error: )/
const EMPTY_OUTPUT_RE = /^\(script completed with no output\)$/i
const UNSETTLED_DISPATCH_TEXT = 'Tool call did not complete before the script ended.'

function toolCallIdOf(message) {
  if (!message || message.role !== 'tool') return undefined
  return message.toolCallId ?? message.callId ?? message.source?.callId
}

function serializeToolArguments(args) {
  if (typeof args === 'string') return args
  if (args === undefined) return '{}'
  try {
    return JSON.stringify(args)
  } catch {
    return '{}'
  }
}

// The tool results of the script that this wait_for_script call is for. The call may have only the
// beginning of the script's id.
function resultsWaitedFor(call, resultsOfScript) {
  let id
  try {
    id = JSON.parse(call.arguments).toolCallId
  } catch {}
  if (typeof id !== 'string' || id === '') return []
  return resultsOfScript.get(id) ?? resultsOfScript.get([...resultsOfScript.keys()].findLast(key => key.startsWith(id))) ?? []
}

function normalizeToolContent(content) {
  if (Array.isArray(content)) {
    return content.length > 0 ? content : [{ type: 'text', text: '' }]
  }
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (content === undefined || content === null) {
    return [{ type: 'text', text: '' }]
  }
  try {
    return [{ type: 'text', text: JSON.stringify(content) }]
  } catch {
    return [{ type: 'text', text: String(content) }]
  }
}

function textBlocksOf(content) {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
}

// What the closing line says beyond the state, the time and the number of calls: a call that failed
// after the script had returned, values that were not stored, where the whole output is.
function closingNews(line) {
  const [first] = line.split('\n', 1)
  if (first.startsWith('[Script running')) return /^.* · (log: .*)\]$/.exec(first)?.[1] ?? ''
  const rest = first.slice(1, -1).replace(/ · no log$/, '')
  if (rest.startsWith('Script cancelled')) return rest
  return rest.replace(/^Script (?:completed|failed) · [\d.]+ s(?: · (?:\d+\/)?\d+ calls?)?(?: · [\d.]+ KiB passed through unfiltered)?(?: · |$)/, '')
}

// Everything the script handed over, whole: the output is delivered once, so what is left out here
// is gone for the Bot. The output cap of the script has bounded it already.
function scriptNote(resultMessage, label) {
  let news = ''
  const text = textBlocksOf(resultMessage?.content).join('\n').replace(resultMessage?.isError ? FAILED_RE : TRAILER_RE, (_match, before = '', added) => {
    news = closingNews(added)
    return before
  }).trim()
  const output = EMPTY_OUTPUT_RE.test(text) ? '' : text
  if (output === '' && (news === '' || news.startsWith('log: '))) return ''
  return [`${resultMessage.isError ? '[Script error]' : label} ${output}`.trimEnd(), news && `[${news}]`].filter(Boolean).join('\n')
}

// An assistant message cannot hold an image, so the images a script showed follow the tool
// results, from the same internal source as the notices of a background script. An image that is
// there more than once, also in a tool result of the script, is sent once: the copy that has not
// been offloaded.
function scriptImagesMessage(scriptResults, toolResults) {
  const imagesOf = messages => messages.flatMap(message => (Array.isArray(message?.content) ? message.content.filter(block => block?.type === 'image') : []))
  const shown = imagesOf(scriptResults)
  const copies = new Map()
  for (const block of [...imagesOf(toolResults), ...shown]) {
    const id = block.attachment?.attachmentId
    if (!copies.has(id) || (copies.get(id).offloaded && !block.offloaded)) copies.set(id, block)
  }
  const blocks = shown.flatMap((block) => {
    const id = block.attachment?.attachmentId
    if (!id) return [{ type: 'text', text: '[Image not available: it was not saved]' }]
    if (copies.get(id) !== block) return []
    copies.delete(id) // The ledger gives the same block for each time the script showed this image.
    return [block]
  })
  if (blocks.length === 0) return undefined
  return createUserMessage({
    content: [
      { type: 'text', text: '[Shown by your script]' },
      ...blocks,
    ],
    source: { kind: 'code-mode', internal: true },
  })
}

function hasSubstantiveContent(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return false
  return blocks.some(block => {
    if (!block) return false
    if (block.type === 'tool-call') return true
    if (block.type === 'text') return typeof block.text === 'string' && block.text.trim() !== ''
    if (block.type === 'reasoning') return false
    return true
  })
}

function indexPtcDispatches(events) {
  const byParent = new Map()
  if (!Array.isArray(events)) return byParent

  const ensureParent = parentId => {
    let map = byParent.get(parentId)
    if (map === undefined) {
      map = new Map()
      byParent.set(parentId, map)
    }
    return map
  }

  for (const event of events) {
    if (!event || (event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch')) continue
    const data = event.data
    if (!data || typeof data !== 'object') continue
    const parentId = data.parentCallId ?? data.rootCallId
    if (typeof parentId !== 'string' || parentId === '') continue
    const dispatches = ensureParent(parentId)
    const subCallId = typeof data.subCallId === 'string' && data.subCallId !== ''
      ? data.subCallId
      : `${parentId}:ptc:${dispatches.size + 1}`

    if (event.type === 'tool/ptc-dispatch-start') {
      if (!dispatches.has(subCallId)) {
        dispatches.set(subCallId, {
          subCallId,
          name: data.name,
          arguments: data.arguments,
          settled: false,
          isError: false,
          content: undefined,
        })
      }
      continue
    }

    const existing = dispatches.get(subCallId)
    if (existing !== undefined) {
      existing.name = data.name ?? existing.name
      if (data.arguments !== undefined) existing.arguments = data.arguments
      existing.settled = true
      existing.isError = Boolean(data.isError)
      existing.content = data.content
    } else {
      dispatches.set(subCallId, {
        subCallId,
        name: data.name,
        arguments: data.arguments,
        settled: true,
        isError: Boolean(data.isError),
        content: data.content,
      })
    }
  }

  return byParent
}

function eventToMessage(event) {
  if (!event || typeof event !== 'object') return undefined
  const data = event.data
  if (!data || typeof data !== 'object') return undefined
  switch (event.type) {
    case 'user/message':
      return data.role === 'user' ? data : data.message
    case 'system/message':
    case 'developer/message':
    case 'assistant/message': {
      const msg = data.message ?? (typeof data.role === 'string' ? data : undefined)
      if (!msg || !Array.isArray(msg.content) || msg.content.length === 0) return undefined
      return msg
    }
    case 'tool/result':
      return data.message ?? (data.role === 'tool' ? data : undefined)
    default:
      return undefined
  }
}

function extractMessagesFromEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return []
  const nodes = []
  for (const event of events) {
    const message = eventToMessage(event)
    if (message === undefined) continue
    const op = event.surfaceOp
    if (op && typeof op === 'object' && (op.op === 'replace' || op.kind === 'replace') && typeof op.startSeq === 'number' && typeof op.endSeq === 'number') {
      const startIdx = nodes.findIndex(node => node.seq === op.startSeq)
      const endIdx = nodes.findIndex(node => node.seq === op.endSeq)
      if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
        nodes.splice(startIdx, endIdx - startIdx + 1, { seq: event.seq, message })
        continue
      }
    }
    nodes.push({ seq: event.seq, message })
  }
  return nodes.map(node => node.message)
}

export function hasScriptToolCalls(messages) {
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && SCRIPT_TOOL_NAMES.has(block.name)) return true
    }
  }
  return false
}

function collectRemovedScriptCallIds(messages) {
  const ids = new Set()
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && SCRIPT_TOOL_NAMES.has(block.name) && typeof block.id === 'string') {
        ids.add(block.id)
      }
    }
  }
  return ids
}

function collectDirectToolCallIds(messages) {
  const ids = new Set()
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && !SCRIPT_TOOL_NAMES.has(block.name) && typeof block.id === 'string' && block.id !== '') {
        ids.add(block.id)
      }
    }
  }
  return ids
}

function createSubCallIdProjector(existingIds) {
  const used = new Set(existingIds)
  return rawId => {
    const key = String(rawId ?? '')
    const sanitized = key.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+$/, '')
    let candidate
    if (sanitized.length > 0 && sanitized.length <= MAX_PROJECTED_CALL_ID_LEN && !used.has(sanitized)) {
      candidate = sanitized
    } else {
      const hash = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 12)
      const maxPrefix = MAX_PROJECTED_CALL_ID_LEN - 1 - hash.length
      const prefix = sanitized.slice(0, maxPrefix).replace(/_+$/, '') || 'ptc'
      candidate = `${prefix}_${hash}`
      let suffix = 2
      while (used.has(candidate)) {
        const tag = `_${suffix}`
        const baseMax = MAX_PROJECTED_CALL_ID_LEN - tag.length
        candidate = `${prefix.slice(0, Math.max(1, baseMax - 1 - hash.length)).replace(/_+$/, '') || 'ptc'}_${hash}${tag}`
        suffix += 1
      }
    }
    used.add(candidate)
    return candidate
  }
}

function stripReplayState(source) {
  if (!source || typeof source !== 'object' || !Object.hasOwn(source, 'replayState')) return source
  const { replayState: _omitted, ...rest } = source
  return rest
}

export function projectMessagesFromScriptRuns(messages, events = []) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  if (!hasScriptToolCalls(messages)) return messages

  const dispatchesByParent = indexPtcDispatches(events)
  const removedScriptCallIds = collectRemovedScriptCallIds(messages)
  const projectSubCallId = createSubCallIdProjector(collectDirectToolCallIds(messages))
  const projected = []
  const resultsOfScript = new Map()

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]

    if (message?.role === 'tool') {
      const callId = toolCallIdOf(message)
      if (callId !== undefined && removedScriptCallIds.has(callId)) continue
      projected.push(message)
      continue
    }

    if (message?.role !== 'assistant' || !Array.isArray(message.content)) {
      projected.push(message)
      continue
    }

    const hasScriptInMessage = message.content.some(
      block => block?.type === 'tool-call' && SCRIPT_TOOL_NAMES.has(block.name),
    )
    if (!hasScriptInMessage) {
      projected.push(message)
      continue
    }

    // Gather contiguous tool-result messages answering this assistant turn.
    const resultByCallId = new Map()
    let nextIndex = i + 1
    while (nextIndex < messages.length && messages[nextIndex]?.role === 'tool') {
      const toolMsg = messages[nextIndex]
      const callId = toolCallIdOf(toolMsg)
      if (callId !== undefined) resultByCallId.set(callId, toolMsg)
      nextIndex++
    }

    const nextContent = []
    const nextToolResults = []
    const notes = []
    const scriptResults = []
    const earlierResults = []

    for (const block of message.content) {
      if (block?.type !== 'tool-call' || typeof block.name !== 'string' || block.name === '') {
        nextContent.push(block)
        continue
      }

      if (block.name === 'run_code') {
        const dispatchMap = dispatchesByParent.get(block.id)
        const dispatches = dispatchMap ? [...dispatchMap.values()] : []
        const scriptResult = resultByCallId.get(block.id)

        const dispatchResults = []
        for (const dispatch of dispatches) {
          const projectedId = projectSubCallId(dispatch.subCallId)
          nextContent.push({
            type: 'tool-call',
            id: projectedId,
            name: dispatch.name,
            arguments: serializeToolArguments(dispatch.arguments),
          })
          dispatchResults.push(createToolResultMessage({
            callId: projectedId,
            content: dispatch.settled
              ? normalizeToolContent(dispatch.content)
              : [{ type: 'text', text: UNSETTLED_DISPATCH_TEXT }],
            isError: dispatch.settled ? Boolean(dispatch.isError) : true,
          }))
        }
        nextToolResults.push(...dispatchResults)
        resultsOfScript.set(block.id, dispatchResults)
        scriptResults.push(scriptResult)
        const note = scriptNote(scriptResult, '[Script output]')
        if (note !== '') notes.push({ type: 'text', text: note })
        continue
      }

      if (block.name === 'wait_for_script') {
        const waitResult = resultByCallId.get(block.id)
        scriptResults.push(waitResult)
        earlierResults.push(...resultsWaitedFor(block, resultsOfScript))
        const note = scriptNote(waitResult, '[Script result]')
        if (note !== '') notes.push({ type: 'text', text: note })
        continue
      }

      if (block.name === 'tool_search') {
        continue
      }

      nextContent.push(block)
      const directResult = resultByCallId.get(block.id)
      if (directResult !== undefined) nextToolResults.push(directResult)
    }

    for (const note of notes) nextContent.push(note)

    if (hasSubstantiveContent(nextContent)) {
      const nextSource = stripReplayState(message.source)
      projected.push(nextSource === message.source
        ? { ...message, content: nextContent }
        : { ...message, content: nextContent, source: nextSource })
      for (const toolMsg of nextToolResults) projected.push(toolMsg)
    }
    const images = scriptImagesMessage(scriptResults, [...earlierResults, ...nextToolResults])
    if (images !== undefined) projected.push(images)

    i = nextIndex - 1
  }

  return projected
}

export function projectScriptRunsAsDirectToolCalls(events) {
  const messages = extractMessagesFromEvents(events)
  return projectMessagesFromScriptRuns(messages, events)
}

function toNameSet(declaredToolNames) {
  if (declaredToolNames instanceof Set) return declaredToolNames
  const set = new Set()
  if (declaredToolNames && typeof declaredToolNames[Symbol.iterator] === 'function') {
    for (const entry of declaredToolNames) {
      const name = typeof entry === 'string' ? entry : entry?.name
      if (typeof name === 'string' && name !== '') set.add(name)
    }
  }
  return set
}

const isDeclaredForCodeMode = (name, declared) => declared.has(name) || name === 'run_code' || name === 'wait_for_script'

export function hasUndeclaredToolCalls(messages, declaredToolNames) {
  if (!Array.isArray(messages) || messages.length === 0) return false
  const declared = toNameSet(declaredToolNames)
  if (declared.size === 0) return false
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && typeof block.name === 'string' && block.name !== '' && !isDeclaredForCodeMode(block.name, declared)) {
        return true
      }
    }
  }
  return false
}

function formatProjectedCallArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') return ''
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (trimmed === '' || trimmed === '{}') return ''
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0) {
        return ''
      }
      return JSON.stringify(parsed)
    } catch {
      return JSON.stringify(rawArgs)
    }
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs) && Object.keys(rawArgs).length === 0) {
    return ''
  }
  return serializeToolArguments(rawArgs)
}

function formatSearchToolsExpression(rawArgs) {
  let parsed
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (trimmed === '' || trimmed === '{}') return 'searchTools("")'
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return `searchTools(${JSON.stringify(rawArgs)})`
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    parsed = rawArgs
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return `searchTools(${JSON.stringify(String(parsed ?? ''))})`
  }
  const query = typeof parsed.query === 'string' ? parsed.query : ''
  const opts = {}
  if (typeof parsed.limit === 'number' && Number.isFinite(parsed.limit)) opts.limit = parsed.limit
  if (typeof parsed.namespace === 'string' && parsed.namespace !== '') opts.namespace = parsed.namespace
  return Object.keys(opts).length > 0
    ? `searchTools(${JSON.stringify(query)}, ${JSON.stringify(opts)})`
    : `searchTools(${JSON.stringify(query)})`
}

function formatProjectedCallExpression(call) {
  if (call.name === 'tool_search') return formatSearchToolsExpression(call.arguments)
  const args = formatProjectedCallArgs(call.arguments)
  const access = bindingAccessForToolName(call.name)
  return args === '' ? `await ${access}()` : `await ${access}(${args})`
}

function buildProjectedScriptCode(hiddenCalls) {
  if (hiddenCalls.length === 1) {
    return `return ${formatProjectedCallExpression(hiddenCalls[0])}`
  }
  const lines = hiddenCalls.map((call, idx) => `const r${idx + 1} = ${formatProjectedCallExpression(call)}`)
  lines.push(`return [${hiddenCalls.map((_, idx) => `r${idx + 1}`).join(', ')}]`)
  return lines.join('\n')
}

function buildProjectedScriptResult(callId, hiddenCalls, resultByCallId) {
  if (hiddenCalls.length === 1) {
    const orig = resultByCallId.get(hiddenCalls[0].id)
    if (orig !== undefined) {
      return createToolResultMessage({
        callId,
        content: normalizeToolContent(orig.content),
        isError: Boolean(orig.isError),
      })
    }
    return createToolResultMessage({
      callId,
      content: [{ type: 'text', text: UNSETTLED_DISPATCH_TEXT }],
      isError: true,
    })
  }
  const sections = []
  const extraBlocks = []
  let allErrors = true
  for (const [idx, call] of hiddenCalls.entries()) {
    const orig = resultByCallId.get(call.id)
    const access = call.name === 'tool_search' ? 'searchTools' : bindingAccessForToolName(call.name)
    if (orig === undefined) {
      sections.push(`[r${idx + 1} ${access} · unsettled]\n${UNSETTLED_DISPATCH_TEXT}`)
      continue
    }
    if (!orig.isError) allErrors = false
    const tag = `[r${idx + 1} ${access}${orig.isError ? ' · error' : ''}]`
    const text = textBlocksOf(orig.content).join('\n')
    sections.push(text ? `${tag}\n${text}` : tag)
    if (Array.isArray(orig.content)) {
      for (const block of orig.content) {
        if (block && block.type !== 'text') extraBlocks.push(block)
      }
    }
  }
  return createToolResultMessage({
    callId,
    content: [{ type: 'text', text: sections.join('\n\n') }, ...extraBlocks],
    isError: allErrors,
  })
}

// The result of a call that is separated from it by another message. A later call that
// reuses the id owns every result after it.
function findLateToolResult(messages, from, callId) {
  for (let i = from; i < messages.length; i++) {
    const message = messages[i]
    if (message?.role === 'tool' && toolCallIdOf(message) === callId) return message
    if (message?.role === 'assistant' && Array.isArray(message.content)
      && message.content.some(block => block?.type === 'tool-call' && block.id === callId)) return undefined
  }
  return undefined
}

// Project historical direct calls to tools that are no longer declared at top level
// (e.g. an older session upgraded into layered/code-only Code Mode) into deterministic
// `run_code` calls and results on the fly without mutating persisted session logs.
export function projectDirectToolCallsForCodeMode(messages, declaredToolNames) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const declared = toNameSet(declaredToolNames)
  if (!declared.has('run_code') || !hasUndeclaredToolCalls(messages, declared)) return messages

  const existingCallIds = new Set()
  for (const message of messages) {
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'tool-call' && typeof block.id === 'string' && block.id !== '') {
          existingCallIds.add(block.id)
        }
      }
    } else if (message?.role === 'tool') {
      const callId = toolCallIdOf(message)
      if (typeof callId === 'string' && callId !== '') existingCallIds.add(callId)
    }
  }

  const projectCallId = createSubCallIdProjector(existingCallIds)
  const projected = []
  // Results that arrived after another message and were folded into their `run_code` result.
  const foldedResults = new Set()

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]

    if (foldedResults.has(message)) continue
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) {
      projected.push(message)
      continue
    }

    const hasHiddenInMessage = message.content.some(
      block => block?.type === 'tool-call' && typeof block.name === 'string' && block.name !== '' && !isDeclaredForCodeMode(block.name, declared),
    )
    if (!hasHiddenInMessage) {
      projected.push(message)
      let nextIndex = i + 1
      while (nextIndex < messages.length && messages[nextIndex]?.role === 'tool') {
        if (!foldedResults.has(messages[nextIndex])) projected.push(messages[nextIndex])
        nextIndex++
      }
      i = nextIndex - 1
      continue
    }

    const resultByCallId = new Map()
    const contiguousTools = []
    let nextIndex = i + 1
    while (nextIndex < messages.length && messages[nextIndex]?.role === 'tool') {
      const toolMsg = messages[nextIndex]
      if (foldedResults.has(toolMsg)) {
        nextIndex++
        continue
      }
      contiguousTools.push(toolMsg)
      const callId = toolCallIdOf(toolMsg)
      if (callId !== undefined && !resultByCallId.has(callId)) resultByCallId.set(callId, toolMsg)
      nextIndex++
    }

    const nextContent = []
    const nextToolResults = []
    const hiddenCalls = []
    const declaredIdsInTurn = new Set()
    const hiddenIdsInTurn = new Set()
    const consumedToolMessages = new Set()

    for (const block of message.content) {
      if (block?.type !== 'tool-call' || typeof block.name !== 'string' || block.name === '') {
        nextContent.push(block)
        continue
      }
      if (isDeclaredForCodeMode(block.name, declared)) {
        nextContent.push(block)
        if (typeof block.id === 'string' && block.id !== '') declaredIdsInTurn.add(block.id)
        const directResult = resultByCallId.get(block.id)
        if (directResult !== undefined) {
          nextToolResults.push(directResult)
          consumedToolMessages.add(directResult)
        }
        continue
      }
      hiddenCalls.push(block)
      if (typeof block.id === 'string' && block.id !== '') hiddenIdsInTurn.add(block.id)
    }

    if (hiddenCalls.length > 0) {
      for (const call of hiddenCalls) {
        if (typeof call.id === 'string' && call.id !== '' && !resultByCallId.has(call.id) && !declaredIdsInTurn.has(call.id)) {
          const late = findLateToolResult(messages, nextIndex, call.id)
          if (late !== undefined) {
            resultByCallId.set(call.id, late)
            foldedResults.add(late)
          }
        }
        const hiddenResult = resultByCallId.get(call.id)
        if (hiddenResult !== undefined) consumedToolMessages.add(hiddenResult)
      }
      const seed = typeof hiddenCalls[0].id === 'string' && hiddenCalls[0].id !== ''
        ? `cm_${hiddenCalls[0].id}`
        : `cm_turn_${i}`
      const syntheticId = projectCallId(seed)
      nextContent.push({
        type: 'tool-call',
        id: syntheticId,
        name: 'run_code',
        arguments: JSON.stringify({ code: buildProjectedScriptCode(hiddenCalls) }),
      })
      nextToolResults.push(buildProjectedScriptResult(syntheticId, hiddenCalls, resultByCallId))
    }

    const trailingExtraTools = contiguousTools.filter(toolMsg => {
      if (consumedToolMessages.has(toolMsg)) return false
      const callId = toolCallIdOf(toolMsg)
      return callId === undefined || !hiddenIdsInTurn.has(callId) || declaredIdsInTurn.has(callId)
    })

    const nextSource = stripReplayState(message.source)
    projected.push(nextSource === message.source
      ? { ...message, content: nextContent }
      : { ...message, content: nextContent, source: nextSource })
    for (const toolMsg of nextToolResults) projected.push(toolMsg)
    for (const extraTool of trailingExtraTools) projected.push(extraTool)

    i = nextIndex - 1
  }

  return projected
}
