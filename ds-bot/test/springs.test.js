import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as springs from '../src/client/springs.js'

const { SPRING_LIST, SPRING_POP, SPRING_SLIDE, glideHome, liveSprings, springFrom, stopGlide } = springs
const curves = Object.entries(springs).filter(([name]) => name.startsWith('SPRING_'))

test('every spring runs until it has settled, not until it first passes its target', () => {
  for (const [name, curve] of curves) {
    const { duration } = curve
    assert.ok(Math.abs(1 - curve.progress(duration - 1)) < 0.003, `${name} is at rest when it ends`)
    assert.ok(Math.abs(curve.speed(duration - 2)) < 0.1, `${name} ends at ${curve.speed(duration - 2)} travels/s`)
  }
})

test('a pop overshoots by less than 5%', () => {
  let peak = 0
  for (let ms = 0; ms < SPRING_POP.duration; ms += 1) peak = Math.max(peak, SPRING_POP.progress(ms))
  assert.ok(peak > 1.01 && peak < 1.05, `peak ${peak}`)
})

test('springFrom sets off at the given speed and still lands', () => {
  const curve = springFrom(SPRING_SLIDE, 200, -900)
  assert.equal(curve.speed(0), -4.5)
  assert.ok(curve.progress(5) < 0, 'it carries on the old way before it turns')
  assert.ok(Math.abs(1 - curve.progress(curve.duration - 1)) < 0.003)
  assert.equal(springFrom(SPRING_SLIDE, 200, 0), SPRING_SLIDE)
  assert.equal(springFrom(SPRING_SLIDE, 0, 900), SPRING_SLIDE)
})

test('glideHome takes over the place and the speed of a glide under way', () => {
  const runs = []
  const node = {
    animate(frames, options) {
      const animation = { frames, options, playState: 'running', currentTime: 0, cancel() { this.playState = 'idle' } }
      runs.push(animation)
      return animation
    },
  }
  const frame = y => ({ y })
  glideHome(node, 100, SPRING_LIST, frame)
  assert.deepEqual(runs[0].frames, [{ y: 100 }, { y: 0 }])
  runs[0].currentTime = 60
  const left = 100 * (1 - SPRING_LIST.progress(60))
  glideHome(node, -40, SPRING_LIST, frame)
  assert.equal(runs[0].playState, 'idle')
  assert.ok(Math.abs(runs[1].frames[0].y - (left - 40)) < 1e-9, 'the row starts where it is on screen')
  assert.notEqual(runs[1].options.easing, SPRING_LIST.easing, 'and at the speed it has')
  runs[1].playState = 'finished'
  glideHome(node, 30, SPRING_LIST, frame)
  assert.deepEqual(runs[2].frames[0], { y: 30 }, 'a finished glide leaves nothing over')
  glideHome(node, 50, SPRING_LIST, frame, { track: 'x' })
  assert.equal(runs[2].playState, 'running', 'tracks do not cut each other off')
})

test('a shifted value springs back to zero from where it is', (t) => {
  let next = null
  t.mock.method(globalThis.performance, 'now', () => 0)
  globalThis.requestAnimationFrame = (fn) => { next = fn; return 1 }
  globalThis.cancelAnimationFrame = () => {}
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame })
  const seen = []
  const live = liveSprings(({ x }) => seen.push(x))
  live.shift('x', 80, SPRING_SLIDE)
  for (let now = 16; next && now < 100; now += 16) { const fn = next; next = null; fn(now) }
  const before = seen.at(-1)
  live.shift('x', 20, SPRING_SLIDE)
  assert.equal(live.current().x, before + 20)
  for (let now = 112; next && now < 2000; now += 16) { const fn = next; next = null; fn(now) }
  assert.equal(seen.at(-1), 0)
  assert.equal(live.isRunning(), false)
})

test('stopGlide hands a glide over once, so the next move does not count it twice', () => {
  const node = { animate: frames => ({ frames, playState: 'running', currentTime: 0, cancel() { this.playState = 'idle' } }) }
  const frame = y => ({ y })
  const first = glideHome(node, 80, SPRING_LIST, frame, { track: 'drag' })
  first.currentTime = 50
  const { offset, velocity } = stopGlide(node, 'drag')
  assert.ok(Math.abs(offset - 80 * (1 - SPRING_LIST.progress(50))) < 1e-9)
  assert.ok(velocity < 0, 'it was on its way back')
  assert.equal(first.playState, 'idle')
  assert.deepEqual(stopGlide(node, 'drag'), { offset: 0, velocity: 0 })
  assert.deepEqual(glideHome(node, 30, SPRING_LIST, frame, { track: 'drag' }).frames[0], { y: 30 })
})

test('a row caught while two moves carry it is held by what is left of both', () => {
  const node = { animate: frames => ({ frames, playState: 'running', currentTime: 0, cancel() { this.playState = 'idle' } }) }
  const aside = glideHome(node, 50, SPRING_LIST, y => ({ y }))
  const back = glideHome(node, 20, SPRING_SLIDE, y => ({ y }), { track: 'drag' })
  assert.equal(stopGlide(node, 'drag').offset + stopGlide(node).offset, 70)
  assert.deepEqual([aside.playState, back.playState], ['idle', 'idle'])
})

test('stopGlide also ends a glide that has not started yet', () => {
  const runs = []
  const node = { animate() { const run = { playState: 'pending', currentTime: null, cancel() { this.playState = 'idle' } }; runs.push(run); return run } }
  glideHome(node, 80, SPRING_LIST, y => ({ y }))
  const { offset, velocity } = stopGlide(node)
  assert.equal(offset, 80)
  assert.ok(velocity === 0)
  assert.equal(runs[0].playState, 'idle')
})
