import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { buildBrowserBatchArgs, classifyTestFiles, parseRunTestsArgs } from '../scripts/run-tests.mjs'
import { launchTestBrowser } from './helpers/test-browser.mjs'

const none = () => false
const launch = async options => options

test('a missing browser skips locally and fails in CI', async () => {
  assert.equal(await launchTestBrowser({ env: {}, exists: none, launch }), null)
  assert.equal(await launchTestBrowser({ env: { BROWSER_EXECUTABLE_PATH: '   ' }, exists: none, launch }), null)
  assert.equal(await launchTestBrowser({ env: { CI: 'false' }, exists: none, launch }), null)
  assert.equal(await launchTestBrowser({ env: { CI: '0' }, exists: none, launch }), null)
  await assert.rejects(launchTestBrowser({ env: { CI: 'true' }, exists: none, launch }), /playwright-core install/)
  await assert.rejects(launchTestBrowser({ env: { CI: '1' }, exists: none, launch }), /playwright-core install/)
  await assert.rejects(launchTestBrowser({ env: { DSB_REQUIRE_BROWSER: '1' }, exists: none, launch }), /playwright-core install/)
  await assert.rejects(launchTestBrowser({ env: { BROWSER_EXECUTABLE_PATH: '/none' }, exists: none, launch }), /does not exist: \/none/)
})

test('a browser that is present but cannot start fails everywhere, and falls back across unpinned candidates', async () => {
  const crash = async () => { throw new Error('Target page, context or browser has been closed') }
  await assert.rejects(launchTestBrowser({ env: {}, exists: () => true, launch: crash }), /has been closed/)

  const full = chromium.executablePath()
  const shell = path => path.includes('chromium_headless_shell-')
  const attempted = []
  const fallbackLaunch = async (options) => {
    attempted.push(options.executablePath)
    if (options.executablePath === undefined) throw new Error('headless shell failed to boot')
    return options
  }
  const env = { ...process.env, CI: 'true', BROWSER_EXECUTABLE_PATH: '' }
  const launched = await launchTestBrowser({ env, exists: path => shell(path) || path === full, launch: fallbackLaunch })
  assert.equal(launched.executablePath, full)
  assert.deepEqual(attempted, [undefined, full])

  const pinnedAttempts = []
  await assert.rejects(
    launchTestBrowser({
      env: { ...env, BROWSER_EXECUTABLE_PATH: '/custom/chrome' },
      exists: () => true,
      launch: async (options) => {
        pinnedAttempts.push(options.executablePath)
        throw new Error('pinned browser failed')
      },
    }),
    /pinned browser failed/,
  )
  assert.deepEqual(pinnedAttempts, ['/custom/chrome'])
})

test('the headless shell comes first, then full Playwright Chromium, then an installed browser', async () => {
  const full = chromium.executablePath()
  const shell = path => path.includes('chromium_headless_shell-')
  // Windows looks for installed browsers under PROGRAMFILES and LOCALAPPDATA, so keep the real environment.
  const env = { ...process.env, CI: 'true', BROWSER_EXECUTABLE_PATH: '' }
  const pick = async exists => (await launchTestBrowser({ env, exists, launch })).executablePath
  assert.equal(await pick(path => shell(path) || path === full), undefined)
  assert.equal(await pick(path => path === full), full)
  const installed = await pick(path => path !== full && !shell(path))
  assert.ok(installed && installed !== full)
})

test('every desktop browser test launches through the shared helper, so none can skip in CI', () => {
  const dir = new URL('./', import.meta.url)
  const helperDir = new URL('./helpers/', import.meta.url)
  const directTests = readdirSync(dir)
    .filter(name => name.endsWith('.test.mjs'))
    .filter(name => /\bchromium\s*\.\s*launch\w*\s*\(/u.test(readFileSync(new URL(name, dir), 'utf8')))
  const directHelpers = readdirSync(helperDir)
    .filter(name => name.endsWith('.mjs') && name !== 'test-browser.mjs')
    .filter(name => /\bchromium\s*\.\s*launch\w*\s*\(/u.test(readFileSync(new URL(name, helperDir), 'utf8')))
    .map(name => `helpers/${name}`)
  assert.deepEqual([...directTests, ...directHelpers], [])
})

test('run-tests.mjs rejects positional file selectors and shared file reporter destinations across two batches', () => {
  const runner = fileURLToPath(new URL('../scripts/run-tests.mjs', import.meta.url))
  const run = args => spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8' })

  const positional = run(['--browser-only', 'test/app-patch.test.mjs'])
  assert.equal(positional.status, 2)
  assert.match(positional.stderr, /Unsupported argument/u)

  const sharedDestEq = run(['--test-reporter=junit', '--test-reporter-destination=results.xml'])
  assert.equal(sharedDestEq.status, 2)
  assert.match(sharedDestEq.stderr, /--test-reporter-destination/u)

  const sharedDestSpace = run(['--test-reporter', 'junit', '--test-reporter-destination', 'results.xml'])
  assert.equal(sharedDestSpace.status, 2)
  assert.match(sharedDestSpace.stderr, /--test-reporter-destination/u)

  const sharedRerun = run(['--test-rerun-failures=state.json'])
  assert.equal(sharedRerun.status, 2)
  assert.match(sharedRerun.stderr, /--test-rerun-failures/u)

  const sharedRerunSpace = run(['--test-rerun-failures', 'state.json'])
  assert.equal(sharedRerunSpace.status, 2)
  assert.match(sharedRerunSpace.stderr, /--test-rerun-failures/u)

  const sharedCoverage = run(['--experimental-test-coverage', '--test-coverage-lines=80'])
  assert.equal(sharedCoverage.status, 2)
  assert.match(sharedCoverage.stderr, /--experimental-test-coverage/u)

  const missingVal = run(['--unit-only', '--test-name-pattern'])
  assert.equal(missingVal.status, 2)
  assert.match(missingVal.stderr, /requires a value/u)

  const bothModes = run(['--unit-only', '--browser-only'])
  assert.equal(bothModes.status, 2)
  assert.match(bothModes.stderr, /Cannot pass both/u)
})

test('parseRunTestsArgs allows single-batch coverage/rerun/reporter flags and non-conflicting experimental flags', () => {
  assert.deepEqual(
    parseRunTestsArgs(['--unit-only', '--experimental-test-coverage', '--test-coverage-lines=80']),
    {
      browserOnly: false,
      unitOnly: true,
      passThroughArgs: ['--experimental-test-coverage', '--test-coverage-lines=80'],
    },
  )
  assert.deepEqual(
    parseRunTestsArgs(['--browser-only', '--experimental-test-coverage']),
    {
      browserOnly: true,
      unitOnly: false,
      passThroughArgs: ['--experimental-test-coverage'],
    },
  )
  assert.deepEqual(
    parseRunTestsArgs(['--experimental-test-tag-filter', 'smoke', '--experimental-test-module-mocks']),
    {
      browserOnly: false,
      unitOnly: false,
      passThroughArgs: ['--experimental-test-tag-filter', 'smoke', '--experimental-test-module-mocks'],
    },
  )
  assert.deepEqual(
    parseRunTestsArgs(['--unit-only', '--test-rerun-failures=state.json', '--test-reporter-destination', 'unit.xml']),
    {
      browserOnly: false,
      unitOnly: true,
      passThroughArgs: ['--test-rerun-failures=state.json', '--test-reporter-destination', 'unit.xml'],
    },
  )
  assert.deepEqual(
    parseRunTestsArgs(['--test-reporter=spec', '--test-reporter-destination=stdout']),
    {
      browserOnly: false,
      unitOnly: false,
      passThroughArgs: ['--test-reporter=spec', '--test-reporter-destination=stdout'],
    },
  )
})

test('buildBrowserBatchArgs keeps browser suites serialized in two-batch runs unless --browser-only is explicit', () => {
  assert.deepEqual(
    buildBrowserBatchArgs(['--test-concurrency=2', '--test-name-pattern=scroll'], false),
    ['--test-concurrency=1', '--test-name-pattern=scroll'],
  )
  assert.deepEqual(
    buildBrowserBatchArgs(['--test_concurrency', '4', '--test-reporter=spec'], false),
    ['--test-concurrency=1', '--test-reporter=spec'],
  )
  assert.deepEqual(
    buildBrowserBatchArgs(['--test-name-pattern', '--test-concurrency', '--test-reporter=spec'], false),
    ['--test-concurrency=1', '--test-name-pattern', '--test-concurrency', '--test-reporter=spec'],
  )
  assert.deepEqual(
    buildBrowserBatchArgs(['--test-skip-pattern', '--test-concurrency=2', '--test-concurrency', '4'], false),
    ['--test-concurrency=1', '--test-skip-pattern', '--test-concurrency=2'],
  )
  assert.deepEqual(
    buildBrowserBatchArgs(['--test-concurrency=2', '--test-name-pattern=scroll'], true),
    ['--test-concurrency=2', '--test-name-pattern=scroll'],
  )
  assert.deepEqual(
    buildBrowserBatchArgs(['--test-name-pattern=scroll'], true),
    ['--test-concurrency=1', '--test-name-pattern=scroll'],
  )
})

test('app/package.json wires npm test and test:browser through app/scripts/run-tests.mjs and scripts/run-node-tests.mjs', () => {
  const appPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const appRunner = readFileSync(new URL('../scripts/run-tests.mjs', import.meta.url), 'utf8')
  assert.equal(appPkg.scripts.test, 'node scripts/run-tests.mjs')
  assert.equal(appPkg.scripts['test:browser'], 'node scripts/run-tests.mjs --browser-only')
  assert.match(appRunner, /from ['"]\.\.\/\.\.\/scripts\/run-node-tests\.mjs['"]/u)
  assert.match(appRunner, /--import.*reset-env\.mjs/u)
  assert.match(appRunner, /--test-timeout=120000/u)
  assert.match(appRunner, /--test-force-exit/u)
  assert.match(appRunner, /--test-concurrency=1/u)
})

test('classifyTestFiles separates desktop browser suites (including transitive helper imports) from unit suites', () => {
  const { unitFiles, browserFiles } = classifyTestFiles()
  assert.deepEqual(browserFiles, [
    'test/session-scroll-restore.test.mjs',
    'test/session-virtual-scroll-blank.test.mjs',
    'test/transcript-tall-scroll-e2e.test.mjs',
    'test/user-copy-layout.test.mjs',
  ])
  assert.ok(unitFiles.includes('test/test-browser.test.mjs'))
  assert.ok(!browserFiles.includes('test/test-browser.test.mjs'))

  const tempRoot = mkdtempSync(join(tmpdir(), 'dsb-classify-tests-'))
  try {
    mkdirSync(join(tempRoot, 'helpers'), { recursive: true })
    writeFileSync(join(tempRoot, 'helpers', 'test-browser.mjs'), 'export const launchTestBrowser = () => null\n')
    writeFileSync(join(tempRoot, 'helpers', 'wrapper.mjs'), "export { launchTestBrowser } from './test-browser.mjs'\n")
    writeFileSync(join(tempRoot, 'indirect-browser.test.mjs'), "import { launchTestBrowser } from './helpers/wrapper.mjs'\n")
    writeFileSync(join(tempRoot, 'plain-unit.test.mjs'), "import assert from 'node:assert/strict'\n")
    writeFileSync(join(tempRoot, 'test-browser.test.mjs'), "import { launchTestBrowser } from './helpers/test-browser.mjs'\n")
    assert.deepEqual(classifyTestFiles(tempRoot), {
      unitFiles: ['test/plain-unit.test.mjs', 'test/test-browser.test.mjs'],
      browserFiles: ['test/indirect-browser.test.mjs'],
    })
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
