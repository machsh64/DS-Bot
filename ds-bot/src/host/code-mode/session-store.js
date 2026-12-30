import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { replaceFileSync } from '../files.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_KEYS = 256
const MIN_MAX_TOMBSTONES = 512
const DEFAULT_SUMMARY_CHARS = 1200
const MAX_DESC_CHARS = 200

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function assertValidKey(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('Store key must be a non-empty string')
  }
  if (FORBIDDEN_KEYS.has(key)) {
    throw new TypeError(`Forbidden store key "${key}"`)
  }
}

function assertPositiveLimit(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a finite non-negative number`)
  }
  return Math.floor(value)
}

function normalizeDesc(desc, redact) {
  if (desc === undefined || desc === null) return ''
  const raw = String(desc).replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  const redacted = String(redact(raw)).replace(/\s+/g, ' ').trim()
  return redacted.length > MAX_DESC_CHARS ? `${redacted.slice(0, MAX_DESC_CHARS - 1)}…` : redacted
}

function redactJsonStrings(value, redact) {
  if (typeof value === 'string') {
    const out = redact(value)
    if (typeof out !== 'string') throw new TypeError('redact must return a string')
    return out
  }
  if (Array.isArray(value)) return value.map(item => redactJsonStrings(item, redact))
  if (value !== null && typeof value === 'object') {
    const out = Object.create(null)
    for (const [k, v] of Object.entries(value)) {
      const rk = redact(k)
      if (typeof rk !== 'string') throw new TypeError('redact must return a string')
      out[rk] = redactJsonStrings(v, redact)
    }
    return out
  }
  return value
}

function serializeWithRedaction(value, redact, isIdentityRedact) {
  let rawJson
  try {
    rawJson = JSON.stringify(value)
  } catch (error) {
    throw new TypeError(`Store value is not JSON-serializable: ${error.message}`)
  }
  if (rawJson === undefined) {
    throw new TypeError('Store value is not JSON-serializable')
  }
  if (isIdentityRedact) return rawJson

  // Always redact string leaves (and object keys) BEFORE JSON escaping so secrets
  // containing newlines, quotes, or backslashes cannot bypass redaction.
  const parsed = JSON.parse(rawJson)
  const leafRedactedJson = JSON.stringify(redactJsonStrings(parsed, redact))
  const finalRedacted = redact(leafRedactedJson)
  if (typeof finalRedacted !== 'string') {
    throw new TypeError('redact must return a string')
  }
  if (finalRedacted === leafRedactedJson) return leafRedactedJson
  try {
    JSON.parse(finalRedacted)
    return finalRedacted
  } catch {
    return leafRedactedJson
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`
}

function cloneEntry(entry) {
  return {
    key: entry.key,
    json: entry.json,
    bytes: entry.bytes,
    desc: entry.desc,
    updatedAt: entry.updatedAt,
  }
}

function formatKeyMeta(entry) {
  return {
    key: entry.key,
    bytes: entry.bytes,
    desc: entry.desc,
    updatedAt: entry.updatedAt,
  }
}

function renderKeyLine(entry) {
  const meta = formatBytes(entry.bytes)
  return entry.desc
    ? `- ${entry.key} (${meta}): ${entry.desc}`
    : `- ${entry.key} (${meta})`
}

export class ScriptSessionStore {
  constructor(options = {}) {
    const {
      maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
      maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES,
      maxKeys = DEFAULT_MAX_KEYS,
      redact,
      filePath,
      canPersist,
      onPersistError,
    } = options ?? {}

    this.maxTotalBytes = assertPositiveLimit(maxTotalBytes, 'maxTotalBytes')
    this.maxEntryBytes = assertPositiveLimit(maxEntryBytes, 'maxEntryBytes')
    this.maxKeys = assertPositiveLimit(maxKeys, 'maxKeys')
    this._isIdentityRedact = typeof redact !== 'function'
    this.redact = this._isIdentityRedact ? (s => s) : redact
    this.filePath = typeof filePath === 'string' && filePath.length > 0 ? filePath : null
    this._canPersist = typeof canPersist === 'function' ? canPersist : () => true
    this._onPersistError = typeof onPersistError === 'function' ? onPersistError : null
    this._entries = new Map()
    this._revisions = new Map()
    this._tombstones = new Set()
    this._deleteEpoch = 0
    this._maxTombstones = Math.max(this.maxKeys * 2, MIN_MAX_TOMBSTONES)
    this._totalBytes = 0
    this._persistSeq = 0
    this._destroyed = false

    this.reload()
  }

  /** Take the saved entries again, after another host may have written them. */
  reload() {
    if (!this.filePath) return
    if (!existsSync(this.filePath)) {
      this._reset()
      return
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      if (raw.trim().length === 0) this._reset()
      else this.restore(JSON.parse(raw), { persist: false })
    } catch (error) {
      this._onPersistError?.('load', error)
    }
  }

  /** Drop the entries and the file. A script that still holds this store can save nothing more. */
  destroy() {
    const filePath = this.filePath
    this.filePath = null
    this._destroyed = true
    this.clear()
    this._revisions.clear()
    this._tombstones.clear()
    if (filePath) rmSync(filePath, { force: true })
  }

  /** Returns why the entries are not on the disk. A store without a file never goes there. */
  _persist() {
    if (!this.filePath) return null
    if (!this._canPersist()) return 'another DS Bot holds the team'
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${++this._persistSeq}`
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const payload = JSON.stringify({
        version: 1,
        ...this.snapshot(),
      })
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      replaceFileSync(tmpPath, this.filePath)
      return null
    } catch (error) {
      try { rmSync(tmpPath, { force: true }) } catch {}
      this._onPersistError?.('save', error)
      return error?.code ?? String(error?.message ?? error)
    }
  }

  defaultRevision() {
    return this._deleteEpoch
  }

  _nextRevision(key) {
    return Math.max(this.revisionOf(key), this._deleteEpoch) + 1
  }

  _recordLiveRevision(key, rev) {
    this._tombstones.delete(key)
    this._revisions.set(key, rev)
  }

  _recordDeletedKey(key, rev) {
    this._tombstones.delete(key)
    this._revisions.set(key, rev)
    this._tombstones.add(key)
    while (this._tombstones.size > this._maxTombstones) {
      const oldest = this._tombstones.values().next().value
      this._tombstones.delete(oldest)
      const evictedRev = this._revisions.get(oldest) ?? 0
      this._revisions.delete(oldest)
      this._deleteEpoch = Math.max(this._deleteEpoch + 1, evictedRev)
    }
  }

  revisionOf(key) {
    if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) return 0
    if (this._revisions.has(key)) return this._revisions.get(key)
    return this._deleteEpoch
  }

  get(key) {
    if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) return undefined
    const entry = this._entries.get(key)
    return entry ? JSON.parse(entry.json) : undefined
  }

  keys() {
    const list = []
    for (const entry of this._entries.values()) {
      list.push(formatKeyMeta(entry))
    }
    list.sort((a, b) => cmpCodeUnit(a.key, b.key))
    return list
  }

  rawEntries() {
    const list = []
    for (const entry of this._entries.values()) {
      list.push({
        key: entry.key,
        json: entry.json,
        bytes: entry.bytes,
        desc: entry.desc,
        rev: this.revisionOf(entry.key),
      })
    }
    list.sort((a, b) => cmpCodeUnit(a.key, b.key))
    return list
  }

  revisionsSnapshot() {
    return new Map(this._revisions)
  }

  stats() {
    return {
      keyCount: this._entries.size,
      totalBytes: this._totalBytes,
      maxTotalBytes: this.maxTotalBytes,
    }
  }

  renderSummary(maxChars = DEFAULT_SUMMARY_CHARS) {
    const budget = typeof maxChars === 'number' && Number.isFinite(maxChars)
      ? Math.max(0, Math.floor(maxChars))
      : DEFAULT_SUMMARY_CHARS
    if (this._entries.size === 0 || budget === 0) return ''

    const sorted = [...this._entries.values()].sort((a, b) => cmpCodeUnit(a.key, b.key))
    const countLabel = sorted.length === 1 ? '1 key' : `${sorted.length} keys`
    const header = `Stored session keys (${countLabel}, ${formatBytes(this._totalBytes)} / ${formatBytes(this.maxTotalBytes)}):`

    if (header.length >= budget) {
      return header.slice(0, budget)
    }

    const lines = [header]
    let used = header.length

    for (let i = 0; i < sorted.length; i++) {
      const line = renderKeyLine(sorted[i])
      const remainingAfter = sorted.length - i - 1
      const moreLine = remainingAfter > 0 ? `... (+${remainingAfter} more)` : ''
      const reserve = moreLine ? 1 + moreLine.length : 0

      if (used + 1 + line.length + reserve <= budget) {
        lines.push(line)
        used += 1 + line.length
        continue
      }

      const fallbackMore = `... (+${sorted.length - i} more)`
      if (used + 1 + fallbackMore.length <= budget) {
        lines.push(fallbackMore)
      }
      break
    }

    return lines.join('\n')
  }

  clear() {
    this._reset()
    this._persist()
  }

  _reset() {
    for (const key of this._entries.keys()) {
      this._recordDeletedKey(key, this._nextRevision(key))
    }
    this._entries.clear()
    this._totalBytes = 0
  }

  snapshot() {
    const entries = [...this._entries.values()]
      .sort((a, b) => cmpCodeUnit(a.key, b.key))
      .map(cloneEntry)
    return {
      entries,
      totalBytes: this._totalBytes,
    }
  }

  restore(snapshot, { persist = true } = {}) {
    if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.entries)) {
      throw new TypeError('Invalid session store snapshot')
    }
    const next = new Map()
    let totalBytes = 0

    for (const raw of snapshot.entries) {
      if (!raw || typeof raw !== 'object') {
        throw new TypeError('Invalid entry in session store snapshot')
      }
      assertValidKey(raw.key)
      if (typeof raw.json !== 'string') {
        throw new TypeError(`Snapshot entry "${raw.key}" json must be a string`)
      }
      // Verify valid JSON payload without mutating current store on failure.
      JSON.parse(raw.json)
      const bytes = Buffer.byteLength(raw.json, 'utf8')
      if (bytes > this.maxEntryBytes) {
        throw new RangeError(`Snapshot entry "${raw.key}" exceeds maxEntryBytes (${bytes} > ${this.maxEntryBytes})`)
      }
      if (next.has(raw.key)) {
        totalBytes -= next.get(raw.key).bytes
      }
      next.set(raw.key, {
        key: raw.key,
        json: raw.json,
        bytes,
        desc: typeof raw.desc === 'string' ? raw.desc : '',
        updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
      })
      totalBytes += bytes
    }

    if (next.size > this.maxKeys) {
      throw new RangeError(`Snapshot exceeds maxKeys (${next.size} > ${this.maxKeys})`)
    }
    if (totalBytes > this.maxTotalBytes) {
      throw new RangeError(`Snapshot exceeds maxTotalBytes (${totalBytes} > ${this.maxTotalBytes})`)
    }

    const affectedKeys = new Set([...this._entries.keys(), ...next.keys()])
    this._entries = next
    this._totalBytes = totalBytes
    for (const key of affectedKeys) {
      const nextRev = this._nextRevision(key)
      if (this._entries.has(key)) {
        this._recordLiveRevision(key, nextRev)
      } else {
        this._recordDeletedKey(key, nextRev)
      }
    }
    if (persist) this._persist()
  }

  _computeProjectedTotals(overlay) {
    let totalBytes = this._totalBytes
    let keyCount = this._entries.size
    for (const [key, value] of overlay.entries()) {
      const prev = this._entries.get(key)
      if (value === null) {
        if (prev) {
          totalBytes -= prev.bytes
          keyCount -= 1
        }
      } else {
        if (prev) {
          totalBytes += value.bytes - prev.bytes
        } else {
          totalBytes += value.bytes
          keyCount += 1
        }
      }
    }
    return { totalBytes, keyCount }
  }

  beginTransaction({ expectedRevisions, deferAggregateLimits = false } = {}) {
    const store = this
    // Overlay maps key -> entry object (for set) or null (for delete).
    const overlay = new Map()
    const expectedRevMap = expectedRevisions instanceof Map
      ? expectedRevisions
      : (expectedRevisions && typeof expectedRevisions === 'object'
        ? new Map(Object.entries(expectedRevisions))
        : null)
    let settled = false

    const assertOpen = () => {
      if (settled) {
        throw new Error('Transaction has already been settled')
      }
    }

    const tx = {
      get(key) {
        if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) return undefined
        if (overlay.has(key)) {
          const entry = overlay.get(key)
          return entry ? JSON.parse(entry.json) : undefined
        }
        return store.get(key)
      },

      set(key, value, desc) {
        assertOpen()
        assertValidKey(key)
        if (value === undefined) {
          return tx.delete(key)
        }

        const json = serializeWithRedaction(value, store.redact, store._isIdentityRedact)
        const bytes = Buffer.byteLength(json, 'utf8')
        if (bytes > store.maxEntryBytes) {
          throw new RangeError(`Store entry "${key}" exceeds maxEntryBytes (${bytes} > ${store.maxEntryBytes})`)
        }

        const prevOverlay = overlay.get(key)
        const hasPrevOverlay = overlay.has(key)
        const nextEntry = {
          key,
          json,
          bytes,
          desc: normalizeDesc(desc, store.redact),
          updatedAt: Date.now(),
        }
        overlay.set(key, nextEntry)

        if (!deferAggregateLimits) {
          const { totalBytes, keyCount } = store._computeProjectedTotals(overlay)
          if (keyCount > store.maxKeys || totalBytes > store.maxTotalBytes) {
            if (hasPrevOverlay) {
              overlay.set(key, prevOverlay)
            } else {
              overlay.delete(key)
            }
            if (keyCount > store.maxKeys) {
              throw new RangeError(`Store exceeds maxKeys (${keyCount} > ${store.maxKeys})`)
            }
            throw new RangeError(`Store exceeds maxTotalBytes (${totalBytes} > ${store.maxTotalBytes})`)
          }
        }
      },

      delete(key) {
        assertOpen()
        assertValidKey(key)
        if (store._entries.has(key)) {
          overlay.set(key, null)
          return true
        }
        if (overlay.has(key)) {
          const existed = overlay.get(key) !== null
          overlay.delete(key)
          return existed
        }
        return false
      },

      keys() {
        const merged = new Map()
        for (const [key, entry] of store._entries.entries()) {
          merged.set(key, entry)
        }
        for (const [key, value] of overlay.entries()) {
          if (value === null) {
            merged.delete(key)
          } else {
            merged.set(key, value)
          }
        }
        const list = []
        for (const entry of merged.values()) {
          list.push(formatKeyMeta(entry))
        }
        list.sort((a, b) => cmpCodeUnit(a.key, b.key))
        return list
      },

      commit() {
        assertOpen()
        if (store._destroyed) {
          settled = true
          overlay.clear()
          throw new Error('Nothing was saved: the Bot or group this store belonged to was deleted')
        }
        if (expectedRevMap) {
          for (const [key, expectedRev] of expectedRevMap.entries()) {
            const actualRev = store.revisionOf(key)
            if (actualRev !== expectedRev) {
              settled = true
              overlay.clear()
              throw new Error(`Store conflict on key "${key}": modified concurrently (expected rev ${expectedRev}, got ${actualRev})`)
            }
          }
        }
        const { totalBytes, keyCount } = store._computeProjectedTotals(overlay)
        if (keyCount > store.maxKeys) {
          settled = true
          overlay.clear()
          throw new RangeError(`Store commit exceeds maxKeys (${keyCount} > ${store.maxKeys})`)
        }
        if (totalBytes > store.maxTotalBytes) {
          settled = true
          overlay.clear()
          throw new RangeError(`Store commit exceeds maxTotalBytes (${totalBytes} > ${store.maxTotalBytes})`)
        }

        for (const [key, value] of overlay.entries()) {
          const nextRev = store._nextRevision(key)
          if (value === null) {
            store._entries.delete(key)
            store._recordDeletedKey(key, nextRev)
          } else {
            store._entries.set(key, cloneEntry(value))
            store._recordLiveRevision(key, nextRev)
          }
        }
        store._totalBytes = totalBytes
        overlay.clear()
        settled = true
        return { unsaved: store._persist() }
      },

      rollback() {
        assertOpen()
        overlay.clear()
        settled = true
      },
    }

    return tx
  }
}
