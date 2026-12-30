// Test helpers for client components: bundle a module the way the plugin is built, and a
// small stateful React that keeps hook slots per component instance.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const clientBundleCache = new Map()

export function loadClientBundle(contents) {
  let pending = clientBundleCache.get(contents)
  if (!pending) {
    pending = build({
      stdin: { contents, resolveDir: join(repoRoot, 'ds-bot') },
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
      external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
      plugins: [{
        name: 'harness-packages',
        setup(bundler) {
          bundler.onResolve({ filter: /^@deepseek-ai\/(dsh-llm\/assistant-stream|dsh-util-values)$/ }, (args) => {
            try { return { path: fileURLToPath(import.meta.resolve(args.path)) } } catch { return { path: args.path, external: true } }
          })
        },
      }],
    }).then(({ outputFiles }) => outputFiles[0].text)
    pending.catch(() => { clientBundleCache.delete(contents) })
    clientBundleCache.set(contents, pending)
  }
  return pending
}

// Stateful React harness that tracks per-instance hook slots, effect deps/cleanups,
// and child-before-parent effect commit order (matching React's commit phase).
export function makeStatefulReact() {
  let active = null
  const instances = new Map()
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const slot = (init) => {
    const i = active.idx++
    if (!(i in active.hooks)) active.hooks[i] = init()
    return active.hooks[i]
  }
  const scheduleEffect = (fn, deps) => {
    const cell = slot(() => ({ deps: undefined, cleanup: undefined }))
    if (deps === undefined || !sameDeps(cell.deps, deps)) {
      active.pending.push(() => {
        if (typeof cell.cleanup === 'function') cell.cleanup()
        cell.deps = deps
        cell.cleanup = fn()
      })
    }
  }
  class Component {
    constructor(props) { this.props = props; this.state = {} }
    setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state) : next) } }
  }
  const React = {
    Component,
    Fragment: Symbol('Fragment'),
    memo: fn => ({ $$typeof: Symbol.for('react.memo'), type: fn }),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) }
    },
    useState(init) {
      const cell = slot(() => ({ value: typeof init === 'function' ? init() : init }))
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef(init) { return slot(() => ({ current: init })) },
    useMemo(fn, deps) {
      const cell = slot(() => ({ deps: undefined, value: undefined, ready: false }))
      if (!cell.ready || deps === undefined || !sameDeps(cell.deps, deps)) {
        cell.deps = deps
        cell.value = fn()
        cell.ready = true
      }
      return cell.value
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useId() { return 'bt-test-id' },
    useSyncExternalStore(_sub, getSnapshot) { return getSnapshot() },
    createContext(v) { return { Provider: ({ children }) => children, _v: v } },
    useContext(c) { return c?._v },
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
  }
  const resolveType = type => (type && typeof type === 'object' && type.$$typeof === Symbol.for('react.memo') ? type.type : type)
  function renderNode(node, path, seen, effects) {
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, `${path}[${i}]`, seen, effects))
    if (!node || typeof node !== 'object') return node
    const fn = resolveType(node.type)
    if (typeof fn === 'function') {
      const key = `${path}:${fn.name || 'fn'}:${node.props?.key ?? ''}`
      seen.add(key)
      let inst = instances.get(key)
      if (!inst) { inst = { hooks: [], idx: 0, pending: [] }; instances.set(key, inst) }
      let out
      if (fn.prototype && typeof fn.prototype.render === 'function') {
        const clsProps = { ...node.props, children: node.children }
        if (!inst.cls) inst.cls = new fn(clsProps)
        inst.cls.props = clsProps
        out = inst.cls.render()
      } else {
        const prev = active
        active = inst
        inst.idx = 0
        inst.pending = []
        try {
          out = fn({ ...node.props, children: node.children })
        } finally {
          active = prev
        }
      }
      // Children commit effects BEFORE their parent, matching React.
      const expanded = renderNode(out, key, seen, effects)
      effects.push(...inst.pending)
      inst.pending = []
      return expanded
    }
    return {
      ...node,
      children: (node.children ?? []).map((child, i) => renderNode(child, `${path}/${i}`, seen, effects)),
    }
  }
  function render(element, attachRefs) {
    const seen = new Set()
    const effects = []
    const tree = renderNode(element, 'root', seen, effects)
    for (const [key, inst] of [...instances.entries()]) {
      if (!seen.has(key)) {
        for (const hook of inst.hooks) {
          if (hook && typeof hook.cleanup === 'function') hook.cleanup()
        }
        instances.delete(key)
      }
    }
    if (attachRefs) attachRefs(tree)
    for (const run of effects) run()
    return tree
  }
  function unmount() {
    for (const inst of instances.values()) {
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') hook.cleanup()
      }
    }
    instances.clear()
  }
  return { React, render, unmount }
}

// Just enough of a window for an anchored menu to open: `attachMenus` (the second argument
// of `render`) gives each menu trigger a place on screen.
export const menuWindow = () => ({
  innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
})
export function attachMenus(node) {
  if (Array.isArray(node)) { node.forEach(attachMenus); return }
  if (!node || typeof node !== 'object') return
  const ref = node.props?.ref
  if (node.props?.['aria-haspopup'] === 'menu' && ref && typeof ref === 'object') {
    ref.current = { contains: () => false, focus() {}, getBoundingClientRect: () => ({ left: 900, right: 928, top: 100, bottom: 128, width: 28, height: 28 }) }
  }
  for (const child of node.children ?? []) attachMenus(child)
}
export const menuDocument = () => ({ body: null, activeElement: null, addEventListener() {}, removeEventListener() {} })
function nodesOf(node, match, out = []) {
  if (Array.isArray(node)) { for (const child of node) nodesOf(child, match, out); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  return nodesOf(node.children ?? [], match, out)
}
const words = node => (typeof node === 'object' && node !== null ? (Array.isArray(node) ? node : node.children ?? []).map(words).join('') : String(node ?? ''))
export const menuTrigger = (tree, name) => nodesOf(tree, node => node.type === 'button' && node.props?.['aria-label'] === `${name} actions`)[0]
/** Opens the menu of the row called `name`; `draw` renders with `attachMenus`. */
export function openMenu(draw, name) {
  menuTrigger(draw(), name).props.onClick()
  draw() // places the menu
  return nodesOf(draw(), node => node.props?.role === 'menuitem').map(node => ({ label: words(node), choose: () => node.props.onClick() }))
}
export const chooseMenu = (draw, name, label) => openMenu(draw, name).find(item => item.label === label).choose()
/** Presses the confirming button of the open confirmation. */
export const confirmDialog = draw => nodesOf(draw(), node => node.type === 'button' && node.props?.['data-confirm'] !== undefined)[0].props.onClick()
