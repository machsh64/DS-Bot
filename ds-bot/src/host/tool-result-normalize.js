// Lossless ingestion-time normalization of model-facing tool result text blocks.
// Runs in DSH `tools/post-execute` so raw `result.value` stays untouched for
// programmatic callers while redundant formatting (ANSI escapes, carriage-return
// progress frames, consecutive duplicate log lines, pretty-printed JSON indent)
// never enters the prompt or breaks prefix caching.

const SHELL_TOOLS = new Set([
  'bash',
  'pwsh',
  'vault_shell',
  'terminal_read',
  'terminal_send',
])

// Never alter exact file content, patches, skills, archived chat recalls, code
// mode outputs, or interactive card tool outputs.
const EXACT_TEXT_TOOLS = new Set([
  'read',
  'read_image',
  'write',
  'edit',
  'apply_patch',
  'skill',
  'read_own_chat',
  'read_group_chat',
  'run_code',
  'wait_for_script',
  'ask_user',
  'show_view',
])

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
// GNU `grep --color=always` emits `\x1b[K` immediately after every SGR escape
// (`\x1b[01;31m\x1b[K` / `\x1b[m\x1b[K`) to avoid background-color bleed across
// line wraps. Ignore SGR-coupled `\x1b[K` and require line-erase / cursor-column
// overwrite controls (`\x1b[K`, `\x1b[2K`, `\x1b[J`, `\x1b[G`) to be adjacent to
// a `\r` frame boundary so colored non-progress bare-CR records stay intact.
const SGR_COUPLED_EL_RE = /\x1b\[[0-9;]*m\x1b\[K/g
const ANSI_PROGRESS_CTRL_RE = /\r[ \t]*\x1b\[\d*[KJG]|\x1b\[\d*[KJG][ \t]*\r/
// Only treat bare `\r` sequences as terminal progress bars when frames share a
// coherent progress template (cycling single-glyph Braille spinners, animated
// bracketed progress bars, monotonic percentages, or whole-line tqdm counters).
// Distinct CR-delimited records (Braille text, dates, fractions, transfer logs)
// are preserved verbatim in durable archives.
const BRAILLE_ANY_RE = /[\u2800-\u28ff]/
const BRAILLE_WORD_RE = /[\u2800-\u28ff]{2,}/
const BRAILLE_SPINNER_TOKEN_RE = /(?:^|\s)([\u2800-\u28ff])(?=\s|$)/g
const BRACKET_BAR_RE = /\[([=#\-.\s>]{3,})\]/
const PERCENT_RE = /(\d+(?:\.\d+)?)\s*%/
const TQDM_FRAME_RE = /^([^[\r\n]*?:\s*)?(\d+(?:\.\d+)?)([a-zA-Z]*)\s*\[(\d{1,2}:\d{2}(?::\d{2})?)(?:<\d{1,2}:\d{2}(?::\d{2})?)?,\s*\d+(?:\.\d+)?\s*(?:([a-zA-Z]+)\/s|s\/([a-zA-Z]+))\]\s*$/
const MIN_JSON_CHARS = 256
const MIN_SAVED_CHARS = 64
const MIN_REPEAT_RUN = 5
const BLANK_FLOOD_THRESHOLD = 6

const DEC_BYTE_SCALE = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }
const BIN_BYTE_SCALE = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 }
const SI_COUNT_SCALE = { k: 1e3, M: 1e6, G: 1e9, T: 1e12 }

function normalizeTqdmUnit(value, unit) {
  if (unit === 'B') return { family: 'bytes-any', scaled: value }
  if (Object.hasOwn(DEC_BYTE_SCALE, unit)) return { family: 'bytes-dec', scaled: value * DEC_BYTE_SCALE[unit] }
  if (Object.hasOwn(BIN_BYTE_SCALE, unit)) return { family: 'bytes-bin', scaled: value * BIN_BYTE_SCALE[unit] }
  if (Object.hasOwn(SI_COUNT_SCALE, unit)) return { family: 'count', scaled: value * SI_COUNT_SCALE[unit] }
  if (unit === '') return { family: 'count', scaled: value }
  return { family: unit, scaled: value }
}

function normalizeRateFamily(unit) {
  if (unit === 'B') return 'bytes-any'
  if (Object.hasOwn(DEC_BYTE_SCALE, unit)) return 'bytes-dec'
  if (Object.hasOwn(BIN_BYTE_SCALE, unit)) return 'bytes-bin'
  if (Object.hasOwn(SI_COUNT_SCALE, unit)) return 'count'
  return unit
}

function compatibleUnitFamilies(a, b) {
  if (a === b) return true
  if (a === 'bytes-any' && (b === 'bytes-dec' || b === 'bytes-bin')) return true
  if (b === 'bytes-any' && (a === 'bytes-dec' || a === 'bytes-bin')) return true
  return false
}

function mergeUnitFamilies(a, b) {
  if (a === 'bytes-any') return b
  return a
}

function parseElapsedSeconds(clock) {
  const parts = clock.split(':').map(Number)
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return Number.NaN
}

function parseTqdmFrame(frame) {
  const match = TQDM_FRAME_RE.exec(frame.trim())
  if (!match) return undefined
  const label = (match[1] ?? '').trim()
  const count = Number(match[2])
  const { family: countFamily, scaled } = normalizeTqdmUnit(count, match[3] ?? '')
  const elapsedSec = parseElapsedSeconds(match[4])
  const rateFamily = normalizeRateFamily(match[5] ?? match[6] ?? '')
  if (!Number.isFinite(scaled) || !Number.isFinite(elapsedSec)) return undefined
  return { label, countFamily, rateFamily, scaled, elapsedSec }
}

function percentFrameTemplate(frame) {
  return frame.trim().replace(/\d+(?:\.\d+)?/g, '#').replace(/[=#\-.\u2800-\u28ff>]+/g, '#').replace(/\s+/g, ' ')
}

function looksLikeCoherentPercentProgress(nonEmptyFrames) {
  const earlier = nonEmptyFrames.slice(0, -1)
  const parsed = earlier.map((frame) => {
    const m = PERCENT_RE.exec(frame)
    return m ? { pct: Number(m[1]), tpl: percentFrameTemplate(frame) } : undefined
  })
  if (parsed.some(item => item === undefined)) return false
  const firstTpl = parsed[0].tpl
  for (let i = 1; i < parsed.length; i += 1) {
    if (parsed[i].tpl !== firstTpl || parsed[i].pct < parsed[i - 1].pct) return false
  }
  const lastMatch = PERCENT_RE.exec(nonEmptyFrames.at(-1))
  if (lastMatch) {
    const lastPct = Number(lastMatch[1])
    const lastTpl = percentFrameTemplate(nonEmptyFrames.at(-1))
    if (!lastTpl.startsWith(firstTpl) || lastPct < parsed.at(-1).pct) return false
  }
  return true
}

function parseBrailleSpinnerFrame(frame) {
  const trimmed = frame.trim()
  if (trimmed === '' || BRAILLE_WORD_RE.test(trimmed)) return undefined
  const glyphs = []
  const withoutSpinner = trimmed.replace(BRAILLE_SPINNER_TOKEN_RE, (match, glyph) => {
    glyphs.push(glyph)
    return match.startsWith(glyph) ? '' : ' '
  })
  if (glyphs.length !== 1) return undefined
  const tpl = withoutSpinner
    .replace(/\b\d+(?:\.\d+)?(?:\s*(?:ms|s|m|h|%|it\/s|s\/it|[kKMGT]?i?B(?:\/s)?))?/g, '#')
    .replace(/\.{1,3}$/, '...')
    .replace(/\s+/g, ' ')
    .trim()
  return { glyph: glyphs[0], tpl }
}

function looksLikeCoherentBrailleSpinner(nonEmptyFrames) {
  const earlier = nonEmptyFrames.slice(0, -1)
  const parsedEarlier = earlier.map(parseBrailleSpinnerFrame)
  if (parsedEarlier.some(item => item === undefined)) return false
  const firstTpl = parsedEarlier[0].tpl
  const glyphs = new Set([parsedEarlier[0].glyph])
  for (let i = 1; i < parsedEarlier.length; i += 1) {
    if (parsedEarlier[i].tpl !== firstTpl) return false
    glyphs.add(parsedEarlier[i].glyph)
  }
  const lastFrame = nonEmptyFrames.at(-1)
  if (BRAILLE_ANY_RE.test(lastFrame)) {
    const parsedLast = parseBrailleSpinnerFrame(lastFrame)
    if (parsedLast === undefined || parsedLast.tpl !== firstTpl) return false
    glyphs.add(parsedLast.glyph)
  }
  return glyphs.size >= 2
}

function parseBracketBarFrame(frame) {
  const match = BRACKET_BAR_RE.exec(frame)
  if (!match) return undefined
  const tpl = frame
    .trim()
    .replace(BRACKET_BAR_RE, '[#]')
    .replace(/\b\d+(?:\.\d+)?(?:\s*(?:ms|s|m|h|%|it\/s|s\/it|[kKMGT]?i?B(?:\/s)?))?/g, '#')
    .replace(/\s+/g, ' ')
  return { bar: match[1], tpl }
}

function looksLikeCoherentBracketProgress(nonEmptyFrames) {
  const earlier = nonEmptyFrames.slice(0, -1)
  const parsedEarlier = earlier.map(parseBracketBarFrame)
  if (parsedEarlier.some(item => item === undefined)) return false
  const firstTpl = parsedEarlier[0].tpl
  const bars = new Set([parsedEarlier[0].bar])
  for (let i = 1; i < parsedEarlier.length; i += 1) {
    if (parsedEarlier[i].tpl !== firstTpl) return false
    bars.add(parsedEarlier[i].bar)
  }
  const lastFrame = nonEmptyFrames.at(-1)
  const parsedLast = parseBracketBarFrame(lastFrame)
  if (parsedLast !== undefined) {
    if (!parsedLast.tpl.startsWith(firstTpl)) return false
    bars.add(parsedLast.bar)
  }
  return bars.size >= 2
}

function looksLikeProgressFrames(nonEmptyFrames) {
  if (nonEmptyFrames.length < 3) return false
  if (looksLikeCoherentBrailleSpinner(nonEmptyFrames)) return true
  if (looksLikeCoherentBracketProgress(nonEmptyFrames)) return true
  if (looksLikeCoherentPercentProgress(nonEmptyFrames)) return true
  const earlier = nonEmptyFrames.slice(0, -1)
  const parsedEarlier = earlier.map(parseTqdmFrame)
  if (parsedEarlier.every(item => item !== undefined)) {
    const label = parsedEarlier[0].label
    let countFamily = parsedEarlier[0].countFamily
    let rateFamily = parsedEarlier[0].rateFamily
    for (let i = 1; i < parsedEarlier.length; i += 1) {
      const prev = parsedEarlier[i - 1]
      const cur = parsedEarlier[i]
      if (
        cur.label !== label
        || !compatibleUnitFamilies(countFamily, cur.countFamily)
        || !compatibleUnitFamilies(rateFamily, cur.rateFamily)
        || cur.scaled < prev.scaled
        || cur.elapsedSec < prev.elapsedSec
      ) return false
      countFamily = mergeUnitFamilies(countFamily, cur.countFamily)
      rateFamily = mergeUnitFamilies(rateFamily, cur.rateFamily)
    }
    // If the final frame is also a tqdm-shaped record, verify it continues the same
    // monotonic stream rather than resetting or switching unit systems for a separate transfer.
    const last = parseTqdmFrame(nonEmptyFrames.at(-1))
    if (last !== undefined) {
      const prev = parsedEarlier.at(-1)
      if (
        last.label !== label
        || !compatibleUnitFamilies(countFamily, last.countFamily)
        || !compatibleUnitFamilies(rateFamily, last.rateFamily)
        || last.scaled < prev.scaled
        || last.elapsedSec < prev.elapsedSec
      ) return false
    }
    return true
  }
  return false
}

export function stripAnsiAndProgress(text) {
  if (typeof text !== 'string' || text === '') return text
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.includes('\x1b') && !normalized.includes('\r')) return normalized
  return normalized
    .split('\n')
    .map((rawLine) => {
      const rawForProgressCtrl = rawLine.includes('\x1b') ? rawLine.replace(SGR_COUPLED_EL_RE, '') : rawLine
      const hasProgressCtrl = rawForProgressCtrl.includes('\x1b') && ANSI_PROGRESS_CTRL_RE.test(rawForProgressCtrl)
      const cleanLine = rawLine.includes('\x1b') ? rawLine.replace(ANSI_ESCAPE_RE, '') : rawLine
      if (!cleanLine.includes('\r')) return cleanLine
      const nonEmptyFrames = cleanLine.split('\r').filter(frame => frame !== '')
      if (nonEmptyFrames.length <= 1) return nonEmptyFrames[0] ?? ''
      if (hasProgressCtrl || looksLikeProgressFrames(nonEmptyFrames)) {
        return nonEmptyFrames.at(-1)
      }
      // Preserve raw bare `\r` lines that do not exhibit terminal progress-bar semantics.
      return cleanLine
    })
    .join('\n')
}

export function collapseRepeatedLines(text, { minRepeats = MIN_REPEAT_RUN } = {}) {
  if (typeof text !== 'string' || !text.includes('\n')) return text
  const lines = text.split('\n')
  if (lines.length < minRepeats) return text
  const out = []
  let i = 0
  while (i < lines.length) {
    const current = lines[i]
    let end = i + 1
    while (end < lines.length && lines[end] === current) end += 1
    const count = end - i
    if (current === '') {
      if (count >= BLANK_FLOOD_THRESHOLD) {
        out.push('')
        out.push(`[... ${count - 1} more blank lines ...]`)
      } else {
        for (let k = 0; k < count; k += 1) out.push(current)
      }
    } else if (count >= minRepeats) {
      out.push(current)
      out.push(`[... repeated ${count - 1} more times ...]`)
    } else {
      for (let k = 0; k < count; k += 1) out.push(current)
    }
    i = end
  }
  return out.join('\n')
}

// Strip ONLY RFC 8259 insignificant whitespace outside JSON string literals.
// Never re-serializes via JSON.stringify, so every 64-bit integer, arbitrary-
// precision decimal, large exponent (`1e400`), duplicate key, and string escape
// sequence is preserved byte-for-byte verbatim.
function stripJsonWhitespace(json) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue
    out += ch
  }
  return out
}

export function compactPrettyJson(text) {
  if (typeof text !== 'string' || text.length < MIN_JSON_CHARS || !text.includes('\n')) return null
  const trimmed = text.trim()
  if (trimmed.length < MIN_JSON_CHARS) return null
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) return null
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const compact = stripJsonWhitespace(trimmed)
  if (compact.length > text.length * 0.9) return null
  return compact
}

export function normalizeToolResultContent(toolName, blocks, { isError = false } = {}) {
  if (typeof toolName !== 'string' || toolName === '' || EXACT_TEXT_TOOLS.has(toolName)) return null
  if (!Array.isArray(blocks) || blocks.length === 0) return null
  const isShell = SHELL_TOOLS.has(toolName)
  if (!isShell && isError) return null

  let saved = 0
  let changed = false
  const nextBlocks = blocks.map((block) => {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      return block
    }
    const raw = block.text
    let next = raw
    if (isShell) {
      next = collapseRepeatedLines(stripAnsiAndProgress(raw))
    } else {
      const compact = compactPrettyJson(raw)
      if (compact !== null) next = compact
    }
    if (next !== raw && next.length < raw.length) {
      saved += raw.length - next.length
      changed = true
      return { ...block, text: next }
    }
    return block
  })

  if (!changed || saved < MIN_SAVED_CHARS) return null
  return nextBlocks
}

export function installToolResultNormalizer(rt) {
  const { ctx } = rt
  if (typeof ctx?.on !== 'function') return () => {}
  return ctx.on('tools/post-execute', async function normalizeBotToolResult(exec, result, next) {
    const decision = await next()
    if (decision?.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    if (exec?.parent !== undefined) return decision
    const sid = exec?.agent?.session?.id ?? exec?.agent?.id
    if (sid === undefined || !rt.isBotSession?.(sid) || rt.contextRuntime?.isLocal?.(exec.agent?.session ?? sid) === true) {
      return decision
    }
    const blocks = decision.content ?? result?.content
    const normalized = normalizeToolResultContent(exec.name, blocks, { isError: result?.isError === true })
    if (normalized === null) return decision
    return { ...decision, content: normalized }
  })
}
