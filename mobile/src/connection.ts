import { Platform } from 'react-native'
import { phoneName } from './phone-name.ts'
import { DshRemoteTransport, RelayTransport, RpcClient, SecureTransport, normalizeDshServerUrl } from '../../link/src/index.ts'
import type { PhoneIdentity, SavedComputer } from './store.ts'
import { canSendCloudTokenToRelay, getCloudAccessToken, invalidateRelayAuthInfo, isAccountAuthError, loadCloudSession, resolveRelayTokenIssuer } from './team/cloud-auth.ts'
import { clearDshSession, getDshAccessToken, getDshSessionEpoch, isDshComputer, loadDshSession, resolveDshClientIdentity } from './team/dsh-auth.ts'
import type { ConnectorsView } from './team/connectors.ts'
import type { LearningProposal } from './screens/chat/learning.ts'

type BotResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } }

export interface BotTask {
  id: string
  title: string
  status: 'running' | 'waiting_work' | 'waiting_approval' | 'completed' | 'failed' | 'interrupted' | 'stopped' | string
  sessionId: string
  roomId?: string
  origin?: string
  startedAt?: number
  updatedAt?: number
  endedAt?: number
  summary?: string
  error?: string
  running?: boolean
}

export interface Bot {
  id: string
  name: string
  role?: string
  // The DSH permission preset the Bot runs with; unset runs on the default one.
  permission?: string
  // A credential or balance failure that stops the Bot until the user fixes it (turns.js).
  blocked?: { code: string; status?: number; provider?: string; at?: number; roomId?: string; sessionId?: string }
  // The newest turn failure per part, cleared once a later turn succeeds (turns.js).
  failures?: Record<string, { turn?: number; code?: string; message?: string; status?: number; provider?: string; at?: number }>
  color?: string
  avatar?: { shape?: string; image?: string; imageRef?: string }
  model?: string
  appliedModel?: string
  engine?: string
  capabilities?: string[]
  browser?: boolean
  effort?: string
  workDir?: string
  main?: boolean
  private?: boolean
  instructions?: string
  // What it takes care of by itself, and where it is with that (host/initiative.js).
  duty?: { text: string; on: boolean }
  nextLook?: { at?: number; for?: string; held?: boolean }
  ownToday?: { done: number; tokens: number }
  // The return it set for something the user asked for.
  comeBack?: { at: number; for: string }
  sessionId?: string
  parts?: string[]
  tasks?: BotTask[]
  waiting?: boolean
  pinned?: boolean
  pinOrder?: number
  sectionId?: string
  hidden?: boolean
  createdAt?: number
  lastAt?: number
  lastBotAt?: number
  latestTurn?: number
  preview?: string
}

export interface Room {
  id: string
  name: string
  avatar?: { image?: string; imageRef?: string }
  workDir?: string
  preview?: string
  lastAt?: number
  members?: string[]
  admin?: string
  mode?: string
  notice?: string
  permission?: string
  named?: boolean
  sessionId?: string
  pinned?: boolean
  pinOrder?: number
  sectionId?: string
  hidden?: boolean
  createdAt?: number
}

export interface Question {
  id: string
  question: string
  detail?: string
  options?: { label: string }[]
  multiSelect?: boolean
}

/**
 * One thing that waits for the user, as the host's inbox lists it (ds-bot/src/host/
 * inbox.js). `id` is `kind:ref`; the fields after `text` belong to some kinds only.
 */
export interface InboxItem {
  id: string
  kind: string
  group: 'decide' | 'fix' | 'suggest'
  ref: string
  at: number
  botId?: string
  roomId?: string
  sessionId?: string
  taskId?: string
  text?: string
  tool?: string
  note?: string
  taskTitle?: string
  need?: 'fill' | 'allow' | 'replace'
  connectorId?: string
  to?: string
  surface?: 'browser' | 'computer'
  reason?: string
  status?: number
  provider?: string
  limit?: number
  count?: number
  proposal?: 'skill' | 'agents'
}

export interface Approval {
  id: string
  sessionId: string
  botId: string
  roomId?: string
  taskId?: string
  taskTitle?: string
  at?: number
  tool: string
  reason: string
  detail?: { text?: string; code?: string }
  answerable?: boolean
}

export interface SecretRequest {
  id: string
  name?: string
  // fill: the vault has no value and the user types one; allow: a value exists and
  // the user only approves the Bot's use of it; replace: rotate an authorized secret (host secrets.js).
  kind?: 'fill' | 'allow' | 'replace'
  purpose?: string
  roomId?: string
  sessionId?: string
  scope?: string | string[]
  status?: string
}

export interface ConnectorRequest {
  id: string
  connectorId: string
  name?: string
  purpose?: string
  callId?: string
  sessionId?: string
  status?: string
}

export interface CapabilityStatus { state?: string; error?: string }

export interface CapabilityItem {
  name: string; description?: string; kind?: string; transport?: string
  command?: string; args?: string[]; env?: Record<string, string>
  url?: string; headers?: Record<string, string>
  content?: string; items?: string[]; status?: string; approved?: boolean
}

// The team's DSH Agent (agents.js): plain DSH Sessions, newest last, not a Bot.
export interface Agent { id: string; name?: string; sessions: string[]; createdAt?: number }

export interface TeamState {
  revision: number
  unchanged?: boolean
  liveKey?: string
  modelsKey?: string
  bots: Bot[]
  rooms?: Room[]
  agents?: Agent[]
  mainBotId?: string | null
  mainBotIds?: string[]
  models?: { ref: string; id?: string; name: string; provider?: string; providerName?: string; needsKey?: boolean; reasoning?: { efforts?: { id: string; name: string }[]; defaultEffort?: string } }[]
  defaultModel?: string
  permissions?: { options?: { value: string; name: string }[]; defaultPreset?: string } | null
  readOnly?: string | null
  memory?: boolean
  questions?: Record<string, Question>
  views?: Record<string, ShownView>
  secretRequests?: Record<string, SecretRequest[]>
  connectorRequests?: Record<string, ConnectorRequest[]>
  mailRequests?: Record<string, MailRequest[]>
  learning?: Record<string, LearningProposal[]>
  connectors?: ConnectorsView
  capabilities?: CapabilityItem[]
  browserHolds?: Record<string, { by?: string; reason?: string; note?: string; callId?: string }>
  computerLive?: {
    asks?: Record<string, { id: string; botId: string; appName?: string; roomId?: string }>
    holds?: Record<string, { id?: string; by?: string; fromBot?: boolean; reason?: string; note?: string; callId?: string }>
  }
  inbox?: { count: number; counts: Record<'decide' | 'fix' | 'suggest', number>; items: InboxItem[] } | null
  btwCards?: Record<string, { id: string; partId?: string; question?: string; answer?: string; failure?: string; status?: string }[]>
  sideChats?: Record<string, { chatId: string; id?: string; updatedAt?: number; entries?: { id: string; question?: string; answer?: string; status?: string; failure?: string }[] }[]>
  capabilityStatuses?: Record<string, Record<string, CapabilityStatus> | CapabilityStatus>
  workspace?: string
  dataPath?: string
  version?: string
  work?: {
    bots?: Record<string, { tool?: string; said?: string; note?: string; target?: string; switching?: boolean; folder?: boolean; roomId?: string }>
    agents?: Record<string, { tool?: string; said?: string; note?: string; target?: string }>
    rooms?: Record<string, { botId: string; tool?: string; said?: string; note?: string; target?: string }[]>
    approvals?: Approval[]
    waiting?: Record<string, { bots?: string[]; rooms?: string[] }>
    turns?: Record<string, number>
  }
  // One word per Bot from turns.js activityView (thinking, searching, working, sending, orbit, waiting, alert).
  activity?: Record<string, string>
  // Per-Bot own-chat tail updates carried on live() for unchanged-revision polls.
  botTails?: Record<string, { lastAt?: number; lastBotAt?: number; latestTurn?: number; preview?: string }>
  exchangeTurns?: Record<string, number[]>
  imageLimits?: {
    maxImageBytes?: number
    maxFileBytes?: number
    maxBatchBytes?: number
    maxImagesPerMessage?: number
    maxMessageImageBytes?: number
    mediaTypes?: string[]
  }
  sections?: { id: string; name?: string; collapsed?: boolean; color?: string }[]
  prefs?: { theme?: string; accent?: string; themes?: Record<string, unknown>; layout?: string; width?: number; flatWidth?: number; enterToSend?: boolean; motion?: string; effects?: string; usageModelColors?: Record<string, string> }
}

/** A card as the computer keeps it: `view` is the root node of the blueprint. */
export interface ShownView { id?: string; callId?: string; callSessionId?: string; title?: string; view?: unknown }

/** A pending outgoing email request awaiting the user's confirmation. */
export interface MailRequest {
  id: string
  sessionId?: string
  to?: string
  cc?: string
  bcc?: string
  subject?: string
  body?: string
  attachments?: (string | { name?: string; path?: string; size?: number })[]
  attachmentDetails?: { name?: string; path?: string; size?: number }[]
  status?: string
}

export interface OpenLinkOptions {
  /** Aborting closes a dial in flight at once, because a newer one has taken over. */
  signal?: AbortSignal
  /**
   * How long each handshake (the Server's control channel, then the encrypted one with the
   * computer) may take. Omitted keeps the transports' 10 s default.
   */
  handshakeTimeoutMs?: number
}

function openAndroidRelaySocket(url: string): WebSocket {
  // React Native extends the browser constructor with native request headers.
  const NativeWebSocket = WebSocket as new (url: string, protocols: undefined, options: { headers: Record<string, string> }) => WebSocket
  return new NativeWebSocket(url, undefined, { headers: { Origin: '' } })
}

function isLocalRelayHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]' || /^\[f[cd][0-9a-f]{2}:/.test(hostname)) return true
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname)) return false
  const [a, b] = hostname.split('.').map(Number)
  // Include the shared address range used by the host's Tailscale direct-IP mode.
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
}

/** Opens the encrypted link to the computer. The pairing code goes only with the first connection. */
export async function openLink(
  computer: SavedComputer,
  identity: PhoneIdentity,
  pairingCode?: string,
  options: OpenLinkOptions = {},
): Promise<RpcClient> {
  const { signal, handshakeTimeoutMs } = options
  const throwIfAborted = () => {
    if (signal?.aborted) throw Object.assign(new Error('Link dial aborted'), { code: 'LINK_ABORTED' })
  }
  throwIfAborted()
  if (isDshComputer(computer)) {
    let serverUrl: string
    try {
      serverUrl = normalizeDshServerUrl(computer.server)
    } catch {
      throw Object.assign(new Error('Invalid relay server address'), { code: 'SERVER_UNREACHABLE' })
    }
    const session = await loadDshSession(serverUrl)
    throwIfAborted()
    if (session === null) {
      throw Object.assign(new Error('Sign in with your DS Bot account to use this Relay Server.'), {
        code: 'ACCOUNT_AUTH_REQUIRED',
        dshServer: serverUrl,
      })
    }
    const dshIdentity = await resolveDshClientIdentity(serverUrl, identity)
    throwIfAborted()
    if (session.deviceId !== dshIdentity.deviceId || session.identityKey !== dshIdentity.publicKey) {
      await clearDshSession(serverUrl, session.deviceId).catch(() => {})
      throw Object.assign(new Error('Sign in with your DS Bot account to use this Relay Server.'), {
        code: 'ACCOUNT_AUTH_REQUIRED',
        dshServer: serverUrl,
      })
    }
    let credSessionEpoch = getDshSessionEpoch()
    const dshTransport = new DshRemoteTransport(serverUrl, {
      deviceId: dshIdentity.deviceId,
      identityKey: dshIdentity.publicKey,
      targetDeviceId: computer.hostDeviceId,
      getAccessToken: async (opts) => {
        const epochBefore = getDshSessionEpoch()
        const token = await getDshAccessToken(serverUrl, { ...opts, signal })
        if (token) {
          const epochAfter = getDshSessionEpoch()
          if (epochAfter === epochBefore) {
            credSessionEpoch = epochBefore
          } else {
            const latestEpoch = getDshSessionEpoch()
            const latest = await loadDshSession(serverUrl)
            if (latest !== null
              && latest.deviceId === dshIdentity.deviceId
              && latest.identityKey === dshIdentity.publicKey
              && latest.accessToken === token
              && getDshSessionEpoch() === latestEpoch) {
              credSessionEpoch = latestEpoch
            } else {
              return null
            }
          }
        }
        return token
      },
      onAuthError: (code) => {
        if (code === 'ACCOUNT_AUTH_INVALID') {
          void clearDshSession(serverUrl, dshIdentity.deviceId, credSessionEpoch).catch(() => {})
        }
      },
      clientVersion: '0.5.0',
      watchdogSilenceMs: 30_000,
      probeTimeoutMs: 15_000,
      ...(Platform.OS === 'android' ? { createSocket: openAndroidRelaySocket } : {}),
      ...(handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs }),
    })
    const secure = new SecureTransport(dshTransport, dshIdentity, { deviceId: computer.hostDeviceId, identityKey: computer.hostKey }, {
      hello: { name: phoneName(Platform.OS, Platform.constants as Parameters<typeof phoneName>[1]), ...(pairingCode === undefined ? {} : { pairingCode }) },
      ...(handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs }),
    })
    const client = new RpcClient(secure)
    const onAbort = () => { void client.close().catch(() => {}) }
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        throwIfAborted()
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      await client.connect()
      if (signal?.aborted) {
        await client.close().catch(() => {})
        throwIfAborted()
      }
      return client
    } catch (failure) {
      if ((failure as { code?: unknown })?.code === 'ACCOUNT_AUTH_INVALID') {
        await clearDshSession(serverUrl, dshIdentity.deviceId, credSessionEpoch).catch(() => {})
      }
      if (isAccountAuthError(failure) && failure && typeof failure === 'object' && !('dshServer' in failure)) {
        (failure as { dshServer?: string }).dshServer = serverUrl
      }
      throw failure
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
  let parsed: URL | undefined
  try {
    parsed = new URL(computer.server)
  } catch {}
  if (!parsed || (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') || parsed.host === '') {
    throw Object.assign(new Error('Invalid relay server address'), { code: 'SERVER_UNREACHABLE' })
  }
  const androidCleartext = Platform.OS === 'android' && parsed.protocol === 'ws:'
  // Android's network security config cannot express IP ranges; enforce them before dialing.
  if (androidCleartext && (parsed.username || parsed.password || !isLocalRelayHost(parsed.hostname))) {
    throw Object.assign(new Error('TLS is required for nonlocal Android relay addresses'), { code: 'ANDROID_RELAY_TLS_REQUIRED' })
  }
  const socketUrl = androidCleartext ? parsed.href : computer.server
  const allowCloudToken = canSendCloudTokenToRelay(computer.server)
  const connectWith = async (forceRefresh: boolean): Promise<RpcClient> => {
    throwIfAborted()
    const session = allowCloudToken ? await loadCloudSession() : null
    throwIfAborted()
    const expectedIssuer = session
      ? await resolveRelayTokenIssuer(computer.server, { bypassCache: forceRefresh, sessionIssuer: session.issuer, signal })
      : null
    throwIfAborted()
    const relay = new RelayTransport(socketUrl, {
      deviceId: identity.deviceId,
      identityKey: identity.publicKey,
      accessToken: identity.accessToken,
      // Gateway and DirectHostLink emit heartbeats every 25s (75s timeout); keep client
      // watchdog silence past one server beat so idle cellular/VPN links avoid unnecessary probes.
      watchdogSilenceMs: 30_000,
      probeTimeoutMs: 15_000,
      ...(Platform.OS === 'android' ? { createSocket: openAndroidRelaySocket } : {}),
      ...(expectedIssuer ? { getAccountToken: () => getCloudAccessToken({ issuer: expectedIssuer, forceRefresh }) } : {}),
      targetDeviceId: computer.hostDeviceId,
      ...(handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs }),
    })
    const secure = new SecureTransport(relay, identity, { deviceId: computer.hostDeviceId, identityKey: computer.hostKey }, {
      hello: { name: phoneName(Platform.OS, Platform.constants as Parameters<typeof phoneName>[1]), ...(pairingCode === undefined ? {} : { pairingCode }) },
      ...(handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs }),
    })
    const client = new RpcClient(secure)
    const onAbort = () => { void client.close().catch(() => {}) }
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        throwIfAborted()
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      await client.connect()
      if (signal?.aborted) {
        await client.close().catch(() => {})
        throwIfAborted()
      }
      return client
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
  try {
    return await connectWith(false)
  } catch (failure) {
    if (signal?.aborted) throw failure
    if (isAccountAuthError(failure)) {
      invalidateRelayAuthInfo(computer.server)
    }
    if ((failure as { code?: unknown })?.code === 'ACCOUNT_AUTH_EXPIRED') {
      return connectWith(true)
    }
    throw failure
  }
}

/** Calls one DS Bot endpoint on the computer, the same one its window calls. */
export async function callBot<T>(client: RpcClient, endpoint: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> {
  const result = await client.rpc<BotResult<T>>('bot', { endpoint, payload }, { signal })
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details })
  return result.value
}

/** Calls one DS Bot endpoint with an optional raw binary request/response sidecar (zero base64). */
export async function callBotBinary<T>(
  client: RpcClient,
  endpoint: string,
  payload: unknown = {},
  binary?: Uint8Array,
  signal?: AbortSignal,
): Promise<{ value: T; binary?: Uint8Array }> {
  const { result, binary: replyBinary } = await client.rpcBinary<BotResult<T>>('bot', { endpoint, payload }, binary, { signal })
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details })
  return { value: result.value, binary: replyBinary }
}

/**
 * Same call, but the request carries `state` (the payload the `state` endpoint
 * would take). A write that moved the team answers with the new state in the
 * same reply, so the phone needs no second round trip.
 */
export async function callBotState<T>(client: RpcClient, endpoint: string, payload: unknown, state: unknown, signal?: AbortSignal): Promise<{ value: T; state?: TeamState }> {
  const result = await client.rpc<BotResult<T> & { state?: TeamState }>('bot', { endpoint, payload, state }, { signal })
  if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details })
  return { value: result.value, state: result.state }
}
