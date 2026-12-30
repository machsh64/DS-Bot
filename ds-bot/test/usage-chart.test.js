import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function load() {
  const code = await loadClientBundle("export { Chart, Heat, UsagePage, USAGE_CSS } from './src/client/usage-page.js'")
  const harness = makeStatefulReact()
  const react = { ...harness.React, startTransition: fn => fn() }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : react))
  return { harness, ...mod.exports }
}

function findAll(node, match, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, match, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  findAll(node.children ?? [], match, out)
  return out
}

const textOf = node => (typeof node === 'string' || typeof node === 'number'
  ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('') : (node?.children ?? []).map(textOf).join(''))

test('Usage shows the loading skeleton only after 150 ms (#2618)', async (t) => {
  const { harness, UsagePage } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => harness.unmount())
  const actions = { usage: () => new Promise(() => {}) }
  const draw = () => harness.render(harness.React.createElement(UsagePage, { actions, roster: {} }))
  const skeletons = tree => findAll(tree, n => n.props?.className === 'bt-us-skel')
  const initial = draw()
  assert.equal(initial.props['aria-busy'], true)
  assert.equal(skeletons(initial).length, 0)
  t.mock.timers.tick(150)
  assert.ok(skeletons(draw()).length > 0)
})

test('Usage Chart renders cohesive hairline-seamed stacks, legend cross-highlighting, and tooltip share %', async (t) => {
  const before = { cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.cancelAnimationFrame = () => {}
  t.after(() => Object.assign(globalThis, before))
  const { harness, Chart, USAGE_CSS } = await load()

  // Cohesive stacked column CSS: rounded container + flat inner segments with 1px seam + hover dimming.
  assert.match(USAGE_CSS, /\.bt-us-stack\{[^}]*gap:1px[^}]*border-radius:6px;overflow:hidden/)
  assert.match(USAGE_CSS, /\.bt-us-stack>i\{[^}]*border-radius:0/)
  assert.match(USAGE_CSS, /\.bt-us-plot\[data-series-hover\] \.bt-us-stack>i:not\(\[data-match\]\)\{opacity:\.2\}/)

  const range = { id: '7d', unit: 'day', stride: 1 }
  const series = [
    { key: 'm0', name: 'DeepSeek-V4', fill: 'var(--bt-ink-deepseek)', pick: { kind: 'model', key: 'deepseek/v4' } },
    { key: 'm1', name: 'Claude 4', fill: 'var(--bt-ink-tangerine)', pick: { kind: 'model', key: 'anthropic/claude' } },
    { key: 'more', name: 'More models', fill: 'var(--bt-us-more)' },
  ]
  const columns = [
    {
      key: '2026-11-23',
      tick: '11/23',
      title: 'Nov 23',
      total: 1000,
      parts: [['m0', 700], ['m1', 200], ['more', 100]],
      tip: [['m0', 700], ['m1', 200], ['more', 100]],
    },
    {
      key: '2026-11-24',
      tick: '11/24',
      title: 'Nov 24',
      total: 500,
      parts: [['m0', 500], ['m1', 0], ['more', 0]],
      tip: [['m0', 500], ['m1', 0], ['more', 0]],
    },
  ]

  const draw = () => harness.render(harness.React.createElement(Chart, {
    range, columns, series, tipSeries: series, by: 'model', onBy: () => {}, onPick: () => {},
  }))

  let tree = draw()
  const plot = () => findAll(tree, n => n.props?.className === 'bt-us-plot')[0]
  assert.equal(plot().props['data-series-hover'], undefined)

  // Hovering a legend pill marks plot data-series-hover, matching <i> data-match, and dims sibling pills.
  const claudeKey = findAll(tree, n => n.props?.className === 'bt-us-key' && n.props?.['data-series'] === 'm1')[0]
  assert.ok(claudeKey)
  claudeKey.props.onMouseEnter()
  tree = draw()
  assert.equal(plot().props['data-series-hover'], '')
  const segments = findAll(tree, n => n.type === 'i' && n.props?.['data-series'])
  assert.deepEqual(
    segments.map(seg => [seg.props['data-series'], seg.props['data-match'] !== undefined]),
    [['m0', false], ['m1', true], ['more', false], ['m0', false]],
  )
  const legendKeys = findAll(tree, n => n.props?.className === 'bt-us-key')
  assert.equal(legendKeys.find(k => k.props['data-series'] === 'm1').props['data-on'], '')
  assert.equal(legendKeys.find(k => k.props['data-series'] === 'm0').props['data-dim'], '')

  // Leaving legend clears highlight cleanly.
  findAll(tree, n => n.props?.className === 'bt-us-legend')[0].props.onMouseLeave()
  tree = draw()
  assert.equal(plot().props['data-series-hover'], undefined)

  // Hovering a multi-series column shows share % next to compact tokens.
  const cols = findAll(tree, n => n.props?.className === 'bt-us-col')
  cols[0].props.onMouseEnter()
  tree = draw()
  const multiRows = findAll(tree, n => n.props?.className === 'bt-us-tip-row')
  assert.equal(multiRows.length, 3)
  assert.deepEqual(
    multiRows.map(row => textOf(findAll(row, n => n.props?.className === 'bt-us-tip-share')[0])),
    ['70%', '20%', '10%'],
  )

  // Hovering a single-series column omits redundant 100% share %.
  cols[1].props.onMouseEnter()
  tree = draw()
  const singleRows = findAll(tree, n => n.props?.className === 'bt-us-tip-row')
  assert.equal(singleRows.length, 1)
  assert.equal(findAll(singleRows[0], n => n.props?.className === 'bt-us-tip-share').length, 0)
  harness.unmount()
})

test('UsagePage pauses polling while active is false and resumes immediately when active becomes true', async (t) => {
  const { harness, UsagePage } = await load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => harness.unmount())
  const calls = []
  const sampleView = {
    owners: [{ key: 'b1', kind: 'bot', id: 'b1', name: 'Chief' }],
    models: [{ key: 'deepseek/v4', provider: 'deepseek', model: 'v4', name: 'V4' }],
    kinds: ['chat'],
    rows: [['2026-12-20 10', 0, 0, 0, 100, 0, 0, 50, 1]],
    now: '2026-12-20 12',
    scanning: false,
    firstHour: '2026-01-01 00',
    modelTotals: { 'deepseek/v4': 150 },
    dailyTotals: { '2026-12-20': 150 },
    activeDays: ['2026-01-01', '2026-12-20'],
    metaFocus: null,
  }
  const actions = {
    usage: (options) => {
      calls.push(options)
      return Promise.resolve(sampleView)
    },
  }
  const roster = { byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {} }

  // Mounted while inactive: emits zero usage calls even as timers advance.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: false }))
  t.mock.timers.tick(60_000)
  assert.equal(calls.length, 0)

  // Becoming active triggers an immediate bounded refresh with metadata.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  await Promise.resolve()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].includeMeta, true)
  assert.equal(typeof calls[0].sinceMs, 'number')

  // Polling runs while active.
  t.mock.timers.tick(20_000)
  await Promise.resolve()
  assert.equal(calls.length, 2)

  // Switching away pauses polling completely.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: false }))
  t.mock.timers.tick(60_000)
  await Promise.resolve()
  assert.equal(calls.length, 2)

  // Returning to active resumes immediately.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  await Promise.resolve()
  assert.equal(calls.length, 3)

  // Changing focusId while active refreshes immediately with focusKey.
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b1' }))
  await Promise.resolve()
  assert.equal(calls.length, 4)
  assert.equal(calls[3].focusKey, 'owner:b1')
})

test('UsagePage distinguishes empty selected window (non-null firstHour) from empty lifetime usage', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const roster = { byId: {}, roomsById: {} }
  const actions = {
    usage: () => Promise.resolve({
      owners: [],
      models: [],
      kinds: [],
      rows: [],
      now: '2026-12-20 12',
      scanning: false,
      firstHour: '2026-01-01 00',
      modelTotals: { 'deepseek/v4': 1000 },
      dailyTotals: {},
      activeDays: ['2026-01-01'],
      metaFocus: null,
    }),
  }
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  await Promise.resolve()
  await Promise.resolve()
  const tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-empty').length, 0)
  assert.ok(findAll(tree, n => n.props?.className === 'bt-us-top').length > 0)
})

test('Usage page uses inline-size container queries, minmax stat tracks, 2x2 dividers, and scrollable heatmap wrapper', async () => {
  const { harness, Heat, USAGE_CSS } = await load()

  // Root container query and narrow breakpoint.
  assert.match(USAGE_CSS, /\.bt-us\{[^}]*container-type:inline-size/)
  assert.doesNotMatch(USAGE_CSS, /@media \(max-width:780px\)/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{/)

  // Wide and narrow stat grid tracks and 2x2 dividers.
  assert.match(USAGE_CSS, /\.bt-us-stats\{[^}]*grid-template-columns:minmax\(0,1\.6fr\) repeat\(3,minmax\(0,1fr\)\)/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-stats\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-stat:nth-child\(odd\)\{border-left:0\}/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-stat:nth-child\(n\+3\)\{border-top:1px solid var\(--bt-line\)\}/)

  // Picker footer wraps in narrow containers.
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-pick-foot\{[^}]*flex-wrap:wrap[^}]*white-space:normal/)

  // Heatmap scroll wrapper edge fades and narrow scroll rules.
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=start\]/)
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=end\]/)
  assert.match(USAGE_CSS, /\.bt-us-heat-wrap\[data-fade-x=both\]/)
  assert.match(USAGE_CSS, /@container \(max-width:680px\)\{[\s\S]*\.bt-us-heat-wrap\{[^}]*overflow-x:auto/)

  // Heat renders .bt-us-heat-months and .bt-us-heat-plot inside .bt-us-heat-wrap, leaving head and scale stationary.
  const view = {
    now: '2026-12-19 10',
    owners: [{ kind: 'bot', id: 'b1', name: 'Helper' }],
    models: [{ id: 'deepseek/v4', name: 'DeepSeek-V4' }],
    rows: [['2026-12-19 09', 0, 0, 'chat', 1000, 500, 400, 2]],
  }
  const tree = harness.render(harness.React.createElement(Heat, { view, ownerAt: -1, modelAt: -1, paint: 'var(--bt-accent)', index: 4 }))
  const heatCard = findAll(tree, n => n.props?.className === 'bt-us-card bt-us-heat')[0]
  assert.ok(heatCard, 'expected Heat card to render')
  const directClasses = (heatCard.children ?? []).map(c => c?.props?.className)
  assert.deepEqual(directClasses, ['bt-us-card-head', 'bt-us-heat-wrap', 'bt-us-heat-scale'])
  const wrap = heatCard.children[1]
  const wrapClasses = (wrap.children ?? []).map(c => c?.props?.className)
  assert.deepEqual(wrapClasses, ['bt-us-heat-months', 'bt-us-heat-plot'])
  harness.unmount()
})

test('UsagePage keeps displayed range paired with loaded view during range reload and error', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const roster = { byId: {}, roomsById: {} }
  const resolvers = []
  const view7d = {
    owners: [{ kind: 'bot', id: 'b1', key: 'b1', name: 'Helper' }],
    models: [{ key: 'deepseek/v4', provider: 'deepseek', model: 'v4', name: 'DeepSeek-V4' }],
    kinds: ['chat'],
    rows: [['2026-12-20 11', 0, 0, 0, 1000, 0, 0, 500, 2]],
    now: '2026-12-20 12',
    scanning: false,
    firstHour: '2026-11-01 00',
    modelTotals: { 'deepseek/v4': 1500 },
    dailyTotals: { '2026-12-20': 1500 },
    activeDays: ['2026-12-20'],
    metaFocus: null,
  }
  const actions = {
    usage: () => new Promise((resolve, reject) => resolvers.push({ resolve, reject })),
  }
  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  assert.equal(resolvers.length, 1)
  resolvers[0].resolve(view7d)
  await Promise.resolve()
  await Promise.resolve()

  let tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  // 7d has 7 columns (one per day).
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-col').length, 7)

  // Click the 30d tab: RPC is still pending, so columns stay bound to loaded 7d view and aria-busy is set.
  const tabButtons = findAll(tree, n => n.type === 'button' && n.props?.['aria-pressed'] !== undefined)
  const tab30d = tabButtons.find(btn => JSON.stringify(btn.children).includes('30'))
  assert.ok(tab30d, 'expected 30d tab button')
  tab30d.props.onClick()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  assert.equal(resolvers.length, 2)
  assert.equal(tree.props?.['aria-busy'], true)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-col').length, 7)

  // If the 30d request fails, error is shown, aria-busy clears while idle, and columns still stay bound to loaded 7d view (no mismatched 30d summary).
  resolvers[1].reject(new Error('network down'))
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true }))
  assert.equal(findAll(tree, n => n.props?.className === 'bt-error').length, 1)
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-col').length, 7)
})

test('UsagePage pairs loaded view with focusId during focus switch/error and preserves overview heatmap on unknown focus', async (t) => {
  const { harness, UsagePage } = await load()
  t.after(() => harness.unmount())
  const roster = { byId: {}, roomsById: {} }
  const resolvers = []
  const overview = {
    owners: [{ kind: 'bot', id: 'b1', key: 'b1', name: 'Helper' }],
    models: [{ key: 'deepseek/v4', provider: 'deepseek', model: 'v4', name: 'DeepSeek-V4' }],
    kinds: ['chat'],
    rows: [['2026-12-20 11', 0, 0, 0, 1000, 0, 0, 500, 2]],
    now: '2026-12-20 12',
    scanning: false,
    firstHour: '2026-06-01 00',
    modelTotals: { 'deepseek/v4': 2500 },
    dailyTotals: { '2026-06-01': 1000, '2026-12-20': 1500 },
    activeDays: ['2026-06-01', '2026-12-20'],
    metaFocus: null,
  }
  const focusedB2 = {
    owners: [
      { kind: 'bot', id: 'b1', key: 'b1', name: 'Helper' },
      { kind: 'bot', id: 'b2', key: 'b2', name: 'Writer' },
    ],
    models: [{ key: 'deepseek/v4', provider: 'deepseek', model: 'v4', name: 'DeepSeek-V4' }],
    kinds: ['chat'],
    rows: [['2026-12-20 11', 0, 0, 0, 1000, 0, 0, 500, 2]],
    now: '2026-12-20 12',
    scanning: false,
    firstHour: '2026-06-01 00',
    modelTotals: { 'deepseek/v4': 2500 },
    dailyTotals: { '2026-06-01': 1000 },
    activeDays: ['2026-06-01'],
    metaFocus: 'owner:b2',
  }
  const actions = {
    usage: () => new Promise((resolve, reject) => resolvers.push({ resolve, reject })),
  }
  const activeHeatCells = tree => findAll(tree, n => n.props?.className === 'bt-us-cell' && n.props?.['data-heat-i'] !== undefined && (n.children?.length ?? 0) > 0).length

  harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: null }))
  resolvers[0].resolve(overview)
  await Promise.resolve()
  await Promise.resolve()

  let tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: null }))
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(activeHeatCells(tree), 2)

  // Switch to owner:b2 (not present in overview.owners): while RPC is pending, aria-busy is set and heatmap stays on overview's 2 active days (not truncated to 1 bounded row).
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b2' }))
  assert.equal(resolvers.length, 2)
  assert.equal(tree.props?.['aria-busy'], true)
  assert.equal(activeHeatCells(tree), 2)

  // If the focused RPC fails, aria-busy clears while idle waiting for retry and heatmap still stays paired with loaded overview (not truncated).
  resolvers[1].reject(new Error('rpc failed'))
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b2' }))
  assert.equal(findAll(tree, n => n.props?.className === 'bt-error').length, 1)
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(activeHeatCells(tree), 2)

  // Switching to a new focus starts a fresh in-flight request (re-arming aria-busy) and renders focused profile + 1-day heatmap once resolved.
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b1' }))
  assert.equal(resolvers.length, 3)
  assert.equal(tree.props?.['aria-busy'], true)
  resolvers[2].resolve({ ...focusedB2, owners: [{ kind: 'bot', id: 'b1', key: 'b1', name: 'Helper' }], metaFocus: 'owner:b1' })
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:b1' }))
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-profile').length, 1)
  assert.equal(activeHeatCells(tree), 1)

  // Switch to unknown owner:missing; host falls back to metaFocus: null with full overview dailyTotals.
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:missing' }))
  assert.equal(resolvers.length, 4)
  assert.equal(tree.props?.['aria-busy'], true)
  resolvers[3].resolve(overview)
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render(harness.React.createElement(UsagePage, { actions, roster, active: true, focusId: 'owner:missing' }))
  assert.equal(tree.props?.['aria-busy'], undefined)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-us-profile').length, 0)
  assert.equal(activeHeatCells(tree), 2)
})

