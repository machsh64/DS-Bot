// Regression tests for Issue #2552: Windows card / chat white-screen crash due to
// missing React ErrorBoundary around Chat, docks, and individual tool/interactive cards.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import React from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

const repoDir = fileURLToPath(new URL('../..', import.meta.url))
const appDir = fileURLToPath(new URL('..', import.meta.url))

function clickEl(el) {
  el.dispatchEvent({
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() {},
  })
}

async function loadBundledUi(entryContents, { extraPlugins = [], sandboxExtras = {} } = {}) {
  const { outputFiles } = await build({
    stdin: {
      contents: entryContents,
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [...extraPlugins, {
      name: 'chat-eb-primitives-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'ceb-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'ceb-stub' }, () => ({
          contents: `
            import { createElement as h } from 'react'
            export const FishLogo = () => null
            export const FileTypeIcon = () => null
            export const JsonBlock = () => null
            export const projectUserText = text => text
            export const MarkdownText = ({ text }) => h('div', { className: 'md_markdown' }, text)
            export const writeClipboard = async () => true
            export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
            export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
          `,
          loader: 'js',
        }))
      },
    }],
  })
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
    ...sandboxExtras,
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return mod.exports
}

test('ChatErrorBoundary catches throwing chat child, logs diagnostics, recovers on Retry, offers Reload on repeat failure, and resets on resetKey change', async () => {
  const { ChatErrorBoundary, clientErrors, clearClientErrors } = await loadBundledUi(`
    export { ChatErrorBoundary } from './app/ui/src/error-boundary.js'
    export { clientErrors, clearClientErrors } from './ds-bot/src/client/diagnostics.js'
  `)
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

  const logged = []
  const telemetry = []
  const origErr = console.error
  console.error = (...args) => logged.push(args)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    let shouldThrow = true
    let renders = 0
    function FlakyChat({ label }) {
      renders += 1
      if (shouldThrow) throw new Error(`card crash in ${label}`)
      return React.createElement('div', { className: 'chat-ok' }, `Healthy ${label}`)
    }
    const actions = {
      telemetryClientError: payload => telemetry.push(payload),
    }

    // 1. Throwing child renders fallback pane instead of unmounting the app.
    await React.act(async () => {
      root.render(React.createElement('div', { className: 'shell-frame' },
        React.createElement('aside', { className: 'shell-side' }, 'Sidebar intact'),
        React.createElement(ChatErrorBoundary, {
          name: 'chat',
          resetKey: 'bot:session-1',
          variant: 'pane',
          actions,
        }, React.createElement(FlakyChat, { label: 'session-1' }))))
    })

    assert.equal(container.querySelector('.shell-side')?.textContent, 'Sidebar intact', 'sibling sidebar stays mounted')
    const errBox = container.querySelector('.dsb-chat-error')
    assert.ok(errBox, 'ChatErrorBoundary must render calm recovery pane')
    assert.match(errBox.textContent, /Couldn’t load this conversation/)
    assert.ok(clientErrors().some(e => e.text.includes('ui:chat: card crash in session-1')))
    assert.equal(telemetry.length, 1)
    assert.equal(telemetry[0].where, 'ui.chat')
    assert.ok(logged.length >= 1)

    // 2. Clicking Retry when error clears recovers the chat view.
    shouldThrow = false
    const retryBtn = [...errBox.querySelectorAll('button')].find(b => b.textContent === 'Retry')
    assert.ok(retryBtn, 'fallback must expose Retry button')
    await React.act(async () => { clickEl(retryBtn) })

    assert.equal(container.querySelector('.dsb-chat-error'), null, 'fallback clears after Retry succeeds')
    assert.equal(container.querySelector('.chat-ok')?.textContent, 'Healthy session-1')

    // 3. Persistent failure after Retry also offers Reload window.
    shouldThrow = true
    let reloads = 0
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, {
        name: 'chat',
        resetKey: 'bot:session-2',
        variant: 'pane',
        actions,
        onReload: () => { reloads += 1 },
      }, React.createElement(FlakyChat, { label: 'session-2' })))
    })
    const firstRetry = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry')
    assert.ok(firstRetry)
    await React.act(async () => { clickEl(firstRetry) })
    const reloadBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Reload window')
    assert.ok(reloadBtn, 'persistent failure after Retry must offer Reload window')
    await React.act(async () => { clickEl(reloadBtn) })
    assert.equal(reloads, 1)

    // 4. Switching conversations (`resetKey` change) automatically resets the boundary without clicking Retry.
    shouldThrow = false
    const rendersBeforeSwitch = renders
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, {
        name: 'chat',
        resetKey: 'bot:session-3',
        variant: 'pane',
        actions,
      }, React.createElement(FlakyChat, { label: 'session-3' })))
    })
    assert.equal(container.querySelector('.dsb-chat-error'), null, 'switching resetKey must clear failed state')
    assert.equal(container.querySelector('.chat-ok')?.textContent, 'Healthy session-3')
    assert.ok(renders > rendersBeforeSwitch)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('CardErrorBoundary and ToolCallCard isolate a single throwing card while sibling cards keep rendering', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { CardErrorBoundary, ToolCallCard, createSlotRegistry } = await loadBundledUi(`
    export { CardErrorBoundary } from './app/ui/src/error-boundary.js'
    export { ToolCallCard } from './app/ui/src/tool-card.js'
    export { createSlotRegistry } from './app/ui/src/slots.js'
  `)

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    let crashFirst = true
    function BadCard() {
      if (crashFirst) throw new Error('broken card payload')
      return React.createElement('div', { className: 'card-1-ok' }, 'Card 1 recovered')
    }
    function GoodCard() {
      return React.createElement('div', { className: 'card-2-ok' }, 'Card 2 healthy')
    }

    // 1. Per-card CardErrorBoundary isolates BadCard while GoodCard renders normally.
    await React.act(async () => {
      root.render(React.createElement('div', { className: 'cards-list' },
        React.createElement(CardErrorBoundary, { name: 'dock:question', resetKey: 's1' },
          React.createElement(BadCard)),
        React.createElement(CardErrorBoundary, { name: 'dock:widget', resetKey: 's1' },
          React.createElement(GoodCard))))
    })
    const cardFallback = container.querySelector('.dsb-card-error')
    assert.ok(cardFallback, 'throwing card shows ViewCard fallback')
    const viewCardEl = cardFallback.querySelector('.bt-view-card')
    assert.ok(viewCardEl && String(viewCardEl.className).split(' ').includes('bt-q') && cardFallback.querySelector('.dv-view-body'), 'card fallback renders the real ViewCard with a deep-view body')
    const calloutEl = cardFallback.querySelector('.dv-view-callout')
    assert.equal(calloutEl?.getAttribute('data-tone'), 'bad', 'card fallback renders real ViewCard bad callout')
    assert.ok(cardFallback.querySelector('.dv-q-submit'), 'card fallback renders real ViewCard submit button')
    assert.equal(container.querySelector('.card-2-ok')?.textContent, 'Card 2 healthy', 'sibling card keeps rendering')

    // Retry recovers BadCard without unmounting GoodCard.
    crashFirst = false
    const retryBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.ok(retryBtn, 'card fallback renders a Retry button')
    await React.act(async () => { clickEl(retryBtn) })
    assert.equal(container.querySelector('.dsb-card-error'), null)
    assert.equal(container.querySelector('.card-1-ok')?.textContent, 'Card 1 recovered')
    assert.equal(container.querySelector('.card-2-ok')?.textContent, 'Card 2 healthy')

    // 2. ToolCallCard isolates throwing fallback views (both named unregistered tools via SlotOutlet
    // and orphan unnamed tool calls via CardErrorBoundary) while sibling ToolCallCards render cleanly.
    const registry = createSlotRegistry()
    const badBlock = { kind: 'tool-result', phase: 'result', callId: 'c-bad', name: 'ask_user', content: [] }
    const orphanBadBlock = { kind: 'tool-result', phase: 'result', callId: 'c-orphan', name: '', content: [] }
    const goodBlock = { kind: 'tool-result', phase: 'result', callId: 'c-good', name: 'read_file', argsRaw: '{"path":"a.txt"}', content: [{ type: 'text', text: 'ok' }] }

    await React.act(async () => {
      root.render(React.createElement('div', { className: 'transcript-tools' },
        React.createElement(ToolCallCard, {
          block: badBlock,
          registry,
          fallback: () => { throw new Error('card render threw') },
        }),
        React.createElement(ToolCallCard, {
          block: orphanBadBlock,
          registry,
          fallback: () => { throw new Error('orphan card render threw') },
        }),
        React.createElement(ToolCallCard, {
          block: goodBlock,
          registry,
        })))
    })

    assert.equal(container.querySelectorAll('.dsb-slot-error').length, 1, 'unregistered named tool fallback is isolated by SlotErrorBoundary')
    assert.equal(container.querySelectorAll('.dsb-card-error').length, 1, 'orphan unnamed tool fallback is isolated by CardErrorBoundary')
    assert.match(container.textContent, /read_file/, 'healthy sibling tool card still renders')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('ClassicQuestionTail tolerates malformed/null options without crashing', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { ClassicQuestionTail, makeTailContext } = await loadBundledUi(`
    export { ClassicQuestionTail } from './app/ui/src/classic-questions.js'
    export { makeTailContext } from './ds-bot/src/client/request-registry.js'
  `)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const entry = {
      id: 'q-malformed',
      callId: 'c-q',
      sessionId: 's-win',
      mode: 'blocking',
      questions: [
        null,
        {
          id: 'q1',
          question: 'Pick a path',
          options: [null, 'Plain string option', { label: 'Object option' }, { description: 'missing label' }],
        },
      ],
    }
    await React.act(async () => {
      root.render(React.createElement(ClassicQuestionTail, {
        ctx: makeTailContext({
          sessionId: 's-win',
          hooks: {
            useUserQuestions: sel => sel([entry]),
            useRoster: sel => sel({ prefs: {} }),
          },
          actions: { answerUserQuestion: async () => {}, dismissUserQuestion: async () => {} },
        }),
      }))
    })
    assert.match(container.textContent, /Pick a path/)
    assert.match(container.textContent, /Plain string option/)
    assert.match(container.textContent, /Object option/)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('app.js, main.js, chat.js, and composer-area.js wire ErrorBoundaries across Chat, Transcript, ComposerArea, and docks', () => {
  const appSrc = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  const mainSrc = readFileSync(new URL('../ui/src/main.js', import.meta.url), 'utf8')
  const chatSrc = readFileSync(new URL('../ui/src/chat.js', import.meta.url), 'utf8')
  const composerSrc = readFileSync(new URL('../ui/src/composer-area.js', import.meta.url), 'utf8')

  assert.match(mainSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'app'/, 'main.js wraps root App in ChatErrorBoundary')
  assert.match(appSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'chat'/, 'app.js wraps Chat in ChatErrorBoundary with resetKey')
  assert.match(appSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'header'/, 'app.js wraps HeaderPill/ClassicHeader in ChatErrorBoundary')
  assert.match(chatSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'transcript'/, 'chat.js wraps Transcript in ChatErrorBoundary')
  assert.match(chatSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'composer'/, 'chat.js wraps ComposerArea in ChatErrorBoundary')
  assert.match(composerSrc, /h\(CardErrorBoundary,/, 'composer-area.js wraps interactive docks in CardErrorBoundary')
  assert.match(composerSrc, /dock\('queue',\s*h\(MemoDesktopQueueDock,/, 'composer-area.js wraps MemoDesktopQueueDock in dock("queue", ...)')

  const cssSrc = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const cardErrorRule = cssSrc.match(/^\.dsb-card-error\{[^}]*\}/m)?.[0] ?? ''
  assert.match(cardErrorRule, /pointer-events:\s*auto/, '.dsb-card-error must set pointer-events: auto so Retry stays clickable inside .dsb-head')
})

test('CardErrorBoundary resets retryCount after clean recovery so a second independent crash still offers Retry without double-remounting', async () => {
  const { CardErrorBoundary } = await loadBundledUi(`
    export { CardErrorBoundary } from './app/ui/src/error-boundary.js'
  `)
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    let shouldThrow = true
    let mounts = 0
    function RecoverableDock({ tick }) {
      React.useEffect(() => {
        mounts += 1
      }, [])
      if (shouldThrow) throw new Error(`transient dock error ${tick}`)
      return React.createElement('div', { className: 'dock-ok' }, `Dock healthy ${tick}`)
    }

    // 1. First crash shows Retry.
    await React.act(async () => {
      root.render(React.createElement(CardErrorBoundary, { name: 'dock:question', resetKey: 's1' },
        React.createElement(RecoverableDock, { tick: 1 })))
    })
    const firstBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.equal(firstBtn?.textContent, 'Retry')

    // 2. Retry succeeds -> child mounts once and retryCount resets cleanly after the post-commit
    // stability tick without remounting the healthy child.
    shouldThrow = false
    await React.act(async () => { clickEl(firstBtn) })
    assert.equal(container.querySelector('.dsb-card-error'), null)
    assert.equal(container.querySelector('.dock-ok')?.textContent, 'Dock healthy 1')
    assert.equal(mounts, 1, 'resetting retryCount after recovery must not remount the recovered child')
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(mounts, 1, 'deferred retryCount reset must not remount the recovered child')

    // 3. Later independent crash on the SAME resetKey must still offer Retry (not Reload window).
    shouldThrow = true
    await React.act(async () => {
      root.render(React.createElement(CardErrorBoundary, { name: 'dock:question', resetKey: 's1' },
        React.createElement(RecoverableDock, { tick: 2 })))
    })
    const secondBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.equal(secondBtn?.textContent, 'Retry', 'second independent crash after clean recovery must still offer Retry')

    // 4. If Retry immediately fails again, escalate to Reload window.
    await React.act(async () => { clickEl(secondBtn) })
    const reloadBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.equal(reloadBtn?.textContent, 'Reload window', 'persistent failure on Retry must escalate to Reload window')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('ComposerArea isolates a crashing MemoDesktopQueueDock in dock:queue without taking down the Composer', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { ComposerArea } = await loadBundledUi(`
    export { ComposerArea } from './app/ui/src/composer-area.js'
  `)

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const emptyRoster = { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {}, ready: true }
    const hooks = {
      useRoster: sel => sel(emptyRoster),
      useSessionStatus: sel => sel(new Map()),
      useSessions: sel => sel({ ids: [], byId: {} }),
      useUi: sel => sel({}),
      // Malformed file block (`attachment: null`) crashes QueueDockPresenter/QueueFile while Composer stays healthy.
      useSessionQueues: sel => sel({
        's-q': [{ id: 'q1', source: { kind: 'user' }, content: [{ type: 'file', attachment: null }] }],
      }),
    }
    await React.act(async () => {
      root.render(React.createElement(ComposerArea, {
        activeSessionId: 's-q',
        botId: 'b1',
        isRoom: false,
        isClassic: false,
        name: 'Chief',
        locked: false,
        waitingForModel: false,
        readOnly: false,
        viewingSubagent: false,
        dmWriting: false,
        pendingQueue: [],
        onSend: async () => {},
        onStop: async () => {},
        actions: { speech: () => ({}) },
        hooks,
      }))
    })
    const queueErr = [...container.querySelectorAll('.dsb-card-error')]
      .find(el => el.getAttribute('data-boundary') === 'dock:queue')
    assert.ok(queueErr, 'crashing MemoDesktopQueueDock must render isolated dock:queue fallback')
    assert.ok(container.querySelector('.dsb-composer'), 'Composer must stay mounted when queue dock crashes')
    assert.ok(container.querySelector('textarea'), 'Composer textarea must stay interactive when queue dock crashes')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('ChatErrorBoundary and CardErrorBoundary escalate to Reload window when useLayoutEffect or useEffect throws repeatedly on Retry', async () => {
  const { ChatErrorBoundary, CardErrorBoundary } = await loadBundledUi(`
    export { ChatErrorBoundary, CardErrorBoundary } from './app/ui/src/error-boundary.js'
  `)
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    function LayoutThrower() {
      React.useLayoutEffect(() => {
        throw new Error('layout effect crash')
      }, [])
      return React.createElement('div', { className: 'layout-ok' }, 'Mounted')
    }
    function EffectThrower() {
      React.useEffect(() => {
        throw new Error('passive effect crash')
      }, [])
      return React.createElement('div', { className: 'effect-ok' }, 'Mounted')
    }

    // 1. Repeated `useLayoutEffect` throw escalates CardErrorBoundary to "Reload window".
    let layoutReloads = 0
    await React.act(async () => {
      root.render(React.createElement(CardErrorBoundary, {
        name: 'dock:layout',
        resetKey: 's-layout',
        onReload: () => { layoutReloads += 1 },
      }, React.createElement(LayoutThrower)))
    })
    const layoutFirstBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.equal(layoutFirstBtn?.textContent, 'Retry', 'initial useLayoutEffect crash offers Retry')
    await React.act(async () => { clickEl(layoutFirstBtn) })
    const layoutReloadBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.equal(layoutReloadBtn?.textContent, 'Reload window', 'repeated useLayoutEffect crash on Retry must escalate to Reload window')
    await React.act(async () => { clickEl(layoutReloadBtn) })
    assert.equal(layoutReloads, 1)

    // 2. Repeated `useEffect` throw escalates ChatErrorBoundary to "Reload window".
    let effectReloads = 0
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, {
        name: 'transcript',
        resetKey: 's-effect',
        variant: 'pane',
        onReload: () => { effectReloads += 1 },
      }, React.createElement(EffectThrower)))
    })
    const effectButtonsBefore = [...container.querySelectorAll('button')].map(b => b.textContent)
    assert.deepEqual(effectButtonsBefore, ['Retry'], 'initial useEffect crash offers only Retry')
    const effectRetryBtn = container.querySelector('button')
    await React.act(async () => { clickEl(effectRetryBtn) })
    const effectButtonsAfter = [...container.querySelectorAll('button')].map(b => b.textContent)
    assert.deepEqual(effectButtonsAfter, ['Retry', 'Reload window'], 'repeated useEffect crash on Retry must escalate to Reload window')
    const effectReloadBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Reload window')
    await React.act(async () => { clickEl(effectReloadBtn) })
    assert.equal(effectReloads, 1)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('ChatRows (real React) handles { file, text: null } and isolates throwing group post payloads without crashing siblings', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { ChatRows } = await loadBundledUi(`
    export { ChatRows } from './ds-bot/src/client/cells.js'
  `)

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const roster = {
      bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
      byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
      rooms: [{ id: 'g1', name: 'Group', members: ['b1'] }],
      roomsById: { g1: { id: 'g1', name: 'Group', members: ['b1'] } },
      prefs: {},
      exchangeTurns: {},
    }
    const throwingPost = { kind: 'post', botId: 'b1', file: 'long.md', time: 2000 }
    Object.defineProperty(throwingPost, 'text', {
      get() { throw new Error('malformed post getter') },
      enumerable: true,
    })
    const items = [
      { kind: 'post', botId: 'b1', text: 'First healthy post', time: 1000 },
      { kind: 'post', botId: 'b1', file: 'attached-long.md', length: 4200, text: null, time: 1500 },
      throwingPost,
      { kind: 'post', botId: 'b1', text: 'Last healthy post', time: 3000 },
    ]
    await React.act(async () => {
      root.render(React.createElement(ChatRows, {
        items,
        sessionId: 'g1',
        roster,
        actions: { fileText: async () => ({ text: '', whole: false }) },
      }))
    })
    const postFallbacks = [...container.querySelectorAll('.bt-card-error')]
      .filter(el => el.getAttribute('data-boundary') === 'post')
    assert.equal(postFallbacks.length, 1, 'only the throwing post renders a card error fallback')
    assert.match(container.textContent, /First healthy post/, 'sibling post before bad row stays rendered')
    assert.match(container.textContent, /Last healthy post/, 'sibling post after bad row stays rendered')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('Chat re-attaches ResizeObserver to the remounted Composer DOM node after composer ErrorBoundary Retry', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const observers = []
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = new Set()
      this.disconnected = false
      observers.push(this)
    }
    observe(el) {
      this.targets.add(el)
    }
    unobserve(el) {
      this.targets.delete(el)
    }
    disconnect() {
      this.disconnected = true
      this.targets.clear()
    }
    trigger() {
      if (!this.disconnected && this.targets.size > 0) this.cb()
    }
  }

  const { Chat } = await loadBundledUi(`
    export { Chat } from './app/ui/src/chat.js'
  `, {
    sandboxExtras: { ResizeObserver: FakeResizeObserver },
    extraPlugins: [{
      name: 'chat-ro-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\/chat-transcript\.js$/ }, () => ({
          path: 'chat-transcript.js',
          namespace: 'chat-ro-stub',
        }))
        bundler.onLoad({ filter: /.*/, namespace: 'chat-ro-stub' }, () => ({
          contents: `
            export const Transcript = () => null
            export const adaptRoomItem = x => x
            export const adaptRoomItems = x => x
            export const mergeIncrementalItems = x => x
            export const mergeLatestPage = x => x
          `,
          loader: 'js',
        }))
      },
    }],
  })

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    let crashComposer = false
    let activeHeight = 84
    const origCreateElement = document.createElement.bind(document)
    document.createElement = (tag) => {
      const el = origCreateElement(tag)
      el.getBoundingClientRect = () => ({ height: activeHeight, top: 0, left: 0, width: 400, bottom: activeHeight, right: 400 })
      return el
    }
    try {
      const roster = {
        bots: [],
        byId: {},
        rooms: [],
        roomsById: {},
        prefs: {},
        ready: true,
      }
      const hooks = {
        useRoster: sel => sel(roster),
        useSessionStatus: sel => {
          if (crashComposer) throw new Error('composer crash')
          return sel(new Map())
        },
        useSessions: sel => sel({ ids: [], byId: {} }),
        useSessionQueues: sel => sel({}),
        useUi: sel => sel({}),
      }
      const makeChat = tick => React.createElement(Chat, {
        sessionId: 's1',
        team: {
          actions: { speech: () => ({}), noteSent: () => () => {} },
          hooks: { ...hooks },
          chat: { on: () => () => {} },
        },
        registry: { tick },
      })

      // 1. Initial mount observes first Composer root node and sets `--bt-composer-h`.
      await React.act(async () => { root.render(makeChat(1)) })
      const chatEl = container.querySelector('.dsb-chat')
      const firstComposerRoot = container.querySelector('.dsb-composer-root')
      assert.ok(chatEl && firstComposerRoot)
      assert.equal(chatEl.style.getPropertyValue('--bt-composer-h'), '84px')
      assert.equal(observers.length, 1)
      assert.ok(observers[0].targets.has(firstComposerRoot))

      // 2. Composer crashes inside its ErrorBoundary -> old observer disconnects cleanly.
      crashComposer = true
      await React.act(async () => { root.render(makeChat(2)) })
      assert.equal(container.querySelector('.dsb-composer-root'), null)
      assert.ok(observers[0].disconnected, 'observer on unmounted composer node must disconnect on crash')
      const retryBtn = [...container.querySelectorAll('.dsb-card-error')]
        .find(el => el.getAttribute('data-boundary') === 'composer')
        ?.querySelector('button')
      assert.ok(retryBtn, 'composer boundary fallback must expose Retry button')

      // 3. Retry remounts Composer with a new DOM node -> new ResizeObserver attaches and tracks height updates.
      crashComposer = false
      activeHeight = 96
      await React.act(async () => { clickEl(retryBtn) })
      const remountedComposerRoot = container.querySelector('.dsb-composer-root')
      assert.ok(remountedComposerRoot, 'Composer root remounts after Retry')
      assert.notEqual(remountedComposerRoot, firstComposerRoot, 'Retry mounts a fresh Composer DOM node')
      assert.equal(chatEl.style.getPropertyValue('--bt-composer-h'), '96px', 'initial measurement on remounted node updates offset')
      assert.equal(observers.length, 2, 'fresh ResizeObserver is created for remounted Composer node')
      assert.equal(observers[1].disconnected, false)
      assert.ok(observers[1].targets.has(remountedComposerRoot), 'new ResizeObserver observes the remounted Composer node')

      // 4. Subsequent resize on the remounted Composer node updates `--bt-composer-h`.
      activeHeight = 148
      observers[1].trigger()
      assert.equal(chatEl.style.getPropertyValue('--bt-composer-h'), '148px', 'height change on remounted Composer updates scroll-to-bottom offset')
    } finally {
      document.createElement = origCreateElement
    }
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('Overlays lazy shell catches chunk-load failure, clears covering overlays, recovers on Retry, and bubbles runtime errors', async () => {
  let allowLoad = false
  let runtimeThrow = false
  let loadAttempts = 0
  const { Overlays, coversConversation, useOverlaysChunkFailed } = await loadBundledUi(`
    export { Overlays, coversConversation, useOverlaysChunkFailed } from './app/ui/src/overlays-shell.js'
  `, {
    extraPlugins: [{
      name: 'overlays-lazy-flaky',
      setup(bundler) {
        bundler.onResolve({ filter: /overlays-lazy\.js$/ }, () => ({ path: 'overlays-lazy.js', namespace: 'ov-stub' }))
        bundler.onResolve({ filter: /notification-watcher\.js$/ }, () => ({ path: 'notification-watcher.js', namespace: 'nw-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'nw-stub' }, () => ({ contents: 'export function NotificationWatcher() { return null }', loader: 'js' }))
        bundler.onLoad({ filter: /.*/, namespace: 'ov-stub' }, () => ({
          contents: `
            const React = require('react')
            Object.defineProperty(exports, 'Overlays', {
              enumerable: true,
              get() {
                if (!globalThis.__ovCheckLoad()) throw new Error('chunk load failed')
                return function Overlays() {
                  if (globalThis.__ovRuntimeThrow()) throw new Error('modal runtime boom')
                  return React.createElement('div', { className: 'overlays-ok' }, 'ready')
                }
              },
            })
          `,
          loader: 'js',
        }))
      },
    }],
    sandboxExtras: {
      __ovCheckLoad: () => {
        loadAttempts += 1
        return allowLoad
      },
      __ovRuntimeThrow: () => runtimeThrow,
    },
  })
  assert.equal(coversConversation({ inbox: true }), true)
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const origErr = console.error
  console.error = () => {}
  let closedInbox = 0
  let closedOverlay = 0
  let outerCaught = 0
  class OuterBoundary extends React.Component {
    constructor(p) { super(p); this.state = { err: null } }
    static getDerivedStateFromError(err) { return { err } }
    componentDidCatch() { outerCaught += 1 }
    render() { return this.state.err ? React.createElement('div', { className: 'outer-caught' }, String(this.state.err.message)) : this.props.children }
  }
  const observedCoverage = []
  function CoverageProbe() {
    const failed = useOverlaysChunkFailed()
    const covered = coversConversation({ newChat: true }) && !failed
    observedCoverage.push(covered)
    return React.createElement('div', { 'data-covered': String(covered) })
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const actions = { closeInbox: () => { closedInbox += 1 }, closeOverlay: () => { closedOverlay += 1 } }
    await React.act(async () => {
      root.render(React.createElement(OuterBoundary, null, React.createElement(CoverageProbe), React.createElement(Overlays, { actions })))
    })
    const errEl = container.querySelector('[data-boundary="overlays"]')
    assert.ok(errEl, 'chunk-load failure must be caught by OverlaysChunkBoundary')
    assert.equal(outerCaught, 0, 'chunk-load failure must not trip outer Contain')
    assert.equal(closedInbox, 1, 'chunk-load failure must clear inbox so main is never stranded inert')
    assert.equal(closedOverlay, 1, 'chunk-load failure must clear covering overlay state')
    assert.equal(container.querySelector('[data-covered="false"]') !== null, true, 'CoverageProbe must reactively flip covered=false on chunk failure without a UI store write')
    assert.equal(coversConversation({ newChat: true }), true, 'coversConversation stays a pure selector')
    const retryBtn = errEl.querySelector('button')
    assert.ok(retryBtn, 'overlays fallback must expose Retry button')
    const attemptsBeforeRetry = loadAttempts
    assert.ok(attemptsBeforeRetry >= 1)
    allowLoad = true
    await React.act(async () => {
      clickEl(retryBtn)
      await new Promise(r => setTimeout(r, 20))
    })
    assert.ok(container.querySelector('.overlays-ok'), 'Retry must reset LazyOverlays and mount Overlays cleanly')
    assert.equal(container.querySelector('[data-covered="true"]') !== null, true, 'CoverageProbe must reactively flip covered=true immediately on recovery without a subsequent UI store write')
    assert.ok(observedCoverage.includes(false) && observedCoverage.at(-1) === true)
    assert.ok(loadAttempts > attemptsBeforeRetry, 'Retry must re-run the lazy loader after reset()')

    // Runtime render errors inside OverlaysImpl must bubble straight to App's outer Contain/closeOverlays.
    runtimeThrow = true
    await React.act(async () => {
      root.render(React.createElement(OuterBoundary, null, React.createElement(Overlays, { actions, bump: 1 })))
    })
    assert.ok(container.querySelector('.outer-caught'), 'runtime modal error must bubble to outer Contain boundary')
    assert.equal(outerCaught, 1)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('Overlays lazy shell escalates to Reload window when async retry rejects across a macrotask', async () => {
  let attempts = 0
  const { Overlays } = await loadBundledUi(`
    export { Overlays } from './app/ui/src/overlays-shell.js'
  `, {
    extraPlugins: [{
      name: 'overlays-async-retry',
      setup(bundler) {
        bundler.onResolve({ filter: /retryable-lazy\.js$/ }, () => ({ path: 'retryable-lazy.js', namespace: 'rl-stub' }))
        bundler.onResolve({ filter: /overlays-lazy\.js$/ }, () => ({ path: 'overlays-lazy.js', namespace: 'ov-empty' }))
        bundler.onResolve({ filter: /notification-watcher\.js$/ }, () => ({ path: 'notification-watcher.js', namespace: 'nw-empty' }))
        bundler.onLoad({ filter: /.*/, namespace: 'ov-empty' }, () => ({ contents: 'export function Overlays() { return null }', loader: 'js' }))
        bundler.onLoad({ filter: /.*/, namespace: 'nw-empty' }, () => ({ contents: 'export function NotificationWatcher() { return null }', loader: 'js' }))
        bundler.onLoad({ filter: /.*/, namespace: 'rl-stub' }, () => ({
          contents: `
            const React = require('react')
            export function createChunkLoader(loaderFn, pattern) {
              if (pattern && String(pattern).includes('overlays-lazy')) {
                return async () => globalThis.__ovAsyncLoad()
              }
              return async () => loaderFn()
            }
            export function createRetryableLazy(loader, pick) {
              let Lazy = React.lazy(() => loader(0).then(mod => ({ default: pick(mod) })))
              function Wrapper(props) { return React.createElement(Lazy, props) }
              Wrapper.reset = () => { Lazy = React.lazy(() => loader(0).then(mod => ({ default: pick(mod) }))) }
              return Wrapper
            }
            export function reloadWindowSafely() {}
          `,
          loader: 'js',
        }))
      },
    }],
    sandboxExtras: {
      __ovAsyncLoad: async () => {
        attempts += 1
        await new Promise(r => setTimeout(r, 20))
        throw new Error(`async chunk fail #${attempts}`)
      },
    },
  })
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const origErr = console.error
  console.error = () => {}
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(Overlays, { actions: {} }))
    })
    await React.act(async () => {
      await new Promise(r => setTimeout(r, 60))
    })
    const firstEl = container.querySelector('[data-boundary="overlays"]')
    const firstBtn = firstEl?.querySelector('button')
    assert.ok(firstBtn, `first async failure renders compact overlay fallback (attempts=${attempts}, html=${container.innerHTML})`)
    assert.equal(firstBtn.textContent, 'Retry')
    await React.act(async () => {
      clickEl(firstBtn)
    })
    await React.act(async () => {
      await new Promise(r => setTimeout(r, 60))
    })
    const secondEl = container.querySelector('[data-boundary="overlays"]')
    const secondBtn = secondEl?.querySelector('button')
    assert.ok(secondBtn, `second async failure renders compact overlay fallback (attempts=${attempts}, html=${container.innerHTML})`)
    assert.equal(secondBtn.textContent, 'Reload window', 'retryCount must survive async Suspense suspension across macrotasks')
    assert.equal(attempts, 2)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})
