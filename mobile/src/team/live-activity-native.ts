import { NativeModules, Platform } from 'react-native'
import type { LiveActivityPayload, LiveActivityStatus } from './live-activity.ts'

interface NativeLiveActivityModule {
  updateLiveActivity?(payloadJson: string): Promise<boolean>
  getLiveActivityStatus?(fresh: boolean): Promise<string>
  openLiveActivitySettings?(): Promise<boolean>
  clearLiveActivity?(): Promise<boolean>
}

function mod(): NativeLiveActivityModule | null {
  if (Platform.OS === 'android') {
    return (NativeModules.DsBotNotifications as NativeLiveActivityModule | undefined) ?? null
  }
  if (Platform.OS === 'ios') {
    return (NativeModules.DsBotLiveActivity as NativeLiveActivityModule | undefined) ?? null
  }
  return null
}

export function isNativeLiveActivityAvailable(): boolean {
  const m = mod()
  return m !== null && typeof m.updateLiveActivity === 'function'
}

export async function updateNativeLiveActivity(payload: LiveActivityPayload): Promise<boolean> {
  const m = mod()
  if (m === null || typeof m.updateLiveActivity !== 'function') return false
  try {
    return Boolean(await m.updateLiveActivity(JSON.stringify(payload)))
  } catch {
    return false
  }
}

export async function getNativeLiveActivityStatus(fresh = false): Promise<LiveActivityStatus | null> {
  const m = mod()
  if (m === null || typeof m.getLiveActivityStatus !== 'function') return null
  try {
    const raw = await m.getLiveActivityStatus(fresh)
    if (typeof raw !== 'string' || raw.trim() === '') return null
    const parsed = JSON.parse(raw) as Partial<LiveActivityStatus> | null
    if (!parsed || typeof parsed !== 'object') return null
    const platform = parsed.platform === 'android' || parsed.platform === 'ios' || parsed.platform === 'web'
      ? parsed.platform
      : (Platform.OS === 'ios' ? 'ios' : 'android')
    const backend = parsed.backend === 'activitykit'
      || parsed.backend === 'android16'
      || parsed.backend === 'xiaomi_focus'
      || parsed.backend === 'android16+xiaomi_focus'
      || parsed.backend === 'none'
      ? parsed.backend
      : 'none'
    return {
      platform,
      supported: parsed.supported === true,
      allowed: parsed.allowed === true,
      backend,
      vendor: typeof parsed.vendor === 'string' ? parsed.vendor : '',
      ...(typeof parsed.sdkInt === 'number' ? { sdkInt: parsed.sdkInt } : {}),
      ...(typeof parsed.canPromote === 'boolean' ? { canPromote: parsed.canPromote } : {}),
      ...(typeof parsed.focusProtocol === 'number' ? { focusProtocol: parsed.focusProtocol } : {}),
      ...(typeof parsed.focusAllowed === 'boolean' ? { focusAllowed: parsed.focusAllowed } : {}),
      ...(typeof parsed.channelBlocked === 'boolean' ? { channelBlocked: parsed.channelBlocked } : {}),
      canOpenSettings: parsed.canOpenSettings === true,
      ...(parsed.promotableLast === null || typeof parsed.promotableLast === 'boolean'
        ? { promotableLast: parsed.promotableLast }
        : {}),
    }
  } catch {
    return null
  }
}

export async function openNativeLiveActivitySettings(): Promise<boolean> {
  const m = mod()
  if (m === null || typeof m.openLiveActivitySettings !== 'function') return false
  try {
    return Boolean(await m.openLiveActivitySettings())
  } catch {
    return false
  }
}

export async function clearNativeLiveActivity(): Promise<boolean> {
  const m = mod()
  if (m === null || typeof m.clearLiveActivity !== 'function') return false
  try {
    return Boolean(await m.clearLiveActivity())
  } catch {
    return false
  }
}
