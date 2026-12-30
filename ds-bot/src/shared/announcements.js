// Pure official-announcements schema, validation, filtering, and locale selection
// shared across the Host runtime, desktop UI, DSH plugin client, and mobile app.
// Zero Node or DOM dependencies so every runtime and test imports this directly.
import { safeHttpsUrl } from './release-notes.js'
import { cleanSemver, compareSemver } from './semver.js'

export const ANNOUNCEMENTS_SCHEMA_VERSION = 1
export const MAX_ANNOUNCEMENTS_BYTES = 256 * 1024
export const MAX_ANNOUNCEMENTS = 50
export const MAX_DISMISSED_IDS = 200
export const MAX_TITLE_CHARS = 120
export const MAX_BODY_CHARS = 1200
export const MAX_FOOTER_CHARS = 280
export const MAX_ITEMS = 12
export const MAX_ITEM_CHARS = 280
export const MAX_ACTION_LABEL_CHARS = 60

export const DEFAULT_ANNOUNCEMENT_URLS = Object.freeze([
  'https://dsbot.app/announcements.json',
  'https://raw.githubusercontent.com/Fei-Craft/DS-Bot/main/announcements.json',
])

export const ANNOUNCEMENT_SEVERITIES = Object.freeze(['info', 'warning', 'critical'])
export const ANNOUNCEMENT_PLATFORMS = Object.freeze(['desktop', 'plugin', 'mobile', 'ios', 'android', 'web'])
export const ANNOUNCEMENT_CHANNELS = Object.freeze(['stable', 'alpha'])

const SEVERITY_RANK = Object.freeze({ critical: 3, warning: 2, info: 1 })
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/i
const LOCALE_KEY_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
// Canonical RFC 3339 / ECMA-262 subset consistent across V8, JavaScriptCore, and Hermes:
// date-only (YYYY-MM-DD, interpreted as UTC midnight) or full timestamp with 'T' separator
// and an explicit 'Z' or '±HH:MM' timezone offset.
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|([+-])(\d{2}):(\d{2})))?$/

/**
 * @typedef {{ label: string, url: string }} AnnouncementAction
 * @typedef {{ title: string, body?: string, items?: string[], footer?: string, action?: AnnouncementAction }} AnnouncementLocaleContent
 * @typedef {{
 *   id: string,
 *   publishedAt?: string,
 *   startsAt?: string,
 *   expiresAt?: string,
 *   severity: 'info' | 'warning' | 'critical',
 *   platforms?: string[],
 *   channels?: string[],
 *   minVersion?: string,
 *   maxVersion?: string,
 *   locales: Record<string, AnnouncementLocaleContent>,
 * }} AnnouncementEntry
 */

function hasDisallowedControl(text, { allowNewlines = false } = {}) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (allowNewlines && (code === 0x0a || code === 0x0d)) continue
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function cleanSingleLine(value, maxChars) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '' || hasDisallowedControl(trimmed)) return ''
  return trimmed.slice(0, maxChars)
}

function cleanMultiline(value, maxChars) {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\r\n?/g, '\n').trim()
  if (normalized === '' || hasDisallowedControl(normalized, { allowNewlines: true })) return ''
  return normalized.slice(0, maxChars)
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const probe = new Date(Date.UTC(year, month - 1, day))
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day
}

function parseTimestampMs(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '') return null
  const match = ISO_TIMESTAMP_RE.exec(text)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (!isValidCalendarDate(year, month, day)) return null
  if (match[4] === undefined) {
    return Date.UTC(year, month - 1, day)
  }
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  if (hour > 23 || minute > 59 || second > 59) return null
  if (match[9] !== undefined) {
    const offH = Number(match[10])
    const offM = Number(match[11])
    if (offH > 23 || offM > 59) return null
  }
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

function cleanDateLabel(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text === '') return undefined
  const dateOnly = ISO_DATE_RE.exec(text)
  if (dateOnly) {
    return isValidCalendarDate(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])) ? text : undefined
  }
  const ms = parseTimestampMs(text)
  if (ms === null) return undefined
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * Parse a comma-separated override URL string (e.g. `DS_BOT_ANNOUNCEMENTS_URL`) into a
 * deduplicated list of validated URLs, falling back to `defaults` when empty.
 */
export function parseAnnouncementSourceUrls(override, { defaults = DEFAULT_ANNOUNCEMENT_URLS, allowHttp = false } = {}) {
  const raw = Array.isArray(override)
    ? override.map(item => String(item ?? '').trim()).filter(Boolean)
    : typeof override === 'string'
      ? override.split(',').map(part => part.trim()).filter(Boolean)
      : []
  if (raw.length === 0) return [...defaults]
  const out = []
  const seen = new Set()
  for (const candidate of raw) {
    let valid = safeHttpsUrl(candidate)
    if (valid === undefined && allowHttp) {
      try {
        const parsed = new URL(candidate)
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password) {
          valid = parsed.toString()
        }
      } catch {}
    }
    if (valid === undefined || seen.has(valid)) continue
    seen.add(valid)
    out.push(valid)
  }
  return out
}

function normalizeLocaleContent(raw, { strict = false, context = '' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error(`${context}: locale entry must be an object`)
    return null
  }
  const title = cleanSingleLine(raw.title, MAX_TITLE_CHARS)
  if (!title) {
    if (strict) throw new Error(`${context}: title must be a non-empty single-line string`)
    return null
  }
  if (strict && typeof raw.title === 'string' && raw.title.trim().length > MAX_TITLE_CHARS) {
    throw new Error(`${context}: title exceeds ${MAX_TITLE_CHARS} characters`)
  }

  let body
  if (raw.body !== undefined) {
    if (typeof raw.body !== 'string') {
      if (strict) throw new Error(`${context}: body must be a string`)
    } else {
      const cleaned = cleanMultiline(raw.body, MAX_BODY_CHARS)
      if (strict && raw.body.trim() !== '' && cleaned === '') {
        throw new Error(`${context}: body contains disallowed control characters`)
      }
      if (strict && raw.body.trim().length > MAX_BODY_CHARS) {
        throw new Error(`${context}: body exceeds ${MAX_BODY_CHARS} characters`)
      }
      if (cleaned) body = cleaned
    }
  }

  let items
  if (raw.items !== undefined) {
    if (!Array.isArray(raw.items)) {
      if (strict) throw new Error(`${context}: items must be an array of strings`)
    } else {
      if (strict && raw.items.length > MAX_ITEMS) {
        throw new Error(`${context}: items exceeds maximum of ${MAX_ITEMS}`)
      }
      const nextItems = []
      for (const item of raw.items.slice(0, MAX_ITEMS)) {
        const cleaned = cleanSingleLine(item, MAX_ITEM_CHARS)
        if (!cleaned) {
          if (strict) throw new Error(`${context}: every bullet item must be a non-empty single-line string`)
          continue
        }
        if (strict && String(item).trim().length > MAX_ITEM_CHARS) {
          throw new Error(`${context}: bullet item exceeds ${MAX_ITEM_CHARS} characters`)
        }
        nextItems.push(cleaned)
      }
      if (nextItems.length > 0) items = nextItems
    }
  }

  if (!body && (!items || items.length === 0)) {
    if (strict) throw new Error(`${context}: locale entry requires non-empty body or items`)
    return null
  }

  let footer
  if (raw.footer !== undefined) {
    if (typeof raw.footer !== 'string') {
      if (strict) throw new Error(`${context}: footer must be a string`)
    } else {
      const cleaned = cleanSingleLine(raw.footer, MAX_FOOTER_CHARS)
      if (strict && raw.footer.trim() !== '' && cleaned === '') {
        throw new Error(`${context}: footer contains disallowed control characters`)
      }
      if (strict && raw.footer.trim().length > MAX_FOOTER_CHARS) {
        throw new Error(`${context}: footer exceeds ${MAX_FOOTER_CHARS} characters`)
      }
      if (cleaned) footer = cleaned
    }
  }

  let action
  if (raw.action !== undefined) {
    if (!raw.action || typeof raw.action !== 'object' || Array.isArray(raw.action)) {
      if (strict) throw new Error(`${context}: action must be an object with label and https url`)
    } else {
      const label = cleanSingleLine(raw.action.label, MAX_ACTION_LABEL_CHARS)
      const url = safeHttpsUrl(raw.action.url)
      if (!label || !url) {
        if (strict) throw new Error(`${context}: action requires a non-empty label and valid https:// url`)
      } else {
        action = { label, url }
      }
    }
  }

  return {
    title,
    ...(body ? { body } : {}),
    ...(items ? { items } : {}),
    ...(footer ? { footer } : {}),
    ...(action ? { action } : {}),
  }
}

function normalizeStringEnumList(raw, allowed, { strict = false, field, context }) {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    if (strict) throw new Error(`${context}: ${field} must be an array`)
    return null
  }
  const allowSet = new Set(allowed)
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const clean = typeof item === 'string' ? item.trim().toLowerCase() : ''
    if (!allowSet.has(clean)) {
      if (strict) throw new Error(`${context}: unknown ${field} value "${String(item)}"`)
      continue
    }
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  if (out.length === 0) {
    if (strict) throw new Error(`${context}: ${field} must not be empty when specified`)
    return null
  }
  return out
}

/**
 * Normalize a single announcement entry, returning `null` when invalid (or throwing when `strict`).
 * @returns {AnnouncementEntry | null}
 */
export function normalizeAnnouncement(raw, { strict = false, index = 0 } = {}) {
  const ctx = `announcements[${index}]`
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error(`${ctx}: entry must be an object`)
    return null
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!ID_RE.test(id)) {
    if (strict) throw new Error(`${ctx}: id must match ${ID_RE}`)
    return null
  }
  const entryCtx = `announcement "${id}"`

  const rawSeverity = raw.severity === undefined ? 'info' : String(raw.severity).trim().toLowerCase()
  if (!ANNOUNCEMENT_SEVERITIES.includes(rawSeverity)) {
    if (strict) throw new Error(`${entryCtx}: severity must be one of ${ANNOUNCEMENT_SEVERITIES.join(', ')}`)
    return null
  }

  let publishedAt
  if (raw.publishedAt !== undefined) {
    publishedAt = cleanDateLabel(raw.publishedAt)
    if (publishedAt === undefined) {
      if (strict) throw new Error(`${entryCtx}: invalid publishedAt "${String(raw.publishedAt)}"`)
      return null
    }
  }

  let startsAt
  let startsMs = null
  if (raw.startsAt !== undefined) {
    startsMs = parseTimestampMs(raw.startsAt)
    if (startsMs === null) {
      if (strict) throw new Error(`${entryCtx}: invalid startsAt "${String(raw.startsAt)}"`)
      return null
    }
    startsAt = new Date(startsMs).toISOString()
  }

  let expiresAt
  let expiresMs = null
  if (raw.expiresAt !== undefined) {
    expiresMs = parseTimestampMs(raw.expiresAt)
    if (expiresMs === null) {
      if (strict) throw new Error(`${entryCtx}: invalid expiresAt "${String(raw.expiresAt)}"`)
      return null
    }
    expiresAt = new Date(expiresMs).toISOString()
  }

  if (startsMs !== null && expiresMs !== null && expiresMs <= startsMs) {
    if (strict) throw new Error(`${entryCtx}: expiresAt must be later than startsAt`)
    return null
  }

  const platforms = normalizeStringEnumList(raw.platforms, ANNOUNCEMENT_PLATFORMS, { strict, field: 'platforms', context: entryCtx })
  if (platforms === null) return null
  const channels = normalizeStringEnumList(raw.channels, ANNOUNCEMENT_CHANNELS, { strict, field: 'channels', context: entryCtx })
  if (channels === null) return null

  let minVersion
  if (raw.minVersion !== undefined) {
    minVersion = cleanSemver(raw.minVersion)
    if (minVersion === null) {
      if (strict) throw new Error(`${entryCtx}: invalid minVersion "${String(raw.minVersion)}"`)
      return null
    }
  }
  let maxVersion
  if (raw.maxVersion !== undefined) {
    maxVersion = cleanSemver(raw.maxVersion)
    if (maxVersion === null) {
      if (strict) throw new Error(`${entryCtx}: invalid maxVersion "${String(raw.maxVersion)}"`)
      return null
    }
  }
  if (minVersion && maxVersion && compareSemver(minVersion, maxVersion) > 0) {
    if (strict) throw new Error(`${entryCtx}: minVersion (${minVersion}) cannot exceed maxVersion (${maxVersion})`)
    return null
  }

  if (!raw.locales || typeof raw.locales !== 'object' || Array.isArray(raw.locales)) {
    if (strict) throw new Error(`${entryCtx}: locales must be a non-empty object`)
    return null
  }
  const locales = {}
  for (const [rawKey, rawLocale] of Object.entries(raw.locales)) {
    const key = String(rawKey).trim().toLowerCase()
    if (!LOCALE_KEY_RE.test(key)) {
      if (strict) throw new Error(`${entryCtx}: invalid locale key "${rawKey}"`)
      continue
    }
    const content = normalizeLocaleContent(rawLocale, { strict, context: `${entryCtx}.locales.${rawKey}` })
    if (content !== null) locales[key] = content
  }
  if (Object.keys(locales).length === 0) {
    if (strict) throw new Error(`${entryCtx}: must contain at least one valid locale`)
    return null
  }

  return {
    id,
    ...(publishedAt ? { publishedAt } : {}),
    ...(startsAt ? { startsAt } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    severity: /** @type {'info' | 'warning' | 'critical'} */ (rawSeverity),
    ...(platforms ? { platforms } : {}),
    ...(channels ? { channels } : {}),
    ...(minVersion ? { minVersion } : {}),
    ...(maxVersion ? { maxVersion } : {}),
    locales,
  }
}

/**
 * Parse and validate an official announcements feed document (`schemaVersion: 1`).
 */
export function parseAnnouncementsDocument(raw, { strict = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Announcements document must be a JSON object.')
  }
  if (raw.schemaVersion !== ANNOUNCEMENTS_SCHEMA_VERSION) {
    throw new Error(`Unsupported announcements schemaVersion: ${String(raw.schemaVersion)}.`)
  }
  if (!Array.isArray(raw.announcements)) {
    throw new Error('Announcements document must contain an "announcements" array.')
  }
  if (strict && raw.announcements.length > MAX_ANNOUNCEMENTS) {
    throw new Error(`Announcements array exceeds maximum of ${MAX_ANNOUNCEMENTS} entries.`)
  }

  const announcements = []
  const seen = new Set()
  for (let i = 0; i < Math.min(raw.announcements.length, MAX_ANNOUNCEMENTS); i += 1) {
    const entry = normalizeAnnouncement(raw.announcements[i], { strict, index: i })
    if (entry === null) continue
    if (seen.has(entry.id)) {
      if (strict) throw new Error(`Duplicate announcement id "${entry.id}".`)
      continue
    }
    seen.add(entry.id)
    announcements.push(entry)
  }

  return {
    schemaVersion: ANNOUNCEMENTS_SCHEMA_VERSION,
    announcements,
  }
}

/** Derive release channel ('alpha' | 'stable') from a SemVer string. */
export function detectAnnouncementChannel(version) {
  const clean = cleanSemver(version)
  if (clean === null) return 'stable'
  return clean.includes('-') ? 'alpha' : 'stable'
}

function platformMatches(allowed, current) {
  if (!Array.isArray(allowed) || allowed.length === 0) return true
  const tokens = Array.isArray(current)
    ? current.map(item => String(item ?? '').trim().toLowerCase()).filter(Boolean)
    : [String(current ?? '').trim().toLowerCase()].filter(Boolean)
  if (tokens.length === 0) return true
  // iOS/Android/Web mobile builds also satisfy the umbrella `mobile` tag.
  const expanded = new Set(tokens)
  if (expanded.has('ios') || expanded.has('android')) expanded.add('mobile')
  return allowed.some(target => expanded.has(target))
}

function announcementSortTimestamp(entry) {
  const fromStarts = entry.startsAt ? parseTimestampMs(entry.startsAt) : null
  if (fromStarts !== null) return fromStarts
  const fromPub = entry.publishedAt ? parseTimestampMs(entry.publishedAt) : null
  if (fromPub !== null) return fromPub
  return 0
}

/**
 * Filter normalized announcements for the current client surface, version, channel,
 * clock time, and dismissed list, sorted by severity descending then publish time descending.
 * @param {AnnouncementEntry[]} announcements
 * @param {{
 *   platform?: string | string[],
 *   version?: string | null,
 *   channel?: string,
 *   now?: number,
 *   dismissedIds?: Iterable<string> | string[],
 *   includeDismissed?: boolean,
 * }} [options]
 * @returns {AnnouncementEntry[]}
 */
export function filterEligibleAnnouncements(
  announcements,
  {
    platform,
    version,
    channel,
    now = Date.now(),
    dismissedIds = [],
    includeDismissed = false,
  } = {},
) {
  if (!Array.isArray(announcements) || announcements.length === 0) return []
  const dismissed = dismissedIds instanceof Set ? dismissedIds : new Set(Array.isArray(dismissedIds) ? dismissedIds : [])
  const cleanVer = cleanSemver(version)
  const resolvedChannel = (channel === 'alpha' || channel === 'stable')
    ? channel
    : detectAnnouncementChannel(cleanVer)
  const eligible = []

  for (let idx = 0; idx < announcements.length; idx += 1) {
    const entry = announcements[idx]
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue
    if (!includeDismissed && dismissed.has(entry.id)) continue
    if (entry.startsAt) {
      const startMs = parseTimestampMs(entry.startsAt)
      if (startMs === null || now < startMs) continue
    }
    if (entry.expiresAt) {
      const expMs = parseTimestampMs(entry.expiresAt)
      if (expMs === null || now >= expMs) continue
    }
    if (!platformMatches(entry.platforms, platform)) continue
    if (Array.isArray(entry.channels) && entry.channels.length > 0 && !entry.channels.includes(resolvedChannel)) continue
    if (entry.minVersion) {
      if (cleanVer === null || compareSemver(cleanVer, entry.minVersion) < 0) continue
    }
    if (entry.maxVersion) {
      if (cleanVer === null || compareSemver(cleanVer, entry.maxVersion) > 0) continue
    }
    eligible.push({ entry, idx })
  }

  eligible.sort((a, b) => {
    const sevDiff = (SEVERITY_RANK[b.entry.severity] ?? 1) - (SEVERITY_RANK[a.entry.severity] ?? 1)
    if (sevDiff !== 0) return sevDiff
    const timeDiff = announcementSortTimestamp(b.entry) - announcementSortTimestamp(a.entry)
    if (timeDiff !== 0) return timeDiff
    return a.idx - b.idx
  })
  return eligible.map(item => item.entry)
}

/**
 * Pick the best localized content block for an announcement.
 * Resolution order: exact locale -> base language -> `en` -> first available locale.
 * @param {AnnouncementEntry | null | undefined} entry
 * @param {string} [locale]
 * @returns {(AnnouncementLocaleContent & { locale: string }) | null}
 */
export function selectAnnouncementLocale(entry, locale = 'en') {
  const map = entry?.locales
  if (!map || typeof map !== 'object') return null
  const keys = Object.keys(map)
  if (keys.length === 0) return null
  const lowerMap = new Map(keys.map(k => [k.toLowerCase(), k]))
  const requested = String(locale ?? '').trim().toLowerCase().replace(/_/g, '-')
  const base = requested.split('-')[0]

  const candidates = []
  if (requested) candidates.push(requested)
  if (base && base !== requested) candidates.push(base)
  if (!candidates.includes('en')) candidates.push('en')
  for (const key of keys) {
    const lower = key.toLowerCase()
    if (!candidates.includes(lower)) candidates.push(lower)
  }

  for (const cand of candidates) {
    const actualKey = lowerMap.get(cand)
    if (actualKey && map[actualKey]) {
      return { locale: actualKey, ...map[actualKey] }
    }
  }
  return null
}

/** Append new dismissed IDs while keeping a bounded FIFO window of unique IDs. */
export function mergeDismissedIds(existing, added, max = MAX_DISMISSED_IDS) {
  const out = []
  const seen = new Set()
  const pushAll = (list) => {
    if (!Array.isArray(list)) return
    for (const raw of list) {
      const id = typeof raw === 'string' ? raw.trim() : ''
      if (!id || !ID_RE.test(id) || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
  }
  pushAll(existing)
  pushAll(added)
  return out.length > max ? out.slice(out.length - max) : out
}

/** Split a normalized announcement body into non-empty display paragraphs. */
export function splitAnnouncementParagraphs(body) {
  if (typeof body !== 'string' || body.trim() === '') return []
  return body
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map(part => part.trim())
    .filter(Boolean)
}
