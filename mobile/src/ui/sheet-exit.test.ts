import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { afterSheets, sheetUp } from './sheet-exit.ts'

test('what a sheet leads to waits until every sheet window is gone, and runs once', () => {
  const ran: string[] = []
  afterSheets(() => ran.push('none up'))
  assert.deepEqual(ran, ['none up'])
  const first = sheetUp()
  const second = sheetUp()
  afterSheets(() => ran.push('page'))
  first(); first()
  assert.deepEqual(ran, ['none up'], 'a second call for the same window does not count for the other')
  second()
  assert.deepEqual(ran, ['none up', 'page'])
  sheetUp()()
  assert.deepEqual(ran, ['none up', 'page'])
})

test('one that fails neither stops the others nor goes unseen', t => {
  const later: (() => void)[] = []
  t.mock.method(globalThis, 'setTimeout', ((run: () => void) => { later.push(run) }) as never)
  const ran: string[] = []
  const gone = sheetUp()
  afterSheets(() => { throw new Error('broken') })
  afterSheets(() => ran.push('page'))
  gone()
  assert.deepEqual(ran, ['page'])
  assert.equal(later.length, 1)
  assert.throws(() => later[0]!(), /broken/)
})

test('the app changes language, which rebuilds every page, only once the picker has gone', () => {
  const settings = readFileSync(new URL('../screens/Settings.tsx', import.meta.url), 'utf8')
  assert.match(settings, /label=\{t\('Language'\)\}[^\n]*onPick=\{next => afterSheets\(\(\) => \{ set\('lang', next\); setLang\(next\)/)
})
