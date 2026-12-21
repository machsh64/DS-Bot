export interface DraftSnapshot {
  text: string
  version: number
}

export type DraftListener = (snapshot: DraftSnapshot, expectedText?: string) => void

interface DraftEntry {
  text: string
  version: number
  inFlightSide: number
}

// One record per chatKey, and only while it earns its place: a chat with an empty
// draft and no in-flight /side request drops its entry entirely, so the map cannot
// grow without bound across every chat the user ever opened. Versions come from one
// global counter instead of per-chat counts, so deleting an entry never makes a
// later version collide with a stale one captured before the cleanup.
const entries = new Map<string, DraftEntry>()
const listeners = new Map<string, Set<DraftListener>>()
let nextVersion = 0

function entryOf(chatKey: string): DraftEntry | undefined {
  return entries.get(chatKey)
}

function pruneEntry(chatKey: string): void {
  const entry = entries.get(chatKey)
  if (entry !== undefined && entry.text === '' && entry.inFlightSide === 0) entries.delete(chatKey)
}

function notify(chatKey: string, snapshot: DraftSnapshot, expectedText?: string): void {
  const set = listeners.get(chatKey)
  if (set === undefined) return
  for (const listener of [...set]) listener(snapshot, expectedText)
}

export function draftTextOf(chatKey: string): string {
  return entryOf(chatKey)?.text ?? ''
}

export function draftVersionOf(chatKey: string): number {
  return entryOf(chatKey)?.version ?? 0
}

export function draftSnapshotOf(chatKey: string): DraftSnapshot {
  return { text: draftTextOf(chatKey), version: draftVersionOf(chatKey) }
}

// Test-only visibility into whether a chatKey still occupies the store.
export function draftEntryExists(chatKey: string): boolean {
  return entries.has(chatKey)
}

export function keepDraftText(chatKey: string, text: string): number {
  const current = entryOf(chatKey)
  if (current !== undefined && text === current.text) return current.version
  nextVersion += 1
  const version = nextVersion
  if (current === undefined) entries.set(chatKey, { text, version, inFlightSide: 0 })
  else {
    current.text = text
    current.version = version
  }
  if (text === '') pruneEntry(chatKey)
  notify(chatKey, { text, version })
  return version
}

export function clearDraftTextIfUnchanged(
  chatKey: string,
  expectedText: string,
  expectedVersion?: number,
): boolean {
  const current = entryOf(chatKey)
  if ((current?.text ?? '') !== expectedText) return false
  if (expectedVersion !== undefined && (current?.version ?? 0) !== expectedVersion) return false
  nextVersion += 1
  const version = nextVersion
  if (current !== undefined) {
    current.text = ''
    current.version = version
  }
  pruneEntry(chatKey)
  notify(chatKey, { text: '', version }, expectedText)
  return true
}

/**
 * Shared in-flight lock for `/side` submits, keyed by chatKey instead of a composer
 * instance: switching away and back remounts the input bar, and the fresh instance
 * must honor the submission the previous one already fired. The lock is held until
 * the side-ask reply settles and keeps the chatKey's record alive while in flight,
 * so version continuity survives a user clearing the draft mid-request.
 * Returns a release closure when acquired, or null when a submit is already running.
 */
export function acquireSideSubmitLock(chatKey: string): { version: number; release: () => void } | null {
  const existing = entryOf(chatKey)
  if (existing !== undefined && existing.inFlightSide > 0) return null
  let entry = existing
  if (entry === undefined) {
    entry = { text: '', version: 0, inFlightSide: 0 }
    entries.set(chatKey, entry)
  }
  entry.inFlightSide += 1
  const version = entry.version
  const held = entry
  let active = true
  const release = () => {
    // Single-shot and bound to the entry it was issued for: a stale release firing
    // late (or twice) must never undo a newer lock acquired after this one settled.
    if (!active) return
    active = false
    if (entryOf(chatKey) !== held || held.inFlightSide === 0) return
    held.inFlightSide -= 1
    pruneEntry(chatKey)
  }
  return { version, release }
}

export function sideSubmitInFlight(chatKey: string): boolean {
  return (entryOf(chatKey)?.inFlightSide ?? 0) > 0
}

export function subscribeDraftText(chatKey: string, listener: DraftListener): () => void {
  let set = listeners.get(chatKey)
  if (set === undefined) {
    set = new Set()
    listeners.set(chatKey, set)
  }
  set.add(listener)
  return () => {
    const current = listeners.get(chatKey)
    if (current === undefined) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(chatKey)
  }
}
