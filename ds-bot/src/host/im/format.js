// Outbound text for IM platforms. Bots write Markdown; each platform adapter turns it
// into what the platform renders (Telegram HTML) or plain text, and cuts it at the
// platform's per-message limit without breaking inside a code fence when it can help it.

import { inlineCodeRanges } from '../markdown-code.js'

const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
// A destination may hold balanced parentheses (".../wiki/Foo_(bar)", CommonMark's own
// rule for links without the <...> form). Stopping at the first ")" cut such a URL one
// character short and left the real ")" in the message as stray text.
const INLINE_LINK = /\[([^\]]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g
const LINK_MARKER = '\x01'
const LINK_ESCAPE = LINK_MARKER.repeat(2)
const LINK_RESTORE = new RegExp(`${LINK_MARKER}(?:${LINK_MARKER}|(\\d+)${LINK_MARKER})`, 'g')

// Inline Markdown inside one line or block: `code`, **bold**, _italic_, ~~strike~~,
// [label](url). Code spans are pulled out first so markers inside them stay literal.
function withCodeSpans(line, renderCode, renderInline) {
  if (!line.includes('`')) return renderInline(line)
  const spans = []
  let kept = ''
  let at = 0
  for (const [start, end] of inlineCodeRanges(line)) {
    let bodyStart = start + 1
    while (line[bodyStart] === '`') bodyStart += 1
    const width = bodyStart - start
    let code = line.slice(bodyStart, end - width)
    // Multi-backtick spans can use one space on each side to pad literal backticks.
    // Keep the existing treatment of spaces in single-backtick spans.
    if (width > 1 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) code = code.slice(1, -1)
    kept += line.slice(at, start) + `\x00${spans.length}\x00`
    spans.push(renderCode(code))
    at = end
  }
  return renderInline(kept + line.slice(at)).replace(/\u0000(\d+)\u0000/g, (_all, index) => spans[Number(index)])
}

// Keep link destinations out of the emphasis matches without changing their labels.
function withLinkDestinations(line, render) {
  const destinations = []
  const keep = value => {
    destinations.push(value.replaceAll(LINK_ESCAPE, LINK_MARKER))
    return `${LINK_MARKER}${destinations.length - 1}${LINK_MARKER}`
  }
  // Double literal markers first so the restore pass can tell them from URL indices.
  return render(line.replaceAll(LINK_MARKER, LINK_ESCAPE), keep)
    .replace(LINK_RESTORE, (_token, index) => index === undefined ? LINK_MARKER : destinations[Number(index)])
}

function inlineHtml(line) {
  return withCodeSpans(line, code => `<code>${escapeHtml(code)}</code>`, kept =>
    withLinkDestinations(kept, (marked, keep) => escapeHtml(marked)
      .replace(INLINE_LINK, (_all, label, escapedUrl) => `<a href="${keep(escapedUrl.replace(/"/g, '&quot;'))}">${label}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/__([^_]+)__/g, '<b>$1</b>')
      .replace(/\*([^*]+)\*/g, '<i>$1</i>')
      .replace(/\b_([^_]+)_\b/g, '<i>$1</i>')
      .replace(/~~([^~]+)~~/g, '<s>$1</s>')))
}

function boldInlineHtml(line) {
  const html = inlineHtml(line).replace(/<\/?b>/g, '')
  const tags = []
  let rendered = ''
  let segment = ''
  let hasText = false
  let at = 0
  for (const match of html.matchAll(/<code>[\s\S]*?<\/code>|<a href="[^"]*">|<\/?[ais]>/g)) {
    const text = html.slice(at, match.index)
    const tag = match[0]
    segment += text
    hasText ||= text !== ''
    if (tag.startsWith('<code>') && tags.some(open => open.startsWith('<a '))) {
      segment += tag.slice('<code>'.length, -'</code>'.length)
      hasText = true
    } else if (tag.startsWith('<code>')) {
      if (hasText) rendered += '<b>' + segment + tags.slice().reverse().map(open => '</' + open[1] + '>').join('') + '</b>'
      rendered += tag
      segment = tags.join('')
      hasText = false
    } else {
      if (tag[1] === '/') tags.pop()
      else tags.push(tag)
      segment += tag
    }
    at = match.index + tag.length
  }
  const tail = html.slice(at)
  return hasText || tail !== '' ? rendered + '<b>' + segment + tail + '</b>' : rendered
}

function stripInlineFormatting(line) {
  return withLinkDestinations(line, (marked, keep) => marked
    .replace(INLINE_LINK, (_all, label, url) => (label === url ? keep(url) : `${label} (${keep(url)})`))
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\b_([^_]+)_\b/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1'))
}

const inlinePlain = line => withCodeSpans(line, code => code, stripInlineFormatting)

const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const LIST_ITEM_PREFIX = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+|$)/

function lineIndentCols(line) {
  let cols = 0
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === ' ') cols += 1
    else if (line[i] === '\t') cols += 4 - (cols % 4)
    else break
  }
  return cols
}

function stripUpToSpaces(line, maxSpaces) {
  if (maxSpaces <= 0) return line
  let cut = 0
  while (cut < maxSpaces && cut < line.length && line[cut] === ' ') cut += 1
  return cut === 0 ? line : line.slice(cut)
}

function advanceCols(cols, text) {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\t') cols += 4 - (cols % 4)
    else cols += 1
  }
  return cols
}

function stripUpToCols(line, maxCols) {
  if (maxCols <= 0) return line
  let cols = 0
  let i = 0
  while (i < line.length && cols < maxCols) {
    if (line[i] === ' ') cols += 1
    else if (line[i] === '\t') cols += 4 - (cols % 4)
    else break
    i += 1
  }
  return line.slice(i)
}

function containerQuoteDepth(line, listIndent = 0) {
  let rest = stripUpToCols(line, listIndent)
  let depth = 0
  for (;;) {
    const match = /^ {0,3}>[ \t]?/.exec(rest)
    if (match === null) break
    depth += 1
    rest = rest.slice(match[0].length)
  }
  return depth
}

// Linear O(n) container-prefix scanner for blockquotes (`>`) and list markers
// (`-`, `+`, `*`, `1.`, `1)`). Avoids nested-quantifier regex backtracking on
// pathological lines like `"> ".repeat(100) + "`"`.
function scanContainerPrefix(line) {
  let pos = 0
  let listIndent = 0
  let quoteDepth = 0
  let matched = false
  const len = line.length
  const skipWs = (from) => {
    let i = from
    while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1
    return i
  }
  while (pos < len) {
    const afterWs = skipWs(pos)
    if (afterWs >= len) break
    const ch = line[afterWs]
    if (ch === '>') {
      matched = true
      quoteDepth += 1
      pos = skipWs(afterWs + 1)
      continue
    }
    let markerEnd = -1
    if (ch === '-' || ch === '+' || ch === '*') {
      markerEnd = afterWs + 1
    } else if (ch >= '0' && ch <= '9') {
      let d = afterWs
      while (d < len && line[d] >= '0' && line[d] <= '9') d += 1
      if (d < len && (line[d] === '.' || line[d] === ')')) markerEnd = d + 1
    }
    if (markerEnd !== -1) {
      const afterPad = skipWs(markerEnd)
      if (afterPad > markerEnd) {
        matched = true
        if (quoteDepth === 0) {
          const startCols = advanceCols(listIndent, line.slice(pos, markerEnd))
          const padCols = advanceCols(startCols, line.slice(markerEnd, afterPad)) - startCols
          listIndent = startCols + (padCols >= 5 ? 1 : padCols)
        }
        pos = afterPad
        continue
      }
    }
    break
  }
  return { matched, pos, listIndent, quoteDepth }
}

function matchContainerFenceClose(line) {
  const scan = scanContainerPrefix(line)
  let pos = scan.pos
  while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1
  const close = /^(`{3,}|~{3,})[ \t]*$/.exec(line.slice(pos))
  return close === null ? null : { ch: close[1][0], len: close[1].length }
}

// One Markdown document as blocks: fenced code stays a block of its own so chunking
// can keep it whole; the rest splits on blank lines. Supports CommonMark 0-3 leading
// spaces and both backtick and tilde fences, while bounding list-nested fences to the
// list item so an unclosed fence inside a list never pairs with a later independent fence.
function blocks(markdown) {
  const out = []
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n')
  let at = 0
  let buffer = []
  const listIndents = []
  let containerFence = null
  const flush = () => {
    if (buffer.length > 0) out.push({ kind: 'text', lines: buffer })
    buffer = []
  }
  while (at < lines.length) {
    const line = lines[at]
    if (containerFence !== null) {
      if (line.trim() === '') {
        if (containerFence.quoteDepth > 0) containerFence = null
        else containerFence.sawBlank = true
        flush()
        at += 1
        continue
      }
      const exitedQuote = containerFence.quoteDepth > 0
        && containerQuoteDepth(line, containerFence.listIndent) < containerFence.quoteDepth
      const exitedList = containerFence.quoteDepth === 0
        && containerFence.sawBlank
        && lineIndentCols(line) < containerFence.listIndent
      if (exitedQuote || exitedList) {
        containerFence = null
        if (exitedList) {
          const cols = lineIndentCols(line)
          while (listIndents.length > 0 && cols < listIndents.at(-1)) listIndents.pop()
        }
      } else {
        containerFence.sawBlank = false
        buffer.push(line)
        const close = matchContainerFenceClose(line)
        if (close !== null && close.ch === containerFence.ch && close.len >= containerFence.len) {
          containerFence = null
        }
        at += 1
        continue
      }
    }
    const fence = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)
    const isBacktick = fence !== null && fence[2][0] === '`'
    if (fence !== null && (!isBacktick || !fence[3].includes('`'))) {
      flush()
      const [, indentStr, marker, info] = fence
      const indent = indentStr.length
      while (listIndents.length > 0 && indent < listIndents.at(-1)) listIndents.pop()
      const boundedListIndent = listIndents.length > 0 ? listIndents.at(-1) : 0
      let close = at + 1
      let closedByFence = false
      let sawBlank = false
      let blankStart = -1
      while (close < lines.length) {
        const candidate = lines[close]
        const ending = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(candidate)
        if (ending !== null && ending[1][0] === marker[0] && ending[1].length >= marker.length) {
          closedByFence = true
          break
        }
        if (boundedListIndent > 0) {
          if (candidate.trim() === '') {
            if (!sawBlank) blankStart = close
            sawBlank = true
          } else if (sawBlank && lineIndentCols(candidate) < boundedListIndent) {
            close = blankStart
            while (listIndents.length > 0 && lineIndentCols(candidate) < listIndents.at(-1)) listIndents.pop()
            break
          } else {
            sawBlank = false
          }
        }
        close += 1
      }
      const body = lines.slice(at + 1, close).map(entry => stripUpToSpaces(entry, indent))
      // The rest of the info string is metadata, for example "js title=demo.js".
      out.push({ kind: 'code', lang: info.trim().split(/\s+/, 1)[0], lines: body, open: true })
      at = closedByFence ? close + 1 : close
      continue
    }
    if (line.trim() === '') {
      flush()
    } else {
      const cols = lineIndentCols(line)
      if (buffer.length === 0) {
        while (listIndents.length > 0 && cols < listIndents.at(-1)) listIndents.pop()
      }
      if (!THEMATIC_BREAK.test(line)) {
        const item = LIST_ITEM_PREFIX.exec(line)
        if (item !== null) {
          const markerCols = lineIndentCols(item[1]) + (item[0].length - item[1].length - item[2].length)
          const padCols = item[2].length === 0 ? 1 : lineIndentCols(item[2])
          const nextIndent = markerCols + (padCols >= 5 ? 1 : padCols)
          while (listIndents.length > 0 && nextIndent <= listIndents.at(-1)) listIndents.pop()
          listIndents.push(nextIndent)
        }
      }
      const openedContainer = matchContainerFenceOpen(line, { includeIndented: false })
      if (openedContainer !== null) {
        containerFence = openedContainer
      }
      buffer.push(line)
    }
    at += 1
  }
  flush()
  return out
}

const codeHtmlOpen = lang => lang ? `<pre><code class="language-${escapeHtml(lang)}">` : '<pre><code>'
const renderCodeHtml = block => `${codeHtmlOpen(block.lang)}${escapeHtml(block.lines.join('\n'))}</code></pre>`

const renderPlain = block => (block.kind === 'code' ? block.lines.join('\n') : block.lines.map(inlinePlain).join('\n'))

const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+(.+?)\s*$/
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
const TABLE_DELIMITER = /^:?-+:?$/
const INDENTED_FENCE_OPEN = /^( {4,}|\t+)(`{3,}|~{3,})(.*)$/

function tableCells(line) {
  if (/^ {0,3}[\t>]|^ {4}/.test(line) || ATX_HEADING.test(line)) return undefined
  const cells = ['']
  for (const part of line.trim().match(/\\.|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|[^\\`|]+|`+|\\|\|/g) ?? []) {
    if (part === '|') cells.push('')
    else cells[cells.length - 1] += part.replace(/\\./g, escape => escape === '\\|' ? '|' : escape)
  }
  if (cells.length === 1) return undefined
  const leadingPipe = cells[0] === ''
  const trailingPipe = cells.at(-1) === ''
  if (leadingPipe) cells.shift()
  if (trailingPipe) cells.pop()
  return { cells: cells.map(cell => cell.trim()), leadingPipe, trailingPipe }
}

function tableRow(line, header) {
  if (LIST_ITEM.test(line)) return undefined
  const row = tableCells(line)
  if (row === undefined || header === undefined) return row
  return row.cells.length === header.cells.length
    && (!header.leadingPipe || row.leadingPipe)
    && (!header.trailingPipe || row.trailingPipe) ? row : undefined
}

const renderLine = line => ({ html: inlineHtml(line), text: inlinePlain(line) })

function telegramLines(lines, formattable, limit) {
  const rendered = []
  const canFormat = at => at < lines.length && formattable[at] === true
  const tableLine = at => (canFormat(at) ? lines[at] : '')
  const fits = ({ html, text }) => points(html) <= limit && points(text) <= limit
  const renderTableRow = (headers, row) => headers.map((header, index) => {
    const label = row === undefined ? header : header + ':'
    const value = row?.[index] ?? ''
    return {
      html: '• ' + boldInlineHtml(label) + (value ? ' ' + inlineHtml(value) : ''),
      text: '• ' + inlinePlain(label) + (value ? ' ' + inlinePlain(value) : ''),
    }
  })
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]
    if (!canFormat(at)) {
      rendered.push(renderLine(line))
      continue
    }
    const next = tableLine(at + 1)
    if (next.includes('-')) {
      const delimiters = tableCells(next)?.cells
      if (delimiters?.length > 0 && delimiters.every(cell => TABLE_DELIMITER.test(cell))) {
        const header = tableRow(line)
        if (header?.cells.length === delimiters.length) {
          const start = at
          const rows = []
          at += 1
          let row = tableRow(tableLine(at + 1), header)
          if (row === undefined) rows.push(renderTableRow(header.cells))
          while (row !== undefined) {
            at += 1
            rows.push(renderTableRow(header.cells, row.cells))
            row = tableRow(tableLine(at + 1), header)
          }
          const original = lines.slice(start, at + 1).map(renderLine)
          const convertedRows = rows.map((cells, index) => ({
            html: cells.map(cell => cell.html).join('\n'),
            text: cells.map(cell => cell.text).join('\n'),
            ...(index > 0 ? { blankBefore: true } : {}),
          }))
          const converted = {
            html: convertedRows.map(entry => entry.html).join('\n\n'),
            text: convertedRows.map(entry => entry.text).join('\n\n'),
          }
          if (original.every(fits) && convertedRows.every(fits)) {
            if (fits(converted)) rendered.push(converted)
            else for (const entry of convertedRows) rendered.push(entry)
          } else {
            for (const raw of original) rendered.push(raw)
          }
          continue
        }
      }
    }
    const original = renderLine(line)
    const heading = ATX_HEADING.exec(line)
    if (heading !== null && !/^#+$/.test(heading[1]) && fits(original)) {
      const content = heading[1].replace(/[ \t]+#+$/, '')
      const converted = { html: boldInlineHtml(content), text: inlinePlain(content) }
      if (fits(converted)) {
        rendered.push(converted)
        continue
      }
    }
    rendered.push(original)
  }
  return rendered
}

export function toPlain(markdown) {
  return blocks(markdown).map(renderPlain).join('\n')
}

const points = text => Array.from(text).length

const HTML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' }
export const unescapeTelegramHtml = text => text.replace(/&(?:amp|lt|gt|quot);/g, entity => HTML_ENTITIES[entity])
export const telegramHtmlText = html => unescapeTelegramHtml(html.replace(/<[^>]*>/g, ''))

const telegramSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export const telegramGraphemes = text => telegramSegmenter.segment(text)
export const telegramGraphemeEnds = text =>
  new Set(Array.from(telegramGraphemes(text), ({ index, segment }) => index + segment.length))
export function telegramPrefixEnd(text, limit) {
  let used = 0
  let end = 0
  for (const { index, segment } of telegramGraphemes(text)) {
    used += points(segment)
    if (used > limit) break
    end = index + segment.length
  }
  return end
}

// TDLib treats format controls, Braille blank, object replacement and supplementary
// tags as empty even where JS trim() would leave them.
// Prepended_Concatenation_Mark characters are visible despite their Cf category.
const PREPENDED_MARK = /[\u0600-\u0605\u06DD\u070F\u0890-\u0891\u08E2\u{110BD}\u{110CD}]/u
export const hasVisibleTelegramText = text =>
  /[^\p{White_Space}\p{Cc}\p{Cf}\u030A\u0333\u033F\u2800\uFFFC\u{E0000}-\u{E007F}]/u.test(text) || PREPENDED_MARK.test(text)

function cutInlineHtml(html, text, limit) {
  if (html === text && !/[^\x20-\x7E]/u.test(text) && Number.isInteger(limit) && limit > 0) {
    const chunks = []
    for (let start = 0; start < text.length; start += limit) {
      const part = text.slice(start, start + limit)
      chunks.push({ html: part, text: part })
    }
    return chunks
  }
  const tokens = []
  const tags = []
  let pending = ''
  let matched = 0
  let link
  const append = (markup, content, visible = content) => {
    if (!text.startsWith(content, matched)) return false
    const open = tags.map(name => `<${name}>`).join('')
    const close = tags.slice().reverse().map(name => `</${name}>`).join('')
    tokens.push({ pending, markup, content, visible, open, close })
    matched += content.length
    pending = ''
    return true
  }

  for (const match of html.matchAll(/<a href="([^"]*)">|<\/(a)>|<(\/?)(b|i|s|code)>|&(?:amp|lt|gt|quot);|./gsu)) {
    const [token, href, endLink, closing, tag] = match
    if (href !== undefined) {
      if (link !== undefined) return undefined
      link = { start: match.index, url: unescapeTelegramHtml(href), depth: tags.length, label: '', formatted: false }
    } else if (endLink !== undefined) {
      if (link === undefined || tags.length !== link.depth) return undefined
      // Keep the label and its plain-text destination in the same chunk.
      const content = !link.formatted && link.label === link.url ? link.url : `${link.label} (${link.url})`
      const markup = html.slice(link.start, match.index + token.length)
      const wrapperWidth = tags.reduce((width, name) => width + name.length * 2 + 5, 0)
      if (!hasVisibleTelegramText(link.label) || points(markup) + wrapperWidth > limit || points(content) > limit) {
        for (const char of content) if (!append(escapeHtml(char), char)) return undefined
      } else if (!append(markup, content, link.label)) return undefined
      link = undefined
    } else if (tag !== undefined) {
      if (closing) {
        if (tags.length === link?.depth || tags.pop() !== tag) return undefined
      } else tags.push(tag)
      if (link === undefined) pending += token
      else link.formatted = true
    } else {
      if (token === '<' || token === '&') return undefined
      const content = HTML_ENTITIES[token] ?? token
      if (link !== undefined) link.label += content
      else if (!append(token, content)) return undefined
    }
  }
  if (link !== undefined || tags.length !== 0 || matched !== text.length) return undefined

  // Formatting and links can make the two renderings differ. A cut must be
  // a grapheme boundary in both, even if inline tags occur inside a cluster.
  const visibleEnds = telegramGraphemeEnds(tokens.map(token => token.visible).join(''))
  const plainEnds = telegramGraphemeEnds(text)
  const chunks = []
  let body = ''
  let plain = ''
  let used = 0
  let plainUsed = 0
  let close = ''
  let visibleAt = 0
  let plainAt = 0
  let first = 0
  let markup = ''
  let content = ''
  for (const [index, token] of tokens.entries()) {
    markup += (index === first ? '' : token.pending) + token.markup
    content += token.content
    visibleAt += token.visible.length
    plainAt += token.content.length
    if (!visibleEnds.has(visibleAt) || !plainEnds.has(plainAt)) continue
    const start = tokens[first]
    const width = points(markup)
    const plainWidth = points(content)
    let prefix = start.pending
    if (used + prefix.length + width + token.close.length > limit || plainUsed + plainWidth > limit) {
      if (plain !== '') chunks.push({ html: body + close, text: plain })
      body = ''
      plain = ''
      used = 0
      plainUsed = 0
      prefix = start.open
      if (prefix.length + width + token.close.length > limit || plainWidth > limit) return undefined
    }
    body += prefix + markup
    plain += content
    used += prefix.length + width
    plainUsed += plainWidth
    close = token.close
    first = index + 1
    markup = ''
    content = ''
  }
  if (plain !== '') chunks.push({ html: body + close, text: plain })
  return chunks
}

function cutEscapedText(text, limit) {
  const chunks = []
  let part = { html: '', text: '' }
  let used = 0
  const append = segment => {
    const escaped = escapeHtml(segment)
    const width = points(escaped)
    if (used > 0 && used + width > limit) {
      chunks.push(part)
      part = { html: '', text: '' }
      used = 0
    }
    part.html += escaped
    part.text += segment
    used += width
  }
  for (const { segment } of telegramGraphemes(text)) {
    // Telegram counts text after entity parsing. Only split a grapheme if
    // even its unescaped contents cannot fit in one message.
    if (points(segment) > limit) {
      for (const char of segment) append(char)
    } else {
      append(segment)
    }
  }
  if (part.text !== '') chunks.push(part)
  return chunks
}

function withoutBlankTelegramChunks(chunks, limit) {
  const visible = []
  let whitespace = { html: '', text: '' }
  const room = content => Math.max(0, Math.floor(limit) - points(content))
  const add = ({ html, text }) => {
    const body = telegramHtmlText(html)
    if (!hasVisibleTelegramText(body)) {
      if (hasVisibleTelegramText(text)) {
        for (const part of cutEscapedText(text, limit)) add(part)
        return
      }
      // A blank chunk isn't a valid Telegram message, but its whitespace can
      // still fit next to the visible text in either neighboring message.
      const previous = visible.at(-1)
      const sharedRoom = previous === undefined ? 0 : Math.min(room(previous.html), room(previous.text))
      for (const field of ['html', 'text']) {
        const blank = field === 'html' ? body : text
        const cut = telegramPrefixEnd(blank, sharedRoom)
        if (cut > 0) previous[field] += blank.slice(0, cut)
        whitespace[field] += blank.slice(cut)
      }
      return
    }
    if (!hasVisibleTelegramText(text)) text = body
    visible.push({
      html: whitespace.html.slice(0, telegramPrefixEnd(whitespace.html, room(html))) + html,
      text: whitespace.text.slice(0, telegramPrefixEnd(whitespace.text, room(text))) + text,
    })
    whitespace = { html: '', text: '' }
  }
  for (const chunk of chunks) add(chunk)
  return visible
}

// Split oversized blocks at line boundaries and code fences into several fenced blocks.
function forceCut(block, limit, lines) {
  if (block.kind !== 'code') {
    const chunks = []
    let html = ''
    let text = ''
    const flush = () => {
      if (html === '') return
      chunks.push({ html, text })
      html = ''
      text = ''
    }
    for (const { html: lineHtml, text: lineText, blankBefore } of lines) {
      const sep = html === '' ? '' : (blankBefore ? '\n\n' : '\n')
      const candidate = `${html}${sep}${lineHtml}`
      if (points(candidate) <= limit) {
        html = candidate
        text = `${text}${sep}${lineText}`
        continue
      }
      flush()
      if (points(lineHtml) <= limit) {
        html = lineHtml
        text = lineText
        continue
      }
      const parts = cutInlineHtml(lineHtml, lineText, limit) ?? cutEscapedText(lineText, limit)
      const last = parts.pop()
      for (const part of parts) chunks.push(part)
      if (last !== undefined) ({ html, text } = last)
    }
    flush()
    return chunks
  }
  const chunks = []
  const open = codeHtmlOpen(block.lang)
  const close = '</code></pre>'
  const segments = Array.from(telegramGraphemes(block.lines.join('\n')), ({ segment }) => segment)
  const room = limit - points(open) - points(close)
  for (let start = 0; start < segments.length;) {
    // Cut on what the platform receives, not on the raw code: "<" and "&" become
    // "&lt;" and "&amp;", so a fence of markup renders three to five times longer
    // than the text this cut used to be computed from, and the chunk went out over
    // the limit the caller asked for.
    let at = start
    let used = 0
    while (at < segments.length) {
      const width = points(escapeHtml(segments[at]))
      if (used + width > room) break
      used += width
      at += 1
    }
    if (at === start) {
      chunks.push(...cutEscapedText(segments[start], limit))
      start += 1
      continue
    }
    // Prefer a line boundary in the second half, so a cut does not split a line
    // that would have fit on its own.
    let cut = at
    for (let index = at - 1; index > start; index -= 1) {
      if (segments[index] === '\n' || segments[index] === '\r\n') {
        if (index - start > (at - start) / 2) cut = index
        break
      }
    }
    const part = segments.slice(start, cut).join('')
    chunks.push({ html: `${open}${escapeHtml(part)}${close}`, text: part })
    start = cut
    if (segments[start] === '\n' || segments[start] === '\r\n') start += 1
  }
  return chunks
}

// Blank lines at the very start and end of a message: clients show them as an empty
// first line above the text or as extra space under it, and nothing in the Markdown
// needs them. Only whitespace-only edge lines go; blank lines inside the text and the
// indentation of a content line stay exactly as written. Scan lines linearly so a long
// run of blank lines before content never backtracks.
const BLANK_EDGE_LINE = /^[ \t\u3000\r]*$/
function withoutBlankEdges(text) {
  const lines = text.split('\n')
  let start = 0
  let end = lines.length
  while (start < end && BLANK_EDGE_LINE.test(lines[start])) start += 1
  while (end > start && BLANK_EDGE_LINE.test(lines[end - 1])) end -= 1
  if (start === end) return ''
  if (start === 0 && end === lines.length) return text
  const body = lines.slice(start, end).join('\n')
  return end < lines.length && body.endsWith('\r') ? body.slice(0, -1) : body
}

const measureLength = (text, unit) => (unit === 'utf16' ? text.length : points(text))

function activeMarkdownFence(text, upto = text.length) {
  let fence = null
  let lineStart = 0
  while (lineStart < upto) {
    const nl = text.indexOf('\n', lineStart)
    const rawEnd = nl === -1 ? text.length : nl
    const lineEnd = rawEnd > lineStart && text[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd
    const line = text.slice(lineStart, lineEnd)
    if (fence === null) {
      const open = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)
      if (open !== null && (open[2][0] === '~' || !open[3].includes('`'))) {
        fence = {
          ch: open[2][0],
          len: open[2].length,
          openLine: line,
          closeLine: `${open[1]}${open[2]}`,
          start: lineStart,
          bodyStart: nl === -1 ? text.length : nl + 1,
          hasNewline: nl !== -1,
        }
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close !== null && close[1][0] === fence.ch && close[1].length >= fence.len && lineEnd <= upto) {
        fence = null
      }
    }
    if (nl === -1) break
    lineStart = nl + 1
  }
  return fence
}

function findMarkdownFenceEnd(text, from, fence) {
  let lineStart = from
  while (lineStart < text.length) {
    const nl = text.indexOf('\n', lineStart)
    const rawEnd = nl === -1 ? text.length : nl
    const lineEnd = rawEnd > lineStart && text[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd
    const line = text.slice(lineStart, lineEnd)
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
    if (close !== null && close[1][0] === fence.ch && close[1].length >= fence.len) {
      return rawEnd
    }
    if (nl === -1) break
    lineStart = nl + 1
  }
  return text.length
}

function consumeLeadingClosingFence(text, fence) {
  const nl = text.indexOf('\n')
  const rawEnd = nl === -1 ? text.length : nl
  const lineEnd = rawEnd > 0 && text[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd
  const line = text.slice(0, lineEnd)
  const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  if (close !== null && close[1][0] === fence.ch && close[1].length >= fence.len) {
    return nl === -1 ? '' : text.slice(nl + 1)
  }
  return null
}

// Chunks of one Markdown message, each under `limit` rendered characters. Block
// boundaries are kept where possible; a fence is only split when it alone is too big,
// closing with its matching marker and reopening with its original info string.
// For platforms that take markdown as-is (Discord, QQ, WeCom, DingTalk, Slack has its own converter).
export function chunkMarkdown(markdown, limit, { unit = 'code-point' } = {}) {
  const chunks = []
  // Trim before cutting, so the first chunk cannot open and the last cannot close on
  // a blank line. A message that is only whitespace has nothing to send: it returns
  // no chunk, the same as an empty string.
  let rest = withoutBlankEdges(String(markdown ?? ''))
  if (rest.trim() === '') return chunks
  // What is left has to fit the budget the caller asked for: code points, or UTF-16
  // units as well when the platform counts those.
  const fits = (text) => points(text) <= limit && (unit !== 'utf16' || text.length <= limit)
  const rawCut = (text, budget) => {
    const idx = unit === 'utf16' ? unitsWithin(text, budget) : codeUnitIndex(text, budget)
    if (idx > 0 || text.length === 0) return idx
    // Guard against zero-progress loop when `limit` is smaller than the first code point
    // (e.g. limit=1 with unit='utf16' on a surrogate pair).
    return text.codePointAt(0) > 0xffff ? 2 : 1
  }
  while (rest !== '') {
    // A message that ended on blanks and a stray space holds nothing left to send; the
    // transport would post an empty message for it.
    if (rest.trim() === '') break
    if (fits(rest)) { chunks.push(rest); break }
    // `limit` counts code points while `slice` and `lastIndexOf` count UTF-16 units, so
    // the cut index has to be converted: taken straight from the limit it lands one unit
    // early for every astral character before it, which splits an emoji in half. A
    // platform that counts units instead (Discord) gets a cut measured in them.
    let at = rawCut(rest, limit)
    // The halfway mark of the same budget, in the same units: a separator early in the
    // budget is not worth preferring over a cut that uses it. A platform that counts units
    // already has its budget in them, so half of it is that number; converting half the
    // budget through `codeUnitIndex` instead measured half the *code points*, and astral
    // characters pushed the mark forward past a newline that sat exactly halfway in the
    // count the platform uses, so the cut went through a link the newline would have spared.
    const half = unit === 'utf16' ? Math.floor(limit / 2) : codeUnitIndex(rest, Math.floor(limit / 2))
    const newline = rest.lastIndexOf('\n', at)
    if (newline > half) at = newline
    else {
      const space = rest.lastIndexOf(' ', at)
      if (space > half) at = space
    }
    const fence = activeMarkdownFence(rest, at)
    if (fence !== null) {
      const closeSuffix = `\n${fence.closeLine}`
      const closeCost = measureLength(closeSuffix, unit)
      const fullReopenPrefix = `${fence.openLine}\n`
      const fullReopenCost = measureLength(fullReopenPrefix, unit)
      // Drop an oversized info string on reopened continuation chunks so a huge
      // opening line cannot consume almost the whole budget and amplify chunk count.
      const reopenPrefix = fullReopenCost + closeCost > Math.floor(limit / 2)
        ? `${fence.closeLine}\n`
        : fullReopenPrefix
      const reopenCost = measureLength(reopenPrefix, unit)
      const canBreakBeforeFence = fence.start > 0 && rest.slice(0, fence.start).trim() !== ''
      const wholeFenceEnd = canBreakBeforeFence && fence.hasNewline ? findMarkdownFenceEnd(rest, fence.bodyStart, fence) : -1
      const wholeFenceFits = canBreakBeforeFence && fence.hasNewline && fits(rest.slice(fence.start, wholeFenceEnd))
      const innerBudget = limit - closeCost
      const canSplitFence = fence.hasNewline && innerBudget > 0 && reopenCost + closeCost < limit
      if (wholeFenceFits) {
        at = fence.start
      } else if (canSplitFence) {
        let splitAt = rawCut(rest, innerBudget)
        if (splitAt > fence.bodyStart) {
          const innerHalf = unit === 'utf16' ? Math.floor(innerBudget / 2) : codeUnitIndex(rest, Math.floor(innerBudget / 2))
          const innerNewline = rest.lastIndexOf('\n', splitAt)
          if (innerNewline > fence.bodyStart) {
            splitAt = innerNewline
          } else {
            const innerSpace = rest.lastIndexOf(' ', splitAt)
            if (innerSpace > innerHalf && innerSpace > fence.bodyStart) splitAt = innerSpace
          }
          let bodyHead = rest.slice(0, splitAt)
          if (rest[splitAt] === '\n' && bodyHead.endsWith('\r')) bodyHead = bodyHead.slice(0, -1)
          chunks.push(`${bodyHead}${closeSuffix}`)
          const nextBody = rest[splitAt] === '\n' ? rest.slice(splitAt + 1) : rest.slice(splitAt)
          const afterClose = consumeLeadingClosingFence(nextBody, fence)
          rest = afterClose !== null ? trimBlankLines(afterClose, 'start') : `${reopenPrefix}${nextBody}`
          continue
        }
        if (canBreakBeforeFence) at = fence.start
      } else if (canBreakBeforeFence) {
        at = fence.start
      }
    }
    let head = rest.slice(0, at)
    // A cut inside a CRLF leaves the `\r` on this side of the boundary; a cut just after
    // a run of blank lines leaves them here too. Neither is content, and a transport that
    // posts each chunk would otherwise send a message made only of line breaks.
    if (rest[at] === '\n' && head.endsWith('\r')) head = head.slice(0, -1)
    // A run of blank lines is walked back line by line: `(?:...)+$` on a chunk of a few
    // thousand line breaks backtracks over every split of the run, and the work grew with
    // the square of its length. A head with nothing but blanks carries no message at all.
    head = trimBlankLines(head, 'end')
    if (head.trim() !== '') chunks.push(head)
    // Only the separator the cut landed on goes, plus any blank lines it left behind.
    // Dropping every leading space also took the four spaces of an indented code block —
    // and the indent of a nested list item — that happened to start the next chunk, so
    // those lines arrived as prose and as a top-level item.
    const next = rest.slice(at)
    // A cut can land just before a run of blank lines, and Windows-originated messages
    // use CRLF. Skip those whole lines (including their line break) without touching the
    // indentation of the first line that carries content.
    rest = trimBlankLines(next, 'start')
    // A cut can also land inside a run of spaces that separates two words of one line.
    // Only that separator goes: taking a single space left four or more of them at the
    // start of the next chunk, and CommonMark reads those as an indented code block.
    if (rest === next && next.startsWith(' ')) rest = next.replace(/^[ \t]+/, '')
  }
  return chunks
}

// Whole blank lines at one edge of `text`, dropped in a single pass. A blank line is one
// that holds only spaces, tabs, full-width spaces or a stray CR, so `\u3000`-only lines
// behave the same as `  `-only ones. Lines that carry content keep their own indentation.
function trimBlankLines(text, edge) {
  if (edge === 'start') {
    let at = 0
    while (at < text.length) {
      const newline = text.indexOf('\n', at)
      if (newline === -1 || !BLANK_EDGE_LINE.test(text.slice(at, newline))) break
      at = newline + 1
    }
    return at === 0 ? text : text.slice(at)
  }
  let end = text.length
  while (end > 0) {
    const newline = text.lastIndexOf('\n', end - 1)
    if (!BLANK_EDGE_LINE.test(text.slice(newline + 1, end))) break
    if (newline === -1) return ''
    end = text[newline - 1] === '\r' ? newline - 1 : newline
  }
  return end === text.length ? text : text.slice(0, end)
}

// The UTF-16 index of the `count`th code point of `text` (its length when it holds fewer).
function codeUnitIndex(text, count) {
  let at = 0
  for (let seen = 0; seen < count && at < text.length; seen += 1) {
    at += text.codePointAt(at) > 0xffff ? 2 : 1
  }
  return at
}

// The longest prefix of `text` that fits in `limit` UTF-16 units and ends on a whole
// code point, for a platform that counts units rather than characters.
function unitsWithin(text, limit) {
  let at = 0
  let used = 0
  while (at < text.length) {
    const width = text.codePointAt(at) > 0xffff ? 2 : 1
    if (used + width > limit) break
    used += width
    at += width
  }
  return at
}

function matchContainerFenceOpen(line, { includeIndented = true } = {}) {
  const scan = scanContainerPrefix(line)
  if (scan.matched) {
    const tail = line.slice(scan.pos)
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(tail)
    if (fence !== null && (fence[1][0] === '~' || !fence[2].includes('`'))) {
      return {
        ch: fence[1][0],
        len: fence[1].length,
        container: true,
        listIndent: scan.listIndent,
        quoteDepth: scan.quoteDepth,
        sawBlank: false,
      }
    }
    return null
  }
  if (!includeIndented) return null
  const indented = INDENTED_FENCE_OPEN.exec(line)
  if (indented !== null) {
    const marker = indented[2]
    const info = indented[3]
    if (marker[0] === '`' && info.includes('`')) return null
    return { ch: marker[0], len: marker.length, container: false, listIndent: 0, quoteDepth: 0, sawBlank: false }
  }
  return null
}

function joinTelegramLines(list, field) {
  let out = ''
  for (const entry of list) {
    if (out !== '') out += entry.blankBefore ? '\n\n' : '\n'
    out += entry[field]
  }
  return out
}

export function chunkTelegram(markdown, limit = 4096) {
  const chunks = []
  let containerFence = null
  let html = ''
  let text = ''
  const flush = () => {
    if (html === '' && text === '') return
    chunks.push({ html, text })
    html = ''
    text = ''
  }
  for (const block of blocks(markdown)) {
    let lines = []
    if (block.kind === 'text') {
      if (containerFence !== null) {
        if (containerFence.quoteDepth > 0) containerFence = null
        else if (containerFence.container) containerFence.sawBlank = true
      }
      const formattable = Array.from({ length: block.lines.length }, () => true)
      for (let i = 0; i < block.lines.length; i += 1) {
        const line = block.lines[i]
        if (containerFence !== null) {
          const exitedQuote = containerFence.quoteDepth > 0
            && containerQuoteDepth(line, containerFence.listIndent) < containerFence.quoteDepth
          const exitedList = containerFence.container
            && containerFence.quoteDepth === 0
            && containerFence.sawBlank
            && lineIndentCols(line) < containerFence.listIndent
          if (exitedQuote || exitedList) {
            containerFence = null
          } else {
            containerFence.sawBlank = false
            formattable[i] = false
            const close = matchContainerFenceClose(line)
            if (close !== null && close.ch === containerFence.ch && close.len >= containerFence.len) {
              containerFence = null
            }
            continue
          }
        }
        const opened = matchContainerFenceOpen(line)
        if (opened !== null) {
          formattable[i] = false
          // Only track a multi-line fence for list/blockquote containers; a bare
          // 4-space indented fence line is CommonMark indented code (not a fence).
          if (opened.container || block.lines.slice(i + 1).some(later => {
            const close = matchContainerFenceClose(later)
            return close !== null && close.ch === opened.ch && close.len >= opened.len
          })) {
            containerFence = opened
          }
        }
      }
      lines = telegramLines(block.lines, formattable, limit)
    } else {
      containerFence = null
    }
    const blockHtml = block.kind === 'code' ? renderCodeHtml(block) : joinTelegramLines(lines, 'html')
    const blockText = block.kind === 'code' ? renderPlain(block) : joinTelegramLines(lines, 'text')
    const candidate = html === '' ? blockHtml : `${html}\n${blockHtml}`
    if (points(candidate) <= limit) {
      html = candidate
      text = text === '' ? blockText : `${text}\n${blockText}`
      continue
    }
    flush()
    if (points(blockHtml) <= limit) {
      html = blockHtml
      text = blockText
      continue
    }
    chunks.push(...forceCut(block, limit, lines))
  }
  flush()
  return withoutBlankTelegramChunks(chunks, limit)
}
