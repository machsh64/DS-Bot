// Kill-list circuit breaker for DS Bot plugins.
//
// A kill list is a signed-down-by-time revocation document distributed beside the
// plugin registry: when a plugin version turns out to be malicious or dangerously
// broken, the team-wide circuit breaker refuses activation immediately instead of
// waiting for every user to uninstall. Safety properties:
//   - anti-rollback: a document whose `issuedAt` is older than the cached one is
//     never applied, so a replayed stale list cannot un-kill a plugin;
//   - far-future rejection: `issuedAt` implausibly ahead of the host clock is
//     rejected, so a crafted document cannot pin itself ahead of every future update;
//   - offline tolerance: evaluation always reads the local cache only, so startup
//     never blocks on the network and a missing/invalid cache simply means no kills.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { satisfies as semverSatisfies, valid as semverValid, validRange } from 'semver'
import { replaceFile } from '../files.js'

export const KILL_LIST_MAX_AGE_FUTURE_MS = 24 * 60 * 60 * 1000
export const KILL_LIST_MAX_ENTRIES = 500
const ENTRY_ID_RE = /^[a-z0-9][a-z0-9:._/@-]{1,120}$/i

function parseIssuedAt(value, now) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Kill list requires an "issuedAt" timestamp.')
  const time = Date.parse(value)
  if (!Number.isFinite(time)) throw new Error('Kill list "issuedAt" is not a valid timestamp.')
  if (time > now() + KILL_LIST_MAX_AGE_FUTURE_MS) {
    throw new Error('Kill list "issuedAt" is implausibly far in the future.')
  }
  return { time, iso: new Date(time).toISOString() }
}

/**
 * Validate a raw kill-list document. Throws on any structural violation — a kill
 * list is fail-closed data, and half-valid revocation is worse than none.
 *
 * Schema (version 1):
 *   { schemaVersion: 1, issuedAt: ISO-8601, entries: [{ id, versions?, contentHashes?, reason? }] }
 *
 * @returns {{ schemaVersion: 1, issuedAt: string, issuedAtMs: number, entries: object[] }}
 */
export function validateKillListDocument(raw, { now = Date.now } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Kill list document must be a JSON object.')
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported kill list schemaVersion: ${raw.schemaVersion}.`)
  }
  const { time, iso } = parseIssuedAt(raw.issuedAt, now)
  if (!Array.isArray(raw.entries)) {
    throw new Error('Kill list document must contain an "entries" array.')
  }
  const entries = []
  const seen = new Set()
  // Invalid entries are filtered BEFORE the cap so a padded document cannot push
  // valid kills past the entry limit.
  for (const item of raw.entries) {
    if (entries.length >= KILL_LIST_MAX_ENTRIES) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    // Ids are normalized to lowercase at the validation boundary; evaluation compares
    // lowercase too, so casing can never split or duplicate a kill.
    const id = String(item.id ?? '').trim().toLowerCase()
    if (!ENTRY_ID_RE.test(id)) continue
    if (seen.has(id)) continue
    const entry = { id }
    if (item.versions != null) {
      const range = String(item.versions).trim()
      if (!range || validRange(range) === null) continue
      entry.versions = range
    }
    if (item.contentHashes != null) {
      if (!Array.isArray(item.contentHashes)) {
        if (!entry.versions) continue
      } else {
        const hashes = [...new Set(item.contentHashes
          .map(h => String(h ?? '').trim().toLowerCase())
          .filter(h => /^[0-9a-f]{64}$/.test(h)))]
        if (hashes.length > 0) entry.contentHashes = hashes
        else if (!entry.versions) continue
      }
    }
    // An entry that matches neither version nor content hash would kill every install
    // of the plugin; that is a deliberate kill switch, so it stays valid.
    if (typeof item.reason === 'string' && item.reason.trim()) {
      entry.reason = item.reason.trim().slice(0, 300)
    }
    seen.add(id)
    entries.push(entry)
  }
  return { schemaVersion: 1, issuedAt: iso, issuedAtMs: time, entries }
}

/**
 * Evaluate the kill list against one plugin activation.
 *
 * @param {{ entries: object[] }} list - validated kill list (any source)
 * @param {{ id: string, version?: string | null, contentHash?: string | null }} target
 * @returns {{ id: string, reason: string | null, versions?: string } | null} the matching entry or null
 */
export function evaluateKillEntry(list, { id, version = null, contentHash = null } = {}) {
  if (!list || !Array.isArray(list.entries) || typeof id !== 'string' || !id) return null
  const needle = id.toLowerCase()
  for (const entry of list.entries) {
    if (entry.id !== needle) continue
    // A content-hash match is exact regardless of version.
    if (typeof contentHash === 'string' && entry.contentHashes?.includes(contentHash.toLowerCase())) {
      return entry
    }
    if (entry.versions) {
      // `*` kills every version of the id, including installs whose version is unknown
      // or floating — the only range shape that can honestly claim that. Other ranges
      // match exact semver only: an unknown version neither satisfies nor escapes them.
      if (entry.versions === '*') return entry
      if (version && semverValid(version) && semverSatisfies(version, entry.versions)) return entry
      continue
    }
    if (entry.contentHashes) {
      // Hash-only entry: matches only exact content hashes, already checked above.
      continue
    }
    return entry
  }
  return null
}

/**
 * Merge kill-list documents from independent sources. Entries are additive across
 * sources: any source may kill a plugin, and no source can un-kill another source's
 * entries (the document-level anti-rollback is per source, see the store below).
 */
export function mergeKillLists(documents) {
  const entries = []
  const seen = new Set()
  let newest = 0
  for (const doc of documents) {
    if (!doc) continue
    newest = Math.max(newest, doc.issuedAtMs ?? 0)
    for (const entry of doc.entries ?? []) {
      // Structured dedupe key: distinct version ranges of one id are distinct kills,
      // and no delimiter collision is possible.
      const key = JSON.stringify([entry.id, entry.versions ?? null, entry.contentHashes ?? null])
      if (seen.has(key)) continue
      seen.add(key)
      entries.push(entry)
    }
  }
  return { entries, issuedAtMs: newest }
}

/**
 * Persistent per-source kill-list store. The cache file at `cachePath` is local,
 * offline-first state: `load()` reads it once, `updateFromSource()` applies a fetched
 * document when it is at least as new as the cached one for that source, and
 * `evaluate()` answers synchronously from memory.
 */
export function createKillListStore({
  cachePath,
  now = Date.now,
  writable = true,
  captureWriteLease = null,
  assertWriteLease = null,
  allowedSources = null,
} = {}) {
  const normalizeSourceId = sourceId => String(sourceId ?? '').trim().toLowerCase()
  /** @type {Map<string, { schemaVersion: 1, issuedAt: string, issuedAtMs: number, entries: object[] }>} */
  const perSource = new Map()
  const allowedSet = allowedSources instanceof Set || Array.isArray(allowedSources)
    ? new Set([...allowedSources].map(normalizeSourceId).filter(Boolean))
    : null
  const isAllowedSource = (sourceId) => {
    if (!allowedSet) return true
    const clean = normalizeSourceId(sourceId)
    return clean !== '' && allowedSet.has(clean)
  }
  const droppedDisallowedOnLoad = new Set()
  /** @type {Map<string, number>} */
  const pendingDiskRemovals = new Map()
  let mutationSeq = 0
  let persistedSeq = 0
  let loadPromise = null
  let loaded = false
  let writeChain = Promise.resolve()

  async function load() {
    if (!loadPromise) {
      loadPromise = (async () => {
        if (!cachePath) {
          loaded = true
          return
        }
        try {
          const text = await readFile(cachePath, 'utf8')
          const parsed = JSON.parse(text)
          if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1 || typeof parsed.sources !== 'object') return
          for (const [sourceId, doc] of Object.entries(parsed.sources)) {
            const cleanId = normalizeSourceId(sourceId)
            if (!isAllowedSource(cleanId)) {
              if (cleanId) droppedDisallowedOnLoad.add(cleanId)
              continue
            }
            if (!cleanId) continue
            try {
              const validDoc = validateKillListDocument(doc, { now: () => Number.POSITIVE_INFINITY })
              const existing = perSource.get(cleanId)
              if (!existing || validDoc.issuedAtMs >= existing.issuedAtMs) {
                perSource.set(cleanId, validDoc)
              }
            } catch { /* a corrupt per-source entry is dropped, the rest survives */ }
          }
        } catch { /* missing or corrupt cache means no kills yet */ } finally {
          loaded = true
        }
      })()
    }
    return loadPromise
  }

  function snapshotSources() {
    const sources = {}
    for (const [sourceId, doc] of perSource) {
      sources[sourceId] = { schemaVersion: 1, issuedAt: doc.issuedAt, entries: doc.entries }
    }
    return { schemaVersion: 1, sources }
  }

  const NO_LEASE_ARG = Symbol('no-lease')
  const hasLeaseFence = typeof captureWriteLease === 'function' && typeof assertWriteLease === 'function'
  const isWritable = () => (typeof writable === 'function' ? Boolean(writable()) : writable !== false)

  async function mergeNewerDiskState() {
    let diskNeedsWrite = false
    let parsed = null
    try {
      const text = await readFile(cachePath, 'utf8')
      const raw = JSON.parse(text)
      if (raw && typeof raw === 'object' && raw.schemaVersion === 1 && raw.sources && typeof raw.sources === 'object') {
        parsed = raw
      } else {
        diskNeedsWrite = true
      }
    } catch {
      diskNeedsWrite = true
    }
    if (!parsed) return true

    const diskSources = parsed.sources
    const seenDiskNormalized = new Set()
    for (const [diskId, rawDiskDoc] of Object.entries(diskSources)) {
      const cleanId = normalizeSourceId(diskId)
      if (!cleanId || !isAllowedSource(cleanId) || pendingDiskRemovals.has(cleanId)) {
        diskNeedsWrite = true
        continue
      }
      if (seenDiskNormalized.has(cleanId)) {
        diskNeedsWrite = true
      }
      seenDiskNormalized.add(cleanId)
      let diskDoc
      try {
        diskDoc = validateKillListDocument(rawDiskDoc, { now: () => Number.POSITIVE_INFINITY })
      } catch {
        diskNeedsWrite = true
        continue
      }
      const memDoc = perSource.get(cleanId)
      if (!memDoc || diskDoc.issuedAtMs > memDoc.issuedAtMs) {
        // Anti-rollback across hosts: another host wrote a strictly newer kill list
        // while this window was read-only or lost its lock. Adopt it instead of rolling back.
        perSource.set(cleanId, diskDoc)
      } else if (
        memDoc.issuedAtMs > diskDoc.issuedAtMs
        || JSON.stringify(memDoc.entries) !== JSON.stringify(diskDoc.entries)
      ) {
        diskNeedsWrite = true
      }
    }
    for (const memId of perSource.keys()) {
      if (!seenDiskNormalized.has(memId)) {
        diskNeedsWrite = true
        break
      }
    }
    return diskNeedsWrite
  }

  async function persist(capturedLease = NO_LEASE_ARG) {
    // Read-only windows share the team directory and must never write into it; their
    // kill evaluation is in-memory for the session, and the writable window owns the
    // cache. When lease callbacks are provided, assert the captured write lease at
    // every pre-write / pre-rename fence so a lost-and-reclaimed lock cannot rename
    // a stale snapshot over a newer kill list written by another host.
    if (!cachePath) return false
    let lease = capturedLease
    if (hasLeaseFence) {
      if (lease === NO_LEASE_ARG) lease = captureWriteLease()
      if (!lease) return false
    } else if (!isWritable()) {
      return false
    }
    const ensureWritable = () => {
      if (hasLeaseFence) {
        assertWriteLease(lease)
      } else if (!isWritable()) {
        throw new Error('kill-list cache is read-only')
      }
    }
    const op = writeChain.then(async () => {
      ensureWritable()
      const diskNeedsWrite = await mergeNewerDiskState()
      ensureWritable()
      const seqAtSnapshot = mutationSeq
      if (!diskNeedsWrite) {
        if (seqAtSnapshot > persistedSeq) persistedSeq = seqAtSnapshot
        for (const [removedId, removedSeq] of pendingDiskRemovals) {
          if (removedSeq <= persistedSeq) pendingDiskRemovals.delete(removedId)
        }
        return true
      }
      const payload = JSON.stringify(snapshotSources(), null, 2)
      const temp = `${cachePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      try {
        await mkdir(dirname(cachePath), { recursive: true })
        ensureWritable()
        await writeFile(temp, payload, 'utf8')
        ensureWritable()
        await replaceFile(temp, cachePath, ensureWritable, { sync: hasLeaseFence })
        if (seqAtSnapshot > persistedSeq) persistedSeq = seqAtSnapshot
        for (const [removedId, removedSeq] of pendingDiskRemovals) {
          if (removedSeq <= persistedSeq) pendingDiskRemovals.delete(removedId)
        }
        return true
      } catch {
        await unlink(temp).catch(() => {})
        /* cache write is best-effort; evaluation is in-memory anyway */
        return false
      }
    }).catch(() => false)
    writeChain = op.then(() => {}, () => {})
    return op
  }

  /**
   * Remove one source's persisted kill-list rules (e.g. when a registry source is removed).
   *
   * @returns {Promise<{ removed: boolean }>}
   */
  async function removeSource(sourceId) {
    const lease = hasLeaseFence ? (captureWriteLease() ?? null) : NO_LEASE_ARG
    if (!loaded) await load()
    const id = normalizeSourceId(sourceId)
    if (!id) return { removed: false }
    const hadLegacyDisk = droppedDisallowedOnLoad.has(id)
    const hadPendingRemoval = pendingDiskRemovals.has(id)
    const removedMemory = perSource.delete(id)
    if (removedMemory) {
      mutationSeq += 1
      pendingDiskRemovals.set(id, mutationSeq)
    }
    if (!removedMemory && !hadLegacyDisk && !hadPendingRemoval) return { removed: false }
    const persisted = await persist(lease)
    if (hadLegacyDisk && persisted) droppedDisallowedOnLoad.delete(id)
    return { removed: removedMemory || ((hadLegacyDisk || hadPendingRemoval) && persisted) }
  }

  /**
   * Drop any persisted source not present in `activeSourceIds`.
   *
   * @returns {Promise<{ removed: boolean, removedCount: number }>}
   */
  async function pruneSources(activeSourceIds) {
    const lease = hasLeaseFence ? (captureWriteLease() ?? null) : NO_LEASE_ARG
    if (!loaded) await load()
    const keep = new Set(
      Array.isArray(activeSourceIds) || activeSourceIds instanceof Set
        ? [...activeSourceIds].map(normalizeSourceId).filter(Boolean)
        : [],
    )
    const legacyToDrop = []
    for (const id of droppedDisallowedOnLoad) {
      if (!keep.has(normalizeSourceId(id))) legacyToDrop.push(id)
    }
    const pendingToDrop = []
    for (const id of pendingDiskRemovals.keys()) {
      if (!keep.has(normalizeSourceId(id))) pendingToDrop.push(id)
    }
    let removedMemoryCount = 0
    for (const id of perSource.keys()) {
      if (!keep.has(normalizeSourceId(id))) {
        perSource.delete(id)
        mutationSeq += 1
        pendingDiskRemovals.set(id, mutationSeq)
        removedMemoryCount += 1
      }
    }
    if (removedMemoryCount === 0 && legacyToDrop.length === 0 && pendingToDrop.length === 0) {
      return { removed: false, removedCount: 0 }
    }
    const persisted = await persist(lease)
    let removedDiskCount = 0
    if (persisted) {
      for (const id of legacyToDrop) {
        if (droppedDisallowedOnLoad.delete(id)) removedDiskCount += 1
      }
      for (const id of pendingToDrop) {
        if (!pendingDiskRemovals.has(id)) removedDiskCount += 1
      }
    }
    const removedCount = removedMemoryCount + removedDiskCount
    return { removed: removedCount > 0, removedCount }
  }

  /**
   * Apply a freshly fetched kill-list document for one source. Anti-rollback: a
   * document strictly older than the cached one for the same source is ignored.
   * Far-future documents are already rejected by validation.
   *
   * @returns {{ applied: boolean, reason?: string }}
   */
  async function updateFromSource(sourceId, rawDoc) {
    const lease = hasLeaseFence ? (captureWriteLease() ?? null) : NO_LEASE_ARG
    if (!loaded) await load()
    const id = normalizeSourceId(sourceId) || 'unknown'
    if (!isAllowedSource(id)) {
      return { applied: false, reason: 'untrusted-source' }
    }
    let doc
    try {
      doc = validateKillListDocument(rawDoc, { now })
    } catch (error) {
      return { applied: false, reason: error?.message ?? String(error) }
    }
    const existing = perSource.get(id)
    if (existing && doc.issuedAtMs < existing.issuedAtMs) {
      return { applied: false, reason: 'stale' }
    }
    // Re-applying the byte-identical document is a no-op: only genuinely new or
    // changed kill state may wake reconciliation, or every catalog refresh would loop.
    // Still retry disk persistence if an earlier update/removal could not be flushed
    // (for example, while this window was read-only or lost its write lease).
    const unchanged = existing
      && existing.issuedAtMs === doc.issuedAtMs
      && JSON.stringify(existing.entries) === JSON.stringify(doc.entries)
    perSource.set(id, doc)
    pendingDiskRemovals.delete(id)
    if (!unchanged) mutationSeq += 1
    if (!unchanged || (cachePath && mutationSeq > persistedSeq)) {
      await persist(lease)
    }
    return { applied: true, changed: !unchanged }
  }

  /**
   * Synchronously evaluate one target against the merged cached lists.
   * Returns `{ killed: true, id, reason, issuedAt }` or null. Always offline-safe:
   * nothing here touches the network, and an unloaded cache means no matches.
   */
  function evaluate(target) {
    if (perSource.size === 0) return null
    const merged = mergeKillLists([...perSource.values()])
    const match = evaluateKillEntry(merged, target)
    if (!match) return null
    return {
      killed: true,
      id: match.id,
      reason: match.reason ?? null,
      versions: match.versions ?? null,
      issuedAtMs: merged.issuedAtMs,
    }
  }

  function listEntries() {
    return mergeKillLists([...perSource.values()]).entries.map(entry => ({ ...entry }))
  }

  return { load, updateFromSource, removeSource, pruneSources, evaluate, listEntries }
}
