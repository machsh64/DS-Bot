// On-demand MCP tool discovery and execution for Model Bots.
//
// Connected MCP servers (Connectors, MCP Plugins, Capabilities, and DSH profile
// MCP servers) register every `mcp__<server>__<tool>` on `ctx.tools`. Sending
// dozens or hundreds of full MCP JSON Schemas in every LLM request bloats
// prompt tokens and busts prefix caches whenever a slow MCP server connects or
// reconnects.
//
// In lazy mode (default for Model Bots when code-mode is off), `mcp__*` tools
// remain registered and directly executable in `ctx.tools` (preserving all
// masks, guards, approvals, MCP call logging, and silent compatibility with
// direct calls), while `system-prompt/assemble` folds their full schemas out
// of `assembled.tools` into:
//   - a compact, prefix-pinnable `mcp:__dsbot_catalog__` section listing servers
//     and tool names;
//   - two lightweight team tools: `mcp_search` (discover tools and inspect
//     flattened parameter schemas on demand) and `mcp_call` (invoke any visible
//     `mcp__*` tool through DSH's native `ToolExecutionPipeline`).
import { AsyncLocalStorage } from 'node:async_hooks'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { isSessionPrefixWarm, lastSessionUsage } from './cache-prefix.js'
import { LAZY_MCP_TOOLS } from './constants.js'
import { hasPtcExecutorSection, isModernToolRegistry, lookupExecutableTool, sameToolDefinition } from './dsh-tools-compat.js'
import { inlineToolSchemaRefs } from './tool-schema.js'
import { output, projectToolSchemaEntry, toolSchemasOf } from './tools.js'

export const LAZY_MCP_CATALOG_SECTION = 'mcp:__dsbot_catalog__'
const CATALOG_SECTION_ORDER = 10315
// Same server/tool split as `mcp-calls.js`: server ends at the first `__`.
const MCP_TOOL_RE = /^mcp__((?:[A-Za-z0-9-]|_(?!_)){1,32})__(.+)$/
const DEFAULT_INLINE_PER_SERVER = 12
const DEFAULT_MAX_SERVERS_INLINE = 24
const DEFAULT_SEARCH_LIMIT = 15
const MAX_SEARCH_LIMIT = 50
const INLINE_SCHEMA_MAX_COUNT = 8
const INLINE_SCHEMA_MAX_BYTES = 16_000
const SINGLE_TOOL_SCHEMA_MAX_BYTES = 64_000
const SUMMARY_DESC_MAX_CHARS = 140
const ARGS_ERROR_RE = /invalid arguments|tool_args_invalid|toolargserror|required property|must be (?:a|an) |additional properties|unknown property/i
// Align transient 0-MCP reconnect grace window with `DEFAULT_TRANSIENT_ABSENCE_STEPS`
// in `cache-prefix.js` so brief reconnects preserve prefix cache while permanent
// disconnects retire `mcp_search`/`mcp_call` cleanly.
const MAX_TRANSIENT_ZERO_STEPS = 2
// Fallback sweep TTL for standalone `ds_bot_connector_scope` evaluations that
// never enter `scopeTeamTools` (well past any real async prompt assembly).
const UNCLAIMED_SLOT_SWEEP_MS = 30_000

const LAZY_MCP_TOOL_SET = new Set(LAZY_MCP_TOOLS)

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

export const isMcpToolName = name => typeof name === 'string' && name.startsWith('mcp__')

// DSH 0.2.2 passes `(toolName: string, nested: boolean)` to `pipeline.reject`,
// while DSH 0.2.3/0.3.0 passes an execution input object `{ name, ... }`.
export function rejectMcpCallTarget(target) {
  const toolName = typeof target === 'string' ? target : target?.name
  if (isMcpToolName(toolName)) return undefined
  const message = `mcp_call only invokes MCP tools (names starting with "mcp__"). Call "${String(toolName ?? '')}" directly instead.`
  if (typeof target === 'string') return { code: 'UNKNOWN_TOOL', message }
  return Object.assign(new Error(message), { code: 'UNKNOWN_TOOL' })
}

export function parseMcpToolName(name) {
  if (!isMcpToolName(name)) return null
  const match = MCP_TOOL_RE.exec(name)
  if (match !== null) return { server: match[1], tool: match[2] }
  const rest = name.slice(5)
  const sep = rest.indexOf('__')
  if (sep > 0 && sep + 2 < rest.length) {
    return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) }
  }
  return { server: 'mcp', tool: rest || name }
}

function oneLine(text, maxChars) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

function summarizeParamKeys(parameters) {
  if (!parameters || typeof parameters !== 'object') return ''
  const props = parameters.properties
  if (!props || typeof props !== 'object') return ''
  const required = new Set(Array.isArray(parameters.required) ? parameters.required : [])
  const keys = Object.keys(props)
  if (keys.length === 0) return ''
  const shown = keys.slice(0, 8).map(key => (required.has(key) ? `${key}*` : key))
  const suffix = keys.length > 8 ? `, +${keys.length - 8}` : ''
  return `[${shown.join(', ')}${suffix}]`
}

function groupToolsByServer(tools) {
  const groups = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || !isMcpToolName(tool.name)) continue
    const parsed = parseMcpToolName(tool.name)
    if (!parsed) continue
    let list = groups.get(parsed.server)
    if (list === undefined) {
      list = []
      groups.set(parsed.server, list)
    }
    list.push({ tool, parsed })
  }
  return [...groups.entries()]
    .sort(([a], [b]) => cmp(a, b))
    .map(([server, items]) => [
      server,
      items.sort((a, b) => cmp(a.tool.name, b.tool.name)),
    ])
}

export function renderLazyMcpCatalog(tools, {
  maxInlinePerServer = DEFAULT_INLINE_PER_SERVER,
  maxServersWithInline = DEFAULT_MAX_SERVERS_INLINE,
} = {}) {
  const grouped = groupToolsByServer(tools)
  if (grouped.length === 0) return ''

  const lines = [
    '# Available MCP tools (on-demand)',
    'MCP tool schemas are loaded on demand to save context tokens.',
    'Call `mcp_search` (by `query`, `server`, or `names`) to inspect parameter schemas, and `mcp_call` (with `name` and `arguments`) to invoke any MCP tool.',
    '',
  ]

  for (let index = 0; index < grouped.length; index += 1) {
    const [server, items] = grouped[index]
    const count = items.length
    const countLabel = `${count} ${count === 1 ? 'tool' : 'tools'}`
    if (index >= maxServersWithInline) {
      lines.push(`- ${server} (${countLabel}; use mcp_search with server="${server}")`)
      continue
    }
    const shown = items.slice(0, maxInlinePerServer).map(entry => entry.tool.name)
    const remaining = count - shown.length
    const suffix = remaining > 0 ? `, … (+${remaining} more; use mcp_search with server="${server}")` : ''
    lines.push(`- ${server} (${countLabel}): ${shown.join(', ')}${suffix}`)
  }

  return lines.join('\n')
}

function tokenizeQuery(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s/_.:-]+/)
    .map(token => token.trim())
    .filter(Boolean)
}

function scoreToolMatch(tool, parsed, tokens) {
  if (tokens.length === 0) return 1
  const fullName = tool.name.toLowerCase()
  const server = parsed.server.toLowerCase()
  const shortName = parsed.tool.toLowerCase()
  const desc = String(tool.description ?? '').toLowerCase()
  const paramKeys = Object.keys(tool.parameters?.properties ?? {}).join(' ').toLowerCase()

  let matchedTokens = 0
  let score = 0
  for (const token of tokens) {
    if (fullName === token || shortName === token) {
      matchedTokens += 1
      score += 10
    } else if (shortName.includes(token)) {
      matchedTokens += 1
      score += 6
    } else if (server.includes(token)) {
      matchedTokens += 1
      score += 5
    } else if (fullName.includes(token)) {
      matchedTokens += 1
      score += 4
    } else if (desc.includes(token)) {
      matchedTokens += 1
      score += 2
    } else if (paramKeys.includes(token)) {
      matchedTokens += 1
      score += 1
    }
  }
  return matchedTokens === tokens.length ? score + 100 : matchedTokens > 0 ? score : 0
}

function formatDetailedTool(tool) {
  const resolved = inlineToolSchemaRefs(tool.parameters ?? { type: 'object', properties: {} })
  const desc = oneLine(tool.description, 400)
  const lines = [`### ${tool.name}`]
  if (desc) lines.push(desc)
  lines.push(`Parameters: ${JSON.stringify(resolved)}`)
  return lines.join('\n')
}

function formatSummaryTool(tool) {
  const keys = summarizeParamKeys(tool.parameters)
  const desc = oneLine(tool.description, SUMMARY_DESC_MAX_CHARS)
  const parts = [`- ${tool.name}`]
  if (keys) parts.push(keys)
  if (desc) parts.push(`— ${desc}`)
  return parts.join(' ')
}

export function searchMcpTools(tools, { query, server, names, limit } = {}) {
  const entries = (Array.isArray(tools) ? tools : [])
    .filter(tool => tool && isMcpToolName(tool.name))
    .map(tool => ({ tool, parsed: parseMcpToolName(tool.name) }))
    .filter(entry => entry.parsed !== null)
    .sort((a, b) => cmp(a.tool.name, b.tool.name))

  if (entries.length === 0) {
    return 'No MCP tools are currently available for this Bot.'
  }

  const cap = Number.isInteger(limit) && limit > 0
    ? Math.min(limit, MAX_SEARCH_LIMIT)
    : DEFAULT_SEARCH_LIMIT

  // 1. Exact lookup by `names` — always returns full parameter schemas, honoring `limit`.
  const requestedNames = Array.isArray(names)
    ? [...new Set(names.map(item => String(item ?? '').trim()).filter(Boolean))]
    : []
  if (requestedNames.length > 0) {
    const byName = new Map(entries.map(entry => [entry.tool.name, entry]))
    const sliced = requestedNames.slice(0, cap)
    const truncated = requestedNames.length - sliced.length
    const found = []
    const missing = []
    for (const wanted of sliced) {
      const exact = byName.get(wanted)
      if (exact !== undefined) {
        found.push(exact.tool)
      } else {
        missing.push(wanted)
      }
    }
    const blocks = []
    let detailBytes = 0
    let degraded = 0
    let oversizedFirst = false
    for (let i = 0; i < found.length; i += 1) {
      const tool = found[i]
      const detailed = formatDetailedTool(tool)
      const bytes = Buffer.byteLength(detailed, 'utf8')
      const allowed = i === 0
        ? bytes <= SINGLE_TOOL_SCHEMA_MAX_BYTES
        : detailBytes + bytes <= INLINE_SCHEMA_MAX_BYTES
      if (allowed) {
        blocks.push(detailed)
        detailBytes += bytes
      } else {
        blocks.push(formatSummaryTool(tool))
        degraded += 1
        if (i === 0) oversizedFirst = true
      }
    }
    if (degraded > 0) {
      blocks.push(
        oversizedFirst
          ? `(${degraded} matched ${degraded === 1 ? 'tool' : 'tools'} shown as summaries because the parameter schema exceeds the ${SINGLE_TOOL_SCHEMA_MAX_BYTES}-byte single-tool safety cap.)`
          : `(${degraded} additional matched ${degraded === 1 ? 'tool' : 'tools'} shown as summaries to stay within the schema byte budget; call mcp_search with fewer names to inspect full parameter schemas.)`,
      )
    }
    if (missing.length > 0) {
      const suggestions = []
      for (const wanted of missing) {
        const lower = wanted.toLowerCase()
        const close = entries
          .filter(entry => entry.tool.name.toLowerCase().includes(lower) || entry.parsed.tool.toLowerCase().includes(lower))
          .slice(0, 3)
          .map(entry => entry.tool.name)
        suggestions.push(close.length > 0 ? `${wanted} (did you mean: ${close.join(', ')}?)` : wanted)
      }
      blocks.push(`Not found: ${suggestions.join('; ')}`)
    }
    if (truncated > 0) {
      blocks.push(`(${truncated} additional requested ${truncated === 1 ? 'name' : 'names'} omitted due to limit=${cap}.)`)
    }
    return blocks.join('\n\n')
  }

  // 2. Optional `server` filter (matches both the first-`__` parsed server name
  // and raw `mcp__<server>__` prefix fallback, and tolerates omitting the
  // `dsbp-` plugin prefix).
  const wantedServer = typeof server === 'string' ? server.trim().toLowerCase() : ''
  let pool = entries
  if (wantedServer !== '') {
    const matchesServer = (entry, candidate) => (
      entry.parsed.server.toLowerCase() === candidate
      || entry.tool.name.toLowerCase().startsWith(`mcp__${candidate}__`)
    )
    let matched = entries.filter(entry => matchesServer(entry, wantedServer))
    if (matched.length === 0 && !wantedServer.startsWith('dsbp-')) {
      matched = entries.filter(entry => matchesServer(entry, `dsbp-${wantedServer}`))
    }
    if (matched.length === 0) {
      const servers = [...new Set(entries.map(entry => entry.parsed.server))].sort(cmp)
      return `No MCP tools found for server "${server}". Available servers: ${servers.join(', ')}.`
    }
    pool = matched
  }

  // 3. Optional keyword `query` filter & relevance ranking.
  const queryText = typeof query === 'string' ? query.trim() : ''
  if (queryText === '' && wantedServer === '') {
    const grouped = groupToolsByServer(pool.map(entry => entry.tool))
    const lines = [`Available MCP tools (${pool.length} across ${grouped.length} ${grouped.length === 1 ? 'server' : 'servers'}):`]
    let remainingBudget = cap
    for (const [srv, items] of grouped) {
      if (remainingBudget <= 0) {
        lines.push(`- ${srv} (${items.length}; use mcp_search with server="${srv}")`)
        continue
      }
      const shown = items.slice(0, remainingBudget).map(entry => entry.tool.name)
      remainingBudget -= shown.length
      const remaining = items.length - shown.length
      const suffix = remaining > 0 ? `, … (+${remaining} more)` : ''
      lines.push(`- ${srv} (${items.length}): ${shown.join(', ')}${suffix}`)
    }
    lines.push('', 'Pass `server`, `query`, or `names` to inspect full parameter schemas.')
    return lines.join('\n')
  }

  let matched = pool
  if (queryText !== '' && queryText !== '*') {
    const tokens = tokenizeQuery(queryText)
    if (tokens.length > 0) {
      const scored = pool
        .map(entry => ({ entry, score: scoreToolMatch(entry.tool, entry.parsed, tokens) }))
        .filter(item => item.score > 0)
      const fullMatches = scored.filter(item => item.score >= 100)
      const chosen = (fullMatches.length > 0 ? fullMatches : scored)
        .sort((a, b) => b.score - a.score || cmp(a.entry.tool.name, b.entry.tool.name))
      matched = chosen.map(item => item.entry)
    }
  }

  if (matched.length === 0) {
    const servers = [...new Set(entries.map(entry => entry.parsed.server))].sort(cmp)
    return `No MCP tools matched "${queryText}". Available servers: ${servers.join(', ')}.`
  }

  const page = matched.slice(0, cap)
  const truncated = matched.length - page.length

  // Inline full parameter schemas when the result set is small so the model can
  // invoke `mcp_call` immediately on the next step without a second lookup.
  if (page.length <= INLINE_SCHEMA_MAX_COUNT) {
    const detailed = page.map(entry => formatDetailedTool(entry.tool))
    const body = detailed.join('\n\n')
    if (Buffer.byteLength(body, 'utf8') <= INLINE_SCHEMA_MAX_BYTES) {
      const header = `Found ${matched.length} MCP ${matched.length === 1 ? 'tool' : 'tools'}${truncated > 0 ? ` (showing ${page.length})` : ''}:`
      return `${header}\n\n${body}`
    }
  }

  const lines = [
    `Found ${matched.length} MCP ${matched.length === 1 ? 'tool' : 'tools'}${truncated > 0 ? ` (showing first ${page.length})` : ''}:`,
    ...page.map(entry => formatSummaryTool(entry.tool)),
    '',
    'Call `mcp_search` with `names: [...]` to inspect full JSON parameter schemas before calling `mcp_call`.',
  ]
  return lines.join('\n')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extractResultText(result) {
  if (Array.isArray(result?.content)) {
    const texts = result.content
      .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
      .map(block => block.text)
    if (texts.length > 0) return texts.join('\n')
  }
  if (typeof result?.error?.message === 'string' && result.error.message.trim() !== '') {
    return result.error.message
  }
  return 'MCP tool call failed.'
}

function looksLikeArgsError(result, message) {
  const code = String(result?.error?.info?.code ?? '')
  const name = String(result?.error?.info?.name ?? '')
  if (code === 'TOOL_ARGS_INVALID' || name === 'ToolArgsError') return true
  return ARGS_ERROR_RE.test(String(message ?? ''))
}

function insertSectionInOrder(sections, section) {
  const list = Array.isArray(sections) ? sections : []
  const filtered = list.filter(item => item?.name !== section.name)
  const targetOrder = typeof section.order === 'number' ? section.order : Infinity
  const index = filtered.findIndex(item => typeof item?.order === 'number' && item.order > targetOrder)
  if (index === -1) return [...filtered, section]
  return [...filtered.slice(0, index), section, ...filtered.slice(index)]
}

export function install(rt) {
  const { ctx } = rt
  // Per-session epoch latch with bounded transient-absence grace: once a Bot
  // session folds MCP tools in a context epoch, keep `mcp_search` and `mcp_call`
  // through brief reconnect windows (`<= MAX_TRANSIENT_ZERO_STEPS`) so the tool
  // header never flickers and busts prefix cache, then retire them automatically
  // if MCP tools remain permanently absent.
  const latchedEpochs = new Map()

  const currentEpoch = sessionId => rt.contextRuntime?.epochOf?.(sessionId) ?? 0

  const getLatch = (sessionId) => {
    const entry = latchedEpochs.get(sessionId)
    if (entry === undefined) return undefined
    if (entry.epoch !== currentEpoch(sessionId)) {
      latchedEpochs.delete(sessionId)
      return undefined
    }
    return entry
  }

  const isLatched = (sessionId) => getLatch(sessionId) !== undefined

  const latchSession = (sessionId) => {
    if (typeof sessionId === 'string' && sessionId !== '') {
      latchedEpochs.set(sessionId, { epoch: currentEpoch(sessionId), zeroSteps: 0 })
    }
  }

  const noteZeroMcpStepInGrace = (sessionId) => {
    const entry = getLatch(sessionId)
    if (entry === undefined) return
    // Cap at MAX_TRANSIENT_ZERO_STEPS while provider-owned tools for this
    // assembly still retain meta tools, so overlapping assemblies in the same
    // reconnect window never clear the pinned catalog out of sync with provider
    // tools; the next assembly sees `isWithinZeroGrace === false`, strips meta
    // tools from provider tools, and retires the latch + catalog in lockstep.
    entry.zeroSteps = Math.min(entry.zeroSteps + 1, MAX_TRANSIENT_ZERO_STEPS)
  }

  const isSessionWarmForGrace = (session) => {
    if (!session || typeof session !== 'object') return true
    if (lastSessionUsage(session) === undefined) return true
    return (rt.prefixTracker?.isSessionPrefixWarm ?? isSessionPrefixWarm)(session)
  }

  const noteZeroMcpStep = (sessionId, session) => {
    const entry = getLatch(sessionId)
    if (entry === undefined) return false
    if (!isSessionWarmForGrace(session)) {
      latchedEpochs.delete(sessionId)
      return false
    }
    entry.zeroSteps += 1
    if (entry.zeroSteps > MAX_TRANSIENT_ZERO_STEPS) {
      latchedEpochs.delete(sessionId)
      return false
    }
    return true
  }

  const isWithinZeroGrace = (sessionId, session) => {
    const entry = getLatch(sessionId)
    if (entry === undefined) return false
    if (!isSessionWarmForGrace(session)) return false
    return entry.zeroSteps < MAX_TRANSIENT_ZERO_STEPS
  }

  const forgetSession = (sessionId) => {
    if (typeof sessionId === 'string' && sessionId !== '') {
      latchedEpochs.delete(sessionId)
    }
  }

  const resolveScopeFor = (sessionId, scope, slotOrContext) => (
    scope
    ?? (slotOrContext && typeof slotOrContext === 'object' ? (slotOrContext.scope ?? slotOrContext.agent) : undefined)
    ?? ctx.get?.('agents')?.get?.(sessionId)
  )

  // Side-effect-free detection of DSH's built-in PTC executor (e.g. preset-ptc
  // mounting `@deepseek-ai/dsh-tool-executor-ptc`): on DSH 0.2.2, `run_code` is
  // synthesized inside `PtcExecutor.describe()` rather than registered on
  // `ctx.tools`, so `definitions()` never contains `run_code`. Checking the
  // selected executor's declared prompt sections detects PTC without booting
  // the PTC runtime or breaking lightweight mocks that omit `selectExecutor`.
  const isPtcExecutorActive = (scope) => {
    // DSH 0.3+/0.4 `PtcToolRegistry` exposes `run_code` (and not DS Bot's `wait_for_script`)
    // via O(1) `get()` without enumerating `getAll()` or booting the PTC runtime.
    if (typeof ctx.tools?.get === 'function' && typeof ctx.tools?.definitions !== 'function') {
      try {
        if (ctx.tools.get('run_code', scope) !== undefined && ctx.tools.get('wait_for_script', scope) === undefined) {
          return true
        }
      } catch {
        // Fall through to DSH 0.2.2 `selectExecutor` probe.
      }
    }
    if (typeof ctx.tools?.selectExecutor !== 'function') return false
    try {
      const executor = ctx.tools.selectExecutor(scope)
      if (!executor || typeof executor !== 'object') return false
      return hasPtcExecutorSection(executor.sections)
    } catch {
      return false
    }
  }

  const isLazyEnabledFor = (sessionId, scope) => {
    if (typeof sessionId !== 'string' || !rt.isBotSession(sessionId)) return false
    if (rt.isLocalAgentSession?.(sessionId) === true) return false
    if (rt.contextRuntime?.isLocal?.(sessionId) === true) return false
    if (rt.config?.mcpToolLoading === 'eager' || rt.state?.prefs?.mcpToolLoading === 'eager') return false
    const botId = rt.selfOf?.(sessionId)
    const bot = botId === undefined ? undefined : rt.botOf?.(botId)
    if (bot?.mcpToolLoading === 'eager') return false
    if (rt.isLocalAgentRef?.(bot?.model || bot?.appliedModel) === true) return false
    const codeMode = rt.codeModeFor?.(sessionId)
    if (codeMode !== undefined && codeMode !== 'off') return false
    if (isPtcExecutorActive(resolveScopeFor(sessionId, scope))) return false
    return true
  }

  const isDeniedMcpForBot = (botId, name) => {
    if (!botId || typeof name !== 'string') return false
    const offPrefixes = rt.connectorOffFor?.(botId) ?? []
    if (offPrefixes.some(prefix => prefix && name.startsWith(prefix))) return true
    if (rt.isPluginToolBlockedForBot?.(botId, name) === true) return true
    return false
  }

  const visibleMcpToolsFor = (agent, sessionId, exec) => {
    const schemas = toolSchemasOf(ctx, agent)
    if (!Array.isArray(schemas)) return []
    const botId = rt.selfOf?.(sessionId)
    return schemas
      .filter(tool => (
        tool
        && isMcpToolName(tool.name)
        && !isDeniedMcpForBot(botId, tool.name)
        && (exec === undefined || resolveExecutableMcpTool(tool.name, exec) !== undefined)
      ))
      .sort((a, b) => cmp(a.name, b.name))
  }

  // Maps each synthesized filtered DSH 0.2.3/0.3.0 `ToolStep` (whose `declarations`
  // intentionally omit folded `mcp__*` tools) to the exact `Map<name, definition>`
  // of MCP tools that were folded out for that step, so `mcp_call` enforces exact
  // step-snapshot identity whether the host passes the raw or filtered `ToolStep`.
  const foldedMcpByToolStep = new WeakMap()

  // Maps each synthesized filtered DSH 0.2.2 `toolSet` (whose `view()` omits
  // folded `mcp__*` tools) to `{ originalToolSet, foldedMap }` so `mcp_search`
  // and `mcp_call` honor exact step-snapshot identity for folded MCP tools while
  // keeping non-folded / denied tools strictly blocked by the filtered `toolSet`.
  const foldedMcpByToolSet = new WeakMap()

  const resolveSlotOf = (slotOrContext) => {
    if (!slotOrContext || typeof slotOrContext !== 'object') return undefined
    if (Object.hasOwn(slotOrContext, 'snapshot') && Object.hasOwn(slotOrContext, 'claimed')) {
      return slotOrContext
    }
    return assemblySlots.get(slotOrContext)
  }

  const attachFoldedMcpToToolStep = (toolStep, slotOrContext) => {
    if (!toolStep || typeof toolStep !== 'object') return
    const slot = resolveSlotOf(slotOrContext)
    if (slot?.claimed) return
    const snapshot = slot?.snapshot
    if (snapshot?.active === true && Array.isArray(snapshot.mcpTools)) {
      foldedMcpByToolStep.set(toolStep, new Map(snapshot.mcpTools.map(tool => [tool.name, tool])))
    } else {
      foldedMcpByToolStep.delete(toolStep)
    }
  }

  const attachFoldedMcpToToolSet = (filteredToolSet, slotOrContext, originalToolSet) => {
    if (!filteredToolSet || typeof filteredToolSet !== 'object') return
    const slot = resolveSlotOf(slotOrContext)
    if (slot?.claimed) return
    const snapshot = slot?.snapshot
    if (snapshot?.active === true && Array.isArray(snapshot.mcpTools)) {
      foldedMcpByToolSet.set(filteredToolSet, {
        originalToolSet,
        foldedMap: new Map(snapshot.mcpTools.map(tool => [tool.name, tool])),
      })
    } else {
      foldedMcpByToolSet.delete(filteredToolSet)
    }
  }

  // Carries the active `mcp_call` step admission (`toolSet` on DSH 0.2.2,
  // `toolStep` on DSH 0.2.3/0.3.0) across nested `ToolExecutionPipeline` lookup
  // without bypassing step-level admission boundaries.
  const activeCallAdmission = new AsyncLocalStorage()

  const resolveExecutableMcpTool = (targetName, exec) => {
    if (!isMcpToolName(targetName)) return undefined
    if (typeof ctx.tools?.executable === 'function') {
      const setEntry = exec?.toolSet && typeof exec.toolSet === 'object'
        ? foldedMcpByToolSet.get(exec.toolSet)
        : undefined
      if (setEntry !== undefined) {
        // When lazy MCP folded this DSH 0.2.2 step's `toolSet`, every allowed
        // `mcp__*` tool in that step is in `setEntry.foldedMap`; anything absent
        // was denied, masked, or added after step capture.
        const foldedDef = setEntry.foldedMap.get(targetName)
        if (foldedDef === undefined) return undefined
        let live
        try {
          live = ctx.tools.executable(targetName, exec?.agent, setEntry.originalToolSet)
        } catch {
          return undefined
        }
        return sameToolDefinition(live, foldedDef) ? live : undefined
      }
      // DSH 0.2.2 without a lazy-folded `toolSet`: strictly honor `exec.toolSet`.
      try {
        return ctx.tools.executable(targetName, exec?.agent, exec?.toolSet)
      } catch {
        return undefined
      }
    }
    const step = exec?.toolStep
    const foldedMap = step && typeof step === 'object' ? foldedMcpByToolStep.get(step) : undefined
    if (foldedMap !== undefined) {
      // Filtered DSH 0.2.3/0.3.0 ToolStep: target must match the exact definition
      // folded for this step AND still be live for this Agent.
      const foldedDef = foldedMap.get(targetName)
      if (foldedDef === undefined) return undefined
      let live
      try {
        live = ctx.tools?.get?.(targetName, exec?.agent)
      } catch {
        return undefined
      }
      return sameToolDefinition(live, foldedDef) ? live : undefined
    }
    // Unfiltered DSH 0.2.3/0.3.0 ToolStep (or no ToolStep): enforce `step.declares(live)`.
    return lookupExecutableTool(ctx.tools, targetName, {
      agent: exec?.agent,
      ...(step === undefined ? {} : { toolStep: step }),
    })
  }

  let pipeline
  const getPipeline = () => {
    if (pipeline !== undefined) return pipeline
    if (typeof ctx.tools?.checkGuards !== 'function' || typeof ctx.waterfall !== 'function') return null
    pipeline = new ToolExecutionPipeline(ctx, {
      get: (toolName, scope, toolSet) => {
        if (!isMcpToolName(toolName)) return undefined
        const admission = activeCallAdmission.getStore()
        return resolveExecutableMcpTool(toolName, {
          agent: scope,
          toolSet: admission?.toolSet ?? toolSet,
          ...(admission?.toolStep === undefined ? {} : { toolStep: admission.toolStep }),
        })
      },
      reject: rejectMcpCallTarget,
    })
    return pipeline
  }

  const mcpSearchTool = defineTool({
    name: 'mcp_search',
    description: 'Search available MCP tools and inspect their parameter schemas on demand. Filter by `server`, keyword `query`, or exact `names` (up to 50). Small result sets include full JSON parameter schemas directly.',
    parameters: {
      query: { type: 'string', description: 'Keywords to match against MCP server names, tool names, descriptions, or parameters' },
      server: { type: 'string', description: 'Exact MCP server name to filter by (for example "github", "linear", or a plugin server name)' },
      names: { type: 'array', items: { type: 'string' }, description: 'Exact MCP tool names to inspect full JSON parameter schemas for' },
      limit: { type: 'integer', description: `Maximum tools to return (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT})` },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sessionId = exec.agent?.session?.id ?? exec.agent?.id
      if (!rt.isBotSession(sessionId)) return 'Only Bots on the team can use mcp_search.'
      const visible = visibleMcpToolsFor(exec.agent, sessionId, exec)
      return searchMcpTools(visible, args ?? {})
    },
  })

  const mcpCallTool = defineTool({
    name: 'mcp_call',
    description: 'Invoke an available MCP tool by its exact name (starting with "mcp__") and JSON arguments. Use `mcp_search` first when you are unsure of a tool\'s exact name or parameter schema.',
    parameters: {
      name: { type: 'string', required: true, description: 'Exact MCP tool name (for example "mcp__github__list_issues")' },
      arguments: { type: 'object', additionalProperties: true, description: 'JSON object of arguments matching the target MCP tool schema' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        if (value && Array.isArray(value.content) && value.content.length > 0) return value.content
        return [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value ?? '') }]
      },
      presentationMeta: (_args, value) => (value?.meta === undefined ? null : value.meta),
    },
    async execute(args, exec) {
      await rt.load()
      const sessionId = exec.agent?.session?.id ?? exec.agent?.id
      if (!rt.isBotSession(sessionId)) throw new Error('Only Bots on the team can use mcp_call.')

      const targetName = typeof args?.name === 'string' ? args.name.trim() : ''
      if (targetName === '') throw new Error('mcp_call requires a non-empty MCP tool `name`.')
      if (!isMcpToolName(targetName)) {
        throw new Error(`mcp_call only invokes MCP tools (names starting with "mcp__"). Call "${targetName}" directly instead.`)
      }
      if (args?.arguments !== undefined && !isPlainObject(args.arguments)) {
        throw new Error('mcp_call `arguments` must be a JSON object.')
      }
      const callArgs = args?.arguments ?? {}

      const botId = rt.selfOf?.(sessionId)
      if (isDeniedMcpForBot(botId, targetName)) {
        throw new Error(`Tool "${targetName}" is disabled for this Bot.`)
      }

      const targetDef = resolveExecutableMcpTool(targetName, exec)
      if (targetDef === undefined) {
        const visible = visibleMcpToolsFor(exec.agent, sessionId, exec)
        const parsed = parseMcpToolName(targetName)
        const close = visible
          .filter(tool => parsed && (tool.name.includes(parsed.tool) || tool.name.startsWith(`mcp__${parsed.server}__`)))
          .slice(0, 5)
          .map(tool => tool.name)
        const hint = close.length > 0
          ? ` Similar tools: ${close.join(', ')}.`
          : visible.length > 0
            ? ' Call mcp_search to see available MCP tools.'
            : ' No MCP tools are currently available for this Bot.'
        throw new Error(`MCP tool "${targetName}" is not available for this Bot.${hint}`)
      }

      const foldedSetEntry = exec.toolSet && typeof exec.toolSet === 'object'
        ? foldedMcpByToolSet.get(exec.toolSet)
        : undefined
      // On DSH 0.2.2 hosts that pass the lazy-filtered `toolSet` into `exec`,
      // forward the pre-fold `originalToolSet` onto `nestedExec` so `tools/execute`
      // middleware resolving `nestedExec.name` sees `targetDef` instead of hitting
      // the folded view, while `activeCallAdmission` keeps `exec.toolSet` strict
      // for `pipeline.get`.
      const nestedToolSet = foldedSetEntry !== undefined ? foldedSetEntry.originalToolSet : exec.toolSet
      const nestedCallId = `${exec.callId ?? 'call'}:mcp`
      const nestedRootCallId = exec.rootCallId ?? exec.callId
      const modernPipeline = exec.toolStep !== undefined
        || Object.hasOwn(exec, 'definition')
        || isModernToolRegistry(ctx.tools)
      let nestedParent
      if (modernPipeline) {
        // DSH 0.3.0 `ToolCallParent` is `{ token, host? }`: inherit `exec.host`
        // when the outer call is host-bound, or let a host-bound MCP tool
        // resolve its target host when `mcp_call` itself ran locally.
        let inheritedHost = exec.host
        if (
          inheritedHost === undefined
          && targetDef.host !== 'explicit'
          && targetDef.host !== 'independent'
          && typeof targetDef.resolveHost === 'function'
        ) {
          const requiredKeys = Array.isArray(targetDef.parameters?.required) ? targetDef.parameters.required : []
          const missingRequired = requiredKeys.some(key => !Object.hasOwn(callArgs, key))
          // If required parameters are already missing, let `ToolExecutionPipeline.prepare`
          // run guards and schema validation first (it will reject with ToolArgsError
          // before dispatch) instead of invoking `resolveHost` on malformed args.
          if (!missingRequired) {
            try {
              const resolved = targetDef.resolveHost(callArgs, {
                callId: nestedCallId,
                rootCallId: nestedRootCallId,
                name: targetName,
                arguments: callArgs,
                ...(exec.agent === undefined ? {} : { agent: exec.agent }),
                ...(exec.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
                signal: exec.signal,
              })
              if (resolved !== undefined && typeof resolved?.then === 'function') {
                throw new TypeError(`Tool "${targetName}" resolveHost must return synchronously, not a Promise.`)
              }
              inheritedHost = resolved
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error)
              if (looksLikeArgsError(undefined, msg) && targetDef.parameters) {
                throw new Error(`${msg}\n\nExpected parameters for ${targetName}: ${JSON.stringify(inlineToolSchemaRefs(targetDef.parameters))}`)
              }
              throw error
            }
          }
        }
        nestedParent = {
          token: exec.token ?? exec.callId,
          ...(inheritedHost === undefined ? {} : { host: inheritedHost }),
        }
      } else {
        // DSH 0.2.2 `parent` is the opaque `ToolExecutionToken` of the outer call.
        nestedParent = exec.token ?? exec.callId
      }
      const nestedExec = {
        callId: nestedCallId,
        parent: nestedParent,
        rootCallId: nestedRootCallId,
        name: targetName,
        arguments: callArgs,
        ...(exec.agent === undefined ? {} : { agent: exec.agent }),
        ...(nestedToolSet === undefined ? {} : { toolSet: nestedToolSet }),
        ...(exec.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
        signal: exec.signal,
      }

      const runner = getPipeline()
      if (runner === null) {
        // Fail closed: never execute MCP tools outside DSH's ToolExecutionPipeline
        // (which enforces schema validation, approvals, guards, secret redaction,
        // and MCP call logging).
        throw new Error('MCP tool execution is unavailable because DSH ToolExecutionPipeline is not active.')
      }

      const admission = { toolSet: exec.toolSet, toolStep: exec.toolStep }
      const result = await activeCallAdmission.run(admission, async () => {
        const prepared = await runner.prepare(nestedExec)
        let outcome
        if (prepared.kind === 'dispatch') {
          const dispatched = await runner.dispatch(prepared.exec)
          outcome = { ...dispatched, exec: prepared.exec }
        } else {
          outcome = { kind: prepared.kind, exec: prepared.exec, result: prepared.result }
        }
        return runner.complete(outcome.exec, outcome)
      })
      for (const extra of result.additionalContexts ?? []) exec.deferContext?.(extra)
      if (result.concludesTurn) exec.concludeTurn?.()

      if (result.isError) {
        const message = extractResultText(result)
        const text = looksLikeArgsError(result, message) && targetDef.parameters
          ? `${message}\n\nExpected parameters for ${targetName}: ${JSON.stringify(inlineToolSchemaRefs(targetDef.parameters))}`
          : message
        const info = result.error?.info
        if (info && typeof info.code === 'string' && info.code !== '') {
          const forwarded = new HarnessError(text, info.code)
          if (typeof info.name === 'string' && info.name !== '') forwarded.name = info.name
          throw forwarded
        }
        throw new Error(text)
      }
      const content = Array.isArray(result.content) && result.content.length > 0
        ? result.content
        : [{ type: 'text', text: '' }]
      return {
        content,
        ...(result.meta === undefined ? {} : { meta: result.meta }),
      }
    },
  })

  const metaSchemas = [
    projectToolSchemaEntry(mcpSearchTool),
    projectToolSchemaEntry(mcpCallTool),
  ].filter(Boolean)

  rt.teamTools.push(mcpSearchTool, mcpCallTool)

  // Per-assembly slot table keyed both by unique per-assembly `slot.token`
  // (returned from `ds_bot_connector_scope` so DSH carries it verbatim on
  // `assembly.variables.ds_bot_connector_scope`, eliminating any cross-claim
  // even when concurrent assemblies reuse one `assembleContext` with async
  // `{ prepend: true }` hooks) and by `assembleContext` as a fallback for
  // direct callers/tests that do not pass `assembly.variables`.
  let nextSlotId = 0
  const slotsByToken = new Map()
  const assemblySlots = new WeakMap()

  const clearSlotTimer = (slot) => {
    if (slot?.timer !== undefined) {
      clearTimeout(slot.timer)
      slot.timer = undefined
    }
  }

  const beginLazyMcpAssembly = (assembleContext) => {
    nextSlotId += 1
    const token = `lazy:${nextSlotId}`
    const scope = assembleContext && typeof assembleContext === 'object'
      ? (assembleContext.scope ?? assembleContext.agent)
      : undefined
    const session = assembleContext && typeof assembleContext === 'object'
      ? (assembleContext.agent?.session ?? assembleContext.scope?.session)
      : undefined
    const slot = { token, scope, session, snapshot: undefined, claimed: false, timer: undefined }
    slotsByToken.set(token, slot)
    if (assembleContext && typeof assembleContext === 'object') {
      const prior = assemblySlots.get(assembleContext)
      if (prior !== undefined && prior.claimed) clearSlotTimer(prior)
      assemblySlots.set(assembleContext, slot)
    }
    slot.timer = setTimeout(() => {
      if (!slot.claimed) {
        slotsByToken.delete(token)
        if (assembleContext && typeof assembleContext === 'object' && assemblySlots.get(assembleContext) === slot) {
          assemblySlots.delete(assembleContext)
        }
      }
    }, UNCLAIMED_SLOT_SWEEP_MS)
    slot.timer.unref?.()
    return slot
  }

  const claimLazyMcpSnapshot = (assembleContext, slotToken) => {
    let slot
    if (typeof slotToken === 'string') {
      // Explicit per-assembly variable token: never fall back to `assemblySlots`
      // on a miss, so an expired/empty token cannot steal a concurrent assembly's slot.
      slot = slotsByToken.get(slotToken)
      if (slot === undefined) return undefined
      slotsByToken.delete(slotToken)
      if (assembleContext && typeof assembleContext === 'object' && assemblySlots.get(assembleContext) === slot) {
        assemblySlots.delete(assembleContext)
      }
    } else if (assembleContext && typeof assembleContext === 'object') {
      slot = assemblySlots.get(assembleContext)
      if (slot !== undefined) {
        assemblySlots.delete(assembleContext)
        slotsByToken.delete(slot.token)
      }
    }
    if (slot === undefined) return undefined
    slot.claimed = true
    clearSlotTimer(slot)
    return slot.snapshot
  }

  const discardLazyMcpSlot = (assembleContext, slot) => {
    if (!slot || slot.claimed) return
    if (assembleContext && typeof assembleContext === 'object' && assemblySlots.get(assembleContext) === slot) {
      assemblySlots.delete(assembleContext)
    }
    // Only delete from `slotsByToken` if no snapshot was recorded yet; if an
    // earlier assembly already populated this slot and holds `slot.token` on
    // `assembly.variables.ds_bot_connector_scope`, let its claim or sweep timer
    // clean it up instead of breaking its pending token claim.
    if (slot.snapshot === undefined) {
      clearSlotTimer(slot)
      slotsByToken.delete(slot.token)
    }
  }

  const recordSlotSnapshot = (target, snapshot) => {
    if (!target || typeof target !== 'object') return
    if (Object.hasOwn(target, 'snapshot') && Object.hasOwn(target, 'claimed')) {
      if (target.claimed) return
      target.snapshot = snapshot
      return
    }
    // Direct test callers passing an `assembleContext` without `beginLazyMcpAssembly`.
    const existing = assemblySlots.get(target)
    if (existing !== undefined) {
      existing.snapshot = snapshot
      return
    }
    const slot = beginLazyMcpAssembly(target)
    slot.snapshot = snapshot
  }

  const clearPinnedCatalogSection = (assembled) => ({
    ...assembled,
    sections: insertSectionInOrder(assembled.sections, {
      name: LAZY_MCP_CATALOG_SECTION,
      order: CATALOG_SECTION_ORDER,
      interpolate: false,
      text: '',
    }),
  })

  const areMetaToolsAdmittedForPath2 = (agent, sessionId, nonMcpTools) => {
    const botId = rt.selfOf?.(sessionId)
    const scopedDenied = botId ? rt.pluginDeniedRules?.(botId)?.scopedDenied : undefined
    if (scopedDenied?.has('mcp_search') || scopedDenied?.has('mcp_call')) return false
    const present = new Set(nonMcpTools.map(tool => tool?.name))
    if (present.has('mcp_search') && present.has('mcp_call')) return true
    if (typeof ctx.tools?.executable === 'function') {
      try {
        return ctx.tools.executable('mcp_search', agent) !== undefined
          && ctx.tools.executable('mcp_call', agent) !== undefined
      } catch {
        return false
      }
    }
    if (typeof ctx.tools?.get === 'function') {
      try {
        return ctx.tools.get('mcp_search', agent) !== undefined
          && ctx.tools.get('mcp_call', agent) !== undefined
      } catch {
        return false
      }
    }
    return true
  }

  const filterLazyMcpDefinitions = (sessionId, definitions, slotOrContext, scope) => {
    if (!Array.isArray(definitions)) return definitions
    const resolvedScope = resolveScopeFor(sessionId, scope, slotOrContext)
    if (definitions.some(tool => tool?.name === 'run_code') || isPtcExecutorActive(resolvedScope)) {
      recordSlotSnapshot(slotOrContext, { active: false, mcpTools: [], codeMode: true })
      return definitions.filter(tool => !LAZY_MCP_TOOL_SET.has(tool?.name))
    }
    if (!isLazyEnabledFor(sessionId, resolvedScope)) return definitions

    const botId = rt.selfOf?.(sessionId)
    const mcpTools = []
    const nonMcpTools = []
    for (const tool of definitions) {
      if (isMcpToolName(tool?.name)) {
        // Drop connector-off and plugin-blocked MCP tools before latching or
        // cataloging so per-Bot isolation never leaks blocked tool names.
        if (!isDeniedMcpForBot(botId, tool.name)) mcpTools.push(tool)
      } else {
        nonMcpTools.push(tool)
      }
    }

    // Never fold `mcp__*` out unless BOTH `mcp_search` and `mcp_call` are
    // already admitted in this step's declarations (otherwise provider-owned
    // `tools` would drop all MCP tools without offering the meta tools).
    const hasSearch = nonMcpTools.some(tool => tool?.name === 'mcp_search')
    const hasCall = nonMcpTools.some(tool => tool?.name === 'mcp_call')
    if (!(hasSearch && hasCall)) {
      recordSlotSnapshot(slotOrContext, { active: false, mcpTools: [] })
      return [...nonMcpTools.filter(tool => !LAZY_MCP_TOOL_SET.has(tool?.name)), ...mcpTools]
    }

    const session = slotOrContext && typeof slotOrContext === 'object'
      ? (slotOrContext.session ?? slotOrContext.agent?.session ?? slotOrContext.scope?.session)
      : undefined
    if (mcpTools.length === 0 && !isWithinZeroGrace(sessionId, session)) {
      recordSlotSnapshot(slotOrContext, { active: false, mcpTools: [] })
      return nonMcpTools.filter(tool => !LAZY_MCP_TOOL_SET.has(tool?.name))
    }

    // Defer mutating `latchedEpochs` until `foldLazyMcpAssembly` commits, so
    // multiple `view()` / `getAll()` reads in one step stay purely idempotent.
    recordSlotSnapshot(slotOrContext, { active: true, mcpTools })
    return nonMcpTools
  }

  const foldLazyMcpAssembly = (agent, sessionId, assembled, assembleContext, claimedSnapshot) => {
    if (assembled === undefined || assembled === null) return assembled
    const snapshot = claimedSnapshot !== undefined ? claimedSnapshot : claimLazyMcpSnapshot(assembleContext)
    const wasLatched = isLatched(sessionId)
    const resolvedScope = resolveScopeFor(sessionId, agent, assembleContext)
    const isCodeModeAssembly = snapshot?.codeMode === true
      || (Array.isArray(assembled.tools) && assembled.tools.some(tool => tool?.name === 'run_code'))
      || hasPtcExecutorSection(assembled.sections, true)
      || isPtcExecutorActive(resolvedScope)

    if (isCodeModeAssembly) {
      const hasMeta = Array.isArray(assembled.tools) && assembled.tools.some(tool => LAZY_MCP_TOOL_SET.has(tool?.name))
      let next = hasMeta ? { ...assembled, tools: assembled.tools.filter(tool => !LAZY_MCP_TOOL_SET.has(tool?.name)) } : assembled
      if (wasLatched) {
        forgetSession(sessionId)
        next = clearPinnedCatalogSection(next)
      } else if (Array.isArray(next.sections) && next.sections.some(s => s?.name === LAZY_MCP_CATALOG_SECTION)) {
        next = { ...next, sections: next.sections.filter(s => s?.name !== LAZY_MCP_CATALOG_SECTION) }
      }
      return next
    }

    if (!isLazyEnabledFor(sessionId, resolvedScope)) {
      let next = assembled
      // If this in-flight assembly folded MCP tools out while lazy mode was on,
      // then switched to eager mid-assembly before `foldLazyMcpAssembly` ran,
      // restore the still-allowed folded MCP schemas into `assembled.tools` so
      // the turn does not lose both meta tools and direct MCP schemas.
      if (snapshot?.active === true && Array.isArray(snapshot.mcpTools) && snapshot.mcpTools.length > 0 && Array.isArray(assembled.tools)) {
        const botId = rt.selfOf?.(sessionId)
        const present = new Set(assembled.tools.map(tool => tool?.name))
        const restored = []
        for (const tool of snapshot.mcpTools) {
          if (!tool || present.has(tool.name) || isDeniedMcpForBot(botId, tool.name)) continue
          const entry = projectToolSchemaEntry(tool)
          if (entry !== undefined) {
            present.add(entry.name)
            restored.push(entry)
          }
        }
        if (restored.length > 0) {
          next = { ...next, tools: [...assembled.tools, ...restored] }
        }
      }
      if (!wasLatched) return next
      // Explicit empty-text clear retires the pinned node-0 catalog immediately
      // when a session switches from lazy to eager or code-mode mid-epoch.
      forgetSession(sessionId)
      return clearPinnedCatalogSection(next)
    }

    // Path 1: real DSH `dsh-system-prompt.assemble` already filtered provider-owned
    // `tools` via `filterLazyMcpDefinitions` during the variable pass.
    if (snapshot !== undefined) {
      if (!snapshot.active) {
        // Also strip any `mcp_search` / `mcp_call` that `scopeTeamTools` may have
        // re-injected from `held.unlisted` right after `next()`.
        const hasMeta = Array.isArray(assembled.tools) && assembled.tools.some(tool => LAZY_MCP_TOOL_SET.has(tool?.name))
        let next = hasMeta
          ? { ...assembled, tools: assembled.tools.filter(tool => !LAZY_MCP_TOOL_SET.has(tool?.name)) }
          : assembled
        if (wasLatched) {
          // Falling back to eager tools or retiring after permanent disconnect
          // must explicitly clear any previously pinned node-0 catalog immediately.
          forgetSession(sessionId)
          return clearPinnedCatalogSection(next)
        }
        const hasCatalog = Array.isArray(next.sections) && next.sections.some(s => s?.name === LAZY_MCP_CATALOG_SECTION)
        if (!hasCatalog) return next
        return {
          ...next,
          sections: next.sections.filter(s => s?.name !== LAZY_MCP_CATALOG_SECTION),
        }
      }
      const hasRawMcp = Array.isArray(assembled.tools) && assembled.tools.some(tool => isMcpToolName(tool?.name))
      const nextTools = hasRawMcp ? assembled.tools.filter(tool => !isMcpToolName(tool?.name)) : assembled.tools
      let nextSections = assembled.sections
      if (snapshot.mcpTools.length > 0) {
        latchSession(sessionId)
        const catalogText = renderLazyMcpCatalog(snapshot.mcpTools)
        if (catalogText !== '') {
          nextSections = insertSectionInOrder(assembled.sections, {
            name: LAZY_MCP_CATALOG_SECTION,
            order: CATALOG_SECTION_ORDER,
            interpolate: false,
            text: catalogText,
          })
        }
      } else {
        noteZeroMcpStepInGrace(sessionId)
        if (Array.isArray(assembled.sections) && assembled.sections.some(s => s?.name === LAZY_MCP_CATALOG_SECTION)) {
          nextSections = assembled.sections.filter(s => s?.name !== LAZY_MCP_CATALOG_SECTION)
        }
      }
      if (!hasRawMcp && nextSections === assembled.sections) return assembled
      return {
        ...assembled,
        ...(hasRawMcp ? { tools: nextTools } : {}),
        ...(nextSections !== assembled.sections ? { sections: nextSections } : {}),
      }
    }

    // Path 2: direct `system-prompt/assemble` callers (e.g. unit tests invoking
    // `scopeTeamTools` with a synthetic `assembled.tools` list).
    if (!Array.isArray(assembled.tools)) return assembled

    const botId = rt.selfOf?.(sessionId)
    const mcpTools = []
    const nonMcpTools = []
    for (const tool of assembled.tools) {
      if (isMcpToolName(tool?.name)) {
        if (!isDeniedMcpForBot(botId, tool.name)) mcpTools.push(tool)
      } else {
        nonMcpTools.push(tool)
      }
    }

    if (mcpTools.length > 0 && !areMetaToolsAdmittedForPath2(agent, sessionId, nonMcpTools)) {
      const kept = [...nonMcpTools.filter(tool => !LAZY_MCP_TOOL_SET.has(tool?.name)), ...mcpTools]
      let next = { ...assembled, tools: kept }
      if (wasLatched) {
        forgetSession(sessionId)
        next = clearPinnedCatalogSection(next)
      }
      return next
    }

    if (mcpTools.length === 0) {
      const stillInGrace = wasLatched && noteZeroMcpStep(sessionId, agent?.session)
      if (!stillInGrace) {
        const hasMeta = nonMcpTools.some(tool => LAZY_MCP_TOOL_SET.has(tool?.name))
        const droppedDenied = nonMcpTools.length < assembled.tools.length
        const hasCatalog = Array.isArray(assembled.sections) && assembled.sections.some(s => s?.name === LAZY_MCP_CATALOG_SECTION)
        if (wasLatched) {
          return clearPinnedCatalogSection({
            ...assembled,
            tools: nonMcpTools.filter(tool => !LAZY_MCP_TOOL_SET.has(tool?.name)),
          })
        }
        if (!hasMeta && !droppedDenied && !hasCatalog) return assembled
        return {
          ...assembled,
          ...(hasMeta || droppedDenied ? { tools: nonMcpTools.filter(tool => !LAZY_MCP_TOOL_SET.has(tool?.name)) } : {}),
          ...(hasCatalog ? { sections: assembled.sections.filter(s => s?.name !== LAZY_MCP_CATALOG_SECTION) } : {}),
        }
      }
    } else {
      latchSession(sessionId)
    }

    const nextTools = [...nonMcpTools]
    const present = new Set(nextTools.map(tool => tool?.name))
    for (const schema of metaSchemas) {
      if (!present.has(schema.name)) nextTools.push(schema)
    }

    let nextSections = assembled.sections
    if (mcpTools.length > 0) {
      const catalogText = renderLazyMcpCatalog(mcpTools)
      if (catalogText !== '') {
        nextSections = insertSectionInOrder(assembled.sections, {
          name: LAZY_MCP_CATALOG_SECTION,
          order: CATALOG_SECTION_ORDER,
          interpolate: false,
          text: catalogText,
        })
      }
    } else if (Array.isArray(assembled.sections) && assembled.sections.some(s => s?.name === LAZY_MCP_CATALOG_SECTION)) {
      // While latched with transiently zero MCP tools (reconnect window), omit
      // the catalog section rather than clearing it with empty text so
      // `systemPromptPinner` preserves the baseline during its grace window.
      nextSections = assembled.sections.filter(s => s?.name !== LAZY_MCP_CATALOG_SECTION)
    }

    return {
      ...assembled,
      tools: nextTools,
      ...(nextSections !== assembled.sections ? { sections: nextSections } : {}),
    }
  }

  ctx.on?.('agent/disposed', ({ agent }) => {
    forgetSession(agent?.session?.id)
    forgetSession(agent?.id)
  })
  rt.onSessionReleased?.((id) => forgetSession(id))
  ctx.effect(() => () => {
    latchedEpochs.clear()
    for (const slot of slotsByToken.values()) clearSlotTimer(slot)
    slotsByToken.clear()
  }, 'ds-bot: lazy mcp tools')

  Object.assign(rt, {
    isLazyMcpEnabled: isLazyEnabledFor,
    beginLazyMcpAssembly,
    discardLazyMcpSlot,
    filterLazyMcpDefinitions,
    attachFoldedMcpToToolSet,
    attachFoldedMcpToToolStep,
    claimLazyMcpSnapshot,
    foldLazyMcpAssembly,
  })
}
