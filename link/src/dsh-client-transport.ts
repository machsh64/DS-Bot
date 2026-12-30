import {
  DSH_CONTROL_CAPABILITIES,
  DSH_GATEWAY_CACHE_MS,
  DSH_RELAY_ATTACH_CAPABILITY,
  DshApiClient,
  DshApiError,
  isDshAuthExpiredCode,
  isDshExplicitTerminalAuthError,
  isDshTerminalAuthCode,
  normalizeDshServerUrl,
  type DshGatewayRoute,
} from './dsh-api.ts'
import {
  createDshFrame,
  decodeDshFrame,
  encodeDshFrame,
  extractDshRelayAssignment,
  sanitizeDshFrameLimits,
  type DshConnectAcceptedPayload,
  type DshConnectRequestPayload,
  type DshHelloAckPayload,
  type DshHelloPayload,
  type DshRelayAssignment,
  type DshRelayAttachPayload,
  type DshTransportSelectedPayload,
} from './dsh-frames.ts'
import { relayErrorMessage } from './errors.ts'
import {
  PROTOCOL_VERSION,
  RELAY_CAPABILITY,
  acceptNegotiatedCapabilities,
  utf8ByteLength,
  type ControlFrameByteLimits,
  type RelayPayload,
  type SecureHandshakePayload,
  type TransportStats,
} from './frames.ts'
import { fromBase64Url, toBase64Url } from './keys.ts'
import { BaseTransport, type SecureHandshakeTransport, waitForRelayCapacity } from './transport.ts'

export interface DshRemoteTransportOptions {
  deviceId: string
  identityKey: string
  targetDeviceId: string
  getAccessToken: (options?: { forceRefresh?: boolean }) => string | null | undefined | Promise<string | null | undefined>
  onAuthError?: (code: string, message: string, details?: { dshCode?: string }) => void
  clientVersion?: string
  capabilities?: readonly string[]
  handshakeTimeoutMs?: number
  watchdogIntervalMs?: number
  watchdogSilenceMs?: number
  probeTimeoutMs?: number
  createSocket?: (url: string) => WebSocket
  fetch?: typeof fetch
  now?: () => number
}

interface CachedRoute {
  route: DshGatewayRoute
  at: number
}

const MAX_ROUTE_CACHE = 64
const MAX_PENDING_INCOMING_RELAY = 512
const MAX_PENDING_INCOMING_RELAY_BYTES = 4 * 1024 * 1024
const clientRouteCache = new Map<string, CachedRoute>()

function remapAuthExpired(error: unknown): unknown {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && isDshAuthExpiredCode(code)) {
      ;(error as { code?: string }).code = 'ACCOUNT_AUTH_EXPIRED'
    }
  }
  return error
}

export function clearDshClientRouteCache(serverUrl?: string, hostDeviceId?: string): void {
  if (serverUrl === undefined) {
    clientRouteCache.clear()
    return
  }
  let normalized: string
  try { normalized = normalizeDshServerUrl(serverUrl) } catch { return }
  if (hostDeviceId !== undefined) {
    clientRouteCache.delete(`${normalized}|${hostDeviceId}`)
    return
  }
  const prefix = `${normalized}|`
  for (const key of clientRouteCache.keys()) {
    if (key.startsWith(prefix)) clientRouteCache.delete(key)
  }
}

function getCachedRoute(key: string, now: number): DshGatewayRoute | undefined {
  const entry = clientRouteCache.get(key)
  if (entry === undefined) return undefined
  if (now - entry.at >= DSH_GATEWAY_CACHE_MS) {
    clientRouteCache.delete(key)
    return undefined
  }
  return entry.route
}

function setCachedRoute(key: string, route: DshGatewayRoute, now: number): void {
  if (clientRouteCache.has(key)) clientRouteCache.delete(key)
  clientRouteCache.set(key, { route, at: now })
  while (clientRouteCache.size > MAX_ROUTE_CACHE) {
    const oldest = clientRouteCache.keys().next().value
    if (oldest === undefined) break
    clientRouteCache.delete(oldest)
  }
}

/**
 * Client-side transport for DSH Remote (`https://dsh.r2049.cn`).
 * Speaks DSH gateway routing + Control WS (`/ws/v1/connect`) + optional independent
 * Relay Data WS (`relay.attach`/`relay.ready`), while leaving Noise IK and inner
 * DS Bot RPC completely opaque to the relay server.
 */
export class DshRemoteTransport extends BaseTransport implements SecureHandshakeTransport {
  private readonly handshakeHandlers = new Set<(step: number, data: Uint8Array) => void>()
  private readonly serverUrl: string
  private readonly api: DshApiClient
  private readonly options: DshRemoteTransportOptions
  private readonly now: () => number
  private socket?: WebSocket
  private dataSocket?: WebSocket
  private dataReady = false
  private dataAttachTimer?: ReturnType<typeof setTimeout>
  private abortDataAttach?: (error: Error) => void
  private relayAssignment?: DshRelayAssignment
  private supportsRelayAttach = false
  private bytesSent = 0
  private bytesReceived = 0
  private connectionId?: string
  private relayCounter = 0
  private lastReceivedCounter = -1
  private sendTail: Promise<void> = Promise.resolve()
  private handshakeStarted = false
  private handshakeComplete = false
  private pendingIncomingRelay: Partial<RelayPayload>[] = []
  private pendingIncomingRelayBytes = 0
  closeReason?: Error
  private readyResolve?: () => void
  private readyReject?: (error: Error) => void
  private handshakeTimer?: ReturnType<typeof setTimeout>
  private controlFrameLimits: ControlFrameByteLimits = {}
  private connectGen = 0
  private connecting = false
  private abortPreConnect?: () => void
  private lastControlHeard = 0
  private lastDataHeard = 0
  private dataWakeGraceUntil = 0
  private controlProbeAt = 0
  private pingSentAt = 0
  private probeDeadline = 0
  private probeTimer?: ReturnType<typeof setTimeout>
  private endCurrent?: (reason?: Error, emit?: boolean) => void

  constructor(serverUrl: string, options: DshRemoteTransportOptions) {
    super()
    this.serverUrl = normalizeDshServerUrl(serverUrl)
    this.options = options
    this.now = options.now ?? Date.now
    this.api = new DshApiClient(this.serverUrl, {
      fetch: options.fetch,
      timeoutMs: options.handshakeTimeoutMs ?? 10_000,
    })
  }

  async connect(): Promise<void> {
    if (this.socket !== undefined || this.connecting) return
    const gen = ++this.connectGen
    try {
      await this.connectAttempt(gen, false)
    } catch (error) {
      if (this.connectGen !== gen) throw error
      const code = (error as { code?: unknown })?.code
      // Only retry with forceRefresh when the server rejected our access token (`AUTH_EXPIRED`),
      // not when local credential refresh already cleared an expired session (`ACCOUNT_AUTH_EXPIRED`).
      if (code === 'AUTH_EXPIRED') {
        try {
          await this.connectAttempt(gen, true)
          return
        } catch (retryError) {
          throw remapAuthExpired(retryError)
        }
      }
      throw error
    }
  }

  private async connectAttempt(gen: number, forceRefresh: boolean): Promise<void> {
    this.connecting = true
    const preConnectController = new AbortController()
    const abortPre = (): void => preConnectController.abort()
    this.abortPreConnect = abortPre
    let accessToken: string
    let wsUrl: string
    const routeKey = `${this.serverUrl}|${this.options.targetDeviceId}`
    let tokenLoaded = false
    try {
      const token = await this.options.getAccessToken({ forceRefresh })
      if (this.connectGen !== gen || preConnectController.signal.aborted) {
        throw Object.assign(new Error('Relay connection closed'), { code: 'SERVER_UNREACHABLE' })
      }
      if (typeof token !== 'string' || token.trim() === '') {
        throw Object.assign(new Error(relayErrorMessage('ACCOUNT_AUTH_REQUIRED')), { code: 'ACCOUNT_AUTH_REQUIRED' })
      }
      tokenLoaded = true
      accessToken = token
      const cached = forceRefresh ? undefined : getCachedRoute(routeKey, this.now())
      if (cached !== undefined) {
        wsUrl = cached.wsUrl
      } else {
        const route = await this.api.routeHostForClient(this.options.targetDeviceId, accessToken, preConnectController.signal)
        if (this.connectGen !== gen || preConnectController.signal.aborted) {
          throw Object.assign(new Error('Relay connection closed'), { code: 'SERVER_UNREACHABLE' })
        }
        setCachedRoute(routeKey, route, this.now())
        wsUrl = route.wsUrl
      }
    } catch (error) {
      if (error instanceof DshApiError) {
        if (error.code === 'DEVICE_REVOKED' && (!tokenLoaded || error.serverCode === 'DEVICE_REVOKED')) {
          this.notifyServerAuthError('ACCOUNT_AUTH_INVALID', error.message, 'DEVICE_REVOKED')
          throw Object.assign(new Error(error.message), { code: 'ACCOUNT_AUTH_INVALID', dshCode: 'DEVICE_REVOKED' })
        }
        if (error.code === 'ACCOUNT_AUTH_EXPIRED' && !tokenLoaded) {
          throw Object.assign(new Error(error.message), { code: 'ACCOUNT_AUTH_EXPIRED' })
        }
        // Check structured server-originated terminal auth errors BEFORE HTTP 401 expiry
        // handling so explicit revocations (e.g. HTTP 401 + TOKEN_REVOKED / AUTH_INVALID)
        // clear the session immediately instead of triggering a wasted refresh retry, while
        // bare HTTP 403 / WAF / CDN / proxy responses (serverCode === undefined) preserve sessions.
        if (isDshExplicitTerminalAuthError(error)) {
          if (tokenLoaded) this.notifyServerAuthError('ACCOUNT_AUTH_INVALID', error.message, error.code)
          throw Object.assign(new Error(error.message), { code: 'ACCOUNT_AUTH_INVALID' })
        }
        if (isDshAuthExpiredCode(error.code) || error.status === 401) {
          throw Object.assign(new Error(error.message), { code: 'AUTH_EXPIRED' })
        }
        throw Object.assign(new Error(error.message), { code: error.code })
      }
      throw error
    } finally {
      if (this.abortPreConnect === abortPre) this.abortPreConnect = undefined
      if (this.connectGen === gen) this.connecting = false
    }

    if (this.connectGen !== gen) {
      throw Object.assign(new Error('Relay connection closed'), { code: 'SERVER_UNREACHABLE' })
    }

    this.socket = this.options.createSocket?.(wsUrl) ?? new WebSocket(wsUrl)
    this.controlFrameLimits = {}
    this.relayCounter = 0
    this.lastReceivedCounter = -1
    this.sendTail = Promise.resolve()
    this.handshakeStarted = false
    this.handshakeComplete = false
    this.pendingIncomingRelay = []
    this.pendingIncomingRelayBytes = 0
    this.supportsRelayAttach = false
    this.relayAssignment = undefined
    this.dataReady = false
    this.closeReason = undefined
    this.socket.binaryType = 'arraybuffer'

    await new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
      this.handshakeTimer = setTimeout(
        () => this.failConnection(Object.assign(new Error('Relay control handshake timed out'), { code: 'SERVER_UNREACHABLE' })),
        this.options.handshakeTimeoutMs ?? 15_000,
      )
      const socket = this.socket!
      const stale = () => this.socket !== socket
      let ended = false
      let suspendGraceUsed = false
      let watchdog: ReturnType<typeof setInterval> | undefined

      const detachHandlers = () => {
        socket.onopen = null
        socket.onmessage = null
        socket.onerror = null
        socket.onclose = null
      }

      const endSocket = (reason?: Error, emit = true) => {
        if (ended) return
        ended = true
        detachHandlers()
        if (reason !== undefined) this.closeReason = reason
        this.retireDataSocket()
        try { socket.close() } catch {}
        if (this.socket === socket) {
          this.socket = undefined
          this.connectionId = undefined
          this.relayAssignment = undefined
          this.endCurrent = undefined
          this.pendingIncomingRelay = []
          this.pendingIncomingRelayBytes = 0
          this.handshakeStarted = false
          this.handshakeComplete = false
        }
        if (watchdog !== undefined) clearInterval(watchdog)
        this.clearProbe()
        if (emit) this.emitClose()
      }
      this.endCurrent = endSocket
      const startedAt = this.now()
      this.lastControlHeard = startedAt
      this.lastDataHeard = startedAt
      this.dataWakeGraceUntil = 0
      this.clearProbe()

      socket.onmessage = event => {
        if (stale()) return
        this.lastControlHeard = this.now()
        suspendGraceUsed = false
        this.controlProbeAt = 0
        this.maybeClearProbeTimer()
        void this.handleControlMessage(event.data, socket)
      }

      socket.onopen = () => {
        if (stale() || socket.readyState !== 1) return
        try {
          this.sendControl('hello', {
            role: 'client',
            deviceId: this.options.deviceId,
            accessToken,
            protocols: [PROTOCOL_VERSION],
            capabilities: [...this.offeredCapabilities()],
            clientVersion: this.options.clientVersion ?? 'ds-bot-mobile',
          } satisfies DshHelloPayload)
        } catch (error) {
          this.failConnection(error instanceof Error ? error : new Error('Failed to send hello frame'))
        }
      }

      socket.onerror = () => {
        if (stale()) return
        clearDshClientRouteCache(this.serverUrl, this.options.targetDeviceId)
        this.failConnection(Object.assign(new Error(`DshRemoteTransport failed to connect to ${wsUrl}`), { code: 'SERVER_UNREACHABLE' }))
      }

      socket.onclose = event => {
        if (ended) return
        if (this.socket !== undefined && stale()) return
        ended = true
        detachHandlers()
        this.retireDataSocket()
        if (watchdog !== undefined) clearInterval(watchdog)
        this.clearProbe()
        const closeCode = typeof (event as { code?: unknown } | undefined)?.code === 'number'
          ? (event as { code: number }).code
          : undefined
        const closeReason = typeof (event as { reason?: unknown } | undefined)?.reason === 'string'
          ? (event as { reason: string }).reason
          : ''
        if (closeCode === 1013 && closeReason === 'rediscover gateway') {
          clearDshClientRouteCache(this.serverUrl, this.options.targetDeviceId)
        }
        let closeErr: Error | undefined
        const wasReady = this.readyReject === undefined
        if (closeCode === 4004) {
          closeErr = Object.assign(new Error('Your DS Bot session is no longer valid. Sign in again.'), { code: 'ACCOUNT_AUTH_INVALID', dshCode: 'DEVICE_REVOKED' })
          this.notifyServerAuthError('ACCOUNT_AUTH_INVALID', closeErr.message, 'DEVICE_REVOKED')
        } else if (closeCode === 4001) {
          const authCode = wasReady ? 'ACCOUNT_AUTH_EXPIRED' : 'AUTH_EXPIRED'
          closeErr = Object.assign(new Error('Your DS Bot session expired. Sign in again.'), { code: authCode })
        }
        if (!wasReady) {
          clearDshClientRouteCache(this.serverUrl, this.options.targetDeviceId)
          this.failConnection(closeErr ?? Object.assign(new Error('Relay control channel closed before it was ready'), { code: 'SERVER_UNREACHABLE' }))
        } else if (closeErr !== undefined && this.closeReason === undefined) {
          this.closeReason = closeErr
        }
        if (this.socket === socket) {
          this.socket = undefined
          this.connectionId = undefined
          this.relayAssignment = undefined
          this.endCurrent = undefined
          this.pendingIncomingRelay = []
          this.pendingIncomingRelayBytes = 0
          this.handshakeStarted = false
          this.handshakeComplete = false
        }
        // Only emit close for an already-established transport; pre-ready failures
        // (including transparent 4001 token-refresh retries inside connect()) reject
        // connectAttempt without firing spurious premature close events.
        if (wasReady) this.emitClose()
      }

      const watchdogIntervalMs = this.options.watchdogIntervalMs ?? 5_000
      const probeTimeoutMs = this.options.probeTimeoutMs ?? 10_000
      const silenceMs = this.options.watchdogSilenceMs ?? 30_000
      const wakeGapMs = watchdogIntervalMs * 2
      const suspendJumpMs = Math.max(wakeGapMs, probeTimeoutMs)
      let lastTick = this.now()
      watchdog = setInterval(() => {
        if (ended || this.socket !== socket) return
        const now = this.now()
        const tickGap = now - lastTick
        lastTick = now
        if (this.connectionId === undefined) return
        const hasDataPlane = this.dataReady && this.dataSocket?.readyState === 1
        // Relay Data WS nodes send server-initiated `ping` frames (~25s) rather than
        // answering client-initiated `ping`; treat 3 missed server heartbeats (75s+)
        // as a half-open data-plane drop without sending non-standard client pings.
        const dataSilentLimitMs = Math.max(75_000, silenceMs * 2.5)
        const stalledWhileProbing = this.controlProbeAt > 0 && tickGap >= wakeGapMs
        if ((tickGap >= suspendJumpMs || stalledWhileProbing) && !suspendGraceUsed) {
          suspendGraceUsed = true
          // Grant an active Data WS a wake grace window (~35s, covering one ~25s server
          // heartbeat plus jitter) before enforcing dataSilentLimitMs so a still-live data
          // channel is not dropped immediately after device sleep/resume.
          if (hasDataPlane && this.lastDataHeard > 0) {
            const dataWakeGraceMs = Math.min(dataSilentLimitMs, Math.max(35_000, silenceMs))
            this.dataWakeGraceUntil = Math.max(this.dataWakeGraceUntil, now + dataWakeGraceMs)
          }
          if (this.probeTimer === undefined || now >= this.probeDeadline || stalledWhileProbing) {
            this.clearProbe()
            this.probe(probeTimeoutMs)
          }
          return
        }
        const controlTimedOut = this.controlProbeAt > 0 && now - Math.max(this.lastControlHeard, this.controlProbeAt) >= probeTimeoutMs
        const dataTimedOut = hasDataPlane
          && this.lastDataHeard > 0
          && now >= this.dataWakeGraceUntil
          && now - this.lastDataHeard >= dataSilentLimitMs
        if (controlTimedOut || dataTimedOut) {
          endSocket(Object.assign(new Error('The Server stopped answering'), { code: 'SERVER_UNREACHABLE' }))
          return
        }
        const needControlProbe = this.controlProbeAt > 0
          ? now - this.pingSentAt >= Math.max(1_000, Math.floor(probeTimeoutMs / 2))
          : now - this.lastControlHeard >= silenceMs
        if (needControlProbe) {
          this.probeNow(now)
        }
      }, watchdogIntervalMs)
    })
  }

  async send(data: Uint8Array): Promise<void> {
    const run = this.sendTail.then(() => this.sendSerialized(data))
    this.sendTail = run.then(() => undefined, () => undefined)
    return run
  }

  private async sendSerialized(data: Uint8Array): Promise<void> {
    if (this.connectionId === undefined) throw new Error('relay connection has not been authorized')
    const targetSocket = this.relayAssignment !== undefined
      ? (this.dataReady ? this.dataSocket : undefined)
      : this.socket
    if (targetSocket?.readyState !== 1) throw new Error('relay transport is not connected')
    const counter = this.relayCounter
    const frame = encodeDshFrame(createDshFrame('relay', {
      connectionId: this.connectionId,
      targetDeviceId: this.options.targetDeviceId,
      counter,
      ciphertext: toBase64Url(data),
    } satisfies RelayPayload), this.controlFrameLimits)
    await waitForRelayCapacity(targetSocket, utf8ByteLength(frame))
    const currentTarget = this.relayAssignment !== undefined
      ? (this.dataReady ? this.dataSocket : undefined)
      : this.socket
    if (currentTarget !== targetSocket || targetSocket.readyState !== 1) {
      throw new Error('relay transport is not connected')
    }
    targetSocket.send(frame)
    this.bytesSent += data.byteLength
    this.relayCounter = counter + 1
  }

  connectionInfo(): { connectionId: string; localDeviceId: string; remoteDeviceId: string } {
    if (this.connectionId === undefined) throw new Error('relay connection has not been authorized')
    return {
      connectionId: this.connectionId,
      localDeviceId: this.options.deviceId,
      remoteDeviceId: this.options.targetDeviceId,
    }
  }

  async sendHandshake(step: number, data: Uint8Array): Promise<void> {
    if (this.socket?.readyState !== 1 || this.connectionId === undefined) {
      throw new Error('relay connection has not been authorized')
    }
    this.handshakeStarted = true
    this.sendControl('secure.handshake', {
      connectionId: this.connectionId,
      targetDeviceId: this.options.targetDeviceId,
      step,
      data: toBase64Url(data),
    } satisfies SecureHandshakePayload)
  }

  onHandshake(cb: (step: number, data: Uint8Array) => void): () => void {
    this.handshakeHandlers.add(cb)
    return () => this.handshakeHandlers.delete(cb)
  }

  probe(timeoutMs?: number): void {
    const socket = this.socket
    if (socket === undefined || this.connectionId === undefined) return
    if (socket.readyState > 1 || (this.dataReady && this.dataSocket !== undefined && this.dataSocket.readyState > 1)) {
      this.endCurrent?.(Object.assign(new Error('The connection to the Server closed'), { code: 'SERVER_UNREACHABLE' }))
      return
    }
    if (socket.readyState !== 1) return
    const limit = timeoutMs ?? (this.options.probeTimeoutMs ?? 10_000)
    const now = this.now()
    if (this.controlProbeAt === 0 || now - this.pingSentAt >= Math.min(limit, 1_000)) {
      this.probeNow(now)
    }
    const deadline = now + limit
    if (this.probeTimer !== undefined && deadline >= this.probeDeadline) return
    if (this.probeTimer !== undefined) clearTimeout(this.probeTimer)
    this.probeDeadline = deadline
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined
      this.probeDeadline = 0
      if (this.socket !== socket || this.controlProbeAt === 0) return
      this.endCurrent?.(Object.assign(new Error('The Server stopped answering'), { code: 'SERVER_UNREACHABLE' }))
    }, Math.max(0, limit))
  }

  async close(): Promise<void> {
    this.connectGen += 1
    this.connecting = false
    this.abortPreConnect?.()
    if (this.readyReject !== undefined) {
      this.failConnection(Object.assign(new Error('Relay connection closed'), { code: 'SERVER_UNREACHABLE' }), false)
      return
    }
    this.clearHandshake()
    this.clearProbe()
    this.retireDataSocket()
    const end = this.endCurrent
    if (end !== undefined) { end(); return }
    try { this.socket?.close() } catch {}
    this.socket = undefined
    this.connectionId = undefined
  }

  getStats(): TransportStats {
    const dataOk = this.relayAssignment === undefined || (this.dataReady && this.dataSocket?.readyState === 1)
    const connected = this.socket?.readyState === 1 && dataOk
    return { mode: connected ? 'Relay' : 'Disconnected', connected, bytesSent: this.bytesSent, bytesReceived: this.bytesReceived }
  }

  private offeredCapabilities(): readonly string[] {
    return this.options.capabilities ?? DSH_CONTROL_CAPABILITIES
  }

  private clearProbe(): void {
    this.controlProbeAt = 0
    this.pingSentAt = 0
    this.probeDeadline = 0
    if (this.probeTimer !== undefined) {
      clearTimeout(this.probeTimer)
      this.probeTimer = undefined
    }
  }

  private maybeClearProbeTimer(): void {
    if (this.controlProbeAt === 0 && this.probeTimer !== undefined) {
      clearTimeout(this.probeTimer)
      this.probeTimer = undefined
      this.probeDeadline = 0
    }
  }

  private probeNow(now = this.now()): void {
    if (this.socket === undefined) return
    this.pingSentAt = now
    if (this.controlProbeAt === 0) this.controlProbeAt = now
    try { this.sendControl('ping', { nonce: String(now) }) }
    catch { this.endCurrent?.(Object.assign(new Error('The Server stopped answering'), { code: 'SERVER_UNREACHABLE' })) }
  }

  private async handleControlMessage(raw: unknown, socket: WebSocket): Promise<void> {
    if (this.socket !== socket) return
    try {
      if (typeof raw !== 'string') throw new Error('DSH control frames must be text JSON')
      const frame = decodeDshFrame(raw, this.controlFrameLimits, 'control')
      if (frame.type === 'hello.ack') {
        const payload = frame.payload as Partial<DshHelloAckPayload>
        if (payload.protocol !== PROTOCOL_VERSION) throw new Error('Server selected an unsupported protocol version')
        const negotiated = acceptNegotiatedCapabilities(this.offeredCapabilities(), payload.capabilities)
        this.controlFrameLimits = sanitizeDshFrameLimits(payload)
        if (!negotiated.includes(RELAY_CAPABILITY)) throw new Error('Server did not negotiate the required Relay capability')
        this.supportsRelayAttach = negotiated.includes(DSH_RELAY_ATTACH_CAPABILITY)
        this.sendControl('connect.request', {
          hostDeviceId: this.options.targetDeviceId,
          preferredTransports: ['relay'],
        } satisfies DshConnectRequestPayload)
        return
      }
      if (frame.type === 'connect.accepted') {
        if (this.connectionId !== undefined) throw new Error('Duplicate connect.accepted')
        const payload = frame.payload as Partial<DshConnectAcceptedPayload>
        if (typeof payload.connectionId !== 'string' || payload.connectionId.length === 0) {
          throw new Error('connect.accepted did not include a connectionId')
        }
        this.connectionId = payload.connectionId
        const assignment = this.supportsRelayAttach ? extractDshRelayAssignment(payload, this.serverUrl) : undefined
        this.relayAssignment = assignment
        if (assignment !== undefined) {
          await this.openDataSocket(assignment, socket)
          if (this.socket !== socket) return
        }
        this.sendControl('transport.selected', {
          connectionId: this.connectionId,
          targetDeviceId: this.options.targetDeviceId,
          transport: 'relay',
        } satisfies DshTransportSelectedPayload)
        this.finishConnection()
        return
      }
      if (frame.type === 'connect.rejected') {
        const payload = frame.payload as { message?: unknown; code?: unknown }
        const rawCode = typeof payload.code === 'string' && payload.code !== '' ? payload.code : undefined
        const rawMessage = typeof payload.message === 'string' && payload.message !== '' ? payload.message : undefined
        // Host/tunnel-originated rejection (e.g. local unpairing DEVICE_REVOKED or NOT_PAIRED):
        // preserve rawCode without remapping to DSH account auth errors.
        const message = rawCode !== undefined
          ? relayErrorMessage(rawCode, rawMessage ?? 'Computer rejected the connection')
          : (rawMessage ?? 'Computer rejected the connection')
        throw Object.assign(new Error(message), rawCode !== undefined ? { code: rawCode } : {})
      }
      if (frame.type === 'error') {
        const payload = frame.payload as { message?: unknown; code?: unknown; connectionId?: unknown }
        const rawCode = typeof payload.code === 'string' && payload.code !== '' ? payload.code : undefined
        const rawMessage = typeof payload.message === 'string' && payload.message !== '' ? payload.message : undefined
        const isTunnelError = typeof payload.connectionId === 'string' && payload.connectionId !== ''
        if (isTunnelError) {
          const message = rawCode !== undefined
            ? relayErrorMessage(rawCode, rawMessage ?? 'Relay tunnel error')
            : (rawMessage ?? 'Relay tunnel error')
          throw Object.assign(new Error(message), rawCode !== undefined ? { code: rawCode } : {})
        }
        const code = rawCode === 'DEVICE_REVOKED'
          ? 'ACCOUNT_AUTH_INVALID'
          : isDshAuthExpiredCode(rawCode)
            ? (this.readyReject !== undefined ? 'AUTH_EXPIRED' : 'ACCOUNT_AUTH_EXPIRED')
            : isDshTerminalAuthCode(rawCode)
              ? 'ACCOUNT_AUTH_INVALID'
              : rawCode
        const message = code !== undefined
          ? relayErrorMessage(code, rawMessage ?? 'Server rejected the relay connection')
          : (rawMessage ?? 'Server rejected the relay connection')
        if (code === 'ACCOUNT_AUTH_INVALID') {
          this.notifyServerAuthError('ACCOUNT_AUTH_INVALID', message, rawCode)
        }
        throw Object.assign(new Error(message), { code, ...(rawCode === 'DEVICE_REVOKED' ? { dshCode: 'DEVICE_REVOKED' } : {}) })
      }
      if (frame.type === 'relay') {
        if (this.dataReady) return
        this.acceptIncomingRelay(frame.payload as Partial<RelayPayload>)
        return
      }
      if (frame.type === 'secure.handshake') {
        const payload = frame.payload as Partial<SecureHandshakePayload>
        if (payload.connectionId !== this.connectionId
          || payload.targetDeviceId !== this.options.deviceId
          || !Number.isSafeInteger(payload.step)
          || typeof payload.data !== 'string') {
          throw new Error('Received a secure handshake frame for an unknown connection')
        }
        const data = fromBase64Url(payload.data)
        for (const handler of this.handshakeHandlers) handler(payload.step!, data)
        if (payload.step === 2) {
          this.handshakeComplete = true
          if (this.pendingIncomingRelay.length > 0 && this.socket === socket) {
            const queued = this.pendingIncomingRelay
            this.pendingIncomingRelay = []
            this.pendingIncomingRelayBytes = 0
            for (const queuedPayload of queued) {
              if (this.socket !== socket) break
              this.deliverIncomingRelay(queuedPayload)
            }
          }
        }
        return
      }
      if (frame.type === 'ping') {
        this.sendControl('pong', frame.payload)
      }
    } catch (error) {
      if (this.socket === socket) {
        this.failConnection(error instanceof Error ? error : new Error('Invalid DSH control frame'))
      }
    }
  }

  private acceptIncomingRelay(payload: Partial<RelayPayload>): void {
    // Control WS (secure.handshake step 2) and Relay Data WS (relay frames) are independent
    // sockets; buffer early data-plane ciphertext until Noise IK step 2 has been delivered
    // so receive nonces stay strictly synchronized.
    if (!this.handshakeComplete && (this.handshakeStarted || this.handshakeHandlers.size > 0)) {
      const approxBytes = typeof payload.ciphertext === 'string' ? payload.ciphertext.length : 0
      if (this.pendingIncomingRelay.length >= MAX_PENDING_INCOMING_RELAY
        || this.pendingIncomingRelayBytes + approxBytes > MAX_PENDING_INCOMING_RELAY_BYTES) {
        throw new Error(
          `Pre-handshake relay buffer exceeded (${this.pendingIncomingRelay.length + 1} frames, `
          + `${this.pendingIncomingRelayBytes + approxBytes} bytes)`,
        )
      }
      this.pendingIncomingRelay.push(payload)
      this.pendingIncomingRelayBytes += approxBytes
      return
    }
    this.deliverIncomingRelay(payload)
  }

  private deliverIncomingRelay(payload: Partial<RelayPayload>): void {
    if (payload.connectionId !== this.connectionId
      || payload.targetDeviceId !== this.options.deviceId
      || !Number.isSafeInteger(payload.counter)
      || payload.counter! <= this.lastReceivedCounter
      || typeof payload.ciphertext !== 'string') {
      throw new Error('Received a relay frame for an unknown connection')
    }
    this.lastReceivedCounter = payload.counter!
    const data = fromBase64Url(payload.ciphertext)
    this.bytesReceived += data.byteLength
    this.emit(data)
  }

  private async openDataSocket(assignment: DshRelayAssignment, controlSocket: WebSocket): Promise<void> {
    if (this.connectionId === undefined || this.dataSocket !== undefined) return
    const socket = this.options.createSocket?.(assignment.relayEndpoint) ?? new WebSocket(assignment.relayEndpoint)
    socket.binaryType = 'arraybuffer'
    this.dataSocket = socket
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (error?: Error): void => {
        if (settled) return
        settled = true
        if (this.abortDataAttach === abortAttach) this.abortDataAttach = undefined
        if (this.dataAttachTimer !== undefined) {
          clearTimeout(this.dataAttachTimer)
          this.dataAttachTimer = undefined
        }
        if (error === undefined) resolve()
        else reject(error)
      }
      const abortAttach = (error: Error): void => settle(error)
      this.abortDataAttach = abortAttach
      this.dataAttachTimer = setTimeout(() => {
        if (this.dataSocket !== socket) return
        this.retireDataSocket(socket)
        settle(Object.assign(new Error('Relay data attach timed out'), { code: 'SERVER_UNREACHABLE' }))
      }, this.options.handshakeTimeoutMs ?? 15_000)

      socket.onopen = () => {
        if (this.dataSocket !== socket || this.socket !== controlSocket || this.connectionId === undefined) return
        try {
          socket.send(encodeDshFrame(createDshFrame('relay.attach', {
            connectionId: this.connectionId,
            deviceId: this.options.deviceId,
            peerDeviceId: this.options.targetDeviceId,
            ticket: assignment.relayTicket,
          } satisfies DshRelayAttachPayload), this.controlFrameLimits))
        } catch (error) {
          this.retireDataSocket(socket)
          settle(error instanceof Error ? error : new Error('Failed to send relay.attach'))
        }
      }

      socket.onmessage = event => {
        if (this.dataSocket !== socket) return
        this.lastDataHeard = this.now()
        this.dataWakeGraceUntil = 0
        try {
          if (typeof event.data !== 'string') throw new Error('Relay data frames must be text JSON')
          const frame = decodeDshFrame(event.data, this.controlFrameLimits, 'relay-data')
          if (frame.type === 'relay.ready') {
            if (frame.payload.connectionId !== this.connectionId
              || (assignment.relayEpoch !== undefined && frame.payload.epoch !== assignment.relayEpoch)) {
              throw new Error('Relay data attach assignment mismatch')
            }
            this.dataReady = true
            this.lastDataHeard = this.now()
            this.dataWakeGraceUntil = 0
            settle()
            return
          }
          if (frame.type === 'ping') {
            socket.send(encodeDshFrame(createDshFrame('pong', frame.payload), this.controlFrameLimits))
            return
          }
          if (frame.type === 'pong') return
          if (frame.type === 'relay') {
            if (!this.dataReady) throw new Error('Relay data frame received before relay.ready')
            this.acceptIncomingRelay(frame.payload as Partial<RelayPayload>)
            return
          }
          if (frame.type === 'relay.detach' || frame.type === 'error') {
            const msg = typeof frame.payload.message === 'string' && frame.payload.message !== ''
              ? frame.payload.message
              : 'Relay data channel detached'
            const err = Object.assign(new Error(msg), { code: 'SERVER_UNREACHABLE' })
            if (!settled) {
              this.retireDataSocket(socket)
              settle(err)
            } else {
              this.failConnection(err)
            }
          }
        } catch (error) {
          const err = error instanceof Error ? error : new Error('Invalid Relay data frame')
          if (!settled) {
            this.retireDataSocket(socket)
            settle(err)
          } else {
            this.failConnection(err)
          }
        }
      }

      socket.onerror = () => {
        if (this.dataSocket !== socket) return
        const err = Object.assign(new Error('Relay data socket failed'), { code: 'SERVER_UNREACHABLE' })
        if (!settled) {
          this.retireDataSocket(socket)
          settle(err)
        } else {
          this.failConnection(err)
        }
      }

      socket.onclose = () => {
        if (this.dataSocket !== socket) return
        const err = Object.assign(new Error('Relay data socket closed'), { code: 'SERVER_UNREACHABLE' })
        this.retireDataSocket(socket)
        if (!settled) settle(err)
        else this.failConnection(err)
      }
    })
  }

  private retireDataSocket(target?: WebSocket): void {
    const socket = target ?? this.dataSocket
    if (socket === undefined) return
    if (this.dataSocket === socket) {
      this.dataSocket = undefined
      this.dataReady = false
      if (this.dataAttachTimer !== undefined) {
        clearTimeout(this.dataAttachTimer)
        this.dataAttachTimer = undefined
      }
      const abort = this.abortDataAttach
      this.abortDataAttach = undefined
      abort?.(Object.assign(new Error('Relay data socket closed'), { code: 'SERVER_UNREACHABLE' }))
    }
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    try { socket.close() } catch {}
  }

  private sendControl(type: string, payload: unknown): void {
    if (this.socket?.readyState !== 1) throw new Error('relay control socket is not open')
    this.socket.send(encodeDshFrame(createDshFrame(type, payload), this.controlFrameLimits))
  }

  private finishConnection(): void {
    this.clearHandshake()
    this.readyResolve?.()
    this.readyResolve = undefined
    this.readyReject = undefined
  }

  private notifyServerAuthError(code: string, message: string, dshCode?: string): void {
    try { this.options.onAuthError?.(code, message, dshCode !== undefined ? { dshCode } : undefined) } catch {}
  }

  private failConnection(error: Error, clearRoute = true): void {
    this.clearHandshake()
    if (clearRoute) {
      clearDshClientRouteCache(this.serverUrl, this.options.targetDeviceId)
    }
    const reject = this.readyReject
    this.readyResolve = undefined
    this.readyReject = undefined
    if (reject === undefined) {
      const end = this.endCurrent
      if (end !== undefined) { end(error); return }
      this.closeReason = error
      this.retireDataSocket()
      try { this.socket?.close() } catch {}
      this.socket = undefined
      this.connectionId = undefined
      return
    }
    reject(error)
    const end = this.endCurrent
    if (end !== undefined) { end(undefined, false); return }
    this.retireDataSocket()
    try { this.socket?.close() } catch {}
    this.socket = undefined
    this.connectionId = undefined
  }

  private clearHandshake(): void {
    if (this.handshakeTimer !== undefined) clearTimeout(this.handshakeTimer)
    this.handshakeTimer = undefined
  }
}
