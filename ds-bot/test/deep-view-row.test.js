import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeepViewFileRows, DeepViewRow } from '../src/client/ui/deep-view.js'

const row = props => renderToStaticMarkup(h(DeepViewRow, { label: 'Write', ...props }))

test('a row says Running, Error or how long it took', () => {
  assert.match(row({ phase: 'start' }), /dsb-tool-state">Running</)
  assert.match(row({ phase: 'result', isError: true }), /dsb-tool-state">Error</)
  assert.match(row({ phase: 'result', duration: '2s' }), /dsb-tool-time">2s</)
})

test('file rows name each file', () => {
  const files = [{ id: 'a', path: 'notes/a.md', name: 'a.md' }, { id: 'b', path: 'b.txt', name: 'b.txt' }]
  const html = renderToStaticMarkup(h(DeepViewFileRows, { files }))
  assert.match(html, /a\.md/)
  assert.match(html, /b\.txt/)
})
