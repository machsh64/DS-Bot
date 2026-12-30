import { lexer, type Token } from 'marked'
import { splitParagraphImages } from './markdown-model.ts'

// Splits Markdown source into closed blocks for incremental streaming renders.
//
// While a reply streams, closed leading blocks are already final: splitting only at
// blank-line boundaries where CommonMark block structure closes the prior block — and
// bailing cleanly on document-wide constructs (link reference definitions, footnotes,
// raw HTML blocks, container directives, Setext underlines) — lets the mobile renderer
// lex each closed block once, keep its Token object references stable for React.memo,
// and re-lex only the mutable trailing block without evicting settled history from `lexed`.

const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/
const ORDERED_DIGIT_PREFIX = /^ {0,3}\d{1,9}$/
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const INDENTED_FENCE_CLOSE = /^ {4,}(`+|~+)[ \t]*$/
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const FOOTNOTE_REFERENCE = /\[\^[^\]\n]+\]/
const CONTAINER_PREFIX = /^(?:>+[ \t]*|\d{1,9}[.)][ \t]+|[-+*][ \t]+|[ \t]*)/
const HTML_BLOCK_START = /^ {0,3}<[A-Za-z/!?]/
const CONTAINER_DIRECTIVE = /^ {0,3}:::/
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+|$)/
const SETEXT_DASHES = /^ {0,3}-+[ \t]*$/
const SETEXT_EQUALS = /^ {0,3}=+[ \t]*$/
const BLANK = /^[ \t]*$/
const RAW_INLINE_CLOSE_TAG = /^<\/(?:pre|code|kbd|script)[ \t]*>/i

interface FenceState {
  char: string
  length: number
  indent: number
}

interface InlineHtmlState {
  anchorOpen: boolean
  rawBlockOpen: boolean
  maybeCodeSpanOpen: boolean
  maybeHtmlComment: boolean
  maybeInOpenTag: boolean
  bracketDepth: number
}

function stripContainerPrefixes(line: string): string {
  if (line === '') return ''
  const first = line.charCodeAt(0)
  if (
    first !== 32 /* ' ' */
    && first !== 9 /* '\t' */
    && first !== 62 /* '>' */
    && first !== 45 /* '-' */
    && first !== 43 /* '+' */
    && first !== 42 /* '*' */
    && (first < 48 || first > 57) /* '0'-'9' */
  ) {
    return line
  }
  let rest = line
  for (;;) {
    const next = rest.replace(CONTAINER_PREFIX, '')
    if (next === rest) return rest
    rest = next
  }
}

function opensLinkDefinitionStripped(rest: string): boolean {
  if (!rest.startsWith('[')) return false
  for (let index = 1; index < rest.length; index += 1) {
    const ch = rest[index]
    if (ch === '\\') {
      index += 1
      continue
    }
    if (ch === ']') return rest[index + 1] === ':'
  }
  return true
}

interface LineContainerInfo {
  bqDepth: number
  hasListMarker: boolean
  canInterruptParagraph: boolean
  innerBlank: boolean
  innerIndent: number
}

// Peels CommonMark blockquote (`>`) and list-item (`-`/`+`/`*`/`1.`/`1)`) container
// markers using exact 4-column tab stops so indented code blocks (innerIndent >= 4)
// can be distinguished at top level as well as inside blockquotes and list items.
function inspectLineContainer(line: string): LineContainerInfo {
  let pos = 0
  let col = 0
  let pendingSpaces = 0
  const len = line.length
  let bqDepth = 0
  let hasListMarker = false
  let canInterruptParagraph = true

  const consumeSpaces = (): number => {
    let width = pendingSpaces
    pendingSpaces = 0
    while (pos < len) {
      const ch = line[pos]
      if (ch === ' ') {
        width += 1
        col += 1
        pos += 1
      } else if (ch === '\t') {
        const adv = 4 - (col % 4)
        width += adv
        col += adv
        pos += 1
      } else {
        break
      }
    }
    return width
  }

  for (;;) {
    const indent = consumeSpaces()
    if (pos >= len) {
      return { bqDepth, hasListMarker, canInterruptParagraph, innerBlank: true, innerIndent: indent }
    }
    if (indent >= 4) {
      return { bqDepth, hasListMarker, canInterruptParagraph, innerBlank: false, innerIndent: indent }
    }
    const ch = line[pos]
    if (ch === '>') {
      bqDepth += 1
      pos += 1
      col += 1
      if (pos < len) {
        if (line[pos] === ' ') {
          pos += 1
          col += 1
        } else if (line[pos] === '\t') {
          const adv = 4 - (col % 4)
          pos += 1
          col += adv
          pendingSpaces = adv - 1
        }
      }
      continue
    }
    let markerEnd = -1
    let orderedNonOne = false
    if (ch === '-' || ch === '+' || ch === '*') {
      if (!THEMATIC_BREAK.test(line.slice(pos))) {
        markerEnd = pos + 1
      }
    } else if (ch >= '0' && ch <= '9') {
      let digitsEnd = pos + 1
      while (digitsEnd < len && digitsEnd - pos < 9 && line[digitsEnd] >= '0' && line[digitsEnd] <= '9') {
        digitsEnd += 1
      }
      if (digitsEnd < len && (line[digitsEnd] === '.' || line[digitsEnd] === ')')) {
        markerEnd = digitsEnd + 1
        orderedNonOne = line.slice(pos, digitsEnd) !== '1'
      }
    }
    if (markerEnd !== -1 && (markerEnd === len || line[markerEnd] === ' ' || line[markerEnd] === '\t')) {
      hasListMarker = true
      if (orderedNonOne) canInterruptParagraph = false
      col += markerEnd - pos
      pos = markerEnd
      if (pos < len) {
        if (line[pos] === ' ') {
          pos += 1
          col += 1
        } else if (line[pos] === '\t') {
          const adv = 4 - (col % 4)
          pos += 1
          col += adv
          pendingSpaces = adv - 1
        }
      }
      continue
    }
    return { bqDepth, hasListMarker, canInterruptParagraph, innerBlank: false, innerIndent: indent }
  }
}

function leadingSpaces(line: string): number {
  let count = 0
  while (count < line.length && line[count] === ' ') count += 1
  return count
}

function fenceOpen(line: string): FenceState | null {
  const match = FENCE_OPEN.exec(line)
  if (match === null) return null
  const marker = match[1]
  if (marker[0] === '`' && line.includes('`', match[0].length)) return null
  return { char: marker[0], length: marker.length, indent: leadingSpaces(line) }
}

function fenceClose(line: string, fence: FenceState): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)
  if (match === null) return false
  return match[1][0] === fence.char && match[1].length >= fence.length
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 /* '-' */
}

function isAttrNameStart(code: number): boolean {
  return isAsciiLetter(code) || code === 58 /* ':' */ || code === 95 /* '_' */
}

function isAttrNameChar(code: number): boolean {
  return isAttrNameStart(code) || (code >= 48 && code <= 57) || code === 46 /* '.' */ || code === 45 /* '-' */
}

function isRawInlineTagName(tagNameLower: string): boolean {
  return tagNameLower === 'pre' || tagNameLower === 'code' || tagNameLower === 'kbd' || tagNameLower === 'script'
}

// Linear-time CommonMark inline open-tag parser (avoids regex backtracking).
// Returns:
// - `end > start` when a complete `<tag ...>` or `<tag .../>` ends on this line;
// - `-2` when a valid tag prefix reaches EOL before `>` (multi-line open tag);
// - `-1` when `line[start]` is not the start of a valid HTML open tag.
function parseInlineOpenTag(line: string, start: number): { end: number; tagNameLower: string; followedBySpace: boolean } {
  const len = line.length
  let pos = start + 1
  if (pos >= len || !isAsciiLetter(line.charCodeAt(pos))) {
    return { end: -1, tagNameLower: '', followedBySpace: false }
  }
  const nameStart = pos
  pos += 1
  while (pos < len && isTagNameChar(line.charCodeAt(pos))) pos += 1
  const tagNameLower = line.slice(nameStart, pos).toLowerCase()
  // End-of-line right after `<a` means the tag continues after `\n` (multi-line open tag
  // like `<a\nhref="...">`), whereas tags like `<article>` or `<aside>` fail `tagNameLower === 'a'`.
  const followedBySpace = pos === len || line[pos] === ' ' || line[pos] === '\t'

  for (;;) {
    const wsStart = pos
    while (pos < len && (line[pos] === ' ' || line[pos] === '\t')) pos += 1
    const hadSpace = pos > wsStart
    if (pos >= len) return { end: -2, tagNameLower, followedBySpace }
    if (line[pos] === '>') return { end: pos + 1, tagNameLower, followedBySpace }
    if (line[pos] === '/' && pos + 1 < len && line[pos + 1] === '>') {
      return { end: pos + 2, tagNameLower, followedBySpace }
    }
    if (!hadSpace) return { end: -1, tagNameLower, followedBySpace }
    if (!isAttrNameStart(line.charCodeAt(pos))) return { end: -1, tagNameLower, followedBySpace }
    pos += 1
    while (pos < len && isAttrNameChar(line.charCodeAt(pos))) pos += 1
    const afterAttr = pos
    while (pos < len && (line[pos] === ' ' || line[pos] === '\t')) pos += 1
    if (pos < len && line[pos] === '=') {
      pos += 1
      while (pos < len && (line[pos] === ' ' || line[pos] === '\t')) pos += 1
      if (pos >= len) return { end: -2, tagNameLower, followedBySpace }
      const quote = line[pos]
      if (quote === '"' || quote === "'") {
        const close = line.indexOf(quote, pos + 1)
        if (close === -1) return { end: -2, tagNameLower, followedBySpace }
        pos = close + 1
      } else {
        const valStart = pos
        while (pos < len) {
          const ch = line[pos]
          if (ch === ' ' || ch === '\t' || ch === '"' || ch === "'" || ch === '=' || ch === '<' || ch === '>' || ch === '`') break
          pos += 1
        }
        if (pos === valStart) return { end: -1, tagNameLower, followedBySpace }
      }
    } else {
      pos = afterAttr
    }
  }
}

function findMatchingCodeSpanClose(line: string, from: number, tickCount: number): number {
  let i = from
  while (i < line.length) {
    if (line[i] === '`') {
      let run = 0
      while (i + run < line.length && line[i + run] === '`') run += 1
      if (run === tickCount) return i + run
      i += run
      continue
    }
    i += 1
  }
  return -1
}

// Tracks `marked`'s Lexer-level inline HTML states (`state.inLink` from `<a ...>`/`</a>`
// and `state.inRawBlock` from `<pre|code|kbd|script>`/`</...>`) that persist across
// paragraphs when an inline tag is left unclosed. Conservative asymmetry guarantees parity:
// unclosed backticks/comments/tags never suppress *opening* state, and only unambiguous
// top-level closing tags (outside 4-space/tab indented lines that may be indented code
// blocks) can *clear* state.
function scanInlineHtmlState(line: string, state: InlineHtmlState, allowClose: boolean): void {
  if (
    !state.anchorOpen
    && !state.rawBlockOpen
    && !state.maybeCodeSpanOpen
    && !state.maybeHtmlComment
    && !state.maybeInOpenTag
    && state.bracketDepth === 0
    && !line.includes('<')
    && !line.includes('`')
    && !line.includes('[')
  ) {
    return
  }

  let i = 0
  const len = line.length
  while (i < len) {
    const ch = line[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      let ticks = 0
      while (i + ticks < len && line[i + ticks] === '`') ticks += 1
      const closeEnd = !state.maybeCodeSpanOpen && !state.maybeHtmlComment && !state.maybeInOpenTag
        ? findMatchingCodeSpanClose(line, i + ticks, ticks)
        : -1
      if (closeEnd !== -1) {
        i = closeEnd
      } else {
        state.maybeCodeSpanOpen = true
        i += ticks
      }
      continue
    }
    if (ch === '[') {
      state.bracketDepth += 1
      i += 1
      continue
    }
    if (ch === ']') {
      if (state.bracketDepth > 0) state.bracketDepth -= 1
      i += 1
      continue
    }
    if (ch === '<') {
      if (line.startsWith('<!--', i)) {
        if (line[i + 4] === '>') {
          i += 5
          continue
        }
        if (line.startsWith('->', i + 4)) {
          i += 6
          continue
        }
        const closeComment = !state.maybeCodeSpanOpen && !state.maybeHtmlComment && !state.maybeInOpenTag
          ? line.indexOf('-->', i + 4)
          : -1
        if (closeComment !== -1) {
          i = closeComment + 3
          continue
        }
        state.maybeHtmlComment = true
        i += 4
        continue
      }
      if (i + 1 < len && line[i + 1] === '/') {
        const canClose = allowClose
          && !state.maybeCodeSpanOpen
          && !state.maybeHtmlComment
          && !state.maybeInOpenTag
          && state.bracketDepth === 0
        if (canClose) {
          if (state.anchorOpen && line.slice(i, i + 4).toLowerCase() === '</a>') {
            state.anchorOpen = false
            i += 4
            continue
          }
          if (state.rawBlockOpen) {
            const rawClose = RAW_INLINE_CLOSE_TAG.exec(line.slice(i))
            if (rawClose !== null) {
              state.rawBlockOpen = false
              i += rawClose[0].length
              continue
            }
          }
        }
        i += 2
        continue
      }
      const parsed = parseInlineOpenTag(line, i)
      if (parsed.end > i) {
        if (parsed.tagNameLower === 'a' && parsed.followedBySpace) {
          state.anchorOpen = true
        } else if (isRawInlineTagName(parsed.tagNameLower)) {
          state.rawBlockOpen = true
        }
        i = parsed.end
        continue
      }
      if (parsed.end === -2) {
        if (parsed.tagNameLower === 'a' && parsed.followedBySpace) {
          state.anchorOpen = true
        } else if (isRawInlineTagName(parsed.tagNameLower)) {
          state.rawBlockOpen = true
        }
        state.maybeInOpenTag = true
      }
    }
    i += 1
  }
}

function resetParagraphInlineState(state: InlineHtmlState): void {
  state.maybeCodeSpanOpen = false
  state.maybeHtmlComment = false
  state.maybeInOpenTag = false
  state.bracketDepth = 0
}

export function splitMarkdownBlocks(text: string): string[] | null {
  if (text === '') return null
  if (text.includes('\r') || text.includes('\ufeff')) return null

  const lines = text.split('\n')
  const starts: number[] = [0]
  for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1)
  const ends: number[] = []
  let fence: FenceState | null = null
  let previousBlank = true
  let inList = false
  let inParagraph = false
  let prevBqDepth = 0
  let previousLineIndented = false
  const inlineHtml: InlineHtmlState = {
    anchorOpen: false,
    rawBlockOpen: false,
    maybeCodeSpanOpen: false,
    maybeHtmlComment: false,
    maybeInOpenTag: false,
    bracketDepth: 0,
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (fence !== null) {
      const blankInside = BLANK.test(line)
      if (!blankInside && fence.indent > 0 && leadingSpaces(line) < fence.indent) return null
      if (fence.indent > 0) {
        const deepClose = INDENTED_FENCE_CLOSE.exec(line)
        if (deepClose !== null && deepClose[1][0] === fence.char && deepClose[1].length >= fence.length) return null
      }
      if (fenceClose(line, fence)) {
        const wasIndented = fence.indent > 0
        fence = null
        resetParagraphInlineState(inlineHtml)
        previousBlank = false
        inParagraph = false
        prevBqDepth = 0
        if (!wasIndented) inList = false
        previousLineIndented = wasIndented
      }
      continue
    }

    const blank = BLANK.test(line)
    if (!blank) {
      const stripped = stripContainerPrefixes(line)
      const opening = fenceOpen(line)
      if (opening !== null) {
        fence = opening
        resetParagraphInlineState(inlineHtml)
        inParagraph = false
        prevBqDepth = 0
        if (opening.indent === 0) inList = false
      } else {
        if (stripped !== line && fenceOpen(stripped) !== null) return null
      }
      if (opensLinkDefinitionStripped(stripped)) return null
      if (line.includes('[^') && FOOTNOTE_REFERENCE.test(line)) return null
      if (line.includes('<') && HTML_BLOCK_START.test(line)) return null
      if (line.includes(':::') && CONTAINER_DIRECTIVE.test(line)) return null
      const isListMarker = LIST_MARKER.test(line)
      const isUnindentedListDash = leadingSpaces(line) === 0 && inList && isListMarker
      if (!previousBlank && (SETEXT_EQUALS.test(line) || (SETEXT_DASHES.test(line) && !isUnindentedListDash))) return null
      if (opening === null) {
        const isHeading = ATX_HEADING.test(line)
        const isRule = !isHeading && THEMATIC_BREAK.test(line)
        if (isHeading || isRule) {
          if (leadingSpaces(line) === 0) inList = false
          resetParagraphInlineState(inlineHtml)
          if (isHeading) {
            scanInlineHtmlState(line, inlineHtml, true)
            resetParagraphInlineState(inlineHtml)
          }
          inParagraph = false
          prevBqDepth = 0
        } else {
          const container = inspectLineContainer(line)
          // Only skip inline HTML scanning when indentation and container context
          // unambiguously establish an indented code block under CommonMark/Marked:
          // - ordered markers other than `1.`/`1)` cannot interrupt a paragraph;
          // - lines with fewer `>` markers than an active nested quote paragraph
          //   are lazy paragraph continuations, not fresh code blocks.
          const isIndentedCode = !container.innerBlank
            && container.innerIndent >= 4
            && (
              container.hasListMarker
                ? (!inParagraph || (container.canInterruptParagraph && container.bqDepth >= prevBqDepth))
                : (container.bqDepth > 0
                  ? (!inParagraph || container.bqDepth > prevBqDepth)
                  : (!inList && !inParagraph))
            )
          if (isIndentedCode) {
            inParagraph = false
            prevBqDepth = container.bqDepth
          } else if (container.innerBlank) {
            resetParagraphInlineState(inlineHtml)
            inParagraph = false
            prevBqDepth = container.bqDepth
          } else {
            const mayBeIndentedCode = container.innerIndent >= 4 || leadingSpaces(line) >= 4 || line.startsWith('\t')
            scanInlineHtmlState(line, inlineHtml, !mayBeIndentedCode)
            inParagraph = true
            // Preserve the deeper quote depth across lazy continuations so subsequent
            // lines with fewer `>` markers are still recognized as paragraph continuations.
            prevBqDepth = Math.max(prevBqDepth, container.bqDepth)
          }
        }
        if (isListMarker) inList = true
      }
      previousBlank = false
      previousLineIndented = line.startsWith(' ') || line.startsWith('\t')
      continue
    }

    resetParagraphInlineState(inlineHtml)
    inParagraph = false
    prevBqDepth = 0
    if (index + 1 < lines.length && !BLANK.test(lines[index + 1])) {
      const next = lines[index + 1]
      const indented = next.startsWith(' ') || next.startsWith('\t')
      const isFinalLine = index + 1 === lines.length - 1
      const pendingOrderedMarker = isFinalLine && ORDERED_DIGIT_PREFIX.test(next)
      const continuesList = (LIST_MARKER.test(next) || pendingOrderedMarker) && (inList || previousLineIndented)
      if (!indented && !continuesList && !inlineHtml.anchorOpen && !inlineHtml.rawBlockOpen) {
        ends.push(starts[index + 1])
        inList = false
      }
    }
    previousBlank = true
  }

  if (ends.length === 0) return [text]
  const blocks: string[] = []
  let from = 0
  for (const end of ends) {
    blocks.push(text.slice(from, end))
    from = end
  }
  const rest = text.slice(from)
  if (rest !== '') blocks.push(rest)
  return blocks.length > 0 ? blocks : [text]
}

export const LEXED_KEPT = 400
export const STREAMING_BLOCKS_KEPT = 256
const lexed = new Map<string, Token[]>()
// Separate bounded LRU for closed leading blocks during streaming so streaming never
// writes to `lexed` and never evicts any of the 400 settled history entries.
const streamingBlocks = new Map<string, Token[]>()
// 1-slot memo for the live streaming document & trailing tail so `hasBlockContent()`
// and `<Markdown streaming />` in the same render share one parse without touching `lexed`,
// and long streaming replies (> STREAMING_BLOCKS_KEPT blocks) reuse unchanged committed
// prefix tokens in O(1) without thrashing the bounded `streamingBlocks` LRU.
interface StreamingDocMemo {
  text: string
  pieces: string[] | null
  committedTokens: Token[][]
  tokens: Token[]
}
let lastStreamingDoc: StreamingDocMemo | null = null
let lastStreamingTail: { text: string; tokens: Token[] } | null = null

function lexNonSpace(text: string): Token[] {
  return lexer(text).filter(token => token.type !== 'space')
}

function lruGet(cache: Map<string, Token[]>, key: string): Token[] | undefined {
  const kept = cache.get(key)
  if (kept === undefined) return undefined
  cache.delete(key)
  cache.set(key, kept)
  return kept
}

function lruSet(cache: Map<string, Token[]>, key: string, value: Token[], limit: number): void {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function lexCached(text: string): Token[] {
  const kept = lruGet(lexed, text)
  if (kept !== undefined) return kept
  const tokens = lexNonSpace(text)
  lruSet(lexed, text, tokens, LEXED_KEPT)
  return tokens
}

function lexStreamingCommittedBlock(block: string): Token[] {
  const kept = lruGet(streamingBlocks, block)
  if (kept !== undefined) return kept
  const existing = lexed.get(block)
  if (existing !== undefined) return existing
  const tokens = lexNonSpace(block)
  lruSet(streamingBlocks, block, tokens, STREAMING_BLOCKS_KEPT)
  return tokens
}

function lexEphemeralTail(tail: string): Token[] {
  const existing = lexed.get(tail) ?? streamingBlocks.get(tail)
  if (existing !== undefined) return existing
  if (lastStreamingTail !== null && lastStreamingTail.text === tail) return lastStreamingTail.tokens
  const tokens = lexNonSpace(tail)
  lastStreamingTail = { text: tail, tokens }
  return tokens
}

// Parse Markdown into non-space block tokens.
// Settled text uses the bounded LRU `lexed` cache. Streaming text splits closed leading
// blocks (cached in `streamingBlocks` so committed blocks keep stable Token references
// and never re-lex) from the mutable trailing tail, bypassing `lexed.set(...)` completely
// so streaming never evicts settled chat history from `lexed`.
export function blockTokensOf(text: string, streaming = false): Token[] {
  if (text === '') return []
  if (!streaming) {
    const tokens = lexCached(text)
    if (lastStreamingDoc !== null && lastStreamingDoc.text === text) {
      lastStreamingDoc = null
      lastStreamingTail = null
    }
    return tokens
  }
  if (lastStreamingDoc !== null && lastStreamingDoc.text === text) {
    return lastStreamingDoc.tokens
  }
  const pieces = splitMarkdownBlocks(text)
  let tokens: Token[]
  const committedTokens: Token[][] = []
  if (pieces === null || pieces.length <= 1) {
    tokens = lexEphemeralTail(text)
  } else {
    const prevPieces = lastStreamingDoc?.pieces ?? null
    const prevCommitted = lastStreamingDoc?.committedTokens ?? null
    tokens = []
    for (let i = 0; i < pieces.length - 1; i += 1) {
      const piece = pieces[i]
      let settled: Token[]
      if (
        prevPieces !== null
        && prevCommitted !== null
        && i < prevCommitted.length
        && prevPieces[i] === piece
      ) {
        settled = prevCommitted[i]
      } else {
        settled = lexStreamingCommittedBlock(piece)
      }
      committedTokens.push(settled)
      for (const token of settled) tokens.push(token)
    }
    const tailTokens = lexEphemeralTail(pieces[pieces.length - 1])
    for (const token of tailTokens) tokens.push(token)
  }
  lastStreamingDoc = { text, pieces, committedTokens, tokens }
  return tokens
}

// A message that has any block that lays out wider than its text (list, code,
// table, heading, rule, quote, image) needs the bubble's full width to wrap inside it.
export function hasBlockContent(text: string, streaming = false): boolean {
  return text !== '' && blockTokensOf(text, streaming).some(token => {
    if (token.type === 'space') return false
    if (token.type !== 'paragraph' && token.type !== 'text') return true
    const inlines = (token as { tokens?: Token[] }).tokens ?? []
    return splitParagraphImages(inlines).some(seg => seg.kind === 'image')
  })
}

export function lexedCacheSize(): number {
  return lexed.size
}

export function lexedCacheHas(text: string): boolean {
  return lexed.has(text)
}

export function streamingBlocksCacheSize(): number {
  return streamingBlocks.size
}

export function clearLexedCache(): void {
  lexed.clear()
  streamingBlocks.clear()
  lastStreamingDoc = null
  lastStreamingTail = null
}
