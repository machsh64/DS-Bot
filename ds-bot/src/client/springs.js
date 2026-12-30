import { SPRINGS } from '../shared/motion-springs.js'

// A damped spring (mass 1) sampled into a CSS linear() easing, for WAAPI glides
// and CSS transitions alike. `velocity` is the speed it sets off with, in travels per
// second, for a glide that takes over from one still under way.
export function springEasing(stiffness, damping, velocity = 0) {
  const w0 = Math.sqrt(stiffness)
  const zeta = damping / (2 * w0)
  const at = (t) => {
    if (zeta >= 1) return 1 - (1 + (w0 - velocity) * t) * Math.exp(-w0 * t)
    const wd = w0 * Math.sqrt(1 - zeta * zeta)
    return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0 - velocity) / wd) * Math.sin(wd * t))
  }
  // Searched from the far end: a spring that overshoots passes 1 at speed on its way, and
  // stopping there would cut the move off instead of letting it settle.
  let steps = 200
  while (steps > 5 && Math.abs(1 - at((steps - 1) / 100)) <= 0.001) steps -= 1
  const end = steps / 100
  const points = Array.from({ length: 33 }, (_, index) => (index === 32 ? 1 : at(end * index / 32)).toFixed(4))
  // `progress(ms)` is the same curve for a glide a script drives frame by frame, one
  // that follows a target moving as it goes; it reads 1 once `duration` has passed.
  const duration = Math.round(end * 1000)
  const progress = ms => (ms >= duration ? 1 : ms <= 0 ? 0 : at(ms / 1000))
  // Travels per second at `ms`, so the next glide can set off at the speed on screen.
  const speed = ms => (ms >= duration || ms < 0 ? 0 : ms < 1 ? velocity : (at((ms + 1) / 1000) - at((ms - 1) / 1000)) * 500)
  return { duration, easing: `linear(${points.join(',')})`, stiffness, damping, progress, speed }
}

// `curve` for a glide over `distance` px that sets off at `velocity` px per second.
export const springFrom = (curve, distance, velocity) => (Math.abs(distance) < 0.5 || Math.abs(velocity) < 1
  ? curve
  : springEasing(curve.stiffness, curve.damping, velocity / distance))

// Starts an animation on the current frame. Left to itself it waits a frame or two for the
// compositor, which holds a redirected move still in the middle of its way.
export function launch(node, frames, options) {
  const animation = node.animate(frames, options)
  const now = globalThis.document?.timeline?.currentTime
  if (animation && typeof now === 'number') animation.startTime = now
  return animation
}

const flights = new WeakMap()

// Ends a glide of `node` still under way and says how far from its place it was and how
// fast it went, for whatever moves the node next.
export function stopGlide(node, track = 'y') {
  const last = flights.get(node)?.get(track)
  const state = last?.animation?.playState
  if (!state || state === 'finished' || state === 'idle') return { offset: 0, velocity: 0 }
  const ms = Number(last.animation.currentTime) || 0
  last.animation.cancel()
  flights.get(node).delete(track)
  return { offset: last.from * (1 - last.curve.progress(ms)), velocity: -last.from * last.curve.speed(ms) }
}

// Glides `node` from `offset` px away back to its place. `frame(x)` is the keyframe at x px
// away. A glide of the same `track` still under way hands over what is left of it and its
// speed, so a new destination bends the move instead of jumping back or starting from rest.
export function glideHome(node, offset, curve, frame, { velocity = 0, track = 'y', id } = {}) {
  let tracks = flights.get(node)
  if (!tracks) flights.set(node, tracks = new Map())
  const rest = stopGlide(node, track)
  const from = offset + rest.offset
  const v = velocity + rest.velocity
  const run = springFrom(curve, -from, v)
  const animation = launch(node, [frame(from), frame(0)], { duration: run.duration, easing: run.easing, ...(id ? { id } : {}) })
  tracks.set(track, { animation, from, curve: run })
  return animation
}

// The spring physics themselves are shared with the phone in shared/motion-springs.js;
// these are the same numbers sampled into CSS easings.
export const SPRING_SHAPE = springEasing(SPRINGS.shape.stiffness, SPRINGS.shape.damping)
export const SPRING_TAP = springEasing(SPRINGS.tap.stiffness, SPRINGS.tap.damping)
// Rows of a list move to new places on ω=26, ζ=1.
export const SPRING_LIST = springEasing(SPRINGS.list.stiffness, SPRINGS.list.damping)
// A looser spring (ω≈18, ζ≈0.56) for the start window's whale, and a quicker one (ζ=0.7,
// under 5% overshoot) for a small mark that pops in.
export const SPRING_STRETCH = springEasing(SPRINGS.stretch.stiffness, SPRINGS.stretch.damping)
export const SPRING_POP = springEasing(SPRINGS.pop.stiffness, SPRINGS.pop.damping)
// A thumb's two edges: the one in front runs the fast spring (ω=28), the one behind
// the slower one (ω=17), so the thumb stretches into the move and settles behind it
// within about a quarter second.
export const SPRING_LEAD = springEasing(SPRINGS.lead.stiffness, SPRINGS.lead.damping)
export const SPRING_TRAIL = springEasing(SPRINGS.trail.stiffness, SPRINGS.trail.damping)
// Critically damped layout glide (ω≈31.6, ζ=1) for sidebar row reordering.
export const SPRING_GLIDE = springEasing(SPRINGS.glide.stiffness, SPRINGS.glide.damping)
// Critically damped pane slide (ω=28, ζ=1, zero overshoot) for bounded edge surfaces
// like the left sidebar and conversation margins (#2412).
export const SPRING_SLIDE = springEasing(SPRINGS.slide.stiffness, SPRINGS.slide.damping)
// A highlight that follows the keyboard and pointer down a list shares SPRING_SLIDE
// (ω=28, ζ=1): critically damped so equal-height rows glide without stretching or
// layout height writes, and paced so multi-row moves stay under one row per 60Hz frame
// without stroboscopic gaps.
export const QUICK_EDGES = { lead: SPRING_SLIDE, trail: SPRING_SLIDE }

export const spring = (curve, ...properties) => properties.map(property => `${property} ${curve.duration}ms ${curve.easing}`).join(',')

// Springs stepped once per frame. A new target keeps the current velocity, so a thumb
// or pane sent somewhere else mid-move turns smoothly instead of starting over. Each
// frame covers the whole time since the last one, like a CSS transition, so a busy
// page delays the move instead of slowing it down.
export function liveSprings(apply) {
  const values = new Map()
  const current = {}
  let frame = 0
  let last = 0
  let fresh = false
  const cancel = () => {
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    frame = 0
    fresh = false
  }
  const step = (now) => {
    const stamp = Number.isFinite(now) ? now : performance.now()
    const elapsed = (stamp - last) / 1000
    // Chromium's rAF timestamp is the VSync start time, which can predate the input
    // event's performance.now(); avoid stalling the first frame at 1ms when starting from rest.
    const dt = Math.min(0.5, fresh && elapsed < 0.004 ? 1 / 60 : Math.max(0.001, elapsed))
    fresh = false
    last = stamp
    const steps = Math.ceil(dt * 240)
    const h = dt / steps
    let moving = false
    for (const [key, value] of values) {
      for (let index = 0; index < steps; index += 1) {
        value.v += (-value.k * (value.x - value.to) - value.c * value.v) * h
        value.x += value.v * h
      }
      if (Math.abs(value.x - value.to) < 0.05 && Math.abs(value.v) < 1) { value.x = value.to; value.v = 0 } else moving = true
      current[key] = value.x
    }
    frame = moving ? requestAnimationFrame(step) : 0
    apply(current, moving)
  }
  return {
    target: () => {
      if (!values.size) return null
      const out = {}
      for (const [key, value] of values) out[key] = value.to
      return out
    },
    current: () => (values.size ? { ...current } : null),
    isRunning: () => frame !== 0,
    seed(initial) {
      cancel()
      for (const [key, x] of Object.entries(initial)) {
        const value = values.get(key)
        if (value) { value.x = x; value.v = 0; value.to = x }
        else values.set(key, { x, v: 0, to: x, k: 0, c: 0 })
        current[key] = x
      }
    },
    // Moves a value away from its rest at 0 and lets it spring back, keeping its speed.
    shift(key, by, { stiffness: k, damping: c }) {
      const value = values.get(key) ?? { x: 0, v: 0 }
      values.set(key, Object.assign(value, { x: value.x + by, to: 0, k, c }))
      if (typeof requestAnimationFrame !== 'function') Object.assign(value, { x: 0, v: 0 })
      current[key] = value.x
      if (typeof requestAnimationFrame !== 'function') { apply(current, false); return }
      if (!frame) { fresh = true; last = performance.now(); frame = requestAnimationFrame(step) }
    },
    set(targets, curves, jump) {
      const immediate = jump || typeof requestAnimationFrame !== 'function'
      for (const [key, to] of Object.entries(targets)) {
        const value = values.get(key)
        const { stiffness: k, damping: c } = curves[key]
        if (!value || immediate) { values.set(key, { x: to, v: 0, to, k, c }); current[key] = to }
        else Object.assign(value, { to, k, c })
      }
      if (immediate) { cancel(); apply(current, false); return }
      if (!frame) { fresh = true; last = performance.now(); frame = requestAnimationFrame(step) }
    },
    reset: () => { values.clear(); for (const key of Object.keys(current)) delete current[key]; cancel() },
    stop: cancel,
  }
}
