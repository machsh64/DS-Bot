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
  type DshConnectIncomingPayload,
  type DshFrame,
  type DshHelloAckPayload,
  type DshHelloPayload,
  type DshRelayAssignment,
  type DshRelayAttachPayload,
  type DshTransportSelectedPayload,
} from './dsh-frames.ts'
import { isRelayBackoffCode, relayErrorMessage } from './errors.ts'
import {
  PROTOCOL_VERSION,
  RELAY_CAPABILITY,
  SecureMessageCodec,
  acceptNegotiatedCapabilities,
  decodeMessageWithBinary,
  type ControlFrameByteLimits,
  type RelayPayload,
  type SecureHandshakePayload,
} from './frames.ts'
import {
  HostTunnelController,
  transitionHostStatus,
  type HostLinkStatus,
  type HostRequest,
  type HostTunnel,
} from './host-tunnels.ts'
import { dshDeviceIdFor, fromBase64Url, toBase64Url } from './keys.ts'
import { NoiseIkSession, createNoisePrologue } from './noise.ts'
import { BINARY_RPC_FEATURE, decodeHandshakeHello, encodeHandshakeHello, type HandshakeHello } from './pairing.ts'
import type { DeviceIdentity } from './secure-transport.ts'
import { closeSocketWithHardDeadline } from './socket-close.ts'
import {
  extractSocketCloseDetails,
  extractSocketErrorDetails,
  formatSocketCloseMessage,
  formatSocketErrorMessage,
  isNormalSocketClose,
  sanitizeRelayUrl,
  sanitizeSocketDiagnosticText,
  type HostLinkDiagnostic,
} from './socket-diagnostics.ts'

export interface DshHostAuthSnapshot {
  deviceId: string
  accessToken: string
}

export interface DshHostLinkOptions {
  serverUrl: string
  identity: DeviceIdentity
  getCredentials: (options?: { forceRefresh?: boolean; signal?: AbortSignal }) => DshHostAuthSnapshot | null | undefined | Promise<DshHostAuthSnapshot | null | undefined>
  onAuthError?: (code: string, message: string) => void
  name?: string
  clientVersion?: string
  admits(deviceId: string, identityKey: string): boolean
  authorize(deviceId: string, identityKey: string, hello: HandshakeHello): boolean | Promise<boolean>
  handle(method: string, params: unknown, request: HostRequest): Promise<unknown>
  createSocket?: (url: string) => WebSocket
  fetch?: typeof fetch
  maxTunnels?: number
  maxPendingTunnels?: number
  maxPendingTunnelsPerDevice?: number
  handshakeTimeoutMs?: number
  watchdogIntervalMs?: number
  retryMs?: readonly [number, number]
  onStatus?: (status: HostLinkStatus) => void
  onError?: (diagnostic: HostLinkDiagnostic) => void
  onReadyCount?: (count: number) => void
  now?: () => number
}

interface DshHostTunnel extends HostTunnel {
  relayAssignment?: DshRelayAssignment
  dataSocket?: WebSocket
  dataReady: boolean
  dataAttachTimer?: ReturnType<typeof setTimeout>
  lastDataHeard: number
  dataWakeGraceUntil: number
  pendingHandshake?: SecureHandshakePayload
}

const SERVER_SILENCE_MS = 75_000
const HOST_DATA_WAKE_GRACE_MS = 35_000
const HOST_WATCHDOG_INTERVAL_MS = 10_000
const HOST_PROBE_SILENCE_MS = 35_000
const HOST_PROBE_TIMEOUT_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 15_000
const SOCKET_CLOSE_DEADLINE_MS = 1_000

class TunnelError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * Host side of DSH Remote (`https://dsh.r2049.cn`).
 * Mirrors `HostLink`'s public interface so `phone.js` can swap official mode onto
 * DSH Remote without altering Noise IK E2EE, `DeviceRegistry`, `bot` RPC, or push.
 */
export class DshHostLink {
  private readonly serverUrl: string
  private readonly api: DshApiClient
  private readonly options: DshHostLinkOptions
  private readonly now: () => number
  private readonly tunnels: HostTunnelController<DshHostTunnel, WebSocket>
  private socket?: WebSocket
  private limits: ControlFrameByteLimits = {}
  private supportsRelayAttach = false
  private cachedRoute?: { route: DshGatewayRoute; at: number }
  private running = false
  private loopDone?: Promise<void>
  private wake?: () => void
  private endAttempt?: () => void
  private currentStatus: HostLinkStatus = 'stopped'
  private lastError?: string
  private lastErrorCode?: string
  private lastDiagnostic?: HostLinkDiagnostic
  private lastAuthError?: string
  private forceRefreshNext = false
  private currentAttemptToken?: string
  private lastRefreshedAccessToken?: string
  private immediateReconnect = false
  private readonly statusWaiters = new Set<() => void>()

  constructor(options: DshHostLinkOptions) {
    if (dshDeviceIdFor(options.identity.publicKey) !== options.identity.deviceId) {
      throw new Error('The computer\'s DSH device id does not match its identity key.')
    }
    this.serverUrl = normalizeDshServerUrl(options.serverUrl)
    this.options = options
    this.now = options.now ?? Date.now
    this.api = new DshApiClient(this.serverUrl, { fetch: options.fetch })
    this.tunnels = new HostTunnelController<DshHostTunnel, WebSocket>({
      maxTunnels: options.maxTunnels,
      maxPendingTunnels: options.maxPendingTunnels,
      maxPendingTunnelsPerDevice: options.maxPendingTunnelsPerDevice,
      dropTunnel: (tunnel, code) => this.dropTunnel(tunnel, code),
      getSocket: (tunnel) => (
        tunnel.relayAssignment !== undefined
          ? (tunnel.dataReady ? tunnel.dataSocket : undefined)
          : this.socket
      ),
      sendBinary: () => { throw new Error('DSH Remote uses JSON relay framing') },
      sendText: (socket, frame) => socket.send(frame),
      getLimits: () => this.limits,
      handle: (method, params, request) => this.options.handle(method, params, request),
      onReadyCount: options.onReadyCount,
    })
  }

  get status(): HostLinkStatus { return this.currentStatus }
  get error(): string | undefined { return this.lastError }
  get errorCode(): string | undefined { return this.lastErrorCode }
  get diagnostic(): HostLinkDiagnostic | undefined { return this.lastDiagnostic }
  get authError(): string | undefined { return this.lastAuthError }

  reconnectNow(): void {
    this.lastErrorCode = undefined
    this.lastAuthError = undefined
    this.forceRefreshNext = false
    this.currentAttemptToken = undefined
    this.lastRefreshedAccessToken = undefined
    this.cachedRoute = undefined
    if (!this.running) return
    this.immediateReconnect = true
    if (this.wake !== undefined) {
      this.wake()
      return
    }
    const socket = this.socket
    this.endAttempt?.()
    if (socket !== undefined) closeSocketWithHardDeadline(socket, 1000, 'reconnect', SOCKET_CLOSE_DEADLINE_MS)
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.loopDone = this.loop()
  }

  async stop(): Promise<void> {
    this.running = false
    this.wake?.()
    const socket = this.socket
    this.endAttempt?.()
    if (socket !== undefined) closeSocketWithHardDeadline(socket, 1000, 'stop', SOCKET_CLOSE_DEADLINE_MS)
    await this.loopDone
    this.loopDone = undefined
  }

  async waitOnline(timeoutMs = 10_000): Promise<void> {
    const started = this.now()
    while (this.currentStatus !== 'online') {
      const left = timeoutMs - (this.now() - started)
      if (left <= 0) throw new Error('The computer did not reach the Server in time.')
      await new Promise<void>(resolve => {
        const done = (): void => {
          clearTimeout(timer)
          this.statusWaiters.delete(done)
          resolve()
        }
        const timer = setTimeout(done, left)
        this.statusWaiters.add(done)
      })
    }
  }

  connectedDevices(): string[] {
    return this.tunnels.connectedDevices()
  }

  disconnect(deviceId: string): void {
    this.tunnels.disconnect(deviceId)
  }

  emit(event: string, data: unknown, forDevice?: (deviceId: string) => unknown): void {
    this.tunnels.emit(event, data, forDevice)
  }

  private setStatus(status: HostLinkStatus): void {
    try {
      transitionHostStatus(this.currentStatus, status, next => { this.currentStatus = next }, this.statusWaiters, this.options.onStatus)
    } catch {}
  }

  private reportDiagnostic(entry: Omit<HostLinkDiagnostic, 'at'>): void {
    const diagnostic: HostLinkDiagnostic = { ...entry, at: this.now() }
    this.lastDiagnostic = diagnostic
    try { this.options.onError?.(diagnostic) } catch {}
  }

  private async loop(): Promise<void> {
    const [min, max] = this.options.retryMs ?? [1_000, 60_000]
    let delay = min
    while (this.running) {
      this.immediateReconnect = false
      this.setStatus('connecting')
      const { reachedServer, reroute } = await this.connectOnce()
        .catch(() => ({ reachedServer: false, reroute: false }))
      this.dropAll()
      if (!this.running) break
      if (this.immediateReconnect) {
        this.immediateReconnect = false
        this.lastErrorCode = undefined
        this.lastAuthError = undefined
        delay = min
        continue
      }
      this.setStatus('offline')
      const capacityBackoff = isRelayBackoffCode(this.lastErrorCode)
      if (reachedServer && !capacityBackoff) delay = min
      if (capacityBackoff) delay = Math.min(max, Math.max(delay, min * 5))
      const waitMs = this.forceRefreshNext || reroute
        ? min
        : (this.lastAuthError === 'ACCOUNT_AUTH_REQUIRED' || this.lastAuthError === 'ACCOUNT_AUTH_INVALID' || this.lastAuthError === 'DEVICE_REVOKED')
          ? max
          : delay
      await new Promise<void>(resolve => {
        const done = (): void => {
          clearTimeout(timer)
          if (this.wake === done) this.wake = undefined
          resolve()
        }
        const timer = setTimeout(done, waitMs * (0.8 + Math.random() * 0.4))
        this.wake = done
      })
      delay = (this.forceRefreshNext || reroute || this.immediateReconnect) ? min : Math.min(delay * 2, max)
    }
    this.setStatus('stopped')
  }

  private async connectOnce(): Promise<{ reachedServer: boolean; reroute: boolean }> {
    const forceRefresh = this.forceRefreshNext
    this.forceRefreshNext = false
    this.currentAttemptToken = undefined
    const preAbort = new AbortController()
    const abortPre = (): void => preAbort.abort()
    this.endAttempt = abortPre

    let creds: DshHostAuthSnapshot | null | undefined
    try {
      creds = await this.options.getCredentials({ forceRefresh, signal: preAbort.signal })
    } catch (error) {
      if (this.endAttempt === abortPre) this.endAttempt = undefined
      if (!this.running || this.immediateReconnect || preAbort.signal.aborted) {
        return { reachedServer: false, reroute: false }
      }
      const code = error instanceof DshApiError ? error.code : 'SERVER_UNREACHABLE'
      const msg = error instanceof Error ? error.message : String(error)
      this.recordAuthOrServerError(code, msg, { kind: 'error', accepted: false, url: sanitizeRelayUrl(this.serverUrl) })
      return { reachedServer: false, reroute: false }
    }
    if (!this.running || this.immediateReconnect || preAbort.signal.aborted) {
      if (this.endAttempt === abortPre) this.endAttempt = undefined
      return { reachedServer: false, reroute: false }
    }
    if (!creds || typeof creds.accessToken !== 'string' || creds.accessToken.trim() === '') {
      if (this.endAttempt === abortPre) this.endAttempt = undefined
      this.recordAuthOrServerError('ACCOUNT_AUTH_REQUIRED', 'Sign in with your DS Bot account to use this Relay Server.')
      return { reachedServer: false, reroute: false }
    }
    if (creds.deviceId !== this.options.identity.deviceId) {
      if (this.endAttempt === abortPre) this.endAttempt = undefined
      this.recordAuthOrServerError('ACCOUNT_AUTH_INVALID', 'Your DS Bot session is no longer valid. Sign in again.')
      return { reachedServer: false, reroute: false }
    }
    this.currentAttemptToken = creds.accessToken
    if (forceRefresh) {
      this.lastRefreshedAccessToken = creds.accessToken
    } else if (this.lastRefreshedAccessToken !== undefined && this.lastRefreshedAccessToken !== creds.accessToken) {
      // A newer access token was obtained (e.g. automatic expiry refresh or re-login),
      // so any prior single-token refresh failure no longer applies to this token.
      this.lastRefreshedAccessToken = undefined
    }

    let wsUrl: string
    try {
      const route = await this.resolveHostRoute(creds.accessToken, preAbort.signal)
      wsUrl = route.wsUrl
    } catch (error) {
      if (this.endAttempt === abortPre) this.endAttempt = undefined
      if (!this.running || this.immediateReconnect || preAbort.signal.aborted) {
        return { reachedServer: false, reroute: false }
      }
      this.cachedRoute = undefined
      if (error instanceof DshApiError) {
        // Explicit server-originated terminal auth codes (even on HTTP 401, e.g. DEVICE_REVOKED /
        // TOKEN_REVOKED) take precedence over 401 refresh retries; bare HTTP 403 / WAF / CDN
        // responses without a structured serverCode are never treated as terminal revocation.
        const mapped = isDshExplicitTerminalAuthError(error)
          ? error.code
          : error.status === 401
            ? 'AUTH_EXPIRED'
            : (error.serverCode === undefined && isDshTerminalAuthCode(error.code) ? 'SERVER_UNREACHABLE' : error.code)
        this.recordAuthOrServerError(mapped, error.message, { kind: 'error', accepted: false, url: sanitizeRelayUrl(this.serverUrl) })
      } else {
        const message = error instanceof Error ? error.message : 'Could not resolve relay gateway.'
        this.lastAuthError = undefined
        this.lastErrorCode = undefined
        this.lastError = message
        this.reportDiagnostic({ kind: 'error', message, accepted: false, url: sanitizeRelayUrl(this.serverUrl) })
      }
      return { reachedServer: false, reroute: false }
    }
    if (this.endAttempt === abortPre) this.endAttempt = undefined
    if (!this.running || this.immediateReconnect || preAbort.signal.aborted) {
      return { reachedServer: false, reroute: false }
    }

    const accessToken = creds.accessToken
    const sanitizedUrl = sanitizeRelayUrl(wsUrl)
    return await new Promise(resolve => {
      let accepted = false
      let reroute = false
      let ended = false
      let attemptReported = false
      let lastHeard = this.now()
      let lastTick = lastHeard
      let probeAt = 0
      let suspendGraceUsed = false
      let socket: WebSocket | undefined

      try {
        socket = this.options.createSocket?.(wsUrl) ?? new WebSocket(wsUrl)
        socket.binaryType = 'arraybuffer'
      } catch (error) {
        const info = extractSocketErrorDetails(error)
        const message = formatSocketErrorMessage(info)
        this.lastError = message
        this.reportDiagnostic({ kind: 'error', message, ...(info.code ? { code: info.code } : {}), accepted: false, url: sanitizedUrl })
        resolve({ reachedServer: false, reroute: false })
        return
      }

      this.socket = socket
      this.limits = {}
      this.supportsRelayAttach = false
      let watchdog: ReturnType<typeof setInterval> | undefined

      const end = (): void => {
        if (ended) return
        ended = true
        if (watchdog !== undefined) clearInterval(watchdog)
        socket.onopen = null
        socket.onmessage = null
        socket.onerror = null
        socket.onclose = null
        if (this.socket === socket) this.socket = undefined
        if (this.endAttempt === end) this.endAttempt = undefined
        if (!accepted || reroute) this.cachedRoute = undefined
        resolve({ reachedServer: accepted, reroute })
      }
      this.endAttempt = end

      const closeAndEnd = (): void => {
        end()
        closeSocketWithHardDeadline(socket, 1000, 'close', SOCKET_CLOSE_DEADLINE_MS)
      }

      const reportProtocolError = (error: unknown): void => {
        const rawMessage = error instanceof Error ? error.message : String(error)
        const message = sanitizeSocketDiagnosticText(rawMessage) || 'The Server rejected the connection.'
        this.lastAuthError = undefined
        this.lastErrorCode = undefined
        this.lastError = message
        attemptReported = true
        this.reportDiagnostic({ kind: 'protocol', message, accepted, url: sanitizedUrl })
        closeAndEnd()
      }

      const probeServer = (now: number): void => {
        if (this.socket !== socket || socket.readyState !== 1) {
          closeAndEnd()
          return
        }
        probeAt = now
        try {
          this.sendControl('ping', { nonce: String(now) })
        } catch {
          this.lastError = 'The Server connection failed.'
          attemptReported = true
          this.reportDiagnostic({ kind: 'error', message: this.lastError, accepted, url: sanitizedUrl })
          closeAndEnd()
        }
      }

      const watchdogIntervalMs = this.options.watchdogIntervalMs ?? HOST_WATCHDOG_INTERVAL_MS
      const suspendJumpMs = Math.max(HOST_WATCHDOG_INTERVAL_MS * 3, watchdogIntervalMs * 3)
      watchdog = setInterval(() => {
        const now = this.now()
        const tickGap = now - lastTick
        lastTick = now
        if (!accepted) {
          if (now - lastHeard > SERVER_SILENCE_MS) {
            this.lastError = 'The Server did not answer in time.'
            attemptReported = true
            this.reportDiagnostic({ kind: 'watchdog', code: 'HANDSHAKE_TIMEOUT', message: this.lastError, accepted: false, url: sanitizedUrl })
            closeAndEnd()
          }
          return
        }
        if (tickGap >= suspendJumpMs && !suspendGraceUsed) {
          suspendGraceUsed = true
          // Grant active Data WS tunnels a wake grace window (~35s, covering one ~25s
          // server heartbeat plus jitter) before enforcing SERVER_SILENCE_MS so a
          // still-live data channel is not dropped immediately on host resume.
          const wakeGraceUntil = now + HOST_DATA_WAKE_GRACE_MS
          for (const tunnel of [...this.tunnels.readyTunnels.values(), ...this.tunnels.pendingTunnels.values()]) {
            if (!tunnel.dataReady || tunnel.dataSocket === undefined) continue
            tunnel.dataWakeGraceUntil = Math.max(tunnel.dataWakeGraceUntil, wakeGraceUntil)
          }
          probeServer(now)
          return
        }
        if (probeAt > 0) {
          if (now - Math.max(lastHeard, probeAt) >= HOST_PROBE_TIMEOUT_MS) {
            this.lastError = 'The Server stopped answering.'
            attemptReported = true
            this.reportDiagnostic({ kind: 'watchdog', code: 'PING_TIMEOUT', message: this.lastError, accepted: true, url: sanitizedUrl })
            closeAndEnd()
            return
          }
        } else if (now - lastHeard >= HOST_PROBE_SILENCE_MS) {
          probeServer(now)
        }
        // Monitor active independent Relay Data WebSockets for half-open drops:
        // Relay Data nodes send server-initiated `ping` (~25s) rather than answering
        // client-initiated `ping`, so treat missing data-plane traffic/heartbeats past
        // SERVER_SILENCE_MS (75s) as a dead tunnel without sending unsolicited client pings.
        for (const tunnel of [...this.tunnels.readyTunnels.values(), ...this.tunnels.pendingTunnels.values()]) {
          if (!tunnel.dataReady || tunnel.dataSocket === undefined) continue
          const silentExpired = now >= tunnel.dataWakeGraceUntil && now - tunnel.lastDataHeard >= SERVER_SILENCE_MS
          if (tunnel.dataSocket.readyState !== 1 || silentExpired) {
            this.dropTunnel(tunnel, undefined)
          }
        }
      }, watchdogIntervalMs)
      ;(watchdog as { unref?: () => void }).unref?.()

      socket.onopen = () => {
        if (this.socket !== socket || socket.readyState !== 1) return
        try {
          this.sendControl('hello', {
            role: 'host',
            deviceId: this.options.identity.deviceId,
            accessToken,
            protocols: [PROTOCOL_VERSION],
            capabilities: [...DSH_CONTROL_CAPABILITIES],
            clientVersion: this.options.clientVersion ?? 'ds-bot',
          } satisfies DshHelloPayload)
        } catch (error) {
          reportProtocolError(error)
        }
      }

      socket.onmessage = event => {
        lastHeard = this.now()
        probeAt = 0
        suspendGraceUsed = false
        if (typeof event.data !== 'string') {
          reportProtocolError(new Error('Control frames must be text.'))
          return
        }
        let frame: DshFrame
        try {
          frame = decodeDshFrame(event.data, this.limits, 'control')
        } catch (error) {
          reportProtocolError(error)
          return
        }
        if (frame.type === 'hello.ack') {
          try {
            this.acceptHello(frame.payload as Partial<DshHelloAckPayload>)
          } catch (error) {
            reportProtocolError(error)
            return
          }
          accepted = true
          attemptReported = false
          this.lastError = undefined
          this.lastErrorCode = undefined
          this.lastDiagnostic = undefined
          this.lastAuthError = undefined
          this.forceRefreshNext = false
          this.lastRefreshedAccessToken = undefined
          this.setStatus('online')
          return
        }
        if (!accepted) {
          if (frame.type === 'error') {
            const payload = frame.payload as { code?: unknown; message?: unknown }
            const code = typeof payload.code === 'string' && payload.code !== '' ? payload.code : 'AUTH_INVALID'
            const rawMessage = typeof payload.message === 'string' ? payload.message : undefined
            attemptReported = true
            this.recordAuthOrServerError(code, rawMessage, { kind: 'protocol', accepted: false, url: sanitizedUrl })
            closeAndEnd()
            return
          }
          reportProtocolError(new Error('The Server did not answer hello first.'))
          return
        }
        let shouldClose = false
        try {
          shouldClose = this.handleFrame(frame, sanitizedUrl)
        } catch (error) {
          reportProtocolError(error)
          return
        }
        if (shouldClose) {
          attemptReported = true
          closeAndEnd()
        }
      }

      socket.onerror = event => {
        if (!this.running || this.immediateReconnect) { end(); return }
        if (ended || attemptReported) return
        const info = extractSocketErrorDetails(event)
        const message = formatSocketErrorMessage(info)
        this.lastAuthError = undefined
        this.lastErrorCode = undefined
        this.lastError = message
        attemptReported = true
        this.reportDiagnostic({
          kind: 'error',
          message,
          ...(info.code ? { code: info.code } : {}),
          ...(info.detail ? { detail: info.detail } : {}),
          accepted,
          url: sanitizedUrl,
        })
        end()
        closeSocketWithHardDeadline(socket, 1000, 'error', SOCKET_CLOSE_DEADLINE_MS)
      }

      socket.onclose = event => {
        if (!this.running || this.immediateReconnect) { end(); return }
        const closeInfo = extractSocketCloseDetails(event)
        if (closeInfo.closeCode === 1013 && closeInfo.closeReason === 'rediscover gateway') {
          reroute = true
          this.cachedRoute = undefined
          end()
          return
        }
        if (!attemptReported) {
          if (closeInfo.closeCode === 4004) {
            attemptReported = true
            this.recordAuthOrServerError('DEVICE_REVOKED', 'This computer was disconnected from the official relay. Sign in again.', {
              kind: 'close',
              closeCode: 4004,
              closeReason: closeInfo.closeReason,
              wasClean: closeInfo.wasClean,
              accepted,
              url: sanitizedUrl,
            })
          } else if (closeInfo.closeCode === 4001) {
            attemptReported = true
            this.recordAuthOrServerError('AUTH_EXPIRED', 'Your DS Bot session expired. Sign in again.', {
              kind: 'close',
              closeCode: 4001,
              closeReason: closeInfo.closeReason,
              wasClean: closeInfo.wasClean,
              accepted,
              url: sanitizedUrl,
            })
          } else if (!accepted || !isNormalSocketClose(true, closeInfo)) {
            const message = formatSocketCloseMessage(closeInfo)
            this.lastAuthError = undefined
            this.lastErrorCode = undefined
            this.lastError = message
            attemptReported = true
            this.reportDiagnostic({
              kind: 'close',
              message,
              ...(closeInfo.closeCode !== undefined ? { code: `WS_CLOSE_${closeInfo.closeCode}`, closeCode: closeInfo.closeCode } : {}),
              ...(closeInfo.closeReason !== undefined ? { closeReason: closeInfo.closeReason } : {}),
              ...(closeInfo.wasClean !== undefined ? { wasClean: closeInfo.wasClean } : {}),
              accepted,
              url: sanitizedUrl,
            })
          }
        }
        end()
      }
    })
  }

  private async resolveHostRoute(accessToken: string, signal?: AbortSignal): Promise<DshGatewayRoute> {
    if (this.cachedRoute !== undefined && this.now() - this.cachedRoute.at < DSH_GATEWAY_CACHE_MS) {
      return this.cachedRoute.route
    }
    const route = await this.api.routeHost(accessToken, signal)
    this.cachedRoute = { route, at: this.now() }
    return route
  }

  private acceptHello(payload: Partial<DshHelloAckPayload>): void {
    if (payload.protocol !== PROTOCOL_VERSION) throw new Error('The Server chose an unsupported protocol.')
    const negotiated = acceptNegotiatedCapabilities(DSH_CONTROL_CAPABILITIES, payload.capabilities)
    if (!negotiated.includes(RELAY_CAPABILITY)) {
      throw new Error('The Server does not relay.')
    }
    this.supportsRelayAttach = negotiated.includes(DSH_RELAY_ATTACH_CAPABILITY)
    this.limits = sanitizeDshFrameLimits(payload)
  }

  private recordAuthOrServerError(
    code: string,
    rawMessage?: string,
    diag?: Omit<HostLinkDiagnostic, 'at' | 'message'>,
  ): void {
    const sanitizedCode = sanitizeSocketDiagnosticText(code, 64) || 'ERROR'
    const sanitizedRaw = typeof rawMessage === 'string' ? sanitizeSocketDiagnosticText(rawMessage) : ''
    let mappedAuth: string | undefined
    if (isDshAuthExpiredCode(sanitizedCode)) {
      const localSessionExpired = sanitizedCode === 'ACCOUNT_AUTH_EXPIRED' && this.currentAttemptToken === undefined
      const rejectedRefreshedToken = this.currentAttemptToken !== undefined
        && this.lastRefreshedAccessToken !== undefined
        && this.currentAttemptToken === this.lastRefreshedAccessToken
      if (localSessionExpired) {
        this.forceRefreshNext = false
        this.lastRefreshedAccessToken = undefined
        mappedAuth = 'ACCOUNT_AUTH_EXPIRED'
      } else if (!rejectedRefreshedToken) {
        this.forceRefreshNext = true
        mappedAuth = 'ACCOUNT_AUTH_EXPIRED'
      } else {
        this.forceRefreshNext = false
        this.lastRefreshedAccessToken = undefined
        mappedAuth = 'ACCOUNT_AUTH_INVALID'
      }
    } else if (sanitizedCode === 'DEVICE_REVOKED') {
      this.forceRefreshNext = false
      mappedAuth = 'DEVICE_REVOKED'
    } else if (sanitizedCode === 'ACCOUNT_AUTH_REQUIRED') {
      this.forceRefreshNext = false
      mappedAuth = 'ACCOUNT_AUTH_REQUIRED'
    } else if (isDshTerminalAuthCode(sanitizedCode)) {
      this.forceRefreshNext = false
      mappedAuth = 'ACCOUNT_AUTH_INVALID'
    } else {
      this.forceRefreshNext = false
      mappedAuth = undefined
    }
    const message = relayErrorMessage(mappedAuth ?? sanitizedCode, sanitizedRaw !== '' ? sanitizedRaw : undefined)
    this.lastErrorCode = mappedAuth ?? sanitizedCode
    this.lastError = message
    this.lastAuthError = mappedAuth
    if (diag !== undefined) {
      this.reportDiagnostic({ ...diag, code: this.lastErrorCode, message })
    }
    if (mappedAuth !== undefined) {
      try { this.options.onAuthError?.(mappedAuth, message) } catch {}
    }
  }

  private handleFrame(frame: DshFrame, sanitizedUrl: string): boolean {
    const payload = frame.payload as Record<string, unknown>
    if (frame.type === 'ping') { this.sendControl('pong', payload); return false }
    if (frame.type === 'pong') return false
    if (frame.type === 'connect.incoming') {
      this.incoming(payload as Partial<DshConnectIncomingPayload>)
      return false
    }
    if (frame.type === 'error') {
      if (typeof payload.connectionId === 'string') {
        const tunnel = this.tunnels.tunnelFor(payload.connectionId)
        if (tunnel !== undefined) this.dropTunnel(tunnel, undefined)
        return false
      }
      const code = typeof payload.code === 'string' && payload.code !== '' ? payload.code : 'ERROR'
      const rawMessage = typeof payload.message === 'string' ? payload.message : undefined
      this.recordAuthOrServerError(code, rawMessage, { kind: 'protocol', accepted: true, url: sanitizedUrl })
      return true
    }
    if (frame.type === 'transport.selected') {
      const selected = payload as Partial<DshTransportSelectedPayload>
      const tunnel = typeof selected.connectionId === 'string' ? this.tunnels.tunnelFor(selected.connectionId) : undefined
      if (tunnel === undefined) return false
      if (selected.transport !== 'relay') {
        this.dropTunnel(tunnel, 'TRANSPORT_UNSUPPORTED')
        return false
      }
      if (tunnel.relayAssignment !== undefined && tunnel.dataSocket === undefined && !tunnel.dataReady) {
        this.openDataSocket(tunnel)
      }
      if ((tunnel.relayAssignment === undefined || tunnel.dataReady) && tunnel.pendingHandshake !== undefined) {
        const pending = tunnel.pendingHandshake
        tunnel.pendingHandshake = undefined
        void this.completeHandshake(tunnel, pending)
      }
      return false
    }
    if (frame.type !== 'secure.handshake' && frame.type !== 'relay') return false
    const tunnel = typeof payload.connectionId === 'string' ? this.tunnels.tunnelFor(payload.connectionId) : undefined
    if (tunnel === undefined) return false
    try {
      if (payload.targetDeviceId !== this.options.identity.deviceId) {
        throw new TunnelError('INVALID_MESSAGE', 'Frame for another device.')
      }
      if (frame.type === 'secure.handshake') {
        this.handleHandshake(tunnel, payload as Partial<SecureHandshakePayload>)
      } else {
        if (tunnel.relayAssignment !== undefined && tunnel.dataReady) return false
        this.handleRelay(tunnel, payload as Partial<RelayPayload>)
      }
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'INVALID_MESSAGE')
    }
    return false
  }

  private incoming(payload: Partial<DshConnectIncomingPayload>): void {
    const { connectionId, clientDeviceId, clientIdentityKey } = payload
    if (typeof connectionId !== 'string' || connectionId.length === 0) return
    const reject = (code: string) => this.sendControl('connect.rejected', { connectionId, code, message: code })
    let validKey = false
    try { validKey = typeof clientIdentityKey === 'string' && dshDeviceIdFor(clientIdentityKey) === clientDeviceId } catch {}
    if (!validKey || this.tunnels.tunnelFor(connectionId) !== undefined) { reject('INVALID_MESSAGE'); return }
    let admitted = false
    try { admitted = this.options.admits(clientDeviceId!, clientIdentityKey!) === true } catch {}
    if (!admitted) { reject('NOT_PAIRED'); return }
    this.tunnels.makePendingRoom(clientDeviceId!)
    const { identity } = this.options
    const relayAssignment = this.supportsRelayAttach ? extractDshRelayAssignment(payload, this.serverUrl) : undefined
    const tunnel: DshHostTunnel = {
      connectionId,
      binaryRelay: false,
      binaryRpc: false,
      deviceId: clientDeviceId!,
      identityKey: clientIdentityKey!,
      noise: new NoiseIkSession({
        role: 'responder',
        localPrivateKey: identity.privateKey,
        localPublicKey: identity.publicKey,
        remotePublicKey: clientIdentityKey!,
        prologue: createNoisePrologue(connectionId, identity.deviceId, clientDeviceId!),
      }),
      stage: 'accepted',
      incoming: new SecureMessageCodec(),
      outgoing: new SecureMessageCodec(),
      counter: 0,
      lastCounter: -1,
      sendTail: Promise.resolve(),
      calls: new Map(),
      relayAssignment,
      dataReady: false,
      lastDataHeard: this.now(),
      dataWakeGraceUntil: 0,
    }
    const handshakeTimeoutMs = this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
    if (Number.isFinite(handshakeTimeoutMs) && handshakeTimeoutMs > 0) {
      tunnel.handshakeTimer = setTimeout(() => {
        tunnel.handshakeTimer = undefined
        if (tunnel.stage !== 'ready') this.dropTunnel(tunnel, 'HANDSHAKE_TIMEOUT')
      }, handshakeTimeoutMs)
      ;(tunnel.handshakeTimer as { unref?: () => void }).unref?.()
    }
    this.tunnels.pendingTunnels.set(connectionId, tunnel)
    this.sendControl('connect.accepted', { connectionId })
    if (relayAssignment !== undefined) {
      this.openDataSocket(tunnel)
    }
  }

  private openDataSocket(tunnel: DshHostTunnel): void {
    const assignment = tunnel.relayAssignment
    if (assignment === undefined || tunnel.dataSocket !== undefined) return
    let dataSocket: WebSocket
    try {
      dataSocket = this.options.createSocket?.(assignment.relayEndpoint) ?? new WebSocket(assignment.relayEndpoint)
      dataSocket.binaryType = 'arraybuffer'
    } catch {
      this.dropTunnel(tunnel, 'DATA_ATTACH_FAILED')
      return
    }
    tunnel.dataSocket = dataSocket
    const attachTimeoutMs = this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
    if (Number.isFinite(attachTimeoutMs) && attachTimeoutMs > 0) {
      tunnel.dataAttachTimer = setTimeout(() => {
        tunnel.dataAttachTimer = undefined
        if (tunnel.dataSocket === dataSocket && !tunnel.dataReady) {
          this.dropTunnel(tunnel, 'DATA_ATTACH_TIMEOUT')
        }
      }, attachTimeoutMs)
      ;(tunnel.dataAttachTimer as { unref?: () => void }).unref?.()
    }
    dataSocket.onopen = () => {
      if (tunnel.dataSocket !== dataSocket || this.tunnels.tunnelFor(tunnel.connectionId) !== tunnel) return
      try {
        dataSocket.send(encodeDshFrame(createDshFrame('relay.attach', {
          connectionId: tunnel.connectionId,
          deviceId: this.options.identity.deviceId,
          peerDeviceId: tunnel.deviceId,
          ticket: assignment.relayTicket,
        } satisfies DshRelayAttachPayload), this.limits))
      } catch {
        this.dropTunnel(tunnel, 'DATA_ATTACH_FAILED')
      }
    }
    dataSocket.onmessage = event => {
      if (tunnel.dataSocket !== dataSocket || this.tunnels.tunnelFor(tunnel.connectionId) !== tunnel) return
      tunnel.lastDataHeard = this.now()
      tunnel.dataWakeGraceUntil = 0
      try {
        if (typeof event.data !== 'string') throw new TunnelError('INVALID_MESSAGE', 'Relay data frames must be text.')
        const frame = decodeDshFrame(event.data, this.limits, 'relay-data')
        if (frame.type === 'relay.ready') {
          if (frame.payload.connectionId !== tunnel.connectionId
            || (assignment.relayEpoch !== undefined && frame.payload.epoch !== assignment.relayEpoch)) {
            throw new TunnelError('INVALID_MESSAGE', 'Relay data assignment mismatch.')
          }
          if (tunnel.dataAttachTimer !== undefined) {
            clearTimeout(tunnel.dataAttachTimer)
            tunnel.dataAttachTimer = undefined
          }
          tunnel.dataReady = true
          if (tunnel.pendingHandshake !== undefined) {
            const pending = tunnel.pendingHandshake
            tunnel.pendingHandshake = undefined
            void this.completeHandshake(tunnel, pending)
          }
          return
        }
        if (frame.type === 'ping') {
          dataSocket.send(encodeDshFrame(createDshFrame('pong', frame.payload), this.limits))
          return
        }
        if (frame.type === 'pong') return
        if (frame.type === 'relay') {
          if (!tunnel.dataReady) throw new TunnelError('INVALID_MESSAGE', 'Relay data frame received before relay.ready.')
          if (frame.payload.targetDeviceId !== this.options.identity.deviceId) {
            throw new TunnelError('INVALID_MESSAGE', 'Frame for another device.')
          }
          this.handleRelay(tunnel, frame.payload as Partial<RelayPayload>)
          return
        }
        if (frame.type === 'relay.detach' || frame.type === 'error') {
          this.dropTunnel(tunnel, undefined)
        }
      } catch (error) {
        this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'INVALID_MESSAGE')
      }
    }
    dataSocket.onerror = () => {
      if (tunnel.dataSocket === dataSocket) this.dropTunnel(tunnel, tunnel.dataReady ? undefined : 'DATA_ATTACH_FAILED')
    }
    dataSocket.onclose = () => {
      if (tunnel.dataSocket === dataSocket) this.dropTunnel(tunnel, tunnel.dataReady ? undefined : 'DATA_ATTACH_FAILED')
    }
  }

  private handleHandshake(tunnel: DshHostTunnel, payload: Partial<SecureHandshakePayload>): void {
    if (tunnel.stage === 'ready') return
    if (payload.step !== 1 || tunnel.stage !== 'accepted' || typeof payload.data !== 'string') {
      throw new TunnelError('INVALID_MESSAGE', 'Handshake out of order.')
    }
    if (tunnel.relayAssignment !== undefined && !tunnel.dataReady) {
      if (tunnel.pendingHandshake === undefined) {
        tunnel.pendingHandshake = payload as SecureHandshakePayload
      }
      return
    }
    void this.completeHandshake(tunnel, payload as SecureHandshakePayload)
  }

  private async completeHandshake(tunnel: DshHostTunnel, payload: SecureHandshakePayload): Promise<void> {
    try {
      if (tunnel.stage !== 'accepted') return
      tunnel.stage = 'handshake'
      const hello = decodeHandshakeHello(tunnel.noise.readHandshake(fromBase64Url(payload.data)))
      if (!this.tunnels.reserveReadySlot(tunnel)) throw new TunnelError('HOST_BUSY', 'The computer has no free phone slot.')
      let allowed: boolean
      try {
        if (this.tunnels.pendingTunnels.get(tunnel.connectionId) !== tunnel) return
        allowed = await this.options.authorize(tunnel.deviceId, tunnel.identityKey, hello)
      } catch (error) {
        this.dropTunnel(tunnel, 'HANDSHAKE_FAILED')
        throw error
      }
      if (this.tunnels.pendingTunnels.get(tunnel.connectionId) !== tunnel) return
      if (!allowed) throw new TunnelError('NOT_PAIRED', 'The phone is not paired.')
      tunnel.binaryRpc = hello.features?.includes(BINARY_RPC_FEATURE) === true
      const replyHello: HandshakeHello = {
        ...(this.options.name === undefined ? {} : { name: this.options.name }),
        ...(tunnel.binaryRpc ? { features: [BINARY_RPC_FEATURE] } : {}),
      }
      const reply = tunnel.noise.writeHandshake(encodeHandshakeHello(replyHello))
      if (tunnel.handshakeTimer !== undefined) {
        clearTimeout(tunnel.handshakeTimer)
        tunnel.handshakeTimer = undefined
      }
      const replacing = [...this.tunnels.readyTunnels.values()].filter(existing => existing.deviceId === tunnel.deviceId)
      this.tunnels.pendingTunnels.delete(tunnel.connectionId)
      this.tunnels.releaseReadySlot(tunnel)
      tunnel.stage = 'ready'
      this.tunnels.readyTunnels.set(tunnel.connectionId, tunnel)
      // Send handshake step 2 over the Control WS BEFORE notifying ready count, because
      // `onReadyCount` may immediately emit live/replay frames onto the independent Data WS.
      this.sendControl('secure.handshake', {
        connectionId: tunnel.connectionId,
        targetDeviceId: tunnel.deviceId,
        step: 2,
        data: toBase64Url(reply),
      } satisfies SecureHandshakePayload)
      this.tunnels.notifyReadyCount()
      for (const existing of replacing) this.dropTunnel(existing, 'CONNECTION_REPLACED')
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'HANDSHAKE_FAILED')
    }
  }

  private handleRelay(tunnel: DshHostTunnel, payload: Partial<RelayPayload>): void {
    if (tunnel.stage !== 'ready'
      || payload.connectionId !== tunnel.connectionId
      || !Number.isSafeInteger(payload.counter)
      || payload.counter! <= tunnel.lastCounter
      || typeof payload.ciphertext !== 'string') {
      throw new TunnelError('INVALID_MESSAGE', 'Relay frame out of order.')
    }
    tunnel.lastCounter = payload.counter!
    const plain = tunnel.incoming.decode(tunnel.noise.decrypt(fromBase64Url(payload.ciphertext)))
    if (plain === undefined) return
    const { message, binary } = decodeMessageWithBinary(plain)
    void this.tunnels.serve(tunnel, message, binary)
  }

  private dropTunnel(tunnel: DshHostTunnel, code: string | undefined): void {
    const wasPending = this.tunnels.pendingTunnels.get(tunnel.connectionId) === tunnel
    const wasReady = this.tunnels.readyTunnels.get(tunnel.connectionId) === tunnel
    if (!wasPending && !wasReady) return
    if (tunnel.handshakeTimer !== undefined) {
      clearTimeout(tunnel.handshakeTimer)
      tunnel.handshakeTimer = undefined
    }
    if (tunnel.dataAttachTimer !== undefined) {
      clearTimeout(tunnel.dataAttachTimer)
      tunnel.dataAttachTimer = undefined
    }
    const dataSocket = tunnel.dataSocket
    tunnel.dataSocket = undefined
    tunnel.dataReady = false
    tunnel.pendingHandshake = undefined
    if (dataSocket !== undefined) {
      dataSocket.onopen = null
      dataSocket.onmessage = null
      dataSocket.onerror = null
      dataSocket.onclose = null
      closeSocketWithHardDeadline(dataSocket, 1000, 'drop', SOCKET_CLOSE_DEADLINE_MS)
    }
    this.tunnels.releaseReadySlot(tunnel)
    if (wasPending) this.tunnels.pendingTunnels.delete(tunnel.connectionId)
    if (wasReady) this.tunnels.readyTunnels.delete(tunnel.connectionId)
    if (wasReady) this.tunnels.notifyReadyCount()
    for (const controller of tunnel.calls.values()) controller.abort(new Error('The phone link closed.'))
    tunnel.calls.clear()
    tunnel.noise.destroy()
    tunnel.incoming.reset()
    tunnel.outgoing.reset()
    if (code !== undefined) {
      try { this.sendControl('connect.rejected', { connectionId: tunnel.connectionId, code, message: code }) } catch {}
    }
  }

  private dropAll(): void {
    for (const tunnel of [...this.tunnels.pendingTunnels.values(), ...this.tunnels.readyTunnels.values()]) {
      this.dropTunnel(tunnel, undefined)
    }
  }

  private sendControl(type: string, payload: unknown): void {
    if (this.socket?.readyState !== 1) throw new Error('The Server connection is not open.')
    this.socket.send(encodeDshFrame(createDshFrame(type, payload), this.limits))
  }
}
