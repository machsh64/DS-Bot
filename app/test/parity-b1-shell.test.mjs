import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { scaleCss } from '../../ds-bot/src/client/css-scale.js'
import { ensureLocale, installLocale } from '../../ds-bot/src/client/i18n.js'
import { presetRows, presetState } from '../../ds-bot/src/client/agent-preset.js'
import { createLocale, registerBuiltinPresetLocales } from '../ui/src/locale.js'
import { openFeed } from '../ui/src/api.js'

const APP_DIR = fileURLToPath(new URL('..', import.meta.url))
const PRELOAD_SOURCE = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')

test('scaleCss safely transforms app/ui/src/*.css while preserving @keyframes, @media, and custom properties, and built CSS contains scaled rules', () => {
  for (const file of ['app.css', 'composer-classic.css', 'message-parity.css', 'sidebar-slots.css']) {
    const raw = readFileSync(new URL(`../ui/src/${file}`, import.meta.url), 'utf8')
    const scaled = scaleCss(raw)
    // Idempotence: scaling twice must be identical.
    assert.equal(scaleCss(scaled), scaled, `${file} scaleCss must be idempotent`)
    // Media queries and keyframes must stay intact.
    assert.equal(
      (scaled.match(/@media\s*\([^)]+\)/g) ?? []).length,
      (raw.match(/@media\s*\([^)]+\)/g) ?? []).length,
      `${file} @media clauses preserved`,
    )
    assert.equal(
      (scaled.match(/@keyframes\s+[\w-]+/g) ?? []).length,
      (raw.match(/@keyframes\s+[\w-]+/g) ?? []).length,
      `${file} @keyframes preserved`,
    )
  }

  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  assert.equal(appCss.includes('--bt-sans'), false, 'undefined --bt-sans must be replaced with --bt-font')
  assert.match(appCss, /--bt-reply-font-default:/)
  assert.match(appCss, /body\[data-bt-bg\] \.dsb-head::before\{background:none\}/)
  assert.match(appCss, /body\[data-bt-goal\] \.dsb-main:not\(\[data-classic\]\) \.dsb-scroll\{padding-top:calc\(102px/)
  assert.match(appCss, /body\[data-bt-goal="2"\] \.dsb-main:not\(\[data-classic\]\) \.dsb-scroll\{padding-top:calc\(132px/)
  assert.match(appCss, /\.dsb-composer-input textarea\{[^}]*font-size:var\(--bt-content-fs,14px\)/)
  assert.match(appCss, /\.dsb-pv-md\{[^}]*font-size:var\(--bt-content-fs,14px\)/)
  assert.equal(appCss.includes('.md_markdown.md-compact'), false, 'compact reset must target .bt-think-text, not .md-compact (used by Bot reply bubbles)')
  assert.match(appCss, /\.bt-think-text \.md_markdown :is\(h1,h2,h3,h4,h5,h6\)\{/)
  assert.match(appCss, /\.bt-ububble \.md_markdown thead th\{[^}]*color:inherit/)
  assert.match(appCss, /\.dsb-dsh-user-bubble\{[^}]*font-size:var\(--bt-content-fs,14px\)/)
  assert.match(appCss, /\.dsb-dsh-asst\{[^}]*font-size:var\(--bt-content-fs,14px\)/)
  assert.match(appCss, /\.dsb-dsh-asst \.md_markdown\{[^}]*font-size:var\(--bt-content-fs,14px\)/)
  assert.match(appCss, /\.dsb-frame\[data-surface=agent\],\.dsb-main\[data-classic\]\{--dsb-dsh-bg:var\(--bt-pane,var\(--bt-main,#fff\)\)/)
  assert.match(appCss, /\.dsb-classic-chat \[data-bt-composer\] \.dsb-send\{[^}]*background:var\(--bt-accent,#4d6bfe\);color:var\(--bt-accent-ink,#fff\)\}/)

  const materialCss = readFileSync(new URL('../src/material.css', import.meta.url), 'utf8')
  assert.match(materialCss, /\.dsb-main\[data-classic\] \.dsb-classic-bar:not\(\[data-blank\]\)/)

  // Verify the built Vite CSS output actually ran the scaleAppCss plugin.
  const builtCssFiles = readdirSync(new URL('../ui/dist/assets', import.meta.url)).filter(f => /^index-.*\.css$/.test(f))
  assert.ok(builtCssFiles.length >= 1, 'built index CSS asset exists')
  const builtCss = builtCssFiles.map(f => readFileSync(new URL(`../ui/dist/assets/${f}`, import.meta.url), 'utf8')).join('\n')
  assert.match(builtCss, /var\(--bt-r,1\)/)
  assert.match(builtCss, /var\(--bt-fs,1\)/)
  assert.match(builtCss, /var\(--bt-content-fs,14px\)/)
})

test('createLocale exposes .dicts and registerBuiltinPresetLocales localizes built-in presets in en, zh, zh-TW, and ja', async () => {
  await Promise.all([ensureLocale('zh'), ensureLocale('zh-TW'), ensureLocale('ja')])
  const locale = createLocale('en-US', { storage: null, target: null })
  assert.ok(locale.dicts instanceof Map, 'locale exposes dicts Map')
  registerBuiltinPresetLocales(locale)
  const off = installLocale(locale)
  try {
    const bare = ['standard', 'ptc', 'minimal', 'cordis'].map(id => ({ id }))
    assert.deepEqual(presetRows(null, bare).slice(1).map(r => r.name), ['Standard mode', 'PTC mode', 'Minimal mode', 'Creator mode'])

    locale.setLocale('zh')
    assert.deepEqual(presetRows(null, bare).slice(1).map(r => r.name), ['标准模式', 'PTC 模式', '极简模式', '创造模式'])
    assert.match(presetState('standard', bare).description, /处理代码/)

    locale.setLocale('ja')
    assert.equal(presetState('standard', bare).name, '標準モード')
    assert.equal(presetState('cordis', bare).name, 'クリエイターモード')

    locale.setLocale('zh-TW')
    assert.equal(presetState('standard', bare).name, '標準模式')
    assert.equal(presetState('minimal', bare).name, '極簡模式')
  } finally {
    off()
    locale.dispose()
  }
})

test('team.js handles selectPanel(account/web-search), reuses blank Classic sessions, wires bootFailed, installFrameSync, and approval notice chatCovered', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../ui/src/team.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    plugins: [{
      name: 'stub-api',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\.?\/.+\.js$/ }, (args) => {
          if (args.path.endsWith('/ds-bot/src/client/api.js')) return { path: 'api.js', namespace: 'stub' }
          if (args.path === './api.js' && args.importer.endsWith('team.js')) return { path: 'feed.js', namespace: 'stub' }
          return null
        })
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path === 'api.js') return { contents: 'export const call = (...args) => globalThis.__call(...args)', loader: 'js' }
          if (args.path === 'feed.js') return { contents: 'export const openFeed = (cb) => { globalThis.__feedCb = cb; return () => {} }', loader: 'js' }
          return null
        })
      },
    }],
  })

  const storageMap = new Map()
  const winListeners = new Map()
  const docListeners = new Map()
  const notifications = []
  let shouldFailState = true
  let agentSessionCalls = 0

  class FakeNotification {
    constructor(title, opts) {
      this.title = title
      this.opts = opts
      this.closed = false
      notifications.push(this)
    }
    close() { this.closed = true }
  }
  FakeNotification.permission = 'granted'

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Promise,
    URL,
    URLSearchParams,
    Error,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Notification: FakeNotification,
    localStorage: {
      getItem: k => storageMap.get(k) ?? null,
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: k => storageMap.delete(k),
    },
    window: {
      innerWidth: 960,
      focus() {},
      addEventListener(type, fn) { (winListeners.get(type) ?? winListeners.set(type, new Set()).get(type)).add(fn) },
      removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
    },
    document: {
      hidden: false,
      visibilityState: 'visible',
      hasFocus: () => true,
      addEventListener(type, fn) { (docListeners.get(type) ?? docListeners.set(type, new Set()).get(type)).add(fn) },
      removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
    },
    __call: async (endpoint, body) => {
      if (endpoint === 'state') {
        if (shouldFailState) {
          const err = new Error('Not found')
          err.code = 'HTTP_404'
          throw err
        }
        return {
          revision: 1,
          mainBotId: 'b1',
          bots: [{ id: 'b1', name: 'Main', sessionId: 'b1' }],
          rooms: [],
          agents: [{ id: 'a1', sessions: ['cs-1'] }],
          prefs: {},
          work: { bots: {}, approvals: [] },
        }
      }
      if (endpoint === 'agent-session') {
        agentSessionCalls += 1
        return { sessionId: `cs-${agentSessionCalls + 1}` }
      }
      if (endpoint === 'engine-classic-sessions') {
        return { sessions: [{ id: 'cs-1', title: 'Existing', updatedAt: 1000, blank: false }] }
      }
      if (endpoint === 'engine-account-state') return { available: false }
      if (endpoint === 'updates') return { available: false, phase: 'idle' }
      return {}
    },
  }
  sandbox.globalThis = sandbox

  const mod = { exports: {} }
  const fakeReact = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: v => ({ Provider: 'Provider', value: v }),
    useContext: c => c?.value,
    memo: c => c,
    forwardRef: c => c,
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useId: () => 'test-id',
    useRef: v => ({ current: v }),
    useSyncExternalStore: (_sub, get) => get(),
  }
  const primitives = new Proxy({}, { get: () => () => null })
  runInNewContext(
    `(function(require, module, exports){${outputFiles[0].text}})`,
    sandbox,
  )(id => (id === 'react' ? fakeReact : id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : {}), mod, mod.exports)

  const team = mod.exports.createTeam()
  const stop = team.start()
  try {
    // 1) selectPanel routes 'account' and 'web-search' directly instead of falling through to overview.
    team.actions.selectPanel('account')
    assert.equal(team.snapshots.ui().settings?.page, 'account')
    assert.equal(team.snapshots.ui().settings?.id, null)
    team.actions.selectPanel('web-search')
    assert.equal(team.snapshots.ui().settings?.page, 'web-search')
    assert.equal(team.snapshots.ui().settings?.id, null)
    team.actions.closeSettings()

    // 2) bootFailed flips true after 10 consecutive initial state misses before roster.ready, then clears on success.
    // start() already triggered miss #1; drive 9 more via visibilitychange wake.
    for (let i = 0; i < 9; i += 1) {
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    assert.equal(team.snapshots.ui().bootFailed, true, 'bootFailed activates after 10 consecutive misses')

    shouldFailState = false
    for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(team.snapshots.ui().bootFailed, false, 'bootFailed clears once state arrives')

    // 3) newAgentSession reuses existing blank Classic session on sequential clicks, while explicit agentPreset still creates a new one.
    const firstNew = await team.actions.newAgentSession('a1')
    assert.equal(firstNew, 'cs-2')
    assert.equal(agentSessionCalls, 1)
    const reused = await team.actions.newAgentSession('a1')
    assert.equal(reused, 'cs-2', 'sequential click reuses blank session instead of creating duplicate')
    assert.equal(agentSessionCalls, 1)
    const creator = await team.actions.newAgentSession('a1', { agentPreset: 'cordis' })
    assert.equal(creator, 'cs-3', 'explicit agentPreset creates dedicated session')
    assert.equal(agentSessionCalls, 2)

    // 4) installFrameSync drops stuck panelYield when window widens enough to fit panel without yielding.
    team.actions.openFiles()
    assert.equal(team.snapshots.ui().panelYield, true)
    sandbox.window.innerWidth = 1600
    for (const fn of winListeners.get('resize') ?? []) fn()
    assert.equal(team.snapshots.ui().panelYield, false, 'installFrameSync clears panelYield when panel fits')

    // 5) Approval notifications respect chatCovered (Settings open) and clicking a notification closes Settings & Memory.
    team.actions.openSession('b1')
    team.actions.openSettings('general')
    team.actions.openMemory('b1')
    // Inject a pending approval via state refresh.
    sandbox.__call = async (endpoint) => {
      if (endpoint === 'state') {
        return {
          revision: 2,
          mainBotId: 'b1',
          bots: [{ id: 'b1', name: 'Main', sessionId: 'b1' }],
          rooms: [],
          agents: [{ id: 'a1', sessions: ['cs-1'] }],
          prefs: {},
          work: { bots: {}, approvals: [{ id: 'ap-1', botId: 'b1', sessionId: 'b1', tool: 'bash', at: Date.now() + 1000 }] },
        }
      }
      return {}
    }
    for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(notifications.length, 1, 'approval notification fires even for shown session when Settings covers chat')
    notifications[0].onclick()
    assert.equal(team.snapshots.ui().settings, null, 'notification click closes Settings')
    assert.equal(team.snapshots.ui().memory, null, 'notification click closes Memory')
  } finally {
    stop()
  }
})

test('openFeed wakes retry immediately on window online event and aborts hanging fetch on offline', async () => {
  const prevWin = globalThis.window
  const prevFetch = globalThis.fetch
  const listeners = new Map()
  const events = []
  let fetchCount = 0
  let activeSignal = null

  globalThis.window = {
    addEventListener(type, fn) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)).add(fn) },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
  }
  globalThis.fetch = (_url, opts) => {
    fetchCount += 1
    activeSignal = opts?.signal
    if (fetchCount === 1) {
      // Simulate hanging fetch aborted by offline.
      return new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }
    if (fetchCount === 2) {
      return Promise.reject(new Error('still offline'))
    }
    // Third call succeeds after online wakes backoff immediately.
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: hello\ndata: {"boot":"b1","feedSeq":1}\n\n'))
      },
    })
    return Promise.resolve({ ok: true, status: 200, body: stream })
  }

  const stop = openFeed((ev, data) => events.push([ev, data]))
  try {
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(fetchCount, 1)
    assert.equal(activeSignal?.aborted, false)

    // Firing offline aborts the hanging fetch promptly.
    for (const fn of listeners.get('offline') ?? []) fn()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(activeSignal?.aborted, true)
    assert.ok(events.some(([ev]) => ev === 'lost'))

    // Firing online wakes retry immediately without waiting for 500ms/1000ms timer.
    for (const fn of listeners.get('online') ?? []) fn()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(fetchCount, 2)

    for (const fn of listeners.get('online') ?? []) fn()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(fetchCount, 3)
    assert.ok(events.some(([ev]) => ev === 'hello'))
  } finally {
    stop()
    assert.equal(listeners.get('online')?.size ?? 0, 0, 'online listener cleaned up on stop')
    assert.equal(listeners.get('offline')?.size ?? 0, 0, 'offline listener cleaned up on stop')
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    globalThis.fetch = prevFetch
  }
})

test('preload.cjs samples rightmost column on Windows 10 (non-Mica), watches data-collapsed/data-surface, and returns unsubscribe from onOpenSession; main.mjs drops ClipboardItem', () => {
  const sent = []
  const observed = []
  const ipcListeners = new Map()
  let exposed = null

  const frame = { nodeType: 1, nodeName: 'DIV', classList: { contains: c => c === 'dsb-frame' }, parentElement: null, contains: () => false }
  const side = { nodeType: 1, nodeName: 'ASIDE', parentElement: frame, contains: () => false, getBoundingClientRect: () => ({ width: 280, height: 600 }) }
  const main = { nodeType: 1, nodeName: 'MAIN', parentElement: frame, contains: () => false, getBoundingClientRect: () => ({ width: 800, height: 600 }) }
  const panel = { nodeType: 1, nodeName: 'ASIDE', classList: { contains: c => c === 'bt-panel' }, parentElement: null, contains: () => false, getBoundingClientRect: () => ({ width: 0, height: 600 }) }

  const ipcRenderer = {
    send(channel, ...args) { if (channel === 'ds-bot:caption-colors') sent.push(args) },
    on(channel, fn) { (ipcListeners.get(channel) ?? ipcListeners.set(channel, new Set()).get(channel)).add(fn) },
    removeListener(channel, fn) { ipcListeners.get(channel)?.delete(fn) },
    removeAllListeners(channel) { ipcListeners.delete(channel) },
    invoke: async () => undefined,
  }
  class FakeMutationObserver {
    observe(target, options) { observed.push({ target, options }) }
  }
  const body = { nodeType: 1, nodeName: 'BODY', dataset: {}, children: [], getAttribute: () => null }
  const head = { nodeType: 1, nodeName: 'HEAD', contains: () => false, addEventListener() {} }
  const root = { nodeType: 1, nodeName: 'HTML', dataset: {}, style: { setProperty() {} }, getAttribute: () => null }

  const sandbox = {
    process: {
      platform: 'win32',
      argv: ['electron', '--ds-bot-origin=http://127.0.0.1:43117', '--ds-bot-caption=36'],
    },
    require(name) {
      if (name === 'electron') return { contextBridge: { exposeInMainWorld: (_k, api) => { exposed = api } }, ipcRenderer }
      throw new Error(`unexpected require ${name}`)
    },
    location: { origin: 'http://127.0.0.1:43117', href: 'http://127.0.0.1:43117/' },
    document: {
      readyState: 'complete',
      documentElement: root,
      body,
      head,
      hidden: false,
      querySelector(sel) {
        if (sel.includes('.bt-panel')) return panel
        if (sel.includes('.dsb-main')) return main
        if (sel.includes('.dsb-side')) return side
        if (sel.includes('.dsb-frame')) return frame
        return null
      },
      elementsFromPoint: () => [main, frame],
      addEventListener() {},
      removeEventListener() {},
    },
    window: { innerWidth: 1200, addEventListener() {}, removeEventListener() {} },
    innerWidth: 1200,
    MutationObserver: FakeMutationObserver,
    HTMLElement: class {},
    getComputedStyle(el) {
      if (el === side) return { backgroundColor: 'rgb(240, 0, 0)', color: 'rgb(1, 1, 1)' }
      if (el === main) return { backgroundColor: 'rgb(252, 252, 252)', color: 'rgb(20, 20, 20)' }
      return { backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgb(20, 20, 20)' }
    },
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    console,
  }

  runInNewContext(PRELOAD_SOURCE, sandbox)

  // Non-Mica Win10 must sample .dsb-main (rgb(252, 252, 252)), NOT .dsb-side (rgb(240, 0, 0)).
  assert.deepEqual(sent, [['rgb(252, 252, 252)', 'rgb(20, 20, 20)']])

  const frameObs = observed.find(o => o.target === frame)
  assert.ok(frameObs, 'frame observed')
  assert.ok(frameObs.options.attributeFilter.includes('data-collapsed'))
  assert.ok(frameObs.options.attributeFilter.includes('data-surface'))

  // onOpenSession returns an unsubscribe function.
  const opened = []
  const off = exposed.onOpenSession(id => opened.push(id))
  assert.equal(typeof off, 'function')
  assert.equal(ipcListeners.get('ds-bot:open-session')?.size, 1)
  off()
  assert.equal(ipcListeners.get('ds-bot:open-session')?.size, 0)

  // main.mjs must not import or reference ClipboardItem.
  const mainSrc = readFileSync(`${APP_DIR}/src/main.mjs`, 'utf8')
  assert.equal(mainSrc.includes('ClipboardItem'), false)
})
