// Telegram Bot API adapter: getUpdates long polling in, sendMessage out. Parts of the
// protocol mapping follow dsh-im (MIT, © 2026 xmanrui — see NOTICE).
import { chunkTelegram, hasVisibleTelegramText, telegramGraphemes, telegramGraphemeEnds, telegramHtmlText, telegramPrefixEnd, toPlain, unescapeTelegramHtml } from '../format.js'
import { detectImageMediaType, discardBody, fetchTimeoutOf, fetchWithDeadline, FILE_LIMIT, IMAGE_LIMIT, isPreConnectError, readCappedBytes, readJson, sanitizeFilename } from './media.js'
import { MAX_TIMER_MS, parseRetryAfter, parseRetryAfterMs, retryDelay, retryWait } from './retry.js'

const CLOUD_API = 'https://api.telegram.org'
const TEXT_LIMIT = 4096
const POLL_TIMEOUT = 50
// Cloud Bot API `getFile` rejects files larger than 20 MiB.
const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024
const TELEGRAM_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const TELEGRAM_FILE_MAX_BYTES = 50 * 1024 * 1024
const UPDATES = ['message', 'callback_query']
const DELIVERY_METHODS = new Set(['sendMessage', 'sendPhoto', 'sendAnimation', 'sendDocument'])
const CALLBACK_ACK_TIMEOUT_MS = 5_000

// Retried multi-chunk sends must not repeat chunks already posted: the core
// retries the same message object, so delivered chunks are tracked here and
// retries resume at the first chunk that did not complete.
const delivered = new WeakMap()

const reason = (error) => {
  const text = [error, error?.cause].map(part => String(part?.message ?? part ?? '')).filter(Boolean).join(': ')
  return text.slice(0, 300) || 'error'
}

const nameOf = (from) => {
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(' ').trim()
  return from?.username ? `@${from.username}` : (name || String(from?.id ?? ''))
}

const encodeChatKey = (chatId, message) => (
  message?.is_topic_message === true && typeof message.message_thread_id === 'number' && Number.isSafeInteger(message.message_thread_id)
    ? `${chatId}:${message.message_thread_id}`
    : String(chatId)
)

const parseChatKey = (key) => {
  const raw = String(key ?? '')
  const sep = raw.indexOf(':')
  if (sep === -1) return { chatId: raw, threadId: undefined }
  const chatId = raw.slice(0, sep)
  const threadRaw = raw.slice(sep + 1)
  if (!/^\d+$/.test(threadRaw)) return { chatId: raw, threadId: undefined }
  const threadId = Number(threadRaw)
  return Number.isSafeInteger(threadId) ? { chatId, threadId } : { chatId: raw, threadId: undefined }
}

const telegramRetryAfter = (body, headers) => {
  const fromBodyMs = parseRetryAfterMs(body?.parameters?.retry_after, { allowZero: true, maxMs: MAX_TIMER_MS })
  if (fromBodyMs !== undefined) return fromBodyMs / 1000
  return parseRetryAfter(headers, { allowZero: true, ceil: false, clampPast: false, maxSeconds: Math.floor(MAX_TIMER_MS / 1000) })
}

const telegramError = (body, response) => {
  const code = Number(body?.error_code)
  const status = Number.isFinite(code) && code > 0 ? code : response.status
  const error = new Error(String(body?.description ?? `Telegram answered ${response.status}`))
  error.status = status
  error.permanent = status >= 400 && status < 500 && status !== 429
  if (!error.permanent) {
    const retryAfter = telegramRetryAfter(body, response.headers)
    if (retryAfter !== undefined) error.retryAfter = retryAfter
  }
  return error
}

const realReplyOf = (message) => {
  const reply = message?.reply_to_message
  if (reply === null || typeof reply !== 'object') return undefined
  if (reply.forum_topic_created !== undefined) return undefined
  return reply
}

const isNotModified = error => error?.status === 400 && /message is not modified/i.test(String(error?.message ?? ''))

export default {
  id: 'telegram',
  quote: true,
  imageMaxBytes: TELEGRAM_IMAGE_MAX_BYTES,
  fileMaxBytes: TELEGRAM_FILE_MAX_BYTES,

  async check(fields, env) {
    const token = String(fields.token ?? '').trim()
    if (token === '') throw new Error('Paste the bot token first')
    const me = await callApi(env, token, 'getMe', {})
    if (typeof me?.id !== 'number' || typeof me.username !== 'string') throw new Error('Telegram did not say who this token belongs to')
    return { account: { id: String(me.id), name: `@${me.username}` } }
  },

  connect(fields, env, handlers) {
    const token = String(fields.token ?? '').trim()
    const api = apiBase(env)
    const isCloudApi = api === CLOUD_API
    const base = `${api}/bot${token}`
    const fileBase = `${api}/file/bot${token}`
    let stopped = false
    const stopping = new AbortController()
    // Every call in flight keeps its own controller, so stop() ends them all —
    // a long poll must not outlive the adapter by ~65 s and collide with the
    // restarted one (Telegram answers 409).
    const inFlight = new Set()
    let selfName = ''
    const defaultTimeoutMs = fetchTimeoutOf(env, 30_000)
    const conflictWindowMs = Number(env.config?.conflictTimeoutMs) > 0
      ? Number(env.config.conflictTimeoutMs)
      : (POLL_TIMEOUT + 15) * 1000

    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })
    const interruptedByStopError = () => new Error('Telegram connection stopped before delivery')

    const call = async (method, params, { download = false, timeout = defaultTimeoutMs, limit = FILE_LIMIT } = {}) => {
      const delivery = !download && DELIVERY_METHODS.has(method)
      if (stopped || stopping.signal.aborted) {
        throw delivery ? interruptedByStopError() : stoppedError()
      }
      // Track background/poll/idempotent calls in `inFlight` so stop() aborts
      // long polls (preventing 409 collisions) and reads promptly. Non-idempotent
      // delivery POSTs finish on their normal deadline so stop() never aborts a
      // send mid-flight and replays a duplicate on the restarted connection.
      const abort = delivery ? undefined : new AbortController()
      if (abort !== undefined) {
        inFlight.add(abort)
        if (stopped) abort.abort(stoppedError())
      }
      const url = download ? `${fileBase}/${method}` : `${base}/${method}`
      const init = download
        ? { signal: abort.signal }
        : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
          ...(abort !== undefined ? { signal: abort.signal } : {}),
        }
      let headersReceived = false
      try {
        return await fetchWithDeadline(env.fetch, url, init, async (response, signal) => {
          headersReceived = true
          if (download) {
            if (!response.ok) {
              await discardBody(response)
              // 429 (and any 5xx/network failure further down) can succeed on a
              // retry: only a genuine client error is permanent. Marking 429
              // permanent stripped the attachment and advanced the offset past
              // a message that a retry would have delivered whole.
              throw telegramError({}, response)
            }
            const got = await readCappedBytes(response, limit, signal)
            if (got.overLimit || got.bytes === undefined) {
              throw Object.assign(new Error(`exceeds ${Math.round(limit / (1024 * 1024))} MB download limit`), { permanent: true })
            }
            return got.bytes
          }
          let jsonOk = false
          let body
          const bodySignal = delivery && !response.ok ? AbortSignal.any([signal, stopping.signal]) : signal
          try {
            ({ ok: jsonOk, value: body } = await readJson(response, { allowInvalid: true, signal: bodySignal }))
          } catch (error) {
            if (!response.ok) {
              const failure = telegramError({}, response)
              failure.cause = error
              throw failure
            }
            if (delivery) {
              throw Object.assign(new Error('Telegram did not finish answering in time'), { unknown: true, cause: error })
            }
            if (stopped) throw stoppedError()
            throw error
          }
          if (response.ok && (!jsonOk || body === null || typeof body !== 'object' || Array.isArray(body)) && delivery) {
            throw Object.assign(new Error('Telegram returned an unreadable delivery response'), { unknown: true })
          }
          if (!response.ok || !body?.ok) throw telegramError(body, response)
          return body.result
        }, timeout)
      } catch (error) {
        if (error?.unknown === true || error?.permanent === true || error?.status !== undefined) throw error
        if (!delivery && stopped) throw stoppedError()
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
          if (delivery) {
            throw Object.assign(new Error('Telegram did not answer in time'), { unknown: true, cause: error })
          }
          throw Object.assign(new Error('Telegram did not answer in time'), { cause: error })
        }
        if (delivery && !headersReceived && !isPreConnectError(error)) {
          throw Object.assign(new Error('Telegram connection broke before answering the send'), { unknown: true, cause: error })
        }
        throw error
      } finally {
        if (abort !== undefined) inFlight.delete(abort)
      }
    }

    const getMe = async () => {
      const me = await call('getMe', {})
      selfName = me.username ? `@${me.username}` : ''
      return me
    }

    const strip = (text) => {
      if (selfName === '') return text
      const selfLower = selfName.toLowerCase()
      const field = /(?:^|\n)\d+:/.exec(text)?.index ?? text.length
      const header = text.slice(0, field).replace(/(?<![\w.@])@\w+(?![\w.-])/g, mention => (mention.toLowerCase() === selfLower ? '' : mention))
      return header.trimStart() + text.slice(field)
    }

    const fetchMedia = async (item, kind) => {
      const label = item.file_name ? `${kind} "${item.file_name}"` : kind
      const sizeNote = typeof item.file_size === 'number' && item.file_size > 0
        ? ` (${(item.file_size / (1024 * 1024)).toFixed(1)} MB)`
        : ''
      if (isCloudApi && typeof item.file_size === 'number' && item.file_size > TELEGRAM_MAX_FILE_BYTES) {
        env.log?.warn?.('ds-bot im: telegram %s not fetched: file is too big (%s bytes)', kind, item.file_size)
        return { note: `[Telegram ${label}${sizeNote} could not be downloaded: exceeds Telegram Bot API 20 MB download limit. Tell the user.]` }
      }
      try {
        const file = await call('getFile', { file_id: item.file_id })
        // A successful getFile without the optional file_path is not a
        // transient failure: Telegram documented the field as absent when the
        // file cannot be downloaded, so retrying the identical call can never
        // produce it. Degrading to the user-facing note here keeps the
        // message's text flowing instead of wedging every later update behind
        // an attachment that will never arrive.
        if (!file?.file_path) throw Object.assign(new Error('Telegram did not return a file path'), { permanent: true })
        const data = await call(file.file_path, {}, { download: true, timeout: 60_000, limit: kind === 'photo' ? IMAGE_LIMIT : FILE_LIMIT })
        return { file, data }
      } catch (error) {
        if (error?.stopped || stopped) throw error
        // A download that can succeed on a second try — a network drop, a
        // timeout, a rate limit or a server-side 5xx — must fail the whole
        // update so the batch loop holds the offset and the message is retried
        // complete. Only genuine permanent failures (4xx, oversize) degrade to
        // the user-facing note.
        const permanent = error?.permanent === true
          || (typeof error?.status === 'number' && error.status >= 400 && error.status < 500 && error.status !== 429)
        if (!permanent) throw error
        const why = reason(error)
        env.log?.warn?.('ds-bot im: telegram %s not fetched: %s', kind, why)
        const detail = /file is too big/i.test(why)
          ? 'exceeds Telegram Bot API 20 MB download limit'
          : why
        return { note: `[Telegram ${label}${sizeNote} could not be downloaded: ${detail}. Tell the user.]` }
      }
    }

    const photoArea = item => (Number(item?.width) || 0) * (Number(item?.height) || 0)
    const photoBytes = item => (typeof item?.file_size === 'number' && item.file_size > 0 ? item.file_size : 0)
    const isBetterPhoto = (candidate, current) => {
      const candArea = photoArea(candidate)
      const currArea = photoArea(current)
      if (candArea !== currArea) return candArea > currArea
      return photoBytes(candidate) >= photoBytes(current)
    }

    const fileBlocks = async (message) => {
      const images = []
      const files = []
      const notes = []
      const photoItems = Array.isArray(message.photo) ? message.photo.filter(item => item !== null && typeof item === 'object') : []
      // Prefer the largest pixel area, breaking ties by file_size and then the
      // later entry (Telegram orders photo sizes smallest→largest).
      const photo = photoItems.length > 0
        ? photoItems.reduce((a, b) => (isBetterPhoto(b, a) ? b : a))
        : undefined
      if (photo?.file_id !== undefined) {
        const got = await fetchMedia(photo, 'photo')
        if (got.data !== undefined) {
          const mediaType = detectImageMediaType(got.data)
          if (mediaType !== undefined) {
            images.push({ mediaType, data: Buffer.from(got.data).toString('base64') })
          } else {
            files.push({ name: sanitizeFilename(got.file?.file_path?.split('/').pop(), 'photo'), data: got.data })
          }
        } else if (got.note !== undefined) {
          notes.push(got.note)
        }
      }
      // Check animation before document: Telegram also sets document on animations for compatibility.
      const media = [
        ['video', message.video],
        ['animation', message.animation],
        ['video_note', message.video_note],
        ['document', message.document],
        ['voice', message.voice],
        ['audio', message.audio],
      ].find(([, item]) => item?.file_id !== undefined)
      if (media !== undefined) {
        const [kind, item] = media
        const got = await fetchMedia(item, kind)
        if (got.data !== undefined) {
          files.push({ name: sanitizeFilename(item.file_name ?? got.file?.file_path?.split('/').pop(), kind), data: got.data })
        } else if (got.note !== undefined) {
          notes.push(got.note)
        }
      }
      return { images, files, notes }
    }

    const onUpdate = async (update) => {
      if (update.message !== undefined) {
        // A null or non-object payload cannot even be identified: skip the
        // piecewise instead of throwing — one malformed frame must never wedge
        // every valid update behind it.
        if (update.message === null || typeof update.message !== 'object') {
          env.log?.warn?.('ds-bot im: telegram skipped a malformed message frame')
          return
        }
        const message = update.message
        const chat = (message.chat !== null && typeof message.chat === 'object') ? message.chat : {}
        if (chat.id === undefined || chat.id === null || String(chat.id) === '') {
          env.log?.warn?.('ds-bot im: telegram skipped a message frame missing chat.id')
          return
        }
        const kind = chat.type === 'private' ? 'direct' : 'group'
        const from = (message.from !== null && typeof message.from === 'object') ? message.from : {}
        const raw = String(message.text ?? message.caption ?? '')
        const entities = Array.isArray(message.entities)
          ? message.entities
          : (Array.isArray(message.caption_entities) ? message.caption_entities : [])
        const reply = realReplyOf(message)
        const selfLower = selfName.toLowerCase()
        const selfHandle = selfLower.startsWith('@') ? selfLower.slice(1) : selfLower
        const escapedHandle = selfHandle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const selfMentionRe = escapedHandle !== '' ? new RegExp(`(?<![\\w.@])@${escapedHandle}(?![\\w-]|\\.\\w)`, 'i') : undefined
        const selfCommandRe = escapedHandle !== '' ? new RegExp(`^/\\w+@${escapedHandle}(?![\\w-]|\\.\\w)`, 'i') : undefined
        const mentioned = kind === 'group' && (
          (selfMentionRe !== undefined && selfMentionRe.test(raw))
          || (selfLower !== '' && entities.some(entity => entity?.type === 'mention' && raw.slice(entity.offset, entity.offset + entity.length).toLowerCase() === selfLower))
          || (reply?.from?.is_bot === true && selfHandle !== '' && String(reply?.from?.username ?? '').toLowerCase() === selfHandle)
          || (selfCommandRe !== undefined && selfCommandRe.test(raw))
        )
        // The host drops a group message that does not address the Bot, so its
        // media is never fetched: a download that keeps failing would otherwise
        // hold the offset and stall every later update behind a message no one reads.
        const { images, files, notes } = kind === 'group' && !mentioned
          ? { images: [], files: [], notes: [] }
          : await fileBlocks(message)
        const body = kind === 'group' ? strip(raw) : raw
        const quote = reply !== undefined
          ? {
            ids: reply.message_id === undefined || reply.message_id === null ? [] : [String(reply.message_id)],
            text: String(message.quote?.text ?? reply.text ?? reply.caption ?? ''),
          }
          : undefined
        await handlers.onMessage({
          chat: { key: encodeChatKey(chat.id, message), kind, title: chat.title ?? nameOf(from) },
          sender: { id: String(from.id ?? ''), name: nameOf(from) },
          text: [body, ...notes].filter(Boolean).join('\n'),
          images,
          files,
          mentioned,
          messageId: message.message_id,
          ...(quote !== undefined ? { quote } : {}),
        })
        return
      }
      if (update.callback_query !== undefined) {
        if (update.callback_query === null || typeof update.callback_query !== 'object') {
          env.log?.warn?.('ds-bot im: telegram skipped a malformed callback frame')
          return
        }
        const query = update.callback_query
        const message = (query.message !== null && typeof query.message === 'object') ? query.message : {}
        const chat = (message.chat !== null && typeof message.chat === 'object') ? message.chat : {}
        if (chat.id === undefined || chat.id === null || String(chat.id) === '') {
          env.log?.warn?.('ds-bot im: telegram skipped a callback frame missing chat.id')
          return
        }
        const from = (query.from !== null && typeof query.from === 'object') ? query.from : {}
        await call('answerCallbackQuery', { callback_query_id: query.id }, { timeout: CALLBACK_ACK_TIMEOUT_MS }).catch(() => {})
        // Answering the callback was another network round trip: the adapter may
        // have been stopped while it was in flight, and delivering the action now
        // must not look like a failure (which would wedge this update's retry).
        if (stopped) throw stoppedError()
        await handlers.onAction({
          chat: { key: encodeChatKey(chat.id, message), kind: chat.type === 'private' ? 'direct' : 'group', title: chat.title ?? nameOf(from) },
          sender: { id: String(from.id ?? ''), name: nameOf(from) },
          data: String(query.data ?? ''),
          messageId: message.message_id,
          // The platform's own callback id: the host dedupes redelivered actions
          // by it and derives the card answer's idempotency request id from it.
          id: query.id === undefined || query.id === null ? undefined : String(query.id),
        })
      }
    }

    let attempt = 0
    let deliveryFailures = 0
    let ready = false
    let conflictSince
    // The first getMe is part of the poll loop: a network failure there is a retry,
    // not the end of the connection (#1119). A refused token stops instead.
    const poll = async () => {
      while (!stopped) {
        try {
          if (!ready) {
            const me = await getMe()
            ready = true
            attempt = 0
            handlers.onStatus({ state: 'ready', account: { id: String(me.id), name: selfName || String(me.id) } })
          }
          const updates = await call('getUpdates', { offset: env.runtime.get().offset ?? 0, timeout: POLL_TIMEOUT, allowed_updates: UPDATES }, { timeout: (POLL_TIMEOUT + 15) * 1000 })
          // A getupdates answer that is not an array of update objects is a
          // malformed transport frame, not an idle poll: nothing in it can be
          // trusted, so it is retried like a network failure rather than treated
          // as an empty batch.
          if (!Array.isArray(updates)) throw Object.assign(new Error('Telegram answered a malformed update list'), { malformed: true })
          conflictSince = undefined
          let batchComplete = true
          for (const update of updates) {
            if (stopped) return
            // A non-object frame cannot even be identified by update_id: skip it
            // so one malformed entry never wedges the whole batch. Any object
            // without a numeric update_id never moves the offset, so it cannot
            // be confirmed either — same treatment.
            if (update === null || typeof update !== 'object' || typeof update.update_id !== 'number' || !Number.isFinite(update.update_id)) {
              env.log?.warn?.('ds-bot im: telegram skipped a malformed update frame')
              continue
            }
            // Delivery errors are handled entirely inside this batch loop and
            // NEVER escape into the outer getUpdates transport error handler,
            // where error.permanent or a 409 status would fatally stop the whole
            // Telegram connection for what is a problem of one update.
            //
            // The offset moves only past an update that was delivered: a
            // retryable failure breaks out of the batch with the offset
            // unadvanced, and the next poll re-reads this update (and everything
            // behind it) after a bounded backoff. A delivery failure the host
            // marks permanent — one that can never succeed no matter how often
            // the identical update is retried, like a corrupt target session —
            // is logged and skipped past instead of head-of-line blocking every
            // later update forever. Updates the handler ignores (no message, no
            // callback) resolve like any other, so an unsupported update can
            // never block the queue either.
            try {
              await onUpdate(update)
            } catch (error) {
              if (error?.stopped === true || stopped) return
              if (error?.permanent === true) {
                env.log?.warn?.('ds-bot im: telegram update %s can never be delivered, skipping: %s', update.update_id, reason(error))
              } else {
                env.log?.warn?.('ds-bot im: telegram update failed, will retry: %s', reason(error))
                deliveryFailures += 1
                batchComplete = false
                const asked = Number(error?.retryAfter)
                const wait = Number.isFinite(asked) && asked >= 0 ? asked * 1000 : retryDelay(deliveryFailures - 1)
                await retryWait(wait, stopping.signal)
                if (stopped) return
                break
              }
            }
            if (stopped) return
            if (typeof update.update_id === 'number') env.runtime.set({ offset: update.update_id + 1 })
          }
          if (batchComplete) {
            // The failure counter resets only once a whole batch landed; a host
            // that keeps refusing backs off further with every retry instead of
            // re-polling in a tight loop.
            deliveryFailures = 0
            attempt = 0
            handlers.onStatus({ state: 'ready' })
          }
        } catch (error) {
          if (error.stopped || stopped) return
          if (error.status === 409) {
            if (/webhook/i.test(String(error.message ?? ''))) {
              handlers.onStatus({ state: 'error', error: 'A webhook or another program uses this bot' })
              return
            }
            const now = Date.now()
            conflictSince ??= now
            if (now - conflictSince >= conflictWindowMs) {
              handlers.onStatus({ state: 'error', error: 'A webhook or another program uses this bot' })
              return
            }
            handlers.onStatus({ state: 'retrying', error: reason(error) })
            const remaining = Math.max(1, conflictWindowMs - (now - conflictSince))
            const wait = Math.min(retryDelay(attempt), remaining)
            attempt += 1
            await retryWait(wait, stopping.signal)
            continue
          }
          // A refused token will not fix itself; a network failure is retried at the
          // preset's retry_after, or after a growing wait.
          if (error?.permanent === true) {
            handlers.onStatus({ state: 'error', error: reason(error) })
            return
          }
          handlers.onStatus({ state: 'retrying', error: reason(error) })
          const asked = Number(error?.retryAfter)
          const wait = Number.isFinite(asked) && asked >= 0 ? asked * 1000 : retryDelay(attempt)
          attempt += 1
          await retryWait(wait, stopping.signal)
        }
      }
    }
    void poll()

    const send = async (chat, message) => {
      if (stopped || stopping.signal.aborted) throw stoppedError()
      const { text, buttons } = message
      const rawText = String(text ?? '')
      const { chatId, threadId } = parseChatKey(chat.key)
      const threadParam = threadId !== undefined ? { message_thread_id: threadId } : {}
      const chunks = chunkTelegram(text, TEXT_LIMIT)
      const prev = delivered.get(message)
      const done = prev?.text === rawText ? prev : undefined
      let count = done?.count ?? 0
      let messageId = done?.messageId
      const parts = done?.parts ? [...done.parts] : []
      try {
        for (const [index, chunk] of chunks.entries()) {
          if (index < count) continue
          if (stopped || stopping.signal.aborted) throw interruptedByStopError()
          const markup = index === chunks.length - 1 && buttons?.length > 0
            ? { reply_markup: { inline_keyboard: buttons.map(button => [{ text: button.label, callback_data: button.data }]) } }
            : {}
          const sendOne = async (body) => {
            try {
              return await call('sendMessage', { chat_id: chatId, ...threadParam, text: body, parse_mode: 'HTML', ...markup })
            } catch (error) {
              // Telegram rejects entities it cannot parse; the same text goes plain.
              if (body !== chunk.text && /can't parse entities|parse entities/i.test(String(error?.message ?? ''))) {
                if (stopped || stopping.signal.aborted) throw interruptedByStopError()
                return await call('sendMessage', { chat_id: chatId, ...threadParam, text: chunk.text, ...markup })
              }
              throw error
            }
          }
          const sent = await sendOne(chunk.html)
          const sentId = sent?.message_id
          if (sentId !== undefined) {
            messageId = sentId
            parts.push({ ids: [String(sentId)], text: chunk.text })
          }
          count += 1
          delivered.set(message, { text: rawText, count, messageId, parts })
        }
        delivered.delete(message)
        return { messageId, parts }
      } catch (error) {
        if (parts.length > 0 && error && typeof error === 'object' && error.parts === undefined) {
          error.parts = parts
        }
        throw error
      }
    }

    const uploadMultipart = async (chat, method, field, { data, name, mediaType, fallbackName }) => {
      if (stopped || stopping.signal.aborted) throw interruptedByStopError()
      const { chatId, threadId } = parseChatKey(chat.key)
      const form = new FormData()
      form.append('chat_id', chatId)
      if (threadId !== undefined) form.append('message_thread_id', String(threadId))
      const filename = sanitizeFilename(name, fallbackName)
      form.append(field, new Blob([data], { type: mediaType || 'application/octet-stream' }), filename)
      let headersReceived = false
      try {
        // Non-idempotent multipart uploads finish on their normal deadline instead
        // of aborting mid-POST on stop(), while stalled non-2xx error bodies still
        // tear down promptly via stopping.signal.
        return await fetchWithDeadline(env.fetch, `${base}/${method}`, { method: 'POST', body: form }, async (response, signal) => {
          headersReceived = true
          let jsonOk = false
          let body
          const bodySignal = !response.ok ? AbortSignal.any([signal, stopping.signal]) : signal
          try {
            ({ ok: jsonOk, value: body } = await readJson(response, { allowInvalid: true, signal: bodySignal }))
          } catch (error) {
            if (!response.ok) {
              const failure = telegramError({}, response)
              failure.cause = error
              throw failure
            }
            throw Object.assign(new Error('Telegram did not finish answering in time'), { unknown: true, cause: error })
          }
          if (response.ok && (!jsonOk || body === null || typeof body !== 'object' || Array.isArray(body))) {
            throw Object.assign(new Error('Telegram returned an unreadable delivery response'), { unknown: true })
          }
          if (!response.ok || !body?.ok) throw telegramError(body, response)
          return { messageId: body.result?.message_id }
        }, defaultTimeoutMs)
      } catch (error) {
        if (error?.unknown === true || error?.permanent === true || error?.status !== undefined) throw error
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
          throw Object.assign(new Error('Telegram did not answer in time'), { unknown: true, cause: error })
        }
        if (!headersReceived && !isPreConnectError(error)) {
          throw Object.assign(new Error('Telegram connection broke before answering the send'), { unknown: true, cause: error })
        }
        throw error
      }
    }

    const sendImage = async (chat, image) => {
      if (stopped || stopping.signal.aborted) throw stoppedError()
      const bytes = Buffer.isBuffer(image?.data) ? image.data : Buffer.from(image?.data ?? [])
      if (bytes.byteLength === 0) throw Object.assign(new Error('Empty image'), { permanent: true })
      if (bytes.byteLength > TELEGRAM_IMAGE_MAX_BYTES) throw Object.assign(new Error('Image too large for Telegram'), { permanent: true })
      const payload = { data: bytes, name: image.name, mediaType: image.mediaType || 'image/png', fallbackName: 'image.png' }
      if (image.mediaType === 'image/gif') return uploadMultipart(chat, 'sendAnimation', 'animation', payload)
      try {
        return await uploadMultipart(chat, 'sendPhoto', 'photo', payload)
      } catch (error) {
        // Tall screenshots or WebP files can exceed sendPhoto's dimension/format limits;
        // fall back to sendDocument so the user still gets the original image intact.
        if (/PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_SAVE_FILE_INVALID/i.test(String(error?.message ?? ''))) {
          if (stopped || stopping.signal.aborted) throw interruptedByStopError()
          return uploadMultipart(chat, 'sendDocument', 'document', payload)
        }
        throw error
      }
    }

    const sendFile = async (chat, file) => {
      if (stopped || stopping.signal.aborted) throw stoppedError()
      const bytes = Buffer.isBuffer(file?.data) ? file.data : Buffer.from(file?.data ?? [])
      if (bytes.byteLength === 0) throw Object.assign(new Error('Empty file'), { permanent: true })
      if (bytes.byteLength > TELEGRAM_FILE_MAX_BYTES) throw Object.assign(new Error('File too large for Telegram'), { permanent: true })
      return uploadMultipart(chat, 'sendDocument', 'document', {
        data: bytes,
        name: file.name,
        mediaType: file.mediaType || 'application/octet-stream',
        fallbackName: 'file',
      })
    }

    return {
      send,
      sendImage,
      sendFile,
      edit: async (chat, messageId, { text, buttons, sentLength }) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const { chatId } = parseChatKey(chat.key)
        const markup = { reply_markup: { inline_keyboard: (buttons ?? []).map(button => [{ text: button.label, callback_data: button.data }]) } }
        const pair = editedPair(text, sentLength)
        try {
          await call('editMessageText', { chat_id: chatId, message_id: messageId, text: pair.html, parse_mode: 'HTML', ...markup })
        } catch (error) {
          if (isNotModified(error)) return
          if (/can't parse entities|parse entities/i.test(String(error?.message ?? ''))) {
            if (stopped || stopping.signal.aborted) throw interruptedByStopError()
            try {
              await call('editMessageText', { chat_id: chatId, message_id: messageId, text: pair.text, ...markup })
            } catch (plainError) {
              if (isNotModified(plainError)) return
              if ((stopped || stopping.signal.aborted) && plainError?.permanent !== true && plainError?.status === undefined) {
                throw interruptedByStopError()
              }
              throw plainError
            }
            return
          }
          if ((stopped || stopping.signal.aborted) && error?.permanent !== true && error?.status === undefined) {
            throw interruptedByStopError()
          }
          throw error
        }
      },
      typing: (chat) => {
        const { chatId, threadId } = parseChatKey(chat.key)
        const threadParam = threadId !== undefined ? { message_thread_id: threadId } : {}
        return call('sendChatAction', { chat_id: chatId, ...threadParam, action: 'typing' }).catch(() => {})
      },
      stop: () => {
        stopped = true
        stopping.abort(stoppedError())
        for (const abort of inFlight) abort.abort(stoppedError())
      },
    }
  },
}

const points = text => Array.from(text).length

const escapeHtmlChar = ch => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch)

function trimTelegramEnd(text) {
  let end = 0
  for (const { index, segment } of telegramGraphemes(text)) {
    if (hasVisibleTelegramText(segment)) end = index + segment.length
  }
  return text.slice(0, end)
}

// Keep the trailing answer within Telegram's message limit without breaking entities.
function plainTailPair(tail, limit) {
  const plain = toPlain(tail)
  if (!hasVisibleTelegramText(plain)) return null
  const sliceTail = source => {
    const segments = Array.from(telegramGraphemes(source))
    let start = source.length
    let remaining = limit
    for (let i = segments.length - 1; i >= 0 && remaining > 0; i -= 1) {
      const { index, segment } = segments[i]
      const chars = Array.from(segment)
      if (chars.length > remaining) {
        if (chars.length > limit) start -= chars.slice(-remaining).join('').length
        break
      }
      start = index
      remaining -= chars.length
    }
    return source.slice(start)
  }
  const suffix = sliceTail(plain)
  const text = hasVisibleTelegramText(suffix) ? suffix : sliceTail(trimTelegramEnd(plain))
  return hasVisibleTelegramText(text) ? { html: Array.from(text, escapeHtmlChar).join(''), text } : null
}

// The {html, text} pair an edit has to write. `send` spreads a long reply over several
// messages and answers with the last one's id, so the edit belongs to that message's
// own chunk — the first chunk would put the head of the reply back over the tail the
// message already shows. A settled card arrives as the card plus `\n— <answer>`, with
// `sentLength` marking how much of it was already sent: cutting the combined text again
// moves every boundary, and a card already near the limit comes out as the answer alone.
// The trim keeps what fits of the chunk the message holds and appends what came after,
// and it stays inside the rendered pair instead of cutting raw markup: a trim through
// an `<b>…</b>` pair produces markup Telegram rejects, and the plain-text fallback
// would then lose the formatting of the whole message.
function editedPair(text, sentLength) {
  const whole = String(text ?? '')
  if (!Number.isFinite(sentLength) || sentLength <= 0 || sentLength >= whole.length) {
    const chunks = chunkTelegram(whole, TEXT_LIMIT)
    const last = chunks.at(-1) ?? { html: '', text: '' }
    if (chunks.length > 1 && sentLength !== whole.length) {
      const plain = trimTelegramEnd(toPlain(whole))
      const lastLine = plain.slice(plain.lastIndexOf('\n') + 1)
      if (!trimTelegramEnd(last.text).endsWith(lastLine)) return plainTailPair(whole, TEXT_LIMIT) ?? last
    }
    return last
  }
  const split = telegramGraphemes(whole).containing(sentLength).index
  const sent = whole.slice(0, split)
  const tail = whole.slice(split)
  const tailChunks = chunkTelegram(tail, TEXT_LIMIT)
  if (tailChunks.length === 0) {
    // Nothing came after the sent part: the message keeps exactly the chunk it showed.
    return chunkTelegram(sent, TEXT_LIMIT).at(-1) ?? { html: '', text: '' }
  }
  if (tailChunks.length > 1 || points(tail.slice(trimTelegramEnd(tail).length)) >= TEXT_LIMIT) {
    // The appended tail alone exceeds one message, including padding the chunker
    // may have dropped. Keep its full visible suffix, matching Discord and Feishu.
    return plainTailPair(tail, TEXT_LIMIT) ?? tailChunks.at(-1)
  }
  const tailPair = tailChunks[0]
  // The parts join with the line break the leading newline of `tail` meant, so that
  // break is part of the budget beside both rendered forms.
  const roomHtml = TEXT_LIMIT - points(tailPair.html) - 1
  const roomText = TEXT_LIMIT - points(tailPair.text) - 1
  const head = chunkTelegram(sent, TEXT_LIMIT).at(-1) ?? { html: '', text: '' }
  const keptHtml = trimHtml(head.html, roomHtml)
  const keptText = head.text.slice(0, telegramPrefixEnd(head.text, roomText))
  const join = (kept, addition) => kept === '' ? addition : addition === '' ? kept : `${kept}\n${addition}`
  return { html: join(keptHtml, tailPair.html), text: join(keptText, tailPair.text) }
}

// The longest prefix of the rendered HTML inside `budget` characters, closing whatever
// elements the cut leaves open. Tags and entities count toward the budget the same way
// the chunker counts them (whole input characters), a text cut never lands inside an
// entity, and an element that cannot be opened and closed inside what is left is not
// started at all.
function trimHtml(html, budget) {
  const limit = Number.isFinite(budget) ? Math.max(0, Math.trunc(budget)) : 0
  const closingCost = stack => stack.reduce((sum, open) => sum + open.length + 3, 0)
  const ends = telegramGraphemeEnds(telegramHtmlText(html))
  const stack = []
  let used = 0
  let visibleAt = 0
  let at = 0
  let end = 0
  let close = ''
  while (at < html.length) {
    // Cost is counted in code points, the unit the chunker measures the limit in.
    // Tags and entities are ASCII, so their code-point count is their length.
    let cost = 1
    let name = ''
    let closing = false
    let next = at + 1
    if (html[at] === '<') {
      const end = html.indexOf('>', at)
      if (end === -1) break
      cost = end - at + 1
      closing = html[at + 1] === '/'
      name = /^<\/?([a-z]+)/.exec(html.slice(at, end + 1))?.[1] ?? ''
      next = end + 1
    } else if (html[at] === '&') {
      const entity = /^&(?:amp|lt|gt|quot);/.exec(html.slice(at, at + 6))
      if (entity !== null) {
        cost = entity[0].length
        next = at + cost
      }
    } else if (html.codePointAt(at) > 0xffff) {
      // One whole code point: a cut must not land between the halves of a surrogate pair.
      next = at + 2
    }
    // Stopping right after this token must leave room for the elements still open then:
    // an element that cannot be opened and closed inside the budget is not started at all.
    let afterCost = closingCost(stack)
    if (!closing && name !== '') afterCost += name.length + 3
    if (closing && name !== '' && stack.at(-1) === name) afterCost -= name.length + 3
    if (used + cost + afterCost > limit) break
    if (!closing && name !== '') stack.push(name)
    else if (closing && name !== '' && stack.at(-1) === name) stack.pop()
    if (name === '') {
      visibleAt += unescapeTelegramHtml(html.slice(at, next)).length
      if (ends.has(visibleAt)) {
        end = next
        close = stack.slice().reverse().map(open => `</${open}>`).join('')
      }
    }
    used += cost
    at = next
  }
  return html.slice(0, end) + close
}

const apiBase = env => String(env.config?.api ?? 'https://api.telegram.org').replace(/\/+$/, '')

// One Bot API call without the connection's abort bookkeeping, used by `check`
// before a connection exists.
async function callApi(env, token, method, params) {
  return await fetchWithDeadline(env.fetch, `${apiBase(env)}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  }, async (response, signal) => {
    const { value: body } = await readJson(response, { allowInvalid: true, signal })
    if (response.ok === false || !body?.ok) throw new Error(String(body?.description ?? `Telegram answered ${response.status}`))
    return body.result
  }, fetchTimeoutOf(env, 30_000))
}
