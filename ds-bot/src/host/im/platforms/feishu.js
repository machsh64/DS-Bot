// Feishu / Lark: the long connection speaks protobuf pbbp2 frames — control
// pings sent at the server's interval, data frames ACKed by sending the frame back with a
// {"code":200} payload and a biz_rt header; split payloads reassemble by
// sum/seq. p2p messages are direct; a group message counts when the bot's
// open_id is in its mentions. Sends go through the OpenAPI with a tenant
// access token: interactive cards with a markdown element and buttons, edited
// by PATCH. The tiny protobuf codec below implements only this frame shape.
// Protocol ported from @larksuiteoapi/node-sdk (MIT, see NOTICE).
import { chunkMarkdown } from '../format.js'
import {
  createChatQueue, detectImageMediaType, discardBody, fetchTimeoutOf, fetchWithDeadline,
  fileExtension, FILE_LIMIT, IMAGE_LIMIT, mediaSignal, readCappedBytes, readJson,
} from './media.js'
import { parseRetryAfter, retryDelay, retryWait } from './retry.js'
import { boundPeerClose, closeOrTerminate, socketClass } from './socket.js'

const TEXT_LIMIT = 4000
// Feishu `/im/v1/images` accepts up to 10 MiB per image.
const IMAGE_MAX_BYTES = 10 * 1024 * 1024
// The shared outbound reply caps all files in one reply at 20 MiB; Feishu's
// own upload endpoint accepts up to 30 MiB per file.
const FILE_MAX_BYTES = 20 * 1024 * 1024
const SOCKET_TIMEOUT = 30_000
const PARTS_TTL_MS = 30_000
const PARTS_MAX = 500
const PARTS_MAX_SUM = 128
const PARTS_MAX_BYTES = 4 * 1024 * 1024
const PARTS_MAX_TOTAL_BYTES = 16 * 1024 * 1024
const CHAT_KINDS_MAX = 500
const GATEWAY_RETRY_DELAYS = [5_000, 15_000]
const POLICY_ERROR = 'Feishu denied long-connection discovery under its platform policy. Contact Feishu support if the problem persists.'
const AUTH_EXPIRED_CODES = new Set([99991661, 99991663, 99991664, 99991668])
const TRANSIENT_API_CODES = new Set([99991400, 99991403, 2200, 11232, ...AUTH_EXPIRED_CODES])
const isAuthExpired = error => error?.status === 401 || AUTH_EXPIRED_CODES.has(Number(error?.code))
const FEISHU_FILE_TYPES = {
  opus: 'opus',
  mp4: 'mp4',
  pdf: 'pdf',
  doc: 'doc',
  docx: 'doc',
  xls: 'xls',
  xlsx: 'xls',
  ppt: 'ppt',
  pptx: 'ppt',
}
const feishuFileType = name => FEISHU_FILE_TYPES[fileExtension(name)] ?? 'stream'
// Retried multi-chunk sends must not repeat chunks Feishu already posted.
const delivered = new WeakMap()
const isPolicyDenial = message => typeof message === 'string' && /^access denied due to platform policy\b/i.test(message)
const pingInterval = seconds => {
  const ms = Number(seconds) * 1000
  return Number.isFinite(ms) && ms >= 1000 && ms <= 2_147_483_647 ? ms : undefined
}

const apiBase = (env, fields) => String(env.config?.api ?? (fields.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn')).replace(/\/+$/, '')

// ---- pbbp2.Frame codec (protobuf wire format, only this message) ----------
// Frame: SeqID u64=1, LogID u64=2, service i32=3, method i32=4,
// headers repeated Header=5, payload_encoding string=6, payload_type
// string=7, payload bytes=8, LogIDNew string=9. Header: key string=1, value
// string=2. Wire types: 0 varint, 2 length-delimited.
const uvarint = (value) => {
  let v = BigInt(value)
  const bytes = []
  while (v > 127n) { bytes.push(Number(v & 127n) | 128); v >>= 7n }
  bytes.push(Number(v))
  return bytes
}
const parseHeaderInt = (raw) => {
  if (typeof raw !== 'string') return Number.NaN
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return Number.NaN
  return Number(trimmed)
}

const field = (number, wire, bytes) => {
  const tag = Buffer.from(uvarint((number << 3) | wire))
  if (wire === 0) return Buffer.concat([tag, Buffer.from(uvarint(bytes))])
  const raw = bytes ?? Buffer.alloc(0)
  const body = typeof raw === 'string'
    ? Buffer.from(raw, 'utf8')
    : Buffer.isBuffer(raw)
      ? raw
      : Buffer.from(raw)
  return Buffer.concat([tag, Buffer.from(uvarint(body.length)), body])
}
const encodeHeader = ({ key, value } = {}) => Buffer.concat([field(1, 2, key ?? ''), field(2, 2, value ?? '')])
export const encodeFrame = (frame) => {
  const out = []
  if (frame.SeqID !== undefined) out.push(field(1, 0, frame.SeqID))
  if (frame.LogID !== undefined) out.push(field(2, 0, frame.LogID))
  if (frame.service !== undefined) out.push(field(3, 0, frame.service))
  if (frame.method !== undefined) out.push(field(4, 0, frame.method))
  for (const header of frame.headers ?? []) out.push(field(5, 2, encodeHeader(header)))
  if (frame.payloadEncoding !== undefined) out.push(field(6, 2, frame.payloadEncoding))
  if (frame.payloadType !== undefined) out.push(field(7, 2, frame.payloadType))
  if (frame.payload !== undefined) out.push(field(8, 2, frame.payload))
  if (frame.LogIDNew !== undefined) out.push(field(9, 2, frame.LogIDNew))
  return Buffer.concat(out)
}
export const decodeFrame = (buffer) => {
  const frame = { headers: [] }
  let at = 0
  const varint = () => {
    let value = 0n
    let shift = 0n
    while (at < buffer.length) {
      const byte = buffer[at]
      at += 1
      value |= BigInt(byte & 127) << shift
      if ((byte & 128) === 0) return value
      shift += 7n
      if (shift > 63n) throw new RangeError('malformed protobuf varint')
    }
    throw new RangeError('truncated protobuf varint')
  }
  const bytes = () => {
    const length = Number(varint())
    if (!Number.isSafeInteger(length) || length < 0 || at + length > buffer.length) {
      throw new RangeError('truncated protobuf length-delimited field')
    }
    const part = buffer.subarray(at, at + length)
    at += length
    return part
  }
  const header = (buf) => {
    let index = 0
    const out = { key: '', value: '' }
    const v = () => {
      let value = 0n
      let shift = 0n
      while (index < buf.length) {
        const byte = buf[index]
        index += 1
        value |= BigInt(byte & 127) << shift
        if ((byte & 128) === 0) return value
        shift += 7n
        if (shift > 63n) throw new RangeError('malformed protobuf header varint')
      }
      throw new RangeError('truncated protobuf header varint')
    }
    const b = () => {
      const length = Number(v())
      if (!Number.isSafeInteger(length) || length < 0 || index + length > buf.length) {
        throw new RangeError('truncated protobuf header field')
      }
      const part = buf.subarray(index, index + length)
      index += length
      return part
    }
    while (index < buf.length) {
      const tag = Number(v())
      const wire = tag & 7
      if (wire === 2) {
        const part = b()
        if (tag >> 3 === 1) out.key = part.toString('utf8')
        else if (tag >> 3 === 2) out.value = part.toString('utf8')
      } else if (wire === 0) {
        v()
      } else if (wire === 1) {
        if (index + 8 > buf.length) throw new RangeError('truncated protobuf header fixed64')
        index += 8
      } else if (wire === 5) {
        if (index + 4 > buf.length) throw new RangeError('truncated protobuf header fixed32')
        index += 4
      } else {
        throw new RangeError(`unsupported protobuf header wire type ${wire}`)
      }
    }
    return out
  }
  while (at < buffer.length) {
    const tag = Number(varint())
    const number = tag >> 3
    const wire = tag & 7
    if (wire === 0) {
      const value = varint()
      if (number === 1) frame.SeqID = value
      else if (number === 2) frame.LogID = value
      else if (number === 3) frame.service = Number(value)
      else if (number === 4) frame.method = Number(value)
    } else if (wire === 1) {
      if (at + 8 > buffer.length) throw new RangeError('truncated protobuf fixed64')
      at += 8
    } else if (wire === 2) {
      const value = bytes()
      if (number === 5) frame.headers.push(header(value))
      else if (number === 6) frame.payloadEncoding = value.toString('utf8')
      else if (number === 7) frame.payloadType = value.toString('utf8')
      else if (number === 8) frame.payload = Buffer.from(value)
      else if (number === 9) frame.LogIDNew = value.toString('utf8')
    } else if (wire === 5) {
      if (at + 4 > buffer.length) throw new RangeError('truncated protobuf fixed32')
      at += 4
    } else {
      throw new RangeError(`unsupported protobuf wire type ${wire}`)
    }
  }
  return frame
}
// ---------------------------------------------------------------------------

export default {
  id: 'feishu',
  imageMaxBytes: IMAGE_MAX_BYTES,
  fileMaxBytes: FILE_MAX_BYTES,

  async check(fields, env) {
    const { token } = await tenantToken(fields, env)
    const me = await api(env, apiBase(env, fields), token, '/open-apis/bot/v3/info', { method: 'GET' })
    // Feishu /open-apis/bot/v3/info returns top-level `{ code: 0, msg: 'ok', bot: { open_id, app_name } }`;
    // also tolerate `{ data: { bot: ... } }` if a proxy or future version wraps it in the v1 data envelope.
    const bot = me?.bot ?? me?.data?.bot ?? me?.data ?? me
    return { account: { id: String(bot?.open_id ?? bot?.app_id ?? fields.appId), name: bot?.app_name ?? String(fields.appId) } }
  },

  connect(fields, env, handlers) {
    const appId = String(fields.appId ?? '').trim()
    const appSecret = String(fields.appSecret ?? '').trim()
    let stopped = false
    const stopping = new AbortController()
    let socket
    let generation = 0
    let reconnectTimer
    let connectTimer
    let pingTimer
    let heartbeatTimer
    let token
    let tokenExpiresAt = 0
    let refreshing
    let botOpenId = ''
    // A send invoked after stop() must not touch the wire and carries `stopped`
    // so the core drops it. An in-flight send interrupted by stop() rejects
    // retryably WITHOUT `stopped: true`, matching Slack/QQ/WeCom, so
    // im/index.js preserves it for replay on the restarted connection instead
    // of dropping the reply.
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })
    const interruptedByStopError = () => new Error('Feishu connection stopped before delivery')
    // Split data frames reassemble by (sum, seq) until all parts arrive.
    // All mutations go through these helpers so `partsTotalBytes` stays exact
    // across inserts, duplicate overwrites, TTL pruning, LRU eviction, completion,
    // and teardown.
    const parts = new Map()
    let partsTotalBytes = 0
    const deletePartsEntry = (id) => {
      const entry = parts.get(id)
      if (entry === undefined) return
      parts.delete(id)
      partsTotalBytes = Math.max(0, partsTotalBytes - entry.bytes)
    }
    const clearParts = () => {
      parts.clear()
      partsTotalBytes = 0
    }
    // Remember each chat_id's kind (direct/group) from inbound messages so
    // card.action.trigger events carry the real chat kind instead of hardcoding direct.
    const chatKinds = new Map()
    const rememberChatKind = (chatId, kind) => {
      if (!chatId) return
      chatKinds.delete(chatId)
      chatKinds.set(chatId, kind)
      while (chatKinds.size > CHAT_KINDS_MAX) chatKinds.delete(chatKinds.keys().next().value)
    }
    // Two events of one chat run in arrival order: a slow image download on the
    // first must not let the second overtake it into onMessage, while chats
    // unrelated to it still run freely.
    const inOrder = createChatQueue()

    // Inbound downloads and OpenAPI sends share the expiry check and 401/code
    // refresh coalescing: concurrent callers share one in-flight refresh, and
    // callers arriving after another caller already rotated `failedToken` reuse
    // the fresh token instead of triggering a second refresh.
    const freshToken = async ({ force = false, failedToken } = {}) => {
      const stale = token === undefined
        || Date.now() > tokenExpiresAt - 30_000
        || (force && (failedToken === undefined || token === failedToken))
      if (!stale) return token
      if (stopped || stopping.signal.aborted) throw interruptedByStopError()
      if (refreshing === undefined) {
        if (force && (failedToken === undefined || token === failedToken)) {
          token = undefined
          tokenExpiresAt = 0
        }
        refreshing = tenantToken({ ...fields, appId, appSecret }, env, { signal: stopping.signal })
          .then(got => {
            token = got.token
            tokenExpiresAt = got.expiresAt
            return token
          })
          .finally(() => { refreshing = undefined })
      }
      return await refreshing
    }

    const rest = async (path, { method = 'POST', body, delivery } = {}) => {
      const current = await freshToken()
      if (stopped || stopping.signal.aborted) throw interruptedByStopError()
      try {
        return await api(env, apiBase(env, fields), current, path, { method, body, signal: stopping.signal, delivery })
      } catch (error) {
        if (!isAuthExpired(error) || stopped || stopping.signal.aborted) throw error
        const next = await freshToken({ force: true, failedToken: current })
        if (stopped || stopping.signal.aborted) throw interruptedByStopError()
        return await api(env, apiBase(env, fields), next, path, { method, body, signal: stopping.signal, delivery })
      }
    }

    const sendFrame = (gen, target, buffer) => {
      if (stopped || generation !== gen || socket !== target || target?.readyState !== 1) return false
      try {
        target.send(buffer)
        return true
      } catch {
        retry(gen, 'Feishu could not send a frame')
        return false
      }
    }
    const pong = (gen, target, frame) => {
      let encoded
      try {
        encoded = encodeFrame({ ...frame, headers: frame.headers.map(h => h.key === 'type' ? { key: 'type', value: 'pong' } : h), payload: Buffer.from('pong') })
      } catch (error) {
        env.log?.warn?.('ds-bot im: feishu pong encode failed: %s', error?.message ?? error)
        return false
      }
      return sendFrame(gen, target, encoded)
    }
    const ack = (gen, target, frame, ms) => {
      let encoded
      try {
        encoded = encodeFrame({
          ...frame,
          headers: [...frame.headers.filter(h => h.key !== 'biz_rt'), { key: 'biz_rt', value: String(ms) }],
          payload: Buffer.from(JSON.stringify({ code: 200, headers: {}, data: '' })),
          payloadType: 'json',
        })
      } catch (error) {
        env.log?.warn?.('ds-bot im: feishu ack encode failed: %s', error?.message ?? error)
        return false
      }
      return sendFrame(gen, target, encoded)
    }

    const downloadResource = async (messageId, key, resourceType) => {
      const limit = resourceType === 'image' ? IMAGE_LIMIT : FILE_LIMIT
      try {
        const current = await freshToken()
        try {
          return await resource(env, apiBase(env, fields), current, messageId, key, resourceType, limit, stopping.signal)
        } catch (error) {
          if (!isAuthExpired(error) || stopped || stopping.signal.aborted) throw error
          const next = await freshToken({ force: true, failedToken: current })
          if (stopped || stopping.signal.aborted) return undefined
          return await resource(env, apiBase(env, fields), next, messageId, key, resourceType, limit, stopping.signal)
        }
      } catch (error) {
        if (!stopped) env.log?.warn?.('ds-bot im: feishu %s download failed for %s: %s', resourceType, String(messageId ?? ''), error?.message ?? error)
        return undefined
      }
    }

    // The key both inbound branches hand to the core: the message event takes
    // the chat id, the card action the open_chat_id of where its card sits,
    // whichever shape the frame arrived in. The listener reads it before
    // queueing so only one chat serializes.
    const inboundKey = payload => String(payload?.event?.context?.open_chat_id ?? payload?.event?.message?.chat_id ?? '')

    const dispatch = async (type, payload) => {
      if (stopped) return
      if (type === 'event' && payload.header?.event_type === 'im.message.receive_v1') {
        const event = payload.event ?? {}
        const message = event.message ?? {}
        if (message.message_type === 'system') return
        const direct = message.chat_type === 'p2p'
        const chatId = String(message.chat_id ?? '')
        const kind = direct ? 'direct' : 'group'
        rememberChatKind(chatId, kind)
        const mentions = message.mentions ?? []
        if (!direct && botOpenId === '' && mentions.length > 0) {
          const me = await rest('/open-apis/bot/v3/info', { method: 'GET' }).catch(() => ({}))
          botOpenId = String(me?.bot?.open_id ?? me?.data?.bot?.open_id ?? me?.data?.open_id ?? me?.open_id ?? '')
        }
        const isBotMention = m => botOpenId !== '' && m.id?.open_id === botOpenId
        const mentioned = !direct && mentions.some(isBotMention)
        const mentionNames = new Map(mentions.map(m => [m.key, isBotMention(m) ? '' : (m.name ? `@${m.name}` : '')]))
        const content = safeJson(message.content)
        const post = message.message_type === 'post' ? flattenPost(content, botOpenId, mentionNames) : undefined
        const rawText = post !== undefined ? post.text : String(content.text ?? '')
        const note = messageNote(message.message_type, content)
        const text = [
          rawText.replace(/@_user_\d+/g, key => mentionNames.get(key) ?? '').trim(),
          note,
        ].filter(Boolean).join('\n').trim()
        const images = []
        const files = []
        const shouldDownload = direct || mentioned
        if (shouldDownload && message.message_type === 'image' && content.image_key !== undefined) {
          const bytes = await downloadResource(message.message_id, content.image_key, 'image')
          if (bytes !== undefined) {
            const buffer = Buffer.from(bytes)
            const mediaType = detectImageMediaType(buffer)
            if (mediaType !== undefined) images.push({ mediaType, data: buffer.toString('base64') })
            else {
              env.log?.warn?.('ds-bot im: feishu image unsupported format for %s, falling back to file', String(message.message_id ?? ''))
              files.push({ name: `image-${String(content.image_key || message.message_id || 'file')}`, data: buffer })
            }
          }
        }
        if (shouldDownload) {
          for (const key of post?.imageKeys ?? []) {
            const bytes = await downloadResource(message.message_id, key, 'image')
            if (bytes === undefined) continue
            const buffer = Buffer.from(bytes)
            const mediaType = detectImageMediaType(buffer)
            if (mediaType !== undefined) images.push({ mediaType, data: buffer.toString('base64') })
            else {
              env.log?.warn?.('ds-bot im: feishu post image unsupported format for %s, falling back to file', String(message.message_id ?? ''))
              files.push({ name: `image-${String(key || message.message_id || 'file')}`, data: buffer })
            }
          }
        }
        const fileName = fileAttachmentName(message.message_type, content, message.message_id)
        if (shouldDownload && fileName !== undefined && content.file_key !== undefined) {
          const bytes = await downloadResource(message.message_id, content.file_key, 'file')
          if (bytes !== undefined) files.push({ name: fileName, data: bytes })
        }
        const sender = event.sender?.sender_id?.open_id ?? event.sender?.user_id ?? ''
        if (stopped) return
        await handlers.onMessage({
          chat: { key: chatId, kind, title: chatId },
          sender: { id: String(sender), name: String(sender) },
          text, images, files,
          mentioned, messageId: String(message.message_id ?? ''),
        })
      }
      if (type === 'card' || payload.header?.event_type === 'card.action.trigger') {
        const event = payload.event ?? {}
        const action = event.action ?? event.actions?.[0] ?? {}
        const data = action.value ?? action.action_data?.value ?? action.action_data ?? {}
        const chatId = String(event.context?.open_chat_id ?? event.message?.chat_id ?? '')
        const rawChatType = event.context?.chat_type ?? event.message?.chat_type
        const kind = chatKinds.get(chatId)
          ?? (rawChatType === 'p2p' ? 'direct' : rawChatType !== undefined && rawChatType !== '' ? 'group' : 'direct')
        if (stopped) return
        await handlers.onAction({
          id: String(payload.header?.event_id ?? event.token ?? ''),
          chat: { key: chatId, kind, title: '' },
          sender: { id: String(event.operator?.open_id ?? event.user_id ?? ''), name: '' },
          data: String(typeof data === 'object' ? (data.v ?? JSON.stringify(data)) : data),
          messageId: String(event.message_id ?? event.context?.open_message_id ?? ''),
        })
      }
    }

    const clearSocketTimers = () => {
      clearTimeout(connectTimer)
      clearTimeout(pingTimer)
      clearTimeout(heartbeatTimer)
      connectTimer = pingTimer = heartbeatTimer = undefined
    }
    let openFailures = 0
    let gatewayRefusals = 0
    // The gateway endpoint lookup of one generation, aborted the moment that
    // generation ends: without it stop() (or a superseding retry) left an
    // unanswered fetch hanging until the server or the OS gave up on it, and
    // its late answer could still steer a connection that no longer existed.
    let endpointAbort
    const supersedeEndpoint = () => {
      endpointAbort?.abort()
      endpointAbort = new AbortController()
      return endpointAbort
    }
    const pruneParts = (now = Date.now()) => {
      for (const [id, entry] of parts) {
        if (now - entry.at > PARTS_TTL_MS) deletePartsEntry(id)
      }
    }
    const retry = (gen, error, delay = retryDelay(openFailures)) => {
      if (stopped || generation !== gen) return
      generation += 1
      supersedeEndpoint()
      clearSocketTimers()
      pruneParts()
      const previous = socket
      socket = undefined
      closeOrTerminate(previous, 4001, 'reconnect')
      handlers.onStatus({ state: 'retrying', error })
      clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => { if (!stopped) void open() }, delay)
      reconnectTimer.unref?.()
      openFailures += 1
    }
    const open = async () => {
      if (stopped) return
      const gen = ++generation
      const endpoint = supersedeEndpoint()
      let url
      let pingEvery = 90_000
      try {
        // The endpoint lookup is bounded end to end: both stop() and a
        // superseding generation abort it through the parent signals, while
        // fetchWithDeadline's own timer covers the response headers AND the
        // body read — a bare stopping signal used to bypass the timeout
        // entirely, so a server that accepted the request and stalled (even
        // after flushing headers and a partial JSON body) hung the connection
        // in connecting until stop().
        const endpointAnswer = await fetchWithDeadline(
          env.fetch,
          `${apiBase(env, fields)}/callback/ws/endpoint`,
          {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/json', locale: 'zh', 'user-agent': 'DS-Bot' },
            body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
            signal: AbortSignal.any([stopping.signal, endpoint.signal]),
          },
          async (answer, deadlineSignal) => {
            // An unexpected redirect means the credentials were forwarded to
            // a stranger: refused permanently, like tenantToken does.
            if (answer.status >= 300 && answer.status < 400) {
              const error = new Error('Feishu/Lark returned an unexpected redirect; app credentials were not forwarded.')
              error.status = answer.status
              error.permanent = true
              throw error
            }
            // A permanent refusal is decided by the status line alone: when
            // the body read itself fails or is truncated, the 4xx must not
            // fall back to the generic retry path — re-authenticating against
            // a definitive rejection only stalls the connection in retrying
            // forever. The same permanent error the parsed path raises below
            // is rethrown here, without the message the body never delivered.
            let parsed
            try {
              parsed = await readJson(answer, { allowInvalid: true, signal: deadlineSignal })
            } catch (error) {
              if (answer.status >= 400 && answer.status < 500 && answer.status !== 429) {
                const refused = new Error(`Feishu answered ${answer.status}`)
                refused.status = answer.status
                refused.permanent = true
                throw refused
              }
              throw error
            }
            if (answer.ok && !parsed.ok) {
              throw new Error(`Feishu returned an invalid JSON endpoint response (HTTP ${answer.status})`)
            }
            return {
              ok: answer.ok,
              status: answer.status,
              body: parsed.value && typeof parsed.value === 'object' ? parsed.value : {},
            }
          },
          fetchTimeoutOf(env),
        )
        const { ok, status, body } = endpointAnswer
        url = body.data?.URL
        if (!ok || url === undefined || (body.code !== undefined && body.code !== 0)) {
          const deniedByPolicy = isPolicyDenial(body.msg)
          if (deniedByPolicy && status === 200 && body.code === undefined) {
            const delay = GATEWAY_RETRY_DELAYS[gatewayRefusals]
            if (delay !== undefined) {
              if (stopped || generation !== gen) return
              gatewayRefusals += 1
              retry(gen, POLICY_ERROR, delay)
              return
            }
          }
          const reason = deniedByPolicy ? POLICY_ERROR : (body.msg ?? `Feishu answered ${status}`)
          const error = new Error(deniedByPolicy || body.code === undefined ? reason : `${reason} (code ${body.code})`)
          error.status = status
          error.permanent = ok || (status >= 400 && status < 500 && status !== 429)
          throw error
        }
        pingEvery = pingInterval(body.data?.ClientConfig?.PingInterval) ?? pingEvery
      } catch (error) {
        if (stopped || generation !== gen) return
        if (error?.permanent === true) {
          handlers.onStatus({ state: 'error', error: error.message })
          return
        }
        // The handshake is retried, also when this is the first one: a connection
        // started before the network is up is not over (#1119).
        retry(gen, error.message)
        return
      }
      if (stopped || generation !== gen) return
      let next
      let service
      try {
        const id = Number(new URL(url).searchParams.get('service_id') ?? 0)
        service = Number.isSafeInteger(id) && id >= 0 ? id : 0
        // `ws` loads lazily, so the constructor is asynchronous in shape even
        // though it stays synchronous for a test's own class.
        const Socket = await socketClass(env)
        if (stopped || generation !== gen) return
        next = new Socket(url)
        next.binaryType = 'arraybuffer'
        socket = next
        boundPeerClose(next)
      } catch (error) {
        retry(gen, `Feishu could not open a socket: ${error?.message ?? error}`)
        return
      }
      const current = () => !stopped && generation === gen && socket === next
      const schedulePing = () => {
        clearTimeout(pingTimer)
        pingTimer = setTimeout(ping, pingEvery)
        pingTimer.unref?.()
      }
      const ping = () => {
        if (!current() || next.readyState !== 1) return
        if (heartbeatTimer === undefined) {
          heartbeatTimer = setTimeout(() => retry(gen, 'Feishu heartbeat timed out'), SOCKET_TIMEOUT)
          heartbeatTimer.unref?.()
        }
        try {
          next.send(encodeFrame({ SeqID: 0, LogID: 0, service, method: 0, headers: [{ key: 'type', value: 'ping' }] }))
        } catch {
          retry(gen, 'Feishu could not send a heartbeat')
          return
        }
        schedulePing()
      }
      next.addEventListener('message', (event) => {
        if (!current()) return
        // Any inbound frame answers the liveness probe. The next scheduled
        // ping arms it again; healthy idle time must not start a short timeout.
        clearTimeout(heartbeatTimer)
        heartbeatTimer = undefined
        let frame
        try { frame = decodeFrame(Buffer.from(event.data)) } catch { return }
        const type = frame.headers.find(h => h.key === 'type')?.value
        if (frame.method === 0 && type === 'ping') { pong(gen, next, frame); return }
        if (frame.method === 0 && type === 'pong') {
          const interval = pingInterval(safeJson(frame.payload?.toString('utf8'))?.PingInterval)
          if (interval !== undefined) { pingEvery = interval; schedulePing() }
          return
        }
        if (frame.method === 1 && type === 'reconnect') { retry(gen, 'Feishu requested a reconnect'); return }
        if (frame.method !== 1 || (type !== 'event' && type !== 'card')) return
        const messageId = frame.headers.find(h => h.key === 'message_id')?.value ?? ''
        const sumHeader = frame.headers.find(h => h.key === 'sum')?.value
        const seqHeader = frame.headers.find(h => h.key === 'seq')?.value
        const sum = sumHeader === undefined ? 1 : parseHeaderInt(sumHeader)
        const seq = seqHeader === undefined ? Number.NaN : parseHeaderInt(seqHeader)
        if (!ack(gen, next, frame, 0) || !current()) return
        if (!Number.isInteger(sum) || sum < 1 || sum > PARTS_MAX_SUM) {
          if (messageId !== '') deletePartsEntry(messageId)
          env.log?.warn?.('ds-bot im: feishu dropped frame with invalid sum %s for %s', String(sumHeader ?? ''), messageId)
          return
        }
        let rawPayload = Buffer.isBuffer(frame.payload) ? frame.payload : Buffer.alloc(0)
        if (sum > 1) {
          if (messageId === '' || !Number.isInteger(seq) || seq < 0 || seq > sum) {
            if (messageId !== '') deletePartsEntry(messageId)
            env.log?.warn?.('ds-bot im: feishu dropped invalid fragment (message_id=%s sum=%d seq=%s)', messageId, sum, String(seqHeader ?? ''))
            return
          }
          const now = Date.now()
          pruneParts(now)
          const existing = parts.get(messageId)
          if (existing !== undefined && existing.sum !== sum) {
            deletePartsEntry(messageId)
            env.log?.warn?.('ds-bot im: feishu dropped conflicting fragment sum %d !== %d for %s', sum, existing.sum, messageId)
            return
          }
          if (existing !== undefined && ((seq === 0 && existing.received.has(sum)) || (seq === sum && existing.received.has(0)))) {
            deletePartsEntry(messageId)
            env.log?.warn?.('ds-bot im: feishu dropped mixed-index fragment seq=%d for %s (sum=%d)', seq, messageId, sum)
            return
          }
          const previous = existing?.received.get(seq)
          const deltaBytes = rawPayload.length - (previous?.length ?? 0)
          const nextBytes = (existing?.bytes ?? 0) + deltaBytes
          if (nextBytes > PARTS_MAX_BYTES) {
            deletePartsEntry(messageId)
            env.log?.warn?.('ds-bot im: feishu dropped oversized fragmented message %s (%d bytes > %d)', messageId, nextBytes, PARTS_MAX_BYTES)
            return
          }
          // A final fragment that completes an already-buffered message frees
          // its entry immediately in this callback instead of adding retained
          // bytes, so complete it without evicting unrelated incomplete entries.
          if (existing !== undefined && previous === undefined && existing.received.size + 1 === sum) {
            deletePartsEntry(messageId)
            existing.received.set(seq, rawPayload)
            const seqs = [...existing.received.keys()].sort((a, b) => a - b)
            const validZeroBased = seqs[0] === 0 && seqs[sum - 1] === sum - 1
            const validOneBased = seqs[0] === 1 && seqs[sum - 1] === sum
            if (!validZeroBased && !validOneBased) {
              env.log?.warn?.('ds-bot im: feishu dropped non-contiguous fragments for %s', messageId)
              return
            }
            try {
              rawPayload = Buffer.concat(seqs.map(s => existing.received.get(s) ?? Buffer.alloc(0)))
            } catch (error) {
              env.log?.warn?.('ds-bot im: feishu fragment reassembly failed for %s: %s', messageId, error?.message ?? error)
              return
            }
          } else {
            // Enforce global aggregate fragment budget by evicting oldest unrelated
            // partial messages (LRU) before admitting bytes that stay buffered.
            if (partsTotalBytes + deltaBytes > PARTS_MAX_TOTAL_BYTES) {
              for (const oldestId of parts.keys()) {
                if (partsTotalBytes + deltaBytes <= PARTS_MAX_TOTAL_BYTES) break
                if (oldestId === messageId) continue
                deletePartsEntry(oldestId)
              }
            }
            if (partsTotalBytes + deltaBytes > PARTS_MAX_TOTAL_BYTES) {
              deletePartsEntry(messageId)
              env.log?.warn?.('ds-bot im: feishu dropped fragmented message %s exceeding aggregate budget (%d bytes > %d)', messageId, partsTotalBytes + deltaBytes, PARTS_MAX_TOTAL_BYTES)
              return
            }
            const held = existing ?? { received: new Map(), sum, bytes: 0, at: now }
            held.at = now
            held.bytes = nextBytes
            held.received.set(seq, rawPayload)
            partsTotalBytes += deltaBytes
            // Refresh LRU recency without altering `partsTotalBytes`.
            parts.delete(messageId)
            parts.set(messageId, held)
            while (parts.size > PARTS_MAX) deletePartsEntry(parts.keys().next().value)
            return
          }
        }
        // The frame is already ACKed above: the queue behind a slow download
        // must never delay the protocol, only the chat's own delivery.
        let payload
        try { payload = JSON.parse(rawPayload.toString('utf8')) } catch (error) {
          env.log?.warn?.('ds-bot im: feishu event failed: %s', error?.message ?? error)
          return
        }
        // Valid JSON is not necessarily an event object: a null or scalar
        // payload must not throw inside the socket listener.
        if (payload === null || typeof payload !== 'object') {
          env.log?.warn?.('ds-bot im: feishu event failed: payload is not an object')
          return
        }
        const key = inboundKey(payload)
        // A frame with no chat at all orders nothing, so keyless events do not
        // wait on each other in a shared empty-key queue.
        const task = () => dispatch(type, payload)
        void (key === '' ? task() : inOrder(key, task))
          .catch(error => env.log?.warn?.('ds-bot im: feishu event failed: %s', error?.message ?? error))
      })
      next.addEventListener('open', () => {
        if (!current()) return
        clearTimeout(connectTimer)
        openFailures = 0
        gatewayRefusals = 0
        handlers.onStatus({ state: 'ready' })
        ping()
      })
      next.addEventListener('close', () => retry(gen, 'Feishu socket closed'))
      next.addEventListener('error', () => retry(gen, 'Feishu socket error'))
      connectTimer = setTimeout(() => retry(gen, 'Feishu socket opening timed out'), SOCKET_TIMEOUT)
      connectTimer.unref?.()
    }

    handlers.onStatus({ state: 'connecting' })
    // The tenant token is fetched until it arrives: a connection started before the
    // network is up must connect once it is (#1119). The bot identity fills the mention check.
    void (async () => {
      let attempt = 0
      while (!stopped) {
        try {
          const got = await tenantToken({ ...fields, appId, appSecret }, env, { signal: stopping.signal })
          token = got.token
          tokenExpiresAt = got.expiresAt
          const me = await api(env, apiBase(env, fields), token, '/open-apis/bot/v3/info', { method: 'GET', signal: stopping.signal }).catch(() => ({}))
          botOpenId = String(me?.bot?.open_id ?? me?.data?.bot?.open_id ?? me?.data?.open_id ?? me?.open_id ?? '')
          break
        } catch (error) {
          if (stopped) return
          if (error?.permanent === true) {
            handlers.onStatus({ state: 'error', error: error.message })
            return
          }
          handlers.onStatus({ state: 'retrying', error: error.message })
          await retryWait(retryDelay(attempt))
          attempt += 1
        }
      }
      if (!stopped) await open()
    })()

    const card = (text, buttons) => {
      const buttonRows = []
      if (Array.isArray(buttons) && buttons.length > 0) {
        const capped = buttons.slice(0, 25)
        for (let at = 0; at < capped.length; at += 5) {
          buttonRows.push({
            // Schema 2.0 removed the `action` container; buttons live in column_set with callback behaviors.
            tag: 'column_set',
            flex_mode: 'flow',
            horizontal_spacing: '8px',
            columns: capped.slice(at, at + 5).map(button => ({
              tag: 'column',
              width: 'auto',
              elements: [{
                tag: 'button',
                type: 'primary',
                text: { tag: 'plain_text', content: Array.from(String(button.label ?? '')).slice(0, 20).join('') },
                behaviors: [{ type: 'callback', value: { v: button.data } }],
              }],
            })),
          })
        }
      }
      return JSON.stringify({
        schema: '2.0',
        config: { update_multi: true },
        body: {
          elements: [
            { tag: 'markdown', content: text },
            ...buttonRows,
          ],
        },
      })
    }

    const uploadMedia = async (path, buildForm, keyField, label) => {
      const attempt = async (bearer) => {
        const { status, headers, json } = await fetchWithDeadline(
          env.fetch,
          `${apiBase(env, fields)}${path}`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${bearer}` },
            body: buildForm(),
            signal: stopping.signal,
          },
          async (upload, deadlineSignal) => {
            let parsed
            try {
              parsed = await readJson(upload, { allowInvalid: true, signal: deadlineSignal })
            } catch (error) {
              // A non-2xx is a definite refusal decided by the status line;
              // an unreadable error body must not mask it as a retryable
              // transport failure — and the upload is idempotent anyway.
              if (!upload.ok) {
                const failure = apiError(upload, undefined, `Feishu ${label} upload answered ${upload.status}`)
                failure.cause = error
                throw failure
              }
              throw error
            }
            return {
              status: upload.status,
              headers: upload.headers,
              json: parsed.value && typeof parsed.value === 'object' ? parsed.value : {},
            }
          },
          fetchTimeoutOf(env, 30_000),
        )
        const key = String(json?.data?.[keyField] ?? '')
        if (status < 200 || status >= 300 || (json.code !== undefined && json.code !== 0) || key === '') {
          throw apiError({ ok: status >= 200 && status < 300, status, headers }, json, `Feishu ${label} upload answered ${status}`)
        }
        return key
      }
      const current = await freshToken()
      try {
        return await attempt(current)
      } catch (error) {
        if (!isAuthExpired(error) || stopped || stopping.signal.aborted) throw error
        const next = await freshToken({ force: true, failedToken: current })
        if (stopped || stopping.signal.aborted) throw interruptedByStopError()
        return await attempt(next)
      }
    }

    return {
      send: async (chat, message) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const text = String(message?.text ?? '')
        const buttons = message?.buttons
        const chunks = chunkMarkdown(text, TEXT_LIMIT)
        const prev = typeof message === 'object' && message !== null ? delivered.get(message) : undefined
        const done = prev?.text === text && prev?.chatKey === chat.key ? prev : undefined
        let count = done?.count ?? 0
        let messageId = done?.messageId
        try {
          for (let index = count; index < chunks.length; index += 1) {
            if (stopped || stopping.signal.aborted) throw interruptedByStopError()
            const chunk = chunks[index]
            const interactive = buttons !== undefined && index === chunks.length - 1
            const sent = await rest('/open-apis/im/v1/messages?receive_id_type=chat_id', {
              body: {
                receive_id: chat.key,
                ...(message?.deliveryKey ? { uuid: `${message.deliveryKey}-${index}` } : {}),
                msg_type: interactive ? 'interactive' : 'text',
                content: interactive ? card(chunk, buttons) : JSON.stringify({ text: chunk }),
              },
              delivery: true,
            })
            messageId = String(sent?.data?.message_id ?? messageId ?? '')
            count += 1
            if (typeof message === 'object' && message !== null) {
              delivered.set(message, { chatKey: chat.key, text, count, messageId })
            }
          }
          if (typeof message === 'object' && message !== null) delivered.delete(message)
          return { messageId }
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      sendImage: async (chat, image) => {
        const bytes = Buffer.isBuffer(image?.data) ? image.data : Buffer.from(image?.data ?? [])
        if (bytes.byteLength === 0) throw Object.assign(new Error('Empty image'), { permanent: true })
        // Feishu POST /open-apis/im/v1/images enforces a 10 MB image cap (IMAGE_MAX_BYTES = 10 MiB).
        if (bytes.byteLength > IMAGE_MAX_BYTES) throw Object.assign(new Error('Image too large for Feishu'), { permanent: true })
        if (stopped || stopping.signal.aborted) throw stoppedError()
        try {
          const buildForm = () => {
            const form = new FormData()
            form.append('image_type', 'message')
            form.append('image', new Blob([bytes], { type: image.mediaType || 'image/png' }), image.name || 'image.png')
            return form
          }
          // The image upload posts nothing into any chat, so a timeout here is
          // safely retryable — the unknown-delivery classification belongs to
          // the message POST below alone.
          const imageKey = await uploadMedia('/open-apis/im/v1/images', buildForm, 'image_key', 'image')
          const sent = await rest('/open-apis/im/v1/messages?receive_id_type=chat_id', {
            body: {
              receive_id: chat.key,
              msg_type: 'image',
              content: JSON.stringify({ image_key: imageKey }),
            },
            delivery: true,
          })
          return { messageId: String(sent?.data?.message_id ?? '') }
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      sendFile: async (chat, file) => {
        const bytes = Buffer.isBuffer(file?.data) ? file.data : Buffer.from(file?.data ?? [])
        if (bytes.byteLength === 0) throw Object.assign(new Error('Empty file'), { permanent: true })
        if (bytes.byteLength > FILE_MAX_BYTES) throw Object.assign(new Error('File too large for Feishu'), { permanent: true })
        if (stopped || stopping.signal.aborted) throw stoppedError()
        try {
          const name = file.name || 'file'
          const fileType = feishuFileType(name)
          const buildForm = () => {
            const form = new FormData()
            form.append('file_type', fileType)
            form.append('file_name', name)
            form.append('file', new Blob([bytes], { type: file.mediaType || 'application/octet-stream' }), name)
            return form
          }
          // The file upload posts nothing into any chat, so a timeout here is
          // safely retryable — the unknown-delivery classification belongs to
          // the message POST below alone.
          const fileKey = await uploadMedia('/open-apis/im/v1/files', buildForm, 'file_key', 'file')
          const sent = await rest('/open-apis/im/v1/messages?receive_id_type=chat_id', {
            body: {
              receive_id: chat.key,
              msg_type: 'file',
              content: JSON.stringify({ file_key: fileKey }),
            },
            delivery: true,
          })
          return { messageId: String(sent?.data?.message_id ?? '') }
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      edit: async (chat, messageId, { text, buttons, sentLength }) => {
        // `send` spreads a long reply over several messages and returns the last one, so
        // the edit has to describe that message's own chunk. Slicing the whole reply to
        // the limit wrote the head of it into the last message, over that message's tail.
        const last = editedBody(text, sentLength)
        if (stopped || stopping.signal.aborted) throw stoppedError()
        try {
          // A PATCH overwrites the same message, so it is idempotent: a timeout
          // stays plainly retryable and never needs the unknown verdict a
          // message POST gets.
          await rest(`/open-apis/im/v1/messages/${messageId}`, {
            method: 'PATCH',
            body: { msg_type: 'interactive', content: card(toMarkdown(last), buttons) },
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
        clearTimeout(reconnectTimer)
        clearSocketTimers()
        clearParts()
        chatKinds.clear()
        const previous = socket
        socket = undefined
        closeOrTerminate(previous, 1000, 'stop')
      },
    }
  },
}

const safeJson = (text) => { try { return JSON.parse(text ?? '{}') } catch { return {} } }
const toMarkdown = text => String(text ?? '')

const TYPE_NOTES = {
  sticker: '[Feishu sticker]',
  merge_forward: '[Feishu merged-and-forwarded chat history: cannot be expanded, ask the user to paste the key content]',
  share_chat: '[Feishu shared group card]',
  share_user: '[Feishu shared contact card]',
  location: '[Feishu shared location]',
  todo: '[Feishu shared task]',
  share_calendar_event: '[Feishu shared calendar event]',
}
const HANDLED_MESSAGE_TYPES = new Set(['text', 'post', 'image', 'file', 'audio', 'media', 'system'])

function messageNote(messageType, content) {
  if (!messageType || HANDLED_MESSAGE_TYPES.has(messageType)) return ''
  if (messageType === 'location' && content.name) return `[Feishu shared location: ${content.name}]`
  return TYPE_NOTES[messageType] ?? `[Feishu ${messageType} message]`
}

function fileAttachmentName(messageType, content, messageId) {
  const id = String(messageId ?? '')
  if (messageType === 'file') return String(content.file_name || (id ? `file-${id}` : 'file'))
  if (messageType === 'audio') return String(content.file_name || (id ? `voice-${id}.opus` : 'voice.opus'))
  if (messageType === 'media') return String(content.file_name || (id ? `video-${id}.mp4` : 'video.mp4'))
  return undefined
}

function flattenPost(content, botOpenId, mentionNames) {
  const body = Array.isArray(content.content) ? content : (Object.values(content).find(v => Array.isArray(v?.content)) ?? {})
  const imageKeys = []
  const formatAt = (el) => {
    const id = String(el.user_id ?? '')
    if (mentionNames.has(id)) return mentionNames.get(id)
    if (botOpenId !== '' && id === botOpenId) return ''
    return el.user_name ? `@${el.user_name}` : String(el.text ?? '')
  }
  const formatElement = (el) => {
    if (el?.tag === 'img' && el.image_key !== undefined && el.image_key !== '') {
      imageKeys.push(el.image_key)
      return ''
    }
    if (el?.tag === 'a') {
      if (!el.href) return String(el.text ?? '')
      return el.text && el.text !== el.href ? `${el.text} (${el.href})` : String(el.href)
    }
    if (el?.tag === 'at') return formatAt(el)
    if (el?.tag === 'emotion') return el.emoji_type ? `[${el.emoji_type}]` : ''
    if (el?.tag === 'code_block') return `\n\`\`\`${el.language ?? ''}\n${el.text ?? ''}\n\`\`\`\n`
    if (el?.tag === 'hr') return '---'
    return String(el?.text ?? '')
  }
  const lines = (body.content ?? []).map(row => (Array.isArray(row) ? row : []).map(formatElement).join(''))
  const text = [body.title, ...lines].filter(line => line !== undefined && line !== '').join('\n')
  return { text, imageKeys }
}

// One HTTP-verdict shape for the token endpoint, the OpenAPI calls and the
// image/file upload: a 4xx other than 429/401/transient code is permanent,
// HTTP 200 with a non-zero business code is permanent except known transient/
// rate-limit/auth codes, everything else retries, and a retryable failure
// carries the server's Retry-After hint when it sent a parseable one. On a
// permanent error the hint would only steer the reconnect loop, so it is
// dropped there, matching slack.js.
function apiError(response, json, fallback) {
  const body = json && typeof json === 'object' ? json : {}
  const baseMessage = String(body.msg ?? fallback ?? `Feishu answered ${response.status}`)
  const hasCode = body.code !== undefined && Number(body.code) !== 0
  const message = hasCode && !baseMessage.includes(String(body.code))
    ? `${baseMessage} (code ${body.code})`
    : baseMessage
  const error = new Error(message)
  error.status = response.status
  if (hasCode) error.code = Number.isFinite(Number(body.code)) ? Number(body.code) : body.code
  if (response.status >= 400 && response.status < 500) {
    error.permanent = response.status !== 429
      && response.status !== 401
      && !(hasCode && TRANSIENT_API_CODES.has(Number(body.code)))
  } else if (response.ok && hasCode) {
    error.permanent = !TRANSIENT_API_CODES.has(Number(body.code))
  } else {
    error.permanent = false
  }
  if (!error.permanent) {
    const retryAfter = parseRetryAfter(response.headers)
    if (retryAfter !== undefined) error.retryAfter = retryAfter
  }
  return error
}

// A non-2xx answer is decided by its status line: the server already gave a
// definite refusal, so a body read that stalls, truncates or aborts underneath
// it rethrows the same HTTP error the parsed path would have raised — never the
// bare abort, which the send classification would misread as a transport
// failure (or worse, as an unknown delivery). Conversely, once an HTTP 2xx
// response header arrives for a delivery call, any body-read failure — deadline
// timeout, stop() abort, or mid-body socket reset (TypeError: terminated) —
// leaves the delivery outcome unknown unconditionally, matching slack.js.
async function readApiJson(response, deadlineSignal, { unknownOnOkError } = {}) {
  try {
    return await readJson(response, { allowInvalid: true, signal: deadlineSignal })
  } catch (error) {
    if (!response.ok) {
      const failure = apiError(response, undefined)
      failure.cause = error
      throw failure
    }
    if (unknownOnOkError !== undefined) {
      throw Object.assign(new Error(unknownOnOkError), { unknown: true, cause: error })
    }
    throw error
  }
}

// The app credentials are posted with redirect: 'manual' and a redirect is
// refused permanently: following it would forward them to a stranger.
async function tenantToken(fields, env, { signal } = {}) {
  return fetchWithDeadline(
    env.fetch,
    `${apiBase(env, fields)}/open-apis/auth/v3/tenant_access_token/internal`,
    {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        app_id: String(fields.appId ?? '').trim(),
        app_secret: String(fields.appSecret ?? '').trim(),
      }),
      ...(signal !== undefined ? { signal } : {}),
    },
    async (response, deadlineSignal) => {
      if (response.status >= 300 && response.status < 400) {
        const error = new Error('Feishu/Lark returned an unexpected redirect; app credentials were not forwarded.')
        error.status = response.status
        error.permanent = true
        throw error
      }
      const parsed = await readApiJson(response, deadlineSignal)
      const body = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}
      if (body.tenant_access_token === undefined) {
        // A valid JSON answer without a token refuses these credentials and is
        // permanent; an unreadable or invalid body is the service failing, so
        // it keeps the transient verdict of its own status line. Either way a
        // 5xx or a 429 is the service, not the credentials: retry those.
        if (response.ok && parsed.ok) {
          const code = body.code !== undefined ? Number(body.code) : undefined
          const transient = code !== undefined && TRANSIENT_API_CODES.has(code)
          const error = new Error(body.msg ?? 'Feishu refused these credentials')
          error.status = response.status
          error.permanent = !transient
          if (transient) {
            const retryAfter = parseRetryAfter(response.headers)
            if (retryAfter !== undefined) error.retryAfter = retryAfter
          }
          throw error
        }
        const error = apiError(response, body)
        // Credential-exchange 4xx (including 401) are permanent credential refusals,
        // except explicit transient rate-limit / system-busy business codes.
        if (response.status >= 400 && response.status < 500 && response.status !== 429 && !TRANSIENT_API_CODES.has(Number(body?.code))) {
          error.permanent = true
          delete error.retryAfter
        }
        throw error
      }
      // A malformed expire (`"abc"` numberifies to NaN, and Math.max(60, NaN)
      // is NaN) made `Date.now() > NaN` false forever: the dead token was
      // never refreshed. Anything unreadable falls back to the two hours the
      // endpoint documents, while a genuine zero keeps the safe one-minute TTL.
      const expire = Number(body.expire ?? 7200)
      return {
        token: body.tenant_access_token,
        expiresAt: Date.now() + Math.max(60, (Number.isFinite(expire) ? expire : 7200) - 300) * 1000,
      }
    },
    fetchTimeoutOf(env),
  )
}

const PRE_CONNECT_ERROR_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_FAIL', 'EAI_NODATA', 'EAI_ADDRFAMILY',
  'ECONNREFUSED', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN',
  'EADDRNOTAVAIL', 'EACCES', 'EPERM',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_INVALID_URL', 'ERR_HTTP_INVALID_HEADER_VALUE',
])

function isPreConnectError(error, depth = 0) {
  if (error === null || error === undefined || typeof error !== 'object' || depth > 5) return false
  const code = typeof error.code === 'string' ? error.code.trim().toUpperCase() : ''
  if (code !== '') return PRE_CONNECT_ERROR_CODES.has(code) || code.startsWith('ERR_SSL_')
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    return error.errors.every(item => isPreConnectError(item, depth + 1))
  }
  if (error.cause !== undefined) return isPreConnectError(error.cause, depth + 1)
  return false
}

// Every call is bounded end to end by fetchWithDeadline and answers to the
// connection's stopping signal, so a stalled OpenAPI socket can neither pin a
// send nor outlive stop(). `delivery` marks the POST that puts a message into
// a chat: a timeout or post-connect transport break there — or an aborted or
// invalid body on an HTTP 2xx — leaves the outcome unknown, because retrying
// would post the message twice.
async function api(env, base, token, path, { method = 'GET', body, signal, delivery = false } = {}) {
  if (signal?.aborted === true) throw new Error('Feishu connection stopped before delivery')
  let headersReceived = false
  try {
    return await fetchWithDeadline(
      env.fetch,
      `${base}${path}`,
      {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      },
      async (response, deadlineSignal) => {
        headersReceived = true
        const parsed = await readApiJson(response, deadlineSignal, {
          unknownOnOkError: delivery ? 'Feishu accepted the send but did not finish the response body' : undefined,
        })
        const isPlainObject = parsed.value !== null && typeof parsed.value === 'object' && !Array.isArray(parsed.value)
        if (!response.ok) throw apiError(response, isPlainObject ? parsed.value : undefined)
        if (!parsed.ok || !isPlainObject) {
          // An HTTP 2xx whose body is not a valid JSON object proves neither
          // success nor refusal. For a delivery that uncertainty is exactly the
          // unknown verdict; anywhere else the answer is simply broken and
          // the call retries.
          if (delivery) {
            throw Object.assign(new Error('Feishu accepted the send but answered an unreadable body'), { unknown: true })
          }
          throw new Error(`Feishu returned an invalid JSON response (HTTP ${response.status})`)
        }
        const json = parsed.value
        if (json.code !== undefined && json.code !== 0) throw apiError(response, json)
        return json
      },
      fetchTimeoutOf(env),
    )
  } catch (error) {
    if (delivery === true && error?.unknown !== true && error?.permanent !== true && !headersReceived) {
      if (signal?.aborted === true) {
        throw Object.assign(new Error('Feishu connection stopped while delivery was in flight'), { unknown: true, cause: error })
      }
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw Object.assign(new Error('Feishu did not answer the send in time'), { unknown: true, cause: error })
      }
      if (!isPreConnectError(error)) {
        throw Object.assign(new Error('Feishu connection broke before answering the send'), { unknown: true, cause: error })
      }
    }
    throw error
  }
}

async function resource(env, base, token, messageId, key, type, limit = FILE_LIMIT, signal) {
  const safeMsgId = encodeURIComponent(String(messageId ?? ''))
  const safeKey = encodeURIComponent(String(key ?? ''))
  const safeType = encodeURIComponent(String(type ?? ''))
  const response = await env.fetch(`${base}/open-apis/im/v1/messages/${safeMsgId}/resources/${safeKey}?type=${safeType}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: mediaSignal(signal),
  })
  if (!response.ok) {
    let parsed
    try {
      const errBody = await readCappedBytes(response, 4096)
      if (errBody.bytes !== undefined && errBody.bytes.length > 0) {
        parsed = JSON.parse(Buffer.from(errBody.bytes).toString('utf8'))
      }
    } catch {
      await discardBody(response)
    }
    if (isAuthExpired({ status: response.status, code: parsed?.code })) {
      throw Object.assign(
        new Error(parsed?.msg || `Feishu ${type} download answered ${response.status}`),
        { status: response.status, ...(parsed?.code !== undefined ? { code: parsed.code } : {}) },
      )
    }
    env.log?.warn?.('ds-bot im: feishu %s download answered %s for %s', type, response.status, String(messageId ?? ''))
    return undefined
  }
  const got = await readCappedBytes(response, limit)
  if (got.overLimit) {
    env.log?.warn?.('ds-bot im: feishu %s over %d byte cap, skipped', type, limit)
    return undefined
  }
  return got.bytes === undefined ? undefined : new Uint8Array(got.bytes.buffer, got.bytes.byteOffset, got.bytes.byteLength)
}

// The body an edit has to write. `send` spreads a long reply over several messages and
// answers with the last one, so the edit belongs to that message's own chunk. A settled
// card arrives as the card plus `\n— <answer>`: cutting the combined text again moves
// every boundary, and a card already near the limit comes out as the answer alone. Cut
// the part that was already sent, then append what came after it, giving up the tail of
// the card only when the answer needs the room.
function editedBody(text, sentLength) {
  const whole = String(text ?? '')
  if (sentLength === undefined || sentLength >= whole.length) return chunkMarkdown(whole, TEXT_LIMIT).at(-1) ?? ''
  const sent = whole.slice(0, Math.max(0, sentLength))
  const tail = whole.slice(Math.max(0, sentLength))
  const room = TEXT_LIMIT - Array.from(tail).length
  if (room <= 0) return Array.from(tail).slice(-TEXT_LIMIT).join('')
  const head = chunkMarkdown(sent, TEXT_LIMIT).at(-1) ?? ''
  let kept = Array.from(head).slice(0, room).join('')
  // Reserving room for the answer can cut away the closing fence of a card that ends in a
  // code block. Only that case is repaired: the block has to be closed in `head` and left
  // open by the trim. A card that was already inside a fence (opened in an earlier chunk),
  // and a card the trim never touched, are left exactly as they were.
  const before = openFence(head)
  const after = openFence(kept)
  if (before === null && after !== null) kept = keepFence(head, after, room)
  return kept + tail
}

// The last fence still open at the end of `text`, with where its line starts, or null
// when every block is closed. A closing fence repeats the marker and carries no info
// string; a backtick fence whose info string holds a backtick (```` ```npm test``` ````)
// is an inline code span and opens nothing (CommonMark §4.5). Lines are matched without
// their CR so a card written on Windows closes where it looks closed.
function openFence(text) {
  let open = null
  let start = null
  let offset = 0
  for (const raw of text.split('\n')) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw.endsWith('\r') ? raw.slice(0, -1) : raw)
    if (fence) {
      if (!open) {
        if (fence[1][0] === '~' || !fence[2].includes('`')) {
          open = fence[1]
          start = offset
        }
      } else if (fence[1][0] === open[0] && fence[1].length >= open.length && fence[2].trim() === '') {
        open = null
        start = null
      }
    }
    offset += raw.length + 1
  }
  return start === null ? null : { start, marker: open }
}

// The trim cut into a block that was closed before it. The block is what the card asks
// about — an approval card without its command is worthless — so it is carried whole and
// the prose before it gives way. When the block alone is over budget it is closed again
// on a whole line, and only a block with no room left at all is dropped.
function keepFence(head, { start, marker }, room) {
  const block = Array.from(head.slice(start))
  if (block.length <= room) {
    const prefix = Array.from(head.slice(0, start)).slice(0, room - block.length).join('')
    // A fence has to start its own line, so the prose stops at the last line break.
    return prefix.slice(0, prefix.lastIndexOf('\n') + 1) + block.join('')
  }
  const closing = `\n${marker}`
  // A long answer can leave less room than the closing marker itself. There is then no
  // room for the block at all, and a negative end offset for `slice` would drop that
  // many characters from the tail instead of keeping none.
  if (room - closing.length > 0) {
    const body = Array.from(head.slice(start)).slice(0, room - closing.length).join('')
    const cut = body.lastIndexOf('\n')
    if (cut > 0) return body.slice(0, cut) + closing
  }
  return Array.from(head.slice(0, start).trimEnd()).slice(0, room).join('')
}
