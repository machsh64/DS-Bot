import {
  SecureMessageCodec,
  createControlFrame,
  createMessage,
  encodeBinaryRelayFrame,
  encodeControlFrame,
  encodeMessage,
  isBinaryReply,
  utf8ByteLength,
  type ControlFrameByteLimits,
  type RelayPayload,
  type RemoteMessage,
  type RpcRequestPayload,
} from './frames.ts'
import { toBase64Url } from './keys.ts'
import type { NoiseIkSession } from './noise.ts'
import { waitForRelayCapacity } from './transport.ts'

export interface HostRequest {
  deviceId: string
  signal: AbortSignal
  /** Raw binary payload attached to this RPC call, when the peer used DSBB framing. */
  binary?: Uint8Array
  /** Whether the peer negotiated raw binary RPC replies (`withBinary`). */
  supportsBinary: boolean
}

export type HostLinkStatus = 'stopped' | 'connecting' | 'online' | 'offline'

export interface HostTunnel {
  connectionId: string
  connectionIdBytes?: Uint8Array
  connectionIdHex?: string
  binaryRelay: boolean
  binaryRpc: boolean
  deviceId: string
  identityKey: string
  noise: NoiseIkSession
  stage: 'accepted' | 'handshake' | 'ready'
  incoming: SecureMessageCodec
  outgoing: SecureMessageCodec
  counter: number
  lastCounter: number
  sendTail: Promise<void>
  calls: Map<string, AbortController>
  handshakeTimer?: ReturnType<typeof setTimeout>
  readyReserved?: boolean
  // Unsettled emit() sends; a phone too far behind gets dropped and reconnects.
  emitPending?: number
}

export interface HostTunnelSocket {
  readonly readyState: number
  readonly bufferedAmount?: number
}

export interface HostTunnelControllerOptions<T extends HostTunnel, S extends HostTunnelSocket = HostTunnelSocket> {
  maxTunnels?: number
  maxPendingTunnels?: number
  maxPendingTunnelsPerDevice?: number
  dropTunnel(tunnel: T, code: string | undefined): void
  getSocket(tunnel: T): S | undefined
  sendBinary(socket: S, frame: Uint8Array<ArrayBuffer>): void
  sendText(socket: S, frame: string): void
  getLimits(): ControlFrameByteLimits
  handle(method: string, params: unknown, request: HostRequest): Promise<unknown>
  onReadyCount?: (count: number) => void
}

export const MAX_CALLS_PER_TUNNEL = 32
export const MAX_EMIT_PENDING = 256
export const DEFAULT_MAX_PENDING_TUNNELS = 32
export const DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE = 4

export function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

export function transitionHostStatus(
  current: HostLinkStatus,
  next: HostLinkStatus,
  apply: (status: HostLinkStatus) => void,
  statusWaiters: Set<() => void>,
  onStatus?: (status: HostLinkStatus) => void,
): void {
  if (next === current) return
  apply(next)
  for (const waiter of [...statusWaiters]) waiter()
  statusWaiters.clear()
  onStatus?.(next)
}

export class HostTunnelController<T extends HostTunnel, S extends HostTunnelSocket = HostTunnelSocket> {
  readonly pendingTunnels = new Map<string, T>()
  readonly readyTunnels = new Map<string, T>()
  private readonly options: HostTunnelControllerOptions<T, S>

  constructor(options: HostTunnelControllerOptions<T, S>) {
    this.options = options
  }

  /** Phones with a finished handshake. */
  connectedDevices(): string[] {
    return [...new Set([...this.readyTunnels.values()].map(tunnel => tunnel.deviceId))]
  }

  /** Ends every link of a device, for example when the user removes it. */
  disconnect(deviceId: string): void {
    for (const tunnel of [...this.pendingTunnels.values(), ...this.readyTunnels.values()]) {
      if (tunnel.deviceId === deviceId) this.options.dropTunnel(tunnel, 'DEVICE_REVOKED')
    }
  }

  /** Tells every connected phone that something changed. Returning undefined from forDevice skips that device. */
  emit(event: string, data: unknown, forDevice?: (deviceId: string) => unknown): void {
    let shared: Uint8Array | undefined
    for (const tunnel of this.readyTunnels.values()) {
      if ((tunnel.emitPending ?? 0) >= MAX_EMIT_PENDING) {
        this.options.dropTunnel(tunnel, 'SEND_FAILED')
        continue
      }
      let message: Uint8Array
      if (forDevice === undefined) {
        message = (shared ??= encodeMessage(createMessage('event', { event, data })))
      } else {
        const deviceData = forDevice(tunnel.deviceId)
        if (deviceData === undefined) continue
        message = encodeMessage(createMessage('event', { event, data: deviceData }))
      }
      tunnel.emitPending = (tunnel.emitPending ?? 0) + 1
      void this.sendSecure(tunnel, message)
        .catch(() => this.options.dropTunnel(tunnel, 'SEND_FAILED'))
        .finally(() => { if (tunnel.emitPending !== undefined) tunnel.emitPending -= 1 })
    }
  }

  tunnelFor(connectionId: string): T | undefined {
    return this.pendingTunnels.get(connectionId) ?? this.readyTunnels.get(connectionId)
  }

  readyLimit(): number {
    return positiveLimit(this.options.maxTunnels, 16)
  }

  readyReservationUnion(): Set<string> {
    const devices = new Set([...this.readyTunnels.values()].map(tunnel => tunnel.deviceId))
    for (const tunnel of this.pendingTunnels.values()) {
      if (tunnel.readyReserved === true) devices.add(tunnel.deviceId)
    }
    return devices
  }

  reserveReadySlot(tunnel: T): boolean {
    // A replacement reservation follows the device even if its old ready tunnel is
    // dropped while authorization is still unresolved; otherwise another device could
    // take that slot and the proven reconnect would commit above the ready quota.
    const devices = this.readyReservationUnion()
    if (!devices.has(tunnel.deviceId) && devices.size >= this.readyLimit()) return false
    tunnel.readyReserved = true
    return true
  }

  releaseReadySlot(tunnel: T): void {
    tunnel.readyReserved = undefined
  }

  notifyReadyCount(): void {
    try { this.options.onReadyCount?.(this.connectedDevices().length) } catch {}
  }

  makePendingRoom(deviceId: string): void {
    const perDevice = positiveLimit(this.options.maxPendingTunnelsPerDevice, DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE)
    const sameDevice = [...this.pendingTunnels.values()].filter(tunnel => tunnel.deviceId === deviceId)
    for (let index = 0; index <= sameDevice.length - perDevice; index += 1) {
      this.options.dropTunnel(sameDevice[index]!, 'PENDING_EVICTED')
    }
    const maxPending = positiveLimit(this.options.maxPendingTunnels, DEFAULT_MAX_PENDING_TUNNELS)
    while (this.pendingTunnels.size >= maxPending) {
      const oldest = this.pendingTunnels.values().next().value
      if (oldest === undefined) break
      this.options.dropTunnel(oldest, 'PENDING_EVICTED')
    }
  }

  async serve(tunnel: T, message: RemoteMessage, binary?: Uint8Array): Promise<void> {
    if (message.type !== 'rpc.request' || tunnel.calls.has(message.id)) return
    const { method, params } = message.payload as Partial<RpcRequestPayload>
    const requestId = message.id
    let reply: RemoteMessage
    let replyBinary: Uint8Array | undefined
    if (typeof method !== 'string' || method.length === 0) {
      reply = createMessage('rpc.error', { requestId, code: 'INVALID_REQUEST', message: 'The call has no method.' })
    } else if (tunnel.calls.size >= MAX_CALLS_PER_TUNNEL) {
      reply = createMessage('rpc.error', { requestId, code: 'RATE_LIMITED', message: 'Too many calls at once.', retryable: true })
    } else {
      const controller = new AbortController()
      tunnel.calls.set(requestId, controller)
      try {
        const rawResult = await this.options.handle(method, params, {
          deviceId: tunnel.deviceId,
          signal: controller.signal,
          ...(binary !== undefined ? { binary } : {}),
          supportsBinary: tunnel.binaryRpc,
        })
        if (isBinaryReply(rawResult) && tunnel.binaryRpc) {
          reply = createMessage('rpc.response', { requestId, result: rawResult.value ?? null })
          replyBinary = rawResult.binary
        } else {
          reply = createMessage('rpc.response', { requestId, result: (isBinaryReply(rawResult) ? rawResult.value : rawResult) ?? null })
        }
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'HOST_ERROR'
        reply = createMessage('rpc.error', { requestId, code, message: error instanceof Error ? error.message : String(error) })
      } finally {
        tunnel.calls.delete(requestId)
      }
      if (controller.signal.aborted) return
    }
    if (this.tunnelFor(tunnel.connectionId) !== tunnel) return
    await this.sendSecure(tunnel, encodeMessage(reply, replyBinary)).catch(() => this.options.dropTunnel(tunnel, 'SEND_FAILED'))
  }

  /** Noise counters are not re-entrant, so each tunnel sends one message at a time. */
  sendSecure(tunnel: T, data: Uint8Array): Promise<void> {
    const run = tunnel.sendTail.then(async () => {
      for (const plaintext of tunnel.outgoing.encode(data)) {
        const socket = this.options.getSocket(tunnel)
        if (this.tunnelFor(tunnel.connectionId) !== tunnel || socket === undefined) {
          throw new Error('The tunnel closed.')
        }
        const ciphertext = tunnel.noise.encrypt(plaintext)
        const limits = this.options.getLimits()
        if (tunnel.binaryRelay && tunnel.connectionIdBytes !== undefined) {
          const frame = encodeBinaryRelayFrame(tunnel.connectionIdBytes, tunnel.counter, ciphertext, limits)
          await waitForRelayCapacity(socket, frame.byteLength)
          if (this.tunnelFor(tunnel.connectionId) !== tunnel || this.options.getSocket(tunnel) !== socket || socket.readyState !== 1) {
            throw new Error('The tunnel closed.')
          }
          this.options.sendBinary(socket, frame)
        } else {
          const frame = encodeControlFrame(createControlFrame('relay', {
            connectionId: tunnel.connectionId,
            targetDeviceId: tunnel.deviceId,
            counter: tunnel.counter,
            ciphertext: toBase64Url(ciphertext),
          } satisfies RelayPayload), limits)
          await waitForRelayCapacity(socket, utf8ByteLength(frame))
          if (this.tunnelFor(tunnel.connectionId) !== tunnel || this.options.getSocket(tunnel) !== socket || socket.readyState !== 1) {
            throw new Error('The tunnel closed.')
          }
          this.options.sendText(socket, frame)
        }
        tunnel.counter += 1
      }
    })
    tunnel.sendTail = run.catch(() => undefined)
    return run
  }
}
