// Sanitized WebSocket error and close diagnostics for relay control connections.
// Pure ES module with zero Node built-ins so browser and mobile bundles import it cleanly.

export interface HostLinkDiagnostic {
  kind: 'error' | 'close' | 'protocol' | 'watchdog'
  /** Human-readable sanitized summary (also mirrored by `HostLink.error`). */
  message: string
  /** Underlying error code (e.g. ECONNREFUSED, CERT_HAS_EXPIRED, WS_CLOSE_1006). */
  code?: string
  /** Sanitized underlying error / cause detail when available. */
  detail?: string
  /** WebSocket CloseEvent.code when available. */
  closeCode?: number
  /** Sanitized WebSocket CloseEvent.reason when non-empty. */
  closeReason?: string
  /** WebSocket CloseEvent.wasClean when available. */
  wasClean?: boolean
  /** Whether the control hello handshake had already succeeded before this failure/close. */
  accepted: boolean
  /** Sanitized relay URL (scheme + host + pathname only; userinfo/query/hash stripped). */
  url: string
  /** Timestamp (ms since epoch) when the diagnostic was recorded. */
  at: number
}

export interface ExtractedSocketError {
  code?: string
  detail?: string
}

export interface ExtractedSocketClose {
  closeCode?: number
  closeReason?: string
  wasClean?: boolean
}

export interface SanitizeDiagnosticOptions {
  /** Optional transform (e.g. custom relay host redaction) applied after credential redaction and before length truncation. */
  beforeTruncate?: (text: string) => string
}

const DEFAULT_MAX_DIAGNOSTIC_LENGTH = 320
const MAX_CAUSE_DEPTH = 6
const MAX_AGGREGATE_ERRORS = 3
const MAX_AGGREGATE_SCAN = 16
const MAX_VISIT_NODES = 64

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g
// Greedy up to the last `@` before URL/delimiter boundaries so passwords with unencoded `@` are fully redacted.
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/?#"'`<>]+@/gi
const ENCODED_SCHEME_SEP_RE = /%3[Aa]%2[Ff]%2[Ff]/g

const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[hidden]'],
  [/\bsk-[A-Za-z0-9_*.-]{6,}/g, '[hidden]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, '[hidden]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '[hidden]'],
  [/\bglpat-[A-Za-z0-9_-]{12,}/g, '[hidden]'],
  [/\bnpm_[A-Za-z0-9]{20,}/g, '[hidden]'],
  [/\bhf_[A-Za-z0-9]{20,}/g, '[hidden]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[hidden]'],
  [/\bLTAI[A-Za-z0-9]{12,20}\b/g, '[hidden]'],
  [/\bAKID[A-Za-z0-9]{28,36}\b/g, '[hidden]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, '[hidden]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, '[hidden]'],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/g, '[hidden]'],
  [/\bwhsec_[A-Za-z0-9]{16,}/g, '[hidden]'],
  [/\b(Bearer|Basic)((?:[ \t\u00A0]|%20|\+)+)(?!\[hidden\])(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4,}/gi, '$1$2[hidden]'],
]

// Normalized (lowercase, `_` and `-` stripped) sensitive credential keys shared by URL query,
// percent-encoded query, and standalone key=value / header / JSON redaction.
const SHARED_SENSITIVE_KEYS = new Set([
  'token',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'accounttoken',
  'apitoken',
  'bearertoken',
  'xauthtoken',
  'apikey',
  'xapikey',
  'secret',
  'clientsecret',
  'privatekey',
  'authorization',
  'proxyauthorization',
  'password',
  'passwd',
  'pwd',
  'cookie',
  'setcookie',
  'pairingcode',
  'jwt',
  'credential',
  'xamzsignature',
  'xamzsecuritytoken',
  'xamzcredential',
])

// Short/generic keys that commonly carry secrets inside URL queries/fragments (`?key=`, `?code=`),
// but appear as benign diagnostic metadata in free text (e.g. `code=1006`).
const QUERY_ONLY_SENSITIVE_KEYS = new Set([
  'key',
  'auth',
  'sig',
  'signature',
  'code',
  'session',
  'sid',
])

function normalizeSensitiveKey(raw: string): string {
  return raw.toLowerCase().replace(/[_-]/g, '')
}

function isSensitiveCredentialKey(rawKey: string, mode: 'query' | 'keyValue'): boolean {
  const normalized = normalizeSensitiveKey(rawKey)
  if (SHARED_SENSITIVE_KEYS.has(normalized)) return true
  return mode === 'query' && QUERY_ONLY_SENSITIVE_KEYS.has(normalized)
}

const QUERY_KEY_BREAK = /[\s=&?#;:,/"'`()<>\]{}[]/
const QUERY_VALUE_BREAK = /[\s&#"'`<>{}]/
// Single-token URL query key (no composite punctuation or percent escapes) eligible to
// suppress `redactKeyValueCredentials` for non-sensitive dotted keys like `my.password`.
const WELL_FORMED_QUERY_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/

// Matches candidate key=value / "key": "value" / \"key\":\"value\" / --flag=value / Header: value
// prefixes without consuming the value, so non-sensitive outer fields (e.g. `detail="auth_token=..."`)
// still scan nested secrets while hyphenated non-flag keys (e.g. `non-secret=ok`) stay intact.
// Percent-encoded whitespace and delimiter escapes (`%20`, `%09`, `%0A`, `%0D`, `%3F`, `%26`,
// `%23`, `%3B`, `%2C`, `%22`, `%27`, `%3A`) are also valid left boundaries.
const KEY_VALUE_CANDIDATE_RE = /(?:(?<![A-Za-z0-9_?&#])(?<![A-Za-z0-9_]-)|(?<=%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?))((?:\\{0,3}["'])?)([A-Za-z][A-Za-z0-9_-]{1,40})\1[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,3}["'])?)/g
const KEY_VALUE_BREAK = /[\s"',}]/
const COOKIE_PAIR_START_RE = /^[A-Za-z0-9_!#$%&'*+.^`|~-]+=/
// Standard RFC 9110 / proxy / cloud HTTP authentication schemes whose prefix may be preserved
// on `Authorization` / `Proxy-Authorization` headers while redacting the full credential payload.
const KNOWN_AUTH_SCHEMES = new Set([
  'bearer',
  'basic',
  'token',
  'apikey',
  'api-key',
  'negotiate',
  'ntlm',
  'digest',
  'hoba',
  'mutual',
  'hmac',
  'hawk',
  'dpop',
  'oauth',
  'aws4-hmac-sha256',
  'aws',
  'scram-sha-256',
  'scram-sha-1',
  'vapid',
  'gnap',
  'concealed',
  'bot',
  'ssws',
  'sharedkey',
  'sharedkeylite',
  'private-token',
  'mac',
])
const AUTH_SCHEME_TOKEN_RE = /^[A-Za-z][A-Za-z0-9._-]{1,31}$/
const QUOTED_AUTH_SCHEME_RE = /^([A-Za-z][A-Za-z0-9._-]{1,31})[ \t\u00A0]+/
const AUTH_PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}/
const AUTH_PARAM_KEY_RE = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*=[ \t\u00A0]*/
const HEADER_NAME_START_RE = /^([A-Za-z][A-Za-z0-9_-]{0,40}):[ \t\u00A0]/
const COLON_PREFIX_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_-]{0,40}:$/
const KNOWN_HTTP_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'proxy-authenticate',
  'www-authenticate',
  'cookie',
  'set-cookie',
  'host',
  'user-agent',
  'content-type',
  'content-length',
  'origin',
  'accept',
  'upgrade',
  'connection',
  'referer',
  'server',
  'via',
  'forwarded',
  'date',
  'location',
  'cache-control',
  'pragma',
  'transfer-encoding',
])
const ALREADY_REDACTED_VALUE_RE = /^(?:\[hidden\]|(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+\[hidden\])$/i
// Exclude `[` from dynamic `secret:`/`redacted:` labels so nested unclosed brackets
// (e.g. `[secret:[secret:...`) scan disjoint spans in strictly O(n) linear time.
const ATOMIC_PLACEHOLDER_RE = /\[(?:private Bot|private group|bot workspace|group workspace|extra folder|private archive|dsh-home|bot-home|dsh-profile|workspace|plugin|cwd|path|hidden|custom-relay|secret:[^\s\[\]"'=\r\n]+|redacted:[^\s\[\]"'=\r\n]+)\]/g

function startsWithNextHeader(slice: string): boolean {
  const match = HEADER_NAME_START_RE.exec(slice)
  if (match === null) return false
  const lower = match[1]!.toLowerCase()
  return KNOWN_HTTP_HEADER_NAMES.has(lower)
    || lower.startsWith('x-')
    || lower.startsWith('sec-websocket-')
    || lower.startsWith('accept-')
    || SHARED_SENSITIVE_KEYS.has(normalizeSensitiveKey(lower))
}

function isHexCharCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x46)
    || (code >= 0x61 && code <= 0x66)
}

function hexPairAt(text: string, pos: number): string | undefined {
  if (pos + 1 >= text.length) return undefined
  if (!isHexCharCode(text.charCodeAt(pos)) || !isHexCharCode(text.charCodeAt(pos + 1))) return undefined
  return text.slice(pos, pos + 2).toLowerCase()
}

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch)
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\u00a0'
}

function skipWhitespace(text: string, pos: number): number {
  let next = pos
  while (next < text.length && isWhitespaceChar(text[next])) next += 1
  return next
}

function skipEncodedWhitespace(text: string, pos: number): number {
  let next = pos
  while (next < text.length) {
    if (isWhitespaceChar(text[next])) {
      next += 1
      continue
    }
    if (text[next] === '%') {
      const hex = hexPairAt(text, next + 1)
      if (hex === '20' || hex === '09' || hex === '0a' || hex === '0d') {
        next += 3
        continue
      }
    }
    break
  }
  return next
}

function stripControlChars(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x0a || code === 0x0d || code === 0x09) {
      out += ' '
    } else if (code >= 0x20 && code !== 0x7f) {
      out += raw[i]
    }
  }
  return out.replace(/\s+/g, ' ').trim()
}

function redactEncodedUrlUserinfo(text: string): string {
  if (!text.includes('%')) return text
  ENCODED_SCHEME_SEP_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = ENCODED_SCHEME_SEP_RE.exec(text)) !== null) {
    const sepIdx = match.index
    let schemeStart = sepIdx
    while (schemeStart > 0 && sepIdx - schemeStart < 31 && /[A-Za-z0-9.-]/.test(text[schemeStart - 1]!)) {
      if (schemeStart >= 3 && text[schemeStart - 3] === '%' && hexPairAt(text, schemeStart - 2) !== undefined) break
      schemeStart -= 1
    }
    while (schemeStart < sepIdx && !/[A-Za-z]/.test(text[schemeStart]!)) {
      schemeStart += 1
    }
    const schemeLen = sepIdx - schemeStart
    if (schemeLen < 2) continue
    const precededByPercentEscape = schemeStart >= 3
      && text[schemeStart - 3] === '%'
      && hexPairAt(text, schemeStart - 2) !== undefined
    if (schemeStart > 0 && !precededByPercentEscape && /[A-Za-z0-9_]/.test(text[schemeStart - 1]!)) continue

    const authStart = sepIdx + 9
    let lastAt = -1
    let j = authStart
    while (j < text.length) {
      const ch = text[j]!
      if (/[\s/?#"'`<>]/.test(ch)) break
      if (ch === '@') {
        lastAt = j
        j += 1
        continue
      }
      if (ch === '%') {
        const hex = hexPairAt(text, j + 1)
        if (hex !== undefined) {
          if (hex === '40') {
            lastAt = j
            j += 3
            continue
          }
          if (
            hex === '2f' || hex === '3f' || hex === '23'
            || hex === '20' || hex === '09' || hex === '0a' || hex === '0d'
            || hex === '22' || hex === '27' || hex === '3c' || hex === '3e'
          ) {
            break
          }
          j += 3
          continue
        }
      }
      j += 1
    }
    if (lastAt > authStart) {
      out += text.slice(copied, authStart) + '[hidden]'
      copied = lastAt
    }
    ENCODED_SCHEME_SEP_RE.lastIndex = j
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function scanQueryValueEnd(text: string, valueStart: number): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')') {
      if (parenDepth === 0) {
        const after = text[valueEnd + 1]
        if (after === undefined || /[\s"'`<>{}.,;:]/.test(after)) break
      } else {
        parenDepth -= 1
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function scanEncodedQueryValueEnd(text: string, valueStart: number): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '%') {
      const hex = hexPairAt(text, valueEnd + 1)
      if (hex === undefined) break
      if (hex === '26' || hex === '23' || hex === '20' || hex === '09' || hex === '0a' || hex === '0d') break
      valueEnd += 3
      continue
    }
    if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')') {
      if (parenDepth === 0) {
        const after = text[valueEnd + 1]
        if (after === undefined || /[\s"'`<>{}.,;:]/.test(after)) break
      } else {
        parenDepth -= 1
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function readQuoteDelimiter(text: string, pos: number): string {
  let bs = 0
  while (bs < 3 && text[pos + bs] === '\\') bs += 1
  const ch = text[pos + bs]
  if (ch === '"' || ch === "'") return text.slice(pos, pos + bs + 1)
  return ''
}

function scanQuotedEnd(
  text: string,
  valueStart: number,
  openQuote: string,
  queryDelim?: 'raw' | 'encoded',
): { valueEnd: number; closeEnd: number } | undefined {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  let j = valueStart
  while (j < text.length) {
    const ch = text[j]!
    if (ch === '\r' || ch === '\n') return undefined
    if (queryDelim !== undefined) {
      if (ch === '&' || ch === '#') return undefined
      if (queryDelim === 'encoded' && ch === '%') {
        const hex = hexPairAt(text, j + 1)
        if (hex === '26' || hex === '23') return undefined
      }
    }
    if (ch === '\\') {
      let bs = 1
      while (j + bs < text.length && text[j + bs] === '\\') bs += 1
      const quotePos = j + bs
      if (text[quotePos] !== quoteChar) {
        j = quotePos
        continue
      }
      if (bsLen === 0) {
        if (bs % 2 === 0) return { valueEnd: quotePos, closeEnd: quotePos + 1 }
        j = quotePos + 1
        continue
      }
      if (bsLen === 1) {
        // Single-escaped JSON (`\"`): closing quotes carry 1, 5, 9, ... backslashes (`\\\\\"`),
        // inner escaped quotes carry 3, 7, ... (`\\\"`), and even counts terminate the outer string.
        if (bs % 4 === 1) return { valueEnd: quotePos - 1, closeEnd: quotePos + 1 }
        if (bs % 4 === 3) {
          j = quotePos + 1
          continue
        }
        return undefined
      }
      if (bsLen === 2) {
        if (bs < 2) return undefined
        if (bs % 2 === 1 || bs % 8 === 6) {
          j = quotePos + 1
          continue
        }
        return { valueEnd: quotePos - 2, closeEnd: quotePos + 1 }
      }
      // Double-escaped JSON (`\\\"`): closing quotes carry 3, 11, ... backslashes,
      // inner escaped quotes carry 7, 15, ..., and lower-depth quotes terminate an outer string.
      if (bs % 8 === 3) return { valueEnd: quotePos - 3, closeEnd: quotePos + 1 }
      if (bs % 8 === 7) {
        j = quotePos + 1
        continue
      }
      return undefined
    }
    if (ch === quoteChar) {
      if (bsLen === 0) return { valueEnd: j, closeEnd: j + 1 }
      return undefined
    }
    j += 1
  }
  return undefined
}

function skipQueryAuthSpaces(text: string, pos: number): number {
  let next = pos
  while (next < text.length) {
    const ch = text[next]
    if (ch === ' ' || ch === '\t' || ch === '\u00a0' || ch === '+') {
      next += 1
      continue
    }
    if (ch === '%') {
      const hex = hexPairAt(text, next + 1)
      if (hex === '20' || hex === '09') {
        next += 3
        continue
      }
    }
    break
  }
  return next
}

function scanEncodedQuotedEnd(text: string, valueStart: number, quoteHex: '22' | '27', encoded: boolean): number | undefined {
  let j = valueStart
  while (j < text.length) {
    const ch = text[j]!
    if (ch === '\r' || ch === '\n' || ch === '&' || ch === '#') return undefined
    if (ch === '%') {
      const hex = hexPairAt(text, j + 1)
      if (hex === undefined) {
        j += 1
        continue
      }
      if (hex === '0a' || hex === '0d' || (encoded && (hex === '26' || hex === '23'))) return undefined
      if (hex === '5c') {
        let bs = 1
        while (text[j + bs * 3] === '%' && hexPairAt(text, j + bs * 3 + 1) === '5c') bs += 1
        const afterPos = j + bs * 3
        if (text[afterPos] === '%' && hexPairAt(text, afterPos + 1) === quoteHex) {
          if (bs % 2 === 0) return afterPos + 3
          j = afterPos + 3
          continue
        }
        j = afterPos
        continue
      }
      if (hex === quoteHex) return j + 3
      j += 3
      continue
    }
    if (ch === '\\') {
      let bs = 1
      while (j + bs < text.length && text[j + bs] === '\\') bs += 1
      const afterPos = j + bs
      if (text[afterPos] === '%' && hexPairAt(text, afterPos + 1) === quoteHex) {
        if (bs % 2 === 0) return afterPos + 3
        j = afterPos + 3
        continue
      }
      j = afterPos
      continue
    }
    j += 1
  }
  return undefined
}

function scanQueryAuthParamValueEnd(text: string, valueStart: number, encoded: boolean): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch) || ch === ',' || ch === '+') break
    if (ch === '%') {
      const hex = hexPairAt(text, valueEnd + 1)
      if (hex === undefined) {
        if (encoded) break
        valueEnd += 1
        continue
      }
      if (
        hex === '26' || hex === '23' || hex === '20' || hex === '09'
        || hex === '0a' || hex === '0d' || hex === '2c'
        || (encoded && (hex === '22' || hex === '27'))
      ) {
        break
      }
      valueEnd += 3
      continue
    }
    if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')') {
      if (parenDepth === 0) {
        const after = text[valueEnd + 1]
        if (after === undefined || /[\s"'`<>{}.,;:]/.test(after)) break
      } else {
        parenDepth -= 1
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function scanSingleQueryAuthParam(text: string, pos: number, encoded: boolean): number {
  const nameMatch = AUTH_PARAM_NAME_RE.exec(text.slice(pos, pos + 48))
  if (nameMatch === null) return -1
  const eqPos = skipQueryAuthSpaces(text, pos + nameMatch[0].length)
  let afterEq: number
  if (text[eqPos] === '=') {
    afterEq = eqPos + 1
  } else if (text[eqPos] === '%' && hexPairAt(text, eqPos + 1) === '3d') {
    afterEq = eqPos + 3
  } else {
    return -1
  }
  const valStart = skipQueryAuthSpaces(text, afterEq)
  if (valStart >= text.length) return -1
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    const innerStart = valStart + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw')
    if (quotedEnd !== undefined) return quotedEnd.closeEnd
    const unquotedEnd = scanQueryAuthParamValueEnd(text, innerStart, encoded)
    return unquotedEnd > innerStart ? unquotedEnd : -1
  }
  if (text[valStart] === '%') {
    const quoteHex = hexPairAt(text, valStart + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = valStart + 3
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) return quotedEnd
      const unquotedEnd = scanQueryAuthParamValueEnd(text, innerStart, encoded)
      return unquotedEnd > innerStart ? unquotedEnd : -1
    }
  }
  const ch = text[valStart]!
  if (ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || QUERY_VALUE_BREAK.test(ch)) return -1
  const end = scanQueryAuthParamValueEnd(text, valStart, encoded)
  return end > valStart ? end : -1
}

function scanQueryAuthParamListEnd(text: string, start: number, encoded: boolean): number {
  const firstEnd = scanSingleQueryAuthParam(text, start, encoded)
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  while (cursor < text.length) {
    let next = skipQueryAuthSpaces(text, cursor)
    if (text[next] === ',') {
      next += 1
    } else if (text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
      next += 3
    } else {
      break
    }
    next = skipQueryAuthSpaces(text, next)
    const nextEnd = scanSingleQueryAuthParam(text, next, encoded)
    if (nextEnd <= next) break
    cursor = nextEnd
  }
  return cursor
}

function scanQueryQuotedValueEnd(text: string, start: number, encoded: boolean): number {
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    // Avoid swallowing the closing quote of an outer JSON/log string (e.g. `{"url": "...?token=", "ok": 1}`).
    if (openQuote.length === 1 && (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]!))) {
      return start
    }
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw')
    if (quotedEnd !== undefined) return quotedEnd.closeEnd
    const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, innerStart) : scanQueryValueEnd(text, innerStart)
    return fallbackEnd > innerStart ? fallbackEnd : start
  }
  if (text[start] === '%') {
    const quoteHex = hexPairAt(text, start + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = start + 3
      if (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]!)) return start
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) return quotedEnd
      const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, innerStart) : scanQueryValueEnd(text, innerStart)
      return fallbackEnd > innerStart ? fallbackEnd : start
    }
  }
  return start
}

function scanQueryAuthPayloadEnd(text: string, start: number, isAuthKey: boolean, encoded: boolean): number {
  if (start >= text.length) return start
  if (isAuthKey) {
    const paramEnd = scanQueryAuthParamListEnd(text, start, encoded)
    if (paramEnd > start) return paramEnd
  }
  const quotedEnd = scanQueryQuotedValueEnd(text, start, encoded)
  if (quotedEnd > start) return quotedEnd
  return encoded ? scanEncodedQueryValueEnd(text, start) : scanQueryValueEnd(text, start)
}

function scanQueryAuthValueEnd(text: string, valueStart: number, isAuthKey: boolean, encoded: boolean): number {
  const quotedEnd = scanQueryQuotedValueEnd(text, valueStart, encoded)
  if (quotedEnd > valueStart) return quotedEnd
  const baseEnd = encoded ? scanEncodedQueryValueEnd(text, valueStart) : scanQueryValueEnd(text, valueStart)
  let schemeEnd = valueStart
  while (schemeEnd < text.length && schemeEnd - valueStart < 32 && /[A-Za-z0-9._-]/.test(text[schemeEnd]!)) {
    schemeEnd += 1
  }
  if (schemeEnd > valueStart && /[A-Za-z]/.test(text[valueStart]!)) {
    const schemeLower = text.slice(valueStart, schemeEnd).toLowerCase()
    if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthKey && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
      const afterSep = skipQueryAuthSpaces(text, schemeEnd)
      if (afterSep > schemeEnd) {
        const payloadEnd = scanQueryAuthPayloadEnd(text, afterSep, isAuthKey, encoded)
        if (payloadEnd > afterSep) return Math.max(baseEnd, payloadEnd)
      }
    }
  }
  return baseEnd
}

function redactEncodedQueryCredentials(text: string): string {
  if (!text.includes('%')) return text
  let out = ''
  let copied = 0
  let i = 0
  while (i < text.length) {
    if (text[i] !== '%') {
      i += 1
      continue
    }
    const boundaryHex = hexPairAt(text, i + 1)
    if (boundaryHex !== '3f' && boundaryHex !== '26' && boundaryHex !== '23') {
      i += 1
      continue
    }
    let keyStart = i + 3
    if (boundaryHex === '26' && text.slice(keyStart, keyStart + 3).toLowerCase() === 'amp') {
      if (text[keyStart + 3] === '%' && hexPairAt(text, keyStart + 4) === '3b') {
        keyStart += 6
      } else if (text[keyStart + 3] === ';') {
        keyStart += 4
      }
    }
    let keyEnd = keyStart
    let keyUnits = 0
    while (keyEnd < text.length && keyUnits < 64) {
      const ch = text[keyEnd]!
      if (ch === '%') {
        const hex = hexPairAt(text, keyEnd + 1)
        if (
          hex === undefined || hex === '3d' || hex === '3f' || hex === '26' || hex === '23'
          || hex === '20' || hex === '09' || hex === '0a' || hex === '0d'
          || hex === '3b' || hex === '3a' || hex === '2c' || hex === '2f'
        ) {
          break
        }
        keyEnd += 3
        keyUnits += 1
        continue
      }
      if (/[A-Za-z0-9_.-]/.test(ch)) {
        keyEnd += 1
        keyUnits += 1
        continue
      }
      break
    }
    if (keyUnits === 0) {
      i = keyStart
      continue
    }
    const eqPos = skipEncodedWhitespace(text, keyEnd)
    if (text[eqPos] !== '%' || hexPairAt(text, eqPos + 1) !== '3d') {
      i = keyEnd
      continue
    }
    const rawKey = text.slice(keyStart, keyEnd)
    const afterEq = eqPos + 3
    let key = rawKey
    try {
      key = decodeURIComponent(rawKey)
    } catch {}
    if (!isSensitiveCredentialKey(key, 'query')) {
      // Advance only past `%3D` so nested percent-encoded sensitive params inside this value are still inspected.
      i = afterEq
      continue
    }
    const valueStart = skipEncodedWhitespace(text, afterEq)
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, true)
    if (valueEnd > valueStart) {
      out += text.slice(copied, valueStart) + '[hidden]'
      copied = valueEnd
      i = valueEnd
    } else {
      i = valueStart
    }
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function redactQueryCredentials(text: string): { text: string; keySpans: Array<readonly [number, number]> } {
  let out = ''
  let copied = 0
  let i = 0
  const keySpans: Array<readonly [number, number]> = []
  const outPos = (index: number) => out.length + (index - copied)

  while (i < text.length) {
    const boundary = text[i]
    if (boundary !== '?' && boundary !== '&' && boundary !== '#') {
      i += 1
      continue
    }
    const keyStart = boundary === '&' && text.slice(i, i + 5).toLowerCase() === '&amp;'
      ? i + 5
      : i + 1
    let keyEnd = keyStart
    while (keyEnd < text.length && !QUERY_KEY_BREAK.test(text[keyEnd]!)) keyEnd += 1
    if (keyEnd === keyStart) {
      i = keyStart
      continue
    }
    const eqPos = skipWhitespace(text, keyEnd)
    if (text[eqPos] !== '=') {
      i = keyEnd
      continue
    }
    const rawKey = text.slice(keyStart, keyEnd)
    let key = rawKey
    try {
      key = decodeURIComponent(rawKey)
    } catch {}
    const sensitive = isSensitiveCredentialKey(key, 'query')
    if (!sensitive) {
      if (boundary !== '#' && rawKey.length <= 64 && WELL_FORMED_QUERY_KEY_RE.test(rawKey)) {
        keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      }
      i = eqPos + 1
      continue
    }
    const valueStart = skipWhitespace(text, eqPos + 1)
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, false)
    if (valueEnd > valueStart) {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      out += text.slice(copied, valueStart) + '[hidden]'
      copied = valueEnd
    } else if (valueStart >= text.length || QUERY_VALUE_BREAK.test(text[valueStart]!) || text[valueStart] === ')') {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
    }
    i = valueEnd
  }

  return { text: copied === 0 ? text : out + text.slice(copied), keySpans }
}

function atomicPlaceholderSpans(text: string): Array<readonly [number, number]> {
  if (!text.includes('[')) return []
  const spans: Array<readonly [number, number]> = []
  ATOMIC_PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ATOMIC_PLACEHOLDER_RE.exec(text)) !== null) {
    spans.push([match.index, match.index + match[0].length])
  }
  return spans
}

function insideAnySpan(spans: ReadonlyArray<readonly [number, number]>, offset: number): boolean {
  for (const [start, end] of spans) {
    if (offset >= start && offset < end) return true
  }
  return false
}

function scanUnquotedKeyValueEnd(text: string, valueStart: number, isCookie: boolean): number {
  let valueEnd = valueStart
  let parenDepth = 0
  let bracketDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (isCookie && valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        if (openQuote.length === 1 && (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]!))) {
          break
        }
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
        if (quotedEnd !== undefined) {
          valueEnd = quotedEnd.closeEnd
          continue
        }
        valueEnd = innerStart
        continue
      }
    }
    if (KEY_VALUE_BREAK.test(ch)) break
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
        // Preserve a trailing escaped quote delimiter (`\"` / `\'`) belonging to an enclosing escaped string.
        valueEnd += bs % 2 === 1 ? bs - 1 : bs
        break
      }
      valueEnd += bs
      continue
    }
    if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')') {
      if (parenDepth === 0) {
        const after = text[valueEnd + 1]
        if (after === undefined || /[\s"'`<>{}.,;:)\]]/.test(after)) break
      } else {
        parenDepth -= 1
      }
    } else if (ch === '[') {
      bracketDepth += 1
    } else if (ch === ']') {
      if (bracketDepth === 0) {
        const after = text[valueEnd + 1]
        if (after === undefined || /[\s"'`<>{}.,;:)\]]/.test(after)) break
      } else {
        bracketDepth -= 1
      }
    } else if (ch === ';') {
      const after = text[valueEnd + 1]
      if (after === undefined || /[\s"'`<>{}]/.test(after)) {
        if (isCookie) {
          let next = valueEnd + 1
          while (text[next] === ' ' || text[next] === '\t') next += 1
          if (COOKIE_PAIR_START_RE.test(text.slice(next, next + 128))) {
            valueEnd = next
            continue
          }
        }
        break
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function scanSingleAuthParam(text: string, pos: number): number {
  const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(pos, pos + 64))
  if (keyMatch === null) return -1
  const valStart = pos + keyMatch[0].length
  if (valStart >= text.length) return -1
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    const innerStart = valStart + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
    if (quotedEnd !== undefined) return quotedEnd.closeEnd
    const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
    return unquotedEnd > innerStart ? unquotedEnd : -1
  }
  const ch = text[valStart]!
  if (ch === '=' || KEY_VALUE_BREAK.test(ch) || ch === ';' || ch === ')' || ch === ']') return -1
  const end = scanUnquotedKeyValueEnd(text, valStart, false)
  return end > valStart ? end : -1
}

function scanAuthParamListEnd(text: string, start: number): number {
  const firstEnd = scanSingleAuthParam(text, start)
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  while (cursor < text.length) {
    let next = cursor
    while (text[next] === ' ' || text[next] === '\t') next += 1
    if (text[next] !== ',') break
    next += 1
    while (text[next] === ' ' || text[next] === '\t') next += 1
    const nextEnd = scanSingleAuthParam(text, next)
    if (nextEnd <= next) break
    cursor = nextEnd
  }
  return cursor
}

function scanAuthPayloadEnd(text: string, start: number): number {
  if (start >= text.length) return start
  const paramEnd = scanAuthParamListEnd(text, start)
  if (paramEnd > start) return paramEnd
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
    if (quotedEnd !== undefined) return quotedEnd.closeEnd
    const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
    return unquotedEnd > innerStart ? unquotedEnd : start
  }
  return scanUnquotedKeyValueEnd(text, start, false)
}

function scanKeyValueEnd(
  text: string,
  valueStart: number,
  openQuote: string,
  normalizedKey: string,
): { valueEnd: number; closeEnd: number; quoted: boolean } {
  if (openQuote !== '') {
    const quotedEnd = scanQuotedEnd(text, valueStart, openQuote)
    if (quotedEnd !== undefined) {
      return { valueEnd: quotedEnd.valueEnd, closeEnd: quotedEnd.closeEnd, quoted: true }
    }
  }
  const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
  const valueEnd = scanUnquotedKeyValueEnd(text, valueStart, isCookie)
  return { valueEnd, closeEnd: valueEnd, quoted: false }
}

function redactKeyValueCredentials(text: string, keySpans: ReadonlyArray<readonly [number, number]>): string {
  const placeholderSpans = atomicPlaceholderSpans(text)
  KEY_VALUE_CANDIDATE_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = KEY_VALUE_CANDIDATE_RE.exec(text)) !== null) {
    const keyStart = match.index + match[1]!.length
    const rawKey = match[2]!
    const openQuote = match[3] ?? ''
    if (!isSensitiveCredentialKey(rawKey, 'keyValue')) continue
    if (keySpans.length > 0 && insideAnySpan(keySpans, keyStart)) continue
    if (placeholderSpans.length > 0 && insideAnySpan(placeholderSpans, keyStart)) continue
    const normalizedKey = normalizeSensitiveKey(rawKey)
    const isAuthHeader = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueStart = match.index + match[0].length
    if (openQuote === '' && startsWithNextHeader(text.slice(valueStart, valueStart + 48))) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
      continue
    }
    const scanned = scanKeyValueEnd(text, valueStart, openQuote, normalizedKey)
    let valueEnd = scanned.valueEnd
    const quoted = scanned.quoted
    if (valueEnd === valueStart) {
      if (quoted) KEY_VALUE_CANDIDATE_RE.lastIndex = scanned.closeEnd
      continue
    }
    let authSchemePrefix = ''
    if (quoted) {
      const quotedRaw = text.slice(valueStart, valueEnd)
      const schemeMatch = QUOTED_AUTH_SCHEME_RE.exec(quotedRaw)
      if (schemeMatch !== null && schemeMatch[0].length < quotedRaw.length) {
        const schemeLower = schemeMatch[1]!.toLowerCase()
        if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
          authSchemePrefix = schemeMatch[0]
        }
      }
    } else {
      const firstWordRaw = text.slice(valueStart, valueEnd)
      const firstWord = firstWordRaw.toLowerCase()
      const hasSpaceAfter = isHorizontalSpace(text[valueEnd])
      if (hasSpaceAfter && firstWord !== '[hidden]') {
        let afterSpace = valueEnd
        while (isHorizontalSpace(text[afterSpace])) afterSpace += 1
        const isNextHeader = startsWithNextHeader(text.slice(afterSpace, afterSpace + 48))
        if (!isNextHeader) {
          if (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord))) {
            let nextEnd: number
            if (isAuthHeader) {
              nextEnd = scanAuthPayloadEnd(text, afterSpace)
            } else {
              const afterQuote = readQuoteDelimiter(text, afterSpace)
              if (afterQuote !== '') {
                const innerStart = afterSpace + afterQuote.length
                const quotedEnd = scanQuotedEnd(text, innerStart, afterQuote)
                if (quotedEnd !== undefined) {
                  nextEnd = quotedEnd.closeEnd
                } else {
                  const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
                  nextEnd = unquotedEnd > innerStart ? unquotedEnd : afterSpace
                }
              } else {
                nextEnd = scanUnquotedKeyValueEnd(text, afterSpace, false)
              }
            }
            if (nextEnd > afterSpace) {
              authSchemePrefix = text.slice(valueStart, afterSpace)
              valueEnd = nextEnd
            }
          } else if (isAuthHeader && AUTH_SCHEME_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const nextEnd = scanAuthPayloadEnd(text, afterSpace)
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          } else if (COLON_PREFIX_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const afterQuote = readQuoteDelimiter(text, afterSpace)
            let nextEnd: number
            if (afterQuote !== '') {
              const innerStart = afterSpace + afterQuote.length
              const quotedEnd = scanQuotedEnd(text, innerStart, afterQuote)
              if (quotedEnd !== undefined) {
                nextEnd = quotedEnd.closeEnd
              } else {
                const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
                nextEnd = unquotedEnd > innerStart ? unquotedEnd : afterSpace
              }
            } else {
              nextEnd = scanUnquotedKeyValueEnd(text, afterSpace, false)
            }
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          }
        }
      }
    }
    const rawValue = text.slice(valueStart, valueEnd)
    const nextIndex = quoted ? scanned.closeEnd : valueEnd
    if (
      ALREADY_REDACTED_VALUE_RE.test(rawValue)
      || (authSchemePrefix !== '' && rawValue.slice(authSchemePrefix.length) === '[hidden]')
    ) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = nextIndex
      continue
    }
    out += text.slice(copied, valueStart) + authSchemePrefix + '[hidden]'
    copied = valueEnd
    KEY_VALUE_CANDIDATE_RE.lastIndex = nextIndex
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function truncateDiagnosticText(out: string, maxLength: number): string {
  const keep = Math.max(1, maxLength - 1)
  let cut = keep
  // Avoid slicing an atomic redaction placeholder like `[hidden]` or `[custom-relay]` in half.
  const openBracket = out.lastIndexOf('[', cut - 1)
  if (openBracket > 0) {
    const closeBracket = out.indexOf(']', openBracket)
    if (closeBracket >= cut && closeBracket - openBracket <= 24) {
      cut = openBracket
    }
  }
  return `${out.slice(0, cut)}…`
}

/**
 * Strips control characters, redacts credentials (URL userinfo, query/fragment tokens,
 * Bearer/Basic headers, JWTs, API keys, PEM blocks, and key=value secrets), and bounds length.
 */
export function sanitizeSocketDiagnosticText(
  input: unknown,
  maxLength = DEFAULT_MAX_DIAGNOSTIC_LENGTH,
  beforeTruncate?: (text: string) => string,
): string {
  if (typeof input !== 'string') return ''
  let out = stripControlChars(input)
  if (out === '') return ''
  out = out.replace(PEM_BLOCK_RE, '[hidden]')
  out = out.replace(URL_USERINFO_RE, '$1[hidden]@')
  out = redactEncodedUrlUserinfo(out)
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  out = redactEncodedQueryCredentials(out)
  const queryCleaned = redactQueryCredentials(out)
  out = redactKeyValueCredentials(queryCleaned.text, queryCleaned.keySpans)
  if (typeof beforeTruncate === 'function') {
    try {
      const transformed = beforeTruncate(out)
      if (typeof transformed === 'string') out = transformed
    } catch {}
  }
  if (Number.isFinite(maxLength) && out.length > maxLength) {
    return truncateDiagnosticText(out, maxLength)
  }
  return out
}

/**
 * Keeps only scheme, host, and pathname of a relay URL so userinfo, query tokens,
 * and fragments never appear in diagnostics.
 */
export function sanitizeRelayUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return sanitizeSocketDiagnosticText(trimmed)
  }
}

function safeGet(obj: unknown, key: string | number): unknown {
  if (obj === null || obj === undefined || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined
  try {
    return (obj as Record<string | number, unknown>)[key]
  } catch {
    return undefined
  }
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value)
  } catch {
    return false
  }
}

function normalizeErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = stripControlChars(raw)
  if (clean === '' || clean.length > 64) return undefined
  if (!/^[A-Za-z0-9_.:-]+$/.test(clean)) return undefined
  // Reject credential-shaped error codes (e.g. `sk-live-...`, JWTs, access keys) so secrets never leak via `code`.
  if (sanitizeSocketDiagnosticText(clean, 64) !== clean) return undefined
  return clean
}

function normalizeHttpStatus(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined
  if (raw < 100 || raw > 599) return undefined
  return raw
}

function addDistinctMessage(messages: string[], raw: unknown, beforeTruncate?: (text: string) => string): void {
  const clean = sanitizeSocketDiagnosticText(raw, DEFAULT_MAX_DIAGNOSTIC_LENGTH, beforeTruncate)
  if (clean === '') return
  const lower = clean.toLowerCase()
  for (let i = 0; i < messages.length; i += 1) {
    const existingLower = messages[i]!.toLowerCase()
    if (existingLower === lower || existingLower.includes(lower)) return
    if (lower.includes(existingLower)) {
      messages[i] = clean
      return
    }
  }
  messages.push(clean)
}

/**
 * Extracts sanitized underlying `error`, `message`, `code`, `statusCode`, and `cause` /
 * `AggregateError.errors` details from a WebSocket `onerror` event across Node undici,
 * `ws`, browsers, and custom sockets.
 */
export function extractSocketErrorDetails(event: unknown, options?: SanitizeDiagnosticOptions): ExtractedSocketError {
  if (event === null || event === undefined) return {}
  const beforeTruncate = options?.beforeTruncate
  if (typeof event === 'string') {
    const detail = sanitizeSocketDiagnosticText(event, DEFAULT_MAX_DIAGNOSTIC_LENGTH, beforeTruncate)
    return detail ? { detail } : {}
  }
  if (typeof event !== 'object') return {}

  const messages: string[] = []
  const codes: string[] = []
  let statusCode: number | undefined
  let fallbackSyscall: string | undefined
  let fallbackErrno: number | string | undefined
  let visitedNodes = 0
  const seen = new WeakSet<object>()

  const pushCode = (raw: unknown): void => {
    const code = normalizeErrorCode(raw)
    if (code !== undefined && !codes.includes(code)) codes.push(code)
  }

  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_CAUSE_DEPTH || visitedNodes >= MAX_VISIT_NODES || value === null || value === undefined) return
    if (typeof value === 'string') {
      addDistinctMessage(messages, value, beforeTruncate)
      return
    }
    if (typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    visitedNodes += 1

    // Read each property once via safeGet so hostile/exotic objects with throwing getters cannot crash the host.
    const messageVal = safeGet(value, 'message')
    if (typeof messageVal === 'string') addDistinctMessage(messages, messageVal, beforeTruncate)
    pushCode(safeGet(value, 'code'))

    if (statusCode === undefined) {
      statusCode = normalizeHttpStatus(safeGet(value, 'statusCode'))
        ?? normalizeHttpStatus(safeGet(value, 'status'))
      if (statusCode === undefined) {
        const responseVal = safeGet(value, 'response')
        if (responseVal !== null && responseVal !== undefined && typeof responseVal === 'object') {
          statusCode = normalizeHttpStatus(safeGet(responseVal, 'statusCode'))
            ?? normalizeHttpStatus(safeGet(responseVal, 'status'))
        }
      }
    }
    if (fallbackSyscall === undefined) {
      const syscallVal = safeGet(value, 'syscall')
      if (typeof syscallVal === 'string') {
        const syscall = normalizeErrorCode(syscallVal)
        if (syscall !== undefined) fallbackSyscall = syscall
      }
    }
    if (fallbackErrno === undefined) {
      const errnoVal = safeGet(value, 'errno')
      if (typeof errnoVal === 'number' || typeof errnoVal === 'string') {
        fallbackErrno = errnoVal
      }
    }

    const nestedError = safeGet(value, 'error')
    if (nestedError !== undefined) visit(nestedError, depth + 1)
    const nestedCause = safeGet(value, 'cause')
    if (nestedCause !== undefined) visit(nestedCause, depth + 1)
    const errorsVal = safeGet(value, 'errors')
    if (safeIsArray(errorsVal)) {
      const rawLength = safeGet(errorsVal, 'length')
      const len = typeof rawLength === 'number' && Number.isFinite(rawLength) && rawLength > 0
        ? Math.min(Math.floor(rawLength), MAX_AGGREGATE_SCAN)
        : 0
      let taken = 0
      for (let idx = 0; idx < len; idx += 1) {
        if (taken >= MAX_AGGREGATE_ERRORS || visitedNodes >= MAX_VISIT_NODES) break
        const beforeCount = messages.length + codes.length
        visit(safeGet(errorsVal, idx), depth + 1)
        if (messages.length + codes.length > beforeCount) taken += 1
      }
    }
  }

  visit(event, 0)

  // Prefer the deepest/most specific underlying error code (e.g. cause.code over generic wrapper).
  const rawCode = codes.length > 0 ? codes[codes.length - 1] : undefined
  const code = rawCode !== undefined && typeof beforeTruncate === 'function'
    ? (sanitizeSocketDiagnosticText(rawCode, 64, beforeTruncate) || undefined)
    : rawCode
  let detail = messages.join('; ')

  if (statusCode !== undefined && !detail.includes(String(statusCode))) {
    detail = detail ? `${detail} (HTTP ${statusCode})` : `HTTP ${statusCode}`
  }

  if (code !== undefined) {
    if (detail === '') {
      detail = code
    } else if (!detail.toLowerCase().includes(code.toLowerCase())) {
      detail = `${code}: ${detail}`
    }
  } else if (detail === '' && fallbackSyscall !== undefined) {
    detail = fallbackErrno !== undefined ? `${fallbackSyscall} (errno ${fallbackErrno})` : fallbackSyscall
  }

  const sanitizedDetail = detail ? sanitizeSocketDiagnosticText(detail, DEFAULT_MAX_DIAGNOSTIC_LENGTH, beforeTruncate) : ''
  return {
    ...(code !== undefined ? { code } : {}),
    ...(sanitizedDetail !== '' ? { detail: sanitizedDetail } : {}),
  }
}

/** Extracts sanitized WebSocket close code, reason, and clean flag from a CloseEvent. */
export function extractSocketCloseDetails(event: unknown, options?: SanitizeDiagnosticOptions): ExtractedSocketClose {
  if (event === null || event === undefined || typeof event !== 'object') return {}
  const rawCode = safeGet(event, 'code')
  const closeCode = typeof rawCode === 'number' && Number.isInteger(rawCode) && rawCode >= 0 && rawCode <= 65535
    ? rawCode
    : undefined
  const rawReasonVal = safeGet(event, 'reason')
  const rawReason = typeof rawReasonVal === 'string'
    ? sanitizeSocketDiagnosticText(rawReasonVal, DEFAULT_MAX_DIAGNOSTIC_LENGTH, options?.beforeTruncate)
    : ''
  const closeReason = rawReason !== '' ? rawReason : undefined
  const rawWasClean = safeGet(event, 'wasClean')
  const wasClean = typeof rawWasClean === 'boolean' ? rawWasClean : undefined
  return {
    ...(closeCode !== undefined ? { closeCode } : {}),
    ...(closeReason !== undefined ? { closeReason } : {}),
    ...(wasClean !== undefined ? { wasClean } : {}),
  }
}

export function formatSocketErrorMessage(info: ExtractedSocketError, closeInfo?: ExtractedSocketClose): string {
  const parts: string[] = []
  if (info.detail) parts.push(info.detail)
  if (closeInfo?.closeCode !== undefined && closeInfo.closeReason !== undefined) {
    parts.push(`code ${closeInfo.closeCode}: ${closeInfo.closeReason}`)
  } else if (closeInfo?.closeCode !== undefined) {
    parts.push(`code ${closeInfo.closeCode}`)
  } else if (closeInfo?.closeReason !== undefined) {
    parts.push(closeInfo.closeReason)
  }
  return parts.length > 0
    ? `The Server did not answer the connection (${parts.join('; ')}).`
    : 'The Server did not answer the connection.'
}

export function formatSocketCloseMessage(info: ExtractedSocketClose): string {
  if (info.closeCode !== undefined && info.closeReason !== undefined) {
    return `The Server closed the connection (code ${info.closeCode}: ${info.closeReason}).`
  }
  if (info.closeCode !== undefined) {
    return `The Server closed the connection (code ${info.closeCode}).`
  }
  if (info.closeReason !== undefined) {
    return `The Server closed the connection (${info.closeReason}).`
  }
  return 'The Server closed the connection.'
}

/**
 * A close after the control hello succeeded is considered normal only for a clean
 * RFC 6455 Normal Closure (1000) or an unannotated clean mock close. Any close before
 * hello.ack, any non-1000 close code, or any unclean close is treated as abnormal.
 */
export function isNormalSocketClose(accepted: boolean, info: ExtractedSocketClose): boolean {
  if (!accepted) return false
  if (info.closeCode === 1000 && info.wasClean !== false) return true
  if (info.closeCode === undefined && info.closeReason === undefined && info.wasClean !== false) return true
  return false
}
