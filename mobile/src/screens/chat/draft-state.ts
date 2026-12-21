import { createContext, useCallback, useContext, useEffect, useState } from 'react'

// Interactive cards live in virtualized chat rows. Their unfinished input is kept in
// memory, one store per open chat, so a row unmounted while the user scrolls does not
// lose it. Leaving the chat or switching computers drops the store.
export type Drafts = Map<string, unknown>

const DraftContext = createContext<Drafts | null>(null)
export const DraftProvider = DraftContext.Provider
export const useDrafts = (): Drafts | null => useContext(DraftContext)

type Initial<T> = T | (() => T)
const initialOf = <T>(initial: Initial<T>): T => typeof initial === 'function' ? (initial as () => T)() : initial

// A card without an identity has no key: it keeps plain state and never shares a draft.
export function usePersistentState<T>(key: string | undefined, initial: Initial<T>): [T, (next: T | ((prev: T) => T)) => void] {
  const drafts = useDrafts()
  const read = () => key !== undefined && drafts?.has(key) ? drafts.get(key) as T : initialOf(initial)
  const [value, setValue] = useState<T>(read)
  useEffect(() => { setValue(read()) }, [drafts, key])
  const set = useCallback((next: T | ((prev: T) => T)) => {
    setValue(prev => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
      if (key !== undefined) drafts?.set(key, resolved)
      return resolved
    })
  }, [drafts, key])
  return [value, set]
}

const under = (key: string, prefix: string): boolean => key === prefix || key.startsWith(`${prefix}/`)

export function clearDrafts(drafts: Drafts | null, prefix: string | undefined): void {
  if (drafts === null || prefix === undefined) return
  for (const key of [...drafts.keys()]) if (under(key, prefix)) drafts.delete(key)
}

// Drops the drafts of one kind whose request is no longer waiting.
export function keepDrafts(drafts: Drafts, kind: string, waiting: string[]): void {
  for (const key of [...drafts.keys()]) {
    if (key.startsWith(kind) && !waiting.some(prefix => under(key, prefix))) drafts.delete(key)
  }
}
