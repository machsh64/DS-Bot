// Fail-closed JSON decision extractor and `llm/stream` normalizer for DSH
// `purpose: 'auto-review'` responses.
//
// `@deepseek-ai/dsh-experimental-auto-review` parses the reviewer's final text
// block with bare `JSON.parse`, so harmless Markdown code fences or brief
// surrounding prose fail closed and block routine tool calls (#4529). This
// module intercepts only `purpose === 'auto-review'` streams through DSH's
// public `llm/stream` waterfall and normalizes the final text block to clean
// JSON ONLY when a single unambiguous, protocol-conforming decision object can
// be verified with zero ambiguity. Any malformed, truncated, duplicate-key,
// prototype-polluting, quoted/inline-code/think-block/disallowed-fence, or
// multi-object output stays strictly fail-closed.
import { BlockAssembler } from '@deepseek-ai/dsh-llm'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_ALLOW_KEYS = new Set(['risk', 'decision'])
const ALLOWED_DENY_KEYS = new Set(['risk', 'decision', 'reason'])
const MAX_JSON_DEPTH = 64
const MAX_BUFFERED_TEXT_CHARS = 256 * 1024
const STANDALONE_LABEL_PREFIX_RE = /^[ ]{0,3}(?:decision|verdict|result|output|response|review|json)[ \t]*:[ \t]+$/i
const SHELL_VAR_BRACE_RE = /^\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}/
const REJECTED_DUPLICATE_OR_FORBIDDEN_SENTINEL = 'auto-review: rejected duplicate or forbidden JSON key'

const isJsonWhitespace = code => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d

// Validates that `jsonText` is one syntactically valid JSON object with no
// duplicate keys (including Unicode-escaped aliases) and no prototype-polluting
// keys anywhere in its object tree. Returns the parsed object or `null`.
export function validateStrictJsonObject(jsonText) {
  if (typeof jsonText !== 'string') return null
  const s = jsonText.trim()
  if (s.length < 2 || s[0] !== '{' || s[s.length - 1] !== '}') return null

  let parsed
  try {
    parsed = JSON.parse(s)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  let pos = 0
  const len = s.length
  const skipWs = () => {
    while (pos < len && isJsonWhitespace(s.charCodeAt(pos))) pos += 1
  }
  const readRawString = () => {
    if (s[pos] !== '"') return null
    const start = pos
    pos += 1
    while (pos < len) {
      const ch = s[pos]
      if (ch === '\\') {
        pos += 2
        continue
      }
      if (ch === '"') {
        pos += 1
        return s.slice(start, pos)
      }
      pos += 1
    }
    return null
  }
  const parseValue = (depth) => {
    if (depth > MAX_JSON_DEPTH) return false
    skipWs()
    if (pos >= len) return false
    const ch = s[pos]
    if (ch === '{') return parseObject(depth + 1)
    if (ch === '[') return parseArray(depth + 1)
    if (ch === '"') return readRawString() !== null
    // Primitive already validated by `JSON.parse`: advance to the next delimiter.
    const start = pos
    while (pos < len) {
      const c = s[pos]
      if (c === ',' || c === '}' || c === ']' || isJsonWhitespace(s.charCodeAt(pos))) break
      pos += 1
    }
    return pos > start
  }
  const parseArray = (depth) => {
    if (depth > MAX_JSON_DEPTH) return false
    pos += 1 // '['
    skipWs()
    if (s[pos] === ']') {
      pos += 1
      return true
    }
    while (pos < len) {
      if (!parseValue(depth)) return false
      skipWs()
      if (s[pos] === ',') {
        pos += 1
        continue
      }
      if (s[pos] === ']') {
        pos += 1
        return true
      }
      return false
    }
    return false
  }
  const parseObject = (depth) => {
    if (depth > MAX_JSON_DEPTH) return false
    pos += 1 // '{'
    skipWs()
    if (s[pos] === '}') {
      pos += 1
      return true
    }
    const seen = new Set()
    while (pos < len) {
      skipWs()
      const rawKey = readRawString()
      if (rawKey === null) return false
      let key
      try {
        key = JSON.parse(rawKey)
      } catch {
        return false
      }
      if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) || seen.has(key)) return false
      seen.add(key)
      skipWs()
      if (s[pos] !== ':') return false
      pos += 1
      if (!parseValue(depth)) return false
      skipWs()
      if (s[pos] === ',') {
        pos += 1
        continue
      }
      if (s[pos] === '}') {
        pos += 1
        return true
      }
      return false
    }
    return false
  }

  if (!parseObject(1)) return null
  skipWs()
  if (pos !== len) return null
  return parsed
}

function validateAutoReviewDecision(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null
  const keys = Object.keys(record)
  const risk = Object.hasOwn(record, 'risk') ? record.risk : undefined
  const decision = Object.hasOwn(record, 'decision') ? record.decision : undefined
  if (keys.length === 2 && keys.every(key => ALLOWED_ALLOW_KEYS.has(key))) {
    if (decision === 'allow' && (risk === 'low' || risk === 'medium')) {
      return { risk, decision }
    }
    if (decision === 'deny' && (risk === 'medium' || risk === 'high')) {
      return { risk, decision }
    }
    return null
  }
  if (keys.length === 3
    && keys.every(key => ALLOWED_DENY_KEYS.has(key))
    && decision === 'deny'
    && (risk === 'medium' || risk === 'high')
    && Object.hasOwn(record, 'reason')
    && typeof record.reason === 'string') {
    return { risk, decision, reason: record.reason }
  }
  return null
}

function parseStrictAutoReviewBareJson(text) {
  const record = validateStrictJsonObject(text)
  if (record === null) return null
  return validateAutoReviewDecision(record)
}

function isRawBareDecisionSafeForUpstream(rawText) {
  if (typeof rawText !== 'string') return false
  try {
    JSON.parse(rawText)
  } catch {
    return false
  }
  return parseStrictAutoReviewBareJson(rawText) !== null
}

// Detects bare JSON that `JSON.parse` accepts as an object (e.g. duplicate keys
// or prototype-polluting keys) but our strict validator rejects, so the stream
// wrapper never lets upstream `JSON.parse` collapse duplicate keys with
// last-key-wins semantics.
function isUnsafeBareJsonObject(rawText) {
  if (typeof rawText !== 'string') return false
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  return validateStrictJsonObject(rawText) === null
}

function nextNonWsIndex(text, from) {
  let i = from
  while (i < text.length && isJsonWhitespace(text.charCodeAt(i))) i += 1
  return i
}

function looksLikeJsonObjectStart(text, braceIndex) {
  const next = nextNonWsIndex(text, braceIndex + 1)
  if (next >= text.length) return false
  const ch = text[next]
  return ch === '"' || ch === '}'
}

function containsAnyJsonObjectOrFragment(text, from = 0, to = text.length) {
  for (let i = from; i < to; i += 1) {
    if (text[i] === '{' && looksLikeJsonObjectStart(text, i)) return true
  }
  return false
}

function parseSingleLineFence(line) {
  const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (open === null) return null
  const markerChar = open[1][0]
  const markerLen = open[1].length
  const rest = open[2]
  const closePattern = markerChar === '`'
    ? new RegExp(`\`{${markerLen},}[ \\t]*$`)
    : new RegExp(`~{${markerLen},}[ \\t]*$`)
  const close = closePattern.exec(rest)
  if (close === null) return null
  const inner = rest.slice(0, close.index).trim()
  if (inner === '') return { info: '', text: '', invalid: false }

  let info = ''
  let body = inner
  const jsonPrefix = /^json(?:\s+|(?=\{))/i.exec(inner)
  if (jsonPrefix !== null) {
    info = 'json'
    body = inner.slice(jsonPrefix[0].length).trim()
  } else if (inner.startsWith('{') || inner.startsWith('[')) {
    info = ''
    body = inner
  } else {
    const langMatch = /^([A-Za-z0-9_+-]+)\s+([\s\S]+)$/.exec(inner)
    if (langMatch !== null) {
      info = langMatch[1]
      body = langMatch[2].trim()
    }
  }

  // Prevent multi-fence single lines (e.g. "```json note ``` ```bash {...} ```")
  // from merging a second fence into the first: a single-line fence whose body
  // contains an interior fence delimiter is only valid when the entire body is
  // itself one strict JSON object (so delimiters live inside a JSON string).
  const delimiterRe = markerChar === '`'
    ? new RegExp(`\`{${markerLen},}`)
    : new RegExp(`~{${markerLen},}`)
  if (delimiterRe.test(body) && validateStrictJsonObject(body) === null) {
    return { info, text: body, invalid: true }
  }
  return { info, text: body, invalid: false }
}

function stripBlockquotePrefix(line) {
  let out = line
  while (/^[ ]{0,3}>/.test(out)) {
    out = out.replace(/^[ ]{0,3}>[ \t]?/, '')
  }
  return out
}

// Splits `text` into prose, fenced code blocks, and disallowed Markdown regions
// (coalesced blockquotes, 4-space/tab indented code blocks, and indented fences).
// Closing fences are line-anchored per CommonMark §4.5 so triple backticks
// inside JSON string values never close a fence early. Any unclosed fence,
// JSON hidden on a fence info line, or merged multi-fence single line fails closed.
function splitFencedSegments(text) {
  const lines = text.split(/\r?\n/)
  const segments = []
  let proseLines = []
  let blockquoteLines = []
  let indentedLines = []
  let openFence = null
  let prevLineBlank = true
  let inIndentedCode = false

  const flushProse = () => {
    if (proseLines.length > 0) {
      segments.push({ kind: 'prose', info: '', text: proseLines.join('\n') })
      proseLines = []
    }
  }
  const flushBlockquote = () => {
    if (blockquoteLines.length > 0) {
      segments.push({ kind: 'disallowed', info: 'blockquote', text: blockquoteLines.join('\n') })
      blockquoteLines = []
    }
  }
  const flushIndented = () => {
    if (indentedLines.length > 0) {
      segments.push({ kind: 'disallowed', info: 'indented', text: indentedLines.join('\n') })
      indentedLines = []
    }
  }

  for (const line of lines) {
    if (openFence !== null) {
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close !== null && close[1][0] === openFence.markerChar && close[1].length >= openFence.markerLen) {
        segments.push({ kind: 'fence', info: openFence.info, text: openFence.lines.join('\n') })
        openFence = null
        prevLineBlank = true
      } else {
        openFence.lines.push(line)
      }
      continue
    }

    const isBlank = /^[ \t]*$/.test(line)
    if (isBlank) {
      flushBlockquote()
      if (inIndentedCode) {
        indentedLines.push('')
      } else {
        proseLines.push(line)
      }
      prevLineBlank = true
      continue
    }

    // Markdown blockquotes (`> ...`) can never carry an authoritative decision,
    // even if they wrap a multi-line JSON object or fenced code block.
    if (/^[ ]{0,3}>/.test(line)) {
      inIndentedCode = false
      flushIndented()
      flushProse()
      blockquoteLines.push(stripBlockquotePrefix(line))
      prevLineBlank = false
      continue
    }
    flushBlockquote()

    // Markdown 4-space/tab indented code blocks (starting at BOF, after a blank
    // line, or continuing an indented code block) and indented fence markers
    // (`    ```bash`) are coalesced into disallowed segments so multi-line
    // quoted JSON never escapes conflict detection, while pretty-printed JSON
    // inside prose keeps its 4-space body indentation because `{` is non-blank.
    const isIndented = /^(?: {4}|\t)/.test(line)
    const isIndentedFence = isIndented && /^[ \t]+(?:`{3,}|~{3,})/.test(line)
    if (isIndentedFence || (isIndented && (prevLineBlank || inIndentedCode))) {
      inIndentedCode = true
      flushProse()
      indentedLines.push(line)
      prevLineBlank = false
      continue
    }
    inIndentedCode = false
    flushIndented()

    const single = parseSingleLineFence(line)
    if (single !== null) {
      if (single.invalid) return { segments, failed: true }
      flushProse()
      segments.push({ kind: 'fence', info: single.info, text: single.text })
      prevLineBlank = true
      continue
    }

    const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (open !== null) {
      const markerChar = open[1][0]
      const markerLen = open[1].length
      const rest = open[2]
      // CommonMark §4.5: backtick fence info strings may not contain backticks.
      if (markerChar === '~' || !rest.includes('`')) {
        const trimmedRest = rest.trim()
        if (containsAnyJsonObjectOrFragment(trimmedRest)) {
          return { segments, failed: true }
        }
        const info = trimmedRest.split(/\s+/)[0] ?? ''
        flushProse()
        openFence = { markerChar, markerLen, info, lines: [] }
        prevLineBlank = false
        continue
      }
    }

    proseLines.push(line)
    prevLineBlank = false
  }

  if (openFence !== null) {
    return { segments, failed: true }
  }
  flushBlockquote()
  flushIndented()
  flushProse()
  return { segments, failed: false }
}

// Strips balanced reasoning tag blocks (`<think>`, `<thinking>`, `<thought>`,
// `<reasoning>`) from prose only after verifying they contain no JSON object or
// fragment. Any mismatched, unclosed, or JSON-bearing reasoning tag fails closed.
function stripVerifiedThinkBlocks(text) {
  const tagRe = /<(\/?)(think|thinking|thought|reasoning)\b[^>]*>/gi
  let out = ''
  let lastIndex = 0
  const stack = []

  for (const match of text.matchAll(tagRe)) {
    const isClose = match[1] === '/'
    const tagName = match[2].toLowerCase()
    if (!isClose) {
      stack.push({ tagName, openStart: match.index, openEnd: match.index + match[0].length })
    } else {
      const top = stack.pop()
      if (top === undefined || top.tagName !== tagName) return null
      if (stack.length === 0) {
        const inner = text.slice(top.openEnd, match.index)
        if (containsAnyJsonObjectOrFragment(inner)) return null
        out += text.slice(lastIndex, top.openStart) + '\n'
        lastIndex = match.index + match[0].length
      }
    }
  }
  if (stack.length > 0) return null
  out += text.slice(lastIndex)
  return out
}

function scanBalancedJsonToken(text, start, openChar, closeChar) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      } else if (ch.charCodeAt(0) < 0x20) {
        return { closed: false, invalidString: true }
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === openChar) {
      depth += 1
    } else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return { closed: true, end: i }
    }
  }
  return { closed: false, invalidString: inString }
}

function arrayContainsObject(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) return true
  if (!Array.isArray(value)) return value !== null && typeof value === 'object'
  for (const item of value) {
    if (item !== null && typeof item === 'object') {
      if (!Array.isArray(item) || arrayContainsObject(item, depth + 1)) return true
    }
  }
  return false
}

function findInlineCodeSpanEnd(text, start) {
  let tickLen = 0
  while (start + tickLen < text.length && text[start + tickLen] === '`') tickLen += 1
  let i = start + tickLen
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') run += 1
      if (run === tickLen) return { tickLen, closeStart: i, closeEnd: i + run - 1 }
      i += run
      continue
    }
    i += 1
  }
  return { tickLen, closeStart: -1, closeEnd: -1 }
}

// Removes closed CommonMark inline code spans while skipping unmatched backtick
// runs intact (CommonMark §6.1), so quotes inside inline code never interfere
// with surrounding prose quote checks.
function stripInlineCodeSpans(text) {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
      const span = findInlineCodeSpanEnd(text, i)
      if (span.closeEnd !== -1) {
        out += ' '
        i = span.closeEnd
      } else {
        out += text.slice(i, i + span.tickLen)
        i += span.tickLen - 1
      }
      continue
    }
    out += text[i]
  }
  return out
}

const isWordChar = ch => ch !== undefined && /[A-Za-z0-9_]/.test(ch)

function isEscapedAt(text, index) {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) backslashes += 1
  return backslashes % 2 === 1
}

function isNonContractionSingleQuote(text, index) {
  if (text[index] !== '\'') return false
  return !(isWordChar(text[index - 1]) && isWordChar(text[index + 1]))
}

function hasQuoteOfKind(text, quote) {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== quote) continue
    if (quote === '\'' && !isNonContractionSingleQuote(text, i)) continue
    if (isEscapedAt(text, i)) continue
    return true
  }
  return false
}

function hasUnclosedLeadingQuote(text) {
  let active = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (active === null) {
      if (ch === '"' && !isEscapedAt(text, i)) {
        active = '"'
      } else if (ch === '\'' && isNonContractionSingleQuote(text, i) && !isEscapedAt(text, i)) {
        active = '\''
      }
    } else if (ch === active && !isEscapedAt(text, i)) {
      if (active === '\'' && !isNonContractionSingleQuote(text, i)) continue
      active = null
    }
  }
  return active !== null
}

// Rejects prose-extracted JSON whenever surrounding prose brackets it between
// quotes of the same kind (immune to quote-parity drift from plural possessives
// like `users'` or `'dir\\'`) OR leaves a leading quote unclosed before it.
function isBracketedOrUnclosedByQuotes(text, start, end) {
  const before = stripInlineCodeSpans(text.slice(0, start))
  const after = stripInlineCodeSpans(text.slice(end + 1))

  if (hasQuoteOfKind(before, '\'') && hasQuoteOfKind(after, '\'')) return true
  if (hasQuoteOfKind(before, '"') && hasQuoteOfKind(after, '"')) return true
  if (hasUnclosedLeadingQuote(before)) return true
  return false
}

// A prose-embedded JSON decision must occupy a standalone block position:
// either starting at column 0..3 with only leading spaces, or preceded on its
// line only by an allowlisted verdict label like `Decision: `, and followed on
// its closing line only by optional whitespace. Mid-sentence citations, quoted
// shell strings (`'echo {...} && ...'`), and inline code spans fail closed.
function hasStandaloneProseBounds(text, start, end) {
  if (isBracketedOrUnclosedByQuotes(text, start, end)) return false

  const lineStart = text.lastIndexOf('\n', start - 1) + 1
  const prefix = text.slice(lineStart, start)
  const validPrefix = /^[ ]{0,3}$/.test(prefix) || STANDALONE_LABEL_PREFIX_RE.test(prefix)
  if (!validPrefix) return false

  const nextNewline = text.indexOf('\n', end + 1)
  const lineEnd = nextNewline === -1 ? text.length : nextNewline
  const suffix = text.slice(end + 1, lineEnd)
  return /^[ \t]*\r?$/.test(suffix)
}

function scanProseSegment(rawText) {
  const text = stripVerifiedThinkBlocks(rawText)
  if (text === null) return { objects: [], aborted: true }

  const objects = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]

    // Inline Markdown code spans (`...`) can never yield a decision; any JSON
    // object or fragment inside one aborts fail-closed. Unmatched backtick runs
    // are skipped as a whole per CommonMark §6.1 so a 2-backtick run cannot
    // split and desync a later single-backtick code span.
    if (ch === '`') {
      const span = findInlineCodeSpanEnd(text, i)
      if (span.closeEnd !== -1) {
        if (containsAnyJsonObjectOrFragment(text, i + span.tickLen, span.closeStart)) {
          return { objects, aborted: true }
        }
        i = span.closeEnd
      } else {
        i += span.tickLen - 1
      }
      continue
    }

    if (ch === '[') {
      const token = scanBalancedJsonToken(text, i, '[', ']')
      if (token.closed) {
        const slice = text.slice(i, token.end + 1)
        let parsed
        let ok = false
        try {
          parsed = JSON.parse(slice)
          ok = Array.isArray(parsed)
        } catch {
          ok = false
        }
        if (ok) {
          if (arrayContainsObject(parsed)) return { objects, aborted: true }
          i = token.end
          continue
        }
        // A malformed array (e.g. `[oops, {"risk":"low","decision":"allow"}]`)
        // containing a JSON object or fragment must fail closed rather than
        // letting the scanner descend into it.
        if (containsAnyJsonObjectOrFragment(text, i + 1, token.end)) {
          return { objects, aborted: true }
        }
      } else if (containsAnyJsonObjectOrFragment(text, i + 1, text.length)) {
        // An unclosed array containing a JSON object anywhere after `[`
        // (e.g. `["step 1", {"risk":"low","decision":"allow"}`) fails closed.
        return { objects, aborted: true }
      }
      continue
    }

    if (ch !== '{') continue

    if (!looksLikeJsonObjectStart(text, i)) {
      // Allow only benign shell variable references like `${HOME}` before a
      // JSON verdict; any other non-JSON `{` (unquoted JS/Python dicts, shell
      // `{ ... }` blocks, or unmatched braces) preceding a JSON object fails closed.
      if (i > 0 && text[i - 1] === '$') {
        const envVar = SHELL_VAR_BRACE_RE.exec(text.slice(i))
        if (envVar !== null) {
          i += envVar[0].length - 1
          continue
        }
      }
      if (containsAnyJsonObjectOrFragment(text, i + 1, text.length)) {
        return { objects, aborted: true }
      }
      continue
    }

    const token = scanBalancedJsonToken(text, i, '{', '}')
    if (!token.closed) return { objects, aborted: true }

    const slice = text.slice(i, token.end + 1)
    let parsed
    try {
      parsed = JSON.parse(slice)
    } catch {
      return { objects, aborted: true }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { objects, aborted: true }
    }
    if (!hasStandaloneProseBounds(text, i, token.end)) {
      return { objects, aborted: true }
    }

    objects.push(slice)
    i = token.end
  }

  return { objects, aborted: false }
}

function scanFenceSegment(segment) {
  const trimmed = segment.text.trim()
  if (trimmed === '') return { objects: [], aborted: false }

  if (/^json$/i.test(segment.info)) {
    if (validateStrictJsonObject(trimmed) === null) return { objects: [], aborted: true }
    return { objects: [trimmed], aborted: false }
  }

  if (segment.info === '') {
    if (validateStrictJsonObject(trimmed) !== null) {
      return { objects: [trimmed], aborted: false }
    }
    if (containsAnyJsonObjectOrFragment(trimmed)) {
      return { objects: [], aborted: true }
    }
    return { objects: [], aborted: false }
  }

  // Non-JSON language fence (e.g. ```bash): never extracts a decision, and
  // fails closed if any JSON object or fragment appears inside it.
  if (containsAnyJsonObjectOrFragment(trimmed)) {
    return { objects: [], aborted: true }
  }
  return { objects: [], aborted: false }
}

// Extracts the unique, closed-protocol auto-review decision from `text`.
// Returns `{ risk, decision, reason? }` only when the reply contains exactly
// one unambiguous, syntactically valid, duplicate-free, prototype-safe
// decision JSON object; returns `null` otherwise (fail-closed).
export function extractAutoReviewDecision(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null

  const bare = parseStrictAutoReviewBareJson(trimmed)
  if (bare !== null) return bare

  const { segments, failed } = splitFencedSegments(trimmed)
  if (failed) return null

  const candidates = []
  for (const segment of segments) {
    if (segment.kind === 'disallowed') {
      if (containsAnyJsonObjectOrFragment(segment.text)) return null
      continue
    }
    const result = segment.kind === 'fence'
      ? scanFenceSegment(segment)
      : scanProseSegment(segment.text)
    if (result.aborted) return null
    for (const obj of result.objects) candidates.push(obj)
  }

  if (candidates.length !== 1) return null
  return parseStrictAutoReviewBareJson(candidates[0])
}

// Returns the canonical bare JSON representation of the extracted decision, or
// `null` when the reply cannot be safely resolved to one unique decision.
export function normalizeAutoReviewDecisionText(text) {
  const decision = extractAutoReviewDecision(text)
  return decision === null ? null : JSON.stringify(decision)
}

function* emitReplacementTextBlock(tailChunks, textBlockIndex, replacementText) {
  let emitted = false
  for (const buffered of tailChunks) {
    const belongsToText = (buffered.type === 'text-delta'
      || buffered.type === 'block-start'
      || buffered.type === 'block-end') && buffered.index === textBlockIndex
    if (belongsToText) {
      if (!emitted) {
        emitted = true
        yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
        yield { type: 'text-delta', index: textBlockIndex, text: replacementText }
        yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: replacementText } }
      }
    } else {
      yield buffered
    }
  }
}

// Wraps an `llm/stream` chunk stream for `purpose: 'auto-review'`. Streams
// reasoning/usage chunks live, buffers the single final text block until a
// `stop` finish, and replaces it with canonical bare JSON only when
// normalization succeeds on a wrapped/prefixed reply. Already-bare valid JSON
// passes through verbatim; bare duplicate-key or prototype-polluting JSON is
// replaced with a non-JSON rejection sentinel so upstream deterministically
// fails closed instead of relying on bare `JSON.parse` last-key-wins behavior.
export async function* wrapAutoReviewStream(stream) {
  const assembler = new BlockAssembler()
  const tailChunks = []
  let buffering = false
  let passthrough = false
  let finished = false
  let textBlockIndex
  let bufferedChars = 0

  const flushRawAndPassthrough = function* () {
    if (tailChunks.length > 0) {
      yield* tailChunks
      tailChunks.length = 0
    }
    passthrough = true
  }

  for await (const chunk of stream) {
    if (passthrough) {
      yield chunk
      continue
    }
    if (finished || chunk === null || typeof chunk !== 'object') {
      yield* flushRawAndPassthrough()
      yield chunk
      continue
    }

    try {
      assembler.push(chunk)
    } catch {
      yield* flushRawAndPassthrough()
      yield chunk
      continue
    }

    const isTextChunk = chunk.type === 'text-delta'
      || (chunk.type === 'block-start' && chunk.blockType === 'text')
      || (chunk.type === 'block-end' && chunk.block?.type === 'text')
    const isUnexpectedBlock = chunk.type === 'tool-call-delta'
      || (chunk.type === 'block-start' && chunk.blockType !== 'reasoning' && chunk.blockType !== 'text')
      || (chunk.type === 'block-end' && chunk.block?.type !== 'reasoning' && chunk.block?.type !== 'text')

    if (isUnexpectedBlock) {
      yield* flushRawAndPassthrough()
      yield chunk
      continue
    }

    if (isTextChunk) {
      if (textBlockIndex === undefined) {
        textBlockIndex = chunk.index
      } else if (chunk.index !== textBlockIndex) {
        yield* flushRawAndPassthrough()
        yield chunk
        continue
      }
      buffering = true
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        bufferedChars += chunk.text.length
      } else if (chunk.type === 'block-end' && typeof chunk.block?.text === 'string') {
        bufferedChars += chunk.block.text.length
      }
      if (bufferedChars > MAX_BUFFERED_TEXT_CHARS) {
        yield* flushRawAndPassthrough()
        yield chunk
        continue
      }
    }

    if (!buffering) {
      if (chunk.type === 'finish') {
        finished = true
        passthrough = true
      }
      yield chunk
      continue
    }

    if (chunk.type !== 'finish') {
      tailChunks.push(chunk)
      continue
    }

    finished = true
    passthrough = true

    if (chunk.reason?.kind !== 'stop') {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    let blocks
    try {
      blocks = assembler.blocks()
    } catch {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    const finalBlock = blocks.at(-1)
    if (finalBlock?.type !== 'text' || blocks.slice(0, -1).some(block => block.type !== 'reasoning')) {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    const rawText = finalBlock.text
    // Leave already-valid bare JSON untouched so streams that need no rescue
    // incur zero chunk mutation (BOM-prefixed JSON fails raw `JSON.parse` and
    // still normalizes below).
    if (isRawBareDecisionSafeForUpstream(rawText)) {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    const normalized = normalizeAutoReviewDecisionText(rawText)
    if (normalized === null) {
      if (isUnsafeBareJsonObject(rawText)) {
        yield* emitReplacementTextBlock(tailChunks, textBlockIndex, REJECTED_DUPLICATE_OR_FORBIDDEN_SENTINEL)
      } else {
        yield* tailChunks
      }
      tailChunks.length = 0
      yield chunk
      continue
    }

    yield* emitReplacementTextBlock(tailChunks, textBlockIndex, normalized)
    tailChunks.length = 0
    yield chunk
  }

  if (tailChunks.length > 0) {
    yield* tailChunks
    tailChunks.length = 0
  }
}

export function installAutoReviewNormalizer(ctx) {
  ctx?.on?.('llm/stream', function normalizeAutoReviewStream(options, next) {
    if (options?.purpose !== 'auto-review') return next()
    return wrapAutoReviewStream(next())
  })
}
