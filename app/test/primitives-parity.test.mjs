import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const DSH_PRIMITIVES = join(REPO_ROOT, 'ds-bot', 'src', 'client', 'dsh-primitives.js')
const APP_PRIMITIVES = join(REPO_ROOT, 'app', 'ui', 'src', 'primitives.js')

// App-only internal helpers / test exports that must NOT be added to dsh-primitives.js
// (the external `@deepseek-ai/dsh-client-ui-primitives` package does not export them).
const APP_ONLY_ALLOWLIST = new Set([
  'FISH_LOGO_PATH',
  'FISH_LOGO_VIEWBOX',
  'markdownUrlTransform',
])

const acorn = (() => {
  for (const anchor of [join(REPO_ROOT, 'app', 'package.json'), join(REPO_ROOT, 'ds-bot', 'dev', 'harness', 'package.json')]) {
    try { return createRequire(anchor)('acorn') } catch {}
  }
  throw new Error('primitives-parity: unable to load acorn')
})()

function exportedNames(filePath) {
  const source = readFileSync(filePath, 'utf8')
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  const names = new Set()
  for (const node of ast.body) {
    if (node.type === 'ExportAllDeclaration') {
      throw new Error(`primitives-parity: wildcard \`export *\` is forbidden in ${filePath}; use explicit named exports`)
    }
    if (node.type !== 'ExportNamedDeclaration') continue
    for (const spec of node.specifiers ?? []) {
      const name = spec.exported?.name ?? spec.exported?.value
      if (name) names.add(name)
    }
    const decl = node.declaration
    if (!decl) continue
    if (decl.id?.name) names.add(decl.id.name)
    for (const item of decl.declarations ?? []) {
      if (item.id?.name) names.add(item.id.name)
    }
  }
  return names
}

test('app/ui/src/primitives.js exports every name from ds-bot/src/client/dsh-primitives.js', () => {
  const dsh = exportedNames(DSH_PRIMITIVES)
  const app = exportedNames(APP_PRIMITIVES)
  assert.ok(dsh.size >= 15, `expected >= 15 DSH primitive exports, got ${dsh.size}`)

  const missingInApp = [...dsh].filter(name => !app.has(name)).sort()
  assert.deepEqual(
    missingInApp,
    [],
    `app/ui/src/primitives.js is missing DSH primitive exports: ${missingInApp.join(', ')}`,
  )

  const unexpectedExtras = [...app].filter(name => !dsh.has(name) && !APP_ONLY_ALLOWLIST.has(name)).sort()
  assert.deepEqual(
    unexpectedExtras,
    [],
    `app/ui/src/primitives.js added unreviewed extra exports (either align with dsh-primitives.js or justify in APP_ONLY_ALLOWLIST): ${unexpectedExtras.join(', ')}`,
  )
})
