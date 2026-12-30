// Slack: Socket Mode over a WebSocket for inbound (xapp- token opens a
// connection URL with apps.connections.open, every envelope must be ACKed,
// disconnect frames mean reconnect), the Web API (xoxb- token) for sends and
// edits. A message in an `im` channel is direct; `app_mention` is the group
// trigger. Buttons are Block Kit actions; block_actions come back as
// interactive envelopes. Wire details ported from dsh-im (MIT, see NOTICE).
import { chunkMarkdown } from '../format.js'
import {
  createChatQueue, detectImageMediaType, discardBody, fetchTimeoutOf, fetchWithDeadline,
  FILE_LIMIT, IMAGE_LIMIT, isPreConnectError, mediaSignal, readCappedBytes, readJson, sanitizeFilename,
} from './media.js'
import { MAX_TIMER_MS, parseRetryAfter, retryDelay } from './retry.js'
import { boundPeerClose, closeOrTerminate, socketClass, startSocketPing, terminateSocket } from './socket.js'

// The production socket comes from socket.js: `ws` with terminate(), so a
// gateway that blackholes close frames cannot leak its TCP transport on every
// reconnect; a test's own WebSocket class still wins there.
const teardown = terminateSocket

const API = 'https://slack.com/api/'
const TEXT_LIMIT = 4000
const CHANNEL_TITLES_MAX = 500
const USERS_MAX = 500
const USERS_MISS_TTL_MS = 60_000
const DOWNLOAD_MAX_REDIRECTS = 3
const SLACK_IMAGE_MAX_BYTES = 20 * 1024 * 1024
const SLACK_FILE_MAX_BYTES = 20 * 1024 * 1024
// Defaults for the channel history that rides along with a wake-up. A connection
// can override both through historyLimit / historyMessageLimit: 0 historyLimit
// turns the context block off, other limits clamp to the bounds below.
const HISTORY_LIMIT = 15
const HISTORY_LIMIT_MAX = 50
const HISTORY_MESSAGE_LIMIT = 500
const HISTORY_MESSAGE_LIMIT_MIN = 50
const HISTORY_MESSAGE_LIMIT_MAX = 2000
// Bot-authored triggers are rate limited so two bots cannot loop: at most two
// answers per channel in a minute, and at most three in a row inside one thread.
// A human message in the thread resets that thread's streak; human triggers are
// never limited.
const BOT_CHANNEL_WINDOW_MS = 60_000
const BOT_CHANNEL_MAX = 2
const BOT_THREAD_MAX = 3
const PARTICIPATED_MAX = 500
const RECENT_EVENTS_MAX = 500
// How long a fresh socket gets to deliver the Socket Mode `hello` envelope.
// Without this deadline a server that accepts the connection but never speaks
// held the adapter open forever: no close event, no reconnect, no status.
const SOCKET_TIMEOUT = 30_000
// A half-open Socket Mode connection (TCP alive, no close, no frames) used to
// stay "ready" forever. Any received frame refreshes lastFrameAt, and a health
// check armed after `hello` tears the socket down once it has been silent longer
// than SOCKET_IDLE_TIMEOUT. Slack normally sends a frame every few seconds, so
// 60s of silence is a dead peer, not a quiet channel.
const SOCKET_IDLE_TIMEOUT = 60_000
const SOCKET_HEALTH_INTERVAL = 30_000
// The hourglass reaction put on a triggered message while the Bot works on it.
const WORKING_REACTION = 'hourglass_flowing_sand'
// Pending reactions without a reply are cleared after this long (the next
// trigger in the same channel also prunes them).
const REACTION_PENDING_TTL = 15 * 60 * 1000
const REACTION_SWEEP_INTERVAL = 60_000
const REACTION_PENDING_MAX_PER_CHAT = 50

const positiveMs = (value, fallback) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}
// A section block's `text` is capped at 3000 characters. Slack rejects the whole
// message with invalid_blocks when one is longer, so the blocks have to be split
// by that limit even though the message-level `text` field allows more.
const SECTION_LIMIT = 3000
const FENCE = '```'

// Retried multi-chunk sends must not repeat chunks already posted: the core
// retries the same message object, so delivered chunks are tracked here and
// retries resume at the first chunk that did not complete.
const delivered = new WeakMap()

const apiBase = env => `${String(env.config?.api ?? API).replace(/\/+$/, '')}/`

const escapeRegex = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Both outbound upload_url targets and inbound file url_private downloads carry
// sensitive content or Bearer bot credentials. Only official Slack HTTPS hosts
// (or an explicitly configured test/proxy API host) without embedded URL
// credentials are trusted.
const isTrustedSlackUrl = (raw, env) => {
  let parsed
  try { parsed = raw instanceof URL ? raw : new URL(String(raw ?? '')) } catch { return undefined }
  if (parsed.username !== '' || parsed.password !== '') return undefined
  const customApiOrigin = (() => {
    try { return env.config?.api ? new URL(String(env.config.api)).origin : '' } catch { return '' }
  })()
  const trusted = (customApiOrigin !== '' && parsed.origin === customApiOrigin && (parsed.protocol === 'http:' || parsed.protocol === 'https:'))
    || (parsed.protocol === 'https:' && (parsed.port === '' || parsed.port === '443')
      && /(^|\.)(slack\.com|slack-edge\.com|slack-files\.com)$/i.test(parsed.hostname))
  return trusted ? parsed : undefined
}

// Slack reports most logical errors as HTTP 200 with `ok: false` and an error
// string, while outages and edge proxies surface as bare HTTP statuses with HTML
// or empty bodies. Both carry the verdict on retryability: the transient statuses
// (5xx, 429, 408) and Slack's transient error strings mean try again, and so does
// a bare malformed body — a genuine `invalid_auth` or `channel_not_found` is what
// is permanent. The earlier shape classified by the error string alone, so a
// `HTTP 502` fallback was marked permanent: Socket Mode never reconnected again
// and the send queue dropped every retry. A transient verdict from either side
// wins over a permanent one, because a wrongly permanent error silently drops
// messages (or the whole socket) while a wrongly retryable one only burns a few
// bounded attempts before the send is parked.
const TRANSIENT_CODES = new Set([
  // `ratelimited` (no underscore) is what Slack really sends; `rate_limited`
  // is kept for the fixtures and proxies that spell it with one.
  'ratelimited', 'rate_limited', 'fatal_error', 'internal_error',
  'service_unavailable', 'request_timeout',
])

const fail = (reason, status, headers) => {
  const code = String(reason ?? '')
  const bare = /^HTTP (\d+)$/.exec(code)
  const http = Number.isFinite(status) ? status : (bare === null ? undefined : Number(bare[1]))
  const transient = TRANSIENT_CODES.has(code) || (http !== undefined && (http >= 500 || http === 429 || http === 408))
  const permanent = !transient && (
    (http !== undefined && http >= 400 && http < 500)
    || (bare === null && code !== '')
  )
  const error = new Error(`Slack answered ${code.replaceAll('_', ' ')}`)
  // The raw Slack error code (or `HTTP <status>`) travels separately from the
  // human sentence, so logs and the settings page can name the failure without
  // quoting a response body.
  error.code = code
  error.permanent = permanent
  // `failClass` in im/index.js reads any 4xx status except 429 as permanent on
  // its own, no matter what `permanent` says, so a retryable 408 must not carry
  // it. Every other status agrees with `permanent` and stays for logging.
  if (http !== undefined && http !== 408) error.status = http
  // The Retry-After hint only means something when the failure is retried; on a
  // permanent error it would make the socket reconnect loop retry what it just
  // gave up on.
  if (!permanent) {
    const retryAfter = parseRetryAfter(headers)
    if (retryAfter !== undefined) error.retryAfter = retryAfter
  }
  return error
}

// The one place a non-2xx refusal may lose its verdict: the body read itself.
// readJson() throws transport errors (deadline TimeoutError, stop() AbortError,
// a reset stream) untouched, and rethrowing one of those bare dropped the HTTP
// status, the permanent/transient verdict, and the Retry-After hint with it —
// a 401 or 403 with a stalled error page retried forever instead of failing,
// a 429 lost its Retry-After, and files.completeUploadExternal even misread the
// throw as `unknown` and the queue dropped the image reply outright. A response
// that carries any status at all is a definite answer (Slack refused the send,
// so nothing was delivered), never an unknown outcome: the verdict is rebuilt
// from the status and headers, with the transport error kept as the cause.
// When the response IS ok, delivery may already have happened server-side, so
// callers that must not duplicate (chat.postMessage, completeUploadExternal)
// pass `unknownOnOkError` instead and everything else rethrows the bare error.
const readSlackJson = async (response, signal, { unknownOnOkError } = {}) => {
  let jsonOk = false
  let value
  try {
    ({ ok: jsonOk, value } = await readJson(response, { allowInvalid: true, signal }))
  } catch (error) {
    if (!response.ok) {
      const failure = fail(`HTTP ${response.status}`, response.status, response.headers)
      failure.cause = error
      throw failure
    }
    if (unknownOnOkError !== undefined) {
      throw Object.assign(new Error(unknownOnOkError), { unknown: true, cause: error })
    }
    throw error
  }
  if (response.ok && (!jsonOk || value === null || typeof value !== 'object' || Array.isArray(value)) && unknownOnOkError !== undefined) {
    throw Object.assign(new Error(unknownOnOkError), { unknown: true })
  }
  return value && typeof value === 'object' ? value : {}
}

// Splits markdown into fenced code blocks, inline code spans, and prose so
// formatting and mention rewrites never mangle code contents.
const splitCodeSegments = (text) => {
  const src = String(text ?? '')
  const segments = []
  let i = 0
  let proseStart = 0

  const flushProse = (end) => {
    if (end > proseStart) segments.push({ kind: 'prose', text: src.slice(proseStart, end) })
  }

  while (i < src.length) {
    // Fenced code block: line-starting ``` with optional info string (no backticks)
    // followed by a newline and a matching closing ``` line.
    if (i === 0 || src[i - 1] === '\n') {
      let lead = i
      while (lead < src.length && lead - i < 3 && src[lead] === ' ') lead += 1
      if (src.startsWith(FENCE, lead)) {
        const lineEnd = src.indexOf('\n', lead + FENCE.length)
        if (lineEnd !== -1) {
          const info = src.slice(lead + FENCE.length, lineEnd)
          if (!info.includes('`')) {
            const closeRe = /\r?\n {0,3}```[ \t]*(?=\r?\n|$)/g
            closeRe.lastIndex = lineEnd
            const closeMatch = closeRe.exec(src)
            if (closeMatch !== null) {
              flushProse(i)
              const end = closeMatch.index + closeMatch[0].length
              segments.push({ kind: 'fence', text: src.slice(i, end), openEnd: lineEnd - i + 1 })
              i = end
              proseStart = i
              continue
            }
          }
        }
      }
    }
    // Inline code span: run of N backticks closed by an exact run of N backticks.
    if (src[i] === '`') {
      let ticks = 0
      while (i + ticks < src.length && src[i + ticks] === '`') ticks += 1
      let j = i + ticks
      let found = -1
      while (j < src.length) {
        if (src[j] === '\n' && src[j + 1] === '\n') break
        if (src[j] === '`') {
          let run = 0
          while (j + run < src.length && src[j + run] === '`') run += 1
          if (run === ticks) { found = j + run; break }
          j += run
          continue
        }
        j += 1
      }
      if (found !== -1) {
        flushProse(i)
        segments.push({ kind: 'code', text: src.slice(i, found) })
        i = found
        proseStart = i
        continue
      }
      i += ticks
      continue
    }
    i += 1
  }
  flushProse(src.length)
  return segments
}

const escapeSlackAngle = text => String(text ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')

const formatSlackInline = text => text
  // Italic first: Slack spells bold *text* and italic _text_, so converting bold
  // first would hand the italic rule a "*bold*" that it then rewrites to _bold_.
  // Require non-space/non-star after opener and non-space before closer so list
  // bullets like `* **item**` never pair with bold markers.
  .replace(/(^|\s)\*(?![\s*])([^*\n]+?)(?<!\s)\*(?!\*)/g, '$1_$2_')
  .replace(/\*\*([^*]+)\*\*/g, '*$1*')
  .replace(/~~([^~\n]+)~~/g, '~$1~')

// Replaces Markdown links `[label](url)` with balanced-paren URLs.
const replaceMarkdownLinks = (prose, makeToken) => {
  let out = ''
  let i = 0
  while (i < prose.length) {
    if (prose[i] !== '[') {
      out += prose[i]
      i += 1
      continue
    }
    // Find closing `]` on the same line (not nested `[` or newline).
    let closeBracket = -1
    for (let j = i + 1; j < prose.length; j += 1) {
      if (prose[j] === '\n') break
      if (prose[j] === '\\' && j + 1 < prose.length) { j += 1; continue }
      if (prose[j] === '[') break
      if (prose[j] === ']') { closeBracket = j; break }
    }
    if (closeBracket === -1 || prose[closeBracket + 1] !== '(') {
      out += prose[i]
      i += 1
      continue
    }
    let depth = 0
    let closeParen = -1
    for (let j = closeBracket + 2; j < prose.length; j += 1) {
      const ch = prose[j]
      if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') break
      if (ch === '\\' && j + 1 < prose.length) { j += 1; continue }
      if (ch === '(') { depth += 1; continue }
      if (ch === ')') {
        if (depth === 0) { closeParen = j; break }
        depth -= 1
      }
    }
    const label = prose.slice(i + 1, closeBracket)
    const url = closeParen === -1 ? '' : prose.slice(closeBracket + 2, closeParen)
    if (closeParen === -1 || label === '' || url === '') {
      out += prose[i]
      i += 1
      continue
    }
    out += makeToken(label, url)
    i = closeParen + 1
  }
  return out
}

const SLACK_TOKEN_RE = /<(?:#[A-Za-z0-9_-]+|@[A-Za-z0-9_-]+|![^>\n]+|(?:https?:\/\/|mailto:)[^>\s\n]+)(?:\|[^>\n]+)?>/g

const toMrkdwnProse = (prose) => {
  let sentinel = '\uE000'
  while (prose.includes(sentinel)) sentinel += '\uE001'
  const stash = []
  const put = (value) => {
    const id = stash.length
    stash.push(value)
    return `${sentinel}${id}${sentinel}`
  }
  // Preserve existing Slack mrkdwn angle tokens (<@U...>, <#C...>, <!here>, <url|label>).
  let work = prose.replace(SLACK_TOKEN_RE, match => put(match))
  // Convert Markdown links with balanced parentheses before escaping < and >.
  work = replaceMarkdownLinks(work, (label, url) => {
    const safeUrl = escapeSlackAngle(url)
    const safeLabel = formatSlackInline(escapeSlackAngle(label))
    return put(`<${safeUrl}|${safeLabel}>`)
  })
  work = formatSlackInline(escapeSlackAngle(work))
  if (stash.length === 0) return work
  const restoreRe = new RegExp(`${escapeRegex(sentinel)}(\\d+)${escapeRegex(sentinel)}`, 'g')
  let out = work
  for (let pass = 0; pass < stash.length && out.includes(sentinel); pass += 1) {
    out = out.replace(restoreRe, (_, id) => stash[Number(id)])
  }
  return out
}

const toMrkdwn = (markdown) => splitCodeSegments(markdown).map((seg) => {
  if (seg.kind === 'code') return seg.text
  if (seg.kind === 'fence') {
    // Slack mrkdwn does not support syntax-highlighting language tags on fenced
    // blocks and prints the info string as literal code if left in place.
    const open = seg.text.slice(0, seg.openEnd)
    const rest = seg.text.slice(seg.openEnd)
    const newline = open.endsWith('\r\n') ? '\r\n' : '\n'
    const strippedOpen = open.replace(/^( {0,3})```[^\n`]*\r?\n/, `$1${FENCE}${newline}`)
    return `${strippedOpen}${rest}`
  }
  return toMrkdwnProse(seg.text)
}).join('')

export default {
  id: 'slack',
  imageMaxBytes: SLACK_IMAGE_MAX_BYTES,
  fileMaxBytes: SLACK_FILE_MAX_BYTES,

  async check(fields, env) {
    const me = await call(env, fields, 'auth.test', {})
    if (me?.user_id === undefined) throw new Error('These credentials do not belong to a Slack bot')
    return { account: { id: String(me.user_id), name: me.user ? `@${me.user}` : String(me.user_id) } }
  },

  connect(fields, env, handlers) {
    const appToken = String(fields.appToken ?? '').trim()
    const botToken = String(fields.botToken ?? '').trim()
    let stopped = false
    const stopping = new AbortController()
    let socket
    let stopPing = () => {}
    let generation = 0
    let reconnectTimer
    let helloTimer
    let healthTimer
    let lastFrameAt = 0
    let reconnectAttempt = 0
    let selfId = ''
    let selfLookup
    // Optional tuning hooks (tests use short values); production keeps 60s/30s.
    const socketIdleMs = positiveMs(env.config?.socketIdleTimeoutMs, SOCKET_IDLE_TIMEOUT)
    const socketHealthMs = positiveMs(env.config?.socketHealthIntervalMs, SOCKET_HEALTH_INTERVAL)
    const reactionPendingTtlMs = positiveMs(env.config?.reactionPendingTtlMs, REACTION_PENDING_TTL)
    const reactionSweepMs = positiveMs(env.config?.reactionSweepIntervalMs, REACTION_SWEEP_INTERVAL)
    // Bot ids this connection posted as (learned from auth.test and our own
    // chat.postMessage answers): their events are our own echo and are ignored.
    const selfBotIds = new Set()
    // Empty or missing wake names mean the wake-name channel is off: only an
    // @mention (or, when threads are on, a reply in a thread this Bot joined) wakes it.
    const wakeNames = parseWakeNames(fields.wakeNames)
    // `auto` (the default, including for connections saved before the field
    // existed) answers in the channel, and inside the thread when the message is
    // already in one; `thread` always replies in a thread; `flat` always answers
    // in the channel and never sets thread_ts outbound or joins a thread.
    const replyMode = fields.replyMode === 'flat' ? 'flat' : fields.replyMode === 'thread' ? 'thread' : 'auto'
    // Auto and thread keep the participated-thread trigger and may send into a
    // thread; flat does neither.
    const allowThreads = replyMode !== 'flat'
    const historyLimit = parseHistoryLimit(fields.historyLimit)
    const historyMessageLimit = parseHistoryMessageLimit(fields.historyMessageLimit)
    // In-memory, per connection (documented limitation): threads this Bot has
    // spoken in, keyed `channel:threadTs`. A reply inside one of them triggers
    // the Bot without an @mention or a wake name.
    const participated = new Map()
    const rememberParticipated = (channel, threadTs) => {
      if (!channel || !threadTs) return
      const key = `${channel}:${threadTs}`
      participated.delete(key)
      participated.set(key, Date.now())
      while (participated.size > PARTICIPATED_MAX) participated.delete(participated.keys().next().value)
    }
    // Bot-trigger rate limits: sliding one-minute window per channel, consecutive
    // streak per thread. Both are in-memory and forget on reconnect.
    const botChannelHits = new Map()
    const botThreadStreak = new Map()
    const botMayTrigger = (channelId, threadRoot) => {
      const now = Date.now()
      const hits = (botChannelHits.get(channelId) ?? []).filter(at => now - at < BOT_CHANNEL_WINDOW_MS)
      const threadKey = `${channelId}:${threadRoot ?? ''}`
      const streak = botThreadStreak.get(threadKey) ?? 0
      if (hits.length >= BOT_CHANNEL_MAX || streak >= BOT_THREAD_MAX) {
        botChannelHits.set(channelId, hits)
        return false
      }
      hits.push(now)
      botChannelHits.delete(channelId)
      botChannelHits.set(channelId, hits)
      while (botChannelHits.size > CHANNEL_TITLES_MAX) botChannelHits.delete(botChannelHits.keys().next().value)
      botThreadStreak.delete(threadKey)
      botThreadStreak.set(threadKey, streak + 1)
      while (botThreadStreak.size > CHANNEL_TITLES_MAX) botThreadStreak.delete(botThreadStreak.keys().next().value)
      return true
    }
    // Slack sends both an app_mention and a message.channels event for one
    // @mention; the message ts is the same, so the event is handled once.
    const recentEvents = new Set()
    const rememberEvent = (ts) => {
      if (ts === '') return
      recentEvents.add(ts)
      while (recentEvents.size > RECENT_EVENTS_MAX) recentEvents.delete(recentEvents.values().next().value)
    }
    // A ts whose delivery failed is released from recentEvents again and paced
    // here: the next redelivery of the same ts is accepted only after an
    // attempts-based backoff (5s, 10s, ... up to 60s). The host keeps the durable
    // attempt count and drops a ts after three failed attempts.
    const inboundFailures = new Map()
    const inboundBackoffMs = attempts => Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 60_000)

    // Slack's events carry the channel id, never the channel's name. It is
    // read once per channel through conversations.info and kept for the life
    // of the connection: with an empty title the settings page fell back to
    // "Direct message" for every channel the bot was bound in (#3182). The
    // cache holds the pending read too, so two mentions of the same channel
    // arriving back to back share one lookup. A lookup that fails — missing
    // channels:read scope, a 5xx, a timeout — or comes back without a name is
    // forgotten rather than cached, so the next message retries and the real
    // name replaces the fallback once scope or network recovers; the caller
    // falls back to the channel id for that one message, which never renders
    // as "Direct message".
    const channelTitles = new Map()
    const channelTitle = async (id) => {
      if (!id) return ''
      const known = channelTitles.get(id)
      if (known) {
        channelTitles.delete(id)
        channelTitles.set(id, known)
        return known
      }
      const pending = api('conversations.info', { channel: id }, 'get').then((info) => {
        const name = typeof info?.channel?.name === 'string' ? info.channel.name : ''
        if (!name && channelTitles.get(id) === pending) channelTitles.delete(id)
        return name
      }, () => {
        if (channelTitles.get(id) === pending) channelTitles.delete(id)
        return ''
      })
      channelTitles.set(id, pending)
      if (channelTitles.size > CHANNEL_TITLES_MAX) {
        channelTitles.delete(channelTitles.keys().next().value)
      }
      return pending
    }

    // LRU-bounded user display-name cache (#3927) populated lazily via
    // users.info (forgiving missing users:read scope) and inline `<@U|label>`
    // hints. Used for sender.name, inbound `<@U...>` resolution, and
    // unambiguous outbound `@displayName` -> `<@U...>` mention mapping.
    const users = new Map() // userId -> { name?: string, pending?: Promise<string>, expiresAt?: number }
    const rememberUser = (id, name) => {
      const cleanId = String(id ?? '').trim()
      const cleanName = String(name ?? '').trim()
      if (!cleanId || !cleanName) return
      users.delete(cleanId)
      users.set(cleanId, { name: cleanName })
      if (users.size > USERS_MAX) {
        users.delete(users.keys().next().value)
      }
    }
    const userName = async (id) => {
      const cleanId = String(id ?? '').trim()
      if (!cleanId || stopped) return ''
      const cached = users.get(cleanId)
      if (cached !== undefined) {
        if (cached.pending !== undefined) return cached.pending
        if (cached.expiresAt === undefined || cached.expiresAt > Date.now()) {
          users.delete(cleanId)
          users.set(cleanId, cached)
          return cached.name ?? ''
        }
        users.delete(cleanId)
      }
      const pending = api('users.info', { user: cleanId }, 'get').then((info) => {
        const u = info?.user
        const resolved = String(
          u?.profile?.display_name || u?.profile?.real_name || u?.real_name || u?.name || '',
        ).trim()
        if (users.get(cleanId)?.pending === pending) {
          if (resolved !== '') {
            users.delete(cleanId)
            users.set(cleanId, { name: resolved })
          } else {
            // Cache empty/missing profile briefly so bots without profile data
            // do not hammer users.info on every message.
            users.set(cleanId, { name: '', expiresAt: Date.now() + USERS_MISS_TTL_MS })
          }
        }
        return resolved
      }, (error) => {
        if (users.get(cleanId)?.pending === pending) {
          if (error?.permanent === true) {
            // Missing users:read scope or user_not_found: degrade gracefully
            // and avoid spamming Slack until TTL expires.
            users.set(cleanId, { name: '', expiresAt: Date.now() + USERS_MISS_TTL_MS })
          } else {
            users.delete(cleanId)
          }
        }
        return ''
      })
      users.set(cleanId, { pending })
      if (users.size > USERS_MAX) {
        users.delete(users.keys().next().value)
      }
      return pending
    }

    const resolveInboundMentions = async (rawText) => {
      const text = String(rawText ?? '')
      const mentionRe = /<@([A-Za-z0-9_-]+)(?:\|([^>\n]*))?>/g
      const matches = [...text.matchAll(mentionRe)]
      if (matches.length === 0) return text.trim()
      const replacements = await Promise.all(matches.map(async (match) => {
        const [full, uid, inlineLabel] = match
        if (selfId !== '' && uid === selfId) return ''
        const label = typeof inlineLabel === 'string' ? inlineLabel.trim() : ''
        if (label !== '') {
          if (!users.has(uid) || !users.get(uid)?.name) rememberUser(uid, label)
          return `@${label}`
        }
        const resolved = await userName(uid)
        return resolved !== '' ? `@${resolved}` : full
      }))
      let out = ''
      let cursor = 0
      for (let i = 0; i < matches.length; i += 1) {
        const match = matches[i]
        out += text.slice(cursor, match.index) + replacements[i]
        cursor = match.index + match[0].length
      }
      out += text.slice(cursor)
      return out.trim()
    }

    // Outside code fences and inline code spans, rewrite unambiguous cached
    // `@displayName` mentions into Slack `<@U...>` pings.
    const resolveOutboundMentions = (rawText) => {
      const text = String(rawText ?? '')
      if (users.size === 0 || !text.includes('@')) return text
      const byLower = new Map()
      const displayNames = []
      for (const [uid, entry] of users) {
        if (typeof entry?.name !== 'string' || entry.name === '') continue
        const lower = entry.name.toLowerCase()
        const existing = byLower.get(lower)
        if (existing === undefined) {
          byLower.set(lower, uid)
          displayNames.push(entry.name)
        } else if (existing !== uid) {
          byLower.set(lower, null)
        }
      }
      const uniqueNames = displayNames
        .filter(name => byLower.get(name.toLowerCase()) !== null)
        .sort((a, b) => b.length - a.length)
      if (uniqueNames.length === 0) return text
      const mentionRe = new RegExp(`(?<![\\w.@/])@(${uniqueNames.map(escapeRegex).join('|')})(?![\\w/-]|\\.\\w)`, 'gi')
      const urlOrLinkDestRe = /(\]\((?=[^)\n\s])[^()\n\s]*(?:\([^()\n\s]*\)[^()\n\s]*)*\)|https?:\/\/[^\s<>()]+)/g
      return splitCodeSegments(text).map((seg) => (
        seg.kind === 'prose'
          ? seg.text.split(urlOrLinkDestRe).map((part, idx) => (
            idx % 2 === 1
              ? part
              : part.replace(mentionRe, (full, matched) => {
                const uid = byLower.get(matched.toLowerCase())
                return uid ? `<@${uid}>` : full
              })
          )).join('')
          : seg.text
      )).join('')
    }

    // A send invoked after stop() must not touch the wire and carries `stopped`
    // so the core drops it. An in-flight send interrupted by stop() (e.g. while
    // saving settings or reading a stalled 503 body) rejects retryably WITHOUT
    // `stopped: true`, matching WeCom and QQ so im/index.js preserves it for the
    // restarted connection instead of dropping the reply.
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })
    const interruptedByStopError = () => new Error('Slack connection stopped before delivery')
    const api = (method, params, encoding) => call(env, { botToken }, method, params, stopping.signal, encoding)

    // The last `historyLimit` messages of a channel before `currentTs`, rendered
    // as a context block with time and author. It is context only: triggers are
    // decided from the triggering message alone, before this is ever fetched, and
    // a failure here never blocks the message.
    const historyContextOf = async (channel, currentTs) => {
      if (historyLimit === 0) return undefined
      try {
        // `latest` keeps the page from running past the triggering message when
        // the inbound queue has a backlog (Slack's `latest` is inclusive, so the
        // trigger and anything at or after it are still filtered out below).
        const params = { channel, limit: historyLimit, ...(currentTs !== '' ? { latest: currentTs } : {}) }
        const answer = await api('conversations.history', params, 'get')
        const messages = Array.isArray(answer?.messages) ? answer.messages : []
        const current = Number(currentTs)
        const lines = []
        for (const item of messages.slice().reverse()) {
          if (item === null || typeof item !== 'object') continue
          const ts = String(item.ts ?? '')
          if (ts === currentTs || (currentTs !== '' && Number.isFinite(current) && Number(ts) >= current)) continue
          const subtype = item.subtype
          if (subtype !== undefined && subtype !== 'file_share' && subtype !== 'thread_broadcast' && subtype !== 'bot_message') continue
          const raw = typeof item.text === 'string' ? item.text.replace(/\s+/g, ' ').trim() : ''
          if (raw === '') continue
          const text = raw.length > historyMessageLimit ? `${raw.slice(0, historyMessageLimit)}…` : raw
          const from = item.bot_id !== undefined || subtype === 'bot_message'
            ? `bot ${item.username ?? item.bot_id ?? '?'}`
            : `user ${item.user ?? item.username ?? '?'}`
          lines.push(`[${slackTime(item.ts)}] ${from}: ${text}`)
        }
        // Slack may return more than asked for (or entries we filtered): keep only
        // the most recent `historyLimit` lines, still oldest first.
        const kept = lines.slice(-historyLimit)
        return kept.length === 0 ? undefined : kept.join('\n')
      } catch (error) {
        // A missing history scope, a slow API or stop() all land here: the
        // message still goes through, just without the context block.
        env.log?.warn?.('ds-bot im: slack history for %s failed: %s', channel, error?.message ?? error)
        return undefined
      }
    }

    // ---- working reaction (hourglass) -------------------------------------
    // Per chat, triggered inbound messages whose reply has not been sent yet.
    // A successful (or definitively failed) reply removes the oldest pending
    // reaction for that chat; entries still waiting after the TTL (no reply was
    // ever produced) are cleaned on the next trigger and by a periodic sweep.
    // Reaction API failures only log — they never block the message or a send.
    const pendingReactions = new Map() // channel key -> [{ channel, ts, at, add, added, released }]
    const releaseReaction = async (entry) => {
      if (entry === undefined || entry.released === true) return
      entry.released = true
      await Promise.resolve(entry.add).catch(() => {})
      if (entry.added !== true) return
      try {
        await api('reactions.remove', { channel: entry.channel, timestamp: entry.ts, name: WORKING_REACTION })
      } catch (error) {
        env.log?.warn?.('ds-bot im: slack reactions.remove for %s/%s failed: %s', entry.channel, entry.ts, error?.message ?? error)
      }
    }
    const pruneReactions = (now = Date.now(), onlyChannel) => {
      const keys = onlyChannel === undefined ? [...pendingReactions.keys()] : [onlyChannel]
      for (const key of keys) {
        const list = pendingReactions.get(key)
        if (list === undefined) continue
        const kept = []
        for (const entry of list) {
          if (now - entry.at > reactionPendingTtlMs) void releaseReaction(entry)
          else kept.push(entry)
        }
        if (kept.length === 0) pendingReactions.delete(key)
        else pendingReactions.set(key, kept)
      }
    }
    const reactionSweep = setInterval(() => pruneReactions(Date.now()), reactionSweepMs)
    reactionSweep.unref?.()
    const addWorkingReaction = (channelId, eventTs) => {
      if (channelId === '' || eventTs === '') return
      pruneReactions(Date.now(), channelId)
      const list = pendingReactions.get(channelId) ?? []
      // A redelivery of the same message must not stack a second pending entry.
      if (list.some(entry => entry.ts === eventTs && entry.released !== true)) return
      const entry = { channel: channelId, ts: eventTs, at: Date.now(), added: undefined, released: false }
      entry.add = api('reactions.add', { channel: channelId, timestamp: eventTs, name: WORKING_REACTION })
        .then(() => { entry.added = true })
        .catch((error) => {
          entry.added = false
          env.log?.warn?.('ds-bot im: slack reactions.add for %s/%s failed: %s', channelId, eventTs, error?.message ?? error)
        })
      list.push(entry)
      while (list.length > REACTION_PENDING_MAX_PER_CHAT) void releaseReaction(list.shift())
      pendingReactions.set(channelId, list)
    }
    const settleWorkingReaction = (channelId) => {
      const list = pendingReactions.get(channelId)
      if (list === undefined || list.length === 0) return
      const entry = list.shift()
      if (list.length === 0) pendingReactions.delete(channelId)
      void releaseReaction(entry)
    }

    // Lazily retries auth.test when startup failed transiently and selfId is still unknown.
    const ensureSelfId = async () => {
      if (selfId !== '' || stopped) return selfId
      if (selfLookup !== undefined) return selfLookup
      selfLookup = api('auth.test', {}).then((me) => {
        const id = String(me?.user_id ?? '')
        if (id !== '') selfId = id
        if (me?.bot_id !== undefined) selfBotIds.add(String(me.bot_id))
        return selfId
      }, () => '').finally(() => { selfLookup = undefined })
      return selfLookup
    }

    const openUrl = async () => fetchWithDeadline(env.fetch, `${apiBase(env)}apps.connections.open`, {
      method: 'POST',
      headers: { authorization: `Bearer ${appToken}` },
      signal: stopping.signal,
    }, async (response, signal) => {
      const body = await readSlackJson(response, signal)
      // The HTTP status is part of the verdict, not just the body's `ok`: an
      // edge proxy answering non-2xx with a replayed `{ ok: true }` page must
      // not open a socket against an URL the refusal never handed out.
      if (!response.ok || !body.ok) throw fail(body.error ?? `HTTP ${response.status}`, response.status, response.headers)
      return body.url
    }, fetchTimeoutOf(env))

    // Inbound envelopes are serialized per channel so slow downloads or lookups
    // in one channel never head-of-line block messages in other channels.
    const enqueueChat = createChatQueue()

    const onEvent = async (event) => {
      if (event === null || typeof event !== 'object') return
      if (event.type !== 'message' && event.type !== 'app_mention') return
      // Plain messages, file shares, bot messages and thread broadcasts are read;
      // joins, edits, deletes and the rest are not messages a person wrote.
      const subtype = event.subtype
      if (subtype !== undefined && subtype !== 'file_share' && subtype !== 'bot_message' && subtype !== 'thread_broadcast') return
      const channelId = String(event.channel ?? '')
      const eventTs = String(event.ts ?? '')
      const direct = event.channel_type === 'im' || (event.channel_type === undefined && channelId.startsWith('D'))
      if (eventTs !== '' && recentEvents.has(eventTs)) return
      const held = eventTs !== '' ? inboundFailures.get(eventTs) : undefined
      if (held !== undefined && Date.now() < held.nextAt) return
      if (selfId === '') await ensureSelfId()
      if (stopped) return
      const botAuthor = event.bot_id !== undefined || subtype === 'bot_message'
      const authorId = String(event.user ?? event.bot_id ?? '')
      // Our own posts come back as events: never answer ourselves.
      if (authorId === '' || authorId === selfId || (event.bot_id !== undefined && selfBotIds.has(String(event.bot_id)))) return

      const eventThreadTs = event.thread_ts !== undefined && String(event.thread_ts) !== '' ? String(event.thread_ts) : undefined
      const threadRoot = direct ? undefined : (eventThreadTs ?? (eventTs !== '' ? eventTs : undefined))
      const inParticipatedThread = allowThreads && !direct && eventThreadTs !== undefined && participated.has(`${channelId}:${eventThreadTs}`)
      // A person speaking in a thread clears the Bot streak there (whether or
      // not that message itself triggers anything).
      if (!botAuthor && !direct && event.thread_ts !== undefined) botThreadStreak.delete(`${channelId}:${String(event.thread_ts)}`)

      const rawText = String(event.text ?? '').replaceAll(`<@${selfId}>`, '')
      const mentionEvent = event.type === 'app_mention'
      const woke = mentionsWake(rawText, wakeNames)
      // A direct message from a person always talks to the Bot; in channels it
      // takes an @mention, a wake name, or a reply in a thread the Bot joined.
      // A bot author has to earn the turn the same way even in a DM, so two bots
      // never ping-pong on every message.
      const triggered = direct
        ? (!botAuthor || mentionEvent || woke)
        : (mentionEvent || woke || inParticipatedThread)
      if (!triggered) return
      // Only bot-authored triggers are rate limited; a person is never throttled.
      if (botAuthor && !botMayTrigger(channelId, threadRoot)) return
      rememberEvent(eventTs)
      // Show an hourglass on the triggered message right away; best effort, the
      // add request runs in the background and is paired with the reply remove.
      addWorkingReaction(channelId, eventTs)

      const images = []
      const files = []
      for (const file of event.files ?? []) {
        if (stopped) return
        const mediaType = String(file.mimetype ?? '')
        const asImage = mediaType.startsWith('image/')
        const bytes = await download(file.url_private, botToken, env, asImage ? IMAGE_LIMIT : FILE_LIMIT, stopping.signal).catch(() => undefined)
        if (bytes === undefined || bytes.length === 0) continue
        const name = sanitizeFilename(file.name, 'file')
        const detected = asImage ? detectImageMediaType(bytes) : undefined
        if (detected !== undefined) images.push({ mediaType: detected, data: Buffer.from(bytes).toString('base64') })
        else files.push({ name, data: bytes })
      }
      if (stopped) return
      // DM channels (`D…`) have no name worth one API call — conversations.info
      // answers them without one — so a direct chat keeps the empty title the
      // settings page reads as a direct message. A group channel is titled by
      // its real name, or by its id when the name cannot be read.
      const key = channelId
      const title = direct || key.startsWith('D')
        ? ''
        : (await channelTitle(key)) || key
      if (stopped) return
      const senderId = String(event.user ?? '')
      const senderDisplayName = botAuthor ? '' : senderId !== '' ? await userName(senderId) : ''
      if (stopped) return
      // Channel history is fetched only after the trigger was decided from this
      // message alone; it can never be the reason the Bot woke up.
      const historyContext = direct ? undefined : await historyContextOf(key, eventTs)
      if (stopped) return
      const text = await resolveInboundMentions(event.text)
      if (stopped) return
      const mentioned = !direct || mentionEvent
      // Auto only carries a thread when the triggering message is already in one
      // (never event.ts); thread starts one for top-level messages too; flat
      // carries none, so replies, cards and images stay in the channel.
      const chatThreadTs = direct || !allowThreads
        ? undefined
        : replyMode === 'thread' ? threadRoot : eventThreadTs
      try {
        await handlers.onMessage({
          chat: { key, kind: direct ? 'direct' : 'group', title, ...(chatThreadTs !== undefined ? { threadTs: chatThreadTs } : {}) },
          sender: {
            id: authorId,
            name: String(botAuthor ? (event.username ?? authorId) : (senderDisplayName || authorId)),
            ...(botAuthor ? { bot: true } : {}),
          },
          text, images, files, mentioned,
          messageId: eventTs,
          ...(historyContext !== undefined ? { historyContext } : {}),
        })
        if (eventTs !== '') inboundFailures.delete(eventTs)
      } catch (error) {
        // The host rejected the message: release the ts so a redelivery can be
        // tried again after the backoff, instead of being swallowed as a duplicate.
        if (eventTs !== '') {
          recentEvents.delete(eventTs)
          const attempts = (inboundFailures.get(eventTs)?.attempts ?? 0) + 1
          inboundFailures.delete(eventTs)
          inboundFailures.set(eventTs, { attempts, nextAt: Date.now() + inboundBackoffMs(attempts) })
          while (inboundFailures.size > RECENT_EVENTS_MAX) inboundFailures.delete(inboundFailures.keys().next().value)
        }
        throw error
      }
    }

    const onInteractive = async (payload) => {
      if (payload.type !== 'block_actions') return
      const action = payload.actions?.[0]
      if (action === undefined) return
      // A button pressed in a channel carries its id (and usually its name),
      // one pressed in a modal only the container's channel_id. The id prefix
      // is the reliable kind: D opens a direct message, C/G a channel —
      // hardcoding `direct` routed answers to a group press as if it were a DM.
      const key = String(payload.channel?.id ?? payload.container?.channel_id ?? '')
      const group = /^[CG]/.test(key)
      const named = typeof payload.channel?.name === 'string' ? payload.channel.name : ''
      const title = group
        ? (named !== '' ? named : (await channelTitle(key)) || key)
        : ''
      if (stopped) return
      const senderId = String(payload.user?.id ?? '')
      const senderName = String(payload.user?.name ?? payload.user?.id ?? '')
      if (senderId !== '' && payload.user?.name) rememberUser(senderId, payload.user.name)
      const actionId = action.action_ts
        ? `${payload.message?.ts ?? ''}:${action.action_ts}`
        : (payload.trigger_id ? String(payload.trigger_id) : undefined)
      // A button pressed on a card answers where the card lives: thread mode
      // falls back to the card message's own ts, auto only follows an existing
      // thread_ts (never message.ts), and flat never carries a thread.
      const messageThreadTs = payload.message?.thread_ts !== undefined && String(payload.message.thread_ts) !== '' ? String(payload.message.thread_ts) : undefined
      const actionThreadTs = !group || !allowThreads
        ? ''
        : replyMode === 'thread' ? String(payload.message?.thread_ts ?? payload.message?.ts ?? '') : (messageThreadTs ?? '')
      await handlers.onAction({
        chat: { key, kind: group ? 'group' : 'direct', title, ...(actionThreadTs !== '' ? { threadTs: actionThreadTs } : {}) },
        sender: { id: senderId, name: senderName },
        data: String(action.value ?? action.action_id ?? ''),
        messageId: String(payload.message?.ts ?? ''),
        ...(actionId !== undefined ? { id: actionId } : {}),
      })
    }

    // One reconnect wait, shared by every failure path: the close handler, an
    // apps.connections.open answer that can be retried, and a WebSocket
    // constructor that throws. `retryAfter` is the server's own hint in seconds;
    // everything else backs off. The generation check keeps a stale timer from
    // opening a second socket next to a live one.
    const scheduleReconnect = (gen, error) => {
      clearTimeout(reconnectTimer)
      const asked = Number(error?.retryAfter)
      const rawWait = Number.isFinite(asked) && asked > 0
        ? asked * 1000
        : retryDelay(reconnectAttempt++)
      const wait = Math.min(Math.max(rawWait, 0), MAX_TIMER_MS)
      reconnectTimer = setTimeout(() => { if (!stopped && generation === gen) void open() }, wait)
      reconnectTimer.unref?.()
    }

    const stopHealthCheck = () => {
      if (healthTimer !== undefined) clearInterval(healthTimer)
      healthTimer = undefined
    }
    // Armed once `hello` arrives (the socket is then expected to stay alive).
    // Any frame — message, ping or pong — refreshes lastFrameAt; a silent socket
    // past the idle threshold is half-open, so tear it down and reconnect. The
    // generation/socket guards keep a stale timer from touching a replacement.
    const startHealthCheck = (gen, next) => {
      stopHealthCheck()
      // The production `ws` socket has an active ping/pong watchdog
      // (startSocketPing, above) and this frame-idle check is armed alongside it
      // as a second layer. A standard/fake WebSocket without ping() has no such
      // watchdog, so its idle check stays opt-in through socketIdleTimeoutMs.
      const explicitIdle = Number(env.config?.socketIdleTimeoutMs) > 0
      if (!explicitIdle && typeof next?.ping !== 'function') return
      lastFrameAt = Date.now()
      healthTimer = setInterval(() => {
        if (stopped || generation !== gen || socket !== next) {
          stopHealthCheck()
          return
        }
        if (Date.now() - lastFrameAt <= socketIdleMs) return
        generation += 1
        stopHealthCheck()
        stopPing()
        stopPing = () => {}
        clearTimeout(helloTimer)
        helloTimer = undefined
        const previous = socket
        socket = undefined
        try { teardown(previous, 4001, 'idle timeout') } catch { /* already gone */ }
        handlers.onStatus({ state: 'retrying' })
        scheduleReconnect(generation)
      }, socketHealthMs)
      healthTimer.unref?.()
    }

    // A socket that never delivers its `hello` is torn down like a dropped one:
    // close it (a half-open socket may never answer with a close event, so the
    // generation moves on here rather than waiting for one) and schedule the
    // reconnect directly, the same shape retry() uses in the other adapters.
    const helloTimedOut = (gen, next) => {
      if (stopped || generation !== gen || socket !== next) return
      generation += 1
      stopPing()
      stopPing = () => {}
      stopHealthCheck()
      clearTimeout(helloTimer)
      helloTimer = undefined
      const previous = socket
      socket = undefined
      try { teardown(previous, 4001, 'hello timeout') } catch { /* already gone */ }
      handlers.onStatus({ state: 'retrying', error: 'Slack socket hello timed out' })
      scheduleReconnect(generation)
    }

    const open = async () => {
      if (stopped) return
      const gen = ++generation
      stopPing()
      stopPing = () => {}
      stopHealthCheck()
      const previous = socket
      socket = undefined
      try { teardown(previous, 1000, 'replaced') } catch { /* not open */ }
      // The deadline belongs to the socket being replaced: dropping it here
      // keeps a late close event on that socket from finding a live timer to
      // clear — the identity check in the close handler is the second guard.
      clearTimeout(helloTimer)
      helloTimer = undefined
      let url
      try { url = await openUrl() } catch (error) {
        if (stopped || generation !== gen) return
        handlers.onStatus({ state: 'error', error: error.message })
        if (error.retryAfter === undefined && error.permanent) return
        scheduleReconnect(gen, error)
        return
      }
      if (stopped || generation !== gen) return
      let next
      try {
        // `ws` loads lazily, so the constructor is asynchronous in shape even
        // though it stays synchronous for a test's own class; the same
        // generation guard as every other await in this loop applies.
        const Socket = await socketClass(env)
        if (stopped || generation !== gen) return
        next = new Socket(url)
        socket = next
        boundPeerClose(next)
      } catch (error) {
        // A constructor that throws used to end the connection for good: no
        // socket, no close event, no timer. It is the same kind of transient
        // failure as a refused handshake, so it waits and tries again.
        if (stopped || generation !== gen) return
        handlers.onStatus({ state: 'error', error: `Slack could not open a socket: ${error?.message ?? error}` })
        scheduleReconnect(gen)
        return
      }
      next.addEventListener('message', (event) => {
        if (stopped || generation !== gen || socket !== next) return
        // Any frame proves the TCP link is still alive (hello, events_api,
        // interactive, disconnect, even an unparsable frame).
        lastFrameAt = Date.now()
        let packet
        try { packet = JSON.parse(String(event.data)) } catch { return }
        if (packet.type === 'hello') {
          clearTimeout(helloTimer)
          helloTimer = undefined
          reconnectAttempt = 0
          stopPing()
          const pingIntervalMs = Number(env.config?.pingIntervalMs) > 0 ? Number(env.config.pingIntervalMs) : 30_000
          const pingTimeoutMs = Number(env.config?.pingTimeoutMs) > 0 ? Number(env.config.pingTimeoutMs) : 10_000
          stopPing = startSocketPing(next, {
            intervalMs: pingIntervalMs,
            timeoutMs: pingTimeoutMs,
            onDead: () => {
              if (stopped || generation !== gen || socket !== next) return
              generation += 1
              stopPing()
              stopPing = () => {}
              stopHealthCheck()
              clearTimeout(helloTimer)
              helloTimer = undefined
              const dead = socket
              socket = undefined
              try { teardown(dead, 4002, 'ping timeout') } catch { /* already gone */ }
              handlers.onStatus({ state: 'retrying', error: 'Slack socket ping timed out' })
              scheduleReconnect(generation)
            },
          })
          startHealthCheck(gen, next)
          if (selfId === '') void ensureSelfId()
          handlers.onStatus({ state: 'ready' })
          return
        }
        // Every envelope is ACKed by echoing its id. If sending the ACK fails,
        // the transport is broken — tear down and reconnect rather than silently
        // dropping envelopes on a dead socket.
        if (packet.envelope_id !== undefined) {
          if (next.readyState !== 1) {
            closeOrTerminate(next, 4000, 'ack failed')
            return
          }
          try {
            next.send(JSON.stringify({ envelope_id: packet.envelope_id }))
          } catch {
            closeOrTerminate(next, 4000, 'ack failed')
            return
          }
        }
        // Slack asks for a reconnect with a disconnect frame, not a close.
        // `link_disabled` means Socket Mode was disabled for the app: treat as
        // permanent error instead of looping forever. Any other disconnect
        // (refresh/warning) closes with bounded terminate() and reconnects.
        if (packet.type === 'disconnect') {
          if (packet.reason === 'link_disabled') {
            generation += 1
            stopPing()
            stopPing = () => {}
            stopHealthCheck()
            clearTimeout(helloTimer)
            helloTimer = undefined
            clearTimeout(reconnectTimer)
            const dead = socket
            socket = undefined
            closeOrTerminate(dead, 4000, 'link_disabled')
            handlers.onStatus({ state: 'error', error: 'Slack Socket Mode link is disabled' })
            return
          }
          closeOrTerminate(next, 4000, 'disconnect')
          return
        }
        if (packet.type === 'events_api' && packet.payload?.type === 'event_callback') {
          const ev = packet.payload.event ?? {}
          const channelKey = String(ev.channel ?? '')
          void enqueueChat(channelKey, () => onEvent(ev)).catch(error => env.log?.warn?.('ds-bot im: slack event failed: %s', error?.message ?? error))
        } else if (packet.type === 'interactive') {
          const payload = packet.payload ?? {}
          const channelKey = String(payload.channel?.id ?? payload.container?.channel_id ?? '')
          void enqueueChat(channelKey, () => onInteractive(payload)).catch(error => env.log?.warn?.('ds-bot im: slack action failed: %s', error?.message ?? error))
        }
      })
      next.addEventListener('close', () => {
        // The identity checks come first: a close event on a torn-down socket
        // can arrive after its replacement already armed a fresh hello deadline,
        // and clearing that shared timer would leave the live socket unwatched.
        if (stopped || generation !== gen || socket !== next) return
        stopPing()
        stopPing = () => {}
        stopHealthCheck()
        clearTimeout(helloTimer)
        helloTimer = undefined
        handlers.onStatus({ state: 'retrying' })
        scheduleReconnect(gen)
      })
      next.addEventListener('error', () => {})
      // The WHATWG WebSocket has no ping/pong events; a `ws` instance exposes
      // them through EventEmitter. Refresh the liveness stamp for either when
      // available (the message listener above covers every actual frame).
      const touchControlFrame = () => { if (!stopped && generation === gen && socket === next) lastFrameAt = Date.now() }
      for (const kind of ['ping', 'pong']) {
        try { next.addEventListener?.(kind, touchControlFrame) } catch { /* not supported */ }
        try { if (typeof next.on === 'function') next.on(kind, touchControlFrame) } catch { /* not supported */ }
      }
      // The hello deadline is armed only after the socket exists: constructing
      // it can throw, and a socket that never opens must not double with the
      // close its refusal already produces.
      clearTimeout(helloTimer)
      helloTimer = setTimeout(() => helloTimedOut(gen, next), SOCKET_TIMEOUT)
      helloTimer.unref?.()
    }

    handlers.onStatus({ state: 'connecting' })
    void (async () => {
      try {
        const me = await api('auth.test', {})
        selfId = String(me?.user_id ?? '')
        if (me?.bot_id !== undefined) selfBotIds.add(String(me.bot_id))
      } catch (error) {
        if (stopped) return
        // A revoked or invalid bot token must surface as a permanent error
        // instead of letting the app token open a socket and mask it behind
        // green `ready`. Transient failures continue and retry auth.test lazily.
        if (error?.permanent === true) {
          handlers.onStatus({ state: 'error', error: error.message })
          return
        }
      }
      if (!stopped) await open()
    })()

    const blocksFor = (text, buttons) => {
      // A section block's `text` is capped at 3,000 characters and Slack rejects the whole
      // message with invalid_blocks when one is longer, so long text is split here rather
      // than left to the 4,000-character message limit. Empty sections are omitted.
      const blocks = sectionsOf(String(text ?? ''))
        .filter(section => section.trim() !== '')
        .map(section => ({ type: 'section', text: { type: 'mrkdwn', text: section } }))
      if (buttons?.length > 0) {
        blocks.push({
          type: 'actions',
          elements: buttons.slice(0, 25).map((button, index) => ({
            type: 'button',
            action_id: `b${index}`,
            text: { type: 'plain_text', text: (String(button.label ?? '').trim() || `Option ${index + 1}`).slice(0, 75) },
            value: String(button.data ?? ''),
          })),
        })
      }
      return blocks
    }

    const uploadExternal = async (chat, { data, name, mediaType, title, threadTs, fallbackName, maxBytes, kindLabel }) => {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data ?? [])
      if (bytes.byteLength === 0) throw Object.assign(new Error(`Empty ${kindLabel}`), { permanent: true })
      if (bytes.byteLength > maxBytes) throw Object.assign(new Error(`${kindLabel === 'image' ? 'Image' : 'File'} too large for Slack`), { permanent: true })
      if (stopped || stopping.signal.aborted) throw stoppedError()
      const filename = sanitizeFilename(name, fallbackName)
      const uploadTimeoutMs = fetchTimeoutOf(env, 30_000)
      try {
        const { response: metaResp, body: meta } = await fetchWithDeadline(env.fetch, `${apiBase(env)}files.getUploadURLExternal`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${botToken}`,
            'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
          },
          body: new URLSearchParams({ filename, length: String(bytes.byteLength) }),
          signal: stopping.signal,
        }, async (response, signal) => {
          return { response, body: await readSlackJson(response, signal) }
        }, uploadTimeoutMs)
        const uploadUrl = isTrustedSlackUrl(meta?.upload_url, env)
        if (!metaResp.ok || !meta?.ok || !meta.file_id || uploadUrl === undefined) {
          throw fail(meta?.error ?? (uploadUrl === undefined && meta?.ok ? 'untrusted_upload_url' : `HTTP ${metaResp.status}`), metaResp.status, metaResp.headers)
        }
        await fetchWithDeadline(env.fetch, uploadUrl.href, {
          method: 'POST',
          headers: { 'content-type': mediaType || 'application/octet-stream' },
          body: bytes,
          redirect: 'error',
          signal: stopping.signal,
        }, async (upResp) => {
          try {
            if (!upResp.ok) throw fail(`HTTP ${upResp.status}`, upResp.status, upResp.headers)
          } finally {
            await discardBody(upResp)
          }
        }, uploadTimeoutMs)
        let doneResp
        let done
        let doneHeadersReceived = false
        // Flat mode never sends inside a thread, whatever thread the host hands over.
        const activeThreadTs = allowThreads
          ? (threadTs ?? (typeof chat?.threadTs === 'string' && chat.threadTs !== '' ? chat.threadTs : undefined))
          : undefined
        if (stopped || stopping.signal.aborted) throw interruptedByStopError()
        try {
          // Do not wire stopping.signal into the non-idempotent commit POST itself:
          // aborting mid-flight risks duplicating the upload on restart. If Slack
          // refuses with a non-2xx status, wire stopping.signal into the error-body
          // read so stop() still tears down stalled 4xx/5xx error pages promptly.
          ({ response: doneResp, body: done } = await fetchWithDeadline(env.fetch, `${apiBase(env)}files.completeUploadExternal`, {
            method: 'POST',
            headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
              files: [{ id: meta.file_id, title: title || filename }],
              channel_id: chat.key,
              ...(activeThreadTs !== undefined ? { thread_ts: activeThreadTs } : {}),
            }),
          }, async (response, signal) => {
            doneHeadersReceived = true
            const bodySignal = !response.ok ? AbortSignal.any([signal, stopping.signal]) : signal
            return { response, body: await readSlackJson(response, bodySignal, { unknownOnOkError: `Slack did not finish answering the ${kindLabel} send` }) }
          }, uploadTimeoutMs))
        } catch (error) {
          if (error?.unknown === true) throw error
          // A definite permanent refusal (any 4xx except 429/408) keeps its
          // verdict even when stop() raced the stalled error body: there is
          // no point handing the restarted connection a file Slack already
          // refused. Transient non-2xx verdicts (status received) still convert
          // to the retryable interruption below so the reply is preserved.
          if (error?.permanent === true) throw error
          if (doneHeadersReceived && (stopped || stopping.signal.aborted)) throw interruptedByStopError()
          // A TimeoutError/AbortError or non-pre-connect transport break before
          // headers means Slack may have completed the upload and a retry could
          // duplicate the file: the outcome stays genuinely unknown.
          if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
            throw Object.assign(new Error(`Slack did not answer the ${kindLabel} send in time`), { unknown: true, cause: error })
          }
          if (!doneHeadersReceived && !isPreConnectError(error)) {
            throw Object.assign(new Error(`Slack connection broke before answering the ${kindLabel} send`), { unknown: true, cause: error })
          }
          throw error
        }
        if (!doneResp.ok || !done?.ok) throw fail(done?.error ?? `HTTP ${doneResp.status}`, doneResp.status, doneResp.headers)
        // Speaking in a thread is what makes later replies there address the
        // Bot without an @mention or a wake name. Flat mode never speaks in threads.
        if (allowThreads && activeThreadTs !== undefined && chat.kind === 'group') rememberParticipated(chat.key, activeThreadTs)
        settleWorkingReaction(chat.key)
        return { messageId: String(meta.file_id) }
      } catch (error) {
        // A definite terminal failure also clears the hourglass; a retryable
        // failure keeps it for the retry (and for the TTL sweep if it never lands).
        if (error?.permanent === true || error?.unknown === true) settleWorkingReaction(chat.key)
        if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
        throw error
      }
    }

    return {
      send: async (chat, message) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const { text, buttons } = message
        const rawText = String(text ?? '')
        const chunks = chunkMarkdown(text, TEXT_LIMIT)
        const prev = typeof message === 'object' && message !== null ? delivered.get(message) : undefined
        const done = prev?.text === rawText && prev?.chatKey === chat.key ? prev : undefined
        let count = done?.count ?? 0
        let messageId = done?.messageId
        // Flat mode drops thread_ts on every outbound path, whatever thread the
        // host hands over (reply, card, approval, image).
        const explicitThreadTs = allowThreads
          ? (typeof message?.threadTs === 'string' && message.threadTs !== ''
            ? message.threadTs
            : (typeof chat?.threadTs === 'string' && chat.threadTs !== '' ? chat.threadTs : undefined))
          : undefined
        const threadTs = done !== undefined ? done.threadTs : explicitThreadTs
        try {
          for (const [index, chunk] of chunks.entries()) {
            if (index < count) continue
            if (stopped || stopping.signal.aborted) throw interruptedByStopError()
            const rendered = toMrkdwn(resolveOutboundMentions(chunk))
            const blocks = blocksFor(rendered, index === chunks.length - 1 ? buttons : undefined)
            const result = await api('chat.postMessage', {
              channel: chat.key,
              text: clipText(rendered, TEXT_LIMIT),
              ...(blocks.length > 0 ? { blocks } : {}),
              ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
            })
            if (result?.message?.bot_id !== undefined) selfBotIds.add(String(result.message.bot_id))
            messageId = String(result?.ts ?? messageId ?? '')
            count += 1
            if (typeof message === 'object' && message !== null) {
              delivered.set(message, { chatKey: chat.key, text: rawText, threadTs, count, messageId })
            }
          }
          if (typeof message === 'object' && message !== null) delivered.delete(message)
          // Speaking in a thread is what makes later replies there address the
          // Bot without an @mention or a wake name. Flat mode never speaks in threads.
          if (allowThreads && threadTs !== undefined && chat.kind === 'group') rememberParticipated(chat.key, threadTs)
          settleWorkingReaction(chat.key)
          return { messageId }
        } catch (error) {
          // A definite terminal failure also clears the hourglass; a retryable
          // failure keeps it for the retry (and for the TTL sweep if it never lands).
          if (error?.permanent === true || error?.unknown === true) settleWorkingReaction(chat.key)
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      sendImage: (chat, image) => uploadExternal(chat, {
        data: image?.data,
        name: image?.name,
        mediaType: image?.mediaType || 'application/octet-stream',
        title: image?.alt,
        fallbackName: 'image.png',
        maxBytes: SLACK_IMAGE_MAX_BYTES,
        kindLabel: 'image',
        threadTs: allowThreads && typeof chat?.threadTs === 'string' && chat.threadTs !== '' ? chat.threadTs : undefined,
      }),
      sendFile: (chat, file) => uploadExternal(chat, {
        data: file?.data,
        name: file?.name,
        mediaType: file?.mediaType || 'application/octet-stream',
        title: file?.name,
        fallbackName: 'file',
        maxBytes: SLACK_FILE_MAX_BYTES,
        kindLabel: 'file',
        threadTs: allowThreads && typeof chat?.threadTs === 'string' && chat.threadTs !== '' ? chat.threadTs : undefined,
      }),
      edit: async (chat, messageId, { text, buttons, sentLength }) => {
        // `send` spreads a long card over several messages and answers with the last
        // one, so the edit has to rebuild that same last chunk: rebuilding the whole
        // card here put every earlier section back into the final message.
        const { head, tail } = settledChunk(text, sentLength)
        // The blocks render `body` whole: trimming it to the 4,000-character message limit
        // first removed the closing fence of a card that nearly filled it, `toMrkdwn` then
        // read the code as prose, and the answer ended up inside the block. Sections are
        // what Slack caps at 3,000, and the split there reopens a fence it has to cut.
        // The top-level `text` is a 4,000-character field that screen readers read instead
        // of the blocks, so it carries the question plus the answer rather than the tail
        // of the card alone — which for a settled card is just `— yes`. Its budget also
        // has to be measured against the chunk that was sent, not against the whole card:
        // the offset of the answer inside `head` is not the offset inside the card.
        if (stopped || stopping.signal.aborted) throw stoppedError()
        try {
          const blocks = blocksFor(toMrkdwn(resolveOutboundMentions(head + tail)), buttons)
          await api('chat.update', {
            channel: chat.key,
            ts: messageId,
            text: clipText(toMrkdwn(resolveOutboundMentions(accessibleText(head, tail))), TEXT_LIMIT),
            ...(blocks.length > 0 ? { blocks } : {}),
          })
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true) throw interruptedByStopError()
          throw error
        }
      },
      stop: () => {
        stopped = true
        stopping.abort()
        generation += 1
        stopPing()
        stopPing = () => {}
        stopHealthCheck()
        channelTitles.clear()
        users.clear()
        clearTimeout(reconnectTimer)
        clearTimeout(helloTimer)
        helloTimer = undefined
        clearInterval(reactionSweep)
        pendingReactions.clear()
        const previous = socket
        socket = undefined
        try { teardown(previous, 1000, 'stop') } catch { /* not open */ }
      },
    }
  },
}

// Slack speaks JSON on the POST methods that write (chat.postMessage and its
// kin), but conversations.info and users.info — like the other read-only
// GET-style methods — accept only query parameters or an
// application/x-www-form-urlencoded POST body and answer a JSON body with
// invalid_content_type or missing arguments.
async function call(env, fields, method, params, signal, encoding) {
  const get = encoding === 'get'
  const delivery = method === 'chat.postMessage'
  const url = `${apiBase(env)}${method}${get ? `?${new URLSearchParams(params)}` : ''}`
  let headersReceived = false
  try {
    return await fetchWithDeadline(env.fetch, url, {
      method: get ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${String(fields.botToken ?? fields.appToken ?? '').trim()}`,
        ...(get ? {} : { 'content-type': 'application/json; charset=utf-8' }),
      },
      ...(get ? {} : { body: JSON.stringify(params) }),
      // Non-idempotent chat.postMessage finishes on its normal deadline instead of
      // being aborted mid-POST by stop(), preventing duplicate posts on restart.
      ...(!delivery && signal !== undefined ? { signal } : {}),
    }, async (response, deadlineSignal) => {
      headersReceived = true
      // If Slack already answered non-2xx (definite refusal), wire stop's signal
      // into the error body read so stop() still tears down stalled 4xx/5xx error
      // pages promptly without risking duplicates.
      const bodySignal = delivery && !response.ok && signal !== undefined
        ? AbortSignal.any([deadlineSignal, signal])
        : deadlineSignal
      // Once Slack returns HTTP 2xx on a delivery call (`chat.postMessage`), an
      // abort/timeout while reading the body leaves delivery outcome unknown:
      // retrying would risk posting a duplicate message. `chat.update` is
      // idempotent — a retry overwrites the same `ts` — so it deliberately stays
      // retryable and does not take this branch.
      const body = await readSlackJson(response, bodySignal, {
        unknownOnOkError: delivery ? 'Slack accepted the HTTP request but did not finish the response body' : undefined,
      })
      // The HTTP status is part of the verdict alongside the body's `ok`, so an
      // edge proxy answering non-2xx with a replayed success page is still a
      // refusal rather than a phantom delivery.
      if (!response.ok || !body.ok) throw fail(body.error ?? `HTTP ${response.status}`, response.status, response.headers)
      return body
    }, fetchTimeoutOf(env))
  } catch (error) {
    // A header-wait timeout or post-connect transport break on chat.postMessage
    // leaves delivery outcome unknown: retrying could duplicate the Slack post.
    if (delivery
      && error?.unknown !== true
      && error?.permanent !== true
      && !headersReceived) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw Object.assign(new Error('Slack did not answer chat.postMessage in time'), { unknown: true, cause: error })
      }
      if (!isPreConnectError(error)) {
        throw Object.assign(new Error('Slack connection broke before answering chat.postMessage'), { unknown: true, cause: error })
      }
    }
    throw error
  }
}

async function download(url, token, env, limit, signal) {
  let currentUrl = isTrustedSlackUrl(url, env)
  if (currentUrl === undefined) return undefined
  const dlSignal = mediaSignal(signal)
  for (let hop = 0; hop <= DOWNLOAD_MAX_REDIRECTS; hop += 1) {
    const response = await env.fetch(currentUrl.href, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'manual',
      signal: dlSignal,
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location')
      await discardBody(response)
      if (!location || hop === DOWNLOAD_MAX_REDIRECTS) return undefined
      let nextUrl
      try { nextUrl = new URL(location, currentUrl) } catch { return undefined }
      const trusted = isTrustedSlackUrl(nextUrl, env)
      if (trusted === undefined) return undefined
      currentUrl = trusted
      continue
    }
    if (!response.ok) {
      await discardBody(response)
      return undefined
    }
    const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase()
    if (contentType.includes('text/html')) {
      await discardBody(response)
      return undefined
    }
    const got = await readCappedBytes(response, limit, dlSignal)
    if (got.overLimit || got.bytes === undefined) return undefined
    return got.bytes
  }
  return undefined
}

// Slack caps a section block's text at SECTION_LIMIT characters and rejects the whole
// message when one is longer. Converted Markdown can also grow (a [label](url) link
// becomes <url|link>), so the split is applied to the rendered text rather than to the
// Markdown that chunkMarkdown measured.
function sectionsOf(text) {
  const parts = []
  let rest = text
  const closingMarker = `\n${FENCE}`
  while (rest.length > SECTION_LIMIT) {
    let at = cutAt(rest, SECTION_LIMIT)
    let fence = fenceAt(rest, at)
    // A cut inside a fence leaves one section with an unclosed fence and the next with
    // stray code. The section that ends inside it closes it and the next one reopens it
    // with the same info string, so a cut that fits the text alone has to move back to
    // leave room for the closing marker. The reopen line is prepended to the next section
    // and is charged to that section: taking it out of this one too shrank the cut to a
    // single character when the fence line itself was near the limit. Moving back can land
    // before the line that opened the fence, which turns the fence off rather than carrying
    // a marker that no longer belongs there — so the fence is read again at the cut used.
    for (let pass = 0; pass < 3 && fence !== null; pass += 1) {
      // A fence line too long to leave room for text is not worth reopening: the block
      // continues as plain text instead of growing `rest` on every pass.
      if (fence.length + 1 + closingMarker.length >= SECTION_LIMIT) {
        fence = null
        at = cutAt(rest, SECTION_LIMIT)
        break
      }
      const budget = SECTION_LIMIT - closingMarker.length
      if (at <= budget) break
      at = cutAt(rest, budget)
      fence = fenceAt(rest, at)
    }
    // What is open at the cut that is really used is the state this section ends in.
    if (fence !== null) fence = fenceAt(rest, at)
    const closing = fence === null || at + closingMarker.length > SECTION_LIMIT ? '' : closingMarker
    // A continuation that is longer than the text it moves to the next section would make
    // `rest` grow instead of shrink, and the loop would never end. The bare marker keeps
    // the block open when the info string cannot.
    const reopen = fence === null ? null : fence.length + 1 < at ? `${fence}\n` : `${FENCE}\n`
    const opening = reopen !== null && reopen.length < at ? reopen : ''
    const piece = `${rest.slice(0, at).replace(/\n+$/, '')}${closing}`
    // A run of blank lines longer than a section trims down to nothing, and Slack rejects
    // the whole message for an empty section rather than skipping it.
    if (piece !== '') parts.push(piece)
    rest = `${opening}${rest.slice(at).replace(/^\n+/, '')}`
  }
  if (rest.trim() !== '' || parts.length === 0) parts.push(rest)
  return parts
}

// Where one section ends: a line break in the second half of the limit when there is one,
// otherwise the limit itself. A cut between the halves of a surrogate pair is stepped back
// one unit, or both sections carry half an emoji.
function cutAt(text, limit) {
  const newline = text.lastIndexOf('\n', limit)
  let at = newline > limit / 2 ? newline : limit
  const before = text.charCodeAt(at - 1)
  if (at > 1 && before >= 0xd800 && before <= 0xdbff) at -= 1
  return at
}

// The fence a cut lands inside: the line that opened it, or null when no block is open at
// `at`. A line that starts with a fence marker opens or closes a block, which is what both
// Slack and this split have to agree on.
function fenceAt(text, at) {
  let open = null
  for (const line of text.slice(0, at).split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith(FENCE)) continue
    // A line that opens and closes on itself is not a block: a backtick fence's info
    // string may not contain a backtick, so ```` ```inline``` ```` is literal text. Reading
    // it as an opener flipped the state and closed the following text as if it were code.
    if (trimmed.slice(FENCE.length).includes(FENCE)) continue
    open = open === null ? trimmed.trim() : null
  }
  return open
}

// The chunk an edit has to write. `send` spreads a long card over several messages and
// answers with the last one, so the edit belongs to that message's own chunk. A settled
// card arrives as the card plus `\n— <answer>`: cutting the combined text again moves
// every boundary, and a card already near the limit comes out as the answer alone. Take
// the chunk that was already sent and append what came after it — whole, because the
// blocks split it by the section limit and trimming here would cut a closing fence.
function settledChunk(text, sentLength) {
  const whole = String(text ?? '')
  const cut = sentLength === undefined ? whole.length : Math.max(0, Math.min(whole.length, sentLength))
  const head = chunkMarkdown(whole.slice(0, cut), TEXT_LIMIT).at(-1) ?? ''
  return { head, tail: whole.slice(cut) }
}

// The top-level `text` field: Slack shows it to screen readers and in notifications
// instead of the blocks. The blocks above carry the whole card, but that field is capped
// at 4,000 characters, so a card that nearly fills a message plus its answer has to be
// summarised. Keeping the head of the card keeps the question; appending the answer keeps
// the outcome. Trimming the combined text instead left exactly `— yes!!`, which named
// neither the question nor which card it belonged to.
// The answer is measured against the chunk that was actually sent: a card sent as two
// messages has a card-wide `sentLength` that is longer than this chunk, and blank edges
// the split strips make it longer still, so using it here read the answer as empty (or
// cut into it) and the field lost the outcome.
function accessibleText(head, tail) {
  const answer = String(tail ?? '').replace(/^\n+/, '')
  const whole = `${head ?? ''}${String(tail ?? '')}`
  if (whole.length <= TEXT_LIMIT) return whole
  if (answer === '' || answer.length >= TEXT_LIMIT) return clipText(whole, TEXT_LIMIT)
  const room = TEXT_LIMIT - answer.length - 1
  if (room <= 0) return clipText(whole, TEXT_LIMIT)
  return `${clipText(String(head ?? ''), room).replace(/\s+$/, '')}\n${answer}`
}

// `String.prototype.slice` cuts between the halves of an astral character, and Slack
// renders each half on its own as a replacement glyph.
function clipText(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  const at = isHighSurrogate(value.charCodeAt(limit - 1)) ? limit - 1 : limit
  return value.slice(0, at)
}

const isHighSurrogate = code => code >= 0xd800 && code <= 0xdbff

// `wakeNames` is a comma/space separated list (ASCII or full-width separators),
// matched case-insensitively and deduplicated. An empty or missing value turns
// the wake-name channel off ([]) — there is no built-in fallback name, so a
// connection saved before the field existed only wakes on an @mention (and,
// when threads are on, a reply in a thread the Bot joined).
export function parseWakeNames(raw) {
  const seen = new Set()
  const names = []
  for (const part of String(raw ?? '').split(/[\s,，、;；]+/)) {
    const name = part.trim()
    if (name === '') continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    names.push(name)
  }
  return names
}

// Channel history size for a connection. Empty, missing or non-integer values
// fall back to the default 15; 0 turns the context block off; larger values
// clamp to HISTORY_LIMIT_MAX.
export function parseHistoryLimit(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return HISTORY_LIMIT
  const value = Number(text)
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return HISTORY_LIMIT
  return Math.min(value, HISTORY_LIMIT_MAX)
}

// Per-message character cap inside the history block. Empty, missing, invalid
// or non-positive values fall back to 500; positive values clamp to 50..2000.
export function parseHistoryMessageLimit(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return HISTORY_MESSAGE_LIMIT
  const value = Number(text)
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return HISTORY_MESSAGE_LIMIT
  return Math.min(Math.max(value, HISTORY_MESSAGE_LIMIT_MIN), HISTORY_MESSAGE_LIMIT_MAX)
}

// Wake names only count in what the sender wrote in this message: quoted lines
// (`> …`, the shape reply fallbacks take) and fenced code blocks are dropped
// first, so a pasted log or an old message can never address the Bot.
export function mentionsWake(text, wakeNames) {
  let fenced = false
  const visible = []
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith(FENCE)) {
      fenced = !fenced
      continue
    }
    if (fenced || trimmed.startsWith('>')) continue
    visible.push(trimmed)
  }
  const body = visible.join('\n').toLowerCase()
  if (body === '' || !Array.isArray(wakeNames) || wakeNames.length === 0) return false
  return wakeNames.some(name => body.includes(name.toLowerCase()))
}

// `1712345678.000100` → `2026-12-21 09:15 UTC`, so a context line says when it was said.
function slackTime(ts) {
  const seconds = Number(ts)
  if (!Number.isFinite(seconds) || seconds <= 0) return 'unknown time'
  return `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}
