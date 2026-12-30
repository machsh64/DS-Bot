// Channel-aware provider resolver for electron-updater (Windows NSIS & Linux AppImage).
//
// electron-updater's built-in GitHubProvider and GenericProvider have two gaps when
// tracking the Alpha channel alongside Stable releases:
// 1. GitHubProvider reads only the 10-entry releases.atom feed and stops at the first
//    matching entry in publication order instead of picking the highest SemVer release.
//    When a stable release and an alpha release publish out of order (or a newer alpha
//    lacks a platform's yml asset), alpha users can miss a newer stable release or fail
//    with 404. On the stable channel, releases.atom can also return an alpha entry's
//    release notes when >10 prereleases push the latest stable out of the Atom window.
// 2. GenericProvider only fetches `<channel>.yml` (e.g. `alpha.yml`), ignoring a newer
//    `latest.yml` on the same generic feed when the user is on the Alpha channel.
//
// Wrapping the resolved provider's `getLatestVersion()` preserves electron-updater's
// native Electron HTTP/proxy stack (`provider.httpRequest`), differential blockmap
// downloads, SHA-512 verification, and NSIS/AppImage installation unmodified.

import { load as parseYaml } from 'js-yaml'
import {
  cleanReleaseVersion,
  defaultUpdateChannel,
  isEligibleUpdate,
  isMinimumSystemVersionSatisfied,
  isNewer,
  isRollbackEligible,
  normalizeUpdateChannel,
  parseVersion,
  summarizeReleaseNotes,
} from './updates.mjs'

const SAFE_TAG_RE = /^[A-Za-z0-9._+-]+$/u
const SAFE_CHANNEL_RE = /^[a-z][0-9a-z-]*$/iu
const ATOM_TAG_HREF_RE = /\/releases\/tag\/([^"'\s<>/?#]+)/u
const GENERIC_RETRY_ATTEMPTS = 3
const DEFAULT_GENERIC_RETRY_DELAY_MS = 1000

const XML_ENTITIES = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
}

function decodeXmlEntities(text) {
  return String(text ?? '').replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/giu, (match, hex, dec, named) => {
    if (named) return XML_ENTITIES[named.toLowerCase()] ?? match
    const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10)
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
      ? String.fromCodePoint(cp)
      : match
  })
}

/** Decode XML text content while preserving literal `<![CDATA[...]]>` segments intact. */
function decodeXmlText(raw) {
  const text = String(raw ?? '')
  if (!text.includes('<![CDATA[')) return decodeXmlEntities(text)
  let out = ''
  let lastIndex = 0
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/gu
  let match
  while ((match = cdataRe.exec(text)) !== null) {
    if (match.index > lastIndex) out += decodeXmlEntities(text.slice(lastIndex, match.index))
    out += match[1]
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) out += decodeXmlEntities(text.slice(lastIndex))
  return out
}

function isSafeTag(tag) {
  return typeof tag === 'string' && tag.length > 0 && !tag.includes('..') && SAFE_TAG_RE.test(tag)
}

function cleanTagVersion(tag) {
  return typeof tag === 'string' ? tag.trim().replace(/^v/u, '') : ''
}

function isSameVersion(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === null || right === null) return false
  return !isNewer(a, b) && !isNewer(b, a)
}

function compareVersionDesc(a, b) {
  if (isNewer(a, b)) return -1
  if (isNewer(b, a)) return 1
  return 0
}

function isNotFoundError(error) {
  return error?.statusCode === 404
    || error?.status === 404
    || error?.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'
}

function ensureBaseUrl(url) {
  const base = url instanceof URL ? new URL(url.href) : new URL(String(url))
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  return base
}

function buildUrlFromBase(pathname, baseUrl, addNoCacheQuery = false) {
  const base = ensureBaseUrl(baseUrl)
  const result = new URL(pathname, base)
  if (base.search && base.search.length > 0) {
    result.search = base.search
  } else if (addNoCacheQuery) {
    result.search = `noCache=${Date.now().toString(32)}`
  }
  return result
}

function defaultYmlName(provider) {
  return `${provider.getDefaultChannelName()}.yml`
}

function customYmlName(provider, channelName) {
  return `${provider.getCustomChannelName(channelName)}.yml`
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Return the ordered channel yml filenames to inspect for a release version.
 * Prereleases (e.g. `0.4.13-alpha.3`) prefer their prerelease manifest (`alpha[-linux].yml`)
 * with fallback to the default manifest (`latest[-linux].yml`); stable releases only use
 * the default manifest.
 */
export function candidateYmlNamesForVersion(provider, version) {
  const defaultFile = defaultYmlName(provider)
  const pre = parseVersion(version)?.pre
  if (pre !== null && pre !== undefined && SAFE_CHANNEL_RE.test(pre[0] ?? '')) {
    const customFile = customYmlName(provider, pre[0].toLowerCase())
    return customFile === defaultFile ? [defaultFile] : [customFile, defaultFile]
  }
  return [defaultFile]
}

function extractEntryTagHref(block) {
  const linkRe = /<link\b([^>]*)\/?>/giu
  let fallbackHref = null
  let match
  while ((match = linkRe.exec(block)) !== null) {
    const attrs = match[1]
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/iu.exec(attrs)
    if (!hrefMatch) continue
    const href = decodeXmlEntities(hrefMatch[1] ?? hrefMatch[2] ?? '')
    const tagMatch = ATOM_TAG_HREF_RE.exec(href)
    if (!tagMatch) continue
    const relMatch = /\brel\s*=\s*(?:"([^"]+)"|'([^']+)')/iu.exec(attrs)
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? '').trim().toLowerCase()
    if (rel === 'alternate') return tagMatch[1]
    if (fallbackHref === null) fallbackHref = tagMatch[1]
  }
  return fallbackHref
}

/** Parse a GitHub `releases.atom` XML document into `{ tag, version, title, notes }[]`. */
export function parseGitHubAtomEntries(xml) {
  if (typeof xml !== 'string' || xml.trim() === '') return []
  const entries = []
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/giu
  let match
  while ((match = entryRe.exec(xml)) !== null) {
    const block = match[1]
    const rawTag = extractEntryTagHref(block)
    if (!rawTag) continue
    let tag
    try { tag = decodeURIComponent(rawTag) } catch { continue }
    if (!isSafeTag(tag)) continue
    const version = cleanTagVersion(tag)
    if (parseVersion(version) === null) continue
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(block)
    const contentMatch = /<content\b[^>]*>([\s\S]*?)<\/content>/iu.exec(block)
    const title = titleMatch ? decodeXmlText(titleMatch[1]).trim() : tag
    const rawNotes = contentMatch ? decodeXmlText(contentMatch[1]).trim() : ''
    const notes = rawNotes === 'No content.' ? '' : rawNotes
    entries.push({ tag, version, title, notes })
  }
  return entries
}

function normalizeUpdateInfoFiles(parsed, channelFile, channelFileUrl) {
  if (parsed.files != null) {
    if (!Array.isArray(parsed.files)) {
      throw new Error(`Update info ${channelFile} (${channelFileUrl}) has invalid files field`)
    }
    if (parsed.files.length > 0) {
      for (const fileInfo of parsed.files) {
        if (fileInfo === null || typeof fileInfo !== 'object' || Array.isArray(fileInfo)) {
          throw new Error(`Update info ${channelFile} (${channelFileUrl}) contains invalid file entry`)
        }
        const fileUrl = typeof fileInfo.url === 'string' && fileInfo.url.trim() !== ''
          ? fileInfo.url.trim()
          : (typeof fileInfo.path === 'string' && fileInfo.path.trim() !== '' ? fileInfo.path.trim() : '')
        const hasChecksum = (typeof fileInfo.sha512 === 'string' && fileInfo.sha512.trim() !== '')
          || (typeof fileInfo.sha2 === 'string' && fileInfo.sha2.trim() !== '')
        if (fileUrl === '' || !hasChecksum) {
          throw new Error(`Update info ${channelFile} (${channelFileUrl}) has file entry missing url or checksum`)
        }
        if (fileInfo.url !== fileUrl) {
          fileInfo.url = fileUrl
        }
      }
      return
    }
  }

  const legacyUrl = typeof parsed.path === 'string' && parsed.path.trim() !== ''
    ? parsed.path.trim()
    : (typeof parsed.url === 'string' && parsed.url.trim() !== '' ? parsed.url.trim() : '')
  const sha512 = typeof parsed.sha512 === 'string' && parsed.sha512.trim() !== '' ? parsed.sha512.trim() : undefined
  const sha2 = typeof parsed.sha2 === 'string' && parsed.sha2.trim() !== '' ? parsed.sha2.trim() : undefined
  if (legacyUrl === '' || (sha512 === undefined && sha2 === undefined)) {
    throw new Error(`Update info ${channelFile} (${channelFileUrl}) is missing downloadable files with checksum`)
  }
  const fileEntry = { url: legacyUrl }
  if (sha512 !== undefined) fileEntry.sha512 = sha512
  if (sha2 !== undefined) fileEntry.sha2 = sha2
  if (typeof parsed.size === 'number' && Number.isFinite(parsed.size) && parsed.size >= 0) fileEntry.size = parsed.size
  if (typeof parsed.blockMapSize === 'number' && Number.isFinite(parsed.blockMapSize) && parsed.blockMapSize >= 0) fileEntry.blockMapSize = parsed.blockMapSize
  if (typeof parsed.isAdminRightsRequired === 'boolean') fileEntry.isAdminRightsRequired = parsed.isAdminRightsRequired
  parsed.files = [fileEntry]
  if (parsed.path == null) parsed.path = legacyUrl
}

export function parseYamlUpdateInfo(rawData, channelFile, channelFileUrl) {
  if (typeof rawData !== 'string' || rawData.trim() === '') {
    throw new Error(`Cannot parse empty update info from ${channelFile} (${channelFileUrl})`)
  }
  const parsed = parseYaml(rawData)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid update info from ${channelFile} (${channelFileUrl})`)
  }
  if (typeof parsed.version !== 'string' || parseVersion(parsed.version) === null) {
    throw new Error(`Update info ${channelFile} (${channelFileUrl}) has invalid version: ${String(parsed.version)}`)
  }
  normalizeUpdateInfoFiles(parsed, channelFile, channelFileUrl)
  return parsed
}

function resolveNativeAvailabilityCheck(updater, explicitCheck) {
  if (typeof explicitCheck === 'function') return explicitCheck
  if (!updater || typeof updater !== 'object') return null
  if (typeof updater.__dsbRawIsUpdateAvailable === 'function') {
    return updater.__dsbRawIsUpdateAvailable
  }
  if (!updater.__dsbEligibilityWrapped && typeof updater.isUpdateAvailable === 'function') {
    return updater.isUpdateAvailable.bind(updater)
  }
  return null
}

async function isCandidateNativelyAvailable(provider, info, isNativeUpdateAvailable) {
  if (!isMinimumSystemVersionSatisfied(info)) return false
  const updater = provider?.updater
  const nativeCheck = resolveNativeAvailabilityCheck(updater, isNativeUpdateAvailable)
  if (nativeCheck !== null) {
    return Boolean(await Promise.resolve(nativeCheck(info)))
  }
  if (!updater || typeof updater !== 'object') return true
  if (typeof updater.isUpdateSupported === 'function') {
    if (!(await Promise.resolve(updater.isUpdateSupported(info)))) return false
  } else if (typeof updater.checkIfUpdateSupported === 'function') {
    const sanitized = info && typeof info === 'object' && 'minimumSystemVersion' in info
      ? { ...info, minimumSystemVersion: undefined }
      : info
    if (!(await Promise.resolve(updater.checkIfUpdateSupported(sanitized)))) return false
  }
  const rolloutFn = typeof updater.isUserWithinRollout === 'function'
    ? updater.isUserWithinRollout.bind(updater)
    : typeof updater.isStagingMatch === 'function'
      ? updater.isStagingMatch.bind(updater)
      : null
  if (rolloutFn !== null && !(await Promise.resolve(rolloutFn(info)))) {
    return false
  }
  return true
}

function noUpdateInfo(currentVersion, fallbackTag) {
  const version = cleanTagVersion(currentVersion) || '0.0.0'
  return {
    tag: fallbackTag ?? `v${version}`,
    version,
    files: [],
  }
}

function isGitHubProvider(provider) {
  return provider?.options?.provider === 'github'
    && typeof provider.getBaseDownloadPath === 'function'
    && typeof provider.httpRequest === 'function'
    && typeof provider.getDefaultChannelName === 'function'
    && typeof provider.getCustomChannelName === 'function'
    && provider.baseUrl instanceof URL
}

function isGenericProvider(provider) {
  return provider?.configuration?.provider === 'generic'
    && typeof provider.httpRequest === 'function'
    && typeof provider.getDefaultChannelName === 'function'
    && typeof provider.getCustomChannelName === 'function'
    && provider.baseUrl instanceof URL
}

function githubApiReleasesPath(provider) {
  const raw = `/repos/${provider.options.owner}/${provider.options.repo}/releases`
  return typeof provider.computeGithubBasePath === 'function'
    ? provider.computeGithubBasePath(raw)
    : raw
}

/**
 * Compute the GitHub REST API URL for `provider`.
 * Note: electron-updater's BaseGitHubProvider computes `baseApiUrl` via `githubUrl(options, "api.github.com")`,
 * which uses `options.host` verbatim when set — so an explicit `host: "github.com"` produces
 * `https://github.com/` instead of `https://api.github.com/`. Normalize that host back to `api.github.com`.
 */
export function githubApiUrl(provider, pathnameWithQuery) {
  let base = provider.baseApiUrl instanceof URL ? new URL(provider.baseApiUrl.href) : new URL('https://api.github.com/')
  if (base.hostname === 'github.com') {
    base = new URL(`${base.protocol}//api.github.com/`)
  }
  return new URL(pathnameWithQuery, ensureBaseUrl(base))
}

async function fetchGitHubYml(provider, tag, ymlName) {
  const relPath = provider.getBaseDownloadPath(String(tag), ymlName)
  const url = buildUrlFromBase(relPath, provider.baseUrl)
  const raw = await provider.httpRequest(url)
  const parsed = parseYamlUpdateInfo(raw, ymlName, url.href)
  // Always keep our validated release tag authoritative even if the YAML contains a `tag` key.
  return {
    ...parsed,
    tag: String(tag),
  }
}

async function fetchGitHubLatestTagJson(provider) {
  if (typeof provider.getLatestTagName === 'function') {
    const tag = await provider.getLatestTagName()
    return typeof tag === 'string' ? tag.trim() : null
  }
  const url = buildUrlFromBase(`${provider.basePath}/latest`, provider.baseUrl)
  const raw = await provider.httpRequest(url, { accept: 'application/json' })
  if (!raw) return null
  const info = JSON.parse(raw)
  return typeof info?.tag_name === 'string' ? info.tag_name.trim() : null
}

async function fetchGitHubReleasesFromApi(provider, { currentVersion, channel }) {
  const apiPath = githubApiReleasesPath(provider)
  const url = githubApiUrl(provider, `${apiPath}?per_page=100`)
  const headers = {
    accept: 'application/vnd.github+json',
    'User-Agent': `DS-Bot/${cleanTagVersion(currentVersion) || '0.0.0'}`,
  }
  const raw = await provider.httpRequest(url, headers)
  const releases = JSON.parse(raw)
  if (!Array.isArray(releases)) {
    throw new Error('GitHub releases API response is not an array')
  }

  const allowPrerelease = channel === 'alpha'
  const byTag = new Map()
  let sawCurrentStable = false
  const parseReleaseCandidate = (release) => {
    if (release === null || typeof release !== 'object' || release.draft === true) return null
    const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
    if (!isSafeTag(tag)) return null
    const version = cleanTagVersion(tag)
    const parsedVer = parseVersion(version)
    if (parsedVer === null) return null
    const assets = Array.isArray(release.assets) ? release.assets : []
    const assetNames = new Set(assets.map(entry => entry?.name).filter(name => typeof name === 'string'))
    const ymlNames = candidateYmlNamesForVersion(provider, version).filter(name => assetNames.has(name))
    if (ymlNames.length === 0) return null
    const isStable = release.prerelease !== true && parsedVer.pre === null
    if (isStable && isSameVersion(version, currentVersion)) sawCurrentStable = true
    if (release.prerelease === true && !allowPrerelease) return null
    if (!isEligibleUpdate(version, currentVersion, channel)) return null
    return {
      tag,
      version,
      isStable,
      ymlNames,
      releaseName: typeof release.name === 'string' && release.name.trim() !== '' ? release.name.trim() : tag,
      releaseNotes: typeof release.body === 'string' ? release.body : '',
    }
  }

  for (const release of releases) {
    const candidate = parseReleaseCandidate(release)
    if (candidate && !byTag.has(candidate.tag)) byTag.set(candidate.tag, candidate)
  }

  const fetchLatestCandidate = async () => {
    try {
      const latestUrl = githubApiUrl(provider, `${apiPath}/latest`)
      const latestRaw = await provider.httpRequest(latestUrl, headers)
      return parseReleaseCandidate(JSON.parse(latestRaw))
    } catch (error) {
      if (isNotFoundError(error)) return null
      throw error
    }
  }

  return {
    candidates: [...byTag.values()].sort((a, b) => compareVersionDesc(a.version, b.version)),
    fullPage: releases.length >= 100,
    sawCurrentStable,
    seenTags: new Set(byTag.keys()),
    fetchLatestCandidate,
  }
}

async function resolveSingleCandidate(provider, candidate, { currentVersion, channel, log, isNativeUpdateAvailable }) {
  for (const ymlName of candidate.ymlNames) {
    try {
      const info = await fetchGitHubYml(provider, candidate.tag, ymlName)
      const parsedVer = cleanTagVersion(info.version)
      if (parsedVer !== candidate.version) {
        log?.error?.(`DS Bot: skipping ${candidate.tag} (${ymlName}): manifest version ${info.version} does not match tag`)
        continue
      }
      if (!isEligibleUpdate(parsedVer, currentVersion, channel)) continue
      if (!(await isCandidateNativelyAvailable(provider, info, isNativeUpdateAvailable))) return null
      if (info.releaseName == null && candidate.releaseName) info.releaseName = candidate.releaseName
      if (info.releaseNotes == null && candidate.releaseNotes) info.releaseNotes = candidate.releaseNotes
      return info
    } catch (error) {
      // Only skip when the manifest is genuinely absent (404). Transient 5xx, network
      // failures, or corrupted YAML must fail the check instead of silently installing
      // an older runner-up release.
      if (isNotFoundError(error)) continue
      throw error
    }
  }
  return null
}

async function resolveCandidates(provider, candidates, options) {
  for (const candidate of candidates) {
    const info = await resolveSingleCandidate(provider, candidate, options)
    if (info !== null) return info
  }
  return noUpdateInfo(options.currentVersion)
}

async function resolveCandidatesWithLatestFallback(provider, listing, { currentVersion, channel, log, isNativeUpdateAvailable, excludeTag = null }) {
  const options = { currentVersion, channel, log, isNativeUpdateAvailable }
  const queue = excludeTag
    ? listing.candidates.filter(candidate => candidate.tag !== excludeTag)
    : [...listing.candidates]
  const seen = new Set(listing.seenTags)
  let latestFetched = !listing.fullPage || listing.sawCurrentStable

  const mergeLatestIntoQueue = async () => {
    if (latestFetched) return
    latestFetched = true
    const latestCandidate = await listing.fetchLatestCandidate()
    if (!latestCandidate || latestCandidate.tag === excludeTag || seen.has(latestCandidate.tag)) return
    seen.add(latestCandidate.tag)
    queue.push(latestCandidate)
    queue.sort((a, b) => compareVersionDesc(a.version, b.version))
  }

  // On a full 100-item page without an available current stable, if the top page-1 candidate
  // is not a true stable release (e.g. 100 alphas or a prerelease-flagged tag), merge
  // /releases/latest BEFORE resolving any lower manifest so a higher off-page stable wins
  // even when a lower alpha has malformed YAML or returns 503.
  if (!latestFetched && !queue[0]?.isStable) {
    await mergeLatestIntoQueue()
  }

  while (queue.length > 0) {
    const candidate = queue.shift()
    const info = await resolveSingleCandidate(provider, candidate, options)
    if (info !== null) return info
    // Candidate was skipped (404 / version mismatch / stagingPercentage / minimumSystemVersion).
    // Before descending to lower-version candidates, ensure /releases/latest has been merged.
    if (!latestFetched) await mergeLatestIntoQueue()
  }

  if (!latestFetched) {
    await mergeLatestIntoQueue()
    if (queue.length > 0) return await resolveCandidates(provider, queue, options)
  }
  return noUpdateInfo(currentVersion)
}

async function fetchAtomEntriesSafe(provider) {
  try {
    const atomUrl = buildUrlFromBase(`${provider.basePath}.atom`, provider.baseUrl)
    const xml = await provider.httpRequest(atomUrl, {
      accept: 'application/xml, application/atom+xml, text/xml, */*',
    })
    if (typeof xml !== 'string' || !/<feed\b/iu.test(xml)) return null
    return parseGitHubAtomEntries(xml)
  } catch {
    return null
  }
}

async function resolveGitHubAlphaFallback(provider, { currentVersion, log, apiError, isNativeUpdateAvailable }) {
  const [atomEntries, latestTag] = await Promise.all([
    fetchAtomEntriesSafe(provider),
    fetchGitHubLatestTagJson(provider).catch(() => null),
  ])
  if (atomEntries === null && !latestTag) throw apiError

  const byTag = new Map()
  for (const entry of atomEntries ?? []) {
    if (!isEligibleUpdate(entry.version, currentVersion, 'alpha')) continue
    if (!byTag.has(entry.tag)) {
      byTag.set(entry.tag, {
        tag: entry.tag,
        version: entry.version,
        ymlNames: candidateYmlNamesForVersion(provider, entry.version),
        releaseName: entry.title,
        releaseNotes: entry.notes,
      })
    }
  }
  if (latestTag && isSafeTag(latestTag) && !byTag.has(latestTag)) {
    const version = cleanTagVersion(latestTag)
    if (isEligibleUpdate(version, currentVersion, 'alpha')) {
      byTag.set(latestTag, {
        tag: latestTag,
        version,
        ymlNames: candidateYmlNamesForVersion(provider, version),
        releaseName: latestTag,
        releaseNotes: '',
      })
    }
  }

  const sorted = [...byTag.values()].sort((a, b) => compareVersionDesc(a.version, b.version))
  // If both the Releases API and releases.atom failed, /releases/latest alone cannot see
  // prereleases. Only succeed if /releases/latest actually resolves to an eligible stable
  // update; otherwise surface the original API error instead of reporting up-to-date.
  if (atomEntries === null && sorted.length === 0) throw apiError
  const resolved = await resolveCandidates(provider, sorted, {
    currentVersion,
    channel: 'alpha',
    log,
    isNativeUpdateAvailable,
  })
  if (atomEntries === null && !isEligibleUpdate(resolved?.version, currentVersion, 'alpha')) {
    throw apiError
  }
  return resolved
}

async function fetchReleaseNotesForStableTag(provider, tag, currentVersion) {
  // Check releases.atom only for an exact tag match; never fall back to the first Atom entry,
  // because when >10 prereleases follow a stable release, entry[0] belongs to an alpha build.
  const atomEntries = await fetchAtomEntriesSafe(provider)
  const exact = atomEntries?.find(entry => entry.tag === tag)
  if (exact) {
    return { releaseName: exact.title, releaseNotes: exact.notes }
  }
  try {
    const apiPath = githubApiReleasesPath(provider)
    const tagUrl = githubApiUrl(provider, `${apiPath}/tags/${encodeURIComponent(tag)}`)
    const raw = await provider.httpRequest(tagUrl, {
      accept: 'application/vnd.github+json',
      'User-Agent': `DS-Bot/${cleanTagVersion(currentVersion) || '0.0.0'}`,
    })
    const release = JSON.parse(raw)
    if (release && typeof release === 'object') {
      return {
        releaseName: typeof release.name === 'string' && release.name.trim() !== '' ? release.name.trim() : tag,
        releaseNotes: typeof release.body === 'string' ? release.body : '',
      }
    }
  } catch {
    // Release notes are optional; never fail an eligible update check over them.
  }
  return { releaseName: tag, releaseNotes: '' }
}

async function resolveGitHubLatestVersion(provider, { currentVersion, channel, log, isNativeUpdateAvailable }) {
  if (channel === 'alpha') {
    let listing
    try {
      listing = await fetchGitHubReleasesFromApi(provider, { currentVersion, channel: 'alpha' })
    } catch (apiError) {
      return await resolveGitHubAlphaFallback(provider, { currentVersion, log, apiError, isNativeUpdateAvailable })
    }
    return await resolveCandidatesWithLatestFallback(provider, listing, {
      currentVersion,
      channel: 'alpha',
      log,
      isNativeUpdateAvailable,
    })
  }

  // Stable channel: prefer the lightweight /releases/latest JSON redirect (no GitHub API quota).
  let tag = null
  let latestTagError = null
  let latestTagRejectedByNativeCheck = false
  try {
    tag = await fetchGitHubLatestTagJson(provider)
  } catch (error) {
    latestTagError = error
  }

  if (tag && isSafeTag(tag)) {
    const version = cleanTagVersion(tag)
    const parsedTag = parseVersion(version)
    if (parsedTag !== null && parsedTag.pre === null) {
      if (!isEligibleUpdate(version, currentVersion, 'stable')) {
        return noUpdateInfo(currentVersion, tag)
      }
      const ymlName = defaultYmlName(provider)
      try {
        const info = await fetchGitHubYml(provider, tag, ymlName)
        const parsedVer = cleanTagVersion(info.version)
        if (parsedVer === version && isEligibleUpdate(parsedVer, currentVersion, 'stable')) {
          if (await isCandidateNativelyAvailable(provider, info, isNativeUpdateAvailable)) {
            if (info.releaseName == null || info.releaseNotes == null) {
              const meta = await fetchReleaseNotesForStableTag(provider, tag, currentVersion)
              if (info.releaseName == null && meta.releaseName) info.releaseName = meta.releaseName
              if (info.releaseNotes == null && meta.releaseNotes) info.releaseNotes = meta.releaseNotes
            }
            return info
          }
          latestTagRejectedByNativeCheck = true
        } else {
          log?.error?.(`DS Bot: skipping ${tag} (${ymlName}): manifest version ${info.version} does not match tag`)
        }
      } catch (ymlError) {
        // Non-404 errors (5xx, network errors, invalid YAML) must surface immediately
        // instead of silently downgrading to an older stable release via API fallback.
        if (!isNotFoundError(ymlError)) throw ymlError
      }
    }
  }

  let listing
  try {
    listing = await fetchGitHubReleasesFromApi(provider, { currentVersion, channel: 'stable' })
  } catch (apiError) {
    throw latestTagError ?? apiError
  }
  return await resolveCandidatesWithLatestFallback(provider, listing, {
    currentVersion,
    channel: 'stable',
    log,
    isNativeUpdateAvailable,
    excludeTag: latestTagRejectedByNativeCheck && tag ? tag : null,
  })
}

async function requestGenericYmlWithRetry(provider, channelUrl, retryDelayMs) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await provider.httpRequest(channelUrl)
    } catch (error) {
      if (error?.code === 'ECONNREFUSED' && attempt < GENERIC_RETRY_ATTEMPTS) {
        if (retryDelayMs > 0 && attempt > 0) await sleep(retryDelayMs * attempt)
        continue
      }
      throw error
    }
  }
}

async function resolveGenericLatestVersion(provider, { currentVersion, channel, retryDelayMs, isNativeUpdateAvailable }) {
  const defaultFile = defaultYmlName(provider)
  const files = channel === 'alpha'
    ? [...new Set([customYmlName(provider, 'alpha'), defaultFile])]
    : [defaultFile]
  const addNoCache = Boolean(provider.updater?.isAddNoCacheQuery)

  const infos = []
  let last404Error = null

  for (const channelFile of files) {
    const channelUrl = buildUrlFromBase(channelFile, provider.baseUrl, addNoCache)
    try {
      const raw = await requestGenericYmlWithRetry(provider, channelUrl, retryDelayMs)
      infos.push(parseYamlUpdateInfo(raw, channelFile, channelUrl.href))
    } catch (error) {
      // Only tolerate missing manifest files (404, e.g. a mirror that only hosts latest.yml).
      // Any server error (5xx), connection failure, or malformed YAML must fail the check
      // instead of silently falling back to a potentially older channel manifest.
      if (!isNotFoundError(error)) throw error
      last404Error = error
    }
  }

  if (infos.length === 0) {
    throw last404Error ?? new Error(`Cannot find update info (${files.join(', ')})`)
  }

  const eligible = infos
    .filter(info => isEligibleUpdate(info.version, currentVersion, channel))
    .sort((a, b) => compareVersionDesc(a.version, b.version))
  for (const info of eligible) {
    if (await isCandidateNativelyAvailable(provider, info, isNativeUpdateAvailable)) {
      return info
    }
  }

  return noUpdateInfo(currentVersion)
}

const ROLLBACK_CACHE_TTL_MS = 10 * 60_000
const MIN_STABLE_ROLLBACK_ENTRIES = 3

function isHttpsUrl(value) {
  if (typeof value !== 'string') return false
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

async function isPinnedUpdateSupported(provider, info) {
  if (!isMinimumSystemVersionSatisfied(info)) return false
  const updater = provider?.updater
  if (!updater || typeof updater !== 'object') return true
  if (typeof updater.isUpdateSupported === 'function') {
    if (!(await Promise.resolve(updater.isUpdateSupported(info)))) return false
  } else if (typeof updater.checkIfUpdateSupported === 'function') {
    const sanitized = info && typeof info === 'object' && 'minimumSystemVersion' in info
      ? { ...info, minimumSystemVersion: undefined }
      : info
    if (!(await Promise.resolve(updater.checkIfUpdateSupported(sanitized)))) return false
  }
  return true
}

/**
 * Resolve an explicitly pinned historical GitHub release tag for user-initiated rollback.
 * Strict tag/manifest version verification prevents cross-version substitution.
 */
export async function resolveGitHubPinnedVersion(provider, pinnedTarget, { currentVersion, log }) {
  const targetVersion = cleanReleaseVersion(pinnedTarget?.version)
  const tag = typeof pinnedTarget?.tag === 'string' && isSafeTag(pinnedTarget.tag.trim())
    ? pinnedTarget.tag.trim()
    : (targetVersion ? `v${targetVersion}` : '')
  if (!targetVersion || !isSafeTag(tag) || !isRollbackEligible(targetVersion, currentVersion)) {
    throw new Error(`Invalid rollback target: ${String(pinnedTarget?.version ?? '')}`)
  }
  const ymlNames = candidateYmlNamesForVersion(provider, targetVersion)
  let last404 = null
  for (const ymlName of ymlNames) {
    try {
      const info = await fetchGitHubYml(provider, tag, ymlName)
      const parsedVer = cleanTagVersion(info.version)
      if (!isSameVersion(parsedVer, targetVersion)) {
        log?.error?.(`DS Bot: skipping ${tag} (${ymlName}): manifest version ${info.version} does not match ${targetVersion}`)
        continue
      }
      if (!(await isPinnedUpdateSupported(provider, info))) {
        throw new Error(`Version ${targetVersion} is not supported on this OS version`)
      }
      return info
    } catch (error) {
      if (isNotFoundError(error)) {
        last404 = error
        continue
      }
      throw error
    }
  }
  throw last404 ?? new Error(`Cannot find release manifest for ${targetVersion}`)
}

/**
 * List historical GitHub releases eligible for user-initiated rollback on this platform.
 */
export async function listGitHubRollbackVersions(provider, { currentVersion, locale }) {
  if (!isGitHubProvider(provider)) {
    return { supported: false, canInstall: false, versions: [], tags: new Map() }
  }
  const apiPath = githubApiReleasesPath(provider)
  const headers = {
    accept: 'application/vnd.github+json',
    'User-Agent': `DS-Bot/${cleanTagVersion(currentVersion) || '0.0.0'}`,
  }
  const raw = await provider.httpRequest(githubApiUrl(provider, `${apiPath}?per_page=100`), headers)
  const page1 = JSON.parse(raw)
  if (!Array.isArray(page1)) {
    throw new Error('GitHub releases API response is not an array')
  }

  const combined = [...page1]
  if (page1.length >= 100) {
    let stableOlderCount = 0
    for (const release of page1) {
      if (release === null || typeof release !== 'object' || release.draft === true) continue
      const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
      if (!isSafeTag(tag)) continue
      const ver = cleanReleaseVersion(tag)
      if (!ver || release.prerelease === true || parseVersion(ver)?.pre !== null) continue
      if (!isRollbackEligible(ver, currentVersion)) continue
      const assets = Array.isArray(release.assets) ? release.assets : []
      const assetNames = new Set(assets.map(entry => entry?.name).filter(name => typeof name === 'string'))
      if (candidateYmlNamesForVersion(provider, ver).some(name => assetNames.has(name))) {
        stableOlderCount += 1
      }
    }
    if (stableOlderCount < MIN_STABLE_ROLLBACK_ENTRIES) {
      const extras = await Promise.allSettled([
        provider.httpRequest(githubApiUrl(provider, `${apiPath}/latest`), headers).then(text => JSON.parse(text)),
        provider.httpRequest(githubApiUrl(provider, `${apiPath}?per_page=100&page=2`), headers).then(text => JSON.parse(text)),
      ])
      const latestItem = extras[0].status === 'fulfilled' ? extras[0].value : null
      if (latestItem && typeof latestItem === 'object' && !Array.isArray(latestItem)) {
        combined.push(latestItem)
      }
      const page2 = extras[1].status === 'fulfilled' ? extras[1].value : null
      if (Array.isArray(page2)) combined.push(...page2)
    }
  }

  const byVersion = new Map()
  const tags = new Map()
  for (const release of combined) {
    if (release === null || typeof release !== 'object' || release.draft === true) continue
    const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
    if (!isSafeTag(tag)) continue
    const version = cleanTagVersion(tag)
    if (!isRollbackEligible(version, currentVersion)) continue
    const assets = Array.isArray(release.assets) ? release.assets : []
    const assetNames = new Set(assets.map(entry => entry?.name).filter(name => typeof name === 'string'))
    const ymlNames = candidateYmlNamesForVersion(provider, version).filter(name => assetNames.has(name))
    if (ymlNames.length === 0) continue
    if (byVersion.has(version)) continue
    const summary = summarizeReleaseNotes(release.body, { maxItems: 1, maxChars: 140, locale })
    tags.set(version, tag)
    byVersion.set(version, {
      version,
      tag,
      prerelease: release.prerelease === true || parseVersion(version)?.pre !== null,
      publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
      page: isHttpsUrl(release.html_url) ? release.html_url : null,
      ...(summary ? { summary } : {}),
      canInstall: true,
    })
  }

  const versions = [...byVersion.values()].sort((a, b) => compareVersionDesc(a.version, b.version))
  return { supported: true, canInstall: true, versions, tags }
}

/**
 * Patch an electron-updater provider instance in place so `getLatestVersion()` evaluates
 * SemVer across Alpha and Stable releases consistently with DS Bot's channel policy.
 */
export function patchElectronUpdaterProvider(provider, {
  currentVersion,
  getChannel,
  getPinnedTarget = null,
  isNativeUpdateAvailable = null,
  log = console,
  retryDelayMs = DEFAULT_GENERIC_RETRY_DELAY_MS,
}) {
  if (!provider || provider.__dsbChannelPatched) return null
  if (typeof provider.getLatestVersion !== 'function') return null

  const hadOwn = Object.hasOwn(provider, 'getLatestVersion')
  const origGetLatestVersion = provider.getLatestVersion
  const nativeCheck = resolveNativeAvailabilityCheck(provider.updater, isNativeUpdateAvailable)

  const resolveCurrentVersion = () => {
    if (typeof currentVersion === 'string' && currentVersion.trim() !== '') return currentVersion
    const cv = provider.updater?.currentVersion
    if (typeof cv === 'string' && cv.trim() !== '') return cv
    if (typeof cv?.raw === 'string' && cv.raw.trim() !== '') return cv.raw
    if (typeof cv?.version === 'string' && cv.version.trim() !== '') return cv.version
    return ''
  }
  const resolveChannel = () => normalizeUpdateChannel(getChannel?.()) ?? defaultUpdateChannel(resolveCurrentVersion())

  if (isGitHubProvider(provider)) {
    provider.getLatestVersion = () => {
      const pinned = typeof getPinnedTarget === 'function' ? getPinnedTarget() : null
      if (pinned !== null && pinned !== undefined) {
        return resolveGitHubPinnedVersion(provider, pinned, {
          currentVersion: resolveCurrentVersion(),
          log,
        })
      }
      return resolveGitHubLatestVersion(provider, {
        currentVersion: resolveCurrentVersion(),
        channel: resolveChannel(),
        log,
        isNativeUpdateAvailable: nativeCheck,
      })
    }
  } else if (isGenericProvider(provider)) {
    provider.getLatestVersion = () => {
      const pinned = typeof getPinnedTarget === 'function' ? getPinnedTarget() : null
      if (pinned !== null && pinned !== undefined) {
        return Promise.reject(new Error('Targeted version rollback is not supported for generic update feeds'))
      }
      return resolveGenericLatestVersion(provider, {
        currentVersion: resolveCurrentVersion(),
        channel: resolveChannel(),
        retryDelayMs,
        isNativeUpdateAvailable: nativeCheck,
      })
    }
  } else {
    return null
  }

  provider.__dsbChannelPatched = true
  return () => {
    if (hadOwn) provider.getLatestVersion = origGetLatestVersion
    else delete provider.getLatestVersion
    delete provider.__dsbChannelPatched
  }
}

const activeProviderInstalls = new WeakMap()

/**
 * Install the channel-aware provider wrapper onto a real electron-updater AppUpdater.
 * No-ops on custom updaters (e.g. mac-updater) or test doubles that do not expose
 * `getUpdateInfoAndProvider` + `setFeedURL`.
 *
 * Returns a cleanup callback that restores the original methods (with `.listVersions` and
 * `.resolveTag` attached for version rollback discovery).
 */
export function installChannelAwareProvider(updater, {
  currentVersion,
  getChannel,
  getPinnedTarget = null,
  isNativeUpdateAvailable = null,
  log = console,
  retryDelayMs = DEFAULT_GENERIC_RETRY_DELAY_MS,
}) {
  if (
    !updater
    || typeof updater.getUpdateInfoAndProvider !== 'function'
    || typeof updater.setFeedURL !== 'function'
    || updater.__dsbChannelProviderWrapped
    || activeProviderInstalls.has(updater)
  ) {
    const noop = () => {}
    noop.listVersions = async () => ({ supported: false, canInstall: false, versions: [] })
    noop.resolveTag = () => null
    return noop
  }

  const hadOwn = Object.hasOwn(updater, 'getUpdateInfoAndProvider')
  const origGetUpdateInfoAndProvider = updater.getUpdateInfoAndProvider
  const boundOrig = origGetUpdateInfoAndProvider.bind(updater)
  const nativeCheck = resolveNativeAvailabilityCheck(updater, isNativeUpdateAvailable)
  const patchedClients = new Map()
  const installToken = Symbol('dsbChannelProviderInstall')
  let pendingConfigInit = null
  let disposed = false
  const emptyRollbackCache = () => ({
    at: 0,
    client: null,
    providerKey: '',
    locale: '',
    supported: false,
    canInstall: false,
    versions: [],
    tags: new Map(),
  })
  const providerCacheKey = (client) => {
    const opts = client?.options && typeof client.options === 'object' ? client.options : {}
    return [
      opts.provider ?? '',
      opts.owner ?? '',
      opts.repo ?? '',
      opts.protocol ?? '',
      opts.host ?? '',
      opts.port ?? '',
      client?.baseUrl?.href ?? '',
    ].join('|')
  }
  let rollbackCache = emptyRollbackCache()
  let rollbackInFlight = null
  let rollbackListGen = 0
  const isActive = () => !disposed && activeProviderInstalls.get(updater) === installToken

  const ensureClient = async () => {
    await updater.app?.whenReady?.()
    if (!isActive()) return null
    if (updater.clientPromise == null && updater.configOnDisk?.value != null) {
      if (pendingConfigInit === null) {
        pendingConfigInit = Promise.resolve(updater.configOnDisk.value)
          .then((cfg) => {
            if (isActive() && updater.clientPromise == null && cfg != null) {
              updater.setFeedURL(cfg)
            }
          })
          .finally(() => { pendingConfigInit = null })
      }
      await pendingConfigInit
      if (!isActive()) return null
    }
    if (updater.clientPromise == null) return null
    return await updater.clientPromise
  }

  const wrappedGetUpdateInfoAndProvider = async () => {
    const callCurrentOrOrig = () => (
      typeof updater.getUpdateInfoAndProvider === 'function'
      && updater.getUpdateInfoAndProvider !== wrappedGetUpdateInfoAndProvider
        ? updater.getUpdateInfoAndProvider()
        : boundOrig()
    )

    const client = await ensureClient()
    if (!isActive()) return callCurrentOrOrig()
    if (client && !client.__dsbChannelPatched) {
      const unpatch = patchElectronUpdaterProvider(client, {
        currentVersion,
        getChannel,
        getPinnedTarget,
        isNativeUpdateAvailable: nativeCheck,
        log,
        retryDelayMs,
      })
      if (unpatch !== null) {
        // Prune any previous client unpatcher if setFeedURL replaced the provider.
        let replaced = false
        for (const [prevClient, prevUnpatch] of patchedClients) {
          if (prevClient !== client) {
            try { prevUnpatch() } catch { /* ignore */ }
            patchedClients.delete(prevClient)
            replaced = true
          }
        }
        if (replaced) {
          rollbackListGen += 1
          rollbackCache = emptyRollbackCache()
          rollbackInFlight = null
        }
        patchedClients.set(client, unpatch)
      }
    }
    if (!isActive()) return callCurrentOrOrig()
    return boundOrig()
  }

  updater.getUpdateInfoAndProvider = wrappedGetUpdateInfoAndProvider
  updater.__dsbChannelProviderWrapped = true
  activeProviderInstalls.set(updater, installToken)

  const cleanup = () => {
    if (disposed) return
    disposed = true
    if (activeProviderInstalls.get(updater) === installToken) {
      activeProviderInstalls.delete(updater)
      if (hadOwn) updater.getUpdateInfoAndProvider = origGetUpdateInfoAndProvider
      else delete updater.getUpdateInfoAndProvider
      delete updater.__dsbChannelProviderWrapped
    }
    for (const unpatch of patchedClients.values()) {
      try { unpatch() } catch { /* ignore */ }
    }
    patchedClients.clear()
    rollbackListGen += 1
    rollbackCache = emptyRollbackCache()
    rollbackInFlight = null
  }

  cleanup.listVersions = async ({ fresh = false, locale } = {}) => {
    if (!isActive()) return { supported: false, canInstall: false, versions: [] }
    const localeKey = typeof locale === 'string' ? locale : ''
    const client = await ensureClient()
    if (!isActive() || !client || !isGitHubProvider(client)) {
      rollbackListGen += 1
      rollbackCache = emptyRollbackCache()
      return { supported: false, canInstall: false, versions: [] }
    }
    const key = providerCacheKey(client)
    const cacheMatches = rollbackCache.at > 0
      && rollbackCache.client === client
      && rollbackCache.providerKey === key
      && rollbackCache.locale === localeKey
      && Date.now() - rollbackCache.at < ROLLBACK_CACHE_TTL_MS
    if (!fresh && cacheMatches) {
      return { supported: rollbackCache.supported, canInstall: rollbackCache.canInstall, versions: rollbackCache.versions }
    }
    if (!fresh
      && rollbackInFlight !== null
      && rollbackInFlight.client === client
      && rollbackInFlight.providerKey === key
      && rollbackInFlight.locale === localeKey) {
      return rollbackInFlight.promise
    }
    const gen = ++rollbackListGen
    const entry = { client, providerKey: key, locale: localeKey, promise: null }
    const task = (async () => {
      const cv = typeof currentVersion === 'string' && currentVersion.trim() !== ''
        ? currentVersion
        : (typeof updater.currentVersion === 'string'
          ? updater.currentVersion
          : (updater.currentVersion?.raw ?? updater.currentVersion?.version ?? ''))
      const res = await listGitHubRollbackVersions(client, { currentVersion: cv, locale })
      if (isActive() && gen === rollbackListGen) {
        rollbackCache = {
          at: Date.now(),
          client,
          providerKey: key,
          locale: localeKey,
          supported: res.supported,
          canInstall: res.canInstall,
          versions: res.versions,
          tags: res.tags,
        }
      }
      return { supported: res.supported, canInstall: res.canInstall, versions: res.versions }
    })().finally(() => {
      if (rollbackInFlight === entry) rollbackInFlight = null
    })
    entry.promise = task
    rollbackInFlight = entry
    return task
  }

  cleanup.resolveTag = (version) => {
    const clean = cleanReleaseVersion(version)
    return clean ? (rollbackCache.tags.get(clean) ?? null) : null
  }

  return cleanup
}
