import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createMacUpdater, MAC_SWAP_SCRIPT, parseSha256Sums, resolveMacAppBundle } from '../src/mac-updater.mjs'
import { isNewer, parseVersion, watchUpdates } from '../src/updates.mjs'

const quietLog = () => {
  const lines = []
  return { lines, info: (line) => { lines.push(line) }, error: (line) => { lines.push(line) } }
}

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex')

const makeResponse = (body, { status = 200, url = '', headers = {} } = {}) => {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const headerMap = new Map(Object.entries({ 'content-length': String(buf.length), ...headers }).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: (name) => headerMap.get(name.toLowerCase()) ?? null },
    json: async () => JSON.parse(buf.toString('utf8')),
    text: async () => buf.toString('utf8'),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    body: new ReadableStream({
      start(controller) {
        const mid = Math.max(1, Math.floor(buf.length / 2))
        if (buf.length > 1) {
          controller.enqueue(buf.subarray(0, mid))
          controller.enqueue(buf.subarray(mid))
        } else if (buf.length === 1) {
          controller.enqueue(buf)
        }
        controller.close()
      },
    }),
  }
}

const makeRelease = (version, { arch = 'arm64', body = '- Faster startup (#100)', baseUrl = 'https://github.com/Fei-Craft/DS-Bot/releases/download', includeSums = true, draft = false, prerelease = false } = {}) => {
  const assetName = `DS-Bot-${version}-mac-${arch}.zip`
  const assets = [{ name: assetName, browser_download_url: `${baseUrl}/v${version}/${assetName}` }]
  if (includeSums) assets.push({ name: 'SHA256SUMS.txt', browser_download_url: `${baseUrl}/v${version}/SHA256SUMS.txt` })
  return { tag_name: `v${version}`, html_url: `https://github.com/Fei-Craft/DS-Bot/releases/tag/v${version}`, draft, prerelease, body, assets }
}

function makeFakeBundle(extractDir, { name = 'DS Bot.app', executable = 'DS Bot' } = {}) {
  const appDir = join(extractDir, name)
  const macosDir = join(appDir, 'Contents', 'MacOS')
  mkdirSync(macosDir, { recursive: true })
  const execFile = join(macosDir, executable)
  writeFileSync(execFile, '#!/bin/sh\nexit 0\n')
  chmodSync(execFile, 0o755)
  return appDir
}

function makeFakeExecFile({ plist, failCodesign = false, createApps } = {}) {
  const calls = []
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args })
    if (options?.signal?.aborted) {
      const err = new Error('Aborted')
      err.name = 'AbortError'
      callback(err)
      return
    }
    if (file === '/usr/bin/ditto') {
      const extractDir = args.at(-1)
      if (createApps) createApps(extractDir)
      else makeFakeBundle(extractDir)
      callback(null, '', '')
      return
    }
    if (file === '/usr/bin/plutil') {
      callback(null, JSON.stringify(plist), '')
      return
    }
    if (file === '/usr/bin/codesign') {
      if (failCodesign) { callback(new Error('invalid signature'), '', 'code object is not signed at all'); return }
      callback(null, '', '')
      return
    }
    callback(new Error(`Unexpected execFile: ${file}`))
  }
  return { execFile, calls }
}

describe('resolveMacAppBundle', () => {
  test('accepts a writable .app bundle path', () => {
    const res = resolveMacAppBundle('/Applications/DS Bot.app/Contents/MacOS/DS Bot', { access: () => {} })
    assert.deepEqual(res, { eligible: true, appPath: '/Applications/DS Bot.app' })
  })

  test('rejects non-bundle paths, App Translocation, and read-only locations', () => {
    assert.equal(resolveMacAppBundle('/usr/local/bin/node', { access: () => {} }).reason, 'not-bundle')
    assert.equal(resolveMacAppBundle('', { access: () => {} }).reason, 'not-bundle')
    assert.equal(
      resolveMacAppBundle('/private/var/folders/ab/cd/T/AppTranslocation/1234/d/DS Bot.app/Contents/MacOS/DS Bot', { access: () => {} }).reason,
      'translocated',
    )
    assert.equal(
      resolveMacAppBundle('/Applications/DS Bot.app/Contents/MacOS/DS Bot', { access: () => { throw new Error('EACCES') } }).reason,
      'not-writable',
    )
  })
})

describe('parseSha256Sums', () => {
  test('parses standard sha256sum entries and ignores malformed lines', () => {
    const hashA = 'a'.repeat(64)
    const hashB = 'B'.repeat(64)
    const map = parseSha256Sums(`\n${hashA}  DS-Bot-0.4.1-mac-arm64.zip\n${hashB} *DS-Bot-0.4.1-mac-x64.zip\nnot-a-hash foo\n`)
    assert.equal(map.get('DS-Bot-0.4.1-mac-arm64.zip'), hashA)
    assert.equal(map.get('DS-Bot-0.4.1-mac-x64.zip'), 'b'.repeat(64))
    assert.equal(map.size, 2)
  })
})

describe('createMacUpdater (unit)', () => {
  test('downloads, verifies SHA-256 + plist + codesign, and spawns swap helper on quitAndInstall', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-upd-unit-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const zipBytes = Buffer.from('fake-zip-bytes-for-unit-test-0123456789')
    const zipHash = sha256Hex(zipBytes)
    const rel = makeRelease('0.4.1')
    const spawned = []
    let quitCalls = 0
    const willQuitHooks = []

    const { execFile, calls } = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
    })

    const updater = createMacUpdater({
      current: '0.4.0',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging'),
      logFile: join(root, 'logs', 'mac-updater.log'),
      pid: 4242,
      execFile,
      spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { unref() {} } },
      quit: () => { quitCalls += 1 },
      onWillQuit: (fn) => { willQuitHooks.push(fn) },
      log: quietLog(),
      fetch: async (url) => {
        if (url.includes('api.github.com')) return makeResponse([rel], { url })
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${zipHash}  DS-Bot-0.4.1-mac-arm64.zip\n`, { url })
        if (url.endsWith('.zip')) return makeResponse(zipBytes, { url })
        return makeResponse('not found', { status: 404, url })
      },
    })

    const asked = []
    const steps = []
    const updates = watchUpdates({
      updater,
      log: quietLog(),
      beforeInstall: async () => { steps.push('stopHost') },
      ask: async (version, info) => { asked.push({ version, info }); return false },
    })
    t.after(updates.stop)

    const latest = await updates.latest()
    assert.equal(latest.version, '0.4.1')
    assert.equal(await latest.downloaded, true)
    await sleep(10)

    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().autoInstall, true)
    assert.equal(updates.state().notes, '• Faster startup')
    assert.equal(asked.length, 1)
    assert.equal(asked[0].version, '0.4.1')
    assert.equal(willQuitHooks.length, 1)
    assert.deepEqual(calls.map(c => c.file), ['/usr/bin/ditto', '/usr/bin/plutil', '/usr/bin/codesign'])

    await updates.install()
    assert.deepEqual(steps, ['stopHost'])
    assert.equal(quitCalls, 1)
    // With onWillQuit provided, actual swap spawn is deferred until will-quit so a cancelled quit
    // never starts the detached PID wait prematurely.
    assert.equal(spawned.length, 0)
    willQuitHooks[0]()
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].cmd, '/bin/sh')
    assert.equal(spawned[0].opts.detached, true)
    // args: ['-c', script, 'ds-bot-mac-updater', pid, appPath, stagedApp, relaunch, stageDir, logFile]
    assert.equal(spawned[0].args[3], '4242')
    assert.equal(spawned[0].args[4], '/Applications/DS Bot.app')
    assert.equal(spawned[0].args[6], '1')

    // A second will-quit invocation must never double-spawn.
    willQuitHooks[0]()
    assert.equal(spawned.length, 1)
  })

  test('shouldInstallOnQuit=false suppresses quit-install (e.g. data move relaunch or OS shutdown)', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-upd-suppress-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const zipBytes = Buffer.from('fake-zip-bytes')
    const rel = makeRelease('0.4.1')
    const spawned = []
    const willQuitHooks = []
    const { execFile } = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
    })

    const updater = createMacUpdater({
      current: '0.4.0',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging'),
      execFile,
      spawn: (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} } },
      onWillQuit: (fn) => { willQuitHooks.push(fn) },
      shouldInstallOnQuit: () => false,
      log: quietLog(),
      fetch: async (url) => {
        if (url.includes('api.github.com')) return makeResponse([rel], { url })
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${sha256Hex(zipBytes)}  DS-Bot-0.4.1-mac-arm64.zip\n`, { url })
        return makeResponse(zipBytes, { url })
      },
    })

    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    const latest = await updates.latest()
    assert.equal(await latest.downloaded, true)
    assert.equal(willQuitHooks.length, 1)
    willQuitHooks[0]()
    assert.equal(spawned.length, 0, 'suppressed quit must not spawn swap helper')
  })

  test('rejects non-loopback HTTP feeds, untrusted feed redirects, prerelease path traversal, and directory executables', async (t) => {
    // SemVer prerelease identifiers must not allow path traversal.
    assert.equal(parseVersion('9.9.9-rc.1/../../evil'), null)
    assert.equal(isNewer('9.9.9-rc.1/../../evil', '0.4.0-rc.1'), false)
    assert.equal(parseVersion('9.9.9-rc.1\\evil'), null)

    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-upd-sec-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const { execFile } = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
    })

    // Non-loopback HTTP feed URL is refused before fetch().
    let fetchCalls = 0
    const httpFeedUpdater = createMacUpdater({
      current: '0.4.0', arch: 'arm64', appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 's1'), execFile, log: quietLog(),
      fetch: async () => { fetchCalls += 1; return makeResponse([]) },
    })
    const u1 = watchUpdates({ updater: httpFeedUpdater, feed: 'http://evil.example.com/releases.json', beforeInstall: async () => {}, log: quietLog() })
    t.after(u1.stop)
    assert.equal(await u1.latest(), null)
    assert.equal(fetchCalls, 0)
    assert.equal(u1.state().phase, 'failed')

    // HTTPS feed that redirects to non-loopback HTTP is refused.
    const redirectFeedUpdater = createMacUpdater({
      current: '0.4.0', arch: 'arm64', appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 's2'), execFile, log: quietLog(),
      fetch: async () => makeResponse([], { url: 'http://mitm.example.com/releases.json' }),
    })
    const u2 = watchUpdates({ updater: redirectFeedUpdater, beforeInstall: async () => {}, log: quietLog() })
    t.after(u2.stop)
    assert.equal(await u2.latest(), null)
    assert.equal(u2.state().phase, 'failed')

    // Directory at Contents/MacOS/<executable> must be rejected (access(X_OK) passes on directories).
    const zipBytes = Buffer.from('dir-exe-zip')
    const rel = makeRelease('0.4.1')
    const dirExec = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
      createApps: (extractDir) => {
        mkdirSync(join(extractDir, 'DS Bot.app', 'Contents', 'MacOS', 'DS Bot'), { recursive: true })
      },
    })
    const dirUpdater = createMacUpdater({
      current: '0.4.0', arch: 'arm64', appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 's3'), execFile: dirExec.execFile, log: quietLog(),
      fetch: async (url) => {
        if (url.includes('api.github.com')) return makeResponse([rel], { url })
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${sha256Hex(zipBytes)}  DS-Bot-0.4.1-mac-arm64.zip\n`, { url })
        return makeResponse(zipBytes, { url })
      },
    })
    const u3 = watchUpdates({ updater: dirUpdater, beforeInstall: async () => {}, log: quietLog() })
    t.after(u3.stop)
    const l3 = await u3.latest()
    assert.equal(await l3.downloaded, false)
    assert.equal(u3.state().phase, 'failed')
  })

  test('autoInstallOnAppQuit swaps with relaunch=0 on quit and respects disabling before quit', async (t) => {
    for (const disableBeforeQuit of [false, true]) {
      const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-upd-quit-'))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const zipBytes = Buffer.from('fake-zip-bytes')
      const rel = makeRelease('0.4.1')
      const spawned = []
      const willQuitHooks = []
      const { execFile } = makeFakeExecFile({
        plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
      })

      const updater = createMacUpdater({
        current: '0.4.0',
        arch: 'arm64',
        appPath: '/Applications/DS Bot.app',
        stagingRoot: join(root, 'staging'),
        execFile,
        spawn: (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} } },
        onWillQuit: (fn) => { willQuitHooks.push(fn) },
        log: quietLog(),
        fetch: async (url) => {
          if (url.includes('api.github.com')) return makeResponse([rel], { url })
          if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${sha256Hex(zipBytes)}  DS-Bot-0.4.1-mac-arm64.zip\n`, { url })
          return makeResponse(zipBytes, { url })
        },
      })

      const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
      t.after(updates.stop)
      const latest = await updates.latest()
      assert.equal(await latest.downloaded, true)
      if (disableBeforeQuit) updates.setAutoUpdate(false)
      willQuitHooks[0]()
      if (disableBeforeQuit) assert.equal(spawned.length, 0)
      else {
        assert.equal(spawned.length, 1)
        assert.equal(spawned[0].args[6], '0', 'quit-install must not reopen the app')
      }
    }
  })

  test('rejects SHA-256 mismatch, bad bundle id, version mismatch, codesign failure, and non-HTTPS redirect', async (t) => {
    const zipBytes = Buffer.from('good-zip')
    const goodHash = sha256Hex(zipBytes)
    const cases = [
      {
        name: 'SHA-256 mismatch',
        sums: `${'0'.repeat(64)}  DS-Bot-0.4.1-mac-arm64.zip\n`,
        plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
      },
      {
        name: 'wrong bundle id',
        sums: `${goodHash}  DS-Bot-0.4.1-mac-arm64.zip\n`,
        plist: { CFBundleIdentifier: 'com.evil.app', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
      },
      {
        name: 'version mismatch',
        sums: `${goodHash}  DS-Bot-0.4.1-mac-arm64.zip\n`,
        plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.3.0', CFBundleExecutable: 'DS Bot' },
      },
      {
        name: 'path traversal executable',
        sums: `${goodHash}  DS-Bot-0.4.1-mac-arm64.zip\n`,
        plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: '../MacOS/DS Bot' },
      },
      {
        name: 'codesign failure',
        sums: `${goodHash}  DS-Bot-0.4.1-mac-arm64.zip\n`,
        plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
        failCodesign: true,
      },
      {
        name: 'non-HTTPS redirect on production feed',
        sums: `${goodHash}  DS-Bot-0.4.1-mac-arm64.zip\n`,
        plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
        zipRedirectUrl: 'http://mirror.example.com/DS-Bot.zip',
      },
    ]

    for (const c of cases) {
      const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-upd-neg-'))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const rel = makeRelease('0.4.1')
      const { execFile } = makeFakeExecFile({ plist: c.plist, failCodesign: c.failCodesign })
      const updater = createMacUpdater({
        current: '0.4.0',
        arch: 'arm64',
        appPath: '/Applications/DS Bot.app',
        stagingRoot: join(root, 'staging'),
        execFile,
        spawn: () => { throw new Error('must not spawn on failure') },
        log: quietLog(),
        fetch: async (url) => {
          if (url.includes('api.github.com')) return makeResponse([rel], { url })
          if (url.endsWith('SHA256SUMS.txt')) return makeResponse(c.sums, { url })
          return makeResponse(zipBytes, { url: c.zipRedirectUrl ?? url })
        },
      })
      const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
      t.after(updates.stop)
      const latest = await updates.latest()
      assert.equal(await latest.downloaded, false, c.name)
      assert.equal(updates.state().phase, 'failed', c.name)
      // Failed staging directory must be cleaned up.
      const remaining = readdirSync(join(root, 'staging'))
      assert.deepEqual(remaining, [], `staging cleaned after ${c.name}`)
    }
  })

  test('cancelling background download keeps phase available and allows manual download', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-upd-cancel-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const zipBytes = Buffer.from('fake-zip-bytes')
    const rel = makeRelease('0.4.1')
    let zipRequests = 0
    const { execFile } = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.1', CFBundleExecutable: 'DS Bot' },
    })

    const updater = createMacUpdater({
      current: '0.4.0',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging'),
      execFile,
      spawn: () => ({ unref() {} }),
      log: quietLog(),
      fetch: async (url, init) => {
        if (url.includes('api.github.com')) return makeResponse([rel], { url })
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${sha256Hex(zipBytes)}  DS-Bot-0.4.1-mac-arm64.zip\n`, { url })
        zipRequests += 1
        if (zipRequests === 1) {
          // Hold the first request until cancelled by setAutoUpdate(false).
          await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('Aborted')
              err.name = 'AbortError'
              reject(err)
            })
          })
        }
        return makeResponse(zipBytes, { url })
      },
    })

    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    await sleep(20)
    assert.equal(updates.state().phase, 'downloading')

    updates.setAutoUpdate(false)
    assert.equal(updates.state().phase, 'available')
    assert.equal(updates.state().canDownload, true)

    updates.download()
    for (let i = 0; i < 100 && updates.state().phase !== 'downloaded'; i += 1) await sleep(10)
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().autoInstall, false)
  })

  test('setChannel discards staged alpha bundle, blocks quit swap, and cancels in-flight manual download', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-channel-disarm-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const stagingRoot = join(root, 'staging')
    const zipBytes = Buffer.from('fake-alpha-zip')
    const alphaRel = makeRelease('0.4.7-alpha.2', { arch: 'arm64', prerelease: true })
    const { execFile } = makeFakeExecFile({
      plist: {
        CFBundleIdentifier: 'io.github.fei2411.dsbot',
        CFBundleShortVersionString: '0.4.7-alpha.2',
        CFBundleExecutable: 'DS Bot',
      },
    })
    let willQuitHandler = null
    let swapCalls = 0

    const updater = createMacUpdater({
      current: '0.4.6',
      arch: 'arm64',
      channel: 'alpha',
      appPath: '/Applications/DS Bot.app',
      stagingRoot,
      execFile,
      spawn: () => { swapCalls += 1; return { unref() {} } },
      quit: () => { willQuitHandler?.() },
      onWillQuit: (fn) => { willQuitHandler = fn },
      log: quietLog(),
      fetch: async (url) => {
        if (url.includes('api.github.com')) return makeResponse([alphaRel], { url })
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${sha256Hex(zipBytes)}  DS-Bot-0.4.7-alpha.2-mac-arm64.zip\n`, { url })
        return makeResponse(zipBytes, { url })
      },
    })

    const updates = watchUpdates({ updater, current: '0.4.6', channel: 'alpha', beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    const latest = await updates.latest()
    assert.equal(await latest.downloaded, true)
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(readdirSync(stagingRoot).length, 1, 'alpha bundle is staged on disk')

    // Switch back to stable: staged alpha directory must be deleted and neither quit hook nor quitAndInstall may swap it.
    updates.setChannel('stable')
    await updates.latest()
    assert.equal(updates.state().channel, 'stable')
    assert.equal(updates.state().phase, 'current')
    assert.equal(readdirSync(stagingRoot).length, 0, 'ineligible staged alpha bundle must be removed on channel switch')
    willQuitHandler?.()
    updater.quitAndInstall(true, true)
    assert.equal(swapCalls, 0, 'disarmed alpha bundle must never be swapped on quit')

    // Also verify in-flight manual download aborts immediately on setChannel('stable').
    let manualAborted = false
    const manualUpdater = createMacUpdater({
      current: '0.4.6',
      arch: 'arm64',
      channel: 'alpha',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging-manual'),
      execFile,
      spawn: () => ({ unref() {} }),
      log: quietLog(),
      fetch: async (url, init) => {
        if (url.includes('api.github.com')) return makeResponse([alphaRel], { url })
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${sha256Hex(zipBytes)}  DS-Bot-0.4.7-alpha.2-mac-arm64.zip\n`, { url })
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            manualAborted = true
            const err = new Error('Aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })
        return makeResponse(zipBytes, { url })
      },
    })
    const manualUpdates = watchUpdates({ updater: manualUpdater, current: '0.4.6', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(manualUpdates.stop)
    manualUpdates.check()
    await manualUpdates.latest()
    assert.equal(manualUpdates.state().phase, 'available')
    manualUpdates.download()
    await sleep(20)
    assert.equal(manualUpdates.state().phase, 'downloading')
    manualUpdates.setChannel('stable')
    await manualUpdates.latest()
    assert.equal(manualAborted, true, 'in-flight manual download must abort when switching channels')
    assert.equal(manualUpdates.state().channel, 'stable')
    assert.equal(manualUpdates.state().phase, 'current')
  })

  test('falls back to /releases/latest on both stable and alpha when 100 page-1 entries miss assets, and skips /releases/latest when already up to date on page 1', async () => {
    const stableUrls = []
    const prereleases = Array.from({ length: 100 }, (_, i) => ({
      ...makeRelease(`0.4.9-alpha.${i + 1}`, { arch: 'arm64', baseUrl: 'https://github.com/Fei-Craft/DS-Bot/releases/download' }),
      prerelease: true,
    }))
    const stableRelease = makeRelease('0.4.8', { arch: 'arm64', baseUrl: 'https://github.com/Fei-Craft/DS-Bot/releases/download' })
    const stableUpdater = createMacUpdater({
      current: '0.4.7',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: '/tmp/unused',
      logFile: '/tmp/unused.log',
      channel: 'stable',
      fetch: async (url) => {
        stableUrls.push(String(url))
        const body = String(url).endsWith('/releases/latest') ? stableRelease : prereleases
        return { ok: true, status: 200, url: String(url), json: async () => body }
      },
      log: quietLog(),
    })
    stableUpdater.autoDownload = false
    const stableResult = await stableUpdater.checkForUpdates()
    assert.equal(stableResult.isUpdateAvailable, true)
    assert.equal(stableResult.updateInfo.version, '0.4.8')
    assert.deepEqual(stableUrls, [
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
    ])

    const alphaUrls = []
    const missingMacAssets = Array.from({ length: 100 }, (_, i) => ({
      tag_name: `v0.4.9-alpha.${i + 1}`,
      draft: false,
      prerelease: true,
      assets: [],
    }))
    const alphaUpdater = createMacUpdater({
      current: '0.4.7',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: '/tmp/unused',
      logFile: '/tmp/unused.log',
      channel: 'alpha',
      fetch: async (url) => {
        alphaUrls.push(String(url))
        const body = String(url).endsWith('/releases/latest') ? stableRelease : missingMacAssets
        return { ok: true, status: 200, url: String(url), json: async () => body }
      },
      log: quietLog(),
    })
    alphaUpdater.autoDownload = false
    const alphaResult = await alphaUpdater.checkForUpdates()
    assert.equal(alphaResult.isUpdateAvailable, true)
    assert.equal(alphaResult.updateInfo.version, '0.4.8')
    assert.deepEqual(alphaUrls, [
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
    ])

    // Already on the current stable present on page 1 -> must NOT spend a second API call on /releases/latest.
    const upToDateUrls = []
    const pageWithCurrentStable = [stableRelease, ...missingMacAssets.slice(0, 99)]
    const upToDateUpdater = createMacUpdater({
      current: '0.4.8',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: '/tmp/unused',
      logFile: '/tmp/unused.log',
      channel: 'stable',
      fetch: async (url) => {
        upToDateUrls.push(String(url))
        return { ok: true, status: 200, url: String(url), json: async () => pageWithCurrentStable }
      },
      log: quietLog(),
    })
    upToDateUpdater.autoDownload = false
    const upToDateResult = await upToDateUpdater.checkForUpdates()
    assert.equal(upToDateResult.isUpdateAvailable, false)
    assert.deepEqual(upToDateUrls, ['https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100'])

    // Alpha channel: 100 valid prereleases on page 1 (up to 0.4.14-alpha.101) must still consult
    // /releases/latest when no valid current-or-newer stable appeared on page 1, so off-page 0.4.14 wins.
    const alphaFullPageUrls = []
    const page1Alphas = Array.from({ length: 100 }, (_, i) => ({
      ...makeRelease(`0.4.14-alpha.${101 - i}`, { arch: 'arm64', baseUrl: 'https://github.com/Fei-Craft/DS-Bot/releases/download' }),
      prerelease: true,
    }))
    const offPageStable0414 = makeRelease('0.4.14', { arch: 'arm64', baseUrl: 'https://github.com/Fei-Craft/DS-Bot/releases/download' })
    const alphaFullPageUpdater = createMacUpdater({
      current: '0.4.14-alpha.1',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: '/tmp/unused',
      logFile: '/tmp/unused.log',
      channel: 'alpha',
      fetch: async (url) => {
        alphaFullPageUrls.push(String(url))
        const body = String(url).endsWith('/releases/latest') ? offPageStable0414 : page1Alphas
        return { ok: true, status: 200, url: String(url), json: async () => body }
      },
      log: quietLog(),
    })
    alphaFullPageUpdater.autoDownload = false
    const alphaFullPageResult = await alphaFullPageUpdater.checkForUpdates()
    assert.equal(alphaFullPageResult.isUpdateAvailable, true)
    assert.equal(alphaFullPageResult.updateInfo.version, '0.4.14')
    assert.deepEqual(alphaFullPageUrls, [
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
    ])
  })

  test('rejected non-HTTPS stable entry on a full 100-item page does not block /releases/latest fallback', async () => {
    const prereleases = Array.from({ length: 99 }, (_, i) => ({
      ...makeRelease(`0.4.14-alpha.${i + 1}`, { arch: 'arm64', baseUrl: 'https://github.com/Fei-Craft/DS-Bot/releases/download' }),
      prerelease: true,
    }))
    const offPageStable0414 = makeRelease('0.4.14', { arch: 'arm64', baseUrl: 'https://github.com/Fei-Craft/DS-Bot/releases/download' })

    // Stable channel: a rejected non-HTTPS stable entry (0.4.13) on a full 100-item page must NOT
    // mark sawCurrentOrNewerStable and block the /releases/latest fallback to valid HTTPS 0.4.14.
    for (const currentVer of ['0.4.12', '0.4.13']) {
      const insecureUrls = []
      const badStable0413 = makeRelease('0.4.13', { arch: 'arm64', baseUrl: 'http://insecure.example/download' })
      const pageWithBadStable = [badStable0413, ...prereleases]
      const insecureUpdater = createMacUpdater({
        current: currentVer,
        arch: 'arm64',
        appPath: '/Applications/DS Bot.app',
        stagingRoot: '/tmp/unused',
        logFile: '/tmp/unused.log',
        channel: 'stable',
        fetch: async (url) => {
          insecureUrls.push(String(url))
          const body = String(url).endsWith('/releases/latest') ? offPageStable0414 : pageWithBadStable
          return { ok: true, status: 200, url: String(url), json: async () => body }
        },
        log: quietLog(),
      })
      insecureUpdater.autoDownload = false
      const res = await insecureUpdater.checkForUpdates()
      assert.equal(res.isUpdateAvailable, true, `current=${currentVer}: non-HTTPS stable entry must not block /releases/latest`)
      assert.equal(res.updateInfo.version, '0.4.14')
      assert.deepEqual(insecureUrls, [
        'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
        'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
      ])
    }
  })

  test('setChannel during blocked check aborts old fetch and ignores late empty response without clearing pendingRelease', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-check-channel-race-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const zipBytes = Buffer.from('alpha-zip-bytes')
    const zipHash = sha256Hex(zipBytes)
    const alphaRel = makeRelease('0.4.14-alpha.1', { arch: 'arm64', prerelease: true })
    const { execFile } = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.14-alpha.1', CFBundleExecutable: 'DS Bot' },
    })

    let resolveFirstFetch
    let firstSignal = null
    let feedCalls = 0
    const downloadedUrls = []
    const updater = createMacUpdater({
      current: '0.4.12',
      arch: 'arm64',
      channel: 'stable',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging'),
      execFile,
      spawn: () => ({ unref() {} }),
      log: quietLog(),
      fetch: async (url, init) => {
        if (url.includes('api.github.com')) {
          feedCalls += 1
          if (feedCalls === 1) {
            firstSignal = init?.signal ?? null
            return await new Promise((resolve) => { resolveFirstFetch = resolve })
          }
          return makeResponse([alphaRel], { url })
        }
        downloadedUrls.push(url)
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${zipHash}  DS-Bot-0.4.14-alpha.1-mac-arm64.zip\n`, { url })
        return makeResponse(zipBytes, { url })
      },
    })
    updater.autoDownload = false

    const events = []
    updater.on('update-available', (info) => { events.push(['available', info.version]) })
    updater.on('update-not-available', (info) => { events.push(['not-available', info?.version]) })
    updater.on('error', (err) => { events.push(['error', err.message]) })

    const firstCheck = updater.checkForUpdates()
    assert.ok(firstSignal, 'checkForUpdates must pass an AbortSignal to fetch')
    assert.equal(firstSignal.aborted, false)

    updater.setChannel('alpha')
    assert.equal(firstSignal.aborted, true, 'setChannel must abort the in-flight check request')

    const secondResult = await updater.checkForUpdates()
    assert.equal(secondResult?.isUpdateAvailable, true)
    assert.equal(secondResult?.updateInfo?.version, '0.4.14-alpha.1')

    // Old fetch resolves late with an empty release list: must be silently ignored.
    resolveFirstFetch(makeResponse([], { url: 'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100' }))
    const firstResult = await firstCheck
    assert.equal(firstResult, null)
    assert.deepEqual(events, [['available', '0.4.14-alpha.1']])

    // pendingRelease from the alpha check must still be intact for manual download.
    const paths = await updater.downloadUpdate()
    assert.equal(paths.length, 1)
    assert.equal(downloadedUrls.some((url) => url.includes('0.4.14-alpha.1')), true)

    // stop() must also abort an in-flight check cleanly without emitting error.
    let stopSignal = null
    let resolveStopFetch
    const stopEvents = []
    const stopUpdater = createMacUpdater({
      current: '0.4.12',
      arch: 'arm64',
      channel: 'stable',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging-stop'),
      execFile,
      spawn: () => ({ unref() {} }),
      log: quietLog(),
      fetch: async (_url, init) => {
        stopSignal = init?.signal ?? null
        return await new Promise((resolve) => { resolveStopFetch = resolve })
      },
    })
    stopUpdater.on('error', (err) => { stopEvents.push(['error', err.message]) })
    stopUpdater.on('update-not-available', () => { stopEvents.push(['not-available']) })
    const stopCheck = stopUpdater.checkForUpdates()
    assert.ok(stopSignal)
    assert.equal(stopSignal.aborted, false)
    stopUpdater.stop()
    assert.equal(stopSignal.aborted, true, 'stop() must abort in-flight check')
    resolveStopFetch(makeResponse([]))
    assert.equal(await stopCheck, null)
    assert.deepEqual(stopEvents, [])
  })

  test('out-of-order concurrent checkForUpdates calls silently discard stale results and preserve newer pendingRelease', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-check-ooo-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const zipBytes = Buffer.from('newer-zip-bytes')
    const zipHash = sha256Hex(zipBytes)
    const olderRel = makeRelease('0.4.13', { arch: 'arm64' })
    const newerRel = makeRelease('0.4.14', { arch: 'arm64' })
    const { execFile } = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.14', CFBundleExecutable: 'DS Bot' },
    })

    let resolveFirstFetch
    let firstSignal = null
    let feedCalls = 0
    const downloadedUrls = []
    const updater = createMacUpdater({
      current: '0.4.12',
      arch: 'arm64',
      channel: 'stable',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging'),
      execFile,
      spawn: () => ({ unref() {} }),
      log: quietLog(),
      fetch: async (url, init) => {
        if (url.includes('api.github.com')) {
          feedCalls += 1
          if (feedCalls === 1) {
            firstSignal = init?.signal ?? null
            return await new Promise((resolve) => { resolveFirstFetch = resolve })
          }
          return makeResponse([newerRel], { url })
        }
        downloadedUrls.push(url)
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${zipHash}  DS-Bot-0.4.14-mac-arm64.zip\n`, { url })
        return makeResponse(zipBytes, { url })
      },
    })
    updater.autoDownload = false

    const events = []
    updater.on('update-available', (info) => { events.push(['available', info.version]) })
    updater.on('update-not-available', () => { events.push(['not-available']) })
    updater.on('error', (err) => { events.push(['error', err.message]) })

    const firstCheck = updater.checkForUpdates()
    assert.ok(firstSignal)
    assert.equal(firstSignal.aborted, false)

    // Second check starts before the first finishes and resolves first with 0.4.14.
    const secondCheck = updater.checkForUpdates()
    assert.equal(firstSignal.aborted, true, 'starting a newer check must abort the previous check')
    const secondResult = await secondCheck
    assert.equal(secondResult?.isUpdateAvailable, true)
    assert.equal(secondResult?.updateInfo?.version, '0.4.14')

    // First check finishes out of order with stale 0.4.13: must be silently dropped.
    resolveFirstFetch(makeResponse([olderRel], { url: 'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100' }))
    assert.equal(await firstCheck, null)
    assert.deepEqual(events, [['available', '0.4.14']])

    const paths = await updater.downloadUpdate()
    assert.equal(paths.length, 1)
    assert.equal(downloadedUrls.some((url) => url.includes('0.4.14')), true, 'downloadUpdate must use newer pendingRelease 0.4.14')
    assert.equal(downloadedUrls.some((url) => url.includes('0.4.13')), false)
  })

  test('switching from stable to alpha with an eligible staged bundle ignores older alpha and preserves staged bundle', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-preserve-staged-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const stagingRoot = join(root, 'staging')
    const zipBytes = Buffer.from('stable-0.4.13-zip')
    const zipHash = sha256Hex(zipBytes)
    const stableRel = makeRelease('0.4.13', { arch: 'arm64', body: '- Stable polish' })
    const olderAlphaRel = makeRelease('0.4.13-alpha.5', { arch: 'arm64', prerelease: true, body: '- Older alpha' })
    const { execFile } = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.13', CFBundleExecutable: 'DS Bot' },
    })

    let feedReleases = [stableRel]
    let zipFetches = 0
    const updater = createMacUpdater({
      current: '0.4.12',
      arch: 'arm64',
      channel: 'stable',
      appPath: '/Applications/DS Bot.app',
      stagingRoot,
      execFile,
      spawn: () => ({ unref() {} }),
      log: quietLog(),
      fetch: async (url) => {
        if (url.includes('api.github.com')) return makeResponse(feedReleases, { url })
        if (url.endsWith('SHA256SUMS.txt')) return makeResponse(`${zipHash}  DS-Bot-0.4.13-mac-arm64.zip\n`, { url })
        zipFetches += 1
        return makeResponse(zipBytes, { url })
      },
    })

    const updates = watchUpdates({ updater, current: '0.4.12', channel: 'stable', beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    const first = await updates.latest()
    assert.equal(first?.version, '0.4.13')
    assert.equal(await first.downloaded, true)
    assert.equal(zipFetches, 1)
    assert.equal(readdirSync(stagingRoot).length, 1)

    // Switch to alpha while feed only has older 0.4.13-alpha.5: must keep staged 0.4.13 without downloading.
    assert.equal(updater.getStagedVersion(), '0.4.13')
    feedReleases = [olderAlphaRel]
    updates.setChannel('alpha')
    assert.equal(await updates.latest(), null)
    assert.equal(zipFetches, 1, 'must not download older alpha over staged 0.4.13')
    assert.equal(readdirSync(stagingRoot).length, 1, 'staged 0.4.13 bundle must remain on disk')
    assert.equal(updater.getStagedVersion(), '0.4.13')
    assert.deepEqual(updates.state(), {
      phase: 'downloaded',
      version: '0.4.13',
      autoInstall: true,
      notes: '• Stable polish',
      autoUpdate: true,
      channel: 'alpha',
    })
  })

  test('failed newer alpha upgrade download on macOS preserves staged stable bundle and restores downloaded state', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-failed-upgrade-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const stagingRoot = join(root, 'staging')
    const stableZipBytes = Buffer.from('stable-0.4.13-zip')
    const stableZipHash = sha256Hex(stableZipBytes)
    const alphaZipHash = sha256Hex(Buffer.from('alpha-0.4.14-zip'))
    const stableRel = makeRelease('0.4.13', { arch: 'arm64', body: '- Stable polish' })
    const newerAlphaRel = makeRelease('0.4.14-alpha.1', { arch: 'arm64', prerelease: true, body: '- Broken alpha' })
    const { execFile } = makeFakeExecFile({
      plist: { CFBundleIdentifier: 'io.github.fei2411.dsbot', CFBundleShortVersionString: '0.4.13', CFBundleExecutable: 'DS Bot' },
    })

    let feedReleases = [stableRel]
    let stableZipFetches = 0
    let alphaZipFetches = 0
    const errors = []
    const spawned = []
    const log = {
      info() {},
      warn() {},
      error(msg) { errors.push(String(msg)) },
    }
    const updater = createMacUpdater({
      current: '0.4.12',
      arch: 'arm64',
      channel: 'stable',
      appPath: '/Applications/DS Bot.app',
      stagingRoot,
      execFile,
      spawn: (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} } },
      quit: () => {},
      log,
      fetch: async (url) => {
        if (url.includes('api.github.com')) return makeResponse(feedReleases, { url })
        if (url.endsWith('SHA256SUMS.txt')) {
          return makeResponse(
            `${stableZipHash}  DS-Bot-0.4.13-mac-arm64.zip\n${alphaZipHash}  DS-Bot-0.4.14-alpha.1-mac-arm64.zip\n`,
            { url },
          )
        }
        if (url.includes('0.4.14-alpha.1')) {
          alphaZipFetches += 1
          return makeResponse('upstream outage', { status: 500, url })
        }
        stableZipFetches += 1
        return makeResponse(stableZipBytes, { url })
      },
    })

    const updates = watchUpdates({ updater, current: '0.4.12', channel: 'stable', beforeInstall: async () => {}, log })
    t.after(updates.stop)
    const first = await updates.latest()
    assert.equal(first?.version, '0.4.13')
    assert.equal(await first.downloaded, true)
    assert.equal(stableZipFetches, 1)
    const stagedEntries = readdirSync(stagingRoot)
    assert.equal(stagedEntries.length, 1)
    assert.equal(updater.getStagedVersion(), '0.4.13')

    // Switch to alpha with a strictly newer 0.4.14-alpha.1 whose zip download fails with HTTP 500.
    // createMacUpdater must attempt the download, clean up only the failed alpha stage dir, keep
    // staged 0.4.13 intact on disk, and watchUpdates must restore phase='downloaded' for 0.4.13.
    feedReleases = [newerAlphaRel, stableRel]
    updates.setChannel('alpha')
    const upgrade = await updates.latest()
    assert.equal(upgrade?.version, '0.4.14-alpha.1', 'setChannel must trigger a real upgrade check for 0.4.14-alpha.1')
    assert.equal(await upgrade.downloaded, false, '0.4.14-alpha.1 download must actually fail')
    assert.equal(alphaZipFetches, 1, 'must actually fetch the 0.4.14-alpha.1 zip before failing')
    assert.ok(errors.some(line => line.includes('HTTP 500')), 'must emit and log the failed upgrade download error')
    assert.deepEqual(readdirSync(stagingRoot), stagedEntries, 'failed upgrade dir must be removed while staged 0.4.13 stays on disk')
    assert.equal(updater.getStagedVersion(), '0.4.13', 'failed newer download must leave staged 0.4.13 intact')
    assert.deepEqual(updates.state(), {
      phase: 'downloaded',
      version: '0.4.13',
      autoInstall: true,
      notes: '• Stable polish',
      autoUpdate: true,
      channel: 'alpha',
    })

    // Preserved 0.4.13 bundle must still be installable after the failed upgrade attempt.
    await updates.install()
    assert.equal(spawned.length, 1)
  })
})

describe('createMacUpdater (real macOS bundle contract)', { skip: process.platform !== 'darwin' }, () => {
  function buildRealSignedApp(dir, version) {
    const appPath = join(dir, 'DS Bot.app')
    const macosDir = join(appPath, 'Contents', 'MacOS')
    const resDir = join(appPath, 'Contents', 'Resources')
    const fwVersions = join(appPath, 'Contents', 'Frameworks', 'Test.framework', 'Versions', 'A')
    const fwRes = join(fwVersions, 'Resources')
    mkdirSync(macosDir, { recursive: true })
    mkdirSync(resDir, { recursive: true })
    mkdirSync(fwRes, { recursive: true })
    const fwBin = join(fwVersions, 'Test')
    writeFileSync(fwBin, `#!/bin/sh\necho "framework-${version}"\n`)
    chmodSync(fwBin, 0o755)
    writeFileSync(join(fwRes, 'Info.plist'), [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '  <key>CFBundleIdentifier</key><string>io.github.fei2411.dsbot.testfw</string>',
      '  <key>CFBundleName</key><string>Test</string>',
      '  <key>CFBundleExecutable</key><string>Test</string>',
      `  <key>CFBundleShortVersionString</key><string>${version}</string>`,
      `  <key>CFBundleVersion</key><string>${version}</string>`,
      '  <key>CFBundlePackageType</key><string>FMWK</string>',
      '</dict></plist>',
    ].join('\n'))
    // Real framework symlinks matching Electron's layout (regression guard for #1994).
    const fwRoot = join(appPath, 'Contents', 'Frameworks', 'Test.framework')
    symlinkSync('A', join(fwRoot, 'Versions', 'Current'))
    symlinkSync('Versions/Current/Test', join(fwRoot, 'Test'))
    symlinkSync('Versions/Current/Resources', join(fwRoot, 'Resources'))
    writeFileSync(join(appPath, 'Contents', 'Info.plist'), [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '  <key>CFBundleIdentifier</key><string>io.github.fei2411.dsbot</string>',
      '  <key>CFBundleName</key><string>DS Bot</string>',
      '  <key>CFBundleExecutable</key><string>DS Bot</string>',
      `  <key>CFBundleShortVersionString</key><string>${version}</string>`,
      `  <key>CFBundleVersion</key><string>${version}</string>`,
      '  <key>CFBundlePackageType</key><string>APPL</string>',
      '</dict></plist>',
    ].join('\n'))
    const exe = join(macosDir, 'DS Bot')
    writeFileSync(exe, `#!/bin/sh\necho "${version}"\n`)
    chmodSync(exe, 0o755)
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appPath])
    return appPath
  }

  test('downloads real zip, preserves symlinks + ad-hoc seal, and atomically swaps bundle on exit', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-real-contract-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const installDir = join(root, 'Applications')
    const buildDir = join(root, 'build')
    const stagingRoot = join(root, 'staging')
    const logFile = join(root, 'logs', 'mac-updater.log')
    mkdirSync(installDir, { recursive: true })
    mkdirSync(buildDir, { recursive: true })

    const targetApp = buildRealSignedApp(installDir, '0.4.0')
    const newApp = buildRealSignedApp(buildDir, '0.4.1')
    const assetName = `DS-Bot-0.4.1-mac-${process.arch}.zip`
    const zipFile = join(root, assetName)
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', newApp, zipFile])
    const zipBytes = readFileSync(zipFile)
    const sumsText = `${sha256Hex(zipBytes)}  ${assetName}\n`

    let baseUrl = ''
    const server = createServer((req, res) => {
      if (req.url === '/releases.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([makeRelease('0.4.1', { arch: process.arch, baseUrl })]))
        return
      }
      if (req.url === `/v0.4.1/${assetName}`) {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(zipBytes.length) })
        res.end(zipBytes)
        return
      }
      if (req.url === '/v0.4.1/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(sumsText)) })
        res.end(sumsText)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    baseUrl = `http://127.0.0.1:${String(server.address().port)}`

    // Spawn a real dummy process simulating the exiting Electron main process.
    const dummy = spawn('/bin/sleep', ['60'])
    t.after(() => { try { dummy.kill('SIGKILL') } catch { /* already exited */ } })

    const bundle = resolveMacAppBundle(join(targetApp, 'Contents', 'MacOS', 'DS Bot'))
    assert.deepEqual(bundle, { eligible: true, appPath: targetApp })

    const updater = createMacUpdater({
      current: '0.4.0',
      arch: process.arch,
      appPath: targetApp,
      stagingRoot,
      logFile,
      pid: dummy.pid,
      quit: () => { dummy.kill('SIGTERM') },
      log: quietLog(),
    })

    const updates = watchUpdates({
      updater,
      feed: `${baseUrl}/releases.json`,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    const latest = await updates.latest()
    assert.equal(latest.version, '0.4.1')
    assert.equal(await latest.downloaded, true)
    assert.equal(updates.state().phase, 'downloaded')

    // Trigger install with relaunch=false so the test never pops an open GUI window.
    updater.quitAndInstall(true, false)

    // Wait for the detached /bin/sh swap script to replace DS Bot.app after dummy exits.
    const deadline = Date.now() + 15_000
    let swappedVersion = '0.4.0'
    while (Date.now() < deadline) {
      try {
        const plistJson = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(targetApp, 'Contents', 'Info.plist')], { encoding: 'utf8' })
        swappedVersion = JSON.parse(plistJson).CFBundleShortVersionString
        if (swappedVersion === '0.4.1') break
      } catch { /* mid-swap */ }
      await sleep(50)
    }
    assert.equal(swappedVersion, '0.4.1', `swap log:\n${readFileSync(logFile, 'utf8')}`)

    // Wait briefly for cleanup after swap.
    for (let i = 0; i < 40 && readdirSync(installDir).length > 1; i += 1) await sleep(50)
    assert.deepEqual(readdirSync(installDir), ['DS Bot.app'], 'no leftover .old/.new sibling bundles')

    // Verify symlinks, executable bit, ad-hoc codesign integrity, and absence of quarantine.
    const fwLink = join(targetApp, 'Contents', 'Frameworks', 'Test.framework', 'Test')
    assert.equal(lstatSync(fwLink).isSymbolicLink(), true, 'framework symlink preserved')
    assert.equal(readlinkSync(fwLink), 'Versions/Current/Test')
    assert.equal(execFileSync(join(targetApp, 'Contents', 'MacOS', 'DS Bot'), [], { encoding: 'utf8' }).trim(), '0.4.1')
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', targetApp])
    const xattrs = execFileSync('/usr/bin/xattr', [targetApp], { encoding: 'utf8' })
    assert.equal(xattrs.includes('com.apple.quarantine'), false, 'no quarantine xattr on updated app')
  })

  test('rejects a zip whose signed bundle was tampered with and leaves target untouched', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-tampered-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const installDir = join(root, 'Applications')
    const buildDir = join(root, 'build')
    mkdirSync(installDir, { recursive: true })
    mkdirSync(buildDir, { recursive: true })

    const targetApp = buildRealSignedApp(installDir, '0.4.0')
    const badApp = buildRealSignedApp(buildDir, '0.4.1')
    // Tamper with the executable AFTER signing so codesign --verify --deep --strict must fail.
    writeFileSync(join(badApp, 'Contents', 'MacOS', 'DS Bot'), '#!/bin/sh\necho tampered\n')
    chmodSync(join(badApp, 'Contents', 'MacOS', 'DS Bot'), 0o755)

    const assetName = `DS-Bot-0.4.1-mac-${process.arch}.zip`
    const zipFile = join(root, assetName)
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', badApp, zipFile])
    const zipBytes = readFileSync(zipFile)
    const sumsText = `${sha256Hex(zipBytes)}  ${assetName}\n`

    let baseUrl = ''
    const server = createServer((req, res) => {
      if (req.url === '/releases.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([makeRelease('0.4.1', { arch: process.arch, baseUrl })]))
        return
      }
      if (req.url === `/v0.4.1/${assetName}`) {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(zipBytes.length) })
        res.end(zipBytes)
        return
      }
      if (req.url === '/v0.4.1/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(sumsText)) })
        res.end(sumsText)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    baseUrl = `http://127.0.0.1:${String(server.address().port)}`

    const updater = createMacUpdater({
      current: '0.4.0',
      arch: process.arch,
      appPath: targetApp,
      stagingRoot: join(root, 'staging'),
      log: quietLog(),
    })

    const updates = watchUpdates({ updater, feed: `${baseUrl}/releases.json`, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)

    const latest = await updates.latest()
    assert.equal(await latest.downloaded, false)
    assert.equal(updates.state().phase, 'failed')
    assert.equal(execFileSync(join(targetApp, 'Contents', 'MacOS', 'DS Bot'), [], { encoding: 'utf8' }).trim(), '0.4.0')
  })

  test('MAC_SWAP_SCRIPT leaves target app intact and cleans up when parent dir becomes read-only', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-swap-fail-'))
    const installDir = join(root, 'Applications')
    const stageDir = join(root, 'stage')
    const logFile = join(root, 'logs', 'mac-updater.log')
    t.after(() => {
      try { chmodSync(installDir, 0o755) } catch { /* ignore */ }
      rmSync(root, { recursive: true, force: true })
    })
    mkdirSync(installDir, { recursive: true })
    mkdirSync(stageDir, { recursive: true })

    const targetApp = buildRealSignedApp(installDir, '0.4.0')
    const stagedApp = buildRealSignedApp(stageDir, '0.4.1')
    // Make parent directory read-only so staging beside target fails.
    chmodSync(installDir, 0o555)

    const dummy = spawn('/bin/sleep', ['60'])
    const helper = spawn('/bin/sh', ['-c', MAC_SWAP_SCRIPT, 'ds-bot-mac-updater', String(dummy.pid), targetApp, stagedApp, '0', stageDir, logFile])
    dummy.kill('SIGTERM')
    const exitCode = await new Promise(resolve => helper.once('exit', resolve))
    assert.notEqual(exitCode, 0)
    chmodSync(installDir, 0o755)
    assert.deepEqual(readdirSync(installDir), ['DS Bot.app'])
    assert.equal(execFileSync(join(targetApp, 'Contents', 'MacOS', 'DS Bot'), [], { encoding: 'utf8' }).trim(), '0.4.0')
  })

  test('mac-updater lists older releases, stages verified rollback without auto-installing on quit, and swaps on explicit quitAndInstall', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-rollback-'))
    const installDir = join(root, 'Applications')
    const buildDir = join(root, 'build')
    const stagingRoot = join(root, 'staging')
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(installDir, { recursive: true })
    mkdirSync(buildDir, { recursive: true })

    const targetApp = buildRealSignedApp(installDir, '0.4.15')
    const oldApp = buildRealSignedApp(buildDir, '0.4.14')
    const assetName = `DS-Bot-0.4.14-mac-${process.arch}.zip`
    const zipFile = join(root, assetName)
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', oldApp, zipFile])
    const zipBytes = readFileSync(zipFile)
    const sumsText = `${sha256Hex(zipBytes)}  ${assetName}\n`

    let baseUrl = ''
    const server = createServer((req, res) => {
      if (req.url === '/releases.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          makeRelease('0.4.16', { arch: process.arch, baseUrl }),
          makeRelease('0.4.15', { arch: process.arch, baseUrl }),
          makeRelease('0.4.14', { arch: process.arch, baseUrl }),
        ]))
        return
      }
      if (req.url === `/v0.4.14/${assetName}`) {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(zipBytes.length) })
        res.end(zipBytes)
        return
      }
      if (req.url === '/v0.4.14/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(sumsText)) })
        res.end(sumsText)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    baseUrl = `http://127.0.0.1:${String(server.address().port)}`

    let quitHook = null
    let quitCalled = 0
    const spawned = []
    const swapPrefsCommits = []
    const updater = createMacUpdater({
      current: '0.4.15',
      arch: process.arch,
      appPath: targetApp,
      stagingRoot,
      quit: () => { quitCalled += 1 },
      onWillQuit: (fn) => { quitHook = fn },
      onBeforeRollbackSwap: (version) => { swapPrefsCommits.push(version) },
      spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { unref() {} } },
      log: quietLog(),
    })
    updater.setFeedURL(`${baseUrl}/releases.json`)

    const listed = await updater.listVersions()
    assert.equal(listed.supported, true)
    assert.equal(listed.canInstall, true)
    assert.deepEqual(listed.versions.map(v => v.version), ['0.4.14'])

    const events = []
    updater.on('update-downloaded', info => events.push(info))
    await updater.downloadRollback('0.4.14')
    assert.equal(updater.getStagedVersion(), null, 'forward staged version stays null')
    assert.equal(updater.getStagedRollbackVersion(), '0.4.14')
    assert.equal(events.length, 1)
    assert.equal(events[0].version, '0.4.14')
    assert.equal(events[0].isRollback, true)
    assert.equal(quitHook, null, 'rollback download must not register quit-install hook automatically')

    // Explicit quitAndInstall registers the quit hook; prefs must NOT commit until will-quit runs the swap.
    updater.quitAndInstall(true, true)
    assert.equal(quitCalled, 1)
    assert.equal(typeof quitHook, 'function')
    assert.deepEqual(swapPrefsCommits, [], 'rollback prefs must wait for irreversible will-quit swap')
    quitHook()
    assert.deepEqual(swapPrefsCommits, ['0.4.14'], 'will-quit must commit rollback prefs right before swap')
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].cmd, '/bin/sh')
  })

  test('mac-updater rollback rejects tampered SHA-256 and cleans staging directory', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-rollback-bad-'))
    const installDir = join(root, 'Applications')
    const stagingRoot = join(root, 'staging')
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(installDir, { recursive: true })
    const targetApp = buildRealSignedApp(installDir, '0.4.15')
    const assetName = `DS-Bot-0.4.14-mac-${process.arch}.zip`

    let baseUrl = ''
    const server = createServer((req, res) => {
      if (req.url === '/releases.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([makeRelease('0.4.14', { arch: process.arch, baseUrl })]))
        return
      }
      if (req.url === `/v0.4.14/${assetName}`) {
        res.writeHead(200, { 'content-type': 'application/zip' })
        res.end(Buffer.from('corrupted-zip'))
        return
      }
      if (req.url === '/v0.4.14/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`${'a'.repeat(64)}  ${assetName}\n`)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    baseUrl = `http://127.0.0.1:${String(server.address().port)}`

    const updater = createMacUpdater({
      current: '0.4.15',
      arch: process.arch,
      appPath: targetApp,
      stagingRoot,
      log: quietLog(),
    })
    updater.setFeedURL(`${baseUrl}/releases.json`)
    updater.on('error', () => {})
    await assert.rejects(() => updater.downloadRollback('0.4.14'), /SHA-256 checksum mismatch/u)
    assert.equal(updater.getStagedRollbackVersion(), null)
    assert.deepEqual(readdirSync(stagingRoot), [])
  })

  test('mac-updater downloadRollback uses its own fetched catalog despite concurrent listVersions and cancels active forward download', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-rollback-race-'))
    const installDir = join(root, 'Applications')
    const buildDir = join(root, 'build')
    const stagingRoot = join(root, 'staging')
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(installDir, { recursive: true })
    mkdirSync(buildDir, { recursive: true })
    const targetApp = buildRealSignedApp(installDir, '0.4.15')
    const oldApp = buildRealSignedApp(buildDir, '0.4.14')
    const assetName = `DS-Bot-0.4.14-mac-${process.arch}.zip`
    const zipFile = join(root, assetName)
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', oldApp, zipFile])
    const zipBytes = readFileSync(zipFile)
    const sumsText = `${sha256Hex(zipBytes)}  ${assetName}\n`

    let baseUrl = ''
    let listReqCount = 0
    let releaseFirstList
    let firstListHit
    const firstListArrived = new Promise(resolve => { firstListHit = resolve })
    let forwardZipHit
    const forwardZipStarted = new Promise(resolve => { forwardZipHit = resolve })
    let forwardAborted = false

    const server = createServer((req, res) => {
      if (req.url === '/releases.json') {
        listReqCount += 1
        const idx = listReqCount
        const payload = JSON.stringify([
          makeRelease('0.4.16', { arch: process.arch, baseUrl }),
          makeRelease('0.4.14', { arch: process.arch, baseUrl }),
        ])
        if (idx === 2) {
          // Hold downloadRollback's fresh catalog fetch until a concurrent listVersions({ fresh: true }) bumps gen.
          firstListHit()
          new Promise(resolve => { releaseFirstList = resolve }).then(() => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(payload)
          })
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(payload)
        return
      }
      if (req.url === `/v0.4.16/DS-Bot-0.4.16-mac-${process.arch}.zip`) {
        res.writeHead(200, { 'content-type': 'application/zip' })
        res.flushHeaders?.()
        res.on('close', () => { forwardAborted = true })
        forwardZipHit()
        return
      }
      if (req.url === `/v0.4.16/SHA256SUMS.txt`) {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`${'b'.repeat(64)}  DS-Bot-0.4.16-mac-${process.arch}.zip\n`)
        return
      }
      if (req.url === `/v0.4.14/${assetName}`) {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(zipBytes.length) })
        res.end(zipBytes)
        return
      }
      if (req.url === '/v0.4.14/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(sumsText)) })
        res.end(sumsText)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    baseUrl = `http://127.0.0.1:${String(server.address().port)}`

    const updater = createMacUpdater({
      current: '0.4.15',
      arch: process.arch,
      appPath: targetApp,
      stagingRoot,
      log: quietLog(),
    })
    updater.setFeedURL(`${baseUrl}/releases.json`)
    updater.autoDownload = false
    updater.on('error', () => {})

    // Start a hanging forward download (listReqCount=1) and wait until the zip request is live.
    await updater.checkForUpdates()
    let forwardError = null
    const forwardDl = updater.downloadUpdate().catch((err) => { forwardError = err })
    await forwardZipStarted

    // Start downloadRollback('0.4.14') while forward download is active (cancels it, then triggers listReqCount=2).
    const rbPromise = updater.downloadRollback('0.4.14')
    await firstListArrived
    await forwardDl
    assert.ok(forwardError !== null || forwardAborted, 'downloadRollback must cancel active forward download')

    // Concurrent UI listVersions({ fresh: true }) bumps rollbackListGen (listReqCount=3) before listReqCount=2 resolves.
    const uiRefresh = updater.listVersions({ fresh: true })
    await uiRefresh
    releaseFirstList()

    await rbPromise
    assert.equal(updater.getStagedRollbackVersion(), '0.4.14')
  })

  test('cancelling downloadRollback while its catalog fetch is in flight does not abort an independent listVersions call', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-rb-signal-isolation-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    let feedCalls = 0
    let firstAborted = false
    let releaseFirst
    const firstStarted = new Promise(resolve => { releaseFirst = resolve })
    const updater = createMacUpdater({
      current: '0.4.15',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging'),
      log: quietLog(),
      fetch: async (url, init) => {
        feedCalls += 1
        const idx = feedCalls
        if (idx === 1) {
          releaseFirst()
          return await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              firstAborted = true
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            })
          })
        }
        return makeResponse([makeRelease('0.4.14', { arch: 'arm64' })], { url })
      },
    })
    updater.on('error', () => {})

    const controller = new AbortController()
    const token = {
      cancelled: false,
      signal: controller.signal,
      cancel() { this.cancelled = true; controller.abort() },
    }
    const rbPromise = updater.downloadRollback('0.4.14', token)
    await firstStarted

    // Concurrent uncancelled listVersions({ fresh: false }) must NOT share downloadRollback's signal-bound fetch.
    const listPromise = updater.listVersions({ fresh: false })
    token.cancel()
    await assert.rejects(() => rbPromise)
    assert.equal(firstAborted, true)

    const listed = await listPromise
    assert.equal(feedCalls, 2, 'independent listVersions must issue its own uncancelled fetch')
    assert.deepEqual(listed.versions.map(v => v.version), ['0.4.14'])
  })

  test('aborted downloadRollback catalog fetch during page-2 does not poison rollbackCache', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-rb-abort-cache-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const page1 = Array.from({ length: 100 }, (_, i) => makeRelease(`0.4.16-alpha.${105 - i}`, { arch: 'arm64', prerelease: true }))
    const stableOlder = makeRelease('0.4.14', { arch: 'arm64', prerelease: false })
    let page2StartedResolve
    const page2Started = new Promise(resolve => { page2StartedResolve = resolve })
    let attempt = 0
    const updater = createMacUpdater({
      current: '0.4.16-alpha.102',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging'),
      log: quietLog(),
      fetch: async (url, init) => {
        if (url === 'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100') {
          attempt += 1
          return makeResponse(page1, { url })
        }
        if (attempt === 1) {
          page2StartedResolve()
          return await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })))
          })
        }
        if (url.endsWith('/releases/latest')) return makeResponse(stableOlder, { url })
        return makeResponse([stableOlder], { url })
      },
    })
    updater.on('error', () => {})

    const controller = new AbortController()
    const token = { cancelled: false, signal: controller.signal, cancel() { this.cancelled = true; controller.abort() } }
    const rbPromise = updater.downloadRollback('0.4.14', token)
    await page2Started
    token.cancel()
    await assert.rejects(() => rbPromise)

    // Subsequent uncancelled listVersions({ fresh: false }) must NOT get truncated page-1-only cache.
    const listed = await updater.listVersions({ fresh: false })
    assert.equal(attempt, 2, 'aborted catalog fetch must not populate rollbackCache')
    assert.ok(listed.versions.some(v => v.version === '0.4.14'), 'must include stable release from page 2 / latest')
  })

  test('first forward Mac update after a failed rollback still registers will-quit hook and swaps on normal quit', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-post-rb-fail-'))
    const installDir = join(root, 'Applications')
    const buildDir = join(root, 'build')
    const stagingRoot = join(root, 'staging')
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(installDir, { recursive: true })
    mkdirSync(buildDir, { recursive: true })
    const targetApp = buildRealSignedApp(installDir, '0.4.15')
    const forwardApp = buildRealSignedApp(buildDir, '0.4.16')
    const forwardAsset = `DS-Bot-0.4.16-mac-${process.arch}.zip`
    const forwardZipFile = join(root, forwardAsset)
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', forwardApp, forwardZipFile])
    const forwardZip = readFileSync(forwardZipFile)
    const forwardSums = `${sha256Hex(forwardZip)}  ${forwardAsset}\n`

    let baseUrl = ''
    let offerForward = false
    const server = createServer((req, res) => {
      if (req.url === '/releases.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        const list = offerForward ? [makeRelease('0.4.16', { arch: process.arch, baseUrl })] : []
        res.end(JSON.stringify(list))
        return
      }
      if (req.url === `/v0.4.16/${forwardAsset}`) {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(forwardZip.length) })
        res.end(forwardZip)
        return
      }
      if (req.url === '/v0.4.16/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(forwardSums)) })
        res.end(forwardSums)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    baseUrl = `http://127.0.0.1:${String(server.address().port)}`

    let quitHook = null
    const spawned = []
    const updater = createMacUpdater({
      current: '0.4.15',
      arch: process.arch,
      appPath: targetApp,
      stagingRoot,
      onWillQuit: (fn) => { quitHook = fn },
      spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { unref() {} } },
      log: quietLog(),
    })
    updater.setFeedURL(`${baseUrl}/releases.json`)

    const updates = watchUpdates({
      updater,
      current: '0.4.15',
      autoUpdate: true,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)
    await updates.latest()

    // 1. Rollback fails when 0.4.14 is unavailable -> rollbackFailed disarms autoInstallOnAppQuit; no quitHook yet.
    updates.rollback('0.4.14')
    for (let i = 0; i < 40 && updates.state().phase === 'downloading'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(updates.state().phase, 'failed')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updater.autoInstallOnAppQuit, false)
    assert.equal(quitHook, null)

    // 2. Subsequent forward update downloads -> must re-arm autoInstallOnAppQuit AND register will-quit hook.
    offerForward = true
    updates.check()
    for (let i = 0; i < 100 && updates.state().phase !== 'downloaded'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().version, '0.4.16')
    assert.equal(updates.state().autoInstall, true)
    assert.equal(updater.autoInstallOnAppQuit, true)
    assert.equal(typeof quitHook, 'function', 'will-quit hook must be registered after update-downloaded re-arms autoInstallOnAppQuit')

    quitHook()
    assert.equal(spawned.length, 1, 'normal quit must run swap helper for newly downloaded forward update')
  })

  test('mac-updater catches throwing onBeforeRollbackSwap during will-quit, skips swap, and invokes onRollbackSwapAborted', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-rb-prefs-err-'))
    const installDir = join(root, 'Applications')
    const buildDir = join(root, 'build')
    const stagingRoot = join(root, 'staging')
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(installDir, { recursive: true })
    mkdirSync(buildDir, { recursive: true })
    const targetApp = buildRealSignedApp(installDir, '0.4.15')
    const oldApp = buildRealSignedApp(buildDir, '0.4.14')
    const assetName = `DS-Bot-0.4.14-mac-${process.arch}.zip`
    const zipFile = join(root, assetName)
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', oldApp, zipFile])
    const zipBytes = readFileSync(zipFile)
    const sumsText = `${sha256Hex(zipBytes)}  ${assetName}\n`

    let baseUrl = ''
    const server = createServer((req, res) => {
      if (req.url === '/releases.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([makeRelease('0.4.14', { arch: process.arch, baseUrl })]))
        return
      }
      if (req.url === `/v0.4.14/${assetName}`) {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(zipBytes.length) })
        res.end(zipBytes)
        return
      }
      if (req.url === '/v0.4.14/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(sumsText)) })
        res.end(sumsText)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    baseUrl = `http://127.0.0.1:${String(server.address().port)}`

    let quitHook = null
    const spawned = []
    const aborted = []
    const updater = createMacUpdater({
      current: '0.4.15',
      arch: process.arch,
      appPath: targetApp,
      stagingRoot,
      quit: () => {},
      onWillQuit: (fn) => { quitHook = fn },
      onBeforeRollbackSwap: () => { throw new Error('ENOSPC') },
      onRollbackSwapAborted: (err) => { aborted.push(err?.message) },
      spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { unref() {} } },
      log: quietLog(),
    })
    updater.setFeedURL(`${baseUrl}/releases.json`)

    await updater.downloadRollback('0.4.14')
    updater.quitAndInstall(true, true)
    assert.equal(typeof quitHook, 'function')
    assert.doesNotThrow(() => quitHook())
    assert.deepEqual(spawned, [], 'must not spawn swap helper when rollback prefs write fails')
    assert.deepEqual(aborted, ['ENOSPC'], 'must invoke onRollbackSwapAborted to relaunch current app')
  })

  test('downloadRollback validates target version before aborting an in-flight checkForUpdates', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ds-bot-mac-rb-invalid-no-abort-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    let checkSignal = null
    let resolveCheck
    const checkStarted = new Promise(resolve => { resolveCheck = resolve })
    let finishCheck
    const updater = createMacUpdater({
      current: '0.4.15',
      arch: 'arm64',
      appPath: '/Applications/DS Bot.app',
      stagingRoot: join(root, 'staging'),
      log: quietLog(),
      fetch: async (url, init) => {
        checkSignal = init?.signal ?? null
        resolveCheck()
        return await new Promise(resolve => { finishCheck = () => resolve(makeResponse([], { url })) })
      },
    })
    const checkPromise = updater.checkForUpdates()
    await checkStarted
    assert.equal(checkSignal?.aborted, false)

    await assert.rejects(() => updater.downloadRollback('99.0.0'), /older/u)
    assert.equal(checkSignal?.aborted, false, 'invalid rollback target must not abort an in-flight forward check')
    finishCheck()
    await checkPromise
  })
})
