import { clearRelayCapacityProbeCache, extractHttpCapacityCode, isRelayBackoffCode, probeRelayCapacity, relayErrorCodeFromText, relayErrorMessage } from './errors.ts'
import {
  PROTOCOL_VERSION,
  RELAY_BINARY_CAPABILITY,
  RELAY_CAPABILITY,
  SecureMessageCodec,
  acceptNegotiatedCapabilities,
  createControlFrame,
  decodeBinaryRelayFrame,
  decodeControlFrame,
  decodeMessageWithBinary,
  encodeControlFrame,
  uuidBytesToHex,
  uuidToBytes,
  type ConnectIncomingPayload,
  type ControlFrame,
  type ControlFrameByteLimits,
  type ControlFrameType,
  type HelloAckPayload,
  type HelloPayload,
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
import { deviceIdFor, fromBase64Url, toBase64Url } from './keys.ts'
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

export type { HostLinkStatus, HostRequest } from './host-tunnels.ts'
export type { HostLinkDiagnostic } from './socket-diagnostics.ts'

export interface HostLinkOptions {
  url: string
  identity: DeviceIdentity
  accessToken: string
  /** Optional cloud account JWT (or async provider) for auth-enabled Relay Servers. */
  accountToken?: string
  getAccountToken?: (options?: { forceRefresh?: boolean }) => string | undefined | Promise<string | undefined>
  onAuthError?: (code: string, message: string) => void
  name?: string
  /** Whether a device may start a handshake. */
  admits(deviceId: string, identityKey: string): boolean
  /** The final check, with what the phone sent inside the encrypted handshake. */
  authorize(deviceId: string, identityKey: string, hello: HandshakeHello): boolean | Promise<boolean>
  handle(method: string, params: unknown, request: HostRequest): Promise<unknown>
  createSocket?: (url: string) => WebSocket
  /** Optional fetch implementation for throttled capacity probing after pre-open upgrade failures. */
  fetch?: typeof fetch
  /** Whether to run a throttled `/v1/auth-info` capacity probe after pre-open upgrade failures (default true). */
  probeCapacity?: boolean
  maxTunnels?: number
  /** Half-open Noise handshakes across the Relay control channel; a full pool evicts the oldest. */
  maxPendingTunnels?: number
  /** Half-open Noise handshakes claiming one device; a full bucket evicts the oldest. */
  maxPendingTunnelsPerDevice?: number
  handshakeTimeoutMs?: number
  retryMs?: readonly [number, number]
  onStatus?: (status: HostLinkStatus) => void
  /** Called with sanitized diagnostics when a relay socket error, abnormal close, or timeout occurs. */
  onError?: (diagnostic: HostLinkDiagnostic) => void
  /**
   * Optional redactor applied to diagnostic text before length truncation for the copy
   * delivered to `onError` (keeps local `HostLink.error`/`diagnostic` intact while preventing
   * custom relay hostnames or paths from splitting across the truncation boundary).
   */
  redactDiagnosticText?: (text: string) => string
  /** How many phones hold a ready tunnel, fired on each change. */
  onReadyCount?: (count: number) => void
}

const SERVER_SILENCE_MS = 75_000
const HOST_WATCHDOG_INTERVAL_MS = 10_000
const HOST_PROBE_SILENCE_MS = 35_000
const HOST_PROBE_TIMEOUT_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 15_000
const SOCKET_CLOSE_DEADLINE_MS = 1_000
// Bounded grace window to capture the immediate CloseEvent (e.g. code 1006 on Node 24 undici)
// that follows an empty ErrorEvent without hanging on Node 22 sockets that never fire close.
const EMPTY_ERROR_CLOSE_GRACE_MS = 50

class TunnelError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * The computer's side of the link: it keeps one control connection to the Server,
 * answers phones as the Noise responder, and runs their calls. It sends a reply once
 * and never repeats a call.
 */
export class HostLink {
  private readonly options: HostLinkOptions
  private readonly tunnels: HostTunnelController<HostTunnel, WebSocket>
  private readonly tunnelsByHex = new Map<string, HostTunnel>()
  private socket?: WebSocket
  private limits: ControlFrameByteLimits = {}
  private serverBinaryRelay = false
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
  private immediateReconnect = false
  private readonly statusWaiters = new Set<() => void>()

  constructor(options: HostLinkOptions) {
    if (deviceIdFor(options.identity.publicKey) !== options.identity.deviceId) {
      throw new Error('The computer\'s device id does not match its identity key.')
    }
    this.options = options
    this.tunnels = new HostTunnelController({
      maxTunnels: options.maxTunnels,
      maxPendingTunnels: options.maxPendingTunnels,
      maxPendingTunnelsPerDevice: options.maxPendingTunnelsPerDevice,
      dropTunnel: (tunnel, code) => this.dropTunnel(tunnel, code),
      getSocket: () => this.socket,
      sendBinary: (socket, frame) => socket.send(frame),
      sendText: (socket, frame) => socket.send(frame),
      getLimits: () => this.limits,
      handle: (method, params, request) => this.options.handle(method, params, request),
      onReadyCount: options.onReadyCount,
    })
  }

  get status(): HostLinkStatus { return this.currentStatus }

  /** Why the last connect attempt failed, kept for surfaces that show 'offline'. */
  get error(): string | undefined { return this.lastError }

  /** Machine-readable Server error code for the last failure, when the Server sent one. */
  get errorCode(): string | undefined { return this.lastErrorCode }

  /** Structured sanitized details for the latest relay connection error or abnormal close. */
  get diagnostic(): HostLinkDiagnostic | undefined { return this.lastDiagnostic }

  /** Set when the Server rejected the cloud account token (e.g. ACCOUNT_AUTH_REQUIRED). */
  get authError(): string | undefined { return this.lastAuthError }

  /** Wakes or restarts the reconnect loop immediately, e.g. right after the user signs in or out. */
  reconnectNow(): void {
    this.lastErrorCode = undefined
    this.lastAuthError = undefined
    this.forceRefreshNext = false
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
    // A socket closed while it is still connecting may never report its close, so
    // the attempt is ended here too (before closing so synchronous close/error
    // callbacks cannot fire on stale handlers).
    this.endAttempt?.()
    if (socket !== undefined) closeSocketWithHardDeadline(socket, 1000, 'stop', SOCKET_CLOSE_DEADLINE_MS)
    await this.loopDone
    this.loopDone = undefined
  }

  async waitOnline(timeoutMs = 10_000): Promise<void> {
    const started = Date.now()
    while (this.currentStatus !== 'online') {
      const left = timeoutMs - (Date.now() - started)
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

  /** Phones with a finished handshake. */
  connectedDevices(): string[] {
    return this.tunnels.connectedDevices()
  }

  /** Ends every link of a device, for example when the user removes it. */
  disconnect(deviceId: string): void {
    this.tunnels.disconnect(deviceId)
  }

  /** Tells every connected phone that something changed. */
  emit(event: string, data: unknown, forDevice?: (deviceId: string) => unknown): void {
    this.tunnels.emit(event, data, forDevice)
  }

  private setStatus(status: HostLinkStatus): void {
    try {
      transitionHostStatus(this.currentStatus, status, next => { this.currentStatus = next }, this.statusWaiters, this.options.onStatus)
    } catch {}
  }

  private reportDiagnostic(entry: Omit<HostLinkDiagnostic, 'at'>, reportEntry: Omit<HostLinkDiagnostic, 'at'> = entry): void {
    const at = Date.now()
    const diagnostic: HostLinkDiagnostic = { ...entry, at }
    this.lastDiagnostic = diagnostic
    const delivered: HostLinkDiagnostic = reportEntry === entry ? diagnostic : { ...reportEntry, at }
    try { this.options.onError?.(delivered) } catch {}
  }

  private async loop(): Promise<void> {
    const [min, max] = this.options.retryMs ?? [1_000, 60_000]
    let delay = min
    while (this.running) {
      this.immediateReconnect = false
      this.setStatus('connecting')
      const { reachedServer, upgradeFailed, deferredDiagnostic } = await this.connectOnce()
        .catch(() => ({ reachedServer: false, upgradeFailed: false, deferredDiagnostic: undefined }))
      this.dropAll()
      if (!this.running) break
      if (this.immediateReconnect) {
        this.immediateReconnect = false
        this.lastErrorCode = undefined
        this.lastAuthError = undefined
        delay = min
        continue
      }
      let probedCapacity = false
      if (!reachedServer && upgradeFailed && this.lastErrorCode === undefined
        && this.options.probeCapacity !== false) {
        const probeController = new AbortController()
        const abortProbe = (): void => probeController.abort()
        this.endAttempt = abortProbe
        let probed: string | undefined
        try {
          probed = await probeRelayCapacity(this.options.url, {
            fetchFn: this.options.fetch,
            signal: probeController.signal,
          })
        } catch {
          probed = undefined
        } finally {
          if (this.endAttempt === abortProbe) this.endAttempt = undefined
        }
        if (!this.running) break
        if (this.immediateReconnect) {
          this.immediateReconnect = false
          this.lastErrorCode = undefined
          this.lastAuthError = undefined
          delay = min
          continue
        }
        if (probed !== undefined) {
          probedCapacity = true
          this.recordServerError(probed, undefined, {
            kind: 'error',
            accepted: false,
            url: sanitizeRelayUrl(this.options.url),
          })
        }
      }
      if (!probedCapacity && deferredDiagnostic !== undefined && this.running && !this.immediateReconnect) {
        this.lastError = deferredDiagnostic.localEntry.message
        this.reportDiagnostic(deferredDiagnostic.localEntry, deferredDiagnostic.reportEntry)
      }
      this.setStatus('offline')
      const capacityBackoff = isRelayBackoffCode(this.lastErrorCode)
      if (reachedServer && !capacityBackoff) delay = min
      if (capacityBackoff) delay = Math.min(max, Math.max(delay, min * 5))
      // Immediate retry once on ACCOUNT_AUTH_EXPIRED after triggering a forced refresh;
      // back off to max when sign-in is required so we do not hammer the Relay.
      const waitMs = this.forceRefreshNext
        ? min
        : (this.lastAuthError === 'ACCOUNT_AUTH_REQUIRED' || this.lastAuthError === 'ACCOUNT_AUTH_INVALID')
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
      delay = (this.forceRefreshNext || this.immediateReconnect) ? min : Math.min(delay * 2, max)
    }
    this.setStatus('stopped')
  }

  /** One control connection; resolves when it closes, with whether the Server accepted us. */
  private async connectOnce(): Promise<{
    reachedServer: boolean
    upgradeFailed: boolean
    deferredDiagnostic?: {
      localEntry: Omit<HostLinkDiagnostic, 'at'>
      reportEntry: Omit<HostLinkDiagnostic, 'at'>
    }
  }> {
    const forceRefresh = this.forceRefreshNext
    this.forceRefreshNext = false
    let prefetchedToken: string | undefined = this.options.accountToken
    if (this.options.getAccountToken !== undefined) {
      let aborted = false
      prefetchedToken = await new Promise<string | undefined>(resolve => {
        let settled = false
        const finish = (token: string | undefined): void => {
          if (settled) return
          settled = true
          if (this.endAttempt === abort) this.endAttempt = undefined
          resolve(token)
        }
        const abort = (): void => {
          aborted = true
          finish(undefined)
        }
        this.endAttempt = abort
        void Promise.resolve()
          .then(() => this.options.getAccountToken!({ forceRefresh }))
          .then(token => finish(token || this.options.accountToken))
          .catch(() => finish(this.options.accountToken))
      })
      if (aborted || !this.running || this.immediateReconnect) return { reachedServer: false, upgradeFailed: false }
    }
    return await new Promise(resolve => {
      let accepted = false
      let opened = false
      let ended = false
      let attemptReported = false
      let skipCapacityProbe = false
      let deferredDiagnostic: {
        localEntry: Omit<HostLinkDiagnostic, 'at'>
        reportEntry: Omit<HostLinkDiagnostic, 'at'>
      } | undefined
      let lastHeard = Date.now()
      let lastTick = lastHeard
      let probeAt = 0
      let suspendGraceUsed = false
      const sanitizedUrl = sanitizeRelayUrl(this.options.url)
      const redactPublic = this.options.redactDiagnosticText
      const reportOptions = redactPublic !== undefined ? { beforeTruncate: redactPublic } : undefined
      let socket: WebSocket | undefined
      try {
        socket = this.options.createSocket?.(this.options.url) ?? new WebSocket(this.options.url)
        socket.binaryType = 'arraybuffer'
      } catch (error) {
        if (socket !== undefined && socket !== null && typeof socket === 'object') {
          try { closeSocketWithHardDeadline(socket, 1000, 'error', SOCKET_CLOSE_DEADLINE_MS) } catch {}
        }
        if (this.running && !this.immediateReconnect) {
          const info = extractSocketErrorDetails(error)
          const rawFallback = safeErrorMessage(error)
          const fallbackDetail = sanitizeSocketDiagnosticText(rawFallback)
          const detail = info.detail ?? (fallbackDetail !== '' ? fallbackDetail : undefined)
          const message = formatSocketErrorMessage({
            ...(info.code !== undefined ? { code: info.code } : {}),
            ...(detail !== undefined ? { detail } : {}),
          })
          this.clearAuthError()
          this.lastErrorCode = undefined
          this.lastError = message
          const localEntry: Omit<HostLinkDiagnostic, 'at'> = {
            kind: 'error',
            message,
            ...(info.code !== undefined ? { code: info.code } : {}),
            ...(detail !== undefined ? { detail } : {}),
            accepted: false,
            url: sanitizedUrl,
          }
          let reportEntry = localEntry
          if (reportOptions !== undefined) {
            const pubInfo = extractSocketErrorDetails(error, reportOptions)
            const pubFallback = sanitizeSocketDiagnosticText(rawFallback, undefined, redactPublic)
            const pubDetail = pubInfo.detail ?? (pubFallback !== '' ? pubFallback : undefined)
            const pubMessage = formatSocketErrorMessage({
              ...(pubInfo.code !== undefined ? { code: pubInfo.code } : {}),
              ...(pubDetail !== undefined ? { detail: pubDetail } : {}),
            })
            reportEntry = {
              kind: 'error',
              message: pubMessage,
              ...(pubInfo.code !== undefined ? { code: pubInfo.code } : {}),
              ...(pubDetail !== undefined ? { detail: pubDetail } : {}),
              accepted: false,
              url: sanitizedUrl,
            }
          }
          this.reportDiagnostic(localEntry, reportEntry)
        }
        resolve({ reachedServer: false, upgradeFailed: false })
        return
      }
      this.socket = socket
      this.limits = {}
      this.serverBinaryRelay = false
      let watchdog: ReturnType<typeof setInterval> | undefined
      let errorCloseTimer: ReturnType<typeof setTimeout> | undefined
      let pendingEmptyError = false
      let provisionalEmptyError = false
      const clearPendingEmptyError = (): void => {
        pendingEmptyError = false
        provisionalEmptyError = false
        if (errorCloseTimer !== undefined) {
          clearTimeout(errorCloseTimer)
          errorCloseTimer = undefined
        }
      }
      const end = (): void => {
        if (ended) return
        ended = true
        if (watchdog !== undefined) clearInterval(watchdog)
        if (provisionalEmptyError && !attemptReported && this.lastDiagnostic === undefined) {
          this.lastError = undefined
        }
        clearPendingEmptyError()
        socket.onopen = null
        socket.onmessage = null
        socket.onerror = null
        socket.onclose = null
        if (this.socket === socket) this.socket = undefined
        if (this.endAttempt === end) this.endAttempt = undefined
        resolve({
          reachedServer: accepted,
          upgradeFailed: !opened && !skipCapacityProbe,
          ...(deferredDiagnostic !== undefined ? { deferredDiagnostic } : {}),
        })
      }
      let closing = false
      this.endAttempt = end
      // An error ends the attempt here: on Node 22's WebSocket, close() on a socket that
      // failed while connecting fires error again and no close, so it is called once.
      // When an ErrorEvent carries no detail/code (Node 24 undici), keep onclose attached
      // briefly so an immediate CloseEvent (e.g. code 1006) merges into one diagnostic.
      const finishEmptyError = (
        closeInfo?: ReturnType<typeof extractSocketCloseDetails>,
        closeEvent?: unknown,
      ): void => {
        if (!pendingEmptyError || ended || attemptReported || !this.running || this.immediateReconnect) return
        clearPendingEmptyError()
        const pubCloseInfo = closeEvent !== undefined && reportOptions !== undefined
          ? extractSocketCloseDetails(closeEvent, reportOptions)
          : closeInfo
        const reasonCode = relayErrorCodeFromText(closeInfo?.closeReason)
        if (reasonCode !== undefined) {
          attemptReported = true
          this.recordServerError(reasonCode, undefined, {
            kind: 'error',
            ...(closeInfo?.closeCode !== undefined ? { closeCode: closeInfo.closeCode } : {}),
            ...(closeInfo?.closeReason !== undefined ? { closeReason: closeInfo.closeReason } : {}),
            ...(pubCloseInfo?.closeReason !== undefined ? { reportCloseReason: pubCloseInfo.closeReason } : {}),
            ...(closeInfo?.wasClean !== undefined ? { wasClean: closeInfo.wasClean } : {}),
            accepted,
            url: sanitizedUrl,
          })
        } else {
          this.clearAuthError()
          this.lastErrorCode = undefined
          const message = formatSocketErrorMessage({}, closeInfo)
          attemptReported = true
          const localEntry: Omit<HostLinkDiagnostic, 'at'> = {
            kind: 'error',
            message,
            ...(closeInfo?.closeCode !== undefined ? { code: `WS_CLOSE_${closeInfo.closeCode}` } : {}),
            ...(closeInfo?.closeCode !== undefined ? { closeCode: closeInfo.closeCode } : {}),
            ...(closeInfo?.closeReason !== undefined ? { closeReason: closeInfo.closeReason } : {}),
            ...(closeInfo?.wasClean !== undefined ? { wasClean: closeInfo.wasClean } : {}),
            accepted,
            url: sanitizedUrl,
          }
          const reportEntry: Omit<HostLinkDiagnostic, 'at'> = pubCloseInfo === closeInfo
            ? localEntry
            : {
                kind: 'error',
                message: formatSocketErrorMessage({}, pubCloseInfo),
                ...(pubCloseInfo?.closeCode !== undefined ? { code: `WS_CLOSE_${pubCloseInfo.closeCode}` } : {}),
                ...(pubCloseInfo?.closeCode !== undefined ? { closeCode: pubCloseInfo.closeCode } : {}),
                ...(pubCloseInfo?.closeReason !== undefined ? { closeReason: pubCloseInfo.closeReason } : {}),
                ...(pubCloseInfo?.wasClean !== undefined ? { wasClean: pubCloseInfo.wasClean } : {}),
                accepted,
                url: sanitizedUrl,
              }
          if (
            !opened
            && this.options.probeCapacity !== false
            && this.lastErrorCode === undefined
            && closeInfo?.closeReason === undefined
            && closeInfo?.wasClean !== true
          ) {
            deferredDiagnostic = { localEntry, reportEntry }
          } else {
            if (!opened && (closeInfo?.closeReason !== undefined || closeInfo?.wasClean === true)) {
              skipCapacityProbe = true
            }
            this.lastError = message
            this.reportDiagnostic(localEntry, reportEntry)
          }
        }
        end()
        closeSocketWithHardDeadline(socket, 1000, 'error', SOCKET_CLOSE_DEADLINE_MS)
      }
      const closeAndEnd = (): void => {
        if (pendingEmptyError && !attemptReported) {
          finishEmptyError()
          return
        }
        closing = true
        end()
        closeSocketWithHardDeadline(socket, 1000, 'close', SOCKET_CLOSE_DEADLINE_MS)
      }
      const reportProtocolError = (error: unknown): void => {
        const info = extractSocketErrorDetails(error)
        const rawMessage = safeErrorMessage(error)
        const sanitized = sanitizeSocketDiagnosticText(rawMessage)
        const message = sanitized || (info.code ? `The Server rejected the connection (${info.code}).` : 'The Server rejected the connection.')
        this.clearAuthError()
        this.lastErrorCode = undefined
        this.lastError = message
        attemptReported = true
        const localEntry: Omit<HostLinkDiagnostic, 'at'> = {
          kind: 'protocol',
          message,
          ...(info.code !== undefined ? { code: info.code } : {}),
          accepted,
          url: sanitizedUrl,
        }
        let reportEntry = localEntry
        if (reportOptions !== undefined) {
          const pubInfo = extractSocketErrorDetails(error, reportOptions)
          const pubSanitized = sanitizeSocketDiagnosticText(rawMessage, undefined, redactPublic)
          const pubMessage = pubSanitized || (pubInfo.code ? `The Server rejected the connection (${pubInfo.code}).` : 'The Server rejected the connection.')
          reportEntry = {
            kind: 'protocol',
            message: pubMessage,
            ...(pubInfo.code !== undefined ? { code: pubInfo.code } : {}),
            accepted,
            url: sanitizedUrl,
          }
        }
        this.reportDiagnostic(localEntry, reportEntry)
        closeAndEnd()
      }
      const probeServer = (now: number): void => {
        if (this.socket !== socket || socket.readyState !== 1) {
          closeAndEnd()
          return
        }
        probeAt = now
        try {
          this.sendControl('ping', { nonce: now })
        } catch (error) {
          const info = extractSocketErrorDetails(error)
          const message = info.detail ? `The Server connection failed (${info.detail}).` : 'The Server connection failed.'
          this.clearAuthError()
          this.lastErrorCode = undefined
          this.lastError = message
          attemptReported = true
          const localEntry: Omit<HostLinkDiagnostic, 'at'> = {
            kind: 'error',
            message,
            ...(info.code !== undefined ? { code: info.code } : {}),
            ...(info.detail !== undefined ? { detail: info.detail } : {}),
            accepted,
            url: sanitizedUrl,
          }
          let reportEntry = localEntry
          if (reportOptions !== undefined) {
            const pubInfo = extractSocketErrorDetails(error, reportOptions)
            const pubMessage = pubInfo.detail ? `The Server connection failed (${pubInfo.detail}).` : 'The Server connection failed.'
            reportEntry = {
              kind: 'error',
              message: pubMessage,
              ...(pubInfo.code !== undefined ? { code: pubInfo.code } : {}),
              ...(pubInfo.detail !== undefined ? { detail: pubInfo.detail } : {}),
              accepted,
              url: sanitizedUrl,
            }
          }
          this.reportDiagnostic(localEntry, reportEntry)
          closeAndEnd()
        }
      }
      watchdog = setInterval(() => {
        // An observed empty onerror is already awaiting its immediate CloseEvent (<= 50 ms);
        // never let a concurrent watchdog tick cancel that grace timer and drop the error.
        if (pendingEmptyError) return
        const now = Date.now()
        const tickGap = now - lastTick
        lastTick = now
        if (!accepted) {
          if (now - lastHeard > SERVER_SILENCE_MS) {
            const message = 'The Server did not answer in time.'
            this.clearAuthError()
            this.lastErrorCode = undefined
            this.lastError = message
            attemptReported = true
            this.reportDiagnostic({ kind: 'watchdog', code: 'HANDSHAKE_TIMEOUT', message, accepted: false, url: sanitizedUrl })
            closeAndEnd()
          }
          return
        }
        if (tickGap >= HOST_WATCHDOG_INTERVAL_MS * 3 && !suspendGraceUsed) {
          suspendGraceUsed = true
          probeServer(now)
          return
        }
        if (probeAt > 0) {
          if (now - Math.max(lastHeard, probeAt) >= HOST_PROBE_TIMEOUT_MS) {
            const message = 'The Server stopped answering.'
            this.clearAuthError()
            this.lastErrorCode = undefined
            this.lastError = message
            attemptReported = true
            this.reportDiagnostic({ kind: 'watchdog', code: 'PING_TIMEOUT', message, accepted: true, url: sanitizedUrl })
            closeAndEnd()
          }
          return
        }
        if (now - lastHeard >= HOST_PROBE_SILENCE_MS) probeServer(now)
      }, HOST_WATCHDOG_INTERVAL_MS)
      ;(watchdog as { unref?: () => void }).unref?.()
      socket.onopen = () => {
        if (this.socket !== socket || socket.readyState !== 1) return
        opened = true
        try {
          this.sendControl('hello', {
            role: 'host',
            deviceId: this.options.identity.deviceId,
            identityKey: this.options.identity.publicKey,
            accessToken: this.options.accessToken,
            ...(prefetchedToken ? { accountToken: prefetchedToken } : {}),
            protocols: [PROTOCOL_VERSION],
            capabilities: [RELAY_CAPABILITY, RELAY_BINARY_CAPABILITY],
          } satisfies HelloPayload)
        } catch (error) {
          const info = extractSocketErrorDetails(error)
          const message = info.detail || 'Failed to send hello frame.'
          this.clearAuthError()
          this.lastErrorCode = undefined
          this.lastError = message
          attemptReported = true
          const localEntry: Omit<HostLinkDiagnostic, 'at'> = {
            kind: 'error',
            message,
            ...(info.code !== undefined ? { code: info.code } : {}),
            ...(info.detail !== undefined ? { detail: info.detail } : {}),
            accepted: false,
            url: sanitizedUrl,
          }
          let reportEntry = localEntry
          if (reportOptions !== undefined) {
            const pubInfo = extractSocketErrorDetails(error, reportOptions)
            reportEntry = {
              kind: 'error',
              message: pubInfo.detail || 'Failed to send hello frame.',
              ...(pubInfo.code !== undefined ? { code: pubInfo.code } : {}),
              ...(pubInfo.detail !== undefined ? { detail: pubInfo.detail } : {}),
              accepted: false,
              url: sanitizedUrl,
            }
          }
          this.reportDiagnostic(localEntry, reportEntry)
          closeAndEnd()
        }
      }
      socket.onmessage = event => {
        lastHeard = Date.now()
        probeAt = 0
        suspendGraceUsed = false
        if (typeof event.data !== 'string') {
          try {
            if (!accepted || !this.serverBinaryRelay) throw new Error('Control frames must be text.')
            const bytes = toUint8Array(event.data)
            if (bytes === undefined) throw new Error('Binary relay frame is invalid.')
            this.handleBinaryRelay(bytes)
          } catch (error) {
            reportProtocolError(error)
          }
          return
        }
        let frame: ControlFrame
        try {
          frame = decodeControlFrame(event.data, this.limits)
        } catch (error) {
          reportProtocolError(error)
          return
        }
        if (frame.type === 'hello.ack') {
          try {
            this.acceptHello(frame.payload as Partial<HelloAckPayload>)
          } catch (error) {
            reportProtocolError(error)
            return
          }
          clearPendingEmptyError()
          closing = false
          accepted = true
          attemptReported = false
          clearRelayCapacityProbeCache(this.options.url)
          this.lastError = undefined
          this.lastErrorCode = undefined
          this.lastDiagnostic = undefined
          this.lastAuthError = undefined
          this.forceRefreshNext = false
          // Run local status callback outside protocol error handling so user code throws
          // never disconnect an already-online socket or report a bogus protocol error.
          this.setStatus('online')
          return
        }
        if (!accepted) {
          if (frame.type === 'error') {
            const payload = frame.payload as { code?: unknown; message?: unknown }
            const code = typeof payload.code === 'string' && payload.code !== '' ? payload.code : 'AUTH_INVALID'
            const rawMessage = typeof payload.message === 'string' ? payload.message : undefined
            attemptReported = true
            this.recordServerError(code, rawMessage, {
              kind: 'protocol',
              accepted: false,
              url: sanitizedUrl,
            })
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
      socket.onerror = (event) => {
        if (!this.running || this.immediateReconnect) {
          end()
          return
        }
        if (ended || attemptReported || (closing && !pendingEmptyError)) return
        const info = extractSocketErrorDetails(event)
        const httpCode = extractHttpCapacityCode(event)
        if (pendingEmptyError) {
          if (httpCode === undefined && info.detail === undefined && info.code === undefined) return
          clearPendingEmptyError()
        }
        closing = true
        if (httpCode !== undefined) {
          const pubInfo = reportOptions !== undefined ? extractSocketErrorDetails(event, reportOptions) : info
          attemptReported = true
          this.recordServerError(httpCode, undefined, {
            kind: 'error',
            ...(info.detail !== undefined ? { detail: info.detail } : {}),
            ...(pubInfo.detail !== undefined ? { reportDetail: pubInfo.detail } : {}),
            accepted,
            url: sanitizedUrl,
          })
          end()
          closeSocketWithHardDeadline(socket, 1000, 'error', SOCKET_CLOSE_DEADLINE_MS)
          return
        }
        this.clearAuthError()
        this.lastErrorCode = undefined
        if (info.detail === undefined && info.code === undefined) {
          if (opened || this.options.probeCapacity === false) {
            this.lastError = formatSocketErrorMessage(info)
            provisionalEmptyError = true
          }
          pendingEmptyError = true
          errorCloseTimer = setTimeout(() => finishEmptyError(), EMPTY_ERROR_CLOSE_GRACE_MS)
          ;(errorCloseTimer as { unref?: () => void }).unref?.()
          return
        }
        const message = formatSocketErrorMessage(info)
        attemptReported = true
        const localEntry: Omit<HostLinkDiagnostic, 'at'> = {
          kind: 'error',
          message,
          ...(info.code !== undefined ? { code: info.code } : {}),
          ...(info.detail !== undefined ? { detail: info.detail } : {}),
          accepted,
          url: sanitizedUrl,
        }
        let reportEntry = localEntry
        if (reportOptions !== undefined) {
          const pubInfo = extractSocketErrorDetails(event, reportOptions)
          reportEntry = {
            kind: 'error',
            message: formatSocketErrorMessage(pubInfo),
            ...(pubInfo.code !== undefined ? { code: pubInfo.code } : {}),
            ...(pubInfo.detail !== undefined ? { detail: pubInfo.detail } : {}),
            accepted,
            url: sanitizedUrl,
          }
        }
        if (!opened && this.options.probeCapacity !== false && this.lastErrorCode === undefined && info.code === undefined) {
          deferredDiagnostic = { localEntry, reportEntry }
        } else {
          if (!opened) skipCapacityProbe = true
          this.lastError = message
          this.reportDiagnostic(localEntry, reportEntry)
        }
        end()
        closeSocketWithHardDeadline(socket, 1000, 'error', SOCKET_CLOSE_DEADLINE_MS)
      }
      socket.onclose = (event) => {
        if (!this.running || this.immediateReconnect) {
          end()
          return
        }
        const closeInfo = extractSocketCloseDetails(event)
        if (pendingEmptyError) {
          if (accepted && relayErrorCodeFromText(closeInfo.closeReason) === undefined && isNormalSocketClose(true, closeInfo)) {
            clearPendingEmptyError()
            this.lastError = undefined
            end()
            return
          }
          finishEmptyError(closeInfo, event)
          return
        }
        if (!attemptReported) {
          const pubCloseInfo = reportOptions !== undefined ? extractSocketCloseDetails(event, reportOptions) : closeInfo
          const reasonCode = relayErrorCodeFromText(closeInfo.closeReason)
          if (reasonCode !== undefined) {
            attemptReported = true
            this.recordServerError(reasonCode, undefined, {
              kind: 'close',
              ...(closeInfo.closeCode !== undefined ? { closeCode: closeInfo.closeCode } : {}),
              ...(closeInfo.closeReason !== undefined ? { closeReason: closeInfo.closeReason } : {}),
              ...(pubCloseInfo.closeReason !== undefined ? { reportCloseReason: pubCloseInfo.closeReason } : {}),
              ...(closeInfo.wasClean !== undefined ? { wasClean: closeInfo.wasClean } : {}),
              accepted,
              url: sanitizedUrl,
            })
          } else if (!accepted || !isNormalSocketClose(true, closeInfo)) {
            this.clearAuthError()
            this.lastErrorCode = undefined
            const message = formatSocketCloseMessage(closeInfo)
            attemptReported = true
            const localEntry: Omit<HostLinkDiagnostic, 'at'> = {
              kind: 'close',
              message,
              ...(closeInfo.closeCode !== undefined ? { code: `WS_CLOSE_${closeInfo.closeCode}` } : {}),
              ...(closeInfo.closeCode !== undefined ? { closeCode: closeInfo.closeCode } : {}),
              ...(closeInfo.closeReason !== undefined ? { closeReason: closeInfo.closeReason } : {}),
              ...(closeInfo.wasClean !== undefined ? { wasClean: closeInfo.wasClean } : {}),
              accepted,
              url: sanitizedUrl,
            }
            const reportEntry: Omit<HostLinkDiagnostic, 'at'> = pubCloseInfo === closeInfo
              ? localEntry
              : {
                  kind: 'close',
                  message: formatSocketCloseMessage(pubCloseInfo),
                  ...(pubCloseInfo.closeCode !== undefined ? { code: `WS_CLOSE_${pubCloseInfo.closeCode}` } : {}),
                  ...(pubCloseInfo.closeCode !== undefined ? { closeCode: pubCloseInfo.closeCode } : {}),
                  ...(pubCloseInfo.closeReason !== undefined ? { closeReason: pubCloseInfo.closeReason } : {}),
                  ...(pubCloseInfo.wasClean !== undefined ? { wasClean: pubCloseInfo.wasClean } : {}),
                  accepted,
                  url: sanitizedUrl,
                }
            if (
              !opened
              && this.options.probeCapacity !== false
              && this.lastErrorCode === undefined
              && closeInfo.closeReason === undefined
              && closeInfo.wasClean !== true
            ) {
              deferredDiagnostic = { localEntry, reportEntry }
            } else {
              if (!opened && (closeInfo.closeReason !== undefined || closeInfo.wasClean === true)) {
                skipCapacityProbe = true
              }
              this.lastError = message
              this.reportDiagnostic(localEntry, reportEntry)
            }
          }
        }
        end()
      }
    })
  }

  private acceptHello(payload: Partial<HelloAckPayload>): void {
    if (payload.protocol !== PROTOCOL_VERSION) throw new Error('The Server chose an unsupported protocol.')
    const negotiated = acceptNegotiatedCapabilities([RELAY_CAPABILITY, RELAY_BINARY_CAPABILITY], payload.capabilities)
    if (!negotiated.includes(RELAY_CAPABILITY)) {
      throw new Error('The Server does not relay.')
    }
    this.serverBinaryRelay = negotiated.includes(RELAY_BINARY_CAPABILITY)
    this.limits = { maxControlFrameBytes: payload.maxControlFrameBytes, maxRelayFrameBytes: payload.maxRelayFrameBytes }
  }

  private handleBinaryRelay(bytes: Uint8Array): void {
    const decoded = decodeBinaryRelayFrame(bytes, this.limits)
    const tunnel = this.tunnelsByHex.get(decoded.connectionIdHex)
    if (tunnel === undefined) return
    try {
      if (!tunnel.binaryRelay || tunnel.stage !== 'ready' || decoded.counter <= tunnel.lastCounter) {
        throw new TunnelError('INVALID_MESSAGE', 'Relay frame out of order.')
      }
      tunnel.lastCounter = decoded.counter
      const plain = tunnel.incoming.decode(tunnel.noise.decrypt(decoded.ciphertext))
      if (plain === undefined) return
      const { message, binary } = decodeMessageWithBinary(plain)
      void this.tunnels.serve(tunnel, message, binary)
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'INVALID_MESSAGE')
    }
  }

  private clearAuthError(): void {
    this.lastAuthError = undefined
    this.forceRefreshNext = false
  }

  private recordServerError(
    code: string,
    rawMessage?: string,
    diag?: {
      kind: HostLinkDiagnostic['kind']
      accepted: boolean
      url: string
      detail?: string
      reportDetail?: string
      closeCode?: number
      closeReason?: string
      reportCloseReason?: string
      wasClean?: boolean
    },
  ): void {
    const sanitizedCode = sanitizeSocketDiagnosticText(code, 64) || 'ERROR'
    const sanitizedRaw = typeof rawMessage === 'string' ? sanitizeSocketDiagnosticText(rawMessage) : ''
    const message = relayErrorMessage(sanitizedCode, sanitizedRaw !== '' ? sanitizedRaw : undefined)
    this.lastErrorCode = sanitizedCode
    this.lastError = message
    if (sanitizedCode === 'ACCOUNT_AUTH_EXPIRED') {
      this.forceRefreshNext = true
      this.lastAuthError = sanitizedCode
    } else if (sanitizedCode === 'ACCOUNT_AUTH_REQUIRED' || sanitizedCode === 'ACCOUNT_AUTH_INVALID') {
      this.forceRefreshNext = false
      this.lastAuthError = sanitizedCode
    } else {
      this.clearAuthError()
    }
    if (diag !== undefined) {
      const localEntry: Omit<HostLinkDiagnostic, 'at'> = {
        kind: diag.kind,
        code: sanitizedCode,
        message,
        ...(diag.detail !== undefined ? { detail: diag.detail } : {}),
        ...(diag.closeCode !== undefined ? { closeCode: diag.closeCode } : {}),
        ...(diag.closeReason !== undefined ? { closeReason: diag.closeReason } : {}),
        ...(diag.wasClean !== undefined ? { wasClean: diag.wasClean } : {}),
        accepted: diag.accepted,
        url: diag.url,
      }
      let reportEntry = localEntry
      const redactPublic = this.options.redactDiagnosticText
      if (redactPublic !== undefined) {
        const pubCode = sanitizeSocketDiagnosticText(code, 64, redactPublic) || 'ERROR'
        const pubRaw = typeof rawMessage === 'string' ? sanitizeSocketDiagnosticText(rawMessage, undefined, redactPublic) : ''
        const pubMessage = relayErrorMessage(pubCode, pubRaw !== '' ? pubRaw : undefined)
        const pubDetail = diag.reportDetail ?? (diag.detail !== undefined ? sanitizeSocketDiagnosticText(diag.detail, undefined, redactPublic) : undefined)
        const pubCloseReason = diag.reportCloseReason ?? (diag.closeReason !== undefined ? sanitizeSocketDiagnosticText(diag.closeReason, undefined, redactPublic) : undefined)
        reportEntry = {
          kind: diag.kind,
          code: pubCode,
          message: pubMessage,
          ...(pubDetail !== undefined && pubDetail !== '' ? { detail: pubDetail } : {}),
          ...(diag.closeCode !== undefined ? { closeCode: diag.closeCode } : {}),
          ...(pubCloseReason !== undefined && pubCloseReason !== '' ? { closeReason: pubCloseReason } : {}),
          ...(diag.wasClean !== undefined ? { wasClean: diag.wasClean } : {}),
          accepted: diag.accepted,
          url: diag.url,
        }
      }
      this.reportDiagnostic(localEntry, reportEntry)
    }
    if (sanitizedCode === 'ACCOUNT_AUTH_EXPIRED' || sanitizedCode === 'ACCOUNT_AUTH_REQUIRED' || sanitizedCode === 'ACCOUNT_AUTH_INVALID') {
      try { this.options.onAuthError?.(sanitizedCode, message) } catch {}
    }
  }

  private handleFrame(frame: ControlFrame, sanitizedUrl: string): boolean {
    const payload = frame.payload as Record<string, unknown>
    if (frame.type === 'ping') { this.sendControl('pong', payload); return false }
    if (frame.type === 'connect.incoming') { this.incoming(payload as Partial<ConnectIncomingPayload>); return false }
    if (frame.type === 'error') {
      if (typeof payload.connectionId === 'string') {
        const tunnel = this.tunnels.tunnelFor(payload.connectionId)
        if (tunnel !== undefined) this.dropTunnel(tunnel, undefined)
        return false
      }
      const code = typeof payload.code === 'string' && payload.code !== '' ? payload.code : 'ERROR'
      const rawMessage = typeof payload.message === 'string' ? payload.message : undefined
      this.recordServerError(code, rawMessage, {
        kind: 'protocol',
        accepted: true,
        url: sanitizedUrl,
      })
      return true
    }
    if (frame.type !== 'secure.handshake' && frame.type !== 'relay') return false
    const tunnel = typeof payload.connectionId === 'string' ? this.tunnels.tunnelFor(payload.connectionId) : undefined
    if (tunnel === undefined) return false
    try {
      if (payload.targetDeviceId !== this.options.identity.deviceId) throw new TunnelError('INVALID_MESSAGE', 'Frame for another device.')
      if (frame.type === 'secure.handshake') void this.handshake(tunnel, payload as Partial<SecureHandshakePayload>)
      else this.relay(tunnel, payload as Partial<RelayPayload>)
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'INVALID_MESSAGE')
    }
    return false
  }

  private incoming(payload: Partial<ConnectIncomingPayload>): void {
    const { connectionId, clientDeviceId, clientIdentityKey } = payload
    if (typeof connectionId !== 'string' || connectionId.length === 0) return
    const reject = (code: string) => this.sendControl('connect.rejected', { connectionId, code, message: code })
    let validKey = false
    try { validKey = typeof clientIdentityKey === 'string' && deviceIdFor(clientIdentityKey) === clientDeviceId } catch {}
    if (!validKey || this.tunnels.tunnelFor(connectionId) !== undefined) { reject('INVALID_MESSAGE'); return }
    let admitted = false
    try { admitted = this.options.admits(clientDeviceId!, clientIdentityKey!) === true } catch {}
    if (!admitted) { reject('NOT_PAIRED'); return }
    this.tunnels.makePendingRoom(clientDeviceId!)
    const { identity } = this.options
    const idBytes = this.serverBinaryRelay && payload.binary === true ? uuidToBytes(connectionId) : undefined
    const idHex = idBytes === undefined ? undefined : uuidBytesToHex(idBytes)
    const tunnel: HostTunnel = {
      connectionId,
      connectionIdBytes: idBytes,
      connectionIdHex: idHex,
      binaryRelay: idBytes !== undefined,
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
    if (idHex !== undefined) this.tunnelsByHex.set(idHex, tunnel)
    this.sendControl('connect.accepted', { connectionId, ...(tunnel.binaryRelay ? { binary: true } : {}) })
  }

  private async handshake(tunnel: HostTunnel, payload: Partial<SecureHandshakePayload>): Promise<void> {
    try {
      if (payload.step !== 1 || tunnel.stage !== 'accepted' || typeof payload.data !== 'string') {
        throw new TunnelError('INVALID_MESSAGE', 'Handshake out of order.')
      }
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
      // Only a device that proved its private key may occupy a ready slot. Put the
      // replacement into the ready map first so observers never see a vanished device.
      const replacing = [...this.tunnels.readyTunnels.values()].filter(existing => existing.deviceId === tunnel.deviceId)
      this.tunnels.pendingTunnels.delete(tunnel.connectionId)
      this.tunnels.releaseReadySlot(tunnel)
      tunnel.stage = 'ready'
      this.tunnels.readyTunnels.set(tunnel.connectionId, tunnel)
      this.tunnels.notifyReadyCount()
      this.sendControl('secure.handshake', {
        connectionId: tunnel.connectionId,
        targetDeviceId: tunnel.deviceId,
        step: 2,
        data: toBase64Url(reply),
      } satisfies SecureHandshakePayload)
      for (const existing of replacing) this.dropTunnel(existing, 'CONNECTION_REPLACED')
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof TunnelError ? error.code : 'HANDSHAKE_FAILED')
    }
  }

  private relay(tunnel: HostTunnel, payload: Partial<RelayPayload>): void {
    if (tunnel.stage !== 'ready' || !Number.isSafeInteger(payload.counter) || payload.counter! <= tunnel.lastCounter
      || typeof payload.ciphertext !== 'string') {
      throw new TunnelError('INVALID_MESSAGE', 'Relay frame out of order.')
    }
    tunnel.lastCounter = payload.counter!
    const plain = tunnel.incoming.decode(tunnel.noise.decrypt(fromBase64Url(payload.ciphertext)))
    if (plain === undefined) return
    const { message, binary } = decodeMessageWithBinary(plain)
    void this.tunnels.serve(tunnel, message, binary)
  }

  private dropTunnel(tunnel: HostTunnel, code: string | undefined): void {
    const wasPending = this.tunnels.pendingTunnels.get(tunnel.connectionId) === tunnel
    const wasReady = this.tunnels.readyTunnels.get(tunnel.connectionId) === tunnel
    if (!wasPending && !wasReady) return
    if (tunnel.handshakeTimer !== undefined) {
      clearTimeout(tunnel.handshakeTimer)
      tunnel.handshakeTimer = undefined
    }
    this.tunnels.releaseReadySlot(tunnel)
    if (wasPending) this.tunnels.pendingTunnels.delete(tunnel.connectionId)
    if (wasReady) this.tunnels.readyTunnels.delete(tunnel.connectionId)
    if (tunnel.connectionIdHex !== undefined) this.tunnelsByHex.delete(tunnel.connectionIdHex)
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
    for (const tunnel of [...this.tunnels.pendingTunnels.values(), ...this.tunnels.readyTunnels.values()]) this.dropTunnel(tunnel, undefined)
  }

  private sendControl(type: ControlFrameType, payload: unknown): void {
    if (this.socket?.readyState !== 1) throw new Error('The Server connection is not open.')
    this.socket.send(encodeControlFrame(createControlFrame(type, payload), this.limits))
  }
}

function safeErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (error !== null && error !== undefined && typeof error === 'object') {
    try {
      const msg = (error as { message?: unknown }).message
      if (typeof msg === 'string') return msg
    } catch {}
  }
  try {
    return error instanceof Error ? '' : String(error)
  } catch {
    return ''
  }
}

function toUint8Array(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  return undefined
}
