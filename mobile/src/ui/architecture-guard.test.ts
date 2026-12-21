import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'

// Mobile architecture contract, enforced fail-closed on the real TypeScript TSX AST:
//
// 1. Sealed composer & chat zones:
//    - Direct children of KeyboardAvoidingView in Chat.tsx are allowlisted per zone
//      (`before`, `middle`, `after`). Non-JSX expressions fail closed (only `{header}`
//      is allowed in `before`).
//    - Inside the `@list` View: allowlisted children only (no absolute-positioned docks
//      tucked inside the list container).
//    - ActionRow must be self-closing / empty (cannot smuggle child cards or strips).
//    - Composer root wraps a single card View whose direct children are allowlisted
//      (`View` / `ScrollView` only — no injected banner/dock components).
// 2. Single card carrier (`DeepViewCard`):
//    - `dock.tsx` is deleted; no `*Dock`, `*Strip`, or `*Banner` components anywhere
//      under `mobile/src/screens/` or `mobile/src/ui/`.
//    - No `bare` or `raw` escape props/parameters/fields anywhere in chat screens.
//    - No private card shell styles — detected BOTH by banned name AND structurally
//      (`borderRadius` + `borderWidth` + `padding*` on non-allowlisted styles).
//    - No sub-44px action button heights (`minHeight < 44`, or `height` in 24..43 on
//      button/action/pressable styles) outside the composer's 36px icon buttons.
// 3. Streaming seam:
//    - `ListHeaderComponent` on `FlatList` must be inline JSX (no variable/call escape
//      hatch) and must never contain `Streaming` or `StreamingRow`.
// 4. Secret safety:
//    - `SecretBody` resolves import aliases (`ImportSpecifier.propertyName`) and never
//      calls `usePersistentState` / `drafts.set`, never builds `secret:${...}` draft
//      keys, and always registers with `useSensitiveWipe`.
//    - `Allow a secret` translation must never say `填写密钥`.
//
// Every single rule is implemented as a pure AST checker function invoked by both the
// real-codebase tests and the negative self-tests (covering 15+ adversarial bypasses).

const mobileSrc = fileURLToPath(new URL('..', import.meta.url))
const screensRoot = fileURLToPath(new URL('../screens', import.meta.url))
const uiRoot = fileURLToPath(new URL('.', import.meta.url))
const chatScreen = fileURLToPath(new URL('../screens/Chat.tsx', import.meta.url))
const composerFile = fileURLToPath(new URL('../screens/chat/composer.tsx', import.meta.url))
const chatDir = fileURLToPath(new URL('../screens/chat', import.meta.url))
const i18nFile = fileURLToPath(new URL('./i18n.ts', import.meta.url))

function ast(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

function astOfText(text: string, name = 'synthetic.tsx'): ts.SourceFile {
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) { walkSourceFiles(full, out); continue }
    if ((entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.test.tsx')) {
      out.push(full)
    }
  }
  return out
}

// ---- AST helpers -------------------------------------------------------------

type JsxNode = ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment

function isJsx(node: ts.Node): node is JsxNode {
  return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)
}

function tagOf(node: JsxNode): string {
  if (ts.isJsxFragment(node)) return ''
  const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName
  return tag.getText(node.getSourceFile())
}

function openingOf(node: JsxNode): ts.JsxOpeningLikeElement | undefined {
  if (ts.isJsxFragment(node)) return undefined
  return ts.isJsxElement(node) ? node.openingElement : node
}

function childrenOf(node: JsxNode): ts.Node[] {
  if (ts.isJsxSelfClosingElement(node)) return []
  return [...(node.children ?? [])]
}

function attributeOf(element: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  for (const prop of element.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.getText() === name) return prop
  }
  return undefined
}

function collectJsx(node: ts.Node, into: JsxNode[] = []): JsxNode[] {
  if (isJsx(node)) into.push(node)
  node.forEachChild(child => { collectJsx(child, into) })
  return into
}

function isNullishLiteral(node: ts.Node): boolean {
  return node.kind === ts.SyntaxKind.NullKeyword
    || node.kind === ts.SyntaxKind.FalseKeyword
    || node.kind === ts.SyntaxKind.TrueKeyword
    || (ts.isIdentifier(node) && node.text === 'undefined')
}

function unwrapParens(node: ts.Node): ts.Node {
  let cur = node
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression
  return cur
}

type ExpandedChild =
  | { kind: 'jsx'; node: JsxNode; tag: string }
  | { kind: 'expr'; text: string }

// Fail-closed JSX child expansion: unwraps fragments, ternaries, and logical
// `&&` / `||` / `??`, and surfaces ANY non-JSX expression (`{banner}`, `{renderStrip()}`)
// as `{ kind: 'expr', text }` instead of silently dropping it.
function expandChildrenFailClosed(nodes: readonly ts.Node[], source: ts.SourceFile): ExpandedChild[] {
  const out: ExpandedChild[] = []
  const walk = (raw: ts.Node) => {
    const node = unwrapParens(raw)
    if (ts.isJsxText(node)) {
      if (node.getText(source).trim() !== '') out.push({ kind: 'expr', text: `text:${node.getText(source).trim()}` })
      return
    }
    if (isJsx(node)) {
      if (ts.isJsxFragment(node)) node.children.forEach(walk)
      else out.push({ kind: 'jsx', node, tag: tagOf(node) })
      return
    }
    if (ts.isJsxExpression(node)) {
      if (node.expression === undefined) return
      walk(node.expression)
      return
    }
    if (isNullishLiteral(node)) return
    if (ts.isConditionalExpression(node)) {
      walk(node.whenTrue)
      walk(node.whenFalse)
      return
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        walk(node.right)
        return
      }
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        walk(node.left)
        walk(node.right)
        return
      }
    }
    out.push({ kind: 'expr', text: node.getText(source) })
  }
  nodes.forEach(walk)
  return out
}

function propertyNameOf(prop: ts.ObjectLiteralElementLike, source: ts.SourceFile): string | null {
  if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return null
  if (ts.isIdentifier(prop.name)) return prop.name.text
  if (ts.isStringLiteral(prop.name)) return prop.name.text
  return prop.name.getText(source)
}

function numericLiteralOf(node: ts.Expression): number | null {
  const n = unwrapParens(node)
  if (ts.isNumericLiteral(n)) return Number(n.text)
  if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(n.operand)) {
    return -Number(n.operand.text)
  }
  return null
}

// ---- Rule 1: Sealed Chat & Composer Zones (pure AST checkers) ----------------

const ALLOWED_BEFORE_EXPR = new Set(['header'])
const ALLOWED_LIST_CHILDREN = new Set(['FlatList', 'ActivityIndicator', 'Text', 'Pressable', 'ChatAlertToast', 'EmptyChat'])
const ALLOWED_AFTER_TAGS = new Set(['Actions', 'Modal', 'PhotoViewer'])

export function checkChatZones(source: ts.SourceFile): string[] {
  const errors: string[] = []
  const roots = collectJsx(source).filter(node => tagOf(node) === 'KeyboardAvoidingView')
  if (roots.length !== 1) return [`Chat.tsx must render exactly one KeyboardAvoidingView, found ${roots.length}`]
  const expanded = expandChildrenFailClosed(childrenOf(roots[0]), source)
  const labels = expanded.map(entry => {
    if (entry.kind === 'expr') return `@expr:${entry.text}`
    if (entry.tag === 'View') {
      const opening = openingOf(entry.node)
      const style = opening !== undefined ? attributeOf(opening, 'style') : undefined
      if (style !== undefined && style.getText(source).includes('styles.list')) return '@list'
    }
    return entry.tag
  })
  const listIndices = labels.map((l, i) => (l === '@list' ? i : -1)).filter(i => i >= 0)
  const composerIndices = labels.map((l, i) => (l === 'Composer' ? i : -1)).filter(i => i >= 0)
  if (listIndices.length !== 1) errors.push(`expected exactly one @list View, found ${listIndices.length}`)
  if (composerIndices.length !== 1) errors.push(`expected exactly one Composer, found ${composerIndices.length}`)
  if (listIndices.length !== 1 || composerIndices.length !== 1) return errors
  const listAt = listIndices[0]
  const composerAt = composerIndices[0]
  if (composerAt <= listAt) errors.push('Composer must follow @list View')

  const before = labels.slice(0, listAt)
  const middle = labels.slice(listAt + 1, composerAt)
  const after = labels.slice(composerAt + 1)

  for (const item of before) {
    if (item.startsWith('@expr:')) {
      const expr = item.slice(6)
      if (!ALLOWED_BEFORE_EXPR.has(expr)) errors.push(`forbidden non-JSX expression before list: {${expr}}`)
    } else if (item !== 'GoalBar') {
      errors.push(`forbidden element before list: ${item}`)
    }
  }

  let actionRows = 0
  for (let i = listAt + 1; i < composerAt; i += 1) {
    const entry = expanded[i]
    if (entry.kind === 'expr') {
      errors.push(`forbidden non-JSX expression above composer: {${entry.text}}`)
      continue
    }
    if (entry.tag !== 'ActionRow') {
      errors.push(`forbidden element above composer: ${entry.tag}`)
      continue
    }
    actionRows += 1
    // ActionRow must be self-closing or have zero children so it cannot smuggle docks/banners.
    if (ts.isJsxElement(entry.node) && expandChildrenFailClosed(entry.node.children, source).length > 0) {
      errors.push('ActionRow must be self-closing with no children')
    }
  }
  if (actionRows > 1) errors.push(`at most one ActionRow above composer, found ${actionRows}`)

  for (const item of after) {
    if (item.startsWith('@expr:')) errors.push(`forbidden non-JSX expression after composer: {${item.slice(6)}}`)
    else if (!ALLOWED_AFTER_TAGS.has(item)) errors.push(`forbidden element after composer: ${item}`)
  }

  // Inspect inside the @list View so nothing can tuck an absolute-positioned dock next to the composer.
  const listEntry = expanded[listAt]
  if (listEntry.kind === 'jsx') {
    for (const child of expandChildrenFailClosed(childrenOf(listEntry.node), source)) {
      if (child.kind === 'expr') {
        errors.push(`forbidden non-JSX expression inside @list View: {${child.text}}`)
      } else if (child.tag === 'View') {
        // A plain inline empty/error wrapper View inside @list may only contain Text nodes
        // and must never carry absolute positioning (blocking tucked-in absolute docks).
        const opening = openingOf(child.node)
        const styleText = opening !== undefined ? (attributeOf(opening, 'style')?.getText(source) ?? '') : ''
        if (/position:\s*['"]absolute['"]/.test(styleText)) {
          errors.push('forbidden absolute-positioned View inside @list View')
        }
        for (const grand of expandChildrenFailClosed(childrenOf(child.node), source)) {
          if (grand.kind === 'expr' || grand.tag !== 'Text') {
            errors.push(`forbidden nested child inside @list View: ${grand.kind === 'expr' ? `{${grand.text}}` : grand.tag}`)
          }
        }
      } else if (child.tag === 'Pressable') {
        for (const grand of expandChildrenFailClosed(childrenOf(child.node), source)) {
          if (grand.kind === 'expr' || (grand.tag !== 'Text' && grand.tag !== 'ArrowDownIcon')) {
            errors.push(`forbidden nested child inside @list Pressable: ${grand.kind === 'expr' ? `{${grand.text}}` : grand.tag}`)
          }
        }
      } else if (!ALLOWED_LIST_CHILDREN.has(child.tag)) {
        errors.push(`forbidden element inside @list View: ${child.tag}`)
      }
    }
  }
  return errors
}

const ALLOWED_COMPOSER_CARD_CHILDREN = new Set(['View', 'ScrollView'])

export function checkComposerCard(source: ts.SourceFile): string[] {
  const errors: string[] = []
  const roots = collectJsx(source).filter(node => tagOf(node) === 'View').filter(node => {
    const opening = openingOf(node)
    const style = opening !== undefined ? attributeOf(opening, 'style') : undefined
    return style !== undefined && style.getText(source).includes('marginBottom: bottom')
  })
  if (roots.length !== 1) return [`composer root View must exist exactly once, found ${roots.length}`]
  const outer = expandChildrenFailClosed(childrenOf(roots[0]), source)
  if (outer.length !== 1 || outer[0].kind !== 'jsx' || outer[0].tag !== 'View') {
    errors.push(`composer root must wrap exactly one card View, found: ${outer.map(e => (e.kind === 'expr' ? `{${e.text}}` : e.tag)).join(', ')}`)
    return errors
  }
  const card = outer[0].node
  for (const child of expandChildrenFailClosed(childrenOf(card), source)) {
    if (child.kind === 'expr') errors.push(`forbidden non-JSX expression inside composer card: {${child.text}}`)
    else if (!ALLOWED_COMPOSER_CARD_CHILDREN.has(child.tag)) errors.push(`forbidden component inside composer card: ${child.tag}`)
  }
  return errors
}

// ---- Rule 2: Single Card Carrier & Forbidden Styles/Props/Heights ------------

export function checkBareRaw(source: ts.SourceFile): string[] {
  const errors: string[] = []
  for (const node of collectJsx(source)) {
    const opening = openingOf(node)
    if (opening === undefined) continue
    for (const prop of opening.attributes.properties) {
      if (ts.isJsxAttribute(prop)) {
        const name = prop.name.getText(source)
        if (name === 'bare' || name === 'raw') errors.push(`JSX prop ${tagOf(node)}.${name}`)
      }
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isBindingElement(node)) {
      const name = (node.propertyName ?? node.name).getText(source)
      if (name === 'bare' || name === 'raw') errors.push(`destructured ${name}`)
    } else if (ts.isPropertySignature(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = node.name.getText(source)
      if (name === 'bare') errors.push(`property ${name}`)
      if (name === 'raw' && ts.isPropertyAssignment(node) && node.initializer.kind === ts.SyntaxKind.TrueKeyword) {
        errors.push('property raw:true')
      }
    }
    node.forEachChild(visit)
  }
  visit(source)
  return errors
}

const BANNED_SHELL_STYLE_NAMES = new Set(['settledCard', 'settledBadge', 'blocked', 'accordion', 'dock', 'jumpRow', 'jumpStrip'])
// Form controls and non-card chrome that legitimately combine borderRadius + borderWidth + padding*.
const ALLOWED_BORDERED_STYLES = new Set([
  'secretInput', 'segmentRow', 'optionRow', 'stepper',
  'readerClose', 'toLatestPill', 'alertToast', 'goal', 'tableBtn', 'imgFallback',
])

export function checkPrivateCardShells(source: ts.SourceFile, { allowBorderedNames = ALLOWED_BORDERED_STYLES }: { allowBorderedNames?: Set<string> } = {}): string[] {
  const errors: string[] = []
  const inspectStyleObj = (name: string, obj: ts.ObjectLiteralExpression) => {
    if (BANNED_SHELL_STYLE_NAMES.has(name)) {
      errors.push(`banned shell style "${name}"`)
      return
    }
    if (allowBorderedNames.has(name)) return
    const keys = new Set<string>()
    for (const prop of obj.properties) {
      const key = propertyNameOf(prop, source)
      if (key !== null) keys.add(key)
    }
    const hasRadius = keys.has('borderRadius')
    const hasBorder = keys.has('borderWidth')
    const hasHorizPad = keys.has('paddingHorizontal') || keys.has('paddingLeft') || keys.has('paddingRight')
    const hasVertPad = keys.has('paddingVertical') || keys.has('paddingTop') || keys.has('paddingBottom')
    const hasPadding = keys.has('padding') || (hasHorizPad && hasVertPad)
    if (hasRadius && hasBorder && hasPadding) {
      errors.push(`structural card shell style "${name}" (borderRadius + borderWidth + padding)`)
    }
  }
  const inspectInlineStyleExpr = (expr: ts.Expression) => {
    const inner = unwrapParens(expr)
    if (ts.isObjectLiteralExpression(inner)) {
      inspectStyleObj('<inline>', inner)
    } else if (ts.isArrayLiteralExpression(inner)) {
      for (const el of inner.elements) {
        if (ts.isExpression(el)) inspectInlineStyleExpr(el)
      }
    } else if (ts.isConditionalExpression(inner)) {
      inspectInlineStyleExpr(inner.whenTrue)
      inspectInlineStyleExpr(inner.whenFalse)
    } else if (ts.isBinaryExpression(inner)) {
      inspectInlineStyleExpr(inner.right)
    }
  }
  const visit = (node: ts.Node) => {
    // Flag `styles.<banned>` accesses.
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'styles') {
      if (BANNED_SHELL_STYLE_NAMES.has(node.name.text)) errors.push(`styles.${node.name.text}`)
    }
    // Inspect inline JSX `style={{ ... }}` / `style={[...]}` for private card shells.
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'style'
      && node.initializer !== undefined && ts.isJsxExpression(node.initializer)
      && node.initializer.expression !== undefined) {
      inspectInlineStyleExpr(node.initializer.expression)
    }
    // Inspect StyleSheet.create({ ... }) and top-level `const styles = { ... }`.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.getText(source) === 'StyleSheet.create'
      && node.arguments.length >= 1 && ts.isObjectLiteralExpression(node.arguments[0])) {
      for (const prop of node.arguments[0].properties) {
        if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) {
          const key = propertyNameOf(prop, source)
          if (key !== null) inspectStyleObj(key, prop.initializer)
        }
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'styles'
      && node.initializer !== undefined && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties) {
        if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) {
          const key = propertyNameOf(prop, source)
          if (key !== null) inspectStyleObj(key, prop.initializer)
        }
      }
    }
    node.forEachChild(visit)
  }
  visit(source)
  return errors
}

// Non-button layout elements that legitimately have fixed heights under 44px.
const ALLOWED_FIXED_HEIGHT_STYLES = new Set([
  'action', 'toLatest', 'toLatestPill', 'avatar', 'mark', 'tile', 'pickBadge', 'dot', 'track', 'knob',
  'bar', 'rule', 'divider', 'thumb', 'badge', 'pill', 'chip', 'icon', 'row',
])

export function checkSub44Heights(source: ts.SourceFile): string[] {
  const errors: string[] = []
  const visit = (node: ts.Node, styleEntryName = '') => {
    if (ts.isPropertyAssignment(node)) {
      const key = propertyNameOf(node, source)
      if (key !== null && ts.isObjectLiteralExpression(node.initializer)) {
        node.initializer.forEachChild(child => visit(child, key))
        return
      }
      if (key === 'minHeight') {
        const val = numericLiteralOf(node.initializer)
        if (val !== null && val > 0 && val < 44) {
          errors.push(`sub-44 minHeight:${val} in ${styleEntryName || 'inline style'}`)
        }
      } else if (key === 'height') {
        const val = numericLiteralOf(node.initializer)
        if (val !== null && val >= 24 && val < 44 && !ALLOWED_FIXED_HEIGHT_STYLES.has(styleEntryName)) {
          errors.push(`sub-44 height:${val} in ${styleEntryName || 'inline style'}`)
        }
      }
    }
    node.forEachChild(child => visit(child, styleEntryName))
  }
  visit(source)
  return errors
}

const FORBIDDEN_COMPONENT_NAME_RE = /(?:Dock|Strip|Banner)$/

export function checkNoStrayDockComponents(files: readonly { path: string; source: ts.SourceFile }[]): string[] {
  const errors: string[] = []
  for (const { path, source } of files) {
    const base = path.split(/[\\/]/).at(-1) ?? path
    if (/(?:^|[-_])(?:dock|strip|banner)\.tsx?$/i.test(base)) {
      errors.push(`forbidden file name: ${path}`)
    }
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name !== undefined && FORBIDDEN_COMPONENT_NAME_RE.test(node.name.text)) {
        errors.push(`${path}: forbidden component ${node.name.text}`)
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && FORBIDDEN_COMPONENT_NAME_RE.test(node.name.text)
        && node.initializer !== undefined && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer) || ts.isCallExpression(node.initializer))) {
        errors.push(`${path}: forbidden component ${node.name.text}`)
      }
      node.forEachChild(visit)
    }
    visit(source)
  }
  return errors
}

// ---- Rule 3: Streaming Seam & ListHeaderComponent ----------------------------

export function checkListHeader(source: ts.SourceFile): string[] {
  const errors: string[] = []
  for (const node of collectJsx(source)) {
    const opening = openingOf(node)
    if (opening === undefined || tagOf(node) !== 'FlatList') continue
    const header = attributeOf(opening, 'ListHeaderComponent')
    if (header === undefined) continue
    if (header.initializer === undefined || !ts.isJsxExpression(header.initializer) || header.initializer.expression === undefined) {
      errors.push('FlatList ListHeaderComponent must be an inline JSX expression')
      continue
    }
    const expr = unwrapParens(header.initializer.expression)
    if (!isJsx(expr)) {
      errors.push(`FlatList ListHeaderComponent must be inline JSX (no variable/call escape hatch): ${expr.getText(source)}`)
      continue
    }
    const tags = collectJsx(expr, []).map(tagOf)
    if (tags.includes('Streaming') || tags.includes('StreamingRow')) {
      errors.push(`Streaming component forbidden inside ListHeaderComponent: ${tags.join(', ')}`)
    }
    const checkHeaderSubtree = (jsxNode: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment) => {
      for (const child of expandChildrenFailClosed(childrenOf(jsxNode), source)) {
        if (child.kind === 'expr') {
          errors.push(`forbidden non-JSX expression inside ListHeaderComponent: {${child.text}}`)
        } else {
          if (child.tag === 'Streaming' || child.tag === 'StreamingRow') {
            errors.push(`Streaming component forbidden inside ListHeaderComponent: ${child.tag}`)
          }
          checkHeaderSubtree(child.node)
        }
      }
    }
    checkHeaderSubtree(expr)
  }
  return errors
}

// ---- Rule 4: Secret Safety (with import-alias resolution) --------------------

export function checkSecretBody(source: ts.SourceFile): string[] {
  const errors: string[] = []
  // Resolve local aliases for `usePersistentState` and `useSensitiveWipe` via ImportSpecifier.propertyName.
  const persistentAliases = new Set<string>(['usePersistentState'])
  const wipeAliases = new Set<string>(['useSensitiveWipe'])
  const draftHookAliases = new Set<string>(['useDrafts'])
  const visitImports = (node: ts.Node) => {
    if (ts.isImportSpecifier(node)) {
      const original = (node.propertyName ?? node.name).text
      const local = node.name.text
      if (original === 'usePersistentState') persistentAliases.add(local)
      if (original === 'useSensitiveWipe') wipeAliases.add(local)
      if (original === 'useDrafts') draftHookAliases.add(local)
    }
    node.forEachChild(visitImports)
  }
  visitImports(source)

  let secretBody: ts.Node | undefined
  const findSecretBody = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'SecretBody') secretBody = node
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'SecretBody') secretBody = node
    node.forEachChild(findSecretBody)
  }
  findSecretBody(source)
  if (secretBody === undefined) return ['SecretBody must exist']

  let hasWipe = false
  const inspectBody = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression)
      if (ts.isIdentifier(callee)) {
        if (persistentAliases.has(callee.text)) errors.push(`SecretBody calls forbidden persistent state hook "${callee.text}"`)
        if (draftHookAliases.has(callee.text)) errors.push(`SecretBody accesses draft store via "${callee.text}"`)
        if (wipeAliases.has(callee.text)) hasWipe = true
      } else if (ts.isPropertyAccessExpression(callee)) {
        const prop = callee.name.text
        if (persistentAliases.has(prop)) errors.push(`SecretBody calls forbidden persistent state hook ".${prop}"`)
        if (draftHookAliases.has(prop)) errors.push(`SecretBody accesses draft store via ".${prop}"`)
        if (prop === 'set' && /draft/i.test(callee.expression.getText(source))) {
          errors.push(`SecretBody writes draft store via ${callee.getText(source)}`)
        }
      }
    }
    node.forEachChild(inspectBody)
  }
  inspectBody(secretBody)
  if (!hasWipe) errors.push('SecretBody must register with useSensitiveWipe')

  // No `secret:${...}` draft key anywhere in the file.
  const visitTemplates = (node: ts.Node) => {
    if (ts.isTemplateHead(node) && node.text.startsWith('secret:')) {
      errors.push(`forbidden secret: template draft key "${node.text}"`)
    }
    node.forEachChild(visitTemplates)
  }
  visitTemplates(source)
  return errors
}

// ---- Real Codebase Tests -----------------------------------------------------

function chatTsxFiles(): string[] {
  return readdirSync(chatDir)
    .filter(name => (name.endsWith('.tsx') || name.endsWith('.ts')) && !name.endsWith('.test.ts') && !name.endsWith('.test.tsx'))
    .map(name => join(chatDir, name))
}

test('the zone above the composer and inside @list is sealed (fail-closed TSX AST)', () => {
  assert.deepEqual(checkChatZones(ast(chatScreen)), [])
})

test('the composer card is a single root card with allowlisted internal children only', () => {
  assert.deepEqual(checkComposerCard(ast(composerFile)), [])
})

test('dock.tsx is gone and no stray *Dock/*Strip/*Banner components exist in screens/ or ui/', () => {
  assert.equal(existsSync(join(chatDir, 'dock.tsx')), false, 'dock.tsx must not exist')
  const files = [...walkSourceFiles(screensRoot), ...walkSourceFiles(uiRoot)]
    .map(path => ({ path: relative(mobileSrc, path), source: ast(path) }))
  assert.deepEqual(checkNoStrayDockComponents(files), [])
})

test('no bare or raw escape hatch survives anywhere in the chat screens', () => {
  for (const file of [chatScreen, ...chatTsxFiles()]) {
    assert.deepEqual(checkBareRaw(ast(file)), [], `${file}: bare/raw escape found`)
  }
})

test('no private card shells (by name or structure) outside DeepViewCard and composer', () => {
  for (const file of [chatScreen, ...chatTsxFiles()]) {
    if (file.endsWith('composer.tsx') || file.endsWith('composer.enter.ts') || file.endsWith('composer.enter.web.ts')) continue
    assert.deepEqual(checkPrivateCardShells(ast(file)), [], `${file}: private card shell found`)
  }
  const items = readFileSync(join(chatDir, 'items.tsx'), 'utf8')
  assert.equal(items.includes('settledCard'), false, 'items.tsx must not define or use settledCard')
  assert.match(items, /<DeepViewCard variant="settled"/)
})

test('card action buttons never hardcode sub-44 heights in the chat screens', () => {
  for (const file of [chatScreen, ...chatTsxFiles()]) {
    if (file.endsWith('composer.tsx')) continue
    assert.deepEqual(checkSub44Heights(ast(file)), [], `${file}: sub-44 height found`)
  }
  const carrier = readFileSync(fileURLToPath(new URL('./DeepViewCard.tsx', import.meta.url)), 'utf8')
  assert.match(carrier, /export const DEEP_VIEW_ACTION_HEIGHT = 44/)
  assert.match(carrier, /minHeight: DEEP_VIEW_ACTION_HEIGHT/)
})

test('the streaming row lives in the list data seam, never in ListHeaderComponent', () => {
  assert.deepEqual(checkListHeader(ast(chatScreen)), [])
  const model = readFileSync(join(chatDir, 'tail-model.ts'), 'utf8')
  assert.match(model, /kind: 'streaming'/)
  assert.match(model, /\.\.\.tail\.reverse\(\),/)
})

test('the secret body never touches the draft store (even via import aliases) and wipes through the registry', () => {
  assert.deepEqual(checkSecretBody(ast(join(chatDir, 'pending-cards.tsx'))), [])
})

test('the allow translation cannot lie about being a fill', () => {
  const i18n = readFileSync(i18nFile, 'utf8')
  assert.match(i18n, /'Allow a secret': '允许使用密钥'/)
  assert.doesNotMatch(i18n, /'Allow a secret': '填写密钥'/)
})

// ---- Negative Self-Tests: ALL bypass probes run through the REAL rule checkers

test('negative self-tests: every adversarial bypass is caught by its real AST rule', () => {
  // 1. Direct extra strip above composer.
  assert.ok(checkChatZones(astOfText(`export function C() { return (
    <KeyboardAvoidingView><View style={styles.list}><FlatList /></View><ExtraStrip /><Composer /></KeyboardAvoidingView>
  ) }`)).some(e => e.includes('ExtraStrip')))

  // 2. Non-JSX variable `{banner}` or call `{renderStrip()}` above composer.
  assert.ok(checkChatZones(astOfText(`export function C() { return (
    <KeyboardAvoidingView><View style={styles.list}><FlatList /></View>{banner}<Composer /></KeyboardAvoidingView>
  ) }`)).some(e => e.includes('{banner}')))
  assert.ok(checkChatZones(astOfText(`export function C() { return (
    <KeyboardAvoidingView><View style={styles.list}><FlatList /></View>{renderStrip()}<Composer /></KeyboardAvoidingView>
  ) }`)).some(e => e.includes('{renderStrip()}')))

  // 3. Absolute-positioned `<FooDock />` (direct or wrapped in absolute View) tucked inside `@list` View.
  assert.ok(checkChatZones(astOfText(`export function C() { return (
    <KeyboardAvoidingView><View style={styles.list}><FlatList /><FooDock /></View><Composer /></KeyboardAvoidingView>
  ) }`)).some(e => e.includes('FooDock')))
  assert.ok(checkChatZones(astOfText(`export function C() { return (
    <KeyboardAvoidingView><View style={styles.list}><FlatList /><View style={{ position: 'absolute', bottom: 0 }}><FooDock /></View></View><Composer /></KeyboardAvoidingView>
  ) }`)).some(e => e.includes('absolute-positioned View')))

  // 4. Children smuggled inside `<ActionRow>`.
  assert.ok(checkChatZones(astOfText(`export function C() { return (
    <KeyboardAvoidingView><View style={styles.list}><FlatList /></View><ActionRow><Evil /></ActionRow><Composer /></KeyboardAvoidingView>
  ) }`)).some(e => e.includes('ActionRow must be self-closing')))

  // 5. `<FooBanner />` injected inside Composer card.
  assert.ok(checkComposerCard(astOfText(`export function Composer() { return (
    <View style={{ marginBottom: bottom }}><View style={styles.card}><FooBanner /><View style={styles.line} /></View></View>
  ) }`)).some(e => e.includes('FooBanner')))

  // 6. Private card shell by banned name OR renamed structural `{ borderRadius, borderWidth, padding }`.
  assert.ok(checkPrivateCardShells(astOfText(`const styles = StyleSheet.create({ settledCard: { borderRadius: 16 } })`)).length > 0)
  assert.ok(checkPrivateCardShells(astOfText(`const styles = StyleSheet.create({ shell: { borderRadius: 16, borderWidth: 1, padding: 14 } })`)).some(e => e.includes('structural card shell')))

  // 7. New `foo-dock.tsx` file or `*Dock` / `*Strip` / `*Banner` component.
  assert.ok(checkNoStrayDockComponents([{ path: 'screens/chat/foo-dock.tsx', source: astOfText('export function FooDock() { return null }') }]).length >= 2)

  // 8. `bare` / `raw` props, destructured params, and `raw: true`.
  assert.ok(checkBareRaw(astOfText('const x = () => <SecretCard bare={false} />')).some(e => e.includes('bare')))
  assert.ok(checkBareRaw(astOfText('function C({ bare = false }) { return null }')).some(e => e.includes('bare')))
  assert.ok(checkBareRaw(astOfText('const o = { raw: true }')).some(e => e.includes('raw:true')))

  // 9. Sub-44 heights: `minHeight: 28`, `minHeight: 40`, `height: 36` all caught; `minHeight: 44` allowed.
  assert.ok(checkSub44Heights(astOfText('const styles = StyleSheet.create({ fix: { minHeight: 28 } })')).length > 0)
  assert.ok(checkSub44Heights(astOfText('const styles = StyleSheet.create({ fix: { minHeight: 40 } })')).length > 0)
  assert.ok(checkSub44Heights(astOfText('const styles = StyleSheet.create({ fix: { height: 36 } })')).length > 0)
  assert.deepEqual(checkSub44Heights(astOfText('const styles = StyleSheet.create({ fix: { minHeight: 44 } })')), [])

  // 10. Streaming in ListHeaderComponent (inline OR variable escape hatch).
  assert.ok(checkListHeader(astOfText('const x = () => <FlatList ListHeaderComponent={<Streaming sessionId="s" />} />')).some(e => e.includes('Streaming')))
  assert.ok(checkListHeader(astOfText('const x = () => <FlatList ListHeaderComponent={streamHeader} />')).some(e => e.includes('inline JSX')))

  // 11. SecretBody aliased `usePersistentState as useKeep`, `drafts.set`, namespace `ns.useDrafts()`, or `secret:${id}` key.
  assert.ok(checkSecretBody(astOfText(`
    import { usePersistentState as useKeep } from './draft-state.ts'
    import { useSensitiveWipe } from './sensitive-wipe.ts'
    export function SecretBody() {
      const [v, setV] = useKeep('k', '')
      useSensitiveWipe(() => setV(''))
      return null
    }
  `)).some(e => e.includes('useKeep')))
  assert.ok(checkSecretBody(astOfText(`
    import { useSensitiveWipe } from './sensitive-wipe.ts'
    export function SecretBody() {
      const k = \`secret:\${id}/value\`
      drafts.set(k, value)
      useSensitiveWipe(() => {})
      return null
    }
  `)).length >= 2)
  assert.ok(checkSecretBody(astOfText(`
    import * as ds from './draft-state.ts'
    import { useSensitiveWipe } from './sensitive-wipe.ts'
    export function SecretBody() {
      const d = ds.useDrafts()
      useSensitiveWipe(() => {})
      return null
    }
  `)).some(e => e.includes('.useDrafts')))

  // 12. Second-order red-team bypasses: Windows paths, inline/split-padding shell,
  // ListHeaderComponent wrapped expression, and @list Pressable subtree.
  assert.ok(checkNoStrayDockComponents([{ path: 'screens\\chat\\dock.tsx', source: astOfText('export const x = 1') }]).some(e => e.includes('forbidden file name')))
  assert.ok(checkPrivateCardShells(astOfText('const C = () => <View style={{ borderRadius: 16, borderWidth: 1, padding: 14 }} />')).some(e => e.includes('structural card shell')))
  assert.ok(checkPrivateCardShells(astOfText('const styles = StyleSheet.create({ box: { borderRadius: 16, borderWidth: 1, paddingTop: 10, paddingHorizontal: 12 } })')).some(e => e.includes('structural card shell')))
  assert.ok(checkListHeader(astOfText('const x = () => <FlatList ListHeaderComponent={<View>{streamHeader}</View>} />')).some(e => e.includes('{streamHeader}')))
  assert.ok(checkChatZones(astOfText(`export function C() { return (
    <KeyboardAvoidingView><View style={styles.list}><FlatList /><Pressable><PendingWidget /></Pressable></View><Composer /></KeyboardAvoidingView>
  ) }`)).some(e => e.includes('PendingWidget')))
})
