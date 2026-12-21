import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// npm does not install a file: dependency's dependencies, so the app declares
// the Deep View engine dependencies itself. Each version must track ds-bot.
test('the app carries the deep-view engine dependency versions ds-bot requires', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const app = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const dsbot = JSON.parse(readFileSync(join(root, '..', 'ds-bot', 'package.json'), 'utf8'))
  for (const pkg of ['@dagrejs/dagre', 'jsonrepair']) {
    assert.ok(dsbot.dependencies[pkg], `ds-bot dependencies must declare ${pkg}`)
    assert.equal(app.dependencies[pkg], dsbot.dependencies[pkg], pkg)
  }
  for (const pkg of ['@xyflow/react', 'mafs', 'maplibre-gl']) {
    assert.ok(dsbot.devDependencies[pkg], `ds-bot devDependencies must declare ${pkg}`)
    assert.equal(app.devDependencies[pkg], dsbot.devDependencies[pkg], pkg)
  }
})
