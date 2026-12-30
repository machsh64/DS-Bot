import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { constants as osConstants, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BYTES_PER_WORKER,
  buildNodeTestArgs,
  computeDefaultTestConcurrency,
  hasTestConcurrencyArg,
  isCliEntrypoint,
  parseEnvConcurrency,
  runNodeTests,
} from '../../scripts/run-node-tests.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(__dirname, '..')
const REPO_ROOT = resolve(PLUGIN_ROOT, '..')
const LAUNCHER = join(REPO_ROOT, 'scripts', 'run-node-tests.mjs')
const GiB = 1024 ** 3

test('computeDefaultTestConcurrency scales cleanly with RAM, CPU count, and platform without hardcoding machine profiles', () => {
  assert.equal(BYTES_PER_WORKER, 5 * GiB)

  // Common macOS / Linux laptop & workstation profiles.
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 8, totalmem: 16 * GiB, platform: 'darwin' }), 3)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 10, totalmem: 24 * GiB, platform: 'darwin' }), 4)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 12, totalmem: 32 * GiB, platform: 'darwin' }), 6)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 16, totalmem: 50 * GiB, platform: 'linux' }), 10)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 16, totalmem: 64 * GiB, platform: 'linux' }), 12)

  // CPU-bound hosts (e.g. 4-vCPU 16 GiB GitHub runner or 8-vCPU 64 GiB server).
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 4, totalmem: 16 * GiB, platform: 'linux' }), 3)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 8, totalmem: 64 * GiB, platform: 'linux' }), 7)

  // Low-RAM and single/dual-core floors.
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 4, totalmem: 8 * GiB, platform: 'linux' }), 2)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 4, totalmem: 4 * GiB, platform: 'linux' }), 2)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 2, totalmem: 24 * GiB, platform: 'linux' }), 1)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 1, totalmem: 64 * GiB, platform: 'linux' }), 1)

  // Windows caps at Math.min(2, cpus) to avoid NTFS contention.
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 16, totalmem: 64 * GiB, platform: 'win32' }), 2)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 4, totalmem: 16 * GiB, platform: 'win32' }), 2)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 2, totalmem: 16 * GiB, platform: 'win32' }), 1)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 1, totalmem: 16 * GiB, platform: 'win32' }), 1)
})

test('parseEnvConcurrency accepts positive integers, ignores empty values, and rejects malformed values', () => {
  assert.equal(parseEnvConcurrency({}), null)
  assert.equal(parseEnvConcurrency({ DSB_TEST_CONCURRENCY: '' }), null)
  assert.equal(parseEnvConcurrency({ DSB_TEST_CONCURRENCY: '   ' }), null)
  assert.equal(parseEnvConcurrency({ DSB_TEST_CONCURRENCY: '1' }), 1)
  assert.equal(parseEnvConcurrency({ DSB_TEST_CONCURRENCY: ' 6 ' }), 6)

  for (const bad of ['0', '-2', '1.5', 'abc', '4workers', 'Infinity']) {
    assert.throws(() => parseEnvConcurrency({ DSB_TEST_CONCURRENCY: bad }), /Invalid DSB_TEST_CONCURRENCY/u)
  }
})

test('hasTestConcurrencyArg detects both = and space-separated forms while ignoring values of other flags and args after --', () => {
  assert.equal(hasTestConcurrencyArg(['--test', 'test/*.test.js']), false)
  assert.equal(hasTestConcurrencyArg(['--test', '--test-concurrency=3', 'test/*.test.js']), true)
  assert.equal(hasTestConcurrencyArg(['--test', '--test-concurrency', '3', 'test/*.test.js']), true)
  assert.equal(hasTestConcurrencyArg(['--test', '--test_concurrency', '3', 'test/*.test.js']), true)
  assert.equal(hasTestConcurrencyArg(['--test', 'test/*.test.js', '--test-concurrency=2']), true)
  assert.equal(hasTestConcurrencyArg(['--test', '--test-name-pattern', '--test-concurrency', 'test/*.test.js']), false)
  assert.equal(hasTestConcurrencyArg(['--test', '--test-random-seed', '--test-concurrency', 'test/*.test.js']), false)
  assert.equal(hasTestConcurrencyArg(['--test', '--experimental-test-isolation', '--test-concurrency', 'test/*.test.js']), false)
  assert.equal(hasTestConcurrencyArg(['--test', '--', '--test-concurrency=3']), false)
})

test('buildNodeTestArgs keeps all space-separated Node 24 value options paired with their values when hoisted ahead of positionals', () => {
  const sys24 = { availableParallelism: 10, totalmem: 24 * GiB, platform: 'darwin' }

  const pairs = [
    ['--test-random-seed', '12345'],
    ['--experimental-test-isolation', 'none'],
    ['--test-isolation', 'none'],
    ['--experimental-test-tag-filter', 'smoke'],
    ['--test-timeout', '60000'],
    ['--test-shard', '1/2'],
    ['--test-name-pattern', 'memory'],
    ['--test-skip-pattern', 'flaky'],
    ['--test-reporter', 'spec'],
    ['--test-reporter-destination', 'stdout'],
    ['--test-global-setup', './setup.mjs'],
    ['--test-rerun-failures', './rerun.json'],
    ['--import', './preload.mjs'],
    ['--require', './preload.cjs'],
    ['-r', './preload.cjs'],
    ['--loader', './loader.mjs'],
    ['--conditions', 'development'],
    ['-C', 'development'],
    ['--env-file', '.env'],
    ['--env-file-if-exists', '.env.local'],
    ['--test_random_seed', '999'],
  ]

  for (const [flag, value] of pairs) {
    assert.deepEqual(
      buildNodeTestArgs(['--test', 'test/*.test.js', flag, value], { env: {}, system: sys24 }),
      ['--test', '--test-concurrency=4', flag, value, 'test/*.test.js'],
      `expected ${flag} ${value} to stay paired when hoisted before positionals`,
    )
  }

  // Flag value equal to `--test` must not be mistaken for the `--test` option itself.
  assert.deepEqual(
    buildNodeTestArgs(['--test-name-pattern', '--test', 'test/a.test.js'], { env: {}, system: sys24 }),
    ['--test-name-pattern', '--test', '--test', '--test-concurrency=4', 'test/a.test.js'],
  )
})

test('buildNodeTestArgs rejects trailing value-taking flags without a value instead of stealing positional paths', () => {
  const sys24 = { availableParallelism: 10, totalmem: 24 * GiB, platform: 'darwin' }
  for (const argv of [
    ['--test', 'test/a.test.js', '--test-name-pattern'],
    ['--test', 'test/a.test.js', '--import'],
    ['--test', 'test/a.test.js', '--test-concurrency'],
    ['--test', 'test/a.test.js', '-r'],
    ['--test', '--test-name-pattern'],
    ['--test', '--import'],
  ]) {
    const trailing = argv.at(-1)
    assert.throws(
      () => buildNodeTestArgs(argv, { env: {}, system: sys24 }),
      new RegExp(`Option "${trailing.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}" requires a value`, 'u'),
    )
  }
})

test('buildNodeTestArgs injects computed concurrency, honors DSB_TEST_CONCURRENCY, and never duplicates explicit --test-concurrency', () => {
  const sys24 = { availableParallelism: 10, totalmem: 24 * GiB, platform: 'darwin' }

  // Default injection preserves --import, timeout, force-exit, and glob ordering.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--import', './test/harness-resolve.mjs', '--test', '--test-timeout=120000', '--test-force-exit', 'test/*.test.js'],
      { env: {}, system: sys24 },
    ),
    ['--import', './test/harness-resolve.mjs', '--test', '--test-concurrency=4', '--test-timeout=120000', '--test-force-exit', 'test/*.test.js'],
  )

  // DSB_TEST_CONCURRENCY overrides computed default.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--import', './test/reset-env.mjs', '--test', '--test-force-exit', 'test/*.test.mjs'],
      { env: { DSB_TEST_CONCURRENCY: '7' }, system: sys24 },
    ),
    ['--import', './test/reset-env.mjs', '--test', '--test-concurrency=7', '--test-force-exit', 'test/*.test.mjs'],
  )

  // Explicit CLI --test-concurrency=... (even passed after the glob as in `npm test -- --test-concurrency=2`)
  // wins over DSB_TEST_CONCURRENCY, is NOT duplicated, and is hoisted before positionals so Node honors it.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--import', './test/harness-resolve.mjs', '--test', '--test-force-exit', 'test/*.test.js', '--test-concurrency=2', '--test-name-pattern', 'memory'],
      { env: { DSB_TEST_CONCURRENCY: '7' }, system: sys24 },
    ),
    ['--import', './test/harness-resolve.mjs', '--test', '--test-force-exit', '--test-concurrency=2', '--test-name-pattern', 'memory', 'test/*.test.js'],
  )

  // Explicit space-separated `--test-concurrency 5` is also detected and preserved.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--test', 'test/a.test.js', '--test-concurrency', '5'],
      { env: { DSB_TEST_CONCURRENCY: '7' }, system: sys24 },
    ),
    ['--test', '--test-concurrency', '5', 'test/a.test.js'],
  )

  // Adds `--test` automatically if omitted, and preserves `--` separator.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--import', './test/reset-env.mjs', '--', 'test/a.test.mjs'],
      { env: {}, system: sys24 },
    ),
    ['--import', './test/reset-env.mjs', '--test', '--test-concurrency=4', '--', 'test/a.test.mjs'],
  )
})

test('runNodeTests delegates cleanly to spawnImpl, forwards signals, cleans up listeners, and runs real node --test with space-separated options', async (t) => {
  const seen = []
  const signalTarget = new EventEmitter()
  const stubRes = await runNodeTests(['--test', 'test/sample.test.js'], {
    env: { DSB_TEST_CONCURRENCY: '3' },
    signalTarget,
    spawnImpl: (exe, args, opts) => {
      const child = Object.assign(new EventEmitter(), { kill() { return true } })
      seen.push({ exe, args, opts })
      queueMicrotask(() => child.emit('exit', 0, null))
      return child
    },
  })
  assert.equal(stubRes.status, 0)
  assert.equal(stubRes.signal, null)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].exe, process.execPath)
  assert.deepEqual(seen[0].args, ['--test', '--test-concurrency=3', 'test/sample.test.js'])
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    assert.equal(signalTarget.listenerCount(sig), 0, `${sig} listener must be removed after exit`)
  }

  // Verify signal forwarding: SIGTERM/SIGINT forward directly, while SIGHUP translates to
  // SIGTERM for the child (so `node --test` gracefully reaps worker processes) yet preserves
  // SIGHUP + 128 + signum for the parent exit outcome regardless of child exit shape.
  const signalCases = [
    { sig: 'SIGTERM', expectedChildSig: 'SIGTERM', childExit: [1, null] },
    { sig: 'SIGINT', expectedChildSig: 'SIGINT', childExit: [1, null] },
    { sig: 'SIGHUP', expectedChildSig: 'SIGTERM', childExit: [1, null] },
    { sig: 'SIGHUP', expectedChildSig: 'SIGTERM', childExit: [null, 'SIGTERM'] },
  ]
  for (const { sig, expectedChildSig, childExit } of signalCases) {
    const target = new EventEmitter()
    const killed = []
    let fakeChild
    const pending = runNodeTests(['--test', 'test/sample.test.js'], {
      env: { DSB_TEST_CONCURRENCY: '2' },
      signalTarget: target,
      spawnImpl: () => {
        fakeChild = Object.assign(new EventEmitter(), {
          kill(s) {
            killed.push(s)
            fakeChild.emit('exit', childExit[0], childExit[1])
            return true
          },
        })
        return fakeChild
      },
    })
    assert.equal(target.listenerCount(sig), 1)
    target.emit(sig)
    const sigOutcome = await pending
    assert.deepEqual(killed, [expectedChildSig])
    assert.equal(sigOutcome.signal, sig)
    assert.equal(sigOutcome.status, 128 + osConstants.signals[sig])
    for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      assert.equal(target.listenerCount(s), 0, `${s} listener must be cleaned up after ${sig}`)
    }
  }

  // End-to-end execution against tiny temp test files.
  const dir = mkdtempSync(join(tmpdir(), 'dsb-launcher-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const passFile = join(dir, 'ok.test.mjs')
  const failFile = join(dir, 'fail.test.mjs')
  const markerFile = join(dir, 'ran.txt')
  writeFileSync(
    passFile,
    `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { appendFileSync } from 'node:fs'\ntest('passes', () => { appendFileSync(${JSON.stringify(markerFile)}, 'ok\\n'); assert.equal(1 + 1, 2) })\n`,
  )
  writeFileSync(failFile, "import { test } from 'node:test'; import assert from 'node:assert/strict'; test('fails', () => { assert.equal(1, 2) })\n")

  // Strip parent test runner context so the nested `node --test` owns its own exit code.
  const childEnv = { ...process.env }
  delete childEnv.NODE_TEST_CONTEXT

  const ok = spawnSync(process.execPath, [LAUNCHER, '--test', '--test-timeout=30000', passFile], {
    encoding: 'utf8',
    env: { ...childEnv, DSB_TEST_CONCURRENCY: '2' },
  })
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`)

  // Space-separated `--test-name-pattern`, `--experimental-test-isolation`, and (on Node >= 24)
  // `--test-random-seed` passed AFTER the file path must stay paired with their values so Node
  // actually executes the selected test instead of aborting.
  writeFileSync(markerFile, '')
  const withNamePattern = spawnSync(
    process.execPath,
    [LAUNCHER, '--test', '--test-timeout=30000', passFile, '--test-name-pattern', '^passes$'],
    { encoding: 'utf8', env: { ...childEnv, DSB_TEST_CONCURRENCY: '2' } },
  )
  assert.equal(withNamePattern.status, 0, `expected --test-name-pattern ^passes$ to pass:\n${withNamePattern.stdout}\n${withNamePattern.stderr}`)
  assert.equal(readFileSync(markerFile, 'utf8').trim(), 'ok')

  const nodeHelp = spawnSync(process.execPath, ['--help'], { encoding: 'utf8' })
  if (`${nodeHelp.stdout}${nodeHelp.stderr}`.includes('--test-random-seed')) {
    writeFileSync(markerFile, '')
    const withSeed = spawnSync(
      process.execPath,
      [LAUNCHER, '--test', '--test-timeout=30000', passFile, '--test-random-seed', '12345'],
      { encoding: 'utf8', env: { ...childEnv, DSB_TEST_CONCURRENCY: '2' } },
    )
    assert.equal(withSeed.status, 0, `expected --test-random-seed 12345 to pass:\n${withSeed.stdout}\n${withSeed.stderr}`)
    assert.equal(readFileSync(markerFile, 'utf8').trim(), 'ok')
  }

  writeFileSync(markerFile, '')
  const withIsolation = spawnSync(
    process.execPath,
    [LAUNCHER, '--test', '--test-timeout=30000', passFile, '--experimental-test-isolation', 'none'],
    { encoding: 'utf8', env: { ...childEnv, DSB_TEST_CONCURRENCY: '2' } },
  )
  assert.equal(withIsolation.status, 0, `expected --experimental-test-isolation none to pass:\n${withIsolation.stdout}\n${withIsolation.stderr}`)
  assert.equal(readFileSync(markerFile, 'utf8').trim(), 'ok')

  const failed = spawnSync(process.execPath, [LAUNCHER, '--test', '--test-timeout=30000', failFile], {
    encoding: 'utf8',
    env: { ...childEnv, DSB_TEST_CONCURRENCY: '2' },
  })
  assert.notEqual(failed.status, 0, `expected failing test exit status != 0, stdout=${failed.stdout}\nstderr=${failed.stderr}`)

  const invalidEnv = spawnSync(process.execPath, [LAUNCHER, '--test', passFile], {
    encoding: 'utf8',
    env: { ...childEnv, DSB_TEST_CONCURRENCY: 'bogus' },
  })
  assert.equal(invalidEnv.status, 2)
  assert.match(invalidEnv.stderr, /Invalid DSB_TEST_CONCURRENCY/u)

  // Trailing value-taking flags after a positional test path must fail with an explicit
  // argument error instead of hoisting ahead of the positional and stealing it as their value.
  for (const trailingFlag of ['--test-name-pattern', '--import']) {
    writeFileSync(markerFile, '')
    const missingVal = spawnSync(process.execPath, [LAUNCHER, '--test', passFile, trailingFlag], {
      encoding: 'utf8',
      env: { ...childEnv, DSB_TEST_CONCURRENCY: '2' },
    })
    assert.equal(missingVal.status, 2, `expected exit 2 for trailing ${trailingFlag}, got ${missingVal.status}\n${missingVal.stdout}\n${missingVal.stderr}`)
    assert.match(
      missingVal.stderr,
      new RegExp(`Option "${trailingFlag.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}" requires a value`, 'u'),
    )
    assert.equal(readFileSync(markerFile, 'utf8'), '', `trailing ${trailingFlag} must not run tests`)
  }
})

test('isCliEntrypoint resolves symlinks and normalizes Windows path casing', () => {
  const launcherUrl = pathToFileURL(LAUNCHER).href
  assert.equal(isCliEntrypoint(undefined, launcherUrl), false)
  assert.equal(isCliEntrypoint('', launcherUrl), false)
  assert.equal(isCliEntrypoint(LAUNCHER, launcherUrl), true)
  assert.equal(isCliEntrypoint(join(REPO_ROOT, 'scripts', 'other.mjs'), launcherUrl), false)

  // Symlinked argv[1] resolving to the canonical launcher path must match.
  assert.equal(
    isCliEntrypoint('/tmp/symlink-to-launcher.mjs', launcherUrl, {
      realpath: p => (p === resolve('/tmp/symlink-to-launcher.mjs') ? LAUNCHER : p),
      platform: 'linux',
    }),
    true,
  )

  // Windows path casing differences must still recognize the CLI entrypoint.
  const winUrl = 'file:///C:/Work/DS-Bot/scripts/run-node-tests.mjs'
  const winFile = fileURLToPath(winUrl)
  assert.equal(
    isCliEntrypoint(winFile.toLowerCase(), winUrl, {
      realpath: p => p,
      platform: 'win32',
    }),
    true,
  )

  // Fallback to resolve() when realpath throws.
  assert.equal(
    isCliEntrypoint(LAUNCHER, launcherUrl, {
      realpath: () => { throw new Error('EACCES') },
      platform: 'linux',
    }),
    true,
  )
})

test('run-node-tests CLI executes tests when invoked via a symlinked script or symlinked parent directory', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-launcher-symlink-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const passFile = join(dir, 'ok.test.mjs')
  const markerFile = join(dir, 'ran.txt')
  writeFileSync(
    passFile,
    `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { appendFileSync } from 'node:fs'\ntest('symlinked launcher runs me', () => { appendFileSync(${JSON.stringify(markerFile)}, 'ok\\n'); assert.equal(2 + 2, 4) })\n`,
  )

  const fileLink = join(dir, 'run-node-tests-link.mjs')
  const dirLink = join(dir, 'scripts-link')
  try {
    symlinkSync(LAUNCHER, fileLink, 'file')
    symlinkSync(dirname(LAUNCHER), dirLink, 'dir')
  } catch (error) {
    if (process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EACCES')) {
      t.skip(`symlink creation requires elevated privilege on Windows: ${error.code}`)
      return
    }
    throw error
  }

  const childEnv = { ...process.env, DSB_TEST_CONCURRENCY: '2' }
  delete childEnv.NODE_TEST_CONTEXT

  for (const [label, entry] of [
    ['file symlink', fileLink],
    ['parent dir symlink', join(dirLink, 'run-node-tests.mjs')],
  ]) {
    writeFileSync(markerFile, '')
    const res = spawnSync(process.execPath, [entry, '--test', '--test-timeout=30000', passFile], {
      encoding: 'utf8',
      env: childEnv,
    })
    assert.equal(res.status, 0, `${label}: ${res.stdout}\n${res.stderr}`)
    assert.equal(readFileSync(markerFile, 'utf8').trim(), 'ok', `${label} must execute test rather than silently exiting 0`)
    assert.match(res.stdout, /pass\s+1/i, `${label} output must report passing test count:\n${res.stdout}`)
  }
})

test(
  'run-node-tests CLI forwards SIGTERM and SIGHUP to terminate both the child node --test runner and its worker process',
  { skip: process.platform === 'win32' ? 'POSIX catchable SIGTERM/SIGHUP only' : false },
  async (t) => {
    const isAlive = (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return false
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    for (const sig of ['SIGTERM', 'SIGHUP']) {
      const dir = mkdtempSync(join(tmpdir(), `dsb-launcher-${sig.toLowerCase()}-`))
      t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

      const pidsFile = join(dir, 'pids.json')
      const slowFile = join(dir, 'slow.test.mjs')
      writeFileSync(
        slowFile,
        `import { test } from 'node:test'
import { writeFileSync } from 'node:fs'
test('waits until cancelled', async () => {
  writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ workerPid: process.pid, runnerPid: process.ppid }))
  await new Promise(resolve => setTimeout(resolve, 60_000))
})
`,
      )

      const childEnv = { ...process.env, DSB_TEST_CONCURRENCY: '2' }
      delete childEnv.NODE_TEST_CONTEXT

      const launcher = spawn(process.execPath, [LAUNCHER, '--test', '--test-timeout=60000', slowFile], {
        env: childEnv,
        stdio: 'pipe',
      })

      let recordedPids = null
      t.after(() => {
        if (launcher.exitCode === null && launcher.signalCode === null) {
          try { launcher.kill('SIGKILL') } catch {}
        }
        if (recordedPids) {
          for (const pid of [recordedPids.workerPid, recordedPids.runnerPid]) {
            if (isAlive(pid)) {
              try { process.kill(pid, 'SIGKILL') } catch {}
            }
          }
        }
      })

      const exitPromise = new Promise((resolveExit) => {
        launcher.once('exit', (code, signal) => resolveExit({ code, signal }))
      })

      // Wait for the child `node --test` runner to spawn the worker and enter the test body.
      const waitStart = Date.now()
      while (Date.now() - waitStart < 10_000) {
        try {
          const raw = readFileSync(pidsFile, 'utf8').trim()
          if (raw) {
            recordedPids = JSON.parse(raw)
            break
          }
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.ok(recordedPids, `${sig}: expected slow test worker to start and write PIDs`)
      assert.notEqual(recordedPids.runnerPid, launcher.pid, `${sig}: expected runner PID to be a child of launcher`)
      assert.equal(isAlive(recordedPids.runnerPid), true)
      assert.equal(isAlive(recordedPids.workerPid), true)

      // Send signal ONLY to the launcher PID (the exact supervisor cancellation path).
      launcher.kill(sig)

      const outcome = await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`launcher did not exit promptly after ${sig}`)), 5_000)),
      ])

      const expectedCode = 128 + osConstants.signals[sig]
      assert.ok(
        outcome.signal === sig || outcome.code === expectedCode,
        `expected ${sig} termination or exit ${expectedCode}, got ${JSON.stringify(outcome)}`,
      )

      // Allow a brief grace window for kernel process reaping, then verify neither runner nor worker survived.
      const reapDeadline = Date.now() + 2_000
      while ((isAlive(recordedPids.runnerPid) || isAlive(recordedPids.workerPid)) && Date.now() < reapDeadline) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal(isAlive(recordedPids.runnerPid), false, `child node --test runner pid=${recordedPids.runnerPid} must not survive ${sig}`)
      assert.equal(isAlive(recordedPids.workerPid), false, `test worker pid=${recordedPids.workerPid} must not survive ${sig}`)
    }
  },
)

test('ds-bot/package.json and app/package.json wire npm test through scripts/run-node-tests.mjs with exact preloads and globs', () => {
  const dsBotPkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
  const appPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'app', 'package.json'), 'utf8'))
  const appRunner = readFileSync(join(REPO_ROOT, 'app', 'scripts', 'run-tests.mjs'), 'utf8')

  assert.equal(
    dsBotPkg.scripts.test,
    'node ../scripts/run-node-tests.mjs --import ./test/harness-resolve.mjs --test --test-timeout=120000 --test-force-exit "test/*.test.js"',
  )
  assert.equal(appPkg.scripts.test, 'node scripts/run-tests.mjs')
  assert.equal(appPkg.scripts['test:browser'], 'node scripts/run-tests.mjs --browser-only')
  assert.match(appRunner, /from ['"]\.\.\/\.\.\/scripts\/run-node-tests\.mjs['"]/u)
  assert.match(appRunner, /--import.*reset-env\.mjs/u)
  assert.match(appRunner, /--test-timeout=120000/u)
  assert.match(appRunner, /--test-force-exit/u)
  assert.match(appRunner, /--test-concurrency=1/u)
})
