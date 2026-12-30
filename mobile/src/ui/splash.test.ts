import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { palette } from './tokens-core.ts'

const mobile = join(import.meta.dirname, '..', '..')
const read = (file: string) => JSON.parse(readFileSync(join(mobile, file), 'utf8'))

test('the native splash hands over to the Boot screen colors in light and dark', () => {
  const { expo } = read('app.json')
  const entry = expo.plugins.find((plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-splash-screen')
  assert.ok(entry, 'without the plugin Android 12+ shows its default splash screen')
  const splash = entry[1]
  assert.equal(splash.backgroundColor, palette(false).main)
  assert.equal(splash.dark.backgroundColor, palette(true).main)
  assert.equal(expo.userInterfaceStyle, 'automatic')
  assert.ok(existsSync(join(mobile, splash.image)))
  // Android places the image on a 288dp canvas; a wider one is cut off.
  assert.ok(splash.imageWidth <= 288)
  assert.ok(read('package.json').dependencies['expo-splash-screen'])
})
