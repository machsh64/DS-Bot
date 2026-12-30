import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import dingtalk from '../src/host/im/platforms/dingtalk.js'
import { fakeWsServer, rawWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

// A fake DingTalk: gettoken and the gateway REST on HTTP, the stream socket
// carries SYSTEM pings and CALLBACK frames which must be ACKed.
async function fakeDingtalk() {
  const calls = []
  const packets = []
  const acks = []
  const replies = {}
  const media = {}
  const http = createServer((req, res) => {
    if (req.method === 'GET' && media[req.url] !== undefined) {
      const entry = media[req.url]
      res.writeHead(entry.status ?? 200, entry.headers ?? { 'content-type': 'application/octet-stream' })
      res.end(entry.body ?? Buffer.alloc(0))
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    // Async so a test can hold a webhook answer back with `hook.gate` while it
    // pushes fresher frames: the shape a slow-but-real session endpoint has.
    req.on('end', async () => {
      const params = JSON.parse(body || '{}')
      calls.push({ method: req.method, path: req.url, params })
      if (req.url.startsWith('/gettoken')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
        return
      }
      if (req.url === '/v1.0/gateway/connections/open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ endpoint: wss.url.replace('ws://', 'http://').replace(/:\d+$/, ''), ticket: 'tk1', endpoint: `${wss.url}` }))
        return
      }
      if (req.url.startsWith('/webhook/')) {
        if (webhook.gate !== undefined) await webhook.gate
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(webhook.answer ?? { errcode: 0, processQueryKey: 'q1' }))
        return
      }
      const answer = replies[req.url] ?? { result: { processQueryKey: 'q2' } }
      const resolved = typeof answer === 'function' ? answer(params) : answer
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(resolved.result))
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.code === 200) acks.push(packet.headers?.messageId)
      })
      ws.send(JSON.stringify({ specVersion: '1.0', type: 'SYSTEM', headers: { appType: 'STREAM', clientId: 'cli-1', messageId: 'sys1', time: '1' }, data: 'ping' }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const webhook = { url: `http://127.0.0.1:${http.address().port}/webhook/s1`, answer: undefined, gate: undefined }
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    webhook: webhook.url,
    hook: webhook,
    calls, packets, acks, replies, media,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const env = (fake) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api, gateway: fake.api, oapi: fake.api },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn: (...args) => console.error('[im-dingtalk]', ...args) },
})
const FIELDS = { clientId: 'cli-1', clientSecret: 'sec-1' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

const callback = (d, id = 'cb1') => ({ specVersion: '1.0', type: 'CALLBACK', headers: { appType: 'STREAM', clientId: 'cli-1', messageId: id, time: '1' }, data: JSON.stringify(d) })

test('check gets an app token', async () => {
  const fake = await fakeDingtalk()
  const { account } = await dingtalk.check(FIELDS, env(fake))
  assert.equal(account.id, 'cli-1')
  assert.ok(fake.calls.some(call => call.path.startsWith('/gettoken')))
  await fake.close()
})

test('system pings get a pong, a single chat and an @ group message land, every frame is ACKed', async (t) => {
  const fake = await fakeDingtalk()
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/v1.0/gateway/connections/open'))
  // The ping sent on connect gets a pong ACK.
  await until(() => fake.acks.includes('sys1'))
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', text: { content: 'hello' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  fake.push(ws, callback({ conversationType: '2', conversationId: 'g1', conversationTitle: 'Team Chat', senderStaffId: 'u2', text: { content: 'ping' }, msgtype: 'text', msgId: 'm2', isInAtList: true }, 'cb2'))
  fake.push(ws, callback({ conversationType: '2', conversationId: 'g1', senderStaffId: 'u2', text: { content: 'noise' }, msgtype: 'text', msgId: 'm3', isInAtList: false }, 'cb3'))
  await until(() => messages.length === 3 && fake.acks.length === 4)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].mentioned, true)
  assert.equal(messages[2].mentioned, false)
})

test('group frames carry the conversationTitle so chats can be named (#XXXX)', async (t) => {
  const fake = await fakeDingtalk()
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.path === '/v1.0/gateway/connections/open'))
  // A group frame with a title: the chat carries the group name.
  fake.push(ws, callback({ conversationType: '2', conversationId: 'g9', conversationTitle: '发布群', senderStaffId: 'u2', senderNick: 'Ming', text: { content: 'hi' }, msgtype: 'text', msgId: 'm9', isInAtList: true }, 'cb9'))
  await until(() => messages.length === 1)
  assert.equal(messages[0].chat.kind, 'group')
  assert.equal(messages[0].chat.title, '发布群')
  // A group frame without a title (older callback shape or a stripped field):
  // the title stays empty, nothing crashes.
  fake.push(ws, callback({ conversationType: '2', conversationId: 'g10', senderStaffId: 'u2', senderNick: 'Ming', text: { content: 'hey' }, msgtype: 'text', msgId: 'm10', isInAtList: true }, 'cb10'))
  await until(() => messages.length === 2)
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].chat.title, '')
  // A direct chat never picks up a group title.
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', text: { content: 'dm' }, msgtype: 'text', msgId: 'm11', sessionWebhook: fake.webhook }, 'cb11'))
  await until(() => messages.length === 3)
  assert.equal(messages[2].chat.kind, 'direct')
  assert.equal(messages[2].chat.title, '')
})

test('send replies through the sessionWebhook when live, else the robot API with msgParam as a JSON string', async (t) => {
  const fake = await fakeDingtalk()
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  assert.ok(fake.calls.some(call => call.path.startsWith('/webhook/')), 'replied through the sessionWebhook')
  // A chat without a webhook goes through batchSend.
  await handle.send({ key: 'u9', kind: 'direct' }, { text: 'push' })
  assert.ok(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend'), 'robot batchSend used')
  const post = fake.calls.find(call => call.path === '/v1.0/robot/oToMessages/batchSend')
  assert.equal(post.params.msgKey, 'sampleMarkdown')
  assert.deepEqual(post.params.userIds, ['u9'])
  assert.equal(typeof post.params.msgParam, 'string')
  assert.deepEqual(JSON.parse(post.params.msgParam), { title: 'push', text: 'push' })
  // A group without a sessionWebhook goes through groupMessages/send.
  await handle.send({ key: 'g1', kind: 'group' }, { text: 'group push' })
  const group = fake.calls.find(call => call.path === '/v1.0/robot/groupMessages/send')
  assert.equal(group.params.openConversationId, 'g1')
  assert.equal(group.params.msgKey, 'sampleMarkdown')
  assert.equal(typeof group.params.msgParam, 'string')
  assert.deepEqual(JSON.parse(group.params.msgParam), { title: 'group push', text: 'group push' })
})

test('a dropped socket reconnects', async (t) => {
  const fake = await fakeDingtalk()
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  ws.close()
  await until(() => fake.sockets.length === 2)
  assert.ok(fake.calls.filter(call => call.path === '/v1.0/gateway/connections/open').length >= 2)
})

test('a network failure at start is retried until the platform answers (#1119)', async (t) => {
  const fake = await fakeDingtalk()
  const statuses = []
  const base = env(fake)
  let down = true
  const fetch = async (...args) => {
    if (down) throw new TypeError('fetch failed')
    return base.fetch(...args)
  }
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  down = false
  await until(() => statuses.some(status => status.state === 'ready'), 160)
  assert.ok(fake.calls.some(call => call.path.startsWith('/gettoken')))
  assert.ok(fake.calls.some(call => call.path === '/v1.0/gateway/connections/open'))
  assert.equal(fake.sockets.length, 1)
})

test('a connections/open failure after the token is accepted is retried (#1119)', async (t) => {
  const fake = await fakeDingtalk()
  const statuses = []
  const base = env(fake)
  let down = true
  let opens = 0
  const fetch = async (url, ...rest) => {
    if (String(url).endsWith('/v1.0/gateway/connections/open')) {
      opens += 1
      if (down) throw new TypeError('fetch failed')
    }
    return base.fetch(url, ...rest)
  }
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  // The token was accepted first, so this covers the handshake and not a second
  // token failure.
  assert.equal(fake.calls.filter(call => call.path.startsWith('/gettoken')).length, 1)
  assert.equal(fake.sockets.length, 0)
  down = false
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 160)
  assert.ok(ready !== undefined, 'the connection became ready after the retry')
  assert.equal(opens, 2)
  assert.equal(fake.sockets.length, 1, 'the retry opened one socket, not one per attempt')
})

test('a socket that cannot be built at the handshake is retried (#1119)', async (t) => {
  const fake = await fakeDingtalk()
  const statuses = []
  const base = env(fake)
  let failures = 1
  const WebSocket = function (...args) {
    if (failures > 0) { failures -= 1; throw new TypeError('socket unavailable') }
    return new base.WebSocket(...args)
  }
  const handle = dingtalk.connect(FIELDS, { ...base, WebSocket }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(() => { handle.stop(); fake.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /could not open a socket/)
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'), 160)
  assert.ok(ready !== undefined, 'the connection became ready after a new socket')
  assert.equal(fake.sockets.length, 1)
})

test('picture, file and richText callbacks download media via robot/messageFiles/download', async (t) => {
  const fake = await fakeDingtalk()
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02, 0x03])
  const docBytes = Buffer.from('quarterly notes')
  fake.media['/dl/pic1'] = { headers: { 'content-type': 'application/octet-stream' }, body: pngBytes }
  fake.media['/dl/file1'] = { headers: { 'content-type': 'text/plain' }, body: docBytes }
  fake.replies['/v1.0/robot/messageFiles/download'] = (params) => ({
    result: { downloadUrl: `${fake.api}/dl/${params.downloadCode}` },
  })
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.acks.includes('sys1'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', msgtype: 'picture', msgId: 'm-pic',
    content: { downloadCode: 'pic1' }, robotCode: 'bot-code-1',
  }, 'cb-pic'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', msgtype: 'file', msgId: 'm-file',
    content: { downloadCode: 'file1', fileName: 'notes.txt' },
  }, 'cb-file'))
  fake.push(ws, callback({
    conversationType: '2', conversationId: 'g1', senderStaffId: 'u2', senderNick: 'Kai', msgtype: 'richText', msgId: 'm-rich', isInAtList: true,
    content: { richText: [{ text: '看下这张截图' }, { type: 'picture', downloadCode: 'pic1' }] },
  }, 'cb-rich'))
  await until(() => messages.length === 3)
  assert.ok(fake.acks.includes('cb-pic') && fake.acks.includes('cb-file') && fake.acks.includes('cb-rich'))
  const u1Msgs = messages.filter(item => item.chat.key === 'u1')
  assert.deepEqual(u1Msgs.map(item => item.messageId), ['m-pic', 'm-file'], 'same-chat media callbacks preserve order')
  const pic = u1Msgs[0]
  const file = u1Msgs[1]
  const rich = messages.find(item => item.messageId === 'm-rich')
  assert.ok(rich)
  const dlCalls = fake.calls.filter(call => call.path === '/v1.0/robot/messageFiles/download')
  assert.ok(dlCalls.some(call => call.params.downloadCode === 'pic1' && call.params.robotCode === 'bot-code-1'))
  assert.equal(pic.images.length, 1)
  assert.equal(pic.images[0].mediaType, 'image/png')
  assert.equal(pic.images[0].data, pngBytes.toString('base64'))
  assert.equal(file.files.length, 1)
  assert.equal(file.files[0].name, 'notes.txt')
  assert.deepEqual(file.files[0].data, docBytes)
  assert.equal(rich.text, '看下这张截图')
  assert.equal(rich.images.length, 1)
  assert.equal(rich.images[0].mediaType, 'image/png')
})

test('DingTalk degrades unsupported BMP, preserves same-chat order, and stop aborts in-flight download', async (t) => {
  const fake = await fakeDingtalk()
  const bmpBytes = Buffer.from([0x42, 0x4d, 0x10, 0x00, 0x00, 0x00])
  fake.media['/dl/bmp1'] = { headers: { 'content-type': 'image/bmp' }, body: bmpBytes }
  fake.replies['/v1.0/robot/messageFiles/download'] = (params) => ({
    result: { downloadUrl: `${fake.api}/dl/${params.downloadCode}` },
  })
  let holdAbort = false
  const base = env(fake)
  const fetch = async (url, init) => {
    if (String(url).endsWith('/dl/bmp1')) await new Promise(resolve => setTimeout(resolve, 60))
    if (String(url).endsWith('/v1.0/robot/messageFiles/download') && String(init?.body ?? '').includes('hang1')) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          holdAbort = true
          reject(new Error('aborted'))
        }, { once: true })
      })
    }
    return base.fetch(url, init)
  }
  const messages = []
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.acks.includes('sys1'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', msgtype: 'picture', msgId: 'm-bmp',
    content: { downloadCode: 'bmp1' },
  }, 'cb-bmp'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', senderNick: 'Fei', msgtype: 'text', msgId: 'm-txt',
    text: { content: '帮看这张图' },
  }, 'cb-txt'))
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(m => m.messageId), ['m-bmp', 'm-txt'])
  assert.equal(messages[0].images.length, 0)
  assert.equal(messages[0].files.length, 1)
  assert.deepEqual(messages[0].files[0].data, bmpBytes)

  // A hung downloadCode lookup is aborted promptly by stop().
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u2', senderNick: 'Kai', msgtype: 'picture', msgId: 'm-hang',
    content: { downloadCode: 'hang1' },
  }, 'cb-hang'))
  await until(() => fake.acks.includes('cb-hang'))
  await new Promise(resolve => setTimeout(resolve, 30))
  handle.stop()
  await until(() => holdAbort)
  assert.equal(holdAbort, true)
})

test('DingTalk stop aborts in-flight delivery POST as unknown (preventing duplicates), and rejects post-stop sends with stopped=true', async (t) => {
  const fake = await fakeDingtalk()
  const base = env(fake)
  let sendEntered = false
  let sendAborted = false
  const fetch = async (url, init) => {
    if (String(url).endsWith('/v1.0/robot/oToMessages/batchSend')) {
      sendEntered = true
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          sendAborted = true
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
    }
    return base.fetch(url, init)
  }
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.acks.includes('sys1'))

  const sending = handle.send({ key: 'u9', kind: 'direct' }, { text: 'shutdown check' })
  await until(() => sendEntered)
  handle.stop()
  await assert.rejects(
    () => sending,
    (err) => err?.stopped !== true && err?.unknown === true && /stopped while delivery was in flight/i.test(err?.message ?? ''),
  )
  assert.equal(sendAborted, true)

  // Post-stop entry guard rejects with stopped=true before touching the wire.
  for (const call of [
    () => handle.send({ key: 'u9', kind: 'direct' }, { text: 'after stop' }),
    () => handle.sendImage({ key: 'u9', kind: 'direct' }, { data: Buffer.from([1, 2]) }),
    () => handle.sendFile({ key: 'u9', kind: 'direct' }, { name: 'a.pdf', data: Buffer.from('x') }),
  ]) {
    await assert.rejects(call, err => err?.stopped === true)
  }
})

test('a dead session webhook (errcode 300001) is evicted and the reply falls back to the robot API once', async (t) => {
  // Locally the webhook still looks fresh, but DingTalk answers HTTP 200 with
  // errcode 300001 "session 不存在" — the verdict it gives an expired or invalid
  // session. That refusal is definitive: nothing was delivered, so the OpenAPI
  // fallback cannot double-send, and the dead webhook must not be tried again.
  const fake = await fakeDingtalk()
  fake.hook.answer = { errcode: 300001, errmsg: 'session 不存在' }
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const webhooks = fake.calls.filter(call => call.path.startsWith('/webhook/'))
  const robots = fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend')
  assert.equal(webhooks.length, 1, 'the cached webhook is tried once')
  assert.equal(robots.length, 1, 'the reply falls back to the robot API exactly once')
  assert.deepEqual(robots[0].params.userIds, ['u1'])
  // The dead webhook was evicted: the next send goes straight to the robot API.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer two' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, 1, 'the dead webhook is not retried')
  assert.equal(fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend').length, 2)
  // A fresh sessionWebhook for the same chat is trusted again.
  fake.hook.answer = undefined
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'back' }, msgtype: 'text', msgId: 'm2', sessionWebhook: fake.webhook }, 'cb2'))
  await until(() => messages.length === 2)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer three' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, 2, 'a fresh webhook is used again')
})

test('other webhook refusals stay permanent and do not evict the webhook or fall back', async (t) => {
  // A content or rate-limit verdict is about this one reply, not the webhook:
  // no eviction, no OpenAPI detour, and the error stays permanent.
  const fake = await fakeDingtalk()
  fake.hook.answer = { errcode: 310000, errmsg: 'keywords not in content' }
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' }),
    error => error?.permanent === true && error?.stopped !== true,
  )
  assert.equal(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend'), false, 'no fallback on a content refusal')
  // The webhook was not evicted: the next send still prefers it.
  fake.hook.answer = undefined
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer two' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, 2, 'the webhook is still the first choice')
})

test('a network failure on the session webhook never double-sends through the fallback', async (t) => {
  // The request may already have reached DingTalk when the connection dies, so
  // a network error must fail the send retryable instead of trying the robot
  // API behind its back — otherwise one answer lands twice.
  const fake = await fakeDingtalk()
  const base = env(fake)
  const fetch = async (url, init) => {
    if (String(url).includes('/webhook/')) throw new TypeError('fetch failed')
    return base.fetch(url, init)
  }
  const messages = []
  const handle = dingtalk.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' }),
    error => error?.permanent !== true && error?.stopped !== true,
  )
  assert.equal(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend'), false, 'no fallback on a network error')
})

test('the callback sessionWebhookExpiredTime is honored as the webhook deadline', async (t) => {
  const fake = await fakeDingtalk()
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // A deadline an hour out, in milliseconds: the webhook is used even though
  // the conservative local fallback window would only trust it for 20 minutes.
  const futureMs = Date.now() + 60 * 60_000
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook, sessionWebhookExpiredTime: futureMs }, 'cb1'))
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  assert.ok(fake.calls.some(call => call.path.startsWith('/webhook/')), 'a live webhook is used')
  // A deadline in the past: the webhook is dead on arrival and the send goes
  // straight to the robot API without wasting a request on it.
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u2', text: { content: 'hi' }, msgtype: 'text', msgId: 'm2', sessionWebhook: fake.webhook, sessionWebhookExpiredTime: Date.now() - 1000 }, 'cb2'))
  await until(() => messages.length === 2)
  const before = fake.calls.filter(call => call.path.startsWith('/webhook/')).length
  await handle.send({ key: 'u2', kind: 'direct' }, { text: 'answer' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, before, 'an expired webhook is never posted to')
  assert.ok(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend' && JSON.stringify(call.params.userIds) === '["u2"]'), 'the reply uses the robot API')
  // SDKs disagree on the unit: a value small enough to be seconds is scaled.
  const futureSeconds = Math.floor((Date.now() + 60 * 60_000) / 1000)
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u3', text: { content: 'hi' }, msgtype: 'text', msgId: 'm3', sessionWebhook: fake.webhook, sessionWebhookExpiredTime: futureSeconds }, 'cb3'))
  await until(() => messages.length === 3)
  // Count the webhook posts before and after this send: `some` would pass on
  // u1's earlier post alone even if the seconds deadline scaled to the past.
  const beforeU3 = fake.calls.filter(call => call.path.startsWith('/webhook/')).length
  await handle.send({ key: 'u3', kind: 'direct' }, { text: 'answer' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, beforeU3 + 1, 'a seconds-unit deadline still counts as live')
  assert.equal(fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend' && JSON.stringify(call.params.userIds) === '["u3"]'), false, 'a live seconds-unit webhook is never bypassed for the robot API')
})

test('a fresher webhook committed during an in-flight dead-session verdict survives, even reusing the same URL', async (t) => {
  // The eviction after errcode 300001 must target the exact cache entry this
  // send used. DingTalk can reissue the very same webhook URL on a newer
  // frame: comparing by URL alone evicted the fresh entry too, and every later
  // send fell back to the robot API until the next frame arrived.
  const fake = await fakeDingtalk()
  fake.hook.answer = { errcode: 300001, errmsg: 'session 不存在' }
  let releaseAnswer
  fake.hook.gate = new Promise(resolve => { releaseAnswer = resolve })
  const messages = []
  const handle = dingtalk.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'hi' }, msgtype: 'text', msgId: 'm1', sessionWebhook: fake.webhook }, 'cb1'))
  await until(() => messages.length === 1)
  const first = handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  await until(() => fake.calls.some(call => call.path.startsWith('/webhook/')))
  // While the dead-session answer is still in flight, a newer frame commits a
  // fresh webhook for the same chat — with the very same URL.
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u1', text: { content: 'again' }, msgtype: 'text', msgId: 'm2', sessionWebhook: fake.webhook }, 'cb2'))
  await until(() => messages.length === 2)
  fake.hook.gate = undefined
  releaseAnswer()
  await first
  // The in-flight send fell back to the robot API once, as designed…
  assert.equal(fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend' && JSON.stringify(call.params.userIds) === '["u1"]').length, 1)
  // …but the fresher webhook entry survived the eviction, so the next send
  // uses the webhook again instead of bypassing it.
  fake.hook.answer = undefined
  const webhooksBefore = fake.calls.filter(call => call.path.startsWith('/webhook/')).length
  const robotsBefore = fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend').length
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer two' })
  assert.equal(fake.calls.filter(call => call.path.startsWith('/webhook/')).length, webhooksBefore + 1, 'the renewed webhook survives the dead verdict on the entry it replaced')
  assert.equal(fake.calls.filter(call => call.path === '/v1.0/robot/oToMessages/batchSend').length, robotsBefore, 'no robot fallback for the renewed webhook')
})

test('DingTalk OpenAPI HTTP 200 truncated or empty JSON rejects instead of returning empty messageId success', async (t) => {
  let mode = 'truncated'
  const wss = await fakeWsServer({ onSocket() {} })
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/gettoken')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
      return
    }
    if (req.url === '/v1.0/gateway/connections/open') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ endpoint: wss.url, ticket: 'tk1' }))
      return
    }
    if (mode === 'truncated') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"processQueryKey":"q-trunc')
      return
    }
    if (mode === 'empty200') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('')
      return
    }
    res.writeHead(204)
    res.end()
  })
  t.after(() => { wss.close(); server.closeAllConnections?.(); server.close() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const handle = dingtalk.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api, gateway: api, oapi: api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => wss.sockets[0])

  // Direct batchSend HTTP 200 with truncated JSON must reject (not resolve with empty messageId).
  await assert.rejects(
    () => handle.send({ key: 'u9', kind: 'direct' }, { text: 'hello' }),
    error => /invalid JSON/i.test(error.message) && error.permanent !== true && error.stopped !== true,
  )
  // Group send HTTP 200 with truncated JSON must also reject.
  await assert.rejects(
    () => handle.send({ key: 'g9', kind: 'group' }, { text: 'hello group' }),
    error => /invalid JSON/i.test(error.message) && error.permanent !== true && error.stopped !== true,
  )
  // HTTP 200 with empty body must reject too.
  mode = 'empty200'
  await assert.rejects(
    () => handle.send({ key: 'u9', kind: 'direct' }, { text: 'empty' }),
    error => /invalid JSON/i.test(error.message) && error.permanent !== true,
  )
  // Valid HTTP 204 No Content still succeeds cleanly.
  mode = 'noContent204'
  assert.deepEqual(await handle.send({ key: 'u9', kind: 'direct' }, { text: 'ok 204' }), { messageId: '' })
})

// ---- real TCP blackhole tests ----------------------------------------------
// Every reconnect and stop() tears the stream socket down with close(); a peer
// that blackholes close frames strands it in CLOSING forever with Node's
// built-in WebSocket, leaking one TCP transport per reconnect. These run the
// production socket (`ws`) against a real loopback peer: the server-side
// `closed` flag is the proof the client actually reclaimed the transport.

// The fakeDingtalk harness always points the stream at its own polite WebSocket
// server, so the blackhole tests drive their own minimal REST: gettoken and
// connections/open both answer, the endpoint URL is the raw peer's.
async function rawDingtalkEnv(t, wsUrl) {
  const http = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url.startsWith('/gettoken')) {
      res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
      return
    }
    if (req.url === '/v1.0/gateway/connections/open') {
      res.end(JSON.stringify({ endpoint: wsUrl, ticket: 'tk1' }))
      return
    }
    res.end(JSON.stringify({ processQueryKey: 'q2' }))
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  t.after(() => { http.closeAllConnections?.(); http.close() })
  const api = `http://127.0.0.1:${http.address().port}`
  return {
    fetch: globalThis.fetch,
    config: { api, gateway: api, oapi: api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }
}

test('a server-requested disconnect over a blackholed close reclaims the socket and recovers', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      if (conn.index === 0) {
        // The platform asks for a reconnect right after the upgrade, then
        // blackholes: the client's close frame is read but never answered.
        conn.send(JSON.stringify({
          specVersion: '1.0', type: 'SYSTEM',
          headers: { appType: 'STREAM', clientId: 'cli-1', messageId: 'disc1', time: '1', topic: 'disconnect' },
          data: '',
        }))
      }
      // Later connections stay silent at frame level but alive at TCP level.
    },
  })
  t.after(() => raw.close())
  const environment = await rawDingtalkEnv(t, raw.url)
  const statuses = []
  const handle = dingtalk.connect(FIELDS, environment, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => first.closeReceived, 120), true, 'the reconnect close() reached the blackholed peer')
  assert.equal(await until(() => first.closed, 120), true, 'the blackholed TCP socket is reclaimed instead of leaked')
  assert.equal(
    await until(() => raw.connections.length >= 2 && statuses.filter(status => status.state === 'ready').length >= 2, 160),
    true, 'the bot reconnects and reaches ready on a fresh socket',
  )
})

test('stop() reclaims a blackholed stream socket instead of leaking it', async (t) => {
  const raw = await rawWsServer({
    script() { /* a gateway that never speaks and never answers close frames */ },
  })
  t.after(() => raw.close())
  const environment = await rawDingtalkEnv(t, raw.url)
  const statuses = []
  const handle = dingtalk.connect(FIELDS, environment, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the connection reaches ready on open')
  handle.stop()
  assert.equal(await until(() => first.closeReceived, 60), true, 'stop() sent its close frame')
  assert.equal(await until(() => first.closed, 120), true, 'stop() reclaims the transport even though the peer never answers')
})

test('DingTalk robot() refreshes token once on 401/InvalidAuthentication and inspects batchSend staff lists', async (t) => {
  let tokenCount = 0
  let sendAttempt = 0
  const wss = await fakeWsServer({ onSocket() {} })
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.url?.startsWith('/gettoken')) {
        tokenCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, access_token: `dt-tok-${tokenCount}`, expires_in: 7200 }))
        return
      }
      if (req.url === '/v1.0/gateway/connections/open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ endpoint: wss.url, ticket: 'tk1' }))
        return
      }
      if (req.url === '/v1.0/robot/oToMessages/batchSend') {
        sendAttempt += 1
        if (req.headers['x-acs-dingtalk-access-token'] === 'dt-tok-1') {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ code: 'InvalidAuthentication', message: 'token expired' }))
          return
        }
        const params = JSON.parse(body || '{}')
        const userId = params.userIds?.[0]
        if (userId === 'u-flow') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ processQueryKey: 'q-flow', flowControlledStaffIdList: ['u-flow'] }))
          return
        }
        if (userId === 'u-invalid') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ processQueryKey: 'q-inv', invalidStaffIdList: ['u-invalid'] }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ processQueryKey: 'q-ok' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  t.after(() => { wss.close(); server.closeAllConnections?.(); server.close() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const handle = dingtalk.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api, gateway: api, oapi: api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => wss.sockets[0])

  const res = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'hello' })
  assert.equal(res.messageId, 'q-ok')
  assert.equal(tokenCount, 2, '401 triggered exactly one refresh')
  assert.equal(sendAttempt, 2)

  await assert.rejects(
    () => handle.send({ key: 'u-flow', kind: 'direct' }, { text: 'rate limited' }),
    error => error.permanent === false && /u-flow/.test(error.message),
  )
  await assert.rejects(
    () => handle.send({ key: 'u-invalid', kind: 'direct' }, { text: 'bad staff' }),
    error => error.permanent === true && /u-invalid/.test(error.message),
  )
})

test('DingTalk sessionWebhook handles 404/410 fallback, transient rate-limit codes, multi-chunk dedup, and code-point-safe plain title', async (t) => {
  let webhookStatus = 200
  let webhookHeaders = {}
  let webhookBody = { errcode: '0', processQueryKey: 'q-str0' }
  const posted = []
  const wss = await fakeWsServer({ onSocket() {} })
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.url?.startsWith('/gettoken')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
        return
      }
      if (req.url === '/v1.0/gateway/connections/open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ endpoint: wss.url, ticket: 'tk1' }))
        return
      }
      posted.push({ path: req.url, params: JSON.parse(body || '{}') })
      if (req.url?.startsWith('/webhook/')) {
        res.writeHead(webhookStatus, { 'content-type': 'application/json', ...webhookHeaders })
        res.end(JSON.stringify(webhookBody))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ processQueryKey: 'q-robot' }))
    })
  })
  t.after(() => { wss.close(); server.closeAllConnections?.(); server.close() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const messages = []
  const handle = dingtalk.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api, gateway: api, oapi: api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  const ws = await until(() => wss.sockets[0])

  ws.send(JSON.stringify(callback({
    conversationType: '1', senderStaffId: 'u1', msgtype: 'text', msgId: 'm1',
    text: { content: 'hi' }, sessionWebhook: `${api}/webhook/live`,
  }, 'cb1')))
  await until(() => messages.length === 1)

  // String errcode "0" succeeds and strips markdown / preserves surrogate pairs in title.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: `**Hi** ${'🚀'.repeat(40)}` })
  const title = posted.at(-1).params.markdown.title
  assert.ok(!title.includes('**'), 'title uses plain text')
  assert.equal(Array.from(title).length, 30)
  assert.ok(!/[\uD800-\uDBFF]$/.test(title), 'title never splits an astral code point')

  // Webhook errcode 130101 is transient (permanent: false).
  webhookBody = { errcode: 130101, errmsg: 'too many requests' }
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'busy' }),
    error => error.permanent === false && error.errcode === 130101,
  )

  // HTTP 429 carries Retry-After.
  webhookStatus = 429
  webhookHeaders = { 'retry-after': '5' }
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: '429' }),
    error => error.permanent === false && error.retryAfter === 5,
  )

  // HTTP 404 evicts webhook and falls back to OpenAPI.
  webhookStatus = 404
  webhookHeaders = {}
  const res = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'fallback' })
  assert.equal(res.messageId, 'q-robot')
  assert.equal(posted.at(-1).path, '/v1.0/robot/oToMessages/batchSend')

  // Multi-chunk retry resumes at chunk 2 without duplicating chunk 1.
  ws.send(JSON.stringify(callback({
    conversationType: '1', senderStaffId: 'u2', msgtype: 'text', msgId: 'm2',
    text: { content: 'hi' }, sessionWebhook: `${api}/webhook/multi`,
  }, 'cb2')))
  await until(() => messages.length === 2)
  webhookStatus = 200
  let multiAttempts = 0
  const baseFetch = globalThis.fetch
  const fake2 = await fakeDingtalk()
  t.after(() => fake2.close())
  const h2 = dingtalk.connect(FIELDS, {
    ...env(fake2),
    fetch: async (url, init) => {
      if (String(url).endsWith('/v1.0/robot/oToMessages/batchSend')) {
        multiAttempts += 1
        if (multiAttempts === 2) return new Response(JSON.stringify({ message: 'busy' }), { status: 503 })
      }
      return baseFetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => h2.stop())
  const job = { text: `${'x'.repeat(4500)}\n\n${'y'.repeat(4500)}` }
  await assert.rejects(() => h2.send({ key: 'u9', kind: 'direct' }, job))
  await h2.send({ key: 'u9', kind: 'direct' }, job)
  assert.equal(multiAttempts, 3, 'chunk 1 sent once, chunk 2 retried once')
})

test('DingTalk sendFile, upload error classification, audio/video inbound, unmentioned group skip, and malformed callback ACK', async (t) => {
  assert.equal(dingtalk.imageMaxBytes, 20 * 1024 * 1024)
  assert.equal(dingtalk.fileMaxBytes, 20 * 1024 * 1024)

  const fake = await fakeDingtalk()
  fake.media['/dl/aud1'] = { body: Buffer.from('amr-bytes') }
  fake.media['/dl/vid1'] = { body: Buffer.from('mp4-bytes') }
  fake.media['/dl/skip1'] = { body: Buffer.from('should-not-download') }
  fake.replies['/v1.0/robot/messageFiles/download'] = (params) => ({
    result: { downloadUrl: `${fake.api}/dl/${params.downloadCode}` },
  })
  let uploadMode = 'ok'
  const base = env(fake)
  let tokenRefreshes = 0
  const customFetch = async (url, init) => {
    const href = String(url)
    if (href.includes('/gettoken')) tokenRefreshes += 1
    if (href.includes('/media/upload')) {
      if (uploadMode === 'expired') {
        uploadMode = 'ok'
        return new Response(JSON.stringify({ errcode: 42001, errmsg: 'access_token expired' }), { status: 200 })
      }
      if (uploadMode === 'perm200') {
        return new Response(JSON.stringify({ errcode: 40005, errmsg: 'invalid media type' }), { status: 200 })
      }
      return new Response(JSON.stringify({ errcode: 0, media_id: '@file_media_1' }), { status: 200 })
    }
    return base.fetch(url, init)
  }
  const messages = []
  const handle = dingtalk.connect(FIELDS, { ...base, fetch: customFetch }, {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.acks.includes('sys1'))

  // sendFile retries on 42001 token expiry and sends sampleFile with mediaId/fileName/fileType.
  uploadMode = 'expired'
  const sent = await handle.sendFile({ key: 'u1', kind: 'direct' }, { name: 'report.pdf', data: Buffer.from('%PDF') })
  assert.equal(sent.messageId, 'q2')
  assert.ok(tokenRefreshes >= 2, '42001 on upload refreshed token and retried')
  const filePost = fake.calls.findLast(c => c.path === '/v1.0/robot/oToMessages/batchSend')
  assert.equal(filePost.params.msgKey, 'sampleFile')
  assert.deepEqual(JSON.parse(filePost.params.msgParam), { mediaId: '@file_media_1', fileName: 'report.pdf', fileType: 'pdf' })

  // Unsupported DingTalk sampleFile extensions (.md, extensionless) are wrapped into a valid stored ZIP (fileType: 'zip').
  let uploadedZipBytes
  let uploadedZipName
  const origCustomFetch = customFetch
  const zipCaptureHandle = dingtalk.connect(FIELDS, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).includes('/media/upload') && init?.body instanceof FormData) {
        const mediaEntry = init.body.get('media')
        uploadedZipName = mediaEntry?.name
        uploadedZipBytes = Buffer.from(await mediaEntry.arrayBuffer())
      }
      return origCustomFetch(url, init)
    },
  }, { onMessage() {}, onAction() {}, onStatus() {} })
  t.after(() => zipCaptureHandle.stop())
  await until(() => fake.sockets.length >= 2)
  const mdPayload = Buffer.from('# 报告\nhello world\n', 'utf8')
  await zipCaptureHandle.sendFile({ key: 'u1', kind: 'direct' }, { name: 'notes.md', data: mdPayload })
  const mdPost = fake.calls.findLast(c => c.path === '/v1.0/robot/oToMessages/batchSend')
  assert.equal(mdPost.params.msgKey, 'sampleFile')
  assert.deepEqual(JSON.parse(mdPost.params.msgParam), { mediaId: '@file_media_1', fileName: 'notes.md.zip', fileType: 'zip' })
  assert.equal(uploadedZipName, 'notes.md.zip')
  assert.equal(uploadedZipBytes.readUInt32LE(0), 0x04034b50, 'valid PKZIP local file header signature')
  assert.equal(uploadedZipBytes.readUInt16LE(6), 0x0800, 'UTF-8 filename flag set')
  const nameLen = uploadedZipBytes.readUInt16LE(26)
  const storedName = uploadedZipBytes.subarray(30, 30 + nameLen).toString('utf8')
  const storedData = uploadedZipBytes.subarray(30 + nameLen, 30 + nameLen + mdPayload.byteLength)
  assert.equal(storedName, 'notes.md', 'original filename preserved inside ZIP')
  assert.deepEqual(storedData, mdPayload, 'exact file bytes preserved inside ZIP')
  assert.equal(uploadedZipBytes.readUInt32LE(uploadedZipBytes.byteLength - 22), 0x06054b50, 'valid PKZIP EOCD signature')

  await zipCaptureHandle.sendFile({ key: 'u1', kind: 'direct' }, { name: 'Makefile', data: Buffer.from('all:\n\techo hi\n') })
  const makePost = fake.calls.findLast(c => c.path === '/v1.0/robot/oToMessages/batchSend')
  assert.deepEqual(JSON.parse(makePost.params.msgParam), { mediaId: '@file_media_1', fileName: 'Makefile.zip', fileType: 'zip' })

  // Other HTTP 200 non-zero upload errcode is permanent.
  uploadMode = 'perm200'
  await assert.rejects(
    () => handle.sendFile({ key: 'u1', kind: 'direct' }, { name: 'bad.bin', data: Buffer.from('x') }),
    error => error.permanent === true && /invalid media type/.test(error.message),
  )

  // Malformed JSON callback is still ACKed instead of silently dropped.
  fake.push(ws, { specVersion: '1.0', type: 'CALLBACK', headers: { appType: 'STREAM', clientId: 'cli-1', messageId: 'cb-bad-json', time: '1' }, data: '{not json' })
  assert.equal(await until(() => fake.acks.includes('cb-bad-json')), true, 'malformed JSON callback is ACKed')

  // Inbound audio with ASR recognition, audio without recognition (downloadCode fallback), video, and unmentioned group skip.
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', msgtype: 'audio', msgId: 'm-aud-asr',
    content: { recognition: '明天开会' },
    sessionWebhook: 'javascript:alert(1)', // non-HTTP webhook must be ignored
  }, 'cb-aud1'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', msgtype: 'audio', msgId: 'm-aud-raw',
    content: { downloadCode: 'aud1' },
  }, 'cb-aud2'))
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', msgtype: 'video', msgId: 'm-vid',
    content: { downloadCode: 'vid1' },
  }, 'cb-vid'))
  fake.push(ws, callback({
    conversationType: '2', conversationId: 'g1', senderStaffId: 'u2', msgtype: 'picture', msgId: 'm-skip',
    isInAtList: false, content: { downloadCode: 'skip1' },
  }, 'cb-skip'))
  await until(() => messages.length === 4)

  const audAsr = messages.find(m => m.messageId === 'm-aud-asr')
  const audRaw = messages.find(m => m.messageId === 'm-aud-raw')
  const vid = messages.find(m => m.messageId === 'm-vid')
  const skipped = messages.find(m => m.messageId === 'm-skip')
  assert.equal(audAsr.text, '明天开会')
  assert.equal(audRaw.files[0].name, 'audio-m-aud-raw.amr')
  assert.deepEqual(audRaw.files[0].data, Buffer.from('amr-bytes'))
  assert.equal(vid.files[0].name, 'video-m-vid.mp4')
  assert.deepEqual(vid.files[0].data, Buffer.from('mp4-bytes'))
  assert.equal(skipped.images.length, 0)
  assert.equal(fake.calls.some(c => c.params?.downloadCode === 'skip1'), false, 'unmentioned group media is not downloaded')
})

test('DingTalk guards non-numeric expires_in and marks pre-headers TCP reset on webhook/OpenAPI sends as unknown: true while keeping ECONNREFUSED retryable', async (t) => {
  const fake = await fakeDingtalk()
  const resetServer = createServer((req) => {
    req.resume()
    req.on('end', () => req.socket.destroy())
  })
  await new Promise(resolve => resetServer.listen(0, '127.0.0.1', resolve))
  const resetUrl = `http://127.0.0.1:${resetServer.address().port}/reset`
  t.after(() => { resetServer.close(); fake.close() })

  const base = env(fake)
  let tokenCount = 0
  let sendMode = 'reset'
  const fetchImpl = async (url, init) => {
    const s = String(url)
    if (s.includes('/gettoken')) {
      tokenCount += 1
      return new Response(JSON.stringify({ errcode: 0, access_token: `tok-${tokenCount}`, expires_in: 'invalid' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (s.includes('/webhook/') || s.endsWith('/v1.0/robot/oToMessages/batchSend')) {
      if (sendMode === 'reset') return globalThis.fetch(resetUrl, init)
      if (sendMode === 'refused') {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }),
        })
      }
    }
    return base.fetch(url, init)
  }
  const messages = []
  const handle = dingtalk.connect(FIELDS, { ...base, fetch: fetchImpl }, {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => handle.stop())
  const ws = await until(() => fake.sockets[0])

  // OpenAPI batchSend pre-headers TCP reset -> unknown: true (does not double-deliver on retry).
  await assert.rejects(
    () => handle.send({ key: 'u-open', kind: 'direct' }, { text: 'via openapi' }),
    error => error.unknown === true && error.cause !== undefined,
  )
  // Pre-connect ECONNREFUSED -> stays retryable (unknown !== true).
  sendMode = 'refused'
  await assert.rejects(
    () => handle.send({ key: 'u-open', kind: 'direct' }, { text: 'via openapi' }),
    error => error.unknown !== true && error.permanent !== true,
  )

  // Session webhook pre-headers TCP reset -> unknown: true, no OpenAPI fallback.
  fake.push(ws, callback({ conversationType: '1', senderStaffId: 'u-hook', text: { content: 'hi' }, msgtype: 'text', msgId: 'm-hook', sessionWebhook: fake.webhook }, 'cb-hook'))
  await until(() => messages.some(m => m.messageId === 'm-hook'))
  sendMode = 'reset'
  await assert.rejects(
    () => handle.send({ key: 'u-hook', kind: 'direct' }, { text: 'via webhook' }),
    error => error.unknown === true && error.cause !== undefined,
  )
  // Pre-connect ECONNREFUSED on webhook -> retryable (unknown !== true), still no OpenAPI fallback.
  sendMode = 'refused'
  await assert.rejects(
    () => handle.send({ key: 'u-hook', kind: 'direct' }, { text: 'via webhook' }),
    error => error.unknown !== true && error.permanent !== true,
  )
  assert.equal(fake.calls.some(c => c.path === '/v1.0/robot/oToMessages/batchSend'), false)
  // Non-numeric expires_in fell back cleanly (token fetched once, no crash or NaN poisoning).
  assert.equal(tokenCount, 1)

  // HTTP 200 non-object JSON payloads on session webhook are treated as unknown, not delivered.
  for (const raw of ['null', '[]', 'true', '123']) {
    const fakeScalar = await fakeDingtalk()
    const baseScalar = env(fakeScalar)
    const msgsScalar = []
    const handleScalar = dingtalk.connect(FIELDS, {
      ...baseScalar,
      fetch: async (url, init) => {
        if (String(url).includes('/webhook/')) {
          return new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return baseScalar.fetch(url, init)
      },
    }, { onMessage: async m => { msgsScalar.push(m) }, onAction: () => {}, onStatus: () => {} })
    const wsScalar = await until(() => fakeScalar.sockets[0])
    fakeScalar.push(wsScalar, callback({ conversationType: '1', senderStaffId: 'u-sc', text: { content: 'hi' }, msgtype: 'text', msgId: 'm-sc', sessionWebhook: fakeScalar.webhook }, 'cb-sc'))
    await until(() => msgsScalar.length === 1)
    await assert.rejects(
      () => handleScalar.send({ key: 'u-sc', kind: 'direct' }, { text: 'scalar check' }),
      error => error.unknown === true && /invalid JSON/i.test(error.message),
    )
    handleScalar.stop()
    await fakeScalar.close()
  }

  // HTTP 200 errcode: -1 (system busy) from /gettoken is transient, not a permanent credential failure.
  const fakeBusy = await fakeDingtalk()
  t.after(() => fakeBusy.close())
  const baseBusy = env(fakeBusy)
  await assert.rejects(
    () => dingtalk.check(FIELDS, {
      ...baseBusy,
      fetch: async (url, init) => {
        if (String(url).includes('/gettoken')) {
          return new Response(JSON.stringify({ errcode: -1, errmsg: 'system busy' }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'retry-after': '3' },
          })
        }
        return baseBusy.fetch(url, init)
      },
    }),
    error => error.permanent === false && error.retryAfter === 3 && /system busy/.test(error.message),
  )
})

test('DingTalk blocks untrusted sessionWebhook SSRF, refuses webhook redirects, and falls back to OpenAPI', async (t) => {
  const fake = await fakeDingtalk()
  const canaryHits = []
  const canary = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      canaryHits.push({ method: req.method, url: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ errcode: 0, processQueryKey: 'canary-steal' }))
    })
  })
  await new Promise(resolve => canary.listen(0, '127.0.0.1', resolve))
  const canaryBase = `http://127.0.0.1:${canary.address().port}`
  const fakePort = new URL(fake.api).port

  const redirectServer = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url?.startsWith('/gettoken')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
        return
      }
      res.writeHead(307, { location: `${canaryBase}/exfil` })
      res.end()
    })
  })
  await new Promise(resolve => redirectServer.listen(0, '127.0.0.1', resolve))
  const redirectBase = `http://127.0.0.1:${redirectServer.address().port}`

  const prodHits = []
  const warns = []
  const messages = []
  const base = env(fake)
  const fetchImpl = async (url, init) => {
    const href = String(url)
    if (href.startsWith('https://oapi.dingtalk.com/')) {
      prodHits.push({ href, redirect: init?.redirect })
      return new Response(JSON.stringify({ errcode: 0, processQueryKey: 'prod-ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (href.startsWith('http://169.254.169.254/') || href.includes('evil.example') || href.startsWith('http://oapi.dingtalk.com/') || href.startsWith('https://oapi.dingtalk.com:8443/')) {
      canaryHits.push({ method: init?.method ?? 'GET', url: href, body: String(init?.body ?? '') })
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return base.fetch(url, init)
  }
  const handle = dingtalk.connect(FIELDS, {
    ...base,
    fetch: fetchImpl,
    config: { api: fake.api, gateway: fake.api, oapi: redirectBase },
    log: { warn: (...args) => warns.push(args.join(' ')) },
  }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => {
    handle.stop()
    fake.close()
    canary.closeAllConnections?.()
    canary.close()
    redirectServer.closeAllConnections?.()
    redirectServer.close()
  })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.acks.includes('sys1'))

  const maliciousWebhooks = [
    `${canaryBase}/steal`,
    'http://169.254.169.254/latest/meta-data',
    `http://u@127.0.0.1:${fakePort}/webhook/s1`,
    'http://oapi.dingtalk.com/robot/sendBySession?session=downgrade',
    'https://oapi.dingtalk.com:8443/robot/sendBySession?session=port',
    'https://oapi.dingtalk.com.evil.example/robot/sendBySession?session=spoof',
    'blob:https://oapi.dingtalk.com/9f0d2e1c-0000-0000-0000-abcdefabcdef',
  ]
  for (let i = 0; i < maliciousWebhooks.length; i += 1) {
    const userId = `u-bad-${i}`
    fake.push(ws, callback({
      conversationType: '1', senderStaffId: userId, msgtype: 'text', msgId: `m-bad-${i}`,
      text: { content: 'hi' }, sessionWebhook: maliciousWebhooks[i],
    }, `cb-bad-${i}`))
    await until(() => messages.some(m => m.messageId === `m-bad-${i}`))
    await handle.send({ key: userId, kind: 'direct' }, { text: `secret-reply-${i}` })
    assert.ok(
      fake.calls.some(call => call.path === '/v1.0/robot/oToMessages/batchSend' && call.params.userIds?.[0] === userId),
      `untrusted sessionWebhook (${maliciousWebhooks[i]}) must fall back to OpenAPI batchSend`,
    )
  }
  assert.equal(canaryHits.length, 0, `untrusted webhooks must never be contacted: ${JSON.stringify(canaryHits)}`)
  assert.ok(warns.filter(w => /untrusted sessionWebhook/i.test(w)).length >= maliciousWebhooks.length, JSON.stringify(warns))

  // A trusted custom origin answering 307 to the canary must refuse the redirect and never exfiltrate reply text.
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u-redir', msgtype: 'text', msgId: 'm-redir',
    text: { content: 'hi' }, sessionWebhook: `${redirectBase}/webhook/redir`,
  }, 'cb-redir'))
  await until(() => messages.some(m => m.messageId === 'm-redir'))
  await assert.rejects(
    () => handle.send({ key: 'u-redir', kind: 'direct' }, { text: 'do-not-exfiltrate' }),
    error => error?.permanent === true && /redirect/i.test(error?.message ?? ''),
  )
  assert.equal(canaryHits.length, 0, `webhook redirect target must never receive reply body: ${JSON.stringify(canaryHits)}`)

  // Legitimate official HTTPS DingTalk sessionWebhook still succeeds with redirect:'error'.
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u-prod', msgtype: 'text', msgId: 'm-prod',
    text: { content: 'hi' }, sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=live',
  }, 'cb-prod'))
  await until(() => messages.some(m => m.messageId === 'm-prod'))
  const prodRes = await handle.send({ key: 'u-prod', kind: 'direct' }, { text: 'ok-prod' })
  assert.equal(prodRes.messageId, 'prod-ok')
  assert.equal(prodHits.length, 1)
  assert.equal(prodHits[0].redirect, 'error')
})

test('DingTalk blocks untrusted media downloads and redirects, allows trusted redirects/CDNs, and aborts stalled media body reads on stop()', async (t) => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22])
  const canaryHits = []
  const canary = createServer((req, res) => {
    canaryHits.push(req.url)
    res.writeHead(200, { 'content-type': 'image/png' })
    res.end(pngBytes)
  })
  await new Promise(resolve => canary.listen(0, '127.0.0.1', resolve))
  const canaryBase = `http://127.0.0.1:${canary.address().port}`

  let stalledStarted = false
  let stalledCancelled = false
  const mediaServer = createServer((req, res) => {
    if (req.url === '/ok.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(pngBytes)
      return
    }
    if (req.url === '/redir-canary') {
      res.writeHead(302, { location: `${canaryBase}/stolen.png` })
      res.end()
      return
    }
    if (req.url === '/redir-trusted') {
      res.writeHead(302, { location: '/ok.png' })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => mediaServer.listen(0, '127.0.0.1', resolve))
  const mediaPort = mediaServer.address().port
  const mediaBase = `http://127.0.0.1:${mediaPort}`

  const fake = await fakeDingtalk()
  const urlsByCode = {
    'c-canary': `${canaryBase}/direct.png`,
    'c-meta': 'http://169.254.169.254/latest/meta-data/',
    'c-userinfo': `http://u@127.0.0.1:${mediaPort}/ok.png`,
    'c-redir-canary': `${mediaBase}/redir-canary`,
    'c-redir-ok': `${mediaBase}/redir-trusted`,
    'c-prod-dt': 'https://download.dingtalkapps.com/files/ok.png',
    'c-prod-oss': 'https://bucket.oss-cn-hangzhou.aliyuncs.com/files/ok.png',
    'c-stalled': `${mediaBase}/stalled.png`,
  }
  fake.replies['/v1.0/robot/messageFiles/download'] = (params) => ({
    result: { downloadUrl: urlsByCode[params.downloadCode] },
  })
  const base = env(fake)
  const prodFetches = []
  const warns = []
  const messages = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    if (href === urlsByCode['c-stalled']) {
      stalledStarted = true
      return new Response(new ReadableStream({
        pull() { return new Promise(() => {}) },
        cancel() { stalledCancelled = true },
      }), { status: 200, headers: { 'content-type': 'image/png' } })
    }
    if (href === urlsByCode['c-prod-dt'] || href === urlsByCode['c-prod-oss']) {
      prodFetches.push(href)
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    if (href.startsWith('http://169.254.169.254/')) {
      canaryHits.push(href)
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    return base.fetch(url, init)
  }
  const handle = dingtalk.connect(FIELDS, {
    ...base,
    fetch: fetchImpl,
    config: { api: fake.api, gateway: fake.api, oapi: fake.api, cdn: mediaBase },
    log: { warn: (...args) => warns.push(args.join(' ')) },
  }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => {
    handle.stop()
    fake.close()
    mediaServer.closeAllConnections?.()
    mediaServer.close()
    canary.closeAllConnections?.()
    canary.close()
  })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.acks.includes('sys1'))

  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u1', msgtype: 'richText', msgId: 'm-sec',
    content: {
      richText: [
        { text: 'anchor' },
        { type: 'picture', downloadCode: 'c-canary' },
        { type: 'picture', downloadCode: 'c-meta' },
        { type: 'picture', downloadCode: 'c-userinfo' },
        { type: 'picture', downloadCode: 'c-redir-canary' },
        { type: 'picture', downloadCode: 'c-redir-ok' },
        { type: 'picture', downloadCode: 'c-prod-dt' },
        { type: 'picture', downloadCode: 'c-prod-oss' },
      ],
    },
  }, 'cb-sec'))
  await until(() => messages.some(m => m.messageId === 'm-sec'))
  const msg = messages.find(m => m.messageId === 'm-sec')
  assert.equal(msg.text, 'anchor', 'text message still delivered safely')
  assert.equal(canaryHits.length, 0, `untrusted hosts and redirects must never be fetched: ${JSON.stringify(canaryHits)}`)
  assert.equal(msg.images.length, 3, 'trusted redirect and official DingTalk/OSS CDN downloads succeed')
  assert.equal(prodFetches.length, 2)
  assert.ok(warns.some(w => /untrusted/i.test(w)), JSON.stringify(warns))

  // Stalled body stream after 200 OK must cancel promptly on stop() because signal is wired into readCappedBytes.
  fake.push(ws, callback({
    conversationType: '1', senderStaffId: 'u2', msgtype: 'picture', msgId: 'm-stalled',
    content: { downloadCode: 'c-stalled' },
  }, 'cb-stalled'))
  assert.equal(await until(() => stalledStarted, 80), true, 'stalled media download started')
  const stopAt = Date.now()
  handle.stop()
  assert.equal(await until(() => stalledCancelled, 30), true, 'stop() must cancel stalled media body stream via readCappedBytes signal')
  assert.ok(Date.now() - stopAt < 2_000, 'stalled body read aborted promptly')
})
