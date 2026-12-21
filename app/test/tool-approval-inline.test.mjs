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
      export { ToolCallCard } from './ui/src/tool-card.js'
      export { ApprovalTail } from './ui/src/approval-tail.js'
      export { ApprovalTail as LazyApprovalTailWrapper } from './ui/src/lazy-client/approval-tail-lazy.js'
      export { makeTailContext } from '../ds-bot/src/client/request-registry.js'
      export { approvalCallKey, approvalCardKey } from '../ds-bot/src/client/approval-match.js'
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
    name: 'inline-approval-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'ia-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'ia-stub' }, () => ({
        contents: `
          export const MarkdownText = ({ text }) => text ?? null
          export const writeClipboard = async () => true
          export const fileExtension = () => ''
          export const fileSizeText = () => ''
        `,
        loader: 'js',
      }))
    },
  }],
})

function loadHarness() {
  let active = null
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity) },
  })
  const reactStub = {
    createElement,
    Component: class Component {
      constructor(props) { this.props = props; this.state = {} }
      render() { return this.props.children ?? null }
    },
    Suspense: ({ children }) => ({ type: 'suspense', props: { children } }),
    lazy: fn => Object.assign(props => ({ type: 'lazy', props }), { _load: fn }),
    createContext: value => ({ Provider: ({ children }) => children, _currentValue: value }),
    useContext: ctx => ctx?._currentValue,
    memo: fn => fn,
    Fragment: ({ children }) => ({ type: 'fragment', props: { children } }),
    useState(init) {
      const i = active.i++
      const slots = active.s
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
    },
    useRef(init) {
      const i = active.i++
      if (!(i in active.s)) active.s[i] = { current: init }
      return active.s[i]
    },
    useMemo(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.s[i] = { deps, val: fn() }
      }
      return active.s[i].val
    },
    useCallback: fn => fn,
    useId: () => 'inline-ap-id',
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    useEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
    useLayoutEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: { activeElement: null, querySelector: () => null },
    module: { exports: {} },
    exports: {},
    require: id => (id === 'react' ? reactStub : id === 'react-dom' ? { createPortal: n => n } : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  function mount(Comp, initialProps) {
    let props = initialProps
    const state = new Map()
    const renderNode = (node, path) => {
      if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((c, idx) => renderNode(c, `${path}.${idx}`))
      if (typeof node.type === 'function') {
        if (node.type.prototype && typeof node.type.prototype.render === 'function') {
          const inst = new node.type(node.props ?? {})
          return renderNode(inst.render(), `${path}:cls`)
        }
        const key = `${path}:${node.type.name || 'fn'}`
        const st = state.get(key) ?? { s: [] }
        state.set(key, st)
        const prev = active
        active = { i: 0, s: st.s, e: [] }
        const out = node.type(node.props ?? {})
        const queued = active.e
        active = prev
        for (const item of queued) {
          if (typeof item.prev?.cleanup === 'function') item.prev.cleanup()
          const cleanup = item.fn()
          st.s[item.i] = { deps: item.deps, cleanup }
        }
        return renderNode(out, `${key}:r`)
      }
      return { ...node, props: { ...(node.props ?? {}), children: renderNode(node.props?.children ?? [], `${path}:c`) } }
    }
    return {
      render(nextProps = props) {
        props = nextProps
        return renderNode(createElement(Comp, props), 'root')
      },
      unmount() {
        for (const st of state.values()) {
          for (const slot of st.s) if (typeof slot?.cleanup === 'function') slot.cleanup()
        }
      },
    }
  }
  const all = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) all(child, pred, out); return out }
    if (pred(node)) out.push(node)
    all(node.props?.children, pred, out)
    return out
  }
  return { exports: sandbox.module.exports, mount, all }
}

test('Classic ToolCallCard renders pending approval inline, skips settled calls, registers approvalNoteKeys, and suppresses ApprovalTail + lazy wrapper until unmount', () => {
  const { exports: { ToolCallCard, ApprovalTail, LazyApprovalTailWrapper, makeTailContext, approvalCallKey, approvalCardKey }, mount, all } = loadHarness()
  const cards = {}
  const actions = {
    noteCards(sessionId, ids, delta) {
      const bucket = cards[sessionId] ?? (cards[sessionId] = {})
      for (const id of ids) bucket[id] = (bucket[id] ?? 0) + delta
    },
    answerApproval() {},
  }
  const approval = {
    id: 'ap-inline-1',
    sessionId: 'classic-1',
    callId: 'call-run-1',
    callTurn: 3,
    tool: 'bash',
    detail: { code: 'echo hi', text: 'Run test command' },
    answerable: true,
  }
  const useWork = sel => sel({ approvals: [approval] })
  const useCards = sel => sel(cards)
  const makeCtx = () => makeTailContext({
    sessionId: 'classic-1',
    hooks: { useWork, useCards },
    actions,
    readOnly: false,
  })

  // Settled call (phase: 'result') never draws a live approval card.
  const settledInst = mount(ToolCallCard, {
    block: { callId: 'call-run-1', name: 'bash', phase: 'result', turn: 3 },
    turn: 3,
    sessionId: 'classic-1',
    actions,
    hooks: { useWork },
    readOnly: false,
  })
  assert.equal(all(settledInst.render(), n => n.props?.['data-approval-card'] === '').length, 0)
  settledInst.unmount()

  const toolInst = mount(ToolCallCard, {
    block: { callId: 'call-run-1', name: 'bash', phase: 'start', turn: 3 },
    turn: 3,
    sessionId: 'classic-1',
    actions,
    hooks: { useWork },
    readOnly: false,
  })
  const tailInst = mount(ApprovalTail, { ctx: makeCtx() })
  const lazyTailInst = mount(LazyApprovalTailWrapper, { ctx: makeCtx() })

  try {
    const toolTree = toolInst.render()
    assert.equal(all(toolTree, n => n.props?.['data-approval-card'] === '').length, 1, 'approval renders inline under the tool call')
    assert.equal(cards['classic-1'][approvalCallKey('call-run-1')], 1, 'inline approval registers call key synchronously via useLayoutEffect')
    assert.equal(cards['classic-1'][approvalCardKey('ap-inline-1')], 1, 'inline approval registers card id key synchronously via useLayoutEffect')

    // Because the approval is shown inline, both ApprovalTail and its lazy wrapper stay hidden.
    assert.equal(tailInst.render({ ctx: makeCtx() }), null)
    assert.equal(lazyTailInst.render({ ctx: makeCtx() }), null)
  } finally {
    toolInst.unmount()
    lazyTailInst.unmount()
  }

  // Once the inline tool call unmounts, noteCards drops to 0 and ApprovalTail takes over as fallback.
  assert.equal(cards['classic-1'][approvalCallKey('call-run-1')], 0)
  assert.equal(cards['classic-1'][approvalCardKey('ap-inline-1')], 0)
  const fallbackTree = tailInst.render({ ctx: makeCtx() })
  assert.equal(all(fallbackTree, n => n.props?.['data-approval-card'] === '').length, 1)
  tailInst.unmount()
})

test('subagent approval with colliding callId never hijacks parent ToolCallCard and stays visible in ApprovalTail even while parent call_0 is drawn inline', () => {
  const { exports: { ToolCallCard, ApprovalTail, makeTailContext, approvalCardKey }, mount, all } = loadHarness()
  const cards = {}
  const actions = {
    noteCards(sessionId, ids, delta) {
      const bucket = cards[sessionId] ?? (cards[sessionId] = {})
      for (const id of ids) bucket[id] = (bucket[id] ?? 0) + delta
    },
    answerApproval() {},
  }
  const parentApproval = {
    id: 'ap-parent-collision',
    sessionId: 'classic-parent-1',
    callId: 'call_0',
    callTurn: 1,
    tool: 'bash',
    detail: { code: 'echo parent' },
    answerable: true,
  }
  const subApproval = {
    id: 'ap-sub-collision',
    sessionId: 'classic-sub-1',
    ownerSessionId: 'classic-parent-1',
    callId: 'call_0',
    tool: 'bash',
    detail: { code: 'echo sub' },
    answerable: true,
  }
  const useWork = sel => sel({ approvals: [parentApproval, subApproval] })
  const useCards = sel => sel(cards)
  const makeCtx = () => makeTailContext({
    sessionId: 'classic-parent-1',
    hooks: { useWork, useCards },
    actions,
    readOnly: false,
  })

  const parentTool = mount(ToolCallCard, {
    block: { callId: 'call_0', name: 'bash', phase: 'start', turn: 1 },
    turn: 1,
    sessionId: 'classic-parent-1',
    actions,
    hooks: { useWork },
    readOnly: false,
  })
  const parentTail = mount(ApprovalTail, { ctx: makeCtx() })
  try {
    // Parent call_0 draws ONLY parentApproval, never subApproval.
    const parentTree = parentTool.render()
    assert.equal(all(parentTree, n => n.props?.['data-approval-card'] === '').length, 1, 'parent call draws only its own approval')
    assert.equal(cards['classic-parent-1']?.[approvalCardKey('ap-parent-collision')], 1)
    assert.equal(cards['classic-parent-1']?.[approvalCardKey('ap-sub-collision')] ?? 0, 0)
    // ApprovalTail suppresses parentApproval (drawn inline) but MUST still render subApproval despite colliding call_0!
    const tailTree = parentTail.render({ ctx: makeCtx() })
    const tailCards = all(tailTree, n => n.props?.['data-approval-card'] === '')
    assert.equal(tailCards.length, 1, 'subagent approval remains answerable in fallback RequestTail')
  } finally {
    parentTool.unmount()
    parentTail.unmount()
  }
})
