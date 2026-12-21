import { createContext, useContext, useEffect, useRef } from 'react'

// Typed-but-unsent secret values never enter the draft store and never survive their
// screen moment. Each SecretBody registers a synchronous wipe (setValue('')) with the
// chat's wipe registry; the chat fires wipeAll on every exit path — submit, cancel,
// a failed call, a dropped link, the app going to background, the page hiding, a chat
// or computer switch, unmount — so plaintext cannot linger in memory past the moment
// the user would expect it gone. Registration order is stable and wiping is
// idempotent: a stale callback after unmount just clears its own dead closure.

export interface SensitiveWipeRegistry {
  register(wipe: () => void): () => void
  wipeAll(): void
  readonly size: number
}

export function createSensitiveWipeRegistry(): SensitiveWipeRegistry {
  const wipes = new Set<() => void>()
  return {
    register(wipe) {
      wipes.add(wipe)
      return () => { wipes.delete(wipe) }
    },
    wipeAll() {
      for (const wipe of [...wipes]) {
        try { wipe() } catch { /* one broken card never blocks the others' wipe */ }
      }
    },
    get size() { return wipes.size },
  }
}

const SensitiveWipeContext = createContext<SensitiveWipeRegistry | null>(null)
export const SensitiveWipeProvider = SensitiveWipeContext.Provider
export const useSensitiveWipeRegistry = (): SensitiveWipeRegistry | null => useContext(SensitiveWipeContext)

// A card registers its wipe once per mount. The latest closure always wins through
// the ref, so state setters captured in the effect never go stale.
export function useSensitiveWipe(wipe: () => void): void {
  const registry = useSensitiveWipeRegistry()
  const ref = useRef(wipe)
  ref.current = wipe
  useEffect(() => {
    if (registry === null) return undefined
    return registry.register(() => ref.current())
  }, [registry])
}
