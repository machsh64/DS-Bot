import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// voice.js imports react; the client tests bundle it and stub react, as the
// other client tests do.
const bundle = await build({
  stdin: { contents: "export { LiveVoicePod, watchReply, transcribeUtterance } from './src/client/voice.js'", resolveDir: dirname(dirname(fileURLToPath(import.meta.url))) },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
let activeHooks = null
const defaultHooks = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }),
  Fragment: 'fragment',
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: make => make(),
  useCallback: fn => fn,
  useRef: current => ({ current }),
  useId: () => 'id',
  useSyncExternalStore: (_sub, get) => get(),
  createContext: initial => ({ value: initial, Provider: () => null }),
  useContext: ctx => ctx.value,
}
const platform = {
  react: new Proxy(defaultHooks, {
    get(target, prop) {
      return activeHooks?.[prop] ?? target[prop]
    },
  }),
  'react-dom': { createPortal: node => node },
  '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
}
// The bundle's sandbox gets the browser APIs the client code uses: the VM
// context carries only the globals put on it.
const fakeWindow = {
  addEventListener() {},
  removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}
const fakeDocument = {
  addEventListener() {},
  removeEventListener() {},
}
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  AbortController, AbortSignal, btoa, atob, setTimeout, clearTimeout,
  requestAnimationFrame: () => 1,
  cancelAnimationFrame() {},
  window: fakeWindow,
  document: fakeDocument,
  navigator: {},
  require: name => platform[name] ?? {},
})
const { LiveVoicePod, watchReply, transcribeUtterance } = module.exports

// transcribeUtterance is the utterance lifecycle the pane runs per recording:
// isCurrent() stands in for its turn guard (pause/close/session-switch bump it)
// and ctl for the shared slot pause/close/unmount abort.
const wave = new Uint8Array([1, 2, 3])
const catalog = { maxAudioBytes: 1000, maxDurationSeconds: 30, selection: { providerId: 'p', language: 'auto' } }
const utterance = ({ isCurrent = () => true, transcribe, finish, ...calls }) => transcribeUtterance({
  speech: { transcribe }, catalog,
  capture: { finish: finish ?? (async () => wave) },
  isCurrent,
  ctl: calls.ctl ?? { current: null },
  submit: calls.submit ?? (() => {}),
  resume: calls.resume ?? (() => {}),
  fail: calls.fail ?? (() => {}),
})

test('a finished recording is transcribed once and submitted', async () => {
  const events = []
  const speech = { transcribe: async (request, signal) => { events.push(['transcribe', signal.aborted]); return { ok: true, value: { text: 'hello' } } } }
  await utterance({ transcribe: speech.transcribe, submit: text => events.push(['submit', text]), resume: () => events.push(['resume']), fail: () => events.push(['fail']) })
  assert.deepEqual(events, [['transcribe', false], ['submit', 'hello']])
})

test('a recording with nothing in it goes back to listening without a request', async () => {
  const events = []
  await utterance({ finish: async () => null, transcribe: async () => { events.push(['transcribe']); return { ok: true, value: { text: 'x' } } }, resume: () => events.push(['resume']) })
  assert.deepEqual(events, [['resume']])
})

test('a transcript landing after pause or unmount does not submit', async () => {
  // The pane's turn guard flips while the paid request is out: the answer is
  // dropped, nothing is submitted and the pane does not resume recording.
  let current = true
  const events = []
  await utterance({ isCurrent: () => current, transcribe: async () => { current = false; return { ok: true, value: { text: 'late' } } }, submit: text => events.push(['submit', text]), resume: () => events.push(['resume']) })
  assert.deepEqual(events, [])
})

test('the pending transcription is aborted and its result dropped', async () => {
  // What pause/close does to the shared slot: the request's signal aborts and
  // the late answer never submits.
  const ctl = { current: null }
  const events = []
  const pending = utterance({
    ctl, events,
    transcribe: (request, signal) => new Promise(resolve => signal.addEventListener('abort', () => {
      events.push(['aborted', signal.aborted])
      resolve({ ok: true, value: { text: 'late' } })
    })),
    submit: text => events.push(['submit', text]),
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.notEqual(ctl.current, null)
  ctl.current.abort()
  await pending
  assert.deepEqual(events, [['aborted', true]])
  assert.equal(ctl.current, null)
})

test('a session switch during recording drops the transcript without resuming', async () => {
  let current = true
  const events = []
  const pending = utterance({ isCurrent: () => current, finish: async () => { current = false; return wave }, transcribe: async () => { events.push(['transcribe']); return { ok: true, value: { text: 'x' } } }, resume: () => events.push(['resume']) })
  await pending
  assert.deepEqual(events, [])
})

test('a transcription failure while current is a note, not a submission', async () => {
  const events = []
  await utterance({ transcribe: async () => ({ ok: false, error: { message: 'down' } }), submit: text => events.push(['submit', text]), fail: error => events.push(['fail', error.kind]) })
  assert.deepEqual(events, [['fail', 'service']])
})

test('a reply published synchronously during subscribe is spoken once', () => {
  const consumed = []
  // DSH's target publishes on subscribe, before watch() returns the disposer.
  const watch = (listener) => { listener(); return () => {} }
  const off = watchReply(() => 'the answer', watch, text => consumed.push(text))
  assert.deepEqual(consumed, ['the answer'])
  off()
})

test('watchReply waits for the reply, speaks it once, then stops', () => {
  const consumed = []
  const calls = []
  let text
  const listeners = new Set()
  const off = watchReply(
    () => text,
    (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    (value) => { calls.push('consume'); consumed.push(value) })
  assert.deepEqual(consumed, [])
  text = 'first'
  for (const listener of listeners) listener()
  assert.deepEqual(consumed, ['first'])
  assert.equal(listeners.size, 0)
  // A later publish must not speak the same reply again.
  text = 'again'
  assert.deepEqual(consumed, ['first'])
  assert.equal(calls.length, 1)
  off()
})

function mountPod(props) {
  const states = []
  const refs = []
  const effects = []
  let stateIndex = 0
  let phaseSlot = -1
  let noteSlot = -1
  let refIndex = 0
  let effectIndex = 0
  let mounted = true
  let stateUpdatesAfterUnmount = 0
  let lastTree = null

  const hooks = {
    createElement: (type, p, ...children) => ({
      type,
      props: { ...(p ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children },
    }),
    Fragment: 'fragment',
    useState(initial) {
      const idx = stateIndex++
      if (!(idx in states)) {
        const value = typeof initial === 'function' ? initial() : initial
        states[idx] = value
        if (phaseSlot === -1 && value === 'connecting') phaseSlot = idx
        if (noteSlot === -1 && value === '') noteSlot = idx
      }
      const setState = (next) => {
        if (!mounted) { stateUpdatesAfterUnmount += 1; return }
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useRef(initial) {
      const idx = refIndex++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    useEffect(fn, deps) {
      const idx = effectIndex++
      const prev = effects[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((value, i) => !Object.is(value, prev.deps[i]))
      if (changed) effects[idx] = { fn, deps, cleanup: prev?.cleanup, dirty: true }
    },
    useLayoutEffect(fn, deps) { hooks.useEffect(fn, deps) },
    useMemo: make => make(),
    useCallback: fn => fn,
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
    createContext: initial => ({ value: initial, Provider: () => null }),
    useContext: ctx => ctx.value,
  }

  const expand = (node) => {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
    const children = node.props?.children
    return children === undefined ? node : { ...node, props: { ...node.props, children: expand(children) } }
  }

  const render = () => {
    stateIndex = 0
    refIndex = 0
    effectIndex = 0
    activeHooks = hooks
    try {
      lastTree = expand(LiveVoicePod(props))
      for (const eff of effects) {
        if (eff?.dirty) {
          eff.dirty = false
          eff.cleanup?.()
          eff.cleanup = eff.fn()
        }
      }
    } finally {
      activeHooks = null
    }
    return lastTree
  }

  const find = (node, pred) => {
    if (node == null || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const item of node) { const found = find(item, pred); if (found) return found }
      return null
    }
    if (pred(node)) return node
    if (node.props?.panel) {
      const found = find(node.props.panel, pred)
      if (found) return found
    }
    return find(node.props?.children, pred)
  }

  const unmount = () => {
    mounted = false
    for (const eff of effects) eff?.cleanup?.()
  }

  return {
    render,
    unmount,
    find: pred => find(lastTree, pred),
    phase: () => states[phaseSlot],
    note: () => states[noteSlot],
    stateUpdatesAfterUnmount: () => stateUpdatesAfterUnmount,
  }
}

test('LiveVoicePod startSetup catches prepare() rejection and synchronous throws without hanging in preparing', async (t) => {
  const rejections = []
  const onRejection = (error) => { rejections.push(error) }
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  const speech = {
    catalog: async () => ({
      ok: true,
      value: {
        providers: [{ id: 'local', preparation: { phase: 'unprepared' } }],
        selection: { providerId: 'local' },
      },
    }),
  }

  // 1) Async rejection in openSetup.prepare() resets phase to 'setup' with error note.
  let mode = 'reject'
  const pod = mountPod({
    sessionId: 'b1',
    open: true,
    roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, prefs: {} },
    actions: {
      speech: () => speech,
      voiceSetup: () => ({
        prepare: () => (mode === 'reject'
          ? Promise.reject(new Error('network offline'))
          : (() => { throw new Error('sync prepare error') })()),
      }),
    },
  })
  t.after(() => pod.unmount())

  pod.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  pod.render()
  assert.equal(pod.phase(), 'setup')

  const setupBtn = pod.find(node => node.type === 'button' && node.props?.children === 'Set up voice input')
  assert.ok(setupBtn, 'setup button rendered in setup phase')
  setupBtn.props.onClick()
  assert.equal(pod.phase(), 'preparing')

  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(pod.phase(), 'setup', 'rejected prepare() must reset phase back to setup')
  assert.match(pod.note(), /network offline/)

  // 2) Synchronous throw in openSetup.prepare() also resets cleanly without hanging.
  mode = 'throw'
  pod.render()
  const retryBtn = pod.find(node => node.type === 'button' && node.props?.children === 'Set up voice input')
  assert.ok(retryBtn)
  assert.doesNotThrow(() => retryBtn.props.onClick())
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(pod.phase(), 'setup', 'synchronous throw in prepare() must reset phase back to setup')
  assert.match(pod.note(), /sync prepare error/)
  assert.deepEqual(rejections, [], 'prepare() failures must never leak unhandledRejection')
})

test('LiveVoicePod startSetup ignores late prepare() settlement after unmount', async (t) => {
  const rejections = []
  const onRejection = (error) => { rejections.push(error) }
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  const deferred = Promise.withResolvers()
  const speech = {
    catalog: async () => ({
      ok: true,
      value: {
        providers: [{ id: 'local', preparation: { phase: 'unprepared' } }],
        selection: { providerId: 'local' },
      },
    }),
  }
  const pod = mountPod({
    sessionId: 'b1',
    open: true,
    roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, prefs: {} },
    actions: {
      speech: () => speech,
      voiceSetup: () => ({ prepare: () => deferred.promise }),
    },
  })

  pod.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  pod.render()
  assert.equal(pod.phase(), 'setup')

  const setupBtn = pod.find(node => node.type === 'button' && node.props?.children === 'Set up voice input')
  setupBtn.props.onClick()
  assert.equal(pod.phase(), 'preparing')

  pod.unmount()
  deferred.reject(new Error('late rejection after unmount'))
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(pod.stateUpdatesAfterUnmount(), 0, 'unmounted LiveVoicePod must not call setState after prepare() settles')
  assert.deepEqual(rejections, [], 'late prepare() rejection after unmount must not leak unhandledRejection')
})

test('LiveVoicePod ignores slow prepare() false/rejection after polling already exited preparing into connecting', async (t) => {
  const rejections = []
  const onRejection = (error) => { rejections.push(error) }
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  let modelReady = false
  const speech = {
    catalog: async () => ({
      ok: true,
      value: {
        providers: [{
          id: 'local',
          available: modelReady,
          preparation: { phase: modelReady ? 'ready' : 'unprepared' },
        }],
        selection: { providerId: 'local' },
      },
    }),
  }

  for (const outcome of ['false', 'reject']) {
    modelReady = false
    const deferred = Promise.withResolvers()
    const pod = mountPod({
      sessionId: 'b1',
      open: true,
      roster: { byId: { b1: { id: 'b1', name: 'Chief' } }, prefs: {} },
      actions: {
        speech: () => speech,
        voiceSetup: () => ({ prepare: () => deferred.promise }),
      },
    })
    t.after(() => pod.unmount())

    pod.render()
    await new Promise(resolve => setTimeout(resolve, 25))
    pod.render()
    assert.equal(pod.phase(), 'setup')

    const setupBtn = pod.find(node => node.type === 'button' && node.props?.children === 'Set up voice input')
    setupBtn.props.onClick()
    assert.equal(pod.phase(), 'preparing')
    // Render while preparing so the polling useEffect arms its 800ms timer.
    pod.render()

    // Background download completes before slow openSetup.prepare() settles; polling switches
    // phase to 'connecting' (and starts the live session).
    modelReady = true
    await new Promise(resolve => setTimeout(resolve, 900))
    assert.notEqual(pod.phase(), 'preparing', `${outcome}: polling exited preparing once model became usable`)
    assert.notEqual(pod.phase(), 'setup', `${outcome}: polling switched into connecting/live session`)
    const activePhase = pod.phase()

    // Now the stale slow prepare() RPC finally resolves `false` or rejects.
    if (outcome === 'false') deferred.resolve(false)
    else deferred.reject(new Error('late rpc timeout'))
    await new Promise(resolve => setTimeout(resolve, 25))

    assert.equal(pod.phase(), activePhase, `${outcome}: stale prepare() result must not overwrite active session back to setup`)
    pod.unmount()
  }
  assert.deepEqual(rejections, [], 'late prepare() rejection must not leak unhandledRejection')
})
