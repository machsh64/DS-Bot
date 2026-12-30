import {
  deviceIdFor,
  isDshServerUrl,
  openPushEnvelope,
  type DeviceIdentity,
  type PushEnvelope,
} from '../../../link/src/index.ts'
import type { SavedComputer } from '../store.ts'
import { isDshComputer } from './dsh-auth-core.ts'

const BACKGROUND_AUTH_STOP_CODES = new Set([
  'ACCOUNT_AUTH_REQUIRED',
  'ACCOUNT_AUTH_EXPIRED',
  'ACCOUNT_AUTH_INVALID',
  'DEVICE_REVOKED',
])

export interface BackgroundAuthStopContext {
  /** True when the target computer uses the official DSH Remote transport. */
  isDsh?: boolean
  /**
   * For custom/legacy relay computers, whether a local cloud session is still saved.
   * On transient 5xx/network refresh failures `getCloudAccessToken()` keeps the session
   * and returns `undefined`, so an auth-required custom relay replies `ACCOUNT_AUTH_REQUIRED`
   * — which must be retried rather than terminating Android keepalive permanently.
   */
  hasCloudSession?: boolean
}

/**
 * True when background keepalive failed because the user is signed out or their
 * relay session expired/was revoked, so retrying every 5s would only drain battery
 * and flicker the notification until the user signs in again.
 */
export function isBackgroundAuthStopError(error: unknown, context?: BackgroundAuthStopContext): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (typeof code !== 'string' || !BACKGROUND_AUTH_STOP_CODES.has(code)) return false
  if (context?.isDsh === true) return true
  if (context?.isDsh === false) {
    if (code === 'ACCOUNT_AUTH_INVALID' || code === 'DEVICE_REVOKED') return true
    return context.hasCloudSession === false
  }
  return true
}

export function isDialableComputerServer(computer: Pick<SavedComputer, 'protocol' | 'server'> | null | undefined): boolean {
  if (!computer || typeof computer.server !== 'string') return false
  const server = computer.server.trim()
  if (server === '' || server === 'demo') return false
  if (isDshComputer(computer)) return isDshServerUrl(server)
  try {
    const parsed = new URL(server)
    return (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && parsed.host.length > 0
  } catch {
    return false
  }
}

function safeLegacyHostId(hostKey: string): string | null {
  try { return deviceIdFor(hostKey) } catch { return null }
}

/**
 * Returns every saved computer matching a sealed UnifiedPush envelope
 * (`envelope.h = deviceIdFor(hostPublicKey)`), covering both legacy `d-...` pairings
 * and DSH Remote UUIDv8 pairings derived from the same X25519 `hostKey`.
 * When `preferredHostId` is provided, that entry is tried first.
 */
export function findComputersForPushEnvelope<T extends Pick<SavedComputer, 'hostDeviceId' | 'hostKey'>>(
  computers: readonly T[],
  envelopeHostId: string,
  preferredHostId?: string,
): T[] {
  const matches = computers.filter(item =>
    item.hostDeviceId === envelopeHostId
    || (Boolean(item.hostKey) && safeLegacyHostId(item.hostKey) === envelopeHostId),
  )
  if (!preferredHostId || matches.length <= 1) return matches
  const preferred: T[] = []
  const others: T[] = []
  for (const item of matches) {
    if (item.hostDeviceId === preferredHostId) preferred.push(item)
    else others.push(item)
  }
  return [...preferred, ...others]
}

export function findComputerForPushEnvelope<T extends Pick<SavedComputer, 'hostDeviceId' | 'hostKey'>>(
  computers: readonly T[],
  envelopeHostId: string,
  preferredHostId?: string,
): T | undefined {
  return findComputersForPushEnvelope(computers, envelopeHostId, preferredHostId)[0]
}

/**
 * Decrypts and authenticates a push envelope for a paired computer, resolving the
 * per-server rotated phone identity for DSH Remote computers and returning the
 * saved `computer.hostDeviceId` so notification dedupe and tap routing stay consistent.
 */
export async function openPushForComputer(
  computer: Pick<SavedComputer, 'protocol' | 'server' | 'hostDeviceId' | 'hostKey'>,
  baseIdentity: DeviceIdentity,
  envelope: PushEnvelope,
  resolveDshIdentity: (serverUrl: string, base: DeviceIdentity) => Promise<DeviceIdentity>,
): Promise<{ opened: ReturnType<typeof openPushEnvelope>; hostId: string }> {
  const recipient = isDshComputer(computer)
    ? await resolveDshIdentity(computer.server, baseIdentity)
    : baseIdentity
  const opened = openPushEnvelope(recipient.privateKey, recipient.publicKey, computer.hostKey, envelope)
  return { opened, hostId: computer.hostDeviceId }
}

/**
 * Tries decrypting a UnifiedPush envelope across every matching computer entry
 * (e.g. when the same host key is paired under both Tailscale/custom-relay and
 * DSH Remote with a rotated phone identity) and returns the first authenticated match.
 */
export async function openPushFromCandidates<T extends Pick<SavedComputer, 'protocol' | 'server' | 'hostDeviceId' | 'hostKey' | 'name'>>(
  candidates: readonly T[],
  baseIdentity: DeviceIdentity,
  envelope: PushEnvelope,
  resolveDshIdentity: (serverUrl: string, base: DeviceIdentity) => Promise<DeviceIdentity>,
): Promise<{ computer: T; opened: ReturnType<typeof openPushEnvelope>; hostId: string } | null> {
  let lastError: unknown
  for (const candidate of candidates) {
    if (!candidate.hostKey) continue
    try {
      const result = await openPushForComputer(candidate, baseIdentity, envelope, resolveDshIdentity)
      return { computer: candidate, ...result }
    } catch (error) {
      lastError = error
    }
  }
  if (lastError !== undefined) throw lastError
  return null
}
