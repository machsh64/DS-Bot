import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { dirname } from 'node:path'

// Refuse only renames into this directory, leaving the host's other writes alone.
export function busyRename(t, directory, failures = 1, error = Object.assign(new Error('file is busy'), { code: 'EPERM' }), onAttempt) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const renameSync = fs.renameSync
  const renameAsync = fsPromises.rename
  let attempts = 0
  const patchSync = t.mock.method(fs, 'renameSync', (from, to) => {
    if (dirname(to) === directory) {
      attempts += 1
      onAttempt?.(attempts)
      if (attempts <= failures) throw error
    }
    return renameSync(from, to)
  })
  const patchAsync = t.mock.method(fsPromises, 'rename', async (from, to) => {
    if (dirname(to) === directory) {
      attempts += 1
      if (attempts <= failures) throw error
    }
    return renameAsync(from, to)
  })
  Object.defineProperty(process, 'platform', { value: 'win32' })
  syncBuiltinESMExports()
  t.after(() => {
    patchSync.mock.restore()
    patchAsync.mock.restore()
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
  })
  return () => attempts
}
