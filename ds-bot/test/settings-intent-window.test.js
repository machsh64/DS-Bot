// The Settings input, driven like a user does: type, Enter, look, Enter, undo.
import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import React, { act } from 'react'
import ReactDOM from 'react-dom'

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
const req = createRequire(import.meta.url)
const harnessReq = createRequire(join(process.env.DSH_HARNESS ?? join(pluginDir, 'dev', 'harness'), 'package.json'))
const { JSDOM } = harnessReq('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { SettingsDialog, isFrontPage } from './src/client/settings-home.js'
      export { SettingsPages } from './src/client/settings.js'
      export { settingsRoute, settingsRoutePage } from './src/client/settings-part.js'
      export { searchHits } from './src/client/settings-palette.js'
      export { DEVICE_SETTLE_TIMEOUT_MS, INTENT_PROPERTY_CSS, evalCssLength, pagesBox, raceWith, readCssLength } from './src/client/settings-intent.js'
      export { intentCatalog, intentSpecs, mergeParts, planRows, previewRows, proposedChanges, saveChanges, settingControls, valueText } from './src/client/settings-intent-model.js'
      export { acceptValue, cleanSpecs } from './src/shared/settings-intent.js'
      export { liveBlocks } from './src/client/settings-live.js'
      export { TOUR_SEEN_KEY } from './src/client/settings-tour.js'
      export { drawRimMap } from './src/client/ui/liquid.js'
      export { installLastStyles, installStyles } from './src/client/style-install.js'
      export { disposeManagedStyles, ensureManagedStyle } from './src/client/managed-style.js'
    `,
    resolveDir: pluginDir,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh)' } })
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage, getComputedStyle: window.getComputedStyle,
  ...Object.fromEntries(['HTMLElement', 'Element', 'Node', 'MutationObserver', 'KeyboardEvent', 'Event'].map(name => [name, window[name]])),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: run => setTimeout(() => run(performance.now()), 4), cancelAnimationFrame: clearTimeout,
  IS_REACT_ACT_ENVIRONMENT: true,
})
window.matchMedia = query => ({ matches: query.includes('reduced-motion'), addEventListener() {}, removeEventListener() {} })
globalThis.matchMedia = window.matchMedia
window.HTMLElement.prototype.scrollIntoView = () => {}
after(() => window.close())

const loaded = { exports: {} }
new Function('module', 'exports', 'require', outputFiles[0].text)(loaded, loaded.exports, id => (
  id === 'react' ? React : id === 'react-dom' ? ReactDOM : id === '@deepseek-ai/dsh-client-ui-primitives' ? { IconSettingsOutlineMedium: () => null } : req(id)))
const { DEVICE_SETTLE_TIMEOUT_MS, INTENT_PROPERTY_CSS, SettingsDialog, SettingsPages, TOUR_SEEN_KEY, disposeManagedStyles, drawRimMap, ensureManagedStyle, evalCssLength, installLastStyles, installStyles, intentCatalog, intentSpecs, isFrontPage, liveBlocks, mergeParts, pagesBox, planRows, previewRows, proposedChanges, raceWith, readCssLength, saveChanges, searchHits, settingControls, settingsRoute, settingsRoutePage, acceptValue, cleanSpecs, valueText } = loaded.exports
window.localStorage.setItem(TOUR_SEEN_KEY, '1')
const { createRoot } = await import('react-dom/client')

const chief = { id: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/chat' }
const makeRoster = (patch = {}) => ({
  bots: [chief], rooms: [], byId: { chief }, roomsById: {}, mainBotId: 'chief', mainBotIds: ['chief'], defaultModel: 'deepseek/chat',
  models: [{ ref: 'deepseek/chat', name: 'Chat', providerName: 'DeepSeek' }, { ref: 'deepseek/pro', name: 'Pro', providerName: 'DeepSeek' }],
  prefs: { appearance: { mode: 'light', fontSize: 14 } }, ...patch,
})

// A failed case must not leave its window behind for the next one.
const cleanups = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

/** Settings over a team that keeps what is saved, as the host would send it back. */
async function open({ plan = () => ({ items: [], note: '' }), roster = makeRoster(), refuse = () => undefined, page = 'overview', more = {} } = {}) {
  const asked = []
  const saved = []
  let closed = 0
  const host = window.document.createElement('div')
  window.document.body.append(host)
  const root = createRoot(host)
  let state = roster
  let currentPage = page
  const actions = {
    openSettings(nextPage) { if (nextPage) { currentPage = nextPage; draw() } },
    closeSettings: () => { closed += 1 }, setSurface() {}, folders: async () => ({ team: '/work' }),
    planSettings: async (request, signal) => { asked.push(request); return plan(request, signal) },
    setPrefs: async (patch) => {
      const reason = refuse(patch)
      if (reason) throw new Error(reason)
      saved.push(patch)
      state = { ...state, prefs: mergeParts([state.prefs, patch]) }
      await act(async () => draw())
    },
    ...more,
  }
  const draw = () => root.render(React.createElement(SettingsDialog, { page: currentPage, id: null, roster: state, actions }))
  await act(async () => draw())
  const $ = selector => window.document.querySelector(selector)
  const wait = ms => act(async () => { await new Promise(done => setTimeout(done, ms)) })
  const done = async () => { await act(async () => root.unmount()); host.remove() }
  cleanups.push(done)
  return {
    $, wait, asked, saved, closed: () => closed, close: done, prefs: () => state.prefs,
    phase: () => $('.bt-intent')?.dataset.phase,
    text: selector => [...window.document.querySelectorAll(selector)].map(node => node.textContent),
    type: value => act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call($('.bt-intent-input'), value)
      $('.bt-intent-input').dispatchEvent(new window.Event('input', { bubbles: true }))
    }),
    enter: () => act(async () => { $('.bt-intent-ask').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })) }),
    escape: () => act(async () => { window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }),
    click: selector => act(async () => { $(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true })) }),
  }
}
/** Compact floating Settings input mode (opted into via `prefs.settingsExpanded = false`). */
const openCompact = ({ roster = makeRoster(), ...rest } = {}) => open({
  ...rest,
  roster: { ...roster, prefs: { ...roster.prefs, settingsExpanded: false } },
})
const DARK_16 = () => ({ items: [{ id: 'color-mode', value: 'dark' }, { id: 'font-size', value: 16 }], note: '' })

test('one sentence becomes rows, one Enter saves them together, and Undo takes them back', async () => {
  const ui = await openCompact({ plan: DARK_16 })
  assert.equal(ui.phase(), 'idle')
  assert.equal(ui.$('.bt-settings'), null, 'the pages are not laid out behind the input')
  await ui.type('dark, bigger text')
  await ui.enter()
  assert.equal(ui.phase(), 'plan')
  assert.equal(ui.text('.bt-intent-item').length, 2)
  assert.deepEqual(ui.saved, [], 'nothing is saved before the user agrees')
  await ui.enter()
  assert.deepEqual(ui.saved, [], 'the Enter that asked cannot agree as well')
  await ui.wait(400)
  await ui.enter()
  assert.deepEqual(ui.saved, [{ appearance: { mode: 'dark', fontSize: 16 } }])
  assert.equal(ui.phase(), 'done')
  await ui.click('.bt-intent-drop button')
  assert.deepEqual(ui.prefs().appearance, { mode: 'light', fontSize: 14 })
  assert.equal(ui.$('.bt-intent-drop button'), null)
})

test('the answer to a request is not replaced by the search that ran while typing', async () => {
  let answer
  const ui = await open({ plan: () => new Promise((done) => { answer = done }) })
  await ui.type('font size please')
  await ui.enter()
  assert.equal(ui.phase(), 'thinking')
  await ui.wait(250)
  assert.equal(ui.phase(), 'thinking')
  await act(async () => answer(DARK_16()))
  assert.equal(ui.phase(), 'plan')
})

test('typing finds controls without a model, and a control moved by hand saves at once', async () => {
  const ui = await open()
  await ui.type('show thinking')
  await ui.wait(220)
  assert.equal(ui.phase(), 'preview')
  await ui.click('.bt-intent-item [role=switch]')
  assert.deepEqual(ui.saved, [{ thinking: true }])
  assert.deepEqual(ui.asked, [])
})

test('a refused save stays with its reason; a refused undo is never called undone', async () => {
  let reason = 'Disk is full'
  const ui = await openCompact({ plan: DARK_16, refuse: () => reason })
  await ui.type('dark')
  await ui.enter()
  await ui.wait(400)
  await ui.enter()
  assert.equal(ui.phase(), 'plan')
  assert.deepEqual(ui.text('.bt-intent-item [role=alert]'), ['Disk is full', 'Disk is full'])
  reason = undefined
  await ui.enter()
  assert.equal(ui.phase(), 'done')
  reason = 'Disk is full'
  await ui.click('.bt-intent-drop button')
  assert.equal(ui.phase(), 'plan')
  assert.equal(ui.text('.bt-intent-item [role=alert]').length, 2)
  assert.equal(ui.prefs().appearance.mode, 'dark')
})

test('when part of a plan is refused, what was saved can still be undone, alone or with the rest', async () => {
  for (const retry of [false, true]) {
    let refused = true
    const updates = []
    const ui = await openCompact({
      plan: () => ({ items: [{ id: 'color-mode', value: 'dark' }, { id: 'bot:chief:role', value: 'Boss' }], note: '' }),
      more: { updateBot: async (id, patch) => { if (refused) throw new Error('Not now'); updates.push(patch) } },
    })
    await ui.type('dark, and call Chief the boss')
    await ui.enter()
    await ui.wait(400)
    await ui.enter()
    assert.equal(ui.phase(), 'plan')
    assert.equal(ui.prefs().appearance.mode, 'dark')
    assert.equal(ui.text('.bt-intent-foot .bt-intent-said span').at(-1), '1 setting changed')
    refused = false
    if (retry) {
      await ui.click('.bt-intent-apply')
      assert.equal(ui.phase(), 'done')
      assert.match(ui.text('.bt-intent-drop').join(), /2 settings changed/)
      await ui.click('.bt-intent-drop button')
      assert.deepEqual(updates, [{ role: 'Boss' }, { role: 'Lead' }])
    } else {
      await ui.click('.bt-intent-said button')
      assert.deepEqual(updates, [])
    }
    assert.equal(ui.phase(), 'done')
    assert.match(ui.text('.bt-intent-drop').join(), /Changed back/)
    assert.equal(ui.prefs().appearance.mode, 'light')
    await ui.close()
  }
})

test('Apply saves the color just picked in a plan, not the one it was proposed with', async () => {
  const ui = await open({ plan: () => ({ items: [{ id: 'accent', value: '#111111' }, { id: 'colors-bg', value: '#101010' }], note: '' }) })
  await ui.type('a dark accent and background')
  await ui.enter()
  await ui.wait(400)
  for (const [selector, value] of [['.bt-swatch-custom input', '#abcdef'], ['.bt-look-well', '#202020']]) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(ui.$(selector), value)
      ui.$(selector).dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  }
  // No time passes: whatever a control still held back would be lost here.
  await ui.click('.bt-intent-apply')
  assert.equal(ui.prefs().accent, '#abcdef')
  assert.equal(ui.prefs().themes[ui.prefs().theme].light.bg, '#202020')
})

test('a plan offers the Main Bot switch only where Undo puts everything back', () => {
  const bot = (id, more = {}) => ({ id, name: id, model: 'deepseek/chat', ...more })
  const bots = [bot('a'), bot('b'), bot('c'), bot('d'), bot('shy', { hidden: true }), bot('own', { private: true })]
  const controls = mains => settingControls({ roster: makeRoster({ bots, byId: Object.fromEntries(bots.map(one => [one.id, one])), mainBotIds: mains, mainBotId: mains[0] }), actions: {} })
  const offered = mains => bots.map(({ id }) => id).filter(id => controls(mains).has(`bot:${id}:main`))
  assert.deepEqual(offered(['a', 'b', 'c']), ['c', 'd'], 'the last one leaves and comes back to its place; a hidden or private Bot does not join')
  assert.deepEqual(offered(['a']), ['b', 'c', 'd'], 'the only Main Bot stays')
})

test('with a page open, Enter on an app keeps its row and Enter on a setting goes to its page', async () => {
  const ui = await open({ roster: makeRoster(withApps), page: 'appearance' })
  await ui.wait(50)
  await ui.type('GitHub')
  await ui.wait(250)
  await ui.enter()
  await ui.wait(50)
  assert.equal(ui.text('.bt-intent-cover .bt-intent-item').length, 1)
  await ui.type('Keyboard shortcuts')
  await ui.wait(250)
  await ui.enter()
  await ui.wait(50)
  assert.equal(ui.$('.bt-intent-cover'), null)
})

test('a click beside the window does not close it while a save is under way', async () => {
  let land
  const ui = await openCompact({ plan: () => ({ items: [{ id: 'bot:chief:role', value: 'Boss' }], note: '' }), more: { updateBot: () => new Promise((_, fail) => { land = () => fail(new Error('Not now')) }) } })
  await ui.type('call Chief the boss')
  await ui.enter()
  await ui.wait(400)
  await ui.enter()
  assert.equal(ui.phase(), 'saving')
  const beside = () => act(async () => {
    const mask = ui.$('.bt-ui-dialog-mask')
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) mask.dispatchEvent(new window.MouseEvent(type, { bubbles: true }))
  })
  await beside()
  assert.equal(ui.closed(), 0)
  await act(async () => land())
  assert.deepEqual(ui.text('.bt-intent-item [role=alert]'), ['Not now'])
  await beside()
  await ui.wait(400)
  assert.equal(ui.closed(), 1)
})

test('a key never reaches the model', async () => {
  const ui = await open({ roster: makeRoster({ secretsAvailable: true }) })
  await ui.type(`use sk-${'a1'.repeat(16)} from now on`)
  await ui.enter()
  assert.deepEqual(ui.asked, [])
  assert.equal(ui.phase(), 'plan')
  assert.match(ui.text('.bt-intent-note')[0], /looks like a key/)
})

test('without a model the input still finds settings by name', async () => {
  const ui = await open({ roster: makeRoster({ models: [] }) })
  await ui.type('font size please')
  await ui.enter()
  assert.deepEqual(ui.asked, [])
  assert.equal(ui.phase(), 'plan')
  assert.ok(ui.text('.bt-intent-item').length > 0)
})

test('a failed request falls back to what the words name, with the reason', async () => {
  const ui = await open({ plan: () => { throw new Error('Out of quota') } })
  await ui.type('font size please')
  await ui.enter()
  assert.deepEqual(ui.text('.bt-intent-note'), ['Out of quota'])
  assert.ok(ui.text('.bt-intent-item').length > 0)
})

test('Escape goes back one step at a time and stops a request under way', async () => {
  let signal
  const ui = await open({ plan: (_, given) => { signal = given; return new Promise(() => {}) } })
  await ui.type('dark')
  await ui.enter()
  await ui.escape()
  assert.equal(signal.aborted, true)
  assert.equal(ui.phase(), 'idle')
  assert.equal(ui.$('.bt-intent-input').value, 'dark', 'the words stay for another try')
  assert.equal(ui.closed(), 0)
  await ui.escape()
  assert.equal(ui.$('.bt-intent-input').value, '', 'then the words go')
  assert.equal(ui.closed(), 0)
  await ui.escape()
  assert.equal(ui.closed(), 1)
})

test('one place to go opens right there; every page is one click away', async () => {
  const plan = ({ settings }) => ({ items: [{ id: settings.find(spec => spec.kind === 'open' && /secrets/i.test(spec.name)).id }], note: '' })
  const ui = await openCompact({ plan })
  await ui.type('where do my tokens live')
  await ui.enter()
  assert.equal(ui.$('.bt-settings'), null, 'the pages stay closed')
  assert.ok(ui.$('.bt-live[data-open] .bt-live-page'), 'the page is open in the list')
  await ui.close()
  const all = await openCompact()
  await all.click('.bt-intent-go')
  assert.ok(all.$('.bt-settings'))
  await all.close()
  const direct = await open({ page: 'models' })
  assert.equal(direct.$('.bt-intent').dataset.entry, 'pages', 'a direct route opens on its page')
  assert.ok(direct.$('.bt-settings') && direct.$('.bt-intent-input'), 'under the same input')
  assert.deepEqual([['overview', null], [undefined, undefined], ['guide', null], ['models', null], ['overview', 'x']].map(args => isFrontPage(...args)), [true, true, true, false, false])
})

test('typing over a page covers it with what was found, and Escape gives the page back before it closes', async () => {
  const ui = await open({ page: 'appearance' })
  await ui.type('show thinking')
  await ui.wait(220)
  assert.ok(ui.$('.bt-intent-cover .bt-intent-item'))
  assert.ok(ui.$('.bt-settings-main'), 'the page stays underneath')
  await ui.escape()
  assert.equal(ui.$('.bt-intent-cover'), null)
  assert.equal(ui.$('.bt-intent-input').value, '')
  assert.equal(ui.closed(), 0)
  await ui.escape()
  assert.equal(ui.closed(), 1)
})

test('themes are picked by how they look, right in the list', async () => {
  const ui = await open()
  await ui.type('theme')
  await ui.wait(220)
  assert.ok(ui.text('.bt-intent-item .bt-look-theme').length > 1)
  await ui.click('.bt-intent-item .bt-look-theme:not([data-on])')
  assert.equal(typeof ui.saved[0]?.theme, 'string')
})

test('a proxy address shows that it also switches the proxy to it, and Undo takes both back', async (t) => {
  let proxy = { mode: 'system', url: 'http://old.test:8080', bypass: 'localhost' }
  globalThis.dsBotApp = { dataLocation: async () => ({ path: '/data' }), proxy: { get: async () => ({ ...proxy }), set: async (next) => { proxy = { ...next }; return next } } }
  t.after(() => { delete globalThis.dsBotApp })
  const ui = await open({ page: 'general', plan: () => ({ items: [{ id: 'network-proxy-address', value: 'http://new.test:7890' }], note: '' }) })
  const pageMode = () => ui.$('.bt-set-network [aria-pressed=true]')?.textContent
  assert.equal(pageMode(), 'System')
  await ui.type('use new.test:7890')
  await ui.enter()
  assert.equal(ui.text('.bt-intent-item').length, 2)
  assert.match(ui.text('.bt-intent-apply')[0], /2/)
  // Changed somewhere else meanwhile: neither saving nor undoing takes it back.
  proxy.bypass = 'localhost, .lan'
  await ui.wait(400)
  await ui.enter()
  assert.deepEqual(proxy, { mode: 'custom', url: 'http://new.test:7890', bypass: 'localhost, .lan' })
  await ui.wait(20)
  assert.equal(pageMode(), 'Custom', 'the page below reads the saved value')
  await ui.click('.bt-intent-said button')
  assert.deepEqual(proxy, { mode: 'system', url: 'http://old.test:8080', bypass: 'localhost, .lan' })
})

test('the Enter that asked cannot agree, however slow the plan is to draw', async () => {
  const now = Date.now
  const ui = await open({ plan: () => { Date.now = () => now() + 5_000; return DARK_16() } })
  try {
    await ui.type('dark, bigger text')
    await ui.enter()
    assert.equal(ui.phase(), 'plan')
    await ui.enter()
    assert.deepEqual(ui.saved, [])
  } finally { Date.now = now }
})

test('a row whose setting is gone leaves the list, not the window', async () => {
  const ui = await open({ roster: makeRoster({ prefs: { layout: 'flat', appearance: {} } }), plan: () => ({ items: [{ id: 'layout' }, { id: 'text-width' }], note: '' }) })
  await ui.type('message layout and its width')
  await ui.enter()
  assert.equal(ui.text('.bt-intent-item').length, 2)
  await ui.click('.bt-intent-item button:not([aria-pressed=true])')
  assert.equal(ui.prefs().layout, 'bubble')
  assert.equal(ui.text('.bt-intent-item').length, 1)
})

test('a letter typed anywhere goes to the input, but not from a field, an open menu or a shortcut', async () => {
  const ui = await openCompact()
  await ui.click('.bt-intent-go')
  const input = ui.$('.bt-intent-input')
  assert.ok(window.document.activeElement === input, 'the button that opened the pages hands the keyboard back')
  const key = (target, init) => act(async () => { target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true, ...init })) })
  const away = () => act(async () => { input.blur() })
  await away()
  await key(window.document.body)
  assert.ok(window.document.activeElement === input)
  for (const init of [{ metaKey: true }, { ctrlKey: true }, { key: ' ' }, { key: 'Tab' }]) {
    await away()
    await key(window.document.body, init)
    assert.notEqual(window.document.activeElement, input, JSON.stringify(init))
  }
  const item = ui.$('.bt-settings-item')
  item.setAttribute('aria-haspopup', 'menu')
  item.setAttribute('aria-expanded', 'true')
  await key(item)
  assert.notEqual(window.document.activeElement, input, 'an open menu keeps its own letters')
})

test('the search shortcut brings the input back while the last change is still shown', async () => {
  const ui = await openCompact({ plan: () => ({ items: [{ id: 'accent', value: '#111111' }], note: '' }) })
  await ui.type('a dark accent')
  await ui.enter()
  await ui.wait(400)
  await ui.click('.bt-intent-apply')
  await ui.wait(50)
  assert.equal(ui.$('.bt-intent-input'), null, 'what was changed stands in its place')
  // Either key: which one counts follows the system the test runs on.
  for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
    await act(async () => { window.document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', code: 'KeyK', bubbles: true, cancelable: true, ...init })) })
  }
  assert.ok(ui.$('.bt-intent-input'))
  assert.ok(window.document.activeElement === ui.$('.bt-intent-input'))
})

test('the arrows walk from the input down the rows and back', async () => {
  const ui = await open({ page: 'appearance' })
  const key = name => act(async () => { window.document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })
  ui.$('.bt-intent-input').focus()
  await ui.type('providers')
  await ui.wait(220)
  await key('ArrowDown')
  assert.ok(window.document.activeElement.closest('.bt-intent-item'))
  await key('ArrowUp')
  assert.ok(window.document.activeElement === ui.$('.bt-intent-input'))
})

test('a theme color changes a copy of a built-in theme, and the old color back drops the copy', async () => {
  const saved = []
  const actions = { setPrefs: async (patch) => { saved.push(patch) } }
  const control = settingControls({ roster: makeRoster({ prefs: {} }), actions }).get('colors-sidebar')
  await saveChanges([{ control, value: '#112233' }])
  const copy = saved[0].theme
  assert.match(copy, /^my-/)
  assert.equal(saved[0].themes[copy].light.sidebar, '#112233')
  await saveChanges([{ control, value: control.value }])
  assert.deepEqual(saved[1], { theme: 'deepseek', themes: { [copy]: null } })
})

test('an undo of a theme color that was refused can be tried again and leaves no second copy', async () => {
  const saved = []
  let refuse = false
  const actions = { setPrefs: async (patch) => { if (refuse) throw new Error('offline'); saved.push(patch) } }
  const control = settingControls({ roster: makeRoster({ prefs: {} }), actions }).get('colors-bg')
  await saveChanges([{ control, value: '#101010' }])
  const copy = saved[0].theme
  refuse = true
  const back = [{ control, value: control.value }]
  assert.equal((await saveChanges(back)).failed.length, 1)
  refuse = false
  await saveChanges(back)
  assert.deepEqual(saved[1], { theme: 'deepseek', themes: { [copy]: null } })
  // A save that never landed left no copy to drop.
  refuse = true
  const fresh = settingControls({ roster: makeRoster({ prefs: {} }), actions }).get('colors-bg')
  await saveChanges([{ control: fresh, value: '#101010' }])
  refuse = false
  await saveChanges([{ control: fresh, value: '#202020' }])
  assert.equal(Object.keys(saved[2].themes).length, 1)
})

test('colors asked for together with a theme or a mode land there, in one save, and Undo restores both', async () => {
  const { light, dark: night } = settingControls({ roster: makeRoster(), actions: {} }).get('theme-picker').themes.deepseek
  const own = { label: 'Mine', light, dark: night }
  const run = async (prefs, values) => {
    const saved = []
    const controls = settingControls({ roster: makeRoster({ prefs }), actions: { setPrefs: async (patch) => { saved.push(patch) } } })
    const changes = Object.entries(values).map(([id, value]) => ({ control: controls.get(id), value }))
    await saveChanges(changes)
    await saveChanges(changes.map(({ control }) => ({ control, value: control.value })))
    return saved
  }
  const dark = await run({ theme: 'my-first', themes: { 'my-first': own }, appearance: { mode: 'light' } }, { 'color-mode': 'dark', 'colors-bg': '#0d1117' })
  assert.equal(dark.length, 2, 'one save and one undo')
  assert.equal(dark[0].appearance.mode, 'dark')
  assert.equal(dark[0].themes['my-first'].dark.bg, '#0d1117')
  assert.deepEqual(dark[0].themes['my-first'].light, light, 'the light colors stay')
  assert.equal(dark[1].appearance.mode, 'light')
  assert.deepEqual(dark[1].themes['my-first'].dark, night)
  const moved = await run({ theme: 'my-first', themes: { 'my-first': own }, appearance: { mode: 'light' } }, { 'theme-picker': 'deepseek', 'colors-bg': '#101010' })
  assert.match(moved[0].theme, /^my-(?!first$)/, 'a copy of the theme that was asked for')
  assert.equal(moved[0].themes['my-first'], undefined, 'the theme left behind is not touched')
  assert.deepEqual(moved[1], { theme: 'my-first', themes: { [moved[0].theme]: null } })
})

test('Settings Intent carries accent preset identities through specs and labels', () => {
  const roster = makeRoster({ prefs: { theme: 'deepseek', accent: 'charcoal' } })
  const catalog = intentCatalog({ roster, actions: {} })
  const control = catalog.controls.get('accent')
  assert.ok(control.presets.includes('charcoal'))
  assert.equal(valueText(control, 'charcoal'), 'Charcoal')
  assert.equal(valueText(control, 'graphite'), 'Graphite')
  assert.equal(valueText(control, '#202225'), '#202225', 'a custom color still shows its hex')
  assert.deepEqual(planRows([{ id: 'accent', value: 'graphite' }], catalog), [{ id: 'accent', proposed: 'graphite' }])
  assert.deepEqual(planRows([{ id: 'accent', value: 'not-a-preset' }], catalog), [{ id: 'accent' }])
  // A team that saved a preset's old color has that preset, so asking for it changes nothing.
  const old = intentCatalog({ roster: makeRoster({ prefs: { theme: 'deepseek', accent: '#4D6BFE' } }), actions: {} })
  assert.equal(old.controls.get('accent').value, 'deepseek')
  assert.deepEqual(planRows([{ id: 'accent', value: 'deepseek' }], old), [{ id: 'accent' }])
  const spec = intentSpecs(catalog).find(item => item.id === 'accent')
  assert.deepEqual(spec.presets, control.presets)
  assert.equal(spec.value, 'charcoal')
  const contract = cleanSpecs([spec]).get('accent')
  assert.deepEqual(contract.presets, control.presets)
  assert.deepEqual(acceptValue(contract, 'graphite'), { value: 'graphite' })
  assert.deepEqual(acceptValue(contract, '#AABBCC'), { value: '#aabbcc' })
  assert.equal(acceptValue(contract, 'not-a-preset'), undefined)
  assert.equal(acceptValue({ kind: 'color' }, 'graphite'), undefined, 'a color without presets only accepts hex')
})

test('a color asked for with another mode counts even when the mode on screen has it already', () => {
  const catalog = intentCatalog({ roster: makeRoster(), actions: {} })
  const { value } = catalog.controls.get('colors-bg')
  const ids = items => proposedChanges(planRows(items, catalog), catalog).map(({ control }) => control.id)
  assert.deepEqual(ids([{ id: 'color-mode', value: 'dark' }, { id: 'colors-bg', value }]), ['color-mode', 'colors-bg'])
  assert.deepEqual(ids([{ id: 'colors-bg', value }]), [], 'on its own it changes nothing')
  assert.deepEqual(ids([{ id: 'color-mode', value: 'light' }, { id: 'colors-bg', value }]), [], 'the mode stays too')
})

test('a label or a group name can be emptied by asking, and an empty one is not changed again', () => {
  const room = { id: 'r1', name: 'Launch', named: true, members: ['chief'], admin: 'chief' }
  const row = (roster, id, value) => planRows([{ id, value }], intentCatalog({ roster, actions: {} }))
  for (const empty of [null, '', '  ']) {
    assert.deepEqual(row(makeRoster(), 'bot:chief:role', empty), [{ id: 'bot:chief:role', proposed: null }])
    assert.deepEqual(row(makeRoster({ rooms: [room], roomsById: { r1: room } }), 'room:r1:name', empty), [{ id: 'room:r1:name', proposed: null }])
    const bare = { ...chief, role: '' }
    assert.deepEqual(row(makeRoster({ bots: [bare], byId: { chief: bare } }), 'bot:chief:role', empty), [{ id: 'bot:chief:role' }], 'already empty')
    assert.deepEqual(row(makeRoster(), 'bot:chief:name', empty), [{ id: 'bot:chief:name' }], 'a Bot keeps a name')
  }
})

test('what lives outside the team settings has its control only where it can be saved', () => {
  const roster = makeRoster()
  const ids = device => [...settingControls({ roster, actions: { setOwnAppAutoUpdate() {}, setOwnAppUpdateChannel() {} }, device }).keys()]
  const outside = ['network', 'notifications', 'auto-update', 'update-channel', 'privacy-usage', 'privacy-errors']
  assert.deepEqual(outside.filter(id => ids({}).includes(id)), [])
  const device = { proxy: { value: { mode: 'system', url: '', bypass: '' } }, notify: { on: false }, updates: { autoUpdate: true, channel: 'alpha' }, telemetry: { value: { noticeAccepted: false, usage: true } } }
  assert.deepEqual(outside.filter(id => !ids(device).includes(id)), [])
  assert.equal(ids({ telemetry: { value: { envDisabled: true } } }).includes('privacy-usage'), false)
})

test('turning one kind of report on before the notice was answered leaves the other off', async () => {
  const sent = []
  const telemetry = { value: { noticeAccepted: false, usage: true, errors: true }, save: async (patch) => { sent.push(patch) } }
  const control = settingControls({ roster: makeRoster(), actions: {}, device: { telemetry } }).get('privacy-errors')
  assert.equal(control.value, false, 'nothing is sent before the answer, so nothing reads as on')
  await saveChanges([{ control, value: true }])
  assert.deepEqual(sent, [{ usage: false, errors: true, noticeAccepted: true }])
})

test('values name their setting too: a mode, a theme, several at once', () => {
  const context = { roster: makeRoster(), actions: {}, extra: [], hasSurface: true, pageAvailable: () => true }
  const ids = text => previewRows(text, context, intentCatalog(context)).map(row => row.id)
  assert.equal(ids('dark')[0], 'color-mode')
  assert.ok(ids('compact').includes('density'))
  assert.equal(ids('moonlight')[0], 'theme-picker')
  assert.deepEqual(planRows([{ id: 'nothing-like-it', value: 1 }], intentCatalog(context)), [])
})

test('a read-only window shows the plan but saves nothing', async () => {
  const ui = await open({ plan: DARK_16, roster: makeRoster({ readOnly: true }) })
  await ui.type('dark')
  await ui.enter()
  await ui.wait(400)
  await ui.enter()
  assert.deepEqual(ui.saved, [])
  assert.equal(ui.$('.bt-intent-apply').disabled, true)
})

test('the model reads every setting once, with its value, but never a password in one', () => {
  const proxy = { value: { mode: 'custom', url: 'http://me:hunter2secret@proxy.test:8080', bypass: '' }, save() {} }
  const context = { roster: makeRoster(), actions: {}, extra: [], hasSurface: true, pageAvailable: () => true, device: { proxy } }
  const specs = intentSpecs(intentCatalog(context))
  assert.equal(new Set(specs.map(spec => spec.id)).size, specs.length)
  assert.equal(specs.find(spec => spec.id === 'font-size').value, 14)
  assert.equal('value' in specs.find(spec => spec.id === 'network-proxy-address'), false)
  assert.doesNotMatch(JSON.stringify(specs), /hunter2/)
  assert.ok(specs.some(spec => spec.kind === 'open'))
})

test('every clause of a long sentence gets its own row', () => {
  const context = { roster: makeRoster(), actions: {}, extra: [], hasSurface: true, pageAvailable: () => true }
  const ids = previewRows('font size, show thinking', context, intentCatalog(context)).map(row => row.id)
  assert.deepEqual(ids, ['font-size', 'show-thinking'])
})

const withApps = {
  connectors: { connectors: [{ id: 'github', name: 'GitHub', state: 'off' }, { id: 'slack', name: 'Slack', state: 'off' }], mail: { accounts: [] } },
  im: { platforms: ['slack', 'telegram'], connections: [] },
}
const found = (text, roster = makeRoster(withApps)) => {
  const context = { roster, actions: { providers: async () => {} }, extra: [], hasSurface: true, pageAvailable: () => true }
  return previewRows(text, context, intentCatalog(context)).map(row => row.id)
}

test('a name in full brings what has it and nothing else', () => {
  assert.deepEqual(found('GitHub'), ['go:app:github'])
  assert.deepEqual(found('slack'), ['go:app:slack', 'go:im:slack'])
  assert.deepEqual(found('font size'), ['font-size'])
  assert.deepEqual(found('Chief'), ['go:bot:chief'])
})

test('the figure in a wish is a value, not a word to look for', () => {
  assert.deepEqual(found('font size 16'), ['font-size'])
  assert.deepEqual(found('font size 16, line height 1.8'), ['font-size', 'line-height'])
  assert.deepEqual(found('turn off show thinking'), ['show-thinking'])
})

test('rows of one page share one live copy of it; a thing and a page stand alone', () => {
  const places = new Map([
    ['a', { id: 'a', settingId: 'a', page: 'api' }], ['b', { id: 'b', settingId: 'b', page: 'api' }],
    ['t', { id: 't', only: 'github', page: 'connectors' }], ['p', { id: 'p', page: 'secrets', isPage: true }],
  ])
  const blocks = liveBlocks([{ id: 'a' }, { id: 'c' }, { id: 't' }, { id: 'b' }, { id: 'p' }, { id: 'gone' }], { controls: new Map([['c', {}]]), places })
  assert.deepEqual(blocks.map(({ kind, hits }) => [kind, hits?.map(hit => hit.id)]), [['settings', ['a', 'b']], ['control', undefined], ['thing', undefined], ['page', undefined]])
})

test('an app is connected from its own row, with no page around it', async () => {
  const ui = await openCompact({ roster: makeRoster(withApps) })
  await ui.type('github')
  await ui.wait(220)
  assert.equal(ui.text('.bt-intent-item').length, 1)
  assert.equal(ui.$('.bt-settings-main'), null)
  assert.ok([...window.document.querySelectorAll('.bt-live button')].some(button => button.textContent === 'Connect'))
  assert.equal(ui.$('.bt-app-bar'), null, 'the rest of the Connectors page stays away')
})

test('Enter on the name of anything keeps on screen what typing it brought up', async () => {
  for (const name of ['Chief', 'GitHub', 'Slack', 'Telegram', 'Usage', 'Keyboard shortcuts', 'Extensions', 'Font size']) {
    const ui = await openCompact({ roster: makeRoster(withApps) })
    const shown = () => ui.text('.bt-intent-found .bt-intent-item').length
    await ui.type(name)
    await ui.wait(250)
    const typed = shown()
    assert.ok(typed > 0, `${name}: typing brings it up`)
    await ui.enter()
    await ui.wait(50)
    assert.equal(ui.asked.length, 0, `${name}: nothing to ask a model`)
    assert.equal(ui.phase(), 'preview', name)
    assert.equal(shown(), typed, `${name}: Enter keeps it`)
    await ui.close()
  }
})

test('an empty answer leaves what the words found by themselves', async () => {
  const ui = await open()
  await ui.type('bigger font size')
  await ui.enter()
  await ui.wait(50)
  assert.equal(ui.asked.length, 1)
  assert.ok(ui.text('.bt-intent-found .bt-intent-item').length > 0)
  assert.equal(ui.$('.bt-intent-note'), null)
})

test('a plugin comes up when its list arrives after the words', async () => {
  let arrive
  const list = new Promise((done) => { arrive = done })
  const ui = await open({ more: { pluginsList: () => list } })
  await ui.type('Zorblax')
  await ui.wait(250)
  assert.equal(ui.text('.bt-intent-found .bt-intent-item').length, 0)
  await act(async () => { arrive({ plugins: [{ id: 'zorblax', name: 'Zorblax', state: 'on', enabled: true, installed: true }] }) })
  await ui.wait(300)
  assert.equal(ui.text('.bt-intent-found .bt-intent-item').length, 1)
})

test('a page opens in the list and its links stay there', async () => {
  const ui = await openCompact()
  await ui.type('bots')
  await ui.wait(220)
  assert.equal(ui.$('.bt-live-page').dataset.page, 'bots')
  await act(async () => { [...window.document.querySelectorAll('.bt-live-page button')].find(button => button.textContent.startsWith('New Bot')).click() })
  assert.ok(ui.$('.bt-live .bt-create-card'), 'the form for a new Bot opens where the list was')
  assert.equal(ui.$('.bt-settings-main'), null)
  await ui.click('.bt-live-back')
  assert.equal(ui.$('.bt-live .bt-create-card'), null)
  await ui.click('.bt-live-head')
  assert.equal(ui.$('.bt-live-page'), null, 'the same row folds it away')
})

test('one refused batch leaves the others saved', async () => {
  const control = (id, key, save) => ({ id, part: value => ({ [id]: value }), batch: { key, save } })
  const seen = []
  const good = async (parts) => { seen.push(parts) }
  const { saved, failed } = await saveChanges([
    { control: control('a', 'prefs', good), value: 1 }, { control: control('c', 'bot', async () => { throw new Error('no') }), value: 3 }, { control: control('b', 'prefs', good), value: 2 },
  ])
  assert.deepEqual(seen, [[{ a: 1 }, { b: 2 }]])
  assert.deepEqual([saved.map(({ control: { id } }) => id), failed.map(({ control: { id }, message }) => [id, message])], [['a', 'b'], [['c', 'no']]])
})

test('the rim map bends only the edge, toward the middle', () => {
  const { width, height, data } = drawRimMap(200, 80, 30)
  const at = (x, y) => Array.from(data.subarray((y * width + x) * 4, (y * width + x) * 4 + 2))
  assert.deepEqual([width, height], [100, 40])
  assert.deepEqual(at(50, 20), [128, 128])
  assert.ok(at(0, 20)[0] > 128 && at(99, 20)[0] < 128)
  assert.ok(at(50, 0)[1] > 128 && at(50, 39)[1] < 128)
})

test('private Bots stay out of remote intentSpecs while remaining searchable locally', async () => {
  const vaultBot = { id: 'vault', name: 'VaultKeeper', role: 'Private Taxes', model: 'deepseek/pro', private: true }
  const roster = makeRoster({
    bots: [chief, vaultBot],
    byId: { chief, vault: vaultBot },
  })
  const context = { roster, actions: {}, extra: [], hasSurface: true, pageAvailable: () => true }
  const catalog = intentCatalog(context)
  const specs = intentSpecs(catalog)
  const serialized = JSON.stringify(specs)

  // Public Bot stays in remote specs; Private Bot controls and place are omitted completely.
  assert.ok(specs.some(spec => spec.id === 'bot:chief:name'))
  assert.ok(specs.some(spec => spec.id === 'go:bot:chief'))
  assert.equal(specs.some(spec => spec.id.startsWith('bot:vault:') || spec.id === 'go:bot:vault'), false)
  assert.doesNotMatch(serialized, /VaultKeeper|Private Taxes|vault/)

  // Local instant search (searchHits, previewRows, namedRows) still finds the Private Bot locally.
  assert.ok(searchHits('VaultKeeper', context).some(hit => hit.id === 'bot:vault'))
  assert.ok(previewRows('VaultKeeper', context, catalog).some(row => row.id === 'go:bot:vault'))

  // Sending a natural-language request to the remote model omits all Private Bot metadata.
  const ui = await open({ roster, plan: DARK_16 })
  await ui.type('dark mode please')
  await ui.enter()
  assert.equal(ui.asked.length, 1)
  assert.doesNotMatch(JSON.stringify(ui.asked[0].settings), /VaultKeeper|Private Taxes|bot:vault/)
})

test('typing in search during SettingsTour dismisses the tour so results are never trapped under inert', async (t) => {
  window.localStorage.removeItem(TOUR_SEEN_KEY)
  t.after(() => window.localStorage.setItem(TOUR_SEEN_KEY, '1'))
  const ui = await open({ page: 'general', plan: DARK_16 })
  assert.ok(ui.$('.bt-tour-layer'), 'tour auto-starts on first open of General')

  await ui.type('show thinking')
  await ui.wait(220)
  assert.ok(ui.$('.bt-intent-cover'), 'search cover appears')
  assert.equal(ui.$('.bt-tour-layer'), null, 'tour dismisses as soon as search results cover the page')
  assert.equal(ui.$('.bt-intent-cover').hasAttribute('inert'), false)
  assert.equal(ui.$('.bt-intent-cover').closest('[inert]'), null)
  assert.equal(window.localStorage.getItem(TOUR_SEEN_KEY), '1')

  // Results and controls inside `.bt-intent-cover` work immediately.
  await ui.click('.bt-intent-cover .bt-intent-item [role=switch]')
  assert.deepEqual(ui.saved, [{ thinking: true }])
  await ui.close()

  // Mounting SettingsPages when `covered` is already true skips auto-starting the tour.
  window.localStorage.removeItem(TOUR_SEEN_KEY)
  const host = window.document.createElement('div')
  window.document.body.append(host)
  const root = createRoot(host)
  cleanups.push(async () => { await act(async () => root.unmount()); host.remove() })
  await act(async () => root.render(React.createElement(SettingsPages, {
    page: 'general', id: null, roster: makeRoster(), actions: { openSettings() {}, closeSettings() {}, folders: async () => ({ team: '/work' }) },
    covered: true, frameRef: { current: null },
  })))
  assert.equal(window.document.querySelector('.bt-tour-layer'), null)
  assert.equal(window.localStorage.getItem(TOUR_SEEN_KEY), null)
})

test('appended add-provider stays collapsed under single-result searches when needsModel is true', async () => {
  const noModelsRoster = makeRoster({ models: [] })
  const providersAction = async () => ({ available: true, providers: [], revision: 1 })

  // Floating mode (`paged === false`): single-result search keeps add-provider collapsed.
  const floating = await openCompact({ roster: noModelsRoster, more: { providers: providersAction } })
  await floating.type('font size')
  await floating.wait(220)
  const floatingFolds = [...window.document.querySelectorAll('.bt-intent-found .bt-live')]
  assert.equal(floatingFolds.length, 1)
  assert.equal(floatingFolds[0].hasAttribute('data-open'), false, 'appended add-provider stays collapsed by default')
  assert.equal(floating.$('.bt-intent-found .bt-live-page'), null)
  // Clicking the row still opens it on demand.
  await floating.click('.bt-intent-found .bt-live-head')
  assert.ok(floating.$('.bt-intent-found .bt-live[data-open] .bt-live-page'))
  await floating.close()

  // Paged mode (`paged === true`): single local search hit keeps add-provider collapsed too.
  const paged = await open({ page: 'general', roster: noModelsRoster, more: { providers: providersAction } })
  await paged.type('font size')
  await paged.wait(220)
  const pagedFolds = [...window.document.querySelectorAll('.bt-intent-cover .bt-live')]
  assert.equal(pagedFolds.length, 1)
  assert.equal(pagedFolds[0].hasAttribute('data-open'), false, 'paged single-result search does not force-expand add-provider')
  await paged.close()

  // Explicitly searching "add provider" still opens it directly.
  const explicit = await openCompact({ roster: noModelsRoster, more: { providers: providersAction } })
  await explicit.type('add provider')
  await explicit.wait(220)
  assert.ok(explicit.$('.bt-intent-found .bt-live[data-open] .bt-live-page'))
})

test('settingsRoutePage passes a truthy diagnosticsToken when diagnostics opens without one from the floating window', () => {
  const slotCalls = []
  const dsh = {
    ownWindow: true,
    sections: [{ id: 'engine-diagnostics', label: 'Engine diagnostics' }],
    items: [],
    renderSlot: (name, props, opts) => { slotCalls.push({ name, props, opts }); return null },
  }
  const actions = { openSettings() {}, closeSettings() {} }
  const roster = makeRoster()

  const diagRoute = settingsRoute({ page: 'plugins', id: 'diagnostics:shell', roster, actions, dsh })
  assert.equal(diagRoute.diagnostics, 'shell')
  settingsRoutePage(diagRoute, { roster, actions, run: p => p, dsh, close() {}, jump: 2 })
  const call = slotCalls.find(entry => entry.opts?.only === 'engine-diagnostics')
  assert.equal(call.props.subTarget, 'shell')
  assert.equal(call.props.openToken, 2)

  slotCalls.length = 0
  settingsRoutePage(diagRoute, { roster, actions, run: p => p, dsh, close() {} })
  assert.equal(slotCalls.find(entry => entry.opts?.only === 'engine-diagnostics').props.openToken, 1)

  slotCalls.length = 0
  const plainPlugins = settingsRoute({ page: 'plugins', id: null, roster, actions, dsh })
  assert.equal(plainPlugins.diagnostics, null)
  settingsRoutePage(plainPlugins, { roster, actions, run: p => p, dsh, close() {}, jump: 2 })
  assert.equal(slotCalls.find(entry => entry.opts?.only === 'engine-diagnostics').props.openToken, 0)
})

test('full settings keeps a fixed console height across pages and never uses SVG refraction', async () => {
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
  try {
    const ui = await open({ page: 'appearance' })
    const pane = ui.$('.bt-liquid')
    const sheet = ui.$('.bt-intent-sheet.bt-settings')
    assert.ok(pane.hasAttribute('data-plain'), 'full settings uses a plain solid surface without backdrop blur')
    assert.equal(ui.$('.bt-liquid-defs'), null, 'no SVG displacement filter overhead')
    assert.equal(ui.$('.bt-intent-aura'), null, 'no hidden blurred aura layer in full settings mode')
    const initialHeight = sheet.style.height
    assert.equal(initialHeight, '820px')
    assert.equal(pane.style.width, '1100px')
    assert.equal(pane.style.height, '820px')
    assert.equal(pane.style.top, '40px')
    // Switching across multiple sidebar pages never changes the console frame or LiquidSurface geometry.
    for (const label of ['General', 'Models', 'Appearance']) {
      const btn = [...window.document.querySelectorAll('.bt-settings-rail button')].find(b => b.textContent.includes(label))
      assert.ok(btn, `rail button for ${label} exists`)
      await act(async () => { btn.click() })
      assert.equal(sheet.style.height, initialHeight, `sheet height stays fixed at ${initialHeight} on ${label}`)
      assert.equal(pane.style.width, '1100px', `pane width stays fixed on ${label}`)
      assert.equal(pane.style.height, '820px', `pane height stays fixed on ${label}`)
      assert.equal(pane.style.top, '40px', `pane top stays fixed on ${label}`)
    }
    // Typing and clearing in full settings never changes the console frame or pane geometry.
    await ui.type('show thinking')
    await ui.wait(220)
    assert.equal(sheet.style.height, initialHeight)
    assert.equal(pane.style.width, '1100px')
    assert.equal(pane.style.height, '820px')
    assert.equal(pane.style.top, '40px')
    await ui.escape()
    assert.equal(sheet.style.height, initialHeight)
    assert.equal(pane.style.width, '1100px')
    assert.equal(pane.style.height, '820px')
    assert.equal(pane.style.top, '40px')
    // Resizing the viewport updates both LiquidSurface geometry and sheet height to match pagesBox().
    await act(async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 })
      window.dispatchEvent(new window.Event('resize'))
    })
    assert.equal(pane.style.width, '952px')
    assert.equal(pane.style.height, '636px')
    assert.equal(pane.style.top, '32px')
    assert.equal(sheet.style.height, '636px')
    // Short desktop viewport clamps height to 120px and keeps top offset non-negative.
    await act(async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 150 })
      window.dispatchEvent(new window.Event('resize'))
    })
    assert.equal(pane.style.width, '952px')
    assert.equal(pane.style.height, '120px')
    assert.equal(pane.style.top, '15px')
    assert.equal(sheet.style.height, '120px')
    // Phone-width viewport fills the viewport cleanly from top 0.
    await act(async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
      window.dispatchEvent(new window.Event('resize'))
    })
    assert.equal(pane.style.width, '390px')
    assert.equal(pane.style.height, '844px')
    assert.equal(pane.style.top, '0px')
    assert.equal(sheet.style.height, '844px')
    // Restore desktop viewport for subsequent reopen check.
    await act(async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
      window.dispatchEvent(new window.Event('resize'))
    })
    // Stylesheet is installed once in document.head synchronously before child layout effects
    // measure DOM, carries ds-bot ownership, stays after lazy page sheets and before
    // user-stylesheet, refreshes on upgrade, and cleans up via disposeManagedStyles.
    const managedByTag = tag => [...window.document.head.querySelectorAll('style[data-plugin="ds-bot"]')]
      .filter(el => el.dataset.dshBot === tag)
    assert.equal(managedByTag('settings-intent').length, 1)
    assert.equal(managedByTag('liquid-property').length, 1)

    const userSheet = installLastStyles('user-stylesheet')
    const lazySheet = installStyles('.bt-lazy-test{color:red}', 'lazy-test')
    try {
      const nodes = [...window.document.head.querySelectorAll('style[data-plugin="ds-bot"]')]
      const lazyIdx = nodes.indexOf(lazySheet)
      const intentIdx = nodes.indexOf(managedByTag('settings-intent')[0])
      const userIdx = nodes.indexOf(userSheet)
      assert.ok(lazyIdx >= 0 && intentIdx > lazyIdx, 'settings-intent stays after lazy page stylesheets')
      assert.ok(userIdx > intentIdx, 'user-stylesheet stays last after settings-intent')

      ensureManagedStyle('.bt-upgraded{opacity:1}', 'settings-intent', { afterLazy: true })
      assert.match(managedByTag('settings-intent')[0].textContent, /\.bt-upgraded/)
    } finally {
      lazySheet.remove()
      userSheet.remove()
    }

    disposeManagedStyles(window.document)
    assert.equal(managedByTag('settings-intent').length, 0)
    assert.equal(managedByTag('liquid-property').length, 0)
    let stylePresentBeforeLiquidLayout = false
    const origHasAttribute = window.Element.prototype.hasAttribute
    window.Element.prototype.hasAttribute = function (name) {
      if (name === 'data-moving' && this.classList?.contains('bt-liquid') && !stylePresentBeforeLiquidLayout) {
        stylePresentBeforeLiquidLayout = managedByTag('settings-intent').length === 1 && managedByTag('liquid-property').length === 1
      }
      return origHasAttribute.call(this, name)
    }
    try {
      const reopened = await open({ page: 'appearance' })
      assert.equal(stylePresentBeforeLiquidLayout, true, 'stylesheet must be connected before LiquidSurface useLayoutEffect paints .bt-liquid')
      assert.equal(managedByTag('settings-intent').length, 1)
      assert.equal(managedByTag('liquid-property').length, 1)
      await reopened.close()
    } finally {
      window.Element.prototype.hasAttribute = origHasAttribute
    }
  } finally {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
  }
})

test('full Settings loads proxy/telemetry on mount so slow IPC still refreshes preview and clearing input avoids extra fetches', async (t) => {
  let getCalls = 0
  const resolvers = []
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data' }),
    proxy: {
      get: () => {
        getCalls += 1
        return new Promise((resolve) => { resolvers.push(() => resolve({ mode: 'system', url: '', bypass: '' })) })
      },
      set: async next => next,
    },
  }
  t.after(() => { delete globalThis.dsBotApp })
  // Appearance page does not mount NetworkSection, isolating SettingsIntent's own useDevice reads.
  const ui = await open({ page: 'appearance' })
  assert.equal(getCalls, 1)
  await ui.type('proxy')
  await ui.wait(200)
  // Resolve after PREVIEW_DELAY (140ms): preview must refresh with the real control.
  await act(async () => { for (const done of resolvers.splice(0)) done() })
  await ui.wait(200)
  assert.ok(ui.$('.bt-intent-cover .bt-intent-item .bt-seg'), 'late-resolving proxy refreshes preview rows')
  const callsAfterTyping = getCalls
  // Clearing input must not re-fetch proxy.
  await ui.escape()
  await ui.wait(50)
  assert.equal(getCalls, callsAfterTyping)
})

test('intentCatalog builds a reusable searchIndex shared by previewRows', () => {
  const context = { roster: makeRoster(withApps), actions: { providers: async () => {} }, extra: [], hasSurface: true, pageAvailable: () => true }
  const catalog = intentCatalog(context)
  assert.ok(Array.isArray(catalog.searchIndex?.settings) && catalog.searchIndex.settings.length > 0)
  assert.ok(Array.isArray(catalog.searchIndex?.entities) && catalog.searchIndex.entities.length > 0)
  assert.ok(Array.isArray(catalog.namedEntries) && catalog.namedEntries.length > 0)
  const ids = previewRows('font size 16, github', context, catalog).map(row => row.id)
  assert.deepEqual(ids, ['font-size', 'go:app:github'])
})

test('fast paste + Enter waits briefly for pending proxy and plugins before planning', async (t) => {
  let resolveProxy
  let resolvePlugins
  let receivedSpecs = null
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data' }),
    proxy: {
      get: () => new Promise((resolve) => { resolveProxy = () => resolve({ mode: 'system', url: '', bypass: '' }) }),
      set: async next => next,
    },
  }
  t.after(() => { delete globalThis.dsBotApp })
  const ui = await open({
    page: 'appearance',
    more: {
      pluginsList: () => new Promise((resolve) => {
        resolvePlugins = () => resolve({ plugins: [{ id: 'acme-sync', name: 'Acme Sync', state: 'on', enabled: true, installed: true }] })
      }),
    },
    plan: async ({ settings }) => {
      receivedSpecs = settings
      return { items: [{ id: 'network', value: 'custom' }] }
    },
  })
  await ui.type('set proxy to custom')
  await ui.enter()
  // Both proxy and plugins are still in flight; resolve them within DEVICE_SETTLE_MS.
  await act(async () => {
    resolveProxy?.()
    resolvePlugins?.()
  })
  await ui.wait(30)
  assert.ok(Array.isArray(receivedSpecs), 'planSettings ran after device snapshots settled')
  assert.ok(receivedSpecs.some(spec => spec.id === 'network'), 'settled proxy control is included in model specs')
  assert.ok(receivedSpecs.some(spec => spec.id === 'go:plugin:acme-sync'), 'settled plugin entry is included in model specs')
  assert.equal(ui.phase(), 'plan')
})

test('fast paste + Enter uses freshly settled proxy/telemetry over stale rendered snapshots and works under StrictMode', async (t) => {
  let edited = false
  let resolveSecondProxy
  let resolveSecondTelemetry
  let receivedSpecs = null
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data' }),
    proxy: {
      get: () => {
        if (!edited) return Promise.resolve({ mode: 'system', url: '', bypass: '' })
        return new Promise((resolve) => { resolveSecondProxy = () => resolve({ mode: 'direct', url: '', bypass: '' }) })
      },
      set: async next => next,
    },
  }
  t.after(() => { delete globalThis.dsBotApp })

  // Mount inside React.StrictMode so useHeld's mountedRef reset on double-effect is exercised.
  const host = window.document.createElement('div')
  window.document.body.append(host)
  const root = createRoot(host)
  t.after(async () => { await act(async () => root.unmount()); host.remove() })
  const actions = {
    openSettings() {}, closeSettings() {}, setSurface() {}, folders: async () => ({ team: '/work' }),
    telemetryStatus: () => {
      if (!edited) return Promise.resolve({ noticeAccepted: true, usage: true, errors: false })
      return new Promise((resolve) => { resolveSecondTelemetry = () => resolve({ noticeAccepted: true, usage: false, errors: false }) })
    },
    telemetryUpdate: async patch => ({ noticeAccepted: true, usage: false, errors: false, ...patch }),
    planSettings: async ({ settings }) => {
      receivedSpecs = settings
      return { items: [{ id: 'privacy-usage', value: false }] }
    },
    setPrefs: async () => {},
  }
  await act(async () => root.render(React.createElement(React.StrictMode, null,
    React.createElement(SettingsDialog, { page: 'appearance', id: null, roster: makeRoster(), actions }))))
  // Wait for mount reads (initial non-null stale snapshots: proxy=system, usage=true).
  await act(async () => { await new Promise(done => setTimeout(done, 20)) })
  // Simulate user editing underneath (next reads will return direct / usage=false), then fast paste+Enter.
  edited = true
  await act(async () => {
    const input = window.document.querySelector('.bt-intent-input')
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'turn off anonymous usage')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await act(async () => {
    window.document.querySelector('.bt-intent-ask').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await act(async () => {
    resolveSecondProxy?.()
    resolveSecondTelemetry?.()
  })
  await act(async () => { await new Promise(done => setTimeout(done, 30)) })
  assert.ok(Array.isArray(receivedSpecs), 'planSettings ran after StrictMode mount and settle')
  assert.equal(receivedSpecs.find(spec => spec.id === 'network')?.value, 'direct', 'fresh proxy overrides stale non-null snapshot')
  assert.equal(receivedSpecs.find(spec => spec.id === 'privacy-usage')?.value, false, 'fresh telemetry overrides stale non-null snapshot')
  // Because usage is already false in the fresh snapshot, the Apply button must not offer a redundant save.
  assert.equal(window.document.querySelector('.bt-intent-apply'), null)
})

test('editing or pressing Escape during settleDevice aborts ask() and Escape preserves text; transient pluginsList error retries on Enter', async () => {
  let resolvePlugins
  let pluginCalls = 0
  let planCalls = 0
  const ui = await open({
    page: 'appearance',
    more: {
      pluginsList: () => {
        pluginCalls += 1
        if (pluginCalls === 1) return Promise.reject(new Error('transient ipc hiccup'))
        return new Promise((resolve) => {
          resolvePlugins = () => resolve({ plugins: [{ id: 'retry-plug', name: 'Retry Plug', state: 'on', enabled: true, installed: true }] })
        })
      },
    },
    plan: async ({ settings }) => {
      planCalls += 1
      return { items: settings.some(s => s.id === 'go:plugin:retry-plug') ? [{ id: 'go:plugin:retry-plug' }] : [] }
    },
  })
  // First pluginsList fails during typing; pressing Enter kicks a retry that stays pending while settling.
  await ui.type('find retry plug')
  await ui.wait(20)
  assert.equal(pluginCalls, 1)
  await ui.enter()
  assert.equal(pluginCalls, 2, 'Enter retries pluginsList after a transient failure')
  // Pressing Escape while settleDevice is pending cancels without clearing the input.
  await ui.escape()
  assert.equal(ui.$('.bt-intent-input').value, 'find retry plug')
  await act(async () => { resolvePlugins?.() })
  await ui.wait(30)
  assert.equal(planCalls, 0, 'aborted settle never triggers planSettings')

  // Editing text while settleDevice is pending also cancels the stale Enter request.
  let resolveSlowProxy
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data' }),
    proxy: { get: () => new Promise((resolve) => { resolveSlowProxy = () => resolve({ mode: 'system', url: '', bypass: '' }) }), set: async next => next },
  }
  try {
    const ui2 = await open({
      page: 'appearance',
      plan: async () => { planCalls += 1; return { items: [] } },
    })
    await ui2.type('stale query')
    await ui2.enter()
    await ui2.type('edited query')
    await act(async () => { resolveSlowProxy?.() })
    await ui2.wait(30)
    assert.equal(planCalls, 0, 'editing during settle aborts stale ask()')
    assert.equal(ui2.$('.bt-intent-input').value, 'edited query')
  } finally {
    delete globalThis.dsBotApp
  }
})

test('settingsExpanded defaults to full traditional mode and is toggleable to compact mode from General and intent search', async () => {
  // Default (unset): opens directly into full expanded Settings on overview.
  const defaultOpen = await open({ page: 'overview' })
  assert.ok(defaultOpen.$('.bt-settings'), 'full settings pages render by default when settingsExpanded is unset')
  assert.equal(defaultOpen.$('.bt-intent').dataset.entry, 'pages')
  assert.ok(defaultOpen.$('.bt-intent').hasAttribute('data-pages'))
  await defaultOpen.close()

  // Legacy saved settingsExpanded: true keeps opening directly into full expanded Settings.
  const explicitExpanded = await open({
    page: 'overview',
    roster: makeRoster({ prefs: { appearance: { mode: 'light', fontSize: 14 }, settingsExpanded: true } }),
  })
  assert.ok(explicitExpanded.$('.bt-settings'), 'full settings pages render when settingsExpanded is true')
  assert.equal(explicitExpanded.$('.bt-intent').dataset.entry, 'pages')
  await explicitExpanded.close()

  // With settingsExpanded: false, overview opens the compact input bar.
  const compact = await openCompact({ page: 'overview' })
  assert.equal(compact.$('.bt-settings'), null)
  assert.equal(compact.$('.bt-intent').dataset.entry, 'input')
  await compact.close()

  // Toggle from General -> Basics starts ON and saves settingsExpanded without collapsing the open window.
  const gen = await open({ page: 'general' })
  const toggle = gen.$('[data-setting="settings-expanded"] [role="switch"]')
  assert.ok(toggle, 'General page renders Always open full settings switch')
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  await act(async () => { toggle.click() })
  assert.deepEqual(gen.saved, [{ settingsExpanded: false }])
  assert.ok(gen.$('.bt-settings'), 'disabling does not collapse the currently open dialog')
  await act(async () => { toggle.click() })
  assert.deepEqual(gen.saved.at(-1), { settingsExpanded: true })
  assert.ok(gen.$('.bt-settings'), 'window stays open after re-enabling')
  await gen.close()

  // Searchable via Settings Intent by both classic and compact/new keywords.
  const search = await open({ page: 'overview' })
  await search.type('传统模式')
  await search.wait(220)
  assert.ok(search.$('.bt-intent-found [role="switch"]'), 'intent search finds settings-expanded switch by classic keyword')
  await search.type('新版设置')
  await search.wait(220)
  assert.ok(search.$('.bt-intent-found [role="switch"]'), 'intent search finds settings-expanded switch by new/compact keyword')
})

test('pre-effect paste + Enter reuses kicked pluginsList without duplicate RPC and waits past 150ms for slow plugins', async () => {
  let pluginCalls = 0
  let resolvePlugins
  const ui = await open({
    page: 'appearance',
    more: {
      pluginsList: () => {
        pluginCalls += 1
        return new Promise((resolve) => {
          resolvePlugins = () => resolve({ plugins: [{ id: 'acme-sync', name: 'Acme Sync', state: 'on', enabled: true, installed: true }] })
        })
      },
    },
  })
  assert.equal(pluginCalls, 0, 'full Settings defers pluginsList until typing starts')
  // Commit input change synchronously via flushSync and submit Enter BEFORE passive useEffect runs.
  await act(async () => {
    ReactDOM.flushSync(() => {
      const input = ui.$('.bt-intent-input')
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'Acme Sync')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    // Submit immediately before passive effects flush; kickPlugins() starts the request and records startedEpoch.
    ui.$('.bt-intent-ask').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  // Wait past the old 150ms cutoff while passive effects have flushed; must still have only 1 RPC.
  await ui.wait(200)
  assert.equal(pluginCalls, 1, 'passive useEffect reuses kicked pluginsList request without duplicate RPC')
  // Resolving after >150ms still completes the pending settle and matches the plugin by name.
  await act(async () => { resolvePlugins?.() })
  await ui.wait(30)
  assert.equal(ui.phase(), 'preview')
  assert.ok(ui.$('.bt-intent-cover .bt-intent-item'), 'late-resolving plugin matches namedRows without 150ms cutoff')
})

test('pagesBox and full Settings resolve calc() --bt-overlay-top and --bt-chrome-top without overlapping Electron titlebar', async (t) => {
  const prevWidth = window.innerWidth
  const prevHeight = window.innerHeight
  const root = window.document.documentElement
  const prevBand = root.style.getPropertyValue('--dsb-band')
  const prevOverlay = root.style.getPropertyValue('--bt-overlay-top')
  const prevChrome = root.style.getPropertyValue('--bt-chrome-top')
  const styleEl = window.document.createElement('style')
  styleEl.textContent = ':root{--dsb-band:52px;--bt-overlay-top:calc(var(--dsb-band) + 8px);--bt-chrome-top:0px}'
  window.document.head.append(styleEl)
  t.after(() => {
    styleEl.remove()
    if (prevBand) root.style.setProperty('--dsb-band', prevBand)
    else root.style.removeProperty('--dsb-band')
    if (prevOverlay) root.style.setProperty('--bt-overlay-top', prevOverlay)
    else root.style.removeProperty('--bt-overlay-top')
    if (prevChrome) root.style.setProperty('--bt-chrome-top', prevChrome)
    else root.style.removeProperty('--bt-chrome-top')
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
  })

  // Exact Electron frameless titlebar rule (`--dsb-band: 52px; --bt-overlay-top: calc(var(--dsb-band) + 8px)`).
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
  const ui = await open({ page: 'appearance' })
  const propSheet = [...window.document.head.querySelectorAll('style[data-plugin="ds-bot"]')]
    .find(el => el.dataset.dshBot === 'liquid-property')
  assert.ok(propSheet, 'liquid-property managed stylesheet is mounted')
  assert.match(propSheet.textContent, /@property --bt-overlay-top\{syntax:"<length>";inherits:true;initial-value:32px\}/)
  assert.match(propSheet.textContent, /@property --bt-chrome-top\{syntax:"<length>";inherits:true;initial-value:0px\}/)
  assert.equal(INTENT_PROPERTY_CSS.includes('--bt-overlay-top'), true)

  const pane = ui.$('.bt-liquid')
  const sheet = ui.$('.bt-intent-sheet.bt-settings')
  assert.equal(pane.style.top, '60px', '1200x800 keeps 60px top clearance above 52px frameless titlebar')
  assert.equal(pane.style.height, '680px', '1200x800 shrinks pane height so bottom clearance stays inside viewport')
  assert.equal(sheet.style.height, '680px')

  // Laptop 1440x900 (<= 940px tall) also keeps y >= 60 and stays within viewport height.
  await act(async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
    window.dispatchEvent(new window.Event('resize'))
  })
  assert.equal(pane.style.top, '60px')
  assert.equal(pane.style.height, '780px')
  assert.equal(sheet.style.height, '780px')

  // Short desktop window (210px tall) still respects y >= 60 while keeping y + height <= 210.
  await act(async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 210 })
    window.dispatchEvent(new window.Event('resize'))
  })
  assert.equal(pane.style.top, '60px')
  assert.equal(pane.style.height, '120px')

  // Unresolved calc() string (as returned by Chromium for unregistered custom properties).
  root.style.setProperty('--bt-overlay-top', 'calc(52px + 8px)')
  root.style.setProperty('--bt-chrome-top', 'calc(20px + 12px)')
  assert.deepEqual(pagesBox({ width: 1200, height: 800 }), { width: 1100, height: 648, y: 60, radius: 26 })
  // Mobile viewport (<= 768px) remains full-screen from y = 0 and only subtracts resolved --bt-chrome-top.
  assert.deepEqual(pagesBox({ width: 390, height: 844 }), { width: 390, height: 812, y: 0, radius: 0 })

  // Real-browser CSSOM layout probe path (e.g. env(safe-area-inset-top) without @property).
  root.style.setProperty('--bt-overlay-top', 'env(safe-area-inset-top, 0px)')
  root.style.setProperty('--bt-chrome-top', '0px')
  const origGetComputedStyle = globalThis.getComputedStyle
  globalThis.getComputedStyle = (el) => {
    const computed = origGetComputedStyle(el)
    if (el !== window.document.body && el !== window.document.documentElement && el?.style?.top?.includes('--bt-overlay-top')) {
      return { top: '60px', getPropertyValue: prop => computed.getPropertyValue(prop) }
    }
    return computed
  }
  try {
    assert.deepEqual(pagesBox({ width: 1200, height: 800 }), { width: 1100, height: 680, y: 60, radius: 26 })
  } finally {
    globalThis.getComputedStyle = origGetComputedStyle
  }

  // Cyclic / invalid custom properties safely fall back to 32px without throwing or looping.
  root.style.setProperty('--bt-a', 'var(--bt-b)')
  root.style.setProperty('--bt-b', 'var(--bt-a)')
  root.style.setProperty('--bt-overlay-top', 'calc(var(--bt-a) + 8px)')
  assert.equal(readCssLength('--bt-overlay-top', window.getComputedStyle(window.document.body), { width: 1200, height: 800 }), 0)
  assert.deepEqual(pagesBox({ width: 1200, height: 800 }), { width: 1100, height: 736, y: 32, radius: 26 })
  root.style.removeProperty('--bt-a')
  root.style.removeProperty('--bt-b')
  assert.equal(evalCssLength('max(32px, calc(52px + 8px))', window.getComputedStyle(window.document.body), { width: 1200, height: 800 }), 60)
})

test('hung proxy.get / telemetryStatus / pluginsList never blocks exact local namedRows and settles within bounded timeout for model and fallback queries', async (t) => {
  let settleTimers = 0
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === DEVICE_SETTLE_TIMEOUT_MS) settleTimers += 1
    return origSetTimeout(fn, ms, ...args)
  }
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data' }),
    proxy: {
      get: () => new Promise(() => {}),
      set: async next => next,
    },
  }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    delete globalThis.dsBotApp
  })
  const hungMore = {
    telemetryStatus: () => new Promise(() => {}),
    pluginsList: () => new Promise(() => {}),
  }

  // 1. Exact local built-in page hit in full Settings resolves synchronously (never awaits hung IPCs).
  const full = await open({ page: 'general', more: hungMore })
  await full.type('Appearance')
  await full.enter()
  assert.equal(settleTimers, 0, 'exact local page hit bypasses settleDevice completely')
  assert.equal(full.asked.length, 0)
  assert.equal(full.$('.bt-intent-input').value, '', 'open() cleared the input immediately without waiting on hung IPC')
  assert.equal(full.$('.bt-intent-cover'), null)
  assert.ok(full.$('.bt-settings-page[data-page="appearance"]'), 'Appearance page opened immediately')
  await full.close()

  // 2. Exact local non-device control hit in compact Settings resolves synchronously too.
  const compact = await openCompact({ page: 'overview', more: hungMore })
  await compact.type('Font size')
  await compact.enter()
  assert.equal(settleTimers, 0, 'exact local setting hit bypasses settleDevice completely')
  assert.equal(compact.asked.length, 0)
  assert.equal(compact.phase(), 'preview')
  assert.equal(compact.text('.bt-intent-item').length, 1)
  await compact.close()

  // 3. Natural-language query with all three IPCs hung settles within DEVICE_SETTLE_TIMEOUT_MS and plans.
  const withModel = await open({ page: 'appearance', more: hungMore, plan: DARK_16 })
  await withModel.type('make it dark')
  await withModel.enter()
  assert.equal(settleTimers, 1, 'non-local query waits via bounded settleDevice timeout')
  await withModel.wait(DEVICE_SETTLE_TIMEOUT_MS + 100)
  assert.equal(withModel.asked.length, 1, 'planSettings runs after bounded settle timeout')
  assert.equal(withModel.phase(), 'plan')
  // Subsequent Enter on the same hung epoch still settles within bounded timeout instead of hanging.
  await withModel.type('make text larger')
  await withModel.enter()
  assert.equal(settleTimers, 2)
  await withModel.wait(DEVICE_SETTLE_TIMEOUT_MS + 100)
  assert.equal(withModel.asked.length, 2, 'cached hung pending promise still respects bounded timeout on subsequent Enter')
  assert.equal(withModel.phase(), 'plan')
  await withModel.close()

  // 4. Local fallback without a model still runs after bounded timeout when IPCs hang.
  const noModel = await openCompact({ page: 'overview', roster: makeRoster({ models: [] }), more: hungMore })
  await noModel.type('font size please')
  await noModel.enter()
  assert.equal(settleTimers, 3)
  await noModel.wait(DEVICE_SETTLE_TIMEOUT_MS + 100)
  assert.equal(noModel.phase(), 'plan')
  assert.ok(noModel.text('.bt-intent-item').length > 0, 'local fallback shows matching settings despite hung IPC')
  await noModel.close()
})

test('aborting settleDevice via Escape or leaving clears the bounded timeout synchronously with zero dangling timers', async (t) => {
  const activeSettleTimers = new Set()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = origSetTimeout(() => {
      activeSettleTimers.delete(id)
      fn(...args)
    }, ms)
    if (ms === DEVICE_SETTLE_TIMEOUT_MS) activeSettleTimers.add(id)
    return id
  }
  globalThis.clearTimeout = (id) => {
    activeSettleTimers.delete(id)
    return origClearTimeout(id)
  }
  globalThis.dsBotApp = {
    dataLocation: async () => ({ path: '/data' }),
    proxy: { get: () => new Promise(() => {}), set: async next => next },
  }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    delete globalThis.dsBotApp
  })

  let planCalls = 0
  const host = window.document.createElement('div')
  window.document.body.append(host)
  const root = createRoot(host)
  t.after(async () => { await act(async () => root.unmount()); host.remove() })
  const actions = {
    openSettings() {}, closeSettings() {}, setSurface() {}, folders: async () => ({ team: '/work' }),
    pluginsList: () => new Promise(() => {}),
    planSettings: async () => { planCalls += 1; return DARK_16() },
    setPrefs: async () => {},
  }
  const render = (leaving = false) => act(async () => {
    root.render(React.createElement(SettingsDialog, { page: 'appearance', id: null, roster: makeRoster(), actions, leaving }))
  })
  await render(false)
  const type = value => act(async () => {
    const input = window.document.querySelector('.bt-intent-input')
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const enter = () => act(async () => {
    window.document.querySelector('.bt-intent-ask').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })

  // Pressing Escape while settleDevice is waiting clears the settle timeout immediately.
  await type('hung query one')
  await enter()
  assert.equal(activeSettleTimers.size, 1, 'settleDevice registers one bounded timeout')
  await act(async () => {
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  assert.equal(activeSettleTimers.size, 0, 'Escape synchronously clears settleDevice timer')

  // Closing the dialog (`leaving = true`) while settleDevice is waiting also aborts and clears timer.
  await type('hung query two')
  await enter()
  assert.equal(activeSettleTimers.size, 1)
  await render(true)
  assert.equal(activeSettleTimers.size, 0, 'leaving=true synchronously clears settleDevice timer')
  await act(async () => { await new Promise(done => origSetTimeout(done, DEVICE_SETTLE_TIMEOUT_MS + 80)) })
  assert.equal(planCalls, 0, 'aborted settleDevice never calls planSettings')
})

test('raceWith clears its timeout cleanly on fast settlement and abort', async () => {
  const active = new Set()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = origSetTimeout(() => { active.delete(id); fn(...args) }, ms)
    if (ms === 5_000) active.add(id)
    return id
  }
  globalThis.clearTimeout = (id) => { active.delete(id); return origClearTimeout(id) }
  try {
    const controller1 = new AbortController()
    await raceWith(Promise.resolve('fast'), controller1.signal, 5_000)
    assert.equal(active.size, 0, 'fast settlement clears timeout')

    const controller2 = new AbortController()
    const racing = raceWith(new Promise(() => {}), controller2.signal, 5_000)
    assert.equal(active.size, 1)
    controller2.abort()
    assert.equal(active.size, 0, 'abort clears timeout synchronously')
    await racing
  } finally {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  }
})

test('searching "fei" in Settings intent matches Theme, DS Headbot, and Feishu without leaking an unrelated browser slot error', async () => {
  const brokenPluginsView = {
    managerAvailable: true,
    catalog: { fetchedAt: Date.now(), offline: false, errors: [{ sourceId: 'team', message: 'HTTP 502' }] },
    sources: [],
    slots: {
      browser: {
        active: 'builtin:readonly',
        desired: 'dsh:dsh-ego-browser',
        status: 'unavailable',
        error: 'Plugin "dsh-ego-browser" is not installed in this profile.',
        restartReason: null,
      },
    },
    plugins: [
      {
        id: 'builtin:readonly', name: 'Read-only Browser', category: 'browser', slot: 'browser',
        kind: 'builtin', installed: true, enabled: true, active: true, desired: false, status: 'ready', builtin: true,
      },
      {
        id: 'builtin:bot-browser', name: 'Bot Browser', category: 'browser', slot: 'browser',
        kind: 'builtin', installed: true, enabled: false, active: false, desired: false, status: 'inactive', builtin: true,
      },
      {
        id: 'dsh:ds-headbot', name: 'DS Headbot', description: 'Multi-team manager with Feishu support',
        category: 'productivity', slot: null, kind: 'dsh', installed: false, enabled: false, active: false,
        status: 'unavailable', builtin: false, packageName: 'ds-headbot', installSpec: 'ds-headbot', tags: ['feishu'],
      },
    ],
  }
  const ui = await open({
    roster: makeRoster({ im: { platforms: ['feishu'], connections: [] } }),
    more: { pluginsList: async () => brokenPluginsView },
  })
  await ui.type('fei')
  await ui.wait(220)
  const items = ui.text('.bt-intent-item').join('\n')
  assert.match(items, /DS Headbot/)
  assert.match(items, /Feishu|Lark/)
  assert.ok(ui.$('.bt-live-page .bt-plg-grid > .bt-plg-tile'), 'Settings intent plugin row wraps tile in .bt-plg-grid for rail alignment')
  assert.doesNotMatch(items, /dsh-ego-browser/, 'browser slot error must never leak into unrelated Settings intent plugin rows')
  assert.doesNotMatch(items, /HTTP 502/, 'catalog sync warning must not leak into Settings intent plugin rows')

  // Clicking the plugin tile opens its detail view in place with a single compact Back button.
  await ui.click('.bt-plg-main')
  assert.ok(ui.$('.bt-plg-subview .bt-plg-back'), 'plugin detail opens inline with compact Back button')
  assert.equal(ui.$('.bt-plg-sub-head h3'), null, 'detail subview does not duplicate the plugin name above the hero')
  await ui.click('.bt-plg-back')
  assert.equal(ui.$('.bt-plg-subview'), null, 'Back returns to the single-plugin row')
})
