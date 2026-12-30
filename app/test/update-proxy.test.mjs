// The update check where the release host is reachable only through a proxy (#3548): it goes
// through the app's proxy bridge, which picks the OS proxy the way Chromium resolves it, and a
// refused, stalled or missing proxy fails the check visibly without leaking a credential.
// The release list is a recorded answer of the GitHub API (test/fixtures/github-releases.json);
// the release host is a `.invalid` name, so a request that skipped the proxy cannot resolve it.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { lookup as defaultDnsLookup } from 'node:dns/promises'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createProxyBridge } from '../src/proxy-bridge.mjs'
import { watchReleases } from '../src/updates.mjs'

const execFileAsync = promisify(execFile)

const RELEASES = readFileSync(new URL('./fixtures/github-releases.json', import.meta.url), 'utf8')
const RELEASE_HOST = 'api.github.invalid'
const RELEASES_PATH = '/repos/Fei-Craft/DS-Bot/releases?per_page=100'
// The version the report came from.
const CURRENT = '0.4.2'
const DEB = version => `DS-Bot-${version}-linux-amd64.deb`
const NO_ENV_PROXY = () => ({ http: null, https: null, noProxy: '' })
// Hermetic RFC 2606 `.invalid` NXDOMAIN resolver so tests remain deterministic even on
// machines running fake-IP TUN DNS (e.g. Clash/Surge returning 198.18.0.0/15 for `.invalid`).
const NO_LOCAL_INVALID_DNS = async (host, opts) => {
  if (host === RELEASE_HOST || String(host).endsWith('.invalid')) {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${String(host)}`), { code: 'ENOTFOUND' })
  }
  return defaultDnsLookup(host, opts)
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function closeServer(server) {
  server.closeAllConnections?.()
  return new Promise(resolve => server.close(() => resolve()))
}

const capture = () => {
  const lines = []
  const add = (...args) => { lines.push(args.map(String).join(' ')) }
  return { lines, info: add, warn: add, error: add }
}

const bridgeAuth = bridge => `Basic ${Buffer.from(`${new URL(bridge.proxyUrl).username}:${new URL(bridge.proxyUrl).password}`).toString('base64')}`

/** The release API: the recorded list at its path, a 404 elsewhere. */
function releaseHandler(seen) {
  return (req, res) => {
    seen.push({ url: req.url, host: req.headers.host, accept: req.headers.accept, userAgent: req.headers['user-agent'] })
    if (req.url !== RELEASES_PATH) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(RELEASES)
  }
}

/**
 * A real HTTP proxy: absolute-form requests and CONNECT tunnels, the way a local proxy client
 * answers on 127.0.0.1. It reaches a host only through `routes` ("host:port" → local port), so
 * the release host exists only behind it. `auth` makes it ask for these credentials; `stall`
 * makes it accept connections and never answer.
 */
async function createUpstreamProxy({ routes, auth = null, stall = false }) {
  const seen = []
  const sockets = new Set()
  if (stall) {
    const silent = net.createServer((socket) => {
      seen.push('connection')
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.on('error', () => socket.destroy())
      socket.resume()
    })
    const port = await listen(silent)
    return { port, seen, close: async () => { for (const socket of sockets) socket.destroy(); await closeServer(silent) } }
  }
  const expected = auth ? `Basic ${Buffer.from(auth).toString('base64')}` : null
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    if (expected && req.headers['proxy-authorization'] !== expected) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="upstream"' }).end()
      return
    }
    const target = new URL(req.url)
    const port = routes[`${target.hostname}:${target.port || '80'}`]
    if (port === undefined) { res.writeHead(502).end(); return }
    const headers = { ...req.headers }
    delete headers['proxy-authorization']
    const up = http.request({ host: '127.0.0.1', port, method: req.method, path: `${target.pathname}${target.search}`, headers }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    up.on('error', () => { if (!res.headersSent) res.writeHead(502).end() })
    req.pipe(up)
  })
  server.on('connect', (req, client, head) => {
    sockets.add(client)
    client.once('close', () => sockets.delete(client))
    client.on('error', () => client.destroy())
    seen.push(`CONNECT ${req.url}`)
    if (expected && req.headers['proxy-authorization'] !== expected) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="upstream"\r\n\r\n')
      return
    }
    const port = routes[req.url]
    if (port === undefined) { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return }
    const up = net.connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) up.write(head)
      client.pipe(up)
      up.pipe(client)
    })
    sockets.add(up)
    up.once('close', () => sockets.delete(up))
    up.on('error', () => client.destroy())
    client.on('close', () => up.destroy())
  })
  const port = await listen(server)
  return {
    port,
    seen,
    close: async () => { for (const socket of sockets) socket.destroy(); await closeServer(server) },
  }
}

/** Run one check the way the About row does and wait until it settles. */
async function checkOnce(watcher) {
  watcher.check()
  return watcher.latest()
}

test('an update check that only the proxy can reach finds the release through the bridge; the direct route fails', async () => {
  const hits = []
  const api = http.createServer(releaseHandler(hits))
  const apiPort = await listen(api)
  const upstream = await createUpstreamProxy({ routes: { [`${RELEASE_HOST}:80`]: apiPort } })
  const bridgeLog = capture()
  // System mode with nothing in the environment: the OS proxy decides, as resolveProxy() answers it.
  const lookups = []
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),
    resolveSystemProxy: async (url) => { lookups.push(url); return `PROXY 127.0.0.1:${String(upstream.port)}` },
    getEnvProxy: NO_ENV_PROXY,
    dnsLookup: NO_LOCAL_INVALID_DNS,
    log: bridgeLog,
  })
  const feed = `http://${RELEASE_HOST}${RELEASES_PATH}`
  try {
    const log = capture()
    const watcher = watchReleases({ current: CURRENT, arch: 'x64', fetch: bridge.createFetch(), feed, log, asset: DEB, autoUpdate: false, channel: 'stable', ask: () => Promise.resolve(false), open: () => {} })
    const found = await checkOnce(watcher)
    assert.equal(found?.version, '0.4.9')
    assert.equal(found?.page, 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.9')
    assert.match(found?.notes ?? '', /Removed paused-work confirmation cards/u)
    assert.equal(watcher.state().phase, 'available')
    assert.deepEqual(log.lines, ['DS Bot: update 0.4.9 available'])
    // The request left through the OS proxy, for the release host, as the app sends it.
    assert.ok(upstream.seen.some(line => line.includes(`${RELEASE_HOST}:80`) || line.includes(`${RELEASE_HOST}/`)), upstream.seen.join('\n'))
    assert.ok(lookups.some(url => url.includes(RELEASE_HOST)))
    assert.equal(hits.length, 1)
    assert.equal(hits[0].url, RELEASES_PATH)
    assert.equal(hits[0].userAgent, `DS-Bot/${CURRENT}`)
    assert.equal(hits[0].accept, 'application/vnd.github+json')
    watcher.stop()

    // The route of 0.4.2 on macOS and in a Linux deb: Node's own fetch, which no proxy reaches.
    const directLog = capture()
    const direct = watchReleases({ current: CURRENT, arch: 'x64', fetch: globalThis.fetch, feed, log: directLog, asset: DEB, autoUpdate: false, channel: 'stable', ask: () => Promise.resolve(false), open: () => {} })
    assert.equal(await checkOnce(direct), null)
    assert.equal(direct.state().phase, 'failed')
    assert.match(directLog.lines.join('\n'), /^DS Bot: update check failed: /u)
    assert.equal(hits.length, 1, 'the direct check never reached the release host')
    direct.stop()
    assert.deepEqual(bridgeLog.lines, [])
  } finally {
    await bridge.close()
    await upstream.close()
    await closeServer(api)
  }
})

test('a refused, stalled or missing proxy fails the check cleanly, leaks no credential, and the next check runs', async () => {
  const hits = []
  const api = http.createServer(releaseHandler(hits))
  const apiPort = await listen(api)
  const routes = { [`${RELEASE_HOST}:80`]: apiPort }
  const refusing = await createUpstreamProxy({ routes, auth: 'bob:the-right-one' })
  const stalled = await createUpstreamProxy({ routes, stall: true })
  // A port that nothing listens on any more.
  const gone = await createUpstreamProxy({ routes })
  const gonePort = gone.port
  await gone.close()

  const userSecret = 'pa55-for-the-proxy'
  let prefs = { mode: 'custom', url: `http://alice:${userSecret}@127.0.0.1:${String(refusing.port)}`, bypass: '' }
  const bridgeLog = capture()
  const bridge = await createProxyBridge({
    getPrefs: () => prefs,
    resolveSystemProxy: async () => `PROXY 127.0.0.1:${String(gonePort)}`,
    getEnvProxy: NO_ENV_PROXY,
    dnsLookup: NO_LOCAL_INVALID_DNS,
    log: bridgeLog,
    timeoutMs: 400,
    badGatewayLogWindowMs: 0,
  })
  const bridgeSecret = new URL(bridge.proxyUrl).password
  const log = capture()
  const watcher = watchReleases({ current: CURRENT, arch: 'x64', fetch: bridge.createFetch({ headersTimeoutMs: 400 }), feed: `http://${RELEASE_HOST}${RELEASES_PATH}`, log, asset: DEB, autoUpdate: false, channel: 'stable', ask: () => Promise.resolve(false), open: () => {} })
  const failedCheck = async (what) => {
    const started = Date.now()
    assert.equal(await checkOnce(watcher), null, what)
    assert.equal(watcher.state().phase, 'failed', what)
    assert.ok(Date.now() - started < 5_000, `${what}: the check must fail within the bridge's timeout, not hang`)
  }
  try {
    // The proxy turns the user's credentials down.
    await failedCheck('refused credentials')
    assert.ok(refusing.seen.length > 0, 'the bridge offered the credentials to the proxy')

    // The proxy accepts the connection and never answers.
    prefs = { mode: 'custom', url: `http://127.0.0.1:${String(stalled.port)}`, bypass: '' }
    await failedCheck('stalled proxy')

    // The OS proxy is down.
    prefs = { mode: 'system', url: '', bypass: '' }
    await failedCheck('proxy down')

    assert.equal(hits.length, 0)
    const everything = [...log.lines, ...bridgeLog.lines].join('\n')
    assert.ok(log.lines.length >= 3 && log.lines.every(line => line.startsWith('DS Bot: update check failed: ')), everything)
    assert.ok(!everything.includes(userSecret), 'the proxy password stays out of the log')
    assert.ok(!everything.includes(bridgeSecret), 'the bridge secret stays out of the log')
    assert.ok(!everything.includes('alice'), 'the proxy user stays out of the log')

    // The proxy answers again: the same watcher checks anew instead of staying stuck.
    prefs = { mode: 'custom', url: `http://bob:the-right-one@127.0.0.1:${String(refusing.port)}`, bypass: '' }
    const found = await checkOnce(watcher)
    assert.equal(found?.version, '0.4.9')
    assert.equal(watcher.state().phase, 'available')
  } finally {
    watcher.stop()
    await bridge.close()
    await Promise.all([refusing.close(), stalled.close(), closeServer(api)])
  }
})

test('Electron sessions reach the bridge as a fixed proxy and answer only its own challenge', async () => {
  const hits = []
  const api = http.createServer(releaseHandler(hits))
  const apiPort = await listen(api)
  const upstream = await createUpstreamProxy({ routes: { [`${RELEASE_HOST}:80`]: apiPort } })
  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),
    resolveSystemProxy: async () => `PROXY 127.0.0.1:${String(upstream.port)}`,
    getEnvProxy: NO_ENV_PROXY,
    dnsLookup: NO_LOCAL_INVALID_DNS,
  })
  try {
    const port = String(bridge.port)
    assert.deepEqual(bridge.sessionProxy(), { mode: 'fixed_servers', proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port}` })

    // What Chromium does for electron-updater: the request without credentials meets a Basic
    // challenge, the `login` event supplies the credentials, and the request goes again.
    const challenge = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: bridge.port, path: `http://${RELEASE_HOST}${RELEASES_PATH}`, headers: { host: RELEASE_HOST } }, (res) => {
        res.resume()
        resolve({ status: res.statusCode, authenticate: res.headers['proxy-authenticate'] })
      }).once('error', reject)
    })
    assert.deepEqual(challenge, { status: 407, authenticate: 'Basic realm="DS Bot"' })
    const authInfo = { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.port, realm: 'DS Bot' }
    const creds = bridge.answerLogin(authInfo)
    assert.equal(`Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`, bridgeAuth(bridge))
    const answer = await new Promise((resolve, reject) => {
      http.get({
        host: '127.0.0.1',
        port: bridge.port,
        path: `http://${RELEASE_HOST}${RELEASES_PATH}`,
        headers: { host: RELEASE_HOST, 'proxy-authorization': `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}` },
      }, (res) => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      }).once('error', reject)
    })
    assert.equal(answer.status, 200)
    assert.equal(JSON.parse(answer.body)[0].tag_name, 'v0.4.9')
    assert.ok(upstream.seen.some(line => line.includes(RELEASE_HOST)))

    // Another proxy's challenge, a server's challenge, wrong scheme/realm, non-127.0.0.1 loopback
    // spellings, and a bracketed loopback form on another port get nothing from the bridge.
    // The dedicated guest listener gets its own distinct secret (never reusing the trusted secret).
    const otherPort = Math.max(bridge.port, bridge.guestPort) + 1
    const guestCreds = bridge.answerLogin({ ...authInfo, port: bridge.guestPort })
    assert.ok(guestCreds && guestCreds.password !== creds.password)
    assert.equal(bridge.answerLogin({ ...authInfo, port: otherPort }), null)
    assert.equal(bridge.answerLogin({ ...authInfo, host: '[127.0.0.1]', port: otherPort }), null)
    assert.equal(bridge.answerLogin({ ...authInfo, host: 'localhost' }), null)
    assert.equal(bridge.answerLogin({ ...authInfo, host: '[::1]' }), null)
    assert.equal(bridge.answerLogin({ ...authInfo, host: '10.0.0.8' }), null)
    assert.equal(bridge.answerLogin({ ...authInfo, scheme: 'digest' }), null)
    assert.equal(bridge.answerLogin({ ...authInfo, realm: 'Other' }), null)
    assert.equal(bridge.answerLogin({ ...authInfo, isProxy: false }), null)
    assert.equal(bridge.answerLogin(undefined), null)
  } finally {
    await bridge.close()
    assert.equal(bridge.sessionProxy(), null)
    assert.equal(bridge.answerLogin({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: bridge.port, realm: 'DS Bot' }), null)
    await upstream.close()
    await closeServer(api)
  }
})

// A throwaway self-signed certificate for one DNS name, made with node:crypto alone.
function createSelfSignedCert(hostname) {
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts)
    const size = body.length < 128 ? Buffer.from([body.length])
      : body.length < 256 ? Buffer.from([0x81, body.length])
        : Buffer.from([0x82, body.length >> 8, body.length & 0xff])
    return Buffer.concat([Buffer.from([tag]), size, body])
  }
  const oid = bytes => der(0x06, Buffer.from(bytes))
  const ecdsaSha256 = oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])
  const commonName = oid([0x55, 0x04, 0x03])
  const subjectAltName = oid([0x55, 0x1d, 0x11])
  const basicConstraints = oid([0x55, 0x1d, 0x13])
  const utcTime = date => der(0x17, Buffer.from(`${date.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`))
  const pem = (label, bytes) => `-----BEGIN ${label}-----\n${bytes.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const name = der(0x30, der(0x31, der(0x30, commonName, der(0x0c, Buffer.from(hostname)))))
  const now = Date.now()
  const extensions = der(0xa3, der(0x30,
    // GeneralName [2] dNSName
    der(0x30, subjectAltName, der(0x04, der(0x30, der(0x82, Buffer.from(hostname))))),
    der(0x30, basicConstraints, der(0x01, Buffer.from([0xff])), der(0x04, der(0x30, der(0x01, Buffer.from([0xff]))))),
  ))
  const tbs = der(0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    der(0x30, ecdsaSha256),
    name,
    der(0x30, utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 2 * 86_400_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  )
  const signature = sign('sha256', tbs, privateKey)
  const certificate = der(0x30, tbs, der(0x30, ecdsaSha256), der(0x03, Buffer.concat([Buffer.from([0]), signature])))
  return { cert: pem('CERTIFICATE', certificate), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
}

test('the macOS updater reads the release API over HTTPS through the bridge and the OS proxy', async () => {
  // Node reads NODE_EXTRA_CA_CERTS at start, so the check runs in a child that trusts the
  // test certificate of the release host; TLS is verified end to end through both tunnels.
  const { key, cert } = createSelfSignedCert(RELEASE_HOST)
  const hits = []
  const servernames = []
  const api = https.createServer({ key, cert }, (req, res) => {
    servernames.push(req.socket.servername)
    releaseHandler(hits)(req, res)
  })
  const apiPort = await listen(api)
  const upstream = await createUpstreamProxy({ routes: { [`${RELEASE_HOST}:443`]: apiPort } })
  const dir = mkdtempSync(join(tmpdir(), 'dsb-update-proxy-'))
  try {
    writeFileSync(join(dir, 'ca.pem'), cert)
    const probe = join(dir, 'probe.mjs')
    writeFileSync(probe, [
      `import { lookup as defaultDnsLookup } from 'node:dns/promises'`,
      `import { createProxyBridge } from ${JSON.stringify(new URL('../src/proxy-bridge.mjs', import.meta.url).href)}`,
      `import { createMacUpdater } from ${JSON.stringify(new URL('../src/mac-updater.mjs', import.meta.url).href)}`,
      'const bridge = await createProxyBridge({',
      "  getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),",
      `  resolveSystemProxy: async () => 'PROXY 127.0.0.1:${String(upstream.port)}',`,
      "  getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),",
      `  dnsLookup: async (host, opts) => (host === ${JSON.stringify(RELEASE_HOST)} || String(host).endsWith('.invalid')) ? Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })) : defaultDnsLookup(host, opts),`,
      '})',
      'try {',
      `  const updater = createMacUpdater({ current: ${JSON.stringify(CURRENT)}, arch: 'arm64', appPath: '/Applications/DS Bot.app', stagingRoot: ${JSON.stringify(join(dir, 'staging'))}, fetch: bridge.createFetch(), log: { info() {}, error() {} }, quit() {}, onWillQuit() {} })`,
      '  updater.on("error", () => {})',
      '  updater.autoDownload = false',
      `  updater.setFeedURL(${JSON.stringify(`https://${RELEASE_HOST}${RELEASES_PATH}`)})`,
      '  const result = await updater.checkForUpdates()',
      '  process.stdout.write(JSON.stringify({ available: result.isUpdateAvailable, version: result.updateInfo.version }))',
      '} finally {',
      '  await bridge.close()',
      '}',
    ].join('\n'))
    const { stdout } = await execFileAsync(process.execPath, [probe], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem') },
      timeout: 20_000,
    })
    assert.deepEqual(JSON.parse(stdout), { available: true, version: '0.4.9' })
    assert.deepEqual(upstream.seen, [`CONNECT ${RELEASE_HOST}:443`])
    assert.deepEqual(servernames, [RELEASE_HOST])
    assert.equal(hits.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    await upstream.close()
    await closeServer(api)
  }
})
