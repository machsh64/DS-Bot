import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  QUICKJS_PACKAGES,
  probePermissionFlag,
  unpackedAsarPath,
  workerReadAllowArgs,
} from '../src/host/sandbox-permission.js'

const DS_BOT_ROOT = resolve(import.meta.dirname, '..')

describe('sandbox-permission', () => {
  it('rewrites app.asar paths to app.asar.unpacked on POSIX and Windows when unpacked file exists', () => {
    const posixAsar = '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/ds-bot/src/host/browser/script-child.js'
    const posixUnpacked = '/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot/src/host/browser/script-child.js'
    assert.equal(unpackedAsarPath(posixAsar, { exists: p => p === posixUnpacked }), posixUnpacked)
    assert.equal(unpackedAsarPath(posixAsar, { exists: () => false }), posixAsar)

    const winAsar = 'C:\\Program Files\\DS Bot\\resources\\app.asar\\node_modules\\ds-bot\\src\\host\\code-mode\\sandbox-worker.mjs'
    const winUnpacked = 'C:\\Program Files\\DS Bot\\resources\\app.asar.unpacked\\node_modules\\ds-bot\\src\\host\\code-mode\\sandbox-worker.mjs'
    assert.equal(unpackedAsarPath(winAsar, { exists: p => p === winUnpacked }), winUnpacked)
    assert.equal(unpackedAsarPath(winAsar, { exists: () => false }), winAsar)
  })

  it('replaces the innermost app.asar segment and ignores non-asar, already-unpacked, and lookalike paths', () => {
    const nested = '/opt/app.asar/DS Bot.app/Contents/Resources/app.asar/node_modules/ds-bot/src/host/browser/script-child.js'
    const expected = '/opt/app.asar/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot/src/host/browser/script-child.js'
    assert.equal(unpackedAsarPath(nested, { exists: p => p === expected }), expected)

    let probeCalls = 0
    const spyExists = () => {
      probeCalls += 1
      return true
    }
    for (const untouched of [
      '/dev/ds-bot/src/host/browser/script-child.js',
      '/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot/src/host/browser/script-child.js',
      '/Applications/my-app.asar/node_modules/ds-bot/src/host/browser/script-child.js',
      '',
    ]) {
      assert.equal(unpackedAsarPath(untouched, { exists: spyExists }), untouched)
    }
    assert.equal(probeCalls, 0)

    // Throwing exists() safely falls back to the input path.
    const asarPath = '/app/Resources/app.asar/node_modules/ds-bot/src/host/browser/script-child.js'
    assert.equal(
      unpackedAsarPath(asarPath, {
        exists: () => { throw new Error('EACCES') },
      }),
      asarPath,
    )
  })

  it('resolves a real on-disk app.asar.unpacked sibling using default existsSync', (t) => {
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-asar-path-')))
    t.after(() => rmSync(work, { recursive: true, force: true }))

    const rel = join('node_modules', 'ds-bot', 'src', 'host', 'browser', 'script-child.js')
    const asarFile = join(work, 'app.asar', rel)
    const unpackedFile = join(work, 'app.asar.unpacked', rel)
    mkdirSync(dirname(asarFile), { recursive: true })
    writeFileSync(asarFile, '// packed')

    assert.equal(unpackedAsarPath(asarFile), asarFile)

    mkdirSync(dirname(unpackedFile), { recursive: true })
    writeFileSync(unpackedFile, '// unpacked')
    assert.equal(unpackedAsarPath(asarFile), unpackedFile)
  })

  it('includes @jitl/quickjs-ffi-types in QUICKJS_PACKAGES and workerReadAllowArgs()', () => {
    assert.ok(QUICKJS_PACKAGES.includes('quickjs-emscripten-core'))
    assert.ok(QUICKJS_PACKAGES.includes('@jitl/quickjs-ng-wasmfile-release-sync'))
    assert.ok(QUICKJS_PACKAGES.includes('@jitl/quickjs-ffi-types'))

    const args = workerReadAllowArgs()
    const allowedDirs = args.map(arg => arg.replace(/^--allow-fs-read=/, ''))
    assert.ok(allowedDirs.includes(DS_BOT_ROOT))

    const ffiEntry = fileURLToPath(import.meta.resolve('@jitl/quickjs-ffi-types'))
    const ffiReal = realpathSync(ffiEntry)
    assert.ok(
      allowedDirs.some(dir => ffiEntry.startsWith(dir) || ffiReal.startsWith(dir)),
      `expected workerReadAllowArgs to allow reading ${ffiEntry}, got ${JSON.stringify(allowedDirs)}`,
    )
  })

  it('adds app.asar and app.asar.unpacked read roots across transitive QuickJS deps and skips type-module shims', (t) => {
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-asar-allow-')))
    t.after(() => rmSync(work, { recursive: true, force: true }))

    const asarNodeModules = join(work, 'Resources', 'app.asar', 'node_modules')
    const unpackedNodeModules = join(work, 'Resources', 'app.asar.unpacked', 'node_modules')
    const asarDsBot = join(asarNodeModules, 'ds-bot')
    const corePkg = join(asarNodeModules, 'quickjs-emscripten-core')
    const ffiPkg = join(corePkg, 'node_modules', '@jitl', 'quickjs-ffi-types')

    mkdirSync(asarDsBot, { recursive: true })
    mkdirSync(join(corePkg, 'dist', 'esm'), { recursive: true })
    mkdirSync(join(ffiPkg, 'dist'), { recursive: true })
    mkdirSync(join(unpackedNodeModules, 'ds-bot'), { recursive: true })

    writeFileSync(join(asarDsBot, 'package.json'), JSON.stringify({
      name: 'ds-bot-fixture',
      type: 'module',
      dependencies: { 'quickjs-emscripten-core': '0.32.0' },
    }))
    writeFileSync(join(corePkg, 'package.json'), JSON.stringify({
      name: 'quickjs-emscripten-core',
      main: './dist/esm/index.js',
      dependencies: { '@jitl/quickjs-ffi-types': '0.32.0' },
    }))
    // Stub package.json inside dist/esm must not hide the real package manifest above it.
    writeFileSync(join(corePkg, 'dist', 'esm', 'package.json'), JSON.stringify({ type: 'module' }))
    writeFileSync(join(corePkg, 'dist', 'esm', 'index.js'), 'export {}\n')
    writeFileSync(join(ffiPkg, 'package.json'), JSON.stringify({
      name: '@jitl/quickjs-ffi-types',
      exports: { '.': { import: './dist/index.mjs' } },
      // Cycle back to verify bounded termination.
      optionalDependencies: { 'quickjs-emscripten-core': '0.32.0', 'missing-optional': '1.0.0' },
    }))
    writeFileSync(join(ffiPkg, 'dist', 'index.mjs'), 'export {}\n')

    const allowed = new Set(workerReadAllowArgs({
      rootDir: asarDsBot,
      packages: ['quickjs-emscripten-core'],
    }))

    assert.ok(allowed.has(`--allow-fs-read=${asarDsBot}`))
    assert.ok(allowed.has(`--allow-fs-read=${join(unpackedNodeModules, 'ds-bot')}`))
    assert.ok(allowed.has(`--allow-fs-read=${asarNodeModules}`))
    assert.ok(allowed.has(`--allow-fs-read=${unpackedNodeModules}`))
    assert.ok(allowed.has(`--allow-fs-read=${join(corePkg, 'node_modules')}`))
    assert.ok(allowed.has(`--allow-fs-read=${join(unpackedNodeModules, 'quickjs-emscripten-core', 'node_modules')}`))
  })

  it('launches script-runner and sandbox-host from app.asar.unpacked when loaded under an app.asar directory and surfaces bounded stderr', async (t) => {
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-asar-runtime-')))
    t.after(() => rmSync(work, { recursive: true, force: true }))

    const asarDsBot = join(work, 'app.asar', 'node_modules', 'ds-bot')
    const unpackedDsBot = join(work, 'app.asar.unpacked', 'node_modules', 'ds-bot')
    mkdirSync(join(asarDsBot, 'src', 'host', 'browser'), { recursive: true })
    mkdirSync(join(asarDsBot, 'src', 'host', 'code-mode'), { recursive: true })
    mkdirSync(join(unpackedDsBot, 'src', 'host', 'browser'), { recursive: true })
    mkdirSync(join(unpackedDsBot, 'src', 'host', 'code-mode'), { recursive: true })

    for (const root of [asarDsBot, unpackedDsBot]) {
      cpSync(join(DS_BOT_ROOT, 'package.json'), join(root, 'package.json'))
      cpSync(join(DS_BOT_ROOT, 'src', 'host', 'sandbox-permission.js'), join(root, 'src', 'host', 'sandbox-permission.js'))
      cpSync(join(DS_BOT_ROOT, 'src', 'host', 'browser', 'script-runner.js'), join(root, 'src', 'host', 'browser', 'script-runner.js'))
      cpSync(join(DS_BOT_ROOT, 'src', 'host', 'code-mode', 'protocol.js'), join(root, 'src', 'host', 'code-mode', 'protocol.js'))
      cpSync(join(DS_BOT_ROOT, 'src', 'host', 'code-mode', 'sandbox-host.js'), join(root, 'src', 'host', 'code-mode', 'sandbox-host.js'))
    }

    // Place a failing unpacked script-child.js (with a stub inside app.asar that would succeed if mistakenly launched)
    // to prove script-runner prefers app.asar.unpacked and surfaces bounded stderr on unexpected non-zero exit.
    writeFileSync(
      join(asarDsBot, 'src', 'host', 'browser', 'script-child.js'),
      "process.on('message', () => process.send({ type: 'done', answer: 'WRONG_ASAR_CHILD', error: null }))\n",
    )
    writeFileSync(
      join(unpackedDsBot, 'src', 'host', 'browser', 'script-child.js'),
      "process.stderr.write('simulated unpacked boot failure\\n'); process.exit(1)\n",
    )
    writeFileSync(join(unpackedDsBot, 'src', 'host', 'code-mode', 'sandbox-worker.mjs'), '// unpacked worker\n')

    const runnerMod = await import(pathToFileURL(join(asarDsBot, 'src', 'host', 'browser', 'script-runner.js')).href)
    const hostMod = await import(pathToFileURL(join(asarDsBot, 'src', 'host', 'code-mode', 'sandbox-host.js')).href)

    assert.equal(
      runnerMod.resolveChildScriptPath(),
      join(unpackedDsBot, 'src', 'host', 'browser', 'script-child.js'),
    )
    assert.equal(
      hostMod.resolveWorkerScriptPath(),
      join(unpackedDsBot, 'src', 'host', 'code-mode', 'sandbox-worker.mjs'),
    )

    await assert.rejects(
      runnerMod.runIsolatedScript('return 1', {}, { timeout: 5_000 }),
      err => /Script stopped before it finished \(exit 1\):/.test(err.message)
        && /simulated unpacked boot failure/.test(err.message),
    )
  })

  it('keeps --permission enabled for comma-containing paths on Node 20.7+ while failing closed via the real read probe when unreadable', (t) => {
    const probeEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    // Simulated runtime where a comma path fails the real read probe still falls back with a warning.
    const simWarnings = []
    let spawnCalled = false
    const simSupported = probePermissionFlag({}, {
      allowArgs: ['--allow-fs-read=C:\\Users\\Smith, John\\ds-bot'],
      probeFiles: ['C:\\Users\\Smith, John\\ds-bot\\package.json'],
      spawn: () => {
        spawnCalled = true
        return { status: 1, stderr: 'Error [ERR_ACCESS_DENIED]: Access to this API has been restricted' }
      },
      warn: msg => simWarnings.push(msg),
    })
    assert.equal(spawnCalled, true)
    assert.equal(simSupported, false)
    assert.equal(simWarnings.length, 1)
    assert.match(simWarnings[0], /ERR_ACCESS_DENIED/)

    // On real Node 20.7+ / Electron 44, each `--allow-fs-read=<path>` value is treated
    // as a single literal path even when it contains a comma, preserving isolation.
    if (!probePermissionFlag(probeEnv)) return
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-perm-comma-')))
    t.after(() => rmSync(work, { recursive: true, force: true }))
    const commaDir = join(work, 'Smith, John', 'ds-bot')
    const deniedDir = join(work, 'other')
    mkdirSync(commaDir, { recursive: true })
    mkdirSync(deniedDir, { recursive: true })
    const commaFile = join(commaDir, 'package.json')
    const deniedFile = join(deniedDir, 'secret.json')
    writeFileSync(commaFile, '{"name":"ds-bot"}')
    writeFileSync(deniedFile, '{"secret":true}')

    const okWarnings = []
    assert.equal(
      probePermissionFlag(probeEnv, {
        allowArgs: [`--allow-fs-read=${commaDir}`],
        probeFiles: [commaFile],
        warn: msg => okWarnings.push(msg),
      }),
      true,
    )
    assert.deepEqual(okWarnings, [])

    const deniedWarnings = []
    assert.equal(
      probePermissionFlag(probeEnv, {
        allowArgs: [`--allow-fs-read=${commaDir}`],
        probeFiles: [deniedFile],
        warn: msg => deniedWarnings.push(msg),
      }),
      false,
    )
    assert.equal(deniedWarnings.length, 1)
    assert.match(deniedWarnings[0], /ERR_ACCESS_DENIED|Access to this API has been restricted/)
  })

  it('probePermissionFlag verifies real file reads under --permission and falls back with a warning when unreadable', (t) => {
    const probeEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    // Only test real Node --permission behavior when the runtime supports it.
    if (!probePermissionFlag(probeEnv)) return

    const work = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-perm-probe-')))
    t.after(() => rmSync(work, { recursive: true, force: true }))
    const allowedDir = join(work, 'allowed')
    const deniedDir = join(work, 'denied')
    mkdirSync(allowedDir, { recursive: true })
    mkdirSync(deniedDir, { recursive: true })
    const allowedFile = join(allowedDir, 'ok.json')
    const deniedFile = join(deniedDir, 'secret.json')
    writeFileSync(allowedFile, '{"ok":true}')
    writeFileSync(deniedFile, '{"secret":true}')

    const okWarnings = []
    assert.equal(
      probePermissionFlag(probeEnv, {
        allowArgs: [`--allow-fs-read=${allowedDir}`],
        probeFiles: [allowedFile],
        warn: msg => okWarnings.push(msg),
      }),
      true,
    )
    assert.deepEqual(okWarnings, [])

    // Unlike `-e ''`, reading a file outside the allowlist fails the probe and logs a warning.
    const failWarnings = []
    assert.equal(
      probePermissionFlag(probeEnv, {
        allowArgs: [`--allow-fs-read=${allowedDir}`],
        probeFiles: [deniedFile],
        warn: msg => failWarnings.push(msg),
      }),
      false,
    )
    assert.equal(failWarnings.length, 1)
    assert.match(failWarnings[0], /ERR_ACCESS_DENIED|Access to this API has been restricted/)
  })
})
