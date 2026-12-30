import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { liveSprings } from '../../ds-bot/src/client/springs.js'
import { createTailEase } from '../ui/src/tail-ease.js'

const easeOf = (node, options) => createTailEase(node, { liveSprings, still: () => false, scrollTo() {}, ...options })

let frame = null
let now = 0
globalThis.requestAnimationFrame = (fn) => { frame = fn; return 1 }
globalThis.cancelAnimationFrame = () => { frame = null }
globalThis.performance.now = () => now
beforeEach(() => { frame = null; now = 0 })
const tick = () => { const run = frame; frame = null; now += 1000 / 60; run?.(now) }

// A chat of stacked rows in a 600px view that stands at its end.
function chat(heights) {
  const parent = { style: {} }
  const flow = { style: {}, parentElement: parent, get lastElementChild() { return flow.rows.at(-1) ?? null } }
  const node = {
    clientHeight: 600,
    lift: 0,
    get scrollHeight() { return flow.rows.reduce((sum, row) => sum + row.height, 0) },
    get scrollTop() { return node.scrollHeight - node.clientHeight - node.lift },
    querySelector: () => flow,
    getBoundingClientRect: () => ({ top: 0, height: 600 }),
  }
  const drawn = () => Number.parseFloat(flow.style.translate?.split(' ')[1] ?? 0) || 0
  const row = height => ({
    height,
    parentElement: flow,
    get previousElementSibling() { return flow.rows[flow.rows.indexOf(this) - 1] ?? null },
    // A hidden row reads as an empty box in the corner, as in a browser.
    getBoundingClientRect() {
      if (this.height === 0) return { top: 0, height: 0 }
      const above = flow.rows.slice(0, flow.rows.indexOf(this)).reduce((sum, item) => sum + item.height, 0)
      return { top: above - node.scrollTop + drawn(), height: this.height }
    },
  })
  flow.rows = heights.map(row)
  return { node, flow, parent, drawn, row, top: index => flow.rows[index].getBoundingClientRect().top }
}

test('a card folding while rows come in moves the page in small steps, not back and forth', () => {
  const page = chat([800, 300, 200])
  const ease = easeOf(page.node)
  ease.sync()
  const start = page.top(1)
  const seen = [start]
  const change = { 2: () => { page.flow.rows[2].height = 120 }, 6: () => page.flow.rows.push(page.row(48)), 14: () => page.flow.rows.push(page.row(52)), 16: () => page.flow.rows.splice(3, 1) }
  for (let index = 0; index < 90; index += 1) {
    tick()
    change[index]?.()
    ease.sync()
    seen.push(page.top(1))
  }
  const steps = seen.slice(1).map((y, index) => Math.abs(y - seen[index]))
  assert.ok(Math.max(...steps) < 8, `largest step ${Math.max(...steps)}`)
  assert.equal(page.drawn(), 0, 'it comes to rest in its place')
  assert.equal(page.parent.style.overflowY, '')
  assert.equal(page.top(1), start + 28)
})

test('a card that is hidden as it is answered is not taken for a move', () => {
  const page = chat([800, 580, 200])
  const ease = easeOf(page.node)
  ease.sync()
  assert.equal(page.top(2), 400)
  // The pending card goes and its answered copy stands in its place, just as tall.
  page.flow.rows[2].height = 0
  page.flow.rows.push(page.row(200))
  ease.sync()
  assert.equal(page.drawn(), 0)
})

test('the page stays put for a reader who has scrolled away, and for a new view height', () => {
  const page = chat([800, 300, 200])
  const ease = easeOf(page.node)
  ease.sync()
  page.node.lift = 150
  ease.sync()
  assert.equal(page.drawn(), 0)
  page.node.lift = 0
  ease.sync()
  assert.equal(page.drawn(), 0, 'coming back is no change at the tail')
  page.node.clientHeight = 500
  ease.sync()
  assert.equal(page.drawn(), 0, 'the composer growing carries the page along')
})

test('a reader who scrolls away mid-glide keeps what is on screen, and nothing moves after', () => {
  const page = chat([800, 300, 200])
  const ease = easeOf(page.node, { scrollTo(top) { page.node.lift = page.node.scrollHeight - page.node.clientHeight - top } })
  ease.sync()
  page.flow.rows.push(page.row(90))
  ease.sync()
  tick()
  page.node.lift = 200
  const seen = page.top(1)
  ease.release()
  assert.ok(Math.abs(page.top(1) - seen) < 1e-9, 'the scroller took the offset over')
  assert.equal(page.drawn(), 0)
  assert.equal(page.parent.style.overflowY, '')
  for (let index = 0; index < 30; index += 1) tick()
  assert.ok(Math.abs(page.top(1) - seen) < 1e-9)
})

test('a chat hidden mid-glide stops', () => {
  const page = chat([800, 300, 200])
  const ease = easeOf(page.node)
  ease.sync()
  page.flow.rows.push(page.row(90))
  ease.sync()
  assert.notEqual(page.drawn(), 0)
  page.node.clientHeight = 0
  ease.sync()
  assert.equal(page.drawn(), 0)
  assert.equal(frame, null)
})

test('a chat replaced mid-glide leaves its column unclipped', () => {
  const page = chat([800, 300, 200])
  const ease = easeOf(page.node)
  ease.sync()
  page.flow.rows.push(page.row(90))
  ease.sync()
  assert.equal(page.parent.style.overflowY, 'clip')
  page.flow.parentElement = null
  page.node.querySelector = () => null
  ease.sync()
  assert.equal(page.parent.style.overflowY, '')
})

test('reduced motion draws the page where it belongs at once', () => {
  const page = chat([800, 300, 200])
  const ease = easeOf(page.node, { still: () => true })
  ease.sync()
  page.flow.rows[2].height = 120
  ease.sync()
  assert.equal(page.drawn(), 0)
})
