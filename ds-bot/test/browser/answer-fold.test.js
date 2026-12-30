import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

async function launchBrowser() {
  const options = { headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

async function open(t, contents) {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && !process.env.BROWSER_EXECUTABLE_PATH && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required')
      return null
    }
    throw error
  }
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
  await page.setContent('<!doctype html><style>body{margin:0}</style><div id="root"></div>')
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../..', import.meta.url)), contents },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    external: ['@deepseek-ai/dsh-client-ui-primitives'], banner: { js: 'var require = () => ({});' },
    // The drag list is private to its file.
    plugins: [{ name: 'drag-list', setup: b => b.onLoad({ filter: /model-editor\.js$/ }, args => ({ contents: `${readFileSync(args.path, 'utf8')}\nexport { DragList }`, loader: 'js' })) }],
  })
  await page.addScriptTag({ content: outputFiles[0].text })
  return page
}

const SETUP = `
  import { createElement as h, useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { flushSync } from 'react-dom'
  import { CONVERSATION_CSS, SHELL_CSS, installCompiledStyles } from './src/client/styles.js'
  import { DEEP_VIEW_CSS } from './src/client/ui/deep-view.js'
  import { SLIDER_CSS } from './src/client/ui/slider.js'
  installCompiledStyles(SHELL_CSS + CONVERSATION_CSS + DEEP_VIEW_CSS + SLIDER_CSS, 'test')
`

test('an answered card opens where the pending one stood: its title and the picked option do not jump', async (t) => {
  const page = await open(t, `${SETUP}
    import { PendingQuestion, SettledQuestion } from './src/client/questions.js'
    const question = { id: 'q1', question: 'What next?', options: [{ label: 'Write' }, { label: 'Rename' }, { label: 'Stop' }] }
    const never = () => new Promise(() => {})
    const actions = { answerQuestion: never, dismissQuestion: never, reportError() {}, acquireDock: () => () => {}, holdCard: () => () => {} }
    function App() {
      const [done, setDone] = useState(false)
      window.settle = () => flushSync(() => setDone(true))
      return h('div', { id: 'scroller', style: { height: 500, overflowY: 'auto' } },
        h('div', { 'data-bt-flow': '' },
          h('div', { style: { height: 900 } }),
          done
            ? h('div', { className: 'bt-q-inline', key: 'b' }, h(SettledQuestion, { question, answer: { selected: ['Stop'] } }))
            : h('div', { className: 'bt-q-inline', key: 'a' }, h(PendingQuestion, { actions, sessionId: 's', question, inline: true, bare: true }))))
    }
    createRoot(document.getElementById('root')).render(h(App))
  `)
  if (!page) return
  await page.locator('.bt-q-opt').nth(2).waitFor()
  await page.waitForTimeout(400)
  const seen = await page.evaluate(async () => {
    const scroller = document.getElementById('scroller')
    scroller.scrollTop = scroller.scrollHeight
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    const y = (root, text, selector) => [...root.querySelectorAll(selector)].find(node => node.textContent === text)?.getBoundingClientRect().top
    const card = () => document.querySelector('.bt-q:not(.bt-q-ghost)')
    const read = root => ({ title: y(root, 'What next?', '.bt-q-title'), stop: y(root, 'Stop', '.bt-q-label'), write: y(root, 'Write', '.bt-q-label') })
    const top = card().getBoundingClientRect().top
    const before = read(card())
    ;[...document.querySelectorAll('.bt-q-opt')].at(-1).click()
    window.settle()
    for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0 }
    const now = card().getBoundingClientRect().top
    const ghost = document.querySelector('.bt-q-ghost')
    const out = {
      before: { title: before.title - top, stop: before.stop - top, write: before.write - top },
      after: { title: read(card()).title - now, stop: read(card()).stop - now, write: read(ghost).write - now },
      ghostTop: ghost.getBoundingClientRect().top - now,
      hidden: [...ghost.querySelectorAll('.bt-q-opt')].map(row => row.style.visibility),
      inert: ghost.inert,
    }
    for (const animation of document.getAnimations()) animation.finish()
    await new Promise(done => setTimeout(done, 50))
    return { ...out, ghosts: document.querySelectorAll('.bt-q-ghost').length }
  })
  assert.ok(Math.abs(seen.ghostTop) < 0.5, `the fading copy lies on the card, not ${seen.ghostTop}px off`)
  for (const key of ['title', 'stop', 'write']) {
    assert.ok(Math.abs(seen.after[key] - seen.before[key]) < 1.5, `${key} went from ${seen.before[key]} to ${seen.after[key]}`)
  }
  assert.deepEqual(seen.hidden, ['', '', 'hidden'], 'the picked option is drawn once')
  assert.equal(seen.inert, true)
  assert.equal(seen.ghosts, 0, 'nothing is left behind')
})

test('a knob taken while it still glides stays under the pointer', async (t) => {
  const page = await open(t, `${SETUP}
    import { Slider } from './src/client/ui/slider.js'
    function App() {
      const [value, setValue] = useState(10)
      return h('div', { style: { width: 400, padding: 40 } }, h(Slider, { label: 'Size', value, onChange: setValue }))
    }
    createRoot(document.getElementById('root')).render(h(App))
  `)
  if (!page) return
  await page.locator('.bt-slider-knob-slim').waitFor({ timeout: 5000 })
  const seen = await page.evaluate(async () => {
    const knob = document.querySelector('.bt-slider-knob-slim')
    const track = knob.closest('[role=slider]') ?? knob.parentElement
    const rect = track.getBoundingClientRect()
    const middle = () => { const box = knob.getBoundingClientRect(); return box.left + box.width / 2 }
    const press = (type, x) => track.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: x, clientY: rect.top + rect.height / 2 }))
    const start = middle()
    press('pointerdown', rect.left + rect.width * 0.9)
    press('pointerup', rect.left + rect.width * 0.9)
    const end = rect.left + rect.width * 0.9
    while (middle() < start + (end - start) * 0.2) await new Promise(done => requestAnimationFrame(done))
    const taken = middle()
    press('pointerdown', taken + 6)
    press('pointermove', taken + 10)
    let peak = 0
    for (let index = 0; index < 40; index += 1) { await new Promise(done => requestAnimationFrame(done)); peak = Math.max(peak, middle()) }
    return { taken, end, peak, rest: middle() }
  })
  assert.ok(seen.taken < seen.end - 30, 'it was taken on its way')
  assert.ok(seen.peak - seen.taken < 8, `it ran on to ${seen.peak}`)
  assert.ok(Math.abs(seen.rest - seen.taken - 4) < 3, `taken at ${seen.taken}, it went to ${seen.rest}`)
})

test('a row caught while it steps aside is not traded back by a drag away from there', async (t) => {
  const page = await open(t, `${SETUP}
    import { useRef } from 'react'
    import { DragList } from './src/client/model-editor.js'
    import { useFlip } from './src/client/motion.js'
    const none = () => {}
    function App() {
      const [ids, setIds] = useState(['a', 'b', 'c', 'd'])
      const list = useRef(null)
      useFlip(list, ids.join(), '[data-flip]:not([data-dragging])')
      const onMove = (from, to) => setIds((old) => { const next = [...old]; next.splice(to, 0, next.splice(from, 1)[0]); return next })
      return h('div', { style: { position: 'relative' } }, h('style', null, '[data-row]{height:50px;position:relative}[data-flip=b]{height:120px}'), h(DragList, {
        listRef: list, open: null, draggable: true, detail: { models: [], catalog: [], levels: [] },
        rows: ids.map((id, index) => ({ id, index, model: { id, name: id } })), modelTests: {},
        onMove, onToggle: none, onRemove: none, onContext: none, renderEditor: none,
      }))
    }
    createRoot(document.getElementById('root')).render(h(App))
  `)
  if (!page) return
  await page.locator('[data-flip="b"] .bt-pv-grip').focus()
  const seen = await page.evaluate(async () => {
    const order = () => [...document.querySelectorAll('[data-flip]')].map(node => node.dataset.flip).join('')
    const row = document.querySelector('[data-flip="c"]')
    const grip = row.querySelector('.bt-pv-grip')
    grip.setPointerCapture = () => {}
    const send = (type, y) => grip.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, clientY: 100 + y, pointerId: 1 }))
    const wait = ms => new Promise(done => setTimeout(done, ms))
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await wait(0)
    const stepped = order()
    for (const animation of row.getAnimations()) { animation.pause(); animation.currentTime = 20 }
    const aside = new DOMMatrix(getComputedStyle(row).transform).m42 + (parseFloat(getComputedStyle(row).translate.split(' ')[1]) || 0)
    send('pointerdown', 0)
    await wait(20)
    send('pointermove', -3)
    await wait(20)
    const nudged = order()
    send('pointermove', -250)
    await wait(20)
    const lifted = order()
    send('pointerup', -250)
    return { stepped, aside, nudged, lifted }
  })
  assert.equal(seen.stepped, 'acbd')
  assert.ok(seen.aside > 90, `it was still ${seen.aside}px away`)
  assert.equal(seen.nudged, 'acbd')
  assert.equal(seen.lifted, 'cabd', 'a real drag still moves it')
})
