// Scope: parses static relative ESM imports/re-exports plus string-literal dynamic `import('./...')`.
// Non-literal dynamic imports (e.g. template literals) and bare package specifiers are outside this static graph.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { formatCycle, scanModuleCycles } from '../../ds-bot/scripts/host-cycles.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const PLUGIN_ROOT = join(REPO_ROOT, 'ds-bot')
const ROOTS = [
  join(PLUGIN_ROOT, 'src', 'client'),
  join(REPO_ROOT, 'app', 'ui', 'src'),
]

test('frontend module graph (ds-bot/src/client + app/ui/src) has zero static import cycles', () => {
  const report = scanModuleCycles({ roots: ROOTS, baseDir: REPO_ROOT, pluginDir: PLUGIN_ROOT, includeDynamic: false })
  assert.ok(report.files.length >= 250, `expected >= 250 frontend modules, got ${report.files.length}`)
  assert.equal(
    report.cycles.length,
    0,
    `Circular static frontend imports detected:\n${report.cycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
})

test('frontend module graph (static + literal dynamic import) has zero cycles', () => {
  const report = scanModuleCycles({ roots: ROOTS, baseDir: REPO_ROOT, pluginDir: PLUGIN_ROOT, includeDynamic: true })
  assert.equal(
    report.cycles.length,
    0,
    `Circular frontend imports (including literal dynamic import) detected:\n${report.cycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
})
