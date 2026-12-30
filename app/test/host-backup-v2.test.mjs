import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { backupLegacyStorageUnits } from '../src/host.mjs'

test('backupLegacyStorageUnits snapshots pre-v3 workspace and schedule storage once without clobbering', (t) => {
  const dshHome = mkdtempSync(join(tmpdir(), 'ds-bot-v2-bak-'))
  t.after(() => rmSync(dshHome, { recursive: true, force: true }))

  // Missing storages directory is a clean no-op.
  assert.deepEqual(backupLegacyStorageUnits(dshHome), [])

  const storagesDir = join(dshHome, 'storages')
  mkdirSync(storagesDir, { recursive: true })
  const wsPath = join(storagesDir, 'workspace.json')
  const schedPath = join(storagesDir, 'schedule.json')
  const v2Workspace = JSON.stringify({ unit: { name: 'workspace', version: 2 }, global: null, tables: { workspaces: { w1: { id: 'w1', path: '/tmp/a' } } } })
  const v2Schedule = JSON.stringify({ unit: { name: 'schedule', version: 2 }, global: null, tables: { jobs: {} } })
  writeFileSync(wsPath, v2Workspace)
  writeFileSync(schedPath, v2Schedule)

  const created = backupLegacyStorageUnits(dshHome)
  assert.deepEqual(created.sort(), [`${schedPath}.v2.bak`, `${wsPath}.v2.bak`].sort())
  assert.equal(readFileSync(`${wsPath}.v2.bak`, 'utf8'), v2Workspace)
  assert.equal(readFileSync(`${schedPath}.v2.bak`, 'utf8'), v2Schedule)

  // Calling a second time never overwrites the original v2 snapshot even if the live file changes.
  writeFileSync(wsPath, JSON.stringify({ unit: { name: 'workspace', version: 2 }, global: null, tables: { workspaces: { w2: { id: 'mutated' } } } }))
  assert.deepEqual(backupLegacyStorageUnits(dshHome), [])
  assert.equal(readFileSync(`${wsPath}.v2.bak`, 'utf8'), v2Workspace)
})

test('backupLegacyStorageUnits skips v3 storage files and corrupt JSON without throwing', (t) => {
  const dshHome = mkdtempSync(join(tmpdir(), 'ds-bot-v3-skip-'))
  t.after(() => rmSync(dshHome, { recursive: true, force: true }))

  const storagesDir = join(dshHome, 'storages')
  mkdirSync(storagesDir, { recursive: true })
  const wsPath = join(storagesDir, 'workspace.json')
  const schedPath = join(storagesDir, 'schedule.json')
  writeFileSync(wsPath, JSON.stringify({ unit: { name: 'workspace', version: 3 }, global: null, tables: { workspaces: {} } }))
  writeFileSync(schedPath, '{not valid json')

  assert.deepEqual(backupLegacyStorageUnits(dshHome), [])
  assert.equal(existsSync(`${wsPath}.v2.bak`), false)
  assert.equal(existsSync(`${schedPath}.v2.bak`), false)
})

test('Desktop engine/cordis.patch.yml locks auxiliary-model, session-search-sqlite, and disables session-environment', () => {
  const patch = readFileSync(new URL('../engine/cordis.patch.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  assert.match(patch, /- id: auxiliary-model\n\s+config:\n\s+model: automatic\n\s+candidates: \[\]/)
  for (const slot of ['auxiliary-model-session-title', 'auxiliary-model-timeline-report', 'auxiliary-model-translation', 'auxiliary-model-auto-review']) {
    assert.match(patch, new RegExp(`- id: ${slot}\\n\\s+config:\\n\\s+model: primary`))
  }
  assert.match(patch, /- id: session-search-sqlite\n\s+config:\n\s+warmup: false/)
  assert.match(patch, /- id: session-environment\n\s+disabled: true/)
  assert.match(patch, /- id: authentication-token\n\s+name: '@deepseek-ai\/dsh-host-authentication-token'/)
})
