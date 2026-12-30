// Issue #4162: in Team (Bot) mode every turn trigger in the transcript is a
// `TriggerCell`. Its `useSessions` selector maps the WHOLE session turn outline
// into a joined string, so N trigger nodes in one long chat scan an N-entry
// outline N times (O(N^2)) on mount and on every sessions-list notification.
// Classic Agent mode withdraws these cells, which is why it stays fast.
//
// Deterministic metric: each numeric element read of the projected `turnOutline`
// is counted through a Proxy. A shared/memoized outline summary costs O(N) reads
// for the whole conversation; a per-cell full scan costs O(N^2).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

function makeStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => { map.clear() },
  }
}

async function loadCells(extraGlobals = {}) {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/cells.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const states = []
  const refs = []
  const callbacks = []
  const memos = []
  let stateCursor = 0
  let refCursor = 0
  let callbackCursor = 0
  let memoCursor = 0
  const react = {
    Component: class {},
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createContext: (initial) => {
      const ctx = { value: initial }
      ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
      return ctx
    },
    useContext: ctx => ctx.value,
    useId: () => 'test-id',
    useCallback: (fn, deps) => {
      const idx = callbackCursor++
      const prev = callbacks[idx]
      if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useMemo: (make, deps) => {
      const idx = memoCursor++
      const prev = memos[idx]
      if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) memos[idx] = { value: make(), deps }
      return memos[idx].value
    },
    useRef: (initial) => {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    useState: (initial) => {
      const idx = stateCursor++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useSyncExternalStore: (_sub, get) => get(),
  }
  const platform = {
    react,
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
  }
  const vmSandbox = {
    module: mod,
    exports: mod.exports,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    AbortController,
    AbortSignal,
    btoa,
    atob,
    console,
    require: (name) => {
      if (name in platform) return platform[name]
      throw new Error(`unexpected require ${name}`)
    },
  }
  Object.defineProperties(vmSandbox, Object.getOwnPropertyDescriptors(extraGlobals))
  runInNewContext(bundled.outputFiles[0].text, vmSandbox)
  return {
    exports: mod.exports,
    resetRender: () => { stateCursor = 0; refCursor = 0; callbackCursor = 0; memoCursor = 0 },
  }
}

test('Team mode scans the whole turn outline once per trigger cell when a long chat opens (#4162)', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  const { exports, resetRender } = await loadCells({
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    localStorage: makeStorage(),
  })

  const sessionId = 's1'
  const count = 60
  let outlineReads = 0
  const entries = Array.from({ length: count }, (_, i) => ({ turn: i + 1, start: i * 1000, end: i * 1000 + 500, prompt: 'p', response: 'r' }))
  const outline = new Proxy(entries, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) outlineReads += 1
      return Reflect.get(target, prop, receiver)
    },
  })
  // The shell publishes the session's outline through its projections; the trigger
  // cell reads it from either place.
  const list = {
    byId: { [sessionId]: { projectionValues: { turnOutline: outline } } },
    projectionsBySession: { [sessionId]: { values: { turnOutline: outline } } },
  }
  const roster = {
    bots: [],
    byId: { [sessionId]: { id: 'b1', name: 'A', status: 'idle' } },
    rooms: [],
    roomsById: {},
    exchangeTurns: {},
    prefs: {},
    closedCards: {},
  }
  const actions = { noteTurnPeer() {}, openExchange() {}, openSession() {} }
  const useRoster = select => select(roster)
  const useSessions = select => select(list)
  const useTurnClock = select => select({})
  const useUi = select => select({ visits: {} })

  for (let i = 0; i < count; i += 1) {
    resetRender()
    exports.TriggerCell({
      node: {
        key: `trigger-${i}`,
        location: { turn: { turn: i + 1 } },
        data: { seq: i + 1, time: i * 1000, source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      },
      sessionId,
      useRoster,
      useSessions,
      useTurnClock,
      useUi,
      actions,
    })
  }

  // `count` cells must not each read all `count` outline entries (count^2 reads).
  assert.ok(
    outlineReads <= count * 4,
    `rendering ${count} trigger cells read the turn outline ${outlineReads} time(s); each cell re-scans the whole outline (expected O(N) <= ${count * 4})`,
  )
})
