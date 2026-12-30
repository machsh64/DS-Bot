import {
  MAX_CONTROL_FRAME_BYTES,
  MAX_RELAY_FRAME_BYTES,
  PROTOCOL_VERSION,
  utf8ByteLength,
  type ControlFrameByteLimits,
} from './frames.ts'
import { validateDshRelayEndpoint } from './dsh-api.ts'

const fatalTextDecoder = new TextDecoder('utf-8', { fatal: true })

export interface DshFrame<TPayload = Record<string, unknown>> {
  v: typeof PROTOCOL_VERSION
  id: string
  type: string
  timestamp: number
  payload: TPayload
}

export interface DshHelloPayload {
  role: 'host' | 'client'
  deviceId: string
  accessToken: string
  protocols: number[]
  capabilities: string[]
  clientVersion?: string
  harnessVersion?: string
}

export interface DshHelloAckPayload {
  protocol: number
  serverVersion: string
  connectionSessionId: string
  heartbeatIntervalMs: number
  maxControlFrameBytes: number
  maxRelayFrameBytes: number
  capabilities?: string[]
}

export interface DshConnectRequestPayload {
  hostDeviceId: string
  preferredTransports: Array<'lan' | 'p2p' | 'turn' | 'relay'>
}

export interface DshRelayAssignment {
  relayEndpoint: string
  relayTicket: string
  relayNodeId?: string
  relayEpoch?: number
}

export interface DshConnectIncomingPayload {
  connectionId: string
  clientDeviceId: string
  clientIdentityKey: string
  authorization?: string
  preferredTransports?: Array<'lan' | 'p2p' | 'turn' | 'relay'>
  relayEndpoint?: string
  relayTicket?: string
  relayNodeId?: string
  relayEpoch?: number
}

export interface DshConnectAcceptedPayload {
  connectionId: string
  relayEndpoint?: string
  relayTicket?: string
  relayNodeId?: string
  relayEpoch?: number
}

export interface DshTransportSelectedPayload {
  connectionId: string
  targetDeviceId: string
  transport: 'lan' | 'p2p' | 'turn' | 'relay'
}

export interface DshRelayAttachPayload {
  connectionId: string
  deviceId: string
  peerDeviceId: string
  ticket: string
}

export interface DshRelayReadyPayload {
  connectionId: string
  epoch?: number
}

export interface DshRelayDetachPayload {
  connectionId?: string
  reason?: string
}

export function createDshFrame<TPayload>(type: string, payload: TPayload, id = randomFrameId()): DshFrame<TPayload> {
  return {
    v: PROTOCOL_VERSION,
    id,
    type,
    timestamp: Date.now(),
    payload,
  }
}

function positiveFrameLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? Math.min(value, fallback) : fallback
}

/**
 * Sanitizes server-advertised frame byte limits from `hello.ack` so non-positive,
 * non-integer, or null/NaN values fall back safely to protocol defaults before being
 * passed to `HostTunnelController` or `encodeControlFrame`.
 */
export function sanitizeDshFrameLimits(limits: { maxControlFrameBytes?: unknown; maxRelayFrameBytes?: unknown }): ControlFrameByteLimits {
  return {
    maxControlFrameBytes: positiveFrameLimit(limits.maxControlFrameBytes, MAX_CONTROL_FRAME_BYTES),
    maxRelayFrameBytes: positiveFrameLimit(limits.maxRelayFrameBytes, MAX_RELAY_FRAME_BYTES),
  }
}

function assertDshFrameSize(byteLength: number, type: string, limits: ControlFrameByteLimits): void {
  const cap = type === 'relay'
    ? positiveFrameLimit(limits.maxRelayFrameBytes, MAX_RELAY_FRAME_BYTES)
    : positiveFrameLimit(limits.maxControlFrameBytes, MAX_CONTROL_FRAME_BYTES)
  if (byteLength > cap) {
    throw new Error(`DSH ${type} frame exceeds the ${cap}-byte limit.`)
  }
}

export function encodeDshFrame<TPayload>(frame: DshFrame<TPayload>, limits: ControlFrameByteLimits = {}): string {
  const encoded = JSON.stringify(frame)
  assertDshFrameSize(utf8ByteLength(encoded), frame.type, limits)
  return encoded
}

export function decodeDshFrame(data: Uint8Array | string, limits: ControlFrameByteLimits = {}, mode: 'control' | 'relay-data' = 'control'): DshFrame {
  const byteLength = typeof data === 'string' ? utf8ByteLength(data) : data.byteLength
  if (byteLength > MAX_RELAY_FRAME_BYTES) throw new Error('DSH frame exceeds the Relay frame limit.')
  const text = typeof data === 'string' ? data : fatalTextDecoder.decode(data)
  const value: unknown = JSON.parse(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('DSH frame is invalid.')
  }
  const frame = value as Record<string, unknown>
  if (frame.v !== PROTOCOL_VERSION
    || typeof frame.id !== 'string' || frame.id.length === 0
    || typeof frame.type !== 'string' || frame.type.length === 0
    || typeof frame.timestamp !== 'number' || !Number.isFinite(frame.timestamp)
    || frame.payload === null || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) {
    throw new Error('DSH frame envelope is invalid.')
  }
  assertDshFrameSize(byteLength, mode === 'relay-data' ? 'relay' : frame.type, limits)
  return frame as unknown as DshFrame
}

export function extractDshRelayAssignment(
  payload: Partial<DshConnectIncomingPayload | DshConnectAcceptedPayload>,
  serverUrl: string,
): DshRelayAssignment | undefined {
  if (payload.relayEndpoint === undefined && payload.relayTicket === undefined) return undefined
  const endpoint = validateDshRelayEndpoint(payload.relayEndpoint, serverUrl)
  const ticket = typeof payload.relayTicket === 'string' && payload.relayTicket.trim() !== '' ? payload.relayTicket : undefined
  if (endpoint === undefined || ticket === undefined) return undefined
  const relayNodeId = typeof payload.relayNodeId === 'string' && payload.relayNodeId !== '' ? payload.relayNodeId : undefined
  const relayEpoch = typeof payload.relayEpoch === 'number' && Number.isSafeInteger(payload.relayEpoch) ? payload.relayEpoch : undefined
  return {
    relayEndpoint: endpoint,
    relayTicket: ticket,
    ...(relayNodeId !== undefined ? { relayNodeId } : {}),
    ...(relayEpoch !== undefined ? { relayEpoch } : {}),
  }
}

function randomFrameId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}
