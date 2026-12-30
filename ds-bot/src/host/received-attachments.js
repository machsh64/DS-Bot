import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { HISTORY_PAGES_MAX, HISTORY_TIMEOUT_MS } from './constants.js'
import { within } from './folders.js'
import { serviceOf } from './services.js'
import { MAX_PARENT_SESSION_DEPTH } from './threads.js'

export function eventAttachmentBlocks(event, deriveSession) {
  if (event?.type !== 'user/message' && event?.type !== 'tool/result') return []
  let message
  try {
    message = typeof deriveSession?.deriveEventMessage === 'function'
      ? deriveSession.deriveEventMessage(event)
      : (event.data?.message ?? event.data)
  } catch {
    message = event.data?.message ?? event.data
  }
  const content = message?.content
  return Array.isArray(content) ? content : []
}

function earlierParts(rt, sessionId, botId) {
  const group = rt.groupOwners?.get(sessionId)
  const parts = group?.botId === botId
    ? (rt.partsOf?.(botId, group.roomId) ?? [])
    : rt.selfOf(sessionId) === botId ? (rt.partsOfThread?.(botId, sessionId) ?? []) : []
  const index = parts.findIndex(part => part.sessionId === sessionId)
  return index > 0 ? parts.slice(0, index).reverse() : []
}

const samePath = (a, b) => within(a, b) && within(b, a)

const isOwnedByBot = (rt, sessionId, botId) => (
  botId !== undefined
  && typeof sessionId === 'string'
  && sessionId !== ''
  && (rt.groupOwners?.get?.(sessionId)?.botId === botId || rt.selfOf?.(sessionId) === botId)
)

const ownerOfSessionId = (rt, sessionId) => rt.groupOwners?.get?.(sessionId)?.botId ?? rt.selfOf?.(sessionId)

async function headerOfSession(rt, sessionId) {
  const liveHeader = serviceOf(rt.ctx, 'sessions')?.get?.(sessionId)?.header
    ?? serviceOf(rt.ctx, 'agents')?.get?.(sessionId)?.session?.header
  if (liveHeader !== undefined) return liveHeader
  if (typeof rt.readSessionHeader === 'function') return rt.readSessionHeader(sessionId).catch(() => undefined)
  return (await rt.resolveAgent?.(sessionId).catch(() => undefined))?.session?.header
}

// Root session owned by botId for a tool caller: the session itself when registered to
// botId, otherwise a cycle-safe, depth-capped parentSession chain that never crosses
// into another Bot's session and must end at a root owned by botId.
async function rootSessionForBot(rt, session, botId, signal) {
  if (isOwnedByBot(rt, session.id, botId)) return { sessionId: session.id, isSelf: true }
  if (botId === undefined) return undefined
  let parent = session.header?.parentSession
  const seen = new Set([session.id])
  let depth = 0
  while (typeof parent === 'string' && parent !== '' && !seen.has(parent) && depth < MAX_PARENT_SESSION_DEPTH) {
    if (signal?.aborted) return undefined
    seen.add(parent)
    depth += 1
    const ownerHere = ownerOfSessionId(rt, parent)
    if (ownerHere !== undefined && ownerHere !== botId) return undefined
    if (isOwnedByBot(rt, parent, botId)) return { sessionId: parent, isSelf: false }
    const header = await headerOfSession(rt, parent)
    parent = header?.parentSession
  }
  return undefined
}

async function liveSessionOf(rt, sessionId) {
  const direct = rt.liveAgent?.(sessionId)?.session
    ?? serviceOf(rt.ctx, 'sessions')?.get?.(sessionId)
    ?? serviceOf(rt.ctx, 'agents')?.get?.(sessionId)?.session
  if (direct !== undefined) return direct
  if (typeof rt.resolveLiveAgent === 'function') {
    return (await rt.resolveLiveAgent(sessionId).catch(() => undefined))?.session
  }
  return undefined
}

// Scans visible attachment scope for botId: current session surface (newest first),
// then root Bot/group session surface, then root current part and earlierParts history
// within one shared HISTORY_PAGES_MAX page budget and the caller's timeout signal.
export async function findReceivedAttachment(rt, session, botId, signal, matchEvent) {
  if (typeof session?.id !== 'string' || typeof session.eventAt !== 'function') return undefined
  if (signal?.aborted) return undefined
  const scanSurface = async (target) => {
    const nodes = target.surface?.nodes ?? []
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      if (signal?.aborted) return undefined
      const found = await matchEvent(target.eventAt(nodes[index]), target)
      if (found !== undefined) return found
    }
    return undefined
  }

  const ownHit = await scanSurface(session)
  if (ownHit !== undefined) return ownHit
  const root = await rootSessionForBot(rt, session, botId, signal)
  if (root === undefined || signal?.aborted) return undefined

  const rootLive = root.isSelf ? session : await liveSessionOf(rt, root.sessionId)
  if (!root.isSelf && rootLive !== undefined && typeof rootLive.eventAt === 'function') {
    const rootHit = await scanSurface(rootLive)
    if (rootHit !== undefined) return rootHit
  }

  if (typeof rt.eventsBackwards !== 'function') return undefined
  let remainingPages = HISTORY_PAGES_MAX
  for (const part of [{ sessionId: root.sessionId }, ...earlierParts(rt, root.sessionId, botId)]) {
    if (remainingPages <= 0) {
      rt.warn?.('ds-bot: received attachment lookup hit %d-page history budget on %s', HISTORY_PAGES_MAX, root.sessionId)
      break
    }
    const read = {}
    for await (const event of rt.eventsBackwards(part.sessionId, signal, remainingPages, read, part.throughSeq)) {
      if (signal?.aborted) return undefined
      if (Number.isInteger(part.throughSeq) && (!Number.isInteger(event?.seq) || event.seq > part.throughSeq)) continue
      const deriveSession = part.sessionId === root.sessionId ? rootLive : undefined
      const found = await matchEvent(event, deriveSession)
      if (found !== undefined) return found
    }
    const used = Number.isInteger(read.pages) && read.pages >= 0
      ? read.pages
      : (read.capped === true ? remainingPages : 1)
    remainingPages -= used
    if (read.capped === true && remainingPages <= 0) {
      rt.warn?.('ds-bot: received attachment lookup hit %d-page history budget on %s', HISTORY_PAGES_MAX, root.sessionId)
      break
    }
  }
  return undefined
}

// A path or digest supplied by a tool carries no authority. The ref must come from
// a user/message or tool/result event visible to this session, including a relay or
// prior part. The attachment service must name this exact regular file.
export async function receivedAttachmentAtPath(rt, exec, path, botId) {
  const session = exec.agent?.session
  if (typeof session?.id !== 'string' || typeof session.eventAt !== 'function' || rt.botOf(botId) === undefined) return undefined
  const attachments = serviceOf(rt.ctx, 'attachments')
  if (attachments === undefined || typeof rt.dshHome !== 'string' || !isAbsolute(path)) return undefined
  const root = join(rt.dshHome, 'attachments')
  const target = resolve(path)
  const fs = serviceOf(rt.ctx, 'fs')
  const signal = exec.signal === undefined
    ? AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    : AbortSignal.any([exec.signal, AbortSignal.timeout(HISTORY_TIMEOUT_MS)])
  try {
    if (signal.aborted) return undefined
    const realRoot = await realpath(root)
    if (!within(target, root) && !within(target, realRoot)) return undefined
    const realTarget = await realpath(target)
    if (samePath(realTarget, realRoot) || !within(realTarget, realRoot)) return undefined

    const realHostCache = new Map()
    const match = async (blocks) => {
      for (const block of blocks) {
        if (signal.aborted) return undefined
        const kind = block?.type
        const ref = block?.attachment
        if ((kind !== 'file' && kind !== 'image') || typeof ref?.attachmentId !== 'string') continue
        const hostPath = kind === 'image' ? attachments.imageHostPath?.(ref) : attachments.fileHostPath?.(ref)
        if (typeof hostPath !== 'string' || !isAbsolute(hostPath)) continue
        // A differently mapped execution world cannot verify its file against this host path.
        if (typeof fs?.processPathFromHostPath === 'function') {
          const mapped = fs.processPathFromHostPath(hostPath)
          if (typeof mapped !== 'string' || !isAbsolute(mapped) || !samePath(resolve(mapped), resolve(hostPath))) continue
        }
        const resolvedHost = resolve(hostPath)
        if (!within(resolvedHost, root) && !within(resolvedHost, realRoot)) continue
        let realHostPath
        if (samePath(resolvedHost, target)) {
          realHostPath = realTarget
        } else if (realHostCache.has(resolvedHost)) {
          realHostPath = realHostCache.get(resolvedHost)
        } else {
          realHostPath = await realpath(hostPath).catch(() => undefined)
          realHostCache.set(resolvedHost, realHostPath)
        }
        if (realHostPath !== undefined && samePath(realTarget, realHostPath)) return { kind, ref }
      }
      return undefined
    }
    const verify = async (found) => {
      if (signal.aborted || rt.botOf(botId) === undefined) return undefined
      if (!(await lstat(target)).isFile() || !samePath(await realpath(target), realTarget)) return undefined
      return signal.aborted || rt.botOf(botId) === undefined ? undefined : found
    }

    const found = await findReceivedAttachment(
      rt,
      session,
      botId,
      signal,
      (event, deriveSession) => match(eventAttachmentBlocks(event, deriveSession)),
    )
    if (found !== undefined) return await verify(found)
  } catch {
    if (exec.signal?.aborted !== true && signal.aborted) {
      rt.warn?.('ds-bot: received attachment lookup timed out on %s', session.id)
    }
    // An unavailable history, path, or service provides no authorization.
  }
  return undefined
}
