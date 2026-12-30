// The show_view wire shape, upgraded for Deep View 0.4.0 (23 native components +
// DS Bot confirm/form/html compatibility, deepui-lang strings, and statement patches).
// Keeps the always-resident schema concise while attaching exact component-level
// property specs on validation failure so complex views self-correct in one step.

export const DEEP_VIEW_COMPONENT_SPECS = /* @__PURE__ */ Object.freeze({
  stack: 'stack: { type: "stack", children: [...], let?: { var: val }, label? } (1-16 children; outermost may define let)',
  row: 'row: { type: "row", children: [...], let?: { var: val }, label? } (1-16 children)',
  tabs: 'tabs: { type: "tabs", label?, children: [stack|row with label] } (2-8 panels)',
  text: 'text: { type: "text", text, tone?: "muted" }',
  callout: 'callout: { type: "callout", text, tone?: "info"|"good"|"warn"|"bad" }',
  badge: 'badge: { type: "badge", text, tone?: "neutral"|"good"|"warn"|"bad"|"accent" } (also valid in table cells)',
  metric: 'metric: { type: "metric", label, value, unit?, tone?, caption?, delta?, deltaLabel?, deltaTone?, trend?, target? }',
  progress: 'progress: { type: "progress", label?, percent | (value + max) | segments, valueLabel?, tone?, variant?: "bar"|"ring" }',
  table: 'table: { type: "table", columns: [{ key, label, format?, currency? }], rows, caption?, sortable?, highlightRows?, freezeFirstColumn? }',
  chart: 'chart: { type: "chart", kind?: "bar"|"hbar"|"line"|"area"|"donut"|"scatter"|"sparkline"|"histogram"|"waterfall", categories: [string...], series: [{ name?, values: [number...] }] (values.length === categories.length), unit?, caption?, stacked?, target?, annotations? } or scatter { id?, data, xKey, yKey, colorKey?, select? }',
  steps: 'steps: { type: "steps", items: [{ label, status?: "done"|"active"|"pending"|"blocked", detail?, time? }], collapsible? }',
  sources: 'sources: { type: "sources", items: [{ label, url }], numbered? }',
  image: 'image: { type: "image", src, alt, caption? }',
  html: 'html: { type: "html", html, summary, height? }',
  flow: 'flow: { type: "flow", id?, nodes, edges?, direction?, groups?, caption? }',
  math: 'math: { type: "math", id?, mathPoints, curves?, domain?, range?, panZoom?, vectors?, intervals?, caption? }',
  map: 'map: { type: "map", id?, locations, center?, zoom?, routes?, caption? }',
  slider: 'slider: { type: "slider", id?, label?, min, max, value, step?, unit? }',
  number: 'number: { type: "number", id?, label?, value, min?, max?, step?, unit? }',
  choice: 'choice: { type: "choice", id?, label?, options, value?, multi?, allowCustom?, customPlaceholder? }',
  toggle: 'toggle: { type: "toggle", id?, label?, value? }',
  input: 'input: { type: "input", id?, label, placeholder?, value?, multiline?, readOnly?, maxLength? }',
  options: 'options: { type: "options", id?, options, multi?, allowCustom?, customPlaceholder? } (ends turn)',
  confirm: 'confirm: { type: "confirm", id?, confirmLabel?, cancelLabel? } (ends turn)',
  form: 'form: { type: "form", id?, fields, submitLabel?, cancelLabel? } (ends turn)',
  submit: 'submit: { type: "submit", id?, label? } (ends turn)',
  formula: 'Formulas ({ "=": "expr" } or inline DSL): + - * / % ** ^, comparisons, && || !, ? :, PI, E, min max abs floor ceil sqrt pow round clamp fixed format percent count sum mean avg join contains length sin cos tan exp ln log log2',
})

const LAYOUT_TYPES = /* @__PURE__ */ new Set(['stack', 'row', 'tabs'])

const DSL_CONSTRUCTOR_RE = /\b(Stack|Row|Tabs|Text|Callout|Badge|Metric|Progress|Table|Chart|Steps|Sources|Image|Html|Flow|Math|Map|Slider|Number|Choice|Toggle|Input|Options|Confirm|Form|Submit)\s*\(/g
const EXPLICIT_TYPE_ERROR_RE = /\b(?:unknown\s+)?(?:component\s+)?type\s+["'`]?([a-z]+)["'`]?/gi
const FORMULA_ERROR_RE = /\b(?:formula|expression)\b/i

const WORD_CHAR_RE = /[A-Za-z0-9_]/

function stripQuotedLiterals(text, { stripComments = false } = {}) {
  let out = ''
  let quote = ''
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (ch === '\n' || ch === '\r') {
        quote = ''
        escaped = false
        out += ch
      } else if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (stripComments && (ch === '#' || (ch === '/' && text[i + 1] === '/'))) {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1
      if (i < text.length) out += text[i]
      continue
    }
    if (ch === '"') {
      quote = ch
      out += ' '
      continue
    }
    if (ch === "'") {
      // Avoid treating English contractions/possessives (`can't`, `user's`, `users'`)
      // as opening a single-quoted string literal.
      if (i > 0 && WORD_CHAR_RE.test(text[i - 1])) {
        out += ch
        continue
      }
      quote = ch
      out += ' '
      continue
    }
    out += ch
  }
  return out
}

function collectDslConstructors(text, into, options) {
  if (typeof text !== 'string' || text === '') return
  const cleaned = stripQuotedLiterals(text, options)
  DSL_CONSTRUCTOR_RE.lastIndex = 0
  let match
  while ((match = DSL_CONSTRUCTOR_RE.exec(cleaned)) !== null) {
    const key = match[1].toLowerCase()
    if (Object.hasOwn(DEEP_VIEW_COMPONENT_SPECS, key)) into.add(key)
  }
}

function canonicalSpecType(rawType) {
  if (typeof rawType !== 'string') return undefined
  const key = rawType.trim().toLowerCase()
  return Object.hasOwn(DEEP_VIEW_COMPONENT_SPECS, key) ? key : undefined
}

// Mirror `views.js` `normalizeNode` which unwraps `{ item: [...] }` wrappers only when
// the unwrapped value is an array (non-array `{ item: obj }` is rejected as an invalid node).
function unwrapItemWrapper(value) {
  let cur = value
  for (let hops = 0; hops < 8 && cur !== null && typeof cur === 'object' && !Array.isArray(cur); hops += 1) {
    const keys = Object.keys(cur)
    if (keys.length === 1 && Object.hasOwn(cur, 'item')) cur = cur.item
    else break
  }
  return Array.isArray(cur) ? cur : value
}

// Follow validator error paths like `root.children[4].categories`, `view.children[1].label`,
// or bare root-level errors like `root: tabs needs at least 2 panels` back to the exact
// failing component in `rawView` so its spec is always placed first. Only real component
// positions (root, layout container `children`, and inline `badge` cells inside `table.rows`)
// are interpreted as components so data records with a domain `type` field (e.g. scatter
// chart points `{ x, y, type: "Image" }`) never displace the enclosing component spec.
function resolveFailingPathTypes(rawView, errorText) {
  const types = new Set()
  if (rawView === null || typeof rawView !== 'object') return types
  const errStr = String(errorText ?? '')
  const rootType = canonicalSpecType(rawView.type)
  const pathMatch = /\b(?:root|view)((?:\.[a-zA-Z0-9_]+|\[\d+\])+)/.exec(errStr)
  if (!pathMatch) {
    if (rootType !== undefined && /(?:^|\b)(?:root|view)\s*:/.test(errStr)) {
      types.add(rootType)
    }
    return types
  }
  let cur = rawView
  let lastType = rootType
  let parentType
  // Structural position matching `views.js` (`normalizeNode` / `normalizeBadgeCell`):
  // 'component' | 'children-collection' | 'table-rows' | 'table-row' | 'table-cell' | 'data'
  let position = 'component'
  const segments = [...pathMatch[1].matchAll(/\.([a-zA-Z0-9_]+)|\[(\d+)\]/g)]
  const lastSeg = segments[segments.length - 1]
  const lastKey = lastSeg ? (lastSeg[1] !== undefined ? lastSeg[1] : Number(lastSeg[2])) : undefined
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object') break
    const isIndex = seg[2] !== undefined
    const key = isIndex ? Number(seg[2]) : seg[1]
    let nextPosition = 'data'
    if (position === 'component' && !isIndex) {
      if (lastType !== undefined && LAYOUT_TYPES.has(lastType) && key === 'children') {
        nextPosition = 'children-collection'
      } else if (lastType === 'table' && key === 'rows') {
        nextPosition = 'table-rows'
      }
    } else if (position === 'children-collection' && isIndex) {
      nextPosition = 'component'
    } else if (position === 'table-rows' && isIndex) {
      nextPosition = 'table-row'
    } else if (position === 'table-row') {
      nextPosition = 'table-cell'
    }

    if (Object.hasOwn(cur, key)) {
      cur = cur[key]
      if (nextPosition === 'children-collection' || nextPosition === 'table-rows') {
        cur = unwrapItemWrapper(cur)
      }
    } else if (isIndex && key === 0 && !Array.isArray(cur)) {
      // `normalizeComponent` wraps singleton collection objects (e.g. `children: { type: ... }`)
      // into `[obj]`, so normalized index `[0]` refers directly to the unwrapped object.
    } else {
      break
    }
    position = nextPosition

    if (position === 'component' && cur !== null && typeof cur === 'object') {
      const nextType = canonicalSpecType(cur.type)
      if (nextType !== undefined) {
        parentType = lastType
        lastType = nextType
      }
    } else if (position === 'table-cell' && cur !== null && typeof cur === 'object') {
      if (canonicalSpecType(cur.type) === 'badge') {
        parentType = lastType
        lastType = 'badge'
      }
    }
  }
  // Tab panel labels are required by `tabs` (`checkPanels`), whereas standalone
  // `stack`/`row` specs mark `label?` as optional. Put `tabs` first on `.label` errors.
  if (lastKey === 'label' && parentType === 'tabs') {
    types.add('tabs')
  }
  if (lastType !== undefined) types.add(lastType)
  return types
}

function parseJsonViewString(rawView) {
  if (typeof rawView !== 'string') return undefined
  const trimmed = rawView.trimStart()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function collectMentionedTypes(rawView, errorText, existingView) {
  const objectView = rawView !== null && typeof rawView === 'object'
    ? rawView
    : parseJsonViewString(rawView)
  // Resolve error paths only against the attempted view object (never the stale
  // previous revision on a patch failure, whose indices may describe old nodes).
  const fromPath = resolveFailingPathTypes(objectView, errorText)
  const fromError = new Set()
  const errStr = String(errorText ?? '')
  EXPLICIT_TYPE_ERROR_RE.lastIndex = 0
  let m
  while ((m = EXPLICIT_TYPE_ERROR_RE.exec(errStr)) !== null) {
    const key = m[1].toLowerCase()
    if (Object.hasOwn(DEEP_VIEW_COMPONENT_SPECS, key)) fromError.add(key)
  }
  collectDslConstructors(errStr, fromError)
  if (FORMULA_ERROR_RE.test(errStr)) fromError.add('formula')

  const fromView = new Set()
  const fromFallback = new Set()
  const scanFormulas = (node, target, depth) => {
    if (depth > 8 || node === null || typeof node !== 'object') return
    if (Object.hasOwn(node, '=')) target.add('formula')
    if (Array.isArray(node)) {
      for (const item of node) scanFormulas(item, target, depth + 1)
    } else {
      for (const val of Object.values(node)) scanFormulas(val, target, depth + 1)
    }
  }
  const scanTableCell = (cell, target, depth) => {
    if (depth > 8 || cell === null || typeof cell !== 'object') return
    if (canonicalSpecType(cell.type) === 'badge') target.add('badge')
    scanFormulas(cell, target, depth)
  }
  const scan = (node, target, depth = 0) => {
    if (depth > 8 || node === null || typeof node !== 'object') return
    const specType = canonicalSpecType(node.type)
    if (specType !== undefined) target.add(specType)
    if (Object.hasOwn(node, '=')) target.add('formula')
    const isContainer = specType !== undefined && LAYOUT_TYPES.has(specType)
    for (const [key, val] of Object.entries(node)) {
      if (val === null || typeof val !== 'object') continue
      if (isContainer && key === 'children') {
        const unwrapped = unwrapItemWrapper(val)
        if (Array.isArray(unwrapped)) for (const item of unwrapped) scan(item, target, depth + 1)
        else scan(unwrapped, target, depth + 1)
      } else if (specType === 'table' && key === 'rows') {
        const unwrapped = unwrapItemWrapper(val)
        const rows = Array.isArray(unwrapped) ? unwrapped : [unwrapped]
        for (const row of rows) {
          if (Array.isArray(row)) for (const cell of row) scanTableCell(cell, target, depth + 1)
          else if (row !== null && typeof row === 'object') {
            for (const cell of Object.values(row)) scanTableCell(cell, target, depth + 1)
          }
        }
      } else {
        scanFormulas(val, target, depth + 1)
      }
    }
  }
  if (objectView !== undefined) {
    scan(objectView, fromView)
  } else if (typeof rawView === 'string') {
    collectDslConstructors(rawView, fromView, { stripComments: true })
    if (existingView !== null && typeof existingView === 'object') scan(existingView, fromFallback)
  }

  // Prioritize: (1) exact failing node resolved from validator path, (2) non-layout
  // types explicitly named in the error, (3) layout types explicitly named in the error,
  // (4) non-layout leaf types from the attempted view/patch, (5) layout containers
  // from the attempted view/patch, (6) fallback types from prior revision if slots remain.
  const ordered = [
    ...fromPath,
    ...[...fromError].filter(t => !fromPath.has(t) && !LAYOUT_TYPES.has(t)),
    ...[...fromError].filter(t => !fromPath.has(t) && LAYOUT_TYPES.has(t)),
    ...[...fromView].filter(t => !fromPath.has(t) && !fromError.has(t) && !LAYOUT_TYPES.has(t)),
    ...[...fromView].filter(t => !fromPath.has(t) && !fromError.has(t) && LAYOUT_TYPES.has(t)),
    ...[...fromFallback].filter(t => !fromPath.has(t) && !fromError.has(t) && !fromView.has(t) && !LAYOUT_TYPES.has(t)),
    ...[...fromFallback].filter(t => !fromPath.has(t) && !fromError.has(t) && !fromView.has(t) && LAYOUT_TYPES.has(t)),
  ]
  return ordered.slice(0, 4)
}

const NON_SCHEMA_ERROR_RE = /\b(?:the limit is \d+|cannot be an id|too deep|too many)\b/i

export function deepViewErrorHint(errorMessage, rawView, existingView) {
  const base = String(errorMessage ?? 'Invalid view.')
  if (NON_SCHEMA_ERROR_RE.test(base)) return base
  const types = collectMentionedTypes(rawView, base, existingView)
  if (types.length === 0) return base
  const specs = types.map(name => `- ${DEEP_VIEW_COMPONENT_SPECS[name]}`).join('\n')
  return `${base}\n\nComponent spec reference:\n${specs}`
}

export const showViewParameters = {
  title: { type: 'string', description: 'Optional short heading above the view' },
  view: {
    oneOf: [
      { type: 'object', additionalProperties: true, description: 'Component { type, ...props } following Deep View.' },
      { type: 'string', description: 'deepui-lang lines (root = Stack([...]), one statement per line); with view_id, only changed statements.' },
    ],
    required: true,
    description: 'Deep View JSON { type, ...props } or deepui-lang string (<=8 KB). Layout: stack/row ({ children, let?, label? }, 1-16), tabs ({ children: [stack|row with label] }, 2-8). Display: text ({ text, tone?: "muted" }), callout ({ text, tone? }), badge ({ text, tone? }), metric ({ label, value, unit?, delta?, trend? }), progress ({ percent|(value,max)|segments }), table ({ columns: [{ key, label }], rows }), chart ({ kind?, categories, series: [{ name?, values }] } or scatter { data, xKey, yKey }), steps ({ items: [{ label, status? }] }), sources ({ items: [{ label, url }] }), image ({ src, alt }), html ({ html, summary }). Interactive/diagrams: flow ({ nodes, edges? }), math ({ mathPoints, curves? }), map ({ locations, routes? }), slider ({ min, max, value }), number ({ value, min?, max? }), choice ({ options }), toggle ({ value? }), input ({ label }), formulas ({ "=": "expr" }). Answer controls (end turn): options ({ options }), confirm, form ({ fields }), submit.',
  },
  await_reply: { type: 'boolean', description: 'Wait for submission; answer controls always wait, display-only views cannot.' },
  view_id: { type: 'string', description: 'Existing viewId to patch in place (deepui-lang); omit for a new card.' },
  base_revision: { type: 'integer', description: 'Positive revision being replaced; required with view_id.' },
}

export function showViewDescription({ where = 'the chat', placement = 'Text before/after the call shows around it.' } = {}) {
  return `Render an interactive or visual view in ${where} (charts, metrics, tables, flows, math, maps, calculators, or choices/confirmations/forms). ${placement} Accepts JSON or deepui-lang (plus view_id/base_revision patches; for display-only Markdown panels you may also emit a \`\`\`deepui or \`\`\`deepui-html fence). Never invent data or collect secrets. Answer controls end your turn. Keep view under 8 KB.`
}
