// Check a packaged app: copy files that end in .asar with its copy of a user's folders, process an image with its sharp, convert a Word document with its LibreOffice engine, then start it on throwaway folders with the ds-bot mock model, choose a model,
// send a message, wait for the reply, then close the window the way a user does: the window hides
// and the app goes on. The window comes back when the app is started again, and the app ends the
// way the tray's Quit ends it. Fails on a page error or a non-zero exit.
// Usage: node scripts/check-packed.mjs [app executable] [screenshot.png]
// The executable defaults to the one that `npm run pack` or `npm run dist` writes into dist-pack/.
import { spawn, spawnSync } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import { hostExecutable } from '../src/host-process.mjs'
import { APP_ID, mockKeychainArgs } from '../src/legacy.mjs'
import { collectMacAppExecutables, deriveMachOUuid, formatUuid, readMachOUuids } from './macho-uuid.mjs'

const EXPECTED_MAC_HELPER_SUFFIXES = [' Helper', ' Helper (GPU)', ' Helper (Plugin)', ' Helper (Renderer)']

function verifyMacMachOUuids(executablePath) {
  const productFilename = basename(executablePath)
  const appPath = resolve(executablePath, '..', '..', '..')
  const targets = collectMacAppExecutables(appPath, productFilename)
  const foundIds = new Set(targets.map(target => target.binaryId))
  const expectedIds = [
    `Contents/MacOS/${productFilename}`,
    ...EXPECTED_MAC_HELPER_SUFFIXES.map(suffix => `Contents/Frameworks/${productFilename}${suffix}.app/Contents/MacOS/${productFilename}${suffix}`),
  ]
  const missingHelpers = expectedIds.filter(id => !foundIds.has(id))
  if (missingHelpers.length > 0) {
    throw new Error(`missing expected macOS executables: ${missingHelpers.join(', ')}`)
  }
  const verified = []
  for (const { filePath, binaryId } of targets) {
    const slices = readMachOUuids(readFileSync(filePath))
    for (const slice of slices) {
      const expected = formatUuid(deriveMachOUuid({ appId: APP_ID, binaryId, cpuType: slice.cpuType, cpuSubType: slice.cpuSubType }))
      if (slice.uuidString !== expected) {
        throw new Error(`${binaryId} LC_UUID is ${slice.uuidString}, expected ${expected}`)
      }
      verified.push(`${binaryId}=${slice.uuidString}`)
    }
  }
  return verified
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const [given, shotFile] = process.argv.slice(2)
const executable = given || packedExecutable()

function packedExecutable() {
  const out = join(root, 'dist-pack')
  if (process.platform === 'win32') return join(out, 'win-unpacked', 'DS Bot.exe')
  // executableName in electron-builder.yml.
  if (process.platform === 'linux') return join(out, 'linux-unpacked', 'dsbot')
  const dir = ['mac-arm64', 'mac'].find(name => existsSync(join(out, name))) ?? 'mac'
  return join(out, dir, 'DS Bot.app', 'Contents', 'MacOS', 'DS Bot')
}

if (!existsSync(executable)) {
  console.error(`check-packed: no app at ${executable}. Run npm run pack first.`)
  process.exit(2)
}

// The Office payload sits next to the asar as extraResources, and the LibreOffice Kit CLI is a
// plain file in the unpacked tree; without them the app's Office skills and tools cannot run.
{
  const resources = process.platform === 'darwin' ? join(dirname(executable), '..', 'Resources') : join(dirname(executable), 'resources')
  const windows = process.platform === 'win32'
  const unpacked = process.platform === 'linux' ? 'app' : 'app.asar.unpacked'
  const required = [
    'primary-runtime/runtime.json',
    join('primary-runtime', 'dependencies', 'python', ...(windows ? ['python.exe'] : ['bin', 'python3'])),
    join('primary-runtime', 'dependencies', 'node', 'bin', windows ? 'node.exe' : 'node'),
    join('office-skills', 'office', 'SKILL.md'),
    join(unpacked, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js'),
    join(unpacked, 'node_modules', 'ds-bot', 'office.js'),
    join(unpacked, 'node_modules', 'ds-bot', 'package.json'),
    join(unpacked, 'node_modules', 'ds-bot', 'src', 'host', 'sandbox-permission.js'),
    join(unpacked, 'node_modules', 'ds-bot', 'src', 'host', 'browser', 'script-child.js'),
    join(unpacked, 'node_modules', 'ds-bot', 'src', 'host', 'code-mode', 'sandbox-worker.mjs'),
    join(unpacked, 'node_modules', 'ds-bot', 'src', 'host', 'code-mode', 'protocol.js'),
    join(unpacked, 'node_modules', 'ds-bot', 'src', 'host', 'code-mode', 'quickjs-memory.js'),
    join(unpacked, 'node_modules', 'quickjs-emscripten-core', 'package.json'),
    join(unpacked, 'node_modules', '@jitl', 'quickjs-ng-wasmfile-release-sync', 'package.json'),
    join(unpacked, 'node_modules', '@jitl', 'quickjs-ffi-types', 'package.json'),
  ]
  const missing = required.filter((entry) => !existsSync(join(resources, entry)))
  // macOS carries the signed "DSH Computer Use" helper outside the asar, in a
  // hash-named folder; find it by its name rather than the changing hash.
  if (process.platform === 'darwin') {
    const rootDir = join(resources, unpacked, 'node_modules', '@deepseek-ai', 'dsh-cua-macos', 'native', 'bin')
    const dirs = existsSync(rootDir) ? readdirSync(rootDir) : []
    const helper = dirs.flatMap(dir => {
      const here = join(rootDir, dir)
      return existsSync(here) ? readdirSync(here).map(hash => join(here, hash, 'DSH Computer Use.app')) : []
    }).find(entry => existsSync(entry))
    if (helper === undefined) missing.push(join(unpacked, 'node_modules', '@deepseek-ai', 'dsh-cua-macos', 'native', 'bin', '<arch>', '<hash>', 'DSH Computer Use.app'))
  }
  if (missing.length > 0) {
    console.error(`check-packed: FAILED: missing from ${resources}:\n  ${missing.join('\n  ')}`)
    process.exit(1)
  }
  if (process.platform === 'darwin') {
    try {
      const verified = verifyMacMachOUuids(executable)
      console.log(`check-packed: macOS LC_UUID verified on ${String(verified.length)} slice(s) (${verified.join(', ')})`)
    } catch (error) {
      console.error(`check-packed: FAILED: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
  }
}

const work = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'ds-bot-packed-')))
function resetAppWorkDirs() {
  rmSync(join(work, 'home'), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  rmSync(join(work, 'shell'), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  mkdirSync(join(work, 'home'), { recursive: true })
  mkdirSync(join(work, 'shell'), { recursive: true })
  // CDP cannot answer the native first-close dialog. The notice has its own tests; this check
  // exercises hiding and reopening a window after the user has acknowledged it.
  writeFileSync(join(work, 'shell', 'tray-close-acknowledged'), '')
}
resetAppWorkDirs()
const children = []
const detachedChildren = new Set()

function stopChild(child, signal = 'SIGTERM') {
  if (child === undefined || child === null || child.exitCode !== null || child.signalCode !== null) return
  // On Windows a plain kill ends only the main process; /T takes the Host and Electron's helpers along.
  if (process.platform === 'win32') {
    if (Number.isInteger(child.pid) && child.pid > 0) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    }
    return
  }
  // Non-Windows app children are spawned detached so signaling -pid terminates the whole
  // process group (Electron helpers + HostProcess), falling back to child.kill on ESRCH.
  if (Number.isInteger(child.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // Child is not a process group leader (e.g. mock) or group already exited; fall back below.
    }
  }
  try { child.kill(signal) } catch {}
}

function isProcessGroupAlive(pid) {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function stopChildren() {
  for (const child of children) {
    if (child === undefined || child === null) continue
    if (child.exitCode === null && child.signalCode === null) {
      stopChild(child)
    }
    if (
      process.platform !== 'win32'
      && detachedChildren.has(child)
      && (child.exitCode !== null || child.signalCode !== null)
      && isProcessGroupAlive(child.pid)
    ) {
      try { process.kill(-child.pid, 'SIGTERM') } catch {}
    }
  }
}

async function drainProcessGroup(pid, graceMs = 2000, pollMs = 100) {
  if (process.platform === 'win32' || !isProcessGroupAlive(pid)) return
  try { process.kill(-pid, 'SIGTERM') } catch {}
  const drainDeadline = Date.now() + graceMs
  while (Date.now() < drainDeadline && isProcessGroupAlive(pid)) await sleep(pollMs)
  if (isProcessGroupAlive(pid)) {
    try { process.kill(-pid, 'SIGKILL') } catch {}
    await sleep(200)
  }
}

async function drainDetachedGroups(graceMs = 2000, pollMs = 100) {
  if (process.platform === 'win32') return
  await Promise.all([...detachedChildren].map(child => drainProcessGroup(child?.pid, graceMs, pollMs)))
}

const SIGNAL_EXIT_CODES = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
}

function installSignalCleanup({
  target = process,
  signals = Object.keys(SIGNAL_EXIT_CODES),
  stop = stopChildren,
  drain = drainDetachedGroups,
  cleanupWork = () => {
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}
  },
  exit = code => process.exit(code),
  log = message => console.error(message),
} = {}) {
  let handling = false
  const handlers = new Map()
  const remove = () => {
    for (const [signal, handler] of handlers) {
      if (typeof target.off === 'function') target.off(signal, handler)
      else target.removeListener?.(signal, handler)
    }
    handlers.clear()
  }
  const onSignal = (signal) => {
    if (handling) return
    handling = true
    const exitCode = SIGNAL_EXIT_CODES[signal] ?? 1
    log(`check-packed: caught ${signal}, cleaning up child processes`)
    try {
      stop()
    } catch {}
    const finish = () => {
      try { cleanupWork() } catch {}
      remove()
      exit(exitCode)
    }
    Promise.resolve()
      .then(() => drain())
      .catch(() => {})
      .finally(finish)
  }
  for (const signal of signals) {
    if (target.platform === 'win32' && signal === 'SIGHUP') continue
    const handler = () => onSignal(signal)
    handlers.set(signal, handler)
    target.on(signal, handler)
  }
  return remove
}

// An app that hangs, for example behind its error box, must not hold up CI.
setTimeout(() => {
  console.error('check-packed: FAILED: gave up after 8 minutes')
  stopChildren()
  process.exit(1)
}, 8 * 60_000).unref()

// Run from inside this checkout, the app would find a module that the build left out in the
// checkout's own node_modules, so the check runs a copy of the app from the throwaway folder.
function outsideCheckout(file) {
  const fromCheckout = relative(resolve(root, '..'), file)
  if (fromCheckout.startsWith('..') || isAbsolute(fromCheckout)) return file
  const appDir = process.platform === 'darwin' ? resolve(file, '..', '..', '..') : dirname(file)
  const copy = join(work, basename(appDir))
  cpSync(appDir, copy, { recursive: true, verbatimSymlinks: true })
  console.log(`check-packed: runs a copy of ${appDir} in ${work}`)
  return join(copy, relative(appDir, file))
}

// The copy that the import and the data move share, in Electron's own fs, which plain Node and so
// the tests do not have: a user's files that end in .asar arrive as they are and can be removed.
function checkAsarCopy(app) {
  const resources = process.platform === 'darwin' ? resolve(app, '..', '..', 'Resources') : join(dirname(app), 'resources')
  const tree = join(resources, process.platform === 'linux' ? 'app' : 'app.asar', 'src', 'copy-tree.mjs')
  const result = spawnSync(app, ['-e', `
    const assert = require('node:assert/strict')
    const { join } = require('node:path')
    const { pathToFileURL } = require('node:url')
    const work = ${JSON.stringify(join(work, 'asar-copy'))}
    // asar's own format: two size headers, the length of the JSON, the JSON padded to 4 bytes, the files.
    const json = Buffer.from(JSON.stringify({ files: { 'f.txt': { size: 2, offset: '0' } } }))
    const padded = Math.ceil(json.length / 4) * 4
    const archive = Buffer.alloc(16 + padded + 2)
    for (const [at, size] of [[0, 4], [4, 8 + padded], [8, 4 + padded], [12, json.length]]) archive.writeUInt32LE(size, at)
    json.copy(archive, 16)
    archive.write('hi', 16 + padded)
    import(pathToFileURL(${JSON.stringify(tree)}).href).then(async ({ copyTree, disk }) => {
      assert.ok(process.versions.electron, 'this check needs Electron')
      const files = { 'valid.asar': archive, 'junk.asar': Buffer.from('no archive'), 'folder.asar/in.txt': Buffer.from('in') }
      for (const [name, content] of Object.entries(files)) {
        disk.mkdirSync(join(work, 'from', name, '..'), { recursive: true })
        disk.writeFileSync(join(work, 'from', name), content)
      }
      assert.deepEqual(await copyTree(join(work, 'from'), join(work, 'to'), { skip: true }), [])
      for (const [name, content] of Object.entries(files)) assert.ok(disk.readFileSync(join(work, 'to', name)).equals(content), name)
      await disk.promises.rm(join(work, 'to'), { recursive: true })
      assert.equal(disk.existsSync(join(work, 'to')), false)
      console.log('check-packed: files that end in .asar are copied as they are')
    }).catch((error) => { console.error(error); process.exit(1) })
  `], { cwd: work, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' }, encoding: 'utf8', timeout: 60_000 })
  if (result.error || result.status !== 0) throw new Error(`the .asar copy check failed (exit ${String(result.status)}): ${result.error?.message ?? result.stderr}`)
  console.log(result.stdout.trim())
}

// Run a script with the Host's runtime and the app's dependencies as the Host loads them,
// outside the checkout and not with the CI runner's Node.
function runInHost(app, what, script, timeout) {
  const resources = process.platform === 'darwin' ? resolve(app, '..', '..', 'Resources') : join(dirname(app), 'resources')
  const linux = process.platform === 'linux'
  const prelude = `
    const assert = require('node:assert/strict')
    const { createRequire } = require('node:module')
    ${linux ? "assert.equal(process.versions.electron, undefined, 'the Linux Host must not run in Electron')" : ''}
    const appRequire = createRequire(${JSON.stringify(join(resources, linux ? 'app' : 'app.asar', 'package.json'))})
  `
  const result = spawnSync(linux ? hostExecutable(resources) : app, ['-e', prelude + script], {
    cwd: work, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    encoding: 'utf8', timeout,
  })
  if (result.error || result.status !== 0) throw new Error(`packaged ${what} failed (exit ${String(result.status)}, signal ${String(result.signal)}): ${result.error?.message ?? ''}\n${result.stderr ?? ''}`)
  console.log(result.stdout.trim())
}

function checkSharp(app) {
  runInHost(app, 'sharp', `
    const sharp = appRequire('sharp')
    ;(async () => {
      const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ff0000' } }).png().toBuffer()
      const { data, info } = await sharp(image).resize(2, 2).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      assert.equal(info.width, 2)
      assert.equal(info.height, 2)
      assert.deepEqual([...data], Array.from({ length: 4 }, () => [255, 0, 0]).flat())
      console.log('check-packed: sharp image processing passed (libvips ' + sharp.versions.vips + ')')
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `, 30_000)
}

// A zip archive of stored (uncompressed) files.
function zip(files) {
  const records = []
  const directory = []
  let offset = 0
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path)
    const data = Buffer.from(text)
    // The fields that the local header and the directory entry share: zip 2.0, stored, dated 1980-01-01.
    const shared = Buffer.alloc(26)
    shared.writeUInt16LE(20, 0)
    shared.writeUInt16LE(0x21, 8)
    shared.writeUInt32LE(crc32(data), 10)
    shared.writeUInt32LE(data.length, 14)
    shared.writeUInt32LE(data.length, 18)
    shared.writeUInt16LE(name.length, 22)
    const local = Buffer.alloc(4)
    local.writeUInt32LE(0x04034b50)
    const entry = Buffer.alloc(6)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20, 4)
    const entryEnd = Buffer.alloc(14)
    entryEnd.writeUInt32LE(offset, 10)
    records.push(local, shared, name, data)
    directory.push(entry, shared, entryEnd, name)
    offset += local.length + shared.length + name.length + data.length
  }
  const listing = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(listing.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...records, listing, end])
}

function wordDocument(text) {
  return zip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  })
}

// File previews convert Office files with the LibreOffice engine, a program that the kit
// resolves and starts. From inside the asar it cannot start, and every preview fails (#679).
function checkOffice(app) {
  const folder = join(work, 'office')
  mkdirSync(folder)
  const input = join(folder, 'check.docx')
  const output = join(folder, 'check.pdf')
  writeFileSync(input, wordDocument('packaged app check'))
  runInHost(app, 'Office conversion', `
    const { readFileSync } = require('node:fs')
    const { pathToFileURL } = require('node:url')
    ;(async () => {
      const kit = await import(pathToFileURL(appRequire.resolve('@deepseek-ai/libreoffice-kit')).href)
      const { backend } = await kit.discoverRuntime()
      const converter = await kit.createConverter({ fontMetadataCacheDirectory: ${JSON.stringify(join(folder, 'fonts'))} })
      try {
        await converter.render({ inputPath: ${JSON.stringify(input)}, outputPath: ${JSON.stringify(output)} })
      } finally {
        await converter.dispose()
      }
      assert.equal(readFileSync(${JSON.stringify(output)}).subarray(0, 5).toString('latin1'), '%PDF-')
      console.log('check-packed: Office conversion passed (' + backend + ' engine)')
    })().catch(error => { console.error(error); process.exitCode = 1 })
  `, 180_000)
}

// The browser plugins drive the app's own browser through Playwright; without it in the package
// every browser tool failed before it did anything.
function checkPlaywright(app) {
  runInHost(app, 'Playwright', `
    const { chromium } = createRequire(appRequire.resolve('ds-bot/package.json'))('playwright-core')
    assert.equal(typeof chromium.connectOverCDP, 'function')
    console.log('check-packed: the browser plugins find Playwright')
  `, 30_000)
}

// Computer use on Windows runs the prebuilt native helper inside @deepseek-ai/dsh-cua-windows;
// it must be unpacked outside app.asar so Windows can spawn it directly.
function checkComputerUse(app) {
  runInHost(app, 'computer use provider', `
    const { existsSync, readdirSync } = require('node:fs')
    const { dirname, join } = require('node:path')
    ;(async () => {
      const pkgJson = appRequire.resolve('@deepseek-ai/dsh-cua-windows/package.json')
      const pkgDir = dirname(pkgJson).replace(/([\\\\/])app\\.asar(?=[\\\\/]|$)/u, '$1app.asar.unpacked')
      const binRoot = join(pkgDir, 'native', 'bin')
      assert.ok(existsSync(binRoot), 'missing dsh-cua-windows native/bin outside app.asar: ' + binRoot)
      const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = join(dir, entry.name)
        return entry.isDirectory() ? walk(full) : [full]
      })
      const exes = walk(binRoot).filter(file => /\\.exe$/iu.test(file))
      assert.ok(exes.length > 0, 'no native .exe found under ' + binRoot)
      console.log('check-packed: dsh-cua-windows native helper unpacked at ' + exes[0])
    })().then(() => process.exit(process.exitCode ?? 0), error => { console.error(error); process.exit(1) })
  `, 60_000)
}

// QuickJS WASM sandbox children (`browser_exec` and `run_code`) spawn under Node `--permission`.
// In asar-packaged macOS/Windows builds, Node 24 refuses ESM package resolution inside `app.asar`
// under `--permission`, so both workers must launch from `app.asar.unpacked` with `ds-bot/package.json`
// and `@jitl/quickjs-ffi-types` unpacked beside them.
function checkQuickJsSandboxes(app) {
  runInHost(app, 'QuickJS sandboxes', `
    const { existsSync } = require('node:fs')
    const { dirname, join } = require('node:path')
    const { pathToFileURL } = require('node:url')
    ;(async () => {
      const dsBotDir = dirname(appRequire.resolve('ds-bot/package.json'))
      const { resolveChildScriptPath, runIsolatedScript } = await import(
        pathToFileURL(join(dsBotDir, 'src', 'host', 'browser', 'script-runner.js')).href
      )
      const { ScriptWorkerPool, probePermissionFlag, resolveWorkerScriptPath } = await import(
        pathToFileURL(join(dsBotDir, 'src', 'host', 'code-mode', 'sandbox-host.js')).href
      )
      assert.equal(probePermissionFlag(), true, 'packaged host runtime must support Node --permission')
      const childPath = resolveChildScriptPath()
      const workerPath = resolveWorkerScriptPath()
      assert.ok(existsSync(childPath), 'unpacked script-child.js must exist: ' + childPath)
      assert.ok(existsSync(workerPath), 'unpacked sandbox-worker.mjs must exist: ' + workerPath)
      if (process.platform !== 'linux') {
        assert.ok(!/[\\\\/]app\\.asar[\\\\/]/u.test(childPath), 'script-child.js must resolve outside app.asar: ' + childPath)
        assert.ok(!/[\\\\/]app\\.asar[\\\\/]/u.test(workerPath), 'sandbox-worker.mjs must resolve outside app.asar: ' + workerPath)
        assert.ok(/[\\\\/]app\\.asar\\.unpacked[\\\\/]/u.test(childPath), 'script-child.js must resolve inside app.asar.unpacked: ' + childPath)
        assert.ok(/[\\\\/]app\\.asar\\.unpacked[\\\\/]/u.test(workerPath), 'sandbox-worker.mjs must resolve inside app.asar.unpacked: ' + workerPath)
      }
      const browserAnswer = await runIsolatedScript(
        'const sum = await add(20, 22); done(String(sum))',
        { add: async (a, b) => a + b },
        { timeout: 15_000 },
      )
      assert.equal(browserAnswer, '42')
      const pool = new ScriptWorkerPool({ idleTtlMs: 5_000, graceMs: 400 })
      try {
        const res = await pool.run({
          code: 'const v = await tools.double({ n: 21 }); return { v }',
          bindings: [{ path: ['double'], toolName: 'double' }],
          onToolCall: async ({ input }) => input.n * 2,
        }).result
        assert.equal(res.status, 'completed', JSON.stringify(res.error ?? res))
        assert.deepEqual(res.returnValue, { v: 42 })
      } finally {
        pool.dispose()
      }
      console.log('check-packed: QuickJS --permission sandboxes passed (browser_exec + run_code)')
    })().then(() => process.exit(process.exitCode ?? 0), error => { console.error(error); process.exit(1) })
  `, 60_000)
}

const PRIMARY_RUNTIME_SEAL_IMPORTS = [
  'import os, sys',
  'expected_root = os.path.realpath(sys.argv[1])',
  'actual_prefix = os.path.realpath(sys.prefix)',
  'if not (actual_prefix == expected_root or actual_prefix.startswith(expected_root + os.sep)):',
  '  raise RuntimeError(f"unexpected sys.prefix={actual_prefix} outside {expected_root}")',
  'import json, csv, hashlib, docx, pptx, openpyxl, pandas, lxml, PIL, xlsxwriter, dateutil, six, et_xmlfile, typing_extensions',
].join('\n')

function snapshotPrimaryRuntime(rootDir) {
  const entries = new Map()
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      const stat = lstatSync(full, { bigint: true })
      const kind = stat.isDirectory() ? 'd' : stat.isSymbolicLink() ? 'l' : 'f'
      entries.set(relative(rootDir, full), `${kind}:${String(stat.size)}:${String(stat.mtimeNs)}:${String(stat.ino)}`)
      if (stat.isDirectory()) walk(full)
    }
  }
  walk(rootDir)
  return entries
}

// Importing stdlib and Office packages with the bundled Python (without -B or
// PYTHONDONTWRITEBYTECODE) must neither create nor modify anything inside primary-runtime,
// otherwise macOS codesign reports "a sealed resource is missing or invalid" (#2352).
function verifyPrimaryRuntimeSeal(app, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    cwd = tmpdir(),
    imports = PRIMARY_RUNTIME_SEAL_IMPORTS,
    allowMissing = false,
    spawnSyncImpl = spawnSync,
    log = console.log,
  } = options
  const resources = platform === 'darwin' ? resolve(app, '..', '..', 'Resources') : join(dirname(app), 'resources')
  const runtimeRoot = join(resources, 'primary-runtime')
  const pythonRel = join('dependencies', 'python', ...(platform === 'win32' ? ['python.exe'] : ['bin', 'python3']))
  const pythonPath = join(runtimeRoot, pythonRel)
  if (!existsSync(runtimeRoot) || !existsSync(pythonPath)) {
    if (allowMissing) return { skipped: true, checkedEntries: 0, codesignVerified: false }
    const missing = !existsSync(runtimeRoot) ? runtimeRoot : pythonPath
    throw new Error(`primary-runtime seal check failed: missing ${missing}`)
  }
  if (lstatSync(runtimeRoot).isSymbolicLink()) {
    throw new Error(`primary-runtime seal check failed: runtime root must not be a symlink (${runtimeRoot})`)
  }
  // Run the write-enabled Python probe against a disposable copy of primary-runtime
  // so a failing check never mutates an installed signed app bundle in place.
  const probeTmp = mkdtempSync(join(tmpdir(), 'ds-bot-runtime-seal-'))
  const probeRoot = join(probeTmp, 'primary-runtime')
  const probePython = join(probeRoot, pythonRel)
  let checkedEntries = 0
  try {
    cpSync(runtimeRoot, probeRoot, { recursive: true, verbatimSymlinks: true })
    // Verify BOTH the disposable root (inside probeTmp) and the probe interpreter
    // (inside probeRoot) stay strictly contained so symlinks can never escape to
    // mutate the signed bundle or probe host Python.
    const realProbeTmp = realpathSync(probeTmp)
    const realProbeRoot = realpathSync(probeRoot)
    const relRoot = relative(realProbeTmp, realProbeRoot)
    if (relRoot === '' || relRoot.startsWith('..') || isAbsolute(relRoot)) {
      throw new Error(`primary-runtime seal check failed: disposable copy resolves outside temp dir (${realProbeRoot})`)
    }
    const realProbePython = realpathSync(probePython)
    const relPython = relative(realProbeRoot, realProbePython)
    if (relPython === '' || relPython.startsWith('..') || isAbsolute(relPython)) {
      throw new Error(`primary-runtime seal check failed: bundled Python resolves outside disposable copy (${realProbePython})`)
    }
    const before = snapshotPrimaryRuntime(probeRoot)
    checkedEntries = before.size
    const cleanEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) => !/^(?:PYTHONDONTWRITEBYTECODE|PYTHONPYCACHEPREFIX|PYTHONHOME|PYTHONPATH)$/iu.test(key)),
    )
    // Pass `-I` (isolated mode: ignores user site-packages and PYTHON* env vars)
    // WITHOUT `-B` across optimization levels 0, 1 (-O), and 2 (-OO), so Python
    // still tries to write `.pyc` / `.opt-1.pyc` / `.opt-2.pyc` if any bundled
    // bytecode is missing or stale and cannot be masked by host user-site packages.
    for (const flags of [['-I'], ['-I', '-O'], ['-I', '-OO']]) {
      const pythonResult = spawnSyncImpl(probePython, [...flags, '-c', imports, realProbeRoot], {
        cwd,
        env: cleanEnv,
        encoding: 'utf8',
        timeout: 120_000,
      })
      if (pythonResult.error || pythonResult.status !== 0) {
        throw new Error(`bundled Python import check (${flags.join(' ')}) failed (exit ${String(pythonResult.status)}, signal ${String(pythonResult.signal)}): ${pythonResult.error?.message ?? ''}\n${pythonResult.stderr ?? ''}`)
      }
    }
    const after = snapshotPrimaryRuntime(probeRoot)
    const added = [...after.keys()].filter(path => !before.has(path)).sort()
    const removed = [...before.keys()].filter(path => !after.has(path)).sort()
    const modified = [...after.keys()].filter(path => before.has(path) && before.get(path) !== after.get(path)).sort()
    if (added.length > 0 || removed.length > 0 || modified.length > 0) {
      const sample = (label, list) => (list.length === 0 ? null : `${label} (${String(list.length)}): ${list.slice(0, 10).join(', ')}`)
      const summary = [sample('added', added), sample('removed', removed), sample('modified', modified)].filter(Boolean).join('; ')
      throw new Error(`primary-runtime mutated during bundled Python imports (ensure prepare-runtime precompiled .pyc on the target platform/arch): ${summary}`)
    }
  } finally {
    rmSync(probeTmp, { recursive: true, force: true, maxRetries: 5 })
  }
  let codesignVerified = false
  if (platform === 'darwin') {
    const appPath = resolve(app, '..', '..', '..')
    const codesignResult = spawnSyncImpl('codesign', ['--verify', '--deep', '--strict', appPath], {
      encoding: 'utf8',
      timeout: 120_000,
    })
    if (codesignResult.error?.code === 'ENOENT') {
      codesignVerified = false
    } else if (codesignResult.error || codesignResult.status !== 0) {
      throw new Error(`macOS codesign verification failed after bundled Python imports (exit ${String(codesignResult.status)}): ${codesignResult.error?.message ?? codesignResult.stderr ?? ''}`)
    } else {
      codesignVerified = true
    }
  }
  log(`check-packed: primary-runtime stayed immutable across ${String(checkedEntries)} entries after Python imports${codesignVerified ? ' and macOS codesign passed' : ''}`)
  return { skipped: false, checkedEntries, codesignVerified }
}

function startMock() {
  const mock = spawn(process.execPath, [join(root, '..', 'ds-bot', 'dev', 'mock-llm.mjs')], {
    env: { ...process.env, MOCK_PORT: '0', MOCK_LOG: join(work, 'mock.log') }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(mock)
  return new Promise((done, reject) => {
    let text = ''
    mock.stdout.setEncoding('utf8')
    mock.stdout.on('data', (chunk) => {
      text += chunk
      const url = /http:\/\/127\.0\.0\.1:\d+\/v1/u.exec(text)?.[0]
      if (url) done(url)
    })
    mock.once('exit', (code) => { reject(new Error(`check-packed: the mock model stopped (exit ${String(code)})`)) })
  })
}

// Hold every probe socket open until all ports are chosen so adjacent calls never collide.
async function freePorts(count = 1) {
  const servers = []
  const ports = []
  try {
    for (let i = 0; i < count; i++) {
      const server = createServer()
      await new Promise((done, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', done)
      })
      servers.push(server)
      ports.push(server.address().port)
    }
    return ports
  } finally {
    await Promise.all(servers.map(server => new Promise(done => { server.close(() => done()) })))
  }
}

async function freePort() {
  return (await freePorts(1))[0]
}

const DEBUG_PORT_BIND_FAILURE = /Cannot start http server for devtools\.|Starting inspector on 127\.0\.0\.1:\d+ failed: address already in use/iu

function createBindFailureWatcher() {
  let tail = ''
  let matched = null
  let onFailure = null
  const promise = new Promise((done) => { onFailure = done })
  return {
    promise,
    matched: () => matched,
    push(chunk) {
      if (matched !== null) return
      const text = tail + chunk
      const hit = DEBUG_PORT_BIND_FAILURE.exec(text)
      if (hit) {
        matched = hit[0]
        onFailure(matched)
        return
      }
      tail = text.slice(-256)
    },
  }
}

const hasDebuggerUrl = target => typeof target?.webSocketDebuggerUrl === 'string' && target.webSocketDebuggerUrl.trim() !== ''

async function appPage(port, deadline, main = false, signal = undefined) {
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted waiting for the app window')
    try {
      const targets = await (await fetch(`http://127.0.0.1:${String(port)}/json/list`, { signal })).json()
      if (Array.isArray(targets)) {
        if (main) {
          const nodeTargets = targets.filter(target => target?.type === 'node')
          const page = nodeTargets.find(hasDebuggerUrl)
          if (page) return page
          if (nodeTargets.length > 0) {
            throw createCollisionError('main inspector target is already attached by another client')
          }
        } else {
          const page = targets.find(target => target?.type === 'page' && typeof target.url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//u.test(target.url) && hasDebuggerUrl(target))
          if (page) return page
        }
      }
    } catch (error) {
      if (error?.retryableCollision === true) throw error
      if (signal?.aborted) throw signal.reason ?? new Error('aborted waiting for the app window')
      // The debugging port is not listening yet.
    }
    try {
      await sleep(500, undefined, { signal })
    } catch {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted waiting for the app window')
    }
  }
  throw new Error('the app window did not appear')
}

// The Host goes on while the window is hidden: its port answers.
async function hostAlive() {
  const { port } = JSON.parse(readFileSync(join(work, 'shell', 'host-port.json'), 'utf8'))
  await new Promise((done, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); done() })
    socket.once('error', reject)
  })
}

// The tray's Quit ends the app. The check cannot click the tray icon, so it asks the browser
// target of the debugging port to close, which ends the app gracefully.
async function browserClose(port) {
  const version = await (await fetch(`http://127.0.0.1:${String(port)}/json/version`)).json()
  const socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((done, reject) => {
    socket.addEventListener('open', done, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
  socket.close()
}

function devtools(url, problems) {
  const socket = new WebSocket(url)
  const pending = new Map()
  let next = 1
  let closed = false
  const rejectPending = (reason) => {
    for (const entry of pending.values()) entry.reject(reason)
    pending.clear()
  }
  const onMessage = (event) => {
    if (closed) return
    const message = JSON.parse(String(event.data))
    if (message.method === 'Runtime.exceptionThrown') problems.push(`exception: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`)
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') problems.push(`console.error: ${message.params.args.map(arg => arg.value ?? arg.description).join(' ')}`)
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') problems.push(`log: ${message.params.entry.text} ${message.params.entry.url ?? ''}`)
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  }
  socket.addEventListener('message', onMessage)
  socket.addEventListener('close', () => {
    closed = true
    rejectPending(new Error('devtools socket closed'))
  }, { once: true })
  const opened = new Promise((done, reject) => {
    socket.addEventListener('open', done, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  const call = (method, params = {}) => new Promise((done, reject) => {
    if (closed) {
      reject(new Error(`devtools socket closed before ${method}`))
      return
    }
    const id = next++
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`the window did not answer ${method}`))
    }, 30_000)
    const settle = action => (value) => { clearTimeout(timer); action(value) }
    pending.set(id, { resolve: settle(done), reject: settle(reject) })
    try {
      socket.send(JSON.stringify({ id, method, params }))
    } catch (error) {
      const entry = pending.get(id)
      if (entry !== undefined) {
        pending.delete(id)
        entry.reject(error)
      }
    }
  })
  return {
    opened,
    call,
    close: () => {
      closed = true
      socket.removeEventListener('message', onMessage)
      rejectPending(new Error('devtools socket closed'))
      socket.close()
    },
  }
}

function createCollisionError(message) {
  const error = new Error(message)
  error.retryableCollision = true
  return error
}

async function classifyEarlyMainAttachError({
  error,
  getBindFailure,
  bindFailurePromise,
  closedPromise,
  isChildAlive,
  isChildClosed = () => !isChildAlive(),
  graceMs = 1_500,
}) {
  if (error?.retryableCollision === true) return error
  const existingBindFailure = getBindFailure?.() ?? null
  if (existingBindFailure !== null) return createCollisionError(`debug port bind failed: ${existingBindFailure}`)
  if (!isChildClosed()) {
    let timer = null
    try {
      await Promise.race([
        bindFailurePromise,
        closedPromise,
        new Promise((done) => { timer = setTimeout(done, graceMs) }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }
  const lateBindFailure = getBindFailure?.() ?? null
  if (lateBindFailure !== null) return createCollisionError(`debug port bind failed: ${lateBindFailure}`)
  if (!isChildAlive()) return error
  const detail = error instanceof Error ? error.message : (error?.message ?? error?.type ?? String(error))
  return createCollisionError(`main inspector attach failed while app is running: ${detail}`)
}

function originOf(url) {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

function readHostPortFile(file) {
  try {
    const { port } = JSON.parse(readFileSync(file, 'utf8'))
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

async function evaluateInspectorPid(inspector) {
  const answer = await inspector.call('Runtime.evaluate', {
    expression: 'process.pid',
    returnByValue: true,
  })
  if (answer?.exceptionDetails) {
    throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text ?? 'failed to evaluate process.pid')
  }
  return answer?.result?.value
}

async function readMainWindowUrls(inspector) {
  const answer = await inspector.call('Runtime.evaluate', {
    expression: `(() => {
      const { BrowserWindow } = process.getBuiltinModule('module').createRequire(process.execPath)('electron');
      return BrowserWindow.getAllWindows()
        .filter(win => !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed())
        .map(win => win.webContents.getURL());
    })()`,
    returnByValue: true,
  })
  if (answer?.exceptionDetails) {
    throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text ?? 'failed to read BrowserWindow URLs')
  }
  return Array.isArray(answer?.result?.value) ? answer.result.value : []
}

async function verifyEndpointOwnership({
  expectedPid,
  pageUrl,
  hostPortFile,
  readPid,
  readWindowUrls,
  getBindFailure,
  signal = undefined,
  windowMatchTimeoutMs = 5_000,
  pollIntervalMs = 100,
}) {
  const checkBindFailure = () => {
    const bindFailure = getBindFailure?.() ?? null
    if (bindFailure !== null) throw createCollisionError(`debug port bind failed: ${bindFailure}`)
  }
  let onAbort = null
  const abortError = new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted verifying debug endpoint ownership'))
      return
    }
    if (signal !== undefined) {
      onAbort = () => { reject(signal.reason ?? new Error('aborted verifying debug endpoint ownership')) }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  abortError.catch(() => {})
  const raceAbort = workPromise => (signal === undefined ? workPromise : Promise.race([workPromise, abortError]))

  try {
    checkBindFailure()
    if (!Number.isInteger(expectedPid) || expectedPid <= 0) {
      throw new Error(`invalid child pid: ${String(expectedPid)}`)
    }
    const remotePid = await raceAbort(readPid())
    checkBindFailure()
    if (remotePid !== expectedPid) {
      throw createCollisionError(`main inspector pid mismatch (expected ${String(expectedPid)}, got ${String(remotePid)})`)
    }

    const pageOrigin = originOf(pageUrl)
    const expectedHostPort = readHostPortFile(hostPortFile)
    if (expectedHostPort === null) {
      throw createCollisionError(`renderer target ${String(pageUrl)} appeared before this attempt wrote host-port.json`)
    }
    const expectedOrigin = `http://127.0.0.1:${String(expectedHostPort)}`
    if (pageOrigin !== expectedOrigin) {
      throw createCollisionError(`renderer target origin mismatch (expected ${expectedOrigin}, got ${String(pageOrigin ?? pageUrl)})`)
    }

    const deadline = Date.now() + windowMatchTimeoutMs
    for (;;) {
      checkBindFailure()
      if (signal?.aborted) throw signal.reason ?? new Error('aborted verifying debug endpoint ownership')
      const urls = await raceAbort(readWindowUrls())
      checkBindFailure()
      if (Array.isArray(urls) && urls.some(url => originOf(url) === expectedOrigin)) return
      if (Date.now() >= deadline) {
        throw createCollisionError(`main process windows (${JSON.stringify(urls)}) did not match renderer origin ${expectedOrigin}`)
      }
      try {
        await sleep(pollIntervalMs, undefined, { signal })
      } catch {
        checkBindFailure()
        if (signal?.aborted) throw signal.reason ?? new Error('aborted verifying debug endpoint ownership')
      }
    }
  } finally {
    if (signal !== undefined && onAbort !== null) signal.removeEventListener('abort', onAbort)
  }
}

// material.css and macos.css style the app's own frame; every rule must still match an element
// on every platform so selector drift shows here rather than as a broken window. The page is
// not in fullscreen here, so html:not([data-fullscreen]) is stripped before checking.
const frameSheets = ['material.css', 'macos.css']
// A rule that only ever matches a view the team first screen does not show cannot be judged
// here: the Classic Agent bar mounts lazily (#2953), so a rule styling it would read as stale
// drift. Such a rule says so in a comment right above it; the marker survives into the prelude
// as a sentinel, which keeps the position intact for the rule splitting below.
const FRAME_SKIP_MARKER = 'check-packed: skip-frame-check'
const FRAME_SKIP_SENTINEL = '\u0000skip\u0000'
function frameRules(file) {
  const css = readFileSync(join(root, 'src', file), 'utf8').replace(/\/\*([\s\S]*?)\*\//gu, (all, body) => (body.includes(FRAME_SKIP_MARKER) ? FRAME_SKIP_SENTINEL : ''))
  const rules = []
  const skipped = []
  for (const [, prelude] of css.matchAll(/([^{}]+)\{/gu)) {
    const marked = prelude.includes(FRAME_SKIP_SENTINEL)
    const selectors = prelude.split(',')
      .map(selector => selector.replaceAll(FRAME_SKIP_SENTINEL, '').trim().replace(/::(?:before|after)$/u, '').replace(/^html(?::not\(\[data-fullscreen\]\))?\s*/u, ''))
      .filter(selector => selector !== '' && selector !== 'body')
    if (selectors.length === 0) continue
    if (marked) skipped.push(selectors)
    else rules.push(selectors)
  }
  return { rules, skipped }
}

async function chat(cdp) {
  const evaluate = async expression => (await cdp.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value
  const until = async (expression, label, ms = 120_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evaluate(`(async () => Boolean(await (${expression})))()`)) return
      await sleep(250)
    }
    throw new Error(`timed out waiting for ${label}`)
  }
  const text = needle => `document.body.innerText.includes(${JSON.stringify(needle)})`
  await cdp.call('Runtime.enable')
  await cdp.call('Log.enable')
  await until("document.querySelector('.bt-tile, .bt-row')", 'the team')
  for (const file of frameSheets) {
    const { rules, skipped } = frameRules(file)
    for (const rule of skipped) console.log(`check-packed: src/${file}: not judged here (needs another view): ${rule.join(', ')}`)
    const stale = await evaluate(`${JSON.stringify(rules)}.filter(rule => !rule.some(selector => document.querySelector(selector) !== null)).map(rule => rule.join(', '))`)
    if (stale.length > 0) throw new Error(`src/${file} no longer matches the page: ${stale.join(' | ')}`)
  }
  const main = await evaluate("fetch('api/bot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: 'state', payload: {} }) }).then(r => r.json()).then(r => r.value.mainBotId)")
  await evaluate(`document.querySelector(${JSON.stringify(`[data-bot-id="${main}"]`)}).click()`)
  await until("document.querySelector('.bt-model-choice .bt-q-opt[aria-label]')", 'the model choice')
  // Wait for a real model option inside the DeepView model-choice card: setup actions and
  // Manage models share `.bt-q-opt` while the catalog is loading, but only real model options
  // carry an aria-label. The card rebinds while the first team state arrives, so retry while
  // the unchosen option is still there.
  const greeting = text('先让团队帮你做哪块')
  const greetingDeadline = Date.now() + 120_000
  let modelClicks = 0
  let nextModelClick = 0
  for (;;) {
    if (await evaluate(`(async () => Boolean(await (${greeting})))()`)) break
    if (Date.now() >= greetingDeadline) throw new Error(`timed out waiting for the greeting after ${modelClicks} model-choice click(s)`)
    if (Date.now() >= nextModelClick && await evaluate("(() => { const option = document.querySelector('.bt-model-choice .bt-q-opt[aria-label]:not(:disabled)'); if (option === null || option.disabled) return false; option.click(); return true })()")) {
      modelClicks += 1
      nextModelClick = Date.now() + 5_000
    }
    await sleep(250)
  }
  // Click the composer through the input pipeline. A bare focus() is not enough where no window
  // manager gives the window focus (xvfb in CI): the text and the Enter would go nowhere.
  const box = "[...document.querySelectorAll('[role=textbox][contenteditable=true], textarea')].at(-1)"
  const readDraft = `String((() => { const el = ${box}; return el?.tagName === 'TEXTAREA' ? el.value : (el?.innerText ?? '') })())`
  const focusCheck = "document.hasFocus() && ((document.activeElement?.isContentEditable ?? false) || document.activeElement?.tagName === 'TEXTAREA')"
  // A greeting that just arrived leaves the composer rebinding: for a moment the field is
  // not editable, so a click lands on it but does not focus it. The probe and the click are
  // separate round trips, so keep probing and click only where the field itself is on top
  // until the field holds focus.
  const probe = `(() => {
    const el = ${box}
    if (el === undefined) return null
    const rect = el.getBoundingClientRect()
    for (const part of [0.5, 0.25, 0.75, 0.1, 0.9]) {
      const point = { x: rect.x + rect.width * part, y: rect.y + rect.height / 2 }
      const hit = document.elementFromPoint(point.x, point.y)
      if (hit === el || (hit !== null && el.contains(hit))) return { x: point.x, y: point.y }
    }
    return null
  })()`
  let shot = null
  let clicked = false
  const deadline = Date.now() + 30_000
  // Even if the page's own JS focus() already flipped activeElement and document.hasFocus(), click
  // at least once through CDP's input pipeline so Xvfb / Aura routes keyboard focus to the widget.
  while (Date.now() < deadline && (!clicked || !(await evaluate(`Boolean(${focusCheck})`)))) {
    const point = await evaluate(probe)
    if (point !== null && point !== undefined) {
      shot = point
      await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
      clicked = true
      await sleep(300)
    } else await sleep(250)
  }
  if (!(await evaluate(`Boolean(${focusCheck})`))) {
    // Say what was under the cursor, what held the focus and how large the window was.
    const state = await evaluate(`(() => {
      const el = ${box}
      const rect = el === undefined ? null : el.getBoundingClientRect().toJSON()
      const point = rect === null ? null : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      const hit = point === null ? null : document.elementFromPoint(point.x, point.y)
      const cover = hit?.closest?.('[role=dialog],[aria-modal=true],[data-slot]')
      const brief = node => (node === null || node === undefined ? null : { tag: node.tagName ?? null, class: String(node.getAttribute?.('class') ?? '').slice(0, 160) })
      return JSON.stringify({
        inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight], screen: [screen.width, screen.height], dpr: devicePixelRatio, focused: document.hasFocus(),
        click: ${JSON.stringify(shot)}, probe: point, box: rect,
        hit: brief(hit),
        cover: cover === null || cover === undefined ? null : { tag: cover.tagName, slot: cover.getAttribute('data-slot'), role: cover.getAttribute('role'), modal: cover.getAttribute('aria-modal') },
        active: brief(document.activeElement),
      })
    })()`)
    throw new Error(`timed out waiting for the focused composer; page state: ${state}`)
  }
  await cdp.call('Input.insertText', { text: 'packaged app check' })
  await until(`${readDraft}.includes('packaged app check')`, 'the typed message', 10_000)
  // Wait until the composer's send button is enabled before pressing Enter.
  const send = `(() => {
    let node = ${box}
    while (node && !node.querySelector?.('button.dsb-send, button[aria-busy]')) node = node.parentElement
    return node?.querySelector('button.dsb-send, button[aria-busy]') ?? null
  })()`
  const snapshot = `(() => {
    const el = ${box}
    const button = ${send}
    return {
      at: performance.now(), focused: document.hasFocus(), visibility: document.visibilityState,
      active: document.activeElement?.tagName ?? null,
      editable: (document.activeElement?.isContentEditable ?? false) || document.activeElement?.tagName === 'TEXTAREA',
      editorComposing: el?.hasAttribute('data-composer-composing') ?? false, popup: document.querySelector('[role=listbox]') !== null,
      draft: el === undefined ? null : (el.tagName === 'TEXTAREA' ? el.value : (el.innerText ?? null)),
      send: button === null ? null : { label: button.getAttribute('aria-label'), disabled: button.disabled },
    }
  })()`
  const composerState = () => evaluate(`JSON.stringify({ ...${snapshot}, enter: window.__packedEnter ?? null, tail: document.body.innerText.slice(-300) })`)
  try {
    // Capture readiness in the existing probe: an extra CDP round trip before Enter can hide a race.
    await until(`(() => {
      const button = ${send}
      if (button === null || button.disabled) return false
      if (window.__packedEnter === undefined) {
        const trace = window.__packedEnter = { events: [] }
        // Every press is recorded, not just the first: a run that needed the second one has to
        // say so.
        for (const type of ['keydown', 'keyup']) window.addEventListener(type, event => {
          const entry = { ...${snapshot}, type, key: event.key, code: event.code, keyCode: event.keyCode,
            target: event.target?.tagName ?? null, composing: event.isComposing, repeat: event.repeat,
            shift: event.shiftKey, ctrl: event.ctrlKey, alt: event.altKey, meta: event.metaKey }
          trace.events.push(entry)
          // A later task sees preventDefault from every capture and bubble handler.
          setTimeout(() => { entry.prevented = event.defaultPrevented }, 0)
        }, { capture: true })
      }
      return true
    })()`, 'the send button', 30_000)
  } catch (error) {
    throw new Error(`${error.message}; composer: ${await composerState()}`)
  }
  const message = 'packaged app check'
  const draft = readDraft
  let previousDraft = null
  let sent = false
  for (let press = 1; press <= 3 && !sent; press += 1) {
    if (press > 1) {
      await sleep(1000)
      const state = JSON.parse(await evaluate(`JSON.stringify({ ...${snapshot}, enterCount: window.__packedEnter?.events?.length ?? 0 })`))
      const shown = String(state.draft ?? '')
      if (!shown.includes(message)) break
      if (shown !== previousDraft) break
      if (state.send === null || state.send.disabled) break
      if (!state.editable) break
      // When the previous press never reached the page at all under Xvfb, re-prime focus through
      // Page.bringToFront and a real click on the composer before pressing Enter again.
      if (state.enterCount === 0) {
        await cdp.call('Page.bringToFront').catch(() => {})
        const point = await evaluate(probe)
        if (point !== null && point !== undefined) {
          await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
          await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
          await sleep(200)
        }
      }
    }
    previousDraft = await evaluate(draft)
    for (const type of ['keyDown', 'keyUp']) await cdp.call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    try {
      await until(`!${draft}.includes(${JSON.stringify(message)})`, 'Enter to send the message', 10_000)
      sent = true
    } catch {
      // The field still holds the text; the next pass reads the state before deciding to press again.
    }
  }
  if (!sent) throw new Error(`timed out waiting for Enter to send the message; composer: ${await composerState()}`)
  // The mock model starts its reply with 收到： and the message.
  try {
    await until(text('收到：packaged app check'), 'the reply')
  } catch (error) {
    throw new Error(`${error.message}; composer: ${await composerState()}`)
  }
  await sleep(1000)
  console.log(`check-packed: chat ${JSON.stringify(await evaluate('document.body.innerText.slice(-200)'))}`)
  if (process.platform === 'darwin') await checkComputerHelper(evaluate, until)
}

async function checkComputerHelper(evaluate, until) {
  const helperHome = join(work, 'shell', 'computer-use')
  const call = (endpoint, payload = {}) => `fetch('api/bot', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: ${JSON.stringify(JSON.stringify({ endpoint, payload }))},
  }).then(r => r.json()).then(r => r.value)`
  const provider = `${call('state')}.then(state => state.computer.provider)`

  // A file at the copy location forces a real filesystem error without touching the bundle.
  writeFileSync(helperHome, '')
  await evaluate(call('computer-set-enabled', { enabled: true }))
  await until(`${provider}.then(provider => provider.state !== 'loading')`, 'the computer-use provider error')
  const failure = await evaluate(provider)
  if (failure.state !== 'error' || !failure.message.startsWith('Could not prepare the macOS computer-use helper:')) {
    throw new Error(`expected the helper preparation error: ${JSON.stringify(failure)}`)
  }
  rmSync(helperHome)
  const retry = await evaluate(call('computer-provider-retry'))
  if (retry?.provider?.state !== 'ready') {
    throw new Error(`the computer-use provider could not retry: ${JSON.stringify(retry?.provider)}`)
  }
  console.log('check-packed: retry prepared the computer-use helper outside the app')

  // The hosted macOS 26 Intel runner hangs in IconServices when the DSH helper starts.
  if (process.arch === 'x64' && process.env.GITHUB_ACTIONS === 'true') {
    console.log('check-packed: skipping the native permission query on the hosted Intel runner')
  } else {
    const status = await evaluate(call('computer-system-status'))
    if (typeof status?.accessibility !== 'boolean' || !status?.helper?.path?.startsWith(helperHome + '/')) {
      throw new Error(`the computer-use helper did not answer from outside the app: ${JSON.stringify(status)}`)
    }
    console.log(`check-packed: the computer-use helper answers from ${status.helper.path}`)
  }
  await evaluate(call('computer-set-enabled', { enabled: false }))
}

const removeSignalCleanup = installSignalCleanup()
let failed = false
let problems = []
try {
  const packedApp = outsideCheckout(resolve(executable))
  checkAsarCopy(packedApp)
  checkSharp(packedApp)
  checkOffice(packedApp)
  checkPlaywright(packedApp)
  checkQuickJsSandboxes(packedApp)
  verifyPrimaryRuntimeSeal(packedApp, { cwd: work })
  if (process.platform === 'win32') checkComputerUse(packedApp)
  const modelUrl = await startMock()
  // A terminal inside an Electron-based editor may set ELECTRON_RUN_AS_NODE, which turns the app into plain Node.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env
  Object.assign(env, {
    DS_BOT_HOME: join(work, 'home'), DS_BOT_SHELL_DATA: join(work, 'shell'),
    DEEPSEEK_BASE_URL: modelUrl, DEEPSEEK_API_KEY: 'mock-key',
    DS_BOT_TELEMETRY_DISABLED: '1',
  })
  // Never touch the host macOS login keychain with an ad-hoc temporary copy of DS Bot.app.
  const macArgs = mockKeychainArgs()
  const MAX_LAUNCH_ATTEMPTS = 3
  let port, mainPort, app, exited, cdp, main
  for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt++) {
    ;[port, mainPort] = await freePorts(2)
    const attemptProblems = []
    const attachAbort = new AbortController()
    const bindWatcher = createBindFailureWatcher()
    let retryReason = null
    let verified = false
    const attachError = new Promise((_, reject) => {
      attachAbort.signal.addEventListener('abort', () => {
        reject(attachAbort.signal.reason ?? new Error('aborted waiting for debug port'))
      }, { once: true })
    })
    attachError.catch(() => {})
    bindWatcher.promise.then((reason) => {
      retryReason = reason
      if (!verified) attachAbort.abort(createCollisionError(`debug port bind failed: ${reason}`))
    })
    app = spawn(packedApp, [...macArgs, `--remote-debugging-port=${String(port)}`, `--inspect=127.0.0.1:${String(mainPort)}`], {
      stdio: ['ignore', 'inherit', 'pipe'],
      env,
      detached: process.platform !== 'win32',
    })
    app.stderr.on('data', (chunk) => {
      process.stderr.write(chunk)
      bindWatcher.push(chunk.toString('utf8'))
    })
    app.once('error', (error) => {
      if (!verified && !attachAbort.signal.aborted) attachAbort.abort(error)
    })
    let appClosed = false
    const closed = new Promise((done) => {
      app.once('close', (code, signal) => {
        appClosed = true
        done({ code, signal })
        if (!verified && !attachAbort.signal.aborted) {
          attachAbort.abort(new Error(`the app exited before attaching (code ${String(code)}, signal ${String(signal)})`))
        }
      })
    })
    children.push(app)
    if (process.platform !== 'win32') detachedChildren.add(app)
    exited = new Promise((done) => { app.once('exit', (code, signal) => { done({ code, signal }) }) })
    try {
      const launchDeadline = Date.now() + 120_000
      const mainTarget = await appPage(mainPort, launchDeadline, true, attachAbort.signal)
      let remotePid
      try {
        main = devtools(mainTarget.webSocketDebuggerUrl, attemptProblems)
        main.opened.catch(() => {})
        await Promise.race([main.opened, attachError])
        remotePid = await Promise.race([evaluateInspectorPid(main), attachError])
      } catch (error) {
        throw await classifyEarlyMainAttachError({
          error,
          getBindFailure: () => retryReason ?? bindWatcher.matched(),
          bindFailurePromise: bindWatcher.promise,
          closedPromise: closed,
          isChildAlive: () => app.exitCode === null && app.signalCode === null,
          isChildClosed: () => appClosed,
        })
      }
      const earlyBindFailure = retryReason ?? bindWatcher.matched()
      if (earlyBindFailure !== null) throw createCollisionError(`debug port bind failed: ${earlyBindFailure}`)
      if (!Number.isInteger(app.pid) || app.pid <= 0) {
        throw new Error(`invalid app child pid: ${String(app.pid)}`)
      }
      if (remotePid !== app.pid) {
        throw createCollisionError(`main inspector pid mismatch (expected ${String(app.pid)}, got ${String(remotePid)})`)
      }
      const pageTarget = await appPage(port, launchDeadline, false, attachAbort.signal)
      await verifyEndpointOwnership({
        expectedPid: app.pid,
        pageUrl: pageTarget.url,
        hostPortFile: join(work, 'shell', 'host-port.json'),
        readPid: () => evaluateInspectorPid(main),
        readWindowUrls: () => readMainWindowUrls(main),
        getBindFailure: () => retryReason ?? bindWatcher.matched(),
        signal: attachAbort.signal,
      })
      cdp = devtools(pageTarget.webSocketDebuggerUrl, attemptProblems)
      cdp.opened.catch(() => {})
      await Promise.race([cdp.opened, attachError])
      const finalBindFailure = retryReason ?? bindWatcher.matched()
      if (finalBindFailure !== null) throw createCollisionError(`debug port bind failed: ${finalBindFailure}`)
      verified = true
      problems = attemptProblems
      break
    } catch (error) {
      try { cdp?.close() } catch {}
      try { main?.close() } catch {}
      cdp = undefined
      main = undefined
      const collision = retryReason ?? bindWatcher.matched() ?? (error?.retryableCollision === true ? error.message : null)
      if (collision === null || attempt >= MAX_LAUNCH_ATTEMPTS) throw error
      console.warn(`check-packed: retrying launch (${String(attempt)}/${String(MAX_LAUNCH_ATTEMPTS)}) after debug port collision: ${collision}`)
      stopChild(app)
      const stopped = await Promise.race([exited, sleep(5000).then(() => undefined)])
      if (stopped === undefined && process.platform !== 'win32') {
        stopChild(app, 'SIGKILL')
        await Promise.race([exited, sleep(2000)])
      }
      await drainProcessGroup(app.pid)
      resetAppWorkDirs()
    }
  }
  const windowState = async expression => {
    const answer = await main.call('Runtime.evaluate', {
      expression: `(() => { const { app, BrowserWindow } = process.getBuiltinModule('module').createRequire(process.execPath)('electron'); const win = BrowserWindow.getAllWindows()[0]; return ${expression} })()`,
      returnByValue: true, awaitPromise: true,
    })
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text)
    return answer.result?.value
  }
  const mockKeychain = await windowState("app.commandLine.hasSwitch('use-mock-keychain')")
  if (mockKeychain !== (process.platform === 'darwin')) {
    throw new Error(`expected mock keychain=${String(process.platform === 'darwin')}, got ${String(mockKeychain)}`)
  }
  // Wait until the start window finishes its cross-fade and closes before driving the team window;
  // otherwise the splash teardown on Xvfb drops window focus after the composer was clicked.
  const revealEnd = Date.now() + 120_000
  while (Date.now() < revealEnd) {
    if (await windowState('BrowserWindow.getAllWindows().length === 1 && win !== undefined && !win.isDestroyed() && win.isVisible()') === true) break
    await sleep(200)
  }
  if (await windowState('BrowserWindow.getAllWindows().length === 1 && win !== undefined && !win.isDestroyed() && win.isVisible()') !== true) {
    throw new Error('timed out waiting for the start window to hand off to the team window')
  }
  await windowState('win.focus(), win.webContents.focus(), true')
  await cdp.call('Page.bringToFront').catch(() => {})
  const chatError = await chat(cdp).then(() => undefined, error => error)
  if (shotFile) {
    const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' })
    writeFileSync(resolve(shotFile), Buffer.from(data, 'base64'))
    console.log(`check-packed: saved ${resolve(shotFile)}`)
  }
  if (chatError) throw chatError
  // Close the native window: a renderer-initiated close can stop page CDP evaluations even
  // when Electron prevents the close. Read visibility from the main process as well.
  await windowState('win.close()')
  await sleep(4000)
  if (app.exitCode !== null) throw new Error('the app ended with its window')
  if (await windowState('win !== undefined && !win.isDestroyed() && !win.isVisible()') !== true) throw new Error('the window is not hidden')
  await hostAlive()
  console.log('check-packed: the window is hidden and the Host goes on')
  // Starting the app again brings the window back; the second copy ends at once, because the
  // first one holds the lock.
  const second = spawn(packedApp, [...macArgs, `--remote-debugging-port=${String(await freePort())}`], {
    stdio: 'ignore',
    env,
    detached: process.platform !== 'win32',
  })
  children.push(second)
  if (process.platform !== 'win32') detachedChildren.add(second)
  const secondExit = await Promise.race([new Promise((done) => { second.once('exit', (code) => { done(code) }) }), sleep(30_000).then(() => undefined)])
  if (secondExit === undefined) throw new Error('the second copy of the app did not end')
  if (app.exitCode !== null) throw new Error('the app ended when it was started again')
  if (await windowState('win !== undefined && !win.isDestroyed() && win.isVisible()') !== true) throw new Error('the window did not come back')
  console.log('check-packed: the window came back when the app was started again')
  // The tray's Quit is the way out; the check cannot click the tray, so it asks the browser
  // target to close, which ends the app gracefully.
  // Stopping the Host closes its event stream; that expected shutdown is not a page failure.
  if (problems.length > 0) throw new Error(`page problems:\n  ${problems.join('\n  ')}`)
  cdp.close()
  main.close()
  await browserClose(port)
  const outcome = await Promise.race([exited, sleep(40_000).then(() => undefined)])
  if (outcome === undefined) throw new Error('the app did not exit after the quit')
  console.log(`check-packed: app exited (code ${String(outcome.code)}, signal ${String(outcome.signal)})`)
  if (outcome.code !== 0) throw new Error(`the app exited with code ${String(outcome.code)}`)
  console.log('check-packed: passed')
} catch (error) {
  failed = true
  let detail = error instanceof Error ? error.message : String(error)
  try {
    if (existsSync(join(work, 'mock.log'))) {
      const log = readFileSync(join(work, 'mock.log'), 'utf8')
      detail += `; mock model log tail: ${log.length === 0 ? '<empty>' : log.slice(-4000)}`
    } else detail += '; mock model log: <missing>'
  } catch {}
  console.error(`check-packed: FAILED: ${detail}`)
}
stopChildren()
await sleep(500)
await drainDetachedGroups()
rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
removeSignalCleanup()
process.exit(failed ? 1 : 0)
