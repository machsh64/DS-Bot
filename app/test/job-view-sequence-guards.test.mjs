import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { BackgroundJobPanel } from './ui/src/background-job-panel.js'
      export { ClassicJobsMenu } from './ui/src/classic-sidebar.js'
    `,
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
  plugins: [{
    name: 'job-guard-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /\/api\.js$/ }, (args) => {
        if (args.path.includes('ds-bot/src/client/api.js') || args.importer.includes('ds-bot/src/client')) {
          return { path: 'client-api', namespace: 'job-guard-stub' }
        }
        if (args.path === './api.js' && args.importer.includes('app/ui/src')) {
          return { path: 'app-api', namespace: 'job-guard-stub' }
        }
        return undefined
      })
      bundler.onLoad({ filter: /^client-api$/, namespace: 'job-guard-stub' }, () => ({
        contents: `
          export const call = (...args) => globalThis.__jobCall(...args)
          export const callKeepalive = () => {}
          export const hostUrl = p => p
          export const apiBase = () => '/api/bot'
        `,
        loader: 'js',
      }))
      bundler.onLoad({ filter: /^app-api$/, namespace: 'job-guard-stub' }, () => ({
        contents: `
          export const openFeed = () => () => {}
          export const openSessionFollow = () => ({ close() {}, reopen() {} })
        `,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives', namespace: 'job-guard-stub' }))
      bundler.onLoad({ filter: /^dsh-primitives$/, namespace: 'job-guard-stub' }, () => ({
        contents: `
          import { createElement as h } from 'react'
          export const MarkdownText = ({ text }) => h('div', null, text ?? '')
          export const FishLogo = () => h('span', null)
          export const writeClipboard = async () => true
          export const fileSizeText = (b) => b + ' B'
          export const fileExtension = () => ''
        `,
        loader: 'js',
      }))
    },
  }],
})

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
  await new Promise(resolve => setTimeout(resolve, 0))
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createFeed() {
  const listeners = new Set()
  return {
    on(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    emit(event, data) {
      for (const fn of [...listeners]) fn(event, data)
    },
  }
}

function createHarness(callHandler) {
  let active = null
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity) },
  })
  let idSeq = 0
  const depsChanged = (prev, deps) => (
    !prev
    || !deps
    || deps.length !== prev.deps.length
    || deps.some((d, k) => !Object.is(d, prev.deps[k]))
  )

  const reactStub = {
    createElement,
    createContext: value => ({ Provider: ({ children }) => children, _currentValue: value }),
    useContext: ctx => ctx?._currentValue,
    memo: fn => fn,
    forwardRef: fn => fn,
    Suspense: ({ children }) => children,
    Fragment: ({ children }) => ({ type: 'fragment', props: { children } }),
    useId() {
      const i = active.i++
      if (!(i in active.s)) active.s[i] = `id-${++idSeq}`
      return active.s[i]
    },
    useState(init) {
      const i = active.i++
      const slots = active.s
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      const set = (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }
      return [slots[i], set]
    },
    useRef(init) {
      const i = active.i++
      if (!(i in active.s)) active.s[i] = { current: init }
      return active.s[i]
    },
    useMemo(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (depsChanged(prev, deps)) {
        active.s[i] = { deps, val: fn() }
      }
      return active.s[i].val
    },
    useCallback(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (depsChanged(prev, deps)) {
        active.s[i] = { deps, val: fn }
      }
      return active.s[i].val
    },
    useEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (depsChanged(prev, deps)) {
        active.e.push({ i, fn, deps, prev })
      }
    },
    useLayoutEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (depsChanged(prev, deps)) {
        active.e.push({ i, fn, deps, prev })
      }
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap()
    },
  }

  const win = {
    location: { origin: 'http://127.0.0.1:41901', href: 'http://127.0.0.1:41901/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false }),
    innerWidth: 1280,
    innerHeight: 800,
  }
  let hidden = false
  const docListeners = new Map()
  const doc = {
    body: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    documentElement: { dataset: {} },
    get hidden() { return hidden },
    activeElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
    querySelector: () => null,
  }
  const intervals = new Map()
  let intervalId = 0
  const trackedSetInterval = (fn, ms) => {
    const id = ++intervalId
    intervals.set(id, { fn, ms })
    return id
  }
  const trackedClearInterval = (id) => { intervals.delete(id) }
  const setHidden = (nextHidden) => {
    hidden = nextHidden
    for (const fn of Array.from(docListeners.get('visibilitychange') ?? [])) fn()
  }

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    window: win,
    document: doc,
    navigator: { platform: 'MacIntel', userAgent: 'Mac OS X' },
    __jobCall: callHandler,
    module: { exports: {} },
    exports: {},
    require: id => (id === 'react' ? reactStub : id === 'react-dom' ? { createPortal: node => node } : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  function mount(Comp, initialProps) {
    let props = initialProps
    const states = new Map()

    const renderNode = (node, path, deferEffects = false, pendingEffects = []) => {
      if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((c, idx) => renderNode(c, `${path}.${idx}`, deferEffects, pendingEffects))
      if (typeof node.type === 'function') {
        const key = `${path}:${node.props?.key ?? ''}:${node.type.name || 'fn'}`
        const st = states.get(key) ?? { s: [] }
        states.set(key, st)
        const prev = active
        active = { i: 0, s: st.s, e: [] }
        const out = node.type(node.props ?? {})
        const queued = active.e
        active = prev
        const runEffects = () => {
          for (const item of queued) {
            if (typeof item.prev?.cleanup === 'function') item.prev.cleanup()
            const cleanup = item.fn()
            st.s[item.i] = { deps: item.deps, cleanup }
          }
        }
        if (deferEffects) pendingEffects.push(runEffects)
        else runEffects()
        return renderNode(out, `${key}>`, deferEffects, pendingEffects)
      }
      if (node.props?.children) {
        return {
          ...node,
          props: {
            ...node.props,
            children: renderNode(node.props.children, `${path}.c`, deferEffects, pendingEffects),
          },
        }
      }
      return node
    }

    return {
      render(nextProps) {
        if (nextProps !== undefined) props = nextProps
        return renderNode({ type: Comp, props }, 'root')
      },
      renderWithoutEffects(nextProps) {
        if (nextProps !== undefined) props = nextProps
        const pendingEffects = []
        const tree = renderNode({ type: Comp, props }, 'root', true, pendingEffects)
        return {
          tree,
          flushEffects() {
            for (const run of pendingEffects) run()
          },
        }
      },
      unmount() {
        for (const st of states.values()) {
          for (const slot of st.s) {
            if (slot && typeof slot.cleanup === 'function') slot.cleanup()
          }
        }
      },
    }
  }

  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return textOf(node.props?.children)
  }

  const all = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const c of node) all(c, pred, out)
      return out
    }
    if (pred(node)) out.push(node)
    if (node.props?.children) all(node.props.children, pred, out)
    return out
  }

  return { exports: sandbox.module.exports, mount, textOf, all, intervals, setHidden, docListeners }
}

test('BackgroundJobPanel ignores out-of-order job-read responses and errors after (sessionId, jobId) switch', async () => {
  const calls = []
  const pending = new Map()
  const h = createHarness((endpoint, params) => {
    calls.push({ endpoint, params: { ...params } })
    const d = deferred()
    const key = `${params.sessionId}:${params.jobId}:${calls.length}`
    pending.set(key, d)
    return d.promise
  })
  const { BackgroundJobPanel } = h.exports
  const feed = createFeed()
  const unavailableEvents = []

  const inst = h.mount(BackgroundJobPanel, {
    sessionId: 's1',
    jobId: 'job-1',
    feed,
    initialStatus: 'running',
    onUnavailable: v => unavailableEvents.push(v),
  })
  try {
    inst.render()
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], { endpoint: 'job-read', params: { sessionId: 's1', jobId: 'job-1', from: 0 } })
    const req1 = pending.get('s1:job-1:1')

    // Switch to (s2, job-2) while (s1, job-1) is still pending.
    inst.render({
      sessionId: 's2',
      jobId: 'job-2',
      feed,
      initialStatus: 'running',
      onUnavailable: v => unavailableEvents.push(v),
    })
    assert.equal(calls.length, 2, 'switching identity must immediately trigger a fresh job-read')
    assert.deepEqual(calls[1], { endpoint: 'job-read', params: { sessionId: 's2', jobId: 'job-2', from: 0 } })
    const req2 = pending.get('s2:job-2:2')

    // Resolve job-2 first.
    req2.resolve({
      job: { id: 'job-2', status: 'running' },
      chunks: [{ text: 'job-2 output\n' }],
      next: 42,
    })
    await flushMicrotasks()
    let tree = inst.render()
    assert.match(h.textOf(tree), /job-2 output/)

    // Now resolve stale job-1 late with conflicting output, status, and higher cursor.
    req1.resolve({
      job: { id: 'job-1', status: 'failed' },
      chunks: [{ text: 'STALE job-1 output\n' }],
      next: 999,
    })
    await flushMicrotasks()
    tree = inst.render()
    const txt = h.textOf(tree)
    assert.match(txt, /job-2 output/)
    assert.doesNotMatch(txt, /STALE job-1 output/, 'late job-read response must be ignored')
    assert.equal(tree.props['data-status'], 'running', 'late job-read status must not overwrite active job')

    // Verify offsetRef was NOT corrupted by req1's next: 999.
    feed.emit('jobs', { sessionId: 's2', jobId: 'job-2' })
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2], { endpoint: 'job-read', params: { sessionId: 's2', jobId: 'job-2', from: 42 } })
    const req3 = pending.get('s2:job-2:3')

    // Switch to (s3, job-3) while req3 is in flight, then reject req3 with bot/not-found.
    inst.render({
      sessionId: 's3',
      jobId: 'job-3',
      feed,
      initialStatus: 'running',
      onUnavailable: v => unavailableEvents.push(v),
    })
    assert.equal(calls.length, 4)
    assert.deepEqual(calls[3], { endpoint: 'job-read', params: { sessionId: 's3', jobId: 'job-3', from: 0 } })
    const req4 = pending.get('s3:job-3:4')

    req3.reject(Object.assign(new Error('not found'), { code: 'bot/not-found' }))
    await flushMicrotasks()
    assert.deepEqual(unavailableEvents, [], 'late error from previous job must not mark active job unavailable')

    req4.resolve({
      job: { id: 'job-3', status: 'completed' },
      chunks: [{ text: 'job-3 done\n' }],
      next: 11,
    })
    await flushMicrotasks()
    tree = inst.render()
    assert.match(h.textOf(tree), /job-3 done/)
    assert.equal(tree.props['data-status'], 'completed')
  } finally {
    inst.unmount()
  }
})

test('BackgroundJobPanel dirty-retry uses latest refresh ref and never refetches a previous job after identity switch', async () => {
  const calls = []
  const queue = []
  const h = createHarness((endpoint, params) => {
    calls.push({ endpoint, params: { ...params } })
    const d = deferred()
    queue.push(d)
    return d.promise
  })
  const { BackgroundJobPanel } = h.exports
  const feed = createFeed()

  const inst = h.mount(BackgroundJobPanel, { sessionId: 's1', jobId: 'job-1', feed, initialStatus: 'running' })
  try {
    inst.render()
    assert.equal(calls.length, 1)

    // Trigger a feed event while req1 is in flight -> sets dirtyRef = true.
    feed.emit('jobs', { sessionId: 's1', jobId: 'job-1' })
    assert.equal(calls.length, 1, 'busy request defers follow-up via dirtyRef')

    // Resolve req1 on the same identity -> dirty retry must immediately fetch from new offset.
    queue[0].resolve({
      job: { id: 'job-1', status: 'running' },
      chunks: [{ text: 'part-1\n' }],
      next: 12,
    })
    await flushMicrotasks()
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], { endpoint: 'job-read', params: { sessionId: 's1', jobId: 'job-1', from: 12 } })

    // Now mark req2 dirty while in flight, then re-render with (s2, job-2) BEFORE effects flush,
    // and resolve req2 in that window so finally's dirty-retry sees the updated activeTargetRef.
    feed.emit('jobs', { sessionId: 's1', jobId: 'job-1' })
    const pendingCommit = inst.renderWithoutEffects({ sessionId: 's2', jobId: 'job-2', feed, initialStatus: 'running' })

    queue[1].resolve({
      job: { id: 'job-1', status: 'running' },
      chunks: [{ text: 'stale-part-2\n' }],
      next: 24,
    })
    await flushMicrotasks()

    // Because activeTargetRef already points to (s2, job-2), finally must skip the dirty retry
    // instead of issuing either a stale (s1, job-1) fetch or a premature (s2, job-2) fetch with stale offset.
    assert.equal(calls.length, 2, 'must skip transitional dirty retry when identity changed before effects flush')

    // Flush the identity reset effect -> resets offset to 0 and fetches (s2, job-2) from 0.
    pendingCommit.flushEffects()
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2], { endpoint: 'job-read', params: { sessionId: 's2', jobId: 'job-2', from: 0 } })
    assert.equal(
      calls.slice(2).some(c => c.params.sessionId === 's1' || c.params.jobId === 'job-1'),
      false,
      'must never refetch the previous (s1, job-1) after switching identity',
    )

    queue[2].resolve({
      job: { id: 'job-2', status: 'completed' },
      chunks: [{ text: 'fresh-job-2\n' }],
      next: 12,
    })
    await flushMicrotasks()
    const tree = inst.render()
    assert.match(h.textOf(tree), /fresh-job-2/)
    assert.doesNotMatch(h.textOf(tree), /stale-part-2/)
  } finally {
    inst.unmount()
  }
})

test('BackgroundJobPanel retains buffered logs and offset across initialStatus transitions and keeps initialStatus fallback', async () => {
  const calls = []
  const queue = []
  const h = createHarness((endpoint, params) => {
    calls.push({ endpoint, params: { ...params } })
    const d = deferred()
    queue.push(d)
    return d.promise
  })
  const { BackgroundJobPanel } = h.exports
  const feed = createFeed()

  const inst = h.mount(BackgroundJobPanel, { sessionId: 's1', jobId: 'job-1', feed, initialStatus: 'running' })
  try {
    let tree = inst.render()
    assert.equal(tree.props['data-status'], 'running', 'uses initialStatus fallback before job-read resolves')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].params.from, 0)

    // Before job-read resolves, changing initialStatus updates fallback display status without resetting/refetching.
    tree = inst.render({ sessionId: 's1', jobId: 'job-1', feed, initialStatus: 'stopping' })
    assert.equal(tree.props['data-status'], 'stopping', 'fallback display status updates from initialStatus before job populates')
    assert.equal(calls.length, 1, 'initialStatus change must not trigger a new offset-zero job-read')

    // First job-read resolves with output and next offset 15.
    queue[0].resolve({
      job: { id: 'job-1', status: 'running' },
      chunks: [{ text: 'line-1\n' }],
      next: 15,
    })
    await flushMicrotasks()
    tree = inst.render()
    assert.match(h.textOf(tree), /line-1/)
    assert.equal(tree.props['data-status'], 'running')

    // Transition initialStatus from running -> stopping -> completed while (sessionId, jobId) stays the same.
    tree = inst.render({ sessionId: 's1', jobId: 'job-1', feed, initialStatus: 'stopping' })
    assert.match(h.textOf(tree), /line-1/, 'segments must remain intact on stopping transition')
    assert.equal(calls.length, 1, 'stopping transition must not trigger offset-zero refetch')

    tree = inst.render({ sessionId: 's1', jobId: 'job-1', feed, initialStatus: 'completed' })
    assert.match(h.textOf(tree), /line-1/, 'segments must remain intact on completed transition')
    assert.equal(calls.length, 1, 'completed transition must not trigger offset-zero refetch')

    // Subsequent feed update continues reading from offset 15 (not 0) and appends output.
    feed.emit('jobs', { sessionId: 's1', jobId: 'job-1' })
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], { endpoint: 'job-read', params: { sessionId: 's1', jobId: 'job-1', from: 15 } })
    queue[1].resolve({
      job: { id: 'job-1', status: 'completed' },
      chunks: [{ text: 'line-2\n' }],
      next: 22,
    })
    await flushMicrotasks()
    tree = inst.render()
    const txt = h.textOf(tree)
    assert.match(txt, /line-1/)
    assert.match(txt, /line-2/)
    assert.equal(tree.props['data-status'], 'completed')
  } finally {
    inst.unmount()
  }
})

test('ClassicJobsMenu clears prior jobs immediately on session switch and ignores late job-list responses and errors', async () => {
  const calls = []
  const pending = new Map()
  const h = createHarness((endpoint, params) => {
    calls.push({ endpoint, params: { ...params } })
    const d = deferred()
    pending.set(`${params.sessionId}:${calls.length}`, d)
    return d.promise
  })
  const { ClassicJobsMenu } = h.exports
  const feed = createFeed()

  // Mount for session s1 and resolve jobs.
  const inst = h.mount(ClassicJobsMenu, { sessionId: 's1', feed, readOnly: false })
  try {
    inst.render()
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], { endpoint: 'job-list', params: { sessionId: 's1' } })
    pending.get('s1:1').resolve({
      jobs: [{ id: 's1-job', status: 'running', label: 'Session 1 build' }],
    })
    await flushMicrotasks()

    let tree = inst.render()
    assert.ok(tree, 'renders jobs menu pill when s1 has jobs')
    const btn = h.all(tree, n => n.type === 'button' && n.props?.['data-classic-jobs'] === '')[0]
    btn.props.onClick()
    tree = inst.render()
    assert.match(h.textOf(tree), /Session 1 build/)
    // Opening the popover triggers a refresh for s1 (call #2) — leave it pending to test late resolution!
    assert.equal(calls.length, 2)
    const lateS1Success = pending.get('s1:2')

    // Switch to session s2 while s1's job-list is still pending.
    tree = inst.render({ sessionId: 's2', feed, readOnly: false })
    // After the session effect runs setJobs(EMPTY_LIST), re-rendering must show no stale s1 jobs.
    tree = inst.render()
    assert.equal(tree, null, 'switching sessionId must clear prior jobs immediately')
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2], { endpoint: 'job-list', params: { sessionId: 's2' } })
    const s2Req = pending.get('s2:3')

    // Resolve s2 first, then resolve late s1 response.
    s2Req.resolve({
      jobs: [{ id: 's2-job', status: 'running', label: 'Session 2 test' }],
    })
    await flushMicrotasks()
    tree = inst.render()
    assert.match(h.textOf(tree), /Session 2 test/)
    assert.doesNotMatch(h.textOf(tree), /Session 1 build/)

    lateS1Success.resolve({
      jobs: [{ id: 's1-late', status: 'running', label: 'STALE Session 1' }],
    })
    await flushMicrotasks()
    tree = inst.render()
    assert.match(h.textOf(tree), /Session 2 test/)
    assert.doesNotMatch(h.textOf(tree), /STALE Session 1/, 'late job-list response from earlier session must be discarded')

    // Trigger a refresh on s2 (call #4), then switch to s3 (call #5), resolve s3, and reject s2 late.
    feed.emit('jobs', { sessionId: 's2' })
    assert.equal(calls.length, 4)
    const lateS2Error = pending.get('s2:4')

    inst.render({ sessionId: 's3', feed, readOnly: false })
    assert.equal(calls.length, 5)
    assert.deepEqual(calls[4], { endpoint: 'job-list', params: { sessionId: 's3' } })
    pending.get('s3:5').resolve({
      jobs: [{ id: 's3-job', status: 'completed', label: 'Session 3 done' }],
    })
    await flushMicrotasks()
    tree = inst.render()
    assert.match(h.textOf(tree), /Session 3 done/)

    lateS2Error.reject(new Error('session closed'))
    await flushMicrotasks()
    tree = inst.render()
    assert.match(h.textOf(tree), /Session 3 done/, 'late job-list error from earlier session must not clear active jobs')
  } finally {
    inst.unmount()
  }
})

test('BackgroundJobPanel stops 1 Hz clock on endedAt or terminal status and pauses/resyncs timers when hidden', async () => {
  const calls = []
  const queue = []
  const h = createHarness((endpoint, params) => {
    calls.push({ endpoint, params: { ...params } })
    const d = deferred()
    queue.push(d)
    return d.promise
  })
  const { BackgroundJobPanel } = h.exports
  const feed = createFeed()
  const startedAt = Date.now() - 5_000

  const inst = h.mount(BackgroundJobPanel, { sessionId: 's1', jobId: 'job-1', feed, initialStatus: 'running' })
  try {
    inst.render()
    assert.equal(calls.length, 1)
    assert.deepEqual([...h.intervals.values()].map(v => v.ms), [1500], 'poll interval armed before job startedAt loads')

    // Load running job with startedAt -> both 1500ms poll and 1000ms clock intervals are active.
    queue[0].resolve({
      job: { id: 'job-1', status: 'running', startedAt },
      chunks: [],
      next: 0,
    })
    await flushMicrotasks()
    inst.render()
    assert.deepEqual(
      [...h.intervals.values()].map(v => v.ms).sort((a, b) => a - b),
      [1000, 1500],
      'running job with startedAt arms both 1 Hz clock and 1.5s poll',
    )

    // Hiding the window pauses BOTH intervals (0 active timers).
    h.setHidden(true)
    assert.equal(h.intervals.size, 0, 'hidden document clears both poll and clock intervals')

    // Unhiding resyncs immediately (issues job-read) and resumes both intervals.
    h.setHidden(false)
    assert.equal(calls.length, 2, 'unhiding immediately triggers job-read refresh')
    assert.deepEqual(
      [...h.intervals.values()].map(v => v.ms).sort((a, b) => a - b),
      [1000, 1500],
      'unhiding resumes both 1 Hz clock and 1.5s poll',
    )

    // Receiving a finite endedAt stops the 1 Hz clock even before status transitions.
    queue[1].resolve({
      job: { id: 'job-1', status: 'running', startedAt, endedAt: startedAt + 8_000 },
      chunks: [],
      next: 0,
    })
    await flushMicrotasks()
    inst.render()
    assert.deepEqual([...h.intervals.values()].map(v => v.ms), [1500], 'finite endedAt stops 1 Hz clock interval')

    // Transitioning to terminal status ('completed') clears ALL intervals and stays quiet across visibility changes.
    feed.emit('jobs', { sessionId: 's1', jobId: 'job-1' })
    assert.equal(calls.length, 3)
    queue[2].resolve({
      job: { id: 'job-1', status: 'completed', startedAt, finishedAt: startedAt + 9_000 },
      chunks: [{ text: 'done\n' }],
      next: 5,
    })
    await flushMicrotasks()
    inst.render()
    assert.equal(h.intervals.size, 0, 'terminal job status leaves zero running intervals')

    h.setHidden(true)
    h.setHidden(false)
    assert.equal(h.intervals.size, 0, 'visibilitychange after terminal status must not restart intervals')
    assert.equal(calls.length, 3, 'visibilitychange after terminal status must not refetch')
  } finally {
    inst.unmount()
  }
  assert.equal(h.intervals.size, 0)
  assert.equal(h.docListeners.get('visibilitychange')?.size ?? 0, 0)
})
