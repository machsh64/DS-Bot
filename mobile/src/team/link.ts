import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, Platform } from 'react-native'
import type { RpcClient } from '../../../link/src/index.ts'
import { isRelayCapacityError, RELAY_ERROR_MESSAGES, relayCapacityCode } from '../../../link/src/errors.ts'
import { callBot, callBotBinary, callBotState, openLink, type TeamState } from '../connection.ts'
import { isAccountAuthError } from './cloud-auth-core.ts'
import { probeDocumentStaging } from './document-staging.ts'
import { ensureUnlock } from './gate'
import { createNoticeCursor, type NoticeCursorAnswer } from './notices.ts'
import { OPTIMISTIC, optimistic, withWrites, type Write } from './optimistic.ts'
import { createPhotoCache, fillTeamPhotos } from './photos.ts'
import { mergeTeamState } from './mark-state.ts'
import { acquireTransferHold, hasActiveTransferHolds, onTransferHoldsIdle } from './transfer-hold.ts'
import { clearAllImageCaches } from './image-cache.ts'
import { t } from '../ui/i18n.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'

// Feed events keep the app live; the poll only stays as a foreground fallback.
const POLL_MS = 15_000
const RETRY_MS = 2_000
export const AUTH_RETRY_MS = 30_000
export const RATE_LIMIT_RETRY_MS = 15_000
export const RATE_LIMIT_MAX_RETRY_MS = 60_000
export const RATE_LIMIT_JITTER = 0.2
// Grace window before closing the foreground socket when backgrounded in non-keepalive mode,
// long enough to survive photo/file pickers and quick app switches (e.g. replying to a message
// or copying a code) while still releasing the relay session when left idle in background.
export const BACKGROUND_DISCONNECT_MS = 60_000
// Liveness probe budget on returning to foreground: short enough to catch half-open links,
// generous enough to survive 5G cellular radio wakeups and VPN/cross-region relay RTT.
export const FOREGROUND_PROBE_MS = 8_000
// The dial right after the app comes back to the foreground can stall while Android brings the
// process and its network back. The transports would charge such a dial their full 10 s
// handshake budget, which is exactly the wait people see when they switch back to the app, so
// that attempt is bounded and a stalled one is retried at once with the normal budget.
export const RESUME_CONNECT_MS = 4_000
// Writes that settle pending items without always bumping state.revision.
const PENDING_MUTATING = new Set([
  'approval-answer',
  'learning-answer',
  'browser-give-back',
  'browser-takeover',
  'browser-stop',
  'answer-question',
  'view-reply',
  'dismiss-question',
  'dismiss-view',
  'secret-set',
  'secret-allow',
  'secret-cancel',
  'connector-request-cancel',
  'mail-send-answer',
  'computer-app-answer',
  'resume',
  'resume-room-pause',
])

// Profile photos travel by reference and are fetched once per content hash
// (`avatars: 'ref'` on `state`, then the `avatar` endpoint per new ref).
// Bounded LRU + cleared on host switch so switching computers or long-lived
// sessions never leak unbounded base64 strings across hosts.
const photoCache = createPhotoCache()
const photoFetching = new Set<string>()
let photoCacheHost: string | undefined
let photoCacheEpoch = 0

function syncPhotoCacheHost(hostDeviceId: string): void {
  if (photoCacheHost !== undefined && photoCacheHost !== hostDeviceId) {
    photoCache.clear()
    photoFetching.clear()
    photoCacheEpoch += 1
  }
  photoCacheHost = hostDeviceId
}

export interface Hello { api: number | null; capabilities: string[]; boot: string; seq: number; revision?: number }
interface Asked { since: number; gen: number }
export type FeedHandler = (event: string, data: any) => void
export interface TeamLinkHooks {
  keepAliveInBackground?: () => boolean
  subscribeCloudAuth?: (listener: () => void) => () => void
  onDialState?: (dialing: boolean) => void
  onConnected?: (hello: Hello, call: (endpoint: string, payload?: unknown) => Promise<unknown>) => void
  onDisconnected?: () => void
  loadCursor?: () => Promise<{ boot: string; seq: number } | null>
  onCursor?: (boot: string, seq: number) => void
}

export function rejected(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  return code === 'NOT_PAIRED' || code === 'PAIRING_REJECTED'
}

export function nonRetryableConfigError(error: unknown): boolean {
  return (error as { code?: unknown })?.code === 'ANDROID_RELAY_TLS_REQUIRED'
}

export function isCapacityError(error: unknown): boolean {
  return isRelayCapacityError(error)
}

export function reconnectDelayMs(
  hadLink: boolean,
  failStreak: number,
  authError = false,
  capacityError = false,
  random: () => number = Math.random,
): number {
  if (authError) return AUTH_RETRY_MS
  if (capacityError) {
    const streak = Math.max(0, Math.floor(failStreak))
    const base = Math.min(RATE_LIMIT_MAX_RETRY_MS, RATE_LIMIT_RETRY_MS * (2 ** Math.min(streak, 4)))
    const factor = 1 + (random() * 2 - 1) * RATE_LIMIT_JITTER
    return Math.round(base * factor)
  }
  return hadLink && failStreak === 0 ? 0 : RETRY_MS
}

const TRANSFER_ENDPOINTS = new Set([
  'file-download',
  'stage-image',
  'stage-file',
  'stage-upload-start',
  'stage-upload-chunk',
  'stage-upload-finish',
])

// Keeps the link up and the team state fresh. `call` runs one /api/bot endpoint.
export function useTeamLink(computer: SavedComputer, identity: PhoneIdentity, hooks?: TeamLinkHooks) {
  const hooksRef = useRef(hooks)
  hooksRef.current = hooks
  const computerRef = useRef(computer)
  computerRef.current = computer
  const identityRef = useRef(identity)
  identityRef.current = identity
  const [team, setTeam] = useState<TeamState | null>(null)
  const [online, setOnline] = useState(false)
  // The encrypted link is up (calls can go), before the handshake says the computer is current.
  const [linked, setLinked] = useState(false)
  const [supportsBinary, setSupportsBinary] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)
  const [hello, setHello] = useState<Hello | null>(null)
  const clientRef = useRef<RpcClient | undefined>(undefined)
  // The newest revision the phone has taken. It only goes up for one computer.
  const revision = useRef<number>(-1)
  // Revision last advanced directly by a phone-originated write RPC response; lets the
  // trailing `revision` feed echo of that same save skip a redundant full-state rebuild.
  const localAppliedRevision = useRef<number>(-1)
  // Highest revision already observed via the live `revision` feed on this connection,
  // so an RPC reply arriving after its own feed event never arms `localAppliedRevision`.
  const lastFeedRevision = useRef<number>(-1)
  // Set when the phone may show a guess the computer never took (a refused write, or
  // a write still on the wire when the link dropped): every read asks for the whole
  // state until a full answer to a read sent after that point lands. Each such point
  // starts a new generation, so an answer to an older read cannot clear it.
  const forceFull = useRef(false)
  const forceFullGen = useRef(0)
  // Answers to reads sent in a generation before this one are void: a whole state
  // took the phone back to a lower revision, so their revisions no longer compare.
  const baselineGen = useRef(0)
  // The boot of the computer's DS Bot the phone last shook hands with. A new boot may
  // have loaded a lower revision from disk than the one the phone took from memory.
  const hostBoot = useRef<string | undefined>(undefined)
  // Set when a link dropped after the phone took a state but before its handshake told
  // which boot served it: the next handshake cannot tell a restart apart, so it rebuilds.
  const bootUnknown = useRef(false)
  const writes = useRef<Write[]>([])
  const writeQueues = useRef<Map<string, Promise<void>>>(new Map())
  const confirmed = useRef<TeamState | null>(null)
  const readOnly = useRef(false)
  const liveKey = useRef<string | undefined>(undefined)
  const modelsKey = useRef<string | undefined>(undefined)
  const pollRef = useRef<() => void>(() => {})
  const feedHandlers = useRef(new Set<FeedHandler>())
  const hostRef = useRef(computer.hostDeviceId)
  const switched = hostRef.current !== computer.hostDeviceId
  if (switched) {
    hostRef.current = computer.hostDeviceId
    syncPhotoCacheHost(computer.hostDeviceId)
    void clientRef.current?.close()
    clientRef.current = undefined
    revision.current = -1
    localAppliedRevision.current = -1
    lastFeedRevision.current = -1
    forceFull.current = false
    forceFullGen.current += 1
    hostBoot.current = undefined
    bootUnknown.current = false
    writes.current = []
    writeQueues.current.clear()
    confirmed.current = null
    readOnly.current = false
    liveKey.current = undefined
    modelsKey.current = undefined
    setTeam(null)
    setOnline(false)
    setLinked(false)
    setSupportsBinary(false)
    setError(null)
    setAuthError(null)
    setHello(null)
  }
  const onFeed = useCallback((handler: FeedHandler) => {
    feedHandlers.current.add(handler)
    return () => { feedHandlers.current.delete(handler) }
  }, [])

  function fetchPhoto(id: string, ref: string, group: boolean) {
    if (photoFetching.has(ref)) return
    const client = clientRef.current
    if (client === undefined) return
    const fetchHost = hostRef.current
    const fetchEpoch = photoCacheEpoch
    photoFetching.add(ref)
    void callBot<{ ref?: string | null; image?: string | null }>(client, 'avatar', group ? { roomId: id } : { botId: id })
      .then(answer => {
        if (photoCacheEpoch !== fetchEpoch || hostRef.current !== fetchHost || clientRef.current !== client) return
        if (typeof answer.image !== 'string') return
        const resolvedRef = typeof answer.ref === 'string' ? answer.ref : ref
        const image = answer.image
        photoCache.set(resolvedRef, image)
        // Read-through overlay delivers the fetched image directly into team state even
        // when `photoCache` skipped an oversized entry or evicted `resolvedRef` in a
        // concurrent batch, and passes a no-op fetch so hydrating one avatar can never
        // trigger a self-sustaining refetch loop for other evicted refs.
        const overlay = { get: (key: string) => (key === resolvedRef ? image : photoCache.get(key)) }
        setTeam(prev => (prev === null ? prev : fillPhotos(prev, prev, overlay, () => {})))
      })
      .catch(() => {})
      .finally(() => {
        if (photoCacheEpoch === fetchEpoch) photoFetching.delete(ref)
      })
  }

  function fillPhotos(
    team: TeamState,
    prev: TeamState | null,
    cache: Pick<Map<string, string>, 'get'> = photoCache,
    fetch: (id: string, ref: string, group: boolean) => void = fetchPhoto,
  ): TeamState {
    if (!Array.isArray(team.bots)) return team
    return fillTeamPhotos(team, prev, cache, fetch)
  }

  // One place every state answer goes through. An older in-flight poll must
  // not overwrite a newer write reply. `asked` is what the read asked for when it left.
  const apply = useCallback((next: TeamState, asked: Asked): boolean => {
    if (asked.gen < baselineGen.current) {
      // Asked before the rebuild: read again against the new revision instead.
      pollRef.current()
      return false
    }
    const freshFull = forceFull.current && next.unchanged !== true && asked.since === -1 && asked.gen === forceFullGen.current
    if (next.revision < revision.current) {
      // The computer went back to a lower revision (a save it refused restores what is
      // on disk). Only the first whole answer to a read sent after the refusal may
      // take the phone there, and it voids every answer to an older read.
      if (!freshFull) return false
      forceFullGen.current += 1
      baselineGen.current = forceFullGen.current
    }
    if (next.revision > revision.current) {
      localAppliedRevision.current = -1
    }
    revision.current = next.revision
    if (freshFull) forceFull.current = false
    if (typeof next.liveKey === 'string') liveKey.current = next.liveKey
    if (typeof next.modelsKey === 'string') modelsKey.current = next.modelsKey
    const merged = mergeTeamState(confirmed.current, next)
    confirmed.current = merged
    readOnly.current = Boolean(merged.readOnly)
    setTeam(prev => fillPhotos(withWrites(merged, writes.current), prev))
    return true
  }, [])

  // The revision a read asks changes since (-1 asks for the whole state), and the
  // generation it was sent in.
  const ask = (): Asked => ({ since: forceFull.current ? -1 : revision.current, gen: forceFullGen.current })
  // The phone may show a guess the computer never took: re-read the whole state.
  // The revision floor stays, so an answer older than what the phone took still loses.
  const requireFull = () => {
    forceFull.current = true
    forceFullGen.current += 1
  }
  // The computer may now serve a lower revision than the phone took: void every answer
  // to an older read and let the whole state take the phone back down.
  const rebuild = () => {
    localAppliedRevision.current = -1
    lastFeedRevision.current = -1
    requireFull()
    baselineGen.current = forceFullGen.current
  }

  const call = useCallback(async (endpoint: string, payload: unknown = {}) => {
    const client = clientRef.current
    if (client === undefined || hostRef.current !== computer.hostDeviceId) throw offline()
    const releaseTransfer = TRANSFER_ENDPOINTS.has(endpoint) ? acquireTransferHold() : undefined
    let guessed = false
    try {
      await ensureUnlock(endpoint)
      if (clientRef.current !== client) throw offline()
      if (endpoint === 'state') {
        const p = payload as { since?: unknown } | null | undefined
        const asked: Asked = { since: typeof p?.since === 'number' ? p.since : -1, gen: forceFullGen.current }
        const next = await callBot<TeamState>(client, endpoint, payload)
        if (clientRef.current === client && next && typeof next.revision === 'number') apply(next, asked)
        return next
      }
      if (endpoint === 'hello' || endpoint === 'notices' || endpoint === 'push-register' || endpoint === 'push-unregister'
        || endpoint.startsWith('stage-upload-')) {
        return await callBot(client, endpoint, payload)
      }
      // Show the write's effect at once; the reply's state (or a full reload
      // on failure or omitted state) puts the computer's truth back over it.
      // Optimistic writes to the same target serialize so an earlier slow write
      // cannot overtake or overwrite a newer confirmed write.
      const isOptimistic = OPTIMISTIC.has(endpoint)
      const write: Write = { endpoint, payload: payload as Record<string, unknown> }
      if (isOptimistic) writes.current.push(write)
      guessed = true
      setTeam(prev => optimistic(prev, endpoint, write.payload))
      const targetId = typeof write.payload?.id === 'string' && write.payload.id !== '' ? write.payload.id : undefined
      const queueKey = isOptimistic ? (targetId !== undefined ? `${endpoint}:${targetId}` : endpoint) : undefined
      let releaseQueue: (() => void) | undefined
      let ownTail: Promise<void> | undefined
      let waitedForPrev = false
      if (queueKey !== undefined) {
        const prev = writeQueues.current.get(queueKey)
        ownTail = new Promise<void>(resolve => { releaseQueue = resolve })
        writeQueues.current.set(queueKey, ownTail)
        if (prev !== undefined) {
          waitedForPrev = true
          await prev
        }
      }
      try {
        if (clientRef.current !== client) throw offline()
        if (waitedForPrev && isOptimistic && readOnly.current) {
          throw Object.assign(new Error(t('Opened in another window')), { code: 'READ_ONLY' })
        }
        const asked = ask()
        const answer = await callBotState<unknown>(client, endpoint, payload, { since: asked.since, avatars: 'ref', live: liveKey.current, models: modelsKey.current })
        writes.current = writes.current.filter(entry => entry !== write)
        if (clientRef.current === client) {
          if (answer.state !== undefined) {
            const prevRevision = revision.current
            if (apply(answer.state, asked)) {
              if (
                typeof answer.state.revision === 'number'
                && answer.state.revision > prevRevision
                && answer.state.revision > lastFeedRevision.current
              ) {
                localAppliedRevision.current = answer.state.revision
              }
            } else if (isOptimistic) {
              requireFull()
              pollRef.current()
            }
          } else if (isOptimistic) {
            requireFull()
            pollRef.current()
          } else if (PENDING_MUTATING.has(endpoint)) {
            pollRef.current()
          }
        }
        return answer.value
      } catch (writeFailure) {
        const code = (writeFailure as { code?: unknown } | null)?.code
        if (clientRef.current === client && (code === 'bot/read-only' || code === 'READ_ONLY')) {
          // Record read-only BEFORE releasing the queue in `finally` so queued writes
          // immediately abort without hitting the wire, and void older in-flight replies
          // so a stale reply cannot clear read-only before a fresh full state arrives.
          readOnly.current = true
          rebuild()
        }
        throw writeFailure
      } finally {
        writes.current = writes.current.filter(entry => entry !== write)
        if (queueKey !== undefined && ownTail !== undefined && writeQueues.current.get(queueKey) === ownTail) {
          writeQueues.current.delete(queueKey)
        }
        releaseQueue?.()
      }
    } catch (failure) {
      // Snap back to the computer's truth immediately (dropping the failed optimistic
      // guess) and re-read the whole state. When the link dropped first, dropping it
      // already asked the next link for the whole state.
      if (guessed && OPTIMISTIC.has(endpoint) && clientRef.current === client) {
        if (confirmed.current !== null) {
          const baseline = confirmed.current
          setTeam(prev => fillPhotos(withWrites(baseline, writes.current), prev))
        }
        requireFull()
        pollRef.current()
      }
      throw localized(failure)
    } finally {
      releaseTransfer?.()
    }
  }, [apply, computer.hostDeviceId])

  const callBinary = useCallback(async <T = unknown>(
    endpoint: string,
    payload: unknown = {},
    binary?: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<{ value: T; binary?: Uint8Array }> => {
    const client = clientRef.current
    if (client === undefined || hostRef.current !== computer.hostDeviceId) throw offline()
    if (!client.supportsBinary()) {
      throw Object.assign(new Error('Binary link is not supported by this host'), { code: 'BINARY_UNSUPPORTED' })
    }
    const releaseTransfer = TRANSFER_ENDPOINTS.has(endpoint) ? acquireTransferHold() : undefined
    try {
      await ensureUnlock(endpoint)
      if (clientRef.current !== client) throw offline()
      return await callBotBinary<T>(client, endpoint, payload, binary, options?.signal)
    } catch (failure) {
      throw localized(failure)
    } finally {
      releaseTransfer?.()
    }
  }, [computer.hostDeviceId])

  useEffect(() => {
    let stopped = false
    let configBlocked = false
    let connecting = false
    let connectAttempt = 0
    let dialAbort: AbortController | undefined
    let reconnectAfterConnect = false
    let pendingReconnect = false
    let leftForeground = false
    let hadLink = false
    let failStreak = 0
    let capacityStreak = 0
    let linkedAt = 0
    // Set for the dial after the app comes back to the foreground; cleared once used.
    let resumeBudget: number | undefined
    let bgDisconnectPending = false
    let bgDisconnected = false
    let appStatus: string = AppState.currentState ?? 'active'
    let activeClient: RpcClient | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let bgTimer: ReturnType<typeof setTimeout> | undefined
    revision.current = -1
    localAppliedRevision.current = -1
    lastFeedRevision.current = -1
    forceFull.current = false
    forceFullGen.current += 1
    hostBoot.current = undefined
    bootUnknown.current = false
    writes.current = []
    writeQueues.current.clear()
    confirmed.current = null
    readOnly.current = false
    liveKey.current = undefined
    modelsKey.current = undefined
    syncPhotoCacheHost(computer.hostDeviceId)
    clearAllImageCaches()
    const noticeCursor = createNoticeCursor()
    setTeam(null)
    setOnline(false)
    setLinked(false)
    setSupportsBinary(false)
    setError(null)
    setAuthError(null)
    setHello(null)
    // One pending timer: every feed event polls, and each poll would otherwise start another loop.
    const later = (run: () => void, ms: number) => { clearTimeout(timer); if (!stopped) timer = setTimeout(run, ms) }
    // Lets go of the link. A guessed write still on the wire may or may not have
    // landed and can no longer answer, and the next link to this computer would only
    // answer "unchanged": drop the guess and read the whole state there.
    const detach = (client: RpcClient) => {
      if (clientRef.current !== client) return
      clientRef.current = undefined
      if (hostBoot.current === undefined && revision.current >= 0) bootUnknown.current = true
      if (writes.current.length > 0) {
        writes.current = []
        if (confirmed.current !== null) {
          const baseline = confirmed.current
          setTeam(prev => fillPhotos(baseline, prev))
        }
        requireFull()
      }
    }
    const scheduleReconnect = (authFailed = false, capacityFailed = false) => {
      if (capacityFailed && linkedAt > 0 && Date.now() - linkedAt >= RATE_LIMIT_MAX_RETRY_MS) {
        capacityStreak = 0
      }
      const streak = capacityFailed ? capacityStreak : failStreak
      const delay = reconnectDelayMs(hadLink, streak, authFailed, capacityFailed)
      if (capacityFailed) {
        capacityStreak += 1
      } else {
        capacityStreak = 0
        failStreak += 1
      }
      linkedAt = 0
      later(() => void connect(), delay)
    }
    const disconnectForBackground = () => {
      bgTimer = undefined
      if (stopped || appStatus === 'active' || hooksRef.current?.keepAliveInBackground?.() === true) {
        bgDisconnectPending = false
        return
      }
      if (hasActiveTransferHolds()) {
        bgDisconnectPending = true
        return
      }
      bgDisconnectPending = false
      clearTimeout(timer)
      const client = activeClient
      if (client === undefined) {
        if (connecting) {
          connectAttempt += 1
          dialAbort?.abort()
          dialAbort = undefined
          connecting = false
          hooksRef.current?.onDialState?.(false)
          pendingReconnect = false
          reconnectAfterConnect = false
          bgDisconnected = true
        }
        return
      }
      bgDisconnected = true
      activeClient = undefined
      detach(client)
      setOnline(false)
      setLinked(false)
      setSupportsBinary(false)
      hooksRef.current?.onDisconnected?.()
      void client.close()
    }
    const offTransfersIdle = onTransferHoldsIdle(() => {
      if (bgDisconnectPending) disconnectForBackground()
    })
    // One read at a time: a burst of feed events while a Bot works becomes one
    // read now and at most one more after it, not a pile of reads over a slow link.
    let reading = false
    let again = false
    const poll = async () => {
      const client = clientRef.current
      if (stopped || client === undefined) return
      if (reading) { again = true; return }
      reading = true
      try {
        const asked = ask()
        const next = await callBot<TeamState>(client, 'state', { since: asked.since, avatars: 'ref', live: liveKey.current, models: modelsKey.current })
        if (stopped || clientRef.current !== client) return
        apply(next, asked)
        setError(null)
      } catch (failure) {
        if (!stopped && clientRef.current === client) setError(errorText(failure))
      } finally {
        reading = false
        if (!stopped && clientRef.current === client) {
          if (again) { again = false; void poll() }
          else if (appStatus !== 'background') later(() => void poll(), POLL_MS)
        } else {
          again = false
        }
      }
    }
    pollRef.current = () => void poll()
    const connect = async () => {
      if (stopped || clientRef.current !== undefined) return
      if (appStatus === 'background' && hooksRef.current?.keepAliveInBackground?.() !== true) return
      if (connecting) {
        // Never drop a reconnect requested while the previous attempt is still unwinding
        // (e.g. socket closed while hello/loadCursor was pending and the 0 ms retry fired early).
        pendingReconnect = true
        return
      }
      bgDisconnected = false
      pendingReconnect = false
      connecting = true
      hooksRef.current?.onDialState?.(true)
      const budget = resumeBudget
      resumeBudget = undefined
      const myAttempt = ++connectAttempt
      const controller = new AbortController()
      dialAbort = controller
      const superseded = () => stopped || myAttempt !== connectAttempt
      let client: RpcClient | undefined
      let notifiedConnected = false
      try {
        client = await openLink(computerRef.current, identityRef.current, undefined, {
          signal: controller.signal,
          ...(budget === undefined ? {} : { handshakeTimeoutMs: budget }),
        })
        if (dialAbort === controller) dialAbort = undefined
        if (superseded() || (appStatus === 'background' && hooksRef.current?.keepAliveInBackground?.() !== true)) {
          void client.close()
          return
        }
        activeClient = client
        clientRef.current = client
        setLinked(true)
        setSupportsBinary(typeof client.supportsBinary === 'function' ? client.supportsBinary() : false)

        // Register close and feed handlers immediately after openLink() so a drop
        // or event during the hello/notices handshake is never missed.
        let handshakeReady = false
        let activeBoot = ''
        let catchingUp = true
        const bufferedEvents: { event: string; data: any }[] = []
        const bufferedLiveNotices: unknown[] = []

        const emitNotice = (boot: string, entry: any) => {
          const enriched = entry && typeof entry === 'object' && !('boot' in entry)
            ? { ...entry, boot }
            : entry
          for (const handler of feedHandlers.current) handler('notice', enriched)
        }

        const dispatchEvent = (event: string, data: any) => {
          if (stopped || clientRef.current !== client) return
          if (event === 'notice') {
            if (catchingUp) {
              bufferedLiveNotices.push(data)
              return
            }
            if (!noticeCursor.acceptLive(activeBoot, data)) return
            if (appStatus === 'active' && typeof data?.seq === 'number') {
              hooksRef.current?.onCursor?.(activeBoot, data.seq)
            }
            emitNotice(activeBoot, data)
            return
          }
          // The same computer went back to a lower revision (a save it refused) or adopted
          // a disk snapshot at the same/lower revision without a restart. Normal saves
          // strictly advance `revision`; a trailing echo of this phone's own write RPC
          // response is consumed once without triggering a redundant full-state rebuild.
          if (event === 'revision' && typeof data?.revision === 'number') {
            if (data.revision > lastFeedRevision.current) lastFeedRevision.current = data.revision
            if (data.revision < revision.current) {
              rebuild()
            } else if (data.revision === revision.current) {
              if (localAppliedRevision.current === data.revision) {
                localAppliedRevision.current = -1
                for (const handler of feedHandlers.current) handler(event, data)
                return
              }
              rebuild()
            }
          }
          if (event === 'revision' || event === 'live') void poll()
          for (const handler of feedHandlers.current) handler(event, data)
        }

        client.onClose(() => {
          if (stopped || clientRef.current !== client) return
          const reason = client!.closeReason
          const reasonAuth = isAccountAuthError(reason)
          const reasonCapacity = isCapacityError(reason)
          const reasonRejected = rejected(reason)
          const reasonConfigBlocked = nonRetryableConfigError(reason)
          activeClient = undefined
          detach(client!)
          setOnline(false)
          setLinked(false)
          setSupportsBinary(false)
          if (reasonRejected) {
            setError(errorText(reason))
            setAuthError(null)
            pendingReconnect = false
            reconnectAfterConnect = false
            clearTimeout(timer)
            setTeam(null)
            hooksRef.current?.onDisconnected?.()
            return
          }
          if (reasonConfigBlocked) {
            setError(errorText(reason))
            setAuthError(null)
            configBlocked = true
            pendingReconnect = false
            reconnectAfterConnect = false
            clearTimeout(timer)
            hooksRef.current?.onDisconnected?.()
            return
          }
          if (reasonAuth || reasonCapacity) {
            setError(errorText(reason))
            const code = (reason as { code?: unknown } | undefined)?.code
            if (reasonAuth && typeof code === 'string') setAuthError(code)
          }
          hooksRef.current?.onDisconnected?.()
          clearTimeout(timer)
          if (appStatus !== 'background' || hooksRef.current?.keepAliveInBackground?.() === true) {
            scheduleReconnect(reasonAuth, reasonCapacity)
          }
        })

        client.onEvent(({ event, data }: { event: string; data: any }) => {
          if (stopped || clientRef.current !== client) return
          if (!handshakeReady) {
            bufferedEvents.push({ event, data })
            return
          }
          dispatchEvent(event, data)
        })

        // The handshake: its api is null when the computer's DS Bot is too old for
        // this app. The team read goes out with it, not after it: each is a round
        // trip through the relay.
        const revisionBeforeHello = revision.current
        void poll()
        const [helloResult, persisted] = await Promise.all([
          callBot<Hello>(client, 'hello', {}),
          hooksRef.current?.loadCursor?.().catch(() => null) ?? Promise.resolve(null),
        ])
        if (superseded() || clientRef.current !== client) { void client.close(); return }
        if (helloResult.api === null) {
          if (activeClient === client) activeClient = undefined
          detach(client)
          setError(t('Update DS Bot on the computer to use this phone.'))
          setLinked(false)
          setSupportsBinary(false)
          void client.close()
          connecting = false
          scheduleReconnect()
          return
        }
        hadLink = true
        failStreak = 0
        linkedAt = Date.now()
        activeBoot = helloResult.boot
        // The computer restarted or adopted an older team file on disk while the link
        // was down: it may now serve a lower revision than the phone took before. Void
        // every answer from before and read the whole state, which may take the phone
        // back down. A state taken on an earlier link whose boot was never told counts
        // as a restart too.
        const restarted = hostBoot.current === undefined ? bootUnknown.current : hostBoot.current !== helloResult.boot
        const rolledBackOrSame = typeof helloResult.revision === 'number'
          && revisionBeforeHello >= 0
          && helloResult.revision <= revisionBeforeHello
        hostBoot.current = helloResult.boot
        bootUnknown.current = false
        if (restarted || rolledBackOrSame) {
          rebuild()
          void poll()
        }
        setHello(helloResult)
        if (Platform.OS === 'android' && !helloResult.capabilities.includes('stage-file')) {
          const connectedClient = client
          void probeDocumentStaging((endpoint, payload) => callBot(connectedClient, endpoint, payload)).then(supported => {
            if (supported && !stopped && clientRef.current === connectedClient) {
              setHello({ ...helloResult, capabilities: [...helloResult.capabilities, 'stage-file'] })
            }
          })
        }
        setOnline(true)
        setError(null)
        setAuthError(null)
        notifiedConnected = true
        hooksRef.current?.onConnected?.(helloResult, (endpoint, payload) => callBot(client!, endpoint, payload))
        // Seed memory cursor from persisted cursor so notices already delivered via offline
        // push or periodic sync are not replayed as duplicates.
        if (persisted !== null && persisted !== undefined) {
          noticeCursor.connect(persisted)
        } else {
          // Seed initial watermark before emitting any live notices so historical notices do not flood
          // and subsequent background deliveries are not masked by a late synchronous cursor jump.
          hooksRef.current?.onCursor?.(helloResult.boot, helloResult.seq)
        }
        const { sameBoot, since } = noticeCursor.connect(helloResult)
        handshakeReady = true
        // A new connection carries no stream state, and the phone link only forwards live
        // events: an attempt whose `end` was missed while the link was down would stay on
        // screen for good. Say so before this connection's buffered events are dispatched,
        // so the reset can never land after the stream events it must not clear.
        for (const handler of feedHandlers.current) handler('hello', helloResult)
        while (bufferedEvents.length > 0) {
          const queued = bufferedEvents.shift()!
          dispatchEvent(queued.event, queued.data)
        }

        const queryBoot = persisted !== null && persisted !== undefined ? persisted.boot : helloResult.boot
        const querySince = persisted !== null && persisted !== undefined ? persisted.seq : since
        void callBot(client, 'notices', { boot: queryBoot, since: querySince }).then(answer => {
          if (stopped || clientRef.current !== client) return
          const typed = answer as NoticeCursorAnswer
          const { reset, replay } = noticeCursor.acceptCatchUp(helloResult.boot, sameBoot, typed)
          const nextBoot = typeof typed.boot === 'string' && typed.boot.length > 0 ? typed.boot : helloResult.boot
          activeBoot = nextBoot
          let maxSeq = typeof typed.seq === 'number' ? typed.seq : helloResult.seq
          const toEmit = reset && persisted !== null && persisted !== undefined && Array.isArray(typed.notices)
            ? typed.notices
            : replay
          if (reset || toEmit.length > 0) void poll()
          for (const entry of toEmit) {
            emitNotice(nextBoot, entry)
          }
          let emittedBuffered = 0
          while (bufferedLiveNotices.length > 0) {
            const entry = bufferedLiveNotices.shift() as { seq?: unknown }
            if (!noticeCursor.acceptLive(nextBoot, entry)) continue
            if (typeof entry?.seq === 'number' && entry.seq > maxSeq) maxSeq = entry.seq
            emittedBuffered += 1
            emitNotice(nextBoot, entry)
          }
          catchingUp = false
          // When backgrounded and notices were emitted, deliverSystemNotice advances the persisted cursor
          // asynchronously per notice; avoid racing ahead of it and dropping those alerts.
          if (appStatus === 'active' || (toEmit.length === 0 && emittedBuffered === 0)) {
            hooksRef.current?.onCursor?.(nextBoot, maxSeq)
          }
        }).catch(() => {
          if (stopped || clientRef.current !== client) return
          while (bufferedLiveNotices.length > 0) {
            const entry = bufferedLiveNotices.shift()
            if (!noticeCursor.acceptLive(activeBoot, entry)) continue
            emitNotice(activeBoot, entry)
          }
          catchingUp = false
        })
      } catch (failure) {
        if (superseded()) {
          if (client !== undefined && clientRef.current !== client) void client.close()
          return
        }
        const closedAlready = client !== undefined && clientRef.current !== client
        if (client !== undefined && clientRef.current === client) {
          if (activeClient === client) activeClient = undefined
          detach(client)
          setOnline(false)
          setLinked(false)
          setSupportsBinary(false)
          if (notifiedConnected) hooksRef.current?.onDisconnected?.()
          void client.close()
        }
        const failureCode = (failure as { code?: unknown })?.code
        const handledByOnClose = closedAlready && failureCode === 'TRANSPORT_CLOSED'
        const effectiveFailure = handledByOnClose && client?.closeReason !== undefined
          ? client.closeReason
          : failure
        const intentionalBgClose = bgDisconnected && closedAlready && !rejected(effectiveFailure)
        const authFailed = isAccountAuthError(effectiveFailure)
        const capacityFailed = isCapacityError(effectiveFailure)
        if (!intentionalBgClose && !(handledByOnClose && client?.closeReason === undefined)) {
          const code = (effectiveFailure as { code?: unknown })?.code
          setError(code === 'bot/not-found' ? t('Update DS Bot on the computer to use this phone.') : errorText(effectiveFailure))
          setAuthError(authFailed && typeof code === 'string' ? code : null)
        }
        if (rejected(effectiveFailure)) {
          // Terminal pairing errors are final: unpairing must stop every form of automatic
          // reconnect, including one armed while this dial was still in flight (cloud account
          // state change) or already waiting on a timer. Otherwise the finally block below
          // would honor `reconnectAfterConnect` and dial again at once.
          pendingReconnect = false
          reconnectAfterConnect = false
          clearTimeout(timer)
          setTeam(null)
        } else if (nonRetryableConfigError(effectiveFailure)) {
          // Deterministic config errors (e.g. nonlocal ws:// on Android) cannot succeed until
          // the user re-pairs; stop retrying without wiping saved team state.
          configBlocked = true
          pendingReconnect = false
          reconnectAfterConnect = false
          clearTimeout(timer)
        } else if (!closedAlready && (appStatus !== 'background' || hooksRef.current?.keepAliveInBackground?.() === true)) {
          connecting = false
          pendingReconnect = false
          // A bounded attempt that gave up early is retried at once, now with the full budget,
          // so a dial that stalled on waking costs the wait of the bound and not of the whole timeout.
          if (reconnectAfterConnect || (budget !== undefined && !authFailed && !capacityFailed)) {
            reconnectAfterConnect = false
            failStreak = 0
            capacityStreak = 0
            linkedAt = 0
            // Never re-enter connect() from inside this dial: the outer finally would reset
            // `connecting` while the retry is still in flight and a second trigger could then
            // start a parallel dial, leaving one client unreachable and never closed.
            later(() => void connect(), 0)
          } else {
            scheduleReconnect(authFailed, capacityFailed)
          }
        }
      } finally {
        if (dialAbort === controller) dialAbort = undefined
        if (myAttempt !== connectAttempt) return
        connecting = false
        hooksRef.current?.onDialState?.(false)
        if (reconnectAfterConnect && !stopped) {
          reconnectAfterConnect = false
          pendingReconnect = false
          failStreak = 0
          capacityStreak = 0
          linkedAt = 0
          clearTimeout(timer)
          const current = activeClient
          if (current !== undefined) {
            activeClient = undefined
            detach(current)
            setOnline(false)
            setLinked(false)
            setSupportsBinary(false)
            hooksRef.current?.onDisconnected?.()
            void current.close()
          }
          if (appStatus !== 'background' || hooksRef.current?.keepAliveInBackground?.() === true) {
            void connect()
          }
        } else if (pendingReconnect && !stopped && clientRef.current === undefined && !bgDisconnected) {
          pendingReconnect = false
          if (appStatus !== 'background' || hooksRef.current?.keepAliveInBackground?.() === true) {
            clearTimeout(timer)
            void connect()
          }
        }
      }
    }
    const offCloudAuth = hooksRef.current?.subscribeCloudAuth?.(() => {
      if (stopped || configBlocked) return
      setAuthError(null)
      failStreak = 0
      capacityStreak = 0
      linkedAt = 0
      clearTimeout(timer)
      if (connecting) {
        reconnectAfterConnect = true
        return
      }
      const current = activeClient
      if (current !== undefined) {
        activeClient = undefined
        detach(current)
        setOnline(false)
        setLinked(false)
        setSupportsBinary(false)
        hooksRef.current?.onDisconnected?.()
        void current.close()
      }
      if (appStatus !== 'background' || hooksRef.current?.keepAliveInBackground?.() === true) {
        void connect()
      }
    })
    void connect()
    const foreground = AppState.addEventListener('change', status => {
      appStatus = status
      if (status !== 'active') {
        if (status === 'background') leftForeground = true
        if (hooksRef.current?.keepAliveInBackground?.() !== true) {
          clearTimeout(timer)
          if (status === 'background' && bgTimer === undefined) {
            bgTimer = setTimeout(disconnectForBackground, BACKGROUND_DISCONNECT_MS)
          }
        }
        return
      }
      const resumedFromBg = leftForeground
      leftForeground = false
      bgDisconnectPending = false
      bgDisconnected = false
      if (bgTimer !== undefined) {
        clearTimeout(bgTimer)
        bgTimer = undefined
      }
      if (configBlocked) return
      failStreak = 0
      capacityStreak = 0
      linkedAt = 0
      const client = clientRef.current
      if (client === undefined) {
        clearTimeout(timer)
        if (connecting && resumedFromBg) {
          // Abort and supersede any pre-background dial so it cannot finish later
          // and evict the new foreground socket with CONNECTION_REPLACED.
          connectAttempt += 1
          dialAbort?.abort()
          dialAbort = undefined
          connecting = false
          hooksRef.current?.onDialState?.(false)
          pendingReconnect = false
          reconnectAfterConnect = false
        }
        // The app is awake again: bound this fresh dial, as waking is when a dial stalls. A dial
        // still in flight keeps the budget it started with, so only the replacement armed above
        // or a dial started from this wake is bounded; its retry still gets the full budget.
        if (!connecting) resumeBudget = RESUME_CONNECT_MS
        void connect()
        return
      }
      // A live socket carries the session across the wake; no bounded dial is needed.
      resumeBudget = undefined
      // Waking is the common half-open case: probe so a dead socket declares
      // itself without killing healthy links over slower cellular wakeups.
      client.probe(FOREGROUND_PROBE_MS)
      void poll()
    })
    return () => {
      stopped = true
      connectAttempt += 1
      dialAbort?.abort()
      dialAbort = undefined
      clearTimeout(timer)
      clearTimeout(bgTimer)
      offTransfersIdle()
      offCloudAuth?.()
      foreground.remove()
      hooksRef.current?.onDialState?.(false)
      if (activeClient !== undefined) {
        hooksRef.current?.onDisconnected?.()
        void activeClient.close()
        detach(activeClient)
      }
    }
  }, [
    computer.protocol,
    computer.server,
    computer.hostDeviceId,
    computer.hostKey,
    identity.deviceId,
    identity.publicKey,
    identity.privateKey,
    identity.accessToken,
    apply,
  ])

  const refresh = useCallback(() => pollRef.current(), [])

  return {
    team: switched ? null : team,
    online: switched ? false : online,
    linked: switched ? false : linked,
    error: switched ? null : error,
    authError: switched ? null : authError,
    call,
    callBinary,
    supportsBinary: switched ? false : supportsBinary,
    refresh,
    clientRef,
    hello: switched ? null : hello,
    onFeed,
  }
}

export function errorText(error: unknown): string {
  const code = (error as { code?: unknown })?.code
  if (rejected(error)) return t('The computer did not accept this phone. Show a new QR code on the computer and scan it again.')
  if (code === 'ACCOUNT_AUTH_REQUIRED') return t('Sign in with your DS Bot account to use this Relay Server.')
  if (code === 'ACCOUNT_AUTH_EXPIRED') return t('Your DS Bot session expired. Sign in again.')
  if (code === 'ACCOUNT_AUTH_INVALID') return t('Your DS Bot session is no longer valid. Sign in again.')
  const capacityCode = relayCapacityCode(error)
  if (capacityCode !== undefined) return t(RELAY_ERROR_MESSAGES[capacityCode])
  if (code === 'HOST_OFFLINE') return t('The computer is not connected to the Server. Check that DS Bot is open and phone access is on.')
  if (code === 'ANDROID_RELAY_TLS_REQUIRED') return t('Use wss:// for the Server. On Android, ws:// is only for private, IPv4 link-local, or loopback addresses on trusted networks.')
  if (code === 'SERVER_UNREACHABLE') return t('Could not reach the Server. Check the network. If the computer\'s Server address changed, pair again under Computers.')
  return t(error instanceof Error ? error.message : String(error))
}

export const offline = () => Object.assign(new Error(t('Not connected to the computer yet.')), { code: 'link/offline' })

// Host errors arrive in the plugin's English; screens show error.message as is.
function localized(failure: unknown): unknown {
  // The link dropping mid-call is the same state as being offline.
  if ((failure as { code?: unknown })?.code === 'TRANSPORT_CLOSED') return offline()
  if (failure instanceof Error) failure.message = t(failure.message)
  return failure
}
