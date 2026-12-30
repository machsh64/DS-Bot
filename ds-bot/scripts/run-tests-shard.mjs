// Deterministic, size-balanced sharded runner for ds-bot unit tests.
// Usage: node scripts/run-tests-shard.mjs --shard <index>/<total> [--concurrency <n>] [--timeout <ms>] [--retries <n>] [--list] [-- <extra node --test args>]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_CONCURRENCY = 2
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_RETRIES = 0

/**
 * Node `--test-reporter` generator that emits one unique file path per failing test file.
 * Used internally when `--retries > 0` so only failing files are retried sequentially.
 */
export default async function* failedFilesReporter(source) {
  const failed = new Set()
  for await (const event of source) {
    if (event?.type === 'test:fail' && typeof event.data?.file === 'string' && event.data.file.length > 0) {
      if (!failed.has(event.data.file)) {
        failed.add(event.data.file)
        yield `${event.data.file}\n`
      }
    }
  }
}

/**
 * Parse a 1-based shard specifier like "1/4".
 * @param {string} raw
 * @returns {{ index: number, total: number }}
 */
export function parseShardSpec(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Missing shard specifier; expected <index>/<total> (for example 1/4)')
  }
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/u.exec(raw)
  if (match === null) {
    throw new Error(`Invalid shard specifier "${raw}"; expected <index>/<total> (for example 1/4)`)
  }
  const index = Number(match[1])
  const total = Number(match[2])
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`Invalid shard total "${match[2]}"; must be a positive integer`)
  }
  if (!Number.isSafeInteger(index) || index < 1 || index > total) {
    throw new Error(`Invalid shard index "${match[1]}"; must be between 1 and ${String(total)}`)
  }
  return { index, total }
}

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Partition test entries into `total` deterministic, weight-balanced buckets using LPT scheduling.
 * Each entry may be a filename string or `{ file, size }`.
 * @param {Array<string | { file: string, size?: number }>} entries
 * @param {number} total
 * @returns {string[][]}
 */
export function partitionTestFiles(entries, total) {
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`Invalid shard total ${String(total)}`)
  }
  const normalized = entries.map((entry) => {
    if (typeof entry === 'string') return { file: entry, size: 1 }
    const size = Number.isFinite(entry?.size) && entry.size >= 0 ? entry.size : 1
    return { file: String(entry.file), size }
  })
  normalized.sort((a, b) => (b.size - a.size) || compareAscii(a.file, b.file))

  const buckets = Array.from({ length: total }, () => ({ weight: 0, files: [] }))
  for (const item of normalized) {
    let best = 0
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].weight < buckets[best].weight) best = i
    }
    buckets[best].files.push(item.file)
    buckets[best].weight += item.size
  }

  return buckets.map(bucket => bucket.files.sort(compareAscii))
}

/**
 * Select the files belonging to 1-based shard `index` of `total`.
 */
export function selectShardFiles(entries, index, total) {
  const { index: validIndex, total: validTotal } = parseShardSpec(`${String(index)}/${String(total)}`)
  return partitionTestFiles(entries, validTotal)[validIndex - 1]
}

export function discoverTopLevelTests(testDir = join(PLUGIN_ROOT, 'test')) {
  const entries = readdirSync(testDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.js'))
    .map(entry => ({
      file: `test/${entry.name}`,
      size: statSync(join(testDir, entry.name)).size,
    }))
  entries.sort((a, b) => compareAscii(a.file, b.file))
  return entries
}

function parseNumericFlag(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return Number.NaN
  return Number(raw)
}

export function parseCliArgs(argv, env = process.env) {
  let shardRaw = env.TEST_SHARD || ''
  let concurrency = DEFAULT_CONCURRENCY
  let timeoutMs = env.TEST_SHARD_TIMEOUT_MS ? parseNumericFlag(env.TEST_SHARD_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
  let retries = env.TEST_SHARD_RETRIES ? parseNumericFlag(env.TEST_SHARD_RETRIES) : DEFAULT_RETRIES
  let listOnly = false
  const extraArgs = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1))
      break
    }
    if (arg === '--list') {
      listOnly = true
    } else if (arg === '--shard') {
      shardRaw = argv[++i] ?? ''
    } else if (arg.startsWith('--shard=')) {
      shardRaw = arg.slice('--shard='.length)
    } else if (arg === '--concurrency') {
      concurrency = parseNumericFlag(argv[++i])
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = parseNumericFlag(arg.slice('--concurrency='.length))
    } else if (arg === '--timeout') {
      timeoutMs = parseNumericFlag(argv[++i])
    } else if (arg.startsWith('--timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--timeout='.length))
    } else if (arg === '--retries') {
      retries = parseNumericFlag(argv[++i])
    } else if (arg.startsWith('--retries=')) {
      retries = parseNumericFlag(arg.slice('--retries='.length))
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  const { index, total } = parseShardSpec(shardRaw)
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid concurrency: ${String(concurrency)}`)
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`Invalid timeout: ${String(timeoutMs)}`)
  }
  if (!Number.isSafeInteger(retries) || retries < 0) {
    throw new Error(`Invalid retries: ${String(retries)}`)
  }
  return { index, total, concurrency, timeoutMs, retries, listOnly, extraArgs }
}

function normalizePathKey(filePath, cwd) {
  // The child reporter can spell a symlinked working directory by its
  // physical path. Keep full file identity and the original CLI arguments.
  let abs = resolve(cwd, filePath)
  try {
    abs = realpathSync.native(abs)
  } catch {
    // A test can remove its own file. Only an exact path can match then.
  }
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function hasReporterArg(args) {
  return args.some(arg => arg === '--test-reporter' || arg.startsWith('--test-reporter='))
}

function readRecordedFailedFiles(reportPath, selected, cwd) {
  if (!existsSync(reportPath)) return { matched: [], unmatched: [] }
  const lines = readFileSync(reportPath, 'utf8')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
  const byKey = new Map(selected.map(file => [normalizePathKey(file, cwd), file]))
  const matchedSet = new Set()
  const unmatched = []
  for (const rawFile of lines) {
    const key = normalizePathKey(rawFile, cwd)
    const canonical = byKey.get(key)
    if (canonical) matchedSet.add(canonical)
    else unmatched.push(rawFile)
  }
  const matched = selected.filter(file => matchedSet.has(file))
  return { matched, unmatched }
}

function formatFlakeWarning(file, attempt, maxRetries, env = process.env) {
  const msg = `run-tests-shard: flaky test passed on retry (attempt ${String(attempt)}/${String(maxRetries)}): ${file}`
  return env.GITHUB_ACTIONS === 'true' ? `::warning::${msg}` : `warning: ${msg}`
}

/**
 * Execute a list of test files and, when `retries > 0`, sequentially retry only
 * the files that failed in the initial run.
 */
export function runShardFiles({
  files,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retries = DEFAULT_RETRIES,
  extraArgs = [],
  cwd = PLUGIN_ROOT,
  importModule = './test/harness-resolve.mjs',
  env = process.env,
  log = line => console.error(line),
}) {
  if (files.length === 0) return { status: 0, flaked: [], failed: [] }

  const baseArgs = []
  if (importModule) baseArgs.push('--import', importModule)
  baseArgs.push('--test')

  let reportDir = null
  let reportPath = null
  try {
    const reporterArgs = []
    if (retries > 0) {
      reportDir = mkdtempSync(join(tmpdir(), 'dsb-shard-report-'))
      reportPath = join(reportDir, 'failed-files.txt')
      if (!hasReporterArg(extraArgs)) {
        reporterArgs.push('--test-reporter=spec', '--test-reporter-destination=stdout')
      }
      reporterArgs.push(`--test-reporter=${import.meta.url}`, `--test-reporter-destination=${reportPath}`)
    }

    const initialArgs = [
      ...baseArgs,
      `--test-concurrency=${String(concurrency)}`,
      `--test-timeout=${String(timeoutMs)}`,
      '--test-force-exit',
      ...reporterArgs,
      ...extraArgs,
      ...files,
    ]
    const initialRes = spawnSync(process.execPath, initialArgs, { cwd, env, stdio: 'inherit' })
    if (initialRes.error) {
      log(`run-tests-shard: failed to spawn node: ${initialRes.error.message}`)
      return { status: 1, flaked: [], failed: [...files] }
    }
    if (initialRes.signal) {
      log(`run-tests-shard: terminated by signal ${initialRes.signal}`)
      return { status: 1, flaked: [], failed: [...files] }
    }
    const initialStatus = initialRes.status ?? 1
    if (initialStatus === 0 || retries === 0) {
      return { status: initialStatus, flaked: [], failed: initialStatus === 0 ? [] : [...files] }
    }

    const { matched, unmatched } = readRecordedFailedFiles(reportPath, files, cwd)
    if (matched.length === 0 || unmatched.length > 0) {
      log(
        `run-tests-shard: initial run failed (exit ${String(initialStatus)}) without a complete failing-file list (matched=${String(matched.length)}, unmatched=${String(unmatched.length)}); refusing to retry`,
      )
      return { status: initialStatus, flaked: [], failed: [...files] }
    }

    log(
      `run-tests-shard: retrying ${String(matched.length)} failing test file(s) sequentially (up to ${String(retries)} retr${retries === 1 ? 'y' : 'ies'} each)`,
    )
    const flaked = []
    const stillFailed = []
    for (const file of matched) {
      let passed = false
      for (let attempt = 1; attempt <= retries; attempt += 1) {
        log(`run-tests-shard: retry ${String(attempt)}/${String(retries)} — ${file}`)
        const retryArgs = [
          ...baseArgs,
          '--test-concurrency=1',
          `--test-timeout=${String(timeoutMs)}`,
          '--test-force-exit',
          ...extraArgs,
          file,
        ]
        const retryRes = spawnSync(process.execPath, retryArgs, { cwd, env, stdio: 'inherit' })
        if (!retryRes.error && !retryRes.signal && retryRes.status === 0) {
          passed = true
          flaked.push(file)
          log(formatFlakeWarning(file, attempt, retries, env))
          break
        }
      }
      if (!passed) {
        stillFailed.push(file)
        log(`run-tests-shard: persistent failure after ${String(retries)} retr${retries === 1 ? 'y' : 'ies'}: ${file}`)
      }
    }

    if (stillFailed.length > 0) {
      return { status: 1, flaked, failed: stillFailed }
    }
    return { status: 0, flaked, failed: [] }
  } finally {
    if (reportDir) {
      try { rmSync(reportDir, { recursive: true, force: true }) } catch {}
    }
  }
}

function main(argv) {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`run-tests-shard: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }

  const allTests = discoverTopLevelTests()
  if (allTests.length === 0) {
    console.error('run-tests-shard: no top-level test files found')
    process.exit(1)
  }
  const selected = selectShardFiles(allTests, opts.index, opts.total)
  if (opts.listOnly) {
    for (const file of selected) process.stdout.write(`${file}\n`)
    return
  }

  console.error(
    `run-tests-shard: shard ${String(opts.index)}/${String(opts.total)} — running ${String(selected.length)}/${String(allTests.length)} test files (concurrency=${String(opts.concurrency)}, timeout=${String(opts.timeoutMs)}ms, retries=${String(opts.retries)})`,
  )
  const outcome = runShardFiles({
    files: selected,
    concurrency: opts.concurrency,
    timeoutMs: opts.timeoutMs,
    retries: opts.retries,
    extraArgs: opts.extraArgs,
  })
  process.exit(outcome.status)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
