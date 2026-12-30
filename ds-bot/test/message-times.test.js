import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// cells.js and user-message.js import react; the client tests bundle them and stub
// react, as the other client tests do.
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundle = await build({
  stdin: {
    contents: "export { AssistantCell } from './src/client/cells.js'\nexport { UserMessageCell } from './src/client/user-message.js'",
    resolveDir: root,
  },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, AbortController, fetch,
  require: (name) => {
    const platform = {
      react: {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: initial => [initial, () => {}], useEffect: () => {}, useLayoutEffect: () => {}, useRef: current => ({ current }),
        useMemo: make => make(), useCallback: fn => fn, useId: () => 'mt-id',
        useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
        createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
        useContext: ctx => ctx.value, Fragment: 'fragment',
      },
      'react-dom': { createPortal: node => node },
      // The text projection of a DSH before 0.2.1-alpha.3; user-message.test.js covers later ones.
      '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null, projectUserText: text => text },
    }
    if (!(name in platform)) throw new Error('no platform module ' + name)
    return platform[name]
  },
})
const { AssistantCell, UserMessageCell } = module.exports

// Renders the named components of an element tree, leaving the rest as elements.
const expand = (node, names) => {
  if (Array.isArray(node)) return node.flatMap(child => expand(child, names))
  if (node === null || typeof node !== 'object') return node
  if (names.includes(node.type?.name)) return expand(node.type({ ...node.props, children: node.children }), names)
  return { ...node, children: node.children.map(child => expand(child, names)) }
}
const find = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => find(child, match))
  if (node === null || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...find(node.children, match)]
}
const times = (node, names = []) => find(expand(node, names), item => item.props?.className === 'bt-utime')

const roster = { bots: [], byId: { b: { id: 'b', name: 'Writer' } }, roomsById: {}, exchangeTurns: {} }
const userProps = (data = {}, sessionId = 'b') => ({
  node: { kind: 'message', data: { content: [{ type: 'text', text: 'hello' }], time: 1_700_000_000_000, ...data } },
  sessionId,
  useRoster: select => select(roster),
  actions: {},
})

test('a user message hides its clock and carries the exact time as a title, in its own chat as in a group', () => {
  for (const [sessionId, where] of [['b', 'own chat'], ['room-1', 'group']]) {
    const out = UserMessageCell(userProps({}, sessionId))
    // No visible per-message clock, and no empty time strip: the exact time
    // rides the message stack as a plain title tooltip, away from the hover tools.
    assert.equal(times(out).length, 0, where)
    assert.equal(out.props.className, 'bt-umsg', where)
    assert.equal(out.props.title, undefined, where)
    const [stack] = find(out, node => node.props?.className === 'bt-ustack')
    assert.equal(typeof stack.props.title, 'string', where)
    assert.match(stack.props.title, /\d{4}.*\d{1,2}:\d{2}/, where)
    assert.equal(find(out, node => node.props?.className === 'bt-ubody' && node.props?.title !== undefined).length, 0, where)
  }
})

test('a user message without a real time draws no time node and no title', () => {
  for (const time of [undefined, 'later']) {
    const out = UserMessageCell(userProps({ time }))
    assert.equal(times(out).length, 0)
    assert.equal(out.props.title, undefined)
    const [stack] = find(out, node => node.props?.className === 'bt-ustack')
    assert.equal(stack.props.title, undefined)
  }
})

const assistantProps = (data = {}, rosterPrefs) => ({
  node: {
    key: 'n10',
    location: { kind: 'step', turn: { turn: 3, status: 'closed', end: { time: 2_000 } } },
    data: { turn: 3, step: 1, seq: 10, status: 'done', time: 1_700_000_000_000, blocks: [{ kind: 'text', text: 'Done.' }], ...data },
  },
  sessionId: 'b',
  useRoster: select => select({ ...roster, prefs: rosterPrefs }),
  useUi: () => null,
  useTurnSteps: () => [],
  useTurnContext: () => [],
  actions: { noteLive() {} },
})
const bubbles = node => expand(node, ['Bubbles', 'Bubble', 'SpeakerHead'])

test('a Bot reply in its own chat hides its clock and keeps the exact time as a title on the visible bubble and hover strip', () => {
  const tree = bubbles(AssistantCell(assistantProps()))
  const [when] = times(tree)
  assert.equal(when.props.className, 'bt-utime')
  assert.equal(typeof when.props.title, 'string')
  // The strip keeps hovering the toolbar corridor alive but shows no clock text.
  assert.deepEqual(when.children, [])
  const [bubble] = find(tree, node => node.props?.className === 'bt-bubble')
  assert.equal(typeof bubble.props.title, 'string', 'the visible bubble carries the exact time tooltip')
  assert.equal(bubble.props.title, when.props.title)
})

test('a reply without a real time draws no time node; the flat layout shows no speaker clock either, only a title', () => {
  assert.equal(times(bubbles(AssistantCell(assistantProps({ time: undefined })))).length, 0)
  const flat = bubbles(AssistantCell(assistantProps({}, { layout: 'flat' })))
  // No inline clock in the speaker head: the exact time is its title only.
  assert.equal(find(flat, node => node.props?.className === 'bt-group-time').length, 0)
  const [head] = find(flat, node => node.props?.className === 'bt-group-name')
  assert.equal(typeof head.props.title, 'string')
  assert.equal(times(flat).length, 0)
})
