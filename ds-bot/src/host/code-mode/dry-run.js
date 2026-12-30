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

export const TAINT_SENTINEL = '\u0000__DS_TAINT__\u0000'

const TAINT_SENTINEL_LOWER = TAINT_SENTINEL.toLowerCase()
const MAX_ERRORS = 8

function isTaintedRuntimeValue(value) {
  if (typeof value === 'string') {
    return value.includes(TAINT_SENTINEL) || value.toLowerCase().includes(TAINT_SENTINEL_LOWER)
  }
  if (typeof value === 'number' && Number.isNaN(value)) {
    return true
  }
  return false
}

function deepEqualJson(a, b) {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false
    }
    return true
  }
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (!Object.hasOwn(b, k) || !deepEqualJson(a[k], b[k])) return false
  }
  return true
}

function makeError(call, toolLabel, message) {
  const err = { tool: toolLabel, message }
  if (Number.isInteger(call?.line) && call.line > 0) {
    err.line = call.line
    err.column = Number.isInteger(call?.column) && call.column > 0 ? call.column : 1
  }
  return err
}

function validateValueAgainstSchema(
  value,
  fieldSchema,
  rootSchema,
  fieldPath,
  taintedSet,
  dotPath,
  call,
  errors,
  seen = new Set(),
  dynamicCtx = null,
) {
  if (fieldPath && taintedSet.has(fieldPath)) return
  if (isTaintedRuntimeValue(value)) return
  if (dynamicCtx?.hasDynamicSource) {
    if (value === null) return
    if (fieldPath && dynamicCtx.undefinedSet.has(fieldPath)) return
  }

  const node = effectiveObjectSchema(fieldSchema, rootSchema, seen)
  if (!node || typeof node !== 'object' || seen.has(node)) return
  const nextSeen = new Set(seen)
  nextSeen.add(node)

  const toolLabel = `tools.${dotPath}`
  const targetDesc = fieldPath ? `${toolLabel} property "${fieldPath}"` : toolLabel

  const unionBranches = Array.isArray(node.anyOf)
    ? node.anyOf
    : (Array.isArray(node.oneOf) ? node.oneOf : null)
  if (unionBranches && unionBranches.length > 0) {
    let firstBranchErr = null
    for (const branch of unionBranches) {
      const branchErrors = []
      validateValueAgainstSchema(
        value,
        branch,
        rootSchema,
        fieldPath,
        taintedSet,
        dotPath,
        call,
        branchErrors,
        nextSeen,
        dynamicCtx,
      )
      if (branchErrors.length === 0) return
      if (!firstBranchErr) firstBranchErr = branchErrors[0]
    }
    const allowedTypes = collectAllowedTypes(node, rootSchema)
    const actualKind = classifyJsValue(value)
    if (allowedTypes && allowedTypes.size > 0 && !kindMatchesTypes(actualKind, allowedTypes)) {
      errors.push(
        makeError(call, toolLabel, `${targetDesc} expects ${formatExpectedTypes(allowedTypes)}, got ${actualKind}.`),
      )
    } else if (firstBranchErr) {
      errors.push(firstBranchErr)
    }
    return
  }

  if (Object.hasOwn(node, 'const')) {
    if (!deepEqualJson(value, node.const)) {
      errors.push(
        makeError(call, toolLabel, `${targetDesc} must equal ${JSON.stringify(node.const)}, got ${JSON.stringify(value)}.`),
      )
    }
    return
  }

  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const matched = node.enum.some(allowed => deepEqualJson(value, allowed))
    if (!matched) {
      const choices = node.enum.map(v => JSON.stringify(v)).join(', ')
      errors.push(
        makeError(call, toolLabel, `${targetDesc} must be one of ${choices}, got ${JSON.stringify(value)}.`),
      )
    }
    return
  }

  const allowedTypes = collectAllowedTypes(node, rootSchema)
  const actualKind = classifyJsValue(value)
  if (allowedTypes && allowedTypes.size > 0 && !kindMatchesTypes(actualKind, allowedTypes)) {
    errors.push(
      makeError(call, toolLabel, `${targetDesc} expects ${formatExpectedTypes(allowedTypes)}, got ${actualKind}.`),
    )
    return
  }

  if (Array.isArray(value)) {
    const itemSchema = node.items && typeof node.items === 'object' && !Array.isArray(node.items)
      ? node.items
      : null
    const prefixItems = Array.isArray(node.prefixItems) ? node.prefixItems : null
    for (let i = 0; i < value.length; i++) {
      const itemPath = fieldPath ? `${fieldPath}.${i}` : String(i)
      if (taintedSet.has(itemPath) || isTaintedRuntimeValue(value[i])) continue
      if (dynamicCtx?.hasDynamicSource && (value[i] === null || dynamicCtx.undefinedSet.has(itemPath))) continue
      const childSchema = prefixItems && i < prefixItems.length ? prefixItems[i] : itemSchema
      if (childSchema) {
        validateValueAgainstSchema(
          value[i],
          childSchema,
          rootSchema,
          itemPath,
          taintedSet,
          dotPath,
          call,
          errors,
          nextSeen,
          dynamicCtx,
        )
      }
    }
    return
  }

  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value)
    const hasTaintedKey = keys.some(isTaintedRuntimeValue)
    const props = node.properties && typeof node.properties === 'object' ? node.properties : {}
    const required = Array.isArray(node.required) ? node.required : []

    if (!hasTaintedKey) {
      for (const reqKey of required) {
        if (!Object.hasOwn(value, reqKey)) {
          const reqPath = fieldPath ? `${fieldPath}.${reqKey}` : reqKey
          if (taintedSet.has(reqPath)) continue
          if (dynamicCtx?.hasDynamicSource && dynamicCtx.undefinedSet.has(reqPath)) continue
          errors.push(
            makeError(call, toolLabel, `${targetDesc} is missing required property "${reqKey}".`),
          )
        }
      }
    }

    if (node.additionalProperties === false) {
      for (const keyName of keys) {
        if (isTaintedRuntimeValue(keyName)) continue
        if (!Object.hasOwn(props, keyName)) {
          errors.push(
            makeError(call, toolLabel, `${targetDesc} does not accept unknown property "${keyName}".`),
          )
        }
      }
    }

    for (const keyName of keys) {
      if (isTaintedRuntimeValue(keyName)) continue
      const childPath = fieldPath ? `${fieldPath}.${keyName}` : keyName
      if (taintedSet.has(childPath) || isTaintedRuntimeValue(value[keyName])) continue
      if (Object.hasOwn(props, keyName)) {
        validateValueAgainstSchema(
          value[keyName],
          props[keyName],
          rootSchema,
          childPath,
          taintedSet,
          dotPath,
          call,
          errors,
          nextSeen,
          dynamicCtx,
        )
      } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        validateValueAgainstSchema(
          value[keyName],
          node.additionalProperties,
          rootSchema,
          childPath,
          taintedSet,
          dotPath,
          call,
          errors,
          nextSeen,
          dynamicCtx,
        )
      }
    }
  }
}

function validateRecordedCall(call, schemaMap, errors) {
  const dotPath = call.dotPath || (Array.isArray(call.path) ? call.path.join('.') : String(call.toolName ?? ''))
  const toolLabel = `tools.${dotPath}`
  const rawSchema = schemaMap.get(call.toolName)
  if (!rawSchema || typeof rawSchema !== 'object') return

  const baseSchema = effectiveObjectSchema(rawSchema, rawSchema)
  if (!baseSchema) return
  const schema = adaptToolInputSchema(call.toolName, baseSchema)

  const input = call.input && typeof call.input === 'object'
    ? call.input
    : { value: undefined, tainted: false, taintedPaths: [], undefinedPaths: [] }
  const hasDynamicSource = Boolean(call.hasDynamicSource || input.hasDynamicSource)
  const undefinedSet = new Set(Array.isArray(input.undefinedPaths) ? input.undefinedPaths : [])

  if (input.tainted === true || call.rawArgType === 'tainted' || isTaintedRuntimeValue(input.value)) {
    return
  }

  // Exempt bare-string sugar apply_patch(string) while still catching non-string/non-object scalars.
  if (call.toolName === 'apply_patch') {
    if (call.rawArgType === 'string') return
    if (hasDynamicSource && call.argCount > 0 && (call.rawArgType === 'undefined' || call.rawArgType === 'null')) return
    if (call.rawArgType !== 'object' && call.rawArgType !== 'undefined') {
      errors.push(
        makeError(call, toolLabel, `${toolLabel} expects string or object, got ${call.rawArgType}.`),
      )
      return
    }
  }

  const required = Array.isArray(schema.required) ? schema.required : []
  if (call.argCount === 0 || call.rawArgType === 'undefined' || input.value === undefined) {
    if (hasDynamicSource && call.argCount > 0) return
    for (const reqKey of required) {
      errors.push(
        makeError(call, toolLabel, `${toolLabel} is missing required property "${reqKey}".`),
      )
    }
    return
  }

  const taintedSet = new Set(Array.isArray(input.taintedPaths) ? input.taintedPaths : [])
  validateValueAgainstSchema(
    input.value,
    schema,
    rawSchema,
    '',
    taintedSet,
    dotPath,
    call,
    errors,
    new Set(),
    { hasDynamicSource, undefinedSet },
  )
}

function formatErrors(errors) {
  const lines = ['Script dry-run validation failed:']
  for (const err of errors) {
    const loc = err.line ? `Line ${err.line}:${err.column ?? 1}: ` : ''
    lines.push(`- ${loc}${err.message}`)
  }
  lines.push(CLOSING_LINE)
  return lines.join('\n')
}

function expandBindingsWithFlatMcpAliases(bindings) {
  const list = Array.isArray(bindings) ? bindings : []
  const effective = list.slice()
  const existingFlat = new Set()
  const flatAliases = new Map()

  for (const binding of list) {
    if (Array.isArray(binding?.path) && binding.path.length === 1) {
      existingFlat.add(String(binding.path[0]))
    }
  }

  for (const binding of list) {
    if (typeof binding?.toolName !== 'string' || !binding.toolName.startsWith('mcp__')) continue
    if (flatAliases.has(binding.toolName)) continue
    flatAliases.set(binding.toolName, binding)
    if (!existingFlat.has(binding.toolName)) {
      existingFlat.add(binding.toolName)
      effective.push({
        path: [binding.toolName],
        toolName: binding.toolName,
        dotPath: binding.toolName,
      })
    }
  }

  return { effectiveBindings: effective, flatAliases }
}

export async function dryRunScript({
  workerPool,
  code,
  inputs,
  bindings = [],
  catalog,
  toolDocs,
  storeKeysMeta,
  toolSchemas,
  topLevelTools,
  unloadedPacks = [],
  timeoutMs = 500,
  signal,
  alreadyStripped = false,
} = {}) {
  if (!workerPool || typeof workerPool.runDryRun !== 'function') {
    return { ok: true, truncated: true, errors: [], calls: [], message: '' }
  }

  const source = typeof code === 'string' ? code : ''
  const jsCode = alreadyStripped ? source : stripTypeScriptSyntax(source).code
  const { effectiveBindings, flatAliases } = expandBindingsWithFlatMcpAliases(bindings)

  let dryRes
  try {
    dryRes = await workerPool.runDryRun({
      code: jsCode,
      inputs,
      bindings: effectiveBindings,
      ...(catalog !== undefined ? { catalog } : {}),
      ...(toolDocs !== undefined ? { toolDocs } : {}),
      ...(storeKeysMeta !== undefined ? { storeKeysMeta } : {}),
      timeoutMs,
      signal,
    })
  } catch {
    return { ok: true, truncated: true, errors: [], calls: [], message: '' }
  }

  const recordedCalls = Array.isArray(dryRes?.recordedCalls) ? dryRes.recordedCalls : []
  const unboundCalls = Array.isArray(dryRes?.unboundCalls) ? dryRes.unboundCalls : []

  // Graceful degradation: timeouts or runtime errors in dynamic scripts never block execution.
  if (!dryRes || dryRes.truncated || !dryRes.ok) {
    return {
      ok: true,
      truncated: true,
      errors: [],
      calls: recordedCalls,
      message: '',
    }
  }

  const schemaMap = normalizeToolSchemas(toolSchemas)
  const topLevelSet = normalizeTopLevelTools(topLevelTools, TOP_LEVEL_ONLY_TOOLS)
  const rawErrors = []

  for (const entry of unboundCalls) {
    const segments = Array.isArray(entry.path) && entry.path.length > 0
      ? entry.path.map(String)
      : String(entry.dotPath ?? '').split('.').filter(Boolean)
    const dotPath = entry.dotPath || segments.join('.')
    if (!dotPath) continue
    if (segments.length === 1 && flatAliases.has(segments[0])) continue
    const toolLabel = `tools.${dotPath}`

    if (segments.length === 1 && topLevelSet.has(segments[0])) {
      rawErrors.push(
        makeError(
          entry,
          toolLabel,
          `tools.${segments[0]} is a top-level tool; call ${segments[0]} directly outside run_code.`,
        ),
      )
    } else {
      const packName = matchUnloadedPack(segments, dotPath, unloadedPacks, safeIdent)
      if (packName) {
        rawErrors.push(
          makeError(
            entry,
            toolLabel,
            `tools.${dotPath} belongs to unloaded feature pack "${packName}"; call use_pack({ name: "${packName}" }) first.`,
          ),
        )
      } else {
        rawErrors.push(
          makeError(
            entry,
            toolLabel,
            `Unknown tool binding tools.${dotPath}. Check the declared tools reference.`,
          ),
        )
      }
    }
  }

  for (const call of recordedCalls) {
    validateRecordedCall(call, schemaMap, rawErrors)
  }

  if (rawErrors.length === 0) {
    return {
      ok: true,
      ...(dryRes.callsOverflowed ? { callsOverflowed: true } : {}),
      errors: [],
      calls: recordedCalls,
      message: '',
    }
  }

  const seen = new Set()
  const unique = []
  for (const err of rawErrors) {
    const key = `${err.line ?? 0}:${err.column ?? 0}:${err.message}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(err)
  }
  const capped = unique.slice(0, MAX_ERRORS)

  return {
    ok: false,
    errors: capped,
    calls: recordedCalls,
    message: formatErrors(capped),
  }
}
