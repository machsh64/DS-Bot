#!/usr/bin/env node
// Portable memory-aware wrapper around `node --test`.
// Computes a safe default `--test-concurrency` from the host's CPU count,
// total RAM, and platform whenever neither `--test-concurrency` nor
// `DSB_TEST_CONCURRENCY` is explicitly supplied.
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import os, { constants as osConstants } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const BYTES_PER_WORKER = 5 * 1024 ** 3

const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP']

// Documented Node 24 CLI options and aliases (including `node --test` flags) that consume
// the next argv token when written space-separated instead of `--flag=value`.
const VALUE_FLAGS = new Set([
  '-C',
  '-e',
  '-r',
  '--allow-fs-read',
  '--allow-fs-write',
  '--build-snapshot-config',
  '--conditions',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--debug-port',
  '--diagnostic-dir',
  '--disable-proto',
  '--disable-warning',
  '--dns-result-order',
  '--env-file',
  '--env-file-if-exists',
  '--eval',
  '--experimental-default-type',
  '--experimental-loader',
  '--experimental-package-map',
  '--experimental-sea-config',
  '--experimental-test-isolation',
  '--experimental-test-tag-filter',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--icu-data-dir',
  '--import',
  '--input-type',
  '--inspect-port',
  '--inspect-publish-uid',
  '--loader',
  '--localstorage-file',
  '--max-http-header-size',
  '--max-old-space-size-percentage',
  '--network-family-autoselection-attempt-timeout',
  '--openssl-config',
  '--redirect-warnings',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--require',
  '--secure-heap',
  '--secure-heap-min',
  '--snapshot-blob',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-tag-filter',
  '--test-timeout',
  '--title',
  '--tls-cipher-list',
  '--tls-keylog',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--trace-require-module',
  '--unhandled-rejections',
  '--use-largepages',
  '--v8-pool-size',
  '--watch-kill-signal',
  '--watch-path',
])

const normalizeFlagName = flag => (flag.startsWith('--') ? `--${flag.slice(2).replaceAll('_', '-')}` : flag)

function takesSeparateValue(arg) {
  if (!arg.startsWith('-') || arg === '-' || arg.includes('=')) return false
  return VALUE_FLAGS.has(normalizeFlagName(arg))
}

function signalExitCode(signal) {
  const num = typeof signal === 'string' ? osConstants.signals?.[signal] : undefined
  return Number.isInteger(num) ? 128 + num : 1
}

function canonicalPath(filePath, { realpath = realpathSync.native ?? realpathSync, platform = process.platform } = {}) {
  const resolved = resolve(filePath)
  let canonical
  try {
    canonical = realpath(resolved)
  } catch {
    canonical = resolved
  }
  return platform === 'win32' ? canonical.toLowerCase() : canonical
}

/**
 * Determine whether this module was executed directly as the Node CLI entrypoint,
 * resolving symlinks via `realpathSync.native` (falling back to `path.resolve`) and
 * normalizing path casing on Windows.
 * @param {string | undefined} [argv1]
 * @param {string} [moduleUrl]
 * @param {{ realpath?: (p: string) => string, platform?: string }} [options]
 * @returns {boolean}
 */
export function isCliEntrypoint(argv1 = process.argv[1], moduleUrl = import.meta.url, options) {
  if (!argv1) return false
  return canonicalPath(argv1, options) === canonicalPath(fileURLToPath(moduleUrl), options)
}

/**
 * Compute a portable default `--test-concurrency` without hardcoding any machine profile.
 * - Leaves one logical CPU free (`Math.max(1, availableParallelism - 1)`).
 * - Caps workers on Windows at `Math.min(2, cpus)` to avoid NTFS file-lock contention.
 * - Budgets ~5 GiB per concurrent test worker (`Math.max(2, floor(totalmem / 5 GiB))`),
 *   capped by `cpus` (16 GB -> 3, 24 GB -> 4, 32 GB -> 6, 50 GB+ -> 10+).
 * @param {{ availableParallelism?: number, totalmem?: number, platform?: string }} [system]
 * @returns {number}
 */
export function computeDefaultTestConcurrency({
  availableParallelism = os.availableParallelism(),
  totalmem = os.totalmem(),
  platform = process.platform,
} = {}) {
  const logicalCpus = Number.isFinite(availableParallelism) && availableParallelism > 0
    ? Math.floor(availableParallelism)
    : 1
  const cpus = Math.max(1, logicalCpus - 1)
  if (platform === 'win32') return Math.min(2, cpus)
  const bytes = Number.isFinite(totalmem) && totalmem > 0 ? totalmem : 0
  const memCap = Math.max(2, Math.floor(bytes / BYTES_PER_WORKER))
  return Math.min(cpus, memCap)
}

/**
 * Parse `DSB_TEST_CONCURRENCY` when present. Returns `null` when unset or blank,
 * or throws a clear error when set to an invalid value.
 * @param {Record<string, string | undefined>} [env]
 * @returns {number | null}
 */
export function parseEnvConcurrency(env = process.env) {
  const raw = env?.DSB_TEST_CONCURRENCY
  if (raw === undefined) return null
  const trimmed = String(raw).trim()
  if (trimmed === '') return null
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(`Invalid DSB_TEST_CONCURRENCY="${raw}"; expected a positive integer`)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid DSB_TEST_CONCURRENCY="${raw}"; expected a positive integer`)
  }
  return value
}

function partitionArgs(argv) {
  const flags = []
  const positionals = []
  let afterDashDash = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      afterDashDash = argv.slice(i + 1)
      break
    }
    if (arg.startsWith('-') && arg !== '-') {
      if (takesSeparateValue(arg)) {
        if (i + 1 >= argv.length) {
          throw new Error(`Option "${arg}" requires a value`)
        }
        flags.push(arg, argv[i + 1])
        i += 1
      } else {
        flags.push(arg)
      }
    } else {
      positionals.push(arg)
    }
  }

  return { flags, positionals, afterDashDash }
}

/**
 * Return true when `argv` already specifies `--test-concurrency` (either `=N` or space-separated),
 * ignoring option values belonging to other flags and anything after `--`.
 * @param {string[]} argv
 * @returns {boolean}
 */
export function hasTestConcurrencyArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') break
    const eqIdx = arg.indexOf('=')
    const flagName = normalizeFlagName(eqIdx === -1 ? arg : arg.slice(0, eqIdx))
    if (flagName === '--test-concurrency') return true
    if (takesSeparateValue(arg)) {
      i += 1
    }
  }
  return false
}

/**
 * Build the final argv passed to `process.execPath` (`node`).
 * Hoists flags passed after positional globs (e.g. `npm test -- --test-concurrency=2`)
 * before positional file/glob arguments so Node parses them instead of ignoring them.
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, system?: { availableParallelism?: number, totalmem?: number, platform?: string } }} [options]
 * @returns {string[]}
 */
export function buildNodeTestArgs(argv, { env = process.env, system } = {}) {
  const { flags, positionals, afterDashDash } = partitionArgs(argv)
  const finalFlags = [...flags]

  let testIdx = -1
  for (let i = 0; i < finalFlags.length; i += 1) {
    if (finalFlags[i] === '--test') {
      testIdx = i
      break
    }
    if (takesSeparateValue(finalFlags[i])) i += 1
  }
  if (testIdx === -1) {
    testIdx = finalFlags.length
    finalFlags.push('--test')
  }

  if (!hasTestConcurrencyArg(finalFlags)) {
    const envConcurrency = parseEnvConcurrency(env)
    const concurrency = envConcurrency ?? computeDefaultTestConcurrency(system)
    finalFlags.splice(testIdx + 1, 0, `--test-concurrency=${String(concurrency)}`)
  }

  const out = [...finalFlags, ...positionals]
  if (afterDashDash !== null) out.push('--', ...afterDashDash)
  return out
}

/**
 * Spawn `node` with computed memory-aware `--test-concurrency`, forward cancellation
 * signals (`SIGTERM`, `SIGINT`, `SIGHUP`) to the child process, and resolve with its exit outcome.
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, system?: object, spawnImpl?: typeof spawn, signalTarget?: NodeJS.EventEmitter }} [options]
 * @returns {Promise<{ status: number, signal: NodeJS.Signals | null, args: string[], error?: Error }>}
 */
export async function runNodeTests(argv, {
  cwd = process.cwd(),
  env = process.env,
  system,
  spawnImpl = spawn,
  signalTarget = process,
} = {}) {
  const args = buildNodeTestArgs(argv, { env, system })
  return await new Promise((resolveOutcome) => {
    let child
    try {
      child = spawnImpl(process.execPath, args, { cwd, env, stdio: 'inherit' })
    } catch (error) {
      resolveOutcome({ status: 1, signal: null, args, error })
      return
    }

    let settled = false
    let forwardedSignal = null
    const handlers = []

    const cleanup = () => {
      const remove = signalTarget?.off ?? signalTarget?.removeListener
      for (const [sig, handler] of handlers) {
        remove?.call(signalTarget, sig, handler)
      }
      handlers.length = 0
    }

    const finish = (outcome) => {
      if (settled) return
      settled = true
      cleanup()
      resolveOutcome(outcome)
    }

    for (const sig of FORWARDED_SIGNALS) {
      const handler = () => {
        forwardedSignal ??= sig
        // Node's `--test` runner gracefully terminates worker subprocesses on SIGTERM/SIGINT,
        // whereas raw SIGHUP kills the runner immediately and can orphan workers. Translate
        // SIGHUP to SIGTERM for the child while keeping `forwardedSignal = 'SIGHUP'` so the
        // parent still reports the SIGHUP exit outcome.
        const childSignal = sig === 'SIGHUP' ? 'SIGTERM' : sig
        try {
          child.kill(childSignal)
        } catch {
          // Child already exited or cannot be signaled.
        }
      }
      try {
        signalTarget?.on?.(sig, handler)
        handlers.push([sig, handler])
      } catch {
        // Ignore signals unsupported by the current platform or target.
      }
    }

    child.once('error', (error) => {
      finish({ status: 1, signal: null, args, error })
    })

    child.once('exit', (code, signal) => {
      const effectiveSignal = forwardedSignal ?? signal
      if (effectiveSignal) {
        finish({ status: signalExitCode(effectiveSignal), signal: effectiveSignal, args })
        return
      }
      finish({ status: code ?? 1, signal: null, args })
    })
  })
}

async function main(argv) {
  let outcome
  try {
    outcome = await runNodeTests(argv)
  } catch (err) {
    console.error(`run-node-tests: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }
  if (outcome.error) {
    console.error(`run-node-tests: failed to spawn node: ${outcome.error.message}`)
    process.exit(1)
  }
  if (outcome.signal) {
    if (process.platform !== 'win32') {
      try {
        process.kill(process.pid, outcome.signal)
      } catch {
        // Fall through to POSIX 128 + signum exit status below.
      }
    }
    process.exit(outcome.status)
  }
  process.exit(outcome.status)
}

if (isCliEntrypoint()) {
  await main(process.argv.slice(2))
}
