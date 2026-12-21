// The main window's subframe navigation wiring: will-frame-navigate and will-redirect both
// answer the shared guard with the real event details, and a main-frame redirect follows the
// same same-origin rule as will-navigate. The guard's own truth table lives in
// frame-navigation.test.mjs; here the proof is the wiring, on the faked Electron app.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { hostAuthCookieName } from '../src/frame-navigation.mjs'
import { app, BrowserWindow, paths, session, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

before(async () => {
  // A hostile non-HttpOnly cookie planted in the Host jar by an earlier session (or a build
  // predating the cookie isolation): the boot sweep must remove it before any preview loads.
  state.cookies.push(
    { name: 'dsh-auth-preplanted', value: 'junk', domain: '127.0.0.1', path: '/api', httpOnly: false },
    { name: 'localhost-dev', value: 'keep-me', domain: 'localhost', path: '/', httpOnly: false },
  )
  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
  // Let the Host answer so the launch flow plants the real HttpOnly owner cookie, as on a
  // live desktop boot.
  hostState.release()
  await waitFor(() => window().loaded.some(url => url.includes('token=')), 'load the launch URL')
  await waitFor(() => state.cookies.some(entry => entry.name === hostAuthCookieName(appOrigin()) && entry.httpOnly === true), 'plant the HttpOnly owner cookie')
})

// The port the app wrote for its Host is the one the guard treats as the trusted origin.
const appOrigin = () => `http://127.0.0.1:${String(JSON.parse(readFileSync(join(paths.userData, 'host-port.json'), 'utf8')).port)}`

const T1 = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
const T2 = 'ZyXwVuTsQrPoNmLkJiHgFeDcBa987654'
const canvasPath = (origin, ticket, rest) => `${origin}/api/bot-canvas/${ticket}/${rest}`
const canvasDocPath = (origin, ticket, rest) => `${origin}/api/bot-canvas/doc/${ticket}/${rest}`

const mockFrame = (self, ancestors = []) => {
  let parent = null
  for (let depth = ancestors.length - 1; depth >= 0; depth -= 1) {
    parent = { url: ancestors[depth].url ?? '', origin: ancestors[depth].origin ?? '', parent }
  }
  return { url: self.url ?? '', origin: self.origin ?? '', parent }
}

const frames = (origin) => {
  const main = { url: `${origin}/`, origin, parent: null }
  const wrapper = (ticket) => ({ url: canvasPath(origin, ticket, 'entry.html'), origin: 'null' })
  return {
    main,
    outerMount: () => mockFrame({ url: '', origin: 'null' }, [main]),
    outerLoaded: (ticket) => mockFrame(wrapper(ticket), [main]),
    innerDoc: (ticket) => mockFrame(
      { url: canvasDocPath(origin, ticket, 'entry.html'), origin: 'null' },
      [wrapper(ticket), main],
    ),
  }
}

// Emits one subframe navigation event of `name` (will-frame-navigate / will-redirect) in the
// shape Electron 44 reports it: one details object, the deprecated positional url trailing.
const emitNavigation = (name, { url, frame, initiator }) => {
  let prevented = false
  const details = {
    url,
    isSameDocument: false,
    isMainFrame: false,
    frame,
    initiator,
    preventDefault() { prevented = true },
  }
  window().webContents.emit(name, details, url, false, false, 1, 1)
  return prevented
}

test('will-frame-navigate mounts the canvas wrapper only for a trusted initiator, never for /doc/ or foreign frames', async () => {
  await waitFor(() => window()?.webContents.listenerCount('will-frame-navigate') > 0, 'wire the subframe navigation guard')
  const origin = appOrigin()
  const { outerMount, innerDoc } = frames(origin)
  const trustedInitiator = { url: `${origin}/`, origin }

  // The trusted first mount of a wrapper passes; the same mount without an initiator, or
  // initiated by an opaque or foreign frame, is refused before any wrapper loads.
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasPath(origin, T1, 'entry.html'), frame: outerMount(), initiator: trustedInitiator }), false)
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasPath(origin, T1, 'entry.html'), frame: outerMount(), initiator: null }), true)
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasPath(origin, T1, 'entry.html'), frame: outerMount(), initiator: { url: '', origin: 'null' } }), true)
  // The inner document route must never be mounted directly below the app page.
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasDocPath(origin, T1, 'entry.html'), frame: outerMount(), initiator: trustedInitiator }), true)

  // Inside the document: the same-ticket inner route passes, a wrapper path of the very
  // same ticket (the re-nesting loop), a cross-ticket path and the app origin are refused.
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasDocPath(origin, T1, 'sibling.html'), frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), false)
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasPath(origin, T1, 'sibling.html'), frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true)
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasDocPath(origin, T2, 'sibling.html'), frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true)
  assert.equal(emitNavigation('will-frame-navigate', { url: `${origin}/`, frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true)
  assert.equal(emitNavigation('will-frame-navigate', { url: 'https://attacker.example/', frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true)
})

test('will-redirect answers the same subframe guard, so a redirect cannot smuggle a forbidden navigation', async () => {
  const origin = appOrigin()
  const { outerMount, innerDoc } = frames(origin)
  const trustedInitiator = { url: `${origin}/`, origin }
  const openedBefore = (state.opened ?? []).length

  // Allowed destinations pass: a same-ticket inner redirect and a trusted wrapper mount.
  assert.equal(emitNavigation('will-redirect', { url: canvasDocPath(origin, T1, 'page2.html'), frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), false)
  assert.equal(emitNavigation('will-redirect', { url: canvasPath(origin, T2, 'entry.html'), frame: outerMount(), initiator: trustedInitiator }), false)

  // Everything the frame-navigation guard refuses is refused here too, and a refused
  // subframe redirect never leaks into the system browser as an external open.
  for (const target of [
    canvasPath(origin, T1, 'entry.html'),
    canvasDocPath(origin, T2, 'entry.html'),
    `${origin}/settings`,
    'https://attacker.example/steal',
  ]) {
    assert.equal(emitNavigation('will-redirect', { url: target, frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true, target)
  }
  assert.equal((state.opened ?? []).length, openedBefore, 'a refused subframe redirect never opens externally')

  // The deprecated positional argument form still answers the same guard.
  let prevented = false
  const legacyDetails = {
    isSameDocument: false,
    isMainFrame: false,
    frame: innerDoc(T1),
    initiator: null,
    preventDefault() { prevented = true },
  }
  window().webContents.emit('will-redirect', legacyDetails, canvasDocPath(origin, T2, 'evil.html'), false, false, 1, 1)
  assert.equal(prevented, true, 'the positional url form is guarded as well')
})

test('will-redirect on the main frame follows the will-navigate rule: same origin stays, external leaves for the browser', async () => {
  const origin = appOrigin()
  const openedBefore = (state.opened ?? []).length
  const emitMainRedirect = (url) => {
    let prevented = false
    window().webContents.emit('will-redirect', {
      url,
      isSameDocument: false,
      isMainFrame: true,
      frame: null,
      initiator: null,
      preventDefault() { prevented = true },
    }, url, false, true, 0, 1)
    return prevented
  }

  assert.equal(emitMainRedirect(`${origin}/?token=refreshed`), false, 'a same-origin main-frame redirect is not navigation away')
  assert.equal(emitMainRedirect('https://external.example/'), true, 'an external main-frame redirect is refused in-app')
  await waitFor(() => (state.opened ?? []).length > openedBefore, 'open the refused redirect externally')
  assert.equal((state.opened ?? []).at(-1), 'https://external.example/')
})

test('defaultSession webRequest strips Cookie and Set-Cookie for non-Host loopback preview ports and cross-port CSRF while keeping Host cookies intact (#4011)', async () => {
  const origin = appOrigin()
  const { beforeSendHeaders, headersReceived } = session.defaultSession.webRequest
  assert.equal(typeof beforeSendHeaders, 'function', 'onBeforeSendHeaders must be wired on defaultSession')
  assert.equal(typeof headersReceived, 'function', 'onHeadersReceived must be wired on defaultSession')

  const sendHeaders = (details) => {
    let result
    beforeSendHeaders(details, (res) => { result = res })
    return result
  }
  const recvHeaders = (details) => {
    let result
    headersReceived(details, (res) => { result = res })
    return result
  }

  // Exact Host origin HTTP and WebSocket keep confirmed HttpOnly cookies (without waiting
  // for cookies.on('changed')) while stripping any forged/Partitioned same-name shadows.
  const hostPort = new URL(origin).port
  assert.deepEqual(recvHeaders({
    url: `${origin}/?token=launch`,
    responseHeaders: { 'Set-Cookie': [`dsh-auth-${hostPort}=owner-secret; Path=/; HttpOnly; SameSite=Strict`] },
  }), {})
  assert.deepEqual(sendHeaders({
    url: `${origin}/api/bot`,
    initiatorOrigin: origin,
    requestHeaders: { Cookie: `dsh-auth-${hostPort}=owner-secret`, Accept: 'application/json' },
  }), {})
  assert.deepEqual(sendHeaders({
    url: `ws://127.0.0.1:${hostPort}/ws`,
    initiatorOrigin: origin,
    requestHeaders: { Cookie: `dsh-auth-${hostPort}=owner-secret` },
  }), {})
  assert.deepEqual(sendHeaders({
    url: `${origin}/api/bot`,
    initiatorOrigin: origin,
    requestHeaders: {
      Cookie: `dsh-auth-${hostPort}=forged-chips; forged-nameless; dsh-auth-${hostPort}=owner-secret; dsh-auth-${hostPort}=owner-secret`,
      Accept: 'application/json',
    },
  }), {
    requestHeaders: {
      Cookie: `dsh-auth-${hostPort}=owner-secret`,
      Accept: 'application/json',
    },
  })

  // First iframe request, subresources, WebSocket on another loopback port, and cross-port
  // same-site CSRF from a preview iframe against the Host all have Cookie stripped:
  // everything on the Host's own hostname shares the Host's host-scoped cookie jar.
  const previewPort = hostPort === '8734' ? '8735' : '8734'
  for (const [url, initiatorOrigin] of [
    [`http://127.0.0.1:${previewPort}/preview`, origin],
    [`http://127.0.0.1:${previewPort}/api`, `http://127.0.0.1:${previewPort}`],
    [`ws://127.0.0.1:${previewPort}/hmr`, `http://127.0.0.1:${previewPort}`],
    [`${origin}/api/bot`, `http://127.0.0.1:${previewPort}`],
    // A foreign-jar page (e.g. a localhost dev server) aiming at the Host jar is stripped too.
    [`http://127.0.0.1:${previewPort}/api`, `http://localhost:${previewPort}`],
  ]) {
    const out = sendHeaders({
      url,
      initiatorOrigin,
      requestHeaders: { Cookie: `dsh-auth-${hostPort}=owner-secret`, 'X-Test': '1' },
    })
    assert.deepEqual(out, { requestHeaders: { 'X-Test': '1' } }, url)
  }

  // Hostnames with their own cookie jar are NOT stripped: `localhost` can neither read nor
  // write the Host jar (it is a separate jar even at the Host's own port), so a user's dev
  // server that signs in with cookies keeps working inside the preview.
  for (const url of [
    `http://localhost:${previewPort}/api`,
    `http://localhost:${hostPort}/api/bot`,
    `http://[::1]:${previewPort}/api`,
  ]) {
    assert.deepEqual(sendHeaders({
      url,
      initiatorOrigin: url.split('/').slice(0, 3).join('/'),
      requestHeaders: { Cookie: 'dev-session=abc', 'X-Test': '1' },
    }), {}, `foreign cookie jar keeps its cookies: ${url}`)
    assert.deepEqual(recvHeaders({
      url,
      responseHeaders: { 'Set-Cookie': ['dev-session=abc; Path=/'], 'Content-Type': ['text/html'] },
    }), {}, `foreign Set-Cookie passes through: ${url}`)
  }

  // Preview server Set-Cookie / Clear-Site-Data headers are stripped and hardened with
  // `Content-Security-Policy: worker-src 'none'` (preserving any existing CSP and leaving
  // Report-Only untouched, and covering headerless/304 responses) so Worker/SharedWorker/
  // ServiceWorker contexts cannot bypass webRequest on WebSocket upgrades.
  const outResp = recvHeaders({
    url: `http://127.0.0.1:${previewPort}/preview`,
    initiatorOrigin: origin,
    responseHeaders: {
      'Set-Cookie': [`dsh-auth-${hostPort}=forged; Path=/`],
      'Clear-Site-Data': ['"cookies"'],
      'Content-Type': ['text/html'],
    },
  })
  assert.deepEqual(outResp, {
    responseHeaders: {
      'Content-Type': ['text/html'],
      'Content-Security-Policy': ["worker-src 'none'"],
    },
  })
  assert.deepEqual(recvHeaders({
    url: `http://127.0.0.1:${previewPort}/with-csp`,
    initiatorOrigin: `http://127.0.0.1:${previewPort}`,
    responseHeaders: {
      'content-security-policy': ["default-src 'self'"],
      'Content-Security-Policy-Report-Only': ["default-src 'none'"],
    },
  }), {
    responseHeaders: {
      'content-security-policy': ["default-src 'self'", "worker-src 'none'"],
      'Content-Security-Policy-Report-Only': ["default-src 'none'"],
    },
  })
  assert.deepEqual(recvHeaders({
    url: `http://127.0.0.1:${previewPort}/304`,
    initiatorOrigin: `http://127.0.0.1:${previewPort}`,
    responseHeaders: undefined,
  }), {
    responseHeaders: {
      'Content-Security-Policy': ["worker-src 'none'"],
    },
  })
})

test('defaultSession cookie watcher evicts renderer-written non-HttpOnly Host cookies and the boot sweep removes pre-planted ones (#4011)', async () => {
  const jar = session.defaultSession.cookies
  assert.equal(typeof jar?.set, 'function', 'cookies.set must exist on defaultSession')
  assert.equal(typeof jar?.on, 'function', 'cookies.on must exist on defaultSession')
  assert.ok(jar.listenerCount('changed') > 0, 'the Host cookie watcher must be wired on defaultSession')

  // What the webRequest hooks can never see: a preview script's document.cookie write of
  // the EXACT SAME NAME as the Host's HttpOnly owner cookie (`dsh-auth`) on `Path=/api`.
  // Expiring via `cookies.set(..., expirationDate: 1)` must evict ONLY the `/api` shadow
  // while keeping the `Path=/` HttpOnly owner cookie intact (Electron's `cookies.remove`
  // prefix-matches and would wipe both).
  const ownerName = hostAuthCookieName(appOrigin())
  assert.ok(
    state.cookies.some(entry => entry.name === ownerName && (entry.path ?? '/') === '/' && entry.httpOnly === true),
    'the launch flow planted the Path=/ HttpOnly owner cookie',
  )
  const removalsBefore = state.cookieRemovals.length
  jar.emitChanged({ name: ownerName, value: 'junk', domain: '127.0.0.1', path: '/api', httpOnly: false })
  await waitFor(() => state.cookieRemovals.length > removalsBefore, 'evict the same-name Path=/api shadow')
  assert.equal(state.cookieRemovals.at(-1).name, ownerName)
  assert.equal(state.cookieRemovals.at(-1).path, '/api')
  assert.equal(state.cookieRemovals.at(-1).expirationDate, 1)
  assert.equal(state.cookies.some(entry => entry.name === ownerName && (entry.path ?? '/') === '/api'), false, 'the shadow cookie is gone')
  assert.ok(
    state.cookies.some(entry => entry.name === ownerName && (entry.path ?? '/') === '/' && entry.httpOnly === true),
    'evicting a same-name Path=/api shadow must NOT delete the Path=/ HttpOnly owner cookie',
  )

  // Foreign cookie jars (localhost can never alias into the Host jar) are untouched.
  const removalsAfterHost = state.cookieRemovals.length
  jar.emitChanged({ name: 'dev-session', value: 'abc', domain: 'localhost', path: '/', httpOnly: false })
  assert.equal(state.cookieRemovals.length, removalsAfterHost, 'localhost jar entries are never evicted')
  jar.emitChanged({ name: ownerName, value: 'x', domain: '127.0.0.1', path: '/', httpOnly: true })
  assert.equal(state.cookieRemovals.length, removalsAfterHost, 'HttpOnly Host entries are never evicted')

  // The boot sweep ran once the Host origin was resolved: the non-HttpOnly Host-jar cookie
  // planted in before() — before the watcher existed — is gone (expired by exact key),
  // while foreign-jar entries and the HttpOnly owner cookie survive untouched.
  assert.equal(
    state.cookies.some(entry => entry.name === 'dsh-auth-preplanted'),
    false,
    'the pre-planted hostile cookie did not survive the boot sweep',
  )
  assert.ok(
    state.cookieRemovals.some(removal => removal.name === 'dsh-auth-preplanted' && removal.path === '/api' && removal.expirationDate === 1),
    'the boot sweep expired the pre-planted cookie by its exact (name, domain, path) key',
  )
  assert.ok(
    state.cookies.some(entry => entry.name === 'localhost-dev'),
    'foreign-jar cookies are not the sweep\'s business',
  )
})

test('setWindowOpenHandler and did-create-window block preview iframe popups and guard temporary blank child windows against subframes (#4011)', async () => {
  const origin = appOrigin()
  const wc = window().webContents
  // Ensure mainFrame carries the loaded Host origin as in real Electron.
  wc.mainFrame.url = `${origin}/`
  wc.mainFrame.origin = origin
  wc.mainFrame.parent = null
  const handler = wc.windowOpenHandler
  assert.equal(typeof handler, 'function', 'setWindowOpenHandler must be wired on the main window')

  const hostPort = new URL(origin).port
  const previewPort = hostPort === '8734' ? '8735' : '8734'
  const previewOrigin = `http://127.0.0.1:${previewPort}`
  const previewFrame = mockFrame({ url: `${previewOrigin}/frame`, origin: previewOrigin }, [wc.mainFrame])

  // The details objects below carry the exact fields of Electron 44's HandlerDetails
  // (url, frameName, features, disposition, referrer, postBody) and nothing more: the
  // window-open handler never learns which frame initiated the popup, so the referrer is
  // its only provenance signal and the opener is verified later in did-create-window.
  const detailsOf = (url, referrerUrl, policy = 'strict-origin-when-cross-origin') => ({
    url,
    frameName: '',
    features: '',
    disposition: 'new-window',
    referrer: { url: referrerUrl, policy },
    postBody: undefined,
  })

  // 1. Preview iframe cannot reserve about:blank: foreign referrer, empty referrer, or a
  //    noreferrer popup are all denied outright, and denial never creates a window.
  const openedBefore = (state.opened ?? []).length
  assert.deepEqual(handler(detailsOf('about:blank', `${previewOrigin}/`)), { action: 'deny' })
  assert.deepEqual(handler(detailsOf('about:blank', '', 'no-referrer')), { action: 'deny' })
  // Preview iframe external popups carrying the preview's own referrer are denied too,
  // without ever reaching the OS browser.
  assert.deepEqual(handler(detailsOf('https://evil.example/phish', `${previewOrigin}/`)), { action: 'deny' })
  assert.equal((state.opened ?? []).length, openedBefore, 'denied preview popups must never open externally')

  // 1b. Accepted residue, pinned down by test: Electron 44 cannot distinguish the app's own
  //     `noopener,noreferrer` external links from the same call forged by a preview iframe,
  //     so an empty-referrer external open is handed to the OS browser (http(s) only, via
  //     openOutside) — where a link click would go anyway — but never opens an in-app window.
  const extForged = handler(detailsOf('https://evil.example/phish', '', 'no-referrer'))
  assert.deepEqual(extForged, { action: 'deny' }, 'no Electron window is ever created for external URLs')
  await waitFor(() => (state.opened ?? []).length > openedBefore, 'empty-referrer external opens reach only the OS browser')
  assert.equal((state.opened ?? []).at(-1), 'https://evil.example/phish')

  // 2. Trusted top-level app frame may reserve about:blank (DSH sign-in) and open external links.
  const blankOpen = wc.openWindow(
    detailsOf('about:blank', `${origin}/`),
    { opener: wc.mainFrame },
  )
  assert.equal(blankOpen.response.action, 'allow')
  assert.equal(blankOpen.response.overrideBrowserWindowOptions?.show, false)
  assert.equal(blankOpen.response.overrideBrowserWindowOptions?.webPreferences?.sandbox, true)
  const child = blankOpen.child
  assert.ok(child !== null && !child.isDestroyed())

  const openedBeforeTrustedExt = (state.opened ?? []).length
  const extOpen = wc.openWindow(detailsOf('https://auth.example.test/start', '', 'no-referrer'))
  assert.deepEqual(extOpen.response, { action: 'deny' })
  assert.equal(extOpen.child, null)
  await waitFor(() => (state.opened ?? []).length > openedBeforeTrustedExt, 'open trusted external link')
  assert.equal((state.opened ?? []).at(-1), 'https://auth.example.test/start')

  // 3. did-create-window destroys any child whose opener is missing or not the trusted mainFrame.
  const bogusChildNoOpener = new BrowserWindow({ show: false, opener: null, _popup: true })
  wc.emit('did-create-window', bogusChildNoOpener)
  assert.equal(bogusChildNoOpener.isDestroyed(), true, 'child window without opener must be destroyed immediately')

  const bogusChildPreviewOpener = new BrowserWindow({ show: false, opener: previewFrame, _popup: true })
  wc.emit('did-create-window', bogusChildPreviewOpener)
  assert.equal(bogusChildPreviewOpener.isDestroyed(), true, 'child window opened by preview iframe must be destroyed immediately')

  // 4. Legitimate blank child opened by mainFrame blocks nested popups, subframe navigations,
  //    and subframe redirects, while handing off main-frame navigation externally once.
  assert.deepEqual(child.webContents.windowOpenHandler({ url: 'about:blank' }), { action: 'deny' })

  const openedBeforeChild = (state.opened ?? []).length
  let subNavPrevented = false
  child.webContents.emit('will-frame-navigate', {
    url: `${previewOrigin}/bypass`,
    isMainFrame: false,
    preventDefault() { subNavPrevented = true },
  })
  assert.equal(subNavPrevented, true, 'child window must refuse subframe will-frame-navigate')
  assert.equal(child.isDestroyed(), false)

  let subRedirPrevented = false
  child.webContents.emit('will-redirect', {
    url: `${previewOrigin}/bypass-redir`,
    isMainFrame: false,
    preventDefault() { subRedirPrevented = true },
  })
  assert.equal(subRedirPrevented, true, 'child window must refuse subframe will-redirect')
  assert.equal((state.opened ?? []).length, openedBeforeChild, 'blocked child subframes must never open externally')

  // Main-frame navigation hands off externally once and destroys the temporary child.
  let mainNavPrevented = false
  child.webContents.emit('will-frame-navigate', {
    url: 'https://signin.example.test/oauth',
    isMainFrame: true,
    preventDefault() { mainNavPrevented = true },
  })
  let legacyNavPrevented = false
  child.webContents.emit('will-navigate', { preventDefault() { legacyNavPrevented = true } }, 'https://signin.example.test/oauth')
  assert.equal(mainNavPrevented, true)
  assert.equal(legacyNavPrevented, true)
  assert.equal(child.isDestroyed(), true)
  assert.equal((state.opened ?? []).length, openedBeforeChild + 1, 'external handoff must fire once')
  assert.equal((state.opened ?? []).at(-1), 'https://signin.example.test/oauth')
})

test('main window loopback preview guard enforces exact origin binding on 127.0.0.1 vs localhost (#4011)', async () => {
  const origin = appOrigin()
  const { main } = frames(origin)
  const trustedInitiator = { url: `${origin}/`, origin }
  const hostPort = new URL(origin).port
  const previewPort = hostPort === '8734' ? '8735' : '8734'

  const previewMount = mockFrame({ url: '', origin: 'null' }, [main])
  assert.equal(emitNavigation('will-frame-navigate', {
    url: `http://127.0.0.1:${previewPort}/start`,
    frame: previewMount,
    initiator: trustedInitiator,
  }), false)
  // Same-origin redirect passes; same-port hostname switch to localhost and pre-commit 302
  // back into the app origin's Canvas wrapper or Deep View HTML frame are refused.
  assert.equal(emitNavigation('will-redirect', {
    url: `http://127.0.0.1:${previewPort}/ready`,
    frame: previewMount,
    initiator: trustedInitiator,
  }), false)
  assert.equal(emitNavigation('will-redirect', {
    url: `http://localhost:${previewPort}/hijack`,
    frame: previewMount,
    initiator: trustedInitiator,
  }), true)
  assert.equal(emitNavigation('will-redirect', {
    url: canvasPath(origin, T1, 'entry.html'),
    frame: previewMount,
    initiator: trustedInitiator,
  }), true)
  assert.equal(emitNavigation('will-redirect', {
    url: `${origin}/api/bot/deep-view-html-frame.html`,
    frame: previewMount,
    initiator: trustedInitiator,
  }), true)

  // Committed preview cannot self-navigate from 127.0.0.1:<p> to localhost:<p>, while an
  // explicit trusted top-level app navigation may switch the iframe origin.
  const previewLoaded = mockFrame({ url: `http://127.0.0.1:${previewPort}/ready`, origin: `http://127.0.0.1:${previewPort}` }, [main])
  assert.equal(emitNavigation('will-frame-navigate', {
    url: `http://localhost:${previewPort}/other`,
    frame: previewLoaded,
    initiator: { url: `http://127.0.0.1:${previewPort}/ready`, origin: `http://127.0.0.1:${previewPort}` },
  }), true)
  assert.equal(emitNavigation('will-frame-navigate', {
    url: `http://localhost:${previewPort}/other`,
    frame: previewLoaded,
    initiator: trustedInitiator,
  }), false)
})

test('the app ends', async () => {
  app.quit()
})
