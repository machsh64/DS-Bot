import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import discord from '../src/host/im/platforms/discord.js'
import { fakeWsServer } from './fake-ws.js'

// A fake Discord: REST answers from `replies`, the gateway sends an op-10 hello
// and READY on identify, and lets the test push dispatch packets.
async function fakeDiscord() {
  const calls = []
  const replies = {}
  const packets = []
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const params = JSON.parse(body || '{}')
      const call = { method: req.method, path: req.url, params }
      calls.push(call)
      let answer = replies[req.url]
      if (answer === undefined && req.url === '/api/v10/users/@me') answer = { result: { id: '81', username: 'fakebot', bot: true } }
      if (answer === undefined && req.url === '/api/v10/gateway/bot') answer = { result: { url: wss.url } }
      if (typeof answer === 'function') answer = answer(params)
      if (answer === undefined) answer = { result: { id: '900' } }
      if (answer.error) {
        res.writeHead(answer.error, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: answer.description ?? 'failed', retry_after: answer.retry_after }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.result))
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.op === 2) {
          ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', resume_gateway_url: wss.url, user: { id: '81', username: 'fakebot' } } }))
        }
        if (packet.op === 6) ws.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 9, d: {} }))
        if (packet.op === 1) ws.send(JSON.stringify({ op: 11, d: null }))
      })
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}/api/v10`,
    gateway: wss.url,
    calls, replies, packets,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const env = (fake, runtime = {}) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api, gateway: fake.gateway },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: (...args) => console.error('[im-discord]', ...args) },
})

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

test('check validates the bot token and names the account', async () => {
  const fake = await fakeDiscord()
  const { account } = await discord.check({ token: 'tok' }, env(fake))
  assert.deepEqual(account, { id: '81', name: '@fakebot' })
  assert.ok(fake.calls.some(call => call.path === '/api/v10/users/@me'))
  await fake.close()
})

test('a DM is direct, a guild message is a mention when the bot is in mentions, and unmentioned guild messages are skipped early', async (t) => {
  const fake = await fakeDiscord()
  const messages = []
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: async (msg) => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: '10', channel_id: 'dm1', content: 'hello', author: { id: 'u1', username: 'Fei' } } })
  fake.push(ws, { op: 0, t: 'MESSAGE_CREATE', s: 3, d: { id: '11', channel_id: 'g1', guild_id: 'w1', content: 'hey <@81> ping', author: { id: 'u2', username: 'Yan' }, mentions: [{ id: '81' }] } })
  fake.push(ws, {
    op: 0, t: 'MESSAGE_CREATE', s: 4,
    d: {
      id: '12', channel_id: 'g-unmentioned', guild_id: 'w1', content: 'noise',
      author: { id: 'u2', username: 'Yan' }, mentions: [],
      attachments: [{ url: `${fake.api}/should-not-download.png`, filename: 'noise.png', content_type: 'image/png' }],
    },
  })
  await until(() => messages.length === 2)
  await new Promise(done => setTimeout(done, 120))
  assert.equal(messages.length, 2, 'unmentioned guild message is dropped early')
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].mentioned, true)
  assert.equal(messages[1].text, 'hey  ping')
  assert.equal(fake.calls.some(c => c.path.includes('g-unmentioned') || c.path.includes('should-not-download')), false, 'unmentioned guild messages trigger zero channelTitle or attachment requests')
})

test('stop and card commands pass through direct messages and mentioned group messages alike', async (t) => {
  const fake = await fakeDiscord()
  const messages = []
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: msg => messages.push(msg), onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  const commands = ['/stop', '!card V3\n1: first  line\nsecond\tline', '/card V3 1,3']
  let sequence = 1
  for (const text of commands) {
    fake.push(ws, { op: 0, t: 'MESSAGE_CREATE', s: ++sequence, d: { id: String(sequence), channel_id: 'dm1', content: text, author: { id: 'u1' } } })
    fake.push(ws, { op: 0, t: 'MESSAGE_CREATE', s: ++sequence, d: { id: String(sequence), channel_id: 'g1', guild_id: 'w1', content: `<@81> ${text}`, author: { id: 'u1' }, mentions: [{ id: '81' }] } })
  }
  await until(() => messages.length === commands.length * 2)
  for (const text of commands) {
    assert.ok(messages.some(msg => msg.chat.kind === 'direct' && msg.text === text && !msg.mentioned))
    assert.ok(messages.some(msg => msg.chat.kind === 'group' && msg.text === text && msg.mentioned))
  }
})

test('a conversation is titled by its channel, a DM by the person', async (t) => {
  const fake = await fakeDiscord()
  fake.replies['/api/v10/channels/g1'] = { result: { id: 'g1', name: 'general', type: 0 } }
  fake.replies['/api/v10/channels/g2'] = { error: 403, description: 'Missing Access' }
  const messages = []
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: async (msg) => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: '20', channel_id: 'dm1', content: 'hi', author: { id: 'u1', username: 'Fei' } } })
  fake.push(ws, { op: 0, t: 'MESSAGE_CREATE', s: 3, d: { id: '21', channel_id: 'g1', guild_id: 'w1', content: '<@81> x', author: { id: 'u2', username: 'Yan' }, mentions: [{ id: '81' }] } })
  fake.push(ws, { op: 0, t: 'MESSAGE_CREATE', s: 4, d: { id: '22', channel_id: 'g2', guild_id: 'w1', content: '<@81> y', author: { id: 'u2', username: 'Yan' }, mentions: [{ id: '81' }] } })
  fake.push(ws, { op: 0, t: 'MESSAGE_CREATE', s: 5, d: { id: '23', channel_id: 'g1', guild_id: 'w1', content: '<@81> z', author: { id: 'u2', username: 'Yan' }, mentions: [{ id: '81' }] } })
  await until(() => messages.length === 4)
  const byId = id => messages.find(msg => msg.messageId === id)
  assert.equal(byId('20').chat.title, 'Fei', 'a DM is titled by the person')
  assert.equal(byId('21').chat.title, 'general', 'a named channel is titled by the name behind its channel_id')
  assert.equal(byId('22').chat.title, '', 'a channel the bot cannot read keeps no title')
  assert.equal(byId('23').chat.title, 'general', 'a channel read once keeps its name')
  assert.equal(byId('21').chat.kind, 'group')
  assert.equal(byId('20').chat.kind, 'direct')
  const lookups = fake.calls.filter(call => call.method === 'GET' && /channels\/g1$/.test(call.path))
  assert.equal(lookups.length, 1, 'the channel name is read once per connection')
})

test('a component press is deferred and reports the action', async (t) => {
  const fake = await fakeDiscord()
  const actions = []
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: async (action) => { actions.push(action) }, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.op === 2))
  fake.push(ws, { op: 0, t: 'INTERACTION_CREATE', s: 2, d: { type: 3, id: 'i1', token: 'it', channel_id: 'dm1', user: { id: 'u1', username: 'Fei' }, data: { custom_id: 'q:q1:0' }, message: { id: '77' } } })
  await until(() => actions.length === 1)
  assert.equal(actions[0].data, 'q:q1:0')
  assert.ok(fake.calls.some(call => /interactions\/i1\/it\/callback/.test(call.path) && call.params.type === 6))
})

test('send chunks long text, buttons go on the last chunk, edit patches', async (t) => {
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const { messageId } = await handle.send({ key: 'dm1', kind: 'direct' }, { text: 'x'.repeat(4500), buttons: [{ data: 'q:q1:0', label: 'yes' }, { data: 'q:q1:1', label: 'no' }] })
  const posts = fake.calls.filter(call => /messages$/.test(call.path) && call.method === 'POST')
  assert.equal(posts.length, 3)
  assert.ok(posts.every(call => call.params.content.length <= 2000))
  assert.equal(posts[0].params.components.length, 0)
  assert.equal(posts[2].params.components[0].components.length, 2)
  assert.equal(messageId, '900')
  await handle.edit({ key: 'dm1', kind: 'direct' }, '55', { text: 'done', buttons: [] })
  assert.ok(fake.calls.some(call => call.method === 'PATCH' && /messages\/55$/.test(call.path)))
})

test('replayed Worker deliveries use the same Discord nonce for each distinct chunk', async t => {
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage() {}, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  for (let i = 0; i < 2; i++) {
    await handle.send({ key: 'g1', kind: 'group' }, { text: 'x'.repeat(3000), deliveryKey: '7bfa0446-cfb9-4d09-ab2b-3a49984a8e05' })
  }
  const bodies = fake.calls.filter(call => call.path.endsWith('/messages')).map(call => call.params)
  assert.equal(bodies.length, 4)
  assert.ok(bodies.every(body => body.enforce_nonce && body.nonce.length <= 25))
  assert.notEqual(bodies[0].nonce, bodies[1].nonce)
  assert.deepEqual(bodies.slice(0, 2), bodies.slice(2))
})

test('a chunk of emoji fits Discord\'s 2000-unit limit', async (t) => {
  // The cut is measured in code points, but Discord counts UTF-16 units and a 400 there is
  // permanent: a chunk of 2000 code points holding astral characters is longer than 2000
  // units, so the message is rejected and the rest of the reply never goes out.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = `a${'\u{1F600}'.repeat(1200)}`
  assert.ok(text.length > 2000, `fixture is ${text.length} units`)
  await handle.send({ key: 'dm1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => /messages$/.test(call.path) && call.method === 'POST')
  assert.ok(posts.length > 1, 'the reply spans several messages')
  for (const post of posts) {
    const content = post.params.content
    assert.ok(content.length <= 2000, `chunk is ${content.length} units`)
    assert.ok(!/[\uD800-\uDBFF]$/.test(content), 'a chunk must not end on a lone high surrogate')
    assert.ok(!/^[\uDC00-\uDFFF]/.test(content), 'a chunk must not start on a lone low surrogate')
  }
  assert.equal(posts.map(post => post.params.content).join(''), text, 'every code point arrives')
})

test('a dropped socket reconnects and resumes the session', async (t) => {
  const fake = await fakeDiscord()
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  ws.close()
  await until(() => fake.sockets.length === 2)
  await until(() => fake.packets.some(packet => packet.op === 6))
  assert.ok(statuses.some(status => status.state === 'connecting'))
})

test('edit keeps the Markdown send put in the message', async (t) => {
  // Discord renders Markdown in `content`, so an edit that goes through `toPlain` drops
  // every emphasis and code fence: a streamed reply looked formatted while it was being
  // sent and plain as soon as it was edited.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = '**Status:** pending\n\n```js\nconst a = 1\n```'
  await handle.edit({ key: 'dm1', kind: 'direct' }, '55', { text, buttons: [] })
  const patch = fake.calls.find(call => call.method === 'PATCH' && /messages\/55$/.test(call.path))
  assert.ok(patch, 'PATCH called')
  assert.equal(patch.params.content, text)
  assert.equal(patch.params.components.length, 0)
})

test('edit rewrites the chunk the message holds, not the head of the reply', async (t) => {
  // `send` spreads a long reply over several messages and returns the last one. An edit
  // that rebuilt the first chunk wrote the head of the reply into that last message, on
  // top of its own tail: the reply then read 1 2 3 1 instead of 1 2 3.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = Array.from({ length: 120 }, (_, index) => `line ${index} ${'z'.repeat(30)}`).join('\n')
  assert.ok(text.length > 2000, `fixture is ${text.length} characters`)
  const { messageId } = await handle.send({ key: 'dm1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => /messages$/.test(call.path) && call.method === 'POST')
  assert.ok(posts.length > 1, 'the reply spans several messages')
  const held = posts.at(-1).params.content
  await handle.edit({ key: 'dm1', kind: 'direct' }, messageId, { text, sentLength: text.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path.endsWith(`/messages/${messageId}`))
  assert.ok(patch, 'PATCH called on the message send returned')
  assert.equal(patch.params.content, held, 'the edit keeps the chunk that message already showed')
})

test('an emoji-heavy reply settles inside the 2000-unit limit', async (t) => {
  // Discord counts UTF-16 units and rejects an oversize body permanently. The chunker
  // already measures in units, but the append path used to add the answer in code points:
  // a nearly full card answered with one emoji produced a 2,001-unit PATCH that Discord
  // rejected, so the old card with its buttons stayed on screen while the dispatcher had
  // already marked it edited.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = `a${'\u{1F600}'.repeat(1001)}`
  assert.ok(text.length > 2000, `fixture is ${text.length} units`)
  const { messageId } = await handle.send({ key: 'dm1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => /messages$/.test(call.path) && call.method === 'POST')
  assert.ok(posts.length > 1, 'the reply spans several messages')
  for (const post of posts) assert.ok(post.params.content.length <= 2000, `POST is ${post.params.content.length} units`)
  await handle.edit({ key: 'dm1', kind: 'direct' }, messageId, { text: `${text}\n— Yes`, sentLength: text.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && call.path.endsWith(`/messages/${messageId}`))
  assert.ok(patch, 'PATCH called on the message send returned')
  assert.ok(patch.params.content.length <= 2000, `PATCH is ${patch.params.content.length} units`)
  assert.ok(patch.params.content.endsWith('\n— Yes'), 'the answer is the last thing in the message')
  const kept = patch.params.content.slice(0, -'\n— Yes'.length)
  assert.ok(!/[\uD800-\uDBFF]$/.test(kept), 'no lone high surrogate before the answer')
  assert.ok(text.endsWith(kept), 'the edit shows a suffix of the reply, so no head is repeated')
})

test('a settled card near the limit keeps its body', async (t) => {
  // Cutting the combined text again moved every boundary: a 1,999-unit card answered
  // "Yes" came back as the answer alone, so the question the user answered vanished.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const card = `Which branch?\n${'z'.repeat(1985)}`
  assert.equal(card.length, 1999, 'the card nearly fills the message')
  await handle.edit({ key: 'dm1', kind: 'direct' }, '77', { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && /messages\/77$/.test(call.path))
  assert.ok(patch, 'PATCH called')
  assert.ok(patch.params.content.includes('Which branch?'), 'the card keeps its body')
  assert.ok(patch.params.content.endsWith('— Yes'), 'the answer still shows')
  assert.ok(patch.params.content.length <= 2000, `PATCH is ${patch.params.content.length} units`)
})

test('a fenced near-limit card does not swallow the answer', async (t) => {
  // Reserving room for the answer by trimming the settled chunk cut off the closing
  // fence and part of the code line: the answer rendered inside an unclosed code block.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const fenced = '\n```js\nflag = "**FLAGS**"\n```'
  const prefix = 'Which branch?\n'
  const card = prefix + 'z'.repeat(1999 - prefix.length - fenced.length) + fenced
  assert.equal(card.length, 1999, 'the card nearly fills the message')
  await handle.edit({ key: 'dm1', kind: 'direct' }, '78', { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && /messages\/78$/.test(call.path))
  assert.ok(patch, 'PATCH called')
  const body = patch.params.content
  assert.ok(body.length <= 2000, `PATCH is ${body.length} units`)
  assert.ok(body.includes('Which branch?'), 'the question stays')
  assert.ok(body.endsWith('\n— Yes'), 'the answer stays outside the code block')
  const kept = body.slice(0, -'\n— Yes'.length)
  assert.equal((kept.match(/```/g) ?? []).length % 2, 0, 'the fence is closed again')
  assert.ok(kept.includes('flag = "**FLAGS**"'), 'the command the card asks about stays whole')
})

test('an answer that leaves no room for the closing fence stays within the cap', async (t) => {
  // The card's last chunk began with a code block and the answer took 1,997 of the 2,000
  // units, leaving 3. The repair asked the trim for `room - closing.length` = -1 units,
  // and `slice(0, -1)` keeps everything but the last unit instead of nothing: the PATCH
  // measured the block plus the answer, Discord rejected it, and `settledEdits` had
  // already marked the card edited, so it stayed on screen unsettled with no retry.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const block = '```js\n' + 'y'.repeat(990) + '\n```'
  const card = `${'x'.repeat(2000)}\n${block}`
  const answer = `— ${'a'.repeat(1994)}`
  await handle.edit({ key: 'dm1', kind: 'direct' }, '81', { text: `${card}\n${answer}`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && /messages\/81$/.test(call.path))
  assert.ok(patch, 'PATCH called')
  assert.ok(patch.params.content.length <= 2000, `PATCH is ${patch.params.content.length} units`)
  assert.ok(patch.params.content.endsWith(answer), 'the answer is what the edit carries')
})

test('a card that holds inline triple backticks keeps its body', async (t) => {
  // A backtick fence cannot carry a backtick in its info string (CommonMark §4.5), so
  // ```npm test``` is an inline code span. Read as an opening fence it made the edit cut
  // everything from it onwards, and a card that was never even trimmed lost its body.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const card = 'Run this?\n```npm test```\n1. Yes\n2. No'
  await handle.edit({ key: 'dm1', kind: 'direct' }, '79', { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && /messages\/79$/.test(call.path))
  assert.ok(patch, 'PATCH called')
  assert.equal(patch.params.content, `${card}\n— Yes`, 'the whole card is written back')
})

test('a CRLF card ending in a code block closes the fence again', async (t) => {
  // The closing fence was matched with the `\r` still on the line, so a card written on
  // Windows looked open even when it was closed, and the answer landed inside the block.
  const fake = await fakeDiscord()
  const handle = discord.connect({ token: 'tok' }, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const fenced = '\r\n```sh\r\ngit status\r\n```'
  const prefix = 'Run it?\r\n'
  const card = prefix + 'z'.repeat(1999 - prefix.length - fenced.length) + fenced
  assert.equal(card.length, 1999, 'the card nearly fills the message')
  await handle.edit({ key: 'dm1', kind: 'direct' }, '80', { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = fake.calls.find(call => call.method === 'PATCH' && /messages\/80$/.test(call.path))
  assert.ok(patch, 'PATCH called')
  const body = patch.params.content
  assert.ok(body.length <= 2000, `PATCH is ${body.length} units`)
  assert.ok(body.endsWith('\n— Yes'), 'the answer stays outside the code block')
  const keptCrlf = body.slice(0, -'\n— Yes'.length)
  assert.equal((keptCrlf.match(/```/g) ?? []).length % 2, 0, 'the fence is closed again')
  assert.ok(keptCrlf.includes('git status'), 'the command the card asks about stays whole')
})

test('Discord resolves non-self mentions, emits inbound quote, validates attachment URLs/magic bytes/filenames, and chunks up to 25 buttons', async (t) => {
  assert.equal(discord.quote, true)
  assert.equal(discord.imageMaxBytes, 10 * 1024 * 1024)
  assert.equal(discord.fileMaxBytes, 10 * 1024 * 1024)
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const evilFetches = []
  const fake = await fakeDiscord()
  const baseFetch = globalThis.fetch
  const customFetch = async (url, init) => {
    const href = String(url)
    if (href.includes('evil.example')) {
      evilFetches.push(href)
      return new Response(PNG, { status: 200 })
    }
    if (href === 'https://cdn.discordapp.com/attachments/ok.png') {
      return new Response(PNG, { status: 200 })
    }
    if (href === 'https://cdn.discordapp.com/attachments/bad.svg') {
      return new Response('<svg></svg>', { status: 200 })
    }
    return baseFetch(url, init)
  }
  const messages = []
  const handle = discord.connect({ token: 'tok' }, { ...env(fake), fetch: customFetch }, {
    onMessage: msg => messages.push(msg),
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(p => p.op === 2))

  fake.push(ws, {
    op: 0, t: 'MESSAGE_CREATE', s: 2,
    d: {
      id: '30',
      channel_id: 'g1',
      guild_id: 'w1',
      content: '<@81> ask <@u2> and <@!u3>',
      author: { id: 'u1', username: 'Fei' },
      mentions: [
        { id: '81', username: 'fakebot' },
        { id: 'u2', username: 'Alice' },
        { id: 'u3', username: 'Bob' },
      ],
      referenced_message: { id: '29', content: 'original question' },
      attachments: [
        { url: 'https://evil.example/steal.png', filename: 'evil.png', content_type: 'image/png' },
        { url: 'https://cdn.discordapp.com/attachments/ok.png', filename: 'ok.jpg', content_type: 'image/jpeg' },
        { url: 'https://cdn.discordapp.com/attachments/bad.svg', filename: '../../bad\r\n.svg', content_type: 'image/svg+xml' },
      ],
    },
  })
  // Reference-only reply (referenced_message absent) still passes ids for host sent-store lookup.
  fake.push(ws, {
    op: 0, t: 'MESSAGE_CREATE', s: 3,
    d: {
      id: '31',
      channel_id: 'dm1',
      content: 'follow up',
      author: { id: 'u1', username: 'Fei' },
      message_reference: { message_id: '900' },
    },
  })

  // Guild reply directly to the bot with @OFF (empty mentions) still delivers as addressed with quote.
  fake.push(ws, {
    op: 0, t: 'MESSAGE_CREATE', s: 4,
    d: {
      id: '32',
      channel_id: 'g1',
      guild_id: 'w1',
      content: 'quiet reply to bot',
      author: { id: 'u1', username: 'Fei' },
      mentions: [],
      referenced_message: { id: '28', author: { id: '81', username: 'fakebot' }, content: 'bot answer' },
    },
  })

  await until(() => messages.length === 3)
  const gm = messages.find(m => m.messageId === '30')
  const dm = messages.find(m => m.messageId === '31')
  const silentReply = messages.find(m => m.messageId === '32')
  assert.ok(gm && dm && silentReply)
  assert.equal(silentReply.text, 'quiet reply to bot')
  assert.equal(silentReply.mentioned, true, 'replying directly to the bot in a guild counts as addressed')
  assert.deepEqual(silentReply.quote, { ids: ['28'], text: 'bot answer' })
  assert.equal(evilFetches.length, 0, 'untrusted attachment URL is never fetched')
  assert.equal(gm.text, 'ask @Alice and @Bob', 'non-self mentions resolve to @username')
  assert.deepEqual(gm.quote, { ids: ['29'], text: 'original question' })
  assert.equal(gm.images.length, 1)
  assert.equal(gm.images[0].mediaType, 'image/png', 'MIME type sniffed from magic bytes')
  assert.equal(gm.files.length, 1, 'unsupported image format downgrades to files[]')
  assert.equal(gm.files[0].name, 'bad.svg', 'filename is sanitized')
  assert.deepEqual(dm.quote, { ids: ['900'], text: '' })

  // 28 buttons -> capped at 25 across 5 ActionRows (5 per row) with non-empty label fallback.
  const buttons = Array.from({ length: 28 }, (_, i) => ({ data: `b${i}`, label: i === 0 ? '  ' : `Btn ${i}` }))
  const sent = await handle.send({ key: 'dm1', kind: 'direct' }, { text: 'pick one', buttons })
  assert.deepEqual(sent.parts, [{ ids: ['900'], text: 'pick one' }])
  const post = fake.calls.find(c => c.method === 'POST' && /messages$/.test(c.path))
  assert.equal(post.params.components.length, 5, '25 buttons split across 5 ActionRows')
  assert.ok(post.params.components.every(row => row.type === 1 && row.components.length === 5))
  assert.equal(post.params.components[0].components[0].label, 'Option 1')
})

test('Discord sendFile uploads multipart with sanitized filename and enforces 10 MiB cap, and typing is throttled per channel', async (t) => {
  const received = []
  const wss = await fakeWsServer({ onSocket() {} })
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      received.push({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString('latin1') })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url.endsWith('/gateway/bot')) { res.end(JSON.stringify({ url: wss.url })); return }
      res.end(JSON.stringify({ id: 'file-msg-1' }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}/api/v10`
  const handle = discord.connect({ token: 'tok' }, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api, gateway: wss.url },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); wss.close(); server.closeAllConnections?.(); server.close() })

  const sent = await handle.sendFile({ key: 'ch1', kind: 'group' }, {
    name: '../summary\r\n.txt',
    data: Buffer.from('hello discord'),
    mediaType: 'text/plain',
  })
  assert.equal(sent.messageId, 'file-msg-1')
  const upload = received.find(r => r.path === '/api/v10/channels/ch1/messages')
  assert.ok(upload.body.includes('filename="summary.txt"'))
  await assert.rejects(() => handle.sendFile({ key: 'ch1', kind: 'group' }, { name: 'empty.txt', data: Buffer.alloc(0) }), err => err.permanent === true)
  await assert.rejects(() => handle.sendFile({ key: 'ch1', kind: 'group' }, { name: 'big.bin', data: Buffer.alloc(discord.fileMaxBytes + 1) }), err => err.permanent === true)

  // Typing throttled within ~8s per channel, independent across channels.
  await handle.typing({ key: 'ch1', kind: 'group' })
  await handle.typing({ key: 'ch1', kind: 'group' })
  await handle.typing({ key: 'ch2', kind: 'group' })
  assert.equal(received.filter(r => r.path === '/api/v10/channels/ch1/typing').length, 1, 'second typing call on ch1 within 8s is throttled')
  assert.equal(received.filter(r => r.path === '/api/v10/channels/ch2/typing').length, 1, 'separate channel ch2 is not throttled by ch1')
})

test('Discord marks pre-headers TCP reset on send as unknown: true while keeping ECONNREFUSED retryable', async (t) => {
  const fake = await fakeDiscord()
  const resetServer = createServer((req) => {
    req.resume()
    req.on('end', () => req.socket.destroy())
  })
  await new Promise(resolve => resetServer.listen(0, '127.0.0.1', resolve))
  const resetUrl = `http://127.0.0.1:${resetServer.address().port}/reset`
  t.after(() => { resetServer.close(); fake.close() })

  const base = env(fake)
  let mode = 'reset'
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/channels/ch1/messages')) {
      if (mode === 'reset') return globalThis.fetch(resetUrl, init)
      if (mode === 'refused') {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }),
        })
      }
    }
    return base.fetch(url, init)
  }
  const handle = discord.connect({ token: 'tok' }, { ...base, fetch: fetchImpl }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => fake.sockets.length === 1)

  await assert.rejects(
    () => handle.send({ key: 'ch1', kind: 'group' }, { text: 'hello' }),
    error => error.unknown === true && error.cause !== undefined,
  )
  mode = 'refused'
  await assert.rejects(
    () => handle.send({ key: 'ch1', kind: 'group' }, { text: 'hello' }),
    error => error.unknown !== true && error.permanent !== true,
  )
})

test('Discord send() and edit() enforce stop() at entry and between multi-chunk posts', async (t) => {
  const fake = await fakeDiscord()
  t.after(() => fake.close())
  const base = env(fake)
  let postCalls = 0
  let patchCalls = 0
  let handle
  handle = discord.connect({ token: 'tok' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).includes('/channels/ch1/messages')) {
        if (init?.method === 'PATCH') {
          patchCalls += 1
        } else {
          postCalls += 1
          if (postCalls === 1) {
            handle.stop()
            return new Response(JSON.stringify({ id: 'm-chunk-1' }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
        }
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  await until(() => fake.sockets.length === 1)

  const longMessage = { text: `${'a'.repeat(1800)}\n${'b'.repeat(600)}` }
  await assert.rejects(
    () => handle.send({ key: 'ch1', kind: 'group' }, longMessage),
    err => err.stopped !== true && err.unknown !== true && Array.isArray(err.parts) && err.parts.length === 1,
  )
  assert.equal(postCalls, 1, 'stopped Discord adapter must not post chunk 1')

  // Subsequent calls after stop() reject with stopped: true without touching Discord REST.
  await assert.rejects(() => handle.send({ key: 'ch1', kind: 'group' }, { text: 'after stop' }), err => err.stopped === true)
  await assert.rejects(() => handle.edit({ key: 'ch1', kind: 'group' }, 'm-chunk-1', { text: 'after stop' }), err => err.stopped === true)
  assert.equal(postCalls, 1)
  assert.equal(patchCalls, 0)

  // Cleanly closed HTTP 200 with invalid JSON or missing message id on delivery must mark unknown: true without advancing count.
  const badHandle = discord.connect({ token: 'tok' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/channels/ch1/messages')) {
        return new Response('{"id":"1', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => badHandle.stop())
  await assert.rejects(() => badHandle.send({ key: 'ch1', kind: 'group' }, { text: 'bad json' }), err => err.unknown === true)
  await assert.rejects(() => badHandle.sendFile({ key: 'ch1', kind: 'group' }, { name: 'a.txt', data: Buffer.from('x') }), err => err.unknown === true)

  // An in-flight sendFile upload is not aborted mid-POST by stop(), avoiding duplicate attachment replays on restart.
  let releaseUpload
  const uploadInFlight = new Promise(resolve => { releaseUpload = resolve })
  let uploadEntered
  const uploadStarted = new Promise(resolve => { uploadEntered = resolve })
  let uploadAborted = false
  const inFlightHandle = discord.connect({ token: 'tok' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/channels/ch1/messages')) {
        uploadEntered()
        init?.signal?.addEventListener('abort', () => { uploadAborted = true }, { once: true })
        await uploadInFlight
        return new Response(JSON.stringify({ id: 'm-upload-ok' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  const uploading = inFlightHandle.sendFile({ key: 'ch1', kind: 'group' }, { name: 'doc.txt', data: Buffer.from('hello') })
  await uploadStarted
  inFlightHandle.stop()
  releaseUpload()
  const uploaded = await uploading
  assert.equal(uploadAborted, false, 'stop() must not abort an in-flight Discord attachment POST')
  assert.equal(uploaded.messageId, 'm-upload-ok')
})
