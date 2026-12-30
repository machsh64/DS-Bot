import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveChildScriptPath, runIsolatedScript } from '../src/host/browser/script-runner.js'

const helpers = () => {
  const calls = []
  const record = name => async (...args) => {
    calls.push([name, ...args])
    return name === 'tabs' ? [{ index: 0, url: 'https://example.com/', current: true }] : `${name} ok`
  }
  return { calls, helpers: { goto: record('goto'), snapshot: record('snapshot'), click: record('click'), tabs: record('tabs') } }
}

test('helpers reach the host and their results come back as values', async () => {
  const { calls, helpers: h } = helpers()
  const answer = await runIsolatedScript(`
    await goto('https://example.com/')
    const page = await snapshot()
    await click('e3', { confirm: true })
    const open = await tabs('list')
    done(page + ' / ' + open[0].url)
  `, h)
  assert.equal(answer, 'snapshot ok / https://example.com/')
  assert.deepEqual(calls, [['goto', 'https://example.com/'], ['snapshot'], ['click', 'e3', { confirm: true }], ['tabs', 'list']])
})

test('the return value stands in for done(), and no answer is null', async () => {
  assert.equal(await runIsolatedScript('return 42', {}), '42')
  assert.equal(await runIsolatedScript('const x = 1', {}), null)
})

test('a helper error rejects inside the script and can be caught there', async () => {
  const answer = await runIsolatedScript(`
    try { await goto('x') } catch (error) { done('caught: ' + error.message) }
  `, { goto: async () => { throw new Error('The browser has no open tabs.') } })
  assert.equal(answer, 'caught: The browser has no open tabs.')
})

test('a script error rejects the run with its message', async () => {
  await assert.rejects(runIsolatedScript('throw new Error("boom")', {}), /boom/)
  await assert.rejects(runIsolatedScript('this is not javascript', {}), /Unexpected|SyntaxError|identifier/i)
})

test('the script cannot reach Node: process, require, import(), fetch and constructor escapes all fail', async () => {
  const probes = {
    process: 'return typeof process',
    require: 'return typeof require',
    fetch: 'return typeof fetch',
    globalProcess: 'return typeof globalThis.process',
    getBuiltinModule: 'return typeof globalThis.process?.getBuiltinModule',
    thisEscape: 'try { return typeof this.constructor.constructor("return process")() } catch { return "blocked" }',
    helperEscape: 'try { return typeof goto.constructor("return process")() } catch { return "blocked" }',
    promiseEscape: 'try { return typeof goto("x").constructor.constructor("return process")() } catch { return "blocked" }',
    resultEscape: 'const r = await tabs("list"); try { return typeof r.constructor.constructor("return process")() } catch { return "blocked" }',
    errorEscape: 'try { await click() } catch (e) { try { return typeof e.constructor.constructor("return process")() } catch { return "blocked" } }',
  }
  const { helpers: h } = helpers()
  h.click = async () => { throw new Error('no') }
  for (const [name, body] of Object.entries(probes)) {
    const answer = await runIsolatedScript(body, h)
    assert.ok(answer === 'undefined' || answer === 'blocked', `${name}: got ${answer}`)
  }
  await assert.rejects(runIsolatedScript('await import("node:fs")', {}))
})

test('catching a dynamic import() error never leaks a host-realm constructor', async () => {
  const raw = await runIsolatedScript(`
    try { await import('ds-bot-inert-probe') }
    catch (e) {
      let ctorProbe = 'blocked'
      try { ctorProbe = typeof e.constructor.constructor('return process')() } catch {}
      return JSON.stringify({
        code: e?.code ?? null,
        hostRealmError: !(e instanceof Error) || e?.constructor !== globalThis[e?.name],
        ctorProbe,
      })
    }
  `, {})
  const parsed = JSON.parse(raw)
  assert.equal(parsed.hostRealmError, false)
  assert.notEqual(parsed.code, 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING')
  assert.ok(parsed.ctorProbe === 'undefined' || parsed.ctorProbe === 'blocked', `got ${parsed.ctorProbe}`)
})

test('a script that never yields is killed at the timeout and the host keeps running', async () => {
  const started = Date.now()
  await assert.rejects(runIsolatedScript('while (true) {}', {}, { timeout: 500 }), /longer than 0.5 seconds/)
  assert.ok(Date.now() - started < 5_000)
  // The host event loop was never blocked: a later script still runs.
  assert.equal(await runIsolatedScript('done("alive")', {}), 'alive')
})

test('an async loop stops at the timeout and makes no more helper calls afterwards', async () => {
  let calls = 0
  await assert.rejects(runIsolatedScript('for (;;) await snapshot()', { snapshot: async () => { calls += 1; return 'x' } }, { timeout: 300 }), /longer than/)
  const seen = calls
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(calls, seen, 'no helper call after the script was terminated')
})

test('setTimeout waits inside the script', async () => {
  const answer = await runIsolatedScript('await new Promise(r => setTimeout(r, 50)); done("waited")', {})
  assert.equal(answer, 'waited')
})

test('rewriting the built-ins the bridge uses does not let a worker object back into the script', async () => {
  const escaped = 'try { return typeof e.constructor.constructor("return process")() } catch { return "blocked" }'
  const probes = {
    badJsonForWait: `JSON.stringify = () => '{'; try { setTimeout(() => {}, 0) } catch (e) { ${escaped} } return "no throw"`,
    numberForWait: `JSON.stringify = () => '5'; try { setTimeout(() => {}, 0) } catch (e) { ${escaped} } return "no throw"`,
    uncloneable: `JSON.stringify = () => (() => 1); try { await goto('x') } catch (e) { ${escaped} } return "no throw"`,
    objectArgs: `JSON.stringify = () => ({}); try { await goto('x') } catch (e) { ${escaped} } return "no throw"`,
    badParse: `JSON.parse = () => { throw new Error('x') }; try { await goto('x') } catch (e) { ${escaped} } return "no throw"`,
  }
  for (const [name, body] of Object.entries(probes)) {
    const answer = await runIsolatedScript(body, { goto: async () => 'ok' })
    assert.ok(['undefined', 'blocked', 'no throw'].includes(answer), `${name}: got ${answer}`)
  }
})

test('a rewritten String cannot make the answer anything but text', async () => {
  const answer = await runIsolatedScript('String = () => ({ a: 1 }); return "x"', {})
  assert.equal(answer, 'x')
})

test('no stack hook can be installed in the script', async () => {
  const answer = await runIsolatedScript('try { Error.prepareStackTrace = () => 1 } catch { return "locked" } return String(Error.prepareStackTrace)', {})
  assert.ok(answer === 'locked' || answer === 'undefined', answer)
})

test('a trailing undefined argument keeps the helper default', async () => {
  const seen = []
  await runIsolatedScript('await click("e3", undefined); done("ok")', { click: async (...args) => { seen.push(args); return 'clicked' } })
  assert.deepEqual(seen, [['e3']])
})

test('a helper result that is not JSON reaches the script as undefined, and an unawaited rejection does not end the run', async () => {
  assert.equal(await runIsolatedScript('const v = await snapshot(); done(typeof v)', { snapshot: async () => () => 1 }), 'undefined')
  assert.equal(await runIsolatedScript('goto("x"); await new Promise(r => setTimeout(r, 50)); done("still here")', { goto: async () => { throw new Error('no') } }), 'still here')
})

test('a script that exhausts its heap ends only its own process', async () => {
  await assert.rejects(runIsolatedScript("const a = 'A'.repeat(60 * 1024 * 1024); const parts = []; for (;;) parts.push(a + parts.length)", {}, { timeout: 15_000 }))
  assert.equal(await runIsolatedScript('done("alive")', {}), 'alive')
})

test('an oversized helper argument is refused inside the script', async () => {
  const answer = await runIsolatedScript("try { await goto('q=' + 'A'.repeat(5 * 1024 * 1024)) } catch (error) { done(error.message) }", { goto: async () => 'ok' })
  assert.match(answer, /larger than 4 MB/)
})

test('error stacks carry no frames, so no host paths', async () => {
  const answer = await runIsolatedScript('try { null.x } catch (error) { return error.stack + " | " + new Error("m").stack }', {})
  assert.doesNotMatch(answer, /script-child|node:internal|[A-Za-z]:[\\/]/)
})

test('sync throw inside start() sends done error promptly instead of hanging until timeout', async () => {
  const { fork } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const childPath = fileURLToPath(new URL('../src/host/browser/script-child.js', import.meta.url))
  const hookUrl = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from 'node:module'
    const stubUrl = 'data:text/javascript,' + encodeURIComponent('export async function newQuickJSWASMModuleFromVariant() { return { newRuntime() { throw new Error("simulated newRuntime boom") } } }')
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'quickjs-emscripten-core') return { url: stubUrl, shortCircuit: true }
        return nextResolve(specifier, context)
      },
    })
  `)}`
  const started = Date.now()
  const message = await new Promise((resolve, reject) => {
    const child = fork(childPath, [], {
      execArgv: [`--import=${hookUrl}`],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'json',
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('script-child hung instead of failing fast on sync throw in start()'))
    }, 5_000)
    child.on('message', (msg) => {
      clearTimeout(timer)
      child.kill('SIGKILL')
      resolve(msg)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.send({ type: 'start', body: 'return "ok"', names: [], wait: 5_000 })
  })
  assert.equal(message?.type, 'done')
  assert.equal(message?.answer, null)
  assert.match(String(message?.error ?? ''), /simulated newRuntime boom/)
  assert.ok(Date.now() - started < 5_000)
})

test('cumulative multi-chunk allocation triggers interrupt-handler OOM cleanly', async () => {
  await assert.rejects(
    runIsolatedScript(
      'const keep = []; for (let i = 0; i < 80; i++) { keep.push(new Array(256 * 1024).fill(i)); for (let j = 0; j < 200; j++) {} } return keep.length',
      {},
      { timeout: 15_000 },
    ),
    /out of memory/i,
  )
})

test('workerReadAllowArgs resolves transitive QuickJS deps (@jitl/quickjs-ffi-types) across isolated pnpm symlink layouts', async (t) => {
  const { spawnSync } = await import('node:child_process')
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { workerReadAllowArgs } = await import('../src/host/sandbox-permission.js')

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-pnpm-quickjs-perm-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // Mirror pnpm's isolated `.pnpm/` store layout: `ds-bot` depends directly on
  // `quickjs-emscripten-core`, while `@jitl/quickjs-ffi-types` lives ONLY inside
  // `quickjs-emscripten-core`'s own peer store entry (NOT hoisted into ds-bot/node_modules).
  const fakeDsBot = join(root, 'workspace', 'ds-bot')
  const coreStorePkg = join(root, '.pnpm', 'quickjs-emscripten-core@0.32.0', 'node_modules', 'quickjs-emscripten-core')
  const coreStoreJitl = join(root, '.pnpm', 'quickjs-emscripten-core@0.32.0', 'node_modules', '@jitl')
  const ffiStoreNodeModules = join(root, '.pnpm', '@jitl+quickjs-ffi-types@0.32.0', 'node_modules')
  const ffiStorePkg = join(ffiStoreNodeModules, '@jitl', 'quickjs-ffi-types')

  mkdirSync(join(fakeDsBot, 'node_modules'), { recursive: true })
  mkdirSync(join(coreStorePkg, 'dist'), { recursive: true })
  mkdirSync(coreStoreJitl, { recursive: true })
  mkdirSync(join(ffiStorePkg, 'dist'), { recursive: true })

  writeFileSync(join(fakeDsBot, 'package.json'), JSON.stringify({
    name: 'ds-bot-fixture',
    type: 'module',
    dependencies: { 'quickjs-emscripten-core': '0.32.0' },
  }))
  writeFileSync(join(coreStorePkg, 'package.json'), JSON.stringify({
    name: 'quickjs-emscripten-core',
    type: 'module',
    exports: { '.': { import: './dist/index.mjs', default: './dist/index.mjs' } },
    dependencies: { '@jitl/quickjs-ffi-types': '0.32.0' },
  }))
  writeFileSync(join(coreStorePkg, 'dist', 'index.mjs'), "import { FFI_MARKER } from '@jitl/quickjs-ffi-types'\nexport const loaded = FFI_MARKER\n")
  writeFileSync(join(ffiStorePkg, 'package.json'), JSON.stringify({
    name: '@jitl/quickjs-ffi-types',
    type: 'module',
    exports: { '.': { import: './dist/index.mjs' } },
  }))
  writeFileSync(join(ffiStorePkg, 'dist', 'index.mjs'), "export const FFI_MARKER = 'ffi-types-ok'\n")

  symlinkSync(coreStorePkg, join(fakeDsBot, 'node_modules', 'quickjs-emscripten-core'), 'junction')
  symlinkSync(ffiStorePkg, join(coreStoreJitl, 'quickjs-ffi-types'), 'junction')

  const allowArgs = workerReadAllowArgs({
    rootDir: fakeDsBot,
    packages: ['quickjs-emscripten-core'],
  })
  const realFfiNodeModules = realpathSync(ffiStoreNodeModules)
  assert.ok(
    allowArgs.includes(`--allow-fs-read=${realFfiNodeModules}`),
    `expected --allow-fs-read=${realFfiNodeModules} in ${JSON.stringify(allowArgs)}`,
  )

  // Probe `--permission` directly with the child env instead of consulting
  // `probePermissionFlag()`'s process-wide cache (which could be negatively poisoned).
  const permProbe = spawnSync(
    process.execPath,
    ['--permission', '-e', ''],
    { encoding: 'utf8', timeout: 5_000, windowsHide: true },
  )
  if (permProbe.error || permProbe.status !== 0) {
    const stderr = String(permProbe.stderr ?? '')
    if (/bad option:\s*--permission|unknown option.*--permission/i.test(stderr)) {
      t.skip(`Node ${process.version} does not support --permission`)
      return
    }
    assert.fail(`unexpected --permission probe failure: status=${permProbe.status} error=${permProbe.error?.message ?? ''} stderr=${stderr}`)
  }

  const entryUrl = pathToFileURL(join(fakeDsBot, 'node_modules', 'quickjs-emscripten-core', 'dist', 'index.mjs')).href
  const res = spawnSync(
    process.execPath,
    ['--permission', ...allowArgs, '--input-type=module', '-e', `import { loaded } from ${JSON.stringify(entryUrl)}; process.stdout.write(loaded)`],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true },
  )
  assert.equal(res.status, 0, `expected Node --permission child to load transitive @jitl/quickjs-ffi-types, stderr=${res.stderr}`)
  assert.equal(res.stdout, 'ffi-types-ok')
})

test('findEnclosingPackageJson and workerReadAllowArgs skip dual-package dist/esm/package.json marker stubs and read parent manifest dependencies', async (t) => {
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { findEnclosingPackageJson, workerReadAllowArgs } = await import('../src/host/sandbox-permission.js')

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-pnpm-dual-pkg-stub-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const fakeDsBot = join(root, 'workspace', 'ds-bot')
  const coreStorePkg = join(root, '.pnpm', 'quickjs-emscripten-core@0.32.0', 'node_modules', 'quickjs-emscripten-core')
  const coreStoreJitl = join(root, '.pnpm', 'quickjs-emscripten-core@0.32.0', 'node_modules', '@jitl')
  const ffiStoreNodeModules = join(root, '.pnpm', '@jitl+quickjs-ffi-types@0.32.0', 'node_modules')
  const ffiStorePkg = join(ffiStoreNodeModules, '@jitl', 'quickjs-ffi-types')

  mkdirSync(join(fakeDsBot, 'node_modules'), { recursive: true })
  mkdirSync(join(coreStorePkg, 'dist', 'esm'), { recursive: true })
  mkdirSync(coreStoreJitl, { recursive: true })
  mkdirSync(join(ffiStorePkg, 'dist'), { recursive: true })

  writeFileSync(join(fakeDsBot, 'package.json'), JSON.stringify({
    name: 'ds-bot-fixture',
    type: 'module',
    dependencies: { 'quickjs-emscripten-core': '0.32.0' },
  }))
  writeFileSync(join(coreStorePkg, 'package.json'), JSON.stringify({
    name: 'quickjs-emscripten-core',
    exports: { '.': { import: './dist/esm/index.js', default: './dist/esm/index.js' } },
    dependencies: { '@jitl/quickjs-ffi-types': '0.32.0' },
  }))
  // Dual-package subdirectory marker stub with only {"type":"module"} (no name or dependencies).
  writeFileSync(join(coreStorePkg, 'dist', 'esm', 'package.json'), JSON.stringify({ type: 'module' }))
  writeFileSync(join(coreStorePkg, 'dist', 'esm', 'index.js'), "export const ok = true\n")
  writeFileSync(join(ffiStorePkg, 'package.json'), JSON.stringify({
    name: '@jitl/quickjs-ffi-types',
    type: 'module',
    exports: { '.': { import: './dist/index.mjs' } },
  }))
  writeFileSync(join(ffiStorePkg, 'dist', 'index.mjs'), "export const FFI_MARKER = 'stub-skip-ok'\n")

  symlinkSync(coreStorePkg, join(fakeDsBot, 'node_modules', 'quickjs-emscripten-core'), 'junction')
  symlinkSync(ffiStorePkg, join(coreStoreJitl, 'quickjs-ffi-types'), 'junction')

  assert.equal(
    findEnclosingPackageJson(join(coreStorePkg, 'dist', 'esm', 'index.js')),
    join(coreStorePkg, 'package.json'),
    'findEnclosingPackageJson must skip dist/esm/package.json stub and return parent manifest',
  )

  // Bounded at node_modules: if only a stub exists below node_modules, do not climb out into ancestor package.json.
  const stubOnlyDir = join(fakeDsBot, 'node_modules', 'stub-only', 'dist', 'esm')
  mkdirSync(stubOnlyDir, { recursive: true })
  writeFileSync(join(stubOnlyDir, 'package.json'), JSON.stringify({ type: 'module' }))
  writeFileSync(join(stubOnlyDir, 'index.js'), 'export const x = 1\n')
  assert.equal(
    findEnclosingPackageJson(join(stubOnlyDir, 'index.js')),
    join(stubOnlyDir, 'package.json'),
    'findEnclosingPackageJson must stop at node_modules and fall back cleanly instead of climbing to workspace package.json',
  )

  const allowArgs = workerReadAllowArgs({
    rootDir: fakeDsBot,
    packages: ['quickjs-emscripten-core'],
  })
  const realFfiNodeModules = realpathSync(ffiStoreNodeModules)
  assert.ok(
    allowArgs.includes(`--allow-fs-read=${realFfiNodeModules}`),
    `expected workerReadAllowArgs to skip dist/esm/package.json stub and include --allow-fs-read=${realFfiNodeModules}, got ${JSON.stringify(allowArgs)}`,
  )
})

test('oversized script answers and errors are deterministically bounded before crossing IPC', async () => {
  const big = await runIsolatedScript('return "x".repeat(8_000_000)', {}, { timeout: 10_000 })
  assert.equal(typeof big, 'string')
  assert.ok(big.length <= 45_000, `expected bounded answer <= 45000 chars, got ${big.length}`)
  assert.match(big, /\[truncated: browser_exec returned 8000000 chars; capped at 45000\./)

  await assert.rejects(
    runIsolatedScript('throw new Error("e".repeat(2_000_000))', {}, { timeout: 10_000 }),
    error => {
      assert.ok(error.message.length <= 8_000, `expected bounded error <= 8000 chars, got ${error.message.length}`)
      assert.match(error.message, /\.\.\. \[truncated\]$/)
      return true
    },
  )
})

test('resolveChildScriptPath prefers app.asar.unpacked when present and falls back otherwise', () => {
  const packed = '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/ds-bot/src/host/browser/script-child.js'
  const unpacked = '/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot/src/host/browser/script-child.js'
  assert.equal(resolveChildScriptPath(packed, { exists: p => p === unpacked }), unpacked)
  assert.equal(resolveChildScriptPath(packed, { exists: () => false }), packed)
})
