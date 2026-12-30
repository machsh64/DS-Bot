import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { FileMatcher, getNodeModuleFileMatcher } from 'app-builder-lib/out/fileMatcher.js'
import { parse } from 'yaml'

test('packaged auto-updates use the Fei-Craft GitHub release feed', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  assert.deepEqual(config.publish, { provider: 'github', owner: 'Fei-Craft', repo: 'DS-Bot' })
})

// npm installs the peers that the DSH packages ask for, but electron-builder packs only the
// dependencies it finds through `dependencies` and `optionalDependencies`. A package that npm
// installed only as a peer would be left out of the installer, and the Host would not boot.
test('every package that the app runs on is a dependency, not only a peer', () => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  const peerOnly = Object.entries(lock.packages)
    .filter(([path, entry]) => path !== '' && entry.peer && !entry.dev && !entry.devOptional)
    .map(([path, entry]) => `${path.replace(/^.*node_modules\//u, '')}@${entry.version}`)
  assert.deepEqual(peerOnly, [], `add these to "dependencies" in app/package.json: ${peerOnly.join(' ')}`)
})

test('sharp native modules and versioned libvips libraries are unpacked together', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const root = resolve('app-fixture')
  const filter = new FileMatcher(root, root, value => value, config.asarUnpack).createFilter()
  const stat = { isDirectory: () => false }
  for (const file of [
    '@img/sharp-linux-x64/lib/sharp-linux-x64-0.35.5.node',
    '@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7',
    '@img/sharp-linux-arm64/lib/sharp-linux-arm64.node',
    '@img/sharp-libvips-linux-arm64/lib/libvips-cpp.so.8.18.7',
    '@img/sharp-libvips-linuxmusl-x64/lib/libvips-cpp.so.8.18.7',
    '@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.7.dylib',
    '@img/sharp-win32-x64/lib/libvips-42.dll',
    'pnpm/bin/pnpm.cjs',
    'ds-bot/src/host/skills/ds-bot-maintenance/references/online-inspection.md',
    'ds-bot/src/host/skills/ds-bot-plugin-dev/references/capabilities-and-mcp.md',
    'ds-bot/src/host/skills/ds-bot-manual/SKILL.md',
    'ds-bot/src/host/skills/ds-bot-manual/references/settings.md',
    'ds-bot/src/host/sandbox-permission.js',
    'ds-bot/src/host/browser/script-child.js',
    'ds-bot/src/host/code-mode/sandbox-host.js',
    'quickjs-emscripten-core/dist/index.mjs',
    '@jitl/quickjs-ng-wasmfile-release-sync/dist/index.mjs',
    '@jitl/quickjs-ffi-types/dist/index.mjs',
  ]) assert.equal(filter(join(root, 'node_modules', file), stat), true, file)
  assert.equal(filter(join(root, 'node_modules/yaml/dist/index.js'), stat), false)
})

// QuickJS WASM sandbox children (`browser_exec` and `run_code`) run under Node `--permission`.
// Node 24 refuses ESM package resolution inside `app.asar` under `--permission`, so the worker
// entrypoints, ds-bot's ESM `package.json`, and all QuickJS runtime packages (including
// `@jitl/quickjs-ffi-types`) must be unpacked into `app.asar.unpacked`.
test('QuickJS --permission sandbox workers, ds-bot package.json, and QuickJS packages are unpacked', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const root = resolve('app-fixture')
  const filter = new FileMatcher(root, root, value => value, config.asarUnpack).createFilter()
  const stat = { isDirectory: () => false }
  for (const file of [
    'ds-bot/package.json',
    'ds-bot/src/host/sandbox-permission.js',
    'ds-bot/src/host/browser/script-child.js',
    'ds-bot/src/host/code-mode/sandbox-worker.mjs',
    'ds-bot/src/host/code-mode/protocol.js',
    'ds-bot/src/host/code-mode/quickjs-memory.js',
    'quickjs-emscripten-core/package.json',
    'quickjs-emscripten-core/dist/index.mjs',
    '@jitl/quickjs-ng-wasmfile-release-sync/package.json',
    '@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm',
    '@jitl/quickjs-ffi-types/package.json',
    '@jitl/quickjs-ffi-types/dist/index.mjs',
  ]) assert.equal(filter(join(root, 'node_modules', file), stat), true, file)
})

// The kit resolves its engine package and starts the program in it. Electron cannot start a
// program by a path inside the asar, so every file preview failed (#679).
test('the LibreOffice engine ships as plain files beside the asar, the kit inside it', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const root = resolve('app-fixture')
  const stat = { isDirectory: () => false }
  const modules = getNodeModuleFileMatcher(root, root, value => value, {}, { config, debugLogger: { isEnabled: false } }).createFilter()
  const packed = file => modules(join(root, 'node_modules', file), { ...stat, moduleFullFilePath: join('node_modules', file) })
  for (const engine of ['win32-x64', 'win32-arm64', 'darwin-arm64', 'darwin-x64', 'wasm']) {
    assert.equal(packed(`@deepseek-ai/libreoffice-kit-${engine}/package.json`), false, engine)
  }
  assert.equal(packed('@deepseek-ai/libreoffice-kit/lib/index.js'), true)
  assert.equal(packed('yaml/dist/index.js'), true)

  const beside = config.extraResources.find(set => set.to === 'node_modules/@deepseek-ai')
  const extra = new FileMatcher(join(root, beside.from), beside.to, value => value, beside.filter).createFilter()
  assert.equal(extra(join(root, beside.from, 'libreoffice-kit-win32-x64/bin/libreoffice-kit.exe'), stat), true)
  assert.equal(extra(join(root, beside.from, 'libreoffice-kit/lib/index.js'), stat), false)
})

// Native Computer Use helpers must stay unpacked beside the asar so macOS/Windows
// can execute their signed native binaries directly.
test('native Computer Use helpers unpack beside the asar on macOS and Windows', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  const unpack = Array.isArray(config.asarUnpack) ? config.asarUnpack : []
  assert.ok(unpack.includes('node_modules/@deepseek-ai/dsh-cua-macos/**'), 'dsh-cua-macos must be in asarUnpack')
  assert.ok(unpack.includes('node_modules/@deepseek-ai/dsh-cua-windows/**'), 'dsh-cua-windows must be in asarUnpack')
})

test('Linux leaves the Host and its dependencies readable by plain Node', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  assert.equal(config.linux.asar, false)
  assert.notEqual(config.mac.asar, false)
  assert.notEqual(config.win.asar, false)
})

// A release is tagged with the version of ds-bot, and the installed apps compare their own
// version with the one in the release's latest.yml.
test('the app has the version of ds-bot', () => {
  const version = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8')).version
  assert.equal(version('../package.json'), version('../../ds-bot/package.json'))
})

// The desktop app installs ds-bot from `file:../ds-bot` with `npm ci`, which installs
// exactly what app/package-lock.json lists: the `node_modules/ds-bot` snapshot must
// mirror ds-bot's runtime dependencies, and every one of them must have a lock entry.
// A stale snapshot silently dropped quickjs-emscripten-core and
// @jitl/quickjs-ng-wasmfile-release-sync, so packaged `run_code` sandboxes died with
// ERR_MODULE_NOT_FOUND (#3782). Keep this strict: npm regenerates the snapshot from
// ds-bot/package.json, so any drift here is a forgotten lock sync, never intent.
test('app lockfile mirrors ds-bot runtime dependencies (#3782)', () => {
  const readJson = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
  const dsBot = readJson('../../ds-bot/package.json')
  const lock = readJson('../package-lock.json')
  const snapshot = lock.packages['node_modules/ds-bot']
  assert.ok(snapshot, 'app lockfile must carry a node_modules/ds-bot entry')
  // install-links caches the plugin manifest. A stale wildcard can select
  // a different generation of the host's prerelease DSH packages.
  assert.deepEqual(snapshot.peerDependencies, dsBot.peerDependencies)
  assert.deepEqual(snapshot.peerDependenciesMeta, dsBot.peerDependenciesMeta)
  assert.deepEqual(snapshot.dependencies, dsBot.dependencies,
    'sync app/package-lock.json: node_modules/ds-bot dependencies must equal ds-bot/package.json dependencies')
  const missing = Object.keys(dsBot.dependencies)
    .filter(name => lock.packages[`node_modules/${name}`] === undefined)
  assert.deepEqual(missing, [], `app lockfile is missing entries for: ${missing.join(' ')}`)
  // Transitive runtime deps of the mirrored packages must be locked too, or the
  // packaged install resolves them differently than the ds-bot lock does.
  const dsLock = readJson('../../ds-bot/package-lock.json')
  const transitiveMissing = []
  for (const name of Object.keys(dsBot.dependencies)) {
    const locked = lock.packages[`node_modules/${name}`]
    for (const dep of Object.keys(locked.dependencies ?? {})) {
      if (lock.packages[`node_modules/${dep}`] === undefined
        && dsLock.packages[`node_modules/${dep}`] !== undefined) transitiveMissing.push(`${name} -> ${dep}`)
    }
  }
  assert.deepEqual(transitiveMissing, [], `app lockfile is missing transitive entries: ${transitiveMissing.join(' ')}`)
})

// Tool processes (bash, scripts a Bot runs) connect to devices on the local network;
// macOS blocks them outright when Info.plist has no NSLocalNetworkUsageDescription.
test('the mac package asks macOS for local network access', () => {
  const config = parse(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
  assert.equal(typeof config.mac?.extendInfo?.NSLocalNetworkUsageDescription, 'string')
  assert.notEqual(config.mac.extendInfo.NSLocalNetworkUsageDescription.trim(), '')
})
