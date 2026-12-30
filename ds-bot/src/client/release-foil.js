import { createElement as h, memo, useId } from 'react'
import { MAIN_LOOK } from '../shared/characters.js'
import { FOIL, releaseFoil } from '../shared/release-foil.js'
import { BotMark } from './mark.js'

function gradient(id, colors, attrs) {
  return h('linearGradient', { id, ...attrs }, colors.map((color, i) => h('stop', {
    key: color, offset: i / (colors.length - 1), stopColor: color,
  })))
}

const extensions = [
  { shape: 'cloud', color: 'blue' },
  { shape: 'sprout', color: 'green' },
  { shape: 'spark', color: 'orange' },
]
const star = { shape: 'star', color: 'yellow' }

// A separate print layer lets the reflected light move independently of the
// engraving and keeps motion away from the controls and type.
function Foil({ preview }) {
  const id = useId()
  const { colors, waves, stars } = releaseFoil(preview)
  const ink = name => `url(#${id}-${name})`
  const group = preview === 'extensions-hub'
  const look = preview === 'alpha-channel' ? star : MAIN_LOOK
  return h('div', { className: 'bt-rn-print', 'aria-hidden': true },
    h('svg', { viewBox: '0 0 400 248', preserveAspectRatio: 'xMidYMid slice' },
      h('defs', null,
        gradient(id + '-sky', colors, { x1: 0, y1: 0, x2: 0.15, y2: 1 }),
        gradient(id + '-metal', FOIL.gold),
        gradient(id + '-prism', FOIL.spectrum, { x1: 0, y1: 0, x2: 0.9, y2: 0.3 }),
        h('radialGradient', { id: id + '-sun', cx: '40%', cy: '28%', r: '74%' },
          h('stop', { stopColor: FOIL.sun }), h('stop', { offset: 0.55, stopColor: FOIL.gold[3] }),
          h('stop', { offset: 1, stopColor: colors[2] }))),
      h('rect', { width: 400, height: 248, fill: ink('sky') }),
      h('g', { fill: FOIL.glint },
        h('path', { d: stars }),
        Array.from({ length: 52 }, (_, i) => h('circle', {
          key: i, cx: (i * 137.51) % 400, cy: (i * i * 13.72) % 166, r: i % 4 ? 0.65 : 1, opacity: 0.42 + i % 5 * 0.12,
        }))),
      h('g', { transform: 'translate(200 108)', stroke: ink('metal'), fill: 'none' },
        h('circle', { r: 79, strokeWidth: 0.7 }),
        h('circle', { r: 75, strokeDasharray: '1 4.89', strokeWidth: 1.5 }),
        h('circle', { r: 66, fill: ink('sun'), strokeWidth: 1.6 }),
        h('ellipse', { rx: 121, ry: 39, transform: 'rotate(-21)', strokeWidth: 1.1 }),
        h('circle', { cx: -113, cy: 43, r: 4, fill: FOIL.glint }),
        h('circle', { cx: 94, cy: -55, r: 2.5, fill: FOIL.glint })),
      h('path', { d: waves[0] + 'V250H-8Z', fill: ink('sky'), opacity: 0.33 }),
      h('g', { fill: 'none' }, waves.map((d, i) => h('path', {
        key: i, d, stroke: ink(i % 6 === 0 ? 'metal' : 'prism'), opacity: i % 6 === 0 ? 1 : 0.7, strokeWidth: i % 6 === 0 ? 1.5 : 0.8,
      })))),
    h('div', { className: 'bt-rn-cast' }, group
      ? extensions.map(item => h(BotMark, { key: item.shape, look: item, size: 66 }))
      : h(BotMark, { look, size: look === star ? 92 : 114 })),
    h('div', { className: 'bt-rn-shine' }))
}

export const ReleaseFoil = typeof memo === 'function' ? memo(Foil) : Foil
