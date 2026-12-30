import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { createUiPluginsResource, discoverUiPlugins } from '../engine/ui-plugins.js'

const PRIMITIVES = '@deepseek-ai/dsh-client-ui-primitives'

test('discovery skips built-in seeds without a lib directory', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-ui-seed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manifest = join(root, 'package.json')
  writeFileSync(manifest, JSON.stringify({ name: PRIMITIVES }))
  const discover = () => discoverUiPlugins({ resolveSeedPackage: () => manifest })

  assert.equal((await discover()).roots.has(PRIMITIVES), false)
  writeFileSync(join(root, 'lib'), '')
  assert.equal((await discover()).roots.has(PRIMITIVES), false)
})

test('built-in DSH client seeds are served from package lib/ for chunks and fonts', async () => {
  let installed = true
  try {
    import.meta.resolve(`${PRIMITIVES}/package.json`)
  } catch {
    installed = false
  }
  const snapshot = await discoverUiPlugins({})
  if (!installed) {
    assert.equal(snapshot.roots.has(PRIMITIVES), false)
    return
  }
  const root = snapshot.roots.get(PRIMITIVES)
  assert.ok(root, 'primitives package lib must be a file root')
  assert.equal(root.rootDir.endsWith(`${sep}lib`) || root.rootDir.endsWith('/lib'), true)
  assert.equal(snapshot.plugins.some(plugin => plugin.packageName === PRIMITIVES), false)

  const resource = createUiPluginsResource({
    getSnapshot: async () => snapshot,
    authorizeRequest: () => undefined,
  })
  const id = encodeURIComponent(PRIMITIVES)
  const entry = await resource(new Request(`http://127.0.0.1/api/ui-plugins/files/${id}/client.js`))
  assert.equal(entry.status, 200)
  assert.match(await entry.text(), /__ModuleLoader__/)
  const chunk = await resource(new Request(`http://127.0.0.1/api/ui-plugins/files/${id}/client.javascript.js`))
  assert.equal(chunk.status, 200)
  assert.match(await chunk.text(), /__ModuleLoader__|exports/)

  const fontsDir = join(root.rootDir, 'assets/vendor/katex/dist/fonts')
  if (existsSync(fontsDir)) {
    const font = readdirSync(fontsDir).find(name => name.endsWith('.woff2'))
    assert.ok(font, 'KaTeX woff2 font')
    const fontRes = await resource(new Request(
      `http://127.0.0.1/api/ui-plugins/files/${id}/assets/vendor/katex/dist/fonts/${font}`,
    ))
    assert.equal(fontRes.status, 200)
    assert.equal(fontRes.headers.get('content-type'), 'font/woff2')
  }
})
