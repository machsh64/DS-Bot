// Persists the desktop app's update preferences (auto-update toggle and release channel)
// under userData so the main process knows how to check and download updates before the
// DSH Host starts.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const UPDATE_CHANNELS = Object.freeze(['stable', 'alpha'])

/** Normalize a persisted or IPC update channel to `'stable' | 'alpha'`, or `null`. */
export function normalizeUpdateChannel(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized === 'stable' || normalized === 'alpha' ? normalized : null
}

/** Derive the default update channel from an installed version string. */
export function defaultUpdateChannel(currentVersion) {
  if (typeof currentVersion !== 'string') return 'stable'
  const clean = currentVersion.trim().replace(/^v/u, '')
  return clean.includes('-') ? 'alpha' : 'stable'
}

function readRawPrefs(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeRawPrefs(file, payload) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`)
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* ignore cleanup failure */ }
    throw error
  }
}

/** Whether automatic updates are enabled; missing or unreadable files default to true. */
export function readAutoUpdate(file) {
  return readRawPrefs(file).autoUpdate !== false
}

/** Read both auto-update and channel preferences, falling back to the installed version's channel. */
export function readUpdatePrefs(file, currentVersion = '') {
  const raw = readRawPrefs(file)
  return {
    autoUpdate: raw.autoUpdate !== false,
    channel: normalizeUpdateChannel(raw.channel) ?? defaultUpdateChannel(currentVersion),
  }
}

/** Atomically persist the auto-update preference next to locations.json, preserving any saved channel. */
export function writeAutoUpdate(file, enabled) {
  const existingChannel = normalizeUpdateChannel(readRawPrefs(file).channel)
  writeRawPrefs(file, {
    autoUpdate: enabled === true,
    ...(existingChannel !== null ? { channel: existingChannel } : {}),
  })
}

/** Atomically persist the update channel next to locations.json, preserving autoUpdate. */
export function writeUpdateChannel(file, channel) {
  const normalized = normalizeUpdateChannel(channel)
  if (normalized === null) {
    throw new Error(`DS Bot: update channel must be "stable" or "alpha" (got ${String(channel)})`)
  }
  const existing = readRawPrefs(file)
  writeRawPrefs(file, {
    autoUpdate: existing.autoUpdate !== false,
    channel: normalized,
  })
  return normalized
}

/** Atomically persist both auto-update and update channel preferences together. */
export function writeUpdatePrefs(file, { autoUpdate, channel }) {
  const normalized = normalizeUpdateChannel(channel)
  if (channel !== undefined && normalized === null) {
    throw new Error(`DS Bot: update channel must be "stable" or "alpha" (got ${String(channel)})`)
  }
  const payload = {
    autoUpdate: autoUpdate === true,
    ...(normalized !== null ? { channel: normalized } : {}),
  }
  writeRawPrefs(file, payload)
  return payload
}
