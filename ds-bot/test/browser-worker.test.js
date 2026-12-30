import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import { isMetadataBrowserHost, redactBrowserDiagnosticUrl, safeBrowserRequestUrl, safeOpenBrowserUrl } from '../src/host/browser/url-safety.js'
import { buildBrowserWorkerEnv, openIsolatedBotBrowser } from '../src/host/browser/worker-client.js'
import { gateScope } from '../src/host/browser/gate.js'

function writeStubPlaywright(dir, fileName = 'stub-playwright.mjs') {
  const file = join(dir, fileName)
  writeFileSync(file, `
import { EventEmitter } from 'node:events'

function makeFakePage(state) {
  const emitter = new EventEmitter()
  let currentUrl = 'about:blank'
  let closed = false
  const page = Object.assign(emitter, {
    url: () => currentUrl,
    isClosed: () => closed,
    title: async () => state.title || 'Stub Page',
    ariaSnapshot: async () => '- document:\\n  - button "Post" [ref=e1]\\n  - button "Crash" [ref=e2]\\n',
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    mainFrame: () => ({
      url: () => currentUrl,
      name: () => '',
      parentFrame: () => null,
      childFrames: () => [],
      isDetached: () => closed,
      locator: () => ({
        ariaSnapshot: async () => '- document:\\n  - button "Post" [ref=e1]\\n  - button "Crash" [ref=e2]\\n',
      }),
    }),
    frames: () => [page.mainFrame()],
    goto: async (url) => {
      currentUrl = url
      if (url.includes('/crash-rejection')) {
        // Mirrors Playwright's _CRSession._onMessage: Promise.resolve().then(() => assert(...))
        Promise.resolve().then(() => {
          throw new Error('Assertion error')
        })
        await new Promise(() => {})
      }
      if (url.includes('/crash-exception')) {
        setTimeout(() => { throw new Error('uncaught worker boom') }, 10)
        await new Promise(() => {})
      }
      return { serverAddr: async () => ({ ipAddress: '93.184.216.34', port: 443 }) }
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    evaluate: async () => null,
    screenshot: async () => Buffer.from('fake-jpeg-bytes'),
    locator: (selector) => {
      const handle = {
        count: async () => 1,
        evaluate: async (_fn, arg) => {
          if (String(selector).includes('e1') && arg?.mode === 'click') {
            return { kind: 'post', label: 'Post', host: 'example.test' }
          }
          return null
        },
        scrollIntoViewIfNeeded: async () => {},
        click: async () => {
          if (String(selector).includes('e2')) {
            Promise.resolve().then(() => { throw new Error('Assertion error') })
            await new Promise(() => {})
          }
        },
        hover: async () => {},
      }
      handle.first = () => handle
      return handle
    },
    keyboard: { press: async () => {} },
    mouse: { wheel: async () => {} },
    goBack: async () => {},
    close: async () => { closed = true; emitter.emit('close') },
  })
  return page
}

export const chromium = {
  async connectOverCDP(endpoint) {
    const state = { endpoint, pid: process.pid }
    const page = makeFakePage(state)
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => [],
      addCookies: async () => {},
      close: async () => { context.emit('close') },
    })
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [context],
      isConnected: () => true,
      close: async () => { browser.emit('disconnected') },
    })
    return browser
  },
}
`)
  return pathToFileURL(file).href
}

test('buildBrowserWorkerEnv allowlists browser/OS/proxy env and strips all host secrets and tokens', () => {
  const env = buildBrowserWorkerEnv({
    PATH: '/usr/bin',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    PLAYWRIGHT_BROWSERS_PATH: '/tmp/pw',
    NODE_USE_SYSTEM_CA: '1',
    XDG_CONFIG_HOME: '/tmp/xdg',
    DS_BOT_BROWSER_TEST: '1',
    DEEPSEEK_API_KEY: 'test-key-1',
    OPENAI_API_KEY: 'test-key-2',
    AWS_SECRET_ACCESS_KEY: 'aws-val',
    GITHUB_TOKEN: 'gh-val',
    NPM_TOKEN: 'npm-val',
    CLOUDFLARE_API_TOKEN: 'cf-val',
    CUSTOM_API_KEY: 'should-drop',
    MY_SECRET: 'should-drop',
    DSH_AUTH_TOKEN: 'should-drop',
    RANDOM_HOST_VAR: 'should-drop',
  }, { electron: '44.0.0' })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(env.https_proxy, 'http://127.0.0.1:7890')
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, '/tmp/pw')
  assert.equal(env.NODE_USE_SYSTEM_CA, '1')
  assert.equal(env.XDG_CONFIG_HOME, '/tmp/xdg')
  assert.equal(env.DS_BOT_BROWSER_TEST, '1')
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(env.DEEPSEEK_API_KEY, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined)
  assert.equal(env.GITHUB_TOKEN, undefined)
  assert.equal(env.NPM_TOKEN, undefined)
  assert.equal(env.CLOUDFLARE_API_TOKEN, undefined)
  assert.equal(env.CUSTOM_API_KEY, undefined)
  assert.equal(env.MY_SECRET, undefined)
  assert.equal(env.DSH_AUTH_TOKEN, undefined)
  assert.equal(env.RANDOM_HOST_VAR, undefined)
})

test('isMetadataBrowserHost blocks IPv4, IPv4-mapped, IPv4-compatible, SIIT, NAT64, and uncompressed IPv6 cloud metadata addresses', () => {
  for (const blocked of [
    '169.254.169.254',
    '169.254.170.2',
    '168.63.129.16',
    '100.100.100.200',
    'metadata.google.internal',
    'metadata.google.internal.',
    '::ffff:169.254.169.254',
    '0::ffff:169.254.169.254',
    '::169.254.169.254',
    '::ffff:0:169.254.169.254',
    '::ffff:0:a9fe:a9fe',
    '::a9fe:a9fe',
    '::ffff:0:168.63.129.16',
    '::100.100.100.200',
    'fd00:ec2::254',
    'fd00:0ec2::254',
    'fd00:0ec2:0:0:0:0:0:254',
    'fe80::1',
    'fe80:0000::1%en0',
    'febf::1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::169.254.169.254',
    '0064:ff9b:0:0:0:0:a9fe:a9fe',
    '64:ff9b::6464:64c8',
    '64:ff9b::a83f:8110',
    '64:ff9b:1::a9fe:a9fe',
    '64:ff9b:1::169.254.169.254',
    '64:ff9b:1::6464:64c8',
    '64:ff9b:1::a83f:8110',
  ]) {
    assert.equal(isMetadataBrowserHost(blocked), true, `expected metadata block for ${blocked}`)
  }
  for (const allowed of [
    '93.184.216.34',
    '127.0.0.1',
    'fec0::1',
    'fd00:ec2::255',
    '::ffff:0:93.184.216.34',
    '64:ff9b::0808:0808',
    '64:ff9b::8.8.8.8',
    '64:ff9b:1::0808:0808',
    '64:ff9b:1::10.0.0.1',
    '64:ff9b:2::a9fe:a9fe',
    '64:ff9b::1:a9fe:a9fe',
    'example.com',
  ]) {
    assert.equal(isMetadataBrowserHost(allowed), false, `expected non-metadata host for ${allowed}`)
  }
  assert.equal(safeOpenBrowserUrl('http://[::169.254.169.254]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[::ffff:0:169.254.169.254]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[0::ffff:169.254.169.254]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[fd00:0ec2:0:0:0:0:0:254]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b::a9fe:a9fe]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b::169.254.169.254]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b::6464:64c8]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b::a83f:8110]/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b:1:1:2:3:a9fe:a9fe]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b:1:1:a9:fea9:fe00::]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b:1:a9fe:a9:fe00::]/latest/meta-data/'), null)
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b:1:01a9:00fe:a9fe::]/latest/meta-data/'), null)
  assert.equal(safeBrowserRequestUrl('http://[::169.254.169.254]/'), false)
  assert.equal(safeBrowserRequestUrl('ws://[::ffff:0:169.254.169.254]/ws'), false)
  assert.equal(safeBrowserRequestUrl('http://[fd00:0ec2:0:0:0:0:0:254]/'), false)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b::a9fe:a9fe]/'), false)
  assert.equal(safeBrowserRequestUrl('ws://[64:ff9b:1::a9fe:a9fe]/ws'), false)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b:1:1:a9:fea9:fe00::]/'), false)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b:1:a9fe:a9:fe00::]/'), false)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b:1:01a9:00fe:a9fe::]/'), false)
  assert.equal(safeOpenBrowserUrl('http://[fec0::1]/'), 'http://[fec0::1]/')
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b::0808:0808]/'), 'http://[64:ff9b::808:808]/')
  assert.equal(safeOpenBrowserUrl('http://[64:ff9b:1:1:08:0808:0800::]/'), 'http://[64:ff9b:1:1:8:808:800:0]/')
  assert.equal(safeBrowserRequestUrl('http://[fd00:ec2::255]/'), true)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b::0808:0808]/'), true)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b:1::0808:0808]/'), true)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b:1:1:08:0808:0800::]/'), true)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b:1:0808:08:0800::]/'), true)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b:1:0108:0008:0808::]/'), true)
  assert.equal(safeBrowserRequestUrl('http://[64:ff9b:1:1:1a9:fea9:fe00::]/'), true)
})

test('redactBrowserDiagnosticUrl strips credentials, query strings, fragments, and non-http payloads', () => {
  assert.equal(redactBrowserDiagnosticUrl('https://alice:pw@example.com/path?token=123#frag'), 'https://example.com/path?<redacted>')
  assert.equal(redactBrowserDiagnosticUrl('https://example.com/article#top'), 'https://example.com/article')
  assert.equal(redactBrowserDiagnosticUrl('file:///tmp/private.html'), 'file:<redacted>')
  assert.equal(redactBrowserDiagnosticUrl('data:text/html,hello'), 'data:<redacted>')
  assert.equal(redactBrowserDiagnosticUrl('about:blank'), 'about:blank')
  const capped = redactBrowserDiagnosticUrl(`https://example.com/${'x'.repeat(400)}?token=1`)
  assert.ok(capped.length <= 256)
  assert.ok(capped.endsWith('…?<redacted>'))
})

test('isolated browser worker contains Playwright unhandledRejection assertions, logs redacted URL, and auto-restarts on next call', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-crash-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pwUrl = writeStubPlaywright(dir)

  const hostRejections = []
  const onHostRejection = err => hostRejections.push(err)
  process.on('unhandledRejection', onHostRejection)
  t.after(() => process.off('unhandledRejection', onHostRejection))

  const warnings = []
  const logger = {
    warn: (fmt, ...args) => warnings.push([fmt, ...args].join(' ')),
  }
  const tools = new Map()
  const disposers = []
  const ctx = {
    logger,
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return () => {}
    },
    tools: {
      register(tool) { tools.set(tool.name, tool) },
    },
    get: () => undefined,
  }
  t.after(async () => {
    for (const d of disposers) await d?.()
  })

  let connectCalls = 0
  mountBrowserPlugin(ctx, {
    toolDefs: [
      {
        name: 'browser_open',
        needsBrowser: true,
        execute: (args, { session }) => session.open(args.url),
      },
      {
        name: 'browser_snapshot',
        needsBrowser: true,
        execute: (_args, { session }) => session.snapshotText(),
      },
      {
        name: 'browser_screenshot',
        needsBrowser: true,
        execute: (_args, { session }) => session.shot(),
      },
    ],
    defineTool: def => def,
    keyOf: async () => 'bot-alpha',
    profileRoot: join(dir, 'profiles'),
    headless: true,
    playwrightUrl: pwUrl,
    connect: async () => {
      connectCalls += 1
      return `http://127.0.0.1:9999/session-${connectCalls}`
    },
  })

  const openTool = tools.get('browser_open')
  const snapTool = tools.get('browser_snapshot')
  const shotTool = tools.get('browser_screenshot')

  // 1. Normal navigation works in worker #1.
  const first = await openTool.execute({ url: 'https://example.test/ok?token=secret1' }, {})
  assert.match(first, /example\.test\/ok/u)
  assert.equal(connectCalls, 1)

  // 2. Playwright internal unhandledRejection assertion kills ONLY the worker, never the host.
  await assert.rejects(
    () => openTool.execute({ url: 'https://example.test/crash-rejection?session=topsecret#hash' }, {}),
    err => {
      assert.match(err.message, /browser worker for bot-alpha stopped unexpectedly/u)
      assert.match(err.message, /Assertion error/u)
      assert.match(err.message, /https:\/\/example\.test\/crash-rejection\?<redacted>/u)
      assert.doesNotMatch(err.message, /topsecret|secret1|#hash/u)
      return true
    },
  )
  assert.equal(hostRejections.length, 0, 'host process must not receive an unhandledRejection')
  assert.ok(warnings.some(line => line.includes('https://example.test/crash-rejection?<redacted>') && line.includes('Assertion error')))
  assert.ok(warnings.every(line => !line.includes('topsecret') && !line.includes('secret1')))

  // 3. Next call automatically spawns fresh worker #2 and succeeds cleanly.
  const recovered = await openTool.execute({ url: 'https://example.test/recovered' }, {})
  assert.match(recovered, /example\.test\/recovered/u)
  assert.equal(connectCalls, 2)

  // 4. Subsequent snapshot and screenshot work on the restarted worker.
  const snap = await snapTool.execute({}, {})
  assert.match(snap, /button "Post"/u)
  const shot = await shotTool.execute({}, {})
  assert.match(shot.text, /Screenshot of https:\/\/example\.test\/recovered/u)
})

test('isolated browser worker forwards approval gate, uncaughtException isolation, handoff/resume, and clean close', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-rpc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pwUrl = writeStubPlaywright(dir)

  let hold = null
  const seenActions = []
  const warnings = []
  const session = await openIsolatedBotBrowser({
    botId: 'bot-beta',
    profileRoot: join(dir, 'profiles'),
    playwrightUrl: pwUrl,
    connect: async () => 'http://127.0.0.1:9999/beta',
    getHold: () => hold,
    onHold: next => { hold = next },
    logger: { warn: (fmt, ...args) => warnings.push([fmt, ...args].join(' ')) },
  })
  t.after(() => session.close())

  await session.open('https://example.test/form')
  assert.equal(session.url(), 'https://example.test/form')

  // Reverse RPC gate callback rejects when host approval denies.
  await assert.rejects(
    () => gateScope.run(async action => {
      seenActions.push(action)
      throw new Error('Denied by user')
    }, () => session.click('e1')),
    /Denied by user/u,
  )
  assert.equal(seenActions.length, 1)
  assert.equal(seenActions[0].kind, 'post')

  // Reverse RPC gate callback succeeds when approved.
  const afterClick = await gateScope.run(async () => {}, () => session.click('e1'))
  assert.match(afterClick, /example\.test\/form/u)

  // Synchronous handoff / resume works on the host proxy and syncs hold state to the worker.
  const handed = session.handoff('login', 'Sign in please', { callId: 'c1', sessionId: 's1' })
  assert.match(handed, /Waiting for the user \(login\)/u)
  assert.equal(hold?.reason, 'login')
  await assert.rejects(() => session.snapshotText(), /waiting for the user/iu)
  const resumed = session.resume()
  assert.match(resumed, /yours again/u)
  assert.equal(hold, null)
  const snap = await session.snapshotText()
  assert.match(snap, /button "Post"/u)

  // Standalone shot() returns its image without populating lastImage (privacy isolation);
  // runScript screenshot() syncs lastImage and takeLastImage() clears it.
  const shot = await session.shot()
  assert.ok(shot.image)
  assert.equal(session.lastImage, '')
  const scriptedShot = await session.runScript('await screenshot(); return "ok"', { sessionId: 's1' })
  assert.equal(scriptedShot, 'ok')
  assert.equal(session.lastImage, shot.image)
  assert.equal(session.takeLastImage(), shot.image)
  assert.equal(session.lastImage, '')

  // allowHandoff: false is enforced on both direct and scripted handoff/resume through the worker proxy.
  assert.throws(
    () => session.handoff('login', 'Sign in', { allowHandoff: false, handoffHint: 'top-level' }),
    /top-level browser_handoff/u,
  )
  assert.throws(
    () => session.resume({ allowHandoff: false, handoffHint: 'top-level' }),
    /top-level browser_resume/u,
  )
  await assert.rejects(
    () => session.runScript('await handoff("login", "Sign in")', { sessionId: 's1', allowHandoff: false, handoffHint: 'top-level' }),
    /top-level browser_handoff/u,
  )
  await assert.rejects(
    () => session.runScript('await resume()', { sessionId: 's1', allowHandoff: false, handoffHint: 'top-level' }),
    /top-level browser_resume/u,
  )

  // Worker-side CPU limit during a paused approval aborts the host gateSignal over IPC.
  let workerGateSignal = null
  const cpuSpin = gateScope.run(async (_action, gateSignal) => {
    workerGateSignal = gateSignal
    await new Promise((_resolve, reject) => {
      gateSignal.addEventListener('abort', () => reject(new Error('approval cancelled')), { once: true })
    })
  }, () => session.runScript('const p = click("e1"); setTimeout(() => { while (true) {} }, 150); await p', { sessionId: 's1' }, undefined, { timeout: 1_200 }))
  await assert.rejects(cpuSpin, /CPU time limit/u)
  assert.ok(workerGateSignal instanceof AbortSignal && workerGateSignal.aborted, 'worker cb-abort must cancel host gateSignal')

  // Uncaught exception inside worker is also isolated and aborts session.signal.
  let aborted = false
  session.signal.addEventListener('abort', () => { aborted = true }, { once: true })
  await assert.rejects(
    () => session.open('https://example.test/crash-exception?key=dropme'),
    /uncaught worker boom/u,
  )
  assert.equal(aborted, true)
  assert.ok(warnings.some(line => line.includes('https://example.test/crash-exception?<redacted>') && !line.includes('dropme')))
})

test('isolated browser worker survives real playwright-core FrameManager.frameAttached Assertion error over CDP', async t => {
  const { createServer } = await import('node:http')
  const { WebSocketServer } = await import('ws')

  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-cdp-real-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let activeSocket = null
  let rootSessionId = 'root-s1'
  let connections = 0
  const server = createServer((req, res) => {
    if (req.url === '/json/version' || req.url === '/json/version/') {
      const port = server.address().port
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        Browser: 'Chrome/134.0.0.0',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/cdp`,
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ server, path: '/cdp' })
  wss.on('connection', socket => {
    connections += 1
    activeSocket = socket
    const send = msg => { if (socket.readyState === 1) socket.send(JSON.stringify(msg)) }
    socket.on('message', raw => {
      const { id, method, params = {}, sessionId } = JSON.parse(raw.toString())
      const reply = result => send({ id, result, ...(sessionId ? { sessionId } : {}) })
      if (method === 'Browser.getVersion') {
        reply({ protocolVersion: '1.3', product: 'Chrome/134.0.0.0', userAgent: 'Chrome/134', jsVersion: '13.0' })
        return
      }
      if (method === 'Target.getBrowserContexts') { reply({ browserContextIds: ['bot:real'] }); return }
      if (method === 'Target.setDiscoverTargets') {
        if (params.discover) {
          send({
            method: 'Target.targetCreated',
            params: {
              targetInfo: {
                targetId: 'page-1', type: 'page', title: 'Real CDP',
                url: 'https://iframe-crash.example/article?token=secret', attached: false,
                browserContextId: 'bot:real', canAccessOpener: true,
              },
            },
          })
        }
        reply({})
        return
      }
      if (method === 'Target.setAutoAttach' && !sessionId) {
        send({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: rootSessionId,
            targetInfo: {
              targetId: 'page-1', type: 'page', title: 'Real CDP',
              url: 'https://iframe-crash.example/article?token=secret', attached: true,
              browserContextId: 'bot:real', canAccessOpener: true,
            },
            waitingForDebugger: false,
          },
        })
        reply({})
        return
      }
      if (method === 'Page.getFrameTree') {
        reply({
          frameTree: {
            frame: {
              id: 'page-1',
              url: 'https://iframe-crash.example/article?token=secret',
              securityOrigin: 'https://iframe-crash.example',
              mimeType: 'text/html',
              loaderId: 'loader-1',
            },
          },
        })
        return
      }
      reply({})
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const client of wss.clients) client.terminate()
    await new Promise(resolve => wss.close(() => resolve()))
    await new Promise(resolve => server.close(() => resolve()))
  })
  const endpoint = `http://127.0.0.1:${server.address().port}`

  const hostRejections = []
  const onHostRejection = err => hostRejections.push(err)
  process.on('unhandledRejection', onHostRejection)
  t.after(() => process.off('unhandledRejection', onHostRejection))

  const warnings = []
  const session = await openIsolatedBotBrowser({
    botId: 'bot-real-cdp',
    profileRoot: join(dir, 'profiles'),
    connect: async () => endpoint,
    logger: { warn: (fmt, ...args) => warnings.push([fmt, ...args].join(' ')) },
  })
  t.after(() => session.close())
  assert.equal(connections, 1)
  assert.equal(session.url(), 'https://iframe-crash.example/article?token=secret')

  const aborted = new Promise(resolve => session.signal.addEventListener('abort', () => resolve(session.signal.reason), { once: true }))

  // Trigger the exact real playwright-core FrameManager.frameAttached Assertion error:
  // attach iframe-1, swap-detach without OOPIF session, then re-attach iframe-1.
  activeSocket.send(JSON.stringify({ method: 'Page.frameAttached', sessionId: rootSessionId, params: { frameId: 'iframe-1', parentFrameId: 'page-1' } }))
  activeSocket.send(JSON.stringify({ method: 'Page.frameDetached', sessionId: rootSessionId, params: { frameId: 'iframe-1', reason: 'swap' } }))
  activeSocket.send(JSON.stringify({ method: 'Page.frameAttached', sessionId: rootSessionId, params: { frameId: 'iframe-1', parentFrameId: 'page-1' } }))

  const reason = await aborted
  assert.match(String(reason?.message ?? reason), /Assertion error/u)
  assert.match(String(reason?.message ?? reason), /https:\/\/iframe-crash\.example\/article\?<redacted>/u)
  assert.doesNotMatch(String(reason?.message ?? reason), /secret/u)
  assert.equal(hostRejections.length, 0, 'real playwright-core Assertion error must not surface in host process')
  assert.ok(warnings.some(line => line.includes('Assertion error') && line.includes('https://iframe-crash.example/article?<redacted>')))

  // Fresh worker reconnects cleanly right after the crash.
  const recovered = await openIsolatedBotBrowser({
    botId: 'bot-real-cdp',
    profileRoot: join(dir, 'profiles'),
    connect: async () => endpoint,
    logger: { warn: () => {} },
  })
  t.after(() => recovered.close())
  assert.equal(connections, 2)
  assert.equal(recovered.url(), 'https://iframe-crash.example/article?token=secret')
})

test('intentional close awaits slow cookie flush and worker exit; external close terminates worker; subscribeHolds syncs user takeover; runScript handoff uses host group filtering', async t => {
  const { existsSync, readFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-lifecycle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const markerPath = join(dir, 'worker-state.json')
  const triggerPath = join(dir, 'trigger-user-events')
  const stubFile = join(dir, 'stub-lifecycle-playwright.mjs')
  writeFileSync(stubFile, `
import { EventEmitter } from 'node:events'
import { existsSync, writeFileSync } from 'node:fs'

const markerPath = ${JSON.stringify(markerPath)}
const triggerPath = ${JSON.stringify(triggerPath)}

export const chromium = {
  async launchPersistentContext() {
    let currentUrl = 'https://example.test/start'
    let closed = false
    let dialogDismissed = 0
    let downloadCanceled = 0
    let pollTimer = null
    const page = Object.assign(new EventEmitter(), {
      url: () => currentUrl,
      isClosed: () => closed,
      title: async () => 'Lifecycle',
      ariaSnapshot: async () => '- document:\\n  - button "Ok" [ref=e1]\\n',
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      goto: async (url) => {
        currentUrl = url
        if (url.includes('/trigger-user-events')) {
          pollTimer = setInterval(() => {
            if (!existsSync(triggerPath)) return
            clearInterval(pollTimer)
            pollTimer = null
            page.emit('dialog', { dismiss: async () => { dialogDismissed += 1 } })
            page.emit('download', {
              suggestedFilename: () => 'manual.zip',
              cancel: async () => { downloadCanceled += 1 },
              delete: async () => {},
            })
            setTimeout(() => {
              writeFileSync(markerPath, JSON.stringify({ pid: process.pid, dialogDismissed, downloadCanceled, eventsFired: true, closed: false }))
            }, 30)
          }, 15)
          pollTimer.unref?.()
        }
        if (url.includes('/trigger-external-close')) {
          setTimeout(() => { closed = true; context.emit('close') }, 20)
        }
        return { serverAddr: async () => ({ ipAddress: '93.184.216.34', port: 443 }) }
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => null,
      close: async () => { if (pollTimer) clearInterval(pollTimer); closed = true; page.emit('close') },
    })
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      routeWebSocket: async () => {},
      cookies: async () => {
        await new Promise(resolve => setTimeout(resolve, 120))
        return [{ name: 'sid', value: 'persisted', domain: 'example.test', path: '/', expires: -1 }]
      },
      addCookies: async () => {},
      close: async () => {
        await new Promise(resolve => setTimeout(resolve, 80))
        writeFileSync(markerPath, JSON.stringify({ pid: process.pid, dialogDismissed, downloadCanceled, closed: true }))
        context.emit('close')
      },
    })
    writeFileSync(markerPath, JSON.stringify({ pid: process.pid, dialogDismissed, downloadCanceled, closed: false }))
    return context
  },
}
`)
  const pwUrl = pathToFileURL(stubFile).href
  const profileRoot = join(dir, 'profiles')

  // 1. Intentional close waits for slow cookies() + context.close() AND worker process exit.
  const holdListeners = new Set()
  let hostHold = null
  const s1 = await openIsolatedBotBrowser({
    botId: 'b-close',
    profileRoot,
    headless: false,
    playwrightUrl: pwUrl,
    getHold: () => hostHold,
    onHold: next => {
      // Simulate group-chat handoffHold() stripping callId.
      if (next && next.by === 'bot') {
        const { callId: _drop, ...rest } = next
        hostHold = rest
      } else {
        hostHold = next
      }
      for (const fn of holdListeners) fn(hostHold)
    },
    subscribeHolds: fn => {
      holdListeners.add(fn)
      return () => holdListeners.delete(fn)
    },
    logger: { warn: () => {} },
  })
  const { pid: pid1 } = JSON.parse(readFileSync(markerPath, 'utf8'))

  // 2. Group-chat runScript helpers.handoff() routes through host and gets no-card group guidance.
  const scriptResult = await s1.runScript('return await handoff("login", "Please sign in")', { callId: 'c-group', sessionId: 's-group' })
  assert.match(scriptResult, /There is no handoff card in this conversation/u)
  assert.equal(hostHold?.reason, 'login')
  assert.equal(hostHold?.callId, undefined)
  s1.resume()
  assert.equal(hostHold, null)

  // 3. External user takeover pushed via subscribeHolds reaches worker in real time so manual download/dialog are preserved.
  await s1.open('https://example.test/trigger-user-events')
  hostHold = { by: 'user' }
  for (const fn of holdListeners) fn(hostHold)
  await assert.rejects(() => s1.tabs(), /user has taken over/iu)
  writeFileSync(triggerPath, 'go')
  const eventDeadline = Date.now() + 2_000
  while (Date.now() < eventDeadline) {
    const snap = JSON.parse(readFileSync(markerPath, 'utf8'))
    if (snap.eventsFired) {
      assert.equal(snap.dialogDismissed, 0, 'user takeover must not auto-dismiss dialogs inside worker')
      assert.equal(snap.downloadCanceled, 0, 'user takeover must not cancel manual downloads inside worker')
      break
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(JSON.parse(readFileSync(markerPath, 'utf8')).eventsFired, true)
  hostHold = null
  for (const fn of holdListeners) fn(null)
  await new Promise(resolve => setTimeout(resolve, 40))
  const tabList = await s1.tabs()
  assert.equal(tabList.length, 1)

  // Now close intentionally and verify cookie file + context.close() marker + worker exit all completed BEFORE close() returned.
  await s1.close()
  const cookieFile = join(profileRoot, 'b-close', 'cookies.json')
  assert.equal(existsSync(cookieFile), true, 'cookies.json must be flushed before session.close() resolves')
  const afterClose = JSON.parse(readFileSync(markerPath, 'utf8'))
  assert.equal(afterClose.closed, true, 'context.close() must finish before session.close() resolves')
  let alive1 = true
  try { process.kill(pid1, 0) } catch { alive1 = false }
  assert.equal(alive1, false, 'worker child process must have exited before session.close() resolves')

  // 4. External Chromium close aborts session.signal AND terminates the worker process.
  const s2 = await openIsolatedBotBrowser({
    botId: 'b-ext',
    profileRoot,
    headless: false,
    playwrightUrl: pwUrl,
    logger: { warn: () => {} },
  })
  const { pid: pid2 } = JSON.parse(readFileSync(markerPath, 'utf8'))
  const extAborted = new Promise(resolve => s2.signal.addEventListener('abort', () => resolve(), { once: true }))
  await s2.open('https://example.test/trigger-external-close').catch(() => {})
  await extAborted
  const deadline = Date.now() + 3_000
  let alive2 = true
  while (Date.now() < deadline && alive2) {
    try { process.kill(pid2, 0); await new Promise(resolve => setTimeout(resolve, 40)) } catch { alive2 = false }
  }
  assert.equal(alive2, false, 'external browser close must terminate the worker child process')
})

test('non-serializable worker reply rejects promptly without hanging, and non-desktop runScript handoff preserves guidance', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-serialize-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stubFile = join(dir, 'stub-serialize.mjs')
  writeFileSync(stubFile, `
import { EventEmitter } from 'node:events'
export const chromium = {
  async connectOverCDP() {
    const page = Object.assign(new EventEmitter(), {
      url: () => 'https://example.test/page',
      isClosed: () => false,
      title: async () => ({ circular: (() => { const o = {}; o.self = o; return o })() }),
      ariaSnapshot: async () => '- document:\\n  - button "Ok" [ref=e1]\\n',
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => null,
      screenshot: async () => Buffer.from('jpg'),
      close: async () => {},
    })
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => [],
      addCookies: async () => {},
      close: async () => {},
    })
    return Object.assign(new EventEmitter(), {
      contexts: () => [context],
      isConnected: () => true,
      close: async () => {},
    })
  },
}
`)
  const pwUrl = pathToFileURL(stubFile).href
  const session = await openIsolatedBotBrowser({
    botId: 'b-ser',
    profileRoot: join(dir, 'profiles'),
    playwrightUrl: pwUrl,
    connect: async () => 'http://127.0.0.1:9999/ser',
    // Non-desktop mode: browserChannel is absent so getHold/onHold are omitted.
    logger: { warn: () => {} },
  })
  t.after(() => session.close())

  // 1. Circular object returned from frame() (via title) cannot be JSON-serialized over IPC:
  // must reject promptly instead of hanging the Bot's pending call queue.
  await assert.rejects(() => session.frame(), /cannot be serialized over IPC/u)

  // 2. Worker stays healthy and subsequent calls continue cleanly; non-returning handoff()
  // in non-desktop mode (no external browserChannel) preserves handoff guidance even with concurrent frame() calls.
  const scriptPromise = session.runScript('await handoff("login", "Sign in please"); await new Promise(r => setTimeout(r, 60))', { callId: 'c1', sessionId: 's1' })
  // Concurrent frame() call must not reset syncedHold to null in worker.
  await session.frame().catch(() => {})
  const handoffText = await scriptPromise
  assert.match(handoffText, /Waiting for the user \(login\)/u)
  assert.match(handoffText, /Sign in please/u)
  session.resume()

  // 3. With an authoritative external getHold (without subscribeHolds), clearing the external hold
  // must clear stale local hold on the next RPC instead of locking out the session.
  let externalHold = null
  const extSession = await openIsolatedBotBrowser({
    botId: 'b-ext-hold',
    profileRoot: join(dir, 'profiles'),
    playwrightUrl: pwUrl,
    connect: async () => 'http://127.0.0.1:9999/ext-hold',
    getHold: () => externalHold,
    onHold: next => { externalHold = next },
    logger: { warn: () => {} },
  })
  t.after(() => extSession.close())
  extSession.handoff('login', 'Sign in', { callId: 'c2', sessionId: 's2' })
  assert.ok(externalHold)
  externalHold = null
  const shotAfterClear = await extSession.shot()
  assert.match(shotAfterClear.text, /Screenshot of https:\/\/example\.test\/page/u)
})

test('SIGTERM during in-flight openBotBrowser closes launched context and mount tracks early-aborted sessions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-inflight-open-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const markerPath = join(dir, 'open-marker.json')
  const stubFile = join(dir, 'stub-inflight.mjs')
  writeFileSync(stubFile, `
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
const markerPath = ${JSON.stringify(markerPath)}
export const chromium = {
  async launchPersistentContext() {
    const page = Object.assign(new EventEmitter(), {
      url: () => 'about:blank',
      isClosed: () => false,
      title: async () => 'Slow Open',
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      close: async () => {},
    })
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      routeWebSocket: async () => {},
      newCDPSession: async () => ({
        send: async () => {},
        on() {},
        off() {},
        detach: async () => {},
      }),
      cookies: async () => [],
      addCookies: async () => {},
      close: async () => {
        writeFileSync(markerPath, JSON.stringify({ pid: process.pid, closed: true }))
      },
    })
    // Record worker PID once persistent context exists, then pause before returning
    // so the test can send SIGTERM while openBotBrowser is still in flight.
    writeFileSync(markerPath, JSON.stringify({ pid: process.pid, closed: false }))
    await new Promise(resolve => setTimeout(resolve, 180))
    return context
  },
}
`)
  const pwUrl = pathToFileURL(stubFile).href
  let spawnedChild = null
  const openPromise = openIsolatedBotBrowser({
    botId: 'b-inflight',
    profileRoot: join(dir, 'profiles'),
    playwrightUrl: pwUrl,
    logger: { warn: () => {} },
    forkImpl: (...args) => {
      spawnedChild = fork(...args)
      return spawnedChild
    },
  })
  // Wait until launchPersistentContext has created the context inside the worker.
  const readMarker = () => {
    if (!existsSync(markerPath)) return null
    try {
      return JSON.parse(readFileSync(markerPath, 'utf8'))
    } catch {
      return null
    }
  }
  const waitStart = Date.now() + 5_000
  let workerPid = null
  while (Date.now() < waitStart) {
    const snap = readMarker()
    if (snap?.pid) {
      workerPid = snap.pid
      break
    }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(workerPid, 'worker should have started launchPersistentContext')
  // On Windows, process.kill(pid, 'SIGTERM') calls TerminateProcess (uncatchable hard kill);
  // graceful host-initiated teardown uses IPC disconnect (`worker.js` 'disconnect' -> shutdownAndExit).
  if (process.platform === 'win32') {
    assert.ok(spawnedChild?.connected, 'worker IPC channel should be connected before disconnect')
    spawnedChild.disconnect()
  } else {
    process.kill(workerPid, 'SIGTERM')
  }
  await assert.rejects(() => openPromise)
  // Worker must have waited for in-flight openBotBrowser to finish/abort and closed context before exiting.
  const closeDeadline = Date.now() + 3_000
  let marker = readMarker()
  while (Date.now() < closeDeadline && !marker?.closed) {
    await new Promise(resolve => setTimeout(resolve, 25))
    marker = readMarker()
  }
  assert.equal(marker?.closed, true, 'in-flight launched context must be closed before worker exits on graceful teardown')

  // Verify mountBrowserPlugin tracks early-aborted openSession() results in closingSessions
  // so the next tool call waits for teardown before launching a replacement session.
  let openCount = 0
  let firstClosed = false
  let releaseFirstClose
  const tools = new Map()
  const disposers = []
  const ctx = {
    tools: { register: tool => tools.set(tool.name, tool) },
    effect: fn => {
      const dispose = fn()
      disposers.push(dispose)
      return () => {}
    },
    logger: { warn: () => {}, info: () => {} },
    get: () => undefined,
  }
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
  })
  mountBrowserPlugin(ctx, {
    defineTool: spec => spec,
    toolDefs: [
      {
        name: 'browser_tabs',
        description: 'List tabs',
        needsBrowser: true,
        execute: async (_args, { session }) => JSON.stringify(await session.tabs()),
      },
    ],
    profileRoot: join(dir, 'mount-profiles'),
    keyOf: async () => 'bot-early-abort',
    openSession: async () => {
      openCount += 1
      if (openCount === 1) {
        const ac = new AbortController()
        ac.abort(new Error('already closed'))
        return {
          botId: 'bot-early-abort',
          signal: ac.signal,
          close: () => new Promise(resolve => {
            releaseFirstClose = () => { firstClosed = true; resolve() }
          }),
        }
      }
      assert.equal(firstClosed, true, 'second openSession must wait for early-aborted session close()')
      const ac = new AbortController()
      return {
        botId: 'bot-early-abort',
        signal: ac.signal,
        tabs: async () => [{ index: 0, url: 'about:blank', title: '', active: true }],
        close: async () => { ac.abort() },
      }
    },
  })
  const tabsTool = tools.get('browser_tabs')
  await assert.rejects(() => tabsTool.execute({}, {}))
  let secondResolved = false
  const secondCall = tabsTool.execute({}, {}).then(res => { secondResolved = true; return res })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(secondResolved, false, 'second call must wait until early-aborted session finishes closing')
  assert.equal(typeof releaseFirstClose, 'function')
  releaseFirstClose()
  const secondText = await secondCall
  assert.match(String(secondText), /about:blank/u)
})

test('fatal worker message aborts lifetime immediately for seamless restart during slow teardown and reaps POSIX grandchildren', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-fatal-fast-abort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const grandchildPidFile = join(dir, 'grandchild.pid')
  const closeFinishedFile = join(dir, 'close-finished')
  const stubFile = join(dir, 'stub-slow-fatal.mjs')
  writeFileSync(stubFile, `
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
const grandchildPidFile = ${JSON.stringify(grandchildPidFile)}
const closeFinishedFile = ${JSON.stringify(closeFinishedFile)}
export const chromium = {
  async launchPersistentContext() {
    let grandchild = null
    if (process.platform !== 'win32') {
      grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' })
      writeFileSync(grandchildPidFile, String(grandchild.pid))
    }
    let currentUrl = 'https://example.test/slow-fatal'
    const page = Object.assign(new EventEmitter(), {
      url: () => currentUrl,
      isClosed: () => false,
      title: async () => 'Slow Fatal',
      ariaSnapshot: async () => '- document:\\n  - button "Ok" [ref=e1]\\n',
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      goto: async url => {
        currentUrl = url
        if (url.includes('/crash-slow-close')) {
          Promise.reject(new Error('Assertion error: slow fatal close'))
          return new Promise(() => {})
        }
        return { serverAddr: async () => ({ ipAddress: '93.184.216.34', port: 443 }) }
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => null,
      close: async () => {},
    })
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      routeWebSocket: async () => {},
      newCDPSession: async () => ({
        send: async () => {},
        on() {},
        off() {},
        detach: async () => {},
      }),
      cookies: async () => [],
      addCookies: async () => {},
      close: async () => {
        // Simulate a slow Chromium close (650ms) that leaves grandchild running unless reaped.
        await new Promise(resolve => setTimeout(resolve, 650))
        writeFileSync(closeFinishedFile, 'done')
      },
    })
    return context
  },
}
`)
  const pwUrl = pathToFileURL(stubFile).href
  const tools = new Map()
  const disposers = []
  const warnings = []
  const ctx = {
    logger: { warn: (fmt, ...args) => warnings.push([fmt, ...args].join(' ')), info: () => {} },
    effect: fn => {
      const dispose = fn()
      disposers.push(dispose)
      return () => {}
    },
    tools: { register: tool => tools.set(tool.name, tool) },
    get: () => undefined,
  }
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
    if (process.platform !== 'win32' && existsSync(grandchildPidFile)) {
      const lastPid = Number(readFileSync(grandchildPidFile, 'utf8').trim())
      if (Number.isInteger(lastPid) && lastPid > 0) {
        try { process.kill(lastPid, 'SIGKILL') } catch {}
      }
    }
  })
  mountBrowserPlugin(ctx, {
    defineTool: spec => spec,
    toolDefs: [
      {
        name: 'browser_open',
        description: 'Open URL',
        needsBrowser: true,
        execute: async (args, { session }) => { await session.open(args.url); return session.url() },
      },
    ],
    profileRoot: join(dir, 'profiles'),
    keyOf: async () => 'bot-slow-fatal',
    openSession: opts => openIsolatedBotBrowser({ ...opts, playwrightUrl: pwUrl }),
  })

  const openTool = tools.get('browser_open')
  await openTool.execute({ url: 'https://example.test/ok-1' }, {})
  const gcPid1 = process.platform !== 'win32' && existsSync(grandchildPidFile)
    ? Number(readFileSync(grandchildPidFile, 'utf8').trim())
    : null
  await assert.rejects(
    () => openTool.execute({ url: 'https://example.test/crash-slow-close' }, {}),
    /stopped unexpectedly.*Assertion error: slow fatal close/u,
  )
  // Crash must surface immediately upon 'fatal' IPC message BEFORE the slow 650ms context.close() finishes.
  assert.equal(existsSync(closeFinishedFile), false, 'fatal abort must surface before slow context.close() completes')

  // A follow-up tool call arriving immediately during the 450ms teardown window must NOT fail with
  // 'The browser session is closed.' — mount.js must wait for trackClosing() and launch a fresh worker.
  const recovered = await openTool.execute({ url: 'https://example.test/ok-2' }, {})
  assert.equal(recovered, 'https://example.test/ok-2')

  // On POSIX, the first crashed worker's detached grandchild process must have been reaped.
  if (gcPid1 !== null) {
    const deadline = Date.now() + 2_000
    let alive = true
    while (Date.now() < deadline && alive) {
      try { process.kill(gcPid1, 0); await new Promise(resolve => setTimeout(resolve, 25)) } catch { alive = false }
    }
    assert.equal(alive, false, 'first crashed worker grandchild must be reaped via POSIX process group')
  }
})

test('POSIX worker fatal close timeout preserves process.exit hook to reap separate-process-group Chromium child', async t => {
  if (process.platform === 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-exit-hook-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pidsFile = join(dir, 'pids.json')
  const stubFile = join(dir, 'stub-hung-close.mjs')
  writeFileSync(stubFile, `
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
const pidsFile = ${JSON.stringify(pidsFile)}
export const chromium = {
  async launchPersistentContext() {
    // Mirror Playwright's POSIX layout: Chromium runs in its own detached process group
    // and is cleaned up by a Node process.on('exit') handler.
    const separateGroupChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
      detached: true,
      stdio: 'ignore',
    })
    separateGroupChild.unref()
    const sameGroupChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
      stdio: 'ignore',
    })
    let exitHookRan = false
    process.on('exit', () => {
      exitHookRan = true
      try { process.kill(-separateGroupChild.pid, 'SIGKILL') } catch {}
      writeFileSync(pidsFile, JSON.stringify({
        separatePid: separateGroupChild.pid,
        samePid: sameGroupChild.pid,
        exitHookRan,
      }))
    })
    writeFileSync(pidsFile, JSON.stringify({
      separatePid: separateGroupChild.pid,
      samePid: sameGroupChild.pid,
      exitHookRan,
    }))
    const page = Object.assign(new EventEmitter(), {
      url: () => 'https://example.test/hung-close',
      isClosed: () => false,
      title: async () => 'Hung Close',
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      goto: async () => {
        Promise.reject(new Error('Assertion error: hung close timeout'))
        return new Promise(() => {})
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => null,
      close: async () => {},
    })
    return Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      routeWebSocket: async () => {},
      newCDPSession: async () => ({ send: async () => {}, on() {}, off() {}, detach: async () => {} }),
      cookies: async () => [],
      addCookies: async () => {},
      // Hang forever to force worker.js FATAL_CLOSE_TIMEOUT_MS (1500ms) path.
      close: () => new Promise(() => {}),
    })
  },
}
`)
  const pwUrl = pathToFileURL(stubFile).href
  const session = await openIsolatedBotBrowser({
    botId: 'b-exit-hook',
    profileRoot: join(dir, 'profiles'),
    playwrightUrl: pwUrl,
    logger: { warn: () => {} },
  })
  t.after(() => {
    if (existsSync(pidsFile)) {
      const { separatePid, samePid } = JSON.parse(readFileSync(pidsFile, 'utf8'))
      for (const pid of [separatePid, samePid]) {
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(-pid, 'SIGKILL') } catch {}
          try { process.kill(pid, 'SIGKILL') } catch {}
        }
      }
    }
  })

  await assert.rejects(
    () => session.open('https://example.test/trigger-hung-close'),
    /stopped unexpectedly.*Assertion error: hung close timeout/u,
  )
  // Await session.close() so the worker hits FATAL_CLOSE_TIMEOUT_MS (1500ms) and exits via process.exit(1).
  await session.close()
  const snap = JSON.parse(readFileSync(pidsFile, 'utf8'))
  assert.equal(snap.exitHookRan, true, 'worker timeout must run process.exit(1) so Playwright exit hook executes')
  const deadline = Date.now() + 2_000
  let separateAlive = true
  let sameAlive = true
  while (Date.now() < deadline && (separateAlive || sameAlive)) {
    try { process.kill(snap.separatePid, 0) } catch { separateAlive = false }
    try { process.kill(snap.samePid, 0) } catch { sameAlive = false }
    if (separateAlive || sameAlive) await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(separateAlive, false, 'separate-process-group Chromium-like child must be killed by exit hook')
  assert.equal(sameAlive, false, 'same-process-group descendant must be reaped externally by host')
})

test('delayed download after click RPC still enforces approval gate and session.close() terminates non-yielding runScript child', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-gate-and-script-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dlDir = join(dir, 'downloads')
  const savedMarker = join(dir, 'saved-download.txt')
  const stubFile = join(dir, 'stub-delayed-dl.mjs')
  writeFileSync(stubFile, `
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
const savedMarker = ${JSON.stringify(savedMarker)}
export const chromium = {
  async connectOverCDP() {
    const page = Object.assign(new EventEmitter(), {
      url: () => 'https://example.test/files',
      isClosed: () => false,
      title: async () => 'Files',
      ariaSnapshot: async () => '- document:\\n  - button "Download" [ref=e1]\\n',
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      mainFrame: () => ({
        url: () => 'https://example.test/files',
        name: () => '',
        parentFrame: () => null,
        childFrames: () => [],
        isDetached: () => false,
        locator: () => ({
          ariaSnapshot: async () => '- document:\\n  - button "Download" [ref=e1]\\n',
        }),
      }),
      frames: () => [page.mainFrame()],
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => null,
      locator: () => {
        const handle = {
          count: async () => 1,
          evaluate: async () => null,
          scrollIntoViewIfNeeded: async () => {},
          click: async () => {
            // Emit a delayed download AFTER click() resolves, within downloadGraceMs.
            setTimeout(() => {
              const dl = {
                suggestedFilename: () => 'report.pdf',
                url: () => 'https://example.test/report.pdf',
                saveAs: async path => { writeFileSync(savedMarker, path) },
                cancel: async () => {},
                delete: async () => {},
              }
              page.emit('download', dl)
            }, 40)
          },
        }
        handle.first = () => handle
        return handle
      },
      close: async () => {},
    })
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => [],
      addCookies: async () => {},
      close: async () => {},
    })
    return Object.assign(new EventEmitter(), {
      contexts: () => [context],
      isConnected: () => true,
      close: async () => {},
    })
  },
}
`)
  const pwUrl = pathToFileURL(stubFile).href
  const session = await openIsolatedBotBrowser({
    botId: 'b-delayed-dl',
    profileRoot: join(dir, 'profiles'),
    downloadDir: dlDir,
    downloadGraceMs: 150,
    playwrightUrl: pwUrl,
    connect: async () => 'http://127.0.0.1:9999/dl',
    logger: { warn: () => {} },
  })
  t.after(() => session.close())

  // Populate snapshot refs so click('e1') works.
  await session.snapshotText()
  const gatedActions = []
  const clickResult = await gateScope.run(async action => {
    gatedActions.push(action.kind)
    if (action.kind === 'download') {
      throw new Error('Download denied by approval gate')
    }
  }, () => session.click('e1'))

  assert.equal(gatedActions.includes('download'), true, 'delayed download after click must invoke approval gate')
  assert.match(String(clickResult), /Download denied by approval gate/u)
  assert.equal(existsSync(savedMarker), false, 'rejected delayed download must never call saveAs()')

  // Verify session.close() cleanly aborts an in-flight non-yielding runScript('while (true) {}')
  // without leaving an orphan script-child.js running.
  const hungScript = session.runScript('while (true) {}', { callId: 'c-loop', sessionId: 's-loop' })
  const hungRejected = assert.rejects(() => hungScript)
  await new Promise(resolve => setTimeout(resolve, 150))
  const closeStart = Date.now()
  await session.close()
  await hungRejected
  assert.equal(Date.now() - closeStart < 5_000, true, 'session.close() must promptly terminate non-yielding runScript')

  // Verify post-reply gate callbacks remain authorized AND unknown/missing callIds fail closed
  // (never silently resolving undefined).
  const fakeWorker = Object.assign(new EventEmitter(), {
    pid: undefined,
    connected: true,
    exitCode: null,
    signalCode: null,
    stderr: null,
    sent: [],
    send(msg, cb) {
      this.sent.push(msg)
      cb?.()
      if (msg.type === 'open') {
        queueMicrotask(() => this.emit('message', {
          type: 'opened',
          id: msg.id,
          result: { botId: 'b-gate-check', userDataDir: dir, headless: true, url: 'about:blank' },
        }))
      } else if (msg.type === 'call' && msg.method === 'click') {
        queueMicrotask(() => this.emit('message', { type: 'reply', id: msg.id, ok: true, value: 'ok', url: 'https://example.test/' }))
      } else if (msg.type === 'call' && msg.method === 'close') {
        queueMicrotask(() => {
          this.emit('message', { type: 'reply', id: msg.id, ok: true, value: undefined, url: '' })
          this.exitCode = 0
          this.connected = false
          this.emit('exit', 0, null)
          this.emit('close', 0, null)
        })
      }
      return true
    },
    disconnect() { this.connected = false },
    kill() { return true },
  })
  const fakeSession = await openIsolatedBotBrowser({
    botId: 'b-gate-check',
    profileRoot: join(dir, 'profiles'),
    forkImpl: () => fakeWorker,
    logger: { warn: () => {} },
  })
  t.after(() => fakeSession.close())
  const postReplyGateCalls = []
  await gateScope.run(async action => {
    postReplyGateCalls.push(action.kind)
    throw new Error('Rejected post-reply download')
  }, () => fakeSession.click('e1'))
  const clickCall = fakeWorker.sent.find(m => m.type === 'call' && m.method === 'click')
  assert.ok(clickCall?.id)
  // 1. Late gate callback for the already-replied click RPC must still invoke the gate and propagate rejection.
  fakeWorker.emit('message', { type: 'cb', cbId: 'cb-late', callId: clickCall.id, name: 'gate', args: [{ kind: 'download' }] })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(postReplyGateCalls, ['download'])
  const lateReply = fakeWorker.sent.find(m => m.type === 'cb-reply' && m.cbId === 'cb-late')
  assert.equal(lateReply?.ok, false)
  assert.match(lateReply?.error?.message ?? '', /Rejected post-reply download/u)
  // 2. Gate callback for an unknown callId must fail closed (ok: false), never resolve undefined.
  fakeWorker.emit('message', { type: 'cb', cbId: 'cb-missing', callId: 'req-nonexistent', name: 'gate', args: [{ kind: 'download' }] })
  await new Promise(resolve => setTimeout(resolve, 25))
  const missingReply = fakeWorker.sent.find(m => m.type === 'cb-reply' && m.cbId === 'cb-missing')
  assert.equal(missingReply?.ok, false)
  assert.match(missingReply?.error?.message ?? '', /approval context.*no longer available/u)
})

test('aborting exec.signal cancels single-step browser write approval under isolated worker', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-single-abort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pwUrl = writeStubPlaywright(dir)

  const tools = new Map()
  const disposers = []
  const ctx = {
    logger: { warn: () => {} },
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return () => {}
    },
    tools: {
      register(tool) { tools.set(tool.name, tool) },
    },
    get: () => undefined,
  }
  t.after(async () => {
    for (const d of disposers) await d?.()
  })

  let authSignal = null
  mountBrowserPlugin(ctx, {
    toolDefs: [
      {
        name: 'browser_open',
        needsBrowser: true,
        execute: (args, { session }) => session.open(args.url),
      },
      {
        name: 'browser_click',
        needsBrowser: true,
        execute: (args, { session }) => session.click(args.ref),
      },
    ],
    defineTool: def => def,
    keyOf: async () => 'bot-abort-single',
    profileRoot: join(dir, 'profiles'),
    headless: true,
    playwrightUrl: pwUrl,
    connect: async () => 'http://127.0.0.1:9999/abort-single',
    authorize: async (exec) => {
      authSignal = exec.signal
      assert.ok(authSignal instanceof AbortSignal && !authSignal.aborted)
      await new Promise((_resolve, reject) => {
        authSignal.addEventListener('abort', () => reject(new Error('The approval was cancelled. Nothing was done.')), { once: true })
      })
    },
  })

  await tools.get('browser_open').execute({ url: 'https://example.test/form' }, {})
  const controller = new AbortController()
  const clickRun = tools.get('browser_click').execute({ ref: 'e1' }, { signal: controller.signal })
  const start = Date.now()
  while (!authSignal && Date.now() - start < 3_000) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(authSignal, 'authorize must receive combined AbortSignal')
  assert.equal(authSignal.aborted, false)
  controller.abort(new Error('turn stopped'))
  await assert.rejects(clickRun, /approval was cancelled/u)
  assert.equal(authSignal.aborted, true, 'aborting exec.signal must cancel pending single-step approval under isolated worker')
})
