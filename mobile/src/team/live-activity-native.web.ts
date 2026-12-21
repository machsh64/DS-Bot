import type { LiveActivityPayload, LiveActivityStatus } from './live-activity.ts'

export const isNativeLiveActivityAvailable = () => false
export const updateNativeLiveActivity = async (_payload: LiveActivityPayload) => false
export const getNativeLiveActivityStatus = async (_fresh = false): Promise<LiveActivityStatus | null> => ({
  platform: 'web',
  supported: false,
  allowed: false,
  backend: 'none',
  vendor: 'web',
  canOpenSettings: false,
})
export const openNativeLiveActivitySettings = async () => false
export const clearNativeLiveActivity = async () => false
