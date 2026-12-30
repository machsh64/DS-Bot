import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))

const { outputFiles } = await build({
  stdin: {
    contents: "export { ModelRetryRow } from './ui/src/session-rare-rows.js'",
    resolveDir: appDir,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  nodePaths: [join(appDir, 'node_modules')],
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
})

function createRetryHarness({ initialNow = 100_000, initialHidden = false } = {}) {
  let now = initialNow
  let hidden = initialHidden
  const listeners = new Set()
  const intervals = new Map()
  let intervalId = 0
  let active = null

  const depsChanged = (prev, deps) => (
    !prev
    || !deps
    || deps.length !== prev.deps.length
    || deps.some((d, k) => !Object.is(d, prev.deps[k]))
  )

  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } }),
    memo: fn => fn,
    useState(init) {
      const i = active.i++
      const slots = active.s
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      const set = (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }
      return [slots[i], set]
    },
    useMemo(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (depsChanged(prev, deps)) active.s[i] = { deps, val: fn() }
      return active.s[i].val
    },
    useEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (depsChanged(prev, deps)) active.e.push({ i, fn, deps, prev })
    },
  }

  const doc = {
    get hidden() { return hidden },
    addEventListener(type, fn) { if (type === 'visibilitychange') listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'visibilitychange') listeners.delete(fn) },
  }

  const sandbox = {
    console,
    Date: { now: () => now },
    Math,
    Number,
    String,
    setInterval: (fn, ms) => { const id = ++intervalId; intervals.set(id, { fn, ms }); return id },
    clearInterval: (id) => { intervals.delete(id) },
    document: doc,
    window: { innerWidth: 1280 },
    module: { exports: {} },
    exports: {},
    require: id => (id === 'react' ? reactStub : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  const { ModelRetryRow } = sandbox.module.exports
  const stateSlots = []

  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return textOf(node.props?.children)
  }

  return {
    intervals,
    listeners,
    setNow(next) { now = next },
    setHidden(nextHidden) {
      hidden = nextHidden
      for (const fn of Array.from(listeners)) fn()
    },
    render(row) {
      active = { i: 0, s: stateSlots, e: [] }
      const tree = ModelRetryRow({ row })
      const queued = active.e
      active = null
      for (const item of queued) {
        if (typeof item.prev?.cleanup === 'function') item.prev.cleanup()
        const cleanup = item.fn()
        stateSlots[item.i] = { deps: item.deps, cleanup }
      }
      return tree
    },
    textOf,
    unmount() {
      for (const slot of stateSlots) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
      }
    },
  }
}

test('ModelRetryRow pauses 250ms countdown while document is hidden and refreshes + resumes on visibilitychange', () => {
  const h = createRetryHarness({ initialNow: 100_000, initialHidden: false })
  const row = {
    current: {
      seq: 1,
      retry: 1,
      mode: 'normal',
      maxRetries: 3,
      retryState: 'scheduled',
      delayMs: 5_000,
      nextAt: 105_000,
    },
  }
  try {
    let tree = h.render(row)
    assert.match(h.textOf(tree), /5s/)
    assert.deepEqual([...h.intervals.values()].map(v => v.ms), [250], 'scheduled retry arms 250ms countdown interval')
    assert.equal(h.listeners.size, 1)

    // Hiding cancels the 250ms interval immediately.
    h.setHidden(true)
    assert.equal(h.intervals.size, 0, 'hidden document clears 250ms retry interval')

    // Advancing clock while hidden then unhiding refreshes remainingSeconds immediately and resumes interval.
    h.setNow(103_000)
    h.setHidden(false)
    tree = h.render(row)
    assert.match(h.textOf(tree), /2s/, 'unhiding refreshes remaining countdown immediately')
    assert.deepEqual([...h.intervals.values()].map(v => v.ms), [250], 'unhiding resumes 250ms countdown when >1s remains')

    // Once countdown hits <=1s, interval stops itself and visibility changes do not restart it.
    h.setNow(104_500)
    const [tick] = h.intervals.values()
    tick.fn()
    assert.equal(h.intervals.size, 0, 'interval stops once countdown reaches 1s')
    tree = h.render(row)
    assert.match(h.textOf(tree), /1s/)

    h.setHidden(true)
    h.setHidden(false)
    assert.equal(h.intervals.size, 0, 'unhiding at <=1s remaining must not restart interval')
  } finally {
    h.unmount()
  }
  assert.equal(h.intervals.size, 0)
  assert.equal(h.listeners.size, 0)
})

test('ModelRetryRow mounted while hidden or inactive arms zero countdown intervals', () => {
  const h = createRetryHarness({ initialNow: 100_000, initialHidden: true })
  const scheduledRow = {
    current: {
      seq: 2,
      retry: 1,
      mode: 'normal',
      maxRetries: 3,
      retryState: 'scheduled',
      delayMs: 4_000,
      nextAt: 104_000,
    },
  }
  try {
    h.render(scheduledRow)
    assert.equal(h.intervals.size, 0, 'mounting scheduled retry while hidden must not arm interval')
    assert.equal(h.listeners.size, 1)

    h.setNow(101_000)
    h.setHidden(false)
    const tree = h.render(scheduledRow)
    assert.match(h.textOf(tree), /3s/)
    assert.equal(h.intervals.size, 1, 'unhiding arms 250ms countdown interval')

    // Switching to cancelled stops the interval and removes visibilitychange listener.
    h.render({
      current: { ...scheduledRow.current, retryState: 'cancelled' },
    })
    assert.equal(h.intervals.size, 0)
    assert.equal(h.listeners.size, 0)
  } finally {
    h.unmount()
  }
})
