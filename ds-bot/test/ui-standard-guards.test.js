// Executable guards for prose rules previously living only in docs/design/ui-standard.md
// and .agents/skills/ui-interaction-audit/SKILL.md.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { parseModule, unwrapExpr, walkAst } from '../scripts/lib/acorn.mjs'
import { analyze, staticStrings } from '../scripts/lib/ast-facts.mjs'
import { SHELL_CSS } from '../src/client/styles.js'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')

const UI_SCAN_ROOTS = [
  { prefix: 'ds-bot/src/client', dir: join(PLUGIN, 'src', 'client'), exts: ['.js'] },
  { prefix: 'app/ui/src', dir: join(REPO, 'app', 'ui', 'src'), exts: ['.js', '.css'] },
]

// Frozen baseline of legacy off-scale font-weights (outside 400/500/600/normal/inherit).
// Ratchet-down only: introducing a new off-scale weight (e.g. 700, 800, bold, 450, 650) fails CI.
const LEGACY_OFF_SCALE_WEIGHTS = Object.freeze({
  'app/ui/src/app.css': { '650': 4, '700': 2 },
  'app/ui/src/message-parity.css': { '450': 1 },
  'ds-bot/src/client/model-menu.js': { '450': 2 },
  'ds-bot/src/client/side-app-styles.js': { '540': 1 },
  'ds-bot/src/client/styles.js': { '450': 5, '650': 3 },
})
const ALLOWED_WEIGHTS = new Set(['400', '500', '600', 'normal', 'inherit'])

export function findShortHoverDelays(file, source) {
  const hits = []
  const lines = source.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    if (!/\b(?:onMouseEnter|onPointerEnter)\b/.test(lines[i])) continue
    const block = lines.slice(i, i + 8).join(' ')
    const m = /setTimeout\s*\([^,]+,\s*(\d+)\s*\)/.exec(block)
    if (m && Number(m[1]) > 0 && Number(m[1]) < 250) {
      hits.push(`${file}:${i + 1} hardcoded ${m[1]}ms hover timeout (use HOVER_TIMING / useHoverIntent / HoverTip)`)
    }
  }
  return hits
}

export function findOffScaleFontWeights(file, source) {
  const counts = {}
  for (const m of source.matchAll(/font-weight\s*:\s*([a-z0-9]+)/gi)) {
    const val = m[1].toLowerCase()
    if (ALLOWED_WEIGHTS.has(val) || val === 'var') continue
    counts[val] = (counts[val] ?? 0) + 1
  }
  return counts
}

test('the icon files keep the canonical 20x20 viewBox and zero hardcoded hex/rgb colors', () => {
  const iconsSource = ['icons.js', 'icons-more.js', 'line-icon.js'].map(name => readFileSync(join(PLUGIN, 'src', 'client', name), 'utf8')).join('\n')
  const viewBoxes = [...iconsSource.matchAll(/viewBox\s*[:=]\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  assert.ok(viewBoxes.length > 0, 'expected SVG viewBox definitions in the icon files')
  assert.deepEqual([...new Set(viewBoxes)], ['0 0 20 20'])
  assert.deepEqual([...iconsSource.matchAll(/#[0-9a-f]{3,8}\b|\brgba?\(/gi)].map(m => m[0]), [])
})

test('client and desktop UI never hardcode short (<250ms) hover timeouts on enter handlers', () => {
  const violations = []
  for (const root of UI_SCAN_ROOTS) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!rel.endsWith('.js') || rel.startsWith('locales/')) continue
      const text = readFileSync(join(root.dir, rel), 'utf8')
      violations.push(...findShortHoverDelays(`${root.prefix}/${rel}`, text))
    }
  }
  assert.deepEqual(violations, [])

  // Negative self-check: detector catches hardcoded short hover timeout.
  const synthetic = 'const el = h("div", { onMouseEnter: () => { timer = setTimeout(() => setOpen(true), 120) } })'
  assert.equal(findShortHoverDelays('synthetic.js', synthetic).length, 1)
})

test('CJK typography rules exempt code blocks from text-autospace/text-spacing-trim and prevent button wrapping', () => {
  assert.match(SHELL_CSS, /text-autospace:\s*normal/)
  assert.match(SHELL_CSS, /:is\(pre,code,kbd,samp\)[^}]*text-autospace:\s*no-autospace;\s*text-spacing-trim:\s*space-all/)
  assert.match(SHELL_CSS, /:is\(\.bt-mini,\.bt-q-submit,\.bt-q-btn,\.bt-ov-link,\.bt-more\)\{white-space:\s*nowrap\}/)
})

test('icon hover micro-motions stay gated by hover + reduced-motion + data-bt-effects and exclude dense bars/menus', () => {
  const hoverBlock = /@media \(hover:hover\) and \(prefers-reduced-motion:no-preference\)\{([\s\S]*?)\r?\n\}/.exec(SHELL_CSS)
  assert.ok(hoverBlock, 'expected gated hover micro-motion media block in SHELL_CSS')
  const body = hoverBlock[1]
  assert.match(body, /body:not\(\[data-bt-effects=reduced\]\):not\(\[data-bt-effects=off\]\)/)
  assert.match(body, /:not\(\[data-spinning\]\):hover \.bt-ico-reset/)
  for (const forbidden of ['.bt-tools', '.bt-menu', '.bt-account-menu']) {
    assert.equal(body.includes(forbidden), false, `icon micro-motion must never target dense bar/menu ${forbidden}`)
  }
})

test('circular status dots and badges declare corner-shape: round against DSH superellipse', () => {
  const dotFiles = [
    join(PLUGIN, 'src', 'client', 'ui', 'deep-view.js'),
    join(PLUGIN, 'src', 'client', 'ui', 'island.js'),
    join(PLUGIN, 'src', 'client', 'feedback.js'),
  ]
  for (const file of dotFiles) {
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(/\.[\w-]*dot[\w-]*[^{]*\{([^}]+)\}/g)) {
      if (/border-radius:\s*50%/.test(m[1])) {
        assert.match(m[1], /corner-shape:\s*round/, `${file}: circular dot rule must declare corner-shape:round`)
      }
    }
  }
})

test('font-weight scale (400/500/600) enforces a true bidirectional ratchet against frozen legacy counts', () => {
  const regressions = []
  const staleBaselines = []
  const observedByFile = new Map()
  for (const root of UI_SCAN_ROOTS) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!root.exts.some(ext => rel.endsWith(ext)) || rel.startsWith('locales/')) continue
      const file = `${root.prefix}/${rel}`
      const counts = findOffScaleFontWeights(file, readFileSync(join(root.dir, rel), 'utf8'))
      observedByFile.set(file, counts)
      const allowed = LEGACY_OFF_SCALE_WEIGHTS[file] ?? {}
      for (const [weight, count] of Object.entries(counts)) {
        const cap = allowed[weight] ?? 0
        if (count > cap) regressions.push(`${file}: font-weight:${weight} count ${count} > frozen cap ${cap}`)
      }
    }
  }
  for (const [file, weights] of Object.entries(LEGACY_OFF_SCALE_WEIGHTS)) {
    const counts = observedByFile.get(file) ?? {}
    for (const [weight, cap] of Object.entries(weights)) {
      const actual = counts[weight] ?? 0
      if (actual < cap) {
        staleBaselines.push(`${file}: font-weight:${weight} dropped from ${cap} to ${actual}; lower LEGACY_OFF_SCALE_WEIGHTS`)
      }
    }
  }
  assert.deepEqual(regressions, [])
  assert.deepEqual(staleBaselines, [])
  assert.deepEqual(findOffScaleFontWeights('x.css', '.a{font-weight:700;font-weight:600}'), { '700': 1 })
})

test('global modals and settings surfaces stay wrapped in OverlayBoundary in plugin and desktop shells', () => {
  for (const rel of ['ds-bot/src/client/overlays.js', 'app/ui/src/overlays-lazy.js']) {
    const abs = join(REPO, rel)
    if (!existsSync(abs)) continue
    const text = readFileSync(abs, 'utf8')
    assert.match(text, /import \{ OverlayBoundary \} from/, `${rel} must import OverlayBoundary`)
    for (const surface of ['settings', 'menu', 'palette', 'releaseNotesOpen']) {
      const re = new RegExp(`${surface}\\s*\\?\\s*h\\(OverlayBoundary\\b`)
      assert.match(text, re, `${rel}: ${surface} overlay must be wrapped in OverlayBoundary`)
    }
  }
})

const CREATE_ELEMENT_NAMES = new Set(['h', 'createElement', 'jsx', 'jsxs'])

function propKeyName(prop, resolveIdent) {
  if (!prop || prop.type !== 'Property') return null
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name
  const keys = staticStrings(prop.key, resolveIdent)
  return keys && keys.size === 1 ? [...keys][0] : null
}

function staticNumber(node, numberBindings = new Map(), depth = 0) {
  if (!node || depth > 8) return null
  const n = unwrapExpr(node)
  if (!n) return null
  if (n.type === 'Literal' && typeof n.value === 'number' && Number.isFinite(n.value)) return n.value
  if (n.type === 'Identifier') return numberBindings.get(n.name) ?? null
  if (n.type === 'UnaryExpression' && (n.operator === '-' || n.operator === '+')) {
    const v = staticNumber(n.argument, numberBindings, depth + 1)
    if (v === null) return null
    return n.operator === '-' ? -v : v
  }
  if (n.type === 'BinaryExpression' && (n.operator === '+' || n.operator === '-' || n.operator === '*')) {
    const a = staticNumber(n.left, numberBindings, depth + 1)
    const b = staticNumber(n.right, numberBindings, depth + 1)
    if (a === null || b === null) return null
    if (n.operator === '+') return a + b
    if (n.operator === '-') return a - b
    return a * b
  }
  return null
}

function memberPropName(node, resolveIdent) {
  const n = unwrapExpr(node)
  if (!n || n.type !== 'MemberExpression') return null
  if (!n.computed && n.property.type === 'Identifier') return n.property.name
  const vals = staticStrings(n.property, resolveIdent)
  return vals && vals.size === 1 ? [...vals][0] : null
}

export function findBareNumericEscapePriority(file, source) {
  let ast
  try {
    ast = parseModule(source, file)
  } catch {
    const hits = []
    for (const m of source.matchAll(/\bescapePriority\s*=\s*\{\s*(-?\d+)\s*\}/g)) {
      hits.push(`${file}: bare numeric escapePriority:${m[1]} (use ESCAPE_PRIORITY.* constant)`)
    }
    return hits
  }
  const stringBindings = new Map()
  const numberBindings = new Map()
  const resolveIdent = name => stringBindings.get(name) ?? null
  for (let pass = 0; pass < 2; pass += 1) {
    walkAst(ast, (node) => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        const strs = staticStrings(node.init, resolveIdent)
        if (strs) stringBindings.set(node.id.name, strs)
        const num = staticNumber(node.init, numberBindings)
        if (num !== null) numberBindings.set(node.id.name, num)
      }
      return undefined
    })
  }
  const hits = []
  walkAst(ast, (node) => {
    if (node.type !== 'Property' || propKeyName(node, resolveIdent) !== 'escapePriority') return undefined
    const num = staticNumber(node.value, numberBindings)
    if (num !== null) hits.push(`${file}: bare numeric escapePriority:${num} (use ESCAPE_PRIORITY.* constant)`)
    return undefined
  })
  return hits
}

function extractPropsFromNode(propsNode, key, resolveIdent, objectBindings, seen = new Set()) {
  const n = unwrapExpr(propsNode)
  const values = new Set()
  let present = false
  let unknown = false
  const visit = (node) => {
    const cur = unwrapExpr(node)
    if (!cur) return
    if (cur.type === 'Identifier') {
      if (seen.has(cur.name)) { unknown = true; return }
      const bound = objectBindings.get(cur.name)
      if (!bound || bound.length === 0) { unknown = true; return }
      seen.add(cur.name)
      for (const expr of bound) visit(expr)
      seen.delete(cur.name)
      return
    }
    if (cur.type === 'ConditionalExpression') {
      visit(cur.consequent)
      visit(cur.alternate)
      return
    }
    if (cur.type === 'LogicalExpression') {
      if (cur.operator === '&&') visit(cur.right)
      else { visit(cur.left); visit(cur.right) }
      return
    }
    if (cur.type !== 'ObjectExpression') { unknown = true; return }
    for (const prop of cur.properties) {
      if (prop.type === 'SpreadElement') { visit(prop.argument); continue }
      if (propKeyName(prop, resolveIdent) !== key) continue
      present = true
      const vals = staticStrings(prop.value, resolveIdent)
      if (vals) for (const v of vals) values.add(v)
      else unknown = true
    }
  }
  visit(n)
  return { values: [...values], present, unknown }
}

export function findUnlayeredAlertDialogs(file, source) {
  const facts = analyze(file, source)
  let ast = null
  try {
    ast = parseModule(source, file)
  } catch {
    // JSX fallback: inspect JSX <Dialog ... /> tags directly via ast-facts + variant regex.
    const hits = []
    for (const m of source.matchAll(/<([A-Za-z][\w.]*)\b([^<>]*?)\/?>/g)) {
      const [, tag, attrs] = m
      if (tag !== 'Dialog' && !tag.endsWith('.Dialog')) continue
      const readAttr = (k) => {
        const out = []
        const re = new RegExp(`\\b${k}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:'([^']*)'|"([^"]*)")\\s*\\})`, 'g')
        for (const am of attrs.matchAll(re)) out.push(am[1] ?? am[2] ?? am[3] ?? am[4])
        return out
      }
      if (!readAttr('role').includes('alertdialog')) continue
      const variants = readAttr('variant')
      const layers = readAttr('layer')
      const safeVariant = variants.length > 0 && variants.every(v => v === 'inline' || v === 'confirm')
      const safeLayer = layers.length > 0 && layers.every(v => v === 'ALERT')
      if (!safeVariant && !safeLayer) {
        hits.push(`${file}: modal alertdialog must use variant:'confirm' or explicit layer:'ALERT'`)
      }
    }
    return hits
  }

  const resolveIdent = name => facts.stringBindings?.get(name) ?? null
  const importByLocal = facts.importByLocal ?? new Map()
  const originBindings = facts.originBindings ?? new Map()
  const objectBindings = new Map()

  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      const list = objectBindings.get(node.id.name) ?? []
      list.push(node.init)
      objectBindings.set(node.id.name, list)
    } else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
      const list = objectBindings.get(node.left.name) ?? []
      list.push(node.right)
      objectBindings.set(node.left.name, list)
    }
    return undefined
  })

  const isCreateElementCallee = (callee) => {
    if (!callee) return false
    if (callee.type === 'Identifier') {
      if (CREATE_ELEMENT_NAMES.has(callee.name)) return true
      const imp = importByLocal.get(callee.name)
      if (imp && CREATE_ELEMENT_NAMES.has(imp.imported)) return true
      for (const o of originBindings.get(callee.name) ?? []) {
        if (CREATE_ELEMENT_NAMES.has(o)) return true
      }
    }
    if (callee.type === 'MemberExpression') {
      const prop = memberPropName(callee, resolveIdent)
      if (prop === 'createElement' || prop === 'jsx' || prop === 'jsxs') return true
    }
    return false
  }

  const isDialogTarget = (typeNode) => {
    const n = unwrapExpr(typeNode)
    if (!n) return false
    if (n.type === 'Identifier') {
      if (n.name === 'Dialog') return true
      const imp = importByLocal.get(n.name)
      if (imp?.imported === 'Dialog') return true
      if (originBindings.get(n.name)?.has('Dialog')) return true
    }
    if (n.type === 'MemberExpression' && memberPropName(n, resolveIdent) === 'Dialog') return true
    if (n.type === 'ConditionalExpression') return isDialogTarget(n.consequent) || isDialogTarget(n.alternate)
    if (n.type === 'LogicalExpression') return isDialogTarget(n.left) || isDialogTarget(n.right)
    return false
  }

  const hits = []
  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression' || node.arguments.length < 2) return undefined
    const callee = unwrapExpr(node.callee)
    if (!isCreateElementCallee(callee)) return undefined
    if (!isDialogTarget(node.arguments[0])) return undefined
    const propsNode = node.arguments[1]
    const role = extractPropsFromNode(propsNode, 'role', resolveIdent, objectBindings)
    if (!role.values.includes('alertdialog')) return undefined
    const variant = extractPropsFromNode(propsNode, 'variant', resolveIdent, objectBindings)
    const layer = extractPropsFromNode(propsNode, 'layer', resolveIdent, objectBindings)
    const safeVariant = variant.present && !variant.unknown && variant.values.length > 0
      && variant.values.every(v => v === 'inline' || v === 'confirm')
    const safeLayer = layer.present && !layer.unknown && layer.values.length > 0
      && layer.values.every(v => v === 'ALERT')
    if (!safeVariant && !safeLayer) {
      hits.push(`${file}: modal alertdialog must use variant:'confirm' or explicit layer:'ALERT'`)
    }
    return undefined
  })
  return hits
}

test('Dialog callers use named ESCAPE_PRIORITY constants and layer modal alertdialogs above settings', () => {
  const barePriority = []
  const unlayeredAlerts = []
  for (const root of UI_SCAN_ROOTS) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!rel.endsWith('.js') || rel.startsWith('locales/')) continue
      const file = `${root.prefix}/${rel}`
      const text = readFileSync(join(root.dir, rel), 'utf8')
      barePriority.push(...findBareNumericEscapePriority(file, text))
      unlayeredAlerts.push(...findUnlayeredAlertDialogs(file, text))
    }
  }
  assert.deepEqual(barePriority, [])
  assert.deepEqual(unlayeredAlerts, [])

  // Negative & positive self-checks covering direct, aliased, indirect, spread, computed-key, and JSX shapes.
  assert.equal(findBareNumericEscapePriority('x.js', 'h(Dialog, { escapePriority: 40 })').length, 1)
  assert.equal(findBareNumericEscapePriority('x.js', "h(Dialog, { ['escapePriority']: 30 + 10 })").length, 1)
  assert.equal(findBareNumericEscapePriority('x.js', 'const P = 40; h(Dialog, { escapePriority: P })').length, 1)
  assert.equal(findBareNumericEscapePriority('x.js', '// escapePriority: 40\nh(Dialog, { escapePriority: ESCAPE_PRIORITY.ALERT })').length, 0)

  assert.equal(findUnlayeredAlertDialogs('x.js', "h(Dialog, { variant: 'modal', dataAttrs: { 'data-x': '1' }, role: 'alertdialog', title: 'Reset?' })").length, 1)
  assert.equal(findUnlayeredAlertDialogs('x.js', "const ALERT_PROPS = { role: 'alertdialog', variant: 'modal', title: 'Reset?' }; h(Dialog, ALERT_PROPS)").length, 1)
  assert.equal(findUnlayeredAlertDialogs('x.js', "const base = { role: 'alertdialog' }; h(Dialog, { ...base, title: 'Reset?' })").length, 1)
  assert.equal(findUnlayeredAlertDialogs('x.js', "const D = Dialog; const el = h; el(D, { ['role']: 'alertdialog' })").length, 1)
  assert.equal(findUnlayeredAlertDialogs('x.js', "import { Dialog as D } from './ui/dialog.js'; jsx(D, { role: 'alertdialog' })").length, 1)
  assert.equal(findUnlayeredAlertDialogs('x.js', 'const x = <Dialog role="alertdialog" variant="modal" />').length, 1)
  assert.equal(findUnlayeredAlertDialogs('x.js', "const p = { role: 'alertdialog', layer: 'ALERT' }; h(Dialog, p)").length, 0)
  assert.equal(findUnlayeredAlertDialogs('x.js', "h(Dialog, { variant: 'confirm', title: 'Reset?' })").length, 0)
  assert.equal(findUnlayeredAlertDialogs('x.js', "h(Dialog, { variant: 'inline', role: 'alertdialog' })").length, 0)
  assert.equal(findUnlayeredAlertDialogs('x.js', 'const x = <Dialog role="alertdialog" layer="ALERT" />').length, 0)
})

// Text is set in whole pixels (docs/design/ui-standard.md). Sizes under 10px are count badges.
test('font sizes are whole pixels', () => {
  const hits = []
  for (const { prefix, dir, exts } of UI_SCAN_ROOTS) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir, { recursive: true })) {
      if (!exts.some(ext => name.endsWith(ext))) continue
      const lines = readFileSync(join(dir, name), 'utf8').split(/\r?\n/)
      lines.forEach((line, i) => {
        if (/\bfont(?:-size)?\s*:[^;{}'"`]*?(?<![\d./])[1-9]\d+\.\d+px/.test(line)) hits.push(`${prefix}/${name.replaceAll('\\', '/')}:${i + 1}`)
      })
    }
  }
  assert.deepEqual(hits, [])
})
