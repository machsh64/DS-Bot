import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rowClock, setLang, t } from './i18n.ts'

test('a chat row says when in as few characters as the distance needs', context => {
  context.after(() => setLang('system'))
  const now = new Date(2026, 11, 25, 15, 0).getTime()
  const at = (...date: [number, number, number, number, number]) => rowClock(new Date(...date).getTime(), now)
  setLang('en')
  assert.match(at(2026, 11, 25, 9, 5), /9:05/)
  assert.equal(at(2026, 11, 24, 23, 59), 'Yesterday', 'the calendar day counts, not 24 hours')
  assert.equal(at(2026, 11, 21, 9, 0), 'Mon')
  assert.equal(at(2026, 10, 1, 9, 0), 'Nov 1')
  assert.equal(at(2025, 10, 1, 9, 0), '2025/11/1')
  setLang('zh')
  assert.equal(at(2026, 11, 24, 9, 0), '昨天')
  assert.equal(at(2026, 11, 21, 9, 0), '周一')
  assert.equal(at(2026, 10, 1, 9, 0), '11月1日')
})

test('words the desktop uses in another sense keep the phone meaning in Chinese', () => {
  setLang('zh')
  try {
    const words = ['Files', 'Active', 'Blocked', 'Month', 'Steps', 'System', 'Private', 'Status']
    assert.deepEqual(words.map(word => t(word)), ['文件', '已启用', '已拦截', '本月', '步数', '跟随系统', '私有', '状态'])
  } finally { setLang('system') }
})
