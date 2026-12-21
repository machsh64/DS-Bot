import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { parsePrimaryRuntime, workspaceDependencyPaths } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import { canRunPrimaryRuntime, compileallExcludePattern, downloadArchive, precompilePrimaryRuntimePython, PRIMARY_RUNTIME_PRECOMPILED_MARKER, primaryRuntimeManifest, runtimeReusable, runtimeTarget } from '../scripts/prepare-runtime.mjs'

/** An answer the download can read, standing in for fetch's Response. */
function answer(status, body = '') {
  return { ok: status >= 200 && status < 300, status, arrayBuffer: async () => new Uint8Array(Buffer.from(body)).buffer }
}

/** Collect what the download logs, and stop the retry delays from being real. */
function recorder() {
  const logged = []
  const delays = []
  const original = { warn: console.warn, error: console.error }
  console.warn = (line) => { logged.push(`warn ${String(line)}`) }
  console.error = (line) => { logged.push(`error ${String(line)}`) }
  return {
    logged,
    delays,
    sleepImpl: async (ms) => { delays.push(ms) },
    restore: () => { console.warn = original.warn; console.error = original.error },
  }
}

describe('downloadArchive', () => {
  const url = 'https://example.invalid/archive.tar.gz'

  test('retries a gateway error with the configured backoff and returns the bytes', async () => {
    const log = recorder()
    try {
      const answers = [answer(504), answer(502), answer(200, 'payload')]
      const bytes = await downloadArchive(url, 1000, {
        fetchImpl: async () => answers.shift(),
        sleepImpl: log.sleepImpl,
      })
      assert.equal(bytes.toString(), 'payload')
      assert.deepEqual(log.delays, [5000, 20000])
      assert.equal(log.logged.length, 2)
      assert.match(log.logged[0], /attempt 1\/4 failed/u)
      assert.match(log.logged[0], /504/u)
    } finally { log.restore() }
  })

  test('gives up after three retries and reports every attempt', async () => {
    const log = recorder()
    try {
      let calls = 0
      await assert.rejects(
        downloadArchive(url, 1000, { fetchImpl: async () => { calls += 1; return answer(504) }, sleepImpl: log.sleepImpl }),
        /504/u,
      )
      assert.equal(calls, 4)
      assert.deepEqual(log.delays, [5000, 20000, 60000])
      assert.equal(log.logged.length, 4)
      assert.match(log.logged[3], /attempt 4\/4 failed, giving up/u)
    } finally { log.restore() }
  })

  test('does not retry a refusal the next attempt cannot change', async () => {
    const log = recorder()
    try {
      let calls = 0
      await assert.rejects(
        downloadArchive(url, 1000, { fetchImpl: async () => { calls += 1; return answer(404) }, sleepImpl: log.sleepImpl }),
        /404/u,
      )
      assert.equal(calls, 1)
      assert.deepEqual(log.delays, [])
      assert.match(log.logged[0], /giving up/u)
    } finally { log.restore() }
  })

  test('retries a dropped connection', async () => {
    const log = recorder()
    try {
      let calls = 0
      const bytes = await downloadArchive(url, 1000, {
        fetchImpl: async () => {
          calls += 1
          if (calls === 1) throw new TypeError('fetch failed')
          return answer(200, 'payload')
        },
        sleepImpl: log.sleepImpl,
      })
      assert.equal(bytes.toString(), 'payload')
      assert.equal(calls, 2)
      assert.deepEqual(log.delays, [5000])
      assert.match(log.logged[0], /TypeError: fetch failed/u)
    } finally { log.restore() }
  })
})

describe('runtimeTarget', () => {
  test('maps the platforms electron-builder packs for to the lock\'s targets', () => {
    assert.equal(runtimeTarget('win32', 'x64'), 'win-x64')
    assert.equal(runtimeTarget('darwin', 'x64'), 'mac-x64')
    assert.equal(runtimeTarget('darwin', 'arm64'), 'mac-arm64')
    assert.equal(runtimeTarget('linux', 'x64'), 'linux-x64')
    assert.equal(runtimeTarget('linux', 'arm64'), 'linux-arm64')
    assert.equal(runtimeTarget('win32', 'arm64'), undefined)
    assert.equal(runtimeTarget('freebsd', 'x64'), undefined)
  })
})

describe('primaryRuntimeManifest', () => {
  test('carries the platform, both interpreters and the locked wheels, but no pnpm', () => {
    const manifest = primaryRuntimeManifest('win-x64', '0.2.2')
    assert.equal(manifest.platform, 'win32')
    assert.equal(manifest.arch, 'x64')
    assert.equal(manifest.desktopVersion, '0.2.2')
    assert.match(manifest.payloadDigest, /^[a-f0-9]{64}$/u)
    assert.match(manifest.node, /^\d+\.\d+\.\d+$/u)
    assert.equal('pnpm' in manifest, false)
    assert.match(manifest.python, /^\d+\.\d+\.\d+$/u)
    assert.equal(manifest.pythonPackages['python-docx'], '1.2.0')
    // The tool validates the manifest the same way it reads one from a prepared payload.
    assert.deepEqual(parsePrimaryRuntime(manifest).payloadDigest, manifest.payloadDigest)
  })

  test('maps mac and linux targets to the manifest platform names', () => {
    assert.deepEqual([primaryRuntimeManifest('mac-arm64', '1').platform, primaryRuntimeManifest('mac-arm64', '1').arch], ['darwin', 'arm64'])
    assert.deepEqual([primaryRuntimeManifest('linux-x64', '1').platform, primaryRuntimeManifest('linux-x64', '1').arch], ['linux', 'x64'])
  })

  test('changes the digest with the target', () => {
    assert.notEqual(primaryRuntimeManifest('mac-x64', '1').payloadDigest, primaryRuntimeManifest('mac-arm64', '1').payloadDigest)
  })
})

describe('runtimeReusable', () => {
  const target = runtimeTarget(process.platform, process.arch)
  const manifest = primaryRuntimeManifest(target ?? 'win-x64', '1.0.0')
  let output
  let root
  before(() => {
    output = mkdtempSync(join(tmpdir(), 'ds-bot-runtime-'))
    root = join(output, 'primary-runtime')
  })
  after(() => { rmSync(output, { recursive: true, force: true }) })

  test('is false without a payload, enforces precompiled marker on native hosts, and false on a digest change', () => {
    const nativeHost = { platform: manifest.platform, arch: manifest.arch }
    const foreignHost = manifest.platform === 'linux' && manifest.arch === 'x64'
      ? { platform: 'darwin', arch: 'arm64' }
      : { platform: 'linux', arch: 'x64' }
    assert.equal(runtimeReusable(output, manifest, nativeHost), false)
    const entries = workspaceDependencyPaths(root, manifest)
    for (const path of [entries.python, entries.node]) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, '')
    }
    mkdirSync(entries.pythonPackages, { recursive: true })
    writeFileSync(join(root, 'runtime.json'), JSON.stringify(manifest))
    // Cross-platform staged payload without .pyc-precompiled marker is reusable on a foreign host
    // but NOT on a native host, so native builds never skip precompiling bytecode (#2352).
    assert.equal(runtimeReusable(output, manifest, foreignHost), true)
    assert.equal(runtimeReusable(output, manifest, nativeHost), false)
    // Stale marker with a mismatched digest must NOT satisfy native reuse.
    writeFileSync(join(root, PRIMARY_RUNTIME_PRECOMPILED_MARKER), JSON.stringify({ payloadDigest: 'stale', opt: [0, 1, 2] }))
    assert.equal(runtimeReusable(output, manifest, nativeHost), false)
    writeFileSync(join(root, PRIMARY_RUNTIME_PRECOMPILED_MARKER), JSON.stringify({ payloadDigest: manifest.payloadDigest, opt: [0, 1, 2] }))
    assert.equal(runtimeReusable(output, manifest, nativeHost), true)
    writeFileSync(join(root, 'runtime.json'), JSON.stringify({ ...manifest, payloadDigest: '0'.repeat(64) }))
    assert.equal(runtimeReusable(output, manifest, nativeHost), false)
  })
})

describe('precompilePrimaryRuntimePython', () => {
  test('canRunPrimaryRuntime matches only the host platform and architecture', () => {
    assert.equal(canRunPrimaryRuntime({ platform: 'darwin', arch: 'arm64' }, { platform: 'darwin', arch: 'arm64' }), true)
    assert.equal(canRunPrimaryRuntime({ platform: 'darwin', arch: 'x64' }, { platform: 'darwin', arch: 'arm64' }), false)
    assert.equal(canRunPrimaryRuntime({ platform: 'linux', arch: 'arm64' }, { platform: 'darwin', arch: 'arm64' }), false)
  })

  test('compiles opt levels 0, 1, 2 with checked-hash invalidation and writes marker when target matches host', () => {
    const posixManifest = primaryRuntimeManifest('mac-arm64', '1.0.0')
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-precompile-posix-'))
    const winRoot = mkdtempSync(join(tmpdir(), 'ds-bot-precompile-win-'))
    try {
      const calls = []
      const ran = precompilePrimaryRuntimePython(root, posixManifest, {
        host: { platform: 'darwin', arch: 'arm64' },
        execFileSyncImpl: (file, args, options) => { calls.push({ file, args, options }) },
      })
      assert.equal(ran, true)
      assert.equal(calls.length, 1)
      const entries = workspaceDependencyPaths(root, posixManifest)
      assert.equal(calls[0].file, entries.python)
      assert.deepEqual(calls[0].args, [
        '-I', '-B', '-m', 'compileall', '-q', '-f',
        '-o', '0', '-o', '1', '-o', '2',
        '--invalidation-mode=checked-hash',
        '-x', compileallExcludePattern(dirname(entries.pythonPackages)),
        '-s', root,
        dirname(entries.pythonPackages),
      ])
      // Anchored exclude regex must NOT match a parent build path containing /test/badsyntax-build/.
      const anchoredRe = new RegExp(compileallExcludePattern('/tmp/test/badsyntax-build/payload/lib/python3.12'))
      assert.equal(anchoredRe.test('/tmp/test/badsyntax-build/payload/lib/python3.12/json/__init__.py'), false)
      assert.equal(anchoredRe.test('/tmp/test/badsyntax-build/payload/lib/python3.12/test/badsyntax_3131.py'), true)
      assert.equal(calls[0].options.stdio, 'inherit')
      assert.ok(calls[0].options.timeout >= 120_000)
      assert.equal(existsSync(join(root, PRIMARY_RUNTIME_PRECOMPILED_MARKER)), true)

      const winManifest = primaryRuntimeManifest('win-x64', '1.0.0')
      const winCalls = []
      const winRan = precompilePrimaryRuntimePython(winRoot, winManifest, {
        host: { platform: 'win32', arch: 'x64' },
        execFileSyncImpl: (file, args, options) => { winCalls.push({ file, args, options }) },
      })
      assert.equal(winRan, true)
      const winEntries = workspaceDependencyPaths(winRoot, winManifest)
      assert.equal(winCalls[0].file, winEntries.python)
      assert.equal(winCalls[0].args.at(-1), dirname(winEntries.pythonPackages))
      assert.equal(existsSync(join(winRoot, PRIMARY_RUNTIME_PRECOMPILED_MARKER)), true)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(winRoot, { recursive: true, force: true })
    }
  })

  test('skips precompilation with warning without executing target python on cross-arch or cross-platform builds', () => {
    const calls = []
    const warnings = []
    const execFileSyncImpl = (...args) => { calls.push(args) }
    const warn = msg => { warnings.push(String(msg)) }
    assert.equal(
      precompilePrimaryRuntimePython('/tmp/payload', primaryRuntimeManifest('mac-x64', '1.0.0'), {
        host: { platform: 'darwin', arch: 'arm64' },
        execFileSyncImpl,
        warn,
      }),
      false,
    )
    assert.equal(
      precompilePrimaryRuntimePython('/tmp/payload', primaryRuntimeManifest('linux-x64', '1.0.0'), {
        host: { platform: 'darwin', arch: 'arm64' },
        execFileSyncImpl,
        warn,
      }),
      false,
    )
    assert.deepEqual(calls, [])
    assert.equal(warnings.length, 2)
    assert.match(warnings[0], /skipping Python \.pyc precompilation/u)
  })

  test('wraps compileall failures with context and preserves the underlying cause', () => {
    const cause = Object.assign(new Error('Command failed'), { status: 1 })
    const manifest = primaryRuntimeManifest('mac-arm64', '1.0.0')
    assert.throws(
      () => precompilePrimaryRuntimePython('/tmp/payload', manifest, {
        host: { platform: 'darwin', arch: 'arm64' },
        execFileSyncImpl: () => { throw cause },
      }),
      (error) => {
        assert.match(error.message, /failed to precompile Python bytecode/u)
        assert.equal(error.cause, cause)
        return true
      },
    )
  })
})
