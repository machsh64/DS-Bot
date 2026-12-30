import { stripTypeScriptTypes } from 'node:module'
import * as acorn from 'acorn'

const ACORN_OPTS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
}

const FENCE_OPEN_RE = /^[ \t]*```(?:js|ts|javascript|typescript)?[ \t]*$/i
const FENCE_CLOSE_RE = /^[ \t]*```[ \t]*$/
const INPUT_DIRECTIVE_PARSE_RE = /^[ \t]*\/\/\s*@input:\s*([^\s]+)\s+<<'([^'\n]+)'[ \t]*$/

// A script is an async function body (top-level `await` and `return`), so it is wrapped
// before stripping. The prefix stays on line 1 to keep every script line number.
const WRAP_PREFIX = 'async function __script__() {'
const WRAP_SUFFIX = '\n}'

// Globals that scripts read values from and that never name a type. `Number` does, unless a
// member of it is read.
const VALUE_NAMESPACES = ['inputs', 'Math', 'NaN', 'Infinity']

function tryParse(source) {
  try {
    return acorn.parse(source, ACORN_OPTS)
  } catch {
    return null
  }
}

/**
 * Check whether an inner range of lines (between candidate opening and closing
 * markdown fences) contains a bare closing fence line outside strings,
 * template literals, comments, and `// @input:` heredoc blocks.
 */
function hasUnquotedClosingFence(lines, startIdx, endIdx) {
  let activeHeredocTag = null
  let inBlockComment = false
  let inQuote = null
  let inTemplate = false

  for (let li = startIdx; li <= endIdx; li++) {
    const line = lines[li]
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line

    if (activeHeredocTag !== null) {
      if (clean === activeHeredocTag) activeHeredocTag = null
      continue
    }

    if (!inBlockComment && !inQuote && !inTemplate) {
      const heredocMatch = INPUT_DIRECTIVE_PARSE_RE.exec(clean)
      if (heredocMatch) {
        activeHeredocTag = heredocMatch[2]
        continue
      }
      if (FENCE_CLOSE_RE.test(clean)) {
        return true
      }
    }

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i]
      const next = clean[i + 1]

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          i++
        }
        continue
      }

      if (inQuote) {
        if (ch === '\\') {
          i++
        } else if (ch === inQuote) {
          inQuote = null
        }
        continue
      }

      if (inTemplate) {
        if (ch === '\\') {
          i++
        } else if (ch === '`') {
          inTemplate = false
        }
        continue
      }

      if (ch === '/' && next === '/') break
      if (ch === '/' && next === '*') {
        inBlockComment = true
        i++
        continue
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch
        continue
      }
      if (ch === '`') {
        inTemplate = true
      }
    }
  }

  return false
}

/**
 * Unwrap a single outer markdown fenced code block (```js / ```ts / ```javascript /
 * ```typescript / ```) by replacing only the opening and closing fence lines with
 * blank lines so every inner line number stays identical.
 */
export function unwrapCodeFences(rawCode) {
  if (typeof rawCode !== 'string') {
    return { code: rawCode, unwrapped: false }
  }

  const lines = rawCode.split('\n')
  let openIdx = 0
  while (openIdx < lines.length) {
    const trimmed = lines[openIdx].replace(/\r$/, '')
    if (trimmed.trim() !== '') break
    openIdx++
  }

  let closeIdx = lines.length - 1
  while (closeIdx > openIdx) {
    const trimmed = lines[closeIdx].replace(/\r$/, '')
    if (trimmed.trim() !== '') break
    closeIdx--
  }

  if (openIdx >= closeIdx) {
    return { code: rawCode, unwrapped: false }
  }

  const openLine = lines[openIdx].replace(/\r$/, '')
  const closeLine = lines[closeIdx].replace(/\r$/, '')
  if (!FENCE_OPEN_RE.test(openLine) || !FENCE_CLOSE_RE.test(closeLine)) {
    return { code: rawCode, unwrapped: false }
  }

  if (hasUnquotedClosingFence(lines, openIdx + 1, closeIdx - 1)) {
    return { code: rawCode, unwrapped: false }
  }

  const out = lines.slice()
  out[openIdx] = lines[openIdx].endsWith('\r') ? '\r' : ''
  out[closeIdx] = lines[closeIdx].endsWith('\r') ? '\r' : ''
  return { code: out.join('\n'), unwrapped: true }
}

/** Node puts the position only in the stack: `<file>:<line>`, the source, then a `^^^` row. */
function stripErrorOf(error, code) {
  const message = String(error?.message ?? 'Syntax error').replace(' in strip-only mode', ' in run_code scripts')
  const rows = String(error?.stack ?? '').split('\n')
  const line = Number(/:(\d+)$/.exec(rows[0])?.[1])
  if (!Number.isInteger(line) || line < 1) return { message }
  const lineCount = code.split('\n').length
  // Code that ends too early is reported on the wrapper's closing brace.
  if (line > lineCount) return { message, loc: { line: lineCount, column: 0 } }
  const caret = rows.find(row => /^\s*\^/.test(row))?.indexOf('^') ?? 0
  return { message, loc: { line, column: Math.max(0, line === 1 ? caret - WRAP_PREFIX.length : caret) } }
}

function collectBoundNames(pattern, names) {
  if (pattern?.type === 'Identifier') names.add(pattern.name)
  else if (pattern?.type === 'AssignmentPattern') collectBoundNames(pattern.left, names)
  else if (pattern?.type === 'RestElement') collectBoundNames(pattern.argument, names)
  else if (pattern?.type === 'ArrayPattern') for (const item of pattern.elements) collectBoundNames(item, names)
  else if (pattern?.type === 'ObjectPattern') for (const prop of pattern.properties) collectBoundNames(prop.value ?? prop, names)
}

function collectValueNames(node, names) {
  if (Array.isArray(node)) {
    for (const item of node) collectValueNames(item, names)
    return names
  }
  if (!node || typeof node.type !== 'string') return names
  if (node.type === 'VariableDeclarator') collectBoundNames(node.id, names)
  else if (node.type === 'CatchClause') collectBoundNames(node.param, names)
  else if (Array.isArray(node.params)) for (const param of node.params) collectBoundNames(param, names)
  // The name of a class is a type too, so only a function's name is surely a value.
  if (/^Function(?:Declaration|Expression)$/.test(node.type)) collectBoundNames(node.id, names)
  for (const key in node) if (typeof node[key] === 'object') collectValueNames(node[key], names)
  return names
}

/**
 * `f(a < b, c > (d))` reads as the generic call `a<b, c>(d)` in TypeScript. Put the text
 * back where everything between the angle brackets is a number or a variable of the script.
 */
function restoreComparisons(code, erased) {
  if (erased === code || erased.length !== code.length) return erased
  let names = null
  let out = ''
  let from = 0
  for (let i = code.indexOf('<'); i !== -1; i = code.indexOf('<', i + 1)) {
    if (i < from || erased[i] === '<') continue
    let next = i
    while (next < erased.length && /\s/.test(erased[next])) next++
    const text = code.slice(i, next).trimEnd()
    if (erased[next] !== '(' || !/^<[^<>"'`{}|&]*,[^<>"'`{}|&]*>$/.test(text)) continue
    if (/\bnew\s+[\w$.]+\s*$/.test(code.slice(Math.max(0, i - 200), i))) continue
    if (!names) {
      const ast = tryParse(erased)
      if (!ast) return erased
      names = collectValueNames(ast, new Set(VALUE_NAMESPACES))
      // A name the script also declares as a type is read as one.
      for (const [, alias, face] of code.matchAll(/\btype\s+([\p{ID_Continue}$]+)\s*[=<]|\binterface\s+([\p{ID_Continue}$]+)/gu)) names.delete(alias ?? face)
    }
    const roots = text.replace(/\bNumber(?=\.)/g, 'Math').match(/(?<![\p{ID_Continue}$.])[\p{ID_Start}$_][\p{ID_Continue}$]*/gu) ?? []
    if (!roots.every(name => names.has(name))) continue
    out += erased.slice(from, i) + text
    from = i + text.length
  }
  if (from === 0) return erased
  const restored = out + erased.slice(from)
  return tryParse(restored) ? restored : erased
}

/**
 * Erase TypeScript types with Node's own stripper, which replaces them with blanks so
 * line and column numbers stay the same.
 *
 * Scripts are read as TypeScript even when they are also valid JavaScript: `f<T>(x)`
 * parses in both, but only means a generic call in the first.
 *
 * Returns `error` when the code is neither strippable TypeScript nor valid JavaScript.
 */
export function stripTypeScriptSyntax(code) {
  if (typeof code !== 'string') return { code, stripped: false }
  let out
  try {
    out = stripTypeScriptTypes(WRAP_PREFIX + code + WRAP_SUFFIX)
  } catch (error) {
    // Valid JavaScript that TypeScript refuses, such as legacy octal literals.
    if (tryParse(code)) return { code, stripped: false }
    return { code, stripped: false, error: stripErrorOf(error, code) }
  }
  out = restoreComparisons(code, out.slice(WRAP_PREFIX.length, -WRAP_SUFFIX.length))
  return { code: out, stripped: out !== code }
}
