import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { isPassSentinelText, isSilentTurnText, shouldHideSilentText, SOURCE_KIND } from '../src/host/constants.js'
import { isPass } from '../src/host/groups.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { fakeContext } from './fake-ctx.js'

const reply = { kind: SOURCE_KIND, role: 'reply', senderSessionId: 'b', exchangeId: 'e1' }
const textBlock = text => ({ type: 'text', text })
const message = source => ({ role: 'user', source, content: [textBlock('Fixture')] })

// In-memory ACP peer. Count reads at the wire cancel, before the next queued
// piece is consumed. ACP suppresses done after cancellation.
async function drain(pieces, { source = reply, human = false, worker = false, queued = false, host } = {}) {
  const route = 'local-acp-fake'
  const spec = { kind: 'acp', cwdPerProcess: worker }
  const engine = new AcpEngine(route, spec)
  const owner = worker ? new AcpEngine(route, { kind: 'acp' }) : engine
  const session = owner.sessionFor('a')
  if (worker) session._worker = owner
  Object.assign(session, { acpSessionId: 'cli', running: true, promptTurn: { cancelled: false } })
  const warnings = []
  const reports = []
  const cancels = []
  const rt = host ?? {
    live: new Map([['a', { turn: 1, info: source.kind === SOURCE_KIND ? source : undefined, userInput: human || source.kind === 'user' }]]),
    chatOwners: new Map([['a', 'a']]), groupOwners: new Map(), taskOwners: new Map(),
    warn: (...args) => warnings.push(format(...args)),
    noteLocalAgentEvent: (_id, event) => reports.push(event),
  }
  const adapter = new LocalAgentAdapter({ rt, presetFor: () => 'workspace-write', callBatchWindowMs: 0 })
  const live = adapter.createLive({ sessionId: 'a', route, spec, engine })
  Object.assign(live, { engineSession: session, state: 'running', started: true, scheduleIdle() {} })
  adapter.live.set('a', live)
  session.push = live.push
  const emit = text => owner.onNotice('session/update', {
    sessionId: 'cli', update: { sessionUpdate: 'agent_message_chunk', content: textBlock(text) },
  })
  let reads = 0
  owner.peer = {
    notify(method, params) {
      assert.equal(method, 'session/cancel')
      assert.equal(params.sessionId, 'cli')
      assert.equal(session.promptTurn.cancelled, true)
      cancels.push(reads)
      emit('late-wire-payload')
      // A notice that had already crossed the engine queue can still reach the host.
      live.push({ type: 'text', text: 'late-pump-payload' })
    },
  }
  if (queued) {
    for (const piece of pieces) emit(piece)
    live.push({ type: 'done', reason: 'end_turn' })
  }
  let peakHeld = 0
  const take = adapter.take.bind(adapter)
  adapter.take = current => {
    peakHeld = Math.max(peakHeld, current.passPrefix?.text.length ?? 0)
    if (current.events.length === 0) {
      assert.equal(session.promptTurn.cancelled, false, 'a cancelled prompt cannot supply done')
      if (!queued && reads < pieces.length) {
        const piece = pieces[reads]
        if (typeof piece === 'string') emit(piece)
        else live.push(piece)
      } else live.push({ type: 'done', reason: 'end_turn' })
    }
    reads++
    return take(current)
  }
  const messages = [message(source)]
  if (human) messages.push(message({ kind: 'user' }))
  const chunks = []
  const options = { sessionId: 'a', messages, tools: [] }
  for await (const chunk of adapter.drain(live, options)) chunks.push(chunk)
  if (chunks.at(-1)?.reason?.kind === 'tool-calls') {
    // Resume the same CLI prompt after the host answers the bridged request.
    live.state = 'running'
    live.pending.clear()
    chunks.pop()
    for await (const chunk of adapter.drain(live, options)) chunks.push(chunk)
  }
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const blocks = chunks.filter(c => c.type === 'block-end').map(c => c.block)
  assert.deepEqual(chunks.filter(c => c.type === 'finish').map(c => c.reason.kind), ['stop'])
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.equal(live.state, 'idle')
  return { text, blocks, reports, cancels, warnings, peakHeld }
}

const leak = '[PASS]\nuser\n<USER_REQUEST>\nfixture-payload'

for (const [name, pieces] of [
  ['thought', ['[PASS]', { type: 'thought', text: 'thinking' }, leak.slice(6)]],
  ['activity', ['\n', { type: 'activity', text: 'working' }, leak]],
  ['bridged call', ['[PA', { type: 'call', name: 'fixture', dshCallId: 'c' }, leak.slice(3)]],
  ['permission', ['[PA', { type: 'permission', options: [], reply() {} }, leak.slice(3)]],
  ['long leading whitespace', [' '.repeat(65), leak]],
  ['long sentinel gap', ['[PASS]' + '\n'.repeat(60), 'user\n<USER_', 'REQUEST>\nfixture-payload']],
  ['long role gap', ['[PASS]\nuser' + ' '.repeat(80), '\n<USER_REQUEST>\nfixture-payload']],
]) {
  test('#4224: guard survives ' + name, async () => {
    const { text, reports, cancels } = await drain(pieces)
    assert.equal(text, '[PASS]')
    assert.deepEqual(cancels, [pieces.length])
    assert.doesNotMatch(JSON.stringify(reports), /fixture-payload|USER_REQUEST/)
  })
}

const whitespaceFlood = ['[PASS]', ...Array(9).fill(' '.repeat(8_192)), '\n\t']

test('#4224: done flushes a bounded sentinel after a whitespace flood', async () => {
  const { text, peakHeld, cancels } = await drain(whitespaceFlood)
  assert.equal(peakHeld, 8_192)
  assert.equal(text, '[PASS]'.padEnd(8_190) + '\n\t')
  assert.deepEqual(cancels, [])
  checkSilent(text)
  // Leading whitespace can put the sentinel in the middle of the flood.
  const padded = await drain([' '.repeat(2_048), ...whitespaceFlood])
  assert.ok(padded.peakHeld <= 8_192)
  checkSilent(padded.text)
})

test('#4224: a whitespace flood stays bounded until a forged continuation is cancelled', async () => {
  const pieces = [...whitespaceFlood, 'user\n<USER_', 'REQUEST>\nfixture-payload']
  const { text, peakHeld, cancels } = await drain(pieces)
  assert.equal(text, '[PASS]')
  assert.deepEqual(cancels, [pieces.length])
  assert.equal(peakHeld, 8_192)
})

// Drive sendInput, startTurn and the stale reopen path with a scripted CLI.
async function queuedReplies(first, replies, { stale = false } = {}) {
  const sent = []
  const cancelled = []
  const reports = []
  const rt = {
    live: new Map([['a', { turn: 1, info: reply }]]),
    noteLocalAgentEvent: (_, event) => reports.push(event),
  }
  const adapter = new LocalAgentAdapter({ rt, saveRecord() {} })
  const spec = { kind: 'acp' }
  const engine = {
    cancel(session) { cancelled.push(session.id) },
    prompt(session, blocks, opts) {
      sent.push([blocks[0].text, current.flushedContext?.[0].text])
      opts.onDispatch()
      current.push({ type: 'text', text: replies[sent.length - 1] })
      current.push({ type: 'done' })
    },
  }
  const makeLive = id => Object.assign(adapter.createLive({ sessionId: 'a', route: 'local-acp-fake', spec, engine }), {
    engineSession: { id }, scheduleIdle() {},
  })
  let current = makeLive('old')
  adapter.specOf = () => spec
  adapter.closeLive = async target => { target.dead = true }
  adapter.liveFor = async () => {
    current = makeLive('new')
    return current
  }
  adapter.openLiveSession = async () => ({ freshCli: true })
  current.state = 'running'
  for (const i of replies.keys()) {
    const result = await adapter.sendInput(current, 'input-' + i, undefined, undefined, undefined, [{ text: 'context-' + i }], {
      delivery: { id: 'id-' + i, promptHash: 'hash-' + i },
    })
    assert.equal(result.queued, true)
  }
  current.secretsStale = stale
  current.push({ type: 'text', text: first })
  current.push({ type: 'done' })
  const chunks = []
  for await (const c of adapter.drain(current, { sessionId: 'a', messages: [message(reply)] })) chunks.push(c)
  assert.deepEqual(chunks.filter(c => c.type === 'finish').map(c => c.reason.kind), ['stop'])
  assert.deepEqual(sent, replies.map((_, i) => ['input-' + i, 'context-' + i]))
  assert.equal(current.queue.length, 0)
  assert.equal(current.state, 'idle')
  assert.equal(current.handed, 'id-' + (replies.length - 1))
  assert.equal(current.promptHash, 'hash-' + (replies.length - 1))
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.doesNotMatch(JSON.stringify(reports), /fixture-payload|USER_REQUEST/)
  return { text, cancelled }
}

test('#4224: truncation drains staged ACP inputs in order without mixing a sentinel into the answer', async () => {
  assert.deepEqual(await queuedReplies(leak, [leak, 'last']), { text: 'last', cancelled: ['old', 'old'] })
})

test('#4224: normal completion arms the guard for the next queued prompt', async () => {
  assert.deepEqual(await queuedReplies('first', [leak, 'last']), { text: 'firstlast', cancelled: ['old'] })
})

test('#4224: a truncated final prompt does not append a sentinel to earlier prose', async () => {
  assert.deepEqual(await queuedReplies('answer', [leak]), { text: 'answer', cancelled: ['old'] })
})

test('#4224: stale reopen omits the cancelled sentinel before an ordinary reply', async () => {
  assert.deepEqual(await queuedReplies(leak, ['fresh'], { stale: true }), { text: 'fresh', cancelled: ['old'] })
})

test('#4224: stale reopen guards the replacement prompt too', async () => {
  assert.deepEqual(await queuedReplies(leak, [leak], { stale: true }), { text: '[PASS]', cancelled: ['old', 'new'] })
})

function checkSilent(text) {
  assert.ok(isPassSentinelText(text))
  assert.ok(isSilentTurnText(text))
  assert.ok(shouldHideSilentText(text, true))
  assert.ok(isPass(text))
}

// Only the lengths and tag counts come from the reported turns.
function forged(length, tags) {
  const boundary = '\nuser\n<USER_REQUEST>\nfixture-payload\n</USER_REQUEST>'
  return ('[PASS]' + boundary.repeat(tags)).padEnd(length, 'x')
}

const large = forged(613_373, 2180)
const split = ['[PA', 'SS]\n', 'user\n<USER_', 'REQUEST>']
const tail = large.slice(split.join('').length)
for (let i = 0; i < tail.length; i += 8192) split.push(tail.slice(i, i + 8192))

for (const [name, pieces, sentinel, boundary, worker] of [
  ['single notice', [forged(6735, 1)], '[PASS]', 1, false],
  ['repeated boundaries', ['[PASS]', forged(6345, 4).slice(6)], '[PASS]', 2, true],
  ['split role, tag and late chunks', split, '[PASS]', 4, true],
  ['full-width sentinel without role', ['【PASS】\n<USER_REQUEST>\nfixture-payload', 'tail'], '【PASS】', 1, false],
]) {
  test('#4224: silently finish at the first forged ACP boundary: ' + name, async () => {
    const { text, blocks, reports, cancels, warnings } = await drain(pieces, { worker })
    assert.deepEqual(cancels, [boundary], 'cancel exactly once on the first complete boundary')
    assert.equal(text.length, sentinel.length)
    assert.equal(text, sentinel)
    assert.deepEqual(blocks, [textBlock(sentinel)])
    const reported = reports.filter(e => e.type === 'text').map(e => e.text).join('')
    assert.ok(reported === '' || reported === sentinel, 'host received continuation text')
    for (const event of reports.filter(e => e.type === 'text-block')) assert.equal(event.text, sentinel)
    checkSilent(text)
    assert.equal(warnings.length, 1)
    assert.doesNotMatch(warnings[0], /fixture-payload|late-(wire|pump)-payload|user\n<USER_REQUEST>/)
  })
}

test('#4224: already pumped and late fragments stay out of both deltas and the final block', async () => {
  const pieces = ['[PASS]', '\nuser\n<USER_', 'REQUEST>\nfixture-payload', 'queued-payload']
  const { text, blocks, cancels } = await drain(pieces, { queued: true })
  assert.deepEqual({ text, blocks }, { text: '[PASS]', blocks: [textBlock('[PASS]')] })
  assert.deepEqual(cancels, [3])
})

test('#4224: pure sentinels remain silent without cancelling', async () => {
  for (const value of ['[PASS]', '【PASS】', '[PASS]   \n']) {
    const { text, blocks, cancels } = await drain([value])
    assert.equal(text, value)
    assert.deepEqual(blocks, [textBlock(value)])
    assert.deepEqual(cancels, [])
    checkSilent(text)
  }
})

test('#4224: ordinary prose, quotes and incomplete boundaries survive chunking', async () => {
  for (const pieces of [
    ['[PASS] Here is the summary requested.'],
    ['[PASS]' + ' '.repeat(80), 'ordinary prose'],
    ['[PASS]\nuser' + ' '.repeat(80), '<USER_REQUEST> is not on its own line'],
    ['[', 'PA', 'SS', ']', ' 后面补一句'],
    ['[PASS]\nuser\n<USER_', 'GUIDE>'],
    ['[PASS]\nuser\n<USER_'],
    ['The prompt wraps turns in <USER_REQUEST> tags.'],
    ['[PASS]\n', '~~~text\nuser\n<USER_REQUEST>\n~~~'],
    ['Example:\n', '[PASS]\nuser\n<USER_REQUEST>'],
  ]) {
    const { text, blocks, cancels, warnings } = await drain(pieces)
    assert.equal(text, pieces.join(''))
    assert.deepEqual(blocks, [textBlock(text)])
    assert.deepEqual(cancels, [])
    assert.deepEqual(warnings, [])
  }
  assert.ok(isPass('[PASS] Further text'))
  assert.equal(shouldHideSilentText('[PASS] Further text', true), false)
})

test('#4224: a human or mixed turn can quote the exact boundary', async () => {
  const quote = '[PASS]\nuser\n<USER_REQUEST>\nExample'
  for (const options of [{ source: { kind: 'user' } }, { human: true }]) {
    const { text, blocks, cancels } = await drain([quote], options)
    assert.equal(text, quote)
    assert.deepEqual(blocks, [textBlock(quote)])
    assert.deepEqual(cancels, [])
  }
})

test('#4224: a clean ACP stop hides the exchange and sends nothing to its paired IM chat', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-pass-'))
  const ctx = fakeContext()
  const previous = adapters.telegram
  const sent = []
  t.after(async () => {
    adapters.telegram = previous
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'], bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', sessionId: 'b', createdAt: 2 },
    },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  ctx.llm = { listProviders: () => [] }
  ctx.sessions = { flush: async () => true }
  adapters.telegram = {
    id: 'fake',
    check: async () => ({ account: { id: 'bot1', name: 'Fixture' } }),
    connect(_fields, _env, handlers) {
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: 'Fixture' } })
      return { send: async (_chat, body) => { sent.push(body.text) }, stop() {} }
    },
  }
  const rt = createRuntime(ctx, { home })
  const { id } = await rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'fixture' } })
  const connection = rt.state.im.connections[id]
  connection.paired.push({ id: 'u1', name: 'User', at: 1 })
  connection.chats.dm = { kind: 'direct', title: 'User', at: 1 }
  const imOrigin = { connId: id, chatKey: 'dm', senderId: 'u1', binding: 'bot:a', accountEpoch: 0 }
  const emit = (type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: 'a' }, { type, data, time: Date.now() })
    }
  }
  async function deliver(turn, pieces) {
    const source = { ...reply, exchangeId: 'reply-' + turn, imOrigin }
    emit('turn/start', { turn })
    emit('user/message', message(source))
    assert.deepEqual(rt.captureImOrigin('a'), imOrigin)
    const { blocks } = await drain(pieces, { source, host: rt })
    emit('assistant/message', { turn, step: 1, message: { role: 'assistant', content: blocks } })
    emit('turn/end', { turn, reason: { kind: 'completed' } })
    await rt.imWhenIdle()
    return rt.state.exchangeTurns.a?.includes(turn) ?? false
  }
  assert.equal(await deliver(1, ['Visible reply']), false)
  assert.deepEqual(sent.splice(0), ['Visible reply'])
  assert.equal(await deliver(2, ['[PASS]']), true)
  assert.equal(sent.length, 0)
  const hidden = await deliver(3, ['[PASS]\nuser\n<USER_', 'REQUEST>\nfixture-payload'])
  assert.deepEqual({ hidden, sends: sent.length }, { hidden: true, sends: 0 })
})
