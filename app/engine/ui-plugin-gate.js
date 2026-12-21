// Content hashing, consent fingerprinting, and kill-list gate for local drop-in UI plugins.
//
// Mirrors `ds-bot/src/host/plugins/{content-hash,consent,kill-list}.js` without cross-package
// imports so `dsbot-engine` stays self-contained when packed inside `app/node_modules/dsbot-engine`:
//   - Deterministic SHA-256 over the entire resolved drop-in plugin tree (NFC-sorted, symlink-escape
//     fail-closed, bounded file/byte limits, rejects special files like FIFOs/sockets, and hashes
//     every directory including `node_modules` so no executable file can hide outside the digest).
//   - Canonical SHA-256 consent fingerprint binding id, version, entry, pages, inject, and contentHash.
//   - Additive evaluation against `<DSH_HOME>/bot/plugin-kill-list.json` (by id, contentHash, `*`,
//     and semver version ranges).
//   - Serialized, atomic consent persistence in `<DSH_HOME>/bot/ui-plugin-consent.json` with
//     Windows rename retries and fail-closed read-only lock detection.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { satisfies as semverSatisfies, valid as semverValid, validRange as semverValidRange } from 'semver'

export const UI_PLUGIN_HASH_LIMITS = Object.freeze({
  maxFiles: 5000,
  maxBytes: 256 * 1024 * 1024,
})

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const CONSENT_FILE = 'ui-plugin-consent.json'
const KILL_LIST_FILE = 'plugin-kill-list.json'
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const consentWriteChains = new Map()

export class UiPluginGateError extends Error {
  constructor(code, message, status = 403) {
    super(message)
    this.name = 'UiPluginGateError'
    this.code = code
    this.status = status
  }
}

function updateField(hash, value) {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  const len = Buffer.allocUnsafe(4)
  len.writeUInt32BE(buf.byteLength, 0)
  hash.update(len)
  hash.update(buf)
}

function formatByteLimit(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return `${bytes} byte`
  const units = [
    { size: 1024 * 1024 * 1024, label: 'GB' },
    { size: 1024 * 1024, label: 'MB' },
    { size: 1024, label: 'KB' },
  ]
  for (const { size, label } of units) {
    if (bytes >= size) {
      const value = bytes / size
      return `${Number.isInteger(value) ? value : Number(value.toFixed(1))} ${label}`
    }
  }
  return `${bytes} byte`
}

async function hashFileDigest(filePath, remaining) {
  const fileHash = createHash('sha256')
  let bytes = 0
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(filePath)
    stream.on('error', reject)
    stream.on('data', (chunk) => {
      remaining.bytes -= chunk.byteLength
      if (remaining.bytes < 0) {
        stream.destroy()
        reject(new UiPluginGateError('too-large', `UI plugin directory exceeds the ${formatByteLimit(remaining.limit)} content hash limit.`))
        return
      }
      bytes += chunk.byteLength
      fileHash.update(chunk)
    })
    stream.on('end', resolvePromise)
  })
  return { digest: fileHash.digest(), bytes }
}

/**
 * Compute a deterministic SHA-256 digest over the entire resolved UI plugin directory tree.
 * Includes `node_modules` and all subdirectories so no servable file escapes the consent hash;
 * rejects escaping symlinks, unsupported special files, and oversized trees fail-closed.
 */
export async function hashUiPluginTree(dir, {
  maxFiles = UI_PLUGIN_HASH_LIMITS.maxFiles,
  maxBytes = UI_PLUGIN_HASH_LIMITS.maxBytes,
} = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new UiPluginGateError('unreadable', 'UI plugin directory path is missing.')
  }
  const root = resolve(dir)
  let rootReal
  try {
    rootReal = await realpath(root)
  } catch {
    throw new UiPluginGateError('unreadable', `UI plugin directory "${root}" cannot be read.`)
  }
  const rootStat = await lstat(rootReal).catch(() => null)
  if (!rootStat?.isDirectory()) {
    throw new UiPluginGateError('not-directory', `UI plugin path "${root}" is not a directory.`)
  }

  const hash = createHash('sha256')
  const remaining = { bytes: maxBytes, limit: maxBytes }
  let files = 0
  let totalBytes = 0

  const walk = async (current) => {
    const entries = await readdir(current, { withFileTypes: true })
    entries.sort((a, b) => {
      const an = a.name.normalize('NFC')
      const bn = b.name.normalize('NFC')
      return an < bn ? -1 : an > bn ? 1 : 0
    })
    for (const entry of entries) {
      const full = join(current, entry.name)
      const rel = relative(rootReal, full).split(sep).join('/').normalize('NFC')
      const stat = await lstat(full)
      if (stat.isSymbolicLink()) {
        const target = await readlink(full)
        const resolvedTarget = resolve(current, target)
        const canonicalTarget = await realpath(resolvedTarget).catch(() => resolvedTarget)
        const inner = relative(rootReal, canonicalTarget)
        const inside = inner === '' || (!isAbsolute(inner) && inner !== '..' && !inner.startsWith(`..${sep}`))
        if (!inside) {
          throw new UiPluginGateError('symlink-escape', `Symlink "${rel}" escapes the UI plugin directory.`)
        }
        updateField(hash, 'link')
        updateField(hash, rel)
        updateField(hash, target.normalize('NFC'))
        continue
      }
      if (stat.isDirectory()) {
        updateField(hash, 'dir')
        updateField(hash, rel)
        await walk(full)
        continue
      }
      if (!stat.isFile()) {
        throw new UiPluginGateError('unsupported-entry', `Unsupported filesystem entry "${rel}" in UI plugin directory.`)
      }
      files += 1
      if (files > maxFiles) {
        throw new UiPluginGateError('too-many-files', `UI plugin directory exceeds the ${maxFiles}-file content hash limit.`)
      }
      const { digest, bytes } = await hashFileDigest(full, remaining)
      totalBytes += bytes
      updateField(hash, 'file')
      updateField(hash, rel)
      updateField(hash, digest)
    }
  }

  await walk(rootReal)
  return { hash: hash.digest('hex'), files, bytes: totalBytes }
}

function cleanSortedList(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map(item => String(item ?? '').trim()).filter(Boolean))].sort()
}

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * Canonical SHA-256 consent fingerprint for a drop-in local ESM UI plugin.
 */
export function uiPluginConsentFingerprint({ id, version = null, entry, pages, inject, contentHash }) {
  const canonical = {
    contentHash: typeof contentHash === 'string' && contentHash ? contentHash.toLowerCase() : null,
    entry: typeof entry === 'string' && entry ? entry : null,
    id: typeof id === 'string' && id ? id : null,
    inject: cleanSortedList(inject),
    pages: cleanSortedList(pages),
    version: typeof version === 'string' && version.trim() ? version.trim() : null,
  }
  return createHash('sha256').update(canonicalize(canonical), 'utf8').digest('hex')
}

/**
 * Evaluate a version against a semver range using the same `semver` package and semantics
 * as `ds-bot/src/host/plugins/kill-list.js`.
 */
export function satisfiesSemverRange(version, range) {
  if (typeof range !== 'string' || range.trim() === '') return false
  const trimmed = range.trim()
  if (trimmed === '*') return true
  if (semverValidRange(trimmed) === null) return false
  return Boolean(version && semverValid(version) && semverSatisfies(version, trimmed))
}

/**
 * Read and merge all validated kill-list entries from `<botHome>/plugin-kill-list.json`.
 * Missing or corrupt cache returns an empty list (offline-tolerant, matching `kill-list.js`).
 */
export async function loadUiPluginKillList(botHome) {
  if (typeof botHome !== 'string' || botHome.trim() === '') return []
  const cachePath = join(resolve(botHome), KILL_LIST_FILE)
  let parsed
  try {
    parsed = JSON.parse(await readFile(cachePath, 'utf8'))
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1 || !parsed.sources || typeof parsed.sources !== 'object') {
    return []
  }
  const merged = []
  const seen = new Set()
  for (const doc of Object.values(parsed.sources)) {
    if (!doc || typeof doc !== 'object' || doc.schemaVersion !== 1 || !Array.isArray(doc.entries)) continue
    for (const item of doc.entries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : ''
      if (!id) continue
      const versions = typeof item.versions === 'string' && item.versions.trim() ? item.versions.trim() : null
      const contentHashes = Array.isArray(item.contentHashes)
        ? [...new Set(item.contentHashes.map(h => String(h ?? '').trim().toLowerCase()).filter(h => SHA256_HEX_RE.test(h)))]
        : []
      const reason = typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim().slice(0, 300) : null
      const key = JSON.stringify([id, versions, contentHashes])
      if (seen.has(key)) continue
      seen.add(key)
      merged.push({ id, versions, contentHashes, reason })
    }
  }
  return merged
}

/**
 * Match a UI plugin against merged kill-list entries by candidate ids, content hash, and semver range.
 * Mirrors `ds-bot/src/host/plugins/kill-list.js` `evaluateKillEntry`:
 *   1. Exact content-hash match wins regardless of version.
 *   2. `versions === '*'` kills every version (including unknown versions).
 *   3. Other `versions` ranges match exact semver only (unknown versions never satisfy them).
 *   4. An entry with neither `versions` nor `contentHashes` is a blanket kill for that id.
 */
export function matchUiPluginKillList(entries, { ids = [], version = null, contentHash = null } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null
  const needles = new Set(ids.map(id => String(id ?? '').trim().toLowerCase()).filter(Boolean))
  const hashNeedle = typeof contentHash === 'string' && SHA256_HEX_RE.test(contentHash.toLowerCase())
    ? contentHash.toLowerCase()
    : null

  for (const entry of entries) {
    if (!needles.has(entry.id)) continue
    if (hashNeedle && entry.contentHashes.includes(hashNeedle)) return entry
    if (entry.versions) {
      if (entry.versions === '*') return entry
      if (version && satisfiesSemverRange(version, entry.versions)) return entry
      continue
    }
    if (entry.contentHashes.length > 0) continue
    return entry
  }
  return null
}

/**
 * Read persisted local UI plugin consent records from `<botHome>/ui-plugin-consent.json`.
 * Missing or corrupt file fails closed to an empty map (every local ESM plugin requires approval).
 */
export async function readUiPluginConsentStore(botHome) {
  if (typeof botHome !== 'string' || botHome.trim() === '') return {}
  const consentPath = join(resolve(botHome), CONSENT_FILE)
  try {
    const parsed = JSON.parse(await readFile(consentPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1 || !parsed.plugins || typeof parsed.plugins !== 'object' || Array.isArray(parsed.plugins)) {
      return {}
    }
    const clean = {}
    for (const [id, rec] of Object.entries(parsed.plugins)) {
      if (!rec || typeof rec !== 'object' || typeof rec.fingerprint !== 'string' || !SHA256_HEX_RE.test(rec.fingerprint)) continue
      clean[id] = {
        fingerprint: rec.fingerprint,
        contentHash: typeof rec.contentHash === 'string' ? rec.contentHash : null,
        grantedAt: typeof rec.grantedAt === 'string' ? rec.grantedAt : null,
      }
    }
    return clean
  } catch {
    return {}
  }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Fail-closed check for whether another host currently owns `<botHome>/state.lock`.
 * Treats another live PID, another hostname, or an unreadable/corrupt lock file as locked.
 */
export function isBotHomeLockedByOther(botHome) {
  if (typeof botHome !== 'string' || botHome.trim() === '') return false
  const lockPath = join(resolve(botHome), 'state.lock')
  if (!existsSync(lockPath)) return false
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (!lock || typeof lock !== 'object' || Array.isArray(lock)) return true
    if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0) return true
    if (typeof lock.host === 'string' && lock.host !== '' && lock.host !== hostname()) {
      return true
    }
    if (lock.pid !== process.pid && pidAlive(lock.pid)) {
      return true
    }
    return false
  } catch {
    // Fail closed when a lock file exists but cannot be parsed (e.g. concurrent write or corruption).
    return true
  }
}

async function atomicReplace(tempPath, targetPath) {
  const maxAttempts = process.platform === 'win32' ? 6 : 2
  let lastError
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rename(tempPath, targetPath)
      return
    } catch (error) {
      lastError = error
      if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt === maxAttempts - 1) throw error
      await new Promise(resolveDelay => setTimeout(resolveDelay, 25 * (attempt + 1)))
    }
  }
  throw lastError
}

/**
 * Serialized, atomic persistence of one local UI plugin consent record in `<botHome>/ui-plugin-consent.json`.
 */
export function writeUiPluginConsentRecord(botHome, id, { fingerprint, contentHash, grantedAt = new Date().toISOString() }, { writable } = {}) {
  if (typeof botHome !== 'string' || botHome.trim() === '') {
    return Promise.reject(new UiPluginGateError('no-bot-home', 'Cannot save UI plugin approval without a Bot data directory.', 500))
  }
  const dir = resolve(botHome)
  const consentPath = join(dir, CONSENT_FILE)
  const prev = consentWriteChains.get(consentPath) ?? Promise.resolve()

  const run = async () => {
    const canWrite = typeof writable === 'function' ? writable() : (writable ?? !isBotHomeLockedByOther(dir))
    if (!canWrite) {
      throw new UiPluginGateError('read-only', 'This window is read-only; approve local UI plugins from the active window.', 403)
    }
    const existing = await readUiPluginConsentStore(dir)
    existing[id] = { fingerprint, contentHash, grantedAt }
    await mkdir(dir, { recursive: true })
    const temp = `${consentPath}.tmp-${process.pid}-${randomUUID()}`
    const payload = `${JSON.stringify({ schemaVersion: 1, plugins: existing }, null, 2)}\n`
    try {
      await writeFile(temp, payload, { mode: 0o600 })
      await atomicReplace(temp, consentPath)
    } catch (error) {
      try { await unlink(temp) } catch {}
      throw error
    }
    return existing[id]
  }

  const next = prev.then(run, run)
  const tail = next.then(() => {}, () => {})
  consentWriteChains.set(consentPath, tail)
  tail.finally(() => {
    if (consentWriteChains.get(consentPath) === tail) consentWriteChains.delete(consentPath)
  })
  return next
}
