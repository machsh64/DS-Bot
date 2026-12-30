// Runs one Bot's Playwright browser session in a dedicated restartable child process
// so internal Playwright/CDP assertions or unhandled rejections cannot crash the DSH Host.
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawnSync } from 'node:child_process'
import { gateScope } from './gate.js'
import { openBotBrowser } from './session.js'
import { redactBrowserDiagnosticUrl } from './url-safety.js'

const DISCONNECT_CLOSE_TIMEOUT_MS = 1_500
const FATAL_CLOSE_TIMEOUT_MS = 1_500
const FATAL_EXIT_FALLBACK_MS = 200
const IPC_CLOSE_CODES = new Set(['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ERR_IPC_DISCONNECTED'])

const ALLOWED_METHODS = new Set([
  'open', 'tabs', 'selectTab', 'closeTab', 'snapshotText', 'snapshotData',
  'hover', 'click', 'clickWithOptions', 'type', 'fill', 'select', 'press',
  'upload', 'scroll', 'back', 'shot', 'frame', 'runScript', 'close',
])

let session = null
let openingPromise = null
let openAbortController = null
let sessionClosePromise = null
let syncedHold = null
let lastRequestedUrl = ''
let fatalHandling = false
let shuttingDown = false
let shutdownTimer = null
let shutdownDeadline = 0
let closingByRpc = false
const callIdScope = new AsyncLocalStorage()
let nextCbId = 0
const pendingCallbacks = new Map()
const callAborts = new Map()

function decodeArgs(args) {
  if (!Array.isArray(args)) return []
  return args.map(item => (item && typeof item === 'object' && item.__dsbUndefined === true ? undefined : item))
}

function serializeError(error) {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
      ...(typeof error.stack === 'string' ? { stack: error.stack.slice(0, 4_000) } : {}),
    }
  }
  return { name: 'Error', message: String(error ?? 'Unknown error') }
}

function deserializeError(payload) {
  const err = new Error(payload?.message || 'Browser callback failed.')
  if (typeof payload?.name === 'string' && payload.name) err.name = payload.name
  if (typeof payload?.code === 'string') err.code = payload.code
  return err
}

function send(message, callback) {
  if (!process.connected || typeof process.send !== 'function') {
    callback?.(new Error('The browser host channel is closed.'))
    return false
  }
  try {
    process.send(message, callback ?? (() => {}))
    return true
  } catch (error) {
    callback?.(error instanceof Error ? error : new Error(String(error)))
    return false
  }
}

function safeSessionUrl() {
  try {
    return typeof session?.url === 'function' ? String(session.url() || '') : ''
  } catch {
    return ''
  }
}

function collectDiagnosticUrls() {
  const seen = new Set()
  const add = raw => {
    const clean = redactBrowserDiagnosticUrl(raw)
    if (clean) seen.add(clean)
  }
  add(safeSessionUrl())
  add(lastRequestedUrl)
  return [...seen]
}

function invokeHostCallback(name, args, callId, signal) {
  if (!process.connected) return Promise.reject(new Error('The browser host channel is closed.'))
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'The browser action was aborted.')))
  }
  const cbId = `cb-${++nextCbId}`
  return new Promise((resolve, reject) => {
    let onAbort
    const cleanup = () => {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort)
    }
    const finishResolve = value => { cleanup(); resolve(value) }
    const finishReject = error => { cleanup(); reject(error) }
    pendingCallbacks.set(cbId, { resolve: finishResolve, reject: finishReject })
    if (signal) {
      onAbort = () => {
        const pending = pendingCallbacks.get(cbId)
        if (!pending) return
        pendingCallbacks.delete(cbId)
        const err = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'The browser action was aborted.'))
        send({ type: 'cb-abort', cbId, error: serializeError(err) })
        pending.reject(err)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const ok = send({ type: 'cb', cbId, callId, name, args }, error => {
      if (!error) return
      const pending = pendingCallbacks.get(cbId)
      if (!pending) return
      pendingCallbacks.delete(cbId)
      pending.reject(error)
    })
    if (!ok) {
      const pending = pendingCallbacks.get(cbId)
      if (pending) {
        pendingCallbacks.delete(cbId)
        pending.reject(new Error(`Failed to send browser host callback "${name}".`))
      }
    }
  })
}

function closeSessionOnce(target) {
  if (!target) return Promise.resolve()
  if (!sessionClosePromise) {
    sessionClosePromise = Promise.resolve().then(() => target.close())
    sessionClosePromise.catch(() => {})
  }
  return sessionClosePromise
}

function closeActiveOrOpeningSession() {
  if (session) return closeSessionOnce(session).catch(() => {})
  if (openingPromise) {
    return openingPromise
      .then(opened => closeSessionOnce(opened))
      .catch(() => {})
  }
  return Promise.resolve()
}

function killWindowsTreeBeforeExit() {
  if (process.platform !== 'win32') return
  // On Windows, taskkill /T /F walks the parent-child PID tree while this PID is still alive
  // so wedged standalone Chromium grandchildren are reaped together and do not lock userDataDir.
  // On POSIX, Playwright launches Chromium in its own process group and relies on Node's 'exit'
  // handler to kill it — we must preserve process.exit(1) so that handler runs, while the Host
  // reaps any remaining worker-group descendants externally via process.kill(-child.pid, 'SIGKILL').
  try { spawnSync('taskkill', ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch {}
}

function handleFatal(kind, error) {
  if (fatalHandling) return
  fatalHandling = true
  process.exitCode = 1
  openAbortController?.abort(new Error(`Browser worker ${kind}.`))
  const serialized = serializeError(error)
  const urls = collectDiagnosticUrls()
  const urlPart = urls.length > 0 ? ` [urls: ${urls.join(', ')}]` : ''
  try {
    process.stderr.write(`ds-bot browser worker ${kind}${urlPart}: ${serialized.stack || `${serialized.name}: ${serialized.message}`}\n`)
  } catch {}
  for (const controller of callAborts.values()) controller.abort(new Error(`Browser worker ${kind}.`))
  callAborts.clear()
  const finishExit = () => {
    const closeTask = closeActiveOrOpeningSession()
    // Keep watchdog ref'd so a stalled close after IPC disconnect never drains Node with exitCode 0
    // before killWindowsTreeBeforeExit() and process.exit(1) run.
    const closeTimer = setTimeout(() => {
      try { if (process.connected) process.disconnect() } catch {}
      killWindowsTreeBeforeExit()
      process.exit(1)
    }, FATAL_CLOSE_TIMEOUT_MS)
    void closeTask.finally(() => {
      clearTimeout(closeTimer)
      try { if (process.connected) process.disconnect() } catch {}
      process.exit(1)
    })
  }
  const fallback = setTimeout(finishExit, FATAL_EXIT_FALLBACK_MS)
  send({ type: 'fatal', kind, error: serialized, urls }, () => {
    clearTimeout(fallback)
    finishExit()
  })
}

process.on('unhandledRejection', error => handleFatal('unhandledRejection', error))
process.on('uncaughtException', error => handleFatal('uncaughtException', error))
process.on('error', error => {
  if (error && IPC_CLOSE_CODES.has(error.code)) {
    shutdownAndExit(1_500)
    return
  }
  handleFatal('error', error)
})

function shutdownAndExit(timeoutMs = DISCONNECT_CLOSE_TIMEOUT_MS) {
  if (fatalHandling) return
  const targetDeadline = Date.now() + timeoutMs
  const scheduleTimeout = ms => {
    if (shutdownTimer !== null) clearTimeout(shutdownTimer)
    shutdownDeadline = Date.now() + ms
    shutdownTimer = setTimeout(() => {
      shutdownTimer = null
      try { if (process.connected) process.disconnect() } catch {}
      killWindowsTreeBeforeExit()
      // Non-zero exit signals teardown timeout so POSIX host also reaps worker-group descendants
      // AFTER Node's 'exit' handlers (including Playwright's Chromium-group killer) have run.
      process.exit(1)
    }, ms)
  }
  if (shuttingDown) {
    // If SIGTERM arrives after disconnect with a tighter deadline, shorten the active timer
    // so process.exit(1) fires before the Host escalates to SIGKILL.
    if (shutdownTimer !== null && targetDeadline < shutdownDeadline) {
      scheduleTimeout(Math.max(1, targetDeadline - Date.now()))
    }
    return
  }
  shuttingDown = true
  openAbortController?.abort(new Error('The browser host disconnected.'))
  for (const pending of pendingCallbacks.values()) {
    pending.reject(new Error('The browser host channel disconnected.'))
  }
  pendingCallbacks.clear()
  for (const controller of callAborts.values()) controller.abort(new Error('The browser host disconnected.'))
  callAborts.clear()
  const closeTask = closeActiveOrOpeningSession()
  scheduleTimeout(timeoutMs)
  void closeTask.finally(() => {
    if (shutdownTimer !== null) {
      clearTimeout(shutdownTimer)
      shutdownTimer = null
    }
    process.exit(0)
  })
}

process.on('disconnect', () => shutdownAndExit(DISCONNECT_CLOSE_TIMEOUT_MS))
process.once('SIGTERM', () => shutdownAndExit(1_500))

async function handleOpen(message) {
  const { id, options = {} } = message
  if (fatalHandling || shuttingDown) {
    send({ type: 'reply', id, ok: false, error: serializeError(new Error('The browser session is closing.')) })
    return
  }
  if (session !== null || openingPromise !== null) {
    send({ type: 'reply', id, ok: false, error: serializeError(new Error('Browser worker session is already open.')) })
    return
  }
  if (options.hasConnect && (typeof options.cdpEndpoint !== 'string' || options.cdpEndpoint.trim() === '')) {
    send({ type: 'reply', id, ok: false, error: serializeError(new Error('The app browser relay returned an empty CDP endpoint.')) })
    return
  }
  syncedHold = options.initialHold ?? null
  const controller = new AbortController()
  openAbortController = controller
  const openTask = openBotBrowser({
    botId: options.botId,
    profileRoot: options.profileRoot,
    downloadDir: options.hasDownloadDirFn
      ? () => invokeHostCallback('downloadDir', [], id)
      : options.staticDownloadDir,
    headless: options.headless,
    playwrightUrl: options.playwrightUrl,
    executablePath: options.executablePath,
    actionTimeout: options.actionTimeout,
    downloadGraceMs: options.downloadGraceMs,
    connect: options.hasConnect || (typeof options.cdpEndpoint === 'string' && options.cdpEndpoint !== '')
      ? async () => options.cdpEndpoint
      : undefined,
    getHold: () => syncedHold,
    onHold: hold => {
      syncedHold = hold ?? null
      send({ type: 'event', name: 'hold', hold: hold ?? null })
    },
    onActivity: options.hasOnActivity
      ? () => send({ type: 'event', name: 'activity' })
      : undefined,
    onScriptHandoff: async (reason, note, origin) => {
      const result = await invokeHostCallback('handoff', [reason, note, origin], callIdScope.getStore() ?? null)
      syncedHold = result?.hold ?? syncedHold
      return result?.message ?? ''
    },
    onScriptResume: async (origin) => {
      const result = await invokeHostCallback('resume', [origin], callIdScope.getStore() ?? null)
      syncedHold = null
      return result?.message ?? ''
    },
    uploadRoots: options.hasUploadRootsFn
      ? () => invokeHostCallback('uploadRoots', [], id)
      : undefined,
    signal: controller.signal,
  })
  openingPromise = openTask
  try {
    const opened = await openTask
    if (fatalHandling || shuttingDown) {
      await closeSessionOnce(opened).catch(() => {})
      return
    }
    if (opened.signal?.aborted) {
      const err = serializeError(new Error('The browser closed during initialization.'))
      await closeSessionOnce(opened).catch(() => {})
      send({ type: 'reply', id, ok: false, error: err }, () => shutdownAndExit(1_500))
      return
    }
    session = opened
    opened.signal?.addEventListener('abort', () => {
      if (closingByRpc || shuttingDown || fatalHandling) return
      send({ type: 'event', name: 'closed' }, () => shutdownAndExit(1_500))
    }, { once: true })
    send({
      type: 'opened',
      id,
      result: {
        botId: opened.botId,
        userDataDir: opened.userDataDir,
        headless: Boolean(opened.headless),
        url: safeSessionUrl(),
      },
    })
  } catch (error) {
    if (!fatalHandling && !shuttingDown) {
      send({ type: 'reply', id, ok: false, error: serializeError(error) })
    }
  } finally {
    if (openingPromise === openTask) openingPromise = null
    if (openAbortController === controller) openAbortController = null
  }
}

async function handleCall(message) {
  const { id, method, args = [], hasGate = false, currentHold } = message
  if (currentHold !== undefined) syncedHold = currentHold
  if (fatalHandling || shuttingDown) {
    send({ type: 'reply', id, ok: false, error: serializeError(new Error('The browser session is closing.')), url: '' })
    return
  }
  if (!session) {
    send({ type: 'reply', id, ok: false, error: serializeError(new Error('The browser session is closed.')) })
    return
  }
  if (!ALLOWED_METHODS.has(method) || typeof session[method] !== 'function') {
    send({ type: 'reply', id, ok: false, error: serializeError(new Error(`Unsupported browser session method: ${String(method)}`)) })
    return
  }
  if (method === 'open' && typeof args[0] === 'string') {
    lastRequestedUrl = args[0]
  }
  if (method === 'close') {
    closingByRpc = true
    const hadActiveScripts = callAborts.size > 0
    for (const controller of callAborts.values()) controller.abort(new Error('The browser session is closing.'))
    callAborts.clear()
    for (const pending of pendingCallbacks.values()) {
      pending.reject(new Error('The browser session is closing.'))
    }
    pendingCallbacks.clear()
    const finishCloseExit = () => {
      if (hadActiveScripts && process.platform === 'win32') killWindowsTreeBeforeExit()
      process.exit(0)
    }
    try {
      await closeSessionOnce(session)
      const exitFallback = setTimeout(finishCloseExit, FATAL_EXIT_FALLBACK_MS)
      send({ type: 'reply', id, ok: true, value: undefined, url: '' }, () => {
        clearTimeout(exitFallback)
        finishCloseExit()
      })
    } catch (error) {
      const exitFallback = setTimeout(finishCloseExit, FATAL_EXIT_FALLBACK_MS)
      send({ type: 'reply', id, ok: false, error: serializeError(error), url: '' }, () => {
        clearTimeout(exitFallback)
        finishCloseExit()
      })
    }
    return
  }
  const remoteGate = hasGate
    ? async (action, gateSignal) => invokeHostCallback('gate', [action], id, gateSignal)
    : undefined
  let abortController = null
  const callArgs = decodeArgs(args)
  if (method === 'runScript') {
    abortController = new AbortController()
    callAborts.set(id, abortController)
    callArgs[2] = abortController.signal
  }
  try {
    const value = await callIdScope.run(id, () => gateScope.run(remoteGate, () => session[method](...callArgs)))
    const reply = {
      type: 'reply',
      id,
      ok: true,
      value,
      url: safeSessionUrl(),
    }
    if (method === 'shot' || method === 'runScript') {
      reply.hasLastImage = true
      reply.lastImage = session.lastImage || ''
    }
    if (!send(reply)) {
      send({
        type: 'reply',
        id,
        ok: false,
        error: serializeError(new TypeError(`Browser action "${method}" returned a value that cannot be serialized over IPC.`)),
        url: safeSessionUrl(),
      })
    }
  } catch (error) {
    const errorReply = {
      type: 'reply',
      id,
      ok: false,
      error: serializeError(error),
      url: safeSessionUrl(),
      ...(method === 'shot' || method === 'runScript'
        ? { hasLastImage: true, lastImage: session.lastImage || '' }
        : {}),
    }
    if (!send(errorReply)) {
      send({
        type: 'reply',
        id,
        ok: false,
        error: { name: 'Error', message: 'Browser action failed with an unserializable error.' },
        url: '',
      })
    }
  } finally {
    if (abortController) callAborts.delete(id)
  }
}

process.on('message', message => {
  if (!message || typeof message !== 'object') return
  if (message.type === 'cb-reply') {
    const pending = pendingCallbacks.get(message.cbId)
    if (!pending) return
    pendingCallbacks.delete(message.cbId)
    if (message.ok) pending.resolve(message.value)
    else pending.reject(deserializeError(message.error))
    return
  }
  if (message.type === 'hold-sync') {
    syncedHold = message.hold ?? null
    return
  }
  if (message.type === 'clear-last-image') {
    try { session?.takeLastImage?.() } catch {}
    return
  }
  if (message.type === 'abort') {
    const controller = callAborts.get(message.id)
    if (controller) controller.abort(deserializeError(message.error))
    return
  }
  if (message.type === 'open') {
    void handleOpen(message)
    return
  }
  if (message.type === 'call') {
    void handleCall(message)
  }
})
