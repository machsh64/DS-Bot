import {
  buildBindings,
  classifyToolNamespace,
  renderDeltaBindings,
} from './sdk-gen.js'

export { classifyToolNamespace }

const MAX_SHORT_DESC_CHARS = 120
const DEFAULT_SEARCH_LIMIT = 12
const DEFAULT_SAMPLES_PER_NS = 4

// Preserves original tool metadata (full description, etc.) for describeToolCatalog
// while keeping public catalog entries compact and exact in shape.
const CATALOG_TOOL_META = new WeakMap()

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function truncateShort(raw, maxChars = MAX_SHORT_DESC_CHARS) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxChars) return text

  const window = text.slice(0, maxChars)
  const minCut = Math.floor(maxChars * 0.45)

  for (let i = window.length - 1; i >= minCut; i--) {
    const ch = window[i]
    if (ch === '。' || ch === '！' || ch === '？') {
      return window.slice(0, i + 1).trim()
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (i === window.length - 1 || window[i + 1] === ' ')) {
      return window.slice(0, i + 1).trim()
    }
  }

  const lastSpace = window.lastIndexOf(' ', maxChars - 1)
  if (lastSpace >= minCut) return `${window.slice(0, lastSpace).trim()}…`
  return `${window.slice(0, maxChars - 1).trim()}…`
}

function tokenize(text) {
  const matches = String(text ?? '')
    .toLowerCase()
    .match(/[a-z0-9]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g)
  return matches ? matches.filter(Boolean) : []
}

function leafOfDotPath(dotPath) {
  const idx = dotPath.lastIndexOf('.')
  return idx >= 0 ? dotPath.slice(idx + 1) : dotPath
}

function isCatalogArray(items) {
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    typeof items[0]?.dotPath === 'string' &&
    typeof items[0]?.namespace === 'string'
  )
}

export function buildToolCatalog(tools, { mode = 'script', bindings } = {}) {
  const list = Array.isArray(tools) ? tools : []
  const toolMap = new Map()
  for (const tool of list) {
    const name = toolNameOf(tool)
    if (name) toolMap.set(name, tool)
  }

  const resolvedBindings = Array.isArray(bindings)
    ? bindings.slice().sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
    : buildBindings(list, mode)

  const catalog = []
  for (const binding of resolvedBindings) {
    const rawTool = toolMap.get(binding.toolName)
    const rawDesc = typeof rawTool?.description === 'string' ? rawTool.description : ''
    const schema = rawTool?.parameters && typeof rawTool.parameters === 'object'
      ? rawTool.parameters
      : null

    const entry = {
      name: binding.toolName,
      dotPath: binding.dotPath,
      namespace: classifyToolNamespace(binding.toolName),
      summary: truncateShort(rawDesc, MAX_SHORT_DESC_CHARS),
      schema,
    }
    CATALOG_TOOL_META.set(entry, {
      description: rawDesc,
      parameters: schema,
      path: binding.path,
    })
    catalog.push(entry)
  }

  catalog.sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
  return catalog
}

export function buildAllToolsList(catalog) {
  const list = Array.isArray(catalog) ? catalog : []
  return list
    .map(entry => ({
      name: entry.name,
      path: entry.dotPath,
      namespace: entry.namespace,
      description: truncateShort(entry.summary, MAX_SHORT_DESC_CHARS),
    }))
    .sort((a, b) => cmpCodeUnit(a.path, b.path))
}

function matchesNamespaceFilter(entryNamespace, filter) {
  if (!filter) return true
  const ns = String(filter).trim()
  if (!ns) return true
  return entryNamespace === ns || entryNamespace.startsWith(`${ns}.`)
}

function scoreCatalogEntry(entry, rawQuery, queryTokens) {
  const nameLower = entry.name.toLowerCase()
  const pathLower = entry.dotPath.toLowerCase()
  const leafLower = leafOfDotPath(pathLower)
  const nsLower = entry.namespace.toLowerCase()
  const summaryLower = String(entry.summary ?? '').toLowerCase()

  let score = 0
  if (nameLower === rawQuery || pathLower === rawQuery) score += 1000
  else if (leafLower === rawQuery) score += 600
  else if (nsLower === rawQuery) score += 400
  else if (nameLower.startsWith(rawQuery) || pathLower.startsWith(rawQuery) || leafLower.startsWith(rawQuery)) score += 300
  else if (nsLower.startsWith(rawQuery)) score += 200
  else if (nameLower.includes(rawQuery) || pathLower.includes(rawQuery)) score += 150
  else if (summaryLower.includes(rawQuery)) score += 80

  if (queryTokens.length > 0) {
    const idTokens = new Set([...tokenize(entry.name), ...tokenize(entry.dotPath)])
    const nsTokens = new Set(tokenize(entry.namespace))
    const summaryTokens = new Set(tokenize(entry.summary))
    const idTokenList = [...idTokens]
    const summaryTokenList = [...summaryTokens]

    let matchedTokenCount = 0
    for (const token of queryTokens) {
      let tokenScore = 0
      if (idTokens.has(token)) tokenScore = Math.max(tokenScore, 100)
      else if (idTokenList.some(t => t.startsWith(token))) tokenScore = Math.max(tokenScore, 70)
      else if (nameLower.includes(token) || pathLower.includes(token)) tokenScore = Math.max(tokenScore, 40)

      if (nsTokens.has(token)) tokenScore = Math.max(tokenScore, 60)
      else if (nsLower.startsWith(token)) tokenScore = Math.max(tokenScore, 35)

      if (summaryTokens.has(token)) tokenScore = Math.max(tokenScore, 25)
      else if (summaryTokenList.some(t => t.startsWith(token))) tokenScore = Math.max(tokenScore, 20)
      else if (summaryLower.includes(token)) tokenScore = Math.max(tokenScore, 10)

      if (tokenScore > 0) {
        matchedTokenCount++
        score += tokenScore
      }
    }

    if (matchedTokenCount === queryTokens.length) {
      score += 120
    }
  }

  return score
}

export function searchToolCatalog(catalog, query, { limit = DEFAULT_SEARCH_LIMIT, namespace } = {}) {
  const list = Array.isArray(catalog) ? catalog : []
  const filtered = list.filter(entry => matchesNamespaceFilter(entry.namespace, namespace))
  const cap = typeof limit === 'number' && Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : DEFAULT_SEARCH_LIMIT

  const rawQuery = String(query ?? '').trim().toLowerCase()
  if (!rawQuery) {
    const sorted = filtered.slice().sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
    return {
      matches: sorted.slice(0, cap).map(entry => ({
        name: entry.name,
        path: entry.dotPath,
        namespace: entry.namespace,
        description: truncateShort(entry.summary, MAX_SHORT_DESC_CHARS),
      })),
      total: sorted.length,
    }
  }

  const queryTokens = tokenize(rawQuery)
  const scored = []
  for (const entry of filtered) {
    const score = scoreCatalogEntry(entry, rawQuery, queryTokens)
    if (score > 0) scored.push({ entry, score })
  }

  scored.sort((a, b) => (b.score - a.score) || cmpCodeUnit(a.entry.dotPath, b.entry.dotPath))
  return {
    matches: scored.slice(0, cap).map(({ entry }) => ({
      name: entry.name,
      path: entry.dotPath,
      namespace: entry.namespace,
      description: truncateShort(entry.summary, MAX_SHORT_DESC_CHARS),
    })),
    total: scored.length,
  }
}

export function describeToolCatalog(catalog, namesOrPaths) {
  const list = Array.isArray(catalog) ? catalog : []
  const selectors = (Array.isArray(namesOrPaths) ? namesOrPaths : [namesOrPaths])
    .map(item => String(item ?? '').trim())
    .filter(Boolean)

  if (selectors.length === 0) return ''

  const matched = new Map()
  const missing = []

  for (const selector of selectors) {
    // Prefer exact tool name / dotPath matches before falling back to namespace expansion
    // so a custom tool sharing a namespace identifier (e.g. "browser") is not conflated
    // with the entire namespace.
    let found = false
    for (const entry of list) {
      if (entry.name === selector || entry.dotPath === selector) {
        matched.set(entry.dotPath, entry)
        found = true
      }
    }
    if (!found) {
      for (const entry of list) {
        if (
          entry.namespace === selector ||
          (selector === 'mcp' && entry.namespace.startsWith('mcp.'))
        ) {
          matched.set(entry.dotPath, entry)
          found = true
        }
      }
    }
    if (!found) missing.push(selector)
  }

  if (matched.size === 0) {
    return `No tools matched: ${missing.join(', ')}.`
  }

  const entries = [...matched.values()].sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
  const tools = entries.map(entry => {
    const meta = CATALOG_TOOL_META.get(entry)
    return {
      name: entry.name,
      description: meta ? meta.description : entry.summary,
      parameters: entry.schema ?? meta?.parameters ?? undefined,
    }
  })

  // Render via sdk-gen in 'code-only' mode using the exact pre-computed catalog paths
  // so collision-renamed bindings (e.g. mcp.a_b.x_2) never collapse back to mcp.a_b.x.
  const explicitBindings = entries.map(entry => {
    const meta = CATALOG_TOOL_META.get(entry)
    return {
      path: Array.isArray(meta?.path) ? meta.path : entry.dotPath.split('.'),
      toolName: entry.name,
      dotPath: entry.dotPath,
    }
  })
  const rendered = renderDeltaBindings(tools, 'code-only', explicitBindings)
  if (missing.length === 0) return rendered
  return `${rendered}\nNot found: ${missing.join(', ')}`
}

export function renderNamespaceIndex(tools, { maxSamplesPerNamespace = DEFAULT_SAMPLES_PER_NS, mode = 'script' } = {}) {
  const catalog = isCatalogArray(tools) ? tools : buildToolCatalog(tools, { mode })
  if (catalog.length === 0) return ''

  const sampleCap = typeof maxSamplesPerNamespace === 'number' && Number.isFinite(maxSamplesPerNamespace)
    ? Math.max(0, Math.floor(maxSamplesPerNamespace))
    : DEFAULT_SAMPLES_PER_NS

  const groups = new Map()
  for (const entry of catalog) {
    if (!groups.has(entry.namespace)) groups.set(entry.namespace, [])
    const label = entry.namespace.startsWith('mcp.')
      ? leafOfDotPath(entry.dotPath)
      : entry.dotPath
    groups.get(entry.namespace).push(label)
  }

  const namespaces = [...groups.keys()].sort(cmpCodeUnit)
  const lines = []
  for (const ns of namespaces) {
    const labels = groups.get(ns).slice().sort(cmpCodeUnit)
    const countLabel = labels.length === 1 ? '1 tool' : `${labels.length} tools`
    if (sampleCap === 0) {
      lines.push(`- ${ns} (${countLabel})`)
      continue
    }
    const samples = labels.slice(0, sampleCap)
    const suffix = labels.length > sampleCap ? ', ...' : ''
    lines.push(`- ${ns} (${countLabel}): ${samples.join(', ')}${suffix}`)
  }

  return lines.join('\n')
}
