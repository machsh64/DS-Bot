import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { VIEW_KEYS } from '../src/deep-view/view-keys.js'
import { uiEn, uiZh } from '../src/deep-view/copy.js'
import { axisLabel, axisStep, LABEL_GAP } from '../src/deep-view/react/math-axis.js'
import { mathStyles } from '../src/deep-view/react/math-styles.js'
import { richStyles } from '../src/deep-view/react/rich-styles.js'
import { themeStyles } from '../src/deep-view/react/theme-styles.js'
import { viewStyles } from '../src/deep-view/react/view-styles.js'
import { ZH } from '../src/client/locales/zh.js'
import { viewUnderTitle } from '../src/client/deep-view-title.js'
import { chartInks } from '../src/client/themes.js'
import { ACCENT_INKS, INKS } from '../src/shared/inks.js'

// Deep View cards sit in the conversation next to every other card, so they take their
// colours from the app theme and stay still once drawn (docs/design/ui-standard.md).
const SHEETS = { mathStyles, richStyles, themeStyles, viewStyles }

test('Deep View styles take every colour from the theme', () => {
  for (const [name, css] of Object.entries(SHEETS)) {
    // A literal is fine as the fallback of a token, and white is the knob of a control.
    const literals = [...css.replace(/var\(--[\w-]+,\s*#[0-9a-f]{3,8}\)/gi, '').matchAll(/#[0-9a-f]{3,8}\b/gi)].map(m => m[0])
    assert.deepEqual(literals.filter(hex => !/^#fff(fff)?$/i.test(hex)), [], name)
  }
})

test('only loading placeholders and directed flow edges keep moving', () => {
  const endless = Object.values(SHEETS).flatMap(css => [...css.matchAll(/animation:\s*([\w-]+)[^;}]*\binfinite\b/g)].map(m => m[1]))
  assert.deepEqual([...new Set(endless)].sort(), ['dvui-flow-dash', 'dvui-shimmer'])
})

test('every string the Deep View engine draws has English and Chinese copy', () => {
  const dir = new URL('../src/deep-view/react/', import.meta.url)
  const drawn = readdirSync(dir).filter(file => file.endsWith('.jsx'))
    .flatMap(file => [...readFileSync(new URL(file, dir), 'utf8').matchAll(/\bt\(\s*(['"`])(.*?)\1/g)].map(m => m[2]))
  assert.ok(drawn.length > 40)
  const missing = [...new Set(drawn)].filter(key => {
    const id = VIEW_KEYS[key] ?? key
    return !(uiEn[id] && uiZh[id]) && !ZH[key]
  })
  assert.deepEqual(missing, [])
})

test('math labels fit side by side at any scale and never repeat', () => {
  for (const [pixelsPerUnit, ends] of [[1e-6, [-1e8, 1e8]], [0.03, [-6000, 6000]], [1, [0, 400]], [14, [-17, 17]], [32000, [0.001, 0.02]], [40, [1_000_000, 1_000_010]]]) {
    const step = axisStep(pixelsPerUnit, ends)
    const widest = Math.max(...ends.map(end => axisLabel(end, step).length)) * 6.5
    assert.ok(step * pixelsPerUnit >= Math.max(LABEL_GAP, widest), `${pixelsPerUnit}: ${step}`)
    assert.ok(step * pixelsPerUnit <= Math.max(LABEL_GAP, widest + 20) * 2.5, `${pixelsPerUnit}: ${step}`)
  }
  assert.equal(axisStep(9, [-10, 10]), 5, 'a plot 180px wide still shows -5 and 5')
  assert.equal(axisStep(0), 1)
  // Zoomed out past what a number can hold, it still ends.
  assert.equal(axisStep(1e-307), 5e307)
  assert.equal(axisStep(Number.MIN_VALUE, [-1e308, 1e308]), 5e307)
  assert.equal(axisLabel(0.1 + 0.2, 0.1), '0.3')
  assert.deepEqual([1_000_000, 1_000_002, 1_000_004].map(value => axisLabel(value, 2)), ['1000000', '1000002', '1000004'])
  assert.deepEqual([-0.004, -0.002].map(value => axisLabel(value, 0.002)), ['-0.004', '-0.002'])
})

test('no chart series takes the color of the accent', () => {
  for (const [side, dark] of [[0, false], [1, true]]) {
    for (const ink of [...ACCENT_INKS, 'green', 'yellow', 'violet', 'orange']) {
      const series = chartInks(INKS[ink][side], dark)
      assert.equal(new Set(series).size, 7, ink)
      assert.ok(!series.includes(`var(--bt-ink-${ink})`), ink)
    }
  }
  assert.equal(chartInks(INKS.tangerine[0], false)[0], 'var(--bt-ink-green)')
})

test('a view does not say the card title twice', () => {
  const metric = { type: 'metric', label: 'Failed', value: 4 }
  const stack = text => ({ type: 'stack', children: [{ type: 'text', text }, metric] })
  for (const text of ['Health report', '## Health report', '**Health report**', ' Health  report ']) {
    assert.deepEqual(viewUnderTitle('Health report', stack(text)).children, [metric], text)
  }
  for (const [title, view] of [
    ['Health report', stack('Health report for March')],
    ['', stack('')],
    ['[Runbook](https://example.com/run)', stack('[Runbook](https://example.com/run)')],
    ['https://example.com/run', stack('https://example.com/run')],
    ['Health report', stack('Health report*')],
    ['Health report*', stack('Health report*')],
    ['Health report', stack('`Health report`')],
    ['Health report', stack('Health report[^1]')],
    [undefined, stack('Health report')],
    ['Health report', { type: 'stack', children: [{ type: 'text', text: 'Health report' }] }],
    ['Health report', { type: 'text', text: 'Health report' }],
  ]) assert.equal(viewUnderTitle(title, view), view)
})

test('finished steps stay quiet, only the current and the blocked one take a colour', () => {
  assert.match(viewStyles, /\.dvui-step-dot \{[^}]*background: var\(--dsw-alias-label-tertiary\)/)
  const coloured = [...viewStyles.matchAll(/\.dvui-step\[data-status=(\w+)\] \.dvui-step-dot \{ background: var/g)].map(m => m[1])
  assert.deepEqual(coloured.sort(), ['active', 'blocked'])
})
