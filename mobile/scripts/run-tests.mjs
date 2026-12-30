// Recursively discover and execute all mobile test files under src/, plugins/, and scripts/
// with a bounded per-test timeout and forced exit so hung handles cannot stall CI.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOBILE_ROOT = resolve(import.meta.dirname, '..')
export const SEARCH_DIRS = ['src', 'plugins', 'scripts']
const TEST_FILE_RE = /\.test\.(?:ts|tsx|js|mjs)$/u

export const VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-concurrency',
  '--test-timeout',
  '--test-isolation',
  '--experimental-test-isolation',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--test-global-setup',
  '--test-global-teardown',
  '--test-rerun-failures',
  '--import',
  '--require',
  '-r',
  '--conditions',
  '-C',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--input-type',
  '--title',
  '--watch-path',
  '--watch-kill-signal',
  '--disable-warning',
  '--redirect-warnings',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--max-http-header-size',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--unhandled-rejections',
  '--v8-pool-size',
  '--inspect-port',
  '--debug-port',
])

export const BOOLEAN_FLAGS = new Set([
  '--test-only',
  '--test-force-exit',
  '--test-update-snapshots',
  '--experimental-test-coverage',
  '--experimental-test-module-mocks',
  '--experimental-test-snapshots',
  '--experimental-transform-types',
  '--experimental-strip-types',
  '--experimental-vm-modules',
  '--experimental-require-module',
  '--experimental-detect-module',
  '--watch',
  '-w',
  '--watch-preserve-output',
  '--trace-warnings',
  '--trace-deprecation',
  '--throw-deprecation',
  '--pending-deprecation',
  '--trace-uncaught',
  '--enable-source-maps',
  '--expose-gc',
  '--cpu-prof',
  '--heap-prof',
  '--prof',
  '--preserve-symlinks',
  '--preserve-symlinks-main',
  '--zero-fill-buffers',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
])

function collectTests(dir, rootDir, out) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectTests(full, rootDir, out)
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      out.push(relative(rootDir, full).split('\\').join('/'))
    }
  }
}

export function hasPositionalTarget(extraArgs) {
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]
    if (arg === '--') return i + 1 < extraArgs.length
    if (arg.length > 1 && arg.startsWith('-')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) continue
      // Short option with attached value (e.g. -r./setup.mjs, -Cproduction) does not consume the next token.
      if (!arg.startsWith('--') && arg.length > 2) continue
      if (VALUE_FLAGS.has(arg)) {
        if (i + 1 >= extraArgs.length) {
          throw new Error(`run-tests: missing value for option ${arg}`)
        }
        i += 1
      } else if (!BOOLEAN_FLAGS.has(arg) && !arg.startsWith('--no-')) {
        if (i + 1 < extraArgs.length && !extraArgs[i + 1].startsWith('-')) {
          throw new Error(
            `run-tests: ambiguous option ${arg} followed by ${extraArgs[i + 1]}; use ${arg}=${extraArgs[i + 1]} or separate test targets with --`,
          )
        }
      }
    } else {
      return true
    }
  }
  return false
}

export function discoverTestFiles(rootDir = MOBILE_ROOT) {
  const testFiles = []
  for (const dir of SEARCH_DIRS) collectTests(join(rootDir, dir), rootDir, testFiles)
  testFiles.sort()
  return testFiles
}

export function buildNodeArgs(extraArgs, rootDir = MOBILE_ROOT) {
  const positional = hasPositionalTarget(extraArgs)
  const testFiles = positional ? [] : discoverTestFiles(rootDir)
  if (!positional && testFiles.length === 0) {
    throw new Error('run-tests: no mobile test files discovered under src/, plugins/, or scripts/')
  }
  return ['--test', '--test-timeout=60000', '--test-force-exit', ...extraArgs, ...testFiles]
}

export function resolveExitResult(result) {
  if (result.error) {
    return { code: 1, errorMessage: `run-tests: ${result.error.message}` }
  }
  if (result.signal) {
    return { code: 1, errorMessage: `run-tests: terminated by signal ${result.signal}` }
  }
  return { code: result.status ?? 1, errorMessage: null }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let nodeArgs
  try {
    nodeArgs = buildNodeArgs(process.argv.slice(2), MOBILE_ROOT)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd: MOBILE_ROOT,
    stdio: 'inherit',
  })
  const { code, errorMessage } = resolveExitResult(result)
  if (errorMessage) console.error(errorMessage)
  process.exit(code)
}
