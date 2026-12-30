// Windows, macOS (in a writable .app bundle) and a Linux AppImage download and install updates;
// read-only/translocated macOS installs and Linux debs ask before opening the release page.
// main.mjs asks the questions, in the dialog.update.* copy of start/text.mjs.

import { release as osRelease } from 'node:os'
import { installChannelAwareProvider } from './updater-channel-provider.mjs'

const CHECK_EVERY_MS = 4 * 60 * 60_000
const DEFAULT_IN_FLIGHT_WAIT_MS = 15_000
export const RELEASES_URL = 'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100'
export const LATEST_RELEASE_API_URL = 'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest'
// Where a user downloads the newest version by hand.
export const RELEASE_PAGE = 'https://github.com/Fei-Craft/DS-Bot/releases/latest'
const MB = 1024 * 1024

const NAMED_ENTITIES = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  amp: '&',
}

function decodeEntities(text) {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|nbsp|amp));/giu, (match, hex, dec, named) => {
    if (named) return NAMED_ENTITIES[named.toLowerCase()] ?? match
    const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10)
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
      ? String.fromCodePoint(cp)
      : match
  })
}

const CJK_RE = /[\u3400-\u9fff]/u
const CJK_GLOBAL_RE = /[\u3400-\u9fff]/gu
const LATIN_GLOBAL_RE = /[A-Za-z]/gu
const EXPLICIT_EN_HEADING_RE = /^(?:[^\p{L}\p{N}]*\s*)?(?:release\s+highlights|highlights|alpha\s+preview\s+notes|what['’]s\s+new|added|fixed|improved|changed|changes\s+since|developer\s+&|contributors)\b/iu
const BUILD_META_LINE_RE = /^(?:Version|Source commit|Base stable|Android APK|\u7248\u672c|\u6e90\u63d0\u4ea4|\u57fa\u51c6\u7a33\u5b9a\u7248|\u57fa\u51c6\u7a33\u5b9a)\s*[:\uff1a]/iu

function cleanNoteLine(raw) {
  let text = String(raw ?? '').trim()
  if (text === '') return ''
  text = text.replace(/\[([^\]]+)\]\((?:[^()\\]|\\.)*\)/gu, '$1')
  text = text.replace(/\*\*([^*]+)\*\*/gu, '$1')
  text = text.replace(/__([^_]+)__/gu, '$1')
  text = text.replace(/`([^`]+)`/gu, '$1')
  while (/\s*(?:\((?:[^()]*?(?:#\d+|@\w+|reverts?\b)[^()]*)\)|（(?:[^（）]*?(?:#\d+|@\w+|reverts?\b)[^（）]*)）)\s*$/iu.test(text)) {
    text = text.replace(/\s*(?:\((?:[^()]*?(?:#\d+|@\w+|reverts?\b)[^()]*)\)|（(?:[^（）]*?(?:#\d+|@\w+|reverts?\b)[^（）]*)）)\s*$/iu, '')
  }
  return text.replace(/\s+/gu, ' ').replace(/[;,\s]+$/u, '').trim()
}

function resolveNotesLocale(locale) {
  if (typeof locale === 'function') {
    try {
      const value = locale()
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    } catch {
      return undefined
    }
  }
  return typeof locale === 'string' && locale.trim() !== '' ? locale.trim() : undefined
}

function detectTextLang(text) {
  const cjkCount = text.match(CJK_GLOBAL_RE)?.length ?? 0
  if (cjkCount === 0) return 'en'
  const latinCount = text.match(LATIN_GLOBAL_RE)?.length ?? 0
  if (latinCount === 0) return 'zh'
  // Chinese carries ~3-4x information density per character compared to Latin letters,
  // so English bullets quoting a short CJK UI label (e.g. `Fixed 「关于」 button`) stay 'en'.
  return cjkCount * 3 >= latinCount ? 'zh' : 'en'
}

const VERSION_ONLY_HEADING_RE = /^\[?v?\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?\]?(?:\s*(?:\([^)]*\)|[-–—]\s*\d{4}-\d{2}-\d{2}))?$/iu

function detectHeadingLang(headingText) {
  const hasZh = CJK_RE.test(headingText)
  if (hasZh && headingText.includes('/')) return null
  if (hasZh) return 'zh'
  if (VERSION_ONLY_HEADING_RE.test(headingText)) return null
  if (/[A-Za-z]/u.test(headingText)) return 'en'
  return undefined
}

function pickItemsForLocale(items, locale) {
  if (items.length === 0) return []
  const resolved = resolveNotesLocale(locale)
  if (!resolved) return items.map(item => item.text)
  const wantsZh = /^zh(?:-|$)/iu.test(resolved)
  const matched = wantsZh
    ? items.filter(item => item.lang === 'zh')
    : items.filter(item => item.lang !== 'zh')
  const selected = matched.length > 0 ? matched : items
  return selected.map(item => item.text)
}

/**
 * Extract a short plain-text highlight summary from GitHub release body Markdown or
 * electron-updater `releaseNotes` (string or `{ version, note }[]`), stripping the
 * `<!-- downloads -->` block, download tables, collapsible `<details>` sections,
 * channel callouts, bare Alpha build metadata, HTML tags, and PR/issue citations.
 * When `locale` is provided, prefers items matching the user's language (Chinese vs
 * non-Chinese) and falls back cleanly when the release notes are single-language.
 */
export function summarizeReleaseNotes(raw, { maxItems = 4, maxChars = 280, locale } = {}) {
  let text = ''
  if (typeof raw === 'string') {
    text = raw
  } else if (Array.isArray(raw)) {
    text = raw
      .map(entry => (typeof entry === 'string' ? entry : typeof entry?.note === 'string' ? entry.note : ''))
      .filter(Boolean)
      .join('\n')
  }
  if (text.trim() === '') return ''
  // Strip generated download table blocks first.
  text = text.replace(/<!--\s*downloads\s*-->[\s\S]*?<!--\s*\/downloads\s*-->/giu, '')
  // Convert HTML fragments (electron-updater may supply HTML from GitHub releases) to lines,
  // while preserving inline backtick code spans such as `</DSML …>` or `<ThemedShell />`.
  const codeSpans = []
  let protectedText = text.replace(/`([^`\n]+)`/gu, (_, code) => {
    const idx = codeSpans.length
    codeSpans.push(code)
    return `\uE000${idx}\uE001`
  })
  // Strip remaining HTML comments (e.g. `<!-- alpha-source: ... -->`, `<!-- hotfix -->`)
  // even when the rest of the body is plain Markdown without HTML tags.
  protectedText = protectedText.replace(/<!--[\s\S]*?-->/gu, '')
  if (/<[a-z][\s\S]*>/iu.test(protectedText)) {
    text = protectedText
      .replace(/<\s*table\b[^>]*>[\s\S]*?<\s*\/\s*table\s*>/giu, '\n')
      .replace(/<\s*details\b[^>]*>[\s\S]*?<\s*\/\s*details\s*>/giu, '\n')
      .replace(/<\s*blockquote\b[^>]*>[\s\S]*?<\s*\/\s*blockquote\s*>/giu, '\n')
      .replace(/<\s*hr\b[^>]*\/?>/giu, '\n---\n')
      .replace(/<\s*h([1-6])\b[^>]*>/giu, (_, level) => `\n${'#'.repeat(Number(level))} `)
      .replace(/<\s*br\s*\/?>/giu, '\n')
      .replace(/<\s*\/(?:li|p|div|h[1-6]|tr)\s*>/giu, '\n')
      .replace(/<\s*li\b[^>]*>/giu, '- ')
      .replace(/<[^>]+>/gu, ' ')
    text = decodeEntities(text)
    text = text.replace(/\uE000(\d+)\uE001/gu, (_, idx) => `\`${codeSpans[Number(idx)] ?? ''}\``)
  } else {
    text = protectedText.replace(/\uE000(\d+)\uE001/gu, (_, idx) => `\`${codeSpans[Number(idx)] ?? ''}\``)
  }

  const bullets = []
  const prose = []
  const seenBullets = new Set()
  const seenProse = new Set()
  let inDownloads = false
  let sectionLang = null
  let sectionLangLevel = 0
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '') continue
    if (/^[-*_]{3,}$/u.test(trimmed)) {
      sectionLang = null
      sectionLangLevel = 0
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/u.exec(trimmed)
    if (heading !== null) {
      const level = heading[1].length
      const headingText = heading[2].trim()
      inDownloads = /^download\b|\u4e0b\u8f7d/iu.test(headingText)
      const detected = detectHeadingLang(headingText)
      if (detected === 'en' && sectionLang === 'zh' && level > sectionLangLevel && !EXPLICIT_EN_HEADING_RE.test(headingText)) {
        // Keep Chinese section context across ASCII-only topic subheadings (e.g. `### UI`, `### MCP`).
      } else if (detected !== undefined) {
        sectionLang = detected
        sectionLangLevel = detected === null ? 0 : level
      }
      continue
    }
    if (inDownloads || trimmed.startsWith('|') || trimmed.startsWith('>')) continue
    const bullet = /^(?:[-*•])\s+(.+)$/u.exec(trimmed)
    if (bullet !== null) {
      const cleaned = cleanNoteLine(bullet[1])
      if (cleaned !== '' && !BUILD_META_LINE_RE.test(cleaned) && !seenBullets.has(cleaned)) {
        seenBullets.add(cleaned)
        const lang = sectionLang ?? detectTextLang(cleaned)
        bullets.push({ text: cleaned, lang })
      }
    } else {
      const cleaned = cleanNoteLine(trimmed)
      if (cleaned !== '' && !BUILD_META_LINE_RE.test(cleaned) && !seenProse.has(cleaned)) {
        seenProse.add(cleaned)
        const lang = sectionLang ?? detectTextLang(cleaned)
        prose.push({ text: cleaned, lang })
      }
    }
  }

  const chosen = (bullets.length > 0
    ? pickItemsForLocale(bullets, locale)
    : pickItemsForLocale(prose, locale)).slice(0, maxItems)
  if (chosen.length === 0) return ''

  const out = []
  let used = 0
  for (const line of chosen) {
    const item = `• ${line}`
    const extra = out.length === 0 ? item.length : item.length + 1
    if (used + extra <= maxChars) {
      out.push(item)
      used += extra
    } else if (out.length === 0) {
      out.push(`${item.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`)
      break
    } else {
      break
    }
  }
  return out.join('\n')
}

export function parseVersion(version) {
  if (typeof version !== 'string') return null
  const value = version.replace(/^v/u, '')
  const separator = value.indexOf('-')
  const core = separator < 0 ? value : value.slice(0, separator)
  const pre = separator < 0 ? null : value.slice(separator + 1).split('.')
  const parts = core.split('.')
  if (parts.length > 3 || parts.some(part => !/^\d+$/u.test(part)) || pre?.some(part => !/^[0-9A-Za-z-]+$/u.test(part))) return null
  return {
    core: [0, 1, 2].map(index => (index < parts.length ? BigInt(parts[index]) : 0n)),
    pre,
  }
}

export function normalizeUpdateChannel(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized === 'stable' || normalized === 'alpha' ? normalized : null
}

export function defaultUpdateChannel(current) {
  const parsed = parseVersion(current)
  return parsed !== null && parsed.pre !== null ? 'alpha' : 'stable'
}

/**
 * Decide whether `candidate` is a safe, monotonic update from `current` on `channel`.
 * Follows standard SemVer ordering (`0.4.10-alpha.5 < 0.4.10`):
 * - Stable channel never installs prereleases. Switching back from an Alpha build
 *   (e.g. `0.4.10-alpha.5`) may land on the same-core stable release (`0.4.10`) or any
 *   higher stable release, but never on a lower one.
 * - Alpha channel installs any strictly newer SemVer version, including newer
 *   prereleases and the same-core stable promotion.
 */
export function isEligibleUpdate(candidate, current, channel) {
  const cand = parseVersion(candidate)
  const cur = parseVersion(current)
  if (cand === null || cur === null) return false
  const resolved = normalizeUpdateChannel(channel) ?? defaultUpdateChannel(current)
  if (resolved === 'stable' && cand.pre !== null) return false
  return isNewer(candidate, current)
}

export function isNewer(candidate, current) {
  const newer = parseVersion(candidate)
  const older = parseVersion(current)
  if (newer === null || older === null) return false
  for (let index = 0; index < 3; index += 1) {
    if (newer.core[index] !== older.core[index]) return newer.core[index] > older.core[index]
  }
  if (newer.pre === null) return older.pre !== null
  if (older.pre === null) return false
  for (let index = 0; index < Math.max(newer.pre.length, older.pre.length); index += 1) {
    const left = newer.pre[index]
    const right = older.pre[index]
    if (left === undefined) return false
    if (right === undefined) return true
    if (left === right) continue
    const leftNumeric = /^\d+$/u.test(left)
    const rightNumeric = /^\d+$/u.test(right)
    if (leftNumeric && rightNumeric) return BigInt(left) > BigInt(right)
    if (leftNumeric !== rightNumeric) return !leftNumeric
    return left > right
  }
  return false
}

export function isSameVersion(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return false
  return !isNewer(left, right) && !isNewer(right, left)
}

export function compareVersionDesc(left, right) {
  if (isNewer(left, right)) return -1
  if (isNewer(right, left)) return 1
  return 0
}

/**
 * Lowest historical release eligible for automatic in-app rollback:
 * - v0.4.0 introduced `update-prefs.json` (`autoUpdate: false` honored on startup so old
 *   binaries do not immediately re-upgrade back over the rollback).
 * - v0.4.5 introduced coordination database `SCHEMA_VERSION = 4`; earlier builds refuse
 *   to open a schema-4 team database on restart.
 */
export const MIN_COMPATIBLE_ROLLBACK_VERSION = '0.4.5'

/**
 * Whether `candidate` is a valid explicit rollback target from `current`:
 * strictly older in SemVer order and at or above the compatibility floor so
 * background checks stay monotonic and rollbacks never target releases that
 * cannot honor `update-prefs.json` or open the current coordination schema.
 */
export function isRollbackEligible(candidate, current, { minVersion = MIN_COMPATIBLE_ROLLBACK_VERSION } = {}) {
  if (parseVersion(candidate) === null || parseVersion(current) === null) return false
  if (minVersion !== null && parseVersion(minVersion) !== null && isNewer(minVersion, candidate)) return false
  return isNewer(current, candidate)
}

/**
 * Checks `updateInfo.minimumSystemVersion` against the host OS release by comparing
 * numeric major.minor.patch tuples so Linux distro ABI tags (`6.8.0-45-generic`,
 * `6.6.105-microsoft-standard-WSL2`) and dirty-tree suffixes (`6.6.105+`) are neither
 * treated as SemVer prereleases nor rejected by strict SemVer parsing.
 */
export function isMinimumSystemVersionSatisfied(updateInfo, currentOs = osRelease()) {
  const minSys = typeof updateInfo?.minimumSystemVersion === 'string'
    ? updateInfo.minimumSystemVersion.trim()
    : ''
  if (minSys === '') return true
  const minParsed = parseVersion(minSys)
  if (minParsed === null) return true
  const rawOs = typeof currentOs === 'string' ? currentOs.trim() : ''
  const osCoreMatch = /^v?(\d+(?:\.\d+){0,2})(?:$|[-+])/u.exec(rawOs)
  if (!osCoreMatch) return true
  const osParsed = parseVersion(osCoreMatch[1])
  if (osParsed === null) return true
  for (let index = 0; index < 3; index += 1) {
    if (osParsed.core[index] !== minParsed.core[index]) {
      return osParsed.core[index] > minParsed.core[index]
    }
  }
  return true
}

export function cleanReleaseVersion(value) {
  if (typeof value !== 'string') return null
  const clean = value.trim().replace(/^v/u, '')
  return parseVersion(clean) !== null ? clean : null
}

const ROLLBACK_CACHE_TTL_MS = 10 * 60_000
const MIN_STABLE_ROLLBACK_ENTRIES = 3

/**
 * Fetch GitHub Releases JSON (page 1, plus page 2 / `/releases/latest` when page 1 is full
 * and contains too few older stable releases so frequent Alpha releases never hide Stable
 * rollback targets).
 */
export async function fetchGitHubReleasesPages({
  current,
  feed = RELEASES_URL,
  fetch = globalThis.fetch,
  signal,
  validateUrl = null,
  isEligibleRelease = null,
}) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': `DS-Bot/${current}` }
  if (validateUrl && !validateUrl(feed)) {
    throw new Error('Update feed URL must use HTTPS (or loopback HTTP)')
  }
  const response = await fetch(feed, { headers, signal })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  if (validateUrl && response.url && !validateUrl(response.url)) {
    throw new Error('Update feed redirected to an untrusted URL')
  }
  const page1 = await response.json()
  if (!Array.isArray(page1)) throw new Error('releases response is not an array')

  const combined = [...page1]
  if (feed === RELEASES_URL && page1.length >= 100) {
    let stableOlderCount = 0
    for (const release of page1) {
      if (release === null || typeof release !== 'object' || release.draft === true) continue
      const ver = cleanReleaseVersion(release.tag_name)
      if (!ver || release.prerelease === true || parseVersion(ver)?.pre !== null) continue
      if (isRollbackEligible(ver, current) && (!isEligibleRelease || isEligibleRelease(release, ver))) {
        stableOlderCount += 1
      }
    }
    if (stableOlderCount < MIN_STABLE_ROLLBACK_ENTRIES) {
      const extras = await Promise.allSettled([
        fetch(LATEST_RELEASE_API_URL, { headers, signal }).then(async (res) => {
          if (!res.ok) return null
          if (validateUrl && res.url && !validateUrl(res.url)) return null
          return res.json()
        }),
        fetch(`${RELEASES_URL}&page=2`, { headers, signal }).then(async (res) => {
          if (!res.ok) return null
          if (validateUrl && res.url && !validateUrl(res.url)) return null
          return res.json()
        }),
      ])
      if (signal?.aborted) {
        throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
      }
      const latestItem = extras[0].status === 'fulfilled' ? extras[0].value : null
      if (latestItem && typeof latestItem === 'object' && !Array.isArray(latestItem)) {
        combined.push(latestItem)
      }
      const page2 = extras[1].status === 'fulfilled' ? extras[1].value : null
      if (Array.isArray(page2)) combined.push(...page2)
    }
  }
  return combined
}

function isHttpsPage(page) {
  if (typeof page !== 'string') return false
  try {
    return new URL(page).protocol === 'https:'
  } catch {
    return false
  }
}

const LOOPBACK_FEED_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
function isAllowedFeedUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:') return true
    return parsed.protocol === 'http:' && LOOPBACK_FEED_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

// The About row shows the checker's phase: idle | checking → current | downloading →
// downloaded | available | failed. While a check, a download or a ready install is on, a
// new check must not start, so `check()` is a no-op in those phases.
const UPDATE_BUSY = new Set(['checking', 'downloading', 'downloaded'])

function stateHolder(log, initial = { phase: 'checking' }) {
  let state = initial
  const listeners = new Set()
  return {
    state: () => state,
    set: (next) => {
      state = next
      for (const listener of Array.from(listeners)) {
        try { listener(next) } catch (error) { log.error(`DS Bot: an update state listener failed: ${error instanceof Error ? error.message : String(error)}`) }
      }
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

// `asset` names the release asset of this install (default: the macOS zip); a release without
// it does not count.
export function watchReleases({ current, arch, fetch = globalThis.fetch, ask, open, feed = RELEASES_URL, log = console, asset, autoUpdate = true, channel, locale }) {
  const assetName = asset ?? (version => `DS-Bot-${version}-mac-${arch}.zip`)
  let auto = autoUpdate !== false
  let activeChannel = normalizeUpdateChannel(channel) ?? defaultUpdateChannel(current)
  let timer = null
  let asked
  let checkSeq = 0
  let latest = Promise.resolve(null)
  const holder = stateHolder(log, { phase: auto ? 'checking' : 'idle', autoUpdate: auto, channel: activeChannel })
  const set = (next) => { holder.set({ ...next, autoUpdate: auto, channel: activeChannel }) }
  const run = ({ manual = false } = {}) => {
    const seq = ++checkSeq
    const channelForCheck = activeChannel
    set({ phase: 'checking' })
    latest = (async () => {
      try {
        const response = await fetch(feed, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': `DS-Bot/${current}` },
        })
        if (seq !== checkSeq) return null
        if (!response.ok) {
          log.error(`DS Bot: update check failed: HTTP ${String(response.status)}`)
          set({ phase: 'failed' })
          return null
        }
        const releases = await response.json()
        if (seq !== checkSeq) return null
        if (!Array.isArray(releases)) {
          log.error('DS Bot: update check failed: releases response is not an array')
          set({ phase: 'failed' })
          return null
        }
        const allowPrerelease = channelForCheck === 'alpha'
        let found
        let sawCurrentOrNewerStable = false
        const consider = (release) => {
          if (release === null || typeof release !== 'object' || release.draft === true) return
          const version = typeof release.tag_name === 'string' ? release.tag_name.replace(/^v/u, '') : ''
          const parsedVer = parseVersion(version)
          if (parsedVer === null) return
          if (!Array.isArray(release.assets) || !release.assets.some(entry => entry?.name === assetName(version))) return
          const validHttpsPage = isHttpsPage(release.html_url)
          if (release.prerelease !== true && parsedVer.pre === null && validHttpsPage
            && parseVersion(current) !== null && !isNewer(current, version)) {
            sawCurrentOrNewerStable = true
          }
          if (release.prerelease === true && !allowPrerelease) return
          if (!isEligibleUpdate(version, current, channelForCheck)) return
          if (!validHttpsPage) {
            log.error('DS Bot: update check failed: release page URL is not HTTPS')
            return
          }
          const notes = summarizeReleaseNotes(release.body, { locale })
          if (found === undefined || isNewer(version, found.version)) {
            found = { version, page: release.html_url, ...(notes ? { notes } : {}) }
          }
        }
        for (const release of releases) consider(release)
        if (!sawCurrentOrNewerStable && feed === RELEASES_URL && releases.length >= 100) {
          try {
            const latestResponse = await fetch(LATEST_RELEASE_API_URL, {
              headers: { accept: 'application/vnd.github+json', 'user-agent': `DS-Bot/${current}` },
            })
            if (seq !== checkSeq) return null
            if (latestResponse.ok) {
              const latestRelease = await latestResponse.json()
              if (seq !== checkSeq) return null
              consider(latestRelease)
            }
          } catch {
            if (seq !== checkSeq) return null
            // Non-fatal: keep page-1 result if the secondary /releases/latest lookup fails.
          }
        }
        if (found === undefined) {
          set({ phase: 'current' })
          return null
        }
        log.info(`DS Bot: update ${found.version} available`)
        if (!manual && auto && ask !== undefined && asked !== found.version) {
          const { version, page, notes } = found
          void Promise.resolve().then(() => {
            if (seq !== checkSeq || !auto || asked === version) return false
            asked = version
            return notes ? ask(version, { notes }) : ask(version)
          })
            .then(yes => (yes && auto && seq === checkSeq ? open(page) : undefined))
            .catch((error) => { log.error(`DS Bot: update ${version} not opened: ${error instanceof Error ? error.message : String(error)}`) })
        }
        set({ phase: 'available', version: found.version, page: found.page, ...(found.notes ? { notes: found.notes } : {}) })
        return found
      } catch (error) {
        if (seq !== checkSeq) return null
        log.error(`DS Bot: update check failed: ${error instanceof Error ? error.message : String(error)}`)
        set({ phase: 'failed' })
        return null
      }
    })()
  }
  const stopTimer = () => {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }
  const startTimer = () => {
    if (timer !== null || !auto) return
    timer = setInterval(() => { if (auto && !UPDATE_BUSY.has(holder.state().phase)) run({ manual: false }) }, CHECK_EVERY_MS)
    timer.unref?.()
  }
  // A manual check only starts when none is on, and leaves the About row to offer the download.
  const check = () => { if (!UPDATE_BUSY.has(holder.state().phase)) run({ manual: true }) }
  const setAutoUpdate = (enabled) => {
    const next = Boolean(enabled)
    if (next === auto) return holder.state()
    auto = next
    if (auto) startTimer()
    else {
      stopTimer()
      latest = Promise.resolve(null)
    }
    const phase = holder.state().phase
    if (auto && (phase === 'idle' || phase === 'failed')) run({ manual: false })
    else set(holder.state())
    return holder.state()
  }
  const setChannel = (nextChannel) => {
    const normalized = normalizeUpdateChannel(nextChannel)
    if (normalized === null) throw new Error(`DS Bot: update channel must be "stable" or "alpha" (got ${String(nextChannel)})`)
    if (normalized === activeChannel) return holder.state()
    activeChannel = normalized
    asked = undefined
    // Keep manual: true so switching channels inside Settings updates the About row in place
    // without popping an OS modal prompt over the open Settings view.
    run({ manual: true })
    return holder.state()
  }
  let rollbackCache = { at: 0, locale: '', versions: [], pages: new Map() }
  let rollbackInFlight = null
  let rollbackListGen = 0
  const listVersions = async ({ fresh = false, locale: explicitLocale } = {}) => {
    const resolvedLocale = resolveNotesLocale(explicitLocale ?? locale) ?? ''
    if (!fresh && rollbackCache.at > 0 && rollbackCache.locale === resolvedLocale
      && Date.now() - rollbackCache.at < ROLLBACK_CACHE_TTL_MS) {
      return { supported: true, canInstall: false, versions: rollbackCache.versions }
    }
    if (!fresh && rollbackInFlight !== null && rollbackInFlight.locale === resolvedLocale) return rollbackInFlight.promise
    const gen = ++rollbackListGen
    const entry = { locale: resolvedLocale, promise: null }
    const task = (async () => {
      const releases = await fetchGitHubReleasesPages({
        current,
        feed,
        fetch,
        validateUrl: isAllowedFeedUrl,
        isEligibleRelease: (release, ver) => Array.isArray(release.assets)
          && release.assets.some(entry => entry?.name === assetName(ver))
          && isHttpsPage(release.html_url),
      })
      const byVersion = new Map()
      const pages = new Map()
      for (const release of releases) {
        if (release === null || typeof release !== 'object' || release.draft === true) continue
        const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
        const version = cleanReleaseVersion(tag)
        if (!version || !isRollbackEligible(version, current)) continue
        if (!Array.isArray(release.assets) || !release.assets.some(entry => entry?.name === assetName(version))) continue
        if (!isHttpsPage(release.html_url)) continue
        if (byVersion.has(version)) continue
        const summary = summarizeReleaseNotes(release.body, { maxItems: 1, maxChars: 140, locale: resolvedLocale || undefined })
        pages.set(version, release.html_url)
        byVersion.set(version, {
          version,
          tag,
          prerelease: release.prerelease === true || parseVersion(version)?.pre !== null,
          publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
          page: release.html_url,
          ...(summary ? { summary } : {}),
          canInstall: false,
        })
      }
      const versions = [...byVersion.values()].sort((a, b) => compareVersionDesc(a.version, b.version))
      if (gen === rollbackListGen) {
        rollbackCache = { at: Date.now(), locale: resolvedLocale, versions, pages }
      }
      return { supported: true, canInstall: false, versions }
    })().finally(() => {
      if (rollbackInFlight === entry) rollbackInFlight = null
    })
    entry.promise = task
    rollbackInFlight = entry
    return task
  }
  const openVersion = async (targetVersion) => {
    const clean = cleanReleaseVersion(targetVersion)
    if (!clean || !isRollbackEligible(clean, current)) {
      throw new Error(`DS Bot: rollback target must be older than ${current}`)
    }
    let page = rollbackCache.pages.get(clean)
    if (!page) {
      const res = await listVersions({ fresh: true })
      page = res.versions.find(entry => entry.version === clean)?.page ?? rollbackCache.pages.get(clean)
    }
    if (!page || !isHttpsPage(page)) {
      throw new Error(`DS Bot: version ${clean} is not available for download`)
    }
    await open?.(page)
    return { opened: true, version: clean, page }
  }
  if (auto) {
    run({ manual: false })
    startTimer()
  }
  return { stop: stopTimer, latest: () => latest, state: holder.state, subscribe: holder.subscribe, check, setAutoUpdate, setChannel, listVersions, openVersion }
}

/**
 * @param {{
 *   updater: import('electron-updater').AppUpdater,
 *   beforeInstall: () => Promise<void>,
 *   ask?: (version: string) => Promise<boolean>,
 *   feed?: string,
 *   log?: Pick<Console, 'info' | 'error'>,
 *   autoUpdate?: boolean,
 * }} options `ask` answers whether to restart now; without it the update waits for the next
 *   quit. `beforeInstall` stops the Host, which runs from the files the installer replaces.
 *   `feed` is a folder URL with a latest.yml, in place of the GitHub releases.
 * @returns {{
 *   stop: () => void,
 *   latest: () => Promise<{ version: string, downloaded: Promise<boolean> } | null>,
 *   install: () => Promise<void>,
 *   download: () => void,
 *   state: () => { phase: string, version?: string, page?: string, percent?: number, received?: number, total?: number, canDownload?: boolean, autoInstall?: boolean, autoUpdate: boolean },
 *   subscribe: (listener: (state: { phase: string, autoUpdate: boolean }) => void) => () => void,
 *   check: () => void,
 *   setAutoUpdate: (enabled: boolean) => { phase: string, autoUpdate: boolean },
 * }} `latest` is what the newest check found: the version and whether its download finished.
 *   `install` stops the Host and runs the installer, which opens the app again. `state` is
 *   the phase the About row shows, with the download's per cent and MB while it downloads;
 *   `check` runs the same check the timer does and does nothing while a check, a download or a
 *   ready install is on.
 */
function defaultCancellationToken() {
  const controller = new AbortController()
  const handlers = new Set()
  return {
    cancelled: false,
    signal: controller.signal,
    onCancel(fn) {
      if (typeof fn !== 'function') return
      if (this.cancelled) { fn(); return }
      handlers.add(fn)
    },
    cancel() {
      if (this.cancelled) return
      this.cancelled = true
      controller.abort()
      for (const fn of Array.from(handlers)) {
        handlers.delete(fn)
        try { fn() } catch { /* ignore */ }
      }
    },
  }
}

const isWeakKey = (value) => value !== null && (typeof value === 'object' || typeof value === 'function')

function waitBounded(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(promise).then(() => true, () => true)
  let timerId = null
  return Promise.race([
    Promise.resolve(promise).then(() => true, () => true),
    new Promise((resolve) => {
      timerId = setTimeout(() => resolve(false), ms)
      timerId.unref?.()
    }),
  ]).finally(() => {
    if (timerId !== null) clearTimeout(timerId)
  })
}

export function relaunchOptionsForApp({ platform = process.platform, env = process.env, argv = process.argv } = {}) {
  const appImage = platform === 'linux' && typeof env?.APPIMAGE === 'string' && env.APPIMAGE.trim() !== ''
    ? env.APPIMAGE
    : undefined
  if (appImage !== undefined) {
    return { execPath: appImage, args: Array.isArray(argv) ? argv.slice(1) : [] }
  }
  return undefined
}

export function watchUpdates({ updater, current, beforeInstall, onBeforeRollbackInstall, onInstallAborted, shouldInstallOnQuit, ask, feed, log = console, autoUpdate = true, channel, locale, createCancellationToken = defaultCancellationToken, inFlightWaitMs = DEFAULT_IN_FLIGHT_WAIT_MS }) {
  const currentVersion = typeof current === 'string' && current !== ''
    ? current
    : typeof updater?.currentVersion === 'string'
      ? updater.currentVersion
      : typeof updater?.currentVersion?.raw === 'string'
        ? updater.currentVersion.raw
        : typeof updater?.currentVersion?.version === 'string'
          ? updater.currentVersion.version
          : ''
  let auto = autoUpdate !== false
  let activeChannel = normalizeUpdateChannel(channel) ?? defaultUpdateChannel(currentVersion)
  let timer = null
  let activeCancel = null
  let activeDownload = null
  let cancelling = null
  let manualDownload = false
  let autoInstallReady = false
  let installing = false
  let stopped = false
  let quitInstallDisarmed = false
  let checkSeq = 0
  let rollbackState = null
  let rollbackFailed = false
  let pinnedRollbackTarget = null
  let rollbackPinnedChecking = false
  const hasStaging = () => typeof updater.getStagedVersion === 'function'
  const hasRollbackStaging = () => typeof updater.getStagedRollbackVersion === 'function'
  const canInstallOnQuit = () => !quitInstallDisarmed && rollbackState === null && (typeof shouldInstallOnQuit !== 'function' || shouldInstallOnQuit() !== false)
  const applyQuitInstall = (disarmed) => {
    updater.autoInstallOnAppQuit = auto && !disarmed && canInstallOnQuit()
  }
  const isCandidateEligible = (version, targetChannel = activeChannel) => {
    if (typeof version !== 'string' || version === '') return currentVersion === ''
    if (currentVersion !== '') return isEligibleUpdate(version, currentVersion, targetChannel)
    const parsed = parseVersion(version)
    if (parsed === null) return false
    return targetChannel === 'alpha' || parsed.pre === null
  }
  const isRollbackTargetActive = (version) => (
    rollbackState !== null
    && rollbackState.status === 'downloading'
    && rollbackState.seq === checkSeq
    && typeof version === 'string'
    && isSameVersion(version, rollbackState.version)
    && isRollbackEligible(version, currentVersion)
  )
  const readyDownload = (() => {
    const entry = { version: null, notes: '', intact: false, disarmed: false, upgrading: false }
    return {
      get version() { return entry.version },
      get notes() { return entry.notes },
      get intact() { return entry.intact },
      get disarmed() { return entry.disarmed },
      get upgrading() { return entry.upgrading },
      hasEligible: () => {
        if (entry.disarmed || entry.version === null) return false
        if (!isCandidateEligible(entry.version, activeChannel)) return false
        return hasStaging() ? updater.getStagedVersion() === entry.version : entry.intact
      },
      isStrictlyNewer: (version, floor = entry.version) => {
        if (typeof floor !== 'string' || floor === '') return true
        return typeof version === 'string' && isNewer(version, floor)
      },
      markDownloaded: (version, notes) => {
        entry.version = typeof version === 'string' && version !== '' ? version : null
        entry.notes = notes
        entry.intact = entry.version !== null
        entry.disarmed = false
        entry.upgrading = false
        applyQuitInstall(false)
      },
      beginUpgrade: () => {
        if (entry.version === null) return
        entry.upgrading = true
        if (!hasStaging()) {
          entry.intact = false
          applyQuitInstall(true)
        }
      },
      finishUpgrade: () => {
        entry.upgrading = false
      },
      disarm: () => {
        entry.version = null
        entry.notes = ''
        entry.intact = false
        entry.disarmed = true
        entry.upgrading = false
        applyQuitInstall(true)
      },
    }
  })()
  const isQuitInstallDisarmed = () => readyDownload.disarmed
    || rollbackFailed
    || (!hasStaging() && readyDownload.version !== null && !readyDownload.intact)
  const syncQuitInstall = () => applyQuitInstall(isQuitInstallDisarmed())
  const checks = (() => {
    let current = null
    const timedOut = new WeakMap()
    return {
      current: () => current,
      isStaleEvent: () => current !== null && !current.eventSettled && current.seq !== checkSeq,
      markEventSettled: () => {
        if (current !== null && current.seq === checkSeq) current.eventSettled = true
      },
      shouldWait: (waitInFlight) =>
        current !== null && (waitInFlight || !current.eventSettled || current.channel !== activeChannel),
      markTimedOut: (pending) => {
        if (current !== pending) return null
        pending.eventSettled = false
        if (isWeakKey(pending.rawCheck)) timedOut.set(pending.rawCheck, pending)
        current = null
        return pending
      },
      start: (seq, checkChannel) => {
        const entry = { rawCheck: null, promise: null, seq, channel: checkChannel, eventSettled: false, settled: false }
        current = entry
        return entry
      },
      lookupTimedOut: (rawCheck) => (isWeakKey(rawCheck) ? timedOut.get(rawCheck) ?? null : null),
      restore: (entry, previous) => {
        if (current !== entry) return
        if (previous !== null && !previous.settled) {
          previous.eventSettled = false
          current = previous
        } else {
          current = null
        }
      },
      track: (entry, rawCheck, onStaleResult) => {
        entry.rawCheck = rawCheck
        const checkPromise = Promise.resolve(rawCheck)
        entry.promise = checkPromise.then(
          (result) => {
            if (stopped || entry.seq !== checkSeq) onStaleResult(result)
          },
          () => {},
        ).finally(() => {
          entry.settled = true
          if (current === entry) current = null
        })
        return checkPromise
      },
    }
  })()
  const applyChannel = (target) => {
    updater.allowPrerelease = target === 'alpha'
    if (typeof updater.setChannel === 'function') {
      updater.setChannel(target)
    } else if ('channel' in updater) {
      updater.channel = target === 'alpha' ? 'alpha' : 'latest'
    }
    // electron-updater's `channel` setter enables allowDowngrade as a side effect;
    // keep downgrades strictly disabled (SemVer `isNewer` still allows same-core stable promotion).
    updater.allowDowngrade = false
  }
  updater.autoDownload = auto
  syncQuitInstall()
  applyChannel(activeChannel)
  if (feed) updater.setFeedURL({ provider: 'generic', url: feed })
  const holder = stateHolder(log, { phase: auto ? 'checking' : 'idle', autoUpdate: auto, channel: activeChannel })
  const set = (next) => { holder.set({ ...next, autoUpdate: auto, channel: activeChannel }) }
  const setDownloadedState = () => {
    rollbackFailed = false
    syncQuitInstall()
    const currentState = holder.state()
    const version = readyDownload.version ?? currentState.version
    const notes = readyDownload.version !== null
      ? readyDownload.notes
      : (typeof currentState.notes === 'string' ? currentState.notes : '')
    set({
      phase: 'downloaded',
      version,
      autoInstall: auto && autoInstallReady && !readyDownload.disarmed && canInstallOnQuit(),
      ...(notes ? { notes } : {}),
    })
  }
  const restoreReadyUpdate = (currentState = holder.state()) => {
    if (!readyDownload.hasEligible()) return false
    readyDownload.finishUpgrade()
    if (currentState.phase !== 'downloaded') setDownloadedState()
    return true
  }
  const recoverFailedDownload = (currentState) => {
    if (restoreReadyUpdate(currentState)) return
    if (readyDownload.upgrading && currentState.phase === 'downloading'
      && typeof currentState.version === 'string' && currentState.version !== '') {
      // On non-staging updaters (e.g. electron-updater), starting the newer download
      // cleared the previous pending installer on disk. Clear stale ready-version
      // tracking, disarm quit-install until a new download completes, and return to
      // `available` with the version so the user can retry cleanly.
      readyDownload.disarm()
      set({
        phase: 'available',
        version: currentState.version,
        canDownload: true,
        ...(typeof currentState.notes === 'string' && currentState.notes ? { notes: currentState.notes } : {}),
      })
      return
    }
    readyDownload.finishUpgrade()
    set({ phase: 'failed' })
  }
  const settleFailure = () => {
    const currentState = holder.state()
    if (currentState.phase === 'checking' || (currentState.phase === 'downloading' && !manualDownload)) {
      recoverFailedDownload(currentState)
    }
  }
  let restoredIsUpdateAvailable = null
  let hadOwnIsUpdateAvailable = false
  let nativeIsUpdateAvailable = null
  if (typeof updater.isUpdateAvailable === 'function' && !updater.__dsbEligibilityWrapped) {
    hadOwnIsUpdateAvailable = Object.hasOwn(updater, 'isUpdateAvailable')
    const rawIsUpdateAvailable = updater.isUpdateAvailable
    const boundIsUpdateAvailable = rawIsUpdateAvailable.bind(updater)
    nativeIsUpdateAvailable = boundIsUpdateAvailable
    updater.__dsbRawIsUpdateAvailable = boundIsUpdateAvailable
    updater.isUpdateAvailable = async (updateInfo) => {
      if (stopped || installing || checks.isStaleEvent()) return false
      if (!isMinimumSystemVersionSatisfied(updateInfo)) return false
      const version = updateInfo?.version
      if (isRollbackTargetActive(version)) {
        if (updater.allowDowngrade !== true) return false
        if (typeof updater.isUpdateSupported === 'function') {
          if (!(await Promise.resolve(updater.isUpdateSupported(updateInfo)))) return false
        } else if (typeof updater.checkIfUpdateSupported === 'function') {
          // isMinimumSystemVersionSatisfied already checked minimumSystemVersion with numeric
          // OS core tuples (handling Linux ABI strings like 6.8.0-45-generic); strip it here so
          // AppUpdater's raw semver.lt cannot reject valid distro kernel strings.
          const sanitized = updateInfo && typeof updateInfo === 'object' && 'minimumSystemVersion' in updateInfo
            ? { ...updateInfo, minimumSystemVersion: undefined }
            : updateInfo
          if (!(await Promise.resolve(updater.checkIfUpdateSupported(sanitized)))) return false
        }
        return true
      }
      if (!isCandidateEligible(version, activeChannel)) return false
      if (readyDownload.hasEligible() && !readyDownload.isStrictlyNewer(version)) return false
      return boundIsUpdateAvailable(updateInfo)
    }
    updater.__dsbEligibilityWrapped = true
    restoredIsUpdateAvailable = rawIsUpdateAvailable
  } else if (typeof updater?.__dsbRawIsUpdateAvailable === 'function') {
    nativeIsUpdateAvailable = updater.__dsbRawIsUpdateAvailable
  }
  const uninstallChannelProvider = installChannelAwareProvider(updater, {
    currentVersion,
    getChannel: () => activeChannel,
    getPinnedTarget: () => pinnedRollbackTarget,
    isNativeUpdateAvailable: nativeIsUpdateAvailable,
    log,
  })
  const cancelBackgroundDownload = (cancel, downloadPromise) => {
    if (downloadPromise) {
      const prior = cancelling
      const next = Promise.resolve(downloadPromise).catch(() => {})
      const wait = prior ? Promise.all([prior, next]).then(() => {}) : next
      cancelling = wait
      void wait.finally(() => { if (cancelling === wait) cancelling = null })
    }
    try { cancel?.cancel?.() } catch { /* ignore */ }
  }
  const canInstallNow = () => {
    if (stopped) return false
    if (rollbackState !== null) {
      if (rollbackState.status !== 'downloaded') return false
      if (!isRollbackEligible(rollbackState.version, currentVersion)) return false
      if (hasRollbackStaging() && updater.getStagedRollbackVersion() !== rollbackState.version) return false
      return true
    }
    if (readyDownload.disarmed || rollbackFailed) return false
    const currentState = holder.state()
    const targetVersion = readyDownload.version ?? (currentState.phase === 'downloaded' ? currentState.version : null)
    if (typeof targetVersion === 'string' && !isCandidateEligible(targetVersion, activeChannel)) {
      readyDownload.disarm()
      if (currentState.phase === 'downloaded') set({ phase: 'idle' })
      return false
    }
    if (readyDownload.version !== null && !readyDownload.hasEligible()) return false
    return true
  }
  const install = async () => {
    if (installing || !canInstallNow()) return false
    const isRollbackInstall = rollbackState?.status === 'downloaded'
    const rollbackTargetVersion = isRollbackInstall ? rollbackState.version : null
    installing = true
    stopTimer()
    checkSeq += 1
    if (activeCancel || activeDownload) {
      const cancel = activeCancel
      const dl = activeDownload
      activeCancel = null
      activeDownload = null
      manualDownload = false
      cancelBackgroundDownload(cancel, dl)
    }
    let undoRollbackPrefs = null
    const restoreRollbackPrefs = async () => {
      if (typeof undoRollbackPrefs !== 'function') return
      const undo = undoRollbackPrefs
      undoRollbackPrefs = null
      try { await undo() } catch { /* ignore restore failure */ }
    }
    let hostStopped = false
    try {
      await beforeInstall()
      hostStopped = true
      if (!canInstallNow()) {
        installing = false
        if (!stopped) onInstallAborted?.()
        return false
      }
      if (isRollbackInstall && typeof onBeforeRollbackInstall === 'function') {
        undoRollbackPrefs = await onBeforeRollbackInstall(rollbackTargetVersion)
        if (!canInstallNow()) {
          await restoreRollbackPrefs()
          installing = false
          if (!stopped) onInstallAborted?.()
          return false
        }
      }
      updater.quitAndInstall(true, true)
    } catch (error) {
      await restoreRollbackPrefs()
      installing = false
      if (hostStopped && !stopped) onInstallAborted?.()
      throw error
    }
    return true
  }
  let asked
  let pendingNotes = ''
  const onCheckingForUpdate = () => {
    if (stopped || installing || checks.isStaleEvent()) return
    if (rollbackState !== null) return
    const currentState = holder.state()
    if (currentState.phase === 'downloaded' && readyDownload.hasEligible()) return
    if (currentState.phase === 'checking' && currentState.autoUpdate === auto && currentState.channel === activeChannel) return
    set({ phase: 'checking' })
  }
  const onUpdateNotAvailable = () => {
    if (stopped || installing || checks.isStaleEvent()) return
    checks.markEventSettled()
    if (rollbackState !== null) return
    const currentState = holder.state()
    if (currentState.phase === 'downloading') return
    if (restoreReadyUpdate(currentState)) return
    activeCancel = null
    activeDownload = null
    pendingNotes = ''
    set({ phase: 'current' })
  }
  const onUpdateAvailable = (info) => {
    if (stopped || installing || checks.isStaleEvent()) return
    if (rollbackState !== null) {
      checks.markEventSettled()
      return
    }
    const version = info?.version
    if (!isCandidateEligible(version, activeChannel)) return
    checks.markEventSettled()
    const currentState = holder.state()
    const hadReadyUpdate = readyDownload.hasEligible()
    if (hadReadyUpdate && !readyDownload.isStrictlyNewer(version)) {
      if (currentState.phase === 'checking') setDownloadedState()
      return
    }
    const notes = summarizeReleaseNotes(info?.releaseNotes, { locale })
    pendingNotes = notes
    if (auto && updater.autoDownload) {
      if (hadReadyUpdate) readyDownload.beginUpgrade()
      set({ phase: 'downloading', version, ...(notes ? { notes } : {}) })
    } else {
      set({ phase: 'available', version, canDownload: true, ...(notes ? { notes } : {}) })
    }
  }
  // The download's progress, for the failure page's update banner: once per whole per cent.
  const onDownloadProgress = (progress) => {
    const activeMacRollback = rollbackState !== null && rollbackState.seq === checkSeq && rollbackState.started === true
    if (stopped || installing || cancelling !== null || (!activeMacRollback && checks.isStaleEvent())) return
    const currentState = holder.state()
    const percent = Math.floor(Number(progress?.percent))
    if (currentState.phase !== 'downloading' || !Number.isFinite(percent) || percent === currentState.percent) return
    set({ ...currentState, percent, received: Math.round(Number(progress.transferred) / MB) || 0, total: Math.round(Number(progress.total) / MB) || 0 })
  }
  const onUpdateDownloaded = (info) => {
    if (stopped || installing) return
    const version = info?.version
    const nextVersion = typeof version === 'string' && version !== '' ? version : null
    if (isRollbackTargetActive(nextVersion)) {
      activeCancel = null
      activeDownload = null
      manualDownload = false
      // The rollback payload has now replaced any previously staged forward bundle on disk.
      readyDownload.disarm()
      const targetVersion = rollbackState.version
      rollbackState = { ...rollbackState, status: 'downloaded' }
      // Never auto-install a rollback on app quit; wait for an explicit restart click.
      updater.autoInstallOnAppQuit = false
      log.info(`DS Bot: rollback ${targetVersion} downloaded`)
      set({ phase: 'downloaded', version: targetVersion, action: 'rollback', autoInstall: false })
      return
    }
    if (info?.isRollback === true) return
    if (rollbackState !== null) {
      // A racing forward download finished while a rollback is downloading or ready:
      // ignore it completely so it cannot drop rollback's cancel token, flip the UI, or arm quit-install.
      updater.autoInstallOnAppQuit = false
      return
    }
    const notes = summarizeReleaseNotes(info?.releaseNotes, { locale }) || pendingNotes
    if (nextVersion !== null && !isCandidateEligible(nextVersion, activeChannel)) {
      // If a valid, eligible downloaded update is already ready on the active channel,
      // discard the stale ineligible event rather than erasing ready state or disarming quit-install.
      if (readyDownload.hasEligible()) return
      // A download started before a channel switch raced to completion: disarm quit-install
      // synchronously before electron-updater's BaseUpdater.addQuitHandler() runs.
      activeCancel = null
      activeDownload = null
      manualDownload = false
      readyDownload.disarm()
      if (holder.state().phase === 'downloaded') set({ phase: 'idle' })
      return
    }
    if (readyDownload.hasEligible() && nextVersion !== null && readyDownload.version !== null
      && nextVersion !== readyDownload.version && !isNewer(nextVersion, readyDownload.version)) {
      return
    }
    activeCancel = null
    activeDownload = null
    manualDownload = false
    rollbackFailed = false
    readyDownload.markDownloaded(nextVersion, notes)
    // electron-updater adds its quit handler at most once per process, and only when
    // autoInstallOnAppQuit is true at download time; once registered, the quit handler stays
    // armed and reads autoInstallOnAppQuit dynamically at quit.
    autoInstallReady = autoInstallReady || updater.autoInstallOnAppQuit === true
    log.info(`DS Bot: update ${version} downloaded`)
    set({ phase: 'downloaded', version, autoInstall: auto && autoInstallReady && canInstallOnQuit(), ...(notes ? { notes } : {}) })
    if (!auto || !canInstallOnQuit() || ask === undefined || asked === version) return
    asked = version
    void (notes ? ask(version, { notes }) : ask(version)).then(now => (now ? install() : undefined))
      .catch((error) => { log.error(`DS Bot: update ${version} not installed: ${error instanceof Error ? error.message : String(error)}`) })
  }
  // A downloaded update stays ready: a later failed check does not hide it.
  const onError = (error) => {
    const activeMacRollback = rollbackState !== null && rollbackState.seq === checkSeq && rollbackState.started === true
    if (stopped || installing || cancelling !== null || (!activeMacRollback && checks.isStaleEvent())) return
    checks.markEventSettled()
    activeCancel = null
    activeDownload = null
    manualDownload = false
    if (rollbackState !== null) {
      if (rollbackState.status === 'downloaded') return
      const failedVersion = rollbackState.version
      rollbackState = null
      pinnedRollbackTarget = null
      updater.allowDowngrade = false
      if (!rollbackPinnedChecking) updater.autoDownload = auto
      if (readyDownload.hasEligible()) readyDownload.finishUpgrade()
      // Keep quit-install disarmed while the UI displays the rollback failure so any
      // preserved staged forward update cannot silently install on quit behind the error.
      rollbackFailed = true
      syncQuitInstall()
      log.error(`DS Bot: rollback to ${failedVersion} failed: ${error instanceof Error ? error.message : String(error)}`)
      set({ phase: 'failed', action: 'rollback', version: failedVersion })
      return
    }
    log.error(`DS Bot: update failed: ${error instanceof Error ? error.message : String(error)}`)
    recoverFailedDownload(holder.state())
  }
  const onUpdateCancelled = () => {
    const activeMacRollback = rollbackState !== null && rollbackState.seq === checkSeq && rollbackState.started === true
    if (stopped || installing || cancelling !== null || (!activeMacRollback && checks.isStaleEvent())) return
    checks.markEventSettled()
    activeCancel = null
    activeDownload = null
    manualDownload = false
    if (rollbackState !== null) {
      if (rollbackState.status === 'downloaded') return
      rollbackState = null
      pinnedRollbackTarget = null
      updater.allowDowngrade = false
      if (!rollbackPinnedChecking) updater.autoDownload = auto
      syncQuitInstall()
      if (!restoreReadyUpdate()) set({ phase: 'idle' })
      return
    }
    const currentState = holder.state()
    if (currentState.phase !== 'checking' && currentState.phase !== 'downloading') return
    recoverFailedDownload(currentState)
  }
  const updaterListeners = [
    ['checking-for-update', onCheckingForUpdate],
    ['update-not-available', onUpdateNotAvailable],
    ['update-available', onUpdateAvailable],
    ['download-progress', onDownloadProgress],
    ['update-downloaded', onUpdateDownloaded],
    ['update-cancelled', onUpdateCancelled],
    ['error', onError],
  ]
  for (const [event, handler] of updaterListeners) updater.on(event, handler)
  let latest = Promise.resolve(null)
  // A failed check or download also comes as an 'error' event.
  // The events normally move the phase; a check that settles without one must not leave it
  // on `checking`, or the busy guard would also stop the timer's checks.
  const settled = (next) => { if (holder.state().phase === 'checking') set(next) }
  const run = ({ waitInFlight = false } = {}) => {
    if (stopped || installing) return
    const seq = ++checkSeq
    const checkChannel = activeChannel
    const prev = holder.state()
    if (prev.phase === 'downloaded' && readyDownload.hasEligible()) {
      if (prev.autoUpdate !== auto || prev.channel !== activeChannel) setDownloadedState()
    } else if (prev.phase !== 'checking' || prev.autoUpdate !== auto || prev.channel !== activeChannel) {
      set({ phase: 'checking' })
    }
    const startCheck = async () => {
      let timedOutCheck = null
      while (!stopped && seq === checkSeq) {
        if (cancelling !== null) {
          const pendingCancel = cancelling
          const settledCancel = await waitBounded(pendingCancel, inFlightWaitMs)
          if (stopped || seq !== checkSeq) return null
          if (!settledCancel && cancelling === pendingCancel) {
            log.warn?.('DS Bot: timed out waiting for cancelled update download; waiting for cancellation to settle before checking')
            settleFailure()
            void pendingCancel.finally(() => {
              if (!stopped && seq === checkSeq) run({ waitInFlight: true })
            })
            return null
          }
          continue
        }
        // electron-updater reuses its internal checkForUpdatesPromise while a previous check is
        // still unsettled; wait for that promise to settle before issuing a new channel's check,
        // bounded so a hung network request on the old channel never wedges channel switching.
        // If the wait times out and electron-updater returns the exact same memoized promise,
        // do not adopt it as the new channel's check; wait for it to clear and trigger a fresh check.
        if (checks.shouldWait(waitInFlight)) {
          const pendingCheck = checks.current()
          const settledCheck = await waitBounded(pendingCheck.promise, inFlightWaitMs)
          if (stopped || seq !== checkSeq) return null
          if (!settledCheck && checks.current() === pendingCheck) {
            log.warn?.('DS Bot: timed out waiting for previous update check; proceeding with new channel check')
            timedOutCheck = checks.markTimedOut(pendingCheck)
            break
          }
          continue
        }
        break
      }
      if (stopped || seq !== checkSeq) return null
      const downloadFloor = readyDownload.hasEligible() ? readyDownload.version : null
      const entry = checks.start(seq, checkChannel)
      let rawCheck
      try {
        rawCheck = updater.checkForUpdates()
      } catch (error) {
        checks.restore(entry, timedOutCheck)
        throw error
      }
      const reused = checks.lookupTimedOut(rawCheck)
      if (reused !== null) {
        checks.restore(entry, reused)
        if (!stopped && seq === checkSeq) {
          settleFailure()
          if (!reused.settled) {
            void reused.promise.then(() => {
              if (!stopped && seq === checkSeq) run({ waitInFlight: true })
            })
          }
        }
        return null
      }
      const checkPromise = checks.track(entry, rawCheck, (result) => {
        if (result?.cancellationToken || result?.downloadPromise) {
          cancelBackgroundDownload(result?.cancellationToken, result?.downloadPromise)
        }
      })
      const result = await checkPromise
      if (stopped || seq !== checkSeq) return null
      const version = result?.updateInfo?.version
      const eligible = result?.isUpdateAvailable === true && isCandidateEligible(version, activeChannel)
      const beatsDownloadFloor = downloadFloor === null || readyDownload.isStrictlyNewer(version, downloadFloor)
      const currentState = holder.state()
      const supersededByNewerDownload = readyDownload.hasEligible()
        && readyDownload.version !== null && typeof version === 'string'
        && isNewer(readyDownload.version, version)
      if (!eligible || !beatsDownloadFloor || supersededByNewerDownload) {
        if (result?.cancellationToken || result?.downloadPromise) {
          cancelBackgroundDownload(result?.cancellationToken, result?.downloadPromise)
        }
        if (restoreReadyUpdate(currentState)) return null
        activeCancel = null
        activeDownload = null
        settled({ phase: 'current' })
        return null
      }
      activeCancel = result?.cancellationToken ?? null
      activeDownload = result?.downloadPromise ?? null
      const canTransitionFound = currentState.phase === 'checking'
        || (currentState.phase === 'downloaded' && readyDownload.hasEligible() && readyDownload.version === downloadFloor)
      if (result.downloadPromise) {
        if (!readyDownload.upgrading && readyDownload.intact && readyDownload.version === downloadFloor) {
          readyDownload.beginUpgrade()
        }
        if (!auto && !manualDownload) {
          const cancel = activeCancel
          const dl = activeDownload
          activeCancel = null
          activeDownload = null
          cancelBackgroundDownload(cancel, dl)
          if (!restoreReadyUpdate(currentState)) {
            if (readyDownload.upgrading) readyDownload.disarm()
            if (currentState.phase !== 'downloaded' || readyDownload.version === null) {
              set(version ? { phase: 'available', version, canDownload: true } : { phase: 'idle' })
            }
          }
          return null
        }
        if (canTransitionFound) {
          if (readyDownload.hasEligible()) readyDownload.beginUpgrade()
          set({ phase: 'downloading', version })
        }
        return { version, downloaded: result.downloadPromise.then(() => true, () => false) }
      }
      activeDownload = null
      if (canTransitionFound) set({ phase: 'available', version, canDownload: true })
      return null
    }
    latest = startCheck().catch(() => {
      if (stopped || seq !== checkSeq) return null
      activeCancel = null
      activeDownload = null
      settleFailure()
      return null
    })
  }
  const stopTimer = () => {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }
  const stop = () => {
    if (stopped) return
    stopped = true
    checkSeq += 1
    rollbackState = null
    pinnedRollbackTarget = null
    updater.allowDowngrade = false
    stopTimer()
    for (const [event, handler] of updaterListeners) {
      if (typeof updater.off === 'function') updater.off(event, handler)
      else if (typeof updater.removeListener === 'function') updater.removeListener(event, handler)
    }
    if (restoredIsUpdateAvailable !== null) {
      if (hadOwnIsUpdateAvailable) updater.isUpdateAvailable = restoredIsUpdateAvailable
      else delete updater.isUpdateAvailable
      delete updater.__dsbEligibilityWrapped
      delete updater.__dsbRawIsUpdateAvailable
      restoredIsUpdateAvailable = null
    }
    uninstallChannelProvider()
    if (activeCancel) {
      const cancel = activeCancel
      activeCancel = null
      activeDownload = null
      try { cancel.cancel?.() } catch { /* ignore */ }
    }
    // electron-updater has no stop() method; cancelling activeCancel above signals any
    // in-flight download while mac-updater's stop() aborts both checks and downloads.
    if (typeof updater.stop === 'function') {
      try { updater.stop() } catch { /* ignore */ }
    }
  }
  const startTimer = () => {
    if (timer !== null || !auto || stopped || installing) return
    timer = setInterval(() => { if (auto && !stopped && !installing && !UPDATE_BUSY.has(holder.state().phase)) run() }, CHECK_EVERY_MS)
    timer.unref?.()
  }
  const check = () => { if (!stopped && !installing && !UPDATE_BUSY.has(holder.state().phase)) run() }
  const download = () => {
    if (stopped || installing) return
    const current = holder.state()
    if (current.phase !== 'available' || typeof updater.downloadUpdate !== 'function') return
    manualDownload = true
    const seq = checkSeq
    const token = createCancellationToken()
    activeCancel = token
    set({ phase: 'downloading', version: current.version })
    const promise = (async () => {
      try {
        // Wait for any cancelled background download's cleanup so electron-updater clears its
        // internal downloadPromise slot before starting the manual download.
        while (cancelling !== null) {
          const pendingCancel = cancelling
          const settledCancel = await waitBounded(pendingCancel, inFlightWaitMs)
          if (stopped || seq !== checkSeq || token.cancelled || holder.state().phase !== 'downloading') return
          if (!settledCancel && cancelling === pendingCancel) {
            log.warn?.('DS Bot: timed out waiting for cancelled update download; aborting manual download retry')
            recoverFailedDownload(holder.state())
            return
          }
        }
        if (stopped || seq !== checkSeq || token.cancelled || holder.state().phase !== 'downloading') return
        if (readyDownload.hasEligible()) readyDownload.beginUpgrade()
        await updater.downloadUpdate(token)
      } catch (error) {
        if (!stopped && seq === checkSeq && !token.cancelled && holder.state().phase === 'downloading') {
          log.error(`DS Bot: update failed: ${error instanceof Error ? error.message : String(error)}`)
          recoverFailedDownload(holder.state())
        }
      } finally {
        if (activeCancel === token) activeCancel = null
        if (activeDownload === promise) activeDownload = null
        if (seq === checkSeq) manualDownload = false
      }
    })()
    activeDownload = promise
  }
  const setAutoUpdate = (enabled) => {
    if (stopped || (installing && rollbackState !== null)) return holder.state()
    const next = Boolean(enabled)
    if (next === auto) return holder.state()
    auto = next
    if (!rollbackPinnedChecking) updater.autoDownload = auto
    syncQuitInstall()
    if (auto) startTimer()
    else {
      stopTimer()
      latest = Promise.resolve(null)
    }
    const current = holder.state()
    if (rollbackState !== null) {
      set(current)
      return holder.state()
    }
    if (!auto) {
      if (current.phase === 'downloading' && !manualDownload) {
        const cancel = activeCancel
        const dl = activeDownload
        activeCancel = null
        activeDownload = null
        cancelBackgroundDownload(cancel, dl)
        if (!restoreReadyUpdate(current)) {
          if (readyDownload.upgrading) readyDownload.disarm()
          set(current.version ? { phase: 'available', version: current.version, canDownload: true } : { phase: 'idle' })
        }
      } else if (current.phase === 'downloaded') {
        setDownloadedState()
      } else {
        set(current)
      }
    } else if (current.phase === 'idle' || current.phase === 'failed') {
      run()
    } else if (current.phase === 'downloaded') {
      setDownloadedState()
    } else {
      set(current)
    }
    return holder.state()
  }
  const clearRollback = ({ resetState = false } = {}) => {
    if (rollbackState === null && pinnedRollbackTarget === null) return
    rollbackState = null
    rollbackFailed = false
    pinnedRollbackTarget = null
    updater.allowDowngrade = false
    if (!rollbackPinnedChecking) updater.autoDownload = auto
    if (activeCancel || activeDownload) {
      const cancel = activeCancel
      const dl = activeDownload
      activeCancel = null
      activeDownload = null
      manualDownload = false
      cancelBackgroundDownload(cancel, dl)
    }
    if (typeof updater.discardRollback === 'function') {
      try { updater.discardRollback() } catch { /* ignore */ }
    }
    syncQuitInstall()
    if (resetState) {
      if (!restoreReadyUpdate()) set({ phase: 'idle' })
    }
  }
  const setChannel = (nextChannel) => {
    const normalized = normalizeUpdateChannel(nextChannel)
    if (normalized === null) throw new Error(`DS Bot: update channel must be "stable" or "alpha" (got ${String(nextChannel)})`)
    if (stopped || (installing && rollbackState !== null)) return holder.state()
    if (normalized === activeChannel) return holder.state()
    activeChannel = normalized
    pendingNotes = ''
    rollbackFailed = false
    clearRollback({ resetState: false })
    if (activeCancel || activeDownload) {
      const cancel = activeCancel
      const dl = activeDownload
      activeCancel = null
      activeDownload = null
      manualDownload = false
      cancelBackgroundDownload(cancel, dl)
    }
    applyChannel(activeChannel)
    const currentState = holder.state()
    const heldVersion = readyDownload.version ?? (currentState.phase === 'downloaded' ? currentState.version : null)
    if (typeof heldVersion === 'string' && !isCandidateEligible(heldVersion, activeChannel)) {
      readyDownload.disarm()
      asked = undefined
      if (currentState.phase === 'downloaded') set({ phase: 'idle' })
    } else if (readyDownload.upgrading && !readyDownload.hasEligible()) {
      // On non-staging updaters, starting the newer download already replaced the prior
      // pending cache on disk; do not pretend the earlier version is still downloaded.
      readyDownload.disarm()
      asked = undefined
    } else if (readyDownload.hasEligible()) {
      // Keep an already-downloaded eligible update visible while checking the new channel
      // in the background for a strictly newer release (including restoring a staged macOS
      // bundle or an intact non-staging payload when no newer download was started).
      readyDownload.finishUpgrade()
      setDownloadedState()
    } else {
      asked = undefined
    }
    if (!installing) run({ waitInFlight: true })
    return holder.state()
  }
  const listVersions = async ({ fresh = false, locale: explicitLocale } = {}) => {
    if (stopped) return { supported: false, canInstall: false, versions: [] }
    const resolvedLocale = resolveNotesLocale(explicitLocale ?? locale)
    if (typeof updater.listVersions === 'function') {
      return await updater.listVersions({ fresh, locale: resolvedLocale })
    }
    if (typeof uninstallChannelProvider.listVersions === 'function') {
      return await uninstallChannelProvider.listVersions({ fresh, locale: resolvedLocale })
    }
    return { supported: false, canInstall: false, versions: [] }
  }
  const rollback = (targetVersion) => {
    const cleanTarget = cleanReleaseVersion(targetVersion)
    if (!cleanTarget || !isRollbackEligible(cleanTarget, currentVersion)) {
      throw new Error(`DS Bot: rollback target must be older than ${currentVersion}`)
    }
    if (stopped || installing) return holder.state()
    const seq = ++checkSeq
    if (activeCancel || activeDownload) {
      const cancel = activeCancel
      const dl = activeDownload
      activeCancel = null
      activeDownload = null
      manualDownload = false
      cancelBackgroundDownload(cancel, dl)
    }
    if (hasStaging()) {
      // Staging updaters (macOS) preserve the prior forward bundle until the rollback
      // bundle finishes verification; keep readyDownload recoverable on cancel/failure.
      if (readyDownload.hasEligible()) readyDownload.beginUpgrade()
    } else {
      readyDownload.disarm()
    }
    if (typeof updater.discardRollback === 'function') {
      try { updater.discardRollback() } catch { /* ignore */ }
    }
    const resolvedTag = typeof uninstallChannelProvider.resolveTag === 'function'
      ? (uninstallChannelProvider.resolveTag(cleanTarget) ?? `v${cleanTarget}`)
      : `v${cleanTarget}`
    rollbackFailed = false
    rollbackState = { status: 'downloading', version: cleanTarget, tag: resolvedTag, seq }
    updater.autoInstallOnAppQuit = false
    const token = createCancellationToken()
    activeCancel = token
    manualDownload = true
    set({ phase: 'downloading', version: cleanTarget, action: 'rollback', percent: 0, received: 0, total: 0 })

    const promise = (async () => {
      try {
        while (cancelling !== null) {
          const pendingCancel = cancelling
          const settledCancel = await waitBounded(pendingCancel, inFlightWaitMs)
          if (stopped || seq !== checkSeq || token.cancelled || rollbackState === null) return
          if (!settledCancel && cancelling === pendingCancel) {
            throw new Error('Timed out waiting for previous update download to cancel')
          }
        }
        if (stopped || seq !== checkSeq || token.cancelled || rollbackState === null) return

        // Wait for any in-flight forward check (and any cancellation it triggers) before
        // starting a rollback download on either macOS or electron-updater.
        let timedOutCheck = null
        while (checks.shouldWait(true)) {
          const pendingCheck = checks.current()
          const settledCheck = await waitBounded(pendingCheck.promise, inFlightWaitMs)
          if (stopped || seq !== checkSeq || token.cancelled || rollbackState === null) return
          if (!settledCheck && checks.current() === pendingCheck) {
            timedOutCheck = checks.markTimedOut(pendingCheck)
            break
          }
        }
        while (cancelling !== null) {
          const pendingCancel = cancelling
          const settledCancel = await waitBounded(pendingCancel, inFlightWaitMs)
          if (stopped || seq !== checkSeq || token.cancelled || rollbackState === null) return
          if (!settledCancel && cancelling === pendingCancel) {
            throw new Error('Timed out waiting for previous update download to cancel')
          }
        }
        if (stopped || seq !== checkSeq || token.cancelled || rollbackState === null) return

        if (typeof updater.downloadRollback === 'function') {
          rollbackState = { ...rollbackState, started: true }
          await updater.downloadRollback(cleanTarget, token)
          return
        }

        const entry = checks.start(seq, activeChannel)
        let result
        rollbackPinnedChecking = true
        pinnedRollbackTarget = { version: cleanTarget, tag: resolvedTag }
        updater.autoDownload = false
        updater.autoInstallOnAppQuit = false
        updater.allowDowngrade = true
        try {
          let rawCheck
          try {
            rawCheck = updater.checkForUpdates()
          } catch (error) {
            checks.restore(entry, timedOutCheck)
            throw error
          }
          const reused = checks.lookupTimedOut(rawCheck)
          if (reused !== null) {
            checks.restore(entry, reused)
            throw new Error('Timed out waiting for previous update check to finish')
          }
          const checkPromise = checks.track(entry, rawCheck, (staleResult) => {
            if (staleResult?.cancellationToken || staleResult?.downloadPromise) {
              cancelBackgroundDownload(staleResult?.cancellationToken, staleResult?.downloadPromise)
            }
          })
          result = await checkPromise
        } finally {
          rollbackPinnedChecking = false
          pinnedRollbackTarget = null
          updater.allowDowngrade = false
          updater.autoDownload = auto
          syncQuitInstall()
        }
        if (stopped || seq !== checkSeq || token.cancelled || rollbackState === null) return
        if (result?.isUpdateAvailable !== true || !isSameVersion(result?.updateInfo?.version, cleanTarget)) {
          throw new Error(`Version ${cleanTarget} is not available for rollback`)
        }
        updater.autoInstallOnAppQuit = false
        await updater.downloadUpdate(token)
      } catch (error) {
        if (!stopped && seq === checkSeq && !token.cancelled && rollbackState !== null && rollbackState.status === 'downloading') {
          rollbackState = null
          pinnedRollbackTarget = null
          updater.allowDowngrade = false
          updater.autoDownload = auto
          if (readyDownload.hasEligible()) readyDownload.finishUpgrade()
          rollbackFailed = true
          syncQuitInstall()
          log.error(`DS Bot: rollback to ${cleanTarget} failed: ${error instanceof Error ? error.message : String(error)}`)
          set({ phase: 'failed', action: 'rollback', version: cleanTarget })
        }
      } finally {
        if (activeCancel === token) activeCancel = null
        if (activeDownload === promise) activeDownload = null
        if (seq === checkSeq) manualDownload = false
      }
    })()
    activeDownload = promise
    return holder.state()
  }
  const cancelRollback = () => {
    if (stopped || installing) return holder.state()
    if (rollbackState === null) return holder.state()
    checkSeq += 1
    clearRollback({ resetState: true })
    return holder.state()
  }
  const disarmQuitInstall = () => {
    quitInstallDisarmed = true
    updater.autoInstallOnAppQuit = false
    if (!stopped && holder.state().phase === 'downloaded' && rollbackState === null) setDownloadedState()
  }
  if (auto) {
    run()
    startTimer()
  }
  return {
    stop,
    latest: () => latest,
    install,
    download,
    state: holder.state,
    subscribe: holder.subscribe,
    check,
    setAutoUpdate,
    setChannel,
    disarmQuitInstall,
    listVersions,
    rollback,
    cancelRollback,
    isInstallingRollback: () => installing && rollbackState !== null,
  }
}
