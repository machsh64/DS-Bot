// Windows, macOS (in a writable .app bundle) and a Linux AppImage download and install updates;
// read-only/translocated macOS installs and Linux debs ask before opening the release page.
// main.mjs asks the questions, in the dialog.update.* copy of start/text.mjs.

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

function cleanNoteLine(raw) {
  let text = String(raw ?? '').trim()
  if (text === '') return ''
  text = text.replace(/\[([^\]]+)\]\((?:[^()\\]|\\.)*\)/gu, '$1')
  text = text.replace(/\*\*([^*]+)\*\*/gu, '$1')
  text = text.replace(/__([^_]+)__/gu, '$1')
  text = text.replace(/`([^`]+)`/gu, '$1')
  while (/\s*\((?:[^()]*?(?:#\d+|@\w+|reverts?\b)[^()]*)\)\s*$/iu.test(text)) {
    text = text.replace(/\s*\((?:[^()]*?(?:#\d+|@\w+|reverts?\b)[^()]*)\)\s*$/iu, '')
  }
  return text.replace(/\s+/gu, ' ').replace(/[;,\s]+$/u, '').trim()
}

/**
 * Extract a short plain-text highlight summary from GitHub release body Markdown or
 * electron-updater `releaseNotes` (string or `{ version, note }[]`), stripping the
 * `<!-- downloads -->` block, download tables, HTML tags, and PR/issue citations.
 */
export function summarizeReleaseNotes(raw, { maxItems = 4, maxChars = 280 } = {}) {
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
  const protectedText = text.replace(/`([^`\n]+)`/gu, (_, code) => {
    const idx = codeSpans.length
    codeSpans.push(code)
    return `\uE000${idx}\uE001`
  })
  if (/<[a-z][\s\S]*>/iu.test(protectedText)) {
    text = protectedText
      .replace(/<\s*table\b[^>]*>[\s\S]*?<\s*\/\s*table\s*>/giu, '\n')
      .replace(/<\s*details\b[^>]*>[\s\S]*?<\s*\/\s*details\s*>/giu, '\n')
      .replace(/<\s*h([1-6])\b[^>]*>/giu, (_, level) => `\n${'#'.repeat(Number(level))} `)
      .replace(/<\s*br\s*\/?>/giu, '\n')
      .replace(/<\s*\/(?:li|p|div|h[1-6]|tr)\s*>/giu, '\n')
      .replace(/<\s*li\b[^>]*>/giu, '- ')
      .replace(/<[^>]+>/gu, ' ')
    text = decodeEntities(text)
    text = text.replace(/\uE000(\d+)\uE001/gu, (_, idx) => `\`${codeSpans[Number(idx)] ?? ''}\``)
  }

  const bullets = []
  const prose = []
  let inDownloads = false
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '') continue
    const heading = /^#{1,6}\s+(.+)$/u.exec(trimmed)
    if (heading !== null) {
      inDownloads = /^download\b|\u4e0b\u8f7d/iu.test(heading[1].trim())
      continue
    }
    if (inDownloads || trimmed.startsWith('|') || /^[-*_]{3,}$/u.test(trimmed)) continue
    const bullet = /^(?:[-*•])\s+(.+)$/u.exec(trimmed)
    if (bullet !== null) {
      const cleaned = cleanNoteLine(bullet[1])
      if (cleaned !== '' && !bullets.includes(cleaned)) bullets.push(cleaned)
    } else {
      const cleaned = cleanNoteLine(trimmed)
      if (cleaned !== '' && !prose.includes(cleaned)) prose.push(cleaned)
    }
  }

  const chosen = (bullets.length > 0 ? bullets : prose).slice(0, maxItems)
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

function isHttpsPage(page) {
  if (typeof page !== 'string') return false
  try {
    return new URL(page).protocol === 'https:'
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
export function watchReleases({ current, arch, fetch = globalThis.fetch, ask, open, feed = RELEASES_URL, log = console, asset, autoUpdate = true, channel }) {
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
          const notes = summarizeReleaseNotes(release.body)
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
  if (auto) {
    run({ manual: false })
    startTimer()
  }
  return { stop: stopTimer, latest: () => latest, state: holder.state, subscribe: holder.subscribe, check, setAutoUpdate, setChannel }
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

export function watchUpdates({ updater, current, beforeInstall, onInstallAborted, ask, feed, log = console, autoUpdate = true, channel, createCancellationToken = defaultCancellationToken, inFlightWaitMs = DEFAULT_IN_FLIGHT_WAIT_MS }) {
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
  let checkSeq = 0
  const hasStaging = () => typeof updater.getStagedVersion === 'function'
  const applyQuitInstall = (disarmed) => {
    updater.autoInstallOnAppQuit = auto && !disarmed
  }
  const isCandidateEligible = (version, targetChannel = activeChannel) => {
    if (typeof version !== 'string' || version === '') return currentVersion === ''
    if (currentVersion !== '') return isEligibleUpdate(version, currentVersion, targetChannel)
    const parsed = parseVersion(version)
    if (parsed === null) return false
    return targetChannel === 'alpha' || parsed.pre === null
  }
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
  const isQuitInstallDisarmed = () => readyDownload.disarmed || (!hasStaging() && readyDownload.version !== null && !readyDownload.intact)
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
    const currentState = holder.state()
    const version = readyDownload.version ?? currentState.version
    const notes = readyDownload.version !== null
      ? readyDownload.notes
      : (typeof currentState.notes === 'string' ? currentState.notes : '')
    set({
      phase: 'downloaded',
      version,
      autoInstall: auto && autoInstallReady && !readyDownload.disarmed,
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
    hadOwnIsUpdateAvailable = Object.prototype.hasOwnProperty.call(updater, 'isUpdateAvailable')
    const rawIsUpdateAvailable = updater.isUpdateAvailable
    const boundIsUpdateAvailable = rawIsUpdateAvailable.bind(updater)
    nativeIsUpdateAvailable = boundIsUpdateAvailable
    updater.__dsbRawIsUpdateAvailable = boundIsUpdateAvailable
    updater.isUpdateAvailable = async (updateInfo) => {
      if (stopped || installing || checks.isStaleEvent()) return false
      const version = updateInfo?.version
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
    if (stopped || readyDownload.disarmed) return false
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
    try {
      await beforeInstall()
    } finally {
      installing = false
    }
    if (!canInstallNow()) {
      if (!stopped) onInstallAborted?.()
      return false
    }
    updater.quitAndInstall(true, true)
    return true
  }
  let asked
  let pendingNotes = ''
  const onCheckingForUpdate = () => {
    if (stopped || installing || checks.isStaleEvent()) return
    const currentState = holder.state()
    if (currentState.phase === 'downloaded' && readyDownload.hasEligible()) return
    if (currentState.phase === 'checking' && currentState.autoUpdate === auto && currentState.channel === activeChannel) return
    set({ phase: 'checking' })
  }
  const onUpdateNotAvailable = () => {
    if (stopped || installing || checks.isStaleEvent()) return
    checks.markEventSettled()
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
    const version = info?.version
    if (!isCandidateEligible(version, activeChannel)) return
    checks.markEventSettled()
    const currentState = holder.state()
    const hadReadyUpdate = readyDownload.hasEligible()
    if (hadReadyUpdate && !readyDownload.isStrictlyNewer(version)) {
      if (currentState.phase === 'checking') setDownloadedState()
      return
    }
    const notes = summarizeReleaseNotes(info?.releaseNotes)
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
    if (stopped || installing || cancelling !== null || checks.isStaleEvent()) return
    const currentState = holder.state()
    const percent = Math.floor(Number(progress?.percent))
    if (currentState.phase !== 'downloading' || !Number.isFinite(percent) || percent === currentState.percent) return
    set({ ...currentState, percent, received: Math.round(Number(progress.transferred) / MB) || 0, total: Math.round(Number(progress.total) / MB) || 0 })
  }
  const onUpdateDownloaded = (info) => {
    if (stopped || installing) return
    const version = info?.version
    const notes = summarizeReleaseNotes(info?.releaseNotes) || pendingNotes
    const nextVersion = typeof version === 'string' && version !== '' ? version : null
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
    readyDownload.markDownloaded(nextVersion, notes)
    // electron-updater adds its quit handler at most once per process, and only when
    // autoInstallOnAppQuit is true at download time; once registered, the quit handler stays
    // armed and reads autoInstallOnAppQuit dynamically at quit.
    autoInstallReady = autoInstallReady || updater.autoInstallOnAppQuit === true
    log.info(`DS Bot: update ${version} downloaded`)
    set({ phase: 'downloaded', version, autoInstall: auto && autoInstallReady, ...(notes ? { notes } : {}) })
    if (!auto || ask === undefined || asked === version) return
    asked = version
    void (notes ? ask(version, { notes }) : ask(version)).then(now => (now ? install() : undefined))
      .catch((error) => { log.error(`DS Bot: update ${version} not installed: ${error instanceof Error ? error.message : String(error)}`) })
  }
  // A downloaded update stays ready: a later failed check does not hide it.
  const onError = (error) => {
    if (stopped || installing || cancelling !== null || checks.isStaleEvent()) return
    checks.markEventSettled()
    activeCancel = null
    activeDownload = null
    manualDownload = false
    log.error(`DS Bot: update failed: ${error instanceof Error ? error.message : String(error)}`)
    recoverFailedDownload(holder.state())
  }
  const onUpdateCancelled = () => {
    if (stopped || installing || cancelling !== null || checks.isStaleEvent()) return
    checks.markEventSettled()
    activeCancel = null
    activeDownload = null
    manualDownload = false
    recoverFailedDownload(holder.state())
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
    const next = Boolean(enabled)
    if (next === auto) return holder.state()
    auto = next
    updater.autoDownload = auto
    syncQuitInstall()
    if (auto) startTimer()
    else {
      stopTimer()
      latest = Promise.resolve(null)
    }
    const current = holder.state()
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
  const setChannel = (nextChannel) => {
    const normalized = normalizeUpdateChannel(nextChannel)
    if (normalized === null) throw new Error(`DS Bot: update channel must be "stable" or "alpha" (got ${String(nextChannel)})`)
    if (normalized === activeChannel) return holder.state()
    activeChannel = normalized
    pendingNotes = ''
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
  if (auto) {
    run()
    startTimer()
  }
  return { stop, latest: () => latest, install, download, state: holder.state, subscribe: holder.subscribe, check, setAutoUpdate, setChannel }
}
