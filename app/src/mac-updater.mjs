// macOS in-place self-updater for ad-hoc signed builds.
// Squirrel.Mac (used by electron-updater on darwin) rejects ad-hoc signed bundles because their
// CDHash changes on every build. This module implements the same updater contract that
// watchUpdates() expects: it downloads the matching macOS zip from GitHub Releases over HTTPS,
// verifies its SHA-256 against SHA256SUMS.txt, extracts with macOS ditto (preserving symlinks,
// permissions and without adding quarantine), validates Info.plist and codesign --verify --deep,
// and hands the kernel-atomic bundle swap + optional relaunch to a detached /bin/sh helper once
// the app process exits.
import { execFile as defaultExecFile, spawn as defaultSpawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { accessSync, constants, createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import {
  cleanReleaseVersion,
  compareVersionDesc,
  defaultUpdateChannel,
  fetchGitHubReleasesPages,
  isEligibleUpdate,
  isNewer,
  isRollbackEligible,
  LATEST_RELEASE_API_URL,
  normalizeUpdateChannel,
  parseVersion,
  RELEASES_URL,
  summarizeReleaseNotes,
} from './updates.mjs'

const DEFAULT_BUNDLE_ID = 'io.github.fei2411.dsbot'
const SUMS_ASSET = 'SHA256SUMS.txt'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const ROLLBACK_CACHE_TTL_MS = 10 * 60_000

// Detached helper script: waits for the Electron process to exit, stages the verified new bundle
// beside the target on the same filesystem, atomically exchanges it with NSFileManager's
// replaceItemAtURL (backed by RENAME_SWAP, leaving zero window where the app is missing),
// relaunches before deleting the old backup so startup is not blocked, and recovers cleanly if
// staging or replacement fails.
// All paths are passed as positional parameters ($1..$6), never interpolated into shell source.
export const MAC_SWAP_SCRIPT = [
  'set -eu',
  'PARENT_PID="$1"',
  'TARGET_APP="$2"',
  'STAGED_APP="$3"',
  'RELAUNCH="$4"',
  'STAGE_ROOT="$5"',
  'LOG_FILE="$6"',
  'mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true',
  'exec >>"$LOG_FILE" 2>&1',
  'echo "[$(date -u \'+%Y-%m-%dT%H:%M:%SZ\')] mac-updater: waiting for pid $PARENT_PID to exit"',
  'relaunch_app() {',
  '  if [ "$RELAUNCH" != "1" ]; then return 0; fi',
  '  r=0',
  '  while [ "$r" -lt 5 ]; do',
  '    if /usr/bin/open -n "$TARGET_APP" 2>/dev/null || /usr/bin/open "$TARGET_APP" 2>/dev/null; then',
  '      return 0',
  '    fi',
  '    sleep 0.5',
  '    r=$((r + 1))',
  '  done',
  '  echo "mac-updater: failed to relaunch $TARGET_APP"',
  '}',
  'i=0',
  'while kill -0 "$PARENT_PID" 2>/dev/null; do',
  '  if [ "$i" -ge 300 ]; then',
  '    echo "mac-updater: timed out waiting for pid $PARENT_PID"',
  '    exit 1',
  '  fi',
  '  sleep 0.1',
  '  i=$((i + 1))',
  'done',
  'if [ ! -d "$STAGED_APP" ]; then',
  '  echo "mac-updater: staged app missing: $STAGED_APP"',
  '  relaunch_app',
  '  exit 1',
  'fi',
  'if [ ! -d "$TARGET_APP" ]; then',
  '  echo "mac-updater: target app missing: $TARGET_APP"',
  '  exit 1',
  'fi',
  'PARENT_DIR="$(dirname "$TARGET_APP")"',
  'APP_NAME="$(basename "$TARGET_APP")"',
  'NEW_TMP="$PARENT_DIR/.${APP_NAME}.new.$$"',
  'OLD_BAK="$PARENT_DIR/.${APP_NAME}.old.$$"',
  'rm -rf "$NEW_TMP" "$OLD_BAK"',
  'STAGED_DEV="$(stat -f %d "$STAGED_APP")"',
  'TARGET_DEV="$(stat -f %d "$PARENT_DIR")"',
  'if [ "$STAGED_DEV" = "$TARGET_DEV" ]; then',
  '  if ! mv "$STAGED_APP" "$NEW_TMP"; then',
  '    echo "mac-updater: failed to move staged app beside target"',
  '    rm -rf "$NEW_TMP" || true',
  '    relaunch_app',
  '    exit 1',
  '  fi',
  'else',
  '  if ! /usr/bin/ditto --noqtn "$STAGED_APP" "$NEW_TMP"; then',
  '    echo "mac-updater: failed to copy staged app beside target"',
  '    rm -rf "$NEW_TMP" || true',
  '    relaunch_app',
  '    exit 1',
  '  fi',
  'fi',
  'trap "" HUP INT TERM',
  'if ! /usr/bin/osascript -l JavaScript -e \'ObjC.import("Foundation"); function run(argv) { var fm = $.NSFileManager.defaultManager; var err = Ref(); var ok = fm.replaceItemAtURLWithItemAtURLBackupItemNameOptionsResultingItemURLError($.NSURL.fileURLWithPath(argv[0]), $.NSURL.fileURLWithPath(argv[1]), argv[2], 2, null, err); if (!ok) throw new Error(err[0] ? ObjC.unwrap(err[0].localizedDescription) : "replaceItemAtURL failed"); return "OK"; }\' "$TARGET_APP" "$NEW_TMP" "$(basename "$OLD_BAK")"; then',
  '  echo "mac-updater: atomic replaceItemAtURL failed"',
  '  if [ "$STAGED_DEV" = "$TARGET_DEV" ] && [ ! -e "$STAGED_APP" ] && [ -d "$NEW_TMP" ]; then',
  '    mv "$NEW_TMP" "$STAGED_APP" 2>/dev/null || rm -rf "$NEW_TMP" || true',
  '  else',
  '    rm -rf "$NEW_TMP" || true',
  '  fi',
  '  relaunch_app',
  '  exit 1',
  'fi',
  'touch "$TARGET_APP" || true',
  'echo "mac-updater: swapped $TARGET_APP atomically"',
  'relaunch_app',
  'rm -rf "$OLD_BAK" "$STAGE_ROOT" || true',
].join('\n')

/**
 * Determine whether `execPath` is inside a writable, non-translocated macOS `.app` bundle
 * that can be atomically replaced in place. Uses POSIX path semantics on every OS.
 */
export function resolveMacAppBundle(execPath, { access = accessSync } = {}) {
  if (typeof execPath !== 'string' || !execPath.startsWith('/')) {
    return { eligible: false, reason: 'not-bundle' }
  }
  const normalized = posix.resolve(execPath)
  const macosDir = posix.dirname(normalized)
  const contentsDir = posix.dirname(macosDir)
  const appPath = posix.dirname(contentsDir)
  const appName = posix.basename(appPath)
  if (posix.basename(macosDir) !== 'MacOS' || posix.basename(contentsDir) !== 'Contents'
    || !appName.endsWith('.app') || appName.length <= 4) {
    return { eligible: false, reason: 'not-bundle' }
  }
  if (appPath.includes('/AppTranslocation/')) {
    return { eligible: false, appPath, reason: 'translocated' }
  }
  try {
    access(appPath, constants.W_OK)
    access(posix.dirname(appPath), constants.W_OK)
  } catch {
    return { eligible: false, appPath, reason: 'not-writable' }
  }
  return { eligible: true, appPath }
}

/** Parse a `SHA256SUMS.txt` file into a map of filename -> lowercase 64-char hex digest. */
export function parseSha256Sums(text) {
  const result = new Map()
  if (typeof text !== 'string') return result
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line)
    if (match === null) continue
    result.set(match[2].trim(), match[1].toLowerCase())
  }
  return result
}

function isLoopbackHttp(url) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

function isAllowedFeedUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:' || parsed.protocol === 'data:') return true
    return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

function isHttpsPageUrl(url) {
  if (typeof url !== 'string') return false
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

function isAllowedAssetUrl(url, allowLocalHttp) {
  if (typeof url !== 'string' || url.trim() === '') return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:') return true
    if (allowLocalHttp && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) return true
    return false
  } catch {
    return false
  }
}

function isSafeSingleName(name) {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..'
    && !name.includes('/') && !name.includes('\\') && !name.includes('\0')
}

function execFileAsync(execFileImpl, file, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFileImpl(file, args, options, (error, stdout, stderr) => {
      if (error) {
        const detail = typeof stderr === 'string' && stderr.trim() !== '' ? `: ${stderr.trim()}` : ''
        const wrapped = new Error(`${file} failed${detail}`)
        wrapped.cause = error
        if (error.name === 'AbortError' || error.code === 'ABORT_ERR') wrapped.name = 'AbortError'
        rejectPromise(wrapped)
        return
      }
      resolvePromise({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

function makeCancelledError() {
  const error = new Error('Update download cancelled')
  error.name = 'AbortError'
  return error
}

function isCancelledError(error, token) {
  return Boolean(token?.cancelled || token?.signal?.aborted
    || error?.name === 'AbortError' || error?.code === 'ABORT_ERR')
}

function safeRm(target) {
  try { rmSync(target, { recursive: true, force: true }) } catch { /* ignore cleanup failure */ }
}

function pruneStaleStaging(stagingRoot, keepName) {
  let entries
  try { entries = readdirSync(stagingRoot) } catch { return }
  for (const name of entries) {
    if (name === keepName) continue
    safeRm(join(stagingRoot, name))
  }
}

async function streamToFileWithSha256(response, destPath, { signal, onProgress }) {
  const total = Number(response.headers?.get?.('content-length')) || 0
  const hash = createHash('sha256')
  const out = createWriteStream(destPath)
  let transferred = 0
  let failed = false
  let streamError = null
  out.on('error', (err) => { streamError = err })

  const closeStream = () => new Promise((done, fail) => {
    if (streamError) { fail(streamError); return }
    const onError = (err) => { fail(err) }
    out.once('error', onError)
    out.end(() => {
      out.off('error', onError)
      if (streamError) fail(streamError)
      else done()
    })
  })

  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader()
      try {
        for (;;) {
          if (streamError) throw streamError
          if (signal?.aborted) throw makeCancelledError()
          const { done, value } = await reader.read()
          if (done) break
          if (streamError) throw streamError
          if (signal?.aborted) throw makeCancelledError()
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          hash.update(chunk)
          transferred += chunk.length
          if (!out.write(chunk)) {
            await new Promise((doneWrite, failWrite) => {
              if (streamError) { failWrite(streamError); return }
              const onDrain = () => { out.off('error', onErr); doneWrite() }
              const onErr = (err) => { out.off('drain', onDrain); failWrite(err) }
              out.once('drain', onDrain)
              out.once('error', onErr)
            })
          }
          const percent = total > 0 ? Math.min(100, (transferred / total) * 100) : 0
          onProgress?.({ percent, transferred, total })
        }
      } finally {
        try { await reader.cancel() } catch { /* ignore */ }
      }
    } else {
      if (signal?.aborted) throw makeCancelledError()
      const data = Buffer.from(await response.arrayBuffer())
      if (streamError) throw streamError
      if (signal?.aborted) throw makeCancelledError()
      hash.update(data)
      transferred = data.length
      out.write(data)
      onProgress?.({ percent: 100, transferred, total: total || transferred })
    }
    await closeStream()
    return hash.digest('hex')
  } catch (error) {
    failed = true
    out.destroy()
    throw error
  } finally {
    if (failed) safeRm(destPath)
  }
}

/**
 * Create a macOS self-updater implementing the EventEmitter contract expected by `watchUpdates`.
 */
export function createMacUpdater({
  current,
  arch,
  appPath,
  expectedBundleId = DEFAULT_BUNDLE_ID,
  stagingRoot,
  logFile,
  fetch = globalThis.fetch,
  execFile = defaultExecFile,
  spawn = defaultSpawn,
  quit,
  onWillQuit,
  onBeforeRollbackSwap,
  onRollbackSwapAborted,
  shouldInstallOnQuit = () => true,
  log = console,
  pid = process.pid,
  access = accessSync,
  stat = statSync,
  channel,
}) {
  const emitter = new EventEmitter()
  let feedUrl = RELEASES_URL
  let activeChannel = normalizeUpdateChannel(channel) ?? defaultUpdateChannel(current)
  let pendingRelease = null
  let staged = null
  let activeDownload = null
  let activeCancel = null
  let activeCheckController = null
  let checkGen = 0
  let quitHookRegistered = false
  let pendingExplicitRelaunch = null
  let installTriggered = false
  let rollbackCache = { at: 0, locale: '', versions: [], releases: new Map() }
  let rollbackListInFlight = null
  let rollbackListGen = 0
  let lastRollbackLocale = ''

  const abortInFlightCheck = () => {
    checkGen += 1
    if (activeCheckController !== null) {
      const controller = activeCheckController
      activeCheckController = null
      controller.abort()
    }
  }

  const allowLocalHttp = () => isLoopbackHttp(feedUrl)

  const isStagedValid = (entry = staged) => {
    if (!entry) return false
    return entry.isRollback === true
      ? isRollbackEligible(entry.version, current)
      : isEligibleUpdate(entry.version, current, activeChannel)
  }

  const discardStagedIfIneligible = () => {
    if (staged && !isStagedValid(staged)) {
      const dir = staged.stageDir
      staged = null
      pendingExplicitRelaunch = null
      safeRm(dir)
    }
  }

  const discardRollback = () => {
    if (staged?.isRollback === true) {
      const dir = staged.stageDir
      staged = null
      pendingExplicitRelaunch = null
      safeRm(dir)
    }
  }

  const spawnSwap = ({ relaunch }) => {
    if (!staged) return false
    const resolvedLog = logFile ?? join(dirname(stagingRoot), 'mac-updater.log')
    const args = [
      '-c',
      MAC_SWAP_SCRIPT,
      'ds-bot-mac-updater',
      String(pid),
      appPath,
      staged.appPath,
      relaunch ? '1' : '0',
      staged.stageDir,
      resolvedLog,
    ]
    const child = spawn('/bin/sh', args, { detached: true, stdio: 'ignore' })
    child.unref?.()
    return true
  }

  const ensureQuitHook = () => {
    if (quitHookRegistered || typeof onWillQuit !== 'function') return
    quitHookRegistered = true
    onWillQuit(() => {
      if (installTriggered || !staged) return
      if (!isStagedValid(staged)) {
        discardStagedIfIneligible()
        return
      }
      if (pendingExplicitRelaunch !== null) {
        if (staged.isRollback === true && typeof onBeforeRollbackSwap === 'function') {
          try {
            onBeforeRollbackSwap(staged.version)
          } catch (error) {
            log.error(`DS Bot: failed to save rollback preferences before swap: ${error instanceof Error ? error.message : String(error)}`)
            pendingExplicitRelaunch = null
            onRollbackSwapAborted?.(error)
            return
          }
        }
        installTriggered = true
        spawnSwap({ relaunch: pendingExplicitRelaunch })
        return
      }
      if (staged.isRollback !== true && updater.autoInstallOnAppQuit === true && shouldInstallOnQuit()) {
        installTriggered = true
        spawnSwap({ relaunch: false })
      }
    })
  }

  const verifyExtractedBundle = async (extractDir, expectedVersion, signal) => {
    const entries = readdirSync(extractDir, { withFileTypes: true })
    const apps = entries.filter(entry => entry.name.endsWith('.app'))
    if (apps.length !== 1 || !apps[0].isDirectory() || apps[0].isSymbolicLink()) {
      throw new Error(`Expected exactly one .app bundle in archive, found ${String(apps.length)}`)
    }
    const stagedApp = join(extractDir, apps[0].name)

    const plistPath = join(stagedApp, 'Contents', 'Info.plist')
    const { stdout } = await execFileAsync(execFile, '/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], { signal })
    let plist
    try { plist = JSON.parse(stdout) } catch { throw new Error('Extracted bundle Info.plist is invalid') }

    if (expectedBundleId && plist?.CFBundleIdentifier !== expectedBundleId) {
      throw new Error(`Unexpected bundle identifier: ${String(plist?.CFBundleIdentifier)}`)
    }
    const bundleVersion = typeof plist?.CFBundleShortVersionString === 'string'
      ? plist.CFBundleShortVersionString.replace(/^v/u, '')
      : ''
    if (bundleVersion !== expectedVersion) {
      throw new Error(`Bundle version ${bundleVersion || '<missing>'} does not match expected ${expectedVersion}`)
    }
    const executable = plist?.CFBundleExecutable
    if (!isSafeSingleName(executable) || posix.basename(executable) !== executable) {
      throw new Error('Extracted bundle has invalid CFBundleExecutable')
    }
    const execTarget = join(stagedApp, 'Contents', 'MacOS', executable)
    try {
      if (!stat(execTarget).isFile()) throw new Error('not a file')
      access(execTarget, constants.X_OK)
    } catch {
      throw new Error(`Extracted executable is missing or not executable: ${executable}`)
    }

    await execFileAsync(execFile, '/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedApp], { signal })
    return stagedApp
  }

  const downloadAndStageRelease = (release, cancellationToken, { isRollback = false } = {}) => {
    if (activeDownload !== null) return activeDownload
    const internalController = new AbortController()
    const abortDownload = () => { internalController.abort() }
    if (cancellationToken?.cancelled || cancellationToken?.signal?.aborted) {
      abortDownload()
    } else {
      cancellationToken?.signal?.addEventListener?.('abort', abortDownload, { once: true })
      cancellationToken?.onCancel?.(abortDownload)
    }
    const signal = internalController.signal
    const stageName = `v${release.version}-${Date.now()}`
    if (!isSafeSingleName(stageName) || !isSafeSingleName(release.assetName)) {
      return Promise.reject(new Error('Unsafe update version or asset name'))
    }
    const stageDir = join(stagingRoot, stageName)
    const cancelRef = { cancel: abortDownload }
    activeCancel = cancelRef

    const run = (async () => {
      try {
        if (signal?.aborted) throw makeCancelledError()
        mkdirSync(stagingRoot, { recursive: true, mode: 0o700 })
        pruneStaleStaging(stagingRoot, staged ? basename(staged.stageDir) : '')
        mkdirSync(stageDir, { recursive: true, mode: 0o700 })

        const localHttp = allowLocalHttp()
        if (!isAllowedAssetUrl(release.sumsUrl, localHttp) || !isAllowedAssetUrl(release.zipUrl, localHttp)) {
          throw new Error('Update asset URL is not HTTPS')
        }

        const headers = { 'user-agent': `DS-Bot/${current}` }
        const sumsResponse = await fetch(release.sumsUrl, { headers, signal })
        if (!sumsResponse.ok) throw new Error(`Failed to download ${SUMS_ASSET}: HTTP ${String(sumsResponse.status)}`)
        if (sumsResponse.url && !isAllowedAssetUrl(sumsResponse.url, localHttp)) {
          throw new Error(`${SUMS_ASSET} redirected to a non-HTTPS URL`)
        }
        const sums = parseSha256Sums(await sumsResponse.text())
        const expectedHash = sums.get(release.assetName)
        if (!expectedHash) throw new Error(`${SUMS_ASSET} does not list ${release.assetName}`)

        const zipResponse = await fetch(release.zipUrl, { headers, signal })
        if (!zipResponse.ok) throw new Error(`Failed to download ${release.assetName}: HTTP ${String(zipResponse.status)}`)
        if (zipResponse.url && !isAllowedAssetUrl(zipResponse.url, localHttp)) {
          throw new Error(`${release.assetName} redirected to a non-HTTPS URL`)
        }

        const partPath = join(stageDir, `${release.assetName}.part`)
        const zipPath = join(stageDir, release.assetName)
        const actualHash = await streamToFileWithSha256(zipResponse, partPath, {
          signal,
          onProgress: (progress) => { emitter.emit('download-progress', progress) },
        })

        const expectedBuf = Buffer.from(expectedHash, 'hex')
        const actualBuf = Buffer.from(actualHash, 'hex')
        if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
          throw new Error(`SHA-256 checksum mismatch for ${release.assetName}`)
        }
        renameSync(partPath, zipPath)

        if (signal?.aborted) throw makeCancelledError()
        const extractDir = join(stageDir, 'extracted')
        mkdirSync(extractDir, { recursive: true, mode: 0o700 })
        await execFileAsync(execFile, '/usr/bin/ditto', ['-x', '-k', '--noqtn', zipPath, extractDir], { signal })
        safeRm(zipPath)

        if (signal?.aborted) throw makeCancelledError()
        const stagedApp = await verifyExtractedBundle(extractDir, release.version, signal)
        const stillAllowed = isRollback
          ? isRollbackEligible(release.version, current)
          : isEligibleUpdate(release.version, current, activeChannel)
        if (signal?.aborted || !stillAllowed) throw makeCancelledError()

        const previousStageDir = staged?.stageDir
        staged = {
          version: release.version,
          appPath: stagedApp,
          stageDir,
          releaseNotes: release.releaseNotes,
          isRollback,
        }
        pendingExplicitRelaunch = null
        if (previousStageDir && previousStageDir !== stageDir) safeRm(previousStageDir)

        const downloadedInfo = {
          version: release.version,
          ...(isRollback ? { isRollback: true } : {}),
          ...(release.releaseNotes ? { releaseNotes: release.releaseNotes } : {}),
        }
        emitter.emit('update-downloaded', downloadedInfo)
        // Register the quit-install hook AFTER emitting update-downloaded so listeners
        // (e.g. watchUpdates clearing a prior rollbackFailed guard) can re-arm autoInstallOnAppQuit first.
        if (!isRollback && updater.autoInstallOnAppQuit === true) ensureQuitHook()
        return [stagedApp]
      } catch (error) {
        safeRm(stageDir)
        if (!isCancelledError(error, cancellationToken) && !signal.aborted) {
          emitter.emit('error', error instanceof Error ? error : new Error(String(error)))
        }
        throw error
      }
    })().finally(() => {
      cancellationToken?.signal?.removeEventListener?.('abort', abortDownload)
      if (activeDownload === run) activeDownload = null
      if (activeCancel === cancelRef) activeCancel = null
    })

    activeDownload = run
    return run
  }

  const downloadUpdate = (cancellationToken) => {
    if (activeDownload !== null) return activeDownload
    if (pendingRelease === null) return Promise.reject(new Error('No pending update to download'))
    return downloadAndStageRelease(pendingRelease, cancellationToken, { isRollback: false })
  }

  const fetchRollbackCatalog = async ({ fresh = false, locale, signal } = {}) => {
    const localeKey = typeof locale === 'string' ? locale : ''
    if (localeKey !== '') lastRollbackLocale = localeKey
    if (!fresh && rollbackCache.at > 0 && (rollbackCache.locale ?? '') === localeKey
      && Date.now() - rollbackCache.at < ROLLBACK_CACHE_TTL_MS) {
      return { supported: true, canInstall: true, versions: rollbackCache.versions, releases: rollbackCache.releases }
    }
    if (!fresh && rollbackListInFlight !== null && !signal && rollbackListInFlight.locale === localeKey) {
      return rollbackListInFlight.promise
    }
    const gen = ++rollbackListGen
    const entry = signal ? null : { locale: localeKey, promise: null }
    const task = (async () => {
      const localHttp = allowLocalHttp()
      const releases = await fetchGitHubReleasesPages({
        current,
        feed: feedUrl,
        fetch,
        signal,
        validateUrl: isAllowedFeedUrl,
        isEligibleRelease: (release, ver) => {
          if (!Array.isArray(release.assets)) return false
          const assetName = `DS-Bot-${ver}-mac-${arch}.zip`
          if (!isSafeSingleName(assetName)) return false
          const zipAsset = release.assets.find(entry => entry?.name === assetName)
          const sumsAsset = release.assets.find(entry => entry?.name === SUMS_ASSET)
          return Boolean(zipAsset && sumsAsset
            && isAllowedAssetUrl(zipAsset.browser_download_url, localHttp)
            && isAllowedAssetUrl(sumsAsset.browser_download_url, localHttp))
        },
      })
      const byVersion = new Map()
      const releaseMap = new Map()
      for (const release of releases) {
        if (release === null || typeof release !== 'object' || release.draft === true) continue
        const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
        const version = cleanReleaseVersion(tag)
        if (!version || !isRollbackEligible(version, current)) continue
        if (!Array.isArray(release.assets)) continue
        const assetName = `DS-Bot-${version}-mac-${arch}.zip`
        if (!isSafeSingleName(assetName)) continue
        const zipAsset = release.assets.find(entry => entry?.name === assetName)
        const sumsAsset = release.assets.find(entry => entry?.name === SUMS_ASSET)
        if (!zipAsset || !sumsAsset) continue
        if (!isAllowedAssetUrl(zipAsset.browser_download_url, localHttp)
          || !isAllowedAssetUrl(sumsAsset.browser_download_url, localHttp)) {
          continue
        }
        if (byVersion.has(version)) continue
        const releaseNotes = typeof release.body === 'string' ? release.body : ''
        const summary = summarizeReleaseNotes(releaseNotes, { maxItems: 1, maxChars: 140, locale })
        const page = isHttpsPageUrl(release.html_url) ? release.html_url : null
        releaseMap.set(version, {
          version,
          assetName,
          zipUrl: zipAsset.browser_download_url,
          sumsUrl: sumsAsset.browser_download_url,
          releaseNotes,
        })
        byVersion.set(version, {
          version,
          tag,
          prerelease: release.prerelease === true || parseVersion(version)?.pre !== null,
          publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
          page,
          ...(summary ? { summary } : {}),
          canInstall: true,
        })
      }
      const versions = [...byVersion.values()].sort((a, b) => compareVersionDesc(a.version, b.version))
      if (gen === rollbackListGen && !signal?.aborted) {
        rollbackCache = { at: Date.now(), locale: localeKey, versions, releases: releaseMap }
      }
      return { supported: true, canInstall: true, versions, releases: releaseMap }
    })().finally(() => {
      if (entry !== null && rollbackListInFlight === entry) rollbackListInFlight = null
    })
    if (entry !== null) {
      entry.promise = task
      rollbackListInFlight = entry
    }
    return task
  }

  const listVersions = async (options = {}) => {
    const res = await fetchRollbackCatalog(options)
    return { supported: res.supported, canInstall: res.canInstall, versions: res.versions }
  }

  const downloadRollback = async (targetVersion, cancellationToken) => {
    const clean = cleanReleaseVersion(targetVersion)
    if (!clean || !isRollbackEligible(clean, current)) {
      throw new Error(`Rollback target must be older than ${current}`)
    }
    if (cancellationToken?.cancelled || cancellationToken?.signal?.aborted) {
      throw makeCancelledError()
    }
    abortInFlightCheck()
    if (activeDownload !== null) {
      const prevCancel = activeCancel
      const prevDownload = activeDownload
      try { prevCancel?.cancel?.() } catch { /* ignore */ }
      await prevDownload.catch(() => {})
      if (cancellationToken?.cancelled || cancellationToken?.signal?.aborted) {
        throw makeCancelledError()
      }
      if (activeDownload !== null) {
        throw new Error('Another update download is already in progress')
      }
    }
    let release = rollbackCache.releases.get(clean) ?? null
    if (!release) {
      const fetched = await fetchRollbackCatalog({
        fresh: true,
        locale: lastRollbackLocale || undefined,
        signal: cancellationToken?.signal,
      })
      if (cancellationToken?.cancelled || cancellationToken?.signal?.aborted) {
        throw makeCancelledError()
      }
      release = fetched.releases.get(clean) ?? rollbackCache.releases.get(clean) ?? null
    }
    if (!release) {
      throw new Error(`Version ${clean} is not available for macOS (${arch})`)
    }
    if (activeDownload !== null) {
      throw new Error('Another update download is already in progress')
    }
    return await downloadAndStageRelease(release, cancellationToken, { isRollback: true })
  }

  const checkForUpdates = async () => {
    abortInFlightCheck()
    const gen = checkGen
    const controller = new AbortController()
    activeCheckController = controller
    const { signal } = controller
    const resolvedChannel = activeChannel
    const isStale = () => gen !== checkGen || signal.aborted

    try {
      emitter.emit('checking-for-update')
      if (isStale()) return null
      if (!isAllowedFeedUrl(feedUrl)) {
        throw new Error('Update feed URL must use HTTPS (or loopback HTTP)')
      }
      const response = await fetch(feedUrl, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': `DS-Bot/${current}` },
        signal,
      })
      if (isStale()) return null
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      if (response.url && !isAllowedFeedUrl(response.url)) {
        throw new Error('Update feed redirected to an untrusted URL')
      }
      const releases = await response.json()
      if (isStale()) return null
      if (!Array.isArray(releases)) throw new Error('releases response is not an array')

      const allowPrerelease = resolvedChannel === 'alpha'
      const localHttp = allowLocalHttp()
      let found
      let sawCurrentOrNewerStable = false

      const consider = (release) => {
        if (release === null || typeof release !== 'object' || release.draft === true) return
        const version = typeof release.tag_name === 'string' ? release.tag_name.replace(/^v/u, '') : ''
        const parsedVer = parseVersion(version)
        if (parsedVer === null) return
        if (!Array.isArray(release.assets)) return
        const assetName = `DS-Bot-${version}-mac-${arch}.zip`
        if (!isSafeSingleName(assetName)) return
        const zipAsset = release.assets.find(entry => entry?.name === assetName)
        const sumsAsset = release.assets.find(entry => entry?.name === SUMS_ASSET)
        if (!zipAsset || !sumsAsset) return
        const hasValidUrls = isAllowedAssetUrl(zipAsset.browser_download_url, localHttp)
          && isAllowedAssetUrl(sumsAsset.browser_download_url, localHttp)
        if (release.prerelease !== true && parsedVer.pre === null && hasValidUrls
          && parseVersion(current) !== null && !isNewer(current, version)) {
          sawCurrentOrNewerStable = true
        }
        if (release.prerelease === true && !allowPrerelease) return
        if (!isEligibleUpdate(version, current, resolvedChannel)) return
        if (!hasValidUrls) {
          log.error('DS Bot: update check skipped release with non-HTTPS asset URL')
          return
        }
        const releaseNotes = typeof release.body === 'string' ? release.body : ''
        if (found === undefined || isNewer(version, found.version)) {
          found = {
            version,
            assetName,
            zipUrl: zipAsset.browser_download_url,
            sumsUrl: sumsAsset.browser_download_url,
            releaseNotes,
          }
        }
      }

      for (const release of releases) consider(release)

      if (!sawCurrentOrNewerStable && feedUrl === RELEASES_URL && releases.length >= 100) {
        try {
          const latestResponse = await fetch(LATEST_RELEASE_API_URL, {
            headers: { accept: 'application/vnd.github+json', 'user-agent': `DS-Bot/${current}` },
            signal,
          })
          if (isStale()) return null
          if (latestResponse.ok && (!latestResponse.url || isAllowedFeedUrl(latestResponse.url))) {
            const latestRelease = await latestResponse.json()
            if (isStale()) return null
            consider(latestRelease)
          }
        } catch {
          if (isStale()) return null
          // Non-fatal: keep page-1 result if the secondary /releases/latest lookup fails.
        }
      }

      if (found !== undefined && typeof updater.isUpdateAvailable === 'function') {
        const available = await updater.isUpdateAvailable({
          version: found.version,
          ...(found.releaseNotes ? { releaseNotes: found.releaseNotes } : {}),
        })
        if (isStale()) return null
        if (!available) found = undefined
      }

      if (isStale()) return null

      if (found === undefined) {
        pendingRelease = null
        const info = { version: current }
        emitter.emit('update-not-available', info)
        return { isUpdateAvailable: false, updateInfo: info }
      }

      pendingRelease = found
      const updateInfo = {
        version: found.version,
        ...(found.releaseNotes ? { releaseNotes: found.releaseNotes } : {}),
      }
      emitter.emit('update-available', updateInfo)
      if (isStale()) return null

      if (updater.autoDownload) {
        const downloadController = new AbortController()
        const cancellationToken = {
          cancelled: false,
          signal: downloadController.signal,
          cancel() {
            if (this.cancelled) return
            this.cancelled = true
            downloadController.abort()
          },
        }
        const downloadPromise = downloadUpdate(cancellationToken)
        return { isUpdateAvailable: true, updateInfo, downloadPromise, cancellationToken }
      }
      return { isUpdateAvailable: true, updateInfo }
    } catch (error) {
      if (isStale()) return null
      const failure = error instanceof Error ? error : new Error(String(error))
      emitter.emit('error', failure)
      throw failure
    } finally {
      if (activeCheckController === controller) activeCheckController = null
    }
  }

  const updater = Object.assign(emitter, {
    currentVersion: current,
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: activeChannel === 'alpha',
    allowDowngrade: false,
    getStagedVersion() {
      return staged !== null && staged.isRollback !== true && isEligibleUpdate(staged.version, current, activeChannel) ? staged.version : null
    },
    getStagedRollbackVersion() {
      return staged !== null && staged.isRollback === true && isRollbackEligible(staged.version, current) ? staged.version : null
    },
    async isUpdateAvailable(updateInfo) {
      const version = updateInfo?.version
      if (!isEligibleUpdate(version, current, activeChannel)) return false
      if (staged !== null && staged.isRollback !== true && isEligibleUpdate(staged.version, current, activeChannel) && !isNewer(version, staged.version)) {
        return false
      }
      return true
    },
    setChannel(nextChannel) {
      const normalized = normalizeUpdateChannel(nextChannel)
      if (normalized === null || normalized === activeChannel) return
      activeChannel = normalized
      updater.allowPrerelease = normalized === 'alpha'
      abortInFlightCheck()
      pendingRelease = null
      if (activeCancel) {
        const cancel = activeCancel
        activeCancel = null
        try { cancel.cancel() } catch { /* ignore */ }
      }
      discardStagedIfIneligible()
    },
    stop() {
      abortInFlightCheck()
      if (activeCancel) {
        const cancel = activeCancel
        activeCancel = null
        try { cancel.cancel() } catch { /* ignore */ }
      }
    },
    setFeedURL(options) {
      const next = typeof options === 'string' ? options : options?.url
      if (typeof next === 'string' && next.trim() !== '') {
        feedUrl = next.trim()
        rollbackListGen += 1
        rollbackCache = { at: 0, locale: '', versions: [], releases: new Map() }
        rollbackListInFlight = null
      }
    },
    checkForUpdates,
    downloadUpdate,
    listVersions,
    downloadRollback,
    discardRollback,
    quitAndInstall(_isSilent = true, isForceRunAfter = true) {
      if (!staged || installTriggered) return
      if (!isStagedValid(staged)) {
        discardStagedIfIneligible()
        return
      }
      const relaunch = isForceRunAfter !== false
      if (typeof onWillQuit === 'function') {
        pendingExplicitRelaunch = relaunch
        ensureQuitHook()
        quit?.()
        return
      }
      if (staged.isRollback === true && typeof onBeforeRollbackSwap === 'function') {
        try {
          onBeforeRollbackSwap(staged.version)
        } catch (error) {
          log.error(`DS Bot: failed to save rollback preferences before swap: ${error instanceof Error ? error.message : String(error)}`)
          onRollbackSwapAborted?.(error)
          return
        }
      }
      installTriggered = true
      spawnSwap({ relaunch })
      quit?.()
    },
  })

  return updater
}
