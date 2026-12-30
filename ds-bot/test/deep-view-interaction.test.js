import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { groupedText } from '../src/deep-view/core.js'
import { stepListFocus } from '../src/deep-view/option-keys.js'
import { mathStyles } from '../src/deep-view/react/math-styles.js'
import { richStyles } from '../src/deep-view/react/rich-styles.js'

const row = (extra = {}) => ({ tagName: 'BUTTON', focused: 0, focus() { this.focused += 1 }, ...extra })
const press = (rows, at, key, extra = {}) => {
  let prevented = false
  const moved = stepListFocus({ key, target: rows[at], currentTarget: { querySelectorAll: () => rows }, preventDefault: () => { prevented = true }, ...extra }, 'button')
  assert.equal(prevented, moved)
  return rows.findIndex(item => item.focused > 0)
}

test('arrow keys, Home and End walk the rows and wrap around', () => {
  const rows = () => [row(), row(), row()]
  assert.equal(press(rows(), 0, 'ArrowDown'), 1)
  assert.equal(press(rows(), 0, 'ArrowUp'), 2)
  assert.equal(press(rows(), 2, 'ArrowDown'), 0)
  assert.equal(press(rows(), 2, 'Home'), 0)
  assert.equal(press(rows(), 0, 'End'), 2)
  assert.equal(press(rows(), 0, 'ArrowDown', { metaKey: true }), -1)
  assert.equal(press(rows(), 0, 'a'), -1)
})

test('a text row keeps the arrows until its caret is at the edge', () => {
  const rows = caret => [row(), row({ tagName: 'INPUT', value: 'abc', selectionStart: caret, selectionEnd: caret })]
  assert.equal(press(rows(1), 1, 'ArrowUp'), -1)
  assert.equal(press(rows(1), 1, 'Home'), -1)
  assert.equal(press(rows(0), 1, 'ArrowUp'), 0)
  assert.equal(press(rows(3), 1, 'ArrowDown'), 0)
  assert.equal(press(rows(3), 1, 'ArrowDown', { nativeEvent: { isComposing: true } }), -1)
})

test('a settled card repeats a number the way the open card printed it', () => {
  assert.equal(groupedText(3300), '3,300')
  assert.equal(groupedText(0.1 + 0.2), '0.3')
  assert.equal(groupedText('3300'), '3300')
  assert.equal(groupedText(undefined), '')
})

test('scrolling over a graph, a map or a plot scrolls the page', () => {
  const read = name => readFileSync(new URL(`../src/deep-view/react/${name}.jsx`, import.meta.url), 'utf8')
  const flow = read('flow')
  // The library takes the wheel unless both are off.
  assert.match(flow, /zoomOnScroll=\{false\}/)
  assert.match(flow, /preventScrolling=\{false\}/)
  assert.match(read('map'), /cooperativeGestures: true/)
  assert.match(richStyles, /\.react-flow__pane \{ touch-action: pan-x pan-y; \}/)
  assert.match(mathStyles, /:not\(\[data-pan\]\) \.MafsView \{ touch-action: auto; \}/)
})

test('arrow keys pass through a typed answer without picking it', () => {
  const widget = readFileSync(new URL('../src/deep-view/react/widget.jsx', import.meta.url), 'utf8')
  const own = widget.slice(widget.indexOf('className="dvui-input dvui-custom-input"'), widget.indexOf('{activeCustom.length > 0 ? <span'))
  assert.doesNotMatch(own, /onFocus/)
  assert.match(own, /onClick=\{chooseCustom\}/)
  assert.match(own, /customTrimmed !== '' && !customSelected\) \{ chooseCustom\(\); return \}/)
})
