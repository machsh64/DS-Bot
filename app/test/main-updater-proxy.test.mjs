// On Windows and in an AppImage, electron-updater's own requests go through the app's proxy
// bridge (#3548): its session takes the bridge as a fixed proxy, its `login` event answers the
// bridge's challenge, and the bridge then follows the network setting live. The release host
// below exists only behind the OS proxy; latest.yml is the one v0.4.9 shipped.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { test } from 'node:test'
import { app, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { updater } from './helpers/fake-updater.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

Object.defineProperty(process, 'platform', { value: 'win32' })
// The OS proxy decides in `system` mode only when the launch environment names none.
for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) delete process.env[name]

const LATEST = readFileSync(new URL('./fixtures/latest-v0.4.9.yml', import.meta.url), 'utf8')
const FEED_HOST = 'updates.example.invalid'

const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server.address().port))
})
const closeServer = server => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) })

const winEvent = (win) => {
  win.webContents.mainFrame.url = win.url
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame }
}

/** One request the way Chromium sends it to an HTTP proxy, with or without credentials. */
const throughProxy = (port, url, auth) => new Promise((resolve, reject) => {
  http.get({
    host: '127.0.0.1',
    port,
    path: url,
    headers: { host: new URL(url).host, connection: 'close', ...(auth ? { 'proxy-authorization': `Basic ${Buffer.from(`${auth[0]}:${auth[1]}`).toString('base64')}` } : {}) },
  }, (res) => {
    const chunks = []
    res.on('data', chunk => chunks.push(chunk))
    res.once('end', () => resolve({ status: res.statusCode, authenticate: res.headers['proxy-authenticate'], body: Buffer.concat(chunks).toString('utf8') }))
  }).once('error', reject)
})

test('the updater session goes through the bridge, answers its challenge, and follows the setting live', async () => {
  const feedHits = []
  const feed = http.createServer((req, res) => {
    feedHits.push(req.url)
    res.writeHead(req.url === '/latest.yml' ? 200 : 404, { 'content-type': 'text/yaml' })
    res.end(req.url === '/latest.yml' ? LATEST : '')
  })
  const feedPort = await listen(feed)
  // The OS proxy: it reaches the release host, which nothing else resolves.
  const proxied = []
  const osProxy = http.createServer((req, res) => {
    proxied.push(req.url)
    const target = new URL(req.url)
    if (target.host !== FEED_HOST) { res.writeHead(502).end(); return }
    http.get({ host: '127.0.0.1', port: feedPort, path: target.pathname }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers)
      up.pipe(res)
    }).once('error', () => res.writeHead(502).end())
  })
  const osProxyPort = await listen(osProxy)
  state.resolvedProxy = url => (url.includes(FEED_HOST) ? `PROXY 127.0.0.1:${String(osProxyPort)}` : 'DIRECT')

  try {
    await startApp()
    await waitFor(() => window() !== undefined, 'open the window')
    const win = window()
    hostState.release()
    await handOff()
    await waitFor(() => updater.listenerCount('login') > 0, 'listen for the updater login')

    const bridgeUrl = new URL(hostState.envs.at(-1).HTTP_PROXY)
    const bridgePort = Number(bridgeUrl.port)
    const bridgeConfig = { mode: 'fixed_servers', proxyRules: `http=127.0.0.1:${bridgeUrl.port};https=127.0.0.1:${bridgeUrl.port}` }
    assert.deepEqual(state.partitionProxies.get('electron-updater')?.at(-1), bridgeConfig)
    assert.deepEqual(state.partitionProxies.get('default')?.at(-1), { mode: 'system' })

    // Chromium meets the bridge's Basic challenge and asks the updater for credentials.
    const challenge = await throughProxy(bridgePort, `http://${FEED_HOST}/latest.yml`)
    assert.equal(challenge.status, 407)
    assert.equal(challenge.authenticate, 'Basic realm="DS Bot"')
    const answers = []
    updater.emit('login', { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridgePort, realm: 'DS Bot' }, (...args) => answers.push(args))
    assert.deepEqual(answers, [[bridgeUrl.username, decodeURIComponent(bridgeUrl.password)]])
    const manifest = await throughProxy(bridgePort, `http://${FEED_HOST}/latest.yml`, answers[0])
    assert.equal(manifest.status, 200)
    assert.equal(manifest.body, LATEST)
    assert.deepEqual(proxied, [`http://${FEED_HOST}/latest.yml`])
    assert.deepEqual(feedHits, ['/latest.yml'])

    // A challenge from any other proxy or from an origin server (isProxy: false) is refused
    // instead of left without an answer, which would hold the check forever.
    const refused = []
    updater.emit('login', { isProxy: true, scheme: 'basic', host: '10.0.0.8', port: 3128, realm: 'corp' }, (...args) => refused.push(args))
    updater.emit('login', { isProxy: false, scheme: 'basic', host: '127.0.0.1', port: bridgePort, realm: 'DS Bot' }, (...args) => refused.push(args))
    assert.deepEqual(refused, [[], []])

    // `No proxy`: the default session goes direct, the updater stays on the bridge, its
    // pooled CONNECT tunnels are flushed via closeAllConnections(), and the bridge now goes
    // direct as well, where the release host does not resolve.
    const closesBeforeDirect = state.closedConnections?.get('electron-updater') ?? 0
    await state.ipc.get('ds-bot:proxy-set')(winEvent(win), { mode: 'direct', url: '', bypass: '' })
    assert.deepEqual(state.partitionProxies.get('default').at(-1), { mode: 'direct' })
    assert.deepEqual(state.partitionProxies.get('electron-updater').at(-1), bridgeConfig)
    assert.equal(state.closedConnections?.get('electron-updater'), closesBeforeDirect + 1)
    const direct = await throughProxy(bridgePort, `http://${FEED_HOST}/latest.yml`, answers[0])
    assert.equal(direct.status, 502)
    assert.equal(proxied.length, 1, 'the OS proxy is no longer asked')

    // Back to the system proxy: the connection pool is flushed again and the session reaches the feed.
    await state.ipc.get('ds-bot:proxy-set')(winEvent(win), { mode: 'system', url: '', bypass: '' })
    assert.deepEqual(state.partitionProxies.get('electron-updater').at(-1), bridgeConfig)
    assert.equal(state.closedConnections?.get('electron-updater'), closesBeforeDirect + 2)
    const again = await throughProxy(bridgePort, `http://${FEED_HOST}/latest.yml`, answers[0])
    assert.equal(again.status, 200)
    assert.equal(proxied.length, 2)
  } finally {
    await Promise.all([closeServer(osProxy), closeServer(feed)])
  }
})

test('the app ends cleanly', async () => {
  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
