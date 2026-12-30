import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'

let cachedKoffi

// Loads the `koffi` that DS Bot Desktop and DSH ship: from ds-bot's own node_modules
// tree, else from the trusted host entrypoint (`process.argv[1]` when absolute, with
// the bin symlink resolved). ds-bot must not depend on koffi itself: it has an install
// script, and pnpm fails `dsh plugin add` for a package that brings one in.
// Never consults `process.cwd()`, which can be untrusted.
export function loadKoffiModule(options) {
  const isDefault = options === undefined
  if (isDefault && cachedKoffi !== undefined) return cachedKoffi
  const requirePrimary = options?.requirePrimary ?? (() => createRequire(import.meta.url)('koffi'))
  const hostEntry = options !== undefined && Object.hasOwn(options, 'hostEntry') ? options.hostEntry : process.argv[1]
  const requireFromHost = options?.requireFromHost ?? ((entry) => createRequire(realpathSync(entry))('koffi'))
  try {
    const mod = requirePrimary()
    if (isDefault) cachedKoffi = mod
    return mod
  } catch {}
  if (typeof hostEntry === 'string' && isAbsolute(hostEntry)) {
    try {
      const mod = requireFromHost(hostEntry)
      if (isDefault) cachedKoffi = mod
      return mod
    } catch {}
  }
  if (isDefault) cachedKoffi = null
  return null
}
