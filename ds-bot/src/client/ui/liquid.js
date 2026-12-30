// Liquid surface carrier (`LiquidSurface`, `LIQUID_CSS`): one pane of glass that changes
// size with what it holds. Its width, height and corner each run their own spring, so a
// change pours from one shape into the next instead of scaling a picture of it. The
// content is laid out once at its final width and the glass opens over it; one element of
// it (`follow`) can keep the pane's own width all the way, so it never leaves the glass.
//
// Compact floating surfaces use hardware-composited frosted glass; full-size plain panes
// (`plain: true`) use a solid surface to avoid multi-megapixel backdrop-filter readback,
// and reduced effects / Windows always use a plain card.
import { createElement as h, useEffect, useLayoutEffect, useRef } from 'react'
import { SPRING_SLIDE, liveSprings, reducedEffects, reducedMotion } from '../motion.js'

// How far the rim bends light in, in px (retained for drawRimMap callers/tests).
const RIM = 22
// Maps are drawn at half size: the bend is smooth, so the missing pixels do not show.
const MAP_SCALE = 0.5

// The map of one pane: red and green say how far each pixel looks sideways and up. The
// middle is flat (128, 128); toward the rim it looks inward along the edge's normal.
export function drawRimMap(width, height, radius, rim = RIM) {
  const w = Math.max(2, Math.round(width * MAP_SCALE))
  const h2 = Math.max(2, Math.round(height * MAP_SCALE))
  const r = Math.min(radius, width / 2, height / 2) * MAP_SCALE
  const depth = Math.max(1, rim * MAP_SCALE)
  const data = new Uint8ClampedArray(w * h2 * 4)
  for (let y = 0; y < h2; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const px = x + 0.5 - w / 2
      const py = y + 0.5 - h2 / 2
      const qx = Math.abs(px) - (w / 2 - r)
      const qy = Math.abs(py) - (h2 / 2 - r)
      const corner = Math.hypot(Math.max(qx, 0), Math.max(qy, 0))
      const inside = r - corner - Math.min(Math.max(qx, qy), 0)
      let nx = 0
      let ny = 0
      if (qx > 0 && qy > 0) { nx = (qx / (corner || 1)) * Math.sign(px); ny = (qy / (corner || 1)) * Math.sign(py) }
      else if (qx > qy) nx = Math.sign(px)
      else ny = Math.sign(py)
      const near = Math.min(1, Math.max(0, 1 - inside / depth))
      const pull = near * near
      const at = (y * w + x) * 4
      data[at] = 128 - nx * pull * 127
      data[at + 1] = 128 - ny * pull * 127
      data[at + 2] = 128
      data[at + 3] = 255
    }
  }
  return { width: w, height: h2, data }
}

/**
 * @param {object} props
 * @param {number} props.width - the content's width at rest; the height follows the content
 * @param {number} props.radius - the corner at rest
 * @param {number} [props.height] - a fixed height, for a shape that is not the content's own
 * @param {number} [props.y] - how far the pane has moved down from its place
 * @param {{ current: HTMLElement | null }} [props.follow] - an element inside that stays as wide as the pane while it moves
 * @param {boolean} [props.plain] - solid surface without backdrop blur, for large console panes
 * @param {boolean} [props.snap] - jump directly to the new geometry without springing (e.g. viewport resize)
 */
export function LiquidSurface({ width, height, radius, y = 0, follow, plain = false, snap = false, className = '', children, ...rest }) {
  const pane = useRef(null)
  const inner = useRef(null)
  const aim = useRef({ width, height, radius, y })
  aim.current = { width, height, radius, y }
  const wide = useRef(0)
  const lastLead = useRef({ node: null, width: '' })
  const springs = useRef(null)
  const lead = () => {
    const node = follow?.current
    if (!node || wide.current === 0) return
    const nextW = `${wide.current}px`
    if (lastLead.current.node === node && lastLead.current.width === nextW) return
    lastLead.current = { node, width: nextW }
    node.style.width = nextW
    node.style.marginLeft = `${-wide.current / 2}px`
  }
  if (springs.current === null) {
    let lastW = ''
    let lastH = ''
    let lastR = ''
    let lastTranslate = ''
    let lastLeft = ''
    let lastTop = ''
    springs.current = liveSprings((now, moving) => {
      const node = pane.current
      if (!node) return
      // Springs may dip under zero on the way to a small shape; a box cannot.
      const w = Math.max(1, Math.round(now.w * 2) / 2)
      const tall = Math.max(1, Math.round(now.h * 2) / 2)
      const corner = Math.round(Math.min(now.r, w / 2, tall / 2) * 2) / 2
      const topY = Math.round(now.y * 2) / 2
      // The pane is out of the page's flow and contains its own layout while moving, so a
      // size per frame costs this box alone. A clip or a scale would cut or smear the rim
      // and the shadow.
      const wCss = `${w}px`
      const hCss = `${tall}px`
      const rCss = `${corner}px`
      if (wCss !== lastW) { lastW = wCss; node.style.width = wCss }
      if (hCss !== lastH) { lastH = hCss; node.style.height = hCss }
      if (rCss !== lastR) { lastR = rCss; node.style.setProperty('--bt-liquid-corner', rCss) }
      wide.current = w
      lead()
      // On the way its own `translate`, so the pop's `scale` grows the pane in place and not
      // its offset. At rest a plain offset: a transform would trap what the content fixes to
      // the window, like a menu.
      if (node.hasAttribute('data-moving') !== moving) node.toggleAttribute('data-moving', moving)
      const nextTranslate = moving ? `-50% ${topY}px` : 'none'
      const nextLeft = moving ? '50%' : `calc(50% - ${w / 2}px)`
      const nextTop = moving ? '0' : `${topY}px`
      if (nextTranslate !== lastTranslate) { lastTranslate = nextTranslate; node.style.translate = nextTranslate }
      if (nextLeft !== lastLeft) { lastLeft = nextLeft; node.style.left = nextLeft }
      if (nextTop !== lastTop) { lastTop = nextTop; node.style.top = nextTop }
    })
  }
  const pour = (jump = false) => {
    const content = inner.current
    if (!content) return
    const { width: w, height: fixed, radius: r, y: top } = aim.current
    const tall = fixed ?? content.offsetHeight
    if (tall === 0 && fixed === undefined) return
    const before = springs.current.target()
    if (before && before.w === w && before.h === tall && before.r === r && before.y === top) return
    // Critically damped glide (ζ=1, zero overshoot) so opening or expanding the Settings
    // pane settles smoothly into place without rubber-band width/height bouncing.
    springs.current.set({ w, h: tall, r, y: top }, { w: SPRING_SLIDE, h: SPRING_SLIDE, r: SPRING_SLIDE, y: SPRING_SLIDE }, jump || before === null || reducedMotion() || reducedEffects())
  }
  useLayoutEffect(() => { pour(snap) }, [width, height, radius, y, snap])
  // The element that follows can be a new one on any render.
  useLayoutEffect(lead)
  // Only observe intrinsic content height when height is auto-sized (not a fixed console pane).
  const fixedHeight = height !== undefined
  useEffect(() => {
    if (fixedHeight) return undefined
    const content = inner.current
    if (!content || typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(() => pour())
    observer.observe(content)
    return () => observer.disconnect()
  }, [fixedHeight])
  useEffect(() => () => springs.current.stop(), [])
  return h('div', {
    ...rest,
    ref: pane,
    className: className ? `bt-liquid ${className}` : 'bt-liquid',
    'data-plain': plain ? '' : undefined,
  },
  h('span', { className: 'bt-liquid-glass', 'aria-hidden': true }),
  h('div', { className: 'bt-liquid-clip' },
    h('div', { ref: inner, className: 'bt-liquid-in', style: { width, marginLeft: -width / 2 } }, children)),
  h('span', { className: 'bt-liquid-rim', 'aria-hidden': true }))
}

export const LIQUID_PROPERTY_CSS = `@property --bt-liquid-corner{syntax:"<length>";inherits:false;initial-value:24px}`

export const LIQUID_RULES_CSS = `
.bt-liquid{--bt-liquid-corner:24px;position:absolute;left:50%;top:0;border-radius:var(--bt-liquid-corner);color:var(--bt-ink);box-shadow:var(--bt-island-shadow)}
.bt-liquid[data-moving]{contain:layout style}
.bt-liquid-glass,.bt-liquid-rim,.bt-liquid-clip{position:absolute;inset:0;border-radius:inherit}
.bt-liquid-glass{background:color-mix(in srgb,var(--bt-main) 78%,transparent);-webkit-backdrop-filter:blur(20px) saturate(180%);backdrop-filter:blur(20px) saturate(180%)}
.bt-liquid[data-plain] .bt-liquid-glass{background:var(--bt-main);-webkit-backdrop-filter:none;backdrop-filter:none}
/* Not hidden: while the pane is smaller than its content, bringing something into view
   would scroll the content off its place. */
.bt-liquid-clip{overflow:clip}
.bt-liquid-in{position:absolute;left:50%;top:0}
.bt-liquid-rim{pointer-events:none;border:.5px solid var(--bt-island-rim);box-shadow:inset 0 1px 1px var(--bt-island-rim),inset 0 -1px 1px var(--bt-island-rim),inset 0 0 14px color-mix(in srgb,var(--bt-island-rim) 40%,transparent)}
.bt-liquid[data-plain] .bt-liquid-rim{border-color:var(--bt-glass-rim);box-shadow:inset 0 1px 0 var(--bt-island-rim)}
/* Effects can be turned down while the pane is open. */
body:is([data-bt-effects=reduced],[data-bt-effects=off],[data-bt-os=windows]) .bt-liquid .bt-liquid-glass{background:var(--bt-main);-webkit-backdrop-filter:none;backdrop-filter:none}
body:is([data-bt-effects=reduced],[data-bt-effects=off],[data-bt-os=windows]) .bt-liquid .bt-liquid-rim{background:none;border-color:var(--bt-line-2);box-shadow:none;opacity:1}
`

// The corner is registered as not inherited: an inherited variable would restyle everything
// the pane holds, each frame.
export const LIQUID_CSS = `${LIQUID_PROPERTY_CSS}\n${LIQUID_RULES_CSS}`
