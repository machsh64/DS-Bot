// The connect dialog under real React: effects, state and timers run as in the app.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')
function requireReactPkg(specifier) {
  for (const anchor of [join(PLUGIN, 'package.json'), join(PLUGIN, '..', 'app', 'package.json')]) {
    try { return createRequire(anchor)(specifier) } catch { /* try next */ }
  }
  throw new Error(`Could not resolve ${specifier} from ds-bot or app node_modules`)
}
const { build } = requireReactPkg('esbuild')
const React = requireReactPkg('react')
const ReactDOM = requireReactPkg('react-dom')
const { createRoot } = requireReactPkg('react-dom/client')
const { act, createElement: h } = React

const { outputFiles } = await build({
  stdin: { contents: "export { ConnectorTail } from './src/client/connectors.js'\nexport { ConnectorsPage } from './src/client/connectors-page.js'\nexport { InboxPane } from './src/client/inbox.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/*'],
})

function mount(t) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url: 'http://127.0.0.1/' })
  const { window } = dom
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  window.open = () => ({ close() {}, closed: false, location: {}, document: { write() {}, close() {} } })
  const globals = { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout, IS_REACT_ACT_ENVIRONMENT: true }
  const before = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]))
  Object.assign(globalThis, globals)
  const module = { exports: {} }
  new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, id => id === 'react' ? React : id === 'react-dom' ? ReactDOM : {})
  const root = createRoot(window.document.getElementById('root'))
  t.after(async () => {
    await act(async () => root.unmount())
    Object.assign(globalThis, before)
    window.close()
  })
  const $ = selector => window.document.querySelector(selector)
  const button = label => [...window.document.querySelectorAll('button')].find(node => (node.getAttribute('aria-label') ?? node.textContent) === label)
  return { ...module.exports, $, button, draw: node => act(async () => root.render(node)), click: label => act(async () => { button(label).click() }), step: () => $('.bt-cx-body')?.dataset.step ?? null }
}

const wait = ms => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
const acme = { id: 'acme', name: 'Acme', category: 'custom', about: '', auth: { kind: 'oauth' }, custom: true, offFor: [], tools: 0, state: 'off' }

test('an open dialog rests until something changes', async (t) => {
  const ui = mount(t)
  let reads = 0
  // Every render of the dialog reads the app's state; a loop would read it without end.
  const app = { ...acme, get state() { if (++reads > 2000) throw new Error('the dialog keeps rendering'); return 'connecting' }, pending: { kind: 'browser', url: 'https://acme.test/login' } }
  const roster = { connectors: { connectors: [app], mail: { accounts: [] } } }
  await ui.draw(h(ui.ConnectorsPage, { roster, actions: {} }))
  await ui.click('Continue')
  assert.equal(ui.step(), 'browser')
  await wait(30)
  const settled = reads
  await wait(80)
  assert.equal(reads, settled)
})

test('Continue on a server that needs a client ID reopens its form without a new sign-in', async (t) => {
  const ui = mount(t)
  const calls = []
  const roster = { connectors: { connectors: [{ ...acme, state: 'needs-client', redirectUri: 'http://127.0.0.1:4100/callback' }], mail: { accounts: [] } } }
  await ui.draw(h(ui.ConnectorsPage, { roster, actions: { connectorConnect: id => { calls.push(id); return Promise.resolve({ connectors: [] }) } } }))
  await ui.click('Continue')
  assert.equal(ui.step(), 'client')
  assert.deepEqual(calls, [])
})

test('an expired X sign-in still offers the other way to connect', async (t) => {
  const ui = mount(t)
  const calls = []
  const x = { id: 'x', name: 'X', category: 'search', about: '', auth: { kind: 'cli' }, mode: 'cli', cli: {}, state: 'needs-sign-in', offFor: [], tools: 0 }
  await ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: [x], mail: { accounts: [] } } }, actions: { connectorConnect: (id, body) => { calls.push([id, body]); return Promise.resolve({ connectors: [] }) } } }))
  await ui.click('Sign in again')
  assert.equal(ui.step(), 'cli')
  assert.match(ui.$('.bt-cx').textContent, /X Platform API/)
  assert.deepEqual(calls, [])
})

test('a request above the input keeps its dialog until it has said it is connected', async (t) => {
  const ui = mount(t)
  const bot = { id: 'b1', name: 'Chief', sessionId: 's1' }
  const pending = { ...acme, state: 'connecting', pending: { kind: 'browser', url: 'https://acme.test/login' } }
  const draw = (app, status) => {
    const roster = { byId: { s1: bot }, connectors: { connectors: [app], mail: { accounts: [] } }, connectorRequests: { b1: [{ id: 'r1', connectorId: 'acme', name: 'Acme', purpose: '', status, sessionId: 's1' }] } }
    return ui.draw(h(ui.ConnectorTail, { ctx: { sessionId: 's1', actions: {}, use: { roster: pick => pick(roster), cards: pick => pick({}), heldCards: pick => pick({}) } } }))
  }
  await draw(pending, 'pending')
  await ui.click('Connect')
  assert.equal(ui.step(), 'browser')
  await draw({ ...acme, state: 'ready' }, 'connected')
  assert.equal(ui.step(), 'done')
  await wait(1500)
  await wait(100)
  await wait(300)
  assert.equal(ui.$('.bt-cx')?.outerHTML ?? null, null)
  assert.equal(ui.$('.bt-connector-card')?.outerHTML ?? null, null, 'nothing is left above the input')
})

const tail = (ui, app, status, actions) => {
  const roster = { byId: { s1: { id: 'b1', name: 'Chief', sessionId: 's1' } }, connectors: { connectors: [app], mail: { accounts: [] } }, connectorRequests: { b1: [{ id: 'r1', connectorId: app.id, name: app.name, purpose: '', status, sessionId: 's1' }] } }
  return ui.draw(h(ui.ConnectorTail, { ctx: { sessionId: 's1', actions, use: { roster: pick => pick(roster), cards: pick => pick({}), heldCards: pick => pick({}) } } }))
}

test('a request for an app without a sign-in shows its progress and why it failed', async (t) => {
  const ui = mount(t)
  const open = { id: 'context7', name: 'Context7', category: 'docs', about: '', auth: { kind: 'none' }, offFor: [], tools: 0, state: 'off' }
  const answer = Promise.withResolvers()
  const actions = { connectorConnect: () => answer.promise }
  await tail(ui, open, 'pending', actions)
  await ui.click('Connect')
  assert.equal(ui.step(), 'busy')
  await tail(ui, { ...open, state: 'error', error: 'Could not reach Context7. Check your network and try again.' }, 'pending', actions)
  await act(async () => { answer.resolve({ connectors: [] }) })
  assert.equal(ui.step(), 'stopped')
  assert.match(ui.$('.bt-cx-error').textContent, /Could not reach Context7/)
})

test('a key that was refused stays in its field', async (t) => {
  const ui = mount(t)
  const amap = { id: 'amap', name: 'Amap', category: 'search', about: '', auth: { kind: 'key' }, offFor: [], tools: 0, state: 'off' }
  const answer = Promise.withResolvers()
  const actions = { connectorConnect: () => answer.promise }
  await tail(ui, amap, 'pending', actions)
  await ui.click('Connect')
  const field = () => ui.$('.bt-cx input')
  const before = field()
  await act(async () => {
    // react-dom loaded before there was a window, so it does not listen for input events.
    before[Object.keys(before).find(key => key.startsWith('__reactProps'))].onChange({ target: { value: 'typed-key' }, currentTarget: { value: 'typed-key' } })
  })
  await act(async () => { ui.$('.bt-cx .bt-send').click() })
  await tail(ui, { ...amap, state: 'connecting' }, 'pending', actions)
  assert.ok(field() === before)
  assert.equal(ui.step(), 'token')
})

test('the mailbox waits while Google finishes, and says when it did not', async (t) => {
  const ui = mount(t)
  const draw = mail => ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: [], mail: { accounts: [], google: true, ...mail } } }, actions: {} }))
  await draw({})
  await ui.click('Connect Mailbox')
  assert.equal(ui.step(), 'mail')
  await draw({ finishing: true })
  assert.equal(ui.step(), 'busy')
  await draw({ error: 'Could not connect' })
  assert.equal(ui.step(), 'mail')
  assert.equal(ui.$('.bt-cx-error').textContent, 'Could not connect')
})

test('a mailbox sign-in reopened while it waits comes back to its form when it fails', async (t) => {
  const ui = mount(t)
  const canceled = []
  const actions = { connectorCancel: (...args) => { canceled.push(args); return Promise.resolve() } }
  const draw = mail => ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: [], mail: { accounts: [], google: true, ...mail } } }, actions }))
  await draw({ pending: [{ kind: 'browser', url: 'https://accounts.test/login' }] })
  await ui.click('Continue')
  assert.equal(ui.step(), 'browser')
  await draw({ error: 'Could not connect' })
  assert.equal(ui.step(), 'mail')
  await ui.click('Close')
  assert.deepEqual(canceled, [['mail', { read: true }]], 'once read, the failure goes away')
})

test('a second mailbox whose Google sign-in failed says so until it is read', async (t) => {
  const ui = mount(t)
  const canceled = []
  const mail = { accounts: [{ id: 'm1', address: 'me@example.com', provider: 'qq' }], google: true, error: 'Could not connect' }
  await ui.draw(h(ui.ConnectorsPage, { only: 'mail', roster: { connectors: { connectors: [], mail } }, actions: { connectorCancel: (...args) => { canceled.push(args); return Promise.resolve() } } }))
  assert.equal(ui.$('[role="alert"]').textContent, 'Could not connect')
  await ui.click('Dismiss')
  assert.deepEqual(canceled, [['mail', { read: true }]])
})

test('a mailbox sign-in can be canceled while it waits', async (t) => {
  const ui = mount(t)
  const canceled = []
  await ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: [], mail: { accounts: [], google: true, pending: [{ kind: 'browser', url: 'https://accounts.test/login' }] } } }, actions: { connectorCancel: (...args) => { canceled.push(args); return Promise.resolve() } } }))
  await ui.click('Continue')
  await ui.click('Cancel')
  assert.deepEqual(canceled, [['mail', { url: 'https://accounts.test/login' }]])
})

test('connecting from the inbox keeps the dialog after the card has gone', async (t) => {
  const ui = mount(t)
  const app = { id: 'context7', name: 'Context7', category: 'docs', about: '', auth: { kind: 'none' }, offFor: [], tools: 0, state: 'off' }
  const bot = { id: 'b1', name: 'Chief', sessionId: 's1' }
  const item = { id: 'connector:r1', kind: 'connector', group: 'decide', botId: 'b1', ref: 'r1', at: 1 }
  const draw = (state, items) => ui.draw(h(ui.InboxPane, { paneLeft: 0, actions: { connectorConnect: () => Promise.resolve({ connectors: [] }) }, roster: {
    bots: [bot], byId: { b1: bot }, rooms: [], roomsById: {}, inbox: { count: items.length, counts: {}, items },
    connectors: { connectors: [{ ...app, state }], mail: { accounts: [] } },
    connectorRequests: { b1: [{ id: 'r1', connectorId: 'context7', name: 'Context7', purpose: '', status: items.length ? 'pending' : 'connected', sessionId: 's1' }] },
  } }))
  await draw('connecting', [item])
  await ui.click('Connect')
  assert.equal(ui.step(), 'busy')
  await draw('ready', [])
  await wait(1000)
  assert.equal(ui.$('.bt-connector-card') === null, true, 'the card has left')
  assert.equal(ui.step(), 'done')
  await wait(900) // act draws once it ends: the dialog starts leaving here,
  await wait(300) // and is gone here.
  assert.equal(ui.step(), null)
})

test('a device code the browser refused to copy is copied with the next click', async (t) => {
  const ui = mount(t)
  let allowed = false
  const written = []
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: (text) => {
    if (!allowed) return Promise.reject(new Error('refused'))
    written.push(text)
    return Promise.resolve()
  } } } })
  t.after(() => Object.defineProperty(globalThis, 'navigator', before))
  const github = { id: 'github', name: 'GitHub', category: 'dev', about: '', auth: { kind: 'oauth', client: { id: 'c' }, token: true }, offFor: [], tools: 0, state: 'connecting', pending: { kind: 'device', userCode: 'LATE-0001', verificationUri: 'https://github.test/device' } }
  await ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: [github], mail: { accounts: [] } } }, actions: {} }))
  await ui.click('Continue')
  assert.equal(ui.step(), 'device')
  assert.doesNotMatch(ui.$('.bt-cx').textContent, /Copied to clipboard/)
  allowed = true
  const press = (node = window.document.body) => act(async () => { node.dispatchEvent(new window.Event('pointerup', { bubbles: true })) })
  await press(ui.button('Cancel'))
  await press(ui.button('Close'))
  assert.deepEqual(written, [], 'leaving does not touch the clipboard')
  await press()
  await press()
  assert.deepEqual(written, ['LATE-0001'], 'once it is there, later clicks leave the clipboard alone')
  assert.match(ui.$('.bt-cx').textContent, /Copied to clipboard/)
})

test('closing the dialog while an X API token is on its way does not cancel it', async (t) => {
  const ui = mount(t)
  const calls = []
  const never = new Promise(() => {})
  const x = { id: 'x', name: 'X', category: 'search', about: '', auth: { kind: 'cli' }, mode: 'api', cli: {}, state: 'off', offFor: [], tools: 0 }
  await ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: [x], mail: { accounts: [] } } }, actions: { connectorConnect: (id, body) => { calls.push(['connect', body.mode]); return never }, connectorCancel: (id) => { calls.push(['cancel', id]); return never } } }))
  await ui.click('Connect X')
  const field = ui.$('.bt-cx input')
  await act(async () => { field[Object.keys(field).find(key => key.startsWith('__reactProps'))].onChange({ target: { value: 'a-token' }, currentTarget: { value: 'a-token' } }) })
  await act(async () => { ui.$('.bt-cx .bt-send').click() })
  await ui.click('Close')
  assert.deepEqual(calls, [['connect', 'api']])
})

const connectors = (ui, app, actions, extra = {}) => ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: app ? [app] : [], mail: { accounts: [] } } }, actions, ...extra }))
const type = (node, value) => act(async () => { node[Object.keys(node).find(key => key.startsWith('__reactProps'))].onChange({ target: { value }, currentTarget: { value } }) })

test('leaving while an added server answers starts no sign-in and moves nobody', async (t) => {
  const ui = mount(t)
  const answer = Promise.withResolvers()
  const moves = []
  const routeStateRef = { current: {} }
  const actions = { connectorAdd: () => answer.promise, openSettings: (...route) => { moves.push(route) } }
  await connectors(ui, null, actions, { route: 'custom', routeStateRef })
  await type(ui.$('input[placeholder="https://…"]'), 'https://slow.test/mcp')
  await ui.click('Add')
  await ui.draw(null)
  await act(async () => { answer.resolve({ created: 'slow', connectors: [{ ...acme, id: 'slow' }] }) })
  assert.deepEqual(moves, [])
  assert.equal(routeStateRef.current.connect ?? null, null)
})

test('Try again after a failed new sign-in signs in, though an old credential is saved', async (t) => {
  const ui = mount(t)
  const calls = []
  const actions = { connectorConnect: () => { calls.push('connect'); return Promise.resolve({ connectors: [] }) }, connectorRetry: () => { calls.push('retry'); return Promise.resolve({ connectors: [] }) } }
  await connectors(ui, { ...acme, readOnly: false, state: 'needs-sign-in' }, actions)
  await ui.click('Sign in again')
  await connectors(ui, { ...acme, readOnly: false, state: 'error', error: 'refused', signInFailed: true }, actions)
  await act(async () => { ui.$('.bt-cx .bt-send').click() })
  assert.deepEqual(calls, ['connect', 'connect'])
  // Signed in this time, but the tools did not load: the new credential is good.
  await connectors(ui, { ...acme, readOnly: false, state: 'error', error: 'away' }, actions)
  await act(async () => { ui.$('.bt-cx .bt-send').click() })
  assert.deepEqual(calls, ['connect', 'connect', 'retry'])
})

test('closing the dialog while Grok CLI starts to install ends it', async (t) => {
  const ui = mount(t)
  const calls = []
  const x = { id: 'x', name: 'X', category: 'search', about: '', auth: { kind: 'cli' }, mode: 'cli', cli: { command: '/nowhere/grok', installed: false }, state: 'off', offFor: [], tools: 0 }
  await connectors(ui, x, { connectorConnect: (id, body) => { calls.push(['connect', body.install]); return new Promise(() => {}) }, connectorCancel: (id) => { calls.push(['cancel', id]); return Promise.resolve() } })
  await ui.click('Connect X')
  await ui.click('Install Grok Build')
  await ui.click('Close')
  assert.deepEqual(calls, [['connect', true], ['cancel', 'x']])
})

test('a key that did not work stays in the field', async (t) => {
  const ui = mount(t)
  const row = { id: 'amap', name: 'Amap', category: 'search', about: '', auth: { kind: 'key' }, state: 'off', offFor: [], tools: 0 }
  let state = 'error'
  const actions = { connectorConnect: () => Promise.resolve({ connectors: [{ ...row, state }] }) }
  await connectors(ui, row, actions)
  await ui.click('Connect Amap')
  await type(ui.$('.bt-cx input'), 'a-key')
  await act(async () => { ui.$('.bt-cx .bt-send').click() })
  assert.equal(ui.$('.bt-cx input').value, 'a-key')
  state = 'ready'
  await act(async () => { ui.$('.bt-cx .bt-send').click() })
  assert.equal(ui.$('.bt-cx input').value, '')
})

test('closing the dialog before Google has a sign-in page ends that sign-in', async (t) => {
  const ui = mount(t)
  const calls = []
  await ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: [], mail: { accounts: [], google: true } } }, actions: { mailAccountAdd: () => { calls.push('add'); return new Promise(() => {}) }, connectorCancel: (id) => { calls.push(id); return Promise.resolve() } } }))
  await ui.click('Connect Mailbox')
  await ui.click('Gmail')
  await ui.click('Sign in with Google')
  await ui.click('Close')
  assert.deepEqual(calls, ['add', 'mail'])
})

test('the code is copied again when its dialog opens after the link was copied', async (t) => {
  const ui = mount(t)
  const written = []
  let refuse = false
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: text => { if (refuse) return Promise.reject(new Error('not focused')); written.push(text); return Promise.resolve() } } } })
  t.after(() => { Object.defineProperty(globalThis, 'navigator', real) })
  const app = { id: 'github', name: 'GitHub', category: 'dev', about: '', auth: { kind: 'oauth', token: true, client: { id: 'c' } }, state: 'connecting', pending: { kind: 'device', userCode: 'AGAIN-01', verificationUri: 'https://gh.test/login' }, offFor: [], tools: 0 }
  await connectors(ui, app, {})
  await ui.click('Continue')
  await ui.click('Copy link')
  await ui.click('Close')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)) })
  await ui.click('Continue')
  assert.deepEqual(written, ['AGAIN-01', 'https://gh.test/login', 'AGAIN-01'])

  // Refused on reopening: coming back to the window tries again.
  await ui.click('Copy link')
  await ui.click('Close')
  await wait(250)
  written.length = 0
  refuse = true
  await ui.click('Continue')
  assert.deepEqual(written, [])
  refuse = false
  await act(async () => { window.dispatchEvent(new window.Event('focus')) })
  assert.deepEqual(written, ['AGAIN-01'])

  // The link the user asked for stays on the clipboard.
  await ui.click('Copy link')
  await act(async () => { window.dispatchEvent(new window.Event('focus')) })
  assert.deepEqual(written, ['AGAIN-01', 'https://gh.test/login'])
})

test('device-flow Open in browser copies the code inside the click, and reserves the page where only an async copy works', async (t) => {
  const ui = mount(t)
  const calls = []
  const reserved = []
  let throwOnHref = false
  window.open = (...args) => {
    calls.push(args)
    const win = {
      opener: window,
      closed: false,
      hrefs: [],
      close() { this.closed = true },
      location: {
        set href(value) {
          if (throwOnHref) throw new Error('navigation denied')
          win.hrefs.push(value)
        },
        get href() { return win.hrefs.at(-1) ?? '' },
      },
    }
    reserved.push(win)
    return win
  }
  let writeImpl = () => Promise.resolve()
  const written = []
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: text => { written.push(text); return writeImpl(text) } } } })
  t.after(() => Object.defineProperty(globalThis, 'navigator', real))

  const deviceApp = (code) => ({
    id: 'github', name: 'GitHub', category: 'dev', about: '', auth: { kind: 'oauth', token: true, client: { id: 'c' } },
    state: 'connecting', pending: { kind: 'device', userCode: code, verificationUri: 'https://gh.test/device' }, offFor: [], tools: 0,
  })

  // 1. The code is copied again inside the click, before the page opens, though DS Bot copied it
  // before: the user may have copied something else since. The dialog keeps the focus to itself,
  // so the copy event has to carry the text.
  await connectors(ui, deviceApp('SYNC-OPEN'), {})
  await ui.click('Continue')
  assert.deepEqual(written, ['SYNC-OPEN'])
  const system = { text: 'something else' }
  const page = document
  t.after(() => { delete page.execCommand })
  document.execCommand = () => {
    assert.deepEqual(calls, [], 'copied before the page takes the focus')
    const event = new window.Event('copy', { bubbles: true, cancelable: true })
    event.clipboardData = { setData: (_type, text) => { system.text = text } }
    document.activeElement.dispatchEvent(event)
    return true
  }
  await ui.click('Open in browser')
  assert.equal(system.text, 'SYNC-OPEN')
  assert.deepEqual(calls, [['https://gh.test/device', '_blank', 'noopener,noreferrer']])
  assert.deepEqual(written, ['SYNC-OPEN'])
  document.execCommand = () => false

  // 2. The browser refuses the synchronous copy: reserves synchronously and navigates once copy settles.
  calls.length = 0
  reserved.length = 0
  await ui.click('Copy link')
  const deferred = Promise.withResolvers()
  writeImpl = () => deferred.promise
  await ui.click('Open in browser')
  assert.deepEqual(calls, [['', '_blank']])
  assert.equal(reserved[0].opener, null)
  assert.deepEqual(reserved[0].hrefs, [])
  await act(async () => { deferred.resolve() })
  assert.deepEqual(reserved[0].hrefs, ['https://gh.test/device'])
  assert.equal(reserved[0].closed, false)

  // 3. Navigation failure closes the reserved window.
  writeImpl = () => Promise.resolve()
  await ui.click('Copy link')
  const failCopy = Promise.withResolvers()
  writeImpl = () => failCopy.promise
  throwOnHref = true
  await ui.click('Open in browser')
  const failing = reserved.at(-1)
  await act(async () => { failCopy.resolve() })
  assert.equal(failing.closed, true)
  throwOnHref = false

  // 4. Unmounting before copy settles closes the reserved window and skips navigation.
  writeImpl = () => Promise.resolve()
  await ui.click('Copy link')
  const lateCopy = Promise.withResolvers()
  writeImpl = () => lateCopy.promise
  await ui.click('Open in browser')
  const orphan = reserved.at(-1)
  await ui.draw(null)
  assert.equal(orphan.closed, true)
  await act(async () => { lateCopy.resolve() })
  assert.deepEqual(orphan.hrefs, [])
})

test('ClientPanel, AllowlistPanel, and CliPanel clear their Copied badge when another value is copied', async (t) => {
  const ui = mount(t)
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: () => Promise.resolve() } } })
  t.after(() => Object.defineProperty(globalThis, 'navigator', real))

  const clientApp = { ...acme, state: 'needs-client', redirectUri: 'http://127.0.0.1:4199/callback' }
  const allowApp = { id: 'notion', name: 'Notion', category: 'docs', about: '', auth: { kind: 'oauth', allowlist: { localUrl: 'http://127.0.0.1:4299/mcp' } }, offFor: [], tools: 0, state: 'off' }
  const xApp = { id: 'x', name: 'X', category: 'search', about: '', auth: { kind: 'cli' }, mode: 'oauth', cli: {}, state: 'off', redirectUri: 'http://127.0.0.1:56199/callback', offFor: [], tools: 0 }

  await connectors(ui, clientApp, {})
  await ui.click('Continue')
  await ui.click('Copy')
  assert.match(ui.$('.bt-cx').textContent, /Copied to clipboard/)
  await ui.click('Close')
  await wait(250)

  await tail(ui, allowApp, 'pending', {})
  await ui.click('Connect')
  assert.equal(ui.step(), 'allowlist')
  await ui.click('Copy')
  assert.match(ui.$('.bt-cx').textContent, /Copied to clipboard/)
  await ui.click('Close')
  await wait(250)

  await connectors(ui, clientApp, {})
  await ui.click('Continue')
  assert.doesNotMatch(ui.$('.bt-cx').textContent, /Copied to clipboard/)
  await ui.click('Close')
  await wait(250)

  await connectors(ui, xApp, {})
  await ui.click('Connect X')
  assert.equal(ui.step(), 'cli')
  await ui.click('Copy')
  assert.match(ui.$('.bt-cx .bt-connector-copied').textContent, /Copied/)
  await ui.click('Close')
  await wait(250)

  await tail(ui, allowApp, 'pending', {})
  await ui.click('Connect')
  assert.doesNotMatch(ui.$('.bt-cx').textContent, /Copied to clipboard/)
  await ui.click('Close')
  await wait(250)

  await connectors(ui, clientApp, {})
  await ui.click('Continue')
  await ui.click('Copy')
  assert.match(ui.$('.bt-cx').textContent, /Copied to clipboard/)
  await ui.click('Close')
  await wait(250)

  await connectors(ui, xApp, {})
  await ui.click('Connect X')
  assert.doesNotMatch(ui.$('.bt-cx .bt-connector-copied').textContent, /Copied/)
})

test('Use a token instead that answers late neither changes another app\'s dialog nor brings the closed one back', async (t) => {
  const ui = mount(t)
  const auth = { kind: 'oauth', token: true, client: { id: 'c' } }
  const github = { id: 'github', name: 'GitHub', category: 'dev', about: '', auth, state: 'connecting', pending: { kind: 'device', userCode: 'LATE-001', verificationUri: 'https://gh.test/device' }, offFor: [], tools: 0 }
  const other = { ...acme, state: 'needs-client', redirectUri: 'http://127.0.0.1:4100/callback' }
  const answers = []
  const actions = { connectorCancel: () => new Promise(resolve => answers.push(resolve)) }
  const draw = apps => ui.draw(h(ui.ConnectorsPage, { roster: { connectors: { connectors: apps, mail: { accounts: [] } } }, actions }))
  const continueAt = index => act(async () => { [...document.querySelectorAll('button')].filter(node => node.textContent === 'Continue')[index].click() })
  const late = () => act(async () => { for (const answer of answers.splice(0)) answer({}) })
  await draw([github])
  await ui.click('Continue')
  await ui.click('Use a token instead')
  await ui.click('Close')
  await wait(250)
  assert.equal(ui.step(), null)
  await draw([other])
  await continueAt(0)
  assert.equal(ui.step(), 'client')
  await late()
  // The other app leaves its client form: a token form set by the late answer would show now.
  await draw([{ ...acme, state: 'off' }])
  assert.equal(ui.step(), 'stopped')
  await ui.click('Close')
  await wait(250)

  await draw([github])
  await ui.click('Continue')
  await ui.click('Use a token instead')
  await ui.click('Close')
  await wait(250)
  await late()
  assert.equal(ui.step(), null, 'the closed dialog stays closed')
  await draw([github])
  await ui.click('Continue')
  await ui.click('Use a token instead')
  await late()
  await draw([{ ...github, state: 'off', pending: undefined }])
  assert.equal(ui.step(), 'token', 'an answer in time still leads to the token form')
})
