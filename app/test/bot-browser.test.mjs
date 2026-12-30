import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { allowedNavigation, BotBrowserGuests, partitionOf, requestAllowed } from '../src/bot-browser.mjs'

const ORIGIN = 'http://127.0.0.1:43117'

test('a storage key keeps its own partition on disk', () => {
  assert.equal(partitionOf('bot:a'), partitionOf('bot:a'))
  assert.notEqual(partitionOf('bot:a'), partitionOf('bot:b'))
  assert.match(partitionOf('bot:../../x'), /^persist:ds-bot-browser-[\da-f]{32}$/u)
})

test('pages go anywhere on http(s) but the app’s own Host', () => {
  assert.equal(allowedNavigation('https://example.com/', ORIGIN), true)
  assert.equal(allowedNavigation('http://localhost:3000/', ORIGIN), true)
  assert.equal(allowedNavigation('http://192.168.1.2:43117/', ORIGIN), true)
  for (const host of ['127.0.0.1', 'localhost', 'LOCALHOST.', 'x.localhost', '[::1]', '0.0.0.0', '127.0.0.2', '[::ffff:127.0.0.1]', '127.1']) {
    assert.equal(allowedNavigation(`http://${host}:43117/`, ORIGIN), false, host)
  }
  assert.equal(allowedNavigation('https://user:pass@example.com/', ORIGIN), false)
  for (const url of [
    'file:///C:/',
    'javascript:alert(1)',
    'chrome://settings',
    'data:text/html,x',
    'not a url',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::169.254.169.254]/latest/meta-data/',
    'http://[::ffff:0:169.254.169.254]/latest/meta-data/',
    'http://[0::ffff:169.254.169.254]/latest/meta-data/',
    'http://168.63.129.16/',
    'http://[::ffff:0:168.63.129.16]/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[::100.100.100.200]/latest/meta-data/',
    'http://[fe80::1]/',
    'http://[febf::1]/',
    'http://[fd00:ec2::254]/',
    'http://[fd00:0ec2:0:0:0:0:0:254]/',
    'http://[64:ff9b::a9fe:a9fe]/latest/meta-data/',
    'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
    'http://[64:ff9b::6464:64c8]/latest/meta-data/',
    'http://[64:ff9b::a83f:8110]/',
    'http://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/',
    'http://metadata.google.internal/',
  ]) {
    assert.equal(allowedNavigation(url, ORIGIN), false, url)
  }
  for (const safeUrl of [
    'http://[fec0::1]/',
    'http://[fd00:ec2::255]/',
    'http://[::ffff:0:93.184.216.34]/',
    'http://[64:ff9b::0808:0808]/',
    'http://[64:ff9b:1::0808:0808]/',
  ]) {
    assert.equal(allowedNavigation(safeUrl, ORIGIN), true, safeUrl)
  }
})

test('a page’s requests reach the network and inert local schemes, not the Host', () => {
  assert.equal(requestAllowed('wss://example.com/socket', ORIGIN), true)
  assert.equal(requestAllowed('data:image/png;base64,AA==', ORIGIN), true)
  assert.equal(requestAllowed('blob:https://example.com/1', ORIGIN), true)
  assert.equal(requestAllowed('ws://localhost:43117/api', ORIGIN), false)
  assert.equal(requestAllowed('file:///etc/passwd', ORIGIN), false)
  assert.equal(requestAllowed('http://169.254.169.254/latest/meta-data/', ORIGIN), false)
  assert.equal(requestAllowed('http://[::ffff:169.254.169.254]/', ORIGIN), false)
  assert.equal(requestAllowed('http://[::169.254.169.254]/', ORIGIN), false)
  assert.equal(requestAllowed('http://[::ffff:0:169.254.169.254]/', ORIGIN), false)
  assert.equal(requestAllowed('http://[fd00:0ec2:0:0:0:0:0:254]/', ORIGIN), false)
  assert.equal(requestAllowed('http://[64:ff9b::a9fe:a9fe]/', ORIGIN), false)
  assert.equal(requestAllowed('http://[64:ff9b:1::a9fe:a9fe]/', ORIGIN), false)
  assert.equal(requestAllowed('http://[64:ff9b::0808:0808]/', ORIGIN), true)
  assert.equal(requestAllowed('ws://metadata.google.internal/ws', ORIGIN), false)
})

function fakeElectron() {
  const sessions = new Map()
  const session = {
    fromPartition(name) {
      if (!sessions.has(name)) {
        const storage = Object.assign(new EventEmitter(), {
          name, cleared: 0,
          setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {}, setDisplayMediaRequestHandler() {},
          webRequest: {
            onBeforeRequest(handler) { storage.beforeRequest = handler },
            onHeadersReceived(handler) { storage.headersReceived = handler },
          },
          async clearStorageData() { storage.cleared += 1 },
          async clearCache() {},
        })
        sessions.set(name, storage)
      }
      return sessions.get(name)
    },
  }
  const owner = Object.assign(new EventEmitter(), { sent: [], isDestroyed: () => false, send(channel, value) { this.sent.push([channel, value]) } })
  return { session, sessions, owner, window: { webContents: owner } }
}

function fakeGuest(url) {
  return Object.assign(new EventEmitter(), {
    url, closed: false,
    getURL() { return this.url },
    isDestroyed() { return this.closed },
    close() { this.closed = true; this.emit('destroyed') },
    setWindowOpenHandler(handler) { this.openHandler = handler },
  })
}

function attach(owner, src, partition) {
  const event = { prevented: false, preventDefault() { this.prevented = true } }
  const preferences = { preload: 'evil.js', nodeIntegration: true, disablePopups: false }
  owner.emit('will-attach-webview', event, preferences, { src, partition })
  return { event, preferences }
}

test('only a leased webview attaches, with fixed preferences, and its new windows become tab requests', async () => {
  const electron = fakeElectron()
  const guests = new BotBrowserGuests({ session: electron.session, origin: () => ORIGIN, devTools: false })
  guests.bind(electron.window)
  const { lease, partition } = guests.acquire(electron.owner, 'bot:a')
  assert.equal(partition, partitionOf('bot:a'))
  // Every request of the partition goes through the policy.
  const decided = []
  electron.sessions.get(partition).beforeRequest({ url: 'http://localhost:43117/' }, value => decided.push(value.cancel))
  assert.deepEqual(decided, [true])

  assert.equal(attach(electron.owner, 'about:blank#unknown', partition).event.prevented, true)
  assert.equal(attach(electron.owner, `about:blank#${lease}`, 'persist:other').event.prevented, true)
  const { event, preferences } = attach(electron.owner, `about:blank#${lease}`, partition)
  assert.equal(event.prevented, false)
  assert.equal(preferences.preload, undefined)
  assert.equal(preferences.nodeIntegration, false)
  assert.equal(preferences.sandbox, true)
  assert.equal(preferences.partition, partition)
  // A lease attaches once.
  assert.equal(attach(electron.owner, `about:blank#${lease}`, partition).event.prevented, true)

  const guest = fakeGuest(`about:blank#${lease}`)
  electron.owner.emit('did-attach-webview', {}, guest)
  guest.emit('dom-ready')
  assert.deepEqual(guest.openHandler({ url: 'https://example.com/next' }), { action: 'deny' })
  assert.deepEqual(guest.openHandler({ url: `${ORIGIN}/` }), { action: 'deny' })
  assert.deepEqual(electron.owner.sent, [['ds-bot:browser-open-requested', { lease, url: 'https://example.com/next' }]])

  const navigation = { isMainFrame: true, url: `${ORIGIN}/api`, prevented: false, preventDefault() { this.prevented = true } }
  guest.emit('will-frame-navigate', navigation)
  assert.equal(navigation.prevented, true)

  await guests.forget(electron.owner, 'bot:a')
  assert.equal(guest.closed, true)
  assert.equal(electron.sessions.get(partition).cleared, 1)
  assert.throws(() => guests.acquire(electron.owner, ''), /storage key/u)
})

test('a guest without a lease is closed, and a lease of another window is not released', async () => {
  const electron = fakeElectron()
  const guests = new BotBrowserGuests({ session: electron.session, origin: () => ORIGIN, devTools: false })
  guests.bind(electron.window)
  const stray = fakeGuest('about:blank#nope')
  electron.owner.emit('did-attach-webview', {}, stray)
  stray.emit('dom-ready')
  assert.equal(stray.closed, true)
  const { lease } = guests.acquire(electron.owner, 'bot:a')
  await assert.rejects(guests.release({}, lease), /another window/u)
})

test('guest network guards block hostnames resolving to cloud metadata via Electron resolveHost/lookup with bounded timeouts and no poisoned dedup', async () => {
  const electron = fakeElectron()
  const lookup = async (host) => {
    if (host === 'rebind-meta.example') return [{ address: '169.254.169.254', family: 4 }]
    if (host === 'rebind-ali.example') return [{ address: '100.100.100.200', family: 4 }]
    if (host === 'rebind-meta6.example') return [{ address: 'fd00:ec2::254', family: 6 }]
    return [{ address: '93.184.216.34', family: 4 }]
  }
  const guests = new BotBrowserGuests({ session: electron.session, origin: () => ORIGIN, devTools: false, lookup })
  const { partition } = guests.acquire(electron.owner, 'bot:a')
  const storage = electron.sessions.get(partition)
  const askBefore = details => new Promise(resolve => storage.beforeRequest(details, resolve))

  assert.deepEqual(await askBefore({ url: 'http://rebind-meta.example/latest/meta-data/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askBefore({ url: 'http://rebind-ali.example/latest/meta-data/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askBefore({ url: 'wss://rebind-meta6.example/ws', resourceType: 'webSocket' }), { cancel: true })
  assert.deepEqual(await askBefore({ url: 'https://example.com/', resourceType: 'mainFrame' }), { cancel: false })
  assert.deepEqual(await askBefore({ url: 'http://localhost:5173/', resourceType: 'mainFrame' }), { cancel: false })

  // Uses Electron's native storage.resolveHost(host) contract when no custom lookup is injected.
  const nativeElectron = fakeElectron()
  const nativeGuests = new BotBrowserGuests({ session: nativeElectron.session, origin: () => ORIGIN, devTools: false })
  const { partition: pNative } = nativeGuests.acquire(nativeElectron.owner, 'bot:native')
  const nativeStorage = nativeElectron.sessions.get(pNative)
  nativeStorage.resolveHost = async (host) => (host === 'meta-native.example'
    ? { endpoints: [{ address: '169.254.169.254', family: 'ipv4' }] }
    : { endpoints: [{ address: '93.184.216.34', family: 'ipv4' }] })
  const askNative = details => new Promise(resolve => nativeStorage.beforeRequest(details, resolve))
  assert.deepEqual(await askNative({ url: 'https://meta-native.example/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askNative({ url: 'https://safe-native.example/', resourceType: 'mainFrame' }), { cancel: false })

  // Concurrent in-flight subresources coalesce to one DNS lookup, while subsequent requests
  // re-verify fresh DNS (no stale positive cache) and DNS failures fail closed.
  let count = 0
  let releaseFirstLookup
  const firstLookupBlocked = new Promise(resolve => { releaseFirstLookup = resolve })
  const countingLookup = async (host) => {
    if (host === 'broken-dns.example') throw Object.assign(new Error('SERVFAIL'), { code: 'SERVFAIL' })
    count += 1
    if (count === 1) await firstLookupBlocked
    return [{ address: '93.184.216.34', family: 4 }]
  }
  const freshGuests = new BotBrowserGuests({ session: electron.session, origin: () => ORIGIN, devTools: false, lookup: countingLookup })
  const { partition: p2 } = freshGuests.acquire(electron.owner, 'bot:b')
  const askBefore2 = details => new Promise(resolve => electron.sessions.get(p2).beforeRequest(details, resolve))
  const inflightA = askBefore2({ url: 'https://cdn.example/a.js', resourceType: 'script' })
  const inflightB = askBefore2({ url: 'https://cdn.example/b.js', resourceType: 'script' })
  releaseFirstLookup()
  assert.deepEqual(await Promise.all([inflightA, inflightB]), [{ cancel: false }, { cancel: false }])
  assert.equal(count, 1, 'concurrent in-flight subresources on the same host share one DNS lookup')
  assert.deepEqual(await askBefore2({ url: 'https://cdn.example/c.css', resourceType: 'stylesheet' }), { cancel: false })
  assert.equal(count, 2, 'subsequent subresources re-verify DNS fresh instead of reusing a stale cache')
  assert.deepEqual(await askBefore2({ url: 'https://broken-dns.example/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askBefore2({ url: 'https://broken-dns.example/a.js', resourceType: 'script' }), { cancel: true })

  // When Electron routes a URL through a configured proxy (e.g. DS Bot's IP-pinned proxyBridge or
  // a corporate remote-DNS proxy), onBeforeRequest checks resolveProxy first and does NOT trigger
  // leaking/redundant local DNS queries, while literal metadata targets stay blocked by requestAllowed.
  const proxyElectron = fakeElectron()
  let proxyDnsCalls = 0
  const proxyLookup = async (host) => {
    proxyDnsCalls += 1
    if (host === 'rebind-meta.example') return [{ address: '169.254.169.254', family: 4 }]
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  }
  const proxyGuests = new BotBrowserGuests({ session: proxyElectron.session, origin: () => ORIGIN, devTools: false, lookup: proxyLookup })
  const { partition: p3 } = proxyGuests.acquire(proxyElectron.owner, 'bot:c')
  const proxyStorage = proxyElectron.sessions.get(p3)
  proxyStorage.resolveProxy = async (url) => (url.includes('direct-only.example') || url.includes('rebind-meta.example') ? 'DIRECT' : 'PROXY corp-proxy.local:8080')
  const askProxy = details => new Promise(resolve => proxyStorage.beforeRequest(details, resolve))
  assert.deepEqual(await askProxy({ url: 'https://intranet.corp/dashboard', resourceType: 'mainFrame' }), { cancel: false })
  assert.deepEqual(await askProxy({ url: 'https://intranet.corp/app.js', resourceType: 'script' }), { cancel: false })
  assert.equal(proxyDnsCalls, 0, 'proxied routes must not perform unconditional local DNS lookups')
  assert.deepEqual(await askProxy({ url: 'http://169.254.169.254/latest/meta-data/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askProxy({ url: 'http://100.100.100.200/latest/meta-data/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askProxy({ url: 'https://direct-only.example/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askProxy({ url: 'https://rebind-meta.example/', resourceType: 'mainFrame' }), { cancel: true })
  assert.equal(proxyDnsCalls, 2)

  // Slow/hanging local DNS must hit the bounded timeout: proxied routes (even when resolveProxy
  // itself takes >250ms within dnsTimeoutMs) proceed without triggering local DNS, slow DIRECT
  // routes get independent resolveProxy + DNS budgets, and hanging direct routes fail closed promptly.
  const slowElectron = fakeElectron()
  let slowDnsCalls = 0
  const hangingLookup = (host) => {
    slowDnsCalls += 1
    if (host === 'direct-healthy-slow.example') {
      return new Promise(resolve => setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 220))
    }
    return new Promise(() => {})
  }
  const slowGuests = new BotBrowserGuests({
    session: slowElectron.session,
    origin: () => ORIGIN,
    devTools: false,
    lookup: hangingLookup,
    dnsTimeoutMs: 400,
  })
  const { partition: p4 } = slowGuests.acquire(slowElectron.owner, 'bot:d')
  const slowStorage = slowElectron.sessions.get(p4)
  slowStorage.resolveProxy = async (url) => {
    if (url.includes('direct-slow.example')) return 'DIRECT'
    if (url.includes('direct-healthy-slow.example')) {
      await new Promise(resolve => setTimeout(resolve, 260))
      return 'DIRECT'
    }
    await new Promise(resolve => setTimeout(resolve, 280))
    return 'PROXY corp-proxy.local:8080'
  }
  const askSlow = details => new Promise(resolve => slowStorage.beforeRequest(details, resolve))
  const started = Date.now()
  assert.deepEqual(await askSlow({ url: 'https://proxy-slow.corp/', resourceType: 'mainFrame' }), { cancel: false })
  assert.equal(slowDnsCalls, 0, 'slow (>250ms) resolveProxy returning a proxy must not misclassify as DIRECT or call local DNS')
  assert.deepEqual(await askSlow({ url: 'https://direct-healthy-slow.example/', resourceType: 'mainFrame' }), { cancel: false }, 'resolveProxy latency must not starve healthy DNS lookup')
  assert.deepEqual(await askSlow({ url: 'https://direct-slow.example/', resourceType: 'mainFrame' }), { cancel: true })
  assert.ok(Date.now() - started < 1600, 'bounded DNS timeout must prevent hanging on unreachable local DNS')

  // A hung storage.resolveProxy must fail closed within dnsTimeoutMs (never forge DIRECT),
  // and a timed-out subresource DNS entry must be evicted from inflightDns so later retries succeed.
  const recoverElectron = fakeElectron()
  let attempts = 0
  const recoverLookup = async (host) => {
    if (host === 'flaky.example') {
      attempts += 1
      if (attempts === 1) return new Promise(() => {})
      return [{ address: '93.184.216.34', family: 4 }]
    }
    return [{ address: '93.184.216.34', family: 4 }]
  }
  const recoverGuests = new BotBrowserGuests({
    session: recoverElectron.session,
    origin: () => ORIGIN,
    devTools: false,
    lookup: recoverLookup,
    dnsTimeoutMs: 30,
  })
  const { partition: p5 } = recoverGuests.acquire(recoverElectron.owner, 'bot:e')
  const recoverStorage = recoverElectron.sessions.get(p5)
  recoverStorage.resolveProxy = (url) => (url.includes('hung-pac.example') ? new Promise(() => {}) : Promise.resolve('DIRECT'))
  const askRecover = details => new Promise(resolve => recoverStorage.beforeRequest(details, resolve))
  const t0 = Date.now()
  assert.deepEqual(await askRecover({ url: 'https://hung-pac.example/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askRecover({ url: 'https://flaky.example/a.js', resourceType: 'script' }), { cancel: true })
  assert.deepEqual(await askRecover({ url: 'https://flaky.example/b.js', resourceType: 'script' }), { cancel: false })
  assert.equal(attempts, 2, 'timed-out inflight DNS entry must clear so subsequent subresource retries cleanly')
  assert.ok(Date.now() - t0 < 500, 'hung resolveProxy must fail closed within bounded timeout')

  // First navigation must wait for async configureSession (setProxy) readiness, fail closed if
  // configureSession rejects, and retry cleanly on the next request.
  const gateElectron = fakeElectron()
  let releaseConfigure
  let configureCalls = 0
  let failConfigure = false
  const gatedGuests = new BotBrowserGuests({
    session: gateElectron.session,
    origin: () => ORIGIN,
    devTools: false,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    configureSession: () => {
      configureCalls += 1
      if (failConfigure) return Promise.reject(new Error('setProxy failed'))
      return new Promise(resolve => { releaseConfigure = resolve })
    },
  })
  const { partition: p6 } = gatedGuests.acquire(gateElectron.owner, 'bot:f')
  const gateStorage = gateElectron.sessions.get(p6)
  let firstSettled = false
  const firstReq = new Promise(resolve => gateStorage.beforeRequest({ url: 'https://example.com/', resourceType: 'mainFrame' }, value => {
    firstSettled = true
    resolve(value)
  }))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(firstSettled, false, 'first network request must wait for configureSession to complete')
  releaseConfigure()
  assert.deepEqual(await firstReq, { cancel: false })
  assert.equal(configureCalls, 1)

  const failElectron = fakeElectron()
  failConfigure = true
  let failCalls = 0
  const failingGuests = new BotBrowserGuests({
    session: failElectron.session,
    origin: () => ORIGIN,
    devTools: false,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    configureSession: async () => {
      failCalls += 1
      if (failCalls === 1) throw new Error('setProxy rejected')
    },
  })
  const { partition: p7 } = failingGuests.acquire(failElectron.owner, 'bot:g')
  const failStorage = failElectron.sessions.get(p7)
  const askFail = details => new Promise(resolve => failStorage.beforeRequest(details, resolve))
  assert.deepEqual(await askFail({ url: 'https://example.com/', resourceType: 'mainFrame' }), { cancel: true })
  assert.deepEqual(await askFail({ url: 'https://example.com/', resourceType: 'mainFrame' }), { cancel: false })
  assert.equal(failCalls, 2, 'failed configureSession must fail closed and retry on the next request')
})
