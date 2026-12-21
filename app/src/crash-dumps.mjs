// Crash dumps stay on this computer. Electron's Crashpad writes a minidump of a crashed process
// (the team window's renderer among them) into app.getPath('crashDumps'); nothing is uploaded.
// The log names the file, so a report can attach it and the crash can be symbolicated.
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

const DUMP_DEPTH = 3
// Crashpad stamps the file a moment after the exit the main process hears about.
const CLOCK_SLACK_MS = 2_000
const MINIDUMP_SIGNATURE = 0x504d444d
const MISC_INFO_STREAM = 15
const MISC1_PROCESS_ID = 1
const MAX_STREAMS = 256

export function startCrashDumps({ crashReporter, app, log = console }) {
  try {
    crashReporter.start({ uploadToServer: false })
    const dir = app.getPath('crashDumps')
    log.log(`DS Bot: crash dumps are kept in ${dir}`)
    // A dump named for one crash is never named for the next.
    const claimed = new Set()
    // Only the process id tells a renderer's dump from the GPU's or another process's.
    const waitFor = async (since, options = {}) => {
      if (!(options.pid > 0)) return undefined
      return waitForDump(dir, since, { ...options, claimed })
    }
    return { dir, waitFor }
  } catch (error) {
    log.warn(`DS Bot: crash dumps are off (${error instanceof Error ? error.message : String(error)})`)
    return { dir: undefined, waitFor: async () => undefined }
  }
}

const readAt = (fd, length, position) => {
  const buffer = Buffer.alloc(length)
  return readSync(fd, buffer, 0, length, position) === length ? buffer : undefined
}

/** The id of the process a minidump was written for (its MiscInfo stream), when it says. */
export function dumpProcessId(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const header = readAt(fd, 32, 0)
    if (header === undefined || header.readUInt32LE(0) !== MINIDUMP_SIGNATURE) return undefined
    const streams = header.readUInt32LE(8)
    if (streams > MAX_STREAMS) return undefined
    const directory = readAt(fd, streams * 12, header.readUInt32LE(12))
    if (directory === undefined) return undefined
    for (let index = 0; index < streams; index += 1) {
      if (directory.readUInt32LE(index * 12) !== MISC_INFO_STREAM) continue
      // Size of the info, its flags and the process id.
      if (directory.readUInt32LE(index * 12 + 4) < 12) return undefined
      const info = readAt(fd, 12, directory.readUInt32LE(index * 12 + 8))
      if (info === undefined || (info.readUInt32LE(4) & MISC1_PROCESS_ID) === 0) return undefined
      return info.readUInt32LE(8)
    }
    return undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * The newest minidump under `dir` written at or after `since` (ms since the epoch) that is not
 * `claimed`. With a `pid`, only a dump of that process counts: Crashpad also writes the dumps
 * of the GPU, utility and other renderer processes there.
 */
export function dumpSince(dir, since, { pid = 0, claimed } = {}) {
  let newest
  const walk = (folder, depth) => {
    let entries
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) { if (depth < DUMP_DEPTH) walk(path, depth + 1); continue }
      if (!entry.isFile() || !entry.name.endsWith('.dmp') || claimed?.has(path)) continue
      let mtime
      try { mtime = statSync(path).mtimeMs } catch { continue }
      if (mtime < since - CLOCK_SLACK_MS || (newest !== undefined && mtime <= newest.mtime)) continue
      if (pid > 0 && dumpProcessId(path) !== pid) continue
      newest = { path, mtime }
    }
  }
  walk(dir, 0)
  return newest?.path
}

export async function waitForDump(dir, since, { timeoutMs = 10_000, intervalMs = 250, pid, claimed } = {}) {
  const until = Date.now() + timeoutMs
  for (;;) {
    const found = dumpSince(dir, since, { pid, claimed })
    // Claimed in the turn it is found, so a waiter for another crash cannot take it as well.
    if (found !== undefined) claimed?.add(found)
    if (found !== undefined || Date.now() >= until) return found
    await new Promise((resolve) => { setTimeout(resolve, intervalMs).unref?.() })
  }
}
