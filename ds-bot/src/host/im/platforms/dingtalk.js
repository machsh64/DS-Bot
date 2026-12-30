// DingTalk stream mode: connections/open with the client credentials opens a
// ticketed WebSocket; every frame is ACKed by echoing its messageId with
// code 200, system pings get a pong, and the robot callback carries the
// sessionWebhook for passive replies. Outside that window the OpenAPI
// batchSend/groupMessages path answers instead. No buttons — the core
// numbers choices. Wire details ported from dingtalk-stream (MIT, see
// NOTICE).
import * as zlib from 'node:zlib'
import { chunkMarkdown, toPlain } from '../format.js'
import {
  createChatQueue, detectImageMediaType, discardBody, fetchTimeoutOf, fetchTrustedMedia,
  fetchWithDeadline, fileExtension, FILE_LIMIT, IMAGE_LIMIT, isTrustedUrl, mediaSignal,
  readCappedBytes, readJson,
} from './media.js'
import { parseRetryAfter, retryDelay, retryWait } from './retry.js'
import { boundPeerClose, closeOrTerminate, socketClass } from './socket.js'

const GATEWAY = 'https://api.dingtalk.com'
const OAPI = 'https://oapi.dingtalk.com'
const TEXT_LIMIT = 5000
// Official DingTalk Open Platform POST /media/upload limits (open.dingtalk.com):
// image (jpg/gif/png/bmp) <= 20 MB; file <= 20 MB.
const IMAGE_MAX_BYTES = 20 * 1024 * 1024
const FILE_MAX_BYTES = 20 * 1024 * 1024
const SOCKET_TIMEOUT = 30_000
const IDLE_TIMEOUT = 10 * 60_000
const SESSION_WEBHOOKS_MAX = 500
// A passive reply window when the callback names no sessionWebhookExpiredTime:
// the platform's own deadline is hours long, so this conservative cap only
// decides when the cached URL is too old to trust as first choice.
const SESSION_WEBHOOK_FALLBACK_MS = 20 * 60_000
// The only errcode that means the session webhook itself is dead: HTTP 200
// with errcode 300001, errmsg "session 不存在" — observed live when the cached
// session has expired server-side. Anything else (content errors, rate limits)
// is a verdict about this one reply, not about the webhook, so it must not
// evict the cached webhook or trigger the OpenAPI fallback.
const SESSION_WEBHOOK_DEAD_ERRCODE = 300001
const TRANSIENT_WEBHOOK_ERRCODES = new Set([130101, -1, 88, 429])
const TOKEN_EXPIRED_UPLOAD_ERRCODES = new Set([40014, 42001])
const TRANSIENT_UPLOAD_ERRCODES = new Set([...TOKEN_EXPIRED_UPLOAD_ERRCODES, -1, 429])
// Official DingTalk robot `sampleFile` template whitelist: unsupported extensions
// (such as .txt, .md, source code, or extensionless files) are rejected by the
// robot API, so we wrap them into a standard stored ZIP archive (fileType='zip').
const DINGTALK_SAMPLE_FILE_TYPES = new Set(['xlsx', 'pdf', 'zip', 'rar', 'doc', 'docx'])
const delivered = new WeakMap()

const computeCrc32 = (bytes) => {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(bytes) >>> 0
  let crc = 0xffffffff
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc ^= bytes[i]
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

const sanitizeZipEntryName = (rawName) => {
  const leaf = String(rawName ?? '').split(/[\\/]/).pop()?.trim() ?? ''
  const cleaned = leaf.replace(/[\0:*?"<>|]/g, '_').replace(/^\.+/, '')
  return cleaned !== '' ? cleaned : 'file'
}

const wrapStoredZip = (rawName, data) => {
  const entryName = sanitizeZipEntryName(rawName)
  const nameBuf = Buffer.from(entryName, 'utf8')
  const crc = computeCrc32(data)
  const rawSize = data.byteLength
  const overhead = 98 + 2 * nameBuf.byteLength
  let method = 0 // STORE
  let payload = data
  if (rawSize + overhead > FILE_MAX_BYTES) {
    const deflated = zlib.deflateRawSync(data)
    if (deflated.byteLength < rawSize) {
      method = 8 // DEFLATE
      payload = deflated
    }
  }
  const compSize = payload.byteLength

  const local = Buffer.alloc(30 + nameBuf.byteLength)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4) // version needed 2.0
  local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
  local.writeUInt16LE(method, 8)
  local.writeUInt16LE(0, 10) // mod time
  local.writeUInt16LE(0x0021, 12) // mod date (1980-01-01)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(compSize, 18)
  local.writeUInt32LE(rawSize, 22)
  local.writeUInt16LE(nameBuf.byteLength, 26)
  local.writeUInt16LE(0, 28)
  nameBuf.copy(local, 30)

  const cdOffset = local.byteLength + compSize
  const central = Buffer.alloc(46 + nameBuf.byteLength)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4) // version made by
  central.writeUInt16LE(20, 6) // version needed
  central.writeUInt16LE(0x0800, 8) // UTF-8 filename flag
  central.writeUInt16LE(method, 10)
  central.writeUInt16LE(0, 12)
  central.writeUInt16LE(0x0021, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(compSize, 20)
  central.writeUInt32LE(rawSize, 24)
  central.writeUInt16LE(nameBuf.byteLength, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(0, 42)
  nameBuf.copy(central, 46)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.byteLength, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  eocd.writeUInt16LE(0, 20)

  return { entryName, bytes: Buffer.concat([local, payload, central, eocd]) }
}

const gatewayBase = env => String(env.config?.gateway ?? env.config?.api ?? GATEWAY).replace(/\/+$/, '')
const oapiBase = env => String(env.config?.oapi ?? env.config?.api ?? OAPI).replace(/\/+$/, '')
const TRUSTED_WEBHOOK_HOSTS = /(^|\.)dingtalk\.com$/i
const TRUSTED_MEDIA_HOSTS = /(^|\.)(dingtalk\.com|dingtalkapps\.com|aliyuncs\.com|alicdn\.com)$/i

// Session webhooks receive the bot's full reply JSON, so only official HTTPS
// DingTalk hosts (default port, no userinfo) or explicitly configured custom
// API/gateway/OAPI origins are trusted.
const isTrustedDingTalkWebhookUrl = (raw, env) => isTrustedUrl(raw, {
  hosts: TRUSTED_WEBHOOK_HOSTS,
  customBases: [env?.config?.oapi, env?.config?.api, env?.config?.gateway],
})

const isTrustedDingTalkMediaUrl = (raw, env) => isTrustedUrl(raw, {
  hosts: TRUSTED_MEDIA_HOSTS,
  customBases: [env?.config?.cdn, env?.config?.oapi, env?.config?.api, env?.config?.gateway],
})

const markdownTitle = (chunk) => {
  const plain = toPlain(chunk).replace(/\s+/g, ' ').trim()
  return Array.from(plain || chunk).slice(0, 30).join('')
}

const isDingTalkAuthError = (error) => {
  if (error?.status === 401) return true
  const code = String(error?.code ?? '')
  return /^InvalidAuthentication\b|^InvalidAccessToken\b/i.test(code) || code === '40014' || code === '42001'
}

const checkBatchSendResult = (answer) => {
  const flowControlled = Array.isArray(answer?.flowControlledStaffIdList) ? answer.flowControlledStaffIdList : []
  if (flowControlled.length > 0) {
    throw Object.assign(
      new Error(`DingTalk rate limited DM delivery for ${flowControlled.join(', ')}`),
      { permanent: false },
    )
  }
  const invalid = Array.isArray(answer?.invalidStaffIdList) ? answer.invalidStaffIdList : []
  if (invalid.length > 0) {
    throw Object.assign(
      new Error(`DingTalk rejected invalid staff ID(s): ${invalid.join(', ')}`),
      { permanent: true },
    )
  }
}

export default {
  id: 'dingtalk',
  imageMaxBytes: IMAGE_MAX_BYTES,
  fileMaxBytes: FILE_MAX_BYTES,

  async check(fields, env) {
    await appToken(fields, env)
    return { account: { id: String(fields.clientId ?? '').trim(), name: String(fields.clientId ?? '').trim() } }
  },

  connect(fields, env, handlers) {
    const clientId = String(fields.clientId ?? '').trim()
    let stopped = false
    const stopping = new AbortController()
    let socket
    let generation = 0
    let reconnectTimer
    let connectTimer
    let idleTimer
    let token
    let tokenExpiresAt = 0
    let tokenRefresh
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })
    const interruptedByStopError = () => new Error('DingTalk connection stopped before delivery')
    // Always fetch the app token against `stopping.signal` rather than a single
    // caller's short mediaSignal so one slow caller cannot poison the shared
    // token refresh promise for every other caller.
    const ensureToken = async ({ force = false, failedToken } = {}) => {
      const stale = token === undefined
        || tokenExpiresAt <= Date.now() + 30_000
        || (force && (failedToken === undefined || token === failedToken))
      if (!stale) return token
      if (stopped || stopping.signal.aborted) throw interruptedByStopError()
      if (tokenRefresh === undefined) {
        if (force && (failedToken === undefined || token === failedToken)) {
          token = undefined
          tokenExpiresAt = 0
        }
        tokenRefresh = appToken(fields, env, stopping.signal)
          .then((answer) => {
            token = answer.accessToken
            tokenExpiresAt = answer.expiresAt
            return token
          })
          .finally(() => { tokenRefresh = undefined })
      }
      return await tokenRefresh
    }
    const authedRobot = async (path, body, { signal = stopping.signal, delivery = false } = {}) => {
      const current = await ensureToken()
      if (stopped || stopping.signal.aborted) throw interruptedByStopError()
      try {
        return await robot(env, current, clientId, path, body, { signal, delivery })
      } catch (error) {
        if (!isDingTalkAuthError(error) || stopped || stopping.signal.aborted) throw error
        const fresh = await ensureToken({ force: true, failedToken: current })
        if (stopped || stopping.signal.aborted) throw interruptedByStopError()
        return await robot(env, fresh, clientId, path, body, { signal, delivery })
      }
    }
    // Passive replies reuse the inbound sessionWebhook while it lives.
    const sessionWebhooks = new Map()
    const inOrder = createChatQueue()

    const sendFrame = packet => { if (socket?.readyState === 1) socket.send(JSON.stringify(packet)) }
    const ack = (headers, data = {}) => sendFrame({
      specVersion: '1.0',
      code: 200,
      headers: { appType: 'STREAM', clientId, messageId: String(headers?.messageId ?? ''), time: String(Date.now()) },
      message: 'OK',
      data: JSON.stringify(data),
    })

    const markdown = async (chat, message) => {
      if (stopped || stopping.signal.aborted) throw stoppedError()
      const text = String(message?.text ?? '')
      const chunks = chunkMarkdown(text, TEXT_LIMIT)
      const prev = typeof message === 'object' && message !== null ? delivered.get(message) : undefined
      const done = prev?.text === text && prev?.chatKey === chat.key ? prev : undefined
      let count = done?.count ?? 0
      let messageId = done?.messageId
      try {
        for (let index = count; index < chunks.length; index += 1) {
          if (stopped || stopping.signal.aborted) throw interruptedByStopError()
          const chunk = chunks[index]
          const title = markdownTitle(chunk)
          let hook = sessionWebhooks.get(chat.key)
          if (hook !== undefined && hook.until <= Date.now()) {
            sessionWebhooks.delete(chat.key)
            hook = undefined
          }
          const trustedHook = hook !== undefined ? isTrustedDingTalkWebhookUrl(hook.url, env) : undefined
          if (hook !== undefined && trustedHook === undefined) {
            if (sessionWebhooks.get(chat.key) === hook) sessionWebhooks.delete(chat.key)
            env.log?.warn?.('ds-bot im: dingtalk session webhook failed trust check, falling back to the robot API')
            hook = undefined
          }
          if (hook !== undefined) {
            // fetchWithDeadline keeps the timeout armed across headers and body
            // while still honoring stopping.signal immediately on stop().
            let webhookResult
            let webhookHeadersReceived = false
            try {
              webhookResult = await fetchWithDeadline(env.fetch, trustedHook.href, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text: chunk } }),
                redirect: 'error',
                signal: stopping.signal,
              }, async (response, signal) => {
                webhookHeadersReceived = true
                if (response.status >= 300 && response.status < 400) {
                  await discardBody(response)
                  if (sessionWebhooks.get(chat.key) === hook) sessionWebhooks.delete(chat.key)
                  throw Object.assign(new Error(`DingTalk session webhook returned an unexpected redirect (${response.status})`), { status: response.status, permanent: true })
                }
                if (response.status === 404 || response.status === 410) {
                  await discardBody(response)
                  return { response, parsed: { ok: false, value: {} } }
                }
                let parsed
                try {
                  parsed = await readJson(response, { allowInvalid: true, signal })
                } catch (error) {
                  if (!response.ok) {
                    const failure = new Error(`DingTalk answered ${response.status}`)
                    failure.status = response.status
                    failure.permanent = response.status >= 400 && response.status < 500 && response.status !== 429
                    if (!failure.permanent) {
                      const retryAfter = parseRetryAfter(response.headers)
                      if (retryAfter !== undefined) failure.retryAfter = retryAfter
                    }
                    failure.cause = error
                    throw failure
                  }
                  throw Object.assign(new Error('DingTalk accepted the send but did not finish the response body'), { unknown: true, cause: error })
                }
                return { response, parsed }
              }, fetchTimeoutOf(env))
            } catch (error) {
              if (!webhookHeadersReceived && /redirect/i.test(String(error?.cause?.message ?? error?.message ?? ''))) {
                if (sessionWebhooks.get(chat.key) === hook) sessionWebhooks.delete(chat.key)
                throw Object.assign(new Error('DingTalk session webhook returned an unexpected redirect'), { permanent: true, cause: error })
              }
              if (error?.unknown !== true && error?.permanent !== true && !webhookHeadersReceived) {
                if (stopping.signal.aborted) {
                  throw Object.assign(new Error('DingTalk connection stopped while delivery was in flight'), { unknown: true, cause: error })
                }
                if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
                  throw Object.assign(new Error('DingTalk did not answer the send in time'), { unknown: true, cause: error })
                }
                if (!isPreConnectError(error)) {
                  throw Object.assign(new Error('DingTalk connection broke before answering the send'), { unknown: true, cause: error })
                }
              }
              throw error
            }
            const { response, parsed } = webhookResult
            if (response.status === 404 || response.status === 410) {
              if (sessionWebhooks.get(chat.key) === hook) sessionWebhooks.delete(chat.key)
              env.log?.warn?.('ds-bot im: dingtalk session webhook answered %s, falling back to the robot API', response.status)
            } else if (!response.ok) {
              const json = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}
              const error = new Error(String(json.errmsg ?? json.message ?? `DingTalk answered ${response.status}`))
              error.status = response.status
              error.permanent = response.status >= 400 && response.status < 500 && response.status !== 429
              if (!error.permanent) {
                const retryAfter = parseRetryAfter(response.headers)
                if (retryAfter !== undefined) error.retryAfter = retryAfter
              }
              throw error
            } else {
              if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
                throw Object.assign(new Error(`DingTalk returned an invalid JSON response (HTTP ${response.status})`), { unknown: true })
              }
              const body = parsed.value
              const rawCode = body.errcode
              const errcode = rawCode === undefined
                ? 0
                : (typeof rawCode === 'number' || (typeof rawCode === 'string' && rawCode.trim() !== ''))
                  ? Number(rawCode)
                  : Number.NaN
              if (!Number.isFinite(errcode)) {
                throw Object.assign(new Error(`DingTalk returned an unreadable session webhook errcode (${String(rawCode)})`), { unknown: true })
              }
              if (errcode !== 0) {
                // Only a definitive dead-session verdict evicts the webhook and
                // falls through to OpenAPI: DingTalk answered 200 and refused, so
                // nothing was delivered and the fallback cannot double-send. A
                // network error or timeout never reaches this branch — the send
                // may have landed, so it fails retryable/unknown instead of
                // retrying through a second path.
                if (errcode === SESSION_WEBHOOK_DEAD_ERRCODE) {
                  // Evict only the entry this send used, by identity: a fresher
                  // webhook committed by a newer frame while this request flew
                  // stays — even when the platform reissued the very same URL.
                  if (sessionWebhooks.get(chat.key) === hook) sessionWebhooks.delete(chat.key)
                  env.log?.warn?.('ds-bot im: dingtalk session webhook is dead (%s), falling back to the robot API', String(body.errmsg ?? body.errcode))
                } else {
                  const transient = TRANSIENT_WEBHOOK_ERRCODES.has(errcode)
                  const error = new Error(String(body.errmsg ?? `DingTalk refused the reply (${body.errcode})`))
                  error.errcode = errcode
                  error.permanent = !transient
                  if (transient) {
                    const retryAfter = parseRetryAfter(response.headers)
                    if (retryAfter !== undefined) error.retryAfter = retryAfter
                  }
                  throw error
                }
              } else {
                messageId = String(body.processQueryKey ?? messageId ?? '')
                count += 1
                if (typeof message === 'object' && message !== null) {
                  delivered.set(message, { chatKey: chat.key, text, count, messageId })
                }
                continue
              }
            }
          }
          if (chat.kind === 'direct') {
            const answer = await authedRobot('/v1.0/robot/oToMessages/batchSend', {
              robotCode: clientId, userIds: [chat.key],
              msgKey: 'sampleMarkdown', msgParam: JSON.stringify({ title, text: chunk }),
            }, { delivery: true })
            checkBatchSendResult(answer)
            messageId = String(answer?.processQueryKey ?? messageId ?? '')
          } else {
            const answer = await authedRobot('/v1.0/robot/groupMessages/send', {
              robotCode: clientId, openConversationId: chat.key,
              msgKey: 'sampleMarkdown', msgParam: JSON.stringify({ title, text: chunk }),
            }, { delivery: true })
            messageId = String(answer?.processQueryKey ?? messageId ?? '')
          }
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
    }

    const downloadCodeBytes = async (downloadCode, limit, robotCode = clientId) => {
      const sig = mediaSignal(stopping.signal)
      const answer = await authedRobot('/v1.0/robot/messageFiles/download', {
        downloadCode: String(downloadCode),
        robotCode: String(robotCode || clientId),
      }, { signal: sig })
      const url = String(answer?.downloadUrl ?? '').trim()
      if (url === '') return undefined
      const fetched = await fetchTrustedMedia(url, {
        fetch: env.fetch,
        signal: sig,
        isTrusted: candidate => isTrustedDingTalkMediaUrl(candidate, env),
      })
      if (fetched.rejected !== undefined) {
        env.log?.warn?.('ds-bot im: dingtalk attachment from untrusted URL (%s), skipped', fetched.rejected)
        return undefined
      }
      const { response } = fetched
      if (!response.ok) {
        await discardBody(response)
        env.log?.warn?.('ds-bot im: dingtalk attachment download answered %s', response.status)
        return undefined
      }
      const got = await readCappedBytes(response, limit, sig)
      if (got.overLimit) {
        env.log?.warn?.('ds-bot im: dingtalk attachment over %d byte cap, skipped', limit)
        return undefined
      }
      return got.bytes === undefined || got.bytes.length === 0 ? undefined : { bytes: got.bytes }
    }

    const onCallback = async (headers, raw) => {
      let data
      try { data = JSON.parse(raw) } catch {
        ack(headers, { ok: true })
        return
      }
      if (data === null || typeof data !== 'object') {
        ack(headers, { ok: true })
        return
      }
      if (data.text === undefined && !['text', 'richText', 'picture', 'file', 'audio', 'video'].includes(data.msgtype)) {
        ack(headers, { ok: true })
        return
      }
      const direct = data.conversationType === '1'
      const mentioned = direct ? false : data.isInAtList === true
      const key = String(direct ? data.senderStaffId ?? data.senderId ?? '' : data.conversationId ?? '')
      const sender = String(data.senderStaffId ?? data.senderId ?? '')
      const robotCode = String(data.robotCode || clientId)
      // ACK promptly before downloading media so DingTalk does not redeliver the frame.
      ack(headers, { ok: true })
      const task = async () => {
        if (stopped) return
        if (key !== '' && data.sessionWebhook !== undefined && String(data.sessionWebhook).trim() !== '') {
          const trustedWebhook = isTrustedDingTalkWebhookUrl(data.sessionWebhook, env)
          if (trustedWebhook === undefined) {
            env.log?.warn?.('ds-bot im: dingtalk callback carried untrusted sessionWebhook, ignored')
          } else {
            const now = Date.now()
            for (const [k, entry] of sessionWebhooks) {
              if (entry.until <= now) sessionWebhooks.delete(k)
            }
            sessionWebhooks.delete(key)
            sessionWebhooks.set(key, {
              url: trustedWebhook.href,
              until: sessionWebhookExpiry(data.sessionWebhookExpiredTime) ?? now + SESSION_WEBHOOK_FALLBACK_MS,
            })
            while (sessionWebhooks.size > SESSION_WEBHOOKS_MAX) sessionWebhooks.delete(sessionWebhooks.keys().next().value)
          }
        }
        const texts = []
        if (typeof data.text?.content === 'string' && data.text.content.trim() !== '') texts.push(data.text.content.trim())
        const content = typeof data.content === 'string'
          ? (() => { try { return JSON.parse(data.content) } catch { return {} } })()
          : (data.content ?? {})
        const pictureCodes = []
        const fileEntries = []
        const msgId = String(data.msgId ?? '').trim()
        if (data.msgtype === 'picture') {
          const code = content?.downloadCode ?? content?.pictureDownloadCode
          if (code) pictureCodes.push(String(code))
        } else if (data.msgtype === 'file') {
          const code = content?.downloadCode
          if (code) fileEntries.push({ code: String(code), name: String(content?.fileName ?? 'file') })
        } else if (data.msgtype === 'audio') {
          const recognition = typeof content?.recognition === 'string' ? content.recognition.trim() : ''
          if (recognition !== '') {
            texts.push(recognition)
          } else if (content?.downloadCode) {
            fileEntries.push({
              code: String(content.downloadCode),
              name: String(content?.fileName || (msgId ? `audio-${msgId}.amr` : 'audio.amr')),
            })
          }
        } else if (data.msgtype === 'video') {
          if (content?.downloadCode) {
            fileEntries.push({
              code: String(content.downloadCode),
              name: String(content?.fileName || (msgId ? `video-${msgId}.mp4` : 'video.mp4')),
            })
          }
        } else if (data.msgtype === 'richText' && Array.isArray(content?.richText)) {
          for (const part of content.richText) {
            if (!part || typeof part !== 'object') continue
            if (typeof part.text === 'string' && part.text.trim() !== '') texts.push(part.text.trim())
            const code = part.downloadCode ?? part.pictureDownloadCode
            if (code && (part.type === 'picture' || part.pictureDownloadCode !== undefined)) pictureCodes.push(String(code))
            else if (code && part.type === 'file') fileEntries.push({ code: String(code), name: String(part.fileName ?? 'file') })
          }
        }
        const images = []
        const files = []
        if (direct || mentioned) {
          for (const code of pictureCodes) {
            if (stopped) return
            try {
              const got = await downloadCodeBytes(code, IMAGE_LIMIT, robotCode)
              if (stopped) return
              if (got !== undefined) {
                const mediaType = detectImageMediaType(got.bytes)
                if (mediaType !== undefined) images.push({ mediaType, data: got.bytes.toString('base64') })
                else files.push({ name: 'image', data: got.bytes })
              }
            } catch (error) {
              if (!stopped) env.log?.warn?.('ds-bot im: dingtalk image download failed: %s', error?.message ?? error)
            }
          }
          for (const item of fileEntries) {
            if (stopped) return
            try {
              const got = await downloadCodeBytes(item.code, FILE_LIMIT, robotCode)
              if (stopped) return
              if (got !== undefined) files.push({ name: item.name, data: got.bytes })
            } catch (error) {
              if (!stopped) env.log?.warn?.('ds-bot im: dingtalk file download failed: %s', error?.message ?? error)
            }
          }
        }
        await handlers.onMessage({
          chat: { key, kind: direct ? 'direct' : 'group', title: direct ? '' : String(data.conversationTitle ?? '').trim() },
          sender: { id: sender, name: String(data.senderNick ?? sender) },
          text: texts.join('\n').trim(), images, files,
          mentioned, messageId: String(data.msgId ?? ''),
        })
      }
      await (key === '' ? task() : inOrder(key, task))
    }

    const clearSocketTimers = () => {
      clearTimeout(connectTimer)
      clearTimeout(idleTimer)
      connectTimer = idleTimer = undefined
    }
    let openFailures = 0
    const retry = (gen, error) => {
      if (stopped || generation !== gen) return
      generation += 1
      clearSocketTimers()
      const previous = socket
      socket = undefined
      closeOrTerminate(previous, 4001, 'reconnect')
      handlers.onStatus({ state: 'retrying', error })
      clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => { if (!stopped) void open() }, retryDelay(openFailures))
      reconnectTimer.unref?.()
      openFailures += 1
    }
    const open = async () => {
      if (stopped) return
      const gen = ++generation
      let url
      try {
        url = await fetchWithDeadline(env.fetch, `${gatewayBase(env)}/v1.0/gateway/connections/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            clientId, clientSecret: String(fields.clientSecret ?? '').trim(),
            ua: 'ds-bot',
            subscriptions: [{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }],
          }),
          signal: stopping.signal,
        }, async (response, signal) => {
          if (!response.ok && !(response.status >= 500 || response.status === 429)) {
            await discardBody(response)
            throw Object.assign(new Error(`DingTalk answered ${response.status}`), { permanent: true })
          }
          const parsed = await readJson(response, { allowInvalid: true, signal })
          if (response.ok && !parsed.ok) {
            throw new Error(`DingTalk returned an invalid JSON response (HTTP ${response.status})`)
          }
          const body = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}
          if (body.endpoint === undefined) {
            const error = new Error(String(body.message ?? body.error ?? 'DingTalk refused the connection'))
            // A 200 that names no endpoint is the platform refusing the app.
            error.permanent = response.ok
            throw error
          }
          return `${body.endpoint}?ticket=${body.ticket}`
        }, fetchTimeoutOf(env))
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
      try {
        // `ws` loads lazily, so the constructor is asynchronous in shape even
        // though it stays synchronous for a test's own class.
        const Socket = await socketClass(env)
        if (stopped || generation !== gen) return
        next = new Socket(url)
        socket = next
        boundPeerClose(next)
      } catch (error) {
        retry(gen, `DingTalk could not open a socket: ${error?.message ?? error}`)
        return
      }
      const current = () => !stopped && generation === gen && socket === next
      const touch = () => {
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => retry(gen, 'DingTalk received no frames for 10 minutes'), IDLE_TIMEOUT)
        idleTimer.unref?.()
      }
      next.addEventListener('message', (event) => {
        if (!current()) return
        touch()
        let packet
        try { packet = JSON.parse(String(event.data)) } catch { return }
        const headers = packet.headers ?? {}
        if (packet.type === 'SYSTEM') {
          const disconnect = headers.topic === 'disconnect'
          if (disconnect || String(packet.data ?? '').includes('ping') || headers.eventType === 'ping' || headers.topic === 'ping') {
            sendFrame({ code: 200, headers, message: 'OK', data: packet.data })
          }
          if (disconnect) retry(gen, 'DingTalk requested a reconnect')
          return
        }
        if (packet.type === 'CALLBACK' || packet.type === 'EVENT') {
          void onCallback(headers, String(packet.data ?? '{}')).catch(error => env.log?.warn?.('ds-bot im: dingtalk message failed: %s', error?.message ?? error))
        }
      })
      next.addEventListener('open', () => {
        if (!current()) return
        clearTimeout(connectTimer)
        openFailures = 0
        touch()
        handlers.onStatus({ state: 'ready' })
      })
      next.addEventListener('close', () => retry(gen, 'DingTalk socket closed'))
      next.addEventListener('error', () => retry(gen, 'DingTalk socket error'))
      connectTimer = setTimeout(() => retry(gen, 'DingTalk socket opening timed out'), SOCKET_TIMEOUT)
      connectTimer.unref?.()
    }

    handlers.onStatus({ state: 'connecting' })
    // The access token is fetched until it arrives: a connection started before the
    // network is up must connect once it is (#1119).
    void (async () => {
      let attempt = 0
      while (!stopped) {
        try {
          const got = await appToken(fields, env, stopping.signal)
          token = got.accessToken
          tokenExpiresAt = got.expiresAt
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

    const uploadDingTalkMedia = async (type, bytes, name, mediaType, label) => {
      const uploadTimeoutMs = fetchTimeoutOf(env, 30_000)
      const attempt = async (accessToken) => {
        const form = new FormData()
        form.append('media', new Blob([bytes], { type: mediaType }), name)
        const { response: upResp, parsed } = await fetchWithDeadline(
          env.fetch,
          `${oapiBase(env)}/media/upload?access_token=${encodeURIComponent(accessToken)}&type=${encodeURIComponent(type)}`,
          {
            method: 'POST',
            body: form,
            signal: stopping.signal,
          },
          async (response, signal) => {
            let parsedBody
            try {
              parsedBody = await readJson(response, { allowInvalid: true, signal })
            } catch (error) {
              if (!response.ok) {
                const failure = new Error(`DingTalk ${label} upload answered ${response.status}`)
                failure.status = response.status
                failure.permanent = response.status >= 400 && response.status < 500 && response.status !== 429 && response.status !== 401
                if (!failure.permanent) {
                  const retryAfter = parseRetryAfter(response.headers)
                  if (retryAfter !== undefined) failure.retryAfter = retryAfter
                }
                failure.cause = error
                throw failure
              }
              throw error
            }
            return { response, parsed: parsedBody }
          },
          uploadTimeoutMs,
        )
        if (upResp.ok && !parsed.ok) {
          throw new Error(`DingTalk returned an invalid JSON upload response (HTTP ${upResp.status})`)
        }
        const upJson = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}
        const errcode = upJson.errcode !== undefined ? Number(upJson.errcode) : 0
        const mediaId = String(upJson?.media_id ?? '')
        if (!upResp.ok || errcode !== 0 || mediaId === '') {
          const error = new Error(String(upJson.errmsg ?? `DingTalk ${label} upload answered ${upResp.status}`))
          error.status = upResp.status
          if (upJson.errcode !== undefined) error.code = errcode
          if (!upResp.ok) {
            error.permanent = upResp.status >= 400 && upResp.status < 500 && upResp.status !== 429 && upResp.status !== 401
          } else {
            error.permanent = errcode !== 0 ? !TRANSIENT_UPLOAD_ERRCODES.has(errcode) : true
          }
          if (!error.permanent) {
            const retryAfter = parseRetryAfter(upResp.headers)
            if (retryAfter !== undefined) error.retryAfter = retryAfter
          }
          throw error
        }
        return mediaId
      }
      const current = await ensureToken()
      if (stopped || stopping.signal.aborted) throw interruptedByStopError()
      try {
        return await attempt(current)
      } catch (error) {
        const tokenExpired = error?.status === 401 || TOKEN_EXPIRED_UPLOAD_ERRCODES.has(Number(error?.code))
        if (!tokenExpired || stopped || stopping.signal.aborted) throw error
        const fresh = await ensureToken({ force: true, failedToken: current })
        if (stopped || stopping.signal.aborted) throw interruptedByStopError()
        return await attempt(fresh)
      }
    }

    const sendRobotMessage = async (chat, msgKey, msgParam) => {
      if (chat.kind === 'direct') {
        const answer = await authedRobot('/v1.0/robot/oToMessages/batchSend', {
          robotCode: clientId, userIds: [chat.key], msgKey, msgParam,
        }, { delivery: true })
        checkBatchSendResult(answer)
        return { messageId: String(answer?.processQueryKey ?? '') }
      }
      const answer = await authedRobot('/v1.0/robot/groupMessages/send', {
        robotCode: clientId, openConversationId: chat.key, msgKey, msgParam,
      }, { delivery: true })
      return { messageId: String(answer?.processQueryKey ?? '') }
    }

    return {
      send: async (chat, message) => markdown(chat, message),
      sendImage: async (chat, image) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const bytes = Buffer.isBuffer(image?.data) ? image.data : Buffer.from(image?.data ?? [])
        if (bytes.byteLength === 0) throw Object.assign(new Error('Empty image'), { permanent: true })
        // DingTalk POST /media/upload?type=image supports up to 20 MB per official docs.
        if (bytes.byteLength > IMAGE_MAX_BYTES) throw Object.assign(new Error('Image too large for DingTalk'), { permanent: true })
        try {
          const mediaId = await uploadDingTalkMedia('image', bytes, image.name || 'image.png', image.mediaType || 'image/png', 'image')
          return await sendRobotMessage(chat, 'sampleImageMsg', JSON.stringify({ photoURL: mediaId }))
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      sendFile: async (chat, file) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const bytes = Buffer.isBuffer(file?.data) ? file.data : Buffer.from(file?.data ?? [])
        if (bytes.byteLength === 0) throw Object.assign(new Error('Empty file'), { permanent: true })
        if (bytes.byteLength > FILE_MAX_BYTES) throw Object.assign(new Error('File too large for DingTalk'), { permanent: true })
        try {
          const rawName = file.name || 'file'
          const ext = fileExtension(rawName).toLowerCase()
          let uploadBytes = bytes
          let fileName = rawName
          let fileType = ext
          let mediaType = file.mediaType || 'application/octet-stream'
          if (!DINGTALK_SAMPLE_FILE_TYPES.has(ext)) {
            const wrapped = wrapStoredZip(rawName, bytes)
            if (wrapped.bytes.byteLength > FILE_MAX_BYTES) {
              throw Object.assign(new Error('File too large for DingTalk'), { permanent: true })
            }
            uploadBytes = wrapped.bytes
            fileName = `${wrapped.entryName}.zip`
            fileType = 'zip'
            mediaType = 'application/zip'
          }
          const mediaId = await uploadDingTalkMedia('file', uploadBytes, fileName, mediaType, 'file')
          return await sendRobotMessage(chat, 'sampleFile', JSON.stringify({ mediaId, fileName, fileType }))
        } catch (error) {
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.unknown !== true) throw interruptedByStopError()
          throw error
        }
      },
      stop: () => {
        stopped = true
        stopping.abort()
        generation += 1
        clearTimeout(reconnectTimer)
        clearSocketTimers()
        sessionWebhooks.clear()
        const previous = socket
        socket = undefined
        closeOrTerminate(previous, 1000, 'stop')
      },
    }
  },
}

// The app-level access token for OpenAPI sends (oapi gettoken, cached until
// it expires).
async function appToken(fields, env, signal) {
  const url = `${oapiBase(env)}/gettoken?appkey=${encodeURIComponent(String(fields.clientId ?? '').trim())}&appsecret=${encodeURIComponent(String(fields.clientSecret ?? '').trim())}`
  return await fetchWithDeadline(env.fetch, url, signal !== undefined ? { signal } : {}, async (response, deadlineSignal) => {
    const parsed = await readJson(response, { allowInvalid: true, signal: deadlineSignal })
    if (response.ok && !parsed.ok) {
      throw new Error(`DingTalk returned an invalid JSON token response (HTTP ${response.status})`)
    }
    const body = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}
    if (body.errcode !== 0 || body.access_token === undefined) {
      const error = new Error(String(body.errmsg ?? 'DingTalk refused these credentials'))
      const errcode = Number(body.errcode)
      // A 5xx, 429, or gateway busy/rate-limit errcode (-1 / 429) is transient, not bad credentials.
      const transient = response.status >= 500 || response.status === 429 || errcode === -1 || errcode === 429
      error.permanent = !transient
      if (transient) {
        const retryAfter = parseRetryAfter(response.headers)
        if (retryAfter !== undefined) error.retryAfter = retryAfter
      }
      throw error
    }
    const rawTtl = Number(body.expires_in ?? 7200)
    const ttl = Number.isFinite(rawTtl) ? rawTtl : 7200
    return { accessToken: body.access_token, expiresAt: Date.now() + Math.max(60, ttl - 300) * 1000 }
  }, fetchTimeoutOf(env))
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

async function robot(env, token, clientId, path, body, { signal, delivery = false } = {}) {
  if (signal?.aborted === true) throw new Error('DingTalk connection stopped before delivery')
  if (token === undefined) throw Object.assign(new Error('DingTalk has no access token yet'), { permanent: false })
  let headersReceived = false
  try {
    return await fetchWithDeadline(env.fetch, `${gatewayBase(env)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
      body: JSON.stringify(body),
      ...(signal !== undefined ? { signal } : {}),
    }, async (response, deadlineSignal) => {
      headersReceived = true
      if (response.status === 204) {
        await discardBody(response)
        return {}
      }
      let parsed
      try {
        parsed = await readJson(response, { allowInvalid: true, signal: deadlineSignal })
      } catch (error) {
        if (!response.ok) {
          const failure = new Error(`DingTalk answered ${response.status}`)
          failure.status = response.status
          failure.permanent = response.status >= 400 && response.status < 500 && response.status !== 429 && response.status !== 401
          if (!failure.permanent) {
            const retryAfter = parseRetryAfter(response.headers)
            if (retryAfter !== undefined) failure.retryAfter = retryAfter
          }
          failure.cause = error
          throw failure
        }
        if (delivery) {
          throw Object.assign(new Error('DingTalk accepted the send but did not finish the response body'), { unknown: true, cause: error })
        }
        throw error
      }
      if (!response.ok) {
        const json = parsed.value && typeof parsed.value === 'object' ? parsed.value : {}
        const error = new Error(String(json.message ?? json.errmsg ?? `DingTalk answered ${response.status}`))
        error.status = response.status
        if (json.code !== undefined || json.errcode !== undefined) error.code = json.code ?? json.errcode
        const authErr = isDingTalkAuthError(error)
        error.permanent = !authErr && response.status >= 400 && response.status < 500 && response.status !== 429
        if (!error.permanent) {
          const retryAfter = parseRetryAfter(response.headers)
          if (retryAfter !== undefined) error.retryAfter = retryAfter
        }
        throw error
      }
      if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        const error = new Error(`DingTalk returned an invalid JSON response (HTTP ${response.status})`)
        if (delivery) error.unknown = true
        throw error
      }
      return parsed.value
    }, fetchTimeoutOf(env))
  } catch (error) {
    if (delivery === true && error?.unknown !== true && error?.permanent !== true && !headersReceived) {
      if (signal?.aborted === true) {
        throw Object.assign(new Error('DingTalk connection stopped while delivery was in flight'), { unknown: true, cause: error })
      }
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw Object.assign(new Error('DingTalk did not answer the send in time'), { unknown: true, cause: error })
      }
      if (!isPreConnectError(error)) {
        throw Object.assign(new Error('DingTalk connection broke before answering the send'), { unknown: true, cause: error })
      }
    }
    throw error
  }
}

// The callback can carry sessionWebhookExpiredTime, the platform's own deadline
// for the webhook. Observed frames send it in epoch milliseconds, but the SDKs
// disagree on units, so a value small enough to be seconds (before the era
// where the two readings overlap) is scaled up instead of trusted blindly. A
// deadline already in the past is honored too: the platform just declared this
// webhook dead, so it must not be trusted for the fallback window.
function sessionWebhookExpiry(value) {
  const expiry = Number(value)
  if (!Number.isFinite(expiry) || expiry <= 0) return undefined
  return expiry < 1e11 ? expiry * 1000 : expiry
}
