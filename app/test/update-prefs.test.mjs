// Auto-update preference persistence under userData.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { defaultUpdateChannel, normalizeUpdateChannel, readAutoUpdate, readUpdatePrefs, writeAutoUpdate, writeUpdateChannel, writeUpdatePrefs } from '../src/update-prefs.mjs'

describe('update-prefs', () => {
  test('defaults to true when missing or unreadable, and persists false/true atomically', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-update-prefs-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'nested', 'update-prefs.json')

    assert.equal(readAutoUpdate(file), true)

    writeAutoUpdate(file, false)
    assert.equal(readAutoUpdate(file), false)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoUpdate: false })

    writeAutoUpdate(file, true)
    assert.equal(readAutoUpdate(file), true)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoUpdate: true })

    writeFileSync(file, '{not json')
    assert.equal(readAutoUpdate(file), true)
  })

  test('persists update channel independently of autoUpdate and defaults by installed version', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-update-channel-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'update-prefs.json')

    assert.equal(defaultUpdateChannel('0.4.6'), 'stable')
    assert.equal(defaultUpdateChannel('0.4.7-alpha.1'), 'alpha')
    assert.equal(normalizeUpdateChannel(' ALPHA '), 'alpha')
    assert.equal(normalizeUpdateChannel('nightly'), null)

    assert.deepEqual(readUpdatePrefs(file, '0.4.6'), { autoUpdate: true, channel: 'stable' })
    assert.deepEqual(readUpdatePrefs(file, '0.4.7-alpha.1'), { autoUpdate: true, channel: 'alpha' })

    writeUpdateChannel(file, 'alpha')
    assert.deepEqual(readUpdatePrefs(file, '0.4.6'), { autoUpdate: true, channel: 'alpha' })

    // Toggling autoUpdate must preserve the saved channel.
    writeAutoUpdate(file, false)
    assert.deepEqual(readUpdatePrefs(file, '0.4.6'), { autoUpdate: false, channel: 'alpha' })

    writeUpdateChannel(file, 'stable')
    assert.deepEqual(readUpdatePrefs(file, '0.4.7-alpha.1'), { autoUpdate: false, channel: 'stable' })

    assert.throws(() => writeUpdateChannel(file, 'beta'), /stable.*alpha/u)

    writeUpdatePrefs(file, { autoUpdate: false, channel: 'alpha' })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoUpdate: false, channel: 'alpha' })
    writeUpdatePrefs(file, { autoUpdate: true, channel: 'stable' })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { autoUpdate: true, channel: 'stable' })
    assert.throws(() => writeUpdatePrefs(file, { autoUpdate: false, channel: 'nightly' }), /stable.*alpha/u)
  })
})
