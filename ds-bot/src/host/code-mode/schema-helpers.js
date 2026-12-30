export const CLOSING_LINE = 'The script did not run; no tool was called.'

export function normalizeToolSchemas(toolSchemas) {
  const map = new Map()
  if (!toolSchemas) return map
  if (toolSchemas instanceof Map) {
    for (const [name, entry] of toolSchemas.entries()) {
      map.set(name, entry?.parameters ?? entry)
    }
    return map
  }
  if (Array.isArray(toolSchemas)) {
    for (const tool of toolSchemas) {
      if (tool && typeof tool.name === 'string') {
        map.set(tool.name, tool.parameters ?? tool)
      }
    }
    return map
  }
  if (typeof toolSchemas === 'object') {
    for (const [name, entry] of Object.entries(toolSchemas)) {
      map.set(name, entry?.parameters ?? entry)
    }
  }
  return map
}

export function normalizeTopLevelTools(topLevelTools, defaultTopLevelTools = new Set()) {
  if (!topLevelTools) return defaultTopLevelTools
  if (topLevelTools instanceof Set) return topLevelTools
  if (Array.isArray(topLevelTools)) return new Set(topLevelTools)
  return defaultTopLevelTools
}

export function matchUnloadedPack(segments, dotPath, unloadedPacks, safeIdent = String) {
  if (!Array.isArray(unloadedPacks) || unloadedPacks.length === 0) return null
  for (const entry of unloadedPacks) {
    if (!entry || typeof entry !== 'object') continue
    const packName = entry.packName ?? entry.name
    if (!packName) continue

    if (typeof entry.serverName === 'string' && entry.serverName.length > 0) {
      if (
        segments[0] === 'mcp' &&
        segments.length >= 2 &&
        (segments[1] === entry.serverName || segments[1] === safeIdent(entry.serverName))
      ) {
        return packName
      }
    }

    if (typeof entry.prefix === 'string' && entry.prefix.length > 0) {
      const prefix = entry.prefix
      if (prefix.startsWith('mcp__')) {
        const rest = prefix.slice(5)
        const server = rest.endsWith('__') ? rest.slice(0, -2) : rest.split('__')[0]
        if (
          server &&
          segments[0] === 'mcp' &&
          segments.length >= 2 &&
          (segments[1] === server || segments[1] === safeIdent(server))
        ) {
          return packName
        }
      } else if (prefix.includes('.')) {
        const trimmed = prefix.endsWith('.') ? prefix.slice(0, -1) : prefix
        if (dotPath === trimmed || dotPath.startsWith(`${trimmed}.`)) {
          return packName
        }
      } else if (segments.length === 1 && segments[0].startsWith(prefix)) {
        return packName
      }
    }
  }
  return null
}

export function resolveRef(ref, root) {
  if (typeof ref !== 'string' || !ref.startsWith('#/') || !root || typeof root !== 'object') return undefined
  const parts = ref.slice(2).split('/').map(seg => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cur = root
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined
    cur = cur[part]
  }
  return cur && typeof cur === 'object' ? cur : undefined
}

export function resolveSchemaNode(schema, root, seen = new Set()) {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return schema
  if (typeof schema.$ref === 'string') {
    const next = new Set(seen)
    next.add(schema)
    const target = resolveRef(schema.$ref, root)
    return target ? resolveSchemaNode(target, root, next) : schema
  }
  return schema
}

export function effectiveObjectSchema(schema, root, seen = new Set()) {
  const base = resolveSchemaNode(schema, root, seen)
  if (!base || typeof base !== 'object' || seen.has(base)) return null
  if (!Array.isArray(base.allOf) || base.allOf.length === 0) return base

  const nextSeen = new Set(seen)
  nextSeen.add(base)
  const properties = { ...base.properties }
  const required = new Set(Array.isArray(base.required) ? base.required : [])
  let additionalProperties = base.additionalProperties

  for (const branch of base.allOf) {
    const resolved = effectiveObjectSchema(branch, root, nextSeen)
    if (!resolved) continue
    if (resolved.properties && typeof resolved.properties === 'object') {
      Object.assign(properties, resolved.properties)
    }
    if (Array.isArray(resolved.required)) {
      for (const key of resolved.required) required.add(key)
    }
    if (resolved.additionalProperties === false) additionalProperties = false
  }

  return {
    ...base,
    type: base.type ?? 'object',
    properties,
    required: [...required],
    ...(additionalProperties === undefined ? {} : { additionalProperties }),
  }
}

export function classifyJsValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

export function collectAllowedTypes(schema, root, seen = new Set()) {
  const node = resolveSchemaNode(schema, root, seen)
  if (!node || typeof node !== 'object' || seen.has(node)) return null
  const nextSeen = new Set(seen)
  nextSeen.add(node)

  if (Object.hasOwn(node, 'const')) {
    return new Set([classifyJsValue(node.const)])
  }

  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return new Set(node.enum.map(classifyJsValue))
  }

  const branches = Array.isArray(node.anyOf)
    ? node.anyOf
    : (Array.isArray(node.oneOf) ? node.oneOf : null)
  if (branches && branches.length > 0) {
    const combined = new Set()
    for (const branch of branches) {
      const sub = collectAllowedTypes(branch, root, nextSeen)
      if (!sub) return null
      for (const t of sub) combined.add(t)
    }
    return combined
  }

  if (Array.isArray(node.type)) {
    return new Set(node.type.filter(t => typeof t === 'string'))
  }
  if (typeof node.type === 'string') {
    return new Set([node.type])
  }
  if (node.properties && typeof node.properties === 'object') {
    return new Set(['object'])
  }
  if (node.items !== undefined || Array.isArray(node.prefixItems)) {
    return new Set(['array'])
  }
  return null
}

export function kindMatchesTypes(actualKind, allowedTypes) {
  if (allowedTypes.has(actualKind)) return true
  if (actualKind === 'integer' && allowedTypes.has('number')) return true
  return false
}

export function formatExpectedTypes(allowedTypes) {
  return [...allowedTypes].sort().join(' | ')
}
