import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { win32 } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath as hostFileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build as esbuild } from 'esbuild'
import * as viteConfigMod from '../vite.config.js'

const appDir = hostFileURLToPath(new URL('..', import.meta.url))
const viteConfigPath = hostFileURLToPath(new URL('../vite.config.js', import.meta.url))

// Emulate Node.js Windows `fileURLToPath` (`file:///C:/a/b` -> `C:\a\b`).
function win32FileURLToPath(input) {
  const url = input instanceof URL ? input : new URL(String(input))
  assert.equal(url.protocol, 'file:', `expected file: URL, got ${url.href}`)
  return decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:\/)/, '$1').replaceAll('/', '\\')
}

async function loadViteConfigUnderWin32() {
  const result = await esbuild({
    entryPoints: [viteConfigPath],
    absWorkingDir: appDir,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['node:path', 'node:url', 'node:vm', 'esbuild', 'vite', '../ds-bot/src/client/css-scale.js', '../ds-bot/src/deep-view/styles.js'],
    define: {
      'import.meta.url': '__WIN_IMPORT_META_URL__',
      'import.meta.resolve': '__WIN_IMPORT_META_RESOLVE__',
    },
  })
  const mod = { exports: {} }
  const winDeps = new Map([
    ['@deepseek-ai/dsh-llm/assistant-stream', 'file:///C:/repo/app/node_modules/@deepseek-ai/dsh-llm/dist/assistant-stream.js'],
    ['@deepseek-ai/dsh-util-values', 'file:///C:/repo/app/node_modules/@deepseek-ai/dsh-util-values/dist/index.js'],
    ['qrcode-generator', 'file:///C:/repo/app/node_modules/qrcode-generator/qrcode.js'],
    ['@dagrejs/dagre', 'file:///C:/repo/app/node_modules/@dagrejs/dagre/dist/dagre.esm.js'],
    ['jsonrepair', 'file:///C:/repo/app/node_modules/jsonrepair/lib/esm/index.js'],
    ['@xyflow/react', 'file:///C:/repo/app/node_modules/@xyflow/react/dist/esm/index.mjs'],
    ['mafs', 'file:///C:/repo/app/node_modules/mafs/build/index.js'],
    ['maplibre-gl', 'file:///C:/repo/app/node_modules/maplibre-gl/dist/maplibre-gl.js'],
    ['@deepseek-ai/dsh-client-ui-primitives', 'file:///C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/dist/index.js'],
    ['@deepseek-ai/dsh-client-ui-primitives/client', 'file:///C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/dist/client.js'],
    ['@deepseek-ai/dsh-client-ui-slots', 'file:///C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-slots/dist/index.js'],
    ['@deepseek-ai/dsh-client-ui-slots/client', 'file:///C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-slots/dist/client.js'],
  ])
  const esbuildCalls = []
  runInNewContext(result.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    console,
    URL,
    URLSearchParams,
    process,
    __WIN_IMPORT_META_URL__: 'file:///C:/repo/app/vite.config.js',
    __WIN_IMPORT_META_RESOLVE__: (spec) => {
      const hit = winDeps.get(spec)
      if (!hit) throw new Error(`unexpected import.meta.resolve(${spec})`)
      return hit
    },
    require: (id) => {
      if (id === 'node:path') return { resolve: win32.resolve, sep: win32.sep }
      if (id === 'node:url') return { fileURLToPath: win32FileURLToPath }
      if (id === 'node:vm') return { runInNewContext }
      if (id === 'esbuild') {
        return {
          build: async (opts) => {
            esbuildCalls.push(opts)
            return {
              outputFiles: [{ text: 'for (let i = 0; i < 64; i += 1) exports["_" + i] = [".a{padding:4px}"]' }],
              metafile: { inputs: { 'C:\\repo\\ds-bot\\src\\client\\styles.js': {} } },
            }
          },
        }
      }
      if (id === 'vite') return { defineConfig: cfg => cfg }
      if (id.endsWith('css-scale.js')) return { scaleCss: css => `/*scaled*/${css}` }
      if (id.endsWith('deep-view/styles.js')) return { DEEP_VIEW_CSS: '' }
      throw new Error(`unexpected require(${id})`)
    },
  })
  return { ...mod.exports, __esbuildCalls: esbuildCalls }
}

test('vite.config.js emits POSIX forward-slash IDs under Windows path.win32 + fileURLToPath across all resolveId and load branches', async () => {
  const winMod = await loadViteConfigUnderWin32()
  const config = winMod.default

  const plugin = config.plugins.find(p => p?.name === 'ds-bot-primitives')
  assert.ok(plugin, 'ds-bot-primitives plugin must be registered')

  const clientImporters = [
    'C:\\repo\\ds-bot\\src\\client\\cells.js',
    'C:/repo/ds-bot/src/client/cells.js',
  ]
  const uiImporters = [
    'C:\\repo\\app\\ui\\src\\app.js',
    'C:/repo/app/ui/src/app.js',
  ]
  const dshPrimImporters = [
    'C:\\repo\\app\\node_modules\\@deepseek-ai\\dsh-client-ui-primitives\\dist\\index.js',
    'C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/dist/index.js',
  ]

  const cases = [
    // Primary bug: primitives.js resolved from ds-bot client & app/ui/src must match Rolldown POSIX ID
    { source: './dsh-primitives.js', importers: clientImporters, expected: 'C:/repo/app/ui/src/primitives.js' },
    { source: '.\\dsh-primitives.js', importers: clientImporters, expected: 'C:/repo/app/ui/src/primitives.js' },
    { source: '../../../ds-bot/src/client/dsh-primitives.js', importers: uiImporters, expected: 'C:/repo/app/ui/src/primitives.js' },
    { source: '..\\..\\..\\ds-bot\\src\\client\\dsh-primitives.js', importers: uiImporters, expected: 'C:/repo/app/ui/src/primitives.js' },
    { source: 'C:\\repo\\ds-bot\\src\\client\\dsh-primitives.js', importers: uiImporters, expected: 'C:/repo/app/ui/src/primitives.js' },
    // Settings lazy entry & pages
    { source: './settings-entry.js', importers: clientImporters, expected: 'C:/repo/app/ui/src/settings-entry-lazy.js' },
    { source: './settings-pages.js', importers: clientImporters, expected: 'C:/repo/app/ui/src/settings-pages-lazy.js' },
    // DSH real primitives & slots entries
    { source: './dsh-client-primitives-entry.js', importers: uiImporters, expected: 'C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/dist/client.js' },
    { source: 'C:\\repo\\app\\ui\\src\\dsh-client-primitives-entry.js', importers: uiImporters, expected: 'C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/dist/client.js' },
    { source: './dsh-client-slots-entry.js', importers: uiImporters, expected: 'C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-slots/dist/client.js' },
    { source: 'C:\\repo\\app\\ui\\src\\dsh-client-slots-entry.js', importers: uiImporters, expected: 'C:/repo/app/node_modules/@deepseek-ai/dsh-client-ui-slots/dist/client.js' },
    // Shimmed imports inside @deepseek-ai/dsh-client-ui-primitives
    { source: 'clsx', importers: dshPrimImporters, expected: 'C:/repo/app/ui/src/dsh-primitives-shims.js' },
    { source: '@shikijs/langs/python', importers: dshPrimImporters, expected: 'C:/repo/app/ui/src/dsh-primitives-shims.js' },
    { source: 'anser', importers: dshPrimImporters, expected: 'C:/repo/app/ui/src/dsh-primitives-shims.js?anser' },
    // Scoped lazy aliases (including overlays.js which imports palette.js)
    { source: './overlays.js', importers: clientImporters, expected: 'C:/repo/app/ui/src/overlays-shell.js' },
    { source: './avatar/live.js', importers: clientImporters, expected: 'C:/repo/app/ui/src/lazy-client/avatar-live-lazy.js' },
    { source: '.\\avatar\\live.js', importers: clientImporters, expected: 'C:/repo/app/ui/src/lazy-client/avatar-live-lazy.js' },
    { source: 'C:\\repo\\ds-bot\\src\\client\\model-menu.js', importers: uiImporters, expected: 'C:/repo/app/ui/src/lazy-client/model-menu-lazy.js' },
    { source: '../bot-browsers.js', importers: ['C:\\repo\\ds-bot\\src\\client\\team-core\\actions.js', 'C:/repo/ds-bot/src/client/team-core/actions.js'], expected: 'C:/repo/app/ui/src/lazy-client/bot-browsers-lazy.js' },
    // UI lazy aliases
    { source: './classic-adapter.js', importers: ['C:\\repo\\app\\ui\\src\\team.js', 'C:/repo/app/ui/src/team.js'], expected: 'C:/repo/app/ui/src/lazy-client/classic-adapter-lazy.js' },
    { source: './tool-card.js', importers: uiImporters, expected: 'C:/repo/app/ui/src/lazy-client/tool-card-lazy.js' },
    { source: '.\\upload.js', importers: uiImporters, expected: 'C:/repo/app/ui/src/lazy-client/upload-lazy.js' },
    { source: 'C:\\repo\\app\\ui\\src\\tool-card.js', importers: uiImporters, expected: 'C:/repo/app/ui/src/lazy-client/tool-card-lazy.js' },
    // appResolved bare package aliases
    { source: '@deepseek-ai/dsh-client-store', importers: clientImporters, expected: 'C:/repo/app/ui/src/dsh-client-store-compat.js' },
    { source: '@deepseek-ai/dsh-llm/assistant-stream', importers: clientImporters, expected: 'C:/repo/app/node_modules/@deepseek-ai/dsh-llm/dist/assistant-stream.js' },
    { source: '@deepseek-ai/dsh-util-values', importers: clientImporters, expected: 'C:/repo/app/node_modules/@deepseek-ai/dsh-util-values/dist/index.js' },
    { source: 'qrcode-generator', importers: clientImporters, expected: 'C:/repo/app/node_modules/qrcode-generator/qrcode.js' },
    { source: '@dagrejs/dagre', importers: clientImporters, expected: 'C:/repo/app/node_modules/@dagrejs/dagre/dist/dagre.esm.js' },
    { source: 'ds-bot/deep-view/react', importers: clientImporters, expected: 'C:/repo/ds-bot/src/deep-view/react.js' },
  ]

  for (const { source, importers, expected } of cases) {
    for (const importer of importers) {
      const resolved = plugin.resolveId(source, importer)
      assert.equal(resolved, expected, `resolveId(${JSON.stringify(source)}, ${JSON.stringify(importer)})`)
      assert.equal(resolved.includes('\\'), false, `resolved ID must never contain Windows backslashes: ${resolved}`)
    }
  }

  // Non-eager importers and lazy-client wrappers must not be redirected by lazy aliases.
  assert.equal(plugin.resolveId('./model-menu.js', 'C:\\repo\\ds-bot\\src\\client\\settings.js'), null)
  assert.equal(plugin.resolveId('./tool-card.js', 'C:\\repo\\app\\ui\\src\\lazy-client\\tool-card-lazy.js'), null)

  // load() handles both POSIX and Windows-backslash ?anser IDs and emits a POSIX import path.
  const expectedAnserCode = 'import { Anser } from "C:/repo/app/ui/src/dsh-primitives-shims.js"\nexport default Anser\n'
  assert.equal(plugin.load('C:/repo/app/ui/src/dsh-primitives-shims.js?anser'), expectedAnserCode)
  assert.equal(plugin.load('C:\\repo\\app\\ui\\src\\dsh-primitives-shims.js?anser'), expectedAnserCode)
  assert.equal(plugin.load('C:/repo/app/ui/src/primitives.js'), null)

  assert.equal(config.root, 'C:/repo/app/ui', 'config.root must use POSIX slashes with drive prefix preserved')
  assert.equal(config.root.includes('\\'), false)

  // Verify remaining plugins normalize Windows backslash IDs cleanly.
  const scalePlugin = config.plugins.find(p => p?.name === 'ds-bot-scale-css')
  assert.equal(scalePlugin.transform('.x{padding:4px}', 'C:\\repo\\app\\ui\\src\\app.css')?.code, '/*scaled*/.x{padding:4px}')
  const mdPlugin = config.plugins.find(p => p?.name === 'ds-bot-markdown-parse-only')
  assert.equal(
    mdPlugin.transform('a();toMarkdownExtensions.push(gfmToMarkdown(settings));b()', 'C:\\repo\\app\\node_modules\\remark-gfm\\lib\\index.js')?.code,
    'a();;b()',
  )
  const cssPlugin = config.plugins.find(p => p?.name === 'ds-bot-eager-css')
  const watched = []
  winMod.__esbuildCalls.length = 0
  const extracted = await cssPlugin.load.call({ addWatchFile: p => watched.push(p) }, '\0virtual:ds-bot-eager.css')
  assert.equal(winMod.__esbuildCalls.length, 1, 'extractEagerCss invokes esbuild once')
  assert.equal(winMod.__esbuildCalls[0].stdin.contents.includes('\\'), false, 'extractEagerCss entry imports must use POSIX slashes')
  assert.equal(winMod.__esbuildCalls[0].stdin.resolveDir, 'C:/repo/ds-bot/src/client')
  assert.match(extracted, /\/\*scaled\*\/\.a\{padding:4px\}/)
  assert.equal(watched.length, 1, 'dsBotEagerCss registers watch files')
  assert.equal(watched[0].includes('\\'), false, `addWatchFile path must use POSIX slashes: ${watched[0]}`)
})

test('tryResolveDshClientEntry returns null when neither the /client subpath nor the package root resolves', () => {
  const missing = () => { throw new Error('missing') }
  assert.equal(viteConfigMod.tryResolveDshClientEntry('@deepseek-ai/dsh-client-ui-slots', missing, value => value), null)
})

test('toVitePath and exported createOwnPrimitivesPlugin normalize raw Windows paths and match live workspace files', () => {
  assert.equal(typeof viteConfigMod.toVitePath, 'function', 'vite.config.js exports toVitePath')
  assert.equal(typeof viteConfigMod.createOwnPrimitivesPlugin, 'function', 'vite.config.js exports createOwnPrimitivesPlugin')

  const { toVitePath, createOwnPrimitivesPlugin } = viteConfigMod
  // Windows separator converts backslashes; POSIX separator preserves literal backslashes in filenames.
  assert.equal(toVitePath('C:\\repo\\app\\ui\\src\\primitives.js', '\\'), 'C:/repo/app/ui/src/primitives.js')
  assert.equal(toVitePath('D:\\mixed/slashes\\file.js', '\\'), 'D:/mixed/slashes/file.js')
  assert.equal(toVitePath('\\\\server\\share\\repo\\app\\ui\\src\\primitives.js', '\\'), '//server/share/repo/app/ui/src/primitives.js')
  assert.equal(toVitePath('/workspace/app/ui/src/primitives.js', '/'), '/workspace/app/ui/src/primitives.js')
  assert.equal(toVitePath('/workspace/dir\\with\\backslash/file.js', '/'), '/workspace/dir\\with\\backslash/file.js')
  assert.equal(toVitePath(undefined, '\\'), '')

  // Explicitly pass Windows backslash paths into createOwnPrimitivesPlugin to verify defense in depth.
  const customPlugin = createOwnPrimitivesPlugin({
    sep: '\\',
    primitives: 'C:\\work\\app\\ui\\src\\primitives.js',
    dshPrimitivesShims: 'C:\\work\\app\\ui\\src\\dsh-primitives-shims.js',
    lazySettingsEntry: 'C:\\work\\app\\ui\\src\\settings-entry-lazy.js',
    lazySettingsPages: 'C:\\work\\app\\ui\\src\\settings-pages-lazy.js',
    dshClientPrimitivesReal: 'C:\\work\\app\\node_modules\\@deepseek-ai\\dsh-client-ui-primitives\\dist\\index.js',
    appResolved: new Map([['deep-view/react', 'C:\\work\\app\\node_modules\\deep-view\\src\\react\\index.js']]),
    scopedLazyAliases: new Map([['overlays.js', 'C:\\work\\app\\ui\\src\\overlays-lazy.js']]),
    uiLazyAliases: new Map([['tool-card.js', 'C:\\work\\app\\ui\\src\\lazy-client\\tool-card-lazy.js']]),
  })
  assert.equal(customPlugin.resolveId('./dsh-primitives.js', 'C:\\work\\ds-bot\\src\\client\\cells.js'), 'C:/work/app/ui/src/primitives.js')
  assert.equal(customPlugin.resolveId('deep-view/react', 'C:\\work\\ds-bot\\src\\client\\cells.js'), 'C:/work/app/node_modules/deep-view/src/react/index.js')
  assert.equal(customPlugin.resolveId('./overlays.js', 'C:\\work\\ds-bot\\src\\client\\cells.js'), 'C:/work/app/ui/src/overlays-lazy.js')
  assert.equal(customPlugin.resolveId('./tool-card.js', 'C:\\work\\app\\ui\\src\\app.js'), 'C:/work/app/ui/src/lazy-client/tool-card-lazy.js')
  assert.equal(customPlugin.resolveId('C:\\work\\app\\ui\\src\\tool-card.js', 'C:\\work\\app\\ui\\src\\app.js'), 'C:/work/app/ui/src/lazy-client/tool-card-lazy.js')
  // Negative cross-root & subdirectory regressions: never alias another package's same-named module.
  assert.equal(customPlugin.resolveId('C:\\other-pkg\\app\\ui\\src\\tool-card.js', 'C:\\work\\app\\ui\\src\\app.js'), null)
  assert.equal(customPlugin.resolveId('./tool-card.js', 'C:\\work\\app\\ui\\src\\nested\\app.js'), null)
  assert.equal(customPlugin.resolveId('C:\\other-pkg\\app\\ui\\src\\dsh-client-primitives-entry.js', 'C:\\work\\app\\ui\\src\\app.js'), null)

  // Live workspace default config targets must exist on disk and contain zero backslashes.
  const livePlugin = viteConfigMod.default.plugins.find(p => p?.name === 'ds-bot-primitives')
  const livePrimitives = livePlugin.resolveId('./dsh-primitives.js', `${toVitePath(appDir)}/../ds-bot/src/client/cells.js`)
  assert.equal(livePrimitives.includes('\\'), false)
  assert.equal(existsSync(livePrimitives), true, `resolved primitives target must exist on disk: ${livePrimitives}`)
})
