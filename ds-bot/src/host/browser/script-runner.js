// Runs a browser_exec body away from the host process. The model writes the body,
// and a page can talk the model into writing anything, so it must not run with the
// host's Node: it would reach secrets.json, the network and every Bot's files with no
// approval card. See script-child.js for what the body can and cannot reach.
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { probePermissionFlag, unpackedAsarPath, workerReadAllowArgs } from '../sandbox-permission.js'

export const SCRIPT_TIMEOUT = 45_000
const MAX_ANSWER_CHARS = 45_000
const MAX_ERROR_CHARS = 8_000
const MAX_STDERR_CHARS = 2_048
const CHILD_MODULE_PATH = fileURLToPath(new URL('./script-child.js', import.meta.url))

export function resolveChildScriptPath(basePath = CHILD_MODULE_PATH, options) {
  return unpackedAsarPath(basePath, options)
}

function boundScriptAnswer(text) {
  if (typeof text !== 'string' || text.length <= MAX_ANSWER_CHARS) return text
  const suffix = `\n[truncated: browser_exec returned ${text.length} chars; capped at ${MAX_ANSWER_CHARS}. Narrow your script output.]`
  return `${text.slice(0, Math.max(0, MAX_ANSWER_CHARS - suffix.length))}${suffix}`
}

function boundScriptError(text) {
  if (typeof text !== 'string' || text.length <= MAX_ERROR_CHARS) return text
  const suffix = '... [truncated]'
  return `${text.slice(0, Math.max(0, MAX_ERROR_CHARS - suffix.length))}${suffix}`
}

// The child sees none of the host's environment (keys, tokens, DSH_HOME). Windows needs
// SystemRoot to start a process; the desktop app's host is Electron run as Node, and so
// must the child be.
function childEnv() {
  const env = {}
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

function childExecArgv() {
  // The host's flags (loaders, --expose-internals) are not the child's.
  // Omit --allow-fs-write, --allow-child-process, and --allow-worker for defense in depth.
  const args = ['--max-old-space-size=128']
  if (probePermissionFlag(childEnv())) {
    args.push('--permission', ...workerReadAllowArgs())
  }
  return args
}

// helpers: name → async function on the host. Only JSON crosses in either direction.
export function runIsolatedScript(body, helpers, { timeout = SCRIPT_TIMEOUT, signal, onTimerControl } = {}) {
  const abortError = () => {
    const reason = signal?.reason
    if (reason instanceof Error) return reason
    return new Error(typeof reason === 'string' && reason ? reason : 'The browser script was aborted.')
  }
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let settled = false
    let child
    let remaining = timeout
    let startedAt = performance.now()
    let pauseDepth = 0
    let timer = null
    const stopChild = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
      const target = child
      try { target.kill('SIGTERM') } catch {}
      if (target.exitCode !== null || target.signalCode !== null) return
      const clear = () => {
        clearTimeout(killTimer)
        target.off?.('exit', clear)
        target.off?.('error', clear)
      }
      const killTimer = setTimeout(() => {
        clear()
        if (target.exitCode === null && target.signalCode === null) {
          try { target.kill('SIGKILL') } catch {}
        }
      }, 2_000)
      killTimer.unref?.()
      target.once('exit', clear)
      target.once('error', clear)
    }
    const end = (settle, value) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener('abort', onAbort)
      stopChild()
      child?.stderr?.destroy()
      settle(value)
    }
    const startTimer = () => {
      if (settled || pauseDepth > 0 || timer !== null) return
      startedAt = performance.now()
      // kill() stops a script that never yields, which a Promise.race cannot.
      timer = setTimeout(() => {
        timer = null
        end(reject, new Error(`Script ran longer than ${timeout / 1000} seconds.`))
      }, Math.max(0, remaining))
    }
    const pause = () => {
      if (settled) return
      pauseDepth += 1
      if (pauseDepth === 1 && timer !== null) {
        clearTimeout(timer)
        timer = null
        remaining = Math.max(0, remaining - Math.max(0, performance.now() - startedAt))
      }
    }
    const resume = () => {
      if (settled || pauseDepth === 0) return
      pauseDepth -= 1
      if (pauseDepth === 0) startTimer()
    }
    onTimerControl?.({ pause, resume })
    const onAbort = () => end(reject, abortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    startTimer()
    try {
      child = fork(resolveChildScriptPath(), [], {
        execArgv: childExecArgv(),
        env: childEnv(),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        serialization: 'json',
        windowsHide: true,
      })
    } catch (error) {
      end(reject, new Error(`Could not start the script: ${error?.message ?? error}`))
      return
    }
    let stderrTail = ''
    child.stderr?.on('data', chunk => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS)
    })
    child.stderr?.on('error', () => {})
    const send = message => {
      try { child.send(message) } catch {}
    }
    child.on('message', async (message) => {
      // Messages already queued when the run ended still arrive; none may act.
      if (settled) return
      if (message?.type === 'done') {
        if (typeof message.error === 'string') end(reject, new Error(boundScriptError(message.error)))
        else if (typeof message.answer === 'string' || message.answer === null) end(resolve, boundScriptAnswer(message.answer))
        else end(reject, new Error('Script produced an answer that is not text.'))
        return
      }
      if (message?.type !== 'call' || typeof message.name !== 'string' || typeof message.args !== 'string') return
      let reply
      try {
        if (!Object.hasOwn(helpers, message.name)) throw new Error(`${message.name} is not a browser helper.`)
        const args = JSON.parse(message.args)
        const value = await helpers[message.name](...(Array.isArray(args) ? args : []))
        const json = JSON.stringify(value)
        reply = { id: message.id, ok: true, value: json === undefined ? null : json }
      } catch (error) {
        reply = { id: message.id, ok: false, error: String(error?.message ?? error) }
      }
      if (!settled) send(reply)
    })
    child.on('error', error => end(reject, new Error(`Script stopped: ${error?.message ?? error}`)))
    child.on('close', (code, exitSignal) => {
      const detail = stderrTail.trim()
      const suffix = detail ? `: ${boundScriptError(detail)}` : '.'
      end(reject, new Error(`Script stopped before it finished (${exitSignal ?? `exit ${code}`})${suffix}`))
    })
    send({ type: 'start', body, names: Object.keys(helpers), wait: timeout })
  })
}
