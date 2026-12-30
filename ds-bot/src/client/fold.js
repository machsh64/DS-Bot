import { createElement as h, useMemo, useState } from 'react'
import { t } from './i18n.js'
import { sliceMentionRefs } from '../shared/mentions.js'
import { visibleCharCount } from '../shared/text-count.js'
import { DEEP_VIEW_FENCE_LANGUAGES, DEEP_VIEW_HTML_FENCE_LANGUAGES, isDeepViewHtmlFenceLanguage } from '../deep-view/fence-languages.js'

// A message past FOLD_AT shows folded: its first lines, then "Show all". A Bot's reply in
// its own chat is what the user reads, so it folds only past FOLD_HUGE, where rendering
// all of it would slow the chat down.
export const FOLD_AT = { chars: 1500, lines: 25 }
export const FOLD_HUGE = { chars: 20_000, lines: Infinity }
const ALWAYS = { chars: -1, lines: 0 }
const PREVIEW_LINES = 10
const PREVIEW_CHARS = 600
const QUOTE_COMPACT_LINES = 3
const QUOTE_COMPACT_CHARS = 180
// CommonMark §5.1 blockquotes allow 0-3 leading spaces (used by DSH's quote rule);
// Desktop's UserMessageText matches column-0 `>` only.
const QUOTE_FAST_COMMONMARK = /^ {0,3}>/m
const QUOTE_LINE_COMMONMARK = /^ {0,3}>[ \t]?/
const QUOTE_FAST_COLUMN0 = /^>/m
const QUOTE_LINE_COLUMN0 = /^>[ \t]?/
// CommonMark §4.5: backtick fence info strings cannot contain backticks; tilde fences
// split their language token at whitespace.
const BACKTICK_FENCE_OPEN = /^ {0,3}(`{3,})[ \t]*([^\s`]*)(?:[ \t][^`]*)?$/
const TILDE_FENCE_OPEN = /^ {0,3}(~{3,})[ \t]*(\S*)/
// Registered interactive/visual card fences (both built-in Deep View and third-party dsh-ui).
const UI_FENCE_LANGUAGES = new Set([
  'dsh-ui',
  ...DEEP_VIEW_FENCE_LANGUAGES,
  ...DEEP_VIEW_HTML_FENCE_LANGUAGES,
])
// A closing fence is bare: a marker line carrying an info string (` ```js `) inside
// an open block is content, never a close.
const CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const stripCR = line => (line.endsWith('\r') ? line.slice(0, -1) : line)
const closes = (line, open) => {
  const marker = CLOSE.exec(stripCR(line))?.[1]
  return marker !== undefined && marker[0] === open[0] && marker.length >= open.length
}

function parseFenceOpen(line) {
  const clean = stripCR(line)
  const match = BACKTICK_FENCE_OPEN.exec(clean) ?? TILDE_FENCE_OPEN.exec(clean)
  if (match === null) return null
  const marker = match[1]
  const lang = (match[2] ?? '').toLowerCase()
  return { marker, lang, isUi: UI_FENCE_LANGUAGES.has(lang) }
}

// Scans Markdown fences in O(n) to check whether the message contains at least one
// complete (closed) UI card fence and measures the remaining non-UI prose/code length.
// A short prose lead plus a complete UI card stays unfolded up to FOLD_HUGE so its
// verbose HTML/JSON source never triggers auto-folding, while genuinely long prose
// around a card still folds cleanly without exposing raw UI source.
function analyzeUiFences(text) {
  if (typeof text !== 'string' || (!text.includes('```') && !text.includes('~~~'))) {
    return { hasCompleteUi: false, nonUiChars: typeof text === 'string' ? text.length : 0, nonUiLines: 0 }
  }
  const lines = text.split('\n')
  let open = null
  let hasCompleteUi = false
  let nonUiChars = 0
  let nonUiLines = 0
  let pendingChars = 0
  let pendingLines = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const span = line.length + (i > 0 ? 1 : 0)
    if (open === null) {
      const opened = parseFenceOpen(line)
      if (opened !== null) {
        open = opened
        if (opened.isUi) {
          pendingChars = span
          pendingLines = 1
        } else {
          nonUiChars += span
          nonUiLines += 1
        }
      } else {
        nonUiChars += span
        nonUiLines += 1
      }
    } else if (closes(line, open.marker)) {
      if (open.isUi) {
        hasCompleteUi = true
        pendingChars = 0
        pendingLines = 0
      } else {
        nonUiChars += span
        nonUiLines += 1
      }
      open = null
    } else if (open.isUi) {
      pendingChars += span
      pendingLines += 1
    } else {
      nonUiChars += span
      nonUiLines += 1
    }
  }
  if (open !== null && open.isUi) {
    nonUiChars += pendingChars
    nonUiLines += pendingLines
  }
  return { hasCompleteUi, nonUiChars, nonUiLines }
}

function shouldExemptUiMessage(text, limit) {
  if (limit !== FOLD_AT || text.length > FOLD_HUGE.chars) return false
  const info = analyzeUiFences(text)
  if (!info.hasCompleteUi) return false
  return info.nonUiChars <= limit.chars && info.nonUiLines <= limit.lines
}

function findFenceClose(lines, fromLine, openMarker) {
  for (let i = fromLine; i < lines.length; i += 1) {
    if (closes(lines[i], openMarker)) return i
  }
  return -1
}

function decodeBasicEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

function cleanTitle(raw) {
  const normalized = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (normalized === '') return undefined
  return normalized.length > 80 ? `${cutAt(normalized, 79)}…` : normalized
}

// Extracts a human-readable title from the start of a folded UI card fence so an
// oversized or attachment-truncated card that starts at line 0 never dumps raw HTML/JSON.
function extractUiFenceTitle(lang, content) {
  const sample = String(content ?? '').slice(0, 2000)
  if (sample.trim() === '') return undefined
  if (isDeepViewHtmlFenceLanguage(lang)) {
    const titleMatch = /<title\b[^>]*>([^<]{1,200})<\/title>/i.exec(sample)
    if (titleMatch) {
      const parsed = cleanTitle(decodeBasicEntities(titleMatch[1]))
      if (parsed) return parsed
    }
    const headingMatch = /<h[12]\b[^>]*>([\s\S]{1,300}?)<\/h[12]>/i.exec(sample)
    if (headingMatch) {
      const parsed = cleanTitle(decodeBasicEntities(headingMatch[1].replace(/<[^>]+>/g, ' ')))
      if (parsed) return parsed
    }
    return undefined
  }
  const langMatch = /^[ \t]*title[ \t]*=[ \t]*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/m.exec(sample)
  if (langMatch) {
    if (langMatch[1] !== undefined) {
      try {
        const parsed = JSON.parse(`"${langMatch[1]}"`)
        if (typeof parsed === 'string') return cleanTitle(parsed)
      } catch { /* fall through */ }
    } else if (langMatch[2] !== undefined) {
      return cleanTitle(langMatch[2].replace(/\\(.)/g, (_, ch) => (ch === 'n' ? ' ' : ch === 't' ? ' ' : ch)))
    }
  }
  const jsonMatch = /"title"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(sample)
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(`"${jsonMatch[1]}"`)
      if (typeof parsed === 'string') return cleanTitle(parsed)
    } catch { /* fall through */ }
  }
  return undefined
}

// Cuts `text` at `end` code units, backing up one when the last character is a
// high surrogate so an emoji is not split in half.
function cutAt(text, end) {
  const code = text.charCodeAt(end - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end)
}

// More than `max` lines, counted only as far as needed.
function moreLines(text, max) {
  let lines = 1
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
    if (++lines > max) return true
  }
  return false
}

// The fence a preview cut left open: its marker, line index, language, and whether
// it is a registered UI card fence.
function openedFence(lines) {
  let open = null
  for (let i = 0; i < lines.length; i += 1) {
    if (open === null) {
      const parsed = parseFenceOpen(lines[i])
      if (parsed !== null) open = { ...parsed, line: i }
    } else if (closes(lines[i], open.marker)) {
      open = null
    }
  }
  return open
}

// The block a preview's cut fence opens, read whole from the unfolded text: the
// lines between the fence and its close (or the end when it never closes), so a
// copy of the partly shown block does not stop at the fold. An indented opening
// fence indents its content the same way, and that indent is not the block's.
function blockCode(body, fenceLine, open) {
  const lines = body.split('\n')
  const indent = /^ */.exec(lines[fenceLine])[0].length
  const code = []
  for (let i = fenceLine + 1; i < lines.length; i += 1) {
    if (closes(lines[i], open)) break
    code.push(lines[i].replace(new RegExp(`^ {0,${indent}}`), ''))
  }
  return code.join('\n')
}

// Splits `body` into ordered blockquote (`> ...`, outside fenced code blocks) and
// non-quote segments with exact UTF-16 offsets, scoring each nonblank quote block by
// its compact rendered footprint (1-line chip in DSH, 3-line clamp in desktop app).
function compactQuoteSegments(body, allowIndent = true) {
  const quoteLineRe = allowIndent ? QUOTE_LINE_COMMONMARK : QUOTE_LINE_COLUMN0
  const lines = []
  let pos = 0
  let open = null
  while (pos <= body.length) {
    const nl = body.indexOf('\n', pos)
    const end = nl === -1 ? body.length : nl
    const raw = body.slice(pos, end)
    const lineNoCr = stripCR(raw)
    let isFence = false
    if (open !== null) {
      if (closes(lineNoCr, open)) { open = null; isFence = true }
    } else {
      const parsed = parseFenceOpen(lineNoCr)
      if (parsed !== null) { open = parsed.marker; isFence = true }
    }
    const qMatch = open !== null || isFence ? null : quoteLineRe.exec(lineNoCr)
    lines.push({
      start: pos,
      end,
      isQuote: qMatch !== null,
      quoteContent: qMatch !== null ? lineNoCr.slice(qMatch[0].length) : '',
      rawLen: end - pos,
    })
    if (nl === -1) break
    pos = nl + 1
  }

  const segments = []
  let i = 0
  while (i < lines.length) {
    if (lines[i].isQuote) {
      const startIdx = i
      let hasText = false
      let rawChars = 0
      while (i < lines.length && lines[i].isQuote) {
        if (lines[i].quoteContent.trim() !== '') hasText = true
        rawChars += lines[i].quoteContent.length + (i > startIdx ? 1 : 0)
        i += 1
      }
      if (hasText) {
        segments.push({
          kind: 'quote',
          start: lines[startIdx].start,
          end: lines[i - 1].end,
          lines: Math.min(i - startIdx, QUOTE_COMPACT_LINES),
          chars: Math.min(rawChars, QUOTE_COMPACT_CHARS),
        })
        continue
      }
      i = startIdx
    }
    const startIdx = i
    while (i < lines.length) {
      if (lines[i].isQuote) {
        let j = i
        let hasText = false
        while (j < lines.length && lines[j].isQuote) {
          if (lines[j].quoteContent.trim() !== '') hasText = true
          j += 1
        }
        if (hasText) break
        i = j
        continue
      }
      i += 1
    }
    const segLines = lines.slice(startIdx, i)
    segments.push({
      kind: 'body',
      start: segLines[0].start,
      end: segLines.at(-1).end,
      lineItems: segLines,
      lines: segLines.length,
      chars: segLines.at(-1).end - segLines[0].start,
    })
  }
  return segments
}

// Quote-aware preview: returns `null` when compact quotes keep the message within `limit`,
// a prefix `head` keeping intact quote blocks when folding is still needed, or `undefined`
// to fall back to the raw cut.
function compactQuotePreview(body, limit, leadingChars = 0, leadingLines = 0, allowIndent = true) {
  const segments = compactQuoteSegments(body, allowIndent)
  if (!segments.some(seg => seg.kind === 'quote')) return undefined
  let totalLines = leadingLines
  let totalChars = leadingChars
  for (const seg of segments) {
    totalLines += seg.lines
    totalChars += seg.chars
  }
  if (totalChars <= limit.chars && totalLines <= limit.lines) return null

  let linesLeft = PREVIEW_LINES
  let charsLeft = PREVIEW_CHARS
  let cutEnd = 0
  let hasContent = false
  for (const seg of segments) {
    if (linesLeft <= 0 || charsLeft <= 0) break
    if (seg.kind === 'quote') {
      if (hasContent && (seg.lines > linesLeft || seg.chars > charsLeft)) break
      cutEnd = seg.end
      linesLeft -= seg.lines
      charsLeft -= seg.chars
      hasContent = true
      continue
    }
    let tookLineInSeg = false
    for (const ln of seg.lineItems) {
      if (linesLeft <= 0) break
      const isBlank = ln.rawLen === 0 || body.slice(ln.start, ln.end).trim() === ''
      if (isBlank) {
        if (!hasContent) continue
        if (ln.rawLen > charsLeft) {
          charsLeft = 0
          break
        }
        cutEnd = ln.end
        charsLeft -= ln.rawLen
        linesLeft -= 1
        continue
      }
      const need = ln.rawLen + (tookLineInSeg ? 1 : 0)
      if (need <= charsLeft) {
        cutEnd = ln.end
        charsLeft -= need
        linesLeft -= 1
        hasContent = true
        tookLineInSeg = true
      } else {
        if (!tookLineInSeg && charsLeft > 0) {
          cutEnd = cutAt(body, ln.start + charsLeft).length
          hasContent = true
        }
        charsLeft = 0
        break
      }
    }
  }
  const head = body.slice(0, cutEnd).replace(/[ \t\r\n]+$/, '')
  // Compare against `body.length` (not `body.trimEnd().length`): when trailing blank lines
  // or spaces pushed the message past `limit`, stripping them in `head` is what folding hides,
  // mirroring `leadingChars > 0` without falling back to a raw 600-char mid-quote cut.
  if (head === '' || (leadingChars === 0 && head.length >= body.length)) return undefined
  return head
}

// The preview `head` plus `code`, the whole block its cut fence opens (null when
// the cut does not sit inside a fence).
export function foldView(text, limit = FOLD_AT, markdown = true, options = {}) {
  const { cut = false, compactQuotes = false } = options && typeof options === 'object'
    ? options
    : { compactQuotes: options ?? false }
  if (text.length <= limit.chars && !moreLines(text, limit.lines)) return null
  // Blank lines first: the preview starts at the first visible character. An
  // all-blank message has nothing to preview, so it does not fold at all.
  const body = text.replace(/^(\s*\n)+/, '')
  if (body.trim() === '') return null
  const start = text.length - body.length
  let head
  let usedCompactQuotes = false
  const allowIndent = compactQuotes !== 'column0'
  const quoteFastRe = allowIndent ? QUOTE_FAST_COMMONMARK : QUOTE_FAST_COLUMN0
  if (compactQuotes && !cut && limit !== ALWAYS && text.length <= FOLD_HUGE.chars && quoteFastRe.test(body)) {
    let leadingLines = 0
    for (let at = text.indexOf('\n'); at !== -1 && at < start; at = text.indexOf('\n', at + 1)) leadingLines += 1
    const quoted = compactQuotePreview(body, limit, start, leadingLines, allowIndent)
    if (quoted === null) return null
    if (typeof quoted === 'string') { head = quoted; usedCompactQuotes = true }
  }
  if (head === undefined) {
    head = body.split('\n', PREVIEW_LINES).join('\n')
    if (head.length > PREVIEW_CHARS) {
      const cutPos = head.lastIndexOf('\n', PREVIEW_CHARS)
      head = cutAt(head, cutPos > 0 ? cutPos : PREVIEW_CHARS)
    }
    if (head.trim() === '') head = cutAt(body, PREVIEW_CHARS)
  }
  if (!markdown) return { head, start }
  let opened = openedFence(head.split('\n'))
  if (opened !== null && !opened.isUi && head.split('\n').slice(opened.line + 1).join('').trim() === '') {
    // Expand an empty non-UI fence preview before UI-fence handling so if pulling up to
    // PREVIEW_CHARS crosses into a subsequent UI fence, the UI guard below still catches it.
    const pullEnd = usedCompactQuotes ? Math.min(body.length, head.length + PREVIEW_CHARS) : PREVIEW_CHARS
    head = cutAt(body, pullEnd)
    opened = openedFence(head.split('\n'))
  }
  if (opened !== null && opened.isUi) {
    const headLines = head.split('\n')
    const prose = headLines.slice(0, opened.line).join('\n').replace(/[ \t\r\n]+$/, '')
    if (prose !== '') {
      // Stop cleanly before the UI fence instead of slicing raw HTML/JSON into a code block.
      return { start, head: prose, fade: false }
    }
    const bodyLines = body.split('\n')
    const closeLine = findFenceClose(bodyLines, opened.line + 1, opened.marker)
    if (closeLine !== -1) {
      const closedBlock = bodyLines.slice(0, closeLine + 1).join('\n')
      if (closedBlock.length <= FOLD_HUGE.chars) {
        const hasTrailing = bodyLines.slice(closeLine + 1).some(line => line.trim() !== '')
        if (!hasTrailing && !cut) return null
        // Message opens directly with a complete UI card followed by long prose: keep
        // the closed card intact so the collapsed preview renders the real card.
        return { start, head: closedBlock, fade: false }
      }
      const uiTitle = extractUiFenceTitle(opened.lang, bodyLines.slice(opened.line + 1, closeLine).join('\n'))
      return { start, head: '', uiFolded: true, ...(uiTitle ? { uiTitle } : {}), fade: false }
    }
    if (cut) {
      const uiTitle = extractUiFenceTitle(opened.lang, bodyLines.slice(opened.line + 1).join('\n'))
      return { start, head: '', uiFolded: true, ...(uiTitle ? { uiTitle } : {}), fade: false }
    }
    // Unclosed non-cut UI fence starting at line 0: fall through to raw preview so
    // malformed/incomplete messages still show their beginning (#520).
  }
  if (opened !== null && head.split('\n').slice(opened.line + 1).join('').trim() === '') {
    // The cut kept only the fence marker (a card opening like ```dsh-ui on
    // its own line): an empty fence renders nothing, so pull the start of
    // the fenced text in as the preview instead.
    const pullEnd = usedCompactQuotes ? Math.min(body.length, head.length + PREVIEW_CHARS) : PREVIEW_CHARS
    head = cutAt(body, pullEnd)
    opened = openedFence(head.split('\n'))
  }
  if (opened === null) return { head, start }
  // A fence the preview cut open loses its language tag: a downstream
  // renderer (dsh-ui cards) would otherwise claim the half message and the
  // expansion remounts its subtree looking like a no-op.
  const lines = head.split('\n')
  lines[opened.line] = opened.marker
  return {
    start,
    head: `${lines.join('\n')}\n${opened.marker}`,
    // The markdown before the block and the part of the block the preview
    // keeps: the half block is drawn outside the host's Markdown, whose own
    // copy control would hold only the part shown.
    prose: lines.slice(0, opened.line).join('\n'),
    codeHead: lines.slice(opened.line + 1).join('\n'),
    code: blockCode(body, opened.line, opened.marker),
  }
}

// The line a long message that went as a file starts with (the host's attachLong) is
// for the model; the chat shows "Show all" instead.
export { stripLongNote } from '../shared/assistant-text.js'
export { visibleCharCount } from '../shared/text-count.js'

// `shown`: the text to show now; `control`: what goes under it (null for a short text).
// `whole`, when `text` is only the start of the message: its `length`, optional
// `displayLength` (visible character count without Markdown markup), and `load()`,
// which reads it whole ({ text, whole }). `live`: still streaming, never folded.
// `markdown`: false for plain text.
export function useFold(text, { limit = FOLD_AT, whole, live = false, markdown = true, mentionRefs, compactQuotes = false } = {}) {
  const [open, setOpen] = useState(false)
  const [read, setRead] = useState()
  const cut = whole !== undefined && whole.length > text.length
  const effectiveLimit = !cut && markdown && shouldExemptUiMessage(text, limit)
    ? FOLD_HUGE
    : limit
  // A message kept only in part folds whatever the length of its start.
  const view = useMemo(
    () => (live ? null : foldView(text, cut ? ALWAYS : effectiveLimit, markdown, { cut, compactQuotes })),
    [text, live, effectiveLimit, markdown, cut, compactQuotes],
  )
  // Legacy records without `displayLength` fall back to raw `whole.length`, while
  // locally unfolded prefixes always count visible characters.
  const visibleCount = useMemo(() => {
    if (view === null) return 0
    if (cut) return Number.isFinite(whole?.displayLength) ? whole.displayLength : whole.length
    return visibleCharCount(text, { markdown })
  }, [view, cut, whole?.displayLength, whole?.length, text, markdown])
  const loaded = typeof read?.text === 'string' ? read : undefined
  const loadedCount = useMemo(
    () => (loaded !== undefined && !loaded.whole && loaded.text.length > text.length
      ? visibleCharCount(loaded.text, { markdown })
      : null),
    [loaded, text.length, markdown],
  )
  if (view === null) return { shown: text, control: null, shownMentionRefs: mentionRefs }
  // Expansion and copying share the same full text, including attachment posts.
  const readWhole = async () => {
    if (typeof read?.text === 'string') return read
    setRead('loading')
    const value = await Promise.resolve().then(() => whole.load?.()).catch(() => undefined) ?? { whole: false }
    setRead(value)
    return value
  }
  const code = view.code === undefined ? undefined : !cut ? view.code : async () => {
    const loaded = await readWhole()
    const full = loaded.whole === true ? foldView(loaded.text, ALWAYS, markdown, { cut: false })?.code : undefined
    if (full === undefined) throw new Error('Could not read the whole code block')
    return full
  }
  const shown = code === undefined ? view.head : view.prose
  const count = visibleCount.toLocaleString()
  if (!open) {
    const show = async () => {
      setOpen(true)
      if (cut) await readWhole()
    }
    return {
      shown,
      folded: true,
      fade: view.fade !== false,
      ...(view.uiFolded ? { uiPlaceholder: { title: view.uiTitle } } : {}),
      code,
      codeHead: view.codeHead,
      shownMentionRefs: sliceMentionRefs(mentionRefs, view.start, view.start + shown.length),
      control: h('span', { className: 'bt-fold' }, h('button', { type: 'button', className: 'bt-more', onClick: show }, t('Show all · {count} characters', { count }))),
    }
  }
  const note = !cut || read === undefined || read === 'loading' || loaded?.whole ? null
    : loadedCount !== null
      ? t('Showing the first {count} characters', { count: loadedCount.toLocaleString() })
      : t('Only the start of this message is kept here')
  return {
    shown: loaded?.text ?? text,
    shownMentionRefs: loaded === undefined ? mentionRefs : whole?.mentionRefs ?? mentionRefs,
    control: h('span', { className: 'bt-fold' },
      note ? h('span', { className: 'bt-fold-note' }, note) : null,
      h('button', { type: 'button', className: 'bt-more', onClick: () => setOpen(false) }, t('Show less'))),
  }
}
