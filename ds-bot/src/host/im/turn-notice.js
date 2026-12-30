// Pure helpers for IM built-in slash command matching, /status formatting,
// and concise redacted turn-error / output-token-truncation notices.
import { isTokenContextOverflow } from '../context-runtime.js'
import { usageChunk } from '../usage.js'

const BARE_COMMANDS = new Set(['start', 'stop', 'help', 'status', 'new', 'new-part', 'background', 'bg'])
const PAYLOAD_COMMANDS = new Set(['queue', 'steer'])

const normalizeSelfHandle = (accountName) => {
  if (typeof accountName !== 'string') return ''
  const trimmed = accountName.trim()
  if (trimmed === '') return ''
  const handle = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
  // Only treat single-token handles (Telegram/Slack/Discord usernames) as strict
  // @target discriminators; display names with spaces (WeCom/DingTalk/Feishu) are ignored.
  return /^[^\s@]+$/.test(handle) ? handle.toLowerCase() : ''
}

// Matches a built-in IM slash command from the user's trimmed reply text.
// Bare control commands (/help, /status, /new, /stop, /start, /background) require
// no trailing arguments so natural text like "/help me debug" is never intercepted.
// In multi-bot groups, `/cmd@otherbot` is ignored when our own handle is known.
export function matchImSlashCommand(body, { kind, accountName } = {}) {
  if (typeof body !== 'string') return null
  const trimmed = body.trim()
  if (!trimmed.startsWith('/')) return null
  const match = /^\/([a-z][a-z0-9-]*)(?:@(\S+))?(?:\s+([\s\S]*))?$/i.exec(trimmed)
  if (match === null) return null
  const rawName = match[1].toLowerCase()
  const targetHandle = match[2]
  const rest = match[3] ?? ''
  if (!BARE_COMMANDS.has(rawName) && !PAYLOAD_COMMANDS.has(rawName)) return null
  if (targetHandle !== undefined && kind === 'group') {
    const selfHandle = normalizeSelfHandle(accountName)
    if (selfHandle !== '' && targetHandle.toLowerCase() !== selfHandle) return null
  }
  if (BARE_COMMANDS.has(rawName)) {
    if (rest.trim() !== '') return null
    const name = rawName === 'bg' ? 'background' : (rawName === 'new-part' ? 'new' : rawName)
    return { name, arg: '' }
  }
  return { name: rawName, arg: rest.trim() }
}

const finiteNonNeg = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
}

const normalizeUsageObject = (raw) => {
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
  const outputTokens = finiteNonNeg(raw.outputTokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.completion_tokens)
  const reasoningTokens = finiteNonNeg(raw.reasoningTokens ?? raw.reasoning_tokens ?? raw.output_tokens_details?.reasoning_tokens)
  if (outputTokens === undefined && reasoningTokens === undefined) return undefined
  return {
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

// Extracts output / reasoning token counts from DSH `assistant/message` or `turn/end` payloads.
export function extractTurnUsage(data) {
  if (data === null || data === undefined || typeof data !== 'object') return undefined
  return normalizeUsageObject(data.usage)
    ?? normalizeUsageObject(data.message?.usage)
    ?? normalizeUsageObject(usageChunk(data.stream))
}

const HTML_LOOKING = /<(?:!doctype|html|head|body|title|div|p|h[1-6]|pre|script|style)\b/i
const SECRET_PATTERN = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|pk|rk|ghp|gho|ghu|ghs|xox[baprs])[-_][A-Za-z0-9._-]{8,})\b/gi

// Produces a single-line, secret-redacted, bounded snippet safe to display in IM.
export function sanitizeImReason(raw, { redact, maxLen = 160 } = {}) {
  const str = typeof raw === 'string' ? raw : String(raw ?? '')
  if (str.trim() === '') return ''
  let cleaned = typeof redact === 'function' ? String(redact(str) ?? '') : str
  if (HTML_LOOKING.test(cleaned)) {
    const title = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(cleaned)?.[1]
    cleaned = title !== undefined
      ? title
      : cleaned
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
  } else {
    // Drop stack trace frames after the first message line.
    cleaned = cleaned.split(/\r?\n/)[0] ?? ''
  }
  cleaned = cleaned.replace(SECRET_PATTERN, '[redacted]')
  cleaned = cleaned.replace(/\s+/g, ' ').trim()
  if (cleaned.length > maxLen) cleaned = `${cleaned.slice(0, maxLen - 1).trimEnd()}…`
  return cleaned
}

const formatCount = (n) => Number(n).toLocaleString('en-US')

export function formatCompactTokens(n) {
  const value = Number(n)
  if (!Number.isFinite(value) || value < 0) return ''
  if (value < 1_000) return String(Math.round(value))
  if (value < 100_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return `${Math.round(value / 1_000)}k`
}

export function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(Number(ms) / 1_000))
  if (!Number.isFinite(sec)) return ''
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`
}

export function formatTokenDetail({ usage, maxTokens, text }) {
  const out = finiteNonNeg(usage?.outputTokens)
  const validOut = out !== undefined && out > 0 ? out : undefined
  const reasoning = finiteNonNeg(usage?.reasoningTokens)
  const cap = finiteNonNeg(maxTokens)
  const validCap = cap !== undefined && cap > 0 ? cap : undefined
  let base = ''
  if (validOut !== undefined && validCap !== undefined) base = `${formatCount(validOut)} / ${formatCount(validCap)} tokens`
  else if (validOut !== undefined) base = `${formatCount(validOut)} tokens`
  else if (validCap !== undefined) base = `cap ${formatCount(validCap)} tokens`
  if (base === '') return ''
  if (reasoning !== undefined && reasoning > 0) {
    return `${base}, ${text('cutOffReasoning', { count: formatCount(reasoning) })}`
  }
  return base
}

export function formatTruncationNotice({ usage, maxTokens, wroteText = true, text }) {
  const detail = formatTokenDetail({ usage, maxTokens, text })
  const key = wroteText ? 'cutOffPartial' : 'cutOffEmpty'
  return text(key, { detail: detail ? ` (${detail})` : '' })
}

const AUTH_CODES = new Set([
  'AUTH',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'INVALID_API_KEY',
  'AUTHENTICATION_ERROR',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_SIGNED_OUT',
  'ACCOUNT_TOKEN_INVALID',
  'LOCAL_AGENT_SIGNIN',
])
const RATE_CODES = new Set(['RATE_LIMIT', 'RATE_LIMITED', 'OVERLOADED', 'TOO_MANY_REQUESTS', 'SERVICE_UNAVAILABLE'])
const POLICY_CODES = new Set(['CONTENT_POLICY', 'CONTENT_REFUSED', 'INPUT_CONTENT_BLOCKED', 'SAFETY_BLOCKED'])
const NETWORK_CODES = new Set(['TIMEOUT', 'ETIMEDOUT', 'NETWORK', 'CONNECTION_ERROR', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])

export function formatTurnErrorNotice(failure, { redact, text }) {
  const code = typeof failure?.code === 'string' ? failure.code.trim().toUpperCase() : ''
  const status = Number.isInteger(failure?.status) ? failure.status : undefined
  const rawMessage = typeof failure?.message === 'string' ? failure.message : ''

  if (POLICY_CODES.has(code)) return text('turnErrorContentPolicy')
  if (AUTH_CODES.has(code) || status === 401 || status === 403) return text('turnErrorAuth')
  if (RATE_CODES.has(code) || status === 429 || status === 529) return text('turnErrorRateLimit')
  // Defer CONTEXT_WINDOW_EXCEEDED to `isTokenContextOverflow` so HTTP 413 byte-payload
  // rejections mapped to that code by pi-ai are never misreported as context-window overflow.
  if ((status !== 413 && code === 'PROMPT_TOO_LONG') || isTokenContextOverflow({ code, status, message: rawMessage })) {
    return text('turnErrorOverflow')
  }
  if (NETWORK_CODES.has(code) || status === 408 || status === 504 || /\b(?:timed?\s*out|econnreset|econnrefused|fetch failed|socket hang up|network error)\b/i.test(rawMessage)) {
    return text('turnErrorNetwork')
  }

  const snippet = sanitizeImReason(rawMessage, { redact, maxLen: 140 })
  const label = status !== undefined
    ? `HTTP ${status}`
    : (code !== '' && code !== 'ERROR' && code !== 'UNKNOWN' ? code : '')
  if (label !== '' && snippet !== '') return text('turnErrorGeneric', { detail: `${label}: ${snippet}` })
  if (snippet !== '') return text('turnErrorGeneric', { detail: snippet })
  if (label !== '') return text('turnErrorGeneric', { detail: label })
  return text('turnErrorGenericBare')
}

export function formatHelperErrorNotice({ stopReason, detail } = {}, { redact, text }) {
  if (stopReason === 'max-tokens') return formatTruncationNotice({ wroteText: true, text })
  if (stopReason === 'refusal') return text('helperErrorRefusal')
  const snippet = sanitizeImReason(detail, { redact, maxLen: 140 })
  return snippet !== ''
    ? text('helperErrorGeneric', { detail: snippet })
    : text('turnErrorGenericBare')
}
