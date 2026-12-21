// Runs the Host in plain Node on Linux, Electron's Node mode elsewhere, and owns its lifetime.
// Follows DeepSeek Harness apps/desktop/src/host-process.ts (MIT); see NOTICE.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { buildProbeEnv, isSparseMacPath, mergeLoginShellPath, resolveLoginShellPath } from './login-shell-env.mjs'

const STDERR_TAIL_CHARS = 8 * 1024
const GRACEFUL_STOP_TIMEOUT_MS = 10_000
const FORCE_KILL_TIMEOUT_MS = 5_000
const POST_EXIT_CLOSE_MS = 100
const TASKKILL_TIMEOUT_MS = 5_000
const POST_KILL_CLOSE_MS = 250

// Electron on Linux leaks system glib symbols into sharp's bundled libvips.
export function hostExecutable(runtimeDir, platform = process.platform) {
  return platform === 'linux'
    ? join(runtimeDir, 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
    : process.execPath
}

// The web server prints its launch URL, and the launch token or proxy credentials in it must never surface.
const redact = (text) => {
  let out = text
  if (out.includes('token=')) out = out.replace(/([?&]token=)[^&\s]+/gu, '$1<hidden>')
  if (out.includes('://') && out.includes('@')) out = out.replace(/((?:https?|socks(?:4a?|5h?)?):\/\/)[^/\s"'<>@]+@/giu, '$1<hidden>@')
  return out
}

// Command-line Git config inherited from a parent shell breaks the Bots' terminal tool:
// dsh-subprocess's scrubbedParentEnv() strips GIT_CONFIG_KEY_n but keeps GIT_CONFIG_COUNT
// and GIT_CONFIG_VALUE_n, and git then exits 128 on a missing key (#2291). The whole group
// is dropped at this child-env boundary — as in ds-bot/src/host/git-config-env.js — while
// GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM / GIT_CONFIG_NOSYSTEM stay, and the input is not mutated.
export const scrubHostEnv = (env) => Object.fromEntries(
  Object.entries(env).filter(([key]) => !/^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/iu.test(key)),
)

const hasEnvKey = (env, name, platform = process.platform) => {
  if (platform === 'win32') {
    const upper = name.toUpperCase()
    return Object.keys(env).some((key) => key.toUpperCase() === upper && env[key] !== undefined)
  }
  return env[name] !== undefined
}

// Default PYTHONDONTWRITEBYTECODE=1 for the Host and its tool subprocesses so runtime Python
// imports never write .pyc files into a sealed macOS .app bundle (#2352), while letting an
// explicit caller override (including "0" or "") win.
export const hostChildEnv = (env, platform = process.platform) => {
  const childEnv = { ...scrubHostEnv(env), ELECTRON_RUN_AS_NODE: '1' }
  if (!hasEnvKey(childEnv, 'PYTHONDONTWRITEBYTECODE', platform)) {
    childEnv.PYTHONDONTWRITEBYTECODE = '1'
  }
  return childEnv
}

// The engine's own report of a failure is on the Host's stderr; the error box
// gets its tail with the message so the real cause reaches the user.
export const withLogTail = (message, stderr) => {
  const tail = redact(stderr.trim())
  return tail === '' ? message : `${message}:\n${tail}`
}

export const hostStoppedMessage = (code, signal) => (
  typeof signal === 'string' && signal !== ''
    ? `The DSH Host stopped (exit ${String(code)}, signal ${signal})`
    : `The DSH Host stopped (exit ${String(code)})`
)

const isChildAlive = (child) => child !== undefined && child.exitCode == null && child.signalCode == null

const destroyChildStreams = (child) => {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (stream !== null && stream !== undefined && !stream.destroyed) {
      try { stream.destroy() } catch {}
    }
  }
  if (child.connected) {
    try { child.disconnect() } catch {}
  }
}

const settlesWithin = (promise, ms, signal) => {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => { finish(false) }
    const timer = setTimeout(() => { finish(false) }, Math.max(0, ms))
    signal?.addEventListener('abort', onAbort, { once: true })
    void promise.then(() => { finish(true) }, () => { finish(true) })
  })
}

// On Windows, child.kill() calls TerminateProcess on the parent alone and orphans
// grandchildren holding file locks in the install directory. Terminate the whole
// process tree with taskkill first and fall back to child.kill('SIGKILL') only if
// taskkill fails or times out while the child is still alive.
const killWindowsTree = (child, { spawnKiller = spawn, timeoutMs = TASKKILL_TIMEOUT_MS, isAlive = () => isChildAlive(child) } = {}) => new Promise((resolve) => {
  const fallback = () => {
    if (isAlive()) {
      try { child.kill('SIGKILL') } catch {}
    }
  }
  if (!isAlive()) {
    resolve(true)
    return
  }
  const pid = child.pid
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    fallback()
    resolve(false)
    return
  }
  let killer
  try {
    killer = spawnKiller('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
  } catch {
    fallback()
    resolve(false)
    return
  }
  if (killer === undefined || killer === null || typeof killer.once !== 'function') {
    fallback()
    resolve(false)
    return
  }
  let done = false
  const finish = (ok) => {
    if (done) return
    done = true
    clearTimeout(timer)
    killer.off?.('exit', onExit)
    killer.off?.('close', onClose)
    if (!ok) fallback()
    resolve(ok)
  }
  const onError = () => { finish(false) }
  const onExit = (code) => { finish(code === 0) }
  const onClose = (code) => { finish(code === 0) }
  const timer = setTimeout(() => {
    try { killer.kill?.('SIGKILL') } catch {}
    finish(false)
  }, Math.max(0, timeoutMs))
  if (typeof killer.on === 'function') killer.on('error', onError)
  else killer.once('error', onError)
  killer.once('exit', onExit)
  killer.once('close', onClose)
})

export class HostProcess {
  #options
  #platform
  #child
  #ready
  #exit
  #stderr = ''
  #stopping = false
  #failed = false
  #probeAbort
  #rejectReady
  #stopPromise
  #gracefulAbort
  #messageListeners = new Set()

  /**
   * @param {{ entry: string, cwd: string, env: NodeJS.ProcessEnv, pnpm: string, onFailure: (error: Error) => void, output?: (stream: 'stdout' | 'stderr', text: string) => void, redactOutput?: boolean, resolveLoginPath?: (options: { env: NodeJS.ProcessEnv, signal: AbortSignal }) => Promise<string | undefined>, spawnImpl?: typeof spawn, spawnKiller?: typeof spawn, gracefulStopTimeoutMs?: number, forceKillTimeoutMs?: number, postExitCloseMs?: number, taskkillTimeoutMs?: number, postKillCloseMs?: number }} options
   *   `onFailure` receives the first unexpected failure, also after the Host was ready. `output`
   *   takes the Host's output with the launch token hidden (unless `redactOutput: false`); by default it goes to this process's.
   */
  constructor(options, platform = process.platform) { this.#options = options; this.#platform = platform }

  /**
   * @returns {Promise<{ url: string, injections: unknown[] } | { unreadable: string[] }>} the Host's launch URL
   *   and index injections; for the first-run check, the Sessions it cannot read
   */
  start() {
    this.#ready ??= new Promise((resolve, reject) => {
      this.#rejectReady = reject
      const { env } = this.#options
      const baseEnv = scrubHostEnv(env)
      const childEnv = hostChildEnv(baseEnv, this.#platform)
      if (this.#platform === 'darwin' && isSparseMacPath(baseEnv.PATH)) {
        void this.#probeAndSpawn(baseEnv, childEnv, resolve, reject).catch(reject)
        return
      }
      this.#spawnChild(childEnv, resolve, reject)
    })
    return this.#ready
  }

  async #probeAndSpawn(baseEnv, childEnv, resolve, reject) {
    const { resolveLoginPath = resolveLoginShellPath } = this.#options
    if (this.#stopping) {
      reject(new Error('The DSH Host start was stopped'))
      return
    }
    const probeAbort = new AbortController()
    this.#probeAbort = probeAbort
    let loginPath
    try {
      loginPath = await resolveLoginPath({ env: buildProbeEnv(baseEnv), signal: probeAbort.signal })
    } catch { /* a PATH probe must never fail Host startup */ }
    finally {
      if (this.#probeAbort === probeAbort) this.#probeAbort = undefined
    }
    if (this.#stopping) {
      reject(new Error('The DSH Host start was stopped'))
      return
    }
    if (typeof loginPath === 'string' && loginPath !== '') childEnv.PATH = mergeLoginShellPath(loginPath, baseEnv.PATH)
    this.#spawnChild(childEnv, resolve, reject)
  }

  #spawnChild(childEnv, resolve, reject) {
    const {
      entry,
      cwd,
      env,
      pnpm,
      output = (stream, text) => { process[stream].write(text) },
      redactOutput = true,
      spawnImpl = spawn,
      postExitCloseMs = POST_EXIT_CLOSE_MS,
    } = this.#options
    const child = spawnImpl(hostExecutable(env.DS_BOT_RUNTIME_DIR, this.#platform), ['--expose-internals', entry, pnpm], {
      cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    this.#child = child
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stdout?.on?.('data', (chunk) => { output('stdout', redactOutput ? redact(chunk) : chunk) })
    child.stderr?.on?.('data', (chunk) => {
      output('stderr', redactOutput ? redact(chunk) : chunk)
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_CHARS)
    })
    child.on('message', (message) => {
      for (const listener of this.#messageListeners) listener(message)
      if (message?.type === 'ready') resolve({ url: message.url, injections: message.injections })
      else if (message?.type === 'checked') resolve({ unreadable: message.unreadable })
      else if (message?.type === 'fatal') this.#fail(new Error(withLogTail(message.message, this.#stderr)), reject)
    })

    let exited = false
    let settled = false
    let exitCode = null
    let exitSignal = null
    let postExitTimer
    let resolveExit
    const exitPromise = new Promise((done) => { resolveExit = done })
    const isAlive = () => !exited && isChildAlive(child)

    const settle = (error) => {
      if (settled) return
      settled = true
      exited = true
      clearTimeout(postExitTimer)
      postExitTimer = undefined
      child.off?.('exit', onExit)
      child.off?.('close', onClose)
      destroyChildStreams(child)
      if (this.#child === child) this.#child = undefined
      this.#fail(error, reject)
      resolveExit()
    }

    const settleExit = (code, signal) => {
      settle(new Error(withLogTail(hostStoppedMessage(code, signal), this.#stderr)))
    }

    const onExit = (code, signal) => {
      exited = true
      exitCode = code
      exitSignal = signal
      if (settled) return
      // A detached grandchild inheriting stdout/stderr prevents 'close' from ever firing;
      // allow a brief drain window for buffered stderr before tearing down the pipes.
      postExitTimer = setTimeout(() => {
        settleExit(exitCode, exitSignal)
      }, Math.max(0, postExitCloseMs))
    }

    const onClose = (code, signal) => {
      settleExit(code ?? exitCode, signal ?? exitSignal)
    }

    child.on('error', (error) => { settle(error) })
    child.once('exit', onExit)
    child.once('close', onClose)

    this.#exit = {
      promise: exitPromise,
      isAlive,
      isSettled: () => settled,
      forceSettle: () => {
        if (exited) settleExit(exitCode, exitSignal)
        else settle(new Error('The DSH Host stop timed out'))
      },
    }
  }

  onMessage(listener) { this.#messageListeners.add(listener); return () => this.#messageListeners.delete(listener) }

  send(message) {
    if (!this.#child?.connected) throw new Error('The DSH Host IPC channel is closed')
    this.#child.send(message)
  }

  /**
   * Ask the Host to shut down, then end it if it does not exit in time. With `now`, it is ended
   * at once instead: a start that goes on in another folder has no use for this Host's boot or
   * for an orderly shutdown of its data, which goes away with it.
   */
  stop({ now = false } = {}) {
    if (this.#stopPromise !== undefined) {
      if (now) this.#gracefulAbort?.abort()
      return this.#stopPromise
    }
    const child = this.#child
    const exit = this.#exit
    const probeAbort = this.#probeAbort
    if (child === undefined && probeAbort === undefined) return Promise.resolve()
    this.#stopping = true
    if (probeAbort !== undefined) {
      this.#probeAbort = undefined
      probeAbort.abort()
      if (this.#rejectReady !== undefined) this.#fail(new Error('The DSH Host start was stopped'), this.#rejectReady)
    }
    if (child === undefined || exit === undefined) return Promise.resolve()
    const stopPromise = this.#stopChild(child, exit, { now }).finally(() => {
      if (this.#stopPromise === stopPromise) this.#stopPromise = undefined
      this.#gracefulAbort = undefined
    })
    this.#stopPromise = stopPromise
    return stopPromise
  }

  async #stopChild(child, exit, { now }) {
    const {
      gracefulStopTimeoutMs = GRACEFUL_STOP_TIMEOUT_MS,
      forceKillTimeoutMs = FORCE_KILL_TIMEOUT_MS,
      postExitCloseMs = POST_EXIT_CLOSE_MS,
      taskkillTimeoutMs = TASKKILL_TIMEOUT_MS,
      postKillCloseMs = POST_KILL_CLOSE_MS,
      spawnKiller = spawn,
    } = this.#options

    if (!now && !exit.isSettled() && exit.isAlive()) {
      if (child.connected) {
        try {
          child.send({ type: 'shutdown' }, (error) => {
            if (error && error.code !== 'EPIPE' && error.code !== 'ERR_IPC_CHANNEL_CLOSED') console.error(error)
          })
        } catch {}
      }
      if (!exit.isSettled() && exit.isAlive()) {
        const gracefulAbort = new AbortController()
        this.#gracefulAbort = gracefulAbort
        await settlesWithin(exit.promise, gracefulStopTimeoutMs, gracefulAbort.signal)
        if (this.#gracefulAbort === gracefulAbort) this.#gracefulAbort = undefined
      }
    }

    if (!exit.isSettled() && exit.isAlive()) {
      if (this.#platform === 'win32') {
        const treeKilled = await killWindowsTree(child, {
          spawnKiller,
          timeoutMs: taskkillTimeoutMs,
          isAlive: exit.isAlive,
        })
        if (!exit.isSettled()) {
          if (treeKilled && exit.isAlive()) {
            if (!await settlesWithin(exit.promise, forceKillTimeoutMs) && !exit.isSettled() && exit.isAlive()) {
              try { child.kill('SIGKILL') } catch {}
              await settlesWithin(exit.promise, postKillCloseMs)
            }
          } else {
            await settlesWithin(exit.promise, exit.isAlive() ? postKillCloseMs : postExitCloseMs + 50)
          }
        }
      } else {
        try { child.kill() } catch {}
        if (!exit.isSettled()) {
          if (exit.isAlive()) {
            if (!await settlesWithin(exit.promise, forceKillTimeoutMs) && !exit.isSettled() && exit.isAlive()) {
              try { child.kill('SIGKILL') } catch {}
              await settlesWithin(exit.promise, postKillCloseMs)
            }
          } else {
            await settlesWithin(exit.promise, postExitCloseMs + 50)
          }
        }
      }
    } else if (!exit.isSettled()) {
      await settlesWithin(exit.promise, postExitCloseMs + 50)
    }

    if (!exit.isSettled()) exit.forceSettle()
    if (this.#child === child) this.#child = undefined
  }

  #fail(error, reject) {
    reject(error)
    if (this.#failed || this.#stopping) return
    this.#failed = true
    this.#options.onFailure(error)
  }
}
