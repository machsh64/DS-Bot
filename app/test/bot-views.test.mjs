import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { BotViews, formatDiagnosticViews, isBotId, redactDiagnosticUrl } from '../src/bot-views.mjs'

// Windows makes a junction to a folder without special rights; elsewhere it is a plain
// symbolic link to the folder.
const folderLink = process.platform === 'win32' ? 'junction' : 'dir'

function fixture({ statePath, zoom = 1, ...extra } = {}) {
  const changes = []
  const handlers = new Map()
  const views = []
  class WebContents extends EventEmitter {
    constructor() {
      super()
      this.url = 'about:blank'
      this.loadedUrls = []
      this.reloadCount = 0
      this.zoomFactor = 1
      this.zoomMode = null
      this.closedCount = 0
      this.closedOptions = []
      this.audioMuted = undefined
      this.cdpCalls = []
      this.debugger = Object.assign(new EventEmitter(), {
        attached: false,
        attachCount: 0,
        detachCount: 0,
        isAttached() { return this.attached },
        attach() { this.attached = true; this.attachCount += 1 },
        detach() { this.attached = false; this.detachCount += 1 },
        sendCommand: async (method, params) => {
          if (!this.debugger.attached) throw new Error('Debugger is not attached')
          this.cdpCalls.push({ method, params })
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-a', url: 'https://example.com/' } } }
          return { method }
        },
      })
    }
    getURL() { return this.url }
    getTitle() { return this.url }
    isLoading() { return false }
    canGoBack() { return false }
    canGoForward() { return false }
    isDestroyed() { return false }
    setZoomFactor(factor) { this.zoomFactor = factor }
    setZoomMode(mode) { this.zoomMode = mode }
    setAudioMuted(muted) { this.audioMuted = muted }
    async loadURL(url) { this.url = url; this.loadedUrls.push(url) }
    reload() { this.reloadCount += 1 }
    async executeJavaScript(script) { return script }
    setWindowOpenHandler(handler) { this.windowOpenHandler = handler }
    close(options) { this.closedCount += 1; this.closedOptions.push(options) }
    focus() {}
  }
  class WebContentsView {
    constructor(options) {
      this.options = options
      this.webContents = new WebContents()
      views.push(this)
    }
    setBounds(bounds) { this.bounds = bounds }
    setVisible(visible) { this.visible = visible }
  }
  const guests = {
    storageFor(key) { return { partition: `persist:${key}` } },
    setDownloadHandler(key, handler) { handlers.set(key, handler) },
  }
  const added = []
  const removed = []
  let window = { webContents: { getZoomFactor: () => zoom }, contentView: { addChildView(view) { added.push(view) }, removeChildView(view) { removed.push(view) } } }
  const manager = new BotViews({ window: () => window, WebContentsView, guests, origin: () => 'http://127.0.0.1:43117', statePath, onChange: change => changes.push(change), ...extra })
  return { manager, handlers, views, changes, added, removed, setWindow: (next) => { window = next }, setZoom: (value) => { zoom = value } }
}

test('pane placement converts CSS pixels to window DIPs at the current page zoom', t => {
  const { manager, views, setZoom } = fixture({ zoom: 2 })
  t.after(() => manager.dispose())
  manager.create('a', { tabId: 'A' })
  const rect = { left: 120.25, top: 40.25, width: 400.25, height: 300.25 }
  manager.place('A', rect, true)
  assert.deepEqual(views[0].bounds, { x: 241, y: 81, width: 801, height: 601 })
  setZoom(0.5)
  manager.place('A', rect, true)
  assert.deepEqual(views[0].bounds, { x: 60, y: 20, width: 200, height: 150 })
  setZoom(1)
  manager.place('A', rect, true)
  assert.deepEqual(views[0].bounds, { x: 120, y: 40, width: 400, height: 300 })
  manager.place('A', null, false)
  assert.equal(views[0].visible, false)
  assert.deepEqual(views[0].bounds, { x: 120, y: 40, width: 400, height: 300 })
  assert.equal(manager.place('missing', rect, true), false)
})

test('Bot endpoint identifiers follow DSH session.create IDs', () => {
  assert.equal(isBotId('session-7e90ddf9-38a7-4c6c-b37a-1c445f771234'), true)
  assert.equal(isBotId('7e90ddf9-38a7-4c6c-b37a-1c445f771234'), false)
  assert.equal(isBotId('session-1'), false)
})

test('Bot endpoints accept only up to four absolute download roots', async t => {
  const { manager } = fixture()
  t.after(() => manager.dispose())
  await assert.rejects(() => manager.endpoint('a', { downloadRoots: ['relative'] }), /Invalid browser download roots/u)
  await assert.rejects(() => manager.endpoint('a', { downloadRoots: new Array(1) }), /Invalid browser download roots/u)
  await assert.rejects(() => manager.endpoint('a', { downloadRoots: ['/a', '/b', '/c', '/d', '/e'] }), /Invalid browser download roots/u)
  assert.match(await manager.endpoint('a', { downloadRoots: ['/a', '/b', '/c', '/d'] }), /^ws:\/\//u)
})

function openSocket(url, options) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options)
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

function closed(socket) {
  return new Promise(resolve => {
    socket.on('error', () => {})
    socket.once('close', resolve)
  })
}

function request(socket, id, method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), 1000)
    const onMessage = raw => {
      const message = JSON.parse(raw.toString())
      if (message.id !== id) return
      clearTimeout(timer)
      socket.off('message', onMessage)
      resolve(message)
    }
    socket.on('message', onMessage)
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}

test('CDP endpoint creates and loads an initial view for a Bot with no tabs', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const endpoint = await manager.endpoint('a')
  assert.deepEqual(views[0].webContents.loadedUrls, ['about:blank'])
  const socket = await openSocket(endpoint)
  t.after(() => socket.close())

  const targets = await request(socket, 1, 'Target.getTargets')
  assert.equal(targets.result.targetInfos.length, 1)
  assert.equal(targets.result.targetInfos[0].url, 'about:blank')
  const info = await request(socket, 2, 'Target.getTargetInfo')
  assert.equal(info.result.targetInfo.targetId, targets.result.targetInfos[0].targetId)
})

test('CDP relay limits targets and created tabs to the token Bot', async t => {
  const { manager } = fixture()
  t.after(() => manager.dispose())
  manager.create('a')
  manager.create('b')
  const [a, b] = await Promise.all([manager.endpoint('a'), manager.endpoint('b')])
  const socketA = await openSocket(a)
  const socketB = await openSocket(b)
  t.after(() => { socketA.close(); socketB.close() })
  const targetsA = await request(socketA, 1, 'Target.getTargets')
  const targetsB = await request(socketB, 2, 'Target.getTargets')
  assert.equal(targetsA.result.targetInfos.length, 1)
  assert.equal(targetsA.result.targetInfos[0].browserContextId, 'bot:a')
  assert.equal(targetsB.result.targetInfos.length, 1)
  assert.equal(targetsB.result.targetInfos[0].browserContextId, 'bot:b')
  const rootInfo = await request(socketA, 3, 'Target.getTargetInfo')
  assert.equal(rootInfo.result.targetInfo.targetId, targetsA.result.targetInfos[0].targetId)
  const foreignInfo = await request(socketA, 4, 'Target.getTargetInfo', { targetId: targetsB.result.targetInfos[0].targetId })
  assert.equal(foreignInfo.error.message, 'Browser tab does not belong to this Bot')
  const attached = await request(socketA, 5, 'Target.attachToTarget', { targetId: targetsA.result.targetInfos[0].targetId, flatten: true })
  const sessionId = attached.result.sessionId
  const pageEnabled = await request(socketA, 6, 'Page.enable', {}, sessionId)
  assert.equal(pageEnabled.sessionId, sessionId)
  assert.deepEqual(pageEnabled.result, { method: 'Page.enable' })
  const frameTree = await request(socketA, 7, 'Page.getFrameTree', {}, sessionId)
  assert.equal(frameTree.result.frameTree.frame.id, targetsA.result.targetInfos[0].targetId)
  const created = await request(socketA, 8, 'Target.createTarget', { url: 'about:blank' })
  assert.equal(created.result.targetId, manager.sync('a')[1].tabId)
  assert.equal(manager.sync('a').length, 2)
  assert.equal(manager.sync('b').length, 1)
})

test('CDP relay rejects invalid paths and Origin headers', async t => {
  const { manager } = fixture()
  t.after(() => manager.dispose())
  const endpoint = await manager.endpoint('a')
  const valid = await openSocket(endpoint)
  t.after(() => valid.close())
  const originSocket = new WebSocket(endpoint, { headers: { Origin: 'https://example.com' } })
  await closed(originSocket)
  const badPath = new WebSocket(endpoint.replace(/\/devtools\/browser\/[^/]+$/u, '/invalid'))
  await closed(badPath)
})

test('CDP download behavior saves to the Bot path and emits download events', async t => {
  const { manager, handlers, views } = fixture()
  t.after(() => manager.dispose())
  const rootPath = mkdtempSync(join(tmpdir(), 'bot-views-download-root-'))
  const downloadPath = join(rootPath, 'downloads')
  t.after(() => rmSync(rootPath, { recursive: true, force: true }))
  const entry = manager.create('a')
  const socket = await openSocket(await manager.endpoint('a', { downloadRoots: [rootPath] }))
  t.after(() => socket.close())
  const discovered = await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  assert.ok(discovered.result.sessionId)
  const sessionId = discovered.result.sessionId
  await request(socket, 2, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath })
  const events = []
  let resolveEvents
  const eventsReady = new Promise(resolve => { resolveEvents = resolve })
  socket.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (message.method?.startsWith('Browser.download')) {
      events.push(message)
      if (events.length === 3) resolveEvents()
    }
  })
  const saved = []
  const item = Object.assign(new EventEmitter(), {
    setSavePath(path) { saved.push(path) },
    getURL() { return 'https://example.com/file' },
    getFilename() { return 'report.pdf' },
    getReceivedBytes() { return 3 },
    getTotalBytes() { return 3 },
  })
  const event = { preventDefault() { throw new Error('download was unexpectedly prevented') } }
  handlers.get('bot:a')(event, item, views[0].webContents)
  item.emit('updated', {}, 'progressing')
  item.emit('done', {}, 'completed')
  await Promise.race([eventsReady, new Promise((_, reject) => setTimeout(() => reject(new Error('download events were not relayed')), 1000))])
  assert.equal(saved.length, 1)
  assert.match(saved[0], new RegExp(`^${realpathSync(downloadPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[/\\\\]`, 'u'))
  assert.equal(events[0].params.suggestedFilename, 'report.pdf')
  assert.equal(events.some(message => message.method === 'Browser.downloadProgress' && message.params.state === 'completed'), true)
  assert.equal(sessionId.length > 0, true)
})

test('CDP accepts a download root created after endpoint setup', async t => {
  const { manager, handlers, views } = fixture()
  t.after(() => manager.dispose())
  const parentPath = mkdtempSync(join(tmpdir(), 'bot-views-download-late-root-'))
  const rootPath = join(parentPath, 'downloads-root')
  t.after(() => rmSync(parentPath, { recursive: true, force: true }))
  const entry = manager.create('a')
  const socket = await openSocket(await manager.endpoint('a', { downloadRoots: [rootPath] }))
  t.after(() => socket.close())
  assert.equal(existsSync(rootPath), false)
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const downloadPath = join(rootPath, 'downloads')
  const response = await request(socket, 2, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath })
  assert.deepEqual(response.result, {})
  let savePath
  const item = Object.assign(new EventEmitter(), {
    setSavePath(path) { savePath = path; writeFileSync(path, 'download') },
    getURL() { return 'https://example.com/file' },
    getFilename() { return 'report.pdf' },
  })
  let prevented = false
  handlers.get('bot:a')({ preventDefault() { prevented = true } }, item, views[0].webContents)
  assert.equal(prevented, false)
  assert.equal(existsSync(savePath), true)
  assert.equal(readFileSync(savePath, 'utf8'), 'download')
})

test('download roots are isolated per Bot', async t => {
  const { manager, handlers, views } = fixture()
  t.after(() => manager.dispose())
  const rootA = mkdtempSync(join(tmpdir(), 'bot-views-download-a-'))
  const rootB = mkdtempSync(join(tmpdir(), 'bot-views-download-b-'))
  t.after(() => {
    rmSync(rootA, { recursive: true, force: true })
    rmSync(rootB, { recursive: true, force: true })
  })
  const entryA = manager.create('a')
  const entryB = manager.create('b')
  const [endpointA, endpointB] = await Promise.all([
    manager.endpoint('a', { downloadRoots: [rootA] }),
    manager.endpoint('b', { downloadRoots: [rootB] }),
  ])
  const socketA = await openSocket(endpointA)
  const socketB = await openSocket(endpointB)
  t.after(() => { socketA.close(); socketB.close() })
  await request(socketA, 1, 'Target.attachToTarget', { targetId: entryA.tabId, flatten: true })
  await request(socketB, 2, 'Target.attachToTarget', { targetId: entryB.tabId, flatten: true })
  await request(socketA, 3, 'Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: rootA })
  await request(socketB, 4, 'Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: rootA })
  let savedByA
  const accepted = Object.assign(new EventEmitter(), {
    setSavePath(path) { savedByA = path },
    getURL() { return 'https://example.com/file' },
    getFilename() { return 'report.pdf' },
  })
  handlers.get('bot:a')({ preventDefault() { throw new Error('Bot A download was refused') } }, accepted, views[0].webContents)
  assert.match(savedByA, new RegExp(`^${realpathSync(rootA).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[/\\\\]`, 'u'))
  let preventedForB = false
  const refused = Object.assign(new EventEmitter(), {
    setSavePath() { throw new Error('Bot B must not use Bot A download root') },
    getURL() { return 'https://example.com/file' },
    getFilename() { return 'report.pdf' },
  })
  handlers.get('bot:b')({ preventDefault() { preventedForB = true } }, refused, views[1].webContents)
  assert.equal(preventedForB, true)
})

test('cancelling a relay download removes its save path', async t => {
  const { manager, handlers, views } = fixture()
  t.after(() => manager.dispose())
  const downloadPath = mkdtempSync(join(tmpdir(), 'playwright-artifacts-bot-views-cancel-'))
  t.after(() => rmSync(downloadPath, { recursive: true, force: true }))
  const entry = manager.create('a')
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  await request(socket, 2, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath })
  const events = []
  socket.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (message.method?.startsWith('Browser.download')) events.push(message)
  })
  let savePath
  const item = Object.assign(new EventEmitter(), {
    setSavePath(path) { savePath = path; writeFileSync(path, 'partial') },
    getURL() { return 'https://example.com/file' },
    getFilename() { return 'report.pdf' },
    getReceivedBytes() { return 1 },
    getTotalBytes() { return 2 },
    async cancel() { this.emit('done', {}, 'cancelled') },
  })
  handlers.get('bot:a')({ preventDefault() {} }, item, views[0].webContents)
  let willBegin
  for (let tries = 0; tries < 100 && !willBegin; tries++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    willBegin = events.find(message => message.method === 'Browser.downloadWillBegin')
  }
  const guid = willBegin.params.guid
  await request(socket, 3, 'Browser.cancelDownload', { guid })
  for (let tries = 0; tries < 100 && existsSync(savePath); tries++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(existsSync(savePath), false)
})

test('CDP rejects outside, traversal, and symlink download paths and cancels downloads', async t => {
  const { manager, handlers, views } = fixture()
  t.after(() => manager.dispose())
  const rootPath = mkdtempSync(join(tmpdir(), 'bot-views-download-root-'))
  const outsidePath = mkdtempSync(join(tmpdir(), 'bot-views-download-outside-'))
  symlinkSync(outsidePath, join(rootPath, 'outside-link'), folderLink)
  t.after(() => {
    rmSync(rootPath, { recursive: true, force: true })
    rmSync(outsidePath, { recursive: true, force: true })
  })
  const entry = manager.create('a')
  const socket = await openSocket(await manager.endpoint('a', { downloadRoots: [rootPath] }))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const refusedPaths = [
    '/etc/x',
    join(rootPath, '..', 'bot-views-download-escape'),
    join(rootPath, 'outside-link'),
  ]
  let id = 2
  for (const downloadPath of refusedPaths) {
    await request(socket, id++, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: rootPath })
    const response = await request(socket, id++, 'Browser.setDownloadBehavior', { behavior: 'allow', downloadPath })
    assert.deepEqual(response.result, {})
    let prevented = false
    let savePath
    const item = Object.assign(new EventEmitter(), {
      setSavePath(path) { savePath = path },
      getURL() { return 'https://example.com/file' },
      getFilename() { return 'report.pdf' },
    })
    handlers.get('bot:a')({ preventDefault() { prevented = true } }, item, views[0].webContents)
    assert.equal(prevented, true)
    assert.equal(savePath, undefined)
  }
  await request(socket, id++, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: rootPath })
  await request(socket, id, 'Browser.setDownloadBehavior', { behavior: 'deny', downloadPath: rootPath })
  let denied = false
  const item = Object.assign(new EventEmitter(), {
    setSavePath() { throw new Error('denied downloads must not get a save path') },
    getURL() { return 'https://example.com/file' },
    getFilename() { return 'report.pdf' },
  })
  handlers.get('bot:a')({ preventDefault() { denied = true } }, item, views[0].webContents)
  assert.equal(denied, true)
})

test('CDP accepts a direct Playwright artifacts directory under os.tmpdir()', async t => {
  const { manager, handlers, views } = fixture()
  t.after(() => manager.dispose())
  const downloadPath = mkdtempSync(join(tmpdir(), 'playwright-artifacts-bot-views-'))
  t.after(() => rmSync(downloadPath, { recursive: true, force: true }))
  const entry = manager.create('a')
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const response = await request(socket, 2, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath })
  assert.deepEqual(response.result, {})
  let savePath
  const item = Object.assign(new EventEmitter(), {
    setSavePath(path) { savePath = path },
    getURL() { return 'https://example.com/file' },
    getFilename() { return 'report.pdf' },
  })
  let prevented = false
  handlers.get('bot:a')({ preventDefault() { prevented = true } }, item, views[0].webContents)
  assert.equal(prevented, false)
  assert.match(savePath, new RegExp(`^${realpathSync(downloadPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[/\\\\]`, 'u'))
})

test('a relay download is cancelled if its accepted directory is swapped for an outside symlink', async t => {
  const { manager, handlers, views } = fixture()
  t.after(() => manager.dispose())
  const rootPath = mkdtempSync(join(tmpdir(), 'bot-views-download-symlink-swap-'))
  const downloadPath = join(rootPath, 'downloads')
  const outsidePath = mkdtempSync(join(tmpdir(), 'bot-views-download-outside-'))
  t.after(() => rmSync(outsidePath, { recursive: true, force: true }))
  t.after(() => rmSync(rootPath, { recursive: true, force: true }))
  const entry = manager.create('a')
  const socket = await openSocket(await manager.endpoint('a', { downloadRoots: [rootPath] }))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const accepted = await request(socket, 2, 'Browser.setDownloadBehavior', {
    behavior: 'allowAndName',
    downloadPath,
  })
  assert.deepEqual(accepted.result, {})

  rmSync(downloadPath, { recursive: true, force: true })
  symlinkSync(outsidePath, downloadPath, folderLink)
  let prevented = false
  const item = Object.assign(new EventEmitter(), {
    setSavePath(path) { writeFileSync(path, 'outside') },
    getURL() { return 'https://example.com/file' },
    getFilename() { return 'report.pdf' },
  })
  handlers.get('bot:a')({ preventDefault() { prevented = true } }, item, views[0].webContents)
  assert.equal(prevented, true)
  assert.deepEqual(readdirSync(outsidePath), [])
})

test('user hold closes relay sockets, rejects endpoints, and allows a new endpoint after give-back', async t => {
  const { manager } = fixture()
  t.after(() => manager.dispose())
  const endpoint = await manager.endpoint('a')
  const socket = await openSocket(endpoint)
  const closedPromise = closed(socket)
  await manager.hold('a', true)
  await closedPromise
  await assert.rejects(() => manager.endpoint('a'), /The user has taken over this browser/u)
  await manager.hold('a', false)
  const resumed = await manager.endpoint('a')
  const resumedSocket = await openSocket(resumed)
  t.after(() => resumedSocket.close())
  assert.equal((await request(resumedSocket, 3, 'Target.getTargets')).result.targetInfos.length, 1)
})

test('navigation guard rejects the app origin and popup tabs work before relay attachment', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a')
  let prevented = false
  entry.view.webContents.emit('will-frame-navigate', { url: 'http://127.0.0.1:43117/settings', isMainFrame: true, preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  const popup = entry.view.webContents.windowOpenHandler({ url: 'http://127.0.0.1:43118/popup', postBody: undefined })
  assert.deepEqual(popup, { action: 'deny' })
  assert.equal(views.length, 2)
  assert.equal(manager.sync('a')[1].url, 'http://127.0.0.1:43118/popup')
})

test('saved active tabs restore their tab id and URL', async t => {
  const statePath = join(mkdtempSync(join(tmpdir(), 'bot-views-state-')), 'bot-views.json')
  t.after(() => rmSync(statePath, { force: true }))
  const first = fixture({ statePath })
  const entry = first.manager.create('a', { tabId: 'saved-tab', url: 'http://127.0.0.1:43118/form' })
  assert.equal(first.manager.create('a', { tabId: 'saved-tab' }), entry)
  first.manager.dispose()
  const second = fixture({ statePath })
  t.after(() => second.manager.dispose())
  const endpoint = await second.manager.endpoint('a')
  assert.equal(second.manager.sync('a')[0].tabId, entry.tabId)
  assert.equal(second.manager.sync('a')[0].url, 'http://127.0.0.1:43118/form')
  const socket = await openSocket(endpoint)
  t.after(() => socket.close())
})

test('the views stay hidden while the app’s card is up, and the shown ones come back after it', t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  manager.create('a', { tabId: 'A' })
  manager.create('a', { tabId: 'B' })
  const rect = { left: 0, top: 0, width: 400, height: 300 }
  manager.place('A', rect, true)
  manager.cover(true)
  assert.deepEqual(views.map(view => view.visible), [false, false])
  // The page places its view again while the card is up: it still waits.
  manager.place('B', rect, true)
  assert.equal(views[1].visible, false)
  manager.cover(false)
  assert.deepEqual(views.map(view => view.visible), [true, true])
  manager.place('A', rect, false)
  manager.cover(true)
  manager.cover(false)
  assert.deepEqual(views.map(view => view.visible), [false, true])
})

test('closing the active saved tab preserves the replacement after another page updates', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-views-active-state-'))
  const statePath = join(directory, 'bot-views.json')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const first = fixture({ statePath })
  first.manager.create('a', { tabId: 'A', url: 'http://127.0.0.1:43118/a' })
  first.manager.create('a', { tabId: 'B', url: 'http://127.0.0.1:43118/b' })
  first.manager.create('a', { tabId: 'C', url: 'http://127.0.0.1:43118/c' })
  first.manager.place('B', { left: 0, top: 0, width: 400, height: 300 }, true)
  await first.manager.close('a', 'B')
  first.views[0].webContents.url = 'http://127.0.0.1:43118/a-updated'
  first.views[0].webContents.emit('did-navigate')
  first.manager.dispose()

  const second = fixture({ statePath })
  t.after(() => second.manager.dispose())
  await second.manager.endpoint('a')
  assert.deepEqual(second.manager.sync('a').map(({ tabId, url }) => ({ tabId, url })), [
    { tabId: 'C', url: 'http://127.0.0.1:43118/c' },
  ])
})

test('saved file and app-origin URLs restore as blank with their tab ids', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-views-unsafe-state-'))
  const statePath = join(directory, 'bot-views.json')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(statePath, JSON.stringify({ version: 1, bots: {
    file: { tabs: [{ tabId: 'file-tab', url: 'file:///etc/passwd', title: 'passwd' }], active: 'file-tab' },
    app: { tabs: [{ tabId: 'app-tab', url: 'http://127.0.0.1:43117/settings', title: 'Settings' }], active: 'app-tab' },
  } }))
  const { manager } = fixture({ statePath })
  t.after(() => manager.dispose())
  const stored = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.deepEqual(stored.bots.file.tabs, [{ tabId: 'file-tab', url: 'about:blank', title: '' }])
  assert.deepEqual(stored.bots.app.tabs, [{ tabId: 'app-tab', url: 'about:blank', title: '' }])
  for (const [botId, tabId] of [['file', 'file-tab'], ['app', 'app-tab']]) {
    await manager.endpoint(botId)
    assert.deepEqual(manager.sync(botId).map(({ tabId: actualId, url }) => ({ tabId: actualId, url })), [
      { tabId, url: 'about:blank' },
    ])
  }
})

test('load errors remain published until a real main-frame navigation starts', async t => {
  const { manager, views, changes } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a')
  const contents = views[0].webContents
  contents.emit('did-fail-load', {}, -105, 'offline', contents.getURL(), true)
  contents.emit('did-stop-loading')
  assert.equal(changes.at(-1).error, 'offline')
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  assert.equal(changes.at(-1).error, null)
  assert.ok(entry)
})

test('a tab whose window is gone joins the next window', async t => {
  const { manager, views, added } = fixture()
  t.after(() => manager.dispose())
  manager.create('a')
  assert.equal(added.length, 1, 'the view belongs to the window')
  // The window is gone, but its view is still alive.
  manager.release()
  const next = { contentView: { addChildView(view) { added.push(view) } } }
  manager.attach(next)
  assert.equal(added.length, 2, 'the view joins the next window')
  assert.equal(added[1], views[0], 'it is the same view')
})

test('a view that went with its window is dropped', async t => {
  const { manager, views, added } = fixture()
  t.after(() => manager.dispose())
  manager.create('a')
  views[0].webContents.isDestroyed = () => true
  manager.release()
  const next = { contentView: { addChildView(view) { added.push(view) } } }
  manager.attach(next)
  assert.equal(added.length, 1, 'the dead view is not attached again')
  assert.deepEqual(manager.sync('a'), [], 'the tab is gone')
})

test('a view that is built without a window waits for one', async t => {
  const { manager, views, added, setWindow } = fixture()
  t.after(() => manager.dispose())
  setWindow(undefined)
  manager.create('a')
  assert.equal(added.length, 0, 'there is no window to hold it')
  const next = { contentView: { addChildView(view) { added.push(view) } } }
  manager.attach(next)
  assert.equal(added.length, 1, 'the view joins the window that comes')
  assert.equal(added[0], views[0], 'it is the same view')
})

test('CDP debugger attaches lazily on first WS attach, short-circuits idle messages, and detaches when last session leaves', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const dbg = views[0].webContents.debugger
  assert.equal(dbg.attachCount, 0, 'create() must not eagerly attach CDP debugger')
  assert.equal(dbg.attached, false)

  const socket = await openSocket(await manager.endpoint('a'))
  assert.equal(dbg.attachCount, 0, 'opening socket alone does not attach debugger before Target.attachToTarget')
  const attached = await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  assert.equal(dbg.attachCount, 1, 'first Target.attachToTarget attaches CDP debugger once')
  assert.equal(dbg.attached, true)

  // Detaching the root session detaches the debugger when no sessions remain.
  await request(socket, 2, 'Target.detachFromTarget', { sessionId: attached.result.sessionId })
  assert.equal(dbg.detachCount, 1, 'last session detach detaches CDP debugger')
  assert.equal(dbg.attached, false)

  // Debugger message with 0 sessions short-circuits before structuredClone (passing uncloneable function does not throw!).
  assert.doesNotThrow(() => dbg.emit('message', {}, 'Runtime.consoleAPICalled', { bad: () => {} }))

  // Re-attach then simulate external Electron debugger 'detach' -> next CDP command recovers by re-attaching.
  const reattached = await request(socket, 3, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  assert.equal(dbg.attachCount, 2)
  dbg.attached = false
  dbg.emit('detach', {}, 'target closed')
  const recovered = await request(socket, 4, 'Page.getFrameTree', {}, reattached.result.sessionId)
  assert.equal(recovered.error, undefined, 'CDP command after external detach must re-attach and succeed')
  assert.equal(dbg.attachCount, 3, 'external detach triggers transparent re-attach on next command')

  const done = closed(socket)
  socket.close()
  await done
  const deadline = Date.now() + 2000
  while (dbg.attached && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(dbg.detachCount, 2, 'closing WS client detaches CDP debugger')
  assert.equal(dbg.attached, false)
})

test('BotViews debounces async persistence, skips bounds-only place() writes, and flushes synchronously on dispose', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-views-debounce-'))
  const statePath = join(dir, 'bot-views.json')
  const { manager } = fixture({ statePath, persistDebounceMs: 40 })
  t.after(() => {
    manager.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  manager.create('a', { tabId: 'T1', url: 'http://127.0.0.1:43118/one' })
  // Immediately after create(), state file is NOT yet synchronously written.
  assert.equal(existsSync(statePath), false, 'create() debounces persist instead of blocking with writeFileSync')
  let before
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    if (existsSync(statePath)) {
      try {
        before = JSON.parse(readFileSync(statePath, 'utf8'))
        break
      } catch {}
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(before !== undefined, 'debounced async persist writes state')
  assert.equal(before.bots.a.active, 'T1')

  // Repeated bounds-only place() updates on already-active T1 must not rewrite disk.
  writeFileSync(statePath, '{"sentinel":true}')
  manager.place('T1', { left: 10, top: 10, width: 300, height: 200 }, true)
  manager.place('T1', { left: 20, top: 20, width: 400, height: 300 }, true)
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(readFileSync(statePath, 'utf8'), '{"sentinel":true}', 'pure bounds updates do not trigger disk writes')

  // Dispose flushes dirty state synchronously.
  manager.create('a', { tabId: 'T2', url: 'http://127.0.0.1:43118/two' })
  manager.dispose()
  const after = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(after.bots.a.active, 'T2', 'dispose() flushes synchronously')
})

test('BotViews enforces maxLiveViews LRU eviction safely with real createBotBrowsers, ownership isolation, and transparent read/reload', async t => {
  const { createBotBrowsers } = await import('../../ds-bot/src/client/bot-browsers.js')
  const { createSource } = await import('../../ds-bot/src/client/sources.js')
  const listeners = new Set()
  const { manager, views, changes } = fixture({
    maxLiveViews: 2,
    idleMs: 0,
    onChange(event) { for (const fn of listeners) fn(event) },
  })
  t.after(() => manager.dispose())

  const bridge = {
    views: {
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      async create(botId, tabId, url) { manager.create(botId, { tabId, url: url || 'about:blank' }) },
      async place(tabId, rect, visible) { return manager.place(tabId, rect, visible) },
      async navigate(botId, tabId, url) { return manager.operate(botId, 'navigate', { tabId, url }) },
      async command(botId, tabId, command) { return manager.operate(botId, 'command', { tabId, command }) },
      async focus(botId, tabId) { return manager.operate(botId, 'focus', { tabId }) },
      async read(botId, tabId, script) { return manager.operate(botId, 'read', { tabId, script }) },
      async close(botId, tabId) { return manager.close(botId, tabId) },
      async sync(botId) { return manager.sync(botId) },
    },
  }
  const storageMap = new Map()
  const storage = { getItem: k => storageMap.get(k) ?? null, setItem: (k, v) => storageMap.set(k, String(v)) }
  const browsers = createBotBrowsers({ bridge, createSource, storage, document: {} })
  t.after(() => browsers.dispose())

  const tab1 = browsers.openTab('a', 'http://127.0.0.1:43118/1')
  await browsers.show(tab1, { left: 0, top: 0, width: 400, height: 300 }, true)
  const tab2 = browsers.openTab('a', 'http://127.0.0.1:43118/2')
  // Wait for tab2 creation without showing it (tab1 stays shown).
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const tab3 = browsers.openTab('a', 'http://127.0.0.1:43118/3')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(views[0].webContents.closedCount, 0, 'shown view T1 is never evicted')
  assert.equal(views[1].webContents.closedCount, 1, 'LRU hidden view T2 is evicted')
  assert.deepEqual(views[1].webContents.closedOptions[0], { waitForBeforeUnload: false })
  assert.equal(changes.some(c => c.type === 'closed' && c.tabId === tab2), false, 'LRU eviction must NOT emit closed')
  assert.equal(views.length, 3, 'silent eviction must not trigger client preview() to resurrect T2 immediately')

  // Cross-Bot create() with a dormant tabId owned by Bot 'a' must throw.
  assert.throws(() => manager.create('b', { tabId: tab2, url: 'http://127.0.0.1:43118/steal' }), /another Bot/)

  // Hidden place() on dormant tab2 must NOT resurrect it.
  assert.equal(manager.place(tab2, { left: 0, top: 0, width: 400, height: 300 }, false), true)
  assert.equal(views.length, 3, 'hidden place() keeps dormant tab unloaded')

  // Reload on dormant tab2 resurrects with loadURL once (no duplicate contents.reload()).
  assert.equal(await manager.operate('a', 'command', { tabId: tab2, command: 'reload' }), true)
  assert.equal(views.length, 4)
  assert.equal(views[3].webContents.reloadCount, 0, 'dormant reload uses initial loadURL without duplicate reload()')

  // Evict tab2 again by creating tab4, then read() on dormant tab2 resurrects and reads cleanly.
  manager.create('a', { tabId: 'T4', url: 'http://127.0.0.1:43118/4' })
  const readResult = await manager.operate('a', 'read', { tabId: tab2, script: 'document.title' })
  assert.equal(readResult, 'document.title', 'operate(read) on dormant tab transparently resurrects and reads')

  // Showing an evicted tab lazily recreates it with its saved URL.
  assert.equal(manager.place(tab3, { left: 0, top: 0, width: 400, height: 300 }, true), true)
})

test('BotViews idle timer evicts idle hidden views, mutes hidden views, composes windowHidden/cover/systemPaused, caps popups, and cleans up on forget', async t => {
  const { manager, views } = fixture({ idleMs: 40, maxTabsPerBot: 3 })
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1', url: 'http://127.0.0.1:43118/1' })
  assert.equal(views[0].webContents.audioMuted, true, 'newly created hidden view starts muted')

  manager.place('T1', { left: 0, top: 0, width: 400, height: 300 }, true)
  assert.equal(views[0].visible, true)
  assert.equal(views[0].webContents.audioMuted, false, 'shown view is unmuted')

  // setWindowHidden and cover compose independently.
  manager.setWindowHidden(true)
  assert.equal(views[0].visible, false)
  assert.equal(views[0].webContents.audioMuted, true, 'windowHidden mutes views')
  manager.cover(true)
  manager.cover(false)
  assert.equal(views[0].visible, false, 'clearing cover while windowHidden keeps views hidden')
  manager.setWindowHidden(false)
  assert.equal(views[0].visible, true)
  assert.equal(views[0].webContents.audioMuted, false)

  manager.setSystemPaused(true)
  assert.equal(views[0].visible, false)
  assert.equal(views[0].webContents.audioMuted, true)
  manager.setSystemPaused(false)
  assert.equal(views[0].visible, true)

  // Popup cap enforces maxTabsPerBot = 3.
  for (let i = 0; i < 5; i += 1) {
    entry.view.webContents.windowOpenHandler({ url: `http://127.0.0.1:43118/p${i}`, postBody: undefined })
  }
  assert.equal(manager.sync('a').length, 3, 'popups are capped at maxTabsPerBot')

  // Idle timer evicts hidden idle tabs (T1 is shown, popups are hidden).
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(manager.sync('a').length, 1, 'hidden idle popups are evicted while shown T1 stays live')
  assert.equal(manager.sync('a')[0].tabId, 'T1')

  // forget(botId) terminates connected WS clients.
  const socket = await openSocket(await manager.endpoint('a'))
  const wsClosed = closed(socket)
  await manager.forget('a')
  await wsClosed
  assert.equal(manager.sync('a').length, 0)
})

test('BotViews ignores did-stop-loading emitted during eviction/close and preserves URL/title across async dormant navigate', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-views-r2-'))
  const statePath = join(dir, 'bot-views.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const changes = []
  const views = []
  let deferLoad = false
  let finishDeferredLoad
  class AsyncWebContents extends EventEmitter {
    constructor() {
      super()
      this.url = ''
      this.title = ''
      this.loading = false
      this.destroyed = false
      this.debugger = Object.assign(new EventEmitter(), {
        attached: false,
        isAttached() { return this.attached },
        attach() { this.attached = true },
        detach() { this.attached = false },
        async sendCommand() { return {} },
      })
    }
    getURL() { return this.url }
    getTitle() { return this.title }
    isLoading() { return this.loading }
    canGoBack() { return false }
    canGoForward() { return false }
    isDestroyed() { return this.destroyed }
    setAudioMuted() {}
    setWindowOpenHandler() {}
    focus() {}
    async executeJavaScript(script) { return `${this.url}:${script}` }
    loadURL(url) {
      if (!deferLoad) {
        this.url = url
        this.title = `Title(${url})`
        return Promise.resolve()
      }
      this.loading = true
      return new Promise((resolve, reject) => {
        finishDeferredLoad = (err) => {
          this.loading = false
          if (err) { reject(err); return }
          this.url = url
          this.title = `Title(${url})`
          this.emit('did-navigate')
          this.emit('did-stop-loading')
          resolve()
        }
      })
    }
    close() {
      // Real Electron fires did-stop-loading before isDestroyed() flips true!
      this.emit('did-stop-loading')
      this.destroyed = true
    }
  }
  class AsyncWebContentsView {
    constructor() { this.webContents = new AsyncWebContents(); views.push(this) }
    setBounds() {}
    setVisible() {}
  }
  const win = {
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: { getZoomFactor: () => 1 },
  }
  const manager = new BotViews({
    window: () => win,
    WebContentsView: AsyncWebContentsView,
    guests: { storageFor: k => ({ partition: `persist:${k}` }), setDownloadHandler() {} },
    origin: () => 'http://127.0.0.1:43117',
    onChange: ev => changes.push(ev),
    statePath,
    maxLiveViews: 2,
    idleMs: 0,
    persistDebounceMs: 10,
  })
  t.after(() => manager.dispose())

  manager.create('a', { tabId: 'T1', url: 'http://127.0.0.1:43118/1' })
  manager.place('T1', { left: 0, top: 0, width: 400, height: 300 }, true)
  manager.create('a', { tabId: 'T2', url: 'http://127.0.0.1:43118/2' })
  views[1].webContents.emit('page-favicon-updated', {}, ['data:image/png;base64,AA=='])
  const changesBeforeEvict = changes.length
  // Creating T3 evicts T2; close() fires did-stop-loading which MUST be ignored by #publish.
  manager.create('a', { tabId: 'T3', url: 'http://127.0.0.1:43118/3' })
  assert.equal(changes.slice(changesBeforeEvict).some(c => c.tabId === 'T2'), false, 'evicted view did-stop-loading must not emit changed')

  // Closing T3 whose close() emits did-stop-loading must NOT re-save T3 into #saved or emit post-close changed.
  const beforeClose = changes.length
  await manager.close('a', 'T3')
  assert.equal(changes.slice(beforeClose).filter(c => c.tabId === 'T3').length, 1)
  assert.equal(changes.at(-1).type, 'closed')
  manager.dispose()
  const persistedAfterClose = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(persistedAfterClose.bots.a.tabs.some(tab => tab.tabId === 'T3'), false, 'closed tab must not be re-saved by did-stop-loading')

  // Test async dormant resurrection + operate('navigate') awaiting rawInitialLoad and preserving metadata.
  const changes2 = []
  views.length = 0
  const manager2 = new BotViews({
    window: () => win,
    WebContentsView: AsyncWebContentsView,
    guests: { storageFor: k => ({ partition: `persist:${k}` }), setDownloadHandler() {} },
    origin: () => 'http://127.0.0.1:43117',
    onChange: ev => changes2.push(ev),
    maxLiveViews: 2,
    idleMs: 0,
  })
  t.after(() => manager2.dispose())
  manager2.create('a', { tabId: 'T1', url: 'http://127.0.0.1:43118/1' })
  manager2.place('T1', { left: 0, top: 0, width: 400, height: 300 }, true)
  manager2.create('a', { tabId: 'T2', url: 'http://127.0.0.1:43118/2' })
  views[1].webContents.emit('page-favicon-updated', {}, ['data:image/png;base64,BB=='])
  manager2.create('a', { tabId: 'T3', url: 'http://127.0.0.1:43118/3' }) // evicts T2

  deferLoad = true
  let navResolved = false
  const navPromise = manager2.operate('a', 'navigate', { tabId: 'T2', url: 'http://127.0.0.1:43118/2-new' }).then(() => { navResolved = true })
  await new Promise(resolve => setImmediate(resolve))
  const resurrectEvent = changes2.at(-1)
  assert.equal(resurrectEvent.type, 'changed', 'resurrection emits changed rather than blank created')
  assert.equal(resurrectEvent.url, 'http://127.0.0.1:43118/2-new', 'initial URL is preserved while loadURL is pending')
  assert.equal(resurrectEvent.title, 'Title(http://127.0.0.1:43118/2)', 'saved title is preserved until navigation commits')
  assert.equal(resurrectEvent.favicon, 'data:image/png;base64,BB==', 'saved favicon is preserved across dormancy')
  assert.equal(resurrectEvent.loading, true, 'resurrection reports loading: true until loadURL finishes')
  assert.equal(navResolved, false, 'dormant operate(navigate) awaits loadURL completion')
  finishDeferredLoad()
  await navPromise
  assert.equal(navResolved, true)
  assert.equal(await manager2.operate('a', 'read', { tabId: 'T2', script: 'ok' }), 'http://127.0.0.1:43118/2-new:ok')
})

test('Bot browser views never steal focus over CDP and return focus to main window when hidden, covered, or closed', async t => {
  const { manager, views, setWindow } = fixture()
  t.after(() => manager.dispose())
  let mainFocusCalls = 0
  let windowFocused = true
  const added = []
  const removed = []
  setWindow({
    isFocused: () => windowFocused,
    webContents: {
      getZoomFactor: () => 1,
      isDestroyed: () => false,
      focus: () => { mainFocusCalls += 1 },
    },
    contentView: {
      addChildView(view) { added.push(view) },
      removeChildView(view) { removed.push(view) },
    },
  })

  const entry = manager.create('a', { tabId: 'T1' })
  let view1FocusCalls = 0
  let view1Focused = false
  views[0].webContents.focus = () => { view1FocusCalls += 1; view1Focused = true }
  views[0].webContents.isFocused = () => view1Focused

  // CDP createTarget & activateTarget must never steal native focus from the composer.
  const endpoint = await manager.endpoint('a')
  const socket = await openSocket(endpoint)
  t.after(() => socket.close())
  const created = await request(socket, 1, 'Target.createTarget', { url: 'about:blank' })
  let view2FocusCalls = 0
  views[1].webContents.focus = () => { view2FocusCalls += 1 }
  await request(socket, 2, 'Target.activateTarget', { targetId: entry.tabId })
  await request(socket, 3, 'Target.activateTarget', { targetId: created.result.targetId })
  assert.equal(view1FocusCalls, 0, 'CDP activateTarget must not steal native focus')
  assert.equal(view2FocusCalls, 0, 'CDP createTarget/activateTarget must not steal native focus')

  // operate('focus') ignores hidden views and focuses visible views.
  await manager.operate('a', 'focus', { tabId: 'T1' })
  assert.equal(view1FocusCalls, 0, 'hidden view must not take focus')
  manager.place('T1', { left: 0, top: 0, width: 400, height: 300 }, true)
  await manager.operate('a', 'focus', { tabId: 'T1' })
  assert.equal(view1FocusCalls, 1, 'visible view takes focus when explicitly requested')

  // Covering the view returns focus to main window.
  manager.cover(true)
  assert.equal(mainFocusCalls, 1, 'covering a focused view returns focus to the main window')
  manager.cover(false)
  view1Focused = true

  // Hiding the view via place(..., false) returns focus to main window.
  manager.place('T1', null, false)
  assert.equal(mainFocusCalls, 2, 'hiding a focused view returns focus to the main window')

  // Closing a visible focused view returns focus, unless the window itself is unfocused.
  manager.place('T1', { left: 0, top: 0, width: 400, height: 300 }, true)
  view1Focused = true
  windowFocused = false
  manager.place('T1', null, false)
  assert.equal(mainFocusCalls, 2, 'must not steal OS focus when the main window is unfocused')

  windowFocused = true
  manager.place('T1', { left: 0, top: 0, width: 400, height: 300 }, true)
  view1Focused = true
  // Window hidden or system paused must NOT re-focus the window even if isFocused() is still true.
  manager.setWindowHidden(true)
  assert.equal(mainFocusCalls, 2, 'setWindowHidden(true) must not call mainWindow.webContents.focus()')
  manager.setWindowHidden(false)
  view1Focused = true
  manager.setSystemPaused(true)
  assert.equal(mainFocusCalls, 2, 'setSystemPaused(true) must not call mainWindow.webContents.focus()')
  manager.setSystemPaused(false)
  view1Focused = true
  // Closing a covered (invisible) tab must NOT call main.focus() again.
  manager.cover(true)
  assert.equal(mainFocusCalls, 3, 'covering visible focused view returns focus once')
  await manager.close('a', 'T1')
  assert.equal(mainFocusCalls, 3, 'closing an already covered/hidden view must not return focus a second time')

  // Closing an actively visible focused view returns focus to main window.
  manager.cover(false)
  manager.place(created.result.targetId, { left: 0, top: 0, width: 400, height: 300 }, true)
  views[1].webContents.isFocused = () => true
  await manager.close('a', created.result.targetId)
  assert.equal(mainFocusCalls, 4, 'closing a visible focused view returns focus to the main window')
})

async function flushMicrotasks(turns = 6) {
  for (let index = 0; index < turns; index += 1) await new Promise(resolve => setImmediate(resolve))
}

async function waitUntil(condition, message) {
  const deadline = Date.now() + 1000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function queuedAttachRace(t) {
  const { manager, views, changes } = fixture({ maxLiveViews: 1, idleMs: 0 })
  t.after(() => manager.dispose())
  const first = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  const root = await request(socket, 1, 'Target.attachToTarget', { targetId: first.tabId, flatten: true })
  const second = manager.create('a', { tabId: 'T2' })
  const dbg = views[0].webContents.debugger
  const sendCommand = dbg.sendCommand.bind(dbg)
  let startEnable
  let releaseEnable
  const enableStarted = new Promise(resolve => { startEnable = resolve })
  const enableGate = new Promise(resolve => { releaseEnable = resolve })
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (method === 'Page.enable') {
      startEnable()
      await enableGate
    }
    return sendCommand(method, params, childSessionId)
  }
  socket.send(JSON.stringify({ id: 2, method: 'Page.enable', params: {}, sessionId: root.result.sessionId }))
  await enableStarted
  socket.send(JSON.stringify({ id: 3, method: 'Target.attachToTarget', params: { targetId: second.tabId, flatten: true } }))
  socket.send(JSON.stringify({ id: 4, method: 'Target.createTarget', params: { url: 'about:blank' } }))
  await new Promise(resolve => setTimeout(resolve, 10))
  return { manager, views, changes, socket, first, second, releaseEnable }
}

function assertQueuedAttachDropped({ manager, views, changes }) {
  assert.equal(views[1].webContents.debugger.attachCount, 0, 'the queued attach must not attach the second view debugger')
  assert.equal(manager.sync('a').find(entry => entry.tabId === 'T2')?.botAttached ?? false, false)
  assert.equal(changes.some(change => change.tabId === 'T2' && change.botAttached === true), false)
}

function assertViewsEvictable(manager) {
  manager.create('a', { tabId: 'T3' })
  assert.deepEqual(manager.sync('a').map(entry => entry.tabId), ['T3'])
  assert.equal(manager.sync('a')[0].botAttached, false)
}

test('CDP close drops a queued attach behind an in-flight command and leaves views evictable', async t => {
  const race = await queuedAttachRace(t)
  const done = closed(race.socket)
  race.socket.close()
  await done
  await waitUntil(
    () => race.manager.sync('a').find(entry => entry.tabId === 'T1')?.botAttached === false,
    'the server did not clean up the closed socket session',
  )
  race.releaseEnable()
  await flushMicrotasks()
  assertQueuedAttachDropped(race)
  assert.equal(race.views[0].webContents.debugger.attached, false, 'the in-flight command must not reattach the first view debugger')
  assertViewsEvictable(race.manager)
})

test('user hold drops queued CDP attach work without leaked sessions and leaves views evictable', async t => {
  const race = await queuedAttachRace(t)
  const done = closed(race.socket)
  await race.manager.hold('a', true)
  await done
  await waitUntil(
    () => race.manager.sync('a').find(entry => entry.tabId === 'T1')?.botAttached === false,
    'hold did not clean up the socket session',
  )
  race.releaseEnable()
  await flushMicrotasks()
  assertQueuedAttachDropped(race)
  assertViewsEvictable(race.manager)
})

test('forget drops queued CDP attach work without resurrecting a removed Bot view', async t => {
  const race = await queuedAttachRace(t)
  const done = closed(race.socket)
  await race.manager.forget('a')
  await done
  race.releaseEnable()
  await flushMicrotasks()
  assertQueuedAttachDropped(race)
  assert.equal(race.manager.sync('a').length, 0)
  assert.equal(race.views.length, 2, 'the queued command must not create another view')
})

test('dispose drops queued CDP attach work without resurrecting a removed Bot view', async t => {
  const race = await queuedAttachRace(t)
  const done = closed(race.socket)
  race.manager.dispose()
  await done
  race.releaseEnable()
  await flushMicrotasks()
  assertQueuedAttachDropped(race)
  assert.equal(race.manager.sync('a').length, 0)
  assert.equal(race.views.length, 2, 'the queued command must not create another view')
})

function emitNativeChild(dbg, nativeId) {
  dbg.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: nativeId,
    targetInfo: { targetId: nativeId, type: 'iframe', title: '', url: 'about:blank', attached: true },
  }, nativeId)
}

test('CDP commands from one socket run strictly in FIFO order', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  const attached = await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const dbg = views[0].webContents.debugger
  const sendCommand = dbg.sendCommand.bind(dbg)
  const seen = []
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (['Page.enable', 'Runtime.enable', 'Page.getFrameTree'].includes(method)) seen.push(method)
    if (method === 'Page.enable') await new Promise(resolve => setImmediate(resolve))
    return sendCommand(method, params, childSessionId)
  }
  const responses = []
  socket.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (message.id >= 2) responses.push(message)
  })
  socket.send(JSON.stringify({ id: 2, method: 'Page.enable', params: {}, sessionId: attached.result.sessionId }))
  socket.send('null')
  socket.send(JSON.stringify({ id: 3, method: 'Runtime.enable', params: {}, sessionId: attached.result.sessionId }))
  socket.send(JSON.stringify({ id: 4, method: 'Page.getFrameTree', params: {}, sessionId: attached.result.sessionId }))
  await waitUntil(() => responses.length === 3, 'queued FIFO commands did not finish')
  assert.deepEqual(seen, ['Page.enable', 'Runtime.enable', 'Page.getFrameTree'])
  assert.deepEqual(responses.map(message => message.id), [2, 3, 4])
})

test('CDP FIFO queue stops at end and absorbs a late in-flight rejection', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  const attached = await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const dbg = views[0].webContents.debugger
  const sendCommand = dbg.sendCommand.bind(dbg)
  let enableStarted = false
  let rejectEnable
  const enableGate = new Promise((_, reject) => { rejectEnable = reject })
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (method === 'Page.enable') {
      enableStarted = true
      return enableGate
    }
    return sendCommand(method, params, childSessionId)
  }
  const unhandled = []
  const onUnhandled = reason => { unhandled.push(String(reason?.message ?? reason)) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  const replies = []
  socket.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (message.id === 2 || message.id === 3) replies.push(message)
  })
  socket.send(JSON.stringify({ id: 2, method: 'Page.enable', params: {}, sessionId: attached.result.sessionId }))
  await waitUntil(() => enableStarted, 'the in-flight command did not start')
  socket.send(JSON.stringify({ id: 3, method: 'Target.createTarget', params: { url: 'about:blank' } }))
  const done = closed(socket)
  socket.close()
  await done
  rejectEnable(new Error('late debugger failure'))
  await flushMicrotasks()
  assert.equal(views.length, 1, 'the queued createTarget must not run after end')
  assert.deepEqual(replies, [], 'late in-flight settlement must not write to the closed socket')
  assert.deepEqual(unhandled, [])
})

test('user hold waits for native child detaches before releasing the debugger', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const dbg = views[0].webContents.debugger
  emitNativeChild(dbg, 'native-child')
  const sendCommand = dbg.sendCommand.bind(dbg)
  const order = []
  let nativeStarted = false
  let releaseNative
  const nativeGate = new Promise(resolve => { releaseNative = resolve })
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (method === 'Target.detachFromTarget' && params.sessionId === 'native-child') {
      nativeStarted = true
      order.push('native-detach-start')
      await nativeGate
      order.push('native-detach-end')
      return {}
    }
    return sendCommand(method, params, childSessionId)
  }
  const detach = dbg.detach.bind(dbg)
  dbg.detach = () => {
    order.push('debugger-detach')
    detach()
  }
  let settled = false
  const holdPromise = manager.hold('a', true).then(() => { settled = true })
  await waitUntil(() => nativeStarted, 'native child detach did not start')
  await flushMicrotasks(2)
  assert.equal(settled, false, 'hold must wait for the native detach')
  assert.deepEqual(order, ['native-detach-start'], 'debugger.detach must not run before the native detach finishes')
  releaseNative()
  await holdPromise
  assert.deepEqual(order, ['native-detach-start', 'native-detach-end', 'debugger-detach'])
})

test('user hold ends every client before waiting for a native detach', async t => {
  const { manager, views } = fixture({ maxLiveViews: 8, idleMs: 0 })
  t.after(() => manager.dispose())
  const first = manager.create('a', { tabId: 'T1' })
  const second = manager.create('a', { tabId: 'T2' })
  const endpoint = await manager.endpoint('a')
  const socket1 = await openSocket(endpoint)
  const socket2 = await openSocket(endpoint)
  t.after(() => { socket1.close(); socket2.close() })
  await request(socket1, 1, 'Target.attachToTarget', { targetId: first.tabId, flatten: true })
  const dbg = views[0].webContents.debugger
  emitNativeChild(dbg, 'native-child')
  const attached2 = await request(socket2, 1, 'Target.attachToTarget', { targetId: first.tabId, flatten: true })
  const sendCommand = dbg.sendCommand.bind(dbg)
  const order = []
  let enableStarted = false
  let releaseEnable
  let nativeStarted = false
  let releaseNative
  const enableGate = new Promise(resolve => { releaseEnable = resolve })
  const nativeGate = new Promise(resolve => { releaseNative = resolve })
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (method === 'Page.enable') {
      enableStarted = true
      await enableGate
    } else if (method === 'Target.detachFromTarget' && params.sessionId === 'native-child') {
      nativeStarted = true
      order.push('native-detach-start')
      await nativeGate
      order.push('native-detach-end')
      return {}
    }
    return sendCommand(method, params, childSessionId)
  }
  const detach = dbg.detach.bind(dbg)
  dbg.detach = () => {
    order.push('debugger-detach')
    detach()
  }
  socket2.send(JSON.stringify({ id: 2, method: 'Page.enable', params: {}, sessionId: attached2.result.sessionId }))
  await waitUntil(() => enableStarted, 'client2 in-flight command did not start')
  socket2.send(JSON.stringify({ id: 3, method: 'Target.attachToTarget', params: { targetId: second.tabId, flatten: true } }))
  socket2.send(JSON.stringify({ id: 4, method: 'Target.createTarget', params: { url: 'about:blank' } }))
  const holdPromise = manager.hold('a', true)
  await waitUntil(() => nativeStarted, 'client1 native detach did not start')
  releaseEnable()
  await flushMicrotasks()
  assert.equal(views.length, 2, 'client2 queued createTarget must not run while client1 is still detaching')
  assert.equal(views[1].webContents.debugger.attachCount, 0, 'client2 queued attachToTarget must not attach while client1 is still detaching')
  releaseNative()
  await holdPromise
  assert.deepEqual(order, ['native-detach-start', 'native-detach-end', 'debugger-detach'])
})

test('forget ends CDP clients before closing tabs when detach rejects in-flight commands', async t => {
  const { manager, views } = fixture({ maxLiveViews: 12, idleMs: 0 })
  t.after(() => manager.dispose())
  const entries = []
  for (let index = 0; index < 6; index += 1) entries.push(manager.create('a', { tabId: `T${index + 1}` }))
  const endpoint = await manager.endpoint('a')
  const started = new Set()
  for (const [index, view] of views.entries()) {
    const dbg = view.webContents.debugger
    const sendCommand = dbg.sendCommand.bind(dbg)
    let rejectEnable
    const enableGate = new Promise((_, reject) => { rejectEnable = reject })
    dbg.sendCommand = async (method, params, childSessionId) => {
      if (method === 'Page.enable') {
        started.add(index)
        return enableGate
      }
      return sendCommand(method, params, childSessionId)
    }
    const detach = dbg.detach.bind(dbg)
    dbg.detach = () => {
      detach()
      rejectEnable(new Error('debugger detached'))
    }
  }
  const sockets = []
  for (const entry of entries) {
    const socket = await openSocket(endpoint)
    sockets.push(socket)
    t.after(() => socket.close())
    const attached = await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
    socket.send(JSON.stringify({ id: 2, method: 'Page.enable', params: {}, sessionId: attached.result.sessionId }))
  }
  await waitUntil(() => started.size === entries.length, 'not all in-flight Page.enable commands started')
  for (const socket of sockets) socket.send(JSON.stringify({ id: 3, method: 'Target.createTarget', params: { url: 'about:blank' } }))
  await manager.forget('a')
  await flushMicrotasks()
  assert.equal(manager.sync('a').length, 0, 'forget must leave no views alive')
  assert.equal(views.length, entries.length, 'queued createTarget commands must not resurrect views during forget')
})

test('forget closes old WebSockets immediately while hold is still awaiting native child detach', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const dbg = views[0].webContents.debugger
  emitNativeChild(dbg, 'native-child')
  const sendCommand = dbg.sendCommand.bind(dbg)
  let nativeStarted = false
  let releaseNative
  const nativeGate = new Promise(resolve => { releaseNative = resolve })
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (method === 'Target.detachFromTarget' && params.sessionId === 'native-child') {
      nativeStarted = true
      await nativeGate
      return {}
    }
    return sendCommand(method, params, childSessionId)
  }

  let closed = false
  const closedPromise = new Promise(resolve => socket.once('close', () => { closed = true; resolve() }))

  const holdPromise = manager.hold('a', true)
  await waitUntil(() => nativeStarted, 'native child detach did not start')
  assert.equal(closed, false, 'hold keeps waiting for native detach before closing the socket')

  // Concurrent forget() must find and close the draining socket immediately without waiting
  // for the slow native child detach to finish.
  await manager.forget('a')
  await Promise.race([
    closedPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('old WebSocket stayed open after forget while hold awaited native detach')), 500)),
  ])
  assert.equal(closed, true, 'old WebSocket must close promptly on forget even while native detach is pending')

  releaseNative()
  await holdPromise
})

test('CDP child-session frames do not overwrite mainFrameId, remap frameTree children, and forward target auto-attach', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  const attached = await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const rootSessionId = attached.result.sessionId
  const dbg = views[0].webContents.debugger
  const sent = []
  dbg.sendCommand = async (method, params, childSessionId) => {
    sent.push({ method, params, childSessionId })
    if (method === 'Page.getFrameTree') {
      if (childSessionId === 'child-s1') {
        return {
          frameTree: {
            frame: { id: 'oopif-1', url: 'https://other.example/' },
          },
        }
      }
      return {
        frameTree: {
          frame: { id: 'main-native', url: 'https://example.com/' },
          childFrames: [
            {
              frame: { id: 'static-child', parentId: 'main-native', url: 'https://example.com/sub' },
            },
          ],
        },
      }
    }
    return {}
  }

  // Before mainFrameId is established, inbound frameId === tabId must not be clobbered to undefined.
  await request(socket, 10, 'Page.createIsolatedWorld', { frameId: 'T1', worldName: 'init' }, rootSessionId)
  const earlyCall = sent.find(call => call.method === 'Page.createIsolatedWorld')
  assert.equal(earlyCall.params.frameId, 'T1')

  // Root Page.getFrameTree maps both the root frame and childFrames[*].frame.parentId.
  const rootTree = await request(socket, 2, 'Page.getFrameTree', {}, rootSessionId)
  assert.equal(rootTree.result.frameTree.frame.id, 'T1')
  assert.equal(rootTree.result.frameTree.childFrames[0].frame.id, 'static-child')
  assert.equal(rootTree.result.frameTree.childFrames[0].frame.parentId, 'T1')

  // Target.setAutoAttach on a page session must forward to the native debugger rather than being swallowed.
  await request(socket, 3, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, rootSessionId)
  assert.equal(
    sent.some(call => call.method === 'Target.setAutoAttach' && call.childSessionId === undefined),
    true,
    'page-session Target.setAutoAttach must be forwarded to the native debugger',
  )

  const events = []
  socket.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (message.method) events.push(message)
  })

  // Electron emits Target.attachedToTarget on the parent (root) session with params.sessionId naming the child.
  dbg.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: 'child-s1',
    targetInfo: { targetId: 'oopif-1', type: 'iframe', parentFrameId: 'main-native', url: 'https://other.example/' },
    waitingForDebugger: true,
  }, '')
  await waitUntil(() => events.some(event => event.method === 'Target.attachedToTarget'), 'child Target.attachedToTarget was not relayed')
  const childAttach = events.find(event => event.method === 'Target.attachedToTarget')
  assert.equal(childAttach.sessionId, rootSessionId)
  assert.equal(childAttach.params.targetInfo.parentFrameId, 'T1')

  // Child-session Page.getFrameTree without parentId must route to child-s1 and keep oopif-1 unmapped.
  const childTree = await request(socket, 4, 'Page.getFrameTree', {}, 'child-s1')
  assert.equal(childTree.error, undefined, 'child session registered by Target.attachedToTarget must accept commands')
  assert.equal(childTree.result.frameTree.frame.id, 'oopif-1')

  // Nested grandchild session emitted under child-s1 keeps parentNativeId across child events for explicit and cascaded detach.
  dbg.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: 'child-s2',
    targetInfo: { targetId: 'oopif-nested', type: 'iframe', parentFrameId: 'oopif-1', url: 'https://nested.example/' },
    waitingForDebugger: true,
  }, 'child-s1')
  dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'oopif-nested', url: 'https://nested.example/loaded' } }, 'child-s2')
  await waitUntil(
    () => events.some(event => event.sessionId === 'child-s2' && event.method === 'Page.frameNavigated'),
    'nested child frame event was not relayed',
  )
  const nestedEnable = await request(socket, 11, 'Page.enable', {}, 'child-s2')
  assert.equal(nestedEnable.error, undefined)
  assert.equal(sent.some(call => call.method === 'Page.enable' && call.childSessionId === 'child-s2'), true)
  await request(socket, 12, 'Target.detachFromTarget', { sessionId: 'child-s2' }, 'child-s1')
  assert.equal(
    sent.some(call => call.method === 'Target.detachFromTarget' && call.params.sessionId === 'child-s2' && call.childSessionId === 'child-s1'),
    true,
    'detaching a nested child session must target its parent native session even after child events',
  )

  // Cascading Target.detachedFromTarget on parent still removes nested child routes after child events.
  dbg.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: 'child-s3',
    targetInfo: { targetId: 'oopif-nested-2', type: 'iframe', parentFrameId: 'oopif-1', url: 'https://nested.example/2' },
    waitingForDebugger: true,
  }, 'child-s1')
  dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'oopif-nested-2', url: 'https://nested.example/2' } }, 'child-s3')
  await waitUntil(
    () => events.some(event => event.sessionId === 'child-s3' && event.method === 'Page.frameNavigated'),
    'second nested child event was not relayed',
  )

  // Child-session Page.frameNavigated and Page.frameAttached without parentId/parentFrameId must not overwrite mainFrameId.
  dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'oopif-1', url: 'https://other.example/next' } }, 'child-s1')
  dbg.emit('message', {}, 'Page.frameAttached', { frameId: 'oopif-2' }, 'child-s1')
  await waitUntil(
    () => events.some(event => event.sessionId === 'child-s1' && event.method === 'Page.frameAttached'),
    'child frame events were not relayed',
  )
  const childNav = events.find(event => event.sessionId === 'child-s1' && event.method === 'Page.frameNavigated')
  const childFrameAttach = events.find(event => event.sessionId === 'child-s1' && event.method === 'Page.frameAttached')
  assert.equal(childNav.params.frame.id, 'oopif-1')
  assert.equal(childFrameAttach.params.frameId, 'oopif-2')

  // Subsequent top-level events and inbound commands still map main-native <-> T1, while child inbound frameId is untouched.
  dbg.emit('message', {}, 'Page.frameAttached', { frameId: 'sub-2', parentFrameId: 'main-native' }, '')
  await waitUntil(
    () => events.some(event => event.sessionId === rootSessionId && event.method === 'Page.frameAttached'),
    'top-level frameAttached event was not relayed',
  )
  const topFrameAttach = events.find(event => event.sessionId === rootSessionId && event.method === 'Page.frameAttached')
  assert.equal(topFrameAttach.params.parentFrameId, 'T1')

  await request(socket, 5, 'Page.navigate', { frameId: 'T1', url: 'https://example.com/next' }, rootSessionId)
  await request(socket, 6, 'Page.navigate', { frameId: 'T1', url: 'https://other.example/sub' }, 'child-s1')
  const rootNavCall = sent.find(call => call.method === 'Page.navigate' && call.childSessionId === undefined)
  const childNavCall = sent.find(call => call.method === 'Page.navigate' && call.childSessionId === 'child-s1')
  assert.equal(rootNavCall.params.frameId, 'main-native')
  assert.equal(childNavCall.params.frameId, 'T1')

  // Parent Target.detachedFromTarget cascades to remove child-s3 even after child-s3 emitted events.
  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child-s1', targetId: 'oopif-1' }, '')
  const staleChild = await request(socket, 13, 'Page.enable', {}, 'child-s3')
  assert.equal(staleChild.error.message, 'Unknown target session')
})

test('Playwright connectOverCDP survives an iframe local-to-OOPIF-to-local swap without FrameManager.frameAttached assertion crash', async t => {
  const { chromium } = await import('playwright-core')
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  manager.create('a', { tabId: 'T1', url: 'https://example.com/' })
  const dbg = views[0].webContents.debugger
  let autoAttachEnabled = false
  let childResumed = false
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (!dbg.attached) throw new Error('Debugger is not attached')
    if (method === 'Target.setAutoAttach' && !childSessionId && params?.autoAttach === true) {
      autoAttachEnabled = true
      return {}
    }
    if (method === 'Page.getFrameTree') {
      if (childSessionId === 'oopif-s1') {
        return {
          frameTree: {
            frame: {
              id: 'iframe-1',
              url: 'https://other.example/embed',
              securityOrigin: 'https://other.example',
              mimeType: 'text/html',
              loaderId: 'loader-oopif',
            },
          },
        }
      }
      return {
        frameTree: {
          frame: {
            id: 'main-native',
            url: 'https://example.com/',
            securityOrigin: 'https://example.com',
            mimeType: 'text/html',
            loaderId: 'loader-main',
          },
        },
      }
    }
    if (method === 'Runtime.runIfWaitingForDebugger' && childSessionId === 'oopif-s1') {
      childResumed = true
      return {}
    }
    return {}
  }

  const endpoint = await manager.endpoint('a')
  const browser = await chromium.connectOverCDP(endpoint)
  t.after(async () => {
    try { await browser.close() } catch {}
  })
  const page = browser.contexts()[0].pages()[0]
  assert.ok(page, 'connectOverCDP should expose the Bot view page')

  // 1. Local iframe attaches under the main frame.
  dbg.emit('message', {}, 'Page.frameAttached', { frameId: 'iframe-1', parentFrameId: 'main-native' }, '')
  dbg.emit('message', {}, 'Page.frameNavigated', {
    frame: {
      id: 'iframe-1',
      parentId: 'main-native',
      url: 'https://example.com/frame',
      securityOrigin: 'https://example.com',
      mimeType: 'text/html',
      loaderId: 'loader-f1',
    },
  }, '')
  await waitUntil(() => page.frames().length === 2, 'local iframe did not attach to Playwright page')

  // 2. Iframe swaps to a cross-origin OOPIF.
  dbg.emit('message', {}, 'Page.frameDetached', { frameId: 'iframe-1', reason: 'swap' }, '')
  if (autoAttachEnabled) {
    dbg.emit('message', {}, 'Target.attachedToTarget', {
      sessionId: 'oopif-s1',
      targetInfo: {
        targetId: 'iframe-1',
        type: 'iframe',
        parentFrameId: 'main-native',
        title: '',
        url: 'https://other.example/embed',
        attached: true,
      },
      waitingForDebugger: true,
    }, '')
    await waitUntil(() => childResumed, 'Playwright did not finish initializing the OOPIF child session')
  }

  // 3. Iframe swaps back to same-origin (triggers FrameManager.frameAttached assertion if auto-attach or mainFrameId broke).
  dbg.emit('message', {}, 'Page.frameAttached', { frameId: 'iframe-1', parentFrameId: 'main-native' }, '')
  if (autoAttachEnabled) {
    dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'oopif-s1', targetId: 'iframe-1' }, '')
  }

  // 4. Subsequent subframe under main-native still maps to the main frame without colliding.
  dbg.emit('message', {}, 'Page.frameAttached', { frameId: 'iframe-2', parentFrameId: 'main-native' }, '')
  await waitUntil(() => page.frames().length === 3, 'subsequent subframe under main frame did not attach cleanly')
  assert.equal(autoAttachEnabled, true, 'page-session Target.setAutoAttach must be forwarded so OOPIF swaps stay tracked')
  assert.equal(page.frames().length, 3)
})

test('CDP socket close and view cleanup do not throw when view.webContents is already undefined', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })

  // Simulate Electron releasing view.webContents before socket teardown and cleanup run.
  views[0].webContents = undefined

  const done = closed(socket)
  socket.close()
  await done
  await new Promise(resolve => setTimeout(resolve, 40))

  assert.equal(manager.hasFocusedView(), false)
  assert.equal(manager.hasVisibleViewAt({ x: 10, y: 10 }), false)
  assert.doesNotThrow(() => manager.cover(true))
  await assert.rejects(() => manager.operate('a', 'command', { tabId: 'T1', command: 'reload' }), /Browser tab is closed/u)
  await manager.close('a', 'T1')

  manager.create('a', { tabId: 'T2' })
  views[1].webContents = undefined
  assert.doesNotThrow(() => manager.release())
  assert.deepEqual(manager.sync('a'), [])

  manager.create('a', { tabId: 'T3' })
  views[2].webContents = undefined
  assert.doesNotThrow(() => manager.dispose())
})

test('preview work queued before webContents teardown ignores the closed view', async t => {
  const { manager, views, changes } = fixture()
  t.after(() => manager.dispose())
  manager.create('a', { tabId: 'P' })
  const contents = views[0].webContents
  const before = changes.length
  const preview = manager.operate('a', 'preview', { tabId: 'P', options: { appearance: 'dark' } })
  views[0].webContents = undefined
  await preview
  manager.place('P', null, true)
  contents.emit('console-message', { level: 'error', message: 'late error' })
  assert.equal(contents.cdpCalls.length, 0)
  assert.equal(changes.length, before)
})

test('preview operation applies zoom, prefers-color-scheme CDP emulation, and console error collection/reset', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  manager.create('a', { tabId: 'P1', url: 'http://localhost:5173' })
  const wc = views[0].webContents
  assert.equal(wc.zoomMode, 'isolated')

  // Collects console errors from both Electron legacy (5-arg) and object event signatures, ignoring warnings/info,
  // and strips query/hash from http(s) error source URLs.
  wc.emit('console-message', {}, 2, 'just a warning', 10, 'app.js')
  wc.emit('console-message', {}, 3, 'Uncaught TypeError: boom', 42, 'http://localhost:5173/src/main.js?k=redact#top')
  wc.emit('console-message', { level: 'error', message: 'Failed to fetch', lineNumber: 7, sourceId: 'api.js?v=1' })
  const afterErrors = manager.sync('a')[0]
  assert.equal(afterErrors.consoleErrors.length, 2)
  assert.equal(afterErrors.consoleErrors[0].message, 'Uncaught TypeError: boom')
  assert.equal(afterErrors.consoleErrors[0].source, 'http://localhost:5173/src/main.js')
  assert.equal(afterErrors.consoleErrors[0].line, 42)
  assert.equal(afterErrors.consoleErrors[1].message, 'Failed to fetch')
  assert.equal(afterErrors.consoleErrors[1].source, 'api.js')

  // Zoom and dark appearance emulation attach debugger and send Emulation.setEmulatedMedia.
  await manager.operate('a', 'preview', { tabId: 'P1', options: { zoom: 1.5, appearance: 'dark' } })
  assert.equal(wc.zoomFactor, 1.5)
  assert.equal(wc.debugger.attached, true)
  assert.deepEqual(wc.cdpCalls.at(-1), {
    method: 'Emulation.setEmulatedMedia',
    params: { features: [{ name: 'prefers-color-scheme', value: 'dark' }] },
  })

  // Returning appearance to system clears emulated media and detaches debugger when no Bot CDP session is active.
  await manager.operate('a', 'preview', { tabId: 'P1', options: { appearance: 'system', clearErrors: true } })
  assert.deepEqual(wc.cdpCalls.at(-1), {
    method: 'Emulation.setEmulatedMedia',
    params: { features: [] },
  })
  assert.equal(wc.debugger.attached, false)
  assert.equal(manager.sync('a')[0].consoleErrors.length, 0)

  // Cross-document main-frame navigation resets collected console errors.
  wc.emit('console-message', { level: 'error', message: 'Old page error', lineNumber: 1, sourceId: 'old.js' })
  assert.equal(manager.sync('a')[0].consoleErrors.length, 1)
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  assert.equal(manager.sync('a')[0].consoleErrors.length, 0)
})

test('preview emulation cleanly resets Bot CDP domains on hold() and absorbs debugger attach errors', async t => {
  const { manager, views, changes } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'P2', url: 'http://localhost:5173' })
  const wc = views[0].webContents

  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  await manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'dark' } })
  const detachesBefore = wc.debugger.detachCount
  const cdpCallsBefore = wc.cdpCalls.length

  // Holding the browser must detach to drop Bot CDP domains, then re-apply preview emulation cleanly.
  await manager.hold('a', true)
  await waitUntil(() => wc.cdpCalls.length > cdpCallsBefore, 'preview emulation was not re-applied after hold')
  assert.ok(wc.debugger.detachCount > detachesBefore, 'hold must detach debugger to reset Bot CDP domains')
  assert.deepEqual(wc.cdpCalls.at(-1), {
    method: 'Emulation.setEmulatedMedia',
    params: { features: [{ name: 'prefers-color-scheme', value: 'dark' }] },
  })
  assert.equal(manager.sync('a')[0].previewAppearance, 'dark')

  // If debugger.attach throws (e.g. external DevTools open), preview degrades cleanly to system
  // without unhandledRejection and still publishes authoritative state back to reconcile optimistic UI.
  await manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'system' } })
  const changesBeforeFail = changes.length
  wc.debugger.attach = () => { throw new Error('Debugger already attached') }
  await assert.doesNotReject(() => manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'light' } }))
  assert.equal(manager.sync('a')[0].previewAppearance, 'system')
  assert.equal(changes.slice(changesBeforeFail).at(-1)?.previewAppearance, 'system')

  // When a Bot CDP session is attached and clearing emulated media fails, appearance stays truthful instead of reporting 'system'.
  const wc2 = views[0].webContents
  wc2.debugger.attach = () => { wc2.debugger.attached = true; wc2.debugger.attachCount += 1 }
  await manager.hold('a', false)
  const socket2 = await openSocket(await manager.endpoint('a'))
  t.after(() => socket2.close())
  await request(socket2, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  await manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'dark' } })
  const origSend = wc2.debugger.sendCommand
  wc2.debugger.sendCommand = async (method, params) => {
    if (method === 'Emulation.setEmulatedMedia' && params?.features?.length === 0) {
      throw new Error('Emulation clear failed')
    }
    return origSend(method, params)
  }
  const changesBeforeClearFail = changes.length
  await manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'system' } })
  assert.equal(manager.sync('a')[0].previewAppearance, 'dark')
  assert.equal(changes.slice(changesBeforeClearFail).at(-1)?.previewAppearance, 'dark')

  // Similarly, when Bot holds the CDP session and switching dark -> light fails, keep last confirmed 'dark'.
  wc2.debugger.sendCommand = async (method, params) => {
    if (method === 'Emulation.setEmulatedMedia' && params?.features?.[0]?.value === 'light') {
      throw new Error('Emulation switch failed')
    }
    return origSend(method, params)
  }
  const changesBeforeSwitchFail = changes.length
  await manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'light' } })
  assert.equal(manager.sync('a')[0].previewAppearance, 'dark')
  assert.equal(changes.slice(changesBeforeSwitchFail).at(-1)?.previewAppearance, 'dark')

  // While picking is active, before-input-event blocks page keyboard shortcuts at the Chromium host boundary,
  // keeps blocking until the async cancel script settles, and swallows the Escape keyUp that followed Escape keyDown.
  const executedScripts = []
  let releaseCancel
  wc2.executeJavaScript = async (script) => {
    executedScripts.push(script)
    await new Promise(resolve => { releaseCancel = resolve })
    return true
  }
  await manager.operate('a', 'preview', { tabId: 'P2', options: { picking: true } })
  let enterPrevented = false
  wc2.emit('before-input-event', { preventDefault() { enterPrevented = true } }, { type: 'keyDown', key: 'Enter' })
  assert.equal(enterPrevented, true)
  let escPrevented = false
  wc2.emit('before-input-event', { preventDefault() { escPrevented = true } }, { type: 'keyDown', key: 'Escape' })
  assert.equal(escPrevented, true)
  assert.ok(executedScripts.some(s => s.includes('__dsbPickerCancel')))
  // Before cancel finishes, another key is still blocked.
  let midCancelPrevented = false
  wc2.emit('before-input-event', { preventDefault() { midCancelPrevented = true } }, { type: 'keyDown', key: ' ' })
  assert.equal(midCancelPrevented, true)
  releaseCancel()
  await flushMicrotasks()
  // The Escape keyUp paired with the cancelling keyDown is still swallowed.
  let escUpPrevented = false
  wc2.emit('before-input-event', { preventDefault() { escUpPrevented = true } }, { type: 'keyUp', key: 'Escape' })
  assert.equal(escUpPrevented, true)
  // After cancel settles and Escape keyUp is consumed, normal keys pass through untouched.
  let normalPrevented = false
  wc2.emit('before-input-event', { preventDefault() { normalPrevented = true } }, { type: 'keyDown', key: 'a' })
  assert.equal(normalPrevented, false)

  // Concurrent dark -> system appearance changes serialize so the trailing 'system' clears the dark override.
  await manager.hold('a', true)
  let releaseDark
  const darkCalls = []
  wc2.debugger.sendCommand = async (method, params) => {
    darkCalls.push({ method, params })
    if (method === 'Emulation.setEmulatedMedia' && params?.features?.[0]?.value === 'dark') {
      await new Promise(resolve => { releaseDark = resolve })
    }
    return { method }
  }
  await manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'system' } })
  const pDark = manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'dark' } })
  await waitUntil(() => typeof releaseDark === 'function', 'dark emulation command did not start')
  const pSys = manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'system' } })
  releaseDark()
  await Promise.all([pDark, pSys])
  assert.equal(manager.sync('a')[0].previewAppearance, 'system')
  assert.deepEqual(darkCalls.at(-1), {
    method: 'Emulation.setEmulatedMedia',
    params: { features: [] },
  })
  assert.equal(wc2.debugger.attached, false)

  // hold() interleaving with a newly queued switch back to 'system' must honor 'system' instead of restoring stale 'dark'.
  await manager.hold('a', false)
  const socket3 = await openSocket(await manager.endpoint('a'))
  t.after(() => socket3.close())
  await request(socket3, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  wc2.debugger.sendCommand = origSend
  await manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'dark' } })
  let releaseSwitch
  wc2.debugger.sendCommand = async (method, params) => {
    if (method === 'Emulation.setEmulatedMedia' && params?.features?.[0]?.value === 'light') {
      await new Promise(resolve => { releaseSwitch = resolve })
    }
    return origSend(method, params)
  }
  const pLight = manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'light' } })
  await waitUntil(() => typeof releaseSwitch === 'function', 'light command did not start')
  const pBackSys = manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'system' } })
  const pHold = manager.hold('a', true)
  releaseSwitch()
  await Promise.all([pLight, pBackSys, pHold])
  assert.equal(manager.sync('a')[0].previewAppearance, 'system')
  assert.equal(wc2.debugger.attached, false)

  // A stale failing light command must not wipe a newer queued dark intent before a subsequent hold().
  await manager.hold('a', false)
  const socket4 = await openSocket(await manager.endpoint('a'))
  t.after(() => socket4.close())
  await request(socket4, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  let rejectStaleLight
  wc2.debugger.sendCommand = async (method, params) => {
    if (method === 'Emulation.setEmulatedMedia' && params?.features?.[0]?.value === 'light') {
      await new Promise((_resolve, reject) => { rejectStaleLight = reject })
    }
    return origSend(method, params)
  }
  const pStaleLight = manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'light' } })
  await waitUntil(() => typeof rejectStaleLight === 'function', 'stale light command did not start')
  const pNewerDark = manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'dark' } })
  rejectStaleLight(new Error('stale light failed'))
  await Promise.all([pStaleLight, pNewerDark])
  assert.equal(manager.sync('a')[0].previewAppearance, 'dark')
  const cdpBeforeHold4 = wc2.cdpCalls.length
  await manager.hold('a', true)
  await waitUntil(() => wc2.cdpCalls.length > cdpBeforeHold4, 'newer dark appearance was not restored after hold')
  assert.equal(manager.sync('a')[0].previewAppearance, 'dark')
})

test('late Target.detachedFromTarget carrying a removed childSessionId does not re-register the route', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const dbg = views[0].webContents.debugger

  const receivedEvents = []
  socket.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.method) receivedEvents.push(msg)
  })
  // Attach parent OOPIF session and nested child session, then detach parent (cascades nested child).
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'parent-s1', targetInfo: { targetId: 'f1', type: 'iframe' } }, '')
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'nested-s2', targetInfo: { targetId: 'f2', type: 'iframe' } }, 'parent-s1')
  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'parent-s1', targetId: 'f1' }, '')

  // Out-of-order/late detach, attach, and non-detach events carrying already-removed sessions must not resurrect them.
  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'nested-s2', targetId: 'f2' }, 'parent-s1')
  dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'f1', url: 'https://other.example/' } }, 'parent-s1')
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'parent-s1', targetInfo: { targetId: 'f1', type: 'iframe' } }, '')
  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'race-s3', targetId: 'f3' }, '')
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'race-s3', targetInfo: { targetId: 'f3', type: 'iframe' } }, '')

  const staleParent = await request(socket, 2, 'Runtime.evaluate', { expression: '1' }, 'parent-s1')
  assert.match(staleParent.error?.message ?? '', /Unknown target session/u)
  const staleChild = await request(socket, 3, 'Runtime.evaluate', { expression: '1' }, 'nested-s2')
  assert.match(staleChild.error?.message ?? '', /Unknown target session/u)
  const staleRace = await request(socket, 4, 'Runtime.evaluate', { expression: '1' }, 'race-s3')
  assert.match(staleRace.error?.message ?? '', /Unknown target session/u)
  assert.equal(
    receivedEvents.filter(ev => ev.method === 'Target.attachedToTarget' && ev.params?.sessionId === 'parent-s1').length,
    1,
    'only the initial parent-s1 Target.attachedToTarget should be forwarded, never the suppressed late attach',
  )
  assert.equal(
    receivedEvents.some(ev => ev.method === 'Target.attachedToTarget' && ev.params?.sessionId === 'race-s3'),
    false,
    'suppressed alreadyDetached race-s3 Target.attachedToTarget must not be forwarded to CDP clients',
  )
})

test('detached child session tombstones survive client reconnect while native debugger stays attached', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const endpoint = await manager.endpoint('a')
  const socket1 = await openSocket(endpoint)
  t.after(() => socket1.close())
  await request(socket1, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const dbg = views[0].webContents.debugger
  const origSend = dbg.sendCommand.bind(dbg)
  let releaseDetach
  dbg.sendCommand = async (method, params, sessionId) => {
    if (method === 'Target.detachFromTarget' && params?.sessionId === 'parent-s1') {
      await new Promise(resolve => { releaseDetach = resolve })
    }
    return origSend(method, params, sessionId)
  }

  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'parent-s1', targetInfo: { targetId: 'f1', type: 'iframe' } }, '')
  // Start client-initiated detach while keeping native debugger attached (pendingNativeDetaches > 0).
  const detachPromise = request(socket1, 2, 'Target.detachFromTarget', { sessionId: 'parent-s1' })
  await waitUntil(() => typeof releaseDetach === 'function', 'native Target.detachFromTarget did not start')

  // Disconnect first client and reconnect a second client before native detach completes.
  socket1.close()
  await new Promise(resolve => setTimeout(resolve, 20))
  // A sibling OOPIF detaching while entry.sessions.size === 0 must still be tombstoned.
  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'sibling-s2', targetId: 'f2' }, '')
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'sibling-child-s3', targetInfo: { targetId: 'f3', type: 'iframe' } }, 'sibling-s2')
  const socket2 = await openSocket(endpoint)
  t.after(() => socket2.close())
  await request(socket2, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })

  // Late messages on parent-s1, sibling-s2, and sibling-child-s3 must NOT resurrect across reconnect.
  dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'f1', url: 'https://other.example/' } }, 'parent-s1')
  dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'f2', url: 'https://other.example/' } }, 'sibling-s2')
  dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'f3', url: 'https://other.example/' } }, 'sibling-child-s3')
  const stale = await request(socket2, 2, 'Runtime.evaluate', { expression: '1' }, 'parent-s1')
  assert.match(stale.error?.message ?? '', /Unknown target session/u)
  const staleSibling = await request(socket2, 3, 'Runtime.evaluate', { expression: '1' }, 'sibling-s2')
  assert.match(staleSibling.error?.message ?? '', /Unknown target session/u)
  const staleSiblingChild = await request(socket2, 4, 'Runtime.evaluate', { expression: '1' }, 'sibling-child-s3')
  assert.match(staleSiblingChild.error?.message ?? '', /Unknown target session/u)

  releaseDetach()
  await detachPromise.catch(() => {})
})

test('redactDiagnosticUrl strips credentials, queries, fragments, and non-http payloads', () => {
  assert.equal(redactDiagnosticUrl('https://user:pass@example.com/a/b?token=secret&x=1#access_token=abc'), 'https://example.com/a/b?<redacted>')
  assert.equal(redactDiagnosticUrl('https://example.com/docs/page#section'), 'https://example.com/docs/page')
  assert.equal(redactDiagnosticUrl('http://127.0.0.1:8080/app'), 'http://127.0.0.1:8080/app')
  assert.equal(redactDiagnosticUrl('about:blank#foo'), 'about:blank')
  assert.equal(redactDiagnosticUrl('chrome-error://chromewebdata/?q=1'), 'chrome-error://chromewebdata/')
  assert.equal(redactDiagnosticUrl('file:///tmp/sample.html'), 'file:<redacted>')
  assert.equal(redactDiagnosticUrl('data:text/html;base64,SGVsbG8='), 'data:<redacted>')
  assert.equal(redactDiagnosticUrl('not a url'), '<invalid-url>')
  assert.equal(redactDiagnosticUrl(''), '')
  const longPath = `https://example.com/${'a'.repeat(400)}?token=secret`
  const capped = redactDiagnosticUrl(longPath)
  assert.ok(capped.length <= 256, `expected capped diagnostic URL <= 256 chars, got ${capped.length}`)
  assert.ok(capped.endsWith('…?<redacted>'))
})

test('diagnosticViews captures attached, visible, failed-navigation, and torn-down views safely', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  assert.equal(formatDiagnosticViews(manager.diagnosticViews()), '')

  const e1 = manager.create('a', { tabId: 'T1', url: 'https://example.com/start?secret=1' })
  const e2 = manager.create('b', { tabId: 'T2', url: 'https://other.example/dashboard#tok=2' })
  manager.place('T1', { left: 0, top: 0, width: 800, height: 600 }, true)
  const socket = await openSocket(await manager.endpoint('b'))
  t.after(() => socket.close())
  await request(socket, 1, 'Target.attachToTarget', { targetId: e2.tabId, flatten: true })

  // Simulate main-frame ERR_HTTP2_PROTOCOL_ERROR leaving webContents on chrome-error://chromewebdata/.
  views[1].webContents.url = 'chrome-error://chromewebdata/'
  views[1].webContents.emit('did-fail-load', {}, -337, 'ERR_HTTP2_PROTOCOL_ERROR', 'https://www.mckinsey.com/article?utm=secret#frag', true)
  // Aborted superseded navigation (code === -3) must not clobber lastNavigatedUrl.
  views[1].webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://superseded.example/old', true)
  // Simulate torn-down webContents on the other view.
  views[0].webContents = undefined

  const snapshot = manager.diagnosticViews()
  assert.equal(snapshot.length, 2)
  // Attached Bot view comes first, carrying both current error URL and redacted last attempted URL.
  assert.equal(snapshot[0].botId, 'b')
  assert.equal(snapshot[0].tabId, 'T2')
  assert.equal(snapshot[0].attached, true)
  assert.equal(snapshot[0].url, 'chrome-error://chromewebdata/')
  assert.equal(snapshot[0].lastUrl, 'https://www.mckinsey.com/article?<redacted>')
  assert.equal(snapshot[0].error, 'ERR_HTTP2_PROTOCOL_ERROR')
  // Torn-down view does not throw and keeps redacted fallback URL.
  assert.equal(snapshot[1].botId, 'a')
  assert.equal(snapshot[1].tabId, e1.tabId)
  assert.equal(snapshot[1].live, false)
  assert.equal(snapshot[1].url, 'https://example.com/start?<redacted>')

  const formatted = formatDiagnosticViews(snapshot)
  assert.match(formatted, /active browser views at failure \(2\)/u)
  assert.match(formatted, /last=https:\/\/www\.mckinsey\.com\/article\?<redacted>/u)
  assert.match(formatted, /error=ERR_HTTP2_PROTOCOL_ERROR/u)
  assert.doesNotMatch(formatted, /secret|tok=2|utm=/u)

  // Even if the CDP socket closes just before Host onFailure runs, the view stays marked recently-attached.
  const closedDone = closed(socket)
  socket.close()
  await closedDone
  await waitUntil(() => manager.diagnosticViews()[0]?.attached === false, 'socket close did not detach view')
  const afterClose = manager.diagnosticViews()
  assert.equal(afterClose[0].botId, 'b')
  assert.equal(afterClose[0].attached, false)
  assert.equal(afterClose[0].recentlyAttached, true)
  assert.match(formatDiagnosticViews(afterClose), /recently-attached/u)
})

test('render-process-gone publishes crash error, detaches CDP child/root sessions, clears picking/loading/debugger state, and ignores clean-exit', async t => {
  const { manager, views, changes } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'C1', url: 'https://example.com/app' })
  const wc = views[0].webContents

  // Arm picking, preview emulation (attaches debugger), and a Bot CDP session with nested native child routes.
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  const events = []
  socket.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.method) events.push(msg)
  })
  const attached = await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const oldRootSessionId = attached.result.sessionId
  await request(socket, 2, 'Page.getFrameTree', {}, oldRootSessionId)
  await manager.operate('a', 'preview', { tabId: 'C1', options: { appearance: 'dark', picking: true } })
  wc.debugger.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: 'child-before-crash',
    targetInfo: { targetId: 'iframe-1', type: 'iframe' },
  }, '')
  wc.debugger.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: 'grandchild-before-crash',
    targetInfo: { targetId: 'worker-1', type: 'worker' },
  }, 'child-before-crash')
  assert.equal(wc.debugger.attached, true)

  // clean-exit must be ignored without publishing an error or detaching debugger.
  const changesBeforeClean = changes.length
  wc.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
  assert.equal(changes.length, changesBeforeClean)
  assert.equal(manager.sync('a')[0].error, null)
  assert.equal(wc.debugger.attached, true)

  // Non-clean-exit ('oom') records error, emits child detaches (leaves-first) + Inspector.targetCrashed +
  // root Target.detachedFromTarget, drops root/child sessions, clears picking/loading/debugger, and publishes.
  events.length = 0
  entry.initialLoading = true
  wc.emit('render-process-gone', {}, { reason: 'oom', exitCode: 137 })
  await waitUntil(
    () => events.some(msg => msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId === oldRootSessionId),
    'render-process-gone did not emit root Target.detachedFromTarget',
  )
  const afterCrash = manager.sync('a')[0]
  assert.equal(afterCrash.error, 'The page crashed (oom).')
  assert.equal(afterCrash.loading, false)
  assert.equal(afterCrash.botAttached, false)
  assert.equal(afterCrash.previewAppearance, 'system')
  assert.equal(wc.debugger.attached, false)
  assert.equal(changes.at(-1).tabId, 'C1')
  assert.equal(changes.at(-1).error, 'The page crashed (oom).')

  // Verify exact CDP teardown sequence: grandchild -> direct child -> root targetCrashed -> root detachedFromTarget.
  const idxGrandchild = events.findIndex(
    m => m.method === 'Target.detachedFromTarget' && m.sessionId === 'child-before-crash' && m.params?.sessionId === 'grandchild-before-crash',
  )
  const idxChild = events.findIndex(
    m => m.method === 'Target.detachedFromTarget' && m.sessionId === oldRootSessionId && m.params?.sessionId === 'child-before-crash',
  )
  const idxCrashed = events.findIndex(
    m => m.method === 'Inspector.targetCrashed' && m.sessionId === oldRootSessionId,
  )
  const idxRootDetach = events.findIndex(
    m => m.method === 'Target.detachedFromTarget' && m.sessionId === undefined && m.params?.sessionId === oldRootSessionId && m.params?.targetId === 'C1',
  )
  assert.ok(idxGrandchild >= 0, 'expected grandchild Target.detachedFromTarget')
  assert.ok(idxChild > idxGrandchild, 'expected direct child detach after grandchild detach')
  assert.ok(idxCrashed > idxChild, 'expected Inspector.targetCrashed after child detaches')
  assert.ok(idxRootDetach > idxCrashed, 'expected root Target.detachedFromTarget after Inspector.targetCrashed')

  // Picking is cleared so keyboard input is no longer swallowed after crash.
  let keyPrevented = false
  wc.emit('before-input-event', { preventDefault() { keyPrevented = true } }, { type: 'keyDown', key: 'a' })
  assert.equal(keyPrevented, false)

  // Stale child and root sessions from before the crash are rejected without re-attaching a blank debugger.
  const attachesBeforeStale = wc.debugger.attachCount
  const staleChildRes = await request(socket, 3, 'Runtime.evaluate', { expression: '1' }, 'child-before-crash')
  assert.match(staleChildRes.error?.message ?? '', /Unknown target session/u)
  const staleRootRes = await request(socket, 4, 'Runtime.evaluate', { expression: '1' }, oldRootSessionId)
  assert.match(staleRootRes.error?.message ?? '', /Unknown target session/u)
  assert.equal(wc.debugger.attachCount, attachesBeforeStale, 'stale session commands must not re-attach a blank debugger')

  // Fresh Target.attachToTarget after crash establishes a clean new session so Playwright re-enables domains.
  const reattached = await request(socket, 5, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  assert.equal(reattached.error, undefined)
  assert.notEqual(reattached.result.sessionId, oldRootSessionId)
  assert.equal(wc.debugger.attached, true)
  const recoveredTree = await request(socket, 6, 'Page.getFrameTree', {}, reattached.result.sessionId)
  assert.equal(recoveredTree.error, undefined)

  // Plain 'crashed' reason produces clean user-facing error message, and next main-frame navigation clears it.
  wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 })
  assert.equal(manager.sync('a')[0].error, 'The page crashed.')
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://example.com/recovered' })
  assert.equal(manager.sync('a')[0].error, null)
})

test('render-process-gone bumps previewEmulationGen so in-flight preview emulation cannot re-attach debugger or reset desiredPreviewAppearance', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'P1', url: 'https://example.com/preview' })
  const wc = views[0].webContents
  const dbg = wc.debugger
  const origSendCommand = dbg.sendCommand.bind(dbg)

  let rejectFirstEmulation
  const firstEmulationStarted = Promise.withResolvers()
  let emulationCalls = 0
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (method === 'Emulation.setEmulatedMedia') {
      emulationCalls += 1
      if (emulationCalls === 1) {
        firstEmulationStarted.resolve()
        return await new Promise((_, reject) => { rejectFirstEmulation = reject })
      }
    }
    return origSendCommand(method, params, childSessionId)
  }

  // Start one preview appearance change (in-flight) and queue a second behind it.
  const firstOp = manager.operate('a', 'preview', { tabId: 'P1', options: { appearance: 'dark' } })
  await firstEmulationStarted.promise
  const queuedOp = manager.operate('a', 'preview', { tabId: 'P1', options: { appearance: 'light' } })
  assert.equal(entry.desiredPreviewAppearance, 'light')
  const attachesBeforeCrash = dbg.attachCount

  // Crash the renderer while the first emulation call is in flight and the second is queued.
  wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 })
  assert.equal(dbg.attached, false)
  rejectFirstEmulation(new Error('Target closed'))
  await Promise.all([firstOp, queuedOp])

  assert.equal(dbg.attachCount, attachesBeforeCrash, 'queued preview emulation must not re-attach debugger after crash')
  assert.equal(dbg.attached, false, 'debugger must remain detached after crash')
  assert.equal(entry.desiredPreviewAppearance, 'light', 'failing pre-crash emulation must not overwrite desiredPreviewAppearance')
  assert.equal(manager.sync('a')[0].previewAppearance, 'system')
})

test('stale preview emulation resolving after render-process-gone and fast Bot re-attach does not overwrite previewAppearance', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'P2', url: 'https://example.com/preview-gen' })
  const wc = views[0].webContents
  const dbg = wc.debugger
  const origSendCommand = dbg.sendCommand.bind(dbg)

  let resolveFirstEmulation
  const firstEmulationStarted = Promise.withResolvers()
  let emulationCalls = 0
  dbg.sendCommand = async (method, params, childSessionId) => {
    if (method === 'Emulation.setEmulatedMedia') {
      emulationCalls += 1
      if (emulationCalls === 1) {
        firstEmulationStarted.resolve()
        return await new Promise(resolve => { resolveFirstEmulation = resolve })
      }
    }
    return origSendCommand(method, params, childSessionId)
  }

  const firstOp = manager.operate('a', 'preview', { tabId: 'P2', options: { appearance: 'dark' } })
  await firstEmulationStarted.promise

  // Crash resets debugger + bumps previewEmulationGen, then a Bot quickly re-attaches on the new renderer.
  wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  const reattached = await request(socket, 1, 'Target.attachToTarget', { targetId: 'P2', flatten: true })
  assert.equal(reattached.error, undefined)
  assert.equal(dbg.attached, true)

  // Now the pre-crash emulation command resolves late: gen check must reject stale state write!
  resolveFirstEmulation({})
  await firstOp

  assert.equal(entry.previewEmulating, false, 'stale pre-crash emulation must not set previewEmulating=true after re-attach')
  assert.equal(manager.sync('a')[0].previewAppearance, 'system', 'stale pre-crash emulation must not restore dark previewAppearance')
})

test('session-scoped Target.attachToTarget passes through to native debugger and registers returned child session', async t => {
  const { manager, views } = fixture()
  t.after(() => manager.dispose())
  const entry = manager.create('a', { tabId: 'T1' })
  const socket = await openSocket(await manager.endpoint('a'))
  t.after(() => socket.close())
  const root = await request(socket, 1, 'Target.attachToTarget', { targetId: entry.tabId, flatten: true })
  const rootSessionId = root.result.sessionId

  const dbg = views[0].webContents.debugger
  const sent = []
  dbg.sendCommand = async (method, params, childSessionId) => {
    sent.push({ method, params, childSessionId })
    if (method === 'Target.attachToTarget') {
      return { sessionId: `native-for-${params.targetId}` }
    }
    return { ok: true, method, childSessionId }
  }

  // Session-scoped Target.attachToTarget (e.g. OOPIF/Service Worker target inside a page session)
  // must NOT be intercepted as a Bot tab lookup; it forwards to native debugger and returns its sessionId.
  const workerAttach = await request(
    socket,
    2,
    'Target.attachToTarget',
    { targetId: 'sw-target-1', flatten: true },
    rootSessionId,
  )
  assert.equal(workerAttach.error, undefined)
  assert.equal(workerAttach.sessionId, rootSessionId)
  assert.deepEqual(workerAttach.result, { sessionId: 'native-for-sw-target-1' })
  assert.deepEqual(sent.at(-1), {
    method: 'Target.attachToTarget',
    params: { targetId: 'sw-target-1', flatten: true },
    childSessionId: undefined,
  })

  // Subsequent commands on the returned child session route directly to the native child session.
  const evalRes = await request(socket, 3, 'Runtime.evaluate', { expression: '1+1' }, 'native-for-sw-target-1')
  assert.equal(evalRes.error, undefined)
  assert.equal(evalRes.sessionId, 'native-for-sw-target-1')
  assert.deepEqual(sent.at(-1), {
    method: 'Runtime.evaluate',
    params: { expression: '1+1' },
    childSessionId: 'native-for-sw-target-1',
  })

  // Top-level Target.attachToTarget (without sessionId) still enforces Bot tab ownership.
  const foreignAttach = await request(socket, 4, 'Target.attachToTarget', { targetId: 'sw-target-1', flatten: true })
  assert.equal(foreignAttach.error?.message, 'Browser tab does not belong to this Bot')
})
