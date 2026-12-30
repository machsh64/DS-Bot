import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext, runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterPack } from '../scripts/after-pack.mjs'
import { collectMacAppExecutables, deriveMachOUuid, formatUuid, LC_UUID, readMachOUuids } from '../scripts/macho-uuid.mjs'
import { APP_ID } from '../src/legacy.mjs'

const source = readFileSync(new URL('../scripts/check-packed.mjs', import.meta.url), 'utf8')
const chatSource = source.slice(source.indexOf('async function chat(cdp)'), source.indexOf('async function checkComputerHelper('))

// delivery says what the page does with the Enter press:
//   sent      the press sends the message
//   second    the first press is dropped, the second sends
//   unfocused the window starts without focus until the mouse click lands on the composer
//   dropped   the press never reaches the page
//   composing an IME owns the key, so the press sends nothing
//   busy      the first press disables the send button while sending
// mode: 'contenteditable' (DSH legacy) or 'textarea' (DS Bot own-frontend composer).
async function runChat(delivery, mode = 'textarea') {
  let now = 0
  let reply = ''
  let presses = 0
  let clicks = 0
  let focused = delivery !== 'unfocused'
  const keys = []
  const timers = []
  const listeners = new Map()
  const button = { disabled: true, getAttribute: () => 'Send message' }
  const field = mode === 'textarea'
    ? {
      tagName: 'TEXTAREA', isContentEditable: false, value: '', innerText: '',
      hasAttribute: () => false, querySelector: () => null,
      contains: node => node === field,
      getBoundingClientRect: () => ({ x: 100, y: 500, width: 400, height: 40, toJSON: () => ({ x: 100, y: 500, width: 400, height: 40 }) }),
      parentElement: { querySelector: () => button },
    }
    : {
      tagName: 'DIV', isContentEditable: true, innerText: '',
      hasAttribute: () => false, querySelector: () => null,
      contains: node => node === field,
      getBoundingClientRect: () => ({ x: 100, y: 500, width: 400, height: 40, toJSON: () => ({ x: 100, y: 500, width: 400, height: 40 }) }),
      parentElement: { querySelector: () => button },
    }
  const control = { click() {} }
  const document = {
    activeElement: field, visibilityState: 'visible', hasFocus: () => focused,
    elementFromPoint: () => field,
    body: { get innerText() { return '先让团队帮你做哪块 ' + (mode === 'textarea' ? '' : field.innerText) + ' ' + reply } },
    querySelector: selector => selector === '[role=listbox]' ? null : control,
    querySelectorAll: selector => selector === '[role=dialog] button' ? [] : [field],
  }
  const page = createContext({
    document, performance: { now: () => now }, setTimeout: callback => timers.push(callback),
    fetch: async () => ({ json: async () => ({ value: { mainBotId: 'chief' } }) }),
    addEventListener: (type, listener) => listeners.set(type, listener),
    innerWidth: 1280, innerHeight: 800, outerWidth: 1280, outerHeight: 800,
    screen: { width: 1280, height: 800 }, devicePixelRatio: 1,
  })
  page.window = page
  const chat = runInNewContext(chatSource + '\nchat', {
    Date: { now: () => now }, sleep: async ms => { now += ms },
    frameSheets: [], process: { platform: 'linux' }, console: { log() {} },
  })
  const error = await chat({ call: async (method, params = {}) => {
    if (method === 'Runtime.enable' || method === 'Log.enable' || method === 'Page.bringToFront') return {}
    if (method === 'Runtime.evaluate') return { result: { value: await runInContext(params.expression, page) } }
    if (method === 'Input.dispatchMouseEvent') {
      if (params.type === 'mouseReleased') { clicks += 1; focused = true }
      return {}
    }
    if (method === 'Input.insertText') {
      assert.equal(focused, true, 'must not insert text before the window holds focus')
      assert.ok(clicks >= 1, 'must click through the input pipeline before typing even if bare focus() held')
      if (mode === 'textarea') field.value = params.text
      else field.innerText = params.text
      button.disabled = false
      return {}
    }
    assert.equal(method, 'Input.dispatchKeyEvent', 'the check must send through the keyboard')
    keys.push(params)
    const type = params.type === 'keyDown' ? 'keydown' : 'keyup'
    if (type === 'keydown') presses += 1
    if (delivery === 'dropped' || (delivery === 'second' && presses < 2)) return {}
    const event = {
      type, key: params.key, code: params.code, keyCode: params.windowsVirtualKeyCode,
      target: field, isComposing: delivery === 'composing', repeat: false,
      shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, defaultPrevented: false,
    }
    listeners.get(type)?.(event)
    if (type === 'keydown') {
      event.defaultPrevented = true
      if (delivery === 'sent' || delivery === 'unfocused' || (delivery === 'second' && presses >= 2)) {
        if (mode === 'textarea') field.value = ''
        else field.innerText = ''
        reply = '收到：packaged app check'
      }
      if (delivery === 'busy') button.disabled = true
    }
    for (const callback of timers.splice(0)) callback()
    return {}
  } }).then(() => undefined, error => error)
  return { error, keys, presses, clicks, trace: page.__packedEnter }
}

test('even when bare JS focus already reports true, chat clicks the composer once through the input pipeline and sends on Enter', async () => {
  const { error, keys, presses, clicks } = await runChat('sent')
  assert.equal(error, undefined)
  assert.equal(clicks, 1)
  assert.deepEqual(keys.map(key => key.type), ['keyDown', 'keyUp'])
  assert.equal(presses, 1)
})

test('an unfocused window is clicked through the input pipeline until document.hasFocus() holds before typing', async () => {
  const { error, presses, clicks } = await runChat('unfocused')
  assert.equal(error, undefined)
  assert.equal(clicks, 1)
  assert.equal(presses, 1)
})

test('a dropped Enter under Xvfb re-focuses and sends on the second press, without re-pressing an in-flight send', async () => {
  const second = await runChat('second')
  assert.equal(second.error, undefined)
  assert.equal(second.presses, 2)
  assert.equal(second.clicks, 2)
  const busy = await runChat('busy')
  assert.equal(busy.presses, 1)
})

test('every press being dropped stops after three tries and reports the empty key trace', async () => {
  const { error, keys, presses, trace } = await runChat('dropped')
  assert.match(error.message, /timed out waiting for Enter to send the message/)
  assert.equal(presses, 3)
  assert.equal(keys.length, 6)
  assert.equal(trace.events.length, 0)
  const state = JSON.parse(error.message.split('; composer: ')[1])
  assert.equal(state.focused, true)
  assert.equal(state.draft, 'packaged app check')
  assert.equal(state.send.disabled, false)
  assert.deepEqual(state.enter.events, [])
})

test('an IME holding the key stops after three tries and reports composing and prevented state', async () => {
  const { error, keys, presses, trace } = await runChat('composing')
  assert.match(error.message, /timed out waiting for Enter to send the message/)
  assert.equal(presses, 3)
  assert.equal(keys.length, 6)
  assert.equal(trace.events.length, 6)
  const state = JSON.parse(error.message.split('; composer: ')[1])
  assert.deepEqual([...state.enter.events].map(event => event.type), ['keydown', 'keyup', 'keydown', 'keyup', 'keydown', 'keyup'])
  assert.equal(state.enter.events[0].target, 'TEXTAREA')
  assert.equal(state.enter.events[0].composing, true)
  assert.equal(state.enter.events[0].prevented, true)
  const legacy = await runChat('sent', 'contenteditable')
  assert.equal(legacy.error, undefined)
})

test('the script waits for the start window to close and leave one visible window before running chat', () => {
  const revealIdx = source.indexOf('BrowserWindow.getAllWindows().length === 1')
  const chatCallIdx = source.indexOf('const chatError = await chat(cdp)')
  assert.ok(revealIdx > 0 && revealIdx < chatCallIdx)
})

test('macOS check and dev Electron scripts pass mockKeychainArgs and verify runtime isolation', () => {
  for (const rel of [
    '../scripts/check-packed.mjs',
    '../scripts/check-update.mjs',
    '../scripts/check-lifecycle.mjs',
    '../scripts/shot.mjs',
    '../scripts/icon.mjs',
  ]) {
    const script = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.match(script, /import\s+\{[^}]*\bmockKeychainArgs\b[^}]*\}\s+from\s+'\.\.\/src\/legacy\.mjs'/u, rel)
    assert.match(script, /\.\.\.(?:macArgs|mockKeychainArgs\(\))/u, rel)
  }
  const spawns = [...source.matchAll(/spawn\(packedApp,\s*\[([^\]]+)\]/gu)]
  assert.equal(spawns.length, 2)
  for (const [, args] of spawns) assert.match(args, /\.\.\.macArgs/u)
  assert.match(source, /app\.commandLine\.hasSwitch\('use-mock-keychain'\)/u)
  const lifecycleMain = readFileSync(new URL('./electron/lifecycle-main.mjs', import.meta.url), 'utf8')
  assert.match(lifecycleMain, /appendSwitch\('use-mock-keychain'\)/u)
  assert.match(lifecycleMain, /hasSwitch\('use-mock-keychain'\)/u)
})

function buildSyntheticMachOArm64(uuidHex = '4C4C44AF55553144A1E77E571B4F50E9') {
  const header = Buffer.alloc(32)
  header.writeUInt32BE(0xcffaedfe, 0) // MH_MAGIC_64 LE
  header.writeUInt32LE(0x0100000c, 4) // CPU_TYPE_ARM64
  header.writeUInt32LE(0x00000000, 8) // CPU_SUBTYPE_ALL
  header.writeUInt32LE(0x2, 12) // MH_EXECUTE
  header.writeUInt32LE(1, 16) // ncmds
  header.writeUInt32LE(24, 20) // sizeofcmds
  const cmd = Buffer.alloc(24)
  cmd.writeUInt32LE(LC_UUID, 0)
  cmd.writeUInt32LE(24, 4)
  Buffer.from(uuidHex, 'hex').copy(cmd, 8)
  return Buffer.concat([header, cmd, Buffer.from('CODE')])
}

test('verifyMacMachOUuids reuses collectMacAppExecutables and verifies main + all expected Helpers', async (t) => {
  assert.match(source, /collectMacAppExecutables\(/u)
  const fnSource = source.slice(
    source.indexOf('const EXPECTED_MAC_HELPER_SUFFIXES'),
    source.indexOf('\nconst root ='),
  )
  const verifyMacMachOUuids = runInNewContext(fnSource + '\nverifyMacMachOUuids', {
    APP_ID,
    basename,
    resolve,
    readFileSync,
    collectMacAppExecutables,
    deriveMachOUuid,
    formatUuid,
    readMachOUuids,
  })

  const work = mkdtempSync(join(tmpdir(), 'dsb-check-packed-uuid-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))

  const appPath = join(work, 'DS Bot.app')
  const mainExe = join(appPath, 'Contents', 'MacOS', 'DS Bot')
  const helperNames = ['DS Bot Helper', 'DS Bot Helper (GPU)', 'DS Bot Helper (Plugin)', 'DS Bot Helper (Renderer)']
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(mainExe, buildSyntheticMachOArm64())
  for (const name of helperNames) {
    const dir = join(appPath, 'Contents', 'Frameworks', `${name}.app`, 'Contents', 'MacOS')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), buildSyntheticMachOArm64())
  }

  // Fails when unpatched (stock Electron UUID on main/helpers).
  assert.throws(() => verifyMacMachOUuids(mainExe), /LC_UUID is/u)

  // Patch main + all Helpers via afterPack -> verification passes across all 5 executables.
  await afterPack({
    electronPlatformName: 'darwin',
    appOutDir: work,
    packager: { appInfo: { id: APP_ID, productFilename: 'DS Bot', version: '0.4.2' } },
  }, { info() {} })
  const verified = verifyMacMachOUuids(mainExe)
  assert.equal(verified.length, 5)

  // Fails if a Helper is reverted to an unpatched UUID even when main is valid.
  const gpuHelper = join(appPath, 'Contents', 'Frameworks', 'DS Bot Helper (GPU).app', 'Contents', 'MacOS', 'DS Bot Helper (GPU)')
  const savedGpu = readFileSync(gpuHelper)
  writeFileSync(gpuHelper, buildSyntheticMachOArm64())
  assert.throws(() => verifyMacMachOUuids(mainExe), /DS Bot Helper \(GPU\).*LC_UUID is/u)
  writeFileSync(gpuHelper, savedGpu)

  // Fails if an expected Helper bundle is missing.
  rmSync(join(appPath, 'Contents', 'Frameworks', 'DS Bot Helper (Renderer).app'), { recursive: true, force: true })
  assert.throws(() => verifyMacMachOUuids(mainExe), /missing expected macOS executables.*DS Bot Helper \(Renderer\)/u)
})

// #3130: a rule that only matches a lazily mounted view cannot be judged on the team first
// screen. It says so in a comment; the marker keeps that rule out of the browser check while
// ordinary comments in a rule body stay harmless.
test('frameRules keeps marked rules out of the page check and leaves ordinary comments alone', async (t) => {
  const fnSource = source.slice(
    source.indexOf('const FRAME_SKIP_MARKER'),
    source.indexOf('\nasync function chat(cdp)'),
  )
  const dir = mkdtempSync(join(tmpdir(), 'dsb-check-packed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'frame.css'), [
    '/* an ordinary comment above a rule */',
    '.plain, .also-plain { color: red; }',
    '.body-comment { /* an ordinary comment inside a body */ color: blue; }',
    '/* check-packed: skip-frame-check — needs another view */',
    '.lazy-only { color: green; }',
    'html:not([data-fullscreen]) .stripped::before { color: pink; }',
    'body { margin: 0; }',
  ].join('\n'))
  const frameRules = runInNewContext(fnSource + '\nframeRules', {
    readFileSync,
    join: (...parts) => join(dir, ...parts.slice(1)),
    root: dir,
  })
  const { rules, skipped } = frameRules('frame.css')
  // The values come from another realm, so compare them as plain data.
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(rules), [['.plain', '.also-plain'], ['.body-comment'], ['.stripped']], 'the comment inside a body does not skip the next rule')
  assert.deepEqual(plain(skipped), [['.lazy-only']], 'the marked rule is reported apart, not checked')
})

test('check-packed model-choice selector matches real DeepView ModelChoiceTail options and excludes setup/manage actions', async () => {
  assert.doesNotMatch(source, /\.bt-model-chip/, 'legacy pre-DeepView .bt-model-chip selector must not survive in check-packed.mjs')
  assert.match(source, /querySelector\('\.bt-model-choice \.bt-q-opt\[aria-label\]'\)/)
  assert.match(source, /querySelector\('\.bt-model-choice \.bt-q-opt\[aria-label\]:not\(:disabled\)'\)/)

  // Bundle ModelChoiceTail with app's single React instance so this contract test works both
  // locally and in standalone Desktop app profile CI (where ds-bot/node_modules is absent).
  const appDir = fileURLToPath(new URL('..', import.meta.url))
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../../ds-bot/src/client/model-menu.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [join(appDir, 'node_modules')],
    external: ['react', 'react-dom'],
  })
  const appRequire = createRequire(import.meta.url)
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: appRequire,
    window: { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: { addEventListener() {}, removeEventListener() {}, body: null },
    globalThis,
    URL,
    console,
    setTimeout,
    clearTimeout,
  })
  const { ModelChoiceTail } = mod.exports

  const renderDock = models => renderToStaticMarkup(h(ModelChoiceTail, {
    ctx: {
      sessionId: 'chief',
      actions: {
        updateBot: async () => {},
        openModels: () => {},
        canSignIn: () => true,
        signIn: () => {},
      },
      use: {
        roster: sel => sel({
          ready: true,
          defaultModel: 'mock/test-model',
          byId: { chief: { id: 'chief', name: 'Chief', sessionId: 'chief', model: '' } },
          models,
        }),
      },
    },
  }))

  const withModels = renderDock([
    { ref: 'mock/test-model', name: 'Test Model', provider: 'mock', providerName: 'Mock Provider', needsKey: false },
  ])
  assert.match(withModels, /<section[^>]*class="[^"]*\bbt-model-choice\b[^"]*"/)
  assert.match(withModels, /<button[^>]*class="[^"]*\bbt-q-opt\b[^"]*"[^>]*aria-label="Test Model · Mock Provider"/)
  const manageBtn = withModels.match(/<button[^>]*bt-model-manage-opt[^>]*>/)?.[0] ?? ''
  assert.notEqual(manageBtn, '', 'Manage models button is rendered')
  assert.doesNotMatch(manageBtn, /\baria-label=/, 'Manage models trailing row must not match the model-option selector')

  const setupOnly = renderDock([])
  assert.match(setupOnly, /<section[^>]*class="[^"]*\bbt-model-choice\b[^"]*"/)
  const setupBtns = setupOnly.match(/<button[^>]*class="[^"]*\bbt-q-opt\b[^"]*"[^>]*>/g) ?? []
  assert.ok(setupBtns.length > 0, 'setup choices render as .bt-q-opt buttons when catalog is empty')
  for (const btn of setupBtns) {
    assert.doesNotMatch(btn, /\baria-label=/, 'setup choice buttons must not match [aria-label] model selector')
  }
})

test('verifyPrimaryRuntimeSeal enforces immutable primary-runtime without -B or PYTHONDONTWRITEBYTECODE (#2352)', (t) => {
  assert.match(source, /verifyPrimaryRuntimeSeal\(packedApp/u)
  const fnSource = source.slice(
    source.indexOf('const PRIMARY_RUNTIME_SEAL_IMPORTS'),
    source.indexOf('\nfunction startMock()'),
  )
  const verifyPrimaryRuntimeSeal = runInNewContext(fnSource + '\nverifyPrimaryRuntimeSeal', {
    cpSync,
    existsSync,
    lstatSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    rmSync,
    dirname,
    isAbsolute,
    join,
    relative,
    resolve,
    tmpdir,
    spawnSync,
    process,
    console,
  })

  const work = mkdtempSync(join(tmpdir(), 'dsb-check-packed-pyc-'))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  const appPath = join(work, 'DS Bot.app')
  const mainExe = join(appPath, 'Contents', 'MacOS', 'DS Bot')
  const runtimeRoot = join(appPath, 'Contents', 'Resources', 'primary-runtime')
  const pyBin = join(runtimeRoot, 'dependencies', 'python', 'bin', 'python3')
  const pyMod = join(runtimeRoot, 'dependencies', 'python', 'lib', 'python3.12', 'sample.py')

  const plain = value => JSON.parse(JSON.stringify(value))

  // Fails loudly when primary-runtime python is absent unless allowMissing is explicitly requested.
  assert.throws(
    () => verifyPrimaryRuntimeSeal(mainExe, { platform: 'darwin', log() {} }),
    /primary-runtime seal check failed: missing /u,
  )
  assert.deepEqual(
    plain(verifyPrimaryRuntimeSeal(mainExe, { platform: 'darwin', allowMissing: true, log() {} })),
    { skipped: true, checkedEntries: 0, codesignVerified: false },
  )

  mkdirSync(dirname(mainExe), { recursive: true })
  writeFileSync(mainExe, '')
  mkdirSync(dirname(pyBin), { recursive: true })
  writeFileSync(pyBin, '')
  mkdirSync(dirname(pyMod), { recursive: true })
  writeFileSync(pyMod, 'x = 1\n')

  // Clean run: invokes python3 without -B, strips bytecode env vars, and runs codesign on darwin.
  const calls = []
  const passed = verifyPrimaryRuntimeSeal(mainExe, {
    platform: 'darwin',
    env: {
      PATH: '/usr/bin:/bin',
      PYTHONDONTWRITEBYTECODE: '1',
      pythondontwritebytecode: '1',
      PYTHONPYCACHEPREFIX: '/tmp/pycache',
      PYTHONHOME: '/tmp/bogus-python',
      PYTHONPATH: '/tmp/bogus-path',
    },
    cwd: work,
    log() {},
    spawnSyncImpl: (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return { status: 0, signal: null, stdout: '', stderr: '' }
    },
  })
  assert.equal(passed.skipped, false)
  assert.ok(passed.checkedEntries > 0)
  assert.equal(passed.codesignVerified, true)
  assert.equal(calls.length, 4)
  assert.notEqual(calls[0].cmd, pyBin, 'probe runs on a disposable copy, never directly inside the supplied bundle')
  assert.equal(
    calls[0].cmd.endsWith(join('primary-runtime', 'dependencies', 'python', 'bin', 'python3')),
    true,
    `expected disposable probe python path, got ${calls[0].cmd}`,
  )
  assert.deepEqual(
    plain(calls.slice(0, 3).map(call => call.args.slice(0, -2))),
    [['-I', '-c'], ['-I', '-O', '-c'], ['-I', '-OO', '-c']],
    'must test isolated mode across opt levels 0, 1 (-O), and 2 (-OO) without -B',
  )
  for (const pyCall of calls.slice(0, 3)) {
    assert.equal(pyCall.args.includes('-B'), false, 'must not pass -B so real runtime bytecode behavior is tested')
    assert.match(pyCall.args.at(-2), /\bjson\b.*\bcsv\b.*\bhashlib\b/u)
    assert.match(pyCall.args.at(-2), /sys\.prefix/u)
    assert.ok(pyCall.args.at(-1).endsWith('primary-runtime'))
    assert.equal('PYTHONDONTWRITEBYTECODE' in pyCall.opts.env, false)
    assert.equal('pythondontwritebytecode' in pyCall.opts.env, false)
    assert.equal('PYTHONPYCACHEPREFIX' in pyCall.opts.env, false)
    assert.equal('PYTHONHOME' in pyCall.opts.env, false)
    assert.equal('PYTHONPATH' in pyCall.opts.env, false)
    assert.equal(pyCall.opts.cwd, work)
  }
  assert.equal(calls[3].cmd, 'codesign')
  assert.deepEqual(plain(calls[3].args), ['--verify', '--deep', '--strict', appPath])

  // Fails when python creates a new .pyc inside primary-runtime, and leaves the supplied bundle untouched.
  const origCacheDir = join(dirname(pyMod), '__pycache__')
  const probeRootOf = cmd => resolve(cmd, '..', '..', '..', '..')
  assert.throws(
    () => verifyPrimaryRuntimeSeal(mainExe, {
      platform: 'darwin',
      cwd: work,
      log() {},
      spawnSyncImpl: (cmd) => {
        if (cmd !== 'codesign') {
          const probePyc = join(probeRootOf(cmd), 'dependencies', 'python', 'lib', 'python3.12', '__pycache__', 'sample.cpython-312.pyc')
          mkdirSync(dirname(probePyc), { recursive: true })
          writeFileSync(probePyc, 'pyc')
        }
        return { status: 0, signal: null, stdout: '', stderr: '' }
      },
    }),
    /primary-runtime mutated during bundled Python imports.*: added/u,
  )
  assert.equal(existsSync(origCacheDir), false, 'failed write-enabled probe must leave the original bundle untouched')

  // Fails when python modifies an existing file inside primary-runtime.
  assert.throws(
    () => verifyPrimaryRuntimeSeal(mainExe, {
      platform: 'darwin',
      cwd: work,
      log() {},
      spawnSyncImpl: (cmd) => {
        if (cmd !== 'codesign') {
          const probeMod = join(probeRootOf(cmd), 'dependencies', 'python', 'lib', 'python3.12', 'sample.py')
          writeFileSync(probeMod, 'x = 2\n')
        }
        return { status: 0, signal: null, stdout: '', stderr: '' }
      },
    }),
    /primary-runtime mutated during bundled Python imports.*: modified/u,
  )
  assert.equal(readFileSync(pyMod, 'utf8'), 'x = 1\n', 'original bundle file stays untouched after failed probe')

  // Fails when python deletes an existing file inside primary-runtime.
  assert.throws(
    () => verifyPrimaryRuntimeSeal(mainExe, {
      platform: 'darwin',
      cwd: work,
      log() {},
      spawnSyncImpl: (cmd) => {
        if (cmd !== 'codesign') {
          const probeMod = join(probeRootOf(cmd), 'dependencies', 'python', 'lib', 'python3.12', 'sample.py')
          rmSync(probeMod, { force: true })
        }
        return { status: 0, signal: null, stdout: '', stderr: '' }
      },
    }),
    /primary-runtime mutated during bundled Python imports.*: removed/u,
  )
  assert.equal(existsSync(pyMod), true, 'original bundle file is never deleted by failed probe')

  // Fails when codesign fails on darwin.
  assert.throws(
    () => verifyPrimaryRuntimeSeal(mainExe, {
      platform: 'darwin',
      cwd: work,
      log() {},
      spawnSyncImpl: (cmd) => (
        cmd === 'codesign'
          ? { status: 1, signal: null, stdout: '', stderr: 'a sealed resource is missing or invalid' }
          : { status: 0, signal: null, stdout: '', stderr: '' }
      ),
    }),
    /a sealed resource is missing or invalid/u,
  )

  // Skips codesign cleanly when the binary is absent (ENOENT).
  const noCodesign = verifyPrimaryRuntimeSeal(mainExe, {
    platform: 'darwin',
    cwd: work,
    log() {},
    spawnSyncImpl: (cmd) => (
      cmd === 'codesign'
        ? { status: null, signal: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), stdout: '', stderr: '' }
        : { status: 0, signal: null, stdout: '', stderr: '' }
    ),
  })
  assert.equal(noCodesign.codesignVerified, false)

  // Fails loudly when primary-runtime or bundled python is missing unless allowMissing is explicitly set.
  const emptyExe = join(work, 'Empty.app', 'Contents', 'MacOS', 'DS Bot')
  mkdirSync(dirname(emptyExe), { recursive: true })
  assert.throws(
    () => verifyPrimaryRuntimeSeal(emptyExe, { platform: 'darwin', cwd: work, log() {} }),
    /primary-runtime seal check failed: missing /u,
  )
  const skipped = verifyPrimaryRuntimeSeal(emptyExe, { platform: 'darwin', cwd: work, allowMissing: true, log() {} })
  assert.equal(skipped.skipped, true)

  // Rejects symlinked primary-runtime root before copying or spawning Python.
  const symApp = join(work, 'Sym.app', 'Contents', 'MacOS', 'DS Bot')
  const symRes = join(work, 'Sym.app', 'Contents', 'Resources')
  mkdirSync(dirname(symApp), { recursive: true })
  mkdirSync(symRes, { recursive: true })
  symlinkSync(runtimeRoot, join(symRes, 'primary-runtime'), process.platform === 'win32' ? 'junction' : 'dir')
  let spawnedOnSymlink = 0
  assert.throws(
    () => verifyPrimaryRuntimeSeal(symApp, {
      platform: 'darwin',
      cwd: work,
      log() {},
      spawnSyncImpl: () => { spawnedOnSymlink += 1; return { status: 0, signal: null, stdout: '', stderr: '' } },
    }),
    /runtime root must not be a symlink/u,
  )
  assert.equal(spawnedOnSymlink, 0, 'must never spawn Python against a symlinked runtime root')
})

test('verifyPrimaryRuntimeSeal runs real macOS codesign --verify --deep --strict on a signed bundle (#2352)', { skip: process.platform !== 'darwin' }, (t) => {
  const fnSource = source.slice(
    source.indexOf('const PRIMARY_RUNTIME_SEAL_IMPORTS'),
    source.indexOf('\nfunction startMock()'),
  )
  const verifyPrimaryRuntimeSeal = runInNewContext(fnSource + '\nverifyPrimaryRuntimeSeal', {
    cpSync,
    existsSync,
    lstatSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    rmSync,
    dirname,
    isAbsolute,
    join,
    relative,
    resolve,
    tmpdir,
    spawnSync,
    process,
    console,
  })
  const work = mkdtempSync(join(tmpdir(), 'dsb-check-packed-real-cs-'))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  const appPath = join(work, 'SealTest.app')
  const mainExe = join(appPath, 'Contents', 'MacOS', 'SealTest')
  const pyBin = join(appPath, 'Contents', 'Resources', 'primary-runtime', 'dependencies', 'python', 'bin', 'python3')
  mkdirSync(dirname(mainExe), { recursive: true })
  copyFileSync('/usr/bin/true', mainExe)
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '<key>CFBundleExecutable</key><string>SealTest</string>',
    '<key>CFBundleIdentifier</key><string>com.example.sealtest</string>',
    '<key>CFBundlePackageType</key><string>APPL</string>',
    '</dict></plist>',
  ].join('\n'))
  mkdirSync(dirname(pyBin), { recursive: true })
  copyFileSync('/usr/bin/true', pyBin)

  const sign = spawnSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { encoding: 'utf8' })
  assert.equal(sign.status, 0, sign.stderr)

  // Real binary executes with exit 0 and writes nothing -> both snapshot and real codesign pass.
  const ok = verifyPrimaryRuntimeSeal(mainExe, { platform: 'darwin', cwd: work, log() {} })
  assert.equal(ok.skipped, false)
  assert.equal(ok.codesignVerified, true)

  // Tampering with primary-runtime after signing breaks real codesign --verify --deep --strict.
  writeFileSync(join(appPath, 'Contents', 'Resources', 'primary-runtime', 'leaked.pyc'), 'pyc')
  assert.throws(
    () => verifyPrimaryRuntimeSeal(mainExe, { platform: 'darwin', cwd: work, log() {} }),
    /a sealed resource is missing or invalid/u,
  )
})

test('real python3 compileall -o 0 -o 1 -o 2 --invalidation-mode=checked-hash prevents writes across -I / -I -O / -I -OO even after mtime change (#2352)', (t) => {
  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' })
  if (probe.error || probe.status !== 0) {
    t.skip('host python3 unavailable')
    return
  }
  const work = mkdtempSync(join(tmpdir(), 'dsb-real-py-seal-'))
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }))

  const pkgDir = join(work, 'pkg')
  mkdirSync(pkgDir, { recursive: true })
  const modFile = join(pkgDir, 'seal_demo.py')
  writeFileSync(modFile, 'def answer():\n    """doc"""\n    assert True\n    return 42\n')

  // 1. Precompile opt levels 0, 1, 2 with PEP 552 checked-hash invalidation.
  const compiled = spawnSync(
    'python3',
    ['-I', '-B', '-m', 'compileall', '-q', '-f', '-o', '0', '-o', '1', '-o', '2', '--invalidation-mode=checked-hash', '-s', work, pkgDir],
    { encoding: 'utf8' },
  )
  assert.equal(compiled.status, 0, compiled.stderr)

  // 2. Shift source mtime forward (simulating copy/archive extraction without preserving mtime).
  const future = new Date(Date.now() + 60_000)
  utimesSync(modFile, future, future)

  const snapshot = (dir) => {
    const out = new Map()
    const walk = (cur) => {
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        const full = join(cur, entry.name)
        const stat = lstatSync(full)
        out.set(relative(dir, full), `${stat.size}:${Math.trunc(stat.mtimeMs)}`)
        if (entry.isDirectory()) walk(full)
      }
    }
    walk(dir)
    return out
  }
  const before = snapshot(pkgDir)

  // 3. Import across -I, -I -O, and -I -OO WITHOUT -B and without PYTHONDONTWRITEBYTECODE.
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(?:PYTHONDONTWRITEBYTECODE|PYTHONPYCACHEPREFIX|PYTHONHOME|PYTHONPATH)$/iu.test(k)),
  )
  for (const flags of [['-I'], ['-I', '-O'], ['-I', '-OO']]) {
    const run = spawnSync(
      'python3',
      [...flags, '-c', `import sys; sys.path.insert(0, ${JSON.stringify(pkgDir)}); import seal_demo; assert seal_demo.answer() == 42`],
      { env: cleanEnv, encoding: 'utf8' },
    )
    assert.equal(run.status, 0, `${flags.join(' ')} failed: ${run.stderr}`)
  }
  assert.deepEqual(snapshot(pkgDir), before, 'checked-hash opt=0,1,2 .pyc prevents any writes across -I / -I -O / -I -OO after mtime drift')

  // 4. Verify -I ignores user-site packages (shadowing protection).
  const userBase = join(work, 'userbase')
  const userSiteOut = spawnSync('python3', ['-c', 'import site; print(site.getusersitepackages())'], {
    env: { ...cleanEnv, PYTHONUSERBASE: userBase },
    encoding: 'utf8',
  })
  if (userSiteOut.status === 0 && userSiteOut.stdout.trim()) {
    const userSite = userSiteOut.stdout.trim()
    mkdirSync(userSite, { recursive: true })
    writeFileSync(join(userSite, 'shadow_user_only_pkg.py'), 'VALUE = 1\n')
    const isolated = spawnSync('python3', ['-I', '-c', 'import shadow_user_only_pkg'], {
      env: { ...cleanEnv, PYTHONUSERBASE: userBase },
      encoding: 'utf8',
    })
    assert.notEqual(isolated.status, 0, '-I must ignore host user-site packages')
  }

  // 5. Verify the sys.prefix containment guard raises RuntimeError (not stripped by -O / -OO).
  const prefixGuard = [
    'import os, sys',
    'expected_root = os.path.realpath(sys.argv[1])',
    'actual_prefix = os.path.realpath(sys.prefix)',
    'if not (actual_prefix == expected_root or actual_prefix.startswith(expected_root + os.sep)):',
    '  raise RuntimeError(f"unexpected sys.prefix={actual_prefix} outside {expected_root}")',
  ].join('\n')
  const unrelatedRoot = join(work, 'unrelated-prefix-root')
  mkdirSync(unrelatedRoot, { recursive: true })
  for (const flags of [['-I'], ['-I', '-O'], ['-I', '-OO']]) {
    const mismatch = spawnSync('python3', [...flags, '-c', prefixGuard, unrelatedRoot], {
      env: cleanEnv,
      encoding: 'utf8',
    })
    assert.notEqual(mismatch.status, 0, `${flags.join(' ')} must fail when sys.prefix is outside expected_root`)
    assert.match(mismatch.stderr, /unexpected sys\.prefix=/u)
  }
})

test('freePorts holds probe sockets simultaneously so debug ports never self-collide and cleans up on error', async () => {
  assert.match(source, /\[port,\s*mainPort\]\s*=\s*await\s+freePorts\(2\)/u)
  const portHelpersSource = source.slice(
    source.indexOf('async function freePorts('),
    source.indexOf('\n// The Host goes on'),
  )
  const { freePorts, createBindFailureWatcher, appPage } = runInNewContext(
    `${portHelpersSource}\n({ freePorts, createBindFailureWatcher, appPage })`,
    { createServer, fetch: async () => { throw new Error('unused') }, sleep, Date },
  )

  const ports = await freePorts(4)
  assert.equal(ports.length, 4)
  assert.equal(new Set(ports).size, 4, 'all allocated ports must be strictly distinct')
  for (const p of ports) {
    assert.ok(Number.isInteger(p) && p > 0 && p <= 65535, `valid port: ${String(p)}`)
    // Verify each probe server was closed before freePorts resolved.
    const probe = createServer()
    await new Promise((done, reject) => {
      probe.once('error', reject)
      probe.listen(p, '127.0.0.1', done)
    })
    await new Promise((done, reject) => { probe.close(err => err ? reject(err) : done()) })
  }

  // If a subsequent probe fails to bind, already-bound sockets are still closed in finally.
  let closedFirst = false
  let calls = 0
  const failingHelpers = runInNewContext(
    `${portHelpersSource}\n({ freePorts })`,
    {
      createServer() {
        calls += 1
        if (calls === 1) {
          return {
            once() {},
            listen(_port, _host, done) { done() },
            address() { return { port: 41001 } },
            close(cb) { closedFirst = true; cb() },
          }
        }
        return {
          once(ev, fn) { if (ev === 'error') this._onErr = fn },
          listen() { this._onErr(new Error('synthetic listen failure')) },
          address() { return null },
          close(cb) { cb() },
        }
      },
      fetch: async () => { throw new Error('unused') },
      sleep,
      Date,
    },
  )
  await assert.rejects(() => failingHelpers.freePorts(2), /synthetic listen failure/u)
  assert.equal(closedFirst, true, 'first probe server must be closed when a later listen fails')

  // Bind-failure watcher detects both Chromium DevTools and Node inspector EADDRINUSE across chunk splits.
  const cdpWatcher = createBindFailureWatcher()
  cdpWatcher.push('[3013:1219/190749:ERROR:net/socket/socket_posix.cc:175] bind() failed: Address already in use (98)\n')
  assert.equal(cdpWatcher.matched(), null)
  cdpWatcher.push('Cannot start http server ')
  assert.equal(cdpWatcher.matched(), null)
  cdpWatcher.push('for devtools.\n')
  assert.equal(await cdpWatcher.promise, 'Cannot start http server for devtools.')

  const inspectWatcher = createBindFailureWatcher()
  inspectWatcher.push('Starting inspector on 127.0.0.1:42481 ')
  inspectWatcher.push('failed: address already in use\n')
  assert.equal(await inspectWatcher.promise, 'Starting inspector on 127.0.0.1:42481 failed: address already in use')

  const quietWatcher = createBindFailureWatcher()
  quietWatcher.push('Debugger listening on ws://127.0.0.1:42481/abc\nDS Bot: start window shown\n')
  assert.equal(quietWatcher.matched(), null)

  // appPage aborts immediately when signal fires instead of waiting out the 120s deadline.
  const abortController = new AbortController()
  const startedAt = Date.now()
  setTimeout(() => abortController.abort(new Error('debug port bind failed')), 30)
  await assert.rejects(
    () => appPage(1, Date.now() + 120_000, false, abortController.signal),
    /debug port bind failed/u,
  )
  assert.ok(Date.now() - startedAt < 5000, 'appPage must abort immediately rather than polling until deadline')
})

test('appPage requires non-empty webSocketDebuggerUrl and classifies already-attached foreign main inspectors as retryable collisions', async () => {
  const portHelpersSource = source.slice(
    source.indexOf('async function freePorts('),
    source.indexOf('\n// The Host goes on'),
  )
  const collisionSource = source.slice(
    source.indexOf('function createCollisionError('),
    source.indexOf('\nfunction originOf('),
  )
  const makeAppPage = (fetchImpl) => runInNewContext(
    `${portHelpersSource}\n${collisionSource}\n({ appPage, classifyEarlyMainAttachError })`,
    { createServer, fetch: fetchImpl, sleep: async () => {}, Date, setTimeout, clearTimeout },
  )

  // 1. Foreign already-attached Node inspector omits webSocketDebuggerUrl -> immediate retryable collision.
  const missingWsStart = Date.now()
  const { appPage: missingWsPage } = makeAppPage(async () => ({
    json: async () => [{ type: 'node', id: 'foreign-1', title: 'other process' }],
  }))
  await assert.rejects(
    () => missingWsPage(42481, Date.now() + 120_000, true),
    err => err?.retryableCollision === true && /already attached/u.test(err.message),
  )
  assert.ok(Date.now() - missingWsStart < 1000, 'missing main webSocketDebuggerUrl must fail immediately without polling until deadline')

  // 2. Whitespace-only webSocketDebuggerUrl on main target is also treated as a retryable collision.
  const { appPage: blankWsPage } = makeAppPage(async () => ({
    json: async () => [{ type: 'node', webSocketDebuggerUrl: '   ' }],
  }))
  await assert.rejects(
    () => blankWsPage(42482, Date.now() + 120_000, true),
    err => err?.retryableCollision === true && /already attached/u.test(err.message),
  )

  // 3. Healthy main target with non-empty webSocketDebuggerUrl is returned even if another node target lacks it.
  const { appPage: validMainPage } = makeAppPage(async () => ({
    json: async () => [
      { type: 'node', id: 'busy' },
      { type: 'node', id: 'ours', webSocketDebuggerUrl: 'ws://127.0.0.1:42483/abc' },
    ],
  }))
  const mainTarget = await validMainPage(42483, Date.now() + 5_000, true)
  assert.equal(mainTarget.webSocketDebuggerUrl, 'ws://127.0.0.1:42483/abc')

  // 4. Renderer target lookup ignores non-array JSON and page targets without webSocketDebuggerUrl.
  let polls = 0
  const { appPage: rendererPage } = makeAppPage(async () => {
    polls += 1
    if (polls === 1) return { json: async () => ({ error: 'not-a-list' }) }
    if (polls === 2) return { json: async () => [{ type: 'page', url: 'http://127.0.0.1:45555/' }] }
    return {
      json: async () => [
        { type: 'page', url: 'http://127.0.0.1:45555/', webSocketDebuggerUrl: '' },
        { type: 'page', url: 'http://127.0.0.1:45555/app', webSocketDebuggerUrl: 'ws://127.0.0.1:42484/devtools/page/1' },
      ],
    }
  })
  const pageTarget = await rendererPage(42484, Date.now() + 5_000, false)
  assert.equal(polls, 3)
  assert.equal(pageTarget.webSocketDebuggerUrl, 'ws://127.0.0.1:42484/devtools/page/1')

  // 5. classifyEarlyMainAttachError waits briefly for late stderr bind failures and distinguishes crashes from live foreign endpoints.
  const { classifyEarlyMainAttachError } = makeAppPage(async () => { throw new Error('unused') })

  let lateBind = null
  let resolveBind
  const lateBindPromise = new Promise((done) => { resolveBind = done })
  setTimeout(() => {
    lateBind = 'Starting inspector on 127.0.0.1:42481 failed: address already in use'
    resolveBind(lateBind)
  }, 15)
  const lateClassified = await classifyEarlyMainAttachError({
    error: { type: 'error' },
    getBindFailure: () => lateBind,
    bindFailurePromise: lateBindPromise,
    closedPromise: new Promise(() => {}),
    isChildAlive: () => true,
    isChildClosed: () => false,
    graceMs: 500,
  })
  assert.equal(lateClassified.retryableCollision, true)
  assert.match(lateClassified.message, /Starting inspector on 127\.0\.0\.1:42481 failed: address already in use/u)

  const crashError = new Error('socket closed on crash')
  const crashClassified = await classifyEarlyMainAttachError({
    error: crashError,
    getBindFailure: () => null,
    bindFailurePromise: new Promise(() => {}),
    closedPromise: Promise.resolve({ code: 1, signal: null }),
    isChildAlive: () => false,
    isChildClosed: () => true,
    graceMs: 500,
  })
  assert.equal(crashClassified, crashError)

  const liveForeignClassified = await classifyEarlyMainAttachError({
    error: { type: 'error', message: 'unexpected ws rejection' },
    getBindFailure: () => null,
    bindFailurePromise: new Promise(() => {}),
    closedPromise: new Promise(() => {}),
    isChildAlive: () => true,
    isChildClosed: () => false,
    graceMs: 20,
  })
  assert.equal(liveForeignClassified.retryableCollision, true)
  assert.match(liveForeignClassified.message, /unexpected ws rejection/u)

  // Source contract: early main.opened / evaluateInspectorPid errors route through classifyEarlyMainAttachError.
  assert.match(source, /classifyEarlyMainAttachError\(/u)
})

test('verifyEndpointOwnership rejects foreign inspector PID, foreign/missing host-port, unmatched windows, and late stderr bind failures', async (t) => {
  const ownershipSource = source.slice(
    source.indexOf('function devtools('),
    source.indexOf('\n// material.css and macos.css'),
  )
  const loadHelpers = (overrides = {}) => runInNewContext(
    `${ownershipSource}\n({ devtools, createCollisionError, originOf, readHostPortFile, evaluateInspectorPid, readMainWindowUrls, verifyEndpointOwnership })`,
    {
      WebSocket: class UnusedWebSocket {},
      URL,
      readFileSync,
      sleep,
      Date,
      setTimeout,
      clearTimeout,
      ...overrides,
    },
  )
  const { evaluateInspectorPid, readMainWindowUrls, verifyEndpointOwnership } = loadHelpers()

  const dir = mkdtempSync(join(tmpdir(), 'dsb-check-packed-owner-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const hostPortFile = join(dir, 'host-port.json')

  // evaluateInspectorPid & readMainWindowUrls unpack inspector responses and surface exceptions.
  assert.equal(await evaluateInspectorPid({ call: async () => ({ result: { value: 4242 } }) }), 4242)
  await assert.rejects(
    () => evaluateInspectorPid({ call: async () => ({ exceptionDetails: { text: 'boom' } }) }),
    /boom/u,
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(await readMainWindowUrls({ call: async () => ({ result: { value: ['http://127.0.0.1:45555/'] } }) }))),
    ['http://127.0.0.1:45555/'],
  )

  // 1. Foreign main inspector PID -> retryable collision without touching windows.
  let readWindowsCalled = false
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:45555/',
      hostPortFile,
      readPid: async () => 2002,
      readWindowUrls: async () => { readWindowsCalled = true; return [] },
      getBindFailure: () => null,
    }),
    err => err?.retryableCollision === true && /pid mismatch/u.test(err.message),
  )
  assert.equal(readWindowsCalled, false)

  // 2. Renderer target appeared before this attempt wrote host-port.json -> retryable collision.
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:45555/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['http://127.0.0.1:45555/'],
      getBindFailure: () => null,
    }),
    err => err?.retryableCollision === true && /before this attempt wrote host-port\.json/u.test(err.message),
  )

  // 3. host-port.json port does not match renderer target origin -> retryable collision.
  writeFileSync(hostPortFile, JSON.stringify({ port: 46666 }) + '\n')
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:45555/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['http://127.0.0.1:46666/'],
      getBindFailure: () => null,
    }),
    err => err?.retryableCollision === true && /origin mismatch/u.test(err.message),
  )

  // 4. Main BrowserWindow URLs never match expectedOrigin -> retryable collision after brief poll.
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:46666/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['file:///start.html'],
      getBindFailure: () => null,
      windowMatchTimeoutMs: 60,
      pollIntervalMs: 15,
    }),
    err => err?.retryableCollision === true && /did not match renderer origin/u.test(err.message),
  )

  // 5. Late stderr bind failure arriving mid-verification rejects as retryable collision.
  let bindFailure = null
  let windowPolls = 0
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:46666/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => {
        windowPolls += 1
        if (windowPolls === 1) bindFailure = 'Cannot start http server for devtools.'
        return ['http://127.0.0.1:46666/']
      },
      getBindFailure: () => bindFailure,
    }),
    err => err?.retryableCollision === true && /Cannot start http server for devtools\./u.test(err.message),
  )

  // 6. Invalid child pid fails without being misclassified as a retryable port collision.
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: undefined,
      pageUrl: 'http://127.0.0.1:46666/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['http://127.0.0.1:46666/'],
      getBindFailure: () => null,
    }),
    err => err?.retryableCollision !== true && /invalid child pid/u.test(err.message),
  )

  // 7. Signal abort interrupts slow window polling immediately instead of waiting out the timeout.
  const verifyAbort = new AbortController()
  setTimeout(() => verifyAbort.abort(new Error('late bind failure abort')), 25)
  const abortStart = Date.now()
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:46666/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['file:///start.html'],
      getBindFailure: () => null,
      signal: verifyAbort.signal,
      windowMatchTimeoutMs: 5_000,
      pollIntervalMs: 500,
    }),
    /late bind failure abort/u,
  )
  assert.ok(Date.now() - abortStart < 1000, 'verifyEndpointOwnership must abort immediately when signal fires')

  // 8. Healthy attempt: PID matches, host-port matches, and BrowserWindow commits on second poll.
  let commitChecks = 0
  await verifyEndpointOwnership({
    expectedPid: 1001,
    pageUrl: 'http://127.0.0.1:46666/team?token=abc',
    hostPortFile,
    readPid: async () => 1001,
    readWindowUrls: async () => {
      commitChecks += 1
      return commitChecks === 1 ? ['file:///start.html'] : ['file:///start.html', 'http://127.0.0.1:46666/']
    },
    getBindFailure: () => null,
    windowMatchTimeoutMs: 500,
    pollIntervalMs: 10,
  })
  assert.equal(commitChecks, 2)

  // Source contract: stderr bind-failure watcher is never gated off on `!attached`, and final
  // bind-failure check runs right before accepting the attempt and breaking out of retries.
  assert.doesNotMatch(source, /if\s*\(\s*!attached\s*\)\s*bindWatcher\.push/u)
  assert.match(source, /app\.stderr\.on\('data'[\s\S]*?bindWatcher\.push\(chunk\.toString\('utf8'\)\)/u)
  const finalCheckIdx = source.indexOf('const finalBindFailure = retryReason ?? bindWatcher.matched()')
  const assignProblemsIdx = source.indexOf('problems = attemptProblems')
  assert.ok(finalCheckIdx > 0 && assignProblemsIdx > finalCheckIdx)
})

test('devtools close removes message listener, rejects pending calls, and keeps attempt problems isolated', async () => {
  const devtoolsSource = source.slice(
    source.indexOf('function devtools('),
    source.indexOf('\nfunction createCollisionError('),
  )
  const createdSockets = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.removed = []
      this.closed = false
      this.sent = []
      createdSockets.push(this)
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    removeEventListener(type, fn) {
      this.removed.push([type, fn])
      const list = this.listeners.get(type) ?? []
      this.listeners.set(type, list.filter(item => item !== fn))
    }
    send(payload) {
      this.sent.push(payload)
    }
    close() {
      this.closed = true
    }
    emit(type, event) {
      for (const fn of (this.listeners.get(type) ?? []).slice()) fn(event)
    }
  }
  const devtools = runInNewContext(`${devtoolsSource}\ndevtools`, {
    WebSocket: FakeWebSocket,
    setTimeout,
    clearTimeout,
  })

  const attempt1Problems = []
  const client1 = devtools('ws://127.0.0.1:41001/page', attempt1Problems)
  const socket1 = createdSockets[0]
  const registeredMessageListener = socket1.listeners.get('message')?.[0]
  assert.equal(typeof registeredMessageListener, 'function')

  socket1.emit('open', {})
  await client1.opened
  socket1.emit('message', {
    data: JSON.stringify({
      method: 'Runtime.consoleAPICalled',
      params: { type: 'error', args: [{ value: 'attempt-1 error' }] },
    }),
  })
  assert.deepEqual(attempt1Problems, ['console.error: attempt-1 error'])

  const pendingCall = client1.call('Runtime.evaluate', { expression: '1' })
  client1.close()
  assert.equal(socket1.closed, true)
  assert.equal(socket1.removed.some(([type, fn]) => type === 'message' && fn === registeredMessageListener), true)
  assert.equal(socket1.listeners.get('message')?.length ?? 0, 0)
  await assert.rejects(() => pendingCall, /devtools socket closed/u)
  await assert.rejects(() => client1.call('Runtime.evaluate', { expression: '2' }), /devtools socket closed/u)

  // Even if a queued closing-handshake frame still invokes the original listener directly,
  // closed state prevents mutating diagnostics, and attempt 2 uses its own fresh array.
  registeredMessageListener({
    data: JSON.stringify({
      method: 'Log.entryAdded',
      params: { entry: { level: 'error', text: 'late frame after close' } },
    }),
  })
  assert.deepEqual(attempt1Problems, ['console.error: attempt-1 error'])

  const attempt2Problems = []
  const client2 = devtools('ws://127.0.0.1:41002/page', attempt2Problems)
  createdSockets[1].emit('open', {})
  await client2.opened
  assert.deepEqual(attempt2Problems, [])
  client2.close()

  // Source contract: retry loop uses per-attempt array instead of mutating a shared array.
  assert.doesNotMatch(source, /problems\.length\s*=\s*0/u)
  assert.match(source, /const attemptProblems = \[\]/u)
})

test('stopChild signals the POSIX process group first with ESRCH fallback, preserves Windows taskkill, and spawns app detached on non-Windows', () => {
  const stopSource = source.slice(
    source.indexOf('function stopChild('),
    source.indexOf('\nfunction stopChildren()'),
  )
  const loadStop = ({ platform, killImpl, spawnSyncImpl }) => runInNewContext(
    `${stopSource}\n({ stopChild, isProcessGroupAlive })`,
    {
      process: { platform, kill: killImpl },
      spawnSync: spawnSyncImpl,
    },
  )

  // POSIX: signals process group (-pid) first and skips child.kill when group signal succeeds.
  const posixGroupCalls = []
  const childKills = []
  const posix = loadStop({
    platform: 'linux',
    killImpl: (pid, sig) => { posixGroupCalls.push([pid, sig]) },
    spawnSyncImpl: () => { throw new Error('taskkill must not run on POSIX') },
  })
  posix.stopChild({ pid: 4242, exitCode: null, signalCode: null, kill: sig => childKills.push(sig) })
  assert.deepEqual(posixGroupCalls, [[-4242, 'SIGTERM']])
  assert.deepEqual(childKills, [])

  // POSIX SIGKILL fallback passes SIGKILL to the whole process group.
  posix.stopChild({ pid: 4242, exitCode: null, signalCode: null, kill: sig => childKills.push(sig) }, 'SIGKILL')
  assert.deepEqual(posixGroupCalls, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']])
  assert.deepEqual(childKills, [])

  // POSIX ESRCH fallback (e.g. non-detached child like mock) falls back to child.kill(signal).
  const fallbackKills = []
  const posixFallback = loadStop({
    platform: 'darwin',
    killImpl: () => { const err = new Error('no such process'); err.code = 'ESRCH'; throw err },
    spawnSyncImpl: () => { throw new Error('taskkill must not run on POSIX') },
  })
  posixFallback.stopChild({ pid: 5151, exitCode: null, signalCode: null, kill: sig => fallbackKills.push(sig) })
  assert.deepEqual(fallbackKills, ['SIGTERM'])
  assert.equal(posixFallback.isProcessGroupAlive(5151), false)

  // Already-exited child is a no-op (prevents signaling stale PIDs).
  let touched = false
  const posixNoop = loadStop({
    platform: 'linux',
    killImpl: () => { touched = true },
    spawnSyncImpl: () => { touched = true },
  })
  posixNoop.stopChild({ pid: 6161, exitCode: 0, signalCode: null, kill: () => { touched = true } })
  posixNoop.stopChild({ pid: 6162, exitCode: null, signalCode: 'SIGTERM', kill: () => { touched = true } })
  assert.equal(touched, false)

  // isProcessGroupAlive reports true when kill(-pid, 0) succeeds or returns EPERM.
  assert.equal(posix.isProcessGroupAlive(4242), true)
  const posixEperm = loadStop({
    platform: 'linux',
    killImpl: () => { const err = new Error('operation not permitted'); err.code = 'EPERM'; throw err },
    spawnSyncImpl: () => {},
  })
  assert.equal(posixEperm.isProcessGroupAlive(4242), true)

  // Windows preserves taskkill /T /F tree kill and skips POSIX process.kill.
  const winCalls = []
  const win = loadStop({
    platform: 'win32',
    killImpl: () => { throw new Error('process.kill must not run on win32') },
    spawnSyncImpl: (cmd, args, opts) => { winCalls.push([cmd, args, opts]) },
  })
  win.stopChild({ pid: 7272, exitCode: null, signalCode: null, kill: () => {} })
  assert.deepEqual(JSON.parse(JSON.stringify(winCalls)), [['taskkill', ['/pid', '7272', '/T', '/F'], { stdio: 'ignore' }]])
  assert.equal(win.isProcessGroupAlive(7272), false)

  // Source contract: both packedApp spawns pass detached on non-Windows and retry uses stopChild(..., 'SIGKILL').
  const detachedMatches = [...source.matchAll(/detached:\s*process\.platform\s*!==\s*'win32'/gu)]
  assert.equal(detachedMatches.length, 2)
  assert.match(source, /stopChild\(app,\s*'SIGKILL'\)/u)
  assert.doesNotMatch(source, /app\.kill\('SIGKILL'\)/u)
})

test('stopChildren and drainDetachedGroups clean up surviving POSIX process groups even after app exits', async () => {
  const stopAllSource = source.slice(
    source.indexOf('function stopChild('),
    source.indexOf('\n// An app that hangs'),
  )
  const loadCleanup = ({ platform, killImpl, spawnSyncImpl, children = [], detached = [], sleepImpl = async () => {}, dateImpl = Date }) => {
    const detachedChildren = new Set(detached)
    return runInNewContext(
      `${stopAllSource}\n({ stopChildren, drainProcessGroup, drainDetachedGroups })`,
      {
        process: { platform, kill: killImpl },
        spawnSync: spawnSyncImpl,
        children,
        detachedChildren,
        sleep: sleepImpl,
        Date: dateImpl,
      },
    )
  }

  // 1. POSIX: exited detached app with surviving helper process group still gets SIGTERM.
  const exitedDetachedAlive = { pid: 8101, exitCode: 1, signalCode: null, kill() {} }
  const exitedDetachedDead = { pid: 8102, exitCode: 0, signalCode: null, kill() {} }
  const exitedNonDetached = { pid: 8103, exitCode: 0, signalCode: null, kill() {} }
  const runningDetached = { pid: 8104, exitCode: null, signalCode: null, kill() {} }
  const liveGroups = new Set([8101, 8104])
  const signals = []
  const posixCleanup = loadCleanup({
    platform: 'linux',
    children: [exitedDetachedAlive, exitedDetachedDead, exitedNonDetached, runningDetached],
    detached: [exitedDetachedAlive, exitedDetachedDead, runningDetached],
    killImpl: (pid, sig) => {
      signals.push([pid, sig])
      if (sig === 0 && !liveGroups.has(-pid)) {
        const err = new Error('no such process')
        err.code = 'ESRCH'
        throw err
      }
    },
    spawnSyncImpl: () => { throw new Error('taskkill must not run on POSIX') },
  })
  posixCleanup.stopChildren()
  assert.deepEqual(signals, [
    [-8101, 0],
    [-8101, 'SIGTERM'],
    [-8102, 0],
    [-8104, 'SIGTERM'],
  ])

  // 2. drainDetachedGroups escalates surviving process groups from SIGTERM to SIGKILL.
  let probeCount = 0
  let now = 0
  const drainSignals = []
  const posixDrain = loadCleanup({
    platform: 'darwin',
    detached: [exitedDetachedAlive],
    killImpl: (pid, sig) => {
      drainSignals.push([pid, sig])
      if (sig === 0) {
        probeCount += 1
        if (probeCount > 4) {
          const err = new Error('no such process')
          err.code = 'ESRCH'
          throw err
        }
      }
    },
    spawnSyncImpl: () => { throw new Error('taskkill must not run on POSIX') },
    sleepImpl: async (ms) => { now += ms },
    dateImpl: { now: () => now },
  })
  await posixDrain.drainDetachedGroups(200, 100)
  assert.ok(drainSignals.some(([pid, sig]) => pid === -8101 && sig === 'SIGTERM'))
  assert.ok(drainSignals.some(([pid, sig]) => pid === -8101 && sig === 'SIGKILL'))

  // 3. Windows skips POSIX process-group cleanup for exited children.
  let winTouched = false
  const winCleanup = loadCleanup({
    platform: 'win32',
    children: [exitedDetachedAlive],
    detached: [exitedDetachedAlive],
    killImpl: () => { winTouched = true },
    spawnSyncImpl: () => { winTouched = true },
  })
  winCleanup.stopChildren()
  await winCleanup.drainDetachedGroups()
  assert.equal(winTouched, false)

  // Source contract: both detached app spawns are tracked and drained before rmSync(work).
  assert.match(source, /detachedChildren\.add\(app\)/u)
  assert.match(source, /detachedChildren\.add\(second\)/u)
  const drainCallIdx = source.indexOf('await drainDetachedGroups()')
  const rmWorkIdx = source.lastIndexOf('rmSync(work,')
  assert.ok(drainCallIdx > 0 && rmWorkIdx > drainCallIdx)
})

test('installSignalCleanup stops detached groups, drains, cleans up, ignores duplicate signals, and removes listeners', async () => {
  const signalSource = source.slice(
    source.indexOf('const SIGNAL_EXIT_CODES ='),
    source.indexOf('\n// An app that hangs'),
  )
  const { installSignalCleanup } = runInNewContext(
    `${signalSource}\n({ installSignalCleanup })`,
    {
      process: { platform: 'linux', exit() {} },
      stopChildren() {},
      drainDetachedGroups: async () => {},
      rmSync() {},
      work: '/tmp/unused',
      console: { error() {} },
    },
  )

  const makeTarget = (platform = 'linux') => {
    const handlers = new Map()
    return {
      platform,
      handlers,
      on(event, fn) {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
      },
      off(event, fn) {
        const list = handlers.get(event) ?? []
        const next = list.filter(item => item !== fn)
        if (next.length > 0) handlers.set(event, next)
        else handlers.delete(event)
      },
      emit(event) {
        for (const fn of (handlers.get(event) ?? []).slice()) fn()
      },
    }
  }

  // 1. SIGINT runs stop synchronously, waits for drain, cleans up work dir, removes listeners, exits 130, and ignores duplicate SIGTERM.
  const target1 = makeTarget('darwin')
  const order = []
  let exitCode = null
  let resolveDrain
  let finishPromise
  const drainFinished = new Promise((done) => { finishPromise = done })
  installSignalCleanup({
    target: target1,
    stop: () => { order.push('stop') },
    drain: () => new Promise((done) => {
      order.push('drain:start')
      resolveDrain = () => { order.push('drain:end'); done() }
    }),
    cleanupWork: () => { order.push('cleanupWork') },
    exit: (code) => { order.push(`exit:${String(code)}`); exitCode = code; finishPromise() },
    log: () => {},
  })
  assert.deepEqual([...target1.handlers.keys()].sort(), ['SIGHUP', 'SIGINT', 'SIGTERM'])
  target1.emit('SIGINT')
  assert.deepEqual(order, ['stop'], 'stop() must run synchronously inside the signal handler')
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(order, ['stop', 'drain:start'])
  // Duplicate signal while drain is in flight must be ignored (re-entrancy guard).
  target1.emit('SIGTERM')
  assert.equal(target1.handlers.size, 3, 'listeners remain installed until cleanup completes so duplicate signals cannot abort drain')
  resolveDrain()
  await drainFinished
  assert.deepEqual(order, ['stop', 'drain:start', 'drain:end', 'cleanupWork', 'exit:130'])
  assert.equal(exitCode, 130)
  assert.equal(target1.handlers.size, 0, 'all signal listeners must be removed before exit')

  // 2. SIGTERM exits 143 and SIGHUP exits 129 even if stop/drain/cleanupWork throw.
  for (const [sig, expected] of [['SIGTERM', 143], ['SIGHUP', 129]]) {
    const target = makeTarget('linux')
    const seen = []
    let doneExit
    const exited = new Promise((done) => { doneExit = done })
    installSignalCleanup({
      target,
      stop: () => { throw new Error('stop boom') },
      drain: async () => { throw new Error('drain boom') },
      cleanupWork: () => { throw new Error('rm boom') },
      exit: (code) => { seen.push(code); doneExit() },
      log: () => {},
    })
    target.emit(sig)
    await exited
    assert.deepEqual(seen, [expected])
    assert.equal(target.handlers.size, 0)
  }

  // 3. Normal exit calls remove() to clear all listeners without invoking stop/drain/exit.
  const targetNormal = makeTarget('linux')
  let touched = false
  const remove = installSignalCleanup({
    target: targetNormal,
    stop: () => { touched = true },
    drain: async () => { touched = true },
    cleanupWork: () => { touched = true },
    exit: () => { touched = true },
    log: () => {},
  })
  assert.equal(targetNormal.handlers.size, 3)
  remove()
  assert.equal(targetNormal.handlers.size, 0)
  assert.equal(touched, false)

  // 4. Windows skips SIGHUP while keeping SIGINT and SIGTERM.
  const targetWin = makeTarget('win32')
  installSignalCleanup({
    target: targetWin,
    stop() {},
    drain: async () => {},
    cleanupWork() {},
    exit() {},
    log() {},
  })
  assert.deepEqual([...targetWin.handlers.keys()].sort(), ['SIGINT', 'SIGTERM'])

  // Source contract: signal cleanup is installed before the first spawn and removed before normal process.exit.
  const installIdx = source.indexOf('const removeSignalCleanup = installSignalCleanup()')
  const firstSpawnIdx = source.indexOf('spawn(packedApp,')
  const removeIdx = source.lastIndexOf('removeSignalCleanup()')
  const finalExitIdx = source.lastIndexOf('process.exit(failed ? 1 : 0)')
  assert.ok(installIdx > 0 && firstSpawnIdx > installIdx)
  assert.ok(removeIdx > firstSpawnIdx && finalExitIdx > removeIdx)
})

test('check-packed verifies unpacked QuickJS sandbox files and runs --permission browser_exec + run_code smoke checks', () => {
  for (const entry of [
    "join(unpacked, 'node_modules', 'ds-bot', 'package.json')",
    "join(unpacked, 'node_modules', 'ds-bot', 'src', 'host', 'sandbox-permission.js')",
    "join(unpacked, 'node_modules', 'ds-bot', 'src', 'host', 'browser', 'script-child.js')",
    "join(unpacked, 'node_modules', 'ds-bot', 'src', 'host', 'code-mode', 'sandbox-worker.mjs')",
    "join(unpacked, 'node_modules', 'quickjs-emscripten-core', 'package.json')",
    "join(unpacked, 'node_modules', '@jitl', 'quickjs-ng-wasmfile-release-sync', 'package.json')",
    "join(unpacked, 'node_modules', '@jitl', 'quickjs-ffi-types', 'package.json')",
  ]) {
    assert.ok(source.includes(entry), `expected check-packed.mjs required list to include ${entry}`)
  }

  assert.match(source, /checkQuickJsSandboxes\(packedApp\)/u)

  const fnSource = source.slice(
    source.indexOf('function checkQuickJsSandboxes('),
    source.indexOf('\nconst PRIMARY_RUNTIME_SEAL_IMPORTS'),
  )
  const captured = []
  const checkQuickJsSandboxes = runInNewContext(`${fnSource}\ncheckQuickJsSandboxes`, {
    runInHost: (app, what, script, timeout) => captured.push({ app, what, script, timeout }),
  })
  checkQuickJsSandboxes('/fake/DS Bot.app/Contents/MacOS/DS Bot')
  assert.equal(captured.length, 1)
  assert.equal(captured[0].what, 'QuickJS sandboxes')
  assert.match(captured[0].script, /assert\.equal\(probePermissionFlag\(\), true/u)
  assert.match(captured[0].script, /resolveChildScriptPath\(\)/u)
  assert.match(captured[0].script, /resolveWorkerScriptPath\(\)/u)
  assert.match(captured[0].script, /runIsolatedScript\(/u)
  assert.match(captured[0].script, /new ScriptWorkerPool\(/u)
  assert.match(captured[0].script, /app\\\.asar\\\.unpacked/u)
})
