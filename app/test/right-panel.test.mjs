import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const stubs = {
  'cells.js': 'export const workPhrase = () => ""\n',
  'api.js': `export const call = (...args) => globalThis.__testCall(...args)
export const callKeepalive = (endpoint, payload) => {
  try {
    if (typeof fetch !== 'function') return
    void fetch('api/bot', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload: payload ?? null }),
      keepalive: true,
    })?.catch?.(() => {})
  } catch {}
}
`,
  'primitives.js': `
    export const MarkdownText = ({ text, onOpenFile, onRevealFolder }) => ({ type: 'markdown', props: { text, onOpenFile, onRevealFolder, children: [text] } })
    export const writeClipboard = async (value) => { globalThis.__copied.push(value); return true }
    export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
    export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
  `,
  '@xterm/xterm': `
    export class Terminal {
      constructor(options = {}) {
        this.options = { ...options }
        this.cols = 80
        this.rows = 24
        this.written = []
        this.cleared = 0
        this.focused = 0
        this.disposed = false
        this.openedOn = null
        this.selection = ''
        this._dataListeners = []
        this._keyHandler = null
        globalThis.__xterms.push(this)
      }
      loadAddon(addon) { addon?.activate?.(this) }
      open(el) { this.openedOn = el }
      attachCustomKeyEventHandler(fn) { this._keyHandler = fn }
      onData(fn) {
        this._dataListeners.push(fn)
        return { dispose: () => { this._dataListeners = this._dataListeners.filter(item => item !== fn) } }
      }
      emitData(data) { for (const fn of [...this._dataListeners]) fn(data) }
      write(chunk) { this.written.push(String(chunk)) }
      clear() { this.cleared += 1 }
      focus() { this.focused += 1 }
      hasSelection() { return Boolean(this.selection) }
      getSelection() { return this.selection }
      clearSelection() { this.selection = '' }
      dispose() { this.disposed = true }
    }
  `,
  '@xterm/addon-fit': `
    export class FitAddon {
      activate(term) { this._term = term }
      fit() {
        const size = globalThis.__fitSize || { cols: 88, rows: 26 }
        if (this._term) {
          this._term.cols = size.cols
          this._term.rows = size.rows
        }
      }
      dispose() {}
    }
  `,
}

const entryCode = `
  export { parseDelimitedTable, computeCodeWindow, FilePreview, HtmlPreviewFrame, HtmlPreviewNotice, resolveRelativePreviewPath, convertImageBlobToPng } from './ui/src/file-preview.js'
  export { parseJsonlTable, tryParseJsonPreview } from './ui/src/file-preview-renderers.js'
  export { parseFileTarget } from './ui/src/file-references.js'
  export { createLocalLineEditor, createTerminalKeyHandler, estimateTerminalDimensions, parseAnsiSpans, readXtermTheme, WorkspaceTerminal } from './ui/src/workspace-terminal.js'
  export { ChangesReview } from './ui/src/changes-review.js'
  export { RightPanel, WorkspacePaneBody, buildWorkspaceTabs, buildWorkspacePluginMenuItems } from './ui/src/right-panel.js'
  export { createPluginRuntime } from './ui/src/plugin-runtime.js'
  export { createSlotRegistry, RIGHT_PANE_TAB_SLOT } from './ui/src/slots.js'
  export { createTeam } from './ui/src/team.js'
  export { FolderMenu } from '../ds-bot/src/client/folder-menu.js'
  export { stepMenuFocus } from '../ds-bot/src/client/motion.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'right-panel-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, args => ({ path: args.path, namespace: 'rp-stub' }))
      bundler.onResolve({ filter: /(src\/client\/(cells|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'rp-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'rp-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'rp-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

let current
const slot = (make) => {
  const bucket = current.fiber
  const index = bucket.index++
  return bucket.slots[index] ??= make()
}
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
class TestComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const react = {
  Component: TestComponent,
  Fragment: 'fragment',
  Suspense: ({ children }) => children,
  lazy(loader) {
    let resolved = null
    let pending = null
    return function Lazy(props) {
      if (resolved) return react.createElement(resolved, props)
      if (!pending) pending = Promise.resolve().then(loader).then((mod) => { resolved = mod?.default ?? mod })
      return null
    }
  },
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState(initial) {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useMemo(make, deps) {
    const cell = slot(() => ({}))
    if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
      cell.value = make()
      cell.deps = deps
    }
    return cell.value
  },
  useCallback: (fn, deps) => react.useMemo(() => fn, deps),
  useEffect: effect,
  useLayoutEffect: effect,
  useSyncExternalStore(subscribe, getSnapshot) {
    const cell = slot(() => ({ sub: null }))
    if (cell.sub !== subscribe) {
      cell.stop?.()
      cell.sub = subscribe
      cell.stop = subscribe(() => {})
    }
    return getSnapshot()
  },
}

const storageMap = new Map()
const createdUrls = []
const revokedUrls = []
const windowEvents = []
const resizeObservers = []
const winListeners = new Map()
const docListeners = new Map()
const docCaptureListeners = new Map()
const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  __testCall: async () => ({}),
  __copied: [],
  __xterms: [],
  __fitSize: { cols: 88, rows: 26 },
  ResizeObserver: class {
    constructor(cb) { this.cb = cb; this.targets = []; resizeObservers.push(this) }
    observe(target) { this.targets.push(target) }
    disconnect() { this.targets = [] }
  },
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require ${name}`)
  },
  Blob,
  Event,
  AbortController,
  atob: str => Buffer.from(str, 'base64').toString('binary'),
  URL: {
    createObjectURL: () => { const url = `blob:test/${createdUrls.length + 1}`; createdUrls.push(url); return url },
    revokeObjectURL: url => { revokedUrls.push(url) },
  },
  localStorage: {
    getItem: key => storageMap.get(key) ?? null,
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: key => { storageMap.delete(key) },
  },
  window: {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
    dispatchEvent(event) { windowEvents.push(event?.type); return true },
  },
  document: {
    body: {},
    addEventListener(type, fn, capture) {
      const target = capture ? docCaptureListeners : docListeners
      if (!target.has(type)) target.set(type, new Set())
      target.get(type).add(fn)
    },
    removeEventListener(type, fn, capture) {
      const target = capture ? docCaptureListeners : docListeners
      target.get(type)?.delete(fn)
    },
    documentElement: { addEventListener() {}, removeEventListener() {} },
  },
  navigator: { language: 'en', platform: 'MacIntel' },
  console: { error() {}, warn() {}, log() {} },
  setTimeout: () => 0,
  clearTimeout() {},
  setInterval: () => 0,
  clearInterval() {},
}
runInNewContext(outputFiles[0].text, sandbox)

const {
  parseDelimitedTable,
  computeCodeWindow,
  FilePreview,
  HtmlPreviewFrame,
  HtmlPreviewNotice,
  resolveRelativePreviewPath,
  convertImageBlobToPng,
  parseJsonlTable,
  tryParseJsonPreview,
  parseFileTarget,
  createLocalLineEditor,
  createTerminalKeyHandler,
  estimateTerminalDimensions,
  parseAnsiSpans,
  readXtermTheme,
  WorkspaceTerminal,
  ChangesReview,
  RightPanel,
  WorkspacePaneBody,
  buildWorkspaceTabs,
  buildWorkspacePluginMenuItems,
  createPluginRuntime,
  createSlotRegistry,
  RIGHT_PANE_TAB_SLOT,
  createTeam,
  FolderMenu,
  stepMenuFocus,
} = mod.exports

const makeHostEl = (tag) => {
  const listeners = new Map()
  return {
    tagName: tag,
    offsetWidth: 480,
    offsetHeight: 320,
    scrollWidth: 600,
    clientWidth: 240,
    scrollLeft: 0,
    listeners,
    contains: () => false,
    focus() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
  }
}

const expand = (node, path = 'root') => {
  if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${child?.props?.key ?? idx}]`))
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const id = `${path}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
    let bucket = current.fibers.get(id)
    if (!bucket) { bucket = { slots: [], index: 0 }; current.fibers.set(id, bucket) }
    bucket.index = 0
    const prev = current.fiber
    current.fiber = bucket
    try {
      if (node.type.prototype instanceof TestComponent) {
        const cell = slot(() => ({ inst: new node.type(node.props) }))
        if (typeof node.type.getDerivedStateFromProps === 'function') {
          const derived = node.type.getDerivedStateFromProps(node.props, cell.inst.state)
          if (derived) cell.inst.state = { ...cell.inst.state, ...derived }
        }
        cell.inst.props = node.props
        try {
          return expand(cell.inst.render(), id)
        } catch (error) {
          if (typeof node.type.getDerivedStateFromError === 'function') {
            cell.inst.state = { ...cell.inst.state, ...node.type.getDerivedStateFromError(error) }
            cell.inst.componentDidCatch?.(error)
            return expand(cell.inst.render(), id)
          }
          throw error
        }
      }
      return expand(node.type(node.props), id)
    } finally {
      current.fiber = prev
    }
  }
  if (typeof node.type === 'string' && node.props?.ref && typeof node.props.ref === 'object' && node.props.ref.current === null) {
    node.props.ref.current = makeHostEl(node.type)
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}.c`) } }
}

const mount = (Component, props) => {
  const inst = {
    fibers: new Map(), effects: [], props,
    render(next = inst.props) {
      inst.props = next
      current = inst
      const out = expand(react.createElement(Component, next))
      current = undefined
      inst.onCommit?.(out)
      for (const run of inst.effects.splice(0)) run()
      return out
    },
    unmount() {
      for (const bucket of inst.fibers.values()) {
        for (const cell of bucket.slots) cell?.stop?.()
      }
    },
  }
  return inst
}

const all = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...all(node.props?.children, match)]
}
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}
const plain = v => JSON.parse(JSON.stringify(v))
const tick = () => new Promise(resolve => setImmediate(resolve))
const openPreviewMore = (inst, tree, props) => {
  const moreBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'More')[0]
  assert.ok(moreBtn, 'FilePreview must render More popover button')
  if (moreBtn.props?.ref?.current) {
    moreBtn.props.ref.current.getBoundingClientRect = () => ({ left: 320, top: 48, right: 348, bottom: 76, width: 28, height: 28 })
  }
  moreBtn.props.onClick()
  inst.render(props)
  return inst.render(props)
}

test('parseDelimitedTable handles quoted commas, escaped quotes, empty records, CRLF, TSV, and exact row caps', () => {
  const csv = '\uFEFF"Name","Note"\r\n"Alice, Jr.","Says ""hi"""\r\nBob,Plain\r\n'
  const res = parseDelimitedTable(csv, ',')
  assert.deepEqual(plain(res.headers), ['Name', 'Note'])
  assert.deepEqual(plain(res.rows), [['Alice, Jr.', 'Says "hi"'], ['Bob', 'Plain']])
  assert.equal(res.truncatedRows, false)

  // Empty header and empty data record must not be silently dropped.
  const emptyHeader = ',\r\nAlice,95\r\n,\r\n'
  const preserved = parseDelimitedTable(emptyHeader, ',')
  assert.deepEqual(plain(preserved.headers), ['', ''])
  assert.deepEqual(plain(preserved.rows), [['Alice', '95'], ['', '']])

  // Exactly `maxRows` data rows must NOT flag `truncatedRows`.
  const exact = 'k\tv\n1\tone\n2\ttwo\n'
  const notCapped = parseDelimitedTable(exact, '\t', 2)
  assert.equal(notCapped.rows.length, 2)
  assert.equal(notCapped.truncatedRows, false)

  const tsv = 'k\tv\n1\tone\n2\ttwo\n3\tthree\n'
  const capped = parseDelimitedTable(tsv, '\t', 2)
  assert.equal(capped.rows.length, 2)
  assert.equal(capped.truncatedRows, true)
})

test('parseAnsiSpans converts ANSI SGR colors, skips 256/RGB params, handles cursor edits/backspaces/erase sequences, and strips OSC sequences cleanly', () => {
  const raw = '\u001b]0;title\u0007\u001b[1;32mPASS\u001b[0m \u001b[38;5;31mplain\u001b[0m \u001b[38;2;1;2;31mrgb\u001b[0m \u001b[31mFAIL\u001b[39m\r\n%\r50%\r100%'
  const spans = plain(parseAnsiSpans(raw))
  assert.deepEqual(spans, [
    { text: 'PASS', fg: 'green', bold: true },
    { text: ' plain rgb ' },
    { text: 'FAIL', fg: 'red' },
    { text: '\n100%' },
  ])

  const text = str => parseAnsiSpans(str).map(span => span.text).join('')
  // Zsh ZLE echoes first char, backspaces, then rewrites the full command (`lls -la` bug).
  assert.equal(text('feiz@host workspace % l\bls -la\r\ntotal 24'), 'feiz@host workspace % ls -la\ntotal 24')
  // Interactive backspace-space-backspace deletion trims cleanly.
  assert.equal(text('abc\b \b'), 'ab')
  // CSI CUB (D) + EL (K) rewrites from cursor to end of line.
  assert.equal(text('feiz@host % l\u001b[1D\u001b[Kls -la'), 'feiz@host % ls -la')
  // Zsh PROMPT_SP (`%` + padding + CR + 0J) clears trailing spaces cleanly before prompt.
  assert.equal(text('\u001b[1;7m%\u001b[0m     \r \r\u001b[0Jfeiz@host % '), 'feiz@host % ')
  // CSI 2J clears prior screen buffer.
  assert.equal(text('old output\r\n\u001b[2Jfresh'), 'fresh')
  // CSI CHA (G), DCH (P), and ICH (@) edit inside a line cleanly.
  assert.equal(text('abcdef\u001b[3G\u001b[2P'), 'abef')
  assert.equal(text('abef\u001b[3G\u001b[2@cd'), 'abcdef')
})

test('FilePreview renders Markdown, CSV table, strictly sandboxed HTML, PDF (Office), and revokes Blob URLs', () => {
  createdUrls.length = 0
  revokedUrls.length = 0

  const md = mount(FilePreview, { file: { kind: 'markdown', name: 'README.md', path: 'README.md', size: 20, text: '# Hi' } })
  try {
    let tree = md.render()
    assert.equal(all(tree, n => n.type === 'markdown').length, 1)
    const srcBtn = all(tree, n => n.type === 'button' && /Source/.test(textOf(n)))[0]
    srcBtn.props.onClick()
    tree = md.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-pv-code').length, 1)
  } finally {
    md.unmount()
  }

  const html = mount(FilePreview, { file: { kind: 'html', name: 'demo.html', path: 'demo.html', size: 40, text: '<p>Hello</p>' } })
  try {
    const tree = html.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-pv-html-wrap').length, 1, 'HTML preview wraps iframe in framed canvas container')
    const iframe = all(tree, n => n.type === 'iframe')[0]
    if (typeof DOMParser === 'function') {
      assert.equal(iframe.props.sandbox, '', 'HTML preview iframe must be strictly sandboxed with empty sandbox attribute')
      assert.match(iframe.props.srcDoc, /Content-Security-Policy/)
      assert.match(iframe.props.srcDoc, /<p>Hello<\/p>/)
    } else {
      assert.equal(iframe, undefined)
      assert.match(textOf(tree), /Preview unavailable/)
    }
  } finally {
    html.unmount()
  }

  const code = mount(FilePreview, { file: { kind: 'code', language: 'javascript', name: 'app.js', path: 'src/app.js', size: 64, text: 'export const x = 1' } })
  try {
    const tree = code.render()
    const badge = all(tree, n => n.props?.className === 'dsb-pv-badge')[0]
    assert.equal(textOf(badge).trim(), 'JAVASCRIPT', 'language badge uses consistent uppercase casing')
  } finally {
    code.unmount()
  }

  const pdf = mount(FilePreview, {
    file: { kind: 'pdf', convertedFrom: '.docx', name: 'report.docx', path: 'report.docx', size: 2048, mime: 'application/pdf', base64: Buffer.from('%PDF-1.4').toString('base64') },
  })
  try {
    pdf.render()
    const tree = pdf.render()
    assert.match(textOf(tree), /Converted from \.DOCX/)
    assert.equal(all(tree, n => n.type === 'iframe' && String(n.props?.src).startsWith('blob:test/')).length, 1)
  } finally {
    pdf.unmount()
  }
  assert.equal(revokedUrls.length, 1, 'PDF blob URL must be revoked on unmount')
})

test('HtmlPreviewFrame keeps the iframe isolated and the blocked notice outside it without a DOM parser', () => {
  const framed = mount(HtmlPreviewFrame, { html: '<!doctype html><p>Hello</p>', title: 'demo.html' })
  try {
    const tree = framed.render()
    const iframe = all(tree, n => n.type === 'iframe')[0]
    assert.equal(iframe.props.sandbox, '', 'HTML preview iframe must be strictly sandboxed with empty sandbox attribute')
    assert.equal(iframe.props.referrerPolicy, 'no-referrer')
    assert.equal(iframe.props.srcDoc, '<!doctype html><p>Hello</p>')
    assert.equal(iframe.props.title, 'demo.html')
  } finally {
    framed.unmount()
  }
  const notice = mount(HtmlPreviewNotice)
  try {
    const tree = notice.render()
    const banner = all(tree, n => n.props?.className === 'dsb-pv-banner')[0]
    assert.ok(banner)
    assert.match(textOf(tree), /external or local resources are blocked/)
    assert.equal(all(tree, n => n.type === 'iframe').length, 0, 'notice is outside the iframe')
  } finally {
    notice.unmount()
  }
})

for (const native of [false, true]) {
  test(`FilePreview preserves binary preview behavior with ${native ? 'native' : 'fallback'} base64 decoding`, async (t) => {
    const decode = t.mock.fn((value) => Uint8Array.from(atob(value), ch => ch.charCodeAt(0)))
    sandbox.Uint8Array = class extends Uint8Array { static fromBase64 = native ? decode : undefined }
    t.after(() => { delete sandbox.Uint8Array })
    const legacy = t.mock.method(sandbox, 'atob', atob)
    const createUrl = t.mock.method(sandbox.URL, 'createObjectURL', () => 'blob:test/binary')
    const preview = (kind, base64, mime) => {
      const view = mount(FilePreview, { file: { kind, name: 'sample', base64, mime } })
      try {
        view.render()
        return view.render()
      } finally {
        view.unmount()
      }
    }

    const cases = [
      ['image', 'AP+AAQ==', 'IMAGE/PNG', 'image/png', [0, 255, 128, 1]],
      ['pdf', ' \t/ x\r\n', undefined, 'application/pdf', [255]],
      ['pdf', '/x==', undefined, 'application/pdf', [255]],
      ['pdf', ' \t', undefined, 'application/pdf', []],
    ]
    for (const [kind, base64, mime, type, bytes] of cases) {
      const tree = preview(kind, base64, mime)
      const tag = kind === 'image' ? 'img' : 'iframe'
      assert.equal(all(tree, n => n.type === tag)[0]?.props.src, 'blob:test/binary')
      const [blob] = createUrl.mock.calls.at(-1).arguments
      assert.equal(blob.type, type)
      assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer())), bytes)
    }

    for (const base64 of ['A', 'Zg=', '_w==', 'Zg==\v', '']) {
      const tree = preview('pdf', base64)
      assert.equal(all(tree, n => n.type === 'iframe').length, 0)
      assert.match(textOf(tree), /Preview unavailable/)
    }
    const image = preview('image', '!', 'image/png')
    assert.equal(all(image, n => n.type === 'img')[0]?.props.src, 'data:image/png;base64,!')
    assert.equal(createUrl.mock.callCount(), cases.length)
    assert.equal(decode.mock.callCount(), native ? 9 : 0)
    assert.equal(legacy.mock.callCount(), native ? 0 : 9)
  })
}

test('Unified right sidebar coexists across Details, Side chat, Files, Preview, Changes, Terminal, and plugin tabs', async () => {
  const calls = []
  windowEvents.length = 0
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'state') {
      return {
        revision: 1,
        modelsKey: 'm1',
        mainBotId: 'b1',
        bots: [
          { id: 'b1', name: 'Alpha', sessions: ['b1'] },
          { id: 'b2', name: 'Beta', sessions: ['b2'] },
        ],
        rooms: [{ id: 'r1', name: 'Crew', members: ['b1', 'b2'], sessions: ['r1'] }],
        agents: [{ id: 'ag1', name: 'DSH Agent', sessions: ['as1', 'as2', 'as3'] }],
        sideChats: { b1: [{ id: 'sc1', entries: [{ question: 'Quick Q' }] }] },
      }
    }
    if (endpoint === 'workspace-list') {
      return {
        root: '/repo', rootName: 'repo', path: body.path ?? '', truncated: false,
        entries: body.path === 'src'
          ? [{ name: 'app.js', path: 'src/app.js', kind: 'file', size: 128, ext: '.js' }]
          : [
              { name: 'src', path: 'src', kind: 'dir', size: 0, ext: '' },
              { name: 'README.md', path: 'README.md', kind: 'file', size: 42, ext: '.md' },
            ],
      }
    }
    if (endpoint === 'workspace-read') {
      return { kind: 'code', language: 'javascript', name: 'app.js', path: body.path, size: 128, text: 'console.log(1)' }
    }
    if (endpoint === 'workspace-changes') {
      if (body.index === undefined) {
        return { sessionId: 'b1', seq: 7, turn: 1, total: 1, added: 1, deleted: 0, files: [{ index: 0, path: 'src/app.js', display: 'src/app.js', added: 1, deleted: 0 }] }
      }
      return { kind: 'text', path: 'src/app.js', display: 'src/app.js', hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+console.log(1)'] }] }
    }
    if (endpoint === 'changes-check') return true
    if (endpoint === 'terminal-list') return []
    if (endpoint === 'terminal-open') return { id: 'term-1', cwd: '/repo', title: 'repo', cols: 96, rows: 28, pty: true }
    if (endpoint === 'terminal-input') return true
    return {}
  }

  const team = createTeam()
  await team.actions.refreshLocale()
  team.actions.openSession('b1')

  const probe = mount(() => ({
    type: 'probe',
    props: team.hooks.useUi(s => ({ details: s.details, view: s.view, side: s.side, rightPanel: s.rightPanel })),
  }), {})
  try {
    // Details + Files + Side chat + Preview + Terminal + Changes all coexist in ONE panel state.
    team.actions.showDetails('b1')
    assert.equal(probe.render().props.details, 'b1')
    assert.equal(probe.render().props.view, 'details')
    assert.equal(probe.render().props.rightPanel, null)

    team.actions.openFiles()
    let snap = probe.render().props
    assert.equal(snap.details, 'b1', 'opening Files keeps unified BotPanel open on the active subject')
    assert.equal(snap.view, 'workspace')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files'])
    assert.equal(snap.rightPanel.tab, 'files')

    team.actions.openSideChat('b1', 'sc1')
    snap = probe.render().props
    assert.equal(snap.details, 'b1')
    assert.equal(snap.view, 'side')
    assert.equal(snap.side, 'sc1')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files'], 'switching to Side chat preserves open workspace tabs')

    team.actions.openFile('src/app.js')
    const appPreviewId = probe.render().props.rightPanel.tab
    assert.ok(appPreviewId.startsWith('preview:'), 'openFile assigns a unique per-file preview tab id')
    team.actions.newTerminal()
    await team.actions.openChanges({ sessionId: 'b1', seq: 7, turn: 1 })
    snap = probe.render().props
    assert.equal(snap.view, 'workspace')
    assert.equal(snap.side, 'sc1', 'opening workspace tabs keeps active side chat reference intact')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files', appPreviewId, 'terminal', 'changes'])
    assert.equal(snap.rightPanel.tab, 'changes')

    // Switching back to Details preserves all workspace tabs.
    team.actions.showDetails('b1')
    snap = probe.render().props
    assert.equal(snap.view, 'details')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files', appPreviewId, 'terminal', 'changes'])

    // Switching sessions drops stale preview & changes while preserving Files & Terminal.
    team.actions.setRightPanelTab(appPreviewId)
    team.actions.openSession('b2')
    snap = probe.render().props
    assert.equal(snap.view, 'workspace')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files', 'terminal'])
    assert.equal(snap.rightPanel.tab, 'terminal', 'dropping active preview falls back to last remaining tab')
    assert.equal(snap.rightPanel.file, null)
    assert.equal(snap.rightPanel.changes, null)

    // Closing individual tabs removes them and switches active tab cleanly.
    team.actions.openSession('b1')
    team.actions.openFile('src/app.js')
    team.actions.closeWorkspaceTab('preview')
    snap = probe.render().props
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files', 'terminal'])
    assert.equal(snap.rightPanel.file, null)
    assert.equal(snap.rightPanel.tab, 'terminal')

    // Closing the last workspace tab on a Bot with a live side chat folds to Side chat.
    team.actions.closeWorkspaceTab('terminal')
    team.actions.closeWorkspaceTab('files')
    snap = probe.render().props
    assert.equal(snap.rightPanel, null)
    assert.equal(snap.details, 'b1')
    assert.equal(snap.view, 'side')

    // Without a live side chat, closing the last workspace tab on a Bot folds back to Details.
    team.actions.closePanel()
    team.actions.openFiles()
    assert.equal(probe.render().props.details, 'b1')
    team.actions.closeWorkspaceTab('files')
    snap = probe.render().props
    assert.equal(snap.rightPanel, null)
    assert.equal(snap.details, 'b1')
    assert.equal(snap.view, 'details')

    team.actions.openFile('src/app.js')
    team.actions.closeWorkspaceTab(appPreviewId)
    snap = probe.render().props
    assert.equal(snap.details, 'b1', 'closing a preview opened from Details restores Details')
    assert.equal(snap.view, 'details')
    assert.equal(snap.rightPanel, null)

    // A file opened from a Worker Session goes back to it, whatever else is open.
    for (const others of [[], ['files']]) {
      if (others.length > 0) team.actions.openFiles()
      team.actions.openWorker('b1', { id: 'w1', title: 'Draft' })
      team.actions.openFile('src/app.js')
      assert.equal(probe.render().props.view, 'workspace')
      team.actions.closeWorkspaceTab(appPreviewId)
      snap = probe.render().props
      assert.equal(snap.view, 'worker')
      assert.equal(team.snapshots.ui().worker, 'w1')
      assert.deepEqual(plain(snap.rightPanel?.tabs ?? []), others)
    }
    // Once that Worker's tab is closed, there is nothing to go back to.
    team.actions.openFile('src/app.js')
    team.actions.closeWorker('b1', 'w1')
    team.actions.closeWorkspaceTab(appPreviewId)
    assert.equal(probe.render().props.view, 'workspace')
    team.actions.closeWorkspaceTab('files')
    assert.equal(probe.render().props.view, 'details')

    team.actions.openFiles()
    team.actions.openFile('src/app.js')
    team.actions.closeWorkspaceTab(appPreviewId)
    snap = probe.render().props
    assert.equal(snap.view, 'workspace')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files'])
    assert.equal(snap.rightPanel.tab, 'files')

    team.actions.closePanel()
    team.actions.openFile('src/app.js')
    snap = probe.render().props
    assert.equal(snap.details, 'b1')
    assert.equal(snap.view, 'workspace')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files', appPreviewId], 'the closed panel kept its Files tab')
    team.actions.closeWorkspaceTab(appPreviewId)
    assert.equal(probe.render().props.details, null, 'closing the preview restores the collapsed panel')
    assert.equal(probe.render().props.rightPanel, null)
    assert.equal(team.snapshots.ui().panelYield, false)
    assert.equal(team.snapshots.shown(), 'b1')

    // From here the closed panel holds nothing.
    team.actions.openFiles()
    team.actions.closeWorkspaceTab('files')
    team.actions.closePanel()

    team.actions.openFile('src/app.js')
    team.actions.openFile('README.md')
    const readmePreviewId = probe.render().props.rightPanel.tab
    team.actions.closeWorkspaceTab(readmePreviewId)
    snap = probe.render().props
    assert.equal(snap.view, 'workspace')
    assert.equal(snap.rightPanel.tab, appPreviewId)
    assert.deepEqual(plain(snap.rightPanel.tabs), [appPreviewId])
    team.actions.closeWorkspaceTab(appPreviewId)
    assert.equal(probe.render().props.details, null)

    team.actions.openFile('src/app.js')
    team.actions.openFile('README.md')
    team.actions.closeWorkspaceTab(appPreviewId)
    snap = probe.render().props
    assert.equal(snap.view, 'workspace')
    assert.deepEqual(plain(snap.rightPanel.tabs), [readmePreviewId])
    team.actions.closeWorkspaceTab(readmePreviewId)
    assert.equal(probe.render().props.details, null, 'the remaining preview restores collapse even when the first preview closed earlier')
    assert.equal(probe.render().props.rightPanel, null)

    team.actions.openFile('src/app.js')
    team.actions.openFiles()
    team.actions.closeWorkspaceTab(appPreviewId)
    assert.equal(probe.render().props.rightPanel.tab, 'files')
    team.actions.closeWorkspaceTab('files')
    snap = probe.render().props
    assert.equal(snap.details, 'b1', 'closing Files after the original preview uses the normal fallback')
    assert.equal(snap.view, 'details')
    assert.equal(snap.rightPanel, null)

    team.actions.closePanel()
    team.actions.openFile('src/app.js')
    team.actions.openFiles()
    team.actions.closeWorkspaceTab('files')
    assert.equal(probe.render().props.rightPanel.tab, appPreviewId)
    team.actions.closeWorkspaceTab(appPreviewId)
    assert.equal(probe.render().props.details, null, 'closing the original preview after Files restores collapse')
    assert.equal(probe.render().props.rightPanel, null)

    team.actions.openFile('src/app.js')
    team.actions.setPanelView('details')
    team.actions.closeWorkspaceTab(appPreviewId)
    snap = probe.render().props
    assert.equal(snap.details, 'b1', 'closing the original preview while Details is active keeps Details open')
    assert.equal(snap.view, 'details')
    assert.equal(snap.rightPanel, null)

    team.actions.closePanel()
    team.actions.openFile('src/app.js')
    team.actions.setPanelView('details')
    team.actions.openFile('README.md')
    team.actions.closeWorkspaceTab(appPreviewId)
    assert.equal(probe.render().props.rightPanel.tab, readmePreviewId)
    team.actions.closeWorkspaceTab(readmePreviewId)
    snap = probe.render().props
    assert.equal(snap.details, 'b1', 'a preview opened from Details does not inherit collapse from an older preview')
    assert.equal(snap.view, 'details')
    assert.equal(snap.rightPanel, null)

    team.actions.closePanel()
    team.actions.openFile('src/app.js')
    team.actions.setPanelView('details')
    team.actions.openFile('README.md')
    team.actions.closeWorkspaceTab(readmePreviewId)
    assert.equal(probe.render().props.rightPanel.tab, appPreviewId)
    team.actions.closeWorkspaceTab(appPreviewId)
    assert.equal(probe.render().props.details, null, 'the preview opened from collapsed still restores collapse when closed last')
    assert.equal(probe.render().props.rightPanel, null)

    // Toggle opens the panel (on Details when it held nothing) and closes it from any view.
    team.actions.toggleRightPanel()
    assert.equal(probe.render().props.details, 'b1')
    assert.equal(probe.render().props.view, 'details')
    team.actions.toggleRightPanel()
    assert.equal(probe.render().props.details, null)
    assert.equal(probe.render().props.rightPanel, null)

    // Escape (`closeOverlay`) clears both details and rightPanel when no modal dialog is open.
    team.actions.openFiles()
    assert.equal(probe.render().props.details, 'b1')
    team.actions.closeOverlay()
    assert.equal(probe.render().props.details, null)
    assert.equal(probe.render().props.rightPanel, null)

    // Classic Agent mode: panel opens with workspace tabs, keeps persistent tabs across agent switches,
    // and closes the panel completely when the last workspace tab is closed or only stale tabs remain.
    team.actions.openAgentSession('as1')
    team.actions.openFiles()
    team.actions.openFile('src/app.js')
    snap = probe.render().props
    assert.equal(snap.details, 'as1')
    assert.equal(snap.view, 'workspace')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files', appPreviewId])

    team.actions.openAgentSession('as2')
    snap = probe.render().props
    assert.equal(snap.details, 'as2', 'switching Classic Agent sessions keeps persistent workspace tabs open')
    assert.equal(snap.view, 'workspace')
    assert.deepEqual(plain(snap.rightPanel.tabs), ['files'])

    team.actions.closeWorkspaceTab('files')
    snap = probe.render().props
    assert.equal(snap.details, null, 'closing last workspace tab in Classic Agent mode closes the unified panel')
    assert.equal(snap.rightPanel, null)

    // Switching back to a Classic Agent session with saved previews restores its preview tab;
    // switching to a fresh session when only stale preview is open closes the panel cleanly.
    team.actions.openFile('src/app.js')
    assert.equal(probe.render().props.details, 'as2')
    team.actions.openAgentSession('as1')
    assert.equal(probe.render().props.details, 'as1')
    assert.deepEqual(plain(probe.render().props.rightPanel.tabs), [appPreviewId])
    team.actions.openAgentSession('as3')
    assert.equal(probe.render().props.details, null)
    assert.equal(probe.render().props.rightPanel, null)

    // Surface switch clears panel and rightPanel cleanly.
    team.actions.openFiles()
    assert.equal(probe.render().props.details, 'as3')
    await team.actions.setSurface('bot')
    assert.equal(probe.render().props.details, null)
    assert.equal(probe.render().props.rightPanel, null)
  } finally {
    probe.unmount()
  }

  // `buildWorkspaceTabs` builds ordered descriptors: unopened plugin tabs stay out of the strip
  // (surfaced in `+` menu), while opened plugin tabs are closable.
  const reg = createSlotRegistry()
  function BrokenTab() { throw new Error('plugin crash') }
  reg.register({ name: RIGHT_PANE_TAB_SLOT, id: 'broken', meta: { label: 'Broken' } }, BrokenTab)

  assert.deepEqual(plain(buildWorkspaceTabs(null, [])), [])
  const builtTabs = buildWorkspaceTabs(
    { tabs: ['files', 'preview', 'changes', 'terminal'], tab: 'preview', file: 'src/app.js', changes: { sessionId: 'b1', seq: 7 } },
    reg.list(RIGHT_PANE_TAB_SLOT),
  )
  assert.deepEqual(
    plain(builtTabs.map(tab => ({ id: tab.id, label: tab.label, closable: tab.closable }))),
    [
      { id: 'files', label: 'Files', closable: true },
      { id: 'preview', label: 'app.js', closable: true },
      { id: 'changes', label: 'Changes', closable: true },
      { id: 'terminal', label: 'Terminal', closable: true },
    ],
  )
  const withPlugin = buildWorkspaceTabs(
    { tabs: ['files', 'plugin:broken'], tab: 'plugin:broken' },
    reg.list(RIGHT_PANE_TAB_SLOT),
  )
  assert.deepEqual(
    plain(withPlugin.map(tab => ({ id: tab.id, label: tab.label, closable: tab.closable }))),
    [
      { id: 'files', label: 'Files', closable: true },
      { id: 'plugin:broken', label: 'Broken', closable: true },
    ],
  )
  const menuItems = buildWorkspacePluginMenuItems(reg.list(RIGHT_PANE_TAB_SLOT), () => {})
  assert.deepEqual(plain(menuItems.map(item => ({ key: item.key, label: item.label }))), [{ key: 'plugin:broken', label: 'Broken' }])

  // `WorkspacePaneBody` keeps FileTree & Terminal mounted with `hidden` toggle when `visible` flips,
  // dispatches resize when Terminal becomes visible, and isolates crashing plugin tabs.
  const panelInst = mount(WorkspacePaneBody, {
    sessionId: 'b1',
    panel: { tabs: ['files', 'terminal'], tab: 'files', terminalNonce: 1 },
    team,
    registry: reg,
    visible: true,
  })
  try {
    panelInst.render()
    await tick()
    let tree = panelInst.render()
    assert.match(textOf(tree), /README\.md/)
    // Expand `src` directory in FileTree.
    const srcBtn = all(tree, n => n.type === 'button' && /src/.test(textOf(n)))[0]
    srcBtn.props.onClick()
    await tick()
    tree = panelInst.render()
    assert.match(textOf(tree), /app\.js/)

    // Hide workspace body (user switched to Side chat / Details) -> panes stay mounted with `hidden: true`.
    tree = panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'terminal'], tab: 'files', terminalNonce: 1 },
      team,
      registry: reg,
      visible: false,
    })
    const hiddenPanes = all(tree, n => n.props?.className === 'dsb-ws-pane')
    assert.equal(hiddenPanes.length, 2, 'Files and Terminal remain mounted while panel shows Details/Side chat')
    assert.equal(hiddenPanes.every(p => p.props.hidden === true), true)

    // Switch back to visible Files -> expanded `app.js` child row is still preserved without reloading!
    tree = panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'terminal'], tab: 'files', terminalNonce: 1 },
      team,
      registry: reg,
      visible: true,
    })
    assert.match(textOf(tree), /app\.js/, 'expanded FileTree folder survives switching away and back')

    // Switch to visible Terminal -> dispatches resize event for terminal refit.
    windowEvents.length = 0
    panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'terminal'], tab: 'terminal', terminalNonce: 1 },
      team,
      registry: reg,
      visible: true,
    })
    assert.equal(windowEvents.includes('resize'), true, 'becoming visible on Terminal triggers resize refit')

    // Switch to Preview tab -> loads file via workspace-read.
    panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'preview'], tab: 'preview', file: 'src/app.js' },
      team,
      registry: reg,
      visible: true,
    })
    await tick()
    tree = panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'preview'], tab: 'preview', file: 'src/app.js' },
      team,
      registry: reg,
      visible: true,
    })
    const codeCells = all(tree, n => n.type === 'td' && n.props?.className === 'dsb-pv-line')
    const rawCodeText = (node) => {
      if (node === null || node === undefined || typeof node === 'boolean') return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(rawCodeText).join('')
      return rawCodeText(node.props?.children)
    }
    assert.match(codeCells.map(rawCodeText).join('\n'), /console\.log\(1\)/)

    // Switch to crashing plugin tab -> isolated fallback with Retry.
    tree = panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'plugin:broken'], tab: 'plugin:broken' },
      team,
      registry: reg,
      visible: true,
    })
    assert.match(textOf(tree), /This view could not be shown/)
    assert.match(textOf(tree), /Retry/)

    // Switch to Changes tab -> loads summary and diff hunk.
    panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'changes'], tab: 'changes', changes: { sessionId: 'b1', seq: 7, turn: 1 } },
      team,
      registry: reg,
      visible: true,
    })
    await tick()
    panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'changes'], tab: 'changes', changes: { sessionId: 'b1', seq: 7, turn: 1 } },
      team,
      registry: reg,
      visible: true,
    })
    await tick()
    tree = panelInst.render({
      sessionId: 'b1',
      panel: { tabs: ['files', 'changes'], tab: 'changes', changes: { sessionId: 'b1', seq: 7, turn: 1 } },
      team,
      registry: reg,
      visible: true,
    })
    assert.match(textOf(tree).replace(/\s+/g, ''), /console\.log\(1\)/)
  } finally {
    panelInst.unmount()
  }

  // Interactive direct-input xterm mounts with zero bottom <form>, streams live SSE chunks,
  // sends keystrokes straight to PTY, and syncs deduped resize dimensions.
  sandbox.__xterms.length = 0
  resizeObservers.length = 0
  sandbox.__fitSize = { cols: 88, rows: 26 }
  const termInst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat, autoOpenNonce: 1 })
  try {
    termInst.render()
    await tick()
    let tree = termInst.render()
    assert.equal(all(tree, n => n.type === 'form').length, 0, 'must NOT render legacy bottom command <form>')
    assert.equal(all(tree, n => n.type === 'input' && n.props?.className === 'dsb-term-input').length, 0)
    assert.equal(sandbox.__xterms.length, 1, 'mounts persistent xterm Terminal instance')
    const xterm = sandbox.__xterms[0]
    assert.ok(xterm.openedOn, 'xterm opened onto host element')
    assert.equal(calls.some(([ep, b]) => ep === 'terminal-resize' && b.id === 'term-1' && b.cols === 88 && b.rows === 26), true)

    // Repeated resize with identical dimensions is deduped; changed dimensions sync cleanly.
    const beforeResizeCount = calls.filter(([ep]) => ep === 'terminal-resize').length
    resizeObservers.at(-1).cb()
    assert.equal(calls.filter(([ep]) => ep === 'terminal-resize').length, beforeResizeCount, 'identical cols×rows resize is deduped')
    sandbox.__fitSize = { cols: 104, rows: 32 }
    resizeObservers.at(-1).cb()
    await tick()
    assert.equal(calls.some(([ep, b]) => ep === 'terminal-resize' && b.id === 'term-1' && b.cols === 104 && b.rows === 32), true)

    // Live SSE chunk writes directly to xterm without needing a React buffer re-render.
    team.chat.emit('terminal', { id: 'term-1', chunk: '\u001b[32mhello-term\u001b[0m\n' })
    assert.match(xterm.written.join(''), /hello-term/)

    // Direct on-canvas typing flows straight to terminal-input.
    xterm.emitData('pwd\r')
    await tick()
    assert.equal(calls.some(([ep, b]) => ep === 'terminal-input' && b.id === 'term-1' && b.data === 'pwd\r'), true)

    // Clear button clears xterm and refocuses it.
    const clearBtn = all(tree, n => n.type === 'button' && /Clear/.test(textOf(n)))[0]
    clearBtn.props.onClick()
    assert.equal(xterm.cleared, 1)
    assert.ok(xterm.focused >= 2)
  } finally {
    termInst.unmount()
  }
})

test('ChangesReview renders summary errors before loading state and guards cyclic FileTree, early terminal SSE, and DM workspace/changes rows', async () => {
  // 1. ChangesReview must render errors instead of getting stuck on "Loading…".
  sandbox.__testCall = async () => { throw new Error('These changes are no longer available') }
  const chg = mount(ChangesReview, { changes: { sessionId: 'b1', seq: 99, turn: 1 } })
  try {
    chg.render()
    await tick()
    const tree = chg.render()
    assert.match(textOf(tree), /These changes are no longer available/)
  } finally {
    chg.unmount()
  }

  // 2. WorkspaceTerminal preserves new terminal when terminal-list resolves late and flushes early SSE output into xterm.
  sandbox.__xterms.length = 0
  let resolveList
  let resolveOpen
  sandbox.__testCall = (endpoint) => {
    if (endpoint === 'terminal-list') return new Promise(resolve => { resolveList = resolve })
    if (endpoint === 'terminal-open') return new Promise(resolve => { resolveOpen = resolve })
    return Promise.resolve({})
  }
  const team = createTeam()
  // Whitespace in file paths must be preserved verbatim by openFile, and target sessionId is retained.
  team.actions.openFile({ path: 'spaced.txt ', sessionId: 'member-s1' })
  const fileProbe = mount(() => ({ type: 'probe', props: team.hooks.useUi(s => s.rightPanel) }), {})
  assert.equal(fileProbe.render().props.file, 'spaced.txt ')
  assert.equal(fileProbe.render().props.fileSessionId, 'member-s1')
  fileProbe.unmount()

  const term = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat, autoOpenNonce: 1 })
  try {
    term.render()
    // Emit SSE output BEFORE terminal-open resolves!
    team.chat.emit('terminal', { id: 'term-early', chunk: 'early-prompt$ ' })
    resolveOpen({ id: 'term-early', cwd: '/repo', title: 'repo', cols: 96, rows: 28, pty: true })
    await tick()
    // Now resolve terminal-list LATE with empty list — must NOT wipe `term-early`!
    resolveList([])
    await tick()
    term.render()
    assert.equal(sandbox.__xterms.length, 1)
    assert.match(sandbox.__xterms[0].written.join(''), /early-prompt\$/)
  } finally {
    term.unmount()
  }

  // 3. FileTree must not stack-overflow on a cyclic directory entry (`path: ''`).
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'workspace-list') {
      return { root: '/repo', rootName: 'repo', path: '', truncated: false, entries: [{ name: 'loop', path: '', kind: 'dir', size: 0, ext: '' }] }
    }
    return {}
  }
  const cyclicPanel = mount(RightPanel, { sessionId: 'b1', panel: { tab: 'files' }, team })
  try {
    cyclicPanel.render()
    await tick()
    let tree = cyclicPanel.render()
    const loopBtn = all(tree, n => n.type === 'button' && /loop/.test(textOf(n)))[0]
    loopBtn.props.onClick()
    await tick()
    tree = cyclicPanel.render()
    assert.match(textOf(tree), /loop/)
  } finally {
    cyclicPanel.unmount()
  }
})

test('WorkspaceTerminal resumes numbered output after feed reconnects and marks trimmed scrollback', async () => {
  const listRequests = []
  const listAnswers = []
  const openCalls = []
  sandbox.__xterms.length = 0
  sandbox.__testCall = (endpoint, body) => {
    if (endpoint === 'terminal-list') {
      listRequests.push(body?.positions ?? null)
      return Promise.resolve(listAnswers.length === 0 ? [] : listAnswers.shift())
    }
    if (endpoint === 'terminal-open') openCalls.push(body)
    return Promise.resolve({})
  }
  const entry = (parts, extra = {}) => ({
    id: 'term-1', cwd: '/repo', title: 'repo', pty: true,
    start: parts[0]?.seq ?? 1, end: parts.at(-1)?.seq ?? 0,
    parts, truncated: false, exited: false, exitCode: null, ...extra,
  })
  listAnswers.push([entry([{ seq: 1, text: 'line-1\n' }])])
  const team = createTeam()
  const inst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    inst.render()
    await tick()
    await tick()
    inst.render()
    assert.ok(listRequests.length >= 1)
    assert.equal(openCalls.length, 0)
    assert.equal(sandbox.__xterms.length, 1)
    const xterm = sandbox.__xterms[0]
    assert.equal(xterm.written.join(''), 'line-1\n')

    // Ordered live parts write once; overlapping replayed parts are dropped by position.
    team.chat.emit('terminal', { id: 'term-1', chunk: 'line-2\nline-3\n', start: 2, end: 3, parts: [{ seq: 2, text: 'line-2\n' }, { seq: 3, text: 'line-3\n' }] })
    team.chat.emit('terminal', { id: 'term-1', chunk: 'line-3\n', start: 3, end: 3, parts: [{ seq: 3, text: 'line-3\n' }] })
    assert.equal(xterm.written.join(''), 'line-1\nline-2\nline-3\n')

    // Clean resumed hello does NOT trigger a redundant terminal-list sync.
    const listsBeforeResumed = listRequests.length
    team.chat.emit('hello', { resumed: true })
    await tick()
    await tick()
    assert.equal(listRequests.length, listsBeforeResumed, 'hello { resumed: true } must not re-sync terminal-list')

    // A feed hello sends the held position and the answer fills exactly the missing tail.
    listAnswers.push([entry([{ seq: 4, text: 'line-4\n' }, { seq: 5, text: 'line-5\n' }], { start: 4, end: 5 })])
    team.chat.emit('hello', {})
    await tick()
    await tick()
    assert.equal(listRequests.at(-1)?.['term-1'], 3)
    assert.equal(xterm.written.join(''), 'line-1\nline-2\nline-3\nline-4\nline-5\n')

    // When the host no longer reaches the held position, the terminal says so quietly and
    // continues with the retained suffix; no output is duplicated.
    listAnswers.push([entry([{ seq: 8, text: 'line-8\n' }], { start: 8, end: 8, truncated: true })])
    team.chat.emit('hello', {})
    await tick()
    await tick()
    const written = xterm.written.join('')
    assert.match(written, /Earlier output was trimmed/)
    assert.ok(written.indexOf('line-5') < written.indexOf('Earlier output was trimmed'))
    assert.ok(written.indexOf('Earlier output was trimmed') < written.indexOf('line-8'))
    assert.equal((written.match(/line-8/g) ?? []).length, 1)

    // Exit state is part of the same catch-up read when its live event was missed.
    listAnswers.push([entry([], { start: 8, end: 8, exited: true, exitCode: 7 })])
    team.chat.emit('hello', {})
    await tick()
    await tick()
    const tree = inst.render()
    assert.match(textOf(tree), /Process exited \(7\)/)
  } finally {
    inst.unmount()
  }
})


test('WorkspaceTerminal does not auto-open after a list failure, appends reconnected terminals, and syncs early exits', async () => {
  sandbox.__xterms.length = 0
  let openCalls = 0
  sandbox.__testCall = (endpoint) => {
    if (endpoint === 'terminal-list') return Promise.reject(new Error('host hiccup'))
    if (endpoint === 'terminal-open') { openCalls += 1; return Promise.resolve({ id: 'never', cwd: '/repo', title: 'repo' }) }
    return Promise.resolve({})
  }
  let team = createTeam()
  let inst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  inst.render()
  await tick()
  await tick()
  assert.equal(openCalls, 0, 'a failed terminal-list is not proof that no terminals exist')
  inst.unmount()

  // Reconnected discoveries append after existing tabs, keeping tab numbers stable.
  const entry = (id, title) => ({ id, cwd: '/repo', title, pty: true, start: 1, end: 0, parts: [], truncated: false, exited: false, exitCode: null })
  const answers = [
    [entry('term-a', 'alpha')],
    [entry('term-a', 'alpha'), entry('term-b', 'beta')],
  ]
  sandbox.__xterms.length = 0
  sandbox.__testCall = (endpoint) => {
    if (endpoint === 'terminal-list') return Promise.resolve(answers.length > 1 ? answers.shift() : answers[0])
    return Promise.resolve({})
  }
  team = createTeam()
  inst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    inst.render()
    await tick()
    await tick()
    inst.render()
    team.chat.emit('hello', {})
    await tick()
    await tick()
    const text = textOf(inst.render())
    assert.ok(text.indexOf('alpha #1') >= 0 && text.indexOf('alpha #1') < text.indexOf('beta #2'), `tabs keep their order: ${text}`)
  } finally {
    inst.unmount()
  }

  // An exit that wins the race with terminal-open still triggers an immediate positional catch-up.
  sandbox.__xterms.length = 0
  let resolveOpen
  let listCalls = 0
  sandbox.__testCall = (endpoint) => {
    if (endpoint === 'terminal-list') {
      listCalls += 1
      return Promise.resolve(listCalls === 1 ? [] : [entry('term-fast', 'fast')].map(item => ({ ...item, end: 2, parts: [{ seq: 1, text: 'final-1\n' }, { seq: 2, text: 'final-2\n' }], exited: true, exitCode: 0 })))
    }
    if (endpoint === 'terminal-open') return new Promise(resolve => { resolveOpen = resolve })
    return Promise.resolve({})
  }
  team = createTeam()
  inst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    inst.render()
    await tick()
    await tick()
    team.chat.emit('terminal-exit', { id: 'term-fast', code: 0, end: 2 })
    resolveOpen({ id: 'term-fast', cwd: '/repo', title: 'fast', cols: 96, rows: 28, pty: true })
    await tick()
    await tick()
    await tick()
    assert.ok(listCalls >= 2, 'the early exit end position triggers terminal-list immediately')
    inst.render()
    assert.equal(sandbox.__xterms[0]?.written.join(''), 'final-1\nfinal-2\n')
  } finally {
    inst.unmount()
    sandbox.__testCall = async () => ({})
  }
})

test('WorkspaceTerminal closes sub-tabs reliably on rapid/concurrent clicks, prevents mousedown scroll-shift, supports wheel scroll, and handles non-PTY & shortcuts cleanly', async () => {
  const closedCalls = []
  const inputCalls = []
  let openSeq = 0
  let resolveLateList
  sandbox.__xterms.length = 0
  sandbox.__copied.length = 0
  sandbox.__testCall = (endpoint, body) => {
    if (endpoint === 'terminal-list') return new Promise(resolve => { resolveLateList = resolve })
    if (endpoint === 'terminal-open') {
      openSeq += 1
      return Promise.resolve({ id: `t-${openSeq}`, cwd: '/repo', title: 'workspace', cols: 96, rows: 28, pty: openSeq !== 3 })
    }
    if (endpoint === 'terminal-close') { closedCalls.push(body.id); return Promise.resolve(true) }
    if (endpoint === 'terminal-input') { inputCalls.push(body); return Promise.resolve(true) }
    return Promise.resolve(true)
  }

  const team = createTeam()
  const inst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat, autoOpenNonce: 1 })
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    const plusBtn = () => all(tree, n => n.type === 'button' && n.props?.className === 'dsb-term-act-ico')[0]

    // Open two more tabs: t-1 (pty), t-2 (pty), t-3 (non-PTY fallback).
    plusBtn().props.onClick()
    await tick()
    tree = inst.render()
    plusBtn().props.onClick()
    await tick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-term-tab').length, 3)
    assert.equal(sandbox.__xterms.length, 3)

    // Non-PTY t-3 supports direct on-canvas typing (local echo + Backspace + Enter + ArrowUp history), zero <form>.
    assert.equal(all(tree, n => n.type === 'form').length, 0)
    const nonPtyTerm = sandbox.__xterms[2]
    assert.equal(nonPtyTerm.options.convertEol, true)
    nonPtyTerm.emitData('echx')
    nonPtyTerm.emitData('\x7f')
    nonPtyTerm.emitData('o hi\r')
    await tick()
    assert.equal(inputCalls.some(c => c.id === 't-3' && c.data === 'echo hi\n'), true)
    nonPtyTerm.emitData('\x1b[A\r')
    await tick()
    assert.equal(inputCalls.filter(c => c.id === 't-3' && c.data === 'echo hi\n').length, 2, 'ArrowUp recalls prior command on non-PTY canvas')

    // `.dsb-term-tabs` translates vertical mouse wheel into horizontal scrollLeft.
    const tabsNode = all(tree, n => n.props?.className === 'dsb-term-tabs')[0]
    const tabsEl = tabsNode.props.ref.current
    const wheelHandlers = [...(tabsEl.listeners.get('wheel') ?? [])]
    assert.equal(wheelHandlers.length, 1)
    let wheelPrevented = false
    wheelHandlers[0]({ deltaY: 42, deltaX: 0, deltaMode: 0, preventDefault() { wheelPrevented = true } })
    assert.equal(wheelPrevented, true)
    assert.equal(tabsEl.scrollLeft, 42)

    // `.dsb-term-tab-x` prevents mousedown focus/scroll-shift and reliably handles rapid back-to-back closes without stale closures.
    const closeBtns = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-term-tab-x')
    assert.equal(closeBtns.length, 3)
    let downPrevented = false
    let downStopped = false
    closeBtns[2].props.onMouseDown({ preventDefault() { downPrevented = true }, stopPropagation() { downStopped = true } })
    assert.equal(downPrevented, true, 'mousedown on × prevents Chromium scroll-shift')
    assert.equal(downStopped, true)

    // Click × on t-3 and t-2 synchronously back-to-back before re-rendering!
    closeBtns[2].props.onClick({ stopPropagation() {} })
    closeBtns[1].props.onClick({ stopPropagation() {} })
    await tick()
    tree = inst.render()
    assert.deepEqual(plain(closedCalls), ['t-3', 't-2'])
    assert.equal(sandbox.__xterms[2].disposed, true)
    assert.equal(sandbox.__xterms[1].disposed, true)
    assert.equal(all(tree, n => n.props?.className === 'dsb-term-tab').length, 1, 'both rapidly closed tabs stay removed')
    const remainingTab = all(tree, n => n.props?.className === 'dsb-term-tab')[0]
    assert.equal(remainingTab.props['data-active'], true, 'adjacent neighbor t-1 becomes active')

    // Late SSE chunks and late terminal-list entries for closed t-2/t-3 are ignored cleanly.
    const t2Before = sandbox.__xterms[1].written.length
    team.chat.emit('terminal', { id: 't-2', chunk: 'zombie output' })
    resolveLateList([
      { id: 't-1', cwd: '/repo', title: 'workspace', pty: true, snapshot: '' },
      { id: 't-2', cwd: '/repo', title: 'workspace', pty: true, snapshot: 'stale' },
      { id: 't-3', cwd: '/repo', title: 'workspace', pty: false, snapshot: 'stale' },
    ])
    await tick()
    tree = inst.render()
    assert.equal(sandbox.__xterms[1].written.length, t2Before)
    assert.equal(all(tree, n => n.props?.className === 'dsb-term-tab').length, 1, 'late terminal-list does not resurrect closed tabs')

    // Key handler lets macOS Cmd+C copy selection, Cmd+V paste natively, Cmd+K bubble, and Ctrl+C flow to PTY.
    const t1 = sandbox.__xterms[0]
    t1.selection = 'copied-line'
    const handler = createTerminalKeyHandler(t1, { mac: true, copy: text => sandbox.__copied.push(text) })
    assert.equal(handler({ type: 'keydown', metaKey: true, key: 'c', code: 'KeyC', preventDefault() {} }), false)
    assert.deepEqual(plain(sandbox.__copied), ['copied-line'])
    assert.equal(t1.hasSelection(), false)
    assert.equal(handler({ type: 'keydown', metaKey: true, key: 'v', code: 'KeyV' }), false)
    assert.equal(handler({ type: 'keydown', metaKey: true, key: 'w', code: 'KeyW' }), false)
    assert.equal(handler({ type: 'keydown', metaKey: true, key: 'r', code: 'KeyR' }), false)
    assert.equal(handler({ type: 'keydown', metaKey: true, key: 'k', code: 'KeyK' }), false)
    assert.equal(handler({ type: 'keydown', metaKey: true, key: ',', code: 'Comma' }), false)
    assert.equal(handler({ type: 'keydown', metaKey: true, shiftKey: true, key: 'M', code: 'KeyM' }), false)
    assert.equal(handler({ type: 'keydown', ctrlKey: true, key: '`', code: 'Backquote' }), false)
    assert.equal(handler({ type: 'keydown', ctrlKey: true, key: 'c', code: 'KeyC' }), true)
    assert.equal(handler({ type: 'keydown', ctrlKey: true, key: 'd', code: 'KeyD' }), true)
    assert.equal(handler({ type: 'keydown', ctrlKey: true, key: 'w', code: 'KeyW' }), true)
    assert.equal(handler({ type: 'keydown', ctrlKey: true, key: 'r', code: 'KeyR' }), true)
    // Non-Mac terminal handler bubbles custom F12 / Ctrl+` / Ctrl+Shift+M while preserving Ctrl+C/D/L/W/R for PTY,
    // and mirrors live capabilities so Bot-only bindings pass through to PTY in Classic Agent mode.
    const winHandler = createTerminalKeyHandler(t1, {
      mac: false,
      copy: text => sandbox.__copied.push(text),
      overrides: {
        terminal: { code: 'F12', mod: false, ctrl: false, alt: false, shift: false },
        browser: { code: 'F11', mod: false, ctrl: false, alt: false, shift: false },
      },
      getContext: () => ({ capabilities: { hasSurface: true, hasBrowser: false, hasInbox: false } }),
    })
    assert.equal(winHandler({ type: 'keydown', key: 'F12', code: 'F12' }), false)
    assert.equal(winHandler({ type: 'keydown', key: 'F11', code: 'F11' }), true, 'Bot-only F11 binding must pass through to PTY in Classic Agent mode')
    assert.equal(winHandler({ type: 'keydown', ctrlKey: true, shiftKey: true, key: 'M', code: 'KeyM' }), false)
    assert.equal(winHandler({ type: 'keydown', ctrlKey: true, key: 'c', code: 'KeyC' }), true)
    assert.equal(winHandler({ type: 'keydown', ctrlKey: true, key: 'l', code: 'KeyL' }), true)
    assert.equal(winHandler({ type: 'keydown', ctrlKey: true, key: 'w', code: 'KeyW' }), true)
    assert.equal(winHandler({ type: 'keydown', ctrlKey: true, key: 'r', code: 'KeyR' }), true)

    // Direct unit check on local line editor Ctrl+C/Ctrl+D/Ctrl+L and theme reader fallback.
    const sent = []
    let eofs = 0
    const mockTerm = { written: [], cleared: 0, write(s) { this.written.push(s) }, clear() { this.cleared += 1 } }
    const editor = createLocalLineEditor(mockTerm, line => sent.push(line), () => { eofs += 1 })
    editor('ab')
    editor('\x03')
    assert.match(mockTerm.written.join(''), /\^C\r\n/)
    editor('\x04')
    assert.equal(eofs, 1)
    editor('\x0c')
    assert.equal(mockTerm.cleared, 1)
    const themed = readXtermTheme()
    assert.ok(themed.theme.background && themed.theme.foreground && themed.theme.cursor)
  } finally {
    inst.unmount()
  }
})

test('FileTree watches workspace changes, refreshes without losing expansion/selection/filter, and exposes context menu actions', async () => {
  const calls = []
  sandbox.__copied.length = 0
  winListeners.clear()
  docCaptureListeners.clear()
  let extraFileAdded = false
  let subDirTruncated = false
  let rootChanged = false
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    const curRoot = rootChanged ? '/repo-2' : '/repo'
    if (endpoint === 'workspace-watch') return { watchId: rootChanged ? 'w-2' : 'w-1', root: curRoot, recursive: true }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    if (endpoint === 'workspace-open') return { ok: true }
    if (endpoint === 'workspace-list') {
      if (body.path === 'src') {
        const entries = [{ name: 'app.js', path: 'src/app.js', kind: 'file', size: 128, ext: '.js' }]
        if (extraFileAdded) entries.push({ name: 'added.js', path: 'src/added.js', kind: 'file', size: 64, ext: '.js' })
        return { root: curRoot, rootName: 'repo', path: 'src', truncated: subDirTruncated, entries }
      }
      const entries = [
        { name: 'src', path: 'src', kind: 'dir', size: 0, ext: '' },
        { name: 'README.md', path: 'README.md', kind: 'file', size: 42, ext: '.md' },
      ]
      if (extraFileAdded) entries.push({ name: 'notes.md', path: 'notes.md', kind: 'file', size: 12, ext: '.md' })
      return { root: curRoot, rootName: 'repo', path: '', truncated: false, entries }
    }
    return {}
  }

  const team = createTeam()
  const openedFiles = []
  team.actions.openFile = target => openedFiles.push(target)

  const panel = mount(WorkspacePaneBody, {
    sessionId: 'b1',
    panel: { tabs: ['files'], tab: 'files' },
    team,
    visible: true,
  })
  try {
    panel.render()
    await tick()
    let tree = panel.render()
    assert.equal(calls.some(([ep]) => ep === 'workspace-watch'), true, 'subscribes to workspace-watch on mount')

    // Expand `src` directory.
    const srcBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-row') && /src/.test(textOf(n)))[0]
    srcBtn.props.onClick()
    await tick()
    tree = panel.render()
    assert.match(textOf(tree), /app\.js/)

    // External file change triggers soft refresh without collapsing `src`.
    extraFileAdded = true
    team.chat.emit('workspace-changed', { root: '/repo', path: '' })
    await tick()
    await tick()
    tree = panel.render()
    assert.match(textOf(tree), /notes\.md/, 'root listing refreshed')
    assert.match(textOf(tree), /added\.js/, 'expanded subfolder refreshed while preserving expansion')

    // Open context menu on README.md -> verify actions, Show in folder, Copy path, Copy relative path.
    const readmeBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-row') && /README\.md/.test(textOf(n)))[0]
    assert.ok(readmeBtn)
    readmeBtn.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 120, clientY: 160 })
    tree = panel.render()
    const menuItems = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem')
    assert.deepEqual(menuItems.map(item => textOf(item).trim()), ['Open', 'Mention in chat', 'Show in folder', 'Open in default app', 'Copy path', 'Copy relative path'])

    // Show in folder invokes workspace-open reveal WITH expectedRoot.
    menuItems.find(item => textOf(item).trim() === 'Show in folder').props.onClick()
    await tick()
    tree = panel.render()
    assert.equal(calls.some(([ep, b]) => ep === 'workspace-open' && b.path === 'README.md' && b.action === 'reveal' && b.expectedRoot === '/repo'), true)
    assert.equal(all(tree, n => n.props?.role === 'menu' && n.props?.['data-leaving'] === undefined).length, 0, 'menu closes after action')

    // Reopen context menu, Copy path & Copy relative path.
    readmeBtn.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 120, clientY: 160 })
    tree = panel.render()
    all(tree, n => n.type === 'button' && n.props?.role === 'menuitem').find(item => textOf(item).trim() === 'Copy path').props.onClick()
    await tick()
    assert.equal(sandbox.__copied.at(-1), '/repo/README.md')

    readmeBtn.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 120, clientY: 160 })
    tree = panel.render()
    all(tree, n => n.type === 'button' && n.props?.role === 'menuitem').find(item => textOf(item).trim() === 'Copy relative path').props.onClick()
    await tick()
    assert.equal(sandbox.__copied.at(-1), 'README.md')

    // Folder context menu offers Collapse/Expand and Escape dismisses menu via useEscape (document capture).
    const srcRow = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-row') && /src/.test(textOf(n)))[0]
    srcRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 100, clientY: 100 })
    tree = panel.render()
    const dirItems = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem')
    assert.equal(textOf(dirItems[0]).trim(), 'Collapse')

    const escEvt = { key: 'Escape', isComposing: false, keyCode: 27, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
    for (const fn of [...(docCaptureListeners.get('keydown') ?? [])]) fn(escEvt)
    for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(escEvt)
    tree = panel.render()
    assert.equal(all(tree, n => n.props?.role === 'menu' && n.props?.['data-leaving'] === undefined).length, 0, 'Escape dismisses file tree context menu')

    // Clean resumed hello does NOT trigger a redundant full tree refresh or watch re-registration.
    const listsBeforeResumed = calls.filter(([ep]) => ep === 'workspace-list').length
    const watchesBeforeResumed = calls.filter(([ep]) => ep === 'workspace-watch').length
    team.chat.emit('hello', { resumed: true })
    await tick()
    await tick()
    assert.equal(calls.filter(([ep]) => ep === 'workspace-list').length, listsBeforeResumed, 'hello { resumed: true } must not refresh file tree')
    assert.equal(calls.filter(([ep]) => ep === 'workspace-watch').length, watchesBeforeResumed, 'hello { resumed: true } must not re-register workspace watch')

    // SSE 'hello' (resumed: false) renews workspace-watch (in case orphan cleanup expired it) and refreshes tree.
    const listsBeforeHello = calls.filter(([ep]) => ep === 'workspace-list').length
    const watchesBeforeHello = calls.filter(([ep]) => ep === 'workspace-watch').length
    subDirTruncated = true
    team.chat.emit('hello', {})
    await tick()
    await tick()
    tree = panel.render()
    assert.ok(calls.filter(([ep]) => ep === 'workspace-list').length > listsBeforeHello, 'SSE hello triggers tree catch-up refresh')
    assert.ok(calls.filter(([ep]) => ep === 'workspace-watch').length > watchesBeforeHello, 'unresumed SSE hello renews workspace watch')
    assert.match(textOf(tree), /Load more/, 'truncated subfolder renders interactive Load more control')

    // Toggling "Show hidden" must NOT tear down or restart the OS watcher!
    const watchesBeforeHidden = calls.filter(([ep]) => ep === 'workspace-watch').length
    const unwatchesBeforeHidden = calls.filter(([ep]) => ep === 'workspace-unwatch').length
    const hiddenBtn = all(tree, n => n.type === 'button' && /Show hidden|Hide dotfiles/.test(textOf(n)))[0]
    assert.ok(hiddenBtn)
    hiddenBtn.props.onClick()
    await tick()
    tree = panel.render()
    assert.equal(calls.filter(([ep]) => ep === 'workspace-watch').length, watchesBeforeHidden, 'Show hidden toggle must not recreate OS watch')
    assert.equal(calls.filter(([ep]) => ep === 'workspace-unwatch').length, unwatchesBeforeHidden)

    // Hiding the panel stops watching (workspace-unwatch), and showing it again restarts watching.
    panel.render({ sessionId: 'b1', panel: { tabs: ['files'], tab: 'files' }, team, visible: false })
    await tick()
    assert.ok(calls.filter(([ep]) => ep === 'workspace-unwatch').length > unwatchesBeforeHidden, 'hidden panel unsubscribes OS watch')
  } finally {
    panel.unmount()
  }
  assert.equal(calls.some(([ep]) => ep === 'workspace-unwatch'), true, 'unmount cleans up workspace-unwatch')
})

test('FilePreview renders SpreadsheetPreview with sheet tabs, merges, formula bar, numeric cells, and truncation notices', () => {
  const wb = {
    kind: 'spreadsheet',
    name: 'budget.xlsx',
    path: 'budget.xlsx',
    size: 4096,
    truncatedSheets: true,
    totalSheets: 42,
    sheets: [
      {
        name: 'Summary',
        rowCount: 2,
        colCount: 3,
        totalRows: 600,
        totalCols: 3,
        truncatedRows: true,
        truncatedCols: false,
        merges: [{ r1: 0, c1: 0, r2: 0, c2: 1 }],
        rows: [
          [{ v: 'Q4 Report' }, null, { v: 'Status' }],
          [{ v: '42', num: true }, { v: '84', f: '=A2*2', num: true }, { v: '#DIV/0!', err: true }],
        ],
      },
      {
        name: 'Details',
        rowCount: 1,
        colCount: 2,
        totalRows: 1,
        totalCols: 2,
        truncatedRows: false,
        truncatedCols: false,
        merges: [],
        rows: [
          [{ v: 'Item' }, { v: 'Notes' }],
        ],
      },
    ],
  }
  const view = mount(FilePreview, { file: wb })
  try {
    let tree = view.render()
    const tabs = all(tree, n => n.type === 'button' && n.props?.role === 'tab')
    assert.deepEqual(tabs.map(tab => textOf(tab).trim()), ['Summary', 'Details'])
    assert.equal(tabs[0].props['aria-selected'], true)

    // Truncation notices are visible (never silent caps).
    const bodyText = textOf(tree)
    assert.match(bodyText, /Showing first 2 of 600 rows/)
    assert.match(bodyText, /Showing first 2 of 42 sheets/)

    // Merged cell gets colSpan=2, numeric cell gets is-num, formula cell gets has-formula, error cell gets is-err.
    const cells = all(tree, n => n.type === 'td' && String(n.props?.className ?? '').includes('dsb-pv-sheet-cell'))
    assert.equal(cells[0].props.colSpan, 2)
    assert.match(cells[2].props.className, /\bis-num\b/)
    assert.match(cells[3].props.className, /\bhas-formula\b/)
    assert.match(cells[4].props.className, /\bis-err\b/)

    // Clicking formula cell shows `B2` and `=A2*2` in the formula bar.
    cells[3].props.onClick()
    tree = view.render()
    assert.match(textOf(tree), /B2/)
    assert.match(textOf(tree), /=A2\*2/)

    // Switching to Details sheet renders Details cells.
    const detailsTab = all(tree, n => n.type === 'button' && n.props?.role === 'tab')[1]
    detailsTab.props.onClick()
    tree = view.render()
    assert.match(textOf(tree), /Item/)
    assert.match(textOf(tree), /Notes/)

    // Switching from populated workbook -> empty workbook (0 sheets) -> populated workbook with size truncation must NOT violate Rules of Hooks!
    tree = view.render({ file: { kind: 'spreadsheet', name: 'empty.xlsx', path: 'empty.xlsx', size: 128, sheets: [] } })
    assert.match(textOf(tree), /Empty file/)
    tree = view.render({
      file: {
        kind: 'spreadsheet',
        name: 'big.xlsx',
        path: 'big.xlsx',
        size: 999999,
        truncatedText: true,
        sheets: [{
          name: 'Stream',
          rowCount: 2,
          colCount: 1,
          totalRows: null,
          totalCols: 1,
          truncatedRows: true,
          truncatedCols: false,
          truncatedBySize: true,
          merges: [],
          rows: [[{ v: 'R1' }], [{ v: 'R2' }]],
        }],
      },
    })
    assert.match(textOf(tree), /Showing first 2 rows/)
    assert.match(textOf(tree), /Preview truncated for size/)
  } finally {
    view.unmount()
  }
})

test('WorkspacePaneBody plugin tab Retry calls runtime.retry(), FileTree syncs mid-flight Linux expansions, and pagehide unwatch uses relative credentials fetch', async () => {
  // 1. Crashing `sidebar.right.pane.tab` plugin registered via runtime.use() recovers when clicking Retry.
  const reg = createSlotRegistry()
  const runtime = createPluginRuntime({ slots: reg })
  let applyCount = 0
  let onRetryCalls = 0
  let resetCalls = 0
  let shouldCrash = true

  runtime.use({ id: 'ext.crash-tab' }, (ctx) => {
    applyCount += 1
    const TabComp = () => {
      if (shouldCrash) throw new Error('right pane plugin crash')
      return { type: 'div', props: { className: 'recovered-tab', children: [`tab-gen-${applyCount}`] } }
    }
    TabComp.reset = () => { resetCalls += 1 }
    ctx.slot({
      name: RIGHT_PANE_TAB_SLOT,
      id: 'crash-tab',
      meta: { label: 'Crash Tab' },
      onRetry: () => { onRetryCalls += 1 },
    }, TabComp)
  })
  assert.equal(applyCount, 1)

  const team = createTeam()
  const tabInst = mount(WorkspacePaneBody, {
    sessionId: 'b1',
    panel: { tabs: ['plugin:crash-tab'], tab: 'plugin:crash-tab' },
    team,
    registry: reg,
    visible: true,
  })
  try {
    let tree = tabInst.render()
    const retryBtn = all(tree, n => n.type === 'button' && /Retry/.test(textOf(n)))[0]
    assert.ok(retryBtn, 'WorkspacePaneBody renders SlotErrorBoundary Retry button')
    shouldCrash = false
    retryBtn.props.onClick()
    assert.equal(applyCount, 2, 'WorkspacePaneBody Retry must invoke runtime.retry() using top-level entry.pluginId/runtime')
    assert.equal(resetCalls, 1, 'WorkspacePaneBody Retry calls component.reset()')
    assert.equal(onRetryCalls, 1, 'WorkspacePaneBody Retry calls entry.onRetry()')
    tree = tabInst.render()
    assert.match(textOf(tree), /tab-gen-2/)
  } finally {
    tabInst.unmount()
  }

  // 2. Linux (recursive: false) mid-flight folder expansion syncs immediately when initial workspace-watch resolves,
  //    and pagehide unwatch uses document-relative `api/bot` with `credentials: 'same-origin'`.
  const watchCalls = []
  const fetchCalls = []
  const prevFetch = sandbox.fetch
  sandbox.fetch = (url, init) => { fetchCalls.push([url, init]); return Promise.resolve({}) }
  winListeners.clear()
  let resolveInitialWatch
  sandbox.__testCall = (endpoint, body) => {
    if (endpoint === 'workspace-watch') {
      watchCalls.push(body)
      if (!body.watchId) {
        return new Promise((resolve) => { resolveInitialWatch = resolve })
      }
      return Promise.resolve({ watchId: body.watchId, root: '/repo', recursive: false })
    }
    if (endpoint === 'workspace-unwatch') return Promise.resolve({ ok: true })
    if (endpoint === 'workspace-list') {
      return Promise.resolve({
        root: '/repo',
        rootName: 'repo',
        path: body.path ?? '',
        truncated: false,
        entries: body.path === 'src'
          ? [{ name: 'index.js', path: 'src/index.js', kind: 'file', size: 10, ext: '.js' }]
          : [{ name: 'src', path: 'src', kind: 'dir', size: 0, ext: '' }],
      })
    }
    return Promise.resolve({})
  }

  const ftInst = mount(WorkspacePaneBody, {
    sessionId: 'b1',
    panel: { tabs: ['files'], tab: 'files' },
    team,
    visible: true,
  })
  try {
    ftInst.render()
    await tick()
    let tree = ftInst.render()
    assert.equal(watchCalls.length >= 1, true, 'initial workspace-watch started')
    // Expand `src` BEFORE initial workspace-watch has resolved!
    const srcBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-row') && /src/.test(textOf(n)))[0]
    assert.ok(srcBtn)
    srcBtn.props.onClick()
    await tick()
    tree = ftInst.render()
    assert.match(textOf(tree), /index\.js/)

    // Now resolve the initial watch as Linux non-recursive -> must immediately send follow-up watch with dirs: ['src']!
    resolveInitialWatch({ watchId: 'w-linux', root: '/repo', recursive: false })
    await tick()
    assert.equal(
      watchCalls.some(c => c.watchId === 'w-linux' && Array.isArray(c.dirs) && c.dirs.includes('src')),
      true,
      'folder expanded while initial Linux watch was in flight must be synced once watchId resolves',
    )

    // Verify pagehide unwatch uses document-relative `api/bot` and `credentials: 'same-origin'`.
    for (const fn of [...(winListeners.get('pagehide') ?? [])]) fn()
    assert.equal(fetchCalls.length, 1)
    assert.equal(fetchCalls[0][0], 'api/bot')
    assert.equal(fetchCalls[0][1].credentials, 'same-origin')
  } finally {
    ftInst.unmount()
    if (prevFetch === undefined) delete sandbox.fetch
    else sandbox.fetch = prevFetch
  }
})

test('WorkspaceTerminal does not steal focus when hidden or while user is typing in the chat composer', async () => {
  sandbox.__xterms.length = 0
  let openCalls = 0
  let listPayload = [{ id: 'term-bg', cwd: '/repo', title: 'repo', pty: true, start: 1, end: 0, parts: [], truncated: false, exited: false, exitCode: null }]
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'terminal-list') return listPayload
    if (endpoint === 'terminal-open') {
      openCalls += 1
      return { id: `term-opened-${openCalls}`, cwd: '/repo', title: 'repo', cols: 88, rows: 26, pty: true }
    }
    return {}
  }
  const team = createTeam()

  // 1. Hidden terminal pane (active: false) must never call xterm.focus(), even on SSE hello sync.
  const hiddenTerm = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat, active: false })
  try {
    hiddenTerm.render()
    await tick()
    hiddenTerm.render()
    assert.equal(openCalls, 0, 'real array terminal-list contract must not trigger terminal-open')
    assert.equal(sandbox.__xterms.length, 1)
    assert.equal(sandbox.__xterms[0].focused, 0, 'hidden terminal must not steal focus on mount')
    team.chat.emit('hello', {})
    await tick()
    hiddenTerm.render()
    assert.equal(sandbox.__xterms[0].focused, 0, 'hidden terminal must not steal focus on SSE hello reconnect')
  } finally {
    hiddenTerm.unmount()
  }

  // 2. Visible terminal pane must not yank focus away from an active chat composer textarea on async sync,
  //    and once an explicit focusNonce is consumed, later synced terminals must not steal focus either.
  sandbox.__xterms.length = 0
  const prevActive = sandbox.document.activeElement
  sandbox.document.activeElement = { closest: sel => (sel.includes('data-bt-composer-input') ? {} : null) }
  const visibleTerm = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat, active: true, focusNonce: 1 })
  try {
    visibleTerm.render()
    await tick()
    visibleTerm.render()
    assert.equal(sandbox.__xterms.length, 1)
    assert.equal(sandbox.__xterms[0].focused, 1, 'explicit focusNonce focuses the active terminal once')
    // Now SSE hello syncs a newly discovered terminal while user is back in composer: must NOT steal focus!
    listPayload = [
      ...listPayload,
      { id: 'term-bg-2', cwd: '/repo', title: 'repo', pty: true, start: 1, end: 0, parts: [], truncated: false, exited: false, exitCode: null },
    ]
    team.chat.emit('hello', {})
    await tick()
    visibleTerm.render()
    assert.equal(sandbox.__xterms.length, 2)
    assert.equal(sandbox.__xterms[1].focused, 0, 'consumed focusNonce must not let a later synced terminal steal composer focus')
  } finally {
    sandbox.document.activeElement = prevActive
    visibleTerm.unmount()
  }

  // 3. Clicking "New terminal" while an existing terminal is active must NOT refocus the old terminal
  //    while `terminal-open` is pending, and MUST focus the newly created terminal once it resolves
  //    (even when Chromium still reports the old hidden terminal's textarea as `document.activeElement`).
  sandbox.__xterms.length = 0
  let resolvePendingOpen
  const singleList = [{ id: 'term-old', cwd: '/repo-a', title: 'repo-a', pty: true, start: 1, end: 0, parts: [], truncated: false, exited: false, exitCode: null }]
  sandbox.__testCall = (endpoint) => {
    if (endpoint === 'terminal-list') return Promise.resolve(singleList)
    if (endpoint === 'terminal-open') return new Promise(resolve => { resolvePendingOpen = resolve })
    return Promise.resolve({})
  }
  const newTermInst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat, active: true })
  try {
    newTermInst.render()
    await tick()
    let tree = newTermInst.render()
    assert.equal(sandbox.__xterms.length, 1)
    const oldXterm = sandbox.__xterms[0]
    const initialOldFocus = oldXterm.focused
    // Model real Chromium: old terminal's xterm textarea remains document.activeElement until next frame.
    const prevActiveEl = sandbox.document.activeElement
    sandbox.document.activeElement = {
      tagName: 'TEXTAREA',
      closest: sel => (sel.includes('textarea') ? {} : null),
    }
    try {
      const plusBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'New terminal')[0]
      assert.ok(plusBtn)
      plusBtn.props.onClick()
      newTermInst.render()
      assert.equal(oldXterm.focused, initialOldFocus, 'old terminal must NOT be refocused while terminal-open is in flight')

      resolvePendingOpen({ id: 'term-new', cwd: '/repo-b', title: 'repo-b', cols: 88, rows: 26, pty: true })
      await tick()
      newTermInst.render()
      assert.equal(sandbox.__xterms.length, 2)
      assert.equal(oldXterm.focused, initialOldFocus, 'old terminal must still not receive focus when new terminal mounts')
      assert.equal(sandbox.__xterms[1].focused, 1, 'new terminal must receive explicit focus even while old xterm textarea is activeElement')
    } finally {
      sandbox.document.activeElement = prevActiveEl
    }
  } finally {
    newTermInst.unmount()
  }

  // 4. Consuming an external shortcut focusNonce notifies parent so unmounting/remounting
  //    a folded workspace panel never steals focus from an active composer.
  sandbox.__xterms.length = 0
  sandbox.__testCall = async (endpoint) => (endpoint === 'terminal-list' ? singleList : {})
  let parentFocusNonce = 1
  const onConsumeFocusNonce = (nonce) => {
    if (parentFocusNonce === nonce) parentFocusNonce = 0
  }
  const prevActive4 = sandbox.document.activeElement
  sandbox.document.activeElement = { closest: sel => (sel.includes('data-bt-composer-input') ? {} : null) }
  const firstMount = mount(WorkspaceTerminal, {
    sessionId: 'b1',
    feed: team.chat,
    active: true,
    focusNonce: parentFocusNonce,
    onConsumeFocusNonce,
  })
  try {
    firstMount.render()
    await tick()
    firstMount.render()
    assert.equal(sandbox.__xterms[0].focused, 1, 'initial Ctrl+` focuses active terminal')
    assert.equal(parentFocusNonce, 0, 'parent focusNonce is cleared once handled by visible terminal')
  } finally {
    firstMount.unmount()
  }
  // Panel folds away and later remounts while user is typing in chat composer.
  sandbox.__xterms.length = 0
  const remounted = mount(WorkspaceTerminal, {
    sessionId: 'b1',
    feed: team.chat,
    active: true,
    focusNonce: parentFocusNonce,
    onConsumeFocusNonce,
  })
  try {
    remounted.render()
    await tick()
    remounted.render()
    assert.equal(sandbox.__xterms.length, 1)
    assert.equal(sandbox.__xterms[0].focused, 0, 'remounted folded workspace panel must not steal composer focus')
  } finally {
    sandbox.document.activeElement = prevActive4
    remounted.unmount()
  }

  // 5. Consuming autoOpenNonce clears rightPanel.terminalNonce so unmounting and remounting
  //    WorkspaceTerminal does not spawn an extra PTY or steal composer focus; and an in-flight
  //    openNew({ focus: true }) that resolves while paneVisible=false does not leave a stale focus request.
  sandbox.__xterms.length = 0
  let autoOpenCalls = 0
  let resolveHiddenOpen
  sandbox.__testCall = (endpoint) => {
    if (endpoint === 'terminal-list') return Promise.resolve(singleList)
    if (endpoint === 'terminal-open') {
      autoOpenCalls += 1
      if (autoOpenCalls === 1) {
        return Promise.resolve({ id: 'term-auto-1', cwd: '/repo', title: 'repo', cols: 88, rows: 26, pty: true })
      }
      return new Promise(resolve => { resolveHiddenOpen = resolve })
    }
    return Promise.resolve({})
  }
  const team5 = createTeam()
  team5.actions.newTerminal()
  const uiProbe5 = mount(() => ({ type: 'probe', props: team5.hooks.useUi(s => s.rightPanel) }), {})
  const firstNonce = uiProbe5.render().props.terminalNonce
  assert.ok(firstNonce > 0)
  const prevActive5 = sandbox.document.activeElement
  sandbox.document.activeElement = { closest: sel => (sel.includes('data-bt-composer-input') ? {} : null) }
  const autoInst = mount(WorkspaceTerminal, {
    sessionId: 'b1',
    feed: team5.chat,
    active: true,
    autoOpenNonce: firstNonce,
    onConsumeAutoOpenNonce: nonce => team5.actions.consumeTerminalNonce(nonce),
  })
  try {
    autoInst.render()
    await tick()
    autoInst.render()
    assert.equal(autoOpenCalls, 1)
    assert.equal(uiProbe5.render().props.terminalNonce, 0, 'autoOpenNonce must be cleared once consumed')
  } finally {
    autoInst.unmount()
  }
  // Remount with the cleared terminalNonce while typing in composer -> no extra PTY, no focus steal!
  sandbox.__xterms.length = 0
  const remountAuto = mount(WorkspaceTerminal, {
    sessionId: 'b1',
    feed: team5.chat,
    active: true,
    autoOpenNonce: uiProbe5.render().props.terminalNonce,
    onConsumeAutoOpenNonce: nonce => team5.actions.consumeTerminalNonce(nonce),
  })
  try {
    remountAuto.render()
    await tick()
    remountAuto.render()
    assert.equal(autoOpenCalls, 1, 'remounting after consumed autoOpenNonce must not spawn a duplicate PTY')
    assert.equal(sandbox.__xterms.every(x => x.focused === 0), true, 'remounting after consumed autoOpenNonce must not steal composer focus')

    // Trigger New terminal, then hide the pane before terminal-open resolves; when shown again later
    // while composer is focused, it must not steal focus.
    const plusBtn = all(remountAuto.render(), n => n.type === 'button' && n.props?.['aria-label'] === 'New terminal')[0]
    plusBtn.props.onClick()
    remountAuto.render({
      sessionId: 'b1',
      feed: team5.chat,
      active: false,
      autoOpenNonce: 0,
      onConsumeAutoOpenNonce: nonce => team5.actions.consumeTerminalNonce(nonce),
    })
    resolveHiddenOpen({ id: 'term-hidden-2', cwd: '/repo', title: 'repo', cols: 88, rows: 26, pty: true })
    await tick()
    remountAuto.render({
      sessionId: 'b1',
      feed: team5.chat,
      active: false,
      autoOpenNonce: 0,
      onConsumeAutoOpenNonce: nonce => team5.actions.consumeTerminalNonce(nonce),
    })
    remountAuto.render({
      sessionId: 'b1',
      feed: team5.chat,
      active: true,
      autoOpenNonce: 0,
      onConsumeAutoOpenNonce: nonce => team5.actions.consumeTerminalNonce(nonce),
    })
    assert.equal(sandbox.__xterms.every(x => x.focused === 0), true, 'openNew resolving while pane is hidden must not steal composer focus when later shown')
  } finally {
    sandbox.document.activeElement = prevActive5
    remountAuto.unmount()
    uiProbe5.unmount()
  }
})

test('FileTree runs full-workspace batched search, supports cancellation, and surfaces incomplete notices', async () => {
  const calls = []
  let batch = 0
  let resolveSecondBatch
  sandbox.__testCall = (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'workspace-watch') return Promise.resolve({ watchId: 'w-search', root: '/repo', recursive: true })
    if (endpoint === 'workspace-unwatch') return Promise.resolve({ ok: true })
    if (endpoint === 'workspace-list') {
      return Promise.resolve({
        root: '/repo',
        rootName: 'repo',
        path: '',
        truncated: false,
        entries: [{ name: 'src', path: 'src', kind: 'dir', size: 0, ext: '' }],
      })
    }
    if (endpoint === 'workspace-search') {
      if (body.cancel === true) return Promise.resolve({ ok: true, cancelled: true })
      if (body.query === 'deep') {
        batch += 1
        return Promise.resolve({
          root: '/repo',
          searchId: 'srch-1',
          done: false,
          entries: [{ name: 'deep-a.js', path: 'src/unexpanded/deep-a.js', kind: 'file', size: 40, ext: '.js' }],
          incomplete: false,
          incompleteReasons: [],
        })
      }
      if (body.searchId === 'srch-1') {
        return new Promise((resolve) => { resolveSecondBatch = resolve })
      }
      if (body.query === 'perm') {
        return Promise.resolve({
          root: '/repo',
          searchId: null,
          done: true,
          entries: [{ name: 'ok.js', path: 'src/ok.js', kind: 'file', size: 12, ext: '.js' }],
          incomplete: true,
          incompleteReasons: ['permission'],
        })
      }
    }
    return Promise.resolve({})
  }

  const team = createTeam()
  const inst = mount(WorkspacePaneBody, {
    sessionId: 'b1',
    panel: { tabs: ['files'], tab: 'files' },
    team,
    visible: true,
  })
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    const input = all(tree, n => n.type === 'input' && n.props?.className === 'dsb-ft-search-input')[0]
    assert.ok(input)

    // Typing 'deep' triggers workspace-search (finds unexpanded nested file without expanding src).
    input.props.onChange({ target: { value: 'deep' } })
    inst.render()
    await tick()
    tree = inst.render()
    assert.equal(batch, 1)
    assert.match(textOf(tree), /deep-a\.js/, 'renders first streamed batch immediately')
    assert.match(textOf(tree), /src\/unexpanded/, 'shows parent path for search hit')
    const cancelBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-ft-search-cancel')[0]
    assert.ok(cancelBtn, 'shows Cancel button while multi-batch search is in progress')

    // Resolve second batch -> appends seamlessly and completes.
    resolveSecondBatch({
      root: '/repo',
      searchId: null,
      done: true,
      entries: [{ name: 'deep-b.js', path: 'src/unexpanded/deep-b.js', kind: 'file', size: 22, ext: '.js' }],
      incomplete: false,
      incompleteReasons: [],
    })
    await tick()
    tree = inst.render()
    assert.match(textOf(tree), /deep-a\.js/)
    assert.match(textOf(tree), /deep-b\.js/)
    assert.match(textOf(tree), /2 matches/)

    // Starting another multi-batch search and clicking Cancel keeps partial matches and shows incomplete notice.
    input.props.onChange({ target: { value: '' } })
    inst.render()
    input.props.onChange({ target: { value: 'deep' } })
    inst.render()
    await tick()
    tree = inst.render()
    const cancelBtn2 = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-ft-search-cancel')[0]
    assert.ok(cancelBtn2)
    cancelBtn2.props.onClick()
    tree = inst.render()
    assert.match(textOf(tree), /Search cancelled/, 'cancellation clearly flags partial results')
    assert.match(textOf(tree), /deep-a\.js/, 'partial matches stay visible after cancel')
    assert.equal(calls.some(([ep, b]) => ep === 'workspace-search' && b.cancel === true && b.searchId === 'srch-1'), true)

    // Permission-incomplete search surfaces explicit notice.
    input.props.onChange({ target: { value: 'perm' } })
    inst.render()
    await tick()
    tree = inst.render()
    assert.match(textOf(tree), /Some folders could not be read/)
  } finally {
    inst.unmount()
  }
})

test('FilePreview virtualizes large code files, toggles word wrap, zooms images and PDFs, and shows live update reload + auto-refresh switch', () => {
  // 1. Virtualized CodeLines: 5,000-line file renders only a bounded viewport slice, not all 5,000 rows.
  const win = computeCodeWindow({ lineCount: 5000, scrollTop: 0, viewportHeight: 570, lineHeight: 19, overscan: 20 })
  assert.equal(win.start, 0)
  assert.equal(win.end, 50)
  assert.equal(win.topPad, 0)
  assert.equal(win.bottomPad, 4950 * 19)

  const bigText = Array.from({ length: 5000 }, (_, i) => `const line_${i + 1} = ${i + 1}`).join('\n')
  let reloadClicks = 0
  let autoToggleClicks = 0
  const codeView = mount(FilePreview, {
    file: { kind: 'code', language: 'javascript', name: 'big.js', path: 'src/big.js', size: bigText.length, text: bigText },
    updated: true,
    onReload: () => { reloadClicks += 1 },
    autoRefresh: false,
    onToggleAutoRefresh: () => { autoToggleClicks += 1 },
  })
  try {
    let tree = codeView.render()
    const lineRows = all(tree, n => n.type === 'tr' && n.props?.['data-line'] !== undefined)
    assert.ok(lineRows.length > 0 && lineRows.length < 150, `virtualized 5000-line file must mount < 150 rows (got ${lineRows.length})`)
    assert.equal(lineRows[0].props['data-line'], 1)

    // Scrolling down shifts the virtual window to the scrolled range.
    const wrapDiv = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    assert.equal(wrapDiv.props['data-virtualized'], '')
    wrapDiv.props.onScroll({ currentTarget: { scrollTop: 19 * 2500 } })
    tree = codeView.render()
    const scrolledRows = all(tree, n => n.type === 'tr' && n.props?.['data-line'] !== undefined)
    assert.ok(scrolledRows[0].props['data-line'] > 2400 && scrolledRows[0].props['data-line'] < 2520, 'scroll updates rendered line window')

    // Word wrap toggle toggles data-wrap and aria-pressed.
    const wrapBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0]
    assert.ok(wrapBtn)
    assert.equal(wrapBtn.props['aria-pressed'], false)
    wrapBtn.props.onClick()
    tree = codeView.render()
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0].props['data-wrap'], '')

    // Live update banner & Auto-refresh switch.
    const reloadBtn = all(tree, n => n.type === 'button' && /Updated · Reload/.test(textOf(n)))[0]
    assert.ok(reloadBtn, 'shows Updated · Reload button when file changed')
    reloadBtn.props.onClick()
    assert.equal(reloadClicks, 1)

    tree = openPreviewMore(codeView, tree)
    const autoSwitch = all(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Auto-refresh')[0]
    assert.ok(autoSwitch, 'renders Auto-refresh switch inside More popover')
    assert.equal(autoSwitch.props['aria-checked'], false)
    autoSwitch.props.onClick()
    assert.equal(autoToggleClicks, 1)
  } finally {
    codeView.unmount()
  }

  // 2. Image zoom controls step cleanly from Fit -> 125% -> Fit.
  const imgView = mount(FilePreview, {
    file: { kind: 'image', name: 'logo.png', path: 'logo.png', size: 64, mime: 'image/png', base64: 'AP+AAQ==' },
  })
  try {
    imgView.render()
    let tree = imgView.render()
    assert.equal(all(tree, n => n.props?.['data-zoom'] === 'fit').length, 1)
    const zoomIn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Zoom in')[0]
    zoomIn.props.onClick()
    tree = imgView.render()
    assert.equal(all(tree, n => n.props?.['data-zoom'] === '125').length, 1)
    const resetBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Reset zoom')[0]
    resetBtn.props.onClick()
    tree = imgView.render()
    assert.equal(all(tree, n => n.props?.['data-zoom'] === 'fit').length, 1)
  } finally {
    imgView.unmount()
  }

  // 3. PDF zoom controls scale smoothly without remounting the iframe (preserves scroll/page) and support Fit-to-Width.
  const pdfView = mount(FilePreview, {
    file: { kind: 'pdf', name: 'doc.pdf', path: 'doc.pdf', size: 128, mime: 'application/pdf', base64: Buffer.from('%PDF-1.4').toString('base64') },
  })
  try {
    pdfView.render()
    let tree = pdfView.render()
    const initialIframe = all(tree, n => n.type === 'iframe')[0]
    assert.ok(initialIframe)
    const initialSrc = String(initialIframe.props.src)
    const initialKey = initialIframe.key
    const zoomIn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Zoom in')[0]
    zoomIn.props.onClick()
    tree = pdfView.render()
    const zoomedIframe = all(tree, n => n.type === 'iframe')[0]
    assert.equal(zoomedIframe.key, initialKey, 'PDF iframe key stays stable across zoom changes')
    assert.equal(String(zoomedIframe.props.src), initialSrc, 'PDF iframe src does not reload on zoom')
    assert.equal(all(tree, n => String(n.props?.className ?? '').includes('dsb-pv-pdf-stage') && n.props?.['data-zoom'] === '125').length, 1)
    const fitBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Reset zoom')[0]
    assert.ok(fitBtn)
    fitBtn.props.onClick()
    tree = pdfView.render()
    assert.equal(all(tree, n => String(n.props?.className ?? '').includes('dsb-pv-pdf-stage') && n.props?.['data-zoom'] === 'fit').length, 1)
    assert.match(textOf(all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Reset zoom')[0]), /Fit to width/)
  } finally {
    pdfView.unmount()
  }
})

test('Multi-preview tabs stay open side-by-side, follow workspace-changed live updates, and plugin tabs mount lazily and keep state across switches', async () => {
  let versionA = 1
  const readCalls = []
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-watch') return { watchId: 'w-pv', root: '/repo', recursive: true }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    if (endpoint === 'workspace-read') {
      readCalls.push(body.path)
      if (body.path === 'src/index.js') {
        return { kind: 'code', language: 'javascript', name: 'index.js', path: body.path, size: 32, text: `// a-v${versionA}` }
      }
      return { kind: 'code', language: 'javascript', name: 'index.js', path: body.path, size: 32, text: '// b-v1' }
    }
    return {}
  }

  const team = createTeam()
  team.actions.openSession('b1')
  team.actions.openFile({ path: 'src/index.js', root: '/repo' })
  team.actions.openFile({ path: 'test/index.js', root: '/repo' })

  const uiProbe = mount(() => ({ type: 'probe', props: team.hooks.useUi(s => s.rightPanel) }), {})
  const reg = createSlotRegistry()
  let pluginMounts = 0
  let pluginUnmounts = 0
  function StatefulPlugin() {
    const [count, setCount] = react.useState(0)
    react.useEffect(() => {
      pluginMounts += 1
      return () => { pluginUnmounts += 1 }
    }, [])
    return react.createElement('button', { type: 'button', className: 'plugin-counter', onClick: () => setCount(c => c + 1) }, `count:${count}`)
  }
  reg.register({ name: RIGHT_PANE_TAB_SLOT, id: 'stateful', meta: { label: 'Stateful' } }, StatefulPlugin)

  try {
    let rp = uiProbe.render().props
    const tabs = buildWorkspaceTabs(rp, reg.list(RIGHT_PANE_TAB_SLOT))
    assert.equal(tabs.length, 2, 'opening two files keeps both preview tabs open without overwriting')
    assert.deepEqual(plain(tabs.map(t => t.label)), ['src/index.js', 'test/index.js'], 'colliding basenames are disambiguated')
    assert.equal(tabs.some(t => t.id === 'plugin:stateful'), false, 'unopened plugin tab is not pinned in tab strip')

    const body = mount(WorkspacePaneBody, { sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
    try {
      body.render()
      await tick()
      let tree = body.render()
      assert.equal(pluginMounts, 0, 'unopened plugin tab is never mounted')
      assert.match(textOf(tree), /\/\/ a-v1/)
      assert.match(textOf(tree), /\/\/ b-v1/)

      // Switch to src/index.js tab, emit workspace-changed -> shows Updated · Reload when auto-refresh is off.
      const tabA = rp.tabs[0]
      team.actions.setRightPanelTab(tabA)
      rp = uiProbe.render().props
      body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      await tick()
      versionA = 2
      team.chat.emit('workspace-changed', { root: '/repo', paths: ['src/index.js'] })
      tree = body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      const reloadBtn = all(tree, n => n.type === 'button' && /Updated · Reload/.test(textOf(n)))[0]
      assert.ok(reloadBtn, 'matching workspace-changed marks preview updated')

      // Clicking reload fetches v2 cleanly.
      reloadBtn.props.onClick()
      await tick()
      tree = body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      assert.match(textOf(tree), /\/\/ a-v2/)

      // Turning on Auto-refresh via More popover reloads automatically on the next workspace-changed without needing manual click.
      tree = openPreviewMore(body, tree, { sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      const autoSwitch = all(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Auto-refresh')[0]
      autoSwitch.props.onClick()
      body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      versionA = 3
      team.chat.emit('workspace-changed', { root: '/repo', paths: ['src/index.js'] })
      await tick()
      tree = body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      assert.match(textOf(tree), /\/\/ a-v3/, 'auto-refresh reloads file silently on workspace-changed')

      // Open plugin tab -> mounts once, retains state across switching away and back, unmounts on close.
      team.actions.setRightPanelTab('plugin:stateful')
      rp = uiProbe.render().props
      tree = body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      assert.equal(pluginMounts, 1)
      const counterBtn = all(tree, n => n.type === 'button' && n.props?.className === 'plugin-counter')[0]
      counterBtn.props.onClick()
      tree = body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      assert.match(textOf(tree), /count:1/)

      // Switch back to preview tab -> plugin tab stays mounted (hidden), does not unmount.
      team.actions.setRightPanelTab(tabA)
      rp = uiProbe.render().props
      tree = body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      const hiddenPluginPane = all(tree, n => n.props?.['data-plugin-tab'] === 'plugin:stateful')
      assert.equal(hiddenPluginPane.length, 1, 'switching away keeps plugin pane mounted in DOM')
      assert.equal(hiddenPluginPane[0].props.hidden, true, 'inactive plugin pane is hidden')
      assert.equal(pluginUnmounts, 0, 'switching away from plugin tab must not unmount it')

      // Switch back to plugin tab -> state `count:1` is preserved.
      team.actions.setRightPanelTab('plugin:stateful')
      rp = uiProbe.render().props
      tree = body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      assert.match(textOf(tree), /count:1/, 'plugin tab state survives switching away and back')
      assert.equal(pluginMounts, 1)

      // Closing plugin tab removes it from rendered panes.
      team.actions.closeWorkspaceTab('plugin:stateful')
      rp = uiProbe.render().props
      tree = body.render({ sessionId: 'b1', panel: rp, team, registry: reg, visible: true })
      assert.equal(all(tree, n => n.props?.['data-plugin-tab'] === 'plugin:stateful').length, 0, 'closing plugin tab unmounts its pane')
    } finally {
      body.unmount()
    }
  } finally {
    uiProbe.unmount()
  }
})

test('CodeLines jumps once to targetLine, renders scrolled rows without blanking, and never jumps back on scroll, resize, or wrap toggle', () => {
  sandbox.localStorage.removeItem('dsb.preview.wrap')
  const lineCount = 2400
  const longText = Array.from({ length: lineCount }, (_, i) => `export const row_${i + 1} = ${i + 1}`).join('\n')
  const file = { kind: 'code', language: 'javascript', name: 'long.js', path: 'src/long.js', size: longText.length, text: longText }

  const prevObsCount = resizeObservers.length
  const view = mount(FilePreview, { file, line: 1000 })
  try {
    // Initial render already includes line 1000 via initial scrollTop computation (no render-time override).
    let tree = view.render()
    const renderedLines = (node) => all(node, n => n.type === 'tr' && n.props?.['data-line'] !== undefined).map(n => n.props['data-line'])
    let nums = renderedLines(tree)
    assert.ok(nums.includes(1000), `initial render must include targetLine 1000 (got ${nums[0]}..${nums.at(-1)})`)

    // Second render after mount effects still centers around line 1000.
    tree = view.render()
    nums = renderedLines(tree)
    assert.ok(nums.includes(1000), `post-effect render must include targetLine 1000 (got ${nums[0]}..${nums.at(-1)})`)

    const obs = resizeObservers.slice(prevObsCount).at(-1)
    assert.ok(obs && obs.targets[0], 'CodeLines observes its scroll wrapper')
    const scrollEl = obs.targets[0]

    // Scroll far down to line 1800 -> renders lines around 1800 (no blank screen, no snap-back to 1000).
    let wrapDiv = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    scrollEl.scrollTop = 19 * 1800
    wrapDiv.props.onScroll({ currentTarget: { scrollTop: 19 * 1800, scrollHeight: 19 * lineCount, clientHeight: 600 } })
    tree = view.render()
    nums = renderedLines(tree)
    assert.ok(nums.includes(1800), `scrolling to line 1800 must render around 1800 (got ${nums[0]}..${nums.at(-1)})`)
    assert.equal(nums.includes(1000), false, 'scrolling away from targetLine must not force targetLine back into DOM')

    // Trigger panel resize (ResizeObserver) while scrolled to line 1800 -> must NOT jump back to 1000.
    scrollEl.clientHeight = 420
    scrollEl.clientWidth = 360
    obs.cb()
    tree = view.render()
    nums = renderedLines(tree)
    assert.equal(scrollEl.scrollTop, 19 * 1800, 'panel resize must not overwrite DOM scrollTop')
    assert.ok(nums.includes(1800), `panel resize must keep scroll around line 1800 (got ${nums[0]}..${nums.at(-1)})`)
    assert.equal(nums.includes(1000), false, 'panel resize must not jump back to targetLine 1000')

    // Toggle word wrap while scrolled to line 1800 -> must NOT jump back to 1000.
    const wrapBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0]
    assert.ok(wrapBtn)
    wrapBtn.props.onClick()
    tree = view.render()
    tree = view.render()
    nums = renderedLines(tree)
    assert.equal(scrollEl.scrollTop, 19 * 1800, 'enabling word wrap must not overwrite DOM scrollTop')
    assert.ok(nums.includes(1800), `enabling word wrap must keep scroll around line 1800 (got ${nums[0]}..${nums.at(-1)})`)
    assert.equal(nums.includes(1000), false, 'enabling word wrap must not jump back to targetLine 1000')
    // Toggle word wrap back off and verify we still did not snap back to 1000.
    all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0].props.onClick()
    tree = view.render()
    tree = view.render()
    nums = renderedLines(tree)
    assert.equal(scrollEl.scrollTop, 19 * 1800, 'disabling word wrap must not overwrite DOM scrollTop')
    assert.ok(nums.includes(1800), `disabling word wrap must keep scroll around line 1800 (got ${nums[0]}..${nums.at(-1)})`)

    // Scroll far up to line 10 -> renders lines around 10, then small scroll to 0 reaches top cleanly.
    wrapDiv = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    wrapDiv.props.onScroll({ currentTarget: { scrollTop: 19 * 10, scrollHeight: 19 * lineCount, clientHeight: 420 } })
    tree = view.render()
    nums = renderedLines(tree)
    assert.ok(nums.includes(10), `scrolling up to line 10 must render around line 10 (got ${nums[0]}..${nums.at(-1)})`)
    assert.equal(nums.includes(1000), false, 'scrolling up must not snap back to targetLine 1000')

    wrapDiv = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    wrapDiv.props.onScroll({ currentTarget: { scrollTop: 8, scrollHeight: 19 * lineCount, clientHeight: 420 } })
    tree = view.render()
    wrapDiv = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    wrapDiv.props.onScroll({ currentTarget: { scrollTop: 0, scrollHeight: 19 * lineCount, clientHeight: 420 } })
    tree = view.render()
    nums = renderedLines(tree)
    assert.equal(nums[0], 1, 'scrolling smoothly to scrollTop 0 must update and include line 1')

    // Explicit jump to a NEW targetLine (500) jumps once, and scrolling away works again.
    view.render({ file, line: 500 })
    tree = view.render({ file, line: 500 })
    nums = renderedLines(tree)
    assert.ok(nums.includes(500), `changing targetLine to 500 must jump to line 500 (got ${nums[0]}..${nums.at(-1)})`)
    wrapDiv = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    wrapDiv.props.onScroll({ currentTarget: { scrollTop: 19 * 2100, scrollHeight: 19 * lineCount, clientHeight: 420 } })
    tree = view.render({ file, line: 500 })
    nums = renderedLines(tree)
    assert.ok(nums.includes(2100), `scrolling after new jump must render line 2100 (got ${nums[0]}..${nums.at(-1)})`)
  } finally {
    view.unmount()
    sandbox.localStorage.removeItem('dsb.preview.wrap')
  }
})

test('Chat file previews show workspace boundary errors without Retry and can retry other failures', async () => {
  const outsidePath = '/outside/chat-link.js'
  const insidePath = '/repo/chat-link.js'
  let insideReads = 0
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint !== 'workspace-read') return {}
    if (body.path === outsidePath) {
      throw Object.assign(new Error('Path is outside the active workspace'), { code: 'bot/refused' })
    }
    assert.equal(body.path, insidePath)
    if (++insideReads === 1) {
      throw Object.assign(new Error('Host is shutting down'), { code: 'bot/refused' })
    }
    return { kind: 'code', name: 'chat-link.js', path: 'chat-link.js', text: '// retry succeeded' }
  }

  const team = createTeam()
  team.actions.openSession('b1')
  const uiProbe = mount(() => ({ type: 'probe', props: team.hooks.useUi(s => s.rightPanel) }), {})
  const renderPreview = async (path, check) => {
    team.actions.openFile({ path, sessionId: 'b1' })
    const panel = uiProbe.render().props
    const body = mount(WorkspacePaneBody, { sessionId: 'b1', panel, team, visible: true })
    try {
      body.render()
      await tick()
      await check(body)
    } finally {
      body.unmount()
    }
  }
  const findRetry = tree => all(tree, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  try {
    await renderPreview(outsidePath, body => {
      const tree = body.render()
      assert.match(textOf(tree), /Path is outside the active workspace/)
      assert.equal(findRetry(tree), undefined)
      team.actions.closeWorkspaceTab(body.props.panel.tab)
    })
    await renderPreview(insidePath, async body => {
      const tree = body.render()
      assert.match(textOf(tree), /Host is shutting down/)
      const retry = findRetry(tree)
      assert.ok(retry)
      retry.props.onClick()
      await tick()
      assert.match(textOf(body.render()), /\/\/ retry succeeded/)
    })
  } finally {
    uiProbe.unmount()
  }
})

test('Absolute chat file links use canonical workspace-relative paths for workspace-watch dirs and live update matching', async () => {
  sandbox.localStorage.removeItem('dsb.preview.autoRefresh')
  let version = 1
  const watchCalls = []
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-watch') {
      watchCalls.push(body)
      return { watchId: `w-abs-${watchCalls.length}`, root: '/repo', recursive: false }
    }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    if (endpoint === 'workspace-read') {
      // Mirrors real Host `workspace-read`: resolves `/repo/src/nested/chat-link.js` to canonical relative `src/nested/chat-link.js`.
      assert.equal(body.path, '/repo/src/nested/chat-link.js')
      return {
        kind: 'code',
        language: 'javascript',
        name: 'chat-link.js',
        path: 'src/nested/chat-link.js',
        size: 32,
        text: `// chat-link-v${version}`,
      }
    }
    return {}
  }

  const team = createTeam()
  team.actions.openSession('b1')
  // Chat link passes an absolute path with no `root`.
  team.actions.openFile({ path: '/repo/src/nested/chat-link.js', sessionId: 'b1' })

  const uiProbe = mount(() => ({ type: 'probe', props: team.hooks.useUi(s => s.rightPanel) }), {})
  try {
    const rp = uiProbe.render().props
    const body = mount(WorkspacePaneBody, { sessionId: 'b1', panel: rp, team, visible: true })
    try {
      body.render()
      await tick()
      let tree = body.render()
      assert.match(textOf(tree), /\/\/ chat-link-v1/)
      await tick()

      // Watch registration must never pass the bogus stripped absolute path (`repo/src/nested`),
      // and must register the canonical parent directory `src/nested` once workspace-read resolves.
      assert.equal(
        watchCalls.some(call => Array.isArray(call.dirs) && call.dirs.some(dir => dir.startsWith('repo/'))),
        false,
        'workspace-watch must not strip leading slash from absolute paths into invalid relative dirs',
      )
      assert.equal(
        watchCalls.some(call => Array.isArray(call.dirs) && call.dirs.includes('src/nested')),
        true,
        'workspace-watch must register canonical parent directory returned by workspace-read',
      )

      // Host emits workspace-changed with canonical workspace-relative path -> shows Updated · Reload banner.
      version = 2
      team.chat.emit('workspace-changed', { root: '/repo', paths: ['src/nested/chat-link.js'] })
      tree = body.render()
      const reloadBtn = all(tree, n => n.type === 'button' && /Updated · Reload/.test(textOf(n)))[0]
      assert.ok(reloadBtn, 'absolute chat link preview must show Updated · Reload on matching workspace-changed')

      // Enable Auto-refresh via More popover -> next workspace-changed automatically reloads v3.
      tree = openPreviewMore(body, tree)
      const autoSwitch = all(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Auto-refresh')[0]
      autoSwitch.props.onClick()
      body.render()
      version = 3
      team.chat.emit('workspace-changed', { root: '/repo', paths: ['src/nested/chat-link.js'] })
      await tick()
      tree = body.render()
      assert.match(textOf(tree), /\/\/ chat-link-v3/, 'absolute chat link preview auto-refreshes cleanly on workspace-changed')
    } finally {
      body.unmount()
    }
  } finally {
    uiProbe.unmount()
    sandbox.localStorage.removeItem('dsb.preview.autoRefresh')
  }
})

test('Active preview renews workspace-watch and detects edits on unresumed hello reconnect, search-mode context menu opens folder in tree, Refresh re-runs search, and team.openFile deduplicates tabs with lineNonce re-jumps', async () => {
  sandbox.localStorage.removeItem('dsb.preview.autoRefresh')
  // 1. Unresumed `hello` reconnect re-registers preview watch and detects edits made during disconnect.
  let version = 1
  const watchCalls = []
  let searchCalls = 0
  const revealedFolders = []
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-watch') {
      watchCalls.push(body)
      return { watchId: `w-hello-${watchCalls.length}`, root: '/repo', recursive: true }
    }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    if (endpoint === 'workspace-read') {
      return {
        kind: 'code',
        language: 'javascript',
        name: 'app.js',
        path: 'src/app.js',
        root: '/repo',
        size: 10 + version,
        text: `// version-${version}\n`,
      }
    }
    if (endpoint === 'workspace-list') {
      return { root: '/repo', rootName: 'repo', path: body?.path ?? '', entries: [{ name: 'src', path: 'src', kind: 'dir' }], truncated: false }
    }
    if (endpoint === 'workspace-search') {
      searchCalls += 1
      return {
        root: '/repo',
        searchId: null,
        done: true,
        entries: [
          { name: 'nested', path: 'src/nested', kind: 'dir', size: 0, mtimeMs: 1, ext: '' },
          { name: `hit-${searchCalls}.js`, path: `src/nested/hit-${searchCalls}.js`, kind: 'file', size: 12, mtimeMs: 1, ext: '.js' },
        ],
        incomplete: false,
        incompleteReasons: [],
      }
    }
    return {}
  }

  const team = createTeam()
  team.actions.openSession('b1')
  const origReveal = team.actions.revealFolder
  team.actions.revealFolder = (arg) => {
    revealedFolders.push(arg)
    return origReveal(arg)
  }

  // Open from FileTree (relative + root), then open same file from chat link (absolute + sessionId) -> single deduplicated tab!
  team.actions.openFile({ path: 'src/app.js', root: '/repo' })
  team.actions.openFile({ path: '/repo/src/app.js', sessionId: 'b1', line: 2 })
  const uiProbe = mount(() => ({ type: 'probe', props: team.hooks.useUi(s => s.rightPanel) }), {})
  try {
    let rp = uiProbe.render().props
    const previewTabs = rp.tabs.filter(id => id.startsWith('preview:'))
    assert.equal(previewTabs.length, 1, 'opening same file via FileTree relative+root and chat absolute path must deduplicate into one tab')
    const tabId = previewTabs[0]
    const firstNonce = rp.previews[tabId].lineNonce
    assert.equal(firstNonce, 1)

    // Re-clicking the same file:line increments lineNonce so CodeLines jumps back.
    team.actions.openFile({ path: '/repo/src/app.js', sessionId: 'b1', line: 2 })
    rp = uiProbe.render().props
    assert.equal(rp.previews[tabId].lineNonce, 2, 're-clicking the same file:line must increment lineNonce')

    const body = mount(WorkspacePaneBody, { sessionId: 'b1', panel: rp, team, visible: true })
    try {
      body.render()
      await tick()
      let tree = body.render()
      assert.match(textOf(tree), /\/\/ version-1/)
      const watchesBeforeHello = watchCalls.length
      assert.ok(watchesBeforeHello >= 1)

      // Host restarts (unresumed hello) while file changed on disk to version 2 -> watch re-registered & Updated · Reload appears!
      version = 2
      team.chat.emit('hello', { resumed: false })
      await tick()
      await tick()
      tree = body.render()
      assert.ok(watchCalls.length > watchesBeforeHello, 'unresumed hello must re-register preview workspace-watch')
      assert.ok(all(tree, n => n.type === 'button' && /Updated · Reload/.test(textOf(n))).length === 1, 'unresumed hello must detect file change during disconnect')

      // Enable Auto-refresh via More popover and simulate another unresumed hello with version 3 -> reloads automatically!
      tree = openPreviewMore(body, tree)
      const autoSwitch = all(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Auto-refresh')[0]
      autoSwitch.props.onClick()
      body.render()
      version = 3
      team.chat.emit('hello', { resumed: false })
      await tick()
      await tick()
      tree = body.render()
      assert.match(textOf(tree), /\/\/ version-3/, 'unresumed hello with Auto-refresh enabled must reload active preview')

      // Switch to Files tab -> search -> verify Refresh re-runs search and folder context menu triggers openSearchDir.
      team.actions.openFiles()
      rp = uiProbe.render().props
      tree = body.render({ sessionId: 'b1', panel: rp, team, visible: true })
      await tick()
      tree = body.render({ sessionId: 'b1', panel: rp, team, visible: true })
      const searchInput = all(tree, n => n.type === 'input' && n.props?.className === 'dsb-ft-search-input')[0]
      assert.ok(searchInput)
      searchInput.props.onChange({ target: { value: 'hit' } })
      body.render({ sessionId: 'b1', panel: rp, team, visible: true })
      await tick()
      tree = body.render({ sessionId: 'b1', panel: rp, team, visible: true })
      assert.equal(searchCalls, 1)
      assert.match(textOf(tree), /hit-1\.js/)

      // Clicking header Refresh while in search mode must re-run the active search query!
      const refreshBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Refresh')[0]
      assert.ok(refreshBtn)
      refreshBtn.props.onClick()
      body.render({ sessionId: 'b1', panel: rp, team, visible: true })
      await tick()
      tree = body.render({ sessionId: 'b1', panel: rp, team, visible: true })
      assert.equal(searchCalls, 2, 'header Refresh in search mode must re-run active search')
      assert.match(textOf(tree), /hit-2\.js/)

      // Right-clicking a folder hit in search mode exposes Open wired to openSearchDir (revealFolder), not Expand/Collapse.
      const dirHit = all(tree, n => n.type === 'button' && n.props?.['data-path'] === 'src/nested')[0]
      assert.ok(dirHit)
      dirHit.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 60, currentTarget: {} })
      tree = body.render({ sessionId: 'b1', panel: rp, team, visible: true })
      const openDirItem = all(tree, n => n.type === 'button' && n.props?.['data-ft-action'] === 'open-in-tree')[0]
      assert.ok(openDirItem, 'search-mode folder context menu must render open-in-tree action')
      assert.equal(all(tree, n => n.type === 'button' && n.props?.['data-ft-action'] === 'toggle').length, 0, 'search-mode folder menu must not show no-op Expand/Collapse')
      openDirItem.props.onClick()
      assert.ok(revealedFolders.some(item => item?.path === 'src/nested'), 'open-in-tree must call openSearchDir -> revealFolder')
    } finally {
      body.unmount()
    }
  } finally {
    uiProbe.unmount()
    sandbox.localStorage.removeItem('dsb.preview.autoRefresh')
  }

  // 2. Re-jumping to the SAME line via incremented lineNonce scrolls back to targetLine after scrolling away.
  const lineCount = 2400
  const bigFile = {
    kind: 'code',
    language: 'javascript',
    name: 'rejump.js',
    path: 'src/rejump.js',
    size: lineCount * 20,
    text: Array.from({ length: lineCount }, (_, i) => `const v${i + 1} = ${i + 1}`).join('\n'),
  }
  const scrollEl = { scrollTop: 0, clientHeight: 380, clientWidth: 640 }
  const view = mount(FilePreview, { file: bigFile, line: 1000, lineNonce: 1 })
  try {
    let tree = view.render({ file: bigFile, line: 1000, lineNonce: 1 })
    const wrapDiv = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    if (wrapDiv.props?.ref && typeof wrapDiv.props.ref === 'object') wrapDiv.props.ref.current = scrollEl
    tree = view.render({ file: bigFile, line: 1000, lineNonce: 1 })
    // Scroll away to line 100.
    scrollEl.scrollTop = 19 * 100
    all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0].props.onScroll({
      currentTarget: { scrollTop: 19 * 100, scrollHeight: 19 * lineCount, clientHeight: 380 },
    })
    tree = view.render({ file: bigFile, line: 1000, lineNonce: 1 })
    assert.equal(all(tree, n => n.type === 'tr' && n.props?.['data-line'] === 1000).length, 0)
    // Increment lineNonce with the same line 1000 -> jumps right back to line 1000!
    view.render({ file: bigFile, line: 1000, lineNonce: 2 })
    tree = view.render({ file: bigFile, line: 1000, lineNonce: 2 })
    assert.equal(all(tree, n => n.type === 'tr' && n.props?.['data-line'] === 1000).length, 1, 'incremented lineNonce must re-jump to the same targetLine')
  } finally {
    view.unmount()
  }
})

test('computeCodeWindow clamps scrollTop past maxScroll, and CodeLines preserves first visible line without blanking across word-wrap toggles and file shrinks', () => {
  // 1. Direct computeCodeWindow clamping in fixed-height (unwrapped) and offsets (wrapped) modes.
  const unwrappedPastEof = computeCodeWindow({ lineCount: 1000, scrollTop: 170285, viewportHeight: 500, lineHeight: 19, overscan: 24 })
  assert.ok(unwrappedPastEof.start <= unwrappedPastEof.end, 'unwrapped start must be <= end')
  assert.ok(unwrappedPastEof.end > unwrappedPastEof.start, 'unwrapped window past EOF must stay non-empty')
  assert.equal(unwrappedPastEof.end, 1000, 'unwrapped window past EOF must clamp to final lines')
  assert.ok(unwrappedPastEof.topPad < unwrappedPastEof.totalHeight, 'topPad must not exceed totalHeight')

  const offsets = new Float64Array(1001)
  for (let i = 0; i <= 1000; i += 1) offsets[i] = i * 190
  const wrappedPastEof = computeCodeWindow({ lineCount: 1000, scrollTop: 500000, viewportHeight: 500, lineHeight: 19, overscan: 24, offsets })
  assert.ok(wrappedPastEof.start <= wrappedPastEof.end, 'wrapped start must be <= end')
  assert.ok(wrappedPastEof.end > wrappedPastEof.start, 'wrapped window past EOF must stay non-empty')
  assert.equal(wrappedPastEof.end, 1000, 'wrapped window past EOF must clamp to final lines')

  // 2. 1,000 lines x 400 chars: enable Word Wrap, scroll deep (~100,000px), toggle Word Wrap OFF ->
  //    ZERO blank frames on first render, first visible line preserved, toggle back ON preserves same line!
  const longText = Array.from({ length: 1000 }, (_, i) => `L${String(i + 1).padStart(4, '0')} ${'x'.repeat(394)}`).join('\n')
  const wideFile = { kind: 'code', language: 'text', name: 'wide.txt', path: 'wide.txt', size: longText.length, text: longText }
  sandbox.localStorage.removeItem('dsb.preview.wrap')
  const view = mount(FilePreview, { file: wideFile })
  try {
    let tree = view.render({ file: wideFile })
    const wrapDiv = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    const scrollEl = wrapDiv.props.ref.current
    assert.ok(scrollEl, 'CodeLines attaches wrapRef to scroll container')
    tree = view.render({ file: wideFile })

    // Turn Word Wrap ON.
    const wrapBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0]
    assert.ok(wrapBtn)
    wrapBtn.props.onClick()
    tree = view.render({ file: wideFile })

    // Scroll deep into wrapped file (~100,000 px, far beyond unwrapped totalHeight of 19,000 px).
    const deepScroll = 100_000
    scrollEl.scrollTop = deepScroll
    all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0].props.onScroll({
      currentTarget: { scrollTop: deepScroll, scrollHeight: 361_000, clientHeight: scrollEl.clientHeight },
    })
    tree = view.render({ file: wideFile })
    const wrappedLines = all(tree, n => n.type === 'tr' && Number.isInteger(n.props?.['data-line'])).map(n => n.props['data-line'])
    assert.ok(wrappedLines.length > 0, 'wrapped deep scroll renders rows')

    const charsPerLine = Math.max(20, Math.floor((scrollEl.clientWidth - 72) / 7.4))
    const rowsPerLine = Math.ceil(400 / charsPerLine)
    const expectedLineIdx = Math.floor(deepScroll / (rowsPerLine * 19))
    const expectedLineNum = expectedLineIdx + 1
    assert.ok(wrappedLines.includes(expectedLineNum), `anchored line ${expectedLineNum} is mounted before wrap-off`)

    // Toggle Word Wrap OFF -> MUST be non-empty on the VERY FIRST render and anchored to expectedLineNum!
    all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0].props.onClick()
    tree = view.render({ file: wideFile })
    const afterOffRows = all(tree, n => n.type === 'tr' && Number.isInteger(n.props?.['data-line'])).map(n => n.props['data-line'])
    assert.ok(afterOffRows.length > 0, 'turning Word Wrap OFF must never produce a blank frame')
    assert.ok(afterOffRows.includes(expectedLineNum), `turning Word Wrap OFF must keep anchored line ${expectedLineNum} visible`)
    assert.equal(scrollEl.scrollTop, expectedLineIdx * 19, 'scrollTop must remap to anchored line top in unwrapped coordinates')

    // Toggle Word Wrap back ON -> MUST keep the EXACT same anchored line!
    all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0].props.onClick()
    tree = view.render({ file: wideFile })
    const afterOnRows = all(tree, n => n.type === 'tr' && Number.isInteger(n.props?.['data-line'])).map(n => n.props['data-line'])
    assert.ok(afterOnRows.length > 0, 'turning Word Wrap back ON must stay non-empty')
    assert.ok(afterOnRows.includes(expectedLineNum), `round-trip wrap ON/OFF/ON must keep anchored line ${expectedLineNum} visible`)
    assert.equal(scrollEl.scrollTop, expectedLineIdx * rowsPerLine * 19, 'scrollTop must remap back to anchored line top in wrapped coordinates')

    // 3. Live reload shrinks file from 1,000 lines to 300 lines while scrolled deep -> non-empty & clamped!
    const shrunkText = Array.from({ length: 300 }, (_, i) => `S${i + 1} short`).join('\n')
    const shrunkFile = { ...wideFile, size: shrunkText.length, text: shrunkText }
    tree = view.render({ file: shrunkFile })
    const shrunkRows = all(tree, n => n.type === 'tr' && Number.isInteger(n.props?.['data-line'])).map(n => n.props['data-line'])
    assert.ok(shrunkRows.length > 0, 'shrunk live-reloaded file must never render blank')
    assert.ok(shrunkRows.includes(300), 'shrunk file clamps to bottom lines')
  } finally {
    view.unmount()
    sandbox.localStorage.removeItem('dsb.preview.wrap')
  }
})

test('CodeLines has zero anchor drift across 20 wrap toggles + width resize under realistic DOM height mismatch, never resets to line 1 after a big jump, and does not fight active scrolling during resize', async () => {
  const longText = Array.from({ length: 1000 }, (_, i) => `L${String(i + 1).padStart(4, '0')} ${'x'.repeat(394)}`).join('\n')
  const wideFile = { kind: 'code', language: 'text', name: 'drift.txt', path: 'drift.txt', size: longText.length, text: longText }
  sandbox.localStorage.removeItem('dsb.preview.wrap')

  // Helper that simulates realistic Chromium DOM geometry where wrapped lines render at 152px
  // (8 visual rows) even when CodeLines' model estimates 171px (9 visual rows) — reproducing the
  // exact ~12% mismatch that caused cumulative drift across repeated toggles.
  let latestTree = null
  let currentWrapped = false
  const realRowH = (w) => (currentWrapped ? (w <= 360 ? 190 : 152) : 19)
  const makeDomMock = (scrollEl) => {
    scrollEl.clientWidth = 440
    scrollEl.clientHeight = 500
    scrollEl.getBoundingClientRect = () => ({ top: 100, bottom: 100 + scrollEl.clientHeight, height: scrollEl.clientHeight, width: scrollEl.clientWidth })
    const buildRows = () => {
      if (!latestTree) return []
      const topSpacer = all(latestTree, n => n.type === 'tr' && n.props?.className === 'dsb-pv-spacer' && n.props?.key === 'pad-top')[0]
      const topPadPx = topSpacer ? Number.parseFloat(topSpacer.props.children?.[0]?.props?.style?.height || '0') : 0
      const lineNodes = all(latestTree, n => n.type === 'tr' && Number.isInteger(n.props?.['data-line']))
      const rh = realRowH(scrollEl.clientWidth)
      let y = topPadPx
      return lineNodes.map((n) => {
        const lineNum = n.props['data-line']
        const rowTopDoc = y
        const rowBottomDoc = y + rh
        y += rh
        return {
          getAttribute: (attr) => (attr === 'data-line' ? String(lineNum) : null),
          getBoundingClientRect: () => ({
            top: 100 + rowTopDoc - scrollEl.scrollTop,
            bottom: 100 + rowBottomDoc - scrollEl.scrollTop,
            height: rh,
          }),
        }
      })
    }
    scrollEl.querySelectorAll = (sel) => (sel === 'tr[data-line]' ? buildRows() : [])
    scrollEl.querySelector = (sel) => {
      const m = /^tr\[data-line="(\d+)"\]$/.exec(sel)
      if (!m) return null
      return buildRows().find(r => r.getAttribute('data-line') === m[1]) ?? null
    }
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => {
        if (!latestTree) return 19_000
        const spacers = all(latestTree, n => n.type === 'tr' && n.props?.className === 'dsb-pv-spacer')
        const linesCount = all(latestTree, n => n.type === 'tr' && Number.isInteger(n.props?.['data-line'])).length
        const padSum = spacers.reduce((s, sp) => s + Number.parseFloat(sp.props.children?.[0]?.props?.style?.height || '0'), 0)
        return padSum + linesCount * realRowH(scrollEl.clientWidth)
      },
    })
  }
  const firstVisibleDomLineInMock = (scrollEl) => {
    for (const r of scrollEl.querySelectorAll('tr[data-line]')) {
      const rect = r.getBoundingClientRect()
      if (rect.bottom > 101 && rect.top < 100 + scrollEl.clientHeight) {
        return { line: Number(r.getAttribute('data-line')), subOffset: Math.max(0, Math.round(100 - rect.top)) }
      }
    }
    return null
  }

  const prevObsCount = resizeObservers.length
  const view = mount(FilePreview, { file: wideFile })
  view.onCommit = (tree) => { latestTree = tree }
  try {
    latestTree = view.render({ file: wideFile })
    const wrapDiv = all(latestTree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0]
    const scrollEl = wrapDiv.props.ref.current
    makeDomMock(scrollEl)
    const obs = resizeObservers[prevObsCount]
    obs?.cb?.()
    latestTree = view.render({ file: wideFile })

    // Turn wrap ON and scroll to line 699 with 7px sub-line offset.
    all(latestTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0].props.onClick()
    currentWrapped = true
    latestTree = view.render({ file: wideFile })
    // Settle scroll cleanly onto line 699 with 7px sub-line offset (2 passes settle topPad in mock DOM).
    scrollEl.scrollTop = 119_358
    all(latestTree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0].props.onScroll({ currentTarget: scrollEl })
    latestTree = view.render({ file: wideFile })
    for (let pass = 0; pass < 2; pass += 1) {
      const row699 = scrollEl.querySelector('tr[data-line="699"]')
      assert.ok(row699, 'line 699 mounted for setup')
      scrollEl.scrollTop += (row699.getBoundingClientRect().top - 100) + 7
      all(latestTree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0].props.onScroll({ currentTarget: scrollEl })
      latestTree = view.render({ file: wideFile })
    }
    const initialVis = firstVisibleDomLineInMock(scrollEl)
    assert.deepEqual(initialVis, { line: 699, subOffset: 7 }, 'starting at line 699 +7px sub-line offset')

    // 1. Toggle Word Wrap 20 times in a row -> MUST stay locked at line 699 (+7px), 0 drift!
    for (let i = 0; i < 20; i += 1) {
      all(latestTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0].props.onClick()
      currentWrapped = !currentWrapped
      latestTree = view.render({ file: wideFile })
      latestTree = view.render({ file: wideFile })
      const vis = firstVisibleDomLineInMock(scrollEl)
      assert.equal(vis?.line, 699, `toggle #${i + 1} (${currentWrapped ? 'wrap ON' : 'wrap OFF'}) must stay on line 699 (got ${vis?.line})`)
      assert.equal(vis?.subOffset, 7, `toggle #${i + 1} must preserve 7px sub-line offset (got ${vis?.subOffset})`)
    }

    // 2a. Panel width resize 440px -> 360px while wrapped (after quiet window) -> MUST stay on line 699 (+7px), 0 drift!
    assert.equal(currentWrapped, true)
    await new Promise(r => setTimeout(r, 270))
    scrollEl.clientWidth = 360
    obs?.cb?.()
    latestTree = view.render({ file: wideFile })
    latestTree = view.render({ file: wideFile })
    const afterResize = firstVisibleDomLineInMock(scrollEl)
    assert.equal(afterResize?.line, 699, `width resize 440->360 after quiet window must stay on line 699 (got ${afterResize?.line})`)
    assert.equal(afterResize?.subOffset, 7, `width resize 440->360 must preserve 7px sub-line offset (got ${afterResize?.subOffset})`)

    // 2b. Width resize DURING active user scroll -> MUST NOT overwrite scrollTop!
    all(latestTree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0].props.onWheel?.()
    const scrollDuringUserDrag = scrollEl.scrollTop
    scrollEl.clientWidth = 400
    obs?.cb?.()
    latestTree = view.render({ file: wideFile })
    assert.equal(scrollEl.scrollTop, scrollDuringUserDrag, 'width resize during active user scroll must not overwrite scrollTop')

    // 3. Big jump from top (scrollTop = 0) straight to 0.7 depth (outside overscan) + IMMEDIATE wrap toggle ->
    //    MUST NOT reset to line 1 / scrollTop = 0!
    scrollEl.scrollTop = 0
    all(latestTree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0].props.onScroll({ currentTarget: scrollEl })
    latestTree = view.render({ file: wideFile })
    assert.equal(firstVisibleDomLineInMock(scrollEl)?.line, 1)

    // Jump straight to 120,000px in one shot (rows in DOM are still [1..30], NONE intersect viewport!)
    // and toggle wrap OFF immediately BEFORE React re-renders for 120,000px!
    scrollEl.scrollTop = 120_000
    all(latestTree, n => n.type === 'div' && n.props?.className === 'dsb-pv-code-wrap')[0].props.onScroll({ currentTarget: scrollEl })
    all(latestTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Wrap lines')[0].props.onClick()
    currentWrapped = false
    latestTree = view.render({ file: wideFile })
    latestTree = view.render({ file: wideFile })
    const afterJumpToggle = firstVisibleDomLineInMock(scrollEl)
    assert.ok(afterJumpToggle && afterJumpToggle.line > 500, `big jump + immediate wrap toggle must land deep (>500), not reset to line 1 (got ${afterJumpToggle?.line})`)
    assert.ok(scrollEl.scrollTop > 9000, `scrollTop must stay deep after big jump + wrap toggle (got ${scrollEl.scrollTop})`)
  } finally {
    view.unmount()
    sandbox.localStorage.removeItem('dsb.preview.wrap')
  }
})

test('WorkspaceTerminal prunes stale tabs on host restart, computes initial size from container, clears server scrollback, follows appearance fontSize, renames tabs, and picks shells', async () => {
  // 1. Container-based initial size calculation (no hardcoded 96x28).
  const small = estimateTerminalDimensions({ clientWidth: 480, clientHeight: 320 }, 13)
  assert.notEqual(small.cols, 96)
  assert.notEqual(small.rows, 28)
  assert.ok(small.cols >= 50 && small.cols <= 70, `expected cols from 480px container, got ${small.cols}`)
  assert.ok(small.rows >= 12 && small.rows <= 20, `expected rows from 320px container, got ${small.rows}`)
  const wide = estimateTerminalDimensions({ clientWidth: 1000, clientHeight: 600 }, 13)
  assert.ok(wide.cols > small.cols && wide.rows > small.rows)

  // 2. Font size follows appearance CSS variables instead of hardcoded 12.5.
  const prevCreateEl = sandbox.document.createElement
  const prevGetComputedStyle = sandbox.getComputedStyle
  const cssVars = new Map([
    ['--bt-mono', '"JetBrains Mono", monospace'],
    ['--bt-content-fs', '18px'],
  ])
  sandbox.document.body.appendChild = () => {}
  sandbox.document.createElement = () => ({ style: {}, remove() {} })
  sandbox.getComputedStyle = (el) => {
    if (el === sandbox.document.body) {
      return { getPropertyValue: prop => cssVars.get(prop) ?? '' }
    }
    return { color: '#ffffff' }
  }
  try {
    const themed = readXtermTheme()
    assert.equal(themed.fontSize, 16.5, 'content fontSize 18px scales terminal fontSize proportionally')
    cssVars.set('--bt-code-font-size', '15px')
    assert.equal(readXtermTheme().fontSize, 15, 'explicit code fontSize overrides scaled content fontSize')
    cssVars.set('--bt-terminal-font-size', '16px')
    assert.equal(readXtermTheme().fontSize, 16, 'explicit terminal fontSize takes top priority')
    cssVars.delete('--bt-terminal-font-size')
    cssVars.delete('--bt-code-font-size')
    cssVars.delete('--bt-content-fs')
    cssVars.set('--bt-fs', '1.25')
    assert.equal(readXtermTheme().fontSize, 16.5, '--bt-fs scale fallback adjusts default terminal fontSize')
  } finally {
    sandbox.document.createElement = prevCreateEl
    sandbox.getComputedStyle = prevGetComputedStyle
  }

  // 3. Full component flow: initial computed cols/rows, shell picker, inline rename, server clear, and restart pruning.
  const calls = []
  let listAnswer = [
    { id: 't-old-1', cwd: '/repo', title: 'repo', customTitle: false, pty: true, start: 1, end: 1, parts: [{ seq: 1, text: 'before-clear\n' }], truncated: false, exited: false, exitCode: null },
    { id: 't-old-2', cwd: '/repo', title: 'repo', customTitle: false, pty: true, start: 1, end: 0, parts: [], truncated: false, exited: false, exitCode: null },
  ]
  sandbox.__xterms.length = 0
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'terminal-list') return listAnswer
    if (endpoint === 'terminal-shells') {
      return {
        defaultId: '/bin/zsh',
        shells: [
          { id: '/bin/zsh', name: 'zsh', path: '/bin/zsh', isDefault: true },
          { id: '/bin/bash', name: 'bash', path: '/bin/bash', isDefault: false },
        ],
      }
    }
    if (endpoint === 'terminal-clear') return { ok: true, id: body.id, start: 2, end: 1 }
    if (endpoint === 'terminal-rename') return { ok: true, id: body.id, title: body.title, customTitle: true }
    if (endpoint === 'terminal-open') {
      return { id: 't-bash', cwd: '/repo', title: 'repo', customTitle: false, shell: 'bash', cols: body.cols, rows: body.rows, pty: true }
    }
    return true
  }

  const team = createTeam()
  const inst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    inst.render()
    await tick()
    await tick()
    let tree = inst.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-term-tab').length, 2)
    assert.equal(sandbox.__xterms[0].options.fontSize, 13, 'terminal initializes with dynamic default fontSize (not hardcoded 12.5)')

    // Clear calls terminal-clear on host so scrollback does not return on reconnect.
    const clearBtn = all(tree, n => n.type === 'button' && /Clear/.test(textOf(n)))[0]
    clearBtn.props.onClick()
    await tick()
    assert.equal(calls.some(([ep, b]) => ep === 'terminal-clear' && b.id === 't-old-1'), true)

    // Double-click tab label -> inline edit input -> Enter commits terminal-rename and shows custom title without #idx.
    const tabBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-term-tab-btn')[0]
    tabBtn.props.onDoubleClick()
    tree = inst.render()
    const editInput = all(tree, n => n.type === 'input' && n.props?.className === 'dsb-term-tab-edit')[0]
    assert.ok(editInput, 'double-clicking terminal tab opens inline rename input')
    editInput.props.onChange({ target: { value: 'Build Watch' } })
    editInput.props.onKeyDown({ key: 'Enter', preventDefault() {}, currentTarget: { value: 'Build Watch' } })
    await tick()
    tree = inst.render()
    assert.equal(calls.some(([ep, b]) => ep === 'terminal-rename' && b.id === 't-old-1' && b.title === 'Build Watch'), true)
    assert.match(textOf(tree), /Build Watch/)
    assert.doesNotMatch(textOf(tree), /Build Watch #1/)

    // Shell picker opens dropdown with available shells and launches chosen shell with container-computed dimensions.
    const shellBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-term-shell-btn'))[0]
    assert.ok(shellBtn, 'shell dropdown button renders when shells are discovered')
    shellBtn.props.onClick()
    tree = inst.render()
    const bashItem = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && /bash/.test(textOf(n)))[0]
    assert.ok(bashItem, 'shell dropdown lists discovered shells')
    bashItem.props.onClick()
    await tick()
    tree = inst.render()
    const openCall = calls.find(([ep]) => ep === 'terminal-open')
    assert.ok(openCall, 'clicking shell menu item calls terminal-open')
    assert.equal(openCall[1].shell, '/bin/bash')
    assert.notEqual(openCall[1].cols, 96, 'terminal-open uses container-computed cols instead of hardcoded 96')
    assert.notEqual(openCall[1].rows, 28, 'terminal-open uses container-computed rows instead of hardcoded 28')
    assert.equal(all(tree, n => n.props?.className === 'dsb-term-tab').length, 3)

    // Engine restart: host emits `hello` and `terminal-list` now returns only `t-restarted` -> all 3 old tabs are pruned and disposed!
    listAnswer = [
      { id: 't-restarted', cwd: '/repo', title: 'fresh', customTitle: false, pty: true, start: 1, end: 0, parts: [], truncated: false, exited: false, exitCode: null },
    ]
    team.chat.emit('hello', {})
    await tick()
    await tick()
    tree = inst.render()
    const tabsAfterRestart = all(tree, n => n.props?.className === 'dsb-term-tab')
    assert.equal(tabsAfterRestart.length, 1, 'tabs missing from host after restart must be pruned')
    assert.match(textOf(tabsAfterRestart[0]), /fresh #1/)
    assert.equal(sandbox.__xterms[0].disposed, true, 'pruned xterm instance is disposed')
    assert.equal(sandbox.__xterms[1].disposed, true, 'pruned xterm instance is disposed')
    assert.equal(sandbox.__xterms[2].disposed, true, 'pruned xterm instance is disposed')
  } finally {
    inst.unmount()
  }
})

test('WorkspaceTerminal preserves post-clear output across close/reopen, never jumps cursor across gaps, and clamps shell menu in short viewports', async () => {
  // 1. Sequence: initial output -> Clear -> new output -> close & reopen -> new output displays completely,
  //    cleared old output does NOT return, and no false truncation marker appears.
  const listPositionsSeen = []
  let serverClearedAt = 0
  let serverParts = [
    { seq: 1, text: 'secret-old-1\n' },
    { seq: 2, text: 'secret-old-2\n' },
  ]
  let serverEnd = 2
  let serverStart = 1

  sandbox.__xterms.length = 0
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'terminal-list') {
      listPositionsSeen.push(body?.positions ?? null)
      const after = body?.positions?.['term-clr'] ?? 0
      const effectiveAfter = Math.max(after, serverClearedAt)
      const truncated = effectiveAfter + 1 < serverStart
      const from = Math.max(effectiveAfter, serverStart - 1)
      const parts = serverParts.filter(p => p.seq > from)
      return [{
        id: 'term-clr',
        cwd: '/repo',
        title: 'repo',
        customTitle: false,
        pty: true,
        start: serverStart,
        end: serverEnd,
        clearedAt: serverClearedAt,
        truncated,
        parts,
        exited: false,
        exitCode: null,
      }]
    }
    if (endpoint === 'terminal-clear') {
      serverParts = []
      serverClearedAt = serverEnd
      serverStart = serverEnd + 1
      return { ok: true, id: body.id, start: serverStart, end: serverEnd, clearedAt: serverClearedAt }
    }
    if (endpoint === 'terminal-shells') {
      return {
        defaultId: '/bin/zsh',
        shells: [
          { id: '/bin/zsh', name: 'zsh', path: '/bin/zsh', isDefault: true },
          { id: '/bin/bash', name: 'bash', path: '/bin/bash', isDefault: false },
          { id: '/usr/local/bin/fish', name: 'fish', path: '/usr/local/bin/fish', isDefault: false },
          { id: '/bin/sh', name: 'sh', path: '/bin/sh', isDefault: false },
        ],
      }
    }
    return true
  }

  const team = createTeam()
  const firstMount = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    firstMount.render()
    await tick()
    await tick()
    const tree = firstMount.render()
    assert.equal(sandbox.__xterms.length, 1)
    assert.equal(sandbox.__xterms[0].written.join(''), 'secret-old-1\nsecret-old-2\n')

    // Click Clear -> server scrollback cleared at seq 2.
    const clearBtn = all(tree, n => n.type === 'button' && /Clear/.test(textOf(n)))[0]
    clearBtn.props.onClick()
    await tick()
    assert.equal(serverClearedAt, 2)
  } finally {
    firstMount.unmount()
  }

  // New output arrives while terminal panel is closed (seq 3 and seq 4).
  serverParts = [
    { seq: 3, text: 'fresh-after-clear-1\n' },
    { seq: 4, text: 'fresh-after-clear-2\n' },
  ]
  serverStart = 3
  serverEnd = 4

  // Reopen terminal panel (fresh WorkspaceTerminal mount -> positionsRef starts at 0).
  sandbox.__xterms.length = 0
  const reopened = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    reopened.render()
    await tick()
    await tick()
    reopened.render()
    assert.equal(sandbox.__xterms.length, 1)
    const reopenedOutput = sandbox.__xterms[0].written.join('')
    assert.equal(reopenedOutput, 'fresh-after-clear-1\nfresh-after-clear-2\n', 'new post-clear output must display completely on reopen')
    assert.doesNotMatch(reopenedOutput, /secret-old/, 'cleared old output must not come back')
    assert.doesNotMatch(reopenedOutput, /Earlier output was trimmed/, 'clear-then-reopen must not show a false truncation marker')

    // Subsequent live output (seq 5) continues seamlessly without gap or extra sync.
    team.chat.emit('terminal', { id: 'term-clr', chunk: 'live-5\n', start: 5, end: 5, parts: [{ seq: 5, text: 'live-5\n' }] })
    assert.equal(sandbox.__xterms[0].written.join(''), 'fresh-after-clear-1\nfresh-after-clear-2\nlive-5\n')
  } finally {
    reopened.unmount()
  }

  // 2. Gap without clear: if noteParts hits a non-contiguous gap (part.seq > held + 1, truncated: false),
  //    positionsRef must NOT jump to item.end, so the follow-up sync recovers every missing part.
  const gapRequests = []
  let gapListCount = 0
  sandbox.__xterms.length = 0
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'terminal-list') {
      gapListCount += 1
      gapRequests.push(body?.positions ?? null)
      if (gapListCount === 1) {
        return [{
          id: 'term-gap',
          cwd: '/repo',
          title: 'repo',
          customTitle: false,
          pty: true,
          start: 1,
          end: 4,
          clearedAt: 0,
          truncated: false,
          parts: [{ seq: 3, text: 'part-3\n' }, { seq: 4, text: 'part-4\n' }],
          exited: false,
          exitCode: null,
        }]
      }
      return [{
        id: 'term-gap',
        cwd: '/repo',
        title: 'repo',
        customTitle: false,
        pty: true,
        start: 1,
        end: 4,
        clearedAt: 0,
        truncated: false,
        parts: [
          { seq: 1, text: 'part-1\n' },
          { seq: 2, text: 'part-2\n' },
          { seq: 3, text: 'part-3\n' },
          { seq: 4, text: 'part-4\n' },
        ],
        exited: false,
        exitCode: null,
      }]
    }
    if (endpoint === 'terminal-shells') return { defaultId: '', shells: [] }
    return true
  }

  const gapInst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    gapInst.render()
    await tick()
    await tick()
    await tick()
    gapInst.render()
    assert.ok(gapRequests.length >= 2, 'non-contiguous gap triggers follow-up catch-up sync')
    assert.equal(gapRequests[1]?.['term-gap'] ?? 0, 0, 'positionsRef must NOT jump to item.end across an undisplayed gap')
    assert.equal(sandbox.__xterms[0].written.join(''), 'part-1\npart-2\npart-3\npart-4\n', 'follow-up sync displays all missing parts in order')
  } finally {
    gapInst.unmount()
  }

  // 3. Shell picker menu clamps inside a short viewport (portal + fixed positioning + maxHeight) and closes on Escape.
  const prevInnerHeight = sandbox.window.innerHeight
  sandbox.window.innerHeight = 200
  sandbox.__xterms.length = 0
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'terminal-list') {
      return [{ id: 'term-menu', cwd: '/repo', title: 'repo', pty: true, start: 1, end: 0, clearedAt: 0, parts: [], truncated: false, exited: false, exitCode: null }]
    }
    if (endpoint === 'terminal-shells') {
      return {
        defaultId: '/bin/zsh',
        shells: [
          { id: '/bin/zsh', name: 'zsh', path: '/bin/zsh', isDefault: true },
          { id: '/bin/bash', name: 'bash', path: '/bin/bash', isDefault: false },
          { id: '/usr/local/bin/fish', name: 'fish', path: '/usr/local/bin/fish', isDefault: false },
          { id: '/bin/sh', name: 'sh', path: '/bin/sh', isDefault: false },
        ],
      }
    }
    return true
  }

  const menuInst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    menuInst.render()
    await tick()
    await tick()
    let tree = menuInst.render()
    const shellBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-term-shell-btn'))[0]
    assert.ok(shellBtn)
    shellBtn.props.ref.current.getBoundingClientRect = () => ({ left: 1220, right: 1244, top: 84, bottom: 112, width: 24, height: 28 })
    shellBtn.props.onClick()
    tree = menuInst.render()
    // Re-render once more after layout effect updates measured placement.
    tree = menuInst.render()
    const menuNode = all(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('dsb-term-shell-menu'))[0]
    assert.ok(menuNode, 'shell picker menu renders')
    const { top, left, maxHeight } = menuNode.props.style
    assert.ok(Number.isFinite(top) && top >= 8, `menu top stays inside viewport, got ${top}`)
    assert.ok(Number.isFinite(left) && left >= 8 && left <= sandbox.window.innerWidth - 8, `menu left stays inside viewport, got ${left}`)
    assert.ok(Number.isFinite(maxHeight) && top + maxHeight <= sandbox.window.innerHeight - 8 + 1, `menu bottom (${top + maxHeight}) must not clip past short viewport (${sandbox.window.innerHeight})`)

    const escEvt = { key: 'Escape', isComposing: false, keyCode: 27, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
    for (const fn of [...(docCaptureListeners.get('keydown') ?? [])]) fn(escEvt)
    for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(escEvt)
    tree = menuInst.render()
    assert.equal(all(tree, n => n.props?.role === 'menu' && n.props?.['data-leaving'] === undefined).length, 0, 'Escape dismisses shell picker menu')
  } finally {
    sandbox.window.innerHeight = prevInnerHeight
    menuInst.unmount()
  }
})

test('WorkspaceTerminal prunes stale tabs cleanly without setState side effects, resets editingId, guards IME rename, closes shell menu on rename, and deduplicates Enter+blur rename RPCs', async () => {
  const team = createTeam()
  const renameCalls = []
  let serverTerms = [
    { id: 'term-prune-1', cwd: '/repo', title: 'repo', customTitle: false, pty: true, start: 1, end: 0, clearedAt: 0, parts: [], truncated: false, exited: false, exitCode: null },
    { id: 'term-keep-2', cwd: '/repo', title: 'other', customTitle: false, pty: true, start: 1, end: 0, clearedAt: 0, parts: [], truncated: false, exited: false, exitCode: null },
  ]
  sandbox.__xterms.length = 0
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'terminal-list') return serverTerms
    if (endpoint === 'terminal-shells') {
      return {
        defaultId: '/bin/zsh',
        shells: [
          { id: '/bin/zsh', name: 'zsh', path: '/bin/zsh', isDefault: true },
          { id: '/bin/bash', name: 'bash', path: '/bin/bash', isDefault: false },
        ],
      }
    }
    if (endpoint === 'terminal-rename') {
      renameCalls.push(body)
      return { id: body.id, title: body.title, customTitle: true }
    }
    return true
  }

  const inst = mount(WorkspaceTerminal, { sessionId: 'b1', feed: team.chat })
  try {
    inst.render()
    await tick()
    await tick()
    let tree = inst.render()
    assert.equal(sandbox.__xterms.length, 2)

    // 1. Open shell menu, then double-click tab to start rename -> shell menu closes.
    const shellBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-term-shell-btn'))[0]
    shellBtn.props.ref.current.getBoundingClientRect = () => ({ left: 400, right: 424, top: 84, bottom: 112, width: 24, height: 28 })
    shellBtn.props.onClick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.role === 'menu' && n.props?.['data-leaving'] === undefined).length, 1)

    const firstTabBtn = all(tree, n => n.type === 'button' && n.props?.role === 'tab')[0]
    firstTabBtn.props.onDoubleClick()
    tree = inst.render()
    assert.equal(all(tree, n => n.props?.role === 'menu' && n.props?.['data-leaving'] === undefined).length, 0, 'startRename must close shell picker menu')

    // 2. IME composition Enter (isComposing: true) and Chromium keyCode 229 must NOT commit or cancel rename.
    let editInput = all(tree, n => n.type === 'input' && n.props?.className === 'dsb-term-tab-edit')[0]
    assert.ok(editInput)
    editInput.props.onChange({ target: { value: '开发服务器' } })
    tree = inst.render()
    editInput = all(tree, n => n.type === 'input' && n.props?.className === 'dsb-term-tab-edit')[0]

    let prevented = false
    editInput.props.onKeyDown({ key: 'Enter', isComposing: true, keyCode: 13, currentTarget: { value: '开发服务器' }, preventDefault() { prevented = true } })
    editInput.props.onKeyDown({ key: 'Enter', isComposing: false, keyCode: 229, currentTarget: { value: '开发服务器' }, preventDefault() { prevented = true } })
    editInput.props.onKeyDown({ key: 'Escape', isComposing: true, keyCode: 27, currentTarget: { value: '开发服务器' }, preventDefault() { prevented = true } })
    tree = inst.render()
    assert.equal(prevented, false, 'IME keystrokes must not be intercepted')
    assert.equal(renameCalls.length, 0, 'IME Enter must not commit terminal-rename')
    assert.equal(all(tree, n => n.type === 'input' && n.props?.className === 'dsb-term-tab-edit').length, 1, 'rename input stays open during IME composition')

    // 3. Real Enter commits once, and immediate onBlur does NOT fire a duplicate terminal-rename.
    editInput = all(tree, n => n.type === 'input' && n.props?.className === 'dsb-term-tab-edit')[0]
    editInput.props.onKeyDown({ key: 'Enter', isComposing: false, keyCode: 13, currentTarget: { value: '开发服务器' }, preventDefault() {} })
    editInput.props.onBlur({ target: { value: '开发服务器' } })
    await tick()
    tree = inst.render()
    assert.equal(renameCalls.length, 1, 'Enter followed by onBlur must send terminal-rename only once')
    assert.equal(renameCalls[0].title, '开发服务器')

    // 4. Start rename on tab 1, then host restarts and drops tab 1 -> pruning disposes xterm AND clears editingId.
    all(tree, n => n.type === 'button' && n.props?.role === 'tab')[0].props.onDoubleClick()
    tree = inst.render()
    assert.equal(all(tree, n => n.type === 'input' && n.props?.className === 'dsb-term-tab-edit').length, 1)

    const prunedXterm = sandbox.__xterms[0]
    serverTerms = [serverTerms[1]]
    team.chat.emit('hello', { resumed: false })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(prunedXterm.disposed, true, 'pruned stale terminal xterm writer must be disposed synchronously outside setState')
    assert.equal(all(tree, n => n.type === 'input' && n.props?.className === 'dsb-term-tab-edit').length, 0, 'pruning a tab being renamed must clear editingId')
    assert.equal(all(tree, n => n.type === 'button' && n.props?.role === 'tab').length, 1)
  } finally {
    inst.unmount()
  }
})

test('FileTree Open-in-App & drag-out, ImagePreview copy/save, Excel hints, and categorized Office error messages work cleanly', async () => {
  const dragged = []
  const openedApps = []
  const copiedImgs = []
  const savedImgs = []
  const prevBridge = sandbox.window.dsBotApp
  sandbox.window.dsBotApp = {
    openInApp: {
      list: async () => ({
        apps: [
          { id: 'cursor', name: 'Cursor', category: 'editor' },
          { id: 'ghostty', name: 'Ghostty', category: 'terminal' },
        ],
        defaultId: 'cursor',
      }),
      open: async (appId, targetPath, dirPath) => {
        openedApps.push({ appId, targetPath, dirPath })
        return { ok: true, defaultId: appId }
      },
    },
    startDrag: (filePath) => { dragged.push(filePath) },
    copyImage: async (b64, mime) => { copiedImgs.push({ b64, mime }); return { ok: true } },
    saveImage: async (b64, name) => { savedImgs.push({ b64, name }); return { ok: true, path: `/tmp/${name}` } },
  }

  try {
    // 1. FileTree Open-in-App split button remembers chosen app and drag-out calls startDrag.
    sandbox.__testCall = async (endpoint) => {
      if (endpoint === 'workspace-list') {
        return {
          root: '/repo', rootName: 'repo', path: '', truncated: false,
          entries: [{ name: 'notes.md', path: 'notes.md', kind: 'file', size: 12, ext: '.md' }],
        }
      }
      if (endpoint === 'workspace-watch') return { watchId: 'w1', root: '/repo', recursive: true }
      return {}
    }
    const team = createTeam()
    const treeInst = mount(RightPanel, { sessionId: 'b1', panel: { tab: 'files' }, team })
    try {
      treeInst.render()
      await tick()
      treeInst.render()
      await tick()
      let tree = treeInst.render()
      // Primary Open-in-App button opens workspace root in remembered default (Cursor).
      const openBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-openapp-btn'))[0]
      assert.ok(openBtn, 'Open in app button renders when dsBotApp.openInApp bridge exists')
      openBtn.props.onClick()
      await tick()
      assert.deepEqual(plain(openedApps[0]), { appId: 'cursor', targetPath: { sessionId: 'b1', path: '', dirPath: '', expectedRoot: '/repo' } })

      // Dropdown switches default to Ghostty and launches it.
      const caretBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-openapp-caret'))[0]
      caretBtn.props.onClick()
      tree = treeInst.render()
      const ghosttyItem = all(tree, n => n.type === 'button' && n.props?.['data-app-id'] === 'ghostty')[0]
      assert.ok(ghosttyItem)
      ghosttyItem.props.onClick()
      await tick()
      assert.deepEqual(plain(openedApps[1]), { appId: 'ghostty', targetPath: { sessionId: 'b1', path: '', dirPath: '', expectedRoot: '/repo' } })

      // Dragging file row triggers native Electron webContents.startDrag with structured session/path target.
      const fileRow = all(tree, n => n.type === 'button' && n.props?.['data-path'] === 'notes.md')[0]
      assert.equal(fileRow.props.draggable, true)
      let dragPrevented = false
      fileRow.props.onDragStart({ preventDefault() { dragPrevented = true } })
      assert.equal(dragPrevented, true)
      assert.deepEqual(plain(dragged), [{ sessionId: 'b1', path: 'notes.md', expectedRoot: '/repo' }])
    } finally {
      treeInst.unmount()
    }

    // 2. ImagePreview Copy image and More -> Download call dsBotApp bridge.
    const imgInst = mount(FilePreview, {
      file: { kind: 'image', name: 'chart.png', path: 'assets/chart.png', size: 16, mime: 'image/png', base64: 'iVBORw0KGgo=' },
    })
    try {
      let tree = imgInst.render()
      const copyBtn = all(tree, n => n.type === 'button' && /Copy image/.test(textOf(n)))[0]
      assert.ok(copyBtn)
      copyBtn.props.onClick()
      tree = openPreviewMore(imgInst, tree)
      const downloadBtn = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && /Download/.test(textOf(n)))[0]
      assert.ok(downloadBtn, 'Download item renders in More popover for images')
      downloadBtn.props.onClick()
      await tick()
      assert.equal(copiedImgs.length, 1)
      assert.equal(copiedImgs[0].b64, 'iVBORw0KGgo=')
      assert.equal(savedImgs.length, 1)
      assert.equal(savedImgs[0].name, 'chart.png')
    } finally {
      imgInst.unmount()
    }

    // 3. SpreadsheetPreview displays formula and unsupported-element hints.
    const xlsxInst = mount(FilePreview, {
      file: {
        kind: 'spreadsheet',
        ext: '.xlsx',
        name: 'budget.xlsx',
        path: 'budget.xlsx',
        size: 1024,
        totalSheets: 1,
        truncatedSheets: false,
        truncatedText: false,
        hints: { hasFormulas: true, formulaCount: 2, unsupported: ['charts', 'conditionalFormatting'] },
        sheets: [{
          name: 'Q1',
          state: 'visible',
          rows: [[{ v: '20', f: '=SUM(A1:A2)', num: true }]],
          rowCount: 1,
          colCount: 1,
          totalRows: 1,
          totalCols: 1,
          truncatedRows: false,
          truncatedCols: false,
          truncatedText: false,
          truncatedBySize: false,
          merges: [],
          formulaCount: 2,
          unsupported: ['conditionalFormatting'],
        }],
      },
    })
    try {
      const text = textOf(xlsxInst.render())
      assert.match(text, /Formulas show cached values only/)
      assert.match(text, /Charts/)
      assert.match(text, /Conditional formatting/)
    } finally {
      xlsxInst.unmount()
    }

    // 4. Categorized Office conversion failure copy (timeout, busy, encrypted, missing-font).
    const cases = [
      ['timeout', /timed out/i],
      ['busy', /busy with another document/i],
      ['encrypted', /password-protected or encrypted/i],
      ['missing-font', /missing system fonts/i],
    ]
    for (const [reason, pattern] of cases) {
      const offInst = mount(FilePreview, {
        file: { kind: 'office-unavailable', ext: '.docx', name: 'doc.docx', path: 'doc.docx', size: 100, reason },
      })
      try {
        assert.match(textOf(offInst.render()), pattern)
      } finally {
        offInst.unmount()
      }
    }
  } finally {
    sandbox.window.dsBotApp = prevBridge
  }
})

test('OpenInAppMenu uses portal clamping and ESCAPE_PRIORITY.MENU, context menu has no 6-app cap, and ImagePreview supports Web Clipboard fallback + SVG/error feedback', async () => {
  const prevBridge = sandbox.window.dsBotApp
  const prevClipboard = sandbox.navigator.clipboard
  const prevClipboardItem = sandbox.ClipboardItem
  const prevInnerHeight = sandbox.window.innerHeight
  const apps8 = Array.from({ length: 8 }, (_, i) => ({
    id: `app-${i + 1}`,
    name: `Editor ${i + 1}`,
    category: i < 6 ? 'editor' : 'terminal',
  }))
  sandbox.window.dsBotApp = {
    openInApp: {
      list: async () => ({ apps: apps8, defaultId: 'app-1' }),
      open: async (appId) => ({ ok: true, defaultId: appId }),
    },
    startDrag: () => {},
    copyImage: async () => ({ ok: false, error: 'unsupported-image' }),
    saveImage: async () => ({ ok: true }),
  }
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'workspace-list') {
      return {
        root: '/repo', rootName: 'repo', path: '', truncated: false,
        entries: [{ name: 'a.txt', path: 'a.txt', kind: 'file', size: 4, ext: '.txt' }],
      }
    }
    if (endpoint === 'workspace-watch') return { watchId: 'w-oia', root: '/repo', recursive: true }
    return {}
  }

  try {
    sandbox.window.innerHeight = 220
    const team = createTeam()
    const treeInst = mount(RightPanel, { sessionId: 'b1', panel: { tab: 'files' }, team })
    try {
      treeInst.render()
      await tick()
      treeInst.render()
      await tick()
      let tree = treeInst.render()

      // 1. OpenInAppMenu renders via portal, clamps inside short viewport, and Escape closes ONLY the menu (stopImmediatePropagation / higher priority).
      const caretBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-openapp-caret'))[0]
      assert.ok(caretBtn)
      caretBtn.props.ref.current.getBoundingClientRect = () => ({ left: 1180, right: 1204, top: 70, bottom: 98, width: 24, height: 28 })
      caretBtn.props.onClick()
      tree = treeInst.render()
      tree = treeInst.render()
      const menuNode = all(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('dsb-ft-openapp-menu'))[0]
      assert.ok(menuNode, 'OpenInAppMenu renders')
      const { top, left, maxHeight } = menuNode.props.style
      assert.ok(Number.isFinite(top) && Number.isFinite(left) && Number.isFinite(maxHeight))
      assert.ok(top + maxHeight <= sandbox.window.innerHeight - 8 + 1, 'OpenInAppMenu clamps maxHeight within short viewport')
      assert.equal(all(menuNode, n => n.props?.role === 'menuitem').length, 8, 'OpenInAppMenu renders all 8 apps')

      // Simulate Escape key with a raw document capture listener (like composer.js:322) AND a lower-priority panel Escape listener.
      // Because OpenInAppMenu uses { priority: ESCAPE_PRIORITY.MENU } (>= CAPTURE_ESCAPE_MIN_PRIORITY),
      // document capture alone must close ONLY the menu and set defaultPrevented before subsequent capture/bubble listeners run.
      let rawCaptureFired = false
      const rawCaptureListener = (event) => {
        if (event.defaultPrevented || event.key !== 'Escape') return
        rawCaptureFired = true
      }
      sandbox.document.addEventListener('keydown', rawCaptureListener, true)
      let panelEscapeFired = false
      const panelBubbleListener = (event) => {
        if (event.defaultPrevented || event.key !== 'Escape') return
        panelEscapeFired = true
      }
      sandbox.window.addEventListener('keydown', panelBubbleListener)
      try {
        const escEvt = { key: 'Escape', isComposing: false, keyCode: 27, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() {} }
        for (const fn of [...(docCaptureListeners.get('keydown') ?? [])]) fn(escEvt)
        assert.equal(escEvt.defaultPrevented, true, 'OpenInAppMenu Escape must handle during document capture via { priority: ESCAPE_PRIORITY.MENU }')
        assert.equal(rawCaptureFired, false, 'subsequent document capture Escape listener must see defaultPrevented === true')
        for (const fn of [...(winListeners.get('keydown') ?? [])]) fn(escEvt)
        assert.equal(panelEscapeFired, false, 'panel Escape listener must not close right panel while menu is open')
      } finally {
        sandbox.document.removeEventListener('keydown', rawCaptureListener, true)
        sandbox.window.removeEventListener('keydown', panelBubbleListener)
      }
      tree = treeInst.render()
      assert.equal(all(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('dsb-ft-openapp-menu') && n.props?.['data-leaving'] === undefined).length, 0)

      // 2. FileTreeContextMenu lists all 8 apps with no arbitrary 6-item cap.
      const fileRow = all(tree, n => n.type === 'button' && n.props?.['data-path'] === 'a.txt')[0]
      fileRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 60, currentTarget: {} })
      tree = treeInst.render()
      const ctxAppItems = all(tree, n => n.type === 'button' && String(n.props?.['data-ft-action'] ?? '').startsWith('app:'))
      assert.equal(ctxAppItems.length, 8, 'context menu must not cap openApps at 6 items')
    } finally {
      treeInst.unmount()
    }

    // 3. ImagePreview shows visible Copy failed feedback when bridge returns ok:false, and omits Copy image on SVG previews.
    const errImg = mount(FilePreview, {
      file: { kind: 'image', name: 'bad.png', path: 'bad.png', size: 12, mime: 'image/png', base64: 'iVBORw0KGgo=' },
    })
    try {
      let tree = errImg.render()
      const copyBtn = all(tree, n => n.type === 'button' && /Copy image/.test(textOf(n)))[0]
      copyBtn.props.onClick()
      await tick()
      tree = errImg.render()
      assert.match(textOf(tree), /Copy failed/, 'failed copyImage must show visible feedback')
    } finally {
      errImg.unmount()
    }

    const svgImg = mount(FilePreview, {
      file: { kind: 'svg', name: 'icon.svg', path: 'icon.svg', size: 24, mime: 'image/svg+xml', text: '<svg/>', base64: 'PHN2Zy8+' },
    })
    try {
      let tree = svgImg.render()
      assert.equal(all(tree, n => n.type === 'button' && /Copy image/.test(textOf(n))).length, 0, 'SVG preview must hide unsupported Copy image button')
      tree = openPreviewMore(svgImg, tree)
      assert.equal(all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && /Download/.test(textOf(n))).length, 1, 'SVG preview keeps Download inside More popover')
    } finally {
      svgImg.unmount()
    }

    // 4. Non-Electron Web Clipboard fallback uses decodeBase64Bytes cleanly without ReferenceError.
    sandbox.window.dsBotApp = undefined
    const writtenItems = []
    sandbox.ClipboardItem = class FakeClipboardItem {
      constructor(map) { this.map = map }
    }
    sandbox.navigator.clipboard = {
      write: async (items) => { writtenItems.push(...items) },
    }
    const webImg = mount(FilePreview, {
      file: { kind: 'image', name: 'web.png', path: 'web.png', size: 8, mime: 'image/png', base64: 'iVBORw0KGgo=' },
    })
    try {
      let tree = webImg.render()
      all(tree, n => n.type === 'button' && /Copy image/.test(textOf(n)))[0].props.onClick()
      await tick()
      tree = webImg.render()
      assert.equal(writtenItems.length, 1, 'Web Clipboard fallback writes ClipboardItem')
      assert.match(textOf(tree), /Copied/, 'Web Clipboard fallback transitions button to Copied')
    } finally {
      webImg.unmount()
    }
  } finally {
    sandbox.window.dsBotApp = prevBridge
    sandbox.navigator.clipboard = prevClipboard
    sandbox.ClipboardItem = prevClipboardItem
    sandbox.window.innerHeight = prevInnerHeight
  }
})

test('FileTree remembers and displays per-directory Open-in-App defaults independently for subdirectories and root', async () => {
  const prevBridge = sandbox.window.dsBotApp
  const listCalls = []
  const defaultsByPath = new Map([['', 'cursor'], ['sub', 'ghostty']])
  sandbox.window.dsBotApp = {
    openInApp: {
      list: async (req) => {
        listCalls.push(plain(req))
        const dirKey = typeof req === 'object' ? (req.path ?? '') : ''
        return {
          apps: [
            { id: 'cursor', name: 'Cursor', category: 'editor' },
            { id: 'ghostty', name: 'Ghostty', category: 'terminal' },
            { id: 'zed', name: 'Zed', category: 'editor' },
          ],
          defaultId: defaultsByPath.get(dirKey) ?? 'cursor',
        }
      },
      open: async (appId, req) => {
        const p = req?.path ?? ''
        const dirKey = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
        defaultsByPath.set(dirKey, appId)
        return { ok: true, defaultId: appId }
      },
    },
    startDrag: () => {},
  }
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-list') {
      if (body?.path === 'sub') {
        return {
          root: '/repo', rootName: 'repo', path: 'sub', truncated: false,
          entries: [{ name: 'child.js', path: 'sub/child.js', kind: 'file', size: 10, ext: '.js' }],
        }
      }
      return {
        root: '/repo', rootName: 'repo', path: '', truncated: false,
        entries: [{ name: 'sub', path: 'sub', kind: 'dir', size: 0, ext: '' }],
      }
    }
    if (endpoint === 'workspace-watch') return { watchId: 'w-dir', root: '/repo', recursive: true }
    return {}
  }

  const team = createTeam()
  const inst = mount(RightPanel, { sessionId: 'b1', panel: { tab: 'files' }, team })
  try {
    inst.render()
    await tick()
    inst.render()
    await tick()
    let tree = inst.render()
    // Root split button displays root's default (Cursor).
    assert.match(textOf(all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-openapp-btn'))[0]), /Cursor/)

    // Expand `sub/` and open context menu on `sub/child.js`.
    all(tree, n => n.type === 'button' && n.props?.['data-path'] === 'sub')[0].props.onClick()
    await tick()
    tree = inst.render()
    const childRow = all(tree, n => n.type === 'button' && n.props?.['data-path'] === 'sub/child.js')[0]
    assert.ok(childRow, 'sub/child.js renders after expanding sub')
    childRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 60, currentTarget: {} })
    tree = inst.render()
    await tick()
    tree = inst.render()

    assert.ok(listCalls.some(c => c.path === 'sub'), 'opening context menu in sub/ must query bridge.list with path:"sub"')
    const ghosttyItem = all(tree, n => n.type === 'button' && n.props?.['data-ft-action'] === 'app:ghostty')[0]
    const cursorItem = all(tree, n => n.type === 'button' && n.props?.['data-ft-action'] === 'app:cursor')[0]
    assert.equal(ghosttyItem?.props?.['data-default'], '', 'context menu for sub/child.js must mark Ghostty as subdir default')
    assert.equal(cursorItem?.props?.['data-default'], undefined, 'context menu for sub/child.js must not mark root default Cursor')

    // Choosing Zed on sub/child.js updates sub/'s default without clobbering root header split button (Cursor).
    all(tree, n => n.type === 'button' && n.props?.['data-ft-action'] === 'app:zed')[0].props.onClick()
    await tick()
    tree = inst.render()
    assert.match(textOf(all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-openapp-btn'))[0]), /Cursor/, 'opening sub/child.js in Zed must keep root header split button at Cursor')
  } finally {
    inst.unmount()
    sandbox.window.dsBotApp = prevBridge
  }
})

test('FileTree switches between multiple workspace roots, reveals paths in extra folders, and forwards selected root to terminal', async () => {
  const calls = []
  const roots = [
    { path: '/proj-a', name: 'proj-a', primary: true },
    { path: '/proj-b', name: 'proj-b', primary: false },
  ]
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'workspace-list') {
      const targetRoot = body?.root || '/proj-a'
      if (targetRoot === '/proj-b') {
        if (body?.path === 'docs') {
          return {
            root: '/proj-b',
            rootName: 'proj-b',
            roots,
            path: 'docs',
            truncated: false,
            entries: [{ name: 'api.md', path: 'docs/api.md', kind: 'file', size: 20, ext: '.md' }],
          }
        }
        return {
          root: '/proj-b',
          rootName: 'proj-b',
          roots,
          path: '',
          truncated: false,
          entries: [{ name: 'docs', path: 'docs', kind: 'dir', size: 0, ext: '' }],
        }
      }
      return {
        root: '/proj-a',
        rootName: 'proj-a',
        roots,
        path: '',
        truncated: false,
        entries: [{ name: 'index.js', path: 'index.js', kind: 'file', size: 12, ext: '.js' }],
      }
    }
    if (endpoint === 'workspace-watch') return { watchId: `w-${body?.root || 'a'}`, root: body?.root || '/proj-a', recursive: true }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    if (endpoint === 'terminal-list') return []
    if (endpoint === 'terminal-shells') return { shells: [{ id: '/bin/zsh', name: 'zsh', path: '/bin/zsh', isDefault: true }] }
    if (endpoint === 'terminal-open') {
      return { id: 't-extra', cwd: body?.root || '/proj-a', title: 'proj-b', pty: true, exited: false, exitCode: null }
    }
    return {}
  }

  const team = createTeam()
  const inst = mount(RightPanel, { sessionId: 'b1', panel: { tab: 'files', tabs: ['files', 'terminal'] }, team })
  try {
    inst.render()
    await tick()
    let tree = inst.render()

    // Multi-root header button shows primary name + count badge (2).
    const rootBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-root-btn'))[0]
    assert.ok(rootBtn, 'multi-root button renders when multiple workspace roots exist')
    assert.match(textOf(rootBtn), /proj-a/)
    assert.match(textOf(rootBtn), /2/)
    assert.match(textOf(tree), /index\.js/)

    // Open root picker menu and switch to extra project `/proj-b`.
    rootBtn.props.onClick()
    tree = inst.render()
    const rootItems = all(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio')
    assert.equal(rootItems.length, 2, 'root picker lists primary and extra folders')
    rootItems[1].props.onClick()
    inst.render()
    await tick()
    tree = inst.render()
    assert.match(textOf(tree), /docs/, 'switching root loads extra folder tree')
    assert.equal(calls.some(([ep, b]) => ep === 'workspace-list' && b?.root === '/proj-b'), true)
    assert.equal(calls.some(([ep, b]) => ep === 'workspace-watch' && b?.root === '/proj-b'), true)

    // Switch to Terminal tab: opening a terminal forwards the active extra root `/proj-b`.
    inst.render({ sessionId: 'b1', panel: { tab: 'terminal', tabs: ['files', 'terminal'], terminalNonce: 1 }, team })
    await tick()
    inst.render({ sessionId: 'b1', panel: { tab: 'terminal', tabs: ['files', 'terminal'], terminalNonce: 1 }, team })
    await tick()
    assert.equal(calls.some(([ep, b]) => ep === 'terminal-open' && b?.root === '/proj-b'), true, 'new terminal inherits active extra project root')

    // Revealing an absolute path back in `/proj-a` auto-switches back to `/proj-a`.
    inst.render({ sessionId: 'b1', panel: { tab: 'files', tabs: ['files', 'terminal'], revealDir: '/proj-a', revealNonce: 2 }, team })
    await tick()
    tree = inst.render({ sessionId: 'b1', panel: { tab: 'files', tabs: ['files', 'terminal'], revealDir: '/proj-a', revealNonce: 2 }, team })
    await tick()
    tree = inst.render({ sessionId: 'b1', panel: { tab: 'files', tabs: ['files', 'terminal'], revealDir: '/proj-a', revealNonce: 2 }, team })
    assert.match(textOf(tree), /index\.js/, 'revealDir switches root when path belongs to another allowed project')

    // Closing the root picker with Tab must not yank focus back to the trigger button.
    let triggerFocusCount = 0
    const rootBtn2 = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-ft-root-btn'))[0]
    rootBtn2.props.ref.current = {
      focus() { triggerFocusCount += 1 },
      contains() { return false },
      getBoundingClientRect() { return { left: 16, top: 40, bottom: 68, width: 120 } },
    }
    rootBtn2.props.onClick()
    inst.render()
    await tick()
    for (const fn of [...(docListeners.get('keydown') ?? [])]) fn({ type: 'keydown', key: 'Tab', preventDefault() {} })
    inst.render()
    await tick()
    assert.equal(triggerFocusCount, 0, 'Tab closes WorkspaceRootMenu without refocusing the trigger')
  } finally {
    inst.unmount()
  }

  // Terminal-only panel (Files tab never mounted) still fetches workspace roots for the terminal folder picker.
  const termOnly = mount(RightPanel, { sessionId: 'b1', panel: { tab: 'terminal', tabs: ['terminal'], terminalNonce: 1 }, team })
  try {
    termOnly.render()
    await tick()
    termOnly.render()
    await tick()
    let tree = termOnly.render()
    const optionsBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'New terminal options')[0]
    assert.ok(optionsBtn, 'terminal options button renders without Files tab')
    optionsBtn.props.onClick()
    tree = termOnly.render()
    const folderItems = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && /proj-a|proj-b/.test(textOf(n)))
    assert.equal(folderItems.length, 2, 'terminal-only panel lists all workspace roots in its folder menu')
  } finally {
    termOnly.unmount()
  }

  // Group chat on a rolled segment (`room.sessionId !== room.id`) refreshes workspace roots
  // when the group's extraDirs change (for both Files and terminal-only panels).
  let groupRoster = {
    rooms: [{ id: 'room-1', sessionId: 'room-1-seg2', workDir: '/proj-a', extraDirs: [] }],
    roomsById: {
      'room-1': { id: 'room-1', sessionId: 'room-1-seg2', workDir: '/proj-a', extraDirs: [] },
      'room-1-seg2': { id: 'room-1', sessionId: 'room-1-seg2', workDir: '/proj-a', extraDirs: [] },
    },
    bots: [],
    byId: {},
  }
  const groupTeam = {
    ...team,
    useRoster: selector => selector(groupRoster),
  }
  const callsBeforeGroup = calls.length
  const groupTerm = mount(RightPanel, { sessionId: 'room-1-seg2', panel: { tab: 'terminal', tabs: ['terminal'], terminalNonce: 1 }, team: groupTeam })
  try {
    groupTerm.render()
    await tick()
    const listCount1 = calls.slice(callsBeforeGroup).filter(([ep, b]) => ep === 'workspace-list' && b?.sessionId === 'room-1-seg2').length
    assert.equal(listCount1, 1, 'terminal-only group panel loads initial roots via rolled sessionId')
    const updatedRoom = { id: 'room-1', sessionId: 'room-1-seg2', workDir: '/proj-a', extraDirs: ['/proj-b'] }
    groupRoster = {
      rooms: [updatedRoom],
      roomsById: { 'room-1': updatedRoom, 'room-1-seg2': updatedRoom },
      bots: [],
      byId: {},
    }
    groupTerm.render({ sessionId: 'room-1-seg2', panel: { tab: 'terminal', tabs: ['terminal'], terminalNonce: 1 }, team: groupTeam })
    await tick()
    const listCount2 = calls.slice(callsBeforeGroup).filter(([ep, b]) => ep === 'workspace-list' && b?.sessionId === 'room-1-seg2').length
    assert.equal(listCount2, 2, 'updating group extraDirs on a rolled sessionId refreshes workspace roots')
  } finally {
    groupTerm.unmount()
  }
})

test('FileTree paginates large folders with Load more and forwards includeHidden to search without disabling gitignore', async () => {
  const calls = []
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'workspace-list') {
      const offset = body?.offset ?? 0
      if (offset === 0) {
        return {
          root: '/big',
          rootName: 'big',
          roots: [{ path: '/big', name: 'big', primary: true }],
          path: '',
          entries: [
            { name: 'a.txt', path: 'a.txt', kind: 'file', size: 10 },
            { name: 'b.txt', path: 'b.txt', kind: 'file', size: 10 },
          ],
          offset: 0,
          total: 4,
          truncated: true,
        }
      }
      return {
        root: '/big',
        rootName: 'big',
        roots: [{ path: '/big', name: 'big', primary: true }],
        path: '',
        entries: [
          { name: 'c.txt', path: 'c.txt', kind: 'file', size: 10 },
          { name: 'd.txt', path: 'd.txt', kind: 'file', size: 10 },
        ],
        offset,
        total: 4,
        truncated: false,
      }
    }
    if (endpoint === 'workspace-search') {
      return {
        root: '/big',
        searchId: null,
        entries: [{ name: '.env', path: '.env', kind: 'file', size: 20 }],
        done: true,
        incomplete: false,
        incompleteReasons: [],
      }
    }
    if (endpoint === 'workspace-watch') return { watchId: 'w-big', root: '/big', recursive: true, mode: 'recursive' }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    return {}
  }

  const team = {
    feed: { on: () => () => {} },
    actions: {},
    useRoster: selector => selector({ bots: [], byId: {}, rooms: [], roomsById: {} }),
  }
  const view = mount(RightPanel, { sessionId: 's-big', panel: { tab: 'files', tabs: ['files'] }, team })
  try {
    view.render()
    await tick()
    let tree = view.render()
    const loadMoreBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-ft-more')[0]
    assert.ok(loadMoreBtn, 'truncated folder renders interactive Load more button')
    assert.match(textOf(loadMoreBtn), /Load more \(2 remaining\)/)

    loadMoreBtn.props.onClick()
    await tick()
    tree = view.render()
    const listCalls = calls.filter(([ep]) => ep === 'workspace-list')
    assert.equal(listCalls.at(-1)[1].offset, 2, 'Load more requests next page starting at current entry count')
    const fileNames = all(tree, n => n.type === 'button' && n.props?.role === 'treeitem').map(n => textOf(n))
    assert.equal(fileNames.some(txt => txt.includes('c.txt')), true)
    assert.equal(fileNames.some(txt => txt.includes('d.txt')), true)
    assert.equal(all(tree, n => n.type === 'button' && n.props?.className === 'dsb-ft-more').length, 0, 'Load more button disappears once all entries are loaded')

    // Toggle Show hidden ON and search: includeHidden is forwarded while keeping gitignore decoupled.
    const hiddenBtn = all(tree, n => n.type === 'button' && textOf(n).includes('Show hidden'))[0]
    assert.ok(hiddenBtn)
    hiddenBtn.props.onClick()
    await tick()
    tree = view.render()
    const searchInput = all(tree, n => n.type === 'input' && n.props?.type === 'search')[0]
    searchInput.props.onChange({ target: { value: 'env' } })
    view.render()
    await new Promise(r => setTimeout(r, 200))
    await tick()
    const searchCall = calls.find(([ep, b]) => ep === 'workspace-search' && b?.query === 'env')
    assert.ok(searchCall, 'search triggered after typing')
    assert.equal(searchCall[1].includeHidden, true)
    assert.equal(searchCall[1].respectGitignore, undefined, 'Show hidden keeps gitignore filtering decoupled')
  } finally {
    view.unmount()
  }
})

test('openFile does not reuse an extra-project preview tab for unqualified relative chat links, and dir reads reveal with full root path', async () => {
  const calls = []
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'state') {
      return {
        revision: 1,
        modelsKey: 'm1',
        mainBotId: 'b1',
        bots: [{ id: 'b1', name: 'Alpha', workDir: '/proj-a', extraDirs: ['/proj-b'], sessions: ['b1'] }],
        rooms: [],
        agents: [],
        sideChats: {},
      }
    }
    if (endpoint === 'workspace-read') {
      if (body.path === '/proj-b/docs') {
        return { kind: 'dir', root: '/proj-b', path: 'docs' }
      }
      return { kind: 'markdown', name: 'README.md', path: body.path, root: body.root ?? '/proj-a', size: 12, text: '# Hello' }
    }
    if (endpoint === 'workspace-list') {
      const root = body.root || '/proj-a'
      return {
        root,
        rootName: root === '/proj-b' ? 'proj-b' : 'proj-a',
        roots: [
          { path: '/proj-a', name: 'proj-a', primary: true },
          { path: '/proj-b', name: 'proj-b', primary: false },
        ],
        path: body.path ?? '',
        entries: [],
        truncated: false,
      }
    }
    if (endpoint === 'workspace-watch') return { watchId: 'w-1', root: body.root || '/proj-a', recursive: true, mode: 'recursive' }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    return {}
  }

  const team = createTeam()
  await team.actions.refreshLocale()
  team.actions.openSession('b1')

  const probe = mount(() => ({
    type: 'probe',
    props: team.hooks.useUi(s => ({ rightPanel: s.rightPanel })),
  }), {})
  try {
    // 1. Open an extra-project preview tab, then click an unqualified relative chat link with the same basename.
    team.actions.openFile({ path: 'README.md', root: '/proj-b', sessionId: 'b1' })
    const snap1 = probe.render().props.rightPanel
    const extraTabId = snap1.tab
    assert.equal(snap1.previews[extraTabId].root, '/proj-b')

    team.actions.openFile({ path: 'README.md', sessionId: 'b1' })
    const snap2 = probe.render().props.rightPanel
    const primaryTabId = snap2.tab
    assert.notEqual(primaryTabId, extraTabId, 'relative chat link opens a separate tab instead of reusing extra-project tab')
    assert.equal(snap2.previews[primaryTabId].root, null, 'relative chat link keeps root null so host resolves primary project')
  } finally {
    probe.unmount()
  }

  // 2. When workspace-read resolves an extra-project directory, revealFolder receives the rooted path `/proj-b/docs`.
  const revealed = []
  const closed = []
  const dirTeam = {
    feed: { on: () => () => {} },
    actions: {
      revealFolder: (arg) => revealed.push(arg),
      closeWorkspaceTab: (id) => closed.push(id),
    },
    useRoster: selector => selector({ bots: [], byId: {}, rooms: [], roomsById: {} }),
  }
  const panelState = {
    tab: 'preview:dir-1',
    tabs: ['preview:dir-1'],
    previews: { 'preview:dir-1': { id: 'preview:dir-1', path: '/proj-b/docs', root: null, sessionId: 'b1' } },
  }
  const view = mount(RightPanel, { sessionId: 'b1', panel: panelState, team: dirTeam })
  try {
    view.render()
    await tick()
    view.render()
    await tick()
    assert.deepEqual(plain(revealed), [{ path: '/proj-b/docs', sessionId: 'b1' }], 'dir reveal preserves extra project root')
    assert.deepEqual(plain(closed), ['preview:dir-1'])
  } finally {
    view.unmount()
  }
})

test('P0 regression: multi-root FileTree reveal resets truncatedDirs as a Map (never Set) so loading truncated subdirectories never throws TypeError', async () => {
  const roots = [
    { path: '/proj-a', name: 'proj-a', primary: true },
    { path: '/proj-b', name: 'proj-b', primary: false },
  ]
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-watch') return { watchId: 'w-multi-map', root: body.root || '/proj-a', recursive: true }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    if (endpoint === 'workspace-list') {
      const root = body.root || '/proj-a'
      if (root === '/proj-b' && body.path === 'big') {
        if ((body.offset ?? 0) === 0) {
          return {
            root: '/proj-b', rootName: 'proj-b', roots, path: 'big',
            entries: [{ name: 'a.txt', path: 'big/a.txt', kind: 'file', size: 1, ext: '.txt' }],
            truncated: true, total: 2,
          }
        }
        return {
          root: '/proj-b', rootName: 'proj-b', roots, path: 'big',
          entries: [{ name: 'b.txt', path: 'big/b.txt', kind: 'file', size: 1, ext: '.txt' }],
          truncated: false, total: 2,
        }
      }
      return {
        root, rootName: root === '/proj-b' ? 'proj-b' : 'proj-a', roots, path: '',
        entries: root === '/proj-b'
          ? [{ name: 'big', path: 'big', kind: 'dir', size: 0, ext: '' }]
          : [{ name: 'index.js', path: 'index.js', kind: 'file', size: 10, ext: '.js' }],
        truncated: false,
      }
    }
    return {}
  }

  const fakeTeam = { feed: { on: () => () => {} }, actions: {}, useRoster: sel => sel({ bots: [], byId: {}, rooms: [], roomsById: {} }) }
  const panelA = { tab: 'files', tabs: ['files'], revealDir: null, revealNonce: 0 }
  const view = mount(RightPanel, { sessionId: 'b1', panel: panelA, team: fakeTeam })
  try {
    view.render()
    await tick()
    view.render()
    // Switch roots via revealDir into /proj-b/big which is truncated — previously crashed with `next.set is not a function` because setTruncatedDirs(new Set()) was used!
    view.render({ sessionId: 'b1', panel: { tab: 'files', tabs: ['files'], revealDir: '/proj-b/big', revealNonce: 1 }, team: fakeTeam })
    await tick()
    await tick()
    view.render()
    await tick()
    let tree = view.render()
    const moreBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-ft-more')[0]
    assert.ok(moreBtn, 'truncated subdir under switched root renders Load more button without crashing')
    moreBtn.props.onClick()
    await tick()
    await tick()
    tree = view.render()
    assert.match(textOf(tree), /b\.txt/)
  } finally {
    view.unmount()
  }
})

test('FilePreview supports Reload, Open in App / Reveal in Folder toolbar & unpreviewable fallbacks, relative Markdown links, chunked Load more, HTML Interactive toggle + Open in browser, PNG canvas fallback, and #L10-L20 range highlighting', async () => {
  // 1. Relative path resolver handles ./, ../, bare filenames, hashes, and folders.
  assert.equal(resolveRelativePreviewPath('./setup.md', 'docs/guides'), 'docs/guides/setup.md')
  assert.equal(resolveRelativePreviewPath('../api/ref.md', 'docs/guides'), 'docs/api/ref.md')
  assert.equal(resolveRelativePreviewPath('src/app.js', ''), 'src/app.js')
  assert.equal(resolveRelativePreviewPath('/abs/path.md', 'docs'), '/abs/path.md')

  // 2. parseFileTarget extracts startLine and endLine from path#L10-L20.
  const rangeMatch = parseFileTarget('src/app.js#L10-L20')
  assert.equal(rangeMatch.path, 'src/app.js')
  assert.equal(rangeMatch.line, 10)
  assert.equal(rangeMatch.endLine, 20)

  // 3. Code preview highlights entire line range #L2-L4, shows persistent Reload + Open/Reveal actions, and chunked Load more banner.
  let reloadCalls = 0
  let loadMoreCalls = 0
  let openDefaultCalls = 0
  let revealCalls = 0
  const codeText = ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n')
  const codeView = mount(FilePreview, {
    file: { kind: 'code', language: 'javascript', name: 'app.js', path: 'src/app.js', size: 1000, text: codeText, truncated: true, hasMore: true, nextOffset: 500, totalBytes: 1000 },
    line: 2,
    endLine: 4,
    lineNonce: 1,
    onReload: () => { reloadCalls += 1 },
    onLoadMore: () => { loadMoreCalls += 1 },
    onOpenInDefaultApp: () => { openDefaultCalls += 1 },
    onRevealInFolder: () => { revealCalls += 1 },
  })
  try {
    let tree = codeView.render()
    const highlighted = all(tree, n => n.type === 'tr' && n.props?.['data-target-line'] === '')
    assert.equal(highlighted.length, 3, 'lines 2, 3, and 4 must all be highlighted')
    const reloadBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Reload')[0]
    assert.ok(reloadBtn, 'persistent Reload button must exist in FilePreview header')
    reloadBtn.props.onClick()
    assert.equal(reloadCalls, 1)
    const revealBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Show in folder')[0]
    assert.ok(revealBtn, 'Show in folder stays standalone in FilePreview header')
    revealBtn.props.onClick()
    assert.equal(revealCalls, 1)
    tree = openPreviewMore(codeView, tree)
    const openBtn = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && textOf(n).includes('Open in app'))[0]
    assert.ok(openBtn, 'Open in app lives inside More popover')
    openBtn.props.onClick()
    assert.equal(openDefaultCalls, 1)
    const loadMoreBtn = all(tree, n => n.type === 'button' && textOf(n).includes('Load more'))[0]
    assert.ok(loadMoreBtn, 'chunked Load more button must render for truncated text/code files')
    loadMoreBtn.props.onClick()
    assert.equal(loadMoreCalls, 1)
  } finally {
    codeView.unmount()
  }

  // 4. Unpreviewable states (binary, too-large, office-unavailable, error) render Open in app & Reveal in folder buttons.
  for (const stateCase of [
    { file: { kind: 'binary', name: 'archive.bin', path: 'archive.bin', size: 4096 } },
    { file: { kind: 'too-large', name: 'huge.zip', path: 'huge.zip', size: 50 * 1024 * 1024 } },
    { file: { kind: 'office-unavailable', name: 'deck.pptx', path: 'deck.pptx', size: 2048, reason: 'unavailable' } },
    { file: null, error: 'Read failed', filePath: 'broken.txt' },
  ]) {
    let opened = 0
    let revealed = 0
    const v = mount(FilePreview, {
      ...stateCase,
      onOpenInDefaultApp: () => { opened += 1 },
      onRevealInFolder: () => { revealed += 1 },
    })
    try {
      const tree = v.render()
      const openBtns = all(tree, n => n.type === 'button' && textOf(n).includes('Open in app'))
      const revealBtns = all(tree, n => n.type === 'button' && textOf(n).includes('Show in folder'))
      assert.ok(openBtns.length >= 1, `unpreviewable ${stateCase.file?.kind ?? 'error'} shows Open in app button`)
      assert.ok(revealBtns.length >= 1, `unpreviewable ${stateCase.file?.kind ?? 'error'} shows Show in folder button`)
      openBtns[0].props.onClick()
      revealBtns[0].props.onClick()
      assert.equal(opened, 1)
      assert.equal(revealed, 1)
    } finally {
      v.unmount()
    }
  }

  // 5. Markdown preview wires onOpenFile and onRevealFolder resolving relative paths against dirname(file.path).
  const openedMdLinks = []
  const revealedMdDirs = []
  const mdView = mount(FilePreview, {
    file: { kind: 'markdown', name: 'guide.md', path: 'docs/sub/guide.md', size: 64, text: '[Next](./next.md)' },
    onOpenFile: arg => openedMdLinks.push(arg),
    onRevealFolder: arg => revealedMdDirs.push(arg),
  })
  try {
    const tree = mdView.render()
    const mdNode = all(tree, n => n.type === 'markdown')[0]
    assert.ok(mdNode)
    mdNode.props.onOpenFile({ path: './next.md', line: 5, endLine: 8 })
    mdNode.props.onRevealFolder({ path: '../shared' })
    assert.deepEqual(plain(openedMdLinks), [{ path: 'docs/sub/next.md', line: 5, endLine: 8 }])
    assert.deepEqual(plain(revealedMdDirs), [{ path: 'docs/shared' }])
  } finally {
    mdView.unmount()
  }

  // 6. HTML preview defaults to strict static sandbox, opts in to allow-scripts via Interactive toggle, and exposes Open in browser.
  const staticFrame = mount(HtmlPreviewFrame, { html: '<p>Hi</p>', title: 'demo.html', interactive: false })
  try {
    const iframe = all(staticFrame.render(), n => n.type === 'iframe')[0]
    assert.equal(iframe.props.sandbox, '', 'HTML preview defaults to safe empty sandbox')
  } finally {
    staticFrame.unmount()
  }
  const interactiveFrame = mount(HtmlPreviewFrame, { html: '<p>Hi</p>', title: 'demo.html', interactive: true })
  try {
    const iframe = all(interactiveFrame.render(), n => n.type === 'iframe')[0]
    assert.equal(iframe.props.sandbox, 'allow-scripts', 'Interactive mode enables allow-scripts sandbox')
  } finally {
    interactiveFrame.unmount()
  }
  let htmlOpened = 0
  const htmlView = mount(FilePreview, {
    file: { kind: 'html', name: 'demo.html', path: 'demo.html', size: 64, text: '<html><body><script>console.log(1)</script><p>Hi</p></body></html>' },
    onOpenInDefaultApp: () => { htmlOpened += 1 },
  })
  try {
    let tree = htmlView.render()
    const toggleBtn = all(tree, n => n.type === 'button' && textOf(n).includes('Interactive'))[0]
    assert.ok(toggleBtn)
    assert.equal(toggleBtn.props['aria-pressed'], false)
    toggleBtn.props.onClick()
    tree = htmlView.render()
    assert.equal(all(tree, n => n.type === 'button' && textOf(n).includes('Interactive'))[0].props['aria-pressed'], true)
    assert.match(textOf(tree), /Interactive mode enabled/)
    tree = openPreviewMore(htmlView, tree)
    const openBrowserBtn = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && textOf(n).includes('Open in browser'))[0]
    assert.ok(openBrowserBtn, 'Open in browser lives inside More popover for HTML preview')
    openBrowserBtn.props.onClick()
    assert.equal(htmlOpened, 1)
  } finally {
    htmlView.unmount()
  }

  // 7. convertImageBlobToPng returns PNG blobs unchanged and converts non-PNG blobs via offscreen canvas.
  const pngBlob = { type: 'image/png', size: 10 }
  assert.equal(await convertImageBlobToPng(pngBlob), pngBlob)
  const prevCreateEl = sandbox.document.createElement
  const prevCreateImageBitmap = sandbox.createImageBitmap
  sandbox.createImageBitmap = async () => ({ width: 4, height: 3, close() {} })
  sandbox.document.createElement = (tag) => {
    if (tag === 'canvas') {
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toBlob: (cb, mime) => cb({ type: mime, converted: true }),
      }
    }
    return prevCreateEl?.(tag)
  }
  try {
    const converted = await convertImageBlobToPng({ type: 'image/jpeg', size: 20 })
    assert.equal(converted.type, 'image/png')
    assert.equal(converted.converted, true)
  } finally {
    sandbox.document.createElement = prevCreateEl
    sandbox.createImageBitmap = prevCreateImageBitmap
  }
})

test('Per-session right panel preview tabs persist across Bot switches and reloads, and support Close Others / Close to Right', async () => {
  storageMap.clear()
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      return {
        revision: 1,
        modelsKey: 'm1',
        mainBotId: 'b1',
        bots: [
          { id: 'b1', name: 'Alpha', sessions: ['b1'] },
          { id: 'b2', name: 'Beta', sessions: ['b2'] },
        ],
        rooms: [],
        agents: [],
        sideChats: {},
      }
    }
    return {}
  }

  const team = createTeam()
  await team.actions.refreshLocale()
  team.actions.openSession('b1')
  const probe = mount(() => ({
    type: 'probe',
    props: team.hooks.useUi(s => ({ details: s.details, view: s.view, rightPanel: s.rightPanel, panelYield: s.panelYield })),
  }), {})
  try {
    team.actions.openFiles()
    team.actions.openFile({ path: 'src/a.js', line: 10, endLine: 20 })
    const tabA = probe.render().props.rightPanel.tab
    team.actions.openFile('src/b.js')
    const tabB = probe.render().props.rightPanel.tab
    team.actions.openFile('src/c.js')
    const tabC = probe.render().props.rightPanel.tab
    assert.equal(probe.render().props.rightPanel.previews[tabA].endLine, 20)

    // Switch to b2 -> b1 previews are saved in localStorage and hidden on b2.
    team.actions.openSession('b2')
    assert.deepEqual(plain(probe.render().props.rightPanel.tabs), ['files'])

    // Switch back to b1 -> b1 previews and active tab are restored!
    team.actions.openSession('b1')
    assert.deepEqual(plain(probe.render().props.rightPanel.tabs), ['files', tabA, tabB, tabC])
    assert.equal(probe.render().props.rightPanel.tab, tabC)
    assert.ok(storageMap.get('dsb.workspace.tabs.v1')?.includes('src/a.js'))

    // Closing the panel puts it away: the same tabs come back, with the same one in front,
    // whichever opener brings it back.
    team.actions.setRightPanelTab(tabB)
    team.actions.toggleRightPanel()
    assert.equal(probe.render().props.details, null)
    team.actions.toggleRightPanel()
    assert.equal(probe.render().props.view, 'workspace')
    assert.equal(probe.render().props.rightPanel.tab, tabB)
    assert.deepEqual(plain(probe.render().props.rightPanel.tabs), ['files', tabA, tabB, tabC])
    team.actions.closeOverlay()
    team.actions.toggleDetails('b1')
    assert.equal(probe.render().props.view, 'details')
    assert.deepEqual(plain(probe.render().props.rightPanel.tabs), ['files', tabA, tabB, tabC])

    // A file opened over the closed panel closes it again and leaves its tabs alone.
    team.actions.closePanel()
    team.actions.openFile('src/peek.js')
    const peek = probe.render().props.rightPanel.tab
    assert.deepEqual(plain(probe.render().props.rightPanel.tabs), ['files', tabA, tabB, tabC, peek])
    team.actions.closeWorkspaceTab(peek)
    assert.equal(probe.render().props.details, null)
    team.actions.toggleRightPanel()
    assert.deepEqual(plain(probe.render().props.rightPanel.tabs), ['files', tabA, tabB, tabC])

    // A window too narrow for the open panel folds it away: the toggle brings it back, then closes it.
    // The mounted shell drops the yield while the panel fits.
    team.actions.setPanelYield(false)
    sandbox.window.innerWidth = 390
    try {
      assert.equal(probe.render().props.details, 'b1')
      team.actions.toggleRightPanel()
      assert.equal(probe.render().props.details, 'b1')
      assert.equal(probe.render().props.panelYield, true)
      assert.deepEqual(plain(probe.render().props.rightPanel.tabs), ['files', tabA, tabB, tabC])
      team.actions.toggleRightPanel()
      assert.equal(probe.render().props.details, null)
    } finally {
      sandbox.window.innerWidth = 1280
      team.actions.toggleRightPanel()
    }

    // It also leaves the panel on the page it was closed on, not on the last tab.
    team.actions.setRightPanelTab(tabA)
    team.actions.closePanel()
    team.actions.openFile('src/peek.js')
    team.actions.closeWorkspaceTab(probe.render().props.rightPanel.tab)
    team.actions.toggleRightPanel()
    assert.equal(probe.render().props.view, 'workspace')
    assert.equal(probe.render().props.rightPanel.tab, tabA)
    team.actions.setPanelView('details')
    team.actions.closePanel()
    team.actions.openFile('src/peek.js')
    team.actions.closeWorkspaceTab(probe.render().props.rightPanel.tab)
    team.actions.toggleRightPanel()
    assert.equal(probe.render().props.view, 'details')

    // Once another tab was opened after it, it closes like any other tab.
    team.actions.closePanel()
    team.actions.openFile('src/peek.js')
    team.actions.openFiles()
    team.actions.setRightPanelTab(peek)
    team.actions.closeWorkspaceTab(peek)
    assert.equal(probe.render().props.details, 'b1')
  } finally {
    probe.unmount()
  }
})

test('WorkspaceTerminal scopes tabs by sessionId, renders Restart / Reconnect actions, and sets minimumContrastRatio 4.5', async () => {
  sandbox.__xterms.length = 0
  const calls = []
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'terminal-list') {
      return [
        { id: 't-b1', sessionId: 'b1', title: 'b1-shell', cwd: '/repo', cols: 80, rows: 24, pty: true, exited: true, exitCode: 0, start: 1, end: 0, parts: [] },
        { id: 't-b2', sessionId: 'b2', title: 'b2-shell', cwd: '/other', cols: 80, rows: 24, pty: true, exited: false, start: 1, end: 0, parts: [] },
      ]
    }
    if (endpoint === 'terminal-shells') return { defaultId: '/bin/zsh', shells: [{ id: '/bin/zsh', name: 'zsh', path: '/bin/zsh', isDefault: true }] }
    if (endpoint === 'terminal-open') return { id: 't-new', sessionId: body.sessionId, title: 'restarted', cwd: body.cwd || '/repo', cols: 80, rows: 24, pty: true, exited: false }
    return {}
  }

  let feedHandler = null
  const feed = { on: (fn) => { feedHandler = fn; return () => {} } }
  const view = mount(WorkspaceTerminal, { sessionId: 'b1', feed, active: true })
  try {
    view.render()
    await tick()
    let tree = view.render()

    // Only b1's terminal is visible; b2's terminal is filtered out!
    const tabTexts = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-term-tab-btn')).map(n => textOf(n).trim())
    assert.equal(tabTexts.length, 1)
    assert.match(tabTexts[0], /b1-shell/)
    assert.equal(calls.some(([ep, b]) => ep === 'terminal-list' && b?.sessionId === 'b1'), true)

    // Exited banner exposes primary "New terminal" restart button.
    const restartBtn = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-term-restart-btn'))[0]
    assert.ok(restartBtn, 'exited terminal banner must expose New terminal restart button')
    restartBtn.props.onClick()
    await tick()
    assert.equal(calls.some(([ep, b]) => ep === 'terminal-open' && b?.sessionId === 'b1'), true)

    // Xterm constructor sets minimumContrastRatio: 4.5 for light-theme readability.
    assert.ok(sandbox.__xterms.length > 0)
    assert.equal(sandbox.__xterms.at(-1).options.minimumContrastRatio, 4.5)

    // Feed disconnect surfaces Reconnect button.
    feedHandler?.('disconnect')
    tree = view.render()
    const reconnectBtn = all(tree, n => n.type === 'button' && textOf(n).includes('Reconnect'))[0]
    assert.ok(reconnectBtn, 'disconnected terminal must expose Reconnect button')
  } finally {
    view.unmount()
  }
})

test('FileTree supports keyboard nav, Collapse all, .gitignore toggle, Mention in chat, HTML5 drag payload, and distinct file-type icons', async () => {
  const calls = []
  const mentioned = []
  const opened = []
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'workspace-watch') return { watchId: 'w-p2', root: '/repo', recursive: true }
    if (endpoint === 'workspace-unwatch') return { ok: true }
    if (endpoint === 'workspace-list') {
      if (body.path === 'src') {
        return {
          root: '/repo', rootName: 'repo', path: 'src', truncated: false,
          entries: [{ name: 'index.ts', path: 'src/index.ts', kind: 'file', size: 10, ext: '.ts' }],
        }
      }
      return {
        root: '/repo', rootName: 'repo', path: '', truncated: false,
        entries: [
          { name: 'src', path: 'src', kind: 'dir', size: 0, ext: '' },
          { name: 'README.md', path: 'README.md', kind: 'file', size: 20, ext: '.md' },
          { name: 'logo.png', path: 'logo.png', kind: 'file', size: 30, ext: '.png' },
        ],
      }
    }
    if (endpoint === 'workspace-search') {
      return { done: true, entries: [{ name: 'dist.js', path: 'dist/dist.js', kind: 'file', size: 5, ext: '.js' }] }
    }
    return {}
  }

  const fakeTeam = {
    feed: { on: () => () => {} },
    actions: {
      openFile: arg => opened.push(arg),
      mentionWorkspaceFile: (sid, p) => mentioned.push([sid, p]),
    },
    useRoster: sel => sel({ bots: [], byId: {}, rooms: [], roomsById: {} }),
  }
  const view = mount(RightPanel, { sessionId: 'b1', panel: { tab: 'files', tabs: ['files'] }, team: fakeTeam })
  try {
    view.render()
    await tick()
    let tree = view.render()

    // 1. Distinct file-type icons rendered for markdown vs image.
    assert.ok(all(tree, n => n.props?.['data-file-icon'] === 'markdown').length >= 1)
    assert.ok(all(tree, n => n.props?.['data-file-icon'] === 'image').length >= 1)

    // 2. HTML5 drag on FileTree row sets application/x-dsb-workspace-file.
    const readmeRow = all(tree, n => n.type === 'button' && n.props?.['data-tree-path'] === 'README.md')[0]
    assert.ok(readmeRow)
    const dragData = {}
    readmeRow.props.onDragStart({
      preventDefault() {},
      dataTransfer: { setData: (k, v) => { dragData[k] = v }, effectAllowed: '' },
    })
    assert.equal(JSON.parse(dragData['application/x-dsb-workspace-file']).path, 'README.md')

    // 3. Mention in chat context menu action calls actions.mentionWorkspaceFile.
    readmeRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 80, clientY: 80 })
    tree = view.render()
    const mentionItem = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && textOf(n).includes('Mention in chat'))[0]
    assert.ok(mentionItem)
    mentionItem.props.onClick()
    assert.deepEqual(mentioned, [['b1', 'README.md']])

    // 4. Keyboard navigation: ArrowRight expands `src`, ArrowDown focuses next row, Collapse all collapses expanded dirs.
    const srcRow = all(tree, n => n.type === 'button' && n.props?.['data-tree-path'] === 'src')[0]
    assert.equal(typeof srcRow.props.onKeyDown, 'function', 'FileTree row must handle keyboard navigation')
    let focusedTarget = null
    const mockItem1 = { focus() { focusedTarget = 'src' } }
    const mockItem2 = { focus() { focusedTarget = 'src/index.ts' } }
    const mockTree = { querySelectorAll: () => [mockItem1, mockItem2] }
    mockItem1.closest = () => mockTree
    srcRow.props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, currentTarget: mockItem1 })
    await tick()
    tree = view.render()
    assert.match(textOf(tree), /index\.ts/, 'ArrowRight expands collapsed directory')
    all(tree, n => n.type === 'button' && n.props?.['data-tree-path'] === 'src')[0].props.onKeyDown({
      key: 'ArrowDown',
      preventDefault() {},
      currentTarget: mockItem1,
    })
    assert.equal(focusedTarget, 'src/index.ts', 'ArrowDown moves focus to next visible treeitem')

    const collapseBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Collapse all')[0]
    assert.ok(collapseBtn)
    collapseBtn.props.onClick()
    tree = view.render()
    assert.doesNotMatch(textOf(tree), /index\.ts/, 'Collapse all collapses open directories')

    // 5. .gitignore filter toggle passes respectGitignore: false to workspace-search when toggled off.
    const gitignoreBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Use .gitignore')[0]
    assert.ok(gitignoreBtn)
    gitignoreBtn.props.onClick()
    tree = view.render()
    const searchInput = all(tree, n => n.type === 'input' && n.props?.type === 'search')[0]
    searchInput.props.onChange({ target: { value: 'dist' } })
    view.render()
    await new Promise(r => setTimeout(r, 200))
    await tick()
    const searchCall = calls.find(([ep, b]) => ep === 'workspace-search' && b?.query === 'dist')
    assert.ok(searchCall)
    assert.equal(searchCall[1].respectGitignore, false)
  } finally {
    view.unmount()
  }
})

test('FolderMenu auto-uses browseView on Web Remote clients (without window.dsBotApp) with Show hidden, New folder, and clickable breadcrumbs', async () => {
  const prevApp = sandbox.window.dsBotApp
  delete sandbox.window.dsBotApp
  const pickCalls = []
  const listCalls = []
  const mkdirCalls = []
  const actions = {
    folders: async () => ({ team: '/home/user/work', data: '/data', picker: 'native', folders: [] }),
    folderPick: async () => { pickCalls.push(1); return '/should-not-run' },
    folderList: async (path, opts) => {
      listCalls.push([path, opts])
      const target = path || '/home/user/work'
      return {
        path: target,
        home: '/home/user',
        crumbs: [
          { name: '/', path: '/' },
          { name: 'home', path: '/home' },
          { name: 'user', path: '/home/user' },
          { name: 'work', path: '/home/user/work' },
        ],
        entries: opts?.includeHidden
          ? [{ name: '.dot', path: `${target}/.dot`, hidden: true }, { name: 'sub', path: `${target}/sub`, hidden: false }]
          : [{ name: 'sub', path: `${target}/sub`, hidden: false }],
        truncated: false,
      }
    },
    folderMkdir: async (parent, name) => {
      mkdirCalls.push([parent, name])
      return { path: `${parent}/${name}`, name }
    },
  }

  const view = mount(FolderMenu, {
    value: '/home/user/work',
    multiple: false,
    actions,
    run: p => p,
    onPick() {},
  })
  view.onCommit = (root) => {
    for (const btn of all(root, n => n.type === 'button' && n.props?.ref?.current)) {
      if (typeof btn.props.ref.current.getBoundingClientRect !== 'function') {
        btn.props.ref.current.getBoundingClientRect = () => ({ left: 40, top: 40, right: 240, bottom: 72, width: 200, height: 32 })
      }
    }
  }
  try {
    let tree = view.render()
    const trigger = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-folder-trigger'))[0]
    assert.ok(trigger)
    trigger.props.onClick()
    await tick()
    view.render()
    await tick()
    tree = view.render()

    // Click "Browse folders…" / "Choose a folder…": must open browseView via folderList, NEVER host folderPick!
    const browseBtn = all(tree, n => n.type === 'button' && /Browse folders|Choose a folder/.test(textOf(n)))[0]
    assert.ok(browseBtn)
    browseBtn.props.onClick()
    await tick()
    tree = view.render()
    assert.equal(pickCalls.length, 0, 'Web Remote client must not invoke host native folderPick')
    assert.equal(listCalls.length, 1)

    // Click Show hidden toggle -> re-lists with includeHidden: true.
    const hiddenBtn = all(tree, n => n.type === 'button' && /Show hidden|Hide hidden/.test(textOf(n)))[0]
    assert.ok(hiddenBtn, 'browseView must render Show hidden toggle')
    hiddenBtn.props.onClick()
    await tick()
    tree = view.render()
    assert.equal(listCalls.at(-1)[1]?.includeHidden, true)
    assert.match(textOf(tree), /\.dot/)

    // Click New folder -> type name -> submit calls folderMkdir.
    const newFolderBtn = all(tree, n => n.type === 'button' && /New folder/.test(textOf(n)))[0]
    assert.ok(newFolderBtn, 'browseView must render New folder button')
    newFolderBtn.props.onClick()
    tree = view.render()
    const input = all(tree, n => n.type === 'input' && n.props?.placeholder === 'New folder name')[0]
    assert.ok(input)
    input.props.onChange({ target: { value: 'my-project' } })
    tree = view.render()
    const createBtn = all(tree, n => n.type === 'button' && /^Create$/.test(textOf(n).trim()))[0]
    assert.ok(createBtn)
    createBtn.props.onClick()
    await tick()
    tree = view.render()
    assert.deepEqual(mkdirCalls, [['/home/user/work', 'my-project']])

    // Clickable breadcrumb navigates up to /home.
    const homeCrumb = all(tree, n => n.type === 'button' && textOf(n).trim() === 'home')[0]
    assert.ok(homeCrumb, 'browseView must render clickable breadcrumbs')
    homeCrumb.props.onClick()
    await tick()
    assert.equal(listCalls.at(-1)[0], '/home')
  } finally {
    view.unmount()
    if (prevApp !== undefined) sandbox.window.dsBotApp = prevApp
  }
})

test('FilePreview renders video and audio players with metadata and falls back to OS open actions on codec errors', () => {
  let openCount = 0
  let revealCount = 0
  let autoToggleCount = 0
  const videoFile = {
    kind: 'video',
    name: 'clip.mp4',
    path: '02_brand/03_video/clip.mp4',
    ext: '.mp4',
    mime: 'video/mp4',
    size: 4_200_000,
    mediaUrl: 'api/bot/workspace-media?token=vid-1',
  }
  const view = mount(FilePreview, {
    file: videoFile,
    loading: false,
    error: '',
    autoRefresh: false,
    onToggleAutoRefresh: () => { autoToggleCount += 1 },
    onOpenInDefaultApp: () => { openCount += 1 },
    onRevealInFolder: () => { revealCount += 1 },
  })
  try {
    let tree = view.render()
    assert.match(textOf(tree), /MP4/)
    // Header keeps Show in folder standalone and moves Open in app, Download, and Auto-refresh into More popover without a redundant media bar.
    assert.equal(all(tree, n => String(n.props?.className ?? '').includes('dsb-pv-media-bar')).length, 0, 'video preview must not render a second top bar')
    const revealStandalone = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Show in folder')[0]
    assert.ok(revealStandalone, 'Show in folder button must stay standalone in header')
    assert.equal(all(tree, n => n.props?.role === 'switch' && n.props?.['aria-label'] === 'Auto-refresh').length, 0, 'Auto-refresh stays inside More popover when closed')
    const menuTree = openPreviewMore(view, tree)
    const menuOpenBtn = all(menuTree, n => n.type === 'button' && n.props?.role === 'menuitem' && /Open in app/.test(textOf(n)))[0]
    const menuDownloadLink = all(menuTree, n => n.type === 'a' && n.props?.role === 'menuitem' && /Download/.test(textOf(n)))[0]
    const menuAutoSwitch = all(menuTree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Auto-refresh')[0]
    assert.ok(menuOpenBtn && menuDownloadLink && menuAutoSwitch, 'More popover groups Open in app, Download, and Auto-refresh')
    assert.equal(menuDownloadLink.props.href, videoFile.mediaUrl)
    assert.equal(menuDownloadLink.props.download, videoFile.name)
    menuAutoSwitch.props.onClick()
    assert.equal(autoToggleCount, 1)
    const videoEl = all(tree, n => n.type === 'video')[0]
    assert.ok(videoEl, 'video preview must render a native <video> element')
    assert.equal(videoEl.props.src, videoFile.mediaUrl)
    assert.equal(videoEl.props.controls, true)
    assert.equal(videoEl.props.playsInline, true)

    // Loaded metadata displays dimensions and formatted duration as a subtle caption under the video.
    videoEl.props.onLoadedMetadata({ currentTarget: { videoWidth: 1920, videoHeight: 1080, duration: 75 } })
    tree = view.render()
    assert.match(textOf(tree), /1920 × 1080 · 1:15/)
    assert.equal(all(tree, n => n.props?.className === 'dsb-pv-media-caption').length, 1)

    // Codec error swaps cleanly to fallback with Open in app / Show in folder actions.
    all(tree, n => n.type === 'video')[0].props.onError()
    tree = view.render()
    assert.equal(all(tree, n => n.type === 'video').length, 0)
    assert.match(textOf(tree), /Media format cannot be played in preview/)
    const fallbackOpen = all(tree, n => n.type === 'button' && /Open in app/.test(textOf(n)))[0]
    const fallbackReveal = all(tree, n => n.type === 'button' && /Show in folder/.test(textOf(n)))[0]
    assert.ok(fallbackOpen && fallbackReveal)
    fallbackOpen.props.onClick()
    fallbackReveal.props.onClick()
    assert.equal(openCount, 1)
    assert.equal(revealCount, 1)

    // Audio preview renders native <audio> with MP3 badge and duration.
    const audioFile = {
      kind: 'audio',
      name: 'memo.mp3',
      path: 'audio/memo.mp3',
      ext: '.mp3',
      mime: 'audio/mpeg',
      size: 512_000,
      mediaUrl: 'api/bot/workspace-media?token=aud-1',
    }
    tree = view.render({ file: audioFile, loading: false, error: '' })
    assert.match(textOf(tree), /MP3/)
    const audioEl = all(tree, n => n.type === 'audio')[0]
    assert.ok(audioEl, 'audio preview must render a native <audio> element')
    assert.equal(audioEl.props.src, audioFile.mediaUrl)
    audioEl.props.onLoadedMetadata({ currentTarget: { duration: 125 } })
    tree = view.render({ file: audioFile, loading: false, error: '' })
    assert.match(textOf(tree), /2:05/)
  } finally {
    view.unmount()
  }
})

test('WorkspacePaneBody forwards group member botId and auto-reloads errored previews when folder scope changes', async () => {
  const reads = []
  let roomWorkDir = ''
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-read') {
      reads.push(body)
      if (!roomWorkDir) {
        throw Object.assign(new Error('Path is outside the active workspace'), { code: 'bot/refused' })
      }
      return {
        kind: 'video',
        name: 'clip.mp4',
        path: '02_brand/03_video/clip.mp4',
        ext: '.mp4',
        mime: 'video/mp4',
        size: 1024,
        root: roomWorkDir,
        mediaUrl: 'api/bot/workspace-media?token=reloaded',
      }
    }
    return {}
  }

  const makeRoster = () => ({
    roomsById: { r1: { id: 'r1', name: 'design-dept', sessionId: 'r1', members: ['b1'], workDir: roomWorkDir || undefined } },
    rooms: [{ id: 'r1', name: 'design-dept', sessionId: 'r1', members: ['b1'], workDir: roomWorkDir || undefined }],
    byId: { b1: { id: 'b1', name: 'CBO', sessionId: 'b1' } },
    bots: [{ id: 'b1', name: 'CBO', sessionId: 'b1' }],
  })
  const baseTeam = createTeam()
  const team = {
    ...baseTeam,
    useRoster: (selector = s => s) => selector(makeRoster()),
  }

  baseTeam.actions.openFile({ path: '/projects/design-assets/02_brand/03_video/clip.mp4', sessionId: 'r1', botId: 'b1' })
  const uiProbe = mount(() => ({ type: 'probe', props: baseTeam.hooks.useUi(s => s.rightPanel) }), {})
  const panel = uiProbe.render().props
  const body = mount(WorkspacePaneBody, { sessionId: 'r1', panel, team, visible: true })
  try {
    body.render()
    await tick()
    let tree = body.render()
    assert.equal(reads.length, 1)
    assert.equal(reads[0].sessionId, 'r1')
    assert.equal(reads[0].botId, 'b1')
    assert.match(textOf(tree), /Path is outside the active workspace/)

    // User updates room.workDir -> folderScopeKey changes -> errored preview reloads automatically.
    roomWorkDir = '/projects/design-assets'
    body.render()
    await tick()
    tree = body.render()
    assert.equal(reads.length, 2)
    assert.equal(all(tree, n => n.type === 'video').length, 1)
  } finally {
    body.unmount()
    uiProbe.unmount()
  }
})

test('VideoPreview switches cleanly from errored clip without stale fallback flash, and WorkspacePaneBody forwards botId to watch/openInApp and keeps sibling member tabs distinct', async () => {
  // 1. VideoPreview switching from failed src to valid src never flashes stale fallback on first render.
  const badFile = { kind: 'video', name: 'bad.mov', path: 'bad.mov', ext: '.mov', size: 100, mediaUrl: 'api/bot/workspace-media?token=bad' }
  const goodFile = { kind: 'video', name: 'good.mp4', path: 'good.mp4', ext: '.mp4', size: 200, mediaUrl: 'api/bot/workspace-media?token=good' }
  const vp = mount(FilePreview, { file: badFile, loading: false, error: '', onOpenInDefaultApp: () => {} })
  try {
    let tree = vp.render()
    const badVideo = all(tree, n => n.type === 'video')[0]
    badVideo.props.onError()
    tree = vp.render()
    assert.match(textOf(tree), /Media format cannot be played in preview/)

    // Switch immediately to a valid video: first render already renders <video> without flashing fallback.
    tree = vp.render({ file: goodFile, loading: false, error: '', onOpenInDefaultApp: () => {} })
    assert.equal(all(tree, n => n.type === 'video').length, 1)
    assert.doesNotMatch(textOf(tree), /Media format cannot be played in preview/)
  } finally {
    vp.unmount()
  }

  // 1b. Media error with onReload recovers once per logical file (even when each reload mints a new token),
  //     and manual Retry performs a single reload without triggering a duplicate automatic reload.
  let reloadCount = 0
  let currentClip = { kind: 'video', name: 'expired.mp4', path: 'expired.mp4', root: '/work/b1', ext: '.mp4', size: 200, mediaUrl: 'api/bot/workspace-media?token=t0' }
  const recoverVp = mount(FilePreview, {
    file: currentClip,
    loading: false,
    error: '',
    onOpenInDefaultApp: () => {},
    onReload: async () => {
      reloadCount += 1
      currentClip = { ...currentClip, mediaUrl: `api/bot/workspace-media?token=t${reloadCount}` }
      recoverVp.render({ file: currentClip, loading: false, error: '', onOpenInDefaultApp: () => {}, onReload: recoverVp.props.onReload })
    },
  })
  try {
    let tree = recoverVp.render()
    // First error on t0 triggers one automatic recovery to t1.
    all(tree, n => n.type === 'video')[0].props.onError()
    await tick()
    tree = recoverVp.render()
    assert.equal(reloadCount, 1)
    assert.equal(all(tree, n => n.type === 'video')[0].props.src, 'api/bot/workspace-media?token=t1')

    // Second error on t1 (even though reload would mint t2) stops immediately and shows fallback (no loop).
    all(tree, n => n.type === 'video')[0].props.onError()
    await tick()
    tree = recoverVp.render()
    assert.equal(reloadCount, 1, 'must not loop automatically even when a growing file mints fresh tokens')
    assert.match(textOf(tree), /Media format cannot be played in preview/)

    // Explicit user Retry performs one reload (t2); if t2 also fails, returns to fallback with no extra reload.
    const retryBtn = all(tree, n => n.type === 'button' && /Retry/.test(textOf(n)))[0]
    assert.ok(retryBtn, 'MediaFallback renders explicit Retry button')
    retryBtn.props.onClick()
    await tick()
    tree = recoverVp.render()
    assert.equal(reloadCount, 2)
    assert.equal(all(tree, n => n.type === 'video')[0].props.src, 'api/bot/workspace-media?token=t2')
    all(tree, n => n.type === 'video')[0].props.onError()
    await tick()
    tree = recoverVp.render()
    assert.equal(reloadCount, 2, 'error after manual Retry must not trigger a duplicate automatic reload')
    assert.match(textOf(tree), /Media format cannot be played in preview/)
  } finally {
    recoverVp.unmount()
  }

  // 2. Two different members in a room without room.workDir opening relative `README.md` get distinct tabs,
  //    and workspace-watch / Electron openInApp forward `botId`.
  const watchCalls = []
  const openInAppListCalls = []
  const openInAppOpenCalls = []
  const prevDsBotApp = sandbox.window.dsBotApp
  const prevCall = sandbox.__testCall
  sandbox.window.dsBotApp = {
    openInApp: {
      list: async (target) => {
        openInAppListCalls.push(target)
        return { apps: [{ id: 'editor', name: 'Editor', category: 'editor' }], defaultId: 'editor' }
      },
      open: async (appId, target) => {
        openInAppOpenCalls.push({ appId, target })
        return { ok: true, defaultId: appId }
      },
    },
  }
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'workspace-watch') {
      watchCalls.push(body)
      return { watchId: 'w-1', root: body.root || '/work/b2' }
    }
    if (endpoint === 'workspace-unwatch') {
      return { ok: true }
    }
    if (endpoint === 'workspace-read') {
      const root = body.botId === 'b2' ? '/work/b2' : '/work/b1'
      return {
        kind: 'markdown',
        name: 'README.md',
        path: 'README.md',
        root,
        size: 12,
        text: `# ${body.botId}`,
      }
    }
    return {}
  }
  const rosterSnap = {
    roomsById: { r1: { id: 'r1', name: 'shared', sessionId: 'r1', members: ['b1', 'b2'], workDir: '' } },
    rooms: [{ id: 'r1', name: 'shared', sessionId: 'r1', members: ['b1', 'b2'], workDir: '' }],
    byId: {
      b1: { id: 'b1', name: 'Bot1', sessionId: 'b1', workDir: '/work/b1' },
      b2: { id: 'b2', name: 'Bot2', sessionId: 'b2', workDir: '/work/b2' },
    },
    bots: [
      { id: 'b1', name: 'Bot1', sessionId: 'b1', workDir: '/work/b1' },
      { id: 'b2', name: 'Bot2', sessionId: 'b2', workDir: '/work/b2' },
    ],
  }
  const baseTeam = createTeam()
  const team = {
    ...baseTeam,
    useRoster: (selector = s => s) => selector(rosterSnap),
  }
  const uiProbe = mount(() => ({ type: 'probe', props: baseTeam.hooks.useUi(s => s.rightPanel) }), {})
  let body = null
  try {
    baseTeam.actions.openFile({ path: 'README.md', sessionId: 'r1', botId: 'b1' })
    baseTeam.actions.openFile({ path: 'README.md', sessionId: 'r1', botId: 'b2' })
    const panel = uiProbe.render().props
    const previewTabs = Object.values(panel?.previews ?? {})
    assert.equal(previewTabs.length, 2, 'relative README.md from different members must create two separate tabs')
    assert.deepEqual(previewTabs.map(p => p.botId).sort(), ['b1', 'b2'])

    body = mount(WorkspacePaneBody, { sessionId: 'r1', panel, team, visible: true })
    body.render()
    await tick()
    body.render()
    await tick()
    assert.ok(watchCalls.some(c => c.botId === 'b2'), 'workspace-watch must forward activePreview.botId')
    assert.ok(openInAppListCalls.some(c => c.botId === 'b2'), 'openInApp.list must forward activePreview.botId')
  } finally {
    body?.unmount()
    uiProbe.unmount()
    sandbox.__testCall = prevCall
    sandbox.window.dsBotApp = prevDsBotApp
  }
})

test('FilePreview More popover keeps HTML Open in browser alongside openApps, blocks truncated text download, supports PDF/text blob downloads, steps keyboard focus across button/anchor/switch, avoids switch double-toggle, and closes on logical file switch', async () => {
  // 1. HTML preview with both openApps and onOpenInDefaultApp keeps Open in browser AND editor list.
  const openedApps = []
  let browserOpens = 0
  const htmlView = mount(FilePreview, {
    file: { kind: 'html', name: 'demo.html', path: 'demo.html', root: '/proj-a', size: 64, text: '<p>Hi</p>' },
    openApps: [
      { id: 'cursor', name: 'Cursor' },
      { id: 'vscode', name: 'VS Code' },
    ],
    defaultAppId: 'cursor',
    onOpenInApp: appId => openedApps.push(appId),
    onOpenInDefaultApp: () => { browserOpens += 1 },
  })
  try {
    let tree = htmlView.render()
    tree = openPreviewMore(htmlView, tree)
    const browserBtn = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && /Open in browser/.test(textOf(n)))[0]
    const cursorBtn = all(tree, n => n.type === 'button' && n.props?.['data-app-id'] === 'cursor')[0]
    const vscodeBtn = all(tree, n => n.type === 'button' && n.props?.['data-app-id'] === 'vscode')[0]
    assert.ok(browserBtn, 'Open in browser must still appear for HTML preview when openApps is non-empty')
    assert.ok(cursorBtn && vscodeBtn, 'editor list must also appear alongside Open in browser')
    browserBtn.props.onClick()
    assert.equal(browserOpens, 1)
    tree = openPreviewMore(htmlView, htmlView.render())
    all(tree, n => n.type === 'button' && n.props?.['data-app-id'] === 'vscode')[0].props.onClick()
    assert.deepEqual(openedApps, ['vscode'])
  } finally {
    htmlView.unmount()
  }

  // 2. Truncated large text files must NOT offer lossy Download; complete text files download & revoke Blob URL.
  const truncView = mount(FilePreview, {
    file: { kind: 'code', language: 'text', name: 'huge.log', path: 'huge.log', size: 5_000_000, text: 'partial', truncated: true, hasMore: true },
    onOpenInDefaultApp: () => {},
  })
  try {
    let tree = truncView.render()
    tree = openPreviewMore(truncView, tree)
    assert.equal(all(tree, n => n.props?.role === 'menuitem' && /Download/.test(textOf(n))).length, 0, 'truncated text preview must hide Download')
  } finally {
    truncView.unmount()
  }

  // 3. PDF convertedFrom download uses .pdf extension and revokes temporary Blob URL on timer.
  const prevCreateEl = sandbox.document.createElement
  const prevSetTimeout = sandbox.setTimeout
  const clickedLinks = []
  const timers = []
  createdUrls.length = 0
  revokedUrls.length = 0
  sandbox.document.createElement = (tag) => {
    if (tag === 'a') {
      const link = { href: '', download: '', click() { clickedLinks.push({ href: this.href, download: this.download }) } }
      return link
    }
    return prevCreateEl?.(tag)
  }
  sandbox.setTimeout = (fn) => { timers.push(fn); return timers.length }
  const pdfView = mount(FilePreview, {
    file: { kind: 'pdf', convertedFrom: '.docx', name: 'report.docx', path: 'docs/report.docx', size: 1024, mime: 'application/pdf', base64: Buffer.from('%PDF-1.4').toString('base64') },
  })
  try {
    pdfView.render()
    let tree = pdfView.render()
    tree = openPreviewMore(pdfView, tree)
    const dlBtn = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem' && /Download/.test(textOf(n)))[0]
    assert.ok(dlBtn)
    dlBtn.props.onClick()
    await tick()
    assert.equal(clickedLinks.length, 1)
    assert.equal(clickedLinks[0].download, 'report.pdf')
    assert.ok(clickedLinks[0].href.startsWith('blob:test/'))
    for (const fn of timers.splice(0)) fn()
    assert.ok(revokedUrls.includes(clickedLinks[0].href), 'temporary download Blob URL must be revoked')
  } finally {
    pdfView.unmount()
    sandbox.document.createElement = prevCreateEl
    sandbox.setTimeout = prevSetTimeout
  }

  // 4. Switch row click vs inner Switch button click never double-toggles.
  const toggleCalls = []
  const swView = mount(FilePreview, {
    file: { kind: 'video', name: 'clip.mp4', path: 'clip.mp4', root: '/proj-a', ext: '.mp4', size: 100, mediaUrl: 'api/bot/workspace-media?token=t1' },
    sessionId: 's1',
    botId: 'b1',
    autoRefresh: false,
    onToggleAutoRefresh: next => toggleCalls.push(next),
  })
  try {
    let tree = swView.render()
    tree = openPreviewMore(swView, tree)
    const row = all(tree, n => n.props?.className === 'dsb-pv-menu-switch')[0]
    const swBtn = all(tree, n => n.type === 'button' && n.props?.role === 'switch')[0]
    assert.ok(row && swBtn)
    // Clicking the switch button itself triggers onChange once and row ignores clicks originating from button.
    swBtn.props.onClick()
    row.props.onClick({ target: { closest: sel => (sel === 'button' ? swBtn : null) } })
    assert.deepEqual(toggleCalls, [true], 'clicking Switch button must not double-toggle via row handler')
    // Clicking row text outside button toggles cleanly.
    row.props.onClick({ target: { closest: () => null } })
    assert.deepEqual(toggleCalls, [true, true])

    // 5. Switching to the same relative path under a different root/session/bot closes the More menu.
    tree = swView.render({
      file: { kind: 'video', name: 'clip.mp4', path: 'clip.mp4', root: '/proj-b', ext: '.mp4', size: 100, mediaUrl: 'api/bot/workspace-media?token=t2' },
      sessionId: 's1',
      botId: 'b1',
      autoRefresh: false,
      onToggleAutoRefresh: next => toggleCalls.push(next),
    })
    tree = swView.render({
      file: { kind: 'video', name: 'clip.mp4', path: 'clip.mp4', root: '/proj-b', ext: '.mp4', size: 100, mediaUrl: 'api/bot/workspace-media?token=t2' },
      sessionId: 's1',
      botId: 'b1',
      autoRefresh: false,
      onToggleAutoRefresh: next => toggleCalls.push(next),
    })
    const moreBtnAfter = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'More')[0]
    assert.equal(moreBtnAfter.props['aria-expanded'], false, 'More popover must close when logical file root changes even for identical relative path')
  } finally {
    swView.unmount()
  }

  // 6. stepMenuFocus traverses button menuitems, anchor menuitems, and switch buttons on Arrow/Home/End.
  const focused = []
  const mkItem = id => ({ id, focus() { focused.push(id); sandbox.document.activeElement = this } })
  const itemBtn = mkItem('open-btn')
  const itemLink = mkItem('download-link')
  const itemSwitch = mkItem('auto-switch')
  let lastSelector = ''
  const fakeMenu = {
    querySelectorAll(sel) {
      lastSelector = sel
      return [itemBtn, itemLink, itemSwitch]
    },
  }
  const fakeTrigger = { id: 'trigger' }
  const prevActive = sandbox.document.activeElement
  try {
    sandbox.document.activeElement = fakeTrigger
    const keyEvt = key => ({ key, prevented: false, stopped: false, preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } })
    assert.equal(stepMenuFocus(fakeMenu, keyEvt('ArrowDown'), fakeTrigger), true)
    assert.equal(stepMenuFocus(fakeMenu, keyEvt('ArrowDown'), fakeTrigger), true)
    assert.equal(stepMenuFocus(fakeMenu, keyEvt('ArrowDown'), fakeTrigger), true)
    assert.equal(stepMenuFocus(fakeMenu, keyEvt('Home'), fakeTrigger), true)
    assert.equal(stepMenuFocus(fakeMenu, keyEvt('End'), fakeTrigger), true)
    assert.equal(stepMenuFocus(fakeMenu, keyEvt('ArrowUp'), fakeTrigger), true)
    assert.deepEqual(focused, ['open-btn', 'download-link', 'auto-switch', 'open-btn', 'auto-switch', 'download-link'])
    assert.match(lastSelector, /a\[role\^="menuitem"\]/)
    assert.match(lastSelector, /button\[role="switch"\]/)
  } finally {
    sandbox.document.activeElement = prevActive
  }
})

test('RIGHT_PANE_TAB_SLOT respects optional teamOnly filter and passes visible/active to mounted plugins', () => {
  const seenProps = []
  const entries = [
    {
      id: 'global-tool',
      meta: { label: 'Global Tool' },
      component: (props) => {
        seenProps.push({ id: 'global-tool', visible: props.visible, active: props.active, sessionId: props.sessionId })
        return { type: 'div', props: { children: ['global'] } }
      },
    },
    {
      id: 'team-tool',
      meta: { label: 'Team Tool', teamOnly: true },
      component: (props) => {
        seenProps.push({ id: 'team-tool', visible: props.visible, active: props.active, sessionId: props.sessionId })
        return { type: 'div', props: { children: ['team'] } }
      },
    },
  ]
  const teamItems = buildWorkspacePluginMenuItems(entries, () => {}, { hasSubjectDetails: true })
  assert.deepEqual(teamItems.map(item => item.key), ['plugin:global-tool', 'plugin:team-tool'])
  const classicItems = buildWorkspacePluginMenuItems(entries, () => {}, { hasSubjectDetails: false })
  assert.deepEqual(classicItems.map(item => item.key), ['plugin:global-tool'])
  assert.deepEqual(
    Array.from(buildWorkspaceTabs({ tabs: ['plugin:global-tool', 'plugin:team-tool'], tab: 'plugin:team-tool' }, entries, { hasSubjectDetails: true }), tab => tab.id),
    ['plugin:global-tool', 'plugin:team-tool'],
  )
  assert.deepEqual(
    Array.from(buildWorkspaceTabs({ tabs: ['plugin:global-tool', 'plugin:team-tool'], tab: 'plugin:team-tool' }, entries, { hasSubjectDetails: false }), tab => tab.id),
    ['plugin:global-tool'],
  )

  const registry = createSlotRegistry()
  const disposers = entries.map(entry => registry.register({
    name: RIGHT_PANE_TAB_SLOT,
    id: entry.id,
    meta: entry.meta,
  }, entry.component))
  const team = {
    actions: { openFile() {}, revealFolder() {}, reportError() {} },
    chat: { on: () => () => {} },
    useRoster: sel => sel({ byId: { b1: { id: 'b1' } }, roomsById: {} }),
  }
  const view = mount(WorkspacePaneBody)
  try {
    const activeTree = view.render({
      sessionId: 'b1',
      panel: { tabs: ['plugin:team-tool'], tab: 'plugin:team-tool' },
      team,
      registry,
      visible: true,
    })
    assert.ok(all(activeTree, n => n.props?.['data-plugin-tab'] === 'plugin:team-tool' && n.props?.hidden === false).length === 1)
    const hiddenTree = view.render({
      sessionId: 'b1',
      panel: { tabs: ['plugin:team-tool', 'files'], tab: 'files' },
      team,
      registry,
      visible: true,
    })
    assert.ok(all(hiddenTree, n => n.props?.['data-plugin-tab'] === 'plugin:team-tool' && n.props?.hidden === true).length === 1)
    assert.deepEqual(seenProps.at(0), { id: 'team-tool', visible: true, active: true, sessionId: 'b1' })
    assert.deepEqual(seenProps.at(-1), { id: 'team-tool', visible: false, active: false, sessionId: 'b1' })
    const classicTree = view.render({
      sessionId: 'b1',
      panel: { tabs: ['plugin:team-tool', 'plugin:global-tool'], tab: 'plugin:team-tool' },
      team,
      registry,
      visible: true,
      hasSubjectDetails: false,
    })
    assert.equal(all(classicTree, n => n.props?.['data-plugin-tab'] === 'plugin:team-tool').length, 0)
    assert.equal(all(classicTree, n => n.props?.['data-plugin-tab'] === 'plugin:global-tool' && n.props?.hidden === false).length, 1)
  } finally {
    view.unmount()
    for (const dispose of disposers) dispose()
  }
})

test('FilePreview renders rich multi-format views (document, presentation, notebook, email, archive drill-down, font, JSON tree, JSONL table)', async () => {
  // 1. DocumentPreview (.docx / .epub / .rtf) + RTF Preview/Source toggle
  const docView = mount(FilePreview, {
    file: {
      kind: 'document',
      format: 'rtf',
      previewMode: 'native',
      name: 'memo.rtf',
      path: 'docs/memo.rtf',
      size: 512,
      title: 'Quarterly Memo',
      author: 'Ada',
      text: '{\\rtf1 Hello}',
      blocks: [
        { type: 'heading', level: 1, runs: [{ text: 'Overview' }] },
        { type: 'paragraph', runs: [{ text: 'Important ', bold: true }, { text: 'link', href: 'https://example.com' }] },
        { type: 'list-item', ordered: true, level: 0, runs: [{ text: 'Step 1' }] },
        { type: 'table', rows: [[{ text: 'Key' }, { text: 'Val' }], [{ text: 'A' }, { text: '1' }]] },
        { type: 'image', src: 'data:image/png;base64,AAAA', alt: 'Chart' },
      ],
      notes: [{ id: '1', text: 'Footnote one' }],
      comments: [{ id: 'c1', author: 'Bob', text: 'Nice' }],
    },
  })
  try {
    let tree = docView.render()
    const docText = textOf(tree)
    assert.match(docText, /Quarterly Memo/)
    assert.match(docText, /Overview/)
    assert.match(docText, /Footnote one/)
    assert.match(docText, /Bob:/)
    assert.ok(all(tree, n => n.type === 'a' && n.props?.href === 'https://example.com').length === 1)
    assert.ok(all(tree, n => n.type === 'img' && n.props?.src === 'data:image/png;base64,AAAA').length === 1)
    const srcBtn = all(tree, n => n.type === 'button' && textOf(n) === 'Source')[0]
    assert.ok(srcBtn, 'RTF document with source text exposes Preview/Source toggle')
    srcBtn.props.onClick()
    tree = docView.render()
    assert.match(textOf(tree), /\\rtf1 Hello/)
  } finally {
    docView.unmount()
  }

  // 2. PresentationPreview (.pptx / .odp) slide navigation + hidden badge + notes
  const presView = mount(FilePreview, {
    file: {
      kind: 'presentation',
      format: 'pptx',
      name: 'deck.pptx',
      path: 'deck.pptx',
      size: 2048,
      totalSlides: 2,
      slides: [
        { index: 1, title: 'Intro', items: [{ type: 'text', runs: [{ text: 'Bullet A' }] }], notes: 'Speak slowly' },
        { index: 2, title: 'Appendix', hidden: true, items: [{ type: 'text', runs: [{ text: 'Backup' }] }] },
      ],
    },
  })
  try {
    let tree = presView.render()
    assert.match(textOf(tree), /Slide 1 of 2/)
    assert.match(textOf(tree), /Speak slowly/)
    assert.match(textOf(tree), /Hidden/)
    const nextBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Next slide')[0]
    assert.ok(nextBtn)
    nextBtn.props.onClick()
    tree = presView.render()
    assert.match(textOf(tree), /Slide 2 of 2/)
  } finally {
    presView.unmount()
  }

  // 3. NotebookPreview (.ipynb) + Source toggle
  const nbView = mount(FilePreview, {
    file: {
      kind: 'notebook',
      name: 'demo.ipynb',
      path: 'demo.ipynb',
      size: 1024,
      language: 'python',
      kernelName: 'Python 3',
      totalCells: 2,
      text: '{"cells":[]}',
      cells: [
        { type: 'markdown', source: '# Report' },
        {
          type: 'code',
          executionCount: 3,
          source: 'print(1)',
          outputs: [
            { type: 'stream', name: 'stdout', text: '1\n' },
            { type: 'image', src: 'data:image/png;base64,BBBB' },
            { type: 'error', ename: 'ValueError', evalue: 'bad', traceback: 'ValueError: bad' },
          ],
        },
      ],
    },
  })
  try {
    let tree = nbView.render()
    const nbText = textOf(tree)
    assert.match(nbText, /Python 3/)
    assert.match(nbText, /\[3\]/)
    assert.match(nbText, /ValueError: bad/)
    assert.ok(all(tree, n => n.type === 'img' && n.props?.src === 'data:image/png;base64,BBBB').length === 1)
    const srcBtn = all(tree, n => n.type === 'button' && textOf(n) === 'Source')[0]
    assert.ok(srcBtn)
    srcBtn.props.onClick()
    tree = nbView.render()
    assert.match(textOf(tree), /"cells":\[\]/)
  } finally {
    nbView.unmount()
  }

  // 4. EmailPreview (.eml): falls back to plain text when DOMParser is absent, and renders strict sandbox="" iframe when DOMParser is available
  const emlProps = {
    file: {
      kind: 'email',
      name: 'notice.eml',
      path: 'notice.eml',
      size: 900,
      subject: 'Hello Team',
      from: 'alice@example.com',
      to: 'bob@example.com',
      date: '2026-12-14T09:00:00.000Z',
      html: '<p>HTML body</p><script>alert(1)</script>',
      bodyText: 'Plain body',
      text: 'Subject: Hello Team',
      attachments: [{ name: 'report.pdf', mime: 'application/pdf', size: 4096 }],
    },
  }
  const emlPlainView = mount(FilePreview, emlProps)
  try {
    const tree = emlPlainView.render()
    assert.match(textOf(tree), /Hello Team/)
    assert.match(textOf(tree), /alice@example\.com/)
    assert.match(textOf(tree), /report\.pdf/)
    assert.match(textOf(tree), /Plain body/)
  } finally {
    emlPlainView.unmount()
  }
  const origDomParser = sandbox.DOMParser
  sandbox.DOMParser = class FakeDOMParser {
    parseFromString() {
      const el = {
        tagName: 'HTML',
        attributes: [],
        children: [],
        firstChild: null,
        insertBefore() {},
        appendChild() {},
        querySelectorAll: () => [],
        querySelector: () => null,
        getAttribute: () => null,
        removeAttribute() {},
        setAttribute() {},
        outerHTML: '<html><head></head><body><p>HTML body</p></body></html>',
      }
      return { documentElement: el, head: el, body: el, createElement: () => ({ ...el }), querySelectorAll: () => [] }
    }
  }
  const emlHtmlView = mount(FilePreview, emlProps)
  try {
    const tree = emlHtmlView.render()
    const iframe = all(tree, n => n.type === 'iframe')[0]
    assert.ok(iframe, 'HTML email renders inside an iframe when DOMParser is available')
    assert.equal(iframe.props.sandbox, '', 'email HTML iframe must use empty strict sandbox')
  } finally {
    emlHtmlView.unmount()
    sandbox.DOMParser = origDomParser
  }

  // 5. ArchivePreview with filter, inner entry click -> embedded preview, and Back to archive
  const archiveReads = []
  const archiveEntries = Array.from({ length: 10 }, (_, idx) => ({
    path: idx === 0 ? 'src/main.js' : `docs/file-${idx}.txt`,
    kind: 'file',
    size: 120 + idx,
    previewable: true,
  }))
  const arcView = mount(FilePreview, {
    file: {
      kind: 'archive',
      format: 'ZIP',
      name: 'release.zip',
      path: 'release.zip',
      size: 2048,
      fileCount: 10,
      totalUncompressedSize: 1250,
      entries: archiveEntries,
    },
    onReadArchiveEntry: async (entryPath) => {
      archiveReads.push(entryPath)
      return { kind: 'code', language: 'javascript', name: 'main.js', path: entryPath, size: 120, text: 'console.log("inside zip")' }
    },
  })
  try {
    let tree = arcView.render()
    const filterInput = all(tree, n => n.type === 'input' && n.props?.type === 'search')[0]
    assert.ok(filterInput, 'archive with >8 entries renders filter input')
    filterInput.props.onChange({ target: { value: 'main.js' } })
    tree = arcView.render()
    const rows = all(tree, n => n.props?.role === 'listitem')
    assert.equal(rows.length, 1)
    await rows[0].props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    tree = arcView.render()
    assert.deepEqual(plain(archiveReads), ['src/main.js'])
    assert.match(textOf(tree), /Back to archive/)
    assert.match(textOf(tree), /inside zip/)
    const backBtn = all(tree, n => n.type === 'button' && textOf(n).includes('Back to archive'))[0]
    backBtn.props.onClick()
    tree = arcView.render()
    assert.equal(all(tree, n => n.props?.role === 'listitem').length, 1, 'returning from inner preview preserves archive filter')
    all(tree, n => n.type === 'input' && n.props?.type === 'search')[0].props.onChange({ target: { value: '' } })
    tree = arcView.render()
    assert.equal(all(tree, n => n.props?.role === 'listitem').length, 10)
  } finally {
    arcView.unmount()
  }

  // 6. FontPreview graceful fallback when FontFace API is unavailable and ready specimen when available
  const origFontFace = sandbox.FontFace
  const origFonts = sandbox.document.fonts
  const addedFaces = []
  sandbox.FontFace = class FakeFontFace {
    constructor(family, src) { this.family = family; this.src = src }
    async load() { return this }
  }
  sandbox.document.fonts = {
    add(f) { addedFaces.push(f) },
    delete() {},
  }
  const fontView = mount(FilePreview, {
    file: { kind: 'font', name: 'Inter.woff2', path: 'fonts/Inter.woff2', size: 1024, mime: 'font/woff2', base64: 'd09GMg==' },
  })
  try {
    fontView.render()
    await Promise.resolve()
    await Promise.resolve()
    const tree = fontView.render()
    assert.equal(addedFaces.length, 1)
    assert.match(textOf(tree), /ABCDEFGHIJKLMNOPQRSTUVWXYZ/)
    assert.ok(all(tree, n => n.type === 'input' && n.props?.type === 'text').length === 1)
  } finally {
    fontView.unmount()
    sandbox.FontFace = origFontFace
    sandbox.document.fonts = origFonts
  }

  // 7. JSON Tree + JSONL Table structured previews + Source toggle
  assert.ok(tryParseJsonPreview('{"a":{"b":1}}'))
  assert.equal(tryParseJsonPreview('not-json'), null)
  const jsonlParsed = parseJsonlTable('{"id":1,"name":"Ada"}\n{"id":2,"name":"Grace"}')
  assert.deepEqual(plain(jsonlParsed.headers), ['id', 'name'])
  assert.equal(jsonlParsed.rows.length, 2)

  const jsonView = mount(FilePreview, {
    file: { kind: 'code', language: 'json', ext: '.json', name: 'pkg.json', path: 'pkg.json', size: 40, text: '{"name":"ds-bot","nested":{"ok":true}}' },
  })
  try {
    let tree = jsonView.render()
    assert.match(textOf(tree), /Expand all/)
    assert.match(textOf(tree), /Collapse all/)
    const srcBtn = all(tree, n => n.type === 'button' && textOf(n) === 'Source')[0]
    srcBtn.props.onClick()
    tree = jsonView.render()
    assert.equal(all(tree, n => n.type === 'button' && textOf(n) === 'Expand all').length, 0)
  } finally {
    jsonView.unmount()
  }

  const jsonlView = mount(FilePreview, {
    file: { kind: 'code', language: 'json', ext: '.jsonl', name: 'events.jsonl', path: 'events.jsonl', size: 60, text: '{"ev":"start","ms":12}\n{"ev":"done","ms":44}' },
  })
  try {
    const tree = jsonlView.render()
    const headers = all(tree, n => n.type === 'th').map(textOf)
    assert.ok(headers.includes('ev') && headers.includes('ms'))
  } finally {
    jsonlView.unmount()
  }
})

test('FilePreview renders BinaryInspectorPreview hex dump, streamed mediaUrl PDF/image, encoding & decompressedFrom banners, and downloadUrl in More menu', async () => {
  // 1. BinaryInspectorPreview with detectedType + hexPreview preserves Open in app & Show in folder
  let opened = 0
  let revealed = 0
  const binView = mount(FilePreview, {
    file: {
      kind: 'binary',
      name: 'mod.wasm',
      path: 'mod.wasm',
      size: 4096,
      detectedType: 'WebAssembly binary',
      downloadUrl: 'api/bot/workspace-media?token=dl1&download=1',
      hexPreview: {
        shownBytes: 16,
        rows: [{ offset: '00000000', hex: '00 61 73 6d 01 00 00 00  01 02 03 04 05 06 07 08', ascii: '.asm............' }],
      },
    },
    onOpenInDefaultApp: () => { opened += 1 },
    onRevealInFolder: () => { revealed += 1 },
  })
  try {
    let tree = binView.render()
    assert.match(textOf(tree), /WebAssembly binary/)
    assert.match(textOf(tree), /00000000/)
    assert.match(textOf(tree), /\.asm/)
    const openBtn = all(tree, n => n.type === 'button' && textOf(n).includes('Open in app'))[0]
    const revealBtn = all(tree, n => n.type === 'button' && textOf(n).includes('Show in folder'))[0]
    openBtn.props.onClick()
    revealBtn.props.onClick()
    assert.equal(opened, 1)
    assert.equal(revealed, 1)
    // Verify More menu exposes streaming downloadUrl anchor
    tree = openPreviewMore(binView, tree)
    const dlLink = all(tree, n => n.type === 'a' && n.props?.href === 'api/bot/workspace-media?token=dl1&download=1')[0]
    assert.ok(dlLink, 'More menu must use streaming downloadUrl when present')
  } finally {
    binView.unmount()
  }

  // 2. Streamed large PDF (mediaUrl without base64) fetches into a same-origin blob: URL and revokes on unmount
  const origFetch = sandbox.fetch
  const beforeCreated = createdUrls.length
  const beforeRevoked = revokedUrls.length
  sandbox.fetch = async (url) => ({
    ok: true,
    blob: async () => new Blob(['%PDF-1.7'], { type: 'application/pdf' }),
    url,
  })
  const pdfView = mount(FilePreview, {
    file: { kind: 'pdf', name: 'huge.pdf', path: 'huge.pdf', size: 25 * 1024 * 1024, mime: 'application/pdf', mediaUrl: 'api/bot/workspace-media?token=pdf1' },
  })
  try {
    pdfView.render()
    await new Promise(resolve => setImmediate(resolve))
    const tree = pdfView.render()
    const iframe = all(tree, n => n.type === 'iframe')[0]
    assert.ok(iframe, 'streamed PDF renders inside iframe once fetched to blob URL')
    assert.ok(iframe.props.src.startsWith('blob:test/'), 'streamed PDF iframe must use blob: URL for Electron frame guard')
    assert.equal(createdUrls.length, beforeCreated + 1)
  } finally {
    pdfView.unmount()
    sandbox.fetch = origFetch
  }
  assert.equal(revokedUrls.length, beforeRevoked + 1, 'streamed PDF blob URL must be revoked on unmount')

  // 3. Streamed large image (mediaUrl without base64) renders img with mediaUrl
  const imgView = mount(FilePreview, {
    file: { kind: 'image', name: 'pano.png', path: 'pano.png', size: 22 * 1024 * 1024, mime: 'image/png', mediaUrl: 'api/bot/workspace-media?token=img1' },
  })
  try {
    const tree = imgView.render()
    const img = all(tree, n => n.type === 'img')[0]
    assert.ok(img)
    assert.equal(img.props.src, 'api/bot/workspace-media?token=img1')
  } finally {
    imgView.unmount()
  }

  // 4. Encoding badge & decompressedFrom banner render on decoded/decompressed files; truncated with hasMore:false hides Load more button
  const encView = mount(FilePreview, {
    file: { kind: 'text', name: 'notes.log.gz', path: 'notes.log.gz', size: 128, text: 'hello', encoding: 'gb18030', decompressedFrom: '.gz', truncated: true, hasMore: false },
    onLoadMore: () => { throw new Error('must not trigger Load more when hasMore is false') },
  })
  try {
    const tree = encView.render()
    const txt = textOf(tree)
    assert.match(txt, /GB18030/)
    assert.match(txt, /Decompressed from GZ/)
    assert.match(txt, /File truncated for preview/)
    assert.equal(all(tree, n => n.type === 'button' && textOf(n).includes('Load more')).length, 0, 'truncated file with hasMore:false must not show Load more')
  } finally {
    encView.unmount()
  }

  // 5. JsonTreePreview surfaces 2000-node cap notice via pure useMemo and avoids path collision between "a.b" and { a: { b: ... } }
  const bigJson = {}
  for (let i = 0; i < 2050; i += 1) bigJson[`k${i}`] = i
  const bigJsonView = mount(FilePreview, {
    file: { kind: 'code', language: 'json', ext: '.json', name: 'big.json', path: 'big.json', size: 30_000, text: JSON.stringify(bigJson) },
  })
  try {
    const tree = bigJsonView.render()
    assert.match(textOf(tree), /Showing first 2000 nodes/, 'JsonTreePreview must report node cap accurately')
  } finally {
    bigJsonView.unmount()
  }

  const collisionJson = { 'a.b': { flat: 1 }, a: { b: { nested: 2 } } }
  const colView = mount(FilePreview, {
    file: { kind: 'code', language: 'json', ext: '.json', name: 'col.json', path: 'col.json', size: 64, text: JSON.stringify(collisionJson) },
  })
  try {
    let tree = colView.render()
    // Expand all first so both "a.b" and "a" -> "b" are open
    all(tree, n => n.type === 'button' && textOf(n) === 'Expand all')[0].props.onClick()
    tree = colView.render()
    assert.match(textOf(tree), /flat/)
    assert.match(textOf(tree), /nested/)
    // Collapse only the flat key "a.b"
    const abBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-pv-json-toggle' && textOf(n).trim().startsWith('a.b:'))[0]
    assert.ok(abBtn)
    abBtn.props.onClick()
    tree = colView.render()
    assert.doesNotMatch(textOf(tree), /flat/)
    assert.match(textOf(tree), /nested/, 'collapsing key "a.b" must not collapse nested a -> b')
  } finally {
    colView.unmount()
  }

  // 6. Round 2 hardening: NotebookCodeCell caps rendered lines before DOM creation, and streamed PDF does not re-fetch on fresh onReload callback
  const bigNbView = mount(FilePreview, {
    file: {
      kind: 'notebook',
      name: 'many-lines.ipynb',
      path: 'many-lines.ipynb',
      size: 2000,
      language: 'python',
      totalCells: 1,
      cells: [{ type: 'code', executionCount: 1, source: Array.from({ length: 1000 }, (_, i) => `x = ${i}`).join('\n') }],
    },
  })
  try {
    const tree = bigNbView.render()
    const lineDivs = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pv-nb-code-line')
    assert.equal(lineDivs.length, 400, 'NotebookCodeCell must cap rendered line divs at MAX_NOTEBOOK_CELL_LINES')
    assert.match(textOf(tree), /Showing first 400 of 1000/)
  } finally {
    bigNbView.unmount()
  }

  let fetchCalls = 0
  const savedFetch = sandbox.fetch
  sandbox.fetch = async () => {
    fetchCalls += 1
    return { ok: true, blob: async () => new Blob(['%PDF-1.7'], { type: 'application/pdf' }) }
  }
  const stablePdfFile = { kind: 'pdf', name: 'stable.pdf', path: 'stable.pdf', size: 25 * 1024 * 1024, mime: 'application/pdf', mediaUrl: 'api/bot/workspace-media?token=stable-pdf' }
  const stablePdfView = mount(FilePreview, { file: stablePdfFile, onReload: () => {} })
  try {
    stablePdfView.render()
    await new Promise(resolve => setImmediate(resolve))
    stablePdfView.render({ file: stablePdfFile, onReload: () => {} })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fetchCalls, 1, 'parent re-render with a fresh onReload callback must not re-fetch streamed PDF')
  } finally {
    stablePdfView.unmount()
    sandbox.fetch = savedFetch
  }
})

test('Outside-workspace file preview shows Outside workspace badge, skips watch/Open-in-App, supports reveal & relative links, and renders failed path on protected-data refusal', async () => {
  // 1. resolveRelativePreviewPath preserves POSIX, Windows, and ~/ roots, and confines outside ../ traversal.
  assert.equal(resolveRelativePreviewPath('./sibling.md', '/var/demo/notes'), '/var/demo/notes/sibling.md')
  assert.equal(resolveRelativePreviewPath('../other.md', '/var/demo/notes'), '/var/demo/other.md')
  assert.equal(resolveRelativePreviewPath('../../../../etc/hosts', '/tmp'), '/etc/hosts')
  assert.equal(resolveRelativePreviewPath('./a.md', '/'), '/a.md')
  assert.equal(resolveRelativePreviewPath('../other.md', 'C:/work/demo/notes'), 'C:/work/demo/other.md')
  assert.equal(resolveRelativePreviewPath('../../../other.md', 'C:/notes'), 'C:/other.md')
  assert.equal(resolveRelativePreviewPath('~/docs/a.md', '/var/demo/notes'), '~/docs/a.md')
  assert.equal(resolveRelativePreviewPath('./sibling.md', '/var/demo/notes', { confineToBase: true }), '/var/demo/notes/sibling.md')
  assert.equal(resolveRelativePreviewPath('../secret.txt', '/var/demo/notes', { confineToBase: true }), '../secret.txt')
  assert.equal(resolveRelativePreviewPath('sub/../../secret.txt', '/var/demo/notes', { confineToBase: true }), '../secret.txt')
  assert.equal(resolveRelativePreviewPath('~/docs/a.md', '/var/demo/notes', { confineToBase: true }), '~/docs/a.md')

  const calls = []
  sandbox.__testCall = async (endpoint, body) => {
    calls.push({ endpoint, body })
    if (endpoint === 'workspace-read' && body.path === '/outside/notes/guide.md') {
      return {
        kind: 'markdown',
        name: 'guide.md',
        path: '/outside/notes/guide.md',
        root: null,
        outsideWorkspace: true,
        size: 42,
        text: '# Outside Guide\nRead [sibling](./sibling.md)\n',
      }
    }
    if (endpoint === 'workspace-read' && body.path === '/outside/notes/sibling.md') {
      return {
        kind: 'markdown',
        name: 'sibling.md',
        path: '/outside/notes/sibling.md',
        root: null,
        outsideWorkspace: true,
        size: 16,
        text: '# Sibling Note\n',
      }
    }
    if (endpoint === 'workspace-read' && body.path === '../escape.txt') {
      throw Object.assign(new Error('Path is outside the active workspace'), { code: 'bot/refused' })
    }
    if (endpoint === 'workspace-read' && body.path === '~/home-note.md') {
      return {
        kind: 'markdown',
        name: 'home-note.md',
        path: '/var/demo/home-note.md',
        root: null,
        outsideWorkspace: true,
        size: 14,
        text: '# Home Note\n',
      }
    }
    if (endpoint === 'workspace-read' && body.path === '/var/demo/.dsh/bot/secrets.json') {
      throw Object.assign(new Error('Path is inside protected data'), { code: 'bot/refused' })
    }
    if (endpoint === 'workspace-read' && body.path === '/outside/folder') {
      return {
        kind: 'dir',
        name: 'folder',
        path: '/outside/folder',
        root: null,
        outsideWorkspace: true,
      }
    }
    if (endpoint === 'workspace-open') return { ok: true, action: body.action, path: body.path, outsideWorkspace: true }
    return {}
  }

  const team = createTeam()
  team.actions.openSession('b1')
  team.actions.openFile({ path: '/outside/notes/guide.md', sessionId: 'b1' })

  const uiProbe = mount(() => ({ type: 'probe', props: team.hooks.useUi(s => s.rightPanel) }), {})
  const body = mount(WorkspacePaneBody, { sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
  try {
    body.render()
    await tick()
    let tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })

    // Outside workspace badge + full path are visible, and zero workspace-watch RPCs were sent.
    const outsideBadge = all(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('dsb-pv-badge-outside'))[0]
    assert.ok(outsideBadge, 'outside-workspace preview must render the Outside workspace badge')
    assert.equal(textOf(outsideBadge), 'Outside workspace')
    const pathEl = all(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('dsb-pv-path'))[0]
    assert.equal(pathEl?.props?.title, '/outside/notes/guide.md')
    assert.equal(calls.some(c => c.endpoint === 'workspace-watch'), false, 'outside-workspace preview must not call workspace-watch')

    // Show in folder is available and dispatches workspace-open(reveal) without root/expectedRoot.
    const revealBtn = all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Show in folder')[0]
    assert.ok(revealBtn, 'Show in folder must remain enabled for outside-workspace previews')
    revealBtn.props.onClick()
    await tick()
    const revealCall = calls.find(c => c.endpoint === 'workspace-open')
    assert.ok(revealCall)
    assert.equal(revealCall.body.action, 'reveal')
    assert.equal(revealCall.body.path, '/outside/notes/guide.md')
    assert.equal(revealCall.body.root, undefined)
    assert.equal(revealCall.body.expectedRoot, undefined)

    // Auto-refresh and Open in app are absent from the More menu, while Download stays available.
    tree = openPreviewMore(body, tree)
    assert.equal(all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Auto-refresh').length, 0)
    assert.equal(all(tree, n => n.type === 'button' && /Open in app/.test(textOf(n))).length, 0)
    assert.equal(all(tree, n => n.type === 'button' && /Download/.test(textOf(n))).length, 1)

    // workspace-changed events on the Bot's workspace never flag an outside-workspace preview as Updated.
    team.chat.emit('workspace-changed', { root: '/repo', overflow: true, paths: [] })
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    assert.equal(all(tree, n => n.type === 'button' && /Updated · Reload/.test(textOf(n))).length, 0)

    // Relative Markdown link inside an outside-workspace file resolves within baseDir, keeps ~/ verbatim,
    // and keeps escaping ../ traversal relative so Host enforces its relative-traversal refusal.
    const mdNode = all(tree, n => typeof n.props?.onOpenFile === 'function' && n.props?.text?.includes('./sibling.md'))[0]
    assert.ok(mdNode, 'MarkdownText must receive onOpenFile handler')
    mdNode.props.onOpenFile('../escape.txt')
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    assert.equal(calls.some(c => c.endpoint === 'workspace-read' && c.body.path === '../escape.txt'), true, 'escaping ../ link in outside markdown must stay relative instead of turning into an unrooted absolute path')
    mdNode.props.onOpenFile('~/home-note.md')
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    assert.equal(calls.some(c => c.endpoint === 'workspace-read' && c.body.path === '~/home-note.md'), true, '~/ link in markdown must be passed verbatim to Host')
    mdNode.props.onOpenFile('./sibling.md')
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    assert.equal(calls.some(c => c.endpoint === 'workspace-read' && c.body.path === '/outside/notes/sibling.md' && c.body.root === undefined), true)
    assert.match(textOf(tree), /Sibling Note/)

    // Protected-data refusal shows the error + requested path without Retry / Reveal / Open actions.
    team.actions.openFile({ path: '/var/demo/.dsh/bot/secrets.json', sessionId: 'b1' })
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    assert.match(textOf(tree), /Path is inside protected data/)
    const errPathEl = all(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('dsb-rp-error-path')).at(-1)
    assert.equal(errPathEl?.props?.title, '/var/demo/.dsh/bot/secrets.json')
    assert.equal(all(tree, n => n.type === 'button' && textOf(n) === 'Retry').length, 0)
    assert.equal(all(tree, n => n.type === 'button' && /Show in folder/.test(textOf(n))).length, 0)
    assert.equal(all(tree, n => n.type === 'button' && /Open in app/.test(textOf(n))).length, 0)

    // Opening an outside-workspace folder path without trailing slash closes the preview tab and
    // reveals it in the OS file manager via workspace-open(action: 'reveal') rather than Files tree.
    const opensBeforeDir = calls.filter(c => c.endpoint === 'workspace-open').length
    team.actions.openFile({ path: '/outside/folder', sessionId: 'b1' })
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    const afterDirOpens = calls.filter(c => c.endpoint === 'workspace-open')
    assert.equal(afterDirOpens.length, opensBeforeDir + 1)
    assert.equal(afterDirOpens.at(-1).body.action, 'reveal')
    assert.equal(afterDirOpens.at(-1).body.path, '/outside/folder')
    assert.equal(afterDirOpens.at(-1).body.root, undefined)
    assert.equal(uiProbe.render().props.tabs.some(tab => tab.path === '/outside/folder'), false)
  } finally {
    body.unmount()
    uiProbe.unmount()
  }
})

test('Open absolute file preview re-evaluates outsideWorkspace badge, watch registration, and Open-in-App bidirectionally when extraDirs change', async () => {
  let extraDirs = []
  const calls = []
  let watchSeq = 0
  const prevDesktopApi = sandbox.window.dsBotDesktop
  sandbox.window.dsBotDesktop = { openInApp: async () => ({ ok: true }) }
  sandbox.__testCall = async (endpoint, body) => {
    calls.push({ endpoint, body })
    if (endpoint === 'workspace-read' && body.path === '/extra-proj/guide.md') {
      const inside = extraDirs.includes('/extra-proj')
      return inside
        ? {
          kind: 'markdown',
          name: 'guide.md',
          path: 'guide.md',
          root: '/extra-proj',
          size: 24,
          text: '# Extra Guide\n',
        }
        : {
          kind: 'markdown',
          name: 'guide.md',
          path: '/extra-proj/guide.md',
          root: null,
          outsideWorkspace: true,
          size: 24,
          text: '# Extra Guide\n',
        }
    }
    if (endpoint === 'workspace-watch') {
      watchSeq += 1
      return { watchId: `w-${watchSeq}`, root: body.root || '/extra-proj' }
    }
    if (endpoint === 'workspace-unwatch') return { ok: true, removed: true }
    return {}
  }

  const baseTeam = createTeam()
  const makeRoster = () => ({
    byId: { b1: { id: 'b1', name: 'Chief', sessionId: 'b1', workDir: '/repo', extraDirs: [...extraDirs] } },
    roomsById: {},
    bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1', workDir: '/repo', extraDirs: [...extraDirs] }],
    rooms: [],
  })
  const team = {
    ...baseTeam,
    useRoster: (selector = s => s) => selector(makeRoster()),
  }
  baseTeam.actions.openSession('b1')
  baseTeam.actions.openFile({ path: '/extra-proj/guide.md', sessionId: 'b1' })

  const uiProbe = mount(() => ({ type: 'probe', props: baseTeam.hooks.useUi(s => s.rightPanel) }), {})
  const body = mount(WorkspacePaneBody, { sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
  try {
    // 1. Initially outside workspace: badge shown, no watch registered, Open in app hidden.
    body.render()
    await tick()
    let tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('dsb-pv-badge-outside')).length, 1)
    assert.equal(calls.filter(c => c.endpoint === 'workspace-watch').length, 0)
    tree = openPreviewMore(body, tree)
    assert.equal(all(tree, n => n.type === 'button' && /Open in app/.test(textOf(n))).length, 0)

    // 2. Add `/extra-proj` to extraDirs -> folderScopeKey changes -> silently re-reads -> badge hides, watch registers, Open in app appears.
    extraDirs = ['/extra-proj']
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('dsb-pv-badge-outside')).length, 0, 'badge must clear when folder enters extraDirs')
    assert.equal(calls.filter(c => c.endpoint === 'workspace-watch').length, 1, 'watch must register once file enters workspace')
    tree = openPreviewMore(body, tree)
    assert.equal(all(tree, n => n.type === 'button' && /Open in app/.test(textOf(n))).length, 1, 'Open in app must appear once file enters workspace')

    // 3. Remove `/extra-proj` from extraDirs -> folderScopeKey changes again -> silently re-reads -> badge returns, watch unwatches, Open in app hides.
    extraDirs = []
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    assert.equal(all(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('dsb-pv-badge-outside')).length, 1, 'badge must return when folder leaves extraDirs')
    assert.ok(calls.some(c => c.endpoint === 'workspace-unwatch' && c.body.watchId === 'w-1'), 'watch must be torn down when file leaves workspace')
    tree = openPreviewMore(body, tree)
    assert.equal(all(tree, n => n.type === 'button' && /Open in app/.test(textOf(n))).length, 0, 'Open in app must hide when file leaves workspace')

    // 4. Rooted preview tab whose explicit `root` is removed from extraDirs shows permission refusal without Retry / Show in folder / Open in app.
    extraDirs = ['/extra-proj']
    const prevTestCall = sandbox.__testCall
    sandbox.__testCall = async (endpoint, body) => {
      if (endpoint === 'workspace-read' && body.root === '/extra-proj') {
        calls.push({ endpoint, body })
        if (!extraDirs.includes('/extra-proj')) {
          throw Object.assign(new Error('Workspace folder is not allowed for this session'), { code: 'bot/refused' })
        }
        return { kind: 'markdown', name: 'rooted.md', path: 'rooted.md', root: '/extra-proj', size: 12, text: '# Rooted\n' }
      }
      return prevTestCall(endpoint, body)
    }
    baseTeam.actions.openFile({ path: 'rooted.md', root: '/extra-proj', sessionId: 'b1' })
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    assert.match(textOf(tree), /Rooted/)

    extraDirs = []
    body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    await tick()
    tree = body.render({ sessionId: 'b1', panel: uiProbe.render().props, team, visible: true })
    assert.match(textOf(tree), /Workspace folder is not allowed for this session/)
    assert.equal(all(tree, n => n.type === 'button' && textOf(n) === 'Retry').length, 0, 'revoked explicit root refusal must hide Retry')
    assert.equal(all(tree, n => n.type === 'button' && /Show in folder/.test(textOf(n))).length, 0, 'revoked explicit root refusal must hide Show in folder')
    assert.equal(all(tree, n => n.type === 'button' && /Open in app/.test(textOf(n))).length, 0, 'revoked explicit root refusal must hide Open in app')
  } finally {
    body.unmount()
    uiProbe.unmount()
    if (prevDesktopApi === undefined) delete sandbox.window.dsBotDesktop
    else sandbox.window.dsBotDesktop = prevDesktopApi
  }
})

test('R4 P1: string-form openFile stamps active Bot sessionId/botId and WorkspacePaneBody never forges data-bt-session on unowned preview entries', async () => {
  const prevCall = sandbox.__testCall
  const rosterSnap = {
    bots: [
      { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/work/private' },
      { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', private: false, workDir: '/work/public' },
    ],
    byId: {
      'bot-priv': { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/work/private' },
      'bot-pub': { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', private: false, workDir: '/work/public' },
    },
    rooms: [],
    roomsById: {},
  }
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      return {
        revision: 1,
        mainBotId: 'bot-pub',
        bots: rosterSnap.bots,
        rooms: [],
      }
    }
    if (endpoint === 'workspace-read') {
      return { kind: 'text', name: 'notes.md', path: '/outside/notes.md', size: 12, text: 'hello world' }
    }
    return {}
  }
  const baseTeam = createTeam()
  const uiProbe = mount(() => ({ type: 'probe', props: baseTeam.hooks.useUi(s => s.rightPanel) }), {})
  let body = null
  try {
    await baseTeam.actions.refreshLocale()
    baseTeam.actions.openSession('bot-priv')
    // String-form openFile must stamp the currently active chat's sessionId and owning botId.
    baseTeam.actions.openFile('/outside/notes.md')
    const rp = uiProbe.render().props
    const entry = rp.previews[rp.tab]
    assert.equal(entry.sessionId, 'bot-priv')
    assert.equal(entry.botId, 'bot-priv')
    assert.equal(rp.fileSessionId, 'bot-priv')
    assert.equal(rp.fileBotId, 'bot-priv')

    // Legacy unowned preview entry (sessionId: null, botId: null) rendered under bot-pub's WorkspacePaneBody
    // MUST NOT have data-bt-session forged from WorkspacePaneBody's sessionId prop!
    const legacyPanel = {
      tabs: ['preview:/outside/legacy.md', 'preview:/outside/owned.md'],
      tab: 'preview:/outside/legacy.md',
      previews: {
        'preview:/outside/legacy.md': { id: 'preview:/outside/legacy.md', path: '/outside/legacy.md', sessionId: null, botId: null },
        'preview:/outside/owned.md': { id: 'preview:/outside/owned.md', path: '/outside/owned.md', sessionId: 'bot-pub', botId: 'bot-pub' },
      },
    }
    const team = { ...baseTeam, useRoster: (selector = s => s) => selector(rosterSnap) }
    body = mount(WorkspacePaneBody, { sessionId: 'bot-pub', panel: legacyPanel, team, visible: true })
    const tree = body.render()
    const panes = all(tree, n => typeof n.props?.['data-preview-tab'] === 'string')
    const legacyPane = panes.find(n => n.props['data-preview-tab'] === 'preview:/outside/legacy.md')
    const ownedPane = panes.find(n => n.props['data-preview-tab'] === 'preview:/outside/owned.md')
    assert.ok(legacyPane, 'legacy preview pane rendered')
    assert.equal(legacyPane.props['data-bt-session'], undefined, 'unowned preview pane must NOT forge current sessionId')
    assert.equal(legacyPane.props['data-bt-bot'], undefined, 'unowned preview pane must NOT forge current botId')
    assert.ok(ownedPane, 'owned preview pane rendered')
    assert.equal(ownedPane.props['data-bt-session'], 'bot-pub')
    assert.equal(ownedPane.props['data-bt-bot'], 'bot-pub')

    // Relative openFile stores resolvedRoot (while keeping root: null for primary host resolution),
    // and switching to bot-pub + opening a same-path preview scopes matchedExisting by (sessionId, botId)
    // and never carries over bot-priv's botId, root, or fallback onto bot-pub's entry.
    baseTeam.actions.openSession('bot-priv')
    const privFallback = () => {}
    baseTeam.actions.openFile({ path: 'notes.md', onUnavailable: privFallback })
    const rpPrivRel = uiProbe.render().props
    const privRelEntry = rpPrivRel.previews[rpPrivRel.tab]
    assert.equal(privRelEntry.root, null, 'relative openFile keeps root null for primary workspace resolution')
    assert.equal(privRelEntry.resolvedRoot, '/work/private', 'relative openFile records effectiveRoot in resolvedRoot')
    assert.equal(rpPrivRel.fileRoot, null)
    assert.equal(rpPrivRel.fileResolvedRoot, '/work/private', 'syncActivePreviewFields must mirror resolvedRoot into fileResolvedRoot')
    assert.equal(privRelEntry.sessionId, 'bot-priv')
    assert.equal(privRelEntry.botId, 'bot-priv')
    assert.equal(privRelEntry.fallback, privFallback)

    baseTeam.actions.openFile({ path: '/shared/common.md', root: '/work/private', onUnavailable: privFallback })
    const rpPrivAbs = uiProbe.render().props
    const sharedTabId = rpPrivAbs.tab
    assert.equal(rpPrivAbs.previews[sharedTabId].sessionId, 'bot-priv')
    assert.equal(rpPrivAbs.previews[sharedTabId].root, '/work/private')

    // Opening the same canonical absolute path for a different explicit owner while bot-priv's
    // entry still occupies `preview:/shared/common.md` MUST allocate a distinct owner-scoped tabId
    // instead of clobbering bot-priv's preview entry, and subsequent calls reuse it.
    baseTeam.actions.openFile({ path: '/shared/common.md', sessionId: 'bot-pub', botId: 'bot-pub' })
    const rpCollision = uiProbe.render().props
    const pubScopedTabId = rpCollision.tab
    assert.notEqual(pubScopedTabId, sharedTabId, 'occupiedByOther must allocate a distinct owner-scoped tabId for absolute canonical paths')
    assert.equal(rpCollision.previews[sharedTabId]?.sessionId, 'bot-priv', 'existing bot-priv absolute preview entry must remain intact')
    assert.equal(rpCollision.previews[sharedTabId]?.root, '/work/private')
    assert.equal(rpCollision.previews[pubScopedTabId]?.sessionId, 'bot-pub')
    assert.equal(rpCollision.previews[pubScopedTabId]?.botId, 'bot-pub')
    assert.equal(rpCollision.previews[pubScopedTabId]?.root, null)
    baseTeam.actions.openFile({ path: '/shared/common.md', sessionId: 'bot-pub', botId: 'bot-pub', line: 12 })
    const rpCollisionReuse = uiProbe.render().props
    assert.equal(rpCollisionReuse.tab, pubScopedTabId, 'matchedExisting must reuse the owner-scoped absolute tabId')
    assert.equal(rpCollisionReuse.previews[pubScopedTabId]?.line, 12)

    baseTeam.actions.openSession('bot-pub')
    baseTeam.actions.openFile('/shared/common.md')
    const rpPubAbs = uiProbe.render().props
    const pubAbsEntry = rpPubAbs.previews[rpPubAbs.tab]
    assert.equal(pubAbsEntry.sessionId, 'bot-pub')
    assert.equal(pubAbsEntry.botId, 'bot-pub')
    assert.equal(pubAbsEntry.root, null, 'must not inherit bot-priv root across session owners')
    assert.equal(pubAbsEntry.fallback, null, 'must not inherit bot-priv fallback across session owners')

    // saveSessionWorkspace & loadSavedWorkspaceMap must persist and restore resolvedRoot across
    // session switches and full app reloads (recreating createTeam from localStorage).
    baseTeam.actions.openSession('bot-priv')
    const rpPrivAfterSwitch = uiProbe.render().props
    const switchedRelEntry = Object.values(rpPrivAfterSwitch.previews).find(p => p.path === 'notes.md')
    assert.equal(switchedRelEntry?.resolvedRoot, '/work/private', 'resolvedRoot must survive switching sessions via saveSessionWorkspace')

    const persistedRaw = storageMap.get('dsb.workspace.tabs.v1')
    assert.ok(persistedRaw, 'workspace tabs should be persisted to localStorage')
    const persisted = JSON.parse(persistedRaw)
    const savedPrivRel = Object.values(persisted['bot-priv']?.previews ?? {}).find(p => p.path === 'notes.md')
    assert.equal(savedPrivRel?.root, null)
    assert.equal(savedPrivRel?.resolvedRoot, '/work/private', 'saveSessionWorkspace must persist resolvedRoot')

    const reloadedTeam = createTeam()
    const reloadedProbe = mount(() => ({ type: 'probe', props: reloadedTeam.hooks.useUi(s => s.rightPanel) }), {})
    try {
      await reloadedTeam.actions.refreshLocale()
      reloadedTeam.actions.openFiles()
      reloadedTeam.actions.openSession('bot-priv')
      const rpReloaded = reloadedProbe.render().props
      const reloadedRelEntry = Object.values(rpReloaded.previews).find(p => p.path === 'notes.md')
      assert.equal(reloadedRelEntry?.root, null)
      assert.equal(reloadedRelEntry?.resolvedRoot, '/work/private', 'resolvedRoot must survive reload via loadSavedWorkspaceMap')
    } finally {
      reloadedProbe.unmount()
    }
  } finally {
    body?.unmount()
    uiProbe.unmount()
    sandbox.__testCall = prevCall
  }
})

test('peek collapse clears across session switches and persists restored from.tab before closing', async () => {
  const prevCall = sandbox.__testCall
  storageMap.clear()
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'state') {
      return {
        revision: 1,
        modelsKey: 'm1',
        mainBotId: 'b1',
        bots: [
          { id: 'b1', name: 'Alpha', sessions: ['b1'], workDir: '/repo/a' },
          { id: 'b2', name: 'Beta', sessions: ['b2'], workDir: '/repo/b' },
        ],
        rooms: [],
      }
    }
    return {}
  }
  const team = createTeam()
  const probe = mount(() => ({
    type: 'probe',
    props: team.hooks.useUi(s => ({ details: s.details, view: s.view, rightPanel: s.rightPanel })),
  }), {})
  try {
    await team.actions.refreshLocale()
    team.actions.openSession('b1')

    // 1. Open Files + two previews on b1, select the first preview, then close the panel.
    team.actions.openFiles()
    team.actions.openFile('README.md')
    const readmePreviewId = probe.render().props.rightPanel.tab
    team.actions.openFile('docs/guide.md')
    const guidePreviewId = probe.render().props.rightPanel.tab
    team.actions.setRightPanelTab(readmePreviewId)
    team.actions.closePanel()
    assert.equal(probe.render().props.details, null)

    // 2. Peek a third file over b1's closed panel, then close that peeked preview tab:
    // panel collapses and localStorage persists restored `from.tab` (readmePreviewId), not last tab (guidePreviewId).
    team.actions.openFile('src/app.js')
    const appPreviewId = probe.render().props.rightPanel.tab
    assert.equal(probe.render().props.rightPanel.peek, appPreviewId)
    team.actions.closeWorkspaceTab(appPreviewId)
    assert.equal(probe.render().props.details, null, 'closing peeked file collapses panel back')
    const savedAfterCollapse = JSON.parse(storageMap.get('dsb.workspace.tabs.v1') || '{}')
    assert.equal(savedAfterCollapse.b1?.tab, readmePreviewId, 'peek collapse must persist restored from.tab to localStorage')
    assert.deepEqual(savedAfterCollapse.b1?.tabs, [readmePreviewId, guidePreviewId])

    // Reloading a fresh team instance and switching into b1 with the panel open restores readmePreviewId.
    const reloaded = createTeam()
    const reloadedProbe = mount(() => ({
      type: 'probe',
      props: reloaded.hooks.useUi(s => ({ details: s.details, view: s.view, rightPanel: s.rightPanel })),
    }), {})
    try {
      await reloaded.actions.refreshLocale()
      reloaded.actions.openSession('b2')
      reloaded.actions.openFiles()
      reloaded.actions.openSession('b1')
      assert.equal(reloadedProbe.render().props.rightPanel?.tab, readmePreviewId)
    } finally {
      reloadedProbe.unmount()
    }

    // 3. Peek state on b1 must NEVER leak into b2 after switching sessions.
    team.actions.openSession('b1')
    team.actions.openFile('src/app.js')
    assert.equal(probe.render().props.rightPanel.peek, appPreviewId)
    team.actions.openSession('b2')
    const b2Snap = probe.render().props
    assert.equal(b2Snap.rightPanel?.peek ?? null, null, 'switching sessions must clear b1 peek')
    assert.equal(b2Snap.rightPanel?.peekFrom ?? null, null, 'switching sessions must clear b1 peekFrom')

    // 4. Opening a same-path file for another Bot while the panel is closed inspects closedPanels
    // so it allocates a distinct owner-scoped tab instead of overwriting the preserved tab.
    team.actions.openSession('b1')
    team.actions.openFile({ path: '/shared/notes.md', sessionId: 'b1', botId: 'b1' })
    const b1SharedTab = probe.render().props.rightPanel.tab
    team.actions.closePanel()
    assert.equal(probe.render().props.details, null)
    team.actions.openFile({ path: '/shared/notes.md', sessionId: 'b1', botId: 'b2' })
    const afterClosedCollision = probe.render().props.rightPanel
    assert.notEqual(afterClosedCollision.tab, b1SharedTab, 'closed-panel collision must allocate a distinct scoped tabId')
    assert.equal(afterClosedCollision.previews[b1SharedTab]?.botId, 'b1', 'preserved b1 preview entry must stay intact')
    assert.equal(afterClosedCollision.previews[afterClosedCollision.tab]?.botId, 'b2')
    assert.equal(afterClosedCollision.peek, afterClosedCollision.tab, 'new cross-Bot preview over closed panel arms peek collapse')

    // 5. Switching to a non-workspace tab or manually closing/reopening clears peek & collapsedPreviewTabs
    // so closing that preview behaves like a normal tab instead of collapsing the panel.
    team.actions.closePanel()
    team.actions.openSession('b2')
    team.actions.openFile('solo.md')
    const soloTab = probe.render().props.rightPanel.tab
    assert.equal(probe.render().props.rightPanel.peek, soloTab)
    team.actions.openWorker('b2', { id: 'w-peek', title: 'Draft' })
    assert.equal(probe.render().props.rightPanel.peek, null, 'switching to Worker clears peek')
    assert.deepEqual(plain(probe.render().props.rightPanel.collapsedPreviewTabs), [], 'switching to Worker clears collapsedPreviewTabs')
    team.actions.setPanelView('workspace')
    team.actions.closeWorkspaceTab(soloTab)
    assert.equal(probe.render().props.details, 'b2', 'closing preview after visiting Worker keeps panel open')

    team.actions.closePanel()
    team.actions.openFile('solo2.md')
    const soloTab2 = probe.render().props.rightPanel.tab
    team.actions.closePanel()
    team.actions.openPanel('b2')
    assert.equal(probe.render().props.rightPanel.peek, null, 'manual close/reopen clears peek')
    assert.deepEqual(plain(probe.render().props.rightPanel.collapsedPreviewTabs), [], 'manual close/reopen clears collapsedPreviewTabs')
    team.actions.closeWorkspaceTab(soloTab2)
    assert.equal(probe.render().props.details, 'b2', 'closing preview after manual reopen keeps panel open on Details')

    // 6. Opening Files after peeking a file clears peek so opening a second preview does NOT re-arm peek
    // or collapse the panel while Files is still open.
    team.actions.closePanel()
    team.actions.openFile('peek1.md')
    const peek1 = probe.render().props.rightPanel.tab
    team.actions.openFiles()
    assert.equal(probe.render().props.rightPanel.peek, null)
    team.actions.setRightPanelTab(peek1)
    team.actions.openFile('peek2.md')
    const peek2 = probe.render().props.rightPanel.tab
    assert.equal(probe.render().props.rightPanel.peek, null, 'opening a second preview after Files must not re-arm peek')
    team.actions.closeWorkspaceTab(peek2)
    team.actions.closeWorkspaceTab(peek1)
    assert.equal(probe.render().props.details, 'b2', 'panel must stay open because Files is still open')
    assert.deepEqual(plain(probe.render().props.rightPanel.tabs), ['files'])

    // 7. Visiting Details during a peeked preview preserves `peekFrom` alongside `collapsedPreviewTabs`,
    // so switching back to that preview and closing it still restores the original closed view (e.g. Browser).
    team.actions.closeWorkspaceTab('files')
    team.actions.setPanelView('browser')
    assert.equal(probe.render().props.view, 'browser')
    team.actions.closePanel()
    assert.equal(probe.render().props.details, null)
    team.actions.openFile('solo-from-browser.md')
    const soloFromBrowser = probe.render().props.rightPanel.tab
    assert.equal(probe.render().props.rightPanel.peek, soloFromBrowser)
    assert.equal(probe.render().props.rightPanel.peekFrom?.view, 'browser')
    team.actions.setPanelView('details')
    assert.equal(probe.render().props.rightPanel.peek, null, 'visiting Details clears peek')
    assert.equal(probe.render().props.rightPanel.peekFrom?.view, 'browser', 'visiting Details keeps peekFrom alongside collapsedPreviewTabs')
    team.actions.setRightPanelTab(soloFromBrowser)
    assert.equal(probe.render().props.rightPanel.peekFrom?.view, 'browser', 'returning to peeked preview keeps peekFrom')
    team.actions.closeWorkspaceTab(soloFromBrowser)
    assert.equal(probe.render().props.details, null, 'closing preview collapses panel again')
    team.actions.openPanel('b2')
    assert.equal(probe.render().props.view, 'browser', 'reopening panel after collapse restores original closed view (browser)')
  } finally {
    probe.unmount()
    sandbox.__testCall = prevCall
  }
})
