// Messaging (send, stage-image, stage-file), question/view cards, and btw/side chat channel routes.
import { randomUUID } from 'node:crypto'
import { formatLiveContextHeader } from '../live-realtime.js'

export function messagingRoutes(rt, ch) {
  const { ctx } = rt
  const { staged, stagedFiles, stagedUploads, stagedTypes, stagedMs, stagedFileMax } = ch
  return {
    // A photo for the next `send`, one per call: a phone's link carries a few MB per
    // message, so photos travel one by one and the message names them.
    'stage-image': {
      handler: ({ body, meta }) => {
        const mediaType = String(body.mediaType ?? '')
        const data = typeof body.data === 'string' ? body.data : ''
        if (!stagedTypes.has(mediaType)) throw ch.fail('This is not a photo DS Bot can send', 'bot/invalid')
        const hostImageMax = ctx.get?.('attachments')?.imageLimits?.maxImageBytes
        const maxBytes = Number.isFinite(hostImageMax) && hostImageMax > 0
          ? Math.min(hostImageMax, stagedFileMax)
          : stagedFileMax
        const decoded = ch.decodeCanonicalBase64(data, maxBytes, { allowEmpty: false })
        if (decoded.tooLarge) {
          const label = maxBytes >= 1024 * 1024
            ? `${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MB`
            : `${Math.max(1, Math.round(maxBytes / 1024))} KB`
          throw ch.fail(`This file is too large to send (max ${label})`, 'bot/refused')
        }
        if (decoded.invalid) throw ch.fail('This is not a photo DS Bot can send', 'bot/invalid')
        const name = body.name === undefined ? '' : ch.sanitizeFileName(body.name)
        const now = Date.now()
        const byteLength = data.length
        ch.pruneStaged(staged, byteLength, now)
        const id = randomUUID()
        staged.set(id, { mediaType, data, byteLength, ...(name ? { name } : {}), at: now, ownerId: stagedUploads.resolveOwner(meta) })
        return { id }
      },
    },
    // Hold a file for the next `send` until `sendUser` resolves the receiving
    // Session and stages it through DSH's fileUploads.
    'stage-file': {
      handler: ({ body, meta }) => {
        if (typeof ctx.get?.('fileUploads')?.uploadStream !== 'function') {
          throw ch.fail('File uploads are not available on this host', 'bot/refused')
        }
        const name = ch.sanitizeFileName(body.name)
        const data = typeof body.data === 'string' ? body.data : null
        if (name === '' || data === null) {
          throw ch.fail('This is not a file DS Bot can send', 'bot/invalid')
        }
        const decoded = ch.decodeCanonicalBase64(data, stagedFileMax, { allowEmpty: true })
        if (decoded.tooLarge) throw ch.fail('This file is too large to send (max 16 MB)', 'bot/refused')
        if (decoded.invalid) throw ch.fail('This is not a file DS Bot can send', 'bot/invalid')
        const now = Date.now()
        ch.pruneStaged(stagedFiles, decoded.bytes.length, now)
        const id = randomUUID()
        stagedFiles.set(id, { name, bytes: decoded.bytes, byteLength: decoded.bytes.length, at: now, ownerId: stagedUploads.resolveOwner(meta) })
        return { id }
      },
    },
    send: {
      handler: async ({ body, signal, remote, meta }) => {
        const text = String(body.text ?? '').trim()
        const ids = Array.isArray(body.images) ? body.images.map(String) : []
        const fileIds = Array.isArray(body.files) ? body.files.map(String) : []
        if ((text === '' && ids.length === 0 && fileIds.length === 0) || typeof body.sessionId !== 'string') throw ch.fail('Nothing to send', 'bot/invalid')
        if (new Set(ids).size !== ids.length || new Set(fileIds).size !== fileIds.length) throw ch.fail('Duplicate attachment reference', 'bot/invalid')
        const callerRequestId = typeof body.requestId === 'string' && body.requestId.trim() !== '' ? body.requestId.trim() : undefined
        const requestId = callerRequestId ?? randomUUID()
        const freshAttempt = body.fresh === true
          && callerRequestId !== undefined
          && !callerRequestId.startsWith('im:')
          && !callerRequestId.startsWith('api:')
        const mode = body.mode === 'steer' ? 'steer' : 'queue'
        const ownerId = stagedUploads.resolveOwner(meta)
        stagedUploads.sweep(Date.now())
        const images = ids.map(id => {
          const entry = staged.get(id)
          return entry !== undefined && stagedUploads.ownerMatches(entry, ownerId) ? entry : undefined
        })
        const missingImage = images.some(entry => entry === undefined)
        const files = fileIds.map(id => {
          const entry = stagedFiles.get(id)
          return entry !== undefined && stagedUploads.ownerMatches(entry, ownerId) ? entry : undefined
        })
        const missingFile = files.some(entry => entry === undefined)
        if (missingImage || missingFile) {
          if (callerRequestId !== undefined) {
            await rt.load()
            const targetSessionId = ch.resolveSendTarget(body.sessionId)
            const admittedBefore = await rt.findAdmittedForSend?.({
              ref: body.sessionId,
              sessionId: targetSessionId,
              requestId: callerRequestId,
              callerSupplied: true,
            })
            if (admittedBefore?.admitted === true) {
              const confirmed = await ch.confirmSendForHttp(
                {
                  sessionId: admittedBefore.sessionId,
                  requestId: admittedBefore.requestId ?? callerRequestId,
                  durable: admittedBefore.durable === true,
                  userMessage: admittedBefore.userMessage === true,
                },
                callerRequestId,
                body.sessionId,
                signal,
                { remote },
              )
              if (ch.isConfirmedDurableNow(confirmed)) {
                ch.notifySendConfirmed(confirmed, callerRequestId)
                return true
              }
              throw ch.unconfirmedSendFailureError(confirmed, callerRequestId)
            }
          }
          throw missingImage
            ? ch.fail('A photo did not arrive. Send it again.', 'bot/stale')
            : ch.fail('A file did not arrive. Send it again.', 'bot/stale')
        }
        // Claim entries before awaiting so concurrent duplicate sends cannot replay them.
        const claimedImages = ids.map((id, i) => [id, images[i]])
        const claimedFiles = fileIds.map((id, i) => [id, files[i]])
        for (const id of ids) staged.delete(id)
        for (const id of fileIds) stagedFiles.delete(id)
        const disposeClaimed = () => {
          for (const [, entry] of claimedImages) entry.dispose?.()
          for (const [, entry] of claimedFiles) entry.dispose?.()
        }
        const restoreClaimed = () => {
          const now = Date.now()
          for (const [id, entry] of claimedImages) {
            if (entry.at >= now - stagedMs && !staged.has(id)) {
              ch.pruneStaged(staged, entry.path ? 0 : (entry.byteLength ?? entry.data?.length ?? 0), now)
              staged.set(id, entry)
            } else {
              entry.dispose?.()
            }
          }
          for (const [id, entry] of claimedFiles) {
            if (entry.at >= now - stagedMs && !stagedFiles.has(id)) {
              ch.pruneStaged(stagedFiles, entry.path ? 0 : (entry.byteLength ?? entry.bytes?.length ?? 0), now)
              stagedFiles.set(id, entry)
            } else {
              entry.dispose?.()
            }
          }
        }
        let delivered
        try {
          await rt.load()
          const imageBlocks = await Promise.all(images.map(async (entry) => ({
            type: 'image',
            mediaType: entry.mediaType,
            data: await stagedUploads.loadStagedImage(entry),
            ...(entry.name ? { name: entry.name } : {}),
          })))
          const rawTimeZone = typeof body.timeZone === 'string' ? body.timeZone.trim() : ''
          const liveHeader = formatLiveContextHeader(body.liveContext)
          const promptText = text === '' ? '' : (liveHeader ? `${liveHeader}${text}` : text)
          delivered = await rt.sendUser({
            sessionId: body.sessionId,
            requestId,
            callerSupplied: callerRequestId !== undefined,
            freshAttempt,
            ownerComposer: meta?.ownerComposer === true,
            mode,
            ...(rawTimeZone !== '' ? { timeZone: rawTimeZone } : {}),
            content: [
              ...(promptText === '' ? [] : [{ type: 'text', text: promptText }]),
              ...imageBlocks,
            ],
            ...(files.length > 0 ? { files } : {}),
          })
        } catch (error) {
          restoreClaimed()
          throw error
        }
        // Once DSH accepts the prompt, the attachments belong to that admitted message and
        // must not be restored to staging even if durability confirmation subsequently fails.
        // Restore only when the prompt was already admitted earlier or deferred before prompt.
        if (delivered?.alreadyAdmitted === true || delivered?.deferred === true) {
          restoreClaimed()
        } else {
          disposeClaimed()
        }
        if (delivered?.deferred === true) {
          throw ch.fail('The message could not be confirmed saved to disk. Retry with the same requestId.', 'bot/unavailable', { requestId: callerRequestId ?? requestId })
        }
        const confirmed = await ch.confirmSendForHttp(delivered, requestId, body.sessionId, signal, { remote })
        if (!ch.isConfirmedDurableNow(confirmed)) {
          throw ch.unconfirmedSendFailureError(confirmed, callerRequestId ?? requestId)
        }
        ch.notifySendConfirmed(confirmed, callerRequestId)
        return true
      },
    },
  }
}

export function cardRoutes(rt, ch) {
  const { state } = rt
  return {
    'dismiss-question': {
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string') throw ch.fail('Nothing to dismiss', 'bot/invalid')
        await rt.load()
        if (rt.own(state.questions, body.sessionId) !== undefined) {
          const card = state.questions[body.sessionId]
          rt.closeCard(body.sessionId, card, 'dismissed')
          delete state.questions[body.sessionId]
          ch.resolveUserQuestionWait({
            sessionId: body.sessionId,
            kind: 'question',
            cardId: card?.id,
            status: 'cancelled',
            resolution: { dismissed: true },
          })
          await rt.save()
        }
        return true
      },
    },
    'dismiss-view': {
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string') throw ch.fail('Nothing to dismiss', 'bot/invalid')
        await rt.load()
        if (rt.own(state.views, body.sessionId) !== undefined) {
          const card = state.views[body.sessionId]
          rt.closeCard(body.sessionId, card, 'dismissed')
          delete state.views[body.sessionId]
          ch.resolveUserQuestionWait({
            sessionId: body.sessionId,
            kind: 'view',
            cardId: card?.id,
            status: 'cancelled',
            resolution: { dismissed: true },
          })
          await rt.save()
        }
        return true
      },
    },
    'answer-question': {
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string') throw ch.fail('Nothing to send', 'bot/invalid')
        await rt.load()
        return await rt.answerQuestion(body.sessionId, body.questionId, body.answer)
      },
    },
    'view-reply': {
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string') throw ch.fail('Nothing to send', 'bot/invalid')
        await rt.load()
        return await rt.answerView(body.sessionId, body.viewId, body.action, body.values)
      },
    },
  }
}

export function btwSideRoutes(rt, ch) {
  return {
    'btw-delete': {
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string' || body.sessionId === '' || typeof body.cardId !== 'string' || body.cardId === '') {
          throw ch.fail('Nothing to delete', 'bot/invalid')
        }
        await rt.load()
        return await rt.btwDelete({ sessionId: body.sessionId, cardId: body.cardId })
      },
    },
    // Side chats in the Bot's panel: each question is an aside on a fresh
    // snapshot of this Bot's private chat; the earlier finished pairs of
    // that chat ride along. Nothing is written into the Session.
    'side-new': {
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw ch.fail('Nothing to open', 'bot/invalid')
        await rt.load()
        return await rt.sideNew({ sessionId: body.sessionId })
      },
    },
    'side-ask': {
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw ch.fail('Nothing to ask', 'bot/invalid')
        if (body.chatId !== undefined && typeof body.chatId !== 'string') throw ch.fail('Nothing to ask', 'bot/invalid')
        if (String(body.text ?? '').trim() === '') throw ch.fail('Write a question.', 'bot/invalid')
        await rt.load()
        return await rt.sideAsk({ sessionId: body.sessionId, chatId: body.chatId, recent: body.recent === true, text: String(body.text) })
      },
    },
    'side-cancel': {
      handler: async ({ body }) => {
        if (typeof body.chatId !== 'string' || body.chatId === '' || typeof body.entryId !== 'string' || body.entryId === '') {
          throw ch.fail('Nothing to cancel', 'bot/invalid')
        }
        await rt.load()
        return await rt.sideCancel({ chatId: body.chatId, entryId: body.entryId })
      },
    },
    'side-close': {
      handler: async ({ body }) => {
        if (typeof body.chatId !== 'string' || body.chatId === '') throw ch.fail('Nothing to close', 'bot/invalid')
        await rt.load()
        return await rt.sideClose({ chatId: body.chatId })
      },
    },
  }
}
