import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { WorkerRoutingSection } from './src/client/worker-settings.js'",
      "export { settingControls } from './src/client/settings-intent-model.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const slots = []
let idx = 0
let concrete = null
let props = {}
let pendingEffects = []
let rendering = false
let needsRerender = false

const depsChanged = (prev, next) => {
  if (!prev || !next || prev.length !== next.length) return true
  return prev.some((value, i) => !Object.is(value, next[i]))
}

const expand = (node) => {
  if (node === null || node === undefined || node === false || node === true) return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

const flushEffects = () => {
  const queue = pendingEffects
  pendingEffects = []
  for (const run of queue) run()
}

const rerender = () => {
  if (rendering) {
    needsRerender = true
    return
  }
  let passes = 0
  do {
    needsRerender = false
    rendering = true
    idx = 0
    try {
      concrete = expand(mod.exports.WorkerRoutingSection(props))
    } finally {
      rendering = false
    }
    flushEffects()
    passes += 1
  } while (needsRerender && passes < 20)
}

const resetSlots = () => {
  for (const slot of slots) {
    if (slot && typeof slot.cleanup === 'function') slot.cleanup()
  }
  slots.length = 0
  pendingEffects = []
}

const scheduleEffect = (fn, deps) => {
  const i = idx++
  const prev = slots[i]
  if (!prev || depsChanged(prev.deps, deps)) {
    const entry = { deps, cleanup: prev?.cleanup }
    slots[i] = entry
    pendingEffects.push(() => {
      if (typeof entry.cleanup === 'function') entry.cleanup()
      const cleanup = fn()
      entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    })
  }
}

const react = {
  createElement: (type, p, ...children) => ({ type, props: { ...p, children } }),
  Fragment: 'fragment',
  useCallback: fn => fn,
  useMemo: make => make(),
  useEffect: scheduleEffect,
  useLayoutEffect: scheduleEffect,
  useId: () => ':r0:',
  useState: (init) => {
    const i = idx++
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
    return [slots[i], (value) => {
      const next = typeof value === 'function' ? value(slots[i]) : value
      if (Object.is(next, slots[i])) return
      slots[i] = next
      rerender()
    }]
  },
  useRef: (current) => {
    const i = idx++
    if (!(i in slots)) slots[i] = { current }
    return slots[i]
  },
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  setTimeout,
  clearTimeout,
  window: { matchMedia: () => ({ matches: true }), addEventListener() {}, removeEventListener() {} },
  document: { documentElement: { style: {} } },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: n => n } : {}),
})

const flatten = (node, out = []) => {
  if (node === null || node === undefined || node === false || node === true) return out
  if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  flatten(node.props?.children, out)
  return out
}

const collect = (match, root = concrete) => {
  const out = []
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (match(node)) out.push(node)
    walk(node.props?.children)
  }
  walk(root)
  return out
}

const button = text => collect(n => n.type === 'button' && flatten(n).join('') === text)[0]
const render = (nextProps) => {
  resetSlots()
  props = {
    roster: { models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }], bots: [], prefs: {} },
    actions: { setPrefs: async () => ({}), setAllWorkMode: async () => ({ switched: [], skipped: [], unchanged: 0 }) },
    run: task => Promise.resolve(task).then(() => true, () => false),
    readOnly: false,
    ...nextProps,
  }
  rerender()
}

const flush = () => new Promise(resolve => setTimeout(resolve, 10))
const applyPrefPatch = (patch) => {
  const nextPrefs = { ...(props.roster.prefs ?? {}) }
  if ('defaultWorkMode' in patch) {
    if (patch.defaultWorkMode === 'router') nextPrefs.defaultWorkMode = 'router'
    else delete nextPrefs.defaultWorkMode
  }
  props = { ...props, roster: { ...props.roster, prefs: nextPrefs } }
  rerender()
}

test('WorkerRoutingSection saves defaultWorkMode immediately when no switchable model Bots differ (ignoring local-agent and unpicked-model Bots)', async () => {
  const savedPrefs = []
  const bulkCalls = []
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [
        { id: 'local1', name: 'Claude', model: 'local-claude-cli/default', engine: 'local-claude-cli' },
        { id: 'unpicked', name: 'Main' },
      ],
      prefs: {},
    },
    actions: {
      setPrefs: async (patch) => {
        savedPrefs.push(JSON.parse(JSON.stringify(patch)))
        applyPrefPatch(patch)
        return patch
      },
      setAllWorkMode: async (mode, opts) => { bulkCalls.push({ mode, opts }); return { switched: [], skipped: [], unchanged: 0 } },
    },
  })
  assert.equal(button('Work directly').props['aria-pressed'], true)
  assert.equal(collect(n => n.props?.['data-setting'] === 'default-work-mode').length, 1)
  assert.equal(collect(n => n.props?.['data-work-mode-sync'] !== undefined).length, 0)

  button('Router').props.onClick()
  await flush()
  assert.deepEqual(savedPrefs, [{ defaultWorkMode: 'router' }])
  assert.deepEqual(bulkCalls, [])
  assert.equal(button('Router').props['aria-pressed'], true)
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] !== undefined).length, 0)
  assert.equal(collect(n => n.props?.['data-work-mode-sync'] !== undefined).length, 0)
  resetSlots()
})

test('WorkerRoutingSection confirms before switching differing model Bots, supports New Bots only, and reports partial busy skips', async () => {
  const savedPrefs = []
  const bulkCalls = []
  const bots = [
    { id: 'chief', name: 'Chief', model: 'ds/flash' },
    { id: 'coder', name: 'Coder', model: 'ds/flash' },
    { id: 'local1', name: 'Codex', model: 'local-codex-cli/default', engine: 'local-codex-cli' },
  ]
  render({
    roster: { models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }], bots, prefs: {} },
    actions: {
      setPrefs: async (patch) => { savedPrefs.push(JSON.parse(JSON.stringify(patch))); return patch },
      setAllWorkMode: async (mode, opts) => {
        bulkCalls.push({ mode, opts: JSON.parse(JSON.stringify(opts)) })
        return {
          workMode: mode,
          switched: [{ id: 'chief', name: 'Chief' }],
          skipped: [{ id: 'coder', name: 'Coder', reason: 'Wait for the current turn to finish before starting a new part' }],
          unchanged: 0,
        }
      },
    },
  })

  // Clicking Router stages confirmation counting only the 2 model Bots (excluding Codex local agent).
  button('Router').props.onClick()
  assert.equal(button('Router').props['aria-pressed'], true)
  const confirm = collect(n => n.props?.['data-global-work-mode-confirm'] === 'router')
  assert.equal(confirm.length, 1)
  assert.match(flatten(confirm[0]).join(' '), /2 model Bots currently work directly/)
  assert.ok(button('New Bots only'))
  assert.ok(button('Switch 2 Bots'))

  // Choosing New Bots only saves the default pref without calling setAllWorkMode.
  button('New Bots only').props.onClick()
  await flush()
  assert.deepEqual(savedPrefs, [{ defaultWorkMode: 'router' }])
  assert.deepEqual(bulkCalls, [])

  // Re-opening from Direct and choosing Switch 2 Bots saves default and bulk-switches, reporting switched + skipped.
  savedPrefs.length = 0
  button('Router').props.onClick()
  button('Switch 2 Bots').props.onClick()
  await flush()
  assert.deepEqual(savedPrefs, [{ defaultWorkMode: 'router' }])
  assert.deepEqual(bulkCalls, [{ mode: 'router', opts: { changeWorkMode: true } }])
  const result = collect(n => n.props?.['data-work-mode-result'] !== undefined)
  assert.equal(result.length, 1)
  const text = flatten(result[0]).join(' ')
  assert.match(text, /Switched 1 Bot\./)
  assert.match(text, /Skipped Coder — Wait for the current turn to finish before starting a new part/)
  resetSlots()
})

test('WorkerRoutingSection keeps confirmation open while bulk switch is in flight, retries after synced failure, and drops retry if default reverts', async () => {
  const savedPrefs = []
  let bulkDeferred = Promise.withResolvers()
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'chief', name: 'Chief', model: 'ds/flash' }],
      prefs: {},
    },
    actions: {
      setPrefs: async (patch) => {
        savedPrefs.push(JSON.parse(JSON.stringify(patch)))
        applyPrefPatch(patch)
        return patch
      },
      setAllWorkMode: () => bulkDeferred.promise,
    },
  })

  button('Router').props.onClick()
  button('Switch 1 Bot').props.onClick()
  await flush()

  // Mid-flight: setPrefs already updated roster.prefs.defaultWorkMode -> router,
  // yet the confirmation box must stay open in "Switching…" without flashing the mismatch bar.
  assert.deepEqual(savedPrefs, [{ defaultWorkMode: 'router' }])
  assert.equal(button('Router').props['aria-pressed'], true)
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] === 'router').length, 1)
  assert.equal(collect(n => n.props?.['data-work-mode-sync'] !== undefined).length, 0)
  assert.equal(button('Switching…')?.props.disabled, true)

  // Bulk failure with synced defaultWorkMode='router' retains retry confirm aligned with Router choice.
  bulkDeferred.reject(new Error('Host busy'))
  await flush()
  assert.equal(button('Router').props['aria-pressed'], true)
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] === 'router').length, 1)
  assert.equal(button('New Bots only'), undefined)
  assert.match(flatten(collect(n => n.props?.role === 'alert')[0]).join(' '), /Host busy/)

  // Retry succeeds without calling setPrefs a second time.
  bulkDeferred = Promise.withResolvers()
  button('Switch 1 Bot').props.onClick()
  bulkDeferred.resolve({ workMode: 'router', switched: [{ id: 'chief', name: 'Chief' }], skipped: [], unchanged: 0 })
  await flush()
  assert.equal(savedPrefs.length, 1)
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] !== undefined).length, 0)
  assert.match(flatten(collect(n => n.props?.['data-work-mode-result'] !== undefined)[0]).join(' '), /Switched 1 Bot\./)

  // Regression guard: if another window reverts defaultWorkMode back to direct while bulk switch fails,
  // confirmation MUST close instead of offering a router bulk switch while Choice shows Work directly.
  const revertedBulk = Promise.withResolvers()
  let bulkCalls = 0
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'chief', name: 'Chief', model: 'ds/flash' }],
      prefs: {},
    },
    actions: {
      setPrefs: async (patch) => { applyPrefPatch(patch); return patch },
      setAllWorkMode: () => { bulkCalls += 1; return revertedBulk.promise },
    },
  })
  button('Router').props.onClick()
  button('Switch 1 Bot').props.onClick()
  await flush()
  // External window reverts defaultWorkMode to direct before setAllWorkMode rejects.
  applyPrefPatch({ defaultWorkMode: 'direct' })
  revertedBulk.reject(new Error('Host busy'))
  await flush()
  assert.equal(bulkCalls, 1)
  assert.equal(button('Work directly').props['aria-pressed'], true)
  assert.equal(button('Router').props['aria-pressed'], false)
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] !== undefined).length, 0)
  assert.match(flatten(collect(n => n.props?.role === 'alert')[0]).join(' '), /Host busy/)
  resetSlots()
})

test('WorkerRoutingSection reports superseded bulk switches distinctly instead of ordinary completion', async () => {
  let response = { workMode: 'router', switched: [{ id: 'chief', name: 'Chief' }], skipped: [], unchanged: 0, superseded: true }
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'chief', name: 'Chief', model: 'ds/flash' }],
      prefs: { defaultWorkMode: 'router' },
    },
    actions: {
      setPrefs: async () => ({}),
      setAllWorkMode: async () => response,
    },
  })
  button('Apply to 1 Bot').props.onClick()
  button('Switch 1 Bot').props.onClick()
  await flush()
  let feedback = flatten(collect(n => n.props?.['data-work-mode-result'] !== undefined)[0]).join(' ')
  assert.match(feedback, /Switched 1 Bot before a newer work mode change took over\./)
  assert.doesNotMatch(feedback, /Switched 1 Bot\./)

  response = { workMode: 'router', switched: [], skipped: [], unchanged: 0, superseded: true }
  button('Apply to 1 Bot').props.onClick()
  button('Switch 1 Bot').props.onClick()
  await flush()
  feedback = flatten(collect(n => n.props?.['data-work-mode-result'] !== undefined)[0]).join(' ')
  assert.match(feedback, /Stopped because a newer work mode change took over\./)
  resetSlots()
})

test('WorkerRoutingSection shows mismatch sync bar when defaultWorkMode is already set and some model Bots still differ', async () => {
  const bulkCalls = []
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [
        { id: 'chief', name: 'Chief', model: 'ds/flash', workMode: 'router' },
        { id: 'coder', name: 'Coder', model: 'ds/flash' },
      ],
      prefs: { defaultWorkMode: 'router' },
    },
    actions: {
      setPrefs: async () => { throw new Error('should not re-save pref') },
      setAllWorkMode: async (mode, opts) => {
        bulkCalls.push({ mode, opts: JSON.parse(JSON.stringify(opts)) })
        return { workMode: mode, switched: [{ id: 'coder', name: 'Coder' }], skipped: [], unchanged: 1 }
      },
    },
  })

  const syncBar = collect(n => n.props?.['data-work-mode-sync'] === 1)
  assert.equal(syncBar.length, 1)
  assert.match(flatten(syncBar[0]).join(' '), /1 model Bot still works directly\./)
  assert.ok(button('Apply to 1 Bot'))

  button('Apply to 1 Bot').props.onClick()
  assert.equal(button('New Bots only'), undefined)
  assert.ok(button('Switch 1 Bot'))
  button('Switch 1 Bot').props.onClick()
  await flush()
  assert.deepEqual(bulkCalls, [{ mode: 'router', opts: { changeWorkMode: true } }])
  resetSlots()
})

test('WorkerRoutingSection handles reverse router -> direct switch, setPrefs failure retention, readOnly, and stale pendingMode reset', async () => {
  const bulkCalls = []
  let failPrefs = true
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [
        { id: 'chief', name: 'Chief', model: 'ds/flash', workMode: 'router' },
        { id: 'coder', name: 'Coder', model: 'ds/flash', workMode: 'router' },
      ],
      prefs: { defaultWorkMode: 'router' },
    },
    actions: {
      setPrefs: async (patch) => {
        if (failPrefs) throw new Error('Prefs save failed')
        applyPrefPatch(patch)
        return {}
      },
      setAllWorkMode: async (mode, opts) => {
        bulkCalls.push({ mode, opts: JSON.parse(JSON.stringify(opts)) })
        return { workMode: mode, switched: [{ id: 'chief', name: 'Chief' }, { id: 'coder', name: 'Coder' }], skipped: [], unchanged: 0 }
      },
    },
  })

  // Reverse switch router -> direct stages confirm with router-mode copy.
  button('Work directly').props.onClick()
  assert.equal(button('Work directly').props['aria-pressed'], true)
  const confirm = collect(n => n.props?.['data-global-work-mode-confirm'] === 'direct')
  assert.equal(confirm.length, 1)
  assert.match(flatten(confirm[0]).join(' '), /2 model Bots currently run in Router mode/)

  // If setPrefs rejects, confirmation stays open with error alert and New Bots only still retryable.
  button('Switch 2 Bots').props.onClick()
  await flush()
  assert.equal(bulkCalls.length, 0)
  assert.equal(button('Work directly').props['aria-pressed'], true)
  assert.ok(button('New Bots only'))
  assert.match(flatten(collect(n => n.props?.role === 'alert')[0]).join(' '), /Prefs save failed/)

  // Retrying after setPrefs recovers completes reverse bulk switch cleanly.
  failPrefs = false
  button('Switch 2 Bots').props.onClick()
  await flush()
  assert.deepEqual(bulkCalls, [{ mode: 'direct', opts: { changeWorkMode: true } }])
  assert.match(flatten(collect(n => n.props?.['data-work-mode-result'] !== undefined)[0]).join(' '), /Switched 2 Bots\./)

  // Stale pendingMode guard: opening Apply for router, then external flip of defaultWorkMode -> direct
  // must immediately close the confirmation (and disable buttons during exit) so stale buttons cannot switch.
  bulkCalls.length = 0
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'coder', name: 'Coder', model: 'ds/flash' }],
      prefs: { defaultWorkMode: 'router' },
    },
    actions: {
      setPrefs: async () => ({}),
      setAllWorkMode: async (mode, opts) => {
        bulkCalls.push({ mode, opts })
        return { workMode: mode, switched: [], skipped: [], unchanged: 0 }
      },
    },
  })
  button('Apply to 1 Bot').props.onClick()
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] === 'router').length, 1)
  // Simulate external pref change to direct while component stays mounted.
  applyPrefPatch({ defaultWorkMode: 'direct' })
  assert.equal(button('Work directly').props['aria-pressed'], true)
  // Immediately on the closing frame, Collapse marks aria-hidden/closed and even a stale click on
  // Collapse's frozen exit snapshot cannot trigger a bulk switch.
  const collapse = collect(n => n.props?.className === 'bt-collapse')[0]
  assert.ok(collapse)
  assert.equal(collapse.props['aria-hidden'], true)
  assert.equal(collapse.props['data-open'], undefined)
  const closingBtn = button('Switch 1 Bot')
  assert.ok(closingBtn)
  closingBtn.props.onClick()
  await flush()
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] !== undefined).length, 0)
  assert.equal(bulkCalls.length, 0)

  // readOnly disables Choice buttons and hides the mismatch sync bar.
  render({
    readOnly: true,
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'coder', name: 'Coder', model: 'ds/flash' }],
      prefs: { defaultWorkMode: 'router' },
    },
  })
  assert.equal(button('Work directly').props.disabled, true)
  assert.equal(button('Router').props.disabled, true)
  assert.equal(collect(n => n.props?.['data-work-mode-sync'] !== undefined).length, 0)

  // Cancelling a confirmation and later failing a direct saveDefaultOnly must render only one alert.
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'chief', name: 'Chief', model: 'ds/flash' }],
      prefs: {},
    },
    actions: {
      setPrefs: async () => { throw new Error('Save failed') },
      setAllWorkMode: async () => ({ switched: [], skipped: [], unchanged: 0 }),
    },
  })
  button('Router').props.onClick()
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] === 'router').length, 1)
  button('Cancel').props.onClick()
  // Even before Collapse finishes unmounting, failing a direct save must never duplicate role="alert".
  props = { ...props, roster: { ...props.roster, bots: [{ id: 'chief', name: 'Chief', model: 'ds/flash', workMode: 'router' }] } }
  rerender()
  button('Router').props.onClick()
  await flush()
  const alerts = collect(n => n.props?.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.match(flatten(alerts[0]).join(' '), /Save failed/)
  resetSlots()
})

test('settingControls exposes default-work-mode choice spec for Settings Intent under New Bots', () => {
  const directSpecs = mod.exports.settingControls({
    roster: { prefs: {}, bots: [], models: [] },
    actions: { setPrefs: async () => ({}) },
  })
  const direct = directSpecs.get('default-work-mode')
  assert.ok(direct)
  assert.equal(direct.source, 'Default work mode')
  assert.equal(direct.group, 'New Bots')
  assert.equal(direct.kind, 'choice')
  assert.equal(direct.value, 'direct')
  assert.deepEqual(Array.from(direct.options, ([id]) => id), ['direct', 'router'])

  const routerSpecs = mod.exports.settingControls({
    roster: { prefs: { defaultWorkMode: 'router' }, bots: [], models: [] },
    actions: { setPrefs: async () => ({}) },
  })
  assert.equal(routerSpecs.get('default-work-mode')?.value, 'router')
})
