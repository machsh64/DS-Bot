import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as acorn from 'acorn'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const repoDir = fileURLToPath(new URL('../..', import.meta.url))
const distDir = join(appDir, 'ui/dist')

function staticChunkImports(assetRelPath) {
  const fullPath = join(distDir, assetRelPath)
  if (!existsSync(fullPath)) return []
  const ast = acorn.parse(readFileSync(fullPath, 'utf8'), {
    ecmaVersion: 'latest',
    sourceType: 'module',
  })
  const baseDir = dirname(assetRelPath).replaceAll('\\', '/')
  const out = []
  for (const node of ast.body) {
    let spec = null
    if (node.type === 'ImportDeclaration') spec = node.source?.value
    else if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) spec = node.source.value
    if (typeof spec === 'string' && spec.startsWith('.')) {
      out.push(posix.normalize(posix.join(baseDir, spec)))
    }
  }
  return out
}

function collectStaticClosure(roots) {
  const paths = new Map()
  const queue = []
  for (const root of roots) {
    if (paths.has(root)) continue
    paths.set(root, [root])
    queue.push(root)
  }
  while (queue.length > 0) {
    const current = queue.shift()
    const chain = paths.get(current)
    for (const next of staticChunkImports(current)) {
      if (paths.has(next)) continue
      paths.set(next, [...chain, next])
      queue.push(next)
    }
  }
  return paths
}

function newestMtimeMs(target) {
  const st = statSync(target)
  if (!st.isDirectory()) return st.mtimeMs
  let newest = st.mtimeMs
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue
    const child = newestMtimeMs(join(target, entry.name))
    if (child > newest) newest = child
  }
  return newest
}

function ensureFreshDist() {
  const htmlPath = join(distDir, 'index.html')
  let stale = !existsSync(htmlPath)
  if (!stale) {
    const builtAt = statSync(htmlPath).mtimeMs
    const inputs = [
      join(appDir, 'vite.config.js'),
      join(appDir, 'ui/index.html'),
      join(appDir, 'ui/src'),
      join(repoDir, 'ds-bot/src/client'),
      join(repoDir, 'ds-bot/src/deep-view'),
      join(repoDir, 'ds-bot/src/shared'),
    ]
    stale = inputs.some(input => existsSync(input) && newestMtimeMs(input) > builtAt)
  }
  if (stale) {
    execFileSync(process.execPath, [join(appDir, 'node_modules/vite/bin/vite.js'), 'build'], {
      cwd: appDir,
      stdio: 'pipe',
    })
  }
}

test('built ui/dist stays within eager JS budget, extracts ds-bot CSS into static stylesheet, and splits optional lazy chunks', () => {
  ensureFreshDist()
  const html = readFileSync(join(distDir, 'index.html'), 'utf8')
  const assetRefs = [...html.matchAll(/(?:src|href)="\.\/assets\/([^"]+)"/g)].map(m => m[1])
  const eagerJs = assetRefs.filter(name => name.endsWith('.js'))
  const eagerCss = assetRefs.filter(name => name.endsWith('.css'))

  assert.ok(eagerJs.length > 0 && eagerJs.length <= 12, `expected <= 12 eager JS files, got ${eagerJs.length}: ${eagerJs.join(', ')}`)
  assert.equal(eagerCss.length, 1, `expected 1 consolidated eager CSS file, got ${eagerCss.length}`)

  // A chunk that index.html does not list still loads at start when a listed one imports it.
  const startJs = [...collectStaticClosure(eagerJs.map(name => `assets/${name}`)).keys()]
  const totalEagerJsBytes = startJs.reduce((sum, file) => sum + statSync(join(distDir, file)).size, 0)
  const eagerJsBudgetKiB = 1350
  assert.ok(
    totalEagerJsBytes < eagerJsBudgetKiB * 1024,
    `eager JS budget regression: ${(totalEagerJsBytes / 1024).toFixed(1)} KiB (must stay < ${eagerJsBudgetKiB} KiB); run "npm run first-load" in app/ to see what loads at start and what could load on demand`,
  )

  const cssText = readFileSync(join(distDir, 'assets', eagerCss[0]), 'utf8')
  assert.match(cssText, /\.bt-leftcol/, 'build-time extracted ds-bot sidebar CSS must live in static index.css')
  assert.match(cssText, /\.bt-bubble/, 'build-time extracted ds-bot conversation CSS must live in static index.css')

  const allAssets = readdirSync(join(distDir, 'assets'))
  for (const prefix of ['settings-', 'right-panel-', 'browser-pane-', 'bot-browsers-', 'classic-adapter-', 'deep-view-', 'engine-settings-bridge-', 'mouse-navigation-', 'live-', 'model-menu-', 'secret-card-', 'session-recovery-card-', 'connectors-', 'goal-', 'member-status-', 'widget-cell-', 'computer-', 'learning-card-', 'questions-', 'approval-tail-', 'agent-badge-', 'image-lightbox-', 'queue-dock-', 'failed-send-bar-', 'side-app-card-', 'reload-recovery-', 'classic-session-ui-', 'feedback-', 'text-annotation-', 'turn-error-', 'btw-', 'speech-', 'tool-card-', 'deepseek-account-modal-', 'notification-watcher-', 'dsh-session-services-', 'ds-bot-on-demand-']) {
    assert.ok(
      allAssets.some(f => f.startsWith(prefix) && f.endsWith('.js')),
      `expected lazy chunk starting with "${prefix}" in ui/dist/assets/`,
    )
    assert.ok(
      !startJs.some(f => f.startsWith(`assets/${prefix}`)),
      `lazy chunk "${prefix}" loads at start`,
    )
  }
  const termChunk = allAssets.find(f => f.startsWith('workspace-terminal-') && f.endsWith('.js'))
  assert.ok(termChunk, 'expected workspace-terminal lazy chunk in ui/dist/assets/')
  const termSource = readFileSync(join(distDir, 'assets', termChunk), 'utf8')
  assert.doesNotMatch(termSource, /shortcuts-[^"'\s]+\.js/, 'workspace-terminal chunk must not import ShortcutsDialog chunk')
})

test('desktop first-load eager bundle excludes non-English locales, xterm, and on-demand Settings pages', () => {
  ensureFreshDist()
  const html = readFileSync(join(distDir, 'index.html'), 'utf8')
  const eagerFiles = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)].map(match => match[1])
  const eagerJs = eagerFiles.filter(file => file.endsWith('.js'))
  assert.ok(eagerJs.length > 0, 'index.html should reference at least one eager JS asset')

  const forbiddenEagerPatterns = [
    /^assets\/ds-bot-locales-/,
    /^assets\/(?:zh|zh-tw|ja|ko|es|fr|de)-/,
    /^assets\/vendor-xterm-/,
    /^assets\/vendor-deep-view-/,
    /^assets\/vendor-xyflow-/,
    /^assets\/vendor-mafs-/,
    /^assets\/vendor-maplibre-/,
    /^assets\/workspace-terminal-/,
    /^assets\/settings-/,
    /^assets\/usage-page-/,
    /^assets\/providers-page-/,
    /^assets\/plugins-page-/,
    /^assets\/engine-settings-/,
  ]
  const staticClosure = collectStaticClosure(eagerJs)
  for (const [file, chain] of staticClosure) {
    for (const pattern of forbiddenEagerPatterns) {
      assert.doesNotMatch(
        file,
        pattern,
        `eager static import closure must not include ${file} (static chain: ${chain.join(' -> ')})`,
      )
    }
  }

  // Verify the eager JS static closure itself does not inline non-English locale dictionaries or xterm.
  // Use full UI translation prompts rather than short product terms that can also appear in release notes.
  let eagerCode = ''
  for (const file of staticClosure.keys()) eagerCode += readFileSync(join(distDir, file), 'utf8')
  assert.doesNotMatch(eagerCode, /切换到自动审批？/, 'zh dictionary must not be inlined in eager JS')
  assert.doesNotMatch(eagerCode, /自動審批/, 'zh-TW dictionary must not be inlined in eager JS')
  assert.doesNotMatch(eagerCode, /自動レビュー|自動承認/, 'ja dictionary must not be inlined in eager JS')
  assert.doesNotMatch(eagerCode, /자동 검토/, 'ko dictionary must not be inlined in eager JS')
  assert.doesNotMatch(eagerCode, /Revisión automática/, 'es dictionary must not be inlined in eager JS')
  assert.doesNotMatch(eagerCode, /Vérification automatique/, 'fr dictionary must not be inlined in eager JS')
  assert.doesNotMatch(eagerCode, /Automatische Prüfung/, 'de dictionary must not be inlined in eager JS')
  assert.doesNotMatch(eagerCode, /xterm-screen/, 'xterm runtime must not be inlined in eager JS')

  // Verify all split lazy chunks were emitted in assets/.
  const allAssets = readdirSync(join(distDir, 'assets'))
  for (const prefix of ['zh-', 'ja-', 'ko-', 'es-', 'fr-', 'de-', 'vendor-xterm-', 'workspace-terminal-', 'settings-', 'usage-page-', 'providers-page-', 'plugins-page-', 'engine-settings-']) {
    assert.ok(allAssets.some(name => name.startsWith(prefix) && name.endsWith('.js')), `expected lazy chunk starting with ${prefix}`)
  }
  const zhChunk = allAssets.find(name => name.startsWith('zh-') && !name.startsWith('zh-tw-') && name.endsWith('.js'))
  assert.match(readFileSync(join(distDir, 'assets', zhChunk), 'utf8'), /切换到自动审批？/, 'zh canary must exist in lazy zh chunk')
})
