// Shared IM chat origin helpers used across IM routing, hand-offs, and group report-back.
// `threadTs` (platforms that reply in threads, Slack) is part of the origin: a
// reply belongs to the thread its own turn came from, not to whichever thread
// the channel saw last.
// `sameImOrigin` / `sameImChat` intentionally compare chat identity only: two
// turns in different threads of one channel are the same chat for routing and
// anti-mix checks, and each keeps its own threadTs for the reply.

export const sameImChat = (a, b) => a != null && b != null && !a.mixed && !b.mixed
  && a.connId === b.connId && a.chatKey === b.chatKey
  && (a.accountEpoch ?? 0) === (b.accountEpoch ?? 0)

export const sameImOrigin = (a, b) => sameImChat(a, b)
  && a.senderId === b.senderId && a.binding === b.binding

export const normalizeImOrigin = (entry) => (entry?.connId === undefined || entry?.chatKey === undefined
  ? undefined
  : {
      connId: entry.connId,
      chatKey: entry.chatKey,
      // Keep the legacy shape for epoch zero. Missing never means "any account".
      ...(entry.accountEpoch ? { accountEpoch: entry.accountEpoch } : {}),
      ...(entry.senderId !== undefined ? { senderId: entry.senderId } : {}),
      ...(entry.binding !== undefined ? { binding: entry.binding } : {}),
      ...(typeof entry.threadTs === 'string' && entry.threadTs !== '' ? { threadTs: entry.threadTs } : {}),
    })
