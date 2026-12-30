import type { Bot, Room, TeamState } from '../connection.ts'

export const MAX_PHOTO_CACHE_ENTRIES = 128
export const MAX_PHOTO_CACHE_CHARS = 4 * 1024 * 1024

export interface PhotoCache {
  get(ref: string): string | undefined
  set(ref: string, image: string): void
  has(ref: string): boolean
  delete(ref: string): boolean
  clear(): void
  readonly size: number
  readonly chars: number
}

// Bounded LRU cache for avatar image strings, capped by both entry count and total
// character budget so long-lived sessions never grow unboundedly in JS heap.
export function createPhotoCache(
  maxEntries = MAX_PHOTO_CACHE_ENTRIES,
  maxChars = MAX_PHOTO_CACHE_CHARS,
): PhotoCache {
  const map = new Map<string, string>()
  let totalChars = 0

  return {
    get(ref: string): string | undefined {
      const value = map.get(ref)
      if (value === undefined) return undefined
      map.delete(ref)
      map.set(ref, value)
      return value
    },
    set(ref: string, image: string): void {
      if (maxEntries <= 0 || maxChars <= 0) return
      const existing = map.get(ref)
      if (existing !== undefined) {
        totalChars -= existing.length
        map.delete(ref)
      }
      // Never evict all healthy cached avatars for a single oversized image.
      // Callers still hydrate oversized images directly into team state, and
      // `fillTeamPhotos` preserves them across refreshes without refetching.
      if (image.length > maxChars) return
      map.set(ref, image)
      totalChars += image.length
      while (map.size > maxEntries || totalChars > maxChars) {
        const oldestKey = map.keys().next().value
        if (oldestKey === undefined) break
        const oldestVal = map.get(oldestKey)
        map.delete(oldestKey)
        if (oldestVal !== undefined) totalChars -= oldestVal.length
      }
    },
    has(ref: string): boolean {
      return map.has(ref)
    },
    delete(ref: string): boolean {
      const existing = map.get(ref)
      if (existing === undefined) return false
      totalChars -= existing.length
      return map.delete(ref)
    },
    clear(): void {
      map.clear()
      totalChars = 0
    },
    get size(): number {
      return map.size
    },
    get chars(): number {
      return totalChars
    },
  }
}

// Records the exact content ref that hydrated each avatar object returned by
// `fillTeamPhotos`, so evicted refs can be reused from `prev` without refetching
// while stale placeholders and unconfirmed optimistic uploads are never mistaken
// for a hydrated ref.
const hydratedLoadedRef = new WeakMap<object, string>()

function loadedRefOf(avatar: { image?: string; imageRef?: string } | null | undefined): string | undefined {
  if (avatar == null || avatar.image === undefined) return undefined
  return hydratedLoadedRef.get(avatar)
}

// Keep the previous photo while its replacement loads; no ref means it was removed.
export function fillTeamPhotos(
  team: TeamState,
  prev: TeamState | null,
  cache: Pick<Map<string, string>, 'get'>,
  fetch: (id: string, ref: string, group: boolean) => void,
): TeamState {
  const hydratedByRef = new Map<string, string>()
  const collectHydrated = (entries: readonly (Bot | Room)[] | undefined) => {
    if (entries === undefined) return
    for (const item of entries) {
      const image = item.avatar?.image
      if (image === undefined) continue
      const loadedRef = loadedRefOf(item.avatar)
      if (loadedRef !== undefined && !hydratedByRef.has(loadedRef)) {
        hydratedByRef.set(loadedRef, image)
      }
    }
  }
  collectHydrated(prev?.bots)
  collectHydrated(prev?.rooms)

  const fill = <T extends Bot | Room>(entries: T[], previous: T[], group: boolean): T[] => {
    const prevById = new Map<string, T>()
    for (const item of previous) prevById.set(item.id, item)

    return entries.map(entry => {
      const ref = entry.avatar?.imageRef
      if (ref === undefined) return entry
      const cached = cache.get(ref)
      if (cached !== undefined) {
        if (entry.avatar?.image === cached && loadedRefOf(entry.avatar) === ref) return entry
        const nextAvatar = { ...entry.avatar, image: cached }
        hydratedLoadedRef.set(nextAvatar, ref)
        return { ...entry, avatar: nextAvatar }
      }
      // Entry already holds a genuinely hydrated image for this exact content ref.
      if (entry.avatar?.image !== undefined && loadedRefOf(entry.avatar) === ref) {
        return entry
      }
      const prevEntry = prevById.get(entry.id)
      const prevImage = prevEntry?.avatar?.image
      const prevLoadedRef = loadedRefOf(prevEntry?.avatar)
      // Reuse the matching already-displayed photo from `prev` (or another entry with
      // the same content hash) instead of re-fetching refs evicted from `photoCache`.
      if (prevImage !== undefined && prevLoadedRef === ref) {
        if (entry.avatar?.image === prevImage && loadedRefOf(entry.avatar) === ref) return entry
        const nextAvatar = { ...entry.avatar, image: prevImage }
        hydratedLoadedRef.set(nextAvatar, ref)
        return { ...entry, avatar: nextAvatar }
      }
      const reused = hydratedByRef.get(ref)
      if (reused !== undefined) {
        if (entry.avatar?.image === reused && loadedRefOf(entry.avatar) === ref) return entry
        const nextAvatar = { ...entry.avatar, image: reused }
        hydratedLoadedRef.set(nextAvatar, ref)
        return { ...entry, avatar: nextAvatar }
      }
      fetch(entry.id, ref, group)
      if (prevImage === undefined) return entry
      if (entry.avatar?.image === prevImage && loadedRefOf(entry.avatar) === prevLoadedRef) {
        return entry
      }
      const placeholder = { ...entry.avatar, image: prevImage }
      if (prevLoadedRef !== undefined) hydratedLoadedRef.set(placeholder, prevLoadedRef)
      return { ...entry, avatar: placeholder }
    })
  }
  const bots = fill(team.bots, prev?.bots ?? [], false)
  const rooms = team.rooms === undefined ? undefined : fill(team.rooms, prev?.rooms ?? [], true)
  return bots.every((bot, index) => bot === team.bots[index]) && (rooms === undefined || rooms.every((room, index) => room === team.rooms?.[index])) ? team : { ...team, bots, rooms }
}
