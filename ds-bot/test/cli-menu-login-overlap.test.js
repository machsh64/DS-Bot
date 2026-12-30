import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const harness = process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness')
const { JSDOM } = createRequire(join(harness, 'package.json'))('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { UI_CSS } from './src/client/ui/index.js'
      export { SHELL_CSS, CONVERSATION_CSS } from './src/client/styles.js'
      export { MODEL_CSS } from './src/client/model-menu.js'
      export { AGENT_CARDS_CSS, LocalAgentMenuList } from './src/client/agent-cards.js'
    `,
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: current => ({ current }),
  useEffect() {},
  useLayoutEffect() {},
  useMemo: make => make(),
  useCallback: fn => fn,
  createContext: (value) => { const ctx = { value }; ctx.Provider = ({ children }) => children; return ctx },
  useContext: ctx => ctx.value,
  useSyncExternalStore: (_sub, get) => get(),
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  window: { matchMedia: () => ({ matches: false }) },
  document: { activeElement: null, body: {} },
  navigator: { clipboard: { writeText: async () => {} } },
  setTimeout,
  clearTimeout,
  btoa,
  TextEncoder,
  unescape,
  encodeURIComponent,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
})

const { UI_CSS, SHELL_CSS, CONVERSATION_CSS, MODEL_CSS, AGENT_CARDS_CSS, LocalAgentMenuList } = mod.exports

// Extracts bodies of `@media (hover:none){...}` blocks so jsdom can evaluate touch cascade order.
function extractMediaHoverNone(css) {
  const blocks = []
  const re = /@media\s*\(\s*hover\s*:\s*none\s*\)\s*\{/g
  let match
  while ((match = re.exec(css)) !== null) {
    let depth = 1
    let i = match.index + match[0].length
    const start = i
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') depth -= 1
      i += 1
    }
    if (depth === 0) blocks.push(css.slice(start, i - 1))
  }
  return blocks.join('\n')
}

function mountMenuDom({ touch = false } = {}) {
  const { window } = new JSDOM(`<!doctype html><html><head></head><body data-ds-dark-theme="">
    <div class="bt-menu bt-model-menu" role="menu">
      <div class="bt-model-scroll">
        <div class="bt-cli-group-row" id="row-signed-in">
          <button type="button" role="menuitem" class="bt-model-group bt-model-group-toggle bt-cli-group-toggle" aria-expanded="false">
            <svg class="bt-model-caret" width="12" height="12"></svg>
            <span class="bt-cli-menu-logo bt-cli-mono">DE</span>
            <span class="bt-menu-label">Devin CLI</span>
            <span class="bt-cli-menu-dot" data-state="true"></span>
          </button>
        </div>
        <div class="bt-cli-group-row" id="row-signed-out">
          <button type="button" role="menuitem" class="bt-model-group bt-model-group-toggle bt-cli-group-toggle" aria-expanded="false">
            <svg class="bt-model-caret" width="12" height="12"></svg>
            <span class="bt-cli-menu-logo bt-cli-mono">CL</span>
            <span class="bt-menu-label">Claude Code</span>
            <span class="bt-cli-menu-dot" data-state="false"></span>
          </button>
          <button type="button" class="bt-mini bt-cli-menu-login">Sign in</button>
        </div>
        <div class="bt-cli-group-row" id="row-filtering">
          <div class="bt-model-group bt-cli-group-head" role="presentation">
            <span class="bt-cli-menu-logo bt-cli-mono">LO</span>
            <span class="bt-menu-label">Very Long Local Agent CLI Display Name For Ellipsis Check</span>
            <span class="bt-cli-menu-dot" data-state="false"></span>
          </div>
          <button type="button" class="bt-mini bt-cli-menu-login">Sign in</button>
        </div>
      </div>
    </div>
  </body></html>`)

  const appendCss = (text) => {
    if (!text) return
    const style = window.document.createElement('style')
    style.textContent = text
    window.document.head.appendChild(style)
  }

  // Match the exact stylesheet order installed by src/client/index.js:
  // shell (UI_CSS + SHELL_CSS) -> models (MODEL_CSS + AGENT_CARDS_CSS) -> conversation (CONVERSATION_CSS).
  appendCss(UI_CSS + SHELL_CSS)
  appendCss(MODEL_CSS + AGENT_CARDS_CSS)
  appendCss(CONVERSATION_CSS)
  if (touch) {
    appendCss(extractMediaHoverNone(UI_CSS + SHELL_CSS))
    appendCss(extractMediaHoverNone(MODEL_CSS + AGENT_CARDS_CSS))
    appendCss(extractMediaHoverNone(CONVERSATION_CSS))
  }
  return window
}

const expandTree = (tree) => {
  if (!tree || typeof tree !== 'object') return tree
  if (Array.isArray(tree)) return tree.map(expandTree)
  if (typeof tree.type === 'function') return expandTree(tree.type(tree.props))
  return { ...tree, children: (tree.children ?? []).map(expandTree) }
}

const collectNodes = (tree, pred, out = []) => {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) { for (const child of tree) collectNodes(child, pred, out); return out }
  if (pred(tree)) out.push(tree)
  for (const child of tree.children ?? []) collectNodes(child, pred, out)
  return out
}

test('desktop .bt-menu does not let .bt-menu button stretch .bt-cli-menu-login or crush .bt-cli-group-toggle', () => {
  const window = mountMenuDom({ touch: false })
  const { document, getComputedStyle } = window

  const loginBtn = document.querySelector('#row-signed-out .bt-cli-menu-login')
  const loginStyle = getComputedStyle(loginBtn)
  assert.equal(loginStyle.width, 'auto', 'Sign in button must keep width:auto instead of inheriting width:100% from .bt-menu button')
  assert.equal(loginStyle.flexGrow, '0', 'Sign in button must not grow')
  assert.equal(loginStyle.flexShrink, '0', 'Sign in button must not shrink')
  assert.equal(loginStyle.minHeight, '22px', 'Sign in button must keep compact 22px desktop min-height')
  assert.equal(loginStyle.paddingTop, '0px')
  assert.equal(loginStyle.paddingBottom, '0px')
  assert.equal(loginStyle.paddingLeft, '6px')
  assert.equal(loginStyle.paddingRight, '6px')
  assert.equal(loginStyle.fontSize, '12px')
  assert.equal(loginStyle.whiteSpace, 'nowrap')

  const toggleBtn = document.querySelector('#row-signed-out .bt-cli-group-toggle')
  const toggleStyle = getComputedStyle(toggleBtn)
  assert.equal(toggleStyle.flexGrow, '1')
  assert.equal(toggleStyle.width, 'auto', 'Group toggle button must use width:auto so it shares the flex row with Sign in')
  assert.equal(toggleStyle.minWidth, '0px', 'Group toggle must keep min-width:0 for long-name truncation')
  assert.equal(toggleStyle.gap, '6px')

  const head = document.querySelector('#row-filtering .bt-cli-group-head')
  const headStyle = getComputedStyle(head)
  assert.equal(headStyle.flexGrow, '1')
  assert.equal(headStyle.minWidth, '0px')
  assert.equal(headStyle.display, 'flex')

  const filterLoginStyle = getComputedStyle(document.querySelector('#row-filtering .bt-cli-menu-login'))
  assert.equal(filterLoginStyle.width, 'auto')
  assert.equal(filterLoginStyle.flexShrink, '0')
  assert.equal(filterLoginStyle.minHeight, '22px')

  for (const label of document.querySelectorAll('.bt-cli-group-row .bt-menu-label')) {
    const labelStyle = getComputedStyle(label)
    assert.equal(labelStyle.flexGrow, '1')
    assert.equal(labelStyle.minWidth, '0px')
    assert.equal(labelStyle.overflow, 'hidden')
    assert.equal(labelStyle.textOverflow, 'ellipsis')
    assert.equal(labelStyle.whiteSpace, 'nowrap')
  }
})

test('mobile @media (hover:none) keeps .bt-cli-menu-login compact horizontally with touch-safe height and no regression on toggle', () => {
  const window = mountMenuDom({ touch: true })
  const { document, getComputedStyle } = window

  const loginBtn = document.querySelector('#row-signed-out .bt-cli-menu-login')
  const loginStyle = getComputedStyle(loginBtn)
  assert.equal(loginStyle.width, 'auto', 'Mobile touch rules must not let Sign in revert to width:100%')
  assert.equal(loginStyle.flexGrow, '0')
  assert.equal(loginStyle.flexShrink, '0')
  assert.equal(loginStyle.whiteSpace, 'nowrap')
  assert.ok(Number.parseFloat(loginStyle.minHeight) >= 36, `Mobile Sign in min-height (${loginStyle.minHeight}) must stay touch-friendly`)

  const toggleBtn = document.querySelector('#row-signed-out .bt-cli-group-toggle')
  const toggleStyle = getComputedStyle(toggleBtn)
  assert.equal(toggleStyle.flexGrow, '1')
  assert.equal(toggleStyle.width, 'auto')
  assert.equal(toggleStyle.minWidth, '0px')
  assert.equal(toggleStyle.minHeight, '44px', 'Mobile group toggle keeps the 44px touch target from @media (hover:none)')
})

test('LocalAgentMenuList renders CliGroupSignIn only on signed-out rows in both default and filtering views', () => {
  const agents = [
    { route: 'local-devin-cli', name: 'Devin CLI', signedIn: true, signIn: 'devin auth login' },
    { route: 'local-claude-code', name: 'Claude Code', signedIn: false, signIn: 'claude login' },
  ]
  const baseProps = {
    agents,
    known: true,
    scanning: false,
    refresh: () => {},
    rosterModels: [],
    current: 'ds/chat',
    currentEngine: undefined,
    opening: 1,
    readingRoute: '',
    onExpand: () => {},
    onPick: () => {},
    actions: {},
    onClose: () => {},
  }

  const defaultTree = expandTree(LocalAgentMenuList({ ...baseProps, query: '' }))
  const rows = collectNodes(defaultTree, n => n.props?.className === 'bt-cli-group-row')
  assert.equal(rows.length, 2)
  assert.equal(collectNodes(rows[0], n => String(n.props?.className ?? '').includes('bt-cli-menu-login')).length, 0)
  assert.equal(collectNodes(rows[1], n => String(n.props?.className ?? '').includes('bt-cli-menu-login')).length, 1)
  assert.equal(collectNodes(rows[1], n => String(n.props?.className ?? '').includes('bt-cli-group-toggle')).length, 1)

  const filteredTree = expandTree(LocalAgentMenuList({ ...baseProps, query: 'claude' }))
  const filteredRows = collectNodes(filteredTree, n => n.props?.className === 'bt-cli-group-row')
  assert.equal(filteredRows.length, 1)
  assert.equal(collectNodes(filteredRows[0], n => String(n.props?.className ?? '').includes('bt-cli-group-head')).length, 1)
  assert.equal(collectNodes(filteredRows[0], n => String(n.props?.className ?? '').includes('bt-cli-menu-login')).length, 1)
})
