// The Host: the shell runs this file in plain Node on Linux and Electron's Node mode elsewhere.
// It boots the app's own `ds-bot` profile
// on a loopback port and reports the launch URL over IPC. With DS_BOT_CHECK, the path of a JSON list
// of Session ids, it boots the first-run check's profile instead and reports which of them it cannot read.
// Follows DeepSeek Harness apps/desktop-host/src/index.ts (MIT); see NOTICE.
import './install-socket-tos-guard.mjs'
import './install-h2-idle-guard.mjs'
import { copyFileSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { loadLayeredEnv, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import { writeAppPatch } from './app-patch.mjs'
import { CHECK_PROFILE, INSTALL_ANCHOR, loadAppProfile, loadCheckProfile, PROFILE } from './profile.mjs'
import { reconcileGoal } from './goal-patch.mjs'
import { reconcileOfficeRuntime } from './office-patch.mjs'
import { reconcileSearchSelector } from './search-patch.mjs'
import { unreadableSessions } from './session-check.mjs'

const MAX_FATAL_DIAGNOSTIC_CHARS = 64 * 1024

// Tracks the errors the channel's transport itself delivers to a write callback — as
// opposed to engine or business-logic errors that merely share a code with one, such as
// an EPIPE thrown by the engine's own I/O, or a serialization failure thrown synchronously
// out of process.send before the write ever reaches the transport. serve() reads the set
// to decide whether a run rejection is the channel closing underneath the report. A
// WeakSet because the errors are not ours to mutate, and identity is exactly the question
// being asked.
const ipcTransportErrors = new WeakSet()

const send = (message) => new Promise((resolve, reject) => {
  if (!process.connected || process.send === undefined) { resolve(); return }
  process.send(message, (error) => {
    if (error === null) { resolve(); return }
    // Only what this callback delivers is a transport error: the channel itself failed
    // the write. process.send serializes the message synchronously before anything
    // reaches the pipe, so a throwing toJSON() — even one throwing EPIPE — rejects this
    // promise WITHOUT passing through the callback and is never tagged: a failure of the
    // report's content can never read as the parent leaving.
    if (typeof error === 'object' && error !== null) ipcTransportErrors.add(error)
    reject(error)
  })
})

// DSH 0.4.0 upgrades storages/workspace.json and storages/schedule.json from
// domain version 2 to version 3 (environments + typed creation targets) in place.
// Snapshot pre-v3 files once as `<name>.v2.bak` before runProfile boots so a user
// who rolls back to an earlier release retains an intact v2 copy.
const LEGACY_V2_STORAGE_FILES = ['workspace.json', 'schedule.json']

export function backupLegacyStorageUnits(dshHome) {
  if (typeof dshHome !== 'string' || dshHome === '') return []
  const storagesDir = join(dshHome, 'storages')
  if (!existsSync(storagesDir)) return []
  const backedUp = []
  for (const name of LEGACY_V2_STORAGE_FILES) {
    const src = join(storagesDir, name)
    const dst = `${src}.v2.bak`
    if (!existsSync(src) || existsSync(dst)) continue
    try {
      const parsed = JSON.parse(readFileSync(src, 'utf8'))
      const version = Number(parsed?.unit?.version)
      if (!Number.isFinite(version) || version >= 3) continue
      copyFileSync(src, dst)
      backedUp.push(dst)
    } catch {
      // Never block Host startup on a best-effort rollback backup.
    }
  }
  return backedUp
}

// Boots the engine and returns the application promise and what the profile does once it is up.
// Kept apart from the lifecycle in serve() so both halves run under the test's own seam.
// finish() reports through the same sendMessage seam serve() uses, so a test's broken channel
// reaches the ready/checked report exactly the way it reaches fatal and shutdown-complete.
async function bootHost(sendMessage = send) {
  const pnpm = process.argv[2]
  const check = process.env.DS_BOT_CHECK || undefined
  const profile = check === undefined ? loadAppProfile() : loadCheckProfile()
  if (check === undefined) backupLegacyStorageUnits(dirname(dirname(profile.dir)))
  reportSkippedBundles('dsh', profile)
  // The Office payload is the app's own, for the team profile; the first-run check reads
  // chats without it.
  const office = check === undefined ? reconcileOfficeRuntime(profile) : { patchFiles: [] }
  // ds-bot reads the payload's Node for the Office commands it runs itself.
  if (office.node !== undefined) {
    process.env.DS_BOT_OFFICE_NODE = office.node
    if (process.env.PYTHONDONTWRITEBYTECODE === undefined) process.env.PYTHONDONTWRITEBYTECODE = '1'
  }
  // ds-bot's plugin runtime reuses the bundled pnpm for npm-packaged MCP presets
  // when neither npx nor pnpm is installed on the user's PATH.
  if (pnpm !== undefined) {
    process.env.DS_BOT_PACKAGE_MANAGER = JSON.stringify({
      command: process.execPath,
      args: ['--expose-internals', pnpm],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
  }
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: check === undefined ? PROFILE : CHECK_PROFILE,
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
    patchFiles: check === undefined ? [...writeAppPatch(profile), ...reconcileSearchSelector(profile), ...reconcileGoal(profile), ...office.patchFiles] : [],
    args: ['--no-open', '--port', process.env.DS_BOT_PORT || '0'],
    ...(pnpm === undefined ? {} : {
      packageManager: { command: process.execPath, args: ['--expose-internals', pnpm], env: { ELECTRON_RUN_AS_NODE: '1' } },
    }),
  })
  const finish = async () => {
    const { ctx } = await application
    if (check !== undefined) {
      const persistence = ctx.get('sessionPersistence')
      if (persistence === undefined) throw new Error(`The profile in ${profile.dir} does not store Sessions.`)
      await sendMessage({ type: 'checked', unreadable: await unreadableSessions(persistence, JSON.parse(readFileSync(check, 'utf8'))) })
      return
    }
    const [webServer, connection] = [ctx.get('webServer'), ctx.get('connection')]
    // A profile patch can turn these rows off; then the window has nothing to talk to.
    if (webServer === undefined || connection === undefined) throw new Error(`The profile in ${profile.dir} does not start the engine's web server and connection`)
    // ds-bot waits on these before it registers its API. A Session-store failure
    // must reach the shell's error box here, not read as an endless
    // "Setting up your Main Bot…" in a window that looks ready (#516). The Host
    // process attaches the engine log tail — the real cause — to this message.
    const missing = ['sessionController', 'workspaceRegistry'].filter(name => ctx.get(name) === undefined)
    if (missing.length > 0) throw new Error(`The profile in ${profile.dir} did not start ${missing.join(', ')}; the engine log has the cause`)
    const entries = []
    ctx.emit(webServer, 'webserver/entry-url', `${webServer.getOrigin()}/`, entries)
    const url = entries.find(entry => entry.label === 'dsh web')?.url
    if (url === undefined) throw new Error(`The profile in ${profile.dir} does not provide a browser login URL`)
    await sendMessage({ type: 'ready', url, injections: webServer.collectIndexInjections(connection.browserPeer) })
  }
  return { application, finish }
}

// process.send on a concurrently closed channel reports these, in the write callback or as
// an 'error' event on the process: the write broke because the channel did, and the channel
// closing is the disconnect the lifecycle already handles.
const IPC_CLOSE_CODES = new Set(['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ERR_IPC_DISCONNECTED'])
const isIpcCloseError = (error) => {
  try {
    return IPC_CLOSE_CODES.has(error?.code)
  } catch {
    return false
  }
}

/**
 * Own the Host's lifetime: the shell's shutdown request and a boot failure both end the
 * engine here. `io` is the process and its IPC channel, replaceable by tests.
 *
 * The exit code is the Host's only report of how it ended — the shell reads a nonzero exit
 * as failure even when the fatal message raced its own stop. DSH's createProcessShutdown
 * coalesces every shutdown call to the FIRST code it sees: once `shutdown(0)` has started,
 * a fatal error cannot re-code it — complete(0) rewrites process.exitCode, and disposal
 * that throws or outlives its timeout force-exits the process with `process.exit(0)`,
 * which no later assignment can undo. The design therefore accepts two boundaries and
 * covers everything else:
 *
 * - a graceful stop (the shell's `shutdown` message or a disconnect) asks for exit 0
 * - fatal() marks `failed` and `process.exitCode = 1` synchronously when it is called,
 *   and the coalescing promise is assigned before any of its work can re-enter fatal()
 * - stop() never waits on an in-flight finish(): a finish() that hangs on slow I/O or a
 *   stalled report would otherwise keep the engine's controller — and its timeout — from
 *   ever starting, stranding the process forever. Instead stop() yields a small, fixed
 *   number of microtasks, which is all a boot or finish failure that has ALREADY been
 *   raised needs to propagate through run's rejection handler and arm `failed`; the
 *   controller's first call is then coded 1 for every failure that exists when the stop
 *   begins, while a genuinely pending finish() costs the stop nothing
 * - a failure surfacing AFTER the controller's first call is the engine boundary above:
 *   shutdown(0) stays coalesced and complete(0) stands, but fatal() still arms the exit
 *   code synchronously, reports the fatal error, suppresses shutdown-complete, and
 *   re-assigns exit 1 once the shutdown promise settles — the last word the event loop
 *   reads. Only the force-exit paths are unrecoverable: a graceful disposal that throws
 *   or hangs past the controller's 5s budget force-exits with the latched 0 even if a
 *   fatal error landed meanwhile. interrupt() could force-exit 1 sooner, but only by skipping the
 *   disposal the engine needs; the Host keeps the graceful disposal and accepts the DSH
 *   boundary
 * - an IPC write error rejecting finish()'s report is the channel closing underneath
 *   the write, not a Host failure — and ONLY the report write: the boot wraps the
 *   sendMessage it hands to finish() so the tag can never stick to an engine EPIPE that
 *   merely shares the code. The tag itself belongs to the transport alone: the default
 *   send marks only what the channel's write callback delivers, never a synchronous
 *   serialization throw out of process.send — a toJSON() that throws EPIPE is a failure
 *   of the report's content and stays fatal even on a closing channel. Because Node
 *   delivers the channel error a turn before the 'disconnect' event, a written-but-dying
 *   channel can still look connected when the rejection surfaces, so the decision yields
 *   a few event-loop turns for the close to become observable before it reads as fatal
 * - `shutdown-complete` belongs to a graceful stop alone; it is suppressed the moment the
 *   Host has failed, whether the failure landed before or during the stop
 * - no IPC report write may block disposal or exit: on a backpressured channel — the
 *   parent alive but not reading — process.send's callback never fires, so an unbounded
 *   await would strand the fatal path before disposal even starts and the graceful path
 *   before disconnect. The fatal and shutdown-complete reports therefore race a bounded
 *   wait (reportTimeoutMs) and run CONCURRENTLY with disposal; when the wait wins, the
 *   message is abandoned — the exit code, not the message, is the report the shell can
 *   always read. disconnect() itself is safe under backpressure: Node completes the
 *   channel's queued write callbacks and tears the channel down rather than waiting out
 *   the flush, so the process still exits
 * - nothing that merely LOOKS at a fatal error may keep the failure from being armed or
 *   the engine from being disposed: console.error, the message extraction and inspect
 *   all run a throwing util.inspect.custom or message getter if the error is malicious
 *   enough, so fatal() arms the latch, the exit code and the coalescing promise before
 *   any formatting, and every formatting step falls back to a plain string
 * - a Host without IPC (or with it already closed) still disposes its engine on a fatal
 *   error instead of hanging until someone kills it
 *
 * @param {(sendMessage: (message: object) => Promise<void>) => Promise<{ application: Promise<{ shutdown: { shutdown: (code: number) => Promise<void> } }>, finish: () => Promise<void> }>} boot
 *   the engine boot, given the lifecycle's own sendMessage so finish() reports through the
 *   same seam; `finish` reports `ready` or `checked` and rejects on a post-boot fatal error
 * @param {{ proc?: NodeJS.Process, sendMessage?: (message: object) => Promise<void>, reportTimeoutMs?: number }} io
 *   the process and its IPC channel; reportTimeoutMs bounds how long the fatal and
 *   shutdown-complete report writes may stall on a backpressured channel before the
 *   shutdown finishes without them (default 1s)
 * @returns {{ stop: (code?: number, options?: { notify?: boolean }) => Promise<void>, fatal: (error: unknown) => Promise<void> }}
 *   the lifecycle handles: stop never rejects, fatal never throws
 */
export function serve(boot, { proc = process, sendMessage = send, reportTimeoutMs = 1_000 } = {}) {
  // The boot reports through the lifecycle's own channel, wrapped so a rejection of the
  // ready/checked report lands in the ipcTransportErrors set: only an error thrown by
  // that write itself can then read as the channel closing. An EPIPE the engine's own
  // logic throws — inside boot() or anywhere else in finish() — stays untracked and fatal.
  const report = async (message) => {
    try {
      await sendMessage(message)
    } catch (error) {
      // The default send already tags its transport errors at the channel callback, so
      // an error surfacing from it UNTAGGED — the message's own serialization throwing
      // synchronously out of process.send, above all — must stay untagged: it is a
      // failure of the report's content, not of the channel. A custom seam carries no
      // source tagging, so there the wrapper remains the one place the write's own
      // close-coded failure is told apart from engine logic that merely shares the code.
      if (sendMessage !== send && IPC_CLOSE_CODES.has(error?.code) && (typeof error === 'object' && error !== null)) ipcTransportErrors.add(error)
      throw error
    }
  }
  // A report write is never allowed to block a shutdown: a channel whose parent is alive
  // but not reading backpressures the write, and process.send's callback then never
  // fires. The write races a bounded wait and its errors are swallowed either way — the
  // report is a courtesy, the exit code is the report the shell can always read. The
  // abandoned write is safe: it carries its own catch, promises hold no event-loop handle,
  // and Node completes the channel's queued write callbacks when disconnect() tears the
  // channel down, so nothing lingers and nothing leaks a rejection.
  const sendBounded = async (message) => {
    let timer
    try {
      await Promise.race([
        Promise.resolve().then(() => sendMessage(message)).catch(() => undefined),
        new Promise((resolve) => {
          timer = setTimeout(resolve, reportTimeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  // The boot starts once here; the run and a stop share its one promise. The boot reports
  // through the lifecycle's own channel so a test's sendMessage seam reaches finish() too.
  const booted = Promise.resolve().then(() => boot(report))
  // `failed` is the one-way latch every stop observes, armed synchronously in fatal();
  // `fatalPromise` coalesces re-entrant calls to the one fatal shutdown in flight.
  let failed = false
  let fatalPromise
  let fatalReportWrite
  let stopping
  // Flipped by the run's handlers the moment they run, so stop() can tell a failure that
  // has already propagated to the run (the handler has armed `failed`) from one that is
  // still propagating through the promise machinery.
  let runObserved = false
  const stop = (code = 0, { notify = true } = {}) => stopping ??= (async () => {
    try {
      // A boot that failed has nothing to shut down; the shell already has the failure.
      const { application } = await booted
      const running = await application.catch(() => undefined)
      // Never await the run itself: a finish() still in flight — hung on slow I/O or a
      // stalled report — must not keep the engine's controller (and its force-exit
      // timeout) from ever starting. What the controller DOES need is every failure that
      // already exists when the stop begins: that failure has already been raised inside
      // finish(), and propagating it from finish()'s promise through run to the rejection
      // handler that arms `failed` takes a fixed few microtasks, independent of what the
      // rest of the engine is doing. This loop yields with that margin; runObserved ends
      // it the moment the handler has actually run, and a genuinely pending finish()
      // simply falls through to the shutdown without delaying it.
      for (let i = 0; i < 3 && !runObserved; i += 1) await Promise.resolve()
      await running?.shutdown.shutdown(failed ? 1 : code)
    } catch {}
    // `failed` is read at this point, not before the awaits: a fatal error landing mid-stop
    // — even while disposal was still running — must silence the orderly-end report. The
    // report write is bounded: a backpressured channel must not keep the stop — and with
    // it the disconnect and the process's exit — waiting on a write callback that never
    // fires.
    if (notify && !failed) await sendBounded({ type: 'shutdown-complete' })
    if (fatalReportWrite !== undefined) await fatalReportWrite
    if (proc.connected) proc.disconnect()
  })()
  proc.on('message', (message) => { if (message?.type === 'shutdown') void stop() })
  proc.once('disconnect', () => { void stop() })
  // process.send on a channel the shell has just closed can emit 'error' on the process in
  // addition to failing its write callback; without a listener that error is an uncaught
  // exception. The channel closing is the disconnect the lifecycle already handles, so the
  // expected IPC errors are noise here. Anything else is a genuine process fault and takes
  // the fatal path instead of crashing past the shell's error report. The listener stays
  // for the process's life — these errors are likeliest during teardown — and the lifecycle
  // owns the only proc it is ever attached to.
  proc.on('error', (error) => {
    if (isIpcCloseError(error)) return
    // fatal() prints the error itself — behind the same formatting fallback as the rest
    // of its report — so nothing here touches the error object: a maliciously unprintable
    // error must not throw inside the listener and crash past the lifecycle.
    void fatal(error).catch(() => undefined)
  })

  const fatal = (error) => {
    // The guard reads fatalPromise BEFORE it is assigned below: assigning the coalescing
    // promise first keeps a sendMessage seam that synchronously re-enters fatal() — a
    // throwing channel can call back into the lifecycle — from starting a second fatal
    // shutdown before the first one's promise exists. The latch and the exit code arm in
    // the caller's frame, before any concurrent stop can interleave — and before ANY
    // formatting runs: everything that reads the error object is fallible, and none of
    // it may keep the failure from being armed or the coalescing promise from existing.
    if (fatalPromise !== undefined) return fatalPromise
    failed = true
    // The exit code stands even if nothing below finishes: a send without an answer keeps
    // no handle open, so the process can still end naturally with the failure visible.
    proc.exitCode = 1
    // Arm the report gate synchronously before stop() can reach disconnect(), so fast
    // disposal cannot sever IPC before the bounded fatal report write finishes flushing.
    let releaseFatalReport
    fatalReportWrite = new Promise((resolve) => { releaseFatalReport = resolve })
    fatalPromise = Promise.resolve().then(async () => {
      // console.error and inspect both run a throwing util.inspect.custom; the message
      // extraction runs a throwing getter or toString. A maliciously unprintable error
      // must not block the fatal report or the disposal, so every formatting step falls
      // back to a plain string.
      try {
        console.error(error)
      } catch {}
      let message
      try {
        message = error instanceof Error ? error.message : String(error)
      } catch {
        message = 'Unprintable fatal error'
      }
      let diagnostic
      try {
        diagnostic = inspect(error, { depth: 4, maxArrayLength: 50 }).slice(0, MAX_FATAL_DIAGNOSTIC_CHARS)
      } catch {
        diagnostic = 'Unprintable fatal error'
      }
      // The report write and the disposal run CONCURRENTLY: a backpressured channel keeps
      // the write's promise pending forever, and an unbounded await ahead of the stop
      // would keep the engine's controller — and its force-exit timeout — from ever
      // starting. The bounded wait cuts the report loose; stop() awaits the same bounded
      // gate before disconnecting so fast disposal never truncates a deliverable report.
      const reportWrite = sendBounded({ type: 'fatal', message, diagnostic })
      reportWrite.then(releaseFatalReport, releaseFatalReport)
      await stop(1, { notify: false })
      await reportWrite
      // An out-of-band fatal error can still land while a graceful disposal is in flight;
      // that controller is coalesced to code 0 and its complete() rewrote the exit code
      // after the assignment above. The fatal error is the real end of this Host, so
      // exit 1 has the last word the event loop can read. What it cannot undo is a
      // process.exit(0) fired from the controller's force-exit paths during those same
      // moments — see the module comment on the DSH boundary.
      proc.exitCode = 1
      if (proc.connected) proc.disconnect()
    })
    return fatalPromise
  }

  const run = booted.then(({ finish }) => finish())
  run.then(() => { runObserved = true }, (error) => {
    runObserved = true
    const benignIpc = async () => {
      // finish() reporting ready/checked on a channel that broke mid-write rejects with a
      // tagged IPC error. When a graceful stop is already underway — or the channel is
      // verifiably gone, meaning the disconnect stop is on its way — that rejection is
      // the parent leaving, not a Host failure: turning it into fatal() would rewrite an
      // orderly exit 0 to 1. Node delivers the write error a turn before it emits
      // 'disconnect' and flips `connected`, so a channel that is already closing can
      // still look connected here; give the close a few event-loop turns to become
      // observable. Only a verifiably intact channel makes the failure real — the shell
      // is still there but will never see its ready.
      for (let i = 0; i < 5; i += 1) {
        if (stopping !== undefined || proc.connected !== true) return true
        await new Promise((resolve) => { setImmediate(resolve) })
      }
      return stopping !== undefined || proc.connected !== true
    }
    const decide = async () => {
      if (!failed && ipcTransportErrors.has(error) && isIpcCloseError(error) && await benignIpc()) {
        // The channel is closing: the write failed because the parent is leaving. If the
        // disconnect event somehow never arrives, the graceful stop still runs — a Host
        // whose channel is gone has no one left to report to and must not linger.
        if (stopping === undefined) void stop()
        return
      }
      void fatal(error).catch(() => undefined)
    }
    void decide().catch(() => undefined)
  })
  return { stop, fatal }
}

// Only the entrypoint boots: the tests import this file for serve() and must not start an engine.
// argv[1] and this file can sit under symlinks or differing path spellings, so both sides compare
// by real path. Windows drive-letter casing is user input, not identity — `c:\x` and `C:\x`
// are the same file and the APIs disagree on the spelling — so both sides fold to lowercase.
const foldDriveCase = (file) => file.replace(/^[A-Za-z]:/u, (drive) => drive.toLowerCase())
const resolveLexically = (file, platform) => (platform === 'win32' ? win32.resolve(file) : resolve(file))
const realpathOr = (file, fallback) => {
  try {
    return realpathSync.native(file)
  } catch {
    try {
      // Electron patches realpathSync itself to see inside asar images; where the native
      // version refuses, the patched one may still resolve.
      return realpathSync(file)
    } catch {
      return fallback
    }
  }
}

// realpathSync.native always throws on a path inside an asar image — the inner part exists
// only in the archive — so a blind fallback to resolve() compared symlinked spellings
// lexically while Electron's patched realpath resolves them, and `import.meta.url` never
// matched `argv[1]` spelled through the link. The archive file itself is real though: split
// at the `.asar` boundary, resolve the outer file with the filesystem's own truth, and
// rejoin the inner part unchanged. The boundary is the filesystem's, not the spelling's:
// a directory merely NAMED *.asar is not an archive, so the scan walks every candidate
// prefix and splits only at one that is a real file — a `foo.asar/` directory wrapping a
// deeper real `app.asar` must not shadow it. Where no archive file exists on disk at all,
// the whole path falls back to the platform's lexical resolution, so relative spellings
// still canonicalize to the same absolute path.
export const canonical = (file, platform = process.platform) => {
  let spelling
  const joiner = platform === 'win32' ? win32.join : join
  for (const match of file.matchAll(/\.asar(?=[/\\]|$)/gisu)) {
    const candidate = file.slice(0, match.index + match[0].length)
    let isFile = false
    try {
      isFile = statSync(candidate).isFile()
    } catch {}
    if (!isFile) continue
    spelling = joiner(realpathOr(candidate, candidate), file.slice(candidate.length))
    break
  }
  return foldDriveCase(spelling ?? realpathOr(file, resolveLexically(file, platform)))
}

if (process.argv[1] !== undefined && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url))) {
  serve(bootHost)
}
