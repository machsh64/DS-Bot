import { createHash } from 'node:crypto'
import { parseScriptCall } from '../../src/host/code-mode/parser.js'
import {
  buildBindings,
  renderDeltaBindings,
  renderScriptSdk,
  safeIdent,
  toolFingerprint,
} from '../../src/host/code-mode/sdk-gen.js'
import { stripTypeScriptSyntax, unwrapCodeFences } from '../../src/host/code-mode/ts-strip.js'

const RUN_CODE_SCHEMA = {
  name: 'run_code',
  description: 'Execute a JavaScript or TypeScript program inside the isolated session sandbox against declared tools.* bindings.',
  parameters: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'Program source to execute. Optional leading // @script: {...} and // @input: name <<\'TAG\' directives are supported.',
      },
      inputs: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Optional map of string inputs exposed on the inputs object.',
      },
    },
    required: ['code'],
    additionalProperties: false,
  },
}

function hashPrefix(schemas, sdkText) {
  return createHash('sha256')
    .update(JSON.stringify(schemas))
    .update('\0')
    .update(sdkText)
    .digest('hex')
    .slice(0, 16)
}

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function dotPathForTool(toolName) {
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0 && sep + 2 < rest.length) {
      return `mcp.${safeIdent(rest.slice(0, sep))}.${safeIdent(rest.slice(sep + 2))}`
    }
    return `mcp.${safeIdent(rest)}`
  }
  return toolName
}

function formatCallSnippet(toolName) {
  const dotPath = dotPathForTool(toolName)
  if (toolName.startsWith('mcp__')) {
    return `await tools.${dotPath}(input) // alias: await tools[${JSON.stringify(toolName)}](input)`
  }
  return `await tools.${dotPath}(input)`
}

/**
 * Create a `tools` proxy object that supports both flat MCP lookups
 * (`tools["mcp__server__tool"]`) and nested lookups (`tools.mcp.server.tool`).
 */
export function createDualToolsProxy(handlers = {}, bindings = []) {
  const root = Object.create(null)
  const mcp = Object.create(null)
  root.mcp = mcp

  for (const [toolName, fn] of Object.entries(handlers)) {
    if (typeof fn !== 'function') continue
    root[toolName] = fn
    if (toolName.startsWith('mcp__')) {
      const rest = toolName.slice(5)
      const sep = rest.indexOf('__')
      if (sep > 0 && sep + 2 < rest.length) {
        const srv = safeIdent(rest.slice(0, sep))
        const leaf = safeIdent(rest.slice(sep + 2))
        if (!mcp[srv]) mcp[srv] = Object.create(null)
        mcp[srv][leaf] = fn
      } else {
        mcp[safeIdent(rest)] = fn
      }
    }
  }

  for (const binding of bindings) {
    const fn = handlers[binding.toolName]
    if (typeof fn !== 'function') continue
    root[binding.toolName] = fn
    let cursor = root
    for (let i = 0; i < binding.path.length - 1; i++) {
      const seg = binding.path[i]
      if (!cursor[seg] || typeof cursor[seg] === 'function') {
        cursor[seg] = Object.create(null)
      }
      cursor = cursor[seg]
    }
    cursor[binding.path[binding.path.length - 1]] = fn
  }

  return root
}

function diffToolCatalog(prevTools = [], nextTools = []) {
  const prevMap = new Map()
  for (const tool of Array.isArray(prevTools) ? prevTools : []) {
    const name = toolNameOf(tool)
    if (name) prevMap.set(name, { tool, fp: toolFingerprint(tool) })
  }

  const nextMap = new Map()
  for (const tool of Array.isArray(nextTools) ? nextTools : []) {
    const name = toolNameOf(tool)
    if (name) nextMap.set(name, { tool, fp: toolFingerprint(tool) })
  }

  const added = []
  const changed = []
  const removed = []
  const unchanged = []

  for (const [name, entry] of nextMap.entries()) {
    const old = prevMap.get(name)
    if (!old) added.push(entry.tool)
    else if (old.fp !== entry.fp) changed.push(entry.tool)
    else unchanged.push(entry.tool)
  }

  for (const [name, entry] of prevMap.entries()) {
    if (!nextMap.has(name)) removed.push(entry.tool)
  }

  return { added, removed, changed, unchanged }
}

/**
 * Create a benchmarkable DSH-style PTC variant:
 * - Single `run_code` entry tool
 * - Full static TypeScript SDK for all admitted tools
 * - Markdown fence unwrapping + TS syntax erasure enabled
 * - Dual flat `tools["mcp__s__t"]` and nested `tools.mcp.s.t` resolution
 * - Session-scoped retained variable map simulation
 */
export function createDshPtcVariant() {
  const retainedVars = new Map()

  return {
    id: 'dsh-ptc',
    label: 'Variant B: DSH-style PTC (single entry + full TS SDK + TS strip)',
    capabilities: {
      storeLoad: false,
      structuredTruncate: false,
      lazyDiscovery: false,
      prefixLock: false,
      tsStrip: true,
      flatMcpAlias: true,
    },
    retainedVars,

    buildPromptAndSchemas(tools, opts = {}) {
      const mode = opts.mode ?? 'code-only'
      const list = Array.isArray(tools) ? tools : []
      const bindings = buildBindings(list, mode)
      const sdk = renderScriptSdk(list, {
        mode,
        includeGuidance: true,
        foldMcpInHybrid: true,
      })

      const extraNotes = [
        '- TypeScript annotations (interfaces, type aliases, parameter/return types, `as`, `satisfies`, postfix `!`, generic call args) are erased automatically before execution.',
        '- MCP tools are callable via both nested `tools.mcp.<server>.<tool>(input)` and flat `tools["mcp__<server>__<tool>"](input)` bindings.',
        `- Session-retained variables currently tracked: ${retainedVars.size}.`,
      ].join('\n')

      const sdkText = sdk ? `${sdk}\n\n${extraNotes}` : extraNotes
      const schemas = [RUN_CODE_SCHEMA]
      return {
        schemas,
        sdkText,
        prefixHash: hashPrefix(schemas, sdkText),
        bindings,
        sdkChars: sdkText.length,
        toolCount: bindings.length,
      }
    },

    prepareCode(rawCode, inputs) {
      try {
        const fenced = unwrapCodeFences(rawCode)
        const parsed = parseScriptCall(fenced.code, inputs)
        const erased = stripTypeScriptSyntax(parsed.code)
        return {
          ok: true,
          ...parsed,
          code: erased.code,
          unwrapped: fenced.unwrapped,
          stripped: erased.stripped,
          originalCode: parsed.code,
        }
      } catch (err) {
        return { ok: false, reason: err?.message ?? String(err) }
      }
    },

    onToolCatalogChange(prevTools, nextTools) {
      const before = this.buildPromptAndSchemas(prevTools)
      const after = this.buildPromptAndSchemas(nextTools)
      const { added, removed, changed, unchanged } = diffToolCatalog(prevTools, nextTools)
      const dirty = added.length > 0 || removed.length > 0 || changed.length > 0
      const deltaTools = [...added, ...changed]
      const deltaText = deltaTools.length > 0 ? renderDeltaBindings(deltaTools, 'code-only') : ''
      return {
        prefixStable: before.prefixHash === after.prefixHash,
        before,
        after,
        added,
        removed,
        changed,
        unchanged,
        cacheInvalidated: dirty,
        requiresSdkRebuild: dirty,
        deltaText,
      }
    },

    describeDirectCall(toolName) {
      const name = String(toolName ?? '')
      return {
        allowed: false,
        topLevel: false,
        softFallback: false,
        toolName: name,
        directAllowed: false,
        entryTool: 'run_code',
        dotPath: dotPathForTool(name),
        flatKey: name,
        snippet: formatCallSnippet(name),
      }
    },

    createToolsProxy(handlers, bindings) {
      return createDualToolsProxy(handlers, bindings)
    },

    recordRetainedVar(name, value) {
      retainedVars.set(name, value)
      return retainedVars.size
    },

    resetSession() {
      retainedVars.clear()
    },
  }
}
