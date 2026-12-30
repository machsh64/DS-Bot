import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildNodeArgs,
  discoverTestFiles,
  hasPositionalTarget,
  resolveExitResult,
} from './run-tests.mjs'

const MOBILE_ROOT = resolve(import.meta.dirname, '..')
const RUNNER_PATH = resolve(import.meta.dirname, 'run-tests.mjs')

describe('mobile/scripts/run-tests.mjs argument parsing', () => {
  it('treats space-separated and =-separated Node --test value flags as non-positional', () => {
    const valueFlagCases = [
      ['--test-skip-pattern', 'slow'],
      ['--test-skip-pattern=slow'],
      ['--test-name-pattern', 'sync'],
      ['--test-name-pattern=sync'],
      ['--test-isolation', 'none'],
      ['--test-isolation=none'],
      ['--test-coverage-include', 'src/**'],
      ['--test-coverage-include=src/**'],
      ['--test-coverage-exclude', '**/fixtures/**'],
      ['--test-coverage-exclude=**/fixtures/**'],
      ['--test-coverage-branches', '80'],
      ['--test-coverage-functions', '80'],
      ['--test-coverage-lines', '80'],
      ['--test-global-setup', 'setup.mjs'],
      ['--test-global-setup=setup.mjs'],
      ['--test-global-teardown', 'teardown.mjs'],
      ['--test-global-teardown=teardown.mjs'],
      ['--test-rerun-failures', 'state.json'],
      ['--test-reporter', 'spec', '--test-reporter-destination', 'stdout'],
      ['--test-shard', '1/2', '--test-concurrency', '2', '--test-timeout', '30000'],
    ]

    for (const args of valueFlagCases) {
      assert.equal(
        hasPositionalTarget(args),
        false,
        `expected ${JSON.stringify(args)} not to be treated as a positional target`,
      )
      const nodeArgs = buildNodeArgs(args)
      assert.ok(
        nodeArgs.includes('scripts/run-tests.test.mjs'),
        `expected discovered test files to be appended for ${JSON.stringify(args)}`,
      )
    }
  })

  it('handles Node CLI value/boolean flags, attached short flags, and rejects ambiguous unlisted flags', () => {
    const generalNodeValueFlagCases = [
      ['--title', 'mobile-unit'],
      ['--title=mobile-unit'],
      ['--input-type', 'module'],
      ['--watch-path', 'src'],
      ['--watch', '--watch-path', 'src/team/demo-link.test.ts'],
      ['--disable-warning', 'DEP0040'],
      ['--redirect-warnings', '/tmp/warnings.log'],
      ['--cpu-prof-dir', '/tmp/prof'],
      ['-r./setup.mjs'],
      ['-Cproduction'],
      ['--unknown-value-flag=some-val'],
    ]

    for (const args of generalNodeValueFlagCases) {
      assert.equal(
        hasPositionalTarget(args),
        false,
        `expected ${JSON.stringify(args)} not to drop discovered test files`,
      )
      const nodeArgs = buildNodeArgs(args)
      assert.ok(
        nodeArgs.includes('scripts/run-tests.test.mjs'),
        `expected discovered test files to be appended for ${JSON.stringify(args)}`,
      )
    }

    assert.equal(hasPositionalTarget(['--title', 'mobile-unit', 'src/team/demo-link.test.ts']), true)
    assert.deepEqual(buildNodeArgs(['--title', 'mobile-unit', 'src/team/demo-link.test.ts']), [
      '--test',
      '--test-timeout=60000',
      '--test-force-exit',
      '--title',
      'mobile-unit',
      'src/team/demo-link.test.ts',
    ])
    assert.equal(hasPositionalTarget(['--no-warnings', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--trace-warnings', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--experimental-transform-types', './custom-check.mjs']), true)
    assert.deepEqual(buildNodeArgs(['--experimental-transform-types', './custom-check.mjs']), [
      '--test',
      '--test-timeout=60000',
      '--test-force-exit',
      '--experimental-transform-types',
      './custom-check.mjs',
    ])
    assert.equal(hasPositionalTarget(['-r./setup.mjs', './smoke.mjs']), true)
    assert.equal(hasPositionalTarget(['-Cproduction', 'src/team']), true)
    assert.equal(hasPositionalTarget(['--unknown-boolean-flag']), false)
    assert.equal(hasPositionalTarget(['--unknown-boolean-flag', '--', './custom-check.mjs']), true)
    assert.equal(hasPositionalTarget(['--unknown-value-flag=some-val', './custom-check.mjs']), true)
    assert.throws(
      () => hasPositionalTarget(['--unknown-flag', 'some-arg']),
      /ambiguous option --unknown-flag followed by some-arg; use --unknown-flag=some-arg or separate test targets with --/,
    )
    assert.throws(
      () => buildNodeArgs(['--unknown-flag', 'src/team/demo-link.test.ts']),
      /ambiguous option --unknown-flag followed by src\/team\/demo-link\.test\.ts/,
    )
  })

  it('detects positional targets alongside boolean and value flags', () => {
    assert.equal(hasPositionalTarget(['src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--test-only', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--test-skip-pattern', 'slow', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--test-skip-pattern=slow', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--']), false)

    const targeted = buildNodeArgs(['--test-skip-pattern', 'slow', 'src/team/demo-link.test.ts'])
    assert.deepEqual(targeted, [
      '--test',
      '--test-timeout=60000',
      '--test-force-exit',
      '--test-skip-pattern',
      'slow',
      'src/team/demo-link.test.ts',
    ])
  })

  it('fails fast when a space-separated value flag is missing its value', () => {
    assert.throws(
      () => hasPositionalTarget(['--test-skip-pattern']),
      /missing value for option --test-skip-pattern/,
    )
    assert.throws(
      () => buildNodeArgs(['--test-only', '--test-timeout']),
      /missing value for option --test-timeout/,
    )
  })

  it('recursively discovers tests under src/, plugins/, and scripts/', t => {
    const files = discoverTestFiles()
    assert.ok(files.some(f => f.startsWith('src/')), 'expected tests under src/')
    assert.ok(files.some(f => f.startsWith('plugins/')), 'expected tests under plugins/')
    assert.ok(files.includes('scripts/run-tests.test.mjs'), 'expected self-test under scripts/')

    const fixtureDir = mkdtempSync(join(tmpdir(), 'mobile-run-tests-discover-'))
    const emptyDir = mkdtempSync(join(tmpdir(), 'mobile-run-tests-empty-'))
    t.after(() => {
      rmSync(fixtureDir, { recursive: true, force: true })
      rmSync(emptyDir, { recursive: true, force: true })
    })

    mkdirSync(join(fixtureDir, 'src', 'a', 'b'), { recursive: true })
    mkdirSync(join(fixtureDir, 'src', 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(fixtureDir, 'plugins', 'sub'), { recursive: true })
    writeFileSync(join(fixtureDir, 'src', 'a', 'b', 'nested.test.mjs'), '')
    writeFileSync(join(fixtureDir, 'src', 'a', 'b', 'helper.ts'), '')
    writeFileSync(join(fixtureDir, 'src', 'node_modules', 'pkg', 'ignored.test.mjs'), '')
    writeFileSync(join(fixtureDir, 'plugins', 'sub', 'plugin.test.js'), '')

    assert.deepEqual(discoverTestFiles(fixtureDir), [
      'plugins/sub/plugin.test.js',
      'src/a/b/nested.test.mjs',
    ])
    assert.deepEqual(discoverTestFiles(emptyDir), [])
    assert.throws(
      () => buildNodeArgs([], emptyDir),
      /no mobile test files discovered under src\/, plugins\/, or scripts\//,
    )
  })

  it('propagates child exit codes and CLI argument errors via spawnSync', t => {
    const dir = mkdtempSync(join(tmpdir(), 'mobile-run-tests-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const passFile = join(dir, 'pass.test.mjs')
    const failFile = join(dir, 'fail.test.mjs')
    writeFileSync(passFile, "import { test } from 'node:test'\ntest('ok', () => {})\n")
    writeFileSync(
      failFile,
      "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\ntest('fail', () => { assert.equal(1, 2) })\n",
    )

    const cleanEnv = { ...process.env }
    delete cleanEnv.NODE_TEST_CONTEXT

    const passResult = spawnSync(process.execPath, [RUNNER_PATH, passFile], {
      cwd: MOBILE_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
    })
    assert.equal(passResult.status, 0, `expected exit 0 for passing test, got stderr: ${passResult.stderr}`)

    const failResult = spawnSync(process.execPath, [RUNNER_PATH, failFile], {
      cwd: MOBILE_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
    })
    assert.equal(failResult.status, 1, `expected exit 1 for failing test, got stdout: ${failResult.stdout}\nstderr: ${failResult.stderr}`)

    const argErrResult = spawnSync(process.execPath, [RUNNER_PATH, '--test-skip-pattern'], {
      cwd: MOBILE_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
    })
    assert.equal(argErrResult.status, 1, 'expected exit 1 for missing flag value')
    assert.match(argErrResult.stderr, /missing value for option --test-skip-pattern/)

    const ambiguousErrResult = spawnSync(process.execPath, [RUNNER_PATH, '--unknown-flag', 'some-arg'], {
      cwd: MOBILE_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
    })
    assert.equal(ambiguousErrResult.status, 1, 'expected exit 1 for ambiguous unlisted option')
    assert.match(ambiguousErrResult.stderr, /ambiguous option --unknown-flag followed by some-arg/)
  })

  it('formats spawn errors, termination signals, and exit statuses via resolveExitResult', () => {
    assert.deepEqual(resolveExitResult({ status: 0, signal: null }), {
      code: 0,
      errorMessage: null,
    })
    assert.deepEqual(resolveExitResult({ status: 2, signal: null }), {
      code: 2,
      errorMessage: null,
    })
    assert.deepEqual(resolveExitResult({ status: null, signal: 'SIGTERM' }), {
      code: 1,
      errorMessage: 'run-tests: terminated by signal SIGTERM',
    })
    assert.deepEqual(
      resolveExitResult({ status: null, signal: null, error: new Error('spawn ENOENT') }),
      {
        code: 1,
        errorMessage: 'run-tests: spawn ENOENT',
      },
    )
    assert.deepEqual(resolveExitResult({ status: null, signal: null }), {
      code: 1,
      errorMessage: null,
    })
  })
})
