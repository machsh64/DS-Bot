import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import slack, { mentionsWake, parseHistoryLimit, parseHistoryMessageLimit, parseWakeNames } from '../src/host/im/platforms/slack.js'
import { fakeContext } from './fake-ctx.js'
import { fakeWsServer, rawWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

clearProxyEnv()

// A fake Slack: the Web API answers from `replies`, apps.connections.open hands
// back the fake Socket Mode URL; envelopes pushed by the test must be ACKed.
async function fakeSlack() {
  const calls = []
  const replies = {}
  const packets = []
  const acks = []
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const url = new URL(req.url, 'http://fixture')
      const method = url.pathname.slice(1)
      // Slack's read methods (conversations.info, conversations.history) take
      // their arguments as query parameters; write methods send a JSON body.
      let params = {}
      if (body !== '') {
        try { params = JSON.parse(body) } catch { params = Object.fromEntries(new URLSearchParams(body)) }
      } else if ([...url.searchParams.keys()].length > 0) {
        params = Object.fromEntries(url.searchParams)
      }
      calls.push({ method, params, auth: req.headers.authorization })
      let answer = replies[method]
      if (answer === undefined && method === 'auth.test') answer = { result: { ok: true, user_id: 'U81', user: 'fakebot' } }
      if (answer === undefined && method === 'apps.connections.open') answer = { result: { ok: true, url: wss.url } }
      if (typeof answer === 'function') answer = answer(params)
      if (answer === undefined) answer = { result: { ok: true, ts: '1700.1' } }
      // A `raw` answer plays an edge proxy or an outage: any status, any body,
      // HTML or empty instead of the JSON Slack's API itself would return.
      if (answer.raw !== undefined) {
        res.writeHead(answer.status ?? 200, { 'content-type': 'text/html', ...answer.headers })
        res.end(answer.raw)
        return
      }
      if (answer.error) {
        res.writeHead(200, { 'content-type': 'application/json', ...answer.headers })
        res.end(JSON.stringify({ ok: false, error: answer.error }))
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
        if (packet.envelope_id !== undefined) acks.push(packet.envelope_id)
      })
      ws.send(JSON.stringify({ type: 'hello' }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    wsUrl: wss.url,
    calls, replies, packets, acks,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const env = (fake, runtime = {}) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: (...args) => console.error('[im-slack]', ...args) },
})
// Most tests exercise the wake-name channel, so the names are explicit here.
// Missing and empty wake names (wake names off) have their own tests below.
const FIELDS = { appToken: 'xapp-a', botToken: 'xoxb-b', wakeNames: 'renpc, renpc-Cheif' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

const envelope = (payload) => ({ envelope_id: `e${Math.random()}`, type: 'events_api', payload: { type: 'event_callback', event: payload } })

test('check validates the bot token with auth.test', async () => {
  const fake = await fakeSlack()
  const { account } = await slack.check(FIELDS, env(fake))
  assert.deepEqual(account, { id: 'U81', name: '@fakebot' })
  assert.ok(fake.calls.some(call => call.method === 'auth.test' && call.auth === 'Bearer xoxb-b'))
  await fake.close()
})

test('a message in an im channel is direct, app_mention is group, every envelope is ACKed', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.calls.some(call => call.method === 'apps.connections.open' && call.auth === 'Bearer xapp-a'))
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'hello', ts: '1.0' }))
  fake.push(ws, envelope({ type: 'app_mention', channel: 'C1', user: 'U3', text: '<@U81> ping', ts: '2.0' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U3', text: 'noise', ts: '3.0' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'bot echo', bot_id: 'B1', ts: '4.0' }))
  await until(() => messages.length === 2)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[1].chat.kind, 'group')
  assert.equal(messages[1].mentioned, true)
  assert.equal(messages[1].text, 'ping')
  await until(() => fake.acks.length === 4)
})

test('stop and card commands pass through direct messages and mentioned group messages alike', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => messages.push(msg), onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const commands = ['/stop', '!card V3\n1: first  line\nsecond\tline', '/card V3 1,3']
  for (const text of commands) {
    fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text }))
    fake.push(ws, envelope({ type: 'app_mention', channel: 'C1', user: 'U2', text: `<@U81> ${text}` }))
  }
  await until(() => messages.length === commands.length * 2)
  const directs = messages.filter(msg => msg.chat.kind === 'direct')
  const groups = messages.filter(msg => msg.chat.kind === 'group')
  assert.deepEqual(directs.map(msg => msg.text), commands)
  assert.deepEqual(groups.map(msg => msg.text), commands)
  assert.ok(directs.every(msg => msg.mentioned === false))
  assert.ok(groups.every(msg => msg.mentioned === true))
})

test('a block_actions envelope reports the action', async (t) => {
  const fake = await fakeSlack()
  const actions = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action) }, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.sockets.length === 1)
  fake.push(ws, {
    envelope_id: 'ev1', type: 'interactive',
    payload: { type: 'block_actions', channel: { id: 'D1' }, user: { id: 'U2', name: 'Fei' }, actions: [{ action_id: 'b0', value: 'q:q1:0' }], message: { ts: '9.9' } },
  })
  await until(() => actions.length === 1)
  assert.equal(actions[0].data, 'q:q1:0')
  assert.equal(actions[0].messageId, '9.9')
})

test('send posts blocks with buttons, edit calls chat.update', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const { messageId } = await handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello', buttons: [{ data: 'q:q1:0', label: 'yes' }, { data: 'q:q1:1', label: 'no' }] })
  const post = fake.calls.find(call => call.method === 'chat.postMessage')
  assert.ok(post, 'chat.postMessage called')
  assert.equal(post.params.channel, 'D1')
  const buttons = post.params.blocks.at(-1).elements
  assert.equal(buttons.length, 2)
  assert.equal(buttons[0].value, 'q:q1:0')
  assert.equal(messageId, '1700.1')
  await handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done', buttons: [] })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update, 'chat.update called')
  assert.equal(update.params.ts, '9.9')
})

test('a disconnect frame and a dropped socket both reconnect', async (t) => {
  const fake = await fakeSlack()
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { type: 'disconnect', reason: 'refresh_requested' })
  await until(() => fake.sockets.length === 2)
  assert.ok(statuses.some(status => status.state === 'ready'))
})

test('a half-open socket that stops sending frames is terminated and reconnected', async (t) => {
  const fake = await fakeSlack()
  const statuses = []
  const fastEnv = { ...env(fake), config: { api: fake.api, socketIdleTimeoutMs: 80, socketHealthIntervalMs: 20 } }
  const handle = slack.connect(FIELDS, fastEnv, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  assert.equal(fake.sockets.length, 1)
  // The server never closes the TCP connection and sends no frame at all after hello.
  const replacement = await until(() => fake.sockets[1])
  assert.ok(replacement, 'the silent (half-open) socket was replaced by a new connection')
  const readyAt = statuses.findIndex(status => status.state === 'ready')
  const afterReady = statuses.slice(readyAt + 1)
  assert.ok(afterReady.some(status => status.state === 'retrying' && status.error === undefined), 'status moved back to the retrying state while reconnecting')
  assert.equal(statuses.some(status => status.state === 'error' && /hello timed out/.test(status.error ?? '')), false, 'the idle check is not the hello timeout')
})

test('a socket that keeps receiving frames is not treated as half-open', async (t) => {
  const fake = await fakeSlack()
  const statuses = []
  const fastEnv = { ...env(fake), config: { api: fake.api, socketIdleTimeoutMs: 80, socketHealthIntervalMs: 20 } }
  const handle = slack.connect(FIELDS, fastEnv, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  const readyAt = statuses.findIndex(status => status.state === 'ready')
  // Keep sending frames across more than the idle threshold.
  for (let index = 0; index < 8; index += 1) {
    fake.push(ws, { type: 'events_api', payload: { type: 'noop' } })
    await new Promise(done => setTimeout(done, 25))
  }
  assert.equal(fake.sockets.length, 1, 'frames kept the original socket alive')
  assert.deepEqual(statuses.slice(readyAt + 1), [], 'no reconnect or status change happened while frames kept arriving')
})

test('a triggered message gets an hourglass reaction and loses it after the reply is sent', async (t) => {
  const fake = await fakeSlack()
  fake.replies['conversations.info'] = { result: { ok: true, channel: { name: 'crew' } } }
  fake.replies['files.getUploadURLExternal'] = { result: { ok: true, file_id: 'F30', upload_url: `${fake.api}/upload` } }
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])

  fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: 'C30', user: 'U2', text: '<@U81> status?', ts: '300.1' }))
  await until(() => messages.length === 1)
  await until(() => fake.calls.some(call => call.method === 'reactions.add'))
  const added = fake.calls.find(call => call.method === 'reactions.add')
  assert.deepEqual(added.params, { channel: 'C30', timestamp: '300.1', name: 'hourglass_flowing_sand' })
  assert.equal(fake.calls.some(call => call.method === 'reactions.remove'), false, 'the hourglass stays while the Bot works')

  await handle.send(messages[0].chat, { text: 'working on it' })
  await until(() => fake.calls.some(call => call.method === 'reactions.remove'))
  const removed = fake.calls.filter(call => call.method === 'reactions.remove').at(-1)
  assert.deepEqual(removed.params, { channel: 'C30', timestamp: '300.1', name: 'hourglass_flowing_sand' })

  // The image path removes its own pending hourglass too.
  fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: 'C30', user: 'U2', text: '<@U81> draw this', ts: '300.3' }))
  await until(() => messages.length === 2)
  await until(() => fake.calls.filter(call => call.method === 'reactions.add').length === 2)
  assert.deepEqual(fake.calls.filter(call => call.method === 'reactions.add').at(-1).params, { channel: 'C30', timestamp: '300.3', name: 'hourglass_flowing_sand' })
  await handle.sendImage(messages[1].chat, { data: Buffer.from('png'), mediaType: 'image/png', name: 'a.png' })
  await until(() => fake.calls.filter(call => call.method === 'reactions.remove').length === 2)
  assert.deepEqual(fake.calls.filter(call => call.method === 'reactions.remove').at(-1).params, { channel: 'C30', timestamp: '300.3', name: 'hourglass_flowing_sand' })

  // A message that does not trigger gets no reaction.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C30', user: 'U2', text: 'just chatter', ts: '300.2' }))
  await new Promise(done => setTimeout(done, 150))
  assert.equal(fake.calls.filter(call => call.method === 'reactions.add').length, 2)
})

test('failing reactions.add and reactions.remove never block the message or its reply', async (t) => {
  const fake = await fakeSlack()
  fake.replies['reactions.add'] = { error: 'missing_scope' }
  const warnings = []
  const messages = []
  const logEnv = { ...env(fake), log: { warn: (...args) => warnings.push(args.map(String).join(' ')) } }
  const handle = slack.connect(FIELDS, logEnv, { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])

  // reactions.add fails: the message is still delivered and the reply is still sent.
  fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: 'C31', user: 'U2', text: '<@U81> hello', ts: '310.1' }))
  await until(() => messages.length === 1)
  await until(() => warnings.some(line => line.includes('reactions.add')))
  assert.equal(messages[0].text, 'hello')
  const first = await handle.send(messages[0].chat, { text: 'still replies' })
  assert.ok(first.messageId)
  assert.equal(fake.calls.some(call => call.method === 'chat.postMessage' && call.params.text === 'still replies'), true)
  assert.equal(fake.calls.some(call => call.method === 'reactions.remove'), false, 'no remove is attempted when the add failed')

  // reactions.remove fails: the reply is still sent and the failure is only a warning.
  delete fake.replies['reactions.add']
  fake.replies['reactions.remove'] = { error: 'missing_scope' }
  fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: 'C31', user: 'U2', text: '<@U81> second', ts: '310.2' }))
  await until(() => messages.length === 2)
  await until(() => fake.calls.filter(call => call.method === 'reactions.add').length === 2)
  const second = await handle.send(messages[1].chat, { text: 'second reply' })
  assert.ok(second.messageId)
  await until(() => warnings.some(line => line.includes('reactions.remove')))
  assert.equal(fake.calls.some(call => call.method === 'chat.postMessage' && call.params.text === 'second reply'), true)
})

test('a disconnect frame with reason link_disabled reports permanent error and never reconnects', async (t) => {
  const fake = await fakeSlack()
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { type: 'disconnect', reason: 'link_disabled' })
  await until(() => statuses.some(status => status.state === 'error' && /link is disabled/i.test(status.error ?? '')))
  await new Promise(done => setTimeout(done, 450))
  assert.equal(fake.sockets.length, 1, 'link_disabled must not trigger automatic reconnect')
})

test('bold Markdown reaches Slack as bold, not as italic', async (t) => {
  // Slack writes bold as *text* and italic as _text_. The converter used to turn
  // **bold** into *bold* and then read that same *bold* as an italic phrase, so bold
  // text arrived italicised whenever it started a line or followed a space.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await handle.send({ key: 'D1', kind: 'direct' }, { text: 'this is **important** and *emphatic* here' })
  const post = fake.calls.find(call => call.method === 'chat.postMessage')
  const rendered = post.params.blocks.map(block => block.text?.text ?? '').join('\n')
  assert.equal(rendered, 'this is *important* and _emphatic_ here')
  // A bold run that opens the message is the case the old order got wrong.
  fake.calls.length = 0
  await handle.send({ key: 'D1', kind: 'direct' }, { text: '**Start** of the line' })
  const first = fake.calls.find(call => call.method === 'chat.postMessage')
  assert.equal(first.params.blocks[0].text.text, '*Start* of the line')
})


test('a long message keeps every section block under Slack\'s 3000-character limit', async (t) => {
  // Slack rejects the whole message with invalid_blocks when a section's text runs past
  // 3000 characters, so a single 3500-character reply never reached the channel at all.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = Array.from({ length: 70 }, (_, index) => `line ${index} ${'x'.repeat(40)}`).join('\n')
  assert.ok(text.length > 3000 && text.length < 4000, `fixture is ${text.length} characters`)
  await handle.send({ key: 'D1', kind: 'direct' }, { text, buttons: [{ data: 'q:q1:0', label: 'yes' }] })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  assert.ok(posts.length > 0, 'chat.postMessage called')
  for (const post of posts) {
    const sections = post.params.blocks.filter(block => block.type === 'section')
    for (const section of sections) {
      assert.ok(section.text.text.length <= 3000, `section text is ${section.text.text.length} characters`)
    }
    const joined = sections.map(section => section.text.text).join('\n')
    assert.ok(joined.includes('line 0 '), 'the first line still arrives')
    assert.ok(joined.includes('line 69 '), 'the last line still arrives')
  }
  assert.equal(posts.at(-1).params.blocks.at(-1).type, 'actions')
})

test('an edit rebuilds only the chunk it is updating', async (t) => {
  // `send` spreads a long card over several messages and answers with the last one. An
  // edit that rebuilt the whole card put every earlier section back into that message.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = Array.from({ length: 160 }, (_, index) => `line ${index} ${'y'.repeat(40)}`).join('\n')
  assert.ok(text.length > 4000, `fixture is ${text.length} characters`)
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.1', { text })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  const joined = update.params.blocks.filter(block => block.type === 'section').map(block => block.text.text).join('\n')
  assert.ok(joined.includes('line 159 '), 'the tail of the message is what the edit shows')
  assert.ok(!joined.includes('line 0 '), 'the earlier chunks keep their own messages')
})

test('a fenced block that spans sections is closed and reopened', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const code = Array.from({ length: 200 }, (_, index) => `  return value${index};`).join('\n')
  const text = `before\n\`\`\`js\n${code}\n\`\`\`\nafter`
  assert.ok(text.length > 3000, `fixture is ${text.length} characters`)
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  const sections = posts.flatMap(post => post.params.blocks.filter(block => block.type === 'section'))
  assert.ok(sections.length > 1, 'the block spans several sections')
  for (const section of sections) {
    const body = section.text.text
    assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
    const fences = body.split('\n').filter(line => line.trimStart().startsWith('```')).length
    assert.equal(fences % 2, 0, 'every section closes the fence it opens')
  }
  const bodies = sections.map(section => section.text.text)
  assert.ok(bodies[0].startsWith('before'), 'the section before the block keeps its text')
  assert.ok(bodies[0].includes('```\n  return value0;'), 'Slack language tag is stripped from opening fence')
  assert.ok(bodies.slice(1).some(body => body.startsWith('```\n')), 'a continued section reopens the fence')
  assert.ok(bodies.at(-1).includes('after'), 'the section after the block keeps its text')
})

test('a cut at the limit does not split an emoji', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  // One ASCII character shifts every pair, so the limit itself lands inside an emoji.
  const text = `a${'\u{1F600}'.repeat(1600)}`
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  const sections = posts.flatMap(post => post.params.blocks.filter(block => block.type === 'section'))
  for (const section of sections) {
    const body = section.text.text
    assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
    assert.ok(!/[\uD800-\uDBFF]$/.test(body), 'a section must not end on a lone high surrogate')
    assert.ok(!/^[\uDC00-\uDFFF]/.test(body), 'a section must not start on a lone low surrogate')
  }
})

test('an answered card keeps its body when the answer pushes it past the limit', async (t) => {
  // Settling a card edits with the card plus `\n— <answer>`. Cutting that combined text
  // again moves the boundaries: a card that nearly filled the message came back as the
  // answer alone, so the card the user answered disappeared from the chat.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const card = `Which branch?\n${'z'.repeat(3985)}`
  assert.equal(card.length, 3999, 'the card nearly fills the limit')
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.1', { text: `${card}\n— Yes`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  const joined = update.params.blocks.filter(block => block.type === 'section').map(block => block.text.text).join('\n')
  assert.ok(joined.includes('Which branch?'), 'the card keeps its body')
  assert.ok(joined.endsWith('— Yes'), 'the answer still shows')
})

test('a fence that ends before the cut the split settles on is not closed', async (t) => {
  // Moving the cut back to make room for the reopened fence can land before the line that
  // opened it. The markers were read at the first cut, so that section got a closing
  // marker with nothing open and the next one a reopened block that was never entered.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = `${'x'.repeat(2989)}\n\`\`\`js\n${'z'.repeat(40)}\n\`\`\`\n` + 'tail\n'.repeat(900)
  assert.ok(text.length > 3000, `fixture is ${text.length} characters`)
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  const sections = posts.flatMap(post => post.params.blocks.filter(block => block.type === 'section'))
  for (const section of sections) {
    const body = section.text.text
    assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
    const fences = body.split('\n').filter(line => line.trimStart().startsWith('```')).length
    assert.equal(fences % 2, 0, 'every section leaves the fence the way it found it')
  }
})

test('a fence line longer than a section still splits', async (t) => {
  // Reopening a fence costs a marker line out of the section's budget. A fence whose info
  // string is itself longer than the budget left no room, and prefixing it back grew the
  // pending text on every pass, so `sectionsOf` never finished.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = `\`\`\`${'i'.repeat(2500)}\nbody line\n`.repeat(3)
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  assert.ok(posts.length > 0, 'the reply still goes out')
  for (const post of posts) {
    for (const section of post.params.blocks.filter(block => block.type === 'section')) {
      assert.ok(section.text.text.length <= 3000, `section text is ${section.text.text.length} characters`)
    }
  }
})

test('an answered card keeps a fenced block, and the answer, out of each other', async (t) => {
  // Trimming the settled card to the 4,000-character message limit before rendering cut
  // the closing fence off a card that nearly filled it. `toMrkdwn` only keeps code verbatim
  // between matched fences, so the code was reformatted as prose (`**FLAGS**` became
  // `*FLAGS*`) and the answer was swallowed into the block that never closed.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const code = '```\nflag = "**FLAGS**"\n```'
  const card = `${'z'.repeat(3997 - code.length - 1)}\n${code}`
  assert.equal(card.length, 3997, 'the card leaves no room for the answer')
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.1', { text: `${card}\n— yes!!`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  const sections = update.params.blocks.filter(block => block.type === 'section').map(block => block.text.text)
  for (const body of sections) assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
  const joined = sections.join('\n')
  assert.ok(joined.includes('flag = "**FLAGS**"'), 'the code block keeps its text verbatim')
  assert.ok(joined.endsWith('— yes!!'), 'the answer still shows')
  const answering = sections.filter(body => body.includes('— yes!!'))
  assert.equal(answering.length, 1, 'the answer lands in exactly one section')
  const fences = answering[0].split('\n').filter(line => line.trimStart().startsWith('```')).length
  assert.equal(fences % 2, 0, 'the answer is not inside a fence that never closes')
})

test('a settled card\'s fallback text names the question and the answer', async (t) => {
  // Slack shows the top-level `text` to screen readers and in notifications instead of the
  // blocks. Trimming the combined card plus answer to the 4,000-character field left the
  // answer alone — `— yes!!` — so the fallback named neither the question nor the card it
  // settled. The summary has to keep the head of the card and append the answer.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const card = `Deploy the release branch?\n${'z'.repeat(3970)}`
  assert.equal(card.length, 3997, 'the card leaves no room for the answer')
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.2', { text: `${card}\n— yes!!`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  assert.ok(update.params.text.startsWith('Deploy the release branch?'), 'the fallback keeps the question')
  assert.ok(update.params.text.endsWith('— yes!!'), 'the fallback ends with the answer')
})

test('a card sent as two messages keeps the answer in its fallback text', async (t) => {
  // `sentLength` counts the whole card, but an edit only rewrites the last message, so the
  // offset is longer than the chunk it is applied to. Comparing the two made the answer
  // look empty and the top-level `text` came out without it.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  // Two messages: 3,990 characters, then 3,996 more. The edit rewrites the second message
  // and appends the answer, which pushes it past the 4,000-character field.
  const card = `${'w'.repeat(3990)}\n${'v'.repeat(3996)}`
  assert.equal(card.length, 7987, `fixture is ${card.length} characters`)
  await handle.send({ key: 'D1', kind: 'direct' }, { text: card, buttons: [{ data: 'q:q1:0', label: 'yes' }] })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  assert.equal(posts.length, 2, `the card was sent as ${posts.length} messages`)
  const sent = posts.at(-1).params.blocks.filter(block => block.type === 'section').map(block => block.text.text).join('')
  assert.ok(sent.length > 3990, `the last message is ${sent.length} characters`)
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.3', { text: `${card}\n— yes!!`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  assert.ok(update.params.text.startsWith('v'.repeat(40)), 'the fallback keeps the head of the message it rewrites')
  assert.ok(update.params.text.endsWith('— yes!!'), 'the fallback ends with the answer')
})

test('blank edges the split strips do not shift the answer in the fallback text', async (t) => {
  // `chunkMarkdown` drops the blank first lines, so the chunk is shorter than the card and
  // an offset measured on the card lands inside the answer. That cut `— yes!!` down to its
  // last few characters in the field screen readers read.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const opening = '\n\n\n\nDeploy the release branch?\n'
  const card = `${opening}${'z'.repeat(3999 - opening.length)}`
  assert.equal(card.length, 3999, `fixture is ${card.length} characters`)
  await handle.edit({ key: 'D1', kind: 'direct' }, '1700.4', { text: `${card}\n— yes!!`, sentLength: card.length })
  const update = fake.calls.find(call => call.method === 'chat.update')
  assert.ok(update !== undefined, 'chat.update called')
  assert.ok(update.params.text.length <= 4000, `text is ${update.params.text.length} characters`)
  assert.ok(update.params.text.startsWith('Deploy the release branch?'), 'the fallback keeps the question')
  assert.ok(update.params.text.endsWith('— yes!!'), 'the fallback ends with the answer')
})

test('a one-line fenced snippet does not turn the text after it into code', async (t) => {
  // A backtick fence's info string may not contain a backtick, so ```npm test``` is
  // literal text, not an opening marker. Counting it as one made the split close the
  // section with a fence line of its own, and Slack rendered the rest of it as code.
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const text = `Deploy notes\n\`\`\`npm test\`\`\`\n${'p'.repeat(3100)}`
  await handle.send({ key: 'D1', kind: 'direct' }, { text })
  const posts = fake.calls.filter(call => call.method === 'chat.postMessage')
  const sections = posts.flatMap(post => post.params.blocks.filter(block => block.type === 'section'))
  assert.ok(sections.length > 1, 'the answer spans several sections')
  for (const section of sections) {
    const body = section.text.text
    assert.ok(body.length <= 3000, `section text is ${body.length} characters`)
    assert.ok(!body.split('\n').some(line => line.trim() === '```'), 'no section carries a fence line the text never opened')
  }
})

// -------------------------------------------------------- transient failures
// An outage at Slack or an edge proxy used to kill the connection for good:
// `apps.connections.open` failures were read from the error string alone, so a
// bare `HTTP 502` was marked permanent, no reconnect was ever scheduled, and the
// send queue dropped its retries the same way. These tests pin the contract:
// transient HTTP statuses and Slack's transient error codes retry and recover,
// while genuine verdicts like invalid_auth stay permanent.

// apps.connections.open answers `failure` once, then hands out the socket URL.
const flakyOpen = (fake, failure) => {
  let opened = 0
  fake.replies['apps.connections.open'] = () => {
    opened += 1
    if (opened === 1) return failure
    return { result: { ok: true, url: fake.wsUrl } }
  }
  return () => opened
}

test('a 502 HTML page from apps.connections.open is retried and the socket recovers', async (t) => {
  const fake = await fakeSlack()
  const opened = flakyOpen(fake, { status: 502, raw: '<html><body>Bad Gateway</body></html>' })
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws !== undefined, 'the socket connects after the transient 502')
  await until(() => opened() >= 2)
  assert.ok(opened() >= 2, 'apps.connections.open was retried')
  await until(() => statuses.some(status => status.state === 'ready'))
  assert.ok(statuses.some(status => status.state === 'error'), 'the outage was reported while it lasted')
})

test('a 429 with Retry-After from apps.connections.open is retried and recovers', async (t) => {
  const fake = await fakeSlack()
  const opened = flakyOpen(fake, { status: 429, raw: '{"ok":false,"error":"ratelimited"}', headers: { 'retry-after': '1', 'content-type': 'application/json' } })
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws !== undefined, 'the socket connects after the rate limit')
  assert.ok(opened() >= 2, 'apps.connections.open was retried')
  await until(() => statuses.some(status => status.state === 'ready'))
})

test('transient Slack error codes from apps.connections.open are retried and recover', async () => {
  for (const code of ['ratelimited', 'service_unavailable', 'request_timeout', 'fatal_error', 'internal_error']) {
    const fake = await fakeSlack()
    const opened = flakyOpen(fake, { error: code })
    const statuses = []
    const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
    try {
      const ws = await until(() => fake.sockets[0])
      assert.ok(ws !== undefined, `the socket connects after ${code}`)
      assert.ok(opened() >= 2, `apps.connections.open was retried after ${code}`)
      await until(() => statuses.some(status => status.state === 'ready'))
    } finally {
      handle.stop()
      await fake.close()
    }
  }
})

test('invalid_auth from apps.connections.open stays permanent and never reconnects', async (t) => {
  const fake = await fakeSlack()
  let opened = 0
  fake.replies['apps.connections.open'] = () => { opened += 1; return { error: 'invalid_auth' } }
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'error'))
  // A wrongly retryable verdict would fire the first backoff after 250 ms.
  await new Promise(done => setTimeout(done, 600))
  assert.equal(opened, 1, 'apps.connections.open is not retried for a permanent failure')
  assert.equal(fake.sockets.length, 0, 'no socket is opened')
})

test('a WebSocket constructor that throws once is retried like any transient failure', async (t) => {
  const fake = await fakeSlack()
  let constructions = 0
  class FlakySocket extends globalThis.WebSocket {
    constructor(url) {
      constructions += 1
      if (constructions === 1) throw new Error('fixture: constructor refused')
      super(url)
    }
  }
  const environment = { ...env(fake), WebSocket: FlakySocket }
  const statuses = []
  const handle = slack.connect(FIELDS, environment, { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws !== undefined, 'the socket connects once the constructor stops throwing')
  assert.ok(constructions >= 2, 'the constructor was retried')
  assert.ok(statuses.some(status => status.state === 'error' && /could not open a socket/.test(status.error ?? '')), 'the throw was reported')
  await until(() => statuses.some(status => status.state === 'ready'))
})

// Runs `act` against one faked API failure and hands back the error it throws.
const captureFailure = async (fake, method, answer, act) => {
  fake.replies[method] = answer
  try {
    await act()
    return undefined
  } catch (error) {
    return error
  } finally {
    delete fake.replies[method]
  }
}

test('transient send and edit failures are retryable, genuine ones stay permanent', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const send = () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' })
  const edit = () => handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done' })
  const acts = [['chat.postMessage', send], ['chat.update', edit]]
  for (const [label, answer] of [
    ['a 502 HTML page', { status: 502, raw: '<html><body>Bad Gateway</body></html>' }],
    ['a 503 empty body', { status: 503, raw: '' }],
    ['a 408 timeout', { status: 408, raw: '' }],
    ['a ratelimited error', { error: 'ratelimited' }],
    ['a service_unavailable error', { error: 'service_unavailable' }],
    ['a request_timeout error', { error: 'request_timeout' }],
    ['an internal_error', { error: 'internal_error' }],
  ]) {
    for (const [method, act] of acts) {
      const error = await captureFailure(fake, method, answer, act)
      assert.ok(error instanceof Error, `${label} on ${method} throws`)
      assert.equal(error.permanent, false, `${label} on ${method} is retryable`)
      if (answer.status === 408) {
        // failClass in im/index.js reads any 4xx status except 429 as permanent
        // on its own, so a retryable 408 must not carry one.
        assert.equal(error.status, undefined, 'a retryable 408 carries no status failClass would read as permanent')
      } else if (typeof answer.status === 'number') {
        assert.equal(error.status, answer.status, `${label} on ${method} keeps its status`)
      }
    }
  }
  for (const [label, answer] of [
    ['channel_not_found', { error: 'channel_not_found' }],
    ['invalid_auth', { error: 'invalid_auth' }],
    ['not_in_channel', { error: 'not_in_channel' }],
    ['an HTTP 404', { status: 404, raw: 'not found' }],
  ]) {
    for (const [method, act] of acts) {
      const error = await captureFailure(fake, method, answer, act)
      assert.ok(error instanceof Error, `${label} on ${method} throws`)
      assert.equal(error.permanent, true, `${label} on ${method} is permanent`)
    }
  }
})

test('a 429 keeps its Retry-After hint and stays retryable', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const error = await captureFailure(fake, 'chat.postMessage',
    { status: 429, raw: '{"ok":false,"error":"ratelimited"}', headers: { 'retry-after': '2', 'content-type': 'application/json' } },
    () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' }))
  assert.ok(error instanceof Error, 'the send throws')
  assert.equal(error.permanent, false, 'a 429 is retryable')
  assert.equal(error.retryAfter, 2, 'the Retry-After hint survives in seconds')
  assert.equal(error.status, 429, 'the status is kept')
})

test('a rate limit without a Retry-After header is still retryable', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const error = await captureFailure(fake, 'chat.update',
    { status: 429, raw: '' },
    () => handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done' }))
  assert.ok(error instanceof Error, 'the edit throws')
  assert.equal(error.permanent, false, 'a bare 429 is retryable')
  assert.equal(error.retryAfter, undefined, 'no hint without the header')
})

// -------------------------------------------------------- stalled error bodies
// A response that carries any HTTP status at all is a definite answer: Slack
// refused the request and nothing was delivered. When the error body itself
// stalls (or the stream resets) and the read aborts or times out, the verdict
// must be rebuilt from the status and headers — permanent 4xx stays permanent,
// 429 keeps its Retry-After, 503/408 stay retryable — instead of surfacing as
// a bare transport error that retries a 401 forever, or worse, being wrapped
// as `unknown` so the send queue drops an image reply Slack never accepted.

// A fake Slack whose paths answer from `respond`: `{ stall: status, headers }`
// flushes headers (and a partial body) but never finishes; `{ reset: status }`
// destroys the socket mid-body; anything else is the usual JSON body. Connects
// and uploads are answered normally so sends reach the endpoint under test.
async function stalledSlack(respond) {
  const wss = await fakeWsServer({ onSocket(ws) { ws.send(JSON.stringify({ type: 'hello' })) } })
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const method = req.url?.slice(1) ?? ''
      const instruction = respond(method)
      if (instruction?.stall !== undefined) {
        res.writeHead(instruction.stall, { 'content-type': 'application/json', ...instruction.headers })
        res.write('{"ok":false,')
        res.flushHeaders()
        return
      }
      if (instruction?.reset !== undefined) {
        res.writeHead(instruction.reset, { 'content-type': 'application/json', ...instruction.headers })
        res.write('{"ok":false,')
        res.flushHeaders()
        setImmediate(() => { try { res.socket.destroy() } catch { /* down */ } })
        return
      }
      const fallback = method === 'auth.test'
        ? { ok: true, user_id: 'U81', user: 'fakebot' }
        : method === 'apps.connections.open'
          ? { ok: true, url: wss.url }
          : { ok: true, ts: '1700.1' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(instruction?.body ?? fallback))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    wsUrl: wss.url,
    sockets: wss.sockets,
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

const TIMEOUT_ENV = (fake) => ({
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
  config: { api: fake.api, fetchTimeoutMs: 250 },
  log: { warn() {} },
})
const NOOP_HANDLERS = { onMessage() {}, onAction() {}, onStatus() {} }

// Connects an adapter over the stalled fixture, runs `act`, and stops it.
const captureStalled = async (t, fake, act) => {
  const handle = slack.connect({ appToken: 'xapp-1', botToken: 'xoxb-1' }, TIMEOUT_ENV(fake), NOOP_HANDLERS)
  t.after(() => handle.stop())
  try {
    await act(handle)
    return undefined
  } catch (error) {
    return error
  }
}

test('a non-2xx error page whose body stalls keeps its status and verdict instead of degrading to a bare transport error', async (t) => {
  for (const [label, instruction, check] of [
    ['a stalled 429 keeps its Retry-After and stays retryable', { stall: 429, headers: { 'retry-after': '3' } }, (error) => {
      assert.equal(error.permanent, false, 'a 429 is retryable')
      assert.equal(error.unknown, undefined, 'a definite refusal is never unknown')
      assert.equal(error.status, 429, 'the status survives the stalled error body')
      assert.equal(error.retryAfter, 3, 'the Retry-After hint survives the stalled error body')
      assert.equal(error.cause?.name, 'TimeoutError', 'the transport error is kept as the cause')
    }],
    ['a stalled 503 stays retryable with its status', { stall: 503 }, (error) => {
      assert.equal(error.permanent, false, 'a 503 is retryable')
      assert.equal(error.unknown, undefined, 'a definite refusal is never unknown')
      assert.equal(error.status, 503, 'the status survives the stalled error body')
    }],
    ['a stalled 403 is permanent instead of retrying forever', { stall: 403 }, (error) => {
      assert.equal(error.permanent, true, 'a definite 403 refusal is permanent even when its body never finishes')
      assert.equal(error.unknown, undefined, 'a definite refusal is never unknown')
      assert.equal(error.status, 403, 'the status survives the stalled error body')
    }],
    ['a reset 401 stream is permanent instead of retrying forever', { reset: 401 }, (error) => {
      assert.equal(error.permanent, true, 'a definite 401 refusal is permanent even when its body resets')
      assert.equal(error.status, 401, 'the status survives the reset error body')
    }],
  ]) {
    for (const [method, act] of [
      ['chat.postMessage', handle => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' })],
      ['chat.update', handle => handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done' })],
    ]) {
      const fake = await stalledSlack(() => instruction)
      t.after(() => fake.close())
      const error = await captureStalled(t, fake, act)
      assert.ok(error instanceof Error, `${label} on ${method} throws`)
      check(error)
    }
  }
})

test('a non-2xx stalled body on files.completeUploadExternal keeps its verdict instead of dropping the image as unknown', async (t) => {
  const img = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'a.png' }
  for (const [label, instruction, check] of [
    ['a stalled 503 stays retryable and never unknown', { stall: 503 }, (error) => {
      assert.equal(error.permanent, false, 'a 503 is retryable')
      assert.equal(error.unknown, undefined, 'a refused image must not be dropped as unknown')
      assert.equal(error.status, 503, 'the status survives the stalled error body')
    }],
    ['a stalled 429 keeps its Retry-After', { stall: 429, headers: { 'retry-after': '2' } }, (error) => {
      assert.equal(error.permanent, false, 'a 429 is retryable')
      assert.equal(error.unknown, undefined, 'a refused image must not be dropped as unknown')
      assert.equal(error.retryAfter, 2, 'the Retry-After hint survives the stalled error body')
    }],
    ['a stalled 400 is permanent instead of retrying a refused image', { stall: 400 }, (error) => {
      assert.equal(error.permanent, true, 'a definite 400 refusal is permanent even when its body never finishes')
      assert.equal(error.unknown, undefined, 'a refused image must not be dropped as unknown')
      assert.equal(error.status, 400, 'the status survives the stalled error body')
    }],
  ]) {
    const fake = await stalledSlack((method) => {
      if (method === 'files.getUploadURLExternal') return { body: { ok: true, file_id: 'F1', upload_url: `${fake.api}/upload` } }
      if (method === 'upload') return { body: { ok: true } }
      if (method === 'files.completeUploadExternal') return instruction
      return undefined
    })
    t.after(() => fake.close())
    // The fixture needs its own api URL before respond() can use it, so the
    // closure above reads `fake` lazily — the connect below happens after.
    const error = await captureStalled(t, fake, handle => handle.sendImage({ key: 'C1', kind: 'group' }, img))
    assert.ok(error instanceof Error, `${label} throws`)
    check(error)
  }
})

test('a stalled permanent refusal on files.completeUploadExternal keeps its verdict even when stop() races the error body', async (t) => {
  const fake = await stalledSlack((method) => {
    if (method === 'files.getUploadURLExternal') return { body: { ok: true, file_id: 'F1', upload_url: `${fake.api}/upload` } }
    if (method === 'upload') return { body: { ok: true } }
    if (method === 'files.completeUploadExternal') return { stall: 400 }
    return undefined
  })
  t.after(() => fake.close())
  let completeHeadArrived
  const completeHead = new Promise(resolve => { completeHeadArrived = resolve })
  const observingFetch = async (url, init) => {
    const response = await globalThis.fetch(url, init)
    if (String(url).endsWith('/files.completeUploadExternal')) completeHeadArrived()
    return response
  }
  const handle = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { ...TIMEOUT_ENV(fake), fetch: observingFetch },
    NOOP_HANDLERS,
  )
  t.after(() => handle.stop())
  const img = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'a.png' }
  const sending = handle.sendImage({ key: 'C1', kind: 'group' }, img)
  await completeHead
  handle.stop()
  // There is no point handing the restarted connection an image Slack already
  // refused: the permanent verdict survives the race with stop().
  await assert.rejects(sending, error => error?.permanent === true && error?.status === 400 && error?.unknown !== true && error?.stopped !== true)
})

test('stop() during a stalled transient non-2xx error body on files.completeUploadExternal stays a retryable interruption', async (t) => {
  const fake = await stalledSlack((method) => {
    if (method === 'files.getUploadURLExternal') return { body: { ok: true, file_id: 'F1', upload_url: `${fake.api}/upload` } }
    if (method === 'upload') return { body: { ok: true } }
    if (method === 'files.completeUploadExternal') return { stall: 503 }
    return undefined
  })
  t.after(() => fake.close())
  let completeHeadArrived
  const completeHead = new Promise(resolve => { completeHeadArrived = resolve })
  const observingFetch = async (url, init) => {
    const response = await globalThis.fetch(url, init)
    if (String(url).endsWith('/files.completeUploadExternal')) completeHeadArrived()
    return response
  }
  const handle = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { ...TIMEOUT_ENV(fake), fetch: observingFetch },
    NOOP_HANDLERS,
  )
  t.after(() => handle.stop())
  const img = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'a.png' }
  const sending = handle.sendImage({ key: 'C1', kind: 'group' }, img)
  await completeHead
  handle.stop()
  // A transient 503 interrupted by stop() stays retryable WITHOUT stopped/unknown:
  // the restarted connection preserves the image reply instead of dropping it.
  await assert.rejects(sending, error => /stopped before delivery/i.test(error?.message ?? '') && error?.stopped !== true && error?.permanent !== true && error?.unknown !== true)
})

test('a stalled 401 on files.getUploadURLExternal is permanent instead of retrying forever', async (t) => {
  const fake = await stalledSlack((method) => {
    if (method === 'files.getUploadURLExternal') return { stall: 401 }
    return undefined
  })
  t.after(() => fake.close())
  const img = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', name: 'a.png' }
  const error = await captureStalled(t, fake, handle => handle.sendImage({ key: 'C1', kind: 'group' }, img))
  assert.ok(error instanceof Error, 'the image send throws')
  assert.equal(error.permanent, true, 'a definite 401 refusal is permanent even when its body never finishes')
  assert.equal(error.status, 401, 'the status survives the stalled error body')
  assert.equal(error.unknown, undefined, 'a definite refusal is never unknown')
})

test('a stalled 403 error page on apps.connections.open is permanent and never reconnects', async (t) => {
  let opened = 0
  const fake = await stalledSlack((method) => {
    if (method === 'apps.connections.open') {
      opened += 1
      return { stall: 403 }
    }
    return undefined
  })
  t.after(() => fake.close())
  const statuses = []
  const handle = slack.connect({ appToken: 'xapp-1', botToken: 'xoxb-1' }, TIMEOUT_ENV(fake), { onMessage() {}, onAction() {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())
  await until(() => statuses.some(status => status.state === 'error'))
  // A bare transport error carried no verdict and reconnected forever; the
  // definite 403 is permanent even though its error page never finished, so
  // apps.connections.open is never retried and no socket is opened.
  await new Promise(done => setTimeout(done, 900))
  assert.equal(opened, 1, 'apps.connections.open is not retried for a permanent failure')
  assert.equal(fake.sockets.length, 0, 'no socket is opened')
})

test('a stalled 429 error page on apps.connections.open still recovers through its retry', async (t) => {
  let opened = 0
  const fake = await stalledSlack((method) => {
    if (method === 'apps.connections.open') {
      opened += 1
      if (opened === 1) return { stall: 429, headers: { 'retry-after': '1' } }
    }
    return undefined
  })
  t.after(() => fake.close())
  const statuses = []
  const handle = slack.connect({ appToken: 'xapp-1', botToken: 'xoxb-1' }, TIMEOUT_ENV(fake), { onMessage() {}, onAction() {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())
  const ws = await until(() => fake.sockets[0])
  assert.ok(ws !== undefined, 'the socket connects once the rate limit lifts')
  assert.ok(opened >= 2, 'apps.connections.open was retried')
  await until(() => statuses.some(status => status.state === 'ready'))
})

test('a non-2xx answer carrying a success body is a refusal, never a phantom delivery', async (t) => {
  // An edge proxy can replay a cached success page with a failing status. The
  // HTTP status is part of the verdict, so neither chat.postMessage nor
  // files.completeUploadExternal may treat it as delivered.
  for (const [method, answer] of [
    ['chat.postMessage', { raw: '{"ok":true,"ts":"1700.9"}', status: 500, headers: { 'content-type': 'application/json' } }],
    ['chat.update', { raw: '{"ok":true}', status: 502, headers: { 'content-type': 'application/json' } }],
  ]) {
    const fake = await fakeSlack()
    t.after(() => fake.close())
    const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
    t.after(() => handle.stop())
    await until(() => fake.sockets[0])
    fake.replies[method] = answer
    const act = method === 'chat.postMessage'
      ? () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' })
      : () => handle.edit({ key: 'D1', kind: 'direct' }, '9.9', { text: 'done' })
    await assert.rejects(act, error => error?.permanent === false && error?.status === answer.status)
    delete fake.replies[method]
  }
})

test('Retry-After as an HTTP-date converts to seconds, while zero, past, and garbage stay no hint', async (t) => {
  const fake = await fakeSlack()
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  const send = () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' })
  const rateLimited = headers => ({ status: 429, raw: '{"ok":false,"error":"ratelimited"}', headers: { 'retry-after': '1', ...headers, 'content-type': 'application/json' } })

  const dated = await captureFailure(fake, 'chat.postMessage',
    rateLimited({ 'retry-after': new Date(Date.now() + 10_000).toUTCString() }), send)
  assert.equal(dated.permanent, false, 'a 429 stays retryable')
  assert.ok(dated.retryAfter >= 7 && dated.retryAfter <= 11, `an HTTP-date ten seconds out converts to about ten seconds, got ${dated.retryAfter}`)

  const past = await captureFailure(fake, 'chat.postMessage',
    rateLimited({ 'retry-after': new Date(Date.now() - 10_000).toUTCString() }), send)
  assert.equal(past.retryAfter, undefined, 'a past HTTP-date is no hint')

  const zero = await captureFailure(fake, 'chat.postMessage', rateLimited({ 'retry-after': '0' }), send)
  assert.equal(zero.retryAfter, undefined, 'zero seconds is no hint')

  const garbage = await captureFailure(fake, 'chat.postMessage', rateLimited({ 'retry-after': 'soon' }), send)
  assert.equal(garbage.retryAfter, undefined, 'an unreadable value is no hint')
})

test('stop() aborts stalled non-2xx chat.postMessage error bodies promptly while letting in-flight 200 deliveries finish cleanly', async (t) => {
  const stalledSockets = new Set()
  let postEntered
  const postHeadersFlushed = new Promise(resolve => { postEntered = resolve })
  let releaseOkPost
  const okPostHold = new Promise(resolve => { releaseOkPost = resolve })
  let okPostEntered
  const okPostStarted = new Promise(resolve => { okPostEntered = resolve })
  let mode = '503'
  const server = createServer((req, res) => {
    const method = req.url?.slice(1) ?? ''
    if (method === 'auth.test') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, user_id: 'U81', user: 'fakebot' }))
      return
    }
    if (method === 'apps.connections.open') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, url: wss.url }))
      return
    }
    if (method === 'chat.postMessage') {
      if (mode === '503') {
        stalledSockets.add(res.socket)
        res.writeHead(503, { 'content-type': 'application/json' })
        res.flushHeaders()
        postEntered()
        return
      }
      okPostEntered()
      void okPostHold.then(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ts: '1700.99' }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  const wss = await fakeWsServer({
    onSocket(ws) { ws.send(JSON.stringify({ type: 'hello' })) },
  })
  t.after(() => {
    releaseOkPost?.()
    for (const sock of stalledSockets) { try { sock.destroy() } catch { /* down */ } }
    wss.close()
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const handle = slack.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => wss.sockets[0])

  const sending = handle.send({ key: 'D1', kind: 'direct' }, { text: 'abort stalled 503' })
  await postHeadersFlushed
  const stoppedAt = Date.now()
  handle.stop()
  await assert.rejects(
    sending,
    error => /stopped before delivery/i.test(error?.message ?? '') && error?.stopped !== true && error?.permanent !== true && error?.unknown !== true,
  )
  assert.ok(Date.now() - stoppedAt < 1_000, 'stop() aborted the stalled 503 chat.postMessage error body immediately')

  // A send invoked after stop() rejects immediately with stopped=true without touching the wire.
  await assert.rejects(() => handle.send({ key: 'D1', kind: 'direct' }, { text: 'after stop' }), error => error?.stopped === true)

  // An in-flight chat.postMessage that has not received a non-2xx refusal is NOT aborted mid-POST by stop(),
  // avoiding duplicate posts when Slack already accepted the message.
  mode = '200'
  const handle2 = slack.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle2.stop())
  const inflight = handle2.send({ key: 'D1', kind: 'direct' }, { text: 'finish cleanly' })
  await okPostStarted
  handle2.stop()
  releaseOkPost()
  const finished = await inflight
  assert.equal(finished.messageId, '1700.99')
})

test('saving settings (im-update) while Slack send stalls on a 503 body preserves the reply for the new connection', async (t) => {
  const stalledSockets = new Set()
  const delivered = []
  let markStalled503
  const stalled503Started = new Promise(resolve => { markStalled503 = resolve })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.send(JSON.stringify({ type: 'hello' }))
    },
  })
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const method = req.url?.slice(1) ?? ''
      if (method === 'auth.test') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, user_id: 'U81', user: 'fakebot' }))
        return
      }
      if (method === 'apps.connections.open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, url: wss.url }))
        return
      }
      if (method === 'chat.postMessage') {
        if (req.headers.authorization === 'Bearer xoxb-1') {
          stalledSockets.add(res.socket)
          res.writeHead(503, { 'content-type': 'application/json' })
          res.write('{"ok":false,')
          res.flushHeaders()
          markStalled503()
          return
        }
        const params = JSON.parse(body || '{}')
        delivered.push({ auth: req.headers.authorization, text: params.text, channel: params.channel, params })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ts: `1700.${delivered.length}` }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${http.address().port}`
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-slack-handoff-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined },
        followup() {}, steer() {}, cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agentOf(request.sessionId).session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : imDurabilityGet(name))
  const rt = createRuntime(ctx, { home, im: { slack: { api } } })
  t.after(async () => {
    for (const sock of stalledSockets) { try { sock.destroy() } catch { /* down */ } }
    await ctx.dispose()
    wss.close()
    http.closeAllConnections?.()
    http.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const conn = await rt.imEndpoint('im-add', { platform: 'slack', botId: 'a', fields: { appToken: 'xapp-1', botToken: 'xoxb-1' } })
  rt.state.im.connections[conn.id].paired.push({ id: 'U1', name: 'U1', at: 1 })
  await rt.save()
  const ws1 = await until(() => wss.sockets[0])
  await until(() => rt.imStatusView()[conn.id]?.state === 'ready')

  // Inbound DM claims channel D1 on bot a.
  ws1.send(JSON.stringify(envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: 'hi', ts: '1700.0' })))
  await until(() => prompts.length === 1)
  const reqId1 = prompts[0].requestId
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  emitEvent('a', 'turn/start', { turn: 1 })
  emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId1 }, content: [{ type: 'text', text: 'hi' }] })
  emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'preserve me across settings save' }] } })
  emitEvent('a', 'turn/end', { turn: 1 })

  // Old Slack connection receives 503 headers and stalls reading the body.
  await stalled503Started

  // Saving settings via im-update triggers stop() on the old connection and
  // connects the replacement with the updated bot token.
  const handoffStarted = Date.now()
  await rt.imEndpoint('im-update', { id: conn.id, fields: { botToken: 'xoxb-2' } })
  await until(() => wss.sockets[1])
  await rt.imWhenIdle()

  // The interrupted 503 send must be preserved (error state awaiting retry),
  // NEVER dropped as `stopped: true`.
  assert.equal(rt.imStatusView()[conn.id]?.state, 'error', 'undelivered 503 reply is retained instead of dropped')
  assert.equal(delivered.length, 0)

  // Retrying delivers the preserved reply cleanly through the new Slack connection.
  await rt.imEndpoint('im-retry', { id: conn.id })
  await until(() => delivered.some(item => item.text === 'preserve me across settings save') && rt.imStatusView()[conn.id]?.state === 'ready')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].auth, 'Bearer xoxb-2', 'preserved reply delivered by the restarted Slack connection')
  assert.ok(Date.now() - handoffStarted < 3_000, 'settings-save handoff completed promptly without waiting on the old 503 body')

  // The im_send_message tool posts as the configured Slack connection without
  // any token or connection id from the caller: flat, mention kept verbatim.
  const sendTool = rt.teamTools.find(tool => tool.name === 'im_send_message')
  assert.ok(sendTool, 'im_send_message is registered as a Bot tool')
  const toolBefore = delivered.length
  const sent = await sendTool.execute(
    { chat: 'C0CS3F0E77V', text: '<@U0CRUKLNF8F> 每日运维日报\n第二行' },
    { agent: { id: 'a' } },
  )
  assert.equal(sent, `Sent to slack chat C0CS3F0E77V (message ts 1700.${toolBefore + 1}).`)
  assert.equal(delivered.length, toolBefore + 1)
  const proactive = delivered.at(-1)
  assert.equal(proactive.channel, 'C0CS3F0E77V', 'chat.postMessage targets the explicit Slack channel id')
  assert.equal(proactive.text, '<@U0CRUKLNF8F> 每日运维日报\n第二行', 'the text and native mention are sent verbatim')
  assert.equal(Object.hasOwn(proactive.params, 'thread_ts'), false, 'the proactive send is flat: no thread_ts')
  assert.equal(proactive.auth, 'Bearer xoxb-2', 'the tool uses the connection\'s current bot token')
  // Only a Main Bot may call it.
  assert.match(await sendTool.execute({ chat: 'C0CS3F0E77V', text: 'nope' }, { agent: { id: 'nobody' } }), /Only a Main Bot/)
  // Unknown raw ids are refused before touching Slack.
  assert.match(await sendTool.execute({ chat: 'random-channel', text: 'nope' }, { agent: { id: 'a' } }), /Unknown chat/)
  assert.equal(delivered.length, toolBefore + 1)
  // Long text is split by the existing Slack adapter chunking (each post <= 4000 chars).
  const longText = 'x'.repeat(4_300)
  const longSent = await sendTool.execute({ chat: 'C0CS3F0E77V', text: longText }, { agent: { id: 'a' } })
  const chunks = delivered.slice(toolBefore + 1)
  assert.equal(chunks.length, 2, 'a 4300-character report is split into two chat.postMessage calls')
  assert.ok(chunks.every(item => item.channel === 'C0CS3F0E77V' && item.text.length <= 4000 && Object.hasOwn(item.params, 'thread_ts') === false))
  assert.match(longSent, new RegExp(`message ts 1700\\.${delivered.length}\\)`), 'the returned ts is the final chunk')
})

test('stop() during a stalled HTTP 200 body on chat.postMessage or files.completeUploadExternal marks unknown to prevent duplicates', async (t) => {
  const stalled = []
  let post200Started
  const post200Ready = new Promise(resolve => { post200Started = resolve })
  let img200Started
  const img200Ready = new Promise(resolve => { img200Started = resolve })
  const server = createServer((req, res) => {
    if (req.url === '/chat.postMessage') {
      stalled.push(res.socket)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"ok":')
      res.flushHeaders()
      post200Started()
      return
    }
    if (req.url === '/files.getUploadURLExternal') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, file_id: 'F-DUP', upload_url: `http://127.0.0.1:${server.address().port}/upload` }))
      return
    }
    if (req.url === '/upload') {
      res.writeHead(200)
      res.end('ok')
      return
    }
    if (req.url === '/files.completeUploadExternal') {
      stalled.push(res.socket)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"ok":')
      res.flushHeaders()
      img200Started()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  t.after(() => {
    for (const sock of stalled) { try { sock.destroy() } catch { /* down */ } }
    server.closeAllConnections?.()
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`

  let post200HeadArrived
  const post200Head = new Promise(resolve => { post200HeadArrived = resolve })
  let img200HeadArrived
  const img200Head = new Promise(resolve => { img200HeadArrived = resolve })
  const observingFetch = async (url, init) => {
    const res = await globalThis.fetch(url, init)
    if (String(url).endsWith('/chat.postMessage')) post200HeadArrived()
    if (String(url).endsWith('/files.completeUploadExternal')) img200HeadArrived()
    return res
  }

  const h1 = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { fetch: observingFetch, WebSocket: globalThis.WebSocket, config: { api, fetchTimeoutMs: 5_000 }, log: { warn() {} } },
    { onStatus() {}, onMessage() {}, onAction() {} },
  )
  t.after(() => h1.stop())
  const textPromise = h1.send({ key: 'D1', kind: 'direct' }, { text: 'no duplicate text' })
  await Promise.all([post200Ready, post200Head])
  h1.stop()
  await assert.rejects(textPromise, error => error?.unknown === true && error?.stopped !== true)

  const h2 = slack.connect(
    { appToken: 'xapp-1', botToken: 'xoxb-1' },
    { fetch: observingFetch, WebSocket: globalThis.WebSocket, config: { api, fetchTimeoutMs: 5_000 }, log: { warn() {} } },
    { onStatus() {}, onMessage() {}, onAction() {} },
  )
  t.after(() => h2.stop())
  const imgPromise = h2.sendImage({ key: 'D1', kind: 'direct' }, { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), name: 'a.png', mediaType: 'image/png' })
  await Promise.all([img200Ready, img200Head])
  h2.stop()
  await assert.rejects(imgPromise, error => error?.unknown === true && error?.stopped !== true)
})

// A disconnect frame asks the client to close and reconnect. When the server
// then blackholes the close handshake — no answering close frame, ever — a
// bare close() would sit in CLOSING until the 30s ws close timeout with the
// status still saying ready. closeOrTerminate bounds the wait: the transport
// is terminated after the grace window, the close event fires, and the
// reconnect lands in seconds.
test('a disconnect frame over a blackholed close handshake reconnects in seconds, not after the 30s close timeout', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ type: 'hello' }))
      conn.onFrame = () => {}
      if (conn.index === 0) {
        // Let the client settle, then ask for the reconnect and blackhole:
        // the close frame answering the disconnect is read but never answered.
        setTimeout(() => {
          if (conn.tcp.destroyed) return
          conn.send(JSON.stringify({ type: 'disconnect', reason: 'refresh' }))
          conn.onFrame = () => {}
        }, 60)
      }
    },
  })
  t.after(() => raw.close())
  const fake = await fakeSlack()
  t.after(() => fake.close())
  fake.replies['apps.connections.open'] = { result: { ok: true, url: raw.url } }
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(status => status.state === 'ready'), 120), true, 'the session is ready before the disconnect')
  const first = await until(() => raw.connections[0])
  assert.equal(await until(() => first.closeReceived, 120), true, 'the disconnect is answered with a close frame')
  const second = await until(() => raw.connections[1], 120)
  assert.ok(second, 'the bounded terminate() delivers the close event and the reconnect lands in seconds')
  assert.equal(await until(() => statuses.filter(status => status.state === 'ready').length >= 2, 120), true, 'the replacement socket reaches ready')
})

test('parseWakeNames splits on commas and spaces, dedupes case-insensitively and keeps an empty value empty', () => {
  assert.deepEqual(parseWakeNames(undefined), [], 'no saved value means no wake names, never a built-in default')
  assert.deepEqual(parseWakeNames(''), [])
  assert.deepEqual(parseWakeNames('  ,，  '), [])
  assert.deepEqual(parseWakeNames('Alpha, beta  ALPHA  alpha，Gamma'), ['Alpha', 'beta', 'Gamma'])
  assert.equal(mentionsWake('> renpc said\n```\nrenpc --help\n```\njust a note', ['renpc']), false)
  assert.equal(mentionsWake('please ask RENPC-Cheif now', ['renpc', 'renpc-Cheif']), true)
  assert.equal(mentionsWake('sftc 在吗', []), false, 'an empty wake-name list never matches')
})

test('a channel message with a wake name triggers, a plain one stays ignored', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U2', text: 'just chatting here', ts: '20.1' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U2', text: 'hey renpc can you check the deploy', ts: '20.2' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'group', channel: 'G1', user: 'U3', text: 'RENPC-CHEIF status?', ts: '20.3' }))
  await until(() => messages.length === 2)
  await new Promise(done => setTimeout(done, 120))
  assert.equal(messages.length, 2, 'a plain channel message is not delivered')
  // Channels are drained by their own per-channel queues (they run concurrently),
  // so find each delivered message by its channel/text rather than delivery order.
  const first = messages.find(msg => msg.chat.key === 'C1')
  const second = messages.find(msg => msg.chat.key === 'G1')
  assert.equal(first.text, 'hey renpc can you check the deploy')
  assert.equal(first.mentioned, true, 'a wake name counts as addressing the Bot')
  assert.equal(first.chat.kind, 'group')
  assert.equal(first.chat.threadTs, undefined, 'default auto reply mode keeps a top-level trigger out of any thread')
  assert.equal(second.mentioned, true)
})

test('a wake name inside a quote or a code block does not trigger', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, envelope({
    type: 'message', channel_type: 'channel', channel: 'C1', user: 'U2', ts: '21.1',
    text: '> renpc said hi earlier\n```\nrenpc --help\n```\njust a normal note',
  }))
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages.length, 0, 'quoted lines and code blocks are not the sender’s words')
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U2', text: 'renpc please look', ts: '21.2' }))
  await until(() => messages.length === 1)
  assert.equal(messages[0].text, 'renpc please look')
})

test('custom wakeNames replace the other names, case-insensitively', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const fields = { ...FIELDS, wakeNames: 'Alpha, beta  ALPHA' }
  const handle = slack.connect(fields, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U2', text: 'renpc still there?', ts: '22.1' }))
  await new Promise(done => setTimeout(done, 120))
  assert.equal(messages.length, 0, 'names not in wakeNames do not trigger')
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U2', text: 'hey BETA, are you up?', ts: '22.2' }))
  await until(() => messages.length === 1)
  assert.equal(messages[0].mentioned, true)
})

test('a bot author triggers on a wake name, its own echo is ignored, and bot triggers are limited to two a minute per channel', async (t) => {
  const fake = await fakeSlack()
  fake.replies['auth.test'] = { result: { ok: true, user_id: 'U81', user: 'fakebot', bot_id: 'B81' } }
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // Our own user id, our own bot id, and a bot without a wake name or mention: none of these count.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C2', user: 'U81', text: 'renpc echo by user id', ts: '30.1' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C2', user: 'U777', bot_id: 'B81', text: 'renpc echo by bot id', ts: '30.2' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C2', user: 'U9', bot_id: 'B9', text: 'plain bot line', ts: '30.3' }))
  // A bot DM is only answered when it carries a wake name.
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D9', user: 'U9', bot_id: 'B9', text: 'plain dm', ts: '30.4' }))
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages.length, 0)
  // Three bot-authored triggers in one channel inside a minute: only the first two land.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C2', user: 'U9', bot_id: 'B9', text: 'renpc ping 1', ts: '30.5' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C2', user: 'U9', bot_id: 'B9', text: 'renpc ping 2', ts: '30.6' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C2', user: 'U9', bot_id: 'B9', text: 'renpc ping 3', ts: '30.7' }))
  // A person is never rate limited.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C2', user: 'U2', text: 'renpc human here', ts: '30.8' }))
  await until(() => messages.length === 3)
  await new Promise(done => setTimeout(done, 120))
  assert.equal(messages.length, 3, 'the third bot trigger in a minute is refused, the human one is not')
  assert.deepEqual(messages.map(msg => msg.text), ['renpc ping 1', 'renpc ping 2', 'renpc human here'])
  assert.equal(messages[0].sender.bot, true)
  assert.equal(messages[0].sender.id, 'U9')
  assert.equal(messages[2].sender.bot, undefined)
})

test('a bot thread stops after three in a row, and a human message resets the streak', async (t) => {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  t.after(() => { Date.now = realNow })
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const botLine = ts => envelope({ type: 'message', channel_type: 'channel', channel: 'C3', user: 'U9', bot_id: 'B9', text: `renpc thread ${ts}`, ts, thread_ts: 'T3' })
  fake.push(ws, botLine('40.1'))
  fake.push(ws, botLine('40.2'))
  await until(() => messages.length === 2)
  now += 61_000
  fake.push(ws, botLine('40.3'))
  fake.push(ws, botLine('40.4'))
  await until(() => messages.length === 3)
  await new Promise(done => setTimeout(done, 120))
  assert.equal(messages.length, 3, 'a fourth bot turn in a row in the same thread is refused')
  // A person speaking in the thread (no wake name, so it is not a trigger) resets the streak.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C3', user: 'U2', text: 'thanks, carry on', ts: '40.5', thread_ts: 'T3' }))
  await new Promise(done => setTimeout(done, 120))
  fake.push(ws, botLine('40.6'))
  await until(() => messages.length === 4)
  assert.equal(messages.at(-1).text, 'renpc thread 40.6')
})

test('a reply in a thread the Bot has spoken in triggers without a mention, and sends carry thread_ts', async (t) => {
  const fake = await fakeSlack()
  fake.replies['conversations.info'] = { result: { ok: true, channel: { name: 'crew' } } }
  fake.replies['files.getUploadURLExternal'] = { result: { ok: true, file_id: 'F1', upload_url: `${fake.api}/upload` } }
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await handle.send({ key: 'C4', kind: 'group', title: 'crew', threadTs: 'T4' }, { text: 'noted' })
  assert.equal(fake.calls.find(call => call.method === 'chat.postMessage').params.thread_ts, 'T4')
  await handle.sendImage({ key: 'C4', kind: 'group', title: 'crew', threadTs: 'T4' }, { data: Buffer.from('png'), mediaType: 'image/png', name: 'a.png' })
  assert.equal(fake.calls.find(call => call.method === 'files.completeUploadExternal').params.thread_ts, 'T4')
  // No @ and no wake name: the Bot has spoken in T4, so this reply addresses it.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C4', user: 'U2', text: 'sure, go ahead', ts: '50.2', thread_ts: 'T4' }))
  // A thread the Bot never joined stays quiet even though it is in the same channel.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C4', user: 'U2', text: 'unrelated thread', ts: '50.3', thread_ts: 'T-other' }))
  await until(() => messages.length === 1)
  await new Promise(done => setTimeout(done, 120))
  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, 'sure, go ahead')
  assert.equal(messages[0].mentioned, true)
  assert.equal(messages[0].chat.threadTs, 'T4')
  assert.equal(messages[0].chat.title, 'crew')
})

test('a wake-up carries recent channel history as context and history never triggers', async (t) => {
  const fake = await fakeSlack()
  fake.replies['conversations.history'] = {
    result: {
      ok: true,
      messages: [
        { ts: '60.6', user: 'U3', text: 'a later message that must not leak in' },
        { ts: '60.5', user: 'U2', text: 'the current trigger' },
        { ts: '60.4', user: 'U3', text: 'latest note' },
        { ts: '60.3', user: 'U9', bot_id: 'B9', username: 'otherbot', text: 'renpc old bot line' },
        { ts: '60.2', user: 'U2', text: 'renpc old human line' },
      ],
    },
  }
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // A plain message whose channel history happens to contain the wake name must stay ignored.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C6', user: 'U2', text: 'just a status update', ts: '60.1' }))
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages.length, 0, 'history is never a trigger source')
  assert.equal(fake.calls.some(call => call.method === 'conversations.history'), false, 'no history is read for an ignored message')
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C6', user: 'U2', text: 'renpc status?', ts: '60.5' }))
  await until(() => messages.length === 1)
  const call = fake.calls.find(item => item.method === 'conversations.history')
  assert.equal(call.params.channel, 'C6')
  assert.equal(call.params.limit, '15', 'the default history limit is 15')
  assert.equal(call.params.latest, '60.5', 'the page stops at the triggering message')
  const context = messages[0].historyContext
  assert.ok(context.includes('[2026-') || /\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\]/.test(context), 'each line carries a time')
  assert.ok(context.includes('user U2: renpc old human line'))
  assert.ok(context.includes('bot otherbot: renpc old bot line'))
  assert.ok(context.indexOf('old human line') < context.indexOf('old bot line') && context.indexOf('old bot line') < context.indexOf('latest note'), 'history reads oldest first')
  assert.equal(context.includes('the current trigger'), false, 'the triggering message is left out')
  assert.equal(context.includes('must not leak in'), false, 'nothing at or after the triggering ts is included')
  // A failing history call never blocks the message.
  fake.replies['conversations.history'] = { error: 'missing_scope' }
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C6', user: 'U2', text: 'renpc again?', ts: '60.7' }))
  await until(() => messages.length === 2)
  assert.equal(messages[1].historyContext, undefined)
  assert.equal(messages[1].text, 'renpc again?')
})

test('the app_mention and message events of one ts are handled once, in either order', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  // Order 1: app_mention first, then the channel message with the same ts.
  fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: 'C7', user: 'U2', text: '<@U81> ping one', ts: '70.1' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C7', user: 'U2', text: '<@U81> ping one', ts: '70.1' }))
  await until(() => messages.length === 1)
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages.length, 1, 'app_mention then message: one delivery')
  assert.equal(messages[0].text, 'ping one')
  // Order 2: the channel message (wake name) first, then the app_mention with the same ts.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C7', user: 'U2', text: 'renpc ping two', ts: '70.2' }))
  fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: 'C7', user: 'U2', text: '<@U81> renpc ping two', ts: '70.2' }))
  await until(() => messages.length === 2)
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages.length, 2, 'message then app_mention: one delivery')
  assert.equal(messages[1].text, 'renpc ping two')
})

test('a bot-authored app_mention counts as a bot trigger and is rate limited like any bot', async (t) => {
  const fake = await fakeSlack()
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const mention = (ts, text) => envelope({ type: 'app_mention', channel_type: 'channel', channel: 'C8', user: 'U9', bot_id: 'B9', username: 'otherbot', text: `<@U81> ${text}`, ts })
  fake.push(ws, mention('80.1', 'deploy one'))
  fake.push(ws, mention('80.2', 'deploy two'))
  fake.push(ws, mention('80.3', 'deploy three'))
  await until(() => messages.length === 2)
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages.length, 2, 'the third bot app_mention inside a minute is refused')
  assert.deepEqual(messages.map(msg => msg.text), ['deploy one', 'deploy two'])
  for (const msg of messages) assert.equal(msg.sender.bot, true, 'a bot-authored app_mention is still a bot')
  assert.equal(messages[0].sender.id, 'U9')
  assert.equal(messages[0].mentioned, true)
})

test('no wake names leave only @mentions as the channel trigger, and thread replies still work in thread mode', async (t) => {
  const fake = await fakeSlack()
  t.after(() => fake.close())
  const cases = [
    ['missing', { appToken: 'xapp-a', botToken: 'xoxb-b' }],
    ['empty', { appToken: 'xapp-a', botToken: 'xoxb-b', wakeNames: '' }],
  ]
  for (const [label, fields] of cases) {
    const messages = []
    const before = fake.sockets.length
    const handle = slack.connect(fields, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
    t.after(() => { handle.stop() })
    const ws = await until(() => fake.sockets.length > before && fake.sockets[fake.sockets.length - 1])
    fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: `C20-${label}`, user: 'U2', text: 'sftc 在吗', ts: '200.1' }))
    fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: `C20-${label}`, user: 'U2', text: 'renpc 在吗', ts: '200.2' }))
    await new Promise(done => setTimeout(done, 150))
    assert.equal(messages.length, 0, `${label}: neither sftc nor the old default renpc wakes the Bot without wakeNames`)
    fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: `C20-${label}`, user: 'U2', text: '<@U81> 在吗', ts: '200.3' }))
    await until(() => messages.length === 1)
    assert.equal(messages[0].text, '在吗')
    assert.equal(messages[0].mentioned, true)
    // Thread participation is a separate trigger and still works in thread mode.
    await handle.send({ key: `C20-${label}`, kind: 'group', title: 'room', threadTs: 'T20' }, { text: 'noted' })
    fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: `C20-${label}`, user: 'U2', text: 'follow-up in the thread', ts: '200.4', thread_ts: 'T20' }))
    await until(() => messages.length === 2)
    assert.equal(messages[1].chat.threadTs, 'T20')
    handle.stop()
  }
})

test('flat reply mode keeps sends in the channel and disables thread triggers', async (t) => {
  const fake = await fakeSlack()
  fake.replies['files.getUploadURLExternal'] = { result: { ok: true, file_id: 'F11', upload_url: `${fake.api}/upload` } }
  const messages = []
  const actions = []
  const handle = slack.connect({ ...FIELDS, replyMode: 'flat' }, env(fake), { onMessage: msg => { messages.push(msg) }, onAction: action => { actions.push(action) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])

  await handle.send({ key: 'C11', kind: 'group', title: 'crew', threadTs: 'T11' }, { text: 'flat text' })
  const post = fake.calls.find(call => call.method === 'chat.postMessage')
  assert.equal(post.params.channel, 'C11')
  assert.equal(Object.hasOwn(post.params, 'thread_ts'), false, 'flat chat.postMessage never carries thread_ts')

  await handle.sendImage({ key: 'C11', kind: 'group', title: 'crew', threadTs: 'T11' }, { data: Buffer.from('png'), mediaType: 'image/png', name: 'a.png' })
  const uploaded = fake.calls.find(call => call.method === 'files.completeUploadExternal')
  assert.equal(uploaded.params.channel_id, 'C11')
  assert.equal(Object.hasOwn(uploaded.params, 'thread_ts'), false, 'flat files.completeUploadExternal never carries thread_ts')

  // Sending flat never marks T11 as a participated thread.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C11', user: 'U2', text: 'no mention here', ts: '110.1', thread_ts: 'T11' }))
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages.length, 0, 'flat mode turns off the participated-thread trigger')

  // An @mention inside a thread still triggers, but hands the core no thread.
  fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: 'C11', user: 'U2', text: '<@U81> in a thread', ts: '110.2', thread_ts: 'T11' }))
  await until(() => messages.length === 1)
  assert.equal(messages[0].text, 'in a thread')
  assert.equal(messages[0].chat.threadTs, undefined, 'a flat trigger does not set chat.threadTs')

  // Wake names still trigger in flat mode, still with no thread.
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C11', user: 'U2', text: 'renpc flat wake', ts: '110.3' }))
  await until(() => messages.length === 2)
  assert.equal(messages[1].chat.threadTs, undefined)

  // A card button pressed in a thread keeps its action flat too.
  fake.push(ws, { envelope_id: 'e-act', type: 'interactive', payload: { type: 'block_actions', channel: { id: 'C11', name: 'crew' }, user: { id: 'U2', name: 'U2' }, message: { ts: '110.4', thread_ts: 'T11' }, actions: [{ action_id: 'b0', value: 'q:q1:0' }] } })
  await until(() => actions.length === 1)
  assert.equal(actions[0].chat.threadTs, undefined, 'flat mode does not carry a thread on card actions')
})

test('replyMode auto is the default: top-level stays flat, a thread message keeps its thread, explicit thread starts one', async (t) => {
  const fake = await fakeSlack()
  t.after(() => fake.close())
  for (const [label, fields] of [['missing', FIELDS], ['auto', { ...FIELDS, replyMode: 'auto' }]]) {
    const messages = []
    const before = fake.sockets.length
    const handle = slack.connect(fields, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
    t.after(() => { handle.stop() })
    const ws = await until(() => fake.sockets.length > before && fake.sockets[fake.sockets.length - 1])
    // Top-level trigger: auto sets no chat.threadTs, and send() carries no thread_ts.
    await handle.send({ key: `C12-${label}`, kind: 'group', title: 'crew' }, { text: 'flat answer' })
    const flatPost = fake.calls.filter(call => call.method === 'chat.postMessage' && call.params.channel === `C12-${label}`).at(-1)
    assert.equal(Object.hasOwn(flatPost.params, 'thread_ts'), false, `${label}: no thread_ts without a thread`)
    fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: `C12-${label}`, user: 'U2', text: 'renpc top level', ts: '120.1' }))
    await until(() => messages.length === 1)
    assert.equal(messages[0].chat.threadTs, undefined, `${label}: a top-level message does not start a thread`)
    // A message already inside a thread keeps that thread; its answer goes back there.
    fake.push(ws, envelope({ type: 'app_mention', channel_type: 'channel', channel: `C12-${label}`, user: 'U2', text: '<@U81> inside a thread', ts: '120.2', thread_ts: 'T12' }))
    await until(() => messages.length === 2)
    assert.equal(messages[1].chat.threadTs, 'T12', `${label}: a thread message keeps its thread`)
    await handle.send(messages[1].chat, { text: 'threaded answer' })
    const threadedPost = fake.calls.filter(call => call.method === 'chat.postMessage' && call.params.channel === `C12-${label}`).at(-1)
    assert.equal(threadedPost.params.thread_ts, 'T12', `${label}: thread_ts is sent for a thread message`)
    handle.stop()
  }

  // Explicit thread mode keeps adding event.ts threads for top-level messages.
  const messages = []
  const handle = slack.connect({ ...FIELDS, replyMode: 'thread' }, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop() })
  const before = fake.sockets.length
  const ws = await until(() => fake.sockets.length > before && fake.sockets[fake.sockets.length - 1])
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C12-thread', user: 'U2', text: 'renpc start a thread', ts: '120.9' }))
  await until(() => messages.length === 1)
  assert.equal(messages[0].chat.threadTs, '120.9', 'explicit thread mode starts a thread for a top-level message')
  await handle.send(messages[0].chat, { text: 'in the new thread' })
  const post = fake.calls.filter(call => call.method === 'chat.postMessage' && call.params.channel === 'C12-thread').at(-1)
  assert.equal(post.params.thread_ts, '120.9')
})

test('auto reply mode keeps card actions flat on a top-level card and threaded on a card already in a thread', async (t) => {
  const fake = await fakeSlack()
  const actions = []
  const handle = slack.connect({ ...FIELDS, replyMode: 'auto' }, env(fake), { onMessage: () => {}, onAction: action => { actions.push(action) }, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const press = (ts, message) => fake.push(ws, { envelope_id: `e-${ts}`, type: 'interactive', payload: { type: 'block_actions', channel: { id: 'C13', name: 'crew' }, user: { id: 'U2', name: 'U2' }, message, actions: [{ action_id: 'b0', value: 'q:q1:0' }] } })
  // Top-level card: message.ts exists but no thread_ts, and auto must not treat ts as a thread root.
  press('130.1', { ts: '130.1' })
  await until(() => actions.length === 1)
  assert.equal(actions[0].chat.threadTs, undefined, 'auto does not fall back to the card message ts')
  press('130.2', { ts: '130.2', thread_ts: 'T13' })
  await until(() => actions.length === 2)
  assert.equal(actions[1].chat.threadTs, 'T13', 'a card already in a thread answers there')
})

test('parseHistoryLimit and parseHistoryMessageLimit fall back, clamp and accept 0 as history off', () => {
  assert.equal(parseHistoryLimit(undefined), 15)
  assert.equal(parseHistoryLimit(''), 15)
  assert.equal(parseHistoryLimit('  '), 15)
  assert.equal(parseHistoryLimit('abc'), 15)
  assert.equal(parseHistoryLimit('-3'), 15)
  assert.equal(parseHistoryLimit('2.5'), 15)
  assert.equal(parseHistoryLimit('0'), 0, '0 turns the history context off')
  assert.equal(parseHistoryLimit('8'), 8)
  assert.equal(parseHistoryLimit('500'), 50, 'values above the cap clamp to 50')
  assert.equal(parseHistoryMessageLimit(undefined), 500)
  assert.equal(parseHistoryMessageLimit(''), 500)
  assert.equal(parseHistoryMessageLimit('abc'), 500)
  assert.equal(parseHistoryMessageLimit('0'), 500)
  assert.equal(parseHistoryMessageLimit('-10'), 500)
  assert.equal(parseHistoryMessageLimit('10'), 50, 'short caps clamp to 50')
  assert.equal(parseHistoryMessageLimit('800'), 800)
  assert.equal(parseHistoryMessageLimit('9000'), 2000, 'long caps clamp to 2000')
})

test('history defaults to 15 messages and honours historyLimit / historyMessageLimit', async (t) => {
  const fake = await fakeSlack()
  const many = Array.from({ length: 20 }, (_, index) => {
    const ts = `${59 + index * 0.01}`
    return { ts, user: 'U2', text: `line ${index} ${'x'.repeat(60)}` }
  })
  fake.replies['conversations.history'] = { result: { ok: true, messages: [...many].reverse() } }
  const messages = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, envelope({ type: 'message', channel_type: 'channel', channel: 'C14', user: 'U2', text: 'renpc default history', ts: '60.9' }))
  await until(() => messages.length === 1)
  let call = fake.calls.filter(item => item.method === 'conversations.history').at(-1)
  assert.equal(call.params.limit, '15')
  const lines = messages[0].historyContext.split('\n')
  assert.equal(lines.length, 15, 'at most 15 history lines are injected even if Slack returns more')
  assert.ok(lines.at(-1).includes('line 19'), 'the most recent 15 messages are kept')
  assert.ok(!lines.some(line => line.includes('line 0 ')), 'the oldest messages are dropped')

  // Custom limit and per-message length; the trigger itself stays excluded.
  const custom = slack.connect({ ...FIELDS, historyLimit: '5', historyMessageLimit: '50' }, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { custom.stop() })
  const before = fake.sockets.length
  const ws2 = await until(() => fake.sockets.length > before && fake.sockets[fake.sockets.length - 1])
  fake.push(ws2, envelope({ type: 'message', channel_type: 'channel', channel: 'C14', user: 'U2', text: 'renpc custom history', ts: '61.5' }))
  await until(() => messages.length === 2)
  call = fake.calls.filter(item => item.method === 'conversations.history').at(-1)
  assert.equal(call.params.limit, '5')
  const customLines = messages[1].historyContext.split('\n')
  assert.equal(customLines.length, 5)
  assert.ok(customLines.every(line => !line.includes('renpc custom history')), 'the triggering message is excluded')
  assert.ok(customLines.every(line => line.match(/user U2: .*…$/)), 'each history line is clipped to 50 characters with an ellipsis')
  for (const line of customLines) assert.ok(line.split('user U2: ')[1].length <= 51, '50 characters plus the ellipsis at most')

  // 0 turns history off completely: no API call and no context part.
  const callsBefore = fake.calls.filter(item => item.method === 'conversations.history').length
  const off = slack.connect({ ...FIELDS, historyLimit: '0' }, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { off.stop() })
  const beforeOff = fake.sockets.length
  const ws3 = await until(() => fake.sockets.length > beforeOff && fake.sockets[fake.sockets.length - 1])
  fake.push(ws3, envelope({ type: 'message', channel_type: 'channel', channel: 'C14', user: 'U2', text: 'renpc no history', ts: '62.5' }))
  await until(() => messages.length === 3)
  assert.equal(messages[2].historyContext, undefined)
  assert.equal(fake.calls.filter(item => item.method === 'conversations.history').length, callsBefore, 'historyLimit 0 makes no history call')

  // Invalid values fall back to 15 / 500 instead of asking Slack for nonsense.
  const bogus = slack.connect({ ...FIELDS, historyLimit: 'lots', historyMessageLimit: '-1' }, env(fake), { onMessage: msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { bogus.stop() })
  const beforeBogus = fake.sockets.length
  const ws4 = await until(() => fake.sockets.length > beforeBogus && fake.sockets[fake.sockets.length - 1])
  fake.push(ws4, envelope({ type: 'message', channel_type: 'channel', channel: 'C14', user: 'U2', text: 'renpc bogus history', ts: '63.5' }))
  await until(() => messages.length === 4)
  call = fake.calls.filter(item => item.method === 'conversations.history').at(-1)
  assert.equal(call.params.limit, '15')
  assert.ok(messages[3].historyContext.split('\n').every(line => line.split('user U2: ')[1].length <= 501), 'invalid message limits fall back to 500')
})

test('a failed delivery releases the Slack ts for a backed-off retry, and a success stays deduplicated', async (t) => {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  t.after(() => { Date.now = realNow })
  const fake = await fakeSlack()
  const seen = []
  let fail = true
  const handle = slack.connect(FIELDS, env(fake), {
    onMessage: async (msg) => {
      seen.push(msg.messageId)
      if (fail) { fail = false; throw new Error('host rejected the first attempt') }
    },
    onAction() {}, onStatus() {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  const event = () => envelope({ type: 'message', channel_type: 'channel', channel: 'C15', user: 'U2', text: 'renpc retry me', ts: '150.1' })
  fake.push(ws, event())
  await until(() => seen.length === 1)
  await new Promise(done => setTimeout(done, 80))
  assert.deepEqual(seen, ['150.1'], 'the failed attempt reached the host once')
  // Immediate redelivery is held back by the adapter's 5s backoff.
  fake.push(ws, event())
  await new Promise(done => setTimeout(done, 120))
  assert.deepEqual(seen, ['150.1'], 'a redelivery inside the backoff window is not forwarded')
  now += 5_001
  fake.push(ws, event())
  await until(() => seen.length === 2)
  assert.equal(seen[1], '150.1')
  // After success the same ts is deduplicated again: neither the duplicate event
  // nor a later redelivery reaches the host.
  fake.push(ws, event())
  await new Promise(done => setTimeout(done, 120))
  assert.deepEqual(seen, ['150.1', '150.1'])
})

// ---- Settings → IM client views (rendered with the stateful React harness) ----

async function loadImPage() {
  const code = await loadClientBundle(`export { ImPage } from './src/client/im-page.js'`)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const require = (id) => {
    if (id === 'react') return harness.React
    if (id === 'react-dom') return { createPortal: el => el }
    return harness.React
  }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  return { harness, ...mod.exports }
}

function findAll(tree, match, out = []) {
  if (Array.isArray(tree)) {
    for (const child of tree) findAll(child, match, out)
    return out
  }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  for (const child of tree.children ?? []) findAll(child, match, out)
  return out
}
const findNode = (tree, match) => findAll(tree, match)[0]
function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}
const buttonWithText = (tree, label) => findNode(tree, node => node.type === 'button' && textOf(node).includes(label))
const fieldRow = (tree, label) => findNode(tree, node => node.type === 'div' && /bt-im-field/.test(node.props?.className ?? '') && textOf(node.children?.[0]) === label)
const flushRendered = async (rounds = 4) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve() }

const SLACK_ROSTER = (settings, connExtra = {}) => ({
  readOnly: false,
  bots: [{ id: 'a', name: 'Chief' }],
  rooms: [],
  im: {
    platforms: ['slack'],
    connections: [{
      id: 'im-1', platform: 'slack', botId: 'a', account: { id: 'U81', name: '@sftc' },
      settings: { wakeNames: 'sftc, sftc-D', ...settings },
      secrets: ['appToken', 'botToken'], enabled: true, paired: [], requests: [], chats: {},
      ...connExtra,
    }],
  },
  imStatus: { 'im-1': { state: 'ready' } },
})

test('the IM detail page edits wake names and reply mode, and the add form explains an empty wake-name field', async (t) => {
  const previousWindow = globalThis.window
  globalThis.window = {
    visualViewport: undefined, innerWidth: 1000, innerHeight: 800,
    addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  t.after(() => { globalThis.window = previousWindow })
  const { harness, ImPage } = await loadImPage()
  t.after(() => harness.unmount())
  const updates = []
  const actions = {
    imUpdate: async (id, patch) => { updates.push({ id, patch }); return {} },
    imAdd: async () => ({}), imRetry: async () => {}, imPair: async () => {}, imUnpair: async () => {}, imChat: async () => {}, imRemove: async () => {},
  }
  const render = roster => harness.render(harness.React.createElement(ImPage, { roster, actions }))

  // Open the existing Slack connection from the list.
  let tree = render(SLACK_ROSTER({ replyMode: 'auto' }))
  findNode(tree, node => node.type === 'button' && /bt-im-bot/.test(node.props?.className ?? '')).props.onClick()
  tree = render(SLACK_ROSTER({ replyMode: 'auto' }))

  // The detail page shows the last outbound failure (short code + time) without
  // hiding the connection status error the header already reports.
  const failing = SLACK_ROSTER(
    { replyMode: 'auto' },
    { lastSendFailure: { at: Date.UTC(2026, 11, 21, 8, 0), error: 'channel_not_found', status: 200, channel: 'C1' } },
  )
  failing.imStatus['im-1'] = { state: 'error', error: 'Slack socket failed' }
  tree = render(failing)
  assert.match(textOf(tree), /Last send failure/)
  assert.match(textOf(tree), /channel_not_found \(HTTP 200\)/, 'the last send failure shows its error code and HTTP status, not a whole response')
  assert.match(textOf(tree), /Could not connect: Slack socket failed/, 'the connection status error is still shown alongside it')
  tree = render(SLACK_ROSTER({ replyMode: 'auto' }))

  const wakeInput = findNode(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'Wake names (Optional)')
  assert.ok(wakeInput, 'an existing connection has a Wake names input')
  assert.equal(wakeInput.props.value, 'sftc, sftc-D')
  assert.match(wakeInput.props.placeholder, /Leave empty: wake names off, @mentions still work/, 'the placeholder says an empty field turns wake names off')
  assert.match(wakeInput.props.placeholder, /Optional/)

  const replyRow = fieldRow(tree, 'Reply mode')
  assert.ok(replyRow, 'an existing connection has a Reply mode row')
  const replyGroup = findAll(replyRow, node => node.props?.role === 'group' && node.props?.['aria-label'] === 'Reply mode')[0]
  assert.ok(replyGroup, 'Reply mode uses the Segmented control')
  const autoButton = findAll(replyGroup, node => node.type === 'button' && textOf(node) === 'Auto')[0]
  const threadButton = findAll(replyGroup, node => node.type === 'button' && textOf(node) === 'Thread')[0]
  const flatButton = findAll(replyGroup, node => node.type === 'button' && textOf(node) === 'Flat')[0]
  assert.ok(autoButton && threadButton && flatButton, 'Reply mode offers Auto, Thread and Flat')
  assert.equal(autoButton.props['aria-pressed'], true, 'the saved auto mode is selected')
  assert.equal(threadButton.props['aria-pressed'], false)
  assert.equal(flatButton.props['aria-pressed'], false)
  assert.equal(buttonWithText(tree, 'Save'), undefined, 'nothing to save before a change')

  // Pick Flat: Save appears only on the changed row; saving sends only replyMode.
  flatButton.props.onClick()
  tree = render(SLACK_ROSTER({ replyMode: 'auto' }))
  const saveIn = label => findAll(fieldRow(tree, label), node => node.type === 'button' && textOf(node) === 'Save')
  assert.equal(saveIn('Reply mode').length, 1, 'the changed Reply mode row offers Save')
  assert.equal(saveIn('Wake names').length, 0, 'an unchanged row has no Save')
  saveIn('Reply mode')[0].props.onClick()
  await flushRendered()
  assert.deepEqual(updates.at(-1), { id: 'im-1', patch: { fields: { replyMode: 'flat' } } })

  // The host refreshes the connection: the saved choice clears the draft and Save.
  tree = render(SLACK_ROSTER({ replyMode: 'flat' }))
  assert.equal(buttonWithText(tree, 'Save'), undefined, 'a saved change clears the pending state')
  const freshReplyGroup = findAll(fieldRow(tree, 'Reply mode'), node => node.props?.role === 'group')[0]
  assert.equal(findAll(freshReplyGroup, node => node.type === 'button' && textOf(node) === 'Thread')[0].props['aria-pressed'], false)
  assert.equal(findAll(freshReplyGroup, node => node.type === 'button' && textOf(node) === 'Flat')[0].props['aria-pressed'], true)

  // Edit wake names: only that field is sent, never a secret.
  findNode(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'Wake names (Optional)').props.onChange({ target: { value: 'renpc, renpc-Cheif' } })
  tree = render(SLACK_ROSTER({ replyMode: 'flat' }))
  saveIn('Wake names')[0].props.onClick()
  await flushRendered()
  assert.deepEqual(updates.at(-1), { id: 'im-1', patch: { fields: { wakeNames: 'renpc, renpc-Cheif' } } })
  tree = render(SLACK_ROSTER({ replyMode: 'flat', wakeNames: 'renpc, renpc-Cheif' }))
  assert.equal(buttonWithText(tree, 'Save'), undefined)

  // History limits are editable on the existing connection too.
  const historyInput = findNode(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'History limit (Optional)')
  assert.ok(historyInput, 'an existing connection has a History limit input')
  assert.match(historyInput.props.placeholder, /Leave empty for 15; 0 turns history off; at most 50/)
  historyInput.props.onChange({ target: { value: '8' } })
  tree = render(SLACK_ROSTER({ replyMode: 'flat', wakeNames: 'renpc, renpc-Cheif' }))
  saveIn('History limit')[0].props.onClick()
  await flushRendered()
  assert.deepEqual(updates.at(-1), { id: 'im-1', patch: { fields: { historyLimit: '8' } } })
  tree = render(SLACK_ROSTER({ replyMode: 'flat', wakeNames: 'renpc, renpc-Cheif', historyLimit: '8' }))
  assert.equal(buttonWithText(tree, 'Save'), undefined)
  const messageInput = findNode(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'History message length (Optional)')
  assert.ok(messageInput, 'an existing connection has a History message length input')
  assert.match(messageInput.props.placeholder, /Leave empty for 500; 50-2000 characters/)

  // The add form shows the same empty-field meaning and the Reply mode control.
  harness.unmount()
  tree = render(SLACK_ROSTER({ replyMode: 'auto' }))
  findNode(tree, node => node.type === 'button' && /bt-app-btn/.test(node.props?.className ?? '')).props.onClick()
  tree = render(SLACK_ROSTER({ replyMode: 'auto' }))
  const guideText = textOf(tree)
  assert.match(guideText, /leave the field empty to answer only to @mentions/)
  assert.match(guideText, /Reply mode: Auto answers in the channel, or in the thread when the message is already in one; Thread always replies in a thread; Flat always replies in the channel\./)
  const addWake = findNode(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'Wake names (Optional)')
  assert.match(addWake.props.placeholder, /Leave empty: wake names off, @mentions still work/, 'the add form placeholder says an empty field turns wake names off')
  const addReplyGroup = findNode(tree, node => node.props?.role === 'group' && node.props?.['aria-label'] === 'Reply mode')
  assert.ok(addReplyGroup, 'the add form offers Reply mode')
  assert.deepEqual(findAll(addReplyGroup, node => node.type === 'button').map(textOf), ['Auto', 'Thread', 'Flat'])
})

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

test('Slack Socket Mode active WS ping detects half-open silence and reconnects cleanly', async (t) => {
  const raw = await rawWsServer({
    script(conn) {
      conn.send(JSON.stringify({ type: 'hello' }))
      // Blackhole all frames (including WebSocket pings) on connection 0.
      conn.onFrame = () => {}
    },
  })
  t.after(() => raw.close())
  const fake = await fakeSlack()
  t.after(() => fake.close())
  fake.replies['apps.connections.open'] = { result: { ok: true, url: raw.url } }
  const statuses = []
  const handle = slack.connect(
    FIELDS,
    {
      ...env(fake),
      WebSocket: globalThis.WebSocket,
      config: { api: fake.api, pingIntervalMs: 60, pingTimeoutMs: 80 },
    },
    { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => handle.stop())
  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 120), true)
  assert.equal(await until(() => statuses.some(s => s.state === 'retrying' && /ping timed out/i.test(s.error ?? '')), 120), true)
  assert.equal(await until(() => raw.connections.length >= 2, 120), true, 'reconnects after ping timeout')
  assert.equal(await until(() => statuses.filter(s => s.state === 'ready').length >= 2, 120), true)
})

test('Slack inbound file download enforces trusted hosts, rejects untrusted redirects & HTML, validates magic bytes, and sanitizes filenames', async (t) => {
  const fake = await fakeSlack()
  const evilCalls = []
  const filesServer = createServer((req, res) => {
    if (req.url === '/ok-png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(PNG_BYTES)
      return
    }
    if (req.url === '/svg-as-image') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' })
      res.end('<svg></svg>')
      return
    }
    if (req.url === '/login-html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body>Sign in to Slack</body></html>')
      return
    }
    if (req.url === '/redir-trusted') {
      res.writeHead(302, { location: `${fake.api}/ok-png` })
      res.end()
      return
    }
    if (req.url === '/redir-evil') {
      res.writeHead(302, { location: 'https://evil.example/steal' })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => filesServer.listen(0, '127.0.0.1', resolve))
  const filesApi = `http://127.0.0.1:${filesServer.address().port}`
  t.after(() => { filesServer.closeAllConnections?.(); filesServer.close() })

  const customFetch = async (url, init) => {
    const href = String(url)
    if (href.includes('evil.example')) {
      evilCalls.push({ href, auth: init?.headers?.authorization })
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    if (href.startsWith(fake.api) && /\/(ok-png|svg-as-image|login-html|redir-trusted|redir-evil)$/.test(href)) {
      const redirected = href.replace(fake.api, filesApi)
      return globalThis.fetch(redirected, init)
    }
    return globalThis.fetch(url, init)
  }

  const messages = []
  const handle = slack.connect(FIELDS, { ...env(fake), fetch: customFetch }, {
    onMessage: msg => messages.push(msg),
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])

  fake.push(ws, envelope({
    type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'files', ts: '10.0',
    files: [
      { url_private: 'https://evil.example/steal.png', mimetype: 'image/png', name: 'evil.png' },
      { url_private: `${fake.api}/redir-evil`, mimetype: 'image/png', name: 'redir-evil.png' },
      { url_private: `${fake.api}/login-html`, mimetype: 'image/png', name: 'login.png' },
      { url_private: `${fake.api}/redir-trusted`, mimetype: 'image/jpeg', name: 'good.png' },
      { url_private: `${fake.api}/svg-as-image`, mimetype: 'image/svg+xml', name: '../../bad\r\n.svg' },
    ],
  }))
  await until(() => messages.length === 1)
  assert.equal(evilCalls.length, 0, 'Bearer token is never sent to untrusted hosts or untrusted redirects')
  assert.equal(messages[0].images.length, 1, 'only verified PNG bytes from trusted host/redirect land in images[]')
  assert.equal(messages[0].images[0].mediaType, 'image/png', 'MIME type comes from magic-byte detection')
  assert.equal(messages[0].files.length, 1, 'unsupported image format (SVG) downgrades cleanly to files[]')
  assert.equal(messages[0].files[0].name, 'bad.svg', 'inbound filename is sanitized')
})

test('Slack chat.postMessage header-wait timeout is marked unknown to prevent duplicate sends', async (t) => {
  const fake = await fakeSlack()
  const hangingFetch = async (url, init) => {
    if (String(url).endsWith('/chat.postMessage')) {
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    }
    return globalThis.fetch(url, init)
  }
  const handle = slack.connect(
    FIELDS,
    { ...env(fake), fetch: hangingFetch, config: { api: fake.api, fetchTimeoutMs: 60 } },
    { onMessage: () => {}, onAction: () => {}, onStatus: () => {} },
  )
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await assert.rejects(
    () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'no duplicate' }),
    error => error?.unknown === true && error?.permanent !== true && error?.stopped !== true,
  )
})

test('Slack sendFile uploads documents via external upload flow and exports 20 MiB limits', async (t) => {
  assert.equal(slack.imageMaxBytes, 20 * 1024 * 1024)
  assert.equal(slack.fileMaxBytes, 20 * 1024 * 1024)
  const uploaded = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      if (req.url === '/auth.test') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, user_id: 'U81' })); return }
      if (req.url === '/apps.connections.open') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, url: wss.url })); return }
      if (req.url === '/files.getUploadURLExternal') {
        uploaded.push({ step: 'getUrl', body: buf.toString('utf8') })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, file_id: 'F-DOC', upload_url: `${api}/upload-bin` }))
        return
      }
      if (req.url === '/upload-bin') {
        uploaded.push({ step: 'upload', buf })
        res.writeHead(200)
        res.end('ok')
        return
      }
      if (req.url === '/files.completeUploadExternal') {
        uploaded.push({ step: 'complete', json: JSON.parse(buf.toString('utf8')) })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  const wss = await fakeWsServer({ onSocket(ws) { ws.send(JSON.stringify({ type: 'hello' })) } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const handle = slack.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); wss.close(); server.closeAllConnections?.(); server.close() })

  const pdf = Buffer.from('%PDF-1.4 hello')
  const sent = await handle.sendFile({ key: 'C1', kind: 'group' }, { name: '../report\r\n.pdf', data: pdf, mediaType: 'application/pdf' })
  assert.equal(sent.messageId, 'F-DOC')
  assert.ok(uploaded.some(u => u.step === 'getUrl' && u.body.includes('filename=report.pdf')))
  assert.ok(uploaded.some(u => u.step === 'upload' && u.buf.equals(pdf)))
  assert.equal(uploaded.find(u => u.step === 'complete')?.json.channel_id, 'C1')
  await assert.rejects(() => handle.sendFile({ key: 'C1', kind: 'group' }, { name: 'empty.pdf', data: Buffer.alloc(0) }), err => err.permanent === true)
  await assert.rejects(() => handle.sendFile({ key: 'C1', kind: 'group' }, { name: 'big.bin', data: Buffer.alloc(slack.fileMaxBytes + 1) }), err => err.permanent === true)
})

test('Slack resolves member names and mentions bidirectionally (#3927), skips ambiguous/code mentions, and retries auth.test lazily', async (t) => {
  const calls = []
  let authAttempts = 0
  const wss = await fakeWsServer({ onSocket(ws) { ws.send(JSON.stringify({ type: 'hello' })) } })
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      const url = new URL(req.url, 'http://fixture')
      const method = url.pathname.slice(1)
      const params = raw ? JSON.parse(raw) : Object.fromEntries(url.searchParams)
      calls.push({ method, params })
      if (method === 'auth.test') {
        authAttempts += 1
        if (authAttempts === 1) {
          res.writeHead(503, { 'content-type': 'text/html' })
          res.end('down')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, user_id: 'U81', user: 'fakebot' }))
        return
      }
      if (method === 'apps.connections.open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, url: wss.url }))
        return
      }
      if (method === 'users.info') {
        const profiles = {
          U2: { id: 'U2', profile: { display_name: 'Alice' } },
          U3: { id: 'U3', profile: { display_name: 'Alex' } },
          U4: { id: 'U4', profile: { display_name: 'Alex' } },
        }
        const user = profiles[params.user]
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(user ? { ok: true, user } : { ok: false, error: 'missing_scope' }))
        return
      }
      if (method === 'conversations.info') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, channel: { id: params.channel, name: 'dev' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ts: '1700.1' }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const messages = []
  const handle = slack.connect(FIELDS, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn() {} },
  }, { onMessage: m => messages.push(m), onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); wss.close(); server.closeAllConnections?.(); server.close() })
  const ws = await until(() => wss.sockets[0])

  ws.send(JSON.stringify(envelope({
    type: 'app_mention', channel: 'C1', user: 'U2', ts: '1.1', thread_ts: '1.0',
    text: '<@U81|fakebot> ask <@U2> and <@U3> and <@U4> and <@U5|Bob> and <@U99>',
  })))
  await until(() => messages.length === 1)
  assert.ok(authAttempts >= 2, 'startup transient auth.test failure retried lazily')
  assert.equal(messages[0].sender.name, 'Alice')
  assert.equal(messages[0].text, 'ask @Alice and @Alex and @Alex and @Bob and <@U99>')

  // Outbound maps unambiguous @Alice -> <@U2> and @Bob -> <@U5>, skips ambiguous @Alex, restores nested mentions inside Markdown links cleanly, preserves URLs/paths containing /@Alice, and preserves code spans/fences.
  // Explicit threadTs is honored while plain channel sends are never hijacked by an earlier threaded mention.
  await handle.send({ key: 'C1', kind: 'group', threadTs: '1.0' }, {
    text: 'Hi @Alice, [@Alice](https://example.com), [post](https://medium.com/@Alice/post), https://youtube.com/@Alice and @Bob and @Alex, keep `@Alice` and\n```js\n@Alice\n```',
  })
  const post = calls.find(c => c.method === 'chat.postMessage')
  assert.equal(post.params.thread_ts, '1.0', 'explicit threadTs is passed to chat.postMessage')
  assert.equal(post.params.blocks[0].text.text, 'Hi <@U2>, <https://example.com|<@U2>>, <https://medium.com/@Alice/post|post>, https://youtube.com/@Alice and <@U5> and @Alex, keep `@Alice` and\n```\n@Alice\n```')
  assert.doesNotMatch(post.params.blocks[0].text.text, /\uE000/, 'nested sentinels inside links are fully restored')
  assert.equal(post.params.text, post.params.blocks[0].text.text, 'fallback text uses rendered mrkdwn')

  // Plain/proactive channel send after a threaded mention is NOT hijacked into stale thread_ts 1.0.
  calls.length = 0
  await handle.send({ key: 'C1', kind: 'group' }, { text: 'proactive channel notice' })
  const topPost = calls.find(c => c.method === 'chat.postMessage')
  assert.equal(topPost.params.thread_ts, undefined, 'channel sends without explicit threadTs are not hijacked into stale threads')

  // edit() also resolves outbound @Alice mentions consistently with send().
  calls.length = 0
  await handle.edit({ key: 'C1', kind: 'group' }, '1700.1', { text: 'Updated for @Alice', sentLength: 18 })
  const upd = calls.find(c => c.method === 'chat.update')
  assert.equal(upd.params.blocks[0].text.text, 'Updated for <@U2>')

  // Scoped package / dotted identifiers (@Alice/node, @Alice.config) must not rewrite into Slack pings,
  // sentence-ending punctuation (Thanks, @Alice.) still rewrites cleanly,
  // and unclosed Markdown link destinations must stay linear-time (no ReDoS backtracking).
  calls.length = 0
  const t0 = Date.now()
  await handle.send({ key: 'C1', kind: 'group' }, {
    text: `Thanks, @Alice. Check @Alice/node and @Alice.config plus [broken](${'a'.repeat(120)} @Alice`,
  })
  assert.ok(Date.now() - t0 < 500, 'unclosed link destination in resolveOutboundMentions must complete in linear time')
  const guardPost = calls.find(c => c.method === 'chat.postMessage')
  assert.equal(
    guardPost.params.blocks[0].text.text,
    `Thanks, <@U2>. Check @Alice/node and @Alice.config plus [broken](${'a'.repeat(120)} <@U2>`,
  )
})

test('Slack startup permanent auth.test failure reports error instead of green ready', async (t) => {
  const fake = await fakeSlack()
  fake.replies['auth.test'] = { error: 'token_revoked' }
  const statuses = []
  const handle = slack.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(s => s.state === 'error'))
  await new Promise(done => setTimeout(done, 250))
  assert.equal(fake.sockets.length, 0, 'permanent auth.test failure must not open Socket Mode')
  assert.equal(statuses.some(s => s.state === 'ready'), false)
})

test('Slack per-channel queue does not cross-channel block and toMrkdwn/blocksFor/interactive id work cleanly', async (t) => {
  const fake = await fakeSlack()
  let releaseC1
  const gateC1 = new Promise(resolve => { releaseC1 = resolve })
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture')
    if (url.pathname === '/conversations.info' && url.searchParams.get('channel') === 'C1') {
      void gateC1.then(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, channel: { id: 'C1', name: 'slow-room' } }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    if (url.pathname === '/auth.test') res.end(JSON.stringify({ ok: true, user_id: 'U81' }))
    else if (url.pathname === '/apps.connections.open') res.end(JSON.stringify({ ok: true, url: fake.wsUrl }))
    else res.end(JSON.stringify({ ok: true, ts: '1700.1' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  const messages = []
  const actions = []
  const handle = slack.connect(FIELDS, { ...env(fake), config: { api } }, {
    onMessage: m => messages.push(m),
    onAction: a => actions.push(a),
    onStatus: () => {},
  })
  t.after(() => { releaseC1?.(); handle.stop(); fake.close(); server.closeAllConnections?.(); server.close() })
  const ws = await until(() => fake.sockets[0])

  // C1 blocks on conversations.info, while DM D1 arrives immediately.
  fake.push(ws, envelope({ type: 'app_mention', channel: 'C1', user: 'U2', text: '<@U81> slow', ts: '1.0' }))
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'fast dm', ts: '2.0' }))
  await until(() => messages.some(m => m.chat.key === 'D1'))
  assert.equal(messages.length, 1, 'D1 is not blocked behind slow C1')
  releaseC1()
  await until(() => messages.length === 2)

  // Interactive id propagation
  fake.push(ws, {
    envelope_id: 'ev-id',
    type: 'interactive',
    payload: {
      type: 'block_actions',
      trigger_id: 'trig-1',
      channel: { id: 'D1' },
      user: { id: 'U2', name: 'Fei' },
      actions: [{ action_id: 'b0', value: 'yes', action_ts: '99.1' }],
      message: { ts: '9.9' },
    },
  })
  await until(() => actions.length === 1)
  assert.equal(actions[0].id, '9.9:99.1')

  // toMrkdwn formatting & escaping + 25 buttons + empty button label fallback
  const fake2 = await fakeSlack()
  const h2 = slack.connect(FIELDS, env(fake2), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { h2.stop(); fake2.close() })
  await until(() => fake2.sockets[0])
  const buttons = Array.from({ length: 28 }, (_, i) => ({ data: `d${i}`, label: i === 0 ? '   ' : `Btn ${i}` }))
  await h2.send({ key: 'D1', kind: 'direct' }, {
    text: 'Check `a *b* [c](d)` & x < y > z ~~old~~ <@U2> [Wiki](https://en.wikipedia.org/wiki/C_(lang))',
    buttons,
  })
  const post = fake2.calls.find(c => c.method === 'chat.postMessage')
  assert.equal(
    post.params.blocks[0].text.text,
    'Check `a *b* [c](d)` &amp; x &lt; y &gt; z ~old~ <@U2> <https://en.wikipedia.org/wiki/C_(lang)|Wiki>',
  )
  // Asterisk bullet lists containing bold items must not corrupt into broken italic markers.
  fake2.calls.length = 0
  await h2.send({ key: 'D1', kind: 'direct' }, { text: '* **first**\n* **second** and *italic*' })
  const bulletPost = fake2.calls.find(c => c.method === 'chat.postMessage')
  assert.equal(bulletPost.params.blocks[0].text.text, '* *first*\n* *second* and _italic_')
  const actBlock = post.params.blocks.find(b => b.type === 'actions')
  assert.equal(actBlock.elements.length, 25, 'button cap raised to 25')
  assert.equal(actBlock.elements[0].text.text, 'Option 1', 'blank button label uses non-empty fallback')
})

test('Slack drops socket and reconnects if envelope_id ACK send() throws', async (t) => {
  const fake = await fakeSlack()
  let socketIndex = 0
  class AckFailSocket extends globalThis.WebSocket {
    constructor(url) {
      super(url)
      this.idx = socketIndex++
    }
    send(data) {
      if (this.idx === 0 && String(data).includes('envelope_id')) {
        throw new Error('broken socket on ack')
      }
      return super.send(data)
    }
  }
  const handle = slack.connect(FIELDS, { ...env(fake), WebSocket: AckFailSocket }, {
    onMessage: () => {}, onAction: () => {}, onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws0 = await until(() => fake.sockets[0])
  fake.push(ws0, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'hi', ts: '1.0' }))
  assert.ok(await until(() => fake.sockets.length >= 2), 'failed ACK send drops socket and reconnects')
})

test('Slack marks pre-headers TCP reset on chat.postMessage as unknown: true while keeping ECONNREFUSED retryable', async (t) => {
  const fake = await fakeSlack()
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
    if (String(url).endsWith('/chat.postMessage')) {
      if (mode === 'reset') return globalThis.fetch(resetUrl, init)
      if (mode === 'refused') {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }),
        })
      }
    }
    return base.fetch(url, init)
  }
  const handle = slack.connect(FIELDS, { ...base, fetch: fetchImpl }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => fake.sockets.length === 1)

  await assert.rejects(
    () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' }),
    error => error.unknown === true && error.cause !== undefined,
  )
  mode = 'refused'
  await assert.rejects(
    () => handle.send({ key: 'D1', kind: 'direct' }, { text: 'hello' }),
    error => error.unknown !== true && error.permanent !== true,
  )

  // Cleanly closed HTTP 200 with truncated/invalid JSON on chat.postMessage or files.completeUploadExternal must mark unknown: true.
  const badJsonHandle = slack.connect(FIELDS, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/chat.postMessage') || String(url).endsWith('/files.completeUploadExternal')) {
        return new Response('{"ok":true,"ts":"1', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (String(url).endsWith('/files.getUploadURLExternal')) {
        return new Response(JSON.stringify({ ok: true, upload_url: `${base.config.api}/upload-bin`, file_id: 'F1' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (String(url).endsWith('/upload-bin')) {
        return new Response('ok', { status: 200 })
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => badJsonHandle.stop())
  await assert.rejects(
    () => badJsonHandle.send({ key: 'D1', kind: 'direct' }, { text: 'truncated 200' }),
    error => error.unknown === true,
  )
  await assert.rejects(
    () => badJsonHandle.sendFile({ key: 'D1', kind: 'direct' }, { name: 'a.txt', data: Buffer.from('x') }),
    error => error.unknown === true,
  )
})
