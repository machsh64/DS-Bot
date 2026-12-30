// Host-side client for the isolated, restartable browser worker child process.
// Exposes the exact same session interface as openBotBrowser() so mountBrowserPlugin()
// keeps Playwright's CDP event loop isolated from the DSH Host process.
import { fork, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { gateScope } from './gate.js'
import { redactBrowserDiagnosticUrl } from './url-safety.js'

const WORKER_ENTRY = fileURLToPath(new URL('./worker.js', import.meta.url))
const CLOSE_TIMEOUT_MS = 5_000
const KILL_GRACE_MS = 2_000
const POST_EXIT_DRAIN_MS = 200
const STDERR_TAIL_MAX = 8 * 1024
const MAX_RETAINED_GATES = 64
const REASONS = new Set(['login', 'payment', 'captcha', 'other'])

function redactDiagnosticText(text) {
  let out = String(text ?? '')
  if (out.includes('://')) {
    out = out.replace(/((?:https?|wss?|socks(?:4a?|5h?)?):\/\/)[^\s"'`<>)\]]+/giu, match => {
      try {
        const parsed = new URL(match)
        const base = `${parsed.protocol}//${parsed.host}`
        if (parsed.pathname.startsWith('/devtools/browser/')) {
          return `${base}/devtools/browser/<redacted>`
        }
        return `${base}${parsed.pathname}${parsed.search ? '?<redacted>' : ''}`
      } catch {
        return match.replace(/((?:https?|wss?|socks(?:4a?|5h?)?):\/\/)[^/\s"'<>@]+@/giu, '$1<hidden>@').replace(/[?#][^\s"'`<>)\]]*/gu, '?<redacted>')
      }
    })
  }
  out = out.replace(/(token=)[^&\s"'<>]+/giu, '$1<hidden>')
  return out
}

const ALLOWED_ENV_EXACT = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'TMP', 'TMPDIR', 'TEMP', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC',
  'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)',
  'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY',
  'LANG', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'FTP_PROXY',
  'CHROME_BIN', 'CHROMIUM_BIN',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'ELECTRON_RUN_AS_NODE',
])
const ALLOWED_ENV_PREFIX_RE = /^(?:XDG_|LC_|PLAYWRIGHT_|DS_BOT_BROWSER_)/iu

export function buildBrowserWorkerEnv(sourceEnv = process.env, versions = process.versions) {
  const env = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (!ALLOWED_ENV_EXACT.has(key.toUpperCase()) && !ALLOWED_ENV_PREFIX_RE.test(key)) continue
    env[key] = value
  }
  if (versions?.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

const UNDEFINED_SENTINEL = { __dsbUndefined: true }

function encodeArgs(args) {
  let end = args.length
  while (end > 0 && args[end - 1] === undefined) end -= 1
  return Array.from({ length: end }, (_, i) => (args[i] === undefined ? UNDEFINED_SENTINEL : args[i]))
}

function serializeError(error) {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
    }
  }
  return { name: 'Error', message: String(error ?? 'Unknown error') }
}

function deserializeError(payload, fallback = 'Browser action failed.') {
  const err = new Error(payload?.message || fallback)
  if (typeof payload?.name === 'string' && payload.name) err.name = payload.name
  if (typeof payload?.code === 'string') err.code = payload.code
  return err
}

function summarizeCrash({ fatalInfo, stderrTail, code, signal }) {
  if (fatalInfo?.error?.message) {
    const name = fatalInfo.error.name && fatalInfo.error.name !== 'Error' ? `${fatalInfo.error.name}: ` : ''
    return redactDiagnosticText(`${name}${fatalInfo.error.message}`).slice(0, 240)
  }
  const firstLine = stderrTail.trim().split(/\r?\n/u).find(line => line.trim() !== '')
  if (firstLine) return redactDiagnosticText(firstLine.trim()).slice(0, 240)
  if (signal) return `signal ${signal}`
  return `exit ${String(code ?? 'unknown')}`
}

function collectCrashUrls(fatalInfo, lastUrl) {
  const seen = new Set()
  for (const url of fatalInfo?.urls ?? []) {
    const clean = redactBrowserDiagnosticUrl(url)
    if (clean) seen.add(clean)
  }
  const fallback = redactBrowserDiagnosticUrl(lastUrl)
  if (fallback) seen.add(fallback)
  return [...seen]
}

/**
 * Open one Bot's browser session inside a dedicated child worker process.
 * If Playwright or Chromium triggers an internal assertion or unhandled rejection,
 * only the worker exits; the Host stays alive, logs the redacted page URL(s),
 * aborts `session.signal`, and transparently restarts a fresh worker on the next tool call.
 */
export async function openIsolatedBotBrowser({
  botId,
  profileRoot,
  downloadDir,
  headless = true,
  playwrightUrl,
  executablePath,
  actionTimeout,
  downloadGraceMs,
  connect,
  getHold,
  onHold,
  subscribeHolds,
  onActivity,
  uploadRoots,
  logger,
  workerEntry = WORKER_ENTRY,
  forkImpl = fork,
}) {
  const hasConnect = typeof connect === 'function'
  const cdpEndpoint = hasConnect ? await connect(botId) : undefined
  if (hasConnect && (typeof cdpEndpoint !== 'string' || cdpEndpoint.trim() === '')) {
    throw new Error('The app browser relay returned an empty CDP endpoint.')
  }
  const useDetachedGroup = process.platform !== 'win32'
  const child = forkImpl(workerEntry, [], {
    execArgv: [],
    env: buildBrowserWorkerEnv(),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization: 'json',
    windowsHide: true,
    ...(useDetachedGroup ? { detached: true } : {}),
  })

  const lifetime = new AbortController()
  let closed = false
  let closing = null
  let intentionalClose = false
  let fatalInfo = null
  let stderrTail = ''
  let currentUrl = ''
  let lastRequestedUrl = ''
  let lastImage = ''
  let hold = null
  let nextReqId = 0
  let unsubscribeHold = null
  const pending = new Map()
  const activeGates = new Map()
  const pendingCbAborts = new Map()
  const childExited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })

  if (child.stderr) {
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      stderrTail += chunk
      if (stderrTail.length > STDERR_TAIL_MAX) {
        stderrTail = stderrTail.slice(-STDERR_TAIL_MAX)
      }
    })
  }

  function send(message) {
    if (!child.connected) return false
    try {
      child.send(message, () => {})
      return true
    } catch {
      return false
    }
  }

  function stopHoldSync() {
    if (!unsubscribeHold) return
    const off = unsubscribeHold
    unsubscribeHold = null
    try { off() } catch {}
  }

  function signalTree(sig) {
    if (child.pid === undefined) return Promise.resolve()
    if (process.platform === 'win32') {
      return new Promise(resolve => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL') } catch {}
          }
          finish()
        }, KILL_GRACE_MS)
        timer.unref?.()
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          })
          killer.once('error', () => {
            if (child.exitCode === null && child.signalCode === null) {
              try { child.kill('SIGKILL') } catch {}
            }
            finish()
          })
          killer.once('exit', finish)
        } catch {
          try { child.kill('SIGKILL') } catch {}
          finish()
        }
      })
    }
    if (useDetachedGroup) {
      try {
        process.kill(-child.pid, sig)
        return Promise.resolve()
      } catch {}
    }
    try { child.kill(sig) } catch {}
    return Promise.resolve()
  }

  function terminateChild({ graceful = false, graceMs = 1_800 } = {}) {
    try { if (child.connected) child.disconnect() } catch {}
    if (child.exitCode !== null || child.signalCode !== null) {
      // Once the worker leader has exited (after running its own Node exit hooks),
      // always reap any surviving POSIX process-group descendants (such as a wedged script-child.js).
      if (child.pid !== undefined && process.platform !== 'win32') {
        return signalTree('SIGKILL')
      }
      return Promise.resolve()
    }
    if (child.pid === undefined) return Promise.resolve()
    let treeKillPromise = Promise.resolve()
    const sendTerm = () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      treeKillPromise = signalTree('SIGTERM')
      if (child.exitCode !== null || child.signalCode !== null) return
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          treeKillPromise = signalTree('SIGKILL')
        }
      }, KILL_GRACE_MS)
      killTimer.unref?.()
      child.once('exit', () => clearTimeout(killTimer))
    }
    if (graceful) {
      const termTimer = setTimeout(sendTerm, graceMs)
      termTimer.unref?.()
      child.once('exit', () => clearTimeout(termTimer))
    } else {
      sendTerm()
    }
    let settleTimer
    return Promise.race([
      childExited.then(() => {
        if (process.platform !== 'win32') {
          return Promise.resolve(treeKillPromise).then(() => signalTree('SIGKILL'))
        }
        return treeKillPromise
      }),
      new Promise(resolve => {
        settleTimer = setTimeout(resolve, (graceful ? graceMs : 0) + KILL_GRACE_MS + 500)
        settleTimer.unref?.()
      }),
    ]).finally(() => clearTimeout(settleTimer))
  }

  function rememberGate(id, gate) {
    activeGates.set(id, gate)
    while (activeGates.size > MAX_RETAINED_GATES) {
      let evicted = false
      for (const oldestId of activeGates.keys()) {
        if (!pending.has(oldestId)) {
          activeGates.delete(oldestId)
          evicted = true
          break
        }
      }
      if (!evicted) break
    }
  }

  function failAllPending(error) {
    for (const [cbId, entry] of pendingCbAborts) {
      pendingCbAborts.delete(cbId)
      entry.controller.abort(error)
    }
    for (const [id, entry] of pending) {
      pending.delete(id)
      entry.cleanup?.()
      entry.reject(error)
    }
    activeGates.clear()
  }

  let postExitTimer = null
  let observedExitCode = null
  let observedExitSignal = null

  const handleWorkerEnd = (code, signal, spawnError, { reapProcessGroup = true } = {}) => {
    if (postExitTimer !== null) {
      clearTimeout(postExitTimer)
      postExitTimer = null
    }
    stopHoldSync()
    if (closed) {
      // If crash handling already finalized when the structured 'fatal' message arrived,
      // still reap any surviving POSIX process-group descendants once the worker exits.
      if (reapProcessGroup && !intentionalClose && child.pid !== undefined && process.platform !== 'win32') {
        void signalTree('SIGKILL')
      }
      return
    }
    closed = true
    if (intentionalClose) {
      const err = new Error('The browser session is closed.')
      failAllPending(err)
      lifetime.abort(err)
      return
    }
    // Reap any surviving POSIX process-group descendants (e.g. wedged standalone Chromium) after crash.
    // On Windows, worker.js reaps its own tree via taskkill while still alive before exit.
    if (reapProcessGroup && child.pid !== undefined && process.platform !== 'win32') void signalTree('SIGKILL')
    const reason = spawnError
      ? redactDiagnosticText(spawnError.message || String(spawnError))
      : summarizeCrash({ fatalInfo, stderrTail, code, signal })
    const urls = collectCrashUrls(fatalInfo, currentUrl || lastRequestedUrl)
    const urlText = urls.length > 0 ? ` while on ${urls.join(', ')}` : ''
    const detail = `The browser worker for ${botId} stopped unexpectedly${urlText} (${reason}). Retry browser_open or your next browser action to restart it.`
    const warn = logger?.warn?.bind(logger) ?? console.warn
    warn('ds-bot: %s', detail)
    if (fatalInfo?.error?.stack) {
      warn('ds-bot: browser worker stack (%s): %s', botId, redactDiagnosticText(fatalInfo.error.stack.split(/\r?\n/u).slice(0, 6).join(' | ')))
    }
    const crashError = new Error(detail)
    failAllPending(crashError)
    lifetime.abort(crashError)
  }

  child.once('error', error => handleWorkerEnd(null, null, error))
  child.once('exit', (code, signal) => {
    observedExitCode = code
    observedExitSignal = signal
    // Allow buffered IPC 'fatal' message and stderr chunks to drain before finalizing crash diagnostics.
    postExitTimer = setTimeout(() => {
      handleWorkerEnd(observedExitCode, observedExitSignal, null)
    }, POST_EXIT_DRAIN_MS)
    postExitTimer.unref?.()
  })
  child.once('close', (code, signal) => {
    handleWorkerEnd(code ?? observedExitCode, signal ?? observedExitSignal, null)
  })

  child.on('message', message => {
    if (!message || typeof message !== 'object') return
    if (message.type === 'fatal') {
      fatalInfo = message
      // Finalize crash state immediately so mount.js evicts the dying worker and awaits
      // trackClosing() instead of caching it during the worker's 1500ms FATAL_CLOSE_TIMEOUT_MS window.
      handleWorkerEnd(null, null, null, { reapProcessGroup: false })
      return
    }
    if (message.type === 'event') {
      if (message.name === 'hold') {
        hold = message.hold ?? null
        onHold?.(message.hold ?? null)
      } else if (message.name === 'activity') {
        onActivity?.()
      } else if (message.name === 'closed') {
        if (intentionalClose) return
        stopHoldSync()
        if (!closed) {
          closed = true
          const err = new Error('The browser session is closed. Retry browser_open to reconnect.')
          failAllPending(err)
          lifetime.abort(err)
        }
        if (!closing) void terminateChild({ graceful: true })
      }
      return
    }
    if (message.type === 'cb-abort') {
      const entry = pendingCbAborts.get(message.cbId)
      if (entry) {
        pendingCbAborts.delete(message.cbId)
        entry.controller.abort(deserializeError(message.error, 'The browser approval was cancelled.'))
      }
      return
    }
    if (message.type === 'cb') {
      const { cbId, callId, name, args = [] } = message
      void (async () => {
        let cbAbort = null
        try {
          let value
          if (name === 'gate') {
            const callEntry = pending.get(callId)
            if (callEntry?.abortError) throw callEntry.abortError
            const gate = activeGates.get(callId)
            if (!gate) throw new Error('The browser approval context for this action is no longer available.')
            cbAbort = new AbortController()
            pendingCbAborts.set(cbId, { callId, controller: cbAbort })
            value = await gate(args[0], cbAbort.signal)
          } else if (name === 'downloadDir') {
            value = typeof downloadDir === 'function' ? await downloadDir() : downloadDir
          } else if (name === 'uploadRoots') {
            value = typeof uploadRoots === 'function' ? await uploadRoots() : undefined
          } else if (name === 'getHold') {
            value = getHold?.() ?? null
          } else if (name === 'handoff') {
            const msg = performHandoff(args[0], args[1], args[2])
            value = { message: msg, hold: activeHoldOf() }
          } else if (name === 'resume') {
            const msg = performResume(args[0])
            value = { message: msg }
          } else {
            throw new Error(`Unknown browser worker callback: ${String(name)}`)
          }
          if (!send({ type: 'cb-reply', cbId, ok: true, value })) {
            send({ type: 'cb-reply', cbId, ok: false, error: serializeError(new TypeError(`Host callback "${name}" returned a non-serializable value.`)) })
          }
        } catch (error) {
          send({ type: 'cb-reply', cbId, ok: false, error: serializeError(error) })
        } finally {
          if (cbAbort) pendingCbAborts.delete(cbId)
        }
      })()
      return
    }
    if (message.type === 'opened' || message.type === 'reply') {
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      entry.cleanup?.()
      if (typeof message.url === 'string' && message.url !== '') currentUrl = message.url
      if (message.hasLastImage) lastImage = typeof message.lastImage === 'string' ? message.lastImage : ''
      if (message.type === 'opened') {
        if (typeof message.result?.url === 'string') currentUrl = message.result.url
        entry.resolve(message.result)
      } else if (message.ok) {
        entry.resolve(message.value)
      } else {
        entry.reject(deserializeError(message.error))
      }
    }
  })

  function requestOpen() {
    const id = `req-${++nextReqId}`
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      const ok = send({
        type: 'open',
        id,
        options: {
          botId,
          profileRoot,
          headless,
          playwrightUrl,
          executablePath,
          actionTimeout,
          downloadGraceMs,
          hasConnect,
          cdpEndpoint,
          hasDownloadDirFn: typeof downloadDir === 'function',
          staticDownloadDir: typeof downloadDir === 'string' ? downloadDir : undefined,
          hasUploadRootsFn: typeof uploadRoots === 'function',
          hasGetHold: typeof getHold === 'function',
          initialHold: getHold?.() ?? null,
          hasOnActivity: typeof onActivity === 'function',
        },
      })
      if (!ok) {
        pending.delete(id)
        reject(new Error('Failed to start browser worker IPC channel.'))
      }
    })
  }

  const activeHoldOf = () => {
    const externalHold = getHold?.()
    if (hold && getHold && externalHold == null) hold = null
    return getHold ? (externalHold ?? null) : hold
  }

  const ready = () => {
    if (closed || fatalInfo !== null) throw new Error('The browser session is closed.')
    const activeHold = activeHoldOf()
    if (activeHold?.by === 'user') throw new Error('The user has taken over this browser. Wait for them to give it back.')
    if (activeHold) throw new Error(`The browser is waiting for the user (${activeHold.reason || 'other'}). Ask them to ${activeHold.note || 'take over'}, then call browser_resume.`)
  }

  function performHandoff(reason, note, origin) {
    ready()
    if (origin?.allowHandoff === false) {
      throw new Error(origin?.handoffHint === 'top-level'
        ? 'Call the top-level browser_handoff tool instead of handoff() inside browser_exec.'
        : 'Browser handoff is unavailable in background tasks or scheduled checks. Finish without handing off or report back in the main chat.')
    }
    const kind = REASONS.has(reason) ? reason : 'other'
    const noteText = String(note ?? '').slice(0, 300)
    hold = { reason: kind, note: noteText }
    onHold?.({ by: 'bot', reason: kind, note: noteText, ...origin })
    send({ type: 'hold-sync', hold: activeHoldOf() })
    const recorded = getHold?.()
    const guidance = origin?.callId !== undefined && recorded && recorded.callId === undefined
      ? 'There is no handoff card in this conversation. Stop calling browser tools now. Tell the user here what you need them to do. After they reply, call browser_resume, then browser_snapshot to check the page.'
      : 'Stop calling browser tools now and ask the user to act; do not call browser_resume until after they reply. Call browser_resume when they have finished.'
    return `Waiting for the user (${kind}). ${noteText || 'Ask them to take over.'} ${guidance}`
  }

  function performResume(origin) {
    if (origin?.allowHandoff === false) {
      throw new Error(origin?.handoffHint === 'top-level'
        ? 'Call the top-level browser_resume tool instead of resume() inside browser_exec.'
        : 'Browser handoff/resume is unavailable in background tasks or scheduled checks.')
    }
    if (getHold?.()?.by === 'user') throw new Error('The user has taken over this browser. Only the user can give it back.')
    hold = null
    onHold?.(null)
    send({ type: 'hold-sync', hold: null })
    return 'The browser is yours again.'
  }

  if (typeof subscribeHolds === 'function') {
    unsubscribeHold = subscribeHolds(nextHold => {
      if (closed) return
      hold = nextHold ?? null
      send({ type: 'hold-sync', hold: nextHold ?? null })
    }) ?? null
  }

  let opened
  try {
    opened = await requestOpen()
  } catch (error) {
    stopHoldSync()
    if (!fatalInfo) intentionalClose = true
    await terminateChild(fatalInfo ? { graceful: true, graceMs: 1_800 } : undefined)
    throw error
  }

  function rpc(method, args = [], { signal, syncHold = true } = {}) {
    if (closed || fatalInfo !== null) return Promise.reject(new Error('The browser session is closed.'))
    if (method === 'open' && typeof args[0] === 'string') lastRequestedUrl = args[0]
    const id = `req-${++nextReqId}`
    const gate = gateScope.getStore()
    if (gate) rememberGate(id, gate)
    return new Promise((resolve, reject) => {
      let onAbort
      const cleanup = () => {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort)
      }
      if (signal) {
        if (signal.aborted) {
          activeGates.delete(id)
          reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'The browser action was aborted.')))
          return
        }
        onAbort = () => {
          const err = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'The browser action was aborted.'))
          const entry = pending.get(id)
          if (entry) entry.abortError = err
          for (const [cbId, cbEntry] of pendingCbAborts) {
            if (cbEntry.callId === id) {
              pendingCbAborts.delete(cbId)
              cbEntry.controller.abort(err)
            }
          }
          send({ type: 'abort', id, error: serializeError(err) })
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      pending.set(id, { resolve, reject, cleanup })
      const ok = send({
        type: 'call',
        id,
        method,
        args: encodeArgs(args),
        hasGate: Boolean(gate),
        ...(syncHold ? { currentHold: activeHoldOf() } : {}),
      })
      if (!ok) {
        pending.delete(id)
        activeGates.delete(id)
        cleanup()
        reject(new Error('The browser session is closed.'))
      }
    })
  }

  return {
    botId: opened.botId,
    userDataDir: opened.userDataDir,
    signal: lifetime.signal,
    headless: Boolean(opened.headless),
    get hold() { return hold },
    get lastImage() { return lastImage },
    takeLastImage() {
      const image = lastImage
      lastImage = ''
      send({ type: 'clear-last-image' })
      return image
    },
    url: () => currentUrl,
    open: url => rpc('open', [url]),
    tabs: () => rpc('tabs'),
    selectTab: index => rpc('selectTab', [index]),
    closeTab: index => rpc('closeTab', [index]),
    snapshotText: options => rpc('snapshotText', [options]),
    snapshotData: options => rpc('snapshotData', [options]),
    hover: ref => rpc('hover', [ref]),
    click: (ref, options) => rpc('click', [ref, options]),
    clickWithOptions: (ref, options) => rpc('clickWithOptions', [ref, options]),
    type: (ref, text, submit = false) => rpc('type', [ref, text, submit]),
    fill: (ref, text) => rpc('fill', [ref, text]),
    select: (ref, values) => rpc('select', [ref, values]),
    press: key => rpc('press', [key]),
    upload: (ref, paths) => rpc('upload', [ref, paths]),
    scroll: (direction = 'down') => rpc('scroll', [direction]),
    back: () => rpc('back'),
    shot: () => rpc('shot'),
    frame: () => rpc('frame', [], { syncHold: false }),
    handoff: (reason, note, origin) => performHandoff(reason, note, origin),
    resume: origin => performResume(origin),
    runScript: (source, origin, signal, options) => rpc('runScript', options === undefined ? [source, origin] : [source, origin, undefined, options], { signal }),
    async close() {
      closing ??= (async () => {
        stopHoldSync()
        if (!fatalInfo) intentionalClose = true
        lastImage = ''
        if (!closed && child.connected) {
          let timer
          try {
            await Promise.race([
              rpc('close').catch(() => {}),
              new Promise(resolve => {
                timer = setTimeout(resolve, CLOSE_TIMEOUT_MS)
                timer.unref?.()
              }),
            ])
          } finally {
            clearTimeout(timer)
          }
        }
        closed = true
        const err = new Error('The browser session is closed.')
        failAllPending(err)
        lifetime.abort(err)
        await terminateChild({ graceful: true, ...(fatalInfo ? { graceMs: 1_800 } : {}) })
      })()
      return closing
    },
  }
}
