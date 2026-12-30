import * as acorn from 'acorn'
import { TOP_LEVEL_ONLY_TOOLS, adaptToolInputSchema, safeIdent } from './sdk-gen.js'
import { stripTypeScriptSyntax } from './ts-strip.js'
import {
  CLOSING_LINE,
  classifyJsValue,
  collectAllowedTypes,
  effectiveObjectSchema,
  formatExpectedTypes,
  kindMatchesTypes,
  matchUnloadedPack,
  normalizeToolSchemas,
  normalizeTopLevelTools,
} from './schema-helpers.js'

const MAX_DIAGNOSTICS = 8

const MODULE_SYNTAX_RE = /\b(import|export)\b/i
const ACORN_LOC_SUFFIX_RE = /\s*\(\d+:\d+\)\s*$/
const TOOLS_REACH_IDENTIFIERS = new Set([
  'tools',
  'globalThis',
  'self',
  'window',
  'global',
  'eval',
  'Function',
  'constructor',
  'prototype',
  '__proto__',
  '__defineGetter__',
  'defineProperty',
  'defineProperties',
  'Reflect',
  'Proxy',
  'getPrototypeOf',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
])

function isSafeStaticComputedKey(propNode) {
  if (!propNode || propNode.type !== 'Literal') return false
  if (typeof propNode.value === 'number') return true
  if (typeof propNode.value === 'string') return !TOOLS_REACH_IDENTIFIERS.has(propNode.value)
  return false
}

function normalizeBindings(bindings) {
  const map = new Map()
  if (!bindings) return map
  const register = (key, value) => {
    map.set(key, value)
    if (
      typeof value?.toolName === 'string' &&
      value.toolName.startsWith('mcp__') &&
      !map.has(value.toolName)
    ) {
      map.set(value.toolName, value)
    }
  }
  if (bindings instanceof Map) {
    for (const [key, value] of bindings.entries()) {
      register(value?.dotPath ?? key, value)
    }
    return map
  }
  for (const binding of bindings) {
    if (binding && typeof binding.dotPath === 'string') {
      register(binding.dotPath, binding)
    }
  }
  return map
}

function extractStaticLiteral(node) {
  if (!node) return null
  if (node.type === 'Literal') {
    if (node.regex) return null
    return {
      kind: classifyJsValue(node.value),
      value: node.value,
    }
  }
  if (
    node.type === 'UnaryExpression' &&
    (node.operator === '-' || node.operator === '+') &&
    node.argument?.type === 'Literal' &&
    typeof node.argument.value === 'number'
  ) {
    const num = node.operator === '-' ? -node.argument.value : +node.argument.value
    return { kind: classifyJsValue(num), value: num }
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return { kind: 'string', value: node.quasis[0]?.value?.cooked ?? '' }
  }
  if (node.type === 'ArrayExpression') {
    return { kind: 'array' }
  }
  if (node.type === 'ObjectExpression') {
    return { kind: 'object' }
  }
  return null
}

function extractToolsChain(callee) {
  const segments = []
  let cur = callee?.type === 'ChainExpression' ? callee.expression : callee
  while (cur && cur.type === 'MemberExpression') {
    if (cur.computed) {
      if (cur.property?.type === 'Literal' && typeof cur.property.value === 'string') {
        segments.unshift(cur.property.value)
      } else {
        return null
      }
    } else if (cur.property?.type === 'Identifier') {
      segments.unshift(cur.property.name)
    } else {
      return null
    }
    cur = cur.object?.type === 'ChainExpression' ? cur.object.expression : cur.object
  }
  if (cur && cur.type === 'Identifier' && cur.name === 'tools' && segments.length > 0) {
    return segments
  }
  return null
}

function collectPatternNames(pattern, names) {
  if (!pattern || typeof pattern !== 'object') return
  switch (pattern.type) {
    case 'Identifier':
      names.add(pattern.name)
      break
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, names)
      break
    case 'RestElement':
      collectPatternNames(pattern.argument, names)
      break
    case 'ArrayPattern':
      for (const elem of pattern.elements) {
        if (elem) collectPatternNames(elem, names)
      }
      break
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') collectPatternNames(prop.argument, names)
        else if (prop.type === 'Property') collectPatternNames(prop.value, names)
      }
      break
    default:
      break
  }
}

function collectHoistedVars(node, names) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectHoistedVars(item, names)
    return
  }
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'StaticBlock'
  ) {
    return
  }
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of node.declarations) collectPatternNames(decl.id, names)
    return
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue
    const child = node[key]
    if (child && typeof child === 'object') collectHoistedVars(child, names)
  }
}

function collectBlockDeclaredNames(statements, names) {
  if (!Array.isArray(statements)) return
  for (const stmt of statements) {
    if (!stmt || typeof stmt !== 'object') continue
    if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
      for (const decl of stmt.declarations) collectPatternNames(decl.id, names)
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      names.add(stmt.id.name)
    } else if (stmt.type === 'ClassDeclaration' && stmt.id) {
      names.add(stmt.id.name)
    }
  }
}

function formatDiagnostics(diagnostics) {
  const lines = ['Script preflight failed:']
  for (const d of diagnostics) {
    lines.push(`- Line ${d.line}:${d.column}: ${d.message}`)
    if (d.lineText) {
      lines.push(`  > ${d.lineText}`)
    }
  }
  lines.push(CLOSING_LINE)
  return lines.join('\n')
}

export function preflightScript({
  code,
  bindings = [],
  toolSchemas,
  topLevelTools,
  unloadedPacks = [],
  erased,
} = {}) {
  const source = typeof code === 'string' ? code : ''
  const lines = source.replace(/\r\n/g, '\n').split('\n')

  const makeDiagnostic = (loc, message) => {
    const line = loc?.line ?? 1
    const column = (loc?.column ?? 0) + 1
    const lineText = (lines[line - 1] ?? '').trim()
    return { line, column, message, lineText }
  }

  const { code: jsCode, error: stripError } = erased ?? stripTypeScriptSyntax(source)

  let ast
  try {
    ast = acorn.parse(jsCode, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      locations: true,
    })
  } catch (parseError) {
    // acorn stops at the first type annotation, so the stripper's error is the real one.
    const error = stripError?.loc ? stripError : parseError
    const rawMsg = String(error?.message ?? 'Syntax error').replace(ACORN_LOC_SUFFIX_RE, '').trim()
    const diagMsg = MODULE_SYNTAX_RE.test(rawMsg)
      ? 'Module import/export syntax is not available in run_code scripts; use declared tools.* bindings instead.'
      : rawMsg
    const diagnostics = [makeDiagnostic(error?.loc, diagMsg)]
    return {
      ok: false,
      diagnostics,
      message: formatDiagnostics(diagnostics),
    }
  }

  const bindingMap = normalizeBindings(bindings)
  const schemaMap = normalizeToolSchemas(toolSchemas)
  const topLevelSet = normalizeTopLevelTools(topLevelTools, TOP_LEVEL_ONLY_TOOLS)

  const diagnostics = []
  const calls = []
  let mayInvokeTools = false

  function validateBoundCall(node, binding, dotPath) {
    const rawSchema = schemaMap.get(binding.toolName)
    if (!rawSchema || typeof rawSchema !== 'object') return

    const baseSchema = effectiveObjectSchema(rawSchema, rawSchema)
    if (!baseSchema) return
    const schema = adaptToolInputSchema(binding.toolName, baseSchema)

    const required = Array.isArray(schema.required) ? schema.required : []
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}

    if (node.arguments.length === 0) {
      for (const reqKey of required) {
        diagnostics.push(
          makeDiagnostic(node.loc?.start, `tools.${dotPath} is missing required property "${reqKey}".`),
        )
      }
      return
    }

    const arg0 = node.arguments[0]

    // apply_patch accepts a bare string (or inputs.* expression) in addition to an object payload.
    if (binding.toolName === 'apply_patch' && node.arguments.length === 1 && arg0.type !== 'ObjectExpression') {
      const lit = extractStaticLiteral(arg0)
      if (lit && lit.kind !== 'string') {
        diagnostics.push(
          makeDiagnostic(arg0.loc?.start, `tools.${dotPath} expects string or object, got ${lit.kind}.`),
        )
      }
      return
    }

    if (arg0.type !== 'ObjectExpression') return

    // Skip static object contract validation when spreads or computed keys are present.
    for (const prop of arg0.properties) {
      if (prop.type === 'SpreadElement' || prop.computed) return
    }

    const propNodes = new Map()
    for (const prop of arg0.properties) {
      let keyName
      if (prop.key.type === 'Identifier') keyName = prop.key.name
      else if (prop.key.type === 'Literal') keyName = String(prop.key.value)
      else return
      propNodes.set(keyName, prop)
    }

    for (const reqKey of required) {
      if (!propNodes.has(reqKey)) {
        diagnostics.push(
          makeDiagnostic(arg0.loc?.start, `tools.${dotPath} is missing required property "${reqKey}".`),
        )
      }
    }

    if (schema.additionalProperties === false) {
      for (const [keyName, propNode] of propNodes.entries()) {
        if (!Object.hasOwn(props, keyName)) {
          diagnostics.push(
            makeDiagnostic(propNode.key.loc?.start, `tools.${dotPath} does not accept unknown property "${keyName}".`),
          )
        }
      }
    }

    for (const [keyName, propNode] of propNodes.entries()) {
      if (!Object.hasOwn(props, keyName)) continue
      const literal = extractStaticLiteral(propNode.value)
      if (!literal) continue
      const allowedTypes = collectAllowedTypes(props[keyName], rawSchema)
      if (!allowedTypes || allowedTypes.size === 0) continue
      if (!kindMatchesTypes(literal.kind, allowedTypes)) {
        diagnostics.push(
          makeDiagnostic(
            propNode.value.loc?.start,
            `tools.${dotPath} property "${keyName}" expects ${formatExpectedTypes(allowedTypes)}, got ${literal.kind}.`,
          ),
        )
      }
    }
  }

  function walkChildren(node, toolsShadowed) {
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue
      const child = node[key]
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item.type === 'string') walk(item, toolsShadowed)
        }
      } else if (child && typeof child.type === 'string') {
        walk(child, toolsShadowed)
      }
    }
  }

  function walk(node, toolsShadowed) {
    if (!node || typeof node.type !== 'string') return
    if (
      !mayInvokeTools &&
      (node.type === 'ThisExpression' ||
        node.type === 'WithStatement' ||
        node.type === 'MetaProperty' ||
        (node.type === 'Identifier' && TOOLS_REACH_IDENTIFIERS.has(node.name)) ||
        (node.type === 'Literal' && typeof node.value === 'string' && TOOLS_REACH_IDENTIFIERS.has(node.value)) ||
        (node.type === 'TemplateElement' && typeof node.value?.cooked === 'string' && TOOLS_REACH_IDENTIFIERS.has(node.value.cooked)) ||
        (node.type === 'MemberExpression' && node.computed === true && !isSafeStaticComputedKey(node.property)) ||
        ((node.type === 'Property' || node.type === 'MethodDefinition' || node.type === 'PropertyDefinition') &&
          node.computed === true &&
          !isSafeStaticComputedKey(node.key)))
    ) {
      mayInvokeTools = true
    }

    switch (node.type) {
      case 'Program': {
        const declared = new Set()
        collectBlockDeclaredNames(node.body, declared)
        collectHoistedVars(node.body, declared)
        const shadowed = toolsShadowed || declared.has('tools')
        for (const stmt of node.body) walk(stmt, shadowed)
        return
      }

      case 'BlockStatement': {
        const declared = new Set()
        collectBlockDeclaredNames(node.body, declared)
        const shadowed = toolsShadowed || declared.has('tools')
        for (const stmt of node.body) walk(stmt, shadowed)
        return
      }

      case 'SwitchStatement': {
        walk(node.discriminant, toolsShadowed)
        const declared = new Set()
        for (const c of node.cases) collectBlockDeclaredNames(c.consequent, declared)
        const shadowed = toolsShadowed || declared.has('tools')
        for (const c of node.cases) {
          if (c.test) walk(c.test, shadowed)
          for (const stmt of c.consequent) walk(stmt, shadowed)
        }
        return
      }

      case 'ForStatement': {
        const declared = new Set()
        if (node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var') {
          for (const decl of node.init.declarations) collectPatternNames(decl.id, declared)
        }
        const shadowed = toolsShadowed || declared.has('tools')
        if (node.init) walk(node.init, shadowed)
        if (node.test) walk(node.test, shadowed)
        if (node.update) walk(node.update, shadowed)
        if (node.body) walk(node.body, shadowed)
        return
      }

      case 'ForInStatement':
      case 'ForOfStatement': {
        const declared = new Set()
        if (node.left?.type === 'VariableDeclaration' && node.left.kind !== 'var') {
          for (const decl of node.left.declarations) collectPatternNames(decl.id, declared)
        }
        const shadowed = toolsShadowed || declared.has('tools')
        walk(node.right, toolsShadowed)
        walk(node.left, shadowed)
        walk(node.body, shadowed)
        return
      }

      case 'CatchClause': {
        const declared = new Set()
        if (node.param) collectPatternNames(node.param, declared)
        const shadowed = toolsShadowed || declared.has('tools')
        if (node.param) walk(node.param, shadowed)
        if (node.body) walk(node.body, shadowed)
        return
      }

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const declared = new Set()
        if (node.type === 'FunctionExpression' && node.id) declared.add(node.id.name)
        for (const param of node.params) collectPatternNames(param, declared)
        if (node.body?.type === 'BlockStatement') {
          collectBlockDeclaredNames(node.body.body, declared)
          collectHoistedVars(node.body.body, declared)
        }
        const shadowed = toolsShadowed || declared.has('tools')
        for (const param of node.params) walk(param, shadowed)
        walk(node.body, shadowed)
        return
      }

      case 'ClassExpression': {
        const shadowed = toolsShadowed || node.id?.name === 'tools'
        if (node.superClass) walk(node.superClass, toolsShadowed)
        walk(node.body, shadowed)
        return
      }

      case 'ImportExpression': {
        diagnostics.push(
          makeDiagnostic(
            node.loc?.start,
            'Module import() syntax is not available in run_code scripts; use declared tools.* bindings instead.',
          ),
        )
        walkChildren(node, toolsShadowed)
        return
      }

      case 'CallExpression': {
        if (!toolsShadowed) {
          const segments = extractToolsChain(node.callee)
          if (segments) {
            const dotPath = segments.join('.')
            const binding = bindingMap.get(dotPath)
            if (!binding) {
              if (segments.length === 1 && topLevelSet.has(segments[0])) {
                diagnostics.push(
                  makeDiagnostic(
                    node.callee.loc?.start,
                    `tools.${segments[0]} is a top-level tool; call ${segments[0]} directly outside run_code.`,
                  ),
                )
              } else {
                const packName = matchUnloadedPack(segments, dotPath, unloadedPacks, safeIdent)
                if (packName) {
                  diagnostics.push(
                    makeDiagnostic(
                      node.callee.loc?.start,
                      `tools.${dotPath} belongs to unloaded feature pack "${packName}"; call use_pack({ name: "${packName}" }) first.`,
                    ),
                  )
                } else {
                  diagnostics.push(
                    makeDiagnostic(
                      node.callee.loc?.start,
                      `Unknown tool binding tools.${dotPath}. Check the declared tools reference.`,
                    ),
                  )
                }
              }
            } else {
              const loc = node.callee.loc?.start
              calls.push({
                toolName: binding.toolName,
                dotPath,
                line: loc?.line ?? 1,
                column: (loc?.column ?? 0) + 1,
              })
              validateBoundCall(node, binding, dotPath)
            }
          }
        }
        // Always walk arguments (and callee for nested expressions) to catch inner tools.* calls.
        walkChildren(node, toolsShadowed)
        return
      }

      default:
        walkChildren(node, toolsShadowed)
    }
  }

  walk(ast, false)

  if (diagnostics.length === 0) {
    return { ok: true, calls, mayInvokeTools }
  }

  // Deduplicate, sort deterministically by (line, column), and cap to 8 diagnostics.
  const seenKeys = new Set()
  const unique = []
  for (const diag of diagnostics) {
    const key = `${diag.line}:${diag.column}:${diag.message}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    unique.push(diag)
  }

  unique.sort((a, b) => (a.line - b.line) || (a.column - b.column) || (a.message < b.message ? -1 : a.message > b.message ? 1 : 0))
  const capped = unique.slice(0, MAX_DIAGNOSTICS)

  return {
    ok: false,
    diagnostics: capped,
    message: formatDiagnostics(capped),
  }
}
