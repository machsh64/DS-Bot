import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { build } from 'esbuild'
import { act, createElement as h } from 'react'
import { placeView } from '../src/shared/view-in-place.js'

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const load = createRequire(import.meta.url)
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')
const { outputFiles } = await build({
  stdin: { contents: "export { WidgetCell } from './src/client/widget-cell.js'", resolveDir: PLUGIN },
  bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
})
const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: 'http://localhost/' })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? dom.window : dom.window[key] })
}
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createRoot } = await import('react-dom/client')
const host = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : () => null) })
const bundle = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(id => (id.startsWith('@deepseek-ai/') ? host : load(id)), bundle, bundle.exports)
const { WidgetCell } = bundle.exports

const metric = value => ({ type: 'metric', label: 'Done', value })
const argsOf = values => ({ text: key => (typeof values[key] === 'string' ? values[key] : undefined), value: key => values[key] })

// A page that has the host's records only when it asks for them, as DSH's own page does.
async function page(t) {
  const root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement('div')))
  t.after(() => act(() => root.unmount()))
  const asked = []
  const actions = { refreshCards: () => new Promise((resolve) => { asked.push(resolve) }) }
  let resolvedViews
  let hostViews
  const calls = []
  const draw = () => act(async () => {
    root.render(calls.map(call => h(WidgetCell, { key: call.callId, sessionId: 's1', actions, roster: { resolvedViews: { s1: resolvedViews } }, ...call, args: argsOf(call.args) })))
  })
  const container = root._internalRoot.containerInfo
  return {
    asked,
    values: () => [...container.querySelectorAll('[class*=metric-value]')].map(el => el.textContent),
    start: async (callId, args, turn = 1) => { calls.push({ callId, args, turn, done: false }); await draw() },
    settle: async (callId, revision, view) => {
      const call = calls.find(entry => entry.callId === callId)
      Object.assign(call, { done: true, revision, callTime: 1000 + revision })
      const { turn, args } = call
      hostViews = placeView(hostViews, { turn, callId, callTime: call.callTime, revision, viewId: args.view_id, baseRevision: args.base_revision, title: '', view })
      await draw()
    },
    open: async (callId, args, known) => { calls.push({ callId, args, turn: 1, done: true, ...known }); await draw() },
    answer: async () => {
      resolvedViews = hostViews
      await draw()
      await act(async () => { for (const resolve of asked.splice(0)) resolve() })
    },
    fail: () => act(async () => { for (const resolve of asked.splice(0)) resolve(Promise.reject(new Error('offline'))) }),
  }
}

test('an update never shows next to the card it changes', async (t) => {
  const { asked, values, start, settle, answer } = await page(t)
  await start('a', { view_id: 'report', view: metric('one') })
  await settle('a', 1, metric('one'))
  assert.deepEqual(values(), ['one'])
  // The next call comes before the page heard which call drew the card.
  await start('b', { view_id: 'report', base_revision: 1, view: metric('two') })
  assert.deepEqual(values(), ['one'])
  await settle('b', 2, metric('two'))
  assert.deepEqual(values(), ['one'])
  assert.equal(asked.length, 2)
  await answer()
  assert.deepEqual(values(), ['two'])
})

test('the whole view sent again under its id does not show next to the card either', async (t) => {
  const { values, start, settle, answer } = await page(t)
  await start('a', { view_id: 'report', view: metric('one') })
  await settle('a', 1, metric('one'))
  await start('b', { view_id: 'report', view: metric('two') })
  assert.deepEqual(values(), ['one'])
  await settle('b', 2, metric('two'))
  assert.deepEqual(values(), ['one'])
  await answer()
  assert.deepEqual(values(), ['two'])
  // In the next turn it is a card of its own, and there from the start.
  await start('c', { view_id: 'report', view: metric('three') }, 2)
  assert.deepEqual(values(), ['two', 'three'])
  await settle('c', 3, metric('three'))
  assert.deepEqual(values(), ['two', 'three'])
  await answer()
  assert.deepEqual(values(), ['two', 'three'])
})

test('a page asks once for each call that ends in front of the user, and only with a view id', async (t) => {
  const { asked, start, settle, answer } = await page(t)
  await start('a', { view: metric('one') })
  await settle('a', 1, metric('one'))
  assert.equal(asked.length, 0)
  await start('b', { view_id: 'report', view: metric('one') })
  assert.equal(asked.length, 0)
  await settle('b', 1, metric('one'))
  assert.equal(asked.length, 1)
  await answer()
  assert.equal(asked.length, 0)
})

test('an update in a later turn is drawn once the page knows it is a card of its own', async (t) => {
  const { values, start, settle, answer } = await page(t)
  await start('a', { view_id: 'report', base_revision: 4, view: metric('five') }, 2)
  assert.deepEqual(values(), [])
  await settle('a', 5, metric('five'))
  await answer()
  assert.deepEqual(values(), ['five'])
})

test('a call from the history is drawn at once, and an answer that never comes hides nothing for good', async (t) => {
  const { asked, values, open, start, settle, fail } = await page(t)
  await open('old', { view_id: 'report', base_revision: 1, view: metric('two') }, { revision: 2, callTime: 1002 })
  assert.deepEqual(values(), ['two'])
  assert.equal(asked.length, 0)
  await start('new', { view_id: 'plan', base_revision: 2, view: metric('three') })
  await settle('new', 3, metric('three'))
  assert.deepEqual(values(), ['two'])
  await fail()
  assert.deepEqual(values(), ['two', 'three'])
})
