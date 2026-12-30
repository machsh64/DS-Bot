// Uncontaminated Baseline Variant A adapters: True DS-Bot Code Mode v2 (hybrid & script)
// plus Native (code-mode off) baseline.
//
// IMPORTANT: Never import v3-upgraded parser/preflight features (TS syntax stripping,
// markdown code-fence unwrapping, // @options: directives, flat MCP bracket aliases) into
// the v2 baseline adapter, so v2 scores remain deterministic and uncontaminated.
import { createHash } from 'node:crypto'
import * as acorn from 'acorn'
import {
  buildBindings,
  isDirectTool,
  renderScriptSdk,
} from './v2-sdk-gen.mjs'
import { isMcpToolName, renderLazyMcpCatalog } from '../../src/host/mcp-lazy.js'

const V2_DIRECTIVE_RE = /^[ \t]*\/\/\s*@(?:script|input)\b/
const V2_HEREDOC_START_RE = /^[ \t]*\/\/\s*@input:\s*([A-Za-z_$][\w$]*)\s*<<\s*(['"]?)([A-Za-z0-9_-]+)\2[ \t]*$/
const V2_OPTIONS_RE = /^[ \t]*\/\/\s*@options\b/

const RUN_CODE_SCHEMA = {
  name: 'run_code',
  description: 'Execute JavaScript with top-level await in an isolated sandbox to orchestrate multiple tool calls, loops, branches, and parallel reads in one turn.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'JavaScript program with top-level await.' },
      inputs: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional raw string inputs.' },
      description: { type: 'string', description: 'Optional short summary.' },
    },
    required: ['code'],
  },
}

const WAIT_FOR_SCRIPT_SCHEMA = {
  name: 'wait_for_script',
  description: 'Observe, check status of, or stop a running run_code script by its toolCallId.',
  parameters: {
    type: 'object',
    properties: {
      toolCallId: { type: 'string' },
      action: { type: 'string', enum: ['wait', 'status', 'kill'] },
    },
    required: ['toolCallId'],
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

// Faithful v2 parser: supports // @script: and // @input: heredocs, rejects ``` fences and // @options:.
function parseV2ScriptOnly(rawCode) {
  const normalized = String(rawCode ?? '').replace(/\r\n/g, '\n')
  if (/^\s*```/.test(normalized)) {
    throw new Error('v2 parser does not unwrap markdown code fences')
  }
  const lines = normalized.split('\n')
  const out = []
  const inputs = {}
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (V2_OPTIONS_RE.test(line)) {
      throw new Error('v2 parser does not support // @options: directives')
    }
    const hm = V2_HEREDOC_START_RE.exec(line)
    if (hm) {
      const [, name, , tag] = hm
      const body = []
      let closed = false
      out.push('')
      while (++i < lines.length) {
        if (lines[i].trim() === tag) {
          out.push('')
          closed = true
          break
        }
        body.push(lines[i])
        out.push('')
      }
      if (!closed) throw new Error(`Unclosed heredoc ${tag}`)
      inputs[name] = body.join('\n')
      continue
    }
    if (V2_DIRECTIVE_RE.test(line)) {
      out.push('')
      continue
    }
    out.push(line)
  }
  return { code: out.join('\n'), inputs }
}

// Faithful v2 preflight: pure JS acorn parse (no TS strip) + nested-only bindings (no flat mcp__ alias).
function preflightV2Strict(code, bindings) {
  let ast
  try {
    ast = acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    })
  } catch (err) {
    return { ok: false, reason: err.message }
  }

  const allowedPaths = new Set(bindings.map(b => b.dotPath))
  let bad = null

  function extractToolsChain(callee) {
    const segs = []
    let cur = callee
    while (cur && cur.type === 'MemberExpression') {
      if (cur.computed) {
        if (cur.property?.type === 'Literal' && typeof cur.property.value === 'string') {
          segs.unshift(cur.property.value)
        } else {
          return null
        }
      } else if (cur.property?.type === 'Identifier') {
        segs.unshift(cur.property.name)
      } else {
        return null
      }
      cur = cur.object
    }
    return cur && cur.type === 'Identifier' && cur.name === 'tools' && segs.length > 0 ? segs : null
  }

  function walk(node) {
    if (!node || typeof node !== 'object' || bad) return
    if (node.type === 'CallExpression') {
      const segs = extractToolsChain(node.callee)
      if (segs) {
        const dotPath = segs.join('.')
        if (!allowedPaths.has(dotPath)) {
          bad = `Unknown v2 binding tools.${dotPath}`
          return
        }
      }
    }
    for (const k of Object.keys(node)) {
      const child = node[k]
      if (Array.isArray(child)) child.forEach(walk)
      else if (child && typeof child.type === 'string') walk(child)
    }
  }

  walk(ast)
  return bad ? { ok: false, reason: bad } : { ok: true }
}

export function createNativeBaseline() {
  return {
    id: 'native',
    label: 'Baseline 0: Native Tools (Code Mode Off)',
    buildPromptAndSchemas(tools) {
      const schemas = tools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters }))
      const sdkText = ''
      return {
        schemas,
        sdkText,
        prefixHash: hashPrefix(schemas, sdkText),
      }
    },
    prepareCode() {
      return { ok: false, reason: 'Code mode disabled' }
    },
    onToolCatalogChange(prevTools, nextTools) {
      const before = this.buildPromptAndSchemas(prevTools)
      const after = this.buildPromptAndSchemas(nextTools)
      return { prefixStable: before.prefixHash === after.prefixHash, before, after }
    },
    describeDirectCall(toolName) {
      return { allowed: true, topLevel: true, softFallback: false, toolName }
    },
  }
}

// What `dev` sends with Code Mode off: MCP schemas are left out for a catalog of names and two
// tools to look them up and call them.
export function createLazyMcpBaseline(lazyMcpTools) {
  return {
    ...createNativeBaseline(),
    id: 'native-lazy-mcp',
    label: 'Baseline 1: Native Tools, MCP on demand (Code Mode Off)',
    buildPromptAndSchemas(tools) {
      const mcp = tools.filter(t => isMcpToolName(t.name))
      const schemas = [...tools.filter(t => !isMcpToolName(t.name)), ...mcp.length > 0 ? lazyMcpTools : []]
        .map(t => ({ name: t.name, description: t.description, parameters: t.parameters }))
      const sdkText = renderLazyMcpCatalog(mcp)
      return { schemas, sdkText, prefixHash: hashPrefix(schemas, sdkText) }
    },
  }
}

export function createV2BaselineVariant(mode = 'hybrid') {
  return {
    id: `v2-${mode}`,
    label: mode === 'hybrid'
      ? 'Variant A1: Unmodified DS-Bot v2 (hybrid)'
      : 'Variant A2: Unmodified DS-Bot v2 (script)',
    buildPromptAndSchemas(tools) {
      const direct = tools.filter(t => isDirectTool(t, mode, { foldMcpInHybrid: true }))
      const schemas = [
        ...direct.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
        RUN_CODE_SCHEMA,
        WAIT_FOR_SCRIPT_SCHEMA,
      ]
      const sdkText = renderScriptSdk(tools, { mode, includeGuidance: true, foldMcpInHybrid: true })
      return {
        schemas,
        sdkText,
        prefixHash: hashPrefix(schemas, sdkText),
      }
    },
    prepareCode(rawCode, _explicitInputs, tools) {
      try {
        const parsed = parseV2ScriptOnly(rawCode)
        const bindings = buildBindings(tools, mode)
        const check = preflightV2Strict(parsed.code, bindings)
        if (!check.ok) return { ok: false, reason: check.reason }
        return { ok: true, code: parsed.code, inputs: parsed.inputs }
      } catch (err) {
        return { ok: false, reason: err.message }
      }
    },
    onToolCatalogChange(prevTools, nextTools) {
      const before = this.buildPromptAndSchemas(prevTools)
      const after = this.buildPromptAndSchemas(nextTools)
      return { prefixStable: before.prefixHash === after.prefixHash, before, after }
    },
    describeDirectCall(toolName) {
      const topLevel = isDirectTool(toolName, mode, { foldMcpInHybrid: true })
      if (topLevel) return { allowed: true, topLevel: true, softFallback: false }
      if (mode === 'script') return { allowed: true, topLevel: false, softFallback: true, nudge: true }
      return { allowed: false, topLevel: false, softFallback: false }
    },
  }
}
