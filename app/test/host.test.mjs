// The Host lifecycle in app/src/host.mjs: the exit code is the Host's only report of how it
// ended, and DSH's createProcessShutdown coalesces every shutdown call to the first code it
// sees. These tests pin down, in-process and in real forked children, that a post-boot fatal
// error exits 1 — even when the shell's shutdown arrived first — a graceful stop exits 0, a
// broken IPC channel is never mistaken for a failure, and the entrypoint guard matches its
// own file through symlinks, asar images, and drive-letter casing.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { canonical, serve } from '../src/host.mjs'

// An exact behavioral port of @deepseek-ai/dsh/src/process-shutdown.ts: the package does not
// export it (and Node strips no types under node_modules), so the unit tests drive the same
// coalescing controller through this file. The forked end-to-end tests below exercise the
// real one inside a real boot.
const SHUTDOWN_DOUBLE_SOURCE = `// Exact behavioral port of @deepseek-ai/dsh/src/process-shutdown.ts for the Host tests.
export function createProcessShutdown(dispose, forceExit = (code) => { process.exit(code) }, complete = (code) => { process.exitCode = code }, timeoutMs = 5000) {
  let pending
  let timeout
  let completed = false
  let forceExited = false
  const clearExitTimeout = () => {
    if (timeout !== undefined) clearTimeout(timeout)
  }
  const forceExitOnce = (code) => {
    if (forceExited) return
    forceExited = true
    clearExitTimeout()
    forceExit(code)
  }
  const completeOnce = (code) => {
    if (completed || forceExited) return
    completed = true
    clearExitTimeout()
    complete(code)
  }
  const start = (code, forceAfterDispose) => {
    if (pending !== undefined) return pending
    timeout = setTimeout(() => { forceExitOnce(code) }, timeoutMs)
    pending = Promise.resolve().then(dispose).then(
      () => {
        if (forceAfterDispose) forceExitOnce(code)
        else completeOnce(code)
      },
      () => { forceExitOnce(code) },
    )
    return pending
  }
  return {
    shutdown(code) {
      return start(code, false)
    },
    interrupt(code) {
      if (pending !== undefined) {
        forceExitOnce(code)
        return
      }
      void start(code, true)
    },
  }
}
`

const root = mkdtempSync(join(tmpdir(), 'ds-bot-app-host-'))
after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })

// An unhandled rejection anywhere in this file means the lifecycle leaked one.
const leakedRejections = []
process.on('unhandledRejection', (error) => { leakedRejections.push(error) })
after(() => { assert.deepEqual(leakedRejections, [], 'the Host lifecycle must never leak an unhandled rejection') })

const tick = async (times = 10) => {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => { setImmediate(resolve) })
}

const waitFor = async (check, what, timeoutMs = 10_000) => {
  const until = Date.now() + timeoutMs
  for (;;) {
    if (check()) return
    if (Date.now() > until) throw new Error(`the Host did not ${what}`)
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
}

let createProcessShutdown
let shutdownDoubleUrl
before(async () => {
  const file = join(root, 'shutdown-double.mjs')
  writeFileSync(file, SHUTDOWN_DOUBLE_SOURCE)
  shutdownDoubleUrl = pathToFileURL(file).href
  ;({ createProcessShutdown } = await import(shutdownDoubleUrl))
})

// A process double with the surface serve() uses: the message/disconnect events, the
// connected flag, disconnect() and a writable exitCode.
const fakeProc = ({ connected = true } = {}) => {
  const proc = new EventEmitter()
  proc.connected = connected
  proc.exitCode = undefined
  proc.disconnects = 0
  proc.disconnect = () => {
    proc.disconnects += 1
    proc.connected = false
    proc.emit('disconnect')
  }
  return proc
}

/**
 * The lifecycle around a controlled engine: the boot, the disposal and the shutdown
 * controller are the test's, everything between them — ordering, coalescing, IPC — is the
 * real serve() from src/host.mjs.
 */
const makeHost = ({ finishError, bootError, dispose, sendMessage, connected = true, reportTimeoutMs } = {}) => {
  const proc = fakeProc({ connected })
  const sent = []
  const calls = []
  const disposal = { started: 0, finished: 0 }
  const shutdown = createProcessShutdown(
    async () => {
      disposal.started += 1
      await dispose?.()
      disposal.finished += 1
    },
    (code) => { calls.push(['exit', code]) },
    (code) => { proc.exitCode = code; calls.push(['complete', code]) },
  )
  const boot = async () => {
    if (bootError !== undefined) throw bootError
    return {
      application: Promise.resolve({ shutdown }),
      finish: async () => { if (finishError !== undefined) throw finishError },
    }
  }
  const sender = sendMessage ?? (async (message) => { sent.push(message) })
  const lifecycle = serve(boot, { proc, sendMessage: sender, ...(reportTimeoutMs === undefined ? {} : { reportTimeoutMs }) })
  return { proc, sent, calls, disposal, lifecycle }
}

describe('serve lifecycle with the shutdown controller semantics of DSH', () => {
  test('a post-boot fatal error keeps exit code 1 and sends fatal before any shutdown-complete', async () => {
    const { proc, sent, calls, disposal, lifecycle } = makeHost({ finishError: new Error('engine broke after boot') })
    await waitFor(() => proc.exitCode !== undefined, 'finish')
    await tick()
    assert.equal(proc.exitCode, 1, 'a post-boot fatal error must exit 1')
    assert.equal(disposal.started, 1, 'the fatal stop must dispose the engine')
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 1]])
    const types = sent.map(message => message?.type)
    assert.ok(types.includes('fatal'), 'the shell must learn the fatal error')
    assert.equal(types.includes('shutdown-complete'), false, 'no shutdown-complete may follow a fatal report')
    assert.ok(proc.disconnects >= 1, 'the Host releases its IPC channel')
    await lifecycle.fatal(new Error('repeated')).catch(() => undefined)
  })

  test('a finish failure racing the shell\'s shutdown keeps shutdown(0) from ever being first', async () => {
    let releaseDispose
    const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
    const { proc, sent, calls, disposal } = makeHost({
      finishError: new Error('fatal while the shell\'s shutdown is in flight'),
      dispose: () => disposeGate,
    })
    // The shell's shutdown arrives first, before the finish failure surfaces. The controller
    // is still untouched: stop() settles the run before it may invoke the engine's shutdown,
    // and the run's rejection handler arms the failure one microtask earlier — so the FIRST
    // call DSH's coalescing controller ever sees is already coded 1.
    proc.emit('message', { type: 'shutdown' })
    await waitFor(() => disposal.started === 1, 'start disposal')
    await waitFor(() => sent.some(message => message?.type === 'fatal'), 'report the fatal error')
    releaseDispose()
    await waitFor(() => proc.disconnects >= 1 && proc.exitCode === 1, 'finish the fatal stop')
    await tick()
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 1]],
      'the controller never sees a leading shutdown(0): the failure is armed before it is invoked')
    assert.equal(proc.exitCode, 1, 'the fatal error owns the exit code end to end')
    const types = sent.map(message => message?.type)
    assert.deepEqual(types, ['fatal'],
      'shutdown-complete after a fatal report would read as an orderly end; it is suppressed')
  })

  test('an out-of-band fatal error during graceful disposal suppresses shutdown-complete and keeps exit 1', async () => {
    let releaseDispose
    const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
    const { proc, sent, calls, disposal, lifecycle } = makeHost({ dispose: () => disposeGate })
    await tick()
    // The healthy run is finished, so the shell's shutdown invokes the controller at once;
    // the fatal error arrives from outside the run while disposal is still in flight. That
    // controller is irreversibly coalesced to code 0 — complete(0) cannot be unwritten — but
    // the failure still silences the orderly-end report and re-arms the exit code after the
    // shutdown promise settles.
    proc.emit('message', { type: 'shutdown' })
    await waitFor(() => disposal.started === 1, 'start disposal')
    // fatal() joins the in-flight stop, which is itself waiting on the gated disposal —
    // awaiting it before opening the gate would deadlock, so the gate opens first.
    const fatalCall = lifecycle.fatal(new Error('out-of-band fatal during disposal'))
    await waitFor(() => sent.some(message => message?.type === 'fatal'), 'report the fatal error')
    releaseDispose()
    await fatalCall
    await waitFor(() => proc.disconnects >= 1, 'finish the stop')
    await tick()
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 0]],
      'the in-flight controller stays coalesced to 0, as the real createProcessShutdown does')
    assert.equal(proc.exitCode, 1, 'the re-armed exit code, not complete(0), is the last word the event loop reads')
    const types = sent.map(message => message?.type)
    assert.deepEqual(types, ['fatal'], 'no shutdown-complete may follow a fatal report')
    assert.deepEqual(leakedRejections, [])
  })

  test('a fatal error arriving while stop still awaits the boot is coded into the controller\'s first call', async () => {
    // The shell's shutdown lands while the boot is in flight; the fatal error arrives from
    // outside the run before the boot completes. Because stop() cannot touch the controller
    // until the boot settles, the failure is already armed and the first shutdown call is 1 —
    // even the timeout path of the real createProcessShutdown would then force-exit 1.
    let releaseApplication
    const applicationGate = new Promise((resolve) => { releaseApplication = resolve })
    const proc = fakeProc()
    const sent = []
    const shutdownCodes = []
    const boot = async () => ({
      application: applicationGate,
      finish: async () => {},
    })
    const lifecycle = serve(boot, { proc, sendMessage: async (message) => { sent.push(message) } })
    await tick()
    proc.emit('message', { type: 'shutdown' })
    await tick()
    void lifecycle.fatal(new Error('fatal while the boot is still in flight'))
    releaseApplication({ shutdown: { shutdown: async (code) => { shutdownCodes.push(code) } } })
    await waitFor(() => proc.disconnects >= 1, 'finish the stop')
    await tick()
    assert.deepEqual(shutdownCodes, [1], 'the controller\'s first call is coded 1, never 0')
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(sent.map(message => message?.type), ['fatal'], 'no shutdown-complete after the fatal report')
    assert.deepEqual(leakedRejections, [])
  })

  test('re-entrant fatal() calls coalesce to one report and one shutdown', async () => {
    const { proc, sent, disposal, lifecycle } = makeHost()
    await tick()
    const [first, second] = [lifecycle.fatal(new Error('first')), lifecycle.fatal(new Error('second'))]
    assert.equal(first, second, 'the coalescing promise is handed to every re-entrant caller')
    await first
    await tick()
    assert.deepEqual(sent.map(message => message?.type), ['fatal'], 'the fatal report goes out exactly once')
    assert.equal(disposal.started, 1, 'the engine is disposed exactly once')
    assert.equal(proc.exitCode, 1)
  })

  test('re-entrant fatal() during the fatal send is already armed and coalesced', async () => {
    // The window the reviewer pinned down: fatal() awaits its report while the shell's
    // disconnect lands. The failure was armed synchronously — before that await — so the
    // joining stop can neither emit shutdown-complete nor let exit 0 stand.
    let releaseFatalSend
    const fatalSendGate = new Promise((resolve) => { releaseFatalSend = resolve })
    const sendMessage = async (message) => {
      if (message?.type === 'fatal') await fatalSendGate
    }
    const { proc, sent, calls, lifecycle } = makeHost({ sendMessage })
    await tick()
    const fatalCall = lifecycle.fatal(new Error('fatal reporting while the shell disconnects'))
    await tick()
    assert.equal(proc.exitCode, 1, 'the exit code is armed synchronously, before fatal() first awaits')
    proc.disconnect()
    await tick()
    releaseFatalSend()
    // fatal() awaits the joined stop, so its settling already proves the stop ran to
    // completion — shutdown, the silenced report, and the disconnect included.
    await fatalCall
    await tick()
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 1]],
      'the disconnect\'s stop joins the fatal shutdown; the controller never sees a leading 0')
    assert.deepEqual(sent.filter(message => message?.type === 'shutdown-complete'), [],
      'the disconnect stop observes the armed failure and stays silent')
    assert.deepEqual(leakedRejections, [])
  })

  test('a fatal error before any shutdown message wins the exit code and sends no shutdown-complete after it', async () => {
    const { proc, sent, calls, disposal } = makeHost({ finishError: new Error('fatal first') })
    await waitFor(() => proc.exitCode === 1 && disposal.finished === 1, 'finish the fatal stop')
    // A late shutdown request joins the fatal stop and must not downgrade it.
    proc.emit('message', { type: 'shutdown' })
    await tick()
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 1]])
    const types = sent.map(message => message?.type)
    assert.deepEqual(types, ['fatal'], 'only the fatal report goes out; no misleading shutdown-complete after it')
  })

  test('the entrypoint guard does not boot an engine when the file is imported', () => {
    // This test file imported src/host.mjs at its top: had the guard failed, a real engine
    // boot would have started against the ambient (reset) environment and thrown in the
    // test process. Reaching this assertion at all proves the import booted nothing.
    assert.equal(typeof serve, 'function')
  })

  test('a graceful shutdown of a healthy Host exits 0 with one shutdown-complete', async () => {
    const { proc, sent, calls, disposal } = makeHost()
    await tick()
    proc.emit('message', { type: 'shutdown' })
    await waitFor(() => proc.disconnects >= 1, 'finish the graceful stop')
    assert.equal(proc.exitCode, 0)
    assert.equal(disposal.started, 1)
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 0]])
    assert.deepEqual(sent.map(message => message?.type), ['shutdown-complete'])
  })

  test('a disconnect without a fatal error stops gracefully with exit 0', async () => {
    const { proc, sent, disposal } = makeHost()
    await tick()
    proc.disconnect()
    await waitFor(() => disposal.finished === 1, 'finish the disconnect stop')
    await tick()
    assert.equal(proc.exitCode, 0)
    assert.deepEqual(sent.map(message => message?.type), ['shutdown-complete'])
  })

  test('a boot failure before the engine exists still reports fatal and exits 1', async () => {
    const { proc, sent, disposal } = makeHost({ bootError: new Error('profile will not load') })
    await waitFor(() => proc.exitCode === 1, 'finish the fatal stop')
    await tick()
    assert.equal(disposal.started, 0, 'a boot that failed has nothing to shut down')
    assert.deepEqual(sent.map(message => message?.type), ['fatal'])
    const [fatal] = sent
    assert.equal(fatal.message, 'profile will not load')
    assert.ok(typeof fatal.diagnostic === 'string' && fatal.diagnostic.length > 0)
  })

  test('a Host without IPC still disposes its engine on a fatal error instead of hanging', async () => {
    const { proc, sent, disposal } = makeHost({ connected: false, finishError: new Error('fatal without a channel') })
    await waitFor(() => disposal.finished === 1, 'dispose without IPC')
    await tick()
    assert.equal(proc.exitCode, 1)
    assert.equal(disposal.started, 1, 'the engine is shut down even though no disconnect can arrive')
    assert.deepEqual(sent.map(message => message?.type), ['fatal'], 'the fatal report is attempted on the dead channel')
    assert.equal(proc.disconnects, 0, 'disconnect() is never called on a closed channel')
  })

  test('a failing shutdown-complete send leaks no rejection and the stop still finishes', async () => {
    const sendMessage = async (message) => {
      if (message?.type === 'shutdown-complete') {
        throw Object.assign(new Error('channel is closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' })
      }
    }
    const { proc, disposal, lifecycle } = makeHost({ sendMessage })
    await tick()
    proc.emit('message', { type: 'shutdown' })
    await waitFor(() => disposal.finished === 1, 'finish the stop')
    await tick(20)
    assert.equal(proc.exitCode, 0, 'a send failure must not change the graceful end')
    await lifecycle.stop().then(() => tick(5))
    assert.deepEqual(leakedRejections, [])
  })

  test('a failing fatal send still exits 1 and disposes the engine', async () => {
    const sendMessage = async (message) => {
      if (message?.type === 'fatal') throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' })
    }
    const { proc, disposal } = makeHost({ sendMessage, finishError: new Error('fatal with a dead parent') })
    await waitFor(() => disposal.finished === 1, 'finish the fatal stop')
    await tick(20)
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(leakedRejections, [])
  })

  test('a fatal report write that never settles does not block disposal or the exit', async () => {
    // The backpressured channel in-process: process.send's callback never fires, so the
    // report write's promise never settles. Disposal must start and finish anyway — the
    // write runs concurrently with the stop behind a bounded wait — and the disconnect
    // must follow once the report's bounded wait has elapsed.
    const sendMessage = (message) => {
      if (message?.type === 'fatal') return new Promise(() => {})
      return Promise.resolve()
    }
    const { proc, disposal } = makeHost({ sendMessage, finishError: new Error('fatal behind a backpressured channel'), reportTimeoutMs: 120 })
    await waitFor(() => disposal.finished === 1, 'dispose past the stalled report')
    await waitFor(() => proc.disconnects >= 1, 'disconnect once the report wait elapses')
    await tick()
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(leakedRejections, [])
  })

  test('the fatal report write starts before disposal finishes, not after it', async () => {
    // Concurrency, not just ordering: the report must be IN FLIGHT while disposal is still
    // running — a sequential await of the report ahead of the stop would strand the same
    // backpressured fatal the review reproduced, with disposal never even starting.
    let releaseDispose
    const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
    let fatalWriteStarted = false
    const sendMessage = (message) => {
      if (message?.type === 'fatal') {
        fatalWriteStarted = true
        return new Promise(() => {})
      }
      return Promise.resolve()
    }
    const { proc, disposal } = makeHost({ sendMessage, finishError: new Error('fatal during slow disposal'), dispose: () => disposeGate, reportTimeoutMs: 120 })
    await waitFor(() => disposal.started === 1, 'start disposal')
    assert.equal(fatalWriteStarted, true, 'the report write is already in flight while disposal is still running')
    releaseDispose()
    await waitFor(() => proc.disconnects >= 1, 'finish the fatal stop')
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(leakedRejections, [])
  })

  test('a shutdown-complete write that never settles does not block the disconnect or the exit', async () => {
    // The graceful half of the backpressure review: disposal finishes and the stop reaches
    // its report, whose write never answers. The bounded wait must cut it loose — the
    // disconnect and the process end may not wait on the parent reading again.
    const sendMessage = (message) => {
      if (message?.type === 'shutdown-complete') return new Promise(() => {})
      return Promise.resolve()
    }
    const { proc, disposal } = makeHost({ sendMessage, reportTimeoutMs: 120 })
    await tick()
    proc.emit('message', { type: 'shutdown' })
    await waitFor(() => disposal.finished === 1, 'dispose')
    await waitFor(() => proc.disconnects >= 1, 'disconnect past the stalled shutdown-complete')
    await tick()
    assert.equal(proc.exitCode, 0, 'the graceful end stands; only the courtesy report was abandoned')
    assert.deepEqual(leakedRejections, [])
  })

  test('an error whose inspect and message formatting throw still reports fatal, disposes, and exits 1', async () => {
    // console.error, the message extraction and inspect all run fallible user code: a
    // throwing util.inspect.custom or message getter used to abort fatal() before the
    // coalescing promise existed, leaving the exit code unarmed and the engine undisposed.
    const evil = {
      [inspect.custom]() { throw new Error('inspect custom blows up') },
      get message() { throw new Error('the message getter blows up') },
    }
    const { proc, sent, disposal } = makeHost({ finishError: evil })
    await waitFor(() => disposal.finished === 1 && proc.disconnects >= 1, 'finish the fatal stop')
    await tick()
    assert.equal(proc.exitCode, 1, 'the unprintable error is still a failure')
    const fatal = sent.find(message => message?.type === 'fatal')
    assert.ok(fatal, 'the fatal report still goes out')
    assert.equal(typeof fatal.message, 'string')
    assert.equal(typeof fatal.diagnostic, 'string')
    assert.deepEqual(leakedRejections, [])
  })

  test('a re-entrant fatal() behind an unprintable error still coalesces to one report', async () => {
    // The formatting fallback must not weaken the arming: the coalescing promise exists
    // before any formatting runs, so a second fatal() during the same frame joins the first.
    const evil = { [inspect.custom]() { throw new Error('unprintable') } }
    const { proc, sent, lifecycle } = makeHost()
    await tick()
    const [first, second] = [lifecycle.fatal(evil), lifecycle.fatal(new Error('second'))]
    assert.equal(first, second)
    await first
    await tick()
    assert.equal(sent.filter(message => message?.type === 'fatal').length, 1)
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(leakedRejections, [])
  })
})

describe('the process error listener and the benign IPC teardown', () => {
  const ipcErrors = ['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ERR_IPC_DISCONNECTED']
  for (const code of ipcErrors) {
    test(`a process 'error' event with ${code} is the channel closing, not a crash`, async () => {
      const { proc, sent } = makeHost()
      await tick()
      // Without serve()'s listener this emit would throw: EventEmitter treats 'error'
      // without listeners as an uncaught exception, which is how a concurrently closed IPC
      // pipe used to kill the Host.
      proc.emit('error', Object.assign(new Error('write after end'), { code }))
      await tick(20)
      assert.equal(sent.some(message => message?.type === 'fatal'), false, 'a closing channel is never a fatal error')
      assert.equal(proc.exitCode, undefined, 'the healthy Host keeps running')
      proc.emit('message', { type: 'shutdown' })
      await waitFor(() => proc.disconnects >= 1, 'finish the graceful stop')
      assert.equal(proc.exitCode, 0, 'the Host still ends gracefully')
      assert.deepEqual(leakedRejections, [])
    })
  }

  test('an unexpected process error takes the fatal path instead of crashing past the shell', async () => {
    const { proc, sent, disposal } = makeHost()
    await tick()
    proc.emit('error', Object.assign(new Error('something else entirely'), { code: 'EBADF' }))
    await waitFor(() => disposal.finished === 1, 'finish the fatal stop')
    await tick()
    assert.equal(proc.exitCode, 1, 'a genuine process fault is a fatal error')
    assert.deepEqual(sent.map(message => message?.type), ['fatal'], 'the shell learns the cause')
    assert.deepEqual(leakedRejections, [])
  })

  // A finish() whose ready report hangs on the write: breaking the write is the test's,
  // everything around it — ordering, suppression, the exit code through the real controller
  // semantics — is the real serve().
  const brokenReadyHost = () => {
    let breakWrite
    const write = new Promise((resolve, reject) => { breakWrite = reject })
    const proc = fakeProc()
    const sent = []
    const calls = []
    const shutdown = createProcessShutdown(
      async () => {},
      (code) => { calls.push(['exit', code]) },
      (code) => { proc.exitCode = code; calls.push(['complete', code]) },
    )
    const boot = async (sendMessage) => ({
      application: Promise.resolve({ shutdown }),
      // finish() reports through the lifecycle's sendMessage, exactly as the real bootHost
      // does; the write hangs until the test breaks it the way a closing channel would.
      finish: async () => {
        await sendMessage({ type: 'ready', url: 'http://127.0.0.1:1/', injections: [] })
      },
    })
    const sender = async (message) => {
      sent.push(message)
      if (message?.type === 'ready') await write
    }
    const lifecycle = serve(boot, { proc, sendMessage: sender })
    return { proc, sent, calls, breakWrite, lifecycle }
  }

  test('an IPC-broken ready report during a graceful shutdown is the parent leaving, not a failure', async () => {
    // The exact race from the review: the shell asked for shutdown while finish() was still
    // flushing its ready report, and the closing channel rejects that write. The rejection
    // reaches the run handler with the stop already underway — exit 0, no fatal.
    const { proc, sent, breakWrite } = brokenReadyHost()
    await waitFor(() => sent.some(message => message?.type === 'ready'), 'start the ready report')
    proc.emit('message', { type: 'shutdown' })
    await tick()
    breakWrite(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    await waitFor(() => proc.disconnects >= 1, 'finish the graceful stop')
    await tick(20)
    assert.equal(proc.exitCode, 0, 'a shutdown the shell asked for is not rewritten to a failure')
    assert.equal(sent.some(message => message?.type === 'fatal'), false, 'the broken pipe is not fatal')
    assert.deepEqual(sent.filter(message => message?.type === 'shutdown-complete').length, 1)
    assert.deepEqual(leakedRejections, [])
  })

  test('a ready report rejected on a verifiably closed channel is the disconnect, not a failure', async () => {
    // The write failure can surface before the 'disconnect' event is delivered; the channel
    // is already verifiably gone then, so the rejection is still the parent leaving.
    const { proc, sent, breakWrite, lifecycle } = brokenReadyHost()
    await waitFor(() => sent.some(message => message?.type === 'ready'), 'start the ready report')
    // The channel dies without its event yet: connected flips first, as it does when the
    // pipe itself breaks underneath an in-flight write.
    proc.connected = false
    breakWrite(Object.assign(new Error('channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' }))
    await tick(20)
    assert.equal(sent.some(message => message?.type === 'fatal'), false, 'the dead channel is not fatal')
    proc.disconnect()
    await lifecycle.stop()
    assert.equal(proc.exitCode, 0)
    assert.deepEqual(leakedRejections, [])
  })

  test('an IPC-broken ready report on an intact channel is a real fatal error', async () => {
    // The flip side pins the suppression down: with no stop underway and the channel still
    // open, the shell is alive but will never see its ready — that is a genuine failure.
    const { proc, sent, breakWrite, lifecycle } = brokenReadyHost()
    await waitFor(() => sent.some(message => message?.type === 'ready'), 'start the ready report')
    breakWrite(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    await waitFor(() => sent.some(message => message?.type === 'fatal'), 'report the fatal error')
    await lifecycle.stop()
    assert.equal(proc.exitCode, 1, 'a live shell that can never receive ready must read failure')
    assert.deepEqual(leakedRejections, [])
  })

  test('a non-IPC finish failure surfacing after the graceful stop still exits 1', async () => {
    // Suppression is scoped to the channel closing: a genuine engine failure is never
    // benign. The failure here surfaces only after the graceful stop has already invoked
    // the controller — stop() must not hang on an in-flight finish(), so shutdown(0) is
    // legitimately first — and the out-of-band fatal path is what the exit code then
    // depends on: the fatal report still goes out, the exit code is re-armed after the
    // coalesced controller's complete(0), and the process ends 1. (This is the DSH
    // boundary documented on serve(): only a disposal outliving the controller's timeout
    // could still force-exit 0.)
    let rejectFinish
    const finishGate = new Promise((resolve, reject) => { rejectFinish = reject })
    const shutdownCodes = []
    const proc = fakeProc()
    const sent = []
    const boot = async () => ({
      application: Promise.resolve({ shutdown: { shutdown: async (code) => { shutdownCodes.push(code) } } }),
      finish: async () => { await finishGate },
    })
    serve(boot, { proc, sendMessage: async (message) => { sent.push(message) } })
    await tick()
    proc.emit('message', { type: 'shutdown' })
    await tick()
    rejectFinish(new Error('the engine lost its database'))
    await waitFor(() => proc.disconnects >= 1 && sent.some(message => message?.type === 'fatal'), 'finish the stop')
    await tick()
    assert.equal(proc.exitCode, 1, 'the fatal error owns the exit code in the end')
    assert.deepEqual(shutdownCodes, [0],
      'the controller was already invoked by the graceful stop; the failure is re-armed out of band')
    const types = sent.map(message => message?.type)
    assert.deepEqual(types, ['shutdown-complete', 'fatal'],
      'the stop that predated the failure reports orderly; the failure is still reported after it')
    assert.deepEqual(leakedRejections, [])
  })

  test('an EPIPE finish failure that is not the report write is fatal even on a closed channel', async () => {
    // The engine's own I/O can throw EPIPE too; it merely shares the code with the
    // channel-closing write. Only the report write is tagged, so this rejection must take
    // the fatal path even though the channel is verifiably gone — the shell reads the
    // nonzero exit, which is the truth: the Host did fail.
    const finishError = Object.assign(new Error('the engine lost its own pipe'), { code: 'EPIPE' })
    const { proc, sent, disposal } = makeHost({ connected: false, finishError })
    await waitFor(() => disposal.finished === 1, 'finish the fatal stop')
    await tick()
    assert.equal(proc.exitCode, 1, 'an untagged EPIPE is a fatal error, never the parent leaving')
    assert.deepEqual(sent.map(message => message?.type), ['fatal'])
    assert.deepEqual(leakedRejections, [])
  })

  test('a fatal report send re-entering fatal() synchronously coalesces to one report and one promise', async () => {
    // The seam can call back into the lifecycle from inside the fatal send itself. The
    // coalescing promise must already exist at that point — assigned before the body runs
    // — so the re-entrant call joins the one fatal shutdown instead of starting a second.
    let inner
    let host
    const sender = async (message) => {
      host.sent.push(message)
      if (message?.type === 'fatal') inner ??= host.lifecycle.fatal(new Error('reentrant'))
    }
    host = makeHost({ sendMessage: sender })
    await tick()
    const outer = host.lifecycle.fatal(new Error('original'))
    await waitFor(() => host.sent.some(message => message?.type === 'fatal'), 'send the fatal report')
    assert.equal(inner, outer, 'the re-entrant call is handed the same coalescing promise')
    await outer
    await tick()
    assert.equal(host.sent.filter(message => message?.type === 'fatal').length, 1,
      'the fatal report goes out exactly once')
    assert.equal(host.disposal.started, 1, 'the engine is disposed exactly once')
    assert.equal(host.proc.exitCode, 1)
    assert.deepEqual(leakedRejections, [])
  })
})

describe('the entrypoint canonicalization', () => {
  // The tests build a real symlinked directory holding a real (empty) asar FILE — the
  // archive is a file in production, and the boundary scan must not accept a directory
  // merely named *.asar — so the filesystem itself answers which spelling is canonical.
  // Windows may refuse symlinks without the developer privilege; both spellings fall back
  // to the real directory then, which keeps every assertion true.
  const paths = {}
  before(() => {
    const base = join(root, 'entrypoint')
    const real = join(base, 'real')
    mkdirSync(real, { recursive: true })
    writeFileSync(join(real, 'app.asar'), '')
    writeFileSync(join(real, 'entry.mjs'), '// entry')
    // A directory named *.asar is not an archive: `foo.asar` below is a real directory
    // that happens to wrap a deeper real archive file, and `actual.asar` is the symlink
    // target that inner archive points at.
    mkdirSync(join(real, 'foo.asar'), { recursive: true })
    writeFileSync(join(real, 'actual.asar'), '')
    let innerLinkWorks = false
    try {
      symlinkSync(join(real, 'actual.asar'), join(real, 'foo.asar', 'app.asar'), 'file')
      innerLinkWorks = true
    } catch {}
    const linked = join(base, 'linked')
    let linkWorks = false
    try {
      symlinkSync(real, linked, 'dir')
      linkWorks = true
    } catch {}
    paths.real = real
    paths.linked = linkWorks ? linked : real
    paths.linkWorks = linkWorks
    paths.innerLinkWorks = innerLinkWorks
    paths.realCanonical = realpathSync.native(real)
  })

  test('an entrypoint inside an asar matches through a symlinked parent directory', () => {
    const throughLink = canonical(join(paths.linked, 'app.asar', 'src', 'host.mjs'))
    const direct = canonical(join(paths.realCanonical, 'app.asar', 'src', 'host.mjs'))
    assert.equal(throughLink, direct,
      'the argv[1] spelling through the symlink and the import.meta.url spelling must compare equal')
    if (paths.linkWorks) {
      assert.equal(throughLink.includes(`${sep}linked${sep}`), false,
        'the outer archive resolves with the filesystem\'s own truth, not lexically')
    }
  })

  test('the asar archive itself canonicalizes through the symlinked parent', () => {
    const throughLink = canonical(join(paths.linked, 'app.asar'))
    const direct = canonical(join(paths.realCanonical, 'app.asar'))
    assert.equal(throughLink, direct)
  })

  const foldDrive = (p) => p.replace(/^[A-Za-z]:/u, (drive) => drive.toLowerCase())

  test('a plain file entrypoint still resolves through the symlinked parent', () => {
    const throughLink = canonical(join(paths.linked, 'entry.mjs'))
    const direct = canonical(join(paths.realCanonical, 'entry.mjs'))
    assert.equal(throughLink, direct)
    if (paths.linkWorks) {
      assert.equal(throughLink, foldDrive(realpathSync.native(join(paths.real, 'entry.mjs'))))
    }
  })

  test('an asar path whose archive does not exist falls back to the resolved whole path', () => {
    // No .asar FILE exists anywhere on this path, so there is no archive boundary to
    // split at: the whole spelling resolves lexically, and a relative spelling of the
    // same missing path must canonicalize to the same absolute path — the entrypoint
    // guard compares import.meta.url (always absolute) with argv[1] (however spelled).
    const missing = join(paths.realCanonical, 'missing.asar', 'src', 'host.mjs')
    assert.equal(canonical(missing), canonical(missing), 'unresolvable paths still compare equal to themselves')
    const cwd = process.cwd()
    const relative = join('.', 'missing.asar', 'src', 'host.mjs')
    assert.equal(canonical(relative), canonical(join(cwd, 'missing.asar', 'src', 'host.mjs')),
      'a relative spelling of a missing archive resolves to the same absolute path')
  })

  test('a directory named *.asar does not shadow the real archive file inside it', () => {
    // The scan walks the boundary candidates: `foo.asar` is a directory, so the split
    // must happen at the real archive file inside it. The inner archive is a symlink
    // here, which makes the boundary observable: realpath at the correct boundary
    // resolves it to `actual.asar`, while a blind split at the directory's name would
    // keep the `app.asar` spelling in the path.
    if (!paths.innerLinkWorks) return
    const input = join(paths.real, 'foo.asar', 'app.asar', 'src', 'host.mjs')
    assert.equal(canonical(input), foldDrive(join(paths.realCanonical, 'actual.asar', 'src', 'host.mjs')),
      'the split happens at the real archive file, resolved with the filesystem\'s own truth')
  })

  test('the canonical form of a real file is its realpath, with the drive letter folded', () => {
    // macOS spells the temp dir through the /var -> /private/var symlink, so the lexical
    // input and the filesystem's truth genuinely differ here; Linux and Windows hand back
    // an already-real path. Either way canonical() must land on the real realpath — this
    // exercises the real filesystem behavior the entrypoint guard relies on.
    const file = join(paths.real, 'entry.mjs')
    const real = foldDrive(realpathSync.native(file))
    assert.equal(canonical(file), real)
  })

  test('windows drive-letter casing folds to one spelling on both sides', () => {
    if (process.platform === 'win32') {
      const realEntry = realpathSync.native(join(paths.real, 'entry.mjs'))
      const upper = realEntry[0].toUpperCase() + realEntry.slice(1)
      const lower = realEntry[0].toLowerCase() + realEntry.slice(1)
      assert.equal(canonical(upper), canonical(lower), 'c:\\ and C:\\ are the same file')
      const asar = join(paths.realCanonical, 'app.asar', 'src', 'host.mjs')
      assert.equal(canonical(asar[0].toUpperCase() + asar.slice(1)), canonical(asar[0].toLowerCase() + asar.slice(1)),
        'the drive fold applies to asar spellings too')
    } else {
      // The fold is exercised on every platform through the win32 resolution path.
      const upper = canonical('C:\\App\\app.asar\\src\\host.mjs', 'win32')
      const lower = canonical('c:\\App\\app.asar\\src\\host.mjs', 'win32')
      assert.equal(upper, lower, 'the comparison never depends on how the shell spelled the launch')
      assert.equal(upper.startsWith('c:'), true, 'both sides fold to lowercase')
    }
  })

  test('windows spellings compare equal across separators and drive casing', () => {
    // `C:/App/app.asar/src/host.mjs` and `c:\App\app.asar\src\host.mjs` are the same
    // file; on non-Windows hosts these paths exist nowhere, so the exercise is the
    // lexical win32 resolution — which must still normalize both to one spelling,
    // including the separators the win32 joiner emits when an archive boundary is found.
    const forward = canonical('C:/App/app.asar/src/host.mjs', 'win32')
    const backward = canonical('c:\\App\\app.asar\\src\\host.mjs', 'win32')
    assert.equal(forward, backward, 'separator style and drive casing never decide the comparison')
    assert.equal(forward, 'c:\\App\\app.asar\\src\\host.mjs', 'the win32 resolution normalizes both to backslashes')
    const mixed = canonical('C:/App\\app.asar/src\\host.mjs', 'win32')
    assert.equal(mixed, forward, 'mixed separators in one spelling fold the same way')
  })
})

// The same lifecycle in real forked children: actual process exit codes, actual IPC channels,
// and the real wiring of process.exitCode that no in-process double can prove.
const appDir = dirname(dirname(fileURLToPath(import.meta.url)))
const hostUrl = pathToFileURL(join(appDir, 'src', 'host.mjs')).href

const fixtureSource = () => `// The Host fixture: a controlled engine behind the real serve() of src/host.mjs,
// in a real child process with a real IPC channel.
import { writeSync } from 'node:fs'
import { inspect } from 'node:util'
import { serve } from ${JSON.stringify(hostUrl)}
import { createProcessShutdown } from ${JSON.stringify(shutdownDoubleUrl)}

const mode = process.env.HOST_FIXTURE_MODE
let unhandled = 0
process.on('unhandledRejection', (error) => {
  unhandled += 1
  process.stderr.write('UNHANDLED ' + String(error && error.stack || error) + '\\n')
})
process.on('beforeExit', () => {
  try {
    writeSync(1, JSON.stringify({ unhandled, exitedAt: Date.now() }) + '\\n')
  } catch {}
})

const realSend = (message) => new Promise((resolve, reject) => {
  if (!process.connected || process.send === undefined) { resolve(); return }
  process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
})
// The channel can close concurrently with a write; sendMessage here fails exactly the way
// process.send then does — 'epipe' breaks the shutdown-complete report, 'ready-epipe' the
// ready report, each through the same seam the real bootHost reports with. Every other mode
// runs the serve() default, exactly as the production entrypoint does: the real send over
// the real channel, where a serialization failure is a synchronous throw out of
// process.send and only what the write callback delivers is a transport error.
const sendMessage = mode === 'epipe'
  ? async (message) => {
      if (message?.type === 'shutdown-complete') {
        throw Object.assign(new Error('write after end'), { code: 'ERR_IPC_CHANNEL_CLOSED' })
      }
      return realSend(message)
    }
  : mode === 'ready-epipe'
    ? async (message) => {
        if (message?.type === 'ready') {
          throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
        }
        return realSend(message)
      }
    : undefined

let fail
const failing = new Promise((resolve, reject) => { fail = reject })
let finishNow
const finishGate = new Promise((resolve) => { finishNow = resolve })
process.on('message', (message) => {
  if (message?.type === 'fail-now') fail(new Error('simulated post-boot fatal'))
  if (message?.type === 'finish-now') finishNow()
})

const shutdown = createProcessShutdown(async () => {
  await new Promise(resolve => { setTimeout(resolve, Number(process.env.HOST_FIXTURE_DISPOSE_MS || '30')) })
})
// The boot receives the lifecycle's own sendMessage — exactly what the real bootHost gets —
// so finish() reports through the same channel a test can break. 'race' is a boot-phase
// fatal the parent triggers with fail-now; HOST_FIXTURE_GATE_FINISH holds finish() open
// until finish-now so the parent can land its shutdown first; HOST_FIXTURE_READY_DELAY_MS
// delays the report past a parent's disconnect. 'hung' never settles — the stopped Host
// must exit anyway. 'sync-spin' burns CPU inside finish(), the way engine work between the
// boot and the ready report can block the event loop while the parent disconnects.
// 'nonipc-epipe' throws an EPIPE of the engine's own — a failure that only shares its code
// with the channel closing — after the parent has already disconnected. 'tojson-epipe'
// reports through a message whose toJSON throws a close-coded error: the serialization
// fails synchronously inside process.send before the write ever reaches the transport,
// the way a broken report payload does in production. 'evil-error' fails with an object
// whose util.inspect.custom throws — an error nothing may safely even LOOK at.
const boot = async (report) => ({
  application: Promise.resolve({ shutdown }),
  finish: async () => {
    // The filler floods the channel ahead of the report writes: the parent stops reading
    // (its event loop is spinning), the kernel buffer fills, and every following write
    // backpressures — process.send's callback never fires for the reports that matter.
    const fillBytes = Number(process.env.HOST_FIXTURE_FILL_BYTES || '0')
    if (fillBytes > 0) process.send({ type: 'filler', pad: 'y'.repeat(fillBytes) }, () => {})
    if (mode === 'fatal') throw new Error('simulated post-boot fatal')
    if (mode === 'evil-error') {
      const evil = new Error('unprintable')
      Object.defineProperty(evil, 'message', { get() { throw new Error('the message getter blows up') } })
      Object.defineProperty(evil, inspect.custom, { value() { throw new Error('inspect custom blows up') } })
      throw evil
    }
    if (mode === 'evil-code-getter') {
      const evil = new Error('throwing code getter')
      Object.defineProperty(evil, 'code', { get() { throw new Error('the code getter blows up') } })
      throw evil
    }
    if (mode === 'large-fatal') {
      throw new Error('x'.repeat(64 * 1024))
    }
    if (mode === 'race') {
      await failing
      return
    }
    if (mode === 'hung') {
      await new Promise(() => {})
      return
    }
    if (mode === 'nonipc-epipe') {
      await new Promise(resolve => { setTimeout(resolve, Number(process.env.HOST_FIXTURE_FAIL_DELAY_MS || '150')) })
      throw Object.assign(new Error('the engine lost its own pipe'), { code: 'EPIPE' })
    }
    if (process.env.HOST_FIXTURE_GATE_FINISH === '1') await finishGate
    const spinMs = Number(process.env.HOST_FIXTURE_SYNC_SPIN_MS || '0')
    if (mode === 'sync-spin' || spinMs > 0) {
      const until = Date.now() + (spinMs || 500)
      while (Date.now() < until) {}
    }
    const delay = Number(process.env.HOST_FIXTURE_READY_DELAY_MS || '0')
    if (delay > 0) await new Promise(resolve => { setTimeout(resolve, delay) })
    // Observability for the disconnect-during-synchronous-work test: the write must be
    // attempted while 'connected' still reads true and then genuinely fail on the dying
    // channel — a short-circuit on an already-observed close would prove nothing about
    // the lifecycle's ordering. (String concatenation only: this source lives inside a
    // template literal.)
    process.stderr.write('report-attempt connected=' + String(process.connected) + '\\n')
    const readyMessage = mode === 'tojson-epipe'
      ? {
          type: 'ready', url: 'http://127.0.0.1:1/', injections: [],
          toJSON() { throw Object.assign(new Error('the payload cannot be serialized'), { code: 'EPIPE' }) },
        }
      : { type: 'ready', url: 'http://127.0.0.1:1/', injections: [] }
    try {
      await report(readyMessage)
    } catch (error) {
      process.stderr.write('report-failed code=' + String(error && error.code) + '\\n')
      throw error
    }
  },
})
serve(boot, sendMessage === undefined ? {} : { sendMessage })
process.send?.({ type: 'fixture-up' })
`

let fixtureDir
before(() => {
  fixtureDir = join(root, 'fixture')
  mkdirSync(fixtureDir, { recursive: true })
  writeFileSync(join(fixtureDir, 'host-fixture.mjs'), fixtureSource())
})

/**
 * Run the fixture child to its real exit.
 * @param {(child: import('node:child_process').ChildProcess) => Promise<void> | void} act what the parent does once the fixture is up
 */
const runFixture = async (t, { mode, act, env = {} }) => {
  const child = spawn(process.execPath, [join(fixtureDir, 'host-fixture.mjs')], {
    env: { ...process.env, HOST_FIXTURE_MODE: mode, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const messages = []
  child.on('message', message => { messages.push(message) })
  const up = waitFor(() => messages.some(message => message?.type === 'fixture-up'), 'start')
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`the fixture child did not exit within 20s; stderr: ${stderr}`))
    }, 20_000)
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve([code, signal]) })
  })
  await up
  await act?.(child)
  const [code, signal] = await exited
  await tick()
  const reportLine = stdout.trim().split('\n').filter(Boolean).pop() ?? ''
  let report = {}
  try { report = JSON.parse(reportLine) } catch {}
  return { code, signal, messages, report, stderr, stdout }
}

describe('the Host lifecycle in real forked children', () => {
  test('a post-boot fatal error exits the process with code 1 and reports fatal', async (t) => {
    const { code, messages, report, stderr } = await runFixture(t, { mode: 'fatal' })
    assert.equal(code, 1, `a post-boot fatal error must exit 1 (stderr: ${stderr.slice(-500)})`)
    assert.equal(messages.some(message => message?.type === 'fatal'), true, 'the shell receives the fatal report')
    assert.equal(messages.some(message => message?.type === 'shutdown-complete'), false,
      'no shutdown-complete may follow a fatal report')
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
  })

  test('a graceful shutdown message exits the process with code 0', async (t) => {
    const { code, report, stderr } = await runFixture(t, {
      mode: 'graceful',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.send({ type: 'shutdown' })
      },
    })
    assert.equal(code, 0, `a graceful stop must exit 0 (stderr: ${stderr.slice(-500)})`)
    assert.equal(report.unhandled, 0)
  })

  test('a fatal error racing a graceful shutdown still exits the process with code 1', async (t) => {
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'race',
      env: { HOST_FIXTURE_DISPOSE_MS: '150' },
      act: async (child) => {
        child.send({ type: 'shutdown' })
        await new Promise(resolve => { setTimeout(resolve, 40) })
        child.send({ type: 'fail-now' })
      },
    })
    assert.equal(code, 1, `a fatal error during a graceful stop must exit 1 (stderr: ${stderr.slice(-500)})`)
    assert.ok(messages.some(message => message?.type === 'fatal'), 'the shell receives the fatal report')
    assert.equal(report.unhandled, 0)
  })

  test('a parent disconnect without a fatal error exits the process with code 0', async (t) => {
    const { code, report, stderr } = await runFixture(t, {
      mode: 'graceful',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.disconnect()
      },
    })
    assert.equal(code, 0, `a bare disconnect must exit 0 (stderr: ${stderr.slice(-500)})`)
    assert.equal(report.unhandled, 0)
  })

  test('a shutdown-complete send failing with ERR_IPC_CHANNEL_CLOSED leaks no unhandled rejection', async (t) => {
    const { code, report, stderr } = await runFixture(t, {
      mode: 'epipe',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.send({ type: 'shutdown' })
      },
    })
    assert.equal(code, 0, `a failed shutdown-complete send must not change the graceful end (stderr: ${stderr.slice(-500)})`)
    assert.equal(report.unhandled, 0, `the child reported ${String(report.unhandled)} unhandled rejections; stderr: ${stderr.slice(-500)}`)
    assert.equal(stderr.includes('UNHANDLED'), false)
  })

  test('a hung finish() does not block a shutdown message from exiting the process', async (t) => {
    // The regression from the review: finish() never settles — a stalled report write,
    // slow I/O, anything — and the stop used to await it before touching the engine's
    // controller, so no shutdown call ever started and no force-exit timeout ever ran.
    // The stop must invoke the controller without the run: disposal finishes, the process
    // drains and exits 0 promptly — the 20s fixture timeout failing is exactly what the
    // old behavior did here.
    const startedAt = Date.now()
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'hung',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.send({ type: 'shutdown' })
      },
    })
    assert.equal(code, 0, `a hung finish() must not strand the shutdown (stderr: ${stderr.slice(-500)})`)
    assert.ok(Date.now() - startedAt < 15_000, 'the exit is prompt, not the fixture timeout')
    assert.equal(messages.some(message => message?.type === 'shutdown-complete'), true)
    assert.equal(messages.some(message => message?.type === 'fatal'), false)
    assert.equal(report.unhandled, 0)
  })

  test('a hung finish() does not block a parent disconnect from exiting the process', async (t) => {
    const { code, report, stderr } = await runFixture(t, {
      mode: 'hung',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.disconnect()
      },
    })
    assert.equal(code, 0, `a hung finish() must not strand the disconnect stop (stderr: ${stderr.slice(-500)})`)
    assert.equal(report.unhandled, 0)
  })

  test('a parent disconnect during synchronous work in finish() exits 0', async (t) => {
    // The exact ordering the review pinned down: engine work between the boot and the
    // ready report can block the event loop, so the parent's disconnect is delivered
    // while the child cannot observe it. When the loop turns again, finish() writes its
    // report onto the dying channel while `connected` still reads true, the write fails
    // with EPIPE a turn BEFORE 'disconnect' is emitted — and the rejection is still the
    // parent leaving, not a failure: exit 0, no fatal report.
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'sync-spin',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.disconnect()
      },
    })
    assert.equal(code, 0, `the disconnect underneath the ready write must exit 0 (stderr: ${stderr.slice(-500)})`)
    assert.match(stderr, /report-attempt connected=true/u,
      'the report write was attempted while `connected` still read true — the ordering the review pinned down')
    assert.match(stderr, /report-failed code=(EPIPE|ERR_IPC_CHANNEL_CLOSED|ERR_IPC_DISCONNECTED)/u,
      'the write genuinely failed on the dying channel rather than short-circuiting on an observed close')
    assert.equal(messages.some(message => message?.type === 'fatal'), false,
      'a report write broken by the closing channel is never a fatal error')
    assert.equal(report.unhandled, 0)
  })

  test('an engine EPIPE after the parent disconnected is fatal and exits 1', async (t) => {
    // The channel is verifiably gone, yet this EPIPE is the engine's own failure — it is
    // not the report write — so it must not be swept up as the parent leaving. The shell
    // reads the nonzero exit, which is the truth: the Host failed.
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'nonipc-epipe',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.disconnect()
      },
    })
    assert.equal(code, 1, `an engine EPIPE must exit 1 even with the channel closed (stderr: ${stderr.slice(-500)})`)
    assert.equal(report.unhandled, 0)
    assert.equal(messages.some(message => message?.type === 'fatal'), false,
      'the report write short-circuits on the dead channel; the exit code is the report')
  })

  test('a ready report broken with EPIPE during a graceful shutdown exits 0 instead of fatal', async (t) => {
    // The review's benign race end to end: the write of the ready report fails the way a
    // closing channel fails it, with the shell's shutdown already underway — the rejection
    // must not turn the orderly stop into exit 1. The disposal is stretched so the stop is
    // still in flight when the gated finish() writes its broken report: the stop no longer
    // waits for finish(), so without the stretch the child would already have disconnected.
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'ready-epipe',
      env: { HOST_FIXTURE_GATE_FINISH: '1', HOST_FIXTURE_DISPOSE_MS: '300' },
      act: async (child) => {
        child.send({ type: 'shutdown' })
        await new Promise(resolve => { setTimeout(resolve, 40) })
        child.send({ type: 'finish-now' })
      },
    })
    assert.equal(code, 0, `the broken ready write must not rewrite the graceful stop to 1 (stderr: ${stderr.slice(-500)})`)
    assert.equal(messages.some(message => message?.type === 'fatal'), false, 'no fatal report for the parent leaving')
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
  })

  test('a ready report broken with EPIPE on an intact channel is a real fatal error', async (t) => {
    // The same write failure without any stop underway: the shell is alive but can never
    // receive its ready — the Host must report fatal and exit 1.
    const { code, messages, report, stderr } = await runFixture(t, { mode: 'ready-epipe' })
    assert.equal(code, 1, `an undeliverable ready on a live channel must exit 1 (stderr: ${stderr.slice(-500)})`)
    assert.equal(messages.some(message => message?.type === 'fatal'), true, 'the shell learns the cause')
    assert.equal(messages.some(message => message?.type === 'shutdown-complete'), false)
    assert.equal(report.unhandled, 0)
  })

  test('a parent disconnect while the ready report is still pending exits 0', async (t) => {
    // finish() only writes its report after the channel is already gone; the write short-
    // circuits on the dead channel, the run completes, and the disconnect's stop ends 0.
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'graceful',
      env: { HOST_FIXTURE_READY_DELAY_MS: '200' },
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.disconnect()
      },
    })
    assert.equal(code, 0, `a disconnect ahead of the ready report must exit 0 (stderr: ${stderr.slice(-500)})`)
    assert.equal(messages.some(message => message?.type === 'fatal'), false)
    assert.equal(report.unhandled, 0)
  })

  // The exact reproduction from the review: the parent is alive but stops reading the IPC
  // channel — its event loop spins — so the kernel buffer fills and process.send's callback
  // for the report writes NEVER fires. The child floods the channel ahead of time so even
  // the small fatal/shutdown-complete reports are queued behind megabytes of filler. The
  // lifecycle's bounded report wait must cut the writes loose: disposal runs concurrently
  // with the report, and disconnect() tears the channel down — Node completes the queued
  // write callbacks rather than waiting out the flush — so the process exits while the
  // parent is still not reading. `spinEnd` is the parent's clock when it resumes reading;
  // the child's beforeExit timestamp must be earlier, proving the exit did not wait for
  // the parent.
  const spinParent = async (ms) => {
    const until = Date.now() + ms
    while (Date.now() < until) {}
    return Date.now()
  }

  test('a fatal error behind a backpressured IPC channel disposes and exits 1 before the parent reads again', async (t) => {
    let spinEnd
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'fatal',
      env: { HOST_FIXTURE_FILL_BYTES: String(8 * 1024 * 1024), HOST_FIXTURE_DISPOSE_MS: '50' },
      act: async () => { spinEnd = await spinParent(2200) },
    })
    assert.equal(code, 1, `the backpressured fatal must still exit 1 (stderr: ${stderr.slice(-500)})`)
    assert.equal(typeof report.exitedAt, 'number', 'the child reached its own exit')
    assert.ok(report.exitedAt < spinEnd,
      `the child exited at ${report.exitedAt} while the parent only resumed reading at ${spinEnd} — the exit never waited on the channel draining`)
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
    assert.equal(messages.some(message => message?.type === 'shutdown-complete'), false)
  }, { timeout: 30_000 })

  test('a graceful shutdown behind a backpressured IPC channel exits 0 before the parent reads again', async (t) => {
    let spinEnd
    const { code, report, stderr } = await runFixture(t, {
      mode: 'graceful',
      env: { HOST_FIXTURE_FILL_BYTES: String(8 * 1024 * 1024), HOST_FIXTURE_DISPOSE_MS: '50' },
      act: async (child) => {
        child.send({ type: 'shutdown' })
        spinEnd = await spinParent(2200)
      },
    })
    assert.equal(code, 0, `the backpressured graceful stop must still exit 0 (stderr: ${stderr.slice(-500)})`)
    assert.equal(typeof report.exitedAt, 'number', 'the child reached its own exit')
    assert.ok(report.exitedAt < spinEnd,
      `the child exited at ${report.exitedAt} while the parent only resumed reading at ${spinEnd} — the disconnect never waited on the channel draining`)
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
  }, { timeout: 30_000 })

  test('a serialization failure throwing EPIPE on a closing channel is fatal, never the parent leaving', async (t) => {
    // The report payload's toJSON throws a close-coded error: process.send serializes
    // SYNCHRONOUSLY, before the write ever reaches the transport, so the error never
    // passes through the channel's write callback and is never tagged. The channel IS
    // closing underneath — the parent disconnected while the child's event loop was
    // spinning — so had the error been misread as the transport's, the benign path would
    // have applied and the child would exit 0. Instead the failure of the report's own
    // content is a genuine fatal error: the shell is told and the exit is 1.
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'tojson-epipe',
      env: { HOST_FIXTURE_SYNC_SPIN_MS: '400' },
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 100) })
        child.disconnect()
      },
    })
    assert.equal(code, 1, `a serialization failure must exit 1 even on a closing channel (stderr: ${stderr.slice(-500)})`)
    assert.match(stderr, /report-failed code=EPIPE/u,
      'the write path genuinely attempted the serialization that threw')
    assert.equal(messages.some(message => message?.type === 'fatal'), false,
      'the channel is dead, so the fatal report short-circuits; the exit code is the report')
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
  })

  test('an error whose inspect.custom and message getter throw still reports fatal, disposes, and exits 1', async (t) => {
    // A maliciously unprintable error end to end: console.error, the message extraction
    // and inspect all throw on it. The Host must still arm the exit code, send the fatal
    // report with the plain-string fallbacks, dispose the engine, and exit 1 — none of
    // the formatting may abort the failure path.
    const { code, messages, report, stderr } = await runFixture(t, { mode: 'evil-error' })
    assert.equal(code, 1, `the unprintable fatal error must exit 1 (stderr: ${stderr.slice(-500)})`)
    const fatal = messages.find(message => message?.type === 'fatal')
    assert.ok(fatal, 'the fatal report goes out even though the error cannot be printed')
    assert.equal(fatal.message, 'Unprintable fatal error', 'the message extraction fell back to a plain string')
    assert.equal(fatal.diagnostic, 'Unprintable fatal error', 'the diagnostic fell back to a plain string')
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
  })

  test('an error whose code getter throws still reports fatal, disposes, and exits 1', async (t) => {
    const { code, messages, report, stderr } = await runFixture(t, { mode: 'evil-code-getter' })
    assert.equal(code, 1, `throwing code getter must not swallow fatal handling (stderr: ${stderr.slice(-500)})`)
    const fatal = messages.find(message => message?.type === 'fatal')
    assert.ok(fatal, 'the fatal report goes out even when reading error.code throws')
    assert.equal(fatal.message, 'throwing code getter')
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
  })

  test('fast disposal does not disconnect IPC before a 64 KiB fatal report flushes', async (t) => {
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'large-fatal',
      env: { HOST_FIXTURE_DISPOSE_MS: '0' },
    })
    assert.equal(code, 1, `large fatal error must exit 1 (stderr: ${stderr.slice(-500)})`)
    const fatal = messages.find(message => message?.type === 'fatal')
    assert.ok(fatal, 'the shell must receive the 64 KiB fatal report even when disposal finishes immediately')
    assert.equal(fatal.message.length, 64 * 1024)
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
  })
})

// End to end against the real engine: the REAL createProcessShutdown of the booted profile is
// the controller under test, and the child process exit code is read off the real process.
describe('the real Host end to end', () => {
  const bootHost = async (t, { listContent }) => {
    const home = mkdtempSync(join(root, 'end-to-end-'))
    t.after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })
    const list = join(home, 'check.json')
    if (listContent !== undefined) writeFileSync(list, listContent)
    const cwd = join(home, 'profiles', listContent === undefined ? 'ds-bot' : 'import-check')
    mkdirSync(cwd, { recursive: true })
    const child = spawn(process.execPath, ['--expose-internals', join(appDir, 'src', 'host.mjs'), join(appDir, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')], {
      cwd,
      env: {
        ...process.env, DSH_HOME: home, DS_BOT_CHECK: listContent === undefined ? '' : list, DS_BOT_PORT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
    child.stderr.setEncoding('utf8')
    let stderr = ''
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
    child.stdout.on('data', () => {})
    const messages = []
    const checked = Promise.withResolvers()
    child.on('message', message => {
      messages.push(message)
      if (message?.type === 'checked') checked.resolve(true)
    })
    const exited = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`the Host child did not exit within 90s; stderr: ${stderr}`))
      }, 90_000)
      child.once('close', (code, signal) => { clearTimeout(timer); resolve([code, signal]) })
      child.once('error', (error) => { clearTimeout(timer); reject(error) })
    })
    return { child, messages, checked: checked.promise, exited, stderrRef: () => stderr }
  }

  test('the desktop Host reports a login URL for the loopback engine', async (t) => {
    const { child, messages, exited, stderrRef } = await bootHost(t, {})
    await waitFor(() => messages.some(message => ['ready', 'fatal'].includes(message?.type)), 'report desktop startup', 30_000)
    const ready = messages.find(message => message?.type === 'ready')
    assert.ok(ready, stderrRef())
    const url = new URL(ready.url)
    assert.equal(url.hostname, '127.0.0.1')
    const exchange = await fetch(url, { redirect: 'manual' })
    assert.equal(exchange.status, 303)
    assert.match(exchange.headers.get('set-cookie') ?? '', /HttpOnly/iu)
    child.send({ type: 'shutdown' })
    assert.equal((await exited)[0], 0, stderrRef())
  }, { timeout: 120_000 })

  test('a post-boot fatal error in the real Host exits 1, not the clobbered 0', async (t) => {
    // The malformed JSON list throws in JSON.parse after runProfile() succeeded — the exact
    // post-boot fatal path that used to exit 0 because shutdown(0) clobbered the exit code.
    const { messages, exited, stderrRef } = await bootHost(t, { listContent: 'this is not json' })
    const [code] = await exited
    assert.equal(code, 1, `the fatal Host must exit 1, the shell reads 0 as a clean end (stderr: ${stderrRef().slice(-500)})`)
    const fatal = messages.find(message => message?.type === 'fatal')
    assert.ok(fatal, 'the shell receives the fatal report')
    assert.match(fatal.message, /JSON/u)
    assert.equal(messages.some(message => message?.type === 'shutdown-complete'), false)
  }, { timeout: 120_000 })

  test('the first-run check Host exits 0 on a graceful shutdown after reporting', async (t) => {
    const { child, checked, exited, stderrRef } = await bootHost(t, { listContent: '[]' })
    const result = await Promise.race([checked, exited])
    if (result !== true) {
      const [code, signal] = result
      assert.fail(`the Host exited before reporting the check (code: ${code}, signal: ${signal}); stderr: ${stderrRef()}`)
    }
    child.send({ type: 'shutdown' })
    const [code] = await exited
    assert.equal(code, 0, `a gracefully stopped Host must exit 0 (stderr: ${stderrRef().slice(-500)})`)
  }, { timeout: 120_000 })
})
