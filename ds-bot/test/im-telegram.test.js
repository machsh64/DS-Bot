import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import telegram from '../src/host/im/platforms/telegram.js'
import { fakeContext } from './fake-ctx.js'

// A fake Bot API: requests are recorded and answered from `replies`; updates the
// adapter polls come from `updates`, newest first.
function fakeApi({ getMe = { id: 7, username: 'fakebot', is_bot: true } } = {}) {
  const calls = []
  const updates = []
  const replies = {}
  const files = {}
  let out
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname.startsWith('/file/bot')) {
      const path = url.pathname.slice('/file/botTOKEN/'.length)
      const body = files[path]
      if (body === undefined) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(body)
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const [, , method] = url.pathname.split('/') // /bot<token>/<method>
      const params = JSON.parse(body || '{}')
      calls.push({ method, params })
      if (method === 'getUpdates' && out?.holdPoll === true && updates.length === 0) {
        out.heldPoll.push(res)
        return
      }
      let answer = replies[method]
      if (answer === undefined && method === 'getUpdates') answer = { result: updates.splice(0) }
      if (answer === undefined && method === 'getMe') answer = { result: getMe }
      if (answer === undefined && method === 'getFile') answer = { result: { file_id: params.file_id, file_path: 'photos/p1.jpg' } }
      if (typeof answer === 'function') answer = answer(params)
      if (answer === undefined) answer = { result: true }
      if (answer.error) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error_code: answer.error, description: answer.description, parameters: answer.parameters }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: answer.result, message_id: answer.message_id ?? calls.length }))
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const api = `http://127.0.0.1:${server.address().port}`
    out = {
      api,
      calls,
      updates,
      replies,
      files,
      holdPoll: false,
      heldPoll: [],
      close: () => new Promise((done) => {
        for (const res of out.heldPoll.splice(0)) res.destroy()
        server.closeAllConnections?.()
        server.close(() => done())
      }),
    }
    resolve(out)
  }))
}

const env = (api, runtime = {}) => ({
  fetch: globalThis.fetch,
  config: { api },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: (...args) => console.error('[im-telegram]', ...args) },
})

const until = async (fn, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) throw new Error('timed out waiting')
    await new Promise(done => setTimeout(done, 15))
  }
}

test('check validates the token with getMe and names the account', async () => {
  const api = await fakeApi()
  try {
    const account = await telegram.check({ token: 'TOKEN' }, env(api.api))
    assert.deepEqual(account.account, { id: '7', name: '@fakebot' })
    assert.equal(api.calls[0].method, 'getMe')
    await assert.rejects(telegram.check({ token: 'bad' }, { ...env(api.api), fetch: async () => ({ json: async () => ({ ok: false, error_code: 401, description: 'Unauthorized' }) }) }))
  } finally { await api.close() }
})

test('private text, group mention and photo become adapter messages', async () => {
  const api = await fakeApi()
  const got = { messages: [], actions: [] }
  try {
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
    api.files['photos/p1.jpg'] = jpegBytes
    const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), {
      onMessage: msg => got.messages.push(msg),
      onAction: action => got.actions.push(action),
      onStatus: () => {},
    })
    api.updates.push({ update_id: 1, message: { message_id: 11, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann', username: 'ann' }, text: 'hi there' } })
    api.updates.push({ update_id: 2, message: { message_id: 12, chat: { id: -8, type: 'supergroup', title: 'Crew' }, from: { id: 9, first_name: 'Ann' }, text: '@fakebot look', entities: [{ type: 'mention', offset: 0, length: 8 }] } })
    api.updates.push({ update_id: 3, message: { message_id: 13, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, caption: 'see', photo: [{ file_id: 'sm', file_size: 10 }, { file_id: 'big', file_size: 99 }] } })
    await until(() => got.messages.length >= 3)
    const [dm, gm, photo] = got.messages
    assert.deepEqual({ key: dm.chat.key, kind: dm.chat.kind }, { key: '5', kind: 'direct' })
    assert.equal(dm.text, 'hi there')
    assert.deepEqual(dm.sender, { id: '9', name: '@ann' })
    assert.equal(gm.chat.kind, 'group')
    assert.equal(gm.mentioned, true)
    assert.equal(gm.text, 'look', 'the mention is stripped')
    assert.equal(photo.images.length, 1)
    assert.equal(photo.images[0].data, jpegBytes.toString('base64'))
    assert.ok(api.calls.some(call => call.method === 'getFile' && call.params.file_id === 'big'))
    handle.stop()
  } finally { await api.close() }
})

test('Telegram removes only standalone addressing mentions and preserves emails and domains', async (t) => {
  const api = await fakeApi()
  const messages = []
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), {
    onMessage: msg => messages.push(msg), onAction: () => {}, onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  const cases = [
    ['1 3 @fakebot', '1 3 '],
    ['V3 1 3 @fakebot', 'V3 1 3 '],
    ['/card@fakebot V3 1 3', '/card@fakebot V3 1 3'],
    ['/CaRd@FAKEBOT V3 1 3', '/CaRd@FAKEBOT V3 1 3'],
    ['@fakebot !card V3 1 3', '!card V3 1 3'],
    ['!card V3 1 3 @fakebot', '!card V3 1 3 '],
    ['/stop @fakebot', '/stop '],
    ['@fakebot look', 'look'],
    ['@fakebot email alice@fakebot.example', 'email alice@fakebot.example'],
    ['@fakebot domain https://@fakebot.example/path', 'domain https://@fakebot.example/path'],
    ['@fakebot domain docs.@fakebot', 'domain docs.@fakebot'],
    ['@fakebot @fakebot-dev.example', '@fakebot-dev.example'],
    ['@fakebot @@fakebot', '@@fakebot'],
    ['@fakebot name@fakebot', 'name@fakebot'],
    ['@fakebot @fakebot_extra', '@fakebot_extra'],
  ]
  for (const [index, [text]] of cases.entries()) {
    api.updates.push({ update_id: index + 1, message: {
      message_id: index + 1, chat: { id: -8, type: 'supergroup' }, from: { id: 9 }, text,
    } })
  }
  await until(() => messages.length === cases.length)
  assert.deepEqual(messages.map(msg => msg.text), cases.map(([, expected]) => expected))
  assert.ok(messages.every(msg => msg.mentioned))
})

test('a multiline Telegram group mention answers a token form without losing field lines', async (t) => {
  const api = await fakeApi()
  const home = mkdtempSync(join(tmpdir(), 'dsb-tg-form-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const prompts = []
  const followups = []
  const ctx = fakeContext()
  const agent = {
    id: 'a', session: { id: 'a', requestHeader: () => undefined },
    followup: message => followups.push(message), cancel() {},
    inbox: { nextStep: [], nextTurn: [], remove: () => false }, async whenIdle() {},
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async request => { prompts.push(request); return { ok: true } },
      resolveAgent: async () => ({ agent }), selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  rt.config.im = { telegram: { api: api.api } }
  t.after(async () => {
    await ctx.dispose()
    await api.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const conn = await rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'TOKEN' } })
  const saved = rt.state.im.connections[conn.id]
  saved.paired.push({ id: '9', name: 'Ann', at: 1 })
  saved.chats['-8'] = { kind: 'group', target: { botId: 'a' }, at: 1 }
  await rt.save()
  await until(() => rt.imStatusView()[conn.id]?.state === 'ready')
  const message = (id, text) => ({ update_id: id, message: {
    message_id: id, chat: { id: -8, type: 'supergroup', title: 'Crew' },
    from: { id: 9, first_name: 'Ann' }, text,
    entities: [{ type: 'mention', offset: 0, length: 8 }],
  } })
  api.updates.push(message(100, '@fakebot show a form'))
  await until(() => prompts.length === 1)
  const emit = (type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: 'a' }, { type, data, time: Date.now() })
    }
  }
  emit('turn/start', { turn: 1 })
  emit('user/message', { source: { kind: 'user', rpcId: prompts[0].requestId }, content: [{ type: 'text', text: 'show a form' }] })
  await rt.teamTools.find(tool => tool.name === 'show_view').execute({ view: {
    type: 'form', id: 'details', fields: [{ id: 'name', label: 'Name' }, { id: 'notes', label: 'Notes', multiline: true }],
  } }, { agent, concludeTurn() {} })
  const viewId = rt.state.views.a.id
  const card = await until(() => api.calls.find(call => call.method === 'sendMessage' && /Card V\d+/.test(call.params.text)))
  const code = /Card (V\d+)/.exec(card.params.text)[1]
  api.updates.push(message(101, `@fakebot !CaRd ${code}\n1: Alice  Smith\tJr\n2: first  line\n  second\tline @fakebot\nlast\t `))
  await until(() => followups.length === 1)
  assert.equal(rt.state.views.a, undefined)
  assert.equal(prompts.length, 1, 'the answer is consumed rather than relayed as ordinary chat')
  assert.deepEqual(JSON.parse(followups[0].content[0].text).answers[0], {
    id: viewId, action: 'details', values: { fields: { name: 'Alice  Smith\tJr', notes: 'first  line\n  second\tline @fakebot\nlast\t ' } },
  })
  await rt.teamTools.find(tool => tool.name === 'ask_user').execute({
    question: 'Which letters?', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true,
  }, { agent, concludeTurn() {} })
  await until(() => api.calls.some(call => call.method === 'sendMessage' && call.params.text.includes('Which letters?')))
  api.updates.push(message(102, '1 3 @fakebot'))
  await until(() => followups.length === 2)
  assert.equal(rt.state.questions.a, undefined)
  assert.match(followups[1].content[0].text, /A/)
  assert.match(followups[1].content[0].text, /C/)
  let stopped = false
  rt.stopChat = async botId => { assert.equal(botId, 'a'); stopped = true; return true }
  api.updates.push(message(103, '/stop @fakebot'))
  await until(() => stopped)
  assert.equal(prompts.length, 1, 'trailing-mention answers and commands are not ordinary prompts')
})

test('callback_query answers the query and reports the action', async () => {
  const api = await fakeApi()
  const got = { actions: [] }
  try {
    const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: action => got.actions.push(action), onStatus: () => {} })
    api.updates.push({ update_id: 4, callback_query: { id: 'cq1', from: { id: 9, first_name: 'Ann' }, data: 'a:x:allow', message: { message_id: 44, chat: { id: 5, type: 'private' } } } })
    await until(() => got.actions.length === 1)
    assert.equal(got.actions[0].data, 'a:x:allow')
    assert.equal(got.actions[0].messageId, 44)
    assert.ok(api.calls.some(call => call.method === 'answerCallbackQuery' && call.params.callback_query_id === 'cq1'))
    handle.stop()
  } finally { await api.close() }
})

test('send renders HTML, chunks long text, buttons go on the last chunk', async () => {
  const api = await fakeApi()
  try {
    const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
    await handle.send({ key: '5' }, { text: '**bold** ' + 'word '.repeat(1500), buttons: [{ data: 'a:1:allow', label: 'Allow once' }] })
    const sends = api.calls.filter(call => call.method === 'sendMessage')
    assert.equal(sends.length, 2)
    for (const call of sends) assert.ok(call.params.text.length <= 4096, call.params.text.length)
    assert.equal(sends[0].params.parse_mode, 'HTML')
    assert.equal(sends[1].params.reply_markup.inline_keyboard[0][0].callback_data, 'a:1:allow')
    handle.stop()
  } finally { await api.close() }
})

test('send and edit preserve query parameters in Telegram HTML links', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const chat = { key: '5' }
  const message = { text: '[docs](https://example.com/?a=1&b=2)' }
  await handle.send(chat, message)
  await handle.edit(chat, 7, message)
  for (const method of ['sendMessage', 'editMessageText']) {
    const { params } = api.calls.find(call => call.method === method)
    assert.equal(params.parse_mode, 'HTML')
    assert.equal(params.text, '<a href="https://example.com/?a=1&amp;b=2">docs</a>')
  }
})

test('a chunk Telegram cannot parse goes again as plain text', async () => {
  const api = await fakeApi()
  try {
    let parsed = false
    api.replies.sendMessage = (params) => {
      if (params.parse_mode === 'HTML' && !parsed) { parsed = true; return { error: 400, description: "Bad Request: can't parse entities" } }
      return { result: { message_id: 7 } }
    }
    const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
    await handle.send({ key: '5' }, { text: '**Run** `**value** < limit` and ``a ` b``' })
    const sends = api.calls.filter(call => call.method === 'sendMessage')
    assert.equal(sends.length, 2)
    assert.equal(sends[0].params.text, '<b>Run</b> <code>**value** &lt; limit</code> and <code>a ` b</code>')
    assert.equal(sends[1].params.parse_mode, undefined, 'resent without a parse mode')
    assert.equal(sends[1].params.text, 'Run **value** < limit and a ` b')
    handle.stop()
  } finally { await api.close() }
})

test('send reaches the next paragraph when an oversized bold line ends in spaces', async (t) => {
  const api = await fakeApi()
  api.replies.sendMessage = params => {
    const visible = params.parse_mode === 'HTML' ? params.text.replace(/<\/?b>/g, '') : params.text
    return visible.trim() === ''
      ? { error: 400, description: 'Bad Request: Text must be non-empty' }
      : { result: { message_id: 7 } }
  }
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const text = '**' + 'x'.repeat(8178) + ' '.repeat(7) + '**\n\nnext'
  await handle.send({ key: '5' }, { text })
  const sends = api.calls.filter(call => call.method === 'sendMessage')
  assert.deepEqual(sends.map(call => call.params.text), [
    '<b>' + 'x'.repeat(4089) + '</b>',
    '<b>' + 'x'.repeat(4089) + '</b>',
    '       next',
  ])
})

test('send reaches the next paragraph when an oversized bold line ends in zero-width spaces', async (t) => {
  const api = await fakeApi()
  api.replies.sendMessage = params => {
    const visible = params.parse_mode === 'HTML' ? params.text.replace(/<\/?b>/g, '') : params.text
    return visible.replaceAll('\u200B', '').trim() === ''
      ? { error: 400, description: 'Bad Request: Text must be non-empty' }
      : { result: { message_id: 7 } }
  }
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const padding = '\u200B'.repeat(7)
  const text = '**' + 'x'.repeat(8178) + padding + '**\n\nnext'
  await handle.send({ key: '5' }, { text })
  const sends = api.calls.filter(call => call.method === 'sendMessage')
  assert.deepEqual(sends.map(call => call.params.text), [
    '<b>' + 'x'.repeat(4089) + '</b>',
    '<b>' + 'x'.repeat(4089) + '</b>',
    padding + 'next',
  ])
})

test('send keeps combining marks with their base and skips mark-only chunks', async (t) => {
  const api = await fakeApi()
  api.replies.sendMessage = params => {
    const visible = params.text.replace(/<\/?b>/g, '').replace(/[\u030A\u0333\u033F]/g, '').trim()
    return visible === ''
      ? { error: 400, description: 'Bad Request: Text must be non-empty' }
      : { result: { message_id: 7 } }
  }
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const marks = '\u030A\u0333\u033F\u030A\u0333\u033F\u030A'
  await handle.send({ key: '5' }, { text: marks })
  assert.equal(api.calls.filter(call => call.method === 'sendMessage').length, 0)
  await handle.send({ key: '5' }, { text: '**' + 'x'.repeat(8178) + marks + '**\n\nnext' })
  const sends = api.calls.filter(call => call.method === 'sendMessage').map(call => call.params.text)
  assert.equal(sends.slice(0, -1).join('').replace(/<\/?b>/g, ''), 'x'.repeat(8178) + marks)
  assert.match(sends.at(-2), new RegExp('x' + marks + '</b>$'))
  assert.equal(sends.at(-1), 'next')
})

test('send delivers a standalone Arabic end-of-ayah mark', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const text = '\u06DD'
  await handle.send({ key: '5' }, { text })
  const sends = api.calls.filter(call => call.method === 'sendMessage')
  assert.deepEqual(sends.map(call => call.params.text), [text])
})

test('send retries every chunk of an oversized formatted line with matching plain text', async (t) => {
  const api = await fakeApi()
  api.replies.sendMessage = params => params.parse_mode === 'HTML'
    ? { error: 400, description: "Bad Request: can't parse entities" }
    : { result: { message_id: 7 } }
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const content = 'x'.repeat(5000)
  await handle.send({ key: '5' }, { text: '**' + content + '**' })
  const sends = api.calls.filter(call => call.method === 'sendMessage').map(call => call.params)
  assert.deepEqual(sends.map(params => [params.parse_mode, params.text]), [
    ['HTML', '<b>' + content.slice(0, 4089) + '</b>'],
    [undefined, content.slice(0, 4089)],
    ['HTML', '<b>' + content.slice(4089) + '</b>'],
    [undefined, content.slice(4089)],
  ])
})

const pointCount = text => Array.from(text).length

// Every opened element in the rendered HTML is closed again by the time the string ends.
const assertBalanced = (html) => {
  const stack = []
  for (const match of html.matchAll(/<\/?(?:pre|code|b|i|a|s)\b[^>]*>/g)) {
    if (match[0].startsWith('</')) assert.equal(stack.pop(), match[0].slice(2, -1).split(' ')[0], `mismatched close in ${html}`)
    else stack.push(match[0].slice(1).split(/[ >]/)[0])
  }
  assert.deepEqual(stack, [], `unclosed elements in ${html}`)
}

test('edit rewrites the chunk the message holds, not the head of the reply', async (t) => {
  // `send` spreads a long reply over several messages and returns the last one's id. An
  // edit that rebuilt the first chunk wrote the head of the reply into that last message,
  // over the tail `send` had put there: the reply then read 1 2 3 1 in its bubbles.
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  let sentCount = 0
  api.replies.sendMessage = () => ({ result: { message_id: 100 + ++sentCount } })
  const text = Array.from({ length: 120 }, (_, index) => `line ${index} ${'z'.repeat(30)}`).join('\n')
  assert.ok(text.length > 4096, `fixture is ${text.length} characters`)
  const { messageId } = await handle.send({ key: '5' }, { text })
  const sends = api.calls.filter(call => call.method === 'sendMessage')
  assert.ok(sends.length > 1, 'the reply spans several messages')
  assert.equal(messageId, 100 + sends.length, 'send returns the id of the last message it posted')
  const heldHtml = sends.at(-1).params.text
  await handle.edit({ key: '5' }, messageId, { text, sentLength: text.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === messageId)
  assert.ok(patch, 'editMessageText called on the message send returned')
  assert.equal(patch.params.text, heldHtml, 'the edit keeps the chunk that message already showed')
  assert.ok(!patch.params.text.startsWith('line 0 '), 'the head of the reply stays in the first message')
})

test('edit without a sent length picks the last chunk, not the head', async (t) => {
  // A caller that cannot say how much of the text is on screen still edits the message
  // `send` returned: the only chunk that id can hold is the last one.
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  let sentCount = 0
  api.replies.sendMessage = () => ({ result: { message_id: 100 + ++sentCount } })
  const text = Array.from({ length: 120 }, (_, index) => `line ${index} ${'z'.repeat(30)}`).join('\n')
  const { messageId } = await handle.send({ key: '5' }, { text })
  const sends = api.calls.filter(call => call.method === 'sendMessage')
  const heldHtml = sends.at(-1).params.text
  for (const sentLength of [undefined, 0, -5, text.length + 500]) {
    api.calls.splice(0)
    await handle.edit({ key: '5' }, messageId, { text, sentLength })
    const patch = api.calls.find(call => call.method === 'editMessageText')
    assert.ok(patch, `editMessageText called for sentLength ${sentLength}`)
    assert.equal(patch.params.text, heldHtml, `sentLength ${sentLength} still rewrites the chunk the message holds`)
  }
})

test('a settled card near the limit keeps its question instead of coming back as the answer alone', async (t) => {
  // Cutting the combined `card + "\n— answer"` text again moved every boundary: a card
  // that nearly filled the message came back as the answer alone, so the question the
  // user approved disappeared. The trim keeps what fits of the chunk the message holds.
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const card = `Which branch?\n${'z'.repeat(4080)}`
  await handle.edit({ key: '5' }, 77, { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 77)
  assert.ok(patch, 'editMessageText called')
  assert.ok(pointCount(patch.params.text) <= 4096, `PATCH is ${pointCount(patch.params.text)} characters`)
  assert.ok(patch.params.text.startsWith('Which branch?'), 'the card keeps its question')
  assert.ok(patch.params.text.includes('zzzz'), 'the card keeps most of its body')
  assert.ok(patch.params.text.endsWith('\n— Yes'), 'the answer is the last thing in the message')
})

test('an escaping-heavy card answers inside the limit without breaking an entity', async (t) => {
  // `<` becomes `&lt;` in the rendered HTML, so a card budget measured on the raw text
  // overflows once it is rendered. The trim has to stay inside the rendered pair, and it
  // must never leave half an entity behind: Telegram rejects `&am` as malformed input.
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const card = `Pick one?\n${'<'.repeat(1020)}`
  await handle.edit({ key: '5' }, 78, { text: `${card}\n— yes yes yes!`, sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 78)
  assert.ok(patch, 'editMessageText called')
  assert.ok(pointCount(patch.params.text) <= 4096, `PATCH is ${pointCount(patch.params.text)} characters`)
  assert.ok(patch.params.text.startsWith('Pick one?'), 'the question stays')
  assert.ok(patch.params.text.endsWith('\n— yes yes yes!'), 'the answer still shows')
  assert.ok(patch.params.text.endsWith('&lt;\n— yes yes yes!'), 'the trim stops on a whole entity')
  assert.equal(patch.params.text.replace(/&(?:amp|lt|gt|quot);/g, '').includes('&'), false, 'no entity is broken by the trim')
})

test('a trim through an element closes it instead of falling back to plain text', async (t) => {
  // A trim through the middle of an `<b>…</b>` pair produces markup Telegram rejects,
  // and the plain-text retry then loses the formatting of the whole message. The trim
  // closes whatever elements the cut leaves open.
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const card = `Approve the deploy?\n${'z'.repeat(4055)}\n**confirm now**`
  await handle.edit({ key: '5' }, 79, { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 79)
  assert.ok(patch, 'editMessageText called')
  assert.ok(pointCount(patch.params.text) <= 4096, `PATCH is ${pointCount(patch.params.text)} characters`)
  assert.equal(patch.params.parse_mode, 'HTML')
  assert.ok(patch.params.text.startsWith('Approve the deploy?'), 'the question stays')
  assert.ok(patch.params.text.includes('<b>confirm'), 'the bold the trim lands in is kept')
  assert.ok(patch.params.text.endsWith('\n— Yes'), 'the answer still shows')
  assertBalanced(patch.params.text)
})

test('a fenced card near the limit closes its code block instead of swallowing the answer', async (t) => {
  // The reserved room for the answer cuts inside the card's trailing code block. A
  // markdown platform would render the answer as code there; Telegram's trim closes the
  // `<pre>` instead, so the answer lands outside the block as its own line.
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const prose = 'Run it?\n' + 'z'.repeat(3897)
  const fenced = '\n```sh\n' + 'git status && ' + 'y'.repeat(120) + '\n```'
  const card = prose + fenced
  const answer = '\n— ' + 'yes '.repeat(25)
  await handle.edit({ key: '5' }, 80, { text: `${card}${answer}`, sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 80)
  assert.ok(patch, 'editMessageText called')
  assert.ok(pointCount(patch.params.text) <= 4096, `PATCH is ${pointCount(patch.params.text)} characters`)
  assert.ok(patch.params.text.startsWith('Run it?'), 'the question stays')
  assert.ok(patch.params.text.includes('git status'), 'the command the card asks about stays')
  assert.ok(patch.params.text.includes('— yes yes'), 'the answer shows')
  assertBalanced(patch.params.text)
  assert.ok(patch.params.text.indexOf('</pre>') < patch.params.text.indexOf('— yes'), 'the block is closed before the answer')
})

test('a long answer never sends an edit over the single-message limit and preserves its full trailing suffix', async (t) => {
  // Telegram rejects an over-limit edit permanently, and `settledEdits` has already
  // marked the card edited, so the old card with its buttons would stay on screen with
  // no retry. An answer longer than a message keeps the full trailing single-message
  // suffix (matching Discord/Feishu) rather than collapsing 4097 chars to 1 char.
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const card = 'Which branch?'
  const answer = `— ${'a'.repeat(4094)}Z`
  await handle.edit({ key: '5' }, 81, { text: `${card}\n${answer}`, sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 81)
  assert.ok(patch, 'editMessageText called')
  assert.equal(pointCount(patch.params.text), 4096, 'keeps the full 4096-code-point suffix of the over-limit answer')
  assert.ok(patch.params.text.endsWith('a'.repeat(40) + 'Z'), 'the end of the answer is what the edit carries')
  assertBalanced(patch.params.text)
})

for (const suffix of ['', '.', ' DONE']) {
  test(`an edit keeps an oversized grapheme with trailing text ${JSON.stringify(suffix)}`, async (t) => {
    const api = await fakeApi()
    api.replies.editMessageText = params => params.parse_mode === 'HTML'
      ? { error: 400, description: "Bad Request: can't parse entities" }
      : { result: { message_id: params.message_id } }
    const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
    t.after(async () => { handle.stop(); await api.close() })
    const card = 'Which branch?'
    const answer = '— Saved ' + '👩\u200D'.repeat(2500) + '💻' + suffix
    await handle.edit({ key: '5' }, 7, { text: card + '\n' + answer, sentLength: card.length })
    const edits = api.calls.filter(call => call.method === 'editMessageText')
    const expected = Array.from(answer).slice(-4096).join('')
    assert.deepEqual(edits.map(call => call.params.parse_mode), ['HTML', undefined])
    for (const call of edits) {
      assert.equal(pointCount(call.params.text), 4096, `text was ${JSON.stringify(call.params.text.slice(-20))}`)
      assert.equal(call.params.text, expected)
    }
  })
}

test('over-limit formatted or escaped answers emit valid HTML and non-empty plain-text fallback', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  let calls = 0
  api.replies.editMessageText = (params) => {
    calls += 1
    if (params.parse_mode === 'HTML' && calls === 1) {
      return { error: 400, description: "Bad Request: can't parse entities" }
    }
    return { result: { message_id: params.message_id } }
  }

  // Case 1: bold markdown pushes rendered HTML past 4096 while plain text is 4094.
  const card = 'Which branch?'
  const boldAnswer = `— **${'a'.repeat(4092)}**`
  await handle.edit({ key: '5' }, 82, { text: `${card}\n${boldAnswer}`, sentLength: card.length })
  const boldCalls = api.calls.filter(call => call.method === 'editMessageText' && call.params.message_id === 82)
  assert.equal(boldCalls.length, 2, 'HTML attempt followed by plain-text fallback')
  assert.ok(pointCount(boldCalls[0].params.text) <= 4096)
  assertBalanced(boldCalls[0].params.text)
  assert.ok(!boldCalls[0].params.text.includes('</b>'), 'must not leave an orphan closing bold tag')
  assert.equal(boldCalls[1].params.parse_mode, undefined)
  assert.ok(pointCount(boldCalls[1].params.text) > 4000 && pointCount(boldCalls[1].params.text) <= 4096, 'plain-text fallback keeps the answer instead of dropping it')

  // Case 2: HTML entity expansion (`<` -> `&lt;`) pushes rendered HTML past 4096.
  const ltAnswer = `— ${'<'.repeat(1200)}`
  await handle.edit({ key: '5' }, 83, { text: `${card}\n${ltAnswer}`, sentLength: card.length })
  const ltPatch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 83)
  assert.ok(ltPatch, 'editMessageText called for entity-heavy answer')
  assert.ok(pointCount(ltPatch.params.text.replaceAll('&lt;', '<')) <= 4096)
  assert.ok(!/(^|[^&])(?:amp|lt|gt|quot);/.test(ltPatch.params.text), 'must not split HTML entities at the cut boundary')
  assert.equal(ltPatch.params.text.match(/&lt;/g)?.length, 1200, 'keeps the whole answer with intact &lt; entities')

  // Case 3: over-limit astral emoji answer counts code points (1 per emoji, not 2 UTF-16 units).
  const emojiAnswer = `— ${'😀'.repeat(4097)}`
  await handle.edit({ key: '5' }, 85, { text: `${card}\n${emojiAnswer}`, sentLength: card.length })
  const emojiPatch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 85)
  assert.ok(emojiPatch, 'editMessageText called for over-limit emoji answer')
  assert.equal(pointCount(emojiPatch.params.text), 4096, 'keeps full 4096 emoji code points instead of halving to 2048')

  // Case 4: short answer padded with >4096 trailing spaces trims trailing whitespace rather than sending blank spaces.
  const paddedAnswer = `— Saved${' '.repeat(4096)}`
  await handle.edit({ key: '5' }, 87, { text: `${card}\n${paddedAnswer}`, sentLength: card.length })
  const paddedPatch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 87)
  assert.ok(paddedPatch, 'editMessageText called for whitespace-padded answer')
  assert.equal(paddedPatch.params.text, '— Saved', 'recovers non-blank answer instead of sending 4096 spaces')

  const invisibleAnswer = `— Saved${'\u200B'.repeat(4096)}`
  await handle.edit({ key: '5' }, 88, { text: `${card}\n${invisibleAnswer}`, sentLength: card.length })
  const invisiblePatch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 88)
  assert.equal(invisiblePatch?.params.text, '— Saved', 'recovers non-blank answer instead of sending only zero-width spaces')
})

test('an edit budgets escaped entities by decoded code points', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const card = 'Which branch?'
  const emoji = '👩\u200D'.repeat(2044) + '💻'
  for (const [id, suffix] of [[1, ' &ok'], [2, ' xok']]) {
    const answer = '— Saved ' + emoji + suffix
    await handle.edit({ key: '5' }, id, { text: card + '\n' + answer, sentLength: card.length })
    const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === id)
    const expected = Array.from(answer).slice(-4096).join('')
    assert.equal(pointCount(patch.params.text.replaceAll('&amp;', '&')), 4096)
    assert.equal(patch.params.text, expected.replaceAll('&', '&amp;'))
  }
})

test('edits without a sent length keep the end of a line split across messages', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const text = 'x'.repeat(4090) + 'FINAL-MARKER'
  for (const [id, sentLength] of [[1, undefined], [2, 0]]) {
    await handle.edit({ key: '5' }, id, { text, sentLength })
    const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === id)
    assert.equal(patch.params.text.length, 4096)
    assert.ok(patch.params.text.endsWith('FINAL-MARKER'))
  }
})

test('edit preserves an England flag when removing over-limit padding', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const card = 'Which branch?'
  const answer = '— Saved \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
  await handle.edit({ key: '5' }, 89, { text: card + '\n' + answer + ' '.repeat(4096), sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText')
  assert.deepEqual(Array.from(patch.params.text), Array.from(answer))

  const flag = answer.slice('— Saved '.length)
  const suffix = 'x'.repeat(4095)
  await handle.edit({ key: '5' }, 90, { text: card + '\n' + flag + suffix, sentLength: card.length })
  assert.equal(api.calls.find(call => call.params.message_id === 90).params.text, suffix)

  const prefix = 'x'.repeat(4089)
  const flaggedCard = prefix + flag
  api.replies.editMessageText = params => params.parse_mode === 'HTML'
    ? { error: 400, description: "Bad Request: can't parse entities" }
    : { result: { message_id: params.message_id } }
  await handle.edit({ key: '5' }, 91, { text: flaggedCard + '\nSaved', sentLength: flaggedCard.length })
  assert.deepEqual(api.calls.filter(call => call.params.message_id === 91).map(call => call.params.text), [
    prefix + '\nSaved',
    prefix + '\nSaved',
  ])
})

test('trimming a formatted card down to tag-only budget strips empty tags without a stray leading newline', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const card = '**bold**'
  // Leave roomHtml = 7 (enough only for `<b></b>`, zero content).
  const answer = `— ${'x'.repeat(4086)}`
  await handle.edit({ key: '5' }, 84, { text: `${card}\n${answer}`, sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 84)
  assert.ok(patch, 'editMessageText called')
  assert.ok(pointCount(patch.params.text) <= 4096)
  assert.ok(!patch.params.text.startsWith('<b></b>'), 'empty tag wrapper is stripped')
  assert.ok(!patch.params.text.startsWith('\n'), 'no stray leading newline when head trims to empty')
  assert.ok(patch.params.text.startsWith('— xxx'), 'starts directly with the answer')

  // Nested `<pre><code></code></pre>` when budget is 24 code points is also stripped cleanly.
  const fencedCard = '```\nabc\n```'
  const nestedAnswer = `— ${'x'.repeat(4069)}`
  await handle.edit({ key: '5' }, 86, { text: `${fencedCard}\n${nestedAnswer}`, sentLength: fencedCard.length })
  const nestedPatch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 86)
  assert.ok(nestedPatch, 'editMessageText called for nested empty-tag card')
  assert.ok(pointCount(nestedPatch.params.text) <= 4096)
  assert.ok(!nestedPatch.params.text.includes('<pre>'), 'nested empty <pre><code></code></pre> is stripped')
  assert.ok(!nestedPatch.params.text.startsWith('\n'), 'no stray leading newline after nested strip')
})

test('a settled multi-message card edits its last chunk, not the head of the card', async (t) => {
  // The card itself was too long for one message: `send` posted several and returned the
  // last one's id. The settle edit must rewrite that message's own chunk — trimmed for
  // the answer — and never the head of the card.
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  let sentCount = 0
  api.replies.sendMessage = () => ({ result: { message_id: 100 + ++sentCount } })
  const card = Array.from({ length: 120 }, (_, index) => `line ${index} ${'z'.repeat(30)}`).join('\n')
  const { messageId } = await handle.send({ key: '5' }, { text: card })
  const sends = api.calls.filter(call => call.method === 'sendMessage')
  assert.ok(sends.length > 1, 'the card spans several messages')
  await handle.edit({ key: '5' }, messageId, { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === messageId)
  assert.ok(patch, 'editMessageText called on the message send returned')
  assert.ok(pointCount(patch.params.text) <= 4096, `PATCH is ${pointCount(patch.params.text)} characters`)
  assert.ok(patch.params.text.endsWith('\n— Yes'), 'the answer is the last thing in the message')
  assert.ok(patch.params.text.includes('line 119'), 'the tail of the card is what the edit shows')
  assert.ok(!patch.params.text.startsWith('line 0 '), 'the head of the card stays in the first message')
})

test('a settled edit drops the buttons and keeps the inline keyboard shape', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  await handle.edit({ key: '5' }, 82, { text: 'Which branch?\n— Yes' })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 82)
  assert.ok(patch, 'editMessageText called')
  assert.deepEqual(patch.params.reply_markup, { inline_keyboard: [] }, 'an edit without buttons clears the keyboard')
})

test('an edit Telegram cannot parse retries the same chunk as plain text', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  api.replies.editMessageText = (params) => params.parse_mode === 'HTML'
    ? { error: 400, description: "Bad Request: can't parse entities" }
    : { result: true }
  const card = '**Deploy** `run < now`'
  await handle.edit({ key: '5' }, 83, { text: `${card}\n— Yes`, sentLength: card.length })
  const edits = api.calls.filter(call => call.method === 'editMessageText')
  assert.equal(edits.length, 2)
  assert.equal(edits[0].params.parse_mode, 'HTML')
  assert.equal(edits[0].params.text, '<b>Deploy</b> <code>run &lt; now</code>\n— Yes', 'the HTML form of the same chunk')
  assert.equal(edits[1].params.parse_mode, undefined, 'resent without a parse mode')
  assert.equal(edits[1].params.text, 'Deploy run < now\n— Yes', 'the plain form of the same chunk')
  assert.equal(edits[1].params.reply_markup.inline_keyboard.length, 0)
})

test('the trim never splits an astral character', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  const card = `Pick one:\n${'\u{1F600}'.repeat(4085)}`
  await handle.edit({ key: '5' }, 84, { text: `${card}\n— Yes`, sentLength: card.length })
  const patch = api.calls.find(call => call.method === 'editMessageText' && call.params.message_id === 84)
  assert.ok(patch, 'editMessageText called')
  assert.ok(pointCount(patch.params.text) <= 4096, `PATCH is ${pointCount(patch.params.text)} characters`)
  assert.ok(patch.params.text.endsWith('\n— Yes'), 'the answer is the last thing in the message')
  const kept = patch.params.text.slice(0, -'\n— Yes'.length)
  assert.ok(!/[\uD800-\uDBFF]$/.test(kept), 'no lone high surrogate before the answer')
  assert.ok(kept.includes('\u{1F600}'), 'the emoji the card held stay intact')
})

test('Telegram keeps file link destinations in HTML and in the plain-text retry', async (t) => {
  const api = await fakeApi()
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })
  api.replies.sendMessage = ({ parse_mode }) => parse_mode === 'HTML'
    ? { error: 400, description: "Bad Request: can't parse entities" }
    : { result: { message_id: 7 } }
  const url = 'https://example.invalid/project/__init__.py'
  await handle.send({ key: '5' }, { text: '*Open* [**module**](' + url + ')' })
  const sends = api.calls.filter(call => call.method === 'sendMessage')
  assert.deepEqual(sends.map(({ params }) => [params.parse_mode, params.text]), [
    ['HTML', '<i>Open</i> <a href="' + url + '"><b>module</b></a>'],
    [undefined, 'Open module (' + url + ')'],
  ])
})

test('429 is honored with retry_after and webhook 409 becomes an immediate status error', async () => {
  const api = await fakeApi()
  try {
    let hits = 0
    api.replies.getUpdates = () => {
      hits += 1
      return hits === 1
        ? { error: 429, description: 'Too Many', parameters: { retry_after: 0 } }
        : { error: 409, description: "Conflict: can't use getUpdates method while webhook is active" }
    }
    const statuses = []
    const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
    await until(() => statuses.some(next => next.state === 'error' && /webhook or another program/i.test(next.error ?? '')))
    handle.stop()
  } finally { await api.close() }
})

test('stop ends a long poll promptly, and a send in flight does not kill it', async () => {
  const api = await fakeApi()
  api.holdPoll = true
  const handle = telegram.connect({ token: 'tok' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  await until(() => api.calls.some(call => call.method === 'getUpdates'))
  // A send while the poll waits goes on its own controller; the poll stays.
  await handle.send({ key: '1', kind: 'direct' }, { text: 'hi' })
  assert.ok(api.calls.some(call => call.method === 'sendMessage'))
  assert.equal(api.heldPoll.length, 1)
  const before = api.calls.length
  await handle.stop()
  await new Promise(done => setTimeout(done, 150))
  assert.equal(api.calls.length, before, 'stop aborts the poll instead of retrying')
  await api.close()
})

test('a network failure before the first reply is retried until the Bot API answers (#1119)', async (t) => {
  const api = await fakeApi()
  const statuses = []
  const base = env(api.api)
  let down = true
  let requests = 0
  const fetch = async (...args) => {
    requests += 1
    if (down) throw new TypeError('fetch failed')
    return base.fetch(...args)
  }
  const handle = telegram.connect({ token: 'TOKEN' }, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(async () => { handle.stop(); await api.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  const tried = requests
  down = false
  await until(() => statuses.some(status => status.state === 'ready'))
  assert.ok(requests > tried, 'a new request went out after the failure')
  assert.equal(api.calls.filter(call => call.method === 'getMe').length, 1)
})

test('a refused token stops at once instead of retrying (#1119)', async (t) => {
  const api = await fakeApi()
  api.replies.getMe = () => ({ error: 401, description: 'Unauthorized' })
  const statuses = []
  const handle = telegram.connect({ token: 'bad' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(async () => { handle.stop(); await api.close() })
  await until(() => statuses.some(status => status.state === 'error'))
  await new Promise(done => setTimeout(done, 400))
  assert.equal(api.calls.filter(call => call.method === 'getMe').length, 1, 'a refused token is not retried')
})

test('a drop after getMe succeeds is retried, not reported as an error (#1119)', async (t) => {
  const api = await fakeApi()
  const statuses = []
  const base = env(api.api)
  let down = true
  let polls = 0
  const fetch = async (url, ...rest) => {
    if (String(url).includes('/getUpdates')) {
      polls += 1
      if (down) throw new TypeError('fetch failed')
    }
    return base.fetch(url, ...rest)
  }
  const handle = telegram.connect({ token: 'TOKEN' }, { ...base, fetch }, { onMessage: () => {}, onAction: () => {}, onStatus: next => statuses.push(next) })
  t.after(async () => { handle.stop(); await api.close() })
  const failed = await until(() => statuses.find(status => status.state === 'retrying'))
  assert.match(failed.error, /fetch failed/)
  assert.ok(statuses.indexOf(failed) > statuses.findIndex(status => status.state === 'ready'), 'getMe already made the connection ready')
  down = false
  const ready = await until(() => statuses.slice(statuses.indexOf(failed) + 1).find(status => status.state === 'ready'))
  assert.ok(ready !== undefined, 'polling became ready again after the retry')
  assert.equal(api.calls.filter(call => call.method === 'getMe').length, 1, 'the identity is not fetched again')
  assert.ok(polls >= 2, 'a new long poll went out after the failure')
  assert.equal(statuses.filter(status => status.state === 'error').length, 0, 'a network drop is not shown as an error while it retries')
})

test('video, animation and video_note are fetched and passed as files (#1603)', async (t) => {
  const api = await fakeApi()
  const got = { messages: [] }
  api.replies.getFile = ({ file_id }) => {
    if (file_id === 'v1') return { result: { file_id, file_path: 'videos/clip.mp4' } }
    if (file_id === 'a1') return { result: { file_id, file_path: 'animations/loop.mp4' } }
    if (file_id === 'vn1') return { result: { file_id, file_path: 'video_notes/round.mp4' } }
    return { result: { file_id, file_path: 'photos/p1.jpg' } }
  }
  api.files['videos/clip.mp4'] = Buffer.from('video-bytes')
  api.files['animations/loop.mp4'] = Buffer.from('anim-bytes')
  api.files['video_notes/round.mp4'] = Buffer.from('note-bytes')
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), {
    onMessage: msg => got.messages.push(msg),
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push({
    update_id: 10,
    message: { message_id: 21, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, video: { file_id: 'v1', file_name: 'clip.mp4', file_size: 11 } },
  })
  api.updates.push({
    update_id: 11,
    message: {
      message_id: 22,
      chat: { id: 5, type: 'private' },
      from: { id: 9, first_name: 'Ann' },
      // Telegram populates document alongside animation for backward compatibility.
      animation: { file_id: 'a1', file_name: 'loop.mp4', file_size: 10 },
      document: { file_id: 'a1', file_name: 'loop.mp4', file_size: 10 },
    },
  })
  api.updates.push({
    update_id: 12,
    message: { message_id: 23, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, video_note: { file_id: 'vn1', file_size: 10 } },
  })
  await until(() => got.messages.length >= 3)
  const [vid, anim, vnote] = got.messages
  assert.equal(vid.files.length, 1)
  assert.equal(vid.files[0].name, 'clip.mp4')
  assert.deepEqual(Buffer.from(vid.files[0].data), Buffer.from('video-bytes'))
  assert.equal(anim.files.length, 1)
  assert.equal(anim.files[0].name, 'loop.mp4')
  assert.deepEqual(Buffer.from(anim.files[0].data), Buffer.from('anim-bytes'))
  assert.equal(api.calls.filter(call => call.method === 'getFile' && call.params.file_id === 'a1').length, 1, 'animation is fetched once even when document is also set')
  assert.equal(vnote.files.length, 1)
  assert.equal(vnote.files[0].name, 'round.mp4')
  assert.deepEqual(Buffer.from(vnote.files[0].data), Buffer.from('note-bytes'))
})

test('over-20MB files and download failures produce a note instead of dropping silently (#1603)', async (t) => {
  const api = await fakeApi()
  const got = { messages: [] }
  const cloudBase = env(api.api)
  const cloudEnv = {
    ...cloudBase,
    config: {},
    fetch: (url, init) => cloudBase.fetch(String(url).replace('https://api.telegram.org', api.api), init),
  }
  api.replies.getFile = ({ file_id }) => {
    if (file_id === 'too-big-unknown') return { error: 400, description: 'Bad Request: file is too big' }
    return { result: { file_id, file_path: 'photos/missing.jpg' } }
  }
  const handle = telegram.connect({ token: 'TOKEN' }, cloudEnv, {
    onMessage: msg => got.messages.push(msg),
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push({
    update_id: 20,
    message: { message_id: 31, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, video: { file_id: 'big-vid', file_name: 'movie.mp4', file_size: 25 * 1024 * 1024 } },
  })
  api.updates.push({
    update_id: 21,
    message: { message_id: 32, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, caption: 'check this', document: { file_id: 'too-big-unknown', file_name: 'archive.zip' } },
  })
  api.updates.push({
    update_id: 22,
    message: { message_id: 33, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, photo: [{ file_id: 'missing-photo', file_size: 500 }] },
  })
  await until(() => got.messages.length >= 3)
  const [bigVid, bigDoc, missingPhoto] = got.messages
  assert.equal(bigVid.files.length, 0)
  assert.match(bigVid.text, /movie\.mp4/)
  assert.match(bigVid.text, /20 MB/)
  assert.equal(api.calls.some(call => call.method === 'getFile' && call.params.file_id === 'big-vid'), false, 'cloud API skips getFile when file_size exceeds 20 MB')
  assert.equal(bigDoc.files.length, 0)
  assert.match(bigDoc.text, /^check this\n/)
  assert.match(bigDoc.text, /archive\.zip/)
  assert.match(bigDoc.text, /20 MB/)
  assert.equal(missingPhoto.images.length, 0)
  assert.match(missingPhoto.text, /photo/i)
  assert.match(missingPhoto.text, /404/)
})

test('custom Bot API server is not restricted by the 20 MB cloud pre-check (#1603)', async (t) => {
  const api = await fakeApi()
  const got = { messages: [] }
  api.replies.getFile = ({ file_id }) => ({ result: { file_id, file_path: 'videos/large.mp4' } })
  api.files['videos/large.mp4'] = Buffer.from('local-server-video')
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), {
    onMessage: msg => got.messages.push(msg),
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push({
    update_id: 25,
    message: { message_id: 35, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, video: { file_id: 'local-big', file_name: 'large.mp4', file_size: 25 * 1024 * 1024 } },
  })
  await until(() => got.messages.length >= 1)
  assert.equal(got.messages[0].files.length, 1)
  assert.equal(got.messages[0].files[0].name, 'large.mp4')
  assert.deepEqual(Buffer.from(got.messages[0].files[0].data), Buffer.from('local-server-video'))
  assert.equal(got.messages[0].text, '')
})

test('IM runtime forwards captionless video and notifies Bot when >20MB Telegram file fails (#1603)', async (t) => {
  const api = await fakeApi()
  const home = mkdtempSync(join(tmpdir(), 'dsb-tg-e2e-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))
  const prompts = []
  const uploads = []
  const ctx = fakeContext({
    services: {
      fileUploads: {
        async uploadStream({ sessionId, data, name }) {
          const chunks = []
          for await (const chunk of data) chunks.push(chunk)
          uploads.push({ sessionId, name, bytes: Buffer.concat(chunks) })
          return { receiptId: `rcpt-${uploads.length}` }
        },
      },
    },
  })
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      const promptEvents = []
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined, promptEvents, snapshotEvents() { return [...this.promptEvents] } },
        followup() {},
        cancel() {},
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
        // Record the admission on the receiving session the way a live DSH
        // Session exposes it, so confirmSessionFlushed verifies durability.
        agentOf(request.sessionId).session.promptEvents.push({
          type: 'user/message',
          data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } },
        })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const ctxGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : ctxGet(name))
  const rt = createRuntime(ctx, { home })
  rt.config.im = { telegram: { api: api.api } }
  t.after(async () => {
    await ctx.dispose()
    await api.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  api.replies.getFile = ({ file_id }) => {
    if (file_id === 'v-ok') return { result: { file_id, file_path: 'videos/demo.mp4' } }
    if (file_id === 'doc-big') return { error: 400, description: 'Bad Request: file is too big' }
    return { result: { file_id, file_path: 'photos/p1.jpg' } }
  }
  api.files['videos/demo.mp4'] = Buffer.from('mp4-payload')
  const conn = await rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'TOKEN' } })
  rt.state.im.connections[conn.id].paired.push({ id: '9', name: '@ann', at: 1 })
  await rt.save()
  await until(() => rt.imStatusView()[conn.id]?.state === 'ready')

  api.updates.push({
    update_id: 30,
    message: { message_id: 41, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann', username: 'ann' }, video: { file_id: 'v-ok', file_name: 'demo.mp4', file_size: 11 } },
  })
  api.updates.push({
    update_id: 31,
    message: { message_id: 42, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann', username: 'ann' }, document: { file_id: 'doc-big', file_name: 'huge.tar.gz', file_size: 25 * 1024 * 1024 } },
  })

  await until(() => prompts.length >= 2)
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].name, 'demo.mp4')
  assert.deepEqual(uploads[0].bytes, Buffer.from('mp4-payload'))
  assert.deepEqual(prompts[0].content, [{ type: 'file', receiptId: 'rcpt-1' }])
  assert.equal(prompts[1].content.length, 1)
  assert.equal(prompts[1].content[0].type, 'text')
  assert.match(prompts[1].content[0].text, /huge\.tar\.gz/)
  assert.match(prompts[1].content[0].text, /20 MB/)
})

test('an unaddressed group photo whose download keeps failing does not hold back later messages', async (t) => {
  const api = await fakeApi()
  const got = []
  const sent = [
    { update_id: 1, message: { message_id: 21, chat: { id: -8, type: 'supergroup', title: 'Crew' }, from: { id: 9, first_name: 'Ann' }, caption: 'holiday', photo: [{ file_id: 'p', file_size: 10 }] } },
    { update_id: 2, message: { message_id: 22, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, text: 'are you there?' } },
  ]
  // Honours the offset like the real Bot API: an update not yet confirmed comes back.
  api.replies.getUpdates = params => ({ result: sent.filter(update => update.update_id >= (params.offset ?? 0)) })
  const base = env(api.api)
  const fetch = async (url, ...rest) => (String(url).includes('/file/bot') ? new Response('', { status: 502 }) : base.fetch(url, ...rest))
  const handle = telegram.connect({ token: 'TOKEN' }, { ...base, fetch, log: { warn: () => {} } }, {
    onMessage: msg => { got.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  // The host drops a group message that does not address the Bot, so its photo is
  // never needed and a failing download must not stall the queue behind it.
  const dm = await until(() => got.find(msg => msg.chat.kind === 'direct'))
  assert.equal(dm.text, 'are you there?')
  const group = got.find(msg => msg.chat.kind === 'group')
  assert.equal(group.mentioned, false)
  assert.equal(group.text, 'holiday')
  assert.deepEqual(group.images, [])
  assert.equal(api.calls.some(call => call.method === 'getFile'), false)
})

test('Telegram Forum Topics encode chat_id:thread_id, route outbound thread_id (omitting edit), and exclude forum_topic_created from mentions/quotes (#1373)', async (t) => {
  assert.equal(telegram.quote, true)
  assert.equal(telegram.imageMaxBytes, 10 * 1024 * 1024)
  assert.equal(telegram.fileMaxBytes, 50 * 1024 * 1024)
  const api = await fakeApi()
  const got = []
  const actions = []
  let seq = 100
  api.replies.sendMessage = () => ({ result: { message_id: ++seq } })
  api.replies.sendDocument = () => ({ result: { message_id: ++seq } })
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), {
    onMessage: msg => got.push(msg),
    onAction: action => actions.push(action),
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })

  // A casual topic message whose reply_to_message is the synthetic forum_topic_created
  // event authored by the bot must NOT trigger a false mention or quote.
  api.updates.push({
    update_id: 1,
    message: {
      message_id: 50,
      is_topic_message: true,
      message_thread_id: 42,
      chat: { id: -100123, type: 'supergroup', title: 'Forum' },
      from: { id: 9, first_name: 'Ann' },
      text: 'just chatting in topic',
      reply_to_message: {
        message_id: 42,
        from: { id: 7, is_bot: true, username: 'fakebot' },
        forum_topic_created: { name: 'Build' },
      },
    },
  })
  // A real quoted reply inside the topic addressing @FAKEBOT (case-insensitive)
  api.updates.push({
    update_id: 2,
    message: {
      message_id: 51,
      is_topic_message: true,
      message_thread_id: 42,
      chat: { id: -100123, type: 'supergroup', title: 'Forum' },
      from: { id: 9, first_name: 'Ann' },
      text: '@FAKEBOT explain this',
      entities: [{ type: 'mention', offset: 0, length: 8 }],
      reply_to_message: { message_id: 49, text: 'earlier context' },
      quote: { text: 'selected snippet' },
    },
  })
  // Callback query inside a topic preserves the topic key
  api.updates.push({
    update_id: 3,
    callback_query: {
      id: 'cq-topic',
      from: { id: 9, first_name: 'Ann' },
      data: 'ok',
      message: {
        message_id: 51,
        is_topic_message: true,
        message_thread_id: 42,
        chat: { id: -100123, type: 'supergroup', title: 'Forum' },
      },
    },
  })

  await until(() => got.length === 2 && actions.length === 1)
  assert.equal(got[0].chat.key, '-100123:42')
  assert.equal(got[0].mentioned, false, 'forum_topic_created must not falsely trigger mention')
  assert.equal(got[0].quote, undefined, 'forum_topic_created must not emit quote')

  assert.equal(got[1].chat.key, '-100123:42')
  assert.equal(got[1].mentioned, true, 'case-insensitive @FAKEBOT triggers mention')
  assert.equal(got[1].text, 'explain this', 'case-insensitive @FAKEBOT is stripped')
  assert.deepEqual(got[1].quote, { ids: ['49'], text: 'selected snippet' })
  assert.equal(actions[0].chat.key, '-100123:42')

  // Outbound send, sendFile, typing carry message_thread_id; edit omits it.
  const sent = await handle.send({ key: '-100123:42', kind: 'group' }, { text: 'hello topic' })
  assert.equal(sent.messageId, 101)
  assert.deepEqual(sent.parts, [{ ids: ['101'], text: 'hello topic' }])
  const sendCall = api.calls.find(c => c.method === 'sendMessage')
  assert.equal(sendCall.params.chat_id, '-100123')
  assert.equal(sendCall.params.message_thread_id, 42)

  await handle.typing({ key: '-100123:42', kind: 'group' })
  const typingCall = api.calls.find(c => c.method === 'sendChatAction')
  assert.equal(typingCall.params.chat_id, '-100123')
  assert.equal(typingCall.params.message_thread_id, 42)

  await handle.edit({ key: '-100123:42', kind: 'group' }, 101, { text: 'updated' })
  const editCall = api.calls.find(c => c.method === 'editMessageText')
  assert.equal(editCall.params.chat_id, '-100123')
  assert.equal(editCall.params.message_thread_id, undefined, 'editMessageText omits message_thread_id')
})

test('Telegram sendFile uploads multipart via sendDocument with sanitized filename and enforces size/empty caps (#1373)', async (t) => {
  const received = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      const method = req.url.split('/').pop()
      received.push({ method, buf: buf.toString('latin1') })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (method === 'getMe') { res.end(JSON.stringify({ ok: true, result: { id: 7, username: 'fakebot' } })); return }
      if (method === 'getUpdates') { res.end(JSON.stringify({ ok: true, result: [] })); return }
      res.end(JSON.stringify({ ok: true, result: { message_id: 555 } }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const apiUrl = `http://127.0.0.1:${server.address().port}`
  const handle = telegram.connect({ token: 'TOKEN' }, env(apiUrl), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); server.closeAllConnections?.(); await new Promise(done => server.close(done)) })

  const sent = await handle.sendFile({ key: '-100:9', kind: 'group' }, {
    name: '../../notes\r\n.pdf',
    data: Buffer.from('%PDF-1.4'),
    mediaType: 'application/pdf',
  })
  assert.equal(sent.messageId, 555)
  const doc = received.find(r => r.method === 'sendDocument')
  assert.ok(doc, 'sendDocument called')
  assert.ok(doc.buf.includes('filename="notes.pdf"'), 'filename is sanitized in multipart form')
  assert.ok(doc.buf.includes('name="message_thread_id"\r\n\r\n9'), 'forum topic message_thread_id included in multipart form')

  await assert.rejects(() => handle.sendFile({ key: '5', kind: 'direct' }, { name: 'empty.pdf', data: Buffer.alloc(0) }), err => err.permanent === true)
  await assert.rejects(() => handle.sendFile({ key: '5', kind: 'direct' }, { name: 'huge.bin', data: Buffer.alloc(telegram.fileMaxBytes + 1) }), err => err.permanent === true)
})

test('Telegram multi-chunk send resumes without duplicating earlier chunks on retry and reports partial parts on error', async (t) => {
  const api = await fakeApi()
  let attempts = 0
  api.replies.sendMessage = () => {
    attempts += 1
    if (attempts === 2) return { error: 502, description: 'Bad Gateway' }
    return { result: { message_id: 200 + attempts } }
  }
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(async () => { handle.stop(); await api.close() })

  const msg = { text: 'word '.repeat(1200) } // 2 chunks
  let firstErr
  try {
    await handle.send({ key: '5', kind: 'direct' }, msg)
  } catch (error) {
    firstErr = error
  }
  assert.ok(firstErr, 'second chunk failure throws')
  assert.equal(firstErr.parts?.length, 1, 'delivered chunk 1 is exposed on error.parts for quote memory')
  assert.deepEqual(firstErr.parts[0].ids, ['201'])

  const retried = await handle.send({ key: '5', kind: 'direct' }, msg)
  const sends = api.calls.filter(c => c.method === 'sendMessage')
  assert.equal(sends.length, 3, 'retry sends only chunk 2 (1 ok + 1 failed + 1 retry), never duplicating chunk 1')
  assert.equal(retried.messageId, 203)
  assert.equal(retried.parts.length, 2)
})

test('Telegram non-webhook 409 retries transiently and recovers, or fails permanently after conflictTimeoutMs', async (t) => {
  // Case 1: transient 409 recovers
  const api1 = await fakeApi()
  let hits = 0
  api1.replies.getUpdates = () => {
    hits += 1
    if (hits <= 2) return { error: 409, description: 'Conflict: terminated by other getUpdates request' }
    return { result: [] }
  }
  const statuses1 = []
  const h1 = telegram.connect({ token: 'TOKEN' }, env(api1.api), {
    onMessage: () => {}, onAction: () => {}, onStatus: s => statuses1.push(s),
  })
  t.after(async () => { h1.stop(); await api1.close() })
  await until(() => hits >= 3 && statuses1.at(-1)?.state === 'ready')
  assert.ok(statuses1.some(s => s.state === 'retrying'), 'non-webhook 409 enters retrying')
  assert.equal(statuses1.some(s => s.state === 'error'), false, 'transient 409 recovers without permanent error')

  // Case 2: persistent non-webhook 409 fails permanently once conflictTimeoutMs elapses
  const api2 = await fakeApi()
  api2.replies.getUpdates = () => ({ error: 409, description: 'Conflict: terminated by other getUpdates request' })
  const statuses2 = []
  const h2 = telegram.connect({ token: 'TOKEN' }, { ...env(api2.api), config: { api: api2.api, conflictTimeoutMs: 120 } }, {
    onMessage: () => {}, onAction: () => {}, onStatus: s => statuses2.push(s),
  })
  t.after(async () => { h2.stop(); await api2.close() })
  await until(() => statuses2.some(s => s.state === 'error'))
  assert.ok(statuses2.some(s => s.state === 'retrying'))
  assert.match(statuses2.find(s => s.state === 'error')?.error ?? '', /webhook or another program/i)
})

test('Telegram delivery HTTP 200 stalled body throws unknown while non-2xx stalled body preserves status/permanent/retryAfter', async (t) => {
  const stalledSockets = new Set()
  let mode = 'ok200'
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const method = req.url.split('/').pop()
      if (method === 'getMe') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: { id: 7, username: 'fakebot' } })); return }
      if (method === 'getUpdates') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: [] })); return }
      stalledSockets.add(res.socket)
      if (mode === 'ok200') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"ok":')
        res.flushHeaders()
      } else if (mode === '429') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '4' })
        res.write('{"ok":false,')
        res.flushHeaders()
      } else {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.write('{"ok":false,')
        res.flushHeaders()
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const apiUrl = `http://127.0.0.1:${server.address().port}`
  const handle = telegram.connect(
    { token: 'TOKEN' },
    { ...env(apiUrl), config: { api: apiUrl, fetchTimeoutMs: 120 } },
    { onMessage: () => {}, onAction: () => {}, onStatus: () => {} },
  )
  t.after(async () => {
    handle.stop()
    for (const s of stalledSockets) { try { s.destroy() } catch { /* down */ } }
    server.closeAllConnections?.()
    await new Promise(done => server.close(done))
  })

  mode = 'ok200'
  await assert.rejects(() => handle.send({ key: '5', kind: 'direct' }, { text: 'hi' }), err => err?.unknown === true && err?.permanent !== true)
  await assert.rejects(() => handle.sendFile({ key: '5', kind: 'direct' }, { name: 'a.txt', data: Buffer.from('x') }), err => err?.unknown === true)

  mode = '429'
  await assert.rejects(() => handle.send({ key: '5', kind: 'direct' }, { text: 'hi' }), err => err?.status === 429 && err?.retryAfter === 4 && err?.permanent === false && err?.unknown !== true)

  mode = '403'
  await assert.rejects(() => handle.send({ key: '5', kind: 'direct' }, { text: 'hi' }), err => err?.status === 403 && err?.permanent === true && err?.unknown !== true)
})

test('Telegram photo selection prefers largest dimensions without file_size, sniffs magic bytes, reads caption_entities, handles edit not-modified, and skips malformed frames', async (t) => {
  const api = await fakeApi()
  const got = []
  api.replies.getFile = ({ file_id }) => ({ result: { file_id, file_path: `photos/${file_id}.bin` } })
  api.files['photos/large-dims.bin'] = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  api.files['photos/bad-img.bin'] = Buffer.from('<svg></svg>')
  api.replies.editMessageText = () => ({ error: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same' })
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), {
    onMessage: msg => got.push(msg),
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })

  // Malformed message missing chat.id is skipped without throwing.
  api.updates.push({ update_id: 1, message: { message_id: 1, chat: {}, from: { id: 9 }, text: 'bad' } })
  // Photo without file_size picks largest width*height; caption_entities detects mention.
  api.updates.push({
    update_id: 2,
    message: {
      message_id: 2,
      chat: { id: -9, type: 'supergroup', title: 'Grp' },
      from: { id: 9, first_name: 'Ann' },
      caption: '@FakeBot check',
      caption_entities: [{ type: 'mention', offset: 0, length: 8 }],
      photo: [
        { file_id: 'small-dims', width: 90, height: 90 },
        { file_id: 'large-dims', width: 1280, height: 720 },
      ],
    },
  })
  // Unsupported photo bytes (SVG) downgrade cleanly to files[].
  api.updates.push({
    update_id: 3,
    message: {
      message_id: 3,
      chat: { id: 5, type: 'private' },
      from: { id: 9, first_name: 'Ann' },
      photo: [
        // 320x320 missing file_size (102400 pixels) must NOT beat 800x800 with 65KB file_size.
        { file_id: 'small-no-size', width: 320, height: 320 },
        { file_id: 'bad-img', width: 800, height: 800, file_size: 65000 },
      ],
    },
  })
  // Group messages mentioning @fakebot_helper or /cmd@fakebot_helper must NOT match @fakebot.
  api.updates.push({
    update_id: 4,
    message: {
      message_id: 4,
      chat: { id: -200, type: 'supergroup', title: 'Ops' },
      from: { id: 9, first_name: 'Ann' },
      text: 'ask @fakebot_helper or /status@fakebot_helper or mail user@fakebot.com',
    },
  })
  api.updates.push({
    update_id: 5,
    message: {
      message_id: 5,
      chat: { id: -200, type: 'supergroup', title: 'Ops' },
      from: { id: 9, first_name: 'Ann' },
      text: 'Thanks, @fakebot.',
    },
  })

  await until(() => got.length === 4)
  assert.equal(got[0].mentioned, true)
  assert.equal(got[0].text, 'check')
  assert.equal(got[0].images.length, 1)
  assert.equal(got[0].images[0].mediaType, 'image/png', 'MIME type sniffed from magic bytes')
  assert.ok(api.calls.some(c => c.method === 'getFile' && c.params.file_id === 'large-dims'))
  assert.equal(got[1].images.length, 0, 'non-image bytes never poison images[]')
  assert.equal(got[1].files.length, 1, 'unsupported image downgrades to files[]')
  assert.equal(got[1].files[0].name, 'bad-img.bin', 'higher pixel area beats smaller variant lacking file_size')
  assert.equal(got[2].mentioned, false, 'prefix-colliding @fakebot_helper and email must not trigger mention')
  assert.equal(got[3].mentioned, true, 'sentence-ending @fakebot. still triggers mention')

  // "message is not modified" 400 on edit is a benign no-op.
  await handle.edit({ key: '5', kind: 'direct' }, 77, { text: 'same' })
})

test('Telegram stop() exits an active backoff retryWait immediately and ignores malformed retry_after values', async (t) => {
  const api = await fakeApi()
  let polls = 0
  api.replies.getUpdates = () => {
    polls += 1
    if (polls === 1) return { error: 429, description: 'Too Many', parameters: { retry_after: 'abc' } }
    return { error: 429, description: 'Too Many', parameters: { retry_after: 60 } }
  }
  const statuses = []
  const handle = telegram.connect({ token: 'TOKEN' }, env(api.api), {
    onMessage: () => {},
    onAction: () => {},
    onStatus: s => statuses.push(s),
  })
  t.after(async () => { handle.stop(); await api.close() })
  // Poll 1 gets malformed 'abc' -> falls back to retryDelay(0) = 250ms (not NaN) -> poll 2 enters 60s wait.
  await until(() => polls >= 2)
  const stopAt = Date.now()
  handle.stop()
  await new Promise(done => setTimeout(done, 80))
  assert.ok(Date.now() - stopAt < 500, 'stop() aborts active 60s retryWait promptly')
  assert.equal(polls, 2, 'no further polls fire after stop()')
})

test('Telegram marks pre-headers TCP reset on sendMessage as unknown: true while keeping ECONNREFUSED retryable', async (t) => {
  const api = await fakeApi()
  const resetServer = createServer((req) => {
    req.resume()
    req.on('end', () => req.socket.destroy())
  })
  await new Promise(resolve => resetServer.listen(0, '127.0.0.1', resolve))
  const resetUrl = `http://127.0.0.1:${resetServer.address().port}/reset`
  t.after(async () => { resetServer.close(); await api.close() })

  const base = env(api.api)
  let mode = 'reset'
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/sendMessage')) {
      if (mode === 'reset') return globalThis.fetch(resetUrl, init)
      if (mode === 'refused') {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }),
        })
      }
    }
    return base.fetch(url, init)
  }
  const handle = telegram.connect({ token: 'TOKEN' }, { ...base, fetch: fetchImpl }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())

  await assert.rejects(
    () => handle.send({ key: '5', kind: 'direct' }, { text: 'hello' }),
    error => error.unknown === true && error.cause !== undefined,
  )
  mode = 'refused'
  await assert.rejects(
    () => handle.send({ key: '5', kind: 'direct' }, { text: 'hello' }),
    error => error.unknown !== true && error.permanent !== true,
  )
})

test('Telegram stop() lets in-flight deliveries finish cleanly, preserves non-2xx verdicts, and aborts pre-commit boundaries', async (t) => {
  const api = await fakeApi()
  t.after(async () => { await api.close() })
  const base = env(api.api)
  let entered
  const inFlightReady = new Promise(resolve => { entered = resolve })

  // Case 1: in-flight sendMessage is NOT aborted mid-POST by stop(), finishing cleanly without duplicating;
  // subsequent sends after stop() still reject immediately with stopped: true.
  let releaseInFlight
  const inFlightHold = new Promise(resolve => { releaseInFlight = resolve })
  let sendAborted = false
  const handle1 = telegram.connect({ token: 'TOKEN' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/sendMessage')) {
        entered()
        init?.signal?.addEventListener('abort', () => { sendAborted = true }, { once: true })
        await inFlightHold
        return new Response(JSON.stringify({ ok: true, result: { message_id: 700 } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  const sending1 = handle1.send({ key: '5', kind: 'direct' }, { text: 'in flight' })
  await inFlightReady
  handle1.stop()
  releaseInFlight()
  const delivered1 = await sending1
  assert.equal(sendAborted, false, 'stop() must not abort an in-flight Telegram sendMessage mid-POST')
  assert.equal(delivered1.messageId, 700)
  // Subsequent send after stop() still throws stopped: true.
  await assert.rejects(() => handle1.send({ key: '5', kind: 'direct' }, { text: 'after stop' }), err => err.stopped === true)

  // Case 2: stop() racing a stalled 403 error body on sendFile preserves status: 403 and permanent: true.
  let entered2
  const inFlightReady2 = new Promise(resolve => { entered2 = resolve })
  const handle2 = telegram.connect({ token: 'TOKEN' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/sendDocument')) {
        entered2()
        return new Response(new ReadableStream({ start() {} }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  const sending2 = handle2.sendFile({ key: '5', kind: 'direct' }, { name: 'a.txt', data: Buffer.from('x') })
  await inFlightReady2
  handle2.stop()
  await assert.rejects(sending2, err => err.status === 403 && err.permanent === true && err.stopped !== true && err.unknown !== true)

  // Case 3: stop() between chunk 0 and chunk 1 rejects retryably (stopped !== true) with parts preserved,
  // and stop() between sendPhoto rejection and sendDocument fallback also rejects retryably.
  let chunkCalls = 0
  let handle3
  handle3 = telegram.connect({ token: 'TOKEN' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/sendMessage')) {
        chunkCalls += 1
        if (chunkCalls === 1) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            bodyUsed: false,
            text: async () => JSON.stringify({ ok: true, result: { message_id: 701 } }),
            body: { cancel: () => { handle3.stop() } },
          }
        }
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  const longMsg = { text: `${'a'.repeat(3900)}\n\n${'b'.repeat(600)}` }
  await assert.rejects(
    () => handle3.send({ key: '5', kind: 'direct' }, longMsg),
    err => err.stopped !== true && err.unknown !== true && Array.isArray(err.parts) && err.parts.length === 1,
  )
  assert.equal(chunkCalls, 1, 'stopped Telegram adapter must not post chunk 1')
  await assert.rejects(() => handle3.edit({ key: '5', kind: 'direct' }, 701, { text: 'edited' }), err => err.stopped === true)
  await assert.rejects(() => handle3.sendImage({ key: '5', kind: 'direct' }, { name: 'a.png', data: Buffer.from('x') }), err => err.stopped === true)
  await assert.rejects(() => handle3.sendFile({ key: '5', kind: 'direct' }, { name: 'a.txt', data: Buffer.from('x') }), err => err.stopped === true)

  let fallbackCalls = 0
  let handle4
  handle4 = telegram.connect({ token: 'TOKEN' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/sendPhoto')) {
        return {
          ok: false,
          status: 400,
          headers: new Headers({ 'content-type': 'application/json' }),
          bodyUsed: false,
          text: async () => JSON.stringify({ ok: false, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' }),
          body: { cancel: () => { handle4.stop() } },
        }
      }
      if (String(url).endsWith('/sendDocument')) fallbackCalls += 1
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  await assert.rejects(
    () => handle4.sendImage({ key: '5', kind: 'direct' }, { name: 'tall.png', data: Buffer.from('pngbytes'), mediaType: 'image/png' }),
    err => err.stopped !== true && err.permanent !== true && /stopped before delivery/i.test(err.message),
  )
  assert.equal(fallbackCalls, 0, 'stopped adapter aborts before issuing sendDocument fallback')

  // Case 5: in-flight edit() interrupted by stop() rejects retryably without stopped: true.
  let editEntered
  const editReady = new Promise(resolve => { editEntered = resolve })
  const handle5 = telegram.connect({ token: 'TOKEN' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/editMessageText')) {
        return new Promise((_, reject) => {
          editEntered()
          init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  const editing = handle5.edit({ key: '5', kind: 'direct' }, 701, { text: 'updated' })
  await editReady
  handle5.stop()
  await assert.rejects(editing, err => err.stopped !== true && err.permanent !== true && /stopped before delivery/i.test(err.message))

  // Case 6: cleanly closed HTTP 200 with invalid JSON on sendMessage or sendDocument must mark unknown: true.
  const handle6 = telegram.connect({ token: 'TOKEN' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/sendMessage') || String(url).endsWith('/sendDocument')) {
        return new Response('{"ok":true,"result":{"message_id":1', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return base.fetch(url, init)
    },
  }, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle6.stop())
  await assert.rejects(() => handle6.send({ key: '5', kind: 'direct' }, { text: 'truncated' }), err => err.unknown === true)
  await assert.rejects(() => handle6.sendFile({ key: '5', kind: 'direct' }, { name: 'a.txt', data: Buffer.from('x') }), err => err.unknown === true)

  // Case 7: malformed update object missing numeric update_id is skipped before onMessage so it cannot replay forever.
  const delivered = []
  let pollPass = 0
  let deliveredDone
  const gotValid = new Promise(resolve => { deliveredDone = resolve })
  const handle7 = telegram.connect({ token: 'TOKEN' }, {
    ...base,
    fetch: async (url, init) => {
      if (String(url).endsWith('/getUpdates')) {
        pollPass += 1
        if (pollPass > 1) {
          return new Promise((_, reject) => {
            if (init?.signal?.aborted) { reject(init.signal.reason); return }
            init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
          })
        }
        const result = [
          { message: { message_id: 1, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'A' }, text: 'no-update-id' } },
          { update_id: 10, message: { message_id: 2, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'A' }, text: 'valid' } },
        ]
        return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return base.fetch(url, init)
    },
  }, { onMessage: m => { delivered.push(m); deliveredDone() }, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle7.stop())
  await Promise.race([gotValid, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for valid telegram update')), 2000))])
  handle7.stop()
  assert.deepEqual(delivered.map(m => m.text), ['valid'], 'update missing numeric update_id must be skipped')
})
