import {
  buildAllToolsList,
  buildToolCatalog,
  describeToolCatalog,
  renderNamespaceIndex,
  searchToolCatalog,
} from '../../src/host/code-mode/discovery.js'
import { runCodeSchema, waitForScriptSchema } from '../../src/host/code-mode/meta-tools.js'
import { ScriptCallError, parseScriptCall } from '../../src/host/code-mode/parser.js'
import { isDirectTool, toolFingerprint } from '../../src/host/code-mode/sdk-gen.js'

const OPTIONS_DIRECTIVE_DETECT_RE = /^[ \t]*\/\/\s*@options\b/
const OPTIONS_DIRECTIVE_PARSE_RE = /^[ \t]*\/\/\s*@options:\s*(.+)$/

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function extractOptionsDirective(rawCode) {
  if (typeof rawCode !== 'string') {
    throw new ScriptCallError('Script code must be a string')
  }
  const normalized = rawCode.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  let options = {}
  let seen = false
  let inLeading = true

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue
    if (OPTIONS_DIRECTIVE_DETECT_RE.test(line)) {
      if (!inLeading) {
        throw new ScriptCallError('@options directive must appear before program code', i + 1)
      }
      if (seen) {
        throw new ScriptCallError('Duplicate @options directive; at most one is allowed per script', i + 1)
      }
      const match = OPTIONS_DIRECTIVE_PARSE_RE.exec(line)
      if (!match) {
        throw new ScriptCallError('Malformed @options directive; expected "// @options: <json>"', i + 1)
      }
      let parsed
      try {
        parsed = JSON.parse(match[1])
      } catch (error) {
        throw new ScriptCallError(`Invalid JSON in @options directive: ${error.message}`, i + 1)
      }
      if (!isPlainObject(parsed)) {
        throw new ScriptCallError('@options directive must be a plain JSON object', i + 1)
      }
      options = parsed
      seen = true
      // Replace directive line with blank line to keep line numbers stable for parseScriptCall.
      lines[i] = ''
      continue
    }
    if (/^[ \t]*\/\/\s*@script\b/.test(line) || /^[ \t]*\/\/\s*@input\b/.test(line)) {
      continue
    }
    inLeading = false
  }

  return {
    codeWithoutOptions: lines.join('\n'),
    options,
  }
}

function buildSystemPrompt(namespaceIndex, sessionSummary) {
  const sections = [
    'Run JavaScript via `run_code` to orchestrate tools in one turn.',
    [
      'Sandbox globals:',
      '- `ALL_TOOLS`: compact array of `{ name, path, namespace, description }` for every programmatic tool.',
      '- `tools.search(query, { limit?, namespace? })`: find tools by keyword or namespace.',
      '- `tools.describe(namesOrPaths)`: inspect exact TypeScript signatures and parameter docs for specific tools or namespaces.',
      '- `await tools.<path>(input)`: call a tool (`await tools.mcp.<server>.<tool>(input)` for MCP tools). Batch independent reads with `Promise.all([...])`.',
      '- `store(key, value, desc?)` / `load(key)` / `storeKeys()`: persist JSON state across turns (transactional; rolled back if the script fails).',
      '- `text(str)` / `image(img)` / `notify(str)`: emit output or stream progress. Pass multiline payloads via `// @input: <name> <<\'TAG\'` and optional config via leading `// @options: {...}`.',
    ].join('\n'),
  ]

  if (namespaceIndex) {
    sections.push(`Available tool namespaces:\n${namespaceIndex}`)
  }

  if (sessionSummary) {
    sections.push(sessionSummary)
  }

  return sections.join('\n\n')
}

// Their parameters count for every variant. The system prompt has the rest here, so the descriptions are short.
const META_TOOLS = [
  { ...runCodeSchema(), description: 'Execute JavaScript in the Pi-style sandbox with ALL_TOOLS, tools.search(), tools.describe(), and transactional store()/load().' },
  { ...waitForScriptSchema(), description: 'Wait for a background run_code script and collect its output.' },
]

export function createPiCodeModeVariant() {
  let currentCatalog = []
  let currentCatalogByName = new Map()
  let currentCatalogByPath = new Map()

  const syncCatalog = catalog => {
    currentCatalog = catalog
    currentCatalogByName = new Map()
    currentCatalogByPath = new Map()
    for (const entry of catalog) {
      currentCatalogByName.set(entry.name, entry)
      currentCatalogByPath.set(entry.dotPath, entry)
    }
  }

  return {
    id: 'pi-codemode',
    label: 'Variant C: Pi-style Code Mode (lean index + ALL_TOOLS + store/load)',

    buildPromptAndSchemas(tools, opts = {}) {
      const mode = opts.mode ?? 'script'
      const foldMcpInHybrid = opts.foldMcpInHybrid ?? true
      const maxSamplesPerNamespace = opts.maxSamplesPerNamespace ?? 4
      const list = Array.isArray(tools) ? tools : []

      const catalog = buildToolCatalog(list, { mode })
      syncCatalog(catalog)
      const allTools = buildAllToolsList(catalog)
      const namespaceIndex = renderNamespaceIndex(catalog, { maxSamplesPerNamespace })
      const sessionSummary = typeof opts.sessionStore?.renderSummary === 'function'
        ? opts.sessionStore.renderSummary(opts.maxSummaryChars)
        : ''

      const directTools = list.filter(tool => isDirectTool(tool, mode, { foldMcpInHybrid }))
      const systemPrompt = buildSystemPrompt(namespaceIndex, sessionSummary)

      return {
        systemPrompt,
        toolSchemas: [...directTools.filter(tool => !META_TOOLS.some(meta => meta.name === tool.name)), ...META_TOOLS],
        directTools,
        catalog,
        allTools,
        namespaceIndex,
      }
    },

    prepareCode(rawCode, inputs) {
      const { codeWithoutOptions, options } = extractOptionsDirective(rawCode)
      const parsed = parseScriptCall(codeWithoutOptions, inputs)
      const control = { ...parsed.control }
      if (options.startInBackground === true && control.startInBackground !== true) {
        control.startInBackground = true
      }
      return {
        ...parsed,
        control,
        options,
      }
    },

    onToolCatalogChange(prevTools, nextTools) {
      const prevList = Array.isArray(prevTools) ? prevTools : []
      const nextList = Array.isArray(nextTools) ? nextTools : []
      const prevMap = new Map(prevList.map(tool => [toolNameOf(tool), toolFingerprint(tool)]))
      const nextMap = new Map(nextList.map(tool => [toolNameOf(tool), toolFingerprint(tool)]))

      const added = []
      const removed = []
      const changed = []

      for (const [name, fp] of nextMap.entries()) {
        if (!prevMap.has(name)) {
          added.push(name)
        } else if (prevMap.get(name) !== fp) {
          changed.push(name)
        }
      }
      for (const name of prevMap.keys()) {
        if (!nextMap.has(name)) removed.push(name)
      }

      added.sort()
      removed.sort()
      changed.sort()

      const catalog = buildToolCatalog(nextList, { mode: 'script' })
      syncCatalog(catalog)
      const allTools = buildAllToolsList(catalog)
      const namespaceIndex = renderNamespaceIndex(catalog)

      const deltaLines = []
      if (added.length > 0 || changed.length > 0) {
        const updatedNames = [...added, ...changed]
        const details = describeToolCatalog(catalog, updatedNames)
        if (details) deltaLines.push(details)
      }
      if (removed.length > 0) {
        deltaLines.push(`Removed tools: ${removed.join(', ')}`)
      }

      return {
        added,
        removed,
        changed,
        catalog,
        allTools,
        namespaceIndex,
        deltaPrompt: deltaLines.join('\n'),
      }
    },

    describeDirectCall(toolName) {
      const name = String(toolName ?? '')
      const topLevel = isDirectTool(name, 'script')
      const describe = () => {
        const meta = META_TOOLS.find(tool => tool.name === name)
        if (meta !== undefined) return meta.description
        const entry = currentCatalogByName.get(name) ?? currentCatalogByPath.get(name)
        if (!entry) return `Call tool "${name}".`
        return entry.summary
          ? `${entry.dotPath} [${entry.namespace}]: ${entry.summary}`
          : `${entry.dotPath} [${entry.namespace}]`
      }
      return { allowed: topLevel, topLevel, softFallback: false, description: describe() }
    },

    // What a script reaches as tools.search() and tools.describe().
    searchTools: (query, options) => searchToolCatalog(currentCatalog, query, options),
    describeTools: namesOrPaths => describeToolCatalog(currentCatalog, namesOrPaths),
  }
}
