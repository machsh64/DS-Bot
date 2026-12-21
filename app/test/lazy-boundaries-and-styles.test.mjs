// Regression tests for PR #2447 review findings:
// 1. Chat-shared and cross-page CSS must be available without opening sibling Settings pages.
// 2. Retryable React.lazy boundaries for Terminal, SettingsDialog, Settings pages, and SettingsPalette.
// 3. Locale load failure diagnostics & retryability; deep-link scroll settle on late sibling resize.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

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

function readEagerCssText() {
  return [
    readFileSync(new URL('../../ds-bot/src/client/styles.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../../ds-bot/src/client/connectors.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../../ds-bot/src/client/feedback.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../../ds-bot/src/client/privacy-page.js', import.meta.url), 'utf8'),
    readFileSync(new URL('../../ds-bot/src/client/bot-settings.js', import.meta.url), 'utf8'),
  ].join('\n')
}

test('eager chat and shell styles cover ConnectorDock, MailForm, Privacy/Feedback links, and CommandPalette keycaps without opening Settings', () => {
  const mainSrc = readFileSync(new URL('../ui/src/main.js', import.meta.url), 'utf8')
  assert.doesNotMatch(mainSrc, /APPEARANCE_PAGE_CSS/, 'main.js must not eagerly import APPEARANCE_PAGE_CSS')
  assert.doesNotMatch(mainSrc, /SHORTCUTS_PAGE_CSS/, 'main.js must not eagerly import SHORTCUTS_PAGE_CSS')

  const eagerCss = readEagerCssText()
  assert.match(eagerCss, /\.bt-connector-mark\{[^}]*--bt-mark-ink:/, 'ConnectorDock/MailDock mark ink must live in eager CSS')
  assert.match(eagerCss, /\.bt-provider-pair\{[^}]*grid-template-columns:/, 'MailForm Other-mail 2-column grid must live in eager CSS')
  assert.match(eagerCss, /\.bt-about-link\{/, 'PrivacyPage/AboutPage external link layout must live in eager CSS')
  assert.match(eagerCss, /\.bt-fb-primary:disabled\{/, 'FeedbackPage disabled primary button style must live in eager CSS')
  assert.match(eagerCss, /\.bt-kbd\{/, 'CommandPalette KeyCaps style must live in eager CSS')
  assert.match(eagerCss, /\.bt-palette-kbd\{/, 'CommandPalette shortcut alignment must live in eager CSS')
})

test('lazy Settings page wrappers install all cross-page CSS dependencies and avoid duplicate SERVICES_CSS', () => {
  const lazySrc = readFileSync(new URL('../ui/src/settings-pages-lazy.js', import.meta.url), 'utf8')
  assert.match(lazySrc, /ImPage[\s\S]*CONNECTORS_PAGE_CSS/, 'ImPage must explicitly install CONNECTORS_PAGE_CSS alongside IM_CSS')
  assert.doesNotMatch(lazySrc, /SERVICES_CSS/, 'DeepSeekServicesPage already injects SERVICES_CSS inline; lazy wrapper must not duplicate it')
  assert.match(lazySrc, /APPEARANCE_PAGE_CSS/, 'AppearancePage lazy wrapper must install APPEARANCE_PAGE_CSS on demand')
  assert.match(lazySrc, /SHORTCUTS_PAGE_CSS/, 'ShortcutsPage lazy wrapper must install SHORTCUTS_PAGE_CSS on demand')
  // B1: multi-chunk pages (ImPage, OverviewPage) must use independent per-chunk loaders
  // so retrying one failed chunk never bypasses sibling chunk loads or ensureStyle().
  assert.match(lazySrc, /loadImChunk/, 'ImPage should use an independent chunk loader for im-page')
  assert.match(lazySrc, /loadConnectorsChunk/, 'ImPage should use an independent chunk loader for connectors-page')
  assert.match(lazySrc, /loadOverviewChunk/, 'OverviewPage should use an independent chunk loader for settings-overview')
  assert.match(lazySrc, /loadProvidersChunk/, 'OverviewPage should use an independent chunk loader for providers-page')
  // Non-blocking: SHORTCUTS_PAGE_CSS must not duplicate .bt-kbd* rules already in eager SHELL_CSS.
  const shortcutsSrc = readFileSync(new URL('../../ds-bot/src/client/shortcuts-page.js', import.meta.url), 'utf8')
  const shortcutsCss = shortcutsSrc.slice(shortcutsSrc.indexOf('export const SHORTCUTS_PAGE_CSS'))
  assert.doesNotMatch(shortcutsCss, /\.bt-kbd\{|\.bt-kbd-group\{|\.bt-palette-kbd\{/, 'SHORTCUTS_PAGE_CSS must not duplicate .bt-kbd* rules from SHELL_CSS')
})

test('createChunkLoader passes bustedUrl to parameterized custom loaders instead of bypassing them (B1)', async () => {
  const { createChunkLoader } = await import('../ui/src/retryable-lazy.js')
  const calls = []
  const loader = createChunkLoader((ctx) => {
    calls.push({ attempt: ctx.attempt, bustedUrl: ctx.bustedUrl, hasImportBusted: typeof ctx.importBusted === 'function' })
    if (ctx.attempt === 0) {
      return Promise.reject(new Error('Failed to fetch dynamically imported module: http://127.0.0.1:4123/assets/im-page-abc.js'))
    }
    return Promise.resolve({ ImPage: () => null, styled: true })
  }, /\/im-page(?:-[^/?#]+)?\.js(?:$|[?#])/i)

  await assert.rejects(() => loader(0), /im-page-abc\.js/)
  const recovered = await loader(1)
  assert.equal(recovered.styled, true, 'custom loader body and side effects must still execute on retry')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].attempt, 0)
  assert.equal(calls[0].bustedUrl, null)
  assert.equal(calls[1].attempt, 1)
  assert.equal(calls[1].bustedUrl, 'http://127.0.0.1:4123/assets/im-page-abc.js?retry=1')
  assert.equal(calls[1].hasImportBusted, true)
})

test('createChunkLoader escapes regex metacharacters in string chunk names', async () => {
  const { createChunkLoader } = await import('../ui/src/retryable-lazy.js')
  const calls = []
  const loader = createChunkLoader((ctx) => {
    calls.push(ctx)
    if (ctx.attempt === 0) {
      return Promise.reject(new Error('Failed to fetch dynamically imported module: http://127.0.0.1:4123/assets/foo.bar[1]-abc.js'))
    }
    return Promise.resolve({ ok: true })
  }, 'foo.bar[1]')

  await assert.rejects(() => loader(0), /foo\.bar\[1\]-abc\.js/)
  const recovered = await loader(1)
  assert.deepEqual(recovered, { ok: true })
  assert.equal(calls[1].bustedUrl, 'http://127.0.0.1:4123/assets/foo.bar[1]-abc.js?retry=1')
})

test('SlotErrorBoundary retries once with busting, then switches to Reload window and self-heals on resetKey change (B2)', async () => {
  const { createRetryableLazy, reloadWindowSafely } = await import('../ui/src/retryable-lazy.js')
  const { SlotErrorBoundary } = await import('../ui/src/slots.js')
  const { keepDraft } = await import('../../ds-bot/src/client/draft-keep.js')
  const { STORAGE } = await import('../../ds-bot/src/client/storage.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}
  try {
    // 1. Sub-chunk failure persists across bust retry -> switches to Reload window.
    let attempts = 0
    let reloadClicks = 0
    const PoisonedLazy = createRetryableLazy((attempt) => {
      attempts += 1
      return Promise.reject(new Error(`poisoned static sub-chunk vendor-xterm (attempt ${attempt})`))
    }, mod => mod.Target)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await React.act(async () => {
      root.render(React.createElement(SlotErrorBoundary, {
        slotName: 'workspace:terminal',
        resetKey: 'terminal:s1',
        onError: () => { PoisonedLazy.reset() },
        onRetry: () => { PoisonedLazy.reset() },
        onReload: () => { reloadClicks += 1 },
      }, React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'Loading…') },
        React.createElement(PoisonedLazy))))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })

    assert.equal(attempts, 1)
    let btn = container.querySelector('.dsb-slot-error')?.querySelector('button')
    assert.equal(btn?.textContent, 'Retry', 'first failure should offer Retry')

    // Click Retry -> attempt 1 still fails (simulating poisoned static sub-chunk).
    await React.act(async () => {
      clickEl(btn)
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(attempts, 2)
    btn = container.querySelector('.dsb-slot-error')?.querySelector('button')
    assert.equal(btn?.textContent, 'Reload window', 'persistent failure after bust retry must switch to Reload window')

    await React.act(async () => { clickEl(btn) })
    assert.equal(reloadClicks, 1, 'clicking Reload window must invoke reload')

    // 2. Switching resetKey (e.g. switching sessions) without clicking Retry self-heals because onError reset Lazy.
    let selfHealAttempts = 0
    let failFirst = true
    const SelfHealLazy = createRetryableLazy((attempt) => {
      selfHealAttempts += 1
      if (failFirst) return Promise.reject(new Error(`transient #${attempt}`))
      return Promise.resolve({ Target: () => React.createElement('div', { className: 'healed-view' }, `Healed #${attempt}`) })
    }, mod => mod.Target)

    await React.act(async () => {
      root.render(React.createElement(SlotErrorBoundary, {
        key: 'self-heal',
        slotName: 'workspace:terminal',
        resetKey: 'terminal:sh-1',
        onError: () => { SelfHealLazy.reset() },
        onRetry: () => { SelfHealLazy.reset() },
      }, React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'Loading…') },
        React.createElement(SelfHealLazy))))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(selfHealAttempts, 1)
    assert.ok(container.querySelector('.dsb-slot-error'))

    // Chunk recovers and user switches to session s2 without clicking Retry.
    failFirst = false
    await React.act(async () => {
      root.render(React.createElement(SlotErrorBoundary, {
        key: 'self-heal',
        slotName: 'workspace:terminal',
        resetKey: 'terminal:sh-2',
        onError: () => { SelfHealLazy.reset() },
        onRetry: () => { SelfHealLazy.reset() },
      }, React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'Loading…') },
        React.createElement(SelfHealLazy))))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(selfHealAttempts, 2)
    assert.equal(container.querySelector('.healed-view')?.textContent, 'Healed #1')

    // 3. reloadWindowSafely flushes any debounced composer draft into localStorage before calling location.reload().
    const origLocation = globalThis.location
    const origStorage = globalThis.localStorage
    const store = new Map()
    globalThis.localStorage = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)) },
      removeItem: k => { store.delete(k) },
    }
    let reloaded = 0
    globalThis.location = { reload() { reloaded += 1 } }
    try {
      keepDraft({ chatId: 'bot-1', part: 'p1', text: 'unsent draft text', files: [] }, globalThis.localStorage, { deferMs: 5000 })
      reloadWindowSafely()
      assert.equal(reloaded, 1)
      const stored = JSON.parse(globalThis.localStorage.getItem(STORAGE.drafts) ?? '{}')
      assert.equal(stored['bot-1']?.text, 'unsent draft text', 'debounced draft must be flushed before reload')
    } finally {
      globalThis.location = origLocation
      globalThis.localStorage = origStorage
    }

    await React.act(async () => { root.unmount() })
    container.remove()
  } finally {
    console.error = origErr
  }
})

test('createLocale holds previous display language until switched dictionary registers (no English flash) and bumps getSnapshot().revision', async () => {
  const { createLocale } = await import('../ui/src/locale.js')
  const store = new Map()
  const storage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  }
  const locale = createLocale('zh-CN', { storage })
  locale.register('ds-bot', 'zh', { Settings: '设置' })
  const translate = locale.bind('ds-bot')
  assert.equal(translate('Settings'), '设置')

  const events = []
  locale.subscribe(ev => events.push({ ...ev, revision: locale.getSnapshot().revision }))

  // Switch to Japanese before ja dictionary arrives: active updates, but rendered copy stays Chinese (no English flash).
  locale.setLocale('ja')
  assert.equal(locale.getLocale().active, 'ja')
  assert.equal(translate('Settings'), '设置', 'must hold previous language while new dictionary is still loading')
  assert.equal(typeof events.at(-1)?.revision, 'number', 'getSnapshot().revision should increment on switch')

  // Once Japanese dictionary registers, copy switches directly from Chinese to Japanese.
  locale.register('ds-bot', 'ja', { Settings: '設定' })
  assert.equal(translate('Settings'), '設定')
  assert.ok(events.at(-1).revision > events[0].revision)

  // Switching to English takes effect immediately (English needs no dictionary).
  locale.setLocale('en')
  assert.equal(translate('Settings'), 'Settings')
  locale.dispose()
})

test('createRetryableLazy + SlotErrorBoundary recovers from dynamic import failure on Retry in real React DOM', async () => {
  const { createRetryableLazy } = await import('../ui/src/retryable-lazy.js')
  const { SlotErrorBoundary } = await import('../ui/src/slots.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}
  try {
    let attempts = 0
    let shouldFail = true
    const LazyView = createRetryableLazy((attempt) => {
      attempts += 1
      if (shouldFail) return Promise.reject(new Error(`chunk load failed #${attempt}`))
      return Promise.resolve({ Target: () => React.createElement('div', { className: 'recovered-view' }, `Recovered on attempt ${attempt}`) })
    }, mod => mod.Target)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await React.act(async () => {
      root.render(React.createElement(SlotErrorBoundary, {
        slotName: 'test:lazy',
        resetKey: 'k1',
        onRetry: () => { LazyView.reset() },
      }, React.createElement(React.Suspense, { fallback: React.createElement('div', { className: 'dsb-rp-empty' }, 'Loading…') },
        React.createElement(LazyView))))
    })
    // Wait for rejected import microtask + React error boundary settle.
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })

    assert.equal(attempts, 1)
    const errBox = container.querySelector('.dsb-slot-error')
    assert.ok(errBox, 'error boundary must render local failure UI')
    const retryBtn = errBox.querySelector('button')
    assert.ok(retryBtn, 'error boundary must expose Retry button')

    // Recover the dynamic import and click Retry.
    shouldFail = false
    await React.act(async () => {
      clickEl(retryBtn)
      await new Promise(r => setTimeout(r, 20))
    })

    assert.equal(attempts, 2)
    assert.equal(container.querySelector('.dsb-slot-error'), null, 'error UI must clear after successful retry')
    assert.equal(container.querySelector('.recovered-view')?.textContent, 'Recovered on attempt 1')

    await React.act(async () => { root.unmount() })
    container.remove()
  } finally {
    console.error = origErr
  }
})

test('WorkspacePaneBody terminal uses SlotErrorBoundary, Loading fallback, and retryable lazy loader without duplicate reset', () => {
  const rpSrc = readFileSync(new URL('../ui/src/right-panel.js', import.meta.url), 'utf8')
  assert.match(rpSrc, /createRetryableLazy/, 'right-panel.js must use createRetryableLazy for WorkspaceTerminal')
  assert.match(rpSrc, /slotName:\s*['"]workspace:terminal['"]/, 'terminal pane must be isolated by a local SlotErrorBoundary')
  assert.match(rpSrc, /className:\s*['"]dsb-rp-empty['"][\s\S]*t\(['"]Loading…['"]\)/, 'terminal Suspense fallback must use .dsb-rp-empty Loading…')
  assert.match(rpSrc, /onError:\s*\(\)\s*=>\s*\{\s*WorkspaceTerminal\.reset\?\.\(\)\s*\}/, 'terminal SlotErrorBoundary onError must reset the lazy loader')
  assert.doesNotMatch(rpSrc, /onRetry:\s*\(\)\s*=>\s*\{\s*WorkspaceTerminal\.reset\?\.\(\)\s*\}/, 'terminal SlotErrorBoundary must not double-call WorkspaceTerminal.reset in both onError and onRetry')
  const pagesSrc = readFileSync(new URL('../ui/src/settings-pages-lazy.js', import.meta.url), 'utf8')
  assert.match(pagesSrc, /onError:\s*\(\)\s*=>\s*\{\s*Lazy\.reset\(\)\s*\}/, 'LazySettingsPage onError must reset the lazy loader')
  assert.doesNotMatch(pagesSrc, /onRetry:\s*\(\)\s*=>\s*\{\s*Lazy\.reset\(\)\s*\}/, 'LazySettingsPage must not double-call Lazy.reset in both onError and onRetry')
})

test('reloadWindowSafely reloads immediately without attachments and confirms before discarding unsent attachments (B4)', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { reloadWindowSafely } from './app/ui/src/retryable-lazy.js'",
        "export { ReloadConfirmHost } from './ds-bot/src/client/reload-recovery.js'",
        "export { forgetKeptFiles, hasKeptDraftFiles, keepDraft } from './ds-bot/src/client/draft-keep.js'",
      ].join('\n'),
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
  })

  const React = await import('react')
  const ReactDOM = await import('react-dom')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const store = new Map()
  const fakeStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: k => { store.delete(k) },
  }
  let reloaded = 0
  const fakeLocation = { reload() { reloaded += 1 } }
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: fakeStorage,
    location: fakeLocation,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  const { reloadWindowSafely, ReloadConfirmHost, forgetKeptFiles, hasKeptDraftFiles, keepDraft } = mod.exports

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let mounted = true
  try {
    forgetKeptFiles()
    await React.act(async () => {
      root.render(React.createElement(ReloadConfirmHost))
    })

    // 1. No unsent attachments -> reloads immediately without confirmation dialog.
    assert.equal(hasKeptDraftFiles(), false)
    await React.act(async () => { reloadWindowSafely() })
    assert.equal(reloaded, 1, 'should reload immediately when no unsent attachments exist')
    assert.equal(document.querySelector('[role="alertdialog"]'), null, 'no dialog when no attachments exist')

    // 2. Stage an in-memory attachment (e.g. long folded paste) -> shows confirmation dialog.
    keepDraft({
      chatId: 'bot-paste',
      part: 'p1',
      text: '',
      files: [{ kind: 'file', file: { name: 'paste-1.txt' }, pastedText: 'long log content' }],
    }, fakeStorage)
    assert.equal(hasKeptDraftFiles(), true)

    await React.act(async () => { reloadWindowSafely() })
    assert.equal(reloaded, 1, 'must NOT reload immediately when unsent attachments exist')
    const dialog = document.querySelector('[role="alertdialog"]')
    assert.ok(dialog, 'must show confirmation alertdialog when unsent attachments exist')
    assert.match(dialog.textContent, /Unsent attachments will be removed/, 'dialog must warn about unsent attachments')

    // Cancel keeps attachments intact and does not reload.
    const buttons = [...dialog.querySelectorAll('button')]
    const cancelBtn = buttons.find(b => b.textContent === 'Cancel')
    const reloadBtn = buttons.find(b => b.textContent === 'Reload window')
    assert.ok(cancelBtn, 'confirmation dialog must offer Cancel button')
    assert.ok(reloadBtn, 'confirmation dialog must offer Reload window button')

    // Focus starts on Cancel and Tab / Shift+Tab wrap within the dialog (useModalFocusTrap).
    assert.equal(document.activeElement, cancelBtn, 'initial focus must land on Cancel')
    document.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: true, preventDefault() {}, stopPropagation() {} })
    assert.equal(document.activeElement, reloadBtn, 'Shift+Tab from Cancel must wrap to Reload window')
    document.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: false, preventDefault() {}, stopPropagation() {} })
    assert.equal(document.activeElement, cancelBtn, 'Tab from Reload window must wrap back to Cancel')

    await React.act(async () => {
      clickEl(cancelBtn)
      await new Promise(r => setTimeout(r, 200))
    })
    assert.equal(reloaded, 1, 'canceling confirmation must not reload')
    assert.equal(hasKeptDraftFiles(), true, 'canceling must preserve unsent attachments')
    assert.equal(document.querySelector('[role="alertdialog"]'), null, 'dialog must close after cancel')

    // Re-trigger and confirm -> reloads window.
    await React.act(async () => { reloadWindowSafely() })
    const dialog2 = document.querySelector('[role="alertdialog"]')
    assert.ok(dialog2)
    const confirmBtn = [...dialog2.querySelectorAll('button')].find(b => b.textContent === 'Reload window')
    assert.ok(confirmBtn, 'confirmation dialog must offer Reload window confirm button')
    await React.act(async () => { clickEl(confirmBtn) })
    assert.equal(reloaded, 2, 'confirming dialog must reload window')

    await React.act(async () => { root.unmount() })
    mounted = false
    container.remove()

    // 3. No host mounted AND no globalThis.confirm -> non-silent onBlocked feedback, no reload, attachments kept.
    let blockedReason = null
    const outcome = reloadWindowSafely({ onBlocked: (reason) => { blockedReason = reason } })
    assert.equal(outcome, 'blocked', 'must return blocked when neither confirmation host nor confirm() is available')
    assert.equal(reloaded, 2, 'must not reload when confirmation cannot be shown')
    assert.equal(hasKeptDraftFiles(), true, 'must keep attachments when reload is blocked')
    assert.match(String(blockedReason), /Unsent attachments will be removed/, 'must report visible warning via onBlocked')
  } finally {
    if (mounted) await React.act(async () => { root.unmount() })
    container.remove()
    forgetKeptFiles()
  }
})

test('reloadWindowSafely guards failed-send bar attachments when composer is empty and allows reload once cleared', async () => {
  const teamSrc = readFileSync(new URL('../ui/src/team.js', import.meta.url), 'utf8')
  assert.match(teamSrc, /from ['"]\.\/failed-send-bar\.js['"]/, 'team.js must eagerly import failed-send-bar.js so the reload guard registers on boot')

  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { reloadWindowSafely } from './app/ui/src/retryable-lazy.js'",
        "export { pendingFailedByChat, hasPendingFailedAttachments, hasUnpersistedFailedSends, upsertFailedSend, clearFailedSends, pruneFailedSends } from './app/ui/src/failed-send-bar.js'",
        "export { ReloadConfirmHost } from './ds-bot/src/client/reload-recovery.js'",
        "export { forgetKeptFiles, hasKeptDraftFiles } from './ds-bot/src/client/draft-keep.js'",
      ].join('\n'),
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
  })

  const React = await import('react')
  const ReactDOM = await import('react-dom')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const store = new Map()
  const fakeStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: k => { store.delete(k) },
  }
  let reloaded = 0
  const fakeLocation = { reload() { reloaded += 1 } }
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: fakeStorage,
    location: fakeLocation,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  const {
    reloadWindowSafely,
    pendingFailedByChat,
    hasPendingFailedAttachments,
    hasUnpersistedFailedSends,
    upsertFailedSend,
    clearFailedSends,
    pruneFailedSends,
    ReloadConfirmHost,
    forgetKeptFiles,
    hasKeptDraftFiles,
  } = mod.exports

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let mounted = true
  try {
    forgetKeptFiles()
    clearFailedSends()
    await React.act(async () => {
      root.render(React.createElement(ReloadConfirmHost))
    })

    // Composer is empty, failed send has only text (no attachments) -> direct reload.
    assert.equal(hasKeptDraftFiles(), false)
    pendingFailedByChat.set('bot-text-only', [{ id: 'fail-text', text: 'hello', items: [], error: 'network' }])
    assert.equal(hasPendingFailedAttachments(), false)
    assert.equal(reloadWindowSafely(), 'reloaded')
    assert.equal(reloaded, 1)
    clearFailedSends()

    // Composer is STILL empty, one failed send with an attachment sits in pendingFailedByChat.
    pendingFailedByChat.set('bot-failed-att', [{
      id: 'fail-1',
      text: 'see attached',
      items: [{ id: 'att-1', name: 'report.pdf', size: 1024, isImage: false, file: { name: 'report.pdf' } }],
      error: 'offline',
    }])
    assert.equal(hasKeptDraftFiles(), false)
    assert.equal(hasPendingFailedAttachments(), true)

    let outcome = null
    await React.act(async () => { outcome = reloadWindowSafely() })
    assert.equal(outcome, 'confirming', 'must open confirm host instead of silently reloading failed-send attachment')
    assert.equal(reloaded, 1, 'must NOT reload immediately when failed-send bar holds an attachment')
    const dialog = document.querySelector('[role="alertdialog"]')
    assert.ok(dialog, 'must render confirmation dialog for failed-send attachment')
    assert.match(dialog.textContent, /Unsent attachments will be removed/)

    // Cancel preserves failed send and does not reload.
    const cancelBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Cancel')
    await React.act(async () => {
      clickEl(cancelBtn)
      await new Promise(r => setTimeout(r, 200))
    })
    assert.equal(reloaded, 1)
    assert.equal(hasPendingFailedAttachments(), true)
    assert.equal(document.querySelector('[role="alertdialog"]'), null)

    // Confirming reloads the window.
    await React.act(async () => { outcome = reloadWindowSafely() })
    assert.equal(outcome, 'confirming')
    const confirmBtn = [...document.querySelector('[role="alertdialog"]').querySelectorAll('button')].find(b => b.textContent === 'Reload window')
    await React.act(async () => { clickEl(confirmBtn) })
    assert.equal(reloaded, 2, 'confirming dialog must proceed with reload')

    // Without host or globalThis.confirm, returns blocked without calling reload.
    await React.act(async () => { root.unmount() })
    mounted = false
    container.remove()
    let blockedReason = null
    outcome = reloadWindowSafely({ onBlocked: (reason) => { blockedReason = reason } })
    assert.equal(outcome, 'blocked', 'must block when neither host nor confirm() exists')
    assert.equal(reloaded, 2, 'blocked reload must not call location.reload')
    assert.match(String(blockedReason), /Unsent attachments will be removed/)

    // Pruning / dismissing the failed send clears the guard and allows direct reload again.
    pruneFailedSends(['bot-failed-att'])
    assert.equal(hasPendingFailedAttachments(), false)
    assert.equal(reloadWindowSafely(), 'reloaded')
    assert.equal(reloaded, 3, 'dismissing/pruning failed sends must allow direct reload again')

    // PR #3128 R51 P2-2: Unpersisted pure-text failed send opens ReloadConfirmHost with
    // explicit message-loss warning (not attachment-only copy).
    const origSetItem = fakeStorage.setItem
    fakeStorage.setItem = () => { throw new Error('QuotaExceededError') }
    try {
      const persisted = upsertFailedSend('bot-unpersisted-text', { id: 'fail-unpersisted', text: 'unsaved pure text', items: [], error: 'offline' })
      assert.equal(persisted, false)
      assert.equal(hasPendingFailedAttachments(), false)
      assert.equal(hasUnpersistedFailedSends(), true)

      const container2 = document.createElement('div')
      document.body.appendChild(container2)
      const root2 = createRoot(container2)
      try {
        await React.act(async () => { root2.render(React.createElement(ReloadConfirmHost)) })
        await React.act(async () => { outcome = reloadWindowSafely() })
        assert.equal(outcome, 'confirming')
        const dialog2 = document.querySelector('[role="alertdialog"]')
        assert.ok(dialog2)
        assert.match(dialog2.textContent, /Unsent messages could not be saved and will be lost/)
        assert.doesNotMatch(dialog2.textContent, /^.*Unsent attachments will be removed\.$/)
      } finally {
        await React.act(async () => { root2.unmount() })
        container2.remove()
      }
    } finally {
      fakeStorage.setItem = origSetItem
      clearFailedSends()
    }
  } finally {
    if (mounted) await React.act(async () => { root.unmount() })
    container.remove()
    clearFailedSends()
    forgetKeptFiles()
  }
})

test('SettingsPalette failure in SettingsDialog is caught locally without unmounting SettingsDialog', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { SettingsDialog } from './ds-bot/src/client/settings.js'",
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
    plugins: [{
      name: 'palette-fail-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives', namespace: 'stub' }))
        bundler.onResolve({ filter: /settings-pages\.js$/ }, () => ({ path: 'pages', namespace: 'stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path === 'primitives') {
            return { contents: 'export const IconAgentPresetOutlineMedium = () => null; export const IconArchiveOutlineMedium = () => null; export const IconSettingsOutlineMedium = () => null; export const IconUserOutlineMedium = () => null; export const RiskConfirmation = () => null;\n', loader: 'js' }
          }
          return {
            contents: `
              import { createElement as h } from 'react'
              const ok = name => () => h('div', { 'data-page': name }, name)
              export const OverviewPage = ok('overview')
              export const AboutPage = ok('about')
              export const ApiPage = ok('api')
              export const AppearancePage = ok('appearance')
              export const BotModelsPage = ok('bot-models')
              export const BotSettingsForm = ok('bot-settings')
              export const BrowserPage = ok('browser')
              export const CapabilitiesPage = ok('capabilities')
              export const CloudAccountPage = ok('cloud-account')
              export const ComputerPage = ok('computer')
              export const ConnectorsPage = ok('connectors')
              export const CreateBot = ok('create-bot')
              export const DeepSeekServicesPage = ok('services')
              export const FeedbackPage = ok('feedback')
              export const GroupSettingsForm = ok('group-settings')
              export const ImPage = ok('im')
              export const KeptPrivateSection = ok('kept-private')
              export const LocalAgentsPage = ok('local-agents')
              export const NewGroupForm = ok('new-group')
              export const PhonePage = ok('phone')
              export const PluginsPage = ok('plugins')
              export const PrivacyPage = ok('privacy')
              export const ProviderPage = ok('provider')
              export const ProvidersPage = ok('providers')
              export const SchedulesPage = ok('schedules')
              export const SecretsPage = ok('secrets')
              export const ShortcutsPage = ok('shortcuts')
              export const UsagePage = ok('usage')
              export function SettingsPalette() {
                globalThis.__paletteAttempts = (globalThis.__paletteAttempts || 0) + 1
                if (globalThis.__paletteFail) throw new Error('settings-palette chunk failed')
                return h('div', { className: 'bt-palette-ok' }, 'Palette Ready')
              }
              SettingsPalette.reset = () => { globalThis.__paletteResets = (globalThis.__paletteResets || 0) + 1 }
            `,
            loader: 'js',
          }
        })
      },
    }],
  })

  const React = await import('react')
  const ReactDOM = await import('react-dom')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const origErr = console.error
  console.error = () => {}
  try {
    const mod = { exports: {} }
    const sandbox = {
      module: mod,
      exports: mod.exports,
      __paletteFail: true,
      __paletteAttempts: 0,
      __paletteResets: 0,
      window: globalThis.window,
      document: globalThis.document,
      navigator: globalThis.navigator,
      localStorage: globalThis.localStorage,
      console: { ...console, error() {} },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: cb => setTimeout(cb, 0),
      cancelAnimationFrame: clearTimeout,
      require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
    }
    sandbox.globalThis = sandbox
    runInNewContext(outputFiles[0].text, sandbox)
    const { SettingsDialog } = mod.exports

    let outerCaught = null
    class OuterBoundary extends React.Component {
      state = { failed: false }
      static getDerivedStateFromError() { return { failed: true } }
      componentDidCatch(err) { outerCaught = err }
      render() { return this.state.failed ? React.createElement('div', null, 'OUTER_FAILED') : this.props.children }
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const roster = { bots: [], rooms: [], byId: {}, roomsById: {}, models: [], prefs: {} }
    const actions = { openSettings() {}, closeSettings() {}, folders: async () => ({}) }

    await React.act(async () => {
      root.render(React.createElement(OuterBoundary, null,
        React.createElement(SettingsDialog, { page: 'overview', roster, actions })))
    })

    const searchBtn = container.querySelector('.bt-set-search')
    assert.ok(searchBtn, 'Settings search button should exist')
    await React.act(async () => {
      clickEl(searchBtn)
    })

    assert.equal(outerCaught, null, 'SettingsPalette failure must NOT bubble out of SettingsDialog')
    assert.ok(container.querySelector('.bt-settings'), 'SettingsDialog must remain mounted after palette failure')
    assert.ok(sandbox.__paletteResets >= 1, 'SettingsPalette.reset() must be called so next attempt retries')
    assert.match(container.textContent, /could not be shown|error/i, 'Settings should surface a palette load error')

    // Now chunk recovers -> clicking Search again succeeds and renders the palette.
    sandbox.__paletteFail = false
    await React.act(async () => {
      clickEl(container.querySelector('.bt-set-search'))
    })
    assert.ok(container.querySelector('.bt-palette-ok'), 'retrying SettingsPalette after recovery must succeed')

    await React.act(async () => { root.unmount() })
    container.remove()
  } finally {
    console.error = origErr
  }
})

test('i18n logs diagnostics on locale load failure instead of swallowing silently', () => {
  const i18nSrc = readFileSync(new URL('../../ds-bot/src/client/i18n.js', import.meta.url), 'utf8')
  const mainSrc = readFileSync(new URL('../ui/src/main.js', import.meta.url), 'utf8')
  assert.doesNotMatch(i18nSrc, /ensureLocale\([^)]*\)\.catch\(\(\) => \{\}\)/, 'i18n.js must log locale load failures instead of empty catch')
  assert.doesNotMatch(mainSrc, /ensureLocale\([^)]*\)\.catch\(\(\) => \{\}\)/, 'main.js must log initial locale load failures instead of empty catch')
})

test('Settings multi-part deep-link scroll observes sibling resize after 420ms until user scrolls', () => {
  const settingsSrc = readFileSync(new URL('../../ds-bot/src/client/settings.js', import.meta.url), 'utf8')
  assert.match(settingsSrc, /ResizeObserver/, 'settings.js should observe part container resizes so late lazy siblings do not push deep-linked targets out of view')
})

test('createRetryableLazy.preload renders synchronously on first mount, deduplicates loads, preserves mounted identity, and isolates preload failures', async () => {
  const { createRetryableLazy, scheduleIdlePreload } = await import('../ui/src/retryable-lazy.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  // 1. Preload before first render -> renders synchronously on first mount without ever showing Suspense fallback.
  let loadCount = 0
  let fallbackShown = 0
  const Fallback = () => { fallbackShown += 1; return React.createElement('div', { className: 'suspense-fallback' }, 'Loading…') }
  const Preloaded = createRetryableLazy(async (attempt) => {
    loadCount += 1
    return { Panel: ({ label }) => React.createElement('div', { className: 'instant-panel' }, `${label}#${attempt}`) }
  }, mod => mod.Panel)

  assert.equal(Preloaded.isLoaded(), false)
  // Concurrent preload() calls must deduplicate into one loader invocation.
  const [c1, c2] = await Promise.all([Preloaded.preload(), Preloaded.preload()])
  assert.equal(typeof c1, 'function')
  assert.equal(c1, c2)
  assert.equal(loadCount, 1)
  assert.equal(Preloaded.isLoaded(), true)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(React.Suspense, { fallback: React.createElement(Fallback) },
        React.createElement(Preloaded, { label: 'inbox' })))
    })
    assert.equal(fallbackShown, 0, 'preloaded component must bypass Suspense fallback completely on first mount')
    assert.equal(container.querySelector('.instant-panel')?.textContent, 'inbox#0')

    // 2. Non-preloaded mount must keep stable element type across re-renders (no unmount/remount after resolving).
    let mounts = 0
    const StatefulView = ({ tick }) => {
      React.useEffect(() => { mounts += 1 }, [])
      return React.createElement('div', { className: 'stateful-view' }, `tick:${tick}`)
    }
    const Deferred = createRetryableLazy(async () => ({ View: StatefulView }), mod => mod.View)
    await React.act(async () => {
      root.render(React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'wait') },
        React.createElement(Deferred, { tick: 1 })))
      await new Promise(r => setTimeout(r, 10))
    })
    assert.equal(mounts, 1)
    assert.equal(Deferred.isLoaded(), true)
    await React.act(async () => {
      root.render(React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'wait') },
        React.createElement(Deferred, { tick: 2 })))
    })
    assert.equal(mounts, 1, 're-rendering after lazy resolution must never change fiber type or remount the view')
    assert.equal(container.querySelector('.stateful-view')?.textContent, 'tick:2')

    // 3. Failed preload swallows error, leaves attempt at 0, and lets a later preload/render succeed cleanly.
    let failNext = true
    const Flaky = createRetryableLazy(async (attempt) => {
      if (failNext) throw new Error(`offline#${attempt}`)
      return { Ok: () => React.createElement('div', { className: 'flaky-ok' }, `ok#${attempt}`) }
    }, mod => mod.Ok)
    assert.equal(await Flaky.preload(), null)
    assert.equal(Flaky.attempt(), 0, 'failed preload must not poison attempt counter')
    assert.equal(Flaky.isLoaded(), false)
    failNext = false
    assert.equal(typeof (await Flaky.preload()), 'function')
    assert.equal(Flaky.isLoaded(), true)

    // 4. reset() invalidates in-flight preload so stale resolutions cannot populate the new attempt epoch.
    let resolveStale
    const StaleGuarded = createRetryableLazy((attempt) => {
      if (attempt === 0) return new Promise((resolve) => { resolveStale = resolve })
      return Promise.resolve({ V: () => React.createElement('div', null, `fresh#${attempt}`) })
    }, mod => mod.V)
    const pendingStale = StaleGuarded.preload()
    await Promise.resolve()
    StaleGuarded.reset()
    assert.equal(StaleGuarded.attempt(), 1)
    resolveStale({ V: () => React.createElement('div', null, 'stale#0') })
    await pendingStale
    assert.equal(StaleGuarded.isLoaded(), false, 'stale preload settling after reset() must not mark new epoch loaded')

    // 5. scheduleIdlePreload no-ops in React act() test environment.
    let ran = false
    const cancel = scheduleIdlePreload(() => { ran = true }, 0)
    await new Promise(r => setTimeout(r, 15))
    cancel()
    assert.equal(ran, false, 'scheduleIdlePreload must no-op when IS_REACT_ACT_ENVIRONMENT is true')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('PR #3128 R3 P2-1: failed-send-bar-lazy reloads chunk after initial import failure on ChatErrorBoundary Retry and direct remount', async () => {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  // Bundle the real failed-send-bar-lazy.js + ChatErrorBoundary with an injectable dynamic import hook
  // so we can deterministically fail the first chunk load and succeed on retry/remount.
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { FailedSendBar } from './ui/src/lazy-client/failed-send-bar-lazy.js'
        export { ChatErrorBoundary } from './ui/src/error-boundary.js'
      `,
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'inject-failed-send-bar-import',
      setup(bundler) {
        bundler.onResolve({ filter: /ds-bot\/src\/client\/error-boundary\.js$/ }, () => ({
          path: 'error-boundary-stub',
          namespace: 'stub',
        }))
        bundler.onLoad({ filter: /^error-boundary-stub$/, namespace: 'stub' }, () => ({
          contents: 'export const renderCardErrorFallback = () => null',
          loader: 'js',
        }))
        bundler.onLoad({ filter: /failed-send-bar-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace(
            "() => import('../failed-send-bar.js')",
            '() => globalThis.__TEST_LOAD_FAILED_SEND_BAR__()',
          )
          assert.notEqual(patched, src, 'expected dynamic import in failed-send-bar-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })

  let loadCalls = 0
  let shouldFail = true
  let retriedEntries = []
  const RealFailedSendBar = ({ items, onRetry }) => React.createElement(
    'div',
    { className: 'dsb-failed-bar', 'data-failed-sends': '' },
    items.map(item => React.createElement(
      'button',
      { key: item.id, type: 'button', className: 'dsb-failed-retry', onClick: () => onRetry?.(item) },
      `Retry ${item.text}`,
    )),
  )
  globalThis.__TEST_LOAD_FAILED_SEND_BAR__ = () => {
    loadCalls += 1
    if (shouldFail) return Promise.reject(new Error(`chunk load failed #${loadCalls}`))
    return Promise.resolve({ FailedSendBar: RealFailedSendBar })
  }

  const modExports = {}
  const mod = { exports: modExports }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => {
      if (id === 'react') return React
      throw new Error(`Unexpected require: ${id}`)
    },
    mod,
    modExports,
  )
  const { FailedSendBar, ChatErrorBoundary } = mod.exports

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const origErr = console.error
  console.error = () => {}
  try {
    const failedItem = { id: 'f1', text: 'unsent msg', items: [], phase: 'delivered-unknown' }
    const ComposerShell = () => React.createElement(
      'div',
      { className: 'composer-shell' },
      React.createElement(FailedSendBar, { items: [failedItem], onRetry: item => retriedEntries.push(item.id) }),
      React.createElement('textarea', { className: 'composer-input', defaultValue: 'draft' }),
    )

    // 1. First mount fails chunk load -> ChatErrorBoundary catches and shows Retry button.
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, { name: 'composer', variant: 'compact' }, React.createElement(ComposerShell)))
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(loadCalls, 1)
    assert.equal(container.querySelector('.composer-input'), null, 'boundary should show fallback while failed')
    const retryBtn = container.querySelector('button')
    assert.ok(retryBtn && /Retry/i.test(retryBtn.textContent), 'ChatErrorBoundary should offer Retry')

    // 2. Chunk becomes available -> click Retry on ChatErrorBoundary -> remounts, reloads chunk, restores input & FailedSendBar!
    shouldFail = false
    await React.act(async () => {
      clickEl(retryBtn)
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(loadCalls, 2, 'ErrorBoundary Retry must re-invoke chunk loader')
    assert.ok(container.querySelector('.composer-input'), 'composer input must be restored after Retry')
    const failedRetryBtn = container.querySelector('.dsb-failed-retry')
    assert.ok(failedRetryBtn, 'FailedSendBar must render after Retry succeeds')
    await React.act(async () => { clickEl(failedRetryBtn) })
    assert.deepEqual(retriedEntries, ['f1'], 'FailedSendBar Retry action must remain functional')

    // 3. Also verify direct unmount + remount without ErrorBoundary.onRetry reloads after failure.
    FailedSendBar.reset()
    shouldFail = true
    const callsBeforeDirect = loadCalls
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, { name: 'direct', variant: 'compact' },
        React.createElement(FailedSendBar, { items: [failedItem] })))
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(loadCalls, callsBeforeDirect + 1)
    await React.act(async () => { root.render(null) })
    shouldFail = false
    await React.act(async () => {
      root.render(React.createElement(FailedSendBar, { items: [failedItem] }))
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(loadCalls, callsBeforeDirect + 2, 'direct remount after failure must reload chunk')
    assert.ok(container.querySelector('.dsb-failed-bar'))
  } finally {
    console.error = origErr
    delete globalThis.__TEST_LOAD_FAILED_SEND_BAR__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('PR #3128 R3 P2-2: classic-lazy ClassicPromptTrace keeps mounted after first open and preserves Older steps pagination & step selection across tab switches', async () => {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  const origInnerWidth = window.innerWidth
  const origInnerHeight = window.innerHeight
  window.innerWidth = 1024
  window.innerHeight = 768
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const traceRequests = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.endpoint === 'session-trace') {
      traceRequests.push(body.payload)
      const beforeSeq = body.payload.beforeSeq
      if (beforeSeq === 10) {
        const chosen = body.payload.turn === 1 && body.payload.step === 1
          ? { turn: 1, step: 1 }
          : { turn: 1, step: 2 }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            value: {
              sessionId: 'classic-s1',
              steps: [{ turn: 1, step: 1 }, { turn: 1, step: 2 }],
              nextBeforeSeq: null,
              selected: chosen,
              prompt: { header: null, system: null, messages: [{ id: `m-${chosen.turn}-${chosen.step}`, role: 'user', content: [{ type: 'text', text: `older page turn ${chosen.turn} step ${chosen.step}` }] }], omitted: { header: false, system: false, messages: 0 } },
            },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            sessionId: 'classic-s1',
            steps: [{ turn: 2, step: 1 }],
            nextBeforeSeq: 10,
            selected: { turn: 2, step: 1 },
            prompt: { header: null, system: null, messages: [{ id: 'm-2-1', role: 'user', content: [{ type: 'text', text: 'latest page turn 2 step 1' }] }], omitted: { header: false, system: false, messages: 0 } },
          },
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const ReactDom = await import('react-dom')
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { ClassicPromptTrace } from './ui/src/lazy-client/classic-lazy.js'
        export * as ClassicSessionUi from './ui/src/classic-session-ui.js'
      `,
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [`${appDir}/node_modules`],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'inline-classic-session-ui',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({
          path: fileURLToPath(new URL('../ui/src/primitives.js', import.meta.url)),
        }))
        bundler.onLoad({ filter: /classic-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          return {
            contents: src.replace(
              "() => import('../classic-session-ui.js')",
              '() => Promise.resolve(globalThis.__TEST_CLASSIC_SESSION_UI__)',
            ),
            loader: 'js',
          }
        })
      },
    }],
  })
  const modExports = {}
  const mod = { exports: modExports }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDom
      throw new Error(`Unexpected require: ${id}`)
    },
    mod,
    modExports,
  )
  globalThis.__TEST_CLASSIC_SESSION_UI__ = mod.exports.ClassicSessionUi
  const { ClassicPromptTrace } = mod.exports
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const data = {
    cursor: { subscribe: () => () => {}, getSnapshot: () => 20 },
  }
  const panelProps = { id: 'panel-trace', role: 'tabpanel' }

  try {
    // 1. Initially inactive -> returns null without fetching.
    await React.act(async () => {
      root.render(React.createElement(ClassicPromptTrace, { sessionId: 'classic-s1', data, active: false, panelProps }))
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(traceRequests.length, 0)
    assert.equal(container.querySelector('.dsb-classic-trace'), null)

    // 2. Open Prompt trace -> loads latest page (turn 2 step 1) with Older steps button.
    await React.act(async () => {
      root.render(React.createElement(ClassicPromptTrace, { sessionId: 'classic-s1', data, active: true, panelProps }))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(traceRequests.length, 1)
    assert.equal(traceRequests[0].beforeSeq, undefined)
    assert.match(container.textContent, /latest page turn 2 step 1/)

    // 3. Click "Older steps" -> loads page beforeSeq=10, then select Turn 1 · Step 1.
    const olderBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Older steps')
    assert.ok(olderBtn, 'Older steps button must be present')
    await React.act(async () => {
      clickEl(olderBtn)
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(traceRequests.at(-1).beforeSeq, 10)
    assert.match(container.textContent, /older page turn 1 step 2/)

    const stepBtn = Array.from(container.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === 'Model step')
    assert.ok(stepBtn, 'Model step SelectMenu trigger must be present')
    await React.act(async () => {
      clickEl(stepBtn)
      await new Promise(r => setTimeout(r, 20))
    })
    const stepOpt = Array.from(document.body.querySelectorAll('button')).find(o => o.getAttribute('role') === 'option' && o.textContent.includes('Turn 1 · Step 1'))
    assert.ok(stepOpt, 'Turn 1 · Step 1 option must be present in SelectMenu listbox')
    await React.act(async () => {
      clickEl(stepOpt)
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(traceRequests.at(-1).beforeSeq, 10)
    assert.equal(traceRequests.at(-1).turn, 1)
    assert.equal(traceRequests.at(-1).step, 1)
    assert.match(container.textContent, /older page turn 1 step 1/)

    // 4. Switch back to Conversation (active: false) -> panel stays mounted (hidden), no reset!
    await React.act(async () => {
      root.render(React.createElement(ClassicPromptTrace, { sessionId: 'classic-s1', data, active: false, panelProps }))
      await new Promise(r => setTimeout(r, 20))
    })
    const sectionHidden = container.querySelector('.dsb-classic-trace')
    assert.ok(sectionHidden, 'ClassicPromptTrace must remain mounted when deactivated')
    assert.equal(sectionHidden.hidden, true)

    // 5. Switch back to Prompt trace (active: true) -> MUST preserve beforeSeq=10 and step 1:1 (NOT reset to latest page)!
    const countBeforeReopen = traceRequests.length
    await React.act(async () => {
      root.render(React.createElement(ClassicPromptTrace, { sessionId: 'classic-s1', data, active: true, panelProps }))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.ok(traceRequests.length > countBeforeReopen)
    assert.equal(traceRequests.at(-1).beforeSeq, 10, 'reopening Prompt trace must keep Older steps beforeSeq')
    assert.equal(traceRequests.at(-1).turn, 1, 'reopening Prompt trace must keep selected turn')
    assert.equal(traceRequests.at(-1).step, 1, 'reopening Prompt trace must keep selected step')
    assert.match(container.textContent, /older page turn 1 step 1/)
  } finally {
    window.innerWidth = origInnerWidth
    window.innerHeight = origInnerHeight
    delete globalThis.__TEST_CLASSIC_SESSION_UI__
    globalThis.fetch = origFetch
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('PR #3128 R54 P1-4: feedback-lazy renders ErrorToast synchronously without dynamic chunk load so toast errors never unmount the app', async () => {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const shimSrc = readFileSync(new URL('../ui/src/lazy-client/feedback-lazy.js', import.meta.url), 'utf8')
  assert.doesNotMatch(shimSrc, /\bimport\s*\(/, 'feedback-lazy must keep lightweight ErrorToast inline without dynamic import')
  assert.match(shimSrc, /error-toast\.js/, 'feedback-lazy must re-export ErrorToast from error-toast.js')

  const { outputFiles } = await build({
    stdin: {
      contents: "export { ErrorToast } from './app/ui/src/lazy-client/feedback-lazy.js'",
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
  })
  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', outputFiles[0].text)
  fn((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  }, mod, mod.exports)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const dismissed = []
  const opened = []
  try {
    await React.act(async () => {
      root.render(React.createElement(mod.exports.ErrorToast, {
        useUi: pick => pick({ toast: { token: 1, text: 'Action failed' } }),
        actions: { dismissToast: id => dismissed.push(id), openSettings: tab => opened.push(tab) },
      }))
    })
    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast must render synchronously on first toast')
    assert.match(alert.textContent, /Action failed/)
    const detailsBtn = alert.querySelector('.bt-toast-link')
    assert.ok(detailsBtn)
    await React.act(async () => { clickEl(detailsBtn) })
    assert.deepEqual(dismissed, [1])
    assert.deepEqual(opened, ['feedback'])
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('PR #3128 R57 P2-2: text-annotation-lazy fires onReady on lazy chunk mount so Chat SelectionActionHost clamps left to measured width without resize', async () => {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { outputFiles } = await build({
    stdin: {
      contents: "export { TextSelectionAction, composeQuotedMessage, quotePreviewText } from './ui/src/lazy-client/text-annotation-lazy.js'",
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'delay-text-annotation',
      setup(bundler) {
        bundler.onLoad({ filter: /text-annotation-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          return {
            contents: src.replace(
              "() => import('../../../../ds-bot/src/client/text-annotation.js')",
              '() => globalThis.__TEST_LOAD_TEXT_ANNOTATION__()',
            ),
            loader: 'js',
          }
        })
      },
    }],
  })

  let resolveChunk
  globalThis.__TEST_LOAD_TEXT_ANNOTATION__ = () => new Promise((resolve) => { resolveChunk = resolve })
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => { if (id === 'react') return React; throw new Error(`unexpected require: ${id}`) },
    mod,
    mod.exports,
  )

  // Verify synchronous quote helpers match contract.
  assert.equal(mod.exports.composeQuotedMessage([{ quote: 'hi', note: 'n' }], 'body'), '> hi\n\nn\n\nbody')
  assert.equal(mod.exports.quotePreviewText('hello world', 5), 'hell…')

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let readyCalls = 0
  let measuredLeft = null
  const vw = 360
  const selRect = { left: 300, width: 40, top: 100, bottom: 120 }
  const Host = () => {
    const hostRef = React.useRef(null)
    const [left, setLeft] = React.useState(null)
    const place = React.useCallback(() => {
      const w = hostRef.current?.querySelector?.('.action-bar') ? 252 : 210
      const next = Math.max(12, Math.min(vw - w - 12, Math.round(selRect.left + selRect.width / 2 - w / 2)))
      measuredLeft = next
      setLeft(next)
    }, [])
    React.useLayoutEffect(() => { place() }, [place])
    const onReady = React.useCallback(() => { readyCalls += 1; place() }, [place])
    return React.createElement('div', { ref: hostRef, 'data-left': String(left) },
      React.createElement(mod.exports.TextSelectionAction, { onReady }))
  }
  try {
    await React.act(async () => {
      root.render(React.createElement(Host))
      await new Promise(r => setTimeout(r, 10))
    })
    assert.equal(readyCalls, 0, 'onReady must not fire while lazy chunk is suspended')
    assert.equal(measuredLeft, 138, 'fallback 210 width clamps to 138 before chunk loads')

    await React.act(async () => {
      resolveChunk({ TextSelectionAction: () => React.createElement('div', { className: 'action-bar' }, 'Copy Quote') })
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(readyCalls, 1, 'onReady must fire immediately when lazy chunk mounts')
    assert.equal(measuredLeft, 96, 'host must re-clamp left to 96 for actual 252 width without resize')
  } finally {
    delete globalThis.__TEST_LOAD_TEXT_ANNOTATION__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('classic sidebar list scrollbar auto-hides when idle and reveals on scroll or thumb hover', () => {
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const classicSidebar = readFileSync(new URL('../ui/src/classic-sidebar.js', import.meta.url), 'utf8')

  assert.match(appCss, /@property --bt-sb-alpha\{syntax:'<number>';inherits:true;initial-value:0\}/)
  assert.match(appCss, /\.dsb-classic-list\{[^}]*margin-right:-12px;padding:0 0 6px;scrollbar-gutter:stable;scrollbar-width:auto;scrollbar-color:auto;--bt-sb-alpha:0;transition:--bt-sb-alpha \.32s ease\}/)
  assert.match(appCss, /\.dsb-classic-list\[data-scrolling\]\{--bt-sb-alpha:\.22;transition-duration:\.08s\}/)
  assert.match(appCss, /\.dsb-classic-list::-webkit-scrollbar-thumb\{border:4px solid transparent;border-radius:6px;background:color-mix\(in srgb,var\(--bt-ink\) calc\(var\(--bt-sb-alpha\) \* 100%\),transparent\) padding-box\}/)
  assert.match(appCss, /\.dsb-classic-list::-webkit-scrollbar-thumb:hover,\.dsb-classic-list::-webkit-scrollbar-thumb:active\{background:color-mix\(in srgb,var\(--bt-ink\) 32%,transparent\) padding-box\}/)
  assert.match(appCss, /@media \(prefers-reduced-motion:reduce\)\{\.dsb-classic-list\{transition:none\}\}/)
  assert.match(classicSidebar, /useAutoHideScrollbar/)
  assert.match(classicSidebar, /onScroll:\s*onListScroll/)
})

test('bot-browsers-lazy defers bot-browsers load, avoids duplicate openBrowser tabs, awaits ready for openBrowserUrl, and cancels pre-load serveBrowserReads', async () => {
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { STORAGE } = await import('../../ds-bot/src/client/storage.js')
  const { createBotBrowsers, serveBrowserReads, browserAddress, blockedAddress } = await import('../ui/src/lazy-client/bot-browsers-lazy.js')

  assert.equal(browserAddress('localhost:3000'), 'http://localhost:3000/')
  assert.equal(blockedAddress('http://169.254.169.254/latest/meta-data'), true)
  assert.equal(blockedAddress('https://example.com'), false)

  const created = []
  const bridge = {
    acquire: async key => ({ partition: `persist:${key}` }),
    forget: async () => {},
    views: {
      hold: async () => {},
      subscribe: () => () => {},
      place: async () => {},
      navigate: async (_botId, _tabId, url) => ({ ok: true, url }),
      command: async () => {},
      focus: async () => {},
      read: async () => '',
      close: async () => {},
    },
  }
  const storageMap = new Map([
    [STORAGE.browsers, JSON.stringify({
      'bot-a': {
        active: 'tab-saved-1',
        tabs: [{ id: 'tab-saved-1', url: 'https://saved.example.com/', title: 'Saved' }],
      },
    })],
  ])
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
    removeItem: k => { storageMap.delete(k) },
  }
  const doc = {
    body: { appendChild(el) { created.push(el) } },
    createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, remove() {} }),
  }

  const inst = createBotBrowsers({ bridge, createSource, storage, document: doc })
  inst.setHolds({ 'bot-a': { held: true } })
  assert.deepEqual(inst.holds.getSnapshot(), { 'bot-a': { held: true } })

  // Stop serveBrowserReads synchronously before dynamic import settles -> must never poll.
  let pollCalls = 0
  const stopReads = serveBrowserReads({
    browsers: { ...inst, openUrl: async () => ({ ok: true }) },
    post: () => { pollCalls += 1; return Promise.resolve([]) },
  })
  stopReads()

  // Simulate openBrowser running via whenReady before bot-browsers.js has loaded:
  // saved tab must be restored without creating an extra blank tab.
  let openedAfterReady = false
  inst.whenReady((browsers) => {
    browsers.ensureTabs('bot-a')
    if (browsers.tabs.getSnapshot()['bot-a']?.active == null) browsers.openTab('bot-a')
    openedAfterReady = true
  })

  const real = await inst.ready()
  assert.ok(real)
  assert.equal(openedAfterReady, true)
  assert.deepEqual(inst.tabs.getSnapshot()['bot-a']?.ids, ['tab-saved-1'])
  assert.equal(inst.tabs.getSnapshot()['bot-a']?.active, 'tab-saved-1')
  assert.equal(pollCalls, 0, 'cancelled serveBrowserReads must not start polling after lazy load')

  inst.dispose()
})

test('classic-adapter-lazy stays unloaded for bot-only hydration and preserves session memory across lazy init', async () => {
  const { createSource } = await import('../../ds-bot/src/client/sources.js')

  // Bundle the lazy shim with the real classic-adapter.js inside: a bare Node import of
  // the chunk chain reaches ds-bot/src/client/mark.js → react, which is only resolvable
  // through the app workspace install, never in the standalone Desktop CI job.
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { createClassicAdapter } from './ui/src/lazy-client/classic-adapter-lazy.js'",
        "export * as RealClassicAdapter from './ui/src/classic-adapter.js'",
      ].join('\n'),
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'inline-classic-adapter-chunk',
      setup(bundler) {
        bundler.onLoad({ filter: /classic-adapter-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace(
            "() => import('../classic-adapter.js')",
            '() => Promise.resolve(globalThis.__TEST_CLASSIC_ADAPTER_MODULE__)',
          )
          assert.notEqual(patched, src, 'expected dynamic import in classic-adapter-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })

  const React = await import('react')
  const ReactDom = await import('react-dom')
  const modExports = {}
  const mod = { exports: modExports }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDom
      throw new Error(`Unexpected require: ${id}`)
    },
    mod,
    modExports,
  )
  globalThis.__TEST_CLASSIC_ADAPTER_MODULE__ = mod.exports.RealClassicAdapter
  const { createClassicAdapter } = mod.exports

  const calls = []
  const roster = createSource({
    ready: true,
    bots: [{ id: 'b1', sessionId: 'b1' }],
    rooms: [],
    byId: { b1: { id: 'b1', sessionId: 'b1' } },
    roomsById: {},
    agents: [],
    agentsById: {},
    agentOf: {},
  })
  const ui = createSource({})
  const surface = createSource({ mode: 'bot' })
  const sessions = createSource({ ids: [], byId: {} })
  const shown = createSource('b1')

  const adapter = createClassicAdapter({
    call: async (name, body) => { calls.push([name, body]); return { sessions: [] } },
    after: p => p,
    pull: async () => {},
    store: { roster, ui, surface, questionDrafts: new Map() },
    sessionStore: {
      sessions,
      shown,
      editRow: () => {},
      clearShown: () => shown.set(null),
      show: id => shown.set(id),
    },
    nav: { bumpNavSeq: () => {} },
    hasBrowser: false,
    browserTabs: createSource({}),
    classicBrowserOwner: 'classic',
    switchWorkspaceForSession: () => null,
    pruneFailedSends: () => {},
    getActions: () => ({ openSession: () => {}, openAgentSession: () => {} }),
  })

  try {
    adapter.noteTeamSession('b1')
    assert.equal(adapter.lastTeamSession(), 'b1')
    assert.equal(adapter.isAgentSession('b1'), false)
    // Bot-only roster hydration must not fetch classic sessions.
    adapter.onHydrated(roster.getSnapshot())
    await new Promise(r => setTimeout(r, 20))
    assert.equal(calls.length, 0)

    // Calling an async session-control RPC loads the adapter and preserves lastTeamSession.
    await adapter.extraActions.sessionControls('b1')
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'session-controls')
    assert.equal(adapter.lastTeamSession(), 'b1')
  } finally {
    delete globalThis.__TEST_CLASSIC_ADAPTER_MODULE__
  }
})

test('P1-1: bot-browsers-lazy buffers cold-start native view events immediately and hands them off in order without gaps', async () => {
  const React = await import('react')
  const realMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { outputFiles } = await build({
    entryPoints: ['app/ui/src/lazy-client/bot-browsers-lazy.js'],
    absWorkingDir: repoDir,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'defer-bot-browsers-chunk',
      setup(bundler) {
        bundler.onResolve({ filter: /bot-browsers\.js$/ }, () => ({ path: 'bot-browsers-stub', namespace: 'stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const createBotBrowsers = (...args) => globalThis.__TEST_REAL_BOT_BROWSERS__.createBotBrowsers(...args); export const serveBrowserReads = (...args) => globalThis.__TEST_REAL_BOT_BROWSERS__.serveBrowserReads(...args);',
          loader: 'js',
        }))
        bundler.onLoad({ filter: /bot-browsers-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          return {
            contents: src.replace(
              "() => import('../../../../ds-bot/src/client/bot-browsers.js')",
              '() => globalThis.__TEST_LOAD_BOT_BROWSERS__()',
            ),
            loader: 'js',
          }
        })
      },
    }],
  })

  let resolveChunk
  let loadCalls = 0
  globalThis.__TEST_REAL_BOT_BROWSERS__ = realMod
  globalThis.__TEST_LOAD_BOT_BROWSERS__ = () => {
    loadCalls += 1
    return new Promise((resolve) => { resolveChunk = resolve })
  }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => { if (id === 'react') return React; throw new Error(`unexpected require: ${id}`) },
    mod,
    mod.exports,
  )

  const listeners = new Set()
  let subscribeCalls = 0
  let unsubscribeCalls = 0
  const bridge = {
    acquire: async key => ({ partition: `persist:${key}` }),
    forget: async () => {},
    views: {
      create: async () => 'ok',
      sync: async () => [],
      place: async () => {},
      navigate: async () => true,
      command: async () => {},
      focus: async () => {},
      read: async () => '',
      close: async () => {},
      hold: async () => {},
      subscribe(fn) {
        subscribeCalls += 1
        listeners.add(fn)
        return () => {
          unsubscribeCalls += 1
          listeners.delete(fn)
        }
      },
    },
  }
  const emitNative = (change) => {
    for (const fn of [...listeners]) fn(change)
  }
  const storageMap = new Map()
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
    removeItem: k => { storageMap.delete(k) },
  }
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, remove() {} }) }

  try {
    const inst = mod.exports.createBotBrowsers({ bridge, createSource, storage, document: doc })
    assert.equal(subscribeCalls, 1, 'proxy must subscribe synchronously at creation time')
    assert.equal(loadCalls, 0, 'subscribing must not eagerly load chunk before an event or action')

    // Emit native created/updated/closed events BEFORE bot-browsers chunk loads.
    emitNative({ type: 'created', botId: 'bot-a', tabId: 'native-1', url: 'https://first.example.com/', title: 'First' })
    emitNative({ type: 'updated', botId: 'bot-a', tabId: 'native-1', url: 'https://first.example.com/done', title: 'First Done', loading: false })
    emitNative({ type: 'created', botId: 'bot-a', tabId: 'native-2', url: 'https://temp.example.com/', title: 'Temp' })
    emitNative({ type: 'closed', botId: 'bot-a', tabId: 'native-2' })
    await Promise.resolve()
    assert.equal(loadCalls, 1, 'first native event should trigger lazy load')

    // Now finish loading bot-browsers.js.
    resolveChunk(realMod)
    await inst.ready()

    assert.deepEqual(inst.tabs.getSnapshot()['bot-a'], { ids: ['native-1'], active: 'native-1' })
    assert.equal(inst.pages.getSnapshot()['native-1']?.url, 'https://first.example.com/done')
    assert.equal(inst.pages.getSnapshot()['native-1']?.title, 'First Done')
    assert.equal(inst.pages.getSnapshot()['native-2'], undefined, 'buffered closed event must remove native-2')
    assert.equal(subscribeCalls, 1, 'handoff must reuse single unbroken preload subscription')

    // Events arriving after handoff flow directly without gaps or duplicates.
    emitNative({ type: 'created', botId: 'bot-a', tabId: 'native-3', url: 'https://after.example.com/', title: 'After' })
    assert.deepEqual(inst.tabs.getSnapshot()['bot-a'], { ids: ['native-1', 'native-3'], active: 'native-3' })

    inst.dispose()
    assert.equal(unsubscribeCalls, 1, 'dispose must unsubscribe the preload listener')
    assert.equal(listeners.size, 0)
  } finally {
    delete globalThis.__TEST_REAL_BOT_BROWSERS__
    delete globalThis.__TEST_LOAD_BOT_BROWSERS__
  }
})

test('P1-2: createBrowserController waits for readable active tab before committing view=browser and cancels on close/toggle/navigation', async () => {
  const React = await import('react')
  const realBrowsersMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { createBrowserController, assembleTeamActions, createNavigationActions, createUpdateController } from './ds-bot/src/client/team-core/actions.js'",
        "export { createTeamStore } from './ds-bot/src/client/team-core/store.js'",
      ].join('\n'),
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
    plugins: [{
      name: 'lazy-bot-browsers-deferred',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\.\/bot-browsers\.js$/ }, () => ({
          path: `${repoDir}/app/ui/src/lazy-client/bot-browsers-lazy.js`,
        }))
        bundler.onLoad({ filter: /bot-browsers-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          return {
            contents: src.replace(
              "() => import('../../../../ds-bot/src/client/bot-browsers.js')",
              '() => globalThis.__TEST_DEFERRED_BROWSERS_LOAD__()',
            ),
            loader: 'js',
          }
        })
      },
    }],
  })

  const makeHarness = () => {
    let resolveLoad = null
    globalThis.__TEST_DEFERRED_BROWSERS_LOAD__ = () => new Promise((resolve) => { resolveLoad = resolve })
    const mod = { exports: {} }
    new Function('require', 'module', 'exports', outputFiles[0].text)(
      (id) => { if (id === 'react') return React; throw new Error(`unexpected require: ${id}`) },
      mod,
      mod.exports,
    )
    const store = mod.exports.createTeamStore()
    store.roster.set({
      ready: true,
      browser: true,
      bots: [{ id: 'bot-a', name: 'A' }, { id: 'bot-b', name: 'B' }],
      rooms: [],
      byId: { 'bot-a': { id: 'bot-a', name: 'A' }, 'bot-b': { id: 'bot-b', name: 'B' } },
      roomsById: {},
    })
    const shown = createSource('bot-a')
    const bridge = {
      acquire: async key => ({ partition: `persist:${key}` }),
      forget: async () => {},
      views: {
        create: async () => 'ok',
        sync: async () => [],
        place: async () => {},
        navigate: async () => true,
        command: async () => {},
        focus: async () => {},
        read: async () => '',
        close: async () => {},
        hold: async () => {},
        subscribe: () => () => {},
      },
    }
    const browserCtrl = mod.exports.createBrowserController({
      call: async () => ({}),
      store,
      shown,
      bridge,
      resolveOwner: (id) => {
        const snap = store.roster.getSnapshot()
        if (snap.byId?.[id]) return { ownerId: id, detailsId: id, isClassic: false, toggleId: id }
        if (id === 'classic' || store.surface.getSnapshot().mode === 'agent') {
          return { ownerId: 'classic', detailsId: shown.getSnapshot() || 'classic', isClassic: true, toggleId: 'classic' }
        }
        return null
      },
      onClosePanel: () => actions.closePanel(),
    })
    const nav = mod.exports.createNavigationActions({
      call: async () => ({}),
      after: p => p,
      pull: async () => {},
      store,
      onRetry: () => {},
      onRecovered: () => {},
      onMissingAfterRecover: () => {},
      onLand: () => {},
    })
    const updateCtrl = mod.exports.createUpdateController({ call: async () => ({}), update: store.update })
    const actions = mod.exports.assembleTeamActions({
      call: async () => ({}),
      after: p => p,
      store,
      foldWrites: () => ({}),
      panelFolded: () => false,
      nav,
      updateCtrl,
      browserCtrl,
      host: {
        openTeamSession: ({ id }) => { shown.set(id) },
        openAgentSession: (id) => { shown.set(id) },
        setSurface: (mode) => { store.surface.set({ mode }) },
      },
    })
    return {
      store,
      shown,
      browserCtrl,
      actions,
      finishLoad: async () => {
        await Promise.resolve()
        resolveLoad(realBrowsersMod)
        await browserCtrl.browsers.ready()
      },
    }
  }

  try {
    // 1. Cold Bot open: view stays non-browser until active tab is readable, then commits cleanly.
    {
      const h1 = makeHarness()
      h1.actions.openBrowser('bot-a')
      assert.notEqual(h1.store.ui.getSnapshot().view, 'browser', 'must not set view=browser while tabs are empty')
      await h1.finishLoad()
      const tabs = h1.browserCtrl.browserTabs.getSnapshot()['bot-a']
      assert.ok(tabs && tabs.active && tabs.ids.includes(tabs.active), 'active tab must exist when view=browser commits')
      assert.equal(h1.store.ui.getSnapshot().view, 'browser')
      assert.equal(h1.store.ui.getSnapshot().details, 'bot-a')
      h1.browserCtrl.browsers.dispose()
    }

    // 2. Cold Classic open: commits view=browser only once classic tab exists so panel is not closed.
    {
      const h2 = makeHarness()
      h2.store.surface.set({ mode: 'agent' })
      h2.shown.set('classic-s1')
      h2.actions.openBrowser('classic')
      assert.notEqual(h2.store.ui.getSnapshot().view, 'browser')
      await h2.finishLoad()
      const tabs = h2.browserCtrl.browserTabs.getSnapshot().classic
      assert.ok(tabs && tabs.active && tabs.ids.includes(tabs.active))
      assert.equal(h2.store.ui.getSnapshot().view, 'browser')
      assert.equal(h2.store.ui.getSnapshot().details, 'classic-s1')
      h2.browserCtrl.browsers.dispose()
    }

    // 3. User closes panel (even from closed details=null) while loading -> pending open cancels.
    {
      const h3 = makeHarness()
      h3.actions.openBrowser('bot-a')
      h3.actions.closePanel()
      await h3.finishLoad()
      assert.notEqual(h3.store.ui.getSnapshot().view, 'browser')
      assert.equal(h3.store.ui.getSnapshot().details, null)
      assert.equal(h3.browserCtrl.browserTabs.getSnapshot()['bot-a'], undefined)
      h3.browserCtrl.browsers.dispose()
    }

    // 4. User toggles browser off while still loading -> pending open cancels.
    {
      const h4 = makeHarness()
      h4.actions.toggleBrowser('bot-a')
      h4.actions.toggleBrowser('bot-a')
      await h4.finishLoad()
      assert.notEqual(h4.store.ui.getSnapshot().view, 'browser')
      assert.equal(h4.browserCtrl.browserTabs.getSnapshot()['bot-a'], undefined)
      h4.browserCtrl.browsers.dispose()
    }

    // 5. User navigates to another Bot while loading -> stale openBrowser cancels.
    {
      const h5 = makeHarness()
      h5.actions.openBrowser('bot-a')
      h5.actions.openSession('bot-b')
      await h5.finishLoad()
      assert.notEqual(h5.store.ui.getSnapshot().view, 'browser')
      assert.equal(h5.browserCtrl.browserTabs.getSnapshot()['bot-a'], undefined)
      h5.browserCtrl.browsers.dispose()
    }
  } finally {
    delete globalThis.__TEST_DEFERRED_BROWSERS_LOAD__
  }
})

test('P2-1: classic-adapter-lazy cancels stale Classic surface switch and openAgentSession when a newer Bot navigation happens before chunk loads', async () => {
  const React = await import('react')
  const ReactDom = await import('react-dom')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { createClassicAdapter } from './ui/src/lazy-client/classic-adapter-lazy.js'",
        "export * as RealClassicAdapter from './ui/src/classic-adapter.js'",
      ].join('\n'),
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'defer-classic-adapter-chunk',
      setup(bundler) {
        bundler.onLoad({ filter: /classic-adapter-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace(
            "() => import('../classic-adapter.js')",
            '() => globalThis.__TEST_DEFERRED_CLASSIC_LOAD__()',
          )
          assert.notEqual(patched, src, 'expected dynamic import in classic-adapter-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })

  const makeAdapter = () => {
    let resolveLoad = null
    globalThis.__TEST_DEFERRED_CLASSIC_LOAD__ = () => new Promise((resolve) => { resolveLoad = resolve })
    const mod = { exports: {} }
    new Function('require', 'module', 'exports', outputFiles[0].text)(
      (id) => {
        if (id === 'react') return React
        if (id === 'react-dom') return ReactDom
        throw new Error(`unexpected require: ${id}`)
      },
      mod,
      mod.exports,
    )
    const calls = []
    let seq = 0
    const nav = { bumpNavSeq: () => { seq += 1; return seq }, navSeq: () => seq }
    const roster = createSource({
      ready: true,
      bots: [{ id: 'bot-a' }, { id: 'bot-b' }],
      rooms: [],
      byId: { 'bot-a': { id: 'bot-a' }, 'bot-b': { id: 'bot-b' } },
      roomsById: {},
      agents: [],
      agentsById: {},
      agentOf: {},
    })
    const ui = createSource({ inbox: false })
    const surface = createSource({ mode: 'bot' })
    const sessions = createSource({ ids: [], byId: {} })
    const shown = createSource('bot-a')
    const adapter = mod.exports.createClassicAdapter({
      call: async (name, body) => { calls.push([name, body]); return {} },
      after: p => p,
      pull: async () => {},
      store: { roster, ui, surface, questionDrafts: new Map() },
      sessionStore: {
        sessions,
        shown,
        editRow: () => {},
        clearShown: () => shown.set(null),
        show: id => shown.set(id),
      },
      nav,
      hasBrowser: false,
      browserTabs: createSource({}),
      classicBrowserOwner: 'classic',
      switchWorkspaceForSession: () => null,
      pruneFailedSends: () => {},
      getActions: () => ({
        openSession: (id) => { nav.bumpNavSeq(); adapter.noteTeamSession(id); shown.set(id) },
        openAgentSession: id => adapter.openAgentSession(id),
        addAgent: (...args) => adapter.agent.addAgent(...args),
        newAgentSession: (...args) => adapter.agent.newAgentSession(...args),
      }),
    })
    return {
      adapter,
      calls,
      nav,
      surface,
      shown,
      resolve: async () => {
        await Promise.resolve()
        resolveLoad(mod.exports.RealClassicAdapter)
      },
    }
  }

  try {
    // 1. Earlier setSurface('agent') superseded by newer Bot navigation -> must NOT clear shown or call add-agent.
    const h1 = makeAdapter()
    const pendingSwitch = h1.adapter.setSurface('agent')
    h1.nav.bumpNavSeq()
    h1.adapter.noteTeamSession('bot-b')
    h1.shown.set('bot-b')
    await h1.resolve()
    await pendingSwitch
    assert.equal(h1.surface.getSnapshot().mode, 'bot', 'stale Classic switch must not overwrite Bot mode')
    assert.equal(h1.shown.getSnapshot(), 'bot-b', 'stale Classic switch must not clear newer Bot session')
    assert.deepEqual(h1.calls, [], 'stale Classic switch must not issue add-agent RPC')

    // 2. Earlier openAgentSession superseded by newer Bot navigation -> must NOT switch away from bot-b.
    const h2 = makeAdapter()
    h2.adapter.openAgentSession('agent-s1')
    h2.nav.bumpNavSeq()
    h2.adapter.noteTeamSession('bot-b')
    h2.shown.set('bot-b')
    await h2.resolve()
    await new Promise(r => setTimeout(r, 20))
    assert.equal(h2.shown.getSnapshot(), 'bot-b', 'stale openAgentSession must not overwrite newer Bot session')
  } finally {
    delete globalThis.__TEST_DEFERRED_CLASSIC_LOAD__
  }
})

test('P2-2: main.js engine-settings plugin shares retryable loadEngineSettingsBridgeChunk and forwards runtime attempt', async () => {
  const mainSrc = readFileSync(new URL('../ui/src/main.js', import.meta.url), 'utf8')
  const entrySrc = readFileSync(new URL('../ui/src/settings-entry-lazy.js', import.meta.url), 'utf8')
  assert.match(entrySrc, /export function loadEngineSettingsBridgeChunk/, 'settings-entry-lazy must export shared loadEngineSettingsBridgeChunk')
  assert.match(mainSrc, /import\s*\{\s*loadEngineSettingsBridgeChunk\s*\}\s*from\s*['"]\.\/settings-entry-lazy\.js['"]/)
  assert.match(mainSrc, /id:\s*['"]ds-bot\.engine-settings['"][\s\S]*load:\s*async\s*\(\{\s*attempt\s*=\s*0\s*\}\s*=\s*\{\}\)\s*=>[\s\S]*loadEngineSettingsBridgeChunk\(attempt\)/)

  // Runtime verification: attempt 0 fails with unbusted URL, runtime.retry passes attempt=1 and busts URL to recover.
  const { createPluginRuntime } = await import('../ui/src/plugin-runtime.js')
  const { createSlotRegistry } = await import('../ui/src/slots.js')
  const { createChunkLoader } = await import('../ui/src/retryable-lazy.js')

  const seen = []
  const rawLoader = createChunkLoader(({ attempt, bustedUrl }) => {
    seen.push({ attempt, bustedUrl })
    if (attempt === 0) {
      return Promise.reject(new Error('Failed to fetch dynamically imported module: http://127.0.0.1:4123/assets/engine-settings-bridge-abc.js'))
    }
    return Promise.resolve({
      applyEngineSettingsPlugin: (ctx) => {
        ctx.slot({ name: 'settings.section', id: 'plugins' }, () => null)
      },
    })
  }, /\/engine-settings-bridge(?:-[^/?#]+)?\.js(?:$|[?#])/i)
  let cached = null
  const sharedLoader = (attempt = 0) => (cached ? Promise.resolve(cached) : rawLoader(attempt).then(m => (cached = m)))

  const origErr = console.error
  console.error = () => {}
  try {
    const slots = createSlotRegistry()
    const runtime = createPluginRuntime({ slots })
    runtime.use({
      id: 'ds-bot.engine-settings',
      name: 'Engine settings',
      pages: ['settings'],
      load: async ({ attempt = 0 } = {}) => {
        const mod = await sharedLoader(attempt)
        return { apply: ctx => mod.applyEngineSettingsPlugin(ctx) }
      },
    })
    const leave = runtime.enterPage('settings')
    await new Promise(r => setTimeout(r, 20))
    assert.equal(runtime.getSnapshot().find(p => p.id === 'ds-bot.engine-settings')?.status, 'error')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].attempt, 0)

    assert.equal(runtime.retry('ds-bot.engine-settings'), true)
    await new Promise(r => setTimeout(r, 20))
    assert.equal(runtime.getSnapshot().find(p => p.id === 'ds-bot.engine-settings')?.status, 'active')
    assert.equal(seen.length, 2)
    assert.equal(seen[1].attempt, 1)
    assert.equal(seen[1].bustedUrl, 'http://127.0.0.1:4123/assets/engine-settings-bridge-abc.js?retry=1')
    leave()
    runtime.dispose()
  } finally {
    console.error = origErr
  }
})

test('P2-3: attachLazyMouseNavigation stays armed across chunk failures, retries on next input, and cleans up on unmount', async () => {
  const appSrc = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  assert.match(appSrc, /attachLazyMouseNavigation/, 'app.js must use attachLazyMouseNavigation instead of fire-and-forget import')

  const realNavMod = await import('../../ds-bot/src/client/mouse-navigation.js')
  const { attachLazyMouseNavigation } = await import('../ui/src/lazy-client/mouse-navigation-lazy.js')

  const makeTarget = () => {
    const map = new Map()
    return {
      addEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`
        map.set(key, [...(map.get(key) ?? []), fn])
      },
      removeEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`
        map.set(key, (map.get(key) ?? []).filter(item => item !== fn))
      },
      emit(type, event, capture = true) {
        for (const fn of [...(map.get(`${type}:${Boolean(capture)}`) ?? [])]) fn(event)
      },
      count(type, capture = true) {
        return (map.get(`${type}:${Boolean(capture)}`) ?? []).length
      },
    }
  }

  // 1. Fails on first side-button click, retries and recovers on next click + IPC, ignores left clicks.
  let loadAttempts = 0
  let failNext = true
  const commands = []
  const target = makeTarget()
  let ipcListener = null
  let ipcUnsubscribed = 0
  const bridge = {
    onNavigateHistory(fn) {
      ipcListener = fn
      return () => { ipcUnsubscribed += 1; ipcListener = null }
    },
  }
  const resolveEvent = (ev) => {
    if (ev.button === 3 || ev.code === 'MouseBack') return { id: 'history-back', bound: true }
    if (ev.button === 4 || ev.code === 'MouseForward') return { id: 'history-forward', bound: true }
    return { id: null, bound: false }
  }

  const detach = attachLazyMouseNavigation({
    target,
    bridge,
    resolveEvent,
    onCommand: id => commands.push(id),
    loadModule: async () => {
      loadAttempts += 1
      if (failNext) throw new Error('transient mouse-navigation chunk error')
      return realNavMod
    },
  })

  // Normal left click must not load the chunk.
  target.emit('mousedown', { button: 0, preventDefault() {} }, true)
  target.emit('mouseup', { button: 0, preventDefault() {} }, true)
  assert.equal(loadAttempts, 0)

  // First MouseBack fails chunk load, but synchronously prevents default and keeps listeners armed.
  let prevented = false
  target.emit('mouseup', { button: 3, preventDefault() { prevented = true } }, true)
  assert.equal(prevented, true, 'bound side-button event must synchronously preventDefault while chunk loads')
  await new Promise(r => setTimeout(r, 15))
  assert.equal(loadAttempts, 1)
  assert.deepEqual(commands, [])

  // Next MouseBack retries chunk load, succeeds, and deduplicates immediate IPC echo.
  failNext = false
  target.emit('mouseup', { button: 3, preventDefault() {} }, true)
  ipcListener?.('back')
  await new Promise(r => setTimeout(r, 15))
  assert.equal(loadAttempts, 2)
  assert.deepEqual(commands, ['history-back'])

  // Subsequent IPC forward works directly through loaded dispatcher.
  ipcListener?.('forward')
  assert.deepEqual(commands, ['history-back', 'history-forward'])

  detach()
  assert.equal(target.count('mousedown', true), 0)
  assert.equal(target.count('mouseup', true), 0)
  assert.equal(target.count('auxclick', true), 0)
  assert.equal(target.count('blur', false), 0)
  assert.equal(ipcUnsubscribed, 1)

  // 2. Unmounting while chunk load is still in flight drops late resolution without firing onCommand.
  let resolveSlow
  const target2 = makeTarget()
  const commands2 = []
  const detach2 = attachLazyMouseNavigation({
    target: target2,
    bridge: null,
    resolveEvent,
    onCommand: id => commands2.push(id),
    loadModule: () => new Promise((resolve) => { resolveSlow = resolve }),
  })
  target2.emit('mouseup', { button: 3, preventDefault() {} }, true)
  detach2()
  resolveSlow(realNavMod)
  await new Promise(r => setTimeout(r, 15))
  assert.deepEqual(commands2, [], 'unmounted listener must not fire after in-flight chunk resolves')
})

test('PR #4185 R2 P1: bot-browsers-lazy initializes through a deeply frozen Electron contextBridge without TypeError', async () => {
  const React = await import('react')
  const realMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { outputFiles } = await build({
    entryPoints: ['app/ui/src/lazy-client/bot-browsers-lazy.js'],
    absWorkingDir: repoDir,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'defer-bot-browsers-chunk-frozen',
      setup(bundler) {
        bundler.onLoad({ filter: /bot-browsers-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace(
            "() => import('../../../../ds-bot/src/client/bot-browsers.js')",
            '() => globalThis.__TEST_LOAD_BB_FROZEN__()',
          )
          assert.notEqual(patched, src, 'expected dynamic import in bot-browsers-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })

  globalThis.__TEST_LOAD_BB_FROZEN__ = () => new Promise((resolve) => {
    globalThis.__TEST_RESOLVE_BB_FROZEN__ = resolve
  })
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => { if (id === 'react') return React; throw new Error(`unexpected require: ${id}`) },
    mod,
    mod.exports,
  )

  // Mirror what the real Electron contextBridge does: every exposed object and every
  // nested object is deeply frozen, so no property anywhere is writable.
  const deepFreeze = (value, seen = new Set()) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) return value
    seen.add(value)
    for (const key of Object.getOwnPropertyNames(value)) {
      try { deepFreeze(value[key], seen) } catch { /* ignore */ }
    }
    return Object.freeze(value)
  }

  const listeners = new Set()
  const bridge = deepFreeze({
    acquire: async key => ({ partition: `persist:${key}` }),
    forget: async () => {},
    release: async () => {},
    onOpenRequested: () => () => {},
    views: {
      create: async () => 'ok',
      sync: async () => [],
      place: async () => {},
      navigate: async () => true,
      command: async () => {},
      focus: async () => {},
      read: async () => '',
      close: async () => {},
      hold: async () => {},
      subscribe(fn) {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    },
  })
  assert.equal(Object.isFrozen(bridge), true)
  assert.equal(Object.isFrozen(bridge.views), true)
  assert.equal(Object.isFrozen(bridge.views.subscribe), true)
  const emitNative = (change) => { for (const fn of [...listeners]) fn(change) }

  const storageMap = new Map()
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
    removeItem: k => { storageMap.delete(k) },
  }
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, remove() {} }) }

  try {
    const inst = mod.exports.createBotBrowsers({ bridge, createSource, storage, document: doc })
    emitNative({ type: 'created', botId: 'bot-a', tabId: 'frozen-1', url: 'https://frozen.example.com/', title: 'Frozen' })
    await new Promise(r => setTimeout(r, 5))
    assert.equal(typeof globalThis.__TEST_RESOLVE_BB_FROZEN__, 'function', 'the cold-start event must trigger the chunk load')
    globalThis.__TEST_RESOLVE_BB_FROZEN__(realMod)
    // Before the fix this never resolved: the two-level Object.create() wrap tried to
    // assign `subscribe` over inherited read-only properties and threw a TypeError,
    // permanently poisoning every Bot browser and browser-wait on desktop.
    const real = await inst.ready()
    assert.ok(real, 'initialization through a deeply frozen contextBridge must succeed')
    assert.deepEqual(inst.tabs.getSnapshot()['bot-a'], { ids: ['frozen-1'], active: 'frozen-1' })
    assert.equal(inst.pages.getSnapshot()['frozen-1']?.title, 'Frozen')

    // Live events keep flowing through the wrapped plain-object bridge after handoff.
    emitNative({ type: 'created', botId: 'bot-a', tabId: 'frozen-2', url: 'https://second.example.com/', title: 'Second' })
    assert.deepEqual(inst.tabs.getSnapshot()['bot-a'].ids, ['frozen-1', 'frozen-2'])

    // Bridge methods are still reachable through the spread copies.
    assert.equal(await inst.navigate('frozen-1', 'https://frozen.example.com/next'), true)
    inst.dispose()
  } finally {
    delete globalThis.__TEST_LOAD_BB_FROZEN__
    delete globalThis.__TEST_RESOLVE_BB_FROZEN__
  }
})

test('PR #4185 R2 P2-1: cold-load closed event deletes the tab from a not-yet-restored saved strip instead of resurrecting it', async () => {
  const React = await import('react')
  const realMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { STORAGE } = await import('../../ds-bot/src/client/storage.js')
  const { outputFiles } = await build({
    entryPoints: ['app/ui/src/lazy-client/bot-browsers-lazy.js'],
    absWorkingDir: repoDir,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'defer-bot-browsers-chunk-strip',
      setup(bundler) {
        bundler.onLoad({ filter: /bot-browsers-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace(
            "() => import('../../../../ds-bot/src/client/bot-browsers.js')",
            '() => globalThis.__TEST_LOAD_BB_STRIP__()',
          )
          assert.notEqual(patched, src, 'expected dynamic import in bot-browsers-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })

  globalThis.__TEST_LOAD_BB_STRIP__ = () => new Promise((resolve) => {
    globalThis.__TEST_RESOLVE_BB_STRIP__ = resolve
  })
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => { if (id === 'react') return React; throw new Error(`unexpected require: ${id}`) },
    mod,
    mod.exports,
  )

  const listeners = new Set()
  const bridge = {
    acquire: async key => ({ partition: `persist:${key}` }),
    forget: async () => {},
    views: {
      create: async () => 'ok',
      sync: async () => [],
      place: async () => {},
      navigate: async () => true,
      command: async () => {},
      focus: async () => {},
      read: async () => '',
      close: async () => {},
      hold: async () => {},
      subscribe(fn) {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    },
  }
  const emitNative = (change) => { for (const fn of [...listeners]) fn(change) }
  const storageMap = new Map([
    [STORAGE.browsers, JSON.stringify({
      'bot-a': {
        active: 'saved-1',
        tabs: [
          { id: 'saved-1', url: 'https://one.example.com/', title: 'One' },
          { id: 'saved-2', url: 'https://two.example.com/', title: 'Two' },
        ],
      },
      'bot-b': {
        active: 'lone-1',
        tabs: [{ id: 'lone-1', url: 'https://lone.example.com/', title: 'Lone' }],
      },
    })],
  ])
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
    removeItem: k => { storageMap.delete(k) },
  }
  const readSaved = () => JSON.parse(storageMap.get(STORAGE.browsers) ?? '{}')
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, remove() {} }) }

  try {
    const inst = mod.exports.createBotBrowsers({ bridge, createSource, storage, document: doc })
    // During cold load (before the chunk or any ensureTabs) the active tab of the saved
    // bot-a strip is closed, and the only tab of bot-b is closed too.
    emitNative({ type: 'closed', botId: 'bot-a', tabId: 'saved-1' })
    emitNative({ type: 'closed', botId: 'bot-b', tabId: 'lone-1' })
    await new Promise(r => setTimeout(r, 5))
    assert.equal(typeof globalThis.__TEST_RESOLVE_BB_STRIP__, 'function', 'the cold-start closed event must trigger the chunk load')
    globalThis.__TEST_RESOLVE_BB_STRIP__(realMod)
    await inst.ready()

    // The closed tab must be gone from the persisted strip, the surviving sibling kept
    // intact (never wiped whole-strip), and the fallback active tab valid.
    const stripAfter = readSaved()
    assert.deepEqual(stripAfter['bot-a']?.tabs?.map(entry => entry.id), ['saved-2'], 'closed tab must be removed from saved strip')
    assert.equal(stripAfter['bot-a']?.tabs?.[0]?.url, 'https://two.example.com/', 'sibling tab must survive untouched')
    assert.equal(stripAfter['bot-a']?.active, 'saved-2', 'active must fall back to a surviving tab')
    assert.equal(stripAfter['bot-b'], undefined, 'closing the last saved tab must drop the strip entry')

    // Restoring the strip later must not resurrect the closed tab.
    inst.ensureTabs('bot-a')
    await new Promise(r => setTimeout(r, 10))
    assert.deepEqual(inst.tabs.getSnapshot()['bot-a']?.ids, ['saved-2'], 'closed tab must never resurrect on restore')
    assert.equal(inst.tabs.getSnapshot()['bot-a']?.active, 'saved-2')
    inst.ensureTabs('bot-b')
    assert.deepEqual(inst.tabs.getSnapshot()['bot-b'], { ids: [], active: null }, 'emptied strip restores empty, without the closed tab')
    inst.dispose()
  } finally {
    delete globalThis.__TEST_LOAD_BB_STRIP__
    delete globalThis.__TEST_RESOLVE_BB_STRIP__
  }
})

test('PR #4185 R2 P2-2: serveBrowserReads re-arms host polling when the browsers module recovers and cancels pending retries on stop', async () => {
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { serveBrowserReads } = await import('../ui/src/lazy-client/bot-browsers-lazy.js')

  const makeBrowsersProxy = () => {
    const readyListeners = new Set()
    const realBrowsers = {
      openPages: () => ({}),
      pages: createSource({}),
      tabs: createSource({}),
      setHolds: () => {},
      noteRead: () => {},
      read: async () => ({ text: '' }),
    }
    return {
      realBrowsers,
      fireReady: () => { for (const fn of [...readyListeners]) fn() },
      proxy: {
        ensureReal: async () => realBrowsers,
        onReady(fn) {
          readyListeners.add(fn)
          return () => { readyListeners.delete(fn) }
        },
      },
    }
  }
  const realMod = { serveBrowserReads: (await import('../../ds-bot/src/client/bot-browsers.js')).serveBrowserReads }

  // 1. Initial module load fails -> no poll; on proxy recovery the poll starts by itself.
  {
    const { proxy, fireReady } = makeBrowsersProxy()
    let failLoad = true
    let loadCalls = 0
    const posts = []
    const stop = serveBrowserReads({
      browsers: proxy,
      post: (endpoint) => {
        posts.push(endpoint)
        if (endpoint === 'browser-wait') {
          return new Promise((resolve, reject) => {
            const signal = arguments[2]
            signal?.addEventListener?.('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        return Promise.resolve({})
      },
      loadModule: async () => {
        loadCalls += 1
        if (failLoad) throw new Error('chunk load failed')
        return realMod
      },
      retryMs: 60_000,
    })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(loadCalls, 1)
    assert.equal(posts.length, 0, 'no browser-wait poll while the module never loaded')

    failLoad = false
    fireReady()
    await new Promise(r => setTimeout(r, 20))
    assert.ok(posts.includes('browser-wait'), 'host polling must start once the proxy recovers')
    const callsAfterRecovery = loadCalls
    await new Promise(r => setTimeout(r, 30))
    assert.equal(loadCalls, callsAfterRecovery, 'an established poll must not re-arm repeatedly')
    stop()
  }

  // 2. Timer backoff self-heals even when nothing else warms the proxy.
  {
    const { proxy } = makeBrowsersProxy()
    let failLoad = true
    let loadCalls = 0
    const posts = []
    const stop = serveBrowserReads({
      browsers: proxy,
      post: () => { posts.push(1); return new Promise(() => {}) },
      loadModule: async () => {
        loadCalls += 1
        if (failLoad) throw new Error('still offline')
        return realMod
      },
      retryMs: 10,
    })
    await new Promise(r => setTimeout(r, 5))
    assert.equal(loadCalls, 1)
    failLoad = false
    await new Promise(r => setTimeout(r, 120))
    assert.ok(loadCalls >= 2, 'retry timer must re-attempt the module load')
    assert.ok(posts.length >= 1, 'poll must eventually start after backoff recovery')
    stop()
  }

  // 3. Stopping during a pending retry must cancel it: no poll ever starts.
  {
    const { proxy } = makeBrowsersProxy()
    const posts = []
    const stop = serveBrowserReads({
      browsers: proxy,
      post: () => { posts.push(1); return Promise.resolve({}) },
      loadModule: async () => { throw new Error('offline') },
      retryMs: 10,
    })
    await new Promise(r => setTimeout(r, 5))
    stop()
    await new Promise(r => setTimeout(r, 60))
    assert.equal(posts.length, 0, 'cancelled retry must never start polling after stop')
  }
})

// The settings entry reaches `ds-bot/src/client/ui/dialog.js`, which imports `react`
// from `ds-bot/`; CI's Desktop app profile only installs `app/` dependencies, so the
// entry is only ever evaluated through this esbuild bundle that takes React from `app/`.
async function buildSettingsEntryBundle() {
  const React = await import('react')
  const ReactDom = await import('react-dom')
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { SettingsDialog, reactivateErroredEngineSettingsPlugin } from './ui/src/settings-entry-lazy.js'",
        "export { pluginRuntime } from './ui/src/plugin-runtime.js'",
      ].join('\n'),
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'stub-settings-chunks',
      setup(bundler) {
        // The idle-preload chain into settings-pages-lazy.js drags the entire DSH
        // primitives pipeline into the test bundle; it is irrelevant for this wiring test.
        bundler.onResolve({ filter: /settings-pages-lazy\.js$/ }, () => ({ path: 'settings-pages-stub', namespace: 'stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default null', loader: 'js' }))
        bundler.onLoad({ filter: /settings-entry-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          let patched = src.replace(
            "() => import('../../../ds-bot/src/client/settings.js')",
            '() => globalThis.__TEST_LOAD_SETTINGS_CHUNK__()',
          )
          patched = patched.replace(
            "() => import('./engine-settings-bridge.js')",
            '() => globalThis.__TEST_LOAD_BRIDGE_CHUNK__()',
          )
          assert.notEqual(patched, src, 'expected dynamic imports in settings-entry-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })
  const modExports = {}
  const mod = { exports: modExports }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDom
      throw new Error(`Unexpected require: ${id}`)
    },
    mod,
    modExports,
  )
  return mod.exports
}

test('PR #4185 R3 P1-1: the settings entry test never resolves packages from ds-bot/node_modules', () => {
  const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  const forbidden = ['../ui/src/settings', '-entry-lazy.js'].join('')
  assert.doesNotMatch(
    testSrc,
    new RegExp(`await import\\(['"]${forbidden.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}['"]\\)`),
    'a bare import() of the settings entry resolves react from ds-bot/ and fails in the app-only CI profile',
  )
})

test('PR #4185 R2 P2-3: settings entry recovery re-activates the error-state ds-bot.engine-settings plugin', async () => {
  const { createPluginRuntime } = await import('../ui/src/plugin-runtime.js')
  const { createSlotRegistry } = await import('../ui/src/slots.js')
  const entryBundle = await buildSettingsEntryBundle()
  const { reactivateErroredEngineSettingsPlugin } = entryBundle

  const origErr = console.error
  console.error = () => {}
  try {
    // Direct behavior: an error-state engine-settings plugin re-activates; healthy ones untouched.
    const slots = createSlotRegistry()
    const runtime = createPluginRuntime({ slots })
    let failLoad = true
    let applies = 0
    runtime.use({
      id: 'ds-bot.engine-settings',
      name: 'Engine settings',
      pages: ['settings'],
      load: async () => {
        if (failLoad) throw new Error('engine-settings-bridge chunk failed')
        return { apply: () => { applies += 1 } }
      },
    })
    const leave = runtime.enterPage('settings')
    await new Promise(r => setTimeout(r, 20))
    assert.equal(runtime.getSnapshot().find(p => p.id === 'ds-bot.engine-settings')?.status, 'error')
    failLoad = false
    reactivateErroredEngineSettingsPlugin(runtime)
    await new Promise(r => setTimeout(r, 20))
    assert.equal(runtime.getSnapshot().find(p => p.id === 'ds-bot.engine-settings')?.status, 'active')
    assert.equal(applies, 1)
    assert.equal(reactivateErroredEngineSettingsPlugin(runtime), false, 'no-op once the plugin is healthy again')
    leave()
    runtime.dispose()
  } finally {
    console.error = origErr
  }

  // Full wiring: the settings entry bundle invokes the hook after a successful retry load.
  const entrySrc = readFileSync(new URL('../ui/src/settings-entry-lazy.js', import.meta.url), 'utf8')
  assert.match(entrySrc, /reactivateErroredEngineSettingsPlugin\(\)/, 'settings chunk load must reactivate the errored engine-settings plugin after succeeding')
  const mainSrc = readFileSync(new URL('../ui/src/main.js', import.meta.url), 'utf8')
  assert.match(mainSrc, /id:\s*['"]ds-bot\.engine-settings['"][\s\S]*loadEngineSettingsBridgeChunk\(attempt\)/, 'plugin load path must share the bridge chunk loader')

  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const origErr2 = console.error
  console.error = () => {}
  try {
    const { SettingsDialog, pluginRuntime } = entryBundle
    assert.equal(typeof SettingsDialog, 'function')
    assert.ok(pluginRuntime && typeof pluginRuntime.use === 'function')

    // Register the engine-settings plugin on the bundle's runtime with a failing first
    // load, exactly like main.js does.
    let failPluginLoad = true
    let pluginApplies = 0
    globalThis.__TEST_LOAD_BRIDGE_CHUNK__ = async () => {
      if (failPluginLoad) throw new Error('engine-settings-bridge chunk failed')
      return { useDshSettingsBridge: () => ({ sections: [], items: [], renderSlot: () => null, ownWindow: true }) }
    }
    globalThis.__TEST_LOAD_SETTINGS_CHUNK__ = async () => ({
      SettingsDialog: () => React.createElement('div', { className: 'settings-ok' }, 'Settings ready'),
    })
    pluginRuntime.use({
      id: 'ds-bot.engine-settings',
      name: 'Engine settings',
      pages: ['settings'],
      load: async ({ attempt = 0 } = {}) => {
        const loaded = await globalThis.__TEST_LOAD_BRIDGE_CHUNK__(attempt)
        return { apply: () => { pluginApplies += 1 } }
      },
    })
    pluginRuntime.enterPage('settings')
    await new Promise(r => setTimeout(r, 20))
    assert.equal(pluginRuntime.getSnapshot().find(p => p.id === 'ds-bot.engine-settings')?.status, 'error')

    // First settings entry render fails (same chunk failure) and shows the local error UI.
    failPluginLoad = true
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await React.act(async () => {
      root.render(React.createElement(SettingsDialog, { actions: { closeSettings() {} } }))
      await new Promise(r => setTimeout(r, 30))
    })
    const errBox = container.querySelector('.dsb-slot-error')
    assert.ok(errBox, 'settings entry must show its local error UI on chunk failure')

    // Chunk recovers: clicking the entry's Retry succeeds, and the error-state plugin is
    // re-activated automatically instead of staying parked in error.
    failPluginLoad = false
    const retryBtn = errBox.querySelector('button')
    assert.ok(retryBtn)
    assert.equal(retryBtn.textContent, 'Retry')
    await React.act(async () => {
      retryBtn.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
        preventDefault() {},
        stopPropagation() {},
      })
      await new Promise(r => setTimeout(r, 40))
    })
    assert.ok(container.querySelector('.settings-ok'), 'settings dialog must render after retry recovery')
    assert.equal(pluginRuntime.getSnapshot().find(p => p.id === 'ds-bot.engine-settings')?.status, 'active',
      'engine-settings plugin must leave the error state once the settings entry recovers')
    assert.ok(pluginApplies >= 1, 'recovered plugin must apply its settings registrations')

    await React.act(async () => { root.unmount() })
    container.remove()
    pluginRuntime.dispose()
  } finally {
    console.error = origErr2
    delete globalThis.__TEST_LOAD_SETTINGS_CHUNK__
    delete globalThis.__TEST_LOAD_BRIDGE_CHUNK__
  }
})

test('PR #4185 R2 P2-4: attachLazyMouseNavigation drops events intercepted by a modal at arrival instead of replaying them', async () => {
  const realNavMod = await import('../../ds-bot/src/client/mouse-navigation.js')
  const { attachLazyMouseNavigation } = await import('../ui/src/lazy-client/mouse-navigation-lazy.js')

  const makeTarget = () => {
    const map = new Map()
    return {
      addEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`
        map.set(key, [...(map.get(key) ?? []), fn])
      },
      removeEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`
        map.set(key, (map.get(key) ?? []).filter(item => item !== fn))
      },
      emit(type, event, capture = true) {
        for (const fn of [...(map.get(`${type}:${Boolean(capture)}`) ?? [])]) fn(event)
      },
    }
  }

  // 1. A back click arriving while a modal intercepts it must never execute, even though
  // the modal closes before the chunk finishes loading.
  {
    let modalOpen = true
    const commands = []
    const target = makeTarget()
    let ipcListener = null
    let resolveSlow
    const detach = attachLazyMouseNavigation({
      target,
      bridge: {
        onNavigateHistory(fn) {
          ipcListener = fn
          return () => { ipcListener = null }
        },
      },
      resolveEvent: (ev) => {
        const back = ev.button === 3 || ev.code === 'MouseBack'
        const forward = ev.button === 4 || ev.code === 'MouseForward'
        if (!back && !forward) return { id: null, bound: false }
        if (modalOpen) return { id: null, matchedId: back ? 'history-back' : 'history-forward', bound: true }
        return { id: back ? 'history-back' : 'history-forward', bound: true }
      },
      onCommand: id => commands.push(id),
      loadModule: () => new Promise((resolve) => { resolveSlow = resolve }),
    })
    let prevented = false
    target.emit('mouseup', { button: 3, preventDefault() { prevented = true } }, true)
    assert.equal(prevented, true, 'modal-intercepted bound click must still preventDefault')
    ipcListener?.('back')
    // Intercepted events are dropped wholesale: they must not even queue a deferred
    // handoff. The load only starts because a legitimate click arrives while the modal
    // is still open nowhere — here the modal closed first, then a second physical click
    // arrives. If the earlier intercepted events had been queued, they would execute the
    // moment the chunk resolves because the modal is already gone.
    modalOpen = false
    assert.equal(typeof resolveSlow, 'undefined', 'intercepted events must not trigger the chunk load')
    target.emit('mouseup', { button: 3, preventDefault() {} }, true)
    assert.equal(typeof resolveSlow, 'function', 'a legitimate click must trigger the chunk load')
    resolveSlow(realNavMod)
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(commands, ['history-back'], 'only the legitimate click executes; intercepted ones never replay')
    detach()
  }

  // 2. An event legitimate at arrival time re-validates at handoff: a modal opened while
  // the chunk was loading keeps blocking it inside the real dispatcher.
  {
    let modalOpen = false
    const commands = []
    const target = makeTarget()
    let resolveSlow
    const detach = attachLazyMouseNavigation({
      target,
      bridge: null,
      resolveEvent: (ev) => {
        if (ev.button !== 3 && ev.code !== 'MouseBack') return { id: null, bound: false }
        if (modalOpen) return { id: null, matchedId: 'history-back', bound: true }
        return { id: 'history-back', bound: true }
      },
      onCommand: id => commands.push(id),
      loadModule: () => new Promise((resolve) => { resolveSlow = resolve }),
    })
    target.emit('mouseup', { button: 3, preventDefault() {} }, true)
    modalOpen = true
    resolveSlow(realNavMod)
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(commands, [], 'handoff-time re-validation must keep blocking events once a modal opened')
    detach()
  }

  // 3. Legitimate cold-load events (no modal at any point) still replay and execute.
  {
    const commands = []
    const target = makeTarget()
    let resolveSlow
    const detach = attachLazyMouseNavigation({
      target,
      bridge: null,
      resolveEvent: ev => (ev.button === 3 ? { id: 'history-back', bound: true } : { id: null, bound: false }),
      onCommand: id => commands.push(id),
      loadModule: () => new Promise((resolve) => { resolveSlow = resolve }),
    })
    target.emit('mouseup', { button: 3, preventDefault() {} }, true)
    resolveSlow(realNavMod)
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(commands, ['history-back'])
    detach()
  }
})

// Bundles `bot-browsers-lazy.js` on its own with the real-module dynamic import swapped
// for a deferred, test-controlled load, so every bundle evaluation is a fresh cold proxy.
async function loadDeferredBotBrowsersLazy() {
  const React = await import('react')
  const { outputFiles } = await build({
    entryPoints: ['app/ui/src/lazy-client/bot-browsers-lazy.js'],
    absWorkingDir: repoDir,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'defer-bot-browsers-chunk-r3',
      setup(bundler) {
        bundler.onLoad({ filter: /bot-browsers-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace(
            "() => import('../../../../ds-bot/src/client/bot-browsers.js')",
            '() => globalThis.__TEST_LOAD_BB_R3__()',
          )
          assert.notEqual(patched, src, 'expected dynamic import in bot-browsers-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })
  const loads = []
  globalThis.__TEST_LOAD_BB_R3__ = () => new Promise((resolve, reject) => { loads.push({ resolve, reject }) })
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => { if (id === 'react') return React; throw new Error(`unexpected require: ${id}`) },
    mod,
    mod.exports,
  )
  return { lazy: mod.exports, loads }
}

function makeBrowserBridgeAndStorage() {
  const listeners = new Set()
  const forgotten = []
  const bridge = {
    acquire: async key => ({ partition: `persist:${key}` }),
    forget: async (key) => { forgotten.push(key) },
    views: {
      create: async () => 'ok',
      sync: async () => [],
      place: async () => {},
      navigate: async () => true,
      command: async () => {},
      focus: async () => {},
      read: async () => '',
      close: async () => {},
      hold: async () => {},
      subscribe(fn) {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    },
  }
  const storageMap = new Map()
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
    removeItem: (k) => { storageMap.delete(k) },
  }
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, remove() {} }) }
  return {
    bridge,
    storage,
    storageMap,
    doc,
    forgotten,
    emitNative: (change) => { for (const fn of [...listeners]) fn(change) },
    seed: (key, value) => { storageMap.set(key, JSON.stringify(value)) },
  }
}

test('PR #4185 R3 P1-2: deleting a Bot still clears its browser data while the browser feature is off and the chunk never loaded', async () => {
  const realMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { STORAGE } = await import('../../ds-bot/src/client/storage.js')

  // 1. A deleted Bot with a saved tab strip from an earlier run: the first cold retain
  // that leaves it out must load the real module and forget it (tabs + on-disk logins).
  {
    const { lazy, loads } = await loadDeferredBotBrowsersLazy()
    const env = makeBrowserBridgeAndStorage()
    env.seed(STORAGE.browsers, {
      'bot-gone': { active: 'g1', tabs: [{ id: 'g1', url: 'https://gone.example.com/', title: 'Gone' }] },
      'bot-a': { active: 'a1', tabs: [{ id: 'a1', url: 'https://a.example.com/', title: 'A' }] },
    })
    const inst = lazy.createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
    await inst.retain(['bot-a'])
    await new Promise(r => setTimeout(r, 5))
    assert.equal(loads.length, 1, 'a saved strip of a Bot that is no longer on the team must pull the real module in')
    loads[0].resolve(realMod)
    await inst.ready()
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(env.forgotten, ['bot:bot-gone'], 'the deleted Bot loses its logins on disk, the kept Bot does not')
    const strip = JSON.parse(env.storageMap.get(STORAGE.browsers) ?? '{}')
    assert.equal(strip['bot-gone'], undefined, 'the deleted Bot loses its saved strip')
    assert.ok(strip['bot-a'], 'the kept Bot keeps its saved strip')
    inst.dispose()
  }

  // 2. A Bot seen on the team in this window but never given a tab: an unchanged roster
  // keeps the chunk cold, and deleting the Bot later loads it and forgets that Bot.
  {
    const { lazy, loads } = await loadDeferredBotBrowsersLazy()
    const env = makeBrowserBridgeAndStorage()
    const inst = lazy.createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
    await inst.retain(['bot-a', 'bot-b'])
    await inst.retain(['bot-a', 'bot-b'])
    await new Promise(r => setTimeout(r, 5))
    assert.equal(loads.length, 0, 'a steady roster must keep the browser chunk out of cold start')
    void inst.retain(['bot-a'])
    await new Promise(r => setTimeout(r, 5))
    assert.equal(loads.length, 1, 'removing a seen Bot must load the real module to clean it up')
    loads[0].resolve(realMod)
    await inst.ready()
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(env.forgotten, ['bot:bot-b'])
    inst.dispose()
  }

  delete globalThis.__TEST_LOAD_BB_R3__
})

test('PR #4185 R3 P2-6: bot-browsers-lazy replays buffered native events before onReady, and ready() never yields an instance disposed during init', async () => {
  const realMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { STORAGE } = await import('../../ds-bot/src/client/storage.js')

  // 1. onReady subscribers observe the state after the cold-start buffer was replayed.
  {
    const { lazy, loads } = await loadDeferredBotBrowsersLazy()
    const env = makeBrowserBridgeAndStorage()
    env.seed(STORAGE.browsers, {
      'bot-a': {
        active: 's1',
        tabs: [
          { id: 's1', url: 'https://one.example.com/', title: 'One' },
          { id: 's2', url: 'https://two.example.com/', title: 'Two' },
        ],
      },
    })
    const inst = lazy.createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
    let stripAtReady = null
    inst.onReady(() => {
      stripAtReady = JSON.parse(env.storageMap.get(STORAGE.browsers) ?? '{}')
    })
    env.emitNative({ type: 'closed', botId: 'bot-a', tabId: 's1' })
    await new Promise(r => setTimeout(r, 5))
    assert.equal(loads.length, 1)
    loads[0].resolve(realMod)
    await inst.ready()
    assert.ok(stripAtReady, 'onReady must fire once the real module is usable')
    assert.deepEqual(stripAtReady['bot-a']?.tabs?.map(entry => entry.id), ['s2'],
      'buffered native events must be replayed before onReady listeners run')
    inst.dispose()
  }

  // 2. A deferred op that disposes the proxy mid-init: ready() resolves null, and the
  // real instance it created is disposed rather than handed out.
  {
    const { lazy, loads } = await loadDeferredBotBrowsersLazy()
    const env = makeBrowserBridgeAndStorage()
    const inst = lazy.createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
    let realSeen = null
    let readyFired = false
    inst.onReady(() => { readyFired = true })
    inst.whenReady((real) => {
      realSeen = real
      inst.dispose()
    })
    const pending = inst.ready()
    await new Promise(r => setTimeout(r, 5))
    loads[0].resolve(realMod)
    const got = await pending
    assert.ok(realSeen, 'the deferred op runs against the new real instance')
    assert.equal(got, null, 'ready() must never resolve to an instance disposed during init')
    assert.equal(readyFired, false, 'onReady must not announce an instance disposed during init')
    assert.equal(await inst.ready(), null)
  }

  delete globalThis.__TEST_LOAD_BB_R3__
})

test('PR #4185 R3 P1-3: a cold preview link re-validates the Bot after the browser chunk loads and only switches the panel while that intent holds', async () => {
  const React = await import('react')
  const realBrowsersMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { createBrowserController } from './ds-bot/src/client/team-core/actions.js'",
        "export { createTeamStore } from './ds-bot/src/client/team-core/store.js'",
      ].join('\n'),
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
    plugins: [{
      name: 'lazy-bot-browsers-deferred-r3',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\.\/bot-browsers\.js$/ }, () => ({
          path: `${repoDir}/app/ui/src/lazy-client/bot-browsers-lazy.js`,
        }))
        bundler.onLoad({ filter: /bot-browsers-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          return {
            contents: src.replace(
              "() => import('../../../../ds-bot/src/client/bot-browsers.js')",
              '() => globalThis.__TEST_DEFERRED_BROWSERS_LOAD_R3__()',
            ),
            loader: 'js',
          }
        })
      },
    }],
  })

  const makeHarness = () => {
    let resolveLoad = null
    globalThis.__TEST_DEFERRED_BROWSERS_LOAD_R3__ = () => new Promise((resolve) => { resolveLoad = resolve })
    const mod = { exports: {} }
    new Function('require', 'module', 'exports', outputFiles[0].text)(
      (id) => { if (id === 'react') return React; throw new Error(`unexpected require: ${id}`) },
      mod,
      mod.exports,
    )
    const store = mod.exports.createTeamStore()
    store.roster.set({
      ready: true,
      browser: true,
      bots: [{ id: 'bot-a', name: 'A' }, { id: 'bot-b', name: 'B' }],
      rooms: [],
      byId: { 'bot-a': { id: 'bot-a', name: 'A' }, 'bot-b': { id: 'bot-b', name: 'B' } },
      roomsById: {},
    })
    const shown = createSource('bot-a')
    const navigated = []
    const bridge = {
      acquire: async key => ({ partition: `persist:${key}` }),
      forget: async () => {},
      views: {
        create: async () => 'ok',
        sync: async () => [],
        place: async () => {},
        navigate: async (tabId, url) => { navigated.push([tabId, url]); return true },
        command: async () => {},
        focus: async () => {},
        read: async () => '',
        close: async () => {},
        hold: async () => {},
        subscribe: () => () => {},
      },
    }
    const browserCtrl = mod.exports.createBrowserController({ call: async () => ({}), store, shown, bridge })
    return {
      store,
      shown,
      browserCtrl,
      navigated,
      dropBotA: () => {
        store.roster.set(snap => ({
          ...snap,
          bots: snap.bots.filter(bot => bot.id !== 'bot-a'),
          byId: { 'bot-b': snap.byId['bot-b'] },
        }))
      },
      finishLoad: async () => {
        await Promise.resolve()
        resolveLoad(realBrowsersMod)
        await new Promise(r => setTimeout(r, 20))
      },
    }
  }

  try {
    // 1. The Bot is deleted (and the user moved to another chat) while the chunk loads:
    // no native tab is created for it and the right panel is never pulled back to it.
    {
      const h = makeHarness()
      const pending = h.browserCtrl.actions.browserOpenUrl('bot-a', 'https://example.com/')
      h.shown.set('bot-b')
      h.dropBotA()
      await h.finishLoad()
      assert.equal(await pending, false, 'a deleted Bot must not get a fresh browser tab')
      assert.equal(h.browserCtrl.browserTabs.getSnapshot()['bot-a']?.ids?.length ?? 0, 0)
      assert.deepEqual(h.navigated, [], 'no page may load for a deleted Bot')
      assert.notEqual(h.store.ui.getSnapshot().details, 'bot-a')
      assert.notEqual(h.store.ui.getSnapshot().view, 'browser')
      h.browserCtrl.browsers?.dispose()
    }

    // 2. The user only moved to another chat: the page still opens for the Bot, but the
    // right panel stays where the user went instead of jumping back.
    {
      const h = makeHarness()
      const pending = h.browserCtrl.actions.browserOpenUrl('bot-a', 'https://example.com/')
      h.shown.set('bot-b')
      await h.finishLoad()
      assert.equal(await pending, true, 'the page still opens for the Bot that asked for it')
      assert.equal(h.browserCtrl.browserTabs.getSnapshot()['bot-a']?.ids?.length, 1)
      assert.notEqual(h.store.ui.getSnapshot().view, 'browser', 'a stale panel intent must not switch the right panel')
      assert.notEqual(h.store.ui.getSnapshot().details, 'bot-a')
      h.browserCtrl.browsers?.dispose()
    }

    // 3. Nothing changed during the load: the page opens and the panel switches as before.
    {
      const h = makeHarness()
      const pending = h.browserCtrl.actions.browserOpenUrl('bot-a', 'https://example.com/')
      await h.finishLoad()
      assert.equal(await pending, true)
      assert.equal(h.store.ui.getSnapshot().view, 'browser')
      assert.equal(h.store.ui.getSnapshot().details, 'bot-a')
      h.browserCtrl.browsers?.dispose()
    }
  } finally {
    delete globalThis.__TEST_DEFERRED_BROWSERS_LOAD_R3__
  }
})

test('PR #4185 R3 P2-4: cold mouse navigation keeps DOM/IPC pairing for intercepted clicks and still records an IPC-only MouseBack', async () => {
  const realNavMod = await import('../../ds-bot/src/client/mouse-navigation.js')
  const { setShortcutRecording, setShortcutMouseRecorder, isShortcutRecording } = await import('../../ds-bot/src/client/shortcuts-model.js')
  const { attachLazyMouseNavigation } = await import('../ui/src/lazy-client/mouse-navigation-lazy.js')

  const makeTarget = () => {
    const map = new Map()
    return {
      addEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`
        map.set(key, [...(map.get(key) ?? []), fn])
      },
      removeEventListener(type, fn, capture = false) {
        const key = `${type}:${Boolean(capture)}`
        map.set(key, (map.get(key) ?? []).filter(item => item !== fn))
      },
      emit(type, event, capture = true) {
        for (const fn of [...(map.get(`${type}:${Boolean(capture)}`) ?? [])]) fn(event)
      },
    }
  }
  const makeEnv = (state) => {
    const commands = []
    const target = makeTarget()
    let ipc = null
    const loads = []
    const detach = attachLazyMouseNavigation({
      target,
      bridge: { onNavigateHistory(fn) { ipc = fn; return () => { ipc = null } } },
      resolveEvent: (ev) => {
        const back = ev.button === 3 || ev.code === 'MouseBack'
        const forward = ev.button === 4 || ev.code === 'MouseForward'
        if (!back && !forward) return { id: null, bound: false }
        const matchedId = back ? 'history-back' : 'history-forward'
        if (isShortcutRecording() || state.modalOpen) return { id: null, matchedId, bound: true }
        return { id: matchedId, bound: true }
      },
      onCommand: id => commands.push(id),
      loadModule: () => new Promise((resolve) => { loads.push(resolve) }),
    })
    return { commands, target, loads, ipc: dir => ipc?.(dir), detach }
  }

  // 1. Windows: DOM mouseup (+ auxclick twin) blocked by a modal, the modal closes, then
  // the late `app-command` echo of the same physical click arrives: it must not navigate.
  {
    const state = { modalOpen: true }
    const env = makeEnv(state)
    env.target.emit('mouseup', { button: 3, preventDefault() {} })
    env.target.emit('auxclick', { button: 3, preventDefault() {} })
    state.modalOpen = false
    env.ipc('back')
    for (const resolve of env.loads) resolve(realNavMod)
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(env.commands, [], 'the late app-command echo of an intercepted click must stay paired and never navigate')
    // A fresh physical click afterwards still works.
    env.target.emit('mouseup', { button: 3, preventDefault() {} })
    for (const resolve of env.loads) resolve(realNavMod)
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(env.commands, ['history-back'])
    env.detach()
  }

  // 2. The reverse order: the IPC echo is blocked first, the modal closes, then the DOM
  // release of the same click arrives.
  {
    const state = { modalOpen: true }
    const env = makeEnv(state)
    env.ipc('back')
    state.modalOpen = false
    let prevented = false
    env.target.emit('mouseup', { button: 3, preventDefault() { prevented = true } })
    for (const resolve of env.loads) resolve(realNavMod)
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(env.commands, [], 'the DOM twin of an intercepted app-command must not navigate')
    assert.equal(prevented, true, 'a swallowed bound release still prevents the browser default')
    env.detach()
  }

  // 3. Recording a shortcut while the chunk is cold: an IPC-only MouseBack (no DOM event,
  // e.g. a Windows mouse driver that only sends app-command) reaches the recorder.
  {
    const recorded = []
    const offRecorder = setShortcutMouseRecorder((binding) => { recorded.push(binding); return true })
    setShortcutRecording(true)
    try {
      const env = makeEnv({ modalOpen: false })
      env.ipc('back')
      for (const resolve of env.loads) resolve(realNavMod)
      await new Promise(r => setTimeout(r, 20))
      assert.equal(recorded.length, 1, 'an IPC-only MouseBack must be delivered to the shortcut recorder')
      assert.equal(recorded[0].code, 'MouseBack')
      assert.deepEqual(env.commands, [], 'recording never navigates')
      env.detach()
    } finally {
      setShortcutRecording(false)
      offRecorder()
    }
  }

  // 4. A legitimate cold click arriving on both channels still executes exactly once.
  {
    const env = makeEnv({ modalOpen: false })
    env.target.emit('mouseup', { button: 3, preventDefault() {} })
    env.ipc('back')
    for (const resolve of env.loads) resolve(realNavMod)
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(env.commands, ['history-back'])
    env.detach()
  }
})

test('PR #4185 R3 P2-5: a same-Bot automatic segment switch does not cancel a pending switch to Classic mode', async () => {
  const React = await import('react')
  const ReactDom = await import('react-dom')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { createClassicAdapter } from './ui/src/lazy-client/classic-adapter-lazy.js'",
        "export * as RealClassicAdapter from './ui/src/classic-adapter.js'",
      ].join('\n'),
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'defer-classic-adapter-chunk-r3',
      setup(bundler) {
        bundler.onLoad({ filter: /classic-adapter-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace(
            "() => import('../classic-adapter.js')",
            '() => globalThis.__TEST_DEFERRED_CLASSIC_LOAD_R3__()',
          )
          assert.notEqual(patched, src, 'expected dynamic import in classic-adapter-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })

  const makeAdapter = () => {
    let resolveLoad = null
    globalThis.__TEST_DEFERRED_CLASSIC_LOAD_R3__ = () => new Promise((resolve) => { resolveLoad = resolve })
    const mod = { exports: {} }
    new Function('require', 'module', 'exports', outputFiles[0].text)(
      (id) => {
        if (id === 'react') return React
        if (id === 'react-dom') return ReactDom
        throw new Error(`unexpected require: ${id}`)
      },
      mod,
      mod.exports,
    )
    const calls = []
    let seq = 0
    const nav = { bumpNavSeq: () => { seq += 1; return seq }, navSeq: () => seq }
    const botA = { id: 'bot-a', sessionId: 'a-s1', parts: ['a-s1'] }
    const botB = { id: 'bot-b', sessionId: 'b-s1', parts: ['b-s1'] }
    const roster = createSource({
      ready: true,
      bots: [botA, botB],
      rooms: [],
      byId: { 'bot-a': botA, 'bot-b': botB },
      roomsById: {},
      agents: [],
      agentsById: {},
      agentOf: {},
    })
    const ui = createSource({ inbox: false })
    const surface = createSource({ mode: 'bot' })
    const sessions = createSource({ ids: [], byId: {} })
    const shown = createSource('a-s1')
    const adapter = mod.exports.createClassicAdapter({
      call: async (name, body) => { calls.push([name, body]); return {} },
      after: p => p,
      pull: async () => {},
      store: { roster, ui, surface, questionDrafts: new Map() },
      sessionStore: {
        sessions,
        shown,
        editRow: () => {},
        clearShown: () => shown.set(null),
        show: id => shown.set(id),
      },
      nav,
      hasBrowser: false,
      browserTabs: createSource({}),
      classicBrowserOwner: 'classic',
      switchWorkspaceForSession: () => null,
      pruneFailedSends: () => {},
      getActions: () => ({
        openSession: (id) => { nav.bumpNavSeq(); adapter.noteTeamSession(id); shown.set(id) },
        openAgentSession: id => adapter.openAgentSession(id),
        addAgent: (...args) => adapter.agent.addAgent(...args),
        newAgentSession: (...args) => adapter.agent.newAgentSession(...args),
      }),
    })
    return {
      adapter,
      calls,
      nav,
      roster,
      surface,
      shown,
      resolve: async () => {
        await Promise.resolve()
        resolveLoad(mod.exports.RealClassicAdapter)
      },
    }
  }

  try {
    // 1. The roster moves bot-a to a fresh segment while the Classic chunk loads; the main
    // view follows (a-s1 -> a-s2) without any user navigation: the switch still happens.
    {
      const h = makeAdapter()
      const pendingSwitch = h.adapter.setSurface('agent')
      h.roster.set((snap) => {
        const next = { ...snap.byId['bot-a'], sessionId: 'a-s2', parts: ['a-s1', 'a-s2'] }
        return { ...snap, bots: [next, snap.byId['bot-b']], byId: { ...snap.byId, 'bot-a': next } }
      })
      h.shown.set('a-s2')
      await h.resolve()
      await pendingSwitch
      assert.equal(h.surface.getSnapshot().mode, 'agent', 'a same-Bot segment switch must not cancel the Classic switch')
    }

    // 2. A real move to another Bot's chat (even without a nav-seq bump) still cancels it.
    {
      const h = makeAdapter()
      const pendingSwitch = h.adapter.setSurface('agent')
      h.shown.set('b-s1')
      await h.resolve()
      await pendingSwitch
      assert.equal(h.surface.getSnapshot().mode, 'bot', 'moving to another Bot still cancels the stale Classic switch')
      assert.deepEqual(h.calls, [])
    }
  } finally {
    delete globalThis.__TEST_DEFERRED_CLASSIC_LOAD_R3__
  }
})

test('PR #4185 R4 P1-1: newer retain() during cold init replay never lets stale ids forget a newly created Bot', async () => {
  const realBrowsersMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createBotBrowsers } = await import('../ui/src/lazy-client/bot-browsers-lazy.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { STORAGE } = await import('../../ds-bot/src/client/storage.js')

  const mem = new Map([
    [STORAGE.browsers, JSON.stringify({ b0: { ids: ['t0'], active: 't0', titles: {}, urls: {} } })],
  ])
  const storage = {
    getItem: key => (mem.has(key) ? mem.get(key) : null),
    setItem: (key, value) => { mem.set(key, String(value)) },
    removeItem: key => { mem.delete(key) },
  }
  const forgotten = []
  let releaseForgetB0
  const forgetB0Started = new Promise((resolve) => {
    globalThis.__TEST_FORGET_B0_START__ = resolve
  })
  const bridge = {
    views: {
      subscribe: () => () => {},
      close: async () => {},
      create: async () => ({ ok: true }),
      setBounds: async () => {},
      hide: async () => {},
      navigate: async () => ({ ok: true }),
      command: async () => {},
      focus: async () => {},
      execute: async () => ({ ok: true }),
      setPreview: async () => {},
    },
    forget: async (partition) => {
      forgotten.push(partition)
      if (partition === 'bot:b0') {
        globalThis.__TEST_FORGET_B0_START__?.()
        await new Promise((resolve) => { releaseForgetB0 = resolve })
      }
    },
  }
  try {
    const proxy = createBotBrowsers({
      createSource,
      storage,
      bridge,
      loadModule: async () => realBrowsersMod,
    })
    // Cold retain triggers ensureReal() because b0 is in saved storage.
    await proxy.retain(['b1', 'classic'])
    await forgetB0Started
    // A new Bot b3 joins the team BEFORE the initial retain Promise settles.
    await proxy.retain(['b1', 'b3', 'classic'])
    releaseForgetB0?.()
    await new Promise(r => setTimeout(r, 25))
    assert.deepEqual(forgotten, ['bot:b0'], 'stale cold retain ids must never forget newly added b3')
    proxy.dispose()
  } finally {
    delete globalThis.__TEST_FORGET_B0_START__
  }
})

test('PR #4185 R4 P1-2: cold shortcut recording drops DOM side-button events and pairs delayed IPC echo', async () => {
  const realNavMod = await import('../../ds-bot/src/client/mouse-navigation.js')
  const { attachLazyMouseNavigation } = await import('../ui/src/lazy-client/mouse-navigation-lazy.js')

  const map = new Map()
  const target = {
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`
      map.set(key, [...(map.get(key) ?? []), fn])
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`
      map.set(key, (map.get(key) ?? []).filter(item => item !== fn))
    },
    emit(type, event, capture = true) {
      for (const fn of [...(map.get(`${type}:${Boolean(capture)}`) ?? [])]) fn(event)
    },
  }

  let recording = true
  let boundSettings = false
  let ipcListener = null
  const commands = []
  let loadCalls = 0
  const detach = attachLazyMouseNavigation({
    target,
    bridge: {
      onNavigateHistory(fn) {
        ipcListener = fn
        return () => { ipcListener = null }
      },
    },
    isRecording: () => recording,
    resolveEvent: (ev) => {
      const isShiftBack = (ev.button === 3 || ev.code === 'MouseBack') && ev.shiftKey === true
      if (isShiftBack && boundSettings) return { id: 'settings', bound: true }
      return { id: null, bound: false }
    },
    onCommand: id => commands.push(id),
    loadModule: async () => {
      loadCalls += 1
      return realNavMod
    },
  })

  // Record an unbound Shift+MouseBack while cold.
  const downEv = { button: 3, shiftKey: true, preventDefault() {} }
  const upEv = { button: 3, shiftKey: true, preventDefault() {} }
  target.emit('mousedown', downEv, true)
  target.emit('mouseup', upEv, true)
  // Recorder synchronously saves the binding and stops recording on the same mouseup.
  boundSettings = true
  recording = false
  // Delayed Windows app-command echo arrives right after recording stops.
  ipcListener?.('back')
  await new Promise(r => setTimeout(r, 25))
  assert.equal(loadCalls, 0, 'recording a side-button combo while cold must not queue dispatcher load')
  assert.deepEqual(commands, [], 'recorded combo and its delayed IPC echo must never immediately fire the new command')
  detach()
})

test('PR #4185 R5 P1: openBrowser keeps waiting across a same-Bot segment switch and still cancels on switching to another Bot', async () => {
  const realBrowsersMod = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { createBrowserController } from './ds-bot/src/client/team-core/actions.js'",
        "export { createTeamStore } from './ds-bot/src/client/team-core/store.js'",
      ].join('\n'),
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    plugins: [{
      name: 'lazy-bot-browsers-deferred-r5',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\.\/bot-browsers\.js$/ }, () => ({
          path: `${repoDir}/app/ui/src/lazy-client/bot-browsers-lazy.js`,
        }))
        bundler.onLoad({ filter: /bot-browsers-lazy\.js$/ }, (args) => ({
          contents: readFileSync(args.path, 'utf8').replace(
            "() => import('../../../../ds-bot/src/client/bot-browsers.js')",
            '() => globalThis.__TEST_DEFERRED_BROWSERS_LOAD_R5__()',
          ),
          loader: 'js',
        }))
      },
    }],
  })

  const makeHarness = () => {
    let resolveLoad = null
    globalThis.__TEST_DEFERRED_BROWSERS_LOAD_R5__ = () => new Promise((resolve) => { resolveLoad = resolve })
    const mod = { exports: {} }
    new Function('module', 'exports', outputFiles[0].text)(mod, mod.exports)
    const store = mod.exports.createTeamStore()
    const botA = { id: 'bot-a', name: 'Alpha', sessionId: 'a-s1', parts: ['a-s1'] }
    const botB = { id: 'bot-b', name: 'Beta', sessionId: 'b-s1', parts: ['b-s1'] }
    store.roster.set({
      ready: true,
      browser: true,
      bots: [botA, botB],
      rooms: [],
      byId: { 'bot-a': botA, 'bot-b': botB },
      roomsById: {},
      agentOf: {},
    })
    const shown = createSource('a-s1')
    const bridge = {
      acquire: async key => ({ partition: `persist:${key}` }),
      forget: async () => {},
      views: {
        create: async () => 'ok',
        sync: async () => [],
        place: async () => {},
        navigate: async () => true,
        command: async () => {},
        focus: async () => {},
        read: async () => '',
        close: async () => {},
        hold: async () => {},
        subscribe: () => () => {},
      },
    }
    const ctrl = mod.exports.createBrowserController({
      call: async () => ({}),
      store,
      shown,
      bridge,
      resolveOwner: (id) => {
        const snap = store.roster.getSnapshot()
        return snap.byId?.[id] ? { ownerId: id, detailsId: id, isClassic: false, toggleId: id } : null
      },
      onClosePanel: () => {},
    })
    return {
      ctrl,
      roster: store.roster,
      ui: store.ui,
      shown,
      resolve: async () => {
        await Promise.resolve()
        resolveLoad?.(realBrowsersMod)
        await ctrl.browsers.ready()
      },
    }
  }

  try {
    // 1. Same-Bot segment switch (a-s1 -> a-s2) while browser chunk loads: openBrowser must NOT cancel.
    {
      const h = makeHarness()
      h.ctrl.actions.openBrowser('bot-a')
      assert.equal(h.ui.getSnapshot().details, null, 'cold openBrowser waits until chunk loads')
      h.roster.set((snap) => {
        const nextA = { ...snap.byId['bot-a'], sessionId: 'a-s2', parts: ['a-s1', 'a-s2'] }
        return { ...snap, bots: [nextA, snap.byId['bot-b']], byId: { ...snap.byId, 'bot-a': nextA } }
      })
      h.shown.set('a-s2')
      await h.resolve()
      assert.equal(h.ui.getSnapshot().details, 'bot-a', 'same-Bot segment switch must keep pending openBrowser alive')
      assert.equal(h.ui.getSnapshot().view, 'browser')
      h.ctrl.browsers.dispose()
    }

    // 2. Switching to another Bot (b-s1) while browser chunk loads: openBrowser MUST cancel.
    {
      const h = makeHarness()
      h.ctrl.actions.openBrowser('bot-a')
      h.shown.set('b-s1')
      await h.resolve()
      assert.equal(h.ui.getSnapshot().details, null, 'moving to another Bot must cancel pending openBrowser')
      h.ctrl.browsers.dispose()
    }
  } finally {
    delete globalThis.__TEST_DEFERRED_BROWSERS_LOAD_R5__
  }
})
