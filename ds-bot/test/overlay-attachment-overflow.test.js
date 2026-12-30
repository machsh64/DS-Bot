import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { runInNewContext } from 'node:vm'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const ROOT = dirname(PLUGIN)

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { SIDE_APP_CSS } from './src/client/side-app-styles.js'",
      "export { PRIVACY_CSS } from './src/client/privacy-page.js'",
      "export { FEEDBACK_CSS } from './src/client/feedback.js'",
      "export { USER_MESSAGE_CSS } from './src/client/user-message.js'",
      "export { AskCard, clampAskPosition } from './src/client/reader-app.js'",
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

const mod = { exports: {} }
const resizeListeners = new Set()
const fakeWindow = {
  innerWidth: 508,
  innerHeight: 600,
  matchMedia: () => ({ matches: false }),
  addEventListener(type, fn) { if (type === 'resize') resizeListeners.add(fn) },
  removeEventListener(type, fn) { if (type === 'resize') resizeListeners.delete(fn) },
}
let hookStates = []
let hookStateIndex = 0
let hookRefs = []
let hookRefIndex = 0
let layoutEffects = []
let stateUpdates = []

const fakeReact = {
  createContext: value => ({ value, Provider: ({ children }) => children }),
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useEffect() {},
  useLayoutEffect(fn) { layoutEffects.push(fn) },
  useState(initial) {
    const slot = hookStateIndex++
    if (!(slot in hookStates)) hookStates[slot] = typeof initial === 'function' ? initial() : initial
    const setState = (next) => {
      const prev = hookStates[slot]
      const value = typeof next === 'function' ? next(prev) : next
      stateUpdates.push({ slot, prev, value, sameRef: Object.is(prev, value) })
      hookStates[slot] = value
    }
    return [hookStates[slot], setState]
  },
  useMemo: make => make(),
  useRef(initial) {
    const slot = hookRefIndex++
    if (!(slot in hookRefs)) hookRefs[slot] = { current: initial }
    return hookRefs[slot]
  },
  useId: () => 'id',
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: Symbol('Fragment'),
  forwardRef: c => c,
  memo: c => c,
}
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  window: fakeWindow,
  document: { hidden: false, body: {}, addEventListener() {}, removeEventListener() {} },
  localStorage: { getItem: () => null, setItem() {} },
  require: id => (id === 'react' ? fakeReact : id === 'react-dom' ? { createPortal: x => x } : { MarkdownText: () => null }),
})

const { SIDE_APP_CSS, PRIVACY_CSS, FEEDBACK_CSS, USER_MESSAGE_CSS, AskCard, clampAskPosition } = mod.exports

function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]*)\\}`))
  assert.ok(match, `expected CSS rule for ${selector}`)
  return match[1]
}

test('Reader Ask-Bot card uses border-box and clamps position at runtime and on resize', () => {
  const askRule = ruleBody(SIDE_APP_CSS, '.bt-sapp-ask')
  assert.match(askRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(askRule, /\bwidth\s*:\s*min\(320px,\s*calc\(100vw - 16px\)\)/)

  assert.deepEqual(
    { ...clampAskPosition(260, 450, 320, 220, 508, 600) },
    { left: 180, top: 372 },
  )
  assert.deepEqual(
    { ...clampAskPosition(100, 120, 320, 220, 508, 600) },
    { left: 100, top: 120 },
  )
  assert.deepEqual(
    { ...clampAskPosition(2, 4, 320, 220, 300, 200) },
    { left: 8, top: 8 },
  )

  const renderAskCard = (pick, boxSize, viewport) => {
    fakeWindow.innerWidth = viewport.width
    fakeWindow.innerHeight = viewport.height
    resizeListeners.clear()
    hookStates = []
    hookStateIndex = 0
    hookRefs = []
    hookRefIndex = 0
    layoutEffects = []
    stateUpdates = []

    const tree = AskCard({ pick, onClose() {}, onAdd() {}, onSend() {} })
    // Attach simulated DOM box metrics to the card's ref before running layout effects.
    tree.props.ref.current = boxSize
    const cleanups = layoutEffects.map(fn => fn()).filter(fn => typeof fn === 'function')
    return { cleanups }
  }

  // Case 1: Out-of-bounds pick clamps against real box dimensions, and shrinks further on window resize.
  const first = renderAskCard({ left: 260, top: 450, quote: 'test' }, { offsetWidth: 320, offsetHeight: 220 }, { width: 508, height: 600 })
  assert.equal(stateUpdates.length, 1)
  assert.equal(stateUpdates[0].sameRef, false)
  assert.deepEqual({ ...stateUpdates[0].value }, { left: 180, top: 372 })
  assert.equal(resizeListeners.size, 1)

  fakeWindow.innerWidth = 360
  fakeWindow.innerHeight = 300
  for (const listener of resizeListeners) listener()
  assert.equal(stateUpdates.length, 2)
  assert.equal(stateUpdates[1].sameRef, false)
  assert.deepEqual({ ...stateUpdates[1].value }, { left: 32, top: 72 })

  for (const cleanup of first.cleanups) cleanup()
  assert.equal(resizeListeners.size, 0)

  // Case 2: Already in-bounds pick preserves previous state object reference (no redundant re-render).
  const second = renderAskCard({ left: 100, top: 120, quote: 'test' }, { offsetWidth: 320, offsetHeight: 220 }, { width: 508, height: 600 })
  assert.equal(stateUpdates.length, 1)
  assert.equal(stateUpdates[0].sameRef, true)
  assert.deepEqual({ ...stateUpdates[0].value }, { left: 100, top: 120 })
  for (const cleanup of second.cleanups) cleanup()
})

test('Privacy dialog uses border-box, viewport-safe max-height, vertical scroll, and non-shrinking card', () => {
  const dialogRule = ruleBody(PRIVACY_CSS, '.bt-priv-dialog')
  assert.match(dialogRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(dialogRule, /\bwidth\s*:\s*min\(460px,\s*100%\)/)
  assert.match(dialogRule, /\bmax-height\s*:\s*min\(760px,\s*calc\(100% - 16px\)\)/)
  assert.match(dialogRule, /\boverflow-y\s*:\s*auto\b/)

  const cardRule = ruleBody(PRIVACY_CSS, '.bt-priv-card')
  assert.match(cardRule, /\bflex-shrink\s*:\s*0\b/)
})

test('Toast uses border-box and wraps long unbroken tokens anywhere', () => {
  const toastRule = ruleBody(FEEDBACK_CSS, '.bt-toast')
  assert.match(toastRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(toastRule, /\bmax-width\s*:\s*min\(560px,\s*calc\(100vw - 32px\)\)/)

  const textRule = ruleBody(FEEDBACK_CSS, '.bt-toast-text')
  assert.match(textRule, /\boverflow-wrap\s*:\s*anywhere\b/)
})

test('Web and desktop user attachment cards cap widths to 100% of their container', () => {
  const fileRule = ruleBody(USER_MESSAGE_CSS, '.bt-ufile')
  assert.match(fileRule, /\bwidth\s*:\s*240px\b/)
  assert.match(fileRule, /\bmax-width\s*:\s*100%(?:;|$)/)

  const imgBtnRule = ruleBody(USER_MESSAGE_CSS, '.bt-uimg-btn')
  assert.match(imgBtnRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(imgBtnRule, /\bmax-width\s*:\s*min\(240px,\s*100%\)/)

  const imgRule = ruleBody(USER_MESSAGE_CSS, '.bt-uimg')
  assert.match(imgRule, /\bmax-width\s*:\s*min\(240px,\s*100%\)/)

  const appCss = readFileSync(join(ROOT, 'app/ui/src/app.css'), 'utf8')
  const dsbBtnRule = ruleBody(appCss, '.dsb-uimg-btn')
  assert.match(dsbBtnRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(dsbBtnRule, /\bmax-width\s*:\s*min\(240px,\s*100%\)/)

  const dsbImgRule = ruleBody(appCss, '.dsb-uimg')
  assert.match(dsbImgRule, /\bmax-width\s*:\s*100%(?:;|$)/)
})
