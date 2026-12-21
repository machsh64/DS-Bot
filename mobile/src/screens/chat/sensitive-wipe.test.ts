import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createSensitiveWipeRegistry } from './sensitive-wipe.ts'

test('wipeAll fires every registered wipe, and unregistering leaves the rest', () => {
  const registry = createSensitiveWipeRegistry()
  const wiped: string[] = []
  const offA = registry.register(() => wiped.push('a'))
  registry.register(() => wiped.push('b'))
  registry.wipeAll()
  assert.deepEqual(wiped.sort(), ['a', 'b'])
  assert.equal(registry.size, 2)
  offA()
  registry.wipeAll()
  assert.deepEqual(wiped.sort(), ['a', 'b', 'b'])
  assert.equal(registry.size, 1)
})

test('one broken wipe never blocks the others', () => {
  const registry = createSensitiveWipeRegistry()
  registry.register(() => { throw new Error('dead closure') })
  let reached = false
  registry.register(() => { reached = true })
  registry.wipeAll()
  assert.equal(reached, true)
})

test('the submit and cancel paths clear the field before the call leaves', () => {
  const source = readFileSync(new URL('./pending-cards.tsx', import.meta.url), 'utf8')
  const body = source.slice(source.indexOf('export function SecretBody'), source.indexOf('export function secretTitle'))
  // Save: capture the value, clear the field, then hand it over.
  assert.match(body, /const save = \(\) => \{\s*const next = value\s*setValue\(''\)/)
  // Cancel clears before the cancel call goes out.
  assert.match(body, /const cancel = \(\) => \{\s*setValue\(''\)/)
  // Whatever the answer — a canceled unlock, a network failure — the finally empties the field again.
  assert.match(body, /finally \{\s*setValue\(''\)/)
  // The biometric/unlock cancellation is silent: no error line for a canceled prompt.
  assert.match(body, /code !== 'unlock\/canceled'/)
})

test('ChatView wires every exit path of the wipe matrix', () => {
  const chat = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  // Chat switch / computer switch / unmount: the registry dies with the chat key.
  assert.match(chat, /createSensitiveWipeRegistry, \[chatKey\]/)
  assert.match(chat, /\(\) => wipeRegistry\.wipeAll\(\), \[wipeRegistry\]/)
  // A dropped link and a reconnecting hello both wipe.
  assert.match(chat, /if \(!online\) wipeRegistry\.wipeAll\(\)/)
  assert.match(chat, /event === 'hello'\) wipeRegistry\.wipeAll\(\)/)
  // Background covers iOS inactive/background and Android background.
  assert.match(chat, /AppState\.addEventListener\('change', state => \{ if \(state !== 'active'\) wipeRegistry\.wipeAll\(\) \}\)/)
  // The web build listens to the page hiding and closing.
  assert.match(chat, /visibilitychange/)
  assert.match(chat, /pagehide/)
  // The provider wraps the screen so secret bodies can register.
  assert.match(chat, /<SensitiveWipeProvider value=\{wipeRegistry\}>/)
})

test('secret allow is fail-closed and the name chip always shows', () => {
  const source = readFileSync(new URL('./pending-cards.tsx', import.meta.url), 'utf8')
  const body = source.slice(source.indexOf('export function SecretBody'), source.indexOf('export function secretTitle'))
  // The monospace name chip renders before any input or button whenever a non-blank name exists.
  assert.match(body, /trimmedName !== '' \? <DeepViewMetaChip label=\{trimmedName\}/)
  // An allow without a non-blank name cannot be approved at all (fail-closed).
  assert.match(body, /disabled=\{busy \|\| trimmedName === ''\}/)
  // The web build cannot answer secrets at all.
  assert.match(body, /canCallEndpoint\(allow \? 'secret-allow' : 'secret-set'/)
})

test('the translation can no longer mistake an allow for a fill', () => {
  const i18n = readFileSync(new URL('../../ui/i18n.ts', import.meta.url), 'utf8')
  assert.match(i18n, /'Allow a secret': '允许使用密钥'/)
  assert.doesNotMatch(i18n, /'Allow a secret': '填写密钥'/)
})
