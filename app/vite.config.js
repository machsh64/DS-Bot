import { resolve, sep as nativeSep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build as esbuild } from 'esbuild'
import { defineConfig } from 'vite'
import { scaleCss } from '../ds-bot/src/client/css-scale.js'
import { DEEP_VIEW_CSS } from '../ds-bot/src/deep-view/styles.js'

// Rolldown/Vite normalize module IDs to POSIX forward slashes on Windows (`C:/...`);
// returning raw `fileURLToPath`/`path.resolve` backslash paths makes Rolldown treat the
// same file as two distinct modules, duplicating chunks and splitting React Context/caches.
// Only normalize when the native path separator is backslash so valid POSIX paths containing
// literal backslashes are never rewritten.
export const toVitePath = (p, sep = nativeSep) => (
  typeof p === 'string' ? (sep === '\\' ? p.replaceAll('\\', '/') : p) : ''
)

const here = toVitePath(fileURLToPath(new URL('.', import.meta.url)))
const clientDir = toVitePath(resolve(here, '../ds-bot/src/client'))
const uiSrcDir = toVitePath(fileURLToPath(new URL('./ui/src', import.meta.url))).replace(/\/+$/, '')
const primitives = toVitePath(fileURLToPath(new URL('./ui/src/primitives.js', import.meta.url)))
const dshClientStoreCompat = toVitePath(fileURLToPath(new URL('./ui/src/dsh-client-store-compat.js', import.meta.url)))
const dshPrimitivesShims = toVitePath(fileURLToPath(new URL('./ui/src/dsh-primitives-shims.js', import.meta.url)))
const lazySettingsEntry = toVitePath(fileURLToPath(new URL('./ui/src/settings-entry-lazy.js', import.meta.url)))
const lazySettingsPages = toVitePath(fileURLToPath(new URL('./ui/src/settings-pages-lazy.js', import.meta.url)))
const lazyClientDir = toVitePath(fileURLToPath(new URL('./ui/src/lazy-client/', import.meta.url)))
const lazyTarget = (file) => toVitePath(resolve(lazyClientDir, file))
const APP_UI_SRC_CSS = /\/app\/ui\/src\/[^/]+\.css(?:\?.*)?$/

// Scale static app/ui/src/*.css border-radius and px typography with --bt-r and --bt-fs
// so Appearance → Corner radius and Font size affect desktop-owned chrome too.
const scaleAppCss = {
  name: 'ds-bot-scale-css',
  enforce: 'pre',
  transform(code, id) {
    const norm = toVitePath(id)
    if (!APP_UI_SRC_CSS.test(norm)) return null
    return { code: scaleCss(code), map: null }
  },
}

// The window's Markdown pipeline only parses (mdast → hast → React); nothing ever
// serializes mdast back to Markdown source. `remark-gfm`/`remark-math` register their
// toMarkdown extensions through single-file plugin entry points, which defeats tree
// shaking and drags the whole mdast-util-to-markdown serialization chain (plus the gfm
// serializer helpers) into the eager vendor chunk as dead weight. Rewriting the two
// plugin modules to skip the toMarkdown registration lets rolldown shake that entire
// subtree; parsing behavior is unchanged because the registrations are only ever read
// by unified's stringify path, which no plugin in this build uses. The guard fails the
// build loudly if an upstream upgrade reshapes these files so the strip is re-reviewed
// instead of silently breaking or silently no-oping.
//
// The same goes for SVG attributes. Markdown here never makes an `svg` element: raw HTML
// becomes text (`sanitizeHast` in ui/src/primitives.js), and formulas and widgets are React
// components. The table of SVG attribute names is dropped, so `svg` reads the HTML table.
const MARKDOWN_STRIPS = new Map([
  [/node_modules\/remark-gfm\/lib\/index\.js$/, ['toMarkdownExtensions.push(gfmToMarkdown(settings))', '']],
  [/node_modules\/remark-math\/lib\/index\.js$/, ['toMarkdownExtensions.push(mathToMarkdown(settings))', '']],
  [/node_modules\/property-information\/index\.js$/, ["export const svg = merge([aria, svgBase, xlink, xmlns, xml], 'svg')", 'export const svg = html']],
])
const markdownParseOnly = {
  name: 'ds-bot-markdown-parse-only',
  enforce: 'pre',
  transform(code, id) {
    const norm = toVitePath(id)
    for (const [pattern, [from, to]] of MARKDOWN_STRIPS) {
      if (!pattern.test(norm)) continue
      if (!code.includes(from)) {
        throw new Error(
          `markdownParseOnly: expected ${JSON.stringify(from)} in ${norm}; ` +
          'the upstream plugin layout changed, re-review this tree-shaking strip.',
        )
      }
      // Dropping the registration leaves the plugin's `gfmToMarkdown`/`mathToMarkdown`
      // import unreferenced, so rolldown shakes the serialization export — and with it
      // the whole mdast-util-to-markdown dependency subtree. The SVG table goes the same way.
      return { code: code.replace(from, to), map: null }
    }
    return null
  },
}

export function resolveDshClientEntry(pkg, resolve = import.meta.resolve, toPath = fileURLToPath, sep = nativeSep) {
  try {
    return toVitePath(toPath(resolve(`${pkg}/client`)), sep)
  } catch {
    return toVitePath(toPath(resolve(pkg)), sep)
  }
}

export function tryResolveDshClientSubpath(pkg, resolve = import.meta.resolve, toPath = fileURLToPath, sep = nativeSep) {
  try {
    return toVitePath(toPath(resolve(`${pkg}/client`)), sep)
  } catch {
    return null
  }
}

export function tryResolveDshClientEntry(pkg, resolve = import.meta.resolve, toPath = fileURLToPath, sep = nativeSep) {
  try {
    return resolveDshClientEntry(pkg, resolve, toPath, sep)
  } catch {
    return null
  }
}

const appResolved = new Map([
  ['@deepseek-ai/dsh-client-store', dshClientStoreCompat],
  ['@deepseek-ai/dsh-llm/assistant-stream', toVitePath(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream')))],
  ['@deepseek-ai/dsh-util-values', toVitePath(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values')))],
  ['qrcode-generator', toVitePath(fileURLToPath(import.meta.resolve('qrcode-generator')))],
  ['@dagrejs/dagre', toVitePath(fileURLToPath(import.meta.resolve('@dagrejs/dagre')))],
  ['jsonrepair', toVitePath(fileURLToPath(import.meta.resolve('jsonrepair')))],
  ['@xyflow/react', toVitePath(fileURLToPath(import.meta.resolve('@xyflow/react')))],
  ['mafs', toVitePath(fileURLToPath(import.meta.resolve('mafs')))],
  ['maplibre-gl', toVitePath(fileURLToPath(import.meta.resolve('maplibre-gl')))],
  ['ds-bot/deep-view/fence-languages', toVitePath(resolve(here, '../ds-bot/src/deep-view/fence-languages.js'))],
  ['ds-bot/deep-view/react', toVitePath(resolve(here, '../ds-bot/src/deep-view/react.js'))],
])
const DSH_PRIMITIVES_SHIMMED_IMPORTS = new Set([
  'clsx',
  'anser',
  'simple-icons',
  'shiki/core',
  'shiki/engine/javascript',
  '@shikijs/langs/typescript',
  '@shikijs/langs/shellscript',
  '@shikijs/langs/json',
])

// Scoped desktop lazy aliases: redirect heavy optional modules ONLY when imported from
// cold-start eager files, while keeping direct imports inside lazy chunks and the DSH
// plugin bundle (`ds-bot/client.js`) completely unchanged.
// Note: `composer.js` and `composer-menus.js` now import pure `goal-model.js` instead of
// `goal.js`, so they no longer need eager aliases; if either adds a lazy-aliased import
// later, `first-load-bundle.test.mjs` and `frontend-perf-optimizations.test.mjs` catch any
// chunk leak or eager-bundle budget regression.
const EAGER_IMPORTERS = new Set([
  'ds-bot/src/client/mark.js',
  'ds-bot/src/client/cells.js',
  'ds-bot/src/client/composer.js',
  'ds-bot/src/client/header.js',
  'ds-bot/src/client/sidebar.js',
  'ds-bot/src/client/turn-error.js',
  'ds-bot/src/client/error-boundary.js',
  'ds-bot/src/client/team-core/actions.js',
  'ds-bot/src/client/transcript-tail.js',
  'ds-bot/src/client/user-message.js',
  'app/ui/src/api.js',
  'app/ui/src/app.js',
  'app/ui/src/chat.js',
  'app/ui/src/chat-tail.js',
  'app/ui/src/composer-area.js',
  'app/ui/src/deepseek-account.js',
  'app/ui/src/session-chat.js',
  'app/ui/src/chat-transcript.js',
  'app/ui/src/tool-card.js',
  'app/ui/src/delivered-image.js',
  'app/ui/src/markdown-image.js',
  'app/ui/src/primitives.js',
  'app/ui/src/team.js',
])
const SCOPED_LAZY_ALIASES = new Map([
  ['avatar/live.js', lazyTarget('avatar-live-lazy.js')],
  ['agent-badge.js', lazyTarget('agent-badge-lazy.js')],
  ['bot-browsers.js', lazyTarget('bot-browsers-lazy.js')],
  ['btw.js', lazyTarget('btw-lazy.js')],
  ['changes-card.js', lazyTarget('changes-card-lazy.js')],
  ['handoff-card.js', lazyTarget('handoff-card-lazy.js')],
  ['overlays.js', toVitePath(resolve(here, 'ui/src/overlays-shell.js'))],
  ['deep-view-blueprint.js', lazyTarget('deep-view-lazy.js')],
  ['widget-cell.js', lazyTarget('widget-cell-lazy.js')],
  ['connectors.js', lazyTarget('connectors-lazy.js')],
  ['feedback.js', lazyTarget('feedback-lazy.js')],
  ['file-save.js', lazyTarget('file-save-lazy.js')],
  ['secret-card.js', lazyTarget('secret-card-lazy.js')],
  ['session-recovery-card.js', lazyTarget('session-recovery-card-lazy.js')],
  ['computer.js', lazyTarget('computer-lazy.js')],
  ['questions.js', lazyTarget('questions-lazy.js')],
  ['learning-card.js', lazyTarget('learning-card-lazy.js')],
  ['worker-island.js', lazyTarget('worker-lazy.js')],
  ['goal.js', lazyTarget('goal-lazy.js')],
  ['member-status.js', lazyTarget('member-status-lazy.js')],
  ['model-menu.js', lazyTarget('model-menu-lazy.js')],
  ['paste-card.js', lazyTarget('paste-card-lazy.js')],
  ['reading.js', lazyTarget('reading-lazy.js')],
  ['side-app-card.js', lazyTarget('side-app-card-lazy.js')],
  ['reload-recovery.js', lazyTarget('reload-recovery-lazy.js')],
  ['approval-card.js', lazyTarget('approval-tail-lazy.js')],
  ['speech.js', lazyTarget('speech-lazy.js')],
  ['text-annotation.js', lazyTarget('text-annotation-lazy.js')],
  ['todo-island.js', lazyTarget('todo-island-lazy.js')],
  ['ui/dialog.js', lazyTarget('dialog-lazy.js')],
  ['voice.js', lazyTarget('voice-lazy.js')],
  ['transcript-grouping.js', lazyTarget('transcript-grouping-lazy.js')],
  ['turn-error.js', lazyTarget('turn-error-lazy.js')],
])
const UI_LAZY_ALIASES = new Map([
  ['approval-tail.js', lazyTarget('approval-tail-lazy.js')],
  ['classic-adapter.js', lazyTarget('classic-adapter-lazy.js')],
  ['classic-controls.js', lazyTarget('classic-lazy.js')],
  ['classic-feedback.js', lazyTarget('classic-lazy.js')],
  ['classic-goal-island.js', lazyTarget('classic-lazy.js')],
  ['classic-questions.js', lazyTarget('classic-lazy.js')],
  ['classic-session-ui.js', lazyTarget('classic-lazy.js')],
  ['classic-sidebar.js', lazyTarget('classic-lazy.js')],
  ['browser-computer-tool-views.js', lazyTarget('classic-lazy.js')],
  ['subagent-job-tool-views.js', lazyTarget('classic-lazy.js')],
  ['subagent-viewer.js', lazyTarget('classic-lazy.js')],
  ['delivered-image.js', lazyTarget('delivered-image-lazy.js')],
  ['code-highlight.js', lazyTarget('code-highlight-lazy.js')],
  ['composer-menus.js', lazyTarget('composer-menus-lazy.js')],
  ['composer-rails.js', lazyTarget('composer-rails-lazy.js')],
  ['failed-send-bar.js', lazyTarget('failed-send-bar-lazy.js')],
  ['image-lightbox.js', lazyTarget('image-lightbox-lazy.js')],
  ['markdown-image.js', lazyTarget('markdown-image-lazy.js')],
  ['queue-dock.js', lazyTarget('queue-dock-lazy.js')],
  ['session-rare-rows.js', lazyTarget('session-rare-rows-lazy.js')],
  ['text-selection-overlay.js', lazyTarget('text-selection-overlay-lazy.js')],
  ['tool-card.js', lazyTarget('tool-card-lazy.js')],
  ['deepseek-account-modal.js', lazyTarget('deepseek-account-modal-lazy.js')],
  ['upload.js', lazyTarget('upload-lazy.js')],
])

const isEagerImporter = (importer) => {
  if (!importer) return false
  const norm = toVitePath(importer)
  for (const suffix of EAGER_IMPORTERS) {
    if (norm.endsWith(`/${suffix}`)) return true
  }
  return false
}

// All ds-bot static stylesheets extracted & pre-scaled at build time into Vite's static
// CSS asset in exact original cascade order. Breaks static JS imports from main.js into
// 30+ feature modules, eliminates runtime `scaleCss()` regex CPU and synchronous `<style>`
// tag creation on cold start, and guarantees zero missing/late CSS across every modal,
// dialog, switch, panel, widget, and settings page.
const EAGER_CSS_SPECS = [
  ['ui/index.js', ['UI_CSS']],
  ['styles.js', ['SHELL_CSS']],
  ['settings-shell.js', ['SETTINGS_SHELL_CSS']],
  ['sidebar.js', ['SIDEBAR_CSS', 'RETURN_CSS']],
  ['inbox.js', ['INBOX_CSS']],
  ['styles.js', ['CONVERSATION_CSS']],
  ['paste-card.js', ['PASTE_CSS']],
  ['opening.js', ['OPENING_CSS']],
  ['user-message.js', ['USER_MESSAGE_CSS']],
  ['widget-cell.js', ['WIDGET_CSS']],
  ['changes-card.js', ['CHANGES_CSS']],
  ['handoff-card.js', ['HANDOFF_CSS']],
  ['turn-error.js', ['TURN_ERROR_CSS']],
  ['queue-dock.js', ['QUEUE_CSS']],
  ['text-annotation.js', ['ANNOTATION_CSS']],
  ['secret-card.js', ['SECRET_CSS']],
  ['session-recovery-card.js', ['SESSION_RECOVERY_CSS']],
  ['connectors.js', ['CONNECTOR_CSS']],
  ['model-menu.js', ['MODEL_CSS']],
  ['folder-menu.js', ['FOLDER_CSS']],
  ['permission-picker.js', ['PERMISSION_CSS']],
  ['bot-settings.js', ['BOT_SETTINGS_CSS']],
  ['agent-cards.js', ['AGENT_CARDS_CSS']],
  ['agent-preset-menu.js', ['AGENT_PRESET_CSS']],
  ['avatar-library.js', ['AVATAR_LIBRARY_CSS']],
  ['group-settings.js', ['GROUP_SETTINGS_CSS']],
  ['browser-pane.js', ['BROWSER_CSS']],
  ['computer.js', ['COMPUTER_CSS']],
  ['side-chat.js', ['SIDE_CSS']],
  ['side-app-styles.js', ['SIDE_APP_CSS']],
  ['goal.js', ['GOAL_CSS']],
  ['task-board.js', ['TASK_CSS']],
  ['group-delegations.js', ['DELEGATIONS_CSS']],
  ['learning-card.js', ['LEARNING_CSS']],
  ['schedules.js', ['SCHEDULE_CSS']],
  ['feedback.js', ['FEEDBACK_CSS']],
  ['privacy-page.js', ['PRIVACY_CSS']],
  ['member-status.js', ['MEMBER_CSS']],
  ['group-activity.js', ['GROUP_ACTIVITY_CSS']],
  ['approval-card.js', ['APPROVAL_CARD_CSS']],
  ['worker-view.js', ['WORKER_CSS']],
]

const VIRTUAL_EAGER_CSS_ID = 'virtual:ds-bot-eager.css'
const RESOLVED_EAGER_CSS_ID = '\0virtual:ds-bot-eager.css'

async function extractEagerCss() {
  const entry = EAGER_CSS_SPECS
    .map(([file, names], i) => `import { ${names.join(', ')} } from ${JSON.stringify(toVitePath(resolve(clientDir, file)))}; export const _${i} = [${names.join(', ')}];`)
    .join('\n')
  const result = await esbuild({
    stdin: { contents: entry, resolveDir: clientDir, loader: 'js' },
    bundle: true,
    metafile: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    treeShaking: true,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/*', 'qrcode-generator', '@dagrejs/dagre', 'jsonrepair', '@xyflow/react', 'mafs', 'maplibre-gl'],
    plugins: [{
      name: 'stub-deep-view-react',
      setup(bundler) {
        bundler.onResolve({ filter: /deep-view\/react\.js$/ }, args => ({ path: args.path, external: true }))
      },
    }],
  })
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter(p => !p.startsWith('<'))
  const stub = new Proxy(() => null, {
    get: (_target, key) => (key === '__esModule' ? true : key === 'DEEP_VIEW_CSS' ? DEEP_VIEW_CSS : stub),
  })
  const mod = { exports: {} }
  runInNewContext(result.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: () => stub,
    console,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    RegExp,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Symbol,
    Promise,
    JSON,
    Date,
    Intl,
    navigator: { userAgent: '', platform: '' },
    window: undefined,
    document: undefined,
  })
  const parts = []
  for (let i = 0; i < EAGER_CSS_SPECS.length; i += 1) {
    for (const css of mod.exports[`_${i}`]) {
      if (typeof css === 'string' && css.trim() !== '') parts.push(scaleCss(css))
    }
  }
  return { css: parts.join('\n'), inputs }
}

const dsBotEagerCss = {
  name: 'ds-bot-eager-css',
  resolveId(id) {
    if (id === VIRTUAL_EAGER_CSS_ID) return RESOLVED_EAGER_CSS_ID
    return null
  },
  async load(id) {
    if (id !== RESOLVED_EAGER_CSS_ID) return null
    const { css, inputs } = await extractEagerCss()
    for (const input of inputs) this.addWatchFile(toVitePath(resolve(process.cwd(), input)))
    return css
  },
}

// The plugin's Bot views take DSH's interface primitives from one module; the window does
// not load DSH's interface, so its own module stands in for that one. Settings entry/pages
// and cold-start optional modules also alias to React.lazy wrappers in the desktop build
// while staying static in the plugin bundle. Bare packages imported by ../ds-bot/src/client/
// resolve from app/node_modules so CI packaging works without a separate ds-bot install.
// DSH 0.3.0 moved browser entries of `@deepseek-ai/dsh-client-ui-primitives` and
// `@deepseek-ai/dsh-client-ui-slots` onto their `/client` subpath (which are runtime
// `window.__ModuleLoader__.load(...)` scripts with zero ESM exports) while keeping
// the package root as a Node Host plugin stub. Resolve both via lazy bridge entry
// specifiers (`./dsh-client-primitives-entry.js` and `./dsh-client-slots-entry.js`)
// instead of bare package aliases so they execute ONLY after `createDshClientLoader()`
// installs `__ModuleLoader__`, while preserving direct ESM exports on DSH 0.2.2-rc.5.
const dshClientPrimitivesReal = resolveDshClientEntry('@deepseek-ai/dsh-client-ui-primitives')
const dshClientSlotsReal = tryResolveDshClientEntry('@deepseek-ai/dsh-client-ui-slots')
const normalizeTargetMap = (entries, sep = nativeSep) => new Map(
  Array.from(entries, ([key, target]) => [key, toVitePath(target, sep)]),
)

const parentDirOf = (p) => {
  const idx = p.lastIndexOf('/')
  return idx > 0 ? p.slice(0, idx) : ''
}

export function createOwnPrimitivesPlugin(paths = {}) {
  const sep = paths.sep ?? nativeSep
  const normPath = (p) => toVitePath(p, sep)
  const primitivesPath = normPath(paths.primitives ?? primitives)
  const appUiSrcDir = normPath(paths.uiSrcDir ?? (paths.primitives ? parentDirOf(primitivesPath) : uiSrcDir)).replace(/\/+$/, '')
  const shimsPath = normPath(paths.dshPrimitivesShims ?? dshPrimitivesShims)
  const settingsEntryPath = normPath(paths.lazySettingsEntry ?? lazySettingsEntry)
  const settingsPagesPath = normPath(paths.lazySettingsPages ?? lazySettingsPages)
  const realPrimitivesPath = normPath(paths.dshClientPrimitivesReal ?? dshClientPrimitivesReal)
  const rawRealSlotsPath = paths.dshClientSlotsReal !== undefined ? paths.dshClientSlotsReal : dshClientSlotsReal
  const realSlotsPath = rawRealSlotsPath ? normPath(rawRealSlotsPath) : null
  const resolvedBare = normalizeTargetMap(paths.appResolved ?? appResolved, sep)
  const scopedLazy = normalizeTargetMap(paths.scopedLazyAliases ?? SCOPED_LAZY_ALIASES, sep)
  const uiLazy = normalizeTargetMap(paths.uiLazyAliases ?? UI_LAZY_ALIASES, sep)
  const anserShimId = `${shimsPath}?anser`

  return {
    name: 'ds-bot-primitives',
    enforce: 'pre',
    resolveId(source, importer) {
      const norm = normPath(source)
      const imp = normPath(importer)
      const fromClient = imp.includes('/ds-bot/src/client/')
      const fromUi = imp.startsWith(`${appUiSrcDir}/`) && !imp.startsWith(`${appUiSrcDir}/lazy-client/`)
      const impDir = parentDirOf(imp)
      if ((norm === './dsh-primitives.js' && fromClient)
        || norm.endsWith('/ds-bot/src/client/dsh-primitives.js')) return primitivesPath
      if ((norm === './settings-entry.js' && fromClient)
        || norm.endsWith('/ds-bot/src/client/settings-entry.js')) return settingsEntryPath
      if ((norm === './settings-pages.js' && fromClient)
        || norm.endsWith('/ds-bot/src/client/settings-pages.js')) return settingsPagesPath
      if (norm === './dsh-client-primitives-entry.js' || norm === `${appUiSrcDir}/dsh-client-primitives-entry.js`) {
        return realPrimitivesPath
      }
      if (realSlotsPath && (norm === './dsh-client-slots-entry.js' || norm === `${appUiSrcDir}/dsh-client-slots-entry.js`)) {
        return realSlotsPath
      }
      const fromDshPrimitives = imp.includes('/@deepseek-ai/dsh-client-ui-primitives/')
      if (fromDshPrimitives && (DSH_PRIMITIVES_SHIMMED_IMPORTS.has(norm) || norm.startsWith('@shikijs/langs/'))) {
        if (norm === 'anser') return anserShimId
        return shimsPath
      }
      if (isEagerImporter(imp)) {
        for (const [suffix, target] of scopedLazy) {
          if (
            (norm === `./${suffix}` && fromClient)
            || (norm === `../${suffix}` && impDir.endsWith('/ds-bot/src/client/team-core'))
            || norm.endsWith(`/ds-bot/src/client/${suffix}`)
          ) {
            return target
          }
        }
        if (fromUi) {
          for (const [suffix, target] of uiLazy) {
            if ((norm === `./${suffix}` && impDir === appUiSrcDir) || norm === `${appUiSrcDir}/${suffix}`) return target
          }
        }
      }
      return resolvedBare.get(norm) ?? null
    },
    load(id) {
      if (normPath(id) === anserShimId) {
        return `import { Anser } from ${JSON.stringify(shimsPath)}\nexport default Anser\n`
      }
      return null
    },
  }
}

const ownPrimitives = createOwnPrimitivesPlugin()

// Shared client code that no first screen uses. A module goes into a chunk whole, so these
// parts are files of their own, and `icons.js`, `motion.js` and `ui/deep-view.js` re-export
// them. A re-export counts as an import of the start code, so without a chunk of their own
// they would load at start. `npm run first-load` lists what else could move here.
const ON_DEMAND_CLIENT = /ds-bot[\\/]src[\\/]client[\\/](?:icons-more|motion-controls|ui[\\/]deep-view-row)\.js$/

// The window loads the build from the app's own scheme, so asset paths stay relative.
export default defineConfig({
  root: toVitePath(fileURLToPath(new URL('./ui', import.meta.url))),
  base: './',
  plugins: [ownPrimitives, dsBotEagerCss, scaleAppCss, markdownParseOnly],
  // The Bot views come from the plugin's interface code in ../ds-bot, which has no React
  // of its own.
  resolve: { dedupe: ['react', 'react-dom'] },
  // Code-split heavy vendor, locale, and on-demand page chunks cleanly for fast startup,
  // while consolidating tiny eager runtime helpers so cold start avoids HTTP request fan-out.
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2048,
    rolldownOptions: {
      treeshake: { moduleSideEffects: [{ test: ON_DEMAND_CLIENT, sideEffects: false }] },
      output: {
        codeSplitting: {
          // `$initial`: a group for the first load takes only what the start code imports.
          groups: [
            { name: 'ds-bot-on-demand', test: ON_DEMAND_CLIENT, includeDependenciesRecursively: false, priority: 40 },
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'vendor-markdown', test: /node_modules[\\/](react-markdown|remark-|rehype-|micromark(?!-util-symbol[\\/]lib[\\/]types\.js)|mdast-|hast-|unist-|unified|vfile|property-information|comma-separated-tokens|space-separated-tokens)/, priority: 25 },
            { name: 'vendor-xterm', test: /node_modules[\\/]@xterm[\\/]/, priority: 24 },
            { name: 'vendor-xyflow', test: /node_modules[\\/]@xyflow[\\/]/, priority: 24 },
            { name: 'vendor-mafs', test: /node_modules[\\/]mafs[\\/]/, priority: 24 },
            { name: 'vendor-maplibre', test: /node_modules[\\/]maplibre-gl[\\/]/, priority: 24 },
            { name: 'vendor-deep-view', test: /node_modules[\\/](@dagrejs[\\/]dagre|jsonrepair)[\\/]/, priority: 23 },
            {
              name: 'ds-bot-core',
              tags: ['$initial'],
              test: /ds-bot[\\/]src[\\/](?:client[\\/](?:api|rpc-error|sources|storage|enter-key|draft-keep|diagnostics|i18n|text|icons|line-icon|inks|motion|springs|effects|overlay-hooks|popup-ownership|shortcuts-model|sidebar-order|style-install|css-scale|frame-layout|chat-room|cell-empty|memo|lru|reaction-key|message-jump|fold|turn-reasoning|session-mentions|characters|mark-states|mark|reload-action|image-cache|request-registry|transcript-tail|approval-match|ui[\\/](?:file-rows|layers|hover|scroll-fade|index))|shared[\\/](?:mentions|assistant-text|conversation-order|appearance|secret-mask|presented-files|meta-tools|inks|lru|characters|mark-states))\.js$/,
              priority: 15,
            },
            {
              name: 'ui-primitives',
              tags: ['$initial'],
              test: /app[\\/]ui[\\/]src[\\/](?:primitives|json-block|retryable-lazy|error-boundary)\.js$/,
              priority: 14,
            },
          ],
        },
      },
    },
  },
})
